import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  Engine,
  Store,
  bytes,
  compressionIsWorthwhile,
  defaults,
  evaluateCompaction,
  invocationDigest,
  renderCompaction,
  selectRule,
  selectRuleDetailed,
  sha256,
  type RecordInput,
} from "../src/index.ts";
import { makeDriver } from "./runtime.ts";

function padToBytes(prefix: string, byteLength: number): string {
  const padding = byteLength - bytes(prefix);
  assert.ok(padding >= 0);
  return prefix + "e".repeat(padding);
}

function fillerLines(count = 280): string[] {
  return Array.from(
    { length: count },
    (_, index) => `routine filler ${String(index).padStart(3, "0")} ` + "f".repeat(160),
  );
}

function record(content: string, callId: string): RecordInput {
  const invocation = { tool_name: "read_file", arguments: { path: "source.txt" } };
  return {
    call_id: callId,
    result_position: 0,
    content,
    content_sha256: sha256(content),
    invocation,
    invocation_digest: invocationDigest(invocation),
    status: "ok",
  };
}

async function withEngine(
  run: (engine: Engine, scope: string) => Promise<void> | void,
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "navigation-evidence-"));
  const store = new Store(makeDriver(join(directory, "state.db")));
  try {
    await run(new Engine(store), "hermes:default:evidence:unknown");
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

test("whole long evidence is retained verbatim and a 50KB output still hides", () =>
  withEngine(async (engine, scope) => {
    const evidenceLine = padToBytes("evidence artifacts/result.json ", 1500);
    const lines = fillerLines();
    lines.splice(140, 0, evidenceLine);
    const content = lines.join("\n");
    assert.ok(bytes(content) >= 50_000);

    const selection = selectRuleDetailed(content);
    assert.equal(selection.refusal, undefined);
    assert.ok(selection.lines?.includes(evidenceLine));

    const result = await engine.hide(scope, record(content, "long-evidence"));
    assert.equal(result.error, undefined);
    assert.equal(result.ok, true);
    assert.ok(result.item?.excerpt_lines.includes(evidenceLine));
    assert.ok(result.plan);
    assert.ok(bytes(result.plan!.replacement_text) < bytes(content));
  }));

test("evidence exactly at the 8192-byte budget hides but one byte over is evidence_dominates", () =>
  withEngine(async (engine, scope) => {
    const atBudget = [0, 1, 2, 3].map((index) =>
      padToBytes(`evidence artifacts/result-${index}.json `, 2048),
    );
    assert.equal(atBudget.reduce((sum, line) => sum + bytes(line), 0), 8192);
    const acceptedLines = fillerLines();
    acceptedLines.splice(100, 0, ...atBudget);
    const accepted = await engine.hide(
      scope,
      record(acceptedLines.join("\n"), "evidence-budget-boundary"),
    );
    assert.equal(accepted.error, undefined);
    assert.equal(accepted.ok, true);
    for (const line of atBudget) assert.ok(accepted.item?.excerpt_lines.includes(line));

    const overBudget = [0, 1, 2, 3].map((index) =>
      padToBytes(`evidence artifacts/over-${index}.json `, 2049),
    );
    assert.equal(overBudget.reduce((sum, line) => sum + bytes(line), 0), 8196);
    const refusedLines = fillerLines();
    refusedLines.splice(100, 0, ...overBudget);
    const content = refusedLines.join("\n");
    assert.equal(selectRuleDetailed(content).refusal, "evidence_dominates");
    const refused = await engine.hide(scope, record(content, "evidence-over-budget"));
    assert.equal(refused.ok, false);
    assert.equal(refused.error, "evidence_dominates");
  }));

test("an output consisting only of evidence is not_worthwhile", () =>
  withEngine(async (engine, scope) => {
    const content = padToBytes("evidence artifacts/result.json ", 1500);
    const result = await engine.hide(scope, record(content, "evidence-only"));
    assert.equal(result.ok, false);
    assert.equal(result.error, "not_worthwhile");
    assert.equal(engine.unhide(scope, "missing", 1).ok, false);
  }));

test("evidence budget counts UTF-8 bytes rather than characters", () => {
  const evidenceLine = "artifacts/result.json " + "한".repeat(30);
  assert.ok(evidenceLine.length < 100);
  assert.ok(bytes(evidenceLine) > 100);
  const selection = selectRuleDetailed(evidenceLine, [], {
    ...defaults,
    max_evidence_bytes: 100,
  });
  assert.equal(selection.lines, undefined);
  assert.equal(selection.refusal, "evidence_dominates");
});

test("the ninety-percent replacement boundary is strict", () => {
  const id = "item_0123456789abcdef";
  let excerptLine = "xxxxx";
  let replacement = renderCompaction(id, [excerptLine]);
  while (bytes(replacement) % 9) {
    excerptLine += "x";
    replacement = renderCompaction(id, [excerptLine]);
  }
  const exactOriginalLength = (bytes(replacement) * 10) / 9;
  assert.ok(Number.isInteger(exactOriginalLength));
  const exactOriginal =
    excerptLine + "\n" + "y".repeat(exactOriginalLength - bytes(excerptLine) - 1);
  assert.equal(
    evaluateCompaction(exactOriginal, id, exactOriginal, [excerptLine], undefined, undefined, false, true)
      .error,
    "not_worthwhile",
  );

  const belowOriginal = exactOriginal + "y";
  assert.equal(compressionIsWorthwhile(bytes(belowOriginal), bytes(replacement)), true);
  const evaluated = evaluateCompaction(
    belowOriginal,
    id,
    belowOriginal,
    [excerptLine],
    undefined,
    undefined,
    false,
    true,
  );
  assert.equal(evaluated.error, undefined);
  assert.equal(evaluated.rendered, replacement);
});

test("the legacy selectRule API still returns undefined for overlong non-evidence output", () => {
  const content = Array.from({ length: 8 }, (_, index) => `routine-${index}-` + "x".repeat(300)).join("\n");
  assert.equal(selectRule(content), undefined);
  assert.equal(selectRuleDetailed(content).refusal, undefined);
});
