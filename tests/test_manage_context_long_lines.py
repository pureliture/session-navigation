"""Regression coverage for hiding outputs whose lines exceed the excerpt limit."""

import json

import pytest

from _adapter_loader import hermes_adapter
from test_hermes_nav import FakeCtx

from session_navigation.compaction import evaluate_compaction
from session_navigation.engine import SessionNavigationEngine
from session_navigation.model import (
    Scope,
    SpanChoice,
    ToolResultRecord,
    compute_invocation_digest,
    compute_sha256,
)
from session_navigation.policy import MAX_EVIDENCE_BYTES, RuleSpanSelector, render_compaction

adapter = hermes_adapter()


def _record(content: str, call_id: str = "long-call", tool_name: str = "terminal") -> ToolResultRecord:
    args = {"command": "synthetic"} if tool_name == "terminal" else {"name": "synthetic"}
    invocation = {"tool_name": tool_name, "arguments": args}
    return ToolResultRecord(
        call_id=call_id,
        content=content,
        content_sha256=compute_sha256(content),
        invocation=invocation,
        invocation_digest=compute_invocation_digest(invocation),
        status="ok",
    )


def _compact(content: str, call_id: str = "long-call", tool_name: str = "terminal"):
    engine = SessionNavigationEngine()
    scope = Scope("hermes", "test", f"long-lines-{call_id}")
    return engine.compact_sync(scope, _record(content, call_id, tool_name))


def _pad_to_bytes(prefix: str, byte_length: int) -> str:
    padding = byte_length - len(prefix.encode("utf-8"))
    assert padding >= 0
    return prefix + "e" * padding


def _large_filler_lines(count: int = 280) -> list[str]:
    return [f"routine filler {index:03d} " + "f" * 160 for index in range(count)]


def test_engine_hides_output_when_every_line_exceeds_excerpt_limit():
    content = "\n".join(f"routine-{index:02d}-" + "x" * 300 for index in range(24))

    result = _compact(content)

    assert result.ok, result.error
    assert result.plan is not None
    assert len(result.plan.replacement_text.encode("utf-8")) < len(content.encode("utf-8"))
    assert "truncated" in result.plan.replacement_text
    assert "bytes omitted" in result.plan.replacement_text


def test_engine_hides_single_line_minified_json():
    content = json.dumps(
        {"kind": "synthetic", "payload": "x" * 1450},
        separators=(",", ":"),
    )
    assert len(content.encode("utf-8")) > 1400

    result = _compact(content, "single-json", "tool_describe")

    assert result.ok, result.error
    assert result.plan is not None
    assert "bytes omitted" in result.plan.replacement_text
    assert len(result.plan.replacement_text.encode("utf-8")) < len(content.encode("utf-8"))


@pytest.mark.parametrize("line_length", [240, 241])
def test_engine_excerpt_line_length_boundary(line_length):
    lines = []
    for index in range(24):
        prefix = f"boundary-{index:02d}-"
        lines.append(prefix + "x" * (line_length - len(prefix)))
    content = "\n".join(lines)
    assert all(len(line) == line_length for line in lines)

    result = _compact(content, f"boundary-{line_length}")

    assert result.ok, result.error
    assert result.plan is not None
    assert len(result.plan.replacement_text.encode("utf-8")) < len(content.encode("utf-8"))


@pytest.mark.parametrize("content,expected_error", [("", "not_long"), ("short single line", "not_long")])
def test_engine_empty_and_short_single_line_keep_existing_refusal(content, expected_error):
    result = _compact(content, "short-input")

    assert result.ok is False
    assert result.error == expected_error


def test_engine_hides_one_overlong_line_with_truncation_marker():
    content = "single-" + "x" * 1000

    result = _compact(content, "one-long-line")

    assert result.ok, result.error
    assert result.plan is not None
    assert "truncated" in result.plan.replacement_text
    assert "bytes omitted" in result.plan.replacement_text


