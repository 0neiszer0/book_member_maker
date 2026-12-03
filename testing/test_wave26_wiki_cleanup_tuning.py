"""Wave 26A: wiki focus-rail/cache, legacy retirement, /admin/members paging, incremental delivery."""
import importlib
import os
import re
import tempfile
import unittest
from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from flask import Flask
from jinja2 import FileSystemBytecodeCache

from notification_delivery import deliver, reconcile
from testing._fake_supabase import FakeSupabase
from testing.test_lms_improvements import WriteDB, subscription
from testing.test_wiki_integration import FakeEngine, wiki_fixture
from member_notifications import subscription_payload
from wiki_access import OFFICER_PREFIX

os.environ.setdefault('PYTHON_DOTENV_DISABLED', '1')
os.environ.setdefault('FLASK_SECRET_KEY', 'wave26-test-only')
os.environ.setdefault('SUPABASE_URL', 'http://127.0.0.1:9')
os.environ.setdefault('SUPABASE_SERVICE_KEY', 'wave26-test-only')

ROOT = Path(__file__).resolve().parents[1]
RETIRED_TEMPLATES = ['doc_list', 'doc_view', 'doc_edit', 'doc_not_found', 'seminar_vote', 'legacy_board_base',
                     '_header', '_icons', '_app_theme_head', '_tailwind_head']
RETIRED_STATIC = ['tailwind.css', 'theme.css', 'app_ui.css', 'app_ui.js']


class RetirementTests(unittest.TestCase):
    def test_no_cdn_urls_in_templates(self):
        pattern = re.compile(r'googleapis|jsdelivr|cdnjs|unpkg')
        offenders = [str(p.relative_to(ROOT)) for p in (ROOT / 'templates').rglob('*.html')
                     if pattern.search(p.read_text(encoding='utf-8'))]
        self.assertEqual(offenders, [])

    def test_retired_files_are_gone(self):
        for name in RETIRED_TEMPLATES:
            self.assertFalse((ROOT / 'templates' / (name + '.html')).exists(), name)
        for name in RETIRED_STATIC:
            self.assertFalse((ROOT / 'static' / name).exists(), name)

    def test_every_full_document_declares_an_app_layout(self):
        for path in (ROOT / 'templates').rglob('*.html'):
            source = path.read_text(encoding='utf-8')
            if '</head>' in source.lower() and '<html' in source.lower():
                self.assertIn('app-layout', source, path.name)

    def test_syntax_help_has_no_inline_styles(self):
        source = (ROOT / 'templates' / 'wiki' / '_syntax_help.html').read_text(encoding='utf-8')
        self.assertNotIn('style=', source)
        self.assertIn('ui-table-scroll', source)
        css = (ROOT / 'static' / 'wiki_editor.css').read_text(encoding='utf-8')
        self.assertIn('.wiki-syntax-table', css)

    def test_prose_code_rule_moved_into_stylesheet(self):
        base = (ROOT / 'templates' / 'wiki' / 'base.html').read_text(encoding='utf-8')
        self.assertNotIn('<style>', base)
        self.assertIn('.wiki-prose code{white-space:pre-wrap}', (ROOT / 'static' / 'lms_wiki.css').read_text(encoding='utf-8'))


class JinjaCacheTests(unittest.TestCase):
    def setUp(self):
        self.module = importlib.import_module('app')

    def test_bytecode_cache_configured_when_not_testing(self):
        with tempfile.TemporaryDirectory() as directory:
            target = os.path.join(directory, 'cache')
            flask_app = Flask('wave26-jinja')
            with patch.dict(os.environ, {'JINJA_BYTECODE_CACHE_DIR': target}):
                cache = self.module.configure_jinja_bytecode_cache(flask_app)
            self.assertIsInstance(cache, FileSystemBytecodeCache)
            self.assertTrue(os.path.isdir(target))
            self.assertIs(flask_app.jinja_options['bytecode_cache'], cache)

    def test_disabled_in_testing_by_env_and_on_read_only_hosts(self):
        flask_app = Flask('wave26-jinja-off')
        flask_app.testing = True
        self.assertIsNone(self.module.configure_jinja_bytecode_cache(flask_app))
        flask_app = Flask('wave26-jinja-env')
        with patch.dict(os.environ, {'ENABLE_JINJA_BYTECODE_CACHE': 'false'}):
            self.assertIsNone(self.module.configure_jinja_bytecode_cache(flask_app))
        with patch('os.makedirs', side_effect=OSError('read-only')):
            self.assertIsNone(self.module.configure_jinja_bytecode_cache(Flask('wave26-jinja-ro')))
        self.assertNotIn('bytecode_cache', flask_app.jinja_options)


class WikiLayoutAndCacheTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        env = patch.dict(os.environ, dict(PYTHON_DOTENV_DISABLED='1', FLASK_SECRET_KEY='wiki-test-only',
                                          SUPABASE_URL='http://127.0.0.1:9', SUPABASE_SERVICE_KEY='wiki-test-only',
                                          PUBLIC_BASE_URL='http://localhost', SESSION_COOKIE_SECURE='0'))
        env.start()
        cls.addClassCleanup(env.stop)
        cls.module = importlib.import_module('app')
        config = patch.dict(cls.module.app.config, TESTING=True, WIKI_ENABLED=True, SESSION_COOKIE_SECURE=False,
                            WIKI_DOC_CACHE_ENABLED=True)
        config.start()
        cls.addClassCleanup(config.stop)
        base = patch.object(cls.module, 'PUBLIC_BASE_URL', 'http://localhost')
        base.start()
        cls.addClassCleanup(base.stop)

    def setUp(self):
        today = datetime.now(timezone(timedelta(hours=9))).date()
        self.db = FakeSupabase(wiki_fixture(today))
        self.db.rows['members'][0]['role'] = 'admin'  # member 1 is a site admin, therefore an officer
        patcher = patch.object(self.module, 'supabase', self.db)
        patcher.start(); self.addCleanup(patcher.stop)
        self.engine = FakeEngine()
        extensions = patch.dict(self.module.app.extensions, wiki_engine=self.engine)
        extensions.start(); self.addCleanup(extensions.stop)
        self.client = self.module.app.test_client()
        self.calls = {'document': 0, 'render': 0}
        original_document, original_render = self.engine.document, self.engine.render

        def document(*args, **kwargs):
            self.calls['document'] += 1
            return original_document(*args, **kwargs)

        def render(*args, **kwargs):
            self.calls['render'] += 1
            return original_render(*args, **kwargs)
        self.engine.document, self.engine.render = document, render

    def login(self, member=1):
        with self.client.session_transaction() as s:
            s.update(user_id=member, user_role='member', user_name='예시', auth_provider='kakao', wiki_csrf='token')

    def test_wiki_pages_start_with_collapsed_rail_and_mobile_nav(self):
        self.login()
        html = self.client.get('/wiki/w/대문').get_data(as_text=True)
        self.assertIn('lms-nav-collapsed', html.split('<body', 1)[1].split('>', 1)[0])
        self.assertNotIn('lms-nav-expanded', html.split('<body', 1)[1].split('>', 1)[0])
        self.assertIn('<details class="wiki-mobile-nav">', html)
        self.assertIn('위키 메뉴 · 문서 목록', html)
        self.assertIn('class="lms-global-collapse"', html)
        self.assertIn('aria-expanded="false"', html.split('lms-global-collapse', 1)[1].split('>', 1)[0])

    def test_non_wiki_pages_keep_expanded_rail(self):
        template = (ROOT / 'templates' / 'lms_base.html').read_text(encoding='utf-8')
        self.assertIn("lms_page == 'wiki' %}lms-nav-collapsed{% else %}lms-nav-expanded", template)

    def test_second_read_is_served_from_cache_with_private_headers(self):
        self.login()
        first = self.client.get('/wiki/w/대문')
        second = self.client.get('/wiki/w/대문')
        self.assertEqual((first.status_code, second.status_code), (200, 200))
        self.assertEqual(self.calls, {'document': 1, 'render': 1})
        self.assertEqual(second.headers['Cache-Control'], 'private, no-store, max-age=0')
        self.assertEqual(first.get_data(as_text=True).count('<p>sample</p>'), 1)
        self.assertIn('<p>sample</p>', second.get_data(as_text=True))
        self.client.get('/wiki/w/대문?revision=3')
        self.assertEqual(self.calls['document'], 2)  # revision is part of the key

    def test_bridge_login_wal_update_does_not_prevent_cache_hit(self):
        self.login()
        existing_user = self.engine.user
        stamp = (1, 2, 0, 0)

        @contextmanager
        def user(member_id):
            nonlocal stamp
            stamp = (1, 2, stamp[2] + 1, stamp[3] + 1)
            with existing_user(member_id) as client:
                yield client

        with patch.object(self.engine, 'user', user), patch('wiki_routes._wiki_db_stamp', side_effect=lambda _: stamp):
            self.assertEqual(self.client.get('/wiki/w/대문').status_code, 200)
            self.assertEqual(self.client.get('/wiki/w/대문').status_code, 200)
            self.assertEqual(self.calls['document'], 1)
            self.assertEqual(stamp, (1, 2, 1, 1))

    def test_database_change_during_render_does_not_cache_result(self):
        self.login()
        stable = (1, 2, 0, 0)
        changed = (1, 2, 1, 1)
        with patch('wiki_routes._wiki_db_stamp', side_effect=[stable, stable, changed, changed, changed, changed, changed]):
            for _ in range(3):
                self.assertEqual(self.client.get('/wiki/w/대문').status_code, 200)
        self.assertEqual(self.calls['document'], 2)

    def test_authorization_runs_before_cache_lookup(self):
        title = OFFICER_PREFIX + '대문'
        self.login(1)
        self.assertEqual(self.client.get('/wiki/w/' + title).status_code, 200)
        self.assertEqual(self.client.get('/wiki/w/' + title).status_code, 200)
        self.assertEqual(self.calls['document'], 1)
        self.login(2)  # ordinary member: must not be served the cached officer page
        denied = self.client.get('/wiki/w/' + title)
        self.assertEqual(denied.status_code, 404)
        self.assertEqual(self.calls['document'], 1)
        self.db.rows['members'][1]['account_status'] = 'blocked'  # blocked members never reach the cache
        self.login(1)
        self.db.rows['members'][0]['account_status'] = 'blocked'
        self.assertEqual(self.client.get('/wiki/w/대문').status_code, 403)

    def test_save_and_database_change_invalidate_cache(self):
        self.login()
        self.client.get('/wiki/w/대문'); self.client.get('/wiki/w/대문')
        self.assertEqual(self.calls['document'], 1)
        saved = self.client.post('/wiki/edit/대문', data={'wiki_csrf': 'token', 'version': '1', 'content': 'changed',
                                                          'summary': '', 'action': 'save'})
        self.assertEqual(saved.status_code, 303)
        self.client.get('/wiki/w/대문')
        self.assertEqual(self.calls['document'], 2)
        with patch('wiki_routes._wiki_db_stamp', return_value=(1, 2, 0, 0)):
            self.client.get('/wiki/w/대문')
        self.assertEqual(self.calls['document'], 3)
        with patch('wiki_routes._wiki_db_stamp', return_value=(1, 2, 0, 0)):
            self.client.get('/wiki/w/대문')
        self.assertEqual(self.calls['document'], 3)

    def test_cache_is_off_under_testing_unless_enabled(self):
        self.login()
        with patch.dict(self.module.app.config, WIKI_DOC_CACHE_ENABLED=False):
            self.client.get('/wiki/w/대문'); self.client.get('/wiki/w/대문')
        self.assertEqual(self.calls['document'], 2)

    def test_db_stamp_covers_wal_and_falls_back_to_zero(self):
        from wiki_routes import _wiki_db_stamp
        self.assertEqual(_wiki_db_stamp('missing-wave26.db'), (0, 0, 0, 0))
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'wiki.db'
            path.write_bytes(b'a')
            before = _wiki_db_stamp(path)
            Path(str(path) + '-wal').write_bytes(b'wal')
            after = _wiki_db_stamp(path)
            self.assertNotEqual(before, after)
            self.assertEqual(before[2:], (0, 0))
            path.write_bytes(b'abcd')
            self.assertNotEqual(after, _wiki_db_stamp(path))


class AdminMembersPagingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.module = importlib.import_module('app')

    def make_db(self, count=120):
        members = [dict(id=1, name='관리자', role='admin', account_status='active', member_status='active',
                        auth_provider='kakao', auth_session_version=1, social_id='kakao-1', is_active=True,
                        student_id='2000000000', department='학과', recruiting_class=1)]
        members += [dict(id=i, name=f'회원{i:03d}', role='member', account_status='active',
                         member_status='active' if i % 5 else 'dormant', auth_provider='kakao', auth_session_version=1,
                         social_id=f'kakao-{i}', is_active=True, student_id=f'20260{i:05d}', department='학과',
                         recruiting_class=3) for i in range(2, count + 1)]
        db = FakeSupabase({'members': members, 'history': [dict(groups=[['회원002', '회원003']], facilitators=['회원002'])],
                           'brick_session_members': [dict(member_id=2)], 'study_session_members': [dict(member_id=3)]})
        return db

    def setUp(self):
        self.db = self.make_db()
        for patcher in (patch.dict(self.module.app.config, TESTING=True, REQUIRE_ORIGIN_AUTH=False,
                                   ENABLE_META_CACHE_IN_TESTS=True),
                        patch.object(self.module, 'supabase', self.db)):
            patcher.start(); self.addCleanup(patcher.stop)
        from runtime_cache import APP_CACHE
        APP_CACHE.invalidate('records_members'); self.addCleanup(APP_CACHE.invalidate, 'records_members')
        self.client = self.module.app.test_client()
        with self.client.session_transaction() as s:
            s.update(user_id=1, user_role='admin', auth_provider='kakao', sensitive_csrf='x', auth_session_version=1)

    def rows(self, html):
        return html.count('class="member-row')

    def test_first_page_is_bounded_and_totals_cover_every_member(self):
        response = self.client.get('/admin/members')
        self.assertEqual(response.status_code, 200)
        html = response.get_data(as_text=True)
        self.assertLessEqual(self.rows(html), 35)
        self.assertEqual(self.rows(html), 35)
        self.assertIn('전체 120명', html)
        self.assertIn('전체 120명 중 1-35번째', html)
        # 35 of 120 rows (Korean text is 3 bytes/char): far below the full dump.
        full = len(self.client.get('/admin/members?all=1').data)
        self.assertLess(len(response.data), full * 0.5)
        self.assertIn('data-count-status="active"', html)
        self.assertNotIn('rel="prev"', html)
        self.assertIn('rel="next"', html)
        self.assertIn('다음', html)
        self.assertIn('lmsRefreshSection', html)
        self.assertNotIn('location.reload(', html)

    def test_page_two_and_clamping_and_all_dump(self):
        html = self.client.get('/admin/members?page=2').get_data(as_text=True)
        self.assertIn('36-70번째', html)
        self.assertIn('rel="prev"', html)
        last = self.client.get('/admin/members?page=999').get_data(as_text=True)
        self.assertIn('106-120번째', last)
        everything = self.client.get('/admin/members?all=1').get_data(as_text=True)
        self.assertEqual(self.rows(everything), 120)
        self.assertEqual(self.rows(self.client.get('/admin/members?page=abc').get_data(as_text=True)), 35)

    def test_search_covers_members_beyond_the_first_page(self):
        html = self.client.get('/admin/members?q=회원118').get_data(as_text=True)
        self.assertEqual(self.rows(html), 1)
        self.assertIn('회원118', html)
        self.assertIn('전체 120명', html)
        self.assertIn('value="회원118"', html)
        by_student = self.client.get('/admin/members?q=2026000119').get_data(as_text=True)
        self.assertEqual(self.rows(by_student), 1)

    def test_status_filter_runs_before_slicing(self):
        html = self.client.get('/admin/members?status=dormant').get_data(as_text=True)
        self.assertEqual(self.rows(html), 24)  # ids 5,10,...,120
        self.assertIn('조건에 맞는 24명', html)
        self.assertEqual(self.rows(self.client.get('/admin/members?status=bogus').get_data(as_text=True)), 35)

    def test_activity_rollups_are_cached_between_calls_and_invalidated(self):
        self.client.get('/admin/members'); self.client.get('/admin/members?page=2')
        history_reads = [c for c in self.db.calls if c[:2] == ('table', 'history')]
        self.assertEqual(len(history_reads), 1)
        from runtime_cache import invalidate_cache
        invalidate_cache('records_members')
        self.client.get('/admin/members')
        self.assertEqual(len([c for c in self.db.calls if c[:2] == ('table', 'history')]), 2)


