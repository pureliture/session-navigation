import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, bytes } from "../../core/src/index.ts";
import { BunDriver } from "../../core/src/drivers/bun.ts";
import extension from "../src/extension.ts";
import { releaseExtension } from "../src/registration.ts";
import { OmpService, VERIFICATION_REJECTION_TTL_SECONDS } from "../src/service.ts";

const directories: string[] = [];
const stores: Store[] = [];

beforeEach(() => releaseExtension());

function cleanup() {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
}

function service(now?: () => number): OmpService {
  const store = new Store(new BunDriver(":memory:"));
  stores.push(store);
  return new OmpService(store, now);
}

function padToBytes(prefix: string, byteLength: number): string {
  return prefix + "e".repeat(byteLength - bytes(prefix));
}

function fillerLines(count = 280): string[] {
  return Array.from(
    { length: count },
    (_, index) => `routine filler ${String(index).padStart(3, "0")} ` + "f".repeat(160),
  );
}

function record(callId: string, content: string) {
  return {
    call_id: callId,
    tool_name: "read",
    arguments: { path: `${callId}.txt` },
    status: "ok",
    content,
  };
}

function evidenceOnly(): string {
  return padToBytes("evidence artifacts/result.json ", 1500);
}

function dominantEvidence(): string {
  const lines = fillerLines();
  lines.splice(
    100,
    0,
    ...[0, 1, 2, 3].map((index) => padToBytes(`evidence artifacts/over-${index}.json `, 2049)),
  );
  return lines.join("\n");
}

test("manage rows expose evidence_dominates and not_worthwhile exactly", async () => {
  const adapter = service();
  const records = [
    record("worthless", evidenceOnly()),
    record("dominant", dominantEvidence()),
    record("hideable", fillerLines().join("\n")),
  ];
  try {
    expect((await adapter.handle("prepare", { session_id: "a", snapshot_id: "s", records })).ok).toBe(true);
    const result = await adapter.handle("manage", {
      session_id: "a",
      snapshot_id: "s",
      tool_call_ids: records.map((item) => item.call_id),
      action: "hide",
    });
    const rows = new Map((result.items as any[]).map((item) => [item.tool_call_id, item]));
    expect(rows.get("hideable")).toMatchObject({ ok: true });
    expect(rows.get("worthless")).toMatchObject({ ok: false, error: "not_worthwhile" });
    expect(rows.get("dominant")).toMatchObject({ ok: false, error: "evidence_dominates" });
  } finally {
    cleanup();
  }
});

test("sequence-verified replacements use the strict ninety-percent gate", async () => {
  const adapter = service();
  const content = evidenceOnly();
  try {
    await adapter.handle("prepare", { session_id: "a", snapshot_id: "s", records: [record("seq", content)] });
    const result = await adapter.handle("manage", {
      session_id: "a",
      snapshot_id: "s",
      tool_call_ids: ["seq"],
      action: "auto",
      summaries: { seq: "s".repeat(1400) },
      sequence_verified: true,
    });
    expect((result.items as any[])[0]).toMatchObject({ ok: false, error: "not_worthwhile" });
  } finally {
    cleanup();
  }
});

test("summary-recoverable cleanup rejections are hidden for the TTL and recover at expiry", async () => {
  let now = 1000;
  const adapter = service(() => now);
  const content = evidenceOnly();
  try {
    await adapter.handle("prepare", { session_id: "a", snapshot_id: "s", records: [record("retry", content)] });
    const before = await adapter.handle("list_candidates", { session_id: "a", snapshot_id: "s", limit: 10 });
    expect((before.items as any[]).map((item) => item.tool_call_id)).toEqual(["retry"]);

    const failed = await adapter.handle("manage", {
      session_id: "a",
      snapshot_id: "s",
      tool_call_ids: ["retry"],
      action: "auto",
    });
    expect((failed.items as any[])[0]).toMatchObject({ ok: false, error: "not_worthwhile" });
    const suppressed = await adapter.handle("list_candidates", { session_id: "a", snapshot_id: "s", limit: 10 });
    expect(suppressed.items).toEqual([]);

    const explicit = await adapter.handle("manage", {
      session_id: "a",
      snapshot_id: "s",
      tool_call_ids: ["retry"],
      action: "auto",
    });
    expect((explicit.items as any[])[0]).toMatchObject({ ok: false, error: "not_worthwhile" });

    now += VERIFICATION_REJECTION_TTL_SECONDS;
    const recovered = await adapter.handle("list_candidates", { session_id: "a", snapshot_id: "s", limit: 10 });
    expect((recovered.items as any[]).map((item) => item.tool_call_id)).toEqual(["retry"]);
  } finally {
    cleanup();
  }
});

test("manage_context formats the new refusal codes for the user", async () => {
  const adapter = service();
  const events: Record<string, Function> = {};
  const tools: Record<string, any> = {};
  const chainable = () => ({ optional: () => ({}) });
  extension({
    zod: {
      object: () => ({}),
      string: chainable,
      number: () => ({ int: () => ({ min: () => ({ max: chainable }) }) }),
      array: () => chainable(),
      enum: () => chainable(),
    },
    on: (name: string, handler: Function) => {
      events[name] = handler;
    },
    registerTool: (tool: any) => {
      tools[tool.name] = tool;
    },
  } as any, { client: () => ({ request: (method, params) => adapter.handle(method, params), close: () => {} }) });
  const ctx = { sessionManager: { getSessionId: () => "evidence-ui" } };
  const content = evidenceOnly();
  const messages = [
    { role: "assistant", content: [{ type: "toolCall", id: "worthless", name: "read", arguments: { path: "worthless.txt" } }] },
    { role: "toolResult", toolCallId: "worthless", toolName: "read", isError: false, content: [{ type: "text", text: content }] },
  ];
  try {
    await events.session_start({}, { agent: { kind: "main" }, ...ctx });
    await events.context({ messages }, ctx);
    await events.assistant_message({ message: { role: "assistant", stopReason: "toolUse" } }, ctx);
    const rendered = await tools.manage_context.execute(
      "test",
      { tool_call_ids: ["worthless"], action: "hide" },
      undefined,
      undefined,
      ctx,
    );
    expect(rendered.details.items[0]).toMatchObject({ ok: false, error: "not_worthwhile" });
    expect(rendered.content[0].text).toContain("[failed: not_worthwhile]");
    await events.session_shutdown();
  } finally {
    cleanup();
    releaseExtension();
  }
});
