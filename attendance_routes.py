"""Admin-only roster imports and term participation reporting."""
from datetime import datetime, timedelta, timezone
from io import BytesIO
import secrets
from flask import abort, jsonify, render_template, request, session, send_file
from itsdangerous import URLSafeTimedSerializer, BadSignature, SignatureExpired
from attendance_workflow import (build_term_attendance, expected_member_ids,
                                 match_roster_rows, parse_roster_text, build_attendance_group_cards,
                                 attendance_is_confirmed, confirmed_history_session_ids,
                                 grouped_member_ids, normalize_member_name)
from home_overview import load_seminar_context
from lms_learning import is_break_week, link_legacy_histories
from runtime_cache import invalidate_cache, load_cached_members_dir, load_seminar_terms, load_term_weeks
from term_membership import choose_term, scope_members

KST = timezone(timedelta(hours=9))


def init_attendance_routes(app, get_supabase, login_required, rebuild_matrix=None):
    signer = URLSafeTimedSerializer(app.secret_key, salt='seminar-roster-preview-v1')

    def db():
        return get_supabase()

    def csrf_token():
        if not session.get('attendance_csrf'):
            session['attendance_csrf'] = secrets.token_urlsafe(32)
        return session['attendance_csrf']

    def check_csrf():
        supplied = request.headers.get('X-CSRF-Token') or request.form.get('csrf_token') or ''
        expected = session.get('attendance_csrf') or ''
        if not expected or not secrets.compare_digest(supplied, expected):
            abort(403)

    def confirmation_entry(target, ids):
        return {'session_id': target['id'], 'member_ids': ids,
                'expected_confirmed_at': target.get('attendance_confirmed_at'),
                'expected_roster_updated_at': target.get('roster_updated_at'),
                'expected_term_revision': target['term_revision']}

    def confirm_batch(entries):
        try:
            result = db().rpc('confirm_seminar_attendance_batch', {'p_actor': session['user_id'], 'p_entries': entries}).execute().data or {}
        except Exception:
            app.logger.exception('Attendance batch confirmation failed')
            return jsonify(status='error', message='확정 결과를 확인하지 못했습니다. 새로고침해 출석 상태를 확인해주세요.'), 503
        if not result.get('accepted'):
            return jsonify(status='error', message='명단이나 출석이 변경되었습니다. 새로고침 후 다시 확인해주세요.'), 409
        invalidate_cache('seminar_ctx', 'my_courses', 'search')
        if rebuild_matrix:
            for entry in entries:
                try:
                    rebuild_matrix(entry['session_id'])
                except Exception:
                    # The authoritative snapshot and notifications already committed together.
                    app.logger.exception('Legacy attendance matrix refresh failed')
        return jsonify(status='success', count=len(entries))

    def roster_context(session_id):
        target = db().table('seminar_sessions').select('*').eq('id', session_id).single().execute().data
        if not target:
            abort(404)
        if target.get('day_type') not in {'mon', 'thu'}:
            abort(400)
        members = db().table('members').select('id,name,student_id,department,is_active').order('name').execute().data or []
        audit = db().table('seminar_roster_imports').select('*').eq('session_id', session_id).order('created_at', desc=True).limit(10).execute().data or []
        terms = db().table('seminar_terms').select('*').eq('id', target.get('term_id')).limit(1).execute().data or []
        term = terms[0] if terms else {}
        target['term_revision'] = term.get('roster_revision', 0)
        scoped = scope_members(db(), members, term=term)
        active = {int(m['id']) for m in scoped if m.get('is_active')}
        planned = target.get('planned_member_ids')
        eligible = active | set(planned or [])
        if planned is None:
            votes = db().table('seminar_votes').select('member_id').eq('session_id', session_id).eq('attending', True).execute().data or []
            planned = sorted({r['member_id'] for r in votes})
        no_shows = db().table('seminar_no_shows').select('member_id').eq('session_id', session_id).is_('cancelled_at', 'null').execute().data or []
        return target, scoped, audit, sorted(eligible), planned, {r['member_id'] for r in no_shows}

    @app.get('/admin/seminar_sessions/<session_id>/roster')
    @login_required(role='admin')
    def admin_seminar_roster(session_id):
        target, members, audit, eligible, planned, no_shows = roster_context(session_id)
        histories = db().table('history').select('seminar_session_id,present,groups,actual_member_ids,attendance_confirmed_at,group_editor_state,facilitators') \
            .eq('seminar_session_id', session_id).execute().data or []
        target['attendance_confirmed'] = attendance_is_confirmed(target, confirmed_history_session_ids(histories))
        absent = {r['member_id'] for r in db().table('seminar_absences').select('member_id').eq('session_id', session_id)
                  .is_('cancelled_at', 'null').execute().data or []}
        # The saved group plan is a selectable default, never an implicit confirmation.
        grouped, group_issues = grouped_member_ids(histories, members)
        names_by_id = {int(m['id']): m.get('name') for m in members}
        grouped_skipped = []
        if grouped is not None:
            grouped_skipped = [names_by_id.get(i) for i in grouped if i in no_shows or i in absent]
            grouped = [i for i in grouped if i not in no_shows and i not in absent]
        default_basis = '참석 예정 명단'
        actual = target.get('actual_member_ids') if target.get('attendance_confirmed_at') else None
        if actual is not None:
            default_basis = '확정된 실제 출석'
        else:
            actual = sorted(set(planned) - no_shows)
            confirmed = [h for h in histories if h.get('attendance_confirmed_at')]
            if not confirmed and target.get('planned_member_ids') is None and not audit and grouped:
                actual, default_basis = grouped, '조 편성 명단'
            if confirmed:
                default_basis = '확정된 실제 출석'
                known_ids = set()
                for history in confirmed:
                    if history.get('actual_member_ids') is not None:
                        known_ids.update(history['actual_member_ids'])
                    else:
                        for raw_name in history.get('present') or []:
                            norm = normalize_member_name(raw_name)
                            if not norm:
                                continue
                            active_matches = [m['id'] for m in members if m.get('is_active') and normalize_member_name(m.get('name')) == norm]
                            matches = active_matches or [m['id'] for m in members if normalize_member_name(m.get('name')) == norm]
                            if len(matches) == 1:
                                known_ids.add(matches[0])
                actual = sorted(known_ids - no_shows)
        def local_stamp(value):
            if not value:
                return '아직 반영하지 않음'
            return datetime.fromisoformat(value.replace('Z', '+00:00')).astimezone(KST).strftime('%Y-%m-%d %H:%M')
        target['roster_updated_label'] = local_stamp(target.get('roster_updated_at'))
        group_cards, grouped_card_member_ids = build_attendance_group_cards(histories, members, actual, no_shows | absent)
        confirmed_stamp = target.get('attendance_confirmed_at') or max(
            (h['attendance_confirmed_at'] for h in histories if h.get('attendance_confirmed_at')), default=None)
        confirmed_at_label = local_stamp(confirmed_stamp) if confirmed_stamp else ''
        for row in audit:
            row['created_label'] = local_stamp(row.get('created_at'))
        return render_template('admin_seminar_roster.html', seminar=target, members=members,
                               audit=audit, eligible_ids=eligible,
                               planned_ids=planned, actual_ids=actual, csrf_token=csrf_token(),
                               grouped_ids=grouped, group_issues=group_issues, grouped_skipped=grouped_skipped,
                               default_basis=default_basis, group_cards=group_cards,
                               grouped_card_member_ids=grouped_card_member_ids,
                               confirmed_at_label=confirmed_at_label,
                               today=datetime.now(KST).date().isoformat(),
                               confirmation_token=signer.dumps({'actor': session['user_id'], 'entry': confirmation_entry(target, actual)}))

    @app.post('/api/admin/seminar_sessions/<session_id>/roster/preview')
    @login_required(role='admin')
    def seminar_roster_preview(session_id):
        check_csrf()
        try:
            target, members, _, eligible, planned, _ = roster_context(session_id)
            body = request.get_json(silent=True) or request.form
            method = body.get('method', 'text')
            if method not in {'text', 'file', 'selected'}:
                raise ValueError('명단 입력 방식을 다시 선택해주세요.')
            selectable = [m for m in members if int(m['id']) in eligible]
            issues = []
            if method == 'selected':
                raw_ids = body.get('member_ids', [])
                if not isinstance(raw_ids, list) or len(raw_ids) > 2000:
                    raise ValueError('선택 명단이 올바르지 않습니다.')
                ids = [int(mid) for mid in raw_ids]
                if len(set(ids)) != len(ids):
                    raise ValueError('같은 회원이 두 번 선택되어 있습니다.')
            else:
                if method == 'file':
                    upload = request.files.get('file')
                    if not upload or not upload.filename.lower().endswith('.xlsx'):
                        raise ValueError('이름·학번 열이 있는 .xlsx 파일을 선택해주세요.')
                    content = upload.read(2 * 1024 * 1024 + 1)
                    if len(content) > 2 * 1024 * 1024:
                        raise ValueError('엑셀 파일은 2MB 이하로 올려주세요.')
                    from zipfile import ZipFile
                    with ZipFile(BytesIO(content)) as archive:
                        if sum(info.file_size for info in archive.infolist()) > 20 * 1024 * 1024:
                            raise ValueError('압축을 푼 엑셀 파일이 너무 큽니다.')
                    from openpyxl import load_workbook
                    workbook = load_workbook(BytesIO(content), read_only=True, data_only=True)
                    sheet = workbook.active
                    if sheet.max_row > 2001 or sheet.max_column > 10:
                        raise ValueError('엑셀은 2,000명, 10열 이하로 정리해주세요.')
                    raw_rows = [[str(v).strip() if v is not None else '' for v in row] for row in sheet.iter_rows(values_only=True)]
                    workbook.close()
                    if raw_rows:
                        headers = [value.lower() for value in raw_rows[0]]
                        name_col = next((i for i, value in enumerate(headers) if value in {'이름', '성명', 'name'}), None)
                        id_col = next((i for i, value in enumerate(headers) if value in {'학번', 'student_id'}), None)
                        if name_col is not None or id_col is not None:
                            columns = [i for i in (name_col, id_col) if i is not None]
                            raw_rows = [[row[i] if i < len(row) else '' for i in columns] for row in raw_rows[1:]]
                else:
                    raw_rows = parse_roster_text(str(body.get('text') or ''))
                matches, issues = match_roster_rows(raw_rows, selectable)
                ids = [int(m['id']) for m in matches]
            expected = expected_member_ids('attendance', ids, eligible)
            by_id = {int(m['id']): m for m in members}
            payload = {'session_id': session_id, 'user_id': session.get('user_id'), 'mode': 'attendance',
                       'member_ids': sorted(ids), 'expected_member_ids': expected,
                       'previous_member_ids': planned, 'previous_updated_at': target.get('roster_updated_at'),
                       'term_revision': target['term_revision']}
            return jsonify(status='success', issues=issues,
                           matched=[by_id[mid] for mid in sorted(ids)],
                           added=[by_id[mid] for mid in sorted(set(expected) - set(planned))],
                           removed=[by_id[mid] for mid in sorted(set(planned) - set(expected))],
                           expected_count=len(expected), token=signer.dumps(payload) if not issues else None)
        except (ValueError, TypeError) as exc:
            return jsonify(status='error', message=str(exc)), 400
        except Exception:
            app.logger.exception('Roster preview failed')
            return jsonify(status='error', message='명단을 읽지 못했습니다. 파일 형식과 회원 정보를 확인해주세요.'), 400

    def apply_preview(payload):
        if payload.get('mode') != 'attendance':
            return jsonify(status='error', message='참석 명단을 다시 미리보기한 뒤 반영해주세요.'), 409
        try:
            result = db().rpc('apply_seminar_roster_for_term', {
                'p_session_id': payload['session_id'], 'p_member_ids': payload['member_ids'],
                'p_expected_member_ids': payload['expected_member_ids'],
                'p_previous_member_ids': payload['previous_member_ids'],
                'p_previous_updated_at': payload['previous_updated_at'], 'p_mode': payload['mode'],
                'p_created_by': session.get('user_id'),
                'p_term_revision': payload.get('term_revision', -1),
            }).execute().data or {}
        except Exception:
            app.logger.exception('Atomic roster apply failed')
            return jsonify(status='error', message='명단 반영 결과를 확인하지 못했습니다. 새로고침하여 반영 내역을 먼저 확인해주세요.'), 503
        if not result.get('accepted'):
            return jsonify(status='error', message='다른 변경이 반영되었습니다. 새로고침 후 명단을 다시 확인해주세요.'), 409
        invalidate_cache('seminar_ctx')
        return jsonify(status='success')

    @app.post('/api/admin/seminar_sessions/<session_id>/roster/apply')
    @login_required(role='admin')
    def seminar_roster_apply(session_id):
        check_csrf()
        try:
            payload = signer.loads((request.get_json(silent=True) or {}).get('token', ''), max_age=900)
            if payload.get('session_id') != session_id or payload.get('user_id') != session.get('user_id'):
                abort(403)
            return apply_preview(payload)
        except (BadSignature, SignatureExpired):
            return jsonify(status='error', message='미리보기가 만료되었습니다. 다시 확인해주세요.'), 400

    @app.post('/api/admin/seminar_sessions/<session_id>/roster/undo')
    @login_required(role='admin')
    def seminar_roster_undo(session_id):
        check_csrf()
        target, _, audit, _, planned, _ = roster_context(session_id)
        if not audit:
            return jsonify(status='error', message='되돌릴 명단 반영 내역이 없습니다.'), 400
        previous = sorted(audit[0].get('previous_member_ids') or [])
        return apply_preview({'session_id': session_id, 'mode': 'attendance',
                              'member_ids': previous,
                              'expected_member_ids': previous, 'previous_member_ids': planned,
                              'previous_updated_at': target.get('roster_updated_at'),
                              'term_revision': target['term_revision']})

    @app.post('/api/admin/seminar_sessions/<session_id>/attendance/confirm')
    @login_required(role='admin')
    def seminar_attendance_confirm(session_id):
        check_csrf()
        target, members, _, _, _, no_shows = roster_context(session_id)
        if target.get('meeting_date', '') > datetime.now(KST).date().isoformat():
            return jsonify(status='error', message='아직 진행하지 않은 세미나는 출석을 확정할 수 없습니다.'), 400
        body = request.get_json(silent=True) or {}
        try:
            signed = signer.loads(body.get('confirmation_token', ''), max_age=3600)
            if signed['actor'] != session['user_id'] or str(signed['entry']['session_id']) != str(session_id):
                raise ValueError('확정 화면을 다시 열어주세요.')
            if not isinstance(body.get('member_ids'), list):
                raise ValueError('실제 참석 명단을 선택해주세요.')
            ids = sorted({int(mid) for mid in body['member_ids']})
            if set(ids) - {int(m['id']) for m in members}:
                raise ValueError('존재하지 않는 회원이 포함되어 있습니다.')
            if set(ids) & no_shows:
                raise ValueError('미연락 불참자로 기록된 회원이 있습니다. 먼저 불참 기록을 취소해주세요.')
        except (BadSignature, SignatureExpired, KeyError):
            return jsonify(status='error', message='확정 화면이 만료됐습니다. 새로고침해주세요.'), 409
        except (ValueError, TypeError) as exc:
            return jsonify(status='error', message=str(exc)), 400
        entry = dict(signed['entry'], member_ids=ids)
        return confirm_batch([entry])

    def session_plan(target, histories, members, no_shows, absent):
        """Which saved list a past session would be confirmed from, or why it cannot be."""
        if target.get('planned_member_ids') is not None:
            return {'basis': '카카오 명단', 'ids': sorted(set(target['planned_member_ids']) - no_shows)}
        if not histories:
            return {'reason': '저장된 참석 명단과 조 편성이 없습니다. 개별 화면에서 확인해주세요.'}
        fixed, plans = set(), []
        for history in histories:
            if history.get('actual_member_ids') is not None:
                fixed.update(history['actual_member_ids'])
            else:
                plans.append(history)
        grouped, issues = grouped_member_ids(plans, members)
        if issues:
            return {'reason': '조 편성 이름 %d개를 회원과 정확히 연결할 수 없습니다. 개별 화면에서 확인해주세요.' % len(issues)}
        ids = (fixed | (set(grouped or []) - absent)) - no_shows
        return {'basis': '조 편성' if plans else '저장된 기록', 'ids': sorted(ids)}

    def pending_plans(report):
        by_session = {}
        for history in report['_histories']:
            by_session.setdefault(str(history.get('seminar_session_id')), []).append(history)
        def grouped_rows(rows):
            out = {}
            for row in rows:
                out.setdefault(str(row['session_id']), set()).add(row['member_id'])
            return out
        no_shows, absent = grouped_rows(report['_no_shows']), grouped_rows(report.get('_absences', []))
        plans = {}
        for item in report['pending_sessions']:
            sid = str(item['id'])
            plan = session_plan(item, by_session.get(sid, []), report['_members'],
                                no_shows.get(sid, set()), absent.get(sid, set()))
            plan['count'] = len(plan.get('ids', []))
            plans[sid] = plan
        return plans

    @app.post('/api/admin/term_attendance/<term_id>/preview')
    @login_required(role='admin')
    def attendance_bulk_preview(term_id):
        check_csrf()
        body = request.get_json(silent=True) or {}
        selected = body.get('session_ids')
        if not isinstance(selected, list) or not 1 <= len(selected) <= 50 or any(not isinstance(i, str) for i in selected) or len(set(selected)) != len(selected):
            return jsonify(message='확정할 회차를 1~50개 선택해주세요.'), 400
        _, term, report = term_report(term_id)
        if not term or str(term['id']) != str(term_id):
            abort(404)
        pending = {str(s['id']): s for s in report['pending_sessions']}
        if set(selected) - pending.keys():
            return jsonify(message='이미 확정됐거나 대상이 아닌 회차가 있습니다. 새로고침해주세요.'), 409
        entries, previews = [], []
        members = report['_members']
        plans = pending_plans(report)
        for sid in selected:
            target = dict(pending[sid], term_revision=term.get('roster_revision', 0))
            plan = plans[sid]
            if plan.get('reason'):
                # The page disables these; a forced request still never guesses a roster.
                return jsonify(message=target['meeting_date'] + ' 회차: ' + plan['reason']), 409
            ids = plan['ids']
            entries.append(confirmation_entry(target, ids))
            previews.append({'date': target['meeting_date'], 'basis': plan['basis'], 'count': len(ids),
                             'names': [m['name'] for m in members if m['id'] in ids]})
        return jsonify(items=previews, token=signer.dumps({'actor': session['user_id'], 'term_id': term_id, 'entries': entries}))

    @app.post('/api/admin/term_attendance/<term_id>/confirm')
    @login_required(role='admin')
    def attendance_bulk_confirm(term_id):
        check_csrf()
        try:
            data = signer.loads((request.get_json(silent=True) or {}).get('token', ''), max_age=900)
            if data['actor'] != session['user_id'] or data['term_id'] != term_id:
                abort(403)
        except (BadSignature, SignatureExpired, KeyError):
            return jsonify(message='미리보기가 만료됐습니다. 다시 확인해주세요.'), 409
        return confirm_batch(data['entries'])

    def attendance_inputs(term, sessions, member_id=None):
        database = db()
        start, end = term['start_date'], term['end_date']
        members = scope_members(database, load_cached_members_dir(database), term=term)
        histories = database.table('history').select(
            'id,date,present,groups,book_title,seminar_session_id,attendance_confirmed_at,actual_member_ids'
        ).gte('date', start).lte('date', end).execute().data or []
        histories = link_legacy_histories(histories, sessions)
        session_ids = [row['id'] for row in sessions]

        def scoped_rows(query, foreign_key, ids):
            if not ids:
                return []
            query = query.in_(foreign_key, ids)
            if member_id is not None:
                query = query.eq('member_id', member_id)
            return query.execute().data or []

        no_shows = scoped_rows(
            database.table('seminar_no_shows').select('session_id,member_id,cancelled_at').is_('cancelled_at', 'null'),
            'session_id', session_ids,
        )
        events = database.table('special_events').select('*').gte('event_date', start).lte('event_date', end).execute().data or []
        attendees = scoped_rows(database.table('special_event_attendees').select('event_id,member_id'),
                                'event_id', [row['id'] for row in events])
        bricks = database.table('brick_book_sessions').select('id,meeting_date,brick_books(title)').gte('meeting_date', start).lte('meeting_date', end).execute().data or []
        brick_members = scoped_rows(database.table('brick_session_members').select('session_id,member_id'),
                                    'session_id', [row['id'] for row in bricks])
        report = build_term_attendance(members, histories, sessions, events, attendees, bricks, brick_members,
                                       start, end, term.get('attendance_minimum', 3), datetime.now(KST).date(), no_shows)
        report.update(events=events, sessions=sessions, _members=members, _histories=histories, _no_shows=no_shows)
        return report

    def member_attendance_summary(term_id, member_id, *, preloaded_context=None):
        context = preloaded_context
        if context is None or (term_id is not None and str((context.get('term') or {}).get('id')) != str(term_id)):
            context = load_seminar_context(db(), term_id, datetime.now(KST).date())
        term = context['term']
        if not term:
            return {'term': None, 'mine': None, 'minimum': 3}
        sessions = context.get('attendance_sessions', context.get('all_sessions', context['sessions']))
        report = attendance_inputs(term, sessions, member_id)
        mine = next((row for row in report['members'] if str(row['id']) == str(member_id)), None)
        return {'term': term, 'mine': mine, 'minimum': report['minimum']}

    def term_report(term_id=None):
        database = db()
        terms = load_seminar_terms(database)
        today = datetime.now(KST).date()
        term = choose_term(terms, term_id, today) or choose_term(terms, today=today)
        if not term:
            return terms, None, None
        start, end = term['start_date'], term['end_date']
        sessions = database.table('seminar_sessions').select('*').gte('meeting_date', start).lte('meeting_date', end).execute().data or []
        report = attendance_inputs(term, sessions)
        session_ids = [row['id'] for row in sessions]
        report['_absences'] = database.table('seminar_absences').select('session_id,member_id').in_('session_id', session_ids).is_('cancelled_at', 'null').execute().data or [] if session_ids else []
        report['roster_initialized'] = bool(term.get('roster_initialized_at'))
        confirmed_ids = confirmed_history_session_ids(report['_histories'])
        weeks = {str(row['id']): row for row in load_term_weeks(database, term['id'])}
        report['pending_sessions'] = [s for s in sessions if s['meeting_date'] <= today.isoformat()
                                      and s.get('is_active', True) and not is_break_week(weeks.get(str(s.get('seminar_week_id')), {}))
                                      and not attendance_is_confirmed(s, confirmed_ids)]
        return terms, term, report

    @app.get('/admin/term_attendance')
    @login_required(role='admin')
    def admin_term_attendance():
        terms, term, report = term_report(request.args.get('term_id'))
        return render_template('admin_term_attendance.html', terms=terms, term=term, report=report,
                               plans=pending_plans(report) if report else {},
                               csrf_token=csrf_token(), show=request.args.get('show', 'all'))

    @app.post('/api/admin/term_attendance/<term_id>/minimum')
    @login_required(role='admin')
    def term_attendance_minimum(term_id):
        check_csrf()
        try:
            value = int((request.get_json(silent=True) or {}).get('minimum'))
            if not 1 <= value <= 50:
                raise ValueError()
        except (ValueError, TypeError):
            return jsonify(status='error', message='최소 참석 기준은 1~50회로 입력해주세요.'), 400
        db().table('seminar_terms').update({'attendance_minimum': value}).eq('id', term_id).execute()
        invalidate_cache('terms', 'seminar_ctx')
        return jsonify(status='success')

    @app.post('/api/admin/term_attendance/events/<event_id>/confirm')
    @login_required(role='admin')
    def term_attendance_event_confirm(event_id):
        check_csrf()
        event = db().table('special_events').select('*').eq('id', event_id).single().execute().data or {}
        if not event or event.get('event_date', '') > datetime.now(KST).date().isoformat():
            return jsonify(status='error', message='진행이 끝난 OT의 실제 참석 명단을 먼저 확인해주세요.'), 400
        enabled = (request.get_json(silent=True) or {}).get('enabled') is True
        db().table('special_events').update({'counts_toward_attendance': enabled,
            'attendance_confirmed_at': datetime.now(timezone.utc).isoformat() if enabled else None}).eq('id', event_id).execute()
        return jsonify(status='success')

    @app.get('/admin/term_attendance/export')
    @login_required(role='admin')
    def term_attendance_export():
        _, term, report = term_report(request.args.get('term_id'))
        if not report:
            abort(404)
        from openpyxl import Workbook
        wb = Workbook()
        sheet = wb.active
        sheet.title = '학기 참석 현황'
        sheet.append(['이름', '학번', '소속', '상태', '세미나(주차)', 'OT', '벽돌책', '합계', '부족 횟수'] +
                     [f"{c['date']} {c['title']}" for c in report['columns']])
        def safe(value):
            return "'" + value if isinstance(value, str) and value.startswith(('=', '+', '-', '@')) else value
        for member in report['members']:
            row = [member.get('name'), member.get('student_id'), member.get('department'),
                   '학기 활동' if member.get('is_active') else {'paused':'학기 휴식','left':'학기 종료'}.get(member.get('term_status'), '학기 미등록'),
                   member['counts']['seminar'], member['counts']['ot'], member['counts']['brick'],
                   member['total'], member['shortage']] + [
                       'O' if report['matrix'].get(member['id'], {}).get(c['key']) else '' for c in report['columns']]
            sheet.append([safe(v) for v in row])
        sheet.freeze_panes = 'E2'
        sheet.auto_filter.ref = sheet.dimensions
        for column in sheet.columns:
            sheet.column_dimensions[column[0].column_letter].width = 20
        buf = BytesIO()
        wb.save(buf)
        buf.seek(0)
        return send_file(buf, as_attachment=True, download_name='term_attendance.xlsx',
                         mimetype='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')

    @app.get('/my/term_attendance')
    @login_required(role='ANY')
    def my_term_attendance():
        terms, term, report = term_report(request.args.get('term_id'))
        mine = next((m for m in (report or {}).get('members', []) if int(m['id']) == int(session['user_id'])), None)
        from lms_learning import personal_attendance_columns
        weeks = db().table('seminar_weeks').select('id,book_title,week_start,note').eq('term_id', term['id']).order('week_start').execute().data or [] if term else []
        columns = personal_attendance_columns(report or {}, int(session['user_id']), weeks, datetime.now(KST).date())
        return render_template('my_term_attendance.html', terms=terms, term=term, mine=mine, columns=columns,
                               minimum=(report or {}).get('minimum', 3))

    # Shared server-side aggregation; the home only renders the signed-in member.
    return term_report, member_attendance_summary
