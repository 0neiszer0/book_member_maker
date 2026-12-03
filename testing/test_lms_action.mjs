import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const SOURCE = fs.readFileSync(new URL('../static/lms_action.js', import.meta.url), 'utf8');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------ */
/* Minimal DOM for lms_action.js unit tests (no jsdom dependency).     */
/* ------------------------------------------------------------------ */

let ALL_ELEMENTS = [];

function matchesSelector(el, selector) {
  selector = selector.trim();
  if (selector.includes(',')) return selector.split(',').some((s) => matchesSelector(el, s.trim()));
  let i = 0;
  const tagMatch = /^[a-zA-Z][\w-]*/.exec(selector);
  if (tagMatch && selector[0] !== '#' && selector[0] !== '.' && selector[0] !== '[') {
    if (el.tagName !== tagMatch[0].toUpperCase()) return false;
    i = tagMatch[0].length;
  }
  const rest = selector.slice(i);
  const tokens = rest.match(/(?:#[\w-]+|\.[\w-]+|\[[^\]]+\])/g) || [];
  for (const token of tokens) {
    if (token[0] === '#') {
      if (el.id !== token.slice(1)) return false;
    } else if (token[0] === '.') {
      if (!el.className.split(/\s+/).includes(token.slice(1))) return false;
    } else {
      const inner = token.slice(1, -1);
      const eq = inner.indexOf('=');
      if (eq === -1) {
        if (!el.attributes.has(inner)) return false;
      } else {
        const name = inner.slice(0, eq).trim();
        const value = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
        const actual = name === 'class' ? el.className
          : name === 'id' ? el.id
          : (el.attributes.has(name) ? el.attributes.get(name) : null);
        if (actual !== value) return false;
      }
    }
  }
  return true;
}

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName.toUpperCase();
    this.id = '';
    this.className = '';
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.handlers = new Map();
    this.style = {};
    this.hidden = false;
    this.disabled = false;
    this.readOnly = false;
    this.type = '';
    this.value = '';
    this.placeholder = '';
    this.content = '';
    this._text = '';
    this._listeners = { submit: [], click: [], cancel: [], pagehide: [] };
    ALL_ELEMENTS.push(this);
  }
  set textContent(value) {
    this._text = String(value);
    this.children = [];
  }
  get textContent() {
    if (this.children.length) return this.children.map((c) => c.textContent).join('');
    return this._text;
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === 'class') this.className = String(value);
    if (name === 'id') this.id = String(value);
    if (name === 'content') this.content = String(value);
  }
  getAttribute(name) {
    if (name === 'class') return this.className || null;
    if (name === 'id') return this.id || null;
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === 'class') this.className = '';
  }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  append(...children) { children.forEach((c) => this.appendChild(c)); return this; }
  removeChild(child) {
    this.children = this.children.filter((c) => c !== child);
    child.parentNode = null;
    return child;
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  replaceWith(newNode) {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    this.parentNode.children[idx] = newNode;
    newNode.parentNode = this.parentNode;
    this.parentNode = null;
  }
  addEventListener(type, fn) {
    if (!this.handlers.has(type)) this.handlers.set(type, []);
    this.handlers.get(type).push(fn);
  }
  querySelector(selector) {
    const stack = [this];
    while (stack.length) {
      const node = stack.pop();
      if (node !== this && matchesSelector(node, selector)) return node;
      for (const child of node.children) stack.push(child);
    }
    return null;
  }
  querySelectorAll(selector) {
    const result = [];
    const stack = [this];
    while (stack.length) {
      const node = stack.pop();
      if (node !== this && matchesSelector(node, selector)) result.push(node);
      for (const child of node.children) stack.push(child);
    }
    return result;
  }
  closest(selector) {
    let node = this;
    while (node) {
      if (matchesSelector(node, selector)) return node;
      node = node.parentNode;
    }
    return null;
  }
  focus() { this.focused = true; }
  select() { this.selected = true; }
  showModal() { this.open = true; }
  getBoundingClientRect() {
    return this._rect || { left: 0, right: 400, top: 0, bottom: 300 };
  }
}

function fire(el, type, event = {}) {
  const target = event.target || el;
  event = { ...event, target, preventDefault() { event.defaultPrevented = true; }, stopImmediatePropagation() {} };
  for (const fn of (el.handlers.get(type) || [])) fn(event);
  return event;
}

/* ------------------------------------------------------------------ */

