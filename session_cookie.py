"""Session cookie that is only refreshed by real page navigations.

Flask re-sends the whole signed session cookie on every response when the
session is permanent and SESSION_REFRESH_EACH_REQUEST is on. A background
response (static file, service worker check, manifest, notification poll)
that started with an older cookie could then overwrite a newer one, for
example bringing back flash messages that a page had already shown.

Here a response only sets the cookie when the session data really changed,
or when it answers a top-level page navigation (which keeps the 90-day
remembered login rolling).
"""
from flask import request
from flask.sessions import SecureCookieSessionInterface

QUIET_ENDPOINTS = frozenset({'static', 'push_service_worker', 'push_manifest', 'storage_image', 'offline_page'})
QUIET_PREFIXES = ('/api/', '/static/', '/media/')


def is_page_navigation(req):
    """True for a top-level document request that may roll the login expiry."""
    if req.method not in ('GET', 'HEAD'):
        return False
    if req.endpoint in QUIET_ENDPOINTS or req.path.startswith(QUIET_PREFIXES):
        return False
    mode = (req.headers.get('Sec-Fetch-Mode') or '').lower()
    dest = (req.headers.get('Sec-Fetch-Dest') or '').lower()
    if mode or dest:
        return mode == 'navigate' or dest == 'document'
    # Older browsers/webviews without Fetch Metadata: treat page GETs as navigations.
    return True


class QuietRefreshSessionInterface(SecureCookieSessionInterface):
    def open_session(self, app, req):
        session = super().open_session(app, req)
        if session is not None:
            session.baseline_snapshot = self._snapshot(session)
        return session

    def save_session(self, app, session, response):
        super().save_session(app, session, response)
        immutable = response.headers.get('X-App-Static-Immutable') == '1'
        public = response.headers.get('X-App-Public-Cacheable') == 'anonymous-v1'
        if not (immutable or public):
            return

        # Flask may add Vary: Cookie after the cache-marking hooks run. Revoke the
        # shareable marker if a cookie or any identity ended up involved; otherwise
        # discard the harmless Vary so shared caches can serve it.
        cookie_name = app.config.get('SESSION_COOKIE_NAME', 'session')
        tainted = 'Set-Cookie' in response.headers
        if public and not tainted:
            tainted = (bool(session) or bool(request.args) or bool(request.cookies.get(cookie_name))
                       or bool(request.headers.get('Authorization')))
        if tainted:
            response.headers.pop('X-App-Static-Immutable', None)
            response.headers.pop('X-App-Public-Cacheable', None)
            response.headers['Cache-Control'] = 'private, no-store'
        else:
            vary = [header for header in response.vary if header.lower() != 'cookie']
            if vary:
                response.headers['Vary'] = ', '.join(vary)
            else:
                response.headers.pop('Vary', None)

    def _snapshot(self, session):
        try:
            return self.serializer.dumps(dict(session))
        except Exception:
            return None

    def should_set_cookie(self, app, session):
        if not super().should_set_cookie(app, session):
            return False
        baseline = getattr(session, 'baseline_snapshot', None)
        changed = baseline is None or self._snapshot(session) != baseline
        if changed:
            return True
        return is_page_navigation(request)
