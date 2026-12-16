"""On-demand Windows desktop live view (PIL.ImageGrab) and pure ctypes Win32 input control."""

from __future__ import annotations

import base64
import ctypes
from ctypes import wintypes
import io
import math
import sys
import time
from typing import Any, Callable

from PIL import Image

from agy_bridge.antigravity_api import AntigravityError

try:
    from PIL import ImageGrab
except ImportError:  # pragma: no cover - non-desktop platforms
    ImageGrab = None  # type: ignore[assignment]


# Win32 constants
_INPUT_MOUSE = 0
_INPUT_KEYBOARD = 1
_KEYEVENTF_EXTENDEDKEY = 0x0001
_KEYEVENTF_KEYUP = 0x0002
_KEYEVENTF_UNICODE = 0x0004
_MOUSEEVENTF_LEFTDOWN = 0x0002
_MOUSEEVENTF_LEFTUP = 0x0004
_MOUSEEVENTF_RIGHTDOWN = 0x0008
_MOUSEEVENTF_RIGHTUP = 0x0010
_MOUSEEVENTF_WHEEL = 0x0800
_MOUSEEVENTF_HWHEEL = 0x01000
_WHEEL_DELTA = 120

MAX_ARM_TTL_SEC = 900
MAX_TYPE_TEXT_LEN = 500
MAX_HOTKEY_KEYS = 4
MAX_SCROLL_DELTA = 20

_HOTKEY_ALIASES: dict[str, str] = {
    "lwin": "win",
    "rwin": "win",
    "meta": "win",
    "cmd": "win",
    "control": "ctrl",
    "lctrl": "ctrl",
    "rctrl": "ctrl",
    "escape": "esc",
    "delete": "del",
    "menu": "alt",
    "lalt": "alt",
    "ralt": "alt",
    "lshift": "shift",
    "rshift": "shift",
}

FORBIDDEN_HOTKEYS: tuple[frozenset[str], ...] = (
    frozenset({"win", "r"}),
    frozenset({"win", "x"}),
    frozenset({"win", "l"}),
    frozenset({"ctrl", "shift", "esc"}),
    frozenset({"alt", "f4"}),
    frozenset({"ctrl", "alt", "del"}),
)

VIRTUAL_KEY_MAP: dict[str, int] = {
    "backspace": 0x08,
    "tab": 0x09,
    "enter": 0x0D,
    "return": 0x0D,
    "shift": 0x10,
    "lshift": 0x10,
    "rshift": 0x10,
    "ctrl": 0x11,
    "control": 0x11,
    "lctrl": 0x11,
    "rctrl": 0x11,
    "alt": 0x12,
    "menu": 0x12,
    "lalt": 0x12,
    "ralt": 0x12,
    "pause": 0x13,
    "capslock": 0x14,
    "escape": 0x1B,
    "esc": 0x1B,
    "space": 0x20,
    " ": 0x20,
    "pageup": 0x21,
    "pagedown": 0x22,
    "end": 0x23,
    "home": 0x24,
    "arrowleft": 0x25,
    "left": 0x25,
    "arrowup": 0x26,
    "up": 0x26,
    "arrowright": 0x27,
    "right": 0x27,
    "arrowdown": 0x28,
    "down": 0x28,
    "insert": 0x2D,
    "delete": 0x2E,
    "del": 0x2E,
    "win": 0x5B,
    "lwin": 0x5B,
    "meta": 0x5B,
    "cmd": 0x5B,
    "rwin": 0x5C,
    "f1": 0x70,
    "f2": 0x71,
    "f3": 0x72,
    "f4": 0x73,
    "f5": 0x74,
    "f6": 0x75,
    "f7": 0x76,
    "f8": 0x77,
    "f9": 0x78,
    "f10": 0x79,
    "f11": 0x7A,
    "f12": 0x7B,
}

_ULONG_PTR = ctypes.c_uint64 if ctypes.sizeof(ctypes.c_void_p) == 8 else ctypes.c_uint32


class _POINT(ctypes.Structure):
    _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]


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


def _normalize_hotkey_token(key_name: str) -> str:
    low = str(key_name or "").strip().lower()
    return _HOTKEY_ALIASES.get(low, low)


def _check_forbidden_hotkey(keys: list[str]) -> None:
    normalized = {_normalize_hotkey_token(k) for k in keys if str(k or "").strip()}
    for forbidden in FORBIDDEN_HOTKEYS:
        if forbidden.issubset(normalized):
            raise AntigravityError(
                "FORBIDDEN_HOTKEY",
                f"Dangerous OS hotkey is blocked: {'+'.join(keys)}",
                status=403,
            )


