"""Unit tests for WebRTC P2P direct desktop video & DataChannel control."""

from __future__ import annotations

import json
import unittest
from PIL import Image

from agy_bridge.desktop_control import DesktopController


class _FakeScreen:
    supports_bbox = True

    def list_monitors(self):
        return [
            {
                "id": "0",
                "label": "主屏 1",
                "left": 0,
                "top": 0,
                "right": 1365,  # intentionally odd dimension to verify even YUV420p alignment
                "bottom": 767,
                "width": 1365,
                "height": 767,
                "primary": True,
            }
        ]

    def capture(self, *, bbox=None, all_screens=False):
        return Image.new("RGB", (1365, 767), (32, 36, 44))


class _SpyInput:
    def __init__(self) -> None:
        self.events: list[tuple] = []

    def get_screen_size(self):
        return (1365, 767)

    def get_cursor_pos(self):
        return (100, 100)

    def move_abs(self, x: int, y: int) -> None:
        self.events.append(("move_abs", x, y))

    def click(self, button: str = "left", count: int = 1) -> None:
        self.events.append(("click", button, count))


class WebRtcP2pTests(unittest.IsolatedAsyncioTestCase):
    async def test_webrtc_offer_answer_video_frame_and_lease_guarded_datachannel(self) -> None:
        from aiortc import RTCConfiguration, RTCPeerConnection
        from agy_bridge.webrtc_p2p import DesktopWebRtcManager

        spy = _SpyInput()
        ctrl = DesktopController(screen_backend=_FakeScreen(), input_backend=spy)
        mgr = DesktopWebRtcManager(desktop_controller=ctrl, stun_urls=[])

        client_pc = RTCPeerConnection(RTCConfiguration(iceServers=[]))
        dc = client_pc.createDataChannel("control")
        client_pc.addTransceiver("video", direction="recvonly")

        try:
            offer = await client_pc.createOffer()
            await client_pc.setLocalDescription(offer)

            res = await mgr.accept_offer(
                sdp=client_pc.localDescription.sdp,
                sdp_type=client_pc.localDescription.type,
                fps=30,
                max_width=1280,
                screen_id="0",
            )
            self.assertTrue(res["ok"])
            self.assertTrue(res["supported"])
            self.assertEqual(res["type"], "answer")
            self.assertIn("m=video", res["sdp"])

            # Verify video track produces even-dimension YUV-safe VideoFrame
            track = mgr.create_video_track(fps=30, max_width=1600, screen_id="0")
            vf = await track.recv()
            self.assertEqual(vf.width % 2, 0)
            self.assertEqual(vf.height % 2, 0)
            track.stop()

            # Verify DataChannel message handler enforces desktop lease lock before executing input
            locked_reply = mgr.handle_control_payload(json.dumps({"action": "click", "x": 0.5, "y": 0.5}))
            self.assertEqual(locked_reply, {"type": "desktop.locked", "code": "DESKTOP_LOCKED"})
            self.assertEqual(len(spy.events), 0)

            ctrl.arm(armed=True, ttl_sec=60)
            ok_reply = mgr.handle_control_payload(json.dumps({"action": "click", "x": 0.5, "y": 0.5}))
            self.assertEqual(ok_reply, {"ok": True})
            self.assertEqual(spy.events[-1], ("click", "left", 1))
        finally:
            _ = dc
            await client_pc.close()
            await mgr.close_all()


if __name__ == "__main__":
    unittest.main()
