// ============================================================
// auth.js v47 — Base V43 + lista empleados + Hammad 1960 + intentos corregidos
// Una sola arquitectura. Supabase es la fuente de verdad.
// Producción cerrada: si Supabase no está disponible, el acceso se bloquea.
// ============================================================
// Depende de: supabase.js (window.SB, window.SB_READY)
// Depende de: app principal (window.E, startSes, renderLogin, notif)
// ============================================================

// ── Helpers de credenciales (globales, usados en doPin y doPrivPin) ──

function sbEmail(username) {
  return username.toLowerCase().trim() + '@' + window.SB_EMAIL_DOMAIN;
}

function sbPassword(pin) {
  return pin + window.SB_PIN_SUFFIX;
}


var MP_TRUSTED_LOGIN_KEY='mp_trusted_login_profiles_v29';
function mpLoadTrustedLoginProfiles(){
  try{
    var x=JSON.parse(localStorage.getItem(MP_TRUSTED_LOGIN_KEY)||'[]');
    if(!Array.isArray(x))return [];
    return x.filter(function(p){return p&&p.username&&p.role==='empleado';}).slice(0,30);
  }catch(e){return [];}
}
function mpSaveTrustedLoginProfiles(rows){
  try{
    var safe=(rows||[]).filter(function(p){return p&&p.on===true&&p.rol==='empleado'&&p.user;}).map(function(p){
      return {username:String(p.user),display_name:String(p.nom||p.user),avatar_emoji:String(p.avatar||''),role:'empleado'};
    });
    var seen={},out=[];
    safe.forEach(function(p){var k=p.username.toLowerCase();if(!seen[k]){seen[k]=1;out.push(p);}});
    localStorage.setItem(MP_TRUSTED_LOGIN_KEY,JSON.stringify(out.slice(0,30)));
  }catch(e){}
}
function mAuthBeginUsernameLogin(){
  var inp=document.getElementById('login-username-v29');
  var username=String(inp&&inp.value||'').trim().toLowerCase();
  var err=document.getElementById('login-username-error-v29');
  if(err)err.textContent='';
  if(!/^[a-z][a-z0-9_]{2,31}$/.test(username)){
    if(err)err.textContent='Escribe tu usuario correctamente.';
    if(inp)inp.focus();
    return;
  }
  var display=username.charAt(0).toUpperCase()+username.slice(1);
  if(typeof selU==='function')selU(username,display,'empleado');
}
window.mAuthBeginUsernameLogin=mAuthBeginUsernameLogin;

// ── MAuth ────────────────────────────────────────────────────

