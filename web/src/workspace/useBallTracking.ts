import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  type BallEventOut,
  type BallTrackingFrameOut,
  type BallTrackingFramesOut,
  type Calibration,
  getBallTrackingEvents,
  getBallTrackingFrames,
  isRetryable,
  type Layer2SolveState,
  type PlayerAnchor,
  type PlayerTrackingSpanOut,
  type PlaySegment,
  type TeamEnd,
  type TrackingSpanOut,
} from "../api/client";
import type { SaveStatus } from "../lib/saveQueue";
import { sameSegment, segmentAt } from "../lib/segments";

/** Frames behind the playhead drawn in the Monitor's ball trail (~0.5 s at 60 fps). */
export const BALL_TRAIL_FRAMES = 30;
/** Frames fetched per window; padded backwards by `BALL_TRAIL_FRAMES` at chunk boundaries. */
export const BALL_WINDOW_SIZE = 1000;
export const BALL_RETRY_MS = 1500;

interface WindowScope {
  key: string;
  pending: Map<string, Promise<BallTrackingFramesOut>>;
}

interface LoadedBallWindow {
  startFrame: number;
  endFrame: number;
  byFrame: Map<number, BallTrackingFrameOut>;
}

export interface BallTrackingState {
  currentPoint: BallTrackingFrameOut | null;
  trail: readonly BallTrackingFrameOut[];
}

const EMPTY_TRAIL: readonly BallTrackingFrameOut[] = [];
const EMPTY_EVENTS: readonly BallEventOut[] = [];

function trackedSpansKey(
  spans: readonly { start_frame: number; end_frame: number; tracked: boolean }[] | undefined,
): string {
  if (!spans) return "";
  return spans
    .filter((span) => span.tracked)
    .toSorted((a, b) => a.start_frame - b.start_frame || a.end_frame - b.end_frame)
    .map((span) => `${span.start_frame}-${span.end_frame}`)
    .join(",");
}

/**
 * Fetches and caches windowed Layer 2 ball points for tracked Main View Play Segments, returning
 * the playhead's point and its trailing ~0.5 s path.
 */
export function useBallTracking(
  matchId: string,
  enabled: boolean,
  saveStatus: SaveStatus,
  segments: PlaySegment[] | null,
  calibrations: Calibration[],
  trackedMotionSpans: number,
  ballSpans: readonly TrackingSpanOut[] | undefined,
  frame: number,
): BallTrackingState {
  const [windows, setWindows] = useState<Map<string, LoadedBallWindow>>(() => new Map());
  const windowsRef = useRef<Map<string, LoadedBallWindow>>(new Map());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const activeSegment = segments ? segmentAt(segments, frame) : undefined;
  const activeMainSegment = activeSegment?.camera_view === "main" ? activeSegment : undefined;
  const activeBallTracked =
    activeMainSegment !== undefined &&
    Boolean(ballSpans?.some((span) => span.tracked && sameSegment(span, activeMainSegment)));

  const trackedBallKey = useMemo(() => trackedSpansKey(ballSpans), [ballSpans]);

  const saved = saveStatus.state === "saved";
  const scope = useMemo(
    () =>
      enabled && saved && segments !== null
        ? `${matchId}:${trackedMotionSpans}:${trackedBallKey}:${JSON.stringify({
            segments,
            calibrations,
          })}`
        : null,
    [matchId, enabled, saved, segments, calibrations, trackedMotionSpans, trackedBallKey],
  );
  const windowScope = useMemo<WindowScope | null>(
    () => (scope === null ? null : { key: scope, pending: new Map() }),
    [scope],
  );
  const windowScopeRef = useRef(windowScope);
  useLayoutEffect(() => {
    windowScopeRef.current = windowScope;
  }, [windowScope]);

  let windowStart: number | null = null;
  let windowEnd: number | null = null;
  if (activeMainSegment && activeBallTracked && scope !== null) {
    const len = activeMainSegment.end_frame - activeMainSegment.start_frame + 1;
    if (len <= BALL_WINDOW_SIZE) {
      windowStart = activeMainSegment.start_frame;
      windowEnd = activeMainSegment.end_frame;
    } else {
      const chunk = Math.floor((frame - activeMainSegment.start_frame) / BALL_WINDOW_SIZE);
      const chunkStart = activeMainSegment.start_frame + chunk * BALL_WINDOW_SIZE;
      windowStart = Math.max(activeMainSegment.start_frame, chunkStart - BALL_TRAIL_FRAMES);
      windowEnd = Math.min(activeMainSegment.end_frame, chunkStart + BALL_WINDOW_SIZE - 1);
    }
  }
  const windowKey =
    windowStart !== null && windowEnd !== null && scope !== null
      ? `${scope}:${windowStart}-${windowEnd}`
      : null;

  useEffect(() => {
    if (windowStart === null || windowEnd === null || !windowKey || !windowScope) return;
    const { key: requestScope, pending } = windowScope;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    const load = () => {
      if (windowsRef.current.has(windowKey)) return;
      let request = pending.get(windowKey);
      if (request === undefined) {
        request = getBallTrackingFrames(matchId, windowStart, windowEnd);
        pending.set(windowKey, request);
        request
          .then((data) => {
            if (!mountedRef.current || windowScopeRef.current !== windowScope) return;
            const byFrame = new Map<number, BallTrackingFrameOut>();
            for (const point of data.frames) {
              byFrame.set(point.frame, point);
            }
            const loaded: LoadedBallWindow = {
              startFrame: data.start_frame,
              endFrame: data.end_frame,
              byFrame,
            };
            const prefix = `${requestScope}:`;
            setWindows((prev) => {
              const next = new Map<string, LoadedBallWindow>();
              for (const [k, v] of prev) {
                if (k.startsWith(prefix)) next.set(k, v);
              }
              next.set(windowKey, loaded);
              windowsRef.current = next;
              return next;
            });
          })
          .catch(() => {})
          .finally(() => {
            if (pending.get(windowKey) === request) pending.delete(windowKey);
          });
      }

      void request.catch((cause) => {
        if (
          !cancelled &&
          mountedRef.current &&
          windowScopeRef.current === windowScope &&
          isRetryable(cause)
        ) {
          retryTimer = setTimeout(load, BALL_RETRY_MS);
        }
      });
    };

    load();
    return () => {
      cancelled = true;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
    };
  }, [matchId, windowScope, windowStart, windowEnd, windowKey]);

  const loadedWindow = windowKey ? windows.get(windowKey) : undefined;
  if (
    !enabled ||
    activeMainSegment === undefined ||
    loadedWindow === undefined ||
    frame < loadedWindow.startFrame ||
    frame > loadedWindow.endFrame
  ) {
    return { currentPoint: null, trail: EMPTY_TRAIL };
  }

  const currentPoint = loadedWindow.byFrame.get(frame) ?? null;
  const trailStart = Math.max(activeMainSegment.start_frame, frame - BALL_TRAIL_FRAMES);
  const trail: BallTrackingFrameOut[] = [];
  for (let f = trailStart; f <= frame; f++) {
    const point = loadedWindow.byFrame.get(f);
    if (point !== undefined) trail.push(point);
  }
  return { currentPoint, trail };
}

