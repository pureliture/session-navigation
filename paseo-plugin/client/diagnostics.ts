import {
  ClientRailJumpDiagnosticSchema,
  ClientSeekDiagnosticSchema,
  type ClientRailJumpDiagnostic,
  type ClientSeekDiagnostic,
} from "../shared/sessionNav";

// Structural facts captured when a chat jump seek fails. Counts, orders and
// booleans only: never message text, needle content, or identity values.
export interface ClientSeekDiag {
  target_kind?: string;
  target_order?: number;
  row_candidates?: number;
  with_history_row_id?: number;
  with_message_id?: number;
  needle_outside_rows?: boolean;
  user_message_inside?: number;
  user_message_outside?: number;
  assistant_message_inside?: number;
  assistant_message_outside?: number;
  mounted_min_order?: number;
  mounted_max_order?: number;
  best_gap?: number;
  scroll_position?: number;
  scroll_extent?: number;
  older_edge_reached?: boolean;
  virtual_index_zero_mounted?: boolean;
  pagination_slot_mounted?: boolean;
  older_requests?: number;
  pagination_pending?: boolean;
  pagination_observed?: boolean;
  spinner_mounted?: boolean;
  paging_inflight?: boolean;
  cutoff?: string;
}

export interface ClientRailDiag {
  target_seq?: number;
  tick_count?: number;
  tick_found?: boolean;
  tick_seq?: number;
  target_exact_tick?: boolean;
  tick_active_initially?: boolean;
  active_tick_observed?: boolean;
  active_tick_observed_at_ms?: number;
  click_at_ms?: number;
  mount_detected?: boolean;
  mount_detected_at_ms?: number;
  mount_timed_out?: boolean;
  mount_timeout_at_ms?: number;
  mount_timeout_ms?: number;
  idle_timeout_ms?: number;
  idle_fallback?: boolean;
  idle_fallback_at_ms?: number;
  progress_events?: number;
  arrival_mode?: string;
  arrival_detected?: boolean;
  arrival_detected_at_ms?: number;
  arrival_timed_out?: boolean;
  arrival_timeout_at_ms?: number;
  arrival_timeout_ms?: number;
  settle_ms?: number;
  navigate_ms?: number;
  rail_phase_ms?: number;
  fallback_ms?: number;
  result?: string;
  final_result?: string;
  total_ms?: number;
}

export interface ClientPerfDiagInput {
  op: string;
  duration_ms: number;
  ok: boolean;
  ts?: number;
  error_code?: string;
  row_count?: number;
  rendered_count?: number;
  window_start?: number;
  window_end?: number;
  page_count?: number;
  candidate_count?: number;
  cache_hit?: boolean;
  virtualized?: boolean;
  slow_threshold_ms?: number;
  seek?: ClientSeekDiag;
  rail?: ClientRailDiag;
}

export interface ClientPerfDiagEntry {
  plugin: "paseo-client";
  op: string;
  ts: number;
  duration_ms: number;
  ok: boolean;
  error_code?: string;
  row_count?: number;
  rendered_count?: number;
  window_start?: number;
  window_end?: number;
  page_count?: number;
  candidate_count?: number;
  cache_hit?: boolean;
  virtualized?: boolean;
  seek?: ClientSeekDiag;
  rail?: ClientRailDiag;
}

export const MAX_CLIENT_PERF_DIAG_ENTRIES = 128;
const DEFAULT_SLOW_MS = 50;
const SAFE_OP_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const SAFE_CODE_RE = /^[A-Za-z0-9_.-]{1,40}$/;

const ring: ClientPerfDiagEntry[] = [];

export type ClientPerfDiagMode = "off" | "slow" | "verbose";

export function clientPerfDiagMode(): ClientPerfDiagMode {
  const globalMode = (
    globalThis as { __sessionNavPerfDiagMode?: unknown }
  ).__sessionNavPerfDiagMode;
  const envMode =
    typeof process !== "undefined"
      ? process.env?.SESSION_NAVIGATION_PERF_DIAG
      : undefined;
  const raw = String(globalMode ?? envMode ?? "")
    .trim()
    .toLowerCase();
  if (!raw || raw === "0" || raw === "false" || raw === "off") return "off";
  if (raw === "slow") return "slow";
  if (raw === "1" || raw === "true" || raw === "verbose" || raw === "debug") {
    return "verbose";
  }
  return "off";
}

export function sanitizeClientErrorCode(error: unknown): string {
  if (typeof error === "string") {
    const trimmed = error.trim();
    if (SAFE_CODE_RE.test(trimmed)) return trimmed.toLowerCase();
    return "error";
  }
  if (error && typeof error === "object") {
    const record = error as { name?: unknown; code?: unknown };
    if (typeof record.code === "string" && SAFE_CODE_RE.test(record.code.trim())) {
      return record.code.trim().toLowerCase();
    }
    if (typeof record.name === "string" && SAFE_CODE_RE.test(record.name.trim())) {
      return record.name.trim().toLowerCase();
    }
  }
  return "error";
}

