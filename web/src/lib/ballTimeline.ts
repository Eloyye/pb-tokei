/**
 * The Label ball timeline's geometry: where a Label Clip may be drawn or resized, what its edges
 * snap to, and the colour each frame of a clip shows (docs/annotation-ui.md, "Label ball").
 */
import {
  type ClipRange,
  clipFrames,
  type FrameLabel,
  inRange,
  type Labelling,
  MAX_CLIP_FRAMES,
} from "./ballLabels";
import type { SnapTarget } from "./timeline";

export type ClipEdge = "start" | "end";

/**
 * The frames a Label Clip may take around `frame`: its Play Segment between the clips either side,
 * ignoring the clip starting at `exceptStart`. Null outside every segment, or on a clip.
 */
export function roomAround(
  segments: readonly ClipRange[],
  clips: readonly ClipRange[],
  frame: number,
  exceptStart?: number,
): ClipRange | null {
  const segment = segments.find((s) => inRange(s, frame));
  if (!segment) return null;
  let start = segment.start_frame;
  let end = segment.end_frame;
  for (const clip of clips) {
    if (clip.start_frame === exceptStart) continue;
    if (inRange(clip, frame)) return null;
    if (clip.end_frame < frame) start = Math.max(start, clip.end_frame + 1);
    else end = Math.min(end, clip.start_frame - 1);
  }
  return { start_frame: start, end_frame: end };
}

/** The clip a double-click at `frame` makes: the room around it, at most `MAX_CLIP_FRAMES` long and centred on `frame` where the room allows. */
export function freeSpan(
  segments: readonly ClipRange[],
  clips: readonly ClipRange[],
  frame: number,
): ClipRange | null {
  const room = roomAround(segments, clips, frame);
  if (!room || clipFrames(room) <= MAX_CLIP_FRAMES) return room;
  const start = Math.min(
    Math.max(frame - Math.floor(MAX_CLIP_FRAMES / 2), room.start_frame),
    room.end_frame - MAX_CLIP_FRAMES + 1,
  );
  return { start_frame: start, end_frame: start + MAX_CLIP_FRAMES - 1 };
}

/** A dragged clip edge: the frame the other edge holds, and the frames the dragged one may reach. */
export interface EdgeDrag {
  fixed: number;
  bounds: { min: number; max: number };
}

/** Drawing a new clip from `anchor`, either way, inside `room`. */
export function drawDrag(room: ClipRange, anchor: number): EdgeDrag {
  return {
    fixed: anchor,
    bounds: {
      min: Math.max(room.start_frame, anchor - MAX_CLIP_FRAMES + 1),
      max: Math.min(room.end_frame, anchor + MAX_CLIP_FRAMES - 1),
    },
  };
}

/** Moving one edge of `clip` inside `room`, never past its other edge. */
export function resizeDrag(room: ClipRange, clip: ClipRange, edge: ClipEdge): EdgeDrag {
  if (edge === "start") {
    const fixed = clip.end_frame;
    return {
      fixed,
      bounds: { min: Math.max(room.start_frame, fixed - MAX_CLIP_FRAMES + 1), max: fixed },
    };
  }
  const fixed = clip.start_frame;
  return {
    fixed,
    bounds: { min: fixed, max: Math.min(room.end_frame, fixed + MAX_CLIP_FRAMES - 1) },
  };
}

/** The clip a drag makes with its moving edge at `to`, clamped to the drag's bounds. */
export function dragTo({ fixed, bounds }: EdgeDrag, to: number): ClipRange {
  const reached = Math.min(bounds.max, Math.max(bounds.min, to));
  return { start_frame: Math.min(fixed, reached), end_frame: Math.max(fixed, reached) };
}

/**
 * Snap targets for a dragged `edge`: every Play Segment and clip edge (but the clip starting at
 * `exceptStart`'s) and the playhead. A clip's start is drawn at `start_frame` and its end at
 * `end_frame + 1`, so a start edge lands on a line's frame and an end edge on the frame before.
 */
export function snapTargets(
  edge: ClipEdge,
  segments: readonly ClipRange[],
  clips: readonly ClipRange[],
  playhead: number,
  exceptStart?: number,
): SnapTarget[] {
  const lines = [
    ...[...segments, ...clips.filter((c) => c.start_frame !== exceptStart)].flatMap((s) => [
      s.start_frame,
      s.end_frame + 1,
    ]),
    playhead,
  ];
  const shift = edge === "start" ? 0 : -1;
  return lines.map((line) => ({ frame: line + shift, guideFrame: line }));
}

/** Frame states in rising priority: where one pixel covers several frames, the highest shows. */
export const FRAME_STATES = [
  "keyframe",
  "filled",
  "occluded",
  "absent",
  "accept_ball",
  "accept_absent",
  "unlabelled",
  "suspect",
] as const;

export type FrameState = (typeof FRAME_STATES)[number];

const STATE_INDEX = Object.fromEntries(FRAME_STATES.map((state, i) => [state, i])) as Record<
  FrameState,
  number
>;

/** A label's frame state by what the ball does, where that decides it. */
const BY_BALL: Record<FrameLabel["state"], FrameState | null> = {
  visible: null,
  occluded: "occluded",
  absent: "absent",
};

/** A visible ball's frame state, by who placed it: bulk-accepted frames weren't placed by hand. */
const BY_SOURCE: Record<FrameLabel["source"], FrameState> = {
  confirmed: "keyframe",
  changed: "keyframe",
  interpolated: "filled",
  bulk_accepted: "filled",
};

/**
 * Each frame of `clip` as an index into `FRAME_STATES`. An unlabelled frame is `suspect` when its
 * index in the clip is in `suspects`, and `accept_ball` or `accept_absent` when `accepting` (the
 * Accept preview) holds the label bulk accept would give it.
 */
export function frameStates(
  labelling: Labelling,
  clip: ClipRange,
  suspects?: ReadonlySet<number>,
  accepting?: ReadonlyMap<number, FrameLabel>,
): Uint8Array {
  const states = new Uint8Array(clipFrames(clip));
  for (let index = 0; index < states.length; index++) {
    const frame = clip.start_frame + index;
    const label = labelling.labels.get(frame);
    const accepted = accepting?.get(frame);
    const state: FrameState = label
      ? (BY_BALL[label.state] ?? BY_SOURCE[label.source])
      : suspects?.has(index)
        ? "suspect"
        : accepted
          ? accepted.state === "absent"
            ? "accept_absent"
            : "accept_ball"
          : "unlabelled";
    states[index] = STATE_INDEX[state];
  }
  return states;
}

/**
 * The state each of `columns` pixel columns shows when they span `states` from offset `from` to
 * `to` (fractional, `to` exclusive): the highest-priority state among the frames it covers.
 */
export function binStates(
  states: Uint8Array,
  from: number,
  to: number,
  columns: number,
): Uint8Array {
  const binned = new Uint8Array(Math.max(0, columns));
  const perColumn = (to - from) / columns;
  for (let column = 0; column < binned.length; column++) {
    const first = Math.min(states.length - 1, Math.max(0, Math.floor(from + column * perColumn)));
    const last = Math.min(
      states.length - 1,
      Math.max(first, Math.ceil(from + (column + 1) * perColumn) - 1),
    );
    let top = 0;
    for (let i = first; i <= last; i++) top = Math.max(top, states[i] ?? 0);
    binned[column] = top;
  }
  return binned;
}
