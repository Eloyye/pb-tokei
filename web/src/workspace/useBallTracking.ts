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
import { sameSegment, segmentAt, segmentKey } from "../lib/segments";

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
  model: string | null;
  byFrame: Map<number, BallTrackingFrameOut>;
}

export interface BallTrackingState {
  currentPoint: BallTrackingFrameOut | null;
  trail: readonly BallTrackingFrameOut[];
  model: string | null;
}

export interface BallEventsState {
  events: readonly BallEventOut[];
  model: string | null;
  /** Play Segments whose contacts and bounces are learned, and those that follow the rules. */
  from: { learned: number; rules: number };
}

const EMPTY_TRAIL: readonly BallTrackingFrameOut[] = [];
const EMPTY_EVENTS: readonly BallEventOut[] = [];
const EMPTY_BALL_EVENTS_STATE: BallEventsState = {
  events: EMPTY_EVENTS,
  model: null,
  from: { learned: 0, rules: 0 },
};

export function trackedSpansKey(
  spans: readonly (PlaySegment & { tracked: boolean })[] | undefined,
): string {
  if (!spans) return "";
  return spans
    .filter((span) => span.tracked)
    .toSorted((a, b) => a.start_frame - b.start_frame || a.end_frame - b.end_frame)
    .map(segmentKey)
    .join(",");
}

/**
 * Fetches and caches windowed Layer 2 ball points for tracked Play Segments, returning the
 * playhead's point and its trailing ~0.5 s path.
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
  ballModel?: string | null,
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
  const activeBallTracked =
    activeSegment !== undefined &&
    Boolean(ballSpans?.some((span) => span.tracked && sameSegment(span, activeSegment)));

  const trackedBallKey = useMemo(() => trackedSpansKey(ballSpans), [ballSpans]);

  const saved = saveStatus.state === "saved";
  const scope = useMemo(
    () =>
      enabled && saved && segments !== null
        ? `${matchId}:${ballModel ?? ""}:${trackedMotionSpans}:${trackedBallKey}:${JSON.stringify({
            segments,
            calibrations,
          })}`
        : null,
    [
      matchId,
      ballModel,
      enabled,
      saved,
      segments,
      calibrations,
      trackedMotionSpans,
      trackedBallKey,
    ],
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
  if (activeSegment && activeBallTracked && scope !== null) {
    const len = activeSegment.end_frame - activeSegment.start_frame + 1;
    if (len <= BALL_WINDOW_SIZE) {
      windowStart = activeSegment.start_frame;
      windowEnd = activeSegment.end_frame;
    } else {
      const chunk = Math.floor((frame - activeSegment.start_frame) / BALL_WINDOW_SIZE);
      const chunkStart = activeSegment.start_frame + chunk * BALL_WINDOW_SIZE;
      windowStart = Math.max(activeSegment.start_frame, chunkStart - BALL_TRAIL_FRAMES);
      windowEnd = Math.min(activeSegment.end_frame, chunkStart + BALL_WINDOW_SIZE - 1);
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
              model: data.model,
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
    activeSegment === undefined ||
    loadedWindow === undefined ||
    frame < loadedWindow.startFrame ||
    frame > loadedWindow.endFrame
  ) {
    return { currentPoint: null, trail: EMPTY_TRAIL, model: null };
  }

  const currentPoint = loadedWindow.byFrame.get(frame) ?? null;
  const trailStart = Math.max(activeSegment.start_frame, frame - BALL_TRAIL_FRAMES);
  const trail: BallTrackingFrameOut[] = [];
  for (let f = trailStart; f <= frame; f++) {
    const point = loadedWindow.byFrame.get(f);
    if (point !== undefined) trail.push(point);
  }
  return { currentPoint, trail, model: loadedWindow.model };
}

/**
 * Fetches ball contacts, bounces, and net crossings across tracked Play Segments.
 * Refetches when tracking inputs or player Layer 2 solve state change, and polls while the
 * server reports `player_solve === "solving"`, so hitter attribution appears once ready, or
 * `ball_solve === "solving"`, so events move onto the better ball path once it is.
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
  ballEventSpans: readonly TrackingSpanOut[] | undefined,
  ballModel?: string | null,
): BallEventsState {
  const [loaded, setLoaded] = useState<{
    scope: string;
    state: BallEventsState;
  } | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const trackedBallKey = useMemo(
    () => trackedSpansKey(ballSpans?.filter((span) => span.camera_view === "main")),
    [ballSpans],
  );
  const learnedKey = useMemo(() => trackedSpansKey(ballEventSpans), [ballEventSpans]);
  const trackedPlayerKey = useMemo(() => trackedSpansKey(playerSpans), [playerSpans]);
  const saved = saveStatus.state === "saved";
  const hasTrackedBallSpans = trackedBallKey !== "" || learnedKey !== "";

  const scope = useMemo(
    () =>
      enabled && saved && segments !== null && hasTrackedBallSpans
        ? `${matchId}:${ballModel ?? ""}:${trackedMotionSpans}:${trackedBallKey}:${learnedKey}:${trackedPlayerKey}:${playerSolveState ?? ""}:${JSON.stringify(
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
      ballModel,
      enabled,
      saved,
      segments,
      calibrations,
      anchors,
      teamEnds,
      trackedMotionSpans,
      trackedBallKey,
      learnedKey,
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
          setLoaded({
            scope: requestScope,
            state: {
              events: data.events,
              model: data.model,
              from: { learned: data.learned_segments, rules: data.rule_segments },
            },
          });
          if (data.player_solve === "solving" || data.ball_solve === "solving") {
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
    return EMPTY_BALL_EVENTS_STATE;
  }
  return loaded.state;
}
