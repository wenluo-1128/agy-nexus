"""On-demand Windows desktop live view (PIL.ImageGrab) and pure ctypes Win32 input control."""

from __future__ import annotations

import base64
import ctypes
from ctypes import wintypes
import fractions
import io
import math
import sys
import threading
import time
from typing import Any, Callable

from PIL import Image, ImageChops

from agy_bridge.antigravity_api import AntigravityError

try:
    from PIL import ImageGrab
except ImportError:  # pragma: no cover - non-desktop platforms
    ImageGrab = None  # type: ignore[assignment]

try:
    import av

    AV_AVAILABLE = True
except ImportError:  # pragma: no cover - optional VP8 runtime
    av = None  # type: ignore[assignment]
    AV_AVAILABLE = False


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


class _BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [
        ("biSize", wintypes.DWORD),
        ("biWidth", ctypes.c_long),
        ("biHeight", ctypes.c_long),
        ("biPlanes", ctypes.c_ushort),
        ("biBitCount", ctypes.c_ushort),
        ("biCompression", wintypes.DWORD),
        ("biSizeImage", wintypes.DWORD),
        ("biXPelsPerMeter", ctypes.c_long),
        ("biYPelsPerMeter", ctypes.c_long),
        ("biClrUsed", wintypes.DWORD),
        ("biClrImportant", wintypes.DWORD),
    ]


class _Win32GdiGrabber:
    """Thread-local reusable Win32 GDI BitBlt screen grabber for high-FPS capture."""

    def __init__(self) -> None:
        self._tls = threading.local()

    def grab_bbox(self, left: int, top: int, right: int, bottom: int) -> Image.Image | None:
        if sys.platform != "win32":
            return None
        width = int(right) - int(left)
        height = int(bottom) - int(top)
        if width <= 0 or height <= 0:
            return None

        user32 = ctypes.windll.user32
        gdi32 = ctypes.windll.gdi32
        state = getattr(self._tls, "state", None)
        hdc_screen = user32.GetDC(0)
        if not hdc_screen:
            return None

        try:
            if state is None or state["w"] != width or state["h"] != height:
                if state is not None:
                    try:
                        gdi32.DeleteObject(state["hbmp"])
                        gdi32.DeleteDC(state["hdc_mem"])
                    except Exception:
                        pass
                hdc_mem = gdi32.CreateCompatibleDC(hdc_screen)
                hbmp = gdi32.CreateCompatibleBitmap(hdc_screen, width, height)
                if not hdc_mem or not hbmp:
                    if hbmp:
                        gdi32.DeleteObject(hbmp)
                    if hdc_mem:
                        gdi32.DeleteDC(hdc_mem)
                    self._tls.state = None
                    return None
                gdi32.SelectObject(hdc_mem, hbmp)
                bmi = _BITMAPINFOHEADER()
                bmi.biSize = ctypes.sizeof(_BITMAPINFOHEADER)
                bmi.biWidth = width
                bmi.biHeight = -height  # top-down DIB
                bmi.biPlanes = 1
                bmi.biBitCount = 32
                bmi.biCompression = 0  # BI_RGB
                buf = (ctypes.c_ubyte * (width * height * 4))()
                state = {"w": width, "h": height, "hdc_mem": hdc_mem, "hbmp": hbmp, "bmi": bmi, "buf": buf}
                self._tls.state = state

            if not gdi32.BitBlt(state["hdc_mem"], 0, 0, width, height, hdc_screen, int(left), int(top), 0x00CC0020):
                return None
            scanlines = gdi32.GetDIBits(
                state["hdc_mem"], state["hbmp"], 0, height, state["buf"], ctypes.byref(state["bmi"]), 0
            )
            if not scanlines:
                return None
            return Image.frombuffer("RGB", (width, height), state["buf"], "raw", "BGRX", 0, 1).copy()
        finally:
            user32.ReleaseDC(0, hdc_screen)


