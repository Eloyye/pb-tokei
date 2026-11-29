import { type WheelDeltas, wheelPixels, wheelZoomFactor } from "./wheel";

/**
 * Timeline view math. A view is the range of frames visible across the Timeline's width,
 * `[start, end)`, bounded by the full view.
 */

export interface FrameRange {
  start: number;
  end: number;
}

/** The narrowest view, in frames: a quarter second. */
export const MIN_SPAN = 15;

// Keep momentum events in the same gesture until wheel input pauses.
const WHEEL_GESTURE_GAP_MS = 150;

/** Tick spacings the ruler may use, in frames: from 1 frame to 10 minutes. */
const TICK_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200, 1800, 3600, 7200, 18000, 36000];

/** At most this many labelled ticks across the ruler. */
const MAX_TICKS = 10;

/** Where frame `n` falls across the view, as a percentage (may be outside 0 to 100). */
export function toPercent(view: FrameRange, n: number): number {
  return ((n - view.start) / (view.end - view.start)) * 100;
}

/** The frame at `fraction` (0 to 1) across the view. */
export function frameAt(view: FrameRange, fraction: number): number {
  return Math.floor(view.start + fraction * (view.end - view.start));
}

/** The labelled ruler ticks for a view: multiples of one step, at most `MAX_TICKS` of them. */
export function rulerTicks(view: FrameRange): { step: number; frames: number[] } {
  const span = view.end - view.start;
  const step = TICK_STEPS.find((s) => span / s <= MAX_TICKS) ?? TICK_STEPS[TICK_STEPS.length - 1]!;
  const frames: number[] = [];
  for (let f = Math.max(0, Math.ceil(view.start / step) * step); f < view.end; f += step) {
    frames.push(f);
  }
  return { step, frames };
}

/** The whole video, or a nominal minute when its length isn't known yet. */
export function fullView(totalFrames: number): FrameRange {
  return { start: 0, end: totalFrames > 0 ? totalFrames : 3600 };
}

/**
 * Shift the view inside the video, keeping its span up to the video's length.
 * Returns the original `view` object when it already fits.
 */
function clampView(view: FrameRange, totalFrames: number): FrameRange {
  const end = fullView(totalFrames).end;
  if (view.start >= 0 && view.end <= end) return view;
  const span = Math.min(view.end - view.start, end);
  if (view.start < 0) return { start: 0, end: span };
  return { start: end - span, end };
}

/** Shift the view by `frames` while keeping its zoom and staying inside the video. */
export function panView(view: FrameRange, frames: number, totalFrames: number): FrameRange {
  if (frames === 0) return view;
  return clampView({ start: view.start + frames, end: view.end + frames }, totalFrames);
}

/**
 * Scale the view by `factor` (below 1 zooms in), keeping `anchor` at the same place on screen
 * when the video bounds allow it. The span is at least `MIN_SPAN` when the video is long enough.
 */
export function zoomView(
  view: FrameRange,
  factor: number,
  anchor: number,
  totalFrames: number,
): FrameRange {
  const span = view.end - view.start;
  const whole = fullView(totalFrames);
  const next = Math.max(MIN_SPAN, span * factor);
  if (next >= whole.end) return whole;
  const rel = span > 0 ? (anchor - view.start) / span : 0.5;
  const at = Math.min(1, Math.max(0, rel));
  return clampView({ start: anchor - next * at, end: anchor + next * (1 - at) }, totalFrames);
}

type WheelAxis = "x" | "y";

export interface WheelAxisLock {
  axis: WheelAxis;
  timeStamp: number;
}

function dominantAxis(x: number, y: number): WheelAxis {
  return Math.abs(x) > Math.abs(y) ? "x" : "y";
}

/** Keep a scroll on its first dominant axis through any remaining diagonal deltas. */
export function lockWheelAxis(
  previous: WheelAxisLock | undefined,
  { x, y, timeStamp }: { x: number; y: number; timeStamp: number },
): WheelAxisLock | undefined {
  if (previous && timeStamp - previous.timeStamp < WHEEL_GESTURE_GAP_MS) {
    return { axis: previous.axis, timeStamp };
  }
  if (x === 0 && y === 0) return undefined;
  return { axis: dominantAxis(x, y), timeStamp };
}

interface WheelViewContext {
  laneWidth: number;
  pageHeight: number;
  pointerFraction?: number;
  playing: boolean;
  frame: number;
  totalFrames: number;
  overview: boolean;
}

