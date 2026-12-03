import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const SOURCE = fs.readFileSync(new URL('../static/lms_navigation.js', import.meta.url), 'utf8');

function createClassList(initial = []) {
  const set = new Set(initial);
  return {
    contains: (name) => set.has(name),
    add: (...names) => names.forEach((n) => set.add(n)),
    remove: (...names) => names.forEach((n) => set.delete(n)),
    toggle: (name, force) => {
      if (force === undefined) {
        if (set.has(name)) { set.delete(name); return false; }
        set.add(name); return true;
      }
      if (force) { set.add(name); return true; }
      set.delete(name); return false;
    },
  };
}

function makeElement(tag = 'div', opts = {}) {
  const listeners = {};
  const attrs = new Map(Object.entries(opts.attrs || {}));
  const el = {
    tagName: tag.toUpperCase(),
    id: opts.id || '',
    hidden: Boolean(opts.hidden),
    inert: Boolean(opts.inert),
    dataset: { ...(opts.dataset || {}) },
    textContent: opts.textContent || '',
    scrollWidth: opts.scrollWidth ?? 0,
    clientWidth: opts.clientWidth ?? 0,
    classList: createClassList(opts.classes || []),
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    fire(type, event = {}) {
      (listeners[type] || []).forEach((fn) => fn(event));
    },
    setAttribute(name, value) { attrs.set(name, String(value)); },
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
    focus() { el.focusCount += 1; contextState.activeElement = el; },
    focusCount: 0,
    scrollCalls: [],
    scrollIntoView(arg) { el.scrollCalls.push(arg); },
    querySelector: opts.querySelector || (() => null),
    querySelectorAll: opts.querySelectorAll || (() => []),
  };
  return el;
}

const contextState = { activeElement: null };