function finiteNonNeg(value: unknown, roundToTwo = false): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return roundToTwo ? Math.round(value * 100) / 100 : Math.trunc(value);
}

function publishGlobalHandle(): void {
  try {
    (globalThis as Record<string, unknown>).__sessionNavPerfDiag = {
      snapshot: () => recentClientPerf(),
      clear: () => clearClientPerf(),
      size: () => ring.length,
    };
  } catch {
    // Ignore read-only globalThis environments.
  }
}

const ENTRY_NUMERIC_KEYS = [
  "row_count",
  "rendered_count",
  "window_start",
  "window_end",
  "page_count",
  "candidate_count",
] as const;
const ENTRY_BOOLEAN_KEYS = ["cache_hit", "virtualized"] as const;

const SEEK_NUMERIC_KEYS = [
  "target_order",
  "row_candidates",
  "with_history_row_id",
  "with_message_id",
  "user_message_inside",
  "user_message_outside",
  "assistant_message_inside",
  "assistant_message_outside",
  "mounted_min_order",
  "mounted_max_order",
  "best_gap",
  "scroll_position",
  "scroll_extent",
  "older_requests",
] as const;
const SEEK_BOOLEAN_KEYS = [
  "needle_outside_rows",
  "older_edge_reached",
  "virtual_index_zero_mounted",
  "pagination_slot_mounted",
  "pagination_pending",
  "pagination_observed",
  "spinner_mounted",
  "paging_inflight",
] as const;
const SEEK_CODE_KEYS = ["target_kind", "cutoff"] as const;

const RAIL_NUMERIC_KEYS = [
  "target_seq",
  "tick_count",
  "tick_seq",
  "mount_timeout_ms",
  "idle_timeout_ms",
  "progress_events",
  "arrival_timeout_ms",
] as const;
const RAIL_ROUNDED_NUMERIC_KEYS = [
  "click_at_ms",
  "mount_detected_at_ms",
  "mount_timeout_at_ms",
  "idle_fallback_at_ms",
  "active_tick_observed_at_ms",
  "arrival_detected_at_ms",
  "arrival_timeout_at_ms",
  "settle_ms",
  "navigate_ms",
  "rail_phase_ms",
  "fallback_ms",
  "total_ms",
] as const;
const RAIL_BOOLEAN_KEYS = [
  "tick_found",
  "mount_detected",
  "mount_timed_out",
  "idle_fallback",
  "target_exact_tick",
  "tick_active_initially",
  "active_tick_observed",
  "arrival_detected",
  "arrival_timed_out",
] as const;
const RAIL_CODE_KEYS = ["arrival_mode", "result", "final_result"] as const;

function copyNumericFields<Source extends object, Key extends keyof Source>(
  source: Source,
  target: Partial<Record<Key, number>>,
  keys: readonly Key[],
  roundToTwo = false,
): void {
  for (const key of keys) {
    const value = finiteNonNeg(source[key], roundToTwo);
    if (value !== undefined) target[key] = value;
  }
}

function copyBooleanFields<Source extends object, Key extends keyof Source>(
  source: Source,
  target: Partial<Record<Key, boolean>>,
  keys: readonly Key[],
): void {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "boolean") target[key] = value;
  }
}

function copySafeCodeFields<Source extends object, Key extends keyof Source>(
  source: Source,
  target: Partial<Record<Key, string>>,
  keys: readonly Key[],
): void {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && SAFE_CODE_RE.test(value.trim())) {
      target[key] = value.trim().toLowerCase();
    }
  }
}

function buildSeekDiag(seek: ClientSeekDiag): ClientSeekDiag {
  const entry: ClientSeekDiag = {};
  copyNumericFields(seek, entry, SEEK_NUMERIC_KEYS);
  copyBooleanFields(seek, entry, SEEK_BOOLEAN_KEYS);
  copySafeCodeFields(seek, entry, SEEK_CODE_KEYS);
  return entry;
}

function buildRailDiag(rail: ClientRailDiag): ClientRailDiag {
  const entry: ClientRailDiag = {};
  copyNumericFields(rail, entry, RAIL_NUMERIC_KEYS);
  copyNumericFields(rail, entry, RAIL_ROUNDED_NUMERIC_KEYS, true);
  copyBooleanFields(rail, entry, RAIL_BOOLEAN_KEYS);
  copySafeCodeFields(rail, entry, RAIL_CODE_KEYS);
  return entry;
}

