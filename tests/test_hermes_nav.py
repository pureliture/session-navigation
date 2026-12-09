"""Hermes TUI path: /nav text command (official; graphic widget deferred)."""

from __future__ import annotations

import copy
import json

from _adapter_loader import hermes_adapter


class FakeCtx:
    def __init__(self, profile="default", config=None):
        self.profile_name = profile
        self.config = dict(config or {})
        self.tools = {}
        self.middlewares = {}
        self.commands = {}

    def get_config(self, key, default=None):
        return self.config.get(key, default)

    def register_tool(self, name, toolset, schema, handler, description="", **_extra):
        self.tools[name] = {"toolset": toolset, "schema": schema, "handler": handler, "description": description}

    def register_middleware(self, kind, callback):
        self.middlewares.setdefault(kind, []).append(callback)

    def register_command(self, name, handler, description="", args_hint="", **_extra):
        self.commands[name] = handler
        return name


def _seeded_session_id():
    return "sess-cmd"


def _seed(ctx):
    mw = ctx.middlewares["llm_request"][0]
    lines = ["Output row %03d details" % i for i in range(80)]
    lines.extend(["id: 01234567-89ab-cdef-0123-456789abcdef", "results/output.json generated successfully"])
    body = "\n".join(lines)
    req = {"input": [
        {"type": "function_call", "call_id": "call_1", "name": "read_file", "arguments": '{"path":"results/output.json"}'},
        {"type": "function_call_output", "call_id": "call_1", "output": body},
    ]}
    mw(**{
        "request": req,
        "original_request": copy.deepcopy(req),
        "telemetry_schema_version": "t",
        "middleware_schema_version": "m",
        "task_id": "task-1",
        "session_id": _seeded_session_id(),
        "turn_id": "turn-1",
        "api_request_id": "req-1",
        "provider": "foundry",
        "model": "m",
        "api_mode": "codex_responses",
    })
    ctx.tools["hide_context"]["handler"]({"tool_call_id": "call_1"}, session_id=_seeded_session_id())


def _register():
    adapter = hermes_adapter()
    ctx = FakeCtx(config={"enabled": True})
    adapter.plugin.register(ctx)
    return ctx


def test_nav_registered_and_output_shape(tmp_path, monkeypatch):
    monkeypatch.setenv("SESSION_NAVIGATION_STATE_PATH", str(tmp_path / "state.sqlite3"))
    ctx = _register()
    assert "nav" in ctx.commands
    out = ctx.commands["nav"]("", session_id="sess-shape")
    assert isinstance(out, str)
    assert "Session navigation items" in out
    assert "Hints:" in out
    assert "hide" in out
    assert "unhide" in out
    assert "manage" in out


def test_nav_lists_seeded_rows(tmp_path, monkeypatch):
    monkeypatch.setenv("SESSION_NAVIGATION_STATE_PATH", str(tmp_path / "state.sqlite3"))
    ctx = _register()
    _seed(ctx)
    out = ctx.commands["nav"]("", session_id=_seeded_session_id())
    assert isinstance(out, str)
    assert "items (1)" in out


def test_nav_hide_unhide_rehide_roundtrip(tmp_path, monkeypatch):
    monkeypatch.setenv("SESSION_NAVIGATION_STATE_PATH", str(tmp_path / "state.sqlite3"))
    ctx = _register()
    sid = _seeded_session_id()
    # Record a transmission without hiding yet.
    mw = ctx.middlewares["llm_request"][0]
    lines = ["Output row %03d details" % i for i in range(80)]
    lines.extend(["id: 01234567-89ab-cdef-0123-456789abcdef", "results/output.json generated successfully"])
    body = "\n".join(lines)
    req = {"input": [
        {"type": "function_call", "call_id": "call_1", "name": "read_file", "arguments": '{"path":"results/output.json"}'},
        {"type": "function_call_output", "call_id": "call_1", "output": body},
    ]}
    import copy as _copy
    mw(**{"request": req, "original_request": _copy.deepcopy(req), "session_id": sid, "api_mode": "codex_responses"})
    # Hide via /nav itself.
    out = ctx.commands["nav"]("hide call_1", session_id=sid)
    assert "hidden" in out.lower() and "failed" not in out.lower(), out
    listed = ctx.commands["nav"]("", session_id=sid)
    assert "items (1)" in listed and "[hidden]" in listed, listed
    assert "call_1" in listed and "item_" in listed
    # Unhide by displayed number with CAS; version must advance.
    out = ctx.commands["nav"]("unhide 1", session_id=sid)
    assert "unhidden" in out.lower(), out
    assert "(v2)" in out, out
    assert "[visible]" in ctx.commands["nav"]("", session_id=sid)
    # Rehide by number; hidden again with version 3.
    out = ctx.commands["nav"]("rehide 1", session_id=sid)
    assert "re-hidden" in out.lower(), out
    listed = ctx.commands["nav"]("", session_id=sid)
    assert "[hidden]" in listed and "version=3" in listed, listed


def test_nav_manage_reports_counts(tmp_path, monkeypatch):
    monkeypatch.setenv("SESSION_NAVIGATION_STATE_PATH", str(tmp_path / "state.sqlite3"))
    ctx = _register()
    _seed(ctx)
    sid = _seeded_session_id()
    # Unhide first so manage has a visible row to re-hide.
    ctx.commands["nav"]("unhide 1", session_id=sid)
    out = ctx.commands["nav"]("manage auto call_1", session_id=sid)
    assert "applied" in out.lower(), out
    assert "[hidden]" in ctx.commands["nav"]("", session_id=sid)


