"""Session navigation common engine orchestrating store, policy, and summarization."""
from __future__ import annotations

import asyncio
import copy
import json
from dataclasses import replace
from typing import Any

from session_navigation.generic_json import inspect_generic_json_with_evidence
from session_navigation.json_projection import FILES_SCHEMA, MAX_PROJECTION_BYTES, MAX_PROJECTION_EVIDENCE_LINES, MAX_PROJECTION_LINE_LENGTH, JsonProjection, ProjectionDecision, project_json_tool_result, verify_projection, verify_projection_render
from session_navigation.model import (
    ContextItem,
    EngineConfig,
    ItemMetadata,
    MutationResult,
    ReplacementPlan,
    Scope,
    SpanChoice,
    ToolResultRecord,
    _item_id,
)
from session_navigation.json_protection import is_json_like, refusal_reason_for_record
from session_navigation.policy import (
    MAX_EXCERPT_BYTES,
    RuleSpanSelector,
    excerpts_are_exact,
    render_compaction,
    required_evidence_lines,
    verified_facts,
    normalize_keep_lines,
)
from session_navigation.sqlite_store import SQLiteContextStore
from session_navigation.summary import selectable_text, validate_summary_text, summary_source, summary_feedback
from session_navigation.transport import Summarizer


def _run_sync(coro):
    """Run a coroutine from sync code, tolerating a running event loop."""
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(coro)
    import concurrent.futures
    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        return pool.submit(asyncio.run, coro).result()


def _scope_key(scope):
    if hasattr(scope, 'scope_key') and callable(scope.scope_key):
        return str(scope.scope_key())
    return str(scope)


