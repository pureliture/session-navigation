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

test("manage rows expose evidence_dominates and not_worthwhile as skipped", async () => {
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
    expect(result).toMatchObject({ ok: true, applied: 1, skipped: 2, failed: 0 });
    const rows = new Map((result.items as any[]).map((item) => [item.tool_call_id, item]));
    expect(rows.get("hideable")).toMatchObject({ ok: true });
    expect(rows.get("hideable")?.skipped).toBeUndefined();
    expect(rows.get("worthless")).toMatchObject({ ok: false, skipped: true, error: "not_worthwhile" });
    expect(rows.get("dominant")).toMatchObject({ ok: false, skipped: true, error: "evidence_dominates" });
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
    expect(result).toMatchObject({ ok: true, applied: 0, skipped: 1, failed: 0 });
    expect((result.items as any[])[0]).toMatchObject({ ok: false, skipped: true, error: "not_worthwhile" });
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

    const skippedBatch = await adapter.handle("manage", {
      session_id: "a",
      snapshot_id: "s",
      tool_call_ids: ["retry"],
      action: "auto",
    });
    expect(skippedBatch).toMatchObject({ ok: true, applied: 0, skipped: 1, failed: 0 });
    expect((skippedBatch.items as any[])[0]).toMatchObject({ ok: false, skipped: true, error: "not_worthwhile" });
    const suppressed = await adapter.handle("list_candidates", { session_id: "a", snapshot_id: "s", limit: 10 });
    expect(suppressed.items).toEqual([]);

    const explicit = await adapter.handle("manage", {
      session_id: "a",
      snapshot_id: "s",
      tool_call_ids: ["retry"],
      action: "auto",
    });
    expect(explicit).toMatchObject({ ok: true, applied: 0, skipped: 1, failed: 0 });
    expect((explicit.items as any[])[0]).toMatchObject({ ok: false, skipped: true, error: "not_worthwhile" });

    now += VERIFICATION_REJECTION_TTL_SECONDS;
    const recovered = await adapter.handle("list_candidates", { session_id: "a", snapshot_id: "s", limit: 10 });
    expect((recovered.items as any[]).map((item) => item.tool_call_id)).toEqual(["retry"]);
  } finally {
    cleanup();
  }
});

function setupExtension(adapter: OmpService, sessionIdValue: string) {
  const events: Record<string, Function> = {};
  const tools: Record<string, any> = {};
  const commands: Record<string, any> = {};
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
    registerCommand: (name: string, opts: any) => {
      commands[name] = opts;
    },
  } as any, { client: () => ({ request: (method, params) => adapter.handle(method, params), close: () => {} }) });
  const ctx = { sessionManager: { getSessionId: () => sessionIdValue } };
  return { events, tools, commands, ctx };
}

test("manage_context formats policy skips neutrally without treating them as failures", async () => {
  const adapter = service();
  const { events, tools, ctx } = setupExtension(adapter, "evidence-ui");
  const messages = [
    { role: "assistant", content: [{ type: "toolCall", id: "worthless", name: "read", arguments: { path: "worthless.txt" } }] },
    { role: "toolResult", toolCallId: "worthless", toolName: "read", isError: false, content: [{ type: "text", text: evidenceOnly() }] },
    { role: "assistant", content: [{ type: "toolCall", id: "dominant", name: "read", arguments: { path: "dominant.txt" } }] },
    { role: "toolResult", toolCallId: "dominant", toolName: "read", isError: false, content: [{ type: "text", text: dominantEvidence() }] },
  ];
  try {
    await events.session_start({}, { agent: { kind: "main" }, ...ctx });
    await events.context({ messages }, ctx);
    await events.assistant_message({ message: { role: "assistant", stopReason: "toolUse" } }, ctx);
    const rendered = await tools.manage_context.execute(
      "test",
      { tool_call_ids: ["worthless", "dominant"], action: "hide" },
      undefined,
      undefined,
      ctx,
    );
    expect(rendered.details).toMatchObject({ ok: true, applied: 0, skipped: 2, failed: 0 });
    expect(rendered.details.items).toMatchObject([
      { tool_call_id: "worthless", ok: false, skipped: true, error: "not_worthwhile" },
      { tool_call_id: "dominant", ok: false, skipped: true, error: "evidence_dominates" },
    ]);
    const text = rendered.content[0].text as string;
    expect(text.startsWith("0 managed (2 skipped)")).toBe(true);
    expect(text).toContain("- [skipped: not_worthwhile] read worthless.txt");
    expect(text).toContain("- [skipped: evidence_dominates] read dominant.txt");
    expect(text).not.toContain("failed");
    await events.session_shutdown();
  } finally {
    cleanup();
    releaseExtension();
  }
});

