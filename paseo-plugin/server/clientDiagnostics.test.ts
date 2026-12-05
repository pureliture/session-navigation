import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ClientRailJumpDiagnosticSchema,
  ClientSeekDiagnosticSchema,
  type ClientRailJumpDiagnostic,
  type ClientSeekDiagnostic,
} from "../shared/sessionNav";
import {
  MAX_CLIENT_DIAGNOSTIC_FILE_BYTES,
  MAX_CLIENT_DIAGNOSTIC_FILE_ENTRIES,
  MAX_CLIENT_DIAGNOSTIC_RING_ENTRIES,
  recordClientSeekDiagnostic,
  resetClientSeekDiagnosticsForTest,
} from "./clientDiagnostics.ts";
import {
  listClientDiagnostics,
  reportClientDiagnostic,
} from "./sessionNav.ts";

function diagnostic(ts: number): ClientSeekDiagnostic {
  return {
    plugin: "paseo-client",
    op: "chatJump.seek",
    ts,
    duration_ms: 2500,
    ok: false,
    error_code: "pagination_stall",
    row_count: 774,
    candidate_count: 40,
    seek: {
      target_kind: "user",
      target_order: 0,
      row_candidates: 40,
      with_history_row_id: 35,
      with_message_id: 5,
      needle_outside_rows: false,
      user_message_inside: 12,
      user_message_outside: 0,
      assistant_message_inside: 20,
      assistant_message_outside: 0,
      mounted_min_order: 730,
      mounted_max_order: 773,
      best_gap: 730,
      cutoff: "pagination_stall",
    },
  };
}

function railDiagnostic(ts: number): ClientRailJumpDiagnostic {
  return {
    plugin: "paseo-client",
    op: "chatJump.outlineRail",
    ts,
    duration_ms: 37.5,
    ok: true,
    row_count: 774,
    rail: {
      target_seq: 20,
      tick_count: 3,
      tick_found: true,
      tick_seq: 20,
      click_at_ms: 0,
      mount_detected: true,
      mount_detected_at_ms: 20,
      mount_timed_out: false,
      mount_timeout_ms: 4000,
      settle_ms: 12.5,
      navigate_ms: 5,
      rail_phase_ms: 37.5,
      result: "rail-success",
      final_result: "jump-success",
      total_ms: 37.5,
    },
  };
}

function withDiagnosticsFile<T>(fn: (file: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "session-nav-diagnostics-"));
  const file = join(dir, "seek-diagnostics.jsonl");
  const previous = process.env.SESSION_NAVIGATION_SEEK_DIAGNOSTICS_FILE;
  process.env.SESSION_NAVIGATION_SEEK_DIAGNOSTICS_FILE = file;
  resetClientSeekDiagnosticsForTest();
  try {
    return fn(file);
  } finally {
    if (previous === undefined) delete process.env.SESSION_NAVIGATION_SEEK_DIAGNOSTICS_FILE;
    else process.env.SESSION_NAVIGATION_SEEK_DIAGNOSTICS_FILE = previous;
    resetClientSeekDiagnosticsForTest();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("reported seek diagnostics are strict, retrievable, durable, and free of message text", () => {
  withDiagnosticsFile((file) => {
    const input = diagnostic(1700000000000);
    expect(reportClientDiagnostic(input)).toEqual({ ok: true });
    expect(listClientDiagnostics({}).entries).toHaveLength(1);
    expect(readFileSync(file, "utf8")).toContain("pagination_stall");

    // Simulated daemon restart: clear only process memory; the next read must
    // reload the bounded JSONL backing file.
    resetClientSeekDiagnosticsForTest();
    const reloaded = listClientDiagnostics({ limit: 10 });
    expect(reloaded.ok).toBe(true);
    expect(reloaded.entries).toHaveLength(1);
    expect(reloaded.entries[0]).toEqual(input);

    const withText = {
      ...input,
      message_text: "secret user prompt",
      seek: { ...input.seek, needle: "secret needle" },
    };
    expect(ClientSeekDiagnosticSchema.safeParse(withText).success).toBe(false);
    expect(reportClientDiagnostic(withText as unknown as ClientSeekDiagnostic)).toEqual({
      ok: false,
      error: "invalid_diagnostic",
    });
    expect(readFileSync(file, "utf8")).not.toContain("secret user prompt");
    expect(readFileSync(file, "utf8")).not.toContain("secret needle");
  });
});

test("successful rail diagnostics are strict, retrievable, durable, and structural", () => {
  withDiagnosticsFile((file) => {
    const input = railDiagnostic(1700000001000);
    expect(reportClientDiagnostic(input)).toEqual({ ok: true });
    expect(readFileSync(file, "utf8")).toContain("rail-success");

    resetClientSeekDiagnosticsForTest();
    const reloaded = listClientDiagnostics({ limit: 10 });
    expect(reloaded.ok).toBe(true);
    expect(reloaded.entries).toHaveLength(1);
    expect(reloaded.entries[0]).toEqual(input);

    const withText = {
      ...input,
      rail: { ...input.rail, tick_label: "secret user prompt" },
    };
    expect(ClientRailJumpDiagnosticSchema.safeParse(withText).success).toBe(false);
    expect(reportClientDiagnostic(withText as unknown as ClientRailJumpDiagnostic)).toEqual({
      ok: false,
      error: "invalid_diagnostic",
    });
    expect(readFileSync(file, "utf8")).not.toContain("secret user prompt");
  });
});

test("client seek diagnostic ring and durable JSONL file are bounded", () => {
  withDiagnosticsFile((file) => {
    for (let i = 0; i < MAX_CLIENT_DIAGNOSTIC_FILE_ENTRIES + 12; i++) {
      expect(recordClientSeekDiagnostic(diagnostic(1700000000000 + i))).not.toBeNull();
    }
    const ringEntries = listClientDiagnostics({ limit: MAX_CLIENT_DIAGNOSTIC_RING_ENTRIES }).entries;
    expect(ringEntries).toHaveLength(MAX_CLIENT_DIAGNOSTIC_RING_ENTRIES);
    expect(ringEntries[0].ts).toBe(1700000000000 + 140 - MAX_CLIENT_DIAGNOSTIC_RING_ENTRIES);

    const lines = readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
    expect(lines.length).toBeLessThanOrEqual(MAX_CLIENT_DIAGNOSTIC_FILE_ENTRIES);
    expect(Buffer.byteLength(readFileSync(file, "utf8"), "utf8")).toBeLessThanOrEqual(
      MAX_CLIENT_DIAGNOSTIC_FILE_BYTES,
    );
    const persisted = lines.map((line) => JSON.parse(line).ts);
    expect(persisted.at(-1)).toBe(1700000000000 + 139);
    expect(JSON.stringify(lines)).not.toContain("message_text");
  });
});
