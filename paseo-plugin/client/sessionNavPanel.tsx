import type { PluginAgentPanelProps } from "@getpaseo/plugin/client";
import { useAgent, usePaseo, useRpc, useTabState } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { z } from "zod";
import {
  dbChoiceRpc,
  hideBatchRpc,
  hideItemRpc,
  listItemsRpc,
  listScopesRpc,
  reportClientDiagnosticRpc,
  unhideBatchRpc,
  unhideItemRpc,
  type ClientJumpDiagnostic,
  type Row,
} from "../shared/sessionNav";
import { isJumpFailureNotice } from "./jumpNotices";
import { PreviewDrawer } from "./PreviewDrawer";
import type { Capabilities } from "./capabilities";
import { scopeForAgent } from "./subagents";
import { hasDomDocument } from "./sessionFollowing";
import {
  stabilizeGroupedRows,
  stabilizeRows,
  visiblePollInterval,
} from "./outlineWindow";
import {
  buildGroupedRows,
  fmtTokenCount,
  type OutlineRow,
} from "./outlineGrouping";
import { OutlineEmptyState } from "./outlineRows";
import { outlineListInput } from "./outlineListInput";
import { OutlineScrollDriver } from "./outlineScroll";
import {
  resolveOutlineSettingsValues,
  useOutlineSettings,
} from "./outlineSettingsHook";
import {
  buildGroupIdByChildKey,
  buildRowLookupMaps,
  computeActiveContextRatio,
  computeFallbackTimelineFlags,
  computeOutlineLoadingState,
  computeOutlineTotalsSummary,
  computePanelNotices,
  computeSessionVisibilityFlags,
  extractPanelHostProps,
  filterOutlineRows,
  isDarkSurfaceColor,
  resolveSessionContextSummary,
} from "./outlineDerivedState";
import { SUMMARY_QUEUED_NOTICE } from "./outlineMutationsController";
import {
  OutlineSearchBar,
  OutlineTimelineList,
  OutlineToolbarActions,
  SessionNavSettingsButton,
} from "./sessionNavPanelViews";
import { useFallbackOutlineTimeline } from "./useFallbackOutlineTimeline";
import { useOutlineMutations } from "./useOutlineMutations";
import { useOutlineScrollAndRefresh } from "./useOutlineScrollAndRefresh";
import { useSessionFollowSync } from "./useSessionFollowSync";

const panelTabStateSchema = z.object({
  query: z.string().default(""),
});

type PanelTabState = z.infer<typeof panelTabStateSchema>;

const DEFAULT_TAB_STATE: PanelTabState = {
  query: "",
};

type PanelNotice = {
  message: string;
  detail: string | null;
};

