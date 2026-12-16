#!/usr/bin/env python3
"""Synthetic Browser CDP E2E regression suite for SessionNavPanel.

Runs against an isolated synthetic Paseo daemon + real Paseo Web UI + headless
Chromium CDP without touching ~/.hermes, ~/.paseo, or any real user data.

Scenarios covered:
1. follow_selection: switching between synthetic sessions updates active outline
   and navigator header without unexpected scrollTo regressions.
2. search_filter_focus: opening filter search, typing a query preserves input
   focus/value, narrows outline rows, and clearing restores full rows.
3. hide_unhide_and_batch: single tool-row hide/unhide and tool-group batch
   hide/unhide update UI state and persist across refresh.
4. empty_session_recovery: switching to an empty session renders cleanly without
   stuck loading, and switching back restores the populated session outline.

Run:
    uv run --with websockets python tools/outline-smoke/panel_e2e.py
"""
from __future__ import annotations

import asyncio
import base64
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import sqlite3
import subprocess
import tempfile
import time
import urllib.request

import websockets

from chrome_bin import build_headless_chrome_args


def _pick_free_port(env_var: str) -> int:
    override = os.environ.get(env_var, "").strip()
    if override:
        return int(override)
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


ROOT = Path("/tmp/sn-panel-e2e")
RESULTS = Path("/tmp/sn-panel-e2e-results")
PASEO_HOME = ROOT / "home"
FAKEHOME = ROOT / "fakehome"
CHROME_PROFILE = ROOT / "chrome-profile"
PLUGIN = Path(__file__).resolve().parents[2] / "paseo-plugin"

LISTEN_ADDR = "127.0.0.1:0"
BASE_URL = "http://127.0.0.1:0/"
CDP_PORT = 0


def _init_runtime_env() -> None:
    global ROOT, RESULTS, PASEO_HOME, FAKEHOME, CHROME_PROFILE, LISTEN_ADDR, BASE_URL, CDP_PORT
    ROOT = Path(tempfile.mkdtemp(prefix="sn-panel-e2e-"))
    results_override = os.environ.get("SN_PANEL_E2E_RESULTS", "").strip()
    RESULTS = Path(results_override) if results_override else Path(tempfile.mkdtemp(prefix="sn-panel-e2e-results-"))
    PASEO_HOME = ROOT / "home"
    FAKEHOME = ROOT / "fakehome"
    CHROME_PROFILE = ROOT / "chrome-profile"
    daemon_port = _pick_free_port("SN_PANEL_E2E_DAEMON_PORT")
    cdp_override = os.environ.get("SN_PANEL_E2E_CDP_PORT", "").strip()
    CDP_PORT = _pick_free_port("SN_PANEL_E2E_CDP_PORT")
    if CDP_PORT == daemon_port:
        if cdp_override:
            raise ValueError(f"SN_PANEL_E2E_CDP_PORT ({CDP_PORT}) must differ from daemon port ({daemon_port})")
        while CDP_PORT == daemon_port:
            CDP_PORT = _pick_free_port("SN_PANEL_E2E_CDP_PORT")
    LISTEN_ADDR = f"127.0.0.1:{daemon_port}"
    BASE_URL = f"http://{LISTEN_ADDR}/"

WORKSPACE_ID = "wks_e2e0000000000001"
PROJECT_ID = "prj_e2e0000000000001"
AGENT_A_ID = "22222222-2222-4222-8222-222222222201"
AGENT_B_ID = "22222222-2222-4222-8222-222222222202"
AGENT_EMPTY_ID = "22222222-2222-4222-8222-222222222203"
SESS_A_ID = "sess-e2e-a"
SESS_B_ID = "sess-e2e-b"
SESS_EMPTY_ID = "sess-e2e-empty"
TITLE_A = "E2E Session A"
TITLE_B = "E2E Session B"
TITLE_EMPTY = "E2E Empty Session"


def sandbox_cwd() -> str:
    return str(FAKEHOME / "workspace")


def project_dir_key() -> str:
    return "-".join(Path(sandbox_cwd()).parts[1:])


