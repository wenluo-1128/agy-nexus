"""Offline unit tests for transcript_reader: JSONL parsing, metadata stripping, subagents, artifacts, thought cache."""

from __future__ import annotations

import hashlib
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

from _test_helpers import BRIDGE_DIR  # noqa: F401

try:
    from agy_bridge.transcript_reader import (
        ThoughtTranslationCache,
        TranscriptReader,
        strip_user_request_tags,
    )

    IMPORT_ERROR = None
except ImportError as exc:  # pragma: no cover - expected during RED phase
    IMPORT_ERROR = exc


class TranscriptReaderTests(unittest.TestCase):
    def setUp(self) -> None:
        if IMPORT_ERROR is not None:
            self.fail(f"agy_bridge.transcript_reader not implemented yet: {IMPORT_ERROR}")

    def test_strip_user_request_and_additional_metadata(self) -> None:
        raw = (
            "<USER_REQUEST>\n帮我写一个 Python 单元测试\n第二行需求\n</USER_REQUEST>\n"
            "<ADDITIONAL_METADATA>\nCurrent time: 2026-12-15\nActive file: foo.py\n</ADDITIONAL_METADATA>"
        )
        self.assertEqual(strip_user_request_tags(raw), "帮我写一个 Python 单元测试\n第二行需求")

        plain = "普通对话文本"
        self.assertEqual(strip_user_request_tags(plain), "普通对话文本")

    def test_read_transcript_full_jsonl_with_thought_cache_and_incremental_filter(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            brain_dir = root / "brain"
            cid = "conv-alpha"
            log_dir = brain_dir / cid / ".system_generated" / "logs"
            log_dir.mkdir(parents=True)

            thinking_en = "Let me inspect the repository structure carefully."
            src_hash = hashlib.sha256(thinking_en.encode("utf-8")).hexdigest()

            # Build realistic thought-translator SQLite cache
            cache_db = root / "cache.db"
            con = sqlite3.connect(str(cache_db))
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
            con.execute(
                "INSERT INTO translations VALUES (?, ?, ?, ?, ?)",
                ("k1", "prov", src_hash, "让我仔细检查一下仓库结构。", 1700000000.0),
            )
            con.commit()
            con.close()

            lines = [
                json.dumps(
                    {
                        "step_index": 0,
                        "source": "USER",
                        "type": "USER_INPUT",
                        "status": "DONE",
                        "created_at": "2026-12-15T10:00:00Z",
                        "content": "<USER_REQUEST>\nCheck tests\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>",
                    }
                ),
                json.dumps(
                    {
                        "step_index": 1,
                        "source": "MODEL",
                        "type": "PLANNER_RESPONSE",
                        "status": "DONE",
                        "created_at": "2026-12-15T10:00:05Z",
                        "model": "gemini-4-neon-high",
                        "content": "Checking now.",
                        "thinking": thinking_en,
                        "tool_calls": [{"name": "run_command", "args": {"CommandLine": "pytest"}}],
                        "input_tokens": 1200,
                        "output_tokens": 350,
                        "cache_read_tokens": 800,
                    }
                ),
                json.dumps(
                    {
                        "step_index": 2,
                        "source": "MODEL",
                        "type": "GENERIC",
                        "status": "DONE",
                        "created_at": "2026-12-15T10:00:08Z",
                        "exit_code": 0,
                        "content": "All tests passed",
                    }
                ),
                "{corrupted trailing partial line",  # must not crash!
            ]
            (log_dir / "transcript_full.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")

            reader = TranscriptReader(
                brain_dir=brain_dir,
                summaries_db_path=root / "missing_summaries.db",
                thought_cache=ThoughtTranslationCache(cache_db),
            )
            result = reader.read_transcript(cid)
            steps = result["steps"]
            self.assertEqual(len(steps), 3)
            self.assertEqual(steps[0]["content"], "Check tests")
            self.assertEqual(steps[1]["thinking"], thinking_en)
            self.assertEqual(steps[1]["thinkingZh"], "让我仔细检查一下仓库结构。")
            self.assertEqual(steps[1]["toolCalls"][0]["name"], "run_command")
            self.assertEqual(steps[1]["tokens"], {"input": 1200, "output": 350, "cacheRead": 800})
            self.assertEqual(steps[2]["exitCode"], 0)
            self.assertEqual(result["tokens"], {"input": 1200, "output": 350, "cacheRead": 800})

            # Incremental filter
            delta = reader.read_transcript(cid, since_step_index=1)
            self.assertEqual([s["stepIndex"] for s in delta["steps"]], [2])
            self.assertEqual(delta["tokens"], {"input": 1200, "output": 350, "cacheRead": 800})

    def test_read_transcript_without_step_index_computes_last_step_index(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            brain_dir = Path(tmp) / "brain"
            cid = "conv-no-idx"
            logs_dir = brain_dir / cid / ".system_generated" / "logs"
            logs_dir.mkdir(parents=True)
            lines = [
                json.dumps({"type": "USER_INPUT", "user_request": "First"}),
                json.dumps({"type": "PLANNER_RESPONSE", "content": "Second"}),
                json.dumps({"type": "PLANNER_RESPONSE", "content": "Third"}),
            ]
            (logs_dir / "transcript_full.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")

            reader = TranscriptReader(brain_dir=brain_dir)
            full = reader.read_transcript(cid)
            self.assertEqual(full["lastStepIndex"], 2)
            delta = reader.read_transcript(cid, since_step_index=1)
            self.assertEqual([s["stepIndex"] for s in delta["steps"]], [2])

    def test_thought_cache_missing_db_never_crashes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cache = ThoughtTranslationCache(Path(tmp) / "does-not-exist.db")
            self.assertIsNone(cache.lookup("some thinking"))

    def test_artifacts_listing_excludes_internal_and_scratch_dirs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            brain_dir = Path(tmp) / "brain"
            conv_dir = brain_dir / "conv-art"
            (conv_dir / ".system_generated" / "logs").mkdir(parents=True)
            (conv_dir / "scratch").mkdir(parents=True)

            (conv_dir / "report.md").write_text("# Report", encoding="utf-8")
            (conv_dir / "preview.png").write_bytes(b"\x89PNG\r\n")
            (conv_dir / "ignore.tmp").write_text("ignored", encoding="utf-8")
            (conv_dir / ".system_generated" / "internal.md").write_text("hidden", encoding="utf-8")
            (conv_dir / "scratch" / "draft.md").write_text("scratch", encoding="utf-8")

            reader = TranscriptReader(brain_dir=brain_dir)
            arts = reader.list_artifacts("conv-art")
            names = [a["name"] for a in arts]
            self.assertEqual(sorted(names), ["preview.png", "report.md"])
            by_name = {a["name"]: a for a in arts}
            self.assertEqual(by_name["report.md"]["kind"], "markdown")
            self.assertEqual(by_name["preview.png"]["kind"], "image")

    def test_subagent_tree_from_summaries_db_supports_nested_children(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "conversation_summaries.db"
            con = sqlite3.connect(str(db_path))
            con.execute(
                """
                CREATE TABLE conversation_parents (
                    conversation_id TEXT PRIMARY KEY,
                    parent_id TEXT NOT NULL
                )
                """
            )
            con.execute(
                """
                CREATE TABLE conversation_summaries (
                    conversation_id TEXT PRIMARY KEY,
                    title TEXT NOT NULL DEFAULT '',
                    step_count INTEGER NOT NULL DEFAULT 0,
                    last_modified_time TEXT NOT NULL DEFAULT '',
                    status TEXT NOT NULL DEFAULT '',
                    agent_name TEXT NOT NULL DEFAULT '',
                    parent_conversation_id TEXT NOT NULL DEFAULT '',
                    not_fully_idle INTEGER NOT NULL DEFAULT 0
                )
                """
            )
            con.execute("INSERT INTO conversation_parents VALUES ('child-1', 'root-1')")
            con.execute("INSERT INTO conversation_parents VALUES ('grandchild-1', 'child-1')")
            con.execute(
                "INSERT INTO conversation_summaries VALUES ('child-1', 'Build Bridge', 14, '2026-12-15T11:00:00Z', 'RUNNING', 'Bridge Builder', 'root-1', 1)"
            )
            con.execute(
                "INSERT INTO conversation_summaries VALUES ('grandchild-1', 'Write Tests', 6, '2026-12-15T11:02:00Z', 'IDLE', 'Tester', 'child-1', 0)"
            )
            con.commit()
            con.close()

            reader = TranscriptReader(brain_dir=root / "brain", summaries_db_path=db_path)
            subs = reader.get_subagents_from_db("root-1")
            ids = [s["id"] for s in subs]
            self.assertIn("child-1", ids)
            self.assertIn("grandchild-1", ids)
            by_id = {s["id"]: s for s in subs}
            self.assertEqual(by_id["child-1"]["runState"], "RUN_STATE_RUNNING")
            self.assertEqual(by_id["child-1"]["role"], "Bridge Builder")
            self.assertEqual(by_id["child-1"]["stepCount"], 14)

            counts = reader.get_child_counts()
            self.assertEqual(counts["root-1"], 1)
            self.assertEqual(counts["child-1"], 1)

    def test_safe_conv_dir_and_sql_identifier_guard(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            brain_dir = root / "brain"
            brain_dir.mkdir()
            reader = TranscriptReader(brain_dir=brain_dir)
            for bad_cid in (".", "..", "a", "conv:stream", "CON", "NUL", "conv ", "conv."):
                self.assertIsNone(reader._safe_conv_dir(bad_cid), f"Should reject cid {bad_cid}")
            self.assertIsNotNone(reader._safe_conv_dir("conv-valid-123"))

            # Malicious table name with quotes/SQL injection skipped cleanly in fallback
            db_path = root / "evil.db"
            con = sqlite3.connect(str(db_path))
            con.execute('CREATE TABLE "bad;DROP TABLE x" (source_text TEXT, translated_text TEXT)')
            con.execute('INSERT INTO "bad;DROP TABLE x" VALUES (?, ?)', ("hello", "你好"))
            con.commit()
            con.close()
            cache = ThoughtTranslationCache(db_path)
            self.assertIsNone(cache.lookup("hello"))

    def test_incremental_byte_offset_half_line_shrink_mtime_rollback_and_lru_24(self) -> None:
        import os

        with tempfile.TemporaryDirectory() as tmp:
            brain_dir = Path(tmp) / "brain"
            cid = "conv-inc"
            logs_dir = brain_dir / cid / ".system_generated" / "logs"
            logs_dir.mkdir(parents=True)
            log_file = logs_dir / "transcript_full.jsonl"

            line0 = json.dumps({"step_index": 0, "type": "USER_INPUT", "content": "one", "input_tokens": 10})
            line1 = json.dumps({"step_index": 1, "type": "PLANNER_RESPONSE", "content": "two", "output_tokens": 20})
            log_file.write_bytes((line0 + "\n").encode("utf-8"))

            reader = TranscriptReader(brain_dir=brain_dir)
            r0 = reader.read_transcript(cid)
            self.assertEqual([s["stepIndex"] for s in r0["steps"]], [0])
            self.assertEqual(r0["totalSteps"], 1)
            self.assertFalse(r0["hasMore"])
            self.assertEqual(r0["oldestStepIndex"], 0)

            # Append half-line JSON without trailing newline: byte_offset must NOT advance
            with log_file.open("ab") as fh:
                fh.write(b'{"step_index": 1, "type": "PLANNER_RESPONSE", "con')
            r_half = reader.read_transcript(cid)
            self.assertEqual([s["stepIndex"] for s in r_half["steps"]], [0])
            saved_offset = reader._transcript_cache[cid].byte_offset
            self.assertEqual(saved_offset, len((line0 + "\n").encode("utf-8")))

            # Complete the half-line + newline: must resume from saved_offset without losing step 1
            with log_file.open("ab") as fh:
                fh.write(b'tent": "two", "output_tokens": 20}\n')
            r_full = reader.read_transcript(cid)
            self.assertEqual([s["stepIndex"] for s in r_full["steps"]], [0, 1])
            self.assertEqual(r_full["steps"][1]["content"], "two")
            self.assertEqual(r_full["tokens"], {"input": 10, "output": 20, "cacheRead": 0})

            # Shrink file -> resets from 0
            new_line = json.dumps({"step_index": 0, "type": "USER_INPUT", "content": "reset"}) + "\n"
            log_file.write_text(new_line, encoding="utf-8")
            r_shrink = reader.read_transcript(cid)
            self.assertEqual(len(r_shrink["steps"]), 1)
            self.assertEqual(r_shrink["steps"][0]["content"], "reset")

            # mtime rollback with larger size -> resets from 0
            st = log_file.stat()
            replaced = (
                json.dumps({"step_index": 0, "type": "USER_INPUT", "content": "rolled-back-0"}) + "\n"
                + json.dumps({"step_index": 1, "type": "PLANNER_RESPONSE", "content": "rolled-back-1"}) + "\n"
            )
            log_file.write_text(replaced, encoding="utf-8")
            older_ns = max(1_000_000_000, st.st_mtime_ns - 10_000_000_000)
            os.utime(log_file, ns=(older_ns, older_ns))
            r_rb = reader.read_transcript(cid)
            self.assertEqual([s["content"] for s in r_rb["steps"]], ["rolled-back-0", "rolled-back-1"])

            # LRU eviction cap = 24
            for i in range(25):
                sub_cid = f"conv-lru-{i:02d}"
                sub_dir = brain_dir / sub_cid / ".system_generated" / "logs"
                sub_dir.mkdir(parents=True)
                (sub_dir / "transcript_full.jsonl").write_text(
                    json.dumps({"step_index": 0, "content": sub_cid}) + "\n", encoding="utf-8"
                )
                reader.read_transcript(sub_cid)
            self.assertLessEqual(len(reader._transcript_cache), 24)
            self.assertNotIn(cid, reader._transcript_cache)
            self.assertNotIn("conv-lru-00", reader._transcript_cache)
            self.assertIn("conv-lru-24", reader._transcript_cache)

    def test_pagination_limit_and_before_step_index_and_tool_truncation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            brain_dir = Path(tmp) / "brain"
            cid = "conv-page"
            logs_dir = brain_dir / cid / ".system_generated" / "logs"
            logs_dir.mkdir(parents=True)

            big_output = "X" * 6500
            big_result = "Y" * 7000
            big_args_str = "Z" * 6200
            lines = [
                json.dumps({"step_index": i, "type": "PLANNER_RESPONSE", "content": f"step-{i}"})
                for i in range(4)
            ]
            lines.append(
                json.dumps(
                    {
                        "step_index": 4,
                        "type": "PLANNER_RESPONSE",
                        "content": "step-4",
                        "tool_calls": [
                            {
                                "name": "run_command",
                                "output": big_output,
                                "result": big_result,
                                "args": {"CommandLine": big_args_str, "note": "short"},
                            },
                            {
                                "name": "raw_args_tool",
                                "args": big_args_str,
                            },
                        ],
                    }
                )
            )
            (logs_dir / "transcript_full.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")

            reader = TranscriptReader(brain_dir=brain_dir)

            # Backward compatible full read
            full = reader.read_transcript(cid)
            self.assertEqual(len(full["steps"]), 5)
            self.assertEqual(full["totalSteps"], 5)
            self.assertFalse(full["hasMore"])
            self.assertEqual(full["oldestStepIndex"], 0)

            # Tail limit=2
            tail2 = reader.read_transcript(cid, limit=2)
            self.assertEqual([s["stepIndex"] for s in tail2["steps"]], [3, 4])
            self.assertEqual(tail2["totalSteps"], 5)
            self.assertTrue(tail2["hasMore"])
            self.assertEqual(tail2["oldestStepIndex"], 3)

            # Tool calls truncation check on step 4
            tc0 = tail2["steps"][1]["toolCalls"][0]
            self.assertEqual(tc0["output"], "X" * 6000 + "\n...[已截断]")
            self.assertEqual(tc0["result"], "Y" * 6000 + "\n...[已截断]")
            self.assertEqual(tc0["args"]["CommandLine"], "Z" * 6000 + "\n...[已截断]")
            self.assertEqual(tc0["args"]["note"], "short")
            tc1 = tail2["steps"][1]["toolCalls"][1]
            self.assertEqual(tc1["args"], "Z" * 6000 + "\n...[已截断]")

            # Backward pagination: before_step_index=3, limit=2 -> [1, 2], hasMore=True
            prev2 = reader.read_transcript(cid, before_step_index=3, limit=2)
            self.assertEqual([s["stepIndex"] for s in prev2["steps"]], [1, 2])
            self.assertTrue(prev2["hasMore"])
            self.assertEqual(prev2["oldestStepIndex"], 1)

            # Final page: before_step_index=1, limit=2 -> [0], hasMore=False
            first = reader.read_transcript(cid, before_step_index=1, limit=2)
            self.assertEqual([s["stepIndex"] for s in first["steps"]], [0])
            self.assertFalse(first["hasMore"])
            self.assertEqual(first["oldestStepIndex"], 0)

    def test_sqlite_mtime_cache_and_batch_lookup_optimization(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cache_db = root / "cache.db"
            con = sqlite3.connect(str(cache_db))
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
            t1, t2 = "First thought", "Second thought"
            h1 = hashlib.sha256(t1.encode("utf-8")).hexdigest()
            h2 = hashlib.sha256(t2.encode("utf-8")).hexdigest()
            con.execute("INSERT INTO translations VALUES ('k1', 'p', ?, '思考一', 1.0)", (h1,))
            con.execute("INSERT INTO translations VALUES ('k2', 'p', ?, '思考二', 2.0)", (h2,))
            con.commit()
            con.close()

            open_count = 0
            orig_connect = sqlite3.connect

            class CountingThoughtCache(ThoughtTranslationCache):
                pass

            from unittest.mock import patch

            def counting_connect(*args, **kwargs):
                nonlocal open_count
                open_count += 1
                return orig_connect(*args, **kwargs)

            tc = CountingThoughtCache(cache_db)
            with patch("agy_bridge.transcript_reader.sqlite3.connect", side_effect=counting_connect):
                res1 = tc.lookup_many([t1, t2, "missing"])
                self.assertEqual(res1, {t1: "思考一", t2: "思考二"})
                self.assertEqual(open_count, 1)  # single connection + batch query

                # Repeated lookup with unchanged DB/WAL hits memory cache -> 0 sqlite connects!
                res2 = tc.lookup_many([t1, t2, "missing"])
                self.assertEqual(res2, {t1: "思考一", t2: "思考二"})
                self.assertEqual(open_count, 1)

            # Modify DB -> cache invalidates and picks up new entry
            t3 = "Third thought"
            h3 = hashlib.sha256(t3.encode("utf-8")).hexdigest()
            con = sqlite3.connect(str(cache_db))
            con.execute("INSERT INTO translations VALUES ('k3', 'p', ?, '思考三', 3.0)", (h3,))
            con.commit()
            con.close()
            res3 = tc.lookup_many([t1, t3])
            self.assertEqual(res3, {t1: "思考一", t3: "思考三"})

            # Summaries DB snapshot cache test
            sum_db = root / "summaries.db"
            scon = sqlite3.connect(str(sum_db))
            scon.execute("CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL)")
            scon.execute(
                """
                CREATE TABLE conversation_summaries (
                    conversation_id TEXT PRIMARY KEY,
                    title TEXT NOT NULL DEFAULT '',
                    step_count INTEGER NOT NULL DEFAULT 0,
                    last_modified_time TEXT NOT NULL DEFAULT '',
                    status TEXT NOT NULL DEFAULT '',
                    agent_name TEXT NOT NULL DEFAULT '',
                    parent_conversation_id TEXT NOT NULL DEFAULT '',
                    not_fully_idle INTEGER NOT NULL DEFAULT 0
                )
                """
            )
            scon.execute("INSERT INTO conversation_parents VALUES ('c-child', 'c-root')")
            scon.execute(
                "INSERT INTO conversation_summaries VALUES ('c-child', 'Child', 3, '2026-12-16T00:00:00Z', 'RUNNING', 'Worker', 'c-root', 1)"
            )
            scon.commit()
            scon.close()

            reader = TranscriptReader(brain_dir=root / "brain", summaries_db_path=sum_db)
            sum_opens = 0

            def counting_sum_connect(*args, **kwargs):
                nonlocal sum_opens
                sum_opens += 1
                return orig_connect(*args, **kwargs)

            with patch("agy_bridge.transcript_reader.sqlite3.connect", side_effect=counting_sum_connect):
                self.assertEqual(reader.get_child_counts(), {"c-root": 1})
                self.assertEqual(len(reader.get_subagents_from_db("c-root")), 1)
                self.assertEqual(reader.get_child_counts(), {"c-root": 1})
                self.assertEqual(sum_opens, 1)  # snapshot cached across both methods!


if __name__ == "__main__":
    unittest.main()
