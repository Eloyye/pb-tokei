import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  type Calibration,
  cancelPlayerTracking,
  getPlayerTracking,
  getPlayerTrackingFrames,
  type PlayerAnchor,
  type PlayerTrackingFrameOut,
  type PlayerTrackingFramesOut,
  type PlayerTrackingOut,
  type PlayerTrackingSpanOut,
  type PlaySegment,
  reorderPlayerTracking,
  type ReorderTrackingIn,
  retryLayer2Solve,
  subscribeBallModelChange,
  type TaskKind,
  type TeamEnd,
  trackPlayers,
  type TrackPlayersIn,
} from "../api/client";
import type { SaveStatus } from "../lib/saveQueue";
import { sameSegment, segmentAt } from "../lib/segments";

const POLL_MS = 1000;
export const PLAYER_WINDOW_SIZE = 300;

type QueueActionTarget = { segments: PlaySegment[] } | { itemId: string } | null;
/** What Track now queues for one Play Segment. */
export type TrackKinds = TaskKind | "both";
type WindowScope = { key: string; pending: Set<string> };

export interface PlayerTrackingState {
  status: PlayerTrackingOut | null;
  playhead: {
    /** Keeps the last status for the same recording segments while a save is pending. */
    status: PlayerTrackingOut | null;
    span: PlayerTrackingSpanOut | undefined;
    error: string | null;
  };
  frameData: PlayerTrackingFrameOut | undefined;
  startTracking: (options: Partial<TrackPlayersIn>) => Promise<string | null>;
  /** Puts one Play Segment first in the queue as one action, its Players ahead of its ball. */
  trackSegment: (segment: PlaySegment, kinds: TrackKinds) => void;
  cancelTracking: (itemId: string) => void;
  /** Cancels a Play Segment's items in order as one action. */
  cancelSegment: (segment: PlaySegment, itemIds: readonly [string, ...string[]]) => void;
  /** Cancels several queue items, one after another. */
  cancelItems: (ids: readonly string[]) => void;
  reorderTracking: (itemId: string, order: ReorderTrackingIn) => void;
  /** The loaded window's Layer 2 solve, or null before a window loads. */
  windowSolve: PlayerTrackingFramesOut["solve"] | null;
  /** Starts a failed Layer 2 solve again and re-reads the loaded window. */
  retrySolve: () => void;
  queueBusy: boolean;
  queueError: string | null;
  /**
   * Player Tracking at any frame: from a loaded window, or fetched on its own, waiting while its
   * Layer 2 solve runs. Resolves to undefined when it can't be had (no video, the solve failed,
   * or the request failed).
   */
  trackingAt: (frame: number) => Promise<PlayerTrackingFrameOut | undefined>;
  /**
   * Player Tracking at a frame without waiting: the loaded frame of a finished solve, `null` when
   * Tracking can't know anything there (no video, or never run and nothing anchored), or
   * `undefined` when it must be fetched (including before the status has loaded or while the
   * solve runs).
   */
  cachedAt: (frame: number) => PlayerTrackingFrameOut | null | undefined;
}

/**
 * Watches the queue while it is visible, this Match has active work, or the Play Segment at the
 * playhead is untracked. Caches windowed detections and resolved Player facts around the playhead.
 */
