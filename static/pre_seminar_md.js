/* Pure Markdown <-> flat block codec for the pre-seminar Notion-style editor.
 * Mirrors public_archive_routes.parse_pre_seminar_markdown line by line (#/##/###,
 * bullet/ordered items, > quotes, | tables |, blank-line paragraphs, standalone
 * --- rules dropped). Only DOM access: the nodes handed to domToInline, so it runs
 * unchanged in browsers and Node tests.
 *
 * Block model (flat, no ids; the editor adds its own):
 *   {type:'h1'|'h2'|'h3', text}   text = inline Markdown source
 *   {type:'p', text}              text may contain "\n" (soft line break)
 *   {type:'li', text, ordered}    consecutive li blocks form one list
 *   {type:'quote', text}
 *   {type:'table', rows:string[][]}
 */
(function () {
'use strict';

const HR = /^(?:-\s*){3,}$|^(?:\*\s*){3,}$|^(?:_\s*){3,}$/;
const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const ITEM = /^(?:[-*]\s+|(\d+)\.\s+)(.*)$/;
const QUOTE = /^>\s?(.*)$/;
const BLOCK_START = /^(?:#{1,6}\s|[-*]\s|\d+\.\s|>|\||(?:-\s*){3,}$|(?:\*\s*){3,}$|(?:_\s*){3,}$)/;
const INLINE = /\[([^\]\n]+)\]\(([^)\s]+)\)|https?:\/\/[^\s<>]+|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|`([^`\n]+)`/gi;
const HTTP = /^https?:\/\//i;
const TRAIL = /[.,;:!?]+$/;

function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;');
}

function safeUrl(url) {
    return HTTP.test(url) && !/[\u0000-\u001f\s]/.test(url) ? url : '';
}

function link(label, url) {
    return '<a href="' + escapeHtml(url) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(label) + '</a>';
}

/** Inline Markdown -> safe HTML (everything escaped; only http(s) links). "\n" -> <br>. */
function inlineToHtml(md) {
    const text = String(md == null ? '' : md);
    let out = '', cursor = 0, m;
    INLINE.lastIndex = 0;
    while ((m = INLINE.exec(text))) {
        if (m.index > cursor) out += escapeHtml(text.slice(cursor, m.index));
        const token = m[0];
        if (m[1] !== undefined) {
            out += safeUrl(m[2]) ? link(m[1], m[2]) : escapeHtml(token);
        } else if (m[3] !== undefined) out += '<strong>' + escapeHtml(m[3]) + '</strong>';
        else if (m[4] !== undefined) out += '<em>' + escapeHtml(m[4]) + '</em>';
        else if (m[5] !== undefined) out += '<code>' + escapeHtml(m[5]) + '</code>';
        else {
            const url = token.replace(TRAIL, '');
            out += safeUrl(url) ? link(url, url) + escapeHtml(token.slice(url.length)) : escapeHtml(token);
        }
        cursor = m.index + token.length;
    }
    if (cursor < text.length) out += escapeHtml(text.slice(cursor));
    return out.indexOf('\n') < 0 ? out : out.replace(/\n/g, '<br>');
}

/** Walk editable DOM back to inline Markdown. opts.br = string used for <br> (default "\n"). */
function domToInline(root, opts) {
    const br = opts && opts.br != null ? opts.br : '\n';
    const walk = (node, styled) => {
        if (node.nodeType === 3) return node.nodeValue.replace(/\u00a0/g, ' ').replace(/\u200b/g, '').replace(/\r?\n/g, br);
        if (node.nodeType !== 1) return '';
        const tag = node.nodeName.toLowerCase();
        if (tag === 'br') return br;
        const inner = (s) => { let r = ''; for (let c = node.firstChild; c; c = c.nextSibling) r += walk(c, s); return r; };
        if (tag === 'a') {
            const href = node.getAttribute('href') || '';
            const label = inner(true).replace(/\n/g, ' ');
            if (!safeUrl(href)) return label;
            if (!label) return '';
            return label === href && !TRAIL.test(label) ? label : '[' + label.replace(/[\[\]]/g, '') + '](' + href + ')';
        }
        const mark = tag === 'strong' || tag === 'b' ? '**' : tag === 'em' || tag === 'i' ? '*' : tag === 'code' ? '`' : '';
        if (mark) {
            const body = inner(true);
            if (styled || !body.trim() || body.indexOf('\n') >= 0) return body;
            const lead = body.match(/^\s*/)[0], trail = body.match(/\s*$/)[0];
            const core = body.slice(lead.length, body.length - trail.length);
            return lead + mark + core + mark + trail;
        }
        const body = inner(styled);
        return tag === 'div' || tag === 'p' ? (node.previousSibling ? br : '') + body : body;
    };
    let out = '';
    for (let c = root.firstChild; c; c = c.nextSibling) out += walk(c, false);
    return out;
}

