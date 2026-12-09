"""Differential vectors and cross-writer tests; local runtimes, no model calls."""

from __future__ import annotations
import asyncio
from dataclasses import asdict, replace
import json
import os
from pathlib import Path
import subprocess
import tempfile

from session_navigation.engine import SessionNavigationEngine
from session_navigation.model import (
    ToolResultRecord,
    canonical,
    compute_invocation_digest,
    compute_sha256,
    _item_id,
)
from session_navigation.policy import (
    RuleSpanSelector,
    is_destructive_command,
    normalize_keep_lines,
    refusal_reason,
    render_compaction,
    required_evidence_lines,
    selectable_text,
    verified_facts,
)
from session_navigation.sqlite_store import SQLiteContextStore
from session_navigation.summary import validate_summary_text, summary_source, summary_feedback
from session_navigation.transport import SummarizerError
from session_navigation.pending_summary import settle_summary

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = json.loads((ROOT / "contracts/fixtures/core.json").read_text())
HOST_IDENTITY_FIXTURES = json.loads(
    (ROOT / "contracts/fixtures/host_identity.json").read_text()
)


def body(vector):
    if "content" in vector:
        return vector["content"]
    content = "\n".join([vector["line"]] * vector["repeat"]) + (
        "\n" + vector["suffix"] if vector["suffix"] else ""
    )
    if vector.get("numbered"):
        content = "\n".join(
            f"{index + 1}|{line}" for index, line in enumerate(content.splitlines())
        )
    return (
        json.dumps(
            {"content": content, "exit_code": 0},
            ensure_ascii=False,
            separators=(",", ":"),
        )
        if vector.get("envelope")
        else content
    )


def record(content, call_id="call"):
    invocation = {"tool_name": "read_file", "arguments": {"path": "source.txt"}}
    return ToolResultRecord(
        call_id,
        content=content,
        content_sha256=compute_sha256(content),
        invocation=invocation,
        invocation_digest=compute_invocation_digest(invocation),
    )


def _pad_to_bytes(prefix, byte_length):
    padding = byte_length - len(prefix.encode("utf-8"))
    assert padding >= 0
    return prefix + "e" * padding


def _large_filler_lines(count=280):
    return [
        f"routine filler {index:03d} " + "f" * 160
        for index in range(count)
    ]


def _ratio_boundary_content(delta):
    first = "x" * 40
    lines = [first, "x" * 200, "x" * 200, "x" * 200, "x" * 200]
    selected = RuleSpanSelector().select("\n".join(lines)).lines
    replacement = render_compaction("item_0123456789abcdef", selected)
    replacement_bytes = len(replacement.encode("utf-8"))
    while replacement_bytes % 9:
        first += "x"
        lines[0] = first
        selected = RuleSpanSelector().select("\n".join(lines)).lines
        replacement = render_compaction("item_0123456789abcdef", selected)
        replacement_bytes = len(replacement.encode("utf-8"))
    target = replacement_bytes * 10 // 9 + delta
    while len("\n".join(lines).encode("utf-8")) < target:
        current = len("\n".join(lines).encode("utf-8"))
        remaining = target - current
        line_length = 0 if remaining == 1 else min(240, remaining - 1)
        lines.insert(-2, "m" * line_length)
    content = "\n".join(lines)
    assert len(content.encode("utf-8")) == target
    assert list(RuleSpanSelector().select(content).lines) == list(selected)
    return content


