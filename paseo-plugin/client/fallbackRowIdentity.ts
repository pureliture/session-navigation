import type { Row } from "../shared/sessionNav";

const identityByEntry = new WeakMap<object, number>();
let nextIdentity = 1;

type RowWithFallbackIdentity = Row & { fallback_row_key?: number };

function identityForEntry(entry: unknown): number | undefined {
  if (!entry || typeof entry !== "object") return undefined;
  const objectEntry = entry as object;
  const existing = identityByEntry.get(objectEntry);
  if (existing !== undefined) return existing;
  const created = nextIdentity++;
  identityByEntry.set(objectEntry, created);
  return created;
}

export function attachFallbackRowIdentity<T extends Row>(row: T, entry: unknown): T {
  if (row.item_id || row.tool_call_id || typeof row.timeline_index === "number") return row;
  const identity = identityForEntry(entry);
  if (identity !== undefined) {
    (row as RowWithFallbackIdentity).fallback_row_key = identity;
  }
  return row;
}

export function fallbackRowIdentity(row: Row): number | undefined {
  return (row as RowWithFallbackIdentity).fallback_row_key;
}
