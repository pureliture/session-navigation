import { CancelledError, type QueryClient } from "@tanstack/react-query";
import type { Row } from "../shared/sessionNav";
import { buildFallbackTimelineRows } from "./fallbackTimeline";
import { scopedCountLabel } from "./outlineGrouping";
import { readTimelineHistory, type TimelineHistory, type TimelineHistoryHandle } from "./timelineHistory";

export type FallbackOlderStatus = "loading" | "complete" | "incomplete" | "error";

type TimelineHistoryScanResult = TimelineHistory & {
  scan_id: string;
  scan_generation: number;
  scan_mutation_generation: number;
  observation_ready: boolean;
};

type TimelineSubscriptionLike = (() => void) & {
  ready?: Promise<void>;
  release?: () => Promise<void> | void;
};

type SubscribableTimelineHandle = TimelineHistoryHandle & {
  subscribe?: (handler: (event: any) => void) => TimelineSubscriptionLike;
};

export type FallbackTimelineSnapshot = {
  rows: Row[];
  complete: boolean;
  older_status: FallbackOlderStatus;
  refresh_error?: boolean;
  preserved_complete?: boolean;
  epoch?: string;
  scan_id?: string;
};

export function fallbackOlderStatusMessage(
  status: FallbackOlderStatus | undefined,
  options?: { complete?: boolean; hasRows?: boolean; preservedComplete?: boolean },
): string | null {
  if (status === "loading") return "Loading older activity… newest rows are shown first; older matches appear when loading finishes.";
  if (status === "error") {
    if (options?.preservedComplete) return "Older activity refresh failed — showing the last complete history.";
    if (options?.complete) return "Older activity failed to load — showing partial history.";
    if (options?.hasRows) return "Older activity failed to load — showing partial history.";
    return "Older activity failed to load.";
  }
  if (status === "incomplete") return "Older activity completeness is uncertain — showing loaded history.";
  return null;
}

export function fallbackEmptyRowsMessage({
  isLoading,
  hasQuery,
  olderStatus,
}: {
  isLoading: boolean;
  hasQuery: boolean;
  olderStatus?: FallbackOlderStatus;
}): string {
  if (hasQuery) {
    if (olderStatus === "loading") return "No matches in the newest loaded activity yet — older activity is still loading.";
    if (olderStatus === "error") return "No matches in the loaded partial history.";
    if (olderStatus === "incomplete") return "No matches in the loaded history; completeness is uncertain.";
    if (isLoading) return "Loading outline…";
    return "No rows match this filter.";
  }
  if (isLoading) return "Loading outline…";
  if (olderStatus === "loading") return "Loading older activity…";
  if (olderStatus === "error") return "No rows are available in the loaded partial history.";
  if (olderStatus === "incomplete") return "No rows are available in the loaded history; completeness is uncertain.";
  return "No activity recorded in this session yet.";
}

export function fallbackEntriesCountLabel({
  hiddenCount,
  totalHidden,
  entryCount,
  totalEntries,
  partial,
  hasServerTotals,
  savedLabel,
}: {
  hiddenCount: number;
  totalHidden: number;
  entryCount: number;
  totalEntries: number;
  partial: boolean;
  hasServerTotals: boolean;
  savedLabel: string;
}): string {
  if (hiddenCount > 0) {
    if (partial && !hasServerTotals) return `${hiddenCount} loaded hidden · saved ${savedLabel}`;
    return `${scopedCountLabel(hiddenCount, totalHidden, "hidden")} · saved ${savedLabel}`;
  }
  if (partial && !hasServerTotals) return `${entryCount} loaded entries`;
  return scopedCountLabel(entryCount, totalEntries, "entries");
}

export function fallbackTimelineRowsQueryKey(agentId: string) {
  return ["paseo-agent-timeline", agentId] as const;
}

export function fallbackTimelineHistoryQueryKey(agentId: string) {
  return ["paseo-agent-timeline-history", agentId] as const;
}

function snapshot(
  rows: Row[],
  complete: boolean,
  olderStatus: FallbackOlderStatus,
  metadata?: { epoch?: string; scanId?: string },
): FallbackTimelineSnapshot {
  return {
    rows,
    complete,
    older_status: olderStatus,
    ...(metadata?.epoch ? { epoch: metadata.epoch } : {}),
    ...(metadata?.scanId ? { scan_id: metadata.scanId } : {}),
  };
}

