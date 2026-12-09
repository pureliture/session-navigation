"""Safe bounded performance diagnostics for Hermes manage-context integration."""

from __future__ import annotations

from collections import deque
from datetime import datetime, timezone
import hashlib
import json
import logging
import math
import os
import re
import sys
import threading
import time
from typing import Any

MAX_PERF_DIAG_ENTRIES = 128
DEFAULT_SLOW_MS = 100.0
_SAFE_OP_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")
_SAFE_CODE_RE = re.compile(r"^[A-Za-z0-9_.-]{1,40}$")
_ALLOWLIST_KEYS = (
    "plugin",
    "op",
    "ts",
    "duration_ms",
    "ok",
    "error_code",
    "row_count",
    "unit_count",
    "byte_count",
    "cache_hit",
    "batch_size",
)

_logger = logging.getLogger("session_navigation.perf")
_lock = threading.Lock()
_ring: deque[dict[str, Any]] = deque(maxlen=MAX_PERF_DIAG_ENTRIES)


_DIAG_MODES = {
    "slow": "slow",
    "1": "verbose",
    "true": "verbose",
    "verbose": "verbose",
    "debug": "verbose",
}
_ERROR_ALIASES = {
    "DBFullError": "db_full",
    "DBError": "db_error",
    "EngineProtocolError": "engine_protocol",
    "UnsafeJournalError": "unsafe_journal_mode",
    "TimeoutError": "timeout",
}

MANAGE_CONTEXT_ERROR_EVENT = "manage_context.error"
MAX_MANAGE_ERROR_EVENT_CHARS = 512
_MAX_DURATION_MS = 86_400_000
_MANAGE_ERROR_TOOLS = frozenset({"manage_context", "batch", "hide", "unhide", "middleware"})
_MANAGE_ERROR_MODES = frozenset({"hide", "summarize", "restore", "auto"})
_MANAGE_ERROR_STAGES = frozenset({"validate", "gate", "engine", "timeout", "unknown"})
_TIMEOUT_ERROR_CODES = frozenset({"timeout", "summary_deadline"})
_VALIDATE_ERROR_CODES = frozenset({
    "missing_tool_call_id", "tool_call_ids_required", "invalid_tool_call_ids", "invalid_action",
    "missing_target_id", "target_ids_required", "invalid_target_ids",
    "invalid_keep_lines", "invalid_keep_lines_action", "invalid_version", "invalid_limit",
    "invalid_invocation", "not_found", "ambiguous",
})
_GATE_ERROR_CODES = frozenset({
    "disabled", "internal_target", "unsupported_tool", "unsupported_arguments", "not_long",
    "protected_error", "sensitive_invocation", "invocation_too_large", "invalid_invocation_order",
    "content_tampered", "destructive_command", "destructive_check_failed", "already_hidden",
    "small_result", "low_context_pressure", "summary_unavailable", "summarizer_unavailable",
    "input_too_large", "keep_lines_too_broad", "summary_budget",
})
_ENGINE_ERROR_CODES = frozenset({
    "pending_full", "in_progress", "version_conflict", "invocation_conflict", "verification_failed", "evidence_line_too_long",
    "evidence_dominates", "not_worthwhile",
    "db_error", "db_full", "engine_protocol", "engine_protocol_incompatible", "unsafe_journal_mode", "summarization_failed",
    "invalid_response", "invalid_json", "invalid_schema", "missing_text", "request_failed",
    "rate_limited", "context_length_exceeded", "authentication_failed", "permission_denied",
    "model_unavailable", "keep_lines_conflict",
})
_FORBIDDEN_CODE_PARTS = ("tool_call_id", "message", "body")
_CODE_REPLACEMENTS = (
    ("tool_call_id", "target_id"),
    ("message", "content"),
    ("body", "content"),
)
_SAFE_VERSION_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$")
_hermes_version_cache: str | None = None
_hermes_version_lock = threading.Lock()


def perf_diag_mode() -> str:
    raw = os.environ.get("SESSION_NAVIGATION_PERF_DIAG", "").strip().lower()
    resolved = _DIAG_MODES.get(raw, "off")
    return resolved