def policy_evidence_vectors():
    evidence_line = _pad_to_bytes("evidence artifacts/result.json ", 1500)
    large_lines = _large_filler_lines()
    large_lines.insert(140, evidence_line)
    at_budget = [
        _pad_to_bytes(f"evidence artifacts/result-{index}.json ", 2048)
        for index in range(4)
    ]
    over_budget = [
        _pad_to_bytes(f"evidence artifacts/over-{index}.json ", 2049)
        for index in range(4)
    ]
    boundary_lines = _large_filler_lines()
    boundary_lines[100:100] = at_budget
    dominant_lines = _large_filler_lines()
    dominant_lines[100:100] = over_budget
    multibyte = "evidence artifacts/result.json " + "한" * 3000
    assert len(multibyte.encode("utf-8")) > 8192
    assert len(multibyte) < 8192
    cases = [
        ("long-evidence-50kb-hide", "\n".join(large_lines)),
        ("evidence-only-not-worthwhile", evidence_line),
        ("evidence-dominates-8196", "\n".join(dominant_lines)),
        ("evidence-boundary-8192-hide", "\n".join(boundary_lines)),
        ("replacement-exactly-90-not-worthwhile", _ratio_boundary_content(0)),
        ("replacement-below-90-hide", _ratio_boundary_content(1)),
        ("multibyte-evidence-dominates", multibyte),
    ]
    return [{"name": name, "content": content} for name, content in cases]


EXTRA_VECTORS = policy_evidence_vectors()


def snapshot(store):
    result = {}
    for table in (
        "meta",
        "items",
        "identities",
        "units",
        "calls",
        "adapter_sessions",
        "adapter_targets",
        "adapter_control",
    ):
        rows = []
        for row in store.connection.execute(f"SELECT * FROM {table} ORDER BY 1,2"):
            data = dict(row)
            for key in ("created_at", "updated_at", "recorded_at", "last_seen"):
                if key in data:
                    data[key] = 0
            for key in (
                "excerpt_lines",
                "invocation_snapshot",
                "context_hint",
                "capabilities",
            ):
                if isinstance(data.get(key), str):
                    data[key] = json.loads(data[key])
            rows.append(data)
        result[table] = rows
    return result


def result_view(result):
    item = asdict(result.item) if result.item else None
    if item:
        item.pop("expires_at")
        item.update(created_at=0, updated_at=0)
    plan = asdict(result.plan) if result.plan else None
    if plan:
        plan.pop("host_handle", None)
    return {
        "ok": result.ok,
        "error": result.error,
        "plan": plan,
        "item": item,
        "keep_lines_ignored": result.keep_lines_ignored,
        "keep_lines_normalized": result.keep_lines_normalized,
    }


