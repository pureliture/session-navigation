"""Safety regressions use synthetic tool output, never real transcripts."""
from __future__ import annotations

import pytest

from session_navigation.model import SpanChoice
from session_navigation.policy import (
    RuleSpanSelector,
    check_refusal_reason,
    is_business_state_critical,
    is_destructive_command,
    is_protected_error,
)
from session_navigation.store import MemoryContextStore


def output_with(*evidence: str) -> str:
    lines = [
        f"ordinary output line {i:03d} without special evidence" for i in range(80)
    ]
    lines[40:40] = evidence
    return "\n".join(lines)


@pytest.mark.parametrize(
    "error",
    [
        "오류: 결제 기록 저장 실패. 아직 해결되지 않음",
        "처리 중 오류가 발생했습니다",
        "저장에 실패했습니다",
        "FAILED tests/test_payment.py::test_save - AssertionError",
        "  error: database unavailable",
        '{"exit_code": 1, "output": "not saved"}',
        "exit_code: -9",
        "Duplicate invoice INV-EXAMPLE-42 was issued.",
        "중복 청구가 발생했습니다. 확인되지 않은 청구입니다.",
    ],
)
def test_unresolved_errors_keep_entire_original(error: str, tmp_path):
    original = output_with(error)
    assert is_protected_error(original) is True
    assert check_refusal_reason(original) == "protected_error"

    store = MemoryContextStore(tmp_path / "state.sqlite3")
    result = store.compact(
        affinity="synthetic",
        tool_call_id="call",
        original=original,
        tool_name="terminal",
    )
    assert not result.ok
    assert result.error == "protected_error"
    assert store.items("synthetic") == ()
    assert store.visible_content("synthetic", "call", original) == original


@pytest.mark.parametrize(
    "evidence",
    [
        tuple(f"id: receipt-{i}" for i in range(14)),
        ("id: " + "x" * 300,),
        ("results/" + "a" * 235 + ".json",),
        tuple(f"results/artifact-{i}.json" for i in range(14)),
        tuple(f"id: receipt-{i}" for i in range(10))
        + tuple(f"results/artifact-{i}.json" for i in range(4)),
        ("648 passed, 1 warning in 75.20s",),
        ("제약: 운영 배포 금지",),
        ("Created record receipt-123",),
    ],
)
def test_required_evidence_is_never_silently_dropped(evidence: tuple[str, ...], tmp_path):
    original = output_with(*evidence)
    store = MemoryContextStore(tmp_path / "state.sqlite3")
    result = store.compact(
        affinity="synthetic",
        tool_call_id="call",
        original=original,
        tool_name="terminal",
    )
    visible = store.visible_content("synthetic", "call", original)
    assert all(line in visible for line in evidence)
    if result.ok:
        assert result.item is not None
        assert all(line in result.item.excerpt_lines for line in evidence)
    else:
        assert visible == original


@pytest.mark.parametrize("critical", [
    "배송 지연 사유: 도로 통제로 배차가 늦어졌습니다.",
    "Delivery delayed because the carrier missed pickup.",
    "점검 시간: 14:30~16:00, 결제 조회가 제한됩니다.",
    "Scheduled maintenance window 02:00-03:00 UTC; checkout unavailable.",
    "결제 상태 미확인: 승인 결과를 아직 받지 못했습니다.",
    "Payment status is pending verification; do not charge again.",
    "처리 결과: 요청이 거절됐고 재시도 대기 중입니다.",
    "Job ended with status unsuccessful, awaiting review.",
    "배송 지연은 해결됨. 이전 이유는 도로 통제였습니다.",
    "Payment dispute resolved after manual review.",
    "점검 완료 여부 불명확; 확인 전 재개하지 마세요.",
])
def test_business_state_and_reason_are_not_compacted_or_sent_to_selector(critical: str, tmp_path):
    original = output_with(critical)
    assert is_business_state_critical(original) is True
    store = MemoryContextStore(tmp_path / "state.sqlite3")
    result = store.compact(
        affinity="synthetic",
        tool_call_id="call",
        original=original,
        tool_name="terminal",
    )
    assert not result.ok
    assert result.error == "protected_error"
    assert store.visible_content("synthetic", "call", original) == original


def test_store_rejects_selector_that_omits_required_path(monkeypatch: pytest.MonkeyPatch, tmp_path):
    original = output_with("results/required.json")
    monkeypatch.setattr(
        RuleSpanSelector,
        "select",
        lambda self, text: SpanChoice(tuple(text.splitlines()[:5]), "rule"),
    )
    store = MemoryContextStore(tmp_path / "state.sqlite3")
    result = store.compact(
        affinity="synthetic",
        tool_call_id="call",
        original=original,
        tool_name="terminal",
    )
    assert not result.ok
    assert result.error == "verification_failed"
    assert store.items("synthetic") == ()
    assert store.visible_content("synthetic", "call", original) == original


def test_risky_line_too_long_for_excerpt_stays_original(tmp_path):
    critical = "배송 지연 사유: " + "도로 통제 " * 60
    original = output_with(critical)
    store = MemoryContextStore(tmp_path / "state.sqlite3")
    result = store.compact(
        affinity="synthetic",
        tool_call_id="call",
        original=original,
        tool_name="terminal",
    )
    assert not result.ok
    assert store.visible_content("synthetic", "call", original) == original

