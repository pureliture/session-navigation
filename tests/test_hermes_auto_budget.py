"""Auto cleanup source selection, budget, deadline, and utilization contracts."""
from __future__ import annotations

import json
import time
from types import SimpleNamespace

import pytest

from _adapter_loader import hermes_adapter
from session_navigation.reminders import BoundaryReminders
from test_hermes_nav import FakeCtx

adapter = hermes_adapter()
plugin = adapter.plugin


class SequenceLlm:
    def __init__(self, clock=None, total_tokens=15):
        self.requests = []
        self.clock = clock
        self.total_tokens = total_tokens

    def complete(self, *, messages, **_kwargs):
        self.requests.append(messages)
        if self.clock is not None:
            self.clock[0] += 200.0
        prompt = messages[-1]["content"]
        steps = {}
        ids = []
        for block in prompt.split("--- call_id: ")[1:]:
            call_id = block.split(" | ")[0].strip()
            first_line = block.split("---\n", 1)[1].splitlines()[0].strip()
            steps[call_id] = first_line
            ids.append(call_id)
        return SimpleNamespace(
            text=json.dumps({
                "sequence_summary": f"Connected findings across {', '.join(ids)}.",
                "steps": steps,
            }),
            usage=SimpleNamespace(input_tokens=10, output_tokens=5, total_tokens=self.total_tokens, cost_usd=0.0),
            audit={"id": f"seq-{len(self.requests)}"},
        )


def _ctx(llm):
    ctx = FakeCtx(config={"enabled": True})
    ctx.llm = llm
    state = plugin.register(ctx)
    return ctx, state


def _body(label, rows, width=20):
    return "\n".join(f"{label} row {i:04d} detail value {i} " + "x" * width for i in range(rows))


def _seed(ctx, session, specs):
    messages = []
    for call_id, body in specs:
        messages.extend([
            {"role": "assistant", "content": None, "tool_calls": [{"id": call_id, "type": "function", "function": {
                "name": "read_file", "arguments": json.dumps({"path": f"{call_id}.txt"})}}]},
            {"role": "tool", "tool_call_id": call_id, "content": body},
        ])
    ctx.middlewares["llm_request"][0](request={"messages": messages}, session_id=session, api_mode="chat_completions")


def _manage(ctx, session, ids, action="auto"):
    return json.loads(ctx.tools["manage_context"]["handler"](
        {"tool_call_ids": ids, "action": action}, session_id=session,
    ))


def _high_pressure(state, session):
    state.usage.observe(
        session_id=session,
        usage={"prompt_tokens": 50_000},
        context_length=65_536,
    )


def test_auto_skips_small_results_and_reports_selection_modes():
    llm = SequenceLlm()
    ctx, state = _ctx(llm)
    session = "auto-small"
    small = _body("small", 28, 12)
    large = _body("large", 430, 20)
    assert 800 < len(small.encode()) < 4096
    assert len(large.encode()) > 16_000
    _seed(ctx, session, [("small-call", small), ("large-call", large)])
    _high_pressure(state, session)
    result = _manage(ctx, session, ["small-call", "large-call"], "auto")
    rows = {row["tool_call_id"]: row for row in result["items"]}
    assert rows["small-call"]["mode"] == "hide"
    assert rows["small-call"]["hide_reason"] == "small_result"
    assert rows["large-call"]["mode"] == "summarize"
    assert "hide_reason" not in rows["large-call"]
    prompt = llm.requests[0][-1]["content"]
    assert "large-call" in prompt
    assert "small-call" not in prompt
    assert result["summarized"] == 1
    assert result["hidden"] == 1
    assert result["hide_reasons"] == {"small_result": 1}


def test_auto_budget_selects_largest_first_and_rule_hides_overflow(monkeypatch):
    monkeypatch.setattr(adapter.factories, "AUTO_SUMMARY_TOKEN_BUDGET", 10**9)
    llm = SequenceLlm()
    ctx, state = _ctx(llm)
    session = "auto-budget"
    specs = []
    # Small entries appear first in transcript order; largest-first selection must
    # still give the sixteen larger entries priority over them.
    specs.extend([(f"small-{i}", _body(f"budget-small-{i}", 100, 15)) for i in range(2)])
    specs.extend([(f"large-{i}", _body(f"budget-large-{i}", 140, 15)) for i in range(16)])
    assert all(len(body.encode()) >= 4096 for _cid, body in specs)
    assert sum(min(len(body.encode()), adapter.factories.AUTO_SUMMARY_STEP_COST_CAP) for _cid, body in specs) > adapter.factories.AUTO_SUMMARY_SOURCE_BUDGET_BYTES
    _seed(ctx, session, specs)
    _high_pressure(state, session)
    ids = [call_id for call_id, _body in specs]
    result = _manage(ctx, session, ids, "auto")
    rows = {row["tool_call_id"]: row for row in result["items"]}
    assert rows["small-0"]["hide_reason"] == "summary_budget"
    assert rows["small-1"]["hide_reason"] == "summary_budget"
    assert rows["small-0"]["mode"] == "hide"
    assert all("hide_reason" not in rows[f"large-{i}"] or rows[f"large-{i}"].get("hide_reason") != "summary_budget" for i in range(16))
    prompt_text = "\n".join(request[-1]["content"] for request in llm.requests)
    assert "small-0" not in prompt_text and "small-1" not in prompt_text


