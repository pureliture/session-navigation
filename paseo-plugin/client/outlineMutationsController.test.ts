import { describe, expect, test } from "bun:test";
import type { Row } from "../shared/sessionNav";
import type { Capabilities } from "./capabilities";
import type { OutlineRow } from "./outlineGrouping";
import {
  SUMMARY_QUEUED_NOTICE,
  applyBatchOptimisticActions,
  applySingleOptimisticAction,
  checkSingleHideGuard,
  classifyMutationError,
  computePendingEstimate,
  executeGroupBatchMutation,
  formatSingleMutationErrorNotice,
  reconcileGroupBatchResult,
  rollbackBatchOptimisticActions,
  rollbackSingleOptimisticAction,
} from "./outlineMutationsController";

function makeRow(overrides: Partial<Row> = {}): Row {
  return {
    item_id: "item-1",
    tool_call_id: "call-1",
    kind: "tool",
    tool_name: "read_file",
    status: "visible",
    version: 1,
    tokens: 100,
    tokens_display: "100",
    summary_line: "read_file a.ts",
    ...overrides,
  };
}

function makeGroup(children: Row[]): OutlineRow & { type: "group" } {
  return {
    type: "group",
    key: "group:g1",
    groupId: "g1",
    title: "read_file ×2",
    children,
    hiddenCount: children.filter((c) => c.status === "hidden").length,
    totalCount: children.length,
    manageableCount: children.filter((c) => Boolean(c.item_id)).length,
    manageableVisibleCount: children.filter((c) => Boolean(c.item_id) && c.status !== "hidden").length,
    manageableHiddenCount: children.filter((c) => Boolean(c.item_id) && c.status === "hidden").length,
    tokensTotal: children.reduce((sum, c) => sum + (c.tokens ?? 0), 0),
    bytesTotal: children.reduce((sum, c) => sum + (c.bytes_size ?? 0), 0),
    allHidden: children.every((c) => c.status === "hidden"),
    allSummarized: false,
    hasPendingSummary: false,
    summaryLabel: "",
  } as OutlineRow & { type: "group" };
}

const fullCaps: Capabilities = {
  hide: true,
  summarize: true,
  unhide: true,
  batch: true,
  message_hide: true,
  reason: "ready",
} as Capabilities;

