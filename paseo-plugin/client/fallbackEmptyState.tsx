import { Text, type StyleProp, type TextStyle } from "react-native";
import { fallbackEmptyRowsMessage, type FallbackOlderStatus } from "./fallbackTimelineLoader";

export type FallbackEmptyQueryFetchState = {
  isPending: boolean;
  fetchStatus: string;
};

function panelEmptyRowsLoading({
  resolvedScopeKey,
  fallbackNeeded,
  agentId,
  listQuery,
  fallbackQuery,
}: {
  resolvedScopeKey?: string | null;
  fallbackNeeded: boolean;
  agentId: string;
  listQuery: FallbackEmptyQueryFetchState;
  fallbackQuery: FallbackEmptyQueryFetchState;
}): boolean {
  return Boolean(resolvedScopeKey)
    ? (listQuery.isPending && listQuery.fetchStatus !== "idle") ||
        (fallbackNeeded && fallbackQuery.isPending && fallbackQuery.fetchStatus !== "idle")
    : Boolean(agentId) && fallbackQuery.isPending && fallbackQuery.fetchStatus !== "idle";
}

/**
 * Computes the empty-outline copy from React Query's raw state rather than a
 * loosely maintained boolean. React Query v5 leaves disabled queries pending
 * forever, so fetchStatus is the distinction between a real first load and a
 * disabled scoped list query.
 */
export function SessionNavEmptyRowsText({
  resolvedScopeKey,
  fallbackNeeded,
  agentId,
  listQuery,
  fallbackQuery,
  hasQuery,
  olderStatus,
  style,
}: {
  resolvedScopeKey?: string | null;
  fallbackNeeded: boolean;
  agentId: string;
  listQuery: FallbackEmptyQueryFetchState;
  fallbackQuery: FallbackEmptyQueryFetchState;
  hasQuery: boolean;
  olderStatus?: FallbackOlderStatus;
  style?: StyleProp<TextStyle>;
}) {
  return (
    <Text style={style}>
      {fallbackEmptyRowsMessage({
        isLoading: panelEmptyRowsLoading({ resolvedScopeKey, fallbackNeeded, agentId, listQuery, fallbackQuery }),
        hasQuery,
        olderStatus,
      })}
    </Text>
  );
}
