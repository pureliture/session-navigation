"""Cross-platform Chrome/Chromium binary resolution for outline-smoke CDP scripts."""
from __future__ import annotations

import os
from pathlib import Path
import shutil
import sys

MACOS_CHROME_CANDIDATES = (
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
)

LINUX_PATH_COMMANDS = (
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
)

LINUX_SYSTEM_CANDIDATES = (
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/opt/google/chrome/chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
)


def _is_executable(path: Path) -> bool:
    return path.is_file() and os.access(path, os.X_OK)


def _playwright_candidates() -> list[Path]:
    cache_roots = [
        Path.home() / ".cache" / "ms-playwright",
        Path.home() / "Library" / "Caches" / "ms-playwright",
        Path(os.environ.get("PLAYWRIGHT_BROWSERS_PATH", "")) if os.environ.get("PLAYWRIGHT_BROWSERS_PATH") else None,
    ]
    found: list[Path] = []
    for root in cache_roots:
        if not root or not root.is_dir():
            continue
        for pattern in (
            "chromium-*/chrome-linux/chrome",
            "chromium-*/chrome-linux64/chrome",
            "chromium_headless_shell-*/chrome-linux/headless_shell",
            "chromium-*/chrome-mac*/Chromium.app/Contents/MacOS/Chromium",
            "chromium_headless_shell-*/chrome-mac*/headless_shell",
        ):
            for candidate in sorted(root.glob(pattern), reverse=True):
                if _is_executable(candidate):
                    found.append(candidate)
    return found


def resolve_chrome_bin() -> str:
    """Resolve Chrome/Chromium binary path.

    Priority:
    1. CHROME_BIN environment variable
    2. Linux/PATH commands (google-chrome, chromium, chromium-browser) & system/Playwright paths
    3. macOS default Chrome/Chromium app bundle fallback
    """
    env_bin = os.environ.get("CHROME_BIN", "").strip()
    if env_bin:
        env_path = Path(env_bin).expanduser()
        if _is_executable(env_path):
            return str(env_path)
        which_env = shutil.which(env_bin)
        if which_env:
            return which_env
        raise FileNotFoundError(f"CHROME_BIN is set to {env_bin!r}, but no executable was found")

    if sys.platform == "darwin":
        for candidate in MACOS_CHROME_CANDIDATES:
            if _is_executable(Path(candidate)):
                return candidate

    for cmd in LINUX_PATH_COMMANDS:
        resolved = shutil.which(cmd)
        if resolved:
            return resolved

    for candidate in LINUX_SYSTEM_CANDIDATES:
        if _is_executable(Path(candidate)):
            return candidate

    for candidate in _playwright_candidates():
        return str(candidate)

    for candidate in MACOS_CHROME_CANDIDATES:
        if _is_executable(Path(candidate)):
            return candidate

    raise FileNotFoundError(
        "No Chrome/Chromium executable found. Set CHROME_BIN or install google-chrome/chromium."
    )


def build_headless_chrome_args(
    port: int,
    profile: Path | str,
    *,
    chrome_bin: str | None = None,
    use_mock_keychain: bool = False,
) -> list[str]:
    binary = chrome_bin or resolve_chrome_bin()
    args = [
        binary,
        "--headless=new",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
    ]
    if sys.platform.startswith("linux"):
        args.append("--disable-dev-shm-usage")
        if os.environ.get("CHROME_NO_SANDBOX", "").strip().lower() in {"1", "true", "yes"}:
            args.append("--no-sandbox")
    if use_mock_keychain:
        args.append("--use-mock-keychain")
    args.extend([
        f"--remote-debugging-port={port}",
        f"--user-data-dir={profile}",
        "--window-size=1400,1000",
        "about:blank",
    ])
    return args
