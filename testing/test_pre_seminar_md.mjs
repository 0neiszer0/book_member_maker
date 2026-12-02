import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MD = require(path.join(root, 'static', 'pre_seminar_md.js'));
const {parseMarkdown, serializeMarkdown, inlineToHtml, domToInline} = MD;

const runsToMd = (runs) => (runs || []).map((r) => r.br ? '\\\n' : r.del ? `~~${r.text}~~` : r.href ?(r.text === r.href ? r.text : `[${r.text}](${r.href})`) : r.strong ? `**${r.text}**` : r.em ? `*${r.text}*` : r.code ? `\`${r.text}\`` : r.text).join('');
function sectionsToMd(sections) {
    const out = [];
    for (const s of sections) {
        out.push('#'.repeat(s.level) + ' ' + (s.heading_runs ? runsToMd(s.heading_runs) : s.heading), '');
        let prev = '';
        for (const it of s.items) {
            if (it.type === 'table') {
                it.rows.forEach((r, i) => { out.push('| ' + r.join(' | ') + ' |'); if (i === 0) out.push('|' + r.map(() => '---').join('|') + '|'); });
                out.push('');
            } else if (it.type === 'li' || it.type === 'quote') {
                if (prev && prev !== it.type) out.push('');
                out.push((it.type === 'li' ? '- ' : '> ') + runsToMd(it.runs).trim());
            } else { if (prev === 'li' || prev === 'quote') out.push(''); out.push(runsToMd(it.runs).trim(), ''); }
            prev = it.type;
        }
        out.push('');
    }
    return out.join('\n');
}

test('headings, paragraphs, lists, quotes and tables round-trip', () => {
    const md = '개요 문단\n\n# 큰 단락\n\n## 토글\n\n본문 **굵게** *기울임* `코드` [링크](https://example.com)\n\n- 하나\n- 둘\n\n1. 첫째\n2. 둘째\n\n> 인용\n\n### 하위\n\n| 항목 | 내용 |\n|---|---|\n| a | b |\n';
    const blocks = parseMarkdown(md);
    assert.deepEqual(blocks.map((b) => b.type), ['p', 'h1', 'h2', 'p', 'li', 'li', 'li', 'li', 'quote', 'h3', 'table']);
    assert.equal(blocks[6].ordered, true);
    assert.equal(blocks[4].ordered, false);
    assert.deepEqual(blocks[10].rows, [['항목', '내용'], ['a', 'b']]);
    const out = serializeMarkdown(blocks);
    assert.deepEqual(parseMarkdown(out), blocks);
    assert.equal(serializeMarkdown(parseMarkdown(out)), out);
    assert.match(out, /1\. 첫째\n2\. 둘째/);
});

test('matches the Python parser on rules, deep headings, joined lines and tables', () => {
    const blocks = parseMarkdown('# A\n---\nline one\nline two\n\n#### deep\n* star\n3. third\n|x|y|\n|:---|---:|\n|1|2|\n');
    assert.deepEqual(blocks.map((b) => b.type), ['h1', 'hr', 'p', 'h3', 'li', 'li', 'table']);
    assert.equal(blocks[2].text, 'line one line two');
    assert.equal(blocks[3].text, 'deep');
    assert.deepEqual(blocks[6].rows, [['x', 'y'], ['1', '2']]);
});

test('empty blocks are skipped so they cannot turn into stray paragraphs', () => {
    const out = serializeMarkdown([{type: 'p', text: ''}, {type: 'h2', text: ''}, {type: 'li', text: '  '}, {type: 'p', text: '남는 문단'}]);
    assert.equal(out, '남는 문단\n');
});

test('soft line breaks stay inside a paragraph but never fake a block start', () => {
    assert.equal(serializeMarkdown([{type: 'p', text: '앞줄\n뒷줄'}]), '앞줄\\\n뒷줄\n');
    assert.equal(serializeMarkdown([{type: 'p', text: '앞줄\n- 목록처럼 보임'}]), '앞줄 - 목록처럼 보임\n');
    assert.equal(serializeMarkdown([{type: 'li', text: 'a\nb'}]), '- a b\n');
});