def test_auto_deadline_stops_later_chunks_and_marks_rows():
    clock = [1000.0]
    llm = SequenceLlm(clock)
    ctx, state = _ctx(llm)
    session = "auto-deadline"
    specs = [(f"d{i}", _body(f"deadline-{i}", 260, 15)) for i in range(5)]
    _seed(ctx, session, specs)
    _high_pressure(state, session)
    real_monotonic = time.monotonic
    clock[0] = real_monotonic()
    with pytest.MonkeyPatch.context() as monkeypatch:
        monkeypatch.setattr(time, "monotonic", lambda: clock[0])
        result = _manage(ctx, session, [call_id for call_id, _body in specs], "auto")
    assert len(llm.requests) == 1
    assert result["llm_calls"] == 1
    rows = {row["tool_call_id"]: row for row in result["items"]}
    deadline_rows = [row for row in rows.values() if row.get("hide_reason") == "summary_deadline"]
    assert deadline_rows
    assert all(row["mode"] == "hide" for row in deadline_rows)


def test_explicit_summarize_ignores_small_result_threshold():
    llm = SequenceLlm()
    ctx, state = _ctx(llm)
    session = "explicit-small"
    small = _body("explicit-small", 28, 12)
    assert len(small.encode()) < 4096
    _seed(ctx, session, [("small-explicit", small)])
    result = _manage(ctx, session, ["small-explicit"], "summarize")
    assert llm.requests
    assert "small-explicit" in llm.requests[0][-1]["content"]
    row = result["items"][0]
    assert row["ok"] is True and row["mode"] == "summarize"


def test_hide_action_never_reports_hide_reasons():
    ctx, state = _ctx(SequenceLlm())
    session = "plain-hide"
    body = _body("plain-hide", 100, 15)
    _seed(ctx, session, [("hide-me", body)])
    result = _manage(ctx, session, ["hide-me"], "hide")
    assert result["items"][0]["ok"] is True
    assert all("hide_reason" not in row for row in result["items"])
    assert "hide_reasons" not in result


def test_reminders_fire_regardless_of_window_utilization():
    candidates = [{"tool_call_id": "c", "tool_name": "read_file", "hint": "x.txt", "bytes_size": 40_000, "turn": 1}]
    low_utilization = BoundaryReminders()
    note, reason, total, total_bytes = low_utilization.note_with_reason(
        "util", "turn-1", 100_000, 900_000, candidates, after_tool=True,
    )
    assert note is not None and (reason, total, total_bytes) == ("fired", 1, 40_000)

    high_utilization = BoundaryReminders()
    note, reason, _total, _total_bytes = high_utilization.note_with_reason(
        "util", "turn-1", 300_000, 900_000, candidates, after_tool=True,
    )
    assert note is not None and reason == "fired"

    unknown_tokens = BoundaryReminders()
    assert unknown_tokens.note_with_reason("u0", "t", 0, 900_000, candidates, after_tool=True)[1] == "fired"
    unknown_window = BoundaryReminders()
    assert unknown_window.note_with_reason("uw", "t", 100_000, None, candidates, after_tool=True)[1] == "fired"


def test_auto_hides_large_results_when_context_pressure_is_unknown_or_low():
    for label, prompt_tokens in (("unknown", None), ("low", 30_000)):
        llm = SequenceLlm()
        ctx, state = _ctx(llm)
        session = f"pressure-{label}"
        large = _body(f"pressure-{label}", 180, 15)
        assert len(large.encode()) >= 4096
        _seed(ctx, session, [(f"large-{label}", large)])
        if prompt_tokens is not None:
            state.usage.observe(
                session_id=session,
                usage={"prompt_tokens": prompt_tokens},
                context_length=65_536,
            )
        result = _manage(ctx, session, [f"large-{label}"], "auto")
        row = result["items"][0]
        assert row["ok"] is True
        assert row["mode"] == "hide"
        assert row["hide_reason"] == "low_context_pressure"
        assert llm.requests == []


def test_auto_small_result_reason_wins_when_pressure_is_unknown():
    ctx, state = _ctx(SequenceLlm())
    session = "pressure-small-wins"
    small = _body("pressure-small", 28, 12)
    assert len(small.encode()) < 4096
    _seed(ctx, session, [("small-pressure", small)])
    result = _manage(ctx, session, ["small-pressure"], "auto")
    assert result["items"][0]["hide_reason"] == "small_result"


def test_auto_custom_per_item_summarizer_is_not_used_without_budget_support():
    ctx, state = _ctx(SequenceLlm())

    class PerItemOnly:
        async def summarize(self, *_args, **_kwargs):
            raise AssertionError("auto must not call a per-item-only summarizer")

    state.summarizer = PerItemOnly()
    session = "custom-per-item-auto"
    large = _body("custom-large", 180, 15)
    _seed(ctx, session, [("custom-large", large)])
    _high_pressure(state, session)
    result = _manage(ctx, session, ["custom-large"], "auto")
    row = result["items"][0]
    assert row["ok"] is True
    assert row["mode"] == "hide"
    assert row["hide_reason"] == "summary_unavailable"


def test_auto_token_budget_stops_later_chunk_before_model_call():
    llm = SequenceLlm(total_tokens=adapter.factories.AUTO_SUMMARY_TOKEN_BUDGET)
    ctx, state = _ctx(llm)
    session = "auto-token-budget"
    specs = [(f"tb{i}", _body(f"token-budget-{i}", 260, 15)) for i in range(5)]
    _seed(ctx, session, specs)
    _high_pressure(state, session)
    result = _manage(ctx, session, [call_id for call_id, _body in specs], "auto")
    assert len(llm.requests) == 1
    assert result["llm_calls"] == 1
    rows = {row["tool_call_id"]: row for row in result["items"]}
    budget_rows = [row for row in rows.values() if row.get("hide_reason") == "summary_budget"]
    assert budget_rows
    assert all(row["mode"] == "hide" for row in budget_rows)
    assert not any(row.get("hide_reason") == "summary_deadline" for row in rows.values())