def _require_finite_float(val: Any, name: str) -> float:
    if isinstance(val, bool):
        raise AntigravityError("INVALID_ARGUMENT", f"Invalid numeric parameter: {name}", status=400)
    try:
        num = float(val)
    except (TypeError, ValueError) as exc:
        raise AntigravityError("INVALID_ARGUMENT", f"Invalid numeric parameter: {name}", status=400) from exc
    if not math.isfinite(num):
        raise AntigravityError("INVALID_ARGUMENT", f"Non-finite numeric parameter: {name}", status=400)
    return num


def resolve_virtual_key(key_name: str) -> int:
    raw = str(key_name or "").strip()
    if not raw:
        raise AntigravityError("INVALID_KEY", "Key name cannot be empty", status=400)
    low = raw.lower()
    if low in VIRTUAL_KEY_MAP:
        return VIRTUAL_KEY_MAP[low]
    if len(raw) == 1:
        ch = raw.upper()
        if "A" <= ch <= "Z" or "0" <= ch <= "9":
            return ord(ch)
    raise AntigravityError("UNSUPPORTED_KEY", f"Unsupported virtual key: {key_name}", status=400)


class _MONITORINFO(ctypes.Structure):
    _fields_ = [
        ("cbSize", wintypes.DWORD),
        ("rcMonitor", wintypes.RECT),
        ("rcWork", wintypes.RECT),
        ("dwFlags", wintypes.DWORD),
    ]


def _enable_dpi_awareness() -> None:
    if sys.platform != "win32":
        return
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
        return
    except Exception:
        pass
    try:
        ctypes.windll.user32.SetProcessDPIAware()
    except Exception:
        pass


def enumerate_windows_monitors() -> list[dict[str, Any]]:
    """Enumerate physical Windows monitors + combined 'all' screen if multiple displays exist."""
    if sys.platform != "win32":
        return [{"id": "0", "label": "主屏 1", "left": 0, "top": 0, "right": 1920, "bottom": 1080, "width": 1920, "height": 1080, "primary": True}]

    _enable_dpi_awareness()
    user32 = ctypes.windll.user32
    raw_list: list[dict[str, Any]] = []

    cb_type = ctypes.WINFUNCTYPE(
        wintypes.BOOL,
        wintypes.HMONITOR,
        wintypes.HDC,
        ctypes.POINTER(wintypes.RECT),
        wintypes.LPARAM,
    )

    def _cb(hmon: Any, _hdc: Any, _rect: Any, _lparam: Any) -> int:
        mi = _MONITORINFO()
        mi.cbSize = ctypes.sizeof(_MONITORINFO)
        if user32.GetMonitorInfoW(hmon, ctypes.byref(mi)):
            r = mi.rcMonitor
            w = max(1, int(r.right - r.left))
            h = max(1, int(r.bottom - r.top))
            raw_list.append(
                {
                    "left": int(r.left),
                    "top": int(r.top),
                    "right": int(r.right),
                    "bottom": int(r.bottom),
                    "width": w,
                    "height": h,
                    "primary": bool(mi.dwFlags & 1),
                }
            )
        return 1

    try:
        user32.EnumDisplayMonitors(0, 0, cb_type(_cb), 0)
    except Exception:
        raw_list = []

    if not raw_list:
        sw = max(1, int(user32.GetSystemMetrics(0)))
        sh = max(1, int(user32.GetSystemMetrics(1)))
        return [{"id": "0", "label": "主屏 1", "left": 0, "top": 0, "right": sw, "bottom": sh, "width": sw, "height": sh, "primary": True}]

    raw_list.sort(key=lambda m: (0 if m["primary"] else 1, m["left"], m["top"]))
    monitors: list[dict[str, Any]] = []
    for idx, m in enumerate(raw_list):
        label = f"主屏 {idx + 1}" if m["primary"] else f"副屏 {idx + 1}"
        monitors.append({"id": str(idx), "label": label, **m})

    if len(monitors) >= 2:
        min_l = min(m["left"] for m in monitors)
        min_t = min(m["top"] for m in monitors)
        max_r = max(m["right"] for m in monitors)
        max_b = max(m["bottom"] for m in monitors)
        monitors.append(
            {
                "id": "all",
                "label": "全部屏幕",
                "left": min_l,
                "top": min_t,
                "right": max_r,
                "bottom": max_b,
                "width": max(1, max_r - min_l),
                "height": max(1, max_b - min_t),
                "primary": False,
            }
        )
    return monitors