class IncrementalDeliveryTests(unittest.TestCase):
    NOW = datetime(2026, 10, 28, tzinfo=timezone.utc)

    def test_reconcile_reads_only_unresolved_and_wanted_resolved_rows(self):
        rows = [dict(id=f'old{i}', member_id=1, event_key=f'old:{i}', resolved_at='2026-01-01') for i in range(5)]
        rows += [dict(id='live', member_id=1, event_key='topic:a', resolved_at=None),
                 dict(id='gone', member_id=1, event_key='topic:gone', resolved_at=None),
                 dict(id='again', member_id=1, event_key='topic:again', resolved_at='2026-01-02')]
        db = WriteDB({'member_inbox': rows})
        items = [dict(member_id=1, event_key=k, title='t', body='b', url='/') for k in ('topic:a', 'topic:again', 'topic:new', 'topic:new')]
        reconcile(db, items, self.NOW)
        by_id = {r['id']: r for r in db.rows['member_inbox']}
        self.assertIsNone(by_id['again']['resolved_at'])
        self.assertEqual(by_id['gone']['resolved_at'], self.NOW.isoformat())
        self.assertEqual(by_id['old0']['resolved_at'], '2026-01-01')
        self.assertEqual(len([r for r in db.rows['member_inbox'] if r['event_key'] == 'topic:new']), 1)
        selects = [c for c in db.calls if c[0] == 'in_' and c[1] == 'member_inbox']
        self.assertTrue(any(c[2][0] == 'event_key' for c in selects))
        self.assertEqual(len([c for c in db.calls if c[0] == 'upsert']), 1)  # one batched insert
        queried_keys = {k for c in selects if c[2][0] == 'event_key' for k in c[2][1]}
        self.assertNotIn('old:0', queried_keys)

    def test_reconcile_is_idempotent_and_chunks_large_batches(self):
        db = WriteDB()
        items = [dict(member_id=1, event_key=f'k:{i}', title='t', body='b', url='/') for i in range(250)]
        reconcile(db, items, self.NOW)
        self.assertEqual(len(db.rows['member_inbox']), 250)
        self.assertEqual(len([c for c in db.calls if c[0] == 'upsert']), 3)
        reconcile(db, items[:10], self.NOW)
        self.assertEqual(sum(1 for r in db.rows['member_inbox'] if r.get('resolved_at')), 240)

    def test_deliver_exits_before_reading_deliveries_without_inbox_or_subscriptions(self):
        with patch.dict(os.environ, {'WEB_PUSH_PRIVATE_KEY': 'fixture'}):
            db = WriteDB({'member_inbox': [], 'push_subscriptions': [{**subscription_payload(subscription()), 'member_id': 1}]})
            self.assertEqual(deliver(db, [{'id': 1}], self.NOW, lambda **k: None), {'sent': 0, 'failed': 0})
            self.assertNotIn(('table', 'push_deliveries', (), {}), db.calls)
            self.assertEqual(len(db.rows['push_subscriptions']), 1)
            orphan = WriteDB({'member_inbox': [], 'push_subscriptions': [{**subscription_payload(subscription()), 'member_id': 9}]})
            deliver(orphan, [{'id': 1}], self.NOW, lambda **k: None)
            self.assertEqual(orphan.rows['push_subscriptions'], [])
            no_subs = WriteDB({'member_inbox': [dict(id='n', member_id=1, url='/', created_at='x', resolved_at=None, read_at=None)]})
            deliver(no_subs, [{'id': 1}], self.NOW, lambda **k: None)
            self.assertNotIn(('table', 'push_deliveries', (), {}), no_subs.calls)

    def test_deliver_reads_deliveries_only_for_unread_notifications(self):
        sub = {**subscription_payload(subscription()), 'member_id': 1}
        inbox = [dict(id='n', member_id=1, url='/', created_at='2026-10-28', resolved_at=None, read_at=None)]
        stale = dict(notification_id='other', endpoint_hash='h', sent_at='x')
        db = WriteDB({'member_inbox': inbox, 'push_subscriptions': [sub], 'push_deliveries': [stale]})
        sent = []
        with patch.dict(os.environ, {'WEB_PUSH_PRIVATE_KEY': 'fixture'}):
            result = deliver(db, [{'id': 1}], self.NOW, lambda **kwargs: sent.append(kwargs))
        self.assertEqual(result['sent'], 1)
        filters = [c for c in db.calls if c[0] == 'in_' and c[1] == 'push_deliveries']
        self.assertEqual([c[2] for c in filters], [('notification_id', ('n',))])


if __name__ == '__main__':
    unittest.main()
