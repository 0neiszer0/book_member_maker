"""Unit and CSS contract tests for Option A mobile section switcher & Level-3 tabs."""
from __future__ import annotations

import importlib.util
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

from bs4 import BeautifulSoup

from testing._fake_supabase import FakeSupabase
from testing.test_home_overview import fixture

os.environ.setdefault("PYTHON_DOTENV_DISABLED", "1")
os.environ.setdefault("FLASK_SECRET_KEY", "mobile-switcher-test-only")
os.environ.setdefault("SUPABASE_URL", "http://127.0.0.1:9")
os.environ.setdefault("SUPABASE_SERVICE_KEY", "mobile-switcher-test-only")

ROOT = Path(__file__).resolve().parents[1]


def read(relpath: str) -> str:
    return (ROOT / relpath).read_text(encoding="utf-8")


class MobileHeaderSwitcherTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.fake = FakeSupabase()
        spec = importlib.util.spec_from_file_location("_mobile_switcher_app", ROOT / "app.py")
        cls.module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = cls.module
        with patch("supabase.create_client", return_value=cls.fake):
            spec.loader.exec_module(cls.module)

    def setUp(self):
        rows = fixture()
        rows["members"][0].update(gender="F", email="member@example.test")
        rows["members"][1].update(gender="M", email="admin@example.test")
        rows["boards"] = [
            {
                "id": "board",
                "name": "공지사항",
                "slug": "notices",
                "board_type": "general",
                "read_role": "member",
                "write_role": "officer",
                "allow_comments": True,
                "is_active": True,
            },
            {
                "id": "club-board",
                "name": "동아리 게시판",
                "slug": "club-board",
                "board_type": "general",
                "read_role": "member",
                "write_role": "member",
                "allow_comments": True,
                "is_active": True,
            },
        ]
        rows["posts"] = []
        self.fake.rows = rows
        self.module.app.config.update(TESTING=True, SESSION_COOKIE_SECURE=False)
        self.client = self.module.app.test_client()

    def login(self, role: str = "admin"):
        with self.client.session_transaction() as state:
            state.clear()
            state.update(
                user_id=2 if role in ("admin", "officer") else 1,
                user_role=role,
                user_name="테스트 사용자",
                sensitive_csrf="mobile-switcher-csrf",
            )

    def assert_course_switcher(self, path: str, expected_title: str, expected_context: str | None):
        resp = self.client.get(path)
        self.assertEqual(resp.status_code, 200, path)
        dom = BeautifulSoup(resp.data, "html.parser")
        header = dom.select_one(".lms-mobile-header")
        self.assertIsNotNone(header, path)
        toggles = header.select("[data-lms-course-toggle]")
        self.assertEqual(len(toggles), 1, f"{path}: expected single switcher button, got {len(toggles)}")
        btn = toggles[0]
        self.assertIn("lms-mobile-switcher", btn.get("class", []), path)
        self.assertEqual(btn.get("aria-controls"), "lms-course-menu", path)
        self.assertEqual(btn.get("aria-expanded"), "false", path)
        self.assertEqual(btn.get("aria-haspopup"), "true", path)
        self.assertIsNotNone(btn.select_one(".lms-mobile-switcher-caret"), path)
        title_el = btn.select_one(".lms-mobile-switcher-title")
        self.assertIsNotNone(title_el, path)
        self.assertEqual(title_el.get_text(strip=True), expected_title, path)
        ctx_el = btn.select_one(".lms-mobile-course-name")
        if expected_context is None:
            self.assertIsNone(ctx_el, path)
        else:
            self.assertIsNotNone(ctx_el, path)
            self.assertEqual(ctx_el.get_text(strip=True), expected_context, path)
        # Ensure far-right bell + quick search survive and zero old right-edge chevron exists.
        self.assertIsNotNone(header.select_one("[data-lms-menu]"), path)
        self.assertIsNotNone(header.select_one("[data-lms-quick-search]"), path)
        self.assertIsNotNone(header.select_one(".lms-mobile-bell"), path)
        backdrop = dom.select_one(".lms-course-backdrop")
        self.assertIsNotNone(backdrop, path)
        self.assertTrue(backdrop.has_attr("hidden"), path)
        return dom

    def test_course_and_admin_pages_use_centered_switcher_without_far_right_chevron(self):
        self.login("admin")
        self.assert_course_switcher("/admin/dashboard", "운영 홈", "전체 운영")

        term_members = self.assert_course_switcher("/admin/term_members?term_id=term", "학기 관리", "전체 운영")
        self.assertIsNotNone(term_members.select_one(".lms-settings-tabs"))

        settings_dom = self.assert_course_switcher("/operations/settings", "전체 설정", "전체 운영")
        self.assertIsNotNone(settings_dom.select_one(".lms-settings-tabs"))

        seminars_dom = self.client.get("/seminars?term_id=term")
        self.assertEqual(seminars_dom.status_code, 200)
        sem_soup = BeautifulSoup(seminars_dom.data, "html.parser")
        btn = sem_soup.select_one(".lms-mobile-header .lms-mobile-switcher")
        self.assertIsNotNone(btn)
        self.assertIsNotNone(btn.select_one(".lms-mobile-course-name"))
        self.assertEqual(btn.select_one(".lms-mobile-course-name").get_text(strip=True), "2026-2학기")

    def test_board_routes_and_duplicate_eyebrow_suppression(self):
        self.login("member")
        self.assert_course_switcher("/board/notices", "공지사항", "동아리 게시판")
        # When board/section name matches context eyebrow, duplicate .lms-mobile-course-name must be omitted.
        self.assert_course_switcher("/board/club-board", "동아리 게시판", None)

    def test_non_course_routes_render_static_heading_without_switcher_or_backdrop(self):
        self.login("member")
        for path in ("/", "/calendar", "/club-room"):
            with self.subTest(path=path):
                resp = self.client.get(path)
                self.assertEqual(resp.status_code, 200, path)
                dom = BeautifulSoup(resp.data, "html.parser")
                header = dom.select_one(".lms-mobile-header")
                self.assertIsNotNone(header, path)
                self.assertEqual(header.select("[data-lms-course-toggle]"), [], path)
                self.assertIsNone(header.select_one(".lms-mobile-switcher"), path)
                self.assertIsNotNone(header.select_one(".lms-mobile-heading-title"), path)
                self.assertIsNone(dom.select_one(".lms-course-backdrop"), path)
                self.assertIsNotNone(header.select_one("[data-lms-quick-search]"), path)

    def test_stylesheet_contracts_unify_touch_targets_and_avoid_sticky_header(self):
        lms_css = read("static/lms.css")
        self.assertIn(".lms-course-backdrop{display:none}", lms_css)
        self.assertIn(".lms-mobile-switcher", lms_css)
        self.assertIn(".lms-course-mobile-open .lms-course-menu{display:block;animation:lms-course-drop .16s ease-out}", lms_css)
        self.assertIn(".lms-course-mobile-open .lms-course-backdrop", lms_css)
        self.assertIn("content:'현재'", lms_css)
        self.assertIn(".lms-course-menu .lms-classroom-nav a{", lms_css)
        self.assertIn("min-height:44px", lms_css)
        self.assertIn(".lms-mobile-header button.lms-mobile-switcher{", lms_css)
        self.assertIn("min-height:44px", lms_css)
        # Header must stay relative (not sticky) so existing top:0 sticky toolbars never collide.
        self.assertIn(".lms-mobile-header{position:relative;z-index:98;", lms_css)
        self.assertIn(".lms-course-mobile-open .lms-course-menu{animation:none}", lms_css)

        tokens_css = read("static/lms_ui_tokens.css")
        self.assertIn("min-width: 44px;\n  min-height: 44px;", tokens_css)
        self.assertIn("min-height: 44px;\n    padding: 6px 14px;\n    flex: 0 0 auto;", tokens_css)

        imp_css = read("static/lms_improvements.css")
        self.assertIn(".lms-settings-tabs a{min-height:44px;flex:0 0 auto;white-space:nowrap}", imp_css)

        ops_css = read("static/lms_operations.css")
        self.assertIn(".lms-operations .op-view-tab{min-height:44px;white-space:nowrap;flex:0 0 auto}", ops_css)


if __name__ == "__main__":
    unittest.main()
