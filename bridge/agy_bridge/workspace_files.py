"""Sandboxed workspace and artifact file browsing, reading, and upload service."""

from __future__ import annotations

import base64
import binascii
import fnmatch
import mimetypes
import os
import re
import secrets
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from agy_bridge.antigravity_api import AntigravityError, ProjectRegistry


MAX_UPLOAD_BYTES = 20 * 1024 * 1024  # 20 MB
MAX_UPLOAD_DIR_TOTAL_BYTES = 200 * 1024 * 1024  # 200 MB total cap on .agy-nexus-uploads
MAX_PREVIEW_TEXT_BYTES = 512 * 1024  # 512 KB
MAX_PREVIEW_BINARY_BYTES = 10 * 1024 * 1024  # 10 MB
MAX_RAW_DOWNLOAD_BYTES = 20 * 1024 * 1024  # 20 MB

_WINDOWS_DRIVE_RE = re.compile(r"^[a-zA-Z]:")
_UNSAFE_FILENAME_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
_ARTIFACT_CID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{2,127}$")
_RESERVED_WIN_DEVICE_RE = re.compile(r"^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$", re.IGNORECASE)

ARTIFACT_INTERNAL_DIRS: set[str] = {".system_generated", "scratch"}

SENSITIVE_DIRS: set[str] = {
    ".git",
    ".ssh",
    ".aws",
    ".kube",
    ".gnupg",
    ".docker",
}

SENSITIVE_NAME_PATTERNS: tuple[str, ...] = (
    ".env",
    ".env*",
    "*.env",
    ".npmrc",
    ".yarnrc*",
    ".netrc",
    "_netrc",
    ".pypirc",
    "*.jks",
    "*.keystore",
    "*.ppk",
    "*.ovpn",
    "*.sqlite",
    "*.sqlite*",
    "*.db",
    "*.db-*",
    "*secret*",
    "*credential*",
    "*token*",
    "*password*",
    "*passwd*",
    "*auth*",
    "*cookie*",
    "bridge-config.json",
    "mcp_config.json",
    "security.json",
    "*vault*",
    "*keychain*",
    "id_rsa*",
    "id_ed25519*",
    "*.pem",
    "*.key",
    "*.p12",
    "*.pfx",
    "*.kdbx",
)

BLOCKED_UPLOAD_EXTENSIONS: set[str] = {
    ".exe",
    ".dll",
    ".bat",
    ".cmd",
    ".ps1",
    ".vbs",
    ".hta",
    ".lnk",
    ".scr",
    ".msi",
    ".reg",
    ".com",
    ".pif",
    ".jar",
}

TEXT_EXTENSIONS: set[str] = {
    ".txt", ".md", ".markdown", ".json", ".jsonl", ".yaml", ".yml", ".toml", ".ini", ".cfg",
    ".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".css", ".scss", ".html", ".htm", ".xml", ".svg",
    ".sh", ".bash", ".ps1", ".bat", ".cmd", ".sql", ".go", ".rs", ".java", ".c", ".cpp", ".h", ".hpp",
    ".cs", ".rb", ".php", ".vue", ".svelte", ".dockerfile", ".gitignore", ".log", ".csv", ".tsv",
}

IMAGE_EXTENSIONS: set[str] = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico", ".bmp"}

CUSTOM_MIMES: dict[str, str] = {
    ".md": "text/markdown; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".ts": "text/typescript; charset=utf-8",
    ".tsx": "text/tsx; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".jsonl": "application/x-ndjson; charset=utf-8",
    ".yml": "text/yaml; charset=utf-8",
    ".yaml": "text/yaml; charset=utf-8",
    ".py": "text/x-python; charset=utf-8",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
}


class FileSecurityError(AntigravityError):
    """Raised when path traversal, symlink escape, or sensitive file access is blocked."""


def _is_reserved_windows_device(segment: str) -> bool:
    stem = segment.split(":", 1)[0].rstrip(" .").split(".", 1)[0]
    return bool(stem and _RESERVED_WIN_DEVICE_RE.fullmatch(stem))


