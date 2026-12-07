import type { Calibration, CameraView, PlaySegment } from "../api/client";

/**
 * Play Segment editing (#10). Every function is pure: it takes the segments in frame order and
 * returns the edit's result, which the caller records for undo and saves.
 *
 * Segments never overlap. An edit that would run into a neighbour stops at its edge and says so.
 * Frame ranges are inclusive at both ends, so a one-frame segment is allowed.
 */

/** A segment begun with `Shift+I` and not yet ended with `Shift+O`. It isn't saved. */
export interface PendingSegment {
  start: number;
  camera_view: CameraView;
}

export interface SegmentEdit {
  segments: PlaySegment[];
  pending: PendingSegment | null;
  /** A segment's start that moved, so Calibrations that began there can move with it. */
  startMoved: { from: number; to: number; camera_view: CameraView } | null;
  /** A hint for the status bar. */
  message: string;
}

export const VIEW_LABELS: Record<CameraView, string> = {
  main: "Main View",
  sideline: "Sideline View",
};

export const VIEW_TAGS: Record<CameraView, string> = {
  main: "MAIN",
  sideline: "SIDE",
};

/** Whether two Play Segments cover the same frames in the same Camera View. */
export function sameSegment(a: PlaySegment, b: PlaySegment): boolean {
  return (
    a.start_frame === b.start_frame &&
    a.end_frame === b.end_frame &&
    a.camera_view === b.camera_view
  );
}

/** A Play Segment's identity as a string, for sets and keys: equal exactly when `sameSegment` is. */
export function segmentKey(segment: PlaySegment): string {
  return `${segment.camera_view}:${segment.start_frame}-${segment.end_frame}`;
}

export function segmentAt(segments: PlaySegment[], frame: number): PlaySegment | undefined {
  return segments.find((s) => s.start_frame <= frame && frame <= s.end_frame);
}

export function segmentSplitBlocker(segment: PlaySegment, frame: number): string | undefined {
  if (frame < segment.start_frame || frame > segment.end_frame) {
    return "Move the playhead inside this Play Segment";
  }
  if (segment.start_frame === segment.end_frame) return "This Play Segment has only one frame";
  if (frame === segment.start_frame)
    return "Move the playhead past this Play Segment’s first frame";
}

/** The second Play Segment begins at the playhead. Neither half moves a Calibration. */
export function splitPlaySegmentAt(
  segments: PlaySegment[],
  pending: PendingSegment | null,
  frame: number,
  selected?: PlaySegment,
): SegmentEdit {
  const segment = selected ?? segmentAt(segments, frame);
  if (!segment) return unchanged(segments, pending, "Move the playhead inside a Play Segment");
  const reason = segmentSplitBlocker(segment, frame);
  if (reason) return unchanged(segments, pending, reason);

  const first = { ...segment, end_frame: frame - 1 };
  const second = { ...segment, start_frame: frame };
  return {
    segments: segments.flatMap((s) => (s === segment ? [first, second] : [s])),
    pending,
    startMoved: null,
    message: `Split Play Segment at frame ${frame}`,
  };
}

/** A new segment's view: that of the nearest segment before it, or Main View. */
export function defaultView(segments: PlaySegment[], frame: number): CameraView {
  const before = segments.filter((s) => s.end_frame < frame);
  return before.at(-1)?.camera_view ?? "main";
}

/**
 * Moves a clip menu target's start to the frame. The shortcut trims the segment under the
 * playhead or starts a pending segment.
 */
export function markIn(
  segments: PlaySegment[],
  pending: PendingSegment | null,
  frame: number,
  selected?: PlaySegment,
): SegmentEdit {
  const segment = selected ?? segmentAt(segments, frame);
  if (segment) return moveEdge(segments, pending, segment.start_frame, "start", frame);
  const view = defaultView(segments, frame);
  return {
    segments,
    pending: { start: frame, camera_view: view },
    startMoved: null,
    message: `${VIEW_LABELS[view]} Play Segment from frame ${frame}: Shift+O on its last frame`,
  };
}

/**
 * Moves a clip menu target's end to the frame. The shortcut closes a pending segment or
 * trims the segment under the playhead.
 */
export function markOut(
  segments: PlaySegment[],
  pending: PendingSegment | null,
  frame: number,
  selected?: PlaySegment,
): SegmentEdit {
  if (pending && !selected) return closePending(segments, pending, frame);
  const segment = selected ?? segmentAt(segments, frame);
  if (segment) return moveEdge(segments, pending, segment.start_frame, "end", frame);
  return unchanged(segments, pending, "Shift+I on a Play Segment's first frame starts one");
}

function closePending(
  segments: PlaySegment[],
  pending: PendingSegment,
  frame: number,
): SegmentEdit {
  if (segmentAt(segments, pending.start)) {
    return unchanged(segments, null, "The pending start is now inside a Play Segment; dropped it");
  }
  const { low, high } = room(segments, pending.start);
  const start = Math.max(Math.min(pending.start, frame), low);
  const end = Math.min(Math.max(pending.start, frame), high);
  const added = { start_frame: start, end_frame: end, camera_view: pending.camera_view };
  const stopped =
    start !== Math.min(pending.start, frame) || end !== Math.max(pending.start, frame);
  return {
    segments: sorted([...segments, added]),
    pending: null,
    startMoved: null,
    message: `${stopped ? "Stopped at the next Play Segment. " : ""}${describe(added)} added`,
  };
}

