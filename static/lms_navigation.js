(() => {
  window.addEventListener('load', () => {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/push-worker.js', { scope: '/', updateViaCache: 'none' }).catch(() => {});
    }
  });
  const body = document.body;
  if (!body.classList.contains('lms-page') || body.classList.contains('lms-isolated-auth')) return;

  const mobileQuery = matchMedia('(max-width:767px)');
  const wrapper = document.querySelector('.lms-wrapper');
  const mobileBackdrop = document.querySelector('.lms-mobile-backdrop');
  const globalCollapse = document.querySelector('.lms-global-collapse');
  const accountButton = document.querySelector('.lms-account-button');
  const mobileButtons = document.querySelectorAll('[data-lms-menu]');
  const courseBackdrop = document.querySelector('.lms-course-backdrop');
  const courseMenu = document.getElementById('lms-course-menu');
  const mobileCourseButtons = document.querySelectorAll('.lms-mobile-header [data-lms-course-toggle]');
  const desktopCourseButtons = document.querySelectorAll('.lms-breadcrumb [data-lms-course-toggle]');

  let owner = null;
  const close = (restoreFocus = true) => {
    let hadOpen = false;
    document.querySelectorAll('.lms-tray').forEach((p) => {
      if (!p.hidden) hadOpen = true;
      p.hidden = true;
    });
    document.querySelectorAll('[data-lms-panel]').forEach((b) => b.setAttribute('aria-expanded', 'false'));
    const prevOwner = owner;
    owner = null;
    if (restoreFocus && hadOpen && prevOwner && typeof prevOwner.focus === 'function') {
      prevOwner.focus();
    }
  };

  let setMobile = () => {};
  const setCourseMobile = (open, opts = {}) => {
    const next = Boolean(open && courseMenu && mobileQuery.matches);
    if (next) {
      close(false);
      if (body.classList.contains('lms-mobile-open')) setMobile(false, { restoreFocus: false });
    }
    body.classList.toggle('lms-course-mobile-open', next);
    if (courseBackdrop) courseBackdrop.hidden = !next;
    mobileCourseButtons.forEach((btn) => {
      btn.setAttribute('aria-expanded', String(next));
      const sr = btn.querySelector('.lms-sr');
      if (sr) sr.textContent = next ? ' 하위 메뉴 닫기' : ' 하위 메뉴 열기';
    });
    if (next) {
      if (opts.focusMenu) {
        const target = courseMenu.querySelector('a[aria-current="page"], a');
        if (target && typeof target.focus === 'function') target.focus();
      }
    } else if (opts.restoreFocus && mobileCourseButtons[0] && typeof mobileCourseButtons[0].focus === 'function') {
      mobileCourseButtons[0].focus();
    }
  };

  setMobile = (open, opts = {}) => {
    const next = Boolean(open);
    const restoreFocus = opts.restoreFocus !== false;
    if (next) setCourseMobile(false);
    body.classList.toggle('lms-mobile-open', next);
    if (mobileBackdrop) mobileBackdrop.hidden = !next;
    mobileButtons.forEach((b) => b.setAttribute('aria-expanded', String(next)));
    if (wrapper) wrapper.inert = next;
    if (next) {
      if (globalCollapse) globalCollapse.setAttribute('aria-label', '전역 메뉴 닫기');
      if (accountButton && typeof accountButton.focus === 'function') accountButton.focus();
    } else if (restoreFocus && mobileButtons[0] && typeof mobileButtons[0].focus === 'function') {
      mobileButtons[0].focus();
    }
  };

  document.querySelectorAll('[data-lms-panel]').forEach((b) => {
    b.addEventListener('click', () => {
      const p = document.getElementById(b.dataset.lmsPanel);
      if (!p) return;
      const opening = p.hidden;
      setCourseMobile(false);
      close(false);
      owner = opening ? b : null;
      p.hidden = !opening;
      b.setAttribute('aria-expanded', String(opening));
      if (opening) {
        const firstFocusable = p.querySelector('button,a');
        if (firstFocusable && typeof firstFocusable.focus === 'function') firstFocusable.focus();
        if (p.id === 'lms-notifications') window.bookmembersLoadInbox?.();
      }
    });
  });

  document.querySelectorAll('.lms-tray-close').forEach((b) => b.addEventListener('click', () => close()));
  mobileButtons.forEach((b) => b.addEventListener('click', () => setMobile(!body.classList.contains('lms-mobile-open'))));
  if (mobileBackdrop) {
    mobileBackdrop.addEventListener('click', () => {
      close();
      setMobile(false);
    });
  }
  if (courseBackdrop) {
    courseBackdrop.addEventListener('click', () => setCourseMobile(false));
  }

  document.querySelectorAll('[data-lms-course-toggle]').forEach((b) => {
    b.addEventListener('click', (e) => {
      if (mobileQuery.matches) {
        const next = !body.classList.contains('lms-course-mobile-open');
        setCourseMobile(next, { focusMenu: e.detail === 0 });
        return;
      }
      body.classList.toggle('lms-course-hidden');
      const expanded = !body.classList.contains('lms-course-hidden');
      desktopCourseButtons.forEach((button) => button.setAttribute('aria-expanded', String(expanded)));
    });
  });

  document.querySelectorAll('[data-lms-quick-search]').forEach((b) => {
    b.addEventListener('click', () => setCourseMobile(false));
  });

  if (courseMenu) {
    courseMenu.querySelectorAll('a').forEach((link) => {
      link.addEventListener('click', () => {
        if (mobileQuery.matches) setCourseMobile(false);
      });
    });
  }

  if (globalCollapse) {
    globalCollapse.addEventListener('click', () => {
      if (mobileQuery.matches) {
        close();
        setMobile(false);
        return;
      }
      body.classList.toggle('lms-nav-collapsed');
      const expanded = !body.classList.contains('lms-nav-collapsed');
      globalCollapse.setAttribute('aria-expanded', String(expanded));
      globalCollapse.setAttribute('aria-label', expanded ? '메뉴 최소화' : '메뉴 최대화');
    });
  }

  mobileQuery.addEventListener('change', (e) => {
    if (!e.matches) {
      setCourseMobile(false);
      setMobile(false, { restoreFocus: false });
      if (globalCollapse) {
        globalCollapse.setAttribute('aria-label', body.classList.contains('lms-nav-collapsed') ? '메뉴 최대화' : '메뉴 최소화');
      }
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      close();
      if (body.classList.contains('lms-mobile-open')) setMobile(false);
      if (body.classList.contains('lms-course-mobile-open')) setCourseMobile(false, { restoreFocus: true });
    }
  });

  if (mobileQuery.matches) {
    document.querySelectorAll('.ui-tabs, .lms-settings-tabs, .op-view-tabs').forEach((nav) => {
      try {
        if (nav.scrollWidth <= nav.clientWidth) return;
        const active = nav.querySelector('[aria-current="page"], .is-active');
        if (active && typeof active.scrollIntoView === 'function') {
          active.scrollIntoView({ block: 'nearest', inline: 'center' });
        }
      } catch {}
    });
  }

  if (document.getElementById('lms-approval-list')) loadNotifications();
  async function loadNotifications() {
    const list = document.getElementById('lms-approval-list');
    if (!list) return;
    try {
      const response = await fetch('/api/notifications', { cache: 'no-store' });
      if (!response.ok) throw Error();
      const rows = await response.json();
      list.replaceChildren();
      if (!rows.length) list.textContent = '새로운 알림이 없어요';
      rows.forEach((n) => {
        const item = document.createElement('div');
        item.className = 'lms-notification';
        const text = document.createElement('p');
        const d = n.details || {};
        text.textContent = n.type === 'new_user_request'
          ? (d.name || '') + ' 님 신규 가입 요청'
          : n.type === 'account_link_request'
            ? (d.original_name || '') + ' 님 계정 연결 요청'
            : (d.name || '') + ' 님 불참 요청';
        item.append(text);
        const meta = document.createElement('p');
        meta.className = 'lms-small';
        meta.textContent = n.type === 'account_link_request'
          ? (n.requires_manual_review ? '이전 연결 요청: 운영진 수동 점검 필요' : '연결 대상과 신청자를 확인한 뒤 승인해주세요.')
          : (d.reason || d.email || '');
        item.append(meta);
        [['deny', '거절'], ['approve', '승인']].forEach(([action, label]) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'lms-button';
          b.textContent = label;
          b.onclick = async () => {
            b.disabled = true;
            try {
              const r = await fetch('/api/notifications/' + encodeURIComponent(n.id) + '/handle', {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'X-App-CSRF': document.querySelector('meta[name="lms-csrf"]').content,
                },
                body: JSON.stringify({ action }),
              });
              const result = await r.json();
              if (!r.ok || result.status !== 'success') throw Error(result.message || '처리에 실패했습니다.');
              await loadNotifications();
            } catch (err) {
              meta.textContent = err.message;
              b.disabled = false;
            }
          };
          item.append(b);
        });
        list.append(item);
      });
    } catch {
      list.textContent = '알림을 불러오지 못했어요. 메뉴를 다시 열어 재시도해주세요.';
    }
  }

  const wikiNav = document.querySelector('details.wiki-mobile-nav');
  if (wikiNav) {
    const wide = matchMedia('(min-width:768px)');
    const sync = () => { wikiNav.open = wide.matches; };
    sync();
    wide.addEventListener('change', sync);
  }
})();
