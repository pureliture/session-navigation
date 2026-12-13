import json
import time

from _adapter_loader import hermes_adapter
from test_hermes_nav import FakeCtx

adapter = hermes_adapter()


def test_cleanup_discovery_explicit_ids_model_count_and_repeated_turns(monkeypatch):
    ctx = FakeCtx(config={"enabled": True})
    state = adapter.plugin.register(ctx)
    session = "cleanup"
    messages = []

    def add(call_id, body=None, name="read_file", args=None):
        content = body if body is not None else "\n".join(f"Tool {call_id} row {i:03} contains useful details" for i in range(100))
        messages.extend([
            {"role": "assistant", "content": None, "tool_calls": [{"id": call_id, "type": "function", "function": {
                "name": name, "arguments": json.dumps(args or {"path": "sample.txt"})}}]},
            {"role": "tool", "tool_call_id": call_id, "content": content},
        ])

    def tool(name, args):
        return json.loads(ctx.tools[name]["handler"](args, session_id=session))

    for i in range(80):
        add(f"c{i}")
    add("short", "tiny")
    add("danger", name="terminal", args={"command": "rm -rf sample"})
    middleware = ctx.middlewares["llm_request"][0]
    middleware(request={"messages": messages}, session_id=session, api_mode="chat_completions")
    for args in ({}, {"tool_call_ids": []}):
        assert tool("manage_context", args)["error"] == "tool_call_ids_required"
    assert tool("manage_context", {"tool_call_ids": "all"})["error"] == "invalid_tool_call_ids"
    listed = tool("list_context_items", {"view": "candidates"})["items"]
    assert [i["tool_call_id"] for i in listed] == [f"c{i}" for i in range(79, 49, -1)]
    assert listed[0] == {"tool_call_id": "c79", "tool_name": "read_file", "hint": "sample.txt",
                         "bytes_size": len(messages[159]["content"].encode()), "tokens_display": "—"}
    assert len(tool("list_context_items", {"view": "candidates", "limit": 2})["items"]) == 2
    assert tool("list_context_items", {"view": "candidates", "limit": 0})["error"] == "invalid_limit"
    calls = []

    def summarize(engine, store, scope, call_id, summarizer):
        calls.append(call_id)
        return adapter.handlers.compact(engine, store, scope, call_id)

    state.summarizer = object()
    monkeypatch.setattr(adapter.factories, "_engine_summarize", summarize)
    assert tool("manage_context", {"tool_call_ids": ["c0"], "action": "summarize"})["applied"] == 1
    assert calls == ["c0"]
    result = tool("manage_context", {"tool_call_ids": ["c0", "short", "danger", "missing"], "action": "summarize"})
    assert [i["error"] for i in result["items"]] == ["already_hidden", "not_long", "destructive_command", "not_found"]
    assert calls == ["c0"]
    assert "c0" not in [i["tool_call_id"] for i in tool("list_context_items", {"view": "candidates", "limit": 200})["items"]]
    result = tool("manage_context", {"tool_call_ids": [f"c{i}" for i in range(1, 80)], "action": "summarize"})
    assert result["applied"] == 79
    assert calls == [f"c{i}" for i in range(80)]
    add("next-turn")
    middleware(request={"messages": messages}, session_id=session, api_mode="chat_completions")
    assert tool("manage_context", {"tool_call_ids": ["next-turn"], "action": "hide"})["applied"] == 1
    assert len(calls) == 80
    assert tool("list_context_items", {"view": "candidates"})["items"] == []


