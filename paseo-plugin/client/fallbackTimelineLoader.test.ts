import { expect, test } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { outlineRowKey } from "./outlineGrouping";
import {
  fallbackEmptyRowsMessage,
  fallbackEntriesCountLabel,
  fallbackOlderStatusMessage,
  fallbackTimelineRowsQueryKey,
  hasPendingFallbackRevalidation,
  loadFallbackTimelineRows,
  acquireFallbackTimelineObservation,
  registerFallbackTimelineConsumer,
  resolveFallbackTimelineDisplay,
  restartFallbackTimelineHistory,
  type FallbackTimelineDisplayState,
  type FallbackTimelineSnapshot,
} from "./fallbackTimelineLoader";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 3) {
  for (let index = 0; index < rounds; index++) await Promise.resolve();
}

function userEntry(text: string, seqStart?: number) {
  return {
    item: { type: "user_message", text },
    ...(seqStart === undefined ? {} : { seqStart }),
  };
}

function texts(snapshot: FallbackTimelineSnapshot | undefined): string[] {
  return (snapshot?.rows ?? []).map((row) => row.summary_line ?? "");
}

test("older-history loading, error, incomplete, and complete states have distinct consumer messages", () => {
  expect(fallbackOlderStatusMessage("loading")).toBe("Loading older activity… newest rows are shown first; older matches appear when loading finishes.");
  expect(fallbackOlderStatusMessage("error", { hasRows: true })).toBe("Older activity failed to load — showing partial history.");
  expect(fallbackOlderStatusMessage("error", { complete: false, hasRows: true, preservedComplete: true })).toBe("Older activity refresh failed — showing the last complete history.");
  expect(fallbackOlderStatusMessage("error", { hasRows: false })).toBe("Older activity failed to load.");
  expect(fallbackOlderStatusMessage("incomplete")).toBe("Older activity completeness is uncertain — showing loaded history.");
  expect(fallbackOlderStatusMessage("complete")).toBeNull();
  expect(fallbackOlderStatusMessage(undefined)).toBeNull();
});

test("empty and zero-match fallback messages distinguish partial loading from final absence", () => {
  expect(fallbackEmptyRowsMessage({ isLoading: false, hasQuery: true, olderStatus: "loading" }))
    .toBe("No matches in the newest loaded activity yet — older activity is still loading.");
  expect(fallbackEmptyRowsMessage({ isLoading: false, hasQuery: true, olderStatus: "incomplete" }))
    .toBe("No matches in the loaded history; completeness is uncertain.");
  expect(fallbackEmptyRowsMessage({ isLoading: false, hasQuery: true, olderStatus: "complete" }))
    .toBe("No rows match this filter.");
  expect(fallbackEmptyRowsMessage({ isLoading: false, hasQuery: false, olderStatus: "error" }))
    .toBe("No rows are available in the loaded partial history.");
  expect(fallbackEmptyRowsMessage({ isLoading: false, hasQuery: false, olderStatus: "incomplete" }))
    .toBe("No rows are available in the loaded history; completeness is uncertain.");
  expect(fallbackEmptyRowsMessage({ isLoading: false, hasQuery: false, olderStatus: "complete" }))
    .toBe("No activity recorded in this session yet.");
});

test("partial fallback count labels are explicitly loaded counts instead of fake session totals", () => {
  expect(fallbackEntriesCountLabel({
    hiddenCount: 0,
    totalHidden: 0,
    entryCount: 25,
    totalEntries: 25,
    partial: true,
    hasServerTotals: false,
    savedLabel: "0 B",
  })).toBe("25 loaded entries");
  expect(fallbackEntriesCountLabel({
    hiddenCount: 2,
    totalHidden: 2,
    entryCount: 25,
    totalEntries: 25,
    partial: true,
    hasServerTotals: false,
    savedLabel: "1 KB",
  })).toBe("2 loaded hidden · saved 1 KB");
  expect(fallbackEntriesCountLabel({
    hiddenCount: 0,
    totalHidden: 0,
    entryCount: 25,
    totalEntries: 25,
    partial: false,
    hasServerTotals: false,
    savedLabel: "0 B",
  })).toBe("25 entries");
});

test("latest fallback page is consumer-visible before older pages, then final rows are chronological", async () => {
  const client = new QueryClient();
  const older = deferred<any>();
  try {
    const timeline = readySubscribableTimeline(async (input: any): Promise<any> => input.direction === "tail"
      ? {
          entries: [userEntry("newest", 30)],
          hasOlder: true,
          startCursor: { epoch: "e", seq: 20 },
        }
      : older.promise);
    const prependNotifications: number[] = [];
    const loading = loadFallbackTimelineRows({
      queryClient: client,
      agentId: "agent-a",
      timeline,
      beforePartial: () => {
        prependNotifications.push(
          client.getQueryData<FallbackTimelineSnapshot>(fallbackTimelineRowsQueryKey("agent-a"))?.rows.length ?? 0,
        );
      },
    });
    await flushMicrotasks();

    const partial = client.getQueryData<FallbackTimelineSnapshot>(fallbackTimelineRowsQueryKey("agent-a"));
    expect(texts(partial)).toEqual(["newest"]);
    expect(partial?.complete).toBe(false);
    expect(partial?.older_status).toBe("loading");

    older.resolve({
      entries: [userEntry("older", 1), userEntry("middle", 10)],
      hasOlder: false,
      startCursor: { epoch: "e", seq: 1 },
    });
    const final = await loading;
    expect(texts(final)).toEqual(["older", "middle", "newest"]);
    expect(final.complete).toBe(true);
    expect(final.older_status).toBe("complete");
    expect(prependNotifications).toEqual([0, 1]);
  } finally {
    client.clear();
  }
});

test("older-page failure preserves loaded rows as partial and reports error rather than fake completion", async () => {
  const client = new QueryClient();
  try {
    const timeline = {
      refetch: async (input: any): Promise<any> => {
        if (input.direction === "tail") {
          return {
            entries: [userEntry("newest", 30)],
            hasOlder: true,
            startCursor: { epoch: "e", seq: 20 },
          };
        }
        throw new Error("older unavailable");
      },
    };
    const final = await loadFallbackTimelineRows({ queryClient: client, agentId: "agent-a", timeline });
    expect(texts(final)).toEqual(["newest"]);
    expect(final.complete).toBe(false);
    expect(final.older_status).toBe("error");
  } finally {
    client.clear();
  }
});

test("initial tail failure returns an empty error state without rows from another agent", async () => {
  const client = new QueryClient();
  try {
    client.setQueryData(fallbackTimelineRowsQueryKey("agent-b"), {
      rows: [{ item_id: "foreign", tool_call_id: "", status: "visible", version: 1, tokens_display: "—" } as any],
      complete: true,
      older_status: "complete",
    });
    const final = await loadFallbackTimelineRows({
      queryClient: client,
      agentId: "agent-a",
      timeline: { refetch: async (): Promise<any> => ({ entries: [], hasOlder: false, error: "offline" }) },
    });
    expect(final.rows).toEqual([]);
    expect(final.complete).toBe(false);
    expect(final.older_status).toBe("error");
    expect(client.getQueryData<FallbackTimelineSnapshot>(fallbackTimelineRowsQueryKey("agent-b"))?.rows[0]?.item_id)
      .toBe("foreign");
  } finally {
    client.clear();
  }
});

test("complete history cache is reused while a continuous observation is active", async () => {
  const client = new QueryClient();
  let calls = 0;
  const { timeline, subscription } = subscribableTimeline(async (): Promise<any> => {
    calls++;
    return { entries: [userEntry("only", 1)], hasOlder: false };
  });
  subscription.ready.resolve();
  const observation = acquireFallbackTimelineObservation(client, "agent-a", timeline);
  try {
    const first = await loadFallbackTimelineRows({ queryClient: client, agentId: "agent-a", timeline });
    const second = await loadFallbackTimelineRows({
      queryClient: client,
      agentId: "agent-a",
      timeline: { refetch: async (): Promise<any> => { throw new Error("must not refetch fresh complete cache"); } },
    });
    expect(first.complete).toBe(true);
    expect(second.complete).toBe(true);
    expect(second.older_status).toBe("complete");
    expect(texts(second)).toEqual(["only"]);
    expect(calls).toBe(1);
  } finally {
    observation.release();
    client.clear();
  }
});