class PilScreenBackend:
    """Monitor-aware screen capture using Pillow ImageGrab (no cv2/pyautogui)."""

    supports_bbox = True

    def list_monitors(self) -> list[dict[str, Any]]:
        return enumerate_windows_monitors()

    def capture(self, *, bbox: tuple[int, int, int, int] | None = None, all_screens: bool = False) -> Image.Image:
        if ImageGrab is None:
            raise AntigravityError("DESKTOP_UNSUPPORTED", "PIL.ImageGrab is unavailable on this host", status=501)
        _enable_dpi_awareness()
        if bbox is not None:
            img = ImageGrab.grab(bbox=bbox, all_screens=True)
        else:
            img = ImageGrab.grab(all_screens=bool(all_screens))
        if img.mode != "RGB":
            img = img.convert("RGB")
        return img


class Win32InputBackend:
    """Pure ctypes user32.dll mouse and Unicode keyboard control backend."""

    def __init__(self) -> None:
        if sys.platform != "win32":
            raise AntigravityError("DESKTOP_UNSUPPORTED", "Win32 input is only supported on Windows", status=501)
        _enable_dpi_awareness()
        self._user32 = ctypes.windll.user32

    def get_screen_size(self) -> tuple[int, int]:
        w = int(self._user32.GetSystemMetrics(0))
        h = int(self._user32.GetSystemMetrics(1))
        return max(1, w), max(1, h)

    def get_cursor_pos(self) -> tuple[int, int]:
        pt = _POINT()
        self._user32.GetCursorPos(ctypes.byref(pt))
        return int(pt.x), int(pt.y)

    def move_abs(self, x: int, y: int) -> None:
        self._user32.SetCursorPos(int(x), int(y))

    def _send_mouse_flag(self, flags: int, mouse_data: int = 0) -> None:
        inp = _INPUT(
            type=0,  # INPUT_MOUSE
            union=_INPUT_UNION(
                mi=_MOUSEINPUT(dx=0, dy=0, mouseData=mouse_data, dwFlags=flags, time=0, dwExtraInfo=0)
            ),
        )
        sent = self._user32.SendInput(1, ctypes.byref(inp), ctypes.sizeof(_INPUT))
        if not sent:
            self._user32.mouse_event(flags, 0, 0, mouse_data, 0)

    def click(self, button: str = "left", count: int = 1) -> None:
        if button == "right":
            down, up = _MOUSEEVENTF_RIGHTDOWN, _MOUSEEVENTF_RIGHTUP
        else:
            down, up = _MOUSEEVENTF_LEFTDOWN, _MOUSEEVENTF_LEFTUP
        time.sleep(0.02)
        for i in range(max(1, int(count))):
            self._send_mouse_flag(down)
            time.sleep(0.025)
            self._send_mouse_flag(up)
            if i + 1 < count:
                time.sleep(0.06)

    def scroll(self, dx: int, dy: int) -> None:
        if dy:
            delta = int(round(dy * _WHEEL_DELTA))
            self._user32.mouse_event(_MOUSEEVENTF_WHEEL, 0, 0, ctypes.c_uint32(delta).value, 0)
        if dx:
            delta_x = int(round(dx * _WHEEL_DELTA))
            self._user32.mouse_event(_MOUSEEVENTF_HWHEEL, 0, 0, ctypes.c_uint32(delta_x).value, 0)

    def _send_unicode_unit(self, code_unit: int) -> None:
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
        self._user32.SendInput(2, arr, ctypes.sizeof(_INPUT))

    def type_text(self, text: str) -> None:
        for ch in str(text or ""):
            if ch == "\r":
                continue
            if ch == "\n":
                self.press_key("Enter")
                continue
            utf16 = ch.encode("utf-16-le")
            for idx in range(0, len(utf16), 2):
                unit = int.from_bytes(utf16[idx : idx + 2], "little")
                self._send_unicode_unit(unit)

    def press_key(self, key: str) -> None:
        vk = resolve_virtual_key(key)
        try:
            self._user32.keybd_event(vk, 0, 0, 0)
        finally:
            self._user32.keybd_event(vk, 0, _KEYEVENTF_KEYUP, 0)

    def hotkey(self, keys: list[str]) -> None:
        vks = [resolve_virtual_key(k) for k in keys if str(k or "").strip()]
        if not vks:
            return
        pressed: list[int] = []
        try:
            for vk in vks:
                self._user32.keybd_event(vk, 0, 0, 0)
                pressed.append(vk)
        finally:
            for vk in reversed(pressed):
                self._user32.keybd_event(vk, 0, _KEYEVENTF_KEYUP, 0)


