import os
import hmac
import time
import re
import uuid
from datetime import datetime, timedelta, timezone
from io import BytesIO

from flask import (
    abort, flash, g, jsonify, make_response, redirect, render_template, request, session, url_for,
)
from guest_email_verify import normalize_knu_email, is_valid_knu_email, request_guest_email_code, verify_guest_email_code, get_verified_guest_email
from minipc_security import authenticated_member, _signed_csrf_mac, SIGNED_CSRF_MAX_AGE
from security_utils import forwarded_client_address
from topic_credentials import (
    generate_topic_edit_token, review_edit_token_digest, review_edit_token_matches,
    review_request_fingerprint,
)
from storage_media import browser_storage_url
from board_content import prepare_image
from PIL import Image, ImageOps, UnidentifiedImageError
from werkzeug.routing import BuildError
from engagement_utils import clean_text as _clean_text
from engagement_utils import form_is_open as _form_is_open
from engagement_utils import normalize_kyobo_url as _normalize_kyobo_url
from topic_lifecycle import topic_event_close_at, topic_event_is_open


STUDENT_ID_PATTERN = re.compile(r"^[0-9]{4,12}$")
# Link reviews without login: at most 5 new submissions and 10 failed edit/claim
# checks per browser address and form within the window.
GUEST_SUBMIT_LIMIT = 5
GUEST_FAILURE_LIMIT = 10
GUEST_WINDOW_MINUTES = 15
REVISION_PRIVATE_KEYS = {"id", "created_at", "updated_at", "deleted_at", "edit_token_hash"}


def cohort_name(name, cohort):
    name = (name or '').strip() or '회원'
    cohort = str(cohort or '').strip()
    if cohort and not cohort.endswith('기'):
        cohort += '기'
    return f'{cohort} {name}' if cohort else name


def review_author_label(row, member_by_id=None, staff=False, mark_guest=False):
    members = member_by_id or {}
    member = members.get(row.get('member_id'))
    if not member and row.get('student_id'):
        matches = [m for m in members.values() if m.get('student_id') and str(m['student_id']) == str(row['student_id'])]
        if len(matches) == 1:
            member = matches[0]
    name = (member or {}).get('name') or row.get('author_name') or '회원'
    label = cohort_name(name, (member or {}).get('recruiting_class'))
    return f'{label} (비회원)' if (staff or mark_guest) and row.get('identity_kind') == 'guest' else label


def review_image_url(db, row):
    if not row.get('image_path'):
        return None
    try:
        result = db.storage.from_('engagement-photos').create_signed_url(row['image_path'], 3600)
        value = (result.get('signedURL') or result.get('signedUrl') or result.get('signed_url')) if isinstance(result, dict) else getattr(result, 'signed_url', None)
        return browser_storage_url(value)
    except (ValueError, AttributeError, KeyError):
        return None


def _student_id(value):
    value = re.sub(r"[\s-]", "", str(value or ""))
    return value if STUDENT_ID_PATTERN.match(value) else ""


FORM_TABLES = {
    "seminar": "seminar_review_forms",
    "brick-recruitment": "brick_recruitments",
    "brick-review": "brick_review_forms",
}


def _now_iso():
    return datetime.now(timezone.utc).isoformat()


def _kst_datetime_input(value):
    if not value:
        return None
    naive = datetime.fromisoformat(value)
    return naive.replace(tzinfo=timezone(timedelta(hours=9))).astimezone(timezone.utc).isoformat()


def _public_base():
    configured = os.environ.get("PUBLIC_BASE_URL", "").strip().rstrip("/")
    return configured or request.url_root.rstrip("/")


def _social_meta(title, description, canonical=None, image=None, noindex=False):
    return {
        "title": title,
        "description": description,
        "canonical": canonical or f"{_public_base()}{request.path}",
        "image": image or f"{_public_base()}{url_for('static', filename='og/club-preview-v2.png')}",
        "noindex": noindex,
    }