test('inlineToHtml escapes everything and only links http(s)', () => {
    const html = inlineToHtml('<script>alert(1)</script> & "q" \'s\' **b** *i* `c` [ok](https://a.example/x?y=1&z=2) [bad](javascript:alert(1)) https://bare.example/path.');
    assert.ok(!html.includes('<script'));
    assert.ok(html.includes('&lt;script&gt;'));
    assert.ok(html.includes('<strong>b</strong>') && html.includes('<em>i</em>') && html.includes('<code>c</code>'));
    assert.ok(html.includes('href="https://a.example/x?y=1&amp;z=2"'));
    assert.ok(!/href="javascript/i.test(html));
    assert.ok(html.includes('[bad](javascript:alert(1))'));
    assert.ok(html.includes('<a href="https://bare.example/path" target="_blank" rel="noopener noreferrer">https://bare.example/path</a>.'));
    assert.equal(inlineToHtml('"><img src=x onerror=alert(1)>'), '&quot;&gt;&lt;img src=x onerror=alert(1)&gt;');
    assert.equal(inlineToHtml('줄1\n줄2'), '줄1<br>줄2');
    assert.equal(inlineToHtml('a ~~gone~~ b'), 'a <del>gone</del> b');
});

// minimal DOM stand-in: domToInline only reads nodeType/nodeName/nodeValue/getAttribute/firstChild/nextSibling/previousSibling
function dom(spec) {
    const make = (s, prev) => {
        if (typeof s === 'string') return {nodeType: 3, nodeValue: s, previousSibling: prev || null, nextSibling: null, firstChild: null};
        const [tag, attrs, ...kids] = s;
        const n = {nodeType: 1, nodeName: tag.toUpperCase(), previousSibling: prev || null, nextSibling: null, getAttribute: (k) => (attrs || {})[k] ?? null, firstChild: null};
        let last = null;
        for (const k of kids) { const c = make(k, last); if (last) last.nextSibling = c; else n.firstChild = c; last = c; }
        return n;
    };
    return make(spec);
}

test('domToInline walks strong/b/em/i/code/a/br back to Markdown', () => {
    const d = dom(['div', {}, '앞 ', ['strong', {}, '굵게'], ' ', ['i', {}, '기울임'], ' ', ['code', {}, 'x'], ' ', ['a', {href: 'https://e.example'}, '라벨'], ['br', {}], ['a', {href: 'https://e.example/b'}, 'https://e.example/b']]);
    assert.equal(domToInline(d), '앞 **굵게** *기울임* `x` [라벨](https://e.example)\nhttps://e.example/b');
    assert.equal(domToInline(d, {br: ' '}), '앞 **굵게** *기울임* `x` [라벨](https://e.example) https://e.example/b');
    assert.equal(domToInline(dom(['div', {}, ['a', {href: 'javascript:alert(1)'}, '위험']])), '위험');
    assert.equal(domToInline(dom(['div', {}, ['strong', {}, ['em', {}, '중첩']]])), '**중첩**');
    assert.equal(domToInline(dom(['div', {}, '가 ', ['strike', {}, '나'], ' ', ['del', {}, '다'], ' ', ['s', {}, '라']])), '가 ~~나~~ ~~다~~ ~~라~~');
});

test('todo, callout, code, hr, strikethrough and h1 round-trip', () => {
    const BS = '\\';
    const md = '# 큰 단락\n\n- [ ] 할 일\n- [x] 끝난 일 ~~취소선~~\n\n> [!NOTE] 정보 한 줄\n\n> [!TIP] 팁 첫 줄' + BS + '\n> 팁 둘째 줄\n\n> [!WARNING] 주의\n\n```python\ndef f():\n\n    return 1\n```\n\n---\n\n끝 문단\n';
    const blocks = parseMarkdown(md);
    assert.deepEqual(blocks.map((b) => b.type), ['h1', 'todo', 'todo', 'callout', 'callout', 'callout', 'code', 'hr', 'p']);
    assert.deepEqual(blocks.slice(1, 3).map((b) => b.checked), [false, true]);
    assert.deepEqual(blocks.slice(3, 6).map((b) => b.kind), ['note', 'tip', 'warning']);
    assert.equal(blocks[4].text, '팁 첫 줄\n팁 둘째 줄');
    assert.deepEqual([blocks[6].lang, blocks[6].text], ['python', 'def f():\n\n    return 1']);
    const out = serializeMarkdown(blocks);
    assert.equal(out, md);
    assert.deepEqual(parseMarkdown(out), blocks);
    assert.equal(inlineToHtml(blocks[2].text), '끝난 일 <del>취소선</del>');
});

test('Shift+Enter hard breaks survive as backslash-newline and also read two trailing spaces', () => {
    const BS = '\\';
    const out = serializeMarkdown([{type: 'p', text: '첫 줄\n둘째 줄\n셋째 줄'}]);
    assert.equal(out, '첫 줄' + BS + '\n둘째 줄' + BS + '\n셋째 줄\n');
    assert.equal(parseMarkdown(out)[0].text, '첫 줄\n둘째 줄\n셋째 줄');
    assert.equal(parseMarkdown('앞  \n뒤\n이어짐')[0].text, '앞\n뒤 이어짐');
    assert.equal(parseMarkdown('끝에 역슬래시' + BS)[0].text, '끝에 역슬래시' + BS);
    assert.equal(serializeMarkdown([{type: 'p', text: '앞\n- 목록'}]), '앞 - 목록\n');
    assert.equal(serializeMarkdown([{type: 'callout', kind: 'tip', text: '가\n나'}]), '> [!TIP] 가' + BS + '\n> 나\n');
});

test('code fences survive backticks inside, and empty code/todo/callout blocks are skipped', () => {
    const md = serializeMarkdown([{type: 'code', lang: 'md', text: '```js\nx\n```'}]);
    assert.equal(md, '````md\n```js\nx\n```\n````\n');
    assert.equal(parseMarkdown(md)[0].text, '```js\nx\n```');
    assert.equal(serializeMarkdown([{type: 'code', text: ' '}, {type: 'todo', text: '', checked: true}, {type: 'callout', kind: 'note', text: ''}, {type: 'p', text: '남음'}]), '남음\n');
    assert.deepEqual(parseMarkdown('```\n안 닫힘\n끝').map((b) => [b.type, b.text]), [['code', '안 닫힘\n끝']]);
    assert.equal(parseMarkdown('- [ ]')[0].type, 'todo');
});

const books = JSON.parse(readFileSync(path.join(root, 'content', 'member_pre_seminar_materials.json'), 'utf8')).books;

test('all real archive books survive parse -> serialize -> parse unchanged', () => {
    assert.ok(books.length >= 15);
    for (const book of books) {
        const md = sectionsToMd(book.sections);
        const blocks = parseMarkdown(md);
        assert.equal(blocks.filter((b) => /^h\d$/.test(b.type)).length, book.sections.length, book.slug + ' headings');
        const items = book.sections.flatMap((s) => s.items);
        assert.equal(blocks.filter((b) => b.type === 'li').length, items.filter((i) => i.type === 'li').length, book.slug + ' li');
        assert.equal(blocks.filter((b) => b.type === 'quote').length, items.filter((i) => i.type === 'quote').length, book.slug + ' quote');
        assert.equal(blocks.filter((b) => b.type === 'table').length, items.filter((i) => i.type === 'table').length, book.slug + ' table');
        const out = serializeMarkdown(blocks);
        assert.deepEqual(parseMarkdown(out), blocks, book.slug + ' round trip');
        assert.equal(serializeMarkdown(parseMarkdown(out)), out, book.slug + ' idempotent');
    }
});

test('serializing a ~100KB document is fast', () => {
    const md = books.map((b) => sectionsToMd(b.sections)).join('\n');
    let big = md;
    while (big.length < 100000) big += '\n' + md;
    const blocks = parseMarkdown(big);
    serializeMarkdown(blocks); // warm up
    const t0 = performance.now();
    for (let i = 0; i < 20; i++) serializeMarkdown(blocks);
    const per = (performance.now() - t0) / 20;
    console.log(`serialize ${Math.round(big.length / 1024)}KB, ${blocks.length} blocks: ${per.toFixed(2)}ms`);
    assert.ok(per < 5, `serialize took ${per}ms`);
});
