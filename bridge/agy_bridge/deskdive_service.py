"""Persistent lazy stdio MCP wrapper for local DeskDive (deskdive.exe mcp)."""

from __future__ import annotations

import asyncio
import json
import logging
import os
from pathlib import Path
import subprocess
import sys
from typing import Any, Awaitable, Callable

from .antigravity_api import (
    AntigravityError,
    _SENSITIVE_SUBPROCESS_ENV_KEYS,
    _UNSAFE_EXE_SUFFIXES,
    find_safe_executable_in_path,
)

LOGGER = logging.getLogger("agy_bridge.deskdive")

_DESKDIVE_STRIPPED_ENV_KEYS = (*_SENSITIVE_SUBPROCESS_ENV_KEYS, "ANTIGRAVITY_CSRF_TOKEN")
DEFAULT_MAX_SIZE: list[int] = [1280, 720]

SpawnFn = Callable[[str, dict[str, str]], Awaitable[Any]]


def _is_safe_exe_path(candidate: str) -> bool:
    if not candidate:
        return False
    p = Path(candidate)
    if p.suffix.lower() in _UNSAFE_EXE_SUFFIXES:
        return False
    return True


def discover_deskdive_exe() -> str:
    """Locate deskdive.exe via AGY_DESKDIVE_EXE, %LOCALAPPDATA%\\DeskDive\\bin, or PATH."""
    env_override = str(os.environ.get("AGY_DESKDIVE_EXE") or "").strip()
    if env_override:
        if not _is_safe_exe_path(env_override):
            return ""
        return env_override if Path(env_override).is_file() else ""

    local_app = str(os.environ.get("LOCALAPPDATA") or "").strip()
    if local_app:
        candidate = Path(local_app) / "DeskDive" / "bin" / "deskdive.exe"
        if candidate.is_file() and _is_safe_exe_path(str(candidate)):
            return str(candidate)

    found = find_safe_executable_in_path("deskdive")
    if found and _is_safe_exe_path(found):
        return found
    return ""


def _build_child_env() -> dict[str, str]:
    env = dict(os.environ)
    for key in _DESKDIVE_STRIPPED_ENV_KEYS:
        env.pop(key, None)
    return env


async def _default_spawn(exe: str, env: dict[str, str]) -> asyncio.subprocess.Process:
    creationflags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
    return await asyncio.create_subprocess_exec(
        exe,
        "mcp",
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        env=env,
        creationflags=creationflags,
    )


def _normalize_max_size(max_size: Any) -> list[int]:
    if isinstance(max_size, (list, tuple)) and len(max_size) == 2:
        try:
            w = max(1, int(max_size[0]))
            h = max(1, int(max_size[1]))
            return [w, h]
        except (TypeError, ValueError):
            pass
    return list(DEFAULT_MAX_SIZE)


def _parse_mcp_content(result: dict[str, Any]) -> tuple[dict[str, Any], str | None, str | None]:
    """Extract parsed JSON text payload and optional image block from MCP tool result."""
    meta: dict[str, Any] = {}
    img_b64: str | None = None
    img_mime: str | None = None

    content = result.get("content")
    if isinstance(content, list):
        for block in content:
            if not isinstance(block, dict):
                continue
            btype = str(block.get("type") or "")
            if btype == "text" and not meta:
                raw_text = str(block.get("text") or "").strip()
                if raw_text:
                    try:
                        parsed = json.loads(raw_text)
                        meta = parsed if isinstance(parsed, dict) else {"value": parsed}
                    except ValueError:
                        meta = {"text": raw_text}
            elif btype == "image" and img_b64 is None:
                data = block.get("data")
                if isinstance(data, str) and data:
                    img_b64 = data
                    img_mime = str(block.get("mimeType") or "image/jpeg")

    if not meta and isinstance(result.get("structuredContent"), dict):
        meta = dict(result["structuredContent"])
    return meta, img_b64, img_mime


