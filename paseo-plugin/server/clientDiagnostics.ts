import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  ClientJumpDiagnosticSchema,
  type ClientJumpDiagnostic,
} from "../shared/sessionNav";

// Server-side jump diagnostics live in the plugin server process (not in either
// SQLite worker lane), because report and read RPCs must share one bounded store.
// The small ring is backed by a bounded JSONL file so evidence also survives a
// daemon restart. Every write is schema-validated and contains structural
// counts/positions/timings only — never message text, needles, ids, or scopes.
export const MAX_CLIENT_DIAGNOSTIC_RING_ENTRIES = 64;
export const MAX_CLIENT_DIAGNOSTIC_FILE_ENTRIES = 128;
export const MAX_CLIENT_DIAGNOSTIC_FILE_BYTES = 64 * 1024;

const ring: ClientJumpDiagnostic[] = [];
let fileLoaded = false;

function cloneDiagnostic(entry: ClientJumpDiagnostic): ClientJumpDiagnostic {
  if (entry.op === "chatJump.seek") return { ...entry, seek: { ...entry.seek } };
  return { ...entry, rail: { ...entry.rail } };
}

export function clientSeekDiagnosticsFilePath(): string {
  const override = process.env.SESSION_NAVIGATION_SEEK_DIAGNOSTICS_FILE?.trim();
  if (override) return override;
  const statePath = process.env.SESSION_NAVIGATION_STATE_PATH?.trim();
  const stateDir = statePath
    ? dirname(statePath)
    : join(
        process.env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share"),
        "session-navigation",
      );
  return join(stateDir, "seek-diagnostics.jsonl");
}

function parseDiagnosticLines(raw: string): ClientJumpDiagnostic[] {
  const entries: ClientJumpDiagnostic[] = [];
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = ClientJumpDiagnosticSchema.safeParse(JSON.parse(trimmed));
      if (parsed.success) entries.push(parsed.data);
    } catch {
      // Corrupt or partial lines are ignored; diagnostics must never fail reads.
    }
  }
  return entries;
}

function readDiagnosticsFile(path: string): ClientJumpDiagnostic[] {
  try {
    return parseDiagnosticLines(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
}

function serializedBytes(entries: ClientJumpDiagnostic[]): number {
  return entries.reduce(
    (total, entry) => total + Buffer.byteLength(`${JSON.stringify(entry)}\n`, "utf8"),
    0,
  );
}

function boundedFileEntries(entries: ClientJumpDiagnostic[]): ClientJumpDiagnostic[] {
  const bounded = entries.slice(-MAX_CLIENT_DIAGNOSTIC_FILE_ENTRIES).map(cloneDiagnostic);
  while (bounded.length > 1 && serializedBytes(bounded) > MAX_CLIENT_DIAGNOSTIC_FILE_BYTES) {
    bounded.shift();
  }
  return bounded;
}

function writeDiagnosticsFile(path: string, entries: ClientJumpDiagnostic[]): void {
  const bounded = boundedFileEntries(entries);
  mkdirSync(dirname(path), { recursive: true });
  const payload = bounded.map((entry) => JSON.stringify(entry)).join("\n") + (bounded.length ? "\n" : "");
  writeFileSync(path, payload, { encoding: "utf8", mode: 0o600 });
}

function ensureFileLoaded(): void {
  if (fileLoaded) return;
  fileLoaded = true;
  const entries = readDiagnosticsFile(clientSeekDiagnosticsFilePath());
  ring.push(...entries.slice(-MAX_CLIENT_DIAGNOSTIC_RING_ENTRIES));
}

export function recordClientSeekDiagnostic(input: unknown): ClientJumpDiagnostic | null {
  const parsed = ClientJumpDiagnosticSchema.safeParse(input);
  if (!parsed.success) return null;
  ensureFileLoaded();
  const entry = cloneDiagnostic(parsed.data);
  ring.push(entry);
  if (ring.length > MAX_CLIENT_DIAGNOSTIC_RING_ENTRIES) {
    ring.splice(0, ring.length - MAX_CLIENT_DIAGNOSTIC_RING_ENTRIES);
  }
  try {
    const path = clientSeekDiagnosticsFilePath();
    writeDiagnosticsFile(path, [...readDiagnosticsFile(path), entry]);
  } catch {
    // A local diagnostics write must never affect navigation or the RPC result.
  }
  return cloneDiagnostic(entry);
}

export function recentClientSeekDiagnostics(
  limit = MAX_CLIENT_DIAGNOSTIC_RING_ENTRIES,
): ClientJumpDiagnostic[] {
  ensureFileLoaded();
  const n = Math.max(0, Math.min(MAX_CLIENT_DIAGNOSTIC_RING_ENTRIES, Math.trunc(limit)));
  if (n === 0) return [];
  return ring.slice(-n).map(cloneDiagnostic);
}

// Test-only reset hook: clears process memory and forces the next read to
// reload the durable JSONL backing file. It deliberately does not delete data.
export function resetClientSeekDiagnosticsForTest(): void {
  ring.length = 0;
  fileLoaded = false;
}