function buildPerfEntry(input: ClientPerfDiagInput): ClientPerfDiagEntry {
  const entry: ClientPerfDiagEntry = {
    plugin: "paseo-client",
    op: typeof input.op === "string" && SAFE_OP_RE.test(input.op) ? input.op : "unknown_op",
    ts: finiteNonNeg(input.ts) ?? Date.now(),
    duration_ms: finiteNonNeg(input.duration_ms, true) ?? 0,
    ok: Boolean(input.ok),
  };
  if (!entry.ok && input.error_code !== undefined) {
    entry.error_code = sanitizeClientErrorCode(input.error_code);
  }
  copyNumericFields(input, entry, ENTRY_NUMERIC_KEYS);
  copyBooleanFields(input, entry, ENTRY_BOOLEAN_KEYS);
  if (input.seek && typeof input.seek === "object") entry.seek = buildSeekDiag(input.seek);
  if (input.rail && typeof input.rail === "object") entry.rail = buildRailDiag(input.rail);
  return entry;
}

function appendPerfEntry(entry: ClientPerfDiagEntry): void {
  ring.push(entry);
  if (ring.length > MAX_CLIENT_PERF_DIAG_ENTRIES) {
    ring.splice(0, ring.length - MAX_CLIENT_PERF_DIAG_ENTRIES);
  }
  publishGlobalHandle();
}

function logPerfEntry(
  entry: ClientPerfDiagEntry,
  input: ClientPerfDiagInput,
  mode: ClientPerfDiagMode,
): void {
  const slowThreshold = finiteNonNeg(input.slow_threshold_ms) ?? DEFAULT_SLOW_MS;
  const isSlow = !entry.ok || entry.duration_ms >= slowThreshold;
  if (mode !== "verbose" && !(mode === "slow" && isSlow)) return;
  if (typeof process !== "undefined" && typeof process.stderr?.write === "function") {
    try {
      process.stderr.write(`[session-nav:perf] ${JSON.stringify(entry)}\n`);
    } catch {
      // Ignore diagnostic write errors.
    }
    return;
  }
  if (
    typeof (globalThis as { window?: unknown }).window !== "undefined" &&
    typeof console.debug === "function"
  ) {
    console.debug("[session-nav:perf]", entry);
  }
}

export function recordClientPerf(input: ClientPerfDiagInput): ClientPerfDiagEntry {
  const mode = clientPerfDiagMode();
  const entry = buildPerfEntry(input);
  appendPerfEntry(entry);
  logPerfEntry(entry, input, mode);
  return entry;
}

// Convert the renderer-local perf entry into the exact strict RPC payload.
// Schema validation is intentional even though recordClientPerf sanitizes:
// the server contract must never be able to carry message text or ids.
export function clientSeekDiagnosticReport(
  entry: ClientPerfDiagEntry,
): ClientSeekDiagnostic | null {
  if (entry.plugin !== "paseo-client" || entry.op !== "chatJump.seek" || entry.ok !== false || !entry.seek) {
    return null;
  }
  const candidate = {
    plugin: "paseo-client",
    op: "chatJump.seek",
    ts: entry.ts,
    duration_ms: entry.duration_ms,
    ok: false,
    ...(entry.error_code !== undefined ? { error_code: entry.error_code } : {}),
    ...(entry.row_count !== undefined ? { row_count: entry.row_count } : {}),
    ...(entry.candidate_count !== undefined ? { candidate_count: entry.candidate_count } : {}),
    seek: { ...entry.seek },
  };
  const parsed = ClientSeekDiagnosticSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export function clientRailJumpDiagnosticReport(
  entry: ClientPerfDiagEntry,
): ClientRailJumpDiagnostic | null {
  if (entry.plugin !== "paseo-client" || entry.op !== "chatJump.outlineRail" || !entry.rail) {
    return null;
  }
  const candidate = {
    plugin: "paseo-client",
    op: "chatJump.outlineRail",
    ts: entry.ts,
    duration_ms: entry.duration_ms,
    ok: entry.ok,
    ...(entry.error_code !== undefined ? { error_code: entry.error_code } : {}),
    ...(entry.row_count !== undefined ? { row_count: entry.row_count } : {}),
    rail: { ...entry.rail },
  };
  const parsed = ClientRailJumpDiagnosticSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export function recentClientPerf(limit = MAX_CLIENT_PERF_DIAG_ENTRIES): ClientPerfDiagEntry[] {
  const n = Math.max(0, Math.min(MAX_CLIENT_PERF_DIAG_ENTRIES, Math.trunc(limit)));
  if (n === 0) return [];
  return ring.slice(-n).map((entry) => ({ ...entry }));
}

export function clearClientPerf(): void {
  ring.length = 0;
  publishGlobalHandle();
}