def seed_hermes_db() -> None:
    db = FAKEHOME / ".hermes" / "state.db"
    db.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(db)
    try:
        conn.executescript(
            """
            CREATE TABLE sessions (
              id TEXT PRIMARY KEY, source TEXT, created_source TEXT, model_config TEXT,
              parent_session_id TEXT, started_at REAL, ended_at REAL, end_reason TEXT,
              model TEXT, title TEXT);
            CREATE TABLE messages (
              id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL,
              content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT,
              codex_message_items TEXT, api_content TEXT, active INTEGER NOT NULL DEFAULT 1,
              compacted INTEGER NOT NULL DEFAULT 0, _compressed_summary INTEGER NOT NULL DEFAULT 0,
              timestamp REAL);
            """
        )
        now = 1764000000.0

        # Session A: prompts, assistant replies, standalone tool call, and a 3-call tool group
        conn.execute(
            "INSERT INTO sessions (id, source, created_source, model_config, parent_session_id, started_at, ended_at, end_reason, model, title) "
            "VALUES (?, 'local', 'acp', '{}', NULL, ?, NULL, NULL, 'gpt-4o-mini', ?)",
            (SESS_A_ID, now - 300, TITLE_A),
        )
        t = now - 300
        # Turn 1: NeedleAlpha + standalone tool call
        conn.execute(
            "INSERT INTO messages (session_id, role, content, _compressed_summary, timestamp) VALUES (?, 'user', ?, 0, ?)",
            (SESS_A_ID, "NeedleAlpha user request: inspect config and summarize.", t),
        )
        t += 1
        solo_call = [{"id": "call_e2e_solo", "type": "function", "function": {"name": "read_file", "arguments": json.dumps({"path": "/tmp/alpha.txt"})}}]
        conn.execute(
            "INSERT INTO messages (session_id, role, content, tool_calls, _compressed_summary, timestamp) VALUES (?, 'assistant', '', ?, 0, ?)",
            (SESS_A_ID, json.dumps(solo_call), t),
        )
        t += 1
        conn.execute(
            "INSERT INTO messages (session_id, role, content, tool_call_id, tool_name, _compressed_summary, timestamp) VALUES (?, 'tool', ?, 'call_e2e_solo', 'read_file', 0, ?)",
            (SESS_A_ID, "Solo tool output payload for NeedleAlpha " + ("x" * 260), t),
        )
        t += 1
        conn.execute(
            "INSERT INTO messages (session_id, role, content, _compressed_summary, timestamp) VALUES (?, 'assistant', ?, 0, ?)",
            (SESS_A_ID, "NeedleAlpha assistant answer after solo read.", t),
        )
        t += 1

        # Turn 2: NeedleBeta + 3 consecutive tool calls (forms a tool group)
        conn.execute(
            "INSERT INTO messages (session_id, role, content, _compressed_summary, timestamp) VALUES (?, 'user', ?, 0, ?)",
            (SESS_A_ID, "NeedleBeta user request: batch inspect three modules.", t),
        )
        t += 1
        group_calls = [
            {"id": f"call_e2e_grp_{i}", "type": "function", "function": {"name": "read_file", "arguments": json.dumps({"path": f"/tmp/beta_{i}.txt"})}}
            for i in range(1, 4)
        ]
        conn.execute(
            "INSERT INTO messages (session_id, role, content, tool_calls, _compressed_summary, timestamp) VALUES (?, 'assistant', '', ?, 0, ?)",
            (SESS_A_ID, json.dumps(group_calls), t),
        )
        t += 1
        for i in range(1, 4):
            conn.execute(
                "INSERT INTO messages (session_id, role, content, tool_call_id, tool_name, _compressed_summary, timestamp) VALUES (?, 'tool', ?, ?, 'read_file', 0, ?)",
                (SESS_A_ID, f"Group tool output {i} for NeedleBeta " + ("y" * 280), f"call_e2e_grp_{i}", t),
            )
            t += 1
        conn.execute(
            "INSERT INTO messages (session_id, role, content, _compressed_summary, timestamp) VALUES (?, 'assistant', ?, 0, ?)",
            (SESS_A_ID, "NeedleBeta assistant summary after group inspection.", t),
        )
        t += 1

        # Turn 3: NeedleGamma
        conn.execute(
            "INSERT INTO messages (session_id, role, content, _compressed_summary, timestamp) VALUES (?, 'user', ?, 0, ?)",
            (SESS_A_ID, "NeedleGamma final prompt for verification.", t),
        )
        t += 1
        conn.execute(
            "INSERT INTO messages (session_id, role, content, _compressed_summary, timestamp) VALUES (?, 'assistant', ?, 0, ?)",
            (SESS_A_ID, "NeedleGamma final reply.", t),
        )

        # Session B: distinct BravoMarker turns
        conn.execute(
            "INSERT INTO sessions (id, source, created_source, model_config, parent_session_id, started_at, ended_at, end_reason, model, title) "
            "VALUES (?, 'local', 'acp', '{}', NULL, ?, NULL, NULL, 'gpt-4o-mini', ?)",
            (SESS_B_ID, now - 200, TITLE_B),
        )
        for i in range(6):
            conn.execute(
                "INSERT INTO messages (session_id, role, content, _compressed_summary, timestamp) VALUES (?, 'user', ?, 0, ?)",
                (SESS_B_ID, f"BravoMarker prompt {i:02d}: synthetic session B turn.", now - 200 + i * 2),
            )
            conn.execute(
                "INSERT INTO messages (session_id, role, content, _compressed_summary, timestamp) VALUES (?, 'assistant', ?, 0, ?)",
                (SESS_B_ID, f"BravoMarker reply {i:02d}: synthetic session B response.", now - 200 + i * 2 + 1),
            )

        # Session Empty: registered session with 0 messages
        conn.execute(
            "INSERT INTO sessions (id, source, created_source, model_config, parent_session_id, started_at, ended_at, end_reason, model, title) "
            "VALUES (?, 'local', 'acp', '{}', NULL, ?, NULL, NULL, 'gpt-4o-mini', ?)",
            (SESS_EMPTY_ID, now - 100, TITLE_EMPTY),
        )
        conn.commit()
    finally:
        conn.close()