def test_nav_summarizes_numbered_read_file_envelope_and_rewrites_only_the_request_copy(tmp_path, monkeypatch):
    monkeypatch.setenv("SESSION_NAVIGATION_STATE_PATH", str(tmp_path / "state.sqlite3"))
    adapter = hermes_adapter()
    ctx = FakeCtx(config={"enabled": True})
    state = adapter.plugin.register(ctx)
    body = "\n".join(f"{i}|Synthetic row {i:03d} detail line" for i in range(1, 501))
    raw = json.dumps({"content": body, "total_lines": 500, "file_size": len(body),
                      "truncated": False, "is_binary": False, "is_image": False, "not_found": False})

    class Summarizer:
        async def summarize(self, original, required_evidence, **kwargs):
            assert original == raw
            assert required_evidence == ()
            return {"summary": "Synthetic rows contain detail lines."}

    state.summarizer = Summarizer()
    request = {"messages": [
        {"role": "assistant", "content": None, "tool_calls": [{"id": "call_env", "type": "function",
         "function": {"name": "read_file", "arguments": '{"path":"rows.txt"}'}}]},
        {"role": "tool", "tool_call_id": "call_env", "content": raw},
    ]}
    middleware = ctx.middlewares["llm_request"][0]
    middleware(request=request, session_id="env-nav", api_mode="chat_completions")
    out = ctx.commands["nav"]("summarize call_env", session_id="env-nav")
    assert "summarized" in out.lower(), out
    rewritten = middleware(request=request, session_id="env-nav", api_mode="chat_completions")
    assert "Synthetic rows contain detail lines." in rewritten["request"]["messages"][-1]["content"]
    assert request["messages"][-1]["content"] == raw
    assert "Unhidden" in ctx.commands["nav"]("unhide 1", session_id="env-nav")
    assert middleware(request=request, session_id="env-nav", api_mode="chat_completions")["request"] == request


def test_registered_nav_accepts_host_session_context_without_environment_fallback(tmp_path, monkeypatch):
    monkeypatch.setenv("SESSION_NAVIGATION_STATE_PATH", str(tmp_path / "state.sqlite3"))
    ctx = _register()
    _seed(ctx)
    monkeypatch.setenv("HERMES_SESSION_ID", "different-session")
    listed = ctx.commands["nav"]("", session_id=_seeded_session_id(), session_key="route",
                                 platform="cli", source=None)
    assert "items (1)" in listed and f"session={_seeded_session_id()}" in listed
    assert "items (0)" in ctx.commands["nav"]("", session_id="other-session")


def test_nav_works_when_host_context_has_no_tools_dictionary(tmp_path, monkeypatch):
    class HostCtx(FakeCtx):
        def __init__(self):
            super().__init__(config={"enabled": True})
            self.registrations = self.tools
            del self.tools

        def register_tool(self, name, toolset, schema, handler, description="", **extra):
            self.registrations[name] = {"handler": handler}

    monkeypatch.setenv("SESSION_NAVIGATION_STATE_PATH", str(tmp_path / "state.sqlite3"))
    adapter = hermes_adapter()
    ctx = HostCtx()
    adapter.plugin.register(ctx)
    sid = "host-session"
    content = "\n".join(f"Output row {i:03} details" for i in range(80))
    ctx.middlewares["llm_request"][0](session_id=sid, api_mode="chat_completions", request={"messages": [
        {"role": "user", "content": "old prompt"},
        {"role": "assistant", "content": None, "tool_calls": [{
            "id": "call_1", "type": "function", "function": {
                "name": "read_file", "arguments": '{"path":"file.txt"}'}}]},
        {"role": "tool", "tool_call_id": "call_1", "content": content},
    ]})
    nav = lambda args: ctx.commands["nav"](args, session_id=sid)
    assert "items (0)" in nav("")
    assert "Hidden call_1" in nav("hide call_1")
    assert "[hidden]" in nav("")
    assert "Unhidden" in nav("unhide 1")
    assert "[visible]" in nav("")
    assert "Hidden " in nav("hide-msg 1")
    assert "Unhidden " in nav("unhide-msg 1")
    assert "not_found" in nav("hide missing")


def test_nav_requires_core_session_id_and_rejects_env_and_arg_fallbacks(tmp_path, monkeypatch):
    monkeypatch.setenv("SESSION_NAVIGATION_STATE_PATH", str(tmp_path / "state.sqlite3"))
    ctx = _register()
    _seed(ctx)
    seeded = _seeded_session_id()

    monkeypatch.setenv("HERMES_SESSION_ID", seeded)
    monkeypatch.setenv("SESSION_ID", seeded)

    # Empty, omitted, or whitespace-only session_id from core always returns no session,
    # even when HERMES_SESSION_ID / SESSION_ID or a target session id argument is passed.
    for raw_args in ("", "list", "status", "messages", "hide call_1", "unhide 1", "manage auto call_1", seeded, f"{seeded} unhide 1"):
        for kwargs in ({}, {"session_id": ""}, {"session_id": "   "}, {"session": seeded}, {"sid": seeded}):
            resp = ctx.commands["nav"](raw_args, **kwargs)
            assert "no session" in resp.lower(), (raw_args, kwargs, resp)

    # Seeded session remains untouched and hidden.
    listed = ctx.commands["nav"]("", session_id=seeded)
    assert "items (1)" in listed and "[hidden]" in listed

    # Supplying another session's id as first argument while bound to session-b never targets seeded.
    cross = ctx.commands["nav"](seeded, session_id="session-b")
    assert "Usage:" in cross or "no session" in cross.lower()
    assert "[hidden]" in ctx.commands["nav"]("", session_id=seeded)
