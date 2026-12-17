#!/usr/bin/env python3
"""Reproducible native Android APK build & release signing script for AGY (io.agynexus.app).

Uses local JDK 21 + Android SDK 35 direct toolchain:
  Pillow icons -> aapt2 compile -> aapt2 link -> AppConfig -> javac -> d8 -> zipalign -> apksigner sign/verify
Zero Gradle/Maven network dependency.
"""

from __future__ import annotations

import datetime
import hashlib
import json
import os
import secrets
import shutil
import subprocess
import sys
import urllib.parse
import zipfile
from pathlib import Path

from PIL import Image, ImageDraw

APP_NAME = "AGY"
PACKAGE_NAME = "io.agynexus.app"
VERSION_CODE = "7"
VERSION_NAME = "1.4.2"
MIN_SDK = "26"
TARGET_SDK = "35"
BUILD_TOOLS_VERSION = "35.0.1"
APK_FILENAME = f"{APP_NAME}-v{VERSION_NAME}.apk"

ROOT_DIR = Path(__file__).resolve().parent
RES_DIR = ROOT_DIR / "res"
JAVA_DIR = ROOT_DIR / "java"
MANIFEST_PATH = ROOT_DIR / "AndroidManifest.xml"
BUILD_DIR = ROOT_DIR / "build"
DIST_DIR = ROOT_DIR / "dist"
OUTPUT_APK = DIST_DIR / APK_FILENAME

KEYSTORE_DIR = Path(os.environ.get("AGY_KEYSTORE_DIR", str(ROOT_DIR / ".keystore")))
KEYSTORE_PATH = KEYSTORE_DIR / "android-release.jks"
KEYSTORE_META_PATH = KEYSTORE_DIR / "android-keystore.json"

MIPMAP_DENSITIES = {
    "mipmap-mdpi": 48,
    "mipmap-hdpi": 72,
    "mipmap-xhdpi": 96,
    "mipmap-xxhdpi": 144,
    "mipmap-xxxhdpi": 192,
}


def find_toolchain() -> dict[str, Path]:
    jdk_home = Path(os.environ.get("JAVA_HOME", r"C:\Program Files\Java\jdk-21"))
    if not (jdk_home / "bin" / "javac.exe").exists():
        jdk_home = Path(r"C:\Program Files\Java\jdk-21")

    sdk_root = Path(
        os.environ.get("ANDROID_SDK_ROOT")
        or os.environ.get("ANDROID_HOME")
        or (Path.home() / "AppData" / "Local" / "Android" / "Sdk")
    )

    build_tools = sdk_root / "build-tools" / BUILD_TOOLS_VERSION
    android_jar = sdk_root / "platforms" / f"android-{TARGET_SDK}" / "android.jar"

    tools = {
        "jdk_home": jdk_home,
        "javac": jdk_home / "bin" / "javac.exe",
        "keytool": jdk_home / "bin" / "keytool.exe",
        "android_jar": android_jar,
        "aapt2": build_tools / "aapt2.exe",
        "d8": build_tools / "d8.bat",
        "zipalign": build_tools / "zipalign.exe",
        "apksigner": build_tools / "apksigner.bat",
    }

    missing = [f"{k}: {v}" for k, v in tools.items() if not v.exists()]
    if missing:
        raise FileNotFoundError("Missing required toolchain paths:\n  " + "\n  ".join(missing))
    return tools


def tool_env(tools: dict[str, Path], extra: dict[str, str] | None = None) -> dict[str, str]:
    env = os.environ.copy()
    env["JAVA_HOME"] = str(tools["jdk_home"])
    jdk_bin = str(tools["jdk_home"] / "bin")
    env["PATH"] = f"{jdk_bin}{os.pathsep}{env.get('PATH', '')}"
    if extra:
        env.update(extra)
    return env


