"""Offline unit tests for DeskDiveService stdio MCP wrapper."""

from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path
from unittest.mock import patch

from _test_helpers import BRIDGE_DIR  # noqa: F401

from agy_bridge.antigravity_api import AntigravityError

try:
    from agy_bridge.deskdive_service import DeskDiveService, discover_deskdive_exe

    IMPORT_ERROR = None
except ImportError as exc:  # pragma: no cover - expected during RED phase
    IMPORT_ERROR = exc


FAKE_MCP_SCRIPT = textwrap.dedent(
    """
    import json
    import os
    import sys

    obs_id = 0
    calls = []
    env_dump_path = os.environ.get("FAKE_DESKDIVE_ENV_DUMP")
    if env_dump_path:
        with open(env_dump_path, "w", encoding="utf-8") as fh:
            json.dump(dict(os.environ), fh)

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req = json.loads(line)
        rid = req.get("id")
        method = req.get("method")
        params = req.get("params") or {}
        calls.append({"method": method, "params": params})

        if method == "initialize":
            resp = {
                "jsonrpc": "2.0",
                "id": rid,
                "result": {
                    "protocolVersion": "2025-03-26",
                    "capabilities": {},
                    "serverInfo": {"name": "fake-deskdive", "version": "0.1.0"},
                },
            }
        elif method == "notifications/initialized":
            continue
        elif method == "tools/call":
            name = params.get("name")
            args = params.get("arguments") or {}
            if name == "session_status":
                data = {
                    "state": "idle",
                    "session_id": "s-1",
                    "observation_id": obs_id or None,
                    "scene_revision": 3,
                }
                resp = {
                    "jsonrpc": "2.0",
                    "id": rid,
                    "result": {"content": [{"type": "text", "text": json.dumps(data)}]},
                }
            elif name == "desktop_observe":
                since = args.get("since_observation_id")
                if since is not None and since == obs_id and obs_id > 0:
                    data = {
                        "status": "unchanged",
                        "observation_id": obs_id,
                        "envelope": {
                            "session_id": "s-1",
                            "generation_id": 1,
                            "seq": obs_id,
                            "command_id": f"cmd-{obs_id}",
                            "scene_revision": 3,
                            "observation_id": obs_id,
                        },
                        "active_window": "Editor",
                        "monitors": [{"id": "m0", "width": 1920, "height": 1080}],
                    }
                    content = [{"type": "text", "text": json.dumps(data)}]
                else:
                    obs_id += 1
                    data = {
                        "status": "full",
                        "observation_id": obs_id,
                        "max_size_seen": args.get("max_size"),
                        "envelope": {
                            "session_id": "s-1",
                            "generation_id": 1,
                            "seq": obs_id,
                            "command_id": f"cmd-{obs_id}",
                            "scene_revision": 3 + obs_id,
                            "observation_id": obs_id,
                        },
                        "active_window": "Terminal",
                        "monitors": [{"id": "m0", "width": 1920, "height": 1080}],
                        "width": 1280,
                        "height": 720,
                    }
                    content = [
                        {"type": "text", "text": json.dumps(data)},
                        {"type": "image", "data": "RkFLRUpQRUc=", "mimeType": "image/jpeg"},
                    ]
                resp = {"jsonrpc": "2.0", "id": rid, "result": {"content": content}}
            elif name == "overlay_annotate":
                resp = {
                    "jsonrpc": "2.0",
                    "id": rid,
                    "result": {"content": [{"type": "text", "text": json.dumps({"ok": True, "echo": args})}]},
                }
            elif name == "desktop_act":
                resp = {
                    "jsonrpc": "2.0",
                    "id": rid,
                    "result": {"content": [{"type": "text", "text": json.dumps({"ok": True, "echo": args})}]},
                }
            elif name == "session_stop":
                resp = {
                    "jsonrpc": "2.0",
                    "id": rid,
                    "result": {"content": [{"type": "text", "text": json.dumps({"state": "stopped"})}]},
                }
            else:
                resp = {
                    "jsonrpc": "2.0",
                    "id": rid,
                    "error": {"code": -32601, "message": f"unknown tool {name}"},
                }
        else:
            resp = {
                "jsonrpc": "2.0",
                "id": rid,
                "error": {"code": -32601, "message": f"unknown method {method}"},
            }
        sys.stdout.write(json.dumps(resp) + "\\n")
        sys.stdout.flush()
    """
)


class DeskDiveServiceTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        if IMPORT_ERROR is not None:
            self.fail(f"agy_bridge.deskdive_service not implemented yet: {IMPORT_ERROR}")

    def test_executable_discovery_and_rejects_batch_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bat = root / "deskdive.bat"
            bat.write_text("@echo off\n", encoding="utf-8")
            cmd = root / "deskdive.cmd"
            cmd.write_text("@echo off\n", encoding="utf-8")
            exe = root / "deskdive.exe"
            exe.write_bytes(b"MZ")

            with patch.dict(os.environ, {"AGY_DESKDIVE_EXE": str(bat)}, clear=False):
                self.assertEqual(discover_deskdive_exe(), "")
            with patch.dict(os.environ, {"AGY_DESKDIVE_EXE": str(cmd)}, clear=False):
                self.assertEqual(discover_deskdive_exe(), "")
            with patch.dict(os.environ, {"AGY_DESKDIVE_EXE": str(exe)}, clear=False):
                self.assertEqual(discover_deskdive_exe(), str(exe))

            # LOCALAPPDATA fallback
            local_app = root / "LocalApp"
            bin_dir = local_app / "DeskDive" / "bin"
            bin_dir.mkdir(parents=True)
            local_exe = bin_dir / "deskdive.exe"
            local_exe.write_bytes(b"MZ")
            with patch.dict(os.environ, {"AGY_DESKDIVE_EXE": "", "LOCALAPPDATA": str(local_app)}, clear=False):
                self.assertEqual(discover_deskdive_exe(), str(local_exe))

    async def test_unavailable_exe_returns_clean_status_and_stop(self) -> None:
        svc = DeskDiveService(exe_path="")
        with patch("agy_bridge.deskdive_service.discover_deskdive_exe", return_value=""):
            st = await svc.status()
            self.assertEqual(st, {"available": False, "state": "unavailable", "error": "deskdive.exe not found"})
            stop_res = await svc.stop()
            self.assertEqual(stop_res, {"ok": True, "available": False, "state": "unavailable"})
            await svc.emergency_cleanup()  # must not raise
            await svc.aclose()

    async def test_full_mcp_lifecycle_env_stripping_and_restart(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            script = root / "fake_mcp.py"
            script.write_text(FAKE_MCP_SCRIPT, encoding="utf-8")
            env_dump = root / "env.json"

            async def spawn_fake(_exe: str, env: dict[str, str]):
                return await asyncio.create_subprocess_exec(
                    sys.executable,
                    "-u",
                    str(script),
                    stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                    env=env,
                )

            secret_env = {
                "AGY_BRIDGE_TOKEN": "secret-bridge",
                "AGY_SESSION_SECRET": "secret-session",
                "AGY_PASSWORD_HASH": "secret-hash",
                "ANTIGRAVITY_CSRF_TOKEN": "secret-csrf",
                "FAKE_DESKDIVE_ENV_DUMP": str(env_dump),
            }
            with patch.dict(os.environ, secret_env, clear=False):
                svc = DeskDiveService(exe_path="fake-deskdive.exe", spawn_fn=spawn_fake)
                try:
                    st = await svc.status()
                    self.assertTrue(st["available"])
                    self.assertEqual(st["state"], "idle")
                    self.assertEqual(st["sessionId"], "s-1")
                    self.assertEqual(st["sceneRevision"], 3)

                    # Verify sensitive keys stripped
                    child_env = json.loads(env_dump.read_text(encoding="utf-8"))
                    for k in ("AGY_BRIDGE_TOKEN", "AGY_SESSION_SECRET", "AGY_PASSWORD_HASH", "ANTIGRAVITY_CSRF_TOKEN"):
                        self.assertNotIn(k, child_env)

                    # act before observe auto-observes to fetch envelope
                    act_res = await svc.act(action={"click": {"target": {"point": {"x": 0.5, "y": 0.5}}, "button": "left", "count": 1}})
                    self.assertTrue(act_res["ok"])
                    self.assertIsNotNone(svc.last_envelope)
                    self.assertEqual(svc.last_observation_id, 1)
                    self.assertEqual(act_res["result"]["echo"]["envelope"]["session_id"], "s-1")

                    # observe with default max_size [1280, 720]
                    obs = await svc.observe()
                    self.assertEqual(obs["status"], "full")
                    self.assertEqual(obs["observationId"], 2)
                    self.assertEqual(obs["jpegBase64"], "RkFLRUpQRUc=")
                    self.assertEqual(obs["mimeType"], "image/jpeg")
                    self.assertEqual(obs["width"], 1280)
                    self.assertEqual(obs["height"], 720)
                    self.assertEqual(obs["activeWindow"], "Terminal")
                    self.assertEqual(svc.last_observation_id, 2)

                    # observe unchanged
                    obs_same = await svc.observe(since_observation_id=2)
                    self.assertEqual(obs_same["status"], "unchanged")
                    self.assertIsNone(obs_same.get("jpegBase64"))

                    # annotate validation & envelope forwarding
                    with self.assertRaises(AntigravityError):
                        await svc.annotate(shapes="not-a-list")  # type: ignore[arg-type]
                    ann = await svc.annotate(shapes=[{"label": {"at": {"x": 0.1, "y": 0.1}, "text": "hi"}}], base_revision=5)
                    self.assertTrue(ann["ok"])
                    self.assertEqual(ann["result"]["echo"]["base_revision"], 5)
                    self.assertEqual(ann["result"]["echo"]["envelope"]["session_id"], "s-1")

                    # act validation: requires exactly one of action or update
                    with self.assertRaises(AntigravityError):
                        await svc.act()
                    with self.assertRaises(AntigravityError):
                        await svc.act(action={"text": "hi"}, update={"ready": {"text": "hi"}})

                    # Auto-restart after child death
                    assert svc._proc is not None
                    svc._proc.kill()
                    await svc._proc.wait()
                    st2 = await svc.status()
                    self.assertTrue(st2["available"])
                    self.assertEqual(st2["state"], "idle")

                    # Stop clears annotations
                    stop_res = await svc.stop(clear_annotations=True)
                    self.assertTrue(stop_res["ok"])
                    self.assertEqual(stop_res["state"], "stopped")
                finally:
                    await svc.aclose()


if __name__ == "__main__":
    unittest.main()
