import type { usePaseo } from "@getpaseo/plugin/client";
import { CancelledError } from "@tanstack/react-query";

type PaseoAgentTimelineHandle = ReturnType<ReturnType<typeof usePaseo>["agents"]["ref"]>["timeline"];
export type TimelineHistoryHandle = Pick<PaseoAgentTimelineHandle, "refetch">;

export type TimelineHistory = {
  entries: Array<{ item?: Record<string, unknown>; seqStart?: number }>;
  complete: boolean;
  partial_error?: boolean;
  cancelled?: boolean;
  snapshot_incomplete?: boolean;
  epoch?: string;
};

export type TimelineHistoryProgress = {
  entries: TimelineHistory["entries"];
  pageCount: number;
  epoch?: string;
};

function historyEntries(entries: Awaited<ReturnType<PaseoAgentTimelineHandle["refetch"]>>["entries"]): TimelineHistory["entries"] {
  return entries.map(({ item, seqStart }) => ({ item: { ...item }, seqStart }));
}

function chronologicalEntries(pages: TimelineHistory["entries"][]): TimelineHistory["entries"] {
  const entries: TimelineHistory["entries"] = [];
  for (let i = pages.length - 1; i >= 0; i--) {
    entries.push(...pages[i]);
  }
  return entries;
}

function pageSnapshotRisk(page: unknown): boolean {
  const value = page as Record<string, unknown>;
  return Boolean(
    value.reset ||
    value.staleCursor ||
    value.gap ||
    value.rewind ||
    value.replacement
  );
}

function pageEpoch(page: unknown): string | undefined {
  const value = page as Record<string, unknown>;
  if (typeof value.epoch === "string" && value.epoch.length > 0) return value.epoch;
  const cursor = value.startCursor as { epoch?: unknown } | null | undefined;
  return typeof cursor?.epoch === "string" && cursor.epoch.length > 0 ? cursor.epoch : undefined;
}

function retirementMixesLoadedRows(page: unknown, loadedSeqs: ReadonlySet<number>): boolean {
  const retirements = (page as Record<string, unknown>).retirements;
  if (!Array.isArray(retirements)) return false;
  for (const retirement of retirements) {
    const value = retirement as Record<string, unknown>;
    const seq = value.seq;
    const retireFromSeq = value.retireFromSeq;
    if (typeof seq !== "number" || typeof retireFromSeq !== "number") continue;
    for (const loadedSeq of loadedSeqs) {
      if (loadedSeq >= retireFromSeq && loadedSeq < seq) return true;
    }
  }
  return false;
}

function addPageSeqs(entries: TimelineHistory["entries"], loadedSeqs: Set<number>): void {
  for (const entry of entries) {
    if (typeof entry.seqStart === "number") loadedSeqs.add(entry.seqStart);
  }
}

export async function readTimelineHistory(
  timeline: Pick<PaseoAgentTimelineHandle, "refetch">,
  {
    allowPartial = false,
    maxPages,
    shouldStop,
    shouldContinue,
    onProgress,
  }: {
    allowPartial?: boolean;
    maxPages?: number;
    shouldStop?: (pageEntries: TimelineHistory["entries"]) => boolean;
    shouldContinue?: () => boolean;
    onProgress?: (progress: TimelineHistoryProgress) => void;
  } = {},
): Promise<TimelineHistory> {
  if (shouldContinue?.() === false) throw new CancelledError({ revert: true });
  let page = await timeline.refetch({ direction: "tail", limit: 1000, projection: "canonical" });
  if (page.error) throw new Error(page.error);

  const pages: TimelineHistory["entries"][] = [];
  const firstPage = historyEntries(page.entries);
  const epoch = pageEpoch(page);
  const loadedSeqs = new Set<number>();
  addPageSeqs(firstPage, loadedSeqs);
  pages.push(firstPage);
  if (shouldContinue?.() === false) {
    throw new CancelledError({ revert: true });
  }
  if (page.hasOlder) {
    onProgress?.({ entries: chronologicalEntries(pages), pageCount: pages.length, epoch });
  }

  let stoppedEarly = false;
  let snapshotIncomplete = pageSnapshotRisk(page);
  if (shouldStop?.(firstPage)) {
    stoppedEarly = Boolean(page.hasOlder);
  } else {
    while (!snapshotIncomplete && page.hasOlder && page.startCursor) {
      if (shouldContinue?.() === false) {
        throw new CancelledError({ revert: true });
      }
      if (typeof maxPages === "number" && maxPages > 0 && pages.length >= maxPages) {
        stoppedEarly = true;
        break;
      }
      const cursor = page.startCursor;
      try {
        page = await timeline.refetch({ direction: "before", cursor, limit: 1000, projection: "canonical" });
        if (page.error) throw new Error(page.error);
        if (shouldContinue?.() === false) {
          throw new CancelledError({ revert: true });
        }
        const snapshotChanged = pageSnapshotRisk(page) ||
          retirementMixesLoadedRows(page, loadedSeqs) ||
          (typeof (page as any).epoch === "string" && (page as any).epoch !== cursor.epoch);
        const cursorRegressed = Boolean(
          page.startCursor &&
            (page.startCursor.epoch !== cursor.epoch ||
              page.startCursor.seq >= cursor.seq)
        );
        if (snapshotChanged || cursorRegressed) {
          snapshotIncomplete = true;
          break;
        }
        if (!page.entries.length) {
          break;
        }
        const batch = historyEntries(page.entries);
        addPageSeqs(batch, loadedSeqs);
        pages.push(batch);
        if (shouldStop?.(batch)) {
          stoppedEarly = Boolean(page.hasOlder);
          break;
        }
      } catch (error) {
        if (error instanceof CancelledError) throw error;
        if (!allowPartial) throw error;
        return { entries: chronologicalEntries(pages), complete: false, partial_error: true, ...(epoch ? { epoch } : {}) };
      }
    }
  }

  return {
    entries: chronologicalEntries(pages),
    complete: !snapshotIncomplete && !stoppedEarly && page.hasOlder === false,
    ...(snapshotIncomplete ? { snapshot_incomplete: true } : {}),
    ...(epoch ? { epoch } : {}),
  };
}