function stripInline(md) {
    return String(md || '').replace(INLINE, (t, a, b, c, d, e) => a !== undefined ? a : c !== undefined ? c : d !== undefined ? d : e !== undefined ? e : t);
}

/** Markdown -> flat blocks (same grammar as the Python parser). */
function parseMarkdown(md) {
    const blocks = [];
    let para = [];
    const flush = () => {
        if (para.length) { blocks.push({type: 'p', text: para.join(' ')}); para = []; }
    };
    const lines = String(md == null ? '' : md).split(/\r\n|\r|\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) { flush(); continue; }
        if (HR.test(line)) { flush(); continue; }
        let m = HEADING.exec(line);
        if (m) { flush(); blocks.push({type: 'h' + Math.min(m[1].length, 3), text: m[2]}); continue; }
        m = ITEM.exec(line);
        if (m) { flush(); blocks.push({type: 'li', text: m[2], ordered: m[1] !== undefined}); continue; }
        m = QUOTE.exec(line);
        if (m) { flush(); blocks.push({type: 'quote', text: m[1]}); continue; }
        if (line.charAt(0) === '|' && line.charAt(line.length - 1) === '|') {
            flush();
            const cells = line.slice(1, -1).split('|').map((c) => c.trim());
            if (cells.every((c) => /^:?-{3,}:?$/.test(c))) continue;
            const last = blocks[blocks.length - 1];
            if (last && last.type === 'table') last.rows.push(cells); else blocks.push({type: 'table', rows: [cells]});
            continue;
        }
        para.push(line);
    }
    flush();
    return blocks;
}

function cellText(c) { return String(c == null ? '' : c).replace(/\s*\n\s*/g, ' ').replace(/\|/g, '｜').trim(); }

/** Flat blocks -> Markdown. Empty blocks are skipped (they would not survive a parse). */
function serializeMarkdown(blocks) {
    const out = [];
    let prev = '', n = 0, prevOrdered = false;
    for (let i = 0; i < blocks.length; i++) {
        const b = blocks[i], t = b.type;
        let chunk, tight = false;
        if (t === 'table') {
            const rows = (b.rows || []).filter((r) => r && r.length);
            if (!rows.length) continue;
            const w = rows.reduce((a, r) => Math.max(a, r.length), 1);
            const lines = rows.map((r) => { const cells = []; for (let k = 0; k < w; k++) cells.push(cellText(r[k])); return '| ' + cells.join(' | ') + ' |'; });
            lines.splice(1, 0, '|' + new Array(w + 1).join('---|'));
            chunk = lines.join('\n');
        } else {
            let text = String(b.text == null ? '' : b.text);
            if (t === 'p') {
                // keep soft breaks only where the next line cannot be mistaken for a block start
                text = text.split('\n').reduce((acc, line, k) => k === 0 ? line.trim() : acc + (BLOCK_START.test(line.trim()) || !line.trim() ? ' ' : '\n') + line.trim(), '').trim();
            } else text = text.replace(/\s*\n\s*/g, ' ').trim();
            if (!text) continue;
            if (t === 'h1' || t === 'h2' || t === 'h3') chunk = '#'.repeat(+t.charAt(1)) + ' ' + text;
            else if (t === 'li') {
                n = prev === 'li' && !!b.ordered === prevOrdered ? n + 1 : 1;
                chunk = (b.ordered ? n + '. ' : '- ') + text;
                tight = prev === 'li';
            } else if (t === 'quote') { chunk = '> ' + text; tight = prev === 'quote'; }
            else chunk = text;
        }
        out.push(out.length ? (tight ? '\n' : '\n\n') : '', chunk);
        prev = t;
        prevOrdered = !!b.ordered;
    }
    return out.length ? out.join('') + '\n' : '';
}
/** Stable 32-bit FNV-1a hash (autosave change detection). */
function hash(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return (h >>> 0).toString(36) + ':' + str.length;
}

const api = {parseMarkdown, serializeMarkdown, inlineToHtml, domToInline, escapeHtml, stripInline, hash, safeUrl};
if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (typeof window !== 'undefined') window.PreSeminarMD = api;
})();
