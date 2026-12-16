"""Offline unit tests for antigravity_api: ConversationService, agentapi CLI, and ProjectRegistry."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from _test_helpers import BRIDGE_DIR  # noqa: F401

try:
    from agy_bridge.antigravity_api import (
        AgentApiClient,
        AntigravityError,
        ConversationServiceClient,
        ProjectRegistry,
        decode_file_uri,
        format_prompt_for_mode,
        normalize_conversation,
    )

    IMPORT_ERROR = None
except ImportError as exc:  # pragma: no cover - expected during RED phase
    IMPORT_ERROR = exc


class AntigravityApiTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        if IMPORT_ERROR is not None:
            self.fail(f"agy_bridge.antigravity_api not implemented yet: {IMPORT_ERROR}")

    def test_decode_file_uri_windows_and_unicode(self) -> None:
        self.assertEqual(
            decode_file_uri("file:///c%3A/workspace/demo"),
            "c:/workspace/demo",
        )
        self.assertEqual(
            decode_file_uri("file:///c%3A/workspace/projects/%E4%B8%AD%E6%96%87/%E7%A4%BA%E4%BE%8B-v1"),
            "c:/workspace/projects/中文/示例-v1",
        )
        self.assertEqual(decode_file_uri(""), "")

    def test_project_registry_reads_and_filters_internal_projects(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            proj_dir = Path(tmp)
            # Normal folder project
            (proj_dir / "p1.json").write_text(
                json.dumps(
                    {
                        "id": "proj-1",
                        "name": "alpha-demo",
                        "projectResources": {
                            "resources": [{"folderUri": "file:///c%3A/workspace/demo"}]
                        },
                    }
                ),
                encoding="utf-8",
            )
            # Git folder project
            (proj_dir / "p2.json").write_text(
                json.dumps(
                    {
                        "id": "proj-2",
                        "name": "beta-demo",
                        "projectResources": {
                            "resources": [
                                {
                                    "gitFolder": {
                                        "folderUri": "file:///c%3A/workspace/beta-demo",
                                        "defaultBranch": "main",
                                    }
                                }
                            ]
                        },
                    }
                ),
                encoding="utf-8",
            )
            # Internal CLI project - must be filtered out
            (proj_dir / "cli.json").write_text(
                json.dumps({"id": "default-cli-project", "name": "CLI"}),
                encoding="utf-8",
            )
            # Sidecar project - must be filtered out
            (proj_dir / "sidecar.json").write_text(
                json.dumps({"id": "swarm-proj", "name": "swarm", "sidecar": {"name": "swarm_board"}}),
                encoding="utf-8",
            )
            # Corrupted JSON - must be ignored gracefully
            (proj_dir / "broken.json").write_text("{not valid json", encoding="utf-8")

            registry = ProjectRegistry(proj_dir)
            projects = registry.list_projects()
            ids = [p["id"] for p in projects]
            self.assertEqual(ids, ["proj-1", "proj-2"])
            by_id = {p["id"]: p for p in projects}
            self.assertEqual(by_id["proj-1"]["folderPath"], "c:/workspace/demo")
            self.assertFalse(by_id["proj-1"]["isGit"])
            self.assertEqual(by_id["proj-2"]["folderPath"], "c:/workspace/beta-demo")
            self.assertTrue(by_id["proj-2"]["isGit"])

    async def test_conversation_service_headers_endpoint_and_payloads(self) -> None:
        calls: list[tuple[str, dict, dict]] = []

        def fake_post(url: str, headers: dict, body: dict, timeout: float) -> tuple[int, dict]:
            calls.append((url, headers, body))
            if url.endswith("/ListConversations"):
                return 200, {
                    "conversations": [
                        {
                            "id": "conv-1",
                            "metadata": {
                                "projectId": "proj-1",
                                "createTime": "2026-12-15T10:00:00Z",
                                "tags": ["agy-nexus", "fleet:fleet-abc", "role:backend"],
                            },
                            "annotations": {"title": "API Build", "pinned": True, "starred": False, "archived": False},
                            "state": {
                                "summary": "Fallback summary",
                                "runState": "RUN_STATE_RUNNING",
                                "updateTime": "2026-12-15T10:05:00Z",
                            },
                        }
                    ],
                    "nextPageToken": "",
                }
            if url.endswith("/CreateConversation"):
                return 200, {"conversation": {"id": "conv-new", "metadata": {"projectId": body.get("projectId", "")}}}
            if url.endswith("/UpdateConversation"):
                return 200, {"id": body["conversationId"], "annotations": body["annotations"]}
            if url.endswith("/DeleteConversation"):
                return 200, {}
            return 404, {"code": "not_found", "message": "unknown"}

        client = ConversationServiceClient(
            ls_address="localhost:16305",
            csrf_token="csrf-secret-xyz",
            http_post=fake_post,
        )

        res = await client.list_conversations(page_size=25, include_archived=False, project_id="proj-1")
        self.assertEqual(len(res["conversations"]), 1)
        url, headers, body = calls[0]
        self.assertEqual(url, "http://localhost:16305/product.v1.ConversationService/ListConversations")
        self.assertEqual(headers["Content-Type"], "application/json")
        self.assertEqual(headers["Connect-Protocol-Version"], "1")
        self.assertEqual(headers["x-antigravity-csrf-token"], "csrf-secret-xyz")
        self.assertEqual(body, {"pageSize": 25, "includeArchived": False, "projectId": "proj-1"})

        norm = normalize_conversation(res["conversations"][0], project_map={"proj-1": "demo"}, child_counts={"conv-1": 2})
        self.assertEqual(norm["id"], "conv-1")
        self.assertEqual(norm["projectName"], "demo")
        self.assertEqual(norm["title"], "API Build")
        self.assertEqual(norm["runState"], "RUN_STATE_RUNNING")
        self.assertEqual(norm["childCount"], 2)
        self.assertEqual(norm["fleetId"], "fleet-abc")
        self.assertEqual(norm["role"], "backend")
        self.assertTrue(norm["pinned"])

        created = await client.create_conversation(
            project_id="proj-1",
            title="New Task",
            model="pro",
            tags=["agy-nexus"],
            prompt=[{"text": "Hello"}],
        )
        self.assertEqual(created["id"], "conv-new")
        self.assertEqual(calls[1][2]["prompt"], [{"text": "Hello"}])

        updated = await client.update_conversation("conv-1", {"pinned": False})
        self.assertEqual(updated["id"], "conv-1")

        await client.delete_conversation("conv-1")
        self.assertEqual(calls[3][2], {"conversationId": "conv-1"})

    async def test_conversation_service_raises_structured_error_on_http_failure(self) -> None:
        def failing_post(url: str, headers: dict, body: dict, timeout: float) -> tuple[int, dict]:
            return 500, {"code": "internal", "message": "server exploded"}

        client = ConversationServiceClient(
            ls_address="localhost:16305",
            csrf_token="tok",
            http_post=failing_post,
        )
        with self.assertRaises(AntigravityError) as ctx:
            await client.get_conversation("conv-missing")
        self.assertIn("server exploded", ctx.exception.message)

    def test_format_prompt_for_mode(self) -> None:
        self.assertEqual(format_prompt_for_mode("fix bug", "normal"), "fix bug")
        self.assertEqual(format_prompt_for_mode("build app", "swarm"), "/swarm build app")
        self.assertEqual(format_prompt_for_mode("/swarm already", "swarm"), "/swarm already")
        tw = format_prompt_for_mode("audit repo", "teamwork")
        self.assertIn("子智能体", tw)
        self.assertIn("audit repo", tw)

    async def test_agentapi_builds_language_server_and_direct_args(self) -> None:
        recorded: list[tuple[list[str], dict]] = []

        async def fake_runner(cmd: list[str], env: dict, timeout: float) -> tuple[int, str, str]:
            recorded.append((cmd, env))
            return 0, '{"ok": true}', ""

        # Case 1: ANTIGRAVITY_AGENTAPI_EXE ends with language_server.exe
        api_ls = AgentApiClient(
            agentapi_exe=r"C:\App\resources\bin\language_server.exe",
            ls_address="localhost:16305",
            csrf_token="csrf-1",
            command_runner=fake_runner,
        )
        res = await api_ls.send_message(
            conversation_id="cid-123",
            content="Please continue",
            model="gemini-4-neon-high",
        )
        self.assertEqual(res["ok"], True)
        self.assertEqual(res["method"], "agentapi")
        self.assertEqual(
            recorded[0][0],
            [
                r"C:\App\resources\bin\language_server.exe",
                "agentapi",
                "send-message",
                "--as-user",
                "--model=gemini-4-neon-high",
                "cid-123",
                "Please continue",
            ],
        )
        self.assertEqual(recorded[0][1]["ANTIGRAVITY_LS_ADDRESS"], "localhost:16305")
        self.assertEqual(recorded[0][1]["ANTIGRAVITY_CSRF_TOKEN"], "csrf-1")

        # Case 2: direct agentapi binary without model
        api_direct = AgentApiClient(
            agentapi_exe=r"C:\Tools\agentapi.exe",
            ls_address="localhost:16305",
            csrf_token="csrf-1",
            command_runner=fake_runner,
        )
        await api_direct.send_message(
            conversation_id="cid-456",
            content="Check attachment",
            attachments=[{"name": "spec.md", "path": "docs/spec.md"}],
        )
        self.assertEqual(
            recorded[1][0][:4],
            [r"C:\Tools\agentapi.exe", "send-message", "--as-user", "cid-456"],
        )
        self.assertIn("docs/spec.md", recorded[1][0][4])

    async def test_agentapi_error_propagates_stderr(self) -> None:
        async def fail_runner(cmd: list[str], env: dict, timeout: float) -> tuple[int, str, str]:
            return 1, "", "conversation not found"

        api = AgentApiClient(
            agentapi_exe="agentapi",
            ls_address="localhost:16305",
            csrf_token="csrf-1",
            command_runner=fail_runner,
        )
        with self.assertRaises(AntigravityError) as ctx:
            await api.send_message("bad-cid", "hi")
        self.assertEqual(ctx.exception.code, "AGENTAPI_ERROR")
        self.assertIn("conversation not found", ctx.exception.message)

    async def test_hardened_subprocess_validation_env_scrubbing_and_loopback_enforcement(self) -> None:
        import os

        # 1. Loopback-only ls_address blocks SSRF hosts
        for bad_addr in ("evil.com:16305", "169.254.169.254:80", "127.0.0.1@evil.com:80", "localhost/admin"):
            with self.assertRaises(AntigravityError) as ctx:
                ConversationServiceClient(ls_address=bad_addr, csrf_token="tok")
            self.assertEqual(ctx.exception.code, "UNSAFE_LS_ADDRESS", f"Should reject {bad_addr}")

        for ok_addr in ("127.0.0.1:16305", "localhost:16305", "[::1]:16305", ""):
            c = ConversationServiceClient(ls_address=ok_addr, csrf_token="tok")
            self.assertEqual(c.ls_address, ok_addr)

        # 2. AgentApiClient validates conversation_id & model, neutralizes leading '-' prompts, scrubs env, blocks .bat/.cmd
        recorded: list[tuple[list[str], dict]] = []

        async def fake_runner(cmd: list[str], env: dict, timeout: float) -> tuple[int, str, str]:
            recorded.append((cmd, env))
            return 0, '{"ok": true}', ""

        api = AgentApiClient(
            agentapi_exe=r"C:\Tools\agentapi.exe",
            ls_address="127.0.0.1:16305",
            csrf_token="csrf-1",
            command_runner=fake_runner,
        )

        for bad_cid in ("--help", "-x", "../evil", "a", "bad;cid", "cid with space"):
            with self.assertRaises(AntigravityError) as ctx:
                await api.send_message(bad_cid, "hello")
            self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT", f"Should reject cid {bad_cid}")

        for bad_model in ("--exec=calc", "-pro", "model;rm", "model space"):
            with self.assertRaises(AntigravityError) as ctx:
                await api.send_message("cid-123", "hello", model=bad_model)
            self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT", f"Should reject model {bad_model}")

        # Leading '-' prompt gets a safe leading space
        old_env = {k: os.environ.get(k) for k in ("AGY_BRIDGE_TOKEN", "AGY_SESSION_SECRET", "AGY_PASSWORD_HASH")}
        try:
            os.environ["AGY_BRIDGE_TOKEN"] = "leaked-bridge-token"
            os.environ["AGY_SESSION_SECRET"] = "leaked-session-secret"
            os.environ["AGY_PASSWORD_HASH"] = "leaked-pw-hash"
            await api.send_message("cid-123", "--inject-flag test")
            await api.new_conversation("-dangerous-prompt")
        finally:
            for k, v in old_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v

        self.assertEqual(recorded[0][0][-1], " --inject-flag test")
        self.assertNotIn("AGY_BRIDGE_TOKEN", recorded[0][1])
        self.assertNotIn("AGY_SESSION_SECRET", recorded[0][1])
        self.assertNotIn("AGY_PASSWORD_HASH", recorded[0][1])
        self.assertEqual(recorded[1][0][-1], " -dangerous-prompt")

        # .bat / .cmd executables rejected
        for bad_exe in (r"C:\Tools\agentapi.bat", r"C:\Tools\agentapi.CMD"):
            bad_api = AgentApiClient(agentapi_exe=bad_exe, command_runner=fake_runner)
            with self.assertRaises(AntigravityError) as ctx:
                await bad_api.send_message("cid-123", "hi")
            self.assertEqual(ctx.exception.code, "UNSAFE_EXECUTABLE")

    async def test_default_command_runner_handles_oserror_cleanly(self) -> None:
        from unittest.mock import patch
        from agy_bridge.antigravity_api import _default_command_runner

        async def raise_oserror(*_args, **_kwargs):
            raise OSError(206, "The filename or extension is too long")

        with patch("asyncio.create_subprocess_exec", side_effect=raise_oserror):
            rc, out, err = await _default_command_runner(["agentapi", "send-message"], {}, 5.0)
        self.assertNotEqual(rc, 0)
        self.assertEqual(out, "")
        self.assertIn("too long", err)

    def test_project_registry_caches_with_3s_ttl_and_mtime_invalidation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            proj_dir = Path(tmp)
            p_file = proj_dir / "p1.json"
            p_file.write_text(
                json.dumps({"id": "proj-1", "name": "Alpha"}),
                encoding="utf-8",
            )
            now_val = 100.0
            registry = ProjectRegistry(proj_dir, ttl_sec=3.0, now_monotonic=lambda: now_val)
            self.assertEqual([p["name"] for p in registry.list_projects()], ["Alpha"])

            # Within TTL and unchanged mtime/size -> cached
            from unittest.mock import patch

            with patch.object(Path, "read_text", side_effect=AssertionError("should use cache")):
                now_val = 102.0
                self.assertEqual([p["name"] for p in registry.list_projects()], ["Alpha"])

            # File modified -> mtime/size changes -> refreshes immediately even within 3s TTL
            p_file.write_text(
                json.dumps({"id": "proj-1", "name": "Beta-Updated"}),
                encoding="utf-8",
            )
            self.assertEqual([p["name"] for p in registry.list_projects()], ["Beta-Updated"])

            # TTL expired (>3s) -> refreshes even if files untouched
            now_val = 106.0
            calls = 0
            orig_read_text = Path.read_text

            def tracked_read(self_path: Path, *args, **kwargs):
                nonlocal calls
                if self_path.parent == proj_dir:
                    calls += 1
                return orig_read_text(self_path, *args, **kwargs)

            with patch.object(Path, "read_text", tracked_read):
                self.assertEqual([p["name"] for p in registry.list_projects()], ["Beta-Updated"])
            self.assertEqual(calls, 1)


if __name__ == "__main__":
    unittest.main()
