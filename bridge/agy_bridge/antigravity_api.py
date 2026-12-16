"""Official Antigravity Desktop App interfaces: ConversationService HTTP+JSON, agentapi CLI, and ProjectRegistry."""

from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Awaitable, Callable


TEAMWORK_PREFIX = (
    "请尽可能将任务拆分为多个无依赖的子任务，并积极并发调用多个子智能体协同推进，最终汇总交付结果。"
)

_WINDOWS_DRIVE_SLASH_RE = re.compile(r"^/([a-zA-Z]:/)")
_CONVERSATION_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{1,127}$")
_MODEL_RE = re.compile(r"^[a-zA-Z0-9._:/-]{1,128}$")
_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
_SENSITIVE_SUBPROCESS_ENV_KEYS = ("AGY_BRIDGE_TOKEN", "AGY_SESSION_SECRET", "AGY_PASSWORD_HASH")
_UNSAFE_EXE_SUFFIXES = {".bat", ".cmd"}

HttpPostFn = Callable[[str, dict[str, str], dict[str, Any], float], tuple[int, dict[str, Any]]]
CommandRunnerFn = Callable[[list[str], dict[str, str], float], Awaitable[tuple[int, str, str]]]


class AntigravityError(Exception):
    """Structured error carrying RPC error code and human-readable message."""

    def __init__(self, code: str, message: str, status: int = 500) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status


def validate_conversation_id(conversation_id: str) -> str:
    cid = str(conversation_id or "").strip()
    if not cid or not _CONVERSATION_ID_RE.fullmatch(cid):
        raise AntigravityError("INVALID_ARGUMENT", "Invalid conversationId format", status=400)
    return cid


def validate_model_name(model: str) -> str:
    m = str(model or "").strip()
    if not m:
        return ""
    if m.startswith("-") or not _MODEL_RE.fullmatch(m):
        raise AntigravityError("INVALID_ARGUMENT", "Invalid model identifier", status=400)
    return m


def validate_loopback_ls_address(ls_address: str) -> str:
    addr = str(ls_address or "").strip()
    if not addr:
        return ""
    if any(ch in addr for ch in ("/", "\\", "@", "?", "#", " ", "\t", "\r", "\n")) or "://" in addr:
        raise AntigravityError("UNSAFE_LS_ADDRESS", f"Invalid LS address: {addr}", status=400)
    try:
        parsed = urllib.parse.urlsplit(f"http://{addr}")
        host = (parsed.hostname or "").lower()
        _port = parsed.port  # validates port range 1..65535 if present
    except ValueError as exc:
        raise AntigravityError("UNSAFE_LS_ADDRESS", f"Invalid LS address: {addr}", status=400) from exc
    if host not in _LOOPBACK_HOSTS or parsed.username or parsed.password:
        raise AntigravityError("UNSAFE_LS_ADDRESS", f"LS address must be loopback: {addr}", status=400)
    return addr


def find_safe_executable_in_path(name: str, env_path: str | None = None) -> str:
    """Resolve an executable strictly from PATH (skipping CWD on Windows and rejecting .bat/.cmd)."""
    raw_path = os.environ.get("PATH", "") if env_path is None else env_path
    entries = [p for p in raw_path.split(os.pathsep) if p and p.strip() not in ("", ".")]
    if not entries:
        return ""
    clean_path = os.pathsep.join(entries)
    cwd_real = os.path.normcase(os.path.realpath(os.getcwd()))
    explicit_path_dirs = {os.path.normcase(os.path.realpath(p)) for p in entries}

    found = shutil.which(name, path=clean_path)
    if not found:
        return ""
    if Path(found).suffix.lower() in _UNSAFE_EXE_SUFFIXES:
        return ""
    if sys.platform == "win32":
        found_dir = os.path.normcase(os.path.realpath(os.path.dirname(found)))
        if found_dir == cwd_real and cwd_real not in explicit_path_dirs:
            return ""
    return found


def decode_file_uri(uri: str) -> str:
    """Decode a file:/// URI (including Windows drive letters and percent-encoded UTF-8) to a clean path."""
    if not uri or not isinstance(uri, str):
        return ""
    raw = uri.strip()
    if not raw:
        return ""
    if not raw.lower().startswith("file://"):
        return raw.replace("\\", "/")

    parsed = urllib.parse.urlparse(raw)
    path = urllib.parse.unquote(parsed.path or "")
    if parsed.netloc and parsed.netloc.lower() not in ("", "localhost"):
        path = f"//{parsed.netloc}{path}"
    else:
        path = _WINDOWS_DRIVE_SLASH_RE.sub(r"\1", path)
    return path.replace("\\", "/")