def seed_paseo_home() -> None:
    Path(sandbox_cwd()).mkdir(parents=True, exist_ok=True)
    PASEO_HOME.mkdir(parents=True, exist_ok=True)
    (FAKEHOME / ".hermes").mkdir(parents=True, exist_ok=True)
    plugins_dir = FAKEHOME / ".hermes" / "plugins"
    plugins_dir.mkdir(parents=True, exist_ok=True)
    hermes_plugin_vendor_src = Path(__file__).resolve().parents[2] / "hermes-plugin" / "vendor"
    hermes_plugin_vendor_dst = plugins_dir / "session-navigation" / "vendor"
    if hermes_plugin_vendor_src.is_dir() and not hermes_plugin_vendor_dst.exists():
        shutil.copytree(hermes_plugin_vendor_src, hermes_plugin_vendor_dst)
    (FAKEHOME / ".hermes" / ".env").write_text("OPENAI_API_KEY=sandbox-dummy-nonsecret\n", encoding="utf-8")
    (FAKEHOME / ".hermes" / "config.yaml").write_text(
        "model:\n  provider: openai\n  default: gpt-4o-mini\n"
        "plugins:\n  entries:\n    session-navigation:\n      settings:\n        enabled: true\n",
        encoding="utf-8",
    )
    wrapper = FAKEHOME / ".hermes" / "dummy_acp.sh"
    wrapper.write_text("#!/bin/sh\nsleep 1\n", encoding="utf-8")
    os.chmod(wrapper, 0o700)
    config = {
        "version": 1,
        "daemon": {
            "listen": LISTEN_ADDR,
            "cors": {"allowedOrigins": ["https://app.paseo.sh"]},
            "relay": {"enabled": False},
        },
        "app": {"baseUrl": "https://app.paseo.sh"},
        "pluginsEnabled": True,
        "plugins": {"paseo-plugin": {"source": "directory", "path": str(PLUGIN), "enabled": True}},
        "agents": {
            "providers": {
                "hermes-default": {
                    "extends": "acp",
                    "label": "Hermes (default)",
                    "description": "Sandbox Hermes ACP provider",
                    "command": [str(wrapper)],
                    "env": {
                        "HERMES_HOME": str(FAKEHOME / ".hermes"),
                        "HERMES_PROFILE": "default",
                        "OPENAI_API_KEY": "sandbox-dummy-nonsecret",
                    },
                }
            }
        },
    }
    (PASEO_HOME / "config.json").write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")
    projects = PASEO_HOME / "projects"
    projects.mkdir(parents=True, exist_ok=True)
    iso = "2026-11-27T08:00:00.000Z"
    (projects / "projects.json").write_text(
        json.dumps(
            [{
                "projectId": PROJECT_ID, "rootPath": sandbox_cwd(), "kind": "non_git",
                "displayName": "SandboxE2E", "projectKey": f"local:{sandbox_cwd()}",
                "customName": None, "customIconRevision": None,
                "createdAt": iso, "updatedAt": iso, "archivedAt": None,
            }], indent=2,
        ) + "\n", encoding="utf-8"
    )
    (projects / "workspaces.json").write_text(
        json.dumps(
            [{
                "workspaceId": WORKSPACE_ID, "projectId": PROJECT_ID, "cwd": sandbox_cwd(),
                "kind": "directory", "displayName": "SandboxE2EWorkspace", "title": "Sandbox Panel E2E",
                "branch": None, "worktreeRoot": None, "baseBranch": None,
                "isPaseoOwnedWorktree": False, "mainRepoRoot": None,
                "createdAt": iso, "updatedAt": iso, "archivedAt": None,
                "autoArchivedChangeRequestUrl": None, "pinnedAt": None, "metadata": {}, "background": False,
            }], indent=2,
        ) + "\n", encoding="utf-8"
    )
    agents_dir = PASEO_HOME / "agents" / project_dir_key()
    agents_dir.mkdir(parents=True, exist_ok=True)
    for agent_id, sess_id, title, ts in (
        (AGENT_EMPTY_ID, SESS_EMPTY_ID, TITLE_EMPTY, "2026-11-27T07:58:00.000Z"),
        (AGENT_B_ID, SESS_B_ID, TITLE_B, "2026-11-27T07:59:00.000Z"),
        (AGENT_A_ID, SESS_A_ID, TITLE_A, "2026-11-27T08:00:00.000Z"),
    ):
        rec = {
            "id": agent_id, "provider": "hermes-default", "cwd": sandbox_cwd(), "workspaceId": WORKSPACE_ID,
            "createdAt": ts, "updatedAt": ts, "lastActivityAt": ts, "lastUserMessageAt": ts,
            "title": title, "labels": {}, "metadata": {}, "lastStatus": "idle",
            "resumeOnStartup": False, "lastModeId": "accept_edits",
            "config": {"modeId": "accept_edits", "model": "gpt-4o-mini"},
            "runtimeInfo": {"provider": "hermes-default", "sessionId": sess_id, "model": "gpt-4o-mini", "modeId": "accept_edits"},
            "persistence": {
                "provider": "hermes-default", "sessionId": sess_id, "nativeHandle": sess_id,
                "metadata": {"provider": "acp", "profile": "default", "cwd": sandbox_cwd(), "title": title},
            },
            "requiresAttention": False, "internal": False,
        }
        (agents_dir / f"{agent_id}.json").write_text(json.dumps(rec, indent=2) + "\n", encoding="utf-8")


