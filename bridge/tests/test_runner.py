"""Offline unit tests for BridgeDispatcher, BridgeRunner, config loader, single-instance lock, and static guards."""

from __future__ import annotations

import ast
import asyncio
import json
import tempfile
import unittest
from pathlib import Path

import websockets

from _test_helpers import BRIDGE_DIR

try:
    import main as bridge_main
    from agy_bridge.antigravity_api import AntigravityError, ProjectRegistry
    from agy_bridge.config import BridgeConfig, SingleInstanceLock, load_config
    from agy_bridge.desktop_control import DesktopController
    from agy_bridge.fleet_orchestrator import FleetOrchestrator
    from agy_bridge.quota import QuotaService
    from agy_bridge.runner import BridgeDispatcher, BridgeRunner
    from agy_bridge.transcript_reader import TranscriptReader
    from agy_bridge.workspace_files import WorkspaceFilesService

    IMPORT_ERROR = None
except ImportError as exc:  # pragma: no cover - expected during RED phase
    IMPORT_ERROR = exc


class _FakeConvClient:
    def __init__(self) -> None:
        self.ls_address = "localhost:16305"
        self.convs = {
            "c-1": {
                "id": "c-1",
                "metadata": {"projectId": "p-1", "createTime": "2026-12-15T10:00:00Z", "tags": ["agy-nexus"]},
                "annotations": {"title": "Alpha", "pinned": False, "starred": False, "archived": False},
                "state": {"summary": "Alpha sum", "runState": "RUN_STATE_RUNNING", "updateTime": "2026-12-15T10:01:00Z"},
            }
        }
        self.last_create: dict | None = None

    async def check_health(self) -> bool:
        return True

    async def list_conversations(self, **kwargs) -> dict:
        if kwargs.get("parent_conversation_id"):
            return {"conversations": []}
        return {"conversations": list(self.convs.values()), "nextPageToken": ""}

    async def get_conversation(self, cid: str) -> dict:
        if cid not in self.convs:
            raise AntigravityError("NOT_FOUND", f"missing {cid}")
        return self.convs[cid]

    async def create_conversation(self, **kwargs) -> dict:
        self.last_create = kwargs
        c = {
            "id": "c-created",
            "metadata": {"projectId": kwargs.get("project_id", ""), "tags": kwargs.get("tags") or []},
            "annotations": {"title": kwargs.get("title", "")},
            "state": {"summary": "", "runState": "RUN_STATE_RUNNING", "updateTime": "2026-12-15T10:02:00Z"},
        }
        self.convs["c-created"] = c
        return c

    async def update_conversation(self, cid: str, annotations: dict) -> dict:
        self.convs[cid]["annotations"].update(annotations)
        return self.convs[cid]

    async def delete_conversation(self, cid: str) -> None:
        self.convs.pop(cid, None)


class _FakeAgentApi:
    def __init__(self) -> None:
        self.sent: list[dict] = []

    async def send_message(self, cid: str, content: str, *, model: str = "", attachments=None) -> dict:
        self.sent.append({"cid": cid, "content": content, "model": model})
        return {"ok": True, "conversationId": cid, "method": "agentapi"}


class _FakeDesktop:
    supported = True

    def __init__(self) -> None:
        self.controls: list[dict] = []

    def snapshot(self, max_width: int = 1280, quality: int = 65) -> dict:
        return {
            "jpegBase64": "ZmFrZQ==",
            "width": 640,
            "height": 360,
            "screenWidth": 1280,
            "screenHeight": 720,
            "ts": 12345,
        }

    def control(self, params: dict) -> dict:
        self.controls.append(params)
        return {"ok": True}


class RunnerAndConfigTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        if IMPORT_ERROR is not None:
            self.fail(f"agy_bridge.runner or config not implemented yet: {IMPORT_ERROR}")

    def test_config_loads_file_and_env_override(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg_file = Path(tmp) / "bridge-config.json"
            cfg_file.write_text(
                json.dumps(
                    {
                        "relayWsUrl": "wss://agy.example.com/ws/bridge",
                        "bridgeToken": "file-token",
                        "bridgeId": "win-sidecar",
                    }
                ),
                encoding="utf-8",
            )
            cfg = load_config(
                env={
                    "AGY_BRIDGE_TOKEN": "env-token-override",
                    "ANTIGRAVITY_LS_ADDRESS": "localhost:16305",
                    "ANTIGRAVITY_CSRF_TOKEN": "csrf-abc",
                    "ANTIGRAVITY_APP_DATA_DIR": tmp,
                },
                config_path=cfg_file,
            )
            self.assertEqual(cfg.relay_ws_url, "wss://agy.example.com/ws/bridge")
            self.assertEqual(cfg.bridge_token, "env-token-override")
            self.assertEqual(cfg.bridge_id, "win-sidecar")
            self.assertEqual(cfg.ls_address, "localhost:16305")
            self.assertEqual(cfg.csrf_token, "csrf-abc")

    def test_single_instance_lock_replaces_existing_pid_cleanly(self) -> None:
        killed: list[int] = []
        alive = {9999, 8888}

        def fake_is_alive(pid: int) -> bool:
            return pid in alive

        def fake_kill(pid: int) -> None:
            killed.append(pid)
            alive.discard(pid)

        with tempfile.TemporaryDirectory() as tmp:
            pid_file = Path(tmp) / "bridge.pid"
            pid_file.write_text(json.dumps({"pid": 9999, "cmdHint": "agy-nexus"}), encoding="utf-8")

            lock = SingleInstanceLock(
                pid_file,
                current_pid=12345,
                is_alive_fn=fake_is_alive,
                is_bridge_process_fn=lambda pid: pid == 9999,
                terminate_fn=fake_kill,
                sleep_fn=lambda _: None,
            )
            lock.acquire()
            self.assertEqual(killed, [9999])
            stored = json.loads(pid_file.read_text(encoding="utf-8"))
            self.assertEqual(stored["pid"], 12345)
            self.assertEqual(stored["cmdHint"], "agy-nexus")
            lock.release()
            self.assertFalse(pid_file.exists())

            # Non-bridge / recycled PID must NOT be terminated
            killed.clear()
            pid_file.write_text(json.dumps({"pid": 8888, "cmdHint": "agy-nexus"}), encoding="utf-8")
            lock2 = SingleInstanceLock(
                pid_file,
                current_pid=23456,
                is_alive_fn=fake_is_alive,
                is_bridge_process_fn=lambda pid: False,
                terminate_fn=fake_kill,
                sleep_fn=lambda _: None,
            )
            replaced = lock2.acquire()
            self.assertIsNone(replaced)
            self.assertEqual(killed, [])
            lock2.release()

            # Real OS process verification sanity check (current Python process vs invalid/system PID)
            import os
            from agy_bridge.config import _default_is_bridge_process
            self.assertTrue(_default_is_bridge_process(os.getpid()))
            self.assertFalse(_default_is_bridge_process(4))
            self.assertFalse(_default_is_bridge_process(0))

    async def test_dispatcher_handles_rpc_methods_errors_watch_and_desktop_stream(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            proj_dir = root / "projects"
            proj_dir.mkdir()
            ws_dir = root / "ws"
            ws_dir.mkdir()
            (ws_dir / "hello.txt").write_text("hi", encoding="utf-8")
            (proj_dir / "p-1.json").write_text(
                json.dumps(
                    {
                        "id": "p-1",
                        "name": "demo",
                        "projectResources": {"resources": [{"folderUri": "file:///" + str(ws_dir).replace("\\", "/")}]},
                    }
                ),
                encoding="utf-8",
            )
            brain_dir = root / "brain"
            (brain_dir / "c-1").mkdir(parents=True)

            conv_client = _FakeConvClient()
            agent_api = _FakeAgentApi()
            registry = ProjectRegistry(proj_dir)
            reader = TranscriptReader(brain_dir=brain_dir)
            files_svc = WorkspaceFilesService(registry, brain_dir)
            fleet = FleetOrchestrator(conv_client, agent_api, reader)
            desktop = _FakeDesktop()

            async def fake_quota_cmd(cmd, timeout):
                if cmd[-1] == "usage":
                    return 0, "Gemini Models\tFive Hour Limit Remaining\t90%\t\n", ""
                return 0, "gemini-4-neon-high\tGemini 4 Neon (High)\n", ""

            quota = QuotaService(command_runner=fake_quota_cmd)
            dispatcher = BridgeDispatcher(
                conv_client=conv_client,
                agent_api=agent_api,
                project_registry=registry,
                transcript_reader=reader,
                fleet_orchestrator=fleet,
                files_service=files_svc,
                desktop_controller=desktop,
                quota_service=quota,
                hostname="TEST-HOST",
            )

            # 1. system.status
            r_status = await dispatcher.handle_rpc("req-1", "system.status", {})
            self.assertTrue(r_status["ok"])
            self.assertEqual(r_status["result"]["hostname"], "TEST-HOST")
            self.assertEqual(r_status["result"]["runningCount"], 1)

            # 2. conversations.create with swarm mode
            r_create = await dispatcher.handle_rpc(
                "req-2",
                "conversations.create",
                {"projectId": "p-1", "prompt": "refactor api", "mode": "swarm"},
            )
            self.assertTrue(r_create["ok"])
            self.assertEqual(conv_client.last_create["prompt"], [{"text": "/swarm refactor api"}])

            # 2b. conversations.create preserves attachments (e.g. screenshot/files)
            r_create_att = await dispatcher.handle_rpc(
                "req-2b",
                "conversations.create",
                {
                    "projectId": "p-1",
                    "prompt": "check this screenshot",
                    "mode": "swarm",
                    "attachments": [
                        {"name": "shot.jpg", "path": "c:/ws/.agy-nexus-uploads/shot.jpg"}
                    ],
                },
            )
            self.assertTrue(r_create_att["ok"])
            created_text = conv_client.last_create["prompt"][0]["text"]
            self.assertTrue(created_text.startswith("/swarm check this screenshot"))
            self.assertIn("[已附加工作区文件]", created_text)
            self.assertIn("- shot.jpg: c:/ws/.agy-nexus-uploads/shot.jpg", created_text)

            # 3. watch.set updates watched list
            r_watch = await dispatcher.handle_rpc(
                "req-3",
                "watch.set",
                {"conversationId": "c-1", "conversationIds": ["c-1", "c-2"]},
            )
            self.assertTrue(r_watch["ok"])
            self.assertEqual(dispatcher.watched_conversation_ids, ["c-1", "c-2"])

            await dispatcher.handle_rpc("req-3b", "watch.set", {"conversationId": None})
            self.assertEqual(dispatcher.watched_conversation_ids, [])

            # 4. desktop.stream toggles state & wake event
            self.assertFalse(dispatcher.desktop_stream_state.enabled)
            self.assertFalse(dispatcher.desktop_wake_event.is_set())
            r_stream = await dispatcher.handle_rpc(
                "req-4",
                "desktop.stream",
                {"enabled": True, "fps": 2.0, "quality": 60, "maxWidth": 960},
            )
            self.assertTrue(r_stream["ok"])
            self.assertTrue(dispatcher.desktop_stream_state.enabled)
            self.assertEqual(dispatcher.desktop_stream_state.fps, 2.0)
            self.assertTrue(dispatcher.desktop_wake_event.is_set())

            await dispatcher.handle_rpc("req-4b", "desktop.stream", {"enabled": False})
            self.assertFalse(dispatcher.desktop_stream_state.enabled)
            self.assertFalse(dispatcher.desktop_wake_event.is_set())

            # 5. Unknown RPC method returns clean structured error
            r_unk = await dispatcher.handle_rpc("req-5", "nonexistent.method", {})
            self.assertFalse(r_unk["ok"])
            self.assertEqual(r_unk["error"]["code"], "METHOD_NOT_FOUND")

            # 6. Sensitive file blocked error propagates error code
            r_sec = await dispatcher.handle_rpc(
                "req-6",
                "files.read",
                {"scope": "workspace", "projectId": "p-1", "relPath": ".env"},
            )
            self.assertFalse(r_sec["ok"])
            self.assertEqual(r_sec["error"]["code"], "SENSITIVE_FILE_BLOCKED")

    def test_static_guard_forbids_cv2_and_pyautogui_imports(self) -> None:
        pkg_dir = BRIDGE_DIR / "agy_bridge"
        self.assertTrue(pkg_dir.exists(), "agy_bridge package directory must exist")
        forbidden = {"cv2", "pyautogui"}
        for py_file in pkg_dir.rglob("*.py"):
            tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        top = alias.name.split(".")[0]
                        self.assertNotIn(top, forbidden, f"Forbidden import {top} in {py_file}")
                elif isinstance(node, ast.ImportFrom) and node.module:
                    top = node.module.split(".")[0]
                    self.assertNotIn(top, forbidden, f"Forbidden import {top} in {py_file}")

    async def test_protocol_all_19_rpc_methods_registered_and_main_wires_cleanly(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg = BridgeConfig(
                relay_ws_url="ws://127.0.0.1:0/ws/bridge",
                bridge_token="tok-1",
                bridge_id="win-test",
                hostname="TEST-PC",
                ls_address="localhost:16305",
                csrf_token="csrf-1",
                agentapi_exe="agentapi",
                app_data_dir=root / "app",
                projects_dir=root / "projects",
                thought_cache_db=root / "cache.db",
                pid_file=root / "bridge.pid",
                config_path=root / "bridge-config.json",
            )
            runner = bridge_main.build_runner(cfg)
            expected_methods = {
                "system.status",
                "system.quota",
                "projects.list",
                "conversations.list",
                "conversations.get",
                "conversations.create",
                "conversations.send",
                "conversations.update",
                "conversations.delete",
                "conversations.stop",
                "thoughts.translate",
                "fleet.launch",
                "fleet.broadcast",
                "fleet.synthesize",
                "files.list",
                "files.read",
                "files.upload",
                "desktop.snapshot",
                "desktop.control",
                "desktop.arm",
                "watch.set",
                "desktop.stream",
                "voice.transcribe",
                "deskdive.status",
                "deskdive.observe",
                "deskdive.annotate",
                "deskdive.act",
                "deskdive.stop",
            }
            self.assertEqual(set(runner.dispatcher._handlers.keys()), expected_methods)

            res = await runner.dispatcher.handle_rpc(
                "hd-1",
                "desktop.stream",
                {"enabled": False, "maxWidth": 2560, "quality": 95, "fps": 2.0},
            )
            self.assertTrue(res["ok"])
            self.assertEqual(runner.dispatcher.desktop_stream_state.max_width, 2560)
            self.assertEqual(runner.dispatcher.desktop_stream_state.quality, 95)

            res_default = await runner.dispatcher.handle_rpc(
                "hd-2",
                "desktop.stream",
                {"enabled": False},
            )
            self.assertTrue(res_default["ok"])
            self.assertEqual(runner.dispatcher.desktop_stream_state.max_width, 1600)
            self.assertEqual(runner.dispatcher.desktop_stream_state.quality, 84)

            res_30 = await runner.dispatcher.handle_rpc(
                "hd-30",
                "desktop.stream",
                {"enabled": False, "fps": 30},
            )
            self.assertTrue(res_30["ok"])
            self.assertEqual(runner.dispatcher.desktop_stream_state.fps, 30.0)

            res_hi = await runner.dispatcher.handle_rpc(
                "hd-60",
                "desktop.stream",
                {"enabled": False, "fps": 120},
            )
            self.assertTrue(res_hi["ok"])
            self.assertEqual(runner.dispatcher.desktop_stream_state.fps, 60.0)

    async def test_runner_enforces_wss_sanitizes_log_url_disarms_on_reset_and_caps_concurrency(self) -> None:
        from agy_bridge.runner import sanitize_url_for_log, validate_relay_ws_url

        # WSS enforcement: non-loopback ws:// rejected, wss:// and loopback ws:// allowed
        self.assertEqual(validate_relay_ws_url("wss://agy.example.com/ws/bridge"), "wss://agy.example.com/ws/bridge")
        self.assertEqual(validate_relay_ws_url("ws://127.0.0.1:8790/ws/bridge"), "ws://127.0.0.1:8790/ws/bridge")
        self.assertEqual(validate_relay_ws_url("ws://localhost:8790/ws/bridge"), "ws://localhost:8790/ws/bridge")
        for bad_url in ("ws://agy.example.com/ws/bridge", "ws://10.0.0.5:8790/ws/bridge", "http://127.0.0.1:8790"):
            with self.assertRaises(ValueError):
                validate_relay_ws_url(bad_url)

        # Log URL sanitization strips credentials & query strings
        self.assertEqual(
            sanitize_url_for_log("wss://user:pass@agy.example.com:443/ws/bridge?token=secret123#frag"),
            "wss://agy.example.com:443/ws/bridge",
        )

        # desktop.arm & disarm on reset_live_streams
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ctrl = DesktopController(screen_backend=None, input_backend=None)
            dispatcher = BridgeDispatcher(
                conv_client=_FakeConvClient(),
                agent_api=_FakeAgentApi(),
                project_registry=ProjectRegistry(root / "projects"),
                transcript_reader=TranscriptReader(brain_dir=root / "brain"),
                fleet_orchestrator=FleetOrchestrator(_FakeConvClient(), _FakeAgentApi(), TranscriptReader(root / "brain")),
                files_service=WorkspaceFilesService(ProjectRegistry(root / "projects"), root / "brain"),
                desktop_controller=ctrl,
                quota_service=QuotaService(command_runner=lambda c, t: asyncio.sleep(0, result=(0, "", ""))),
                hostname="TEST",
            )
            self.assertFalse(ctrl.is_armed)
            arm_res = await dispatcher.handle_rpc("a1", "desktop.arm", {"armed": True, "ttlSec": 120})
            self.assertTrue(arm_res["ok"])
            self.assertTrue(ctrl.is_armed)
            dispatcher.reset_live_streams()
            self.assertFalse(ctrl.is_armed)

            # Concurrency semaphore verification
            cfg = BridgeConfig(
                relay_ws_url="ws://127.0.0.1:8790/ws/bridge",
                bridge_token="tok",
                bridge_id="b1",
                hostname="H",
                ls_address="localhost:16305",
                csrf_token="c",
                agentapi_exe="agentapi",
                app_data_dir=root,
                projects_dir=root / "projects",
                thought_cache_db=root / "c.db",
                pid_file=root / "b.pid",
                config_path=root / "cfg.json",
            )
            runner = BridgeRunner(cfg, dispatcher, max_concurrent_rpc=2)
            active = 0
            peak = 0

            async def slow_rpc(_params):
                nonlocal active, peak
                active += 1
                peak = max(peak, active)
                await asyncio.sleep(0.05)
                active -= 1
                return {"ok": True}

            dispatcher._handlers["test.slow"] = slow_rpc

            class DummyWs:
                async def send(self, _data):
                    pass

            await asyncio.gather(
                *(runner._execute_and_reply(DummyWs(), f"r-{i}", "test.slow", {}) for i in range(6))
            )
            self.assertLessEqual(peak, 2)

    async def test_runner_localhost_port0_websocket_roundtrip_and_push_events(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            proj_dir = root / "projects"
            proj_dir.mkdir()
            ws_dir = root / "ws"
            ws_dir.mkdir()
            (proj_dir / "p-1.json").write_text(
                json.dumps(
                    {
                        "id": "p-1",
                        "name": "demo",
                        "projectResources": {"resources": [{"folderUri": "file:///" + str(ws_dir).replace("\\", "/")}]},
                    }
                ),
                encoding="utf-8",
            )
            brain_dir = root / "brain"
            log_dir = brain_dir / "c-1" / ".system_generated" / "logs"
            log_dir.mkdir(parents=True)
            log_file = log_dir / "transcript_full.jsonl"
            log_file.write_text(
                json.dumps({"step_index": 0, "source": "USER", "type": "USER_INPUT", "content": "hi"}) + "\n",
                encoding="utf-8",
            )

            conv_client = _FakeConvClient()
            agent_api = _FakeAgentApi()
            registry = ProjectRegistry(proj_dir)
            reader = TranscriptReader(brain_dir=brain_dir)
            files_svc = WorkspaceFilesService(registry, brain_dir)
            fleet = FleetOrchestrator(conv_client, agent_api, reader)
            desktop = _FakeDesktop()

            async def fake_quota_cmd(cmd, timeout):
                return 0, "", ""

            dispatcher = BridgeDispatcher(
                conv_client=conv_client,
                agent_api=agent_api,
                project_registry=registry,
                transcript_reader=reader,
                fleet_orchestrator=fleet,
                files_service=files_svc,
                desktop_controller=desktop,
                quota_service=QuotaService(command_runner=fake_quota_cmd),
                hostname="E2E-HOST",
            )

            received_auth: list[str] = []
            received_msgs: list[dict] = []
            got_hello = asyncio.Event()
            got_rpc_res = asyncio.Event()
            got_desktop_frame = asyncio.Event()
            got_transcript_delta = asyncio.Event()

            async def relay_handler(ws) -> None:
                auth = ws.request.headers.get("Authorization", "")
                received_auth.append(auth)
                async for raw in ws:
                    msg = json.loads(raw)
                    received_msgs.append(msg)
                    if msg.get("type") == "bridge.hello":
                        got_hello.set()
                        # Send RPC + watch.set + enable desktop.stream
                        await ws.send(json.dumps({"type": "rpc.req", "id": "r1", "method": "conversations.list", "params": {}}))
                        await ws.send(json.dumps({"type": "rpc.req", "id": "auto-w1", "method": "watch.set", "params": {"conversationIds": ["c-1"]}}))
                        await ws.send(json.dumps({"type": "rpc.req", "id": "auto-d1", "method": "desktop.stream", "params": {"enabled": True, "fps": 5.0}}))
                    elif msg.get("type") == "rpc.res" and msg.get("id") == "r1":
                        got_rpc_res.set()
                    elif msg.get("type") == "event" and msg.get("event") == "desktop.frame":
                        got_desktop_frame.set()
                        # Turn off desktop stream once a frame is verified
                        await ws.send(json.dumps({"type": "rpc.req", "id": "auto-d2", "method": "desktop.stream", "params": {"enabled": False}}))
                    elif msg.get("type") == "event" and msg.get("event") == "transcript.delta":
                        got_transcript_delta.set()

            async with websockets.serve(relay_handler, "127.0.0.1", 0) as server:
                port = server.sockets[0].getsockname()[1]
                cfg = BridgeConfig(
                    relay_ws_url=f"ws://127.0.0.1:{port}/ws/bridge",
                    bridge_token="super-secret-bridge-token",
                    bridge_id="win-e2e",
                    hostname="E2E-HOST",
                    ls_address="localhost:16305",
                    csrf_token="csrf-1",
                    agentapi_exe="agentapi",
                    app_data_dir=root,
                    projects_dir=proj_dir,
                    thought_cache_db=root / "cache.db",
                    pid_file=root / "bridge.pid",
                    config_path=root / "bridge-config.json",
                )
                runner = BridgeRunner(
                    cfg,
                    dispatcher,
                    heartbeat_sec=10.0,
                    conversations_poll_sec=0.1,
                    transcript_poll_sec=0.1,
                )
                runner_task = asyncio.create_task(runner.run_forever())
                try:
                    await asyncio.wait_for(got_hello.wait(), timeout=5.0)
                    await asyncio.wait_for(got_rpc_res.wait(), timeout=5.0)
                    await asyncio.wait_for(got_desktop_frame.wait(), timeout=5.0)

                    # Allow tailer to establish initial baseline then append a new transcript line
                    await asyncio.sleep(0.25)
                    with log_file.open("a", encoding="utf-8") as fh:
                        fh.write(
                            json.dumps(
                                {
                                    "step_index": 1,
                                    "source": "MODEL",
                                    "type": "PLANNER_RESPONSE",
                                    "status": "DONE",
                                    "content": "Live streamed reply!",
                                }
                            )
                            + "\n"
                        )
                    await asyncio.wait_for(got_transcript_delta.wait(), timeout=5.0)
                finally:
                    runner.stop()
                    await asyncio.wait_for(runner_task, timeout=5.0)

            self.assertEqual(received_auth, ["Bearer super-secret-bridge-token"])
            hello_msg = next(m for m in received_msgs if m.get("type") == "bridge.hello")
            self.assertEqual(hello_msg["bridgeId"], "win-e2e")
            self.assertTrue(hello_msg["lsConnected"])

            rpc_res = next(m for m in received_msgs if m.get("type") == "rpc.res" and m.get("id") == "r1")
            self.assertTrue(rpc_res["ok"])
            self.assertEqual(len(rpc_res["result"]["conversations"]), 1)

            delta_evt = next(
                m for m in received_msgs if m.get("type") == "event" and m.get("event") == "transcript.delta"
            )
            self.assertEqual(delta_evt["data"]["conversationId"], "c-1")
            self.assertEqual(delta_evt["data"]["steps"][0]["content"], "Live streamed reply!")

    async def test_v14_pagination_async_thought_translation_and_stop_rpc(self) -> None:
        from agy_bridge.conversation_stopper import ConversationStopper
        from agy_bridge.thought_translator import AsyncThoughtTranslator

        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            root = Path(tmp)
            proj_dir = root / "projects"
            proj_dir.mkdir()
            brain_dir = root / "brain"
            log_dir = brain_dir / "c-1" / ".system_generated" / "logs"
            log_dir.mkdir(parents=True)
            lines = [
                json.dumps({"step_index": 0, "type": "USER_INPUT", "content": "hi"}),
                json.dumps(
                    {
                        "step_index": 1,
                        "type": "PLANNER_RESPONSE",
                        "content": "step1",
                        "thinking": "Analyzing existing module layout carefully.",
                    }
                ),
                json.dumps(
                    {
                        "step_index": 2,
                        "type": "PLANNER_RESPONSE",
                        "content": "step2",
                        "thinking": "让我直接用中文思考下一步。",
                    }
                ),
                json.dumps(
                    {
                        "step_index": 3,
                        "type": "PLANNER_RESPONSE",
                        "content": "step3",
                        "thinking": "Executing final verification tests now.",
                    }
                ),
            ]
            (log_dir / "transcript_full.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")

            conv_client = _FakeConvClient()
            agent_api = _FakeAgentApi()
            registry = ProjectRegistry(proj_dir)
            reader = TranscriptReader(brain_dir=brain_dir)
            files_svc = WorkspaceFilesService(registry, brain_dir)
            fleet = FleetOrchestrator(conv_client, agent_api, reader)
            desktop = _FakeDesktop()

            translate_calls: list[bytes | None] = []

            def fake_translate_http(
                url: str,
                method: str,
                headers: dict[str, str],
                data: bytes | None,
                timeout: float,
                bypass_proxy: bool,
            ) -> tuple[int, str]:
                translate_calls.append(data)
                return 200, json.dumps([["正在执行最终验证测试。"]])

            translator = AsyncThoughtTranslator(
                cache_db_path=root / "thought-zh.db",
                http_fn=fake_translate_http,
                env={},
            )

            class _NoWindowDriver:
                def find_antigravity_window(self):
                    return None

            stopper = ConversationStopper(
                conv_client=conv_client,
                agent_api=agent_api,
                window_driver=_NoWindowDriver(),
                sleep_fn=lambda _: asyncio.sleep(0),
            )
            dispatcher = BridgeDispatcher(
                conv_client=conv_client,
                agent_api=agent_api,
                project_registry=registry,
                transcript_reader=reader,
                fleet_orchestrator=fleet,
                files_service=files_svc,
                desktop_controller=desktop,
                quota_service=QuotaService(command_runner=lambda c, t: asyncio.sleep(0, result=(0, "", ""))),
                hostname="V14-HOST",
                thought_translator=translator,
                conversation_stopper=stopper,
            )

            got_get_res = asyncio.Event()
            got_zh_delta = asyncio.Event()
            got_stop_res = asyncio.Event()
            got_tr_res = asyncio.Event()
            calls_before_explicit_translate: list[int] = []
            received: list[dict] = []

            async def relay_handler(ws) -> None:
                async for raw in ws:
                    msg = json.loads(raw)
                    received.append(msg)
                    if msg.get("type") == "bridge.hello":
                        # 1. Paginated conversations.get (limit=2 -> steps 2 & 3)
                        await ws.send(
                            json.dumps(
                                {
                                    "type": "rpc.req",
                                    "id": "g1",
                                    "method": "conversations.get",
                                    "params": {"conversationId": "c-1", "limit": 2},
                                }
                            )
                        )
                    elif msg.get("type") == "rpc.res" and msg.get("id") == "g1":
                        calls_before_explicit_translate.append(len(translate_calls))
                        got_get_res.set()
                        # 2. Lazy thoughts.translate triggered on-demand for step 3
                        await ws.send(
                            json.dumps(
                                {
                                    "type": "rpc.req",
                                    "id": "t3",
                                    "method": "thoughts.translate",
                                    "params": {"conversationId": "c-1", "stepIndexes": [3]},
                                }
                            )
                        )
                    elif msg.get("type") == "event" and msg.get("event") == "transcript.delta":
                        steps = msg.get("data", {}).get("steps", [])
                        if any(s.get("stepIndex") == 3 and s.get("thinkingZh") for s in steps):
                            got_zh_delta.set()
                            # 3. thoughts.translate force=True on step 1
                            await ws.send(
                                json.dumps(
                                    {
                                        "type": "rpc.req",
                                        "id": "t1",
                                        "method": "thoughts.translate",
                                        "params": {"conversationId": "c-1", "stepIndexes": [1], "force": True},
                                    }
                                )
                            )
                    elif msg.get("type") == "rpc.res" and msg.get("id") == "t1":
                        got_tr_res.set()
                        # 3. conversations.stop
                        await ws.send(
                            json.dumps(
                                {
                                    "type": "rpc.req",
                                    "id": "s1",
                                    "method": "conversations.stop",
                                    "params": {"conversationId": "c-1"},
                                }
                            )
                        )
                    elif msg.get("type") == "rpc.res" and msg.get("id") == "s1":
                        got_stop_res.set()

            try:
                async with websockets.serve(relay_handler, "127.0.0.1", 0) as server:
                    port = server.sockets[0].getsockname()[1]
                    cfg = BridgeConfig(
                        relay_ws_url=f"ws://127.0.0.1:{port}/ws/bridge",
                        bridge_token="tok-v14",
                        bridge_id="win-v14",
                        hostname="V14-HOST",
                        ls_address="localhost:16305",
                        csrf_token="csrf-1",
                        agentapi_exe="agentapi",
                        app_data_dir=root,
                        projects_dir=proj_dir,
                        thought_cache_db=root / "cache.db",
                        pid_file=root / "bridge.pid",
                        config_path=root / "bridge-config.json",
                    )
                    runner = BridgeRunner(
                        cfg,
                        dispatcher,
                        heartbeat_sec=10.0,
                        conversations_poll_sec=10.0,
                        transcript_poll_sec=0.2,
                    )
                    runner_task = asyncio.create_task(runner.run_forever())
                    try:
                        await asyncio.wait_for(got_get_res.wait(), timeout=5.0)
                        await asyncio.wait_for(got_zh_delta.wait(), timeout=5.0)
                        await asyncio.wait_for(got_tr_res.wait(), timeout=5.0)
                        await asyncio.wait_for(got_stop_res.wait(), timeout=5.0)
                    finally:
                        runner.stop()
                        await asyncio.wait_for(runner_task, timeout=5.0)
            finally:
                translator.close()

            get_res = next(m for m in received if m.get("type") == "rpc.res" and m.get("id") == "g1")["result"]
            self.assertEqual([s["stepIndex"] for s in get_res["steps"]], [2, 3])
            self.assertEqual(get_res["totalSteps"], 4)
            self.assertTrue(get_res["hasMore"])
            self.assertEqual(get_res["oldestStepIndex"], 2)
            # Step 2 is already Chinese -> thinkingZh == thinking, thinkingTranslating == False
            self.assertEqual(get_res["steps"][0]["thinkingZh"], "让我直接用中文思考下一步。")
            self.assertFalse(get_res["steps"][0]["thinkingTranslating"])
            # Step 3 is English -> lazy mode does NOT eagerly translate on conversations.get
            self.assertEqual(calls_before_explicit_translate, [0])
            self.assertIsNone(get_res["steps"][1]["thinkingZh"])
            self.assertFalse(get_res["steps"][1]["thinkingTranslating"])

            t3_res = next(m for m in received if m.get("type") == "rpc.res" and m.get("id") == "t3")["result"]
            self.assertEqual(t3_res["ok"], True)
            self.assertEqual(t3_res["queued"], 1)

            # Async push delta arrived
            zh_delta = next(
                m
                for m in received
                if m.get("type") == "event"
                and m.get("event") == "transcript.delta"
                and any(s.get("stepIndex") == 3 for s in m.get("data", {}).get("steps", []))
            )
            self.assertEqual(zh_delta["data"]["steps"][0]["thinkingZh"], "正在执行最终验证测试。")
            self.assertFalse(zh_delta["data"]["steps"][0]["thinkingTranslating"])
            self.assertFalse(zh_delta["data"]["steps"][0]["thinkingTranslateError"])

            tr_res = next(m for m in received if m.get("type") == "rpc.res" and m.get("id") == "t1")["result"]
            self.assertEqual(tr_res["ok"], True)
            self.assertEqual(tr_res["queued"], 1)

            stop_res = next(m for m in received if m.get("type") == "rpc.res" and m.get("id") == "s1")["result"]
            self.assertEqual(stop_res["method"], "interrupt_message")
            self.assertTrue(stop_res["interruptQueued"])

    async def test_desktop_control_fast_path_burst_and_translate_cache_direct(self) -> None:
        from unittest.mock import MagicMock
        from agy_bridge.thought_translator import AsyncThoughtTranslator

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            proj_dir = root / "projects"
            proj_dir.mkdir()
            brain_dir = root / "brain"
            log_dir = brain_dir / "c-lazy" / ".system_generated" / "logs"
            log_dir.mkdir(parents=True)
            (log_dir / "transcript_full.jsonl").write_text(
                json.dumps(
                    {
                        "step_index": 0,
                        "type": "PLANNER_RESPONSE",
                        "content": "Done",
                        "thinking": "Verify cached lookup returns directly on explicit expand.",
                    }
                )
                + "\n",
                encoding="utf-8",
            )

            desktop = MagicMock()
            desktop.control.return_value = {"ok": True}
            translator = AsyncThoughtTranslator(
                cache_db_path=root / "thought-zh.db",
                http_fn=lambda *a: (200, json.dumps([["已命中缓存译文。"]])),
                env={},
            )
            src_hash = translator._hash_text("Verify cached lookup returns directly on explicit expand.")
            translator._persist_translation(src_hash, "已命中缓存译文。", "cache")

            dispatcher = BridgeDispatcher(
                conv_client=MagicMock(),
                agent_api=MagicMock(),
                project_registry=ProjectRegistry(proj_dir),
                transcript_reader=TranscriptReader(brain_dir=brain_dir),
                fleet_orchestrator=MagicMock(),
                files_service=MagicMock(),
                desktop_controller=desktop,
                quota_service=MagicMock(),
                hostname="TEST-HOST",
                thought_translator=translator,
            )
            try:
                # 1. Explicit thoughts.translate returns cached translations directly
                tr_res = await dispatcher._rpc_thoughts_translate({"conversationId": "c-lazy", "stepIndexes": [0]})
                self.assertEqual(tr_res.get("translations"), [{"stepIndex": 0, "thinkingZh": "已命中缓存译文。"}])

                # 2. Dispatcher exposes desktop burst trigger for instant post-click frame wakeup
                self.assertTrue(hasattr(dispatcher, "trigger_desktop_burst"), "BridgeDispatcher must expose trigger_desktop_burst()")
                dispatcher.desktop_wake_event.clear()
                dispatcher.trigger_desktop_burst(0.5)
                self.assertTrue(dispatcher.desktop_wake_event.is_set())

                # 3. End-to-end desktop.ack updates acked seq and forceKeyframe requests fresh keyframe
                self.assertTrue(hasattr(dispatcher, "on_desktop_ack"), "BridgeDispatcher must implement on_desktop_ack()")
                dispatcher.desktop_last_sent_seq = 5
                dispatcher.desktop_last_acked_seq = 3
                dispatcher.on_desktop_ack(5)
                self.assertEqual(dispatcher.desktop_last_acked_seq, 5)
                self.assertTrue(dispatcher.desktop_ack_event.is_set())

                dispatcher.desktop_force_keyframe = False
                await dispatcher._rpc_desktop_stream({"enabled": True, "fps": 30, "forceKeyframe": True})
                self.assertTrue(dispatcher.desktop_force_keyframe)
            finally:
                translator.close()



    async def test_deskdive_rpc_handlers_lease_guard_and_fast_lane_stop(self) -> None:
        from unittest.mock import AsyncMock, MagicMock
        from agy_bridge.runner import BRIDGE_CAPABILITIES

        self.assertIn("deskdive", BRIDGE_CAPABILITIES)

        fake_dd = MagicMock()
        fake_dd.status = AsyncMock(return_value={"available": True, "state": "idle"})
        fake_dd.observe = AsyncMock(return_value={"status": "full", "observationId": 1, "jpegBase64": "AAA"})
        fake_dd.annotate = AsyncMock(return_value={"ok": True, "result": {}})
        fake_dd.act = AsyncMock(return_value={"ok": True, "result": {"done": True}})
        fake_dd.stop = AsyncMock(return_value={"ok": True, "state": "stopped"})
        fake_dd.emergency_cleanup = AsyncMock(return_value=None)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ctrl = DesktopController(screen_backend=None, input_backend=None)
            dispatcher = BridgeDispatcher(
                conv_client=_FakeConvClient(),
                agent_api=_FakeAgentApi(),
                project_registry=ProjectRegistry(root / "projects"),
                transcript_reader=TranscriptReader(brain_dir=root / "brain"),
                fleet_orchestrator=FleetOrchestrator(_FakeConvClient(), _FakeAgentApi(), TranscriptReader(root / "brain")),
                files_service=WorkspaceFilesService(ProjectRegistry(root / "projects"), root / "brain"),
                desktop_controller=ctrl,
                quota_service=QuotaService(command_runner=lambda c, t: asyncio.sleep(0, result=(0, "", ""))),
                hostname="TEST",
                deskdive_service=fake_dd,
            )

            # status, observe, annotate work without lease
            r_st = await dispatcher.handle_rpc("dd-1", "deskdive.status", {})
            self.assertTrue(r_st["ok"])
            self.assertEqual(r_st["result"]["state"], "idle")

            r_ob = await dispatcher.handle_rpc("dd-2", "deskdive.observe", {"maxSize": [800, 600]})
            self.assertTrue(r_ob["ok"])
            fake_dd.observe.assert_awaited_once_with(
                max_size=[800, 600],
                monitor_id=None,
                roi=None,
                since_observation_id=None,
            )

            r_an = await dispatcher.handle_rpc("dd-3", "deskdive.annotate", {"shapes": [], "baseRevision": 2})
            self.assertTrue(r_an["ok"])
            fake_dd.annotate.assert_awaited_once_with(shapes=[], base_revision=2)

            # deskdive.act is blocked when disarmed
            self.assertFalse(ctrl.is_armed)
            r_act_locked = await dispatcher.handle_rpc("dd-4", "deskdive.act", {"action": {"text": "hi"}})
            self.assertFalse(r_act_locked["ok"])
            self.assertEqual(r_act_locked["error"]["code"], "DESKTOP_LOCKED")
            fake_dd.act.assert_not_awaited()

            # deskdive.stop works while disarmed!
            r_stop = await dispatcher.handle_rpc("dd-5", "deskdive.stop", {})
            self.assertTrue(r_stop["ok"])
            fake_dd.stop.assert_awaited_once()

            # deskdive.act succeeds when armed and triggers burst(0.8)
            ctrl.arm(armed=True, ttl_sec=60)
            dispatcher.desktop_wake_event.clear()
            dispatcher.desktop_burst_until = 0.0
            t0 = dispatcher._now_monotonic()
            r_act_ok = await dispatcher.handle_rpc("dd-6", "deskdive.act", {"action": {"text": "hi"}})
            self.assertTrue(r_act_ok["ok"])
            fake_dd.act.assert_awaited_once()
            self.assertTrue(dispatcher.desktop_wake_event.is_set())
            self.assertGreaterEqual(dispatcher.desktop_burst_until - t0, 0.75)

            # reset_live_streams schedules emergency_cleanup
            dispatcher.reset_live_streams()
            await asyncio.sleep(0.05)
            fake_dd.emergency_cleanup.assert_awaited_once()

            # deskdive.stop bypasses _rpc_sem in BridgeRunner._recv_loop
            cfg = BridgeConfig(
                relay_ws_url="ws://127.0.0.1:0/ws/bridge",
                bridge_token="t",
                bridge_id="b",
                hostname="H",
                ls_address="127.0.0.1:1234",
                csrf_token="c",
                agentapi_exe="agentapi",
                app_data_dir=root / "app",
                projects_dir=root / "projects",
                thought_cache_db=root / "c.db",
                pid_file=root / "p.pid",
                config_path=root / "cfg.json",
            )
            runner = BridgeRunner(cfg, dispatcher, max_concurrent_rpc=1)
            await runner._rpc_sem.acquire()  # saturate semaphore completely
            sent: list[dict] = []

            class _FakeWs:
                def __aiter__(self):
                    self._msgs = [json.dumps({"type": "rpc.req", "id": "fast-stop", "method": "deskdive.stop", "params": {}})]
                    return self

                async def __anext__(self):
                    if not self._msgs:
                        raise StopAsyncIteration
                    return self._msgs.pop(0)

                async def send(self, raw: str):
                    sent.append(json.loads(raw))

            await asyncio.wait_for(runner._recv_loop(_FakeWs()), timeout=1.0)
            runner._rpc_sem.release()
            self.assertTrue(any(m.get("id") == "fast-stop" and m.get("ok") for m in sent))

if __name__ == "__main__":
    unittest.main()
