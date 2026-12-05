"""Restricted Hermes fork isolation contracts."""
from __future__ import annotations

import json

import pytest

from _adapter_loader import hermes_adapter

adapter = hermes_adapter()
plugin = adapter.plugin
isolation = adapter.isolation

DENIAL = json.dumps({"error": "Background review denied non-whitelisted tool: manage_context. Allowed here: read_file. Do not retry manage_context."})
WHITELIST_DENIAL = json.dumps({"error": "Tool 'manage_context' denied: not in this thread's tool whitelist"})
DISABLED_RESULT = json.dumps({"ok": False, "error": "disabled"})
VALIDATION_ERROR = json.dumps({"error": "tool_call to 'manage_context' is missing required argument(s): tool_call_ids"})
LONG_USER = "Please review the background outcome carefully. " * 6
REVIEW_PROMPT = (
    "Review the conversation above and consider saving to memory if appropriate."
    "\n\nInspect the conversation for durable preferences and project facts."
    "\n\nYou can only call skill management tools. Other tools will be denied at runtime \u2014 do not attempt them."
)
REVIEW_TRAILER_ONLY = (
    "You can only call skill management tools. Other tools will be denied at runtime \u2014 do not attempt them."
)


def _state(**overrides):
    defaults = {"is_enabled": lambda: True, "count_middlewares": lambda: 0}
    defaults.update(overrides)
    return plugin.PluginState(**defaults)


class _IntentLlm:
    def __init__(self):
        self.calls = 0

    def complete(self, **kwargs):
        self.calls += 1
        return type("Result", (), {"text": '{"intent":"cleanup_allowed"}'})()


def _body(label="large", rows=1100):
    return "\n".join(f"{label} row {i:04d} " + "x" * 20 for i in range(rows))


def _user_message(mode, text):
    if mode == "chat_completions":
        return {"role": "user", "content": text}
    return {"type": "message", "role": "user", "content": [{"type": "input_text", "text": text}]}


def _call(mode, call_id, name, arguments):
    if mode == "chat_completions":
        return {"role": "assistant", "content": "", "tool_calls": [
            {"id": call_id, "type": "function", "function": {"name": name, "arguments": arguments}}
        ]}
    return {"type": "function_call", "call_id": call_id, "name": name, "arguments": arguments}


def _output(mode, call_id, output):
    if mode == "chat_completions":
        return {"role": "tool", "tool_call_id": call_id, "content": output}
    return {"type": "function_call_output", "call_id": call_id, "output": output}


def _navigation_call(mode, shape, call_id="nav-denied"):
    if shape == "direct":
        return _call(mode, call_id, "manage_context", json.dumps({"tool_call_ids": ["seed-big"], "action": "auto"}))
    return _call(mode, call_id, "tool_call", json.dumps({"calls": [{"name": "manage_context", "arguments": {"tool_call_ids": ["seed-big"], "action": "auto"}}]}))


def _request(mode, user_text=LONG_USER, *, denial_output=None, shape="direct", phantom=True):
    items = [_user_message(mode, user_text)]
    items += [
        _call(mode, "seed-big", "read_file", json.dumps({"path": "seed.txt"})),
        _output(mode, "seed-big", _body("seed")),
    ]
    if denial_output is not None:
        items += [_navigation_call(mode, shape), _output(mode, "nav-denied", denial_output)]
    if phantom:
        items += [
            _call(mode, "phantom_call", "read_file", json.dumps({"path": "phantom.txt"})),
            _output(mode, "phantom_call", _body("phantom")),
        ]
    key = "messages" if mode == "chat_completions" else "input"
    return {
        key: items,
        "tools": [{"type": "function", "function": {"name": "manage_context"}}] if mode == "chat_completions" else [{"type": "function", "name": "manage_context"}],
    }


def _run(state, request, mode, session="iso-session", **kwargs):
    return plugin.make_middleware(state)(request=request, session_id=session, api_mode=mode, **kwargs)


def _conversation(out, mode):
    return out["messages"] if mode == "chat_completions" else out["input"]


def _assert_not_published(state, session, call_id):
    scope = plugin.scope_for(state, session)
    scope_key = scope.scope_key()
    assert state.store.lookup(scope_key, call_id) == []
    assert call_id not in json.dumps(state.engine.store.adapter_targets(scope))
    unit_rows = state.engine.store.connection.execute(
        "SELECT COUNT(*) AS n FROM units WHERE scope_key=? AND tool_call_id=?",
        (scope_key, call_id),
    ).fetchone()
    assert unit_rows["n"] == 0