function setup({ mobile = true, overflowTab = false } = {}) {
  contextState.activeElement = null;
  const docListeners = {};
  const mqlListeners = new Set();
  const mql = {
    matches: mobile,
    addEventListener(type, fn) { if (type === 'change') mqlListeners.add(fn); },
    setMatches(next) {
      mql.matches = next;
      mqlListeners.forEach((fn) => fn({ matches: next }));
    },
  };

  const body = makeElement('body', { classes: ['lms-page', 'lms-nav-expanded', 'lms-course-page'] });
  const wrapper = makeElement('div', { classes: ['lms-wrapper'] });
  const mobileBackdrop = makeElement('div', { classes: ['lms-mobile-backdrop'], hidden: true });
  const courseBackdrop = makeElement('div', { classes: ['lms-course-backdrop'], hidden: true });
  const collapse = makeElement('button', { classes: ['lms-global-collapse'], attrs: { 'aria-expanded': 'true' } });
  const accountBtn = makeElement('button', { classes: ['lms-account-button'] });
  const globalMenuBtn = makeElement('button', { attrs: { 'aria-expanded': 'false' } });
  const srHint = makeElement('span', { classes: ['lms-sr'], textContent: ' 하위 메뉴 열기' });

  const mobileSwitcher = makeElement('button', {
    classes: ['lms-mobile-heading', 'lms-mobile-switcher'],
    attrs: { 'aria-expanded': 'false', 'aria-controls': 'lms-course-menu' },
    querySelector: (sel) => (sel === '.lms-sr' ? srHint : null),
  });
  const desktopCourseBtn = makeElement('button', {
    attrs: { 'aria-expanded': 'true' },
  });
  const quickSearchBtn = makeElement('button');

  const notifLink = makeElement('button');
  const notifTray = makeElement('section', {
    id: 'lms-notifications',
    classes: ['lms-tray'],
    hidden: true,
    querySelector: (sel) => (sel === 'button,a' ? notifLink : null),
  });
  const notifBtn = makeElement('button', {
    classes: ['lms-mobile-bell'],
    dataset: { lmsPanel: 'lms-notifications' },
    attrs: { 'aria-expanded': 'false' },
  });

  const courseActiveLink = makeElement('a', { attrs: { 'aria-current': 'page' } });
  const courseOtherLink = makeElement('a');
  const courseMenu = makeElement('aside', {
    id: 'lms-course-menu',
    classes: ['lms-course-menu'],
    querySelector: (sel) => (sel === 'a[aria-current="page"], a' ? courseActiveLink : null),
    querySelectorAll: (sel) => (sel === 'a' ? [courseActiveLink, courseOtherLink] : []),
  });

  const activeTab = makeElement('a', { attrs: { 'aria-current': 'page' } });
  const tabsNav = makeElement('nav', {
    classes: ['lms-settings-tabs'],
    scrollWidth: overflowTab ? 480 : 300,
    clientWidth: 300,
    querySelector: (sel) => (sel.includes('aria-current="page"') ? activeTab : null),
  });

  const byId = {
    'lms-course-menu': courseMenu,
    'lms-notifications': notifTray,
  };
  const allMap = {
    '.lms-tray': [notifTray],
    '[data-lms-panel]': [notifBtn],
    '[data-lms-menu]': [globalMenuBtn],
    '.lms-mobile-header [data-lms-course-toggle]': [mobileSwitcher],
    '.lms-breadcrumb [data-lms-course-toggle]': [desktopCourseBtn],
    '.lms-tray-close': [],
    '[data-lms-course-toggle]': [mobileSwitcher, desktopCourseBtn],
    '[data-lms-quick-search]': [quickSearchBtn],
    '.ui-tabs, .lms-settings-tabs, .op-view-tabs': [tabsNav],
  };
  const oneMap = {
    '.lms-wrapper': wrapper,
    '.lms-mobile-backdrop': mobileBackdrop,
    '.lms-global-collapse': collapse,
    '.lms-account-button': accountBtn,
    '.lms-course-backdrop': courseBackdrop,
    'details.wiki-mobile-nav': null,
  };

  const context = {
    document: {
      body,
      getElementById: (id) => byId[id] || null,
      querySelector: (sel) => oneMap[sel] ?? null,
      querySelectorAll: (sel) => allMap[sel] || [],
      addEventListener: (type, fn) => { (docListeners[type] ||= []).push(fn); },
    },
    window: {
      addEventListener() {},
      bookmembersLoadInbox() {},
    },
    navigator: {},
    matchMedia: (query) => (query === '(max-width:767px)' ? mql : { matches: !mobile, addEventListener() {} }),
    fetch: async () => ({ ok: true, json: async () => [] }),
  };

  vm.runInNewContext(SOURCE, context);

  return {
    body,
    mql,
    courseBackdrop,
    mobileBackdrop,
    mobileSwitcher,
    desktopCourseBtn,
    globalMenuBtn,
    notifBtn,
    notifTray,
    quickSearchBtn,
    courseActiveLink,
    srHint,
    activeTab,
    fireDoc: (type, event = {}) => (docListeners[type] || []).forEach((fn) => fn(event)),
  };
}

test('mobile switcher opens and closes course menu and backdrop cleanly', () => {
  const s = setup({ mobile: true });
  assert.equal(s.body.classList.contains('lms-course-mobile-open'), false);
  assert.equal(s.courseBackdrop.hidden, true);
  assert.equal(s.mobileSwitcher.getAttribute('aria-expanded'), 'false');

  s.mobileSwitcher.fire('click', { detail: 1 });
  assert.equal(s.body.classList.contains('lms-course-mobile-open'), true);
  assert.equal(s.courseBackdrop.hidden, false);
  assert.equal(s.mobileSwitcher.getAttribute('aria-expanded'), 'true');
  assert.equal(s.srHint.textContent, ' 하위 메뉴 닫기');
  assert.equal(s.courseActiveLink.focusCount, 0);

  s.mobileSwitcher.fire('click', { detail: 1 });
  assert.equal(s.body.classList.contains('lms-course-mobile-open'), false);
  assert.equal(s.courseBackdrop.hidden, true);
  assert.equal(s.mobileSwitcher.getAttribute('aria-expanded'), 'false');
  assert.equal(s.srHint.textContent, ' 하위 메뉴 열기');
});

