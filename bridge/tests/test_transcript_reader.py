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


if __name__ == "__main__":
    unittest.main()
