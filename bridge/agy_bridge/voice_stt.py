"""Local speech-to-text service: Antigravity LS Connect stream with faster-whisper fallback + loopback HTTP server."""

from __future__ import annotations

import asyncio
import base64
import binascii
from dataclasses import dataclass
from email.parser import BytesParser
from email.policy import default as _EMAIL_DEFAULT_POLICY
import http.client
import http.server
import io
import json
import logging
from pathlib import Path
import re
import struct
import tempfile
import threading
from typing import Any, Callable
import urllib.parse
import wave

from .antigravity_api import AntigravityError, validate_loopback_ls_address

LOGGER = logging.getLogger("agy_bridge.voice_stt")

MAX_AUDIO_BYTES = 10 * 1024 * 1024
DEFAULT_LOCAL_STT_PORT = 18791
DEFAULT_WHISPER_MODEL = "base"
DEFAULT_LOCAL_MODEL_DIR = Path.home() / ".gemini" / "antigravity" / "sidecar_data" / "agy-nexus" / "whisper-base"
DEFAULT_INITIAL_PROMPT = "以下是普通话简体中文语音转录，包含常见中英文编程词汇。"
_LS_CHUNK_BYTES = 32768
_MAX_CONNECT_FRAME_BYTES = 16 * 1024 * 1024

_DATA_URL_PREFIX_RE = re.compile(r"^data:[^;]+;base64,", re.IGNORECASE)
_MIME_TO_SUFFIX: dict[str, str] = {
    "audio/wav": ".wav",
    "audio/x-wav": ".wav",
    "audio/wave": ".wav",
    "audio/webm": ".webm",
    "audio/ogg": ".ogg",
    "audio/mpeg": ".mp3",
    "audio/mp3": ".mp3",
    "audio/mp4": ".m4a",
    "audio/m4a": ".m4a",
    "audio/aac": ".aac",
    "audio/flac": ".flac",
}


def _clean_mime(mime_type: str) -> str:
    return str(mime_type or "").split(";")[0].strip().lower() or "audio/wav"


def _suffix_for_mime(mime_type: str) -> str:
    return _MIME_TO_SUFFIX.get(_clean_mime(mime_type), ".wav")


def _language_codes_for(language: str) -> list[str]:
    lang = str(language or "zh").strip()
    low = lang.lower()
    if not low or low in ("zh", "zh-cn", "zh-hans") or (low.startswith("zh") and "tw" not in low and "hk" not in low and "hant" not in low):
        return ["zh-CN", "en-US"]
    if low in ("zh-tw", "zh-hk", "zh-hant"):
        return ["zh-TW", "en-US"]
    if low == "en" or low.startswith("en-"):
        return ["en-US"]
    return [lang]


def _detect_wav_duration_ms(audio_bytes: bytes) -> int:
    try:
        with wave.open(io.BytesIO(audio_bytes), "rb") as wf:
            framerate = wf.getframerate()
            if framerate <= 0:
                return 0
            return int(round((wf.getnframes() / float(framerate)) * 1000.0))
    except (wave.Error, EOFError, OSError, ValueError):
        return 0


def _read_exact(resp: http.client.HTTPResponse, n: int) -> bytes:
    if n <= 0:
        return b""
    chunks: list[bytes] = []
    remaining = n
    while remaining > 0:
        part = resp.read(remaining)
        if not part:
            break
        chunks.append(part)
        remaining -= len(part)
    return b"".join(chunks)


def _read_connect_frame(resp: http.client.HTTPResponse) -> tuple[int, dict[str, Any]] | None:
    header = _read_exact(resp, 5)
    if not header:
        return None
    if len(header) < 5:
        raise AntigravityError("LS_STT_PROTOCOL", "Truncated Connect stream frame header", status=502)
    flags, length = struct.unpack(">BI", header)
    if length > _MAX_CONNECT_FRAME_BYTES:
        raise AntigravityError("LS_STT_PROTOCOL", f"Connect frame too large: {length}", status=502)
    body = _read_exact(resp, length)
    if len(body) < length:
        raise AntigravityError("LS_STT_PROTOCOL", "Truncated Connect stream frame payload", status=502)
    if not body:
        return flags, {}
    try:
        obj = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise AntigravityError("LS_STT_PROTOCOL", f"Invalid Connect JSON frame: {exc}", status=502) from exc
    return flags, obj if isinstance(obj, dict) else {"value": obj}