test("refresh failure preserves previous complete rows without treating them as current complete evidence", async () => {
  const client = new QueryClient();
  try {
    client.setQueryData<FallbackTimelineSnapshot>(fallbackTimelineRowsQueryKey("agent-a"), {
      rows: [{
        item_id: "complete-row",
        tool_call_id: "",
        status: "visible",
        version: 1,
        tokens_display: "—",
        summary_line: "complete row",
      }],
      complete: true,
      older_status: "complete",
    });
    const final = await loadFallbackTimelineRows({
      queryClient: client,
      agentId: "agent-a",
      timeline: { refetch: async (): Promise<any> => { throw new Error("offline"); } },
    });
    expect(texts(final)).toEqual(["complete row"]);
    expect(final.complete).toBe(false);
    expect(final.older_status).toBe("error");
    expect(final.refresh_error).toBe(true);
    expect(final.preserved_complete).toBe(true);
  } finally {
    client.clear();
  }
});

test("refreshing a complete list does not shrink visible rows while newer history pages load", async () => {
  const client = new QueryClient();
  const older = deferred<any>();
  try {
    const initialTimeline = readySubscribableTimeline(
      async (): Promise<any> => ({ entries: [userEntry("old complete", 1)], hasOlder: false }),
    );
    const initial = await loadFallbackTimelineRows({ queryClient: client, agentId: "agent-a", timeline: initialTimeline });
    expect(initial.complete).toBe(true);

    client.setQueryData(["paseo-agent-timeline-history", "agent-a"], {
      entries: [],
      complete: false,
    });
    const refreshing = loadFallbackTimelineRows({
      queryClient: client,
      agentId: "agent-a",
      timeline: readySubscribableTimeline(async (input: any): Promise<any> => input.direction === "tail"
        ? {
            entries: [userEntry("newest", 30)],
            hasOlder: true,
            startCursor: { epoch: "e", seq: 20 },
          }
        : older.promise),
    });
    await flushMicrotasks();
    expect(texts(client.getQueryData(fallbackTimelineRowsQueryKey("agent-a")))).toEqual(["old complete"]);

    older.resolve({ entries: [userEntry("older", 1)], hasOlder: false });
    const refreshed = await refreshing;
    expect(texts(refreshed)).toEqual(["older", "newest"]);
    expect(refreshed.complete).toBe(true);
  } finally {
    client.clear();
  }
});

test("cancellation during the tail request leaves no partial rows and records an incomplete empty state", async () => {
  const client = new QueryClient();
  const tail = deferred<any>();
  const controller = new AbortController();
  let calls = 0;
  try {
    const loading = loadFallbackTimelineRows({
      queryClient: client,
      agentId: "agent-a",
      signal: controller.signal,
      timeline: {
        refetch: async (): Promise<any> => {
          calls++;
          return tail.promise;
        },
      },
    });
    controller.abort();
    tail.resolve({
      entries: [userEntry("newest", 30)],
      hasOlder: true,
      startCursor: { epoch: "e", seq: 20 },
    });
    const final = await loading;
    expect(final.rows).toEqual([]);
    expect(final.complete).toBe(false);
    const cancelled = client.getQueryData<FallbackTimelineSnapshot>(fallbackTimelineRowsQueryKey("agent-a"));
    expect(cancelled?.rows).toEqual([]);
    expect(cancelled?.complete).toBe(false);
    expect(cancelled?.older_status).toBe("incomplete");
    expect(calls).toBe(1);
  } finally {
    client.clear();
  }
});

test("intermediate older pages stay atomic instead of rewriting consumer rows page by page", async () => {
  const client = new QueryClient();
  const firstOlder = deferred<any>();
  const secondOlder = deferred<any>();
  const cursors: number[] = [];
  try {
    const timeline = readySubscribableTimeline(async (input: any): Promise<any> => {
      if (input.direction === "tail") {
        return {
          entries: [userEntry("newest", 30)],
          hasOlder: true,
          startCursor: { epoch: "e", seq: 20 },
        };
      }
      cursors.push(input.cursor.seq);
      return input.cursor.seq === 20 ? firstOlder.promise : secondOlder.promise;
    });
    const loading = loadFallbackTimelineRows({ queryClient: client, agentId: "agent-a", timeline });
    await flushMicrotasks();
    expect(texts(client.getQueryData(fallbackTimelineRowsQueryKey("agent-a")))).toEqual(["newest"]);

    firstOlder.resolve({
      entries: [userEntry("middle", 10)],
      hasOlder: true,
      startCursor: { epoch: "e", seq: 10 },
    });
    await flushMicrotasks();
    expect(cursors).toEqual([20, 10]);
    expect(texts(client.getQueryData(fallbackTimelineRowsQueryKey("agent-a")))).toEqual(["newest"]);

    secondOlder.resolve({
      entries: [userEntry("oldest", 1)],
      hasOlder: false,
      startCursor: { epoch: "e", seq: 1 },
    });
    const final = await loading;
    expect(texts(final)).toEqual(["oldest", "middle", "newest"]);
    expect(final.complete).toBe(true);
  } finally {
    client.clear();
  }
});

test("cancellation stops older-page chaining without converting partial rows into complete history", async () => {
  const client = new QueryClient();
  const older = deferred<any>();
  const controller = new AbortController();
  const calls: any[] = [];
  try {
    const timeline = readySubscribableTimeline(async (input: any): Promise<any> => {
      calls.push(input);
      return input.direction === "tail"
        ? {
            entries: [userEntry("newest", 30)],
            hasOlder: true,
            startCursor: { epoch: "e", seq: 20 },
          }
        : older.promise;
    });
    const loading = loadFallbackTimelineRows({
      queryClient: client,
      agentId: "agent-a",
      timeline,
      signal: controller.signal,
    });
    await flushMicrotasks();
    expect(texts(client.getQueryData(fallbackTimelineRowsQueryKey("agent-a")))).toEqual(["newest"]);

    expect(client.getQueryData<FallbackTimelineSnapshot>(fallbackTimelineRowsQueryKey("agent-a"))?.older_status).toBe("loading");
    controller.abort();
    older.resolve({ entries: [userEntry("older", 1)], hasOlder: false });
    const final = await loading;
    expect(texts(final)).toEqual(["newest"]);
    expect(final.complete).toBe(false);
    expect(final.older_status).toBe("incomplete");
    expect(client.getQueryData<FallbackTimelineSnapshot>(fallbackTimelineRowsQueryKey("agent-a"))?.older_status).toBe("incomplete");
    expect(calls).toHaveLength(2);

    const reactivated = await loadFallbackTimelineRows({ queryClient: client, agentId: "agent-a", timeline });
    expect(texts(reactivated)).toEqual(["older", "newest"]);
    expect(reactivated.complete).toBe(true);
    expect(reactivated.older_status).toBe("complete");
  } finally {
    client.clear();
  }
});

test("hidden or unmounted lifecycle consumers do not cancel or receive callbacks for the visible consumer", async () => {
  const client = new QueryClient();
  const tail = deferred<any>();
  const older = deferred<any>();
  const calls: any[] = [];
  let hiddenActive = true;
  let hiddenBefores = 0;
  let visibleBefores = 0;
  const unregisterHidden = registerFallbackTimelineConsumer("agent-lifecycle", {
    isActive: () => hiddenActive,
    beforePartial: () => hiddenBefores++,
  });
  const unregisterVisible = registerFallbackTimelineConsumer("agent-lifecycle", {
    isActive: () => true,
    beforePartial: () => visibleBefores++,
  });
  try {
    const timeline = readySubscribableTimeline(async (input: any): Promise<any> => {
      calls.push(input);
      return input.direction === "tail" ? tail.promise : older.promise;
    });
    const hiddenLoad = loadFallbackTimelineRows({
      queryClient: client,
      agentId: "agent-lifecycle",
      timeline,
      respectConsumers: true,
    });
    const visibleLoad = loadFallbackTimelineRows({
      queryClient: client,
      agentId: "agent-lifecycle",
      timeline,
      respectConsumers: true,
    });
    hiddenActive = false;
    unregisterHidden();
    tail.resolve({
      entries: [userEntry("newest", 30)],
      hasOlder: true,
      startCursor: { epoch: "e", seq: 20 },
    });
    await flushMicrotasks(6);
    expect(calls).toHaveLength(2);
    expect(hiddenBefores).toBe(0);
    expect(visibleBefores).toBe(1);

    older.resolve({
      entries: [userEntry("older", 1)],
      hasOlder: false,
      startCursor: { epoch: "e", seq: 1 },
    });
    const [, visibleResult] = await Promise.all([hiddenLoad, visibleLoad]);
    expect(visibleResult.complete).toBe(true);
    expect(texts(client.getQueryData(fallbackTimelineRowsQueryKey("agent-lifecycle")))).toEqual(["older", "newest"]);
    expect(visibleBefores).toBe(2);
    expect(hiddenBefores).toBe(0);
  } finally {
    unregisterHidden();
    unregisterVisible();
    client.clear();
  }
});

