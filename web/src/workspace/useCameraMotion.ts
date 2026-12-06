import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  type Calibration,
  type CameraMotionFramesOut,
  type CameraMotionOut,
  cancelCameraMotion,
  getCameraMotion,
  getCameraMotionFrames,
  type Lens,
  type PlaySegment,
  reorderCameraMotion,
  type ReorderTrackingIn,
  trackCameraMotion,
} from "../api/client";
import { unmappedRangeAt } from "../lib/calibrations";
import type { SaveStatus } from "../lib/saveQueue";

const POLL_MS = 1200;
export const WINDOW_SIZE = 4000;

interface ScopeRequest {
  scope: string;
  pendingWindows: Set<string>;
}

interface QueueAction {
  request: ScopeRequest;
  busy: boolean;
  error: string | null;
}

function needsAutoTrack(motion: CameraMotionOut): boolean {
  return (
    motion.spans.some((span) => span.calibrated && span.status === "pending") ||
    (motion.status === "idle" && motion.spans.length === 0)
  );
}

export interface CameraMotionState {
  motion: CameraMotionOut | null;
  /**
   * The tracked `court_to_image` matrix for the playhead frame:
   * - `number[][]` when the frame is tracked and mapped
   * - `null` when the frame is inside a tracked span and failed registration (unmapped)
   * - `undefined` when Camera Motion has not been loaded/tracked for this frame yet
   */
  frameMatrix: number[][] | null | undefined;
  /**
   * The lens that bends `frameMatrix`'s image into the frame (ADR 0011), or null when it maps
   * straight into the frame (no lens, or no tracked matrix).
   */
  frameLens: Lens | null;
  /** True when the playhead frame is inside a tracked span and could not be registered. */
  frameUnmapped: boolean;
  /** True while the playhead frame's tracked Camera Motion window is still loading. */
  frameLoading: boolean;
  /** Cancels one waiting or running Camera Motion queue item. */
  cancelMotion: (itemId: string) => void;
  /** Moves one waiting Camera Motion item relative to the server-wide queue. */
  reorderMotion: (itemId: string, order: ReorderTrackingIn) => void;
  /** Explicitly enqueues Camera Motion for one Play Segment (e.g. Retry or Track). */
  retryMotion: (...segments: PlaySegment[]) => void;
  /** True while a queue mutation is in flight for the current scope. */
  queueBusy: boolean;
  /** Error message from the most recent failed queue mutation for the current scope. */
  queueError: string | null;
}

/**
 * Fetches Camera Motion status, auto-triggers background tracking for calibrated pending Play
 * Segments, supports cancel/reorder/retry queue actions, and caches per-frame `court_to_image`
 * matrices for the active tracked span so scrubbing stays instant at 60 fps.
 */
