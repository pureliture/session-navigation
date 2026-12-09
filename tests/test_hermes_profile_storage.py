"""Profile-isolated SQLite path resolution, per-call host_profile, and Paseo opt-in tests."""

from __future__ import annotations

import copy
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from _adapter_loader import hermes_adapter

HERMES_REPO = Path.home() / ".hermes" / "hermes-agent"


class _ProfileCtx:
    def __init__(self, settings_by_home: dict[Path, dict] | None = None, default_settings: dict | None = None):
        self.settings_by_home = {
            Path(k).resolve(): dict(v) for k, v in (settings_by_home or {}).items()
        }
        self.default_settings = dict(default_settings or {})
        self.tools: dict[str, dict] = {}
        self.middlewares: dict[str, list] = {}
        self.hooks: dict[str, object] = {}
        self.commands: dict[str, object] = {}
        self.unloaded: list[object] = []
        self.llm = None
        self.profile_name = "launch-profile"

    def get_config(self, key: str, default=None):
        factories = hermes_adapter().factories
        active = factories.active_hermes_home().resolve()
        cfg = self.settings_by_home.get(active, self.default_settings)
        return cfg.get(key, default)

    def register_tool(self, name, toolset, schema, handler, description="", **_extra):
        self.tools[name] = {"toolset": toolset, "schema": schema, "handler": handler, "description": description}

    def register_middleware(self, kind, callback):
        self.middlewares.setdefault(kind, []).append(callback)

    def register_hook(self, name, callback):
        self.hooks[name] = callback

    def register_command(self, name, handler, description="", args_hint="", **_extra):
        self.commands[name] = handler
        return name

    def on_unload(self, callback):
        self.unloaded.append(callback)


def _long_body(tag: str = "alpha") -> str:
    lines = [f"{tag} output row {i:03d} details" for i in range(80)]
    lines.extend([
        "id: 01234567-89ab-cdef-0123-456789abcdef",
        "results/output.json generated successfully",
    ])
    return "\n".join(lines)


def _codex_request(body: str, call_id: str = "call_1") -> dict:
    return {
        "input": [
            {
                "type": "function_call",
                "call_id": call_id,
                "name": "read_file",
                "arguments": json.dumps({"path": "results/output.json"}),
            },
            {"type": "function_call_output", "call_id": call_id, "output": body},
        ]
    }


def test_register_does_not_freeze_store_or_profile_or_create_db(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.delenv("SESSION_NAVIGATION_STATE_PATH", raising=False)
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "xdg"))
    hermes_root = tmp_path / ".hermes"
    hermes_root.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(hermes_root))

    adapter = hermes_adapter()
    ctx = _ProfileCtx(default_settings={"enabled": True})
    ctx.profile_name = "stale-launch-profile"
    state = adapter.plugin.register(ctx)
    try:
        assert not (hermes_root / "plugin-data" / "session-navigation" / "state.sqlite3").exists()
        assert not (tmp_path / "xdg" / "session-navigation" / "state.sqlite3").exists()
        assert state.profile == "default"
        assert ctx.unloaded == [state.close]

        alpha_home = hermes_root / "profiles" / "alpha"
        alpha_home.mkdir(parents=True)
        monkeypatch.setenv("HERMES_HOME", str(alpha_home))
        assert state.profile == "alpha"
        assert state.current_db_path() == alpha_home / "plugin-data" / "session-navigation" / "state.sqlite3"
    finally:
        state.close()


