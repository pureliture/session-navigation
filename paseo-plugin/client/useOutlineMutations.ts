import { useMutation, type QueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { Row } from "../shared/sessionNav";
import { actionAllowed, type Capabilities } from "./capabilities";
import type { OutlineRow } from "./outlineGrouping";
import {
  SUMMARY_QUEUED_NOTICE,
  applySingleOptimisticAction,
  checkSingleHideGuard,
  classifyMutationError,
  computePendingEstimate,
  executeGroupBatchMutation,
  formatSingleMutationErrorNotice,
  rollbackSingleOptimisticAction,
  type BatchMutationResult,
  type MutationErrorResult,
  type PendingEstimate,
} from "./outlineMutationsController";

export type UseOutlineMutationsParams = {
  queryClient: QueryClient;
  scopeKey: string;
  resolvedScopeKey: string | null;
  isMutationAllowedNow: () => boolean;
  getCapabilities: () => Capabilities | undefined;
  lastActionByItem: Record<string, "hide" | "summarize">;
  setLastActionByItem: React.Dispatch<React.SetStateAction<Record<string, "hide" | "summarize">>>;
  pendingGroupId: string | null;
  setPendingGroupId: React.Dispatch<React.SetStateAction<string | null>>;
  setNotice: (next: string | null, detail?: string | null) => void;
  setDbErrorOpen: (open: boolean) => void;
  getUsedTokens: () => number | undefined;
  getRows: () => readonly Row[];
  hideRpc: (input: {
    scope_key: string;
    item_id: string;
    expected_version?: number;
    mode: "hide" | "summarize";
  }) => Promise<MutationErrorResult>;
  unhideRpc: (input: {
    scope_key: string;
    item_id: string;
    expected_version?: number;
  }) => Promise<MutationErrorResult>;
  hideBatch: (input: {
    scope_key: string;
    mode: "hide" | "summarize";
    items: { item_id: string; expected_version?: number }[];
  }) => Promise<BatchMutationResult>;
  unhideBatch: (input: {
    scope_key: string;
    items: { item_id: string; expected_version?: number }[];
  }) => Promise<BatchMutationResult>;
};

export function useOutlineMutations({
  queryClient,
  scopeKey,
  resolvedScopeKey,
  isMutationAllowedNow,
  getCapabilities,
  lastActionByItem,
  setLastActionByItem,
  pendingGroupId,
  setPendingGroupId,
  setNotice,
  setDbErrorOpen,
  getUsedTokens,
  getRows,
  hideRpc,
  unhideRpc,
  hideBatch,
  unhideBatch,
}: UseOutlineMutationsParams) {
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["session-nav", "list"] });
    void queryClient.invalidateQueries({ queryKey: ["session-nav", "scopes"] });
  };

  const onMutationError = (result: MutationErrorResult) => {
    const action = classifyMutationError(result);
    if (!action.handled) return false;
    if (action.openDbError) setDbErrorOpen(true);
    if (action.notice !== undefined) setNotice(action.notice);
    if (action.invalidate) invalidate();
    return true;
  };

  // The host meter only moves after the next model request; until then show the expected change.
  const [pendingEstimate, setPendingEstimate] = useState<PendingEstimate | null>(null);
  const notePending = (changed: Row[], sign: 1 | -1) => {
    const used = getUsedTokens();
    setPendingEstimate((prev) => computePendingEstimate(prev, used, changed, sign));
  };

  const hideMutation = useMutation({
    onMutate: ({ row, mode }: { row: Row; mode: "hide" | "summarize" }): {
      rowKey: string;
      prevActionMode: "hide" | "summarize" | undefined;
      changed: boolean;
    } => {
      const rowKey = row.item_id ?? row.tool_call_id;
      if (!isMutationAllowedNow() || !actionAllowed(row, getCapabilities(), mode)) {
        return { rowKey, prevActionMode: undefined, changed: false };
      }
      const prevActionMode = lastActionByItem[rowKey];
      setLastActionByItem((prev) => applySingleOptimisticAction(prev, rowKey, mode));
      return { rowKey, prevActionMode, changed: true };
    },
    mutationFn: ({ row, mode }: { row: Row; mode: "hide" | "summarize" }) => {
      const guard = checkSingleHideGuard({
        row,
        mode,
        isMutationAllowedNow,
        capabilities: getCapabilities(),
      });
      if (!guard.ok) {
        return Promise.resolve(guard);
      }
      return hideRpc({
        scope_key: scopeKey,
        item_id: row.item_id ?? "",
        expected_version: row.version,
        mode,
      });
    },
    onSuccess: (r, { row, mode }, context) => {
      if (!r?.ok && context?.changed) {
        const { rowKey, prevActionMode } = context;
        setLastActionByItem((prev) =>
          rollbackSingleOptimisticAction(prev, rowKey, prevActionMode),
        );
      }
      if (!onMutationError(r)) {
        setNotice(mode === "summarize" ? SUMMARY_QUEUED_NOTICE : null);
        if (row.status !== "hidden") notePending([row], -1);
      }
    },
    onError: (err, _vars, context) => {
      if (context?.changed) {
        const { rowKey, prevActionMode } = context;
        setLastActionByItem((prev) =>
          rollbackSingleOptimisticAction(prev, rowKey, prevActionMode),
        );
      }
      setNotice(formatSingleMutationErrorNotice(err, "Hide"));
    },
    onSettled: () => {
      invalidate();
    },
  });

  const unhideMutation = useMutation({
    mutationFn: (row: Row) => {
      if (!isMutationAllowedNow()) {
        return Promise.resolve({ ok: false, error: "session_unconfirmed" });
      }
      return unhideRpc({
        scope_key: scopeKey,
        item_id: row.item_id ?? "",
        expected_version: row.version,
      });
    },
    onSuccess: (r, row) => {
      if (!onMutationError(r)) {
        setNotice(null);
        notePending([row], 1);
      }
    },
    onError: (err) => {
      setNotice(formatSingleMutationErrorNotice(err, "Unhide"));
    },
    onSettled: () => {
      invalidate();
    },
  });

  const hideBatchMutation = useMutation({
    mutationFn: (vars: {
      scope_key: string;
      mode: "hide" | "summarize";
      items: { item_id: string; expected_version?: number }[];
    }) => {
      if (!isMutationAllowedNow()) {
        return Promise.resolve({
          ok: false,
          applied: 0,
          failed: 0,
          items: [],
          error: "session_unconfirmed",
        });
      }
      return hideBatch(vars);
    },
    onError: () => {
      invalidate();
    },
    onSettled: () => {
      invalidate();
    },
  });

  const unhideBatchMutation = useMutation({
    mutationFn: (vars: {
      scope_key: string;
      items: { item_id: string; expected_version?: number }[];
    }) => {
      if (!isMutationAllowedNow()) {
        return Promise.resolve({
          ok: false,
          applied: 0,
          failed: 0,
          items: [],
          error: "session_unconfirmed",
        });
      }
      return unhideBatch(vars);
    },
    onError: () => {
      invalidate();
    },
    onSettled: () => {
      invalidate();
    },
  });

  const isMutating =
    hideMutation.isPending ||
    unhideMutation.isPending ||
    hideBatchMutation.isPending ||
    unhideBatchMutation.isPending ||
    !!pendingGroupId;

  const runGroupBatch = (
    group: OutlineRow & { type: "group" },
    action: "hide" | "summarize" | "unhide",
  ) =>
    executeGroupBatchMutation({
      group,
      action,
      pendingGroupId,
      isMutationAllowedNow,
      resolvedScopeKey,
      scopeKey,
      capabilities: getCapabilities(),
      lastActionByItem,
      rows: getRows(),
      setPendingGroupId,
      setLastActionByItem,
      setNotice,
      hideBatch: (vars) => hideBatchMutation.mutateAsync(vars),
      unhideBatch: (vars) => unhideBatchMutation.mutateAsync(vars),
      notePending,
      onMutationError,
      invalidate,
    });

  return {
    invalidate,
    pendingEstimate,
    hideMutation,
    unhideMutation,
    isMutating,
    runGroupBatch,
  };
}
