"""Regression coverage for hiding outputs whose lines exceed the excerpt limit."""

import json

import pytest

from _adapter_loader import hermes_adapter
from test_hermes_nav import FakeCtx

from session_navigation.engine import SessionNavigationEngine
from session_navigation.model import (
    Scope,
    ToolResultRecord,
    compute_invocation_digest,
    compute_sha256,
)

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


def test_engine_refuses_to_truncate_evidence_in_overlong_lines():
    evidence_path = "artifacts/result.json"
    long_lines = []
    for index in range(24):
        if index == 10:
            long_lines.append("l" * 130 + " " + evidence_path + " " + "m" * 180)
        else:
            long_lines.append(f"routine-{index:02d}-" + "x" * 300)
    content = "\n".join(long_lines)
    engine = SessionNavigationEngine()
    scope = Scope("hermes", "test", "long-lines-evidence-refusal")
    record = _record(content, "long-evidence")

    result = engine.compact_sync(scope, record)

    assert result.ok is False
    assert result.error == "evidence_line_too_long"
    assert engine.store.visible_content(scope, "long-evidence", content) == content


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
