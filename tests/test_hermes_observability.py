"""Hermes usage-ledger and structured-event observability contracts."""
from __future__ import annotations

import hashlib
import json
import logging
from datetime import datetime

import pytest
from types import SimpleNamespace

from _adapter_loader import hermes_adapter
from test_hermes_nav import FakeCtx
from session_navigation.db import DBError, EngineProtocolError

adapter = hermes_adapter()
plugin = adapter.plugin


class SequenceLlm:
    def __init__(self):
        self.requests = []

    def complete(self, *, messages, **_kwargs):
        self.requests.append(messages)
        prompt = messages[-1]["content"]
        steps = {}
        ids = []
        for block in prompt.split("--- call_id: ")[1:]:
            call_id = block.split(" | ")[0].strip()
            first_line = block.split("---\n", 1)[1].splitlines()[0].strip()
            steps[call_id] = first_line
            ids.append(call_id)
        text = json.dumps({
            "sequence_summary": f"Connected findings across {', '.join(ids)}.",
            "steps": steps,
        })
        number = len(self.requests)
        return SimpleNamespace(
            text=text,
            usage=SimpleNamespace(input_tokens=10, output_tokens=5, total_tokens=15, cost_usd=0.001),
            audit={"response_id": f"resp-{number}"},
        )


def _body(label, rows=260):
    return "\n".join(f"{label} row {i:04d} detail value {i} " + "x" * 12 for i in range(rows))


def _register_with_llm(llm):
    ctx = FakeCtx(config={"enabled": True})
    ctx.llm = llm
    state = plugin.register(ctx)
    return ctx, state


def _seed(ctx, session, specs):
    messages = []
    for call_id, body in specs:
        messages.extend([
            {"role": "assistant", "content": None, "tool_calls": [{"id": call_id, "type": "function", "function": {
                "name": "read_file", "arguments": json.dumps({"path": f"{call_id}.txt"})}}]},
            {"role": "tool", "tool_call_id": call_id, "content": body},
        ])
    ctx.middlewares["llm_request"][0](request={"messages": messages}, session_id=session, api_mode="chat_completions")


def _calls_rows(state, scope):
    return state.engine.store.connection.execute(
        "SELECT call_key,prompt_tokens,completion_tokens,total_tokens FROM calls WHERE scope_key=? ORDER BY call_key",
        (scope.scope_key(),),
    ).fetchall()


def test_summary_llm_usage_lands_in_sqlite_calls_ledger():
    llm = SequenceLlm()
    ctx, state = _register_with_llm(llm)
    session = "ledger-summary"
    specs = [(f"c{i}", _body(f"c{i}", 260)) for i in range(5)]
    assert all(len(body.encode()) >= 4096 for _cid, body in specs)
    _seed(ctx, session, specs)
    result = json.loads(ctx.tools["manage_context"]["handler"](
        {"tool_call_ids": [cid for cid, _body in specs], "action": "summarize"}, session_id=session,
    ))
    assert result["failed"] == 0, result
    assert len(llm.requests) == 2
    scope = plugin.scope_for(state, session)
    rows = _calls_rows(state, scope)
    summary_rows = [row for row in rows if row["call_key"].startswith("summary:")]
    assert len(summary_rows) == 2
    assert {row["call_key"] for row in summary_rows} == {
        "summary:" + hashlib.sha256(b"resp-1").hexdigest(),
        "summary:" + hashlib.sha256(b"resp-2").hexdigest(),
    }
    assert [(row["prompt_tokens"], row["completion_tokens"], row["total_tokens"]) for row in summary_rows] == [(10, 5, 15)] * 2


class IntentUsageLlm:
    def __init__(self):
        self.count = 0

    def complete(self, **_kwargs):
        self.count += 1
        return SimpleNamespace(
            text='{"intent":"cleanup_allowed"}',
            usage=SimpleNamespace(input_tokens=7, output_tokens=3, total_tokens=10, cost_usd=0.0),
            audit={"id": "intent-response"},
        )