def format_prompt_for_mode(prompt: str, mode: str = "normal") -> str:
    """Format user prompt according to execution mode (normal | swarm | teamwork)."""
    text = (prompt or "").strip()
    m = (mode or "normal").strip().lower()
    if m == "swarm":
        if text.lower().startswith("/swarm"):
            return text
        return f"/swarm {text}" if text else "/swarm"
    if m == "teamwork":
        if TEAMWORK_PREFIX in text:
            return text
        return f"{TEAMWORK_PREFIX}\n\n{text}" if text else TEAMWORK_PREFIX
    return text


def append_attachments_to_prompt(text: str, attachments: list[dict[str, Any]] | None) -> str:
    """Append normalized workspace attachment references to a prompt string."""
    out = str(text or "")
    if not attachments:
        return out
    lines = ["[已附加工作区文件]"]
    for att in attachments:
        if not isinstance(att, dict):
            continue
        att_name = str(att.get("name") or "")
        att_path = str(att.get("path") or "")
        if att_path:
            lines.append(f"- {att_name}: {att_path}" if att_name else f"- {att_path}")
    if len(lines) <= 1:
        return out
    block = "\n".join(lines)
    return f"{out}\n\n{block}" if out.strip() else block


def normalize_conversation(
    raw: dict[str, Any],
    project_map: dict[str, str] | None = None,
    child_counts: dict[str, int] | None = None,
) -> dict[str, Any]:
    """Normalize a ConversationService Conversation object into PROTOCOL.md shape."""
    proj_map = project_map or {}
    children = child_counts or {}

    cid = str(raw.get("id") or "")
    meta = raw.get("metadata") if isinstance(raw.get("metadata"), dict) else {}
    ann = raw.get("annotations") if isinstance(raw.get("annotations"), dict) else {}
    state = raw.get("state") if isinstance(raw.get("state"), dict) else {}

    project_id = str(meta.get("projectId") or "")
    project_name = proj_map.get(project_id, "")

    summary = str(state.get("summary") or "")
    title = str(ann.get("title") or "") or summary

    # Merge immutable metadata.tags and user annotations.tags preserving order
    merged_tags: list[str] = []
    for src in (meta.get("tags"), ann.get("tags")):
        if isinstance(src, list):
            for tag in src:
                t = str(tag)
                if t and t not in merged_tags:
                    merged_tags.append(t)

    fleet_id = ""
    role = ""
    for tag in merged_tags:
        if tag.startswith("fleet:") and not fleet_id:
            fleet_id = tag[6:]
        elif tag.startswith("role:") and not role:
            role = tag[5:]

    return {
        "id": cid,
        "projectId": project_id,
        "projectName": project_name,
        "title": title,
        "summary": summary,
        "runState": str(state.get("runState") or "RUN_STATE_IDLE"),
        "updateTime": str(state.get("updateTime") or meta.get("createTime") or ""),
        "createTime": str(meta.get("createTime") or ""),
        "pinned": bool(ann.get("pinned", False)),
        "starred": bool(ann.get("starred", False)),
        "archived": bool(ann.get("archived", False)),
        "tags": merged_tags,
        "parentConversationId": str(meta.get("parentConversationId") or ""),
        "rootConversationId": str(meta.get("rootConversationId") or ""),
        "childCount": int(children.get(cid, 0)),
        "fleetId": fleet_id,
        "role": role,
    }


