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
  type PlaySegment,
  reorderPlayerTracking,
  type ReorderTrackingIn,
  type TeamEnd,
  trackPlayers,
  type TrackPlayersIn,
} from "../api/client";
import type { SaveStatus } from "../lib/saveQueue";

const POLL_MS = 1000;
export const PLAYER_WINDOW_SIZE = 300;

export interface PlayerTrackingState {
  status: PlayerTrackingOut | null;
  frameData: PlayerTrackingFrameOut | undefined;
  startTracking: (options: Partial<TrackPlayersIn>) => void;
  cancelTracking: (itemId: string) => void;
  reorderTracking: (itemId: string, order: ReorderTrackingIn) => void;
  queueBusy: boolean;
  queueError: string | null;
  /**
   * Player Tracking at any frame: from a loaded window, or fetched on its own. Resolves to
   * undefined when it can't be had (no video, or the request failed).
   */
  trackingAt: (frame: number) => Promise<PlayerTrackingFrameOut | undefined>;
  /**
   * Player Tracking at a frame without waiting: the loaded frame, `null` when Tracking can't know
   * anything there (no video, or never run and nothing anchored), or `undefined` when it must be
   * fetched (including before the status has loaded).
   */
  cachedAt: (frame: number) => PlayerTrackingFrameOut | null | undefined;
}

/**
 * Watches the queue while it is visible or this Match has active work. Caches the windowed
 * detections and resolved Player positions, Zones, and Settled facts around the playhead.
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
  const windowsRef = useRef<Map<string, PlayerTrackingFramesOut>>(new Map());
  const mountedRef = useRef(true);
  const saved = saveStatus.state === "saved";
  const statusScope = useMemo(
    () =>
      (enabled || watchQueue) && saved && segments
        ? `${matchId}:${JSON.stringify(segments)}`
        : null,
    [matchId, enabled, watchQueue, saved, segments],
  );
  const status = statusScope && statusState?.scope === statusScope ? statusState.value : null;
  const statusRequest = useMemo(
    () => (statusScope === null ? null : { scope: statusScope }),
    [statusScope],
  );
  const statusRequestRef = useRef(statusRequest);
  const [queueAction, setQueueAction] = useState<{
    request: NonNullable<typeof statusRequest>;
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

  const refreshStatus = useCallback(async () => {
    if (statusRequest === null) return;
    const action = queueActionRef.current;
    if (action?.request === statusRequest && action.busy) return;
    const read = ++statusReadRef.current;
    const next = await getPlayerTracking(matchId);
    if (
      mountedRef.current &&
      statusRequestRef.current === statusRequest &&
      statusReadRef.current === read &&
      queueActionRef.current === action
    ) {
      setStatusState({ scope: statusRequest.scope, value: next });
    }
  }, [matchId, statusRequest]);

  useEffect(() => {
    void refreshStatus().catch(() => {});
  }, [refreshStatus]);

  const pollQueue = watchQueue || status?.status === "tracking";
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

  const trackedSegments = status?.tracked_segments ?? 0;
  const scope = useMemo(
    () =>
      enabled && statusScope
        ? `${statusScope}:${trackedSegments}:${trackedMotionSpans}:${JSON.stringify({
            calibrations,
            anchors,
            teamEnds,
          })}`
        : null,
    [enabled, statusScope, trackedSegments, trackedMotionSpans, calibrations, anchors, teamEnds],
  );
  // An undo can restore the same cache key while requests for that key are still in flight.
  const windowScope = useMemo(
    () => (scope === null ? null : { key: scope, pending: new Set<string>() }),
    [scope],
  );
  const windowScopeRef = useRef(windowScope);
  useLayoutEffect(() => {
    windowScopeRef.current = windowScope;
  }, [windowScope]);

  // Compute a stable frame window aligned to the active Play Segment.
  const activeSegment = segments?.find((s) => frame >= s.start_frame && frame <= s.end_frame);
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

  useEffect(() => {
    if (windowStart === null || windowEnd === null || !windowKey || !windowScope) {
      return;
    }
    const { key, pending } = windowScope;
    if (windowsRef.current.has(windowKey) || pending.has(windowKey)) return;
    pending.add(windowKey);

    getPlayerTrackingFrames(matchId, windowStart, windowEnd)
      .then((data) => {
        if (!mountedRef.current || windowScopeRef.current !== windowScope) return;
        const prefix = `${key}:`;
        setWindows((prev) => {
          const next = new Map<string, PlayerTrackingFramesOut>();
          for (const [k, v] of prev) {
            if (k.startsWith(prefix)) next.set(k, v);
          }
          next.set(windowKey, data);
          windowsRef.current = next;
          return next;
        });
      })
      .catch(() => {
        // Leave uncached so a later seek or save retries cleanly.
      })
      .finally(() => {
        pending.delete(windowKey);
      });
  }, [matchId, windowScope, windowStart, windowEnd, windowKey]);

  const mutateQueue = useCallback(
    async (action: () => Promise<PlayerTrackingOut>) => {
      if (statusRequest === null || statusRequestRef.current !== statusRequest) return;
      if (queueActionRef.current?.request === statusRequest && queueActionRef.current.busy) return;
      const pending = { request: statusRequest, busy: true, error: null };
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
          const settled = { request: statusRequest, busy: false, error };
          queueActionRef.current = settled;
          if (mountedRef.current) setQueueAction(settled);
        }
      }
    },
    [statusRequest],
  );

  const startTracking = (options: Partial<TrackPlayersIn>) =>
    void mutateQueue(() => trackPlayers(matchId, options));
  const cancelTracking = (itemId: string) =>
    void mutateQueue(() => cancelPlayerTracking(matchId, itemId));
  const reorderTracking = (itemId: string, order: ReorderTrackingIn) =>
    void mutateQueue(() => reorderPlayerTracking(matchId, itemId, order));

  const loadedAt = useCallback((at: number): PlayerTrackingFrameOut | undefined => {
    const activeWindowScope = windowScopeRef.current;
    if (activeWindowScope === null) return undefined;
    const prefix = `${activeWindowScope.key}:`;
    for (const [key, data] of windowsRef.current) {
      if (!key.startsWith(prefix)) continue;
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
        const data = await getPlayerTrackingFrames(matchId, at, at);
        return mountedRef.current && statusRequestRef.current === statusRequest
          ? data.frames[0]
          : undefined;
      } catch {
        return undefined;
      }
    },
    [enabled, matchId, statusRequest, loadedAt],
  );

  const loadedWindow = windowKey ? windows.get(windowKey) : undefined;
  const frameData =
    loadedWindow && frame >= loadedWindow.start_frame && frame <= loadedWindow.end_frame
      ? loadedWindow.frames[frame - loadedWindow.start_frame]
      : undefined;

  const currentAction = queueAction?.request === statusRequest ? queueAction : null;
  return {
    status,
    frameData,
    startTracking,
    cancelTracking,
    reorderTracking,
    queueBusy: currentAction?.busy ?? false,
    queueError: currentAction?.error ?? null,
    trackingAt,
    cachedAt,
  };
}