def test_single_registration_isolates_db_and_host_profile_per_call(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.delenv("SESSION_NAVIGATION_STATE_PATH", raising=False)
    xdg_dir = tmp_path / "xdg"
    monkeypatch.setenv("XDG_DATA_HOME", str(xdg_dir))
    hermes_root = tmp_path / ".hermes"
    alpha_home = hermes_root / "profiles" / "alpha"
    beta_home = hermes_root / "profiles" / "beta"
    for home in (hermes_root, alpha_home, beta_home):
        home.mkdir(parents=True)
    monkeypatch.setenv("HERMES_HOME", str(hermes_root))

    adapter = hermes_adapter()
    ctx = _ProfileCtx(default_settings={"enabled": True})
    state = adapter.plugin.register(ctx)
    mw = ctx.middlewares["llm_request"][0]
    hide = ctx.tools["hide_context"]["handler"]
    list_items = ctx.tools["list_context_items"]["handler"]
    unhide = ctx.tools["unhide_context"]["handler"]

    shared_sid = "shared-session-id"
    body_alpha = _long_body("alpha")
    body_beta = _long_body("beta")
    body_default = _long_body("default")

    try:
        # Profile alpha
        monkeypatch.setenv("HERMES_HOME", str(alpha_home))
        mw(request=_codex_request(body_alpha), session_id=shared_sid, api_mode="codex_responses")
        hid_alpha = json.loads(hide({"tool_call_id": "call_1"}, session_id=shared_sid))
        assert hid_alpha["ok"] is True

        # Profile beta (same session_id, single register() instance)
        monkeypatch.setenv("HERMES_HOME", str(beta_home))
        assert json.loads(list_items({}, session_id=shared_sid))["count"] == 0
        assert json.loads(unhide({"item_id": hid_alpha["item_id"]}, session_id=shared_sid)) == {
            "ok": False, "error": "not_found",
        }
        mw(request=_codex_request(body_beta), session_id=shared_sid, api_mode="codex_responses")
        hid_beta = json.loads(hide({"tool_call_id": "call_1"}, session_id=shared_sid))
        assert hid_beta["ok"] is True
        assert hid_beta["item_id"] != hid_alpha["item_id"]

        # Default profile
        monkeypatch.setenv("HERMES_HOME", str(hermes_root))
        mw(request=_codex_request(body_default), session_id=shared_sid, api_mode="codex_responses")
        hid_default = json.loads(hide({"tool_call_id": "call_1"}, session_id=shared_sid))
        assert hid_default["ok"] is True

        # Check physical DB isolation and stored scope keys / host_profile
        alpha_db = alpha_home / "plugin-data" / "session-navigation" / "state.sqlite3"
        beta_db = beta_home / "plugin-data" / "session-navigation" / "state.sqlite3"
        default_db = hermes_root / "plugin-data" / "session-navigation" / "state.sqlite3"
        assert alpha_db.is_file()
        assert beta_db.is_file()
        assert default_db.is_file()
        assert not (xdg_dir / "session-navigation" / "state.sqlite3").exists()

        monkeypatch.setenv("HERMES_HOME", str(alpha_home))
        alpha_items = json.loads(list_items({}, session_id=shared_sid))["items"]
        assert [i["item_id"] for i in alpha_items] == [hid_alpha["item_id"]]
        assert state.engine.store.adapter_session(f"hermes:alpha:{shared_sid}:unknown") is not None
        assert state.engine.store.adapter_session(f"hermes:beta:{shared_sid}:unknown") is None

        monkeypatch.setenv("HERMES_HOME", str(beta_home))
        beta_items = json.loads(list_items({}, session_id=shared_sid))["items"]
        assert [i["item_id"] for i in beta_items] == [hid_beta["item_id"]]
        assert state.engine.store.adapter_session(f"hermes:beta:{shared_sid}:unknown") is not None
        assert state.engine.store.adapter_session(f"hermes:alpha:{shared_sid}:unknown") is None

        monkeypatch.setenv("HERMES_HOME", str(hermes_root))
        assert state.engine.store.adapter_session(f"hermes:default:{shared_sid}:unknown") is not None
    finally:
        state.close()


def test_paseo_sharing_opt_in_and_state_path_override_precedence(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.delenv("SESSION_NAVIGATION_STATE_PATH", raising=False)
    xdg_dir = tmp_path / "xdg"
    monkeypatch.setenv("XDG_DATA_HOME", str(xdg_dir))
    hermes_root = tmp_path / ".hermes"
    shared_profile = hermes_root / "profiles" / "paseo_opted_in"
    isolated_profile = hermes_root / "profiles" / "isolated"
    for home in (hermes_root, shared_profile, isolated_profile):
        home.mkdir(parents=True)
    monkeypatch.setenv("HERMES_HOME", str(hermes_root))

    adapter = hermes_adapter()
    ctx = _ProfileCtx(
        settings_by_home={
            shared_profile: {"enabled": True, "share_with_paseo": True},
            isolated_profile: {"enabled": True, "share_with_paseo": False},
        }
    )
    state = adapter.plugin.register(ctx)
    mw = ctx.middlewares["llm_request"][0]
    hide = ctx.tools["hide_context"]["handler"]
    list_items = ctx.tools["list_context_items"]["handler"]

    try:
        # Whitespace-only SESSION_NAVIGATION_STATE_PATH must NOT trigger an override.
        monkeypatch.setenv("SESSION_NAVIGATION_STATE_PATH", "   ")
        monkeypatch.setenv("HERMES_HOME", str(isolated_profile))
        assert state.current_db_path() == isolated_profile / "plugin-data" / "session-navigation" / "state.sqlite3"
        mw(request=_codex_request(_long_body("iso")), session_id="s1", api_mode="codex_responses")
        assert json.loads(hide({"tool_call_id": "call_1"}, session_id="s1"))["ok"] is True
        assert not (xdg_dir / "session-navigation" / "state.sqlite3").exists()

        # Profile opting in to share_with_paseo uses XDG shared DB.
        monkeypatch.setenv("HERMES_HOME", str(shared_profile))
        shared_db = xdg_dir / "session-navigation" / "state.sqlite3"
        assert state.current_db_path() == shared_db
        mw(request=_codex_request(_long_body("shared")), session_id="s2", api_mode="codex_responses")
        hid = json.loads(hide({"tool_call_id": "call_1"}, session_id="s2"))
        assert hid["ok"] is True
        assert shared_db.is_file()
        assert not (shared_profile / "plugin-data" / "session-navigation" / "state.sqlite3").exists()

        # Isolated profile still sees only its own DB and does not see shared DB items.
        monkeypatch.setenv("HERMES_HOME", str(isolated_profile))
        assert json.loads(list_items({}, session_id="s2"))["count"] == 0

        # Explicit SESSION_NAVIGATION_STATE_PATH overrides even profile isolation & Paseo setting.
        explicit_db = tmp_path / "explicit" / "override.sqlite3"
        monkeypatch.setenv("SESSION_NAVIGATION_STATE_PATH", str(explicit_db))
        assert state.current_db_path() == explicit_db
        monkeypatch.setenv("HERMES_HOME", str(shared_profile))
        assert state.current_db_path() == explicit_db
    finally:
        state.close()


def test_disabled_profile_calls_never_create_empty_db(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.delenv("SESSION_NAVIGATION_STATE_PATH", raising=False)
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "xdg"))
    disabled_home = tmp_path / ".hermes" / "profiles" / "dormant"
    disabled_home.mkdir(parents=True)
    monkeypatch.setenv("HERMES_HOME", str(disabled_home))

    adapter = hermes_adapter()
    ctx = _ProfileCtx(default_settings={"enabled": False})
    state = adapter.plugin.register(ctx)
    try:
        req = _codex_request(_long_body("dormant"))
        assert ctx.middlewares["llm_request"][0](
            request=copy.deepcopy(req), session_id="s-off", api_mode="codex_responses"
        ) is None
        assert json.loads(ctx.tools["hide_context"]["handler"]({"tool_call_id": "call_1"}, session_id="s-off"))["error"] == "disabled"
        assert json.loads(ctx.tools["list_context_items"]["handler"]({}, session_id="s-off"))["items"] == []
        assert json.loads(ctx.tools["unhide_context"]["handler"]({"item_id": "item_x"}, session_id="s-off"))["error"] == "not_found"
        assert "messages" in ctx.commands["nav"]("messages", session_id="s-off").lower() or "prompts" in ctx.commands["nav"]("messages", session_id="s-off").lower()
        assert not (disabled_home / "plugin-data" / "session-navigation" / "state.sqlite3").exists()
    finally:
        state.close()


def test_summarizer_usage_ledger_follows_active_profile_db(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.delenv("SESSION_NAVIGATION_STATE_PATH", raising=False)
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "xdg"))
    hermes_root = tmp_path / ".hermes"
    alpha_home = hermes_root / "profiles" / "alpha"
    beta_home = hermes_root / "profiles" / "beta"
    for home in (hermes_root, alpha_home, beta_home):
        home.mkdir(parents=True)
    monkeypatch.setenv("HERMES_HOME", str(hermes_root))

    body_lines = "\n".join(f"{i}|Synthetic row {i:03d} detail line" for i in range(1, 501))
    body = json.dumps({
        "content": body_lines,
        "total_lines": 500,
        "file_size": len(body_lines),
        "truncated": False,
        "is_binary": False,
        "is_image": False,
        "not_found": False,
    })

    class FakeLlm:
        def complete(self, **_kwargs):
            return SimpleNamespace(
                text=json.dumps({"summary": "Synthetic rows contain detail lines."}),
                usage=SimpleNamespace(input_tokens=100, output_tokens=20, total_tokens=120, cost_usd=0.01),
                audit={"response_id": "resp_profile_test"},
            )

    adapter = hermes_adapter()
    ctx = _ProfileCtx(default_settings={"enabled": True})
    ctx.llm = FakeLlm()
    state = adapter.plugin.register(ctx)
    mw = ctx.middlewares["llm_request"][0]
    summarize = ctx.tools["summarize_context"]["handler"]

    try:
        for profile_name, home in (("alpha", alpha_home), ("beta", beta_home)):
            monkeypatch.setenv("HERMES_HOME", str(home))
            req = {
                "messages": [
                    {
                        "role": "assistant",
                        "content": None,
                        "tool_calls": [
                            {
                                "id": "call_sum",
                                "type": "function",
                                "function": {"name": "read_file", "arguments": '{"path":"rows.txt"}'},
                            }
                        ],
                    },
                    {"role": "tool", "tool_call_id": "call_sum", "content": body},
                ]
            }
            mw(request=req, session_id="s-sum", api_mode="chat_completions")
            res = json.loads(summarize({"tool_call_id": "call_sum"}, session_id="s-sum"))
            assert res["ok"] is True, res
            call_row = state.engine.store.get_call(f"hermes:{profile_name}:s-sum:unknown", "summary:" + __import__("hashlib").sha256(b"resp_profile_test").hexdigest())
            assert call_row is not None and call_row["total_tokens"] == 120
    finally:
        state.close()