test('keyboard activation focuses first/current menu item and Escape restores focus to switcher', () => {
  const s = setup({ mobile: true });
  s.mobileSwitcher.fire('click', { detail: 0 });
  assert.equal(s.body.classList.contains('lms-course-mobile-open'), true);
  assert.equal(s.courseActiveLink.focusCount, 1);

  const before = s.mobileSwitcher.focusCount;
  s.fireDoc('keydown', { key: 'Escape' });
  assert.equal(s.body.classList.contains('lms-course-mobile-open'), false);
  assert.equal(s.courseBackdrop.hidden, true);
  assert.equal(s.mobileSwitcher.focusCount, before + 1);
});

test('clicking backdrop or a course menu link closes the dropdown on mobile', () => {
  const s = setup({ mobile: true });
  s.mobileSwitcher.fire('click', { detail: 1 });
  assert.equal(s.body.classList.contains('lms-course-mobile-open'), true);

  s.courseBackdrop.fire('click');
  assert.equal(s.body.classList.contains('lms-course-mobile-open'), false);
  assert.equal(s.courseBackdrop.hidden, true);

  s.mobileSwitcher.fire('click', { detail: 1 });
  assert.equal(s.body.classList.contains('lms-course-mobile-open'), true);
  s.courseActiveLink.fire('click');
  assert.equal(s.body.classList.contains('lms-course-mobile-open'), false);
});

test('global drawer, notification tray, and quick search are mutually exclusive with switcher', () => {
  const s = setup({ mobile: true });

  s.mobileSwitcher.fire('click', { detail: 1 });
  assert.equal(s.body.classList.contains('lms-course-mobile-open'), true);

  // Opening global drawer closes course dropdown.
  s.globalMenuBtn.fire('click');
  assert.equal(s.body.classList.contains('lms-mobile-open'), true);
  assert.equal(s.body.classList.contains('lms-course-mobile-open'), false);
  assert.equal(s.courseBackdrop.hidden, true);

  // Opening course switcher closes global drawer.
  s.mobileSwitcher.fire('click', { detail: 1 });
  assert.equal(s.body.classList.contains('lms-course-mobile-open'), true);
  assert.equal(s.body.classList.contains('lms-mobile-open'), false);

  // Opening notification tray closes course dropdown.
  s.notifBtn.fire('click');
  assert.equal(s.notifTray.hidden, false);
  assert.equal(s.body.classList.contains('lms-course-mobile-open'), false);

  // Clicking switcher closes open tray, and quick search closes switcher.
  s.mobileSwitcher.fire('click', { detail: 1 });
  assert.equal(s.notifTray.hidden, true);
  assert.equal(s.body.classList.contains('lms-course-mobile-open'), true);
  s.quickSearchBtn.fire('click');
  assert.equal(s.body.classList.contains('lms-course-mobile-open'), false);
});

test('leaving mobile viewport cleans up mobile course menu and desktop toggle only hides sidebar', () => {
  const s = setup({ mobile: true });
  s.mobileSwitcher.fire('click', { detail: 1 });
  assert.equal(s.body.classList.contains('lms-course-mobile-open'), true);

  s.mql.setMatches(false);
  assert.equal(s.body.classList.contains('lms-course-mobile-open'), false);
  assert.equal(s.courseBackdrop.hidden, true);

  s.desktopCourseBtn.fire('click', { detail: 1 });
  assert.equal(s.body.classList.contains('lms-course-hidden'), true);
  assert.equal(s.body.classList.contains('lms-course-mobile-open'), false);
  assert.equal(s.desktopCourseBtn.getAttribute('aria-expanded'), 'false');
});

test('overflowing Level-3 tab strips center their active tab on mobile load', () => {
  const nonOverflow = setup({ mobile: true, overflowTab: false });
  assert.equal(nonOverflow.activeTab.scrollCalls.length, 0);

  const overflow = setup({ mobile: true, overflowTab: true });
  assert.equal(overflow.activeTab.scrollCalls.length, 1);
  assert.equal(overflow.activeTab.scrollCalls[0].block, 'nearest');
  assert.equal(overflow.activeTab.scrollCalls[0].inline, 'center');
});