function makeEnv(overrides = {}) {
  ALL_ELEMENTS = [];
  const body = new FakeElement('body');
  const head = new FakeElement('head');
  const html = new FakeElement('html');
  html.appendChild(head);
  html.appendChild(body);

  const meta = overrides.csrf !== undefined
    ? (() => { const m = new FakeElement('meta'); m.setAttribute('name', 'lms-csrf'); m.setAttribute('content', overrides.csrf); return m; })()
    : null;
  if (meta) head.appendChild(meta);

  const calls = { fetch: [], clipboard: [] };
  const style = { getPropertyValue: () => '', position: overrides.fallback === true ? 'static' : 'fixed' };
  const document = {
    createElement: (tag) => new FakeElement(tag),
    getElementById: (id) => html.querySelector('#' + id),
    querySelector: (sel) => html.querySelector(sel),
    querySelectorAll: (sel) => {
      const out = [];
      const stack = [html];
      while (stack.length) {
        const node = stack.pop();
        if (node !== html && matchesSelector(node, sel)) out.push(node);
        for (const child of node.children) stack.push(child);
      }
      return out;
    },
    body, head, documentElement: html,
    activeElement: overrides.activeElement || null,
    execCommand: () => overrides.execCommandResult !== false,
    addEventListener: () => {},
    _elements: ALL_ELEMENTS,
  };

  const window = {
    scrollX: 3, scrollY: 7,
    scrollTo: (x, y) => { window.scrollX = x; window.scrollY = y; },
    getComputedStyle: () => style,
    addEventListener: (type, fn) => {},
    removeEventListener: (type, fn) => {},
    console: { error: () => {}, log: () => {} },
    _listeners: {},
  };
  window.addEventListener = (type, fn) => { (window._listeners[type] ||= []).push(fn); };
  window.removeEventListener = (type, fn) => {
    window._listeners[type] = (window._listeners[type] || []).filter((f) => f !== fn);
  };

  const navigator = {
    clipboard: {
      writeText: (text) => { calls.clipboard.push(text); return Promise.resolve(); },
    },
  };

  const DOMParser = class {
    parseFromString(htmlText, type) {
      const incoming = overrides.incoming || (() => {
        const fresh = new FakeElement('div');
        fresh.className = 'incoming';
        fresh.textContent = 'fresh';
        return [fresh];
      })();
      return { querySelectorAll: (sel) => incoming };
    }
  };

  const fetch = overrides.fetch || (async (url, init) => {
    calls.fetch.push({ url, init });
    return { ok: true, status: 200, json: async () => ({}), text: async () => '<div></div>' };
  });

  const context = {
    document, window, navigator, DOMParser, fetch,
    location: { href: 'https://example.test/current' },
    console: { error: () => {}, log: () => {} },
    setTimeout, clearTimeout,
    Promise, WeakSet, Map, Set,
    FormData, URLSearchParams, Blob, ArrayBuffer,
    JSON, Number, String, Object, Array,
    HTMLFormElement: { prototype: { submit() {}, requestSubmit() {} } },
  };
  vm.runInNewContext(SOURCE, context);

  return { window, document, calls, body, head, ALL_ELEMENTS, fire, meta };
}

function toasts(document) {
  return document.querySelectorAll('.lms-toast');
}

function dialogButtons(document) {
  const dialog = document.querySelectorAll('.lms-action-dialog').pop();
  const actions = dialog ? dialog.querySelector('.lms-action-dialog-actions') : null;
  return actions ? actions.children : [];
}

/* ------------------------------------------------------------------ */

test('lmsToast renders a single shared stack, undo and dismiss work', async () => {
  const env = makeEnv();
  const { window, document, fire } = env;

  let undone = false;
  window.lmsToast('저장했습니다.', { type: 'success', duration: 0, undoLabel: '실행 취소', onUndo: () => { undone = true; } });

  const stacks = document.querySelectorAll('.lms-toast-stack');
  assert.equal(stacks.length, 1, 'single shared stack');
  assert.equal(stacks[0].getAttribute('aria-live'), 'polite');
  assert.equal(stacks[0].getAttribute('role'), 'status');

  const toast = toasts(document)[0];
  assert.match(toast.className, /is-success/);
  assert.match(toast.textContent, /저장했습니다/);

  const undo = toast.querySelector('.lms-toast-undo');
  assert.ok(undo, 'undo button present');
  fire(undo, 'click');
  assert.equal(undone, true, 'onUndo called');
  assert.equal(toasts(document).length, 0, 'toast dismissed after undo');
  assert.equal(document.querySelectorAll('.lms-toast-stack').length, 0, 'empty stack removed');

  // dismiss via close button
  window.lmsToast('두 번째', { duration: 0 });
  const close = toasts(document)[0].querySelector('.lms-toast-close');
  fire(close, 'click');
  assert.equal(toasts(document).length, 0);
});

