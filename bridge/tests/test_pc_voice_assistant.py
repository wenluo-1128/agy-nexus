"""Offline TDD contract tests for PC global voice controller (DeskDive + Antigravity model)."""
from __future__ import annotations

import asyncio
import io
import json
import struct
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

from agy_bridge.antigravity_api import AntigravityError

try:
    from agy_bridge.pc_voice_assistant import (
        DEFAULT_VOICE_PROMPT_PREFIX,
        PcVoiceAssistant,
        PcVoiceDispatcher,
        VoiceTurnDetector,
        compute_pcm16_rms,
        is_emergency_stop_command,
        is_meaningful_utterance,
        wrap_pcm16_wav,
    )

    _MODULE_AVAILABLE = True
except ImportError:
    _MODULE_AVAILABLE = False


def _pcm_chunk(amplitude: int, samples: int = 1600) -> bytes:
    """Create a 100ms (at 16kHz) mono 16-bit PCM chunk with constant amplitude."""
    clamped = max(-32767, min(32767, int(amplitude)))
    return struct.pack(f"<{samples}h", *([clamped] * samples))


class _FakeRecorder:
    def __init__(self, chunks: list[bytes]) -> None:
        self._chunks = list(chunks)
        self.started = 0
        self.stopped = 0
        self.active = False

    def start(self) -> None:
        self.started += 1
        self.active = True

    def read_chunk(self, timeout_sec: float = 0.2) -> bytes | None:
        if not self.active or not self._chunks:
            return None
        return self._chunks.pop(0)

    def stop(self) -> None:
        self.stopped += 1
        self.active = False


class _FakeHud:
    def __init__(self) -> None:
        self.events: list[dict] = []

    def update(self, state: str, text: str = "", rms: float = 0.0, always_on: bool = False) -> None:
        self.events.append({"state": state, "text": text, "rms": rms, "always_on": always_on})

    def show(self) -> None:
        self.events.append({"action": "show"})

    def start(self) -> None:
        pass

    def stop(self) -> None:
        pass