def run_step(
    label: str,
    cmd: list[str],
    env: dict[str, str],
    capture: bool = False,
) -> subprocess.CompletedProcess[str]:
    print(f"==> {label}")
    result = subprocess.run(
        cmd,
        cwd=str(ROOT_DIR),
        env=env,
        text=True,
        encoding="utf-8",
        errors="replace",
        capture_output=capture,
    )
    if result.returncode != 0:
        if capture:
            if result.stdout:
                print(result.stdout)
            if result.stderr:
                print(result.stderr, file=sys.stderr)
        raise RuntimeError(f"Step failed ({result.returncode}): {label}")
    return result


def render_master_icon(round_mask: bool) -> Image.Image:
    """Render 1024x1024 supersampled brand icon matching server/public/icons/icon.svg."""
    size = 1024
    scale = size / 512.0
    charcoal = (0x1C, 0x19, 0x17, 255)
    ivory = (0xF7, 0xF5, 0xF0, 255)
    terracotta = (0xC2, 0x59, 0x34, 255)

    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    if round_mask:
        draw.ellipse((0, 0, size - 1, size - 1), fill=charcoal)
    else:
        radius = round(116 * scale)
        draw.rounded_rectangle((0, 0, size - 1, size - 1), radius=radius, fill=charcoal)

    def pt(x: float, y: float) -> tuple[float, float]:
        return (x * scale, y * scale)

    # Crisp geometric "A" outer silhouette
    a_outer = [
        pt(256, 116),
        pt(364, 382),
        pt(316, 382),
        pt(292, 318),
        pt(220, 318),
        pt(196, 382),
        pt(148, 382),
    ]
    draw.polygon(a_outer, fill=ivory)

    # Inner triangular counter punched with matte charcoal
    a_inner = [
        pt(256, 196),
        pt(234, 274),
        pt(278, 274),
    ]
    draw.polygon(a_inner, fill=charcoal)

    # Signature terracotta accent dot
    cx, cy = pt(366, 146)
    r = 24 * scale
    draw.ellipse((cx - r, cy - r, cx + r, cy + r), fill=terracotta)

    return img


def generate_mipmap_icons() -> None:
    print("==> Generating high-DPI mipmap PNG launcher icons")
    master_square = render_master_icon(round_mask=False)
    master_round = render_master_icon(round_mask=True)

    for folder, px in MIPMAP_DENSITIES.items():
        out_dir = RES_DIR / folder
        out_dir.mkdir(parents=True, exist_ok=True)
        sq = master_square.resize((px, px), Image.Resampling.LANCZOS)
        rd = master_round.resize((px, px), Image.Resampling.LANCZOS)
        sq.save(out_dir / "ic_launcher.png", format="PNG", optimize=True)
        rd.save(out_dir / "ic_launcher_round.png", format="PNG", optimize=True)


