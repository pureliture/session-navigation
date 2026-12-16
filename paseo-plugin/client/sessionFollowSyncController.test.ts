import { describe, expect, test } from "bun:test";
import { FollowSelectionCoordinator, type SessionTimelinePage } from "./sessionFollowing";
import {
  createSessionFollowSyncController,
  isEditableKeyTarget,
  readLiveNativeObservationForSignal,
  type FollowTimelineCache,
} from "./sessionFollowSyncController";

function makeMemoryCache(): {
  cache: FollowTimelineCache;
  complete: Map<string, string[]>;
  tail: Map<string, SessionTimelinePage>;
  removedTails: string[];
} {
  const complete = new Map<string, string[]>();
  const tail = new Map<string, SessionTimelinePage>();
  const removedTails: string[] = [];
  const cache: FollowTimelineCache = {
    getKnownTimelineIds: (id) => complete.get(id) ?? tail.get(id)?.ids,
    getFreshCompleteIds: (id) => {
      const ids = complete.get(id);
      return ids ? { ids, complete: true } : undefined;
    },
    getFreshTailPage: (id) => tail.get(id),
    setTailPage: (id, page) => {
      tail.set(id, page);
    },
    setCompleteIds: (id, ids) => {
      complete.set(id, ids);
    },
    removeTailPage: (id) => {
      tail.delete(id);
      removedTails.push(id);
    },
  };
  return { cache, complete, tail, removedTails };
}