export function useCameraMotion(
  matchId: string,
  enabled: boolean,
  saveStatus: SaveStatus,
  segments: PlaySegment[] | null,
  calibrations: Calibration[],
  frame: number,
  autoTrack = true,
  watchQueue = false,
): CameraMotionState {
  const [motionState, setMotionState] = useState<{
    request: ScopeRequest;
    data: CameraMotionOut;
  } | null>(null);
  const [windows, setWindows] = useState<Map<string, CameraMotionFramesOut>>(() => new Map());
  const [failedWindowKey, setFailedWindowKey] = useState<string | null>(null);
  const [queueAction, setQueueAction] = useState<QueueAction | null>(null);
  const windowsRef = useRef<Map<string, CameraMotionFramesOut>>(new Map());
  const mountedRef = useRef(true);
  const frameRef = useRef(frame);
  const queueActionRef = useRef<QueueAction | null>(null);
  const statusReadRef = useRef(0);

  const saved = saveStatus.state === "saved";
  const scope = useMemo(
    () =>
      enabled && saved && segments
        ? `${matchId}:${JSON.stringify({ segments, calibrations })}`
        : null,
    [matchId, enabled, saved, segments, calibrations],
  );
  const scopeRequest = useMemo<ScopeRequest | null>(
    () => (scope === null ? null : { scope, pendingWindows: new Set<string>() }),
    [scope],
  );
  const scopeRequestRef = useRef(scopeRequest);
  useLayoutEffect(() => {
    scopeRequestRef.current = scopeRequest;
  }, [scopeRequest]);
  useLayoutEffect(() => {
    frameRef.current = frame;
  }, [frame]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const motion =
    scopeRequest !== null && motionState?.request === scopeRequest ? motionState.data : null;
  const currentAction =
    scopeRequest !== null && queueAction?.request === scopeRequest ? queueAction : null;

  const refreshStatus = useCallback(async () => {
    const request = scopeRequest;
    if (request === null) return;
    const action = queueActionRef.current;
    if (action?.request === request && action.busy) return;
    const read = ++statusReadRef.current;
    let next = await getCameraMotion(matchId);
    const isCurrent = () =>
      mountedRef.current &&
      scopeRequestRef.current === request &&
      statusReadRef.current === read &&
      queueActionRef.current === action;
    if (!isCurrent()) return;
    if (autoTrack && needsAutoTrack(next)) {
      next = await trackCameraMotion(matchId, { priority_frame: frameRef.current });
      if (!isCurrent()) return;
    }
    setMotionState({ request, data: next });
  }, [matchId, scopeRequest, autoTrack]);

  useEffect(() => {
    if (scopeRequest === null) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const load = async () => {
      try {
        await refreshStatus();
      } catch {
        if (!cancelled) {
          timer = setTimeout(() => {
            void load();
          }, POLL_MS);
        }
      }
    };

    void load();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [scopeRequest, refreshStatus]);

  const shouldPoll =
    motion?.status === "tracking" || (watchQueue && (motion?.queue.length ?? 0) > 0);
  useEffect(() => {
    if (!shouldPoll || scopeRequest === null) return;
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
  }, [shouldPoll, scopeRequest, refreshStatus]);

  // Compute primitive window bounds so moving `frame` within the same window never re-triggers
  // or cancels an in-flight frame-window fetch.
  const activeSpan = motion?.spans.find(
    (s) => s.tracked && frame >= s.start_frame && frame <= s.end_frame,
  );
  let windowStart: number | null = null;
  let windowEnd: number | null = null;
  if (activeSpan) {
    const spanLen = activeSpan.end_frame - activeSpan.start_frame + 1;
    if (spanLen <= WINDOW_SIZE) {
      windowStart = activeSpan.start_frame;
      windowEnd = activeSpan.end_frame;
    } else {
      const chunk = Math.floor((frame - activeSpan.start_frame) / WINDOW_SIZE);
      windowStart = activeSpan.start_frame + chunk * WINDOW_SIZE;
      windowEnd = Math.min(activeSpan.end_frame, windowStart + WINDOW_SIZE - 1);
    }
  }
  const windowKey =
    windowStart !== null && windowEnd !== null && scopeRequest
      ? `${scopeRequest.scope}:${windowStart}-${windowEnd}`
      : null;

  useEffect(() => {
    if (windowStart === null || windowEnd === null || !windowKey || !scopeRequest) {
      return;
    }
    const { scope: requestScope, pendingWindows } = scopeRequest;
    if (windowsRef.current.has(windowKey) || pendingWindows.has(windowKey)) return;
    pendingWindows.add(windowKey);

    getCameraMotionFrames(matchId, windowStart, windowEnd)
      .then((data) => {
        if (!mountedRef.current || scopeRequestRef.current !== scopeRequest) return;
        const prefix = `${requestScope}:`;
        setFailedWindowKey((prev) => (prev === windowKey ? null : prev));
        setWindows((prev) => {
          const next = new Map<string, CameraMotionFramesOut>();
          for (const [k, v] of prev) {
            if (k.startsWith(prefix)) next.set(k, v);
          }
          next.set(windowKey, data);
          windowsRef.current = next;
          return next;
        });
      })
      .catch(() => {
        // Leave uncached so a later seek or refresh can retry, without falling back to a static fit.
        if (mountedRef.current && scopeRequestRef.current === scopeRequest) {
          setFailedWindowKey(windowKey);
        }
      })
      .finally(() => {
        pendingWindows.delete(windowKey);
      });
  }, [matchId, scopeRequest, windowStart, windowEnd, windowKey]);

  const mutateQueue = useCallback(
    async (action: () => Promise<CameraMotionOut>): Promise<void> => {
      const request = scopeRequest;
      if (request === null || scopeRequestRef.current !== request) return;
      if (queueActionRef.current?.request === request && queueActionRef.current.busy) return;
      const pending: QueueAction = { request, busy: true, error: null };
      queueActionRef.current = pending;
      setQueueAction(pending);
      let error: string | null = null;
      try {
        const next = await action();
        if (mountedRef.current && scopeRequestRef.current === request) {
          setMotionState({ request, data: next });
        }
      } catch (cause) {
        error = cause instanceof Error ? cause.message : "Could not update Camera Motion";
      } finally {
        if (scopeRequestRef.current === request && queueActionRef.current === pending) {
          const settled: QueueAction = { ...pending, busy: false, error };
          queueActionRef.current = settled;
          if (mountedRef.current) setQueueAction(settled);
        }
      }
    },
    [scopeRequest],
  );

  const cancelMotion = useCallback(
    (itemId: string) => {
      void mutateQueue(() => cancelCameraMotion(matchId, itemId));
    },
    [matchId, mutateQueue],
  );
  const reorderMotion = useCallback(
    (itemId: string, order: ReorderTrackingIn) => {
      void mutateQueue(() => reorderCameraMotion(matchId, itemId, order));
    },
    [matchId, mutateQueue],
  );
  const retryMotion = useCallback(
    (...failed: PlaySegment[]) => {
      void mutateQueue(() => trackCameraMotion(matchId, { segments: failed }));
    },
    [matchId, mutateQueue],
  );

  const loadedWindow = windowKey ? windows.get(windowKey) : undefined;
  const unmappedFromSummary = Boolean(motion && unmappedRangeAt(motion.unmapped_ranges, frame));
  const windowFailed = windowKey !== null && failedWindowKey === windowKey;
  const frameLoading =
    Boolean(activeSpan) && !loadedWindow && !unmappedFromSummary && !windowFailed;

  let frameMatrix: number[][] | null | undefined;
  let frameLens: Lens | null = null;
  let frameUnmapped = unmappedFromSummary;
  if (loadedWindow && frame >= loadedWindow.start_frame && frame <= loadedWindow.end_frame) {
    const idx = frame - loadedWindow.start_frame;
    if (loadedWindow.unmapped[idx]) {
      frameMatrix = null;
      frameUnmapped = true;
    } else if (loadedWindow.court_to_image[idx]) {
      frameMatrix = loadedWindow.court_to_image[idx];
      frameLens = loadedWindow.lens[idx] ?? null;
      frameUnmapped = false;
    }
  } else if (unmappedFromSummary || windowFailed) {
    frameMatrix = null;
  }

  return {
    motion,
    frameMatrix,
    frameLens,
    frameUnmapped,
    frameLoading,
    cancelMotion,
    reorderMotion,
    retryMotion,
    queueBusy: currentAction?.busy ?? false,
    queueError: currentAction?.error ?? null,
  };
}
