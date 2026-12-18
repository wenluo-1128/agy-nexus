"""WebRTC P2P direct desktop video track and low-latency DataChannel input manager."""

from __future__ import annotations

import asyncio
import fractions
import json
import logging
import time
from typing import Any

from PIL import Image

from agy_bridge.antigravity_api import AntigravityError

LOGGER = logging.getLogger("agy_bridge.webrtc_p2p")

DEFAULT_STUN_URLS = [
    "stun:stun.miwifi.com:3478",
    "stun:stun.cloudflare.com:3478",
]

try:
    import aioice.stun as _aioice_stun
    import aiortc.codecs.h264 as _h264_codec
    import aiortc.codecs.vpx as _vpx_codec
    from aiortc import (
        MediaStreamTrack,
        RTCConfiguration,
        RTCIceServer,
        RTCPeerConnection,
        RTCSessionDescription,
    )
    from av import VideoFrame

    # Tune multi-NIC Windows STUN timeout from 5.0s down to ~0.36s so virtual adapters don't stall P2P setup
    _aioice_stun.RETRY_MAX = 1
    _aioice_stun.RETRY_RTO = 0.18

    # Raise WebRTC desktop video bitrates from webcam defaults (0.5-3 Mbps) to crisp 1080p/2K desktop quality (6-20 Mbps)
    _h264_codec.DEFAULT_BITRATE = 6_000_000
    _h264_codec.MIN_BITRATE = 1_500_000
    _h264_codec.MAX_BITRATE = 20_000_000
    _vpx_codec.DEFAULT_BITRATE = 5_000_000
    _vpx_codec.MIN_BITRATE = 1_200_000
    _vpx_codec.MAX_BITRATE = 16_000_000

    WEBRTC_AVAILABLE = True
except Exception:  # pragma: no cover - optional runtime dependency fallback
    MediaStreamTrack = object  # type: ignore[misc,assignment]
    RTCConfiguration = None  # type: ignore[assignment]
    RTCIceServer = None  # type: ignore[assignment]
    RTCPeerConnection = None  # type: ignore[assignment]
    RTCSessionDescription = None  # type: ignore[assignment]
    VideoFrame = None  # type: ignore[assignment]
    WEBRTC_AVAILABLE = False