var MAuth = (function () {
  'use strict';

  // ── loadProfile ────────────────────────────────────────────
  // Lee el perfil desde public.profiles.
  // Lanza error si el perfil no existe o está inactivo.
  async function loadProfile(userId) {
    var result = await window.SB
      .from('profiles')
      .select('id, username, display_name, role, is_active, avatar_emoji, ui_permissions, permissions')
      .eq('id', userId)
      .single();

    if (result.error) throw new Error('No se pudo cargar el perfil.');
    if (!result.data.is_active) throw new Error('Cuenta desactivada. Contacta al administrador.');
    return result.data;
  }

  // ── loginWithPin ───────────────────────────────────────────
  // Autentica en Supabase. Retorna { user, session, profile }.
  async function loginWithPin(username, pin) {
    var uname=String(username||'').toLowerCase().trim();
    var email=sbEmail(uname);
    var result = await window.SB.auth.signInWithPassword({
      email: email,
      password: sbPassword(pin)
    });

    // Hammad fue creado originalmente con PIN 1960 sin el sufijo interno.
    if(result.error && uname==='hammad' && /^[0-9]{4}$/.test(String(pin||''))){
      var msg=String(result.error.message||'').toLowerCase();
      var code=String(result.error.code||'').toLowerCase();
      if(msg.indexOf('invalid login credentials')>=0 || code==='invalid_credentials'){
        var legacy=await window.SB.auth.signInWithPassword({
          email: email,
          password: String(pin)
        });
        if(!legacy.error)result=legacy;
      }
    }

    if (result.error) throw new Error(_translateAuthError(result.error));

    var profile = await loadProfile(result.data.user.id);
    return { user: result.data.user, session: result.data.session, profile: profile };
  }

  // ── restoreSession ─────────────────────────────────────────
  // Restaura sesión existente al recargar la página.
  // Retorna { user, session, profile } o null.
  async function restoreSession() {
    var result = await window.SB.auth.getSession();
    if (result.error || !result.data.session) return null;

    var profile = await loadProfile(result.data.session.user.id);
    return {
      user:    result.data.session.user,
      session: result.data.session,
      profile: profile
    };
  }


  // ── reconcileSession ───────────────────────────────────────
  // Corrige pestañas antiguas cuando Supabase cambió de usuario en otra pestaña.
  // La identidad autenticada siempre prevalece sobre E.ses y la caché local.
  async function reconcileSession() {
    if (!window.SB_READY || !window.SB || !window.SB.auth) return null;
    var result = await window.SB.auth.getSession();
    if (result.error || !result.data.session) return null;

    var authUser = result.data.session.user;
    var profile = await loadProfile(authUser.id);
    var front = window.E && E.ses ? E.ses : null;
    var mismatch = !front ||
      String(front.id || '') !== String(profile.id || '') ||
      String(front.user || '') !== String(profile.username || '') ||
      String(front.nom || '') !== String(profile.display_name || '') ||
      String(front.rol || '') !== String(profile.role || '');

    if (mismatch && typeof startSes === 'function') {
      startSes(buildSessionFromProfile(profile));
    }

    return { user: authUser, session: result.data.session, profile: profile, changed: mismatch };
  }

  // ── logout ─────────────────────────────────────────────────
  // Llama signOut en Supabase. No limpia estado local (lo hace doLogout).
  async function logout() {
    await window.SB.auth.signOut();
  }

  // ── changePIN ──────────────────────────────────────────────
  // Cambia contraseña + marca needs_password_change = false.
  async function changePIN(newPin) {
    var result = await window.SB.auth.updateUser({
      password: sbPassword(newPin),
      data: { needs_password_change: false }
    });
    if (result.error) throw new Error('No se pudo cambiar el PIN: ' + result.error.message);
  }

  // ── needsPasswordChange ────────────────────────────────────
  function needsPasswordChange(user) {
    return user != null &&
           user.user_metadata != null &&
           user.user_metadata.needs_password_change === true;
  }

  // ── buildSessionFromProfile ────────────────────────────────
  // Convierte profile de Supabase al formato que usa E.ses en la app.
  function buildSessionFromProfile(profile) {
    return {
      id:        profile.id,
      nom:       profile.display_name,
      user:      profile.username,
      rol:       profile.role,
      userPerms: profile.ui_permissions || profile.permissions || null
    };
  }

  // ── getLoginProfiles ───────────────────────────────────────
  // V29: el login público NO enumera usuarios en Supabase.
  // Solo devuelve tarjetas guardadas en este dispositivo después de una
  // autenticación válida. En un navegador nuevo se pide el nombre de usuario.
  async function getLoginProfiles() {
    try{
      if(window.SB&&window.SB.rpc){
        var result=await window.SB.rpc('get_login_profiles');
        if(!result.error&&Array.isArray(result.data)){
          return result.data.map(function(p){
            return {
              username:String(p.username||''),
              display_name:String(p.display_name||p.username||'Usuario'),
              avatar_emoji:String(p.avatar_emoji||''),
              role:'empleado'
            };
          }).filter(function(p){return !!p.username;});
        }
      }
    }catch(e){}
    return mpLoadTrustedLoginProfiles();
  }

  // ── refreshManagedProfiles ─────────────────────────────────
  // Mantiene una caché local SIN credenciales para mostrar nombres/permisos.
  async function refreshManagedProfiles() {
    if (!window.SB || !window.E) return [];
    var result = await window.SB
      .from('profiles')
      .select('id,username,display_name,role,is_active,avatar_emoji,ui_permissions,permissions')
      .order('display_name', { ascending: true });
    if (result.error) {
      console.warn('[MAuth] refreshManagedProfiles:', result.error.message);
      return [];
    }
    var rows = (result.data || []).map(function (profile) {
      return {
        id: profile.id,
        nom: profile.display_name,
        user: profile.username,
        rol: profile.role,
        on: profile.is_active === true,
        avatar: profile.avatar_emoji || '',
        userPerms: profile.ui_permissions || profile.permissions || null
      };
    });
    window.E.us = rows;
    mpSaveTrustedLoginProfiles(rows);
    try { if (typeof window.saveData === 'function') window.saveData(); } catch (e) {}
    try {
      if (window.E.ses && typeof window.mpRenderBackground === 'function') window.mpRenderBackground();
      else if (window.E.ses && typeof window.renderTab === 'function' && !(window.E.tab === 'caja' && window.E.cobroOpen)) window.renderTab();
    } catch (e2) {}
    return rows;
  }

  // ── _translateAuthError ────────────────────────────────────
  function _translateAuthError(error) {
    var msg = (error.message || '').toLowerCase();
    var code = String(error.code || '').toLowerCase();
    if (msg.indexOf('invalid login credentials') >= 0 || code === 'invalid_credentials') return 'Código incorrecto';
    if (msg.indexOf('email not confirmed') >= 0)       return 'Usuario no confirmado. Contacta al administrador.';
    if (msg.indexOf('user not found') >= 0)            return 'Usuario no encontrado';
    if (msg.indexOf('too many requests') >= 0)         return 'Demasiados intentos. Espera un momento.';
    if (msg.indexOf('network') >= 0)                   return 'Sin conexión a internet';
    return 'Error de autenticación. Intenta de nuevo.';
  }

  return {
    loadProfile:             loadProfile,
    loginWithPin:            loginWithPin,
    restoreSession:          restoreSession,
    reconcileSession:        reconcileSession,
    logout:                  logout,
    changePIN:               changePIN,
    needsPasswordChange:     needsPasswordChange,
    buildSessionFromProfile: buildSessionFromProfile,
    getLoginProfiles:        getLoginProfiles,
    refreshManagedProfiles:  refreshManagedProfiles
  };

})();