/**
 * Fetches detected ball contacts, bounces, and net crossings across tracked Main View segments.
 * Refetches when tracking inputs or player Layer 2 solve state change, and polls while the
 * server reports `player_solve === "solving"` so hitter attribution appears once ready.
 */
export function useBallEvents(
  matchId: string,
  enabled: boolean,
  saveStatus: SaveStatus,
  segments: PlaySegment[] | null,
  calibrations: Calibration[],
  anchors: PlayerAnchor[],
  teamEnds: TeamEnd[],
  trackedMotionSpans: number,
  playerSpans: readonly PlayerTrackingSpanOut[] | undefined,
  playerSolveState: Layer2SolveState | null,
  ballSpans: readonly TrackingSpanOut[] | undefined,
): readonly BallEventOut[] {
  const [loaded, setLoaded] = useState<{
    scope: string;
    events: readonly BallEventOut[];
  } | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const trackedBallKey = useMemo(() => trackedSpansKey(ballSpans), [ballSpans]);
  const trackedPlayerKey = useMemo(() => trackedSpansKey(playerSpans), [playerSpans]);
  const saved = saveStatus.state === "saved";
  const hasTrackedBallSpans = trackedBallKey !== "";

  const scope = useMemo(
    () =>
      enabled && saved && segments !== null && hasTrackedBallSpans
        ? `${matchId}:${trackedMotionSpans}:${trackedBallKey}:${trackedPlayerKey}:${playerSolveState ?? ""}:${JSON.stringify(
            {
              segments,
              calibrations,
              anchors,
              teamEnds,
            },
          )}`
        : null,
    [
      matchId,
      enabled,
      saved,
      segments,
      calibrations,
      anchors,
      teamEnds,
      trackedMotionSpans,
      trackedBallKey,
      trackedPlayerKey,
      playerSolveState,
      hasTrackedBallSpans,
    ],
  );
  const scopeRef = useRef(scope);
  useLayoutEffect(() => {
    scopeRef.current = scope;
  }, [scope]);

  useEffect(() => {
    if (scope === null) return;
    const requestScope = scope;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    const load = () => {
      void getBallTrackingEvents(matchId).then(
        (data) => {
          if (cancelled || !mountedRef.current || scopeRef.current !== requestScope) return;
          setLoaded({ scope: requestScope, events: data.events });
          if (data.player_solve === "solving") {
            retryTimer = setTimeout(load, BALL_RETRY_MS);
          }
        },
        (cause: unknown) => {
          if (
            !cancelled &&
            mountedRef.current &&
            scopeRef.current === requestScope &&
            isRetryable(cause)
          ) {
            retryTimer = setTimeout(load, BALL_RETRY_MS);
          }
        },
      );
    };

    load();
    return () => {
      cancelled = true;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
    };
  }, [matchId, scope]);

  if (scope === null || loaded?.scope !== scope) {
    return EMPTY_EVENTS;
  }
  return loaded.events;
}