def _validate_lexical_segment(seg: str) -> None:
    if not seg or seg in (".", ".."):
        raise FileSecurityError("PATH_TRAVERSAL_BLOCKED", "Parent or dot directory traversal is blocked", status=403)
    if ":" in seg:
        raise FileSecurityError("PATH_TRAVERSAL_BLOCKED", "NTFS alternate data streams and colons are blocked", status=403)
    if any(ord(ch) < 0x20 for ch in seg):
        raise FileSecurityError("PATH_TRAVERSAL_BLOCKED", "Control characters in path are blocked", status=403)
    if seg.endswith(".") or seg != seg.rstrip(" \t\r\n"):
        raise FileSecurityError("PATH_TRAVERSAL_BLOCKED", "Trailing dots or whitespace in path are blocked", status=403)
    if _is_reserved_windows_device(seg):
        raise FileSecurityError("PATH_TRAVERSAL_BLOCKED", f"Reserved Windows device name blocked: {seg}", status=403)


def _normalize_segment_for_denylist(segment: str) -> str:
    # Strip NTFS ADS (:stream) and Windows trailing dots/spaces before pattern matching
    no_ads = segment.split(":", 1)[0]
    return no_ads.rstrip(" .\t\r\n").lower()


def is_sensitive_path(rel_path: str) -> bool:
    """Return True if any path segment matches sensitive directories or credential patterns."""
    if not rel_path:
        return False
    norm = rel_path.replace("\\", "/").strip("/")
    if not norm:
        return False

    parts = [p for p in norm.split("/") if p and p != "."]
    for part in parts:
        pl = _normalize_segment_for_denylist(part)
        if not pl:
            continue
        if pl in SENSITIVE_DIRS:
            return True
        for pat in SENSITIVE_NAME_PATTERNS:
            if fnmatch.fnmatch(pl, pat.lower()):
                return True
    return False


def sanitize_upload_filename(filename: str) -> str:
    """Strictly sanitize an uploaded filename into a single safe, non-executable basename."""
    raw = str(filename or "").strip()
    if not raw:
        raise FileSecurityError("INVALID_FILENAME", "Filename cannot be empty", status=400)
    parts = [p for p in re.split(r"[/\\]+", raw) if p and p not in (".", "..")]
    if not parts:
        raise FileSecurityError("INVALID_FILENAME", "Invalid filename", status=400)
    base = parts[-1]
    if is_sensitive_path(base):
        raise FileSecurityError("SENSITIVE_FILE_BLOCKED", f"Sensitive filename blocked: {base}", status=403)
    cleaned = _UNSAFE_FILENAME_RE.sub("_", base).strip()
    cleaned = cleaned.lstrip(".").rstrip(" .")
    if not cleaned:
        raise FileSecurityError("INVALID_FILENAME", "Filename became empty after sanitization", status=400)
    if _is_reserved_windows_device(cleaned):
        raise FileSecurityError("INVALID_FILENAME", f"Reserved device filename blocked: {cleaned}", status=400)
    if is_sensitive_path(cleaned):
        raise FileSecurityError("SENSITIVE_FILE_BLOCKED", f"Sensitive filename blocked: {cleaned}", status=403)
    ext = Path(cleaned).suffix.lower()
    if ext in BLOCKED_UPLOAD_EXTENSIONS:
        raise FileSecurityError("UNSAFE_FILE_TYPE", f"Executable file type blocked: {ext}", status=403)
    return cleaned[:160]


def _is_within_root(root_real: str, target_real: str) -> bool:
    try:
        common = os.path.commonpath([os.path.normcase(root_real), os.path.normcase(target_real)])
    except ValueError:
        return False
    return common == os.path.normcase(root_real)


