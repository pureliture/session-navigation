import type { QueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
  FollowSelectionCoordinator,
  type FollowCoordinatorUiState,
  type SessionTimelinePage,
} from "./sessionFollowing";
import {
  createSessionFollowSyncController,
  type ExplicitActiveSelection,
  type FollowTimelineCache,
} from "./sessionFollowSyncController";

export type UseSessionFollowSyncParams = {
  paseo: any;
  queryClient: QueryClient;
  boundAgentId: string;
  effectiveFollowVisible: boolean;
  canFollowLive: boolean;
  hasDocument: boolean;
  hostId: string;
  panelWorkspaceId: string | undefined;
  candidateAgentIds: readonly string[] | undefined;
  explicitActiveSupported: boolean;
  explicitActiveId: string | null;
  scopesRef: { current: readonly { agent_id?: string | null }[] };
  scopesSignature: string;
  onClearTransientOverlays: () => void;
};

export function createQueryClientFollowCache(queryClient: QueryClient): FollowTimelineCache {
  return {
    getKnownTimelineIds: (id: string): readonly string[] | undefined => {
      const completeEntry = queryClient.getQueryData<{ ids: string[]; complete: boolean }>([
        "session-nav-follow",
        id,
      ]);
      if (completeEntry?.ids?.length) return completeEntry.ids;
      const tailEntry = queryClient.getQueryData<SessionTimelinePage>([
        "session-nav-follow-tail",
        id,
      ]);
      return tailEntry?.ids;
    },
    getFreshCompleteIds: (id: string, nowMs: number) => {
      const entry = queryClient.getQueryData<{ ids: string[]; complete: boolean }>([
        "session-nav-follow",
        id,
      ]);
      const state = queryClient.getQueryState(["session-nav-follow", id]);
      if (!entry?.complete || !state?.dataUpdatedAt) return undefined;
      if (nowMs - state.dataUpdatedAt > 10_000) return undefined;
      return entry;
    },
    getFreshTailPage: (id: string, nowMs: number) => {
      const entry = queryClient.getQueryData<SessionTimelinePage>(["session-nav-follow-tail", id]);
      const state = queryClient.getQueryState(["session-nav-follow-tail", id]);
      if (!entry || !state?.dataUpdatedAt) return undefined;
      if (nowMs - state.dataUpdatedAt > 4_000) return undefined;
      return entry;
    },
    setTailPage: (id: string, page: SessionTimelinePage) => {
      queryClient.setQueryData(["session-nav-follow-tail", id], page);
    },
    setCompleteIds: (id: string, ids: string[]) => {
      queryClient.setQueryData(["session-nav-follow", id], { ids, complete: true });
    },
    removeTailPage: (id: string) => {
      queryClient.removeQueries({
        queryKey: ["session-nav-follow-tail", id],
        exact: true,
      });
    },
  };
}