def health_ok() -> bool:
    try:
        with urllib.request.urlopen(f"{BASE_URL}api/health", timeout=1) as resp:
            return resp.status == 200
    except Exception:
        return False


def start_daemon():
    env = os.environ.copy()
    env["HOME"] = str(FAKEHOME)
    env["PASEO_HOME"] = str(PASEO_HOME)
    env["PASEO_WEB_UI_ENABLED"] = "true"
    env["SESSION_NAVIGATION_STATE_PATH"] = str(PASEO_HOME / "nav-state" / "state.sqlite3")
    (PASEO_HOME / "nav-state").mkdir(parents=True, exist_ok=True)
    log_fp = open(PASEO_HOME / "daemon-stdout.log", "w", encoding="utf-8")
    proc = None
    try:
        proc = subprocess.Popen(
            ["paseo", "daemon", "run", "--home", str(PASEO_HOME)],
            env=env, stdout=log_fp, stderr=subprocess.STDOUT, start_new_session=True,
        )
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                raise RuntimeError(
                    f"daemon exited ({proc.returncode}): "
                    f"{(PASEO_HOME / 'daemon-stdout.log').read_text(errors='replace')[-2000:]}"
                )
            text = ""
            for name in ("daemon.log", "daemon-stdout.log"):
                fp = PASEO_HOME / name
                if fp.is_file():
                    text += fp.read_text(errors="replace")
            plugin_loaded = any(
                '"pluginId":"paseo-plugin"' in line and ('"msg":"Loaded plugin"' in line or "Plugin ready" in line)
                for line in text.splitlines()
            )
            if "Agent registry loaded" in text and "Server listening" in text and plugin_loaded and health_ok():
                return proc, log_fp, env
            time.sleep(0.25)
        raise RuntimeError("sandbox daemon did not become healthy")
    except BaseException:
        kill_proc(proc)
        log_fp.close()
        raise


def start_chrome():
    CHROME_PROFILE.mkdir(parents=True, exist_ok=True)
    proc = None
    try:
        proc = subprocess.Popen(
            build_headless_chrome_args(CDP_PORT, CHROME_PROFILE),
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True,
        )
        for _ in range(100):
            if proc.poll() is not None:
                raise RuntimeError(f"Chrome exited early ({proc.returncode})")
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{CDP_PORT}/json/version", timeout=1) as resp:
                    return proc, json.load(resp)
            except Exception:
                time.sleep(0.1)
        raise RuntimeError("Chrome CDP did not start")
    except BaseException:
        kill_proc(proc)
        raise


def kill_proc(proc: subprocess.Popen | None) -> None:
    if not proc or proc.poll() is not None:
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except OSError:
        proc.terminate()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            proc.kill()


class CDP:
    def __init__(self, ws):
        self.ws = ws
        self.num = 0

    async def call(self, method, **params):
        self.num += 1
        cid = self.num
        await self.ws.send(json.dumps({"id": cid, "method": method, "params": params}))
        while True:
            msg = json.loads(await self.ws.recv())
            if msg.get("id") == cid:
                if "error" in msg:
                    raise RuntimeError(str(msg["error"]))
                return msg.get("result", {})

    async def js(self, expr):
        res = await self.call("Runtime.evaluate", expression=expr, returnByValue=True, awaitPromise=True)
        if "exceptionDetails" in res:
            raise RuntimeError(str(res["exceptionDetails"]))
        return res.get("result", {}).get("value")

    async def shot(self, path: Path):
        res = await self.call("Page.captureScreenshot", format="png", fromSurface=True)
        path.write_bytes(base64.b64decode(res["data"]))


FIND_SCROLLER = """(() => {
  const row = document.querySelector('[aria-label="User prompt"], [aria-label="Agent response"], [aria-label^="Tool group:"]');
  if (row) {
    let cur = row.parentElement;
    while (cur && cur !== document.body) {
      const r = cur.getBoundingClientRect();
      if (r.width > 120 && r.height > 100 && /(auto|scroll)/.test(getComputedStyle(cur).overflowY)) return cur;
      cur = cur.parentElement;
    }
  }
  const btn = document.querySelector('[aria-label="Refresh outline"]');
  if (!btn) return null;
  let root = btn;
  for (let i = 0; i < 12 && root.parentElement; i++) {
    root = root.parentElement;
    const found = Array.from(root.querySelectorAll('*')).find(el =>
      el.clientHeight > 100 && /(auto|scroll)/.test(getComputedStyle(el).overflowY));
    if (found) return found;
  }
  return null;
})()"""

FIND_PANEL = """(() => {
  const btn = document.querySelector('[aria-label="Refresh outline"]');
  const s = """ + FIND_SCROLLER + """;
  let cur = btn || s;
  if (!cur) return null;
  for (let i = 0; i < 8 && cur.parentElement; i++) {
    cur = cur.parentElement;
    const r = cur.getBoundingClientRect();
    if (r.width >= 200 && r.height >= 200) return cur;
  }
  return cur;
})()"""

OUTLINE_ROWS_TEXT = """(() => {
  const panel = """ + FIND_PANEL + """;
  if (!panel) return "";
  const rows = panel.querySelectorAll('[aria-label="User prompt"], [aria-label="Agent response"], [aria-label^="Tool group:"]');
  return Array.from(rows).map(el => el.textContent || "").join("\\n");
})()"""

