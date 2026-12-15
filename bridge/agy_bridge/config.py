"""Configuration loading and single-instance PID lock for AGY Nexus Bridge."""

from __future__ import annotations

import ctypes
import json
import os
import re
import signal
import socket
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Mapping


DEFAULT_RELAY_WS_URL = "wss://agy.example.com/ws/bridge"
BRIDGE_CMD_HINT = "agy-nexus"
_PYTHON_EXE_RE = re.compile(r"^(?:python(?:w|3(?:\.\d+)?)?|pyw?)\.exe$", re.IGNORECASE)


@dataclass(frozen=True)
class BridgeConfig:
    relay_ws_url: str
    bridge_token: str
    bridge_id: str
    hostname: str
    ls_address: str
    csrf_token: str
    agentapi_exe: str
    app_data_dir: Path
    projects_dir: Path
    thought_cache_db: Path
    pid_file: Path
    config_path: Path


def default_config_path(app_data_dir: Path | None = None) -> Path:
    base = app_data_dir or (Path.home() / ".gemini" / "antigravity")
    return base / "sidecar_data" / "agy-nexus" / "bridge-config.json"


def _read_json_file(path: Path) -> dict:
    if not path.exists():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        return raw if isinstance(raw, dict) else {}
    except (OSError, ValueError):
        return {}


def load_config(
    env: Mapping[str, str] | None = None,
    config_path: Path | None = None,
) -> BridgeConfig:
    """Load BridgeConfig from optional JSON file overlaid with environment variables."""
    environ = os.environ if env is None else env
    home = Path.home()

    env_app_data = (environ.get("ANTIGRAVITY_APP_DATA_DIR") or "").strip()
    prelim_app_data = Path(env_app_data) if env_app_data else (home / ".gemini" / "antigravity")

    resolved_cfg_path = config_path
    if resolved_cfg_path is None:
        env_cfg = (environ.get("AGY_BRIDGE_CONFIG") or "").strip()
        resolved_cfg_path = Path(env_cfg) if env_cfg else default_config_path(prelim_app_data)

    file_cfg = _read_json_file(resolved_cfg_path)

    def pick(env_key: str, json_key: str, default: str = "") -> str:
        val = environ.get(env_key)
        if val is not None and str(val).strip() != "":
            return str(val).strip()
        fval = file_cfg.get(json_key)
        if fval is not None and str(fval).strip() != "":
            return str(fval).strip()
        return default

    app_data_str = pick("ANTIGRAVITY_APP_DATA_DIR", "appDataDir", str(prelim_app_data))
    app_data_dir = Path(app_data_str)

    projects_str = pick(
        "AGY_PROJECTS_DIR",
        "projectsDir",
        str(home / ".gemini" / "config" / "projects"),
    )
    thought_cache_str = pick(
        "AGY_THOUGHT_CACHE_DB",
        "thoughtCacheDb",
        str(home / ".gemini" / "config" / "plugins" / "thought-translator" / ".data" / "cache.db"),
    )
    pid_file_str = pick(
        "AGY_BRIDGE_PID_FILE",
        "pidFile",
        str(app_data_dir / "sidecar_data" / "agy-nexus" / "bridge.pid"),
    )

    return BridgeConfig(
        relay_ws_url=pick("AGY_RELAY_WS_URL", "relayWsUrl", DEFAULT_RELAY_WS_URL),
        bridge_token=pick("AGY_BRIDGE_TOKEN", "bridgeToken", ""),
        bridge_id=pick("AGY_BRIDGE_ID", "bridgeId", "win-primary"),
        hostname=pick("AGY_BRIDGE_HOSTNAME", "hostname", socket.gethostname()),
        ls_address=pick("ANTIGRAVITY_LS_ADDRESS", "lsAddress", ""),
        csrf_token=pick("ANTIGRAVITY_CSRF_TOKEN", "csrfToken", ""),
        agentapi_exe=pick("ANTIGRAVITY_AGENTAPI_EXE", "agentapiExe", ""),
        app_data_dir=app_data_dir,
        projects_dir=Path(projects_str),
        thought_cache_db=Path(thought_cache_str),
        pid_file=Path(pid_file_str),
        config_path=resolved_cfg_path,
    )


