(() => {
  const shell = document.querySelector('.arc-shell[data-full-catalog="1"]');
  if (!shell) return;
  const cards = Array.from(shell.querySelectorAll('.arc-card'));
  const tabs = Array.from(shell.querySelectorAll('.arc-tab'));
  const form = shell.querySelector('.arc-search-form');
  const input = form && form.querySelector('input[name="q"]');
  const count = shell.querySelector('.arc-result-meta strong');
  const empty = document.getElementById('arc-empty-client');
  const grid = shell.querySelector('.arc-grid');
  if (!cards.length || !form || !input) return;
  const base = form.getAttribute('action') || window.location.pathname;
  const state = { semester: '', q: '' };

  function apply() {
    const tokens = state.q.toLowerCase().split(/\s+/).filter(Boolean);
    let shown = 0;
    for (const card of cards) {
      const text = card.dataset.search || '';
      const match = (!state.semester || card.dataset.semester === state.semester)
        && tokens.every((token) => text.includes(token));
      card.hidden = !match;
      if (match) shown += 1;
    }
    for (const tab of tabs) {
      if ((tab.dataset.semester || '') === state.semester) tab.setAttribute('aria-current', 'page');
      else tab.removeAttribute('aria-current');
    }
    if (count) count.textContent = shown + '권';
    if (empty) empty.hidden = shown > 0;
    if (grid) grid.hidden = shown === 0;
    return shown;
  }

  function urlFor(semester, q) {
    const params = new URLSearchParams();
    if (semester) params.set('semester', semester);
    if (q) params.set('q', q);
    const qs = params.toString();
    return base + (qs ? '?' + qs : '');
  }

  function tabHref(tab) {
    const semester = tab.dataset.semester || '';
    return urlFor(semester, state.q.trim());
  }

  function syncUrl() {
    history.replaceState(null, '', urlFor(state.semester, state.q.trim()));
  }

  function readLocation() {
    const params = new URLSearchParams(window.location.search);
    state.semester = params.get('semester') || '';
    state.q = (params.get('q') || '').trim();
    input.value = state.q;
  }

  tabs.forEach((tab) => {
    tab.addEventListener('click', (event) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      state.semester = tab.dataset.semester || '';
      apply();
      history.pushState(null, '', tabHref(tab));
    });
  });

  input.addEventListener('input', () => {
    state.q = input.value;
    apply();
    syncUrl();
  });

  form.addEventListener('submit', (event) => {
    state.q = input.value;
    // Zero local matches may still hit prompt/discussion text, which only the server indexes.
    if (state.q.trim() && apply() === 0) {
      if (state.semester && !form.querySelector('input[name="semester"]')) {
        const hidden = document.createElement('input');
        hidden.type = 'hidden';
        hidden.name = 'semester';
        hidden.value = state.semester;
        form.prepend(hidden);
      }
      return;
    }
    event.preventDefault();
    syncUrl();
  });

  const clear = form.querySelector('a.lms-button');
  if (clear) clear.addEventListener('click', (event) => {
    event.preventDefault();
    state.semester = '';
    state.q = '';
    input.value = '';
    apply();
    history.pushState(null, '', base);
  });

  window.addEventListener('popstate', () => {
    readLocation();
    apply();
  });
})();
