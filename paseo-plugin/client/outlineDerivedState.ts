import type { Row } from "../shared/sessionNav";
import { capabilityNotice, selectPausedNotice, type Capabilities } from "./capabilities";
import { parseRgb } from "./chatNavigation";
import { fallbackEntriesCountLabel } from "./fallbackTimelineLoader";
import { effectiveRowBytes, fmtBytes, fmtTokens, outlineRowKey, type OutlineRow } from "./outlineGrouping";

import { linkedTimelineFetchNeeded } from "./subagents";

export function computeFallbackTimelineFlags(input: {
  resolvedScopeKey: string | null;
  agentId: string;
  listData: { server_timeline?: boolean; items?: Row[] } | undefined;
  scopes: readonly any[];
}): {
  isHermesScope: boolean;
  hasServerTimeline: boolean;
  needsHermesFallbackMerge: boolean;
  needsLinkedTimeline: boolean;
  fallbackTimelineEnabled: boolean;
} {
  const { resolvedScopeKey, agentId, listData, scopes } = input;
  const isHermesScope = Boolean(resolvedScopeKey?.startsWith("hermes:"));
  const hasServerTimeline = Boolean(listData?.server_timeline);
  const needsHermesFallbackMerge = isHermesScope && !hasServerTimeline;
  const needsLinkedTimeline = linkedTimelineFetchNeeded(
    listData !== undefined,
    resolvedScopeKey,
    listData?.items ?? [],
    scopes,
  );
  const fallbackTimelineEnabled =
    (!resolvedScopeKey ||
      (isHermesScope && listData !== undefined && !listData.server_timeline) ||
      needsLinkedTimeline) &&
    !!agentId;
  return {
    isHermesScope,
    hasServerTimeline,
    needsHermesFallbackMerge,
    needsLinkedTimeline,
    fallbackTimelineEnabled,
  };
}

export function computeSessionVisibilityFlags(input: {
  resolvedScopeKey: string | null;
  effectiveFollowVisible: boolean;
  inView: boolean;
  followUncertain: boolean;
  followSwitching: boolean;
}): {
  isSessionHiddenFromView: boolean;
  canMutateSession: boolean;
} {
  const { resolvedScopeKey, effectiveFollowVisible, inView, followUncertain, followSwitching } =
    input;
  const isSessionHiddenFromView =
    effectiveFollowVisible && (!inView || followUncertain || followSwitching);
  const canMutateSession = Boolean(resolvedScopeKey) && !isSessionHiddenFromView;
  return { isSessionHiddenFromView, canMutateSession };
}

export function buildRowLookupMaps(rows: readonly Row[]): {
  rowIndexByRow: WeakMap<Row, number>;
  rowByKey: Map<string, Row>;
} {
  const rowIndexByRow = new WeakMap<Row, number>();
  const rowByKey = new Map<string, Row>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    rowIndexByRow.set(row, i);
    const k = outlineRowKey(row, i);
    if (!rowByKey.has(k)) rowByKey.set(k, row);
  }
  return { rowIndexByRow, rowByKey };
}

export function buildGroupIdByChildKey(
  groupedRows: readonly OutlineRow[],
  rowIndexByRow: WeakMap<Row, number>,
  rows: readonly Row[],
): Map<string, string> {
  const map = new Map<string, string>();
  for (const item of groupedRows) {
    if (item.type !== "group") continue;
    for (const child of item.children) {
      const idx = rowIndexByRow.get(child) ?? rows.indexOf(child);
      map.set(outlineRowKey(child, idx), item.groupId);
    }
  }
  return map;
}

export function extractPanelHostProps(panelProps: Record<string, unknown>): {
  hostId: string;
  panelWorkspaceId: string | undefined;
  explicitActiveSupported: boolean;
  explicitActiveId: string | null;
} {
  const hostProp: unknown =
    "host" in panelProps &&
    typeof panelProps.host === "object" &&
    panelProps.host !== null &&
    "id" in panelProps.host
      ? (panelProps.host as Record<string, unknown>).id
      : undefined;
  const hostId = typeof hostProp === "string" ? hostProp : "";
  const workspaceProp: unknown = "workspaceId" in panelProps ? panelProps.workspaceId : undefined;
  const panelWorkspaceId = typeof workspaceProp === "string" ? workspaceProp : undefined;
  const explicitActiveSupported = "activeAgentId" in panelProps;
  const explicitActiveRaw: unknown = explicitActiveSupported ? panelProps.activeAgentId : undefined;
  const explicitActiveId =
    typeof explicitActiveRaw === "string" && explicitActiveRaw.length > 0
      ? explicitActiveRaw
      : null;
  return { hostId, panelWorkspaceId, explicitActiveSupported, explicitActiveId };
}

