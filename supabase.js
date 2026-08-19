// ============================================================
// supabase.js — Cliente Supabase para MUSTAPAN
// Cargar DESPUÉS del CDN de @supabase/supabase-js@2
// ============================================================

(function () {
  'use strict';

  // ── Configuración ──────────────────────────────────────────
  // URL real del proyecto
  const SUPABASE_URL = 'https://lxokbpkqypvcqilkceis.supabase.co';

  // Key pública del frontend.
  // Puede ser publishable key moderna (sb_publishable_...)
  // o la anon JWT legacy.
  const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imx4b2ticGtxeXB2Y3FpbGtjZWlzIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzU1NzgyMDYsImV4cCI6MjA5MTE1NDIwNn0.lxvtw5GULdpps5sPP8FzaYH6VTEYhxMvnmDWVtOlIiA';

  // Deben coincidir EXACTAMENTE con tu migración de usuarios
  const PIN_SUFFIX = '_mustapan2026';
  const EMAIL_DOMAIN = 'mustapan.local';

  // ── Validaciones mínimas ───────────────────────────────────
  const hasValidUrl = typeof SUPABASE_URL === 'string'
    && /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(SUPABASE_URL);

  const hasValidKey = typeof SUPABASE_ANON_KEY === 'string'
    && SUPABASE_ANON_KEY.trim() !== ''
    && SUPABASE_ANON_KEY !== 'PEGA_AQUI_TU_SB_PUBLISHABLE_KEY'
    && SUPABASE_ANON_KEY !== 'TU_ANON_KEY';

  if (typeof window.supabase === 'undefined' || typeof window.supabase.createClient !== 'function') {
    console.error('[MUSTAPAN] Error: @supabase/supabase-js no está cargado. Verifica el CDN.');
    window.SB = null;
    window.SB_READY = false;
    return;
  }

  if (!hasValidUrl || !hasValidKey) {
    console.error('[MUSTAPAN] Error: configuración de Supabase incompleta o inválida.');
    window.SB = null;
    window.SB_READY = false;
    return;
  }

  // ── Crear cliente ──────────────────────────────────────────
  const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: false,
      storageKey: 'mustapan_auth'
    }
  });

  // ── Helpers globales para auth.js ──────────────────────────
  function buildEmail(username) {
    return `${String(username || '').toLowerCase().trim()}@${EMAIL_DOMAIN}`;
  }

  function buildPassword(pin) {
    return `${String(pin || '').trim()}${PIN_SUFFIX}`;
  }

  // ── Exponer globalmente ────────────────────────────────────
  window.SB = sb;
  window.SB_READY = true;
  window.SB_EMAIL = buildEmail;
  window.SB_PASS = buildPassword;
  window.SB_EMAIL_DOMAIN = EMAIL_DOMAIN;
  window.SB_PIN_SUFFIX = PIN_SUFFIX;
  window.SB_PROJECT_URL = SUPABASE_URL;
  window.SB_PUBLIC_KEY = SUPABASE_ANON_KEY;

  console.info('[MUSTAPAN] Supabase inicializado correctamente.');
})();

/* ═══════════ MUSTAPAN SYNC SERIALIZADO (MP2) ════════════════════════════
   Una sola cola, una sola lectura/escritura a la vez y solo con sesión.
   Clientes, productos, ventas, gastos y pedidos usan sus tablas canónicas;
   MP2 queda para fiados y módulos locales que aún no tienen API propia. */