def _default_is_pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if sys.platform == "win32":
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
        if not handle:
            return False
        try:
            exit_code = ctypes.c_ulong()
            if kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                return exit_code.value == STILL_ACTIVE
            return False
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def _default_is_bridge_process(pid: int) -> bool:
    """Verify target PID belongs to a Python process before terminating (prevents killing recycled OS PIDs)."""
    if pid <= 0:
        return False
    if sys.platform == "win32":
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
        if not handle:
            return False
        try:
            buf_len = ctypes.c_ulong(1024)
            buf = ctypes.create_unicode_buffer(buf_len.value)
            if not kernel32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(buf_len)):
                return False
            image_path = buf.value or ""
        finally:
            kernel32.CloseHandle(handle)
        exe_name = os.path.basename(image_path)
        return bool(_PYTHON_EXE_RE.fullmatch(exe_name))
    try:
        cmdline = Path(f"/proc/{pid}/cmdline").read_bytes().decode("utf-8", errors="ignore").lower()
        return "python" in cmdline and (BRIDGE_CMD_HINT in cmdline or "agy_bridge" in cmdline)
    except OSError:
        return False


def _default_terminate_pid(pid: int) -> None:
    if pid <= 0:
        return
    if sys.platform == "win32":
        PROCESS_TERMINATE = 0x0001
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(PROCESS_TERMINATE, False, int(pid))
        if handle:
            try:
                kernel32.TerminateProcess(handle, 0)
            finally:
                kernel32.CloseHandle(handle)
            return
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        pass


def _parse_pid_file(raw: str) -> tuple[int, str]:
    text = (raw or "").strip()
    if not text:
        return 0, ""
    if text.startswith("{"):
        try:
            obj = json.loads(text)
            if isinstance(obj, dict):
                pid = int(obj.get("pid") or 0)
                hint = str(obj.get("cmdHint") or "")
                return pid, hint
        except (ValueError, TypeError):
            return 0, ""
    try:
        return int(text), BRIDGE_CMD_HINT
    except ValueError:
        return 0, ""


class SingleInstanceLock:
    """PID-file based single-instance guard that verifies process identity before replacing older bridge instances."""

    def __init__(
        self,
        pid_file: Path,
        *,
        current_pid: int | None = None,
        is_alive_fn: Callable[[int], bool] | None = None,
        is_bridge_process_fn: Callable[[int], bool] | None = None,
        terminate_fn: Callable[[int], None] | None = None,
        sleep_fn: Callable[[float], None] | None = None,
    ) -> None:
        self.pid_file = Path(pid_file)
        self.current_pid = os.getpid() if current_pid is None else int(current_pid)
        self._is_alive = is_alive_fn or _default_is_pid_alive
        self._is_bridge_process = is_bridge_process_fn or _default_is_bridge_process
        self._terminate = terminate_fn or _default_terminate_pid
        self._sleep = sleep_fn or time.sleep

    def acquire(self) -> int | None:
        """Take ownership of the PID lock, terminating any verified previous bridge instance."""
        self.pid_file.parent.mkdir(parents=True, exist_ok=True)
        replaced_pid: int | None = None

        if self.pid_file.exists():
            try:
                raw = self.pid_file.read_text(encoding="utf-8")
                old_pid, cmd_hint = _parse_pid_file(raw)
            except OSError:
                old_pid, cmd_hint = 0, ""

            if (
                old_pid > 0
                and old_pid != self.current_pid
                and cmd_hint == BRIDGE_CMD_HINT
                and self._is_alive(old_pid)
                and self._is_bridge_process(old_pid)
            ):
                replaced_pid = old_pid
                self._terminate(old_pid)
                for _ in range(20):
                    if not self._is_alive(old_pid):
                        break
                    self._sleep(0.1)

        payload = json.dumps({"pid": self.current_pid, "cmdHint": BRIDGE_CMD_HINT})
        self.pid_file.write_text(payload, encoding="utf-8")
        return replaced_pid

    def release(self) -> None:
        """Remove PID file only if it still points to this process."""
        if not self.pid_file.exists():
            return
        try:
            raw = self.pid_file.read_text(encoding="utf-8")
            stored_pid, _hint = _parse_pid_file(raw)
            if stored_pid == self.current_pid:
                self.pid_file.unlink(missing_ok=True)
        except OSError:
            pass