export function isDarkSurfaceColor(surfaceColor: string): boolean {
  const surfaceRgb = parseRgb(surfaceColor);
  return surfaceRgb
    ? 0.299 * surfaceRgb.r + 0.587 * surfaceRgb.g + 0.114 * surfaceRgb.b < 128
    : false;
}

export function computeOutlineLoadingState(input: {
  resolvedScopeKey: string | null;
  agentId: string;
  query: string;
  needsHermesFallbackMerge: boolean;
  needsLinkedTimeline: boolean;
  listIsPending: boolean;
  listFetchStatus: string;
  listIsFetching: boolean;
  fallbackIsPending: boolean;
  fallbackFetchStatus: string;
  fallbackIsFetching: boolean;
  hermesSettled: boolean;
}): { isLoading: boolean; isScrollLoading: boolean } {
  const {
    resolvedScopeKey,
    agentId,
    query,
    needsHermesFallbackMerge,
    needsLinkedTimeline,
    listIsPending,
    listFetchStatus,
    listIsFetching,
    fallbackIsPending,
    fallbackFetchStatus,
    fallbackIsFetching,
    hermesSettled,
  } = input;
  const isLoading = resolvedScopeKey
    ? (listIsPending && listFetchStatus !== "idle") ||
      ((needsHermesFallbackMerge || needsLinkedTimeline) &&
        fallbackIsPending &&
        fallbackFetchStatus !== "idle")
    : !!agentId && fallbackIsPending && fallbackFetchStatus !== "idle";

  const isScrollLoading =
    isLoading ||
    Boolean(query && listIsFetching) ||
    (needsHermesFallbackMerge && fallbackIsFetching && !hermesSettled);

  return { isLoading, isScrollLoading };
}

export function computePanelNotices(input: {
  effectiveFollowVisible: boolean;
  followResolved: boolean;
  followSwitching: boolean;
  followUncertain: boolean;
  inView: boolean;
  agentId: string;
  agentProvider: string | null | undefined;
  resolvedScopeKey: string | null;
  scopesIsPending: boolean;
  listIsPending: boolean;
  listError: unknown;
  scopesError: unknown;
  capabilities: Capabilities | undefined;
  query: string;
  rawRowCount: number;
  groupedRowCount: number;
  recordsCapped: boolean;
  notice: string | null;
  listData: { paused?: boolean; paused_warning?: string } | undefined;
}): {
  isResolvingSession: boolean;
  runtimeError: string | undefined;
  capabilityMessage: string | null;
  capNotice: string | null;
  pausedNotice: string | null;
} {
  const {
    effectiveFollowVisible,
    followResolved,
    followSwitching,
    followUncertain,
    inView,
    agentId,
    agentProvider,
    resolvedScopeKey,
    scopesIsPending,
    listIsPending,
    listError,
    scopesError,
    capabilities,
    query,
    rawRowCount,
    groupedRowCount,
    recordsCapped,
    notice,
    listData,
  } = input;
  const isResolvingSession = effectiveFollowVisible && (!followResolved || followSwitching);
  const isCapabilitiesLoading =
    isResolvingSession || scopesIsPending || (!!resolvedScopeKey && listIsPending && !capabilities);
  const runtimeError =
    listError instanceof Error
      ? listError.message
      : scopesError instanceof Error
        ? scopesError.message
        : undefined;
  const capabilityMessage =
    runtimeError ||
    (!isCapabilitiesLoading && inView && !followSwitching && !followUncertain && Boolean(agentId))
      ? capabilityNotice(runtimeError, capabilities, {
          provider: agentProvider ?? null,
          scopeKey: resolvedScopeKey ?? null,
          rowCount: query ? rawRowCount : groupedRowCount,
        })
      : null;

  const capNotice =
    recordsCapped && !notice && !capabilityMessage
      ? "Large session: oldest tool controls omitted"
      : null;
  // B10: paused-adapter warning (P1-7 parity) renders as its own banner line
  // above the generic capability notice; existing notices are unchanged.
  const pausedNotice = selectPausedNotice(listData);

  return { isResolvingSession, runtimeError, capabilityMessage, capNotice, pausedNotice };
}

