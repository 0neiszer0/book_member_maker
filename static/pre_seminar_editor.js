/* Notion-style block editor for pre-seminar materials. Vanilla JS, loaded lazily
 * (only after a staff user is about to edit) together with pre_seminar_md.js.
 *
 *   PreSeminarEditor.mount(container, {markdown, textarea, onChange, onSave, backupKey, modeHost, initialOpen})
 *   PreSeminarEditor.createAutosave({...})      debounced single-flight saver
 *   PreSeminarEditor.mountInline(detail, ctx)   /pre-seminar/<slug> click-to-edit on the reading page
 *   PreSeminarEditor.renderRead(detail, state)  rebuild the read view from a saved outline
 *
 * Performance rules: one delegated listener per event on the root, one shared gutter
 * (the + / drag handle follows the pointer), only the edited block's model is refreshed
 * on input, structural refreshes (depth / collapse) run on block operations only and
 * Markdown is serialized on demand.
 */
(function () {
'use strict';
const MD = window.PreSeminarMD;
if (!MD) throw new Error('PreSeminarMD must load before PreSeminarEditor');

const TEXT_TYPES = {p: 1, h1: 1, h2: 1, h3: 1, li: 1, quote: 1, todo: 1, callout: 1};
const MENU_ITEMS = [
    {k: 'h1', ico: 'H1', label: '큰 단락', hint: '큰 구분 제목 (#)', keys: 'h1 큰 단락 # 제목'},
    {k: 'h2', ico: '▸', label: '토글', hint: '접고 펼치는 제목 (##)', keys: 'h2 toggle 토글 ## 제목'},
    {k: 'h3', ico: '▸', label: '하위 토글', hint: '토글 안의 하위 제목 (###)', keys: 'h3 sub 하위 ### 제목'},
    {k: 'p', ico: 'T', label: '본문', hint: '일반 문단', keys: 'p text 본문 문단'},
    {k: 'li', ico: '•', label: '글머리 목록', hint: '점 목록 (-)', keys: 'ul list bullet 글머리 목록 -'},
    {k: 'ol', ico: '1.', label: '번호 목록', hint: '번호 목록 (1.)', keys: 'ol number 번호 목록 1.'},
    {k: 'quote', ico: '❝', label: '인용문', hint: '인용 (>)', keys: 'quote 인용 >'},
    {k: 'table', ico: '⊞', label: '표', hint: '행·열 표', keys: 'table 표 | 테이블'},
    {k: 'todo', ico: '☑', label: '할 일', hint: '체크리스트 ([] )', keys: 'todo 할일 할 일 체크리스트 체크박스 checkbox []'},
    {k: 'callout', ico: 'i', label: '콜아웃', hint: '정보·팁·주의 강조 상자', keys: 'callout 콜아웃 강조 박스 note tip warning'},
    {k: 'code', ico: '</>', label: '코드', hint: '코드·발췌 블록 (```)', keys: 'code 코드 발췌 ```'},
    {k: 'hr', ico: '―', label: '구분선', hint: '가로 구분선 (---)', keys: 'hr divider 구분선 --- 가로선'}
];
const ITEM_BY_KEY = MENU_ITEMS.reduce((m, it) => { m[it.k] = it; return m; }, {});
const TURN_ITEMS = ['p', 'h1', 'h2', 'h3', 'li', 'ol', 'todo', 'quote', 'callout', 'code'].map((k) => ITEM_BY_KEY[k]);
const PLACEHOLDER = {p: "내용을 입력하세요 · '/' 로 블록 추가", h1: '큰 단락 제목', h2: '토글 제목', h3: '하위 토글 제목', li: '목록 항목', quote: '인용문', todo: '할 일', callout: '강조할 내용'};
const TODO_SC = /^\[([ xX]?)\][\s ]/;
const HR_SC = /^(?:---|\*\*\*|___)[\s ]$/;
const CODE_SC = /^```([^\s`]*)[\s ]$/;
const CODE_ENTER = /^```([^\s`]*)$/;
const CALLOUT_KINDS = ['note', 'tip', 'warning'];
const CALLOUT_LABEL = {note: '정보', tip: '팁', warning: '주의'};
const CALLOUT_SVG = {
    note: '<circle cx="10" cy="10" r="7.5"/><path d="M10 9v5M10 6.2v.1"/>',
    tip: '<path d="M7.5 15.5h5M8 18h4M10 2.5a5 5 0 0 0-3 9c.6.5 1 1.2 1 2h4c0-.8.4-1.5 1-2a5 5 0 0 0-3-9z"/>',
    warning: '<path d="M10 3 2.5 16.5h15z"/><path d="M10 8.5v3.5M10 14.4v.1"/>'
};
const calloutSvg = (k) => '<svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">' + (CALLOUT_SVG[k] || CALLOUT_SVG.note) + '</svg>';
const SHORTCUT = /^(#{1,3}|[-*]|\d+\.|>)[  ]/;
const INLINE_SC = [
    {re: /\*\*([^*\n]+)\*\*$/, tag: 'strong', g: 1},
    {re: /(^|[^*])\*([^*\n]+)\*$/, tag: 'em', g: 2},
    {re: /(^|[^`])`([^`\n]+)`$/, tag: 'code', g: 2},
    {re: /~~([^~\n]+)~~$/, tag: 'del', g: 1}
];
const UNDO_LIMIT = 80;
const SVG_HANDLE = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false"><g fill="currentColor"><circle cx="6" cy="3.5" r="1.3"/><circle cx="10" cy="3.5" r="1.3"/><circle cx="6" cy="8" r="1.3"/><circle cx="10" cy="8" r="1.3"/><circle cx="6" cy="12.5" r="1.3"/><circle cx="10" cy="12.5" r="1.3"/></g></svg>';
const SVG_PLUS = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false"><path d="M8 3v10M3 8h10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
const PROP_ICONS = {
    author: '<circle cx="8" cy="5.5" r="2.5"/><path d="M3 13.5c.6-2.4 2.5-3.5 5-3.5s4.4 1.1 5 3.5"/>',
    semester_label: '<path d="M8 4.2C6.8 3.3 5 3 2.5 3v8.5c2.5 0 4.3.3 5.5 1.2 1.2-.9 3-1.2 5.5-1.2V3C11 3 9.2 3.3 8 4.2z"/><path d="M8 4.2v8.5"/>',
    seminar_date: '<rect x="2.5" y="3.5" width="11" height="10" rx="1.5"/><path d="M2.5 6.5h11M5.5 2v3M10.5 2v3"/>',
    edition_note: '<path d="M4 2.5h6l2.5 2.5v8.5H4z"/><path d="M6 8h4M6 10.5h4"/>',
    seminar_week_id: '<path d="M6.5 9.5a2.5 2.5 0 0 0 3.5 0l2.5-2.5a2.5 2.5 0 0 0-3.5-3.5L8 4.5"/><path d="M9.5 6.5a2.5 2.5 0 0 0-3.5 0L3.5 9a2.5 2.5 0 0 0 3.5 3.5L8 11.5"/>'
};
const PROP_LABEL = {author: '저자', semester_label: '학기', seminar_date: '세미나 날짜', edition_note: '판본 · 메모', seminar_week_id: '연결 세미나'};
const propIcon = (k) => '<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">' + PROP_ICONS[k] + '</svg>';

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
const iconBtn = (cls, svg, act, title) => {
    const b = el('button', cls, {type: 'button', 'data-act': act, 'aria-label': title, title});
    b.innerHTML = svg;
    return b;
};
const isComposingKey = (e) => e.isComposing || e.keyCode === 229;
const hhmmss = () => new Date().toLocaleTimeString('ko-KR', {hour12: false});
const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
const headLevel = (t) => /^h[123]$/.test(t) ? +t.charAt(1) : 9; // "hr" (divider) is not a heading
const isToggleType = (t) => t === 'h1' || t === 'h2' || t === 'h3';
const typeKey = (b) => b.type === 'li' ? (b.ordered ? 'ol' : 'li') : b.type;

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
    const stage = el('div', 'pse-stage');
    const canvas = el('div', 'pse-canvas');
    const gut = el('div', 'pse-gut', {'aria-label': '블록 도구'});
    const gutAdd = iconBtn('pse-gb', SVG_PLUS, 'add', '아래에 블록 추가 (Shift+클릭: 위에 추가)');
    const gutHandle = iconBtn('pse-gb pse-handle', SVG_HANDLE, 'handle', '끌어서 이동 · 클릭하면 메뉴');
    gut.append(gutAdd, gutHandle);
    const drop = el('div', 'pse-drop'); drop.hidden = true;
    stage.append(canvas, gut, drop);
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
    const cm = el('div', 'pse-cm', {role: 'menu', 'aria-label': '블록 메뉴'});
    cm.hidden = true;
    const ms = el('div', 'pse-ms', {role: 'toolbar', 'aria-label': '블록 도구'});
    ms.append(iconBtn('pse-mb', SVG_PLUS, 'add', '아래에 블록 추가'), btn('pse-mb', '↑', 'up', '위로 이동'), btn('pse-mb', '↓', 'down', '아래로 이동'),
        btn('pse-mb pse-mb-turn', '전환', 'turn', '블록 종류 바꾸기'), btn('pse-mb pse-mb-del', '×', 'del', '블록 삭제'));
    const fmt = el('div', 'pse-fmt', {role: 'toolbar', 'aria-label': '글자 서식'});
    fmt.hidden = true;
    const fmtButtons = el('div', 'pse-fmt-btns');
    const fb = (label, act, title, cls) => { const b = btn('pse-fb' + (cls ? ' ' + cls : ''), label, act, title); b.setAttribute('aria-pressed', 'false'); return b; };
    const fbTurn = btn('pse-fb pse-fb-turn', '전환 ▾', 'fmt-turn', '블록 종류 바꾸기');
    const fbBold = fb('B', 'fmt-bold', '굵게 (Ctrl+B)', 'pse-fb-b'), fbItalic = fb('I', 'fmt-italic', '기울임 (Ctrl+I)', 'pse-fb-i');
    const fbCode = fb('</>', 'fmt-code', '코드', 'pse-fb-c'), fbLink = fb('링크', 'fmt-link', '링크 (Ctrl+K)');
    const fbStrike = fb('S', 'fmt-strike', '취소선 (Ctrl+Shift+S)', 'pse-fb-s');
    fmtButtons.append(fbTurn, fbBold, fbItalic, fbStrike, fbCode, fbLink);
    const linkRow = el('div', 'pse-fmt-link');
    const linkInput = el('input', 'pse-link-input', {type: 'url', placeholder: 'https://', 'aria-label': '링크 주소', inputmode: 'url', autocomplete: 'off'});
    linkRow.append(linkInput, btn('pse-fb', '적용', 'fmt-link-ok'), btn('pse-fb', '해제', 'fmt-link-off'));
    linkRow.hidden = true;
    fmt.append(fmtButtons, linkRow);
    root.append(stage, menu, cm, fmt, ms);
    if (raw.parentNode !== root) root.append(raw);
    container.append(root);
    if (opts.modeHost) opts.modeHost.append(tabs); else root.prepend(tabs);

    let blocks = [], mode = 'visual', composing = false, menuState = null, cmState = null, savedRange = null;
    let undo = [], redo = [], burstT = 0, backupT = 0, dirtyFlag = false, rafSel = 0, destroyed = false;
    let gutId = '', focusId = '', drag = null;

    /* ---------- model helpers */
    const newBlock = (type, text, extra) => Object.assign({id: 'b' + (++uid), type, text: text || ''}, extra);
    const fromParsed = (list) => list.map((p) => p.type === 'table' ? {id: 'b' + (++uid), type: 'table', rows: p.rows} : Object.assign({id: 'b' + (++uid)}, p));
    const byId = (id) => { for (let i = 0; i < blocks.length; i++) if (blocks[i].id === id) return i; return -1; };
    const clean = () => blocks.map((b) => b.type === 'table' ? {type: 'table', rows: b.rows} : b.type === 'li' ? {type: 'li', text: b.text, ordered: !!b.ordered}
        : b.type === 'todo' ? {type: 'todo', text: b.text, checked: !!b.checked} : b.type === 'callout' ? {type: 'callout', text: b.text, kind: b.kind || 'note'}
        : b.type === 'code' ? {type: 'code', text: b.text, lang: b.lang || ''} : b.type === 'hr' ? {type: 'hr'} : {type: b.type, text: b.text});
    const serialize = () => MD.serializeMarkdown(clean());
    const getMarkdown = () => mode === 'raw' ? raw.value : serialize();
    const blockEl = (b) => canvas.querySelector('[data-id="' + b.id + '"]');
    const blockElById = (id) => id ? canvas.querySelector('[data-id="' + id + '"]') : null;
    const contentOf = (be) => be && be.querySelector('.pse-c');
    const blockOf = (node) => { const be = node && node.closest ? node.closest('.pse-b') : null; return be && canvas.contains(be) ? be : null; };
    /** a collapsed toggle travels with its hidden children; every other block is a unit of one */
    function unitSize(i) {
        const b = blocks[i];
        if (!b || !isToggleType(b.type) || b.open !== false) return 1;
        const lvl = headLevel(b.type);
        let n = 1;
        while (i + n < blocks.length && headLevel(blocks[i + n].type) > lvl) n++;
        return n;
    }

    /* ---------- DOM creation (one block at a time) */
    function createBlockEl(b) {
        const be = el('div', 'pse-b');
        be.dataset.id = b.id; be.dataset.t = b.type; be.dataset.depth = '0';
        if (b.type === 'table') { be.append(buildTable(b)); return be; }
        if (b.type === 'hr') {
            const w = el('div', 'pse-hrw', {tabindex: '0', role: 'separator', 'aria-label': '구분선 (Backspace로 삭제)', contenteditable: 'false'});
            w.append(el('hr', 'pre-hr'));
            be.append(w);
            return be;
        }
        if (b.type === 'code') {
            const lang = el('input', 'pse-lang', {type: 'text', placeholder: '언어', 'aria-label': '코드 언어', autocomplete: 'off', spellcheck: 'false', maxlength: '24'});
            lang.value = b.lang || '';
            const c = el('div', 'pse-c pse-code', {contenteditable: 'plaintext-only', role: 'textbox', 'aria-multiline': 'true', 'aria-label': '코드', spellcheck: 'false', 'data-ph': '코드를 입력하세요'});
            if (c.contentEditable !== 'plaintext-only') c.contentEditable = 'true';
            c.textContent = b.text || '';
            const wrap = el('div', 'pse-codebox');
            wrap.append(lang, c);
            be.append(wrap);
            return be;
        }
        const row = el('div', 'pse-row');
        if (isToggleType(b.type)) {
            const chev = btn('pse-chev', '', 'chev', '접기·펴기');
            chev.setAttribute('aria-expanded', b.open === false ? 'false' : 'true');
            row.append(chev);
        } else if (b.type === 'li') {
            row.append(el('span', 'pse-mark', {'aria-hidden': 'true'}));
            if (b.ordered) be.dataset.o = '1';
        } else if (b.type === 'todo') {
            const box = el('button', 'pse-todo', {type: 'button', role: 'checkbox', 'data-act': 'todo-toggle', 'aria-checked': b.checked ? 'true' : 'false', 'aria-label': '완료 표시'});
            row.append(box);
            if (b.checked) be.dataset.checked = '1';
        } else if (b.type === 'callout') {
            const k = CALLOUT_KINDS.indexOf(b.kind) >= 0 ? b.kind : 'note';
            be.dataset.kind = k;
            const ico = el('button', 'pse-coico', {type: 'button', 'data-act': 'callout-kind', 'aria-label': '콜아웃 종류: ' + CALLOUT_LABEL[k] + ' (눌러서 바꾸기)', title: '정보 → 팁 → 주의'});
            ico.innerHTML = calloutSvg(k);
            row.append(ico);
        }
        const c = el('div', 'pse-c', {contenteditable: 'true', role: 'textbox', 'aria-multiline': 'true', 'data-ph': PLACEHOLDER[b.type]});
        c.innerHTML = MD.inlineToHtml(b.text);
        row.append(c);
        be.append(row);
        if (isToggleType(b.type)) {
            const ph = btn('pse-ph', '비어 있는 토글입니다. 클릭해서 내용을 입력하세요', 'fill');
            be.append(ph);
        }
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
    function renderAll(focusId2) {
        const frag = document.createDocumentFragment();
        for (let i = 0; i < blocks.length; i++) frag.append(createBlockEl(blocks[i]));
        canvas.textContent = '';
        canvas.append(frag);
        refresh();
        hideGutter();
        if (focusId2) focusBlock(focusId2, 'start');
    }
    function replaceBlockEl(b, focusPos) {
        const old = blockEl(b), fresh = createBlockEl(b);
        old.replaceWith(fresh);
        refresh();
        if (focusPos != null) focusBlock(b.id, focusPos);
        return fresh;
    }
    /** depth (indent level), collapse visibility and the empty-toggle hint, recomputed on structural changes only */
    function refresh() {
        const els = new Map();
        for (let ch = canvas.firstElementChild; ch; ch = ch.nextElementSibling) els.set(ch.dataset.id, ch);
        // depth = number of enclosing headings, so it adapts: with "#" the major sections sit at 0 and everything
        // under them steps in; without "#" the "##" toggles are the top level (0), their children 1, "###" children 2.
        let hideLevel = 0;
        const stack = [];
        for (let i = 0; i < blocks.length; i++) {
            const b = blocks[i], t = b.type, lvl = headLevel(t);
            if (hideLevel && lvl <= hideLevel) hideLevel = 0;
            if (lvl < 9) { while (stack.length && stack[stack.length - 1] >= lvl) stack.pop(); }
            const depth = Math.min(stack.length, 3);
            if (lvl < 9) stack.push(lvl);
            const be = els.get(b.id);
            if (!be) continue;
            const d = String(depth);
            if (be.dataset.depth !== d) be.dataset.depth = d;
            be.classList.toggle('pse-hide', !!hideLevel);
            if (isToggleType(t)) {
                const next = blocks[i + 1];
                be.classList.toggle('pse-empty', b.open !== false && (!next || headLevel(next.type) <= lvl));
                be.classList.toggle('pse-closed', b.open === false);
                const ch = be.querySelector('.pse-chev');
                const ex = b.open === false ? 'false' : 'true';
                if (ch && ch.getAttribute('aria-expanded') !== ex) ch.setAttribute('aria-expanded', ex);
                if (!hideLevel && b.open === false) hideLevel = lvl;
            }
        }
    }
    const allOpen = () => { for (const b of blocks) if (isToggleType(b.type) && b.open === false) return false; return true; };
    function setAllOpen(open) {
        for (const b of blocks) if (isToggleType(b.type)) { if (open) delete b.open; else b.open = false; }
        refresh();
        if (opts.onOpenChange) opts.onOpenChange();
    }

    /* ---------- focus + caret */
    function focusBlock(id, pos, noScroll) {
        const be = canvas.querySelector('[data-id="' + id + '"]');
        if (!be) return;
        const c = contentOf(be) || be.querySelector('.pse-td') || be.querySelector('.pse-hrw');
        if (!c) return;
        if (be.classList.contains('pse-hide')) expandFor(byId(id));
        c.focus({preventScroll: !!noScroll});
        if (c.classList.contains('pse-hrw')) return;
        const sel = getSelection(), r = document.createRange();
        r.selectNodeContents(c);
        if (typeof pos === 'number') setCaretOffset(c, pos); else { r.collapse(pos === 'start'); sel.removeAllRanges(); sel.addRange(r); }
    }
    function expandFor(index) {
        let level = 9;
        for (let i = index - 1; i >= 0; i--) {
            const t = blocks[i].type;
            if (isToggleType(t) && headLevel(t) < level) { level = headLevel(t); if (blocks[i].open === false) delete blocks[i].open; }
        }
        refresh();
        if (opts.onOpenChange) opts.onOpenChange();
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
    const isEmptyEl = (c) => !c.textContent.replace(/[​\s]/g, '') && !c.querySelector('img');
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
        } else if (b.type === 'code') {
            const lang = be.querySelector('.pse-lang');
            b.text = contentOf(be).textContent.replace(/ /g, ' ').replace(/​/g, '');
            b.lang = lang ? lang.value.replace(/[`\s]/g, '') : '';
        } else if (b.type === 'hr') {
            return b;
        } else {
            const c = contentOf(be);
            b.text = MD.domToInline(c, {br: b.type === 'p' || b.type === 'callout' ? '\n' : ' '});
        }
        return b;
    }

    /* ---------- block operations */
    function insertAt(at, b, focusPos) {
        pushUndo(true);
        blocks.splice(at, 0, b);
        const fresh = createBlockEl(b), prevB = blocks[at - 1];
        const prevEl = prevB ? blockEl(prevB) : null;
        if (prevEl) prevEl.after(fresh); else canvas.prepend(fresh);
        refresh();
        if (focusPos) focusBlock(b.id, focusPos);
        changed();
        return b;
    }
    const insertAfter = (index, b, focusPos) => insertAt(index + 1, b, focusPos);
    function removeBlock(index, focusPrev) {
        pushUndo(true);
        const count = unitSize(index);
        const gone = blocks.splice(index, count);
        gone.forEach((g) => { const be = blockEl(g); if (be) be.remove(); });
        if (!blocks.length) { const p = newBlock('p', ''); blocks.push(p); canvas.append(createBlockEl(p)); refresh(); focusBlock(p.id, 'start'); }
        else if (focusPrev) { refresh(); const t = visibleNeighbour(index, -1) || blocks[Math.min(index, blocks.length - 1)]; focusBlock(t.id, 'end'); }
        refresh();
        hideGutter();
        changed();
    }
    function convert(index, type, extra) {
        const b = blocks[index];
        pushUndo(true);
        const wasText = !!TEXT_TYPES[b.type] || b.type === 'code';
        if (type === 'table') { b.type = 'table'; b.rows = [['항목', '내용'], ['', '']]; delete b.text; }
        else if (type === 'hr') { b.type = 'hr'; b.text = ''; delete b.rows; }
        else {
            if (!wasText) { b.text = ''; delete b.rows; }
            const keepKind = b.kind;
            b.type = type === 'ol' ? 'li' : type;
            b.ordered = type === 'ol';
            if (!isToggleType(b.type)) delete b.open;
            if (b.type !== 'todo') delete b.checked; else b.checked = !!b.checked;
            if (b.type === 'callout') b.kind = CALLOUT_KINDS.indexOf(keepKind) >= 0 ? keepKind : (extra && extra.kind) || 'note'; else delete b.kind;
            if (b.type === 'code') b.lang = (extra && extra.lang) || b.lang || ''; else delete b.lang;
        }
        if (extra && extra.text != null) b.text = extra.text;
        replaceBlockEl(b, b.type === 'table' || b.type === 'hr' ? 'start' : (extra && extra.caret != null && extra.caret >= 0 ? extra.caret : 'end'));
        changed();
    }
    function toggleTodo(index) {
        const b = blocks[index];
        if (!b || b.type !== 'todo') return;
        pushUndo(true);
        b.checked = !b.checked;
        const be = blockEl(b);
        if (b.checked) be.dataset.checked = '1'; else delete be.dataset.checked;
        const box = be.querySelector('.pse-todo');
        if (box) box.setAttribute('aria-checked', b.checked ? 'true' : 'false');
        changed();
    }
    function cycleCallout(index) {
        const b = blocks[index];
        if (!b || b.type !== 'callout') return;
        pushUndo(true);
        b.kind = CALLOUT_KINDS[(CALLOUT_KINDS.indexOf(b.kind) + 1) % CALLOUT_KINDS.length] || 'note';
        const be = blockEl(b), ico = be.querySelector('.pse-coico');
        be.dataset.kind = b.kind;
        if (ico) { ico.innerHTML = calloutSvg(b.kind); ico.setAttribute('aria-label', '콜아웃 종류: ' + CALLOUT_LABEL[b.kind] + ' (눌러서 바꾸기)'); }
        changed();
    }
    /** the current block becomes a divider and the caret lands in a fresh paragraph below it */
    function convertToDivider(index) {
        convert(index, 'hr');
        const nb = newBlock('p', '');
        blocks.splice(index + 1, 0, nb);
        blockEl(blocks[index]).after(createBlockEl(nb));
        refresh();
        focusBlock(nb.id, 'start');
        changed();
    }
    /** move blocks [from, from+count) so they end up before original index `slot` */
    function moveGroup(from, count, slot) {
        if (slot >= from && slot <= from + count) return -1;
        pushUndo(true);
        const grp = blocks.splice(from, count);
        const ins = slot > from ? slot - count : slot;
        blocks.splice(ins, 0, ...grp);
        const next = blocks[ins + count], nextEl = next ? blockEl(next) : null;
        grp.forEach((g) => { const e = blockEl(g); if (e) canvas.insertBefore(e, nextEl); });
        refresh();
        changed();
        return ins;
    }
    function moveUnit(index, dir) {
        const count = unitSize(index);
        let slot;
        if (dir < 0) { const p = visibleNeighbour(index, -1); if (!p) return; slot = byId(p.id); }
        else { const n = visibleNeighbour(index + count - 1, 1); if (!n) return; const ni = byId(n.id); slot = ni + unitSize(ni); }
        const ins = moveGroup(index, count, slot);
        if (ins < 0) return;
        const be = blockEl(blocks[ins]);
        const c = be && (contentOf(be) || be.querySelector('.pse-td'));
        if (c) c.focus({preventScroll: true});
        if (be && be.scrollIntoView) be.scrollIntoView({block: 'nearest'});
    }
    function duplicate(index) {
        const count = unitSize(index);
        pushUndo(true);
        const copies = blocks.slice(index, index + count).map((b) => Object.assign({}, b, {id: 'b' + (++uid)}, b.rows ? {rows: b.rows.map((r) => r.slice())} : null));
        blocks.splice(index + count, 0, ...copies);
        let ref = blockEl(blocks[index + count - 1]);
        copies.forEach((cp) => { const e = createBlockEl(cp); ref.after(e); ref = e; });
        refresh();
        focusBlock(copies[0].id, 'end');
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
        const brs = b.type === 'p' || b.type === 'callout' ? '\n' : ' ';
        const after = MD.domToInline(holder, {br: brs});
        pushUndo(true);
        b.text = MD.domToInline(c, {br: brs});
        if ((b.type === 'li' || b.type === 'todo' || b.type === 'callout') && !b.text.trim() && !after.trim()) { convert(index, 'p'); return; }
        if (!c.firstChild || isEmptyEl(c)) c.textContent = '';
        let at = index + 1, nb;
        if (isToggleType(b.type) && b.open === false) {
            // Collapsed toggle: skip its hidden children and start a sibling after the whole subtree.
            // (A plain paragraph there would be re-read as the toggle's last child, i.e. stay hidden.)
            at = index + unitSize(index);
            nb = newBlock(b.type, after);
        } else {
            const type = b.type === 'li' || b.type === 'todo' ? b.type : 'p';
            nb = newBlock(type, after, type === 'li' ? {ordered: !!b.ordered} : type === 'todo' ? {checked: false} : null);
        }
        blocks.splice(at, 0, nb);
        blockEl(blocks[at - 1]).after(createBlockEl(nb));
        refresh();
        focusBlock(nb.id, 'start');
        changed();
    }
    function backspaceAtStart(index, c) {
        const b = blocks[index];
        if (b.type === 'code') { if (!isEmptyEl(c)) return false; convert(index, 'p', {text: ''}); return true; }
        if (b.type !== 'p') { convert(index, 'p', {text: MD.domToInline(c, {br: b.type === 'callout' ? '\n' : ' '})}); return true; }
        const prev = blocks[index - 1];
        if (!prev) return false;
        const prevEl = blockEl(prev);
        if (prevEl.classList.contains('pse-hide')) return false;
        if (prev.type === 'hr') { removeBlock(index - 1, false); focusBlock(b.id, 'start'); return true; }
        if (prev.type === 'code') { if (isEmptyEl(c)) { removeBlock(index, false); focusBlock(prev.id, 'end'); return true; } return false; }
        if (prev.type === 'table') { if (isEmptyEl(c)) { removeBlock(index, false); const te = blockEl(prev).querySelectorAll('.pse-td'); te[te.length - 1].focus(); return true; } return false; }
        pushUndo(true);
        const joinAt = prev.text.length;
        syncModel(blockEl(b));
        if (b.text) { prev.text = prev.text + b.text; const pc = contentOf(prevEl); pc.innerHTML = MD.inlineToHtml(prev.text); }
        blocks.splice(index, 1); blockEl(b).remove();
        refresh();
        const pc = contentOf(prevEl);
        pc.focus();
        setCaretOffset(pc, plainLength(prev.text, joinAt));
        changed();
        return true;
    }
    // caret offsets are measured in rendered characters, markdown markers are not rendered
    const plainLength = (md, upto) => MD.stripInline(md.slice(0, upto)).length;

    /* ---------- inline markdown shortcuts: **bold** *italic* `code` + space */
    function inlineShortcut(c, e) {
        if (!e || e.inputType !== 'insertText' || (e.data !== ' ' && e.data !== ' ')) return false;
        const sel = getSelection();
        if (!sel.rangeCount || !sel.isCollapsed) return false;
        const r = sel.getRangeAt(0), node = r.startContainer;
        if (node.nodeType !== 3 || !c.contains(node)) return false;
        if (node.parentElement && node.parentElement.closest('strong,em,code,a,b,i,del,s,strike')) return false;
        const upto = node.nodeValue.slice(0, r.startOffset);
        if (!/[  ]$/.test(upto)) return false;
        const body = upto.slice(0, -1);
        for (let i = 0; i < INLINE_SC.length; i++) {
            const sc = INLINE_SC[i], m = sc.re.exec(body);
            if (!m) continue;
            const inner = m[sc.g];
            if (!/^\S(?:[\s\S]*\S)?$/.test(inner)) continue;
            const start = body.length - m[0].length + (sc.g === 2 ? m[1].length : 0);
            const node2 = document.createElement(sc.tag);
            node2.textContent = inner;
            const rest = node.nodeValue.slice(r.startOffset);
            const space = document.createTextNode(' ' + rest);
            node.nodeValue = node.nodeValue.slice(0, start);
            node.after(node2, space);
            if (!node.nodeValue) node.remove();
            const nr = document.createRange();
            nr.setStart(space, 1); nr.collapse(true);
            sel.removeAllRanges(); sel.addRange(nr);
            return true;
        }
        return false;
    }

    /* ---------- slash menu */
    function openMenu(be, slash) {
        closeCm();
        menuState = {id: be.dataset.id, index: 0, items: MENU_ITEMS, slash};
        positionMenu(be);
        renderMenu('');
        menu.hidden = false;
    }
    function positionMenu(be) {
        const r = be.getBoundingClientRect(), rr = root.getBoundingClientRect();
        const below = innerHeight - r.bottom > 320 || r.top < 320;
        menu.style.left = Math.max(0, Math.min(r.left - rr.left + 48, rr.width - 292)) + 'px';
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
            const ic = el('span', 'pse-ico'); ic.textContent = m.ico;
            const tx = el('span', 'pse-mt');
            const s = el('span', 'pse-ml'); s.textContent = m.label;
            const h = el('span', 'pse-mh'); h.textContent = m.hint;
            tx.append(s, h); o.append(ic, tx); menu.append(o);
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
        if (k === 'hr') convertToDivider(index); else convert(index, k);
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

    /* ---------- shared left gutter (+ and drag handle) */
    function placeGutter(be) {
        if (drag && drag.active) return;
        gutId = be.dataset.id;
        const sr = stage.getBoundingClientRect();
        const row = be.querySelector('.pse-row,.pse-tw') || be;
        const rr = row.getBoundingClientRect();
        const h = Math.min(rr.height, 36);
        gut.style.top = Math.max(0, rr.top - sr.top + (h - 26) / 2) + 'px';
        gut.dataset.on = '1';
    }
    function hideGutter() { delete gut.dataset.on; }
    function onOver(e) {
        if (drag && drag.active) return;
        if (gut.contains(e.target)) return;
        const be = blockOf(e.target);
        if (be && !be.classList.contains('pse-hide') && (be.dataset.id !== gutId || gut.dataset.on !== '1')) placeGutter(be);
    }
    function onRootLeave() {
        if (drag && drag.active) return;
        const f = blockOf(document.activeElement);
        if (f && !f.classList.contains('pse-hide')) placeGutter(f); else hideGutter();
    }
    function onFocusIn(e) {
        const be = blockOf(e.target);
        if (be) { focusId = be.dataset.id; root.dataset.focus = '1'; if (!gut.contains(e.target)) placeGutter(be); }
        else if (!ms.contains(e.target) && !gut.contains(e.target) && !cm.contains(e.target) && !fmt.contains(e.target) && !menu.contains(e.target)) { delete root.dataset.focus; }
    }
    function onFocusOut(e) {
        const next = e.relatedTarget;
        if (!next || !root.contains(next)) { setTimeout(() => { if (!destroyed && !root.contains(document.activeElement)) delete root.dataset.focus; }, 0); }
    }

    /* ---------- block context menu + "turn into" */
    function openCm(be, anchor, turnOnly) {
        closeMenu(); closeCm();
        const b = blocks[byId(be.dataset.id)];
        if (!b) return;
        cmState = {id: b.id, turnOnly: !!turnOnly};
        cm.textContent = '';
        const cur = typeKey(b);
        if (b.type !== 'table' || !turnOnly) {
            const h = el('div', 'pse-cm-h'); h.textContent = '전환'; cm.append(h);
            const grid = el('div', 'pse-cm-turn');
            TURN_ITEMS.forEach((t) => {
                const o = el('button', 'pse-cm-t', {type: 'button', role: 'menuitem', 'data-act': 'cm-turn', 'data-k': t.k, 'aria-pressed': t.k === cur ? 'true' : 'false'});
                const ic = el('span', 'pse-ico'); ic.textContent = t.ico;
                const s = el('span'); s.textContent = t.label;
                o.append(ic, s); grid.append(o);
            });
            cm.append(grid);
        }
        if (!turnOnly) {
            cm.append(el('div', 'pse-cm-sep'));
            const item = (label, act, hint, cls) => {
                const o = el('button', 'pse-cm-i' + (cls ? ' ' + cls : ''), {type: 'button', role: 'menuitem', 'data-act': act});
                const s = el('span'); s.textContent = label; o.append(s);
                if (hint) { const k = el('kbd'); k.textContent = hint; o.append(k); }
                cm.append(o);
            };
            item('복제', 'cm-dup', 'Ctrl+D');
            item('위로 이동', 'cm-up', 'Alt+↑');
            item('아래로 이동', 'cm-down', 'Alt+↓');
            cm.append(el('div', 'pse-cm-sep'));
            item('삭제', 'cm-del', 'Del', 'pse-cm-danger');
        }
        cm.hidden = false;
        const rr = root.getBoundingClientRect(), w = cm.offsetWidth, h = cm.offsetHeight;
        let left = anchor.left - rr.left, top = anchor.bottom - rr.top + 4;
        if (anchor.bottom + h + 8 > innerHeight && anchor.top - h - 8 > 0) top = anchor.top - rr.top - h - 4;
        left = Math.max(0, Math.min(left, rr.width - w));
        cm.style.left = left + 'px'; cm.style.top = top + 'px';
        const first = cm.querySelector('button');
        if (first && !turnOnly) first.focus({preventScroll: true});
    }
    function closeCm(refocus) {
        if (cm.hidden) { cmState = null; return; }
        const id = cmState && cmState.id;
        cm.hidden = true; cmState = null;
        if (refocus && id) { const be = blockElById(id); const c = be && (contentOf(be) || be.querySelector('.pse-td')); if (c) c.focus({preventScroll: true}); }
    }
    function cmKey(e) {
        if (e.key === 'Escape') { e.preventDefault(); closeCm(true); return; }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            e.preventDefault();
            const list = [].slice.call(cm.querySelectorAll('button')), i = list.indexOf(document.activeElement);
            const step = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : -1;
            list[(i + step + list.length) % list.length].focus();
        }
    }
    function cmAct(act, k) {
        const id = cmState && cmState.id;
        closeCm(false);
        const index = byId(id);
        if (index < 0) return;
        if (act === 'cm-turn') convert(index, k);
        else if (act === 'cm-dup') duplicate(index);
        else if (act === 'cm-up') moveUnit(index, -1);
        else if (act === 'cm-down') moveUnit(index, 1);
        else if (act === 'cm-del') removeBlock(index, true);
    }

    /* ---------- pointer drag & drop from the ⋮⋮ handle */
    function onPointerDown(e) {
        const h = e.target.closest ? e.target.closest('.pse-handle') : null;
        if (!h || (e.pointerType === 'mouse' && e.button !== 0)) return;
        if (!gutId) return;
        drag = {id: gutId, sx: e.clientX, sy: e.clientY, x: e.clientX, y: e.clientY, active: false, slot: -1, raf: 0, pid: e.pointerId};
        try { h.setPointerCapture(e.pointerId); } catch (err) { /* synthetic pointers */ }
        document.addEventListener('pointermove', onDragMove);
        document.addEventListener('pointerup', onDragEnd);
        document.addEventListener('pointercancel', onDragEnd);
    }
    function dragStart() {
        const from = byId(drag.id);
        if (from < 0) { endDrag(); return; }
        drag.active = true;
        drag.from = from; drag.count = unitSize(from);
        closeCm(false); closeMenu(); fmt.hidden = true;
        hideGutter();
        root.classList.add('pse-dragging');
        for (let i = from; i < from + drag.count; i++) { const e = blockEl(blocks[i]); if (e) e.classList.add('pse-drag-src'); }
        dragLoop();
    }
    function dragSlot() {
        let best = blocks.length, line = null;
        const sr = stage.getBoundingClientRect();
        for (let i = 0; i < blocks.length; i++) {
            if (i >= drag.from && i < drag.from + drag.count) continue;
            const be = blockEl(blocks[i]);
            if (!be || be.classList.contains('pse-hide')) continue;
            const r = be.getBoundingClientRect();
            if (drag.y < r.top + r.height / 2) { best = i; line = {y: r.top - sr.top, be}; break; }
            line = {y: r.bottom - sr.top, be, after: true};
        }
        return {slot: best, line};
    }
    function dragPaint() {
        const s = dragSlot();
        drag.slot = s.slot;
        if (!s.line) { drop.hidden = true; return; }
        const row = s.line.be.querySelector('.pse-row,.pse-tw') || s.line.be, rr = row.getBoundingClientRect(), sr = stage.getBoundingClientRect();
        drop.hidden = false;
        drop.style.top = (s.line.y - 1) + 'px';
        drop.style.left = (rr.left - sr.left) + 'px';
        drop.style.width = Math.max(40, sr.right - rr.left) + 'px';
    }
    function dragLoop() {
        if (!drag || !drag.active) return;
        const edge = 56;
        if (drag.y < edge) scrollBy(0, -Math.ceil((edge - drag.y) / 4));
        else if (drag.y > innerHeight - edge) scrollBy(0, Math.ceil((drag.y - (innerHeight - edge)) / 4));
        dragPaint();
        drag.raf = requestAnimationFrame(dragLoop);
    }
    function onDragMove(e) {
        if (!drag) return;
        drag.x = e.clientX; drag.y = e.clientY;
        if (!drag.active && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) > 5) dragStart();
        if (drag.active) e.preventDefault();
    }
    function endDrag() {
        document.removeEventListener('pointermove', onDragMove);
        document.removeEventListener('pointerup', onDragEnd);
        document.removeEventListener('pointercancel', onDragEnd);
        if (drag && drag.raf) cancelAnimationFrame(drag.raf);
        root.classList.remove('pse-dragging');
        canvas.querySelectorAll('.pse-drag-src').forEach((n) => n.classList.remove('pse-drag-src'));
        drop.hidden = true;
        drag = null;
    }
    function onDragEnd(e) {
        if (!drag) return;
        const d = drag, wasActive = d.active;
        if (wasActive) { drag.y = e.clientY; dragPaint(); }
        const slot = d.slot, from = d.from, count = d.count;
        endDrag();
        if (wasActive && e.type === 'pointerup') {
            if (slot >= 0) { const ins = moveGroup(from, count, slot); if (ins >= 0) { const be = blockEl(blocks[ins]); if (be) placeGutter(be); } }
        } else if (!wasActive && e.type === 'pointerup') {
            const be = blockElById(d.id);
            if (cmState && cmState.id === d.id && !cmState.turnOnly) closeCm(false);
            else if (be) openCm(be, gutHandle.getBoundingClientRect(), false);
        }
    }

    /* ---------- floating format bar */
    function selectionInEditor() {
        const sel = getSelection();
        if (!sel.rangeCount || sel.isCollapsed) return null;
        const r = sel.getRangeAt(0), c = r.commonAncestorContainer;
        const host = (c.nodeType === 1 ? c : c.parentElement);
        const content = host && host.closest('.pse-c');
        return content && canvas.contains(content) && !content.classList.contains('pse-code') ? {range: r, content} : null;
    }
    function fmtState(s) {
        const host = s.range.commonAncestorContainer.nodeType === 1 ? s.range.commonAncestorContainer : s.range.commonAncestorContainer.parentElement;
        let bold = false, italic = false, strike = false;
        try { bold = document.queryCommandState('bold'); italic = document.queryCommandState('italic'); strike = document.queryCommandState('strikeThrough'); } catch (e) { /* unsupported */ }
        const set = (b, v) => { const x = v ? 'true' : 'false'; if (b.getAttribute('aria-pressed') !== x) b.setAttribute('aria-pressed', x); };
        set(fbBold, bold); set(fbItalic, italic); set(fbStrike, strike);
        set(fbCode, !!(host && host.closest('code'))); set(fbLink, !!(host && host.closest('a')));
    }
    function updateFmt() {
        rafSel = 0;
        if (destroyed || mode !== 'visual') return;
        if (!linkRow.hidden && document.activeElement === linkInput) return;
        const s = selectionInEditor();
        if (!s) { if (linkRow.hidden && cm.hidden) fmt.hidden = true; return; }
        const r = s.range.getBoundingClientRect(), rr = root.getBoundingClientRect();
        if (!r.width && !r.height) { fmt.hidden = true; return; }
        fmt.hidden = false;
        fmtState(s);
        const w = fmt.offsetWidth || 260;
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
        } else document.execCommand(kind === 'strike' ? 'strikeThrough' : kind, false, null);
        onSelection();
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
    function closeLink(restoreSel) {
        linkRow.hidden = true; fmtButtons.hidden = false;
        if (restoreSel && savedRange) { const sel = getSelection(); sel.removeAllRanges(); sel.addRange(savedRange); }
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
        closeMenu(); closeCm(false); fmt.hidden = true; hideGutter();
        if (next === 'raw') {
            raw.value = serialize();
            mode = 'raw';
        } else {
            const keep = blocks.filter((b) => b.open === false).map((b) => norm(MD.stripInline(b.text)));
            blocks = fromParsed(MD.parseMarkdown(raw.value));
            if (!blocks.length) blocks.push(newBlock('p', ''));
            if (keep.length) blocks.forEach((b) => { if (isToggleType(b.type) && keep.indexOf(norm(MD.stripInline(b.text))) >= 0) b.open = false; });
            mode = 'visual';
            renderAll();
        }
        root.dataset.mode = mode;
        tabV.setAttribute('aria-selected', mode === 'visual' ? 'true' : 'false');
        tabR.setAttribute('aria-selected', mode === 'raw' ? 'true' : 'false');
        if (mode === 'raw') raw.focus({preventScroll: true});
        undo = []; redo = [];
        if (opts.onMode) opts.onMode(mode);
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
        hideGutter();
        handleEdit(be, e);
    }
    function handleEdit(be, e) {
        const index = byId(be.dataset.id), b = blocks[index];
        if (!b) return;
        pushUndo(false);
        if (b.type === 'table' || b.type === 'code') { syncModel(be); changed(); return; }
        const c = contentOf(be);
        if ((b.type === 'p' || b.type === 'li') && (!e || !e.inputType || e.inputType === 'insertText')) {
            const text = c.textContent.replace(/ /g, ' ');
            const td = TODO_SC.exec(text);
            if (td && caretOffset(c) === td[0].length) {
                c.textContent = text.slice(td[0].length);
                b.text = MD.domToInline(c);
                b.checked = td[1].toLowerCase() === 'x';
                convert(index, 'todo', {text: b.text, caret: 0});
                return;
            }
            if (b.type === 'p' && HR_SC.test(text) && caretOffset(c) === text.length) { convertToDivider(index); return; }
            const cd = b.type === 'p' ? CODE_SC.exec(text) : null;
            if (cd && caretOffset(c) === text.length) { convert(index, 'code', {text: '', lang: cd[1]}); return; }
        }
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
        inlineShortcut(c, e);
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
            if (k === 's' && e.shiftKey && mode !== 'raw') { e.preventDefault(); if (blockOf(e.target) && !e.target.closest('.pse-code')) format('strike'); return; }
            if (k === 's') { e.preventDefault(); if (opts.onSave) opts.onSave(); return; }
            if (mode === 'raw') return;
            if (k === 'z') { e.preventDefault(); doUndo(!e.shiftKey); return; }
            if (k === 'y') { e.preventDefault(); doUndo(false); return; }
            if (k === 'b' || k === 'i') { e.preventDefault(); if (selectionInEditor() || blockOf(e.target)) document.execCommand(k === 'b' ? 'bold' : 'italic'); return; }
            if (k === 'k') { e.preventDefault(); openLink(); return; }
            if (k === 'd') {
                const be = blockOf(e.target);
                if (be) { e.preventDefault(); duplicate(byId(be.dataset.id)); return; }
            }
        }
        if (cmState && cm.contains(e.target)) { cmKey(e); return; }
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
        if (key === 'Escape') { fmt.hidden = true; closeCm(false); return; }
        if (e.altKey && (key === 'ArrowUp' || key === 'ArrowDown')) { e.preventDefault(); moveUnit(index, key === 'ArrowUp' ? -1 : 1); return; }
        if (key === 'Tab' && !mod && !e.altKey) {
            if (inCell) {
                const cells = [].slice.call(be.querySelectorAll('.pse-td')), i = cells.indexOf(e.target), n = cells[i + (e.shiftKey ? -1 : 1)];
                if (n) { e.preventDefault(); n.focus(); const r = document.createRange(); r.selectNodeContents(n); const s = getSelection(); s.removeAllRanges(); s.addRange(r); }
                return;
            }
            if (b.type === 'code') {
                if (e.target.classList.contains('pse-lang')) return;
                e.preventDefault();
                document.execCommand('insertText', false, '  ');
                return;
            }
            // headings cycle through all three levels: h1 -> Tab -> h2 -> Tab -> h3, and back with Shift+Tab
            const to = e.shiftKey ? {h3: 'h2', h2: 'h1'}[b.type] : {h1: 'h2', h2: 'h3'}[b.type];
            if (to) { e.preventDefault(); const c = contentOf(be); convert(index, to, {caret: c ? caretOffset(c) : null}); }
            return;
        }
        if (b.type === 'hr') {
            if (key === 'Backspace' || key === 'Delete') { e.preventDefault(); removeBlock(index, true); }
            else if (key === 'Enter') { e.preventDefault(); const nb = insertAt(index + 1, newBlock('p', ''), 'start'); if (nb) hideGutter(); }
            else if (key === 'ArrowUp' || key === 'ArrowDown') {
                const n = visibleNeighbour(index, key === 'ArrowUp' ? -1 : 1);
                if (n) { e.preventDefault(); if (n.type === 'table') { const cells = blockEl(n).querySelectorAll('.pse-td'); (key === 'ArrowUp' ? cells[cells.length - 1] : cells[0]).focus(); } else focusBlock(n.id, key === 'ArrowUp' ? 'end' : 'start'); }
            }
            return;
        }
        if (b.type === 'code' && e.target.classList.contains('pse-lang')) {
            if (key === 'Enter' || key === 'ArrowDown') { e.preventDefault(); focusBlock(b.id, 'start'); }
            return;
        }
        if (inCell) {
            if (key === 'Enter') { e.preventDefault(); const cells = [].slice.call(be.querySelectorAll('.pse-td')), i = cells.indexOf(e.target); (cells[i + 1] || cells[i]).focus(); }
            return;
        }
        const c = contentOf(be);
        if (!c) return;
        if (b.type === 'code') {
            if (key === 'Enter' && mod) {
                e.preventDefault();
                const n = blocks[index + 1];
                if (n && n.type !== 'table' && n.type !== 'hr' && !blockEl(n).classList.contains('pse-hide')) focusBlock(n.id, 'start'); else insertAt(index + 1, newBlock('p', ''), 'start');
            } else if (key === 'Backspace') {
                if (getSelection().isCollapsed && caretOffset(c) === 0 && backspaceAtStart(index, c)) e.preventDefault();
            } else if ((key === 'ArrowDown' || key === 'ArrowUp') && !e.shiftKey) {
                const up = key === 'ArrowUp';
                if (!atEdge(c, up)) return;
                const n = visibleNeighbour(index, up ? -1 : 1);
                if (n) {
                    e.preventDefault();
                    if (n.type === 'table') { const cells = blockEl(n).querySelectorAll('.pse-td'); (up ? cells[cells.length - 1] : cells[0]).focus(); } else focusBlock(n.id, up ? 'end' : 'start');
                } else if (!up) { e.preventDefault(); insertAt(index + 1, newBlock('p', ''), 'start'); }
            }
            return; // plain Enter / Shift+Enter keep their native "newline inside the block" behaviour
        }
        if (key === 'Enter' && mod && b.type === 'todo') { e.preventDefault(); toggleTodo(index); return; }
        if (key === 'Enter' && !e.shiftKey && b.type === 'p') {
            const text = c.textContent.replace(/ /g, ' ').trim();
            if (/^(?:---|\*\*\*|___)$/.test(text)) { e.preventDefault(); convertToDivider(index); return; }
            const cd = CODE_ENTER.exec(text);
            if (cd) { e.preventDefault(); convert(index, 'code', {text: '', lang: cd[1]}); return; }
        }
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
                let after = first.nextSibling; // insertNode at a text node's end leaves an empty text node behind
                while (after && after.nodeType === 3 && !after.nodeValue) { const gone = after; after = after.nextSibling; gone.remove(); }
                if (!after) first.after(el('br')); // a trailing <br> alone is not rendered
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
    function actTarget(t) {
        const inCanvas = blockOf(t);
        if (inCanvas) return inCanvas;
        if (gut.contains(t)) return blockElById(gutId);
        if (ms.contains(t)) return blockElById(focusId);
        if (fmt.contains(t)) { const s = selectionInEditor(); return s ? blockOf(s.content) : blockElById(focusId); }
        return null;
    }
    function onClick(e) {
        const t = e.target.closest ? e.target.closest('[data-act]') : null;
        if (!t) {
            if ((e.target === canvas || e.target === stage) && mode === 'visual') clickBelow(e);
            return;
        }
        if (!(root.contains(t) || tabs.contains(t))) return;
        const act = t.dataset.act;
        if (act === 'mode-visual') { setMode('visual'); return; }
        if (act === 'mode-raw') { setMode('raw'); return; }
        if (act === 'pick') { pick(t.dataset.k); return; }
        if (act.indexOf('cm-') === 0) { cmAct(act, t.dataset.k); return; }
        if (act === 'handle') return; // handled by pointer events
        if (act === 'fmt-turn') {
            const be = actTarget(t);
            if (be) openCm(be, fmt.getBoundingClientRect(), true);
            return;
        }
        if (act.indexOf('fmt-') === 0) {
            if (act === 'fmt-link') openLink(); else if (act === 'fmt-link-ok') applyLink(false); else if (act === 'fmt-link-off') applyLink(true); else format(act.slice(4));
            return;
        }
        const be = actTarget(t);
        if (!be) return;
        const index = byId(be.dataset.id), b = blocks[index];
        if (!b) return;
        if (act === 'up') moveUnit(index, -1);
        else if (act === 'down') moveUnit(index, 1);
        else if (act === 'del') removeBlock(index, true);
        else if (act === 'turn') openCm(be, t.getBoundingClientRect(), true);
        else if (act === 'todo-toggle') toggleTodo(index);
        else if (act === 'callout-kind') cycleCallout(index);
        else if (act === 'add') {
            const at = e.shiftKey ? index : index + unitSize(index);
            const collapsed = isToggleType(b.type) && b.open === false && !e.shiftKey;
            const nb = insertAt(at, newBlock(collapsed ? b.type : 'p', ''), 'start');
            openMenu(blockEl(nb), false);
        } else if (act === 'fill') {
            const nb = insertAt(index + 1, newBlock('p', ''), 'start');
            if (nb && opts.onOpenChange) opts.onOpenChange();
        } else if (act === 'chev') {
            if (b.open === false) delete b.open; else b.open = false;
            refresh();
            if (opts.onOpenChange) opts.onOpenChange();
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
    /** clicking the empty space below the last block puts the caret in a trailing empty paragraph (like Notion) */
    function clickBelow(e) {
        const last = blocks[blocks.length - 1], le = last && blockEl(last);
        if (!le || e.clientY < le.getBoundingClientRect().bottom) return;
        if (last.type === 'p' && !last.text.trim()) { focusBlock(last.id, 'start'); return; }
        insertAt(blocks.length, newBlock('p', ''), 'start');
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
    const onDocDown = (e) => {
        if (menuState && !menu.contains(e.target)) { const be = e.target.closest && e.target.closest('.pse-b'); if (!be || be.dataset.id !== menuState.id) closeMenu(); }
        if (cmState && !cm.contains(e.target) && !(e.target.closest && e.target.closest('.pse-handle,.pse-fb-turn,.pse-mb-turn'))) closeCm(false);
    };
    const vv = window.visualViewport;
    const onViewport = () => { if (vv && !destroyed) ms.style.bottom = Math.max(0, innerHeight - vv.height - vv.offsetTop) + 'px'; };

    root.addEventListener('input', onInput);
    root.addEventListener('keydown', onKeydown);
    root.addEventListener('click', onClick);
    tabs.addEventListener('click', onClick);
    root.addEventListener('paste', onPaste);
    root.addEventListener('compositionstart', onCompStart);
    root.addEventListener('compositionend', onCompEnd);
    root.addEventListener('drop', onDrop);
    root.addEventListener('dragover', onDragover);
    root.addEventListener('focusin', onFocusIn);
    root.addEventListener('focusout', onFocusOut);
    root.addEventListener('mouseover', onOver);
    root.addEventListener('mouseleave', onRootLeave);
    root.addEventListener('pointerdown', onPointerDown);
    fmt.addEventListener('mousedown', onMouseDownFmt);
    canvas.addEventListener('mousedown', (e) => { if (e.target.closest && e.target.closest('.pse-todo,.pse-coico')) e.preventDefault(); });
    menu.addEventListener('mousedown', (e) => e.preventDefault());
    ms.addEventListener('mousedown', (e) => e.preventDefault());
    cm.addEventListener('mousedown', (e) => { if (!cm.querySelector('.pse-cm-i')) e.preventDefault(); });
    document.addEventListener('selectionchange', onSelection);
    document.addEventListener('mousedown', onDocDown);
    if (vv) { vv.addEventListener('resize', onViewport); vv.addEventListener('scroll', onViewport); }

    /* ---------- init */
    const startMd = opts.markdown != null ? opts.markdown : raw.value;
    blocks = fromParsed(MD.parseMarkdown(startMd));
    if (!blocks.length) blocks.push(newBlock('p', ''));
    if (opts.initialOpen) opts.initialOpen(blocks);
    root.dataset.mode = 'visual';
    tabV.setAttribute('aria-selected', 'true'); tabR.setAttribute('aria-selected', 'false');
    raw.value = startMd;
    renderAll();

    const blockSummary = () => blocks.map((b) => ({type: b.type, text: b.text || '', open: b.open !== false, ordered: !!b.ordered}));
    return {
        root, canvas, raw,
        getMarkdown, setMarkdown, setMode,
        getMode: () => mode,
        blockCount: () => blocks.length,
        getBlocks: blockSummary,
        blockEl: (i) => blocks[i] ? blockEl(blocks[i]) : null,
        allOpen, setAllOpen,
        /** [{text, open}] for every ##/### block, in order (used to carry toggle state back to the read view) */
        getOpenStates: () => blocks.filter((b) => isToggleType(b.type)).map((b) => ({text: norm(MD.stripInline(b.text)), open: b.open !== false})),
        revealIndex(i) {
            const b = blocks[i]; if (!b) return;
            const be = blockEl(b);
            if (be && be.classList.contains('pse-hide')) expandFor(i);
            const e2 = blockEl(b); if (e2) e2.scrollIntoView({block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'});
        },
        focusIndex: () => { const be = blockOf(document.activeElement); return be ? byId(be.dataset.id) : -1; },
        caretAt(i, off) { const b = blocks[i]; if (b && b.type !== 'table') focusBlock(b.id, off >= 0 ? off : 'end', true); },
        cellAt(i, cell, off) {
            const be = blocks[i] && blockEl(blocks[i]); if (!be) return;
            const td = be.querySelectorAll('.pse-td')[Math.max(0, cell)]; if (!td) return;
            td.focus({preventScroll: true}); setCaretOffset(td, off >= 0 ? off : td.textContent.length);
        },
        focus(noScroll) { if (mode === 'raw') raw.focus({preventScroll: !!noScroll}); else if (blocks[0]) focusBlock(blocks[0].id, 'start', noScroll); },
        isDirty: () => dirtyFlag,
        clearDirty() { dirtyFlag = false; },
        undo: () => doUndo(true), redo: () => doUndo(false),
        writeBackup,
        destroy() {
            destroyed = true;
            endDrag();
            clearTimeout(burstT); clearTimeout(backupT); cancelAnimationFrame(rafSel);
            document.removeEventListener('selectionchange', onSelection);
            document.removeEventListener('mousedown', onDocDown);
            if (vv) { vv.removeEventListener('resize', onViewport); vv.removeEventListener('scroll', onViewport); }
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
        if (r.br) { parent.append(el('br')); continue; }
        if (r.href) { n = el('a', 'pre-ext-link'); n.href = r.href; n.target = '_blank'; n.rel = 'noopener noreferrer'; n.textContent = r.text; }
        else if (r.strong) { n = el('strong'); n.textContent = r.text; }
        else if (r.em) { n = el('em'); n.textContent = r.text; }
        else if (r.code) { n = el('code'); n.textContent = r.text; }
        else if (r['del']) { n = el('del'); n.textContent = r.text; }
        else n = document.createTextNode(r.text || '');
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
        else if (it.type === 'todo_list' || it.type === 'todo') {
            n = el('ul', 'pre-todo-list');
            for (const t of it.type === 'todo' ? [it] : it.items || []) {
                const li = el('li', 'pre-todo', {'data-checked': t.checked ? '1' : '0'}), tx = el('span', 'pre-todo-text');
                li.append(el('span', 'pre-check', {role: 'img', 'aria-label': t.checked ? '완료' : '미완료'}), tx); runsTo(tx, t.runs); n.append(li);
            }
        }
        else if (it.type === 'callout') {
            const k = CALLOUT_KINDS.indexOf(it.kind) >= 0 ? it.kind : 'note';
            n = el('div', 'pre-callout pre-callout-' + k, {role: 'note', 'aria-label': CALLOUT_LABEL[k]});
            const ico = el('span', 'pre-callout-ico', {'aria-hidden': 'true'}), body = el('div', 'pre-callout-body');
            ico.innerHTML = calloutSvg(k); runsTo(body, it.runs); n.append(ico, body);
        }
        else if (it.type === 'code') { n = el('pre', 'pre-code', {tabindex: '0'}); if (it.lang) n.dataset.lang = it.lang; const code = el('code'); code.textContent = it.text || ''; n.append(code); }
        else if (it.type === 'hr') n = el('hr', 'pre-hr');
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
/** Rebuild title, property rows, jump pills, outline body and reference list inside #pre-read. */
function renderRead(read, s) {
    const head = read.querySelector('.pre-detail-head');
    if (head) {
        head.querySelectorAll('.pre-eyebrow,.pre-edition').forEach((n) => n.remove());
        const title = head.querySelector('.pre-title'); if (title) title.textContent = s.title;
        const rows = ['author', 'semester_label', 'seminar_date', 'edition_note'].filter((k) => s[k]);
        let dl = head.querySelector('.pre-props');
        if (rows.length) {
            if (!dl) { dl = el('dl', 'pre-props', {'aria-label': '자료 정보'}); title.after(dl); }
            dl.textContent = '';
            rows.forEach((k) => {
                const row = el('div', 'pre-prop', {'data-k': k}), dt = el('dt'), dd = el('dd');
                dt.innerHTML = propIcon(k); dt.append(document.createTextNode(PROP_LABEL[k])); dd.textContent = s[k];
                row.append(dt, dd); dl.append(row);
            });
        } else if (dl) dl.remove();
    }
    read.querySelectorAll('.pre-readbar,.pre-body,.pre-refs,.pre-draft-note').forEach((n) => n.remove());
    const outline = s.outline || [];
    if (s.is_published === false) {
        const note = el('p', 'pre-draft-note'); note.textContent = '비공개(초안) 상태예요. 공개로 바꾸기 전에는 회원에게 보이지 않고, 새로고침하면 이 주소가 열리지 않아요.';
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

/* ------------------------------------------- read view <-> editor block mapping */
const READ_SEL = '.pre-group-title,.pre-toggle-title,.pre-p,.pre-ul li,.pre-todo,.pre-callout,.pre-code,.pre-quote,.pre-table';
function readKind(n) {
    const c = n.classList;
    return c.contains('pre-group-title') ? 'h' : c.contains('pre-toggle-title') ? 'h' : c.contains('pre-p') ? 'p' : c.contains('pre-quote') ? 'quote' : c.contains('pre-table') ? 'table'
        : c.contains('pre-todo') ? 'todo' : c.contains('pre-callout') ? 'callout' : c.contains('pre-code') ? 'code' : 'li';
}
/** For each editable element of the read view find the flat block it was rendered from (or -1). */
function alignRead(els, blocks) {
    const out = [];
    let j = 0;
    for (const n of els) {
        const kind = readKind(n), txt = kind === 'table' ? '' : norm(n.textContent);
        const ok = (b) => kind === 'h' ? /^h[1-3]$/.test(b.type) : b.type === kind;
        let hit = -1;
        for (let k = j; k < blocks.length; k++) { if (ok(blocks[k]) && (kind === 'table' || norm(kind === 'code' ? blocks[k].text : MD.stripInline(blocks[k].text)) === txt)) { hit = k; break; } }
        if (hit < 0) for (let k = j; k < blocks.length; k++) { if (ok(blocks[k])) { hit = k; break; } }
        out.push(hit);
        if (hit >= 0) j = hit + 1;
    }
    return out;
}
function captureRead(read, entry) {
    const els = [].slice.call(read.querySelectorAll(READ_SEL));
    const toggles = [].slice.call(read.querySelectorAll('details.pre-toggle')).map((d) => {
        const t = d.querySelector(':scope > summary .pre-toggle-title');
        return {text: norm(t ? t.textContent : ''), open: d.open};
    });
    const cap = {scrollY: entry.scrollY != null ? entry.scrollY : window.scrollY, els, toggles, kind: '', ord: -1, key: '', cell: -1, offset: entry.offset != null ? entry.offset : -1, anchorTop: null, anchor: ''};
    const hit = entry.target && read.contains(entry.target) ? entry.target : null;
    if (hit) {
        let node = hit;
        if (hit.matches('.pre-title')) { cap.kind = 'title'; cap.anchor = 'title'; }
        else if (hit.matches('.pre-prop')) { cap.kind = 'prop'; cap.key = hit.dataset.k; cap.anchor = 'prop'; }
        else {
            if (hit.tagName === 'TD') { node = hit.closest('.pre-table'); cap.cell = [].indexOf.call(node.querySelectorAll('td'), hit); }
            cap.ord = els.indexOf(node);
            if (cap.ord >= 0) { cap.kind = 'block'; cap.anchor = 'block'; }
        }
        cap.anchorTop = entry.top != null ? entry.top : hit.getBoundingClientRect().top;
        cap.anchorOrd = cap.ord;
    } else {
        // plain "편집하기": keep the first block that is on screen where it is
        for (let i = 0; i < els.length; i++) {
            const r = els[i].getBoundingClientRect();
            if (r.bottom > 8) { if (r.top < innerHeight) { cap.anchor = 'block'; cap.anchorOrd = i; cap.anchorTop = r.top; } break; }
        }
    }
    return cap;
}
function applyOpenToBlocks(blocks, toggles) {
    let t = 0;
    for (const b of blocks) {
        if (!isToggleType(b.type)) continue;
        const key = norm(MD.stripInline(b.text));
        for (let k = t; k < toggles.length; k++) {
            if (toggles[k].text === key) { if (!toggles[k].open) b.open = false; t = k + 1; break; }
        }
    }
}
function applyOpenToRead(read, states) {
    const list = [].slice.call(read.querySelectorAll('details.pre-toggle'));
    let t = 0;
    for (const s of states) {
        for (let k = t; k < list.length; k++) {
            const ti = list[k].querySelector(':scope > summary .pre-toggle-title');
            if (ti && norm(ti.textContent) === s.text) { list[k].open = s.open; t = k + 1; break; }
        }
    }
}

/* ------------------------------------------------------------ inline editor */
function mountInline(detail, ctx) {
    const read = ctx.read, m = ctx.material;
    const cap = captureRead(read, ctx.entry || {});
    const state = {id: m.id || '', slug: m.slug, source: m.source, title: m.title, author: m.author || '', semester: m.semester || '',
        semester_label: m.semester_label || '', seminar_date: m.seminar_date || '', edition_note: m.edition_note || '',
        is_published: m.source === 'archive' ? true : m.is_published !== false, seminar_week_id: m.seminar_week_id || '',
        outline: null, references: null, saved: false};
    let autoOn = true, pubOn = state.is_published;
    const wrap = el('div', 'pse-inline');

    /* quiet 40px top bar */
    const top = el('div', 'pse-top', {role: 'toolbar', 'aria-label': '편집 도구'});
    const status = el('button', 'pse-status', {type: 'button', 'data-act': 'save', title: '지금 저장 (Ctrl+S)', role: 'status', 'aria-live': 'polite', 'data-k': 'saved'});
    const dot = el('span', 'pse-dot', {'aria-hidden': 'true'});
    const statusText = el('span', 'pse-status-text'); statusText.textContent = '저장됨';
    status.append(dot, statusText);
    const toggleAll = btn('pse-tbtn', '모두 펼치기', 'toggle-all');
    const spacer = el('span', 'pse-sp');
    const modeBtn = btn('pse-tbtn', '마크다운', 'mode', '마크다운 원문으로 편집');
    modeBtn.setAttribute('aria-pressed', 'false');
    const more = el('div', 'pse-more');
    const moreBtn = btn('pse-tbtn pse-tbtn-ico', '···', 'more', '더보기');
    moreBtn.setAttribute('aria-haspopup', 'menu'); moreBtn.setAttribute('aria-expanded', 'false');
    const pop = el('div', 'pse-pop', {role: 'menu', 'aria-label': '편집 옵션'});
    pop.hidden = true;
    const popItem = (label, act, hint) => {
        const o = el('button', 'pse-pi', {type: 'button', role: act === 'auto' || act === 'publish' ? 'menuitemcheckbox' : 'menuitem', 'data-act': act});
        const s = el('span', 'pse-pl'); s.textContent = label; o.append(s);
        if (hint) { const h = el('span', 'pse-ph2'); h.textContent = hint; o.append(h); }
        pop.append(o); return o;
    };
    const autoItem = popItem('자동저장', 'auto', '켜짐');
    const pubItem = popItem('공개', 'publish', '끄면 비공개(초안)');
    if (state.source === 'archive') pubItem.hidden = true;
    popItem('수동 저장', 'save', 'Ctrl+S');
    if (ctx.adminUrl) { const a = el('a', 'pse-pi', {href: ctx.adminUrl, role: 'menuitem'}); const s = el('span', 'pse-pl'); s.textContent = '관리 페이지에서 열기'; a.append(s); pop.append(a); }
    more.append(moreBtn, pop);
    const exit = btn('pse-done', '완료', 'exit', '편집 끝내고 읽기 화면으로');
    top.append(status, toggleAll, spacer, modeBtn, more, exit);

    /* Notion-like title + borderless properties */
    const head = el('header', 'pse-head');
    const title = el('h1', 'pse-title', {contenteditable: 'plaintext-only', role: 'textbox', 'aria-label': '도서 제목', 'data-ph': '제목 없음', spellcheck: 'false'});
    if (title.contentEditable !== 'plaintext-only') title.contentEditable = 'true';
    title.textContent = state.title;
    const props = el('dl', 'pse-props', {'aria-label': '자료 정보'});
    const weekOpts = ctx.weekOptions || [], termOpts = ctx.termOptions || [];
    const weekById = {};
    weekOpts.forEach((w) => { weekById[w.id] = w; });
    const propRow = (key, control, extra) => {
        const row = el('div', 'pse-prop', {'data-k': key}), dt = el('dt'), dd = el('dd');
        dt.innerHTML = propIcon(key); dt.append(document.createTextNode(PROP_LABEL[key]));
        dd.append(control);
        if (extra) dd.append(extra);
        row.append(dt, dd);
        return row;
    };
    const textField = (key, type, ph) => {
        const i = el('input', 'pse-pin', {type: type || 'text', placeholder: ph || '비어 있음', 'data-k': key, 'aria-label': PROP_LABEL[key], autocomplete: 'off'});
        i.value = state[key] || '';
        return i;
    };
    /* 연결 세미나: every seminar week, grouped by term; picking one fills book / term / date (and author when blank) */
    const weekSel = el('select', 'pse-pin pse-sel', {'data-k': 'seminar_week_id', 'aria-label': PROP_LABEL.seminar_week_id});
    const none = el('option'); none.value = ''; none.textContent = '연결 안 함 (독립 자료)';
    weekSel.append(none);
    let group = null, groupKey = null;
    weekOpts.forEach((w) => {
        if (group === null || groupKey !== (w.term_id || '')) { group = el('optgroup'); group.label = w.term_name || '기타'; groupKey = w.term_id || ''; weekSel.append(group); }
        const o = el('option'); o.value = w.id; o.textContent = (w.meeting_date || w.week_start || '') + ' · ' + (w.book_title || '도서 미정');
        group.append(o);
    });
    if (state.seminar_week_id && !weekById[state.seminar_week_id]) { const o = el('option'); o.value = state.seminar_week_id; o.textContent = '연결된 세미나'; weekSel.append(o); }
    weekSel.value = state.seminar_week_id || '';
    const suggest = el('button', 'pse-suggest', {type: 'button', 'data-act': 'suggest'});
    const suggested = !state.seminar_week_id && ctx.suggestedWeekId && weekById[ctx.suggestedWeekId] ? weekById[ctx.suggestedWeekId] : null;
    if (suggested) suggest.textContent = '추천: ' + (suggested.meeting_date || '') + ' · ' + (suggested.book_title || '도서 미정') + ' 연결'; else suggest.hidden = true;
    /* 학기: one select backed by the DB terms + archive semesters (no more separate 코드 / 표시명) */
    const termSel = el('select', 'pse-pin pse-sel', {'data-k': 'semester', 'aria-label': PROP_LABEL.semester_label});
    const termCustom = el('input', 'pse-pin pse-custom', {type: 'text', placeholder: '2027년 1학기', 'aria-label': '학기 이름 직접 입력', autocomplete: 'off', 'data-k': 'semester_label'});
    const termNone = el('option'); termNone.value = ''; termNone.textContent = '비어 있음';
    termSel.append(termNone);
    const addTerm = (id, label) => { const o = el('option'); o.value = id; o.dataset.label = label || id; o.textContent = label || id; termSel.append(o); return o; };
    termOpts.forEach((t) => addTerm(t.id, t.label));
    if (state.semester && !termOpts.some((t) => t.id === state.semester)) addTerm(state.semester, state.semester_label || state.semester);
    const termOther = el('option'); termOther.value = '__custom__'; termOther.textContent = '직접 입력…';
    termSel.append(termOther);
    if (state.semester) termSel.value = state.semester;
    else if (state.semester_label) { termSel.value = '__custom__'; termCustom.value = state.semester_label; }
    termCustom.hidden = termSel.value !== '__custom__';
    const authorIn = textField('author'), dateIn = textField('seminar_date', 'date', 'YYYY-MM-DD'), noteIn = textField('edition_note');
    /* the link row first (picking a week fills the rows below it), then the read-view order */
    const rowOf = {author: propRow('author', authorIn), semester_label: propRow('semester_label', termSel, termCustom),
        seminar_date: propRow('seminar_date', dateIn), edition_note: propRow('edition_note', noteIn)};
    const weekRow = propRow('seminar_week_id', weekSel, suggest);
    props.append(weekRow);
    Object.keys(rowOf).forEach((k) => props.append(rowOf[k]));
    const optional = {author: authorIn, semester_label: termSel, seminar_date: dateIn, edition_note: noteIn};
    const filled = (k) => k === 'semester_label' ? !!termSel.value : !!optional[k].value.trim();
    const addProp = el('button', 'pse-addprop', {type: 'button', 'data-act': 'add-prop', title: '비어 있는 속성 보이기'});
    addProp.textContent = '+ 속성 추가';
    const syncRows = () => {
        let hiddenLeft = 0;
        Object.keys(optional).forEach((k) => { const on = filled(k) || rowOf[k].dataset.shown === '1'; rowOf[k].hidden = !on; if (!on) hiddenLeft++; });
        addProp.hidden = hiddenLeft === 0;
    };
    syncRows();
    const fields = [weekSel, authorIn, termSel, termCustom, dateIn, noteIn];
    const visibleFields = () => fields.filter((f) => !f.hidden && !f.closest('.pse-prop').hidden);
    let appliedAuthor = state.seminar_week_id && weekById[state.seminar_week_id] ? weekById[state.seminar_week_id].book_author || '' : '';
    function pickTerm(id, label) {
        if (!id) return;
        let o = [].find.call(termSel.options, (x) => x.value === id);
        if (!o) { o = el('option'); o.value = id; o.textContent = label || id; termSel.insertBefore(o, termOther); }
        if (!o.dataset.label) o.dataset.label = label || id;
        termSel.value = id; termCustom.hidden = true; rowOf.semester_label.dataset.shown = '1';
    }
    function applyWeek(id) {
        const w = weekById[id];
        if (!w) return;
        if (w.book_title && w.book_title !== '도서 미정') title.textContent = w.book_title;
        if (w.book_author && (!authorIn.value.trim() || authorIn.value === appliedAuthor)) { authorIn.value = w.book_author; appliedAuthor = w.book_author; rowOf.author.dataset.shown = '1'; }
        if (w.semester_code) pickTerm(w.semester_code, w.term_name);
        if (w.meeting_date) { dateIn.value = w.meeting_date; rowOf.seminar_date.dataset.shown = '1'; }
        suggest.hidden = true;
        syncRows();
    }
    /* typing a book title offers the seminar books (a native datalist cannot sit on a contenteditable heading) */
    const sug = el('div', 'pse-sug', {role: 'listbox', 'aria-label': '세미나 도서 제안'});
    sug.hidden = true;
    let sugIndex = -1, sugItems = [];
    const hideSug = () => { sug.hidden = true; sugIndex = -1; sugItems = []; };
    const paintSug = () => { [].forEach.call(sug.children, (o, i) => o.setAttribute('aria-selected', i === sugIndex ? 'true' : 'false')); };
    const showSug = () => {
        const q = norm(title.textContent).toLowerCase();
        const seen = {};
        sugItems = q ? weekOpts.filter((w) => { const t = norm(w.book_title).toLowerCase(); if (!t || t === q || t.indexOf(q) < 0 || seen[t]) return false; seen[t] = true; return true; }).slice(0, 6) : [];
        sugIndex = -1;
        if (!sugItems.length) { hideSug(); return; }
        sug.textContent = '';
        sugItems.forEach((w, i) => {
            const o = el('button', 'pse-sugi', {type: 'button', role: 'option', 'data-i': String(i), 'aria-selected': 'false'});
            const a = el('span', 'pse-sugt'), b = el('span', 'pse-sugm');
            a.textContent = w.book_title; b.textContent = [w.term_name, w.meeting_date].filter(Boolean).join(' · ');
            o.append(a, b); sug.append(o);
        });
        sug.hidden = false;
    };
    head.append(title, props, addProp, sug);
    const notice = el('div', 'pse-notice'); notice.hidden = true;
    const host = el('div', 'pse-host');
    const rule = el('div', 'pse-rule', {'aria-hidden': 'true'});
    const jump = el('div', 'pre-readbar'), jumpNav = el('nav', 'pre-jump', {'aria-label': '섹션 바로가기'});
    jump.append(jumpNav);
    wrap.append(head, top, rule, jump, notice, host);
    detail.classList.add('pre-editing');
    detail.insertBefore(wrap, read);
    read.hidden = true;

    const backupKey = 'pse:backup:' + state.slug;
    let ed = null, savedFlag = false;
    const getTitle = () => title.textContent.replace(/\s+/g, ' ').trim();
    const payload = () => {
        const markdown_body = ed.getMarkdown();
        const t = getTitle();
        if (!t || !markdown_body.trim()) return null;
        const p = {material_id: state.id, slug: state.id ? '' : state.slug, title: t, markdown_body,
            is_published: state.source === 'archive' ? true : pubOn,
            seminar_week_id: weekSel.value, author: authorIn.value.trim(), seminar_date: dateIn.value.trim(), edition_note: noteIn.value.trim()};
        if (termSel.value === '__custom__') { p.semester_label = termCustom.value.trim(); p.semester = ''; }  // the server derives the code
        else {
            const opt = termSel.selectedOptions[0];
            p.semester = termSel.value;
            p.semester_label = termSel.value && opt ? (opt.dataset.label || opt.textContent.trim()) : '';
        }
        return p;
    };
    const SHORT = {saved: '저장됨', saving: '저장 중…', dirty: '수정됨', error: '저장 실패 · 다시 시도', warn: '제목과 본문이 필요해요'};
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
                seminar_week_id: res.seminar_week_id != null ? res.seminar_week_id : state.seminar_week_id, linked_week: res.linked_week || null,
                updated_at: res.updated_at, outline: res.outline, references: res.references, saved: true});
            if (state.source === 'archive') state.source = 'db';
            savedFlag = true;
            try { localStorage.removeItem(backupKey); } catch (e) { /* ignore */ }
            if (ctx.onLinked) ctx.onLinked(res.linked_week || null);
            if (ctx.onSaved) ctx.onSaved(state);
        },
        onStatus: (kind, text) => {
            const label = SHORT[kind] || text;
            if (statusText.textContent !== label) statusText.textContent = label;
            if (status.dataset.k !== kind) status.dataset.k = kind;
            status.title = text + ' · 클릭하면 지금 저장 (Ctrl+S)';
        }
    });
    const doSave = () => ctl.saveNow();
    const syncToggleAll = () => {
        if (!ed) return;
        const open = ed.allOpen();
        toggleAll.textContent = open ? '모두 접기' : '모두 펼치기';
        toggleAll.setAttribute('aria-pressed', open ? 'true' : 'false');
    };
    const syncMode = (mode) => {
        const rawMode = mode === 'raw';
        modeBtn.setAttribute('aria-pressed', rawMode ? 'true' : 'false');
        modeBtn.title = rawMode ? '노션 편집으로 돌아가기' : '마크다운 원문으로 편집';
        toggleAll.disabled = rawMode;
        if (!rawMode) syncToggleAll();
    };
    let pillT = 0;
    const rebuildPills = () => {
        pillT = 0;
        if (!ed) return;
        const bl = ed.getBlocks(), lvl = bl.some((b) => b.type === 'h1') ? 'h1' : 'h2';
        jumpNav.textContent = '';
        bl.forEach((b, i) => {
            const t = norm(MD.stripInline(b.text));
            if (b.type !== lvl || !t) return;
            const a = el('a', 'pre-jump-pill', {href: '#', 'data-i': String(i)});
            a.textContent = t;
            jumpNav.append(a);
        });
        jump.hidden = !jumpNav.firstChild;
    };
    jumpNav.addEventListener('click', (e) => {
        const a = e.target.closest('a[data-i]');
        if (!a) return;
        e.preventDefault();
        const i = +a.dataset.i, b = ed.getBlocks()[i];
        if (b && norm(MD.stripInline(b.text)) === a.textContent) ed.revealIndex(i);
    });
    ed = mount(host, {markdown: m.markdown_body || '', modeHost: el('div'), backupKey, onSave: doSave,
        onChange: () => { ctl.touch(); clearTimeout(pillT); pillT = setTimeout(rebuildPills, 400); },
        onOpenChange: () => syncToggleAll(), onMode: syncMode,
        initialOpen: (bl) => applyOpenToBlocks(bl, cap.toggles)});
    // baseline hash = untouched content, so opening and leaving never sends a request
    ctl.markClean(MD.hash(JSON.stringify(payload() || {})));
    statusText.textContent = '저장됨'; status.dataset.k = 'saved';
    syncToggleAll();
    rebuildPills();
    const syncPop = () => {
        autoItem.setAttribute('aria-checked', autoOn ? 'true' : 'false'); autoItem.lastChild.textContent = autoOn ? '켜짐' : '꺼짐';
        pubItem.setAttribute('aria-checked', pubOn ? 'true' : 'false'); pubItem.lastChild.textContent = pubOn ? '공개 중 · 끄면 비공개(초안)' : '비공개(초안) · 켜면 회원에게 공개';
    };
    syncPop();
    const touch = () => ctl.touch();
    fields.forEach((f) => f.addEventListener('input', touch));
    weekSel.addEventListener('change', () => { applyWeek(weekSel.value); ctl.touch(); });
    suggest.addEventListener('click', () => { if (!suggested) return; weekSel.value = suggested.id; applyWeek(suggested.id); ctl.touch(); });
    termSel.addEventListener('change', () => { termCustom.hidden = termSel.value !== '__custom__'; if (!termCustom.hidden) termCustom.focus(); ctl.touch(); });
    addProp.addEventListener('click', () => { Object.keys(rowOf).forEach((k) => { rowOf[k].dataset.shown = '1'; }); syncRows(); const f = visibleFields().find((x) => x.tagName === 'INPUT' && !x.value); if (f) f.focus(); });
    const pickSug = (i) => { const w = sugItems[i]; if (!w) return; hideSug(); weekSel.value = w.id; applyWeek(w.id); ctl.touch(); };
    sug.addEventListener('mousedown', (e) => e.preventDefault());
    sug.addEventListener('click', (e) => { const o = e.target.closest('[data-i]'); if (o) pickSug(+o.dataset.i); });
    title.addEventListener('input', () => { touch(); showSug(); });
    title.addEventListener('blur', () => { setTimeout(hideSug, 120); });
    title.addEventListener('paste', (e) => {
        e.preventDefault();
        const t = ((e.clipboardData && e.clipboardData.getData('text/plain')) || '').replace(/\s*\n\s*/g, ' ');
        if (t) document.execCommand('insertText', false, t);
    });
    title.addEventListener('keydown', (e) => {
        if (e.key === 's' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); doSave(); }
        else if (!sug.hidden && (e.key === 'ArrowDown' || e.key === 'ArrowUp') && !isComposingKey(e)) {
            e.preventDefault();
            sugIndex = e.key === 'ArrowDown' ? (sugIndex + 1) % sugItems.length : (sugIndex <= 0 ? sugItems.length - 1 : sugIndex - 1);
            paintSug();
        }
        else if (!sug.hidden && e.key === 'Escape') { e.preventDefault(); hideSug(); }
        else if (e.key === 'Enter' && !isComposingKey(e)) { e.preventDefault(); if (!sug.hidden && sugIndex >= 0) { pickSug(sugIndex); return; } hideSug(); ed.focus(); }
    });
    props.addEventListener('keydown', (e) => {
        if (e.key === 's' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); doSave(); }
        else if (e.key === 'Enter' && !isComposingKey(e) && e.target.tagName === 'INPUT') { e.preventDefault(); const list = visibleFields(), i = list.indexOf(e.target); if (list[i + 1]) list[i + 1].focus(); else ed.focus(); }
    });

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
    const onHide = () => { if (document.visibilityState === 'hidden' && ctl.state.dirty) { ed.writeBackup(); if (autoOn) ctl.flush(); } };
    window.addEventListener('beforeunload', onBeforeUnload);
    document.addEventListener('visibilitychange', onHide);

    /* ---- popover menu */
    const closePop = () => { if (!pop.hidden) { pop.hidden = true; moreBtn.setAttribute('aria-expanded', 'false'); } };
    const onDocDownTop = (e) => { if (!more.contains(e.target)) closePop(); };
    document.addEventListener('mousedown', onDocDownTop);
    const onScrollTop = () => { const st = top.getBoundingClientRect().top <= 0.5; if (top.hasAttribute('data-stuck') !== st) top.toggleAttribute('data-stuck', st); };
    window.addEventListener('scroll', onScrollTop, {passive: true});
    wrap.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !pop.hidden) { e.preventDefault(); closePop(); moreBtn.focus(); } });

    function teardown() {
        window.removeEventListener('beforeunload', onBeforeUnload);
        document.removeEventListener('visibilitychange', onHide);
        document.removeEventListener('mousedown', onDocDownTop);
        window.removeEventListener('scroll', onScrollTop);
        ctl.cancel(); clearTimeout(pillT);
        const states = ed.getOpenStates(), snap = ed.getBlocks(), fi = ed.focusIndex();
        const fe = fi >= 0 ? ed.blockEl(fi) : null, ftop = fe ? fe.getBoundingClientRect().top : null, sy = window.scrollY;
        ed.destroy(); wrap.remove();
        detail.classList.remove('pre-editing');
        read.hidden = false;
        if (savedFlag && state.outline) { renderRead(read, state); if (ctx.onRendered) ctx.onRendered(state); }
        applyOpenToRead(read, states);
        detail.dispatchEvent(new Event('toggle'));
        window.scrollTo(0, sy);
        if (fi >= 0 && ftop != null) {
            const els = [].slice.call(read.querySelectorAll(READ_SEL)), map = alignRead(els, snap), k = map.indexOf(fi);
            if (k >= 0) window.scrollBy(0, els[k].getBoundingClientRect().top - ftop);
        }
    }
    async function leave() {
        exit.disabled = true;
        const ok = await ctl.flush();
        exit.disabled = false;
        if (!ok && !(await window.lmsConfirm('저장하지 못했어요. 변경한 내용을 버리고 종료할까요?', {title: '저장 실패', confirmText: '버리고 종료', danger: true}))) return false;
        teardown();
        if (ctx.onExit) ctx.onExit(state);
        return true;
    }
    wrap.addEventListener('click', (e) => {
        const t = e.target.closest('[data-act]');
        if (!t || !top.contains(t)) return;
        const act = t.dataset.act;
        if (act !== 'more' && act !== 'auto' && act !== 'publish') closePop();
        if (act === 'save') doSave();
        else if (act === 'exit') leave();
        else if (act === 'toggle-all') { ed.setAllOpen(!ed.allOpen()); syncToggleAll(); }
        else if (act === 'mode') ed.setMode(ed.getMode() === 'raw' ? 'visual' : 'raw');
        else if (act === 'more') { const open = pop.hidden; pop.hidden = !open; moreBtn.setAttribute('aria-expanded', open ? 'true' : 'false'); if (open) { const f = pop.querySelector('button:not([hidden]),a'); if (f) f.focus(); } }
        else if (act === 'auto') { autoOn = !autoOn; ctl.setEnabled(autoOn); syncPop(); }
        else if (act === 'publish') { pubOn = !pubOn; syncPop(); ctl.touch(); }
    });

    /* ---- land exactly where the reader clicked: same scroll, same toggles, caret in the clicked block */
    const propControl = (k) => k === 'semester_label' ? (termCustom.hidden ? termSel : termCustom) : k === 'author' ? authorIn : k === 'seminar_date' ? dateIn : k === 'edition_note' ? noteIn : null;
    const blocksNow = ed.getBlocks();
    const map = cap.els.length ? alignRead(cap.els, blocksNow) : [];
    const anchorEl = () => {
        if (cap.anchor === 'title') return title;
        if (cap.anchor === 'prop') { const f = propControl(cap.key); return f ? f.closest('.pse-prop') : null; }
        const bi = cap.anchorOrd >= 0 ? map[cap.anchorOrd] : -1;
        const be = bi >= 0 ? ed.blockEl(bi) : null;
        return be ? (be.querySelector('.pse-row,.pse-tw') || be) : null;
    };
    const land = () => {
        window.scrollTo(0, cap.scrollY);
        const a = cap.anchorTop != null ? anchorEl() : null;
        if (!a) return;
        let d = a.getBoundingClientRect().top - cap.anchorTop;
        if (Math.abs(d) <= 0.5) return;
        // the quiet edit header is shorter than the read header (no action row / jump pills):
        // pad it so the clicked block stays exactly where it was instead of scrolling the page
        if (d < 0 && cap.anchor === 'block' && -d <= 180) {
            head.style.marginBottom = ((parseFloat(head.style.marginBottom) || 0) - d) + 'px';
            d = a.getBoundingClientRect().top - cap.anchorTop;
        }
        if (Math.abs(d) > 0.5) window.scrollBy(0, d);
    };
    if (cap.kind === 'title') {
        title.focus({preventScroll: true});
        const sel = getSelection(), r = document.createRange(), tn = title.firstChild;
        if (tn) { r.setStart(tn, Math.min(cap.offset >= 0 ? cap.offset : tn.nodeValue.length, tn.nodeValue.length)); r.collapse(true); sel.removeAllRanges(); sel.addRange(r); }
    } else if (cap.kind === 'prop') {
        const f = propControl(cap.key);
        if (f) { f.focus({preventScroll: true}); try { const o = cap.offset >= 0 ? cap.offset : f.value.length; f.setSelectionRange(o, o); } catch (e) { /* date inputs have no caret */ } }
    } else if (cap.kind === 'block') {
        const bi = map[cap.ord];
        if (bi >= 0) { if (blocksNow[bi].type === 'table') ed.cellAt(bi, cap.cell, cap.offset); else ed.caretAt(bi, cap.offset); }
    } else if (!cap.anchor) ed.focus(true);
    land();
    requestAnimationFrame(land);
    return {state, editor: ed, autosave: ctl, save: doSave, leave, title};
}

window.PreSeminarEditor = {mount, createAutosave, mountInline, renderRead};
})();