class ProjectRegistry:
    """Reads Antigravity registered projects from ~/.gemini/config/projects/*.json with 3s TTL + mtime cache."""

    def __init__(
        self,
        projects_dir: Path,
        *,
        ttl_sec: float = 3.0,
        now_monotonic: Callable[[], float] | None = None,
    ) -> None:
        self.projects_dir = Path(projects_dir)
        self._ttl_sec = max(0.0, float(ttl_sec))
        self._now_monotonic = now_monotonic or time.monotonic
        self._lock = threading.Lock()
        self._cache_projects: list[dict[str, Any]] | None = None
        self._cache_sig: tuple[int, tuple[tuple[str, int, int], ...]] | None = None
        self._cache_ts: float = 0.0

    def _compute_dir_sig(
        self,
    ) -> tuple[int, tuple[tuple[str, int, int], ...], list[Path]] | None:
        if not self.projects_dir.exists() or not self.projects_dir.is_dir():
            return None
        try:
            dir_st = self.projects_dir.stat()
            dir_mtime_ns = int(dir_st.st_mtime_ns)
            entries = sorted(self.projects_dir.glob("*.json"))
            file_stats: list[tuple[str, int, int]] = []
            for entry in entries:
                try:
                    st = entry.stat()
                    file_stats.append((entry.name, int(st.st_mtime_ns), int(st.st_size)))
                except OSError:
                    file_stats.append((entry.name, 0, 0))
            return dir_mtime_ns, tuple(file_stats), entries
        except OSError:
            return None

    def list_projects(self) -> list[dict[str, Any]]:
        with self._lock:
            sig_info = self._compute_dir_sig()
            if sig_info is None:
                self._cache_projects = None
                self._cache_sig = None
                return []

            dir_mtime_ns, file_stats, entries = sig_info
            sig = (dir_mtime_ns, file_stats)
            now = self._now_monotonic()
            if (
                self._cache_projects is not None
                and self._cache_sig == sig
                and (now - self._cache_ts) < self._ttl_sec
            ):
                return [dict(p) for p in self._cache_projects]

            projects: list[dict[str, Any]] = []
            for entry in entries:
                try:
                    data = json.loads(entry.read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    continue
                if not isinstance(data, dict):
                    continue

                pid = str(data.get("id") or "").strip()
                if not pid or pid == "default-cli-project":
                    continue
                if "sidecar" in data:
                    continue

                name = str(data.get("name") or pid).strip()
                folder_uri = ""
                is_git = False

                resources = (
                    data.get("projectResources", {}).get("resources", [])
                    if isinstance(data.get("projectResources"), dict)
                    else []
                )
                if isinstance(resources, list):
                    for res in resources:
                        if not isinstance(res, dict):
                            continue
                        if isinstance(res.get("gitFolder"), dict) and res["gitFolder"].get("folderUri"):
                            folder_uri = str(res["gitFolder"]["folderUri"])
                            is_git = True
                            break
                        if res.get("folderUri"):
                            folder_uri = str(res["folderUri"])
                            break

                folder_path = decode_file_uri(folder_uri)
                if folder_path and not is_git:
                    try:
                        if (Path(folder_path) / ".git").exists():
                            is_git = True
                    except OSError:
                        pass

                projects.append(
                    {
                        "id": pid,
                        "name": name,
                        "folderPath": folder_path,
                        "folderUri": folder_uri,
                        "isGit": is_git,
                    }
                )

            projects.sort(key=lambda p: (p["name"].lower(), p["id"]))
            self._cache_projects = projects
            self._cache_sig = sig
            self._cache_ts = self._now_monotonic()
            return [dict(p) for p in projects]

    def get_project(self, project_id: str) -> dict[str, Any] | None:
        if not project_id:
            return None
        for proj in self.list_projects():
            if proj["id"] == project_id:
                return proj
        return None

    def get_project_map(self) -> dict[str, str]:
        return {p["id"]: p["name"] for p in self.list_projects()}


def _default_http_post(
    url: str,
    headers: dict[str, str],
    body: dict[str, Any],
    timeout: float,
) -> tuple[int, dict[str, Any]]:
    data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=headers, method="POST")
    # Explicitly bypass system HTTP proxy so localhost LS traffic never hits dead proxies
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            payload = json.loads(raw) if raw.strip() else {}
            return int(resp.status), payload if isinstance(payload, dict) else {"data": payload}
    except urllib.error.HTTPError as exc:
        raw = ""
        try:
            raw = exc.read().decode("utf-8", errors="replace")
            payload = json.loads(raw) if raw.strip() else {}
        except Exception:
            payload = {"message": raw or str(exc)}
        return int(exc.code), payload if isinstance(payload, dict) else {"message": raw}
    except urllib.error.URLError as exc:
        raise AntigravityError("LS_UNREACHABLE", f"Cannot connect to Antigravity LS: {exc.reason}", status=503) from exc
    except OSError as exc:
        raise AntigravityError("LS_UNREACHABLE", f"Antigravity LS I/O error: {exc}", status=503) from exc


