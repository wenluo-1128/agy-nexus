"""Offline unit tests for conversation_stopper: noop, desktop_hotkey (direct & Ctrl+K), and interrupt_message fallback."""

from __future__ import annotations

import asyncio
import unittest
from typing import Any

from _test_helpers import BRIDGE_DIR  # noqa: F401

try:
    from agy_bridge.conversation_stopper import ConversationStopper

    IMPORT_ERROR = None
except ImportError as exc:  # pragma: no cover - expected during RED phase
    IMPORT_ERROR = exc


class _FakeConvClient:
    def __init__(self, states: list[dict[str, Any]]) -> None:
        self._states = list(states)
        self.calls = 0

    async def get_conversation(self, cid: str) -> dict[str, Any]:
        idx = min(self.calls, len(self._states) - 1)
        self.calls += 1
        return self._states[idx]


class _FakeAgentApi:
    def __init__(self) -> None:
        self.sent: list[tuple[str, str]] = []

    async def send_message(self, cid: str, content: str, **_kwargs) -> dict[str, Any]:
        self.sent.append((cid, content))
        return {"ok": True, "conversationId": cid, "method": "agentapi"}


class _FakeWindowDriver:
    def __init__(self, window: dict[str, Any] | None, *, focus_ok: bool = True) -> None:
        self.window = window
        self.focus_ok = focus_ok
        self.actions: list[tuple[str, Any]] = []

    def find_antigravity_window(self) -> dict[str, Any] | None:
        self.actions.append(("find", None))
        return self.window

    def focus_window(self, hwnd: int) -> bool:
        self.actions.append(("focus", hwnd))
        return self.focus_ok

    def send_escape(self) -> None:
        self.actions.append(("esc", None))

    def send_ctrl_k(self) -> None:
        self.actions.append(("ctrl_k", None))

    def send_ctrl_d(self) -> None:
        self.actions.append(("ctrl_d", None))

    def send_enter(self) -> None:
        self.actions.append(("enter", None))

    def type_search_text(self, text: str) -> None:
        self.actions.append(("type", text))


class ConversationStopperTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        if IMPORT_ERROR is not None:
            self.fail(f"agy_bridge.conversation_stopper not implemented yet: {IMPORT_ERROR}")

    async def test_noop_when_already_idle_or_cancelling(self) -> None:
        for state in ("RUN_STATE_IDLE", "RUN_STATE_CANCELLING"):
            conv_client = _FakeConvClient(
                [{"id": "c-1", "annotations": {"title": "Task"}, "state": {"runState": state}}]
            )
            agent_api = _FakeAgentApi()
            driver = _FakeWindowDriver({"hwnd": 100, "title": "Task - Antigravity"})
            woke = 0

            def wake() -> None:
                nonlocal woke
                woke += 1

            stopper = ConversationStopper(
                conv_client=conv_client,
                agent_api=agent_api,
                window_driver=driver,
                on_activity=wake,
                sleep_fn=lambda _: asyncio.sleep(0),
            )
            res = await stopper.stop("c-1")
            self.assertEqual(
                res,
                {
                    "ok": True,
                    "stopped": False,
                    "alreadyIdle": True,
                    "runState": state,
                    "method": "noop",
                    "message": "当前会话已停止或处于空闲状态",
                },
            )
            self.assertEqual(driver.actions, [])
            self.assertEqual(agent_api.sent, [])
            self.assertEqual(woke, 0)

    async def test_desktop_hotkey_direct_when_window_title_matches(self) -> None:
        conv_client = _FakeConvClient(
            [
                {
                    "id": "c-1",
                    "annotations": {"title": "Implement AGY Nexus Stopper"},
                    "state": {"runState": "RUN_STATE_RUNNING"},
                },
                {
                    "id": "c-1",
                    "annotations": {"title": "Implement AGY Nexus Stopper"},
                    "state": {"runState": "RUN_STATE_CANCELLING"},
                },
            ]
        )
        agent_api = _FakeAgentApi()
        driver = _FakeWindowDriver(
            {"hwnd": 777, "title": "Implement AGY Nexus Stopper - Antigravity"}
        )
        woke = 0

        def wake() -> None:
            nonlocal woke
            woke += 1

        stopper = ConversationStopper(
            conv_client=conv_client,
            agent_api=agent_api,
            window_driver=driver,
            on_activity=wake,
            sleep_fn=lambda _: asyncio.sleep(0),
        )
        res = await stopper.stop("c-1")
        self.assertEqual(
            res,
            {
                "ok": True,
                "stopped": True,
                "runState": "RUN_STATE_CANCELLING",
                "method": "desktop_hotkey",
            },
        )
        self.assertEqual(
            driver.actions,
            [("find", None), ("focus", 777), ("esc", None), ("ctrl_d", None)],
        )
        self.assertEqual(agent_api.sent, [])
        self.assertEqual(woke, 1)

    async def test_desktop_hotkey_switches_conversation_via_ctrl_k(self) -> None:
        long_title = "Very Long Conversation Title Line 1\nLine 2 Should Be Stripped And Clamped Beyond 48 Chars"
        conv_client = _FakeConvClient(
            [
                {
                    "id": "c-2",
                    "annotations": {"title": ""},
                    "state": {"summary": long_title, "runState": "RUN_STATE_RUNNING"},
                },
                {
                    "id": "c-2",
                    "annotations": {"title": ""},
                    "state": {"summary": long_title, "runState": "RUN_STATE_RUNNING"},
                },
                {
                    "id": "c-2",
                    "annotations": {"title": ""},
                    "state": {"summary": long_title, "runState": "RUN_STATE_IDLE"},
                },
            ]
        )
        agent_api = _FakeAgentApi()
        driver = _FakeWindowDriver({"hwnd": 888, "title": "Other Session - Antigravity"})

        stopper = ConversationStopper(
            conv_client=conv_client,
            agent_api=agent_api,
            window_driver=driver,
            sleep_fn=lambda _: asyncio.sleep(0),
        )
        res = await stopper.stop("c-2")
        self.assertEqual(
            res,
            {
                "ok": True,
                "stopped": True,
                "runState": "RUN_STATE_IDLE",
                "method": "desktop_hotkey",
            },
        )
        types = [val for kind, val in driver.actions if kind == "type"]
        self.assertEqual(len(types), 1)
        self.assertNotIn("\n", types[0])
        self.assertLessEqual(len(types[0]), 48)
        self.assertEqual(
            [k for k, _ in driver.actions],
            ["find", "focus", "esc", "ctrl_k", "type", "enter", "ctrl_d"],
        )

    async def test_fallback_to_interrupt_message_when_no_window_or_timeout(self) -> None:
        # 1. No window available (e.g. non-Windows or lock screen)
        conv1 = _FakeConvClient(
            [
                {"id": "c-3", "annotations": {"title": "Build"}, "state": {"runState": "RUN_STATE_RUNNING"}},
                {"id": "c-3", "annotations": {"title": "Build"}, "state": {"runState": "RUN_STATE_RUNNING"}},
            ]
        )
        api1 = _FakeAgentApi()
        woke = 0

        def wake() -> None:
            nonlocal woke
            woke += 1

        stopper1 = ConversationStopper(
            conv_client=conv1,
            agent_api=api1,
            window_driver=_FakeWindowDriver(None),
            on_activity=wake,
            sleep_fn=lambda _: asyncio.sleep(0),
        )
        res1 = await stopper1.stop("c-3")
        self.assertEqual(res1["ok"], True)
        self.assertEqual(res1["stopped"], False)
        self.assertEqual(res1["interruptQueued"], True)
        self.assertEqual(res1["method"], "interrupt_message")
        self.assertEqual(res1["runState"], "RUN_STATE_RUNNING")
        self.assertEqual(len(api1.sent), 1)
        self.assertIn("[系统高优中断]", api1.sent[0][1])
        self.assertEqual(woke, 1)

        # 2. Hotkey sent, but 2.5s poll times out with RUN_STATE_RUNNING -> fallback to interrupt_message
        now_val = 0.0

        def fake_now() -> float:
            return now_val

        async def fake_sleep(sec: float) -> None:
            nonlocal now_val
            now_val += sec

        conv2 = _FakeConvClient(
            [{"id": "c-4", "annotations": {"title": "Build"}, "state": {"runState": "RUN_STATE_RUNNING"}}]
        )
        api2 = _FakeAgentApi()
        driver2 = _FakeWindowDriver({"hwnd": 999, "title": "Build - Antigravity"})
        stopper2 = ConversationStopper(
            conv_client=conv2,
            agent_api=api2,
            window_driver=driver2,
            sleep_fn=fake_sleep,
            now_monotonic=fake_now,
        )
        res2 = await stopper2.stop("c-4")
        self.assertEqual(res2["method"], "interrupt_message")
        self.assertEqual(res2["interruptQueued"], True)
        self.assertEqual(len(api2.sent), 1)

        # 3. Focus fails -> fallback without sending keys
        conv3 = _FakeConvClient(
            [{"id": "c-5", "annotations": {"title": "Build"}, "state": {"runState": "RUN_STATE_RUNNING"}}]
        )
        api3 = _FakeAgentApi()
        driver3 = _FakeWindowDriver({"hwnd": 111, "title": "Build - Antigravity"}, focus_ok=False)
        stopper3 = ConversationStopper(
            conv_client=conv3,
            agent_api=api3,
            window_driver=driver3,
            sleep_fn=lambda _: asyncio.sleep(0),
        )
        res3 = await stopper3.stop("c-5")
        self.assertEqual(res3["method"], "interrupt_message")
        self.assertEqual([k for k, _ in driver3.actions], ["find", "focus"])

    async def test_serializes_concurrent_window_hotkey_operations(self) -> None:
        conv_client = _FakeConvClient(
            [
                {"id": "c-1", "annotations": {"title": "Alpha Task"}, "state": {"runState": "RUN_STATE_RUNNING"}},
                {"id": "c-2", "annotations": {"title": "Beta Task"}, "state": {"runState": "RUN_STATE_RUNNING"}},
                {"id": "c-1", "annotations": {"title": "Alpha Task"}, "state": {"runState": "RUN_STATE_IDLE"}},
                {"id": "c-2", "annotations": {"title": "Beta Task"}, "state": {"runState": "RUN_STATE_IDLE"}},
            ]
        )
        driver = _FakeWindowDriver({"hwnd": 100, "title": "Other - Antigravity"})

        async def slow_sleep(_sec: float) -> None:
            await asyncio.sleep(0.01)

        stopper = ConversationStopper(
            conv_client=conv_client,
            agent_api=_FakeAgentApi(),
            window_driver=driver,
            sleep_fn=slow_sleep,
        )
        r1, r2 = await asyncio.gather(stopper.stop("c-1"), stopper.stop("c-2"))
        self.assertTrue(r1["stopped"])
        self.assertTrue(r2["stopped"])
        # Because of asyncio.Lock, actions for one call complete before the next starts
        kinds = [k for k, _ in driver.actions]
        self.assertEqual(
            kinds,
            [
                "find", "focus", "esc", "ctrl_k", "type", "enter", "ctrl_d",
                "find", "focus", "esc", "ctrl_k", "type", "enter", "ctrl_d",
            ],
        )


if __name__ == "__main__":
    unittest.main()
