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


class AntigravityLsTranscriberTests(unittest.IsolatedAsyncioTestCase):
    def _make_wav_bytes(self, duration_sec: float = 0.2, sample_rate: int = 16000) -> bytes:
        import io
        import wave

        buf = io.BytesIO()
        num_frames = int(duration_sec * sample_rate)
        with wave.open(buf, "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(sample_rate)
            wf.writeframes(b"\x00\x00" * num_frames)
        return buf.getvalue()

    def _start_fake_ls_server(self, *, fail_status: int = 0, error_frame: bool = False):
        import http.server
        import json
        import struct
        import threading

        recorded: dict = {
            "init": None,
            "init_headers": {},
            "chunks": [],
            "end": None,
        }

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):  # noqa: A002
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length) if length > 0 else b""
                path = self.path
                if path == "/exa.language_server_pb.LanguageServerService/StreamAudioTranscription":
                    if fail_status:
                        self.send_response(fail_status)
                        self.send_header("Content-Type", "application/json")
                        self.end_headers()
                        self.wfile.write(b'{"message":"boom"}')
                        return
                    recorded["init_headers"] = dict(self.headers)
                    if len(body) >= 5:
                        _flags, plen = struct.unpack(">BI", body[:5])
                        recorded["init"] = json.loads(body[5 : 5 + plen].decode("utf-8"))
                    self.send_response(200)
                    self.send_header("Content-Type", "application/connect+json")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    if error_frame:
                        err = json.dumps({"error": {"code": "internal", "message": "stt failed"}}).encode("utf-8")
                        self.wfile.write(struct.pack(">BI", 2, len(err)) + err)
                        self.wfile.flush()
                        return
                    ready = json.dumps({"ready": {"sessionId": "sess-42"}}).encode("utf-8")
                    self.wfile.write(struct.pack(">BI", 0, len(ready)) + ready)
                    self.wfile.flush()
                    # Wait briefly until EndAudioSession arrives
                    done_evt.wait(timeout=5.0)
                    msgs = [
                        (0, {"transcription": {"text": "你", "isFinal": False}}),
                        (0, {"transcription": {"text": "你好", "isFinal": True}}),
                        (0, {"transcription": {"text": "世界", "isFinal": False}}),
                        (0, {"complete": {}}),
                        (2, {}),
                    ]
                    for flags, obj in msgs:
                        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
                        self.wfile.write(struct.pack(">BI", flags, len(raw)) + raw)
                    self.wfile.flush()
                    return

                if path == "/exa.language_server_pb.LanguageServerService/SendAudioChunk":
                    recorded["chunks"].append(json.loads(body.decode("utf-8")))
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(b"{}")
                    return

                if path == "/exa.language_server_pb.LanguageServerService/EndAudioSession":
                    recorded["end"] = json.loads(body.decode("utf-8"))
                    done_evt.set()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(b"{}")
                    return

                self.send_response(404)
                self.end_headers()

        done_evt = threading.Event()
        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        return srv, t, recorded, done_evt

    def test_validates_loopback_address(self) -> None:
        from agy_bridge.voice_stt import AntigravityLsTranscriber

        with self.assertRaises(AntigravityError):
            AntigravityLsTranscriber("example.com:8080", "tok")

    def test_connect_stream_chunking_merge_and_wav_duration(self) -> None:
        import base64
        from agy_bridge.voice_stt import AntigravityLsTranscriber

        srv, _t, recorded, done_evt = self._start_fake_ls_server()
        try:
            port = srv.server_address[1]
            tr = AntigravityLsTranscriber(f"127.0.0.1:{port}", "csrf-xyz", timeout=5.0)
            # > 64KB WAV to test 32768-byte chunking (3 chunks)
            wav_bytes = self._make_wav_bytes(duration_sec=2.5, sample_rate=16000)
            self.assertGreater(len(wav_bytes), 65536)

            text, dur_ms = tr.transcribe_bytes(wav_bytes, mime_type="audio/wav", language="zh")
            self.assertEqual(text, "你好世界")
            self.assertEqual(dur_ms, 2500)

            self.assertEqual(
                recorded["init"],
                {"mimeType": "audio/wav", "continuous": False, "languageCodes": ["zh-CN", "en-US"]},
            )
            self.assertEqual(recorded["init_headers"].get("x-codeium-csrf-token"), "csrf-xyz")
            self.assertEqual(recorded["init_headers"].get("Connect-Protocol-Version"), "1")
            self.assertEqual(recorded["init_headers"].get("Content-Type"), "application/connect+json")

            chunks = recorded["chunks"]
            self.assertGreaterEqual(len(chunks), 3)
            self.assertEqual([c["sequenceNumber"] for c in chunks], list(range(len(chunks))))
            self.assertTrue(all(c["sessionId"] == "sess-42" for c in chunks))
            reassembled = b"".join(base64.b64decode(c["data"]) for c in chunks)
            self.assertEqual(reassembled, wav_bytes)
            self.assertEqual(
                recorded["end"],
                {"sessionId": "sess-42", "lastSequenceNumber": len(chunks) - 1},
            )
        finally:
            done_evt.set()
            srv.shutdown()
            srv.server_close()

    def test_language_mapping_en_and_zh_cn(self) -> None:
        from agy_bridge.voice_stt import AntigravityLsTranscriber

        srv, _t, recorded, done_evt = self._start_fake_ls_server()
        try:
            port = srv.server_address[1]
            tr = AntigravityLsTranscriber(f"127.0.0.1:{port}", "csrf-xyz", timeout=5.0)
            text, dur_ms = tr.transcribe_bytes(b"not-a-wav", mime_type="audio/webm;codecs=opus", language="en")
            self.assertEqual(text, "你好世界")
            self.assertEqual(dur_ms, 0)
            self.assertEqual(recorded["init"]["languageCodes"], ["en-US"])
            self.assertEqual(recorded["init"]["mimeType"], "audio/webm")
        finally:
            done_evt.set()
            srv.shutdown()
            srv.server_close()

    def test_non_200_and_error_frame_raise_antigravity_error(self) -> None:
        from agy_bridge.voice_stt import AntigravityLsTranscriber

        srv1, _t1, _r1, e1 = self._start_fake_ls_server(fail_status=503)
        try:
            tr1 = AntigravityLsTranscriber(f"127.0.0.1:{srv1.server_address[1]}", "tok", timeout=5.0)
            with self.assertRaises(AntigravityError):
                tr1.transcribe_bytes(b"abc")
        finally:
            e1.set()
            srv1.shutdown()
            srv1.server_close()

        srv2, _t2, _r2, e2 = self._start_fake_ls_server(error_frame=True)
        try:
            tr2 = AntigravityLsTranscriber(f"127.0.0.1:{srv2.server_address[1]}", "tok", timeout=5.0)
            with self.assertRaises(AntigravityError):
                tr2.transcribe_bytes(b"abc")
        finally:
            e2.set()
            srv2.shutdown()
            srv2.server_close()

    async def test_voice_stt_prefers_antigravity_ls_and_falls_back_to_whisper(self) -> None:
        calls: list[str] = []

        def fake_ls(audio_bytes: bytes, mime_type: str, language: str) -> tuple[str, int]:
            calls.append("ls")
            return "  来自LS的转录  ", 1111

        def fake_whisper(path: Path, language: str = "zh") -> tuple[str, int]:
            calls.append("whisper")
            return "来自Whisper的转录", 2222

        raw_b64 = base64.b64encode(b"RIFFdemoWAVE").decode("ascii")
        svc_ok = VoiceSttService(
            transcribe_fn=fake_whisper,
            antigravity_transcribe_fn=fake_ls,
            prefer_antigravity_ls=True,
        )
        res_ok = await svc_ok.transcribe_base64(raw_b64, mime_type="audio/wav", language="zh")
        self.assertEqual(res_ok["text"], "来自LS的转录")
        self.assertEqual(res_ok["durationMs"], 1111)
        self.assertEqual(res_ok["engine"], "antigravity-ls")
        self.assertEqual(calls, ["ls"])

        # Fallback on AntigravityError
        calls.clear()

        def failing_ls(audio_bytes: bytes, mime_type: str, language: str) -> tuple[str, int]:
            calls.append("ls-fail")
            raise AntigravityError("LS_ERROR", "offline", status=503)

        svc_fb = VoiceSttService(
            transcribe_fn=fake_whisper,
            antigravity_transcribe_fn=failing_ls,
            prefer_antigravity_ls=True,
        )
        res_fb = await svc_fb.transcribe_base64(raw_b64, mime_type="audio/wav", language="zh")
        self.assertEqual(res_fb["text"], "来自Whisper的转录")
        self.assertEqual(res_fb["durationMs"], 2222)
        self.assertEqual(res_fb["engine"], "faster-whisper")
        self.assertEqual(calls, ["ls-fail", "whisper"])

        # Fallback on OSError
        calls.clear()

        def os_failing_ls(audio_bytes: bytes, mime_type: str, language: str) -> tuple[str, int]:
            calls.append("ls-os")
            raise OSError("connection refused")

        svc_os = VoiceSttService(
            transcribe_fn=fake_whisper,
            antigravity_transcribe_fn=os_failing_ls,
            prefer_antigravity_ls=True,
        )
        res_os = await svc_os.transcribe_base64(raw_b64, mime_type="audio/wav", language="zh")
        self.assertEqual(res_os["engine"], "faster-whisper")
        self.assertEqual(calls, ["ls-os", "whisper"])

        # sync helper
        sync_res = svc_ok.transcribe_bytes_sync(b"RIFFdemo", mime_type="audio/wav", language="zh")
        self.assertEqual(sync_res["text"], "来自LS的转录")
        self.assertEqual(sync_res["engine"], "antigravity-ls")

        # prefer_antigravity_ls=False skips LS
        calls.clear()
        svc_skip = VoiceSttService(
            transcribe_fn=fake_whisper,
            antigravity_transcribe_fn=fake_ls,
            prefer_antigravity_ls=False,
        )
        res_skip = await svc_skip.transcribe_base64(raw_b64)
        self.assertEqual(res_skip["engine"], "faster-whisper")
        self.assertEqual(calls, ["whisper"])

    def test_local_stt_loopback_server_health_multipart_json_and_413(self) -> None:
        import http.client
        import json
        from agy_bridge.voice_stt import LocalSttLoopbackServer

        seen: list[tuple[bytes, str, str]] = []

        def fake_ls(audio_bytes: bytes, mime_type: str, language: str) -> tuple[str, int]:
            seen.append((audio_bytes, mime_type, language))
            return "环回识别结果", 300

        svc = VoiceSttService(
            antigravity_transcribe_fn=fake_ls,
            prefer_antigravity_ls=True,
        )
        server = LocalSttLoopbackServer(svc, port=0)
        server.start()
        try:
            host, port = server.server_address
            self.assertEqual(host, "127.0.0.1")

            # GET /health, /, /v1, /v1/models
            for check_path in ("/health", "/", "/v1"):
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
                conn.request("GET", check_path)
                resp = conn.getresponse()
                body = json.loads(resp.read().decode("utf-8"))
                conn.close()
                self.assertEqual(resp.status, 200, f"{check_path} should return 200")
                self.assertTrue(body["ok"])
                self.assertIn("engine", body)

            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
            conn.request("GET", "/v1/models")
            resp = conn.getresponse()
            models_body = json.loads(resp.read().decode("utf-8"))
            conn.close()
            self.assertEqual(resp.status, 200)
            self.assertEqual(models_body.get("object"), "list")
            model_ids = [m.get("id") for m in models_body.get("data", [])]
            self.assertIn("whisper-1", model_ids)
            self.assertIn("antigravity-ls", model_ids)

            # POST /v1/audio/transcriptions multipart/form-data
            boundary = "----AgyTestBoundary123"
            mp_body = (
                f"--{boundary}\r\n"
                'Content-Disposition: form-data; name="language"\r\n\r\n'
                "zh\r\n"
                f"--{boundary}\r\n"
                'Content-Disposition: form-data; name="file"; filename="clip.wav"\r\n'
                "Content-Type: audio/wav\r\n\r\n"
            ).encode("utf-8") + b"RIFFtestaudio" + f"\r\n--{boundary}--\r\n".encode("utf-8")
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
            conn.request(
                "POST",
                "/v1/audio/transcriptions",
                body=mp_body,
                headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
            )
            resp = conn.getresponse()
            body = json.loads(resp.read().decode("utf-8"))
            conn.close()
            self.assertEqual(resp.status, 200)
            self.assertEqual(body, {"text": "环回识别结果"})
            self.assertEqual(seen[-1], (b"RIFFtestaudio", "audio/wav", "zh"))

            # POST /v1/audio/transcriptions JSON
            js_body = json.dumps(
                {
                    "audioBase64": base64.b64encode(b"JSONAUDIO").decode("ascii"),
                    "mimeType": "audio/ogg",
                    "language": "en",
                }
            ).encode("utf-8")
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
            conn.request(
                "POST",
                "/v1/audio/transcriptions",
                body=js_body,
                headers={"Content-Type": "application/json"},
            )
            resp = conn.getresponse()
            body = json.loads(resp.read().decode("utf-8"))
            conn.close()
            self.assertEqual(resp.status, 200)
            self.assertEqual(body, {"text": "环回识别结果"})
            self.assertEqual(seen[-1], (b"JSONAUDIO", "audio/ogg", "en"))

            # POST oversized -> 413
            big_body = (
                f"--{boundary}\r\n"
                'Content-Disposition: form-data; name="file"; filename="big.wav"\r\n'
                "Content-Type: audio/wav\r\n\r\n"
            ).encode("utf-8") + (b"X" * (10 * 1024 * 1024 + 10)) + f"\r\n--{boundary}--\r\n".encode("utf-8")
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
            conn.request(
                "POST",
                "/v1/audio/transcriptions",
                body=big_body,
                headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
            )
            resp = conn.getresponse()
            _ = resp.read()
            conn.close()
            self.assertEqual(resp.status, 413)
        finally:
            server.stop()


if __name__ == "__main__":
    unittest.main()