class DeskDiveService:
    """Manages a lazy stdio MCP subprocess for DeskDive desktop observation, annotation, and action."""

    def __init__(
        self,
        *,
        exe_path: str | None = None,
        spawn_fn: SpawnFn | None = None,
        timeout: float = 20.0,
    ) -> None:
        self._explicit_exe = exe_path
        self._spawn_fn: SpawnFn = spawn_fn or _default_spawn
        self.timeout = float(timeout)
        self._lock = asyncio.Lock()
        self._proc: Any | None = None
        self._next_id = 1
        self._initialized = False
        self.last_envelope: dict[str, Any] | None = None
        self.last_observation_id: int | None = None

    def _resolve_exe(self) -> str:
        if self._explicit_exe is not None:
            exe = str(self._explicit_exe).strip()
            if exe and _is_safe_exe_path(exe):
                return exe
            return ""
        return discover_deskdive_exe()

    def _proc_alive(self) -> bool:
        return self._proc is not None and self._proc.returncode is None

    async def _terminate_proc_locked(self) -> None:
        proc = self._proc
        self._proc = None
        self._initialized = False
        if proc is None:
            return
        try:
            if proc.stdin is not None:
                proc.stdin.close()
        except Exception:
            pass
        if proc.returncode is None:
            try:
                proc.terminate()
            except Exception:
                pass
            try:
                await asyncio.wait_for(proc.wait(), timeout=2.0)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
                try:
                    await asyncio.wait_for(proc.wait(), timeout=1.0)
                except Exception:
                    pass

    async def _send_json_locked(self, payload: dict[str, Any]) -> None:
        assert self._proc is not None and self._proc.stdin is not None
        line = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
        self._proc.stdin.write(line)
        await self._proc.stdin.drain()

    async def _read_response_locked(self, expected_id: int) -> dict[str, Any]:
        assert self._proc is not None and self._proc.stdout is not None
        while True:
            raw_line = await asyncio.wait_for(self._proc.stdout.readline(), timeout=self.timeout)
            if not raw_line:
                raise AntigravityError("DESKDIVE_EXITED", "DeskDive MCP process closed stdout unexpectedly", status=503)
            text = raw_line.decode("utf-8", errors="replace").strip()
            if not text:
                continue
            try:
                msg = json.loads(text)
            except ValueError:
                continue
            if not isinstance(msg, dict):
                continue
            if msg.get("id") != expected_id:
                continue
            if "error" in msg and msg["error"] is not None:
                err = msg["error"]
                err_msg = err.get("message") if isinstance(err, dict) else str(err)
                raise AntigravityError("DESKDIVE_MCP_ERROR", str(err_msg or "DeskDive MCP error"), status=502)
            result = msg.get("result")
            return result if isinstance(result, dict) else {}

    async def _ensure_started_locked(self) -> str:
        exe = self._resolve_exe()
        if not exe:
            return ""
        if self._proc_alive() and self._initialized:
            return exe
        if self._proc is not None:
            await self._terminate_proc_locked()

        env = _build_child_env()
        try:
            self._proc = await self._spawn_fn(exe, env)
        except OSError as exc:
            self._proc = None
            raise AntigravityError("DESKDIVE_SPAWN_FAILED", f"Failed to start DeskDive MCP: {exc}", status=503) from exc

        init_id = self._next_id
        self._next_id += 1
        try:
            await self._send_json_locked(
                {
                    "jsonrpc": "2.0",
                    "id": init_id,
                    "method": "initialize",
                    "params": {
                        "protocolVersion": "2025-03-26",
                        "capabilities": {},
                        "clientInfo": {"name": "agy-nexus-bridge", "version": "1.0.0"},
                    },
                }
            )
            await self._read_response_locked(init_id)
            await self._send_json_locked({"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}})
            self._initialized = True
        except Exception:
            await self._terminate_proc_locked()
            raise
        return exe

    async def _call_tool_locked(self, tool_name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        exe = await self._ensure_started_locked()
        if not exe:
            raise AntigravityError("DESKDIVE_UNAVAILABLE", "deskdive.exe not found", status=503)

        req_id = self._next_id
        self._next_id += 1
        try:
            await self._send_json_locked(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "method": "tools/call",
                    "params": {
                        "name": tool_name,
                        "arguments": arguments,
                    },
                }
            )
            result = await self._read_response_locked(req_id)
        except (BrokenPipeError, ConnectionResetError, OSError, asyncio.TimeoutError) as exc:
            await self._terminate_proc_locked()
            raise AntigravityError("DESKDIVE_CALL_FAILED", f"DeskDive tool '{tool_name}' failed: {exc}", status=503) from exc
        except AntigravityError as exc:
            if exc.code == "DESKDIVE_EXITED":
                await self._terminate_proc_locked()
            raise

        if result.get("isError"):
            meta, _img, _mime = _parse_mcp_content(result)
            msg = str(meta.get("error") or meta.get("message") or meta.get("text") or f"DeskDive tool '{tool_name}' returned error")
            raise AntigravityError("DESKDIVE_TOOL_ERROR", msg, status=400)
        return result

    async def status(self) -> dict[str, Any]:
        async with self._lock:
            exe = self._resolve_exe()
            if not exe:
                return {"available": False, "state": "unavailable", "error": "deskdive.exe not found"}
            result = await self._call_tool_locked("session_status", {})
            meta, _img, _mime = _parse_mcp_content(result)
            if isinstance(meta.get("envelope"), dict):
                self.last_envelope = meta["envelope"]
            obs_id = meta.get("observation_id", meta.get("observationId"))
            if isinstance(obs_id, int):
                self.last_observation_id = obs_id
            return {
                "available": True,
                "state": meta.get("state") or "unknown",
                "sessionId": meta.get("session_id") or meta.get("sessionId"),
                "observationId": obs_id if obs_id is not None else self.last_observation_id,
                "sceneRevision": meta.get("scene_revision", meta.get("sceneRevision")),
                "envelope": self.last_envelope,
            }

    async def _observe_locked(
        self,
        *,
        max_size: Any = None,
        monitor_id: str | None = None,
        roi: dict[str, Any] | None = None,
        since_observation_id: int | None = None,
    ) -> dict[str, Any]:
        args: dict[str, Any] = {"max_size": _normalize_max_size(max_size)}
        if monitor_id:
            args["monitor_id"] = str(monitor_id)
        if isinstance(roi, dict):
            args["roi"] = roi
        if since_observation_id is not None and not isinstance(since_observation_id, bool):
            args["since_observation_id"] = int(since_observation_id)

        result = await self._call_tool_locked("desktop_observe", args)
        meta, img_b64, img_mime = _parse_mcp_content(result)
        envelope = meta.get("envelope") if isinstance(meta.get("envelope"), dict) else None
        if envelope is not None:
            self.last_envelope = envelope
        obs_id = meta.get("observation_id", meta.get("observationId"))
        if isinstance(obs_id, int):
            self.last_observation_id = obs_id
        status_val = str(meta.get("status") or ("full" if img_b64 else "unchanged"))
        return {
            "status": status_val,
            "observationId": obs_id if obs_id is not None else self.last_observation_id,
            "envelope": envelope or self.last_envelope,
            "activeWindow": meta.get("active_window", meta.get("activeWindow")),
            "monitors": meta.get("monitors"),
            "width": meta.get("width"),
            "height": meta.get("height"),
            "jpegBase64": img_b64,
            "mimeType": img_mime,
        }

    async def observe(
        self,
        *,
        max_size: Any = None,
        monitor_id: str | None = None,
        roi: dict[str, Any] | None = None,
        since_observation_id: int | None = None,
    ) -> dict[str, Any]:
        async with self._lock:
            return await self._observe_locked(
                max_size=max_size,
                monitor_id=monitor_id,
                roi=roi,
                since_observation_id=since_observation_id,
            )

    async def annotate(
        self,
        *,
        shapes: list[dict[str, Any]],
        base_revision: int | None = None,
    ) -> dict[str, Any]:
        if not isinstance(shapes, list):
            raise AntigravityError("INVALID_ARGUMENT", "shapes must be a list", status=400)
        async with self._lock:
            args: dict[str, Any] = {"shapes": shapes}
            if self.last_envelope is not None:
                args["envelope"] = self.last_envelope
            if base_revision is not None and not isinstance(base_revision, bool):
                args["base_revision"] = int(base_revision)
            result = await self._call_tool_locked("overlay_annotate", args)
            meta, _img, _mime = _parse_mcp_content(result)
            return {"ok": True, "result": meta}

    async def act(
        self,
        *,
        action: dict[str, Any] | None = None,
        update: dict[str, Any] | None = None,
        envelope: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        has_action = action is not None
        has_update = update is not None
        if has_action == has_update:
            raise AntigravityError(
                "INVALID_ARGUMENT",
                "Exactly one of 'action' or 'update' must be provided",
                status=400,
            )
        async with self._lock:
            active_envelope = envelope if isinstance(envelope, dict) else self.last_envelope
            if active_envelope is None:
                obs = await self._observe_locked()
                active_envelope = obs.get("envelope")
            args: dict[str, Any] = {}
            if has_action:
                args["action"] = action
            else:
                args["update"] = update
            if active_envelope is not None:
                args["envelope"] = active_envelope
            result = await self._call_tool_locked("desktop_act", args)
            meta, _img, _mime = _parse_mcp_content(result)
            if isinstance(meta.get("envelope"), dict):
                self.last_envelope = meta["envelope"]
            return {"ok": True, "result": meta}

    async def stop(self, *, clear_annotations: bool = True) -> dict[str, Any]:
        async with self._lock:
            exe = self._resolve_exe()
            if not exe:
                return {"ok": True, "available": False, "state": "unavailable"}
            result = await self._call_tool_locked("session_stop", {})
            meta, _img, _mime = _parse_mcp_content(result)
            if clear_annotations and self._proc_alive():
                try:
                    await self._call_tool_locked("overlay_annotate", {"shapes": []})
                except Exception as exc:
                    LOGGER.debug("Best-effort overlay clear during stop failed: %s", exc)
            return {
                "ok": True,
                "state": meta.get("state") or "stopped",
                "result": meta,
            }

    async def emergency_cleanup(self) -> None:
        """Best-effort stop & overlay clear without raising."""
        try:
            if self._proc_alive() or self._resolve_exe():
                await self.stop(clear_annotations=True)
        except Exception as exc:
            LOGGER.debug("DeskDive emergency cleanup failed: %s", exc)

    async def aclose(self) -> None:
        async with self._lock:
            await self._terminate_proc_locked()