def init_engagement_routes(app, supabase, login_required, voting_window_for=None,
                           topic_event_lifecycle=None):
    def current_member(allow_remembered=False):
        return authenticated_member(supabase)

    def resolve_member(form):
        member = current_member()
        if not member:
            abort(401)
        return member

    def upload_optional_image(file, folder, bucket="engagement-photos"):
        if not file or not file.filename:
            return None, None
        raw = file.read(5 * 1024 * 1024 + 1)
        if len(raw) > 5 * 1024 * 1024:
            raise ValueError("사진은 5MB 이하만 올릴 수 있습니다.")
        try:
            with Image.open(BytesIO(raw)) as source:
                image = ImageOps.exif_transpose(source).convert("RGB")
                image.thumbnail((1200, 1200), Image.Resampling.LANCZOS)
                output = BytesIO()
                image.save(output, "WEBP", quality=82, method=6)
                payload = output.getvalue()
        except (UnidentifiedImageError, OSError):
            raise ValueError("JPG, PNG, WEBP 형식의 정상적인 사진만 올릴 수 있습니다.")
        if len(payload) > 1024 * 1024:
            raise ValueError("사진을 압축한 뒤에도 1MB를 넘습니다. 더 작은 사진을 골라주세요.")
        path = f"{folder}/{uuid.uuid4()}.webp"
        supabase.storage.from_(bucket).upload(
            path, payload, {"content-type": "image/webp", "upsert": "false"}
        )
        return path, "image/webp"

    def image_url(path):
        if not path:
            return None
        try:
            return browser_storage_url(f"{os.environ.get('SUPABASE_URL', '').rstrip('/')}/storage/v1/object/public/book-covers/{path}")
        except ValueError:
            return None

    def save_revision(kind, row):
        payload = {
            key: value for key, value in row.items()
            if key not in REVISION_PRIVATE_KEYS
        }
        if row.get("member_id") is None:
            actor_kind = "guest"
        else:
            actor_kind = "staff" if session.get("user_role") in ("admin", "officer") else "member"
        supabase.table("submission_revisions").insert({
            "submission_type": kind,
            "submission_id": row["id"],
            "member_id": row.get("member_id"),
            "payload": payload,
            "actor_kind": actor_kind,
        }).execute()

    def review_request_hash(form_id):
        address = forwarded_client_address(
            request.headers.get("X-App-Client-IP") if g.get("trusted_app_proxy") else None,
            request.remote_addr,
        )
        return review_request_fingerprint(address, form_id, app.secret_key)

    def review_attempts_exceeded(form_id, action, limit, failed_only):
        since = (datetime.now(timezone.utc) - timedelta(minutes=GUEST_WINDOW_MINUTES)).isoformat()
        try:
            query = supabase.table("review_edit_attempts").select("id", count="exact") \
                .eq("form_id", form_id).eq("request_hash", review_request_hash(form_id)) \
                .eq("action", action).gte("created_at", since)
            if failed_only:
                query = query.eq("succeeded", False)
            result = query.execute()
            return (result.count or 0) >= limit
        except Exception:
            app.logger.warning("review attempt lookup failed")
            # Fail closed for anonymous writes: no audit table, no guest writes.
            return True

    def record_review_attempt(form_id, action, succeeded):
        try:
            supabase.table("review_edit_attempts").insert({
                "form_id": form_id,
                "request_hash": review_request_hash(form_id),
                "action": action,
                "succeeded": bool(succeeded),
            }).execute()
        except Exception:
            app.logger.warning("review attempt audit failed")

    def joined_review(row):
        if row:
            row["author_label"] = review_author_label(row, {member["id"]: member} if (member := current_member()) else {})
            row["image_url"] = review_image_url(supabase, row)
            row["review_content"] = "\n\n".join(filter(None, [
                row.get("memorable_point"), row.get("discussion_point"), row.get("free_text"),
            ]))
        return row

    def review_by_student(form_id, student_id):
        if not student_id:
            return None
        rows = supabase.table("seminar_reviews").select("*").eq("form_id", form_id) \
            .eq("student_id", student_id).is_("deleted_at", "null").limit(1).execute().data or []
        return rows[0] if rows else None

    def review_content_payload():
        review_content = _clean_text(request.form.get("review_content"), 5000)
        if not review_content:
            raise ValueError("세미나 후기를 입력해주세요.")
        return {
            "memorable_point": review_content,
            "discussion_point": None,
            "free_text": None,
            "updated_at": _now_iso(),
            "deleted_at": None,
        }

    def render_review(form, seminar, member, existing, status=200, **extra):
        response = make_response(render_template(
            "engagement_form.html",
            form_kind="seminar_review",
            form_row=form,
            context_row=seminar,
            member=member,
            existing=joined_review(existing),
            is_open=_form_is_open(form),
            social_meta=_social_meta(
                f"{seminar.get('book_title') or '세미나'} 후기",
                f"{seminar.get('meeting_date')} 세미나 후기를 남겨주세요.",
                f"{_public_base()}{url_for('seminar_review_form', token=form['share_token'])}",
                noindex=True,
            ),
            **extra,
        ), status)
        # The completion screen shows a one-time edit code.
        response.headers["Cache-Control"] = "no-store"
        return response

    def upload_review_image():
        file = request.files.get("photo")
        if not file or not file.filename:
            return None, None
        content, mime, ext = prepare_image(file)
        path = f"seminar-reviews/{uuid.uuid4().hex}.{ext}"
        supabase.storage.from_("engagement-photos").upload(path, content, {"content-type": mime, "upsert": "false"})
        return path, mime

    def email_owns_review(row, email):
        if not email:
            return False
        if row.get('knu_email') == email:
            return True
        sid = row.get('student_id')
        if not sid:
            return False
        members = supabase.table('members').select('*').eq('student_id', sid).eq('knu_email', email).execute().data or []
        return any(m.get('account_status') == 'active' and m.get('member_status') not in ('inactive', 'blocked') and m.get('is_active') is not False for m in members)

    @app.post('/review/seminar/<uuid:token>/email/<action>')
    def seminar_review_email(token, action):
        csrf = request.form.get('csrf_token', '')
        try:
            version, issued, mac = csrf.split('.')
            valid_csrf = version == 's1' and 0 <= time.time() - int(issued) <= SIGNED_CSRF_MAX_AGE and hmac.compare_digest(mac, _signed_csrf_mac(app.secret_key, str(session.get('user_id') or 'guest'), issued))
        except (ValueError, TypeError):
            valid_csrf = False
        if not valid_csrf and not (session.get('sensitive_csrf') and hmac.compare_digest(csrf, session['sensitive_csrf'])):
            abort(403)
        if action not in ('request', 'verify'):
            abort(404)
        forms = supabase.table('seminar_review_forms').select('*').eq('share_token', str(token)).limit(1).execute().data or []
        if not forms:
            abort(404)
        form = forms[0]
        seminar = supabase.table('seminar_sessions').select('*').eq('id', form['seminar_session_id']).single().execute().data
        email = request.form.get('knu_email', '')
        if action == 'request':
            try:
                email = request_guest_email_code(app, supabase, email, 'review_edit', '세미나 후기 수정', str(form['id']))
                flash('인증번호를 메일로 보냈습니다.', 'success')
            except ValueError as exc:
                flash(str(exc), 'danger')
            except Exception:
                app.logger.exception('Review email delivery failed')
                flash('인증 메일을 보내지 못했습니다. 잠시 후 다시 시도해주세요.', 'danger')
            return render_review(form, seminar, None, None, email_step=True, guest_email=email)
        if not verify_guest_email_code(app, supabase, 'review_edit', str(form['id']), request.form.get('email_code')):
            flash('인증번호가 올바르지 않거나 만료되었습니다.', 'danger')
            return render_review(form, seminar, None, None, status=400, email_step=True, guest_email=email)
        email = get_verified_guest_email('review_edit', str(form['id']))
        rows = supabase.table('seminar_reviews').select('*').eq('form_id', form['id']).is_('deleted_at', 'null').execute().data or []
        row = next((r for r in rows if email_owns_review(r, email)), None)
        if not row:
            flash('이 메일로 작성한 후기를 찾을 수 없습니다.', 'warning')
        return render_review(form, seminar, None, row, guest_email=email, guest_name=(row or {}).get('author_name'), guest_student_id=(row or {}).get('student_id'))

    def submit_guest_review(form, seminar):
        """Link submission without login. Returns a response for every outcome."""
        values = {
            "guest_name": _clean_text(request.form.get("author_name"), 40),
            "guest_student_id": _student_id(request.form.get("student_id")),
        }
        if (request.form.get("website") or "").strip():
            # Honeypot: answer like a validation error and store nothing.
            flash("제출 내용을 확인할 수 없습니다. 다시 시도해주세요.", "danger")
            return render_review(form, seminar, None, None, status=400, **values)
        if not values["guest_name"] or not values["guest_student_id"]:
            flash("이름과 학번(숫자)을 입력해주세요.", "danger")
            return render_review(form, seminar, None, None, status=400, **values)
        raw_email = request.form.get('knu_email') or ''
        email = normalize_knu_email(raw_email)
        if raw_email and not is_valid_knu_email(raw_email, email):
            flash('경북대 학교 메일(@knu.ac.kr) 형식을 확인해주세요.', 'danger')
            return render_review(form, seminar, None, None, status=400, **values)
        payload = review_content_payload()
        existing = review_by_student(form["id"], values["guest_student_id"])
        if existing:
            verified_email = get_verified_guest_email("review_edit", str(form["id"]))
            email_ok = email_owns_review(existing, verified_email)
            if existing.get("identity_kind") != "guest" and not email_ok:
                flash("이 학번으로 계정에서 쓴 후기가 있습니다. 로그인한 뒤 수정해주세요.", "danger")
                return render_review(form, seminar, None, None, status=409, **values)
            if review_attempts_exceeded(form["id"], "edit", GUEST_FAILURE_LIMIT, True):
                flash("수정 확인이 잠시 제한되었습니다. 15분 후 다시 시도해주세요.", "danger")
                return render_review(form, seminar, None, None, status=429, **values)
            code = (request.form.get("edit_code") or "").strip()
            ok = email_ok or review_edit_token_matches(existing.get("edit_token_hash"), code, app.secret_key)
            record_review_attempt(form["id"], "edit", ok)
            if not ok:
                flash("이 학번으로 이미 낸 후기가 있습니다. 로그인하거나 제출 시 입력한 학교 메일로 6자리 인증 후 수정해주세요.", "danger")
                return render_review(form, seminar, None, None, status=403, need_edit_code=True, **values)
            image_path, image_type = upload_review_image()
            if image_path:
                payload.update(image_path=image_path, image_mime_type=image_type)
            save_revision("seminar_review", existing)
            payload["author_name"] = values["guest_name"]
            if email and (not existing.get("knu_email") or existing.get("knu_email") == email):
                payload["knu_email"] = email
            supabase.table("seminar_reviews").update(payload).eq("id", existing["id"]).execute()
            return render_review(form, seminar, None, None, guest_done=True, guest_updated=True, submitted_review=joined_review({**existing, **payload}), **values)
        if review_attempts_exceeded(form["id"], "submit", GUEST_SUBMIT_LIMIT, False):
            flash("짧은 시간에 제출이 너무 많습니다. 15분 후 다시 시도해주세요.", "danger")
            return render_review(form, seminar, None, None, status=429, **values)
        image_path, image_type = upload_review_image()
        if image_path:
            payload.update(image_path=image_path, image_mime_type=image_type)
        token = generate_topic_edit_token()
        payload.update({
            "form_id": form["id"],
            "seminar_session_id": form["seminar_session_id"],
            "member_id": None,
            "identity_kind": "guest",
            "author_name": values["guest_name"],
            "student_id": values["guest_student_id"],
            "edit_token_hash": review_edit_token_digest(token, app.secret_key),
        })
        if email:
            payload["knu_email"] = email
        supabase.table("seminar_reviews").insert(payload).execute()
        record_review_attempt(form["id"], "submit", True)
        return render_review(form, seminar, None, None, guest_done=True, edit_token=None if email else token, email_done=bool(email), submitted_review=joined_review(payload), **values)

    @app.context_processor
    def engagement_navigation_context():
        def review_login_url(next_path):
            # Sign-up/login entry; the Kakao route stays as fallback until the new login ships.
            try:
                return url_for("login", next=next_path)
            except BuildError:
                return url_for("kakao_login", next=next_path)

        def review_signup_url(next_path):
            # New members sign up with the semester code; after approval and login
            # they return to the link and attach the review with its edit code.
            try:
                return url_for("signup", next=next_path)
            except BuildError:
                return review_login_url(next_path)

        return {
            "review_login_url": review_login_url,
            "review_signup_url": review_signup_url,
            "engagement_image_url": image_url,
            "default_social_image_url": f"{_public_base()}{url_for('static', filename='og/club-preview-v2.png')}",
        }

    @app.post("/participate/forget")
    def forget_participation_identity():
        session.pop("participation_member_id", None)
        flash("이 브라우저에 기억한 회원 정보를 지웠습니다.", "success")
        return redirect(request.referrer or url_for("engagement_now"))

    @app.get("/now")
    def engagement_now():
        cards = []
        # 세미나 참석/불참 투표는 카카오톡에서 진행합니다.

        logged_in = bool(session.get("user_id") and session.get("user_role"))
        if logged_in:
            topic_rows = (
                supabase.table("topic_events")
                .select("id,meeting_date,book_title,book_author,share_token,created_at,is_active,seminar_week_id,seminar_session_id,late_until")
                .eq("is_active", True)
                .order("meeting_date")
                .execute().data or []
            )
            # 이 화면에 먼저 들어와도 세미나 화면과 동일한 공유 회차 마감 기준을 적용한다.
            if topic_event_lifecycle:
                topic_rows = topic_event_lifecycle(topic_rows)
            else:
                topic_rows = [row for row in topic_rows if topic_event_is_open(row)]
            for row in topic_rows:
                if not row.get("is_active"):
                    continue
                deadline = topic_event_close_at(row)
                close_at = deadline.astimezone(timezone.utc).isoformat() if deadline else None
                cards.append({
                    "kind": "발제문",
                    "title": row.get("book_title") or "이번 세미나 발제문",
                    "description": f"{row.get('meeting_date')} 세미나 · 먼저 제출된 발제문을 확인하고 중복을 피할 수 있어요.",
                    "url": url_for("view_shared_topics", token=row["share_token"]),
                    "close_at": close_at,
                })

        seminar_forms = [
            form for form in (
                supabase.table("seminar_review_forms")
                .select("*").eq("status", "open").order("close_at")
                .execute().data or []
            ) if _form_is_open(form)
        ]
        seminar_map = {}
        seminar_ids = list({form["seminar_session_id"] for form in seminar_forms})
        if seminar_ids:
            seminar_map = {
                row["id"]: row for row in
                supabase.table("seminar_sessions")
                .select("id,meeting_date,book_title,book_author")
                .in_("id", seminar_ids).execute().data or []
            }
        for form in seminar_forms:
            seminar = seminar_map.get(form["seminar_session_id"], {})
            cards.append({
                "kind": "세미나 후기",
                "title": seminar.get("book_title") or "세미나 후기",
                "description": f"{seminar.get('meeting_date', '')} 세미나에서 기억에 남은 내용을 남겨주세요.",
                "url": url_for("seminar_review_form", token=form["share_token"]),
                "close_at": form.get("close_at"),
            })

        recruitments = [
            form for form in (
                supabase.table("brick_recruitments")
                .select("*").eq("status", "open").order("close_at")
                .execute().data or []
            ) if _form_is_open(form)
        ]
        review_forms = [
            form for form in (
                supabase.table("brick_review_forms")
                .select("*").eq("status", "open").order("close_at")
                .execute().data or []
            ) if _form_is_open(form)
        ]
        project_ids = list({form["project_id"] for form in recruitments + review_forms})
        project_map = {}
        if project_ids:
            project_map = {
                row["id"]: row for row in
                supabase.table("brick_projects")
                .select("id,title,description").in_("id", project_ids)
                .execute().data or []
            }
        for form in recruitments:
            project = project_map.get(form["project_id"], {})
            cards.append({
                "kind": "벽돌책 모집",
                "title": project.get("title") or "벽돌책 모집",
                "description": _clean_text(project.get("description"), 120),
                "url": url_for("brick_application_form", token=form["share_token"]),
                "close_at": form.get("close_at"),
            })
        for form in review_forms:
            project = project_map.get(form["project_id"], {})
            cards.append({
                "kind": "벽돌책 후기",
                "title": project.get("title") or "벽돌책 후기",
                "description": "완독 경험과 기억에 남은 내용을 기록해주세요.",
                "url": url_for("brick_review_form", token=form["share_token"]),
                "close_at": form.get("close_at"),
            })

        cards.sort(key=lambda row: row.get("close_at") or "9999")
        return render_template(
            "engagement_now.html",
            cards=cards,
            logged_in=logged_in,
            remembered_member=current_member(),
            social_meta=_social_meta(
                "지금 참여하기 · 책 먹는 호반우",
                "현재 열려 있는 발제문, 세미나 후기, 벽돌책 모집과 책 추천을 한곳에서 확인하세요." if logged_in else "열려 있는 신청·후기를 확인하세요.",
                f"{_public_base()}/now",
            ),
        )

    @app.route("/books/suggest", methods=["GET", "POST"])
    def book_suggest():
        member = current_member()
        if request.method == "POST":
            try:
                member = resolve_member(request.form)
                title = _clean_text(request.form.get("title"), 200)
                author = _clean_text(request.form.get("author"), 120)
                note = _clean_text(request.form.get("note"), 3000)
                kyobo_url = _normalize_kyobo_url(request.form.get("kyobo_url"))
                targets = [item for item in request.form.getlist("targets") if item in ("curriculum", "brick_book")]
                if not title or not author or not note or not targets:
                    raise ValueError("도서명, 저자, 추천 이유와 추천 분야를 모두 입력해주세요.")
                existing = (
                    supabase.table("book_catalog")
                    .select("*")
                    .eq("kyobo_url", kyobo_url)
                    .limit(1)
                    .execute()
                    .data
                    or []
                )
                cover_path, cover_type = upload_optional_image(
                    request.files.get("cover"), "covers", bucket="book-covers"
                )
                if existing:
                    book = existing[0]
                    if cover_path and not book.get("cover_path"):
                        supabase.table("book_catalog").update({
                            "cover_path": cover_path,
                            "cover_mime_type": cover_type,
                            "updated_at": _now_iso(),
                        }).eq("id", book["id"]).execute()
                else:
                    book = supabase.table("book_catalog").insert({
                        "title": title,
                        "author": author,
                        "kyobo_url": kyobo_url,
                        "cover_path": cover_path,
                        "cover_mime_type": cover_type,
                        "created_by": member["id"],
                    }).execute().data[0]
                active = (
                    supabase.table("book_suggestions")
                    .select("*")
                    .eq("book_id", book["id"])
                    .neq("status", "archived")
                    .limit(1)
                    .execute()
                    .data
                    or []
                )
                if active:
                    suggestion = active[0]
                    supabase.table("book_suggestion_targets").upsert([
                        {"suggestion_id": suggestion["id"], "target_type": item} for item in targets
                    ], on_conflict="suggestion_id,target_type").execute()
                    supabase.table("book_suggestion_supporters").upsert({
                        "suggestion_id": suggestion["id"],
                        "member_id": member["id"],
                        "reason": note[:500],
                        "withdrawn_at": None,
                        "created_at": _now_iso(),
                    }, on_conflict="suggestion_id,member_id").execute()
                    if suggestion["created_by"] != member["id"]:
                        supabase.table("book_suggestion_comments").insert({
                            "suggestion_id": suggestion["id"],
                            "member_id": member["id"],
                            "content": note[:2000],
                        }).execute()
                    flash("이미 추천된 책이라 기존 추천에 관심과 의견을 합쳤습니다.", "success")
                    return redirect(url_for("book_suggestion_detail", suggestion_id=suggestion["id"]))
                suggestion = supabase.table("book_suggestions").insert({
                    "book_id": book["id"],
                    "created_by": member["id"],
                    "note": note,
                }).execute().data[0]
                supabase.table("book_suggestion_targets").insert([
                    {"suggestion_id": suggestion["id"], "target_type": item} for item in targets
                ]).execute()
                supabase.table("book_suggestion_supporters").insert({
                    "suggestion_id": suggestion["id"],
                    "member_id": member["id"],
                    "reason": note[:500],
                }).execute()
                flash("책 추천을 등록했습니다.", "success")
                return redirect(url_for("book_suggestion_detail", suggestion_id=suggestion["id"], submitted="1"))
            except ValueError as exc:
                flash(str(exc), "danger")
            except Exception as exc:
                app.logger.error("book suggestion failed: %s", exc, exc_info=True)
                flash("추천을 저장하지 못했습니다. 잠시 후 다시 시도해주세요.", "danger")
        return render_template(
            "book_suggest.html",
            member=member,
            social_meta=_social_meta(
                "책 추천하기 · 책 먹는 호반우",
                "커리큘럼이나 벽돌책으로 함께 읽고 싶은 책을 추천해주세요.",
                f"{_public_base()}/books/suggest",
                noindex=True,
            ),
        )

    @app.get("/books/suggestions")
    def book_suggestions():
        rows = (
            supabase.table("book_suggestions")
            .select("*")
            .neq("status", "archived")
            .order("created_at", desc=True)
            .execute().data or []
        )
        books = {}
        support_counts = {}
        targets_by_suggestion = {}
        if rows:
            book_ids = list({row["book_id"] for row in rows})
            suggestion_ids = [row["id"] for row in rows]
            books = {
                row["id"]: row for row in
                supabase.table("book_catalog").select("*").in_("id", book_ids)
                .execute().data or []
            }
            supporter_rows = (
                supabase.table("book_suggestion_supporters")
                .select("suggestion_id")
                .in_("suggestion_id", suggestion_ids)
                .is_("withdrawn_at", "null")
                .execute().data or []
            )
            for supporter in supporter_rows:
                sid = supporter.get("suggestion_id")
                support_counts[sid] = support_counts.get(sid, 0) + 1
            target_rows = (
                supabase.table("book_suggestion_targets")
                .select("suggestion_id,target_type")
                .in_("suggestion_id", suggestion_ids)
                .execute().data or []
            )
            for target in target_rows:
                targets_by_suggestion.setdefault(target.get("suggestion_id"), []).append(target.get("target_type"))

        suggestions = [{
            **row,
            "book": books.get(row["book_id"], {}),
            "support_count": support_counts.get(row["id"], 0),
            "targets": [value for value in targets_by_suggestion.get(row["id"], []) if value],
        } for row in rows]
        return render_template(
            "book_suggestions.html",
            suggestions=suggestions,
            social_meta=_social_meta(
                "함께 읽을 책 · 책 먹는 호반우",
                "회원들이 추천한 커리큘럼·벽돌책을 보고 관심을 표시해보세요.",
                f"{_public_base()}/books/suggestions",
            ),
        )

    @app.get("/books/suggestions/<uuid:suggestion_id>")
    def book_suggestion_detail(suggestion_id):
        suggestion = (
            supabase.table("book_suggestions").select("*")
            .eq("id", str(suggestion_id)).single().execute().data
        )
        if not suggestion or suggestion.get("status") == "archived":
            abort(404)
        book = supabase.table("book_catalog").select("*").eq("id", suggestion["book_id"]).single().execute().data
        supporter_rows = (
            supabase.table("book_suggestion_supporters")
            .select("member_id,reason,created_at")
            .eq("suggestion_id", str(suggestion_id))
            .is_("withdrawn_at", "null")
            .execute().data or []
        )
        comments = (
            supabase.table("book_suggestion_comments")
            .select("*")
            .eq("suggestion_id", str(suggestion_id))
            .is_("deleted_at", "null")
            .order("created_at")
            .execute().data or []
        )
        for row in comments:
            row["member"] = {"name": "회원"}
        member = current_member()
        supported = bool(member and any(row["member_id"] == member["id"] for row in supporter_rows))
        return render_template(
            "book_suggestion_detail.html",
            suggestion=suggestion,
            book=book,
            comments=comments,
            supporter_rows=supporter_rows,
            member=member,
            supported=supported,
            social_meta=_social_meta(
                f"{book['title']} · 함께 읽을 책",
                _clean_text(suggestion.get("note"), 140),
                f"{_public_base()}/books/suggestions/{suggestion_id}",
            ),
        )

    @app.post("/books/suggestions/<uuid:suggestion_id>/support")
    def support_book_suggestion(suggestion_id):
        try:
            member = resolve_member(request.form)
            existing = (
                supabase.table("book_suggestion_supporters")
                .select("member_id,withdrawn_at")
                .eq("suggestion_id", str(suggestion_id))
                .eq("member_id", member["id"])
                .limit(1).execute().data or []
            )
            if existing and not existing[0].get("withdrawn_at"):
                supabase.table("book_suggestion_supporters").update({
                    "withdrawn_at": _now_iso(),
                }).eq("suggestion_id", str(suggestion_id)).eq("member_id", member["id"]).execute()
                flash("관심 표시를 취소했습니다.", "success")
            elif existing:
                supabase.table("book_suggestion_supporters").update({
                    "withdrawn_at": None,
                    "reason": _clean_text(request.form.get("reason"), 500) or None,
                    "created_at": _now_iso(),
                }).eq("suggestion_id", str(suggestion_id)).eq("member_id", member["id"]).execute()
                flash("같이 읽고 싶다고 표시했습니다.", "success")
            else:
                supabase.table("book_suggestion_supporters").insert({
                    "suggestion_id": str(suggestion_id),
                    "member_id": member["id"],
                    "reason": _clean_text(request.form.get("reason"), 500) or None,
                }).execute()
                flash("같이 읽고 싶다고 표시했습니다.", "success")
        except ValueError as exc:
            flash(str(exc), "danger")
        return redirect(url_for("book_suggestion_detail", suggestion_id=suggestion_id))

    @app.post("/books/suggestions/<uuid:suggestion_id>/comments")
    def comment_book_suggestion(suggestion_id):
        try:
            member = resolve_member(request.form)
            content = _clean_text(request.form.get("content"), 2000)
            if not content:
                raise ValueError("댓글 내용을 입력해주세요.")
            supabase.table("book_suggestion_comments").insert({
                "suggestion_id": str(suggestion_id),
                "member_id": member["id"],
                "content": content,
            }).execute()
            flash("댓글을 남겼습니다.", "success")
        except ValueError as exc:
            flash(str(exc), "danger")
        return redirect(url_for("book_suggestion_detail", suggestion_id=suggestion_id))

    @app.route("/review/seminar/<uuid:token>", methods=["GET", "POST"])
    def seminar_review_form(token):
        forms = supabase.table("seminar_review_forms").select("*").eq("share_token", str(token)).limit(1).execute().data or []
        if not forms:
            abort(404)
        form = forms[0]
        seminar = supabase.table("seminar_sessions").select("*").eq("id", form["seminar_session_id"]).single().execute().data
        member = current_member()

        def member_review(member):
            rows = supabase.table("seminar_reviews").select("*").eq("form_id", form["id"]).eq("member_id", member["id"]).limit(1).execute().data or []
            return rows[0] if rows else None

        existing = member_review(member) if member else None
        unclaimed = None
        if member and not existing:
            row = review_by_student(form["id"], _student_id(member.get("student_id")))
            unclaimed = row if row and row.get("identity_kind") == "guest" else None
        if request.method == "POST":
            try:
                if not _form_is_open(form):
                    raise ValueError("후기 입력이 마감되었습니다.")
                if not member:
                    return submit_guest_review(form, seminar)
                if unclaimed:
                    raise ValueError("로그인 전에 이 학번으로 쓴 후기가 있습니다. 제출 시 입력한 학교 메일로 6자리 인증 후 수정해주세요.")
                existing = member_review(member)
                payload = review_content_payload()
                image_path, image_type = upload_review_image()
                if image_path:
                    payload.update(image_path=image_path, image_mime_type=image_type)
                payload.update({
                    "form_id": form["id"],
                    "seminar_session_id": form["seminar_session_id"],
                    "member_id": member["id"],
                    "identity_kind": "member",
                    "edit_token_hash": None,
                })
                sid = _student_id(member.get("student_id"))
                if sid:
                    payload["student_id"] = sid
                if existing:
                    save_revision("seminar_review", existing)
                    supabase.table("seminar_reviews").update(payload).eq("id", existing["id"]).execute()
                else:
                    supabase.table("seminar_reviews").insert(payload).execute()
                flash("세미나 후기를 저장했습니다.", "success")
                return redirect(url_for("seminar_review_form", token=token, **({"updated": "1"} if existing else {"submitted": "1"})))
            except ValueError as exc:
                flash(str(exc), "danger")
        return render_review(form, seminar, member, existing, unclaimed=unclaimed, just_submitted=request.args.get("submitted") == "1", just_updated=request.args.get("updated") == "1")

    @app.post("/review/seminar/<uuid:token>/claim")
    def seminar_review_claim(token):
        """Attach a review written without login to the logged-in member."""
        member = current_member()
        if not member:
            abort(401)
        forms = supabase.table("seminar_review_forms").select("*").eq("share_token", str(token)).limit(1).execute().data or []
        if not forms:
            abort(404)
        form = forms[0]
        target = url_for("seminar_review_form", token=token)
        sid = _student_id(member.get("student_id"))
        row = review_by_student(form["id"], sid)
        if not sid or not row or row.get("identity_kind") != "guest":
            flash("내 학번으로 로그인 없이 쓴 후기가 없습니다.", "danger")
            return redirect(target)
        if review_attempts_exceeded(form["id"], "claim", GUEST_FAILURE_LIMIT, True):
            flash("확인이 잠시 제한되었습니다. 15분 후 다시 시도해주세요.", "danger")
            return redirect(target)
        ok = review_edit_token_matches(row.get("edit_token_hash"), request.form.get("edit_code"), app.secret_key)
        record_review_attempt(form["id"], "claim", ok)
        if not ok:
            flash("수정 코드가 맞지 않습니다.", "danger")
            return redirect(target)
        if supabase.table("seminar_reviews").select("id").eq("form_id", form["id"]).eq("member_id", member["id"]).limit(1).execute().data:
            flash("이 세미나에 계정으로 쓴 후기가 이미 있습니다. 운영진에게 정리를 요청해주세요.", "danger")
            return redirect(target)
        supabase.table("seminar_reviews").update({
            "member_id": member["id"],
            "identity_kind": "member",
            "edit_token_hash": None,
            "updated_at": _now_iso(),
        }).eq("id", row["id"]).eq("identity_kind", "guest").execute()
        flash("로그인 전에 쓴 후기를 내 계정에 연결했습니다.", "success")
        return redirect(target)

    @app.route("/brick/apply/<uuid:token>", methods=["GET", "POST"])
    def brick_application_form(token):
        forms = supabase.table("brick_recruitments").select("*").eq("share_token", str(token)).limit(1).execute().data or []
        if not forms:
            abort(404)
        form = forms[0]
        project = supabase.table("brick_projects").select("*").eq("id", form["project_id"]).single().execute().data
        book = supabase.table("book_catalog").select("*").eq("id", project["book_id"]).single().execute().data
        member = current_member()
        existing = None
        if member:
            rows = supabase.table("brick_applications").select("*").eq("recruitment_id", form["id"]).eq("member_id", member["id"]).limit(1).execute().data or []
            existing = rows[0] if rows else None
        if request.method == "POST":
            try:
                if not _form_is_open(form):
                    raise ValueError("벽돌책 모집이 마감되었습니다.")
                member = resolve_member(request.form)
                rows = supabase.table("brick_applications").select("*").eq("recruitment_id", form["id"]).eq("member_id", member["id"]).limit(1).execute().data or []
                existing = rows[0] if rows else None
                motivation = _clean_text(request.form.get("motivation"), 5000)
                if not motivation:
                    raise ValueError("지원 동기를 입력해주세요.")
                payload = {
                    "recruitment_id": form["id"],
                    "project_id": form["project_id"],
                    "member_id": member["id"],
                    "motivation": motivation,
                    "availability": _clean_text(request.form.get("availability"), 2000) or None,
                    "note": _clean_text(request.form.get("note"), 2000) or None,
                    "status": "pending",
                    "updated_at": _now_iso(),
                }
                if existing:
                    save_revision("brick_application", existing)
                    supabase.table("brick_applications").update(payload).eq("id", existing["id"]).execute()
                else:
                    supabase.table("brick_applications").insert(payload).execute()
                flash("벽돌책 지원을 저장했습니다.", "success")
                return redirect(url_for("brick_application_form", token=token, **({"updated": "1"} if existing else {"submitted": "1"})))
            except ValueError as exc:
                flash(str(exc), "danger")
        return render_template(
            "engagement_form.html",
            just_submitted=request.args.get("submitted") == "1",
            just_updated=request.args.get("updated") == "1",
            form_kind="brick_application",
            form_row=form,
            context_row=project,
            book=book,
            member=member,
            existing=existing,
            is_open=_form_is_open(form),
            social_meta=_social_meta(
                f"{project['title']} · 벽돌책 모집",
                _clean_text(project.get("description"), 140),
                f"{_public_base()}{request.path}",
                noindex=True,
            ),
        )

    @app.route("/brick/review/<uuid:token>", methods=["GET", "POST"])
    def brick_review_form(token):
        forms = supabase.table("brick_review_forms").select("*").eq("share_token", str(token)).limit(1).execute().data or []
        if not forms:
            abort(404)
        form = forms[0]
        project = supabase.table("brick_projects").select("*").eq("id", form["project_id"]).single().execute().data
        book = supabase.table("book_catalog").select("*").eq("id", project["book_id"]).single().execute().data
        member = current_member()
        existing = None
        if member:
            rows = supabase.table("brick_reviews").select("*").eq("form_id", form["id"]).eq("member_id", member["id"]).limit(1).execute().data or []
            existing = rows[0] if rows else None
        if request.method == "POST":
            try:
                if not _form_is_open(form):
                    raise ValueError("벽돌책 후기 입력이 마감되었습니다.")
                member = resolve_member(request.form)
                rows = supabase.table("brick_reviews").select("*").eq("form_id", form["id"]).eq("member_id", member["id"]).limit(1).execute().data or []
                existing = rows[0] if rows else None
                memorable = _clean_text(request.form.get("memorable_point"), 5000)
                if not memorable:
                    raise ValueError("기억에 남은 내용을 입력해주세요.")
                image_path, image_type = upload_optional_image(request.files.get("photo"), "brick-reviews")
                payload = {
                    "form_id": form["id"],
                    "project_id": form["project_id"],
                    "member_id": member["id"],
                    "memorable_point": memorable,
                    "free_text": _clean_text(request.form.get("free_text"), 10000) or None,
                    "updated_at": _now_iso(),
                    "deleted_at": None,
                }
                if image_path:
                    payload.update(image_path=image_path, image_mime_type=image_type)
                if existing:
                    save_revision("brick_review", existing)
                    supabase.table("brick_reviews").update(payload).eq("id", existing["id"]).execute()
                else:
                    supabase.table("brick_reviews").insert(payload).execute()
                flash("벽돌책 후기를 저장했습니다.", "success")
                return redirect(url_for("brick_review_form", token=token, **({"updated": "1"} if existing else {"submitted": "1"})))
            except ValueError as exc:
                flash(str(exc), "danger")
        if existing and existing.get("image_path"):
            existing["image_url"] = review_image_url(supabase, existing)
        return render_template(
            "engagement_form.html",
            just_submitted=request.args.get("submitted") == "1",
            just_updated=request.args.get("updated") == "1",
            form_kind="brick_review",
            form_row=form,
            context_row=project,
            book=book,
            member=member,
            existing=existing,
            is_open=_form_is_open(form),
            social_meta=_social_meta(
                f"{project['title']} · 벽돌책 후기",
                "완독 경험과 기억에 남은 내용을 기록해주세요.",
                f"{_public_base()}{request.path}",
                noindex=True,
            ),
        )

    @app.get("/admin/engagement")
    @login_required(role="admin")
    def admin_engagement():
        suggestions = supabase.table("book_suggestions").select("*").in_(
            "status", ["suggested", "considering"]
        ).order("created_at", desc=True).execute().data or []
        books = {row["id"]: row for row in supabase.table("book_catalog").select("*").execute().data or []}
        for row in suggestions:
            row["book"] = books.get(row["book_id"], {})
        projects = supabase.table("brick_projects").select("*").order("created_at", desc=True).execute().data or []
        recruitments = {row["project_id"]: row for row in supabase.table("brick_recruitments").select("*").execute().data or []}
        reviews = {row["project_id"]: row for row in supabase.table("brick_review_forms").select("*").execute().data or []}
        project_ids = [row["id"] for row in projects]
        applications = []
        if project_ids:
            applications = supabase.table("brick_applications").select("*").in_("project_id", project_ids).order("created_at").execute().data or []
        applicant_ids = list({row["member_id"] for row in applications})
        applicant_map = {}
        if applicant_ids:
            applicant_map = {
                row["id"]: row for row in
                supabase.table("members").select("id,name,student_id,department").in_("id", applicant_ids).execute().data or []
            }
        applications_by_project = {}
        for application in applications:
            application["member"] = applicant_map.get(application["member_id"], {"name": "회원"})
            applications_by_project.setdefault(application["project_id"], []).append(application)
        for row in projects:
            row["book"] = books.get(row["book_id"], {})
            row["recruitment"] = recruitments.get(row["id"])
            row["review_form"] = reviews.get(row["id"])
            row["applications"] = applications_by_project.get(row["id"], [])
            if row["recruitment"]:
                row["recruitment"]["share_url"] = f"{_public_base()}/brick/apply/{row['recruitment']['share_token']}"
                row["application_count"] = len(row["applications"])
            if row["review_form"]:
                row["review_form"]["share_url"] = f"{_public_base()}/brick/review/{row['review_form']['share_token']}"
        return render_template(
            "admin_engagement.html",
            suggestions=suggestions,
            projects=projects,
        )

    @app.post("/api/admin/seminar_sessions/<uuid:session_id>/review-form")
    @login_required(role="admin")
    def create_seminar_review_form(session_id):
        existing = supabase.table("seminar_review_forms").select("*").eq("seminar_session_id", str(session_id)).limit(1).execute().data or []
        if existing:
            form = existing[0]
            supabase.table("seminar_review_forms").update({
                "status": "open",
                "updated_at": _now_iso(),
            }).eq("id", form["id"]).execute()
        else:
            form = supabase.table("seminar_review_forms").insert({
                "seminar_session_id": str(session_id),
                "instructions": _clean_text(request.form.get("instructions"), 2000) or None,
                "status": "open",
                "close_at": _kst_datetime_input(request.form.get("close_at")),
                "created_by": session.get("user_id"),
            }).execute().data[0]
        return jsonify(ok=True, url=f"{_public_base()}/review/seminar/{form['share_token']}")

    @app.post("/api/admin/brick-projects")
    @login_required(role="admin")
    def create_brick_project():
        suggestion_id = request.form.get("suggestion_id")
        suggestion = supabase.table("book_suggestions").select("*").eq("id", suggestion_id).single().execute().data
        if not suggestion:
            return jsonify(ok=False, error="추천을 찾을 수 없습니다."), 404
        title = _clean_text(request.form.get("title"), 200)
        description = _clean_text(request.form.get("description"), 5000)
        if not title or not description:
            return jsonify(ok=False, error="모집 제목과 설명을 입력해주세요."), 400
        try:
            capacity = int(request.form.get("capacity") or 10)
        except (TypeError, ValueError):
            return jsonify(ok=False, error="정원은 숫자로 입력해주세요."), 400
        if capacity < 1 or capacity > 100:
            return jsonify(ok=False, error="정원은 1명부터 100명 사이여야 합니다."), 400
        project = supabase.table("brick_projects").insert({
            "book_id": suggestion["book_id"],
            "source_suggestion_id": suggestion_id,
            "title": title,
            "description": description,
            "coordinator_id": session.get("user_id"),
            "capacity": capacity,
            "planned_start_date": request.form.get("planned_start_date") or None,
            "planned_end_date": request.form.get("planned_end_date") or None,
            "status": "recruiting",
        }).execute().data[0]
        recruitment = supabase.table("brick_recruitments").insert({
            "project_id": project["id"],
            "instructions": _clean_text(request.form.get("instructions"), 3000) or None,
            "status": "open",
            "close_at": _kst_datetime_input(request.form.get("close_at")),
            "created_by": session.get("user_id"),
        }).execute().data[0]
        supabase.table("book_suggestions").update({"status": "selected", "updated_at": _now_iso()}).eq("id", suggestion_id).execute()
        return jsonify(ok=True, url=f"{_public_base()}/brick/apply/{recruitment['share_token']}")

    @app.post("/api/admin/engagement/forms/<kind>/<uuid:form_id>/status")
    @login_required(role="admin")
    def update_engagement_form_status(kind, form_id):
        table = FORM_TABLES.get(kind)
        status = request.form.get("status") or (request.get_json(silent=True) or {}).get("status")
        allowed = {"seminar": {"draft", "open", "closed"}, "brick-recruitment": {"draft", "open", "closed", "finalized"}, "brick-review": {"draft", "open", "closed"}}
        if not table or status not in allowed[kind]:
            return jsonify(ok=False, error="올바르지 않은 상태입니다."), 400
        supabase.table(table).update({"status": status, "updated_at": _now_iso()}).eq("id", str(form_id)).execute()
        return jsonify(ok=True)

    @app.post("/api/admin/brick-projects/<uuid:project_id>/status")
    @login_required(role="admin")
    def update_brick_project_status(project_id):
        status = request.form.get("status")
        if status not in {"draft", "recruiting", "active", "completed", "archived"}:
            return jsonify(ok=False, error="올바르지 않은 상태입니다."), 400
        current = supabase.table("brick_projects").select("status").eq("id", str(project_id)).single().execute().data
        update = {"status": status, "updated_at": _now_iso()}
        if status == "active":
            update["actual_start_date"] = datetime.now().date().isoformat()
        if status == "completed":
            update["actual_end_date"] = datetime.now().date().isoformat()
        supabase.table("brick_projects").update(update).eq("id", str(project_id)).execute()
        if status == "active":
            supabase.table("brick_recruitments").update({
                "status": "finalized", "updated_at": _now_iso()
            }).eq("project_id", str(project_id)).execute()
        if status == "completed":
            supabase.table("brick_project_members").update({
                "status": "completed"
            }).eq("project_id", str(project_id)).eq("status", "active").execute()
            project = supabase.table("brick_projects").select("source_suggestion_id").eq("id", str(project_id)).single().execute().data
            if project and project.get("source_suggestion_id"):
                supabase.table("book_suggestions").update({
                    "status": "completed", "updated_at": _now_iso()
                }).eq("id", project["source_suggestion_id"]).execute()
        supabase.table("brick_project_status_history").insert({
            "project_id": str(project_id),
            "from_status": current.get("status") if current else None,
            "to_status": status,
            "changed_by": session.get("user_id"),
        }).execute()
        if status == "completed":
            existing = supabase.table("brick_review_forms").select("*").eq("project_id", str(project_id)).limit(1).execute().data or []
            if existing:
                supabase.table("brick_review_forms").update({"status": "open", "updated_at": _now_iso()}).eq("id", existing[0]["id"]).execute()
            else:
                supabase.table("brick_review_forms").insert({
                    "project_id": str(project_id),
                    "status": "open",
                    "created_by": session.get("user_id"),
                }).execute()
        return jsonify(ok=True)

    @app.post("/api/admin/brick-applications/<uuid:application_id>/status")
    @login_required(role="admin")
    def update_brick_application_status(application_id):
        status = request.form.get("status")
        if status == "accepted":
            try:
                supabase.rpc("accept_brick_application", {"p_application_id": str(application_id)}).execute()
            except Exception as exc:
                app.logger.error("accept application failed: %s", exc, exc_info=True)
                return jsonify(ok=False, error="정원이 찼거나 지원서를 처리할 수 없습니다."), 409
        elif status in {"pending", "rejected", "withdrawn"}:
            application = supabase.table("brick_applications").select("project_id,member_id").eq("id", str(application_id)).single().execute().data
            supabase.table("brick_applications").update({
                "status": status, "updated_at": _now_iso()
            }).eq("id", str(application_id)).execute()
            if application:
                supabase.table("brick_project_members").update({
                    "status": "withdrawn", "left_at": _now_iso()
                }).eq("project_id", application["project_id"]).eq("member_id", application["member_id"]).execute()
        else:
            return jsonify(ok=False, error="올바르지 않은 상태입니다."), 400
        return jsonify(ok=True)

    @app.post("/api/admin/seminar-reviews/<review_id>/delete")
    @login_required(role="admin")
    def delete_seminar_review(review_id):
        now_iso = _now_iso()
        updated = supabase.table("seminar_reviews").update({
            "deleted_at": now_iso,
            "updated_at": now_iso,
        }).eq("id", str(review_id)).is_("deleted_at", "null").execute().data or []
        if not updated:
            return jsonify(ok=False, error="후기를 찾을 수 없거나 이미 삭제되었습니다."), 404
        return jsonify(ok=True)