export function filterOutlineRows(rawRows: readonly Row[], query: string): Row[] {
  if (!query) return rawRows as Row[];
  const q = query.toLowerCase();
  return rawRows.filter(
    (r) =>
      (r.item_id && r.item_id.toLowerCase().includes(q)) ||
      (r.tool_name && r.tool_name.toLowerCase().includes(q)) ||
      (r.summary_line && r.summary_line.toLowerCase().includes(q)) ||
      (r.tool_input && r.tool_input.toLowerCase().includes(q)) ||
      (r.tool_call_id && r.tool_call_id.toLowerCase().includes(q)),
  );
}

export type ServerListTotals = {
  total_rows: number;
  hidden_count: number;
  saved_bytes: number;
};

export type OutlineTotalsSummary = {
  hiddenCount: number;
  savedBytes: number;
  totalEntries: number;
  totalHidden: number;
  entryCount: number;
  savedTokens: number | null;
  entriesCountLabel: string;
};

export function computeOutlineTotalsSummary(input: {
  rows: readonly Row[];
  rawRows: readonly Row[];
  query: string;
  totals: ServerListTotals | undefined;
  needsHermesFallbackMerge: boolean;
  fallbackPartial: boolean;
}): OutlineTotalsSummary {
  const { rows, rawRows, query, totals, needsHermesFallbackMerge, fallbackPartial } = input;
  const hiddenRows = rows.filter((r) => r.status === "hidden");
  const localHiddenCount = hiddenRows.length;
  const localSavedBytes = hiddenRows.reduce(
    (sum, r) => sum + Math.max(0, (r.bytes_size ?? 0) - effectiveRowBytes(r)),
    0,
  );
  const serverTotals = !query ? totals : undefined;
  const hiddenCount = serverTotals ? serverTotals.hidden_count : localHiddenCount;
  const savedBytes = serverTotals ? serverTotals.saved_bytes : localSavedBytes;
  const totalEntries = totals?.total_rows ?? rawRows.length;
  const totalHidden = totals?.hidden_count ?? rawRows.filter((r) => r.status === "hidden").length;
  const entryCount =
    serverTotals && !needsHermesFallbackMerge ? serverTotals.total_rows : rows.length;
  const savedTokens =
    hiddenRows.length > 0 &&
    hiddenRows.length === hiddenCount &&
    hiddenRows.every((r) => typeof r.tokens === "number")
      ? hiddenRows.reduce((sum, r) => sum + (r.tokens ?? 0), 0)
      : null;
  const entriesCountLabel = fallbackEntriesCountLabel({
    hiddenCount,
    totalHidden,
    entryCount,
    totalEntries,
    partial: fallbackPartial,
    hasServerTotals: Boolean(serverTotals),
    savedLabel: savedTokens != null ? fmtTokens(savedTokens) : fmtBytes(savedBytes),
  });
  return {
    hiddenCount,
    savedBytes,
    totalEntries,
    totalHidden,
    entryCount,
    savedTokens,
    entriesCountLabel,
  };
}

export type SessionContextSummary = { used: number; max: number | null } | null;

export function resolveSessionContextSummary(
  usage:
    | { contextWindowUsedTokens?: number | null; contextWindowMaxTokens?: number | null }
    | null
    | undefined,
  fromLog: { used_tokens?: number | null; max_tokens?: number | null } | undefined,
): SessionContextSummary {
  if (usage?.contextWindowUsedTokens) {
    return { used: usage.contextWindowUsedTokens, max: usage.contextWindowMaxTokens ?? null };
  }
  if (fromLog?.used_tokens) {
    return { used: fromLog.used_tokens, max: fromLog.max_tokens ?? null };
  }
  return null;
}

export function computeActiveContextRatio(sessionContext: SessionContextSummary): number {
  return sessionContext?.max
    ? Math.min(1, Math.max(0, sessionContext.used / sessionContext.max))
    : 0;
}
