"""Offline unit tests for thought_translator: Chinese detection, chunking, WAL cache, fallback providers, and AsyncThoughtTranslator."""

from __future__ import annotations

import asyncio
import hashlib
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from typing import Any

from _test_helpers import BRIDGE_DIR  # noqa: F401

try:
    from agy_bridge.thought_translator import (
        AsyncThoughtTranslator,
        is_mostly_chinese,
        split_into_chunks,
    )
    from agy_bridge.transcript_reader import ThoughtTranslationCache

    IMPORT_ERROR = None
except ImportError as exc:  # pragma: no cover - expected during RED phase
    IMPORT_ERROR = exc


class ThoughtTranslatorTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        if IMPORT_ERROR is not None:
            self.fail(f"agy_bridge.thought_translator not implemented yet: {IMPORT_ERROR}")

    def test_is_mostly_chinese(self) -> None:
        self.assertFalse(is_mostly_chinese(""))
        self.assertFalse(is_mostly_chinese("   \n  "))
        self.assertFalse(is_mostly_chinese("Let me inspect the repository structure and run unit tests."))
        self.assertFalse(
            is_mostly_chinese("The user asked '帮我修一下', so let me check the codebase and run tests.")
        )
        self.assertTrue(is_mostly_chinese("让我先检查一下仓库结构并运行单元测试。"))
        self.assertTrue(
            is_mostly_chinese(
                "让我检查 `BridgeDispatcher` 中的 `read_transcript` 函数，然后修复 `agy_bridge/runner.py`。"
            )
        )

    def test_split_into_chunks_preserves_bounds_and_code_blocks(self) -> None:
        self.assertEqual(split_into_chunks(""), [])
        self.assertEqual(split_into_chunks("short text", max_chars=1200), ["short text"])

        code_block = "```python\ndef hello():\n    return 'world'\n```"
        para1 = "First paragraph. " * 25
        para2 = "Second paragraph. " * 25
        text = f"{para1.strip()}\n\n{code_block}\n\n{para2.strip()}"
        chunks = split_into_chunks(text, max_chars=300)
        self.assertGreater(len(chunks), 2)
        for ch in chunks:
            self.assertLessEqual(len(ch), 300)
            self.assertTrue(ch.strip())
        # Code block should remain intact in one of the chunks since it is < 300 chars
        self.assertTrue(any(code_block in ch for ch in chunks))

        # Unbroken long token still splits within max_chars
        giant = "a" * 650
        giant_chunks = split_into_chunks(giant, max_chars=200)
        self.assertEqual("".join(giant_chunks), giant)
        self.assertTrue(all(len(c) <= 200 for c in giant_chunks))

    async def test_wal_sqlite_cache_and_lookup_priority(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            plugin_db = root / "plugin-cache.db"
            con = sqlite3.connect(str(plugin_db))
            con.execute(
                """
                CREATE TABLE translations (
                    cache_key TEXT PRIMARY KEY,
                    provider_sig TEXT NOT NULL,
                    source_hash TEXT NOT NULL,
                    translated_text TEXT NOT NULL,
                    created_at REAL NOT NULL
                )
                """
            )
            src_plugin = "Thinking from legacy plugin cache."
            h_plugin = hashlib.sha256(src_plugin.encode("utf-8")).hexdigest()
            con.execute(
                "INSERT INTO translations VALUES (?, ?, ?, ?, ?)",
                ("k1", "p", h_plugin, "来自旧插件缓存的译文。", 1.0),
            )
            con.commit()
            con.close()

            own_db = root / "sidecar_data" / "agy-nexus" / "thought-zh-cache.db"
            plugin_cache = ThoughtTranslationCache(plugin_db)

            calls: list[str] = []

            def fake_http(
                url: str,
                method: str,
                headers: dict[str, str],
                data: bytes | None,
                timeout: float,
                bypass_proxy: bool,
            ) -> tuple[int, str]:
                calls.append(url)
                return 200, json.dumps([["在线翻译结果。"]])

            translator = AsyncThoughtTranslator(
                cache_db_path=own_db,
                plugin_cache=plugin_cache,
                http_fn=fake_http,
                env={},
            )
            try:
                # 1. Reads from plugin cache first
                self.assertEqual(translator.lookup_cached(src_plugin), "来自旧插件缓存的译文。")

                # 2. Online translation persists into WAL thought-zh-cache.db
                done = asyncio.Event()
                results: list[tuple[str, int, str | None, bool]] = []

                async def on_done(cid: str, step_idx: int, zh: str | None, err: bool) -> None:
                    results.append((cid, step_idx, zh, err))
                    done.set()

                translator.on_translated = on_done
                src_new = "Checking async translation persistence."
                queued = translator.enqueue("c-1", 3, src_new)
                self.assertTrue(queued)
                await asyncio.wait_for(done.wait(), timeout=3.0)
                self.assertEqual(results, [("c-1", 3, "在线翻译结果。", False)])
                self.assertEqual(len(calls), 1)
            finally:
                translator.close()

            # Verify WAL table schema and persistence in fresh instance
            check_con = sqlite3.connect(str(own_db))
            mode = check_con.execute("PRAGMA journal_mode").fetchone()[0]
            rows = check_con.execute("SELECT source_hash, translated_text, provider FROM thought_translations").fetchall()
            check_con.close()
            self.assertEqual(str(mode).lower(), "wal")
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0][1], "在线翻译结果。")

            translator2 = AsyncThoughtTranslator(cache_db_path=own_db, env={})
            try:
                self.assertEqual(translator2.lookup_cached("Checking async translation persistence."), "在线翻译结果。")
            finally:
                translator2.close()

    async def test_provider_priority_openai_then_google_proxy_bypass_then_mymemory(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)

            # Case 1: OpenAI preferred when env configured
            openai_calls: list[tuple[str, dict[str, Any]]] = []

            def openai_http(
                url: str,
                method: str,
                headers: dict[str, str],
                data: bytes | None,
                timeout: float,
                bypass_proxy: bool,
            ) -> tuple[int, str]:
                body = json.loads(data.decode("utf-8")) if data else {}
                openai_calls.append((url, body))
                return 200, json.dumps(
                    {"choices": [{"message": {"content": "使用 OpenAI 翻译 `runner.py`。"}}]}
                )

            t_openai = AsyncThoughtTranslator(
                cache_db_path=root / "oa.db",
                http_fn=openai_http,
                env={
                    "AGY_THOUGHT_OPENAI_BASE_URL": "https://api.example.com/v1",
                    "AGY_THOUGHT_OPENAI_API_KEY": "sk-test-123",
                    "AGY_THOUGHT_OPENAI_MODEL": "gpt-4o-mini",
                },
            )
            try:
                done = asyncio.Event()
                got: list[tuple[str | None, bool]] = []

                def on_done(_cid: str, _idx: int, zh: str | None, err: bool) -> None:
                    got.append((zh, err))
                    done.set()

                t_openai.on_translated = on_done
                t_openai.enqueue("c-1", 0, "Inspect `runner.py` now.")
                await asyncio.wait_for(done.wait(), timeout=3.0)
                self.assertEqual(got, [("使用 OpenAI 翻译 `runner.py`。", False)])
                self.assertEqual(openai_calls[0][0], "https://api.example.com/v1/chat/completions")
                self.assertEqual(openai_calls[0][1]["model"], "gpt-4o-mini")
            finally:
                t_openai.close()

            # Case 2: OpenAI fails -> clients5 proxy fails -> clients5 direct succeeds & preserves code
            attempts: list[tuple[str, bool]] = []

            def fallback_to_direct_google(
                url: str,
                method: str,
                headers: dict[str, str],
                data: bytes | None,
                timeout: float,
                bypass_proxy: bool,
            ) -> tuple[int, str]:
                attempts.append((url, bypass_proxy))
                if "api.example.com" in url:
                    return 500, '{"error": "upstream down"}'
                if "clients5.google.com" in url and not bypass_proxy:
                    raise OSError("proxy refused")
                if "clients5.google.com" in url and bypass_proxy:
                    return 200, json.dumps([["直连翻译 __AGY0__ 完成。"]])
                return 500, "unexpected"

            t_fb1 = AsyncThoughtTranslator(
                cache_db_path=root / "fb1.db",
                http_fn=fallback_to_direct_google,
                env={
                    "AGY_THOUGHT_OPENAI_BASE_URL": "https://api.example.com/v1",
                    "AGY_THOUGHT_OPENAI_API_KEY": "sk-test",
                },
            )
            try:
                done = asyncio.Event()
                got = []

                def on_done1(_cid: str, _idx: int, zh: str | None, err: bool) -> None:
                    got.append((zh, err))
                    done.set()

                t_fb1.on_translated = on_done1
                t_fb1.enqueue("c-1", 1, "Inspect `bridge/runner.py` cleanly.")
                await asyncio.wait_for(done.wait(), timeout=3.0)
                self.assertEqual(got[0][1], False)
                self.assertIn("`bridge/runner.py`", got[0][0] or "")
                self.assertTrue(any("clients5.google.com" in u and bp for u, bp in attempts))
            finally:
                t_fb1.close()

            # Case 3: clients5 fails both -> googleapis single fails -> MyMemory succeeds
            chain: list[str] = []

            def fallback_to_mymemory(
                url: str,
                method: str,
                headers: dict[str, str],
                data: bytes | None,
                timeout: float,
                bypass_proxy: bool,
            ) -> tuple[int, str]:
                chain.append(url)
                if "mymemory.translated.net" in url:
                    return 200, json.dumps(
                        {"responseStatus": 200, "responseData": {"translatedText": "MyMemory 译文"}}
                    )
                raise OSError("google unreachable")

            t_fb2 = AsyncThoughtTranslator(
                cache_db_path=root / "fb2.db",
                http_fn=fallback_to_mymemory,
                env={},
            )
            try:
                done = asyncio.Event()
                got = []

                def on_done2(_cid: str, _idx: int, zh: str | None, err: bool) -> None:
                    got.append((zh, err))
                    done.set()

                t_fb2.on_translated = on_done2
                t_fb2.enqueue("c-1", 2, "Testing full fallback chain.")
                await asyncio.wait_for(done.wait(), timeout=3.0)
                self.assertEqual(got, [("MyMemory 译文", False)])
                self.assertTrue(any("clients5.google.com" in u for u in chain))
                self.assertTrue(any("translate.googleapis.com" in u for u in chain))
                self.assertTrue(any("mymemory.translated.net" in u for u in chain))
            finally:
                t_fb2.close()

    async def test_dedup_lifo_concurrency_cap_and_failure_cooldown(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            active = 0
            peak = 0
            order: list[str] = []
            fail_mode = True
            now_val = 100.0

            def fake_http(
                url: str,
                method: str,
                headers: dict[str, str],
                data: bytes | None,
                timeout: float,
                bypass_proxy: bool,
            ) -> tuple[int, str]:
                import time

                nonlocal active, peak
                active += 1
                peak = max(peak, active)
                try:
                    time.sleep(0.03)
                    if fail_mode:
                        raise OSError("network fail")
                    order.append(url)
                    return 200, json.dumps([["翻译:" + url[-1:]]])
                finally:
                    active -= 1

            completed: list[tuple[str, int, str | None, bool]] = []
            all_done = asyncio.Event()
            expected_callbacks = 0

            def on_done(cid: str, idx: int, zh: str | None, err: bool) -> None:
                completed.append((cid, idx, zh, err))
                if len(completed) >= expected_callbacks:
                    all_done.set()

            translator = AsyncThoughtTranslator(
                cache_db_path=root / "sched.db",
                http_fn=fake_http,
                on_translated=on_done,
                env={},
                cooldown_sec=30.0,
                now_monotonic=lambda: now_val,
            )
            try:
                # Failure cooldown test
                expected_callbacks = 1
                self.assertTrue(translator.enqueue("c-1", 0, "Failing thought"))
                await asyncio.wait_for(all_done.wait(), timeout=3.0)
                self.assertEqual(completed[0], ("c-1", 0, None, True))

                # Within 30s cooldown: refused unless force=True
                self.assertFalse(translator.enqueue("c-1", 0, "Failing thought"))

                # Force=True bypasses cooldown
                fail_mode = False
                completed.clear()
                all_done.clear()
                expected_callbacks = 1
                self.assertTrue(translator.enqueue("c-1", 0, "Failing thought", force=True))
                await asyncio.wait_for(all_done.wait(), timeout=3.0)
                self.assertFalse(completed[0][3])

                # Concurrency cap (<=3), dedup, and LIFO check
                completed.clear()
                all_done.clear()
                order.clear()
                expected_callbacks = 7  # 6 distinct + 1 duplicate subscriber
                self.assertTrue(translator.enqueue("c-1", 1, "Thought A"))
                self.assertTrue(translator.enqueue("c-1", 2, "Thought B"))
                self.assertTrue(translator.enqueue("c-1", 3, "Thought C"))
                self.assertTrue(translator.enqueue("c-1", 4, "Thought D"))
                self.assertTrue(translator.enqueue("c-1", 5, "Thought E"))
                self.assertTrue(translator.enqueue("c-1", 6, "Thought F"))
                # Duplicate of Thought A must return False (deduped) yet still notify subscriber
                self.assertFalse(translator.enqueue("c-2", 99, "Thought A"))

                await asyncio.wait_for(all_done.wait(), timeout=5.0)
                self.assertLessEqual(peak, 3)
                # Both subscribers of Thought A receive callback
                sub_indices = {(cid, idx) for cid, idx, _zh, _err in completed}
                self.assertIn(("c-1", 1), sub_indices)
                self.assertIn(("c-2", 99), sub_indices)
                # LIFO: newest step 6 ("Thought F") starts before oldest step 1 ("Thought A")
                first_f = next(i for i, (_c, idx, _z, _e) in enumerate(completed) if idx == 6)
                first_a = next(i for i, (_c, idx, _z, _e) in enumerate(completed) if idx == 1)
                self.assertLess(first_f, first_a)
            finally:
                translator.close()


if __name__ == "__main__":
    unittest.main()