export type FallbackHistoryConsumer = {
  /** Return false when this consumer is hidden or otherwise should not keep a scan alive. */
  isActive?: () => boolean;
  beforePartial?: () => void;
};

const fallbackHistoryConsumers = new Map<string, Set<FallbackHistoryConsumer>>();

/**
 * Registers one visible panel independently of React Query's queryFn dedupe.
 * The agent key intentionally remains after the last unregister: an empty set
 * means "lifecycle-managed but currently no active consumer", while a missing
 * key means a direct loader caller that predates panel lifecycle registration.
 */
export function registerFallbackTimelineConsumer(
  agentId: string,
  consumer: FallbackHistoryConsumer,
): () => void {
  let consumers = fallbackHistoryConsumers.get(agentId);
  if (!consumers) {
    consumers = new Set();
    fallbackHistoryConsumers.set(agentId, consumers);
  }
  consumers.add(consumer);
  return () => {
    consumers.delete(consumer);
  };
}

function consumerActive(consumer: FallbackHistoryConsumer): boolean {
  return consumer.isActive?.() !== false;
}

function hasActiveFallbackHistoryConsumer(agentId: string): boolean {
  const consumers = fallbackHistoryConsumers.get(agentId);
  if (!consumers) return true;
  for (const consumer of consumers) {
    if (consumerActive(consumer)) return true;
  }
  return false;
}

function notifyFallbackBeforePartial(agentId: string): void {
  for (const consumer of fallbackHistoryConsumers.get(agentId) ?? []) {
    if (consumerActive(consumer)) consumer.beforePartial?.();
  }
}

let nextFallbackScanId = 0;
function newFallbackScanId(): string {
  nextFallbackScanId += 1;
  return `fallback-scan-${nextFallbackScanId}`;
}

const fallbackScanGenerations = new Map<string, number>();
function fallbackScanGeneration(agentId: string): number {
  return fallbackScanGenerations.get(agentId) ?? 0;
}

function advanceFallbackScanGeneration(agentId: string): void {
  fallbackScanGenerations.set(agentId, fallbackScanGeneration(agentId) + 1);
}

const fallbackTimelineMutationGenerations = new Map<string, number>();
function fallbackTimelineMutationGeneration(agentId: string): number {
  return fallbackTimelineMutationGenerations.get(agentId) ?? 0;
}

function advanceFallbackTimelineMutationGeneration(agentId: string): void {
  fallbackTimelineMutationGenerations.set(agentId, fallbackTimelineMutationGeneration(agentId) + 1);
}

function timelineInvalidationEventType(event: unknown): "rewind" | "replacement" | "subscription_restored" | null {
  if (!event || typeof event !== "object") return null;
  const value = (event as { event?: unknown }).event;
  if (!value || typeof value !== "object") return null;
  const type = (value as { type?: unknown }).type;
  return type === "rewind" || type === "replacement" || type === "subscription_restored" ? type : null;
}

function timelineSubscriptionError(event: unknown): boolean {
  if (!event || typeof event !== "object") return false;
  const value = (event as { event?: unknown }).event;
  return Boolean(value && typeof value === "object" && (value as { type?: unknown }).type === "error");
}

function markFallbackSnapshotTimelineChanged(queryClient: QueryClient, agentId: string): void {
  const rowsKey = fallbackTimelineRowsQueryKey(agentId);
  const current = queryClient.getQueryData<FallbackTimelineSnapshot>(rowsKey);
  if (!current || (!current.complete && current.older_status === "incomplete")) return;
  queryClient.setQueryData(rowsKey, {
    ...current,
    complete: false,
    older_status: current.older_status === "error" ? "error" as const : "incomplete" as const,
  });
}


type FallbackTimelineWatcher = {
  agentId: string;
  timeline: SubscribableTimelineHandle;
  queryClients: Set<QueryClient>;
  refCount: number;
  subscription?: TimelineSubscriptionLike;
  readyPromise?: Promise<boolean>;
  failedError?: string;
  unavailable: boolean;
};

const fallbackTimelineWatchers = new Map<string, FallbackTimelineWatcher>();

function releaseTimelineSubscription(subscription: TimelineSubscriptionLike | undefined): void {
  if (!subscription) return;
  try {
    const released: unknown = subscription.release?.();
    if (released && typeof (released as { catch?: unknown }).catch === "function") {
      void (released as Promise<void>).catch(() => {});
    }
    if (!subscription.release) subscription();
  } catch {
    // Best-effort release; event invalidation must never fail because cleanup failed.
  }
}

