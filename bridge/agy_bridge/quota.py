"""Cached Antigravity CLI quota and model catalog reader (5-minute TTL)."""

from __future__ import annotations

import asyncio
import os
import re
import subprocess
import sys
import time
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable, Mapping

from agy_bridge.antigravity_api import find_safe_executable_in_path


QuotaCommandRunner = Callable[[list[str], float], Awaitable[tuple[int, str, str]]]

_PERCENT_RE = re.compile(r"(\d+(?:\.\d+)?)\s*%")
_QUOTA_STRIPPED_ENV_KEYS = (
    "AGY_BRIDGE_TOKEN",
    "AGY_SESSION_SECRET",
    "AGY_PASSWORD_HASH",
    "ANTIGRAVITY_CSRF_TOKEN",
)

FALLBACK_MODELS: list[dict[str, str]] = [
    {"id": "gemini-4-neon-high", "label": "Gemini 4 Neon (High)", "tier": "high"},
    {"id": "gemini-4-neon-medium", "label": "Gemini 4 Neon (Medium)", "tier": "medium"},
    {"id": "gemini-4-carbon-medium", "label": "Gemini 4 Carbon (Medium)", "tier": "medium"},
    {"id": "gemini-4-hydrogen-medium", "label": "Gemini 4 Hydrogen (Medium)", "tier": "medium"},
    {"id": "gemini-pro-orchestrator-neon", "label": "Orchestrator (Neon)", "tier": "orchestrator"},
    {"id": "claude-opus-5-5-high", "label": "Claude Opus 5.5 (High)", "tier": "high"},
    {"id": "claude-sonnet-5-5-high", "label": "Claude Sonnet 5.5 (High)", "tier": "high"},
    {"id": "pro", "label": "Pro (Default Alias)", "tier": "pro"},
    {"id": "flash", "label": "Flash (Default Alias)", "tier": "flash"},
    {"id": "flash_lite", "label": "Flash Lite (Alias)", "tier": "flash_lite"},
]


def build_safe_quota_env(base_env: Mapping[str, str] | None = None) -> dict[str, str]:
    """Return a copy of environment variables with bridge & CSRF secrets stripped."""
    env = dict(os.environ if base_env is None else base_env)
    for key in _QUOTA_STRIPPED_ENV_KEYS:
        env.pop(key, None)
    return env


def parse_agy_usage(stdout: str) -> list[dict[str, Any]]:
    """Parse tab-separated `agy usage` output into quota dicts."""
    quotas: list[dict[str, Any]] = []
    for raw_line in (stdout or "").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        parts = [p.strip() for p in raw_line.split("\t")]
        if len(parts) < 3:
            continue
        group = parts[0]
        label = parts[1]
        pct_match = _PERCENT_RE.search(parts[2])
        if not pct_match:
            continue
        remaining = int(round(float(pct_match.group(1))))
        remaining = max(0, min(100, remaining))
        reset_at = parts[3] if len(parts) >= 4 else ""
        quotas.append(
            {
                "group": group,
                "label": label,
                "remainingPercent": remaining,
                "resetAt": reset_at,
            }
        )
    return quotas


def _infer_model_tier(model_id: str, label: str) -> str:
    combined = f"{model_id} {label}".lower()
    if "orchestrator" in combined:
        return "orchestrator"
    if "xhigh" in combined:
        return "xhigh"
    if "high" in combined:
        return "high"
    if "medium" in combined:
        return "medium"
    if "low" in combined:
        return "low"
    if "flash_lite" in combined or "flash-lite" in combined:
        return "flash_lite"
    if "flash" in combined:
        return "flash"
    if "pro" in combined:
        return "pro"
    return "standard"


def parse_agy_models(stdout: str) -> list[dict[str, str]]:
    """Parse tab-separated `agy models` output into model catalog entries."""
    models: list[dict[str, str]] = []
    seen: set[str] = set()
    for raw_line in (stdout or "").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        parts = [p.strip() for p in raw_line.split("\t")]
        model_id = parts[0]
        if not model_id or model_id in seen or " " in model_id:
            continue
        seen.add(model_id)
        label = parts[1] if len(parts) >= 2 and parts[1] else model_id
        models.append(
            {
                "id": model_id,
                "label": label,
                "tier": _infer_model_tier(model_id, label),
            }
        )
    return models


async def _default_agy_runner(cmd: list[str], timeout: float) -> tuple[int, str, str]:
    exe = find_safe_executable_in_path(cmd[0])
    if not exe:
        return 127, "", f"{cmd[0]} not found safely in PATH"
    resolved = [exe, *cmd[1:]]
    creationflags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
    try:
        proc = await asyncio.create_subprocess_exec(
            *resolved,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=build_safe_quota_env(),
            creationflags=creationflags,
        )
    except OSError as exc:
        return 127, "", str(exc)

    try:
        stdout_b, stderr_b = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except asyncio.TimeoutError:
        try:
            proc.kill()
        except OSError:
            pass
        return 124, "", f"Timed out after {timeout}s"

    return (
        int(proc.returncode or 0),
        stdout_b.decode("utf-8", errors="replace"),
        stderr_b.decode("utf-8", errors="replace"),
    )


def _default_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


class QuotaService:
    """Fetches and caches Antigravity usage quotas and models with 5-minute TTL."""

    def __init__(
        self,
        *,
        command_runner: QuotaCommandRunner | None = None,
        ttl_sec: float = 300.0,
        timeout_sec: float = 15.0,
        now_monotonic: Callable[[], float] | None = None,
        now_iso: Callable[[], str] | None = None,
    ) -> None:
        self._runner = command_runner or _default_agy_runner
        self.ttl_sec = float(ttl_sec)
        self.timeout_sec = float(timeout_sec)
        self._now_monotonic = now_monotonic or time.monotonic
        self._now_iso = now_iso or _default_now_iso
        self._cache: dict[str, Any] | None = None
        self._cache_ts: float = 0.0
        self._lock = asyncio.Lock()

    async def get_quota(self, *, force: bool = False) -> dict[str, Any]:
        now = self._now_monotonic()
        if not force and self._cache is not None and (now - self._cache_ts) < self.ttl_sec:
            return self._cache

        async with self._lock:
            now = self._now_monotonic()
            if not force and self._cache is not None and (now - self._cache_ts) < self.ttl_sec:
                return self._cache

            usage_res, models_res = await asyncio.gather(
                self._runner(["agy", "usage"], self.timeout_sec),
                self._runner(["agy", "models"], self.timeout_sec),
                return_exceptions=True,
            )

            quotas: list[dict[str, Any]] = []
            if isinstance(usage_res, tuple) and usage_res[0] == 0:
                quotas = parse_agy_usage(usage_res[1])

            models: list[dict[str, str]] = []
            if isinstance(models_res, tuple) and models_res[0] == 0:
                models = parse_agy_models(models_res[1])

            if not models:
                models = [dict(m) for m in FALLBACK_MODELS]

            payload = {
                "quotas": quotas,
                "models": models,
                "cachedAt": self._now_iso(),
            }
            self._cache = payload
            self._cache_ts = self._now_monotonic()
            return payload