class TestPcVoiceAssistant(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        if not _MODULE_AVAILABLE:
            self.fail("agy_bridge.pc_voice_assistant is not implemented yet")

    def test_pcm_rms_and_wav_wrap(self) -> None:
        silence = _pcm_chunk(0)
        loud = _pcm_chunk(16384)
        self.assertAlmostEqual(compute_pcm16_rms(silence), 0.0, places=5)
        self.assertAlmostEqual(compute_pcm16_rms(loud), 0.5, places=2)
        self.assertEqual(compute_pcm16_rms(b""), 0.0)

        wav_bytes = wrap_pcm16_wav(loud, sample_rate=16000)
        with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
            self.assertEqual(wf.getnchannels(), 1)
            self.assertEqual(wf.getsampwidth(), 2)
            self.assertEqual(wf.getframerate(), 16000)
            self.assertEqual(wf.getnframes(), 1600)

    def test_voice_turn_detector_manual_mode_and_timeout(self) -> None:
        silence = _pcm_chunk(0)
        speech = _pcm_chunk(6000)

        # Speech followed by 1500ms silence emits utterance
        det = VoiceTurnDetector(
            auto_trigger=False,
            chunk_ms=100,
            silence_stop_ms=500,
            no_speech_timeout_ms=1000,
            max_duration_ms=5000,
            speech_rms_threshold=0.04,
        )
        self.assertIsNone(det.feed(speech))
        self.assertIsNone(det.feed(speech))
        for _ in range(4):
            self.assertIsNone(det.feed(silence))
        result = det.feed(silence)
        self.assertIsNotNone(result)
        kind, pcm = result  # type: ignore[misc]
        self.assertEqual(kind, "utterance")
        self.assertGreaterEqual(len(pcm), len(speech) * 2)

        # Pure silence hits no_speech_timeout and emits timeout
        det2 = VoiceTurnDetector(
            auto_trigger=False,
            chunk_ms=100,
            silence_stop_ms=500,
            no_speech_timeout_ms=400,
            speech_rms_threshold=0.04,
        )
        out = None
        for _ in range(4):
            out = det2.feed(silence)
        self.assertIsNotNone(out)
        self.assertEqual(out[0], "timeout")  # type: ignore[index]

    def test_voice_turn_detector_always_on_vad_with_preroll(self) -> None:
        silence = _pcm_chunk(0)
        speech = _pcm_chunk(6000)
        det = VoiceTurnDetector(
            auto_trigger=True,
            chunk_ms=100,
            pre_roll_ms=300,
            onset_ms=200,
            silence_stop_ms=400,
            speech_rms_threshold=0.04,
        )
        # Background silence never triggers
        for _ in range(5):
            self.assertIsNone(det.feed(silence))
        # Single transient loud click doesn't trigger
        self.assertIsNone(det.feed(speech))
        self.assertIsNone(det.feed(silence))
        # Two consecutive loud chunks trigger speech
        self.assertIsNone(det.feed(speech))
        self.assertIsNone(det.feed(speech))
        # Trailing silence emits complete utterance including pre-roll
        for _ in range(3):
            self.assertIsNone(det.feed(silence))
        res = det.feed(silence)
        self.assertIsNotNone(res)
        self.assertEqual(res[0], "utterance")  # type: ignore[index]
        # Includes pre-roll + onset speech + trailing silence
        self.assertGreaterEqual(len(res[1]), len(speech) * 6)  # type: ignore[index]

    def test_meaningful_utterance_and_emergency_stop_detection(self) -> None:
        self.assertFalse(is_meaningful_utterance(""))
        self.assertFalse(is_meaningful_utterance("   ...。！？  "))
        self.assertFalse(is_meaningful_utterance("嗯"))
        self.assertTrue(is_meaningful_utterance("停止"))
        self.assertTrue(is_meaningful_utterance("ok"))
        self.assertTrue(is_meaningful_utterance("打开浏览器"))

        self.assertTrue(is_emergency_stop_command("急停"))
        self.assertTrue(is_emergency_stop_command("停止！"))
        self.assertTrue(is_emergency_stop_command("停下来。"))
        self.assertFalse(is_emergency_stop_command("打开设置并停止自动更新"))

    async def test_dispatcher_persists_session_recovers_stale_and_handles_stop(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            session_file = Path(tmp) / "pc-voice-session.json"
            conv_client = MagicMock()
            conv_client.create_conversation = AsyncMock(
                side_effect=[{"id": "conv-1"}, {"id": "conv-2"}]
            )
            agent_api = MagicMock()
            agent_api.send_message = AsyncMock(
                side_effect=[
                    {"ok": True},
                    AntigravityError("NOT_FOUND", "deleted", status=404),
                ]
            )
            project_registry = MagicMock()
            project_registry.list_projects = MagicMock(return_value=[{"id": "proj-1", "name": "Demo"}])
            deskdive_svc = MagicMock()
            deskdive_svc.stop = AsyncMock(return_value={"ok": True})

            disp = PcVoiceDispatcher(
                conv_client=conv_client,
                agent_api=agent_api,
                project_registry=project_registry,
                deskdive_service=deskdive_svc,
                session_file=session_file,
            )

            # 1st utterance creates conversation and persists ID
            r1 = await disp.dispatch("看一下屏幕")
            self.assertEqual(r1["conversationId"], "conv-1")
            self.assertEqual(r1["method"], "create")
            self.assertTrue(session_file.exists())
            self.assertEqual(json.loads(session_file.read_text("utf-8"))["conversationId"], "conv-1")
            sent_prompt = conv_client.create_conversation.await_args.kwargs["prompt"][0]["text"]
            self.assertTrue(sent_prompt.startswith(DEFAULT_VOICE_PROMPT_PREFIX))

            # 2nd utterance reuses conversation
            r2 = await disp.dispatch("帮我点一下确定")
            self.assertEqual(r2["conversationId"], "conv-1")
            self.assertEqual(r2["method"], "send")

            # 3rd utterance encounters deleted conversation -> recreates conv-2
            r3 = await disp.dispatch("打开记事本")
            self.assertEqual(r3["conversationId"], "conv-2")
            self.assertEqual(r3["method"], "create")
            self.assertEqual(json.loads(session_file.read_text("utf-8"))["conversationId"], "conv-2")

            # Emergency stop command triggers deskdive_service.stop immediately
            r4 = await disp.dispatch("急停！")
            self.assertTrue(r4["stopped"])
            deskdive_svc.stop.assert_awaited_once_with(clear_annotations=True)

    async def test_assistant_manual_always_on_and_cancel_flows(self) -> None:
        silence = _pcm_chunk(0)
        speech = _pcm_chunk(7000)
        transcribed_calls: list[bytes] = []

        class _FakeStt:
            async def transcribe_base64(self, b64: str, **kwargs):
                transcribed_calls.append(kwargs.get("mime_type", ""))
                return {"text": "帮我打开浏览器", "durationMs": 500, "engine": "antigravity-ls"}

        dispatched: list[str] = []

        class _FakeDispatcher:
            async def dispatch(self, text: str) -> dict:
                dispatched.append(text)
                return {"ok": True, "conversationId": "conv-x", "method": "send", "stopped": False}

        hud = _FakeHud()
        # Simulate one utterance (speech x2 + silence x5)
        fake_rec = _FakeRecorder([speech, speech, silence, silence, silence, silence, silence])
        assistant = PcVoiceAssistant(
            stt_service=_FakeStt(),  # type: ignore[arg-type]
            dispatcher=_FakeDispatcher(),  # type: ignore[arg-type]
            hud=hud,  # type: ignore[arg-type]
            recorder_factory=lambda: fake_rec,
            enable_hotkeys=False,
            chunk_ms=100,
            silence_stop_ms=400,
            onset_ms=200,
        )
        loop = asyncio.get_running_loop()
        assistant.start(loop)
        try:
            # Manual F8 toggle
            assistant.toggle_listen()
            for _ in range(30):
                if dispatched:
                    break
                await asyncio.sleep(0.05)
            self.assertEqual(dispatched, ["帮我打开浏览器"])
            self.assertEqual(len(transcribed_calls), 1)
            states = [e["state"] for e in hud.events if "state" in e]
            self.assertIn("listening", states)
            self.assertIn("transcribing", states)
            self.assertIn("dispatched", states)

            # Cancel flow does not transcribe or dispatch
            dispatched.clear()
            transcribed_calls.clear()
            assistant.toggle_listen()
            assistant.cancel()
            await asyncio.sleep(0.05)
            self.assertEqual(dispatched, [])
            self.assertEqual(transcribed_calls, [])

            # Always-on toggle sets flag cleanly and toggles back off
            assistant.toggle_always_on()
            self.assertTrue(assistant.always_on)
            assistant.toggle_always_on()
            self.assertFalse(assistant.always_on)
        finally:
            assistant.stop()


if __name__ == "__main__":
    unittest.main(verbosity=2)
