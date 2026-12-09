"""Hermes adapter summarizer backed by the host ``ctx.llm`` facade (D5)."""

from __future__ import annotations

import hashlib
import json
import logging
import time
import uuid
from typing import Any, Callable

from session_navigation.policy import required_evidence_lines
from session_navigation.summary import (
    chunk_sequence_steps,
    compose_hybrid_slot_summaries,
    sequence_summary_prompt,
    summary_feedback,
    summary_source,
    validate_sequence_chunk,
    validate_summary_text,
)
from session_navigation.transport import Summarizer, SummarizerError, SummarizerUnavailable
from .diagnostics import log_event
from .usage import estimate_tokens

logger = logging.getLogger(__name__)
_USAGE_LEDGER_WRITE_FAILED = "write_failed"

_KNOWN_CTX_LLM_ERROR_CODES = frozenset({
    "missing_text",
    "invalid_json",
    "invalid_schema",
    "verification_failed",
    "summarizer_unavailable",
    "summary_deadline",
    "summary_budget",
    "request_failed",
    "timeout",
    "rate_limited",
    "context_length_exceeded",
    "authentication_failed",
    "permission_denied",
    "model_unavailable",
})


def _usage_count(usage: Any, name: str) -> int | None:
    value = getattr(usage, name, None) if usage is not None else None
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        return None
    return value


def _llm_reason(exc: BaseException) -> str:
    reason = getattr(exc, "reason", None) or getattr(exc, "code", None)
    if isinstance(reason, str) and reason in _KNOWN_CTX_LLM_ERROR_CODES:
        return reason
    return "request_failed"


def record_llm_usage(store: Any, scope_key: str | None, kind: str, result: Any) -> int:
    usage = getattr(result, "usage", None)
    prompt_tokens = _usage_count(usage, "input_tokens") or 0
    completion_tokens = _usage_count(usage, "output_tokens") or 0
    total_tokens = _usage_count(usage, "total_tokens") or 0
    if total_tokens == 0:
        total_tokens = prompt_tokens + completion_tokens
    if total_tokens == 0:
        return 0
    record_call = getattr(store, "record_call", None)
    if store is None or not callable(record_call):
        return total_tokens
    cost_usd = getattr(usage, "cost_usd", None) if usage is not None else None
    audit = getattr(result, "audit", None)
    response_id = (audit.get("response_id") or audit.get("id")) if isinstance(audit, dict) else None
    if isinstance(response_id, str) and response_id:
        digest = hashlib.sha256(response_id.encode("utf-8", "replace")).hexdigest()
        call_key = f"{kind}:{digest}"
    else:
        call_key = f"{kind}:{uuid.uuid4().hex}"
    try:
        record_call(
            scope_key if isinstance(scope_key, str) else "",
            call_key,
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            total_tokens=total_tokens,
            cost_usd=cost_usd,
            recorded_at=time.time(),
        )
    except Exception:
        log_event(logger, "usage_ledger", level=logging.WARNING, kind=kind, **{"error": _USAGE_LEDGER_WRITE_FAILED})
    return total_tokens


def complete_with_usage(llm: Any, store: Any, scope_key: str | None, kind: str, **kwargs: Any) -> tuple[Any, int]:
    started = time.monotonic()
    try:
        result = llm.complete(**kwargs)
    except Exception:
        log_event(logger, "llm", kind=kind, outcome="request_failed", elapsed_ms=int((time.monotonic() - started) * 1000))
        raise
    elapsed_ms = int((time.monotonic() - started) * 1000)
    tokens = record_llm_usage(store, scope_key, kind, result)
    usage = getattr(result, "usage", None)
    log_event(logger, "llm", kind=kind, outcome="returned", elapsed_ms=elapsed_ms, total_tokens=tokens,
              cache_read_tokens=_usage_count(usage, "cache_read_tokens"),
              cache_write_tokens=_usage_count(usage, "cache_write_tokens"))
    return result, tokens


