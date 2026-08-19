(function () {
  'use strict';

  var API_BASE = 'https://mustapan-backend-api.mustapan123.workers.dev';
  var CATEGORY_BY_ID = Object.create(null);
  var CATEGORY_BY_SLUG = Object.create(null);
  var ACTIVE_SESSION_ID = null;
  var LAST_SYNC_AT = null;
  var LAST_REMOTE_SIGNATURE = null;
  var SYNCING_BOOTSTRAP = false;
  var AUTO_SYNC_TIMER = null;
  var AUTO_SYNC_MS = window.matchMedia && window.matchMedia('(min-width: 768px)').matches ? 8000 : 12000;
  var QUEUE_KEY_PREFIX = 'mustapan_offline_queue_v2:';
  var LEGACY_QUEUE_KEY = 'mustapan_offline_queue_v1';
  var QUEUE_OWNER_ID = null;
  var QUEUE_FLUSH_PROMISE = null;
  var offlineQueue = [];
  var HOOKS_READY = false;
  var HOOK_RETRY_TIMER = null;
  var SETTINGS_DIRTY_UNTIL = 0;
  var SECONDARY_SYNC_STATE = null;
  var PENDING_SINCE = null;

  function currentQueueOwner() {
    return window.E && E.ses && E.ses.id ? String(E.ses.id) : null;
  }

  function queueKey(ownerId) {
    return QUEUE_KEY_PREFIX + String(ownerId || 'none');
  }

  function sanitizeQueuedItem(item) {
    if (!item || typeof item !== 'object') return item;
    if (item.action === 'product_save' && item.payload) {
      var payload = deepClone(item.payload);
      var fixedStock = normalizeProductStockForApi(payload);
      if (fixedStock !== null) payload.stk = fixedStock;
      item.payload = payload;
    }
    return item;
  }

  function readQueueFor(ownerId) {
    if (!ownerId) return [];
    try {
      var raw = localStorage.getItem(queueKey(ownerId));
      var list = raw ? JSON.parse(raw) : [];
      return Array.isArray(list) ? list.filter(function (item) {
        return !item.owner_user_id || String(item.owner_user_id) === String(ownerId);
      }).map(sanitizeQueuedItem) : [];
    } catch (e) { return []; }
  }

  function bindQueueToCurrentUser() {
    var ownerId = currentQueueOwner();
    if (String(ownerId || '') === String(QUEUE_OWNER_ID || '')) return ownerId;
    QUEUE_OWNER_ID = ownerId;
    offlineQueue = readQueueFor(ownerId);

    // Migración única de la cola vieja: solo se adjudica al usuario que está
    // autenticado en el momento de actualizar la app.
    if (ownerId) {
      try {
        var legacyRaw = localStorage.getItem(LEGACY_QUEUE_KEY);
        var legacy = legacyRaw ? JSON.parse(legacyRaw) : [];
        if (Array.isArray(legacy) && legacy.length) {
          var quarantine = [];
          legacy.forEach(function (item) {
            var payload = item && item.payload ? item.payload : {};
            var declaredOwner = payload.eId || payload.cashier_id || payload.created_by || null;
            var critical = item.action === 'sale_create' || item.action === 'fiado_save' || item.action === 'fiado_stock' || item.action === 'fiado_restore';
            if (critical && (!declaredOwner || String(declaredOwner) !== String(ownerId))) {
              quarantine.push(item);
              return;
            }
            item.owner_user_id = String(ownerId);
            item.owner_username = E.ses && E.ses.user ? String(E.ses.user) : '';
            if (!offlineQueue.some(function (q) { return q.id === item.id; })) offlineQueue.push(item);
          });
          if (quarantine.length) {
            localStorage.setItem('mustapan_offline_queue_legacy_quarantine', JSON.stringify(quarantine));
            safeNotif('⚠️ Hay operaciones antiguas sin propietario en Diagnóstico; no se procesaron automáticamente');
          }
          localStorage.removeItem(LEGACY_QUEUE_KEY);
        }
      } catch (e) {}
      writeQueue();
    }
    return ownerId;
  }

  function writeQueue() {
    try {
      if (QUEUE_OWNER_ID) localStorage.setItem(queueKey(QUEUE_OWNER_ID), JSON.stringify(offlineQueue));
    } catch (e) {}
    updateSyncBadge();
  }

  function queuePayloadKey(action, payload) {
    payload = payload || {};
    var id = payload.syncId || payload.id || payload.client_key || '';
    return String(action || '') + '|' + String(id || '');
  }

  function enqueueOffline(action, payload) {
    var ownerId = bindQueueToCurrentUser();
    if (!ownerId) {
      safeNotif('❌ No se pudo guardar: sesión no identificada');
      return false;
    }
    var cleanPayload = deepClone(payload || {});
    if (action === 'product_save') {
      var fixedStock = normalizeProductStockForApi(cleanPayload);
      if (fixedStock !== null) cleanPayload.stk = fixedStock;
    }
    var qKey = queuePayloadKey(action, cleanPayload);
    if (qKey.slice(-1) !== '|' && offlineQueue.some(function (item) {
      return queuePayloadKey(item.action, item.payload) === qKey;
    })) {
      writeQueue();
      return true;
    }
    offlineQueue.push({
      id: Date.now() + '_' + Math.random().toString(36).slice(2, 8),
      action: action,
      payload: cleanPayload,
      ts: new Date().toISOString(),
      owner_user_id: String(ownerId),
      owner_username: E.ses && E.ses.user ? String(E.ses.user) : '',
      owner_display_name: E.ses && E.ses.nom ? String(E.ses.nom) : ''
    });
    writeQueue();
    return true;
  }

  function removeQueueItem(id) {
    offlineQueue = offlineQueue.filter(function (item) { return item.id !== id; });
    writeQueue();
  }

  function hasQueuedSettings() {
    return offlineQueue.some(function (item) { return item.action === 'settings_save' || item.action === 'categories_save' || item.action === 'category_delete'; });
  }

  function markSettingsDirty(ms) {
    SETTINGS_DIRTY_UNTIL = Date.now() + (ms || 12000);
  }

  function clearSettingsDirty() {
    SETTINGS_DIRTY_UNTIL = 0;
  }

  function shouldKeepLocalSettings() {
    return Date.now() < SETTINGS_DIRTY_UNTIL || hasQueuedSettings();
  }

  function ensureSyncBadge() {
    var badge = document.getElementById('sync-status-badge');
    if (!badge) return;

    if (!badge.dataset.syncBound) {
      badge.dataset.syncBound = '1';
      badge.title = 'Toca para sincronizar ahora';
      badge.style.cursor = 'pointer';
      badge.addEventListener('click', function () {
        var rejected = window.E && Array.isArray(E.fallidos) ? E.fallidos.length : 0;
        if ((SECONDARY_SYNC_STATE && Number(SECONDARY_SYNC_STATE.rejected || 0) > 0) || rejected > 0) {
          if (typeof window.mpOpenRejectedHistory === 'function') {
            window.mpOpenRejectedHistory();
            return;
          }
        }
        var secondaryPending = SECONDARY_SYNC_STATE ? Number(SECONDARY_SYNC_STATE.pending || 0) : 0;
        if (offlineQueue.length + secondaryPending > 0 && typeof window.mpOpenPendingHistory === 'function') {
          window.mpOpenPendingHistory();
          return;
        }
        if (window.E && window.E.ses) forceFullSync(true);
        if (typeof window.MP2_SYNC_NOW === 'function') window.MP2_SYNC_NOW();
      });
    }
    updateSyncBadge();
  }

  function paintSyncBadge(badge, text, background, color) {
    badge.textContent = text;
    badge.style.background = background;
    badge.style.color = color;
    badge.style.display = 'inline-block';
  }

  function hideSyncBadge(badge) {
    badge.textContent = '';
    badge.style.display = 'none';
  }

  function updateSyncBadge(stateText) {
    var badge = document.getElementById('sync-status-badge');
    if (!badge) return;

    if (stateText === 'Sesion local') {
      paintSyncBadge(badge, '⚠️ Sesión local — no sincroniza', '#FDEDED', '#B02020');
      return;
    }

    if (window.MP_NET && window.MP_NET.isOffline()) {
      paintSyncBadge(badge, '📴 Sin conexión confirmada · ' + offlineQueue.length + ' pendiente(s)', '#FFF8CC', '#7A5A00');
      return;
    }

    if (SECONDARY_SYNC_STATE && SECONDARY_SYNC_STATE.error) {
      paintSyncBadge(badge, '⚠️ Sincronización con error', '#FDEDED', '#B02020');
      return;
    }

    var localRejected = window.E && Array.isArray(E.fallidos) ? E.fallidos.length : 0;
    var stateRejected = SECONDARY_SYNC_STATE ? Number(SECONDARY_SYNC_STATE.rejected || 0) : 0;
    var rejectedCount = Math.max(localRejected, stateRejected);
    if (rejectedCount > 0) {
      badge.title = 'Toca para ver qué registro fue rechazado y por qué';
      paintSyncBadge(badge, '⚠️ ' + rejectedCount + ' registro(s) rechazado(s) · Ver detalle', '#FFE5CC', '#8B3A00');
      return;
    }

    // Las sincronizaciones normales trabajan en silencio para no invadir la pantalla.
    if (SYNCING_BOOTSTRAP || (SECONDARY_SYNC_STATE && SECONDARY_SYNC_STATE.syncing)) {
      hideSyncBadge(badge);
      return;
    }

    var secondaryPending = SECONDARY_SYNC_STATE ? Number(SECONDARY_SYNC_STATE.pending || 0) : 0;

    // Only operational records are presented as "pending".
    // Rates and price-history entries are auxiliary and shown separately.
    var totalPending = offlineQueue.length;
    if (totalPending > 0) {
      if (!PENDING_SINCE) PENDING_SINCE = Date.now();
      if (Date.now() - PENDING_SINCE > 45000) {
        paintSyncBadge(badge, '⚠️ ' + totalPending + ' pendiente(s)', '#FFE5CC', '#8B3A00');
      } else {
        hideSyncBadge(badge);
      }
      return;
    }
    PENDING_SINCE = null;

    if (stateText && stateText.toLowerCase().indexOf('error') >= 0) {
      paintSyncBadge(badge, '⚠️ ' + stateText, '#FFE5CC', '#8B3A00');
      return;
    }

    // Cuando todo está sincronizado, no ocupa espacio ni tapa controles.
    hideSyncBadge(badge);
  }

  window.MP_SET_SECONDARY_SYNC_STATUS = function (state) {
    SECONDARY_SYNC_STATE = state || null;
    ensureSyncBadge();
    updateSyncBadge();
  };

  function safeNotif(message) {
    try {
      if (typeof notif === 'function') notif(message);
    } catch (e) {}
  }

  function deepClone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function actionLabel(action) {
    var labels = {
      sale_create: 'Venta',
      expense_create: 'Gasto',
      client_save: 'Cliente',
      product_save: 'Producto',
      settings_save: 'Configuración',
      categories_save: 'Categorías',
      category_delete: 'Eliminar categoría',
      order_create: 'Pedido',
      order_status: 'Estado de pedido',
      fiado_save: 'Fiado',
      fiado_stock: 'Inventario de fiado',
      fiado_restore: 'Devolución de stock de fiado'
    };
    return labels[String(action || '')] || String(action || 'Operación desconocida');
  }

  function pendingPayloadSummary(item) {
    var p = item && item.payload || {};
    var a = String(item && item.action || '');
    if (a === 'product_save') {
      return 'Producto: ' + String(p.nom || p.name || '—')
        + ' · Stock: ' + String(p.stk == null ? 'ilimitado' : p.stk)
        + ' · Precio: $' + Number(p.pr != null ? p.pr : p.price_usd || 0).toFixed(2);
    }
    if (a === 'sale_create') {
      return 'Venta: $' + Number(p.tot != null ? p.tot : p.total_usd || 0).toFixed(2)
        + ' · ' + (Array.isArray(p.items) ? p.items.length : 0) + ' producto(s)';
    }
    if (a === 'expense_create') {
      return 'Gasto: ' + String(p.desc || p.description || '—')
        + ' · $' + Number(p.monto != null ? p.monto : p.amount_usd || 0).toFixed(2);
    }
    if (a === 'fiado_restore') {
      return 'Devolución pendiente del fiado '+String(p.id||'—')+' · '+String(p.reason||'');
    }
    if (a === 'order_create' || a === 'order_status') {
      return 'Pedido: ' + String(p.cli || p.client_name || p.id || '—');
    }
    return String(p.nom || p.name || p.id || 'Datos guardados localmente');
  }

  function pendingProductConfirmed(payload) {
    payload = payload || {};
    var id = String(payload.id || '');
    var name = String(payload.nom || payload.name || '').trim().toLowerCase();
    var current = (window.E && Array.isArray(E.prods) ? E.prods : []).find(function (p) {
      return (id && String(p.id) === id)
        || (name && String(p.nom || '').trim().toLowerCase() === name);
    });
    if (!current) return false;
    var wantedStock = normalizeProductStockForApi(payload);
    var currentStock = normalizeProductStockForApi(current);
    var wantedPrice = Number(payload.pr != null ? payload.pr : payload.price_usd || 0);
    var currentPrice = Number(current.pr || 0);
    return wantedStock === currentStock && Math.abs(wantedPrice - currentPrice) < 0.0001;
  }

  function pendingSaleConfirmed(payload) {
    payload = payload || {};
    var syncId = String(payload.syncId || '');
    var id = String(payload.id || '');
    var total = Number(payload.tot != null ? payload.tot : payload.total_usd || 0);
    var ts = payload.ts ? new Date(payload.ts).getTime() : 0;
    return (window.E && Array.isArray(E.ventas) ? E.ventas : []).some(function (sale) {
      if (syncId && String(sale.syncId || '') === syncId) return true;
      if (id && String(sale.id || '') === id) return true;
      var saleTs = sale.ts ? new Date(sale.ts).getTime() : 0;
      return Math.abs(Number(sale.tot || 0) - total) < 0.005
        && ts && saleTs && Math.abs(saleTs - ts) < 120000
        && String(sale.eId || '') === String(payload.eId || '');
    });
  }

  function pendingItemConfirmed(item) {
    // This is only a local hint. Final confirmation must come from Supabase.
    if (!item) return false;
    if (item.action === 'product_save') return pendingProductConfirmed(item.payload);
    return false;
  }

  function saleSyncKey(payload) {
    payload = payload || {};
    var key = String(payload.syncId || (
      'sale_' + String(payload.ts || '') + '_' + String(payload.id || '') + '_' + String(payload.eId || '')
    )).replace(/[^a-zA-Z0-9_.:-]/g, '_');
    return key;
  }

  async function serverConfirmsProduct(payload) {
    if (!window.SB) return false;
    payload = payload || {};
    var query = window.SB.from('products').select('id,name,stock,price_usd,updated_at').limit(1);
    if (isUuid(payload.id)) query = query.eq('id', payload.id);
    else if (payload.nom || payload.name) query = query.ilike('name', String(payload.nom || payload.name));
    else return false;

    var result = await query;
    if (result && result.error) throw new Error(result.error.message || 'No se pudo verificar el producto');
    var row = result && Array.isArray(result.data) ? result.data[0] : null;
    if (!row) return false;

    var wantedStock = normalizeProductStockForApi(payload);
    var serverStock = row.stock == null ? null : Math.max(0, Math.round(Number(row.stock) || 0));
    var wantedPrice = Number(payload.pr != null ? payload.pr : payload.price_usd || 0);
    var serverPrice = Number(row.price_usd || 0);

    return wantedStock === serverStock && Math.abs(wantedPrice - serverPrice) < 0.0001;
  }

  async function serverConfirmsSale(payload) {
    if (!window.SB) return false;
    payload = payload || {};
    var syncKey = saleSyncKey(payload);
    if (!syncKey) return false;

    var result = await window.SB
      .from('sales')
      .select('id,total_usd,total_bs,sold_at,note')
      .ilike('note', '%[mp-sale:' + syncKey + ']%')
      .limit(1);

    if (result && result.error) throw new Error(result.error.message || 'No se pudo verificar la venta');
    var row = result && Array.isArray(result.data) ? result.data[0] : null;
    if (!row) return false;

    var localUsd = Number(payload.tot != null ? payload.tot : payload.total_usd || 0);
    var localBs = Number(payload.totBs != null ? payload.totBs : payload.total_bs || 0);
    return Math.abs(Number(row.total_usd || 0) - localUsd) < 0.005
      && Math.abs(Number(row.total_bs || 0) - localBs) < 0.51;
  }

  async function verifyPendingItemOnServer(item) {
    if (!item) return false;
    if (item.action === 'product_save') return serverConfirmsProduct(item.payload);
    if (item.action === 'sale_create') return serverConfirmsSale(item.payload);
    return false;
  }

  async function reconcilePendingQueueWithServer() {
    var ownerId = bindQueueToCurrentUser();
    if (!ownerId || !window.SB || !offlineQueue.length) {
      return { checked: 0, removed: 0, remaining: offlineQueue.length };
    }

    var checked = 0;
    var removedIds = [];
    for (var i = 0; i < offlineQueue.length; i += 1) {
      var item = offlineQueue[i];
      if (String(item.owner_user_id || '') !== String(ownerId)) continue;
      if (['sale_create', 'product_save'].indexOf(String(item.action || '')) < 0) continue;
      checked += 1;
      try {
        if (await verifyPendingItemOnServer(item)) removedIds.push(item.id);
      } catch (error) {
        console.warn('[MUSTAPAN API] verify pending:', error.message);
      }
    }

    if (removedIds.length) {
      offlineQueue = offlineQueue.filter(function (item) {
        return removedIds.indexOf(item.id) < 0;
      });
      writeQueue();
    }
    updateSyncBadge();
    return { checked: checked, removed: removedIds.length, remaining: offlineQueue.length };
  }

  function pruneConfirmedQueueItems() {
    var before = offlineQueue.length;
    offlineQueue = offlineQueue.filter(function (item) {
      return item.action === 'sale_create' ? true : !pendingItemConfirmed(item);
    });
    if (offlineQueue.length !== before) writeQueue();
    return before - offlineQueue.length;
  }

  window.MP_GET_PENDING_RECORDS = function () {
    bindQueueToCurrentUser();
    return offlineQueue.map(function (item) {
      var copy = deepClone(item);
      copy.action_label = actionLabel(item.action);
      copy.summary = pendingPayloadSummary(item);
      copy.server_confirmed = false;
      copy.status = 'pending';
      return copy;
    });
  };

  window.MP_RETRY_PENDING_RECORD = async function (id) {
    bindQueueToCurrentUser();
    var exists = offlineQueue.some(function (item) { return String(item.id) === String(id); });
    if (!exists) return false;
    await flushOfflineQueue();
    pruneConfirmedQueueItems();
    updateSyncBadge();
    return true;
  };

  window.MP_RETRY_ALL_PENDING = async function () {
    bindQueueToCurrentUser();
    await flushOfflineQueue();
    var localRemoved = pruneConfirmedQueueItems();
    var verified = await reconcilePendingQueueWithServer();
    updateSyncBadge();
    return {
      remaining: offlineQueue.length,
      confirmed_removed: localRemoved + Number(verified.removed || 0),
      server_checked: Number(verified.checked || 0)
    };
  };

  window.MP_DISCARD_PENDING_RECORD = function (id) {
    bindQueueToCurrentUser();
    var before = offlineQueue.length;
    removeQueueItem(id);
    return offlineQueue.length < before;
  };

  window.MP_PRUNE_CONFIRMED_PENDING = pruneConfirmedQueueItems;
  window.MP_VERIFY_PENDING_ON_SERVER = reconcilePendingQueueWithServer;

  function refreshRejectedCounter() {
    var count = window.E && Array.isArray(E.fallidos) ? E.fallidos.length : 0;
    SECONDARY_SYNC_STATE = Object.assign({}, SECONDARY_SYNC_STATE || {}, { rejected: count });
    ensureSyncBadge();
    updateSyncBadge();
    return count;
  }

  function rejectedRecordById(id) {
    if (!window.E || !Array.isArray(E.fallidos)) return null;
    return E.fallidos.find(function (record) {
      return String(record && record.id || '') === String(id || '');
    }) || null;
  }

  function removeRejectedRecord(id) {
    if (!window.E || !Array.isArray(E.fallidos)) return false;
    var before = E.fallidos.length;
    E.fallidos = E.fallidos.filter(function (record) {
      return String(record && record.id || '') !== String(id || '');
    });
    if (E.fallidos.length === before) return false;
    try { if (typeof window.saveData === 'function') window.saveData(); } catch (e) {}
    refreshRejectedCounter();
    return true;
  }

  window.MP_GET_REJECTED_RECORDS = function () {
    var records = window.E && Array.isArray(E.fallidos) ? E.fallidos : [];
    try { return deepClone(records); } catch (e) { return records.slice(); }
  };

  window.MP_RETRY_REJECTED_RECORD = async function (id) {
    var record = rejectedRecordById(id);
    if (!record) throw new Error('El registro rechazado ya no existe.');
    var ownerId = bindQueueToCurrentUser();
    if (!ownerId) throw new Error('No hay una sesión identificada.');
    if (record.owner_user_id && String(record.owner_user_id) !== String(ownerId)) {
      throw new Error('Este registro pertenece a otro usuario y no puede reintentarse desde esta sesión.');
    }
    if (!record.accion || !record.payload) {
      throw new Error('El registro no contiene los datos necesarios para reintentar.');
    }

    var retryPayload = deepClone(record.payload || {});
    if (record.accion === 'product_save') {
      var currentProduct = currentProductForRejected(retryPayload);
      if (currentProduct) retryPayload = deepClone(currentProduct);
      var correctedStock = normalizeProductStockForApi(retryPayload);
      if (correctedStock !== null) retryPayload.stk = correctedStock;
    }

    var queued = enqueueOffline(record.accion, retryPayload);
    if (!queued) throw new Error('No se pudo devolver el registro a la cola.');
    removeRejectedRecord(id);

    try {
      if (window.E && Array.isArray(E.bita)) {
        E.bita.push({
          id: 'b' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
          ts: new Date().toISOString(),
          a: 'reintento_rechazado',
          d: actionLabel(record.accion) + ' · ' + String(id || ''),
          e: E.ses && E.ses.nom || ''
        });
        if (typeof window.saveData === 'function') window.saveData();
      }
    } catch (eB) {}

    await flushOfflineQueue();
    refreshRejectedCounter();
    return true;
  };

  window.MP_RETRY_ALL_REJECTED = async function () {
    var records = window.E && Array.isArray(E.fallidos) ? E.fallidos.slice() : [];
    var success = 0;
    var errors = [];
    for (var i = 0; i < records.length; i += 1) {
      try {
        await window.MP_RETRY_REJECTED_RECORD(records[i].id);
        success += 1;
      } catch (error) {
        errors.push({
          id: records[i].id,
          action: records[i].accion,
          message: String(error && error.message || error)
        });
      }
    }
    return { success: success, errors: errors };
  };

  window.MP_DISCARD_REJECTED_RECORD = function (id) {
    var record = rejectedRecordById(id);
    if (!record) return false;
    var removed = removeRejectedRecord(id);
    if (removed) {
      try {
        if (window.E && Array.isArray(E.bita)) {
          E.bita.push({
            id: 'b' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
            ts: new Date().toISOString(),
            a: 'descarte_rechazado',
            d: actionLabel(record.accion) + ' · ' + String(id || ''),
            e: E.ses && E.ses.nom || ''
          });
          if (typeof window.saveData === 'function') window.saveData();
        }
      } catch (eB) {}
    }
    return removed;
  };

  window.MP_REFRESH_REJECTED_COUNTER = refreshRejectedCounter;

  function isUuid(value) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ''));
  }

  async function getAccessToken() {
    try {
      if (!window.SB || !window.SB.auth) return null;
      var result = await window.SB.auth.getSession();
      return result && result.data && result.data.session
        ? result.data.session.access_token
        : null;
    } catch (e) {
      return null;
    }
  }

  async function apiFetch(path, options) {
    var token = await getAccessToken();
    var headers = Object.assign(
      { 'Content-Type': 'application/json' },
      options && options.headers ? options.headers : {}
    );

    if (token) headers.Authorization = 'Bearer ' + token;

    var response = await fetch(API_BASE + path, Object.assign({}, options || {}, { headers: headers }));
    var text = await response.text();
    var json = null;

    try { json = text ? JSON.parse(text) : null; } catch (e) {}

    if (!response.ok) {
      var detailText = '';
      try {
        if (json && json.details && json.details.fieldErrors) {
          detailText = Object.keys(json.details.fieldErrors).map(function (key) {
            return key + ': ' + json.details.fieldErrors[key].join(', ');
          }).join(' | ');
        }
      } catch (e) {}
      throw new Error((json && json.error ? json.error : ('HTTP ' + response.status)) + (detailText ? ' · ' + detailText : ''));
    }

    return json ? json.data : null;
  }

  function mapSettings(remote) {
    if (!remote) return;
    if (shouldKeepLocalSettings()) return;
    E.cfg.nom = remote.org_name || E.cfg.nom;
    E.cfg.slogan = remote.slogan || E.cfg.slogan;
    E.cfg.rif = remote.rif || '';
    E.cfg.dir = remote.address || '';
    E.cfg.tel = remote.phone || '';
    E.cfg.tema = remote.theme || E.cfg.tema;
    E.cfg.tasaBCV = Number(remote.tasa_bcv || E.cfg.tasaBCV || 0);
    E.cfg.tasaPar = Number(remote.tasa_paralela || E.cfg.tasaPar || 0);
    E.cfg.tasaManual = !!remote.tasa_manual;
    E.cfg.pmBanco = remote.pm_banco || '';
    E.cfg.pmNum = remote.pm_numero || '';
    E.cfg.pmCed = remote.pm_cedula || '';
    E.cfg.zelleEmail = remote.zelle_email || '';
    E.cfg.binTag = remote.binance_tag || '';
    E.cfg.termica = remote.termica || '58mm';
    E.cfg.membDescuento = Number(remote.memb_descuento || E.cfg.membDescuento || 10);
  }

  function registerCategories(categories) {
    if (!categories || !categories.length) return;
    CATEGORY_BY_ID = Object.create(null);
    CATEGORY_BY_SLUG = Object.create(null);

    E.cfg.cats = (categories || []).filter(function (category) {
      return category.is_active !== false;
    }).map(function (category) {
      CATEGORY_BY_ID[category.id] = category;
      CATEGORY_BY_SLUG[category.slug] = category;
      return {
        id: category.slug,
        lb: category.label,
        ic: category.icon || '📦'
      };
    });
  }

  function mapProduct(remote) {
    var category = remote.category || CATEGORY_BY_ID[remote.category_id] || null;
    var st = remote.stock === null || remote.stock === undefined ? null : Number(remote.stock);
    var existing = (E.prods || []).find(function (entry) {
      return String(entry.id) === String(remote.id) || String(entry.nom || '').trim().toLowerCase() === String(remote.name || '').trim().toLowerCase();
    });
    var meta = remote.metadata || {};
    return {
      id: remote.id,
      nom: remote.name,
      cat: category ? category.slug : 'otros',
      pr: Number(remote.price_usd || 0),
      prBs: Number(remote.price_bs || 0) > 0 ? Number(remote.price_bs) : (existing && Number(existing.prBs || 0) > 0 ? Number(existing.prBs) : null),
      prBsRate: meta.fixed_bs_rate || (existing && existing.prBsRate) || null,
      prBsUpdatedAt: meta.fixed_bs_updated_at || (existing && existing.prBsUpdatedAt) || null,
      ic: remote.icon || '📦',
      on: !!remote.is_active,
      stk: st,
      ilimitado: (remote.ilimitado === true || remote.unlimited === true) ? true : (st === null),
      porPeso: meta.sold_by_weight === true || meta.porPeso === true || !!(existing && existing.porPeso === true),
      fav: meta.favorite === true,
      favRank: Number(meta.favorite_rank || 0) > 0 ? Number(meta.favorite_rank) : null,
      img: remote.img || '',
      vars: Array.isArray(remote.variants) ? remote.variants.map(function (variant) {
        return { lb: variant.label, pr: Number(variant.price_usd || 0) };
      }) : []
    };
  }

  // ── Imágenes de productos via Supabase (sincronización cross-device) ─────
  // Carga URLs de imágenes desde la tabla product_images y las inyecta en E.prods
  async function loadProductImages() {
    if (!window.SB_READY || !window.SB || !E.prods || !E.prods.length) return;
    try {
      var result = await window.SB.from('product_images').select('product_key, img_url');
      if (result.error || !result.data || !result.data.length) return;
      var imgMap = Object.create(null);
      result.data.forEach(function(row) { imgMap[row.product_key] = row.img_url; });
      E.prods.forEach(function(p) {
        if (imgMap[String(p.id)] && !p.img) p.img = imgMap[String(p.id)];
      });
    } catch (e) {
      console.warn('[MUSTAPAN] loadProductImages error:', e.message);
    }
  }

  // Guarda o actualiza la URL de imagen de un producto en Supabase
  async function saveProductImage(productKey, imgUrl) {
    if (!window.SB_READY || !window.SB || !productKey || !imgUrl) return;
    try {
      await window.SB.from('product_images').upsert(
        { product_key: String(productKey), img_url: imgUrl, updated_at: new Date().toISOString() },
        { onConflict: 'product_key' }
      );
    } catch (e) {
      console.warn('[MUSTAPAN] saveProductImage error:', e.message);
    }
  }

  // Elimina imagen de un producto en Supabase y Storage
  async function deleteProductImage(productKey) {
    if (!window.SB_READY || !window.SB || !productKey) return;
    try {
      var result = await window.SB.from('product_images').select('img_url').eq('product_key', String(productKey)).single();
      if (result.data && result.data.img_url) {
        var url = result.data.img_url;
        var match = url.match(/product-images\/(.+)$/);
        if (match) await window.SB.storage.from('product-images').remove([match[1]]);
      }
      await window.SB.from('product_images').delete().eq('product_key', String(productKey));
    } catch (e) {
      console.warn('[MUSTAPAN] deleteProductImage error:', e.message);
    }
  }

  window.MUSTAPAN_IMG = { save: saveProductImage, delete: deleteProductImage };

  function mapOrder(remote) {
    return {
      id: remote.id,
      cli: remote.client_name,
      desc: remote.description,
      tot: Number(remote.total_usd || 0),
      adel: Number(remote.advance_usd || 0),
      hora: remote.delivery_time || '',
      nota: remote.note || '',
      tel: remote.phone || '',
      est: remote.status,
      eId: remote.created_by || null,
      eNom: remote.created_by || '',
      ts: remote.created_at
    };
  }

  function mapExpense(remote) {
    return {
      id: remote.id,
      syncId: remote.metadata && remote.metadata.client_expense_key ? remote.metadata.client_expense_key : remote.id,
      desc: remote.description,
      monto: Number(remote.amount_usd || 0),
      montoBs: Number(remote.amount_bs || 0),
      tasa: Number(remote.exchange_rate || 0),
      met: remote.payment_method || 'efectivo_bs',
      cat: remote.category || 'otr',
      eId: remote.cashier_id || null,
      eNom: remote.cashier_id || '',
      ts: remote.spent_at || remote.created_at
    };
  }

  function mapClient(remote) {
    return {
      id: remote.id,
      nom: remote.name,
      tel: remote.phone || '',
      rif: remote.rif || '',
      notas: remote.notes || '',
      active: remote.is_active !== false,
      ts: remote.created_at,
      _upd: remote.updated_at || remote.created_at,
      _remote: true
    };
  }

  function mapMembership(remote) {
    return {
      id: remote.id,
      code: remote.code,
      cli: remote.client_name,
      tel: remote.phone_subscriber || remote.phone_buyer || '',
      bal: Number(remote.balance_usd || 0),
      pag: Number(remote.total_paid_usd || 0),
      cons: Number(remote.consumed_usd || 0),
      ini: remote.starts_at,
      fin: remote.ends_at,
      on: !!remote.is_active,
      ts: remote.created_at
    };
  }

  function mapSale(remote) {
    var saleMeta = remote && remote.metadata && typeof remote.metadata === 'object' ? remote.metadata : {};
    var isVoided = saleMeta.voided === true || /^ANULADA/i.test(String(remote && remote.note || '')) || Number(remote && remote.total_usd || 0) <= 0;
    var items = Array.isArray(remote.items) ? remote.items.map(function (item) {
      var meta = item.metadata || {};
      var weight = Number(meta.weight_grams || 0);
      return {
        productId: item.product_id || null,
        baseNom: item.product_name || '',
        variant: item.variant || '',
        nom: item.product_name + (item.variant ? ' (' + item.variant + ')' : ''),
        qty: Number(item.quantity || 0),
        pr: Number(item.unit_price || 0),
        ic: item.icon || '📦',
        porPeso: meta.sold_by_weight === true || weight > 0,
        pesoGramos: weight > 0 ? weight : null
      };
    }) : [];

    var payment = Array.isArray(remote.payments) && remote.payments.length
      ? remote.payments[0]
      : null;

    var metReal = payment ? payment.payment_method : 'efectivo_usd';
    var refReal = payment ? (payment.pm_ref || '') : '';
    var mTag = String(refReal).match(/^\[met:([a-z_]+)\]/);
    if (mTag) { metReal = mTag[1]; refReal = refReal.slice(mTag[0].length); }
    var mixArr = null;
    if (Array.isArray(remote.payments) && remote.payments.length > 1) {
      mixArr = remote.payments.map(function (pg) {
        var m = pg.payment_method, r0 = String(pg.pm_ref || ''), t0 = r0.match(/^\[met:([a-z_]+)\]/);
        if (t0) m = t0[1];
        return { met: m, usd: Number(pg.amount_usd || 0) };
      });
    }

    var originalUsd=Number(saleMeta.original_total_usd!=null?saleMeta.original_total_usd:(remote.total_usd||0));
    var originalBs=Number(saleMeta.original_total_bs!=null?saleMeta.original_total_bs:(remote.total_bs||0));
    return {
      id: remote.id,
      items: items,
      tot: isVoided?0:Number(remote.total_usd || 0),
      totBs: isVoided?0:Number(remote.total_bs || 0),
      originalTot: isVoided?originalUsd:undefined,
      originalTotBs: isVoided?originalBs:undefined,
      tasa: Number(remote.exchange_rate || E.cfg.tasaBCV || 0),
      met: metReal,
      mix: mixArr || undefined,
      pmRef: refReal,
      disc: Number(remote.discount_usd || 0),
      nota: String(remote.note || '').replace(/\[mp-stock-v2\]/g,'').replace(/\[mp-sale:[^\]]+\]/g,'').replace(/\[price-auth:[^\]]+\]/g,'').trim(),
      priceAuthIds: (String(remote.note || '').match(/\[price-auth:([^\]]+)\]/g)||[]).map(function(x){return x.slice(12,-1);}),
      mesa: remote.table_ref || '',
      anulada: isVoided,
      motivoAnul: saleMeta.void_reason || '',
      metadata: saleMeta,
      eId: remote.cashier_id || null,
      eNom: remote.seller_name || remote.cashier_name || (function(){
        try{
          var u=(window.E&&Array.isArray(E.us)?E.us:[]).find(function(x){return String(x.id)===String(remote.cashier_id||'');});
          return u?u.nom:'';
        }catch(e){return '';}
      })(),
      ts: remote.created_at
    };
  }

  function replaceById(list, item) {
    var index = list.findIndex(function (entry) { return String(entry.id) === String(item.id); });
    if (index >= 0) list[index] = item;
    else list.push(item);
  }

  function getPendingQueueItems(action) {
    bindQueueToCurrentUser();
    return offlineQueue
      .filter(function (item) { return item.action === action && item.payload; })
      .map(function (item) { return Object.assign({ _pendingSync: true }, deepClone(item.payload)); });
  }

  function mergePendingLocalEntries(remoteList, pendingList) {
    var merged = Array.isArray(remoteList) ? remoteList.slice() : [];
    (pendingList || []).forEach(function (item) {
      var exists = merged.some(function (entry) { return String(entry.id) === String(item.id); });
      if (!exists) merged.unshift(item);
    });
    return merged;
  }

  function clientKey(client) {
    var name = String(client && (client.nom || client.name) || '').trim().toLowerCase().replace(/\s+/g, ' ');
    var phone = String(client && (client.tel || client.phone) || '').replace(/\D/g, '');
    return name + '|' + phone;
  }

  function mergeRemoteClients(localList, remoteList, pendingList) {
    var merged = [];
    function add(item, prefer) {
      if (!item || !item.nom) return;
      var key = clientKey(item);
      var idx = merged.findIndex(function (entry) {
        return String(entry.id) === String(item.id) || (key !== '|' && clientKey(entry) === key);
      });
      if (idx < 0) merged.push(Object.assign({}, item));
      else if (prefer) merged[idx] = Object.assign({}, merged[idx], item);
    }
    (remoteList || []).forEach(function (item) { add(item, true); });
    (pendingList || []).forEach(function (item) { add(item, true); });
    (localList || []).forEach(function (item) { add(item, !isUuid(item.id)); });
    return merged;
  }

  var CLIENT_MIGRATION_RUNNING = false;
  async function migrateLocalClientsToApi() {
    if (CLIENT_MIGRATION_RUNNING || !E || !Array.isArray(E.clis)) return;
    if (!(await getAccessToken())) return;
    CLIENT_MIGRATION_RUNNING = true;
    try {
      var localOnly = E.clis.filter(function (client) { return client && client.nom && !isUuid(client.id); });
      for (var i = 0; i < localOnly.length; i += 1) {
        var client = localOnly[i];
        var key = clientKey(client);
        var existing = E.clis.find(function (entry) { return isUuid(entry.id) && clientKey(entry) === key; });
        if (existing) {
          E.clis = E.clis.filter(function (entry) { return String(entry.id) !== String(client.id); });
          continue;
        }
        try {
          await pushClient(client);
        } catch (error) {
          var queued = offlineQueue.some(function (q) { return q.action === 'client_save' && q.payload && String(q.payload.id) === String(client.id); });
          if (!queued) enqueueOffline('client_save', client);
        }
      }
    } finally {
      CLIENT_MIGRATION_RUNNING = false;
    }
  }

  function mergeRemoteProducts(localList, remoteList) {
    var merged = Array.isArray(localList) ? localList.filter(function (item) {
      return item && item.id && item.nom;
    }).map(function (item) { return Object.assign({}, item); }) : [];

    (remoteList || []).forEach(function (remote) {
      var remoteName = String(remote.nom || '').trim().toLowerCase();
      var idx = merged.findIndex(function (local) {
        return String(local.id) === String(remote.id) ||
          (remoteName && String(local.nom || '').trim().toLowerCase() === remoteName);
      });

      if (idx >= 0) {
        var loc = merged[idx];
        // 🛡️ Protección: si el producto fue editado AQUÍ hace menos de 10 min, lo local manda.
        if (loc._locTs && (Date.now() - loc._locTs) < 10 * 60 * 1000) {
          if (!loc.img && remote.img) loc.img = remote.img;
          return;
        }
        merged[idx] = Object.assign({}, loc, remote, {
          img: remote.img || loc.img || '',
          vars: (remote.vars && remote.vars.length) ? remote.vars : (loc.vars || [])
        });
      } else {
        merged.push(remote);
      }
    });

    return merged;
  }

  function remoteSignature(results) {
    try {
      return JSON.stringify(results || []);
    } catch (e) {
      return String(Date.now());
    }
  }

  var UNIFIED_SYNC_SCHEMA = '20260801-unified-sync-v3';
  var UNIFIED_SYNC_BUILD = '20260803-caja-mixta-v1';

  function unifiedStorageKey(kind) {
    var uid = currentQueueOwner() || 'none';
    return 'mustapan_unified_' + String(kind || 'meta') + ':' + uid;
  }

  function readUnifiedMeta() {
    try {
      var raw = localStorage.getItem(unifiedStorageKey('meta'));
      var data = raw ? JSON.parse(raw) : {};
      if (!data || typeof data !== 'object' || data.schema_version !== UNIFIED_SYNC_SCHEMA) {
        return { schema_version: UNIFIED_SYNC_SCHEMA, versions: {}, cursors: {}, scope_key: '' };
      }
      if (!data.versions || typeof data.versions !== 'object') data.versions = {};
      if (!data.cursors || typeof data.cursors !== 'object') data.cursors = {};
      return data;
    } catch (e) {
      return { schema_version: UNIFIED_SYNC_SCHEMA, versions: {}, cursors: {}, scope_key: '' };
    }
  }

  function writeUnifiedMeta(meta) {
    try {
      localStorage.setItem(unifiedStorageKey('meta'), JSON.stringify(meta || {}));
    } catch (e) {}
  }

  function resetUnifiedMeta() {
    var meta = { schema_version: UNIFIED_SYNC_SCHEMA, versions: {}, cursors: {}, scope_key: '' };
    writeUnifiedMeta(meta);
    LAST_REMOTE_SIGNATURE = null;
    return meta;
  }

  function getUnifiedDeviceId() {
    var key = 'mustapan_device_id_v1';
    try {
      var id = localStorage.getItem(key);
      if (id) return id;
      id = (window.crypto && crypto.randomUUID)
        ? crypto.randomUUID()
        : ('web-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12));
      localStorage.setItem(key, id);
      return id;
    } catch (e) {
      return 'web-' + Math.random().toString(36).slice(2, 12);
    }
  }

  function mergeRecordsById(current, incoming) {
    var out = Array.isArray(current) ? current.slice() : [];
    (incoming || []).forEach(function (item) {
      if (!item || item.id == null) return;
      var idx = out.findIndex(function (x) { return String(x && x.id) === String(item.id); });
      if (idx >= 0) out[idx] = item;
      else out.push(item);
    });
    return out;
  }

  function mapUnifiedProfile(p) {
    p = p || {};
    return {
      id: p.id,
      nom: p.display_name || p.username || 'Usuario',
      user: p.username || '',
      rol: p.role || 'empleado',
      on: p.is_active !== false,
      avatar: p.avatar_emoji || '',
      userPerms: p.ui_permissions !== null && p.ui_permissions !== undefined ? p.ui_permissions : (p.permissions || null)
    };
  }

  function mapUnifiedProduction(b) {
    return {
      id: b.id,
      ts: b.produced_at || b.created_at,
      dia: b.business_date,
      eId: b.created_by || null,
      eNom: b.creator_display_name || b.creator_username || '',
      nota: b.note || '',
      loteN: Number(b.batch_number || 0),
      phase1: true,
      phase1BatchId: b.id,
      sumaStock: !!(b.metadata && b.metadata.apply_stock !== false),
      items: (b.items || []).map(function (i) {
        return {
          pid: i.product_id || null,
          nom: i.product_name || 'Producto',
          cant: Number(i.quantity || 0),
          pr: Number(i.unit_value_usd || 0),
          stockAntes: i.stock_before == null ? null : Number(i.stock_before),
          stockDespues: i.stock_after == null ? null : Number(i.stock_after)
        };
      })
    };
  }

  function mapUnifiedCredit(c) {
    c = c || {};
    var base = c.metadata && c.metadata.fiado && typeof c.metadata.fiado === 'object'
      ? deepClone(c.metadata.fiado)
      : {};
    var items = (c.items || []).map(function (i) {
      var m = i.metadata && typeof i.metadata === 'object' ? deepClone(i.metadata) : {};
      return Object.assign({}, m, {
        productId: i.product_id || m.productId || null,
        nom: i.product_name || m.nom || 'Producto',
        qty: Number(i.quantity || m.qty || 0),
        pr: Number(i.unit_price_usd || m.pr || m.unitUsd || 0),
        unitUsd: Number(i.unit_price_usd || m.unitUsd || m.pr || 0),
        lineUsd: Number(i.line_total_usd || m.lineUsd || 0)
      });
    });
    var payments = (c.payments || []).filter(function (p) { return !p.voided_at; }).map(function (p) {
      return {
        id: p.id,
        monto: Number(p.amount_usd || 0),
        montoBs: Number(p.amount_bs || 0),
        tasa: Number(p.exchange_rate || 0),
        met: p.payment_method || 'efectivo_bs',
        nota: p.note || '',
        ts: p.created_at,
        eId: p.received_by || null
      };
    });
    return Object.assign({}, base, {
      id: base.id || c.id,
      _formalId: c.id,
      syncId: c.legacy_sync_key || base.syncId || base.id || c.id,
      cli: c.client_name || base.cli || '',
      tel: (c.client && c.client.phone) || base.tel || '',
      desc: c.description || base.desc || '',
      info: base.info || c.description || '',
      tot: Number(c.total_usd || 0),
      pag: Number(c.paid_usd || 0),
      est: c.voided_at ? 'anulado' : (c.status || base.est || 'pendiente'),
      eId: c.created_by || base.eId || null,
      eNom: c.creator_display_name || c.creator_username || base.eNom || '',
      ts: c.created_at || base.ts,
      _upd: c.updated_at || base._upd || c.created_at,
      prom: c.promised_date || base.prom || '',
      items: items.length ? items : (Array.isArray(base.items) ? base.items : []),
      pagos: payments,
      _cloud: true
    });
  }

  function mapUnifiedAudit(a) {
    a = a || {};
    return {
      id: a.id,
      ts: a.created_at,
      eId: a.user_id || null,
      eNom: a.user_role || '',
      accion: a.action || a.action_type || '',
      detalle: a.detail || '',
      entidad: a.entity_table || '',
      entidadId: a.entity_id || null,
      old_values: a.old_values || null,
      new_values: a.new_values || null,
      source_device: a.source_device || ''
    };
  }

  function mapUnifiedWaste(m) {
    var p = (E.prods || []).find(function (x) { return String(x.id) === String(m.product_id); });
    return {
      id: m.id,
      pid: m.product_id,
      nom: p ? p.nom : 'Producto',
      cant: Math.abs(Number(m.quantity_delta || 0)),
      motivo: m.note || '',
      ts: m.created_at,
      eId: m.created_by || null,
      phase1: true
    };
  }

  function overlayPendingProducts(remote) {
    var out = Array.isArray(remote) ? remote.slice() : [];
    getPendingQueueItems('product_save').forEach(function (pending) {
      var idx = out.findIndex(function (x) {
        return String(x.id) === String(pending.id) ||
          String(x.nom || '').trim().toLowerCase() === String(pending.nom || '').trim().toLowerCase();
      });
      if (idx >= 0) out[idx] = Object.assign({}, out[idx], pending, { _pendingSync: true });
      else out.push(Object.assign({}, pending, { _pendingSync: true }));
    });
    return out;
  }

  function applyUnifiedSnapshot(snapshot, meta) {
    if (!snapshot || snapshot.ok !== true) throw new Error('Fotografía de sincronización inválida');
    if (snapshot.schema_version !== UNIFIED_SYNC_SCHEMA) {
      meta = resetUnifiedMeta();
    }
    var profile = snapshot.profile || {};
    if (!E.ses || String(profile.id || '') !== String(E.ses.id || '')) {
      throw new Error('La identidad de Supabase no coincide con el usuario visible');
    }
    E.ses.nom = profile.display_name || E.ses.nom;
    E.ses.user = profile.username || E.ses.user;
    E.ses.rol = profile.role || E.ses.rol;
    E.ses.userPerms = snapshot.permissions || (profile.ui_permissions !== null && profile.ui_permissions !== undefined ? profile.ui_permissions : (profile.permissions || null));

    var domains = snapshot.domains || {};
    var isAdminScope = E.ses.rol === 'admin' || E.ses.rol === 'superadmin';
    var effectivePerms = snapshot.permissions || profile.permissions || profile.ui_permissions || {};
    if (!isAdminScope) {
      // Limpieza obligatoria al bajar de rol o abrir una caché antigua.
      E.ventas = [];
      E.producciones = [];
      E.phase1Daily = null;
      E.inventorySync = { openings: [], movements: [], counts: [] };
      E.mermas = [];
      E.bita = [];
      E.cierres = [];
      E.dailyClosures = [];
      E.tasaHist = [];
      E.precioHist = [];
      window.MP_CASH_SESSIONS = [];
      E.peds = [];
      try { if (typeof window.p2PurgeSecretCache === 'function') window.p2PurgeSecretCache(); } catch (eScope) {}
    } else if (snapshot.scope_changed && !domains.recipes) {
      try { if (typeof window.p2PurgeSecretCache === 'function') window.p2PurgeSecretCache(); } catch (eScope2) {}
    }
    if (domains.catalog) {
      mapSettings(domains.catalog.settings || {});
      registerCategories(domains.catalog.categories || []);
      var latestByName = Object.create(null);
      (domains.catalog.products || []).forEach(function (rp) {
        var key = String(rp.name || '').trim().toLowerCase();
        if (!key) return;
        var ts = Date.parse(rp.updated_at || rp.created_at || 0) || 0;
        if (!latestByName[key] || ts >= latestByName[key].__ts) {
          rp.__ts = ts;
          latestByName[key] = rp;
        }
      });
      E.prods = overlayPendingProducts(Object.keys(latestByName).map(function (k) { return mapProduct(latestByName[k]); }).filter(Boolean));
      if (typeof window.mpSortProductsGlobal === 'function') E.prods = window.mpSortProductsGlobal(E.prods);
      if (typeof window.valE === 'function') window.valE();
    }

    if (domains.users) {
      E.us = (domains.users || []).map(mapUnifiedProfile);
    }

    if (domains.clients) {
      E.clis = mergeRemoteClients(
        [],
        (domains.clients || []).map(mapClient).filter(function(c){return c&&c.active!==false;}),
        getPendingQueueItems('client_save')
      ).filter(function(c){return c&&c.active!==false;});
    }

    if (domains.orders) {
      E.peds = mergePendingLocalEntries((domains.orders || []).map(mapOrder), getPendingQueueItems('order_create'));
    }

    if (domains.memberships) {
      E.memb = (domains.memberships || []).map(mapMembership);
    }

    if (domains.production) {
      var batches = Array.isArray(domains.production) ? domains.production : (domains.production.batches || []);
      E.producciones = batches.map(mapUnifiedProduction);
      E.phase1Daily = domains.production.daily_dashboard || null;
    }

    if (domains.inventory) {
      E.inventorySync = domains.inventory;
      E.mermas = (domains.inventory.movements || []).filter(function (m) {
        return String(m.movement_type || '') === 'waste';
      }).map(mapUnifiedWaste);
    }

    if (domains.credit) {
      E.fiados = mergePendingLocalEntries(
        (domains.credit || []).map(mapUnifiedCredit).filter(function(f){return f&&String(f.est||'').toLowerCase()!=='anulado';}),
        getPendingQueueItems('fiado_save')
      ).filter(function(f){return f&&String(f.est||'').toLowerCase()!=='anulado';});
      if (E.ses.rol === 'empleado' && typeof window.limpiarFiadosEmpleado === 'function') {
        try { window.limpiarFiadosEmpleado(); } catch (eFi) {}
      }
    }

    if (domains.finance) {
      var f = domains.finance || {};
      var isAdmin = E.ses.rol === 'admin' || E.ses.rol === 'superadmin';
      var mappedSales = (f.sales || []).map(mapSale);
      var mappedExpenses = (f.expenses || []).map(mapExpense);
      if (isAdmin && f.mode === 'delta') {
        E.ventas = mergeRecordsById(E.ventas || [], mappedSales);
        E.gastos = mergeRecordsById(E.gastos || [], mappedExpenses);
        window.MP_CASH_SESSIONS = mergeRecordsById(window.MP_CASH_SESSIONS || [], f.sessions || []);
        E.dailyClosures = mergeRecordsById(E.dailyClosures || [], f.closures || []);
      } else {
        E.ventas = isAdmin ? mergePendingLocalEntries(mappedSales, getPendingQueueItems('sale_create')) : [];
        E.gastos = mergePendingLocalEntries(mappedExpenses, getPendingQueueItems('expense_create'));
        window.MP_CASH_SESSIONS = isAdmin ? (f.sessions || []) : [];
        E.dailyClosures = isAdmin ? (f.closures || []) : [];
      }
      if (f.cursor) meta.cursors.finance = f.cursor;
      if (E.ses.rol === 'empleado') {
        ACTIVE_SESSION_ID = f.own_open_session && f.own_open_session.id ? f.own_open_session.id : null;
      } else {
        var own = (window.MP_CASH_SESSIONS || []).find(function (s) {
          return s.status === 'open' && String(s.opened_by) === String(E.ses.id);
        });
        ACTIVE_SESSION_ID = own ? own.id : null;
      }
    }

    if (domains.legacy) {
      E.tasaHist = Array.isArray(domains.legacy.tasaHist) ? domains.legacy.tasaHist : [];
      E.precioHist = Array.isArray(domains.legacy.precioHist) ? domains.legacy.precioHist : [];
      E.cierres = Array.isArray(domains.legacy.cierresLegacy) ? domains.legacy.cierresLegacy : [];
      if (!domains.audit) E.bita = Array.isArray(domains.legacy.bitacoraLegacy) ? domains.legacy.bitacoraLegacy : [];
    }

    if (domains.audit) {
      E.bita = (domains.audit || []).map(mapUnifiedAudit);
    }

    if (domains.recipes && domains.recipes.reload) {
      try { if (typeof window.p2PurgeSecretCache === 'function') window.p2PurgeSecretCache(); } catch (eP2) {}
    }

    meta.schema_version = snapshot.schema_version;
    meta.scope_key = snapshot.scope_key || '';
    meta.versions = snapshot.versions || meta.versions || {};
    meta.last_server_time = snapshot.server_time || new Date().toISOString();
    meta.last_business_date = snapshot.business_date || '';
    writeUnifiedMeta(meta);
    window.MP_UNIFIED_SYNC_STATE = {
      schema_version: snapshot.schema_version,
      versions: deepClone(meta.versions || {}),
      cursors: deepClone(meta.cursors || {}),
      changed_domains: Number(snapshot.changed_domains || 0),
      last_server_time: meta.last_server_time,
      device_id: getUnifiedDeviceId(),
      scope_key: meta.scope_key || ''
    };
  }

  async function loadRemoteState(forceAll) {
    if (!E.ses || SYNCING_BOOTSTRAP) return null;
    if (!(await getAccessToken())) {
      updateSyncBadge('Sesion local');
      return null;
    }
    SYNCING_BOOTSTRAP = true;
    updateSyncBadge();
    bindQueueToCurrentUser();

    try {
      var meta = forceAll ? resetUnifiedMeta() : readUnifiedMeta();
      var result = await window.SB.rpc('app_sync_snapshot_v3', {
        p_known_versions: meta.versions || {},
        p_cursors: meta.cursors || {},
        p_scope_key: meta.scope_key || '',
        p_device_id: getUnifiedDeviceId(),
        p_app_build: UNIFIED_SYNC_BUILD,
        p_pending_count: offlineQueue.length
      });
      if (result && result.error) throw new Error(result.error.message || 'No se pudo sincronizar');
      var snapshot = result ? result.data : null;
      if (Array.isArray(snapshot)) snapshot = snapshot[0];
      applyUnifiedSnapshot(snapshot, meta);
      try { await loadLooseInventorySnapshot(); } catch (eLoose) { console.warn('[MUSTAPAN] bolsas/sueltos:', eLoose.message); }
      try { await loadProductionReconciliationSnapshot(); } catch (eProd49) { console.warn('[MUSTAPAN] conciliación producción:', eProd49.message); }
      try { await loadProductionFinancialSnapshot(); } catch (eProd50) { console.warn('[MUSTAPAN] conciliación financiera producción:', eProd50.message); }
      try { await loadStaffBenefitsSnapshot(); } catch (eStaff52) { console.warn('[MUSTAPAN] consumo personal:', eStaff52.message); }
      clearResolvedFiadoFailures();
      try { pruneConfirmedQueueItems(); } catch (ePrune) {}
      setTimeout(function () {
        try { reconcilePendingQueueWithServer(); } catch (eVerify) {}
      }, 250);
      LAST_SYNC_AT = snapshot && snapshot.server_time ? snapshot.server_time : new Date().toISOString();
      apTema(E.cfg.tema || 'dorado');
      saveData();
      if (Number(snapshot && snapshot.changed_domains || 0) > 0) {
        if (typeof window.mpRenderBackground === 'function') window.mpRenderBackground();
        else if (!(E.tab === 'caja' && E.cobroOpen)) renderTab();
      } else if (typeof window.tick === 'function') {
        window.tick();
      }
      try { await reportCashSyncStatus(); } catch (eRS) {}
      try{if(window.MP_NET)window.MP_NET.noteSuccess();}catch(eNet){}
      updateSyncBadge('Online');
      return snapshot;
    } catch (error) {
      try{if(window.MP_NET)window.MP_NET.noteFailure(error);}catch(eNet){}
      console.warn('[MUSTAPAN SYNC ÚNICO]', error.message);
      updateSyncBadge('error de sincronización');
      throw error;
    } finally {
      SYNCING_BOOTSTRAP = false;
      updateSyncBadge();
    }
  }



  function clearResolvedFiadoFailures() {
    try {
      if (!window.E || !Array.isArray(E.fallidos) || !E.fallidos.length || !Array.isArray(E.fiados)) return 0;
      var confirmed = Object.create(null);
      E.fiados.forEach(function (f) {
        if (f && f.id && f._cloud) confirmed[String(f.id)] = true;
      });
      var before = E.fallidos.length;
      E.fallidos = E.fallidos.filter(function (f) {
        if (!f || f.accion !== 'fiado_save') return true;
        var id = f.payload && f.payload.id ? String(f.payload.id) : '';
        var resolvedGuardError = /Solo se permite actualizar pago y estado del fiado/i.test(String(f.motivo || ''));
        return !(id && confirmed[id] && resolvedGuardError);
      });
      var removed = before - E.fallidos.length;
      if (removed > 0) {
        if (typeof window.saveData === 'function') window.saveData();
        SECONDARY_SYNC_STATE = Object.assign({}, SECONDARY_SYNC_STATE || {}, { rejected: E.fallidos.length });
        updateSyncBadge();
      }
      return removed;
    } catch (e) { return 0; }
  }

  async function forceFullSync(showMessage) {
    try {
      await recoverTodaysFiadosOnce();
      await flushOfflineQueue();
      var snap = await loadRemoteState(!!showMessage);
      if (showMessage) safeNotif('☁️ Todo sincronizado desde Supabase');
      return snap;
    } catch (error) {
      if (showMessage) safeNotif('⚠️ No se pudo sincronizar: ' + String(error.message || error).slice(0, 90));
      return null;
    }
  }

  function stopAutoSync() {
    if (AUTO_SYNC_TIMER) {
      clearInterval(AUTO_SYNC_TIMER);
      AUTO_SYNC_TIMER = null;
    }
  }

  function startAutoSync() {
    stopAutoSync();
    AUTO_SYNC_TIMER = setInterval(function () {
      if (!E.ses) return;
      if (document.hidden) return;
      flushOfflineQueue();
      loadRemoteState();
    }, AUTO_SYNC_MS);
  }

  // Vigilante permanente: arranca la sincronización apenas haya sesión,
  // sin depender de que el login pase por startSes correctamente.
  var _sesionAnterior = null;
  setInterval(function () {
    try {
      var haySesion = !!(E && E.ses && E.ses.id);
      var idActual = haySesion ? String(E.ses.id) : null;
      // Si cambió el estado de sesión (login nuevo o cambio de usuario)
      if (idActual !== _sesionAnterior) {
        _sesionAnterior = idActual;
        if (haySesion) {
          // Login detectado: arrancar sync, reparar rechazos antiguos y traer datos.
          startAutoSync();
          setTimeout(function () {
            try {
              if (typeof window.MP_REPAIR_REJECTED_PRODUCTS === 'function') {
                window.MP_REPAIR_REJECTED_PRODUCTS();
              }
            } catch (eRepair) {}
          }, 700);
          loadRemoteState();
        } else {
          stopAutoSync();
        }
      }
    } catch (e) {}
  }, 1500);

  async function flushOfflineQueue() {
    if (QUEUE_FLUSH_PROMISE) return QUEUE_FLUSH_PROMISE;
    QUEUE_FLUSH_PROMISE = (async function () {
      var ownerId = bindQueueToCurrentUser();
      if (!ownerId || offlineQueue.length === 0) {
        updateSyncBadge();
        return;
      }
      if (!(await getAccessToken())) {
        updateSyncBadge('Pendiente cloud');
        return;
      }

      for (var i = 0; i < offlineQueue.length; i += 1) {
        var item = offlineQueue[i];
        if (String(item.owner_user_id || '') !== String(ownerId)) {
          console.error('[MUSTAPAN API] cola de otro usuario bloqueada', item.id);
          updateSyncBadge('Error de propietario');
          return;
        }
        try {
          if (item.action === 'order_create') await pushOrder(item.payload);
          if (item.action === 'expense_create') await pushExpense(item.payload);
          if (item.action === 'client_save') await pushClient(item.payload);
          if (item.action === 'product_save') await pushProduct(item.payload);
          if (item.action === 'settings_save') await pushSettings();
          if (item.action === 'categories_save') await pushCategories(item.payload);
          if (item.action === 'category_delete') await pushDeletedCategory(item.payload);
          if (item.action === 'sale_create') await pushSale(item.payload);
          if (item.action === 'fiado_save') await pushFiado(item.payload);
          if (item.action === 'fiado_stock') await pushFiadoStock(item.payload);
          if (item.action === 'fiado_restore') await restoreFiadoInventory(item.payload,item.payload&&item.payload.reason);
          if (item.action === 'loose_inventory_consume') await consumeLooseInventory(item.payload.reference_type,item.payload.reference_id,item.payload.items);
          if (item.action === 'order_status') await pushOrderStatus(item.payload);
          removeQueueItem(item.id);
          i -= 1;
        } catch (error) {
          try{if(window.MP_NET)window.MP_NET.noteFailure(error);}catch(eNet){}
          console.warn('[MUSTAPAN API] queue flush error:', error.message);
          item._n = (item._n || 0) + 1;
          var _msg = String(error.message || '');

          if (item.action === 'product_save' && /stock/i.test(_msg) && /expected int|received number|entero|invalid input/i.test(_msg)) {
            var _fixedStock = normalizeProductStockForApi(item.payload || {});
            if (_fixedStock !== null) item.payload.stk = _fixedStock;
            item._n = 0;
            writeQueue();
            continue;
          }

          var _permanente = /datos inv|inválid|invalid/i.test(_msg);
          if (_permanente || item._n >= 8) {
            try {
              if (!Array.isArray(E.fallidos)) E.fallidos = [];
              var _rejectedAt = new Date().toISOString();
              E.fallidos.push({
                id: 'f' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
                queue_id: item.id || '',
                accion: item.action,
                accion_label: actionLabel(item.action),
                motivo: _msg,
                ts: _rejectedAt,
                rejected_at: _rejectedAt,
                attempts: Number(item._n || 0),
                original_queued_at: item.ts || '',
                payload: deepClone(item.payload || {}),
                owner_user_id: item.owner_user_id,
                owner_username: item.owner_username || '',
                owner_display_name: item.owner_display_name || '',
                app_build: window.__MP_BUILD__ || '',
                online: !(window.MP_NET&&window.MP_NET.isOffline()),
                error: {
                  name: error && error.name || '',
                  message: _msg,
                  code: error && error.code || '',
                  status: error && (error.status || error.statusCode) || '',
                  details: error && error.details || '',
                  hint: error && error.hint || '',
                  stack: error && error.stack || ''
                }
              });
              if (E.fallidos.length > 300) E.fallidos = E.fallidos.slice(-300);
              if (typeof window.saveData === 'function') window.saveData();
              refreshRejectedCounter();
            } catch (eF) {}
            removeQueueItem(item.id);
            i -= 1;
            var rejectedTotal = refreshRejectedCounter();
            safeNotif('❌ ' + rejectedTotal + ' registro(s) rechazado(s) por el servidor — toca el aviso para verlos');
            continue;
          }
          writeQueue();
          updateSyncBadge();
          return;
        }
      }
      try { await reportCashSyncStatus(); } catch (eRS2) {}
      try{if(window.MP_NET)window.MP_NET.noteSuccess();}catch(eNet){}
      updateSyncBadge('Online');
    })();

    try { return await QUEUE_FLUSH_PROMISE; }
    finally { QUEUE_FLUSH_PROMISE = null; }
  }

  function cashSessionExpired(row) {
    if (!row || !row.opened_at) return false;
    try {
      var opened = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Caracas', year: 'numeric', month: '2-digit', day: '2-digit'
      }).format(new Date(row.opened_at));
      var today = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Caracas', year: 'numeric', month: '2-digit', day: '2-digit'
      }).format(new Date());
      return opened < today;
    } catch (e) {
      return false;
    }
  }

  async function enforceMidnightBoundary() {
    if (!window.SB || !window.SB.rpc) return null;
    try {
      var result = await window.SB.rpc('phase15_enforce_midnight_cash_boundary');
      if (result && result.error) throw new Error(result.error.message || 'No se pudo revisar el cierre de medianoche');
      var data = result ? result.data : null;
      if (data && Number(data.closed_count || 0) > 0) ACTIVE_SESSION_ID = null;
      try{if(window.MP_NET)window.MP_NET.noteSuccess();}catch(eNet){}
      return data;
    } catch (error) {
      try{if(window.MP_NET)window.MP_NET.noteFailure(error);}catch(eNet){}
      console.warn('[MUSTAPAN API] control de medianoche:', error.message);
      return null;
    }
  }

  async function refreshOwnCashSession() {
    if (!window.SB || !window.SB.rpc) throw new Error('Supabase no disponible');
    await enforceMidnightBoundary();
    var row = null;
    var primaryError = null;
    try {
      var result = await window.SB.rpc('phase11_get_my_open_cash_session');
      if (result && result.error) throw new Error(result.error.message || 'No se pudo consultar la caja');
      row = result ? result.data : null;
      if (Array.isArray(row)) row = row[0];
    } catch (error) {
      primaryError = error;
      var msg = String(error && error.message || '');
      // Compatibilidad con proyectos donde la RPC personal todavía no recibió GRANT EXECUTE.
      // Para administradores intentamos resolver la caja desde el listado de sesiones abiertas.
      if (/permission denied|not allowed|42501/i.test(msg)) {
        try {
          var listed = await window.SB.rpc('phase11_list_open_cash_sessions');
          if (listed && listed.error) throw new Error(listed.error.message || 'No se pudieron listar las cajas');
          var rows = Array.isArray(listed && listed.data) ? listed.data : [];
          try { if (window.E) E.phase11Sessions = rows; } catch (eCache) {}
          var uid = String(E && E.ses && E.ses.id || '');
          row = rows.find(function (x) {
            if (!x || (x.status && x.status !== 'open')) return false;
            if (String(x.opened_by || '') === uid) return true;
            var participants = Array.isArray(x.participants) ? x.participants : [];
            return participants.some(function (p) {
              return String(p && (p.id || p.user_id) || '') === uid && p.active !== false && !p.removed_at;
            });
          }) || null;
        } catch (fallbackError) {
          console.warn('[MUSTAPAN API] fallback de caja:', fallbackError.message);
        }
      } else {
        throw error;
      }
    }
    if (row && cashSessionExpired(row)) {
      try { if (window.E) E.phase15StaleCash = row; } catch (eStale) {}
      ACTIVE_SESSION_ID = null;
    } else {
      try { if (window.E) E.phase15StaleCash = null; } catch (eFresh) {}
      ACTIVE_SESSION_ID = row && row.id ? row.id : null;
    }

    if (!ACTIVE_SESSION_ID && primaryError && !/permission denied|not allowed|42501/i.test(String(primaryError.message || ''))) {
      throw primaryError;
    }
    if (ACTIVE_SESSION_ID) {
      try { await reportCashSyncStatus(); } catch (eRS3) {}
    }
    return ACTIVE_SESSION_ID;
  }

  async function ensureCashSession() {
    if (ACTIVE_SESSION_ID) return ACTIVE_SESSION_ID;
    var sid = await refreshOwnCashSession();
    if (!sid && E && E.phase15StaleCash) {
      throw new Error('La caja venció a medianoche. El superadministrador debe cerrarla y pasar las ventas de hoy a una caja mixta nueva');
    }
    if (!sid) throw new Error('No se encontró una caja abierta para este usuario. Abre o asigna una caja desde Admin → Cajas y vuelve a cobrar');
    return sid;
  }

  function getCashSessionId(userId) {
    var uid = String(userId || (E.ses && E.ses.id) || '');
    if (E.ses && uid === String(E.ses.id) && ACTIVE_SESSION_ID) return ACTIVE_SESSION_ID;
    var rows = [];
    try { rows = rows.concat(window.MP_CASH_SESSIONS || []); } catch (e0) {}
    try { rows = rows.concat((E && Array.isArray(E.phase11Sessions)) ? E.phase11Sessions : []); } catch (e1) {}
    var open = rows.find(function (x) {
      if (!x || (x.status && x.status !== 'open')) return false;
      if (String(x.opened_by || '') === uid) return true;
      var ps = Array.isArray(x.participants) ? x.participants : [];
      return ps.some(function (p) {
        return String(p && p.id || '') === uid && p.active !== false && !p.removed_at;
      });
    });
    return open ? open.id : null;
  }

  async function reportCashSyncStatus() {
    try {
      if (!ACTIVE_SESSION_ID || !window.SB || !window.SB.rpc || !E || !E.ses) return null;
      var pending = offlineQueue.filter(function (item) {
        return String(item.owner_user_id || '') === String(E.ses.id || '');
      }).length;
      var r = await window.SB.rpc('phase11_report_cash_sync', {
        p_session_id: ACTIVE_SESSION_ID,
        p_pending_count: pending,
        p_device: 'mustapan-web'
      });
      if (r && r.error) throw new Error(r.error.message || 'No se pudo reportar sincronización');
      return r ? r.data : null;
    } catch (e) {
      console.warn('[MUSTAPAN API] estado de caja:', e.message);
      return null;
    }
  }

  async function closeCashSessionPhase1(sessionId, countedUsd, countedBs, note) {
    if (!window.SB || !window.SB.rpc) throw new Error('Supabase no disponible');
    var sid = sessionId || await ensureCashSession();
    if (countedUsd == null || countedBs == null) {
      var sr = await window.SB.rpc('phase1_cash_session_summary', { p_session_id: sid });
      if (sr && sr.error) throw new Error(sr.error.message || 'No se pudo calcular la caja');
      var sm = sr ? sr.data : null;
      if (Array.isArray(sm)) sm = sm[0];
      if (countedUsd == null) countedUsd = Number(sm && sm.expected_usd || 0);
      if (countedBs == null) countedBs = Number(sm && sm.expected_bs || 0);
    }
    var result = await window.SB.rpc('phase1_close_cash_session', {
      p_session_id: sid,
      p_counted_usd: Number(countedUsd || 0),
      p_counted_bs: Number(countedBs || 0),
      p_note: note || null,
      p_device: 'mustapan-web'
    });
    if (result && result.error) throw new Error(result.error.message || 'No se pudo cerrar la caja');
    var data = result ? result.data : null;
    if (String(sid) === String(ACTIVE_SESSION_ID)) ACTIVE_SESSION_ID = null;
    setTimeout(function () { forceFullSync(false); }, 250);
    return data;
  }

  async function loadPhase1Daily() {
    try {
      if (!E || !E.ses || ['superadmin','admin','consultor'].indexOf(E.ses.rol) < 0) return null;
      if (!window.SB || !window.SB.rpc) return null;
      var day = typeof window.fechaCaracasClave === 'function' ? window.fechaCaracasClave(new Date()) : new Date().toISOString().slice(0,10);
      var rpcName = 'phase1_daily_dashboard';
      var r = await window.SB.rpc(rpcName, { p_business_date: day });
      if (r && r.error) throw new Error(r.error.message || 'No se pudo cargar Fase 1');
      E.phase1Daily = r ? r.data : null;
      return E.phase1Daily;
    } catch (e) {
      console.warn('[MUSTAPAN API] dashboard Fase 1:', e.message);
      return null;
    }
  }

  async function pushOrder(localOrder) {
    var remote = await apiFetch('/api/orders', {
      method: 'POST',
      body: JSON.stringify({
        client_name: localOrder.cli,
        description: localOrder.desc,
        total_usd: Number(localOrder.tot || 0),
        advance_usd: Number(localOrder.adel || 0),
        delivery_time: localOrder.hora || null,
        note: localOrder.nota || null,
        phone: localOrder.tel || null,
        status: localOrder.est || 'pendiente'
      })
    });

    var mapped = mapOrder(remote);
    var idx = E.peds.findIndex(function (entry) { return String(entry.id) === String(localOrder.id); });
    if (idx >= 0) E.peds[idx] = mapped;
    saveData();
    if (typeof window.mpRenderBackground === 'function') window.mpRenderBackground();
    else if (!(E.tab === 'caja' && E.cobroOpen)) renderTab();
  }

  async function pushExpense(localExpense) {
    if (!window.SB || !window.SB.rpc) throw new Error('Supabase no disponible');
    var clientKey = String(localExpense.syncId || localExpense.id || '');
    if (!clientKey) throw new Error('Gasto sin identificador');
    var expenseSessionId = await ensureCashSession();
    var result = await window.SB.rpc('phase1_create_expense_v1', {
      p_client_key: clientKey,
      p_description: localExpense.desc,
      p_amount_usd: Number(localExpense.monto || 0),
      p_amount_bs: Number(localExpense.montoBs || 0),
      p_exchange_rate: Number(localExpense.tasa || 0) || null,
      p_category: localExpense.cat || 'otr',
      p_payment_method: localExpense.met || 'efectivo_bs',
      p_session_id: expenseSessionId,
      p_spent_at: localExpense.ts || new Date().toISOString()
    });
    if (result && result.error) throw new Error(result.error.message || 'No se pudo registrar el gasto');
    var remote = result ? result.data : null;
    if (Array.isArray(remote)) remote = remote[0];
    if (!remote) throw new Error('El servidor no devolvió el gasto');
    var mapped = mapExpense(remote);
    mapped.eNom = localExpense.eNom || mapped.eNom;
    mapped.syncId = localExpense.syncId || clientKey;
    var idx = E.gastos.findIndex(function (entry) {
      return String(entry.id) === String(localExpense.id) || String(entry.syncId || '') === String(clientKey);
    });
    if (idx >= 0) E.gastos[idx] = mapped; else E.gastos.push(mapped);
    saveData();
    if (typeof window.mpRenderBackground === 'function') window.mpRenderBackground();
    else if (!(E.tab === 'caja' && E.cobroOpen)) renderTab();
    return mapped;
  }

  async function pushFiado(localFiado) {
    if (!localFiado || !window.SB || !window.SB.rpc) throw new Error('Supabase no disponible');
    var fiadoPayload = deepClone(localFiado);
    delete fiadoPayload._cloud;
    delete fiadoPayload.syncId;
    var result = await window.SB.rpc('upsert_fiado_v2', { p_fiado: fiadoPayload });
    if (result && result.error) throw new Error(result.error.message || 'No se pudo sincronizar el fiado');
    var remote = result ? result.data : null;
    if (Array.isArray(remote)) remote = remote[0];
    if (!remote || !remote.id) throw new Error('El servidor no confirmó el fiado');
    remote._cloud = true;
    remote.syncId = localFiado.syncId || remote.syncId || remote.id;

    // V31: solo los fiados NUEVOS descuentan stock. Los históricos cargados desde
    // Supabase no se descuentan retroactivamente al editarlos/cobrarlos.
    var shouldApplyStock = !localFiado._cloud && !localFiado._formalId && Array.isArray(localFiado.items) && localFiado.items.length>0;
    if (shouldApplyStock) {
      try {
        await pushFiadoStock(Object.assign({}, localFiado, remote, { items: localFiado.items }));
        remote._stockApplied = true;
        setTimeout(function(){ forceFullSync(false); },250);
      } catch (stockErr) {
        remote._stockPending = true;
        var already = offlineQueue.some(function(q){return q.action==='fiado_stock' && q.payload && String(q.payload.id)===String(localFiado.id);});
        if(!already) enqueueOffline('fiado_stock', Object.assign({}, localFiado, remote, {items:localFiado.items}));
        safeNotif('⚠️ Fiado guardado; descuento de stock pendiente de sincronización');
      }
    }

    var idx = (E.fiados || []).findIndex(function (entry) {
      return String(entry.id) === String(localFiado.id) ||
        (entry.syncId && String(entry.syncId) === String(localFiado.syncId || ''));
    });
    if (idx >= 0) E.fiados[idx] = Object.assign({}, E.fiados[idx], remote);
    else E.fiados.push(remote);
    saveData();
    return remote;
  }


  async function superadminSaveFiado(localFiado, reason, action) {
    if (!localFiado || !window.SB || !window.SB.rpc) throw new Error('Supabase no disponible');
    var result = await window.SB.rpc('superadmin_save_fiado_v1', {
      p_fiado: localFiado,
      p_reason: String(reason || ''),
      p_action: String(action || 'edit')
    });
    if (result && result.error) throw new Error(result.error.message || 'No se pudo corregir el fiado');
    var remote = result ? result.data : null;
    if (Array.isArray(remote)) remote = remote[0];
    if (!remote || !remote.id) throw new Error('El servidor no confirmó la corrección');
    remote._cloud = true;
    remote.syncId = localFiado.syncId || remote.syncId || remote.id;
    var idx = (E.fiados || []).findIndex(function (entry) { return String(entry.id) === String(localFiado.id); });
    if (idx >= 0) E.fiados[idx] = Object.assign({}, E.fiados[idx], remote);
    else E.fiados.push(remote);
    saveData();
    return remote;
  }

  async function setFavoriteOrder(ids) {
    if (!window.SB || !window.SB.from) throw new Error('Supabase no disponible');
    if (!E.ses || E.ses.rol !== 'superadmin') throw new Error('Solo superadmin puede cambiar favoritos');

    var clean = [];
    (ids || []).forEach(function(id){
      id=String(id||'');
      if(isUuid(id) && clean.indexOf(id)<0) clean.push(id);
    });
    if(clean.length>50) throw new Error('Demasiados favoritos');

    // Leer metadata real del servidor para modificar solo favoritos sin borrar
    // otros campos del producto.
    var current = await window.SB.from('products').select('id,name,metadata');
    if(current && current.error) throw new Error(current.error.message || 'No se pudieron leer los productos');
    var rows = current && Array.isArray(current.data) ? current.data : [];

    var byId = Object.create(null);
    rows.forEach(function(row){ byId[String(row.id)] = row; });

    for(var v=0; v<clean.length; v++){
      if(!byId[clean[v]]) throw new Error('Uno o más productos no existen o no son visibles');
    }

    // Tocar solo productos que están en el nuevo orden o que ya tenían metadata
    // de favorito. Cada UPDATE lleva WHERE id = ..., evitando el error de Supabase.
    var touched = rows.filter(function(row){
      var id=String(row.id),m=row.metadata||{};
      return clean.indexOf(id)>=0 ||
        Object.prototype.hasOwnProperty.call(m,'favorite') ||
        Object.prototype.hasOwnProperty.call(m,'favorite_rank') ||
        Object.prototype.hasOwnProperty.call(m,'favorite_updated_at') ||
        Object.prototype.hasOwnProperty.call(m,'favorite_updated_by');
    });

    var before = touched.map(function(row){
      return {id:String(row.id),metadata:Object.assign({},row.metadata||{})};
    });

    var now = new Date().toISOString();
    var updated = [];

    try{
      for(var i=0;i<touched.length;i++){
        var row=touched[i],id=String(row.id),rank=clean.indexOf(id);
        var meta=Object.assign({},row.metadata||{});

        delete meta.favorite;
        delete meta.favorite_rank;
        delete meta.favorite_updated_at;
        delete meta.favorite_updated_by;

        if(rank>=0){
          meta.favorite=true;
          meta.favorite_rank=rank+1;
          meta.favorite_updated_at=now;
        }

        var u = await window.SB.from('products')
          .update({metadata:meta,updated_at:now})
          .eq('id',id)
          .select('id,metadata')
          .single();

        if(u && u.error) throw new Error(u.error.message || ('No se pudo actualizar '+(row.name||id)));
        updated.push(id);
      }
    }catch(err){
      // Rollback compensatorio: restaurar metadata previa de los productos que
      // alcanzaron a actualizarse, siempre con WHERE id.
      for(var r=0;r<before.length;r++){
        if(updated.indexOf(before[r].id)<0) continue;
        try{
          await window.SB.from('products')
            .update({metadata:before[r].metadata,updated_at:new Date().toISOString()})
            .eq('id',before[r].id);
        }catch(rollbackErr){}
      }
      throw err;
    }

    // Reflejar inmediatamente el orden confirmado.
    (E.prods||[]).forEach(function(p){
      var rank=clean.indexOf(String(p.id));
      p.fav=rank>=0;
      p.favRank=rank>=0?rank+1:null;
    });
    if(typeof window.mpSortProductsGlobal==='function') E.prods=window.mpSortProductsGlobal(E.prods||[]);
    saveData();

    setTimeout(function(){ forceFullSync(false); },200);
    return {
      ok:true,
      count:clean.length,
      favorites:clean.map(function(id,idx){
        var p=(E.prods||[]).find(function(x){return String(x.id)===id;});
        return {id:id,name:p?p.nom:'',rank:idx+1};
      })
    };
  }

  async function getFiadoInventoryStatus(localFiado) {
    if (!localFiado || !window.SB || !window.SB.rpc) throw new Error('Supabase no disponible');
    var r = await window.SB.rpc('phase31_credit_inventory_status', { p_fiado_id: String(localFiado.id || localFiado._formalId || '') });
    if (r && r.error) throw new Error(r.error.message || 'No se pudo consultar inventario del fiado');
    var d = r ? r.data : null;
    if (Array.isArray(d)) d=d[0];
    return d || {stock_was_deducted:false,items:[]};
  }

  async function restoreFiadoInventoryFromStatus(localFiado, status, reason) {
    status = status || {};
    var formal = status.formal_id ? String(status.formal_id) : String(localFiado._formalId || '');
    var rows = Array.isArray(status.items) ? status.items : [];
    var restored = 0;
    for (var i=0;i<rows.length;i++) {
      var row=rows[i],qty=Math.max(0,Math.floor(Number(row.pending_return||0)));
      if(!qty)continue;
      var rr=await window.SB.rpc('register_inventory_movement',{
        p_product_id:String(row.product_id),
        p_movement_type:'return',
        p_quantity_delta:qty,
        p_reference_id:formal||null,
        p_reference_table:'credit_sales',
        p_note:'Devolución por fiado eliminado · '+String(reason||'Corrección administrativa')
      });
      if(rr&&rr.error)throw new Error(rr.error.message||'No se pudo devolver stock');
      restored += qty;
    }
    setTimeout(function(){ forceFullSync(false); },200);
    return restored;
  }

  async function restoreFiadoInventory(localFiado, reason) {
    var status = await getFiadoInventoryStatus(localFiado);
    return restoreFiadoInventoryFromStatus(localFiado,status,reason);
  }

  async function superadminDeleteFiado(localFiado, reason, restoreStock, suppliedStatus) {
    if (!localFiado || !window.SB || !window.SB.rpc) throw new Error('Supabase no disponible');

    var preStatus=suppliedStatus||null;
    if(restoreStock && !preStatus){
      try{preStatus=await getFiadoInventoryStatus(localFiado);}catch(eStatus){
        throw new Error('No se pudo verificar si este fiado descontó stock: '+String(eStatus.message||eStatus));
      }
    }

    var result = await window.SB.rpc('superadmin_delete_fiado_v2', {
      p_fiado_id: String(localFiado.id || ''),
      p_reason: String(reason || ''),
      p_snapshot: localFiado
    });
    if (result && result.error) throw new Error(result.error.message || 'No se pudo eliminar el fiado');

    var restoreQueued=false,restoredUnits=0;
    if(restoreStock && preStatus && preStatus.stock_was_deducted){
      try{
        restoredUnits=await restoreFiadoInventoryFromStatus(localFiado,preStatus,reason);
      }catch(eRestore){
        restoreQueued=true;
        var exists=offlineQueue.some(function(q){return q.action==='fiado_restore' && q.payload && String(q.payload.id)===String(localFiado.id);});
        if(!exists)enqueueOffline('fiado_restore',{
          id:localFiado.id,
          _formalId:localFiado._formalId||preStatus.formal_id,
          reason:String(reason||'Corrección administrativa')
        });
      }
    }

    E.fiados = (E.fiados || []).filter(function (entry) {
      if(!entry)return false;
      if(String(entry.est||'').toLowerCase()==='anulado')return false;
      return String(entry.id) !== String(localFiado.id) &&
             String(entry._formalId||'') !== String(localFiado._formalId||'');
    });
    saveData();

    var data=result?result.data:localFiado;
    if(!data||typeof data!=='object')data={};
    data.stock_was_deducted=!!(preStatus&&preStatus.stock_was_deducted);
    data.restored_units=restoredUnits;
    data.restore_queued=restoreQueued;
    return data;
  }

  async function superadminReverseFiadoPayment(localFiado, payment, amount, reason) {
    if (!localFiado || !window.SB || !window.SB.rpc) throw new Error('Supabase no disponible');
    var result = await window.SB.rpc('superadmin_void_fiado_payment_sale_v1', {
      p_fiado_id: String(localFiado.id || ''),
      p_payment_id: payment && payment.id ? String(payment.id) : '',
      p_amount: Number(amount || 0),
      p_reason: String(reason || '')
    });
    if (result && result.error) throw new Error(result.error.message || 'No se pudo anular el ingreso asociado');
    var data = result ? result.data : null;
    if (Array.isArray(data)) data = data[0];
    var saleId = data && data.sale_id ? String(data.sale_id) : '';
    var paymentId = payment && payment.id ? String(payment.id) : '';
    E.ventas = (E.ventas || []).filter(function (entry) {
      if (saleId && String(entry.id) === saleId) return false;
      if (paymentId && String(entry.fiadoPaymentId || '') === paymentId) return false;
      return true;
    });
    saveData();
    return data || { ok: true, found: false };
  }

  async function recoverTodaysFiadosOnce() {
    if (!E || !E.ses || E.ses.rol !== 'empleado' || !Array.isArray(E.fiados)) return;
    var day;
    try { day = new Intl.DateTimeFormat('en-CA',{timeZone:'America/Caracas',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date()); }
    catch (e) { day = new Date().toISOString().slice(0,10); }
    var marker = 'mustapan_fiado_recovery_v3:' + String(E.ses.id || '') + ':' + day;
    if (localStorage.getItem(marker) === 'done') return;
    var candidates = E.fiados.filter(function (f) {
      if (!f || String(f.eId || '') !== String(E.ses.id || '')) return false;
      var fd;
      try { fd = new Intl.DateTimeFormat('en-CA',{timeZone:'America/Caracas',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(f.ts)); }
      catch (e2) { fd = String(f.ts || '').slice(0,10); }
      return fd === day;
    });
    var ok = true;
    for (var i=0;i<candidates.length;i+=1) {
      try { await pushFiado(candidates[i]); }
      catch (err) { enqueueOffline('fiado_save', candidates[i]); ok = false; }
    }
    if (ok) localStorage.setItem(marker,'done');
  }



  async function createPriceAuthorization(data) {
    if (!window.SB || !window.SB.rpc) throw new Error('Supabase no disponible');
    var r = await window.SB.rpc('phase39_create_price_authorization', {
      p_pin_hash: String(data.pinHash || ''),
      p_product_id: String(data.productId || ''),
      p_special_price_bs: Number(data.specialPriceBs || 0),
      p_max_quantity: Math.floor(Number(data.maxQuantity || 0)),
      p_expires_at: String(data.expiresAt || ''),
      p_reason: data.reason ? String(data.reason) : null
    });
    if (r && r.error) throw new Error(r.error.message || 'No se pudo crear la autorización');
    return r ? r.data : null;
  }
  async function lookupPriceAuthorization(pinHash) {
    if (!window.SB || !window.SB.rpc) throw new Error('Supabase no disponible');
    var r = await window.SB.rpc('phase39_lookup_price_authorization', { p_pin_hash: String(pinHash || '') });
    if (r && r.error) throw new Error(r.error.message || 'PIN inválido');
    return r ? r.data : null;
  }
  async function redeemPriceAuthorization(pinHash, quantity) {
    if (!window.SB || !window.SB.rpc) throw new Error('Supabase no disponible');
    var r = await window.SB.rpc('phase39_redeem_price_authorization', {
      p_pin_hash: String(pinHash || ''),
      p_quantity: Math.floor(Number(quantity || 0))
    });
    if (r && r.error) throw new Error(r.error.message || 'No se pudo aplicar el PIN');
    return r ? r.data : null;
  }
  async function listPriceAuthorizations() {
    if (!window.SB || !window.SB.rpc) throw new Error('Supabase no disponible');
    var r = await window.SB.rpc('phase39_list_price_authorizations');
    if (r && r.error) throw new Error(r.error.message || 'No se pudo consultar autorizaciones');
    return r ? r.data : [];
  }
  async function cancelPriceAuthorization(id, reason) {
    if (!window.SB || !window.SB.rpc) throw new Error('Supabase no disponible');
    var r = await window.SB.rpc('phase39_cancel_price_authorization', {
      p_id: String(id || ''),
      p_reason: reason ? String(reason) : null
    });
    if (r && r.error) throw new Error(r.error.message || 'No se pudo cancelar');
    return r ? r.data : null;
  }

  async function transferFiadoToClient(localFiado, targetClientId, reason) {
    if (!window.SB || !window.SB.rpc) throw new Error('Supabase no disponible');
    if (!localFiado) throw new Error('Fiado no disponible');
    var r = await window.SB.rpc('phase34_transfer_fiado_to_client', {
      p_fiado_id: String(localFiado.id || localFiado._formalId || ''),
      p_target_client_id: String(targetClientId || ''),
      p_reason: String(reason || '')
    });
    if (r && r.error) throw new Error(r.error.message || 'No se pudo transferir el fiado');

    var data=r?r.data:null;
    if(Array.isArray(data))data=data[0];
    var target=(E.clis||[]).find(function(c){return String(c.id)===String(targetClientId);});
    var idx=(E.fiados||[]).findIndex(function(f){return String(f.id)===String(localFiado.id);});
    if(idx>=0){
      E.fiados[idx]=Object.assign({},E.fiados[idx],data||{},{
        cli:target?target.nom:(data&&data.cli)||E.fiados[idx].cli,
        tel:target?target.tel:(data&&data.tel)||E.fiados[idx].tel,
        clientId:String(targetClientId),
        _upd:new Date().toISOString()
      });
    }
    saveData();
    setTimeout(function(){forceFullSync(false);},250);
    return idx>=0?E.fiados[idx]:(data||localFiado);
  }

  async function archiveClient(localClient, reason) {
    if (!window.SB || !window.SB.from) throw new Error('Supabase no disponible');
    if (!localClient || !isUuid(localClient.id)) throw new Error('Cliente no sincronizado');
    if (!E.ses || E.ses.rol !== 'superadmin') throw new Error('Solo superadmin puede eliminar clientes');

    // Verificación remota: no archivar si tiene deuda abierta.
    var credits = await window.SB.from('credit_sales')
      .select('id,status,voided_at')
      .eq('client_id', String(localClient.id))
      .is('voided_at', null)
      .in('status', ['pendiente','parcial'])
      .limit(1);
    if (credits && credits.error) throw new Error(credits.error.message || 'No se pudo verificar los fiados del cliente');
    if (credits && Array.isArray(credits.data) && credits.data.length) {
      throw new Error('Este cliente todavía tiene fiados activos. Transfiérelos o páguelos primero.');
    }

    var upd = await window.SB.from('clients')
      .update({
        is_active:false,
        updated_at:new Date().toISOString()
      })
      .eq('id', String(localClient.id))
      .select('id,name,is_active')
      .single();
    if (upd && upd.error) throw new Error(upd.error.message || 'No se pudo eliminar el cliente');

    E.clis=(E.clis||[]).filter(function(c){return String(c.id)!==String(localClient.id);});
    saveData();
    setTimeout(function(){forceFullSync(false);},250);
    return upd?upd.data:null;
  }

  async function pushClient(localClient) {
    var body = {
      name: localClient.nom,
      phone: localClient.tel || null,
      rif: localClient.rif || null,
      notes: localClient.notas || null
    };

    var remote = isUuid(localClient.id)
      ? await apiFetch('/api/operations/clients/' + localClient.id, {
          method: 'PATCH',
          body: JSON.stringify(body)
        })
      : await apiFetch('/api/operations/clients', {
          method: 'POST',
          body: JSON.stringify(body)
        });

    var mapped = mapClient(remote);
    if(localClient.active===false)mapped.active=false;
    var localId = String(localClient.id);
    var key = clientKey(mapped);
    var idx = E.clis.findIndex(function (entry) { return String(entry.id) === localId; });
    if (idx >= 0) E.clis[idx] = mapped;
    else E.clis.push(mapped);
    // Elimina copias temporales del mismo cliente creadas por la sincronización antigua.
    var seen = false;
    E.clis = E.clis.filter(function (entry) {
      if (clientKey(entry) !== key) return true;
      if (String(entry.id) === String(mapped.id)) { seen = true; return true; }
      return false;
    });
    if (!seen) E.clis.push(mapped);
    saveData();
    if (typeof window.mpRenderBackground === 'function') window.mpRenderBackground();
    else if (!(E.tab === 'caja' && E.cobroOpen)) renderTab();
    return mapped;
  }

  function isBagProductPayload(product) {
    return !!product && /\bbolsa\s+de\b/i.test(String(product.nom || product.name || ''));
  }

  function normalizeProductStockForApi(product) {
    if (!product || product.stk === null || product.stk === undefined) return null;
    var value = Number(product.stk);
    if (!Number.isFinite(value)) value = 0;
    value = Math.max(0, value);

    // El backend usa INTEGER. Para datos legados de bolsas con fracciones,
    // ceil conserva la cantidad física anterior al contador de unidades.
    if (isBagProductPayload(product)) return Math.max(0, Math.ceil(value - 0.0000001));
    return Math.max(0, Math.round(value));
  }

  function currentProductForRejected(payload) {
    if (!window.E || !Array.isArray(E.prods)) return null;
    payload = payload || {};
    var id = payload.id !== undefined && payload.id !== null ? String(payload.id) : '';
    var name = String(payload.nom || payload.name || '').trim().toLowerCase();
    return E.prods.find(function (product) {
      if (id && String(product.id) === id) return true;
      return name && String(product.nom || '').trim().toLowerCase() === name;
    }) || null;
  }

  function isIntegerStockRejection(record) {
    var msg = String(
      record && (
        record.motivo ||
        (record.error && record.error.message) ||
        ''
      ) || ''
    );
    return String(record && record.accion || '') === 'product_save'
      && /stock/i.test(msg)
      && /expected int|entero|received number|invalid input/i.test(msg);
  }

  async function repairLegacyRejectedProducts() {
    if (!window.E || !E.ses || !Array.isArray(E.fallidos) || !E.fallidos.length) {
      return { repaired: 0 };
    }

    var repaired = 0;
    var keep = [];
    E.fallidos.forEach(function (record) {
      if (!isIntegerStockRejection(record)) {
        keep.push(record);
        return;
      }

      var payload = deepClone(record.payload || {});
      var current = currentProductForRejected(payload);
      if (current) payload = deepClone(current);
      var fixedStock = normalizeProductStockForApi(payload);
      if (fixedStock !== null) payload.stk = fixedStock;

      if (enqueueOffline('product_save', payload)) repaired += 1;
      else keep.push(record);
    });

    if (repaired > 0) {
      E.fallidos = keep;
      try { if (typeof window.saveData === 'function') window.saveData(); } catch (e) {}
      refreshRejectedCounter();
      safeNotif('🛠️ ' + repaired + ' rechazo(s) de stock corregido(s) automáticamente');
      try { await flushOfflineQueue(); } catch (e2) {}
    }

    return { repaired: repaired };
  }

  window.MP_REPAIR_REJECTED_PRODUCTS = repairLegacyRejectedProducts;

  async function pushProduct(localProduct) {
    var category = CATEGORY_BY_SLUG[localProduct.cat] || null;
    var normalizedStock = normalizeProductStockForApi(localProduct);
    if (normalizedStock !== null) localProduct.stk = normalizedStock;
    var isExistingProduct = !!(localProduct.id && String(localProduct.id).indexOf('-') >= 0);
    var body = {
      name: localProduct.nom,
      price_usd: Number(localProduct.pr || 0),
      icon: localProduct.ic || '📦',
      has_variants: !!(localProduct.vars && localProduct.vars.length),
      variants: (localProduct.vars || []).map(function (variant) {
        return { label: variant.lb, price_usd: Number(variant.pr || 0) };
      }),
      stock: normalizedStock,
      ilimitado: localProduct.ilimitado === true,
      is_active: !!localProduct.on,
      img: localProduct.img || null
    };

    // V27: en una edición existente, una categoría desconocida/no cargada
    // jamás se convierte en NULL. Omitir el campo hace que el servidor conserve
    // la categoría actual. En un producto nuevo sí usamos "otros" como fallback.
    if (category && category.id) {
      body.category_id = category.id;
    } else if (!isExistingProduct) {
      var fallbackCategory = CATEGORY_BY_SLUG.otros || null;
      if (fallbackCategory && fallbackCategory.id) body.category_id = fallbackCategory.id;
    }

    var remote = isExistingProduct
      ? await apiFetch('/api/catalog/products/' + localProduct.id, {
          method: 'PATCH',
          body: JSON.stringify(body)
        })
      : await apiFetch('/api/catalog/products', {
          method: 'POST',
          body: JSON.stringify(body)
        });

    var mapped = mapProduct(remote);

    // Algunos PATCH devuelven el producto sin expandir la relación category.
    // Si el servidor no devolvió información de categoría, conservar la local.
    if (!remote.category && !remote.category_id && localProduct.cat) {
      mapped.cat = localProduct.cat;
    }

    mapped.img = localProduct.img || mapped.img || '';
    mapped._locTs = Date.now();
    mapped.porPeso = localProduct.porPeso === true;
    if (localProduct.fav === true) mapped.fav = true;
    if (Number(localProduct.favRank || 0) > 0) mapped.favRank = Number(localProduct.favRank);
    if (localProduct.prBs != null && localProduct.prBs > 0) mapped.prBs = localProduct.prBs;
    if (Array.isArray(localProduct.vars) && localProduct.vars.length && !(mapped.vars && mapped.vars.length)) mapped.vars = localProduct.vars;
    if (localProduct.ilimitado === true) mapped.ilimitado = true;
    var idx = E.prods.findIndex(function (entry) { return String(entry.id) === String(localProduct.id); });
    if (idx >= 0) E.prods[idx] = mapped;
    else E.prods.push(mapped);

    // Sincronizar imagen en Supabase para cross-device
    if (mapped.img && mapped.id) {
      saveProductImage(String(mapped.id), mapped.img).catch(function() {});
    }

    saveData();
    if (typeof window.mpRenderBackground === 'function') window.mpRenderBackground();
    else if (!(E.tab === 'caja' && E.cobroOpen)) renderTab();
  }

  async function pushSettings() {
    var remote = await apiFetch('/api/catalog/settings', {
      method: 'PATCH',
      body: JSON.stringify({
        org_name: E.cfg.nom || 'MUSTAPAN',
        slogan: E.cfg.slogan || '',
        rif: E.cfg.rif || '',
        address: E.cfg.dir || '',
        phone: E.cfg.tel || '',
        theme: E.cfg.tema || 'dorado',
        tasa_bcv: Number(E.cfg.tasaBCV || 0),
        tasa_paralela: Number(E.cfg.tasaPar || 0),
        tasa_manual: !!E.cfg.tasaManual,
        pm_banco: E.cfg.pmBanco || '',
        pm_numero: E.cfg.pmNum || '',
        pm_cedula: E.cfg.pmCed || '',
        zelle_email: E.cfg.zelleEmail || '',
        binance_tag: E.cfg.binTag || '',
        termica: E.cfg.termica || '58mm',
        memb_descuento: Number(E.cfg.membDescuento || 10)
      })
    });
    clearSettingsDirty();
    if (remote) {
      mapSettings(remote);
      saveData();
    }
  }

  function categoryPayload(localCategory, index) {
    var slug = String(localCategory.id || localCategory.slug || localCategory.lb || 'categoria')
      .toLowerCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '')
      .slice(0, 30) || ('cat_' + index);
    return {
      slug: slug,
      label: String(localCategory.lb || localCategory.label || slug).trim().slice(0, 50) || slug,
      icon: String(localCategory.ic || localCategory.icon || '📦').trim().slice(0, 10) || '📦',
      sort_order: Number(index || 0),
      is_active: localCategory.is_active !== false
    };
  }

  async function pushCategory(localCategory, index) {
    var payload = categoryPayload(localCategory, index);
    var remote = CATEGORY_BY_SLUG[payload.slug] || CATEGORY_BY_ID[localCategory.id] || null;
    if (remote && remote.id) {
      await apiFetch('/api/catalog/categories/' + remote.id, {
        method: 'PATCH',
        body: JSON.stringify(payload)
      });
    } else {
      await apiFetch('/api/catalog/categories', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
    }
  }

  async function pushCategories(categories) {
    var list = categories || E.cfg.cats || [];
    for (var i = 0; i < list.length; i += 1) {
      await pushCategory(list[i], i);
    }
    clearSettingsDirty();
    await loadRemoteState();
  }

  async function pushDeletedCategory(localCategory) {
    if (!localCategory) return;
    var remote = CATEGORY_BY_SLUG[localCategory.id] || CATEGORY_BY_ID[localCategory.id] || null;
    if (!remote || !remote.id) return;
    await apiFetch('/api/catalog/categories/' + remote.id, {
      method: 'PATCH',
      body: JSON.stringify({ is_active: false })
    });
  }

  async function pushOrderStatus(localOrder) {
    await apiFetch('/api/orders/' + localOrder.id + '/status', {
      method: 'PATCH',
      body: JSON.stringify({
        status: localOrder.est,
        note: localOrder.nota || null
      })
    });
  }


  async function loadProductionReconciliationSnapshot() {
    if (!E || !E.ses || (E.ses.rol !== 'admin' && E.ses.rol !== 'superadmin')) {
      window.MP49_PROD_RECON = null;
      return null;
    }
    if (!window.SB || !window.SB.rpc) return null;
    var businessDate = (typeof window.fechaCaracasClave === 'function')
      ? window.fechaCaracasClave(new Date())
      : new Date().toISOString().slice(0,10);
    var r = await window.SB.rpc('phase52_production_reconciliation', { p_business_date: businessDate });
    if (r && r.error) throw new Error(r.error.message || 'No se pudo conciliar la producción y usos internos');
    var data = r ? r.data : null;
    if (Array.isArray(data)) data = data[0] || null;
    window.MP49_PROD_RECON = data && typeof data === 'object' ? data : null;
    return window.MP49_PROD_RECON;
  }


  async function loadProductionFinancialSnapshot() {
    if (!E || !E.ses || (E.ses.rol !== 'admin' && E.ses.rol !== 'superadmin')) {
      window.MP50_PROD_FINANCE = null;
      return null;
    }
    if (!window.SB || !window.SB.rpc) return null;
    var businessDate = (typeof window.fechaCaracasClave === 'function')
      ? window.fechaCaracasClave(new Date())
      : new Date().toISOString().slice(0,10);
    var r = await window.SB.rpc('phase50_production_financial_reconciliation', { p_business_date: businessDate });
    if (r && r.error) throw new Error(r.error.message || 'No se pudo conciliar el valor de producción');
    var data = r ? r.data : null;
    if (Array.isArray(data)) data = data[0] || null;
    window.MP50_PROD_FINANCE = data && typeof data === 'object' ? data : null;
    return window.MP50_PROD_FINANCE;
  }



  async function loadStaffBenefitsSnapshot() {
    if (!E || !E.ses || !window.SB || !window.SB.rpc) {
      window.MP52_STAFF_BENEFITS = null;
      return null;
    }
    var businessDate = (typeof window.fechaCaracasClave === 'function')
      ? window.fechaCaracasClave(new Date())
      : new Date().toISOString().slice(0,10);
    var r = await window.SB.rpc('phase52_staff_benefits_snapshot', { p_business_date: businessDate });
    if (r && r.error) throw new Error(r.error.message || 'No se pudo consultar consumo de personal');
    var data = r ? r.data : null;
    if (Array.isArray(data)) data = data[0] || null;
    window.MP52_STAFF_BENEFITS = data && typeof data === 'object' ? data : null;
    return window.MP52_STAFF_BENEFITS;
  }

  async function registerStaffConsumption(beneficiaryId, items, note) {
    if (!window.SB || !window.SB.rpc) throw new Error('Supabase no disponible');
    var payload = (items || []).map(function(item){
      return {
        product_id: item.product_id || item.productId || item.id || null,
        quantity: Math.max(0, Math.floor(Number(item.quantity != null ? item.quantity : item.qty) || 0))
      };
    }).filter(function(item){ return isUuid(item.product_id) && item.quantity > 0; });
    if (!payload.length) throw new Error('No hay productos válidos para registrar');
    var r = await window.SB.rpc('phase52_register_staff_consumption', {
      p_beneficiary_id: String(beneficiaryId || ''),
      p_items: payload,
      p_note: note ? String(note) : null,
      p_device: 'mustapan-web-v52'
    });
    if (r && r.error) throw new Error(r.error.message || 'No se pudo registrar consumo de personal');
    await loadStaffBenefitsSnapshot();
    try { await loadLooseInventorySnapshot(); } catch (eLoose52) {}
    try { await loadProductionReconciliationSnapshot(); } catch (eProd4952) {}
    try { await loadProductionFinancialSnapshot(); } catch (eProd5052) {}
    return r ? r.data : null;
  }

  async function saveStaffBeneficiary(data) {
    if (!window.SB || !window.SB.rpc) throw new Error('Supabase no disponible');
    var r = await window.SB.rpc('phase52_upsert_staff_beneficiary', {
      p_id: data && data.id ? String(data.id) : null,
      p_code: data && data.code ? String(data.code) : null,
      p_display_name: data && data.displayName ? String(data.displayName) : '',
      p_alias: data && data.alias ? String(data.alias) : null,
      p_is_active: data && data.isActive !== false,
      p_rules: data && Array.isArray(data.rules) ? data.rules : []
    });
    if (r && r.error) throw new Error(r.error.message || 'No se pudo guardar el trabajador');
    var snap = r ? r.data : null;
    if (Array.isArray(snap)) snap = snap[0] || null;
    window.MP52_STAFF_BENEFITS = snap && typeof snap === 'object' ? snap : null;
    return window.MP52_STAFF_BENEFITS;
  }

  async function findExistingSaleByClientKey(clientKey) {
    if (!clientKey || !window.SB || !window.SB.rpc) return null;
    var r = await window.SB.rpc('phase49_find_sale_by_client_key', { p_client_key: String(clientKey) });
    if (r && r.error) throw new Error(r.error.message || 'No se pudo verificar la venta');
    var id = r ? r.data : null;
    if (Array.isArray(id)) id = id[0] || null;
    return id ? String(id) : null;
  }

  async function loadLooseInventorySnapshot() {
    if (!E || !E.ses || (E.ses.rol !== 'admin' && E.ses.rol !== 'superadmin')) {
      window.MP_LOOSE_INVENTORY = [];
      return [];
    }
    if (!window.SB || !window.SB.rpc) return [];
    var r = await window.SB.rpc('phase40_loose_inventory_snapshot');
    if (r && r.error) throw new Error(r.error.message || 'No se pudo consultar bolsas y sueltos');
    var rows = r && Array.isArray(r.data) ? r.data : [];
    window.MP_LOOSE_INVENTORY = rows;
    return rows;
  }

  async function consumeLooseInventory(referenceType, referenceId, items) {
    if (!window.SB || !window.SB.rpc) throw new Error('Supabase no disponible');
    var payload = (items || []).map(function (item) {
      return {
        product_id: item.product_id || item.productId || null,
        quantity: Math.max(0, Math.floor(Number(item.quantity != null ? item.quantity : item.qty) || 0))
      };
    }).filter(function (item) { return isUuid(item.product_id) && item.quantity > 0; });
    if (!payload.length) return { ok: true, items: [] };
    var r = await window.SB.rpc('phase40_consume_loose_inventory', {
      p_reference_type: String(referenceType || ''),
      p_reference_id: String(referenceId || ''),
      p_items: payload
    });
    if (r && r.error) throw new Error(r.error.message || 'No se pudo registrar consumo físico');
    return r ? r.data : null;
  }

  async function setLooseInventory(detailProductId, looseUnits, reason) {
    if (!window.SB || !window.SB.rpc) throw new Error('Supabase no disponible');
    var r = await window.SB.rpc('phase40_set_loose_inventory', {
      p_detail_product_id: String(detailProductId || ''),
      p_loose_units: Math.floor(Number(looseUnits || 0)),
      p_reason: reason ? String(reason) : null
    });
    if (r && r.error) throw new Error(r.error.message || 'No se pudieron ajustar los sueltos');
    await loadLooseInventorySnapshot();
    try { await loadProductionReconciliationSnapshot(); } catch (eProd49) {}
    try { await loadProductionFinancialSnapshot(); } catch (eProd50) {}
    return r ? r.data : null;
  }

  async function pushFiadoStock(localFiado) {
    if (!localFiado || !isUuid(localFiado.id)) return null;
    var sourceItems = Array.isArray(localFiado.items) ? localFiado.items : [];
    if (!sourceItems.length) return null;
    if (!window.SB) throw new Error('Supabase no disponible');
    var items = sourceItems.map(function (item) {
      var name = item.baseNom || String(item.nom || '').replace(/\s\([^)]*\)$/, '');
      var candidateId = item.productId || null;
      return {
        product_id: isUuid(candidateId) ? candidateId : null,
        product_name: name,
        quantity: item.porPeso === true && Number(item.pesoGramos) > 0 ? Math.round(Number(item.pesoGramos)) : Number(item.qty || 0)
      };
    }).filter(function (item) { return item.quantity > 0; });
    if (!items.length) return null;
    var result = await window.SB.rpc('register_credit_stock', {
      p_reference_id: localFiado.id,
      p_items: items
    });
    if (result && result.error) throw new Error(result.error.message || 'No se pudo descontar stock del fiado');
    var looseRef = String(localFiado.syncId || localFiado.id || '');
    try {
      await consumeLooseInventory('credit', looseRef, items);
    } catch (looseError) {
      enqueueOffline('loose_inventory_consume', { reference_type: 'credit', reference_id: looseRef, items: items });
      console.warn('[MUSTAPAN] inventario suelto del fiado pendiente:', looseError.message);
    }
    try { await loadProductionReconciliationSnapshot(); } catch (eProd49) {}
    try { await loadProductionFinancialSnapshot(); } catch (eProd50) {}
    return result ? result.data : null;
  }

  async function pushSale(localSale) {
    var sessionId = await ensureCashSession();
    var items = (localSale.items || []).map(function (item) {
      var cleanName = String(item.nom || '');
      var variant = item.variant || null;
      var productName = item.baseNom || cleanName;
      var match = cleanName.match(/^(.*)\s\((.*)\)$/);
      if (!item.baseNom && match) {
        productName = match[1];
        variant = variant || match[2];
      }
      var normalizedName = String(productName).trim().toLowerCase().replace(/\s+/g, ' ');
      var product = null;
      if (item.productId != null) {
        product = E.prods.find(function (entry) { return String(entry.id) === String(item.productId); });
      }
      if (!product) {
        product = E.prods.find(function (entry) {
          return String(entry.nom || '').trim().toLowerCase().replace(/\s+/g, ' ') === normalizedName;
        });
      }
      var candidateId = item.productId || (product && product.id);
      return {
        product_id: isUuid(candidateId) ? candidateId : null,
        product_name: productName,
        variant: variant,
        quantity: Number(item.qty || 0),
        unit_price: Number(item.pr || 0),
        icon: item.ic || (product ? product.ic : '📦')
      };
    });

    // Métodos nuevos (débito/crédito/biopago): el backend aún no los acepta.
    // Se envían como 'pago_movil' con etiqueta [met:xxx] en pm_ref para no perder el método real.
    var MET_BACKEND = { efectivo_usd: 1, efectivo_bs: 1, pago_movil: 1, zelle: 1, binance: 1 };
    var metLocal = localSale.met || 'efectivo_usd';
    var metEnviar = MET_BACKEND[metLocal] ? metLocal : 'pago_movil';
    var refEnviar = localSale.pmRef || null;
    if (metEnviar !== metLocal) { refEnviar = '[met:' + metLocal + ']' + (localSale.pmRef || ''); }

    var payments;
    if (Array.isArray(localSale.mix) && localSale.mix.length > 1) {
      if (localSale.mix.length !== 2) throw new Error('El pago mixto debe tener exactamente dos métodos');
      var localMethods = localSale.mix.map(function (pg) { return String(pg.met || ''); });
      if (!localMethods[0] || !localMethods[1] || localMethods[0] === localMethods[1]) throw new Error('Los métodos del pago mixto deben ser diferentes');
      var localPaySum = localSale.mix.reduce(function (s, pg) { return s + Number(pg.usd || 0); }, 0);
      var localBsSum = localSale.mix.reduce(function (s, pg) { return s + Number(pg.bs || 0); }, 0);
      if (localSale.mix.some(function (pg) { return !(Number(pg.usd || 0) > 0); })) throw new Error('Cada parte del pago mixto debe ser mayor a cero');
      if (Math.abs(localPaySum - Number(localSale.tot || 0)) > 0.005) throw new Error('La suma del pago mixto no coincide con el total de la venta');
      if (localBsSum > 0 && Math.abs(localBsSum - Number(localSale.totBs || 0)) > 0.51) throw new Error('La suma en bolívares del pago mixto no coincide con el total');
      payments = localSale.mix.map(function (pg) {
        var me = MET_BACKEND[pg.met] ? pg.met : 'pago_movil';
        return {
          payment_method: me,
          amount_usd: Number(pg.usd || 0),
          amount_bs: Number(pg.bs || 0),
          pm_ref: me !== pg.met ? ('[met:' + pg.met + ']') : null
        };
      });
    } else {
      payments = [{
        payment_method: metEnviar,
        amount_usd: Number(localSale.tot || 0),
        amount_bs: Number(localSale.met === 'efectivo_bs' ? localSale.totBs : 0),
        pm_ref: refEnviar
      }];
    }

    if (!Array.isArray(payments) || payments.length < 1 || payments.length > 2) throw new Error('La venta debe tener uno o dos métodos de pago');
    var paymentTotalCheck = payments.reduce(function (sum, pg) { return sum + Number(pg.amount_usd || 0); }, 0);
    if (payments.some(function (pg) { return !(Number(pg.amount_usd || 0) > 0) || Number(pg.amount_bs || 0) < 0; })) throw new Error('Los montos de pago son inválidos');
    if (Math.abs(paymentTotalCheck - Number(localSale.tot || 0)) > 0.005) throw new Error('La suma de los pagos no coincide exactamente con el total');

    var syncKey = String(localSale.syncId || ('sale_' + String(localSale.ts || '') + '_' + String(localSale.id || '') + '_' + String(localSale.eId || ''))).replace(/[^a-zA-Z0-9_.:-]/g, '_');
    localSale.syncId = syncKey;
    var cleanNote = String(localSale.nota || '').trim();
    var authTags = Array.isArray(localSale.priceAuths) ? localSale.priceAuths.map(function(a){return '[price-auth:'+String(a.id||'')+']';}).join('') : '';
    var serverNote = (cleanNote ? cleanNote + ' ' : '') + '[mp-stock-v2][mp-sale:' + syncKey + ']' + authTags;

    // V49: la idempotencia pertenece a la venta, NO al cajero actual.
    // Si una venta fue transferida de empleado a Hammad y el teléfono viejo la reenvía,
    // se reconoce por client_sale_key y jamás vuelve a descontar stock.
    var existingSaleId = null;
    try { existingSaleId = await findExistingSaleByClientKey(syncKey); } catch (eFind49) {}
    if (existingSaleId) {
      try { await loadRemoteState(false); } catch (eReload49) {}
      return existingSaleId;
    }

    var remote = await apiFetch('/api/sales', {
      method: 'POST',
      body: JSON.stringify({
        session_id: sessionId,
        total_usd: Number(localSale.tot || 0),
        total_bs: Number(localSale.totBs || 0),
        exchange_rate: Number(localSale.tasa || E.cfg.tasaBCV || 0),
        discount_usd: Number(localSale.disc || 0),
        note: serverNote,
        table_ref: localSale.mesa || null,
        membership_id: null,
        items: items,
        payments: payments,
        cashier_id: localSale.eId != null ? String(localSale.eId) : null,
        seller_name: localSale.eNom || ''
      })
    });

    try {
      await consumeLooseInventory('sale', syncKey, items);
    } catch (looseError) {
      enqueueOffline('loose_inventory_consume', { reference_type: 'sale', reference_id: syncKey, items: items });
      console.warn('[MUSTAPAN] inventario suelto pendiente:', looseError.message);
    }
    try { await loadProductionReconciliationSnapshot(); } catch (eProd49) {}
    try { await loadProductionFinancialSnapshot(); } catch (eProd50) {}

    var mapped = mapSale(remote);
    mapped.met = metLocal; // conservar el método real localmente
    mapped.syncId = localSale.syncId;
    mapped.nota = localSale.nota || '';
    if (Array.isArray(localSale.priceAuths)) mapped.priceAuths = localSale.priceAuths;
    if (localSale.eId != null) mapped.eId = localSale.eId;
    if (localSale.eNom) mapped.eNom = localSale.eNom;
    var idx = E.ventas.findIndex(function (entry) { return String(entry.id) === String(localSale.id); });
    if (idx >= 0) E.ventas[idx] = mapped;
    else E.ventas.push(mapped);
    saveData();
  }

  function wrapAsyncMutation(name, resolver) {
    if (typeof window[name] !== 'function') return;
    var original = window[name];
    window[name] = function wrappedMutation() {
      var before = deepClone(E);
      var result = original.apply(this, arguments);

      Promise.resolve(result).then(function () {
        resolver(before, arguments);
      }.bind(this)).catch(function (error) {
        console.warn('[MUSTAPAN API] ' + name + ' error:', error.message);
      });

      return result;
    };
  }

  function wrapStartSession() {
    if (typeof window.startSes !== 'function') return;
    var original = window.startSes;
    window.startSes = function wrappedStartSes(user) {
      var result = original.apply(this, arguments);
      bindQueueToCurrentUser();
      setTimeout(function () {
        loadRemoteState();
        startAutoSync();
      }, 0);
      return result;
    };
  }

  function wrapLogout() {
    if (typeof window.doLogout !== 'function') return;
    var original = window.doLogout;
    window.doLogout = function wrappedLogout() {
      bindQueueToCurrentUser();
      var critical = offlineQueue.filter(function (item) {
        return item.action === 'sale_create' || item.action === 'fiado_save' || item.action === 'fiado_stock' || item.action === 'fiado_restore';
      });
      if (critical.length > 0) {
        safeNotif('⚠️ No puedes salir: hay ' + critical.length + ' venta(s) o fiado(s) pendientes de sincronizar');
        flushOfflineQueue();
        return false;
      }
      stopAutoSync();
      ACTIVE_SESSION_ID = null;
      LAST_SYNC_AT = null;
      var result = original.apply(this, arguments);
      QUEUE_OWNER_ID = null;
      offlineQueue = [];
      return result;
    };
  }

  function wrapActions() {
    wrapAsyncMutation('savePed', async function (before) {
      if (E.peds.length <= before.peds.length) return;
      var order = E.peds[E.peds.length - 1];
      try {
        await pushOrder(order);
      } catch (error) {
        enqueueOffline('order_create', order);
        safeNotif('📦 Pedido guardado offline');
      }
    });

    wrapAsyncMutation('saveGasto', async function (before) {
      if (E.gastos.length <= before.gastos.length) return;
      var expense = E.gastos[E.gastos.length - 1];
      try {
        await pushExpense(expense);
      } catch (error) {
        enqueueOffline('expense_create', expense);
        safeNotif('💸 Gasto guardado offline');
      }
    });

    wrapAsyncMutation('saveProd', async function () {
      var target = E.editPId
        ? E.prods.find(function (item) { return String(item.id) === String(E.editPId); })
        : E.prods[E.prods.length - 1];
      if (!target) return;
      try {
        await pushProduct(target);
      } catch (error) {
        enqueueOffline('product_save', target);
        safeNotif('🍞 Producto guardado offline');
      }
    });

    wrapAsyncMutation('saveCfgN', async function () {
      markSettingsDirty();
      try { await pushSettings(); } catch (error) { enqueueOffline('settings_save', {}); safeNotif('⚙️ Configuración guardada offline'); }
    });
    wrapAsyncMutation('saveCfgT', async function () {
      markSettingsDirty();
      try { await pushSettings(); } catch (error) { enqueueOffline('settings_save', {}); safeNotif('⚙️ Configuración guardada offline'); }
    });
    wrapAsyncMutation('saveCfgP', async function () {
      markSettingsDirty();
      try { await pushSettings(); } catch (error) { enqueueOffline('settings_save', {}); safeNotif('⚙️ Configuración guardada offline'); }
    });

    wrapAsyncMutation('cambTema', async function () {
      markSettingsDirty();
      try { await pushSettings(); } catch (error) { enqueueOffline('settings_save', {}); safeNotif('Tema guardado offline'); }
    });
    wrapAsyncMutation('abrNuevaCat', async function () {
      markSettingsDirty();
      try { await pushCategories(E.cfg.cats); } catch (error) { enqueueOffline('categories_save', E.cfg.cats); safeNotif('Categorias guardadas offline'); }
    });
    wrapAsyncMutation('editCat', async function () {
      markSettingsDirty();
      try { await pushCategories(E.cfg.cats); } catch (error) { enqueueOffline('categories_save', E.cfg.cats); safeNotif('Categorias guardadas offline'); }
    });
    wrapAsyncMutation('delCat', async function (before) {
      markSettingsDirty();
      try {
        var currentIds = (E.cfg.cats || []).map(function (cat) { return cat.id; });
        var deleted = ((before.cfg && before.cfg.cats) || []).filter(function (cat) {
          return currentIds.indexOf(cat.id) === -1;
        });
        for (var i = 0; i < deleted.length; i += 1) await pushDeletedCategory(deleted[i]);
        await pushCategories(E.cfg.cats);
      } catch (error) {
        enqueueOffline('categories_save', E.cfg.cats);
        safeNotif('Categorias guardadas offline');
      }
    });

    wrapAsyncMutation('procV', async function (before) {
      if (E.ventas.length <= before.ventas.length) return;
      var sale = E.ventas[E.ventas.length - 1];
      try {
        await pushSale(sale);
        setTimeout(function () { forceFullSync(false); }, 600);
      } catch (error) {
        enqueueOffline('sale_create', sale);
        safeNotif('🧾 Venta guardada offline: ' + (error.message || 'sin detalle'));
      }
    });

    if (typeof window.avPed === 'function') {
      var originalAdvance = window.avPed;
      window.avPed = function wrappedAdvanceOrder(id) {
        var result = originalAdvance.apply(this, arguments);
        var order = E.peds.find(function (item) { return String(item.id) === String(id); });
        if (order && String(order.id).indexOf('-') >= 0) {
          pushOrderStatus(order).catch(function () {
            enqueueOffline('order_status', order);
            safeNotif('📦 Estado guardado offline');
          });
        }
        return result;
      };
    }

    if (typeof window.canPed === 'function') {
      var originalCancel = window.canPed;
      window.canPed = function wrappedCancelOrder(id) {
        var result = originalCancel.apply(this, arguments);
        var order = E.peds.find(function (item) { return String(item.id) === String(id); });
        if (order && String(order.id).indexOf('-') >= 0) {
          pushOrderStatus(order).catch(function () {
            enqueueOffline('order_status', order);
            safeNotif('📦 Estado guardado offline');
          });
        }
        return result;
      };
    }
  }

  function attachSyncHooks() {
    if (HOOKS_READY) return true;
    if (
      typeof window.startSes !== 'function' ||
      typeof window.doLogout !== 'function' ||
      typeof window.procV !== 'function' ||
      typeof window.savePed !== 'function' ||
      typeof window.saveGasto !== 'function' ||
      typeof window.saveCli !== 'function' ||
      typeof window.saveProd !== 'function'
    ) {
      return false;
    }

    wrapStartSession();
    wrapLogout();
    wrapActions();
    HOOKS_READY = true;
    return true;
  }

  function bootSyncHooks() {
    if (attachSyncHooks()) {
      if (HOOK_RETRY_TIMER) {
        clearInterval(HOOK_RETRY_TIMER);
        HOOK_RETRY_TIMER = null;
      }
      if (E && E.ses) {
        startAutoSync();
        forceFullSync(false);
      }
      return;
    }

    if (HOOK_RETRY_TIMER) return;
    HOOK_RETRY_TIMER = setInterval(function () {
      if (attachSyncHooks()) {
        clearInterval(HOOK_RETRY_TIMER);
        HOOK_RETRY_TIMER = null;
        if (E && E.ses) {
          startAutoSync();
          forceFullSync(false);
        }
      }
    }, 400);
  }

  window.MP_OFFLINE_QUEUE_STATUS = function () {
    bindQueueToCurrentUser();
    return { owner_user_id: QUEUE_OWNER_ID, pending: offlineQueue.length, items: deepClone(offlineQueue) };
  };

  window.MP_RESET_USER_SYNC_CONTEXT = function () {
    try {
      stopAutoSync();
      QUEUE_OWNER_ID = null;
      offlineQueue = [];
      ACTIVE_SESSION_ID = null;
      LAST_SYNC_AT = null;
      LAST_REMOTE_SIGNATURE = null;
      SECONDARY_SYNC_STATE = null;
      PENDING_SINCE = null;
      bindQueueToCurrentUser();
      updateSyncBadge();
      startAutoSync();
      return refreshOwnCashSession()
        .then(function () { return loadRemoteState(); })
        .catch(function (e) {
          console.warn('[MUSTAPAN API] reset de contexto:', e.message);
          updateSyncBadge();
          return null;
        });
    } catch (e) {
      console.warn('[MUSTAPAN API] reset de contexto:', e.message);
      return Promise.resolve(null);
    }
  };

  window.MUSTAPAN_API = {
    base: API_BASE,
    fetch: apiFetch,
    sync: forceFullSync,
    ensureCashSession: ensureCashSession,
    refreshCashSession: refreshOwnCashSession,
    enforceMidnightBoundary: enforceMidnightBoundary,
    refreshSyncBadge: updateSyncBadge,
    reportCashSyncStatus: reportCashSyncStatus,
    getCashSessionId: getCashSessionId,
    closeCashSession: closeCashSessionPhase1,
    loadPhase1Daily: loadPhase1Daily,
    pushProduct: function (p) {
      return pushProduct(p).catch(function (e) {
        enqueueOffline('product_save', p);
      });
    },
    pushSale: function (v) {
      return pushSale(v).catch(function (e) {
        enqueueOffline('sale_create', v);
      });
    },
    pushClient: function (c) {
      return pushClient(c).catch(function (e) { enqueueOffline('client_save', c); });
    },
    loadLooseInventory: function () {
      return loadLooseInventorySnapshot();
    },
    loadProductionReconciliation: function () {
      return loadProductionReconciliationSnapshot();
    },
    loadProductionFinancial: function () {
      return loadProductionFinancialSnapshot();
    },
    loadStaffBenefits: function () {
      return loadStaffBenefitsSnapshot();
    },
    registerStaffConsumption: function (beneficiaryId, items, note) {
      return registerStaffConsumption(beneficiaryId, items, note);
    },
    saveStaffBeneficiary: function (data) {
      return saveStaffBeneficiary(data);
    },
    setLooseInventory: function (detailProductId, looseUnits, reason) {
      return setLooseInventory(detailProductId, looseUnits, reason);
    },
    createPriceAuthorization: function (data) {
      return createPriceAuthorization(data);
    },
    lookupPriceAuthorization: function (pinHash) {
      return lookupPriceAuthorization(pinHash);
    },
    redeemPriceAuthorization: function (pinHash, quantity) {
      return redeemPriceAuthorization(pinHash, quantity);
    },
    listPriceAuthorizations: function () {
      return listPriceAuthorizations();
    },
    cancelPriceAuthorization: function (id, reason) {
      return cancelPriceAuthorization(id, reason);
    },
    transferFiadoToClient: function (f, targetClientId, reason) {
      return transferFiadoToClient(f, targetClientId, reason);
    },
    archiveClient: function (c, reason) {
      return archiveClient(c, reason);
    },
    pushFiado: function (f) {
      return pushFiado(f).catch(function (e) {
        enqueueOffline('fiado_save', f);
        safeNotif('🤝 Fiado pendiente de sincronización');
        return null;
      });
    },
    superadminSaveFiado: function (f, reason, action) {
      return superadminSaveFiado(f, reason, action);
    },
    superadminDeleteFiado: function (f, reason, restoreStock, suppliedStatus) {
      return superadminDeleteFiado(f, reason, !!restoreStock, suppliedStatus || null);
    },
    setFavoriteOrder: function (ids) {
      return setFavoriteOrder(ids);
    },
    getFiadoInventoryStatus: function (f) {
      return getFiadoInventoryStatus(f);
    },
    superadminReverseFiadoPayment: function (f, payment, amount, reason) {
      return superadminReverseFiadoPayment(f, payment, amount, reason);
    },
    pushFiadoStock: function (f) {
      return pushFiadoStock(f).catch(function (e) {
        var exists = offlineQueue.some(function (q) { return q.action === 'fiado_stock' && q.payload && String(q.payload.id) === String(f && f.id); });
        if (!exists) enqueueOffline('fiado_stock', f);
      });
    },
    migrateClients: migrateLocalClientsToApi,
    pushExpense: function (g) {
      return pushExpense(g).catch(function (e) { enqueueOffline('expense_create', g); });
    },
    pushOrder: function (o) {
      return pushOrder(o).catch(function (e) { enqueueOffline('order_create', o); });
    },
    pushSettings: function () {
      try { return pushSettings().catch(function () {}); } catch (e) { return Promise.resolve(); }
    },
    unifiedSync: loadRemoteState,
    resetUnifiedSync: function () { resetUnifiedMeta(); return loadRemoteState(true); },
    unifiedState: function () { return window.MP_UNIFIED_SYNC_STATE || null; },
    syncAdminStatus: async function () {
      if (!window.SB || !window.SB.rpc) return null;
      var r = await window.SB.rpc('app_sync_admin_status_v1');
      if (r && r.error) throw new Error(r.error.message || 'No se pudo consultar el estado');
      return r ? r.data : null;
    }
  };

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && E.ses) forceFullSync(false);
  });

  window.addEventListener('focus', function () {
    if (E.ses) forceFullSync(false);
  });

  window.addEventListener('online', function () {
    if (E.ses) forceFullSync(true);
  });

  window.addEventListener('offline', function () {
    updateSyncBadge();
    safeNotif('⚠️ Sin internet. Se guardará localmente.');
  });

  ensureSyncBadge();
  updateSyncBadge();
  bootSyncHooks();
  window.addEventListener('load', bootSyncHooks);
})();
