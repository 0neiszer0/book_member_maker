import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../push-worker.js', import.meta.url), 'utf8');
const ORIGIN = 'https://knu-read.xyz';

function basicResponse({ status = 200, headers = new Headers(), body = 'ok' } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    type: 'basic',
    headers,
    clone() { return this; },
    text: async () => body,
  };
}

function makeHarness({ fetchImpl = async () => basicResponse() } = {}) {
  const listeners = {};
  const cacheStore = new Map(); // name -> Map(fullUrl -> response)
  const log = [];

  const clients = { matchAll: async () => [], openWindow: async () => {} };

  const self = {
    location: { origin: ORIGIN },
    skipWaiting: async () => { log.push('skipWaiting'); },
    clients: { claim: async () => { log.push('claim'); } },
    registration: { showNotification: async () => { log.push('showNotification'); } },
    addEventListener(type, fn) { listeners[type] = fn; },
  };

  function cacheObj(name) {
    if (!cacheStore.has(name)) cacheStore.set(name, new Map());
    const store = cacheStore.get(name);
    return {
      async addAll(urls) {
        for (const u of urls) {
          const res = await fetchImpl(ORIGIN + u);
          store.set(ORIGIN + u, res.clone());
        }
      },
      async match(req) {
        const key = typeof req === 'string' ? (ORIGIN + req) : req.url;
        return store.get(key)?.clone() || undefined;
      },
      async put(req, res) { log.push('put:' + req.url); store.set(req.url, res.clone()); },
    };
  }

  const caches = {
    open: async (name) => cacheObj(name),
    keys: async () => [...cacheStore.keys()],
    delete: async (name) => { log.push('delete:' + name); return cacheStore.delete(name); },
    match: async (req) => {
      const key = typeof req === 'string' ? (ORIGIN + req) : req.url;
      for (const store of cacheStore.values()) {
        if (store.has(key)) return store.get(key).clone();
      }
      return undefined;
    },
  };

  const context = vm.createContext({
    self, caches, clients, URL, Response, Request, Headers, console, Promise, fetch: fetchImpl,
  });
  vm.runInContext(source, context);

  // Run a lifecycle event and await anything it passed to waitUntil.
  async function runLifecycle(type, event) {
    const waits = [];
    event.waitUntil = (p) => { waits.push(p); };
    listeners[type](event);
    await Promise.all(waits);
  }

  // Run a fetch event; returns { responded, response } after awaiting respondWith.
  async function runFetch(event) {
    let responded = false;
    let response = null;
    event.respondWith = (p) => { responded = true; response = p; };
    listeners['fetch'](event);
    if (responded) response = await response;
    return { responded, response };
  }

  return { self, listeners, caches, cacheStore, clients, log, runLifecycle, runFetch };
}

test('push and notificationclick listeners are preserved', async () => {
  const h = makeHarness();
  let shown = null;
  h.self.registration.showNotification = async (title, opts) => { shown = { title, opts }; };
  await h.runLifecycle('push', {
    data: { json: () => ({ id: 'abc', url: '/notifications?x=1' }) },
  });
  assert.equal(shown.title, '책반우');
  assert.equal(shown.opts.tag, 'abc');
  assert.equal(shown.opts.data.url, '/notifications?x=1');

  const windows = [{ url: ORIGIN + '/', navigate: async () => {}, focus: async () => {} }];
  h.clients.matchAll = async () => windows;
  let navigated = null;
  windows[0].navigate = async (u) => { navigated = u; };
  await h.runLifecycle('notificationclick', {
    notification: { close: () => {}, data: { url: '/seminars' } },
  });
  assert.equal(navigated, ORIGIN + '/seminars');
});

test('install caches /offline and calls skipWaiting', async () => {
  const h = makeHarness({ fetchImpl: async () => basicResponse({ body: 'offline page' }) });
  await h.runLifecycle('install', {});
  const store = h.cacheStore.get('knu-read-static-v1');
  assert.ok(store);
  assert.ok(store.has(ORIGIN + '/offline'));
  assert.ok(h.log.includes('skipWaiting'));
});

test('activate prunes stale knu-read caches and claims clients', async () => {
  const h = makeHarness();
  h.cacheStore.set('knu-read-static-v1', new Map());
  h.cacheStore.set('knu-read-old', new Map());
  h.cacheStore.set('unrelated', new Map());
  await h.runLifecycle('activate', {});
  assert.ok(h.log.includes('delete:knu-read-old'));
  assert.ok(!h.log.includes('delete:knu-read-static-v1'));
  assert.ok(!h.log.includes('delete:unrelated'));
  assert.ok(h.log.includes('claim'));
});

test('fetch caches immutable assets only when 200/basic/no Set-Cookie', async () => {
  const base = '/static/_v/' + 'a'.repeat(64) + '/lms.css';

  let h = makeHarness({ fetchImpl: async () => basicResponse({ status: 200 }) });
  await h.runFetch({ request: { method: 'GET', url: ORIGIN + base, mode: 'cors' } });
  assert.ok(h.log.includes('put:' + ORIGIN + base));

  h = makeHarness({ fetchImpl: async () => basicResponse({ status: 200, headers: new Headers({ 'Set-Cookie': 's=1' }) }) });
  await h.runFetch({ request: { method: 'GET', url: ORIGIN + base, mode: 'cors' } });
  assert.ok(!h.log.some((x) => x.startsWith('put:')));

  h = makeHarness({ fetchImpl: async () => basicResponse({ status: 404 }) });
  await h.runFetch({ request: { method: 'GET', url: ORIGIN + base, mode: 'cors' } });
  assert.ok(!h.log.some((x) => x.startsWith('put:')));
});

test('fetch navigation is network-only and falls back to /offline only on rejection', async () => {
  let h = makeHarness({ fetchImpl: async () => basicResponse({ body: 'html' }) });
  let { response } = await h.runFetch({ request: { method: 'GET', url: ORIGIN + '/', mode: 'navigate' } });
  assert.equal(response.status, 200);

  h = makeHarness({ fetchImpl: async () => { throw new Error('offline'); } });
  const store = new Map();
  store.set(ORIGIN + '/offline', basicResponse({ body: 'offline page' }));
  h.cacheStore.set('knu-read-static-v1', store);
  ({ response } = await h.runFetch({ request: { method: 'GET', url: ORIGIN + '/', mode: 'navigate' } }));
  assert.equal(await response.text(), 'offline page');

  h = makeHarness({ fetchImpl: async () => { throw new Error('offline'); } });
  ({ response } = await h.runFetch({ request: { method: 'GET', url: ORIGIN + '/', mode: 'navigate' } }));
  assert.equal(response.status, 503);
});

test('fetch passes through api, wiki, unversioned static, POSTs and cross-origin', async () => {
  const h = makeHarness({ fetchImpl: async () => basicResponse() });
  const cases = [
    { method: 'GET', url: ORIGIN + '/api/notifications', mode: 'cors' },
    { method: 'GET', url: ORIGIN + '/wiki/Page', mode: 'cors' },
    { method: 'GET', url: ORIGIN + '/static/lms.css', mode: 'cors' },
    { method: 'POST', url: ORIGIN + '/static/_v/' + 'a'.repeat(64) + '/lms.css', mode: 'cors' },
    { method: 'GET', url: 'https://other.example/x', mode: 'cors' },
  ];
  for (const request of cases) {
    const { responded } = await h.runFetch({ request });
    assert.equal(responded, false, request.url);
  }
});
