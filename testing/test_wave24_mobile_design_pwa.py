"""Wave 24A: mobile 5-tab bar, >=44px targets, iOS 16px input lock, responsive tables,
<img> dimensions, /pre-seminar dialog + reader, unified /push-worker.js PWA."""

from __future__ import annotations

import importlib.util
import json
import os
import re
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

from bs4 import BeautifulSoup

from testing._fake_supabase import FakeSupabase
from testing.test_home_overview import fixture

os.environ.setdefault("PYTHON_DOTENV_DISABLED", "1")
os.environ.setdefault("FLASK_SECRET_KEY", "ci-test-only")
os.environ.setdefault("SUPABASE_URL", "http://127.0.0.1:9")
os.environ.setdefault("SUPABASE_SERVICE_KEY", "ci-test-only")

ROOT = Path(__file__).resolve().parents[1]


def read(path):
    return (ROOT / path).read_text(encoding="utf-8")


class Wave24Base(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.fake = FakeSupabase()
        spec = importlib.util.spec_from_file_location("_wave24_app", ROOT / "app.py")
        cls.module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = cls.module
        with patch("supabase.create_client", return_value=cls.fake):
            spec.loader.exec_module(cls.module)

    def setUp(self):
        self.fake.rows = fixture()
        self.module.app.config.update(TESTING=True, SESSION_COOKIE_SECURE=False)
        self.client = self.module.app.test_client()

    def login(self, role="member"):
        with self.client.session_transaction() as state:
            state.clear()
            state.update(user_id=2 if role in ("admin", "officer") else 1,
                         user_role=role, user_name="tester", sensitive_csrf="t")


class BottomNavTests(Wave24Base):
    def test_lms_base_defines_both_bottom_nav_variants(self):
        html = read("templates/lms_base.html")
        self.assertIn('class="lms-bottom-nav"', html)
        self.assertIn('aria-label="모바일 하단 메뉴"', html)
        # Signed-in tabs
        for label in ("홈", "강의실", "캘린더", "알림", "전체"):
            self.assertIn(label, html)
        # Guest tabs
        for label in ("참여", "아카이브"):
            self.assertIn(label, html)

    def test_signed_in_dashboard_renders_five_tab_bottom_nav_and_keeps_quick_search(self):
        self.login("member")
        dom = BeautifulSoup(self.client.get("/").data, "html.parser")
        nav = dom.select_one(".lms-bottom-nav")
        self.assertIsNotNone(nav)
        items = nav.select("a, button")
        self.assertEqual(len(items), 5)
        labels = [i.get_text(" ", strip=True) for i in items]
        self.assertEqual(labels, ["홈", "강의실", "캘린더", "알림", "전체"])
        self.assertEqual(nav.select_one('a[href="/"]')["aria-current"], "page")
        # Existing mobile header + quick search must survive.
        self.assertIsNotNone(dom.select_one(".lms-mobile-header [data-lms-quick-search]"))
        # Notification bell panel button with badge is present.
        self.assertIsNotNone(nav.select_one('button[data-lms-panel="lms-notifications"] small[data-notification-badge]'))

    def test_guest_calendar_renders_five_tab_guest_bottom_nav(self):
        dom = BeautifulSoup(self.client.get("/calendar").data, "html.parser")
        nav = dom.select_one(".lms-bottom-nav")
        self.assertIsNotNone(nav)
        items = nav.select("a, button")
        self.assertEqual(len(items), 5)
        labels = [i.get_text(" ", strip=True) for i in items]
        self.assertEqual(labels, ["홈", "참여", "캘린더", "아카이브", "전체"])


class InputLockTests(unittest.TestCase):
    LOCK = "@media (pointer: coarse), (max-width: 1024px)"

    def test_tokens_and_public_landing_have_universal_lock(self):
        for name in ("static/lms_ui_tokens.css", "static/public_landing.css"):
            css = read(name)
            self.assertIn(self.LOCK, css, name)
            self.assertIn("font-size: max(16px, 1rem)", css, name)
            self.assertIn(":is(input:not([type=\"checkbox\"]):not([type=\"radio\"]):not([type=\"hidden\"]):not([type=\"file\"]), select, textarea)", css, name)

    def test_audited_leaks_are_16px(self):
        self.assertIn(".cr-shell input,.cr-dialog input:not([type=hidden]),.cr-dialog select,.cr-dialog textarea{border:1px solid #c7cdd1;border-radius:6px;padding:9px 12px;font:inherit;font-size:16px", read("static/lms_room.css"))
        self.assertIn(".lms-page #classroom-assignment-search{width:220px;height:38px;font-size:16px", read("static/lms_classroom.css"))
        self.assertIn(".records-page :is(input:not([type=checkbox]):not([type=radio]):not([type=hidden]), select, textarea).records-text-sm { font-size: 16px; }", read("static/lms_records.css"))
        self.assertIn(".lms-page .ql-snow .ql-tooltip input[type=text] { font-size: 16px; }", read("static/lms_boards.css"))
        self.assertIn(self.LOCK, read("static/lms_auth.css"))
        self.assertIn("body.lms-page input.auth-input:not([type=checkbox]):not([type=radio]):not([type=hidden]),body.lms-page .auth-card .knu-email-group input:not([type=checkbox]):not([type=radio]):not([type=hidden]){font-size:16px}", read("static/lms_auth.css"))

    def test_widened_coarse_overrides_present(self):
        checks = {
            "static/lms_calendar.css": ".lms-page #ic-date{font-size:16px}",
            "static/lms_operations.css": ".lms-operations :is(input:not([type=checkbox]):not([type=radio]):not([type=hidden]):not([type=file]),select,textarea){font-size:16px}",
            "static/lms_admin_aux.css": ".lms-aux :is(input:not([type=checkbox]):not([type=radio]):not([type=hidden]):not([type=file]),select,textarea){font-size:16px}",
            "static/lms_attendance.css": ".attendance-learningx .attendance-report-toolbar select,.attendance-term-bar select{font-size:16px}",
            "static/wiki_editor.css": "#wiki-style, #wiki-color, #wiki-table select, #wiki-table textarea, #wiki-link input { font-size: 16px; }",
            "static/lms_wiki.css": ".wiki-search input{font-size:16px!important}",
            "static/lms_engagement.css": ".eg-wiki-draft,.eg-input,.eg-textarea,.eg-select{font-size:16px}",
            "static/lms_pre_seminar.css": ".pre-search{font-size:16px}",
            "templates/admin_pre_seminar.html": ".material-editor input:not([type=checkbox]):not([type=hidden]),.material-editor textarea,.material-editor select{font-size:16px}",
        }
        for name, expected in checks.items():
            self.assertIn(self.LOCK, read(name), name)
            self.assertIn(expected, read(name), name)


class ResponsiveTableAndImgTests(unittest.TestCase):
    def test_ui_table_scroll_defined(self):
        css = read("static/lms_ui_tokens.css")
        self.assertIn(".ui-table-scroll", css)
        self.assertIn("overflow-x: auto", css)
        self.assertIn("-webkit-overflow-scrolling: touch", css)

    def test_unwrapped_tables_are_wrapped(self):
        self.assertIn('role="region" aria-label="전체 출석 매트릭스" tabindex="0"', read("templates/admin_attendance_matrix.html"))
        self.assertIn('<div class="ui-table-scroll" role="region" aria-label="전체 출석 매트릭스" tabindex="0">', read("templates/admin_attendance_matrix.html"))
        self.assertIn('role="region" aria-label="학기 목록" tabindex="0"', read("templates/admin_term_members.html"))
        self.assertIn('<div class="ui-table-scroll" role="region" aria-label="학기 목록" tabindex="0"><table class="lms-term-list">', read("templates/admin_term_members.html"))
        self.assertIn('role="region" aria-label="위키 문법 표" tabindex="0"', read("templates/wiki/_syntax_help.html"))
        self.assertIn('<div class="ui-table-scroll" role="region" aria-label="위키 문법 표" tabindex="0"><table class="wiki-syntax-table"', read("templates/wiki/_syntax_help.html"))

    def test_pretendard_cdn_absent(self):
        for name in ("templates/seminars.html", "templates/my_term_attendance.html"):
            self.assertNotIn("cdn.jsdelivr.net/gh/orioncactus/pretendard", read(name), name)
        self.assertIn('onchange="this.form.submit()"', read("templates/seminars.html"))

    def test_img_tags_have_intrinsic_dimensions(self):
        templates = ("admin_seminars.html", "board_form.html", "board_list.html", "board_post.html",
                     "bookclub_ga_results.html", "book_suggestions.html", "book_suggestion_detail.html",
                     "engagement_form.html", "link_account.html", "manual_entry.html",
                     "profiles.html", "profile_detail.html", "records_seminar_detail.html")
        for name in templates:
            html = read("templates/" + name)
            for tag in re.findall(r"<img\b[^>]*>", html):
                self.assertIn("width=", tag, name)
                self.assertIn("height=", tag, name)


class PreSeminarTests(unittest.TestCase):
    def test_catalog_order_and_mobile_sheet_present(self):
        html = read("templates/member_pre_seminar.html")
        self.assertIn('id="pre-catalog"', html)
        self.assertIn('class="pre-catalog"', html)
        self.assertLess(html.index('class="pre-catalog"'), html.index('class="pre-detail'))
        self.assertIn('class="pre-mobile-bar"', html)
        self.assertIn('id="pre-catalog-sheet"', html)
        self.assertIn('id="pre-sheet-title"', html)
        self.assertIn('id="pre-catalog-open"', html)

    def test_mobile_catalog_hidden_under_900px(self):
        css = read("static/lms_pre_seminar.css")
        self.assertIn(".pre-catalog{display:none}", css)
        self.assertIn(".pre-mobile-bar{display:block", css)
        self.assertIn(".pre-catalog-sheet", css)
        self.assertIn("overscroll-behavior", css)

    def test_reader_has_progress_scrollspy_anchor_copy_without_alert(self):
        js = read("static/pre_seminar_reader.js")
        self.assertIn("pre-read-progress", js)
        self.assertIn("IntersectionObserver", js)
        self.assertIn("pre-anchor-copy", js)
        self.assertIn("navigator.clipboard", js)
        self.assertNotIn("alert(", js)
        self.assertIn("matchMedia('(max-width: 900px)')", js)
        self.assertIn("pre-catalog-sheet", js)


class PwaRouteTests(Wave24Base):
    def test_offline_route_public_cacheable_no_cookie(self):
        r = self.client.get("/offline")
        self.assertEqual(r.status_code, 200)
        self.assertIn("오프라인 상태입니다", r.get_data(as_text=True))
        self.assertIn("Cache-Control", r.headers)
        self.assertIn("public, max-age=300", r.headers["Cache-Control"])
        self.assertNotIn("Set-Cookie", r.headers)

    def test_push_worker_etag_no_cache_and_304(self):
        r = self.client.get("/push-worker.js")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.headers["Cache-Control"], "no-cache")
        self.assertEqual(r.headers["Service-Worker-Allowed"], "/")
        self.assertIn("ETag", r.headers)
        self.assertNotIn("Set-Cookie", r.headers)
        etag = r.headers["ETag"]
        for validator in (etag, f'W/{etag}', f'"other", W/{etag}', '*'):
            with self.subTest(validator=validator):
                r2 = self.client.get("/push-worker.js", headers={"If-None-Match": validator})
                self.assertEqual(r2.status_code, 304)
                self.assertEqual(r2.headers["ETag"], etag)
                self.assertEqual(r2.headers["Cache-Control"], "no-cache")
                self.assertEqual(r2.headers["Service-Worker-Allowed"], "/")
                self.assertNotIn("Set-Cookie", r2.headers)

    def test_manifest_has_id_shortcuts_and_icons(self):
        data = self.client.get("/manifest.webmanifest").get_json()
        self.assertEqual(data["id"], "/")
        self.assertEqual(data["lang"], "ko")
        self.assertEqual(data["start_url"], "/")
        self.assertEqual(data["scope"], "/")
        self.assertIn("description", data)
        self.assertEqual([s["url"] for s in data["shortcuts"]], ["/seminars", "/calendar", "/pre-seminar", "/archive"])
        icons = {i["sizes"]: i for i in data["icons"]}
        for size, filename in (("192x192", "icon-192.png"), ("512x512", "icon-512.png")):
            self.assertEqual(icons[size]["type"], "image/png")
            self.assertEqual(icons[size]["purpose"], "any maskable")
            self.assertIn(filename, icons[size]["src"])

    def test_worker_script_has_unified_pwa_features_and_no_sw_js(self):
        src = read("push-worker.js")
        self.assertIn("addEventListener('push'", src)
        self.assertIn("addEventListener('notificationclick'", src)
        self.assertIn("CACHE_NAME", src)
        self.assertIn("OFFLINE_URL", src)
        self.assertIn("IMMUTABLE_STATIC_RE", src)
        self.assertIn("addEventListener('install'", src)
        self.assertIn("addEventListener('activate'", src)
        self.assertIn("addEventListener('fetch'", src)
        self.assertNotIn("/sw.js", src)


class ImpeccableCleanTests(unittest.TestCase):
    def test_no_active_accent_on_rounded_or_side_tab(self):
        self.assertNotIn("border-top:3px solid #d20f17", read("static/lms_archive.css"))
        self.assertNotIn("border-top:3px solid #d20f17", read("templates/public_archive_book.html"))
        self.assertNotIn("border-left:5px solid #d20f17", read("static/lms_term_membership.css"))
        self.assertNotIn("inset 3px 0 0 #d20f17", read("static/quick_search.css"))


if __name__ == "__main__":
    unittest.main()
