"""Shared compaction decision logic used by engine and store paths."""
from __future__ import annotations

from session_navigation.policy import (
    MAX_EXCERPT_LINE,
    compression_is_worthwhile,
    excerpts_are_exact,
    keep_lines_retained,
    line_previews_are_exact,
    render_compaction,
    required_evidence_lines,
    required_evidence_retained,
    verified_facts,
)
from session_navigation.summary import validate_summary_text


def _lines_are_exact(
    original: str, lines: tuple[str, ...] | list[str], evidence: tuple[str, ...]
) -> bool:
    if evidence:
        return all(line in evidence for line in lines)
    return excerpts_are_exact(original, lines)


def evaluate_compaction(
    original: str,
    item_id: str,
    rule_source: str,
    baseline: object,
    choice: object | None,
    invocation: dict | None = None,
    options_omitted: bool = False,
    allow_fallback: bool = True,
    required_override: tuple[str, ...] | list[str] | None = None,
    rule_required_override: tuple[str, ...] | list[str] | None = None,
    excerpt_label: str = "Original excerpt",
    evidence_source: tuple[str, ...] | list[str] | None = None,
    keep_lines: tuple[str, ...] | list[str] | None = None,
    allow_truncated_previews: bool = False,
    max_excerpt_line_length: int = MAX_EXCERPT_LINE,
) -> tuple[object | None, str | None, str | None]:
    """Return (final_choice, rendered, error). error None means success."""
    evidence = tuple(evidence_source) if evidence_source is not None else ()
    required = tuple(required_override) if required_override is not None else required_evidence_lines(original)
    rule_required = tuple(rule_required_override) if rule_required_override is not None else required_evidence_lines(rule_source)

    if choice is not None and getattr(choice, "source", None) == "llm":
        summary = validate_summary_text(
            original, getattr(choice, "summary_text", None), required, invocation=invocation,
            evidence_source=evidence,
        )
        if (
            getattr(choice, "summary_text", None) is None
            or not set(required).issubset(getattr(choice, "lines", ()))
            or not _lines_are_exact(original, getattr(choice, "lines", ()), evidence)
            or summary is None
        ):
            if not allow_fallback:
                return None, None, "verification_failed"
            choice = baseline
        else:
            from session_navigation.model import SpanChoice
            choice = SpanChoice(required, "llm", summary)
    else:
        choice = baseline

    def render_for(selected: object) -> str:
        return render_compaction(
            item_id,
            getattr(selected, "lines", ()),
            summary_text=getattr(selected, "summary_text", None),
            facts=verified_facts(original),
            options_omitted=options_omitted,
            excerpt_label=excerpt_label,
            previews=getattr(selected, "previews", ()),
            preview_source=rule_source,
        )

    rendered = render_for(choice)
    original_bytes = len(original.encode("utf-8"))
    rendered_bytes = len(rendered.encode("utf-8"))

    def insufficient_compression_error() -> str:
        if not compression_is_worthwhile(original_bytes, rendered_bytes):
            return "not_worthwhile"
        return "compression_insufficient"

    if getattr(choice, "source", None) == "llm" and rendered_bytes > original_bytes * 0.8:
        if not allow_fallback:
            return None, None, insufficient_compression_error()
        choice = baseline
        rendered = render_for(choice)
        rendered_bytes = len(rendered.encode("utf-8"))
    if rendered_bytes >= original_bytes and choice is not baseline:
        if not allow_fallback:
            return None, None, insufficient_compression_error()
        choice = baseline
        rendered = render_for(choice)
        rendered_bytes = len(rendered.encode("utf-8"))

    if getattr(choice, "source", None) == "llm":
        check_source, check_required = original, required
        evidence_for_check = evidence
    else:
        check_source, check_required = rule_source, rule_required
        evidence_for_check = ()
    excerpt_lines = getattr(choice, "lines", ())
    previews = getattr(choice, "previews", ())
    if getattr(choice, "source", None) == "llm":
        required_ok = all(line in excerpt_lines for line in check_required)
        previews_ok = not previews
        keep_ok = True
    elif allow_truncated_previews:
        required_ok = required_evidence_retained(
            check_source,
            excerpt_lines,
            previews,
            max_line_length=max_excerpt_line_length,
        )
        previews_ok = line_previews_are_exact(
            check_source,
            previews,
            max_line_length=max_excerpt_line_length,
            max_preview_bytes=max_excerpt_line_length,
        )
        keep_ok = keep_lines_retained(
            check_source,
            excerpt_lines,
            previews,
            tuple(keep_lines or ()),
            max_line_length=max_excerpt_line_length,
        )
    else:
        required_ok = all(line in excerpt_lines for line in check_required)
        previews_ok = not previews
        keep_ok = True
    if (
        not _lines_are_exact(check_source, excerpt_lines, evidence_for_check)
        or not required_ok
        or not previews_ok
        or not keep_ok
    ):
        return None, None, "verification_failed"

    rendered_bytes = len(rendered.encode("utf-8"))
    if not compression_is_worthwhile(original_bytes, rendered_bytes):
        return None, None, "not_worthwhile"

    return choice, rendered, None
