"""Offline unit tests for desktop_control and quota services."""

from __future__ import annotations

import base64
import io
import unittest

from PIL import Image

from _test_helpers import BRIDGE_DIR  # noqa: F401

try:
    from agy_bridge.desktop_control import DesktopController
    from agy_bridge.quota import QuotaService, parse_agy_models, parse_agy_usage

    IMPORT_ERROR = None
except ImportError as exc:  # pragma: no cover - expected during RED phase
    IMPORT_ERROR = exc


class FakeScreenBackend:
    def __init__(self, width: int = 1920, height: int = 1080) -> None:
        self.width = width
        self.height = height
        self.calls = 0

    def capture(self) -> Image.Image:
        self.calls += 1
        return Image.new("RGB", (self.width, self.height), color=(30, 60, 90))


class SpyInputBackend:
    def __init__(self, width: int = 1920, height: int = 1080) -> None:
        self.width = width
        self.height = height
        self.cursor = [500, 500]
        self.events: list[tuple] = []

    def get_screen_size(self) -> tuple[int, int]:
        return self.width, self.height

    def get_cursor_pos(self) -> tuple[int, int]:
        return self.cursor[0], self.cursor[1]

    def move_abs(self, x: int, y: int) -> None:
        self.cursor = [x, y]
        self.events.append(("move_abs", x, y))

    def click(self, button: str = "left", count: int = 1) -> None:
        self.events.append(("click", button, count))

    def scroll(self, dx: int, dy: int) -> None:
        self.events.append(("scroll", dx, dy))

    def type_text(self, text: str) -> None:
        self.events.append(("type_text", text))

    def press_key(self, key: str) -> None:
        self.events.append(("press_key", key))

    def hotkey(self, keys: list[str]) -> None:
        self.events.append(("hotkey", list(keys)))


class DesktopAndQuotaTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        if IMPORT_ERROR is not None:
            self.fail(f"agy_bridge.desktop_control or quota not implemented yet: {IMPORT_ERROR}")

    def test_win32_sendinput_struct_size_matches_platform_abi(self) -> None:
        import ctypes
        from agy_bridge.desktop_control import _INPUT

        expected = 40 if ctypes.sizeof(ctypes.c_void_p) == 8 else 28
        self.assertEqual(ctypes.sizeof(_INPUT), expected)

    def test_desktop_snapshot_resizes_and_encodes_jpeg(self) -> None:
        screen = FakeScreenBackend(1920, 1080)
        ctrl = DesktopController(screen_backend=screen, input_backend=SpyInputBackend(), now_fn=lambda: 1700000123000)
        snap = ctrl.snapshot(max_width=960, quality=60)
        self.assertEqual(snap["screenWidth"], 1920)
        self.assertEqual(snap["screenHeight"], 1080)
        self.assertEqual(snap["width"], 960)
        self.assertEqual(snap["height"], 540)
        self.assertEqual(snap["ts"], 1700000123000)

        raw = base64.b64decode(snap["jpegBase64"])
        img = Image.open(io.BytesIO(raw))
        self.assertEqual(img.size, (960, 540))

    def test_desktop_snapshot_uses_444_subsampling_for_high_quality_and_caps_2560(self) -> None:
        def _sof0_sampling_factors(jpeg_bytes: bytes) -> list[int]:
            idx = 0
            while idx + 4 < len(jpeg_bytes):
                if jpeg_bytes[idx] != 0xFF:
                    idx += 1
                    continue
                marker = jpeg_bytes[idx + 1]
                if marker == 0xD8 or marker == 0x00:
                    idx += 2
                    continue
                if marker in (0xC0, 0xC2):
                    comp_count = jpeg_bytes[idx + 9]
                    return [jpeg_bytes[idx + 10 + i * 3 + 1] for i in range(comp_count)]
                seg_len = int.from_bytes(jpeg_bytes[idx + 2 : idx + 4], "big")
                idx += 2 + seg_len
            return []

        screen = FakeScreenBackend(2880, 1620)
        ctrl = DesktopController(screen_backend=screen, input_backend=SpyInputBackend())

        hi = ctrl.snapshot(max_width=2560, quality=88)
        self.assertEqual(hi["width"], 2560)
        self.assertEqual(hi["height"], 1440)
        hi_factors = _sof0_sampling_factors(base64.b64decode(hi["jpegBase64"]))
        self.assertEqual(hi_factors, [0x11, 0x11, 0x11], f"Expected 4:4:4 sampling for HD quality, got {hi_factors}")

        fast = ctrl.snapshot(max_width=1600, quality=84, fast_encode=True)
        self.assertEqual(fast["width"], 1600)
        fast_factors = _sof0_sampling_factors(base64.b64decode(fast["jpegBase64"]))
        self.assertEqual(fast_factors, [0x11, 0x11, 0x11])

        lo = ctrl.snapshot(max_width=960, quality=60)
        lo_factors = _sof0_sampling_factors(base64.b64decode(lo["jpegBase64"]))
        self.assertNotEqual(lo_factors, [0x11, 0x11, 0x11])

    def test_desktop_control_normalized_and_relative_actions(self) -> None:
        spy = SpyInputBackend(1920, 1080)
        ctrl = DesktopController(screen_backend=FakeScreenBackend(), input_backend=spy)
        ctrl.arm(armed=True, ttl_sec=60)

        ctrl.control({"action": "click", "x": 0.5, "y": 0.5})
        self.assertEqual(spy.events[0], ("move_abs", 959, 539))
        self.assertEqual(spy.events[1], ("click", "left", 1))

        ctrl.control({"action": "move", "dx": 40, "dy": -20})
        self.assertEqual(spy.events[2], ("move_abs", 999, 519))

        ctrl.control({"action": "dblclick"})
        self.assertEqual(spy.events[3], ("click", "left", 2))

        ctrl.control({"action": "rclick", "x": 0.0, "y": 1.0})
        self.assertEqual(spy.events[4], ("move_abs", 0, 1079))
        self.assertEqual(spy.events[5], ("click", "right", 1))

        ctrl.control({"action": "scroll", "dx": 0, "dy": -3})
        self.assertEqual(spy.events[6], ("scroll", 0, -3))

        ctrl.control({"action": "type", "text": "你好 AGY"})
        self.assertEqual(spy.events[7], ("type_text", "你好 AGY"))

        ctrl.control({"action": "key", "key": "Enter"})
        self.assertEqual(spy.events[8], ("press_key", "Enter"))

        ctrl.control({"action": "hotkey", "keys": ["ctrl", "c"]})
        self.assertEqual(spy.events[9], ("hotkey", ["ctrl", "c"]))

    def test_desktop_control_lease_lock_hotkey_guard_and_bounds(self) -> None:
        from agy_bridge.antigravity_api import AntigravityError

        clock = [100.0]
        spy = SpyInputBackend(1920, 1080)
        ctrl = DesktopController(
            screen_backend=FakeScreenBackend(),
            input_backend=spy,
            now_monotonic=lambda: clock[0],
        )

        # Locked by default
        self.assertFalse(ctrl.is_armed)
        with self.assertRaises(AntigravityError) as ctx:
            ctrl.control({"action": "click", "x": 0.5, "y": 0.5})
        self.assertEqual(ctx.exception.code, "DESKTOP_LOCKED")

        # TTL capped at 900s
        armed_res = ctrl.arm(armed=True, ttl_sec=3600)
        self.assertTrue(armed_res["armed"])
        self.assertEqual(armed_res["ttlSec"], 900)
        self.assertTrue(ctrl.is_armed)

        # Dangerous OS-escape hotkeys blocked (including aliases & extra modifiers)
        dangerous = [
            ["win", "r"],
            ["lwin", "r"],
            ["meta", "x"],
            ["cmd", "l"],
            ["control", "shift", "escape"],
            ["alt", "f4"],
            ["ctrl", "alt", "delete"],
            ["ctrl", "alt", "shift", "del"],
        ]
        for combo in dangerous:
            with self.assertRaises(AntigravityError) as ctx:
                ctrl.control({"action": "hotkey", "keys": combo})
            self.assertEqual(ctx.exception.code, "FORBIDDEN_HOTKEY", f"Should block {combo}")

        # > 4 keys rejected
        with self.assertRaises(AntigravityError) as ctx:
            ctrl.control({"action": "hotkey", "keys": ["ctrl", "shift", "alt", "a", "b"]})
        self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT")

        # type_text > 500 chars rejected
        with self.assertRaises(AntigravityError) as ctx:
            ctrl.control({"action": "type", "text": "x" * 501})
        self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT")

        # Non-finite coordinates rejected
        for bad_params in (
            {"action": "move", "x": float("nan"), "y": 0.5},
            {"action": "move", "x": float("inf"), "y": 0.5},
            {"action": "move", "dx": float("-inf"), "dy": 0},
            {"action": "scroll", "dx": 0, "dy": float("nan")},
        ):
            with self.assertRaises(AntigravityError) as ctx:
                ctrl.control(bad_params)
            self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT")

        # Scroll clamped to [-20, 20]
        ctrl.control({"action": "scroll", "dx": 100, "dy": -999})
        self.assertEqual(spy.events[-1], ("scroll", 20, -20))

        # Lease expiry auto-locks
        clock[0] += 901.0
        self.assertFalse(ctrl.is_armed)
        with self.assertRaises(AntigravityError) as ctx:
            ctrl.control({"action": "click", "x": 0.5, "y": 0.5})
        self.assertEqual(ctx.exception.code, "DESKTOP_LOCKED")

        # Explicit disarm locks immediately
        ctrl.arm(armed=True, ttl_sec=60)
        self.assertTrue(ctrl.is_armed)
        ctrl.disarm()
        self.assertFalse(ctrl.is_armed)

    def test_quota_env_scrubbing_strips_bridge_and_csrf_secrets(self) -> None:
        from agy_bridge.quota import build_safe_quota_env

        env = build_safe_quota_env(
            {
                "PATH": "/usr/bin",
                "AGY_BRIDGE_TOKEN": "secret-tok",
                "AGY_SESSION_SECRET": "secret-sess",
                "AGY_PASSWORD_HASH": "scrypt$...",
                "ANTIGRAVITY_CSRF_TOKEN": "csrf-secret",
                "USERPROFILE": "C:\\Users\\demo",
            }
        )
        self.assertNotIn("AGY_BRIDGE_TOKEN", env)
        self.assertNotIn("AGY_SESSION_SECRET", env)
        self.assertNotIn("AGY_PASSWORD_HASH", env)
        self.assertNotIn("ANTIGRAVITY_CSRF_TOKEN", env)
        self.assertEqual(env["USERPROFILE"], "C:\\Users\\demo")

    def test_win32_hotkey_releases_modifiers_on_exception_and_safe_path_rejects_bat_and_cwd(self) -> None:
        import os
        import tempfile
        from pathlib import Path
        from agy_bridge.antigravity_api import find_safe_executable_in_path
        from agy_bridge.desktop_control import Win32InputBackend, _KEYEVENTF_KEYUP

        # Verify try/finally releases pressed modifiers if a mid-sequence keybd_event raises
        events: list[tuple[int, int]] = []

        class FailingUser32:
            def keybd_event(self, vk, scan, flags, extra):
                events.append((vk, flags))
                if flags == 0 and len(events) == 2:
                    raise RuntimeError("injected Win32 failure")

        backend = Win32InputBackend.__new__(Win32InputBackend)
        backend._user32 = FailingUser32()
        with self.assertRaises(RuntimeError):
            backend.hotkey(["ctrl", "c"])
        # First key (ctrl=0x11) pressed down, then released with KEYUP in finally
        self.assertIn((0x11, 0), events)
        self.assertIn((0x11, _KEYEVENTF_KEYUP), events)

        # Verify find_safe_executable_in_path rejects .bat/.cmd and never executes from CWD
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            (tmp_path / "fakecli.bat").write_text("@echo off\r\n", encoding="utf-8")
            (tmp_path / "fakecli.cmd").write_text("@echo off\r\n", encoding="utf-8")
            self.assertEqual(find_safe_executable_in_path("fakecli", env_path=str(tmp_path)), "")

            # Even if fakecli.exe sits in CWD, passing a PATH that omits CWD must NOT find it
            cwd_dir = tmp_path / "cwd_trap"
            cwd_dir.mkdir()
            (cwd_dir / "trapbin.exe").write_bytes(b"MZ")
            other_dir = tmp_path / "clean_path"
            other_dir.mkdir()
            prev_cwd = os.getcwd()
            try:
                os.chdir(cwd_dir)
                self.assertEqual(find_safe_executable_in_path("trapbin", env_path=str(other_dir)), "")
            finally:
                os.chdir(prev_cwd)

    def test_parse_real_agy_usage_and_models_tsv(self) -> None:
        usage_raw = (
            "Gemini Models\tWeekly Limit Remaining\t95%\t2026-12-22T06:58:40Z\n"
            "Gemini Models\tFive Hour Limit Remaining\t82%\t2026-12-15T11:58:40Z\n"
            "Claude and GPT models\tWeekly Limit Remaining\t6%\t2026-12-16T09:51:12Z\n"
            "Claude and GPT models\tFive Hour Limit Remaining\t100%\t\n"
        )
        quotas = parse_agy_usage(usage_raw)
        self.assertEqual(len(quotas), 4)
        self.assertEqual(quotas[0]["group"], "Gemini Models")
        self.assertEqual(quotas[0]["remainingPercent"], 95)
        self.assertEqual(quotas[0]["resetAt"], "2026-12-22T06:58:40Z")
        self.assertEqual(quotas[3]["remainingPercent"], 100)
        self.assertEqual(quotas[3]["resetAt"], "")

        models_raw = (
            "gemini-4-neon-high\tGemini 4 Neon (High)\n"
            "gemini-pro-orchestrator-neon\tOrchestrator (Neon)\n"
            "claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)\n"
        )
        models = parse_agy_models(models_raw)
        self.assertEqual(len(models), 3)
        self.assertEqual(models[0]["id"], "gemini-4-neon-high")
        self.assertEqual(models[0]["label"], "Gemini 4 Neon (High)")
        self.assertEqual(models[0]["tier"], "high")
        self.assertEqual(models[1]["tier"], "orchestrator")
        self.assertEqual(models[2]["tier"], "medium")

    async def test_quota_service_caches_with_ttl_and_supports_force_refresh(self) -> None:
        clock = [1000.0]
        calls = 0

        async def fake_cmd(cmd: list[str], timeout: float) -> tuple[int, str, str]:
            nonlocal calls
            calls += 1
            if cmd[-1] == "usage":
                return 0, "Gemini Models\tFive Hour Limit Remaining\t80%\t2026-12-15T12:00:00Z\n", ""
            return 0, "gemini-4-neon-high\tGemini 4 Neon (High)\n", ""

        svc = QuotaService(
            command_runner=fake_cmd,
            ttl_sec=300.0,
            now_monotonic=lambda: clock[0],
            now_iso=lambda: "2026-12-15T11:00:00Z",
        )
        r1 = await svc.get_quota()
        self.assertEqual(calls, 2)
        self.assertEqual(r1["quotas"][0]["remainingPercent"], 80)

        # Within TTL -> cache hit
        clock[0] += 120.0
        r2 = await svc.get_quota()
        self.assertEqual(calls, 2)
        self.assertEqual(r2["cachedAt"], "2026-12-15T11:00:00Z")

        # Force refresh -> bypasses TTL
        await svc.get_quota(force=True)
        self.assertEqual(calls, 4)

        # Fallback models when CLI fails
        async def failing_cmd(cmd: list[str], timeout: float) -> tuple[int, str, str]:
            return 1, "", "agy not found"

        fallback_svc = QuotaService(command_runner=failing_cmd, ttl_sec=300.0)
        rf = await fallback_svc.get_quota()
        self.assertGreater(len(rf["models"]), 0)

    def test_multi_monitor_bbox_capture_and_negative_coord_click_mapping(self) -> None:
        from PIL import Image
        from agy_bridge.desktop_control import DesktopController

        class MultiScreenBackend:
            supports_bbox = True

            def __init__(self) -> None:
                self.captured_bboxes: list[tuple[int, int, int, int] | None] = []

            def list_monitors(self) -> list[dict]:
                return [
                    {"id": "0", "label": "主屏 1", "left": 0, "top": 0, "right": 1920, "bottom": 1080, "width": 1920, "height": 1080, "primary": True},
                    {"id": "1", "label": "副屏 2", "left": -1920, "top": -280, "right": 0, "bottom": 800, "width": 1920, "height": 1080, "primary": False},
                    {"id": "all", "label": "全部屏幕", "left": -1920, "top": -280, "right": 1920, "bottom": 1080, "width": 3840, "height": 1360, "primary": False},
                ]

            def capture(self, *, bbox=None, all_screens=False):
                self.captured_bboxes.append(bbox)
                w = bbox[2] - bbox[0] if bbox else 1920
                h = bbox[3] - bbox[1] if bbox else 1080
                return Image.new("RGB", (w, h), color=(30, 80, 120))

        screen = MultiScreenBackend()
        spy = SpyInputBackend(1920, 1080)
        ctrl = DesktopController(screen_backend=screen, input_backend=spy)
        ctrl.arm(armed=True, ttl_sec=60)

        snap2 = ctrl.snapshot(max_width=960, quality=60, screen_id="1")
        self.assertEqual(snap2["screenId"], "1")
        self.assertEqual(len(snap2["monitors"]), 3)
        self.assertEqual(screen.captured_bboxes[-1], (-1920, -280, 0, 800))

        # Normalized center click on Monitor 2 maps inside negative coordinate space (-1920..-1, -280..799)
        ctrl.control({"action": "click", "x": 0.5, "y": 0.5, "screenId": "1"})
        move_evt = spy.events[0]
        self.assertEqual(move_evt[0], "move_abs")
        self.assertLess(move_evt[1], 0)
        self.assertAlmostEqual(move_evt[1], -1920 + int(0.5 * 1919), delta=1)
        self.assertAlmostEqual(move_evt[2], -280 + int(0.5 * 1079), delta=1)

        # Scroll with explicit screenId="1" after snapshot on "0" must still map onto Monitor 2
        ctrl.snapshot(max_width=960, quality=60, screen_id="0")
        spy.events.clear()
        ctrl.control({"action": "scroll", "x": 0.5, "y": 0.5, "dx": 0, "dy": -3, "screenId": "1"})
        self.assertEqual(spy.events[0][0], "move_abs")
        self.assertLess(spy.events[0][1], 0)
        self.assertEqual(spy.events[1], ("scroll", 0, -3))

    def test_monitor_cache_and_zero_bloat_click_latency(self) -> None:
        from unittest.mock import patch
        from agy_bridge.desktop_control import PilScreenBackend, Win32InputBackend

        calls = 0

        def fake_enum():
            nonlocal calls
            calls += 1
            return [{"id": "0", "label": "主屏 1", "left": 0, "top": 0, "right": 1920, "bottom": 1080, "width": 1920, "height": 1080, "primary": True}]

        with patch("agy_bridge.desktop_control.enumerate_windows_monitors", side_effect=fake_enum):
            backend = PilScreenBackend()
            first = backend.list_monitors()
            second = backend.list_monitors()
            third = backend.list_monitors()
        self.assertEqual(calls, 1, "Repeated list_monitors calls should hit short TTL cache without re-enumerating displays")
        self.assertEqual(len(first), 1)
        self.assertEqual(first, second)
        self.assertEqual(second, third)

        if hasattr(Win32InputBackend, "CLICK_HOLD_SEC"):
            self.assertLessEqual(Win32InputBackend.CLICK_HOLD_SEC, 0.005)
        else:
            self.fail("Win32InputBackend must expose fast CLICK_HOLD_SEC <= 0.005s instead of 45ms sleep bloat")

    def test_stream_frame_skips_unchanged_and_emits_dirty_rect_patch(self) -> None:
        from PIL import Image, ImageDraw

        class MutableScreen:
            supports_bbox = True

            def __init__(self) -> None:
                self.img = Image.new("RGB", (1600, 900), (24, 26, 32))

            def list_monitors(self):
                return [{"id": "0", "label": "主屏 1", "left": 0, "top": 0, "right": 1600, "bottom": 900, "width": 1600, "height": 900, "primary": True}]

            def capture(self, *, bbox=None, all_screens=False):
                return self.img.copy()

        ms = MutableScreen()
        ctrl = DesktopController(screen_backend=ms, input_backend=SpyInputBackend(1600, 900))
        self.assertTrue(hasattr(ctrl, "stream_frame"), "DesktopController must implement stream_frame()")

        # 1. First frame is a full keyframe
        f1 = ctrl.stream_frame(max_width=1600, quality=84)
        self.assertIsNotNone(f1)
        self.assertTrue(f1["keyframe"])
        self.assertNotIn("patch", f1)
        self.assertEqual(f1["seq"], 1)

        # 2. Unchanged screen returns None (0 bytes transmitted)
        f2 = ctrl.stream_frame(max_width=1600, quality=84)
        self.assertIsNone(f2)

        # 3. Small UI region update emits compact dirty-rect patch
        draw = ImageDraw.Draw(ms.img)
        draw.rectangle([400, 250, 580, 360], fill=(210, 95, 60))
        f3 = ctrl.stream_frame(max_width=1600, quality=84)
        self.assertIsNotNone(f3)
        self.assertFalse(f3["keyframe"])
        self.assertIn("patch", f3)
        self.assertEqual(f3["seq"], 2)
        self.assertLess(f3["patch"]["w"], 250)
        self.assertLess(f3["patch"]["h"], 160)
        self.assertLess(len(f3["jpegBase64"]), len(f1["jpegBase64"]) // 2)

        # 4. Explicit force_keyframe emits full keyframe even if unchanged
        f4 = ctrl.stream_frame(max_width=1600, quality=84, force_keyframe=True)
        self.assertIsNotNone(f4)
        self.assertTrue(f4["keyframe"])
        self.assertEqual(f4["seq"], 3)

    def test_default_desktop_controller_has_live_screen_backend_on_windows(self) -> None:
        import sys
        from agy_bridge import desktop_control

        if sys.platform == "win32":
            self.assertIsNotNone(desktop_control.ImageGrab, "PIL.ImageGrab must import cleanly on Windows")
            default_ctrl = desktop_control.DesktopController()
            self.assertIsNotNone(default_ctrl._screen, "Default DesktopController() must attach PilScreenBackend on Windows")
            self.assertTrue(default_ctrl.supported)

    def test_stream_frame_vp8_encodes_keyframe_skips_unchanged_and_emits_tiny_pframe(self) -> None:
        from PIL import Image, ImageDraw

        class MutableScreen:
            supports_bbox = True

            def __init__(self) -> None:
                self.img = Image.new("RGB", (1281, 721), (26, 28, 34))

            def list_monitors(self):
                return [{"id": "0", "label": "主屏 1", "left": 0, "top": 0, "right": 1281, "bottom": 721, "width": 1281, "height": 721, "primary": True}]

            def capture(self, *, bbox=None, all_screens=False):
                return self.img.copy()

        ms = MutableScreen()
        ctrl = DesktopController(screen_backend=ms, input_backend=SpyInputBackend(1281, 721))

        # 1. Initial VP8 keyframe with even-aligned dimensions
        f1 = ctrl.stream_frame(max_width=1280, quality=84, prefer_vp8=True)
        self.assertIsNotNone(f1)
        self.assertEqual(f1["codec"], "vp8")
        self.assertTrue(f1["keyframe"])
        self.assertIn("vp8Base64", f1)
        self.assertEqual(f1["width"] % 2, 0)
        self.assertEqual(f1["height"] % 2, 0)

        # 2. Unchanged screen still returns None (0 bytes)
        f2 = ctrl.stream_frame(max_width=1280, quality=84, prefer_vp8=True)
        self.assertIsNone(f2)

        # 3. Large moving window (>55% screen!) emits compact VP8 P-frame instead of 200KB JPEG keyframe
        draw = ImageDraw.Draw(ms.img)
        draw.rectangle([40, 40, 1180, 660], fill=(40, 45, 55), outline=(220, 100, 60), width=3)
        f3 = ctrl.stream_frame(max_width=1280, quality=84, prefer_vp8=True)
        self.assertIsNotNone(f3)
        self.assertEqual(f3["codec"], "vp8")
        self.assertFalse(f3["keyframe"])
        self.assertLess(len(f3["vp8Base64"]), 32 * 1024)

    def test_stream_frame_vp9_444_preserves_high_psnr_text_clarity_and_tiny_pframe(self) -> None:
        import av
        import base64
        import math
        from PIL import Image, ImageDraw

        class CrispTextScreen:
            supports_bbox = True

            def __init__(self) -> None:
                self.img = Image.new("RGB", (1280, 720), (248, 247, 244))
                draw = ImageDraw.Draw(self.img)
                for row in range(40, 660, 28):
                    draw.text((48, row), f"清晰度验收 ClearType Subpixel Text {row} 0.04833 p=0.0001", fill=(28, 30, 36))
                    draw.text((620, row), f"彩色高亮 Highlight {row} χ²(2)=18.88", fill=(210, 58, 42))

            def list_monitors(self):
                return [{"id": "0", "label": "主屏 1", "left": 0, "top": 0, "right": 1280, "bottom": 720, "width": 1280, "height": 720, "primary": True}]

            def capture(self, *, bbox=None, all_screens=False):
                return self.img.copy()

        cs = CrispTextScreen()
        ctrl = DesktopController(screen_backend=cs, input_backend=SpyInputBackend(1280, 720))

        f1 = ctrl.stream_frame(max_width=2560, quality=93, prefer_vp8=True, video_codec="vp9_444")
        self.assertIsNotNone(f1)
        self.assertEqual(f1["codec"], "vp9_444")
        self.assertTrue(f1["keyframe"])
        self.assertEqual((f1["width"], f1["height"]), (1280, 720))

        dec = av.CodecContext.create("libvpx-vp9", "r")
        dec.open()
        pkt = av.Packet(base64.b64decode(f1["vp8Base64"]))
        decoded_frames = dec.decode(pkt)
        self.assertEqual(len(decoded_frames), 1)
        self.assertEqual(decoded_frames[0].format.name, "yuv444p")
        rec_rgb = decoded_frames[0].to_image().convert("RGB")
        orig_bytes = cs.img.tobytes()
        rec_bytes = rec_rgb.tobytes()
        mse = sum((a - b) ** 2 for a, b in zip(orig_bytes, rec_bytes)) / float(len(orig_bytes))
        psnr = 10.0 * math.log10((255.0 ** 2) / max(mse, 1e-6))
        self.assertGreater(psnr, 42.0, f"Expected >42dB crisp text PSNR with VP9 YUV444, got {psnr:.2f}dB")

        # Unchanged screen returns None
        self.assertIsNone(ctrl.stream_frame(max_width=2560, quality=93, prefer_vp8=True, video_codec="vp9_444"))

        # Small cursor/typing update produces tiny delta P-frame
        ImageDraw.Draw(cs.img).rectangle([100, 680, 220, 704], fill=(45, 138, 94))
        f3 = ctrl.stream_frame(max_width=2560, quality=93, prefer_vp8=True, video_codec="vp9_444")
        self.assertIsNotNone(f3)
        self.assertEqual(f3["codec"], "vp9_444")
        self.assertFalse(f3["keyframe"])
        self.assertLess(len(f3["vp8Base64"]), 12 * 1024)


if __name__ == "__main__":
    unittest.main()
