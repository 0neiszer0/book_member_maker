"""Wave 25A-2: admin queues, mobile home hub, lazy Ctrl+K catalog, archive filter, lazy Quill, Kyobo helper."""
import importlib
import os
import re
import unittest
from datetime import date, datetime, timezone
from pathlib import Path
from unittest.mock import patch

from bs4 import BeautifulSoup

from home_overview import member_seminar_summary
from testing._fake_supabase import FakeSupabase
from testing.test_home_overview import fixture

os.environ.setdefault('PYTHON_DOTENV_DISABLED', '1')
os.environ.setdefault('FLASK_SECRET_KEY', 'home-test-only')
os.environ.setdefault('SUPABASE_URL', 'http://127.0.0.1:9')
os.environ.setdefault('SUPABASE_SERVICE_KEY', 'home-test-only')

ROOT = Path(__file__).resolve().parents[1]
NO_STORE = 'private, no-store, max-age=0'


class HubRouteTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.module = importlib.import_module('app')
        cls.module.app.config.update(TESTING=True, SECRET_KEY='home-test-only')

    def setUp(self):
        self.db = FakeSupabase(fixture())
        patcher = patch.object(self.module, 'supabase', self.db)
        patcher.start()
        self.addCleanup(patcher.stop)
        for target in (patch.object(self.module, 'member_seminar_summary',
                                    side_effect=lambda db, mid: member_seminar_summary(db, mid, date(2026, 9, 22))),
                       patch('attendance_routes.datetime')):
            mocked = target.start()
            self.addCleanup(target.stop)
            if hasattr(mocked, 'now'):
                mocked.now.return_value = datetime(2026, 9, 23, tzinfo=timezone.utc)
        self.client = self.module.app.test_client()

    def login(self, mid=1, role='member', preview=False):
        with self.client.session_transaction() as state:
            state.clear()
            state.update(user_id=mid, user_role=role, user_name='테스트 회원', auth_provider='kakao')
            if preview:
                state['member_preview'] = True

    def catalog(self):
        response = self.client.get('/api/quick-search/catalog')
        self.assertEqual(response.status_code, 200)
        return response, response.get_json()

    # --- admin queues & orphan templates ---
    def test_admin_queues_render_counts_and_tolerate_missing_tables(self):
        self.login(2, 'admin')
        html = self.client.get('/admin/dashboard?term_id=term&session_id=wed').get_data(as_text=True)
        self.assertIn('실시간 처리 대기 큐', html)
        self.assertIn('가입·연결 승인 대기', html)
        self.assertIn('/admin/bug-reports', html)

    def test_admin_queue_counts_use_live_rows(self):
        self.db.rows['notifications'] = [
            {'id': 1, 'status': 'pending', 'type': 'new_user_request'},
            {'id': 2, 'status': 'pending', 'type': 'account_link_request'},
            {'id': 3, 'status': 'pending', 'type': 'absence_request'},
            {'id': 4, 'status': 'done', 'type': 'new_user_request'}]
        self.db.rows['bug_reports'] = [{'id': 1, 'status': 'new'}, {'id': 2, 'status': 'reviewing'}, {'id': 3, 'status': 'resolved'}]
        with self.module.app.test_request_context():
            queues = self.module._admin_queue_counts(
                {'pending_attendance': [1], 'tasks': [{'done': True}, {'done': False}, {'done': False}]})
        self.assertEqual(queues, {'pending_approvals': 2, 'open_bug_reports': 2,
                                  'pending_attendance': 1, 'unfinished_tasks': 2})

    def test_admin_queue_counts_survive_broken_tables(self):
        with patch.object(self.db, 'table', side_effect=RuntimeError('missing table')):
            self.assertEqual(self.module._admin_queue_counts(None),
                             {'pending_approvals': 0, 'open_bug_reports': 0,
                              'pending_attendance': 0, 'unfinished_tasks': 0})

    def test_orphan_templates_removed(self):
        for name in ('admin_dashboard.html', 'club_room.html'):
            self.assertFalse((ROOT / 'templates' / name).exists(), name)

    # --- mobile home hub ---
    def test_member_home_has_mobile_action_hub_and_keeps_desktop_flow(self):
        self.login(1, 'member')
        html = self.client.get('/').get_data(as_text=True)
        dom = BeautifulSoup(html, 'html.parser')
        hub = dom.select_one('section.lms-mobile-action-hub')
        self.assertIsNotNone(hub)
        self.assertEqual(hub['aria-label'], '이번 주 핵심 요약')
        text = hub.get_text(' ', strip=True)
        for expected in ('마음', '발제문 작성', '1 / 3회'):
            self.assertIn(expected, text)
        self.assertIsNotNone(hub.select_one('a[href="/my/term_attendance"]'))
        self.assertLess(html.index('lms-mobile-action-hub'), html.index('id="dashboard-title"'))
        for keep in ('#dashboard-title', '#classroom-title', '#past-courses-title', 'aside.lms-right-panel'):
            self.assertIsNotNone(dom.select_one(keep), keep)

    def test_guest_home_has_no_action_hub(self):
        with self.client.session_transaction() as state:
            state.clear()
        self.assertNotIn('lms-mobile-action-hub', self.client.get('/').get_data(as_text=True))

    # --- Ctrl+K lazy catalog ---
    def test_pages_reference_catalog_instead_of_inline_json(self):
        self.login(1, 'member')
        html = self.client.get('/').get_data(as_text=True)
        self.assertNotIn('lms-quick-search-items', html)
        self.assertIn('<meta name="lms-qs-catalog" content="/api/quick-search/catalog">', html)
        self.assertIn('quick_search.js', html)

    def test_catalog_role_isolation_and_cache_headers(self):
        self.login(1, 'member')
        response, data = self.catalog()
        self.assertEqual(response.headers['Cache-Control'], NO_STORE)
        member_urls = {i['url'] for i in data['items']}
        self.assertIn('/seminars', member_urls)
        self.assertNotIn('/admin/members', member_urls)
        self.assertEqual([a['title'] for a in data['quick_actions']], ['발제문 제출', '세미나 전 자료', '동방 예약', '출석 현황'])

        self.db.rows['members'][1]['role'] = 'officer'
        self.login(2, 'officer')
        response, data = self.catalog()
        urls = {i['url'] for i in data['items']}
        self.assertEqual(response.headers['Cache-Control'], NO_STORE)
        self.assertIn('/admin/members', urls)
        self.assertNotIn('/admin/settings', urls)
        self.assertIn('운영 홈', [a['title'] for a in data['quick_actions']])

        self.db.rows['members'][1]['role'] = 'admin'
        self.login(2, 'admin')
        _, data = self.catalog()
        titles = {i['title'] for i in data['items']}
        self.assertIn('전체 설정 · 직책 권한', titles)
        self.assertIn('개인정보 정리 · 파기', titles)

    def test_catalog_member_preview_and_demoted_session_drop_staff_items(self):
        self.login(2, 'admin', preview=True)
        _, data = self.catalog()
        self.assertNotIn('/admin/members', {i['url'] for i in data['items']})
        self.assertEqual(data['quick_actions'][0]['title'], '발제문 제출')
        self.login(2, 'admin')
        self.db.rows['members'][1]['role'] = 'member'  # demoted after login
        _, data = self.catalog()
        self.assertNotIn('/admin/members', {i['url'] for i in data['items']})

    def test_catalog_anonymous_is_public_and_cacheable(self):
        with self.client.session_transaction() as state:
            state.clear()
        response, data = self.catalog()
        self.assertEqual(response.headers['Cache-Control'], 'public, max-age=300')
        self.assertIn('Cookie', response.headers.get('Vary', ''))
        self.assertEqual({i['group'] for i in data['items']}, {'공개'})
        self.assertGreaterEqual(len(data['items']), 8)
        urls = {i['url'] for i in data['items']}
        self.assertIn('/archive', urls)
        self.assertNotIn('/mypage', urls)
        self.assertEqual([a['title'] for a in data['quick_actions']], ['아카이브', '세미나 전 자료', '동방 일정', '로그인'])

    # --- archive / board / book suggest ---
    def test_archive_ships_filter_hooks_and_stays_anonymous_cacheable(self):
        with self.client.session_transaction() as state:
            state.clear()
        response = self.client.get('/archive')
        html = response.get_data(as_text=True)
        self.assertIn('public_archive_filter.js', html)
        self.assertIn('data-full-catalog="1"', html)
        self.assertIn('id="arc-empty-client"', html)
        dom = BeautifulSoup(html, 'html.parser')
        card = dom.select_one('.arc-card')
        self.assertTrue(card.get('data-semester') and card.get('data-search'))
        self.assertTrue(all(tab.has_attr('data-semester') for tab in dom.select('.arc-tab')))
        self.assertIn('anonymous-v1', str(response.headers))
        filtered = self.client.get('/archive?q=zzzz-no-match').get_data(as_text=True)
        self.assertNotIn('public_archive_filter.js', filtered)

    def test_board_form_loads_quill_lazily(self):
        text = (ROOT / 'templates' / 'board_form.html').read_text(encoding='utf-8')
        self.assertIn('data-quill-src="{{ url_for(\'static\', filename=\'quill-2-0-3.js\') }}"', text)
        self.assertNotRegex(text, r'<script[^>]*quill-2-0-3\.js')
        self.assertIn('board_editor.js', text)
        editor = (ROOT / 'static' / 'board_editor.js').read_text(encoding='utf-8')
        for token in ('quillSrc', 'requestIdleCallback', 'loadQuill'):
            self.assertIn(token, editor)

    def test_book_suggest_loads_kyobo_helper(self):
        text = (ROOT / 'templates' / 'book_suggest.html').read_text(encoding='utf-8')
        self.assertIn('book_suggest_helper.js', text)
        self.assertIn('id="kyobo-paste-hint"', text)
        self.assertTrue((ROOT / 'static' / 'book_suggest_helper.js').exists())


class StaticInvariantTests(unittest.TestCase):
    def files(self):
        for base in ('templates', 'static'):
            for path in sorted((ROOT / base).rglob('*')):
                if path.suffix in {'.html', '.js'}:
                    yield path

    def test_no_reload_and_no_native_dialogs_in_new_wave_files(self):
        for name in ('static/quick_search.js', 'static/public_archive_filter.js', 'static/board_editor.js',
                     'static/book_suggest_helper.js', 'templates/main_index.html', 'templates/admin_overview.html',
                     'templates/lms_base.html'):
            text = (ROOT / name).read_text(encoding='utf-8')
            self.assertNotIn('location.reload(', text, name)
            self.assertIsNone(re.search(r'\b(alert|confirm|prompt)\(', text), name)

    def test_quick_search_css_has_no_side_tab_or_small_inputs(self):
        css = (ROOT / 'static' / 'quick_search.css').read_text(encoding='utf-8')
        self.assertNotIn('inset 3px 0 0', css)
        self.assertIn('font-size:16px', css)


if __name__ == '__main__':
    unittest.main()
