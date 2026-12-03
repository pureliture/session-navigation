import { expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../../packages/core/src/index.ts";
import { NodeDriver } from "../../packages/core/src/drivers/node.ts";
import { PaseoService } from "./service.ts";
import {
  clearServerPerf,
  isPerfWindowActive,
  parsePerfWindowExpiry,
  recentServerPerf,
  recordServerPerf,
  shouldWritePerfEntry,
} from "./diagnostics.ts";

function setupFixture(prefix = "paseo-perf-"): {
  home: string;
  store: Store;
  service: PaseoService;
  cleanup: () => void;
} {
  const home = mkdtempSync(join(tmpdir(), prefix));
  const store = new Store(new NodeDriver(join(home, "state.sqlite3")));
  const service = new PaseoService(store, home);
  return {
    home,
    store,
    service,
    cleanup() {
      store.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("OMP lazy paged list hydrates only requested slice, preserves group boundaries and search, and mutates single records", async () => {
  const fx = setupFixture("paseo-omp-lazy-");
  try {
    const scope = "omp:default:lazy-session:default";
    const sessDir = join(fx.home, ".omp", "agent", "sessions", "proj");
    mkdirSync(sessDir, { recursive: true });
    const lines: string[] = [];
    // Build 180 turns: 1 user + consecutive read tools + assistant text, with unique search needles.
    let ts = 1000;
    for (let i = 0; i < 120; i++) {
      lines.push(
        JSON.stringify({
          type: "message",
          id: `u_${i}`,
          message: { role: "user", timestamp: ++ts, content: `User prompt ${i}` },
        }),
      );
      lines.push(
        JSON.stringify({
          type: "message",
          id: `a_${i}`,
          message: {
            role: "assistant",
            timestamp: ++ts,
            content: [
              { type: "toolCall", id: `call_${i}_1`, name: "read", arguments: { path: `/tmp/file_${i}_one.txt` } },
              { type: "toolCall", id: `call_${i}_2`, name: "read", arguments: { path: `/tmp/file_${i}_two.txt` } },
            ],
          },
        }),
      );
      lines.push(
        JSON.stringify({
          type: "message",
          id: `t_${i}_1`,
          message: {
            role: "toolResult",
            toolCallId: `call_${i}_1`,
            toolName: "read",
            isError: false,
            content: [{ type: "text", text: `output ${i}-1 ` + "A".repeat(300) }],
          },
        }),
      );
      lines.push(
        JSON.stringify({
          type: "message",
          id: `t_${i}_2`,
          message: {
            role: "toolResult",
            toolCallId: `call_${i}_2`,
            toolName: "read",
            isError: false,
            content: [{ type: "text", text: `output ${i}-2 ` + "B".repeat(300) }],
          },
        }),
      );
    }
    writeFileSync(join(sessDir, "2026_lazy-session.jsonl"), lines.join("\n"));
    fx.store.register(scope, {
      adapter_id: "omp",
      adapter_protocol: 1,
      capabilities: { hide: true, summarize: true, unhide: true },
      enabled: true,
      instance_id: "test",
    });

    clearServerPerf();
    // 120 * 3 rows = 360 total rows; request limit 3 starting mid tool-group so boundary expands cleanly.
    const paged = await fx.service.handle("list", {
      scope_key: scope,
      limit: 1,
      before_index: 3, // lands on tool 2 (index 2 of [u0, t0_1, t0_2]), must pull in t0_1 as well!
    });
    expect(paged.ok).toBe(true);
    expect(paged.totals.total_rows).toBe(360);
    expect(paged.items.map((r: any) => r.timeline_index)).toEqual([1, 2]);
    expect(paged.has_older).toBe(true);
    expect(paged.next_before_index).toBe(1);
    expect(typeof paged.items[0].tool_input).toBe("string");
    expect(typeof paged.items[0].tool_output).toBe("string");

    const diag = recentServerPerf(10).find((e) => e.op === "list");
    expect(diag?.row_count).toBe(360);
    expect(diag?.hydrated_count).toBe(2);
    const firstIndexDiag = recentServerPerf(10)
      .filter((entry) => entry.op === "omp_timeline_index")
      .slice(-1)[0];
    expect(firstIndexDiag?.cache_hit).toBe(false);
    expect(firstIndexDiag?.row_count).toBeGreaterThan(0);
    expect(firstIndexDiag?.index_bytes).toBeGreaterThan(0);

    // Query search must still find arguments (tool_input) across lazy-indexed rows!
    const searched = await fx.service.handle("list", {
      scope_key: scope,
      query: "/tmp/file_5_two.txt",
    });
    expect(searched.ok).toBe(true);
    expect(searched.items.length).toBe(1);
    expect(searched.items[0].tool_call_id).toBe("call_5_2");
    const warmIndexDiag = recentServerPerf(10)
      .filter((entry) => entry.op === "omp_timeline_index")
      .slice(-1)[0];
    expect(warmIndexDiag?.cache_hit).toBe(true);

    // Hide + unhide single record via lazy lookup
    const targetId = searched.items[0].item_id;
    const hidden = await fx.service.handle("hide", { scope_key: scope, item_id: targetId });
    expect(hidden.ok).toBe(true);
    expect(hidden.visibility).toBe("hidden");

    const listedAfterHide = await fx.service.handle("list", {
      scope_key: scope,
      limit: 5,
    });
    expect(listedAfterHide.totals.hidden_count).toBe(1);
    expect(listedAfterHide.totals.saved_bytes).toBeGreaterThan(0);

    const restored = await fx.service.handle("unhide", {
      scope_key: scope,
      item_id: targetId,
      expected_version: hidden.version,
    });
    expect(restored.ok).toBe(true);
    expect(restored.visibility).toBe("visible");
  } finally {
    fx.cleanup();
  }
});

test("Hermes keyset index survives hide/unhide overlay updates and supports paged/search/mutate", async () => {
  const fx = setupFixture("paseo-hermes-lazy-");
  try {
    const sessionId = "h-session-1";
    const scope = `hermes:default:${sessionId}:unknown`;
    const hermesDir = join(fx.home, ".hermes");
    mkdirSync(hermesDir, { recursive: true });
    const dbPath = join(hermesDir, "state.db");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_session_id TEXT, started_at INTEGER, model_config TEXT);
        CREATE TABLE messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          role TEXT NOT NULL,
          content TEXT,
          tool_call_id TEXT,
          tool_calls TEXT,
          tool_name TEXT,
          codex_message_items TEXT,
          api_content TEXT,
          compacted INTEGER DEFAULT 0,
          _compressed_summary INTEGER DEFAULT 0,
          active INTEGER DEFAULT 1
        );
      `);
      db.prepare("INSERT INTO sessions (id, started_at, model_config) VALUES (?, ?, ?)").run(
        sessionId,
        100,
        JSON.stringify({ _usage_anchor: { prompt_tokens: 1500, completion_tokens: 200 } }),
      );
      const insertMsg = db.prepare(
        `INSERT INTO messages (session_id, role, content, tool_call_id, tool_calls, tool_name, _compressed_summary, active)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
      );
      // Pre-summary rows to verify pre-chunk slot counting
      insertMsg.run(sessionId, "user", "Pre-compaction prompt", null, null, null, 0);
      insertMsg.run(sessionId, "assistant", "Pre-compaction reply", null, null, null, 0);
      // Flagged compaction summary row
      insertMsg.run(sessionId, "assistant", "Compacted summary row", null, null, null, 1);
      // 310 pairs (>256 keyset batch size) of user/assistant+tool
      for (let i = 0; i < 160; i++) {
        insertMsg.run(sessionId, "user", `Turn user ${i}`, null, null, null, 0);
        const callId = `hc_${i}`;
        insertMsg.run(
          sessionId,
          "assistant",
          null,
          null,
          JSON.stringify([
            {
              id: callId,
              function: { name: "read_file", arguments: JSON.stringify({ path: `/repo/h_${i}.py` }) },
            },
          ]),
          null,
          0,
        );
        insertMsg.run(
          sessionId,
          "tool",
          `result body ${i} ` + "Z".repeat(400),
          callId,
          null,
          "read_file",
          0,
        );
      }

      fx.store.register(scope, {
        adapter_id: "hermes",
        adapter_protocol: 1,
        capabilities: { hide: true, summarize: true, unhide: true },
        enabled: true,
        instance_id: "test",
      });

      clearServerPerf();
      const page = await fx.service.handle("list", {
        scope_key: scope,
        limit: 20,
      });
      expect(page.ok).toBe(true);
      // 1 summary + 160 user + 160 tool = 321 rows
      expect(page.totals.total_rows).toBe(321);
      expect(page.items.length).toBe(20);
      expect(page.context?.used_tokens).toBe(1700);
      expect(page.has_older).toBe(true);
      const firstIndexDiag = recentServerPerf()
        .filter((entry) => entry.op === "hermes_timeline_index")
        .slice(-1)[0];
      expect(firstIndexDiag?.cache_hit).toBe(false);
      expect(firstIndexDiag?.index_bytes).toBeGreaterThan(0);

      // Search matches tool_input from batch without loading full content
      const search = await fx.service.handle("list", {
        scope_key: scope,
        query: "/repo/h_12.py",
      });
      expect(search.ok).toBe(true);
      expect(search.items.length).toBe(1);
      expect(search.items[0].tool_call_id).toBe("hc_12");
      const warmIndexDiag = recentServerPerf()
        .filter((entry) => entry.op === "hermes_timeline_index")
        .slice(-1)[0];
      expect(warmIndexDiag?.cache_hit).toBe(true);

      // Hide item + hide message and verify totals & overlay survive cache hits
      const hiddenTool = await fx.service.handle("manage", {
        scope_key: scope,
        action: "hide",
        tool_call_ids: ["hc_12"],
      });
      expect(hiddenTool.ok).toBe(true);

      const hiddenMsg = await fx.service.handle("hide", {
        scope_key: scope,
        item_id: page.items[0].item_id,
      });
      expect(hiddenMsg.ok).toBe(true);

      const afterMutate = await fx.service.handle("list", {
        scope_key: scope,
        limit: 25,
      });
      expect(afterMutate.ok).toBe(true);
      expect(afterMutate.totals.hidden_count).toBe(2);
      expect(afterMutate.totals.saved_bytes).toBeGreaterThan(0);
      const reloadedHiddenMsg = afterMutate.items.find(
        (r: any) => r.item_id === page.items[0].item_id,
      );
      expect(reloadedHiddenMsg?.visibility).toBe("hidden");
    } finally {
      db.close();
    }
  } finally {
    fx.cleanup();
  }
});