def resolve_safe_path(root_dir: Path, rel_path: str, *, scope: str = "workspace") -> tuple[Path, str]:
    """Resolve rel_path strictly inside root_dir, blocking traversal, ADS, symlink escape, and sensitive files."""
    raw = str(rel_path or "")
    if "\x00" in raw or any(ord(ch) < 0x20 for ch in raw):
        raise FileSecurityError("PATH_TRAVERSAL_BLOCKED", "Control or null byte in path", status=403)

    if raw.startswith(("/", "\\")) or _WINDOWS_DRIVE_RE.match(raw.lstrip()):
        raise FileSecurityError("PATH_TRAVERSAL_BLOCKED", "Absolute paths are not allowed", status=403)

    raw_parts = re.split(r"[/\\]+", raw) if raw else []
    segments: list[str] = []
    for seg in raw_parts:
        if seg == "":
            continue
        if seg == ".":
            continue
        _validate_lexical_segment(seg)
        segments.append(seg)

    sc = (scope or "workspace").strip().lower()
    if sc == "artifacts" and segments and segments[0].lower() in ARTIFACT_INTERNAL_DIRS:
        raise FileSecurityError(
            "SENSITIVE_FILE_BLOCKED",
            f"Access to internal artifact directory is blocked: {segments[0]}",
            status=403,
        )

    logical_rel = "/".join(segments)
    if logical_rel and is_sensitive_path(logical_rel):
        raise FileSecurityError(
            "SENSITIVE_FILE_BLOCKED",
            f"Access to sensitive file is blocked: {logical_rel}",
            status=403,
        )

    root_real = os.path.realpath(str(root_dir))
    candidate = Path(root_real).joinpath(*segments) if segments else Path(root_real)
    target_real = os.path.realpath(str(candidate))

    if not _is_within_root(root_real, target_real):
        raise FileSecurityError(
            "PATH_TRAVERSAL_BLOCKED",
            "Resolved path escapes sandbox root",
            status=403,
        )

    real_rel = os.path.relpath(target_real, root_real).replace("\\", "/")
    if real_rel != ".":
        first_real = real_rel.split("/", 1)[0].lower()
        if sc == "artifacts" and first_real in ARTIFACT_INTERNAL_DIRS:
            raise FileSecurityError(
                "SENSITIVE_FILE_BLOCKED",
                "Access to internal artifact target is blocked",
                status=403,
            )
        if is_sensitive_path(real_rel):
            raise FileSecurityError(
                "SENSITIVE_FILE_BLOCKED",
                f"Access to sensitive target is blocked: {logical_rel}",
                status=403,
            )

    return Path(target_real), logical_rel


def _guess_mime(path: Path) -> str:
    ext = path.suffix.lower()
    if ext in CUSTOM_MIMES:
        return CUSTOM_MIMES[ext]
    guessed, _ = mimetypes.guess_type(path.name)
    return guessed or "application/octet-stream"


def _is_previewable(path: Path, is_dir: bool) -> bool:
    if is_dir:
        return False
    ext = path.suffix.lower()
    return ext in TEXT_EXTENSIONS or ext in IMAGE_EXTENSIONS or ext == ".pdf"