def test_intent_usage_records_once_and_cached_repeat_records_none():
    ctx, state = _register_with_llm(IntentUsageLlm())
    scope = plugin.scope_for(state, "intent-ledger")
    llm = state.intent_llm
    assert adapter.factories._classify_cleanup_intent(state, "Please inspect the file.", "turn-1", scope.scope_key()) == "cleanup_allowed"
    assert adapter.factories._classify_cleanup_intent(state, "Please inspect the file.", "turn-1", scope.scope_key()) == "cleanup_allowed"
    assert llm.count == 1
    rows = [row for row in _calls_rows(state, scope) if row["call_key"].startswith("intent:")]
    assert len(rows) == 1
    assert rows[0]["call_key"] == "intent:" + hashlib.sha256(b"intent-response").hexdigest()
    assert (rows[0]["prompt_tokens"], rows[0]["completion_tokens"], rows[0]["total_tokens"]) == (7, 3, 10)


def test_manage_event_contains_counts_without_bodies_or_call_ids(caplog):
    ctx, state = _register_with_llm(SequenceLlm())
    session = "event-manage"
    secret_body = "UNIQUE_BODY_MARKER_ZQX\n" + _body("event", 80)
    _seed(ctx, session, [("c-event", secret_body)])
    caplog.set_level(logging.INFO, logger=adapter.factories.logger.name)
    result = json.loads(ctx.tools["manage_context"]["handler"](
        {"tool_call_ids": ["c-event"], "action": "hide"}, session_id=session,
    ))
    assert result["applied"] == 1
    lines = [record.getMessage() for record in caplog.records if "event=manage" in record.getMessage()]
    assert len(lines) == 1
    line = lines[0]
    assert "requested=1" in line and "applied=1" in line and "failed=0" in line
    assert "UNIQUE_BODY_MARKER_ZQX" not in line
    assert "c-event" not in line


def test_reminder_event_reports_forced_state(caplog):
    caplog.set_level(logging.INFO, logger=adapter.factories.logger.name)
    for label, intent_text, expected in (("forced", '{"intent":"cleanup_allowed"}', "forced=1"), ("unclear", '{"intent":"unclear"}', "forced=0")):
        ctx, state = _register_with_llm(None)
        state.intent_llm = type("Intent", (), {"complete": lambda self, **kwargs: SimpleNamespace(text=intent_text, usage=None)})()
        session = f"reminder-{label}"
        body = _body("reminder", 1100)
        request = {"messages": [
            {"role": "user", "content": "Inspect the output."},
            {"role": "assistant", "content": None, "tool_calls": [{"id": f"c-{label}", "type": "function", "function": {
                "name": "read_file", "arguments": '{"path":"big.txt"}'}}]},
            {"role": "tool", "tool_call_id": f"c-{label}", "content": body},
        ], "tools": [{"type": "function", "function": {"name": "manage_context"}}]}
        ctx.middlewares["llm_request"][0](request=request, session_id=session, api_mode="chat_completions")
    lines = [record.getMessage() for record in caplog.records if "event=reminder" in record.getMessage()]
    assert len(lines) == 2
    assert any("forced=1" in line for line in lines)
    assert any("forced=0" in line for line in lines)


def test_log_event_sanitizes_values(caplog):
    caplog.set_level(logging.INFO, logger=adapter.factories.logger.name)
    adapter.diagnostics.log_event(
        adapter.factories.logger, "sample", text="spaces\nnewline", truth=True, untruth=False, missing=None,
    )
    line = [record.getMessage() for record in caplog.records if "event=sample" in record.getMessage()][-1]
    assert "text=invalid" in line
    assert "truth=1" in line and "untruth=0" in line
    assert "missing=-" in line


class CacheUsageLlm:
    def __init__(self):
        self.calls = 0

    def complete(self, **_kwargs):
        self.calls += 1
        return SimpleNamespace(
            text='{"summary":"cached"}',
            usage=SimpleNamespace(
                input_tokens=10,
                output_tokens=5,
                total_tokens=15,
                cache_read_tokens=7,
                cache_write_tokens=3,
                cost_usd=0.001,
            ),
            audit={"response_id": "cache-response"},
        )


class BrokenLedgerStore:
    def record_call(self, *_args, **_kwargs):
        raise RuntimeError("ledger unavailable")