test("scanning stops when every lifecycle-managed consumer is hidden or unmounted", async () => {
  const client = new QueryClient();
  const tail = deferred<any>();
  const calls: any[] = [];
  let active = true;
  const unregister = registerFallbackTimelineConsumer("agent-all-hidden", {
    isActive: () => active,
  });
  try {
    const loading = loadFallbackTimelineRows({
      queryClient: client,
      agentId: "agent-all-hidden",
      respectConsumers: true,
      timeline: {
        refetch: async (input: any): Promise<any> => {
          calls.push(input);
          if (input.direction !== "tail") throw new Error("must not request an older page");
          return tail.promise;
        },
      },
    });
    active = false;
    tail.resolve({
      entries: [userEntry("newest", 30)],
      hasOlder: true,
      startCursor: { epoch: "e", seq: 20 },
    });
    const final = await loading;
    expect(final.rows).toEqual([]);
    const cancelled = client.getQueryData<FallbackTimelineSnapshot>(fallbackTimelineRowsQueryKey("agent-all-hidden"));
    expect(cancelled?.rows).toEqual([]);
    expect(cancelled?.complete).toBe(false);
    expect(cancelled?.older_status).toBe("incomplete");
    expect(calls).toHaveLength(1);
  } finally {
    unregister();
    client.clear();
  }
});

test("concurrent loaders for the same agent share one timeline history fetch", async () => {
  const client = new QueryClient();
  const tail = deferred<any>();
  const directions: string[] = [];
  try {
    const timeline = readySubscribableTimeline(async (input: any): Promise<any> => {
      directions.push(input.direction);
      if (input.direction === "tail") return tail.promise;
      return { entries: [userEntry("older", 1)], hasOlder: false };
    });
    const first = loadFallbackTimelineRows({ queryClient: client, agentId: "agent-a", timeline });
    const second = loadFallbackTimelineRows({ queryClient: client, agentId: "agent-a", timeline });
    tail.resolve({
      entries: [userEntry("newest", 30)],
      hasOlder: true,
      startCursor: { epoch: "e", seq: 20 },
    });
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.complete).toBe(true);
    expect(secondResult.complete).toBe(true);
    expect(directions).toEqual(["tail", "before"]);
    expect(texts(firstResult)).toEqual(["older", "newest"]);
    expect(texts(secondResult)).toEqual(["older", "newest"]);
  } finally {
    client.clear();
  }
});

test("session switching keeps progressive rows and failures isolated by agent cache key", async () => {
  const client = new QueryClient();
  const olderA = deferred<any>();
  try {
    const loadingA = loadFallbackTimelineRows({
      queryClient: client,
      agentId: "agent-a",
      timeline: {
        refetch: async (input: any): Promise<any> => input.direction === "tail"
          ? {
              entries: [userEntry("a newest", 30)],
              hasOlder: true,
              startCursor: { epoch: "e", seq: 20 },
            }
          : olderA.promise,
      },
    });
    const resultB = await loadFallbackTimelineRows({
      queryClient: client,
      agentId: "agent-b",
      timeline: {
        refetch: async (): Promise<any> => ({ entries: [userEntry("b only", 1)], hasOlder: false }),
      },
    });
    await flushMicrotasks();
    expect(texts(client.getQueryData(fallbackTimelineRowsQueryKey("agent-a")))).toEqual(["a newest"]);
    expect(texts(resultB)).toEqual(["b only"]);

    olderA.resolve({ entries: [userEntry("a older", 1)], hasOlder: false });
    const resultA = await loadingA;
    expect(texts(resultA)).toEqual(["a older", "a newest"]);
    expect(texts(client.getQueryData(fallbackTimelineRowsQueryKey("agent-b")))).toEqual(["b only"]);
    expect(texts(resultB)).toEqual(["b only"]);
  } finally {
    client.clear();
  }
});

test("identityless fallback rows keep the same consumer key when older pages are prepended", async () => {
  const client = new QueryClient();
  const older = deferred<any>();
  try {
    const timeline = {
      refetch: async (input: any): Promise<any> => input.direction === "tail"
        ? {
            entries: [userEntry("identityless newest")],
            hasOlder: true,
            startCursor: { epoch: "e", seq: 20 },
          }
        : older.promise,
    };
    const loading = loadFallbackTimelineRows({ queryClient: client, agentId: "agent-a", timeline });
    await flushMicrotasks();
    const partial = client.getQueryData<FallbackTimelineSnapshot>(fallbackTimelineRowsQueryKey("agent-a"));
    const partialKey = partial?.rows[0] ? outlineRowKey(partial.rows[0], 0) : undefined;
    expect(partialKey).toMatch(/^fallback-entry:/);

    older.resolve({ entries: [userEntry("identityless older")], hasOlder: false });
    const final = await loading;
    const finalKey = final.rows[1] ? outlineRowKey(final.rows[1], 1) : undefined;
    expect(finalKey).toBe(partialKey);
    expect(final.rows.map((row) => row.summary_line)).toEqual(["identityless older", "identityless newest"]);
  } finally {
    client.clear();
  }
});

test("retrying an explicitly partial error does not transiently shrink preserved rows to the new tail", async () => {
  const client = new QueryClient();
  const key = fallbackTimelineRowsQueryKey("agent-a");
  try {
    client.setQueryData(key, {
      rows: [1, 2, 3, 4, 5].map((n) => ({ item_id: `old-${n}`, tool_call_id: "", status: "visible", version: 1, tokens_display: "—", summary_line: `old-${n}` } as any)),
      complete: false,
      older_status: "error",
    });
    client.setQueryData(["paseo-agent-timeline-history", "agent-a"], { entries: [], complete: false });
    const loading = loadFallbackTimelineRows({
      queryClient: client,
      agentId: "agent-a",
      timeline: readySubscribableTimeline(async (input: any): Promise<any> => input.direction === "tail"
        ? { entries: [userEntry("newest", 30)], hasOlder: true, startCursor: { epoch: "e", seq: 20 } }
        : { entries: [userEntry("older", 1)], hasOlder: false, startCursor: { epoch: "e", seq: 1 } }),
    });
    await flushMicrotasks();
    expect(client.getQueryData<FallbackTimelineSnapshot>(key)?.rows).toHaveLength(5);
    const final = await loading;
    expect(texts(final)).toEqual(["older", "newest"]);
    expect(final.complete).toBe(true);
  } finally {
    client.clear();
  }
});

test("completed retry prepending older rows notifies visible consumers before the final atomic write", async () => {
  const client = new QueryClient();
  const key = fallbackTimelineRowsQueryKey("agent-retry-prepend");
  let beforeWrites = 0;
  try {
    client.setQueryData(key, {
      rows: [{ item_id: "", tool_call_id: "", status: "visible", version: 1, tokens_display: "—", summary_line: "newest", timeline_index: 30 } as any],
      complete: false,
      older_status: "error",
      epoch: "e",
      scan_id: "previous-scan",
    });
    client.setQueryData(["paseo-agent-timeline-history", "agent-retry-prepend"], { entries: [], complete: false });
    const final = await loadFallbackTimelineRows({
      queryClient: client,
      agentId: "agent-retry-prepend",
      beforePartial: () => beforeWrites++,
      timeline: { refetch: async (input: any): Promise<any> => input.direction === "tail"
        ? { entries: [userEntry("newest", 30)], hasOlder: true, startCursor: { epoch: "e", seq: 20 } }
        : {
            entries: [userEntry("older", 1), userEntry("middle", 10)],
            hasOlder: false,
            startCursor: { epoch: "e", seq: 1 },
          } },
    });
    expect(texts(final)).toEqual(["older", "middle", "newest"]);
    expect(beforeWrites).toBe(1);
  } finally {
    client.clear();
  }
});

test("append-only completion is not mistaken for a prepend", async () => {
  const client = new QueryClient();
  const key = fallbackTimelineRowsQueryKey("agent-append-only");
  let beforeWrites = 0;
  try {
    client.setQueryData(key, {
      rows: [{ item_id: "", tool_call_id: "", status: "visible", version: 1, tokens_display: "—", summary_line: "older", timeline_index: 1 } as any],
      complete: false,
      older_status: "error",
      epoch: "e",
      scan_id: "previous-scan",
    });
    client.setQueryData(["paseo-agent-timeline-history", "agent-append-only"], { entries: [], complete: false });
    const final = await loadFallbackTimelineRows({
      queryClient: client,
      agentId: "agent-append-only",
      beforePartial: () => beforeWrites++,
      timeline: { refetch: async (): Promise<any> => ({
        entries: [userEntry("older", 1), userEntry("newest", 30)],
        hasOlder: false,
        startCursor: { epoch: "e", seq: 1 },
      }) },
    });
    expect(texts(final)).toEqual(["older", "newest"]);
    expect(beforeWrites).toBe(0);
  } finally {
    client.clear();
  }
});

