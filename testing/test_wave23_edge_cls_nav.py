"""Wave 23: anonymous-v1 cache contract, guest CSRF decoupling, externalised assets, safe speculation."""

from __future__ import annotations

import gzip
import importlib.util
import json
import os
import re
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

from testing._fake_supabase import FakeSupabase
from testing.test_home_overview import fixture

os.environ.setdefault("PYTHON_DOTENV_DISABLED", "1")
os.environ.setdefault("FLASK_SECRET_KEY", "ci-test-only")
os.environ.setdefault("SUPABASE_URL", "http://127.0.0.1:9")
os.environ.setdefault("SUPABASE_SERVICE_KEY", "ci-test-only")

ROOT = Path(__file__).resolve().parents[1]
PUBLIC_CC = "public, max-age=0, s-maxage=60, must-revalidate"
GZIP = {"Accept-Encoding": "gzip, deflate, br"}


def read(path):
    return (ROOT / path).read_text(encoding="utf-8")


class Wave23Base(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.fake = FakeSupabase()
        spec = importlib.util.spec_from_file_location("_wave23_app", ROOT / "app.py")
        cls.module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = cls.module
        with patch("supabase.create_client", return_value=cls.fake):
            spec.loader.exec_module(cls.module)
        archive = json.loads(read("content/public_archive.json"))
        cls.archive_slug = archive["books"][0]["slug"]
        pre = json.loads(read("content/member_pre_seminar_materials.json"))
        cls.pre_slug = pre["books"][0]["slug"]

    def setUp(self):
        rows = fixture()
        rows["members"][0].update(gender="F", email="member@example.test", role="member")
        rows["members"][1].update(gender="M", email="admin@example.test", role="admin")
        self.fake.rows = rows
        self.module.app.config.update(TESTING=True, SESSION_COOKIE_SECURE=False)
        self.client = self.module.app.test_client()

    def login(self, role="member"):
        with self.client.session_transaction() as state:
            state.clear()
            state.update(user_id=2 if role in ("admin", "officer") else 1, user_role=role, user_name="tester",
                         sensitive_csrf="t")

    def public_paths(self):
        return ["/", "/landing", "/archive", "/archive/" + self.archive_slug,
                "/pre-seminar", "/pre-seminar/" + self.pre_slug]


class AnonymousContractTests(Wave23Base):
    def test_anonymous_queryless_public_pages_are_shareable_and_cookie_free(self):
        for path in self.public_paths():
            with self.subTest(path=path):
                r = self.client.get(path)
                self.assertEqual(r.status_code, 200)
                self.assertEqual(r.headers["X-App-Public-Cacheable"], "anonymous-v1")
                self.assertEqual(r.headers["Cache-Control"], PUBLIC_CC)
                self.assertNotIn("Set-Cookie", r.headers)
                self.assertNotIn("cookie", ", ".join(r.headers.getlist("Vary")).lower())
                head = self.client.head(path)
                self.assertEqual(head.headers.get("X-App-Public-Cacheable"), "anonymous-v1")

    def test_query_session_cookie_and_authorization_make_responses_private(self):
        for path in ("/archive?q=a", "/archive?semester=x", "/pre-seminar?semester=x",
                     "/pre-seminar?book=" + self.pre_slug):
            r = self.client.get(path)
            self.assertNotIn("X-App-Public-Cacheable", r.headers, path)
            self.assertEqual(r.headers["Cache-Control"], "private, no-store", path)
        r = self.client.get("/archive", headers={"Authorization": "Bearer x"})
        self.assertNotIn("X-App-Public-Cacheable", r.headers)
        self.assertEqual(r.headers["Cache-Control"], "private, no-store")
        self.client.set_cookie("session", "stale")
        for path in self.public_paths():
            r = self.client.get(path)
            self.assertNotIn("X-App-Public-Cacheable", r.headers, path)
            self.assertEqual(r.headers["Cache-Control"], "private, no-store", path)

    def test_logged_in_and_staff_pages_stay_private(self):
        for role in ("member", "admin"):
            self.login(role)
            for path in ("/archive", "/archive/" + self.archive_slug, "/pre-seminar", "/pre-seminar/" + self.pre_slug):
                r = self.client.get(path, headers=GZIP)
                self.assertNotIn("X-App-Public-Cacheable", r.headers, (role, path))
                self.assertEqual(r.headers["Cache-Control"], "private, no-store", (role, path))
                self.assertNotEqual(r.headers.get("Content-Encoding"), "gzip", (role, path))
                self.assertNotIn("speculationrules", r.get_data(as_text=True), (role, path))

    def test_session_write_on_public_route_revokes_marker(self):
        app = self.module.app

        # The probe marks a response while the session is non-empty; the strict predicate must refuse it.
        with app.test_request_context("/__probe", headers=GZIP):
            from flask import session
            session["probe"] = 1
            from public_archive_routes import mark_anonymous_public_response
            from flask import make_response
            resp = mark_anonymous_public_response(make_response("x" * 3000))
            self.assertNotIn("X-App-Public-Cacheable", resp.headers)
            self.assertEqual(resp.headers["Cache-Control"], "private, no-store")

    def test_save_session_revokes_marker_when_cookie_or_query_involved(self):
        from flask import make_response
        app = self.module.app
        iface = app.session_interface
        cases = [("/x?a=1", {}), ("/x", {"Authorization": "Bearer x"})]
        for url, headers in cases:
            with app.test_request_context(url, headers=headers):
                resp = make_response("ok")
                resp.headers["X-App-Public-Cacheable"] = "anonymous-v1"
                resp.headers["Cache-Control"] = PUBLIC_CC
                iface.save_session(app, app.session_interface.open_session(app, __import__("flask").request) or
                                   iface.make_null_session(app), resp)
                self.assertNotIn("X-App-Public-Cacheable", resp.headers, url)
                self.assertEqual(resp.headers["Cache-Control"], "private, no-store", url)
        with app.test_request_context("/x"):
            resp = make_response("ok")
            resp.headers["X-App-Public-Cacheable"] = "anonymous-v1"
            resp.headers["Vary"] = "Cookie"
            from flask import session
            session.get("user_id")
            iface.save_session(app, session._get_current_object(), resp)
            self.assertEqual(resp.headers.get("X-App-Public-Cacheable"), "anonymous-v1")
            self.assertNotIn("cookie", (resp.headers.get("Vary") or "").lower())


class GzipTests(Wave23Base):
    def test_origin_gzip_only_for_anonymous_public_html(self):
        plain = self.client.get("/archive").get_data()
        r = self.client.get("/archive", headers=GZIP)
        self.assertEqual(r.headers["Content-Encoding"], "gzip")
        self.assertEqual(r.headers.getlist("Vary"), ["Accept-Encoding"])
        self.assertEqual(int(r.headers["Content-Length"]), len(r.data))
        self.assertEqual(gzip.decompress(r.data), plain)
        self.assertLess(len(r.data), len(plain))

    def test_gzip_negotiation_edges(self):
        for header in ("gzip;q=0", "identity", "br", "", "gzip; q=0.0"):
            r = self.client.get("/archive", headers={"Accept-Encoding": header})
            self.assertNotIn("Content-Encoding", r.headers, header)
        for header in ("deflate, gzip", "gzip;q=0.5", "GZIP"):
            self.assertEqual(self.client.get("/archive", headers={"Accept-Encoding": header}).headers.get("Content-Encoding"),
                             "gzip", header)

    def test_kill_switch_and_private_routes_never_gzip(self):
        with patch.dict(os.environ, {"ENABLE_ORIGIN_PUBLIC_GZIP": "false"}):
            self.assertNotIn("Content-Encoding", self.client.get("/archive", headers=GZIP).headers)
        for path in ("/archive?q=a", "/login", "/signup", "/club-room", "/calendar",
                     "/api/club-room/schedule?date=2099-10-05", "/api/club-room/csrf"):
            r = self.client.get(path, headers=GZIP)
            self.assertNotEqual(r.headers.get("Content-Encoding"), "gzip", path)
        self.login("admin")
        for path in ("/", "/admin/dashboard", "/seminars"):
            self.assertNotEqual(self.client.get(path, headers=GZIP).headers.get("Content-Encoding"), "gzip", path)


class SpeculativeGuardTests(Wave23Base):
    BLOCKED = ("/login", "/logout", "/signup", "/seminars", "/club-room", "/calendar", "/wiki", "/wiki/x",
               "/admin/dashboard", "/api/search", "/api/club-room/csrf", "/topics/1", "/brick/1", "/review/1",
               "/archive?q=a", "/pre-seminar?book=x")

    def test_prefetch_and_prerender_allowlist(self):
        for header in ("Sec-Purpose", "Purpose"):
            for value in ("prefetch", "prefetch;anonymous-client-ip", "prerender", "Prefetch, prerender"):
                for path in self.BLOCKED:
                    r = self.client.get(path, headers={header: value})
                    self.assertEqual(r.status_code, 403, (header, value, path))
                    self.assertIn("no-store", r.headers["Cache-Control"], path)
        for method in ("post", "put", "delete"):
            r = getattr(self.client, method)("/archive", headers={"Sec-Purpose": "prefetch"})
            self.assertEqual(r.status_code, 403, method)

    def test_allowed_public_speculation_and_normal_navigation(self):
        for path in self.public_paths() + ["/static/theme.css"]:
            r = self.client.get(path, headers={"Sec-Purpose": "prefetch"})
            self.assertEqual(r.status_code, 200, path)
        self.assertEqual(self.client.get("/login").status_code, 200)
        self.assertNotEqual(self.client.get("/logout").status_code, 403)


class GuestRoomCsrfTests(Wave23Base):
    def test_guest_room_and_calendar_set_no_cookie_and_render_skeleton(self):
        for path in ("/club-room", "/calendar"):
            r = self.client.get(path)
            self.assertEqual(r.status_code, 200, path)
            self.assertNotIn("Set-Cookie", r.headers, path)
            html = r.get_data(as_text=True)
            self.assertIn('data-csrf=""', html)
            self.assertIn('id="ic-content"', html)
            self.assertIn("ic-skeleton", html)
            self.assertEqual(html.count('class="ic-weekday"'), 7)
            self.assertEqual(html.count('<div class="ic-cell"></div>'), 35)

    def test_csrf_endpoint_issues_token_and_unlocks_posts(self):
        r = self.client.get("/api/club-room/csrf")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.headers["Cache-Control"], "no-store")
        token = r.json["csrf"]
        self.assertTrue(token)
        with self.client.session_transaction() as state:
            self.assertEqual(state["room_csrf"], token)
        self.assertEqual(self.client.get("/api/club-room/csrf").json["csrf"], token)
        url = "/api/club-room/bookings/00000000-0000-4000-8000-000000000000"
        self.assertEqual(self.client.post(url, json={}).status_code, 403)
        self.assertEqual(self.client.post(url, json={}, headers={"X-Room-CSRF": "bad"}).status_code, 403)
        self.assertNotEqual(self.client.post(url, json={}, headers={"X-Room-CSRF": token}).status_code, 403)

    def test_room_js_fetches_csrf_lazily_and_css_reserves_height(self):
        js = read("static/club_room.js")
        self.assertIn("/api/club-room/csrf", js)
        self.assertRegex(js, r"await ensureCsrf\(\)")
        css = read("static/lms_calendar.css")
        self.assertIn("#ic-content{min-height:552px}", css)
        self.assertIn("#ic-content{min-height:620px}", css)