def test_engine_hides_whole_evidence_line_in_overlong_output():
    evidence_path = "artifacts/result.json"
    evidence_line = "l" * 130 + " " + evidence_path + " " + "m" * 180
    long_lines = []
    for index in range(24):
        if index == 10:
            long_lines.append(evidence_line)
        else:
            long_lines.append(f"routine-{index:02d}-" + "x" * 300)
    content = "\n".join(long_lines)
    engine = SessionNavigationEngine()
    scope = Scope("hermes", "test", "long-lines-evidence-retention")
    record = _record(content, "long-evidence")

    result = engine.compact_sync(scope, record)

    assert result.ok, result.error
    assert result.item is not None
    assert evidence_line in result.item.excerpt_lines
    assert f"line 11 truncated" not in result.item.compacted
    assert f"Original excerpt: {evidence_line}" in result.item.compacted
    assert engine.restore(scope, result.item.item_id).ok


def test_engine_hides_1_5kb_evidence_line_verbatim_in_50kb_output():
    evidence_line = _pad_to_bytes("evidence artifacts/result.json ", 1500)
    lines = _large_filler_lines()
    lines.insert(140, evidence_line)
    content = "\n".join(lines)
    assert len(content.encode("utf-8")) >= 50_000

    result = _compact(content, "long-evidence-worthwhile")

    assert result.ok, result.error
    assert result.item is not None
    assert result.plan is not None
    assert evidence_line in result.item.excerpt_lines
    assert len(result.plan.replacement_text.encode("utf-8")) < len(content.encode("utf-8"))


def test_keep_line_inside_long_evidence_is_retained_with_the_whole_line():
    evidence_line = _pad_to_bytes("keep-token artifacts/result.json ", 1500)
    lines = _large_filler_lines()
    lines.insert(100, evidence_line)
    content = "\n".join(lines)
    engine = SessionNavigationEngine()
    scope = Scope("hermes", "test", "long-evidence-keep-line")

    result = engine.compact_sync(scope, _record(content, "long-evidence-keep"), keep_lines=["keep-token"])

    assert result.ok, result.error
    assert result.item is not None
    assert evidence_line in result.item.excerpt_lines
    assert "truncated" not in result.item.compacted


def test_engine_refuses_not_worthwhile_when_evidence_is_the_whole_output():
    evidence_line = _pad_to_bytes("evidence artifacts/result.json ", 1500)
    engine = SessionNavigationEngine()
    scope = Scope("hermes", "test", "long-lines-not-worthwhile")
    record = _record(evidence_line, "evidence-only")

    result = engine.compact_sync(scope, record)

    assert result.ok is False
    assert result.error == "not_worthwhile"
    assert engine.store.visible_content(scope, "evidence-only", evidence_line) == evidence_line


def test_engine_refuses_evidence_dominates_over_evidence_budget():
    per_line = MAX_EVIDENCE_BYTES // 4 + 1
    evidence_lines = [
        _pad_to_bytes(f"evidence artifacts/result-{index}.json ", per_line)
        for index in range(4)
    ]
    assert sum(len(line.encode("utf-8")) for line in evidence_lines) > MAX_EVIDENCE_BYTES
    lines = _large_filler_lines()
    lines[100:100] = evidence_lines
    content = "\n".join(lines)

    result = _compact(content, "evidence-dominates")

    assert result.ok is False
    assert result.error == "evidence_dominates"


def test_engine_accepts_evidence_exactly_at_evidence_budget_boundary():
    per_line = MAX_EVIDENCE_BYTES // 4
    evidence_lines = [
        _pad_to_bytes(f"evidence artifacts/result-{index}.json ", per_line)
        for index in range(4)
    ]
    assert sum(len(line.encode("utf-8")) for line in evidence_lines) == MAX_EVIDENCE_BYTES
    lines = _large_filler_lines()
    lines[100:100] = evidence_lines
    content = "\n".join(lines)

    result = _compact(content, "evidence-budget-boundary")

    assert result.ok, result.error
    assert result.item is not None
    for line in evidence_lines:
        assert line in result.item.excerpt_lines


def test_evidence_budget_uses_utf8_bytes_not_character_count():
    evidence_line = "artifacts/result.json " + "한" * 30
    assert len(evidence_line) < 100
    assert len(evidence_line.encode("utf-8")) > 100
    selector = RuleSpanSelector(max_evidence_bytes=100)

    choice = selector.select(evidence_line)

    assert choice is None
    assert selector.last_refusal == "evidence_dominates"