export function usePlayerTracking(
  matchId: string,
  enabled: boolean,
  saveStatus: SaveStatus,
  segments: PlaySegment[] | null,
  calibrations: Calibration[],
  anchors: PlayerAnchor[],
  teamEnds: TeamEnd[],
  trackedMotionSpans: number,
  frame: number,
  watchQueue = false,
): PlayerTrackingState {
  const [statusState, setStatusState] = useState<{
    scope: string;
    value: PlayerTrackingOut;
  } | null>(null);
  const [windows, setWindows] = useState<Map<string, PlayerTrackingFramesOut>>(() => new Map());
  const [failedWindowKey, setFailedWindowKey] = useState<string | null>(null);
  const windowsRef = useRef<Map<string, PlayerTrackingFramesOut>>(new Map());
  const mountedRef = useRef(true);
  const saved = saveStatus.state === "saved";
  const canReadStatus = enabled || watchQueue;
  const statusScope = useMemo(
    () => (canReadStatus && segments ? `${matchId}:${JSON.stringify(segments)}` : null),
    [matchId, canReadStatus, segments],
  );
  const displayStatus = statusState?.scope === statusScope ? statusState.value : null;
  const status = saved ? displayStatus : null;
  const activeSegment = segments ? segmentAt(segments, frame) : undefined;
  const activeSpan =
    activeSegment && displayStatus?.spans.find((span) => sameSegment(span, activeSegment));
  const statusRequest = useMemo(
    () => (saved && statusScope !== null ? { scope: statusScope } : null),
    [saved, statusScope],
  );
  const statusRequestRef = useRef(statusRequest);
  const [queueAction, setQueueAction] = useState<{
    request: NonNullable<typeof statusRequest>;
    target: QueueActionTarget;
    busy: boolean;
    error: string | null;
  } | null>(null);
  const queueActionRef = useRef<typeof queueAction>(null);
  const statusReadRef = useRef(0);
  useLayoutEffect(() => {
    statusRequestRef.current = statusRequest;
  }, [statusRequest]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const trackedSegments = status?.tracked_segments ?? 0;
  const scope = useMemo(
    () =>
      enabled && saved && statusScope
        ? `${statusScope}:${trackedSegments}:${trackedMotionSpans}:${JSON.stringify({
            calibrations,
            anchors,
            teamEnds,
          })}`
        : null,
    [
      enabled,
      saved,
      statusScope,
      trackedSegments,
      trackedMotionSpans,
      calibrations,
      anchors,
      teamEnds,
    ],
  );
  // An undo can restore the same cache key while requests for that key are still in flight.
  const windowScope = useMemo<WindowScope | null>(
    () => (scope === null ? null : { key: scope, pending: new Set<string>() }),
    [scope],
  );
  const windowScopeRef = useRef(windowScope);
  useLayoutEffect(() => {
    windowScopeRef.current = windowScope;
  }, [windowScope]);

  // Compute a stable frame window aligned to the active Play Segment.
  let windowStart: number | null = null;
  let windowEnd: number | null = null;
  if (activeSegment && (trackedSegments > 0 || anchors.length > 0 || teamEnds.length > 0)) {
    const len = activeSegment.end_frame - activeSegment.start_frame + 1;
    if (len <= PLAYER_WINDOW_SIZE) {
      windowStart = activeSegment.start_frame;
      windowEnd = activeSegment.end_frame;
    } else {
      const chunk = Math.floor((frame - activeSegment.start_frame) / PLAYER_WINDOW_SIZE);
      windowStart = activeSegment.start_frame + chunk * PLAYER_WINDOW_SIZE;
      windowEnd = Math.min(activeSegment.end_frame, windowStart + PLAYER_WINDOW_SIZE - 1);
    }
  }
  const windowKey =
    windowStart !== null && windowEnd !== null && scope
      ? `${scope}:${windowStart}-${windowEnd}`
      : null;

  // Resolves true once the window is stored, and false when nothing was stored.
  const requestWindow = useCallback(
    (requestScope: WindowScope, key: string, start: number, end: number): Promise<boolean> => {
      const { pending } = requestScope;
      if (pending.has(key)) return Promise.resolve(false);
      pending.add(key);
      return getPlayerTrackingFrames(matchId, start, end)
        .then((data) => {
          if (!mountedRef.current || windowScopeRef.current !== requestScope) return false;
          setFailedWindowKey((failed) => (failed === key ? null : failed));
          const prefix = `${requestScope.key}:`;
          setWindows((prev) => {
            const next = new Map<string, PlayerTrackingFramesOut>();
            for (const [k, v] of prev) {
              if (k.startsWith(prefix)) next.set(k, v);
            }
            next.set(key, data);
            windowsRef.current = next;
            return next;
          });
          return true;
        })
        .catch(() => {
          if (mountedRef.current && windowScopeRef.current === requestScope) {
            setFailedWindowKey(key);
          }
          return false;
        })
        .finally(() => {
          pending.delete(key);
        });
    },
    [matchId],
  );

  useEffect(() => {
    if (windowStart === null || windowEnd === null || !windowKey || !windowScope) return;
    if (windowsRef.current.has(windowKey)) return;
    // A failed request leaves the window uncached, so a later seek or save asks again.
    void requestWindow(windowScope, windowKey, windowStart, windowEnd);
  }, [requestWindow, windowScope, windowStart, windowEnd, windowKey]);

  const loadedWindow = windowKey ? windows.get(windowKey) : undefined;
  // After an edit, the playhead's window is loaded only for the old inputs until the new one
  // arrives: its positions are outdated, so count them as solving.
  const windowOutdated =
    windowKey !== null &&
    loadedWindow === undefined &&
    failedWindowKey !== windowKey &&
    [...windows.values()].some(
      (stored) => stored.start_frame === windowStart && stored.end_frame === windowEnd,
    );
  const windowSolve = loadedWindow?.solve ?? (windowOutdated ? "solving" : null);

  const solveRead = windowSolve ?? "idle";
  const statusRead = useMemo(
    () => ({ request: statusRequest, activeSegment, trackedMotionSpans, solveRead }),
    [statusRequest, activeSegment, trackedMotionSpans, solveRead],
  );
  const refreshStatus = useCallback(async () => {
    const { request } = statusRead;
    if (request === null) return;
    const action = queueActionRef.current;
    if (action?.request === request && action.busy) return;
    const read = ++statusReadRef.current;
    const next = await getPlayerTracking(matchId);
    if (
      mountedRef.current &&
      statusRequestRef.current === request &&
      statusReadRef.current === read &&
      queueActionRef.current === action
    ) {
      setStatusState({ scope: request.scope, value: next });
    }
  }, [matchId, statusRead]);

  useEffect(() => {
    void refreshStatus().catch(() => {});
  }, [refreshStatus]);

  useEffect(
    () => subscribeBallModelChange(() => void refreshStatus().catch(() => {})),
    [refreshStatus],
  );

  const pollQueue =
    watchQueue ||
    status?.status === "tracking" ||
    status?.solve.state === "solving" ||
    windowSolve === "solving" ||
    (enabled && activeSegment !== undefined && (status === null || activeSpan?.tracked === false));
  useEffect(() => {
    if (!pollQueue || statusRequest === null) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const poll = () => {
      timer = setTimeout(async () => {
        await refreshStatus().catch(() => {});
        if (!cancelled) poll();
      }, POLL_MS);
    };

    poll();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [pollQueue, refreshStatus, statusRequest]);

  // A window from an outdated solve stays on screen and is asked for again until the solve lands.
  // A stored window re-runs this effect. A failed request asks again on this effect's own timer.
  useEffect(() => {
    if (loadedWindow?.solve !== "solving") return;
    if (windowStart === null || windowEnd === null || !windowKey || !windowScope) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = () => {
      timer = setTimeout(async () => {
        const stored = await requestWindow(windowScope, windowKey, windowStart, windowEnd);
        if (!stored && !stopped) poll();
      }, POLL_MS);
    };
    poll();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [loadedWindow, requestWindow, windowScope, windowStart, windowEnd, windowKey]);

  const mutateQueue = useCallback(
    async (
      target: QueueActionTarget,
      action: () => Promise<PlayerTrackingOut>,
    ): Promise<string | null> => {
      if (statusRequest === null || statusRequestRef.current !== statusRequest) {
        return "Player Tracking is not ready yet.";
      }
      if (queueActionRef.current?.request === statusRequest && queueActionRef.current.busy) {
        return "Another Player Tracking action is already in progress.";
      }
      const pending = { request: statusRequest, target, busy: true, error: null };
      queueActionRef.current = pending;
      setQueueAction(pending);
      let error: string | null = null;
      try {
        const next = await action();
        if (mountedRef.current && statusRequestRef.current === statusRequest) {
          setStatusState({ scope: statusRequest.scope, value: next });
        }
      } catch (cause) {
        error = cause instanceof Error ? cause.message : "Could not update Player Tracking";
      } finally {
        if (queueActionRef.current === pending) {
          const settled = { ...pending, busy: false, error };
          queueActionRef.current = settled;
          if (mountedRef.current) setQueueAction(settled);
        }
      }
      return error;
    },
    [statusRequest],
  );

  const startTracking = (options: Partial<TrackPlayersIn>): Promise<string | null> =>
    mutateQueue(options.segments ? { segments: options.segments } : null, () =>
      trackPlayers(matchId, options),
    );
  const trackSegment = (segment: PlaySegment, kinds: TrackKinds) => {
    const request = { segments: [segment], front: true };
    void mutateQueue({ segments: [segment] }, async () => {
      if (kinds !== "ball") {
        const queued = await trackPlayers(matchId, request);
        if (kinds !== "both") return queued;
      }
      const next = await trackPlayers(matchId, { ...request, task_kind: "ball" });
      // Each front request goes ahead of the last one, so move waiting Players ahead of the ball.
      const players = next.spans.find((span) => sameSegment(span, segment));
      return players?.status === "queued" ? trackPlayers(matchId, request) : next;
    });
  };
  const cancelTracking = (itemId: string) =>
    void mutateQueue({ itemId }, () => cancelPlayerTracking(matchId, itemId));
  const cancelSegment = (segment: PlaySegment, [first, ...rest]: readonly [string, ...string[]]) =>
    void mutateQueue({ segments: [segment] }, async () => {
      let next = await cancelPlayerTracking(matchId, first);
      for (const itemId of rest) next = await cancelPlayerTracking(matchId, itemId);
      return next;
    });
  const cancelItems = (ids: readonly string[]) =>
    void mutateQueue(null, async () => {
      let next: PlayerTrackingOut | null = null;
      for (const itemId of ids) next = await cancelPlayerTracking(matchId, itemId);
      return next ?? getPlayerTracking(matchId);
    });
  const reorderTracking = (itemId: string, order: ReorderTrackingIn) =>
    void mutateQueue({ itemId }, () => reorderPlayerTracking(matchId, itemId, order));
  const retrySolve = () =>
    void mutateQueue(null, () => retryLayer2Solve(matchId)).then((error) => {
      if (error !== null || !windowKey || !windowScope) return;
      if (windowStart === null || windowEnd === null) return;
      void requestWindow(windowScope, windowKey, windowStart, windowEnd);
    });

  const loadedAt = useCallback((at: number): PlayerTrackingFrameOut | undefined => {
    const activeWindowScope = windowScopeRef.current;
    if (activeWindowScope === null) return undefined;
    const prefix = `${activeWindowScope.key}:`;
    for (const [key, data] of windowsRef.current) {
      if (!key.startsWith(prefix) || data.solve !== "idle") continue;
      if (at >= data.start_frame && at <= data.end_frame) {
        return data.frames[at - data.start_frame];
      }
    }
    return undefined;
  }, []);

  // Until the status loads, whether anything is tracked isn't known: fetch rather than guess.
  const nothingTracked =
    !enabled ||
    (status !== null && trackedSegments === 0 && anchors.length === 0 && teamEnds.length === 0);
  const cachedAt = useCallback(
    (at: number) => loadedAt(at) ?? (nothingTracked ? null : undefined),
    [loadedAt, nothingTracked],
  );

  const trackingAt = useCallback(
    async (at: number): Promise<PlayerTrackingFrameOut | undefined> => {
      if (!enabled || statusRequest === null || statusRequestRef.current !== statusRequest) {
        return undefined;
      }
      const loaded = loadedAt(at);
      if (loaded) return loaded;
      try {
        let data = await getPlayerTrackingFrames(matchId, at, at);
        while (
          data.solve === "solving" &&
          mountedRef.current &&
          statusRequestRef.current === statusRequest
        ) {
          await new Promise((resolve) => setTimeout(resolve, POLL_MS));
          data = await getPlayerTrackingFrames(matchId, at, at);
        }
        return data.solve === "idle" &&
          mountedRef.current &&
          statusRequestRef.current === statusRequest
          ? data.frames[0]
          : undefined;
      } catch {
        return undefined;
      }
    },
    [enabled, matchId, statusRequest, loadedAt],
  );

  // While an edit saves and its new window loads, the last window for the same Play Segments stays
  // on screen, so the Player boxes don't vanish under the pointer.
  const shownWindow =
    loadedWindow ??
    (statusScope !== null && (windowKey === null || failedWindowKey !== windowKey)
      ? [...windows].findLast(
          ([key, stored]) =>
            key.startsWith(`${statusScope}:`) &&
            frame >= stored.start_frame &&
            frame <= stored.end_frame,
        )?.[1]
      : undefined);
  const frameData =
    shownWindow && frame >= shownWindow.start_frame && frame <= shownWindow.end_frame
      ? shownWindow.frames[frame - shownWindow.start_frame]
      : undefined;

  const currentAction = queueAction?.request === statusRequest ? queueAction : null;
  const target = currentAction?.target;
  const actionMatchesPlayhead =
    target &&
    ("itemId" in target
      ? target.itemId === activeSpan?.item_id
      : activeSegment && target.segments.some((wanted) => sameSegment(wanted, activeSegment)));
  return {
    status,
    playhead: {
      status: displayStatus,
      span: activeSpan,
      error: actionMatchesPlayhead ? (currentAction?.error ?? null) : null,
    },
    frameData,
    startTracking,
    trackSegment,
    cancelTracking,
    cancelSegment,
    cancelItems,
    reorderTracking,
    windowSolve,
    retrySolve,
    queueBusy: currentAction?.busy ?? false,
    queueError: currentAction?.error ?? null,
    trackingAt,
    cachedAt,
  };
}