def _to_iso_utc(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat().replace("+00:00", "Z")


class WorkspaceFilesService:
    """Sandboxed file explorer & upload handler for workspace and artifact scopes."""

    def __init__(
        self,
        project_registry: ProjectRegistry,
        brain_dir: Path,
        *,
        max_upload_bytes: int = MAX_UPLOAD_BYTES,
        max_upload_dir_bytes: int = MAX_UPLOAD_DIR_TOTAL_BYTES,
    ) -> None:
        self.project_registry = project_registry
        self.brain_dir = Path(brain_dir)
        self.max_upload_bytes = int(max_upload_bytes)
        self.max_upload_dir_bytes = int(max_upload_dir_bytes)

    def resolve_root(
        self,
        *,
        scope: str = "workspace",
        project_id: str = "",
        conversation_id: str = "",
    ) -> Path:
        sc = (scope or "workspace").strip().lower()
        if sc == "workspace":
            proj = self.project_registry.get_project(project_id)
            if not proj or not proj.get("folderPath"):
                raise FileSecurityError(
                    "PROJECT_NOT_FOUND",
                    f"Registered project not found: {project_id}",
                    status=404,
                )
            root = Path(proj["folderPath"])
            if not root.exists() or not root.is_dir():
                raise FileSecurityError("NOT_FOUND", f"Project directory does not exist: {project_id}", status=404)
            return root

        if sc == "artifacts":
            cid = str(conversation_id or "")
            if not cid or not _ARTIFACT_CID_RE.fullmatch(cid) or _is_reserved_windows_device(cid):
                raise FileSecurityError("PATH_TRAVERSAL_BLOCKED", "Invalid conversationId", status=403)
            brain_real = os.path.realpath(str(self.brain_dir))
            conv_path = Path(os.path.realpath(str(Path(brain_real) / cid)))
            if not _is_within_root(brain_real, str(conv_path)) or os.path.normcase(str(conv_path)) == os.path.normcase(brain_real):
                raise FileSecurityError("PATH_TRAVERSAL_BLOCKED", "Conversation path escapes brain dir", status=403)
            if not conv_path.exists() or not conv_path.is_dir():
                raise FileSecurityError("NOT_FOUND", f"Conversation artifacts directory not found: {cid}", status=404)
            return conv_path

        raise FileSecurityError("INVALID_SCOPE", f"Unsupported file scope: {scope}", status=400)

    def list_files(
        self,
        *,
        scope: str = "workspace",
        project_id: str = "",
        conversation_id: str = "",
        rel_path: str = "",
    ) -> dict[str, Any]:
        sc = (scope or "workspace").strip().lower()
        root = self.resolve_root(scope=sc, project_id=project_id, conversation_id=conversation_id)
        target, clean_rel = resolve_safe_path(root, rel_path, scope=sc)
        if not target.exists() or not target.is_dir():
            raise FileSecurityError("NOT_FOUND", f"Directory not found: {clean_rel or '/'}", status=404)

        root_real = os.path.realpath(str(root))
        entries: list[dict[str, Any]] = []
        try:
            items = list(target.iterdir())
        except OSError as exc:
            raise FileSecurityError("IO_ERROR", f"Cannot list directory: {exc}", status=500) from exc

        for item in items:
            entry_rel = f"{clean_rel}/{item.name}" if clean_rel else item.name
            if sc == "artifacts" and not clean_rel and item.name.lower() in ARTIFACT_INTERNAL_DIRS:
                continue
            if is_sensitive_path(entry_rel):
                continue
            item_real = os.path.realpath(str(item))
            if not _is_within_root(root_real, item_real):
                continue
            real_rel = os.path.relpath(item_real, root_real).replace("\\", "/")
            if real_rel != "." and is_sensitive_path(real_rel):
                continue
            try:
                st = item.stat()
            except OSError:
                continue
            is_dir = item.is_dir()
            entries.append(
                {
                    "name": item.name,
                    "relPath": entry_rel,
                    "isDir": is_dir,
                    "size": 0 if is_dir else int(st.st_size),
                    "mtime": _to_iso_utc(st.st_mtime),
                    "ext": "" if is_dir else item.suffix.lower(),
                    "previewable": _is_previewable(item, is_dir),
                }
            )

        entries.sort(key=lambda e: (not e["isDir"], e["name"].lower()))
        return {
            "rootPath": str(root).replace("\\", "/"),
            "relPath": clean_rel,
            "entries": entries,
        }

    def read_file(
        self,
        *,
        scope: str = "workspace",
        project_id: str = "",
        conversation_id: str = "",
        rel_path: str = "",
        raw: bool = False,
    ) -> dict[str, Any]:
        sc = (scope or "workspace").strip().lower()
        root = self.resolve_root(scope=sc, project_id=project_id, conversation_id=conversation_id)
        if not str(rel_path or "").strip():
            raise FileSecurityError("INVALID_ARGUMENT", "relPath is required", status=400)
        target, clean_rel = resolve_safe_path(root, rel_path, scope=sc)
        if not target.exists() or not target.is_file():
            raise FileSecurityError("NOT_FOUND", f"File not found: {clean_rel}", status=404)

        try:
            size = int(target.stat().st_size)
        except OSError as exc:
            raise FileSecurityError("IO_ERROR", f"Cannot stat file: {exc}", status=500) from exc

        mime = _guess_mime(target)
        ext = target.suffix.lower()
        is_text_candidate = ext in TEXT_EXTENSIONS or mime.startswith("text/") or mime in (
            "application/json",
            "application/x-ndjson",
            "application/javascript",
            "application/xml",
        )

        if raw:
            if size > MAX_RAW_DOWNLOAD_BYTES:
                raise FileSecurityError(
                    "FILE_TOO_LARGE",
                    f"File exceeds download limit ({MAX_RAW_DOWNLOAD_BYTES // (1024 * 1024)}MB)",
                    status=413,
                )
            data = target.read_bytes()
            return {
                "name": target.name,
                "relPath": clean_rel,
                "mime": mime,
                "encoding": "base64",
                "content": base64.b64encode(data).decode("ascii"),
                "size": size,
                "truncated": False,
            }

        if is_text_candidate:
            truncated = size > MAX_PREVIEW_TEXT_BYTES
            with target.open("rb") as fh:
                chunk = fh.read(MAX_PREVIEW_TEXT_BYTES)
            try:
                text = chunk.decode("utf-8")
                return {
                    "name": target.name,
                    "relPath": clean_rel,
                    "mime": mime,
                    "encoding": "utf8",
                    "content": text,
                    "size": size,
                    "truncated": truncated,
                }
            except UnicodeDecodeError:
                pass

        if size > MAX_PREVIEW_BINARY_BYTES:
            raise FileSecurityError(
                "FILE_TOO_LARGE",
                f"Binary preview exceeds limit ({MAX_PREVIEW_BINARY_BYTES // (1024 * 1024)}MB)",
                status=413,
            )
        data = target.read_bytes()
        return {
            "name": target.name,
            "relPath": clean_rel,
            "mime": mime,
            "encoding": "base64",
            "content": base64.b64encode(data).decode("ascii"),
            "size": size,
            "truncated": False,
        }

    def _calc_dir_bytes(self, directory: Path) -> int:
        total = 0
        if not directory.exists():
            return 0
        try:
            for item in directory.rglob("*"):
                if item.is_file():
                    try:
                        total += int(item.stat().st_size)
                    except OSError:
                        pass
        except OSError:
            pass
        return total

    def upload_file(
        self,
        *,
        project_id: str,
        filename: str,
        content_base64: str,
    ) -> dict[str, Any]:
        root = self.resolve_root(scope="workspace", project_id=project_id)
        safe_name = sanitize_upload_filename(filename)

        raw_b64 = str(content_base64 or "").strip()
        if "," in raw_b64 and raw_b64.lower().startswith("data:"):
            raw_b64 = raw_b64.split(",", 1)[1]

        # Fast rough size guard before decoding huge payloads
        if len(raw_b64) > int(self.max_upload_bytes * 1.4) + 64:
            raise FileSecurityError("FILE_TOO_LARGE", "Uploaded file exceeds maximum allowed size", status=413)

        try:
            data = base64.b64decode(raw_b64, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise FileSecurityError("INVALID_BASE64", f"Invalid base64 payload: {exc}", status=400) from exc

        if len(data) > self.max_upload_bytes:
            raise FileSecurityError(
                "FILE_TOO_LARGE",
                f"Uploaded file exceeds {self.max_upload_bytes} bytes limit",
                status=413,
            )

        upload_dir = root / ".agy-nexus-uploads"
        upload_dir.mkdir(parents=True, exist_ok=True)

        existing_bytes = self._calc_dir_bytes(upload_dir)
        if existing_bytes + len(data) > self.max_upload_dir_bytes:
            raise FileSecurityError(
                "UPLOAD_QUOTA_EXCEEDED",
                "Upload directory total quota exceeded",
                status=413,
            )

        ts = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
        rand_hex = secrets.token_hex(3)
        final_name = f"{ts}_{rand_hex}_{safe_name}"

        target_path, rel_path = resolve_safe_path(root, f".agy-nexus-uploads/{final_name}")
        target_path.write_bytes(data)

        return {
            "savedPath": str(target_path).replace("\\", "/"),
            "relPath": rel_path,
            "size": len(data),
            "filename": final_name,
        }
