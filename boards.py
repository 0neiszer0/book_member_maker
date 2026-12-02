"""Flask 세션 인증을 사용하는 범용 게시판 모듈."""

import re
import uuid
from board_content import prepare_image, validate_content, render_content
from storage_media import browser_storage_url
from datetime import datetime, timezone

from flask import Blueprint, render_template, request, jsonify, session, redirect, url_for, flash, g, abort
from werkzeug.utils import secure_filename

from runtime_cache import APP_CACHE, db_scope, invalidate_cache


ROLE_LEVEL = {'member': 0, 'officer': 1, 'admin': 2}
IMAGE_TYPES = {'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif'}


def post_author_label(post):
    from engagement import cohort_name
    author = post.get('author') or {}
    name = author.get('name') or '회원'
    if author.get('social_id') == 'system:cafe-archive' or name == '카페 보관':
        first = (post.get('content') or '').split('\n', 1)[0]
        match = re.match(r'^카페에서 옮긴 글\s*·\s*(?:작성:\s*)?([^·]+?)\s*·', first)
        return match.group(1).strip() if match else '카페 보관'
    return cohort_name(name, author.get('recruiting_class'))


def init_board_routes(app, supabase, login_required, *, get_navigation_db=None):
    bp = Blueprint('boards', __name__)
    app.jinja_env.filters['board_content'] = render_content
    app.jinja_env.globals['post_author_label'] = post_author_label

    @bp.before_request
    def load_classroom_context():
        g.board_classroom_term = None
        if request.endpoint not in {'boards.index', 'boards.board_list', 'boards.post_detail', 'boards.write', 'boards.edit'}:
            return
        term_id = request.args.get('term_id')
        if term_id and session.get('user_role'):
            terms = supabase.table('seminar_terms').select('id,name').eq('id', term_id).limit(1).execute().data or []
            if not terms:
                abort(404)
            g.board_classroom_term = terms[0]

    def board_url(endpoint, **values):
        term = getattr(g, 'board_classroom_term', None)
        if term:
            values.setdefault('term_id', term['id'])
        # Keep the originating list's search/page/history when viewing or editing its post.
        if values.get('slug') and values['slug'] == (request.view_args or {}).get('slug'):
            for key in ('q', 'page', 'history_id', 'all_terms'):
                if request.args.get(key):
                    values.setdefault(key, request.args[key])
        return url_for(endpoint, **values)

    @bp.context_processor
    def classroom_navigation():
        return {'board_classroom_term': getattr(g, 'board_classroom_term', None), 'board_url': board_url}

    def allowed(required):
        return ROLE_LEVEL.get(session.get('user_role') or '', -1) >= ROLE_LEVEL.get(required, 99)

    def is_notice(board):
        return board.get('slug') == 'notices' or board.get('name') == '공지사항'

    def notice_terms(board):
        if not is_notice(board):
            return []
        if not hasattr(g, 'notice_terms'):
            g.notice_terms = supabase.table('seminar_terms').select('id,name').order('start_date', desc=True).execute().data or []
        return g.notice_terms

    def notice_context(board):
        terms = notice_terms(board)
        return {'is_notice': is_notice(board), 'notice_terms': terms,
                'notice_term_names': {str(t['id']): t['name'] for t in terms}}

    def align_notice_context(board, post):
        """A direct link to a term notice keeps that term's navigation."""
        if not is_notice(board) or not post.get('term_id'):
            return
        term = next((t for t in notice_terms(board) if str(t['id']) == str(post['term_id'])), None)
        if not term:
            abort(404)
        current = getattr(g, 'board_classroom_term', None)
        if current and str(current['id']) != str(term['id']):
            abort(404)
        g.board_classroom_term = term

    def load_board(slug, include_inactive=False):
        query = supabase.table('boards').select('*').eq('slug', slug)
        if not include_inactive:
            query = query.eq('is_active', True)
        rows = query.execute().data or []
        return rows[0] if rows else None

    def member_map(ids):
        member_ids = list({int(value) for value in ids if value is not None})
        if not member_ids:
            return {}
        rows = supabase.table('members').select('id, name, department, student_id, recruiting_class, social_id') \
            .in_('id', member_ids).execute().data or []
        return {row['id']: row for row in rows}

    def signed_url(path):
        result = supabase.storage.from_('board-uploads').create_signed_url(path, 3600)
        if isinstance(result, dict):
            value = result.get('signedURL') or result.get('signedUrl') or result.get('signed_url')
        else:
            value = getattr(result, 'signed_url', None) or getattr(result, 'signedURL', None)
        try:
            return browser_storage_url(value)
        except ValueError:
            return None

    def prepare_uploads(files):
        images = [file for file in files if file and file.filename]
        if len(images) > 5:
            raise ValueError('이미지는 글 하나당 최대 5개까지 올릴 수 있습니다.')
        return [(file.filename, *prepare_image(file)) for file in images]

    def upload_images(post_id, images, start_order=0):
        uploaded, rows = [], []
        try:
            for offset, (filename, content, mime, extension) in enumerate(images):
                path = f"posts/{post_id}/{uuid.uuid4().hex}.{extension}"
                supabase.storage.from_('board-uploads').upload(
                    path, content, {'content-type': mime, 'upsert': 'false'}
                )
                uploaded.append(path)
                rows.append({
                    'post_id': post_id, 'storage_path': path,
                    'original_name': secure_filename(filename) or f'image.{extension}',
                    'mime_type': mime, 'byte_size': len(content),
                    'display_order': start_order + offset,
                })
            if rows:
                supabase.table('post_attachments').insert(rows).execute()
            return rows
        except Exception:
            if uploaded:
                try:
                    supabase.storage.from_('board-uploads').remove(uploaded)
                except Exception:
                    app.logger.warning('게시판 이미지 롤백 실패', exc_info=True)
            raise

    def targets(board_type):
        if board_type == 'seminar_review':
            return supabase.table('history').select('id, date, book_title').order('date', desc=True).execute().data or []
        if board_type == 'brick_book_review':
            return supabase.table('brick_books').select('id, title').order('created_at', desc=True).execute().data or []
        return []

    def validate_post(board, form, existing=None):
        title = (form.get('title') or '').strip()
        content = (form.get('content') or '').strip()
        if not title or len(title) > 200:
            raise ValueError('제목은 1~200자로 입력해주세요.')
        if not content or len(content) > 50000:
            raise ValueError('본문은 1~50,000자로 입력해주세요.')
        content_format = form.get('content_format', 'plain')
        content = validate_content(content, content_format)
        payload = {'title': title, 'content': content, 'content_format': content_format, 'history_id': None, 'brick_book_id': None}
        if is_notice(board):
            # Old clients editing a notice must not silently widen its scope.
            scope = form.get('notice_term_id', (existing or {}).get('term_id') or '')
            if scope and scope not in {str(t['id']) for t in notice_terms(board)}:
                raise ValueError('공지를 게시할 학기를 다시 선택해주세요.')
            payload['term_id'] = scope or None
        if board['board_type'] == 'seminar_review':
            target_id = (form.get('history_id') or '').strip()
            if not target_id or not (supabase.table('history').select('id').eq('id', target_id).execute().data or []):
                raise ValueError('후기를 작성한 세미나를 선택해주세요.')
            payload['history_id'] = target_id
        elif board['board_type'] == 'brick_book_review':
            target_id = (form.get('brick_book_id') or '').strip()
            if not target_id or not (supabase.table('brick_books').select('id').eq('id', target_id).execute().data or []):
                raise ValueError('후기를 작성한 벽돌책을 선택해주세요.')
            payload['brick_book_id'] = target_id
        return payload

    @app.context_processor
    def board_navigation():
        if not session.get('user_role'):
            return {'nav_boards': [], 'notice_board': None}
        try:
            db = get_navigation_db() if get_navigation_db is not None else supabase
            rows = APP_CACHE.get_or_load(('boards', db_scope(db)), lambda: (
                db.table('boards').select('name, slug, read_role, board_type').eq('is_active', True)
                .order('display_order').order('name').execute().data or []
            ), db=db)
            visible = [dict(row) for row in rows if allowed(row['read_role'])]
            notice = next((row for row in visible if row['slug'] == 'notices'), None)
            notice = notice or next((row for row in visible if row['name'] == '공지사항'), None)
            return {'nav_boards': visible, 'notice_board': notice}
        except Exception:
            return {'nav_boards': [], 'notice_board': None}

    def seminar_link_reviews(history_id):
        """Reviews submitted through a session's review link, shown in that 회차's board view."""
        try:
            rows = supabase.table('history').select('seminar_session_id').eq('id', history_id).limit(1).execute().data or []
            session_id = rows[0].get('seminar_session_id') if rows else None
            if not session_id:
                return []
            forms = supabase.table('seminar_review_forms').select('id').eq('seminar_session_id', session_id).execute().data or []
            if not forms:
                return []
            reviews = supabase.table('seminar_reviews').select(
                'id,member_id,student_id,author_name,identity_kind,image_path,memorable_point,discussion_point,free_text,created_at,updated_at'
            ).in_('form_id', [f['id'] for f in forms]).is_('deleted_at', 'null').order('created_at').execute().data or []
        except Exception:
            app.logger.warning('seminar link reviews unavailable for board view')
            return []
        from engagement import review_author_label, review_image_url
        names = member_map(r['member_id'] for r in reviews if r.get('member_id') is not None)
        guest_ids = [r['student_id'] for r in reviews if not r.get('member_id') and r.get('student_id')]
        if guest_ids:
            for member in supabase.table('members').select('id,name,student_id,recruiting_class').in_('student_id', guest_ids).execute().data or []:
                names[member['id']] = member
        for row in reviews:
            row['image_url'] = review_image_url(supabase, row)
            row['author_label'] = review_author_label(row, names, mark_guest=True)
            row['content'] = '\n\n'.join(filter(None, [row.get('memorable_point'), row.get('discussion_point'), row.get('free_text')]))
        return reviews

    @bp.route('/boards')
    @login_required()
    def index():
        rows = supabase.table('boards').select('*').eq('is_active', True) \
            .order('display_order').order('name').execute().data or []
        return render_template('boards_index.html', boards=[row for row in rows if allowed(row['read_role'])])

    @bp.route('/board/<slug>')
    @login_required()
    def board_list(slug):
        board = load_board(slug)
        if not board or not allowed(board['read_role']):
            flash('게시판을 찾을 수 없거나 읽기 권한이 없습니다.', 'danger')
            return redirect(board_url('boards.index'))
        page = max(1, request.args.get('page', 1, type=int))
        search = re.sub(r'[^0-9A-Za-z가-힣ㄱ-ㅎㅏ-ㅣ\s-]', '', (request.args.get('q') or '').strip())[:80]
        query = supabase.table('posts').select('*').eq('board_id', board['id']).is_('deleted_at', 'null')
        context = notice_context(board)
        all_terms = is_notice(board) and request.args.get('all_terms') == '1' and not getattr(g, 'board_classroom_term', None)
        if all_terms and not allowed('officer'):
            abort(403)
        scope_filter = None
        if is_notice(board) and not all_terms:
            term = getattr(g, 'board_classroom_term', None)
            if term:
                scope_filter = f"term_id.is.null,term_id.eq.{term['id']}"
            else:
                query = query.is_('term_id', 'null')
        history_id = (request.args.get('history_id') or '').strip() if board.get('board_type') == 'seminar_review' else ''
        if history_id:
            query = query.eq('history_id', history_id)
        search_filter = f"title.ilike.%{search}%,content.ilike.%{search}%" if search else None
        if scope_filter and search_filter:
            query = query.or_(f'and(or({scope_filter}),or({search_filter}))')
        elif scope_filter or search_filter:
            query = query.or_(scope_filter or search_filter)
        rows = query.order('is_pinned', desc=True).order('created_at', desc=True) \
            .range((page - 1) * 20, page * 20).execute().data or []
        has_next, posts = len(rows) > 20, rows[:20]
        members = member_map(post['author_id'] for post in posts)
        for post in posts:
            post['author'] = members.get(post['author_id'], {'name': '알 수 없음'})
        if posts:
            attachments = supabase.table('post_attachments').select('post_id,mime_type').in_('post_id', [p['id'] for p in posts]).execute().data or []
            for post in posts:
                post['image_count'] = sum(1 for a in attachments if a['post_id'] == post['id'] and (a.get('mime_type') or '').startswith('image/'))
        link_reviews = seminar_link_reviews(history_id) if history_id and page == 1 and not search else []
        return render_template('board_list.html', board=board, posts=posts, page=page,
                               has_next=has_next, q=search, history_id=history_id, can_write=allowed(board['write_role']),
                               all_terms=all_terms, link_reviews=link_reviews, **context)

    @bp.route('/board/<slug>/write', methods=['GET', 'POST'])
    @login_required()
    def write(slug):
        board = load_board(slug)
        if not board or not allowed(board['write_role']):
            flash('글을 작성할 권한이 없습니다.', 'danger')
            return redirect(board_url('boards.index'))
        target_rows = targets(board['board_type'])
        if request.method == 'POST':
            created = None
            try:
                payload = validate_post(board, request.form)
                images = prepare_uploads(request.files.getlist('images'))
                payload.update({'board_id': board['id'], 'author_id': session['user_id']})
                created = supabase.table('posts').insert(payload).execute().data[0]
                invalidate_cache('search')
                upload_images(created['id'], images)
                flash('글을 등록했습니다.', 'success')
                values = {'term_id': payload.get('term_id')} if is_notice(board) else {}
                return redirect(board_url('boards.post_detail', slug=slug, post_id=created['id'], **values))
            except Exception as exc:
                if created:
                    supabase.table('posts').update({'deleted_at': datetime.now(timezone.utc).isoformat()}) \
                        .eq('id', created['id']).execute()
                    invalidate_cache('search')
                flash(str(exc), 'danger')
        return render_template('board_form.html', board=board, post=None, targets=target_rows, **notice_context(board))

    @bp.route('/board/<slug>/<post_id>')
    @login_required()
    def post_detail(slug, post_id):
        board = load_board(slug)
        if not board or not allowed(board['read_role']):
            return redirect(board_url('boards.index'))
        rows = supabase.table('posts').select('*').eq('id', post_id).eq('board_id', board['id']) \
            .is_('deleted_at', 'null').execute().data or []
        if not rows:
            flash('글을 찾을 수 없습니다.', 'danger')
            return redirect(board_url('boards.board_list', slug=slug))
        post = rows[0]
        align_notice_context(board, post)
        comments = supabase.table('post_comments').select('*').eq('post_id', post_id) \
            .is_('deleted_at', 'null').order('created_at').execute().data or []
        attachments = supabase.table('post_attachments').select('*').eq('post_id', post_id) \
            .order('display_order').execute().data or []
        members = member_map([post['author_id']] + [comment['author_id'] for comment in comments])
        post['author'] = members.get(post['author_id'], {'name': '알 수 없음'})
        for comment in comments:
            comment['author'] = members.get(comment['author_id'], {'name': '알 수 없음'})
        for attachment in attachments:
            attachment['signed_url'] = signed_url(attachment['storage_path'])
        target_label = None
        if post.get('history_id'):
            target = supabase.table('history').select('date, book_title').eq('id', post['history_id']).execute().data or []
            if target:
                target_label = f"{target[0]['date']} · {target[0].get('book_title') or '세미나'}"
        elif post.get('brick_book_id'):
            target = supabase.table('brick_books').select('title').eq('id', post['brick_book_id']).execute().data or []
            if target:
                target_label = target[0]['title']
        can_edit = int(post['author_id']) == int(session['user_id']) or session.get('user_role') == 'admin'
        if is_notice(board):
            can_edit = can_edit and allowed(board['write_role'])
        return render_template('board_post.html', board=board, post=post, comments=comments,
                               attachments=attachments, target_label=target_label, can_edit=can_edit, **notice_context(board))

    @bp.route('/board/<slug>/<post_id>/edit', methods=['GET', 'POST'])
    @login_required()
    def edit(slug, post_id):
        board = load_board(slug)
        if not board:
            return redirect(board_url('boards.index'))
        rows = supabase.table('posts').select('*').eq('id', post_id).eq('board_id', board['id']) \
            .is_('deleted_at', 'null').execute().data or []
        if not rows:
            return redirect(board_url('boards.board_list', slug=slug))
        post = rows[0]
        if is_notice(board) and not allowed(board['write_role']):
            abort(403)
        align_notice_context(board, post)
        if int(post['author_id']) != int(session['user_id']) and session.get('user_role') != 'admin':
            flash('수정할 권한이 없습니다.', 'danger')
            return redirect(board_url('boards.post_detail', slug=slug, post_id=post_id))
        if request.method == 'POST':
            try:
                payload = validate_post(board, request.form, existing=post)
                payload['updated_at'] = datetime.now(timezone.utc).isoformat()
                existing = supabase.table('post_attachments').select('id').eq('post_id', post_id).execute().data or []
                new_files = [file for file in request.files.getlist('images') if file and file.filename]
                if len(existing) + len(new_files) > 5:
                    raise ValueError('기존 이미지를 포함해 최대 5개까지 올릴 수 있습니다.')
                images = prepare_uploads(new_files)
                upload_images(post_id, images, len(existing))
                supabase.table('posts').update(payload).eq('id', post_id).execute()
                invalidate_cache('search')
                flash('글을 수정했습니다.', 'success')
                values = {'term_id': payload.get('term_id')} if is_notice(board) else {}
                return redirect(board_url('boards.post_detail', slug=slug, post_id=post_id, **values))
            except Exception as exc:
                flash(str(exc), 'danger')
        attachments = supabase.table('post_attachments').select('*').eq('post_id', post_id).order('display_order').execute().data or []
        for attachment in attachments:
            attachment['signed_url'] = signed_url(attachment['storage_path'])
        return render_template('board_form.html', board=board, post=post, targets=targets(board['board_type']), attachments=attachments, **notice_context(board))

    @bp.route('/api/board/posts/<post_id>/delete', methods=['POST'])
    @login_required()
    def delete_post(post_id):
        rows = supabase.table('posts').select('author_id').eq('id', post_id).is_('deleted_at', 'null').execute().data or []
        if not rows:
            return jsonify({'status': 'error', 'message': '글을 찾을 수 없습니다.'}), 404
        if int(rows[0]['author_id']) != int(session['user_id']) and session.get('user_role') != 'admin':
            return jsonify({'status': 'error', 'message': '권한이 없습니다.'}), 403
        supabase.table('posts').update({'deleted_at': datetime.now(timezone.utc).isoformat()}).eq('id', post_id).execute()
        invalidate_cache('boards', 'search')
        return jsonify({'status': 'success'})

    @bp.route('/api/board/posts/<post_id>/comments', methods=['POST'])
    @login_required()
    def create_comment(post_id):
        content = ((request.json or {}).get('content') or '').strip()
        if not content or len(content) > 5000:
            return jsonify({'status': 'error', 'message': '댓글은 1~5,000자로 입력해주세요.'}), 400
        posts = supabase.table('posts').select('board_id').eq('id', post_id).is_('deleted_at', 'null').execute().data or []
        if not posts:
            return jsonify({'status': 'error', 'message': '글을 찾을 수 없습니다.'}), 404
        boards = supabase.table('boards').select('*').eq('id', posts[0]['board_id']).execute().data or []
        if not boards or not boards[0]['allow_comments'] or not allowed(boards[0]['read_role']):
            return jsonify({'status': 'error', 'message': '댓글을 작성할 수 없습니다.'}), 403
        row = supabase.table('post_comments').insert({
            'post_id': post_id, 'author_id': session['user_id'], 'content': content
        }).execute().data[0]
        return jsonify({'status': 'success', 'comment': row})

    @bp.route('/api/board/comments/<comment_id>/delete', methods=['POST'])
    @login_required()
    def delete_comment(comment_id):
        rows = supabase.table('post_comments').select('author_id').eq('id', comment_id) \
            .is_('deleted_at', 'null').execute().data or []
        if not rows:
            return jsonify({'status': 'error', 'message': '댓글을 찾을 수 없습니다.'}), 404
        if int(rows[0]['author_id']) != int(session['user_id']) and session.get('user_role') != 'admin':
            return jsonify({'status': 'error', 'message': '권한이 없습니다.'}), 403
        supabase.table('post_comments').update({'deleted_at': datetime.now(timezone.utc).isoformat()}) \
            .eq('id', comment_id).execute()
        return jsonify({'status': 'success'})

    def strict_admin():
        return session.get('user_role') == 'admin'

    def board_definition(data):
        name, slug = (data.get('name') or '').strip(), (data.get('slug') or '').strip().lower()
        board_type = data.get('board_type') or 'general'
        read_role, write_role = data.get('read_role') or 'member', data.get('write_role') or 'member'
        if not name or not re.fullmatch(r'[a-z0-9][a-z0-9-]{1,48}', slug):
            raise ValueError('이름과 영문 소문자·숫자·하이픈으로 된 주소를 입력해주세요.')
        if board_type not in ('general', 'seminar_review', 'brick_book_review'):
            raise ValueError('지원하지 않는 게시판 유형입니다.')
        if read_role not in ROLE_LEVEL or write_role not in ROLE_LEVEL:
            raise ValueError('지원하지 않는 권한입니다.')
        return {
            'name': name, 'slug': slug, 'board_type': board_type,
            'read_role': read_role, 'write_role': write_role,
            'allow_comments': data.get('allow_comments', True) is True,
            'is_active': data.get('is_active', True) is True,
            'display_order': int(data.get('display_order') or 0),
            'updated_at': datetime.now(timezone.utc).isoformat(),
        }

    @bp.route('/admin/boards')
    @login_required(role='admin')
    def admin_index():
        if not strict_admin():
            flash('회장만 게시판을 관리할 수 있습니다.', 'danger')
            return redirect(board_url('boards.index'))
        rows = supabase.table('boards').select('*').order('display_order').order('name').execute().data or []
        deleted = supabase.table('posts').select('id, title, board_id, deleted_at').order('deleted_at', desc=True) \
            .limit(100).execute().data or []
        deleted = [post for post in deleted if post.get('deleted_at')]
        board_names = {row['id']: row['name'] for row in rows}
        for post in deleted:
            post['board_name'] = board_names.get(post['board_id'], '게시판')
        return render_template('admin_boards.html', boards=rows, deleted_posts=deleted)

    @bp.route('/api/admin/boards/create', methods=['POST'])
    @login_required(role='admin')
    def admin_create():
        if not strict_admin():
            return jsonify({'status': 'error', 'message': '권한이 없습니다.'}), 403
        try:
            created = supabase.table('boards').insert(board_definition(request.json or {})).execute().data[0]
            invalidate_cache('boards', 'search')
            return jsonify({'status': 'success', 'board': created})
        except Exception as exc:
            return jsonify({'status': 'error', 'message': str(exc)}), 400

    @bp.route('/api/admin/boards/<board_id>/update', methods=['POST'])
    @login_required(role='admin')
    def admin_update(board_id):
        if not strict_admin():
            return jsonify({'status': 'error', 'message': '권한이 없습니다.'}), 403
        try:
            supabase.table('boards').update(board_definition(request.json or {})).eq('id', board_id).execute()
            invalidate_cache('boards', 'search')
            return jsonify({'status': 'success'})
        except Exception as exc:
            return jsonify({'status': 'error', 'message': str(exc)}), 400

    @bp.route('/api/admin/boards/reorder', methods=['POST'])
    @login_required(role='admin')
    def admin_reorder():
        if not strict_admin():
            return jsonify({'status': 'error', 'message': '권한이 없습니다.'}), 403
        for idx, board_id in enumerate((request.json or {}).get('board_ids') or []):
            supabase.table('boards').update({'display_order': (idx + 1) * 10}).eq('id', board_id).execute()
            invalidate_cache('boards', 'search')
        return jsonify({'status': 'success'})

    @bp.route('/api/admin/board/posts/<post_id>/restore', methods=['POST'])
    @login_required(role='admin')
    def admin_restore_post(post_id):
        if not strict_admin():
            return jsonify({'status': 'error', 'message': '권한이 없습니다.'}), 403
        supabase.table('posts').update({'deleted_at': None}).eq('id', post_id).execute()
        invalidate_cache('boards', 'search')
        return jsonify({'status': 'success'})

    app.register_blueprint(bp)