CLICK_JS = """(el) => {
  if (!el) return false;
  el.scrollIntoView({block: 'nearest'});
  for (const t of ['pointerdown', 'mousedown', 'mouseup', 'click']) {
    el.dispatchEvent(new MouseEvent(t, {bubbles: true, cancelable: true, view: window}));
  }
  return true;
}"""


async def wait_for(cdp: CDP, expr: str, timeout: float = 15.0, interval: float = 0.2):
    end = time.monotonic() + timeout
    last = None
    while time.monotonic() < end:
        last = await cdp.js(expr)
        if last:
            return last
        await asyncio.sleep(interval)
    return last


async def click_box(cdp: CDP, js_find_expr: str) -> dict:
    box = await cdp.js(f"""(() => {{
      const el = {js_find_expr};
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return {{x: r.left + r.width / 2, y: r.top + r.height / 2, label: el.getAttribute('aria-label') || (el.textContent || '').trim().slice(0, 50)}};
    }})()""")
    if not box:
        return {"clicked": False}
    for kind in ("mousePressed", "mouseReleased"):
        await cdp.call("Input.dispatchMouseEvent", type=kind, x=box["x"], y=box["y"], button="left", clickCount=1)
    return {"clicked": True, **box}


async def allow_plugin_if_prompted(cdp: CDP) -> bool:
    clicked = False
    for _ in range(3):
        is_modal = await cdp.js("Boolean(document.body && /Allow plugin in this app|플러그인.*허용/i.test(document.body.innerText))")
        if not is_modal:
            break
        res = await click_box(
            cdp,
            "Array.from(document.querySelectorAll('button,[role=button]')).find(e => /^(Allow|허용)$/i.test((e.textContent || '').trim()))",
        )
        if res.get("clicked"):
            clicked = True
            await asyncio.sleep(1.0)
        else:
            break
    return clicked


async def switch_navigator_agent(cdp: CDP, title: str) -> bool:
    opened = await click_box(cdp, 'document.querySelector(\'[aria-label="Choose navigator agent"]\')')
    if not opened.get("clicked"):
        return False
    nav_expr = f"Array.from(document.querySelectorAll('[aria-label=\"Navigate {title}\"]')).find(e => e.getBoundingClientRect().width > 0)"
    found = await wait_for(cdp, f"!!({nav_expr})", 5.0, 0.1)
    if not found:
        return False
    clicked = await click_box(cdp, nav_expr)
    return bool(clicked.get("clicked"))


async def setup_panel(cdp: CDP, server_id: str, report: dict) -> bool:
    await cdp.call("Page.navigate", url=BASE_URL)
    await wait_for(cdp, "document.body && (document.body.innerText.includes('Sandbox Panel E2E') || Array.from(document.querySelectorAll('button,[role=button]')).some(e=>/연결|Connect/i.test(e.textContent.trim())))", 15)
    connected = await cdp.js(f"({CLICK_JS})(Array.from(document.querySelectorAll('button,[role=button]')).find(e=>/연결|Connect/i.test(e.textContent.trim())))")
    if connected:
        await asyncio.sleep(1.0)

    # Wait for the plugin trust prompt (paseo plugin bundle may take a few seconds to load)
    plugin_allowed = False
    for _ in range(30):
        if await allow_plugin_if_prompted(cdp):
            plugin_allowed = True
            await asyncio.sleep(1.5)
            break
        await asyncio.sleep(0.4)

    ws_url = f"{BASE_URL}h/{server_id}/workspace/{WORKSPACE_ID}"
    await cdp.call("Page.navigate", url=ws_url)
    await wait_for(cdp, "document.body && document.body.innerText.length > 100", 15)
    if await allow_plugin_if_prompted(cdp):
        plugin_allowed = True

    # Ensure workspace is opened (retry clicking sidebar item if Paseo redirected to /new)
    for _ in range(5):
        if await cdp.js(f"document.body.innerText.includes({json.dumps(TITLE_A)})"):
            break
        box = await cdp.js("""(() => {
          const el = Array.from(document.querySelectorAll('button,[role=button]')).find(
            e => (e.getAttribute('aria-label') || e.textContent || '').trim() === 'Sandbox Panel E2E'
          );
          if (!el) return null;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return null;
          return {x: r.left + Math.min(r.width / 2, 40), y: r.top + r.height / 2};
        })()""")
        if box:
            for kind in ("mousePressed", "mouseReleased"):
                await cdp.call("Input.dispatchMouseEvent", type=kind, x=box["x"], y=box["y"], button="left", clickCount=1)
        await asyncio.sleep(0.6)
    await wait_for(cdp, f"document.body.innerText.includes({json.dumps(TITLE_A)})", 10.0)

    # Select Session A tab
    await click_box(cdp, f"Array.from(document.querySelectorAll('button,[role=button]')).find(e => (e.getAttribute('aria-label') || e.textContent || '').trim() === {json.dumps(TITLE_A)})")
    await asyncio.sleep(0.8)

    # Wait briefly for plugin trust prompt on fresh Chrome profile and accept it
    if not plugin_allowed:
        for _ in range(10):
            if await allow_plugin_if_prompted(cdp):
                plugin_allowed = True
                break
            await asyncio.sleep(0.4)
    if plugin_allowed:
        await asyncio.sleep(1.5)

    for _ in range(5):
        if await cdp.js('!!document.querySelector(\'[aria-label="Refresh outline"]\')'):
            break
        if await allow_plugin_if_prompted(cdp):
            plugin_allowed = True
            await asyncio.sleep(1.5)
        await click_box(cdp, "Array.from(document.querySelectorAll('button,[role=button]')).find(e=>/사이드 패널 열기|Open (right |Explorer )?sidebar|Open side panel/i.test((e.getAttribute('aria-label')||'')+' '+(e.getAttribute('title')||'')))")
        await asyncio.sleep(0.8)
        if not await cdp.js("Array.from(document.querySelectorAll('*')).some(e=>e.children.length===0&&e.textContent.trim()==='Session navigation')"):
            await click_box(cdp, "Array.from(document.querySelectorAll('button,[role=button]')).find(e=>{let r=e.getBoundingClientRect();return r.x>900&&r.y<80&&/새 탭|New tab/i.test((e.getAttribute('aria-label')||'')+' '+(e.getAttribute('title')||'')+' '+e.textContent)})")
            await asyncio.sleep(0.8)
        clicked_sn = await click_box(cdp, "Array.from(document.querySelectorAll('*')).filter(e=>e.children.length===0&&e.textContent.trim()==='Session navigation').at(-1)")
        await asyncio.sleep(1.2)
        if await allow_plugin_if_prompted(cdp):
            plugin_allowed = True
            await asyncio.sleep(1.5)
        if clicked_sn.get("clicked") and await wait_for(cdp, '!!document.querySelector(\'[aria-label="Refresh outline"]\')', 5.0):
            break

    ready = await wait_for(cdp, f"({OUTLINE_ROWS_TEXT}).includes('NeedleAlpha')", 15.0)
    report["setup"] = {"outlineReady": bool(ready), "pluginAllowed": plugin_allowed, "url": await cdp.js("location.href")}
    return bool(ready)


