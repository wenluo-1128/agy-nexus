"""Offline unit tests for workspace_files: sandboxing, symlink escape, sensitive denylist, upload sanitization."""

from __future__ import annotations

import base64
import json
import os
import tempfile
import unittest
from pathlib import Path

from _test_helpers import BRIDGE_DIR  # noqa: F401

try:
    from agy_bridge.antigravity_api import ProjectRegistry
    from agy_bridge.workspace_files import (
        FileSecurityError,
        WorkspaceFilesService,
        is_sensitive_path,
        sanitize_upload_filename,
    )

    IMPORT_ERROR = None
except ImportError as exc:  # pragma: no cover - expected during RED phase
    IMPORT_ERROR = exc


class WorkspaceFilesTests(unittest.TestCase):
    def setUp(self) -> None:
        if IMPORT_ERROR is not None:
            self.fail(f"agy_bridge.workspace_files not implemented yet: {IMPORT_ERROR}")

    def _make_service(self, tmp: str) -> tuple[WorkspaceFilesService, Path, Path]:
        root = Path(tmp)
        proj_root = root / "workspace_proj"
        proj_root.mkdir()
        outside = root / "outside_secret"
        outside.mkdir()
        (outside / "secret.txt").write_text("TOP SECRET", encoding="utf-8")

        proj_cfg_dir = root / "projects_cfg"
        proj_cfg_dir.mkdir()
        uri = "file:///" + str(proj_root).replace("\\", "/")
        (proj_cfg_dir / "p1.json").write_text(
            json.dumps(
                {
                    "id": "proj-1",
                    "name": "demo",
                    "projectResources": {"resources": [{"folderUri": uri}]},
                }
            ),
            encoding="utf-8",
        )
        brain_dir = root / "brain"
        (brain_dir / "conv-1").mkdir(parents=True)
        svc = WorkspaceFilesService(ProjectRegistry(proj_cfg_dir), brain_dir)
        return svc, proj_root, outside

    def test_sensitive_denylist_blocks_all_credential_patterns(self) -> None:
        blocked = [
            ".env",
            ".env.local",
            ".env.production",
            "sub/.env",
            "secrets_vault/secrets_vault.md",
            "docs/我的secrets_vault备份.txt",
            "certs/server.pem",
            "ssl/private.key",
            "ssl/client.p12",
            "ssl/app.pfx",
            "ssh/id_rsa",
            "ssh/id_rsa.pub",
            "ssh/id_ed25519",
            "vault/passwords.kdbx",
            "config/secret_keys.json",
            "config/google-credentials.json",
            "auth/oauth_token.json",
            ".git/config",
        ]
        for rel in blocked:
            self.assertTrue(is_sensitive_path(rel), f"Expected blocked: {rel}")

        allowed = [
            "README.md",
            "src/app.py",
            "package.json",
            "docs/architecture.md",
            "assets/logo.png",
        ]
        for rel in allowed:
            self.assertFalse(is_sensitive_path(rel), f"Expected allowed: {rel}")

    def test_list_and_read_hide_and_block_sensitive_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            svc, proj_root, _ = self._make_service(tmp)
            (proj_root / "README.md").write_text("# Hello Nexus", encoding="utf-8")
            (proj_root / ".env").write_text("SECRET=123", encoding="utf-8")
            (proj_root / ".env.prod").write_text("SECRET=456", encoding="utf-8")
            (proj_root / "id_rsa").write_text("PRIVATE KEY", encoding="utf-8")
            (proj_root / "secrets_vault").mkdir()
            (proj_root / "secrets_vault" / "secrets_vault.md").write_text("pw", encoding="utf-8")
            (proj_root / ".git").mkdir()
            (proj_root / ".git" / "config").write_text("[core]", encoding="utf-8")

            listing = svc.list_files(scope="workspace", project_id="proj-1", rel_path="")
            names = [e["name"] for e in listing["entries"]]
            self.assertIn("README.md", names)
            for forbidden in (".env", ".env.prod", "id_rsa", "secrets_vault"):
                self.assertNotIn(forbidden, names)

            ok_read = svc.read_file(scope="workspace", project_id="proj-1", rel_path="README.md")
            self.assertEqual(ok_read["encoding"], "utf8")
            self.assertEqual(ok_read["content"], "# Hello Nexus")

            for bad_rel in (".env", ".env.prod", "id_rsa", "secrets_vault/secrets_vault.md", ".git/config"):
                with self.assertRaises(FileSecurityError) as ctx:
                    svc.read_file(scope="workspace", project_id="proj-1", rel_path=bad_rel)
                self.assertEqual(ctx.exception.code, "SENSITIVE_FILE_BLOCKED", f"Wrong code for {bad_rel}")

    def test_path_traversal_and_symlink_escape_blocked(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            svc, proj_root, outside = self._make_service(tmp)
            for bad in ("../outside_secret/secret.txt", "..\\outside_secret\\secret.txt", "/etc/passwd", "C:\\Windows\\win.ini"):
                with self.assertRaises(FileSecurityError) as ctx:
                    svc.read_file(scope="workspace", project_id="proj-1", rel_path=bad)
                self.assertEqual(ctx.exception.code, "PATH_TRAVERSAL_BLOCKED")

            # Attempt symlink escape if OS permissions allow creating symlinks
            link_path = proj_root / "escape_link.txt"
            try:
                os.symlink(outside / "secret.txt", link_path)
            except (OSError, NotImplementedError):
                return
            with self.assertRaises(FileSecurityError) as ctx:
                svc.read_file(scope="workspace", project_id="proj-1", rel_path="escape_link.txt")
            self.assertEqual(ctx.exception.code, "PATH_TRAVERSAL_BLOCKED")

    def test_upload_sanitizes_filename_and_blocks_sensitive_and_oversized(self) -> None:
        self.assertEqual(sanitize_upload_filename("../../evil<name>.png"), "evil_name_.png")
        with tempfile.TemporaryDirectory() as tmp:
            svc, proj_root, _ = self._make_service(tmp)
            payload = base64.b64encode(b"hello image bytes").decode("ascii")
            res = svc.upload_file(project_id="proj-1", filename="..\\..\\photo 01.png", content_base64=payload)
            self.assertTrue(res["relPath"].startswith(".agy-nexus-uploads/"))
            self.assertTrue(res["filename"].endswith("photo 01.png"))
            saved = Path(res["savedPath"])
            self.assertTrue(saved.exists())
            self.assertEqual(saved.read_bytes(), b"hello image bytes")
            self.assertEqual(res["size"], len(b"hello image bytes"))

            # Cannot upload sensitive filename (including traversal + .env or mixed case)
            for bad_upload in ("server.pem", "../../.env", ".ENV.local", "我的secrets_vault.md"):
                with self.assertRaises(FileSecurityError) as ctx:
                    svc.upload_file(project_id="proj-1", filename=bad_upload, content_base64=payload)
                self.assertEqual(ctx.exception.code, "SENSITIVE_FILE_BLOCKED", f"Expected blocked upload: {bad_upload}")

            # Oversized check (inject smaller max_upload_bytes or test boundary)
            big_svc = WorkspaceFilesService(
                svc.project_registry, svc.brain_dir, max_upload_bytes=10
            )
            with self.assertRaises(FileSecurityError) as ctx:
                big_svc.upload_file(project_id="proj-1", filename="ok.txt", content_base64=payload)
            self.assertEqual(ctx.exception.code, "FILE_TOO_LARGE")

    def test_artifacts_scope_isolation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            svc, _, _ = self._make_service(tmp)
            (svc.brain_dir / "conv-1" / "plan.md").write_text("# Plan", encoding="utf-8")
            (svc.brain_dir / "conv-2").mkdir()
            (svc.brain_dir / "conv-2" / "other.md").write_text("# Other", encoding="utf-8")

            res = svc.read_file(scope="artifacts", conversation_id="conv-1", rel_path="plan.md")
            self.assertEqual(res["content"], "# Plan")

            with self.assertRaises(FileSecurityError) as ctx:
                svc.read_file(scope="artifacts", conversation_id="../conv-2", rel_path="other.md")
            self.assertEqual(ctx.exception.code, "PATH_TRAVERSAL_BLOCKED")

    def test_windows_sandbox_ads_reserved_names_expanded_denylist_artifacts_and_upload_guards(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            svc, proj_root, _ = self._make_service(tmp)
            # Expanded sensitive directories & patterns (including ADS & trailing dots/spaces)
            extra_sensitive = [
                ".git/HEAD",
                ".ssh/config",
                ".aws/config",
                ".kube/config",
                ".gnupg/pubring.kbx",
                ".docker/config.json",
                "app.env",
                ".env.staging",
                ".npmrc",
                ".yarnrc.yml",
                ".netrc",
                "_netrc",
                ".pypirc",
                "keystore.jks",
                "prod.keystore",
                "putty.ppk",
                "client.ovpn",
                "app.sqlite3",
                "data.db",
                "data.db-wal",
                "my_secret.txt",
                "service_credential.yml",
                "access_token.txt",
                "db_password.yaml",
                "passwd",
                "auth_handler.txt",
                "session_cookie.dat",
                "bridge-config.json",
                "mcp_config.json",
                "security.json",
                ".env:$DATA",
                ".env.",
                ".env ",
            ]
            for rel in extra_sensitive:
                self.assertTrue(is_sensitive_path(rel), f"Expected sensitive blocked: {rel}")

            # Lexical segment guard blocks ADS, control chars, trailing dot/space, reserved device names
            for bad_rel in ("readme.txt:stream", "foo\x01bar.txt", "readme.txt.", "readme.txt ", "CON", "NUL.txt", "COM1/test.txt", "LPT9.md"):
                with self.assertRaises(FileSecurityError) as ctx:
                    svc.read_file(scope="workspace", project_id="proj-1", rel_path=bad_rel)
                self.assertEqual(ctx.exception.code, "PATH_TRAVERSAL_BLOCKED", f"Should reject lexical {bad_rel}")

            # Artifacts scope blocks invalid conversationId ('.', '..', short) AND blocks .system_generated / scratch directly
            conv_dir = svc.brain_dir / "conv-1"
            (conv_dir / ".system_generated" / "logs").mkdir(parents=True)
            (conv_dir / ".system_generated" / "logs" / "transcript.jsonl").write_text("{}\n", encoding="utf-8")
            (conv_dir / "scratch").mkdir()
            (conv_dir / "scratch" / "temp.txt").write_text("tmp", encoding="utf-8")

            for bad_cid in (".", "..", "ab", "conv:1", "CON"):
                with self.assertRaises(FileSecurityError) as ctx:
                    svc.list_files(scope="artifacts", conversation_id=bad_cid, rel_path="")
                self.assertEqual(ctx.exception.code, "PATH_TRAVERSAL_BLOCKED", f"Should reject cid {bad_cid}")

            for internal_rel in (".system_generated/logs/transcript.jsonl", "scratch/temp.txt", ".system_generated"):
                with self.assertRaises(FileSecurityError) as ctx:
                    svc.read_file(scope="artifacts", conversation_id="conv-1", rel_path=internal_rel)
                self.assertEqual(ctx.exception.code, "SENSITIVE_FILE_BLOCKED", f"Should block artifact internal {internal_rel}")

            # Upload blocks dangerous executables
            payload = base64.b64encode(b"payload").decode("ascii")
            for bad_ext in ("drop.exe", "evil.dll", "run.bat", "run.cmd", "hack.ps1", "a.vbs", "a.hta", "a.lnk", "a.scr", "a.msi", "a.reg", "a.com", "a.pif", "a.jar"):
                with self.assertRaises(FileSecurityError) as ctx:
                    svc.upload_file(project_id="proj-1", filename=bad_ext, content_base64=payload)
                self.assertEqual(ctx.exception.code, "UNSAFE_FILE_TYPE", f"Should block executable {bad_ext}")

            # Same-second uploads produce unique random-hex filenames without overwriting
            u1 = svc.upload_file(project_id="proj-1", filename="note.txt", content_base64=payload)
            u2 = svc.upload_file(project_id="proj-1", filename="note.txt", content_base64=payload)
            self.assertNotEqual(u1["filename"], u2["filename"])
            self.assertTrue(Path(u1["savedPath"]).exists() and Path(u2["savedPath"]).exists())

            # Total directory quota enforced (test with small injectable cap)
            capped_svc = WorkspaceFilesService(
                svc.project_registry,
                svc.brain_dir,
                max_upload_bytes=1024,
                max_upload_dir_bytes=20,
            )
            with self.assertRaises(FileSecurityError) as ctx:
                capped_svc.upload_file(project_id="proj-1", filename="more.txt", content_base64=base64.b64encode(b"0123456789").decode("ascii"))
            self.assertEqual(ctx.exception.code, "UPLOAD_QUOTA_EXCEEDED")


if __name__ == "__main__":
    unittest.main()
