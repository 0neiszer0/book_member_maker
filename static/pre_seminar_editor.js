/* Notion-style block editor for pre-seminar materials. Vanilla JS, loaded lazily
 * (only after a staff user asks to edit) together with pre_seminar_md.js.
 *
 *   PreSeminarEditor.mount(container, {markdown, textarea, onChange, onSave, backupKey, modeHost})
 *   PreSeminarEditor.createAutosave({...})      debounced single-flight saver
 *   PreSeminarEditor.mountInline(detail, ctx)   /pre-seminar/<slug> inline editing
 *   PreSeminarEditor.renderRead(detail, state)  rebuild the read view from a saved outline
 *
 * Performance rules: one delegated listener per event on the root, only the edited
 * block's model is refreshed on input, Markdown is serialized on demand only.
 */
(function () {
'use strict';
const MD = window.PreSeminarMD;
if (!MD) throw new Error('PreSeminarMD must load before PreSeminarEditor');

const TEXT_TYPES = {p: 1, h1: 1, h2: 1, h3: 1, li: 1, quote: 1};
const MENU_ITEMS = [
    {k: 'h2', label: '토글 (##)', hint: '접고 펼치는 제목', keys: 'h2 toggle 토글 ## 제목'},
    {k: 'h3', label: '하위 토글 (###)', hint: '토글 안의 하위 제목', keys: 'h3 sub 하위 ### 제목'},
    {k: 'h1', label: '큰 단락 (#)', hint: '큰 구분 제목', keys: 'h1 큰 단락 # 제목'},
    {k: 'p', label: '본문', hint: '일반 문단', keys: 'p text 본문 문단'},
    {k: 'li', label: '글머리 목록 (-)', hint: '점 목록', keys: 'ul list bullet 글머리 목록 -'},
    {k: 'ol', label: '번호 목록 (1.)', hint: '번호 목록', keys: 'ol number 번호 목록 1.'},
    {k: 'quote', label: '인용문 (>)', hint: '인용 상자', keys: 'quote 인용 >'},
    {k: 'table', label: '표', hint: '행·열 표', keys: 'table 표 | 테이블'}
];
const TYPE_LABEL = {h2: '토글', h3: '하위 토글'};
const PLACEHOLDER = {p: "내용을 입력하세요 · '/' 로 블록 추가", h1: '큰 단락 제목', h2: '토글 제목', h3: '하위 토글 제목', li: '목록 항목', quote: '인용문'};
const SHORTCUT = /^(#{1,3}|[-*]|\d+\.|>)[  ]/;
const UNDO_LIMIT = 80;

let uid = 0;
const el = (tag, cls, attrs) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (attrs) for (const k in attrs) n.setAttribute(k, attrs[k]);
    return n;
};
const btn = (cls, label, act, title) => {
    const b = el('button', cls, {type: 'button', 'data-act': act, 'aria-label': title || label});
    b.textContent = label;
    if (title) b.title = title;
    return b;
};
const isComposingKey = (e) => e.isComposing || e.keyCode === 229;
const hhmmss = () => new Date().toLocaleTimeString('ko-KR', {hour12: false});

/* ------------------------------------------------------------------ autosave */
function createAutosave(o) {
    const idleMs = o.idle || 3000, maxMs = o.max || 10000;
    let idleT = 0, maxT = 0, inFlight = null, queued = false, seq = 0, lastHash = o.initialHash || '';
    const st = {dirty: false, enabled: o.enabled !== false};
    const status = (kind, text) => { if (o.onStatus) o.onStatus(kind, text); };
    const clear = () => { clearTimeout(idleT); clearTimeout(maxT); idleT = maxT = 0; };
    function touch() {
        st.dirty = true; seq++;
        status('dirty', st.enabled ? '수정됨 · 자동저장 대기' : '수정됨 · 저장 필요');
        if (!st.enabled) return;
        clearTimeout(idleT);
        idleT = setTimeout(() => run(false), idleMs);
        if (!maxT) maxT = setTimeout(() => run(false), maxMs);
    }
    function run(manual) {
        clear();
        if (inFlight) { queued = true; return inFlight; }
        const payload = o.getPayload();
        if (!payload) { status('warn', '제목과 본문이 있어야 저장돼요'); return Promise.resolve(false); }
        const h = MD.hash(JSON.stringify(payload));
        if (h === lastHash) { st.dirty = false; status('saved', '저장됨 · ' + hhmmss()); return Promise.resolve(true); }
        const startSeq = seq;
        status('saving', manual ? '저장 중…' : '자동저장 중…');
        inFlight = Promise.resolve(o.send(payload)).then((res) => {
            lastHash = h;
            if (o.onSaved) o.onSaved(res, payload);
            if (seq === startSeq) { st.dirty = false; status('saved', '저장됨 · ' + hhmmss()); }
            else if (st.enabled) { status('dirty', '수정됨 · 자동저장 대기'); queued = true; }
            return true;
        }, () => { status('error', '저장 실패 (재시도 가능)'); st.dirty = true; return false; }).then((ok) => {
            inFlight = null;
            if (queued) { queued = false; if (ok) { clear(); idleT = setTimeout(() => run(false), 400); } }
            return ok;
        });
        return inFlight;
    }
    return {
        state: st, touch,
        saveNow: () => inFlight ? inFlight.then(() => run(true)) : run(true),
        /** resolves true when nothing is left unsaved */
        flush: () => !st.dirty && !inFlight ? Promise.resolve(true) : (inFlight || Promise.resolve(true)).then(() => st.dirty ? run(true) : true),
        setEnabled(v) { st.enabled = !!v; if (!v) clear(); else if (st.dirty) touch(); },
        cancel: clear,
        markClean(h) { st.dirty = false; if (h != null) lastHash = h; clear(); }
    };
}

/* -------------------------------------------------------------------- mount */
function mount(container, opts) {
    opts = opts || {};
    const root = el('div', 'pse-root');
    const canvas = el('div', 'pse-canvas');
    const addRow = btn('pse-addrow', '+ 블록 추가', 'addend');
    const tabs = el('div', 'pse-tabs', {role: 'tablist', 'aria-label': '편집 방식'});
    const tabV = btn('pse-tab', '노션 편집', 'mode-visual');
    const tabR = btn('pse-tab', '마크다운 원문', 'mode-raw');
    tabV.setAttribute('role', 'tab'); tabR.setAttribute('role', 'tab');
    tabs.append(tabV, tabR);
    const raw = opts.textarea || el('textarea');
    raw.classList.add('pse-raw');
    raw.spellcheck = false;
    raw.removeAttribute('required');
    const menu = el('div', 'pse-menu', {role: 'listbox', 'aria-label': '블록 종류'});
    menu.hidden = true;
    const fmt = el('div', 'pse-fmt', {role: 'toolbar', 'aria-label': '글자 서식'});
    fmt.hidden = true;
    const fmtButtons = el('div', 'pse-fmt-btns');
    fmtButtons.append(btn('pse-fb', '굵게', 'fmt-bold', '굵게 (Ctrl+B)'), btn('pse-fb', '기울임', 'fmt-italic', '기울임 (Ctrl+I)'),
        btn('pse-fb', '코드', 'fmt-code', '코드'), btn('pse-fb', '링크', 'fmt-link', '링크 (Ctrl+K)'));
    const linkRow = el('div', 'pse-fmt-link');
    const linkInput = el('input', 'pse-link-input', {type: 'url', placeholder: 'https://', 'aria-label': '링크 주소', inputmode: 'url', autocomplete: 'off'});
    linkRow.append(linkInput, btn('pse-fb', '적용', 'fmt-link-ok'), btn('pse-fb', '해제', 'fmt-link-off'));
    linkRow.hidden = true;
    fmt.append(fmtButtons, linkRow);
    root.append(canvas, addRow, menu, fmt);
    if (raw.parentNode !== root) root.append(raw);
    container.append(root);
    if (opts.modeHost) opts.modeHost.append(tabs); else root.prepend(tabs);

    let blocks = [], mode = 'visual', composing = false, menuState = null, savedRange = null;
    let undo = [], redo = [], burstT = 0, backupT = 0, dirtyFlag = false, rafSel = 0, destroyed = false;

    /* ---------- model helpers */
    const newBlock = (type, text, extra) => Object.assign({id: 'b' + (++uid), type, text: text || ''}, extra);
    const fromParsed = (list) => list.map((p) => p.type === 'table' ? {id: 'b' + (++uid), type: 'table', rows: p.rows} : Object.assign({id: 'b' + (++uid)}, p));
    const byId = (id) => { for (let i = 0; i < blocks.length; i++) if (blocks[i].id === id) return i; return -1; };
    const clean = () => blocks.map((b) => b.type === 'table' ? {type: 'table', rows: b.rows} : b.type === 'li' ? {type: 'li', text: b.text, ordered: !!b.ordered} : {type: b.type, text: b.text});
    const serialize = () => MD.serializeMarkdown(clean());
    const getMarkdown = () => mode === 'raw' ? raw.value : serialize();
    const blockEl = (b) => canvas.querySelector('[data-id="' + b.id + '"]');
    const contentOf = (be) => be && be.querySelector('.pse-c');
    const blockOf = (node) => { const be = node && node.closest ? node.closest('.pse-b') : null; return be && canvas.contains(be) ? be : null; };

    /* ---------- DOM creation (one block at a time) */
    function createBlockEl(b) {
        const be = el('div', 'pse-b');
        be.dataset.id = b.id; be.dataset.t = b.type;
        const g = el('div', 'pse-g');
        g.append(btn('pse-gb', '+', 'add', '아래에 블록 추가'), btn('pse-gb', '↑', 'up', '위로 이동'), btn('pse-gb', '↓', 'down', '아래로 이동'), btn('pse-gb', '×', 'del', '블록 삭제'));
        if (b.type === 'table') {
            be.append(buildTable(b), g);
            return be;
        }
        if (b.type === 'h2' || b.type === 'h3') {
            const chev = btn('pse-chev', '', 'chev', '접기·펴기');
            chev.setAttribute('aria-expanded', b.open === false ? 'false' : 'true');
            be.append(chev);
        } else if (b.type === 'li') {
            be.append(el('span', 'pse-mark', {'aria-hidden': 'true'}));
            if (b.ordered) be.dataset.o = '1';
        }
        const c = el('div', 'pse-c', {contenteditable: 'true', role: 'textbox', 'aria-multiline': 'true', 'data-ph': PLACEHOLDER[b.type]});
        c.innerHTML = MD.inlineToHtml(b.text);
        be.append(c);
        if (TYPE_LABEL[b.type]) { const badge = el('span', 'pse-badge'); badge.textContent = TYPE_LABEL[b.type]; be.append(badge); }
        be.append(g);
        return be;
    }
    function buildTable(b) {
        const wrap = el('div', 'pse-tw');
        const tools = el('div', 'pse-tt');
        tools.append(btn('pse-tb', '+ 행', 'row-add', '행 추가'), btn('pse-tb', '+ 열', 'col-add', '열 추가'), btn('pse-tb', '− 행', 'row-del', '마지막 행 삭제'), btn('pse-tb', '− 열', 'col-del', '마지막 열 삭제'));
        const scroller = el('div', 'pse-ts');
        const table = el('table', 'pse-table');
        const body = el('tbody');
        const w = b.rows.reduce((a, r) => Math.max(a, r.length), 1);
        b.rows.forEach((r) => {
            const tr = el('tr');
            for (let i = 0; i < w; i++) { const td = el('td', 'pse-td', {contenteditable: 'plaintext-only'}); td.textContent = r[i] || ''; tr.append(td); }
            body.append(tr);
        });
        table.append(body); scroller.append(table); wrap.append(tools, scroller);
        return wrap;
    }
    function renderAll(focusId) {
        const frag = document.createDocumentFragment();
        for (let i = 0; i < blocks.length; i++) frag.append(createBlockEl(blocks[i]));
        canvas.textContent = '';
        canvas.append(frag);
        applyCollapse();
        if (focusId) focusBlock(focusId, 'start');
    }
    function replaceBlockEl(b, focusPos) {
        const old = blockEl(b), fresh = createBlockEl(b);
        old.replaceWith(fresh);
        if (focusPos) focusBlock(b.id, focusPos);
        applyCollapse();
        return fresh;
    }
    function applyCollapse() {
        let any = false;
        for (let i = 0; i < blocks.length; i++) if (blocks[i].open === false) { any = true; break; }
        if (!any && !canvas.querySelector('.pse-hide')) return;
        let hideLevel = 0;
        for (let i = 0; i < blocks.length; i++) {
            const b = blocks[i], lvl = b.type.charAt(0) === 'h' ? +b.type.charAt(1) : 9;
            if (hideLevel && lvl <= hideLevel) hideLevel = 0;
            const be = blockEl(b);
            if (be) be.classList.toggle('pse-hide', !!hideLevel);
            if (!hideLevel && (b.type === 'h2' || b.type === 'h3') && b.open === false) hideLevel = lvl;
        }
    }

    /* ---------- focus + caret */
    function focusBlock(id, pos) {
        const be = canvas.querySelector('[data-id="' + id + '"]');
        if (!be) return;
        const c = contentOf(be) || be.querySelector('.pse-td');
        if (!c) return;
        if (be.classList.contains('pse-hide')) { const i = byId(id); expandFor(i); }
        c.focus({preventScroll: false});
        const sel = getSelection(), r = document.createRange();
        r.selectNodeContents(c);
        if (typeof pos === 'number') setCaretOffset(c, pos); else { r.collapse(pos === 'start'); sel.removeAllRanges(); sel.addRange(r); }
    }
    function expandFor(index) {
        let level = 9;
        for (let i = index - 1; i >= 0; i--) {
            const t = blocks[i].type;
            if ((t === 'h2' || t === 'h3') && +t.charAt(1) < level) { level = +t.charAt(1); if (blocks[i].open === false) { blocks[i].open = true; const ch = blockEl(blocks[i]).querySelector('.pse-chev'); if (ch) ch.setAttribute('aria-expanded', 'true'); } }
        }
        applyCollapse();
    }
    function caretOffset(c) {
        const sel = getSelection();
        if (!sel.rangeCount || !c.contains(sel.anchorNode)) return -1;
        const r = sel.getRangeAt(0).cloneRange();
        const pre = document.createRange();
        pre.selectNodeContents(c); pre.setEnd(r.startContainer, r.startOffset);
        return pre.toString().length;
    }
    function setCaretOffset(c, off) {
        const walker = document.createTreeWalker(c, NodeFilter.SHOW_TEXT);
        let n, left = off;
        const r = document.createRange();
        while ((n = walker.nextNode())) {
            if (left <= n.nodeValue.length) { r.setStart(n, left); r.collapse(true); const s = getSelection(); s.removeAllRanges(); s.addRange(r); return; }
            left -= n.nodeValue.length;
        }
        r.selectNodeContents(c); r.collapse(false);
        const s = getSelection(); s.removeAllRanges(); s.addRange(r);
    }
    const isEmptyEl = (c) => !c.textContent.replace(/[​ \s]/g, '') && !c.querySelector('img');
    function atEdge(c, up) {
        const sel = getSelection();
        if (!sel.rangeCount || !sel.isCollapsed) return false;
        const range = sel.getRangeAt(0);
        const rects = range.getClientRects();
        const cr = c.getBoundingClientRect();
        let r = rects[0];
        if (!r) { if (isEmptyEl(c)) return true; r = range.startContainer.nodeType === 1 ? range.startContainer.getBoundingClientRect() : cr; }
        const lh = parseFloat(getComputedStyle(c).lineHeight) || 24;
        return up ? r.top - cr.top < lh * 0.9 : cr.bottom - r.bottom < lh * 0.9;
    }
    function visibleNeighbour(index, dir) {
        for (let i = index + dir; i >= 0 && i < blocks.length; i += dir) {
            const be = blockEl(blocks[i]);
            if (be && !be.classList.contains('pse-hide')) return blocks[i];
        }
        return null;
    }

    /* ---------- undo / change tracking */
    const snapshot = () => {
        const be = blockOf(document.activeElement);
        return {blocks: blocks.map((b) => b.rows ? Object.assign({}, b, {rows: b.rows.map((r) => r.slice())}) : Object.assign({}, b)), id: be ? be.dataset.id : '', off: be && contentOf(be) ? caretOffset(contentOf(be)) : -1};
    };
    function pushUndo(force) {
        if (!force && burstT) { clearTimeout(burstT); burstT = setTimeout(() => { burstT = 0; }, 800); return; }
        undo.push(snapshot());
        if (undo.length > UNDO_LIMIT) undo.shift();
        redo = [];
        clearTimeout(burstT);
        burstT = force ? 0 : setTimeout(() => { burstT = 0; }, 800);
    }
    function restore(s) {
        blocks = s.blocks;
        renderAll();
        const idx = Math.min(Math.max(byId(s.id), 0), blocks.length - 1);
        if (blocks[idx]) focusBlock(blocks[idx].id, s.off >= 0 ? s.off : 'end');
        changed();
    }
    function doUndo(back) {
        const from = back ? undo : redo, to = back ? redo : undo;
        if (!from.length) return;
        to.push(snapshot());
        restore(from.pop());
    }
    function changed() {
        dirtyFlag = true;
        if (opts.onChange) opts.onChange();
        if (opts.backupKey) { clearTimeout(backupT); backupT = setTimeout(writeBackup, 400); }
    }
    function writeBackup() {
        try { localStorage.setItem(opts.backupKey, JSON.stringify({t: Date.now(), md: getMarkdown()})); } catch (e) { /* quota/private mode */ }
    }
    function syncModel(be) {
        const b = blocks[byId(be.dataset.id)];
        if (!b) return null;
        if (b.type === 'table') {
            const rows = [];
            be.querySelectorAll('tr').forEach((tr) => { const r = []; tr.querySelectorAll('td').forEach((td) => r.push(td.textContent.replace(/\s*\n\s*/g, ' '))); rows.push(r); });
            b.rows = rows;
        } else {
            const c = contentOf(be);
            b.text = MD.domToInline(c, {br: b.type === 'p' ? '\n' : ' '});
        }
        return b;
    }

    /* ---------- block operations */
    function insertAfter(index, b, focusPos) {
        pushUndo(true);
        blocks.splice(index + 1, 0, b);
        const fresh = createBlockEl(b), prevB = blocks[index];
        const prevEl = prevB ? blockEl(prevB) : null;
        if (prevEl) prevEl.after(fresh); else canvas.prepend(fresh);
        applyCollapse();
        if (focusPos) focusBlock(b.id, focusPos);
        changed();
        return b;
    }
    function removeBlock(index, focusPrev) {
        pushUndo(true);
        const b = blocks[index], be = blockEl(b);
        blocks.splice(index, 1);
        if (be) be.remove();
        if (!blocks.length) { const p = newBlock('p', ''); blocks.push(p); canvas.append(createBlockEl(p)); focusBlock(p.id, 'start'); }
        else if (focusPrev) { const t = blocks[Math.max(0, index - 1)]; focusBlock(t.id, 'end'); }
        applyCollapse();
        changed();
    }
    function convert(index, type, extra) {
        const b = blocks[index];
        pushUndo(true);
        const wasText = !!TEXT_TYPES[b.type];
        if (type === 'table') { b.type = 'table'; b.rows = [['항목', '내용'], ['', '']]; delete b.text; }
        else { if (!wasText) { b.text = ''; delete b.rows; } b.type = type === 'ol' ? 'li' : type; b.ordered = type === 'ol'; if (b.type !== 'h2' && b.type !== 'h3') delete b.open; }
        if (extra && extra.text != null) b.text = extra.text;
        replaceBlockEl(b, b.type === 'table' ? 'start' : 'end');
        changed();
    }
    function move(index, dir) {
        const j = index + dir;
        if (j < 0 || j >= blocks.length) return;
        pushUndo(true);
        const a = blocks[index], be = blockEl(a);
        blocks.splice(index, 1); blocks.splice(j, 0, a);
        const other = blockEl(blocks[dir > 0 ? j - 1 : j + 1]);
        if (dir > 0) other.after(be); else other.before(be);
        applyCollapse();
        const c = contentOf(be) || be.querySelector('.pse-td'); if (c) c.focus();
        changed();
    }
    function splitBlock(index, c) {
        const b = blocks[index];
        const sel = getSelection();
        if (!sel.rangeCount) return;
        const range = sel.getRangeAt(0);
        if (!range.collapsed) range.deleteContents();
        const tail = document.createRange();
        tail.selectNodeContents(c); tail.setStart(range.endContainer, range.endOffset);
        const holder = el('div');
        holder.append(tail.extractContents());
        const after = MD.domToInline(holder, {br: b.type === 'p' ? '\n' : ' '});
        pushUndo(true);
        b.text = MD.domToInline(c, {br: b.type === 'p' ? '\n' : ' '});
        if (b.type === 'li' && !b.text.trim() && !after.trim()) { convert(index, 'p'); return; }
        if (!c.firstChild || isEmptyEl(c)) c.textContent = '';
        if ((b.type === 'h2' || b.type === 'h3') && b.open === false) { b.open = true; }
        const type = b.type === 'li' ? 'li' : 'p';
        const nb = newBlock(type, after, type === 'li' ? {ordered: !!b.ordered} : null);
        blocks.splice(index + 1, 0, nb);
        blockEl(b).after(createBlockEl(nb));
        applyCollapse();
        focusBlock(nb.id, 'start');
        changed();
    }
    function backspaceAtStart(index, c) {
        const b = blocks[index];
        if (b.type !== 'p') { convert(index, 'p', {text: MD.domToInline(c, {br: ' '})}); return true; }
        const prev = blocks[index - 1];
        if (!prev) return false;
        if (prev.type === 'table') { if (isEmptyEl(c)) { removeBlock(index, false); const te = blockEl(prev).querySelectorAll('.pse-td'); te[te.length - 1].focus(); return true; } return false; }
        pushUndo(true);
        const prevEl = blockEl(prev);
        const joinAt = prev.text.length;
        syncModel(blockEl(b));
        if (b.text) { prev.text = prev.text + b.text; const pc = contentOf(prevEl); pc.innerHTML = MD.inlineToHtml(prev.text); }
        blocks.splice(index, 1); blockEl(b).remove();
        applyCollapse();
        const pc = contentOf(prevEl);
        pc.focus();
        setCaretOffset(pc, plainLength(prev.text, joinAt));
        changed();
        return true;
    }
    // caret offsets are measured in rendered characters, markdown markers are not rendered
    const plainLength = (md, upto) => MD.stripInline(md.slice(0, upto)).length;

    /* ---------- slash menu */
    function openMenu(be, slash) {
        menuState = {id: be.dataset.id, index: 0, items: MENU_ITEMS, slash};
        positionMenu(be);
        renderMenu('');
        menu.hidden = false;
    }
    function positionMenu(be) {
        const r = be.getBoundingClientRect(), rr = root.getBoundingClientRect();
        const below = innerHeight - r.bottom > 300 || r.top < 300;
        menu.style.left = Math.max(0, Math.min(r.left - rr.left + 24, rr.width - 250)) + 'px';
        menu.style.top = below ? (r.bottom - rr.top + 4) + 'px' : 'auto';
        menu.style.bottom = below ? 'auto' : (rr.bottom - r.top + 4) + 'px';
    }
    function renderMenu(q) {
        const f = q.toLowerCase().trim();
        menuState.items = MENU_ITEMS.filter((m) => !f || m.keys.toLowerCase().indexOf(f) >= 0 || m.label.indexOf(f) >= 0);
        menuState.index = Math.min(menuState.index, Math.max(menuState.items.length - 1, 0));
        menu.textContent = '';
        menuState.items.forEach((m, i) => {
            const o = el('button', 'pse-mi', {type: 'button', role: 'option', 'data-act': 'pick', 'data-k': m.k, 'aria-selected': i === menuState.index ? 'true' : 'false'});
            const s = el('span', 'pse-ml'); s.textContent = m.label;
            const h = el('span', 'pse-mh'); h.textContent = m.hint;
            o.append(s, h); menu.append(o);
        });
        if (!menuState.items.length) { closeMenu(); }
    }
    function closeMenu() { menu.hidden = true; menuState = null; }
    function pick(k) {
        if (!menuState) return;
        const index = byId(menuState.id);
        closeMenu();
        if (index < 0) return;
        const c = contentOf(blockEl(blocks[index]));
        if (c) { c.textContent = ''; }
        blocks[index].text = '';
        convert(index, k);
    }
    function menuKey(e) {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const n = menuState.items.length;
            menuState.index = (menuState.index + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
            [].forEach.call(menu.children, (c, i) => c.setAttribute('aria-selected', i === menuState.index ? 'true' : 'false'));
            const cur = menu.children[menuState.index]; if (cur && cur.scrollIntoView) cur.scrollIntoView({block: 'nearest'});
            return true;
        }
        if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); const it = menuState.items[menuState.index]; if (it) pick(it.k); return true; }
        if (e.key === 'Escape') { e.preventDefault(); closeMenu(); return true; }
        return false;
    }

    /* ---------- floating format bar */
    function selectionInEditor() {
        const sel = getSelection();
        if (!sel.rangeCount || sel.isCollapsed) return null;
        const r = sel.getRangeAt(0), c = r.commonAncestorContainer;
        const host = (c.nodeType === 1 ? c : c.parentElement);
        const content = host && host.closest('.pse-c');
        return content && canvas.contains(content) ? {range: r, content} : null;
    }
    function updateFmt() {
        rafSel = 0;
        if (destroyed || mode !== 'visual') return;
        if (!linkRow.hidden && document.activeElement === linkInput) return;
        const s = selectionInEditor();
        if (!s) { if (linkRow.hidden) fmt.hidden = true; return; }
        const r = s.range.getBoundingClientRect(), rr = root.getBoundingClientRect();
        if (!r.width && !r.height) { fmt.hidden = true; return; }
        fmt.hidden = false;
        const w = fmt.offsetWidth || 220;
        fmt.style.left = Math.max(0, Math.min(r.left - rr.left + r.width / 2 - w / 2, rr.width - w)) + 'px';
        fmt.style.top = Math.max(0, r.top - rr.top - fmt.offsetHeight - 8) + 'px';
    }
    const onSelection = () => { if (!rafSel && !destroyed) rafSel = requestAnimationFrame(updateFmt); };
    function format(kind) {
        if (kind === 'code') {
            const s = selectionInEditor(); if (!s) return;
            const inCode = s.range.commonAncestorContainer.parentElement && s.range.commonAncestorContainer.parentElement.closest('code');
            const text = s.range.toString();
            document.execCommand(inCode ? 'insertText' : 'insertHTML', false, inCode ? text : '<code>' + MD.escapeHtml(text) + '</code>');
        } else document.execCommand(kind, false, null);
    }
    function openLink() {
        const s = selectionInEditor();
        if (!s) return;
        savedRange = s.range.cloneRange();
        const a = (s.range.commonAncestorContainer.nodeType === 1 ? s.range.commonAncestorContainer : s.range.commonAncestorContainer.parentElement).closest('a');
        linkInput.value = a ? a.getAttribute('href') || '' : '';
        fmtButtons.hidden = true; linkRow.hidden = false; fmt.hidden = false;
        updateFmtPosition(savedRange);
        linkInput.focus();
    }
    function updateFmtPosition(range) {
        const r = range.getBoundingClientRect(), rr = root.getBoundingClientRect(), w = fmt.offsetWidth || 260;
        fmt.style.left = Math.max(0, Math.min(r.left - rr.left, rr.width - w)) + 'px';
        fmt.style.top = Math.max(0, r.top - rr.top - fmt.offsetHeight - 8) + 'px';
    }
    function closeLink(restore) {
        linkRow.hidden = true; fmtButtons.hidden = false;
        if (restore && savedRange) { const sel = getSelection(); sel.removeAllRanges(); sel.addRange(savedRange); }
        savedRange = null;
        onSelection();
    }
    function applyLink(remove) {
        let url = linkInput.value.trim();
        closeLink(true);
        if (remove) { document.execCommand('unlink'); return; }
        if (!url) return;
        if (!/^https?:\/\//i.test(url)) url = 'https://' + url.replace(/^\/+/, '');
        if (!MD.safeUrl(url)) return;
        document.execCommand('createLink', false, url);
        const a = getSelection().anchorNode; // normalise link targets to what the reader renders
        const link = a && (a.nodeType === 1 ? a : a.parentElement) && (a.nodeType === 1 ? a : a.parentElement).closest('a');
        if (link) { link.target = '_blank'; link.rel = 'noopener noreferrer'; }
    }

    /* ---------- modes */
    function setMode(next) {
        if (next === mode) return;
        closeMenu(); fmt.hidden = true;
        if (next === 'raw') {
            raw.value = serialize();
            mode = 'raw';
        } else {
            blocks = fromParsed(MD.parseMarkdown(raw.value));
            if (!blocks.length) blocks.push(newBlock('p', ''));
            mode = 'visual';
            renderAll();
        }
        root.dataset.mode = mode;
        tabV.setAttribute('aria-selected', mode === 'visual' ? 'true' : 'false');
        tabR.setAttribute('aria-selected', mode === 'raw' ? 'true' : 'false');
        if (mode === 'raw') raw.focus({preventScroll: true});
        undo = []; redo = [];
    }
    function setMarkdown(md, silent) {
        blocks = fromParsed(MD.parseMarkdown(md));
        if (!blocks.length) blocks.push(newBlock('p', ''));
        if (mode === 'raw') raw.value = md; else renderAll();
        undo = []; redo = [];
        if (!silent) changed();
    }

    /* ---------- delegated events */
    function onInput(e) {
        if (e.target === raw) { changed(); return; }
        const be = blockOf(e.target);
        if (!be) return;
        if (composing || e.isComposing) return;
        handleEdit(be, e);
    }
    function handleEdit(be, e) {
        const index = byId(be.dataset.id), b = blocks[index];
        if (!b) return;
        pushUndo(false);
        if (b.type === 'table') { syncModel(be); changed(); return; }
        const c = contentOf(be);
        // markdown shortcuts: "## " / "- " / "1. " / "> " typed at the start of a paragraph
        if (b.type === 'p' && (!e || !e.inputType || e.inputType === 'insertText')) {
            const m = SHORTCUT.exec(c.textContent);
            if (m && caretOffset(c) === m[0].length) {
                const mark = m[1], type = mark.charAt(0) === '#' ? 'h' + mark.length : mark.charAt(0) === '>' ? 'quote' : /\d/.test(mark.charAt(0)) ? 'ol' : 'li';
                const rest = c.textContent.slice(m[0].length);
                c.textContent = rest;
                b.text = MD.domToInline(c);
                convert(index, type, {text: b.text});
                return;
            }
        }
        syncModel(be);
        if (b.type === 'p' && b.text === '/' && !menuState) openMenu(be, true);
        else if (menuState && menuState.id === b.id) {
            const q = b.text.replace(/^\//, '');
            if (/\s/.test(q) || (menuState.slash && b.text.charAt(0) !== '/')) closeMenu(); else renderMenu(q);
        }
        changed();
    }
    function onKeydown(e) {
        const mod = e.ctrlKey || e.metaKey;
        const key = e.key;
        if (mod && !e.altKey) {
            const k = key.toLowerCase();
            if (k === 's') { e.preventDefault(); if (opts.onSave) opts.onSave(); return; }
            if (mode === 'raw') return;
            if (k === 'z') { e.preventDefault(); doUndo(!e.shiftKey); return; }
            if (k === 'y') { e.preventDefault(); doUndo(false); return; }
            if (k === 'b' || k === 'i') { e.preventDefault(); if (selectionInEditor() || blockOf(e.target)) document.execCommand(k === 'b' ? 'bold' : 'italic'); return; }
            if (k === 'k') { e.preventDefault(); openLink(); return; }
        }
        if (e.target === linkInput) {
            if (key === 'Enter') { e.preventDefault(); applyLink(false); } else if (key === 'Escape') { e.preventDefault(); closeLink(true); }
            return;
        }
        if (mode === 'raw' || isComposingKey(e)) return;
        if (menuState && menuKey(e)) return;
        const be = blockOf(e.target);
        if (!be) return;
        const index = byId(be.dataset.id), b = blocks[index];
        if (!b) return;
        const inCell = e.target.classList && e.target.classList.contains('pse-td');
        if (key === 'Escape') { fmt.hidden = true; return; }
        if (e.altKey && (key === 'ArrowUp' || key === 'ArrowDown')) { e.preventDefault(); move(index, key === 'ArrowUp' ? -1 : 1); return; }
        if (inCell) {
            if (key === 'Enter') { e.preventDefault(); const cells = [].slice.call(be.querySelectorAll('.pse-td')), i = cells.indexOf(e.target); (cells[i + 1] || cells[i]).focus(); }
            return;
        }
        const c = contentOf(be);
        if (!c) return;
        if (key === 'Enter') {
            if (e.shiftKey) {
                e.preventDefault();
                if (b.type === 'h1' || b.type === 'h2' || b.type === 'h3') return;
                const sel = getSelection();
                if (!sel.rangeCount) return;
                const r = sel.getRangeAt(0);
                r.deleteContents();
                const first = el('br');
                r.insertNode(first);
                if (!first.nextSibling) first.after(el('br')); // a trailing <br> alone is not rendered
                r.setStartAfter(first); r.collapse(true);
                sel.removeAllRanges(); sel.addRange(r);
                handleEdit(be, null);
                return;
            }
            e.preventDefault();
            splitBlock(index, c);
        } else if (key === 'Backspace') {
            const sel = getSelection();
            if (sel.isCollapsed && caretOffset(c) === 0) { if (backspaceAtStart(index, c)) e.preventDefault(); }
        } else if (key === 'ArrowUp' || key === 'ArrowDown') {
            if (e.shiftKey) return;
            const up = key === 'ArrowUp';
            if (!atEdge(c, up)) return;
            const n = visibleNeighbour(index, up ? -1 : 1);
            if (!n) return;
            e.preventDefault();
            if (n.type === 'table') { const cells = blockEl(n).querySelectorAll('.pse-td'); (up ? cells[cells.length - 1] : cells[0]).focus(); }
            else focusBlock(n.id, up ? 'end' : 'start');
        }
    }
    function onClick(e) {
        const t = e.target.closest ? e.target.closest('[data-act]') : null;
        if (!t || !(root.contains(t) || tabs.contains(t))) return;
        const act = t.dataset.act;
        if (act === 'mode-visual') { setMode('visual'); return; }
        if (act === 'mode-raw') { setMode('raw'); return; }
        if (act === 'pick') { pick(t.dataset.k); return; }
        if (act.indexOf('fmt-') === 0) {
            if (act === 'fmt-link') openLink(); else if (act === 'fmt-link-ok') applyLink(false); else if (act === 'fmt-link-off') applyLink(true); else format(act.slice(4));
            return;
        }
        if (act === 'addend') {
            const last = blocks[blocks.length - 1];
            if (last && last.type === 'p' && !last.text) { focusBlock(last.id, 'start'); return; }
            const nb = insertAfter(blocks.length - 1, newBlock('p', ''), 'start');
            openMenu(blockEl(nb), false);
            return;
        }
        const be = blockOf(t);
        if (!be) return;
        const index = byId(be.dataset.id), b = blocks[index];
        if (!b) return;
        if (act === 'up') move(index, -1);
        else if (act === 'down') move(index, 1);
        else if (act === 'del') removeBlock(index, true);
        else if (act === 'add') { const nb = insertAfter(index, newBlock('p', ''), 'start'); openMenu(blockEl(nb), false); }
        else if (act === 'chev') {
            b.open = b.open === false;
            t.setAttribute('aria-expanded', b.open === false ? 'false' : 'true');
            applyCollapse();
        } else if (b.type === 'table') {
            pushUndo(true);
            const w = b.rows.reduce((a, r) => Math.max(a, r.length), 1);
            syncModel(be);
            if (act === 'row-add') b.rows.push(new Array(w).fill(''));
            else if (act === 'col-add') b.rows.forEach((r) => { while (r.length < w) r.push(''); r.push(''); });
            else if (act === 'row-del' && b.rows.length > 1) b.rows.pop();
            else if (act === 'col-del' && w > 1) b.rows.forEach((r) => { r.length = w - 1; });
            replaceBlockEl(b);
            changed();
        }
    }
    function onPaste(e) {
        const be = blockOf(e.target);
        if (!be || mode === 'raw') return;
        const text = (e.clipboardData && e.clipboardData.getData('text/plain')) || '';
        e.preventDefault();
        if (!text) return;
        const index = byId(be.dataset.id), b = blocks[index];
        if (!b) return;
        if (b.type === 'table' || e.target.classList.contains('pse-td')) { document.execCommand('insertText', false, text.replace(/\s*\n\s*/g, ' ')); return; }
        const parsed = fromParsed(MD.parseMarkdown(text));
        const single = parsed.length === 1 && parsed[0].type === 'p' && text.indexOf('\n') < 0;
        if (!parsed.length) return;
        if (single || (parsed.length === 1 && parsed[0].type === 'p')) { document.execCommand('insertHTML', false, MD.inlineToHtml(parsed[0].text)); return; }
        pushUndo(true);
        const c = contentOf(be);
        const empty = isEmptyEl(c);
        let at = index;
        if (empty) { blocks.splice(index, 1, ...parsed); } else blocks.splice(index + 1, 0, ...parsed);
        renderAll();
        at = byId(parsed[parsed.length - 1].id);
        const last = blocks[at];
        if (last && last.type !== 'table') focusBlock(last.id, 'end');
        changed();
    }
    function onDrop(e) {
        const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (!f || !/\.(md|markdown|txt)$/i.test(f.name)) return;
        e.preventDefault();
        f.text().then((t) => { setMarkdown(t); if (opts.onFile) opts.onFile(t, f.name); });
    }
    const onDragover = (e) => { if (e.dataTransfer && [].indexOf.call(e.dataTransfer.types || [], 'Files') >= 0) e.preventDefault(); };
    const onCompStart = () => { composing = true; };
    const onCompEnd = (e) => { composing = false; const be = blockOf(e.target); if (be) handleEdit(be, null); };
    const onMouseDownFmt = (e) => { if (!e.target.closest('.pse-link-input')) e.preventDefault(); };
    function onFocusOut(e) { if (menuState && e.relatedTarget && menu.contains(e.relatedTarget)) return; }
    const onDocDown = (e) => { if (!menuState || menu.contains(e.target)) return; const be = e.target.closest && e.target.closest('.pse-b'); if (!be || be.dataset.id !== menuState.id) closeMenu(); };

    root.addEventListener('input', onInput);
    root.addEventListener('keydown', onKeydown);
    root.addEventListener('click', onClick);
    tabs.addEventListener('click', onClick);
    root.addEventListener('paste', onPaste);
    root.addEventListener('compositionstart', onCompStart);
    root.addEventListener('compositionend', onCompEnd);
    root.addEventListener('drop', onDrop);
    root.addEventListener('dragover', onDragover);
    root.addEventListener('focusout', onFocusOut);
    fmt.addEventListener('mousedown', onMouseDownFmt);
    menu.addEventListener('mousedown', (e) => e.preventDefault());
    document.addEventListener('selectionchange', onSelection);
    document.addEventListener('mousedown', onDocDown);

    /* ---------- init */
    const startMd = opts.markdown != null ? opts.markdown : raw.value;
    blocks = fromParsed(MD.parseMarkdown(startMd));
    if (!blocks.length) blocks.push(newBlock('p', ''));
    root.dataset.mode = 'visual';
    tabV.setAttribute('aria-selected', 'true'); tabR.setAttribute('aria-selected', 'false');
    raw.value = startMd;
    renderAll();

    return {
        root, canvas, raw,
        getMarkdown, setMarkdown, setMode,
        getMode: () => mode,
        blockCount: () => blocks.length,
        focus() { if (mode === 'raw') raw.focus(); else if (blocks[0]) focusBlock(blocks[0].id, 'start'); },
        isDirty: () => dirtyFlag,
        clearDirty() { dirtyFlag = false; },
        undo: () => doUndo(true), redo: () => doUndo(false),
        writeBackup,
        destroy() {
            destroyed = true;
            clearTimeout(burstT); clearTimeout(backupT); cancelAnimationFrame(rafSel);
            document.removeEventListener('selectionchange', onSelection);
            document.removeEventListener('mousedown', onDocDown);
            tabs.remove();
            if (opts.textarea) { raw.classList.remove('pse-raw'); container.parentNode && container.parentNode.insertBefore(raw, container.nextSibling); }
            root.remove();
        }
    };
}

/* --------------------------------------------------------------- read view */
function runsTo(parent, runs) {
    for (const r of runs || []) {
        let n;
        if (r.href) { n = el('a', 'pre-ext-link'); n.href = r.href; n.target = '_blank'; n.rel = 'noopener noreferrer'; n.textContent = r.text; }
        else if (r.strong) { n = el('strong'); n.textContent = r.text; }
        else if (r.em) { n = el('em'); n.textContent = r.text; }
        else if (r.code) { n = el('code'); n.textContent = r.text; }
        else n = document.createTextNode(r.text);
        parent.append(n);
    }
}
function blocksTo(parent, blocks) {
    for (const it of blocks || []) {
        let n;
        if (it.type === 'p') { n = el('p', 'pre-p'); runsTo(n, it.runs); }
        else if (it.type === 'ul') { n = el('ul', 'pre-ul'); for (const r of it.items || []) { const li = el('li'); runsTo(li, r); n.append(li); } }
        else if (it.type === 'li') { n = el('ul', 'pre-ul'); const li = el('li'); runsTo(li, it.runs); n.append(li); }
        else if (it.type === 'quote') { n = el('blockquote', 'pre-quote'); runsTo(n, it.runs); }
        else if (it.type === 'table') {
            n = el('div', 'pre-table-wrap'); const t = el('table', 'pre-table'), tb = el('tbody');
            for (const row of it.rows || []) { const tr = el('tr'); for (const cell of row) { const td = el('td'); td.textContent = cell; tr.append(td); } tb.append(tr); }
            t.append(tb); n.append(t);
        } else continue;
        parent.append(n);
    }
}
function nodeTo(parent, node) {
    if (node.is_toggle) {
        const d = el('details', 'pre-toggle' + (node.variant ? ' pre-toggle-' + node.variant : ''), {id: node.id});
        if (node.default_open) d.open = true;
        const s = el('summary'), t = el('span', 'pre-toggle-title');
        s.append(el('span', 'pre-chevron', {'aria-hidden': 'true'}), t); runsTo(t, node.heading_runs);
        const body = el('div', 'pre-toggle-body');
        blocksTo(body, node.blocks);
        for (const ch of node.children || []) nodeTo(body, ch);
        d.append(s, body); parent.append(d);
    } else {
        const sec = el('section', 'pre-group', {'aria-labelledby': node.id});
        const h = el('h2', 'pre-group-title', {id: node.id}); runsTo(h, node.heading_runs);
        sec.append(h); blocksTo(sec, node.blocks);
        for (const ch of node.children || []) nodeTo(sec, ch);
        parent.append(sec);
    }
}
/** Rebuild header text, jump pills, outline body and reference list inside #pre-read. */
function renderRead(read, s) {
    const head = read.querySelector('.pre-detail-head');
    if (head) {
        const eyebrowText = [s.semester_label, s.seminar_date, s.author].filter(Boolean).join(' · ');
        let eb = head.querySelector('.pre-eyebrow');
        if (eyebrowText) { if (!eb) { eb = el('p', 'pre-eyebrow'); head.prepend(eb); } eb.textContent = eyebrowText; } else if (eb) eb.remove();
        const title = head.querySelector('.pre-title'); if (title) title.textContent = s.title;
        let ed = head.querySelector('.pre-edition');
        if (s.edition_note) { if (!ed) { ed = el('p', 'pre-edition'); title.after(ed); } ed.textContent = s.edition_note; } else if (ed) ed.remove();
    }
    read.querySelectorAll('.pre-readbar,.pre-body,.pre-refs,.pre-draft-note').forEach((n) => n.remove());
    const outline = s.outline || [];
    if (s.is_published === false) {
        const note = el('p', 'pre-edition pre-draft-note'); note.textContent = '비공개(초안) 상태예요. 공개로 바꾸기 전에는 회원에게 보이지 않고, 새로고침하면 이 주소가 열리지 않아요.';
        read.append(note);
    }
    if (outline.length) {
        const bar = el('div', 'pre-readbar'), nav = el('nav', 'pre-jump', {'aria-label': '섹션 바로가기'});
        for (const n of outline) { const a = el('a', 'pre-jump-pill', {href: '#' + n.id}); a.textContent = n.heading; nav.append(a); }
        const all = el('button', 'pre-toggle-all', {type: 'button', id: 'pre-toggle-all', 'aria-pressed': 'false'}); all.textContent = '모두 펼치기';
        bar.append(nav, all);
        const body = el('div', 'pre-body');
        for (const n of outline) nodeTo(body, n);
        read.append(bar, body);
    }
    if ((s.references || []).length) {
        const refs = el('section', 'pre-refs', {'aria-label': '참고 링크 모음'}), h = el('h2'), ul = el('ul');
        h.textContent = '참고 링크 바로가기';
        for (const r of s.references) { const li = el('li'), a = el('a', 'pre-ext-link'); a.href = r.url; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = r.title; li.append(a); ul.append(li); }
        refs.append(h, ul); read.append(refs);
    }
}

/* ------------------------------------------------------------ inline editor */
function mountInline(detail, ctx) {
    const read = ctx.read, m = ctx.material;
    const state = {id: m.id || '', slug: m.slug, source: m.source, title: m.title, author: m.author || '', semester: m.semester || '',
        semester_label: m.semester_label || '', seminar_date: m.seminar_date || '', edition_note: m.edition_note || '',
        is_published: m.source === 'archive' ? true : m.is_published !== false, seminar_week_id: m.seminar_week_id || '',
        outline: null, references: null, saved: false};
    const wrap = el('div', 'pse-inline');
    const top = el('div', 'pse-top', {role: 'toolbar', 'aria-label': '편집 도구'});
    const pill = el('span', 'pse-pill', {role: 'status', 'aria-live': 'polite'});
    pill.textContent = '저장됨';
    const modeHost = el('div', 'pse-modehost');
    const pub = el('label', 'pse-pub');
    const pubBox = el('input', null, {type: 'checkbox'});
    pubBox.checked = state.is_published;
    const pubText = el('span'); pubText.textContent = '공개';
    pub.append(pubBox, pubText);
    if (state.source === 'archive') pub.hidden = true;
    const auto = el('label', 'pse-pub');
    const autoBox = el('input', null, {type: 'checkbox'}); autoBox.checked = true;
    const autoText = el('span'); autoText.textContent = '자동저장';
    auto.append(autoBox, autoText);
    const save = btn('pse-btn pse-primary', '저장 (Ctrl+S)', 'save');
    const exit = btn('pse-btn', '편집 종료', 'exit');
    top.append(pill, modeHost, auto, pub, save, exit);
    const title = el('input', 'pse-title', {type: 'text', 'aria-label': '도서 제목', placeholder: '도서 제목', maxlength: '300'});
    title.value = state.title;
    const meta = el('div', 'pse-meta');
    const field = (label, key, type, ph) => {
        const l = el('label', 'pse-f'); const t = el('span'); t.textContent = label;
        const i = el('input', null, {type: type || 'text', placeholder: ph || '', 'data-k': key}); i.value = state[key] || '';
        l.append(t, i); meta.append(l); return i;
    };
    const fields = [field('저자', 'author'), field('학기', 'semester_label', 'text', '2026년 2학기'), field('세미나 날짜', 'seminar_date', 'date'), field('판본·참고 메모', 'edition_note')];
    const notice = el('div', 'pse-notice'); notice.hidden = true;
    const host = el('div', 'pse-host');
    wrap.append(top, title, meta, notice, host);
    detail.classList.add('pre-editing');
    read.hidden = true;
    detail.insertBefore(wrap, read);

    const backupKey = 'pse:backup:' + state.slug;
    let ed = null, savedFlag = false;
    const payload = () => {
        const markdown_body = ed.getMarkdown();
        const t = title.value.trim();
        if (!t || !markdown_body.trim()) return null;
        const p = {material_id: state.id, slug: state.id ? '' : state.slug, title: t, markdown_body,
            is_published: state.source === 'archive' ? true : pubBox.checked};
        fields.forEach((f) => { p[f.dataset.k] = f.value.trim(); });
        // semester code is derived server-side from the label/date unless we know one
        p.semester = p.semester_label === state.semester_label ? state.semester : '';
        return p;
    };
    const ctl = createAutosave({
        getPayload: payload,
        initialHash: '',
        send: async (p) => {
            const r = await fetch(ctx.saveUrl, {method: 'POST', credentials: 'same-origin', headers: {'Content-Type': 'application/json', 'X-App-CSRF': ctx.csrf}, body: JSON.stringify(p)});
            if (!r.ok) throw new Error('save ' + r.status);
            return r.json();
        },
        onSaved: (res) => {
            Object.assign(state, {id: res.id, slug: res.slug || state.slug, title: res.title, author: res.author, semester: res.semester,
                semester_label: res.semester_label, seminar_date: res.seminar_date, edition_note: res.edition_note, is_published: res.is_published,
                updated_at: res.updated_at, outline: res.outline, references: res.references, saved: true});
            if (state.source === 'archive') state.source = 'db';
            savedFlag = true;
            try { localStorage.removeItem(backupKey); } catch (e) { /* ignore */ }
            if (ctx.onSaved) ctx.onSaved(state);
        },
        onStatus: (kind, text) => { if (pill.textContent !== text) pill.textContent = text; if (pill.dataset.k !== kind) pill.dataset.k = kind; }
    });
    const doSave = () => ctl.saveNow();
    ed = mount(host, {markdown: m.markdown_body || '', modeHost, backupKey, onChange: () => ctl.touch(), onSave: doSave});
    // baseline hash = untouched content, so opening and leaving never sends a request
    ctl.markClean(MD.hash(JSON.stringify(payload() || {})));
    pill.textContent = '저장됨'; pill.dataset.k = 'saved';
    const touch = () => ctl.touch();
    [title].concat(fields).forEach((f) => f.addEventListener('input', touch));
    pubBox.addEventListener('change', touch);
    autoBox.addEventListener('change', () => ctl.setEnabled(autoBox.checked));
    title.addEventListener('keydown', (e) => {
        if (e.key === 's' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); doSave(); }
        else if (e.key === 'Enter' && !isComposingKey(e)) { e.preventDefault(); ed.focus(); }
    });
    meta.addEventListener('keydown', (e) => { if (e.key === 's' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); doSave(); } });

    try {
        const b = JSON.parse(localStorage.getItem(backupKey) || 'null');
        if (b && b.md && b.md !== ed.getMarkdown() && (!m.updated_at || b.t > Date.parse(m.updated_at))) {
            notice.hidden = false;
            const t = el('span'); t.textContent = '저장하지 못한 이전 편집본이 브라우저에 남아 있어요.';
            const ok = btn('pse-btn', '복원', 'x'), no = btn('pse-btn', '버리기', 'x');
            ok.onclick = () => { ed.setMarkdown(b.md); notice.hidden = true; };
            no.onclick = () => { try { localStorage.removeItem(backupKey); } catch (e) { /* ignore */ } notice.hidden = true; };
            notice.append(t, ok, no);
        }
    } catch (e) { /* corrupt backup */ }

    const onBeforeUnload = (e) => { if (ctl.state.dirty) { ed.writeBackup(); e.preventDefault(); e.returnValue = ''; } };
    const onHide = () => { if (document.visibilityState === 'hidden' && ctl.state.dirty) { ed.writeBackup(); if (autoBox.checked) ctl.flush(); } };
    window.addEventListener('beforeunload', onBeforeUnload);
    document.addEventListener('visibilitychange', onHide);

    function teardown() {
        window.removeEventListener('beforeunload', onBeforeUnload);
        document.removeEventListener('visibilitychange', onHide);
        ctl.cancel(); ed.destroy(); wrap.remove();
        detail.classList.remove('pre-editing');
        read.hidden = false;
        if (savedFlag && state.outline) { renderRead(read, state); if (ctx.onRendered) ctx.onRendered(state); }
    }
    async function leave() {
        exit.disabled = true;
        const ok = await ctl.flush();
        exit.disabled = false;
        if (!ok && !confirm('저장하지 못했어요. 변경한 내용을 버리고 종료할까요?')) return false;
        teardown();
        if (ctx.onExit) ctx.onExit(state);
        return true;
    }
    wrap.addEventListener('click', (e) => {
        const t = e.target.closest('[data-act]');
        if (!t) return;
        if (t.dataset.act === 'save') doSave();
        else if (t.dataset.act === 'exit') leave();
    });
    ed.focus();
    return {state, editor: ed, autosave: ctl, save: doSave, leave, title};
}

window.PreSeminarEditor = {mount, createAutosave, mountInline, renderRead};
})();