class ConversationServiceClient:
    """Official Connect HTTP+JSON client for product.v1.ConversationService."""

    def __init__(
        self,
        ls_address: str,
        csrf_token: str,
        *,
        timeout: float = 20.0,
        http_post: HttpPostFn | None = None,
    ) -> None:
        self.ls_address = validate_loopback_ls_address(ls_address)
        self.csrf_token = (csrf_token or "").strip()
        self.timeout = timeout
        self._http_post = http_post or _default_http_post

    @property
    def configured(self) -> bool:
        return bool(self.ls_address and self.csrf_token)

    def _headers(self) -> dict[str, str]:
        return {
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": self.csrf_token,
        }

    async def _call(self, method: str, body: dict[str, Any], timeout: float | None = None) -> dict[str, Any]:
        addr = validate_loopback_ls_address(self.ls_address)
        if not addr:
            raise AntigravityError("LS_NOT_CONFIGURED", "ANTIGRAVITY_LS_ADDRESS is not set", status=503)
        url = f"http://{addr}/product.v1.ConversationService/{method}"
        status, payload = await asyncio.to_thread(
            self._http_post,
            url,
            self._headers(),
            body,
            timeout or self.timeout,
        )
        if status >= 400:
            code = str(payload.get("code") or f"HTTP_{status}").upper()
            msg = str(payload.get("message") or payload.get("error") or f"ConversationService/{method} failed ({status})")
            raise AntigravityError(code, msg, status=status)
        return payload

    async def check_health(self) -> bool:
        if not self.configured:
            return False
        try:
            await self.list_conversations(page_size=1, include_archived=False)
            return True
        except Exception:
            return False

    async def list_conversations(
        self,
        *,
        page_size: int = 50,
        include_archived: bool = False,
        project_id: str = "",
        parent_conversation_id: str | None = None,
        tags: list[str] | None = None,
        page_token: str = "",
    ) -> dict[str, Any]:
        body: dict[str, Any] = {
            "pageSize": max(1, min(100, int(page_size))),
            "includeArchived": bool(include_archived),
        }
        if project_id:
            body["projectId"] = project_id
        if parent_conversation_id is not None:
            body["parentConversationId"] = parent_conversation_id
        if tags:
            body["tags"] = list(tags)
        if page_token:
            body["pageToken"] = page_token
        return await self._call("ListConversations", body)

    async def get_conversation(self, conversation_id: str) -> dict[str, Any]:
        cid = validate_conversation_id(conversation_id)
        res = await self._call("GetConversation", {"conversationId": cid})
        if "conversation" in res and isinstance(res["conversation"], dict):
            return res["conversation"]
        return res

    async def create_conversation(
        self,
        *,
        project_id: str = "",
        title: str = "",
        model: str = "",
        tags: list[str] | None = None,
        prompt: list[dict[str, Any]] | None = None,
        environment_id: str = "",
    ) -> dict[str, Any]:
        clean_model = validate_model_name(model)
        body: dict[str, Any] = {}
        if project_id:
            body["projectId"] = project_id
        if environment_id and project_id:
            body["environmentId"] = environment_id
        if title:
            body["title"] = title
        if clean_model:
            body["model"] = clean_model
        if tags:
            body["tags"] = list(tags)
        if prompt:
            body["prompt"] = list(prompt)
        res = await self._call("CreateConversation", body, timeout=30.0)
        if "conversation" in res and isinstance(res["conversation"], dict):
            return res["conversation"]
        return res

    async def update_conversation(
        self,
        conversation_id: str,
        annotations: dict[str, Any],
    ) -> dict[str, Any]:
        cid = validate_conversation_id(conversation_id)
        allowed_keys = {"title", "archived", "pinned", "starred", "tags", "conversationGroupId"}
        clean_ann = {k: v for k, v in (annotations or {}).items() if k in allowed_keys}
        res = await self._call(
            "UpdateConversation",
            {"conversationId": cid, "annotations": clean_ann},
        )
        if "conversation" in res and isinstance(res["conversation"], dict):
            return res["conversation"]
        return res

    async def delete_conversation(self, conversation_id: str) -> dict[str, Any]:
        cid = validate_conversation_id(conversation_id)
        await self._call("DeleteConversation", {"conversationId": cid})
        return {"ok": True}


async def _default_command_runner(
    cmd: list[str],
    env: dict[str, str],
    timeout: float,
) -> tuple[int, str, str]:
    creationflags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=env,
            creationflags=creationflags,
        )
    except OSError as exc:
        return (127 if isinstance(exc, FileNotFoundError) else 1), "", str(exc)

    try:
        stdout_b, stderr_b = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except asyncio.TimeoutError:
        try:
            proc.kill()
        except OSError:
            pass
        return 124, "", f"Command timed out after {timeout}s"

    return (
        int(proc.returncode or 0),
        stdout_b.decode("utf-8", errors="replace"),
        stderr_b.decode("utf-8", errors="replace"),
    )