def test_complete_with_usage_logs_cache_latency_and_ledger_write_failure(caplog):
    caplog.set_level(logging.INFO, logger=adapter.llm.logger.name)
    llm = CacheUsageLlm()
    result, tokens = adapter.llm.complete_with_usage(
        llm,
        BrokenLedgerStore(),
        "scope",
        "summary",
        messages=[{"role": "user", "content": "x"}],
    )
    assert result.usage.cache_read_tokens == 7
    assert tokens == 15
    lines = [record.getMessage() for record in caplog.records]
    llm_lines = [line for line in lines if "event=llm" in line and "outcome=returned" in line]
    assert len(llm_lines) == 1
    line = llm_lines[0]
    assert "elapsed_ms=" in line
    assert "total_tokens=15" in line
    assert "cache_read_tokens=7" in line
    assert "cache_write_tokens=3" in line
    warning_lines = [line for line in lines if "event=usage_ledger" in line]
    assert len(warning_lines) == 1
    assert "error=write_failed" in warning_lines[0]


def test_zero_token_usage_is_not_recorded():
    class ZeroLlm:
        def complete(self, **_kwargs):
            return SimpleNamespace(
                text='{"summary":"zero"}',
                usage=SimpleNamespace(input_tokens=0, output_tokens=0, total_tokens=0, cost_usd=0.0),
                audit={"response_id": "zero-response"},
            )

    class RecordingStore:
        def __init__(self):
            self.rows = []

        def record_call(self, *args, **kwargs):
            self.rows.append((args, kwargs))

    store = RecordingStore()
    _result, tokens = adapter.llm.complete_with_usage(
        ZeroLlm(), store, "scope", "summary", messages=[{"role": "user", "content": "x"}],
    )
    assert tokens == 0
    assert store.rows == []


def test_sequence_failed_attempt_is_counted_before_model_exception(caplog):
    caplog.set_level(logging.INFO, logger=adapter.llm.logger.name)

    class FailingLlm:
        def __init__(self):
            self.calls = 0

        def complete(self, **_kwargs):
            self.calls += 1
            raise TimeoutError("timeout")

    class Ctx:
        llm = FailingLlm()

    failing = Ctx.llm
    summarizer = adapter.llm.CtxLlmSummarizer(Ctx(), store=None)
    report = {}
    steps = [{
        "call_id": "failed-call",
        "tool_name": "read_file",
        "invocation": {"tool_name": "read_file", "arguments": {"path": "x"}},
        "content": "x" * 5000,
    }]
    summaries, failure = summarizer.summarize_sequence(steps, action="auto", report=report)
    assert failure is None
    assert failing.calls == 1
    assert report["llm_calls"] == 1
    assert report["llm_tokens"] == 0
    assert report["chunk_failures"] == {"failed-call": "request_failed"}
    lines = [record.getMessage() for record in caplog.records if "event=llm" in record.getMessage()]
    assert any("outcome=request_failed" in line and "elapsed_ms=" in line for line in lines)


def test_intent_cache_is_scoped_to_prevent_cross_session_reuse():
    ctx, state = _register_with_llm(IntentUsageLlm())
    scope_one = plugin.scope_for(state, "intent-one").scope_key()
    scope_two = plugin.scope_for(state, "intent-two").scope_key()
    assert adapter.factories._classify_cleanup_intent(state, "Please inspect the file.", "turn-1", scope_one) == "cleanup_allowed"
    assert adapter.factories._classify_cleanup_intent(state, "Please inspect the file.", "turn-1", scope_two) == "cleanup_allowed"
    assert state.intent_llm.count == 2
    assert adapter.factories._classify_cleanup_intent(state, "Please inspect the file.", "turn-1", scope_one) == "cleanup_allowed"
    assert state.intent_llm.count == 2


def _manage_error_event_fields(caplog):
    lines = [record.getMessage() for record in caplog.records if "event=manage_context.error" in record.getMessage()]
    return [
        dict(part.split("=", 1) for part in line.split()[1:] if "=" in part)
        for line in lines
    ], lines


@pytest.mark.parametrize(
    ("raw", "normalized", "stage"),
    [
        ("tool_call_ids_required", "target_ids_required", "validate"),
        ("missing_tool_call_id", "missing_target_id", "validate"),
        ("protected_error", "protected_error", "gate"),
        ("summary_deadline", "summary_deadline", "timeout"),
        ("version_conflict", "version_conflict", "engine"),
        ("evidence_dominates", "evidence_dominates", "engine"),
        ("not_worthwhile", "not_worthwhile", "engine"),
    ],
)
def test_manage_error_stage_and_code_mapping(raw, normalized, stage):
    assert adapter.diagnostics.normalize_manage_error_code(raw) == normalized
    assert adapter.diagnostics.classify_manage_error_stage(raw) == stage


