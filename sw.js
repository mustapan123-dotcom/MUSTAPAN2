/* MUSTAPAN V13 — Service Worker offline */
'use strict';

const BUILD = '20260819-consumo-personal-colores-pago-v52';
const SHELL_CACHE = 'mustapan-shell-' + BUILD;
const RUNTIME_CACHE = 'mustapan-runtime-' + BUILD;

const APP_SHELL = [
  './',
  './index.html',
  './auth.js',
  './supabase.js',
  './mustapan_api_sync.js',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './offline.html'
];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    for (const url of APP_SHELL) {
      try {
        const response = await fetch(new Request(url, { cache: 'reload' }));
        if (response && response.ok) {
          await cache.put(url, response.clone());
        }
      } catch (error) {
        // Un recurso secundario no debe impedir la instalación completa.
      }
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter(key => key.startsWith('mustapan-') && ![SHELL_CACHE, RUNTIME_CACHE].includes(key))
        .map(key => caches.delete(key))
    );
    await self.clients.claim();
  })());
});

self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

function timeout(ms) {
  return new Promise((_, reject) => {
    setTimeout(() => reject(new Error('network timeout')), ms);
  });
}

async function navigationResponse(request) {
  const shell = await caches.open(SHELL_CACHE);
  try {
    const network = await Promise.race([
      fetch(request),
      timeout(6500)
    ]);
    if (network && network.ok) {
      await shell.put('./index.html', network.clone());
      return network;
    }
    throw new Error('invalid navigation response');
  } catch (error) {
    return (
      await shell.match('./index.html', { ignoreSearch: true }) ||
      await shell.match('./', { ignoreSearch: true }) ||
      await shell.match('./offline.html', { ignoreSearch: true }) ||
      new Response('MUSTAPAN no está disponible sin conexión.', {
        status: 503,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
      })
    );
  }
}

async function networkFirst(request, timeoutMs = 6500) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const response = await Promise.race([fetch(request), timeout(timeoutMs)]);
    if (response && (response.ok || response.type === 'opaque')) {
      await cache.put(request, response.clone());
      return response;
    }
    throw new Error('invalid network response');
  } catch (error) {
    const cached = await caches.match(request, { ignoreSearch: false })
      || await caches.match(new URL(request.url).pathname.replace(self.registration.scope, './'), { ignoreSearch: true });
    if (cached) return cached;
    throw error;
  }
}

async function cacheFirst(request) {
  const cached = await caches.match(request, { ignoreSearch: true });
  if (cached) return cached;
  const response = await fetch(request);
  if (response && (response.ok || response.type === 'opaque')) {
    const cache = await caches.open(RUNTIME_CACHE);
    await cache.put(request, response.clone());
  }
  return response;
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  const isPrivateApi =
    url.hostname.endsWith('.supabase.co') ||
    url.hostname.endsWith('.workers.dev');

  if (isPrivateApi) return;

  if (request.mode === 'navigate') {
    event.respondWith(navigationResponse(request));
    return;
  }

  const isLocal = url.origin === self.location.origin;
  const isCode =
    request.destination === 'script' ||
    request.destination === 'document' ||
    request.destination === 'manifest' ||
    /\.js(?:\?|$)|\.html(?:\?|$)|manifest\.json(?:\?|$)/i.test(url.pathname + url.search);

  const isStatic =
    request.destination === 'image' ||
    request.destination === 'font' ||
    url.hostname === 'fonts.googleapis.com' ||
    url.hostname === 'fonts.gstatic.com';

  if (isLocal && isCode) {
    event.respondWith(
      networkFirst(request, 7000).catch(() => new Response('', { status: 503 }))
    );
    return;
  }

  if (isLocal || isStatic || url.hostname === 'cdn.jsdelivr.net') {
    event.respondWith(
      cacheFirst(request).catch(async () => {
        if (request.destination === 'image') {
          return caches.match('./icon-192.png', { ignoreSearch: true });
        }
        return new Response('', { status: 503 });
      })
    );
  }
});