class DesktopVideoTrack(MediaStreamTrack):  # type: ignore[misc]
    """Live Win32 BitBlt desktop MediaStreamTrack with dynamic FPS/resolution & input burst wakeup."""

    kind = "video"

    def __init__(
        self,
        desktop_controller: Any,
        *,
        fps: float = 30.0,
        max_width: int = 1920,
        screen_id: str = "0",
    ) -> None:
        super().__init__()
        self._ctrl = desktop_controller
        self.fps = max(1.0, min(60.0, float(fps or 30.0)))
        self.max_width = max(480, min(2560, int(max_width or 1920)))
        self.screen_id = str(screen_id or "0").strip() or "0"
        self._started_at = time.monotonic()
        self._last_frame_at = 0.0
        self._wake_event = asyncio.Event()
        self._burst_until = 0.0

    def update_params(self, *, fps: float | None = None, max_width: int | None = None, screen_id: str | None = None) -> None:
        if fps is not None:
            self.fps = max(1.0, min(60.0, float(fps)))
        if max_width is not None:
            self.max_width = max(480, min(2560, int(max_width)))
        if screen_id is not None:
            self.screen_id = str(screen_id).strip() or "0"
        self._wake_event.set()

    def wake(self, burst_sec: float = 0.6) -> None:
        self._burst_until = max(self._burst_until, time.monotonic() + max(0.05, burst_sec))
        self._wake_event.set()

    def _capture_rgb_image(self) -> Image.Image:
        screen = getattr(self._ctrl, "_screen", None)
        if screen is None:
            return Image.new("RGB", (1280, 720), (20, 20, 19))

        monitors = self._ctrl.get_monitors()
        mon = next((m for m in monitors if m["id"] == self.screen_id), monitors[0])
        if getattr(screen, "supports_bbox", False):
            bbox = (mon["left"], mon["top"], mon["right"], mon["bottom"])
            img = screen.capture(bbox=bbox, all_screens=(len(monitors) > 1 or mon["id"] == "all"))
        else:
            img = screen.capture()

        if img.mode != "RGB":
            img = img.convert("RGB")

        sw, sh = img.size
        target_max_w = self.max_width
        if sw > target_max_w:
            out_w = target_max_w
            out_h = max(2, int(round(sh * (target_max_w / float(sw)))))
        else:
            out_w, out_h = sw, sh

        # Ensure even width/height for YUV420p H.264 / VP8 encoders
        even_w = max(2, out_w & ~1)
        even_h = max(2, out_h & ~1)
        if (even_w, even_h) != (sw, sh):
            img = img.resize((even_w, even_h), Image.Resampling.BILINEAR)
        return img

    async def recv(self) -> Any:
        now = time.monotonic()
        effective_fps = max(self.fps, 30.0) if now < self._burst_until else self.fps
        interval = 1.0 / max(1.0, effective_fps)
        if self._last_frame_at > 0.0:
            remaining = interval - (now - self._last_frame_at)
            if remaining > 0.001:
                self._wake_event.clear()
                try:
                    await asyncio.wait_for(self._wake_event.wait(), timeout=remaining)
                except asyncio.TimeoutError:
                    pass

        self._last_frame_at = time.monotonic()
        img = await asyncio.to_thread(self._capture_rgb_image)
        pts = max(0, int((time.monotonic() - self._started_at) * 90000))
        vf = VideoFrame.from_image(img)
        vf.pts = pts
        vf.time_base = fractions.Fraction(1, 90000)
        return vf


