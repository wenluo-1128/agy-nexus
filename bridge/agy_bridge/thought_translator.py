"""Non-blocking async Simplified Chinese thought translator with WAL SQLite cache and fallback providers."""

from __future__ import annotations

import asyncio
import hashlib
import inspect
import json
import logging
import os
import re
import sqlite3
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Awaitable, Callable, Mapping

from agy_bridge.transcript_reader import ThoughtTranslationCache


LOGGER = logging.getLogger("agy_bridge.thought_translator")

_FENCED_CODE_RE = re.compile(r"```[\s\S]*?```")
_INLINE_CODE_RE = re.compile(r"`[^`\n]+`")
_PROTECTED_SPAN_RE = re.compile(r"(```[\s\S]*?```|`[^`\n]+`)")
_PLACEHOLDER_RESTORE_RE = re.compile(r"__\s*AGY\s*(\d+)\s*__", re.IGNORECASE)
_CJK_RE = re.compile(r"[\u4e00-\u9fff\u3400-\u4dbf]")
_EN_WORD_RE = re.compile(r"[A-Za-z]+")
_MEM_CACHE_CAP = 4096

HttpRequestFn = Callable[
    [str, str, dict[str, str], bytes | None, float, bool],
    tuple[int, str],
]
TranslatedCallback = Callable[[str, int, str | None, bool], Awaitable[None] | None]


def is_mostly_chinese(text: str) -> bool:
    """Return True when prose (excluding code spans/blocks) is predominantly Simplified/Traditional Chinese."""
    raw = str(text or "")
    if not raw.strip():
        return False
    prose = _FENCED_CODE_RE.sub(" ", raw)
    prose = _INLINE_CODE_RE.sub(" ", prose)
    if not prose.strip():
        prose = raw
    cjk_count = len(_CJK_RE.findall(prose))
    if cjk_count == 0:
        return False
    en_words = len(_EN_WORD_RE.findall(prose))
    if en_words == 0:
        return True
    return cjk_count >= en_words


def _split_long_block(block: str, max_chars: int) -> list[str]:
    """Split an oversized text block cleanly on lines, sentences, spaces, or hard char bounds."""
    if len(block) <= max_chars:
        return [block] if block.strip() else []

    out: list[str] = []
    remaining = block
    while remaining:
        if len(remaining) <= max_chars:
            if remaining.strip():
                out.append(remaining)
            break
        window = remaining[:max_chars]
        cut = -1
        for sep in ("\n\n", "\n", "。", "！", "？", ". ", "! ", "? ", "; ", " "):
            pos = window.rfind(sep)
            if pos > max_chars // 4:
                cut = pos + len(sep)
                break
        if cut <= 0:
            cut = max_chars
        piece = remaining[:cut]
        if piece.strip():
            out.append(piece.rstrip())
        remaining = remaining[cut:].lstrip()
    return out


def split_into_chunks(text: str, max_chars: int = 1200) -> list[str]:
    """Split long thinking text into <= max_chars chunks while keeping fenced code blocks intact when possible."""
    raw = str(text or "")
    if not raw.strip():
        return []
    limit = max(1, int(max_chars))
    if len(raw) <= limit:
        return [raw]

    # Tokenize into prose paragraphs and fenced code blocks
    segments: list[str] = []
    last = 0
    for m in _FENCED_CODE_RE.finditer(raw):
        before = raw[last : m.start()]
        if before.strip():
            for para in re.split(r"\n{2,}", before.strip()):
                if para.strip():
                    segments.append(para.strip())
        segments.append(m.group(0))
        last = m.end()
    tail = raw[last:]
    if tail.strip():
        for para in re.split(r"\n{2,}", tail.strip()):
            if para.strip():
                segments.append(para.strip())

    chunks: list[str] = []
    current = ""
    for seg in segments:
        if len(seg) > limit:
            if current:
                chunks.append(current)
                current = ""
            chunks.extend(_split_long_block(seg, limit))
            continue

        candidate = f"{current}\n\n{seg}" if current else seg
        if len(candidate) <= limit:
            current = candidate
        else:
            if current:
                chunks.append(current)
            current = seg

    if current:
        chunks.append(current)
    return chunks


