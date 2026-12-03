(() => {
  const dataEl = document.getElementById('lms-quick-search-items');
  const metaEl = document.querySelector('meta[name="lms-qs-catalog"]');
  if (!dataEl && !metaEl) return;

  const RECENT_KEY = 'knu_read_qs_recent_v1';
  const RECENT_MAX = 5;
  let allItems = [];
  let quickActions = [];
  let catalogState = dataEl ? 'ready' : 'idle';
  let catalogPromise = null;
  let catalogScope = dataEl && dataEl.dataset.scope === 'public' ? 'public' : 'member';
  if (dataEl) {
    try {
      const parsed = JSON.parse(dataEl.textContent || '[]');
      if (Array.isArray(parsed)) allItems = parsed;
    } catch {
      allItems = [];
    }
  }

  function sameOriginPath(url) {
    try {
      const parsed = new URL(String(url || ''), window.location.origin);
      if (parsed.origin !== window.location.origin) return '';
      return parsed.pathname + parsed.search + parsed.hash;
    } catch {
      return '';
    }
  }

  function readRecent() {
    try {
      const parsed = JSON.parse(window.localStorage.getItem(RECENT_KEY) || '[]');
      if (!Array.isArray(parsed)) return [];
      const seen = new Set();
      const out = [];
      for (const entry of parsed) {
        const url = sameOriginPath(entry && entry.url);
        const title = String((entry && entry.title) || '').slice(0, 120);
        if (!url || !title || seen.has(url)) continue;
        seen.add(url);
        out.push({ title, url, group: String(entry.group || '').slice(0, 20), ts: Number(entry.ts) || 0 });
        if (out.length === RECENT_MAX) break;
      }
      return out;
    } catch {
      return [];
    }
  }

  function recordRecent(item) {
    const url = sameOriginPath(item && item.url);
    if (!url || !item.title) return;
    try {
      const next = [{ title: String(item.title).slice(0, 120), url, group: String(item.group || '').slice(0, 20), ts: Date.now() }]
        .concat(readRecent().filter((entry) => entry.url !== url))
        .slice(0, RECENT_MAX);
      window.localStorage.setItem(RECENT_KEY, JSON.stringify(next));
    } catch {
      // Storage may be blocked (private mode); recents are optional.
    }
  }

  function loadCatalog() {
    if (catalogState === 'ready') return Promise.resolve();
    if (catalogPromise) return catalogPromise;
    if (!metaEl) return Promise.resolve();
    catalogState = 'loading';
    catalogPromise = fetch(metaEl.content, { credentials: 'same-origin', headers: { Accept: 'application/json' } })
      .then((response) => {
        if (!response.ok) throw new Error('catalog ' + response.status);
        return response.json();
      })
      .then((data) => {
        allItems = Array.isArray(data.items) ? data.items : [];
        catalogScope = data.scope === 'public' ? 'public' : 'member';
        quickActions = Array.isArray(data.quick_actions) ? data.quick_actions : [];
        catalogState = 'ready';
      })
      .catch(() => {
        catalogState = 'error';
      })
      .finally(() => {
        catalogPromise = null;
        if (dialog && dialog.open) renderResults(input.value.trim());
      });
    return catalogPromise;
  }

  let dialog = null;
  let input = null;
  let list = null;
  let emptyEl = null;
  let countEl = null;
  let filtered = [];
  let retryBtn = null;
  let remote = [];
  let timer;
  let controller;
  let loading = false;
  let activeIndex = 0;
  let lastTrigger = null;

  function ensureDialog() {
    if (dialog) return dialog;
    dialog = document.createElement('dialog');
    dialog.className = 'lms-qs-dialog';
    dialog.id = 'lms-quick-search-dialog';
    dialog.setAttribute('aria-labelledby', 'lms-qs-label');
    dialog.setAttribute('aria-modal', 'true');

    const head = document.createElement('div');
    head.className = 'lms-qs-head';

    const label = document.createElement('span');
    label.id = 'lms-qs-label';
    label.className = 'lms-sr';
    label.textContent = '기능 빠른 검색';

    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('width', '20');
    icon.setAttribute('height', '20');
    icon.setAttribute('viewBox', '0 0 28 28');
    icon.setAttribute('fill', 'none');
    icon.setAttribute('stroke', 'currentColor');
    icon.setAttribute('stroke-width', '2');
    icon.setAttribute('aria-hidden', 'true');
    const c = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    c.setAttribute('cx', '12');
    c.setAttribute('cy', '12');
    c.setAttribute('r', '7');
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', 'm17.5 17.5 6 6');
    icon.append(c, p);

    input = document.createElement('input');
    input.type = 'search';
    input.maxLength = 100;
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-expanded', 'true');
    input.className = 'lms-qs-input';
    input.placeholder = '메뉴, 책, 활동 검색';
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('aria-label', '기능 검색어 입력');
    input.setAttribute('aria-controls', 'lms-qs-listbox');

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'lms-qs-close';
    closeBtn.textContent = 'ESC';
    closeBtn.setAttribute('aria-label', '빠른 검색 닫기');
    closeBtn.addEventListener('click', closePalette);

    head.append(label, icon, input, closeBtn);

    list = document.createElement('ul');
    list.className = 'lms-qs-list';
    list.id = 'lms-qs-listbox';
    list.setAttribute('role', 'listbox');

    emptyEl = document.createElement('p');
    emptyEl.className = 'lms-qs-empty';
    emptyEl.textContent = '검색 결과가 없습니다. 다른 키워드를 입력해보세요.';
    emptyEl.hidden = true;

    retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'lms-qs-retry';
    retryBtn.textContent = '메뉴를 불러오지 못했어요. 다시 시도';
    retryBtn.hidden = true;
    retryBtn.addEventListener('click', () => {
      catalogState = 'idle';
      loadCatalog();
      renderResults(input.value.trim());
    });

    const foot = document.createElement('div');
    foot.className = 'lms-qs-foot';
    const keysHint = document.createElement('span');
    keysHint.textContent = '↑↓ 이동 · Enter 열기 · Esc 닫기';
    countEl = document.createElement('span');
    countEl.setAttribute('role', 'status');
    foot.append(keysHint, countEl);

    dialog.append(head, list, emptyEl, retryBtn, foot);
    document.body.appendChild(dialog);

    dialog.addEventListener('click', (e) => {
      if (e.target === dialog) closePalette();
    });
    dialog.addEventListener('close', () => {
      if (lastTrigger && typeof lastTrigger.focus === 'function') {
        lastTrigger.focus();
      }
      lastTrigger = null;
    });

    input.addEventListener('input', () => {
      search(input.value);
    });

    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (filtered.length) moveSelection((activeIndex + 1) % filtered.length);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (filtered.length) moveSelection((activeIndex - 1 + filtered.length) % filtered.length);
      } else if (e.key === 'Enter') {
        if (filtered.length && filtered[activeIndex] && filtered[activeIndex].url) {
          e.preventDefault();
          const targetUrl = filtered[activeIndex].url;
          recordRecent(filtered[activeIndex]);
          closePalette();
          window.location.assign(targetUrl);
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closePalette();
      }
    });

    return dialog;
  }

  function scoreItem(item, tokens) {
    const title = String(item.title || '').toLowerCase();
    const group = String(item.group || '').toLowerCase();
    const keywords = String(item.keywords || '').toLowerCase();
    const description = String(item.description || '').toLowerCase();
    const haystack = `${title} ${group} ${keywords} ${description}`;

    for (const token of tokens) {
      if (!haystack.includes(token)) return -1;
    }
    let score = 1;
    for (const token of tokens) {
      if (title.startsWith(token)) score += 20;
      else if (title.includes(token)) score += 10;
      else if (keywords.includes(token)) score += 5;
    }
    return score;
  }

  function cancelSearch() {
    clearTimeout(timer);
    controller?.abort();
    controller = null;
  }

  function search(value) {
    cancelSearch();
    remote = [];
    const query = value.trim();
    loading = Boolean(query);
    renderResults(query);
    if (!query) return;
    const pending = new AbortController();
    controller = pending;
    timer = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ q: query });
        if (catalogScope === 'public') params.set('scope', 'public');
        const response = await fetch('/api/search?' + params, { signal: pending.signal });
        if (response.ok) {
          const data = await response.json();
          if (!pending.signal.aborted && Array.isArray(data.results)) remote = data.results;
        }
      } catch {
        // Local menu matches remain available when the network is unavailable.
      } finally {
        if (!pending.signal.aborted) {
          loading = false;
          renderResults(query);
        }
      }
    }, 180);
  }

  function renderResults(query) {
    const tokens = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.length) {
      const tag = (list_, section) => list_.map((item) => ({ ...item, group: item.group || '메뉴', _section: section }));
      const recent = tag(readRecent(), '최근 방문');
      const actions = tag(quickActions.map((a) => ({ ...a, group: '빠른 작업' })), '빠른 작업');
      filtered = recent.concat(actions, tag(allItems, ''));
    } else {
      filtered = allItems
        .map((item, idx) => ({ item, idx, score: scoreItem(item, tokens) }))
        .filter((entry) => entry.score >= 0)
        .sort((a, b) => b.score - a.score || a.idx - b.idx)
        .map((entry) => entry.item);
    }

    const groups = new Map();
    for (const item of remote) {
      if (!groups.has(item.group)) groups.set(item.group, []);
      groups.get(item.group).push(item);
    }
    filtered = filtered.map(item => ({ ...item, group: item.group || '메뉴' })).concat(...groups.values());
    activeIndex = 0;
    list.replaceChildren();
    const catalogLoading = catalogState === 'loading' || catalogState === 'idle';
    const catalogFailed = catalogState === 'error';
    emptyEl.hidden = loading || catalogLoading || (catalogFailed && !filtered.length) || filtered.length > 0;
    retryBtn.hidden = !catalogFailed;
    list.hidden = filtered.length === 0;
    if (countEl) {
      countEl.textContent = loading ? '검색 중…'
        : (catalogLoading && !filtered.length) ? '메뉴 불러오는 중…' : `${filtered.length}개 결과`;
    }

    let lastSection = null;
    filtered.forEach((item, index) => {
      if (item._section && item._section !== lastSection) {
        const heading = document.createElement('li');
        heading.setAttribute('role', 'presentation');
        heading.className = 'lms-qs-section';
        heading.textContent = item._section;
        list.append(heading);
      }
      lastSection = item._section || null;
      const li = document.createElement('li');
      li.setAttribute('role', 'none');

      const link = document.createElement('a');
      link.className = 'lms-qs-item' + (index === activeIndex ? ' is-active' : '');
      link.href = item.url || '#';
      link.id = 'lms-qs-option-' + index;
      link.setAttribute('role', 'option');
      link.setAttribute('aria-selected', index === activeIndex ? 'true' : 'false');

      const main = document.createElement('div');
      main.className = 'lms-qs-item-main';

      const top = document.createElement('div');
      top.className = 'lms-qs-item-top';

      const title = document.createElement('span');
      title.className = 'lms-qs-item-title';
      title.textContent = item.title || '';

      const badge = document.createElement('span');
      const isStaff = item.group === '운영진';
      badge.className = 'lms-qs-badge' + (isStaff ? ' lms-qs-badge-staff' : '');
      badge.textContent = item.group || '';

      top.append(title);
      if (item.group) top.append(badge);
      main.append(top);

      if (item.description) {
        const desc = document.createElement('div');
        desc.className = 'lms-qs-item-desc';
        desc.textContent = item.description;
        main.append(desc);
      }

      const enter = document.createElement('span');
      enter.className = 'lms-qs-enter';
      enter.textContent = '열기 ↵';

      link.append(main, enter);
      link.addEventListener('mousemove', () => {
        if (activeIndex !== index) moveSelection(index);
      });
      link.addEventListener('click', () => {
        recordRecent(item);
        closePalette();
      });

      li.append(link);
      list.append(li);
    });
    if (filtered.length) input.setAttribute('aria-activedescendant', 'lms-qs-option-0');
    else input.removeAttribute('aria-activedescendant');
  }

  function moveSelection(nextIndex) {
    activeIndex = nextIndex;
    input.setAttribute('aria-activedescendant', 'lms-qs-option-' + nextIndex);
    const links = list.querySelectorAll('.lms-qs-item');
    links.forEach((link, idx) => {
      const selected = idx === activeIndex;
      link.classList.toggle('is-active', selected);
      link.setAttribute('aria-selected', selected ? 'true' : 'false');
      if (selected && typeof link.scrollIntoView === 'function') {
        link.scrollIntoView({ block: 'nearest' });
      }
    });
  }

  function openPalette(trigger) {
    const dlg = ensureDialog();
    lastTrigger = trigger || document.activeElement;
    input.value = '';
    loadCatalog();
    search('');
    if (!dlg.open) {
      if (typeof dlg.showModal === 'function') {
        dlg.showModal();
      } else {
        dlg.setAttribute('open', '');
      }
    }
    requestAnimationFrame(() => input.focus());
  }

  function closePalette() {
    if (!dialog || !dialog.open) return;
    cancelSearch();
    if (typeof dialog.close === 'function') {
      dialog.close();
    } else {
      dialog.removeAttribute('open');
      if (lastTrigger && typeof lastTrigger.focus === 'function') {
        lastTrigger.focus();
      }
      lastTrigger = null;
    }
  }

  document.addEventListener('click', (e) => {
    const trigger = e.target && e.target.closest ? e.target.closest('[data-lms-quick-search]') : null;
    if (!trigger) return;
    e.preventDefault();
    openPalette(trigger);
  });

  ['focusin', 'pointerover', 'touchstart'].forEach((type) => {
    document.addEventListener(type, (e) => {
      if (e.target && e.target.closest && e.target.closest('[data-lms-quick-search]')) loadCatalog();
    }, { passive: true, once: false });
  });

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && String(e.key || '').toLowerCase() === 'k') {
      e.preventDefault();
      if (dialog && dialog.open) {
        closePalette();
      } else {
        openPalette(document.activeElement);
      }
    }
  });
})();