export function useSessionFollowSync({
  paseo,
  queryClient,
  boundAgentId,
  effectiveFollowVisible,
  canFollowLive,
  hasDocument,
  hostId,
  panelWorkspaceId,
  candidateAgentIds,
  explicitActiveSupported,
  explicitActiveId,
  scopesRef,
  scopesSignature,
  onClearTransientOverlays,
}: UseSessionFollowSyncParams) {
  const latestExplicitActiveRef = useRef<ExplicitActiveSelection>({
    supported: explicitActiveSupported,
    agentId: explicitActiveId,
  });
  latestExplicitActiveRef.current = {
    supported: explicitActiveSupported,
    agentId: explicitActiveId,
  };
  const onClearTransientOverlaysRef = useRef(onClearTransientOverlays);
  onClearTransientOverlaysRef.current = onClearTransientOverlays;

  const startPendingFollow = effectiveFollowVisible && canFollowLive;
  // Paseo binds agent panels to the agent they were opened for; follow whichever session the chat shows instead.
  const followCoordinatorRef = useRef<FollowSelectionCoordinator | null>(null);
  if (!followCoordinatorRef.current) {
    followCoordinatorRef.current = new FollowSelectionCoordinator(
      startPendingFollow,
      boundAgentId,
    );
  }
  const followActionBlockedRef = useRef<boolean>(startPendingFollow);
  const probeLiveFollowChangeRef = useRef<(() => boolean) | null>(null);
  const [followedId, setFollowedId] = useState<string | null>(null);
  const [inView, setInView] = useState(() => (startPendingFollow ? false : !!boundAgentId));
  const [followUncertain, setFollowUncertain] = useState(false);
  const [followSwitching, setFollowSwitching] = useState(false);
  const [followResolved, setFollowResolved] = useState(() => !startPendingFollow);
  const lastMainAgent = useRef(boundAgentId || null);
  const retryFollowRef = useRef<(() => void) | null>(null);

  const prevFollowInitKeyRef = useRef(`${boundAgentId}\0${effectiveFollowVisible}\0${canFollowLive}`);
  useEffect(() => {
    const nextInitKey = `${boundAgentId}\0${effectiveFollowVisible}\0${canFollowLive}`;
    if (prevFollowInitKeyRef.current === nextInitKey) return;
    prevFollowInitKeyRef.current = nextInitKey;
    const resetState = followCoordinatorRef.current!.reset(startPendingFollow, boundAgentId);
    followActionBlockedRef.current = resetState.actionBlocked;
    setFollowedId(resetState.agentId === boundAgentId ? null : resetState.agentId);
    setInView(resetState.inView);
    setFollowUncertain(resetState.followUncertain);
    setFollowSwitching(resetState.followSwitching);
    setFollowResolved(resetState.followResolved);
    lastMainAgent.current = boundAgentId || null;
  }, [boundAgentId, effectiveFollowVisible, canFollowLive, startPendingFollow]);

  useEffect(() => {
    const doc = "document" in globalThis ? Reflect.get(globalThis, "document") : undefined;
    if (!canFollowLive || !paseo?.agents) return;
    const coordinator = followCoordinatorRef.current!;
    const cache = createQueryClientFollowCache(queryClient);
    const applyCoordinatorUiState = (next: FollowCoordinatorUiState) => {
      followActionBlockedRef.current = next.actionBlocked;
      setFollowSwitching(next.followSwitching);
      setInView(next.inView);
      setFollowUncertain(next.followUncertain);
      if (next.agentId) lastMainAgent.current = next.agentId;
      setFollowedId(next.agentId === boundAgentId ? null : next.agentId);
      setFollowResolved(next.followResolved);
    };
    const controller = createSessionFollowSyncController({
      coordinator,
      doc,
      hasDocument,
      hostId,
      panelWorkspaceId,
      candidateAgentIds,
      boundAgentId,
      effectiveFollowVisible,
      getExplicitActive: () => latestExplicitActiveRef.current,
      getScopeAgentIds: () =>
        scopesRef.current.map((s) => s.agent_id).filter((id): id is string => !!id),
      getAgentHandle: (id) => paseo.agents.ref(id),
      cache,
      onApplyUiState: applyCoordinatorUiState,
      onClearTransientOverlays: () => onClearTransientOverlaysRef.current(),
      onSetActionBlocked: (blocked) => {
        followActionBlockedRef.current = blocked;
      },
      onEnterSwitchingUi: () => setFollowSwitching(true),
    });

    probeLiveFollowChangeRef.current = controller.probeLiveChange;
    retryFollowRef.current = controller.retry;
    const dispose = controller.start();
    return () => {
      retryFollowRef.current = null;
      probeLiveFollowChangeRef.current = null;
      dispose();
    };
  }, [
    paseo,
    boundAgentId,
    scopesSignature,
    queryClient,
    effectiveFollowVisible,
    candidateAgentIds,
    hasDocument,
    hostId,
    panelWorkspaceId,
    canFollowLive,
    explicitActiveSupported,
    explicitActiveId,
    scopesRef,
  ]);

  const agentId = effectiveFollowVisible
    ? inView && !followUncertain && !followSwitching
      ? (followedId ?? boundAgentId)
      : ""
    : boundAgentId;

  return {
    agentId,
    inView,
    followUncertain,
    followSwitching,
    followResolved,
    followActionBlockedRef,
    probeLiveFollowChangeRef,
    retryFollowRef,
  };
}