test("manage_context separates managed, skipped, and true failures across mixed, failure-only, and invalid calls", async () => {
  const adapter = service();
  const { events, tools, ctx } = setupExtension(adapter, "evidence-mixed");
  const messages = [
    { role: "assistant", content: [{ type: "toolCall", id: "hideable", name: "read", arguments: { path: "hideable.txt" } }] },
    { role: "toolResult", toolCallId: "hideable", toolName: "read", isError: false, content: [{ type: "text", text: fillerLines().join("\n") }] },
    { role: "assistant", content: [{ type: "toolCall", id: "worthless", name: "read", arguments: { path: "worthless.txt" } }] },
    { role: "toolResult", toolCallId: "worthless", toolName: "read", isError: false, content: [{ type: "text", text: evidenceOnly() }] },
    { role: "assistant", content: [{ type: "toolCall", id: "dominant", name: "read", arguments: { path: "dominant.txt" } }] },
    { role: "toolResult", toolCallId: "dominant", toolName: "read", isError: false, content: [{ type: "text", text: dominantEvidence() }] },
  ];
  try {
    await events.session_start({}, { agent: { kind: "main" }, ...ctx });
    await events.context({ messages }, ctx);
    await events.assistant_message({ message: { role: "assistant", stopReason: "toolUse" } }, ctx);

    const invalidArgs = await tools.manage_context.execute(
      "test-invalid",
      { tool_call_ids: [] },
      undefined,
      undefined,
      ctx,
    );
    expect(invalidArgs.details).toEqual({ ok: false, error: "tool_call_ids_required" });
    expect(JSON.parse(invalidArgs.content[0].text)).toEqual({ ok: false, error: "tool_call_ids_required" });

    const onlyFailure = await tools.manage_context.execute(
      "test-failure",
      { tool_call_ids: ["missing"], action: "hide" },
      undefined,
      undefined,
      ctx,
    );
    expect(onlyFailure.details).toMatchObject({ ok: false, applied: 0, skipped: 0, failed: 1 });
    expect(onlyFailure.details.items).toEqual([{ tool_call_id: "missing", ok: false, error: "not_found" }]);
    const onlyFailureText = onlyFailure.content[0].text as string;
    expect(onlyFailureText.startsWith("0 managed (1 failed)")).toBe(true);
    expect(onlyFailureText).toContain("- [failed: not_found] missing");
    expect(onlyFailureText).not.toContain("skipped");

    const mixed = await tools.manage_context.execute(
      "test-mixed",
      { tool_call_ids: ["hideable", "worthless", "dominant", "missing"], action: "hide" },
      undefined,
      undefined,
      ctx,
    );
    expect(mixed.details).toMatchObject({ ok: false, applied: 1, skipped: 2, failed: 1 });
    const mixedItems = new Map((mixed.details.items as any[]).map((item) => [item.tool_call_id, item]));
    expect(mixedItems.get("missing")).toEqual({ tool_call_id: "missing", ok: false, error: "not_found" });
    expect(mixedItems.get("missing")?.skipped).toBeUndefined();
    const mixedText = mixed.content[0].text as string;
    expect(mixedText).toContain("1 managed (1 hide, 2 skipped, 1 failed)");
    expect(mixedText).toContain("- [hide] read hideable.txt");
    expect(mixedText).toContain("- [skipped: not_worthwhile] read worthless.txt");
    expect(mixedText).toContain("- [skipped: evidence_dominates] read dominant.txt");
    expect(mixedText).toContain("- [failed: not_found] missing");

    const alreadyHidden = await tools.manage_context.execute(
      "test-already-hidden",
      { tool_call_ids: ["hideable"], action: "hide" },
      undefined,
      undefined,
      ctx,
    );
    expect(alreadyHidden.details).toMatchObject({ ok: true, applied: 0, skipped: 1, failed: 0 });
    const alreadyHiddenText = alreadyHidden.content[0].text as string;
    expect(alreadyHiddenText.startsWith("0 managed (1 skipped)")).toBe(true);
    expect(alreadyHiddenText).toContain("- [skipped: already_hidden] read");

    await events.session_shutdown();
  } finally {
    cleanup();
    releaseExtension();
  }
});

test("overlay displays neutral skipped notice on single-item hide and manage skip outcomes", async () => {
  const adapter = service();
  const { events, commands, ctx } = setupExtension(adapter, "evidence-overlay");
  const messages = [
    { role: "assistant", content: [{ type: "toolCall", id: "worthless", name: "read", arguments: { path: "worthless.txt" } }] },
    { role: "toolResult", toolCallId: "worthless", toolName: "read", isError: false, content: [{ type: "text", text: evidenceOnly() }] },
  ];
  try {
    await events.session_start({}, { agent: { kind: "main" }, ...ctx });
    await events.context({ messages }, ctx);
    await events.assistant_message({ message: { role: "assistant", stopReason: "toolUse" } }, ctx);

    let factory: any = null;
    const tuiCtx = {
      ...ctx,
      mode: "tui",
      ui: {
        custom: async (f: any) => {
          factory = f;
          return undefined;
        },
        notify: () => {},
        select: async () => "abort_request",
      },
      abort: () => {},
    };
    await commands["manage-context"].handler("", tuiCtx);
    let onRender: (() => void) | undefined;
    const component = await factory(
      {
        requestRender: () => {
          const resolve = onRender;
          onRender = undefined;
          resolve?.();
        },
      },
      {},
      {},
      () => {},
    );

    const hideRendered = new Promise<void>((resolve) => {
      onRender = resolve;
    });
    await component.handleInput("h");
    await hideRendered;
    expect(component.render(100)).toContain("skipped: not_worthwhile");

    const manageRendered = new Promise<void>((resolve) => {
      onRender = resolve;
    });
    await component.handleInput("m");
    await manageRendered;
    expect(component.render(100)).toContain("skipped: not_worthwhile");

    await events.session_shutdown();
  } finally {
    cleanup();
    releaseExtension();
  }
});