class CtxLlmSummarizer:
    accepts_budget = True

    def __init__(
        self,
        ctx: Any,
        *,
        store: Any = None,
        store_resolver: Callable[[], Any] | None = None,
        scope_key: str | None = None,
        timeout: float = 25.0,
        max_tokens: int = 384,
    ) -> None:
        self._ctx = ctx
        self._store = store
        self._store_resolver = store_resolver
        self._scope_key = scope_key
        self._timeout = timeout
        self._max_tokens = max_tokens
        self.current_scope_key: str | None = scope_key

    def _resolve_store(self) -> Any:
        if self._store is not None:
            return self._store
        if callable(self._store_resolver):
            return self._store_resolver()
        return None

    @property
    def ctx_llm(self) -> Any:
        return getattr(self._ctx, "llm", None)

    async def summarize(
        self,
        original: str,
        required_evidence: tuple[str, ...] | list[str],
        on_call: Any = None,
        *,
        invocation: dict[str, Any] | None = None,
        context: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        original = summary_source(original)
        llm = self.ctx_llm
        if llm is None:
            raise SummarizerUnavailable("summarizer_unavailable")

        scope_key = None
        if isinstance(context, dict):
            scope_key = context.get("scope_key") or context.get("scope")
        if scope_key is None:
            scope_key = self.current_scope_key
        if scope_key is None:
            scope_key = self._scope_key

        required_evidence = required_evidence_lines(original)
        messages = [
            {
                "role": "system",
                "content": (
                    "Summarize the tool result. Reply with JSON only: "
                    '{"summary": "<concise factual summary>"}.'
                ),
            },
            {
                "role": "user",
                "content": json.dumps(
                    {"source": original, "required_evidence": list(required_evidence)},
                    ensure_ascii=False,
                ),
            },
        ]

        if context and context.get("validation_feedback"):
            messages.append({"role": "user", "content": context["validation_feedback"]})
        for attempt in range(2):
            if on_call is not None:
                on_call()
            try:
                result, _tokens = complete_with_usage(
                    llm,
                    self._resolve_store(),
                    scope_key,
                    "summary",
                    messages=list(messages), timeout=self._timeout, max_tokens=self._max_tokens,
                    purpose="manage-context-summarize",
                )
            except Exception as exc:
                raise SummarizerUnavailable(_llm_reason(exc)) from exc
            text = getattr(result, "text", None)
            if not isinstance(text, str):
                raise SummarizerUnavailable("missing_text")
            try:
                decoded = json.loads(text)
            except (ValueError, TypeError):
                raise SummarizerUnavailable("invalid_json") from None
            if not isinstance(decoded, dict) or set(decoded) != {"summary"}:
                raise SummarizerUnavailable("invalid_schema")
            summary = validate_summary_text(original, decoded, required_evidence, invocation=invocation)
            if summary is not None:
                return summary
            if attempt == 0:
                messages.extend([
                    {"role": "assistant", "content": text},
                    {"role": "user", "content": summary_feedback(original, decoded, required_evidence)},
                ])
        raise SummarizerUnavailable("verification_failed")


    def summarize_sequence(
        self,
        steps: list[dict[str, Any]],
        *,
        action: str = "auto",
        scope_key: str | None = None,
        deadline: float | None = None,
        report: dict | None = None,
        token_budget: int | None = None,
    ) -> tuple[dict[str, str], str | None]:
        llm = self.ctx_llm
        if llm is None:
            return {}, "summarizer_unavailable"
        resolved_scope = scope_key or self.current_scope_key or self._scope_key
        chunks = chunk_sequence_steps(steps)
        step_traces: dict[str, str] = {}
        prior_summary = ""
        stopped: str | None = None
        remaining_tokens = token_budget
        if report is not None:
            report["llm_calls"] = 0
            report["llm_tokens"] = 0
            report["stopped"] = None
            report["chunk_failures"] = {}
        for chunk in chunks:
            prompt = sequence_summary_prompt(chunk, prior_summary or None)
            messages = [{"role": "user", "content": prompt}]
            out_tokens = max(self._max_tokens, min(2048, 256 + 96 * len(chunk)))
            chunk_ok = False
            last_reason = "verification_failed"
            for attempt in range(2):
                if deadline is not None:
                    remaining = deadline - time.monotonic()
                    if remaining <= 1.0:
                        stopped = "summary_deadline"
                        last_reason = stopped
                        break
                    timeout = min(self._timeout, remaining)
                else:
                    timeout = self._timeout
                attempt_tokens = (
                    sum(estimate_tokens(message.get("content", "")) for message in messages)
                    + 32 * len(messages)
                    + out_tokens
                )
                if remaining_tokens is not None:
                    if attempt_tokens > remaining_tokens:
                        stopped = "summary_budget"
                        last_reason = stopped
                        break
                    remaining_tokens -= attempt_tokens
                if report is not None:
                    report["llm_calls"] += 1
                try:
                    result, tokens = complete_with_usage(
                        llm,
                        self._resolve_store(),
                        resolved_scope,
                        "summary",
                        messages=list(messages),
                        timeout=timeout,
                        max_tokens=out_tokens,
                        purpose="manage-context-summarize",
                    )
                except Exception as exc:
                    last_reason = _llm_reason(exc)
                    break
                if remaining_tokens is not None and tokens > attempt_tokens:
                    remaining_tokens -= tokens - attempt_tokens
                if report is not None:
                    report["llm_tokens"] += tokens
                text = getattr(result, "text", None)
                if not isinstance(text, str) or not text.strip():
                    last_reason = "missing_text"
                    break
                ok, seq_text, parsed_steps, feedback = validate_sequence_chunk(
                    chunk, text, prior_summary or None
                )
                if ok:
                    step_traces.update(parsed_steps)
                    prior_summary = seq_text
                    chunk_ok = True
                    break
                if attempt == 0:
                    messages.extend([
                        {"role": "assistant", "content": text},
                        {"role": "user", "content": feedback},
                    ])
            if not chunk_ok and report is not None:
                for step in chunk:
                    call_id = step.get("call_id")
                    if isinstance(call_id, str):
                        report["chunk_failures"][call_id] = last_reason
            if stopped is not None:
                break
            if not chunk_ok and action == "summarize":
                return {}, last_reason
        if report is not None:
            report["stopped"] = stopped
        hybrid = compose_hybrid_slot_summaries(steps, step_traces, prior_summary)
        if stopped is not None and action == "summarize":
            return hybrid, stopped
        return hybrid, None