async def scenario_follow_selection(cdp: CDP) -> dict:
    # Install scrollTo probe scoped to outline scroller + overall Element.prototype.scrollTo
    await cdp.js(f"""(() => {{
      const isOutlineScroller = (el) => {{
        if (!(el instanceof Element)) return false;
        const p = {FIND_PANEL};
        if (p && (p === el || p.contains(el))) return true;
        return !!el.querySelector('[aria-label="User prompt"], [aria-label="Agent response"], [aria-label^="Tool group:"]');
      }};
      const isHiddenEl = (el) => {{
        if (!(el instanceof Element) || !el.isConnected) return true;
        const r = el.getBoundingClientRect();
        return r.width <= 0 || r.height <= 0 || el.clientHeight <= 0;
      }};
      window.__e2eScrollCalls = 0;
      window.__e2eOutlineScrollCalls = 0;
      window.__e2eHiddenOutlineScrollCalls = 0;
      const orig = Element.prototype.scrollTo;
      window.__e2eRestoreScrollTo = () => {{ Element.prototype.scrollTo = orig; }};
      Element.prototype.scrollTo = function(...args) {{
        window.__e2eScrollCalls += 1;
        if (isOutlineScroller(this)) {{
          window.__e2eOutlineScrollCalls += 1;
          if (isHiddenEl(this)) window.__e2eHiddenOutlineScrollCalls += 1;
        }}
        return orig.apply(this, args);
      }};
    }})()""")
    try:
        sw_b = await switch_navigator_agent(cdp, TITLE_B)
        b_loaded = await wait_for(
            cdp,
            f"(() => {{ const t = {OUTLINE_ROWS_TEXT}; return t.includes('BravoMarker') && !t.includes('NeedleAlpha'); }})()",
            10.0,
        )
        hdr_b = await cdp.js('document.querySelector(\'[aria-label="Choose navigator agent"]\')?.textContent?.trim() || ""')

        sw_a = await switch_navigator_agent(cdp, TITLE_A)
        a_loaded = await wait_for(
            cdp,
            f"(() => {{ const t = {OUTLINE_ROWS_TEXT}; return t.includes('NeedleAlpha') && !t.includes('BravoMarker'); }})()",
            10.0,
        )
        hdr_a = await cdp.js('document.querySelector(\'[aria-label="Choose navigator agent"]\')?.textContent?.trim() || ""')

        scroll_stats = await cdp.js("""({
          total: window.__e2eScrollCalls || 0,
          outline: window.__e2eOutlineScrollCalls || 0,
          hiddenOutline: window.__e2eHiddenOutlineScrollCalls || 0,
        })""")
        no_scroll_regression = (
            isinstance(scroll_stats, dict)
            and scroll_stats.get("hiddenOutline", 0) == 0
            and scroll_stats.get("outline", 0) <= 6
        )

        return {
            "pass": bool(
                sw_b
                and b_loaded
                and TITLE_B in hdr_b
                and sw_a
                and a_loaded
                and TITLE_A in hdr_a
                and no_scroll_regression
            ),
            "switchedToB": bool(sw_b),
            "bLoaded": bool(b_loaded),
            "headerB": hdr_b,
            "switchedToA": bool(sw_a),
            "aLoaded": bool(a_loaded),
            "headerA": hdr_a,
            "scrollToCalls": scroll_stats,
            "noScrollRegression": bool(no_scroll_regression),
        }
    finally:
        await cdp.js("window.__e2eRestoreScrollTo && window.__e2eRestoreScrollTo()")