export function SessionNavPanel({
  theme,
  layout,
  params,
  navigation,
  tab,
  followVisible = true,
  openPreviewOnRowClick: openPreviewOnRowClickProp,
  onOpenSettings,
  candidateAgentIds,
  ...panelProps
}: PluginAgentPanelProps & {
  followVisible?: boolean;
  openPreviewOnRowClick?: boolean;
  onOpenSettings?: () => void;
  candidateAgentIds?: readonly string[];
}) {
  const queryClient = useQueryClient();
  const paseo = usePaseo();
  const outlineSettingsState = useOutlineSettings();
  const outlineValues = resolveOutlineSettingsValues(outlineSettingsState);
  const effectiveFollowVisible = followVisible && outlineValues.followVisibleSession;
  const effectiveOpenPreviewOnRowClick =
    openPreviewOnRowClickProp ?? outlineValues.openPreviewOnRowClick;
  const { hostId, panelWorkspaceId, explicitActiveSupported, explicitActiveId } =
    extractPanelHostProps(panelProps as Record<string, unknown>);
  const hasDocument = hasDomDocument();
  const canFollowLive =
    Boolean(paseo?.agents) && (hasDocument || Boolean(hostId) || explicitActiveSupported);

  const listRpc = useRpc(listItemsRpc);
  const scopesRpc = useRpc(listScopesRpc);
  const hideRpc = useRpc(hideItemRpc);
  const unhideRpc = useRpc(unhideItemRpc);
  const hideBatch = useRpc(hideBatchRpc);
  const unhideBatch = useRpc(unhideBatchRpc);
  const dbChoice = useRpc(dbChoiceRpc);
  const reportDiagnosticRpc = useRpc(reportClientDiagnosticRpc);
  const reportSeekDiagnostic = useCallback((entry: ClientJumpDiagnostic) => {
    void reportDiagnosticRpc(entry).catch(() => {
      // A jump must never fail because best-effort diagnostics could not be sent.
    });
  }, [reportDiagnosticRpc]);

  const [tabState, setTabState] = useTabState(tab, panelTabStateSchema, DEFAULT_TAB_STATE);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [dbErrorOpen, setDbErrorOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [noticeState, setNoticeState] = useState<PanelNotice | null>(null);
  const notice = noticeState?.message ?? null;
  const noticeDetail = noticeState?.detail ?? null;
  const setNotice = useCallback((message: string | null, detail: string | null = null) => {
    setNoticeState(message === null ? null : { message, detail });
  }, []);
  useEffect(() => {
    if (!isJumpFailureNotice(notice) && notice !== SUMMARY_QUEUED_NOTICE) return;
    const timer = setTimeout(() => {
      setNoticeState((current) => current?.message === notice ? null : current);
    }, notice === SUMMARY_QUEUED_NOTICE ? 6000 : 5000);
    return () => clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    if (!highlightedId || previewOpen) return;
    const timer = setTimeout(() => {
      setHighlightedId((current) => (current === highlightedId ? null : current));
    }, 1500);
    return () => clearTimeout(timer);
  }, [highlightedId, previewOpen]);
  const [lastActionByItem, setLastActionByItem] = useState<Record<string, "hide" | "summarize">>({});
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [pendingGroupId, setPendingGroupId] = useState<string | null>(null);

  const scopesQuery = useQuery({
    queryKey: ["session-nav", "scopes"],
    queryFn: async () => {
      const result = await scopesRpc({});
      if (!result.ok) throw new Error(result.error ?? "scopes_failed");
      return result.scopes;
    },
    staleTime: 2500,
    refetchInterval: () => visiblePollInterval(10_000),
  });

  const scopes = scopesQuery.data ?? [];
  const scopesRef = useRef(scopes);
  scopesRef.current = scopes;
  const scopesSignature = useMemo(
    () =>
      scopes
        .map((s) => `${s.scope_key}|${s.agent_id ?? ""}`)
        .join("\n"),
    [scopes],
  );

  const {
    agentId,
    inView,
    followUncertain,
    followSwitching,
    followResolved,
    followActionBlockedRef,
    probeLiveFollowChangeRef,
    retryFollowRef,
  } = useSessionFollowSync({
    paseo,
    queryClient,
    boundAgentId: params.agentId,
    effectiveFollowVisible,
    canFollowLive,
    hasDocument,
    hostId,
    panelWorkspaceId,
    candidateAgentIds,
    explicitActiveSupported,
    explicitActiveId,
    scopesRef,
    scopesSignature,
    onClearTransientOverlays: () => {
      setSelectedId(null);
      setHighlightedId(null);
      setPreviewOpen(false);
      setDbErrorOpen(false);
    },
  });

  const agent = useAgent(agentId, (v) => ({
    title: v.title,
    provider: v.provider,
    model: v.model,
  }));
  const parentScopeKey = scopeForAgent(scopes, agentId);

  const resolvedScopeKey = parentScopeKey;
  const { isSessionHiddenFromView, canMutateSession } = computeSessionVisibilityFlags({
    resolvedScopeKey,
    effectiveFollowVisible,
    inView,
    followUncertain,
    followSwitching,
  });
  const isMutationAllowedNow = () => {
    if (!canMutateSession || followActionBlockedRef.current) return false;
    if (effectiveFollowVisible && probeLiveFollowChangeRef.current?.()) {
      return false;
    }
    return true;
  };

  const scopeKey = resolvedScopeKey ?? "";
  const query = tabState.query;
  const sessionViewKey = `${agentId || ""}::${resolvedScopeKey || ""}`;
  const sessionViewKeyRef = useRef(sessionViewKey);
  sessionViewKeyRef.current = sessionViewKey;

  const latestCapabilitiesRef = useRef<Capabilities | undefined>(undefined);
  const latestUsedTokensRef = useRef<number | undefined>(undefined);
  const latestRowsRef = useRef<readonly Row[]>([]);

  const {
    invalidate,
    pendingEstimate,
    hideMutation,
    unhideMutation,
    isMutating,
    runGroupBatch,
  } = useOutlineMutations({
    queryClient,
    scopeKey,
    resolvedScopeKey,
    isMutationAllowedNow,
    getCapabilities: () => latestCapabilitiesRef.current,
    lastActionByItem,
    setLastActionByItem,
    pendingGroupId,
    setPendingGroupId,
    setNotice,
    setDbErrorOpen,
    getUsedTokens: () => latestUsedTokensRef.current,
    getRows: () => latestRowsRef.current,
    hideRpc,
    unhideRpc,
    hideBatch,
    unhideBatch,
  });

  const queryKey = useMemo(() => ["session-nav", "list", scopeKey, query], [scopeKey, query]);

  const listQuery = useQuery({
    queryKey,
    queryFn: async () => {
      if (!scopeKey) {
        return {
          items: [] as Row[],
          context: undefined,
          capabilities: undefined,
          server_timeline: false,
          records_capped: false,
          totals: undefined,
        };
      }
      const result = await listRpc(outlineListInput(scopeKey, query));
      if (!result.ok) {
        if (result.error === "db_error") setDbErrorOpen(true);
        throw new Error(result.error ?? "list_failed");
      }
      return {
        items: result.items,
        context: result.context,
        capabilities: result.capabilities,
        server_timeline: Boolean(result.server_timeline),
        records_capped: Boolean((result as Record<string, unknown>).records_capped),
        paused: result.paused === true,
        paused_warning: typeof result.paused_warning === "string" ? result.paused_warning : undefined,
        totals: result.totals,
      };
    },
    enabled: !!resolvedScopeKey,
    staleTime: 500,
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey?.[2] === scopeKey ? previousData : undefined,
    refetchInterval: () => visiblePollInterval(isMutating ? 400 : 4000),
  });

  // Same source as Paseo's own context meter (the `K` figure), for every provider.
  const capabilities: Capabilities | undefined = useMemo(
    () =>
      listQuery.data?.capabilities ??
      scopes.find((scope) => scope.scope_key === resolvedScopeKey)?.capabilities,
    [listQuery.data?.capabilities, scopes, resolvedScopeKey],
  );
  const usageQuery = useQuery({
    queryKey: ["paseo-agent-usage", agentId],
    queryFn: async () => {
      if (!agentId || !paseo?.agents) return null;
      const handle = paseo.agents.ref(agentId);
      await handle.refresh();
      return handle.lastUsage ?? null;
    },
    refetchInterval: () => visiblePollInterval(5000),
  });

  const {
    hasServerTimeline,
    needsHermesFallbackMerge,
    needsLinkedTimeline,
    fallbackTimelineEnabled,
  } = computeFallbackTimelineFlags({
    resolvedScopeKey,
    agentId,
    listData: listQuery.data,
    scopes,
  });
  const listRef = useRef<any>(null);
  const scrollDriverRef = useRef<OutlineScrollDriver | null>(null);
  if (!scrollDriverRef.current) {
    scrollDriverRef.current = new OutlineScrollDriver();
  }
  const tabQueryRef = useRef(tabState.query);
  tabQueryRef.current = tabState.query;
  const sessionHiddenFromViewRef = useRef(false);
  sessionHiddenFromViewRef.current = isSessionHiddenFromView;
  const paseoAgents = paseo?.agents;
  const serverRows = listQuery.data?.items ?? [];

  const { fallbackTimelineQuery, fallbackDisplay, rawRows } = useFallbackOutlineTimeline({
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
    isPlaceholderData: listQuery.isPlaceholderData,
    listRef,
    scrollDriverRef,
    tabQueryRef,
    sessionHiddenFromViewRef,
  });
  const fallbackOlderStatus = fallbackDisplay.olderStatus;
  const fallbackOlderMessage = fallbackDisplay.olderMessage;

  const prevRowsRef = useRef<Row[]>([]);
  const rows = useMemo(() => {
    const filtered = filterOutlineRows(rawRows, query);
    const stabilized = stabilizeRows(prevRowsRef.current, filtered);
    prevRowsRef.current = stabilized;
    return stabilized;
  }, [rawRows, query]);

  latestCapabilitiesRef.current = capabilities;
  latestUsedTokensRef.current =
    usageQuery.data?.contextWindowUsedTokens ?? listQuery.data?.context?.used_tokens;
  latestRowsRef.current = rows;

  const { rowIndexByRow, rowByKey } = useMemo(() => buildRowLookupMaps(rows), [rows]);

  const prevGroupedRef = useRef<OutlineRow[]>([]);
  const groupedRows = useMemo(() => {
    const next = buildGroupedRows(rows, expandedGroups, lastActionByItem);
    const stabilized = stabilizeGroupedRows(prevGroupedRef.current, next);
    prevGroupedRef.current = stabilized;
    return stabilized;
  }, [rows, expandedGroups, lastActionByItem]);

  const groupIdByChildKey = useMemo(
    () => buildGroupIdByChildKey(groupedRows, rowIndexByRow, rows),
    [groupedRows, rowIndexByRow, rows],
  );

  // B8: unscoped totals for the footer count label. The loaded list totals
  // are authoritative when present; otherwise the unfiltered rows are.
  const { entriesCountLabel } = useMemo(
    () =>
      computeOutlineTotalsSummary({
        rows,
        rawRows,
        query,
        totals: listQuery.data?.totals,
        needsHermesFallbackMerge,
        fallbackPartial: fallbackDisplay.partial,
      }),
    [rows, rawRows, query, listQuery.data?.totals, needsHermesFallbackMerge, fallbackDisplay.partial],
  );
  const sessionContext = useMemo(
    () => resolveSessionContextSummary(usageQuery.data, listQuery.data?.context),
    [usageQuery.data, listQuery.data],
  );
  const pendingDelta =
    pendingEstimate && pendingEstimate.used === sessionContext?.used ? pendingEstimate.tokens : 0;
  const activeRatio = computeActiveContextRatio(sessionContext);

  const selectedRow = useMemo(() => {
    if (!selectedId) return null;
    return rowByKey.get(selectedId) ?? null;
  }, [rowByKey, selectedId]);

  const hermesSettledKeyRef = useRef<string | null>(null);
  if (
    needsHermesFallbackMerge &&
    !fallbackTimelineQuery.isFetching &&
    fallbackTimelineQuery.data !== undefined
  ) {
    hermesSettledKeyRef.current = sessionViewKey;
  }

  const isOutlineListMounted = !isSessionHiddenFromView && groupedRows.length > 0;
  scrollDriverRef.current.syncSession(sessionViewKey, isOutlineListMounted);

  const { isLoading, isScrollLoading } = computeOutlineLoadingState({
    resolvedScopeKey,
    agentId,
    query,
    needsHermesFallbackMerge,
    needsLinkedTimeline,
    listIsPending: listQuery.isPending,
    listFetchStatus: listQuery.fetchStatus,
    listIsFetching: listQuery.isFetching,
    fallbackIsPending: fallbackTimelineQuery.isPending,
    fallbackFetchStatus: fallbackTimelineQuery.fetchStatus,
    fallbackIsFetching: fallbackTimelineQuery.isFetching,
    hermesSettled: hermesSettledKeyRef.current === sessionViewKey,
  });

  const styles = useMemo(() => buildSessionNavPanelStyles(theme, layout), [theme, layout.compact]);
  const isDark = isDarkSurfaceColor(theme.colors.surface0);

  const {
    isRefreshing,
    scrollState,
    refreshOutline,
    handleOutlineScroll,
    jumpToLatest,
    toggleGroupExpanded,
    togglePreviewDrawer,
    handleRowPress,
  } = useOutlineScrollAndRefresh({
    queryClient,
    agentId,
    resolvedScopeKey,
    sessionViewKey,
    query,
    hasDocument,
    isDark,
    accentColor: theme.colors.accent,
    deepJumpTimeLimitSeconds: outlineValues.deepJumpTimeLimitSeconds,
    effectiveOpenPreviewOnRowClick,
    needsHermesFallbackMerge,
    isOutlineListMounted,
    groupedRowCount: groupedRows.length,
    isScrollLoading,
    rows,
    rawRows,
    rowIndexByRow,
    previewOpen,
    listRef,
    scrollDriverRef,
    setNotice,
    setNoticeState,
    setSelectedId,
    setHighlightedId,
    setPreviewOpen,
    setExpandedGroups,
    setPendingGroupId,
    reportSeekDiagnostic,
  });

  const rowActionsRef = useRef({
    press: handleRowPress,
    hide: (row: Row, mode: "hide" | "summarize") => hideMutation.mutate({ row, mode }),
    unhide: (row: Row) => unhideMutation.mutate(row),
    toggleGroup: toggleGroupExpanded,
    groupBatch: runGroupBatch,
  });
  rowActionsRef.current = {
    press: handleRowPress,
    hide: (row: Row, mode: "hide" | "summarize") => hideMutation.mutate({ row, mode }),
    unhide: (row: Row) => unhideMutation.mutate(row),
    toggleGroup: toggleGroupExpanded,
    groupBatch: runGroupBatch,
  };
  const onPressRow = useCallback((row: Row) => {
    void rowActionsRef.current.press(row);
  }, []);
  const onHideRow = useCallback((row: Row, mode: "hide" | "summarize") => {
    rowActionsRef.current.hide(row, mode);
  }, []);
  const onUnhideRow = useCallback((row: Row) => {
    rowActionsRef.current.unhide(row);
  }, []);
  const onToggleGroup = useCallback((groupId: string, currentlyExpanded: boolean) => {
    rowActionsRef.current.toggleGroup(groupId, currentlyExpanded);
  }, []);
  const onGroupBatch = useCallback(
    (group: OutlineRow & { type: "group" }, action: "hide" | "summarize" | "unhide") => {
      void rowActionsRef.current.groupBatch(group, action);
    },
    [],
  );

  const activeRowKey = previewOpen ? selectedId : highlightedId;
  // Both individual rows and group headers follow activeRowKey (1.5s auto-clear unless Preview is open).
  const selectedGroupId = activeRowKey ? (groupIdByChildKey.get(activeRowKey) ?? null) : null;

  const { isResolvingSession, runtimeError, capabilityMessage, capNotice, pausedNotice } =
    computePanelNotices({
      effectiveFollowVisible,
      followResolved,
      followSwitching,
      followUncertain,
      inView,
      agentId,
      agentProvider: agent?.provider,
      resolvedScopeKey,
      scopesIsPending: scopesQuery.isPending,
      listIsPending: listQuery.isPending,
      listError: listQuery.error,
      scopesError: scopesQuery.error,
      capabilities,
      query,
      rawRowCount: rawRows.length,
      groupedRowCount: groupedRows.length,
      recordsCapped: listQuery.data?.records_capped === true,
      notice,
      listData: listQuery.data,
    });
  const noticeBar = (
    <NoticeBar
      styles={styles}
      notice={notice}
      capabilityMessage={capabilityMessage}
      capNotice={capNotice}
      pausedNotice={pausedNotice}
      noticeDetail={noticeDetail}
    />
  );

  const settingsButton = (
    <SessionNavSettingsButton
      styles={styles}
      iconColor={theme.colors.foregroundMuted}
      onOpenSettings={onOpenSettings}
    />
  );

  if (isSessionHiddenFromView) {
    return isResolvingSession ? (
      <FollowResolvingScreen
        styles={styles}
        settingsButton={settingsButton}
        followSwitching={followSwitching}
      />
    ) : followUncertain ? (
      <FollowUncertainScreen
        styles={styles}
        theme={theme}
        noticeBar={noticeBar}
        settingsButton={settingsButton}
        onRetry={() => retryFollowRef.current?.()}
      />
    ) : (
      <NoSessionScreen
        styles={styles}
        theme={theme}
        noticeBar={noticeBar}
        settingsButton={settingsButton}
        navigation={navigation}
        agentId={params.agentId}
      />
    );
  }

  if (!isLoading && rawRows.length === 0) {
    return (
      <View style={styles.screen}>
        {noticeBar}
        <OutlineEmptyState
          theme={theme}
          styles={styles}
          agentLabel={agent?.title ?? agentId.slice(0, 8)}
          error={runtimeError ?? null}
          statusMessage={fallbackOlderMessage}
          isRefreshing={isRefreshing}
          onRefresh={() => void refreshOutline()}
          settingsButton={settingsButton}
        />
      </View>
    );
  }

  return (
    <View style={styles.screen}>
      {/* 1. Header: Clean title, search toggle, popout */}
      <PanelHeader
        styles={styles}
        agentLabel={agent?.title ?? agentId.slice(0, 8)}
        actions={
          <OutlineToolbarActions
            styles={styles}
            searchOpen={searchOpen}
            hasQuery={!!tabState.query}
            isRefreshing={isRefreshing}
            settingsButton={settingsButton}
            onToggleSearch={() => {
              if (searchOpen && tabState.query) {
                setTabState({ ...tabState, query: "" });
              }
              setSearchOpen(!searchOpen);
            }}
            onJumpToLatest={jumpToLatest}
            onRefresh={() => void refreshOutline()}
          />
        }
      />

      {/* Search Input when searchOpen */}
      {searchOpen ? (
        <OutlineSearchBar
          styles={styles}
          placeholderTextColor={theme.colors.foregroundMuted}
          value={tabState.query}
          onChangeText={(text) => setTabState({ ...tabState, query: text })}
        />
      ) : null}

      {noticeBar}
      {listQuery.isError ? <Text style={styles.errorText}>List failed — retrying.</Text> : null}
      {fallbackOlderMessage ? (
        <Text accessibilityRole="text" style={styles.errorText}>{fallbackOlderMessage}</Text>
      ) : null}

      {/* 2. Main Timeline Tree List */}
      <OutlineTimelineList
        styles={styles}
        theme={theme}
        compact={layout.compact}
        hasDocument={hasDocument}
        sessionViewKey={sessionViewKey}
        resolvedScopeKey={resolvedScopeKey}
        agentId={agentId}
        query={query}
        fallbackNeeded={needsHermesFallbackMerge || needsLinkedTimeline}
        listQueryState={{ isPending: listQuery.isPending, fetchStatus: listQuery.fetchStatus }}
        fallbackQueryState={{
          isPending: fallbackTimelineQuery.isPending,
          fetchStatus: fallbackTimelineQuery.fetchStatus,
        }}
        fallbackOlderStatus={fallbackOlderStatus}
        groupedRows={groupedRows}
        selectedGroupId={selectedGroupId}
        activeRowKey={activeRowKey}
        expandedGroups={expandedGroups}
        pendingGroupId={pendingGroupId}
        capabilities={capabilities}
        lastActionByItem={lastActionByItem}
        listRef={listRef}
        scrollDriverRef={scrollDriverRef}
        scrollState={scrollState}
        handleOutlineScroll={handleOutlineScroll}
        onPressRow={onPressRow}
        onToggleGroup={onToggleGroup}
        onHideRow={onHideRow}
        onUnhideRow={onUnhideRow}
        onGroupBatch={onGroupBatch}
      />

      {/* 3. Context Window Gauge Bar */}
      <UsageFooter
        styles={styles}
        compact={layout.compact}
        sessionContext={sessionContext}
        activeRatio={activeRatio}
        pendingDelta={pendingDelta}
        entriesCountLabel={entriesCountLabel}
      />

      <PreviewDrawer row={selectedRow} open={previewOpen} onToggle={togglePreviewDrawer} theme={theme} />

      <DbErrorOverlay
        styles={styles}
        theme={theme}
        visible={dbErrorOpen}
        canMutateSession={canMutateSession}
        onDismiss={() => setDbErrorOpen(false)}
        onAbort={async () => {
          if (!isMutationAllowedNow() || !scopeKey) return;
          await dbChoice({ scope_key: scopeKey, choice: "abort_request" });
          setNotice("DB error: aborted.");
          setDbErrorOpen(false);
        }}
        onSendOriginal={async () => {
          if (!isMutationAllowedNow() || !scopeKey) return;
          await dbChoice({ scope_key: scopeKey, choice: "send_original" });
          setNotice("DB error: showing originals once.");
          setDbErrorOpen(false);
          void invalidate();
        }}
      />
    </View>
  );
}

function PanelHeader({
  styles,
  agentLabel,
  actions,
}: {
  styles: any;
  agentLabel?: string | null;
  actions?: ReactNode;
}) {
  return (
    <View style={styles.header}>
      <View style={styles.headerLeft}>
        <Text style={styles.headerTitle}>Outline</Text>
        {agentLabel ? (
          <Text style={styles.headerAgent} numberOfLines={1}>
            · {agentLabel}
          </Text>
        ) : null}
      </View>
      <View style={styles.headerRight}>{actions}</View>
    </View>
  );
}

function NoticeBar({
  styles,
  notice,
  capabilityMessage,
  capNotice,
  pausedNotice,
  noticeDetail,
}: {
  styles: any;
  notice: string | null;
  capabilityMessage: string | null;
  capNotice: string | null;
  pausedNotice: string | null;
  noticeDetail: string | null;
}) {
  if (!notice && !capabilityMessage && !capNotice && !pausedNotice) return null;
  return (
    <View accessibilityRole="alert" style={styles.noticeBar}>
      {pausedNotice ? <Text style={styles.noticeText}>{pausedNotice}</Text> : null}
      {notice || capabilityMessage || capNotice ? (
        <Text style={styles.noticeText}>{notice ?? capabilityMessage ?? capNotice}</Text>
      ) : null}
      {notice && noticeDetail ? <Text style={styles.noticeDetailText}>{noticeDetail}</Text> : null}
    </View>
  );
}

function FollowResolvingScreen({
  styles,
  settingsButton,
  followSwitching,
}: {
  styles: any;
  settingsButton: ReactNode;
  followSwitching: boolean;
}) {
  return (
    <View style={styles.screen}>
      <PanelHeader styles={styles} actions={settingsButton} />
      <View style={[styles.list, styles.emptyContainer]}>
        <Text style={styles.emptyText}>
          {followSwitching ? "Switching session…" : "Loading outline…"}
        </Text>
      </View>
    </View>
  );
}

function FollowUncertainScreen({
  styles,
  theme,
  noticeBar,
  settingsButton,
  onRetry,
}: {
  styles: any;
  theme: PluginAgentPanelProps["theme"];
  noticeBar: ReactNode;
  settingsButton: ReactNode;
  onRetry: () => void;
}) {
  return (
    <View style={styles.screen}>
      {noticeBar}
      <PanelHeader styles={styles} actions={settingsButton} />
      <View style={{ flex: 1, justifyContent: "center", alignItems: "center", padding: 24, gap: 10 }}>
        <Text style={{ fontSize: 13, color: theme.colors.foregroundMuted, fontWeight: "600" }}>
          Unable to confirm visible session
        </Text>
        <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted, textAlign: "center", lineHeight: 16 }}>
          History fetch failed while matching the visible chat. Context actions are paused to prevent editing another session.
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Retry session match"
          style={styles.actionBtnPrimary}
          onPress={onRetry}
        >
          <Text style={styles.actionBtnPrimaryText}>Retry</Text>
        </Pressable>
      </View>
    </View>
  );
}