class SessionNavigationEngine:
    """Host-neutral tool result summarization and context compaction engine."""

    def __init__(
        self,
        store: SQLiteContextStore | None = None,
        config: EngineConfig | None = None,
    ) -> None:
        self.config = config or EngineConfig()
        self.store = store or SQLiteContextStore()

    async def _apply(
        self, scope: Scope, record: ToolResultRecord, summarizer: Summarizer | None = None,
        *, options_omitted: bool = False, allow_fallback: bool = True,
        keep_lines: list[str] | None = None,
    ) -> MutationResult:
        if keep_lines is not None and summarizer is not None:
            return MutationResult(ok=False, error="invalid_keep_lines_action")
        if keep_lines is not None and not isinstance(keep_lines, list):
            return MutationResult(ok=False, error="invalid_keep_lines")
        decision = (
            project_json_tool_result(record.content, record.invocation.get("tool_name"), self.config)
            if summarizer is None else ProjectionDecision()
        )
        if decision.refusal is not None:
            return MutationResult(ok=False, error=decision.refusal)
        projection = decision.projection
        if projection is not None and not verify_projection(record.content, record.invocation.get("tool_name"), projection, self.config):
            return MutationResult(ok=False, error="verification_failed")
        projected_source = projection.source if projection else selectable_text(record.content)
        if projection is not None:
            original_source = selectable_text(record.content)
            for entry in keep_lines or []:
                if isinstance(entry, str) and entry in original_source and entry not in projected_source:
                    return MutationResult(ok=False, error="keep_lines_conflict")
        accepted, ignored, normalized = normalize_keep_lines(projected_source, keep_lines or [])
        result = await self._apply_validated(scope, record, summarizer, projection,
            keep_lines=accepted, options_omitted=options_omitted, allow_fallback=allow_fallback)
        return replace(result, keep_lines_ignored=tuple(ignored), keep_lines_normalized=tuple(normalized))

    async def _apply_validated(
        self,
        scope: Scope,
        record: ToolResultRecord,
        summarizer: Summarizer | None = None,
        projection: JsonProjection | None = None,
        *,
        options_omitted: bool = False,
        allow_fallback: bool = True,
        keep_lines: list[str] | None = None,
    ) -> MutationResult:
        """Compact/summarize a tool result. Fail-open on any failure.
        Guarantees: Fail-Open on any failure. Never crashes host loop.
        """
        prepared = self._prepare_summary_context(record, summarizer, allow_fallback)
        if isinstance(prepared, MutationResult):
            return prepared
        verified_json_context, evidence_source = prepared
        rule_source = projection.source if projection else selectable_text(record.content)
        refusal = refusal_reason_for_record(record, self.config)
        if projection is not None and refusal == "not_long":
            refusal = None
        if refusal is not None:
            return MutationResult(ok=False, error=refusal)

        item_id = _item_id(
            _scope_key(scope),
            record.call_id,
            record.content_sha256,
            record.invocation_digest,
            record.result_position,
        )

        # 2. Re-compaction / Cache check (Re-summary exclusion)
        existing = self.store.get(scope, item_id)
        upgrade = (
            existing is not None
            and summarizer is not None
            and not allow_fallback
            and existing.compaction_source not in ("llm", "llm_summary")
        )
        cached = self._cached_or_upgrade_result(scope, record, existing, upgrade, keep_lines)
        if cached is not None:
            return cached

        # 3. Baseline Rule Excerpt check
        selector = self._rule_span_selector(projection)
        baseline = self._baseline_choice(selector, rule_source, keep_lines, projection)
        if baseline is None and (summarizer is None or allow_fallback):
            return MutationResult(
                ok=False,
                error=self._baseline_error(selector, rule_source, keep_lines, projection),
            )

        # 4. Pending reservation
        token, reserve_err = self.store.reserve(
            scope, item_id, record.invocation_digest,
            expected_version=existing.version if upgrade else None,
        )
        if reserve_err is not None:
            return MutationResult(ok=False, error=reserve_err)

        try:
            required = evidence_source or (
                projection.required if projection else required_evidence_lines(record.content)
            )
            rule_required = projection.required if projection else required_evidence_lines(rule_source)

            # 5. Summarization attempt
            choice, failure = await self._summary_choice(
                scope, record, summarizer, required, evidence_source,
                verified_json_context, allow_fallback, item_id, token,
            )
            if failure is not None:
                return failure

            # Cancellation check
            task = asyncio.current_task()
            if task is not None and task.cancelling():
                raise asyncio.CancelledError

            # 6. Shared compaction decision (validation, rendering, bounds, final check)
            choice, rendered, err = self._evaluate_and_render(
                record, item_id, rule_source, baseline, choice, options_omitted,
                allow_fallback, required, rule_required, projection, evidence_source,
                keep_lines,
            )
            if err is not None or rendered is None:
                self.store.release(scope, item_id, token)
                return MutationResult(ok=False, error=err or "verification_failed")
            if projection is not None and not verify_projection_render(
                rendered, record.content, record.invocation.get("tool_name"), projection, self.config
            ):
                self.store.release(scope, item_id, token)
                return MutationResult(ok=False, error="verification_failed")

            # 7. Item construction & Store commit
            return self._commit_item(
                scope, record, item_id, existing, upgrade, choice, rendered,
                rule_source, options_omitted, token,
            )
        finally:
            self.store.release(scope, item_id, token)

    def _prepare_summary_context(
        self,
        record: ToolResultRecord,
        summarizer: Summarizer | None,
        allow_fallback: bool,
    ) -> tuple[dict[str, str], tuple[str, ...]] | MutationResult:
        """Validate search results once when a model summary cannot fall back."""
        if not (
            record.invocation.get("tool_name") == "search_files"
            and summarizer is not None
            and not allow_fallback
            and is_json_like(record.content)
        ):
            return {}, ()
        decision, evidence = inspect_generic_json_with_evidence(record.content)
        if not decision.ok:
            return MutationResult(ok=False, error=decision.refusal or "verification_failed")
        verified_json_context = {
            "verified_json": json.dumps(
                {
                    "kind": decision.kind,
                    "nodes": decision.nodes,
                    "depth": decision.depth,
                    "digest": decision.digest,
                },
                ensure_ascii=False,
                sort_keys=True,
                separators=(",", ":"),
            )
        }
        return verified_json_context, evidence

    def _cached_or_upgrade_result(
        self,
        scope: Scope,
        record: ToolResultRecord,
        existing: ContextItem | None,
        upgrade: bool,
        keep_lines: list[str] | None,
    ) -> MutationResult | None:
        """Return the cached plan, or the upgraded item's visibility plan."""
        if upgrade and existing.invocation_digest is not None and existing.invocation_digest != record.invocation_digest:
            return MutationResult(ok=False, error="invocation_conflict")
        if existing is None or upgrade:
            return None
        if keep_lines and any(line not in existing.compacted for line in keep_lines):
            return MutationResult(ok=False, error="keep_lines_conflict")
        if existing.invocation_digest is not None and existing.invocation_digest != record.invocation_digest:
            return MutationResult(ok=False, error="invocation_conflict")
        if existing.visibility != "hidden":
            updated = replace(existing, visibility="hidden", version=existing.version + 1)
            put_res = self.store.put(scope, updated, expected_version=existing.version)
            if not put_res.ok:
                return put_res
            return MutationResult(ok=True, plan=self._replacement_plan(updated, record), item=updated)
        return MutationResult(ok=True, plan=self._replacement_plan(existing, record), item=existing)

    def _rule_span_selector(self, projection: JsonProjection | None) -> RuleSpanSelector:
        is_files = projection is not None and projection.schema == FILES_SCHEMA
        return RuleSpanSelector(
            head_excerpts=self.config.head_excerpts,
            tail_excerpts=self.config.tail_excerpts,
            max_evidence=MAX_PROJECTION_EVIDENCE_LINES if is_files else self.config.max_evidence_excerpts,
            max_evidence_bytes=self.config.max_evidence_bytes,
            max_line_length=MAX_PROJECTION_LINE_LENGTH if is_files else self.config.max_excerpt_line_length,
            max_bytes=MAX_PROJECTION_BYTES if is_files else MAX_EXCERPT_BYTES,
        )

    @staticmethod
    def _baseline_choice(
        selector: RuleSpanSelector,
        rule_source: str,
        keep_lines: list[str] | None,
        projection: JsonProjection | None,
    ) -> SpanChoice | None:
        if keep_lines or projection:
            return selector.select(
                rule_source,
                keep_lines=tuple(keep_lines),
                required_override=tuple(projection.required) if projection else None,
            )
        return selector.select(rule_source)

    @staticmethod
    def _baseline_error(
        selector: RuleSpanSelector,
        rule_source: str,
        keep_lines: list[str] | None,
        projection: JsonProjection | None,
    ) -> str:
        error = "keep_lines_too_broad" if keep_lines and selector.select(rule_source) is not None else "verification_failed"
        if error == "verification_failed" and projection is None and selector.last_refusal is not None:
            error = selector.last_refusal
        return error

    async def _summary_choice(
        self,
        scope: Scope,
        record: ToolResultRecord,
        summarizer: Summarizer | None,
        required: tuple[str, ...],
        evidence_source: tuple[str, ...],
        verified_json_context: dict[str, str],
        allow_fallback: bool,
        item_id: str,
        token: Any,
    ) -> tuple[SpanChoice | None, MutationResult | None]:
        """Ask the model for a summary, retrying once with validation feedback."""
        if summarizer is None:
            return None, None
        try:
            summary_dict = await summarizer.summarize(
                summary_source(record.content),
                required,
                invocation=record.invocation,
                context=verified_json_context or None,
            )
            if (
                validate_summary_text(
                    record.content, summary_dict, required,
                    invocation=record.invocation, evidence_source=evidence_source,
                ) is None
            ):
                summary_dict = await summarizer.summarize(
                    record.content, required, invocation=record.invocation,
                    context={
                        **verified_json_context,
                        "validation_feedback": summary_feedback(record.content, summary_dict, required),
                    },
                )
            return SpanChoice(required, "llm", summary_dict), None
        except Exception as exc:
            model_error = getattr(exc, "reason", None)
            if not isinstance(model_error, str) or not model_error:
                model_error = "summarization_failed"
            if not allow_fallback:
                self.store.release(scope, item_id, token)
                return None, MutationResult(ok=False, error=model_error)
            return None, None

    def _evaluate_and_render(
        self,
        record: ToolResultRecord,
        item_id: str,
        rule_source: str,
        baseline: SpanChoice | None,
        choice: SpanChoice | None,
        options_omitted: bool,
        allow_fallback: bool,
        required: tuple[str, ...],
        rule_required: tuple[str, ...],
        projection: JsonProjection | None,
        evidence_source: tuple[str, ...],
        keep_lines: list[str] | None,
    ) -> tuple[SpanChoice | None, str | None, str | None]:
        from session_navigation.compaction import evaluate_compaction
        return evaluate_compaction(
            original=record.content,
            item_id=item_id,
            rule_source=rule_source,
            baseline=baseline if baseline is not None else SpanChoice((), "rule"),
            choice=choice,
            invocation=record.invocation,
            options_omitted=options_omitted,
            allow_fallback=allow_fallback,
            required_override=tuple(required),
            rule_required_override=tuple(rule_required),
            excerpt_label="Projected JSON (prefix+suffix; restore with unhide_context)" if projection and projection.schema == FILES_SCHEMA else ("Projected JSON excerpt" if projection else "Original excerpt"),
            evidence_source=evidence_source,
            keep_lines=tuple(keep_lines or ()),
            allow_truncated_previews=projection is None,
            max_excerpt_line_length=self.config.max_excerpt_line_length,
        )

    def _commit_item(
        self,
        scope: Scope,
        record: ToolResultRecord,
        item_id: str,
        existing: ContextItem | None,
        upgrade: bool,
        choice: SpanChoice,
        rendered: str,
        rule_source: str,
        options_omitted: bool,
        token: Any,
    ) -> MutationResult:
        stored_excerpt_lines = tuple(choice.lines)
        source_lines = rule_source.splitlines()
        for preview in getattr(choice, "previews", ()):
            if 0 <= preview.line_index < len(source_lines):
                line = source_lines[preview.line_index]
                stored_excerpt_lines += tuple(line[start:end] for start, end in preview.spans)
        item = ContextItem(
            item_id=item_id,
            tool_call_id=record.call_id,
            content_sha256=record.content_sha256,
            original=record.content,
            compacted=rendered,
            excerpt_lines=stored_excerpt_lines,
            visibility="hidden",
            version=1,
            expires_at=0.0,
            tool_name=record.invocation.get("tool_name"),
            compaction_source=choice.source,
            invocation_snapshot=copy.deepcopy(record.invocation) if choice.source == "llm" else None,
            invocation_digest=record.invocation_digest,
            context_hint=None,
            invocation_options_omitted=options_omitted if choice.source == "llm" else False,
            result_position=record.result_position,
        )
        if upgrade:
            item = replace(existing, compacted=rendered, excerpt_lines=stored_excerpt_lines,
                visibility="hidden", version=existing.version + 1,
                compaction_source=choice.source, invocation_snapshot=copy.deepcopy(record.invocation),
                invocation_options_omitted=options_omitted)
        put_res = self.store.put(scope, item, reservation=token,
            expected_version=existing.version if upgrade else None)
        if not put_res.ok:
            return put_res
        return MutationResult(ok=True, plan=self._replacement_plan(item, record), item=item)

    @staticmethod
    def _replacement_plan(item: ContextItem, record: ToolResultRecord) -> ReplacementPlan:
        return ReplacementPlan(
            item_id=item.item_id,
            expected_content_sha256=record.content_sha256,
            replacement_text=item.compacted,
            visibility_version=item.version,
            tool_call_id=record.call_id,
            host_handle=record.host_handle,
        )

    async def compact(
        self,
        scope: Scope,
        record: ToolResultRecord,
        *,
        options_omitted: bool = False,
        keep_lines: list[str] | None = None,
    ) -> MutationResult:
        """Deterministic compact (rule-based). No LLM call."""
        return await self._apply(scope, record, summarizer=None, options_omitted=options_omitted, allow_fallback=True, keep_lines=keep_lines)

    async def summarize(
        self,
        scope: Scope,
        record: ToolResultRecord,
        summarizer: Summarizer,
        *,
        options_omitted: bool = False,
    ) -> MutationResult:
        """LLM-based summarize. No silent fallback to rule on failure."""
        return await self._apply(scope, record, summarizer=summarizer, options_omitted=options_omitted, allow_fallback=False)

    def compact_sync(
        self,
        scope: Scope,
        record: ToolResultRecord,
        *,
        summarizer: Summarizer | None = None,
        options_omitted: bool = False,
        keep_lines: list[str] | None = None,
    ) -> MutationResult:
        """Synchronously compact content with an optional model and rule fallback."""
        return _run_sync(self._apply(
            scope, record, summarizer=summarizer,
            options_omitted=options_omitted, allow_fallback=True,
            keep_lines=keep_lines,
        ))

    def list_items(self, scope: Scope, query: str = "") -> list[ItemMetadata]:
        """List metadata of context items belonging to scope."""
        raw_items = self.store.items(scope)
        results: list[ItemMetadata] = []
        for item in raw_items:
            if query and query.lower() not in item.compacted.lower() and query.lower() not in item.item_id.lower():
                continue
            results.append(
                ItemMetadata(
                    item_id=item.item_id,
                    call_id=item.tool_call_id,
                    content_sha256=item.content_sha256,
                    visibility=item.visibility,
                    version=item.version,
                    expires_at=item.expires_at,
                    source=item.compaction_source,
                    bytes_size=item.bytes_size,
                    tool_name=item.tool_name,
                    excerpt_lines=item.excerpt_lines,
                    summary=item.compacted,
                    invocation_digest=item.invocation_digest,
                    result_position=item.result_position,
                    created_at=item.created_at,
                    updated_at=item.updated_at,
                )
            )
        return results

    def restore(self, scope: Scope, item_id: str, expected_version: int | None = None) -> MutationResult:
        """Restore item, marking visibility as visible without re-running tools."""
        return self.store.restore(scope, item_id, expected_version=expected_version)

    def project(self, scope: Scope, records: list[ToolResultRecord]) -> list[ReplacementPlan]:
        """Generate replacement plans for host transcript mutation."""
        plans: list[ReplacementPlan] = []
        for record in records:
            item_id = _item_id(
                _scope_key(scope),
                record.call_id,
                record.content_sha256,
                record.invocation_digest,
                record.result_position,
            )
            item = self.store.get(scope, item_id)
            if item is not None and item.visibility == "hidden":
                plans.append(
                    ReplacementPlan(
                        item_id=item.item_id,
                        expected_content_sha256=record.content_sha256,
                        replacement_text=item.compacted,
                        visibility_version=item.version,
                        tool_call_id=record.call_id,
                        host_handle=record.host_handle,
                    )
                )
        return plans
