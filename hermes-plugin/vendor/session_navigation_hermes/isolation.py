"""Restricted background-context detection for Hermes navigation calls."""

from __future__ import annotations

import json
import re
from typing import Any, Callable

NAVIGATION_NAMES = ("manage_context", "hide_context", "summarize_context", "unhide_context", "list_context_items")

_REVIEW_PREFIXES = (
    "Review the conversation above and consider saving to memory if appropriate.",
    "Review the conversation above and update the skill library.",
    "Review the conversation above and update two things:",
)
_REVIEW_TRAILER = re.compile(
    r"\n\nYou can only call (?:memory and )?skill management tools\. "
    r"Other tools will be denied at runtime . do not attempt them\."
    r"(?: Exception . these configured tools are also allowed: [^\n]+\.)?\Z"
)


def is_background_review(text: str) -> bool:
    text = text.strip()
    return text.startswith(_REVIEW_PREFIXES) and bool(_REVIEW_TRAILER.search(text))


def _decode_output(output: Any) -> dict[str, Any] | None:
    if not isinstance(output, str):
        return None
    try:
        decoded = json.loads(output)
    except (TypeError, ValueError):
        return None
    return decoded if isinstance(decoded, dict) else None


def is_background_review_denial(output: Any) -> bool:
    decoded = _decode_output(output)
    if decoded is None or "ok" in decoded:
        return False
    error = decoded.get("error")
    return isinstance(error, str) and error.startswith("Background review denied non-whitelisted tool: ")


def is_host_denial(output: Any) -> bool:
    decoded = _decode_output(output)
    if decoded is None or "ok" in decoded:
        return False
    error = decoded.get("error")
    if not isinstance(error, str):
        return False
    return (
        is_background_review_denial(output)
        or (error.startswith("Tool '") and error.endswith("denied: not in this thread's tool whitelist"))
    )


def _is_plugin_disabled(output: Any) -> bool:
    decoded = _decode_output(output)
    return (
        decoded is not None
        and decoded.get("ok") is False
        and decoded.get("error") == "disabled"
    )


def _items(api_mode: str, request: dict[str, Any]) -> list[Any]:
    if api_mode == "chat_completions":
        items = request.get("messages")
    else:
        items = request.get("input")
    return items if isinstance(items, list) else []


def navigation_call_ids(api_mode: str, request: dict[str, Any], is_navigation_call: Callable[[str, str], bool], after_index: int = -1) -> set[str]:
    ids: set[str] = set()
    for item in _items(api_mode, request)[after_index + 1:]:
        if api_mode == "chat_completions":
            if not isinstance(item, dict) or not isinstance(item.get("tool_calls"), list):
                continue
            for call in item["tool_calls"]:
                if not isinstance(call, dict):
                    continue
                function = call.get("function")
                if not isinstance(function, dict):
                    continue
                if is_navigation_call(str(function.get("name") or ""), str(function.get("arguments") or "")) and isinstance(call.get("id"), str):
                    ids.add(call["id"])
        else:
            if not isinstance(item, dict) or item.get("type") != "function_call":
                continue
            if is_navigation_call(str(item.get("name") or ""), str(item.get("arguments") or "")) and isinstance(item.get("call_id"), str):
                ids.add(item["call_id"])
    return ids


def _parts_text(value: Any) -> str | None:
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        parts = [part.get("text") for part in value if isinstance(part, dict) and isinstance(part.get("text"), str)]
        return "".join(parts) if parts else None
    return None


def _navigation_outputs(api_mode: str, request: dict[str, Any], after_index: int, is_navigation_call: Callable[[str, str], bool]) -> list[str]:
    ids = navigation_call_ids(api_mode, request, is_navigation_call, after_index)
    if not ids:
        return []
    outputs = []
    for item in _items(api_mode, request)[after_index + 1:]:
        if not isinstance(item, dict):
            continue
        if api_mode == "chat_completions":
            if item.get("role") != "tool" or item.get("tool_call_id") not in ids:
                continue
            output = _parts_text(item.get("content"))
        else:
            if item.get("type") != "function_call_output" or item.get("call_id") not in ids:
                continue
            output = _parts_text(item.get("output"))
        if output is not None:
            outputs.append(output)
    return outputs


def navigation_stop_reason(api_mode: str, request: dict[str, Any], after_index: int, is_navigation_call: Callable[[str, str], bool]) -> str | None:
    disabled = False
    for output in _navigation_outputs(api_mode, request, after_index, is_navigation_call):
        if is_host_denial(output):
            return "denied"
        if _is_plugin_disabled(output):
            disabled = True
    return "disabled" if disabled else None


def navigation_has_background_review_denial(api_mode: str, request: dict[str, Any], after_index: int, is_navigation_call: Callable[[str, str], bool]) -> bool:
    return any(
        is_background_review_denial(output)
        for output in _navigation_outputs(api_mode, request, after_index, is_navigation_call)
    )


def turn_denied(api_mode: str, request: dict[str, Any], after_index: int, is_navigation_call: Callable[[str, str], bool]) -> bool:
    return navigation_stop_reason(api_mode, request, after_index, is_navigation_call) == "denied"