def _default_http_request(
    url: str,
    method: str,
    headers: dict[str, str],
    data: bytes | None,
    timeout: float,
    bypass_proxy: bool,
) -> tuple[int, str]:
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    opener = (
        urllib.request.build_opener(urllib.request.ProxyHandler({}))
        if bypass_proxy
        else urllib.request.build_opener()
    )
    try:
        with opener.open(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8", errors="replace")
            return int(resp.status), body
    except urllib.error.HTTPError as exc:
        body = ""
        try:
            body = exc.read().decode("utf-8", errors="replace")
        except Exception:
            pass
        return int(exc.code), body


def _protect_code_spans(text: str) -> tuple[str, list[str]]:
    spans: list[str] = []

    def _replace(match: re.Match[str]) -> str:
        idx = len(spans)
        spans.append(match.group(0))
        return f"__AGY{idx}__"

    return _PROTECTED_SPAN_RE.sub(_replace, text), spans


def _restore_code_spans(text: str, spans: list[str]) -> str:
    if not spans:
        return text

    def _restore(match: re.Match[str]) -> str:
        idx = int(match.group(1))
        if 0 <= idx < len(spans):
            return spans[idx]
        return match.group(0)

    return _PLACEHOLDER_RESTORE_RE.sub(_restore, text)


def _extract_google_t_text(payload: Any) -> str:
    if isinstance(payload, list):
        parts: list[str] = []
        for item in payload:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, list) and item and isinstance(item[0], str):
                parts.append(item[0])
            elif isinstance(item, dict) and isinstance(item.get("sentences"), list):
                parts.extend(
                    str(s.get("trans") or "")
                    for s in item["sentences"]
                    if isinstance(s, dict) and s.get("trans")
                )
        return "".join(parts).strip()
    if isinstance(payload, dict) and isinstance(payload.get("sentences"), list):
        return "".join(
            str(s.get("trans") or "")
            for s in payload["sentences"]
            if isinstance(s, dict) and s.get("trans")
        ).strip()
    return ""


def _extract_google_single_text(payload: Any) -> str:
    if not isinstance(payload, list) or not payload or not isinstance(payload[0], list):
        return ""
    parts = [
        str(seg[0])
        for seg in payload[0]
        if isinstance(seg, list) and seg and isinstance(seg[0], str)
    ]
    return "".join(parts).strip()


@dataclass
class _PendingTranslation:
    src_hash: str
    thinking: str
    force: bool
    subscribers: list[tuple[str, int]] = field(default_factory=list)