def sanitize_error_code(error: BaseException | str | None) -> str:
    """Return a short bounded ASCII error code without exception messages."""
    code = "error"
    if isinstance(error, str):
        trimmed = error.strip().lower()
        if _SAFE_CODE_RE.match(trimmed):
            code = trimmed
    elif isinstance(error, BaseException):
        name = type(error).__name__
        if name in _ERROR_ALIASES:
            code = _ERROR_ALIASES[name]
        else:
            lowered = name.strip().lower()
            if _SAFE_CODE_RE.match(lowered):
                code = lowered
    return code


def _nonneg_int(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value if value >= 0 else None


def _nonneg_float(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    f = float(value)
    if f < 0 or f != f:  # NaN / negative guard
        return None
    return round(f, 2)


def record_perf(
    op: str,
    *,
    duration_ms: float,
    ok: bool,
    ts: int | None = None,
    error_code: str | None = None,
    row_count: int | None = None,
    unit_count: int | None = None,
    byte_count: int | None = None,
    cache_hit: bool | None = None,
    batch_size: int | None = None,
    slow_threshold_ms: float = DEFAULT_SLOW_MS,
) -> dict[str, Any]:
    """Record a sanitized diagnostic metric in memory and optionally to stderr."""
    mode = perf_diag_mode()
    dur = _nonneg_float(duration_ms)
    if dur is None:
        dur = 0.0
    safe_op = op if isinstance(op, str) and _SAFE_OP_RE.match(op) else "unknown_op"
    safe_ts = _nonneg_int(ts)
    if safe_ts is None:
        safe_ts = int(time.time() * 1000)

    entry: dict[str, Any] = {
        "plugin": "hermes",
        "op": safe_op,
        "ts": safe_ts,
        "duration_ms": dur,
        "ok": bool(ok),
    }

    if not ok and error_code is not None:
        entry["error_code"] = sanitize_error_code(error_code)

    for key, val in (
        ("row_count", _nonneg_int(row_count)),
        ("unit_count", _nonneg_int(unit_count)),
        ("byte_count", _nonneg_int(byte_count)),
        ("batch_size", _nonneg_int(batch_size)),
    ):
        if val is not None:
            entry[key] = val

    if isinstance(cache_hit, bool):
        entry["cache_hit"] = cache_hit

    filtered = {key: entry[key] for key in _ALLOWLIST_KEYS if key in entry}

    with _lock:
        _ring.append(filtered)

    is_slow = (not filtered["ok"]) or dur >= max(0.0, float(slow_threshold_ms))
    if mode == "verbose" or (mode == "slow" and is_slow):
        payload = f"[session-nav:perf] {json.dumps(filtered, separators=(',', ':'))}\n"
        _logger.debug("%s", payload.rstrip())
        try:
            sys.stderr.write(payload)
        except OSError:
            pass

    return dict(filtered)


def recent_perf(limit: int = MAX_PERF_DIAG_ENTRIES) -> list[dict[str, Any]]:
    n = max(0, min(MAX_PERF_DIAG_ENTRIES, int(limit)))
    if n == 0:
        return []
    with _lock:
        items = list(_ring)[-n:]
    return [dict(item) for item in items]


def clear_perf() -> None:
    with _lock:
        _ring.clear()


def normalize_manage_error_code(error: BaseException | str | None) -> str:
    """Normalize an error code/class while removing identifier-shaped substrings."""
    code = sanitize_error_code(error)
    for source, replacement in _CODE_REPLACEMENTS:
        code = code.replace(source, replacement)
    if any(part in code for part in _FORBIDDEN_CODE_PARTS) or not _SAFE_CODE_RE.fullmatch(code):
        return "error"
    return code


def classify_manage_error_stage(error: BaseException | str | None) -> str:
    """Map a normalized adapter/engine error to its lifecycle stage."""
    raw = sanitize_error_code(error)
    if raw in _TIMEOUT_ERROR_CODES:
        return "timeout"
    if raw in _VALIDATE_ERROR_CODES:
        return "validate"
    if raw in _GATE_ERROR_CODES:
        return "gate"
    if raw in _ENGINE_ERROR_CODES:
        return "engine"
    return "unknown"


def _safe_version(value: Any) -> str:
    if not isinstance(value, str):
        return "unknown"
    trimmed = value.strip()
    return trimmed if _SAFE_VERSION_RE.fullmatch(trimmed) else "unknown"


def _detect_hermes_version() -> str:
    """Best-effort host version through Hermes' public user-agent API."""
    global _hermes_version_cache
    with _hermes_version_lock:
        if _hermes_version_cache is not None:
            return _hermes_version_cache
        version = "unknown"
        try:
            from hermes_cli.version_info import hermes_user_agent

            agent = hermes_user_agent("hermes")
            if isinstance(agent, str) and "/" in agent:
                version = _safe_version(agent.rsplit("/", 1)[1])
        except Exception:
            version = "unknown"
        _hermes_version_cache = version
        return version


def _detect_plugin_version() -> str:
    try:
        import session_navigation as engine_pkg

        return _safe_version(getattr(engine_pkg, "__version__", "unknown"))
    except Exception:
        return "unknown"


def _session_hash(session_id: Any) -> str:
    if not isinstance(session_id, str) or not session_id.strip():
        return "-"
    raw = session_id.strip().encode("utf-8", errors="replace")
    return hashlib.sha256(raw).hexdigest()[:12]


def _duration_ms(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0
    number = float(value)
    if not math.isfinite(number) or number < 0:
        return 0
    return min(_MAX_DURATION_MS, int(number))


def log_manage_context_error(
    logger: logging.Logger,
    *,
    code: BaseException | str | None,
    tool: str,
    mode: str,
    duration_ms: int | float,
    session_id: Any,
    stage: str | None = None,
    adapter: str = "hermes",
    hermes_version: str | None = None,
    plugin_version: str | None = None,
) -> None:
    """Emit one bounded ``manage_context.error`` event; never affect tool behavior."""
    try:
        normalized_code = normalize_manage_error_code(code)
        normalized_stage = stage if stage in _MANAGE_ERROR_STAGES else classify_manage_error_stage(code)
        normalized_tool = tool if tool in _MANAGE_ERROR_TOOLS else "manage_context"
        normalized_mode = mode if mode in _MANAGE_ERROR_MODES else "auto"
        normalized_adapter = adapter if isinstance(adapter, str) and _SAFE_CODE_RE.fullmatch(adapter) else "hermes"
        detected_hermes = _safe_version(hermes_version) if hermes_version is not None else _detect_hermes_version()
        detected_plugin = _safe_version(plugin_version) if plugin_version is not None else _detect_plugin_version()
        at = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        log_event(
            logger,
            MANAGE_CONTEXT_ERROR_EVENT,
            at=at,
            code=normalized_code,
            tool=normalized_tool,
            mode=normalized_mode,
            duration_ms=_duration_ms(duration_ms),
            adapter=normalized_adapter,
            hermes_version=detected_hermes,
            plugin_version=detected_plugin,
            session_hash=_session_hash(session_id),
            stage=normalized_stage,
        )
    except Exception:
        pass


def log_event(logger: logging.Logger, name: str, *, level: int = logging.INFO, **fields: Any) -> None:
    if not logger.isEnabledFor(level):
        return
    safe_str = re.compile(r"^[A-Za-z0-9_.:,+%-]{0,200}$")
    rendered = []
    for key, value in fields.items():
        if value is None:
            text = "-"
        elif isinstance(value, bool):
            text = "1" if value else "0"
        elif isinstance(value, int):
            text = str(value)
        elif isinstance(value, float):
            text = str(round(value, 1))
        elif isinstance(value, str) and safe_str.fullmatch(value):
            text = value
        else:
            text = "invalid"
        rendered.append(f"{key}={text}")
    suffix = " " + " ".join(rendered) if rendered else ""
    logger.log(level, "manage-context event=%s%s", name, suffix)
