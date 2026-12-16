import type { QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ClientJumpDiagnostic, Row } from "../shared/sessionNav";
import { cancelChatNavigation, scrollToMessageInChat } from "./chatNavigation";
import {
  fallbackTimelineRowsQueryKey,
  restartFallbackTimelineHistory,
} from "./fallbackTimelineLoader";
import {
  DEEP_JUMP_NOTICE_DETAIL,
  JUMPING_NOTICE,
  jumpFailureNotice,
} from "./jumpNotices";
import { outlineRowKey } from "./outlineGrouping";
import { outlineRefreshQueryKeys } from "./outlineRefresh";
import type { OutlineScrollDriver } from "./outlineScroll";
import { shouldOpenPreviewDrawerOnRowPress } from "./outlineSettingsHook";

export type UseOutlineScrollAndRefreshParams = {
  queryClient: QueryClient;
  agentId: string;
  resolvedScopeKey: string | null;
  sessionViewKey: string;
  query: string;
  hasDocument: boolean;
  isDark: boolean;
  accentColor: string;
  deepJumpTimeLimitSeconds: number;
  effectiveOpenPreviewOnRowClick: boolean;
  needsHermesFallbackMerge: boolean;
  isOutlineListMounted: boolean;
  groupedRowCount: number;
  isScrollLoading: boolean;
  rows: Row[];
  rawRows: Row[];
  rowIndexByRow: WeakMap<Row, number>;
  previewOpen: boolean;
  listRef: { current: any };
  scrollDriverRef: { current: OutlineScrollDriver | null };
  setNotice: (message: string | null, detail?: string | null) => void;
  setNoticeState: React.Dispatch<
    React.SetStateAction<{ message: string; detail: string | null } | null>
  >;
  setSelectedId: React.Dispatch<React.SetStateAction<string | null>>;
  setHighlightedId: React.Dispatch<React.SetStateAction<string | null>>;
  setPreviewOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setExpandedGroups: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  setPendingGroupId: React.Dispatch<React.SetStateAction<string | null>>;
  reportSeekDiagnostic: (entry: ClientJumpDiagnostic) => void;
};