def test_replacement_exactly_ninety_percent_is_not_worthwhile():
    item_id = "item_0123456789abcdef"
    excerpt_line = "xxxxx"
    replacement = render_compaction(item_id, (excerpt_line,))
    while len(replacement.encode("utf-8")) % 9:
        excerpt_line += "x"
        replacement = render_compaction(item_id, (excerpt_line,))
    original_length = len(replacement.encode("utf-8")) * 10 // 9
    original = excerpt_line + "\n" + "y" * (original_length - len(excerpt_line) - 1)
    baseline = SpanChoice((excerpt_line,), "rule")

    _choice, _rendered, error = evaluate_compaction(
        original=original,
        item_id=item_id,
        rule_source=original,
        baseline=baseline,
        choice=None,
        allow_truncated_previews=True,
    )

    assert error == "not_worthwhile"


def test_replacement_just_below_ninety_percent_can_hide():
    excerpt_line = "xxxxx"
    item_id = "item_0123456789abcdef"
    replacement = render_compaction(item_id, (excerpt_line,))
    original_length = len(replacement.encode("utf-8")) * 10 // 9 + 1
    original = excerpt_line + "\n" + "y" * (original_length - len(excerpt_line) - 1)
    baseline = SpanChoice((excerpt_line,), "rule")

    choice, rendered, error = evaluate_compaction(
        original=original,
        item_id=item_id,
        rule_source=original,
        baseline=baseline,
        choice=None,
        allow_truncated_previews=True,
    )

    assert error is None
    assert choice is baseline
    assert rendered == replacement


def test_manage_context_hide_reports_new_refusal_codes():
    evidence_only = _pad_to_bytes("evidence artifacts/result.json ", 1500)
    per_line = MAX_EVIDENCE_BYTES // 4 + 1
    dominant_evidence = [
        _pad_to_bytes(f"evidence artifacts/result-{index}.json ", per_line)
        for index in range(4)
    ]
    dominant_lines = _large_filler_lines()
    dominant_lines[100:100] = dominant_evidence
    bodies = {
        "manage-evidence-only": evidence_only,
        "manage-evidence-dominates": "\n".join(dominant_lines),
    }
    ctx = FakeCtx(config={"enabled": True})
    adapter.plugin.register(ctx)
    session = "manage-long-evidence-refusals"
    messages = []
    for call_id, body in bodies.items():
        messages.extend([
            {"role": "assistant", "content": None, "tool_calls": [{"id": call_id, "type": "function", "function": {
                "name": "terminal", "arguments": json.dumps({"command": "synthetic"})}}]},
            {"role": "tool", "tool_call_id": call_id, "content": body},
        ])
    ctx.middlewares["llm_request"][0](
        request={"messages": messages},
        session_id=session,
        api_mode="chat_completions",
    )

    result = json.loads(ctx.tools["manage_context"]["handler"](
        {"tool_call_ids": list(bodies), "action": "hide"},
        session_id=session,
    ))

    rows = {row["tool_call_id"]: row for row in result["items"]}
    assert rows["manage-evidence-only"]["error"] == "not_worthwhile"
    assert rows["manage-evidence-dominates"]["error"] == "evidence_dominates"


def test_manage_context_fallback_retains_all_evidence_when_count_exceeds_cap():
    long_evidence = _pad_to_bytes("evidence artifacts/result-long.json ", 1500)
    evidence_lines = [long_evidence] + [
        f"evidence artifacts/result-{index:02d}.json" for index in range(20)
    ]
    assert len(evidence_lines) > 20
    lines = _large_filler_lines()
    lines[80:80] = evidence_lines
    content = "\n".join(lines)
    ctx = FakeCtx(config={"enabled": True})
    state = adapter.plugin.register(ctx)
    session = "manage-fallback-evidence-retention"
    messages = [
        {"role": "assistant", "content": None, "tool_calls": [{"id": "fallback-evidence", "type": "function", "function": {
            "name": "terminal", "arguments": json.dumps({"command": "synthetic"})}}]},
        {"role": "tool", "tool_call_id": "fallback-evidence", "content": content},
    ]
    ctx.middlewares["llm_request"][0](
        request={"messages": messages},
        session_id=session,
        api_mode="chat_completions",
    )

    result = json.loads(ctx.tools["manage_context"]["handler"](
        {"tool_call_ids": ["fallback-evidence"], "action": "hide"},
        session_id=session,
    ))

    row = result["items"][0]
    assert row["ok"] is True, row
    scope = adapter.factories.scope_for(state, session)
    item = state.engine.store.get(scope, row["item_id"])
    assert item is not None
    for line in evidence_lines:
        assert line in item.excerpt_lines
    assert long_evidence in item.compacted


