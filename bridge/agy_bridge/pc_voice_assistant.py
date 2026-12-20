"""Zero-cost Windows global voice controller powered by Antigravity STT, Antigravity model, and DeskDive."""

from __future__ import annotations

import asyncio
import base64
from collections import deque
import ctypes
from ctypes import wintypes
import io
import json
import logging
import math
from pathlib import Path
import queue
import re
import struct
import sys
import threading
import time
from typing import Any, Callable
import wave

from .antigravity_api import AntigravityError

LOGGER = logging.getLogger("agy_bridge.pc_voice")

DEFAULT_SAMPLE_RATE = 16000
DEFAULT_CHANNELS = 1
DEFAULT_BITS_PER_SAMPLE = 16
DEFAULT_CHUNK_MS = 100
DEFAULT_VOICE_PROMPT_PREFIX = (
    "[电脑全局语音直控桌面 · 请直接使用 DeskDive (deskdive_mcp) 观察/画框标注或操作当前电脑桌面]"
)
DEFAULT_SESSION_TITLE = "DeskDive 桌面语音助手"

_PUNCT_NOISE_RE = re.compile(r"[\s\.,!?;:'\"`~\-—_·。，！？；：、“”‘’（）()\[\]{}【】/\\]+")
_FILLER_NOISES = frozenset({"嗯", "啊", "呃", "哦", "唉", "额", "um", "uh", "er", "ah"})
_EMERGENCY_STOP_PHRASES = frozenset(
    {"急停", "停止", "停下来", "停下", "全部停止", "暂停操作", "stop", "emergency stop"}
)

# Win32 constants
_WAVE_MAPPER = 0xFFFFFFFF
_WAVE_FORMAT_PCM = 1
_CALLBACK_EVENT = 0x00050000
_WHDR_DONE = 0x00000001
_WAIT_OBJECT_0 = 0
_WAIT_TIMEOUT = 0x00000102

_GWL_EXSTYLE = -20
_WS_EX_TOOLWINDOW = 0x00000080
_WS_EX_NOACTIVATE = 0x08000000

_WM_HOTKEY = 0x0312
_WM_QUIT = 0x0012
_MOD_CONTROL = 0x0002
_MOD_SHIFT = 0x0004
_MOD_NOREPEAT = 0x4000
_VK_F8 = 0x77
_HOTKEY_ID_LISTEN = 1
_HOTKEY_ID_ALWAYS_ON = 2


def compute_pcm16_rms(pcm_bytes: bytes) -> float:
    """Compute normalized RMS amplitude (0.0..1.0) from little-endian signed 16-bit PCM bytes."""
    usable = len(pcm_bytes) - (len(pcm_bytes) % 2)
    if usable <= 0:
        return 0.0
    sample_count = usable // 2
    samples = struct.unpack(f"<{sample_count}h", pcm_bytes[:usable])
    sum_sq = 0.0
    for s in samples:
        sum_sq += float(s) * float(s)
    rms = math.sqrt(sum_sq / float(sample_count)) / 32768.0
    return max(0.0, min(1.0, rms))