describe("outlineMutationsController", () => {
  test("classifyMutationError maps every mutation error code accurately", () => {
    expect(classifyMutationError({ ok: true })).toEqual({ handled: false });
    expect(classifyMutationError({ ok: false, error: "version_conflict" })).toEqual({
      handled: true,
      notice: "Stale row — list refreshed.",
      invalidate: true,
    });
    expect(classifyMutationError({ ok: false, error: "db_error" })).toEqual({
      handled: true,
      openDbError: true,
    });
    expect(classifyMutationError({ ok: false, error: "db_full" })).toEqual({
      handled: true,
      openDbError: true,
    });
    expect(classifyMutationError({ ok: false, error: "summarizer_unavailable" })).toEqual({
      handled: true,
      notice: "No session model — summarizer unavailable.",
    });
    expect(classifyMutationError({ ok: false, error: "engine_error" })).toEqual({
      handled: true,
      notice:
        "Request timed out or worker restarted (engine_error) — list refreshed to sync changes.",
      invalidate: true,
    });
    expect(classifyMutationError({ ok: false, error: "session_unconfirmed" })).toEqual({
      handled: true,
      notice: "Session changed — action paused until confirmed.",
    });
    expect(classifyMutationError({ ok: false, error: "custom_err" })).toEqual({
      handled: true,
      notice: "custom_err",
    });
    expect(classifyMutationError({ ok: false })).toEqual({
      handled: true,
      notice: "failed",
    });
  });

  test("computePendingEstimate accumulates on matching used tokens and resets when used changes", () => {
    const r1 = makeRow({ tokens: 120 });
    const r2 = makeRow({ item_id: "item-2", tokens: 80 });
    const first = computePendingEstimate(null, 5000, [r1], -1);
    expect(first).toEqual({ used: 5000, tokens: -120 });
    const second = computePendingEstimate(first, 5000, [r2], -1);
    expect(second).toEqual({ used: 5000, tokens: -200 });
    const afterHostUpdate = computePendingEstimate(second, 4800, [r1], 1);
    expect(afterHostUpdate).toEqual({ used: 4800, tokens: 120 });
    expect(computePendingEstimate(first, undefined, [r1], -1)).toBe(first);
    expect(computePendingEstimate(first, 5000, [makeRow({ tokens: 0 })], -1)).toBe(first);
  });

  test("single and batch optimistic action helpers apply and roll back cleanly", () => {
    const map1 = applySingleOptimisticAction({}, "item-1", "hide");
    expect(map1).toEqual({ "item-1": "hide" });
    expect(rollbackSingleOptimisticAction(map1, "item-1", undefined)).toEqual({});
    expect(rollbackSingleOptimisticAction(map1, "item-1", "summarize")).toEqual({
      "item-1": "summarize",
    });

    const batchApplied = applyBatchOptimisticActions(
      { "item-1": "hide" },
      [{ item_id: "item-1" }, { item_id: "item-2" }],
      "summarize",
    );
    expect(batchApplied).toEqual({ "item-1": "summarize", "item-2": "summarize" });

    const batchRolledBack = rollbackBatchOptimisticActions(batchApplied, ["item-1", "item-2"], {
      "item-1": "hide",
      "item-2": undefined,
    });
    expect(batchRolledBack).toEqual({ "item-1": "hide" });

    const unhidden = applyBatchOptimisticActions(batchApplied, [{ item_id: "item-1" }], "unhide");
    expect(unhidden).toEqual({ "item-2": "summarize" });
  });

  test("formatSingleMutationErrorNotice and checkSingleHideGuard handle all branches", () => {
    expect(formatSingleMutationErrorNotice(new Error("boom"), "Hide")).toBe(
      "boom — list refreshed.",
    );
    expect(formatSingleMutationErrorNotice("unknown", "Unhide")).toBe(
      "Unhide failed — list refreshed.",
    );

    const row = makeRow();
    expect(
      checkSingleHideGuard({
        row,
        mode: "hide",
        isMutationAllowedNow: () => false,
        capabilities: fullCaps,
      }),
    ).toEqual({ ok: false, error: "session_unconfirmed" });
    expect(
      checkSingleHideGuard({
        row,
        mode: "hide",
        isMutationAllowedNow: () => true,
        capabilities: { ...fullCaps, hide: false },
      }),
    ).toEqual({ ok: false, error: "capability_unavailable" });
    expect(
      checkSingleHideGuard({
        row,
        mode: "hide",
        isMutationAllowedNow: () => true,
        capabilities: fullCaps,
      }),
    ).toEqual({ ok: true });
  });

  test("executeGroupBatchMutation handles partial failure rollback, notice, and cleanup", async () => {
    const r1 = makeRow({ item_id: "i1", tool_call_id: "c1", tokens: 100 });
    const r2 = makeRow({ item_id: "i2", tool_call_id: "c2", tokens: 200 });
    const group = makeGroup([r1, r2]);
    let lastActionByItem: Record<string, "hide" | "summarize"> = { i1: "hide" };
    let pendingGroupId: string | null = null;
    const pendingChanges: { count: number; sign: 1 | -1 }[] = [];
    const notices: (string | null)[] = [];
    const errors: any[] = [];
    let invalidated = 0;

    await executeGroupBatchMutation({
      group,
      action: "summarize",
      pendingGroupId: null,
      isMutationAllowedNow: () => true,
      resolvedScopeKey: "hermes:s1",
      scopeKey: "hermes:s1",
      capabilities: fullCaps,
      lastActionByItem,
      rows: [r1, r2],
      setPendingGroupId: (id) => {
        pendingGroupId = id;
      },
      setLastActionByItem: (updater) => {
        lastActionByItem = updater(lastActionByItem);
      },
      setNotice: (next) => notices.push(next),
      hideBatch: async () => ({
        ok: false,
        applied: 1,
        failed: 1,
        items: [
          { item_id: "i1", ok: true },
          { item_id: "i2", ok: false, error: "version_conflict" },
        ],
      }),
      unhideBatch: async () => ({ ok: true, items: [] }),
      notePending: (changed, sign) => pendingChanges.push({ count: changed.length, sign }),
      onMutationError: (res) => {
        errors.push(res);
        return true;
      },
      invalidate: () => {
        invalidated += 1;
      },
    });

    expect(pendingGroupId).toBeNull();
    expect(lastActionByItem).toEqual({ i1: "summarize" });
    expect(pendingChanges).toEqual([{ count: 1, sign: -1 }]);
    expect(errors).toHaveLength(1);
    expect(notices[notices.length - 1]).toBe(
      "1 applied, 1 failed — version_conflict. List refreshed.",
    );
    expect(invalidated).toBe(1);
  });

  test("executeGroupBatchMutation rolls back all items on thrown error and sets db_error", async () => {
    const r1 = makeRow({ item_id: "i1", tool_call_id: "c1" });
    const group = makeGroup([r1]);
    let lastActionByItem: Record<string, "hide" | "summarize"> = {};
    const notices: (string | null)[] = [];
    const errors: any[] = [];
    let invalidated = 0;

    await executeGroupBatchMutation({
      group,
      action: "hide",
      pendingGroupId: null,
      isMutationAllowedNow: () => true,
      resolvedScopeKey: "hermes:s1",
      scopeKey: "hermes:s1",
      capabilities: fullCaps,
      lastActionByItem,
      rows: [r1],
      setPendingGroupId: () => {},
      setLastActionByItem: (updater) => {
        lastActionByItem = updater(lastActionByItem);
      },
      setNotice: (next) => notices.push(next),
      hideBatch: async () => {
        throw new Error("sqlite busy");
      },
      unhideBatch: async () => ({ ok: true, items: [] }),
      notePending: () => {},
      onMutationError: (res) => {
        errors.push(res);
        return true;
      },
      invalidate: () => {
        invalidated += 1;
      },
    });

    expect(lastActionByItem).toEqual({});
    expect(errors).toEqual([{ ok: false, error: "db_error" }]);
    expect(notices).toEqual([
      "Batch failed (sqlite busy) — list refreshed to sync partial changes.",
    ]);
    expect(invalidated).toBe(1);
  });

  test("reconcileGroupBatchResult handles summarize success and engine_error", () => {
    const r1 = makeRow({ item_id: "i1", status: "visible" });
    const sumOk = reconcileGroupBatchResult({
      result: { ok: true, items: [{ item_id: "i1", ok: true }] },
      items: [{ item_id: "i1" }],
      action: "summarize",
      prevActions: { i1: undefined },
      rows: [r1],
    });
    expect(sumOk.notice).toBe(SUMMARY_QUEUED_NOTICE);
    expect(sumOk.failedIds.size).toBe(0);

    const engineErr = reconcileGroupBatchResult({
      result: { ok: false, error: "engine_error", items: [] },
      items: [{ item_id: "i1" }],
      action: "hide",
      prevActions: { i1: undefined },
      rows: [r1],
    });
    expect(engineErr.failedIds.has("i1")).toBe(true);
    expect(engineErr.notice).toBe(
      "Batch timed out or worker restarted (engine_error) — list refreshed to sync partial changes.",
    );
  });
});
