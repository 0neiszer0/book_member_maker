"""Short-lived DB snapshots and content-addressed caches for Flask reads."""

import os
from collections import OrderedDict
from threading import Lock
from time import monotonic
from weakref import WeakValueDictionary, ref

from flask import current_app, g, has_app_context, has_request_context


def cache_enabled():
    if os.environ.get('ENABLE_META_CACHE') == '0':
        return False
    return not (has_app_context() and current_app.config.get('TESTING')
                and not current_app.config.get('ENABLE_META_CACHE_IN_TESTS'))


def db_scope(db):
    return id(db)


def request_cached(key, loader):
    if not has_request_context():
        return loader()
    cache = g.setdefault('_req_cache', {})
    if key not in cache:
        cache[key] = loader()
    return cache[key]


def _matches(key, prefix):
    if prefix is None:
        return True
    if isinstance(key, tuple):
        parts = prefix if isinstance(prefix, tuple) else (prefix,)
        return key[:len(parts)] == parts
    if isinstance(prefix, tuple) and len(prefix) == 1:
        prefix = prefix[0]
    return key == prefix or (isinstance(key, str) and isinstance(prefix, str)
                             and key.startswith(prefix))


def _same_db(owner, db):
    if db is None:
        return owner is None
    return owner is not None and owner() is db


class SingleFlightTTLCache:
    def __init__(self):
        self._entries = {}
        self._flights = WeakValueDictionary()
        self._lock = Lock()

    def _get_fresh(self, key, ttl, db):
        entry = self._entries.get(key)
        if entry is not None:
            loaded_at, _, _, owner = entry
            if _same_db(owner, db) and monotonic() - loaded_at < ttl:
                return entry
        return None

    def get_or_load(self, key, loader, ttl=30.0, *, db=None):
        if not cache_enabled():
            return loader()
        with self._lock:
            entry = self._get_fresh(key, ttl, db)
            if entry is not None:
                return entry[1]
            flight = self._flights.get(key)
            if flight is None:
                flight = self._flights[key] = Lock()
        with flight:
            with self._lock:
                entry = self._get_fresh(key, ttl, db)
                if entry is not None:
                    return entry[1]
            value = loader()
            with self._lock:
                # An invalidation can detach this flight while the loader is running.
                if self._flights.get(key) is flight:
                    now = monotonic()
                    # Discard expired revisions and per-query keys as new values arrive.
                    for expired in [k for k, (loaded_at, _, lifetime, owner) in self._entries.items()
                                    if now - loaded_at >= lifetime or (owner is not None and owner() is None)]:
                        del self._entries[expired]
                    # Retain identity weakly so Python cannot recycle a database id into a hit.
                    self._entries[key] = (now, value, ttl, ref(db) if db is not None else None)
            return value

    def invalidate(self, prefix=None):
        with self._lock:
            for mapping in (self._entries, self._flights):
                for key in list(mapping):
                    if _matches(key, prefix):
                        mapping.pop(key, None)

    def clear(self):
        self.invalidate()


class BoundedContentCache:
    def __init__(self, max_entries=256):
        self._max_entries = max_entries
        self._entries = OrderedDict()
        self._lock = Lock()

    def get(self, key, *, db=None):
        with self._lock:
            entry = self._entries.get(key)
            if entry is not None:
                value, owner = entry
                if _same_db(owner, db):
                    self._entries.move_to_end(key)
                    return value
            return None

    def set(self, key, value, *, db=None):
        with self._lock:
            self._store(key, value, db)

    def get_or_load(self, key, loader):
        with self._lock:
            if key not in self._entries:
                value = loader()
                self._store(key, value)
                return value
            self._entries.move_to_end(key)
            return self._entries[key][0]

    def _store(self, key, value, db=None):
        self._entries[key] = (value, ref(db) if db is not None else None)
        self._entries.move_to_end(key)
        if len(self._entries) > self._max_entries:
            self._entries.popitem(last=False)


APP_CACHE = SingleFlightTTLCache()


def invalidate_cache(*prefixes):
    for prefix in prefixes:
        APP_CACHE.invalidate(prefix)
        if has_request_context():
            cache = g.get('_req_cache', {})
            for key in list(cache):
                if _matches(key, prefix):
                    del cache[key]


def _snapshot_rows(db, key, loader):
    rows = request_cached(key, lambda: APP_CACHE.get_or_load(key, loader, db=db))
    return [dict(row) for row in rows]


def load_seminar_terms(db, *, for_authorization=False):
    if for_authorization:
        key = ('terms', 'authorization', db_scope(db))
        return request_cached(key, lambda: db.table('seminar_terms')
                              .select('id,start_date,end_date,is_active,operations_initialized_at')
                              .order('start_date', desc=True).execute().data or [])
    return _snapshot_rows(db, ('terms', db_scope(db)), lambda: (
        db.table('seminar_terms').select('*').order('start_date', desc=True).execute().data or []
    ))


def load_term_weeks(db, term_id):
    key = ('terms', 'weeks', db_scope(db), str(term_id))
    rows = request_cached(key, lambda: db.table('seminar_weeks').select('*')
                          .eq('term_id', term_id).order('week_start').execute().data or [])
    return [dict(row) for row in rows]


def load_cached_members_dir(db):
    return _snapshot_rows(db, ('members_dir', db_scope(db)), lambda: (
        db.table('members').select('id,name,student_id,department,is_active')
        .order('name').execute().data or []
    ))