async def vectors():
    scope = FIXTURES["scope"]
    policies = []
    for vector in [*FIXTURES["policies"], *EXTRA_VECTORS]:
        content = body(vector)
        tool_record = record(content)
        accepted, ignored, normalized = normalize_keep_lines(
            selectable_text(content), vector.get("keep", [])
        )
        selected = RuleSpanSelector().select(
            selectable_text(content), keep_lines=tuple(accepted)
        )
        policies.append(
            {
                "name": vector["name"],
                "sha": compute_sha256(content),
                "digest": tool_record.invocation_digest,
                "id": _item_id(
                    scope,
                    tool_record.call_id,
                    tool_record.content_sha256,
                    tool_record.invocation_digest,
                ),
                "refusal": refusal_reason(tool_record),
                "source": selectable_text(content),
                "evidence": required_evidence_lines(content),
                "selected": selected.lines if selected else None,
                "retention": {
                    "accepted": accepted,
                    "ignored": ignored,
                    "normalized": normalized,
                },
                "facts": verified_facts(content),
            }
        )
    operations = []

    class Summary:
        async def summarize(self, *args, **kwargs):
            return {"summary": self.text}

    for vector in [*FIXTURES["engine"], *EXTRA_VECTORS]:
        with tempfile.TemporaryDirectory() as directory:
            store = SQLiteContextStore(Path(directory) / "state.db")
            engine = SessionNavigationEngine(store)
            tool_record = record(body(vector))
            summary = Summary() if vector.get("summary") else None
            if summary:
                summary.text = vector["summary"]
            hide = await engine._apply(scope, tool_record, summarizer=summary,
                keep_lines=vector.get("keep"), allow_fallback=vector.get("allow_fallback", True))
            item_id = _item_id(
                scope,
                tool_record.call_id,
                tool_record.content_sha256,
                tool_record.invocation_digest,
            )
            conflict = engine.restore(scope, item_id, 99)
            unhide = engine.restore(scope, item_id, 1)
            rehide = await engine.compact(scope, tool_record)
            fork = store.fork_scope(scope, "hermes:default:child:unknown").to_dict()
            operations.append(
                {
                    "name": vector["name"],
                    "hide": result_view(hide),
                    "conflict": result_view(conflict),
                    "unhide": result_view(unhide),
                    "rehide": result_view(rehide),
                    "fork": fork,
                    "rows": snapshot(store),
                }
            )
            store.close()
    with tempfile.TemporaryDirectory() as directory:
        store = SQLiteContextStore(
            Path(directory) / "shared.db",
            scope_aliases={"hermes": ("unknown", "default")},
        )
        owner = dict(
            **FIXTURES["linkage"],
            adapter_id="hermes",
            adapter_protocol=1,
            capabilities=dict(hide=True, summarize=False, unhide=True),
            enabled=True,
            instance_id="fixture",
        )
        owner["tool_call_id"] = None
        store.register_adapter(FIXTURES["linkage"]["parent_scope"], **{
            **owner, "parent_scope": None, "tool_call_id": None, "subagent_id": None}, now=100)
        store.link_children(FIXTURES["linkage"]["parent_scope"], FIXTURES["linkage"]["tool_call_id"], [FIXTURES["linkage"]["subagent_id"]])
        registered = [
            store.register_adapter(scope, **owner, now=100),
            store.register_adapter(scope, **owner, now=101),
            store.register_adapter(scope, **owner, now=400),
        ]
        capability = [
            store.adapter_can(scope, "hide"),
            store.adapter_can(scope, "summarize"),
            store.adapter_can(scope.replace(":unknown", ":default"), "hide"),
        ]
        store.publish_targets(
            scope,
            [(record(f"original {index}", str(index)), {}) for index in range(258)],
        )
        target_calls = [row["tool_call_id"] for row in store.adapter_targets(scope)]
        store.ensure_message_units(
            scope, [("message", "user", compute_sha256("hi"), 2)]
        )
        messages = [
            store.set_message_visibility(
                scope,
                "message",
                kind="user",
                content_sha256=compute_sha256("hi"),
                char_count=2,
                visibility="hidden",
                expected_version=1,
            ),
            store.set_message_visibility(
                scope,
                "message",
                kind="user",
                content_sha256=compute_sha256("hi"),
                char_count=2,
                visibility="visible",
                expected_version=1,
            ),
        ]
        store.record_call(scope, "usage", 10, 20, 30, 0.25, 100)
        schema_info = {
            table: [
                dict(row)
                for row in store.connection.execute(f"PRAGMA table_info({table})")
            ]
            for table in (
                "meta",
                "items",
                "identities",
                "units",
                "calls",
                "adapter_sessions",
                "adapter_targets",
                "adapter_control",
            )
        }
        shared = dict(
            children=[{name: row[name] for name in ("scope_key", "parent_scope", "tool_call_id", "subagent_id")}
                      for row in store.child_scopes(FIXTURES["linkage"]["parent_scope"])],
            registered=registered,
            capability=capability,
            targetCalls=target_calls,
            messages=messages,
            hidden=store.hidden_message_keys(scope),
            rows=snapshot(store),
            schemaInfo=schema_info,
        )
        engine = SessionNavigationEngine(store)
        tool_record = record(body(FIXTURES["engine"][0]), "pending")
        item = (await engine.compact(scope, tool_record)).item
        store.put(
            scope,
            replace(item, compaction_source="summarize_pending", version=2),
            expected_version=1,
        )
        pending = [
            result_view(
                settle_summary(
                    store,
                    scope,
                    item.item_id,
                    2,
                    "Routine catalog annotation with no special facts.",
                )
            ),
            result_view(
                settle_summary(
                    store, scope, item.item_id, 2, "Routine catalog annotation."
                )
            ),
        ]
        store.close()
    return json.loads(
        json.dumps(
            {
                "canonical": [
                    canonical(json.loads(raw)) for raw in FIXTURES["canonical"]
                ],
                "aliases": [scope, scope.removesuffix("unknown") + "default"],
                "policies": policies,
                "summaries": [
                    validate_summary_text(
                        vector["source"], {"summary": vector["text"]}, ()
                    )
                    for vector in FIXTURES["summaries"]
                ],
                "summary_inputs": [summary_input_view(vector) for vector in FIXTURES["summary_inputs"]],
                "summary_feedback": [summary_feedback(vector["source"], {"summary": vector["text"]}, ()) for vector in FIXTURES["summaries"]],
                "summary_upgrades": await upgrade_vectors(),
                "commands": [
                    is_destructive_command("bash", {"command": command})
                    for command in FIXTURES["commands"]
                ],
                "operations": operations,
                "shared": shared,
                "pending": pending,
                "host_identity": host_identity_vectors(),
            }
        )
    )