@pytest.mark.skipif(
    not (HERMES_REPO / "hermes_constants.py").is_file(),
    reason=f"installed Hermes source not found at {HERMES_REPO}",
)
def test_per_call_hermes_constants_context_override_switches_db_and_profile(tmp_path: Path, monkeypatch) -> None:
    if str(HERMES_REPO) not in sys.path:
        sys.path.insert(0, str(HERMES_REPO))
    import hermes_constants

    monkeypatch.delenv("SESSION_NAVIGATION_STATE_PATH", raising=False)
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "xdg"))
    hermes_root = tmp_path / ".hermes"
    alpha_home = hermes_root / "profiles" / "alpha"
    beta_home = hermes_root / "profiles" / "beta"
    for home in (hermes_root, alpha_home, beta_home):
        home.mkdir(parents=True)
    monkeypatch.setenv("HERMES_HOME", str(hermes_root))

    adapter = hermes_adapter()
    ctx = _ProfileCtx(default_settings={"enabled": True})
    state = adapter.plugin.register(ctx)
    mw = ctx.middlewares["llm_request"][0]
    hide = ctx.tools["hide_context"]["handler"]
    list_items = ctx.tools["list_context_items"]["handler"]

    try:
        tok_a = hermes_constants.set_hermes_home_override(alpha_home)
        try:
            assert state.profile == "alpha"
            mw(request=_codex_request(_long_body("a")), session_id="s-gw", api_mode="codex_responses")
            hid_a = json.loads(hide({"tool_call_id": "call_1"}, session_id="s-gw"))
            assert hid_a["ok"] is True
        finally:
            hermes_constants.reset_hermes_home_override(tok_a)

        tok_b = hermes_constants.set_hermes_home_override(beta_home)
        try:
            assert state.profile == "beta"
            assert json.loads(list_items({}, session_id="s-gw"))["count"] == 0
            mw(request=_codex_request(_long_body("b")), session_id="s-gw", api_mode="codex_responses")
            hid_b = json.loads(hide({"tool_call_id": "call_1"}, session_id="s-gw"))
            assert hid_b["ok"] is True
        finally:
            hermes_constants.reset_hermes_home_override(tok_b)

        assert state.profile == "default"
        assert (alpha_home / "plugin-data" / "session-navigation" / "state.sqlite3").is_file()
        assert (beta_home / "plugin-data" / "session-navigation" / "state.sqlite3").is_file()
    finally:
        state.close()