test('lmsConfirm resolves true on confirm and false on cancel/escape', async () => {
  const env = makeEnv();
  const { window, document, fire } = env;

  const p1 = window.lmsConfirm('삭제할까요?', { danger: true });
  const buttons1 = dialogButtons(document);
  assert.equal(buttons1.length, 2);
  assert.match(buttons1[1].className, /lms-action-btn-primary/);
  fire(buttons1[1], 'click');
  assert.equal(await p1, true);

  const p2 = window.lmsConfirm('삭제할까요?');
  const buttons2 = dialogButtons(document);
  fire(buttons2[0], 'click');
  assert.equal(await p2, false);

  const p3 = window.lmsConfirm('삭제할까요?');
  const dialog3 = document.querySelectorAll('.lms-action-dialog').pop();
  fire(dialog3, 'cancel');
  assert.equal(await p3, false, 'escape/cancel resolves false');
});

test('lmsPrompt submits a value, cancels to null, and readOnlyCopy copies', async () => {
  const env = makeEnv();
  const { window, document, fire } = env;

  const p1 = window.lmsPrompt('제목을 입력하세요', '기본값', { title: '입력' });
  const input1 = document.querySelector('.lms-action-input');
  assert.equal(input1.value, '기본값');
  input1.value = '수정값';
  const form1 = document.querySelector('.lms-action-form');
  fire(form1, 'submit', { target: form1 });
  assert.equal(await p1, '수정값');

  const p2 = window.lmsPrompt('입력하세요');
  const dialog2 = document.querySelectorAll('.lms-action-dialog').pop();
  fire(dialog2, 'cancel');
  assert.equal(await p2, null);

  // readOnlyCopy
  const p3 = window.lmsPrompt('학교 메일 주소', 'id@knu.ac.kr', { readOnlyCopy: true, title: '복사' });
  const input3 = document.querySelector('.lms-action-input');
  assert.equal(input3.readOnly, true);
  assert.equal(input3.selected, true, 'text auto-selected');
  const copy = document.querySelector('.lms-readonly-copy-row').querySelector('.lms-action-btn');
  assert.ok(copy);
  fire(copy, 'click');
  await sleep(0);
  assert.deepEqual(env.calls.clipboard, ['id@knu.ac.kr'], 'clipboard.writeText called');
  const cancelDialog = document.querySelectorAll('.lms-action-dialog').pop();
  fire(cancelDialog, 'cancel');
  assert.equal(await p3, null);
});

test('lmsMutate guards double-click, injects CSRF, and rolls back on 500', async () => {
  const responses = [];
  const env = makeEnv({
    csrf: 'csrf-token-123',
    fetch: async (url, init) => {
      responses.push({ url, init });
      return { ok: false, status: 500, json: async () => ({ status: 'error', message: '서버 오류' }) };
    },
  });
  const { window, fire } = env;

  const trigger = new FakeElement('button');
  let optimisticRan = false;
  let rolledBack = false;
  let succeeded = false;

  const result = await window.lmsMutate(trigger, '/api/x', {
    method: 'POST',
    body: { a: 1 },
    onOptimistic: () => { optimisticRan = true; },
    onRollback: () => { rolledBack = true; },
    onSuccess: () => { succeeded = true; },
  });

  assert.equal(optimisticRan, true, 'optimistic callback ran');
  assert.equal(rolledBack, true, 'rollback called on 500');
  assert.equal(succeeded, false);
  assert.equal(result.ok, false);
  assert.equal(result.status, 500);
  assert.equal(trigger.disabled, false, 'button re-enabled after finally');
  assert.equal(trigger.getAttribute('aria-busy'), null);
  assert.equal(responses[0].init.headers['X-App-CSRF'], 'csrf-token-123', 'CSRF injected');
  assert.equal(responses[0].init.headers['Content-Type'], 'application/json');
  assert.equal(responses[0].init.credentials, 'same-origin');

  // double-click guard: trigger already disabled
  trigger.disabled = true;
  const aborted = await window.lmsMutate(trigger, '/api/x');
  assert.deepEqual({ ok: aborted.ok, aborted: aborted.aborted }, { ok: false, aborted: true });
  trigger.disabled = false;

  // success path
  const env2 = makeEnv({
    csrf: 't',
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ status: 'success' }) }),
  });
  let onSuccessCalled = false;
  const r2 = await env2.window.lmsMutate(new FakeElement('button'), '/api/y', { onSuccess: () => { onSuccessCalled = true; } });
  assert.equal(r2.ok, true);
  assert.equal(onSuccessCalled, true);
});