test("scopes computes batch counts cleanly across 100 registered scopes", async () => {
  const fx = setupFixture("paseo-100-scopes-");
  try {
    for (let i = 0; i < 100; i++) {
      const scope = `omp:default:s_${String(i).padStart(3, "0")}:default`;
      fx.store.register(scope, {
        adapter_id: "omp",
        adapter_protocol: 1,
        capabilities: { hide: true, summarize: true, unhide: true },
        enabled: true,
        instance_id: "test",
      });
      if (i % 2 === 0) {
        fx.store.upsertUnits(scope, [
          {
            unit_id: `msg:user:${1000 + i}:abc`,
            kind: "user",
            tool_call_id: null,
            content_sha256: "abc",
            char_count: 100,
            visibility: i % 4 === 0 ? "hidden" : "visible",
          },
        ]);
      }
    }
    const res = await fx.service.handle("scopes", {});
    expect(res.ok).toBe(true);
    expect(res.scopes.length).toBe(100);
    const s0 = res.scopes.find((s: any) => s.scope_key === "omp:default:s_000:default");
    const s2 = res.scopes.find((s: any) => s.scope_key === "omp:default:s_002:default");
    expect(s0.capabilities.unhide).toBe(true);
    expect(s2.capabilities.unhide).toBe(false);
  } finally {
    fx.cleanup();
  }
});