function invalidateFallbackTimelineCaches(watcher: FallbackTimelineWatcher): void {
  for (const queryClient of watcher.queryClients) {
    markFallbackSnapshotTimelineChanged(queryClient, watcher.agentId);
    const innerKey = fallbackTimelineHistoryQueryKey(watcher.agentId);
    const rowsKey = fallbackTimelineRowsQueryKey(watcher.agentId);
    void queryClient
      .cancelQueries({ queryKey: innerKey, exact: true }, { revert: false })
      .finally(() => {
        void queryClient.invalidateQueries({ queryKey: innerKey, exact: true });
        void queryClient.invalidateQueries({ queryKey: rowsKey, exact: true });
      });
  }
}

function failFallbackTimelineWatcher(watcher: FallbackTimelineWatcher, error: unknown): void {
  if (!fallbackTimelineWatchers.has(watcher.agentId)) return;
  watcher.failedError = error instanceof Error ? error.message : String(error);
  releaseTimelineSubscription(watcher.subscription);
  watcher.subscription = undefined;
  watcher.readyPromise = undefined;
  advanceFallbackTimelineMutationGeneration(watcher.agentId);
  for (const queryClient of watcher.queryClients) {
    markFallbackSnapshotTimelineChanged(queryClient, watcher.agentId);
    void queryClient.invalidateQueries({
      queryKey: fallbackTimelineHistoryQueryKey(watcher.agentId),
      exact: true,
    });
  }
}

function startFallbackTimelineWatcher(watcher: FallbackTimelineWatcher): void {
  if (watcher.subscription || watcher.unavailable) return;
  if (typeof watcher.timeline.subscribe !== "function") {
    watcher.unavailable = true;
    return;
  }
  watcher.failedError = undefined;
  const subscription = watcher.timeline.subscribe((event) => {
    const eventAgentId = (event as { agentId?: unknown } | null)?.agentId;
    if (typeof eventAgentId === "string" && eventAgentId !== watcher.agentId) return;
    if (timelineSubscriptionError(event)) {
      failFallbackTimelineWatcher(watcher, (event as { event?: { error?: unknown } }).event?.error ?? "timeline subscription error");
      return;
    }
    if (!timelineInvalidationEventType(event)) return;
    advanceFallbackTimelineMutationGeneration(watcher.agentId);
    invalidateFallbackTimelineCaches(watcher);
  });
  watcher.subscription = subscription;
  watcher.readyPromise = Promise.resolve(subscription.ready ?? Promise.resolve())
    .then(() => true)
    .catch((error) => {
      failFallbackTimelineWatcher(watcher, error);
      return false;
    });
}

/**
 * Acquires the shared per-agent timeline observation. Scan query functions and
 * panel lifecycles both reference-count this lease, so dedupe never creates a
 * second host subscription and the final unmount releases it exactly once.
 */
export function acquireFallbackTimelineObservation(
  queryClient: QueryClient,
  agentId: string,
  timeline: SubscribableTimelineHandle,
): { ready: Promise<boolean>; unavailable: boolean; release: () => void } {
  let watcher = fallbackTimelineWatchers.get(agentId);
  if (!watcher) {
    watcher = {
      agentId,
      timeline,
      queryClients: new Set(),
      refCount: 0,
      unavailable: false,
    };
    fallbackTimelineWatchers.set(agentId, watcher);
  }
  watcher.timeline = timeline;
  watcher.refCount += 1;
  watcher.queryClients.add(queryClient);
  // A failed observation has already released itself. Restarting here keeps the
  // retry in the next consumer/scan lifecycle instead of looping in the event callback.
  let synchronousStartError: unknown;
  let synchronousStartFailed = false;
  try {
    startFallbackTimelineWatcher(watcher);
  } catch (error) {
    synchronousStartError = error;
    synchronousStartFailed = true;
    failFallbackTimelineWatcher(watcher, error);
  }
  let ready = watcher.readyPromise ?? Promise.resolve(false);
  if (synchronousStartFailed) ready = Promise.resolve(false);
  let released = false;
  return {
    ready,
    unavailable: watcher.unavailable,
    release: () => {
      if (released) return;
      released = true;
      const current = fallbackTimelineWatchers.get(agentId);
      if (!current) return;
      current.refCount -= 1;
      if (current.refCount > 0) return;
      // Once the last observer releases the subscription there is no continuous
      // evidence that the cached scan still matches the host timeline. Keep the
      // rows only as incomplete data and force subscribe -> ready -> refetch on
      // the next consumer instead of reusing complete history.
      advanceFallbackTimelineMutationGeneration(agentId);
      for (const client of current.queryClients) {
        markFallbackSnapshotTimelineChanged(client, agentId);
        void client.invalidateQueries({ queryKey: fallbackTimelineHistoryQueryKey(agentId), exact: true });
        void client.invalidateQueries({ queryKey: fallbackTimelineRowsQueryKey(agentId), exact: true });
      }
      releaseTimelineSubscription(current.subscription);
      fallbackTimelineWatchers.delete(agentId);
    },
  };
}

