import { visibleChatValues } from "./chatNavigation";
import {
  focusedSessionTab,
  readHostFocus,
  readWebWorkspaceFocusedTab,
  subscribeHostFocus,
  type SessionTab,
} from "./hostCompat";
import {
  FollowSelectionCoordinator,
  acceptWorkspaceAgentId,
  readSessionTimelinePage,
  resolveSessionTargetProgressive,
  sessionFollowCandidates,
  type FollowCoordinatorUiState,
  type FollowObservation,
  type SessionTimelinePage,
} from "./sessionFollowing";

export type ExplicitActiveSelection = { supported: boolean; agentId: string | null };

export function readFocusedSessionTab(input: {
  doc: any;
  hostId: string;
  panelWorkspaceId: string | undefined;
  candidateAgentIds: readonly string[] | undefined;
  explicitActive: ExplicitActiveSelection;
}): SessionTab | null {
  const { doc, hostId, panelWorkspaceId, candidateAgentIds, explicitActive } = input;
  const dom = focusedSessionTab(doc, undefined, candidateAgentIds);
  const layoutTab =
    hostId && panelWorkspaceId ? readWebWorkspaceFocusedTab(hostId, panelWorkspaceId) : null;
  if (dom) {
    const domAgentId = dom.agentId;
    if (
      domAgentId &&
      Array.isArray(candidateAgentIds) &&
      !candidateAgentIds.includes(domAgentId) &&
      layoutTab
    ) {
      return layoutTab;
    }
    return dom;
  }
  if (layoutTab) return layoutTab;
  const candidateId = explicitActive.supported
    ? explicitActive.agentId
    : hostId
      ? readHostFocus(hostId).focusedAgentId
      : null;
  if (!candidateId) return null;
  const verdict = acceptWorkspaceAgentId({
    agentId: candidateId,
    workspaceCandidateIds: candidateAgentIds,
    panelWorkspaceId,
  });
  return verdict === "accept" || (verdict === "unknown" && !panelWorkspaceId)
    ? { kind: "agent", agentId: candidateId }
    : null;
}

export function readWebFollowObservation(input: {
  doc: any;
  readFocusedTab: () => SessionTab | null;
}): FollowObservation {
  const { doc, readFocusedTab } = input;
  const focusTab = readFocusedTab();
  if (focusTab?.kind === "agent") {
    return { tab: focusTab, visibleValues: null };
  }
  const values = visibleChatValues(doc);
  const recheckedTab = readFocusedTab();
  if (recheckedTab?.kind === "agent") {
    return { tab: recheckedTab, visibleValues: null };
  }
  return { tab: recheckedTab, visibleValues: values };
}

export function readNativeFocusSignalForHost(input: {
  hostId: string;
  explicitActive: ExplicitActiveSelection;
}): { hasSignal: boolean; targetId: string | null } {
  const hostFocus = input.hostId
    ? readHostFocus(input.hostId)
    : { supported: false, focusedAgentId: null, hasSignal: false };
  const hasSignal = input.explicitActive.supported || (hostFocus.supported && hostFocus.hasSignal);
  const targetId = input.explicitActive.supported
    ? input.explicitActive.agentId
    : hostFocus.focusedAgentId;
  return { hasSignal, targetId };
}

export function readLiveNativeObservationForSignal(input: {
  signal: { hasSignal: boolean; targetId: string | null };
  effectiveFollowVisible: boolean;
  boundAgentId: string;
}): FollowObservation {
  const { hasSignal, targetId } = input.signal;
  if (!input.effectiveFollowVisible || !hasSignal) {
    return input.boundAgentId
      ? { tab: { kind: "agent", agentId: input.boundAgentId }, visibleValues: null }
      : { tab: null, visibleValues: null };
  }
  return {
    tab: targetId ? { kind: "agent", agentId: targetId } : null,
    visibleValues: null,
  };
}

export type FollowTimelineCache = {
  getKnownTimelineIds: (id: string) => readonly string[] | undefined;
  getFreshCompleteIds: (id: string, nowMs: number) => { ids: string[]; complete: boolean } | undefined;
  getFreshTailPage: (id: string, nowMs: number) => SessionTimelinePage | undefined;
  setTailPage: (id: string, page: SessionTimelinePage) => void;
  setCompleteIds: (id: string, ids: string[]) => void;
  removeTailPage: (id: string) => void;
};

export type FollowAgentHandle = {
  timeline: any;
  refresh: () => Promise<unknown>;
  current: () => { workspaceId?: string | null } | null | undefined;
};