test("epoch replacement is not treated as a same-snapshot prepend", async () => {
  const client = new QueryClient();
  const key = fallbackTimelineRowsQueryKey("agent-epoch-replacement");
  let beforeWrites = 0;
  try {
    client.setQueryData(key, {
      rows: [{ item_id: "", tool_call_id: "", status: "visible", version: 1, tokens_display: "—", summary_line: "newest", timeline_index: 30 } as any],
      complete: false,
      older_status: "error",
      epoch: "old-epoch",
      scan_id: "previous-scan",
    });
    client.setQueryData(["paseo-agent-timeline-history", "agent-epoch-replacement"], { entries: [], complete: false });
    const final = await loadFallbackTimelineRows({
      queryClient: client,
      agentId: "agent-epoch-replacement",
      beforePartial: () => beforeWrites++,
      timeline: { refetch: async (input: any): Promise<any> => input.direction === "tail"
        ? { entries: [userEntry("newest", 30)], hasOlder: true, startCursor: { epoch: "new-epoch", seq: 20 } }
        : {
            entries: [userEntry("older", 1), userEntry("middle", 10)],
            hasOlder: false,
            startCursor: { epoch: "new-epoch", seq: 1 },
          } },
    });
    expect(texts(final)).toEqual(["older", "middle", "newest"]);
    expect(beforeWrites).toBe(0);
  } finally {
    client.clear();
  }
});

test("manual restart discards an in-flight scan and a late stale result cannot overwrite the new scan", async () => {
  const client = new QueryClient();
  const oldTail = deferred<any>();
  const key = fallbackTimelineRowsQueryKey("agent-restart");
  let scan = 0;
  try {
    const timeline = readySubscribableTimeline(async (input: any): Promise<any> => {
      if (input.direction !== "tail") {
        return { entries: [], hasOlder: false, startCursor: input.cursor };
      }
      scan++;
      if (scan === 1) return oldTail.promise;
      return {
        entries: [userEntry("fresh", 30)],
        hasOlder: false,
        startCursor: { epoch: "new", seq: 30 },
      };
    });
    client.setQueryData(["paseo-agent-timeline-history", "agent-restart"], {
      entries: [{ item: { type: "user_message", text: "cached" }, seqStart: 1 }],
      complete: true,
      epoch: "cached",
      scan_id: "cached-scan",
      scan_generation: 0,
    });
    await client.invalidateQueries({ queryKey: ["paseo-agent-timeline-history", "agent-restart"], exact: true });
    const oldLoad = loadFallbackTimelineRows({ queryClient: client, agentId: "agent-restart", timeline });
    await flushMicrotasks();
    expect(scan).toBe(1);

    await restartFallbackTimelineHistory(client, "agent-restart");
    const newLoad = loadFallbackTimelineRows({ queryClient: client, agentId: "agent-restart", timeline });
    await flushMicrotasks();
    expect(scan).toBe(2);
    const fresh = await newLoad;
    expect(texts(fresh)).toEqual(["fresh"]);
    expect(fresh.complete).toBe(true);

    oldTail.resolve({
      entries: [userEntry("stale", 30)],
      hasOlder: true,
      startCursor: { epoch: "old", seq: 20 },
    });
    await oldLoad;
    expect(texts(client.getQueryData<FallbackTimelineSnapshot>(key))).toEqual(["fresh"]);
    expect(client.getQueryData<FallbackTimelineSnapshot>(key)?.complete).toBe(false);
    expect(client.getQueryData<FallbackTimelineSnapshot>(key)?.older_status).toBe("incomplete");
  } finally {
    client.clear();
  }
});

function fakeTimelineSubscription() {
  const ready = deferred<void>();
  let handler: ((event: any) => void) | undefined;
  let subscribeCount = 0;
  let releaseCount = 0;
  let released = false;
  const callable: any = () => {};
  callable.ready = ready.promise;
  callable.release = () => {
    released = true;
    releaseCount++;
    return Promise.resolve();
  };
  return {
    ready,
    emit: (event: any) => {
      if (!released) handler?.(event);
    },
    counts: () => ({ subscribeCount, releaseCount }),
    subscribe: (nextHandler: (event: any) => void) => {
      subscribeCount++;
      released = false;
      handler = nextHandler;
      return callable;
    },
  };
}

function subscribableTimeline(refetch: (input: any) => Promise<any>) {
  const subscription = fakeTimelineSubscription();
  return {
    subscription,
    timeline: {
      refetch,
      subscribe: subscription.subscribe,
    } as any,
  };
}

function readySubscribableTimeline(refetch: (input: any) => Promise<any>) {
  const { timeline, subscription } = subscribableTimeline(refetch);
  subscription.ready.resolve();
  return timeline;
}

test("timeline scan subscribes and awaits readiness before the first refetch", async () => {
  const client = new QueryClient();
  const calls: string[] = [];
  const { timeline, subscription } = subscribableTimeline(async (): Promise<any> => {
    calls.push("refetch");
    return { entries: [userEntry("only", 1)], hasOlder: false };
  });
  try {
    const loading = loadFallbackTimelineRows({ queryClient: client, agentId: "agent-ready-order", timeline });
    await flushMicrotasks();
    expect(calls).toEqual([]);
    subscription.ready.resolve();
    const final = await loading;
    expect(final.complete).toBe(true);
    expect(calls).toEqual(["refetch"]);
    expect(subscription.counts().subscribeCount).toBe(1);
    expect(subscription.counts().releaseCount).toBe(1);
  } finally {
    client.clear();
  }
});

test("agent timeline observation is reference-counted across multiple consumers", async () => {
  const client = new QueryClient();
  const { timeline, subscription } = subscribableTimeline(async (): Promise<any> => ({ entries: [], hasOlder: false }));
  subscription.ready.resolve();
  const first = acquireFallbackTimelineObservation(client, "agent-refcount", timeline);
  const second = acquireFallbackTimelineObservation(client, "agent-refcount", timeline);
  await flushMicrotasks();
  expect(subscription.counts().subscribeCount).toBe(1);
  first.release();
  expect(subscription.counts().releaseCount).toBe(0);
  second.release();
  expect(subscription.counts().releaseCount).toBe(1);
  client.clear();
});