def ensure_release_keystore(tools: dict[str, Path]) -> dict[str, str]:
    """Create or load persistent 2048-bit RSA release keystore in local gitignored .keystore."""
    KEYSTORE_DIR.mkdir(parents=True, exist_ok=True)

    if KEYSTORE_PATH.exists() and KEYSTORE_META_PATH.exists():
        meta = json.loads(KEYSTORE_META_PATH.read_text(encoding="utf-8"))
        print(f"==> Reusing existing release keystore at {KEYSTORE_PATH}")
        return meta

    if KEYSTORE_PATH.exists() and not KEYSTORE_META_PATH.exists():
        raise RuntimeError(
            f"Keystore {KEYSTORE_PATH} exists without metadata {KEYSTORE_META_PATH}; "
            "refusing to overwrite existing signing key."
        )

    print(f"==> Generating new 2048-bit RSA release keystore at {KEYSTORE_PATH}")
    password = secrets.token_urlsafe(24)
    alias = "agy-release"
    dname = os.environ.get(
        "AGY_KEYSTORE_DN",
        "CN=AGY Nexus, OU=Mobile, O=AGY Nexus, L=City, ST=State, C=US",
    )

    env = tool_env(
        tools,
        extra={
            "AGY_KS_PASS": password,
            "AGY_KEY_PASS": password,
        },
    )

    run_step(
        "keytool -genkeypair (2048-bit RSA, PKCS12)",
        [
            str(tools["keytool"]),
            "-genkeypair",
            "-v",
            "-keystore",
            str(KEYSTORE_PATH),
            "-storetype",
            "PKCS12",
            "-alias",
            alias,
            "-keyalg",
            "RSA",
            "-keysize",
            "2048",
            "-sigalg",
            "SHA256withRSA",
            "-validity",
            "10000",
            "-dname",
            dname,
            "-storepass:env",
            "AGY_KS_PASS",
            "-keypass:env",
            "AGY_KEY_PASS",
        ],
        env=env,
        capture=True,
    )

    meta = {
        "keystore_path": str(KEYSTORE_PATH),
        "alias": alias,
        "store_type": "PKCS12",
        "key_alg": "RSA",
        "key_size": 2048,
        "validity_days": 10000,
        "dname": dname,
        "store_password": password,
        "key_password": password,
        "created_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    }
    KEYSTORE_META_PATH.write_text(json.dumps(meta, indent=2), encoding="utf-8")
    return meta


def generate_app_config(gen_dir: Path) -> None:
    raw_url = (os.environ.get("AGY_APP_URL") or "https://agy.example.com/").strip()
    parsed = urllib.parse.urlparse(raw_url)
    if parsed.scheme != "https" or not parsed.hostname:
        raise ValueError(f"AGY_APP_URL must be an https:// URL with valid host, got: {raw_url}")
    clean_url = f"https://{parsed.hostname}/"
    host = parsed.hostname

    cfg_path = gen_dir / "io" / "agynexus" / "app" / "AppConfig.java"
    cfg_path.parent.mkdir(parents=True, exist_ok=True)
    cfg_path.write_text(
        "package io.agynexus.app;\n\n"
        "final class AppConfig {\n"
        f"    static final String APP_URL = \"{clean_url}\";\n"
        f"    static final String ALLOWED_HOST = \"{host}\";\n"
        "}\n",
        encoding="utf-8",
    )
    print(f"==> Generated AppConfig.java for host: {host}")


def build_and_sign() -> None:
    tools = find_toolchain()
    generate_mipmap_icons()
    ks_meta = ensure_release_keystore(tools)

    if BUILD_DIR.exists():
        shutil.rmtree(BUILD_DIR)
    gen_dir = BUILD_DIR / "gen"
    classes_dir = BUILD_DIR / "classes"
    dex_dir = BUILD_DIR / "dex"
    for directory in (gen_dir, classes_dir, dex_dir, DIST_DIR):
        directory.mkdir(parents=True, exist_ok=True)
    generate_app_config(gen_dir)

    compiled_res = BUILD_DIR / "compiled_res.zip"
    unsigned_unaligned = BUILD_DIR / "unsigned-unaligned.apk"
    unsigned_aligned = BUILD_DIR / "unsigned-aligned.apk"

    base_env = tool_env(tools)

    # 1. Compile resources
    run_step(
        "aapt2 compile resources",
        [
            str(tools["aapt2"]),
            "compile",
            "--dir",
            str(RES_DIR),
            "-o",
            str(compiled_res),
        ],
        env=base_env,
    )

    # 2. Link resources & manifest
    run_step(
        "aapt2 link manifest and resources",
        [
            str(tools["aapt2"]),
            "link",
            "-I",
            str(tools["android_jar"]),
            "--manifest",
            str(MANIFEST_PATH),
            "--java",
            str(gen_dir),
            "--min-sdk-version",
            MIN_SDK,
            "--target-sdk-version",
            TARGET_SDK,
            "--version-code",
            VERSION_CODE,
            "--version-name",
            VERSION_NAME,
            "--auto-add-overlay",
            "-o",
            str(unsigned_unaligned),
            str(compiled_res),
        ],
        env=base_env,
    )

    # 3. Compile Java sources
    java_files = sorted(
        [str(p) for p in JAVA_DIR.rglob("*.java")]
        + [str(p) for p in gen_dir.rglob("*.java")]
    )
    if not java_files:
        raise RuntimeError("No Java source files found to compile.")

    run_step(
        f"javac --release 11 ({len(java_files)} source files)",
        [
            str(tools["javac"]),
            "--release",
            "11",
            "-encoding",
            "UTF-8",
            "-Xlint:all",
            "-Xlint:-deprecation",
            "-classpath",
            str(tools["android_jar"]),
            "-d",
            str(classes_dir),
            *java_files,
        ],
        env=base_env,
    )

    # 4. Dex bytecode via d8
    class_files = sorted(str(p) for p in classes_dir.rglob("*.class"))
    if not class_files:
        raise RuntimeError("No compiled .class files found for d8.")

    run_step(
        f"d8 --release ({len(class_files)} class files)",
        [
            str(tools["d8"]),
            "--release",
            "--min-api",
            MIN_SDK,
            "--lib",
            str(tools["android_jar"]),
            "--output",
            str(dex_dir),
            *class_files,
        ],
        env=base_env,
    )

    # 5. Package classes*.dex into APK
    dex_files = sorted(dex_dir.glob("classes*.dex"))
    if not dex_files:
        raise RuntimeError("d8 produced no classes.dex output.")

    print(f"==> Packaging {len(dex_files)} dex file(s) into APK")
    with zipfile.ZipFile(unsigned_unaligned, "a", compression=zipfile.ZIP_DEFLATED) as apk_zip:
        for dex in dex_files:
            apk_zip.write(dex, arcname=dex.name)

    # 6. Align APK on 4-byte boundaries (required before apksigner v2/v3)
    run_step(
        "zipalign -p -f 4",
        [
            str(tools["zipalign"]),
            "-p",
            "-f",
            "4",
            str(unsigned_unaligned),
            str(unsigned_aligned),
        ],
        env=base_env,
    )

    # 7. Sign APK with v1 + v2 + v3 schemes (passwords passed exclusively via env)
    sign_env = tool_env(
        tools,
        extra={
            "AGY_KS_PASS": ks_meta["store_password"],
            "AGY_KEY_PASS": ks_meta["key_password"],
        },
    )
    run_step(
        "apksigner sign (v1 + v2 + v3)",
        [
            str(tools["apksigner"]),
            "sign",
            "--ks",
            ks_meta["keystore_path"],
            "--ks-key-alias",
            ks_meta["alias"],
            "--ks-pass",
            "env:AGY_KS_PASS",
            "--key-pass",
            "env:AGY_KEY_PASS",
            "--v1-signing-enabled",
            "true",
            "--v2-signing-enabled",
            "true",
            "--v3-signing-enabled",
            "true",
            "--out",
            str(OUTPUT_APK),
            str(unsigned_aligned),
        ],
        env=sign_env,
    )

    # 8. Verify signature
    verify_res = run_step(
        "apksigner verify --verbose --print-certs",
        [
            str(tools["apksigner"]),
            "verify",
            "--verbose",
            "--print-certs",
            str(OUTPUT_APK),
        ],
        env=base_env,
        capture=True,
    )
    print(verify_res.stdout.strip())

    # 9. Verify APK badging metadata
    badging_res = run_step(
        "aapt2 dump badging",
        [
            str(tools["aapt2"]),
            "dump",
            "badging",
            str(OUTPUT_APK),
        ],
        env=base_env,
        capture=True,
    )

    badging_lines = badging_res.stdout.splitlines()
    for line in badging_lines:
        if line.startswith((
            "package:",
            "sdkVersion:",
            "minSdkVersion:",
            "targetSdkVersion:",
            "application-label:",
            "launchable-activity:",
            "uses-permission:",
        )):
            print(line)

    apk_bytes = OUTPUT_APK.read_bytes()
    apk_sha256 = hashlib.sha256(apk_bytes).hexdigest()
    size_bytes = len(apk_bytes)
    size_kb = size_bytes / 1024.0

    print("\n=== BUILD SUCCEEDED ===")
    print(f"APK Path   : {OUTPUT_APK}")
    print(f"APK Size   : {size_bytes:,} bytes ({size_kb:.1f} KB)")
    print(f"APK SHA256 : {apk_sha256}")


if __name__ == "__main__":
    build_and_sign()
