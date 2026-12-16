"""Remote conversation stopper using official ConversationService, restricted Antigravity hotkey, and agentapi fallback."""

from __future__ import annotations

import asyncio
import ctypes
from ctypes import wintypes
import os
import sys
import time
from typing import Any, Awaitable, Callable

from agy_bridge.antigravity_api import (
    AgentApiClient,
    ConversationServiceClient,
    validate_conversation_id,
)


INTERRUPT_MESSAGE_TEXT = (
    "[系统高优中断] 请立即停止当前正在执行的所有步骤、子任务和命令，"
    "不要继续修改文件，直接简短汇报当前已做到的位置并结束本轮回复。"
)

_INPUT_KEYBOARD = 1
_KEYEVENTF_KEYUP = 0x0002
_KEYEVENTF_UNICODE = 0x0004
_VK_RETURN = 0x0D
_VK_CONTROL = 0x11
_VK_ESCAPE = 0x1B
_VK_D = ord("D")
_VK_K = ord("K")
_SW_RESTORE = 9
_PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
_ULONG_PTR = ctypes.c_uint64 if ctypes.sizeof(ctypes.c_void_p) == 8 else ctypes.c_uint32


class _MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ("dx", ctypes.c_long),
        ("dy", ctypes.c_long),
        ("mouseData", ctypes.c_ulong),
        ("dwFlags", ctypes.c_ulong),
        ("time", ctypes.c_ulong),
        ("dwExtraInfo", _ULONG_PTR),
    ]


class _KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ("wVk", ctypes.c_ushort),
        ("wScan", ctypes.c_ushort),
        ("dwFlags", ctypes.c_ulong),
        ("time", ctypes.c_ulong),
        ("dwExtraInfo", _ULONG_PTR),
    ]


class _HARDWAREINPUT(ctypes.Structure):
    _fields_ = [
        ("uMsg", ctypes.c_ulong),
        ("wParamL", ctypes.c_ushort),
        ("wParamH", ctypes.c_ushort),
    ]


class _INPUT_UNION(ctypes.Union):
    _fields_ = [
        ("mi", _MOUSEINPUT),
        ("ki", _KEYBDINPUT),
        ("hi", _HARDWAREINPUT),
    ]


class _INPUT(ctypes.Structure):
    _fields_ = [
        ("type", ctypes.c_ulong),
        ("union", _INPUT_UNION),
    ]


def _extract_run_state(conv: dict[str, Any]) -> str:
    state = conv.get("state") if isinstance(conv.get("state"), dict) else {}
    return str(state.get("runState") or "RUN_STATE_IDLE")


def _extract_single_line_title(conv: dict[str, Any]) -> str:
    ann = conv.get("annotations") if isinstance(conv.get("annotations"), dict) else {}
    state = conv.get("state") if isinstance(conv.get("state"), dict) else {}
    raw = str(ann.get("title") or state.get("summary") or "").strip()
    if not raw:
        return ""
    return " ".join(part.strip() for part in raw.splitlines() if part.strip()).strip()