test("performance windows expire strictly and log only relevant timeline operations", () => {
  const expiresAt = 1_900_000_000_000;
  expect(parsePerfWindowExpiry(JSON.stringify({ expiresAt }))).toBe(expiresAt);
  expect(parsePerfWindowExpiry(JSON.stringify({ expiresAt: "later" }))).toBe(0);
  expect(isPerfWindowActive(expiresAt - 1, expiresAt)).toBe(true);
  expect(isPerfWindowActive(expiresAt, expiresAt)).toBe(false);
  expect(shouldWritePerfEntry("window", "list", false)).toBe(true);
  expect(shouldWritePerfEntry("window", "omp_timeline_index", false)).toBe(true);
  expect(shouldWritePerfEntry("window", "hide", false)).toBe(false);
  expect(shouldWritePerfEntry("slow", "hide", false)).toBe(false);
});
test("server diagnostics enforce strict allowlist and never write to stdout", () => {
  clearServerPerf();
  const prevDiag = process.env.SESSION_NAVIGATION_PERF_DIAG;
  const origStdout = process.stdout.write;
  const origStderr = process.stderr.write;
  let stdoutSeen = "";
  let stderrSeen = "";
  process.stdout.write = ((chunk: any) => {
    stdoutSeen += String(chunk);
    return true;
  }) as any;
  process.stderr.write = ((chunk: any) => {
    stderrSeen += String(chunk);
    return true;
  }) as any;
  try {
    process.env.SESSION_NAVIGATION_PERF_DIAG = "verbose";
    const recorded = recordServerPerf({
      op: "list",
      duration_ms: 12.345,
      ok: false,
      error_code: "secret user message should not pass verbatim",
      adapter: "omp",
      row_count: 500,
      hydrated_count: 20,
      ...({
        query: "secret query text",
        message_text: "private user text",
        api_key: "sk-live-secret",
        compacted: "hidden text",
        path: "/Users/secret/file",
      } as any),
    });
    expect(recorded.error_code).toBe("error");
    expect((recorded as any).query).toBeUndefined();
    expect((recorded as any).message_text).toBeUndefined();
    expect((recorded as any).api_key).toBeUndefined();
    expect((recorded as any).compacted).toBeUndefined();
    expect((recorded as any).path).toBeUndefined();
    expect(stdoutSeen).toBe("");
    expect(stderrSeen).toContain("[session-nav:perf]");
    expect(stderrSeen).not.toContain("secret query text");
    expect(stderrSeen).not.toContain("sk-live-secret");
  } finally {
    process.stdout.write = origStdout;
    process.stderr.write = origStderr;
    if (prevDiag === undefined) delete process.env.SESSION_NAVIGATION_PERF_DIAG;
    else process.env.SESSION_NAVIGATION_PERF_DIAG = prevDiag;
    clearServerPerf();
  }
});

