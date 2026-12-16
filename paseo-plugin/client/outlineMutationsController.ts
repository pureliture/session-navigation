import type { Row } from "../shared/sessionNav";
import { actionAllowed, capabilityNotice, type Capabilities } from "./capabilities";
import { groupMutationItems, type OutlineRow } from "./outlineGrouping";

export const SUMMARY_QUEUED_NOTICE = "Summary queued — runs on next prompt";

export type PendingEstimate = { used: number; tokens: number };

export type MutationErrorResult = { ok: boolean; error?: string };

export type BatchItemResult = {
  item_id: string;
  ok: boolean;
  error?: string;
};

export type BatchMutationResult = {
  ok: boolean;
  applied?: number;
  failed?: number;
  items?: BatchItemResult[];
  error?: string;
};

export type MutationErrorAction = {
  handled: boolean;
  notice?: string;
  openDbError?: boolean;
  invalidate?: boolean;
};

export function classifyMutationError(result: MutationErrorResult): MutationErrorAction {
  if (!result.ok && result.error === "version_conflict") {
    return {
      handled: true,
      notice: "Stale row — list refreshed.",
      invalidate: true,
    };
  }
  if (!result.ok && (result.error === "db_error" || result.error === "db_full")) {
    return {
      handled: true,
      openDbError: true,
    };
  }
  if (!result.ok && result.error === "summarizer_unavailable") {
    return {
      handled: true,
      notice: "No session model — summarizer unavailable.",
    };
  }
  if (!result.ok && result.error === "engine_error") {
    return {
      handled: true,
      notice: "Request timed out or worker restarted (engine_error) — list refreshed to sync changes.",
      invalidate: true,
    };
  }
  if (!result.ok && result.error === "session_unconfirmed") {
    return {
      handled: true,
      notice: "Session changed — action paused until confirmed.",
    };
  }
  if (!result.ok) {
    return {
      handled: true,
      notice: result.error ?? "failed",
    };
  }
  return { handled: false };
}

export function computePendingEstimate(
  prev: PendingEstimate | null,
  used: number | undefined,
  changed: readonly Row[],
  sign: 1 | -1,
): PendingEstimate | null {
  const tokens =
    changed.reduce((sum, r) => sum + (typeof r.tokens === "number" ? r.tokens : 0), 0) * sign;
  if (!used || !tokens) return prev;
  return { used, tokens: (prev?.used === used ? prev.tokens : 0) + tokens };
}

export function applySingleOptimisticAction(
  prev: Record<string, "hide" | "summarize">,
  rowKey: string,
  mode: "hide" | "summarize",
): Record<string, "hide" | "summarize"> {
  return { ...prev, [rowKey]: mode };
}

export function rollbackSingleOptimisticAction(
  prev: Record<string, "hide" | "summarize">,
  rowKey: string,
  prevActionMode: "hide" | "summarize" | undefined,
): Record<string, "hide" | "summarize"> {
  const next = { ...prev };
  if (prevActionMode === undefined) delete next[rowKey];
  else next[rowKey] = prevActionMode;
  return next;
}

export function formatSingleMutationErrorNotice(
  err: unknown,
  fallbackVerb: "Hide" | "Unhide",
): string {
  return err instanceof Error && err.message
    ? `${err.message} — list refreshed.`
    : `${fallbackVerb} failed — list refreshed.`;
}

export function applyBatchOptimisticActions(
  prev: Record<string, "hide" | "summarize">,
  items: readonly { item_id: string }[],
  action: "hide" | "summarize" | "unhide",
): Record<string, "hide" | "summarize"> {
  const next = { ...prev };
  for (const item of items) {
    if (action === "unhide") delete next[item.item_id];
    else next[item.item_id] = action;
  }
  return next;
}

export function rollbackBatchOptimisticActions(
  prev: Record<string, "hide" | "summarize">,
  ids: Iterable<string>,
  prevActions: Readonly<Record<string, "hide" | "summarize" | undefined>>,
): Record<string, "hide" | "summarize"> {
  const next = { ...prev };
  for (const id of ids) {
    const prevVal = prevActions[id];
    if (prevVal === undefined) delete next[id];
    else next[id] = prevVal;
  }
  return next;
}

export function checkSingleHideGuard(input: {
  row: Row;
  mode: "hide" | "summarize";
  isMutationAllowedNow: () => boolean;
  capabilities: Capabilities | undefined;
}): { ok: true } | { ok: false; error: "session_unconfirmed" | "capability_unavailable" } {
  if (!input.isMutationAllowedNow()) {
    return { ok: false, error: "session_unconfirmed" };
  }
  if (!actionAllowed(input.row, input.capabilities, input.mode)) {
    return { ok: false, error: "capability_unavailable" };
  }
  return { ok: true };
}

