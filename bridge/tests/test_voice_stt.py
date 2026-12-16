"""Offline unit tests for local faster-whisper VoiceSttService and voice.transcribe RPC."""

from __future__ import annotations

import base64
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock

from _test_helpers import BRIDGE_DIR  # noqa: F401

from agy_bridge.antigravity_api import AntigravityError

try:
    from agy_bridge.voice_stt import VoiceSttService

    IMPORT_ERROR = None
except ImportError as exc:  # pragma: no cover - expected during RED phase
    IMPORT_ERROR = exc


class VoiceSttTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        if IMPORT_ERROR is not None:
            self.fail(f"agy_bridge.voice_stt not implemented yet: {IMPORT_ERROR}")

    async def test_transcribe_base64_rejects_empty_and_invalid_and_oversized(self) -> None:
        svc = VoiceSttService(transcribe_fn=lambda path, language="zh": ("不应调用", 100))

        with self.assertRaises(AntigravityError) as ctx_empty:
            await svc.transcribe_base64("")
        self.assertEqual(ctx_empty.exception.code, "INVALID_ARGUMENT")

        with self.assertRaises(AntigravityError) as ctx_bad:
            await svc.transcribe_base64("!!!not-base64!!!")
        self.assertEqual(ctx_bad.exception.code, "INVALID_ARGUMENT")

        oversized = base64.b64encode(b"A" * (10 * 1024 * 1024 + 1)).decode("ascii")
        with self.assertRaises(AntigravityError) as ctx_big:
            await svc.transcribe_base64(oversized)
        self.assertEqual(ctx_big.exception.code, "AUDIO_TOO_LARGE")

    async def test_transcribe_base64_decodes_runs_engine_and_cleans_temp_file(self) -> None:
        observed_bytes: list[bytes] = []
        observed_paths: list[Path] = []

        def fake_transcribe(audio_path: Path, language: str = "zh") -> tuple[str, int]:
            observed_paths.append(audio_path)
            observed_bytes.append(audio_path.read_bytes())
            self.assertEqual(audio_path.suffix, ".wav")
            self.assertEqual(language, "zh")
            return "  打开 桌面 画中画  ", 1250

        svc = VoiceSttService(transcribe_fn=fake_transcribe)
        raw_payload = b"RIFF\x24\x00\x00\x00WAVEfmt "
        b64 = base64.b64encode(raw_payload).decode("ascii")

        res = await svc.transcribe_base64(b64, mime_type="audio/wav", language="zh", duration_ms=1400)
        self.assertEqual(res["text"], "打开 桌面 画中画")
        self.assertEqual(res["engine"], "faster-whisper")
        self.assertEqual(res["durationMs"], 1400)
        self.assertEqual(observed_bytes, [raw_payload])
        self.assertFalse(observed_paths[0].exists(), "Temporary audio file must be deleted after transcription")

    async def test_dispatcher_routes_voice_transcribe_rpc(self) -> None:
        from agy_bridge.runner import BridgeDispatcher

        svc = VoiceSttService(transcribe_fn=lambda path, language="zh": ("测试语音识别", 900))
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            dispatcher = BridgeDispatcher(
                conv_client=MagicMock(),
                agent_api=MagicMock(),
                project_registry=MagicMock(),
                transcript_reader=MagicMock(),
                fleet_orchestrator=MagicMock(),
                files_service=MagicMock(),
                desktop_controller=MagicMock(),
                quota_service=MagicMock(),
                hostname="TEST",
                voice_stt=svc,
            )
            payload = base64.b64encode(b"RIFFdemoWAVE").decode("ascii")
            res = await dispatcher.handle_rpc(
                "v-1",
                "voice.transcribe",
                {"audioBase64": payload, "mimeType": "audio/wav", "language": "zh"},
            )
            self.assertTrue(res["ok"])
            self.assertEqual(res["result"]["text"], "测试语音识别")

    def test_decode_wav_float32_handles_mono_stereo_and_resampling(self) -> None:
        import io
        import wave

        svc = VoiceSttService(transcribe_fn=lambda path, language="zh": ("ok", 0))
        with tempfile.TemporaryDirectory() as tmp:
            wav_path = Path(tmp) / "stereo48k.wav"
            buf = io.BytesIO()
            with wave.open(buf, "wb") as wf:
                wf.setnchannels(2)
                wf.setsampwidth(2)
                wf.setframerate(48000)
                wf.writeframes(b"\x00\x10\x00\x10" * 4800)  # 0.1s stereo
            wav_path.write_bytes(buf.getvalue())

            arr = svc._decode_wav_float32(wav_path)
            self.assertIsNotNone(arr)
            self.assertEqual(arr.dtype.name, "float32")
            self.assertEqual(len(arr), 1600)


if __name__ == "__main__":
    unittest.main()