def test_manage_error_event_schema_is_bounded_and_redacted(caplog):
    ctx, _state = _register_with_llm(None)
    session = "raw-session-secret-001"
    caplog.set_level(logging.INFO, logger=adapter.factories.logger.name)
    result = json.loads(ctx.tools["manage_context"]["handler"]({}, session_id=session))
    assert result["error"] == "tool_call_ids_required"
    events, lines = _manage_error_event_fields(caplog)
    assert len(events) == 1
    fields = events[0]
    assert set(fields) == {
        "event", "at", "code", "tool", "mode", "duration_ms", "adapter",
        "hermes_version", "plugin_version", "session_hash", "stage",
    }
    assert fields["event"] == "manage_context.error"
    datetime.fromisoformat(fields["at"].replace("Z", "+00:00"))
    assert fields["code"] == "target_ids_required"
    assert fields["tool"] == "manage_context"
    assert fields["mode"] == "auto"
    assert fields["duration_ms"].isdigit()
    assert fields["adapter"] == "hermes"
    assert fields["hermes_version"]
    assert fields["plugin_version"] == "0.1.0"
    assert fields["session_hash"] == hashlib.sha256(session.encode()).hexdigest()[:12]
    assert fields["stage"] == "validate"
    line = lines[0]
    assert len(line) <= adapter.diagnostics.MAX_MANAGE_ERROR_EVENT_CHARS
    assert session not in line
    assert "tool_call_id" not in line
    assert "message" not in line
    assert "body" not in line


def test_manage_batch_gate_error_event_has_no_call_id_or_body(caplog):
    ctx, _state = _register_with_llm(None)
    session = "gate-session"
    call_id = "raw-call-001"
    _seed(ctx, session, [(call_id, "tiny body secret")])
    caplog.set_level(logging.INFO, logger=adapter.factories.logger.name)
    result = json.loads(ctx.tools["manage_context"]["handler"](
        {"tool_call_ids": [call_id], "action": "hide"}, session_id=session,
    ))
    assert result["failed"] == 1
    assert result["items"][0]["error"] == "not_long"
    events, lines = _manage_error_event_fields(caplog)
    assert len(events) == 1
    fields = events[0]
    assert fields["code"] == "not_long"
    assert fields["tool"] == "batch"
    assert fields["mode"] == "hide"
    assert fields["stage"] == "gate"
    line = lines[0]
    assert call_id not in line
    assert "tiny body secret" not in line
    assert "tool_call_id" not in line
    assert "message" not in line
    assert "body" not in line


def test_direct_hide_and_unhide_error_events_use_controlled_tool_names(caplog):
    ctx, _state = _register_with_llm(None)
    caplog.set_level(logging.INFO, logger=adapter.factories.logger.name)
    hide_result = json.loads(ctx.tools["hide_context"]["handler"]({}, session_id="direct-hide"))
    unhide_result = json.loads(ctx.tools["unhide_context"]["handler"]({}, session_id="direct-unhide"))
    assert hide_result["error"] == "missing_tool_call_id"
    assert unhide_result["error"] == "not_found"
    events, _lines = _manage_error_event_fields(caplog)
    assert len(events) == 2
    assert events[0]["tool"] == "hide"
    assert events[0]["mode"] == "hide"
    assert events[0]["code"] == "missing_target_id"
    assert events[0]["stage"] == "validate"
    assert events[1]["tool"] == "unhide"
    assert events[1]["mode"] == "restore"
    assert events[1]["code"] == "not_found"
    assert events[1]["stage"] == "validate"


def test_error_telemetry_failure_does_not_change_tool_result(monkeypatch):
    ctx, _state = _register_with_llm(None)
    calls = []

    def broken_log_event(*args, **kwargs):
        calls.append((args, kwargs))
        raise RuntimeError("logging backend unavailable")

    monkeypatch.setattr(adapter.diagnostics, "log_event", broken_log_event)
    result = json.loads(ctx.tools["manage_context"]["handler"]({}, session_id="best-effort"))
    assert result == {"ok": False, "error": "tool_call_ids_required", "status": "failed", "retryable": False}
    assert len(calls) == 1


