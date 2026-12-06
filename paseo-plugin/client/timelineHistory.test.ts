import { expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { readTimelineHistory } from "./timelineHistory";

test("reads all canonical pages and caches the complete snapshot per agent", async () => {
  const calls: any[] = [];
  const timeline = {
    refetch: async (input: any): Promise<any> => {
      calls.push(input);
      return input.direction === "tail"
        ? { entries: [{ item: { type: "user_message", messageId: "recent" } }],
          hasOlder: true, startCursor: { epoch: "e", seq: 10 } }
        : { entries: [{ item: { type: "user_message", messageId: "old" } }],
          hasOlder: false, startCursor: { epoch: "e", seq: 1 } };
    },
  };
  const client = new QueryClient();
  try {
    const options = { queryKey: ["paseo-agent-timeline-history", "agent-a"],
      queryFn: () => readTimelineHistory(timeline), staleTime: 5000 };
    const history = await client.fetchQuery(options);
    expect(history.complete).toBe(true);
    expect(history.entries.map(({ item }) => item?.messageId)).toEqual(["old", "recent"]);
    await client.fetchQuery(options);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ direction: "before", cursor: { epoch: "e", seq: 10 }, limit: 1000, projection: "canonical" });
    await client.fetchQuery({ ...options, queryKey: ["paseo-agent-timeline-history", "agent-b"] });
    expect(calls).toHaveLength(4);
  } finally { client.clear(); }
});

test("empty history is complete, stalled or missing cursors are not", async () => {
  const read = (page: any) => readTimelineHistory({ refetch: async (): Promise<any> => page });
  expect(await read({ entries: [], hasOlder: false })).toEqual({ entries: [], complete: true });
  expect((await read({ entries: [], hasOlder: true })).complete).toBe(false);
  expect((await read({ entries: [{}], hasOlder: true, startCursor: { epoch: "e", seq: 10 } })).complete).toBe(false);
  expect((await read({ entries: [], hasOlder: true, startCursor: { epoch: "e", seq: 10 } })).complete).toBe(false);
  let calls = 0;
  expect((await readTimelineHistory({ refetch: async (): Promise<any> => ++calls === 1
    ? { entries: [{}], hasOlder: true, startCursor: { epoch: "e", seq: 10 } }
    : { entries: [], hasOlder: false } })).complete).toBe(true);
  await expect(read({ error: "offline" })).rejects.toThrow("offline");
});

test("publishes only the first progressive snapshot across scaled pagination", async () => {
  const pageCount = 8;
  const progressLengths: number[] = [];
  let olderCalls = 0;
  const history = await readTimelineHistory({
    refetch: async (input: any): Promise<any> => {
      if (input.direction === "tail") {
        return {
          entries: [{ item: { type: "user_message", messageId: "page-8" }, seqStart: 80 }],
          hasOlder: true,
          startCursor: { epoch: "e", seq: 80 },
        };
      }
      olderCalls++;
      const index = 8 - olderCalls;
      return {
        entries: [{ item: { type: "user_message", messageId: `page-${index}` }, seqStart: index * 10 }],
        hasOlder: olderCalls < 7,
        startCursor: { epoch: "e", seq: 80 - olderCalls * 10 },
      };
    },
  }, {
    allowPartial: true,
    onProgress: ({ entries }) => progressLengths.push(entries.length),
  });

  expect(progressLengths).toEqual([1]);
  expect(history.entries).toHaveLength(pageCount);
  expect(history.entries.map(({ item }) => item?.messageId)).toEqual(
    Array.from({ length: pageCount }, (_, index) => `page-${index + 1}`),
  );
  expect(history.complete).toBe(true);
});

test("progress callback exposes the latest page first, then prepends older pages chronologically", async () => {
  const progress: string[][] = [];
  const history = await readTimelineHistory({
    refetch: async (input: any): Promise<any> => input.direction === "tail"
      ? {
          entries: [{ item: { type: "user_message", messageId: "newest" }, seqStart: 30 }],
          hasOlder: true,
          startCursor: { epoch: "e", seq: 20 },
        }
      : {
          entries: [
            { item: { type: "user_message", messageId: "older" }, seqStart: 1 },
            { item: { type: "user_message", messageId: "middle" }, seqStart: 10 },
          ],
          hasOlder: false,
          startCursor: { epoch: "e", seq: 1 },
        },
  }, {
    onProgress: ({ entries }) => progress.push(entries.map(({ item }) => String(item?.messageId))),
  });

  expect(progress).toEqual([["newest"]]);
  expect(history.complete).toBe(true);
  expect(history.entries.map(({ item }) => item?.messageId)).toEqual(["older", "middle", "newest"]);
});