def test_is_host_denial_exact_contract():
    assert isolation.is_host_denial(DENIAL) is True
    assert isolation.is_host_denial(WHITELIST_DENIAL) is True
    assert isolation.is_host_denial(json.dumps({"ok": False, "error": "not_found"})) is False
    assert isolation.is_host_denial(json.dumps({"ok": True})) is False
    assert isolation.is_host_denial(VALIDATION_ERROR) is False
    assert isolation.is_host_denial(json.dumps({"error": "Tool 'manage_context' denied: not allowed here"})) is False
    assert isolation.is_host_denial("Background review denied this tool") is False
    assert isolation.is_host_denial({"error": "denied"}) is False


def test_background_review_prompt_shape_is_narrow_compatibility_guard():
    assert isolation.is_background_review(REVIEW_PROMPT) is True
    assert isolation.is_background_review(REVIEW_TRAILER_ONLY) is False
    assert isolation.is_background_review("Review this.\n\n" + REVIEW_TRAILER_ONLY) is False


@pytest.mark.parametrize("mode", ["chat_completions", "codex_responses"])
def test_background_review_prompt_isolated_before_denial_and_usage_observation_ignored(mode):
    intent = _IntentLlm()
    state = _state(intent_llm=intent)
    session = f"review-{mode}"
    live = _request(mode, user_text="Inspect the seed output.", phantom=False, denial_output=None)
    _run(state, live, mode, session=session, api_request_id="main-request")
    state.usage.observe(
        session_id=session,
        api_request_id="main-request",
        usage={"prompt_tokens": 40_000},
        context_length=65_536,
    )
    intent.calls = 0

    fork = _request(mode, user_text=REVIEW_PROMPT, denial_output=None)
    result = _run(state, fork, mode, session=session, api_request_id="fork-request")
    outgoing = result["request"]
    rendered = json.dumps(_conversation(outgoing, mode), ensure_ascii=False)
    assert result["reason"].endswith("; restricted_context=background_review")
    assert "[context-navigation] eligible=" not in rendered
    assert "tool_choice" not in outgoing
    assert intent.calls == 0
    _assert_not_published(state, session, "phantom_call")
    scope_key = plugin.scope_for(state, session).scope_key()
    assert state.store.lookup(scope_key, "seed-big")

    state.usage.observe(
        session_id=session,
        api_request_id="fork-request",
        usage={"prompt_tokens": 900},
        context_length=1_000,
    )
    state.usage.observe(
        session_id=session,
        api_request_id="fork-request",
        usage={"prompt_tokens": 800},
        context_length=1_000,
    )
    assert state.usage.context_usage(session) == (40_000, 65_536)


@pytest.mark.parametrize("mode", ["chat_completions", "codex_responses"])
@pytest.mark.parametrize("shape", ["direct", "bridge"])
def test_denied_navigation_tail_suppresses_steering_and_marks_reason(mode, shape):
    intent = _IntentLlm()
    state = _state(intent_llm=intent)
    live = _request(mode, phantom=False, denial_output=None)
    _run(state, live, mode)
    intent.calls = 0
    fork = _request(mode, denial_output=DENIAL, shape=shape)
    result = _run(state, fork, mode)
    outgoing = result["request"]
    rendered = json.dumps(_conversation(outgoing, mode), ensure_ascii=False)
    assert "[context-navigation] eligible=" not in rendered
    assert "tool_choice" not in outgoing
    assert intent.calls == 0
    assert result["reason"].endswith("; restricted_context=denied")


@pytest.mark.parametrize("mode", ["chat_completions", "codex_responses"])
@pytest.mark.parametrize("shape", ["direct", "bridge"])
@pytest.mark.parametrize("output", [json.dumps({"ok": False, "error": "not_found"}), VALIDATION_ERROR])
def test_handler_errors_and_bridge_validation_are_not_denials(mode, shape, output):
    intent = _IntentLlm()
    state = _state(intent_llm=intent)
    request = _request(mode, denial_output=output, shape=shape)
    result = _run(state, request, mode, session=f"control-{mode}-{shape}")
    outgoing = result["request"]
    rendered = json.dumps(_conversation(outgoing, mode), ensure_ascii=False)
    assert "[context-navigation] eligible=" in rendered
    assert "restricted_context" not in result["reason"]
    assert intent.calls == 1