class ExternalisedAssetTests(Wave23Base):
    def test_pre_seminar_and_archive_use_external_assets(self):
        pre = self.client.get("/pre-seminar/" + self.pre_slug).get_data(as_text=True)
        arc = self.client.get("/archive").get_data(as_text=True)
        for html in (pre, arc):
            for body in re.findall(r"<style(?![^>]*data-critical-theme)[^>]*>(.*?)</style>", html, re.S):
                self.assertLess(len(body), 400)
        self.assertIn("lms_pre_seminar.css", pre)
        self.assertIn("pre_seminar_reader.js", pre)
        self.assertRegex(pre, r'<script src="[^"]*pre_seminar_reader\.js[^"]*" defer>')
        self.assertIn("lms_archive.css", arc)
        self.assertNotIn("var detail=document.querySelector('.pre-detail')", pre)

    def test_content_visibility_rules(self):
        arc = read("static/lms_archive.css")
        self.assertRegex(arc, r"\.arc-card\{content-visibility:auto;contain-intrinsic-size:auto 220px\}")
        self.assertRegex(arc, r"\.arc-program-card\{content-visibility:auto;contain-intrinsic-size:auto 240px\}")
        self.assertRegex(arc, r"\.arc-programs\{content-visibility:auto;contain-intrinsic-size:auto 520px\}")
        pre = read("static/lms_pre_seminar.css")
        self.assertIn("content-visibility:auto;contain-intrinsic-size:auto 260px", pre)
        self.assertNotRegex(pre, r"\.pre-catalog\s*\{[^}]*content-visibility")
        self.assertNotRegex(pre, r"#pre-catalog\s*\{[^}]*content-visibility")

    def test_view_transition_css(self):
        for name in ("static/public_landing.css", "static/lms_ui_tokens.css"):
            self.assertRegex(read(name), r"@view-transition\s*\{\s*navigation:\s*auto")