test("Hermes index appends only new rows and falls back on in-place edits", async () => {
  const fx = setupFixture("paseo-hermes-append-");
  const sessionId = "h-append";
  const scope = `hermes:default:${sessionId}:unknown`;
  const hermesDir = join(fx.home, ".hermes");
  mkdirSync(hermesDir, { recursive: true });
  const dbPath = join(hermesDir, "state.db");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_session_id TEXT, started_at INTEGER, model_config TEXT);
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT,
        tool_call_id TEXT,
        tool_calls TEXT,
        tool_name TEXT,
        codex_message_items TEXT,
        api_content TEXT,
        compacted INTEGER DEFAULT 0,
        _compressed_summary INTEGER DEFAULT 0,
        active INTEGER DEFAULT 1
      );
    `);
    db.prepare("INSERT INTO sessions (id, started_at, model_config) VALUES (?, ?, ?)").run(
      sessionId,
      100,
      JSON.stringify({ _usage_anchor: { prompt_tokens: 300, completion_tokens: 20 } }),
    );
    const insert = db.prepare(
      `INSERT INTO messages (session_id, role, content, tool_call_id, tool_calls, tool_name, active)
       VALUES (?, ?, ?, ?, ?, ?, 1)`,
    );
    insert.run(sessionId, "user", "Hermes append seed", null, null, null);
    insert.run(
      sessionId,
      "assistant",
      null,
      null,
      JSON.stringify([
        {
          id: "hermes_call_old",
          function: { name: "read_file", arguments: JSON.stringify({ path: "/repo/old.py" }) },
        },
      ]),
      null,
    );
    insert.run(sessionId, "tool", "old result body", "hermes_call_old", null, "read_file");

    fx.store.register(scope, {
      adapter_id: "hermes",
      adapter_protocol: 1,
      capabilities: { hide: true, summarize: true, unhide: true },
      enabled: true,
      instance_id: "test",
    });

    clearServerPerf();
    const first = await fx.service.handle("list", { scope_key: scope, limit: 20 });
    expect(first.ok).toBe(true);
    expect(first.totals.total_rows).toBe(2);
    const firstIndex = recentServerPerf()
      .filter((entry) => entry.op === "hermes_timeline_index")
      .slice(-1)[0];
    expect(firstIndex?.index_mode).toBe("full");
    const seedIds = first.items.map((item) => item.item_id);

    insert.run(sessionId, "user", "Hermes appended prompt", null, null, null);
    insert.run(
      sessionId,
      "assistant",
      null,
      null,
      JSON.stringify([
        {
          id: "hermes_call_new",
          function: { name: "read_file", arguments: JSON.stringify({ path: "/repo/new.py" }) },
        },
      ]),
      null,
    );
    insert.run(sessionId, "tool", "appended result body", "hermes_call_new", null, "read_file");

    clearServerPerf();
    const appended = await fx.service.handle("list", { scope_key: scope, limit: 20 });
    expect(appended.ok).toBe(true);
    expect(appended.totals.total_rows).toBe(4);
    expect(appended.items.some((item) => item.summary_line?.includes("appended result body"))).toBe(
      true,
    );
    const appendIndex = recentServerPerf()
      .filter((entry) => entry.op === "hermes_timeline_index")
      .slice(-1)[0];
    expect(appendIndex?.index_mode).toBe("append");
    expect(appendIndex?.cache_hit).toBe(false);
    for (const itemId of seedIds) {
      expect(appended.items.some((item) => item.item_id === itemId)).toBe(true);
    }

    db.prepare("UPDATE messages SET content = ? WHERE id = ?").run(
      "Hermes append seed rewritten longer",
      1,
    );
    clearServerPerf();
    const edited = await fx.service.handle("list", { scope_key: scope, limit: 20 });
    expect(edited.ok).toBe(true);
    expect(
      edited.items.some((item) => item.summary_line?.includes("rewritten longer")),
    ).toBe(true);
    const editedIndex = recentServerPerf()
      .filter((entry) => entry.op === "hermes_timeline_index")
      .slice(-1)[0];
    expect(editedIndex?.index_mode).toBe("full");
  } finally {
    db.close();
    fx.cleanup();
  }
});

test("OMP index appends only new bytes and matches a full rebuild", async () => {
  const fx = setupFixture("paseo-omp-append-");
  try {
    const scope = "omp:default:append-session:default";
    const sessDir = join(fx.home, ".omp", "agent", "sessions", "proj");
    mkdirSync(sessDir, { recursive: true });
    const file = join(sessDir, "2026_append-session.jsonl");
    let ts = 1000;
    writeFileSync(
      file,
      [
        JSON.stringify({
          type: "message",
          id: "u0",
          message: { role: "user", timestamp: ++ts, content: "append seed prompt" },
        }),
        JSON.stringify({
          type: "message",
          id: "a0",
          message: {
            role: "assistant",
            timestamp: ++ts,
            provider: "test",
            model: "test-model",
            usage: { totalTokens: 200, input: 150, output: 50 },
            contextSnapshot: { promptTokens: 150, nonMessageTokens: 10 },
            content: [{ type: "text", text: "append seed answer" }],
          },
        }),
      ].join("\n") + "\n",
    );
    fx.store.register(scope, {
      adapter_id: "omp",
      adapter_protocol: 1,
      capabilities: { hide: true, summarize: true, unhide: true },
      enabled: true,
      instance_id: "test",
    });

    clearServerPerf();
    const first = await fx.service.handle("list", { scope_key: scope, limit: 50 });
    expect(first.ok).toBe(true);
    const firstIndex = recentServerPerf()
      .filter((entry) => entry.op === "omp_timeline_index")
      .slice(-1)[0];
    expect(firstIndex?.index_mode).toBe("full");

    appendFileSync(
      file,
      [
        JSON.stringify({
          type: "message",
          id: "u1",
          message: { role: "user", content: "append tail without timestamp" },
        }),
        JSON.stringify({
          type: "message",
          id: "a1",
          message: {
            role: "assistant",
            timestamp: ++ts,
            provider: "test",
            model: "test-model",
            usage: { totalTokens: 400, input: 300, output: 100 },
            contextSnapshot: { promptTokens: 300, nonMessageTokens: 10 },
            content: [
              {
                type: "toolCall",
                id: "call_tail",
                name: "read",
                arguments: { path: "/tmp/append-tail" },
              },
            ],
          },
        }),
        JSON.stringify({
          type: "message",
          id: "t1",
          message: {
            role: "toolResult",
            toolCallId: "call_tail",
            toolName: "read",
            isError: false,
            content: [{ type: "text", text: "append tail output" }],
          },
        }),
      ].join("\n") + "\n",
    );

    const incremental = await fx.service.handle("list", { scope_key: scope, limit: 50 });
    expect(incremental.ok).toBe(true);
    expect(
      incremental.items.some((item) => item.summary_line?.includes("append tail output")),
    ).toBe(true);
    expect(incremental.context?.used_tokens).toBe(400);
    const appendIndex = recentServerPerf()
      .filter((entry) => entry.op === "omp_timeline_index")
      .slice(-1)[0];
    expect(appendIndex?.index_mode).toBe("append");
    expect(appendIndex?.cache_hit).toBe(false);

    const later = new Date(Date.now() + 5_000);
    utimesSync(file, later, later);
    const rebuilt = await fx.service.handle("list", { scope_key: scope, limit: 50 });
    expect(rebuilt.ok).toBe(true);
    expect(rebuilt.context?.used_tokens).toBe(400);
    const fullIndex = recentServerPerf()
      .filter((entry) => entry.op === "omp_timeline_index")
      .slice(-1)[0];
    expect(fullIndex?.index_mode).toBe("full");

    const shape = (reply: typeof incremental) =>
      reply.items.map((item) => ({
        item_id: item.item_id,
        tool_call_id: item.tool_call_id,
        kind: item.kind,
        summary_line: item.summary_line,
        manageable: item.manageable,
        source: item.source,
      }));
    expect(shape(incremental)).toEqual(shape(rebuilt));
  } finally {
    fx.cleanup();
  }
});

test("OMP append index handles an unterminated trailing line exactly once", async () => {
  const fx = setupFixture("paseo-omp-append-partial-");
  try {
    const scope = "omp:default:append-partial:default";
    const sessDir = join(fx.home, ".omp", "agent", "sessions", "proj");
    mkdirSync(sessDir, { recursive: true });
    const file = join(sessDir, "2026_append-partial.jsonl");
    const userLine = (id: string, ts: number, text: string) =>
      JSON.stringify({
        type: "message",
        id,
        message: { role: "user", timestamp: ts, content: text },
      });
    writeFileSync(file, `${userLine("u0", 1001, "first")}\n${userLine("u1", 1002, "second")}`);
    fx.store.register(scope, {
      adapter_id: "omp",
      adapter_protocol: 1,
      capabilities: { hide: true, summarize: true, unhide: true },
      enabled: true,
      instance_id: "test",
    });

    const first = await fx.service.handle("list", { scope_key: scope, limit: 50 });
    expect(first.ok).toBe(true);
    expect(first.items.filter((item) => item.kind === "user").length).toBe(2);

    appendFileSync(file, `\n${userLine("u2", 1003, "third")}\n`);
    const second = await fx.service.handle("list", { scope_key: scope, limit: 50 });
    expect(second.ok).toBe(true);
    expect(second.items.filter((item) => item.kind === "user").length).toBe(3);
    const appendedIndex = recentServerPerf()
      .filter((entry) => entry.op === "omp_timeline_index")
      .slice(-1)[0];
    expect(appendedIndex?.index_mode).toBe("append");

    appendFileSync(
      file,
      `{"type":"message","id":"u3","message":{"role":"user","content":"partial`,
    );
    const partial = await fx.service.handle("list", { scope_key: scope, limit: 50 });
    expect(partial.ok).toBe(true);
    expect(partial.items.filter((item) => item.kind === "user").length).toBe(3);

    appendFileSync(file, ` tail"}}\n`);
    const completed = await fx.service.handle("list", { scope_key: scope, limit: 50 });
    expect(completed.ok).toBe(true);
    expect(completed.items.filter((item) => item.kind === "user").length).toBe(4);
    expect(
      completed.items.filter((item) => item.summary_line === "partial tail").length,
    ).toBe(1);
    const completedIndex = recentServerPerf()
      .filter((entry) => entry.op === "omp_timeline_index")
      .slice(-1)[0];
    expect(completedIndex?.index_mode).toBe("append");
  } finally {
    fx.cleanup();
  }
});