class AgentApiClient:
    """Official agentapi CLI wrapper supporting language_server.exe agentapi or standalone agentapi."""

    def __init__(
        self,
        *,
        agentapi_exe: str = "",
        ls_address: str = "",
        csrf_token: str = "",
        command_runner: CommandRunnerFn | None = None,
        timeout: float = 30.0,
    ) -> None:
        self.agentapi_exe = (agentapi_exe or "").strip()
        self.ls_address = validate_loopback_ls_address(ls_address)
        self.csrf_token = (csrf_token or "").strip()
        self._runner = command_runner or _default_command_runner
        self.timeout = timeout

    def _base_cmd(self) -> list[str]:
        exe = self.agentapi_exe
        if exe:
            if Path(exe).suffix.lower() in _UNSAFE_EXE_SUFFIXES:
                raise AntigravityError(
                    "UNSAFE_EXECUTABLE",
                    f"Batch/CMD executables are forbidden for agentapi: {exe}",
                    status=400,
                )
        else:
            exe = find_safe_executable_in_path("agentapi")
        if not exe:
            raise AntigravityError(
                "AGENTAPI_NOT_FOUND",
                "Neither ANTIGRAVITY_AGENTAPI_EXE nor safe 'agentapi' in PATH was found",
                status=503,
            )
        base_name = os.path.basename(exe).lower()
        if base_name in ("language_server.exe", "language_server"):
            return [exe, "agentapi"]
        return [exe]

    def _build_env(self) -> dict[str, str]:
        env = dict(os.environ)
        for key in _SENSITIVE_SUBPROCESS_ENV_KEYS:
            env.pop(key, None)
        if self.ls_address:
            env["ANTIGRAVITY_LS_ADDRESS"] = self.ls_address
        if self.csrf_token:
            env["ANTIGRAVITY_CSRF_TOKEN"] = self.csrf_token
        return env

    async def send_message(
        self,
        conversation_id: str,
        content: str,
        *,
        model: str = "",
        attachments: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        cid = validate_conversation_id(conversation_id)
        clean_model = validate_model_name(model)
        text = append_attachments_to_prompt(str(content or ""), attachments)

        if not text.strip():
            raise AntigravityError("INVALID_ARGUMENT", "prompt content cannot be empty", status=400)
        if "\x00" in text:
            raise AntigravityError("INVALID_ARGUMENT", "prompt content contains null byte", status=400)

        safe_text = f" {text}" if text.startswith("-") else text

        cmd = [*self._base_cmd(), "send-message", "--as-user"]
        if clean_model:
            cmd.append(f"--model={clean_model}")
        cmd.extend([cid, safe_text])

        rc, stdout, stderr = await self._runner(cmd, self._build_env(), self.timeout)
        if rc != 0:
            err_msg = (stderr or stdout or f"agentapi exited with code {rc}").strip()
            raise AntigravityError("AGENTAPI_ERROR", err_msg, status=502)

        return {"ok": True, "conversationId": cid, "method": "agentapi"}

    async def new_conversation(
        self,
        prompt: str,
        *,
        model: str = "",
        title: str = "",
    ) -> dict[str, Any]:
        clean_model = validate_model_name(model)
        text = str(prompt or "")
        if "\x00" in text or "\x00" in str(title or ""):
            raise AntigravityError("INVALID_ARGUMENT", "prompt or title contains null byte", status=400)
        safe_prompt = f" {text}" if text.startswith("-") else text

        cmd = [*self._base_cmd(), "new-conversation"]
        if clean_model:
            cmd.append(f"--model={clean_model}")
        if title and str(title).strip():
            cmd.append(f"--title={str(title).strip()}")
        cmd.append(safe_prompt)

        rc, stdout, stderr = await self._runner(cmd, self._build_env(), self.timeout)
        if rc != 0:
            err_msg = (stderr or stdout or f"agentapi new-conversation failed ({rc})").strip()
            raise AntigravityError("AGENTAPI_ERROR", err_msg, status=502)
        try:
            parsed = json.loads(stdout)
            if isinstance(parsed, dict):
                return parsed
        except ValueError:
            pass
        return {"raw": stdout.strip()}

    async def get_conversation_metadata(self, conversation_id: str) -> dict[str, Any]:
        if not conversation_id:
            return {}
        try:
            cid = validate_conversation_id(conversation_id)
        except AntigravityError:
            return {}
        cmd = [*self._base_cmd(), "get-conversation-metadata", cid]
        rc, stdout, _stderr = await self._runner(cmd, self._build_env(), 10.0)
        if rc != 0 or not stdout.strip():
            return {}
        try:
            parsed = json.loads(stdout)
            return parsed if isinstance(parsed, dict) else {}
        except ValueError:
            return {"raw": stdout.strip()}
