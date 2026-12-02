"""Public club archive (/archive) and member-only pre-seminar materials (/pre-seminar)."""

from __future__ import annotations

import hashlib
import json
import re
import unicodedata
import uuid
from collections import defaultdict
from copy import deepcopy
from datetime import date as _date, datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlencode

from flask import abort, current_app, jsonify, make_response, redirect, render_template, request, session, url_for
from member_notifications import check_csrf
from runtime_cache import (
    APP_CACHE, BoundedContentCache, cache_enabled, db_scope, invalidate_cache,
    load_seminar_terms, request_cached,
)

CONTENT_DIR = Path(__file__).resolve().parent / "content"
PUBLIC_ARCHIVE_PATH = CONTENT_DIR / "public_archive.json"
PRE_SEMINAR_PATH = CONTENT_DIR / "member_pre_seminar_materials.json"

_JSON_CACHE: dict[Path, tuple[tuple[int, int], dict[str, Any]]] = {}


def _load_json_snapshot(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {}
    st = path.stat()
    sig = (st.st_mtime_ns, st.st_size)
    cached = _JSON_CACHE.get(path)
    if cached and cached[0] == sig:
        return cached[1]
    data = json.loads(path.read_text(encoding="utf-8"))
    _JSON_CACHE[path] = (sig, data)
    return data



_INLINE = re.compile(r"\[([^]\n]+)\]\(([^)\s]+)\)|https?://[^\s<>]+|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|`([^`\n]+)`|~~([^~\n]+)~~", re.I)


def _parse_md_inline(text):
    runs = []
    cursor = 0
    for match in _INLINE.finditer(text):
        if match.start() > cursor:
            runs.append({"text": text[cursor:match.start()]})
        token = match.group(0)
        label, href, bold, italic, code, struck = match.groups()
        if label is not None:
            runs.append({"text": label, "href": href} if re.match(r"^https?://", href, re.I) else {"text": token})
        elif token.lower().startswith(("http://", "https://")):
            url = token.rstrip(".,;:!?")
            runs.append({"text": url, "href": url})
            if len(url) < len(token):
                runs.append({"text": token[len(url):]})
        else:
            if bold is not None:
                value, style = bold, "strong"
            elif italic is not None:
                value, style = italic, "em"
            elif code is not None:
                value, style = code, "code"
            else:
                value, style = struck, "del"
            runs.append({"text": value, style: True})
        cursor = match.end()
    if cursor < len(text):
        runs.append({"text": text[cursor:]})
    return runs


_SEM_TERM = re.compile(r"(\d{4})\s*(?:년|-|\s)*([12])\s*학기?")
_SEM_CODE = re.compile(r"^(\d{4})-([12])$")
_SEM_SUMMER = re.compile(r"(\d{4})\s*(?:년|-|\s)*(여름|하계)(?:방학|학기)?")
_SEM_WINTER = re.compile(r"(\d{4})\s*(?:년|-|\s)*(겨울|동계)(?:방학|학기)?")
_SEASON_RANK = {"겨울": 0, "1": 1, "여름": 2, "2": 3}


def canonicalize_semester(semester: str, semester_label: str = "", seminar_date: str = "") -> tuple[str, str]:
    """Map "2026-2학기" / "2026년 2학기" / "2026-2" to one id ("2026-2") with a readable label."""
    semester = str(semester or "").strip()
    semester_label = str(semester_label or "").strip()
    for source in (semester, semester_label):
        if not source:
            continue
        match = _SEM_CODE.match(source) or _SEM_TERM.search(source)
        if match:
            year, num = match.group(1), match.group(2)
            return f"{year}-{num}", semester_label or f"{year}-{num}학기"
        match = _SEM_SUMMER.search(source)
        if match:
            return f"{match.group(1)}-여름", semester_label or f"{match.group(1)} 여름방학"
        match = _SEM_WINTER.search(source)
        if match:
            return f"{match.group(1)}-겨울", semester_label or f"{match.group(1)} 겨울방학"
    sem_id = semester or f"{str(seminar_date or '')[:4] or datetime.now().year}-custom"
    return sem_id, semester_label or sem_id or "최신 세미나"


def semester_sort_key(sem_id: str) -> tuple[int, int, str]:
    match = re.match(r"^(\d{4})-(.+)$", str(sem_id or ""))
    if not match:
        return (0, 4, str(sem_id or ""))
    return (int(match.group(1)), _SEASON_RANK.get(match.group(2), 4), str(sem_id))


_HR = re.compile(r"(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,}")
_COLOPHON_START = re.compile(r"^[(（\[]?\s*(?:본문\s*기준|판본\s*기준|텍스트\s*기준|자료\s*기준)\s*[:：]")
_COLOPHON_ANY = re.compile(r"첨부\s*OCR|OCR\s*교정본|배경\s*및\s*연구\s*자료의\s*출처는\s*각\s*항목에\s*표시", re.I)


def _is_colophon(text: str) -> bool:
    plain = re.sub(r"[*_]+", "", text or "").strip()
    plain = re.sub(r"^>\s*", "", plain)
    return bool(_COLOPHON_START.match(plain) or _COLOPHON_ANY.search(plain))


def strip_editorial_colophon(markdown_text: str) -> str:
    """Drop trailing 본문 기준/첨부 OCR colophon blocks (and the rule above them) from a document."""
    lines = (markdown_text or "").splitlines()
    changed = False
    while True:
        end = len(lines)
        while end and not lines[end - 1].strip():
            end -= 1
        start = end
        while start and lines[start - 1].strip():
            start -= 1
        if start == end:
            break
        block = [line.strip() for line in lines[start:end]]
        if all(_HR.fullmatch(line) for line in block) or _is_colophon(" ".join(block)):
            lines = lines[:start]
            changed = True
            continue
        # colophon lines glued to the paragraph above them (no blank line in between)
        tail = end
        while tail > start and (_is_colophon(lines[tail - 1]) or _HR.fullmatch(lines[tail - 1].strip())):
            tail -= 1
        if tail < end:
            lines = lines[:tail]
            changed = True
            continue
        break
    if not changed:
        return markdown_text or ""
    return "\n".join(lines).rstrip() + "\n" if lines else ""


_FENCE = re.compile(r"^(`{3,})\s*([^`\s]*)\s*$")
_FENCE_CLOSE = re.compile(r"^`{3,}$")
_TODO = re.compile(r"^[-*]\s+\[([ xX])\](?:\s+(.*))?$")
_CALLOUT_KINDS = {"NOTE": "note", "INFO": "note", "TIP": "tip", "WARNING": "warning", "IMPORTANT": "warning", "CAUTION": "warning"}
_CALLOUT = re.compile(r"^>\s?\[!(NOTE|INFO|TIP|WARNING|IMPORTANT|CAUTION)\]\s*(.*)$", re.I)


def _is_hard_break(raw: str, line: str) -> bool:
    """A source line ends in a CommonMark hard break: a trailing backslash or two trailing spaces."""
    return bool(line) and (line.endswith("\\") or raw.rstrip("\r\n").endswith("  "))


def _join_soft_lines(lines):
    """[(text, hard)] -> text where a hard break becomes "\n" and a soft wrap becomes " "."""
    out = []
    for index, (text, hard) in enumerate(lines):
        last = index == len(lines) - 1
        if hard and not last:
            out.append(text[:-1].rstrip() if text.endswith("\\") else text)
            out.append("\n")
        else:
            out.append(text)
            if not last:
                out.append(" ")
    return "".join(out)


def _with_breaks(runs):
    """Plain runs may carry "\n" (a hard break); split them into text + {"br": True} runs."""
    result = []
    for run in runs:
        text = run.get("text") or ""
        if "\n" not in text or len(run) > 1:
            result.append(run)
            continue
        for index, part in enumerate(text.split("\n")):
            if index:
                result.append({"br": True})
            if part:
                result.append({"text": part})
    return result


def parse_pre_seminar_markdown(markdown_text: str) -> dict:
    original = markdown_text or ""
    markdown_text = strip_editorial_colophon(original)
    stripped = markdown_text != original
    sections, references, seen = [], [], set()
    current = None
    paragraph = []
    def section():
        nonlocal current
        if current is None:
            current = {"heading": "개요", "level": 2, "items": []}
            sections.append(current)
        return current
    def runs(text):
        result = _with_breaks(_parse_md_inline(text))
        for run in result:
            url = run.get("href")
            if url and url not in seen:
                seen.add(url)
                references.append({"title": run["text"], "url": url})
        return result
    def flush():
        if paragraph:
            section()["items"].append({"type": "p", "runs": runs(_join_soft_lines(paragraph))})
            paragraph.clear()
    lines = markdown_text.splitlines()
    index = 0
    while index < len(lines):
        raw = lines[index]
        line = raw.strip()
        index += 1
        fence = _FENCE.match(line)
        if fence:
            flush()
            body = []
            while index < len(lines):
                closing = lines[index].strip()
                index += 1
                if _FENCE_CLOSE.match(closing) and len(closing) >= len(fence.group(1)):
                    break
                body.append(lines[index - 1].rstrip("\r\n"))
            while body and not body[-1].strip():
                body.pop()
            section()["items"].append({"type": "code", "lang": fence.group(2), "text": "\n".join(body)})
            continue
        if line and _HR.fullmatch(line):
            flush()
            section()["items"].append({"type": "hr"})
            continue
        heading = re.match(r"^(#{1,6})\s+(.+?)\s*#*\s*$", line)
        todo = _TODO.match(line)
        item = re.match(r"^(?:[-*]\s+|\d+\.\s+)(.*)$", line)
        callout = _CALLOUT.match(line)
        quote = re.match(r"^>\s?(.*)$", line)
        if not line:
            flush()
        elif heading:
            flush()
            heading_runs = runs(heading.group(2))
            plain = "".join(run.get("text", "") for run in heading_runs).strip() or heading.group(2)
            current = {"heading": plain, "level": min(len(heading.group(1)), 3), "items": []}
            if any(len(run) > 1 for run in heading_runs):
                current["heading_runs"] = heading_runs
            sections.append(current)
        elif todo:
            flush()
            section()["items"].append({"type": "todo", "checked": todo.group(1) in "xX", "runs": runs(todo.group(2) or "")})
        elif item:
            flush()
            section()["items"].append({"type": "li", "runs": runs(item.group(1))})
        elif callout:
            flush()
            pieces = [(callout.group(2).strip(), _is_hard_break(raw, line))]
            while index < len(lines):
                nxt = lines[index].strip()
                follow = re.match(r"^>\s?(.*)$", nxt)
                if not follow or not follow.group(1).strip() or _CALLOUT.match(nxt):
                    break
                pieces.append((follow.group(1).strip(), _is_hard_break(lines[index], nxt)))
                index += 1
            section()["items"].append({"type": "callout", "kind": _CALLOUT_KINDS[callout.group(1).upper()],
                                       "runs": runs(_join_soft_lines(pieces))})
        elif quote:
            flush()
            section()["items"].append({"type": "quote", "runs": runs(quote.group(1))})
        elif line.startswith("|") and line.endswith("|"):
            flush()
            cells = [cell.strip() for cell in line[1:-1].split("|")]
            if all(re.fullmatch(r":?-{3,}:?", cell) for cell in cells):
                continue
            items = section()["items"]
            if not items or items[-1]["type"] != "table":
                items.append({"type": "table", "rows": []})
            items[-1]["rows"].append(cells)
        else:
            paragraph.append((line, _is_hard_break(raw, line)))
    flush()
    if stripped:
        while sections and not sections[-1]["items"]:
            sections.pop()
    return {"sections": sections, "references": references}


_BR = "\x00BR\x00"


def _runs_to_markdown(runs, keep_breaks=False) -> str:
    out = []
    for run in runs or []:
        if not isinstance(run, dict):
            continue
        if run.get("br"):
            out.append(_BR if keep_breaks else " ")
            continue
        text = str(run.get("text") or "")
        href = run.get("href")
        if href:
            if text == href and not text.endswith((".", ",", ";", ":", "!", "?")):
                out.append(text)
            else:
                out.append(f"[{text}]({href.replace(')', '%29')})")  # the link grammar cannot hold a raw ")"
        elif run.get("strong"):
            out.append(f"**{text}**")
        elif run.get("em"):
            out.append(f"*{text}*")
        elif run.get("code"):
            out.append(f"`{text}`")
        elif run.get("del"):
            out.append(f"~~{text}~~")
        else:
            out.append(text)
    return "".join(out)


def _flat_line(text: str) -> str:
    return re.sub(r"\s*\n\s*", " ", text or "").strip()


def _hard_lines(runs) -> list[str]:
    """Paragraph-like runs -> source lines; a {"br": True} run ends a line with a backslash (CommonMark hard break)."""
    text = _flat_line(_runs_to_markdown(runs, keep_breaks=True).replace(_BR, "\x00"))
    parts = [part.strip() for part in text.split("\x00")]
    lines: list[str] = []
    for part in parts:
        if lines and part and (_FENCE.match(part) or _HR.fullmatch(part) or re.match(r"^(?:#{1,6}\s|[-*]\s|\d+\.\s|>|\|)", part)):
            lines[-1] = lines[-1] + " " + part  # a continuation line must not be mistaken for a block start
        elif part:
            lines.append(part)
    return [line + ("\\" if index < len(lines) - 1 else "") for index, line in enumerate(lines)]


def sections_to_markdown(sections) -> str:
    """Archive/DB parsed sections -> Markdown that parse_pre_seminar_markdown reads back equivalently."""
    lines: list[str] = []

    def gap():
        if lines and lines[-1] != "":
            lines.append("")

    for sec in sections or []:
        if not isinstance(sec, dict):
            continue
        try:
            level = max(1, min(int(sec.get("level") or 2), 3))
        except (TypeError, ValueError):
            level = 2
        heading = _flat_line(_runs_to_markdown(sec.get("heading_runs")) if sec.get("heading_runs") else str(sec.get("heading") or "")) or "개요"
        gap()
        lines.append("#" * level + " " + heading)
        lines.append("")
        prev = ""
        for item in sec.get("items") or []:
            kind = item.get("type")
            if kind == "table":
                gap()
                for index, row in enumerate(item.get("rows") or []):
                    cells = [_flat_line(str(c)) for c in row]
                    lines.append("| " + " | ".join(cells) + " |")
                    if index == 0:
                        lines.append("|" + "|".join("---" for _ in cells) + "|")
                lines.append("")
            elif kind == "hr":
                gap()
                lines.extend(["---", ""])
            elif kind == "code":
                body = str(item.get("text") or "").rstrip("\n")
                longest = max([len(m) for m in re.findall(r"`+", body)] or [0])
                fence = "`" * max(3, longest + 1)
                gap()
                lines.append(fence + re.sub(r"[`\s]", "", str(item.get("lang") or "")))
                lines.extend(body.split("\n") if body else [])
                lines.extend([fence, ""])
            elif kind == "callout":
                text_lines = _hard_lines(item.get("runs"))
                label = {"tip": "TIP", "warning": "WARNING"}.get(item.get("kind"), "NOTE")
                if text_lines:
                    gap()
                    lines.append(f"> [!{label}] " + text_lines[0])
                    lines.extend("> " + extra for extra in text_lines[1:])
                    lines.append("")
            elif kind == "todo":
                if prev != kind:
                    gap()
                lines.append(("- [x] " if item.get("checked") else "- [ ] ") + _flat_line(_runs_to_markdown(item.get("runs"))))
            elif kind in ("li", "quote"):
                if prev != kind:
                    gap()
                text = _flat_line(_runs_to_markdown(item.get("runs")))
                lines.append(("- " if kind == "li" else "> ") + text)
            else:
                gap()
                lines.extend(_hard_lines(item.get("runs")))
                lines.append("")
            prev = kind
        gap()
    while lines and lines[-1] == "":
        lines.pop()
    return "\n".join(lines) + "\n" if lines else ""


_LEAD_HEADINGS = ("개요", "작품 안내", "작품을 읽기 전에", "3분 요약")


def _outline_blocks(items):
    blocks = []
    for item in items or []:
        if item.get("type") == "li":
            if blocks and blocks[-1]["type"] == "ul":
                blocks[-1]["items"].append(item.get("runs") or [])
            else:
                blocks.append({"type": "ul", "items": [item.get("runs") or []]})
        elif item.get("type") == "todo":
            entry = {"checked": bool(item.get("checked")), "runs": item.get("runs") or []}
            if blocks and blocks[-1]["type"] == "todo_list":
                blocks[-1]["items"].append(entry)
            else:
                blocks.append({"type": "todo_list", "items": [entry]})
        else:
            blocks.append(item)
    return blocks


def build_pre_seminar_outline(sections: list[dict]) -> list[dict]:
    """Turn flat H1/H2/H3 sections into major groups + Notion-style collapsible toggles."""
    sections = [s for s in (sections or []) if isinstance(s, dict)]
    if not sections:
        return []

    def level_of(sec):
        try:
            return max(1, min(int(sec.get("level") or 2), 3))
        except (TypeError, ValueError):
            return 2

    top_level = min(level_of(s) for s in sections)
    roots: list[dict] = []
    stack: list[dict] = []
    for index, sec in enumerate(sections, 1):
        heading = str(sec.get("heading") or "").strip() or "개요"
        node = {"id": f"sec-{index}", "heading": heading,
                "heading_runs": sec.get("heading_runs") or [{"text": heading}],
                "level": level_of(sec), "blocks": _outline_blocks(sec.get("items")),
                "children": [], "is_toggle": True, "default_open": False, "variant": ""}
        while stack and stack[-1]["level"] >= node["level"]:
            stack.pop()
        if node["level"] == top_level or not stack:
            roots.append(node)
        else:
            stack[-1]["children"].append(node)
        stack.append(node)

    def mark(children, inside_toggle):
        for child in children:
            child["is_toggle"] = bool(child["blocks"] or child["children"])
            child["default_open"] = False
            child["variant"] = "sub" if inside_toggle else ""
            mark(child["children"], child["is_toggle"])

    short_doc = len(sections) <= 2
    for position, node in enumerate(roots):
        if node["children"]:
            # a "#" major section is a collapsible Notion toggle too; open by default so its "##" toggles stay one click away
            node["is_toggle"] = True
            node["variant"] = "major"
            node["default_open"] = True
            mark(node["children"], False)
        elif node["blocks"]:
            node["is_toggle"] = True
            node["variant"] = "major"
            node["default_open"] = short_doc or (
                position == 0 and node["heading"] in _LEAD_HEADINGS and len(node["blocks"]) <= 2)
        else:
            node["is_toggle"] = False
    return roots


def _slugify_material(title: str, custom_slug: str = "") -> str:
    source = custom_slug or title
    if custom_slug and (".." in custom_slug or "/" in custom_slug or "\\" in custom_slug):
        raise ValueError("Invalid slug")
    source = unicodedata.normalize("NFKC", source).lower()
    slug = re.sub(r"[^\w?-?]+", "-", source, flags=re.UNICODE).strip("-_")[:80].rstrip("-_")
    return slug or uuid.uuid4().hex[:12]


_METADATA_COLS = (
    "id,slug,title,author,semester,semester_label,seminar_date,edition_note,"
    "seminar_week_id,is_published,created_at,updated_at"
)
PARSER_VERSION = 1
_PARSED_BODY_CACHE = BoundedContentCache(max_entries=128)
_META_SUMMARY_CACHE = BoundedContentCache(max_entries=4096)
_BODY_REVISION_CACHE = BoundedContentCache(max_entries=128)


def _parse_material_body(row_id, body):
    def parse():
        parsed = parse_pre_seminar_markdown(body)
        return (parsed, build_pre_seminar_outline(parsed["sections"]),
                len(parsed["references"]), len(parsed["sections"]))

    digest = hashlib.sha256(body.encode("utf-8")).hexdigest()
    return _PARSED_BODY_CACHE.get_or_load((row_id, digest, PARSER_VERSION), parse)


def _pre_seminar_query(db, columns, include_drafts):
    query = db.table("pre_seminar_materials").select(columns)
    return query if include_drafts else query.eq("is_published", True)


def _material_metadata(row, counts):
    sem_id, sem_label = canonicalize_semester(
        row.get("semester") or "", row.get("semester_label") or "", row.get("seminar_date") or "",
    )
    return {
        "id": row["id"], "slug": row["slug"], "title": row["title"],
        "author": row.get("author") or "", "semester": sem_id, "semester_label": sem_label,
        "date": row.get("seminar_date") or "", "edition_note": row.get("edition_note") or "",
        "source": "db", "is_published": bool(row.get("is_published", True)),
        "seminar_week_id": row.get("seminar_week_id") or "",
        "reference_count": counts[0], "section_count": counts[1],
        "created_at": row.get("created_at") or "", "updated_at": row.get("updated_at") or "",
    }


def _load_db_pre_seminar_metadata(get_db, include_drafts=False):
    if get_db is None:
        return []
    try:
        db = get_db()
        scope = db_scope(db)
        drafts = bool(include_drafts)
        key = ("pre_seminar", "meta", scope, drafts)

        def load():
            rows = (_pre_seminar_query(db, _METADATA_COLS, drafts)
                    .order("seminar_date", desc=True).order("created_at", desc=True).execute().data or [])
            revisions = {row["id"]: row.get("updated_at") or "" for row in rows}
            use_cache = cache_enabled()
            counts = {}
            if use_cache:
                for row_id, revision in revisions.items():
                    if revision:
                        summary = _META_SUMMARY_CACHE.get((scope, row_id, revision), db=db)
                        if summary is not None:
                            counts[row_id] = summary
            missing_ids = [row_id for row_id in revisions if row_id not in counts]
            if missing_ids:
                bodies = (_pre_seminar_query(db, "id,updated_at,markdown_body", drafts)
                          .in_("id", missing_ids).execute().data or [])
                for row in bodies:
                    row_id, revision = row["id"], row.get("updated_at") or ""
                    if revision != revisions[row_id]:
                        continue
                    body = row.get("markdown_body") or ""
                    _, _, refs, sections = _parse_material_body(row_id, body)
                    counts[row_id] = (refs, sections)
                    if use_cache and revision:
                        _META_SUMMARY_CACHE.set((scope, row_id, revision), counts[row_id], db=db)
                        _BODY_REVISION_CACHE.set((scope, row_id, revision, drafts), body, db=db)
            return [_material_metadata(row, counts.get(row["id"], (0, 0))) for row in rows]

        return [dict(row) for row in request_cached(key, lambda: APP_CACHE.get_or_load(key, load, db=db))]
    except Exception:
        return []


def _load_db_pre_seminar_detail(get_db, meta_row, include_drafts=False):
    db = get_db()
    row_id, revision, drafts = meta_row["id"], meta_row.get("updated_at") or "", bool(include_drafts)
    version = (db_scope(db), row_id, revision, drafts)
    key = ("pre_seminar", "detail", *version)

    def load():
        body = _BODY_REVISION_CACHE.get(version, db=db) if revision and cache_enabled() else None
        if body is None:
            rows = (_pre_seminar_query(db, "id,updated_at,markdown_body", drafts)
                    .eq("id", row_id).limit(1).execute().data or [])
            if not rows:
                return None
            body = rows[0].get("markdown_body") or ""
            if revision and revision == rows[0].get("updated_at") and cache_enabled():
                _BODY_REVISION_CACHE.set(version, body, db=db)
        parsed, outline, refs, sections = _parse_material_body(row_id, body)
        return {**parsed, "outline": outline, "markdown_body": body,
                "reference_count": refs, "section_count": sections}

    detail = request_cached(key, lambda: APP_CACHE.get_or_load(key, load, ttl=60.0, db=db))
    return {**meta_row, **deepcopy(detail)} if detail is not None else None


def _load_db_pre_seminar_materials(get_db, include_drafts=False):
    try:
        return [detail for row in _load_db_pre_seminar_metadata(get_db, include_drafts)
                if (detail := _load_db_pre_seminar_detail(get_db, row, include_drafts)) is not None]
    except Exception:
        return []


def _norm_book_title(value) -> str:
    text = unicodedata.normalize("NFKC", str(value or "")).lower()
    return re.sub(r"[^\w가-힣]+", "", text)


def _titles_match(a: str, b: str) -> bool:
    if not a or not b:
        return False
    if a == b:
        return True
    return len(a) >= 2 and len(b) >= 2 and (a in b or b in a)


def _parse_day(value):
    try:
        return _date.fromisoformat(str(value or "")[:10])
    except ValueError:
        return None


def _week_dates(week):
    days = {str(s.get("meeting_date") or "")[:10] for s in (week.get("sessions") or []) if s.get("meeting_date")}
    return days, _parse_day(week.get("week_start"))


def _date_matches(material_date, days, start) -> bool:
    day = str(material_date or "")[:10]
    if not day:
        return False
    if day in days:
        return True
    parsed = _parse_day(day)
    return bool(parsed and start and abs((parsed - start).days) <= 6)


def _light_material(m: dict) -> dict:
    return {
        "id": m.get("id") or "", "slug": m.get("slug") or "", "title": m.get("title") or "",
        "author": m.get("author") or "", "date": m.get("date") or "",
        "source": m.get("source") or "archive", "is_published": bool(m.get("is_published", True)),
        "seminar_week_id": m.get("seminar_week_id") or "",
        "reference_count": m.get("reference_count", len(m.get("references") or [])),
        "section_count": m.get("section_count", len(m.get("sections") or [])),
    }


def attach_pre_seminar_materials_to_weeks(db, weeks, *, include_drafts=False):
    """Attach week["pre_seminar"] (lightweight dict or None). Fail-soft; never mutates cached JSON."""
    db_materials = _load_db_pre_seminar_metadata((lambda: db) if db is not None else None, include_drafts)
    try:
        archive = [{**book, "source": "archive"}
                   for book in _load_json_snapshot(PRE_SEMINAR_PATH).get("books", []) or []]
    except Exception:
        archive = []

    by_week = defaultdict(list)
    db_by_date, archive_by_date, by_title = defaultdict(list), defaultdict(list), defaultdict(list)
    for pool, by_date in ((db_materials, db_by_date), (archive, archive_by_date)):
        for position, material in enumerate(pool):
            if material.get("seminar_week_id") and pool is db_materials:
                by_week[str(material["seminar_week_id"])].append(material)
                continue
            title = _norm_book_title(material.get("title"))
            by_title[title].append(material)
            day = str(material.get("date") or "")[:10]
            if day:
                by_date[day].append((position, title, material))

    placeholder = _norm_book_title("도서 미정")
    for week in weeks:
        week["pre_seminar"] = None
        linked = by_week.get(str(week.get("id") or ""))
        if linked:
            best = max(linked, key=lambda m: (bool(m.get("is_published")), str(m.get("created_at") or "")))
            week["pre_seminar"] = _light_material(best)
            continue
        title = _norm_book_title(week.get("book_title"))
        if not title or title == placeholder:
            continue
        days, start = _week_dates(week)
        if start:
            first = max(_date.min.toordinal(), start.toordinal() - 6)
            last = min(_date.max.toordinal(), start.toordinal() + 6)
            days.update(_date.fromordinal(day).isoformat() for day in range(first, last + 1))
        found = None
        for by_date in (db_by_date, archive_by_date):
            candidates = (hit for day in days for hit in by_date.get(day, ()) if _titles_match(hit[1], title))
            first = min(candidates, key=lambda hit: hit[0], default=None)
            if first:
                found = first[2]
                break
        exact = by_title.get(title, ())
        if found is None and len(exact) == 1:
            found = exact[0]
        if found is not None:
            week["pre_seminar"] = _light_material(found)
    return weeks


def find_linked_week_for_material(db, book, week_id=None):
    """Return the seminar week a material belongs to (with term + latest topic event), or None."""
    try:
        if db is None or not book:
            return None
        cols = "id,term_id,book_title,week_start"
        week = None
        wanted = str(book.get("seminar_week_id") or "").strip()
        if wanted:
            week = (db.table("seminar_weeks").select(cols).eq("id", wanted).limit(1).execute().data or [None])[0]
        if week is None and week_id:
            cand = (db.table("seminar_weeks").select(cols).eq("id", str(week_id)).limit(1).execute().data or [None])[0]
            if cand:
                sessions = db.table("seminar_sessions").select("meeting_date").eq("seminar_week_id", cand["id"]).execute().data or []
                hit = attach_pre_seminar_materials_to_weeks(db, [{**cand, "sessions": sessions}])[0].get("pre_seminar")
                if hit and hit.get("slug") == book.get("slug"):
                    week = cand
        if week is None and not wanted:
            weeks = db.table("seminar_weeks").select(cols).execute().data or []
            sessions = db.table("seminar_sessions").select("seminar_week_id,meeting_date").execute().data or []
            sessions_by_week = defaultdict(list)
            for item in sessions:
                sessions_by_week[item.get("seminar_week_id")].append(item)
            for w in weeks:
                w = {**w, "sessions": sessions_by_week[w["id"]]}
                days, start = _week_dates(w)
                title = _norm_book_title(w.get("book_title"))
                if title and _date_matches(book.get("date"), days, start) and _titles_match(_norm_book_title(book.get("title")), title):
                    week = {k: w[k] for k in ("id", "term_id", "book_title", "week_start")}
                    break
        if not week:
            return None
        term = (db.table("seminar_terms").select("id,name").eq("id", week["term_id"]).limit(1).execute().data or [{}])[0]
        events = db.table("topic_events").select("id,share_token,is_active,created_at").eq("seminar_week_id", week["id"]).order("created_at", desc=True).execute().data or []
        return {"term_id": week["term_id"], "term_name": term.get("name") or "", "week_id": week["id"],
                "book_title": week.get("book_title") or "", "topic_event_id": events[0]["id"] if events else None}
    except Exception:
        return None


def build_week_options(db):
    """Seminar weeks for the admin linker: newest term first, week_start ascending. Fail-soft."""
    try:
        terms = load_seminar_terms(db)
        weeks = db.table("seminar_weeks").select("*").execute().data or []
        sessions = db.table("seminar_sessions").select("seminar_week_id,meeting_date").execute().data or []
    except Exception:
        return []
    term_by_id = {str(t["id"]): t for t in terms}
    dates = {}
    for s in sessions:
        if s.get("meeting_date"):
            dates.setdefault(str(s.get("seminar_week_id")), []).append(str(s["meeting_date"])[:10])
    options = []
    for w in weeks:
        term = term_by_id.get(str(w.get("term_id")), {})
        meeting = min(dates.get(str(w["id"]), []) or [str(w.get("week_start") or "")[:10]])
        title = w.get("book_title") or ""
        options.append({
            "id": str(w["id"]), "term_id": w.get("term_id"), "term_name": term.get("name") or "",
            "semester_code": canonicalize_semester(term.get("semester_code") or term.get("name") or "",
                                                   term.get("name") or "", meeting)[0],
            "term_start": str(term.get("start_date") or ""), "week_start": str(w.get("week_start") or ""),
            "book_title": title, "book_author": w.get("book_author") or "", "meeting_date": meeting,
            "label": " · ".join(x for x in (term.get("name") or "", meeting, title or "도서 미정") if x),
        })
    options.sort(key=lambda o: o["week_start"])
    options.sort(key=lambda o: o["term_start"], reverse=True)
    return options


def build_term_options(db, archive_payload=None):
    """Selectable 학기 list for the editors: DB seminar_terms + archive semesters, one entry per canonical id.

    Each entry is {"id": "2026-2", "label": "2026-2학기", "source": "db"|"archive", "term_id": <seminar_terms.id>|None}.
    The DB term name wins as label; newest semester first. Fail-soft.
    """
    options: dict[str, dict[str, Any]] = {}
    try:
        terms = load_seminar_terms(db) if db is not None else []
    except Exception:
        terms = []
    for term in terms:
        name = str(term.get("name") or "").strip()
        sem_id, label = canonicalize_semester(term.get("semester_code") or name, name, str(term.get("start_date") or ""))
        if sem_id and sem_id not in options:
            options[sem_id] = {"id": sem_id, "label": label or sem_id, "source": "db", "term_id": term.get("id")}
    if archive_payload is None:
        try:
            archive_payload = _load_json_snapshot(PRE_SEMINAR_PATH)
        except Exception:
            archive_payload = {}
    for sem in (archive_payload or {}).get("semesters", []) or []:
        sem_id, label = canonicalize_semester(sem.get("id") or "", sem.get("label") or "")
        if sem_id and sem_id not in options:
            options[sem_id] = {"id": sem_id, "label": label or sem_id, "source": "archive", "term_id": None}
    return sorted(options.values(), key=lambda o: semester_sort_key(o["id"]), reverse=True)


def _book_matches_query(book: dict[str, Any], needle: str) -> bool:
    if not needle:
        return True
    haystacks = [
        book.get("title", ""),
        book.get("author", ""),
        book.get("genre", ""),
        book.get("semester", ""),
        book.get("semester_label", ""),
        book.get("date", ""),
        book.get("status_note", ""),
    ]
    for grp in book.get("prompts", []):
        for q in grp.get("questions", []):
            haystacks.append(q.get("question", ""))
            haystacks.append(q.get("reference", ""))
    for sec in book.get("discussion_sections", []):
        for turn in sec.get("turns", []):
            haystacks.append(turn.get("text", ""))
    joined = "\n".join(haystacks).lower()
    return needle.lower() in joined


ANONYMOUS_PUBLIC_CACHE_CONTROL = "public, max-age=0, s-maxage=60, must-revalidate"


def _is_strictly_anonymous_public_request(response) -> bool:
    """True only for a queryless, credential-free, cookie-free, successful GET/HEAD."""
    return (
        request.method in ("GET", "HEAD")
        and response.status_code == 200
        and not request.args
        and not session
        and not request.cookies.get(current_app.config.get("SESSION_COOKIE_NAME", "session"))
        and not request.headers.get("Authorization")
        and not response.headers.get("Set-Cookie")
    )


def mark_anonymous_public_response(response):
    """Tag shareable anonymous HTML `anonymous-v1`; everything else stays private."""
    if _is_strictly_anonymous_public_request(response):
        response.headers["X-App-Public-Cacheable"] = "anonymous-v1"
        response.headers["Cache-Control"] = ANONYMOUS_PUBLIC_CACHE_CONTROL
    else:
        response.headers.pop("X-App-Public-Cacheable", None)
        response.headers["Cache-Control"] = "private, no-store"
    return response


def render_public_landing():
    archive = _load_json_snapshot(PUBLIC_ARCHIVE_PATH)
    books = archive.get("books", [])
    return mark_anonymous_public_response(make_response(render_template(
        "public_landing.html",
        semester_count=len(archive.get("semesters", [])),
        book_count=len(books),
        recent_books=sorted(books, key=lambda b: b.get("date") or "", reverse=True)[:6],
        programs=archive.get("special_programs", []),
    )))


def init_public_archive_routes(app, login_required, get_db=None):
    @app.get("/archive")
    def public_archive():
        archive = _load_json_snapshot(PUBLIC_ARCHIVE_PATH)
        all_books = archive.get("books", [])
        raw_semesters = archive.get("semesters", [])

        selected_semester = (request.args.get("semester") or "").strip()
        query = (request.args.get("q") or "").strip()

        counts_by_sem: dict[str, int] = {}
        for book in all_books:
            sid = book.get("semester", "")
            counts_by_sem[sid] = counts_by_sem.get(sid, 0) + 1

        semesters = [
            {
                **sem,
                "count": counts_by_sem.get(sem.get("id", ""), 0),
            }
            for sem in raw_semesters
        ]

        filtered = [
            book
            for book in all_books
            if (not selected_semester or book.get("semester") == selected_semester)
            and _book_matches_query(book, query)
        ]

        return mark_anonymous_public_response(make_response(render_template(
            "public_archive.html",
            club_name=archive.get("club_name", "경북대학교 중앙 독서동아리 책 먹는 호반우"),
            semesters=semesters,
            selected_semester=selected_semester,
            query=query,
            books=filtered,
            total_books=len(all_books),
            special_programs=archive.get("special_programs", []),
        )))

    @app.get("/archive/<slug>")
    def public_archive_book(slug: str):
        archive = _load_json_snapshot(PUBLIC_ARCHIVE_PATH)
        all_books = archive.get("books", [])

        idx = next((i for i, b in enumerate(all_books) if b.get("slug") == slug), None)
        if idx is None:
            abort(404)

        book = all_books[idx]
        prev_book = all_books[idx - 1] if idx > 0 else None
        next_book = all_books[idx + 1] if idx + 1 < len(all_books) else None

        return mark_anonymous_public_response(make_response(render_template(
            "public_archive_book.html",
            book=book,
            prev_book=prev_book,
            next_book=next_book,
        )))

    def _render_pre_seminar(selected_slug: str | None = None):
        payload = _load_json_snapshot(PRE_SEMINAR_PATH)
        db_books = _load_db_pre_seminar_metadata(get_db)
        db_slugs = {b["slug"] for b in db_books}
        archive_books = [b for b in payload.get("books", []) if b.get("slug") not in db_slugs]
        semesters_by_id: dict[str, dict[str, Any]] = {sem["id"]: dict(sem) for sem in payload.get("semesters", [])}
        for book in db_books:
            known = semesters_by_id.setdefault(book["semester"], {"id": book["semester"], "label": book["semester_label"]})
            book["semester_label"] = known.get("label") or book["semester_label"]
        all_books = db_books + archive_books
        books_by_sem: dict[str, list[dict[str, Any]]] = {}
        for book in all_books:
            sid = book.get("semester", "")
            semesters_by_id.setdefault(sid, {"id": sid, "label": book.get("semester_label") or sid})
            books_by_sem.setdefault(sid, []).append(book)
        semesters = sorted(semesters_by_id.values(), key=lambda sem: semester_sort_key(sem.get("id", "")), reverse=True)
        for sem in semesters:
            sem_books = books_by_sem.get(sem.get("id", ""), [])
            sem_books.sort(key=lambda b: b.get("date") or "", reverse=True)
            sem["count"] = len(sem_books)
        semesters = [sem for sem in semesters if sem["count"]]

        selected_semester = (request.args.get("semester") or "").strip()
        if selected_semester and selected_semester not in semesters_by_id:
            canon = canonicalize_semester(selected_semester)[0]
            if canon in semesters_by_id:
                selected_semester = canon
        grouped: list[dict[str, Any]] = []
        for sem in semesters:
            sid = sem.get("id", "")
            if selected_semester and sid != selected_semester:
                continue
            grouped.append({**sem, "books": books_by_sem[sid]})
        ordered = [b for grp in grouped for b in grp["books"]]

        req_slug = (request.args.get("book") or "").strip()
        if selected_slug is not None:
            active_book = next((b for b in all_books if b.get("slug") == selected_slug), None)
            if active_book is None:
                abort(404)
        else:
            if req_slug:
                active_book = next((b for b in all_books if b.get("slug") == req_slug), None)
                if active_book is None:
                    abort(404)
            else:
                active_book = ((ordered if selected_semester else all_books) or all_books or [None])[0]

        detail = None
        if active_book and active_book.get("source") == "db":
            try:
                detail = _load_db_pre_seminar_detail(get_db, active_book)
            except Exception:
                pass  # Keep archived material available if the DB detail lookup fails.
            slug = active_book["slug"]
            active_book = detail or next((book for book in payload.get("books", [])
                                         if book.get("slug") == slug), None)
            if active_book is None:
                if selected_slug is not None or req_slug:
                    abort(404)
                active_book = next((book for book in ordered if book.get("source") != "db"),
                                   archive_books[0] if archive_books else None)
        outline = detail["outline"] if detail else build_pre_seminar_outline((active_book or {}).get("sections") or [])

        prev_book = next_book = None
        if active_book is not None:
            idx = next((i for i, b in enumerate(ordered) if b.get("slug") == active_book.get("slug")), None)
            if idx is not None:
                prev_book = ordered[idx - 1] if idx > 0 else None
                next_book = ordered[idx + 1] if idx + 1 < len(ordered) else None

        is_logged_in = bool(session.get("user_role"))
        is_staff = session.get("user_role") in ("admin", "officer")
        linked_week = None
        if is_logged_in and selected_slug is not None and active_book is not None and get_db is not None:
            try:
                db = get_db()
                week_id = (request.args.get("week_id") or "").strip() or None
                # Arbitrary query parameters cannot grow the shared cache.
                key = ("pre_seminar", "linked", db_scope(db), active_book["slug"],
                       active_book.get("updated_at"), active_book.get("date"), active_book.get("title"))
                if week_id:
                    linked_week = find_linked_week_for_material(db, active_book, week_id)
                else:
                    linked_week = APP_CACHE.get_or_load(
                        key, lambda: find_linked_week_for_material(db, active_book), db=db,
                    )
            except Exception:
                linked_week = None

        login_query = {k: request.args.get(k, "").strip() for k in ("semester", "book")}
        login_query = {k: v for k, v in login_query.items() if v}
        login_next = request.path
        if login_query:
            login_next = f"{request.path}?{urlencode(login_query)}"
        login_url = f"{url_for('login')}?next={quote(login_next, safe='')}"

        resp = make_response(
            render_template(
                "member_pre_seminar.html",
                is_logged_in=is_logged_in,
                login_url=login_url,
                linked_week=linked_week,
                description=payload.get("description", ""),
                semesters=semesters,
                selected_semester=selected_semester,
                grouped_books=grouped,
                all_books=all_books,
                active_book=active_book,
                outline=outline,
                prev_book=prev_book,
                next_book=next_book,
                has_archive_book=bool(active_book and any(b.get("slug") == active_book.get("slug") for b in _load_json_snapshot(PUBLIC_ARCHIVE_PATH).get("books", []))),
                is_staff=is_staff,
            )
        )
        if is_logged_in or is_staff:
            resp.headers.pop("X-App-Public-Cacheable", None)
            resp.headers["Cache-Control"] = "private, no-store"
            return resp
        return mark_anonymous_public_response(resp)

    @app.get("/pre-seminar")
    def member_pre_seminar():
        return _render_pre_seminar(None)

    @app.get("/pre-seminar/<slug>")
    def member_pre_seminar_book(slug: str):
        return _render_pre_seminar(slug)

    def require_db():
        if get_db is None:
            abort(503)
        return get_db()

    def _archive_book(slug: str):
        return next((b for b in _load_json_snapshot(PRE_SEMINAR_PATH).get("books", []) if b.get("slug") == slug), None)

    @app.get("/api/admin/pre-seminar/source/<slug>")
    @login_required(role="admin", redirect_to_login=True)
    def admin_pre_seminar_source(slug: str):
        material = None
        if get_db is not None:
            try:
                rows = get_db().table("pre_seminar_materials").select("*").eq("slug", slug).limit(1).execute().data or []
            except Exception:
                rows = []
            if rows:
                row = rows[0]
                sem_id, sem_label = canonicalize_semester(row.get("semester") or "", row.get("semester_label") or "", row.get("seminar_date") or "")
                material = {"id": str(row["id"]), "slug": row["slug"], "source": "db", "title": row.get("title") or "",
                            "author": row.get("author") or "", "semester": sem_id, "semester_label": sem_label,
                            "seminar_date": row.get("seminar_date") or "", "edition_note": row.get("edition_note") or "",
                            "seminar_week_id": row.get("seminar_week_id") or "",
                            "is_published": bool(row.get("is_published", True)),
                            "markdown_body": row.get("markdown_body") or "",
                            "updated_at": row.get("updated_at") or ""}
        if material is None:
            book = _archive_book(slug)
            if book is None:
                abort(404)
            material = {"id": "", "slug": book["slug"], "source": "archive", "title": book.get("title") or "",
                        "author": book.get("author") or "", "semester": book.get("semester") or "",
                        "semester_label": book.get("semester_label") or "", "seminar_date": book.get("date") or "",
                        "edition_note": book.get("edition_note") or "", "seminar_week_id": "",
                        "is_published": True, "markdown_body": sections_to_markdown(book.get("sections") or []),
                        "updated_at": ""}
        db = get_db() if get_db is not None else None
        suggested = ""
        if db is not None and not material.get("seminar_week_id"):
            hit = find_linked_week_for_material(db, {"slug": material["slug"], "title": material["title"],
                                                     "date": material["seminar_date"], "seminar_week_id": ""})
            suggested = (hit or {}).get("week_id") or ""
        material["suggested_week_id"] = suggested
        resp = jsonify(ok=True, material=material, suggested_week_id=suggested,
                       week_options=build_week_options(db) if db is not None else [],
                       term_options=build_term_options(db) if db is not None else build_term_options(None))
        resp.headers["Cache-Control"] = "private, no-store"
        return resp

    @app.get("/admin/pre-seminar")
    @login_required(role="admin")
    def admin_pre_seminar():
        books = _load_db_pre_seminar_metadata(get_db, include_drafts=True)
        week_options = build_week_options(get_db()) if get_db is not None else []
        week_options_by_id = {o["id"]: o for o in week_options}
        edit_arg = (request.args.get("edit") or "").strip()
        week_id = (request.args.get("week_id") or "").strip()
        edit = next((b for b in books if str(b["id"]) == edit_arg), None)
        if edit_arg and edit is None:
            abort(404)
        prefill = None
        promote = (request.args.get("promote") or "").strip()
        if promote and not edit_arg:
            edit = next((b for b in books if b.get("slug") == promote), None)
            if edit is None:
                book = _archive_book(promote)
                if book is None:
                    abort(404)
                prefill = {"slug": book["slug"], "title": book.get("title") or "", "author": book.get("author") or "",
                           "semester_label": book.get("semester_label") or "", "semester": book.get("semester") or "",
                           "date": book.get("date") or "", "edition_note": book.get("edition_note") or "",
                           "markdown_body": sections_to_markdown(book.get("sections") or [])}
        if week_id and not edit_arg and not promote and week_id in week_options_by_id:
            if request.args.get("new") != "1":
                edit = next((b for b in books if str(b.get("seminar_week_id") or "") == week_id), None)
            if edit is None:
                opt = week_options_by_id[week_id]
                prefill = {"seminar_week_id": week_id, "title": opt["book_title"], "author": opt["book_author"],
                           "semester_label": opt["term_name"], "semester": opt["semester_code"], "date": opt["meeting_date"]}
        if edit is not None:
            edit = _load_db_pre_seminar_detail(get_db, edit, include_drafts=True)
            if edit is None:
                abort(404)
        return_term = (request.args.get("return_term") or "").strip()
        back_week = week_id or (str(edit.get("seminar_week_id") or "") if edit else "")
        db_slugs = {b.get("slug") for b in books}
        archive_books = [{"slug": b.get("slug"), "title": b.get("title") or "", "semester_label": b.get("semester_label") or ""}
                         for b in _load_json_snapshot(PRE_SEMINAR_PATH).get("books", []) if b.get("slug") not in db_slugs]
        term_options = build_term_options(get_db() if get_db is not None else None)
        return render_template("admin_pre_seminar.html", books=books, edit=edit, week_options=week_options, term_options=term_options,
                               week_options_by_id=week_options_by_id, prefill=prefill, return_term=return_term,
                               back_week=back_week, archive_books=archive_books, promote_slug=promote if prefill else "")

    @app.post("/admin/pre-seminar/save")
    @login_required(role="admin")
    def admin_pre_seminar_save():
        check_csrf()
        data = request.get_json(silent=True) if request.is_json else request.form
        data = data or {}
        title = str(data.get("title") or "").strip()
        body = strip_editorial_colophon(str(data.get("markdown_body") or "")).strip()
        if not title or not body or len(body) > 300000 or len(title) > 300000:
            return (jsonify(ok=False, error="제목과 본문을 확인해 주세요."), 400)
        db = require_db()
        material_id = str(data.get("material_id") or "").strip()
        table = "pre_seminar_materials"
        seminar_week_id = str(data.get("seminar_week_id") or "").strip() or None
        if seminar_week_id:
            try:
                week_rows = db.table("seminar_weeks").select("id").eq("id", seminar_week_id).limit(1).execute().data or []
            except Exception:
                week_rows = []
            if not week_rows:
                return (jsonify(ok=False, error="연결할 세미나 주차를 찾을 수 없습니다."), 400)
        row = {key: str(data.get(key) or "").strip() for key in ("author", "semester", "semester_label", "seminar_date", "edition_note")}
        row["semester"], row["semester_label"] = canonicalize_semester(row["semester"], row["semester_label"], row["seminar_date"])
        row.update(title=title, markdown_body=body, is_published=data.get("is_published") in (True, "true", "on", "1"), updated_at=datetime.now(timezone.utc).isoformat())
        if seminar_week_id:
            row["seminar_week_id"] = seminar_week_id
        custom_slug = str(data.get("slug") or "").strip()
        if custom_slug and not material_id:
            try:
                custom_slug = _slugify_material("", custom_slug)
            except ValueError:
                return (jsonify(ok=False, error="잘못된 주소입니다."), 400)
        else:
            custom_slug = ""
        if not material_id and custom_slug:
            existing = db.table(table).select("id,slug").eq("slug", custom_slug).limit(1).execute().data or []
            if existing:
                material_id = str(existing[0]["id"])
        saved_slug = custom_slug
        if material_id:
            if "seminar_week_id" in data:
                row["seminar_week_id"] = seminar_week_id
            found = db.table(table).select("id,slug").eq("id", material_id).limit(1).execute().data or []
            if not found:
                abort(404)
            saved_slug = found[0].get("slug") or saved_slug
            db.table(table).update(row).eq("id", material_id).execute()
            saved_id = material_id
        else:
            base = custom_slug or _slugify_material(title)
            slug = base
            n = 2
            while db.table(table).select("id").eq("slug", slug).limit(1).execute().data:
                suffix = f"-{n}"
                slug = base[:80-len(suffix)].rstrip("-") + suffix
                n += 1
            saved_id = str(uuid.uuid4())
            saved_slug = slug
            row.update(id=saved_id, slug=slug, created_by=session.get("user_id"))
            db.table(table).insert(row).execute()
        invalidate_cache("pre_seminar", "search")
        if request.is_json:
            parsed, outline, _, _ = _parse_material_body(saved_id, body)
            if material_id:
                kept = db.table(table).select("seminar_week_id").eq("id", saved_id).limit(1).execute().data or [{}]
                final_week_id = str(kept[0].get("seminar_week_id") or "")
            else:
                final_week_id = seminar_week_id or ""
            linked = find_linked_week_for_material(db, {"seminar_week_id": final_week_id, "slug": saved_slug, "title": row["title"],
                                                        "date": row["seminar_date"]})
            return jsonify(ok=True, id=saved_id, slug=saved_slug, updated_at=row["updated_at"],
                           seminar_week_id=final_week_id,
                           linked_week=({"term_id": linked["term_id"], "week_id": linked["week_id"],
                                         "topic_event_id": linked["topic_event_id"]} if linked else None),
                           is_published=row["is_published"], title=row["title"], author=row["author"],
                           semester=row["semester"], semester_label=row["semester_label"],
                           seminar_date=row["seminar_date"], edition_note=row["edition_note"],
                           outline=outline, references=parsed["references"])
        extra = {}
        return_term = str(data.get("return_term") or "").strip()
        if return_term:
            extra["return_term"] = return_term
        if seminar_week_id:
            extra["week_id"] = seminar_week_id
        return redirect(url_for("admin_pre_seminar", saved=1, **extra), code=303)

    @app.post("/api/admin/pre-seminar/preview")
    @login_required(role="admin")
    def admin_pre_seminar_preview():
        check_csrf()
        data = request.get_json(silent=True) or request.form
        body = str(data.get("markdown_body") or "")
        if len(body) > 300000:
            abort(400)
        return jsonify(ok=True, **parse_pre_seminar_markdown(body))

    @app.post("/api/admin/pre-seminar/<material_id>/toggle")
    @login_required(role="admin")
    def admin_pre_seminar_toggle(material_id):
        check_csrf()
        db = require_db()
        rows = db.table("pre_seminar_materials").select("is_published").eq("id", material_id).limit(1).execute().data or []
        if not rows:
            abort(404)
        published = not rows[0].get("is_published", True)
        db.table("pre_seminar_materials").update({"is_published": published, "updated_at": datetime.now(timezone.utc).isoformat()}).eq("id", material_id).execute()
        invalidate_cache("pre_seminar", "search")
        return jsonify(ok=True, is_published=published)

    @app.post("/api/admin/pre-seminar/<material_id>/delete")
    @login_required(role="admin")
    def admin_pre_seminar_delete(material_id):
        check_csrf()
        db = require_db()
        rows = db.table("pre_seminar_materials").select("id").eq("id", material_id).limit(1).execute().data or []
        if not rows:
            abort(404)
        db.table("pre_seminar_materials").delete().eq("id", material_id).execute()
        invalidate_cache("pre_seminar", "search")
        return jsonify(ok=True)