@pytest.mark.parametrize("mode", ["chat_completions", "codex_responses"])
def test_disabled_navigation_result_suppresses_only_that_turns_steering(mode):
    intent = _IntentLlm()
    state = _state(intent_llm=intent)
    session = f"disabled-{mode}"
    request = _request(mode, denial_output=DISABLED_RESULT)
    result = _run(state, request, mode, session=session)
    outgoing = result["request"]
    rendered = json.dumps(_conversation(outgoing, mode), ensure_ascii=False)
    assert "restricted_context" not in result["reason"]
    assert "[context-navigation] eligible=" not in rendered
    assert "tool_choice" not in outgoing
    assert intent.calls == 0
    scope_key = plugin.scope_for(state, session).scope_key()
    assert state.store.lookup(scope_key, "phantom_call")

    key = "messages" if mode == "chat_completions" else "input"
    fresh_items = list(request[key])
    fresh_items.append(_user_message(mode, "Continue with the next step and inspect the new output."))
    fresh_items.extend([
        _call(mode, "fresh-large", "read_file", json.dumps({"path": "fresh.txt"})),
        _output(mode, "fresh-large", _body("fresh")),
    ])
    fresh = dict(request)
    fresh[key] = fresh_items
    second = _run(state, fresh, mode, session=session)
    second_rendered = json.dumps(_conversation(second["request"], mode), ensure_ascii=False)
    assert "[context-navigation] eligible=" in second_rendered
    assert intent.calls == 1


@pytest.mark.parametrize("mode", ["chat_completions", "codex_responses"])
@pytest.mark.parametrize("user_text", [REVIEW_TRAILER_ONLY, "Review this ordinary implementation detail."])
def test_review_like_user_text_without_host_shape_or_denial_is_not_restricted(mode, user_text):
    state = _state(intent_llm=_IntentLlm())
    result = _run(state, _request(mode, user_text=user_text, denial_output=None), mode, session=f"negative-{mode}")
    assert "restricted_context" not in result["reason"]


@pytest.mark.parametrize("mode", ["chat_completions", "codex_responses"])
def test_restricted_request_does_not_publish_or_replace_live_transcript(mode):
    state = _state(intent_llm=_IntentLlm())
    session = f"publish-{mode}"
    live = _request(mode, phantom=False, denial_output=None)
    _run(state, live, mode, session=session)
    assert state.store.lookup(plugin.scope_for(state, session).scope_key(), "seed-big")

    fork = _request(mode, denial_output=DENIAL)
    result = _run(state, fork, mode, session=session)
    assert result["reason"].endswith("; restricted_context=denied")
    _assert_not_published(state, session, "phantom_call")
    scope = plugin.scope_for(state, session)
    scope_key = scope.scope_key()
    candidates = json.loads(plugin.make_list_handler(state)({"view": "candidates"}, session_id=session))
    assert "phantom_call" not in [row["tool_call_id"] for row in candidates["items"]]
    assert state.store.lookup(scope_key, "seed-big")


@pytest.mark.parametrize("mode", ["chat_completions", "codex_responses"])
def test_hidden_projection_is_identical_in_restricted_requests(mode):
    state = _state()
    session = f"projection-{mode}"
    seed = _request(mode, phantom=False, denial_output=None)
    _run(state, seed, mode, session=session)
    hidden = json.loads(plugin.make_hide_handler(state)({"tool_call_id": "seed-big"}, session_id=session))
    assert hidden["ok"] is True

    normal = _request(mode, phantom=False, denial_output=None)
    normal_out = _run(state, normal, mode, session=session)["request"]
    restricted_req = _request(mode, denial_output=DENIAL, phantom=False)
    restricted_out = _run(state, restricted_req, mode, session=session)["request"]

    def output_text(request):
        for item in _conversation(request, mode):
            if mode == "chat_completions":
                if item.get("role") == "tool" and item.get("tool_call_id") == "seed-big":
                    return item.get("content")
            elif item.get("type") == "function_call_output" and item.get("call_id") == "seed-big":
                return item.get("output")
        raise AssertionError("missing tool output")

    assert output_text(restricted_out) == output_text(normal_out)
    assert output_text(restricted_out) != _body("seed")