export type SessionFollowSyncDeps = {
  coordinator: FollowSelectionCoordinator;
  doc: any;
  hasDocument: boolean;
  hostId: string;
  panelWorkspaceId: string | undefined;
  candidateAgentIds: readonly string[] | undefined;
  boundAgentId: string;
  effectiveFollowVisible: boolean;
  getExplicitActive: () => ExplicitActiveSelection;
  getScopeAgentIds: () => string[];
  getAgentHandle: (id: string) => FollowAgentHandle;
  cache: FollowTimelineCache;
  onApplyUiState: (next: FollowCoordinatorUiState) => void;
  onClearTransientOverlays: () => void;
  onSetActionBlocked: (blocked: boolean) => void;
  onEnterSwitchingUi: () => void;
  subscribeFocus?: (hostId: string, listener: () => void) => () => void;
  readPage?: typeof readSessionTimelinePage;
  now?: () => number;
};

export type SessionFollowSyncController = {
  start: () => () => void;
  probeLiveChange: () => boolean;
  retry: () => void;
  runTick: (followUpDepth?: number) => Promise<void>;
};

export function isEditableKeyTarget(target: any): boolean {
  const tag = typeof target?.tagName === "string" ? target.tagName.toUpperCase() : "";
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(target?.isContentEditable);
}