def test_hermes_hybrid_sequence_summarizer_handles_oversize_and_rolling_chunks():
    from types import SimpleNamespace

    seen_prompts: list[str] = []

    class FakeLlm:
        def complete(self, *, messages, **_kwargs):
            prompt = messages[-1]["content"]
            seen_prompts.append(prompt)
            blocks = prompt.split("--- call_id: ")[1:]
            steps = {}
            ids = []
            for block in blocks:
                cid = block.split(" | ")[0].strip()
                first_line = block.split("---\n", 1)[1].splitlines()[0].strip()
                steps[cid] = first_line
                ids.append(cid)
            payload = json.dumps({
                "sequence_summary": f"Connected findings across {', '.join(ids)}.",
                "steps": steps,
            })
            return SimpleNamespace(text=payload, usage=SimpleNamespace(input_tokens=20, output_tokens=10, total_tokens=30, cost_usd=0.001), audit={"id": f"resp-{len(seen_prompts)}"})

    ctx = FakeCtx(config={"enabled": True})
    ctx.llm = FakeLlm()
    state = adapter.plugin.register(ctx)
    session = "seq-hermes"
    messages = []
    for idx in range(10):
        row_count = 1500 if idx == 2 else 120
        body = "\n".join(f"Step {idx} row {r:04d}: metric_value={idx * 100 + r}" for r in range(row_count))
        messages.extend([
            {"role": "assistant", "content": None, "tool_calls": [{"id": f"s{idx}", "type": "function", "function": {
                "name": "terminal", "arguments": json.dumps({"command": f"check_stage_{idx}"})}}]},
            {"role": "tool", "tool_call_id": f"s{idx}", "content": body},
        ])
    assert len(messages[5]["content"].encode("utf-8")) > 40_000
    middleware = ctx.middlewares["llm_request"][0]
    middleware(request={"messages": messages}, session_id=session, api_mode="chat_completions")
    res = json.loads(ctx.tools["manage_context"]["handler"](
        {"tool_call_ids": [f"s{i}" for i in range(9, -1, -1)], "action": "summarize"},
        session_id=session,
    ))
    assert res["ok"] is True and res["applied"] == 10 and res["failed"] == 0
    assert 1 < len(seen_prompts) < 10
    assert any("Prior steps context" in p for p in seen_prompts[1:])
    patched = middleware(request={"messages": messages}, session_id=session, api_mode="chat_completions")["request"]["messages"]
    tool_bodies = [m["content"] for m in patched if m["role"] == "tool"]
    assert "[terminal: check_stage_0]" in tool_bodies[0]
    assert "[Sequence summary]" not in tool_bodies[0]
    assert "[Sequence summary]" in tool_bodies[9]
    anchor_item_id = next(item["item_id"] for item in res["items"] if item["tool_call_id"] == "s9")
    unhidden = json.loads(ctx.tools["unhide_context"]["handler"]({"item_id": anchor_item_id}, session_id=session))
    assert unhidden["ok"] is True
    after_unhide = middleware(request={"messages": messages}, session_id=session, api_mode="chat_completions")["request"]["messages"]
    tool_bodies_after = [m["content"] for m in after_unhide if m["role"] == "tool"]
    assert tool_bodies_after[9] == messages[19]["content"]
    assert "[terminal: check_stage_0]" in tool_bodies_after[0]


def _seed_calls(ctx, session, call_ids):
    messages = []
    for call_id in call_ids:
        body = "\n".join(f"Tool {call_id} row {i:03} contains useful details" for i in range(100))
        messages.extend([
            {"role": "assistant", "content": None, "tool_calls": [{"id": call_id, "type": "function", "function": {
                "name": "read_file", "arguments": json.dumps({"path": f"{call_id}.txt"})}}]},
            {"role": "tool", "tool_call_id": call_id, "content": body},
        ])
    ctx.middlewares["llm_request"][0](request={"messages": messages}, session_id=session, api_mode="chat_completions")