def host_identity_vectors():
    assert HOST_IDENTITY_FIXTURES["version"] == 1
    omp_scope = HOST_IDENTITY_FIXTURES["omp"]["scope"]
    omp_tools = []
    for case in HOST_IDENTITY_FIXTURES["omp"]["tools"]:
        invocation = json.loads(case["expected_invocation_json"])
        content_sha = compute_sha256(case["expected_text"])
        digest = compute_invocation_digest(invocation)
        item_id = _item_id(omp_scope, case["call_id"], content_sha, digest, 0)
        assert content_sha == case["expected_content_sha256"], case["name"]
        assert digest == case["expected_invocation_digest"], case["name"]
        assert item_id == case["expected_item_id"], case["name"]
        omp_tools.append(
            {
                "name": case["name"],
                "canonical_invocation": canonical(invocation),
                "content_sha256": content_sha,
                "invocation_digest": digest,
                "item_id": item_id,
            }
        )
    hermes_invocations = []
    for case in HOST_IDENTITY_FIXTURES["hermes"]["invocations"]:
        invocation = json.loads(case["expected_invocation_json"])
        omitted = json.loads(case["expected_omitted_json"])
        digest = compute_invocation_digest(invocation, omitted or None)
        assert digest == case["expected_invocation_digest"], case["name"]
        hermes_invocations.append(
            {
                "name": case["name"],
                "canonical_invocation": canonical(invocation),
                "canonical_omitted": canonical(omitted),
                "invocation_digest": digest,
            }
        )
    multi = HOST_IDENTITY_FIXTURES["hermes"]["multi_result"]
    multi_inv = {"tool_name": "read_file", "arguments": {"path": "multi.txt"}}
    multi_digest = compute_invocation_digest(multi_inv)
    assert multi_digest == multi["expected_invocation_digest"]
    multi_items = []
    for res in multi["expected_results"]:
        item_id = _item_id(
            multi["scope"],
            multi["call_id"],
            compute_sha256(res["content"]),
            multi_digest,
            res["result_position"],
        )
        assert item_id == res["expected_item_id"]
        multi_items.append({"result_position": res["result_position"], "item_id": item_id})
    return {
        "version": HOST_IDENTITY_FIXTURES["version"],
        "omp_tools": omp_tools,
        "hermes_invocations": hermes_invocations,
        "hermes_multi_result": multi_items,
    }