class Win32AntigravityWindowDriver:
    """Restricted Win32 driver that targets only antigravity.exe windows with whitelisted stop hotkeys."""

    def __init__(self) -> None:
        self._supported = sys.platform == "win32"

    def _send_vk(self, vk: int, *, key_up: bool = False) -> None:
        if not self._supported:
            return
        user32 = ctypes.windll.user32
        flags = _KEYEVENTF_KEYUP if key_up else 0
        inp = _INPUT(
            type=_INPUT_KEYBOARD,
            union=_INPUT_UNION(ki=_KEYBDINPUT(wVk=vk, wScan=0, dwFlags=flags, time=0, dwExtraInfo=0)),
        )
        sent = user32.SendInput(1, ctypes.byref(inp), ctypes.sizeof(_INPUT))
        if not sent:
            user32.keybd_event(vk, 0, flags, 0)

    def _send_unicode_unit(self, code_unit: int) -> None:
        if not self._supported:
            return
        user32 = ctypes.windll.user32
        inp_down = _INPUT(
            type=_INPUT_KEYBOARD,
            union=_INPUT_UNION(
                ki=_KEYBDINPUT(wVk=0, wScan=code_unit, dwFlags=_KEYEVENTF_UNICODE, time=0, dwExtraInfo=0)
            ),
        )
        inp_up = _INPUT(
            type=_INPUT_KEYBOARD,
            union=_INPUT_UNION(
                ki=_KEYBDINPUT(
                    wVk=0,
                    wScan=code_unit,
                    dwFlags=_KEYEVENTF_UNICODE | _KEYEVENTF_KEYUP,
                    time=0,
                    dwExtraInfo=0,
                )
            ),
        )
        arr = (_INPUT * 2)(inp_down, inp_up)
        user32.SendInput(2, arr, ctypes.sizeof(_INPUT))

    def find_antigravity_window(self) -> dict[str, Any] | None:
        if not self._supported:
            return None
        try:
            user32 = ctypes.windll.user32
            kernel32 = ctypes.windll.kernel32
        except Exception:
            return None

        fg_hwnd = int(user32.GetForegroundWindow() or 0)
        if fg_hwnd == 0:
            # No active foreground window (e.g. locked workstation / disconnected desktop)
            return None

        candidates: list[dict[str, Any]] = []
        enum_cb_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

        def _cb(hwnd: Any, _lparam: Any) -> int:
            try:
                if not user32.IsWindowVisible(hwnd):
                    return 1
                pid = wintypes.DWORD(0)
                user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
                if not pid.value:
                    return 1
                handle = kernel32.OpenProcess(_PROCESS_QUERY_LIMITED_INFORMATION, False, pid.value)
                if not handle:
                    return 1
                try:
                    buf_len = wintypes.DWORD(1024)
                    buf = ctypes.create_unicode_buffer(buf_len.value)
                    if not kernel32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(buf_len)):
                        return 1
                    exe_name = os.path.basename(buf.value or "").lower()
                finally:
                    kernel32.CloseHandle(handle)

                if exe_name != "antigravity.exe":
                    return 1

                title_len = int(user32.GetWindowTextLengthW(hwnd) or 0)
                title = ""
                if title_len > 0:
                    tbuf = ctypes.create_unicode_buffer(title_len + 1)
                    user32.GetWindowTextW(hwnd, tbuf, title_len + 1)
                    title = str(tbuf.value or "").strip()
                if title:
                    candidates.append({"hwnd": int(hwnd), "title": title})
            except Exception:
                pass
            return 1

        try:
            user32.EnumWindows(enum_cb_type(_cb), 0)
        except Exception:
            return None

        if not candidates:
            return None
        for c in candidates:
            if c["hwnd"] == fg_hwnd:
                return c
        for c in candidates:
            if "antigravity" in c["title"].lower():
                return c
        return candidates[0]

    def focus_window(self, hwnd: int) -> bool:
        if not self._supported or not hwnd:
            return False
        try:
            user32 = ctypes.windll.user32
            if not user32.GetForegroundWindow():
                return False
            if user32.IsIconic(hwnd):
                user32.ShowWindow(hwnd, _SW_RESTORE)
            ok = bool(user32.SetForegroundWindow(hwnd))
            if not ok:
                ok = int(user32.GetForegroundWindow() or 0) == int(hwnd)
            return ok
        except Exception:
            return False

    def send_escape(self) -> None:
        try:
            self._send_vk(_VK_ESCAPE, key_up=False)
        finally:
            self._send_vk(_VK_ESCAPE, key_up=True)

    def send_enter(self) -> None:
        try:
            self._send_vk(_VK_RETURN, key_up=False)
        finally:
            self._send_vk(_VK_RETURN, key_up=True)

    def send_ctrl_k(self) -> None:
        self._send_ctrl_combo(_VK_K)

    def send_ctrl_d(self) -> None:
        self._send_ctrl_combo(_VK_D)

    def _send_ctrl_combo(self, vk: int) -> None:
        ctrl_down = False
        key_down = False
        try:
            self._send_vk(_VK_CONTROL, key_up=False)
            ctrl_down = True
            self._send_vk(vk, key_up=False)
            key_down = True
        finally:
            if key_down:
                self._send_vk(vk, key_up=True)
            if ctrl_down:
                self._send_vk(_VK_CONTROL, key_up=True)

    def type_search_text(self, text: str) -> None:
        clean = " ".join(str(text or "").splitlines()).strip()[:48]
        for ch in clean:
            utf16 = ch.encode("utf-16-le")
            for idx in range(0, len(utf16), 2):
                unit = int.from_bytes(utf16[idx : idx + 2], "little")
                self._send_unicode_unit(unit)