class DesktopWebRtcManager:
    """Manages active WebRTC P2P desktop streaming peers and lease-guarded control DataChannels."""

    def __init__(
        self,
        *,
        desktop_controller: Any,
        stun_urls: list[str] | None = None,
        max_peers: int = 2,
    ) -> None:
        self.desktop_controller = desktop_controller
        self.stun_urls = DEFAULT_STUN_URLS if stun_urls is None else list(stun_urls)
        self.max_peers = max(1, int(max_peers))
        self._peers: list[tuple[Any, DesktopVideoTrack]] = []

    @property
    def supported(self) -> bool:
        return WEBRTC_AVAILABLE

    def create_video_track(
        self,
        *,
        fps: float = 30.0,
        max_width: int = 1920,
        screen_id: str = "0",
    ) -> DesktopVideoTrack:
        return DesktopVideoTrack(
            self.desktop_controller,
            fps=fps,
            max_width=max_width,
            screen_id=screen_id,
        )

    def wake_tracks(self, burst_sec: float = 0.6) -> None:
        for _, track in list(self._peers):
            track.wake(burst_sec)

    def update_stream_params(
        self,
        *,
        fps: float | None = None,
        max_width: int | None = None,
        screen_id: str | None = None,
    ) -> None:
        for _, track in list(self._peers):
            track.update_params(fps=fps, max_width=max_width, screen_id=screen_id)

    def handle_control_payload(self, raw_msg: str | bytes) -> dict[str, Any]:
        """Execute P2P DataChannel desktop input under strict desktop lease protection."""
        try:
            text = raw_msg.decode("utf-8") if isinstance(raw_msg, (bytes, bytearray)) else str(raw_msg)
            payload = json.loads(text)
        except Exception:
            return {"ok": False, "code": "INVALID_JSON"}
        if not isinstance(payload, dict):
            return {"ok": False, "code": "INVALID_PAYLOAD"}

        if payload.get("type") == "ping":
            return {"type": "pong", "ts": payload.get("ts") or int(time.time() * 1000)}

        if payload.get("type") == "stream.params":
            self.update_stream_params(
                fps=float(payload["fps"]) if "fps" in payload and payload["fps"] is not None else None,
                max_width=int(payload["maxWidth"]) if "maxWidth" in payload and payload["maxWidth"] is not None else None,
                screen_id=str(payload["screenId"]) if "screenId" in payload and payload["screenId"] is not None else None,
            )
            return {"ok": True}

        if not getattr(self.desktop_controller, "is_armed", False):
            return {"type": "desktop.locked", "code": "DESKTOP_LOCKED"}

        try:
            res = self.desktop_controller.control(payload)
            self.wake_tracks(0.6)
            return res if isinstance(res, dict) else {"ok": True}
        except AntigravityError as exc:
            if exc.code == "DESKTOP_LOCKED":
                return {"type": "desktop.locked", "code": "DESKTOP_LOCKED"}
            return {"ok": False, "code": exc.code, "error": exc.message}
        except Exception as exc:
            return {"ok": False, "code": "CONTROL_ERROR", "error": str(exc)}

    async def accept_offer(
        self,
        *,
        sdp: str,
        sdp_type: str = "offer",
        fps: float = 30.0,
        max_width: int = 1920,
        screen_id: str = "0",
    ) -> dict[str, Any]:
        if not WEBRTC_AVAILABLE:
            return {"ok": False, "supported": False, "error": "WebRTC engine unavailable on bridge"}
        if not sdp or not sdp.strip():
            raise AntigravityError("INVALID_ARGUMENT", "Missing WebRTC SDP offer", status=400)

        # Evict oldest peer if over cap
        while len(self._peers) >= self.max_peers:
            old_pc, old_track = self._peers.pop(0)
            old_track.stop()
            try:
                await old_pc.close()
            except Exception:
                pass

        ice_servers = [RTCIceServer(urls=self.stun_urls)] if self.stun_urls else []
        pc = RTCPeerConnection(RTCConfiguration(iceServers=ice_servers))
        track = self.create_video_track(fps=fps, max_width=max_width, screen_id=screen_id)
        entry = (pc, track)
        self._peers.append(entry)

        @pc.on("datachannel")
        def _on_datachannel(channel: Any) -> None:
            if getattr(channel, "label", "") != "control":
                return

            @channel.on("message")
            def _on_message(message: Any) -> None:
                reply = self.handle_control_payload(message)
                if reply.get("type") in ("desktop.locked", "pong"):
                    try:
                        channel.send(json.dumps(reply, ensure_ascii=False))
                    except Exception:
                        pass

        @pc.on("connectionstatechange")
        async def _on_state_change() -> None:
            st = getattr(pc, "connectionState", "")
            LOGGER.info("WebRTC P2P connection state -> %s", st)
            if st in ("failed", "closed", "disconnected"):
                if entry in self._peers:
                    self._peers.remove(entry)
                track.stop()
                try:
                    await pc.close()
                except Exception:
                    pass

        try:
            await pc.setRemoteDescription(RTCSessionDescription(sdp=sdp, type=sdp_type or "offer"))
            pc.addTrack(track)
            answer = await pc.createAnswer()
            await pc.setLocalDescription(answer)
            return {
                "ok": True,
                "supported": True,
                "sdp": pc.localDescription.sdp,
                "type": pc.localDescription.type,
            }
        except Exception as exc:
            if entry in self._peers:
                self._peers.remove(entry)
            track.stop()
            try:
                await pc.close()
            except Exception:
                pass
            LOGGER.warning("WebRTC offer negotiation failed: %s", exc)
            return {"ok": False, "supported": True, "error": str(exc)}

    async def close_all(self) -> None:
        peers = list(self._peers)
        self._peers.clear()
        for pc, track in peers:
            track.stop()
            try:
                await pc.close()
            except Exception:
                pass

    def schedule_close_all(self) -> None:
        if not self._peers:
            return
        try:
            loop = asyncio.get_running_loop()
            loop.create_task(self.close_all())
        except RuntimeError:
            self._peers.clear()