def wrap_pcm16_wav(pcm_bytes: bytes, *, sample_rate: int = DEFAULT_SAMPLE_RATE) -> bytes:
    """Wrap raw mono 16-bit PCM bytes into a standard RIFF WAV byte buffer."""
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(DEFAULT_CHANNELS)
        wf.setsampwidth(DEFAULT_BITS_PER_SAMPLE // 8)
        wf.setframerate(int(sample_rate))
        wf.writeframes(pcm_bytes)
    return buf.getvalue()


def _strip_punctuation(text: str) -> str:
    return _PUNCT_NOISE_RE.sub("", str(text or "").strip())


def is_meaningful_utterance(text: str) -> bool:
    """Filter out empty strings, pure punctuation, and single-syllable filler noises."""
    cleaned = _strip_punctuation(text)
    if not cleaned:
        return False
    low = cleaned.lower()
    if low in _FILLER_NOISES:
        return False
    if len(cleaned) == 1 and not cleaned.isdigit():
        return False
    return True


def is_emergency_stop_command(text: str) -> bool:
    """Return True if the entire short utterance is an explicit emergency-stop command."""
    cleaned = _strip_punctuation(text).lower()
    return cleaned in _EMERGENCY_STOP_PHRASES


class VoiceTurnDetector:
    """Chunk-based VAD / silence endpoint detector for both manual hotkey and always-on modes."""

    def __init__(
        self,
        *,
        auto_trigger: bool = False,
        chunk_ms: int = DEFAULT_CHUNK_MS,
        pre_roll_ms: int = 400,
        onset_ms: int = 200,
        silence_stop_ms: int = 1500,
        no_speech_timeout_ms: int = 7000,
        max_duration_ms: int = 45_000,
        speech_rms_threshold: float = 0.032,
    ) -> None:
        self.auto_trigger = bool(auto_trigger)
        self.chunk_ms = max(20, int(chunk_ms))
        self.pre_roll_chunks = max(1, math.ceil(pre_roll_ms / self.chunk_ms))
        self.onset_chunks = max(1, math.ceil(onset_ms / self.chunk_ms))
        self.silence_stop_chunks = max(1, math.ceil(silence_stop_ms / self.chunk_ms))
        self.no_speech_timeout_chunks = max(1, math.ceil(no_speech_timeout_ms / self.chunk_ms))
        self.max_chunks = max(1, math.ceil(max_duration_ms / self.chunk_ms))
        self.speech_rms_threshold = float(speech_rms_threshold)

        self._pre_roll: deque[bytes] = deque(maxlen=self.pre_roll_chunks)
        self._utterance_chunks: list[bytes] = []
        self._capturing = not self.auto_trigger
        self._speech_detected = False
        self._consecutive_loud = 0
        self._consecutive_silent = 0
        self._idle_chunks = 0

    @property
    def capturing(self) -> bool:
        return self._capturing

    def reset(self, *, auto_trigger: bool | None = None) -> None:
        if auto_trigger is not None:
            self.auto_trigger = bool(auto_trigger)
        self._pre_roll.clear()
        self._utterance_chunks.clear()
        self._capturing = not self.auto_trigger
        self._speech_detected = False
        self._consecutive_loud = 0
        self._consecutive_silent = 0
        self._idle_chunks = 0

    def flush(self) -> bytes | None:
        """Return currently captured speech PCM if any speech was detected, then reset."""
        if not self._speech_detected or not self._utterance_chunks:
            self.reset()
            return None
        pcm = b"".join(self._utterance_chunks)
        self.reset()
        return pcm

    def feed(self, pcm_chunk: bytes) -> tuple[str, bytes] | None:
        """Feed one PCM chunk; returns ('utterance', pcm), ('timeout', b''), or None."""
        rms = compute_pcm16_rms(pcm_chunk)
        is_loud = rms >= self.speech_rms_threshold

        if not self._capturing:
            self._pre_roll.append(pcm_chunk)
            if is_loud:
                self._consecutive_loud += 1
                if self._consecutive_loud >= self.onset_chunks:
                    self._capturing = True
                    self._speech_detected = True
                    self._utterance_chunks = list(self._pre_roll)
                    self._pre_roll.clear()
                    self._consecutive_silent = 0
                    self._idle_chunks = 0
            else:
                self._consecutive_loud = 0
            return None

        self._utterance_chunks.append(pcm_chunk)
        if is_loud:
            self._speech_detected = True
            self._consecutive_silent = 0
        else:
            if self._speech_detected:
                self._consecutive_silent += 1
            else:
                self._idle_chunks += 1

        if self._speech_detected and (
            self._consecutive_silent >= self.silence_stop_chunks
            or len(self._utterance_chunks) >= self.max_chunks
        ):
            pcm = b"".join(self._utterance_chunks)
            self.reset()
            return ("utterance", pcm)

        if not self._speech_detected and not self.auto_trigger:
            if self._idle_chunks >= self.no_speech_timeout_chunks:
                self.reset()
                return ("timeout", b"")

        return None


class PcVoiceDispatcher:
    """Dispatches PC voice utterances into a reusable Antigravity desktop-control conversation."""

    def __init__(
        self,
        *,
        conv_client: Any,
        agent_api: Any,
        project_registry: Any,
        deskdive_service: Any | None = None,
        session_file: Path | None = None,
        prompt_prefix: str = DEFAULT_VOICE_PROMPT_PREFIX,
    ) -> None:
        self.conv_client = conv_client
        self.agent_api = agent_api
        self.project_registry = project_registry
        self.deskdive_service = deskdive_service
        self.session_file = session_file
        self.prompt_prefix = prompt_prefix
        self._conversation_id: str = self._load_session_id()
        self._lock = asyncio.Lock()

    def _load_session_id(self) -> str:
        if self.session_file is None or not self.session_file.exists():
            return ""
        try:
            data = json.loads(self.session_file.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return str(data.get("conversationId") or "").strip()
        except (OSError, ValueError):
            pass
        return ""

    def _save_session_id(self, cid: str) -> None:
        self._conversation_id = str(cid or "").strip()
        if self.session_file is None:
            return
        try:
            self.session_file.parent.mkdir(parents=True, exist_ok=True)
            self.session_file.write_text(
                json.dumps(
                    {"conversationId": self._conversation_id, "updatedAt": int(time.time())},
                    ensure_ascii=False,
                    indent=2,
                ),
                encoding="utf-8",
            )
        except OSError as exc:
            LOGGER.warning("Failed to persist PC voice session id: %s", exc)

    def _default_project_id(self) -> str:
        if self.project_registry is None:
            return ""
        try:
            projects = self.project_registry.list_projects()
            if isinstance(projects, list) and projects:
                return str(projects[0].get("id") or "")
        except Exception:
            pass
        return ""

    async def dispatch(self, text: str) -> dict[str, Any]:
        clean = str(text or "").strip()
        if not clean:
            return {"ok": False, "reason": "empty", "stopped": False}

        if is_emergency_stop_command(clean):
            stopped = False
            if self.deskdive_service is not None:
                try:
                    await self.deskdive_service.stop(clear_annotations=True)
                    stopped = True
                except Exception as exc:
                    LOGGER.warning("DeskDive emergency stop failed: %s", exc)
            return {"ok": True, "stopped": stopped, "method": "emergency_stop", "conversationId": self._conversation_id}

        full_prompt = f"{self.prompt_prefix}\n{clean}"
        async with self._lock:
            if self._conversation_id:
                try:
                    await self.agent_api.send_message(self._conversation_id, full_prompt)
                    return {
                        "ok": True,
                        "conversationId": self._conversation_id,
                        "method": "send",
                        "stopped": False,
                    }
                except AntigravityError as exc:
                    LOGGER.info(
                        "PC voice session %s send failed (%s); creating a fresh conversation",
                        self._conversation_id,
                        exc.code,
                    )
                    self._save_session_id("")

            project_id = self._default_project_id()
            created = await self.conv_client.create_conversation(
                project_id=project_id,
                title=DEFAULT_SESSION_TITLE,
                prompt=[{"text": full_prompt}],
            )
            new_cid = str((created or {}).get("id") or (created or {}).get("conversationId") or "").strip()
            if new_cid:
                self._save_session_id(new_cid)
            return {
                "ok": bool(new_cid),
                "conversationId": new_cid,
                "method": "create",
                "stopped": False,
            }


# ---------------------------------------------------------------------------
# Pure stdlib Win32 winmm 16kHz mono PCM microphone stream (64-bit safe)
# ---------------------------------------------------------------------------


class _WAVEFORMATEX(ctypes.Structure):
    _fields_ = [
        ("wFormatTag", wintypes.WORD),
        ("nChannels", wintypes.WORD),
        ("nSamplesPerSec", wintypes.DWORD),
        ("nAvgBytesPerSec", wintypes.DWORD),
        ("nBlockAlign", wintypes.WORD),
        ("wBitsPerSample", wintypes.WORD),
        ("cbSize", wintypes.WORD),
    ]


class _WAVEHDR(ctypes.Structure):
    _fields_ = [
        ("lpData", ctypes.c_void_p),
        ("dwBufferLength", wintypes.DWORD),
        ("dwBytesRecorded", wintypes.DWORD),
        ("dwUser", ctypes.c_size_t),
        ("dwFlags", wintypes.DWORD),
        ("dwLoops", wintypes.DWORD),
        ("lpNext", ctypes.c_size_t),
        ("reserved", ctypes.c_size_t),
    ]


class WinmmPcmStream:
    """Zero-dependency Windows microphone recorder using winmm waveIn + CALLBACK_EVENT."""

    def __init__(
        self,
        *,
        sample_rate: int = DEFAULT_SAMPLE_RATE,
        chunk_ms: int = DEFAULT_CHUNK_MS,
        num_buffers: int = 4,
    ) -> None:
        self.sample_rate = int(sample_rate)
        self.chunk_ms = int(chunk_ms)
        self.num_buffers = max(2, int(num_buffers))
        self.chunk_bytes = int(self.sample_rate * (self.chunk_ms / 1000.0) * 2)
        self._winmm = ctypes.windll.winmm if sys.platform == "win32" else None
        self._kernel32 = ctypes.windll.kernel32 if sys.platform == "win32" else None
        self._hwi: ctypes.c_void_p | None = None
        self._event: int | None = None
        self._buffers: list[ctypes.Array[ctypes.c_char]] = []
        self._headers: list[_WAVEHDR] = []
        self._next_idx = 0
        self._active = False
        self._lock = threading.Lock()

    def start(self) -> None:
        with self._lock:
            if self._active:
                return
            if self._winmm is None or self._kernel32 is None:
                raise RuntimeError("WinmmPcmStream is only supported on Windows")

            self._kernel32.CreateEventW.restype = wintypes.HANDLE
            self._kernel32.CreateEventW.argtypes = [ctypes.c_void_p, wintypes.BOOL, wintypes.BOOL, wintypes.LPCWSTR]
            event_h = self._kernel32.CreateEventW(None, False, False, None)
            if not event_h:
                raise RuntimeError("CreateEventW failed for microphone stream")

            wfx = _WAVEFORMATEX(
                wFormatTag=_WAVE_FORMAT_PCM,
                nChannels=DEFAULT_CHANNELS,
                nSamplesPerSec=self.sample_rate,
                nAvgBytesPerSec=self.sample_rate * 2,
                nBlockAlign=2,
                wBitsPerSample=DEFAULT_BITS_PER_SAMPLE,
                cbSize=0,
            )
            hwi = ctypes.c_void_p()
            rc = self._winmm.waveInOpen(
                ctypes.byref(hwi),
                _WAVE_MAPPER,
                ctypes.byref(wfx),
                ctypes.c_size_t(event_h),
                0,
                _CALLBACK_EVENT,
            )
            if rc != 0:
                self._kernel32.CloseHandle(event_h)
                raise RuntimeError(f"waveInOpen failed with MMRESULT={rc}")

            self._hwi = hwi
            self._event = int(event_h)
            self._buffers = []
            self._headers = []
            self._next_idx = 0

            try:
                for _ in range(self.num_buffers):
                    buf = ctypes.create_string_buffer(self.chunk_bytes)
                    hdr = _WAVEHDR()
                    hdr.lpData = ctypes.cast(buf, ctypes.c_void_p)
                    hdr.dwBufferLength = self.chunk_bytes
                    hdr.dwBytesRecorded = 0
                    hdr.dwFlags = 0
                    rc_prep = self._winmm.waveInPrepareHeader(hwi, ctypes.byref(hdr), ctypes.sizeof(hdr))
                    if rc_prep != 0:
                        raise RuntimeError(f"waveInPrepareHeader failed: {rc_prep}")
                    rc_add = self._winmm.waveInAddBuffer(hwi, ctypes.byref(hdr), ctypes.sizeof(hdr))
                    if rc_add != 0:
                        self._winmm.waveInUnprepareHeader(hwi, ctypes.byref(hdr), ctypes.sizeof(hdr))
                        raise RuntimeError(f"waveInAddBuffer failed: {rc_add}")
                    self._buffers.append(buf)
                    self._headers.append(hdr)

                rc_start = self._winmm.waveInStart(hwi)
                if rc_start != 0:
                    raise RuntimeError(f"waveInStart failed: {rc_start}")
                self._active = True
            except Exception:
                self._cleanup_locked()
                raise

    def read_chunk(self, timeout_sec: float = 0.25) -> bytes | None:
        if not self._active:
            return None
        with self._lock:
            hwi = self._hwi
            event_h = self._event
            if not self._active or hwi is None or event_h is None or not self._headers:
                return None
            hdr = self._headers[self._next_idx]
            idx = self._next_idx

        if not (hdr.dwFlags & _WHDR_DONE):
            wait_ms = max(1, int(round(timeout_sec * 1000)))
            wres = self._kernel32.WaitForSingleObject(wintypes.HANDLE(event_h), wait_ms)
            if wres != _WAIT_OBJECT_0:
                return None

        with self._lock:
            if not self._active or self._hwi is None or idx >= len(self._headers):
                return None
            hdr = self._headers[idx]
            if not (hdr.dwFlags & _WHDR_DONE):
                return None
            nbytes = int(hdr.dwBytesRecorded)
            pcm = self._buffers[idx].raw[:nbytes] if nbytes > 0 else b""
            hdr.dwBytesRecorded = 0
            self._winmm.waveInAddBuffer(self._hwi, ctypes.byref(hdr), ctypes.sizeof(hdr))
            self._next_idx = (idx + 1) % len(self._headers)
            return pcm

    def _cleanup_locked(self) -> None:
        hwi = self._hwi
        event_h = self._event
        self._active = False
        self._hwi = None
        self._event = None
        if hwi is not None and self._winmm is not None:
            try:
                self._winmm.waveInStop(hwi)
            except Exception:
                pass
            try:
                self._winmm.waveInReset(hwi)
            except Exception:
                pass
            for hdr in self._headers:
                try:
                    self._winmm.waveInUnprepareHeader(hwi, ctypes.byref(hdr), ctypes.sizeof(hdr))
                except Exception:
                    pass
            try:
                self._winmm.waveInClose(hwi)
            except Exception:
                pass
        self._headers.clear()
        self._buffers.clear()
        if event_h is not None and self._kernel32 is not None:
            try:
                self._kernel32.CloseHandle(wintypes.HANDLE(event_h))
            except Exception:
                pass

    def stop(self) -> None:
        with self._lock:
            self._cleanup_locked()


# ---------------------------------------------------------------------------
# Non-activating floating top-center capsule HUD (stdlib tkinter)
# ---------------------------------------------------------------------------


class FloatingVoiceHud:
    """Compact dark pill overlay anchored top-center that never steals window focus."""

    def __init__(
        self,
        *,
        on_toggle_listen: Callable[[], None],
        on_toggle_always_on: Callable[[], None],
    ) -> None:
        self._on_toggle_listen = on_toggle_listen
        self._on_toggle_always_on = on_toggle_always_on
        self._queue: queue.Queue[dict[str, Any]] = queue.Queue()
        self._thread: threading.Thread | None = None
        self._stopped = threading.Event()

    def start(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        self._stopped.clear()
        self._thread = threading.Thread(target=self._run_tk, name="agy-pc-voice-hud", daemon=True)
        self._thread.start()

    def update(self, state: str, text: str = "", rms: float = 0.0, always_on: bool = False) -> None:
        self._queue.put(
            {
                "cmd": "update",
                "state": state,
                "text": text,
                "rms": float(rms),
                "always_on": bool(always_on),
            }
        )

    def show(self) -> None:
        self._queue.put({"cmd": "show"})

    def stop(self) -> None:
        self._stopped.set()
        self._queue.put({"cmd": "quit"})
        if self._thread is not None:
            self._thread.join(timeout=1.5)
            self._thread = None

    def _apply_no_activate(self, hwnd: int) -> None:
        if sys.platform != "win32" or not hwnd:
            return
        try:
            user32 = ctypes.windll.user32
            get_long = getattr(user32, "GetWindowLongPtrW", user32.GetWindowLongW)
            set_long = getattr(user32, "SetWindowLongPtrW", user32.SetWindowLongW)
            style = get_long(wintypes.HWND(hwnd), _GWL_EXSTYLE)
            new_style = style | _WS_EX_TOOLWINDOW | _WS_EX_NOACTIVATE
            set_long(wintypes.HWND(hwnd), _GWL_EXSTYLE, new_style)
        except Exception as exc:
            LOGGER.debug("Unable to apply WS_EX_NOACTIVATE to voice HUD: %s", exc)

    def _run_tk(self) -> None:
        try:
            import tkinter as tk
        except Exception as exc:
            LOGGER.warning("Tkinter unavailable; floating voice HUD disabled: %s", exc)
            return

        try:
            root = tk.Tk()
        except Exception as exc:
            LOGGER.warning("Cannot initialize Tk root (non-interactive desktop?): %s", exc)
            return

        root.title("AGY Voice HUD")
        root.overrideredirect(True)
        root.attributes("-topmost", True)
        try:
            root.attributes("-alpha", 0.93)
        except Exception:
            pass

        bg = "#141821"
        border = "#2A3342"
        fg = "#F1F5F9"
        muted = "#94A3B8"
        danger = "#EF4444"
        live = "#22C55E"
        accent = "#38BDF8"

        root.configure(bg=border)
        pill = tk.Frame(root, bg=bg, padx=10, pady=5)
        pill.pack(padx=1, pady=1)

        dot_var = tk.StringVar(value="●")
        status_var = tk.StringVar(value="语音待命 (F8)")
        always_var = tk.StringVar(value="常驻: 关")

        dot_lbl = tk.Label(pill, textvariable=dot_var, bg=bg, fg=accent, font=("Microsoft YaHei UI", 10, "bold"), cursor="hand2")
        dot_lbl.pack(side="left", padx=(0, 5))

        status_lbl = tk.Label(pill, textvariable=status_var, bg=bg, fg=fg, font=("Microsoft YaHei UI", 9), cursor="hand2")
        status_lbl.pack(side="left", padx=(0, 8))

        rms_canvas = tk.Canvas(pill, width=28, height=12, bg=bg, highlightthickness=0)
        rms_canvas.pack(side="left", padx=(0, 8))
        bar_ids = [
            rms_canvas.create_rectangle(2, 5, 7, 7, fill=muted, outline=""),
            rms_canvas.create_rectangle(11, 5, 16, 7, fill=muted, outline=""),
            rms_canvas.create_rectangle(20, 5, 25, 7, fill=muted, outline=""),
        ]

        always_btn = tk.Label(
            pill,
            textvariable=always_var,
            bg="#1F2937",
            fg=muted,
            font=("Microsoft YaHei UI", 8),
            padx=7,
            pady=2,
            cursor="hand2",
        )
        always_btn.pack(side="left", padx=(0, 6))

        close_btn = tk.Label(pill, text="×", bg=bg, fg=muted, font=("Microsoft YaHei UI", 10), padx=3, cursor="hand2")
        close_btn.pack(side="left")

        for w in (dot_lbl, status_lbl, rms_canvas):
            w.bind("<Button-1>", lambda _e: self._on_toggle_listen())
        always_btn.bind("<Button-1>", lambda _e: self._on_toggle_always_on())
        close_btn.bind("<Button-1>", lambda _e: root.withdraw())

        def _reposition() -> None:
            root.update_idletasks()
            w = root.winfo_reqwidth()
            sw = root.winfo_screenwidth()
            x = max(12, (sw - w) // 2)
            root.geometry(f"+{x}+14")

        _reposition()
        root.update_idletasks()
        try:
            self._apply_no_activate(root.winfo_id())
        except Exception:
            pass

        def _draw_bars(level: float, color: str) -> None:
            amp = max(0.0, min(1.0, level * 5.0))
            heights = [max(2, int(2 + amp * 8)), max(2, int(3 + amp * 9)), max(2, int(2 + amp * 7))]
            xs = [(2, 7), (11, 16), (20, 25)]
            for bid, h, (x0, x1) in zip(bar_ids, heights, xs):
                y0 = max(0, (12 - h) // 2)
                y1 = min(12, y0 + h)
                rms_canvas.coords(bid, x0, y0, x1, y1)
                rms_canvas.itemconfig(bid, fill=color)

        def _poll() -> None:
            if self._stopped.is_set():
                try:
                    root.destroy()
                except Exception:
                    pass
                return
            changed_size = False
            while True:
                try:
                    msg = self._queue.get_nowait()
                except queue.Empty:
                    break
                cmd = msg.get("cmd")
                if cmd == "quit":
                    try:
                        root.destroy()
                    except Exception:
                        pass
                    return
                if cmd == "show":
                    root.deiconify()
                    changed_size = True
                    continue
                if cmd == "update":
                    state = str(msg.get("state") or "idle")
                    text = str(msg.get("text") or "").strip()
                    rms = float(msg.get("rms") or 0.0)
                    always_on = bool(msg.get("always_on"))

                    if always_on:
                        always_var.set("常驻: 开")
                        always_btn.configure(bg="#14532D", fg="#DCFCE7")
                    else:
                        always_var.set("常驻: 关")
                        always_btn.configure(bg="#1F2937", fg=muted)

                    if state == "listening":
                        dot_lbl.configure(fg=danger)
                        status_var.set(text or "正在听…")
                        _draw_bars(rms, danger)
                    elif state == "transcribing":
                        dot_lbl.configure(fg=accent)
                        status_var.set(text or "识别中…")
                        _draw_bars(0.15, accent)
                    elif state == "dispatched":
                        short = (text[:16] + "…") if len(text) > 16 else text
                        dot_lbl.configure(fg=live)
                        status_var.set(f"已直传: {short}" if short else "已直传执行")
                        _draw_bars(0.0, live)
                    elif state == "error":
                        short = (text[:18] + "…") if len(text) > 18 else text
                        dot_lbl.configure(fg=danger)
                        status_var.set(short or "语音不可用")
                        _draw_bars(0.0, muted)
                    elif state == "always_on_idle":
                        dot_lbl.configure(fg=live)
                        status_var.set("常驻聆听中…")
                        _draw_bars(rms, live)
                    else:
                        dot_lbl.configure(fg=accent)
                        status_var.set(text or "语音待命 (F8)")
                        _draw_bars(0.0, muted)
                    changed_size = True
            if changed_size:
                _reposition()
            root.after(40, _poll)

        root.after(40, _poll)
        try:
            root.mainloop()
        except Exception as exc:
            LOGGER.warning("Voice HUD loop exited unexpectedly: %s", exc)


# ---------------------------------------------------------------------------
# Global Win32 hotkeys (F8 = toggle listen, Ctrl+Shift+F8 = toggle always-on)
# ---------------------------------------------------------------------------


class Win32GlobalHotkeyThread:
    """Listens for system-wide F8 and Ctrl+Shift+F8 hotkeys via RegisterHotKey."""

    def __init__(
        self,
        *,
        on_listen_hotkey: Callable[[], None],
        on_always_on_hotkey: Callable[[], None],
    ) -> None:
        self._on_listen = on_listen_hotkey
        self._on_always_on = on_always_on_hotkey
        self._thread: threading.Thread | None = None
        self._thread_id: int | None = None
        self._ready = threading.Event()

    def start(self) -> None:
        if sys.platform != "win32":
            return
        if self._thread is not None and self._thread.is_alive():
            return
        self._ready.clear()
        self._thread = threading.Thread(target=self._run, name="agy-pc-voice-hotkeys", daemon=True)
        self._thread.start()
        self._ready.wait(timeout=1.0)

    def stop(self) -> None:
        if sys.platform == "win32" and self._thread_id is not None:
            try:
                ctypes.windll.user32.PostThreadMessageW(wintypes.DWORD(self._thread_id), _WM_QUIT, 0, 0)
            except Exception:
                pass
        if self._thread is not None:
            self._thread.join(timeout=1.5)
            self._thread = None
            self._thread_id = None

    def _run(self) -> None:
        user32 = ctypes.windll.user32
        kernel32 = ctypes.windll.kernel32
        self._thread_id = int(kernel32.GetCurrentThreadId())

        reg1 = bool(user32.RegisterHotKey(None, _HOTKEY_ID_LISTEN, _MOD_NOREPEAT, _VK_F8))
        if not reg1:
            LOGGER.warning("Could not register global hotkey F8 (already in use); use floating HUD click instead")
        reg2 = bool(
            user32.RegisterHotKey(
                None,
                _HOTKEY_ID_ALWAYS_ON,
                _MOD_CONTROL | _MOD_SHIFT | _MOD_NOREPEAT,
                _VK_F8,
            )
        )
        if not reg2:
            LOGGER.warning("Could not register global hotkey Ctrl+Shift+F8; use floating HUD toggle instead")
        self._ready.set()

        msg = wintypes.MSG()
        try:
            while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
                if msg.message == _WM_HOTKEY:
                    if msg.wParam == _HOTKEY_ID_LISTEN:
                        self._on_listen()
                    elif msg.wParam == _HOTKEY_ID_ALWAYS_ON:
                        self._on_always_on()
        finally:
            if reg1:
                user32.UnregisterHotKey(None, _HOTKEY_ID_LISTEN)
            if reg2:
                user32.UnregisterHotKey(None, _HOTKEY_ID_ALWAYS_ON)


# ---------------------------------------------------------------------------
# End-to-end controller
# ---------------------------------------------------------------------------


class PcVoiceAssistant:
    """Coordinates microphone capture, VAD, Antigravity STT, Antigravity model dispatch, HUD, and hotkeys."""

    def __init__(
        self,
        *,
        stt_service: Any,
        dispatcher: PcVoiceDispatcher,
        hud: Any | None = None,
        recorder_factory: Callable[[], Any] | None = None,
        enable_hotkeys: bool = True,
        enable_hud: bool = True,
        chunk_ms: int = DEFAULT_CHUNK_MS,
        onset_ms: int = 200,
        silence_stop_ms: int = 1500,
        no_speech_timeout_ms: int = 7000,
        speech_rms_threshold: float = 0.032,
    ) -> None:
        self.stt_service = stt_service
        self.dispatcher = dispatcher
        self._recorder_factory = recorder_factory or (lambda: WinmmPcmStream(chunk_ms=chunk_ms))
        self.chunk_ms = chunk_ms
        self.onset_ms = onset_ms
        self.silence_stop_ms = silence_stop_ms
        self.no_speech_timeout_ms = no_speech_timeout_ms
        self.speech_rms_threshold = speech_rms_threshold

        if hud is not None:
            self.hud: Any | None = hud
        elif enable_hud and sys.platform == "win32":
            self.hud = FloatingVoiceHud(
                on_toggle_listen=self.toggle_listen,
                on_toggle_always_on=self.toggle_always_on,
            )
        else:
            self.hud = None

        self._hotkeys = (
            Win32GlobalHotkeyThread(
                on_listen_hotkey=self.toggle_listen,
                on_always_on_hotkey=self.toggle_always_on,
            )
            if enable_hotkeys and sys.platform == "win32"
            else None
        )

        self._loop: asyncio.AbstractEventLoop | None = None
        self._stop_event = threading.Event()
        self._wake_event = threading.Event()
        self._capture_thread: threading.Thread | None = None
        self._state_lock = threading.Lock()
        self._manual_listening = False
        self._always_on = False
        self._cancel_requested = False
        self._flush_requested = False
        self._last_hud_reset_ts = 0.0

    @property
    def always_on(self) -> bool:
        with self._state_lock:
            return self._always_on

    @property
    def manual_listening(self) -> bool:
        with self._state_lock:
            return self._manual_listening

    def _emit_hud(self, state: str, text: str = "", rms: float = 0.0) -> None:
        if self.hud is None:
            return
        try:
            self.hud.update(state, text=text, rms=rms, always_on=self.always_on)
        except Exception:
            pass

    def start(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop
        self._stop_event.clear()
        if self.hud is not None:
            self.hud.start()
        self._capture_thread = threading.Thread(target=self._capture_loop, name="agy-pc-voice-cap", daemon=True)
        self._capture_thread.start()
        if self._hotkeys is not None:
            self._hotkeys.start()
        self._emit_hud("idle", "语音待命 (F8)")

    def stop(self) -> None:
        self._stop_event.set()
        self._wake_event.set()
        if self._hotkeys is not None:
            self._hotkeys.stop()
        if self._capture_thread is not None:
            self._capture_thread.join(timeout=2.0)
            self._capture_thread = None
        if self.hud is not None:
            self.hud.stop()

    def toggle_listen(self) -> None:
        if self.hud is not None and hasattr(self.hud, "show"):
            try:
                self.hud.show()
            except Exception:
                pass
        with self._state_lock:
            if self._manual_listening:
                self._flush_requested = True
            else:
                self._manual_listening = True
                self._cancel_requested = False
                self._flush_requested = False
        self._wake_event.set()

    def toggle_always_on(self) -> None:
        if self.hud is not None and hasattr(self.hud, "show"):
            try:
                self.hud.show()
            except Exception:
                pass
        with self._state_lock:
            self._always_on = not self._always_on
            if self._always_on:
                self._manual_listening = False
                self._cancel_requested = False
                self._flush_requested = False
            ao = self._always_on
        self._emit_hud("always_on_idle" if ao else "idle")
        self._wake_event.set()

    def cancel(self) -> None:
        with self._state_lock:
            self._manual_listening = False
            self._cancel_requested = True
            self._flush_requested = False
        self._wake_event.set()
        self._emit_hud("always_on_idle" if self.always_on else "idle", "已取消")

    def _submit_utterance(self, pcm_bytes: bytes) -> None:
        if not pcm_bytes or self._loop is None or self._loop.is_closed():
            return
        wav_bytes = wrap_pcm16_wav(pcm_bytes, sample_rate=DEFAULT_SAMPLE_RATE)
        b64 = base64.b64encode(wav_bytes).decode("ascii")
        asyncio.run_coroutine_threadsafe(self._process_utterance(b64), self._loop)

    async def _process_utterance(self, audio_b64: str) -> None:
        self._emit_hud("transcribing", "识别中…")
        try:
            res = await self.stt_service.transcribe_base64(
                audio_b64,
                mime_type="audio/wav",
                language="zh",
            )
            text = str((res or {}).get("text") or "").strip()
            if not is_meaningful_utterance(text):
                self._emit_hud("always_on_idle" if self.always_on else "idle")
                return
            disp_res = await self.dispatcher.dispatch(text)
            if disp_res.get("stopped"):
                self._emit_hud("dispatched", "已急停桌面")
            else:
                self._emit_hud("dispatched", text)
            self._last_hud_reset_ts = time.monotonic() + 3.0
        except Exception as exc:
            LOGGER.warning("PC voice utterance processing failed: %s", exc)
            self._emit_hud("error", str(exc)[:24])
            self._last_hud_reset_ts = time.monotonic() + 3.0

    def _capture_loop(self) -> None:
        recorder: Any | None = None
        detector: VoiceTurnDetector | None = None
        current_mode: str = "idle"  # idle | manual | always_on

        try:
            while not self._stop_event.is_set():
                with self._state_lock:
                    want_manual = self._manual_listening
                    want_always = self._always_on
                    cancel_req = self._cancel_requested
                    flush_req = self._flush_requested
                    self._cancel_requested = False
                    self._flush_requested = False

                if cancel_req:
                    if detector is not None:
                        detector.reset()
                    if not want_always and recorder is not None:
                        try:
                            recorder.stop()
                        except Exception:
                            pass
                        recorder = None
                        current_mode = "idle"
                    self._emit_hud("always_on_idle" if want_always else "idle", "已取消")
                    continue

                if flush_req and detector is not None and current_mode == "manual":
                    pcm = detector.flush()
                    with self._state_lock:
                        self._manual_listening = False
                    if recorder is not None and not want_always:
                        try:
                            recorder.stop()
                        except Exception:
                            pass
                        recorder = None
                    current_mode = "always_on" if want_always else "idle"
                    if pcm:
                        self._submit_utterance(pcm)
                    else:
                        self._emit_hud("always_on_idle" if want_always else "idle")
                    continue

                target_mode = "manual" if want_manual else ("always_on" if want_always else "idle")

                if target_mode == "idle":
                    if recorder is not None:
                        try:
                            recorder.stop()
                        except Exception:
                            pass
                        recorder = None
                    detector = None
                    current_mode = "idle"
                    if self._last_hud_reset_ts and time.monotonic() >= self._last_hud_reset_ts:
                        self._last_hud_reset_ts = 0.0
                        self._emit_hud("idle", "语音待命 (F8)")
                    self._wake_event.wait(timeout=0.15)
                    self._wake_event.clear()
                    continue

                if target_mode != current_mode or recorder is None:
                    if recorder is None:
                        try:
                            recorder = self._recorder_factory()
                            recorder.start()
                        except Exception as exc:
                            LOGGER.warning("Failed to start microphone recorder: %s", exc)
                            with self._state_lock:
                                self._manual_listening = False
                                self._always_on = False
                            recorder = None
                            current_mode = "idle"
                            self._emit_hud("error", "麦克风不可用")
                            continue
                    detector = VoiceTurnDetector(
                        auto_trigger=(target_mode == "always_on"),
                        chunk_ms=self.chunk_ms,
                        onset_ms=self.onset_ms,
                        silence_stop_ms=self.silence_stop_ms,
                        no_speech_timeout_ms=self.no_speech_timeout_ms,
                        speech_rms_threshold=self.speech_rms_threshold,
                    )
                    current_mode = target_mode
                    if target_mode == "manual":
                        self._emit_hud("listening", "正在听… (再按F8结束)")
                    else:
                        self._emit_hud("always_on_idle", "常驻聆听中…")

                chunk = recorder.read_chunk(timeout_sec=0.18)
                if chunk is None:
                    continue
                if not chunk:
                    continue

                rms = compute_pcm16_rms(chunk)
                assert detector is not None
                event = detector.feed(chunk)
                if detector.capturing:
                    self._emit_hud("listening", "正在听…", rms=rms)
                elif current_mode == "always_on":
                    if self._last_hud_reset_ts and time.monotonic() >= self._last_hud_reset_ts:
                        self._last_hud_reset_ts = 0.0
                        self._emit_hud("always_on_idle", "常驻聆听中…", rms=rms)
                    else:
                        self._emit_hud("always_on_idle", rms=rms)

                if event is not None:
                    kind, pcm = event
                    if current_mode == "manual":
                        with self._state_lock:
                            self._manual_listening = False
                        if not self.always_on:
                            try:
                                recorder.stop()
                            except Exception:
                                pass
                            recorder = None
                            current_mode = "idle"
                    if kind == "utterance" and pcm:
                        self._submit_utterance(pcm)
                    elif kind == "timeout":
                        self._emit_hud("idle", "未检测到说话")
                        self._last_hud_reset_ts = time.monotonic() + 2.0
        finally:
            if recorder is not None:
                try:
                    recorder.stop()
                except Exception:
                    pass