export function useOutlineScrollAndRefresh({
  queryClient,
  agentId,
  resolvedScopeKey,
  sessionViewKey,
  query,
  hasDocument,
  isDark,
  accentColor,
  deepJumpTimeLimitSeconds,
  effectiveOpenPreviewOnRowClick,
  needsHermesFallbackMerge,
  isOutlineListMounted,
  groupedRowCount,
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
}: UseOutlineScrollAndRefreshParams) {
  const jumpSeqRef = useRef(0);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const scrollState = {
    sessionKey: sessionViewKey,
    mounted: isOutlineListMounted,
    rowCount: groupedRowCount,
    isLoading: isScrollLoading,
    hasSearchQuery: Boolean(query),
  };

  const refreshOutline = useCallback(async () => {
    if (isRefreshing) return;
    setIsRefreshing(true);
    try {
      cancelChatNavigation();
      setNotice(null);
      setSelectedId(null);
      setHighlightedId(null);
      setPreviewOpen(false);
      setExpandedGroups({});
      setPendingGroupId(null);
      scrollDriverRef.current?.resetTransient();
      if (agentId) {
        await restartFallbackTimelineHistory(queryClient, agentId);
        await queryClient.cancelQueries(
          { queryKey: fallbackTimelineRowsQueryKey(agentId), exact: true },
          { revert: false },
        );
      }
      await Promise.all(
        outlineRefreshQueryKeys(agentId).map((queryKey) =>
          queryClient.invalidateQueries({ queryKey }),
        ),
      );
    } finally {
      setIsRefreshing(false);
    }
  }, [
    agentId,
    isRefreshing,
    queryClient,
    scrollDriverRef,
    setExpandedGroups,
    setHighlightedId,
    setNotice,
    setPendingGroupId,
    setPreviewOpen,
    setSelectedId,
  ]);

  const handleOutlineScroll = (ev: any) => {
    scrollDriverRef.current?.handleScrollEvent(ev);
  };

  const jumpToLatest = () => {
    scrollDriverRef.current?.jumpToLatest(listRef.current, scrollState, Date.now());
  };

  const toggleGroupExpanded = (groupId: string, currentlyExpanded: boolean) => {
    scrollDriverRef.current?.prepareGroupExpand(listRef.current, currentlyExpanded);
    setExpandedGroups((prev) => ({ ...prev, [groupId]: !currentlyExpanded }));
  };

  const openPreviewDrawer = () => {
    if (!previewOpen) {
      scrollDriverRef.current?.prepareDrawerToggle(listRef.current, true);
      setPreviewOpen(true);
    }
  };

  const togglePreviewDrawer = () => {
    if (!previewOpen) {
      openPreviewDrawer();
    } else {
      scrollDriverRef.current?.prepareDrawerToggle(listRef.current, false);
      setPreviewOpen(false);
      setHighlightedId(null);
    }
  };

  useEffect(() => {
    cancelChatNavigation();
    setSelectedId(null);
    setHighlightedId(null);
    setPreviewOpen(false);
    setExpandedGroups({});
    setPendingGroupId(null);
  }, [
    sessionViewKey,
    setExpandedGroups,
    setHighlightedId,
    setPendingGroupId,
    setPreviewOpen,
    setSelectedId,
  ]);

  useEffect(
    () => () => {
      cancelChatNavigation();
      scrollDriverRef.current?.dispose();
    },
    [scrollDriverRef],
  );

  useLayoutEffect(() => {
    scrollDriverRef.current?.maybeSync(listRef.current, scrollState);
  }, [groupedRowCount, isScrollLoading, isOutlineListMounted, sessionViewKey, query]);

  const handleRowPress = async (row: Row) => {
    // Outline keys (not raw item ids): fallback rows share item_id null and
    // often an empty tool_call_id, so raw ids collide across rows.
    const rowIdx = rowIndexByRow.get(row) ?? rows.indexOf(row);
    const rowKey = outlineRowKey(row, rowIdx);
    setSelectedId(rowKey);
    const shouldOpenPreview = shouldOpenPreviewDrawerOnRowPress({
      hasDocument,
      openPreviewOnRowClick: effectiveOpenPreviewOnRowClick,
    });
    setHighlightedId((current) =>
      !previewOpen && !shouldOpenPreview && current === rowKey ? null : rowKey,
    );
    if (shouldOpenPreview) {
      openPreviewDrawer();
    }
    if (!hasDocument) {
      return;
    }
    const jumpSeq = ++jumpSeqRef.current;
    const daemonTimelineSeq =
      (!resolvedScopeKey || needsHermesFallbackMerge) &&
      typeof row.daemon_timeline_seq === "number"
        ? row.daemon_timeline_seq
        : undefined;
    void scrollToMessageInChat(row, rawRows, {
      accentColor,
      isDark,
      deepJumpTimeLimitMs: deepJumpTimeLimitSeconds * 1000,
      targetSeq: daemonTimelineSeq,
      onStart: () => setNotice(JUMPING_NOTICE),
      onDeepSeekStart: () => {
        if (jumpSeq !== jumpSeqRef.current) return;
        setNoticeState((current) =>
          current?.message === JUMPING_NOTICE
            ? { ...current, detail: DEEP_JUMP_NOTICE_DETAIL }
            : current,
        );
      },
      onNotFound: (failure) => {
        const copy = jumpFailureNotice(failure);
        setNotice(copy.message, copy.detail);
      },
      reportSeekDiagnostic,
    }).finally(() => {
      // Completion (found, failed, or cancelled) ends the progress indication;
      // a failure replaces it via onNotFound first. A superseded jump must not
      // clear the newer jump's progress notice.
      if (jumpSeq !== jumpSeqRef.current) return;
      setNoticeState((current) => (current?.message === JUMPING_NOTICE ? null : current));
    });
  };

  return {
    isRefreshing,
    scrollState,
    refreshOutline,
    handleOutlineScroll,
    jumpToLatest,
    toggleGroupExpanded,
    togglePreviewDrawer,
    handleRowPress,
  };
}