def test_tool_execution_exception_is_logged_and_rewritten_control_flow_is_preserved(monkeypatch, caplog):
    ctx, _state = _register_with_llm(None)
    caplog.set_level(logging.INFO, logger=adapter.factories.logger.name)

    def timeout_compact(*_args, **_kwargs):
        raise TimeoutError("sensitive timeout detail")

    monkeypatch.setattr(adapter.factories, "_engine_compact", timeout_compact)
    with pytest.raises(TimeoutError, match="sensitive timeout detail"):
        ctx.tools["hide_context"]["handler"]({"tool_call_id": "raw-call-002"}, session_id="exception-session")
    events, lines = _manage_error_event_fields(caplog)
    assert len(events) == 1
    fields = events[0]
    assert fields["code"] == "timeout"
    assert fields["tool"] == "hide"
    assert fields["mode"] == "hide"
    assert fields["stage"] == "timeout"
    assert "sensitive timeout detail" not in lines[0]
    assert "raw-call-002" not in lines[0]


def test_manage_error_event_normalizes_oversized_or_invalid_fields(caplog):
    caplog.set_level(logging.INFO, logger=adapter.factories.logger.name)
    adapter.diagnostics.log_manage_context_error(
        adapter.factories.logger,
        code="not a safe code " + "x" * 500,
        tool="unexpected-tool",
        mode="unexpected-mode",
        duration_ms=10**30,
        session_id="session-" + "x" * 1000,
        adapter="a" * 100,
        hermes_version="9" * 500,
        plugin_version="0" * 500,
    )
    events, lines = _manage_error_event_fields(caplog)
    assert len(events) == 1
    fields = events[0]
    assert fields["code"] == "error"
    assert fields["tool"] == "manage_context"
    assert fields["mode"] == "auto"
    assert fields["duration_ms"] == "86400000"
    assert fields["adapter"] == "hermes"
    assert fields["hermes_version"] == "unknown"
    assert fields["plugin_version"] == "unknown"
    assert len(fields["session_hash"]) == 12
    assert len(lines[0]) <= adapter.diagnostics.MAX_MANAGE_ERROR_EVENT_CHARS


def test_manage_error_logs_tool_exception_and_reraises(monkeypatch, caplog):
    ctx, _state = _register_with_llm(None)
    session = "exception-secret-session"

    def _raise_compact(*_args, **_kwargs):
        raise RuntimeError("sensitive exception text")

    monkeypatch.setattr(adapter.factories, "_engine_compact", _raise_compact)
    caplog.set_level(logging.INFO, logger=adapter.factories.logger.name)
    with pytest.raises(RuntimeError):
        ctx.tools["hide_context"]["handler"]({"tool_call_id": "secret-call-id"}, session_id=session)
    events, lines = _manage_error_event_fields(caplog)
    assert len(events) == 1
    fields = events[0]
    assert fields["code"] == "runtimeerror"
    assert fields["tool"] == "hide"
    assert fields["mode"] == "hide"
    assert fields["stage"] == "unknown"
    assert "sensitive exception text" not in lines[0]
    assert "secret-call-id" not in lines[0]
    assert session not in lines[0]


def test_direct_summarize_error_maps_to_batch_tool(caplog):
    ctx, _state = _register_with_llm(SequenceLlm())
    session = "summarize-secret-session"
    caplog.set_level(logging.INFO, logger=adapter.factories.logger.name)
    result = json.loads(ctx.tools["summarize_context"]["handler"]({}, session_id=session))
    assert result["ok"] is False
    assert result["error"] == "missing_tool_call_id"
    events, lines = _manage_error_event_fields(caplog)
    assert len(events) == 1
    fields = events[0]
    assert fields["code"] == "missing_target_id"
    assert fields["tool"] == "batch"
    assert fields["mode"] == "summarize"
    assert fields["stage"] == "validate"
    assert session not in lines[0]


def _middleware_chat_request(call_id, body):
    return {"messages": [
        {"role": "assistant", "content": None, "tool_calls": [{"id": call_id, "type": "function", "function": {
            "name": "read_file", "arguments": json.dumps({"path": "sensitive-path-mw"})}}]},
        {"role": "tool", "tool_call_id": call_id, "content": body},
    ]}