def test_manage_long_prefix_resolution_exact_priority_and_ambiguity():
    ctx = FakeCtx(config={"enabled": True})
    adapter.plugin.register(ctx)
    session = "manage-prefixes"
    canonical = "canonical-" + "a" * 40
    shared_root = "shared-" + "b" * 30
    exact = shared_root
    shared_a = shared_root + "-a"
    shared_b = shared_root + "-b"
    _seed_calls(ctx, session, [canonical, exact, shared_a, shared_b])
    handler = ctx.tools["manage_context"]["handler"]

    unique_prefix = canonical[:32]
    ambiguous_prefix = shared_root + "-"
    short_prefix = canonical[:27]
    assert len(unique_prefix) >= 28 and len(ambiguous_prefix) >= 28 and len(short_prefix) == 27
    result = json.loads(handler(
        {"tool_call_ids": [unique_prefix, ambiguous_prefix, short_prefix, exact], "action": "hide"},
        session_id=session,
    ))
    rows = result["items"]
    assert rows[0]["tool_call_id"] == canonical
    assert rows[0]["ok"] is True
    assert rows[1]["tool_call_id"] == ambiguous_prefix
    assert rows[1]["error"] == "not_found"
    assert rows[1]["cause"] == "unknown_id"
    assert rows[1]["retryable"] is False
    assert rows[2]["tool_call_id"] == short_prefix
    assert rows[2]["error"] == "not_found"
    assert rows[3]["tool_call_id"] == exact
    assert rows[3]["ok"] is True
    assert result["status"] == "partial_success"
    assert result["ok"] is False


def test_manage_mixed_failure_status_retryable_cause_and_early_error_shape():
    ctx = FakeCtx(config={"enabled": True})
    adapter.plugin.register(ctx)
    session = "manage-mixed"
    _seed_calls(ctx, session, ["good-call"])
    handler = ctx.tools["manage_context"]["handler"]
    result = json.loads(handler({"tool_call_ids": ["good-call", "missing-call"], "action": "hide"}, session_id=session))
    assert result["ok"] is False
    assert result["status"] == "partial_success"
    assert (result["applied"], result["failed"]) == (1, 1)
    rows = {row["tool_call_id"]: row for row in result["items"]}
    assert rows["missing-call"]["error"] == "not_found"
    assert rows["missing-call"]["cause"] == "unknown_id"
    assert rows["missing-call"]["retryable"] is False
    assert "retryable" not in rows["good-call"]

    early = json.loads(handler({"tool_call_ids": []}, session_id=session))
    assert early == {"ok": False, "error": "tool_call_ids_required", "status": "failed", "retryable": False}


def _stub_summarize_outcomes(monkeypatch, outcomes):
    from types import SimpleNamespace

    def fake(*args, **_kwargs):
        call_id = args[3]
        error = outcomes[call_id]
        if error is None:
            return SimpleNamespace(
                ok=True, error=None,
                plan=SimpleNamespace(item_id=f"item-{call_id}"),
            )
        return SimpleNamespace(ok=False, error=error, plan=None)

    monkeypatch.setattr(adapter.factories, "_engine_summarize", fake)


def test_manage_skip_only_batch_is_success_and_not_logged(monkeypatch, caplog):
    import logging

    ctx = FakeCtx(config={"enabled": True})
    state = adapter.plugin.register(ctx)
    session = "manage-skip-only"
    _seed_calls(ctx, session, ["skip-a", "skip-b"])
    state.summarizer = object()
    _stub_summarize_outcomes(monkeypatch, {
        "skip-a": "evidence_dominates",
        "skip-b": "already_hidden",
    })
    caplog.set_level(logging.INFO, logger=adapter.factories.logger.name)
    result = json.loads(ctx.tools["manage_context"]["handler"](
        {"tool_call_ids": ["skip-a", "skip-b"], "action": "summarize"}, session_id=session,
    ))
    assert result["ok"] is True
    assert result["status"] == "success"
    assert (result["applied"], result["skipped"], result["failed"]) == (0, 2, 0)
    rows = {row["tool_call_id"]: row for row in result["items"]}
    assert rows["skip-a"]["error"] == "evidence_dominates"
    assert rows["skip-b"]["error"] == "already_hidden"
    for row in rows.values():
        assert row["ok"] is False
        assert row["skipped"] is True
        assert row["retryable"] is False
    assert "event=manage_context.error" not in caplog.text