/** Legal inclusive frame bounds `[min, max]` for dragging one edge of a Play Segment. */
export function segmentEdgeBounds(
  segments: PlaySegment[],
  segmentStart: number,
  edge: "start" | "end",
): { min: number; max: number } | null {
  const segment = segments.find((s) => s.start_frame === segmentStart);
  if (!segment) return null;
  const others = segments.filter((s) => s !== segment);
  const { low, high } = room(others, segment.start_frame);
  return edge === "start"
    ? { min: low, max: segment.end_frame }
    : { min: segment.start_frame, max: high };
}

/**
 * Moves one edge of the segment starting at `segmentStart` to `frame`, stopping at its
 * neighbours and at its other edge.
 */
export function moveEdge(
  segments: PlaySegment[],
  pending: PendingSegment | null,
  segmentStart: number,
  edge: "start" | "end",
  frame: number,
): SegmentEdit {
  const segment = segments.find((s) => s.start_frame === segmentStart);
  if (!segment) return unchanged(segments, pending, "That Play Segment is gone");
  const others = segments.filter((s) => s !== segment);
  const { low, high } = room(others, segment.start_frame);
  const moved =
    edge === "start"
      ? { ...segment, start_frame: clamp(frame, low, segment.end_frame) }
      : { ...segment, end_frame: clamp(frame, segment.start_frame, high) };
  const reached = edge === "start" ? moved.start_frame : moved.end_frame;
  const neighbour = edge === "start" ? low : high;
  const stop =
    reached === frame
      ? ""
      : reached === neighbour
        ? "Stopped at the next Play Segment. "
        : "A Play Segment can't end before it starts. ";
  if (moved.start_frame === segment.start_frame && moved.end_frame === segment.end_frame) {
    return unchanged(segments, pending, `${stop}${describe(segment)} unchanged`);
  }
  return {
    segments: sorted([...others, moved]),
    pending,
    startMoved:
      moved.start_frame === segment.start_frame
        ? null
        : { from: segment.start_frame, to: moved.start_frame, camera_view: segment.camera_view },
    message: `${stop}${describe(moved)}`,
  };
}

/** Sets a clip menu target's view, or uses the pending or playhead segment for `1`/`2`. */
export function setCameraView(
  segments: PlaySegment[],
  pending: PendingSegment | null,
  frame: number,
  view: CameraView,
  selected?: PlaySegment,
): SegmentEdit {
  if (pending && !selected) {
    return unchanged(segments, { ...pending, camera_view: view }, `Pending: ${VIEW_LABELS[view]}`);
  }
  const segment = selected ?? segmentAt(segments, frame);
  if (!segment) return unchanged(segments, pending, "Not in a Play Segment");
  if (segment.camera_view === view) return unchanged(segments, pending, describe(segment));
  const changed = { ...segment, camera_view: view };
  return {
    segments: segments.map((s) => (s === segment ? changed : s)),
    pending,
    startMoved: null,
    message: describe(changed),
  };
}

/** Removes a clip menu target, or the segment under the playhead for `Backspace`. */
export function removeAt(
  segments: PlaySegment[],
  pending: PendingSegment | null,
  frame: number,
  selected?: PlaySegment,
): SegmentEdit {
  const segment = selected ?? segmentAt(segments, frame);
  if (!segment) return unchanged(segments, pending, "Not in a Play Segment");
  return {
    segments: segments.filter((s) => s !== segment),
    pending,
    startMoved: null,
    message: `${describe(segment)} removed`,
  };
}

/**
 * Moves the Calibrations that began where a segment used to start, so they still begin at it.
 * One is left where it is if another of its view already starts at the new frame.
 */
export function followStart(
  calibrations: Calibration[],
  move: { from: number; to: number; camera_view: CameraView },
): Calibration[] {
  const ofView = calibrations.filter((c) => c.camera_view === move.camera_view);
  if (ofView.some((c) => c.effective_from_frame === move.to)) return calibrations;
  return calibrations.map((c) =>
    c.camera_view === move.camera_view && c.effective_from_frame === move.from
      ? { ...c, effective_from_frame: move.to }
      : c,
  );
}

export function describe(segment: PlaySegment): string {
  const { start_frame: start, end_frame: end } = segment;
  return `${VIEW_LABELS[segment.camera_view]} Play Segment, frames ${start}–${end}`;
}

/** The frames free around `frame` (which is outside every segment): from `low` to `high`. */
function room(segments: PlaySegment[], frame: number): { low: number; high: number } {
  const before = segments.filter((s) => s.end_frame < frame).at(-1);
  const after = segments.find((s) => s.start_frame > frame);
  return {
    low: before ? before.end_frame + 1 : 0,
    high: after ? after.start_frame - 1 : Number.POSITIVE_INFINITY,
  };
}

function unchanged(
  segments: PlaySegment[],
  pending: PendingSegment | null,
  message: string,
): SegmentEdit {
  return { segments, pending, startMoved: null, message };
}

function sorted(segments: PlaySegment[]): PlaySegment[] {
  return segments.toSorted((a, b) => a.start_frame - b.start_frame);
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}
