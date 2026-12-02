"""Regression coverage for the shared and member-scoped backend read paths."""
import importlib
import os
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from threading import Event
from unittest.mock import Mock, patch

from flask import Flask, jsonify, template_rendered

from boards import init_board_routes
from home_overview import load_seminar_context
from public_archive_routes import (
    _METADATA_COLS, _load_db_pre_seminar_metadata, attach_pre_seminar_materials_to_weeks,
    parse_pre_seminar_markdown,
)
from runtime_cache import APP_CACHE, SingleFlightTTLCache, load_seminar_terms
from testing._fake_supabase import FakeSupabase
from testing.test_home_overview import fixture


def material(key, *, published=True):
    return {
        'id': key, 'slug': key, 'title': f'Wave22 {key}', 'author': 'Wave Author',
        'semester': '2026-2', 'seminar_date': '2026-09-23', 'seminar_week_id': 'week',
        'markdown_body': '# Opening\n\nFirst body', 'is_published': published,
        'created_at': '2026-09-01', 'updated_at': '2026-09-01',
    }


def queries(db, table=None):
    return [name for operation, name, _, _ in db.calls
            if operation == 'execute' and (table is None or table == name)]


class CacheTests(unittest.TestCase):
    def test_single_flight_invalidation_and_errors(self):
        cache = SingleFlightTTLCache()
        key = ('test', 1)
        started = Event()
        finish = Event()

        def loader():
            started.set()
            self.assertTrue(finish.wait(5))
            return 'first'

        load = Mock(side_effect=loader)
        with ThreadPoolExecutor(max_workers=4) as pool:
            first = pool.submit(cache.get_or_load, key, load)
            try:
                self.assertTrue(started.wait(5))
                waiting = [pool.submit(cache.get_or_load, key, load) for _ in range(3)]
            finally:
                finish.set()
            self.assertEqual([future.result() for future in [first, *waiting]], ['first'] * 4)
        load.assert_called_once_with()
        self.assertEqual(cache.get_or_load(key, lambda: 'incorrect'), 'first')
        cache.invalidate('test')

        def raises():
            raise RuntimeError('transient')
        with self.assertRaises(RuntimeError):
            cache.get_or_load(key, raises)
        self.assertEqual(cache.get_or_load(key, lambda: 'second'), 'second')
        with patch.dict(os.environ, {'ENABLE_META_CACHE': '0'}):
            self.assertEqual(cache.get_or_load(key, lambda: 'bypassed'), 'bypassed')
        self.assertEqual(cache.get_or_load(key, lambda: 'incorrect'), 'second')


    def test_reused_database_scope_does_not_expose_an_old_client_snapshot(self):
        first = FakeSupabase({'seminar_terms': [{'id': 'first'}]})
        second = FakeSupabase({'seminar_terms': [{'id': 'second'}]})
        try:
            with patch('runtime_cache.db_scope', return_value=5):
                self.assertEqual(load_seminar_terms(first), [{'id': 'first'}])
                self.assertEqual(load_seminar_terms(second), [{'id': 'second'}])
        finally:
            APP_CACHE.clear()


class CachedRouteTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.module = importlib.import_module('app')

    def setUp(self):
        self.db = FakeSupabase(fixture())
        self.app = self.module.app
        for patcher in (
            patch.object(self.module, 'supabase', self.db),
            patch.dict(self.app.config, TESTING=True, ENABLE_META_CACHE_IN_TESTS=True,
                       SECRET_KEY='wave22-test', WIKI_ENABLED=False),
            patch.dict(os.environ, {'ENABLE_META_CACHE': '1', 'ANALYTICS_PAGE_SIZE': '25'}),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.client = self.app.test_client()

    def tearDown(self):
        APP_CACHE.clear()

    def login(self, member_id, role, *, preview=False):
        with self.client.session_transaction() as state:
            state.clear()
            state.update(user_id=member_id, user_role=role, user_name='Wave22',
                         member_preview=preview, sensitive_csrf='wave-csrf')

    def test_pre_seminar_body_loads_by_revision_and_stays_warm(self):
        self.db.rows['pre_seminar_materials'] = [
            material('wave-alpha'), material('wave-beta'), material('wave-draft', published=False),
        ]
        self.login(1, 'member')
        with patch('runtime_cache.monotonic', return_value=10) as clock, patch(
            'public_archive_routes.parse_pre_seminar_markdown', wraps=parse_pre_seminar_markdown,
        ) as parse:
            self.assertIn('First body', self.client.get('/pre-seminar/wave-alpha').get_data(as_text=True))
            self.assertEqual(queries(self.db, 'pre_seminar_materials'), ['pre_seminar_materials'] * 2)
            selects = [args[0] for method, table, args, _ in self.db.calls
                       if method == 'select' and table == 'pre_seminar_materials']
            self.assertEqual(selects, [_METADATA_COLS, 'id,updated_at,markdown_body'])
            self.assertEqual(parse.call_count, 2)
            self.db.calls.clear()
            # The page's board navigation cache was warmed with the first request.
            self.assertEqual(self.client.get('/pre-seminar/wave-alpha').status_code, 200)
            with self.app.app_context():
                weeks = [dict(id='week', book_title='Wave22 wave-alpha', week_start='2026-09-21')]
                self.assertEqual(attach_pre_seminar_materials_to_weeks(self.db, weeks)[0]['pre_seminar']['id'],
                                 'wave-alpha')
            self.assertEqual(queries(self.db), [])
            self.assertEqual(parse.call_count, 2)

            self.db.rows['pre_seminar_materials'][1].update(
                updated_at='2026-09-02', markdown_body='# Changed\n\nSecond body',
            )
            self.db.calls.clear()
            clock.return_value = 41
            self.assertIn('Second body', self.client.get('/pre-seminar/wave-beta').get_data(as_text=True))
            requested_ids = [args[1] for op, table, args, _ in self.db.calls
                             if op == 'in_' and table == 'pre_seminar_materials']
            self.assertEqual(requested_ids, [('wave-beta',)])
            self.assertEqual(parse.call_count, 3)

            self.db.calls.clear()
            clock.return_value = 72
            self.assertIn('First body', self.client.get('/pre-seminar/wave-alpha').get_data(as_text=True))
            self.assertEqual(len(queries(self.db, 'pre_seminar_materials')), 1)
            self.assertEqual(parse.call_count, 3)

            with self.app.app_context():
                drafts = _load_db_pre_seminar_metadata(lambda: self.db, include_drafts=True)
                published = _load_db_pre_seminar_metadata(lambda: self.db)
            self.assertIn('wave-draft', {row['id'] for row in drafts})
            self.assertNotIn('wave-draft', {row['id'] for row in published})
            self.assertEqual(self.client.get('/pre-seminar/wave-draft').status_code, 404)

    def test_pre_seminar_writes_refresh_catalog_details_and_search(self):
        self.db.rows['pre_seminar_materials'] = [material('wave-edit')]
        self.login(2, 'admin')
        self.assertEqual(self.client.get('/pre-seminar/wave-edit').status_code, 200)
        headers = {'X-App-CSRF': 'wave-csrf'}
        response = self.client.post('/admin/pre-seminar/save', headers=headers, json={
            'material_id': 'wave-edit', 'title': 'Wave22 revised material', 'markdown_body': '# Updated\n\nUpdated body',
            'semester': '2026-2', 'seminar_date': '2026-09-23', 'is_published': True,
        })
        self.assertEqual(response.status_code, 200)
        self.assertIn('Updated body', self.client.get('/pre-seminar/wave-edit').get_data(as_text=True))
        self.assertIn('Wave22 revised material', {hit['title'] for hit in
                      self.client.get('/api/search?q=Wave22+revised').json['results']})
        toggle = '/api/admin/pre-seminar/wave-edit/toggle'
        self.assertFalse(self.client.post(toggle, headers=headers).json['is_published'])
        self.assertEqual(self.client.get('/pre-seminar/wave-edit').status_code, 404)
        self.assertEqual(self.client.get('/api/search?q=Wave22+revised').json['results'], [])
        self.assertTrue(self.client.post(toggle, headers=headers).json['is_published'])
        self.assertEqual(self.client.get('/pre-seminar/wave-edit').status_code, 200)
        self.assertEqual(self.client.post('/api/admin/pre-seminar/wave-edit/delete', headers=headers).status_code, 200)
        self.assertEqual(self.client.get('/pre-seminar/wave-edit').status_code, 404)

    def test_member_summary_matches_full_report_with_duplicate_names_and_scoped_joins(self):
        rows = self.db.rows
        rows['members'].extend([
            dict(id=3, name=rows['members'][0]['name'], is_active=False, student_id='202600003'),
            dict(id=4, name='Unique dormant', is_active=False, student_id='202600004'),
        ])
        rows['history'].extend([
            dict(id='ambiguous', date='2026-09-24', present=[rows['members'][0]['name']],
                 attendance_confirmed_at='2026-09-24'),
            dict(id='legacy', date='2026-09-25', present=['Unique dormant'],
                 attendance_confirmed_at='2026-09-25'),
        ])
        # A session recorded under another term still counts in the report's date window.
        rows['seminar_sessions'].append(dict(
            id='adjacent', term_id='other', meeting_date='2026-10-01', attendance_confirmed_at='2026-10-01',
            actual_member_ids=[3], is_active=False,
        ))
        rows['seminar_no_shows'] = [dict(session_id='past', member_id=1, cancelled_at=None)]
        rows['special_events'] = [dict(id='ot', event_date='2026-10-02', counts_toward_attendance=True,
                                       attendance_confirmed_at='2026-10-02')]
        rows['special_event_attendees'] = [dict(event_id='ot', member_id=1)]
        rows['brick_book_sessions'] = [dict(id='brick', meeting_date='2026-10-03')]
        rows['brick_session_members'] = [dict(session_id='brick', member_id=1)]
        with self.app.test_request_context():
            _, term, report = self.module._term_attendance_report('term')
            context = load_seminar_context(self.db, 'term', date(2026, 11, 1))
            self.db.calls.clear()
            for member in report['members']:
                summary = self.module.member_attendance_summary('term', member['id'], preloaded_context=context)
                self.assertEqual(summary, {'term': term, 'mine': member, 'minimum': report['minimum']})
            credits = {row['id']: row['counts'] for row in report['members']}
            self.assertEqual(credits[1], {'seminar': 0, 'ot': 1, 'brick': 1})
            self.assertEqual(credits[3]['seminar'], 1)
            self.assertEqual(credits[4]['seminar'], 1)
        for table in ('seminar_no_shows', 'special_event_attendees', 'brick_session_members'):
            self.assertEqual(len([args for method, name, args, _ in self.db.calls
                                  if method == 'eq' and name == table and args[0] == 'member_id']), 4)
        self.assertFalse(set(queries(self.db)) & {'seminar_terms', 'seminar_sessions', 'seminar_weeks',
                                                  'seminar_absences', 'members'})

    def test_analytics_paginates_rows_and_keeps_aggregate_counts(self):
        self.login(2, 'admin')
        rows = self.db.rows
        rows['members'].extend(dict(id=i, name=f'Wave member {i:02}', student_id=f'900000{i:02}', is_active=True)
                               for i in range(3, 38))
        rows['history'][0]['actual_member_ids'] = [37]
        rows['brick_book_sessions'] = [
            dict(brick_book_id='brick', meeting_date=f'2026-10-0{day}') for day in (1, 5)
        ]
        rows['study_group_sessions'] = [dict(study_group_id='study', meeting_date='2026-11-01')]
        captured = {}

        def capture(sender, template, context, **extra):
            captured.update(context)

        path = '/records/analytics?term_id=term'
        with template_rendered.connected_to(capture, self.app):
            self.db.calls.clear()
            first = self.client.get(path)
            self.assertEqual(first.status_code, 200)
            self.assertEqual(len(captured['attendance_members']), 25)
            self.assertEqual((captured['page'], captured['total_pages']), (1, 2))
            self.assertIn('rel="next"', first.get_data(as_text=True))
            totals = {key: captured[key] for key in ('top_attendees', 'attendance_counts', 'total_seminars',
                      'total_brick_books', 'total_study_groups', 'bb_monthly', 'sg_monthly')}
            self.assertEqual(totals['top_attendees'], [('Wave member 37', 1)])
            self.assertEqual(totals['bb_monthly'], {'2026-10': 2})
            self.assertEqual(totals['total_brick_books'], 1)
            for table in ('brick_book_sessions', 'study_group_sessions'):
                self.assertEqual(len(queries(self.db, table)), 1)
            second = self.client.get(path + '&page=2')
            self.assertIn('rel="prev"', second.get_data(as_text=True))
            self.assertEqual(len(captured['attendance_members']), 12)
            self.assertEqual({key: captured[key] for key in totals}, totals)
            self.client.get(path + '&member_q=90000037&page=9')
            self.assertEqual([row['id'] for row in captured['attendance_members']], [37])
            self.assertEqual(captured['page'], 1)
            self.client.get(path + '&member_q=wAvE+MeMbEr+03')
            self.assertEqual([row['id'] for row in captured['attendance_members']], [3])
            with patch.dict(os.environ, {'ANALYTICS_PAGE_SIZE': '0'}):
                self.client.get(path + '&page=2')
                self.assertEqual(len(captured['attendance_members']), 37)
                self.assertEqual((captured['page'], captured['total_pages']), (1, 1))

    def test_search_caches_sources_but_reads_role_and_preview_live(self):
        self.db.rows.update(
            members=[dict(id=mid, name=name, role=role, account_status='active', is_active=True, member_status='active')
                     for mid, name, role in ((1, 'Wave normal', 'member'), (2, 'Wave staff', 'admin'))],
            boards=[dict(id='staff', slug='staff', name='Staff', is_active=True, read_role='admin'),
                    dict(id='member', slug='member', name='Member', is_active=True, read_role='member')],
            posts=[dict(id='staff-post', title='Wave staff post', board_id='staff', deleted_at=None),
                   dict(id='member-post', title='Wave member post', board_id='member', deleted_at=None)],
            pre_seminar_materials=[material('wave-search'), material('wave-private', published=False)],
        )
        self.login(2, 'admin')
        self.db.calls.clear()
        first = self.client.get('/api/search?q=wave').json['results']
        self.assertIn('회원', {hit['group'] for hit in first})
        self.assertIn('Wave staff post', {hit['title'] for hit in first})
        self.assertIn('Wave22 wave-search', {hit['title'] for hit in first})
        self.assertNotIn('Wave22 wave-private', {hit['title'] for hit in first})
        self.assertTrue({'boards', 'posts', 'seminar_sessions', 'seminar_weeks', 'history'} <= set(queries(self.db)))

        self.db.calls.clear()
        second = self.client.get('/api/search?q=wave').json['results']
        self.assertEqual(second, first)
        self.assertEqual(queries(self.db), ['members'])
        for member_id, role, preview in ((1, 'member', False), (2, 'admin', True)):
            self.login(member_id, role, preview=preview)
            results = self.client.get('/api/search?q=wave').json['results']
            self.assertNotIn('회원', {hit['group'] for hit in results})
            self.assertNotIn('Wave staff post', {hit['title'] for hit in results})
            self.assertIn('Wave member post', {hit['title'] for hit in results})
        self.login(2, 'admin')
        self.db.rows['members'][1]['role'] = 'member'
        self.assertNotIn('회원', {hit['group'] for hit in self.client.get('/api/search?q=wave').json['results']})
        self.db.rows['members'][1]['account_status'] = 'blocked'
        self.assertEqual(self.client.get('/api/search?q=wave').json['results'], [])

    def test_past_courses_share_reads_without_sharing_member_results(self):
        self.db.rows['history'][0]['date'] = '2025-09-17'
        self.db.rows['history'][0]['seminar_session_id'] = None
        self.login(1, 'member')
        first = self.client.get('/api/my/courses')
        self.assertEqual(first.status_code, 200)
        self.assertEqual(first.json['courses'][0]['count'], 1)

        self.db.calls.clear()
        self.login(2, 'admin')
        self.assertEqual(self.client.get('/api/my/courses').json['courses'], [])
        self.assertFalse(set(queries(self.db)) & {'history', 'seminar_terms', 'seminar_sessions'})

    def test_get_hot_paths_never_write_topic_lifecycle(self):
        self.login(2, 'admin')
        self.db.calls.clear()
        with patch.object(self.module, 'open_due_topic_events', create=True) as opening, patch.object(
            self.module, '_auto_close_topic_events',
        ) as closing:
            for path in ('/', '/seminars?term_id=term', '/admin/seminars?term_id=term',
                         '/admin/dashboard?term_id=term'):
                with self.subTest(path=path):
                    self.assertEqual(self.client.get(path).status_code, 200)
            opening.assert_not_called()
            closing.assert_not_called()
        self.assertFalse([op for op, table, _, _ in self.db.calls
                          if table == 'topic_events' and op in ('update', 'insert', 'delete')])
        self.assertTrue(self.db.rows['topic_events'][0]['is_active'])


class BoardNavigationCacheTests(unittest.TestCase):
    def tearDown(self):
        APP_CACHE.clear()

    def test_update_invalidates_nav_and_permission_filter_is_per_request(self):
        app = Flask(__name__)
        app.config.update(TESTING=True, ENABLE_META_CACHE_IN_TESTS=True, SECRET_KEY='board-wave22')
        db = FakeSupabase({'boards': [
            dict(id='board', name='Original', slug='general', read_role='member', is_active=True),
        ]})
        init_board_routes(app, db, lambda *args, **kwargs: lambda view: view)

        @app.get('/test-nav')
        def nav():
            context = {}
            app.update_template_context(context)
            return jsonify(context['nav_boards'])

        client = app.test_client()
        with client.session_transaction() as state:
            state['user_role'] = 'admin'
        self.assertEqual(client.get('/test-nav').json[0]['name'], 'Original')
        db.calls.clear()
        self.assertEqual(client.get('/test-nav').json[0]['name'], 'Original')
        self.assertEqual(queries(db), [])
        updated = client.post('/api/admin/boards/board/update', json={
            'name': 'Updated', 'slug': 'general', 'read_role': 'admin',
        })
        self.assertEqual(updated.status_code, 200)
        self.assertEqual(client.get('/test-nav').json[0]['name'], 'Updated')
        with client.session_transaction() as state:
            state['user_role'] = 'member'
        db.calls.clear()
        self.assertEqual(client.get('/test-nav').json, [])
        self.assertEqual(queries(db), [])