def test_manage_applied_plus_skips_plus_not_found(monkeypatch, caplog):
    import logging

    ctx = FakeCtx(config={"enabled": True})
    state = adapter.plugin.register(ctx)
    session = "manage-applied-skip-notfound"
    _seed_calls(ctx, session, ["good-call", "skip-call"])
    state.summarizer = object()
    _stub_summarize_outcomes(monkeypatch, {
        "good-call": None,
        "skip-call": "evidence_dominates",
    })
    caplog.set_level(logging.INFO, logger=adapter.factories.logger.name)
    result = json.loads(ctx.tools["manage_context"]["handler"](
        {"tool_call_ids": ["good-call", "skip-call", "missing-call"], "action": "summarize"},
        session_id=session,
    ))
    assert result["ok"] is False
    assert result["status"] == "partial_success"
    assert (result["applied"], result["skipped"], result["failed"]) == (1, 1, 1)
    rows = {row["tool_call_id"]: row for row in result["items"]}
    assert rows["good-call"]["ok"] is True
    assert "skipped" not in rows["good-call"]
    assert rows["skip-call"]["ok"] is False
    assert rows["skip-call"]["skipped"] is True
    assert rows["skip-call"]["error"] == "evidence_dominates"
    assert rows["missing-call"]["error"] == "not_found"
    assert "skipped" not in rows["missing-call"]
    assert "event=manage_context.error" in caplog.text
    assert "evidence_dominates" not in caplog.text


def test_single_hide_and_summarize_skip_shape(monkeypatch):
    from types import SimpleNamespace

    ctx = FakeCtx(config={"enabled": True})
    state = adapter.plugin.register(ctx)
    session = "single-skip-shape"
    _seed_calls(ctx, session, ["one-call"])
    state.summarizer = object()
    monkeypatch.setattr(
        adapter.factories, "_engine_compact",
        lambda *_args, **_kwargs: SimpleNamespace(ok=False, error="not_worthwhile", plan=None, item=None),
    )
    hidden = json.loads(ctx.tools["hide_context"]["handler"](
        {"tool_call_id": "one-call"}, session_id=session))
    assert hidden == {
        "ok": False, "error": "not_worthwhile", "skipped": True, "status": "skipped",
    }
    monkeypatch.setattr(
        adapter.factories, "_engine_summarize",
        lambda *_args, **_kwargs: SimpleNamespace(ok=False, error="already_hidden", plan=None),
    )
    summarized = json.loads(ctx.tools["summarize_context"]["handler"](
        {"tool_call_id": "one-call"}, session_id=session))
    assert summarized == {
        "ok": False, "error": "already_hidden", "skipped": True, "status": "skipped",
    }

def test_manage_verification_and_unknown_external_failure_metadata(monkeypatch):
    from types import SimpleNamespace

    for error, expected, retryable in (
        ("verification_failed", "verification_failed", False),
        ("provider exploded with sensitive detail", "request_failed", True),
    ):
        ctx = FakeCtx(config={"enabled": True})
        state = adapter.plugin.register(ctx)
        session = f"manage-error-{expected}"
        _seed_calls(ctx, session, ["failure-call"])
        state.summarizer = object()
        monkeypatch.setattr(
            adapter.factories,
            "_engine_summarize",
            lambda *_args, error=error, **_kwargs: SimpleNamespace(ok=False, error=error, plan=None),
        )
        result = json.loads(ctx.tools["manage_context"]["handler"](
            {"tool_call_ids": ["failure-call"], "action": "summarize"}, session_id=session,
        ))
        row = result["items"][0]
        assert row["error"] == expected
        assert row["cause"] == expected
        assert row["retryable"] is retryable
        assert result["status"] == "failed"


