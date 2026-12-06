"""Hermes usage-ledger and structured-event observability contracts."""
from __future__ import annotations

import hashlib
import json
import logging
from types import SimpleNamespace

from _adapter_loader import hermes_adapter
from test_hermes_nav import FakeCtx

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