async def scenario_search_filter_focus(cdp: CDP) -> dict:
    # Open search bar
    toggled = await click_box(cdp, 'document.querySelector(\'[aria-label="Toggle filter search"]\')')
    inp_ready = await wait_for(cdp, '!!document.querySelector(\'input[placeholder="Filter outline items…"]\')', 5.0)
    if not inp_ready:
        return {"pass": False, "error": "search input did not appear", "toggled": toggled}

    await click_box(cdp, 'document.querySelector(\'input[placeholder="Filter outline items…"]\')')
    await cdp.call("Input.insertText", text="NeedleBeta")
    await asyncio.sleep(0.5)

    filtered = await wait_for(
        cdp,
        f"(() => {{ const t = {OUTLINE_ROWS_TEXT}; return t.includes('NeedleBeta') && !t.includes('NeedleAlpha'); }})()",
        8.0,
    )
    focus_state = await cdp.js("""(() => {
      const inp = document.querySelector('input[placeholder="Filter outline items…"]');
      return {
        focused: !!inp && document.activeElement === inp,
        value: inp ? inp.value : null,
      };
    })()""")

    # Clear search via select + Backspace
    await cdp.js("""(() => {
      const inp = document.querySelector('input[placeholder="Filter outline items…"]');
      if (inp) { inp.focus(); inp.setSelectionRange(0, inp.value.length); }
    })()""")
    await cdp.call("Input.dispatchKeyEvent", type="keyDown", key="Backspace", code="Backspace", windowsVirtualKeyCode=8)
    await cdp.call("Input.dispatchKeyEvent", type="keyUp", key="Backspace", code="Backspace", windowsVirtualKeyCode=8)
    await asyncio.sleep(0.4)
    restored = await wait_for(
        cdp,
        f"(() => {{ const t = {OUTLINE_ROWS_TEXT}; return t.includes('NeedleAlpha') && t.includes('NeedleGamma'); }})()",
        8.0,
    )

    # Close search bar
    await click_box(cdp, 'document.querySelector(\'[aria-label="Toggle filter search"]\')')
    await asyncio.sleep(0.3)

    return {
        "pass": bool(filtered and focus_state.get("focused") and focus_state.get("value") == "NeedleBeta" and restored),
        "filtered": bool(filtered),
        "focusState": focus_state,
        "restored": bool(restored),
    }


async def scenario_hide_unhide_and_batch(cdp: CDP) -> dict:
    # 1. Expand the first tool group (1 tool call) and test single tool row Hide -> Refresh -> Unhide
    expand_clicked = await click_box(cdp, 'document.querySelector(\'[aria-label="Expand group"]\')')
    await asyncio.sleep(0.3)
    solo_hide_present = await wait_for(cdp, '!!document.querySelector(\'[aria-label="Hide call_e2e_solo"]\')', 8.0)
    if not solo_hide_present:
        return {"pass": False, "error": "solo Hide button not found", "expandClicked": expand_clicked}

    await click_box(cdp, 'document.querySelector(\'[aria-label="Hide call_e2e_solo"]\')')
    solo_hidden = await wait_for(cdp, '!!document.querySelector(\'[aria-label="Unhide call_e2e_solo"]\')', 10.0)

    # Verify persistence across manual refresh (group may collapse on refresh, so check/re-expand)
    await click_box(cdp, 'document.querySelector(\'[aria-label="Refresh outline"]\')')
    await asyncio.sleep(0.6)
    if not await cdp.js('!!document.querySelector(\'[aria-label="Unhide call_e2e_solo"]\')'):
        await click_box(cdp, 'document.querySelector(\'[aria-label="Expand group"]\')')
        await asyncio.sleep(0.3)
    solo_persisted = await wait_for(cdp, '!!document.querySelector(\'[aria-label="Unhide call_e2e_solo"]\')', 8.0)

    # Unhide solo row
    await click_box(cdp, 'document.querySelector(\'[aria-label="Unhide call_e2e_solo"]\')')
    solo_unhidden = await wait_for(cdp, '!!document.querySelector(\'[aria-label="Hide call_e2e_solo"]\')', 10.0)

    # 2. Tool group batch Hide all -> Unhide all/hidden on the 3-call group (last Hide all button)
    grp_hide_label = await wait_for(
        cdp,
        'Array.from(document.querySelectorAll(\'[aria-label^="Hide all in "]\')).at(-1)?.getAttribute("aria-label") || null',
        8.0,
    )
    if not grp_hide_label:
        return {
            "pass": False,
            "error": "group Hide all button not found",
            "soloHidden": bool(solo_hidden),
            "soloPersisted": bool(solo_persisted),
            "soloUnhidden": bool(solo_unhidden),
        }

    group_id = grp_hide_label.removeprefix("Hide all in ")
    await click_box(cdp, f'document.querySelector(\'[aria-label="Hide all in {group_id}"]\')')
    grp_hidden = await wait_for(
        cdp,
        f'!!document.querySelector(\'[aria-label="Unhide hidden in {group_id}"], [aria-label="Unhide all in {group_id}"]\')',
        12.0,
    )

    await click_box(cdp, f'document.querySelector(\'[aria-label="Unhide hidden in {group_id}"], [aria-label="Unhide all in {group_id}"]\')')
    grp_unhidden = await wait_for(
        cdp,
        f'!!document.querySelector(\'[aria-label="Hide all in {group_id}"]\')',
        12.0,
    )

    return {
        "pass": bool(solo_hidden and solo_persisted and solo_unhidden and grp_hidden and grp_unhidden),
        "soloHidden": bool(solo_hidden),
        "soloPersisted": bool(solo_persisted),
        "soloUnhidden": bool(solo_unhidden),
        "groupId": group_id,
        "groupHidden": bool(grp_hidden),
        "groupUnhidden": bool(grp_unhidden),
    }