test('lmsRefreshSection swaps DOM in place without reload', async () => {
  const fresh = new FakeElement('section');
  fresh.className = 'panel';
  fresh.textContent = '새 내용';

  const requests = [];
  const env = makeEnv({
    fetch: async (url, init) => {
      requests.push({ url, init });
      return { ok: true, status: 200, text: async () => '<html><body><section class="panel">새 내용</section></body></html>' };
    },
    incoming: [fresh],
  });

  const stale = new FakeElement('section');
  stale.className = 'panel';
  stale.textContent = '옛 내용';
  env.body.appendChild(stale);

  const result = await env.window.lmsRefreshSection('.panel');

  assert.equal(result.ok, true);
  assert.equal(requests[0].init.headers['X-Requested-With'], 'lms-partial');
  assert.equal(requests[0].init.cache, 'no-store');
  assert.equal(requests[0].init.credentials, 'same-origin');
  // stale replaced by fresh: stale detached and fresh adopted into body.
  assert.equal(stale.parentNode, null, 'stale detached');
  assert.equal(fresh.parentNode, env.body, 'fresh adopted into body');
  assert.equal(env.window.scrollX, 3);
  assert.equal(env.window.scrollY, 7);
});

test('lmsUndoableDelete: undo restores, timeout commits with CSRF, 500 rolls back', async () => {
  // Undo path: no fetch should fire.
  const undoCalls = [];
  const undoEnv = makeEnv({
    csrf: 'csrf-1',
    fetch: async (url, init) => { undoCalls.push({ url, init }); return { ok: true, status: 200 }; },
  });
  const row1 = new FakeElement('tr');
  undoEnv.body.appendChild(row1);
  const handle = undoEnv.window.lmsUndoableDelete({ rowEl: row1, url: '/api/del/1', delayMs: 30 });
  assert.equal(row1.hidden, true, 'optimistically hidden');
  assert.equal(row1.getAttribute('aria-hidden'), 'true');
  handle.undo();
  assert.equal(row1.hidden, false, 'restored on undo');
  assert.equal(row1.getAttribute('aria-hidden'), null);
  await sleep(50);
  assert.equal(undoCalls.length, 0, 'undo cancelled the fetch');

  // Commit path: fetch fires with CSRF and row removed on success.
  const commits = [];
  const commitEnv = makeEnv({
    csrf: 'csrf-2',
    fetch: async (url, init) => { commits.push({ url, init }); return { ok: true, status: 200 }; },
  });
  const row2 = new FakeElement('tr');
  commitEnv.body.appendChild(row2);
  commitEnv.window.lmsUndoableDelete({ rowEl: row2, url: '/api/del/2', delayMs: 10, onDone: null });
  await sleep(40);
  assert.equal(commits.length, 1);
  assert.equal(commits[0].init.headers['X-App-CSRF'], 'csrf-2');
  assert.equal(commits[0].init.keepalive, true);
  assert.equal(row2.parentNode, null, 'row removed after successful commit');

  // 500 path: row restored + error toast.
  const errEnv = makeEnv({
    csrf: 'csrf-3',
    fetch: async () => ({ ok: false, status: 500 }),
  });
  const row3 = new FakeElement('tr');
  errEnv.body.appendChild(row3);
  errEnv.window.lmsUndoableDelete({ rowEl: row3, url: '/api/del/3', delayMs: 10 });
  await sleep(40);
  assert.equal(row3.hidden, false, 'row restored on 500');
  assert.ok(errEnv.document.querySelectorAll('.lms-toast.is-error').length >= 1, 'error toast shown');
});

test('fallback style is injected only when tokens are missing', async () => {
  const env = makeEnv({ fallback: true });
  env.window.lmsToast('테스트', { duration: 0 });
  const style = env.head.querySelector('#lms-action-fallback-style');
  assert.ok(style, 'fallback <style> injected when position is not fixed');
  assert.match(style.textContent, /lms-toast-stack/);
});