def test_auto_terminal_failures_are_not_readvertised(tmp_path, monkeypatch):
    monkeypatch.setenv("SESSION_NAVIGATION_STATE_PATH", str(tmp_path / "state.sqlite3"))
    ctx = FakeCtx(config={"enabled": True})
    state = adapter.plugin.register(ctx)
    session = "cleanup-recurrence"
    bad_body = json.dumps({"exit_code": 0, "output": "\n".join(f"results/file{i}.json " + "x" * 250 for i in range(24))})
    protected_body = json.dumps({
        "matches_format": "plaintext",
        "matches_text": "api_key = synthetic-test-placeholder\n" + ("padding row\n" * 90),
        "total_count": 1,
        "total_count_is_lower_bound": False,
        "truncated": False,
    })
    good_body = "\n".join(f"useful row {i:03d} retains a fact" for i in range(100))
    messages = [{"role": "user", "content": "inspect the outputs"}]

    def add(call_id, body, name="read_file", args=None):
        messages.extend([
            {"role": "assistant", "content": None, "tool_calls": [{"id": call_id, "type": "function", "function": {
                "name": name, "arguments": json.dumps(args or {"path": f"{call_id}.txt"})}}]},
            {"role": "tool", "tool_call_id": call_id, "content": body},
        ])

    add("uncompactable", bad_body, name="terminal", args={"command": "print_large_output"})
    add("projection_protected", protected_body, name="search_files", args={"pattern": "synthetic-test-placeholder"})
    add("successful", good_body)
    add("useful", good_body)
    middleware = ctx.middlewares["llm_request"][0]
    advertised = []
    original_note_with_reason = state.reminders.note_with_reason

    def spy_note_with_reason(session_key, turn, tokens, window, candidates, **kwargs):
        advertised.append({item["tool_call_id"] for item in candidates})
        return original_note_with_reason(session_key, turn, tokens, window, candidates, **kwargs)

    monkeypatch.setattr(state.reminders, "note_with_reason", spy_note_with_reason)
    middleware(request={"messages": messages}, session_id=session, api_mode="chat_completions")
    assert "uncompactable" in advertised[-1]
    assert "projection_protected" not in advertised[-1]
    assert "useful" in advertised[-1]
    initial_listed = {item["tool_call_id"] for item in json.loads(ctx.tools["list_context_items"]["handler"](
        {"view": "candidates", "limit": 20}, session_id=session))["items"]}
    assert "uncompactable" in initial_listed
    assert "projection_protected" not in initial_listed

    result = json.loads(ctx.tools["manage_context"]["handler"](
        {"tool_call_ids": ["uncompactable", "projection_protected", "successful"], "action": "auto"},
        session_id=session))
    assert result["ok"] is False
    assert result["applied"] == 1
    assert result["failed"] == 1
    assert result["skipped"] == 1
    errors = {item["tool_call_id"]: item.get("error") for item in result["items"] if not item["ok"]}
    assert errors == {"uncompactable": "not_worthwhile", "projection_protected": "protected_error"}

    remaining = {item["tool_call_id"] for item in json.loads(ctx.tools["list_context_items"]["handler"](
        {"view": "candidates", "limit": 20}, session_id=session))["items"]}
    assert "uncompactable" not in remaining
    assert "projection_protected" not in remaining
    assert "useful" in remaining

    middleware(request={"messages": [*messages, {"role": "user", "content": "continue"}]},
               session_id=session, api_mode="chat_completions")
    assert "uncompactable" not in advertised[-1]
    assert "projection_protected" not in advertised[-1]
    assert "useful" in advertised[-1]

    retry = json.loads(ctx.tools["manage_context"]["handler"](
        {"tool_call_ids": ["uncompactable", "projection_protected"], "action": "auto"}, session_id=session))
    retry_errors = {item["tool_call_id"]: item.get("error") for item in retry["items"]}
    assert retry_errors == {"uncompactable": "not_worthwhile", "projection_protected": "protected_error"}