function rowPrependEvidence(row: Row, sameScan: boolean, sameEpoch: boolean): string | null {
  const value = row as Row & { fallback_row_key?: string | number };
  if (sameScan && value.fallback_row_key !== undefined && value.fallback_row_key !== null) {
    return `fallback:${String(value.fallback_row_key)}`;
  }
  if (!sameScan && !sameEpoch) return null;
  if (typeof row.item_id === "string" && row.item_id.length > 0) return `item:${row.item_id}`;
  if (typeof row.tool_call_id === "string" && row.tool_call_id.length > 0) return `tool:${row.tool_call_id}`;
  if ((sameScan || sameEpoch) && typeof row.timeline_index === "number") return `timeline:${row.timeline_index}`;
  return null;
}

function isPurePrepend(
  previous: FallbackTimelineSnapshot | undefined,
  next: FallbackTimelineSnapshot,
): boolean {
  if (!previous || previous.rows.length === 0 || next.rows.length <= previous.rows.length) return false;
  const sameScan = Boolean(previous.scan_id && next.scan_id && previous.scan_id === next.scan_id);
  const epochsKnown = Boolean(previous.epoch && next.epoch);
  const sameEpoch = Boolean(epochsKnown && previous.epoch === next.epoch);
  if (epochsKnown && previous.epoch !== next.epoch) return false;
  if (!sameScan && !sameEpoch) return false;
  const offset = next.rows.length - previous.rows.length;
  for (let index = 0; index < previous.rows.length; index++) {
    const before = rowPrependEvidence(previous.rows[index], sameScan, sameEpoch);
    const after = rowPrependEvidence(next.rows[offset + index], sameScan, sameEpoch);
    if (!before || !after || before !== after) return false;
  }
  return true;
}

export async function restartFallbackTimelineHistory(
  queryClient: QueryClient,
  agentId: string,
): Promise<void> {
  advanceFallbackScanGeneration(agentId);
  await queryClient.cancelQueries(
    { queryKey: fallbackTimelineHistoryQueryKey(agentId), exact: true },
    { revert: false },
  );
}