/** Apply a Timeline wheel event and return the view and lock for the next event. */
export function wheelToView(
  view: FrameRange,
  wheel: WheelDeltas & { shiftKey: boolean; ctrlKey: boolean; timeStamp: number },
  context: WheelViewContext,
  previousLock?: WheelAxisLock,
): { view: FrameRange; lock: WheelAxisLock | undefined } {
  const { laneWidth, pointerFraction, playing, frame, totalFrames, overview } = context;
  if (laneWidth <= 0) return { view, lock: previousLock };

  const { x, y } = wheelPixels(wheel, laneWidth, context.pageHeight);
  const { ctrlKey, shiftKey, timeStamp } = wheel;
  const eitherAxisPans = overview || (shiftKey && !ctrlKey);
  const lock =
    eitherAxisPans || ctrlKey ? undefined : lockWheelAxis(previousLock, { x, y, timeStamp });
  const span = view.end - view.start;
  if (eitherAxisPans || lock?.axis === "x") {
    const axis = lock?.axis ?? dominantAxis(x, y);
    const delta = axis === "x" ? x : y;
    const shift = (delta / laneWidth) * span;
    return { view: panView(view, shift, totalFrames), lock };
  }
  if (y === 0) return { view, lock };

  const anchor =
    playing || pointerFraction === undefined ? frame : view.start + span * pointerFraction;
  return { view: zoomView(view, wheelZoomFactor(y, ctrlKey), anchor, totalFrames), lock };
}

/**
 * Page the view to keep `frame` on screen within the video bounds.
 * Returns the original `view` object when the frame is on screen and the view already fits.
 */
export function followFrame(view: FrameRange, frame: number, totalFrames: number): FrameRange {
  if (frame >= view.start && frame < view.end) return clampView(view, totalFrames);
  const span = view.end - view.start;
  // Page forward with the playhead near the left edge, or back with it near the right.
  const start = frame >= view.end ? frame - span * 0.1 : frame - span * 0.9;
  return clampView({ start, end: start + span }, totalFrames);
}

/** Centre the view on `frame` within the video bounds, keeping its span. */
export function centreOn(view: FrameRange, frame: number, totalFrames: number): FrameRange {
  const span = view.end - view.start;
  return clampView({ start: frame - span / 2, end: frame + span / 2 }, totalFrames);
}

interface PlaybackPosition {
  frame: number;
  totalFrames: number;
}

/**
 * Fit the whole video when its length first becomes known. On later length changes, shift the
 * view inside the new bounds, keeping its span when it fits. Follow a changed playhead after
 * applying the length change unless the operator is panning.
 */
export function reconcileView(
  view: FrameRange,
  previous: PlaybackPosition,
  { frame, totalFrames }: PlaybackPosition,
  followPlayhead = true,
): FrameRange {
  let nextView = view;
  if (previous.totalFrames !== totalFrames) {
    nextView = previous.totalFrames === 0 ? fullView(totalFrames) : clampView(view, totalFrames);
  }
  return followPlayhead && previous.frame !== frame
    ? followFrame(nextView, frame, totalFrames)
    : nextView;
}

/** Padding on each side when fitting the view to a Rally, as a fraction of its length. */
export const FIT_PADDING = 0.08;

/** The view showing frames `start` to `end` inclusive with 8% padding each side. */
export function fitRange(start: number, end: number, totalFrames: number): FrameRange {
  const length = Math.max(MIN_SPAN, end - start + 1);
  const pad = length * FIT_PADDING;
  const centre = (start + end + 1) / 2;
  const span = Math.min(length + 2 * pad, fullView(totalFrames).end);
  return clampView({ start: centre - span / 2, end: centre + span / 2 }, totalFrames);
}

/** Screen distance, in pixels, within which a dragged Timeline edge snaps to a target. */
export const SNAP_THRESHOLD_PX = 8;

const SNAP_EPSILON = 1e-9;

export type EdgeLane = "segment" | "rally" | "game";
export type EdgeKind = "start" | "end";

/** One framed item on a Timeline lane (a Play Segment, Rally, or Game). */
export interface TimelineSpan {
  start: number;
  /** Inclusive end frame, or null when open-ended (e.g. an open-ended Rally). */
  end: number | null;
}

export interface SnapSources {
  segments?: readonly TimelineSpan[];
  rallies?: readonly TimelineSpan[];
  games?: readonly TimelineSpan[];
  playhead?: number | null;
}

export interface DraggedEdge {
  lane: EdgeLane;
  /** Index of the dragged item in its lane's array (excluded from snap targets). */
  index: number;
  edge: EdgeKind;
}

/** A candidate position a dragged Timeline edge can snap to. */
export interface SnapTarget {
  /** Frame the dragged edge lands on when snapped (e.g. `next.start - 1` to touch a neighbour). */
  frame: number;
  /** Visual frame position on the Timeline for screen distance checks and the guide line. */
  guideFrame: number;
}