def _seed_hidden_middleware_item(ctx, session, call_id, body):
    ctx.middlewares["llm_request"][0](
        request=_middleware_chat_request(call_id, body),
        session_id=session,
        api_mode="chat_completions",
    )
    result = json.loads(ctx.tools["hide_context"]["handler"]({"tool_call_id": call_id}, session_id=session))
    assert result["ok"] is True, result


def test_middleware_db_error_emits_single_bounded_redacted_event(monkeypatch, caplog):
    ctx, _state = _register_with_llm(None)
    session = "middleware-secret-session"
    call_id = "raw-middleware-call-001"
    secret_body = "UNIQUE_MIDDLEWARE_BODY_ZQX\n" + _body("middleware", 120)
    _seed_hidden_middleware_item(ctx, session, call_id, secret_body)

    def broken_step(*_args, **_kwargs):
        raise DBError("sensitive database detail")

    monkeypatch.setattr(adapter.factories, "_engine_step", broken_step)
    caplog.set_level(logging.INFO, logger=adapter.factories.logger.name)
    caplog.clear()
    response = ctx.middlewares["llm_request"][0](
        request=_middleware_chat_request(call_id, secret_body),
        session_id=session,
        api_mode="chat_completions",
    )

    assert response is not None
    assert response.get("pending") is True
    assert secret_body not in json.dumps(response["request"], ensure_ascii=False)
    events, lines = _manage_error_event_fields(caplog)
    assert len(events) == 1
    fields = events[0]
    assert set(fields) == {
        "event", "at", "code", "tool", "mode", "duration_ms", "adapter",
        "hermes_version", "plugin_version", "session_hash", "stage",
    }
    assert fields["code"] == "db_error"
    assert fields["tool"] == "middleware"
    assert fields["mode"] == "auto"
    assert fields["stage"] == "engine"
    assert fields["duration_ms"].isdigit()
    assert fields["session_hash"] == hashlib.sha256(session.encode()).hexdigest()[:12]
    line = lines[0]
    assert len(line) <= adapter.diagnostics.MAX_MANAGE_ERROR_EVENT_CHARS
    assert secret_body not in line
    assert "sensitive database detail" not in line
    assert "sensitive-path-mw" not in line
    assert call_id not in line
    assert "tool_call_id" not in line
    assert session not in line


def test_middleware_step_reported_db_error_emits_single_event(monkeypatch, caplog):
    ctx, _state = _register_with_llm(None)
    session = "reported-db-error-session"

    def db_error_step(_engine, _store, _scope, _api_mode, request, **_kwargs):
        return {
            "request": request,
            "applied": [],
            "skipped": [],
            "trace": {"reason": "db_error"},
        }

    monkeypatch.setattr(adapter.factories, "_engine_step", db_error_step)
    caplog.set_level(logging.INFO, logger=adapter.factories.logger.name)
    response = ctx.middlewares["llm_request"][0](
        request=_middleware_chat_request("reported-call", _body("reported", 120)),
        session_id=session,
        api_mode="chat_completions",
    )

    assert response is not None
    assert response.get("pending") is True
    assert response["reason"] == "db_error_persistence_failed_request_fail_open"
    events, _lines = _manage_error_event_fields(caplog)
    assert len(events) == 1
    assert events[0]["code"] == "db_error"
    assert events[0]["tool"] == "middleware"
    assert events[0]["mode"] == "auto"
    assert events[0]["stage"] == "engine"


def test_middleware_adapter_control_lookup_failure_emits_engine_event(monkeypatch, caplog):
    ctx, state = _register_with_llm(None)
    session = "control-secret-session"

    def broken_control(*_args, **_kwargs):
        raise DBError("adapter control detail")

    monkeypatch.setattr(state.engine.store, "get_adapter_control", broken_control)
    caplog.set_level(logging.INFO, logger=adapter.factories.logger.name)
    response = ctx.middlewares["llm_request"][0](
        request=_middleware_chat_request("control-call", _body("control", 120)),
        session_id=session,
        api_mode="chat_completions",
    )

    assert response is None
    events, lines = _manage_error_event_fields(caplog)
    assert len(events) == 1
    assert events[0]["code"] == "db_error"
    assert events[0]["tool"] == "middleware"
    assert events[0]["mode"] == "auto"
    assert events[0]["stage"] == "engine"
    assert "adapter control detail" not in lines[0]
    assert session not in lines[0]