(function () {
  'use strict';
  var TB = 'sync_items';
  var ARRAYS = {
    usuario: 'us',
    fiado: 'fiados',
    bitacora: 'bita',
    receta: 'calcRecipes',
    cierre: 'cierres',
    merma: 'mermas',
    tasa: 'tasaHist',
    preciohist: 'precioHist',
    produccion: 'producciones',
    fallido: 'fallidos'
  };
  var sig = Object.create(null);
  var tablaOK = null;
  var ultimoError = '';
  var pendientes = 0;
  var timer = null;
  var syncEnCurso = null;
  var pendPush = [];
  var iniciado = false;

  function getE() { return window.E; }
  function rolActual() {
    var e = getE();
    return e && e.ses ? String(e.ses.rol || '') : '';
  }
  function tipoPermitido(tipo, operacion) {
    // sync_items queda exclusivamente como archivo histórico de tasas y precios.
    // Ningún dominio operativo o financiero vuelve a duplicarse aquí.
    var rol = rolActual();
    return (rol === 'superadmin' || rol === 'admin')
      && ['tasa','preciohist'].indexOf(String(tipo || '')) >= 0;
  }
  function tiposLecturaPermitidos() {
    var all = Object.keys(ARRAYS).concat(['precio','tasa','fiado']);
    return all.filter(function (tipo, idx) { return all.indexOf(tipo) === idx && tipoPermitido(tipo,'select'); });
  }
  function fechaCaracasClave(valor) {
    var d = valor ? new Date(valor) : new Date();
    if (isNaN(d.getTime())) return '';
    try {
      var partes = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Caracas', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d);
      var o = {};
      partes.forEach(function (x) { if (x.type !== 'literal') o[x.type] = x.value; });
      return String(o.year || '') + '-' + String(o.month || '') + '-' + String(o.day || '');
    } catch (e) { return d.toISOString().slice(0, 10); }
  }
  function fiadoVisibleEmpleado(f, e) {
    e = e || getE();
    if (!e || !e.ses || e.ses.rol !== 'empleado') return true;
    return !!f && String(f.eId || '') === String(e.ses.id || '') && fechaCaracasClave(f.ts) === fechaCaracasClave(new Date());
  }
  function hash(o) {
    var t = '';
    try {
      t = JSON.stringify(o, function (k, v) {
        return (k === '_upd' || k === '_locTs' || k === '_prBsSync' || k === '_cloud' || k === 'syncId') ? undefined : v;
      });
    } catch (e) { return '0'; }
    var h = 0;
    for (var i = 0; i < t.length; i += 1) h = ((h << 5) - h + t.charCodeAt(i)) | 0;
    return t.length + ':' + h;
  }
  function claveDe(tipo, o, idx) {
    if (o && o.id !== undefined && o.id !== null && o.id !== '') return String(o.id);
    if (o && o.ts) return String(tipo) + '_' + String(o.ts).replace(/[^0-9]/g, '').slice(0, 17);
    return String(tipo) + '_i' + String(idx);
  }
  function fpVenta(v) {
    return String(v.ts || '').slice(0, 19) + '|' + Number(v.tot || 0).toFixed(2) + '|' + String(v.eId || '');
  }
  async function getSession() {
    try {
      if (!window.SB || !window.SB.auth) return null;
      var r = await window.SB.auth.getSession();
      return r && r.data ? r.data.session : null;
    } catch (e) { return null; }
  }
  async function listo() { return !!(window.SB && window.E && await getSession()); }
  function manejarError(e) {
    var m = (e && e.message) ? String(e.message) : String(e || 'Error de sincronización');
    ultimoError = m.slice(0, 180);
    if (/sync_items|does not exist|relation|42P01|schema cache/i.test(m)) tablaOK = false;
    console.warn('[MP2]', m);
  }
  async function upsert(tipo, itemId, data, fecha) {
    if (['tasa','preciohist'].indexOf(String(tipo || '')) < 0) return false;
    if (!(await listo())) throw new Error('Sin sesión autenticada');
    var op = sig[tipo + '|' + String(itemId)] ? 'update' : 'insert';
    if (!tipoPermitido(String(tipo), op)) return false;
    var updated = fecha || data._upd || new Date().toISOString();
    var r;
    if (String(tipo) === 'fiado' && window.SB.rpc) {
      var fiadoPayload = Object.assign({}, data);
      delete fiadoPayload._cloud;
      delete fiadoPayload.syncId;
      r = await window.SB.rpc('upsert_fiado_v2', { p_fiado: fiadoPayload });
      if (r && r.error) throw new Error(r.error.message || 'Error guardando fiado');
      if (r && r.data && typeof r.data === 'object') {
        var rem = Array.isArray(r.data) ? r.data[0] : r.data;
        if (rem) Object.assign(data, rem, { _cloud: true });
      }
    } else {
      r = await window.SB.from(TB).upsert({
        clave: String(tipo) + '|' + String(itemId),
        tipo: String(tipo),
        item_id: String(itemId),
        data: data,
        updated_at: updated
      }, { onConflict: 'clave' });
      if (r && r.error) throw new Error(r.error.message || 'Error guardando sync_items');
    }
    tablaOK = true;
    return true;
  }
  async function push(tipo, obj) {
    // Estos dominios ya tienen tablas y RPC canónicas. Nunca se vuelven a
    // duplicar en sync_items, ni siquiera como respaldo.
    if (['fiado','produccion','cliente','usuario','receta','cierre','merma','venta','anulacion','gasto'].indexOf(String(tipo)) >= 0) return false;
    if (!obj || !tipoPermitido(String(tipo),'insert')) return false;
    if (tipo === 'fiado' && !fiadoVisibleEmpleado(obj, getE())) return false;
    if (!(await listo())) {
      pendPush.push([tipo, obj]);
      return false;
    }
    var k = claveDe(tipo, obj, 0);
    obj._upd = new Date().toISOString();
    try {
      await upsert(tipo, k, obj, obj._upd);
      sig[tipo + '|' + k] = hash(obj);
      return true;
    } catch (e) {
      manejarError(e);
      pendPush.push([tipo, obj]);
      return false;
    }
  }
  async function vaciarPendientes() {
    if (!pendPush.length || !(await listo())) return;
    var lote = pendPush.splice(0, pendPush.length);
    for (var i = 0; i < lote.length; i += 1) await push(lote[i][0], lote[i][1]);
  }
  async function pushPrecio(p) { return false; }
  async function pushVenta(v) { return false; }
  async function pushAnulacion(v) { return false; }
  async function pushConfig() { return false; }

  async function subirCambios(forzar) {
    // El barrido completo de estado local queda desactivado. Las mutaciones
    // canónicas se envían en el momento de la operación y la fotografía oficial
    // de Supabase es la única fuente de lectura.
    await vaciarPendientes();
    pendientes = 0;
    return 0;
  }

  async function pull(silent) {
    // `sync_items` ya no alimenta la interfaz. Todo se obtiene desde la RPC
    // app_sync_snapshot_v3, que aplica permisos y versiones por dominio.
    if (window.MUSTAPAN_API && typeof window.MUSTAPAN_API.unifiedSync === 'function') {
      await window.MUSTAPAN_API.unifiedSync(false);
    }
    return 0;
  }

  function serializar(trabajo) {
    if (syncEnCurso) return syncEnCurso;
    syncEnCurso = Promise.resolve().then(trabajo);
    syncEnCurso = syncEnCurso.then(function (r) { syncEnCurso = null; return r; }, function (e) { syncEnCurso = null; manejarError(e); return { subidos: 0, recibidos: 0 }; });
    return syncEnCurso;
  }
  function sincronizar(localPrimero, silencioso) {
    return serializar(async function () {
      if (!(await listo())) return { subidos: 0, recibidos: 0 };
      await vaciarPendientes();
      if (window.MUSTAPAN_API && typeof window.MUSTAPAN_API.sync === 'function') {
        await window.MUSTAPAN_API.sync(!silencioso);
      }
      if (!silencioso && typeof window.notif === 'function') window.notif('☁️ Todo sincronizado desde Supabase');
      return { subidos: 0, recibidos: 0 };
    });
  }
  function agendar() { return; }
  async function borrar(tipo, id) { return false; }
  async function nube() {
    var st = window.MUSTAPAN_API && window.MUSTAPAN_API.unifiedState
      ? window.MUSTAPAN_API.unifiedState() : null;
    return st ? { esquema: st.schema_version, versiones: st.versions, cambiado: st.changed_domains } : null;
  }
  async function sesion() {
    var s = await getSession();
    if (!s) return { hay: false, motivo: 'Sin sesión en la nube' };
    return { hay: true, email: (s.user && s.user.email) || '?', rol: (s.user && s.user.role) || 'authenticated' };
  }
  async function forzarClientes() {
    if (window.MUSTAPAN_API && window.MUSTAPAN_API.migrateClients) {
      await window.MUSTAPAN_API.migrateClients();
      return 'Clientes migrados y sincronizados mediante la tabla canónica clients.';
    }
    return 'El sincronizador principal de clientes todavía no está disponible.';
  }
  async function subirTodoSeguro() {
    if (window.MUSTAPAN_API && typeof window.MUSTAPAN_API.resetUnifiedSync === 'function') {
      await window.MUSTAPAN_API.resetUnifiedSync();
    }
    return { subidos: 0, recibidos: 0 };
  }

  window.MP2 = {
    push: push,
    pushPrecio: pushPrecio,
    pull: pull,
    subir: subirCambios,
    nube: nube,
    sesion: sesion,
    forzarClientes: forzarClientes,
    borrar: borrar,
    pushAnulacion: pushAnulacion,
    pushConfig: pushConfig,
    pushVenta: pushVenta,
    todo: function (silencioso) { return sincronizar(false, !!silencioso); },
    agendar: agendar,
    forzarTodo: subirTodoSeguro,
    estado: function () { return { tabla: tablaOK, pendientes: pendientes + pendPush.length, auxiliar: true, error: ultimoError, sincronizando: !!syncEnCurso }; },
    tabla: TB
  };

  function instalarGuardado() { return true; }
  async function arrancar() {
    if (iniciado || !window.E || !window.SB) return;
    if (!(await getSession())) return;
    iniciado = true;
    if (window.MUSTAPAN_API && typeof window.MUSTAPAN_API.unifiedSync === 'function') {
      window.MUSTAPAN_API.unifiedSync(false).catch(function () {});
    }
  }
  var espera = setInterval(function () {
    arrancar();
    if (iniciado) clearInterval(espera);
  }, 1000);
  if (window.SB && window.SB.auth && window.SB.auth.onAuthStateChange) {
    window.SB.auth.onAuthStateChange(function (event, session) {
      if (session) { iniciado = false; setTimeout(arrancar, 0); }
      else iniciado = false;
    });
  }

  window.MP2_SYNC_NOW = function () { return sincronizar(false, false); };

  function pintarEstado() {
    try {
      var nf = window.E && Array.isArray(window.E.fallidos) ? window.E.fallidos.length : 0;
      if (typeof window.MP_SET_SECONDARY_SYNC_STATUS === 'function') {
        window.MP_SET_SECONDARY_SYNC_STATUS({
          error: tablaOK === false,
          rejected: nf,
          pending: 0,
          auxiliary_pending: pendientes + pendPush.length,
          syncing: !!syncEnCurso
        });
      }
    } catch (e) {}
  }
  setInterval(pintarEstado, 3000);
})();


/* ===== Limpieza permanente de elementos visuales legados ===== */
(function(){
  function limpiar(){
    try{
      ['mp-version','mp2-badge'].forEach(function(id){var el=document.getElementById(id);if(el)el.remove();});
    }catch(e){}
  }
  limpiar();
  document.addEventListener('DOMContentLoaded',limpiar);
  setInterval(limpiar,2000);
})();