export interface SnapResult {
  /** The snapped frame, or the un-snapped frame when snapping is disabled or nothing is close. */
  frame: number;
  /** Visual frame position of the matched edge or playhead for the guide line, or null. */
  guideFrame: number | null;
}

const SNAP_LANES: readonly { lane: EdgeLane; key: "segments" | "rallies" | "games" }[] = [
  { lane: "segment", key: "segments" },
  { lane: "rally", key: "rallies" },
  { lane: "game", key: "games" },
];

/**
 * Collects snap targets for a dragged edge across Play Segments, Rallies, Games, and the playhead.
 * Every clip's start renders at `start` and inclusive end at `end + 1`, and the playhead renders
 * at its frame. Each target maps a visual line `guideFrame` to the frame that places the dragged
 * edge directly on that line (`guideFrame` for `start` drags, `guideFrame - 1` for `end` drags).
 */
export function edgeSnapTargets(dragged: DraggedEdge, sources: SnapSources): SnapTarget[] {
  const targets: SnapTarget[] = [];
  const addLine = (guideFrame: number) => {
    if (dragged.edge === "end") {
      if (guideFrame > 0) targets.push({ frame: guideFrame - 1, guideFrame });
    } else {
      targets.push({ frame: guideFrame, guideFrame });
    }
  };

  for (const { lane, key } of SNAP_LANES) {
    const spans = sources[key];
    if (!spans) continue;
    if (lane === dragged.lane) {
      const current = spans[dragged.index];
      if (!current) continue;
      if (dragged.edge === "end") {
        let nextStart: number | null = null;
        for (let i = 0; i < spans.length; i++) {
          if (i === dragged.index) continue;
          const start = spans[i]!.start;
          if (start > current.start && (nextStart === null || start < nextStart)) {
            nextStart = start;
          }
        }
        if (nextStart !== null) addLine(nextStart);
      } else {
        let prevEnd: number | null = null;
        for (let i = 0; i < spans.length; i++) {
          if (i === dragged.index) continue;
          const span = spans[i]!;
          if (span.end !== null && span.end < current.start) {
            if (prevEnd === null || span.end > prevEnd) {
              prevEnd = span.end;
            }
          }
        }
        if (prevEnd !== null) addLine(prevEnd + 1);
      }
      continue;
    }

    for (const span of spans) {
      addLine(span.start);
      if (span.end !== null) addLine(span.end + 1);
    }
  }
  if (sources.playhead !== undefined && sources.playhead !== null) {
    addLine(sources.playhead);
  }
  return targets;
}

/**
 * Snaps a dragged edge to the nearest target within `thresholdPx` screen pixels.
 * `dragFrame` may be fractional (the continuous frame under the pointer) so zoomed-in drags
 * measure distance accurately; `fallbackFrame` is returned when snapping is off or out of range.
 * Passing `bounds: null` means no frame is legal and disables snapping.
 */
export function snapEdgeFrame(
  dragFrame: number,
  targets: readonly SnapTarget[],
  pixelsPerFrame: number,
  {
    disabled = false,
    thresholdPx = SNAP_THRESHOLD_PX,
    fallbackFrame = Math.floor(dragFrame),
    bounds,
  }: {
    disabled?: boolean;
    thresholdPx?: number;
    fallbackFrame?: number;
    bounds?: { min: number; max: number } | null;
  } = {},
): SnapResult {
  if (
    disabled ||
    bounds === null ||
    pixelsPerFrame <= 0 ||
    !Number.isFinite(pixelsPerFrame) ||
    !Number.isFinite(dragFrame) ||
    thresholdPx < 0
  ) {
    return { frame: fallbackFrame, guideFrame: null };
  }
  let best: SnapTarget | null = null;
  let bestDistancePx = thresholdPx;
  for (const target of targets) {
    if (bounds && (target.frame < bounds.min || target.frame > bounds.max)) continue;
    const distancePx = Math.abs(dragFrame - target.guideFrame) * pixelsPerFrame;
    if (distancePx > thresholdPx + SNAP_EPSILON) continue;
    if (
      best === null ||
      distancePx < bestDistancePx - SNAP_EPSILON ||
      (Math.abs(distancePx - bestDistancePx) <= SNAP_EPSILON &&
        Math.abs(target.frame - fallbackFrame) < Math.abs(best.frame - fallbackFrame))
    ) {
      best = target;
      bestDistancePx = distancePx;
    }
  }
  return best
    ? { frame: best.frame, guideFrame: best.guideFrame }
    : { frame: fallbackFrame, guideFrame: null };
}