test("partial older-page failure keeps loaded rows partial without marking them complete", async () => {
  const progress: string[][] = [];
  const history = await readTimelineHistory({
    refetch: async (input: any): Promise<any> => {
      if (input.direction === "tail") {
        return {
          entries: [{ item: { type: "user_message", messageId: "newest" }, seqStart: 30 }],
          hasOlder: true,
          startCursor: { epoch: "e", seq: 20 },
        };
      }
      throw new Error("older unavailable");
    },
  }, {
    allowPartial: true,
    onProgress: ({ entries }) => progress.push(entries.map(({ item }) => String(item?.messageId))),
  });

  expect(progress).toEqual([["newest"]]);
  expect(history.complete).toBe(false);
  expect(history.partial_error).toBe(true);
  expect(history.entries.map(({ item }) => item?.messageId)).toEqual(["newest"]);
});

for (const flag of ["reset", "staleCursor", "gap", "rewind", "replacement"] as const) {
  test(`does not merge an older page marked ${flag} into the same timeline snapshot`, async () => {
    const history = await readTimelineHistory({
      refetch: async (input: any): Promise<any> => input.direction === "tail"
        ? {
            entries: [{ item: { type: "user_message", messageId: "newest" }, seqStart: 30 }],
            hasOlder: true,
            startCursor: { epoch: "e", seq: 20 },
          }
        : {
            entries: [{ item: { type: "user_message", messageId: "foreign-old" }, seqStart: 1 }],
            hasOlder: false,
            startCursor: { epoch: "e", seq: 1 },
            [flag]: true,
          },
    }, { allowPartial: true });

    expect(history.entries.map(({ item }) => item?.messageId)).toEqual(["newest"]);
    expect(history.complete).toBe(false);
    expect(history.snapshot_incomplete).toBe(true);
  });
}

test("does not merge an older page whose cursor epoch or sequence regresses", async () => {
  const readWithCursor = async (startCursor: any) => readTimelineHistory({
    refetch: async (input: any): Promise<any> => input.direction === "tail"
      ? {
          entries: [{ item: { type: "user_message", messageId: "newest" }, seqStart: 30 }],
          hasOlder: true,
          startCursor: { epoch: "e", seq: 20 },
        }
      : {
          entries: [{ item: { type: "user_message", messageId: "foreign-old" }, seqStart: 1 }],
          hasOlder: false,
          startCursor,
        },
  }, { allowPartial: true });

  for (const cursor of [{ epoch: "other", seq: 1 }, { epoch: "e", seq: 20 }, { epoch: "e", seq: 21 }]) {
    const history = await readWithCursor(cursor);
    expect(history.entries.map(({ item }) => item?.messageId)).toEqual(["newest"]);
    expect(history.complete).toBe(false);
    expect(history.snapshot_incomplete).toBe(true);
  }
});

test("a snapshot risk on the first page prevents older-page chaining", async () => {
  let calls = 0;
  const history = await readTimelineHistory({
    refetch: async (): Promise<any> => {
      calls++;
      return {
        entries: [{ item: { type: "user_message", messageId: "latest-reset-snapshot" }, seqStart: 30 }],
        hasOlder: true,
        startCursor: { epoch: "e", seq: 20 },
        reset: true,
      };
    },
  }, { allowPartial: true });

  expect(calls).toBe(1);
  expect(history.entries.map(({ item }) => item?.messageId)).toEqual(["latest-reset-snapshot"]);
  expect(history.complete).toBe(false);
  expect(history.snapshot_incomplete).toBe(true);
});

test("a retirement overlapping already loaded seqs prevents cross-snapshot merging", async () => {
  const history = await readTimelineHistory({
    refetch: async (input: any): Promise<any> => input.direction === "tail"
      ? {
          entries: [{ item: { type: "user_message", messageId: "newest" }, seqStart: 30 }],
          hasOlder: true,
          startCursor: { epoch: "e", seq: 20 },
        }
      : {
          entries: [{ item: { type: "user_message", messageId: "foreign-old" }, seqStart: 1 }],
          hasOlder: false,
          startCursor: { epoch: "e", seq: 1 },
          retirements: [{ retireFromSeq: 25, seq: 35 }],
        },
  }, { allowPartial: true });

  expect(history.entries.map(({ item }) => item?.messageId)).toEqual(["newest"]);
  expect(history.complete).toBe(false);
  expect(history.snapshot_incomplete).toBe(true);
});

test("historical retirements outside loaded seq ranges do not fail a continuous read", async () => {
  const history = await readTimelineHistory({
    refetch: async (input: any): Promise<any> => input.direction === "tail"
      ? {
          entries: [{ item: { type: "user_message", messageId: "newest" }, seqStart: 30 }],
          hasOlder: true,
          startCursor: { epoch: "e", seq: 20 },
        }
      : {
          entries: [{ item: { type: "user_message", messageId: "older" }, seqStart: 1 }],
          hasOlder: false,
          startCursor: { epoch: "e", seq: 1 },
          retirements: [{ retireFromSeq: 40, seq: 45 }],
        },
  }, { allowPartial: true });

  expect(history.entries.map(({ item }) => item?.messageId)).toEqual(["older", "newest"]);
  expect(history.complete).toBe(true);
  expect(history.snapshot_incomplete).toBeUndefined();
  expect(history.epoch).toBe("e");
});
