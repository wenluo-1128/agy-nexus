"""Live transcript parser, thought-translator cache reader, artifact scanner, and subagent tree loader."""

from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
from collections import deque
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


_USER_REQUEST_RE = re.compile(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", re.DOTALL)
_ADDITIONAL_META_RE = re.compile(r"<ADDITIONAL_METADATA>.*?</ADDITIONAL_METADATA>", re.DOTALL)
_SAFE_SQL_IDENT_RE = re.compile(r"^[a-zA-Z0-9_]+$")
_SAFE_CONV_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{2,127}$")
_RESERVED_WIN_DEVICE_RE = re.compile(r"^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$", re.IGNORECASE)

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
    """Read-only SQLite lookup into thought-translator plugin cache.db."""

    def __init__(self, db_path: Path | None) -> None:
        self.db_path = Path(db_path) if db_path is not None else None

    def lookup(self, thinking: str) -> str | None:
        if not thinking or not self.db_path or not self.db_path.exists():
            return None
        try:
            con = sqlite3.connect(_sqlite_ro_uri(self.db_path), uri=True, timeout=1.0)
        except sqlite3.Error:
            return None

        try:
            con.row_factory = sqlite3.Row
            return self._query_connection(con, thinking)
        except sqlite3.Error:
            return None
        finally:
            try:
                con.close()
            except sqlite3.Error:
                pass

    def lookup_many(self, thinkings: list[str]) -> dict[str, str]:
        """Batch lookup translations in a single read-only SQLite connection."""
        unique = [t for t in dict.fromkeys(thinkings) if t]
        if not unique or not self.db_path or not self.db_path.exists():
            return {}
        try:
            con = sqlite3.connect(_sqlite_ro_uri(self.db_path), uri=True, timeout=1.0)
        except sqlite3.Error:
            return {}

        results: dict[str, str] = {}
        try:
            con.row_factory = sqlite3.Row
            for text in unique:
                zh = self._query_connection(con, text)
                if zh:
                    results[text] = zh
            return results
        except sqlite3.Error:
            return results
        finally:
            try:
                con.close()
            except sqlite3.Error:
                pass

    def _query_connection(self, con: sqlite3.Connection, thinking: str) -> str | None:
        tables = {
            str(r[0])
            for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        hashes = [hashlib.sha256(thinking.encode("utf-8")).hexdigest()]
        stripped = thinking.strip()
        if stripped and stripped != thinking:
            hashes.append(hashlib.sha256(stripped.encode("utf-8")).hexdigest())

        # Fast path: official thought-translator schema (`translations` table)
        if "translations" in tables:
            cols = {
                str(r[1])
                for r in con.execute('PRAGMA table_info("translations")').fetchall()
            }
            if "source_hash" in cols and "translated_text" in cols:
                order = "ORDER BY created_at DESC" if "created_at" in cols else ""
                for h in hashes:
                    row = con.execute(
                        f'SELECT translated_text FROM "translations" WHERE source_hash = ? {order} LIMIT 1',
                        (h,),
                    ).fetchone()
                    if row is not None and row[0]:
                        return str(row[0])
                return None

        # Graceful generic schema discovery fallback with strict SQL identifier guard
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
            if hash_col and _SAFE_SQL_IDENT_RE.fullmatch(hash_col):
                for h in hashes:
                    row = con.execute(
                        f'SELECT "{target_col}" FROM "{table}" WHERE "{hash_col}" = ? LIMIT 1',
                        (h,),
                    ).fetchone()
                    if row is not None and row[0]:
                        return str(row[0])
            text_col = next(
                (c for c in ("source_text", "source", "thinking", "original") if c in col_set),
                None,
            )
            if text_col and _SAFE_SQL_IDENT_RE.fullmatch(text_col):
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
    ) -> None:
        self.brain_dir = Path(brain_dir)
        self.summaries_db_path = Path(summaries_db_path) if summaries_db_path is not None else None
        self.thought_cache = thought_cache or ThoughtTranslationCache(None)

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

    def read_transcript(
        self,
        conversation_id: str,
        *,
        since_step_index: int | None = None,
    ) -> dict[str, Any]:
        """Parse transcript JSONL into normalized steps and total token counts."""
        path = self._resolve_transcript_file(conversation_id)
        total_tokens = {"input": 0, "output": 0, "cacheRead": 0}
        if path is None:
            return {"steps": [], "tokens": total_tokens, "lastStepIndex": -1}

        raw_entries: list[dict[str, Any]] = []
        try:
            with path.open("r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    stripped = line.strip()
                    if not stripped:
                        continue
                    try:
                        obj = json.loads(stripped)
                    except ValueError:
                        # Tolerate partially written trailing line during live streaming
                        continue
                    if isinstance(obj, dict):
                        raw_entries.append(obj)
        except OSError:
            return {"steps": [], "tokens": total_tokens, "lastStepIndex": -1}

        # Collect thinkings for single batch SQLite lookup
        needed_thinkings: list[str] = []
        last_step_index = -1

        for obj in raw_entries:
            idx = obj.get("step_index")
            if isinstance(idx, int) and not isinstance(idx, bool):
                if idx > last_step_index:
                    last_step_index = idx
            in_tok = int(obj.get("input_tokens") or 0)
            out_tok = int(obj.get("output_tokens") or 0)
            cache_tok = int(obj.get("cache_read_tokens") or 0)
            total_tokens["input"] += in_tok
            total_tokens["output"] += out_tok
            total_tokens["cacheRead"] += cache_tok

            if since_step_index is not None and isinstance(idx, int) and idx <= since_step_index:
                continue
            thinking = obj.get("thinking")
            if isinstance(thinking, str) and thinking.strip():
                needed_thinkings.append(thinking)

        zh_map = self.thought_cache.lookup_many(needed_thinkings)

        steps: list[dict[str, Any]] = []
        for pos, obj in enumerate(raw_entries):
            idx = obj.get("step_index")
            step_index = idx if isinstance(idx, int) and not isinstance(idx, bool) else pos
            if since_step_index is not None and step_index <= since_step_index:
                continue

            step_type = str(obj.get("type") or "GENERIC")
            source = str(obj.get("source") or "")
            raw_content = obj.get("content")
            content = str(raw_content) if raw_content is not None else ""
            if step_type == "USER_INPUT" or source == "USER":
                content = strip_user_request_tags(content)

            thinking = str(obj.get("thinking") or "")
            thinking_zh = zh_map.get(thinking) if thinking else None

            tool_calls = obj.get("tool_calls")
            if not isinstance(tool_calls, list):
                tool_calls = []

            media = obj.get("media")
            if not isinstance(media, list):
                media = []

            exit_code = obj.get("exit_code")
            if isinstance(exit_code, bool):
                exit_code = None

            step_tokens = {
                "input": int(obj.get("input_tokens") or 0),
                "output": int(obj.get("output_tokens") or 0),
                "cacheRead": int(obj.get("cache_read_tokens") or 0),
            }

            steps.append(
                {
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
                    "tokens": step_tokens,
                }
            )

        return {"steps": steps, "tokens": total_tokens, "lastStepIndex": last_step_index}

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

    def get_subagents_from_db(self, conversation_id: str) -> list[dict[str, Any]]:
        """Read direct and nested child subagents from conversation_summaries.db (read-only)."""
        if not conversation_id or not self.summaries_db_path or not self.summaries_db_path.exists():
            return []
        try:
            con = sqlite3.connect(_sqlite_ro_uri(self.summaries_db_path), uri=True, timeout=1.5)
        except sqlite3.Error:
            return []

        try:
            con.row_factory = sqlite3.Row
            tables = {
                str(r[0])
                for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
            }
            if "conversation_summaries" not in tables and "conversation_parents" not in tables:
                return []

            children_map: dict[str, set[str]] = {}
            if "conversation_parents" in tables:
                for row in con.execute("SELECT conversation_id, parent_id FROM conversation_parents"):
                    cid = str(row["conversation_id"] or "")
                    pid = str(row["parent_id"] or "")
                    if cid and pid:
                        children_map.setdefault(pid, set()).add(cid)

            summaries_by_id: dict[str, sqlite3.Row] = {}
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
                    summaries_by_id[cid] = row
                    pid = str(row["parent_conversation_id"] or "")
                    if pid:
                        children_map.setdefault(pid, set()).add(cid)

            # BFS from conversation_id with visited protection against cycles
            ordered: list[tuple[str, str]] = []
            visited = {conversation_id}
            queue: deque[str] = deque([conversation_id])
            while queue:
                parent = queue.popleft()
                for child_id in sorted(children_map.get(parent, ())):
                    if child_id in visited:
                        continue
                    visited.add(child_id)
                    ordered.append((child_id, parent))
                    queue.append(child_id)

            result: list[dict[str, Any]] = []
            for child_id, parent_id in ordered:
                row = summaries_by_id.get(child_id)
                if row is not None:
                    raw_title = str(row["title"] or "").strip()
                    if not raw_title or raw_title == child_id:
                        raw_title = self._extract_first_prompt_title(child_id) or child_id[:8]
                    result.append(
                        {
                            "id": child_id,
                            "title": raw_title,
                            "runState": _normalize_db_run_state(
                                str(row["status"] or ""), row["not_fully_idle"]
                            ),
                            "stepCount": int(row["step_count"] or 0),
                            "role": str(row["agent_name"] or ""),
                            "updateTime": str(row["last_modified_time"] or ""),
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
        except sqlite3.Error:
            return []
        finally:
            try:
                con.close()
            except sqlite3.Error:
                pass

    def get_child_counts(self) -> dict[str, int]:
        """Return direct child counts per parentConversationId from conversation_summaries.db."""
        if not self.summaries_db_path or not self.summaries_db_path.exists():
            return {}
        try:
            con = sqlite3.connect(_sqlite_ro_uri(self.summaries_db_path), uri=True, timeout=1.5)
        except sqlite3.Error:
            return {}

        try:
            tables = {
                str(r[0])
                for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
            }
            edges: set[tuple[str, str]] = set()
            if "conversation_parents" in tables:
                for cid, pid in con.execute("SELECT conversation_id, parent_id FROM conversation_parents"):
                    if cid and pid:
                        edges.add((str(pid), str(cid)))
            if "conversation_summaries" in tables:
                for cid, pid in con.execute(
                    "SELECT conversation_id, parent_conversation_id FROM conversation_summaries WHERE parent_conversation_id != ''"
                ):
                    if cid and pid:
                        edges.add((str(pid), str(cid)))

            counts: dict[str, int] = {}
            for pid, _cid in edges:
                counts[pid] = counts.get(pid, 0) + 1
            return counts
        except sqlite3.Error:
            return {}
        finally:
            try:
                con.close()
            except sqlite3.Error:
                pass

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
