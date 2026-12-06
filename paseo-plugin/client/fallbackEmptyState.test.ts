import { expect, mock, test } from "bun:test";

mock.module("react-native", () => ({
  // Superset shared with mobileScroll.test.ts, outlineRows.test.ts, and
  // settings.test.ts: bun shares mock registrations across test files.
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  Switch: "Switch",
  TextInput: "TextInput",
  Linking: "Linking",
  Platform: "Platform",
}));

const { SessionNavEmptyRowsText } = await import("./fallbackEmptyState");

function renderedEmptyText({
  fallbackStatus,
  fallbackFetchStatus = "idle",
  hasQuery,
}: {
  fallbackStatus: "loading" | "complete" | "incomplete" | "error";
  fallbackFetchStatus?: "idle" | "fetching" | "paused";
  hasQuery: boolean;
}): string {
  const element: any = SessionNavEmptyRowsText({
    resolvedScopeKey: null,
    fallbackNeeded: true,
    agentId: "agent-1",
    // In unscoped fallback mode the scoped list query is disabled. React Query
    // v5 reports that state as pending+idle forever; it is not a real fetch.
    listQuery: { isPending: true, fetchStatus: "idle" },
    fallbackQuery: { isPending: fallbackFetchStatus === "fetching", fetchStatus: fallbackFetchStatus },
    hasQuery,
    olderStatus: fallbackStatus,
    style: "empty",
  });
  return String(element.props.children);
}

test("unscoped disabled list query does not turn partial zero search results into permanent loading", () => {
  const text = renderedEmptyText({ fallbackStatus: "incomplete", hasQuery: true });
  expect(text).toBe("No matches in the loaded history; completeness is uncertain.");
  expect(text).not.toBe("Loading outline…");
});

test("unscoped disabled list query allows complete zero search results to be final absence", () => {
  expect(renderedEmptyText({ fallbackStatus: "complete", hasQuery: true }))
    .toBe("No rows match this filter.");
});

test("unscoped disabled list query allows an empty complete session to be final absence", () => {
  expect(renderedEmptyText({ fallbackStatus: "complete", hasQuery: false }))
    .toBe("No activity recorded in this session yet.");
});

test("an actual in-flight unscoped fallback fetch still shows loading", () => {
  expect(renderedEmptyText({ fallbackStatus: "loading", fallbackFetchStatus: "fetching", hasQuery: false }))
    .toBe("Loading outline…");
});

test("an in-flight partial fallback search zero stays explicitly partial instead of final absence", () => {
  expect(renderedEmptyText({ fallbackStatus: "loading", fallbackFetchStatus: "fetching", hasQuery: true }))
    .toBe("No matches in the newest loaded activity yet — older activity is still loading.");
});