class AntigravityLsTranscriber:
    """Streams audio to local Antigravity LanguageServerService via Connect HTTP+JSON without proxy."""

    def __init__(self, ls_address: str, csrf_token: str, *, timeout: float = 15.0) -> None:
        addr = validate_loopback_ls_address(ls_address)
        if not addr:
            raise AntigravityError("UNSAFE_LS_ADDRESS", "ls_address is required", status=400)
        parsed = urllib.parse.urlsplit(f"http://{addr}")
        host = parsed.hostname or ""
        port = parsed.port
        if not host or port is None:
            raise AntigravityError("UNSAFE_LS_ADDRESS", f"LS address must include host and port: {addr}", status=400)
        self.ls_address = addr
        self._host = host
        self._port = port
        self.csrf_token = str(csrf_token or "").strip()
        self.timeout = float(timeout)

    def _unary_post(self, path: str, payload: dict[str, Any]) -> dict[str, Any]:
        conn = http.client.HTTPConnection(self._host, self._port, timeout=self.timeout)
        try:
            data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            conn.request(
                "POST",
                path,
                body=data,
                headers={
                    "Content-Type": "application/json",
                    "Connect-Protocol-Version": "1",
                    "x-codeium-csrf-token": self.csrf_token,
                },
            )
            resp = conn.getresponse()
            raw = resp.read()
            if resp.status != 200:
                snippet = raw.decode("utf-8", errors="replace")[:300]
                raise AntigravityError(
                    "LS_STT_FAILED",
                    f"Antigravity LS {path} returned HTTP {resp.status}: {snippet}",
                    status=502,
                )
            if not raw.strip():
                return {}
            try:
                parsed = json.loads(raw.decode("utf-8"))
                return parsed if isinstance(parsed, dict) else {}
            except ValueError:
                return {}
        except AntigravityError:
            raise
        except (http.client.HTTPException, OSError) as exc:
            raise AntigravityError("LS_STT_UNREACHABLE", f"Antigravity LS request failed: {exc}", status=503) from exc
        finally:
            try:
                conn.close()
            except OSError:
                pass

    def transcribe_bytes(
        self,
        audio_bytes: bytes,
        *,
        mime_type: str = "audio/wav",
        language: str = "zh",
    ) -> tuple[str, int]:
        if not audio_bytes:
            raise AntigravityError("INVALID_ARGUMENT", "Audio payload is empty", status=400)

        clean_mime = _clean_mime(mime_type)
        lang_codes = _language_codes_for(language)
        init_bytes = json.dumps(
            {
                "mimeType": clean_mime,
                "continuous": False,
                "languageCodes": lang_codes,
            },
            ensure_ascii=False,
        ).encode("utf-8")
        init_frame = struct.pack(">BI", 0, len(init_bytes)) + init_bytes

        stream_conn = http.client.HTTPConnection(self._host, self._port, timeout=self.timeout)
        try:
            stream_conn.request(
                "POST",
                "/exa.language_server_pb.LanguageServerService/StreamAudioTranscription",
                body=init_frame,
                headers={
                    "Content-Type": "application/connect+json",
                    "Connect-Protocol-Version": "1",
                    "x-codeium-csrf-token": self.csrf_token,
                },
            )
            resp = stream_conn.getresponse()
            if resp.status != 200:
                raw_err = resp.read().decode("utf-8", errors="replace")[:300]
                raise AntigravityError(
                    "LS_STT_FAILED",
                    f"StreamAudioTranscription returned HTTP {resp.status}: {raw_err}",
                    status=502,
                )

            first = _read_connect_frame(resp)
            if first is None:
                raise AntigravityError("LS_STT_FAILED", "StreamAudioTranscription closed before ready frame", status=502)
            flags, payload = first
            if payload.get("error"):
                err_obj = payload["error"]
                msg = err_obj.get("message") if isinstance(err_obj, dict) else str(err_obj)
                raise AntigravityError("LS_STT_FAILED", f"StreamAudioTranscription error: {msg}", status=502)
            if flags & 2:
                raise AntigravityError("LS_STT_FAILED", "StreamAudioTranscription ended before ready frame", status=502)

            ready = payload.get("ready") if isinstance(payload.get("ready"), dict) else {}
            session_id = str(ready.get("sessionId") or "").strip()
            if not session_id:
                raise AntigravityError("LS_STT_FAILED", "StreamAudioTranscription missing ready.sessionId", status=502)

            seq = 0
            for offset in range(0, len(audio_bytes), _LS_CHUNK_BYTES):
                chunk = audio_bytes[offset : offset + _LS_CHUNK_BYTES]
                self._unary_post(
                    "/exa.language_server_pb.LanguageServerService/SendAudioChunk",
                    {
                        "sessionId": session_id,
                        "data": base64.b64encode(chunk).decode("ascii"),
                        "sequenceNumber": seq,
                    },
                )
                seq += 1

            last_seq = max(0, seq - 1)
            self._unary_post(
                "/exa.language_server_pb.LanguageServerService/EndAudioSession",
                {
                    "sessionId": session_id,
                    "lastSequenceNumber": last_seq,
                },
            )

            final_parts: list[str] = []
            partial = ""
            while True:
                frame = _read_connect_frame(resp)
                if frame is None:
                    break
                f_flags, f_payload = frame
                if f_payload.get("error"):
                    err_obj = f_payload["error"]
                    msg = err_obj.get("message") if isinstance(err_obj, dict) else str(err_obj)
                    raise AntigravityError("LS_STT_FAILED", f"StreamAudioTranscription error: {msg}", status=502)
                tr = f_payload.get("transcription")
                if isinstance(tr, dict):
                    t = str(tr.get("text") or "")
                    if tr.get("isFinal"):
                        final_parts.append(t)
                        partial = ""
                    else:
                        partial = t
                if "complete" in f_payload or (f_flags & 2):
                    break

            merged = ("".join(final_parts) + partial).strip()
            duration_ms = _detect_wav_duration_ms(audio_bytes)
            return merged, duration_ms
        except AntigravityError:
            raise
        except (http.client.HTTPException, OSError) as exc:
            raise AntigravityError("LS_STT_UNREACHABLE", f"Antigravity LS stream failed: {exc}", status=503) from exc
        finally:
            try:
                stream_conn.close()
            except OSError:
                pass