@pytest.mark.parametrize(
    ("error_type", "expected_code"),
    [(DBError, "db_error"), (EngineProtocolError, "engine_protocol")],
)
def test_middleware_registration_failure_emits_engine_event(monkeypatch, caplog, error_type, expected_code):
    ctx, state = _register_with_llm(None)
    session = "registration-secret-session"

    def broken_register(*_args, **_kwargs):
        raise error_type("registration backend detail")

    monkeypatch.setattr(state.engine.store, "register_adapter", broken_register)
    caplog.set_level(logging.INFO, logger=adapter.factories.logger.name)
    response = ctx.middlewares["llm_request"][0](
        request=_middleware_chat_request("registration-call", _body("registration", 120)),
        session_id=session,
        api_mode="chat_completions",
    )

    assert response is not None
    assert state.db_error_pending is True
    events, lines = _manage_error_event_fields(caplog)
    assert len(events) == 1
    fields = events[0]
    assert fields["code"] == expected_code
    assert fields["tool"] == "middleware"
    assert fields["mode"] == "auto"
    assert fields["stage"] == "engine"
    assert "registration backend detail" not in lines[0]
    assert session not in lines[0]


def test_subagent_registration_failure_emits_middleware_event(monkeypatch, caplog):
    ctx, state = _register_with_llm(None)
    child_session = "child-registration-secret"

    def broken_register(*_args, **_kwargs):
        raise DBError("subagent registration detail")

    monkeypatch.setattr(state.engine.store, "register_adapter", broken_register)
    caplog.set_level(logging.INFO, logger=adapter.factories.logger.name)
    adapter.factories.subagent_started(
        state,
        parent_session_id="parent-registration-secret",
        child_session_id=child_session,
        child_subagent_id="subagent-secret-id",
    )

    events, lines = _manage_error_event_fields(caplog)
    assert len(events) == 1
    fields = events[0]
    assert fields["code"] == "db_error"
    assert fields["tool"] == "middleware"
    assert fields["mode"] == "auto"
    assert fields["stage"] == "engine"
    assert fields["session_hash"] == hashlib.sha256(child_session.encode()).hexdigest()[:12]
    assert "subagent registration detail" not in lines[0]
    assert "subagent-secret-id" not in lines[0]
    assert child_session not in lines[0]


def test_middleware_engine_protocol_failure_uses_normalized_engine_code(monkeypatch, caplog):
    ctx, _state = _register_with_llm(None)
    session = "protocol-secret-session"
    assert adapter.diagnostics.normalize_manage_error_code(EngineProtocolError("sensitive protocol detail")) == "engine_protocol"

    def broken_step(*_args, **_kwargs):
        raise EngineProtocolError("sensitive protocol detail")

    monkeypatch.setattr(adapter.factories, "_engine_step", broken_step)
    caplog.set_level(logging.INFO, logger=adapter.factories.logger.name)
    response = ctx.middlewares["llm_request"][0](
        request=_middleware_chat_request("protocol-call", _body("protocol", 120)),
        session_id=session,
        api_mode="chat_completions",
    )

    assert response is not None
    assert response.get("pending") is True
    events, lines = _manage_error_event_fields(caplog)
    assert len(events) == 1
    fields = events[0]
    assert fields["code"] == "engine_protocol"
    assert fields["tool"] == "middleware"
    assert fields["mode"] == "auto"
    assert fields["stage"] == "engine"
    assert "sensitive protocol detail" not in lines[0]
    assert session not in lines[0]