// ─────────────────────────────────────────────────────────────
// LIFECYCLE DE SESIÓN
//
// BOOT → mAuthOnBoot()
//   getSession() → sesión existe  → loadProfile → needsPasswordChange → showChangePin | startSes
//               → sin sesión      → renderLoginFromSupabase
//
// LOGIN EMPLEADO → doPin() llama mAuthDoEmployeePin(username, pin, onError)
//   loginWithPin → needsPasswordChange → showChangePin | startSes
//               → error → onError(mensaje)
//
// LOGIN ADMIN → doPrivPin() llama mAuthDoPrivPin(username, pin, onError)
//   mismo flujo que empleado
//
// LOGOUT (usuario) → doLogout()
//   _authLogoutPending = true → limpia E.ses → SB.signOut() → renderLogin()
//   SIGNED_OUT event → _authLogoutPending=true → ignorar (ya manejado)
//
// SIGNED_OUT (remoto/expiración) → _authLogoutPending=false
//   limpia E.ses → renderLogin()
// ─────────────────────────────────────────────────────────────

// Flag para evitar loop: doLogout → signOut → SIGNED_OUT → doLogout
var _authLogoutPending = false;

// ── mAuthOnBoot ───────────────────────────────────────────────
// Llamado en el IIFE de inicio. Restaura sesión o muestra login.
async function mAuthOnBoot() {
  if (!window.SB_READY) {
    _renderLoginConnError('Servidor de autenticación no disponible. El acceso local está deshabilitado.');
    return;
  }

  try {
    var restored = await MAuth.restoreSession();

    if (restored) {
      if (MAuth.needsPasswordChange(restored.user)) {
        mAuthShowChangePin(restored.profile);
        return;
      }
      var ses = MAuth.buildSessionFromProfile(restored.profile);
      startSes(ses);
      MAuth.refreshManagedProfiles().catch(function () {});
      return;
    }
  } catch (e) {
    console.warn('[MAuth] Restauración de sesión fallida:', e.message);
  }

  // Sin sesión válida → login
  renderLoginFromSupabase();
}