class PilScreenBackend:
    """Monitor-aware screen capture using cached Win32 BitBlt with Pillow ImageGrab fallback."""

    supports_bbox = True
    MONITOR_CACHE_TTL_SEC = 5.0

    def __init__(self) -> None:
        self._gdi = _Win32GdiGrabber() if sys.platform == "win32" else None
        self._mon_cache: list[dict[str, Any]] | None = None
        self._mon_cache_sig: tuple[int, ...] | None = None
        self._mon_cache_at: float = 0.0

    @staticmethod
    def _virtual_screen_sig() -> tuple[int, ...]:
        if sys.platform != "win32":
            return ()
        u32 = ctypes.windll.user32
        return (int(u32.GetSystemMetrics(76)), int(u32.GetSystemMetrics(77)), int(u32.GetSystemMetrics(78)), int(u32.GetSystemMetrics(79)))

    def list_monitors(self) -> list[dict[str, Any]]:
        now = time.monotonic()
        sig = self._virtual_screen_sig()
        if (
            self._mon_cache is not None
            and self._mon_cache_sig == sig
            and (now - self._mon_cache_at) < self.MONITOR_CACHE_TTL_SEC
        ):
            return self._mon_cache
        mons = enumerate_windows_monitors()
        self._mon_cache = mons
        self._mon_cache_sig = sig
        self._mon_cache_at = now
        return mons

    def capture(self, *, bbox: tuple[int, int, int, int] | None = None, all_screens: bool = False) -> Image.Image:
        _enable_dpi_awareness()
        if self._gdi is not None and bbox is not None:
            img_fast = self._gdi.grab_bbox(bbox[0], bbox[1], bbox[2], bbox[3])
            if img_fast is not None:
                return img_fast
        if ImageGrab is None:
            raise AntigravityError("DESKTOP_UNSUPPORTED", "PIL.ImageGrab is unavailable on this host", status=501)
        if bbox is not None:
            img = ImageGrab.grab(bbox=bbox, all_screens=True)
        else:
            img = ImageGrab.grab(all_screens=bool(all_screens))
        if img.mode != "RGB":
            img = img.convert("RGB")
        return img