@dataclass
class VoiceSttResult:
    text: str
    duration_ms: int
    engine: str = "faster-whisper"

    def to_dict(self) -> dict[str, Any]:
        return {
            "text": self.text,
            "durationMs": self.duration_ms,
            "engine": self.engine,
        }


class VoiceSttService:
    """Thread-safe STT service preferring local Antigravity LS stream with faster-whisper fallback."""

    def __init__(
        self,
        *,
        model_name: str = DEFAULT_WHISPER_MODEL,
        device: str = "cpu",
        compute_type: str = "int8",
        transcribe_fn: Callable[[Path, str], tuple[str, int]] | None = None,
        ls_address: str = "",
        csrf_token: str = "",
        antigravity_transcribe_fn: Callable[[bytes, str, str], tuple[str, int]] | None = None,
        prefer_antigravity_ls: bool = True,
    ) -> None:
        self.model_name = model_name
        self.device = device
        self.compute_type = compute_type
        self._custom_transcribe_fn = transcribe_fn
        self.ls_address = str(ls_address or "").strip()
        self.csrf_token = str(csrf_token or "").strip()
        self._antigravity_transcribe_fn = antigravity_transcribe_fn
        self.prefer_antigravity_ls = bool(prefer_antigravity_ls)
        self._model: Any | None = None
        self._model_lock = threading.Lock()
        self._infer_lock = threading.Lock()

    @property
    def active_engine_name(self) -> str:
        if self.prefer_antigravity_ls and (
            self._antigravity_transcribe_fn is not None or (self.ls_address and self.csrf_token)
        ):
            return "antigravity-ls"
        return "faster-whisper"

    def _get_model(self) -> Any:
        if self._model is not None:
            return self._model
        with self._model_lock:
            if self._model is not None:
                return self._model
            try:
                from faster_whisper import WhisperModel
            except ImportError as exc:
                raise AntigravityError(
                    "VOICE_STT_UNAVAILABLE",
                    f"faster-whisper is not installed on bridge host: {exc}",
                    status=503,
                ) from exc
            try:
                model_ref = self.model_name
                if (
                    model_ref == DEFAULT_WHISPER_MODEL
                    and (DEFAULT_LOCAL_MODEL_DIR / "model.bin").is_file()
                    and (DEFAULT_LOCAL_MODEL_DIR / "config.json").is_file()
                ):
                    model_ref = str(DEFAULT_LOCAL_MODEL_DIR)
                self._model = WhisperModel(
                    model_ref,
                    device=self.device,
                    compute_type=self.compute_type,
                )
            except Exception as exc:
                raise AntigravityError(
                    "VOICE_STT_UNAVAILABLE",
                    f"Failed to load faster-whisper model '{self.model_name}': {exc}",
                    status=503,
                ) from exc
            return self._model

    def _decode_wav_float32(self, audio_path: Path) -> Any | None:
        """Decode PCM WAV with stdlib wave + numpy to bypass PyAV compatibility quirks."""
        try:
            import numpy as np
        except ImportError:
            return None

        try:
            with wave.open(str(audio_path), "rb") as wf:
                channels = wf.getnchannels()
                sampwidth = wf.getsampwidth()
                sample_rate = wf.getframerate()
                frames = wf.readframes(wf.getnframes())
        except (wave.Error, EOFError, OSError):
            return None

        if not frames or sampwidth != 2 or channels <= 0 or sample_rate <= 0:
            return None

        pcm = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
        if channels > 1:
            usable = (len(pcm) // channels) * channels
            pcm = pcm[:usable].reshape(-1, channels).mean(axis=1)

        if sample_rate != 16000 and len(pcm) > 1:
            target_len = max(1, int(round(len(pcm) * (16000.0 / float(sample_rate)))))
            x_old = np.linspace(0.0, 1.0, num=len(pcm), endpoint=False)
            x_new = np.linspace(0.0, 1.0, num=target_len, endpoint=False)
            pcm = np.interp(x_new, x_old, pcm).astype(np.float32)

        return pcm

    def _transcribe_file_sync(self, audio_path: Path, language: str = "zh") -> tuple[str, int]:
        if self._custom_transcribe_fn is not None:
            return self._custom_transcribe_fn(audio_path, language)

        model = self._get_model()
        lang = str(language or "zh").strip() or "zh"
        if "-" in lang:
            lang = lang.split("-")[0]

        decoded_wav = self._decode_wav_float32(audio_path) if audio_path.suffix.lower() == ".wav" else None
        transcribe_input: Any = decoded_wav if decoded_wav is not None else str(audio_path)

        with self._infer_lock:
            try:
                segments, info = model.transcribe(
                    transcribe_input,
                    language=lang,
                    beam_size=1,
                    vad_filter=True,
                    initial_prompt=DEFAULT_INITIAL_PROMPT,
                )
                text = "".join(str(seg.text or "") for seg in segments).strip()
                if not text:
                    # Short utterance fallback without aggressive VAD trimming
                    segments, info = model.transcribe(
                        transcribe_input,
                        language=lang,
                        beam_size=1,
                        vad_filter=False,
                        initial_prompt=DEFAULT_INITIAL_PROMPT,
                    )
                    text = "".join(str(seg.text or "") for seg in segments).strip()
            except AntigravityError:
                raise
            except Exception as exc:
                raise AntigravityError(
                    "VOICE_STT_FAILED",
                    f"Local Whisper transcription failed: {exc}",
                    status=500,
                ) from exc

        dur_ms = int(round(float(getattr(info, "duration", 0.0) or 0.0) * 1000))
        return text, dur_ms

    def transcribe_bytes_sync(
        self,
        audio_bytes: bytes,
        *,
        mime_type: str = "audio/wav",
        language: str = "zh",
        duration_ms: int = 0,
    ) -> dict[str, Any]:
        if not audio_bytes:
            raise AntigravityError("INVALID_ARGUMENT", "Decoded audio payload is empty", status=400)
        if len(audio_bytes) > MAX_AUDIO_BYTES:
            raise AntigravityError("AUDIO_TOO_LARGE", "Audio payload exceeds 10MB limit", status=413)

        if self.prefer_antigravity_ls and (
            self._antigravity_transcribe_fn is not None or (self.ls_address and self.csrf_token)
        ):
            try:
                if self._antigravity_transcribe_fn is not None:
                    text, detected_ms = self._antigravity_transcribe_fn(audio_bytes, mime_type, language)
                else:
                    transcriber = AntigravityLsTranscriber(self.ls_address, self.csrf_token)
                    text, detected_ms = transcriber.transcribe_bytes(
                        audio_bytes,
                        mime_type=mime_type,
                        language=language,
                    )
                final_ms = int(duration_ms or 0) or int(detected_ms or 0)
                return VoiceSttResult(
                    text=str(text or "").strip(),
                    duration_ms=final_ms,
                    engine="antigravity-ls",
                ).to_dict()
            except Exception as exc:
                LOGGER.warning("Antigravity LS STT failed (%s); falling back to faster-whisper", exc)

        suffix = _suffix_for_mime(mime_type)
        tmp_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(delete=False, suffix=suffix, prefix="agy-voice-") as fh:
                fh.write(audio_bytes)
                tmp_path = Path(fh.name)
            text, detected_ms = self._transcribe_file_sync(tmp_path, language)
            final_ms = int(duration_ms or 0) or detected_ms
            return VoiceSttResult(
                text=text.strip(),
                duration_ms=final_ms,
                engine="faster-whisper",
            ).to_dict()
        finally:
            if tmp_path is not None:
                try:
                    tmp_path.unlink(missing_ok=True)
                except OSError:
                    pass

    async def transcribe_base64(
        self,
        audio_base64: str,
        *,
        mime_type: str = "audio/wav",
        language: str = "zh",
        duration_ms: int = 0,
    ) -> dict[str, Any]:
        raw_b64 = _DATA_URL_PREFIX_RE.sub("", str(audio_base64 or "").strip())
        raw_b64 = re.sub(r"\s+", "", raw_b64)
        if not raw_b64:
            raise AntigravityError("INVALID_ARGUMENT", "audioBase64 is required", status=400)

        # Quick upper-bound check before allocating large decoded buffer
        if len(raw_b64) > (MAX_AUDIO_BYTES * 4 // 3) + 16:
            raise AntigravityError("AUDIO_TOO_LARGE", "Audio payload exceeds 10MB limit", status=413)

        try:
            audio_bytes = base64.b64decode(raw_b64, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise AntigravityError("INVALID_ARGUMENT", f"Invalid base64 audio payload: {exc}", status=400) from exc

        if not audio_bytes:
            raise AntigravityError("INVALID_ARGUMENT", "Decoded audio payload is empty", status=400)
        if len(audio_bytes) > MAX_AUDIO_BYTES:
            raise AntigravityError("AUDIO_TOO_LARGE", "Audio payload exceeds 10MB limit", status=413)

        return await asyncio.to_thread(
            self.transcribe_bytes_sync,
            audio_bytes,
            mime_type=mime_type,
            language=language,
            duration_ms=duration_ms,
        )


def _parse_multipart_audio(content_type: str, body: bytes) -> tuple[bytes, str, str]:
    """Parse multipart/form-data using stdlib email.parser.BytesParser."""
    header_bytes = f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode("latin-1")
    msg = BytesParser(policy=_EMAIL_DEFAULT_POLICY).parsebytes(header_bytes + body)
    if not msg.is_multipart():
        raise AntigravityError("INVALID_ARGUMENT", "Expected multipart/form-data body", status=400)

    audio_bytes: bytes | None = None
    mime_type = "audio/wav"
    language = "zh"

    for part in msg.iter_parts():
        field_name = str(part.get_param("name", header="content-disposition") or "").strip().lower()
        if field_name == "file":
            payload = part.get_payload(decode=True)
            audio_bytes = payload if isinstance(payload, (bytes, bytearray)) else b""
            part_ct = part.get_content_type()
            if part_ct and part_ct != "application/octet-stream":
                mime_type = part_ct
        elif field_name == "language":
            raw_lang = part.get_payload(decode=True)
            if isinstance(raw_lang, (bytes, bytearray)):
                decoded = raw_lang.decode("utf-8", errors="replace").strip()
                if decoded:
                    language = decoded

    if audio_bytes is None:
        raise AntigravityError("INVALID_ARGUMENT", "Missing multipart 'file' field", status=400)
    if len(audio_bytes) > MAX_AUDIO_BYTES:
        raise AntigravityError("AUDIO_TOO_LARGE", "Audio payload exceeds 10MB limit", status=413)
    if not audio_bytes:
        raise AntigravityError("INVALID_ARGUMENT", "Uploaded audio file is empty", status=400)
    return bytes(audio_bytes), mime_type, language


class LocalSttLoopbackServer:
    """Loopback-only OpenAI Whisper-compatible HTTP server (127.0.0.1) backed by VoiceSttService."""

    def __init__(self, stt_service: VoiceSttService, *, port: int = DEFAULT_LOCAL_STT_PORT) -> None:
        self.stt_service = stt_service
        self.port = int(port)
        self._httpd: http.server.ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    @property
    def server_address(self) -> tuple[str, int]:
        if self._httpd is None:
            return ("127.0.0.1", self.port)
        host, port = self._httpd.server_address[:2]
        return (str(host), int(port))

    def start(self) -> None:
        if self._httpd is not None:
            return
        stt = self.stt_service
        max_raw_body = (MAX_AUDIO_BYTES * 4 // 3) + 1024 * 1024

        class _Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                pass

            def _send_json(self, status: int, payload: dict[str, Any]) -> None:
                raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self) -> None:
                path = urllib.parse.urlsplit(self.path).path.rstrip("/") or "/"
                if path in ("/", "/v1", "/health"):
                    self._send_json(200, {"ok": True, "engine": stt.active_engine_name})
                    return
                if path in ("/v1/models", "/models"):
                    self._send_json(
                        200,
                        {
                            "object": "list",
                            "data": [
                                {"id": "whisper-1", "object": "model"},
                                {"id": "antigravity-ls", "object": "model"},
                            ],
                        },
                    )
                    return
                self._send_json(404, {"error": {"code": "NOT_FOUND", "message": "Not found"}})

            def do_POST(self) -> None:
                path = urllib.parse.urlsplit(self.path).path
                if path != "/v1/audio/transcriptions":
                    self._send_json(404, {"error": {"code": "NOT_FOUND", "message": "Not found"}})
                    return

                try:
                    raw_len = self.headers.get("Content-Length")
                    length = int(raw_len) if raw_len is not None else 0
                except ValueError:
                    self._send_json(400, {"error": {"code": "INVALID_ARGUMENT", "message": "Invalid Content-Length"}})
                    return

                if length > max_raw_body:
                    self._send_json(413, {"error": {"code": "AUDIO_TOO_LARGE", "message": "Audio payload exceeds 10MB limit"}})
                    return
                body = self.rfile.read(length) if length > 0 else b""
                content_type = str(self.headers.get("Content-Type") or "")
                ct_low = content_type.split(";")[0].strip().lower()

                try:
                    if ct_low == "multipart/form-data":
                        audio_bytes, mime_type, language = _parse_multipart_audio(content_type, body)
                    elif ct_low == "application/json":
                        try:
                            payload = json.loads(body.decode("utf-8"))
                        except (UnicodeDecodeError, ValueError) as exc:
                            raise AntigravityError("INVALID_ARGUMENT", f"Invalid JSON body: {exc}", status=400) from exc
                        if not isinstance(payload, dict):
                            raise AntigravityError("INVALID_ARGUMENT", "JSON body must be an object", status=400)
                        raw_b64 = _DATA_URL_PREFIX_RE.sub("", str(payload.get("audioBase64") or "").strip())
                        raw_b64 = re.sub(r"\s+", "", raw_b64)
                        if not raw_b64:
                            raise AntigravityError("INVALID_ARGUMENT", "audioBase64 is required", status=400)
                        if len(raw_b64) > (MAX_AUDIO_BYTES * 4 // 3) + 16:
                            raise AntigravityError("AUDIO_TOO_LARGE", "Audio payload exceeds 10MB limit", status=413)
                        try:
                            audio_bytes = base64.b64decode(raw_b64, validate=True)
                        except (binascii.Error, ValueError) as exc:
                            raise AntigravityError("INVALID_ARGUMENT", f"Invalid base64 audio payload: {exc}", status=400) from exc
                        mime_type = str(payload.get("mimeType") or "audio/wav")
                        language = str(payload.get("language") or "zh")
                    else:
                        raise AntigravityError(
                            "UNSUPPORTED_MEDIA_TYPE",
                            f"Unsupported Content-Type: {ct_low or '<empty>'}",
                            status=415,
                        )

                    result = stt.transcribe_bytes_sync(
                        audio_bytes,
                        mime_type=mime_type,
                        language=language,
                    )
                    self._send_json(200, {"text": result["text"]})
                except AntigravityError as exc:
                    self._send_json(exc.status, {"error": {"code": exc.code, "message": exc.message}})
                except Exception as exc:
                    LOGGER.exception("Unhandled error in local STT loopback server")
                    self._send_json(500, {"error": {"code": "VOICE_STT_FAILED", "message": str(exc)}})

        httpd = http.server.ThreadingHTTPServer(("127.0.0.1", self.port), _Handler)
        httpd.daemon_threads = True
        self._httpd = httpd
        self._thread = threading.Thread(
            target=httpd.serve_forever,
            name="agy-local-stt",
            daemon=True,
        )
        self._thread.start()

    def stop(self) -> None:
        httpd = self._httpd
        thread = self._thread
        self._httpd = None
        self._thread = None
        if httpd is not None:
            try:
                httpd.shutdown()
            except Exception:
                pass
            try:
                httpd.server_close()
            except Exception:
                pass
        if thread is not None:
            thread.join(timeout=2.0)