export function createSessionFollowSyncController(
  deps: SessionFollowSyncDeps,
): SessionFollowSyncController {
  const {
    coordinator,
    doc,
    hasDocument,
    hostId,
    panelWorkspaceId,
    candidateAgentIds,
    boundAgentId,
    effectiveFollowVisible,
    getExplicitActive,
    getScopeAgentIds,
    getAgentHandle,
    cache,
    onApplyUiState,
    onClearTransientOverlays,
    onSetActionBlocked,
    onEnterSwitchingUi,
  } = deps;
  const subscribeFocus = deps.subscribeFocus ?? subscribeHostFocus;
  const readPage = deps.readPage ?? readSessionTimelinePage;
  const now = deps.now ?? Date.now;

  let cancelled = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let rafId: number | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  // Web: DOM tab wins; layout-state and workspace-verified heartbeat focus back up compact/empty chats.
  const readFocusedTab = (): SessionTab | null =>
    readFocusedSessionTab({
      doc,
      hostId,
      panelWorkspaceId,
      candidateAgentIds,
      explicitActive: getExplicitActive(),
    });

  const readWebObservation = (): FollowObservation =>
    readWebFollowObservation({ doc, readFocusedTab });

  const readNativeFocusSignal = () =>
    readNativeFocusSignalForHost({
      hostId,
      explicitActive: getExplicitActive(),
    });

  const readLiveNativeObservation = (): FollowObservation =>
    readLiveNativeObservationForSignal({
      signal: readNativeFocusSignal(),
      effectiveFollowVisible,
      boundAgentId,
    });

  const applyLiveSuspension = (showSwitchingUi: boolean, blocked: boolean) => {
    clearRetryTimer();
    onSetActionBlocked(blocked);
    if (showSwitchingUi) {
      onClearTransientOverlays();
      onEnterSwitchingUi();
    }
  };

  const scheduleTick = () => {
    if (cancelled || debounceTimer !== null) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (cancelled) return;
      if (typeof requestAnimationFrame === "function") {
        if (rafId !== null) return;
        rafId = requestAnimationFrame(() => {
          rafId = null;
          if (!cancelled) void runTick();
        });
      } else {
        void runTick();
      }
    }, 60);
  };

  const handleLiveChange = (scheduleIfChanged: boolean): boolean => {
    if (cancelled || !effectiveFollowVisible) return coordinator.getState().actionBlocked;
    if (hasDocument) {
      const res = coordinator.observeLiveChange(
        readWebObservation(),
        effectiveFollowVisible,
        cache.getKnownTimelineIds,
      );
      if (res.invalidatedInFlight || res.enteredSwitching) {
        applyLiveSuspension(res.enteredSwitching, res.state.actionBlocked);
        if (scheduleIfChanged) scheduleTick();
      }
      return res.state.actionBlocked;
    }
    const { hasSignal, targetId } = readNativeFocusSignal();
    if (!hasSignal) return coordinator.getState().actionBlocked;
    if (targetId !== null) {
      const verdict = acceptWorkspaceAgentId({
        agentId: targetId,
        workspaceCandidateIds: candidateAgentIds,
        panelWorkspaceId,
      });
      if (verdict !== "accept") {
        return coordinator.getState().actionBlocked;
      }
    }
    const res = coordinator.observeLiveChange(
      {
        tab: targetId ? { kind: "agent", agentId: targetId } : null,
        visibleValues: null,
      },
      effectiveFollowVisible,
    );
    if (res.invalidatedInFlight || res.enteredSwitching) {
      applyLiveSuspension(res.enteredSwitching, res.state.actionBlocked);
      if (scheduleIfChanged) scheduleTick();
    }
    return res.state.actionBlocked;
  };

  const resolveFollowResult = async (
    startObs: FollowObservation,
    generation: number,
    needsTimelineScan: boolean,
  ): Promise<Awaited<ReturnType<typeof resolveSessionTargetProgressive>> | null> => {
    if (needsTimelineScan) {
      return resolveSessionTargetProgressive({
        followVisible: effectiveFollowVisible,
        boundAgentId,
        visibleValues: [...(startObs.visibleValues ?? [])],
        candidates: sessionFollowCandidates(candidateAgentIds, getScopeAgentIds()),
        getCachedTimelineIds: (id) => cache.getFreshCompleteIds(id, now()),
        getCachedTailPage: (id) => cache.getFreshTailPage(id, now()),
        loadPage: (id, cursor) => readPage(getAgentHandle(id).timeline, cursor),
        onTailLoaded: (id, page) => cache.setTailPage(id, page),
        onCompleteTimelineIds: (id, ids) => cache.setCompleteIds(id, ids),
        isStale: () => cancelled || !coordinator.isCurrent(generation),
      });
    }
    if (!effectiveFollowVisible) {
      return {
        targetId: boundAgentId || null,
        confirmed: true,
        incompleteIds: [],
        failedIds: [],
      };
    }
    if (startObs.tab?.kind !== "agent") {
      return {
        targetId: null,
        confirmed: true,
        incompleteIds: [],
        failedIds: [],
      };
    }
    return null;
  };

  const applySelection = async (
    startObs: FollowObservation,
    readLiveObs: () => FollowObservation,
    followUpDepth = 0,
  ) => {
    const attempt = coordinator.beginAttempt(
      startObs,
      effectiveFollowVisible,
      cache.getKnownTimelineIds,
    );
    if (attempt.kind === "dedup") return;

    const needsTimelineScan =
      effectiveFollowVisible &&
      startObs.tab?.kind !== "agent" &&
      Boolean(startObs.visibleValues && startObs.visibleValues.length > 0);
    if (attempt.enteredSwitching) {
      applyLiveSuspension(needsTimelineScan, attempt.state.actionBlocked);
    }

    let followResult: Awaited<ReturnType<typeof resolveSessionTargetProgressive>> | null = null;
    try {
      followResult = await resolveFollowResult(startObs, attempt.generation, needsTimelineScan);
    } catch {
      coordinator.abortAttempt(attempt.generation);
      return;
    }

    if (cancelled) {
      coordinator.abortAttempt(attempt.generation);
      return;
    }

    const outcome = coordinator.commitAttempt({
      generation: attempt.generation,
      startObservation: startObs,
      startSnapshotKey: attempt.snapshotKey,
      liveObservation: readLiveObs(),
      followVisible: effectiveFollowVisible,
      followResult,
      boundAgentId,
      getKnownAgentTimelineIds: cache.getKnownTimelineIds,
    });

    if (!outcome.committed) {
      if (outcome.enteredSwitching) {
        applyLiveSuspension(true, outcome.state.actionBlocked);
      }
      if (outcome.needsFollowUp && !cancelled) {
        if (followUpDepth < 2) {
          void runTick(followUpDepth + 1);
        } else {
          scheduleTick();
        }
      }
      return;
    }

    if (!outcome.state.retryable) {
      clearRetryTimer();
    } else {
      for (const failedId of outcome.state.failedIds) {
        cache.removeTailPage(failedId);
      }
      onClearTransientOverlays();
      if (retryTimer === null) {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          if (!cancelled) void runTick();
        }, 1500);
      }
    }
    onApplyUiState(outcome.state);
  };

  const resolveNativeTick = async (followUpDepth: number) => {
    const { hasSignal, targetId } = readNativeFocusSignal();
    if (effectiveFollowVisible && hasSignal) {
      if (targetId === null) {
        await applySelection(
          { tab: null, visibleValues: null },
          readLiveNativeObservation,
          followUpDepth,
        );
        return;
      }
      let verdict = acceptWorkspaceAgentId({
        agentId: targetId,
        workspaceCandidateIds: candidateAgentIds,
        panelWorkspaceId,
      });
      if (verdict === "unknown") {
        const preRefreshGen = coordinator.getGeneration();
        try {
          const handle = getAgentHandle(targetId);
          await handle.refresh();
          if (cancelled || !coordinator.isCurrent(preRefreshGen)) return;
          const liveNow = readLiveNativeObservation();
          if (liveNow.tab?.agentId !== targetId) {
            scheduleTick();
            return;
          }
          verdict = acceptWorkspaceAgentId({
            agentId: targetId,
            workspaceCandidateIds: candidateAgentIds,
            agentWorkspaceId: handle.current()?.workspaceId ?? null,
            panelWorkspaceId,
          });
        } catch {
          verdict = "reject";
        }
      }
      if (cancelled) return;
      if (verdict !== "accept") {
        if (!coordinator.getState().followResolved) {
          const fallbackObs: FollowObservation = boundAgentId
            ? { tab: { kind: "agent", agentId: boundAgentId }, visibleValues: null }
            : { tab: null, visibleValues: null };
          await applySelection(fallbackObs, () => fallbackObs, followUpDepth);
        }
        return;
      }
      await applySelection(
        { tab: { kind: "agent", agentId: targetId }, visibleValues: null },
        readLiveNativeObservation,
        followUpDepth,
      );
      return;
    }
    const pinnedObs: FollowObservation = boundAgentId
      ? { tab: { kind: "agent", agentId: boundAgentId }, visibleValues: null }
      : { tab: null, visibleValues: null };
    await applySelection(pinnedObs, readLiveNativeObservation, followUpDepth);
  };

  const runTick = async (followUpDepth = 0) => {
    if (cancelled) return;
    if (!hasDocument) {
      await resolveNativeTick(followUpDepth);
      return;
    }
    const startObs = readWebObservation();
    await applySelection(startObs, readWebObservation, followUpDepth);
  };

  const retry = () => {
    if (!cancelled) {
      clearRetryTimer();
      void runTick();
    }
  };

  const start = () => {
    const onLiveEvent = () => {
      if (cancelled) return;
      handleLiveChange(false);
      scheduleTick();
    };
    const unsubscribe = hostId ? subscribeFocus(hostId, onLiveEvent) : () => {};
    let observer: { disconnect: () => void } | null = null;
    const ObserverCtor = (globalThis as Record<string, any>).MutationObserver;
    const observeRoot = (doc as any)?.body ?? (doc as any)?.documentElement;
    if (hasDocument && typeof ObserverCtor === "function" && observeRoot) {
      try {
        const instance = new ObserverCtor(onLiveEvent);
        instance.observe(observeRoot, {
          subtree: true,
          attributes: true,
          attributeFilter: ["aria-selected", "aria-hidden", "data-testid"],
        });
        observer = instance;
      } catch {
        observer = null;
      }
    }
    const win = (doc as any)?.defaultView;
    const onUiActivity = () => onLiveEvent();
    const onKeyUp = (ev: any) => {
      if (isEditableKeyTarget(ev?.target)) return;
      onLiveEvent();
    };
    if (hasDocument && typeof (doc as any)?.addEventListener === "function") {
      (doc as any).addEventListener("click", onUiActivity, true);
      (doc as any).addEventListener("keyup", onKeyUp, true);
    }
    if (win && typeof win.addEventListener === "function") {
      win.addEventListener("popstate", onUiActivity);
      win.addEventListener("focus", onUiActivity);
    }
    void runTick();
    const timer = hasDocument
      ? setInterval(() => {
          if ((doc as any)?.visibilityState === "hidden" || (doc as any)?.hidden === true) {
            return;
          }
          void runTick();
        }, 3000)
      : undefined;

    return () => {
      cancelled = true;
      coordinator.invalidateInFlight();
      clearRetryTimer();
      if (debounceTimer !== null) clearTimeout(debounceTimer);
      if (rafId !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
      observer?.disconnect();
      if (hasDocument && typeof (doc as any)?.removeEventListener === "function") {
        (doc as any).removeEventListener("click", onUiActivity, true);
        (doc as any).removeEventListener("keyup", onKeyUp, true);
      }
      if (win && typeof win.removeEventListener === "function") {
        win.removeEventListener("popstate", onUiActivity);
        win.removeEventListener("focus", onUiActivity);
      }
      unsubscribe();
      clearInterval(timer);
    };
  };

  return {
    start,
    probeLiveChange: () => handleLiveChange(true),
    retry,
    runTick,
  };
}