def differences(expected, actual, path="root"):
    if isinstance(expected, dict) and isinstance(actual, dict):
        assert expected.keys() == actual.keys(), (
            f"{path}: keys {expected.keys()} != {actual.keys()}"
        )
        for key in expected:
            differences(expected[key], actual[key], f"{path}.{key}")
    elif isinstance(expected, list) and isinstance(actual, list):
        assert len(expected) == len(actual), (
            f"{path}: length {len(expected)} != {len(actual)}"
        )
        for index, (expected_value, actual_value) in enumerate(zip(expected, actual)):
            differences(expected_value, actual_value, f"{path}[{index}]")
    else:
        assert expected == actual, f"{path}: {expected!r} != {actual!r}"


async def upgrade_vectors():
    out = []
    for vector in FIXTURES["summary_upgrades"]:
        directory = tempfile.TemporaryDirectory()
        store = SQLiteContextStore(Path(directory.name) / "state.db")
        engine = SessionNavigationEngine(store)
        source = "Routine annotation details.\n" * 100 + "Count 42."
        tool_record = record(source)
        hidden = await engine.compact(FIXTURES["scope"], tool_record) if vector["early_hide"] else None
        feedback = []

        class Summary:
            async def summarize(self, *args, context=None, **kwargs):
                feedback.append((context or {}).get("validation_feedback"))
                if vector["race"]:
                    engine.restore(FIXTURES["scope"], hidden.item.item_id)
                return {"summary": vector["responses"][min(len(feedback) - 1, len(vector["responses"]) - 1)]}

        request = Summary()
        result = await engine.summarize(FIXTURES["scope"], tool_record, request)
        calls = len(feedback)
        if result.ok:
            await engine.summarize(FIXTURES["scope"], tool_record, request)
        items = store.items(FIXTURES["scope"])
        item = items[0] if items else None
        out.append(dict(name=vector["name"], ok=result.ok, error=result.error,
            source=item.compaction_source if item else None, version=item.version if item else None,
            calls=calls, cached_calls=len(feedback)-calls, feedback=feedback[1] if len(feedback)>1 else None,
            original=item is None or item.original == source,
            restored=item is None or engine.restore(FIXTURES["scope"], item.item_id).ok))
        store.close()
        directory.cleanup()
    return out


def summary_input_view(vector):
    source = vector["unit"] * vector["repeat"] + vector["tail"]
    try:
        return {"sha": compute_sha256(summary_source(source))}
    except SummarizerError as exc:
        return {"error": exc.reason}


def adapter_control_coverage():
    """B12: exercise the adapter_control lifecycle Python-side.

    Differential TS behavior belongs to packages/core/test (peer-owned);
    this pins the Python contract instead: get/set round-trip, revision
    bumps, session enabled sync, invalid-input rejection, SQLite CHECK on
    `enabled`, and DBError normalization when the write fails.
    """
    import sqlite3

    from session_navigation.db import DBError

    scope = FIXTURES["scope"]
    with tempfile.TemporaryDirectory() as directory:
        store = SQLiteContextStore(Path(directory) / "control.db")
        assert store.get_adapter_control("hermes") is None
        assert store.getAdapterControl("hermes") is None
        store.register_adapter(
            scope,
            adapter_id="hermes",
            instance_id="python-control",
            capabilities=dict(hide=True, summarize=False, unhide=True),
        )
        first = store.set_adapter_control("hermes", False, now=100.0)
        assert first == {
            "adapter_id": "hermes",
            "enabled": False,
            "revision": 1,
            "updated_at": 100.0,
        }
        assert store.adapter_session(scope)["enabled"] is False
        assert store.adapter_can(scope, "hide") is False
        second = store.setAdapterControl("hermes", True, now=200.0)
        assert second["enabled"] is True and second["revision"] == 2
        assert store.adapter_session(scope)["enabled"] is True
        assert store.adapter_can(scope, "hide") is True
        for bad in ("", "   ", None, 42):
            try:
                store.set_adapter_control(bad, True)
            except ValueError:
                pass
            else:
                raise AssertionError(f"set_adapter_control accepted {bad!r}")
        try:
            store.connection.execute(
                "INSERT INTO adapter_control(adapter_id, enabled, revision, updated_at)"
                " VALUES ('evil', 2, 1, 0.0)"
            )
        except sqlite3.IntegrityError:
            pass
        else:
            raise AssertionError("adapter_control accepted enabled=2")
        store.close()
    print("PASS adapter_control lifecycle (Python)")