describe("sessionFollowSyncController", () => {
  test("isEditableKeyTarget filters form inputs and contentEditable elements", () => {
    expect(isEditableKeyTarget({ tagName: "input" })).toBe(true);
    expect(isEditableKeyTarget({ tagName: "TEXTAREA" })).toBe(true);
    expect(isEditableKeyTarget({ tagName: "Select" })).toBe(true);
    expect(isEditableKeyTarget({ tagName: "DIV", isContentEditable: true })).toBe(true);
    expect(isEditableKeyTarget({ tagName: "DIV", isContentEditable: false })).toBe(false);
    expect(isEditableKeyTarget({ tagName: "BUTTON" })).toBe(false);
    expect(isEditableKeyTarget(null)).toBe(false);
  });

  test("readLiveNativeObservationForSignal respects followVisible and signal presence", () => {
    expect(
      readLiveNativeObservationForSignal({
        signal: { hasSignal: true, targetId: "agent-b" },
        effectiveFollowVisible: false,
        boundAgentId: "agent-a",
      }),
    ).toEqual({ tab: { kind: "agent", agentId: "agent-a" }, visibleValues: null });

    expect(
      readLiveNativeObservationForSignal({
        signal: { hasSignal: false, targetId: "agent-b" },
        effectiveFollowVisible: true,
        boundAgentId: "agent-a",
      }),
    ).toEqual({ tab: { kind: "agent", agentId: "agent-a" }, visibleValues: null });

    expect(
      readLiveNativeObservationForSignal({
        signal: { hasSignal: true, targetId: "agent-b" },
        effectiveFollowVisible: true,
        boundAgentId: "agent-a",
      }),
    ).toEqual({ tab: { kind: "agent", agentId: "agent-b" }, visibleValues: null });

    expect(
      readLiveNativeObservationForSignal({
        signal: { hasSignal: true, targetId: null },
        effectiveFollowVisible: true,
        boundAgentId: "agent-a",
      }),
    ).toEqual({ tab: null, visibleValues: null });
  });

  test("native focus signal within workspace candidates commits immediately and unblocks actions", async () => {
    const coordinator = new FollowSelectionCoordinator(true, "agent-a");
    const { cache } = makeMemoryCache();
    const states: any[] = [];

    const controller = createSessionFollowSyncController({
      coordinator,
      doc: undefined,
      hasDocument: false,
      hostId: "host-1",
      panelWorkspaceId: "wks-1",
      candidateAgentIds: ["agent-a", "agent-b"],
      boundAgentId: "agent-a",
      effectiveFollowVisible: true,
      getExplicitActive: () => ({ supported: true, agentId: "agent-b" }),
      getScopeAgentIds: () => ["agent-a", "agent-b"],
      getAgentHandle: () => ({ timeline: null, refresh: async () => {}, current: () => null }),
      cache,
      onApplyUiState: (next) => states.push(next),
      onClearTransientOverlays: () => {},
      onSetActionBlocked: () => {},
      onEnterSwitchingUi: () => {},
      subscribeFocus: () => () => {},
    });

    await controller.runTick();
    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject({
      agentId: "agent-b",
      inView: true,
      followResolved: true,
      followSwitching: false,
      actionBlocked: false,
    });
  });

  test("native unknown focus refreshes agent metadata and rejects cross-workspace leaks", async () => {
    const coordinator = new FollowSelectionCoordinator(true, "agent-a");
    const { cache } = makeMemoryCache();
    const states: any[] = [];
    let refreshed = 0;

    const controller = createSessionFollowSyncController({
      coordinator,
      doc: undefined,
      hasDocument: false,
      hostId: "host-1",
      panelWorkspaceId: "wks-1",
      candidateAgentIds: undefined,
      boundAgentId: "agent-a",
      effectiveFollowVisible: true,
      getExplicitActive: () => ({ supported: true, agentId: "agent-other-wks" }),
      getScopeAgentIds: () => ["agent-a"],
      getAgentHandle: () => ({
        timeline: null,
        refresh: async () => {
          refreshed += 1;
        },
        current: () => ({ workspaceId: "wks-2" }),
      }),
      cache,
      onApplyUiState: (next) => states.push(next),
      onClearTransientOverlays: () => {},
      onSetActionBlocked: () => {},
      onEnterSwitchingUi: () => {},
      subscribeFocus: () => () => {},
    });

    await controller.runTick();
    expect(refreshed).toBe(1);
    expect(states).toHaveLength(1);
    // Cross-workspace candidate is rejected; initial unresolved mount falls back to bound agent.
    expect(states[0]).toMatchObject({
      agentId: "agent-a",
      inView: true,
      followResolved: true,
      actionBlocked: false,
    });
  });

  test("web progressive scan caches matched timeline and recovers after retryable failure", async () => {
    const coordinator = new FollowSelectionCoordinator(true, "agent-a");
    const { cache, complete, removedTails } = makeMemoryCache();
    const states: any[] = [];
    let overlaysCleared = 0;
    let shouldFail = true;

    const msgNode = {
      getAttribute: (name: string) => (name === "data-message-id" ? "msg-match-1" : null),
      getBoundingClientRect: () => ({ width: 200, height: 40, top: 10, bottom: 50, left: 0, right: 200 }),
      closest: () => null,
    };
    const chatRoot = {
      getBoundingClientRect: () => ({ width: 400, height: 600, top: 0, bottom: 600, left: 0, right: 400 }),
      closest: () => null,
      querySelectorAll: () => [msgNode],
    };
    const fakeDoc = {
      querySelectorAll: (sel: string) =>
        sel === '[data-testid="agent-chat-scroll"]' ? [chatRoot] : [],
      querySelector: () => null,
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    const controller = createSessionFollowSyncController({
      coordinator,
      doc: fakeDoc,
      hasDocument: true,
      hostId: "",
      panelWorkspaceId: undefined,
      candidateAgentIds: ["agent-b"],
      boundAgentId: "agent-a",
      effectiveFollowVisible: true,
      getExplicitActive: () => ({ supported: false, agentId: null }),
      getScopeAgentIds: () => ["agent-b"],
      getAgentHandle: (id) => ({ timeline: { id }, refresh: async () => {}, current: () => null }),
      cache,
      readPage: async () => {
        if (shouldFail) throw new Error("network_blip");
        return { ids: ["msg-match-1"], complete: true };
      },
      onApplyUiState: (next) => states.push(next),
      onClearTransientOverlays: () => {
        overlaysCleared += 1;
      },
      onSetActionBlocked: () => {},
      onEnterSwitchingUi: () => {},
      subscribeFocus: () => () => {},
    });

    await controller.runTick();
    expect(states[0]).toMatchObject({
      inView: false,
      followUncertain: true,
      retryable: true,
      failedIds: ["agent-a", "agent-b"],
    });
    expect(removedTails).toEqual(["agent-a", "agent-b"]);
    expect(overlaysCleared).toBeGreaterThanOrEqual(1);

    shouldFail = false;
    await controller.runTick();
    expect(states[1]).toMatchObject({
      agentId: "agent-a",
      inView: true,
      followUncertain: false,
      actionBlocked: false,
    });
    expect(complete.get("agent-a")).toEqual(["msg-match-1"]);
  });

  test("start registers and disposes DOM, window, and host focus listeners cleanly", () => {
    const coordinator = new FollowSelectionCoordinator(false, "agent-a");
    const { cache } = makeMemoryCache();
    const docAdded: string[] = [];
    const docRemoved: string[] = [];
    const winAdded: string[] = [];
    const winRemoved: string[] = [];
    let unsubscribed = false;

    const fakeWin = {
      addEventListener: (name: string) => winAdded.push(name),
      removeEventListener: (name: string) => winRemoved.push(name),
    };
    const fakeDoc = {
      defaultView: fakeWin,
      visibilityState: "visible",
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener: (name: string) => docAdded.push(name),
      removeEventListener: (name: string) => docRemoved.push(name),
    };

    const controller = createSessionFollowSyncController({
      coordinator,
      doc: fakeDoc,
      hasDocument: true,
      hostId: "host-1",
      panelWorkspaceId: undefined,
      candidateAgentIds: ["agent-a"],
      boundAgentId: "agent-a",
      effectiveFollowVisible: false,
      getExplicitActive: () => ({ supported: false, agentId: null }),
      getScopeAgentIds: () => ["agent-a"],
      getAgentHandle: () => ({ timeline: null, refresh: async () => {}, current: () => null }),
      cache,
      onApplyUiState: () => {},
      onClearTransientOverlays: () => {},
      onSetActionBlocked: () => {},
      onEnterSwitchingUi: () => {},
      subscribeFocus: () => () => {
        unsubscribed = true;
      },
    });

    const dispose = controller.start();
    expect(docAdded).toEqual(["click", "keyup"]);
    expect(winAdded).toEqual(["popstate", "focus"]);

    dispose();
    expect(docRemoved).toEqual(["click", "keyup"]);
    expect(winRemoved).toEqual(["popstate", "focus"]);
    expect(unsubscribed).toBe(true);
  });
});