test("last observation release invalidates complete evidence in every listening QueryClient", () => {
  const firstClient = new QueryClient();
  const secondClient = new QueryClient();
  const agentId = "agent-multi-client-release";
  const rowsKey = fallbackTimelineRowsQueryKey(agentId);
  const historyKey = ["paseo-agent-timeline-history", agentId] as const;
  const { timeline, subscription } = subscribableTimeline(async (): Promise<any> => ({ entries: [], hasOlder: false }));
  subscription.ready.resolve();
  for (const client of [firstClient, secondClient]) {
    client.setQueryData<FallbackTimelineSnapshot>(rowsKey, { rows: [], complete: true, older_status: "complete" });
    client.setQueryData(historyKey, { entries: [], complete: true, scan_mutation_generation: 0 });
  }
  const first = acquireFallbackTimelineObservation(firstClient, agentId, timeline);
  const second = acquireFallbackTimelineObservation(secondClient, agentId, timeline);
  first.release();
  expect(firstClient.getQueryData<FallbackTimelineSnapshot>(rowsKey)?.complete).toBe(true);
  expect(secondClient.getQueryData<FallbackTimelineSnapshot>(rowsKey)?.complete).toBe(true);
  second.release();
  for (const client of [firstClient, secondClient]) {
    expect(client.getQueryData<FallbackTimelineSnapshot>(rowsKey)?.complete).toBe(false);
    expect(client.getQueryData<FallbackTimelineSnapshot>(rowsKey)?.older_status).toBe("incomplete");
    expect(client.getQueryState(rowsKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(historyKey)?.isInvalidated).toBe(true);
  }
  firstClient.clear();
  secondClient.clear();
});

test("scan-only completion is not reused as trusted cache after the observation ends", async () => {
  const client = new QueryClient();
  const agentId = "agent-scan-only-release";
  const historyKey = ["paseo-agent-timeline-history", agentId] as const;
  let calls = 0;
  const { timeline, subscription } = subscribableTimeline(async (): Promise<any> => {
    calls++;
    return { entries: [userEntry("only", 1)], hasOlder: false };
  });
  subscription.ready.resolve();
  try {
    const first = await loadFallbackTimelineRows({ queryClient: client, agentId, timeline });
    expect(first.complete).toBe(true);
    expect(client.getQueryState(historyKey)?.isInvalidated).toBe(true);
    expect(client.getQueryData<FallbackTimelineSnapshot>(fallbackTimelineRowsQueryKey(agentId))?.complete).toBe(false);
    const second = await loadFallbackTimelineRows({ queryClient: client, agentId, timeline });
    expect(second.complete).toBe(true);
    expect(calls).toBe(2);
  } finally {
    client.clear();
  }
});

test("idle complete fallback cache is invalidated and marked incomplete by a rewind event", async () => {
  const client = new QueryClient();
  const rowsKey = fallbackTimelineRowsQueryKey("agent-idle-rewind");
  const historyKey = ["paseo-agent-timeline-history", "agent-idle-rewind"] as const;
  const { timeline, subscription } = subscribableTimeline(async (): Promise<any> => ({
    entries: [userEntry("cached complete", 1)],
    hasOlder: false,
  }));
  subscription.ready.resolve();
  const panelLease = acquireFallbackTimelineObservation(client, "agent-idle-rewind", timeline);
  try {
    const initial = await loadFallbackTimelineRows({ queryClient: client, agentId: "agent-idle-rewind", timeline });
    expect(initial.complete).toBe(true);
    expect(client.getQueryData<FallbackTimelineSnapshot>(rowsKey)?.older_status).toBe("complete");

    subscription.emit({ type: "agent_stream", payload: { agentId: "agent-idle-rewind", event: { type: "message" } } });
    await flushMicrotasks();
    expect(client.getQueryData<FallbackTimelineSnapshot>(rowsKey)?.complete).toBe(true);

    subscription.emit({
      agentId: "agent-idle-rewind",
      event: { type: "rewind", epoch: "e", seq: 35, retireFromSeq: 25 },
    });
    await flushMicrotasks();
    await flushMicrotasks();
    const invalidatedRows = client.getQueryData<FallbackTimelineSnapshot>(rowsKey);
    expect(invalidatedRows?.complete).toBe(false);
    expect(invalidatedRows?.older_status).toBe("incomplete");
    expect(client.getQueryState(rowsKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(historyKey)?.isInvalidated).toBe(true);
  } finally {
    panelLease.release();
    client.clear();
  }
});

for (const invalidatingEvent of ["rewind", "replacement"] as const) {
  test(`existing explicit error survives ${invalidatingEvent} invalidation`, async () => {
    const client = new QueryClient();
    const agentId = `agent-error-${invalidatingEvent}`;
    const rowsKey = fallbackTimelineRowsQueryKey(agentId);
    const historyKey = ["paseo-agent-timeline-history", agentId] as const;
    const { timeline, subscription } = subscribableTimeline(async (input: any): Promise<any> => {
      if (input.direction === "tail") {
        return {
          entries: [userEntry("newest before failure", 30)],
          hasOlder: true,
          startCursor: { epoch: "e", seq: 20 },
        };
      }
      throw new Error("older unavailable");
    });
    subscription.ready.resolve();
    const panelLease = acquireFallbackTimelineObservation(client, agentId, timeline);
    try {
      const initial = await loadFallbackTimelineRows({ queryClient: client, agentId, timeline });
      expect(initial.complete).toBe(false);
      expect(initial.older_status).toBe("error");

      subscription.emit({
        agentId,
        event: invalidatingEvent === "rewind"
          ? { type: "rewind", epoch: "e", seq: 35, retireFromSeq: 25 }
          : { type: "replacement", epoch: "folded-after-rewind" },
      });
      await flushMicrotasks();
      await flushMicrotasks();

      const invalidatedRows = client.getQueryData<FallbackTimelineSnapshot>(rowsKey);
      expect(invalidatedRows?.complete).toBe(false);
      expect(invalidatedRows?.older_status).toBe("error");
      expect(client.getQueryState(rowsKey)?.isInvalidated).toBe(true);
      expect(client.getQueryState(historyKey)?.isInvalidated).toBe(true);
    } finally {
      panelLease.release();
      client.clear();
    }
  });
}

test("0.15.3 legacy folded replacement invalidates idle complete cache when rewind is not forwarded", async () => {
  const client = new QueryClient();
  const rowsKey = fallbackTimelineRowsQueryKey("agent-legacy-replacement");
  const historyKey = ["paseo-agent-timeline-history", "agent-legacy-replacement"] as const;
  const { timeline, subscription } = subscribableTimeline(async (): Promise<any> => ({
    entries: [userEntry("cached complete", 1)],
    hasOlder: false,
  }));
  subscription.ready.resolve();
  const panelLease = acquireFallbackTimelineObservation(client, "agent-legacy-replacement", timeline);
  try {
    const initial = await loadFallbackTimelineRows({ queryClient: client, agentId: "agent-legacy-replacement", timeline });
    expect(initial.complete).toBe(true);

    subscription.emit({
      agentId: "agent-legacy-replacement",
      event: { type: "replacement", epoch: "folded-after-rewind" },
    });
    await flushMicrotasks();
    await flushMicrotasks();

    const invalidatedRows = client.getQueryData<FallbackTimelineSnapshot>(rowsKey);
    expect(invalidatedRows?.complete).toBe(false);
    expect(invalidatedRows?.older_status).toBe("incomplete");
    expect(client.getQueryState(rowsKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(historyKey)?.isInvalidated).toBe(true);
  } finally {
    panelLease.release();
    client.clear();
  }
});

for (const invalidatingEvent of ["rewind", "replacement", "subscription_restored"] as const) {
  test(`timeline ${invalidatingEvent} during a deferred older page blocks stale completion and rescans`, async () => {
    const client = new QueryClient();
    const rowsKey = fallbackTimelineRowsQueryKey(`agent-event-${invalidatingEvent}`);
    const older = deferred<any>();
    let scan = 0;
    const { timeline, subscription } = subscribableTimeline(async (input: any): Promise<any> => {
      if (input.direction === "tail") {
        scan++;
        return scan === 1
          ? {
              entries: [userEntry("newest before event", 30)],
              hasOlder: true,
              startCursor: { epoch: "e", seq: 20 },
            }
          : {
              entries: [userEntry("newest after event", 30)],
              hasOlder: true,
              startCursor: { epoch: "e", seq: 20 },
            };
      }
      return scan === 1
        ? older.promise
        : {
            entries: [userEntry("valid older after event", 1)],
            hasOlder: false,
            startCursor: { epoch: "e", seq: 1 },
          };
    });
    subscription.ready.resolve();
    try {
      const firstLoad = loadFallbackTimelineRows({
        queryClient: client,
        agentId: `agent-event-${invalidatingEvent}`,
        timeline,
      });
      await flushMicrotasks();
      expect(texts(client.getQueryData<FallbackTimelineSnapshot>(rowsKey))).toEqual(["newest before event"]);

      const event = invalidatingEvent === "rewind"
        ? { type: "rewind", epoch: "e", seq: 35, retireFromSeq: 25 }
        : invalidatingEvent === "replacement"
          ? { type: "replacement", epoch: "e2" }
          : { type: "subscription_restored" };
      subscription.emit({
        agentId: `agent-event-${invalidatingEvent}`,
        ...(invalidatingEvent === "subscription_restored" ? { subscriptionId: "subscription-restored" } : {}),
        event,
      });
      older.resolve({
        entries: [userEntry("retired older before event", 1)],
        hasOlder: false,
        startCursor: { epoch: "e", seq: 1 },
      });
      const first = await firstLoad;
      expect(first.complete).toBe(false);
      expect(texts(client.getQueryData<FallbackTimelineSnapshot>(rowsKey))).toEqual(["newest before event"]);
      expect(client.getQueryData<FallbackTimelineSnapshot>(rowsKey)?.older_status).toBe("incomplete");

      const second = await loadFallbackTimelineRows({
        queryClient: client,
        agentId: `agent-event-${invalidatingEvent}`,
        timeline,
      });
      expect(second.complete).toBe(true);
      expect(texts(second)).toEqual(["valid older after event", "newest after event"]);
      expect(texts(second)).not.toContain("retired older before event");
    } finally {
      client.clear();
    }
  });
}

test("timeline subscription error without replacement marks rows incomplete and the next scan re-subscribes", async () => {
  const client = new QueryClient();
  const rowsKey = fallbackTimelineRowsQueryKey("agent-subscription-error");
  const older = deferred<any>();
  let scan = 0;
  const subscriptions: Array<ReturnType<typeof fakeTimelineSubscription>> = [];
  const timeline = {
    refetch: async (input: any): Promise<any> => input.direction === "tail"
      ? (scan++, {
          entries: [userEntry(`newest scan ${scan}`, 30)],
          hasOlder: true,
          startCursor: { epoch: "e", seq: 20 },
        })
      : scan === 1
        ? older.promise
        : { entries: [userEntry("older after resubscribe", 1)], hasOlder: false, startCursor: { epoch: "e", seq: 1 } },
    subscribe: (handler: (event: any) => void) => {
      const subscription = fakeTimelineSubscription();
      subscriptions.push(subscription);
      return subscription.subscribe(handler);
    },
  } as any;
  try {
    const firstLoad = loadFallbackTimelineRows({ queryClient: client, agentId: "agent-subscription-error", timeline });
    await flushMicrotasks();
    expect(subscriptions).toHaveLength(1);
    subscriptions[0].ready.resolve();
    await flushMicrotasks();
    expect(texts(client.getQueryData<FallbackTimelineSnapshot>(rowsKey))).toEqual(["newest scan 1"]);

    subscriptions[0].emit({ agentId: "agent-subscription-error", event: { type: "error", error: "observation lost" } });
    older.resolve({ entries: [userEntry("older during failed observation", 1)], hasOlder: false });
    const first = await firstLoad;
    expect(first.complete).toBe(false);
    expect(client.getQueryData<FallbackTimelineSnapshot>(rowsKey)?.older_status).toBe("incomplete");

    const secondLoadPromise = loadFallbackTimelineRows({ queryClient: client, agentId: "agent-subscription-error", timeline });
    await flushMicrotasks();
    expect(subscriptions).toHaveLength(2);
    subscriptions[1].ready.resolve();
    const second = await secondLoadPromise;
    expect(second.complete).toBe(true);
    expect(texts(second)).toEqual(["older after resubscribe", "newest scan 2"]);
  } finally {
    client.clear();
  }
});

test("losing the last panel observation invalidates complete evidence across the visibility gap", async () => {
  const client = new QueryClient();
  const agentId = "agent-observation-gap";
  const rowsKey = fallbackTimelineRowsQueryKey(agentId);
  const historyKey = ["paseo-agent-timeline-history", agentId] as const;
  const { timeline, subscription } = subscribableTimeline(async (): Promise<any> => ({
    entries: [userEntry("cached before gap", 1)],
    hasOlder: false,
  }));
  subscription.ready.resolve();
  const panelLease = acquireFallbackTimelineObservation(client, agentId, timeline);
  try {
    const initial = await loadFallbackTimelineRows({ queryClient: client, agentId, timeline });
    expect(initial.complete).toBe(true);
    panelLease.release();
    await flushMicrotasks();
    const afterGap = client.getQueryData<FallbackTimelineSnapshot>(rowsKey);
    expect(afterGap?.complete).toBe(false);
    expect(afterGap?.older_status).toBe("incomplete");
    expect(client.getQueryState(historyKey)?.isInvalidated).toBe(true);
  } finally {
    panelLease.release();
    client.clear();
  }
});

test("timeline without subscribe still scans rows and never reuses them as complete evidence", async () => {
  const client = new QueryClient();
  const agentId = "agent-subscribe-unsupported";
  let refetches = 0;
  const timeline = {
    refetch: async (): Promise<any> => {
      refetches++;
      return { entries: [userEntry("loaded without subscription support", 1)], hasOlder: false };
    },
  } as any;
  const observation = acquireFallbackTimelineObservation(client, agentId, timeline);
  try {
    const first = await loadFallbackTimelineRows({ queryClient: client, agentId, timeline });
    const second = await loadFallbackTimelineRows({ queryClient: client, agentId, timeline });
    expect(texts(first)).toEqual(["loaded without subscription support"]);
    expect(first.complete).toBe(false);
    expect(first.older_status).toBe("incomplete");
    expect(second.complete).toBe(false);
    expect(second.older_status).toBe("incomplete");
    expect(refetches).toBe(2);
  } finally {
    observation.release();
    client.clear();
  }
});

test("timeline scan refetches after subscription readiness fails without trusting completion", async () => {
  const client = new QueryClient();
  const subscription = fakeTimelineSubscription();
  let refetches = 0;
  const timeline = {
    refetch: async (): Promise<any> => {
      refetches++;
      return { entries: [userEntry("loaded without observation", 1)], hasOlder: false };
    },
    subscribe: subscription.subscribe,
  } as any;
  const panelLease = acquireFallbackTimelineObservation(client, "agent-ready-failure", timeline);
  try {
    const loading = loadFallbackTimelineRows({ queryClient: client, agentId: "agent-ready-failure", timeline });
    await flushMicrotasks();
    subscription.ready.reject(new Error("timeline observation unavailable"));
    const final = await loading;
    const second = await loadFallbackTimelineRows({ queryClient: client, agentId: "agent-ready-failure", timeline });
    expect(refetches).toBe(2);
    expect(texts(final)).toEqual(["loaded without observation"]);
    expect(final.complete).toBe(false);
    expect(final.older_status).toBe("incomplete");
    expect(second.complete).toBe(false);
    expect(second.older_status).toBe("incomplete");
    const cached = client.getQueryData<FallbackTimelineSnapshot>(fallbackTimelineRowsQueryKey("agent-ready-failure"));
    expect(cached?.complete).toBe(false);
    expect(cached?.older_status).toBe("incomplete");
  } finally {
    panelLease.release();
    client.clear();
  }
});

test("synchronous timeline subscribe failure still scans rows without trusting completion", async () => {
  const client = new QueryClient();
  let refetches = 0;
  const timeline = {
    refetch: async (): Promise<any> => {
      refetches++;
      return { entries: [userEntry("loaded after subscribe failure", 1)], hasOlder: false };
    },
    subscribe: () => {
      throw new Error("timeline subscribe unavailable");
    },
  } as any;
  const panelLease = acquireFallbackTimelineObservation(client, "agent-sync-subscribe-failure", timeline);
  try {
    const final = await loadFallbackTimelineRows({ queryClient: client, agentId: "agent-sync-subscribe-failure", timeline });
    const second = await loadFallbackTimelineRows({ queryClient: client, agentId: "agent-sync-subscribe-failure", timeline });
    expect(refetches).toBe(2);
    expect(texts(final)).toEqual(["loaded after subscribe failure"]);
    expect(final.complete).toBe(false);
    expect(final.older_status).toBe("incomplete");
    expect(second.complete).toBe(false);
    expect(second.older_status).toBe("incomplete");
    const cached = client.getQueryData<FallbackTimelineSnapshot>(fallbackTimelineRowsQueryKey("agent-sync-subscribe-failure"));
    expect(cached?.complete).toBe(false);
    expect(cached?.older_status).toBe("incomplete");
  } finally {
    panelLease.release();
    client.clear();
  }
});

type ObservedDisplayTransition = FallbackTimelineDisplayState & {
  rawComplete: boolean | undefined;
  rawOlderStatus: string | undefined;
  revalidating: boolean | undefined;
  isFetching: boolean;
  fetchStatus: "fetching" | "paused" | "idle";
  isInvalidated: boolean;
};

function createObservedFallbackQuery(
  client: QueryClient,
  agentId: string,
  timeline: any,
) {
  const rowsKey = fallbackTimelineRowsQueryKey(agentId);
  const transitions: ObservedDisplayTransition[] = [];
  const record = (result: {
    data: FallbackTimelineSnapshot | undefined;
    isFetching: boolean;
    fetchStatus: "fetching" | "paused" | "idle";
  }) => {
    const state = client.getQueryState(rowsKey);
    const display = resolveFallbackTimelineDisplay({
      enabled: true,
      snapshot: result.data,
      isFetching: result.isFetching,
      fetchStatus: result.fetchStatus,
      isInvalidated: Boolean(state?.isInvalidated),
      pendingRevalidation: hasPendingFallbackRevalidation(client, agentId),
    });
    transitions.push({
      ...display,
      rawComplete: result.data?.complete,
      rawOlderStatus: result.data?.older_status,
      revalidating: result.data?.revalidating,
      isFetching: result.isFetching,
      fetchStatus: result.fetchStatus,
      isInvalidated: Boolean(state?.isInvalidated),
    });
  };
  const observer = new QueryObserver<FallbackTimelineSnapshot>(client, {
    queryKey: rowsKey,
    queryFn: ({ signal }) =>
      loadFallbackTimelineRows({
        queryClient: client,
        agentId,
        timeline,
        signal,
      }),
    retry: false,
  });
  const unsubscribe = observer.subscribe((result) => {
    record(result);
  });
  record(observer.getCurrentResult());
  return {
    observer,
    transitions,
    currentDisplay: () => {
      const result = observer.getCurrentResult();
      const state = client.getQueryState(rowsKey);
      return resolveFallbackTimelineDisplay({
        enabled: true,
        snapshot: result.data,
        isFetching: result.isFetching,
        fetchStatus: result.fetchStatus,
        isInvalidated: Boolean(state?.isInvalidated),
        pendingRevalidation: hasPendingFallbackRevalidation(client, agentId),
      });
    },
    dispose: () => {
      unsubscribe();
      observer.destroy();
    },
  };
}

async function waitForIdleResult(
  observer: QueryObserver<FallbackTimelineSnapshot>,
  predicate?: (data: FallbackTimelineSnapshot | undefined) => boolean,
) {
  for (let attempt = 0; attempt < 40; attempt++) {
    const current = observer.getCurrentResult();
    if (!current.isFetching && (!predicate || predicate(current.data))) {
      return current;
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("Timed out waiting for fallback QueryObserver to settle");
}

test("steady-state polling on a complete session never toggles warning or partial state", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const agentId = "agent-steady-poll";
  const { timeline, subscription } = subscribableTimeline(async (): Promise<any> => ({
    entries: [userEntry("steady row", 1)],
    hasOlder: false,
  }));
  subscription.ready.resolve();
  const panelLease = acquireFallbackTimelineObservation(client, agentId, timeline);
  const observed = createObservedFallbackQuery(client, agentId, timeline);
  try {
    await waitForIdleResult(observed.observer, (data) => data?.complete === true);
    observed.transitions.length = 0;

    await observed.observer.refetch();
    await waitForIdleResult(observed.observer, (data) => data?.complete === true);

    expect(observed.transitions.length).toBeGreaterThan(0);
    for (const step of observed.transitions) {
      expect(step.olderMessage).toBeNull();
      expect(step.olderStatus).toBe("complete");
      expect(step.complete).toBe(true);
      expect(step.partial).toBe(false);
    }
  } finally {
    observed.dispose();
    panelLease.release();
    client.clear();
  }
});

for (const invalidatingEvent of ["replacement", "rewind", "subscription_restored"] as const) {
  test(`live ${invalidatingEvent} revalidation preserves cache safety without flashing the incomplete warning`, async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const agentId = `agent-no-flash-${invalidatingEvent}`;
    const rowsKey = fallbackTimelineRowsQueryKey(agentId);
    let scan = 0;
    let rescanTail: ReturnType<typeof deferred<any>> | null = null;
    const { timeline, subscription } = subscribableTimeline(async (): Promise<any> => {
      scan += 1;
      if (scan === 1) {
        return { entries: [userEntry("initial complete", 1)], hasOlder: false };
      }
      return rescanTail!.promise;
    });
    subscription.ready.resolve();
    const panelLease = acquireFallbackTimelineObservation(client, agentId, timeline);
    const observed = createObservedFallbackQuery(client, agentId, timeline);
    try {
      await waitForIdleResult(observed.observer, (data) => data?.complete === true);
      observed.transitions.length = 0;

      rescanTail = deferred<any>();
      subscription.emit({
        agentId,
        ...(invalidatingEvent === "subscription_restored" ? { subscriptionId: "sub-2" } : {}),
        event:
          invalidatingEvent === "rewind"
            ? { type: "rewind", epoch: "e", seq: 10, retireFromSeq: 5 }
            : invalidatingEvent === "replacement"
              ? { type: "replacement", epoch: "e-next" }
              : { type: "subscription_restored" },
      });
      await flushMicrotasks(6);

      const midCache = client.getQueryData<FallbackTimelineSnapshot>(rowsKey);
      expect(midCache?.complete).toBe(false);
      expect(midCache?.older_status).toBe("incomplete");
      expect(midCache?.preserved_complete).toBe(true);
      expect(midCache?.revalidating).toBe(true);

      const midDisplay = observed.currentDisplay();
      expect(midDisplay.olderMessage).toBeNull();
      expect(midDisplay.olderStatus).toBe("complete");
      expect(midDisplay.complete).toBe(true);
      expect(midDisplay.partial).toBe(false);

      rescanTail.resolve({ entries: [userEntry("updated complete", 2)], hasOlder: false });
      const settled = await waitForIdleResult(observed.observer, (data) => data?.complete === true);
      expect(texts(settled.data)).toEqual(["updated complete"]);
      expect(settled.data?.revalidating).toBeUndefined();

      expect(observed.transitions.length).toBeGreaterThan(0);
      for (const step of observed.transitions) {
        expect(step.olderMessage).toBeNull();
        expect(step.olderStatus).toBe("complete");
        expect(step.complete).toBe(true);
        expect(step.partial).toBe(false);
      }
    } finally {
      observed.dispose();
      panelLease.release();
      client.clear();
    }
  });
}

test("back-to-back timeline invalidations while a scan is in flight never flash the incomplete warning", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const agentId = "agent-back-to-back";
  let scan = 0;
  const secondScanTail = deferred<any>();
  const thirdScanTail = deferred<any>();
  const { timeline, subscription } = subscribableTimeline(async (): Promise<any> => {
    scan += 1;
    if (scan === 1) return { entries: [userEntry("initial complete", 1)], hasOlder: false };
    if (scan === 2) return secondScanTail.promise;
    return thirdScanTail.promise;
  });
  subscription.ready.resolve();
  const panelLease = acquireFallbackTimelineObservation(client, agentId, timeline);
  const observed = createObservedFallbackQuery(client, agentId, timeline);
  try {
    await waitForIdleResult(observed.observer, (data) => data?.complete === true);
    observed.transitions.length = 0;

    subscription.emit({ agentId, event: { type: "replacement", epoch: "e2" } });
    await flushMicrotasks(6);
    expect(scan).toBe(2);

    subscription.emit({ agentId, event: { type: "replacement", epoch: "e3" } });
    await flushMicrotasks(6);
    secondScanTail.resolve({ entries: [userEntry("stale scan 2", 2)], hasOlder: false });
    await flushMicrotasks(8);

    thirdScanTail.resolve({ entries: [userEntry("fresh scan 3", 3)], hasOlder: false });
    const settled = await waitForIdleResult(observed.observer, (data) => data?.complete === true && texts(data)[0] === "fresh scan 3");
    expect(texts(settled.data)).toEqual(["fresh scan 3"]);

    for (const step of observed.transitions) {
      expect(step.olderMessage).toBeNull();
      expect(step.olderStatus).toBe("complete");
      expect(step.complete).toBe(true);
      expect(step.partial).toBe(false);
    }
  } finally {
    observed.dispose();
    panelLease.release();
    client.clear();
  }
});

test("revalidation settling as genuinely incomplete clears revalidating and shows the warning stably", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const agentId = "agent-settles-incomplete";
  let scan = 0;
  const rescanTail = deferred<any>();
  const { timeline, subscription } = subscribableTimeline(async (): Promise<any> => {
    scan += 1;
    if (scan === 1) return { entries: [userEntry("initial complete", 1)], hasOlder: false };
    return { entries: [userEntry("partial after reset", 2)], hasOlder: false, reset: true };
  });
  subscription.ready.resolve();
  const panelLease = acquireFallbackTimelineObservation(client, agentId, timeline);
  const observed = createObservedFallbackQuery(client, agentId, timeline);
  try {
    await waitForIdleResult(observed.observer, (data) => data?.complete === true);
    observed.transitions.length = 0;

    // Defer scan 2 so mid-flight state is observed before settlement.
    const originalRefetch = timeline.refetch;
    timeline.refetch = async (input: any) => {
      scan += 1;
      if (scan === 2) return rescanTail.promise;
      return originalRefetch(input);
    };
    scan = 1;

    subscription.emit({ agentId, event: { type: "replacement", epoch: "e2" } });
    await flushMicrotasks(6);

    const midDisplay = observed.currentDisplay();
    expect(midDisplay.olderMessage).toBeNull();
    expect(midDisplay.partial).toBe(false);

    rescanTail.resolve({ entries: [userEntry("partial after reset", 2)], hasOlder: false, reset: true });
    const settled = await waitForIdleResult(
      observed.observer,
      (data) => data?.older_status === "incomplete" && !data.revalidating,
    );
    expect(settled.data?.complete).toBe(false);
    expect(settled.data?.revalidating).toBeUndefined();

    const settledDisplay = observed.currentDisplay();
    expect(settledDisplay.olderMessage).toBe("Older activity completeness is uncertain — showing loaded history.");
    expect(settledDisplay.olderStatus).toBe("incomplete");
    expect(settledDisplay.partial).toBe(true);

    // Subsequent poll that remains incomplete must keep the warning stably ON.
    observed.transitions.length = 0;
    await observed.observer.refetch();
    await waitForIdleResult(observed.observer, (data) => data?.older_status === "incomplete");
    for (const step of observed.transitions) {
      expect(step.olderMessage).toBe("Older activity completeness is uncertain — showing loaded history.");
      expect(step.olderStatus).toBe("incomplete");
      expect(step.partial).toBe(true);
    }
  } finally {
    observed.dispose();
    panelLease.release();
    client.clear();
  }
});

test("revalidation error preserves last complete history notice and clears revalidating", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const agentId = "agent-revalidate-error";
  let scan = 0;
  const { timeline, subscription } = subscribableTimeline(async (): Promise<any> => {
    scan += 1;
    if (scan === 1) return { entries: [userEntry("complete before error", 1)], hasOlder: false };
    throw new Error("network down");
  });
  subscription.ready.resolve();
  const panelLease = acquireFallbackTimelineObservation(client, agentId, timeline);
  const observed = createObservedFallbackQuery(client, agentId, timeline);
  try {
    await waitForIdleResult(observed.observer, (data) => data?.complete === true);

    subscription.emit({ agentId, event: { type: "replacement", epoch: "e2" } });
    const settled = await waitForIdleResult(observed.observer, (data) => data?.older_status === "error");
    expect(settled.data?.preserved_complete).toBe(true);
    expect(settled.data?.revalidating).toBeUndefined();

    const display = observed.currentDisplay();
    expect(display.olderStatus).toBe("error");
    expect(display.olderMessage).toBe("Older activity refresh failed — showing the last complete history.");
    expect(display.partial).toBe(true);
  } finally {
    observed.dispose();
    panelLease.release();
    client.clear();
  }
});