def test_manage_context_fallback_enforces_evidence_budget_when_count_exceeds_cap():
    per_line = MAX_EVIDENCE_BYTES // 21 + 1
    evidence_lines = [
        _pad_to_bytes(f"evidence artifacts/result-{index:02d}.json ", per_line)
        for index in range(21)
    ]
    assert sum(len(line.encode("utf-8")) for line in evidence_lines) > MAX_EVIDENCE_BYTES
    lines = _large_filler_lines()
    lines[80:80] = evidence_lines
    content = "\n".join(lines)
    ctx = FakeCtx(config={"enabled": True})
    adapter.plugin.register(ctx)
    session = "manage-fallback-evidence-budget"
    messages = [
        {"role": "assistant", "content": None, "tool_calls": [{"id": "fallback-budget", "type": "function", "function": {
            "name": "terminal", "arguments": json.dumps({"command": "synthetic"})}}]},
        {"role": "tool", "tool_call_id": "fallback-budget", "content": content},
    ]
    ctx.middlewares["llm_request"][0](
        request={"messages": messages},
        session_id=session,
        api_mode="chat_completions",
    )

    result = json.loads(ctx.tools["manage_context"]["handler"](
        {"tool_call_ids": ["fallback-budget"], "action": "hide"},
        session_id=session,
    ))

    assert result["items"][0]["error"] == "evidence_dominates"


def test_manage_context_fallback_reports_not_worthwhile_when_evidence_is_most_of_output():
    evidence_lines = [
        f"evidence artifacts/result-{index:02d}.json xxxxxxxx" for index in range(21)
    ]
    content = "\n".join(evidence_lines)
    assert len(content.encode("utf-8")) >= 800
    ctx = FakeCtx(config={"enabled": True})
    adapter.plugin.register(ctx)
    session = "manage-fallback-not-worthwhile"
    messages = [
        {"role": "assistant", "content": None, "tool_calls": [{"id": "fallback-not-worthwhile", "type": "function", "function": {
            "name": "terminal", "arguments": json.dumps({"command": "synthetic"})}}]},
        {"role": "tool", "tool_call_id": "fallback-not-worthwhile", "content": content},
    ]
    ctx.middlewares["llm_request"][0](
        request={"messages": messages},
        session_id=session,
        api_mode="chat_completions",
    )

    result = json.loads(ctx.tools["manage_context"]["handler"](
        {"tool_call_ids": ["fallback-not-worthwhile"], "action": "hide"},
        session_id=session,
    ))

    assert result["items"][0]["error"] == "not_worthwhile"


def test_manage_context_hide_applies_rows_for_overlong_outputs():
    ctx = FakeCtx(config={"enabled": True})
    adapter.plugin.register(ctx)
    session = "manage-long-lines"
    bodies = {
        "terminal-long": "\n".join(f"routine-{index:02d}-" + "x" * 300 for index in range(24)),
        "describe-json": json.dumps(
            {"kind": "synthetic", "payload": "x" * 1450},
            separators=(",", ":"),
        ),
    }
    invocations = {
        "terminal-long": ("terminal", {"command": "synthetic-log-grep"}),
        "describe-json": ("tool_describe", {"name": "synthetic_tool"}),
    }
    messages = []
    for call_id, body in bodies.items():
        tool_name, args = invocations[call_id]
        messages.extend([
            {"role": "assistant", "content": None, "tool_calls": [{"id": call_id, "type": "function", "function": {
                "name": tool_name, "arguments": json.dumps(args)}}]},
            {"role": "tool", "tool_call_id": call_id, "content": body},
        ])
    ctx.middlewares["llm_request"][0](
        request={"messages": messages},
        session_id=session,
        api_mode="chat_completions",
    )

    result = json.loads(ctx.tools["manage_context"]["handler"](
        {"tool_call_ids": list(bodies), "action": "hide"},
        session_id=session,
    ))

    rows = {row["tool_call_id"]: row for row in result["items"]}
    assert rows["terminal-long"]["ok"] is True
    assert rows["describe-json"]["ok"] is True
    assert result["applied"] == 2
    assert result["failed"] == 0
    assert result["ok"] is True