class Win32InputBackend:
    """Pure ctypes user32.dll mouse and Unicode keyboard control backend."""

    CLICK_HOLD_SEC = 0.002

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
        for i in range(max(1, int(count))):
            self._send_mouse_flag(down)
            if self.CLICK_HOLD_SEC > 0:
                time.sleep(self.CLICK_HOLD_SEC)
            self._send_mouse_flag(up)
            if i + 1 < count:
                time.sleep(0.03)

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
        self._stream_lock = threading.Lock()
        self._stream_ref_raw: Image.Image | None = None
        self._stream_ref_meta: tuple[Any, ...] | None = None
        self._stream_seq: int = 0
        self._stream_patches_since_kf: int = 0
        self._vp8_ctx: Any | None = None
        self._vp8_meta: tuple[Any, ...] | None = None
        self._vp8_pts: int = 0

        if self._screen is None and (sys.platform == "win32" or ImageGrab is not None):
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
        fast_encode: bool = False,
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
            resampler = Image.Resampling.BILINEAR if fast_encode else Image.Resampling.LANCZOS
            img = img.resize((out_w, out_h), resampler)
        else:
            out_w, out_h = screen_w, screen_h

        if img.mode != "RGB":
            img = img.convert("RGB")

        buf = io.BytesIO()
        save_kwargs: dict[str, Any] = {
            "format": "JPEG",
            "quality": jpeg_quality,
            "optimize": not bool(fast_encode),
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

    def reset_stream_reference(self) -> None:
        with self._stream_lock:
            self._stream_ref_raw = None
            self._stream_ref_meta = None
            self._stream_patches_since_kf = 0
            self._vp8_ctx = None
            self._vp8_meta = None
            self._vp8_pts = 0

    def stream_frame(
        self,
        *,
        max_width: int = 1600,
        quality: int = 84,
        screen_id: str | None = None,
        force_keyframe: bool = False,
        prefer_vp8: bool = False,
        video_codec: str | None = None,
    ) -> dict[str, Any] | None:
        """Capture and delta-encode live stream frame: VP9-YUV444/VP9/VP8 video packet when requested, or JPEG fallback."""
        if self._screen is None:
            raise AntigravityError("DESKTOP_UNSUPPORTED", "Desktop capture backend unavailable", status=501)

        monitors = self.get_monitors()
        target = str(screen_id or self._active_screen_id or "0").strip()
        mon = next((m for m in monitors if m["id"] == target), monitors[0])
        if screen_id:
            self._active_screen_id = mon["id"]

        if getattr(self._screen, "supports_bbox", False):
            bbox_mon = (mon["left"], mon["top"], mon["right"], mon["bottom"])
            raw_img: Image.Image = self._screen.capture(
                bbox=bbox_mon,
                all_screens=(len(monitors) > 1 or mon["id"] == "all"),
            )
        else:
            raw_img = self._screen.capture()

        if raw_img.mode != "RGB":
            raw_img = raw_img.convert("RGB")

        screen_w, screen_h = raw_img.size
        target_max_w = max(320, min(2560, int(max_width or 1600)))
        jpeg_quality = max(20, min(95, int(quality or 84)))
        if screen_w > target_max_w:
            out_w = target_max_w
            out_h = max(1, int(round(screen_h * (target_max_w / float(screen_w)))))
        else:
            out_w, out_h = screen_w, screen_h

        monitors_meta = [
            {
                "id": m["id"],
                "label": m["label"],
                "width": m["width"],
                "height": m["height"],
                "primary": bool(m.get("primary")),
            }
            for m in monitors
        ]

        req_codec = str(video_codec or "").strip().lower()
        if req_codec not in {"vp9_444", "vp9", "vp8"}:
            req_codec = "vp8" if prefer_vp8 else ""

        use_video = bool(req_codec and AV_AVAILABLE and av is not None)
        if use_video:
            vp_w = max(2, out_w & ~1)
            vp_h = max(2, out_h & ~1)
            if req_codec == "vp9_444":
                av_codec_name = "libvpx-vp9"
                pix_fmt = "yuv444p"
                if jpeg_quality >= 91:
                    qmin, qmax, crf, bit_rate = 1, 12, "8", 5_200_000
                elif jpeg_quality >= 86:
                    qmin, qmax, crf, bit_rate = 2, 18, "12", 4_200_000
                elif jpeg_quality >= 80:
                    qmin, qmax, crf, bit_rate = 3, 22, "15", 3_600_000
                else:
                    qmin, qmax, crf, bit_rate = 4, 26, "18", 3_000_000
                enc_opts = {
                    "deadline": "realtime",
                    "cpu-used": "8",
                    "lag-in-frames": "0",
                    "error-resilient": "1",
                    "threads": "4",
                    "tune-content": "screen",
                    "row-mt": "1",
                    "crf": crf,
                }
            elif req_codec == "vp9":
                av_codec_name = "libvpx-vp9"
                pix_fmt = "yuv420p"
                qmin, qmax, crf, bit_rate = (2, 16, "10", 4_000_000) if jpeg_quality >= 86 else (4, 22, "15", 3_200_000)
                enc_opts = {
                    "deadline": "realtime",
                    "cpu-used": "8",
                    "lag-in-frames": "0",
                    "error-resilient": "1",
                    "threads": "4",
                    "tune-content": "screen",
                    "row-mt": "1",
                    "crf": crf,
                }
            else:
                av_codec_name = "libvpx"
                pix_fmt = "yuv420p"
                qmin, qmax, crf, bit_rate = (2, 14, "6", 4_500_000) if jpeg_quality >= 86 else (4, 20, "12", 3_200_000)
                enc_opts = {
                    "deadline": "realtime",
                    "cpu-used": "5",
                    "lag-in-frames": "0",
                    "error-resilient": "1",
                    "threads": "4",
                    "crf": crf,
                }

            vp_cur_meta = (req_codec, mon["id"], screen_w, screen_h, vp_w, vp_h, qmax)
            vp_key = (req_codec, mon["id"], vp_w, vp_h, qmax)
            with self._stream_lock:
                ref_raw = self._stream_ref_raw
                need_kf = (
                    bool(force_keyframe)
                    or ref_raw is None
                    or self._stream_ref_meta != vp_cur_meta
                    or self._vp8_ctx is None
                    or self._vp8_meta != vp_key
                    or self._stream_patches_since_kf >= 300
                )
                if not need_kf and ref_raw is not None:
                    if ImageChops.difference(ref_raw, raw_img).getbbox() is None:
                        return None

                try:
                    if vp_w != screen_w or vp_h != screen_h:
                        vp_img = raw_img.resize((vp_w, vp_h), Image.Resampling.BICUBIC)
                    else:
                        vp_img = raw_img

                    if self._vp8_ctx is None or self._vp8_meta != vp_key:
                        ctx = av.CodecContext.create(av_codec_name, "w")
                        ctx.width = vp_w
                        ctx.height = vp_h
                        ctx.pix_fmt = pix_fmt
                        ctx.time_base = fractions.Fraction(1, 30)
                        ctx.framerate = fractions.Fraction(30, 1)
                        ctx.bit_rate = bit_rate
                        ctx.qmin = qmin
                        ctx.qmax = qmax
                        ctx.gop_size = 300
                        ctx.options = enc_opts
                        ctx.open()
                        self._vp8_ctx = ctx
                        self._vp8_meta = vp_key
                        self._vp8_pts = 0
                        need_kf = True

                    vf = av.VideoFrame.from_image(vp_img).reformat(format=pix_fmt)
                    self._vp8_pts += 1
                    vf.pts = self._vp8_pts
                    if need_kf:
                        vf.pict_type = av.video.frame.PictureType.I
                    pkts = self._vp8_ctx.encode(vf)
                    if not pkts:
                        return None
                    raw_bytes = b"".join(bytes(p) for p in pkts)
                    is_kf = any(bool(p.is_keyframe) for p in pkts)
                    b64 = base64.b64encode(raw_bytes).decode("ascii")

                    self._stream_ref_raw = raw_img
                    self._stream_ref_meta = vp_cur_meta
                    self._stream_seq += 1
                    self._stream_patches_since_kf = 0 if is_kf else (self._stream_patches_since_kf + 1)
                    return {
                        "seq": self._stream_seq,
                        "codec": req_codec,
                        "keyframe": is_kf,
                        "vp8Base64": b64,
                        "width": vp_w,
                        "height": vp_h,
                        "screenWidth": screen_w,
                        "screenHeight": screen_h,
                        "screenId": mon["id"],
                        "monitors": monitors_meta,
                        "ts": int(self._now_ms()),
                    }
                except Exception:
                    self._vp8_ctx = None
                    self._vp8_meta = None
                    self._vp8_pts = 0

        cur_meta = (mon["id"], screen_w, screen_h, out_w, out_h)

        with self._stream_lock:
            ref_raw = self._stream_ref_raw
            need_kf = (
                bool(force_keyframe)
                or ref_raw is None
                or self._stream_ref_meta != cur_meta
                or self._stream_patches_since_kf >= 90
            )

            if not need_kf and ref_raw is not None:
                diff_bbox = ImageChops.difference(ref_raw, raw_img).getbbox()
                if diff_bbox is None:
                    return None

                bx0, by0, bx1, by1 = diff_bbox
                dirty_area = max(1, (bx1 - bx0) * (by1 - by0))
                if dirty_area <= 0.55 * (screen_w * screen_h):
                    scale_x = out_w / float(screen_w)
                    scale_y = out_h / float(screen_h)
                    px0 = max(0, int(math.floor(bx0 * scale_x)) - 4)
                    py0 = max(0, int(math.floor(by0 * scale_y)) - 4)
                    px1 = min(out_w, int(math.ceil(bx1 * scale_x)) + 4)
                    py1 = min(out_h, int(math.ceil(by1 * scale_y)) + 4)
                    pw = max(1, px1 - px0)
                    ph = max(1, py1 - py0)

                    if out_w == screen_w and out_h == screen_h:
                        patch_img = raw_img.crop((px0, py0, px1, py1))
                    else:
                        sx0 = max(0, int(round(px0 / scale_x)))
                        sy0 = max(0, int(round(py0 / scale_y)))
                        sx1 = min(screen_w, max(sx0 + 1, int(round(px1 / scale_x))))
                        sy1 = min(screen_h, max(sy0 + 1, int(round(py1 / scale_y))))
                        patch_img = raw_img.crop((sx0, sy0, sx1, sy1)).resize((pw, ph), Image.Resampling.BILINEAR)

                    buf = io.BytesIO()
                    patch_q = min(90, max(60, jpeg_quality))
                    patch_sub = 0 if (pw * ph) <= 260_000 and patch_q >= 75 else 2
                    patch_img.save(buf, format="JPEG", quality=patch_q, subsampling=patch_sub, optimize=False)
                    b64 = base64.b64encode(buf.getvalue()).decode("ascii")

                    self._stream_ref_raw = raw_img
                    self._stream_seq += 1
                    self._stream_patches_since_kf += 1
                    return {
                        "seq": self._stream_seq,
                        "keyframe": False,
                        "patch": {"x": px0, "y": py0, "w": pw, "h": ph},
                        "jpegBase64": b64,
                        "width": out_w,
                        "height": out_h,
                        "screenWidth": screen_w,
                        "screenHeight": screen_h,
                        "screenId": mon["id"],
                        "monitors": monitors_meta,
                        "ts": int(self._now_ms()),
                    }

            if out_w != screen_w or out_h != screen_h:
                out_img = raw_img.resize((out_w, out_h), Image.Resampling.BILINEAR)
            else:
                out_img = raw_img

            buf = io.BytesIO()
            kf_q = min(82, max(35, jpeg_quality - 4))
            out_img.save(buf, format="JPEG", quality=kf_q, subsampling=2, optimize=False)
            b64 = base64.b64encode(buf.getvalue()).decode("ascii")

            self._stream_ref_raw = raw_img
            self._stream_ref_meta = cur_meta
            self._stream_seq += 1
            self._stream_patches_since_kf = 0
            return {
                "seq": self._stream_seq,
                "keyframe": True,
                "jpegBase64": b64,
                "width": out_w,
                "height": out_h,
                "screenWidth": screen_w,
                "screenHeight": screen_h,
                "screenId": mon["id"],
                "monitors": monitors_meta,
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