export async function loadFallbackTimelineRows({
  queryClient,
  agentId,
  timeline,
  signal,
  beforePartial,
  respectConsumers = false,
}: {
  queryClient: QueryClient;
  agentId: string;
  timeline: SubscribableTimelineHandle;
  signal?: AbortSignal;
  beforePartial?: () => void;
  respectConsumers?: boolean;
}): Promise<FallbackTimelineSnapshot> {
  const rowsKey = fallbackTimelineRowsQueryKey(agentId);
  const previousRows = queryClient.getQueryData<FallbackTimelineSnapshot>(rowsKey);
  const publishPartial = !previousRows || previousRows.rows.length === 0;
  const unregisterDirectConsumer = beforePartial
    ? registerFallbackTimelineConsumer(agentId, { beforePartial })
    : undefined;
  let consumerCancellation = false;
  const observation = acquireFallbackTimelineObservation(queryClient, agentId, timeline);
  try {
    // The public contract is subscribe -> await ready -> refetch. The lease is
    // held until after the final rows write so a scan-only caller cannot publish
    // complete rows after its observation has already ended.
    const observationReady = observation.unavailable ? false : await observation.ready;
    const history = await queryClient.fetchQuery<TimelineHistoryScanResult>({
      queryKey: fallbackTimelineHistoryQueryKey(agentId),
      staleTime: (entry) =>
        entry.state.data?.complete && entry.state.data.observation_ready ? 10_000 : 0,
      retry: false,
      queryFn: async ({ signal: historySignal }) => {
        const scanId = newFallbackScanId();
        const scanGeneration = fallbackScanGeneration(agentId);
        const scanMutationGeneration = fallbackTimelineMutationGeneration(agentId);
        const result = await readTimelineHistory(timeline, {
          allowPartial: true,
          shouldContinue: () => {
            const consumersContinue = respectConsumers
              ? hasActiveFallbackHistoryConsumer(agentId)
              : !signal?.aborted;
            if (!consumersContinue) consumerCancellation = true;
            return !historySignal.aborted &&
              scanGeneration === fallbackScanGeneration(agentId) &&
              scanMutationGeneration === fallbackTimelineMutationGeneration(agentId) &&
              consumersContinue;
          },
          onProgress: ({ entries, pageCount, epoch }) => {
            if (!publishPartial || pageCount !== 1) return;
            if (scanGeneration !== fallbackScanGeneration(agentId)) return;
            if (scanMutationGeneration !== fallbackTimelineMutationGeneration(agentId)) return;
            const partialRows = buildFallbackTimelineRows(entries);
            const visibleRows = queryClient.getQueryData<FallbackTimelineSnapshot>(rowsKey)?.rows.length ?? 0;
            if (partialRows.length > visibleRows) notifyFallbackBeforePartial(agentId);
            queryClient.setQueryData(
              rowsKey,
              snapshot(partialRows, false, "loading", { epoch, scanId }),
            );
          },
        });
        return {
          ...result,
          scan_id: scanId,
          scan_generation: scanGeneration,
          scan_mutation_generation: scanMutationGeneration,
          observation_ready: observationReady,
        };
      },
    });
    if (
      signal?.aborted ||
      history.scan_generation !== fallbackScanGeneration(agentId) ||
      history.scan_mutation_generation !== fallbackTimelineMutationGeneration(agentId) ||
      (respectConsumers && !hasActiveFallbackHistoryConsumer(agentId))
    ) {
      const current = queryClient.getQueryData<FallbackTimelineSnapshot>(rowsKey);
      const ownershipEnded = consumerCancellation || signal?.aborted === true ||
        (respectConsumers && !hasActiveFallbackHistoryConsumer(agentId));
      if (ownershipEnded) {
        if (current?.complete) return current;
        const cancelledSnapshot = current && current.rows.length > 0
          ? {
              ...current,
              complete: false,
              older_status: current.older_status === "error" ? "error" as const : "incomplete" as const,
            }
          : snapshot([], false, "incomplete");
        queryClient.setQueryData(rowsKey, cancelledSnapshot);
        return cancelledSnapshot;
      }
      return current ?? snapshot([], false, "incomplete");
    }
    const currentComplete = history.complete && observationReady && history.observation_ready === true;
    const finalSnapshot = snapshot(
      buildFallbackTimelineRows(history.entries),
      currentComplete,
      history.partial_error ? "error" : currentComplete ? "complete" : "incomplete",
      { epoch: history.epoch, scanId: history.scan_id },
    );
    const beforeFinal = queryClient.getQueryData<FallbackTimelineSnapshot>(rowsKey);
    if (isPurePrepend(beforeFinal, finalSnapshot)) notifyFallbackBeforePartial(agentId);
    queryClient.setQueryData(rowsKey, finalSnapshot);
    return finalSnapshot;
  } catch (error) {
    const current = queryClient.getQueryData<FallbackTimelineSnapshot>(rowsKey);
    if (error instanceof CancelledError) {
      const ownershipEnded = consumerCancellation || signal?.aborted === true;
      if (ownershipEnded) {
        if (current?.complete) return current;
        const cancelledSnapshot = current && current.rows.length > 0
          ? {
              ...current,
              complete: false,
              older_status: current.older_status === "error" ? "error" as const : "incomplete" as const,
            }
          : snapshot([], false, "incomplete");
        queryClient.setQueryData(rowsKey, cancelledSnapshot);
        return cancelledSnapshot;
      }
      return current ?? snapshot([], false, "incomplete");
    }
    const errorSnapshot = current && current.rows.length > 0
      ? {
          ...current,
          complete: false,
          older_status: "error" as const,
          refresh_error: true,
          preserved_complete: current.complete === true || current.preserved_complete === true,
        }
      : snapshot([], false, "error");
    queryClient.setQueryData(rowsKey, errorSnapshot);
    return errorSnapshot;
  } finally {
    observation.release();
    unregisterDirectConsumer?.();
  }
}