test("OMP index falls back to a full rebuild when appended lines invalidate old records", async () => {
  const fx = setupFixture("paseo-omp-append-fallback-");
  try {
    const scope = "omp:default:append-fallback:default";
    const sessDir = join(fx.home, ".omp", "agent", "sessions", "proj");
    mkdirSync(sessDir, { recursive: true });
    const file = join(sessDir, "2026_append-fallback.jsonl");
    writeFileSync(
      file,
      [
        JSON.stringify({
          type: "message",
          id: "u0",
          message: { role: "user", timestamp: 1001, content: "fallback seed" },
        }),
        JSON.stringify({
          type: "message",
          id: "a0",
          message: {
            role: "assistant",
            timestamp: 1002,
            content: [
              {
                type: "toolCall",
                id: "call_old",
                name: "read",
                arguments: { path: "/tmp/fallback" },
              },
            ],
          },
        }),
        JSON.stringify({
          type: "message",
          id: "t0",
          message: {
            role: "toolResult",
            toolCallId: "call_old",
            toolName: "read",
            isError: false,
            content: [{ type: "text", text: "fallback output" }],
          },
        }),
      ].join("\n") + "\n",
    );
    fx.store.register(scope, {
      adapter_id: "omp",
      adapter_protocol: 1,
      capabilities: { hide: true, summarize: true, unhide: true },
      enabled: true,
      instance_id: "test",
    });

    const first = await fx.service.handle("list", { scope_key: scope, limit: 50 });
    expect(first.ok).toBe(true);
    const firstItem = first.items.find((item) => item.tool_call_id === "call_old");
    expect(firstItem?.manageable).toBe(true);

    appendFileSync(
      file,
      JSON.stringify({
        type: "message",
        id: "t1",
        message: {
          role: "toolResult",
          toolCallId: "call_old",
          toolName: "read",
          isError: false,
          content: [{ type: "text", text: "duplicate result" }],
        },
      }) + "\n",
    );

    clearServerPerf();
    const second = await fx.service.handle("list", { scope_key: scope, limit: 50 });
    expect(second.ok).toBe(true);
    const fallbackIndex = recentServerPerf()
      .filter((entry) => entry.op === "omp_timeline_index")
      .slice(-1)[0];
    expect(fallbackIndex?.index_mode).toBe("full");
    const secondItem = second.items.find((item) => item.tool_call_id === "call_old");
    expect(secondItem?.manageable).toBe(false);

    appendFileSync(
      file,
      JSON.stringify({ type: "compaction", firstKeptEntryId: "u0" }) + "\n",
    );
    clearServerPerf();
    const third = await fx.service.handle("list", { scope_key: scope, limit: 50 });
    expect(third.ok).toBe(true);
    const compactionIndex = recentServerPerf()
      .filter((entry) => entry.op === "omp_timeline_index")
      .slice(-1)[0];
    expect(compactionIndex?.index_mode).toBe("full");
  } finally {
    fx.cleanup();
  }
});