async def scenario_empty_session_recovery(cdp: CDP) -> dict:
    sw_empty = await switch_navigator_agent(cdp, TITLE_EMPTY)
    # Wait until the outline panel renders zero rows + an explicit empty-state message without loading text
    settled_empty = await wait_for(
        cdp,
        f"""(() => {{
          const panel = {FIND_PANEL};
          if (!panel) return false;
          const rows = panel.querySelectorAll('[aria-label="User prompt"], [aria-label="Agent response"], [aria-label^="Tool group:"]');
          const text = panel.textContent || "";
          const hasEmptyCopy = /No activity recorded in this session yet\\.|No active session/i.test(text);
          const hasLoading = /Loading outline|Loading sessions/i.test(text);
          return rows.length === 0 && hasEmptyCopy && !hasLoading && !text.includes('NeedleAlpha');
        }})()""",
        10.0,
    )
    empty_header = await cdp.js('document.querySelector(\'[aria-label="Choose navigator agent"]\')?.textContent?.trim() || ""')

    # Recover by switching back to Session A
    sw_back = await switch_navigator_agent(cdp, TITLE_A)
    recovered = await wait_for(
        cdp,
        f"(() => {{ const t = {OUTLINE_ROWS_TEXT}; return t.includes('NeedleAlpha') && t.includes('NeedleGamma'); }})()",
        10.0,
    )
    return {
        "pass": bool(sw_empty and settled_empty and TITLE_EMPTY in empty_header and sw_back and recovered),
        "switchedToEmpty": bool(sw_empty),
        "settledEmpty": bool(settled_empty),
        "emptyHeader": empty_header,
        "switchedBack": bool(sw_back),
        "recovered": bool(recovered),
    }


async def run_suite(server_id: str, report: dict) -> None:
    targets = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{CDP_PORT}/json/list", timeout=5).read())
    ws_url = next(t["webSocketDebuggerUrl"] for t in targets if t.get("type") == "page")
    async with websockets.connect(ws_url, max_size=20 * 1024 * 1024) as ws:
        cdp = CDP(ws)
        await cdp.call("Page.enable")
        await cdp.call("Runtime.enable")

        ready = await setup_panel(cdp, server_id, report)
        if not ready:
            await cdp.shot(RESULTS / "setup-failure.png")
            return

        report["scenarios"] = {}
        report["scenarios"]["follow_selection"] = await scenario_follow_selection(cdp)
        report["scenarios"]["search_filter_focus"] = await scenario_search_filter_focus(cdp)
        report["scenarios"]["hide_unhide_and_batch"] = await scenario_hide_unhide_and_batch(cdp)
        report["scenarios"]["empty_session_recovery"] = await scenario_empty_session_recovery(cdp)
        await cdp.shot(RESULTS / "final.png")


def main() -> int:
    _init_runtime_env()
    RESULTS.mkdir(parents=True, exist_ok=True)

    daemon_proc = chrome_proc = None
    log_fp = None
    report: dict = {"harness": str(Path(__file__).resolve()), "plugin": str(PLUGIN)}
    try:
        seed_hermes_db()
        seed_paseo_home()
        daemon_proc, log_fp, _ = start_daemon()
        server_id = (PASEO_HOME / "server-id").read_text(encoding="utf-8").strip()
        chrome_proc, _ = start_chrome()
        asyncio.run(run_suite(server_id, report))
    except Exception as exc:
        report["fatal"] = f"{type(exc).__name__}: {exc}"
    finally:
        kill_proc(chrome_proc)
        kill_proc(daemon_proc)
        if log_fp:
            log_fp.close()
        scenarios = report.get("scenarios", {})
        checks = {
            "outlineReady": bool(report.get("setup", {}).get("outlineReady")),
            "followSelection": bool(scenarios.get("follow_selection", {}).get("pass")),
            "searchFilterFocus": bool(scenarios.get("search_filter_focus", {}).get("pass")),
            "hideUnhideAndBatch": bool(scenarios.get("hide_unhide_and_batch", {}).get("pass")),
            "emptySessionRecovery": bool(scenarios.get("empty_session_recovery", {}).get("pass")),
        }
        report["verdict"] = {"checks": checks, "pass": all(checks.values())}
        (RESULTS / "results.json").write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(json.dumps({"verdict": report["verdict"], "results": str(RESULTS / "results.json")}, ensure_ascii=False, indent=2))
        shutil.rmtree(ROOT, ignore_errors=True)
    return 0 if report["verdict"]["pass"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