def test_projection_protected_not_published_and_standalone_summarize_refuses(tmp_path, monkeypatch):
    monkeypatch.setenv("SESSION_NAVIGATION_STATE_PATH", str(tmp_path / "state.sqlite3"))
    ctx = FakeCtx(config={"enabled": True})
    state = adapter.plugin.register(ctx)
    session = "protected-publish"
    protected_body = json.dumps({
        "matches_format": "plaintext",
        "matches_text": "api_key = synthetic-test-placeholder\n" + ("padding row\n" * 90),
        "total_count": 1,
        "total_count_is_lower_bound": False,
        "truncated": False,
    })
    good_body = "\n".join(f"useful row {i:03d} retains a fact" for i in range(100))
    messages = [{"role": "user", "content": "inspect the outputs"}]

    def add(call_id, body, name, args):
        messages.extend([
            {"role": "assistant", "content": None, "tool_calls": [{"id": call_id, "type": "function", "function": {
                "name": name, "arguments": json.dumps(args)}}]},
            {"role": "tool", "tool_call_id": call_id, "content": body},
        ])

    add("projection_protected", protected_body, "search_files", {"pattern": "synthetic-test-placeholder"})
    add("useful", good_body, "read_file", {"path": "useful.txt"})
    middleware = ctx.middlewares["llm_request"][0]
    middleware(request={"messages": messages}, session_id=session, api_mode="chat_completions")
    middleware(request={"messages": [*messages, {"role": "user", "content": "continue"}]},
               session_id=session, api_mode="chat_completions")

    published = {row[0] for row in state.engine.store.connection.execute(
        "SELECT DISTINCT tool_call_id FROM adapter_targets").fetchall()}
    assert "projection_protected" not in published
    assert "useful" in published

    state.summarizer = object()
    out = json.loads(ctx.tools["summarize_context"]["handler"](
        {"tool_call_id": "projection_protected"}, session_id=session))
    assert out["ok"] is False
    assert out["error"] == "protected_error"


def test_summary_recoverable_rejection_expires_and_retry_recovers(tmp_path, monkeypatch):
    monkeypatch.setenv("SESSION_NAVIGATION_STATE_PATH", str(tmp_path / "state.sqlite3"))
    ctx = FakeCtx(config={"enabled": True})
    state = adapter.plugin.register(ctx)
    session = "verify-ttl"
    bad_body = json.dumps({"exit_code": 0, "output": "\n".join(f"results/file{i}.json " + "x" * 250 for i in range(24))})
    messages = [
        {"role": "user", "content": "inspect the output"},
        {"role": "assistant", "content": None, "tool_calls": [{"id": "uncompactable", "type": "function", "function": {
            "name": "terminal", "arguments": json.dumps({"command": "print_large_output"})}}]},
        {"role": "tool", "tool_call_id": "uncompactable", "content": bad_body},
    ]
    middleware = ctx.middlewares["llm_request"][0]
    middleware(request={"messages": messages}, session_id=session, api_mode="chat_completions")

    def manage(ids):
        return json.loads(ctx.tools["manage_context"]["handler"](
            {"tool_call_ids": ids, "action": "auto"}, session_id=session))

    def candidates():
        return {item["tool_call_id"] for item in json.loads(ctx.tools["list_context_items"]["handler"](
            {"view": "candidates", "limit": 20}, session_id=session))["items"]}

    first = manage(["uncompactable"])
    assert first["items"][0]["error"] == "not_worthwhile"
    assert "uncompactable" not in candidates()

    retry = manage(["uncompactable"])
    assert retry["items"][0]["error"] == "not_worthwhile"

    real_now = time.monotonic()
    monkeypatch.setattr(time, "monotonic",
                        lambda: real_now + adapter.factories.VERIFICATION_REJECTION_TTL_SECONDS + 1)
    assert "uncompactable" in candidates()

    class FakeSequenceSummarizer:
        accepts_budget = True

        def summarize_sequence(self, steps, *, action="auto", scope_key=None, **_budget_kwargs):
            return ({step["call_id"]: "Condensed filler output." for step in steps}), None

    state.summarizer = FakeSequenceSummarizer()
    recovered = manage(["uncompactable"])
    assert recovered["ok"] is True
    assert recovered["applied"] == 1