@pytest.mark.parametrize("command", [
    "rm -rf /tmp/x",
    "sudo rm -rf /tmp/x && echo ok",
    "sudo -u nobody rm -rf /tmp/x",
    "sudo --user=nobody /bin/rm file",
    "git reset --hard HEAD",
    "git -C /repo reset --hard HEAD",
    "git --git-dir=/r/.git reset --hard",
    "git clean -fdx",
    "env -u FOO git clean -f",
    "echo hi; rm file",
    "bash -c 'rm -rf /tmp/x'",
    "sh -lc \"git -C /r reset --hard\"",
])
def test_destructive_commands_detected(command: str):
    assert is_destructive_command("bash", {"command": command}) is True
    assert is_destructive_command("terminal", {"command": command}) is True


@pytest.mark.parametrize("command", [
    "ls -la",
    "git reset --soft HEAD",
    "git status",
    "git clean -ndx",
    "echo rm -rf",
    "bash -c \"echo hi\"",
    "bash --version",
])
def test_benign_commands_not_flagged(command: str):
    assert is_destructive_command("bash", {"command": command}) is False


def test_denylist_ignores_non_shell_tools():
    assert is_destructive_command("read", {"path": "x"}) is False
    assert is_destructive_command("read_file", {"path": "x"}) is False


@pytest.mark.parametrize("benign_line", [
    "export interface AgentState { status: 'idle' | 'running'; window: number; reason?: string }",
    "Read /workspace/lbrain-delivery-repair/docs/architecture.md because state changed",
    "배포 파이프라인 상태 점검 및 오류 코드 매핑 문서 (승인 절차 포함, 제한 시간 30초)",
    "Merge conflict marker helper: lists unresolved merge blocks when requested",
])
def test_ordinary_code_and_docs_are_not_rejected_as_protected_error(benign_line: str):
    original = output_with(benign_line)
    assert is_protected_error(original) is False
    assert is_business_state_critical(original) is False
    assert check_refusal_reason(original) is None


def test_benign_cli_assignments_and_exports_are_not_rejected_as_sensitive():
    from session_navigation.model import ToolResultRecord, compute_invocation_digest, compute_sha256
    from session_navigation.policy import refusal_reason

    body = output_with("648 passed in 12.3s")
    for cmd in (
        "PYTHONPATH=. pytest --timeout=10 -k status",
        "export PATH=/usr/local/bin:$PATH && kubectl get pods -n default -l app=neurons",
        "python3 -c \"import urllib.request; urllib.request.urlopen('https://example.com?per_page=10', timeout=5)\"",
    ):
        inv = {"tool_name": "bash", "arguments": {"command": cmd}}
        rec = ToolResultRecord(
            call_id="c1",
            content=body,
            content_sha256=compute_sha256(body),
            invocation=inv,
            invocation_digest=compute_invocation_digest(inv),
            status="ok",
        )
        assert refusal_reason(rec) is None
    for secret_cmd in (
        "OPENAI_API_KEY=sk-12345 pytest",
        "curl -H 'Authorization: Bearer tok_xyz' https://api.example.com",
        "gh auth login --with-token && cli --token abc",
    ):
        inv = {"tool_name": "bash", "arguments": {"command": secret_cmd}}
        rec = ToolResultRecord(
            call_id="c2",
            content=body,
            content_sha256=compute_sha256(body),
            invocation=inv,
            invocation_digest=compute_invocation_digest(inv),
            status="ok",
        )
        assert refusal_reason(rec) == "sensitive_invocation"


def test_sensitive_pattern_boundaries_and_linear_time_on_64kb_identifiers():
    import time
    from session_navigation.policy import contains_sensitive_pattern

    # Positive detections remain intact up to the 64-char identifier run bound.
    assert contains_sensitive_pattern("OPENAI_API_KEY=sk-12345") is True
    assert contains_sensitive_pattern("GH_TOKEN=ghp_abc") is True
    assert contains_sensitive_pattern(("a" * 63) + "_token_" + ("b" * 63) + "=val") is True
    assert contains_sensitive_pattern(("a" * 64) + "_token_" + ("b" * 64) + "=val") is False
    assert contains_sensitive_pattern("Authorization: Bearer tok_123") is True
    assert contains_sensitive_pattern("https://user:pass@example.com/path") is True
    assert contains_sensitive_pattern("cli --token abc") is True
    assert contains_sensitive_pattern("PYTHONPATH=. pytest --timeout=10 -k status") is False

    # Long identifier runs beyond 64 chars must not exhibit quadratic backtracking.
    for payload in (
        "token" * 13107,
        ("a" * 32768) + "token" + ("a" * 32768),
        "a" * 65536,
    ):
        started = time.perf_counter()
        result = contains_sensitive_pattern(payload)
        elapsed = time.perf_counter() - started
        assert isinstance(result, bool)
        assert elapsed < 0.5, f"contains_sensitive_pattern took {elapsed:.3f}s on {len(payload)}-char input"