class SpeculationRulesTests(Wave23Base):
    FORBIDDEN = re.compile(
        r"/(login|logout|signup|admin|wiki|api|auth|oauth|brick|review|topics|club-room|calendar|seminars|boards|records)(/|$|\?)")

    def rules(self, html):
        return [json.loads(x) for x in re.findall(r'<script type="speculationrules">(.*?)</script>', html, re.S)]

    def test_anonymous_public_pages_emit_rules_and_safe_annotations_only(self):
        for path in self.public_paths():
            html = self.client.get(path).get_data(as_text=True)
            rules = self.rules(html)
            self.assertEqual(len(rules), 1, path)
            rule = rules[0]["prefetch"][0]
            self.assertEqual(rule["eagerness"], "moderate")
            self.assertEqual(rule["where"]["and"][0], {"selector_matches": "a[data-public-speculation]"})
            self.assertIn("login|logout|signup|admin|wiki|api", json.dumps(rule))
            for tag in re.findall(r"<a\b[^>]*data-public-speculation[^>]*>", html):
                href = re.search(r'href="([^"]*)"', tag).group(1)
                self.assertNotIn("?", href, (path, href))
                self.assertRegex(href, r"^/(?:archive(?:/[^/]+)?|pre-seminar(?:/[^/]+)?)?$", (path, href))
                self.assertIsNone(self.FORBIDDEN.search(href), (path, href))

    def test_rules_absent_for_logged_in_login_query_and_room(self):
        for path in ("/login", "/club-room", "/calendar", "/archive?q=a", "/pre-seminar?semester=x"):
            self.assertEqual(self.rules(self.client.get(path).get_data(as_text=True)), [], path)
        for role in ("member", "admin"):
            self.login(role)
            for path in ("/pre-seminar", "/archive", "/", "/admin/dashboard"):
                html = self.client.get(path).get_data(as_text=True)
                self.assertNotIn("speculationrules", html, (role, path))
        self.client.get("/logout")
        html = self.client.get("/pre-seminar/" + self.pre_slug).get_data(as_text=True)
        self.assertIn("speculationrules", html)


if __name__ == "__main__":
    unittest.main()