// ── renderLoginFromSupabase ───────────────────────────────────
// Carga empleados desde Supabase (RPC pre-login) y renderiza el login.
// En modo DEV usa E.us como fuente.
async function renderLoginFromSupabase() {
  if (!window.SB_READY) {
    _renderLoginConnError('Servidor de autenticación no disponible. No se permite iniciar sesión localmente.');
    return;
  }

  var ul=document.getElementById('ulist');
  var ls=document.getElementById('LS');
  var ma=document.getElementById('MA');
  if(ls)ls.style.display='flex';
  if(ma)ma.style.display='none';
  apTema(E.cfg.tema||'dorado');

  var profiles=await MAuth.getLoginProfiles();
  if(!ul)return;

  var cards=(profiles||[]).map(function(p,i){
    var initials=String(p.display_name||p.username||'U').trim().split(/\s+/).map(function(n){return n[0]||'';}).join('').toUpperCase().slice(0,2);
    var col=PALETA[i%PALETA.length];
    return '<div class="ucard" onpointerdown="event.preventDefault();selU(\''+String(p.username).replace(/'/g,"\\'")+'\',\''+String(p.display_name||p.username).replace(/'/g,"\\'")+'\',\'empleado\')">'
      +'<div class="uav" style="background:'+col+'18;color:'+col+';border-color:'+col+'55">'+initials+'</div>'
      +'<div class="uname">'+String(p.display_name||p.username).split(' ')[0]+'</div></div>';
  }).join('');

  var saved=(profiles||[]).length?'<div style="width:100%;font-size:10px;font-weight:900;color:var(--txt3);text-align:center;margin:2px 0 9px">Perfiles de empleados activos</div>':'';
  var manual='<div style="width:100%;max-width:360px;margin:12px auto 0;border:2px solid var(--bord);border-radius:16px;padding:14px;background:var(--card)">'
    +'<div style="font-weight:900;color:var(--pD);margin-bottom:7px">🔐 Ingresar con usuario</div>'
    +'<input id="login-username-v29" class="fi" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" placeholder="Tu usuario" onkeydown="if(event.key===\'Enter\'){event.preventDefault();mAuthBeginUsernameLogin();}">'
    +'<div id="login-username-error-v29" class="perr" style="min-height:18px;margin-top:5px"></div>'
    +'<button type="button" class="btn bp bfw" onpointerdown="event.preventDefault();mAuthBeginUsernameLogin()">Continuar</button>'
    +'<div style="font-size:10px;color:var(--txt3);line-height:1.4;margin-top:8px">Selecciona un empleado activo o escribe el usuario manualmente.</div></div>';

  ul.innerHTML=saved+cards+manual;
  var lbl=document.querySelector('#L-us .l-lbl');
  if(lbl)lbl.textContent=(profiles&&profiles.length)?'Selecciona un perfil guardado o escribe tu usuario':'Escribe tu usuario';
  document.getElementById('L-us').style.display='block';
  document.getElementById('L-pin').style.display='none';
  E.pinBuf='';
  fetchTasa();
  if(!profiles||!profiles.length){setTimeout(function(){var i=document.getElementById('login-username-v29');if(i)i.focus();},80);}
}

// Error de conexión visible: ni crash ni fallback silencioso
function _renderLoginConnError(msg) {
  var ul = document.getElementById('ulist');
  if (!ul) return;
  ul.innerHTML =
    '<div style="text-align:center;padding:24px;color:var(--err)">' +
      '<div style="font-size:2rem;margin-bottom:8px">⚠️</div>' +
      '<div style="font-weight:800;margin-bottom:6px">Error de conexión</div>' +
      '<div style="font-size:13px;color:var(--txt3);margin-bottom:14px">' + msg + '</div>' +
      '<button onclick="renderLoginFromSupabase()" style="background:var(--p);color:#fff;' +
        'border:none;border-radius:10px;padding:10px 22px;font-weight:800;cursor:pointer">' +
        '🔄 Reintentar</button>' +
    '</div>';
}

// ── mAuthDoEmployeePin ────────────────────────────────────────
// Autenticación de empleado via Supabase.
// username: string (nombre de usuario), pin: string, onError: function(msg)
async function mAuthDoEmployeePin(username, pin, onError) {
  try {
    if (typeof getLK === 'function') {
      var _lk = getLK(username);
      if (_lk.locked) { onError('⏳ Demasiados intentos. Espera ' + _lk.rem + 's.'); return; }
    }
    var result = await MAuth.loginWithPin(username, pin);
    if (result.profile.role !== 'empleado') {
      await MAuth.logout();
      throw new Error('Usa el acceso administrativo para esta cuenta.');
    }

    if (MAuth.needsPasswordChange(result.user)) {
      mAuthShowChangePin(result.profile);
      return;
    }

    clrLK(username);
    startSes(MAuth.buildSessionFromProfile(result.profile));
    MAuth.refreshManagedProfiles().catch(function () {});

  } catch (e) {
    // El callback de la UI registra el fallo una sola vez.
    onError(e.message);
  }
}

// ── mAuthDoPrivPin ────────────────────────────────────────────
// Autenticación de admin/superadmin via Supabase.
// Usa el username seleccionado en el modal privado.
async function mAuthDoPrivPin(username, pin, onError) {
  try {
    if (typeof getLK === 'function') {
      var _lk = getLK(username);
      if (_lk.locked) { onError('⏳ Demasiados intentos. Espera ' + _lk.rem + 's.'); return; }
    }
    var result = await MAuth.loginWithPin(username, pin);
    if (result.profile.role !== 'admin' && result.profile.role !== 'superadmin') {
      await MAuth.logout();
      throw new Error('Esta cuenta no tiene acceso administrativo.');
    }

    if (MAuth.needsPasswordChange(result.user)) {
      cM('mo-priv');
      resetPriv();
      mAuthShowChangePin(result.profile);
      return;
    }

    clrLK(username);
    cM('mo-priv');
    resetPriv();
    startSes(MAuth.buildSessionFromProfile(result.profile));
    MAuth.refreshManagedProfiles().catch(function () {});

  } catch (e) {
    // El callback de la UI registra el fallo una sola vez.
    onError(e.message);
  }
}

// ── doLogout ──────────────────────────────────────────────────
// ÚNICA vía de logout. Limpia estado local y llama signOut.
// El flag _authLogoutPending evita que el evento SIGNED_OUT
// dispare un segundo ciclo de limpieza.
function doLogout() {
  if (_authLogoutPending) return;
  _authLogoutPending = true;

  // 1. Guardar y limpiar estado local
  try { logAc('logout'); saveData(); } catch (e) { /* ignorar */ }
  clearInterval(sesTimer);
  E.ses       = null;
  E.cart      = [];
  E.turnStart = null;

  // 2. Mostrar login inmediatamente (el usuario no espera la red)
  renderLoginFromSupabase();

  // 3. Señalar cierre en Supabase en background, vía MAuth.logout()
  //    (única vía — no llamar SB.auth.signOut() directamente)
  if (window.SB_READY) {
    MAuth.logout().finally(function () {
      _authLogoutPending = false;
    });
  } else {
    _authLogoutPending = false;
  }
}

// ── mAuthSubscribeStateChange ─────────────────────────────────
// Escucha eventos de auth. Maneja solo SIGNED_OUT remoto.
// TOKEN_REFRESHED y SIGNED_IN son ignorados (manejados por flujo propio).
function mAuthSubscribeStateChange() {
  if (!window.SB_READY) return;

  window.SB.auth.onAuthStateChange(function (event) {
    // Supabase comparte la sesión entre pestañas. Si otra pestaña inicia como
    // un usuario distinto, reconciliar inmediatamente la interfaz y la cola local.
    if (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED' || event === 'USER_UPDATED') {
      setTimeout(function () {
        MAuth.reconcileSession().catch(function (e) {
          console.warn('[MAuth] reconciliación de sesión:', e.message);
        });
      }, 0);
      return;
    }

    if (event !== 'SIGNED_OUT') return;

    if (_authLogoutPending) {
      // Este SIGNED_OUT fue disparado por nuestro propio doLogout(). Ignorar.
      return;
    }

    // SIGNED_OUT remoto (expiración de JWT, logout desde otro dispositivo, etc.)
    // Solo actuar si hay sesión activa en el frontend.
    if (!E.ses) return;

    try { saveData(); } catch (e) { /* ignorar */ }
    clearInterval(sesTimer);
    E.ses       = null;
    E.cart      = [];
    E.turnStart = null;

    if (typeof notif === 'function') notif('⏰ Sesión cerrada. Vuelve a ingresar.');
    renderLoginFromSupabase();
  });
}

// Reconciliar también al volver a una pestaña que pudo quedar abierta con
// otro usuario. Esto evita que la interfaz muestre “empleado” cuando Auth ya
// está conectado como Crisalida u otra cuenta.
document.addEventListener('visibilitychange', function () {
  if (!document.hidden && window.MAuth && typeof MAuth.reconcileSession === 'function') {
    MAuth.reconcileSession().catch(function () {});
  }
});
window.addEventListener('focus', function () {
  if (window.MAuth && typeof MAuth.reconcileSession === 'function') {
    MAuth.reconcileSession().catch(function () {});
  }
});

// ── mAuthShowChangePin ────────────────────────────────────────
// Muestra el modal de cambio de PIN obligatorio.
// profile: objeto con display_name y role.
function mAuthShowChangePin(profile) {
  document.getElementById('LS').style.display = 'none';
  document.getElementById('MA').style.display = 'none';

  var modal = document.getElementById('mo-chpin');
  if (!modal) { console.error('[MAuth] Modal #mo-chpin no encontrado'); return; }

  // textContent es seguro: no necesita san()
  var nameEl = document.getElementById('chpin-name');
  if (nameEl) nameEl.textContent = profile ? profile.display_name : 'Usuario';

  var roleEl = document.getElementById('chpin-role');
  if (roleEl) {
    var labels = { superadmin: 'SuperAdmin', admin: 'Admin', empleado: 'Empleado', consultor: 'Consultor' };
    roleEl.textContent = profile ? (labels[profile.role] || '') : '';
  }

  var errEl = document.getElementById('chpin-err');
  if (errEl) errEl.textContent = '';

  var inp1 = document.getElementById('chpin-new');
  var inp2 = document.getElementById('chpin-confirm');
  if (inp1) inp1.value = '';
  if (inp2) inp2.value = '';

  var btn = document.getElementById('chpin-btn');
  if (btn) { btn.disabled = false; btn.textContent = '✅ Confirmar nuevo PIN'; }

  // Guardar profile pendiente
  window._pendingProfile = profile || null;

  modal.style.display = 'flex';
}

// ── mAuthConfirmChangePin ─────────────────────────────────────
async function mAuthConfirmChangePin() {
  // Validar profile pendiente antes de hacer nada
  if (!window._pendingProfile) {
    console.error('[MAuth] mAuthConfirmChangePin: _pendingProfile es null. Flujo inválido.');
    var errEl0 = document.getElementById('chpin-err');
    if (errEl0) errEl0.textContent = 'Error interno. Vuelve a iniciar sesión.';
    return;
  }

  var profile   = window._pendingProfile;
  var errEl     = document.getElementById('chpin-err');
  var btn       = document.getElementById('chpin-btn');
  var newPin     = (document.getElementById('chpin-new')    || {}).value || '';
  var confirmPin = (document.getElementById('chpin-confirm') || {}).value || '';

  newPin     = newPin.trim();
  confirmPin = confirmPin.trim();

  if (errEl) errEl.textContent = '';

  // Solo dígitos
  if (!/^\d+$/.test(newPin)) {
    if (errEl) errEl.textContent = 'El PIN debe contener solo números';
    return;
  }

  // Longitud mínima por rol
  var minLen = { superadmin: 8, admin: 6, empleado: 4, consultor: 4 };
  var required = minLen[profile.role] || 4;
  if (newPin.length < required) {
    if (errEl) errEl.textContent = 'Mínimo ' + required + ' dígitos para el rol ' + profile.role;
    return;
  }

  // Coincidencia
  if (newPin !== confirmPin) {
    if (errEl) errEl.textContent = 'Los PINs no coinciden';
    return;
  }

  if (btn) { btn.disabled = true; btn.textContent = 'Guardando...'; }

  try {
    await MAuth.changePIN(newPin);

    var modal = document.getElementById('mo-chpin');
    if (modal) modal.style.display = 'none';

    var ses = MAuth.buildSessionFromProfile(profile);
    window._pendingProfile = null;

    if (typeof notif === 'function') notif('✅ PIN actualizado. Bienvenido/a.');
    startSes(ses);

  } catch (e) {
    if (errEl) errEl.textContent = e.message;
    if (btn) { btn.disabled = false; btn.textContent = '✅ Confirmar nuevo PIN'; }
  }
}

// ── openPrivWithSupabase ──────────────────────────────────────
// Reemplaza openPriv() cuando Supabase está activo.
// Carga los perfiles privilegiados y los muestra para seleccionar.
async function openPrivWithSupabase() {
  if (!window.SB_READY) {
    _renderLoginConnError('Servidor de autenticación no disponible.');
    return;
  }

  _privBuf = '';
  window._privSelectedUsername = null;

  // Primer paso: pedir únicamente el NOMBRE DE USUARIO.
  // Nunca aceptar un valor formado solo por números: normalmente significa
  // que el usuario escribió por error su PIN en este campo.
  var username = prompt('Escribe tu USUARIO administrativo (no el PIN):', '');
  if (username === null) return;
  username = String(username || '').trim().toLowerCase();

  if (/^\d+$/.test(username)) {
    if (typeof notif === 'function') {
      notif('⚠️ Aquí debes escribir tu usuario, no tu PIN.');
    }
    return;
  }
  if (!/^[a-z][a-z0-9_]{2,31}$/.test(username)) {
    if (typeof notif === 'function') notif('⚠️ Usuario administrativo inválido');
    return;
  }

  window._privSelectedUsername = username;
  var pe = document.getElementById('priv-err'); if (pe) pe.textContent = '';
  var pl = document.getElementById('priv-lock'); if (pl) pl.style.display = 'none';
  var container = document.getElementById('priv-user-select');
  if (container) { container.innerHTML = ''; container.style.display = 'none'; }

  // Segundo paso: pedir el PIN sin repetir ni revelar el usuario introducido.
  var sub = document.getElementById('priv-sub-hint');
  if (sub) sub.textContent = 'Introduce tu PIN administrativo';
  buildPrivDots(8);
  buildPrivPad();
  checkPrivLock();
  aM('mo-priv');
}

// Construye un selector de usuario dentro del modal privado (si hay >1 admin)
function _buildPrivUserSelector() {
  return;
}

function mAuthSelectPrivUser(username, displayName, role) {
  window._privSelectedUsername = username;
  _privBuf = '';

  var sub = document.getElementById('priv-sub-hint');
  if (sub) sub.textContent = 'Introduce tu código de acceso';

  var pinLen = { superadmin: 8, admin: 6 }[role] || 6;
  buildPrivDots(pinLen);
  updPrivDots(_privBuf);

  var pe = document.getElementById('priv-err');
  if (pe) pe.textContent = '';
}

function _findPrivUsernameByPinLength(pin) {
  return window._privSelectedUsername || null;
}

// MUSTAPAN BUILD: 20260819-consumo-personal-colores-pago-v52