def main():
    adapter_control_coverage()
    expected = asyncio.run(vectors())
    with tempfile.TemporaryDirectory() as vector_directory:
        extra_path = Path(vector_directory) / "extra-vectors.json"
        extra_path.write_text(
            json.dumps({"policies": EXTRA_VECTORS, "engine": EXTRA_VECTORS}),
            encoding="utf-8",
        )
        env = {**os.environ, "CORE_CONFORMANCE_EXTRA_VECTORS": str(extra_path)}
        for runtime in ("node", "bun"):
            output = subprocess.run(
                [runtime, str(ROOT / "packages/core/test/conformance-run.ts")],
                cwd=ROOT,
                check=True,
                capture_output=True,
                text=True,
                env=env,
            )
            differences(expected, json.loads(output.stdout))
            print(
                f"PASS differential Python vs TS+{runtime}: canonical, policy, summaries, mutations, replacements and final rows"
            )
            cross_writer(runtime)


def cross_writer(runtime):
    with tempfile.TemporaryDirectory() as directory:
        path = str(Path(directory) / "cross.db")
        scope = FIXTURES["scope"]
        tool_record = record(body(FIXTURES["engine"][0]))
        store = SQLiteContextStore(path)
        engine = SessionNavigationEngine(store)
        store.register_adapter(scope, **FIXTURES["linkage"], adapter_id="hermes", instance_id="python-cross",
            capabilities=dict(hide=True, summarize=False, unhide=True))
        item = engine.compact_sync(scope, tool_record).item
        replacement = item.compacted
        store.close()
        subprocess.run(
            [
                runtime,
                str(ROOT / "packages/core/test/cross-writer.ts"),
                path,
                "read-python",
            ],
            cwd=ROOT,
            check=True,
            capture_output=True,
            text=True,
        )
        store = SQLiteContextStore(path)
        saved = store.get(scope, item.item_id)
        assert saved.visibility == "visible" and saved.version == 2
        assert (
            saved.original == tool_record.content
            and saved.content_sha256 == tool_record.content_sha256
        )
        assert saved.compacted == replacement
        assert len(store.adapter_targets(scope)) == 1
        assert store.child_scopes(FIXTURES["linkage"]["parent_scope"])[0]["tool_call_id"] == FIXTURES["linkage"]["tool_call_id"]
        store.close()
        reverse = str(Path(directory) / "reverse.db")
        subprocess.run(
            [
                runtime,
                str(ROOT / "packages/core/test/cross-writer.ts"),
                reverse,
                "write-ts",
            ],
            cwd=ROOT,
            check=True,
            capture_output=True,
            text=True,
        )
        store = SQLiteContextStore(reverse)
        assert store.child_scopes(FIXTURES["linkage"]["parent_scope"])[0]["subagent_id"] == FIXTURES["linkage"]["subagent_id"]
        item = store.items(scope)[0]
        assert (
            item.visibility == "hidden"
            and item.version == 1
            and item.original == tool_record.content
        )
        assert item.compacted == replacement
        assert store.restore(scope, item.item_id, expected_version=1).ok
        store.close()
        subprocess.run(
            [
                runtime,
                str(ROOT / "packages/core/test/cross-writer.ts"),
                reverse,
                "verify-python",
            ],
            cwd=ROOT,
            check=True,
            capture_output=True,
            text=True,
        )
        print(f"PASS cross-writer Python -> TS+{runtime} -> Python and reverse")


if __name__ == "__main__":
    main()
