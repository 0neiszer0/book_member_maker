(() => {
  const urlInput = document.querySelector('input[name="kyobo_url"]');
  if (!urlInput) return;
  const titleInput = document.querySelector('input[name="title"]');
  const hint = document.getElementById('kyobo-paste-hint');
  const KYOBO = /https?:\/\/(?:product|www|mobile)\.kyobobook\.co\.kr\/[^\s<>"']+/i;
  const TRACKING = /^(utm_|fbclid$|napm$|gclid$)/i;

  function cleanUrl(raw) {
    try {
      const url = new URL(raw.replace(/[)\]、，。,.]+$/, ''));
      if (!/(^|\.)kyobobook\.co\.kr$/i.test(url.hostname)) return '';
      url.protocol = 'https:';
      for (const key of Array.from(url.searchParams.keys())) {
        if (TRACKING.test(key)) url.searchParams.delete(key);
      }
      url.hash = '';
      return url.toString();
    } catch {
      return '';
    }
  }

  function guessTitle(before) {
    const text = before.replace(/\s+/g, ' ').trim()
      .replace(/\s*[-|–—·]\s*(교보문고)?\s*$/, '')
      .replace(/^[\s"'“”‘’\[(]+|[\s"'“”‘’\])]+$/g, '').trim();
    if (!text || /^https?:/i.test(text) || text.length > 200) return '';
    return text;
  }

  function process(text) {
    const match = KYOBO.exec(String(text || ''));
    if (!match) return false;
    const cleaned = cleanUrl(match[0]);
    if (!cleaned) return false;
    urlInput.value = cleaned;
    if (titleInput && !titleInput.value.trim()) {
      const title = guessTitle(String(text).slice(0, match.index));
      if (title) titleInput.value = title;
    }
    if (hint) {
      hint.textContent = '교보문고 링크를 정리했어요.';
      hint.hidden = false;
    }
    return true;
  }

  urlInput.addEventListener('paste', (event) => {
    const text = event.clipboardData && event.clipboardData.getData('text');
    if (text && process(text)) event.preventDefault();
  });
  ['blur', 'change'].forEach((type) => {
    urlInput.addEventListener(type, () => {
      const before = urlInput.value;
      if (before && process(before) && urlInput.value === before && hint) hint.hidden = true;
    });
  });
})();
