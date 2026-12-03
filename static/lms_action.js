/*
 * lms_action.js — shared, dependency-free UI primitives for zero-reload mutations.
 *
 * Wave 25A: every active template/JS file uses these helpers instead of page
 * reloads and the native blocking browser dialogs. CSP/XSS-safe: textContent and DOM
 * creation only — never markup built from untrusted strings.
 *
 * Exposed on `window`:
 *   lmsToast(message, options) -> { dismiss }
 *   lmsConfirm(message, options) -> Promise<boolean>
 *   lmsPrompt(message, defaultValue, options) -> Promise<string|null>
 *   lmsMutate(triggerEl, url, options) -> Promise<{ok, status, data, aborted?}>
 *   lmsRefreshSection(selector, url) -> Promise<{ok, status, doc?}>
 *   lmsUndoableDelete(options) -> {commit, undo}
 *   lmsCopyText(text) -> Promise<boolean>
 *
 * Also installs declarative `[data-lms-confirm]` handling (capture-phase
 * delegation) for <form> and <button>/<a> so inline blocking confirms are gone.
 */
(function () {
  'use strict';
  if (window.__lmsActionLoaded) return;
  window.__lmsActionLoaded = true;

  const doc = document;

  /* Self-contained fallback stylesheet for pages without lms_ui_tokens.css
     (e.g. guest /club-room). Mirrors the primitives in lms_ui_tokens.css but
     hard-codes the palette so it works without the CSS custom properties. */
  const FALLBACK_CSS = [
    '.lms-toast-stack{position:fixed;z-index:2147483000;top:16px;right:16px;left:16px;display:flex;flex-direction:column;align-items:flex-end;gap:8px;max-width:420px;margin-left:auto;pointer-events:none}',
    '.lms-toast{pointer-events:auto;display:flex;align-items:center;gap:10px;min-height:36px;max-width:100%;padding:8px 10px 8px 14px;background:#fff;border:1px solid #d8dcdf;border-radius:6px;box-shadow:0 6px 20px rgba(45,59,69,.18);color:#2d3b45;font-size:14px;line-height:1.45}',
    '.lms-toast.is-info{border:1px solid #c7cdd1;background:#ffffff}',
    '.lms-toast.is-success{border:1px solid #9ad1b3;background:#f3faf6}',
    '.lms-toast.is-error{border:1px solid #e5a6a9;background:#fff5f5}',
    '.lms-toast-msg{flex:1 1 auto;min-width:0;white-space:pre-line;word-break:keep-all}',
    '.lms-toast-undo,.lms-toast-close{flex:none;display:inline-flex;align-items:center;justify-content:center;min-height:32px;padding:2px 10px;border:0;border-radius:4px;background:transparent;color:#d20f17;font:inherit;font-size:13px;font-weight:700;cursor:pointer}',
    '.lms-toast-undo:hover{background:#fff5f5}',
    '.lms-toast-close{min-width:32px;padding:0;color:#626e77;font-size:18px;line-height:1}',
    '.lms-toast-close:hover{background:#f1f4f6;color:#2d3b45}',
    '.lms-action-dialog{width:min(92vw,420px);max-width:calc(100vw - 32px);padding:20px;border:0;border-radius:12px;background:#fff;color:#2d3b45;box-shadow:0 18px 48px rgba(45,59,69,.28)}',
    '.lms-action-dialog::backdrop{background:rgba(45,59,69,.4)}',
    '.lms-action-dialog .lms-action-title{margin:0 0 8px;font-size:17px;font-weight:700;line-height:1.35}',
    '.lms-action-dialog .lms-action-message{margin:0 0 16px;font-size:14px;line-height:1.6;color:#56616a;white-space:pre-wrap;word-break:keep-all}',
    '.lms-action-dialog .lms-action-form{margin:0 0 16px}',
    '.lms-action-input{width:100%;min-height:40px;padding:8px 12px;border:1px solid #c7cdd1;border-radius:6px;background:#fff;color:#2d3b45;font:inherit;font-size:max(16px,1rem)}',
    '.lms-readonly-copy-row{display:flex;gap:8px;align-items:center}',
    '.lms-readonly-copy-row .lms-action-input{flex:1 1 auto;min-width:0}',
    '.lms-action-dialog-actions{display:flex;justify-content:flex-end;gap:8px}',
    '.lms-action-btn{display:inline-flex;align-items:center;justify-content:center;min-height:36px;padding:6px 16px;border:1px solid #c7cdd1;border-radius:6px;background:#fff;color:#2d3b45;font:inherit;font-size:14px;font-weight:600;cursor:pointer}',
    '.lms-action-btn:hover{background:#f5f7f8}',
    '.lms-action-btn-primary{background:#d20f17;border-color:#d20f17;color:#fff;font-weight:700}',
    '.lms-action-btn-primary:hover{background:#a80b12;border-color:#a80b12}',
    '.lms-action-btn-danger{background:#d20f17;border-color:#d20f17;color:#fff}',
    '.lms-action-btn-danger:hover{background:#a80b12;border-color:#a80b12}',
    '@media (max-width:767px),(pointer:coarse){.lms-toast{min-height:44px}.lms-toast-undo,.lms-toast-close{min-height:44px;min-width:44px}.lms-action-btn{min-height:44px}.lms-action-input{min-height:44px}}'
  ].join('\n');

  /* ---------- tiny DOM helpers (textContent only) ---------- */

  function node(tag, className, text) {
    const element = doc.createElement(tag);
    if (className) element.className = className;
    if (text != null) element.textContent = text;
    return element;
  }

  function removeElement(element) {
    if (element && element.parentNode) element.parentNode.removeChild(element);
  }

  function safeFocus(element) {
    if (element && typeof element.focus === 'function') {
      try { element.focus(); } catch (_) { /* element may be detached */ }
    }
  }

  /* ---------- fallback style ---------- */

  function detectFallbackNeeded() {
    try {
      if (!window.getComputedStyle) return true;
      const rootStyle = window.getComputedStyle(doc.documentElement);
      if ((rootStyle.getPropertyValue('--ui-surface') || '').trim()) return false;
      const probe = doc.createElement('div');
      probe.className = 'lms-toast-stack';
      probe.setAttribute('aria-hidden', 'true');
      probe.style.cssText = 'visibility:hidden;';
      doc.body.appendChild(probe);
      const fixed = window.getComputedStyle(probe).position === 'fixed';
      probe.remove();
      return !fixed;
    } catch (_) {
      return true;
    }
  }

  function ensureFallbackStyle() {
    if (doc.getElementById('lms-action-fallback-style')) return;
    if (!detectFallbackNeeded()) return;
    const style = doc.createElement('style');
    style.id = 'lms-action-fallback-style';
    style.textContent = FALLBACK_CSS;
    doc.head.appendChild(style);
  }

  /* ---------- CSRF ---------- */

  function csrfToken() {
    const meta = doc.querySelector('meta[name="lms-csrf"]');
    return (meta && meta.content) || '';
  }

  /* ---------- clipboard ---------- */

  function lmsCopyText(text) {
    const success = () => { lmsToast('복사했습니다.', { type: 'success' }); return true; };
    const fallback = () => {
      const helper = doc.createElement('textarea');
      helper.value = text;
      helper.setAttribute('readonly', '');
      helper.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0;';
      doc.body.appendChild(helper);
      helper.select();
      try { helper.setSelectionRange(0, text.length); } catch (_) { /* ignore */ }
      let ok = false;
      try { ok = doc.execCommand('copy'); } catch (_) { ok = false; }
      removeElement(helper);
      if (ok) return success();
      lmsToast('복사를 수동으로 진행해주세요.', { type: 'error' });
      return false;
    };
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(text).then(success, fallback);
    }
    return Promise.resolve(fallback());
  }

  /* ---------- lmsToast ---------- */

  function lmsToast(message, options) {
    options = options || {};
    const type = options.type === 'success' || options.type === 'error' ? options.type : 'info';
    const duration = options.duration == null ? 4000 : Number(options.duration);
    const undoLabel = options.undoLabel || '실행 취소';
    const onUndo = typeof options.onUndo === 'function' ? options.onUndo : null;

    ensureFallbackStyle();

    let stack = doc.querySelector('.lms-toast-stack');
    if (!stack) {
      stack = node('div', 'lms-toast-stack');
      stack.setAttribute('aria-live', 'polite');
      stack.setAttribute('role', 'status');
      doc.body.appendChild(stack);
    }

    const toast = node('div', 'lms-toast is-' + type);
    const msg = node('span', 'lms-toast-msg', message);
    toast.appendChild(msg);

    let undoButton = null;
    if (onUndo) {
      undoButton = node('button', 'lms-toast-undo', undoLabel);
      undoButton.type = 'button';
      toast.appendChild(undoButton);
    }
    const closeButton = node('button', 'lms-toast-close', '×');
    closeButton.type = 'button';
    closeButton.setAttribute('aria-label', '알림 닫기');
    toast.appendChild(closeButton);
    stack.appendChild(toast);

    let timer = null;
    let closed = false;
    function dismiss() {
      if (closed) return;
      closed = true;
      if (timer) { clearTimeout(timer); timer = null; }
      removeElement(toast);
      if (stack && !stack.children.length) removeElement(stack);
    }
    if (duration > 0) timer = setTimeout(dismiss, duration);
    closeButton.addEventListener('click', dismiss);
    if (undoButton) {
      undoButton.addEventListener('click', () => {
        if (closed) return;
        if (timer) { clearTimeout(timer); timer = null; }
        try { onUndo(); } catch (error) { if (window.console) console.error(error); }
        dismiss();
      });
    }
    return { dismiss };
  }

  /* ---------- lmsConfirm ---------- */

  function lmsConfirm(message, options) {
    options = options || {};
    const title = options.title || '확인';
    const confirmText = options.confirmText || '확인';
    const cancelText = options.cancelText || '취소';
    const danger = !!options.danger;
    const previous = doc.activeElement;
    ensureFallbackStyle();

    return new Promise((resolve) => {
      const dialog = node('dialog', 'lms-action-dialog');
      dialog.setAttribute('aria-modal', 'true');
      dialog.appendChild(node('h2', 'lms-action-title', title));
      dialog.appendChild(node('p', 'lms-action-message', message));
      const actions = node('div', 'lms-action-dialog-actions');
      const cancel = node('button', 'lms-action-btn', cancelText);
      cancel.type = 'button';
      const confirm = node('button',
        'lms-action-btn lms-action-btn-primary' + (danger ? ' lms-action-btn-danger' : ''), confirmText);
      confirm.type = 'button';
      actions.appendChild(cancel);
      actions.appendChild(confirm);
      dialog.appendChild(actions);
      doc.body.appendChild(dialog);

      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        removeElement(dialog);
        safeFocus(previous);
        resolve(value);
      };
      confirm.addEventListener('click', () => finish(true));
      cancel.addEventListener('click', () => finish(false));
      dialog.addEventListener('cancel', (event) => { event.preventDefault(); finish(false); });
      dialog.addEventListener('click', (event) => {
        if (event.target !== dialog) return;
        const rect = dialog.getBoundingClientRect();
        const inside = event.clientX >= rect.left && event.clientX <= rect.right
          && event.clientY >= rect.top && event.clientY <= rect.bottom;
        if (!inside) finish(false);
      });
      dialog.showModal();
      confirm.focus();
    });
  }

  /* ---------- lmsPrompt ---------- */

  function lmsPrompt(message, defaultValue, options) {
    if (defaultValue == null) defaultValue = '';
    options = options || {};
    const title = options.title || '입력';
    const confirmText = options.confirmText || '확인';
    const cancelText = options.cancelText || '취소';
    const placeholder = options.placeholder || '';
    const readOnlyCopy = !!options.readOnlyCopy;
    const previous = doc.activeElement;
    ensureFallbackStyle();

    return new Promise((resolve) => {
      const dialog = node('dialog', 'lms-action-dialog');
      dialog.setAttribute('aria-modal', 'true');
      dialog.appendChild(node('h2', 'lms-action-title', title));
      dialog.appendChild(node('p', 'lms-action-message', message));

      const form = node('form', 'lms-action-form');
      const input = node('input', 'lms-action-input');
      input.type = 'text';
      input.value = defaultValue;
      input.placeholder = placeholder;
      if (readOnlyCopy) input.readOnly = true;

      if (readOnlyCopy) {
        const row = node('div', 'lms-readonly-copy-row');
        row.appendChild(input);
        const copy = node('button', 'lms-action-btn', '복사');
        copy.type = 'button';
        copy.addEventListener('click', () => { lmsCopyText(input.value); });
        row.appendChild(copy);
        form.appendChild(row);
      } else {
        form.appendChild(input);
      }
      dialog.appendChild(form);

      const actions = node('div', 'lms-action-dialog-actions');
      const cancel = node('button', 'lms-action-btn', cancelText);
      cancel.type = 'button';
      const confirm = node('button', 'lms-action-btn lms-action-btn-primary', confirmText);
      confirm.type = 'submit';
      actions.appendChild(cancel);
      actions.appendChild(confirm);
      dialog.appendChild(actions);
      doc.body.appendChild(dialog);

      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        removeElement(dialog);
        safeFocus(previous);
        resolve(value);
      };
      form.addEventListener('submit', (event) => { event.preventDefault(); finish(input.value); });
      cancel.addEventListener('click', () => finish(null));
      dialog.addEventListener('cancel', (event) => { event.preventDefault(); finish(null); });
      dialog.addEventListener('click', (event) => {
        if (event.target !== dialog) return;
        const rect = dialog.getBoundingClientRect();
        const inside = event.clientX >= rect.left && event.clientX <= rect.right
          && event.clientY >= rect.top && event.clientY <= rect.bottom;
        if (!inside) finish(null);
      });
      dialog.showModal();
      input.focus();
      if (readOnlyCopy) { try { input.select(); } catch (_) { /* ignore */ } }
    });
  }

  /* ---------- lmsMutate ---------- */

  function isPlainObjectBody(value) {
    return value != null && typeof value === 'object'
      && !(value instanceof FormData)
      && !(value instanceof URLSearchParams)
      && !(value instanceof Blob)
      && !ArrayBuffer.isView(value);
  }

  function preparedBody(body) {
    if (!isPlainObjectBody(body)) return { body, json: false };
    return { body: JSON.stringify(body), json: true };
  }

  function lmsMutate(triggerEl, url, options) {
    options = options || {};
    const method = (options.method || 'POST').toUpperCase();
    const headers = Object.assign({}, options.headers || {});

    if (!triggerEl || triggerEl.disabled || triggerEl.getAttribute('aria-busy') === 'true') {
      return Promise.resolve({ ok: false, aborted: true });
    }
    const wasDisabled = !!triggerEl.disabled;
    triggerEl.disabled = true;
    triggerEl.setAttribute('aria-busy', 'true');

    const token = csrfToken();
    if (token && !headers['X-App-CSRF'] && !headers['x-app-csrf']) {
      headers['X-App-CSRF'] = token;
    }
    const prepared = preparedBody(options.body);
    if (prepared.json && !headers['Content-Type'] && !headers['content-type']) {
      headers['Content-Type'] = 'application/json';
    }

    const run = async () => {
      let response;
      try {
        if (typeof options.onOptimistic === 'function') {
          try { options.onOptimistic(); } catch (error) { console.error(error); }
        }
        response = await fetch(url, {
          method, headers, body: prepared.body, credentials: 'same-origin',
        });
      } catch (error) {
        const errorData = { error: (error && error.message) || String(error) };
        if (typeof options.onRollback === 'function') {
          try { options.onRollback(errorData); } catch (e) { console.error(e); }
        }
        lmsToast(options.errorMessage || '요청이 실패했습니다. 네트워크를 확인해주세요.', { type: 'error' });
        return { ok: false, status: 0, data: errorData };
      }

      let data = null;
      if (response.status !== 204) {
        try { data = await response.json(); } catch (_) { data = null; }
      }
      const errorMessage = (data && (data.message || data.error)) || options.errorMessage || '요청을 처리하지 못했습니다.';
      if (!response.ok || (data && data.status === 'error')) {
        if (typeof options.onRollback === 'function') {
          try { options.onRollback(data); } catch (error) { console.error(error); }
        }
        lmsToast(errorMessage, { type: 'error' });
        return { ok: false, status: response.status, data };
      }
      if (typeof options.onSuccess === 'function') {
        try { options.onSuccess(data); } catch (error) { console.error(error); }
      }
      if (options.successMessage) lmsToast(options.successMessage, { type: 'success' });
      return { ok: true, status: response.status, data };
    };

    return run().finally(() => {
      triggerEl.disabled = wasDisabled;
      triggerEl.removeAttribute('aria-busy');
    });
  }

  /* ---------- lmsRefreshSection ---------- */

  function lmsRefreshSection(selector, url) {
    const target = url || location.href;
    return fetch(target, {
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { 'X-Requested-With': 'lms-partial' },
    }).then((response) => {
      if (!response.ok) {
        lmsToast('새로고침에 실패했습니다.', { type: 'error' });
        return { ok: false, status: response.status };
      }
      return response.text().then((html) => {
        const parsed = new DOMParser().parseFromString(html, 'text/html');
        const incoming = parsed.querySelectorAll(selector);
        const current = doc.querySelectorAll(selector);
        if (!incoming.length || incoming.length !== current.length) {
          lmsToast('새로고침에 실패했습니다.', { type: 'error' });
          return { ok: false };
        }
        const scrollX = window.scrollX, scrollY = window.scrollY;
        incoming.forEach((fresh, index) => {
          const stale = current[index];
          if (stale && stale.parentNode) stale.replaceWith(fresh);
        });
        window.scrollTo(scrollX, scrollY);
        try { doc.dispatchEvent(new CustomEvent('lms:section-refreshed', { detail: { selector } })); } catch (_) { /* ignore */ }
        return { ok: true, status: response.status, doc: parsed };
      });
    }).catch(() => {
      lmsToast('새로고침에 실패했습니다.', { type: 'error' });
      return { ok: false };
    });
  }

  /* ---------- lmsUndoableDelete ---------- */

  function lmsUndoableDelete(options) {
    options = options || {};
    const rowEl = options.rowEl || null;
    const url = options.url;
    const method = (options.method || 'POST').toUpperCase();
    const body = options.body;
    const delayMs = options.delayMs == null ? 5000 : Number(options.delayMs);
    const message = options.message || '삭제했습니다.';
    const undoLabel = options.undoLabel || '실행 취소';
    const onOptimisticRemove = typeof options.onOptimisticRemove === 'function' ? options.onOptimisticRemove : null;
    const onUndoRestore = typeof options.onUndoRestore === 'function' ? options.onUndoRestore : null;
    const onDone = typeof options.onDone === 'function' ? options.onDone : null;
    const onError = typeof options.onError === 'function' ? options.onError : null;

    let committed = false;
    let cancelled = false;
    let timer = null;

    function optimisticHide() {
      if (onOptimisticRemove) onOptimisticRemove();
      else if (rowEl) { rowEl.hidden = true; rowEl.setAttribute('aria-hidden', 'true'); }
    }

    function restore() {
      if (onUndoRestore) onUndoRestore();
      else if (rowEl) { rowEl.hidden = false; rowEl.removeAttribute('aria-hidden'); }
    }

    function buildHeaders() {
      const headers = {};
      const token = csrfToken();
      if (token) headers['X-App-CSRF'] = token;
      const prepared = preparedBody(body);
      if (prepared.json) headers['Content-Type'] = 'application/json';
      return { headers, preparedBody: prepared.body };
    }

    const commit = async () => {
      if (committed || cancelled) return { ok: false, aborted: true };
      committed = true;
      window.removeEventListener('pagehide', onPageHide);
      const { headers, preparedBody } = buildHeaders();
      let response;
      try {
        response = await fetch(url, {
          method, headers, body: preparedBody, credentials: 'same-origin', keepalive: true,
        });
      } catch (error) {
        restore();
        if (onError) { try { onError(error); } catch (_) { /* ignore */ } }
        lmsToast('삭제를 완료하지 못했습니다.', { type: 'error' });
        return { ok: false, status: 0 };
      }
      if (!response.ok) {
        restore();
        if (onError) { try { onError(response); } catch (_) { /* ignore */ } }
        lmsToast('삭제를 완료하지 못했습니다.', { type: 'error' });
        return { ok: false, status: response.status };
      }
      if (onDone) { try { onDone(); } catch (error) { console.error(error); } }
      else if (rowEl) removeElement(rowEl);
      return { ok: true, status: response.status };
    };

    function onPageHide() { commit(true); }

    function undo() {
      if (committed) return;
      cancelled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      window.removeEventListener('pagehide', onPageHide);
      restore();
      lmsToast('삭제를 취소했습니다.', { type: 'info', duration: 2000 });
    }

    optimisticHide();
    timer = setTimeout(() => commit(false), delayMs);
    window.addEventListener('pagehide', onPageHide);
    lmsToast(message, { type: 'info', duration: delayMs, undoLabel, onUndo: undo });

    return { commit: () => commit(false), undo };
  }

  /* ---------- declarative [data-lms-confirm] ---------- */

  const confirmedTargets = (typeof WeakSet === 'function') ? new WeakSet() : null;
  function wasConfirmed(target) {
    if (!confirmedTargets) return false;
    if (confirmedTargets.has(target)) { confirmedTargets.delete(target); return true; }
    return false;
  }

  doc.addEventListener('submit', (event) => {
    const form = event.target && event.target.closest ? event.target.closest('form[data-lms-confirm]') : null;
    if (!form) return;
    if (wasConfirmed(form)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    lmsConfirm(form.getAttribute('data-lms-confirm'), {
      title: form.getAttribute('data-lms-confirm-title') || '확인',
      danger: form.getAttribute('data-lms-danger') === 'true',
    }).then((ok) => {
      if (!ok) return;
      if (confirmedTargets) confirmedTargets.add(form);
      if (typeof form.requestSubmit === 'function') form.requestSubmit();
      else HTMLFormElement.prototype.submit.call(form);
    });
  }, true);

  doc.addEventListener('click', (event) => {
    const target = event.target && event.target.closest ? event.target.closest('[data-lms-confirm]') : null;
    if (!target || target.tagName === 'FORM' || target.disabled) return;
    if (wasConfirmed(target)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    lmsConfirm(target.getAttribute('data-lms-confirm'), {
      title: target.getAttribute('data-lms-confirm-title') || '확인',
      danger: target.getAttribute('data-lms-danger') === 'true',
    }).then((ok) => {
      if (!ok) return;
      if (confirmedTargets) confirmedTargets.add(target);
      target.click();
    });
  }, true);

  /* ---------- exports ---------- */

  window.lmsToast = lmsToast;
  window.lmsConfirm = lmsConfirm;
  window.lmsPrompt = lmsPrompt;
  window.lmsMutate = lmsMutate;
  window.lmsRefreshSection = lmsRefreshSection;
  window.lmsUndoableDelete = lmsUndoableDelete;
  window.lmsCopyText = lmsCopyText;
})();