class AsyncThoughtTranslator:
    """Async LIFO-scheduled Chinese translator with Semaphore(3), deduplication, cooldown, and WAL SQLite cache."""

    def __init__(
        self,
        *,
        cache_db_path: Path | None = None,
        plugin_cache: ThoughtTranslationCache | None = None,
        on_translated: TranslatedCallback | None = None,
        http_fn: HttpRequestFn | None = None,
        env: Mapping[str, str] | None = None,
        max_concurrency: int = 3,
        cooldown_sec: float = 30.0,
        timeout_sec: float = 15.0,
        now_monotonic: Callable[[], float] | None = None,
    ) -> None:
        if cache_db_path is None:
            cache_db_path = (
                Path.home()
                / ".gemini"
                / "antigravity"
                / "sidecar_data"
                / "agy-nexus"
                / "thought-zh-cache.db"
            )
        self.cache_db_path = Path(cache_db_path)
        self.plugin_cache = plugin_cache
        self.on_translated = on_translated
        self._http_fn = http_fn or _default_http_request
        self._env = os.environ if env is None else env
        self.max_concurrency = max(1, int(max_concurrency))
        self.cooldown_sec = max(0.0, float(cooldown_sec))
        self.timeout_sec = max(1.0, float(timeout_sec))
        self._now_monotonic = now_monotonic or time.monotonic

        self._db_lock = threading.Lock()
        self._db_initialized = False
        self._mem_cache: dict[str, str] = {}

        self._sem = asyncio.Semaphore(self.max_concurrency)
        self._pending: list[str] = []
        self._in_flight: dict[str, _PendingTranslation] = {}
        self._cooldowns: dict[str, float] = {}
        self._workers: set[asyncio.Task[Any]] = set()
        self._closed = False

    @staticmethod
    def _hash_text(thinking: str) -> str:
        return hashlib.sha256(thinking.encode("utf-8")).hexdigest()

    def _ensure_db_locked(self) -> sqlite3.Connection:
        self.cache_db_path.parent.mkdir(parents=True, exist_ok=True)
        con = sqlite3.connect(str(self.cache_db_path), timeout=2.0)
        if not self._db_initialized:
            con.execute("PRAGMA journal_mode=WAL")
            con.execute(
                """
                CREATE TABLE IF NOT EXISTS thought_translations (
                    source_hash TEXT PRIMARY KEY,
                    translated_text TEXT NOT NULL,
                    provider TEXT,
                    updated_at REAL
                )
                """
            )
            con.commit()
            self._db_initialized = True
        return con

    def _remember_mem(self, src_hash: str, translated: str) -> None:
        if len(self._mem_cache) >= _MEM_CACHE_CAP:
            self._mem_cache.clear()
        self._mem_cache[src_hash] = translated

    def lookup_cached(self, thinking: str) -> str | None:
        """Look up translation from memory -> legacy plugin cache.db -> local WAL thought-zh-cache.db."""
        if not thinking or not thinking.strip():
            return None
        src_hash = self._hash_text(thinking)

        with self._db_lock:
            hit = self._mem_cache.get(src_hash)
            if hit:
                return hit

        if self.plugin_cache is not None:
            plugin_hit = self.plugin_cache.lookup(thinking)
            if plugin_hit:
                with self._db_lock:
                    self._remember_mem(src_hash, plugin_hit)
                return plugin_hit

        if not self.cache_db_path.exists():
            return None

        with self._db_lock:
            hit = self._mem_cache.get(src_hash)
            if hit:
                return hit
            try:
                con = self._ensure_db_locked()
            except sqlite3.Error:
                return None
            try:
                row = con.execute(
                    "SELECT translated_text FROM thought_translations WHERE source_hash = ? LIMIT 1",
                    (src_hash,),
                ).fetchone()
                if row and row[0]:
                    zh = str(row[0])
                    self._remember_mem(src_hash, zh)
                    return zh
            except sqlite3.Error:
                return None
            finally:
                try:
                    con.close()
                except sqlite3.Error:
                    pass
        return None

    def _persist_translation(self, src_hash: str, translated: str, provider: str) -> None:
        with self._db_lock:
            self._remember_mem(src_hash, translated)
            try:
                con = self._ensure_db_locked()
            except sqlite3.Error:
                return
            try:
                con.execute(
                    """
                    INSERT OR REPLACE INTO thought_translations (source_hash, translated_text, provider, updated_at)
                    VALUES (?, ?, ?, ?)
                    """,
                    (src_hash, translated, provider, time.time()),
                )
                con.commit()
            except sqlite3.Error:
                pass
            finally:
                try:
                    con.close()
                except sqlite3.Error:
                    pass

    def _translate_via_openai(self, chunk: str) -> str | None:
        base_url = str(self._env.get("AGY_THOUGHT_OPENAI_BASE_URL") or "").strip()
        api_key = str(self._env.get("AGY_THOUGHT_OPENAI_API_KEY") or "").strip()
        if not base_url or not api_key:
            return None
        model = str(self._env.get("AGY_THOUGHT_OPENAI_MODEL") or "gpt-4o-mini").strip() or "gpt-4o-mini"

        clean_base = base_url.rstrip("/")
        url = clean_base if clean_base.endswith("/chat/completions") else f"{clean_base}/chat/completions"
        payload = {
            "model": model,
            "temperature": 0.2,
            "messages": [
                {
                    "role": "system",
                    "content": (
                        "Translate the assistant's internal reasoning into concise, natural Simplified Chinese. "
                        "Keep all code blocks, inline code, file paths, symbol names, and technical identifiers verbatim."
                    ),
                },
                {"role": "user", "content": chunk},
            ],
        }
        headers = {
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
        }
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        try:
            status, body = self._http_fn(url, "POST", headers, data, self.timeout_sec, False)
            if status >= 400 or not body:
                return None
            parsed = json.loads(body)
            choices = parsed.get("choices") if isinstance(parsed, dict) else None
            if isinstance(choices, list) and choices:
                msg = choices[0].get("message") if isinstance(choices[0], dict) else None
                content = msg.get("content") if isinstance(msg, dict) else None
                if isinstance(content, str) and content.strip():
                    return content.strip()
        except Exception:
            return None
        return None

    def _translate_via_google_clients5(self, protected: str) -> str | None:
        query = urllib.parse.urlencode(
            {"client": "dict-chrome-ex", "sl": "auto", "tl": "zh-CN", "q": protected}
        )
        url = f"https://clients5.google.com/translate_a/t?{query}"
        headers = {"User-Agent": "Mozilla/5.0"}
        for bypass_proxy in (False, True):
            try:
                status, body = self._http_fn(url, "GET", headers, None, self.timeout_sec, bypass_proxy)
                if status >= 400 or not body:
                    continue
                parsed = json.loads(body)
                zh = _extract_google_t_text(parsed)
                if zh:
                    return zh
            except Exception:
                continue
        return None

    def _translate_via_google_single(self, protected: str) -> str | None:
        query = urllib.parse.urlencode(
            {"client": "gtx", "sl": "auto", "tl": "zh-CN", "dt": "t", "q": protected}
        )
        url = f"https://translate.googleapis.com/translate_a/single?{query}"
        headers = {"User-Agent": "Mozilla/5.0"}
        for bypass_proxy in (False, True):
            try:
                status, body = self._http_fn(url, "GET", headers, None, self.timeout_sec, bypass_proxy)
                if status >= 400 or not body:
                    continue
                parsed = json.loads(body)
                zh = _extract_google_single_text(parsed)
                if zh:
                    return zh
            except Exception:
                continue
        return None

    def _translate_via_mymemory(self, protected: str) -> str | None:
        query = urllib.parse.urlencode({"q": protected, "langpair": "en|zh-CN"})
        url = f"https://api.mymemory.translated.net/get?{query}"
        headers = {"User-Agent": "Mozilla/5.0"}
        for bypass_proxy in (False, True):
            try:
                status, body = self._http_fn(url, "GET", headers, None, self.timeout_sec, bypass_proxy)
                if status >= 400 or not body:
                    continue
                parsed = json.loads(body)
                if not isinstance(parsed, dict):
                    continue
                resp_data = parsed.get("responseData")
                if isinstance(resp_data, dict):
                    text = str(resp_data.get("translatedText") or "").strip()
                    if text and not text.upper().startswith("MYMEMORY WARNING"):
                        return text
            except Exception:
                continue
        return None

    def _translate_chunk_sync(self, chunk: str) -> tuple[str | None, str]:
        oa = self._translate_via_openai(chunk)
        if oa:
            return oa, "openai"

        protected, spans = _protect_code_spans(chunk)
        for provider_name, fn in (
            ("google_clients5", self._translate_via_google_clients5),
            ("google_single", self._translate_via_google_single),
            ("mymemory", self._translate_via_mymemory),
        ):
            res = fn(protected)
            if res:
                return _restore_code_spans(res, spans), provider_name

        return None, ""

    def _translate_sync(self, thinking: str) -> tuple[str | None, str]:
        chunks = split_into_chunks(thinking, max_chars=1200)
        if not chunks:
            return None, ""
        translated_chunks: list[str] = []
        last_provider = ""
        for chunk in chunks:
            zh, prov = self._translate_chunk_sync(chunk)
            if not zh:
                return None, ""
            translated_chunks.append(zh)
            last_provider = prov
        return "\n".join(translated_chunks), last_provider

    def enqueue(
        self,
        conversation_id: str,
        step_index: int,
        thinking: str,
        *,
        force: bool = False,
    ) -> bool:
        """Queue thinking text for non-blocking background translation (LIFO + sha256 dedup)."""
        if self._closed or not thinking or not thinking.strip():
            return False

        src_hash = self._hash_text(thinking)
        if not force:
            if self.lookup_cached(thinking) is not None:
                return False
            failed_at = self._cooldowns.get(src_hash)
            if failed_at is not None and (self._now_monotonic() - failed_at) < self.cooldown_sec:
                return False

        existing = self._in_flight.get(src_hash)
        if existing is not None:
            sub = (conversation_id, int(step_index))
            if sub not in existing.subscribers:
                existing.subscribers.append(sub)
            return False

        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return False

        entry = _PendingTranslation(
            src_hash=src_hash,
            thinking=thinking,
            force=force,
            subscribers=[(conversation_id, int(step_index))],
        )
        self._in_flight[src_hash] = entry
        self._pending.append(src_hash)

        if len(self._workers) < self.max_concurrency:
            task = loop.create_task(self._worker_loop())
            self._workers.add(task)
            task.add_done_callback(self._workers.discard)
        return True

    async def _emit_callback(
        self,
        cid: str,
        step_index: int,
        zh: str | None,
        error_flag: bool,
    ) -> None:
        cb = self.on_translated
        if cb is None:
            return
        try:
            res = cb(cid, step_index, zh, error_flag)
            if inspect.isawaitable(res):
                await res
        except Exception:
            LOGGER.debug("on_translated callback error", exc_info=True)

    async def _worker_loop(self) -> None:
        while not self._closed and self._pending:
            src_hash = self._pending.pop()
            entry = self._in_flight.get(src_hash)
            if entry is None:
                continue

            zh: str | None = None
            provider = ""
            error_flag = False
            try:
                async with self._sem:
                    if self._closed:
                        break
                    zh, provider = await asyncio.to_thread(self._translate_sync, entry.thinking)
            except asyncio.CancelledError:
                self._in_flight.pop(src_hash, None)
                raise
            except Exception:
                zh = None

            if zh:
                self._cooldowns.pop(src_hash, None)
                await asyncio.to_thread(self._persist_translation, src_hash, zh, provider)
                error_flag = False
            else:
                self._cooldowns[src_hash] = self._now_monotonic()
                error_flag = True

            finished = self._in_flight.pop(src_hash, None)
            if finished is not None and not self._closed:
                for cid, step_idx in finished.subscribers:
                    await self._emit_callback(cid, step_idx, zh if not error_flag else None, error_flag)

    def close(self) -> None:
        """Cancel pending/active translation tasks and release resources."""
        self._closed = True
        self._pending.clear()
        self._in_flight.clear()
        for task in list(self._workers):
            task.cancel()
        self._workers.clear()
