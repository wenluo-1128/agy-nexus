"""Local offline speech-to-text service backed by faster-whisper (CPU int8)."""

from __future__ import annotations

import asyncio
import base64
import binascii
from dataclasses import dataclass
from pathlib import Path
import re
import tempfile
import threading
from typing import Any, Callable
import wave

from .antigravity_api import AntigravityError

MAX_AUDIO_BYTES = 10 * 1024 * 1024
DEFAULT_WHISPER_MODEL = "base"
DEFAULT_LOCAL_MODEL_DIR = Path.home() / ".gemini" / "antigravity" / "sidecar_data" / "agy-nexus" / "whisper-base"
DEFAULT_INITIAL_PROMPT = "以下是普通话简体中文语音转录，包含常见中英文编程词汇。"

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


def _suffix_for_mime(mime_type: str) -> str:
    clean = str(mime_type or "").split(";")[0].strip().lower()
    return _MIME_TO_SUFFIX.get(clean, ".wav")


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
    """Thread-safe local Whisper speech recognition service with lazy model loading."""

    def __init__(
        self,
        *,
        model_name: str = DEFAULT_WHISPER_MODEL,
        device: str = "cpu",
        compute_type: str = "int8",
        transcribe_fn: Callable[[Path, str], tuple[str, int]] | None = None,
    ) -> None:
        self.model_name = model_name
        self.device = device
        self.compute_type = compute_type
        self._custom_transcribe_fn = transcribe_fn
        self._model: Any | None = None
        self._model_lock = threading.Lock()
        self._infer_lock = threading.Lock()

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

        suffix = _suffix_for_mime(mime_type)
        tmp_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(delete=False, suffix=suffix, prefix="agy-voice-") as fh:
                fh.write(audio_bytes)
                tmp_path = Path(fh.name)
            text, detected_ms = await asyncio.to_thread(self._transcribe_file_sync, tmp_path, language)
            final_ms = int(duration_ms or 0) or detected_ms
            return VoiceSttResult(text=text.strip(), duration_ms=final_ms).to_dict()
        finally:
            if tmp_path is not None:
                try:
                    tmp_path.unlink(missing_ok=True)
                except OSError:
                    pass
