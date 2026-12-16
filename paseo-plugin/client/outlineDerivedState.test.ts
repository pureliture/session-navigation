import { describe, expect, test } from "bun:test";
import type { Row } from "../shared/sessionNav";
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
import { buildGroupedRows } from "./outlineGrouping";

function makeRow(overrides: Partial<Row> = {}): Row {
  return {
    item_id: "item-1",
    tool_call_id: "call-1",
    kind: "tool",
    tool_name: "read_file",
    tool_input: "src/app.ts",
    status: "visible",
    version: 1,
    tokens: 100,
    bytes_size: 400,
    tokens_display: "100",
    summary_line: "NeedleAlpha summary",
    ...overrides,
  };
}

describe("outlineDerivedState", () => {
  test("extractPanelHostProps parses host id, workspaceId, and explicit activeAgentId", () => {
    expect(
      extractPanelHostProps({
        host: { id: "host-1" },
        workspaceId: "wks-1",
        activeAgentId: "agent-2",
      }),
    ).toEqual({
      hostId: "host-1",
      panelWorkspaceId: "wks-1",
      explicitActiveSupported: true,
      explicitActiveId: "agent-2",
    });

    expect(extractPanelHostProps({ activeAgentId: "" })).toEqual({
      hostId: "",
      panelWorkspaceId: undefined,
      explicitActiveSupported: true,
      explicitActiveId: null,
    });

    expect(extractPanelHostProps({})).toEqual({
      hostId: "",
      panelWorkspaceId: undefined,
      explicitActiveSupported: false,
      explicitActiveId: null,
    });
  });

  test("isDarkSurfaceColor distinguishes dark and light surface colors", () => {
    expect(isDarkSurfaceColor("#111111")).toBe(true);
    expect(isDarkSurfaceColor("#ffffff")).toBe(false);
    expect(isDarkSurfaceColor("invalid")).toBe(false);
  });

  test("computeFallbackTimelineFlags and computeSessionVisibilityFlags match panel gating rules", () => {
    expect(
      computeFallbackTimelineFlags({
        resolvedScopeKey: "hermes:s1",
        agentId: "a1",
        listData: { server_timeline: false, items: [] },
        scopes: [],
      }),
    ).toEqual({
      isHermesScope: true,
      hasServerTimeline: false,
      needsHermesFallbackMerge: true,
      needsLinkedTimeline: false,
      fallbackTimelineEnabled: true,
    });

    expect(
      computeFallbackTimelineFlags({
        resolvedScopeKey: "hermes:s1",
        agentId: "a1",
        listData: { server_timeline: true, items: [] },
        scopes: [],
      }).fallbackTimelineEnabled,
    ).toBe(false);

    expect(
      computeSessionVisibilityFlags({
        resolvedScopeKey: "hermes:s1",
        effectiveFollowVisible: true,
        inView: true,
        followUncertain: false,
        followSwitching: false,
      }),
    ).toEqual({ isSessionHiddenFromView: false, canMutateSession: true });

    expect(
      computeSessionVisibilityFlags({
        resolvedScopeKey: "hermes:s1",
        effectiveFollowVisible: true,
        inView: true,
        followUncertain: false,
        followSwitching: true,
      }),
    ).toEqual({ isSessionHiddenFromView: true, canMutateSession: false });
  });

  test("filterOutlineRows matches across item_id, tool_name, summary_line, tool_input, and tool_call_id", () => {
    const rows = [
      makeRow({ item_id: "i1", tool_name: "read_file", summary_line: "Alpha" }),
      makeRow({ item_id: "i2", tool_name: "bash", tool_input: "npm test", summary_line: "Beta" }),
      makeRow({ item_id: "i3", tool_call_id: "call_unique_99", summary_line: "Gamma" }),
    ];
    expect(filterOutlineRows(rows, "")).toHaveLength(3);
    expect(filterOutlineRows(rows, "alpha").map((r) => r.item_id)).toEqual(["i1"]);
    expect(filterOutlineRows(rows, "NPM TEST").map((r) => r.item_id)).toEqual(["i2"]);
    expect(filterOutlineRows(rows, "call_unique_99").map((r) => r.item_id)).toEqual(["i3"]);
  });

  test("buildRowLookupMaps and buildGroupIdByChildKey index rows and group children", () => {
    const rows = [
      makeRow({ item_id: "i1", tool_call_id: "c1" }),
      makeRow({ item_id: "i2", tool_call_id: "c2" }),
    ];
    const { rowIndexByRow, rowByKey } = buildRowLookupMaps(rows);
    expect(rowIndexByRow.get(rows[0])).toBe(0);
    expect(rowIndexByRow.get(rows[1])).toBe(1);
    expect(rowByKey.size).toBe(2);

    const grouped = buildGroupedRows(rows, {}, {});
    const childToGroup = buildGroupIdByChildKey(grouped, rowIndexByRow, rows);
    expect(childToGroup.size).toBe(2);
  });

  test("computeOutlineTotalsSummary switches between server totals and local filtered totals", () => {
    const hidden = makeRow({ item_id: "i1", status: "hidden", tokens: 250, bytes_size: 1000 });
    const visible = makeRow({ item_id: "i2", status: "visible", tokens: 100, bytes_size: 400 });

    const unfiltered = computeOutlineTotalsSummary({
      rows: [hidden, visible],
      rawRows: [hidden, visible],
      query: "",
      totals: { total_rows: 10, hidden_count: 1, saved_bytes: 900 },
      needsHermesFallbackMerge: false,
      fallbackPartial: false,
    });
    expect(unfiltered.entryCount).toBe(10);
    expect(unfiltered.hiddenCount).toBe(1);
    expect(unfiltered.savedTokens).toBe(250);

    const filtered = computeOutlineTotalsSummary({
      rows: [visible],
      rawRows: [hidden, visible],
      query: "i2",
      totals: { total_rows: 10, hidden_count: 1, saved_bytes: 900 },
      needsHermesFallbackMerge: false,
      fallbackPartial: false,
    });
    expect(filtered.entryCount).toBe(1);
    expect(filtered.hiddenCount).toBe(0);
  });

  test("resolveSessionContextSummary and computeActiveContextRatio prefer usageQuery over list log", () => {
    const fromUsage = resolveSessionContextSummary(
      { contextWindowUsedTokens: 5000, contextWindowMaxTokens: 20000 },
      { used_tokens: 1000, max_tokens: 10000 },
    );
    expect(fromUsage).toEqual({ used: 5000, max: 20000 });
    expect(computeActiveContextRatio(fromUsage)).toBe(0.25);

    const fromLog = resolveSessionContextSummary(null, { used_tokens: 15000, max_tokens: 10000 });
    expect(fromLog).toEqual({ used: 15000, max: 10000 });
    expect(computeActiveContextRatio(fromLog)).toBe(1);
    expect(computeActiveContextRatio(null)).toBe(0);
  });

  test("computeOutlineLoadingState and computePanelNotices handle loading, caps, and errors", () => {
    expect(
      computeOutlineLoadingState({
        resolvedScopeKey: "hermes:s1",
        agentId: "a1",
        query: "",
        needsHermesFallbackMerge: true,
        needsLinkedTimeline: false,
        listIsPending: false,
        listFetchStatus: "idle",
        listIsFetching: false,
        fallbackIsPending: false,
        fallbackFetchStatus: "fetching",
        fallbackIsFetching: true,
        hermesSettled: false,
      }),
    ).toEqual({ isLoading: false, isScrollLoading: true });

    const notices = computePanelNotices({
      effectiveFollowVisible: true,
      followResolved: true,
      followSwitching: false,
      followUncertain: false,
      inView: true,
      agentId: "a1",
      agentProvider: "hermes",
      resolvedScopeKey: "hermes:s1",
      scopesIsPending: false,
      listIsPending: false,
      listError: null,
      scopesError: null,
      capabilities: {
        hide: true,
        summarize: true,
        unhide: true,
        batch: true,
        message_hide: true,
        reason: "ready",
      } as any,
      query: "",
      rawRowCount: 5,
      groupedRowCount: 4,
      recordsCapped: true,
      notice: null,
      listData: { paused: true, paused_warning: "Adapter paused" },
    });
    expect(notices.isResolvingSession).toBe(false);
    expect(notices.capNotice).toBe("Large session: oldest tool controls omitted");
    expect(notices.pausedNotice).toBe("Adapter paused");
  });
});
