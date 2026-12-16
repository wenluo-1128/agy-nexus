"""Live transcript parser, thought-translator cache reader, artifact scanner, and subagent tree loader."""

from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import threading
from collections import OrderedDict, deque
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


_USER_REQUEST_RE = re.compile(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", re.DOTALL)
_ADDITIONAL_META_RE = re.compile(r"<ADDITIONAL_METADATA>.*?</ADDITIONAL_METADATA>", re.DOTALL)
_SAFE_SQL_IDENT_RE = re.compile(r"^[a-zA-Z0-9_]+$")
_SAFE_CONV_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{2,127}$")
_RESERVED_WIN_DEVICE_RE = re.compile(r"^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$", re.IGNORECASE)
_MAX_TOOL_STR_LEN = 6000
_TOOL_TRUNCATE_SUFFIX = "\n...[已截断]"
_DEFAULT_TRANSCRIPT_LRU_CAP = 24
_MEM_CACHE_CAP = 4096

ARTIFACT_EXTENSIONS: dict[str, str] = {
    ".md": "markdown",
    ".png": "image",
    ".jpg": "image",
    ".jpeg": "image",
    ".webp": "image",
    ".svg": "image",
    ".html": "html",
    ".pdf": "pdf",
}

EXCLUDED_ARTIFACT_DIRS = {".system_generated", "scratch"}


def strip_user_request_tags(text: str) -> str:
    """Strip <USER_REQUEST> wrapper and <ADDITIONAL_METADATA> blocks cleanly."""
    if not text or not isinstance(text, str):
        return ""
    cleaned = _ADDITIONAL_META_RE.sub("", text)
    match = _USER_REQUEST_RE.search(cleaned)
    if match:
        cleaned = match.group(1)
    return cleaned.strip()


def _to_iso_utc(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat().replace("+00:00", "Z")


def _sqlite_ro_uri(db_path: Path) -> str:
    posix = db_path.resolve().as_posix()
    return f"file:{posix}?mode=ro"


def _db_wal_stat(db_path: Path | None) -> tuple[int, int, int, int]:
    """Return (db_mtime_ns, db_size, wal_mtime_ns, wal_size) or all-zero if missing."""
    if db_path is None:
        return (0, 0, 0, 0)
    try:
        st = db_path.stat()
        db_m, db_s = int(st.st_mtime_ns), int(st.st_size)
    except OSError:
        return (0, 0, 0, 0)
    wal_path = Path(f"{db_path}-wal")
    try:
        wst = wal_path.stat()
        wal_m, wal_s = int(wst.st_mtime_ns), int(wst.st_size)
    except OSError:
        wal_m, wal_s = 0, 0
    return (db_m, db_s, wal_m, wal_s)


def _truncate_tool_value(val: Any, max_len: int = _MAX_TOOL_STR_LEN) -> Any:
    """Recursively truncate oversized strings inside toolCalls fields safely."""
    if isinstance(val, str):
        if len(val) > max_len:
            return val[:max_len] + _TOOL_TRUNCATE_SUFFIX
        return val
    if isinstance(val, list):
        return [_truncate_tool_value(item, max_len=max_len) for item in val]
    if isinstance(val, dict):
        return {k: _truncate_tool_value(v, max_len=max_len) for k, v in val.items()}
    return val


def _normalize_tool_calls(raw_tool_calls: Any) -> list[Any]:
    """Normalize toolCalls list and cap oversized output/result/args strings at 6000 chars."""
    if not isinstance(raw_tool_calls, list):
        return []
    out: list[Any] = []
    for item in raw_tool_calls:
        if not isinstance(item, dict):
            out.append(item)
            continue
        cloned = dict(item)
        for key in ("output", "result", "args"):
            if key in cloned:
                cloned[key] = _truncate_tool_value(cloned[key])
        out.append(cloned)
    return out


@dataclass
class _TranscriptCacheEntry:
    path_str: str
    size: int
    mtime_ns: int
    ino: int
    byte_offset: int
    steps: list[dict[str, Any]]
    total_tokens: dict[str, int]
    last_step_index: int


@dataclass
class _SummariesSnapshot:
    children_map: dict[str, list[str]]
    summaries_by_id: dict[str, dict[str, Any]]
    child_counts: dict[str, int]


def _normalize_db_run_state(status: str, not_fully_idle: Any) -> str:
    upper = (status or "").strip().upper()
    if upper in ("RUN_STATE_RUNNING", "RUNNING", "ACTIVE", "IN_PROGRESS"):
        return "RUN_STATE_RUNNING"
    if upper in ("RUN_STATE_CANCELLING", "CANCELLING"):
        return "RUN_STATE_CANCELLING"
    if upper in ("RUN_STATE_IDLE", "IDLE", "DONE", "COMPLETED"):
        return "RUN_STATE_RUNNING" if bool(not_fully_idle) else "RUN_STATE_IDLE"
    return "RUN_STATE_RUNNING" if bool(not_fully_idle) else "RUN_STATE_IDLE"


class ThoughtTranslationCache:
    """Read-only SQLite lookup into thought-translator plugin cache.db with mtime/WAL + memory cache."""

    def __init__(self, db_path: Path | None) -> None:
        self.db_path = Path(db_path) if db_path is not None else None
        self._lock = threading.Lock()
        self._cached_stat: tuple[int, int, int, int] | None = None
        self._schema_loaded = False
        self._has_translations_fast = False
        self._translations_has_created_at = False
        self._fallback_tables: list[tuple[str, str, str | None, str | None]] = []
        self._mem_hits: dict[str, str] = {}
        self._mem_misses: set[str] = set()

    @staticmethod
    def _candidate_hashes(thinking: str) -> list[str]:
        hashes = [hashlib.sha256(thinking.encode("utf-8")).hexdigest()]
        stripped = thinking.strip()
        if stripped and stripped != thinking:
            hashes.append(hashlib.sha256(stripped.encode("utf-8")).hexdigest())
        return hashes

    def _reset_cache_if_stale_locked(self, stat_sig: tuple[int, int, int, int]) -> None:
        if stat_sig != self._cached_stat:
            self._cached_stat = stat_sig
            self._schema_loaded = False
            self._has_translations_fast = False
            self._translations_has_created_at = False
            self._fallback_tables = []
            self._mem_hits.clear()
            self._mem_misses.clear()

    def _load_schema_locked(self, con: sqlite3.Connection) -> None:
        if self._schema_loaded:
            return
        tables = {
            str(r[0])
            for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        if "translations" in tables:
            cols = {
                str(r[1])
                for r in con.execute('PRAGMA table_info("translations")').fetchall()
            }
            if "source_hash" in cols and "translated_text" in cols:
                self._has_translations_fast = True
                self._translations_has_created_at = "created_at" in cols
                self._schema_loaded = True
                return

        fallback: list[tuple[str, str, str | None, str | None]] = []
        for table in sorted(tables):
            if not _SAFE_SQL_IDENT_RE.fullmatch(table):
                continue
            cols = [
                str(r[1])
                for r in con.execute(f'PRAGMA table_info("{table}")').fetchall()
                if _SAFE_SQL_IDENT_RE.fullmatch(str(r[1]))
            ]
            col_set = set(cols)
            target_col = next(
                (c for c in ("translated_text", "translation", "zh", "text_zh") if c in col_set),
                None,
            )
            if not target_col or not _SAFE_SQL_IDENT_RE.fullmatch(target_col):
                continue
            hash_col = next(
                (c for c in ("source_hash", "thinking_hash", "hash", "cache_key") if c in col_set),
                None,
            )
            if hash_col and not _SAFE_SQL_IDENT_RE.fullmatch(hash_col):
                hash_col = None
            text_col = next(
                (c for c in ("source_text", "source", "thinking", "original") if c in col_set),
                None,
            )
            if text_col and not _SAFE_SQL_IDENT_RE.fullmatch(text_col):
                text_col = None
            if hash_col or text_col:
                fallback.append((table, target_col, hash_col, text_col))
        self._fallback_tables = fallback
        self._schema_loaded = True

    def _remember_hit_locked(self, key: str, value: str) -> None:
        if len(self._mem_hits) >= _MEM_CACHE_CAP:
            self._mem_hits.clear()
        self._mem_hits[key] = value

    def _remember_miss_locked(self, key: str) -> None:
        if len(self._mem_misses) >= _MEM_CACHE_CAP:
            self._mem_misses.clear()
        self._mem_misses.add(key)

    def lookup(self, thinking: str) -> str | None:
        if not thinking:
            return None
        return self.lookup_many([thinking]).get(thinking)

    def lookup_many(self, thinkings: list[str]) -> dict[str, str]:
        """Batch lookup translations using mtime/WAL-invalidated memory + single SQLite IN query."""
        unique = [t for t in dict.fromkeys(thinkings) if t]
        if not unique or not self.db_path:
            return {}

        stat_sig = _db_wal_stat(self.db_path)
        if stat_sig == (0, 0, 0, 0):
            return {}

        with self._lock:
            self._reset_cache_if_stale_locked(stat_sig)
            results: dict[str, str] = {}
            unresolved: list[tuple[str, list[str]]] = []

            for text in unique:
                hashes = self._candidate_hashes(text)
                hit: str | None = None
                all_missed = True
                for h in hashes:
                    if h in self._mem_hits:
                        hit = self._mem_hits[h]
                        break
                    if h not in self._mem_misses:
                        all_missed = False
                if hit is not None:
                    results[text] = hit
                elif not all_missed or not self._schema_loaded:
                    unresolved.append((text, hashes))

            if not unresolved:
                return results

            try:
                con = sqlite3.connect(_sqlite_ro_uri(self.db_path), uri=True, timeout=1.0)
            except sqlite3.Error:
                return results

            try:
                con.row_factory = sqlite3.Row
                self._load_schema_locked(con)

                if self._has_translations_fast:
                    all_hashes = list(dict.fromkeys(h for _t, hs in unresolved for h in hs))
                    order = "ORDER BY created_at DESC" if self._translations_has_created_at else ""
                    found_by_hash: dict[str, str] = {}
                    for i in range(0, len(all_hashes), 500):
                        chunk = all_hashes[i : i + 500]
                        placeholders = ",".join("?" for _ in chunk)
                        rows = con.execute(
                            f'SELECT source_hash, translated_text FROM "translations" '
                            f"WHERE source_hash IN ({placeholders}) {order}",
                            tuple(chunk),
                        ).fetchall()
                        for row in rows:
                            sh = str(row[0] or "")
                            tt = str(row[1] or "")
                            if sh and tt and sh not in found_by_hash:
                                found_by_hash[sh] = tt

                    for h in all_hashes:
                        if h in found_by_hash:
                            self._remember_hit_locked(h, found_by_hash[h])
                        else:
                            self._remember_miss_locked(h)

                    for text, hashes in unresolved:
                        for h in hashes:
                            if h in found_by_hash:
                                results[text] = found_by_hash[h]
                                break
                    return results

                # Generic schema discovery fallback
                for text, hashes in unresolved:
                    matched = self._query_fallback_locked(con, text, hashes)
                    if matched:
                        results[text] = matched
                        self._remember_hit_locked(hashes[0], matched)
                    else:
                        for h in hashes:
                            self._remember_miss_locked(h)
                return results
            except sqlite3.Error:
                return results
            finally:
                try:
                    con.close()
                except sqlite3.Error:
                    pass

    def _query_fallback_locked(
        self,
        con: sqlite3.Connection,
        thinking: str,
        hashes: list[str],
    ) -> str | None:
        for table, target_col, hash_col, text_col in self._fallback_tables:
            if hash_col:
                for h in hashes:
                    row = con.execute(
                        f'SELECT "{target_col}" FROM "{table}" WHERE "{hash_col}" = ? LIMIT 1',
                        (h,),
                    ).fetchone()
                    if row is not None and row[0]:
                        return str(row[0])
            if text_col:
                row = con.execute(
                    f'SELECT "{target_col}" FROM "{table}" WHERE "{text_col}" = ? LIMIT 1',
                    (thinking,),
                ).fetchone()
                if row is not None and row[0]:
                    return str(row[0])
        return None


class TranscriptReader:
    """Reads Antigravity conversation transcripts, artifacts, and subagent hierarchy."""

    def __init__(
        self,
        brain_dir: Path,
        *,
        summaries_db_path: Path | None = None,
        thought_cache: ThoughtTranslationCache | None = None,
        max_cache_entries: int = _DEFAULT_TRANSCRIPT_LRU_CAP,
    ) -> None:
        self.brain_dir = Path(brain_dir)
        self.summaries_db_path = Path(summaries_db_path) if summaries_db_path is not None else None
        self.thought_cache = thought_cache or ThoughtTranslationCache(None)
        self._max_cache_entries = max(1, int(max_cache_entries))
        self._transcript_cache: OrderedDict[str, _TranscriptCacheEntry] = OrderedDict()
        self._transcript_lock = threading.Lock()
        self._summaries_lock = threading.Lock()
        self._summaries_cache_sig: tuple[int, int, int, int] | None = None
        self._summaries_snapshot: _SummariesSnapshot | None = None

    def _safe_conv_dir(self, conversation_id: str) -> Path | None:
        cid = str(conversation_id or "")
        if not cid or not _SAFE_CONV_ID_RE.fullmatch(cid):
            return None
        if _RESERVED_WIN_DEVICE_RE.fullmatch(cid):
            return None
        brain_real = os.path.realpath(str(self.brain_dir))
        candidate = Path(os.path.realpath(str(Path(brain_real) / cid)))
        try:
            common = os.path.commonpath([os.path.normcase(brain_real), os.path.normcase(str(candidate))])
        except ValueError:
            return None
        if common != os.path.normcase(brain_real) or os.path.normcase(str(candidate)) == os.path.normcase(brain_real):
            return None
        return candidate

    def _resolve_transcript_file(self, conversation_id: str) -> Path | None:
        conv_dir = self._safe_conv_dir(conversation_id)
        if conv_dir is None:
            return None
        logs_dir = conv_dir / ".system_generated" / "logs"
        full = logs_dir / "transcript_full.jsonl"
        if full.exists():
            return full
        compact = logs_dir / "transcript.jsonl"
        if compact.exists():
            return compact
        return None

    def get_transcript_stat(self, conversation_id: str) -> tuple[int, int]:
        """Return (mtime_ns, size) for lightweight tail polling, or (0, 0) if absent."""
        path = self._resolve_transcript_file(conversation_id)
        if path is None:
            return 0, 0
        try:
            st = path.stat()
            return int(st.st_mtime_ns), int(st.st_size)
        except OSError:
            return 0, 0

    @staticmethod
    def _normalize_step(obj: dict[str, Any], pos: int, zh_map: dict[str, str]) -> tuple[dict[str, Any], int, int, int]:
        idx = obj.get("step_index")
        step_index = idx if isinstance(idx, int) and not isinstance(idx, bool) else pos

        in_tok = int(obj.get("input_tokens") or 0)
        out_tok = int(obj.get("output_tokens") or 0)
        cache_tok = int(obj.get("cache_read_tokens") or 0)

        step_type = str(obj.get("type") or "GENERIC")
        source = str(obj.get("source") or "")
        raw_content = obj.get("content")
        content = str(raw_content) if raw_content is not None else ""
        if step_type == "USER_INPUT" or source == "USER":
            content = strip_user_request_tags(content)

        thinking = str(obj.get("thinking") or "")
        thinking_zh = zh_map.get(thinking) if thinking else None

        tool_calls = _normalize_tool_calls(obj.get("tool_calls"))
        media = obj.get("media")
        if not isinstance(media, list):
            media = []

        exit_code = obj.get("exit_code")
        if isinstance(exit_code, bool):
            exit_code = None

        step = {
            "stepIndex": step_index,
            "type": step_type,
            "source": source,
            "status": str(obj.get("status") or ""),
            "createdAt": str(obj.get("created_at") or ""),
            "model": str(obj.get("model") or ""),
            "content": content,
            "thinking": thinking,
            "thinkingZh": thinking_zh,
            "toolCalls": tool_calls,
            "exitCode": exit_code,
            "media": media,
            "tokens": {
                "input": in_tok,
                "output": out_tok,
                "cacheRead": cache_tok,
            },
        }
        return step, in_tok, out_tok, cache_tok

    def read_transcript(
        self,
        conversation_id: str,
        *,
        since_step_index: int | None = None,
        limit: int | None = None,
        before_step_index: int | None = None,
    ) -> dict[str, Any]:
        """Parse transcript JSONL incrementally with LRU caching and optional pagination."""
        path = self._resolve_transcript_file(conversation_id)
        empty_tokens = {"input": 0, "output": 0, "cacheRead": 0}
        if path is None:
            with self._transcript_lock:
                self._transcript_cache.pop(conversation_id, None)
            return {
                "steps": [],
                "tokens": empty_tokens,
                "lastStepIndex": -1,
                "totalSteps": 0,
                "hasMore": False,
                "oldestStepIndex": None,
            }

        try:
            st = path.stat()
            size = int(st.st_size)
            mtime_ns = int(st.st_mtime_ns)
            ino = int(getattr(st, "st_ino", 0) or 0)
        except OSError:
            return {
                "steps": [],
                "tokens": empty_tokens,
                "lastStepIndex": -1,
                "totalSteps": 0,
                "hasMore": False,
                "oldestStepIndex": None,
            }

        path_str = str(path)
        with self._transcript_lock:
            cached = self._transcript_cache.get(conversation_id)
            can_reuse_exact = (
                cached is not None
                and cached.path_str == path_str
                and size == cached.size
                and mtime_ns == cached.mtime_ns
                and (ino == cached.ino or ino == 0 or cached.ino == 0)
            )
            if can_reuse_exact and cached is not None:
                self._transcript_cache.move_to_end(conversation_id)
                all_steps = [dict(s) for s in cached.steps]
                total_tokens = dict(cached.total_tokens)
                last_step_index = cached.last_step_index
            else:
                can_append = (
                    cached is not None
                    and cached.path_str == path_str
                    and size > cached.size
                    and mtime_ns >= cached.mtime_ns
                    and (ino == cached.ino or ino == 0 or cached.ino == 0)
                )
                if can_append and cached is not None:
                    start_offset = cached.byte_offset
                    base_steps = list(cached.steps)
                    base_tokens = dict(cached.total_tokens)
                    last_step_index = cached.last_step_index
                else:
                    start_offset = 0
                    base_steps = []
                    base_tokens = {"input": 0, "output": 0, "cacheRead": 0}
                    last_step_index = -1

                raw_entries: list[dict[str, Any]] = []
                new_offset = start_offset
                try:
                    with path.open("rb") as fh:
                        fh.seek(start_offset)
                        while True:
                            raw_line = fh.readline()
                            if not raw_line:
                                break
                            has_newline = raw_line.endswith(b"\n")
                            text_line = raw_line.decode("utf-8", errors="replace").strip()
                            if not text_line:
                                if has_newline:
                                    new_offset = fh.tell()
                                    continue
                                break
                            try:
                                obj = json.loads(text_line)
                            except ValueError:
                                if has_newline:
                                    # Corrupted complete line: skip and advance offset
                                    new_offset = fh.tell()
                                    continue
                                # Unterminated half-line JSON: wait for next write
                                break
                            new_offset = fh.tell()
                            if isinstance(obj, dict):
                                raw_entries.append(obj)
                except OSError:
                    return {
                        "steps": [],
                        "tokens": empty_tokens,
                        "lastStepIndex": -1,
                        "totalSteps": 0,
                        "hasMore": False,
                        "oldestStepIndex": None,
                    }

                needed_thinkings: list[str] = []
                for obj in raw_entries:
                    thinking = obj.get("thinking")
                    if isinstance(thinking, str) and thinking.strip():
                        needed_thinkings.append(thinking)
                zh_map = self.thought_cache.lookup_many(needed_thinkings)

                pos = len(base_steps)
                for obj in raw_entries:
                    step, in_tok, out_tok, cache_tok = self._normalize_step(obj, pos, zh_map)
                    pos += 1
                    base_tokens["input"] += in_tok
                    base_tokens["output"] += out_tok
                    base_tokens["cacheRead"] += cache_tok
                    if step["stepIndex"] > last_step_index:
                        last_step_index = step["stepIndex"]
                    base_steps.append(step)

                self._transcript_cache[conversation_id] = _TranscriptCacheEntry(
                    path_str=path_str,
                    size=size,
                    mtime_ns=mtime_ns,
                    ino=ino,
                    byte_offset=new_offset,
                    steps=base_steps,
                    total_tokens=base_tokens,
                    last_step_index=last_step_index,
                )
                self._transcript_cache.move_to_end(conversation_id)
                while len(self._transcript_cache) > self._max_cache_entries:
                    self._transcript_cache.popitem(last=False)

                all_steps = [dict(s) for s in base_steps]
                total_tokens = dict(base_tokens)

        total_steps = len(all_steps)
        filtered = all_steps
        if since_step_index is not None:
            filtered = [s for s in filtered if s["stepIndex"] > since_step_index]
        if before_step_index is not None:
            filtered = [s for s in filtered if s["stepIndex"] < before_step_index]

        if limit is not None:
            clamped = max(0, int(limit))
            if len(filtered) > clamped:
                has_more = True
                result_steps = filtered[-clamped:] if clamped > 0 else []
            else:
                has_more = False
                result_steps = filtered
        else:
            has_more = False
            result_steps = filtered

        # Refresh missing thinkingZh from cache if cache.db updated since initial parse
        missing_thinkings = [
            s["thinking"]
            for s in result_steps
            if s.get("thinking") and not s.get("thinkingZh")
        ]
        if missing_thinkings:
            fresh_zh = self.thought_cache.lookup_many(missing_thinkings)
            if fresh_zh:
                for s in result_steps:
                    if not s.get("thinkingZh") and s.get("thinking") in fresh_zh:
                        s["thinkingZh"] = fresh_zh[s["thinking"]]

        oldest_step_index = result_steps[0]["stepIndex"] if result_steps else None
        return {
            "steps": result_steps,
            "tokens": total_tokens,
            "lastStepIndex": last_step_index,
            "totalSteps": total_steps,
            "hasMore": has_more,
            "oldestStepIndex": oldest_step_index,
        }

    def list_artifacts(self, conversation_id: str) -> list[dict[str, Any]]:
        """List user-facing artifacts directly inside brain/<cid>/ excluding internal & scratch dirs."""
        conv_dir = self._safe_conv_dir(conversation_id)
        if conv_dir is None or not conv_dir.exists() or not conv_dir.is_dir():
            return []

        artifacts: list[dict[str, Any]] = []
        try:
            entries = sorted(conv_dir.iterdir(), key=lambda p: p.name.lower())
        except OSError:
            return []

        for entry in entries:
            name = entry.name
            if name in EXCLUDED_ARTIFACT_DIRS or name.startswith("."):
                continue
            if not entry.is_file():
                continue
            ext = entry.suffix.lower()
            kind = ARTIFACT_EXTENSIONS.get(ext)
            if not kind:
                continue
            try:
                st = entry.stat()
            except OSError:
                continue
            artifacts.append(
                {
                    "name": name,
                    "path": name,
                    "size": int(st.st_size),
                    "kind": kind,
                    "updatedAt": _to_iso_utc(st.st_mtime),
                }
            )
        return artifacts

    def _extract_first_prompt_title(self, conversation_id: str, max_len: int = 48) -> str:
        path = self._resolve_transcript_file(conversation_id)
        if path is None:
            return ""
        try:
            with path.open("r", encoding="utf-8", errors="replace") as fh:
                for idx, line in enumerate(fh):
                    if idx > 15:
                        break
                    raw = line.strip()
                    if not raw:
                        continue
                    try:
                        obj = json.loads(raw)
                    except ValueError:
                        continue
                    if isinstance(obj, dict) and obj.get("type") == "USER_INPUT":
                        text = strip_user_request_tags(str(obj.get("content") or ""))
                        first_line = next((ln.strip() for ln in text.splitlines() if ln.strip()), "")
                        if first_line:
                            return first_line[:max_len]
        except OSError:
            pass
        return ""

    def _load_summaries_snapshot(self) -> _SummariesSnapshot | None:
        if not self.summaries_db_path:
            return None
        stat_sig = _db_wal_stat(self.summaries_db_path)
        if stat_sig == (0, 0, 0, 0):
            with self._summaries_lock:
                self._summaries_cache_sig = None
                self._summaries_snapshot = None
            return None

        with self._summaries_lock:
            if self._summaries_snapshot is not None and self._summaries_cache_sig == stat_sig:
                return self._summaries_snapshot

            try:
                con = sqlite3.connect(_sqlite_ro_uri(self.summaries_db_path), uri=True, timeout=1.5)
            except sqlite3.Error:
                return None

            try:
                con.row_factory = sqlite3.Row
                tables = {
                    str(r[0])
                    for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
                }
                raw_children: dict[str, set[str]] = {}
                edges: set[tuple[str, str]] = set()
                if "conversation_parents" in tables:
                    for row in con.execute("SELECT conversation_id, parent_id FROM conversation_parents"):
                        cid = str(row["conversation_id"] or "")
                        pid = str(row["parent_id"] or "")
                        if cid and pid:
                            raw_children.setdefault(pid, set()).add(cid)
                            edges.add((pid, cid))

                summaries_by_id: dict[str, dict[str, Any]] = {}
                if "conversation_summaries" in tables:
                    for row in con.execute(
                        """
                        SELECT conversation_id, title, step_count, last_modified_time, status,
                               agent_name, parent_conversation_id, not_fully_idle
                        FROM conversation_summaries
                        """
                    ):
                        cid = str(row["conversation_id"] or "")
                        if not cid:
                            continue
                        summaries_by_id[cid] = {
                            "title": str(row["title"] or "").strip(),
                            "runState": _normalize_db_run_state(
                                str(row["status"] or ""), row["not_fully_idle"]
                            ),
                            "stepCount": int(row["step_count"] or 0),
                            "role": str(row["agent_name"] or ""),
                            "updateTime": str(row["last_modified_time"] or ""),
                        }
                        pid = str(row["parent_conversation_id"] or "")
                        if pid:
                            raw_children.setdefault(pid, set()).add(cid)
                            edges.add((pid, cid))

                children_map = {pid: sorted(cids) for pid, cids in raw_children.items()}
                child_counts: dict[str, int] = {}
                for pid, _cid in edges:
                    child_counts[pid] = child_counts.get(pid, 0) + 1

                snap = _SummariesSnapshot(
                    children_map=children_map,
                    summaries_by_id=summaries_by_id,
                    child_counts=child_counts,
                )
                self._summaries_cache_sig = stat_sig
                self._summaries_snapshot = snap
                return snap
            except sqlite3.Error:
                return None
            finally:
                try:
                    con.close()
                except sqlite3.Error:
                    pass

    def get_subagents_from_db(self, conversation_id: str) -> list[dict[str, Any]]:
        """Read direct and nested child subagents from conversation_summaries.db (cached by DB/WAL mtime)."""
        if not conversation_id:
            return []
        snap = self._load_summaries_snapshot()
        if snap is None:
            return []

        # BFS from conversation_id with visited protection against cycles
        ordered: list[tuple[str, str]] = []
        visited = {conversation_id}
        queue: deque[str] = deque([conversation_id])
        while queue:
            parent = queue.popleft()
            for child_id in snap.children_map.get(parent, ()):
                if child_id in visited:
                    continue
                visited.add(child_id)
                ordered.append((child_id, parent))
                queue.append(child_id)

        result: list[dict[str, Any]] = []
        for child_id, parent_id in ordered:
            row = snap.summaries_by_id.get(child_id)
            if row is not None:
                raw_title = row["title"]
                if not raw_title or raw_title == child_id:
                    raw_title = self._extract_first_prompt_title(child_id) or child_id[:8]
                result.append(
                    {
                        "id": child_id,
                        "title": raw_title,
                        "runState": row["runState"],
                        "stepCount": row["stepCount"],
                        "role": row["role"],
                        "updateTime": row["updateTime"],
                        "parentConversationId": parent_id,
                    }
                )
            else:
                fallback_title = self._extract_first_prompt_title(child_id) or child_id[:8]
                result.append(
                    {
                        "id": child_id,
                        "title": fallback_title,
                        "runState": "RUN_STATE_IDLE",
                        "stepCount": 0,
                        "role": "",
                        "updateTime": "",
                        "parentConversationId": parent_id,
                    }
                )
        return result

    def get_child_counts(self) -> dict[str, int]:
        """Return direct child counts per parentConversationId from conversation_summaries.db (cached)."""
        snap = self._load_summaries_snapshot()
        if snap is None:
            return {}
        return dict(snap.child_counts)

    def get_latest_assistant_summary(self, conversation_id: str, max_chars: int = 2500) -> str:
        """Extract the latest non-empty PLANNER_RESPONSE content for Fleet synthesis."""
        data = self.read_transcript(conversation_id)
        for step in reversed(data["steps"]):
            if step["type"] == "PLANNER_RESPONSE" and step["content"].strip():
                text = step["content"].strip()
                if len(text) > max_chars:
                    return text[:max_chars] + "\n...(truncated)"
                return text
        return ""