def test_middleware_error_telemetry_failure_preserves_fallback_and_exception_flow(monkeypatch):
    calls = []

    def broken_log_event(*args, **kwargs):
        calls.append((args, kwargs))
        raise RuntimeError("logging backend unavailable")

    ctx, _state = _register_with_llm(None)
    session = "best-effort-middleware-session"
    call_id = "best-effort-call"
    secret_body = "UNIQUE_BEST_EFFORT_BODY\n" + _body("best-effort", 120)
    _seed_hidden_middleware_item(ctx, session, call_id, secret_body)

    def broken_step(*_args, **_kwargs):
        raise DBError("sensitive database detail")

    monkeypatch.setattr(adapter.factories, "_engine_step", broken_step)
    monkeypatch.setattr(adapter.diagnostics, "log_event", broken_log_event)
    response = ctx.middlewares["llm_request"][0](
        request=_middleware_chat_request(call_id, secret_body),
        session_id=session,
        api_mode="chat_completions",
    )
    assert response is not None
    assert response.get("pending") is True
    assert secret_body not in json.dumps(response["request"], ensure_ascii=False)
    assert len(calls) == 1

    ctx2, state2 = _register_with_llm(None)

    def broken_adapter_session(*_args, **_kwargs):
        raise DBError("sensitive read detail")

    monkeypatch.setattr(state2.engine.store, "adapter_session", broken_adapter_session)
    with pytest.raises(DBError):
        ctx2.middlewares["llm_request"][0](
            request=_middleware_chat_request("fatal-call", _body("fatal", 120)),
            session_id="fatal-middleware-session",
            api_mode="chat_completions",
        )
    assert len(calls) == 2


def test_registration_refresh_failure_does_not_duplicate_tool_error(monkeypatch, caplog):
    ctx, state = _register_with_llm(None)

    def broken_register(*_args, **_kwargs):
        raise DBError("registration backend detail")

    monkeypatch.setattr(state.engine.store, "register_adapter", broken_register)
    monkeypatch.setattr(
        adapter.factories,
        "_engine_compact",
        lambda *_args, **_kwargs: SimpleNamespace(ok=False, error="db_error", plan=None),
    )
    caplog.set_level(logging.INFO, logger=adapter.factories.logger.name)
    result = json.loads(ctx.tools["hide_context"]["handler"](
        {"tool_call_id": "refresh-duplicate-call"},
        session_id="refresh-duplicate-session",
    ))

    assert result["error"] == "db_error"
    events, _lines = _manage_error_event_fields(caplog)
    assert len(events) == 1
    assert events[0]["code"] == "db_error"
    assert events[0]["tool"] == "hide"
    assert events[0]["mode"] == "hide"
    assert events[0]["stage"] == "engine"


def test_middleware_error_event_deduplicates_cascading_failures(monkeypatch, caplog):
    ctx, state = _register_with_llm(None)

    def broken_register(*_args, **_kwargs):
        raise DBError("registration failed first")

    def broken_step(*_args, **_kwargs):
        raise DBError("step failed second")

    monkeypatch.setattr(state.engine.store, "register_adapter", broken_register)
    monkeypatch.setattr(adapter.factories, "_engine_step", broken_step)
    caplog.set_level(logging.INFO, logger=adapter.factories.logger.name)
    response = ctx.middlewares["llm_request"][0](
        request=_middleware_chat_request("dedupe-call", _body("dedupe", 120)),
        session_id="dedupe-secret-session",
        api_mode="chat_completions",
    )

    assert response is not None
    assert response.get("pending") is True
    events, _lines = _manage_error_event_fields(caplog)
    assert len(events) == 1
    assert events[0]["code"] == "db_error"
    assert events[0]["tool"] == "middleware"
    assert events[0]["stage"] == "engine"


def test_middleware_message_unit_write_failure_emits_engine_event(monkeypatch, caplog):
    ctx, state = _register_with_llm(None)

    def broken_ensure_units(*_args, **_kwargs):
        raise DBError("message unit detail")

    monkeypatch.setattr(state.engine.store, "ensure_message_units", broken_ensure_units)
    caplog.set_level(logging.INFO, logger=adapter.factories.logger.name)
    response = ctx.middlewares["llm_request"][0](
        request=_middleware_chat_request("unit-call", _body("unit", 120)),
        session_id="unit-secret-session",
        api_mode="chat_completions",
    )

    assert response is not None
    events, lines = _manage_error_event_fields(caplog)
    assert len(events) == 1
    assert events[0]["code"] == "db_error"
    assert events[0]["tool"] == "middleware"
    assert events[0]["mode"] == "auto"
    assert events[0]["stage"] == "engine"
    assert "message unit detail" not in lines[0]