test("releasing and re-acquiring the panel observation lease does not flash the incomplete warning", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const agentId = "agent-lease-churn";
  let scan = 0;
  const secondTail = deferred<any>();
  const { timeline, subscription } = subscribableTimeline(async (): Promise<any> => {
    scan += 1;
    if (scan === 1) return { entries: [userEntry("first", 1)], hasOlder: false };
    return secondTail.promise;
  });
  subscription.ready.resolve();
  let panelLease = acquireFallbackTimelineObservation(client, agentId, timeline);
  const observed = createObservedFallbackQuery(client, agentId, timeline);
  try {
    await waitForIdleResult(observed.observer, (data) => data?.complete === true);
    observed.transitions.length = 0;

    panelLease.release();
    panelLease = acquireFallbackTimelineObservation(client, agentId, timeline);
    await flushMicrotasks(6);

    secondTail.resolve({ entries: [userEntry("second", 2)], hasOlder: false });
    await waitForIdleResult(observed.observer, (data) => data?.complete === true && texts(data)[0] === "second");

    for (const step of observed.transitions) {
      expect(step.olderMessage).toBeNull();
      expect(step.olderStatus).toBe("complete");
      expect(step.complete).toBe(true);
      expect(step.partial).toBe(false);
    }
  } finally {
    observed.dispose();
    panelLease.release();
    client.clear();
  }
});