class DesktopController:
    """High-level on-demand screen snapshot & lease-protected remote input facade."""

    def __init__(
        self,
        *,
        screen_backend: Any | None = None,
        input_backend: Any | None = None,
        now_fn: Callable[[], int] | None = None,
        now_monotonic: Callable[[], float] | None = None,
    ) -> None:
        self._screen = screen_backend
        self._input = input_backend
        self._now_ms = now_fn or (lambda: int(time.time() * 1000))
        self._now_monotonic = now_monotonic or time.monotonic
        self._armed_until: float = 0.0
        self._active_screen_id: str = "0"

        if self._screen is None and ImageGrab is not None:
            self._screen = PilScreenBackend()
        if self._input is None and sys.platform == "win32":
            try:
                self._input = Win32InputBackend()
            except Exception:
                self._input = None

    @property
    def supported(self) -> bool:
        return self._screen is not None and self._input is not None

    @property
    def is_armed(self) -> bool:
        return self._armed_until > 0.0 and self._now_monotonic() < self._armed_until

    def arm(self, *, armed: bool, ttl_sec: int = 600) -> dict[str, Any]:
        if not armed or int(ttl_sec or 0) <= 0:
            self.disarm()
            return {"ok": True, "armed": False, "ttlSec": 0}
        clamped_ttl = max(1, min(MAX_ARM_TTL_SEC, int(ttl_sec)))
        self._armed_until = self._now_monotonic() + float(clamped_ttl)
        return {"ok": True, "armed": True, "ttlSec": clamped_ttl}

    def disarm(self) -> None:
        self._armed_until = 0.0

    def get_monitors(self) -> list[dict[str, Any]]:
        if self._screen is not None and hasattr(self._screen, "list_monitors"):
            mons = self._screen.list_monitors()
            if isinstance(mons, list) and mons:
                return mons
        if self._input is not None and hasattr(self._input, "get_screen_size"):
            sw, sh = self._input.get_screen_size()
        else:
            sw, sh = 1920, 1080
        return [
            {
                "id": "0",
                "label": "主屏 1",
                "left": 0,
                "top": 0,
                "right": sw,
                "bottom": sh,
                "width": sw,
                "height": sh,
                "primary": True,
            }
        ]

    def set_screen(self, screen_id: str | None) -> str:
        mon = self._resolve_monitor(screen_id)
        self._active_screen_id = mon["id"]
        return mon["id"]

    def _resolve_monitor(self, screen_id: str | None = None) -> dict[str, Any]:
        mons = self.get_monitors()
        target = str(screen_id or self._active_screen_id or "0").strip()
        for m in mons:
            if m["id"] == target:
                return m
        return mons[0]

    def snapshot(
        self,
        *,
        max_width: int = 1280,
        quality: int = 65,
        screen_id: str | None = None,
    ) -> dict[str, Any]:
        if self._screen is None:
            raise AntigravityError("DESKTOP_UNSUPPORTED", "Desktop capture backend unavailable", status=501)

        monitors = self.get_monitors()
        target = str(screen_id or self._active_screen_id or "0").strip()
        mon = next((m for m in monitors if m["id"] == target), monitors[0])
        if screen_id:
            self._active_screen_id = mon["id"]

        if getattr(self._screen, "supports_bbox", False):
            bbox = (mon["left"], mon["top"], mon["right"], mon["bottom"])
            img: Image.Image = self._screen.capture(
                bbox=bbox,
                all_screens=(len(monitors) > 1 or mon["id"] == "all"),
            )
        else:
            img = self._screen.capture()

        screen_w, screen_h = img.size
        target_max_w = max(320, min(2560, int(max_width or 1280)))
        jpeg_quality = max(20, min(95, int(quality or 65)))

        if screen_w > target_max_w:
            ratio = target_max_w / float(screen_w)
            out_w = target_max_w
            out_h = max(1, int(round(screen_h * ratio)))
            img = img.resize((out_w, out_h), Image.Resampling.LANCZOS)
        else:
            out_w, out_h = screen_w, screen_h

        if img.mode != "RGB":
            img = img.convert("RGB")

        buf = io.BytesIO()
        save_kwargs: dict[str, Any] = {
            "format": "JPEG",
            "quality": jpeg_quality,
            "optimize": True,
        }
        if jpeg_quality >= 75:
            save_kwargs["subsampling"] = 0
        img.save(buf, **save_kwargs)
        b64 = base64.b64encode(buf.getvalue()).decode("ascii")

        return {
            "jpegBase64": b64,
            "width": out_w,
            "height": out_h,
            "screenWidth": screen_w,
            "screenHeight": screen_h,
            "screenId": mon["id"],
            "monitors": [
                {
                    "id": m["id"],
                    "label": m["label"],
                    "width": m["width"],
                    "height": m["height"],
                    "primary": bool(m.get("primary")),
                }
                for m in monitors
            ],
            "ts": int(self._now_ms()),
        }

    def _move_if_coords(self, params: dict[str, Any]) -> None:
        x = params.get("x")
        y = params.get("y")
        dx = params.get("dx")
        dy = params.get("dy")
        monitors = self.get_monitors()
        req_sid = params.get("screenId")
        target_sid = str(req_sid or self._active_screen_id or "0").strip()
        mon = next((m for m in monitors if m["id"] == target_sid), monitors[0])

        if x is not None and y is not None:
            nx = max(0.0, min(1.0, _require_finite_float(x, "x")))
            ny = max(0.0, min(1.0, _require_finite_float(y, "y")))
            px = int(mon["left"]) + int(nx * max(0, int(mon["width"]) - 1))
            py = int(mon["top"]) + int(ny * max(0, int(mon["height"]) - 1))
            self._input.move_abs(px, py)
        elif dx is not None or dy is not None:
            fdx = _require_finite_float(dx, "dx") if dx is not None else 0.0
            fdy = _require_finite_float(dy, "dy") if dy is not None else 0.0
            cx, cy = self._input.get_cursor_pos()
            min_x = min(int(m["left"]) for m in monitors)
            min_y = min(int(m["top"]) for m in monitors)
            max_x = max(int(m["right"]) - 1 for m in monitors)
            max_y = max(int(m["bottom"]) - 1 for m in monitors)
            px = max(min_x, min(max_x, int(round(cx + fdx))))
            py = max(min_y, min(max_y, int(round(cy + fdy))))
            self._input.move_abs(px, py)

    def control(self, params: dict[str, Any]) -> dict[str, Any]:
        if self._input is None:
            raise AntigravityError("DESKTOP_UNSUPPORTED", "Desktop input backend unavailable", status=501)
        if not self.is_armed:
            raise AntigravityError(
                "DESKTOP_LOCKED",
                "Desktop control is locked; unlock before sending input",
                status=403,
            )

        action = str(params.get("action") or "").strip().lower()
        if action == "move":
            self._move_if_coords(params)
        elif action == "click":
            self._move_if_coords(params)
            self._input.click("left", 1)
        elif action == "dblclick":
            self._move_if_coords(params)
            self._input.click("left", 2)
        elif action == "rclick":
            self._move_if_coords(params)
            self._input.click("right", 1)
        elif action == "scroll":
            if params.get("x") is not None and params.get("y") is not None:
                move_params: dict[str, Any] = {"x": params["x"], "y": params["y"]}
                if params.get("screenId") is not None:
                    move_params["screenId"] = params["screenId"]
                self._move_if_coords(move_params)
            raw_dx = _require_finite_float(params.get("dx"), "dx") if params.get("dx") is not None else 0.0
            raw_dy = _require_finite_float(params.get("dy"), "dy") if params.get("dy") is not None else 0.0
            dx = max(-MAX_SCROLL_DELTA, min(MAX_SCROLL_DELTA, int(round(raw_dx))))
            dy = max(-MAX_SCROLL_DELTA, min(MAX_SCROLL_DELTA, int(round(raw_dy))))
            self._input.scroll(dx, dy)
        elif action == "type":
            text = str(params.get("text") or "")
            if len(text) > MAX_TYPE_TEXT_LEN:
                raise AntigravityError(
                    "INVALID_ARGUMENT",
                    f"type text exceeds maximum length of {MAX_TYPE_TEXT_LEN} characters",
                    status=400,
                )
            self._input.type_text(text)
        elif action == "key":
            self._input.press_key(str(params.get("key") or ""))
        elif action == "hotkey":
            keys = params.get("keys")
            if not isinstance(keys, list) or not keys:
                raise AntigravityError("INVALID_ARGUMENT", "hotkey requires non-empty keys list", status=400)
            cleaned = [str(k).strip() for k in keys if str(k or "").strip()]
            if not cleaned:
                raise AntigravityError("INVALID_ARGUMENT", "hotkey requires non-empty keys list", status=400)
            if len(cleaned) > MAX_HOTKEY_KEYS:
                raise AntigravityError(
                    "INVALID_ARGUMENT",
                    f"hotkey supports at most {MAX_HOTKEY_KEYS} keys",
                    status=400,
                )
            _check_forbidden_hotkey(cleaned)
            self._input.hotkey(cleaned)
        else:
            raise AntigravityError("INVALID_ACTION", f"Unsupported desktop action: {action}", status=400)

        return {"ok": True}