export type ExecuteGroupBatchDeps = {
  group: OutlineRow & { type: "group" };
  action: "hide" | "summarize" | "unhide";
  pendingGroupId: string | null;
  isMutationAllowedNow: () => boolean;
  resolvedScopeKey: string | null;
  scopeKey: string;
  capabilities: Capabilities | undefined;
  lastActionByItem: Readonly<Record<string, "hide" | "summarize">>;
  rows: readonly Row[];
  setPendingGroupId: (id: string | null) => void;
  setLastActionByItem: (
    updater: (prev: Record<string, "hide" | "summarize">) => Record<string, "hide" | "summarize">,
  ) => void;
  setNotice: (next: string | null) => void;
  hideBatch: (vars: {
    scope_key: string;
    mode: "hide" | "summarize";
    items: { item_id: string; expected_version?: number }[];
  }) => Promise<BatchMutationResult>;
  unhideBatch: (vars: {
    scope_key: string;
    items: { item_id: string; expected_version?: number }[];
  }) => Promise<BatchMutationResult>;
  notePending: (changed: Row[], sign: 1 | -1) => void;
  onMutationError: (result: MutationErrorResult) => boolean;
  invalidate: () => void;
};

export function reconcileGroupBatchResult(input: {
  result: BatchMutationResult;
  items: readonly { item_id: string }[];
  action: "hide" | "summarize" | "unhide";
  prevActions: Readonly<Record<string, "hide" | "summarize" | undefined>>;
  rows: readonly Row[];
}): {
  failedIds: Set<string>;
  failures: BatchItemResult[];
  pendingRows: Row[];
  notice: string | null | undefined;
} {
  const { result, items, action, prevActions, rows } = input;
  const resultItems = Array.isArray(result.items) ? result.items : [];
  const failures = resultItems.filter((item) => !item.ok);
  const failedIds = new Set<string>();
  if (failures.length > 0 || !result.ok) {
    for (const failed of failures) {
      if (failed.item_id && failed.item_id in prevActions) {
        failedIds.add(failed.item_id);
      }
    }
    if (!result.ok && failedIds.size === 0) {
      for (const item of items) failedIds.add(item.item_id);
    }
  }
  const applied = new Set(resultItems.filter((item) => item.ok).map((item) => item.item_id));
  const pendingRows = rows.filter(
    (r) =>
      r.item_id &&
      applied.has(r.item_id) &&
      (action === "unhide") === (r.status === "hidden"),
  );
  let notice: string | null | undefined;
  if (failures.length) {
    const reasons = [...new Set(failures.map((item) => item.error ?? "failed"))].join(", ");
    notice = `${result.applied ?? applied.size} applied, ${result.failed ?? failures.length} failed — ${reasons}. List refreshed.`;
  } else if (!result.ok) {
    if (result.error !== "db_error" && result.error !== "db_full") {
      notice =
        result.error === "engine_error"
          ? "Batch timed out or worker restarted (engine_error) — list refreshed to sync partial changes."
          : `Batch ${result.error ?? "failed"} — list refreshed to sync partial changes.`;
    }
  } else {
    notice = action === "summarize" ? SUMMARY_QUEUED_NOTICE : null;
  }
  return { failedIds, failures, pendingRows, notice };
}

export async function executeGroupBatchMutation(deps: ExecuteGroupBatchDeps): Promise<void> {
  const {
    group,
    action,
    pendingGroupId,
    isMutationAllowedNow,
    resolvedScopeKey,
    scopeKey,
    capabilities,
    lastActionByItem,
    rows,
    setPendingGroupId,
    setLastActionByItem,
    setNotice,
    hideBatch,
    unhideBatch,
    notePending,
    onMutationError,
    invalidate,
  } = deps;

  if (pendingGroupId || !isMutationAllowedNow() || !resolvedScopeKey) return;
  if (action !== "unhide" && !capabilities?.[action]) {
    setNotice(capabilityNotice(undefined, capabilities));
    return;
  }
  const items = groupMutationItems(group, action);
  if (items.length === 0) return;

  const prevActions: Record<string, "hide" | "summarize" | undefined> = {};
  for (const item of items) {
    prevActions[item.item_id] = lastActionByItem[item.item_id];
  }
  const rollbackItems = (ids: Iterable<string>) => {
    setLastActionByItem((prev) => rollbackBatchOptimisticActions(prev, ids, prevActions));
  };

  setPendingGroupId(group.groupId);
  setLastActionByItem((prev) => applyBatchOptimisticActions(prev, items, action));

  try {
    const result =
      action === "unhide"
        ? await unhideBatch({ scope_key: scopeKey, items })
        : await hideBatch({ scope_key: scopeKey, mode: action, items });
    const reconciled = reconcileGroupBatchResult({
      result,
      items,
      action,
      prevActions,
      rows,
    });
    if (reconciled.failedIds.size > 0) rollbackItems(reconciled.failedIds);
    notePending(reconciled.pendingRows, action === "unhide" ? 1 : -1);
    if (result.error) onMutationError(result);
    for (const item of reconciled.failures) onMutationError(item);
    if (reconciled.notice !== undefined) setNotice(reconciled.notice);
  } catch (err) {
    rollbackItems(items.map((item) => item.item_id));
    onMutationError({ ok: false, error: "db_error" });
    setNotice(
      err instanceof Error && err.message
        ? `Batch failed (${err.message}) — list refreshed to sync partial changes.`
        : "Batch failed — list refreshed to sync partial changes.",
    );
  } finally {
    setPendingGroupId(null);
    invalidate();
  }
}
