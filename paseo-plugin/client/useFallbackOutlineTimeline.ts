import { useQuery, type QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo } from "react";
import type { Row } from "../shared/sessionNav";
import { mergeHermesTimelineRows, mergeLinkedParentRows } from "./fallbackTimeline";
import {
  acquireFallbackTimelineObservation,
  fallbackTimelineRowsQueryKey,
  hasPendingFallbackRevalidation,
  loadFallbackTimelineRows,
  registerFallbackTimelineConsumer,
  resolveFallbackTimelineDisplay,
} from "./fallbackTimelineLoader";
import type { OutlineScrollDriver } from "./outlineScroll";
import { visiblePollInterval } from "./outlineWindow";
import { readLastPromptCallId, withPromptActors } from "./promptActor";

export type UseFallbackOutlineTimelineParams = {
  queryClient: QueryClient;
  paseoAgents: any;
  agentId: string;
  scopeKey: string;
  resolvedScopeKey: string | null;
  query: string;
  scopes: readonly any[];
  hasServerTimeline: boolean;
  needsHermesFallbackMerge: boolean;
  fallbackTimelineEnabled: boolean;
  serverRows: Row[];
  isPlaceholderData: boolean;
  listRef: { current: any };
  scrollDriverRef: { current: OutlineScrollDriver | null };
  tabQueryRef: { current: string };
  sessionHiddenFromViewRef: { current: boolean };
};

export function useFallbackOutlineTimeline({
  queryClient,
  paseoAgents,
  agentId,
  scopeKey,
  resolvedScopeKey,
  query,
  scopes,
  hasServerTimeline,
  needsHermesFallbackMerge,
  fallbackTimelineEnabled,
  serverRows,
  isPlaceholderData,
  listRef,
  scrollDriverRef,
  tabQueryRef,
  sessionHiddenFromViewRef,
}: UseFallbackOutlineTimelineParams) {
  const prepareFallbackPrepend = useCallback(() => {
    const driver = scrollDriverRef.current;
    if (!driver) return;
    if (sessionHiddenFromViewRef.current || driver.isLayoutCollapsed()) return;
    if (
      tabQueryRef.current ||
      driver.scroller.isUserScrolledUp() ||
      !driver.scroller.isStuckToBottom()
    ) {
      driver.preparePrepend(listRef.current);
    }
  }, [listRef, scrollDriverRef, sessionHiddenFromViewRef, tabQueryRef]);

  useEffect(() => {
    if (!fallbackTimelineEnabled || !agentId || !paseoAgents) return;
    const observation = acquireFallbackTimelineObservation(
      queryClient,
      agentId,
      paseoAgents.ref(agentId).timeline,
    );
    const unregisterConsumer = registerFallbackTimelineConsumer(agentId, {
      isActive: () => {
        const driver = scrollDriverRef.current;
        if (!driver) return true;
        if (sessionHiddenFromViewRef.current) return false;
        return driver.hasLiveLayout(listRef.current) || !driver.isLayoutCollapsed();
      },
      beforePartial: prepareFallbackPrepend,
    });
    return () => {
      unregisterConsumer();
      observation.release();
    };
  }, [
    agentId,
    fallbackTimelineEnabled,
    prepareFallbackPrepend,
    paseoAgents,
    queryClient,
    listRef,
    scrollDriverRef,
    sessionHiddenFromViewRef,
  ]);

  const fallbackTimelineQuery = useQuery({
    queryKey: fallbackTimelineRowsQueryKey(agentId),
    queryFn: async ({ signal }) => {
      if (!agentId || !paseoAgents) {
        return { rows: [] as Row[], complete: true, older_status: "complete" as const };
      }
      return loadFallbackTimelineRows({
        queryClient,
        agentId,
        timeline: paseoAgents.ref(agentId).timeline,
        signal,
        respectConsumers: true,
      });
    },
    enabled: fallbackTimelineEnabled,
    refetchInterval: () => visiblePollInterval(5000),
  });

  useEffect(() => {
    void queryClient.invalidateQueries({ queryKey: ["session-nav", "list"] });
  }, [scopeKey, queryClient]);

  const fallbackRows = fallbackTimelineQuery.data?.rows ?? [];
  // Only the unfiltered server list ends at the current prompt. A search can end on an older turn.
  const lastPromptId =
    hasServerTimeline && !query && !isPlaceholderData
      ? (serverRows.findLast((row) => row.kind === "user")?.item_id ?? null)
      : null;
  const actorKey = useMemo(
    () => ["session-nav", "last-prompt", agentId, scopeKey] as const,
    [agentId, scopeKey],
  );
  const lastPromptQuery = useQuery({
    queryKey: [...actorKey, lastPromptId],
    enabled: Boolean(lastPromptId && agentId && paseoAgents),
    queryFn: async () =>
      agentId && paseoAgents ? readLastPromptCallId(paseoAgents.ref(agentId).timeline) : null,
    staleTime: 30000,
    retry: false,
  });
  const labeledServerRows = useMemo(() => {
    if (!hasServerTimeline) return serverRows;
    const actors = new Map<string, string>();
    // Preserve already resolved prompts across turns and searches, without fetching older history.
    for (const [key, callId] of queryClient.getQueriesData<string | null>({ queryKey: actorKey })) {
      const id = key[actorKey.length];
      if (typeof id === "string" && callId) actors.set(id, callId);
    }
    if (lastPromptId && lastPromptQuery.data) actors.set(lastPromptId, lastPromptQuery.data);
    return withPromptActors(serverRows, actors);
  }, [hasServerTimeline, serverRows, actorKey, lastPromptId, lastPromptQuery.data, queryClient]);

  const fallbackRowsInvalidated = Boolean(
    agentId && queryClient.getQueryState(fallbackTimelineRowsQueryKey(agentId))?.isInvalidated,
  );
  const fallbackDisplay = resolveFallbackTimelineDisplay({
    enabled: fallbackTimelineEnabled,
    snapshot: fallbackTimelineQuery.data,
    isFetching: fallbackTimelineQuery.isFetching,
    fetchStatus: fallbackTimelineQuery.fetchStatus,
    isInvalidated: fallbackRowsInvalidated,
    pendingRevalidation: Boolean(agentId && hasPendingFallbackRevalidation(queryClient, agentId)),
  });
  const fallbackComplete = fallbackDisplay.complete;

  // Linked in-flight parent rows (task/delegate_task without a toolResult
  // yet) merge on top of the server list even when the server owns a
  // timeline: mergeLinkedParentRows only appends rows whose tool_call_id is
  // missing from the server list and owns linked children, so authoritative
  // rows are untouched. No child rows or tabs are rendered.
  const rawRows = useMemo(
    () =>
      resolvedScopeKey
        ? needsHermesFallbackMerge
          ? mergeHermesTimelineRows(serverRows, fallbackRows, scopes, resolvedScopeKey, fallbackComplete)
          : mergeLinkedParentRows(labeledServerRows, fallbackRows, scopes, resolvedScopeKey)
        : fallbackRows,
    [
      resolvedScopeKey,
      serverRows,
      labeledServerRows,
      needsHermesFallbackMerge,
      fallbackRows,
      fallbackComplete,
      scopes,
    ],
  );

  return {
    fallbackTimelineQuery,
    fallbackDisplay,
    rawRows,
  };
}
