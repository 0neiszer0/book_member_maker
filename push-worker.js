'use strict';
// Push notifications + offline fallback + immutable static cache. Never caches member HTML or APIs.
self.addEventListener('push', event => {
  let data = {}; try { data = event.data.json(); } catch (_) {}
  const url = new URL(typeof data.url === 'string' ? data.url : '/notifications', self.location.origin);
  const safe = url.origin === self.location.origin ? url.pathname + url.search + url.hash : '/notifications';
  event.waitUntil(self.registration.showNotification('책반우', {
    body: '새 알림이 있습니다. 눌러서 확인해주세요.', tag: String(data.id || 'bookmembers'),
    data: {url:safe}
  }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const url = new URL(event.notification.data?.url || '/notifications', self.location.origin);
    if (url.origin !== self.location.origin) return;
    const windows = await clients.matchAll({type:'window',includeUncontrolled:true});
    const target=windows.find(w=>new URL(w.url).origin===self.location.origin);
    if(target){await target.navigate(url.href);await target.focus();}else await clients.openWindow(url.href);
  })());
});

// Offline shell + immutable asset cache. Single service worker at /push-worker.js (scope '/').
const CACHE_NAME = 'knu-read-static-v1';
const OFFLINE_URL = '/offline';
const IMMUTABLE_STATIC_RE = /^\/static\/_v\/[0-9a-f]{64}\//;

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const c = await caches.open(CACHE_NAME);
    await c.addAll([OFFLINE_URL]);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k.startsWith('knu-read-') && k !== CACHE_NAME).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  // 1. Immutable versioned assets: cache-first.
  if (IMMUTABLE_STATIC_RE.test(url.pathname) && !url.search) {
    event.respondWith((async () => {
      const cached = await caches.match(event.request);
      if (cached) return cached;
      const net = await fetch(event.request);
      if (net && net.ok && net.type === 'basic' && !net.headers.has('Set-Cookie')) {
        try {
          const cache = await caches.open(CACHE_NAME);
          await cache.put(event.request, net.clone());
        } catch (_) {
          // A storage failure must not discard the network response.
        }
      }
      return net;
    })());
    return;
  }
  // 2. Top-level navigations: network-only, fall back to the offline shell. Never store HTML.
  if (event.request.mode === 'navigate') {
    event.respondWith(fetch(event.request).catch(async () => {
      return (await caches.match(OFFLINE_URL)) || new Response('Offline', {status: 503, headers: {'Content-Type': 'text/plain; charset=utf-8'}});
    }));
    return;
  }
  // 3. Everything else (API, wiki, unversioned static, non-GET): pass through untouched.
});