test("paused query, subscription error during revalidation, and never-complete sessions show uncertainty honestly", async () => {
  const pausedDisplay = resolveFallbackTimelineDisplay({
    enabled: true,
    snapshot: {
      rows: [{ item_id: "r1", tool_call_id: "", status: "visible", version: 1, tokens_display: "—" } as any],
      complete: false,
      older_status: "incomplete",
      preserved_complete: true,
      revalidating: true,
    },
    isFetching: false,
    fetchStatus: "paused",
    isInvalidated: true,
  });
  expect(pausedDisplay.complete).toBe(false);
  expect(pausedDisplay.olderStatus).toBe("incomplete");
  expect(pausedDisplay.olderMessage).toBe("Older activity completeness is uncertain — showing loaded history.");
  expect(pausedDisplay.partial).toBe(true);

  const stalledDisplay = resolveFallbackTimelineDisplay({
    enabled: true,
    snapshot: {
      rows: [{ item_id: "r1", tool_call_id: "", status: "visible", version: 1, tokens_display: "—" } as any],
      complete: false,
      older_status: "incomplete",
      preserved_complete: true,
      revalidating: true,
    },
    isFetching: false,
    fetchStatus: "idle",
    isInvalidated: false,
    pendingRevalidation: false,
  });
  expect(stalledDisplay.complete).toBe(false);
  expect(stalledDisplay.olderStatus).toBe("incomplete");
  expect(stalledDisplay.olderMessage).toBe("Older activity completeness is uncertain — showing loaded history.");
  expect(stalledDisplay.partial).toBe(true);

  const disabledDisplay = resolveFallbackTimelineDisplay({
    enabled: false,
    snapshot: {
      rows: [{ item_id: "r1", tool_call_id: "", status: "visible", version: 1, tokens_display: "—" } as any],
      complete: false,
      older_status: "incomplete",
    },
    isFetching: false,
    fetchStatus: "idle",
  });
  expect(disabledDisplay.olderStatus).toBeUndefined();
  expect(disabledDisplay.olderMessage).toBeNull();
  expect(disabledDisplay.partial).toBe(false);

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const agentId = "agent-error-mid-revalidate";
  const rowsKey = fallbackTimelineRowsQueryKey(agentId);
  let scan = 0;
  const rescanTail = deferred<any>();
  const { timeline, subscription } = subscribableTimeline(async (): Promise<any> => {
    scan += 1;
    if (scan === 1) return { entries: [userEntry("complete 1", 1)], hasOlder: false };
    return rescanTail.promise;
  });
  subscription.ready.resolve();
  const panelLease = acquireFallbackTimelineObservation(client, agentId, timeline);
  const observed = createObservedFallbackQuery(client, agentId, timeline);
  try {
    await waitForIdleResult(observed.observer, (data) => data?.complete === true);
    subscription.emit({ agentId, event: { type: "replacement", epoch: "e2" } });
    await flushMicrotasks(6);
    expect(client.getQueryData<FallbackTimelineSnapshot>(rowsKey)?.revalidating).toBe(true);

    subscription.emit({ agentId, event: { type: "error", error: "socket lost" } });
    await flushMicrotasks(6);
    const afterSubError = client.getQueryData<FallbackTimelineSnapshot>(rowsKey);
    expect(afterSubError?.revalidating).toBeUndefined();
    expect(afterSubError?.older_status).toBe("incomplete");
    expect(observed.currentDisplay().olderMessage).toBe(
      "Older activity completeness is uncertain — showing loaded history.",
    );

    rescanTail.resolve({ entries: [userEntry("resolved after error", 2)], hasOlder: false });
    await waitForIdleResult(observed.observer);
  } finally {
    observed.dispose();
    panelLease.release();
    client.clear();
  }

  // Already-incomplete (never complete) session receiving replacement keeps warning stably ON.
  const incompleteClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const incompleteAgentId = "agent-never-complete";
  let incScan = 0;
  const incRescan = deferred<any>();
  const incTimeline = subscribableTimeline(async (): Promise<any> => {
    incScan += 1;
    if (incScan === 1) return { entries: [userEntry("incomplete 1", 1)], hasOlder: false, reset: true };
    return incRescan.promise;
  });
  incTimeline.subscription.ready.resolve();
  const incLease = acquireFallbackTimelineObservation(incompleteClient, incompleteAgentId, incTimeline.timeline);
  const incObserved = createObservedFallbackQuery(incompleteClient, incompleteAgentId, incTimeline.timeline);
  try {
    await waitForIdleResult(incObserved.observer, (data) => data?.older_status === "incomplete");
    incObserved.transitions.length = 0;

    incTimeline.subscription.emit({ agentId: incompleteAgentId, event: { type: "replacement", epoch: "e2" } });
    await flushMicrotasks(6);
    expect(
      incompleteClient.getQueryData<FallbackTimelineSnapshot>(fallbackTimelineRowsQueryKey(incompleteAgentId))?.revalidating,
    ).toBeUndefined();

    incRescan.resolve({ entries: [userEntry("incomplete 2", 2)], hasOlder: false, reset: true });
    await waitForIdleResult(incObserved.observer, (data) => texts(data)[0] === "incomplete 2");
    for (const step of incObserved.transitions) {
      expect(step.olderMessage).toBe("Older activity completeness is uncertain — showing loaded history.");
      expect(step.olderStatus).toBe("incomplete");
      expect(step.partial).toBe(true);
    }
  } finally {
    incObserved.dispose();
    incLease.release();
    incompleteClient.clear();
  }
});