class ConversationStopper:
    """Stops a running Antigravity conversation via desktop hotkey with agentapi high-priority interrupt fallback."""

    def __init__(
        self,
        *,
        conv_client: ConversationServiceClient,
        agent_api: AgentApiClient,
        window_driver: Any | None = None,
        on_activity: Callable[[], None] | None = None,
        max_poll_sec: float = 2.5,
        poll_interval_sec: float = 0.25,
        sleep_fn: Callable[[float], Awaitable[None]] | None = None,
        now_monotonic: Callable[[], float] | None = None,
    ) -> None:
        self.conv_client = conv_client
        self.agent_api = agent_api
        self._window_driver = window_driver if window_driver is not None else Win32AntigravityWindowDriver()
        self._on_activity = on_activity
        self._max_poll_sec = max(0.25, float(max_poll_sec))
        self._poll_interval_sec = max(0.05, float(poll_interval_sec))
        self._sleep = sleep_fn or asyncio.sleep
        self._now_monotonic = now_monotonic or time.monotonic
        self._lock = asyncio.Lock()

    def _notify_activity(self) -> None:
        if self._on_activity is not None:
            try:
                self._on_activity()
            except Exception:
                pass

    async def stop(self, conversation_id: str) -> dict[str, Any]:
        cid = validate_conversation_id(conversation_id)
        conv = await self.conv_client.get_conversation(cid)
        run_state = _extract_run_state(conv)
        if run_state in ("RUN_STATE_IDLE", "RUN_STATE_CANCELLING"):
            return {
                "ok": True,
                "stopped": False,
                "alreadyIdle": True,
                "runState": run_state,
                "method": "noop",
                "message": "当前会话已停止或处于空闲状态",
            }

        title = _extract_single_line_title(conv)
        hotkey_sent = False

        async with self._lock:
            win = (
                await asyncio.to_thread(self._window_driver.find_antigravity_window)
                if self._window_driver is not None
                else None
            )
            if win is not None and title:
                hwnd = int(win.get("hwnd") or 0)
                focused = await asyncio.to_thread(self._window_driver.focus_window, hwnd)
                if focused:
                    win_title = str(win.get("title") or "")
                    prefix24 = title[:24]
                    if prefix24 and prefix24.lower() in win_title.lower():
                        await asyncio.to_thread(self._window_driver.send_escape)
                        await self._sleep(0.06)
                        await asyncio.to_thread(self._window_driver.send_ctrl_d)
                    else:
                        await asyncio.to_thread(self._window_driver.send_escape)
                        await self._sleep(0.06)
                        await asyncio.to_thread(self._window_driver.send_ctrl_k)
                        await self._sleep(0.25)
                        await asyncio.to_thread(self._window_driver.type_search_text, title[:48])
                        await self._sleep(0.12)
                        await asyncio.to_thread(self._window_driver.send_enter)
                        await self._sleep(0.20)
                        await asyncio.to_thread(self._window_driver.send_ctrl_d)
                    hotkey_sent = True

            if hotkey_sent:
                deadline = self._now_monotonic() + self._max_poll_sec
                while True:
                    await self._sleep(self._poll_interval_sec)
                    latest = await self.conv_client.get_conversation(cid)
                    next_state = _extract_run_state(latest)
                    if next_state in ("RUN_STATE_IDLE", "RUN_STATE_CANCELLING"):
                        self._notify_activity()
                        return {
                            "ok": True,
                            "stopped": True,
                            "runState": next_state,
                            "method": "desktop_hotkey",
                        }
                    if self._now_monotonic() >= deadline:
                        break

        # Fallback: verify latest state before sending high-priority interrupt message
        latest = await self.conv_client.get_conversation(cid)
        latest_state = _extract_run_state(latest)
        if latest_state in ("RUN_STATE_IDLE", "RUN_STATE_CANCELLING"):
            if hotkey_sent:
                self._notify_activity()
                return {
                    "ok": True,
                    "stopped": True,
                    "runState": latest_state,
                    "method": "desktop_hotkey",
                }
            return {
                "ok": True,
                "stopped": False,
                "alreadyIdle": True,
                "runState": latest_state,
                "method": "noop",
                "message": "当前会话已停止或处于空闲状态",
            }

        if latest_state == "RUN_STATE_RUNNING":
            await self.agent_api.send_message(cid, INTERRUPT_MESSAGE_TEXT)
            self._notify_activity()
            return {
                "ok": True,
                "stopped": False,
                "interruptQueued": True,
                "runState": latest_state,
                "method": "interrupt_message",
                "message": "桌面快捷键未立即生效（可能处于锁屏状态），已向会话发送高优停止指令",
            }

        return {
            "ok": True,
            "stopped": False,
            "alreadyIdle": True,
            "runState": latest_state,
            "method": "noop",
            "message": "当前会话已停止或处于空闲状态",
        }