function NoSessionScreen({
  styles,
  theme,
  noticeBar,
  settingsButton,
  navigation,
  agentId,
}: {
  styles: any;
  theme: PluginAgentPanelProps["theme"];
  noticeBar: ReactNode;
  settingsButton: ReactNode;
  navigation: PluginAgentPanelProps["navigation"];
  agentId: string;
}) {
  return (
    <View style={styles.screen}>
      {noticeBar}
      <PanelHeader styles={styles} actions={settingsButton} />
      <View style={{ flex: 1, justifyContent: "center", alignItems: "center", padding: 24, gap: 8 }}>
        <Text style={{ fontSize: 13, color: theme.colors.foregroundMuted, fontWeight: "600" }}>
          No session in view
        </Text>
        <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted, textAlign: "center", lineHeight: 16 }}>
          Open a session to see its outline. The outline follows the session shown in the chat.
        </Text>
        {navigation && agentId ? (
          <Pressable accessibilityRole="button" onPress={() => navigation.openAgent({ agentId })}>
            <Text style={{ fontSize: 11, color: theme.colors.foreground, textDecorationLine: "underline" }}>
              Open this panel's session
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

function UsageFooter({
  styles,
  compact,
  sessionContext,
  activeRatio,
  pendingDelta,
  entriesCountLabel,
}: {
  styles: any;
  compact: boolean;
  sessionContext: { used: number; max: number | null } | null;
  activeRatio: number;
  pendingDelta: number;
  entriesCountLabel: string;
}) {
  return (
    <View style={styles.usageFooter}>
      <View style={styles.gaugeTrack}>
        <View style={[styles.gaugeFill, { width: `${Math.round(activeRatio * 100)}%` }]} />
      </View>
      <View style={styles.usageLabelRow}>
        <Text style={styles.usageLabel} numberOfLines={1}>
          {sessionContext
            ? `context ${fmtTokenCount(sessionContext.used)}${
                sessionContext.max ? ` / ${fmtTokenCount(sessionContext.max)}` : ""
              } tokens${
                sessionContext.max ? ` (${(activeRatio * 100).toFixed(compact ? 0 : 1)}%)` : ""
              }${pendingDelta ? ` · next ≈ ${pendingDelta < 0 ? "−" : "+"}${fmtTokenCount(Math.abs(pendingDelta))}` : ""}`
            : "context — tokens"}
        </Text>
        <Text style={[styles.usageLabel, { textAlign: "right" }]} numberOfLines={1}>
          {entriesCountLabel}
        </Text>
      </View>
    </View>
  );
}

function DbErrorOverlay({
  styles,
  theme,
  visible,
  canMutateSession,
  onDismiss,
  onAbort,
  onSendOriginal,
}: {
  styles: any;
  theme: PluginAgentPanelProps["theme"];
  visible: boolean;
  canMutateSession: boolean;
  onDismiss: () => void;
  onAbort: () => Promise<void>;
  onSendOriginal: () => Promise<void>;
}) {
  if (!visible || !canMutateSession) return null;
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Dismiss database error dialog"
        style={styles.backdrop}
        onPress={onDismiss}
      />
      <View style={styles.overlayContainer} pointerEvents="box-none">
        <View style={styles.modalCard}>
          <Text style={styles.headerTitle}>Database error</Text>
          <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
            Choose how to proceed.
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Abort request"
            style={styles.actionBtnPrimary}
            onPress={() => void onAbort()}
          >
            <Text style={styles.actionBtnPrimaryText}>Abort request</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Send original"
            style={styles.actionBtnSecondary}
            onPress={() => void onSendOriginal()}
          >
            <Text style={styles.actionBtnSecondaryText}>Send original</Text>
          </Pressable>
        </View>
      </View>
    </>
  );
}

function buildSessionNavPanelStyles(
  theme: PluginAgentPanelProps["theme"],
  layout: { compact: boolean },
) {
  const pad = layout.compact ? 6 : 10;
  return {
    screen: { flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0, minWidth: 0, overflow: "hidden" as const },
    // 1. Outline Header (Responsive, clean, no manage button)
    header: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      justifyContent: "space-between" as const,
      paddingHorizontal: pad,
      paddingVertical: layout.compact ? 6 : 8,
      borderBottomWidth: 1,
      borderColor: theme.colors.border,
      minWidth: 0,
      overflow: "hidden" as const,
    },
    headerLeft: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 6,
      flex: 1,
      minWidth: 0,
      overflow: "hidden" as const,
    },
    headerTitle: {
      color: theme.colors.foreground,
      fontSize: layout.compact ? 12 : 13,
      fontWeight: "700" as const,
      flexShrink: 0,
    },
    headerAgent: {
      color: theme.colors.foregroundMuted,
      fontSize: layout.compact ? 11 : 12,
      flex: 1,
      minWidth: 0,
    },
    headerRight: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: layout.compact ? 4 : 6,
      flexShrink: 0,
    },
    iconBtn: {
      width: layout.compact ? 24 : 26,
      height: layout.compact ? 24 : 26,
      borderRadius: 4,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
      alignItems: "center" as const,
      justifyContent: "center" as const,
    },
    iconBtnActive: {
      borderColor: theme.colors.accent,
      backgroundColor: theme.colors.accent + "18",
    },
    iconBtnText: {
      color: theme.colors.foregroundMuted,
      fontSize: layout.compact ? 10 : 11,
      fontWeight: "700" as const,
    },
    iconBtnTextActive: {
      color: theme.colors.accent,
    },
    searchBar: {
      paddingHorizontal: pad,
      paddingVertical: 5,
      borderBottomWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1 + "33",
    },
    searchInput: {
      height: layout.compact ? 24 : 26,
      borderRadius: 4,
      backgroundColor: theme.colors.surface0,
      borderWidth: 1,
      borderColor: theme.colors.border,
      paddingHorizontal: 8,
      color: theme.colors.foreground,
      fontSize: layout.compact ? 10 : 11,
    },

    noticeBar: {
      flexShrink: 0,
      paddingHorizontal: pad,
      paddingVertical: 4,
      backgroundColor: theme.colors.surface1,
    },
    noticeText: {
      color: theme.colors.foregroundMuted,
      fontSize: 11,
    },
    noticeDetailText: {
      color: theme.colors.foregroundMuted,
      fontSize: 10,
      marginTop: 1,
    },
    errorText: {
      color: theme.colors.statusDanger,
      fontSize: 11,
      paddingHorizontal: pad,
      paddingVertical: 4,
    },

    // 2. Main Outline Timeline List (Harden flex layout against narrow widths)
    list: {
      flex: 1,
      minHeight: 0,
      position: "relative" as const,
    },
    listContent: {
      flexGrow: 1,
    },
    emptyContainer: {
      flex: 1,
      justifyContent: "center" as const,
      alignItems: "center" as const,
      paddingHorizontal: 16,
    },
    rowItem: {
      paddingVertical: layout.compact ? 5 : 6,
      paddingHorizontal: pad,
      borderBottomWidth: 1,
      borderBottomColor: theme.colors.border,
      borderLeftWidth: 3,
      borderLeftColor: "transparent",
    },
    rowItemSelected: {
      borderLeftColor: theme.colors.accent,
      backgroundColor: theme.colors.accent + "14",
    },
    rowItemHidden: {
      opacity: 0.72,
    },
    groupRowItem: {
      backgroundColor: theme.colors.surface1,
    },
    childRowItem: {
      paddingLeft: pad + (layout.compact ? 12 : 16),
      backgroundColor: theme.colors.surface1 + "80",
      borderBottomColor: theme.colors.border + "B3",
    },
    expandToggleBtn: {
      width: 14,
      height: 14,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      marginRight: 2,
    },
    expandToggleText: {
      fontSize: layout.compact ? 10 : 11,
      color: theme.colors.foregroundMuted,
      fontWeight: "700" as const,
    },
    mixedBadge: {
      paddingHorizontal: 4,
      paddingVertical: 1,
      borderRadius: 3,
      backgroundColor: theme.colors.surface1,
      borderWidth: 1,
      borderColor: theme.colors.border,
    },
    mixedBadgeText: {
      fontSize: 9,
      color: theme.colors.foregroundMuted,
    },
    rowMainLine: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      justifyContent: "space-between" as const,
      gap: 6,
      minWidth: 0,
      overflow: "hidden" as const,
    },
    rowLeftWrap: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: layout.compact ? 4 : 6,
      flex: 1,
      minWidth: 0,
      overflow: "hidden" as const,
    },
    rowRightWrap: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: layout.compact ? 4 : 6,
      flexShrink: 0,
      marginLeft: "auto" as const,
    },
    itemIcon: {
      fontSize: layout.compact ? 9 : 10,
      color: theme.colors.accent,
      flexShrink: 0,
    },
    toolNameText: {
      fontSize: layout.compact ? 11 : 12,
      fontWeight: "600" as const,
      color: theme.colors.foreground,
      flexShrink: 1,
      minWidth: 0,
    },
    callIdText: {
      fontSize: layout.compact ? 9 : 10,
      color: theme.colors.foregroundMuted,
      flexShrink: 1,
      minWidth: 0,
      maxWidth: layout.compact ? 56 : 84,
    },
    rightMetricsText: {
      fontSize: layout.compact ? 10 : 11,
      fontVariant: ["tabular-nums" as const],
      color: theme.colors.foregroundMuted,
      textAlign: "right" as const,
      flexShrink: 0,
    },
    rightMetricsHidden: {
      color: theme.colors.foregroundMuted,
    },

    // Inline Action Icon Buttons (AI FDE style)
    actionsContainer: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: layout.compact ? 2 : 4,
      flexShrink: 0,
    },
    inlineIconBtn: {
      width: layout.compact ? 20 : 22,
      height: layout.compact ? 20 : 22,
      borderRadius: 4,
      alignItems: "center" as const,
      justifyContent: "center" as const,
    },
    inlineIconBtnSlashed: {
      width: layout.compact ? 20 : 22,
      height: layout.compact ? 20 : 22,
      borderRadius: 4,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      backgroundColor: theme.colors.surface1,
    },

    // Sub-tree row for summary
    treeLineContainer: {
      borderLeftWidth: 1.5,
      borderLeftColor: theme.colors.border,
      marginLeft: layout.compact ? 2 : 4,
      paddingLeft: layout.compact ? 6 : 8,
      marginTop: 3,
      paddingBottom: 2,
      flexDirection: "row" as const,
      alignItems: "center" as const,
      justifyContent: "space-between" as const,
      gap: 6,
      minWidth: 0,
      overflow: "hidden" as const,
    },
    summarySnippet: {
      fontSize: layout.compact ? 10 : 11,
      color: theme.colors.foregroundMuted,
      flex: 1,
      minWidth: 0,
    },
    summaryHiddenSnippet: {
      fontSize: layout.compact ? 9 : 10,
      fontStyle: "italic" as const,
      color: theme.colors.foregroundMuted,
      flex: 1,
      minWidth: 0,
    },

    emptyText: {
      color: theme.colors.foregroundMuted,
      fontSize: 12,
      paddingVertical: 24,
      textAlign: "center" as const,
    },

    // 3. Context Usage Gauge Bar
    usageFooter: {
      paddingHorizontal: pad,
      paddingVertical: layout.compact ? 5 : 6,
      borderTopWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface0,
      gap: 4,
    },
    gaugeTrack: {
      height: 4,
      borderRadius: 2,
      backgroundColor: theme.colors.surface1,
      overflow: "hidden" as const,
    },
    gaugeFill: {
      height: "100%" as const,
      backgroundColor: theme.colors.accent,
      borderRadius: 2,
    },
    usageLabelRow: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      justifyContent: "space-between" as const,
      gap: 4,
      minWidth: 0,
    },
    usageLabel: {
      color: theme.colors.foregroundMuted,
      fontSize: layout.compact ? 9 : 10,
      fontVariant: ["tabular-nums" as const],
      flexShrink: 1,
    },

    actionBtnPrimary: {
      paddingHorizontal: 8,
      paddingVertical: 4,
      borderRadius: 4,
      backgroundColor: theme.colors.accent,
    },
    actionBtnPrimaryText: {
      color: theme.colors.accentForeground,
      fontSize: 11,
      fontWeight: "600" as const,
    },
    actionBtnSecondary: {
      paddingHorizontal: 8,
      paddingVertical: 4,
      borderRadius: 4,
      backgroundColor: theme.colors.surface1,
      borderWidth: 1,
      borderColor: theme.colors.border,
    },
    actionBtnSecondaryText: {
      color: theme.colors.foreground,
      fontSize: 11,
    },

    // Overlays
    overlayContainer: {
      position: "absolute" as const,
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      justifyContent: "center" as const,
      alignItems: "center" as const,
      zIndex: 20,
      padding: pad,
    },
    backdrop: {
      position: "absolute" as const,
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      backgroundColor: "rgba(0,0,0,0.72)",
      zIndex: 10,
    },
    modalCard: {
      padding: 16,
      borderRadius: 10,
      backgroundColor: theme.colors.surface0,
      gap: 10,
      width: "92%" as const,
      maxHeight: "80%" as const,
      borderWidth: 1,
      borderColor: theme.colors.border,
      zIndex: 25,
    },
  };
}
