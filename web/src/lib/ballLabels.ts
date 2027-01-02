/**
 * Ball labelling's client model: Label Clips and one label per frame, edited by pure functions
 * so each edit, with the fill-in it causes, is one undo step (docs/annotation-ui.md, "Label ball").
 *
 * Only position clips fill the frames between Keyframes.
 */
import type {
  BallLabels,
  BallLabelState,
  BallMark,
  BallProposal,
  FrameLabelIn,
  HardCase,
  LabelKind,
  LabelPoint,
  LabelSource,
} from "../api/client";

/** A Label Clip's frames, inclusive. */
export interface ClipRange {
  start_frame: number;
  end_frame: number;
}

interface NewClip extends ClipRange {
  eventsOnly?: boolean;
}

export interface LabelClip extends ClipRange {
  eventsOnly: boolean;
  /** The clip's hard-case tags, sorted. */
  tags: readonly HardCase[];
  /**
   * Whether every contact and first bounce in the clip is marked, so the clip is scored. Adding,
   * moving or removing a mark in the clip, or moving its edges, clears it, on the server too.
   */
  eventsChecked: boolean;
}

export interface FrameLabel {
  state: BallLabelState;
  /** Required when visible or filled, an estimate when occluded, null when absent. */
  point: LabelPoint | null;
  source: LabelSource;
  /** A contact or bounce on a Keyframe, where fill-in stops. */
  mark: BallMark | null;
}

/**
 * What the ball model says about a frame: its detection (`proposal`, null where it found none),
 * and whether it was consulted at all. On the test video it isn't, so every Keyframe is `changed`.
 */
export interface ModelView {
  consulted: boolean;
  proposal: BallProposal | null;
}

/** The longest Label Clip the server takes (a minute of video). */
export const MAX_CLIP_FRAMES = 3600;

export interface Labelling {
  /** In frame order, never overlapping. */
  clips: readonly LabelClip[];
  labels: ReadonlyMap<number, FrameLabel>;
  /**
   * The footage's Repeated Frames around the clip being edited, which fill-in gives the label of
   * the picture they repeat. A fact about the video, not an edit: it is never sent to the server,
   * and the page sets it afresh on whichever Labelling undo brings back.
   */
  repeats?: ReadonlySet<number>;
}

export interface ProposalReview {
  proposals: readonly (BallProposal | null)[];
  suspectIndices: ReadonlySet<number>;
}

const LABEL_KIND: Record<LabelSource, LabelKind> = {
  confirmed: "keyframe",
  changed: "keyframe",
  interpolated: "interpolated",
  bulk_accepted: "bulk_accepted",
};

export function fromServer(out: BallLabels): Labelling {
  const labels = new Map<number, FrameLabel>();
  for (const clip of out.clips) {
    for (const { frame, state, point, source, mark } of clip.labels) {
      labels.set(frame, { state, point, source, mark });
    }
  }
  return {
    clips: out.clips.map(({ start_frame, end_frame, tags, events_checked, events_only }) => ({
      start_frame,
      end_frame,
      tags: [...tags].toSorted(),
      eventsChecked: events_checked,
      eventsOnly: events_only,
    })),
    labels,
  };
}

/** Whether the operator placed the label by hand: filled and bulk-accepted labels are not. */
export function isKeyframe(label: FrameLabel): boolean {
  return label.source === "confirmed" || label.source === "changed";
}

/** Whether the label's point comes from the operator: a Keyframe's, or filled from Keyframes. */
export function isOperatorPoint(label: FrameLabel): boolean {
  return isKeyframe(label) || label.source === "interpolated";
}

export function clipAt(labelling: Labelling, frame: number): LabelClip | undefined {
  return labelling.clips.find((c) => c.start_frame <= frame && frame <= c.end_frame);
}

export function clipFrames(clip: ClipRange): number {
  return clip.end_frame - clip.start_frame + 1;
}

export function labelledCount(labelling: Labelling, clip: ClipRange): number {
  let count = 0;
  for (let frame = clip.start_frame; frame <= clip.end_frame; frame++) {
    if (labelling.labels.has(frame)) count++;
  }
  return count;
}

export function isFinished(labelling: Labelling, clip: LabelClip): boolean {
  return !clip.eventsOnly && labelledCount(labelling, clip) === clipFrames(clip);
}

function samePoint(a: LabelPoint | null, b: LabelPoint | null): boolean {
  return a === b || (a !== null && b !== null && a.x === b.x && a.y === b.y);
}

/**
 * A Keyframe's source: `confirmed` when the model was consulted and the label is its proposal
 * unchanged (visible at the proposed point, or absent where it found nothing), else `changed`.
 */
export function sourceOf(
  state: BallLabelState,
  point: LabelPoint | null,
  model: ModelView,
): LabelSource {
  if (!model.consulted) return "changed";
  const { proposal } = model;
  const confirmed =
    proposal === null
      ? state === "absent"
      : state === "visible" && samePoint(point, proposal.point);
  return confirmed ? "confirmed" : "changed";
}

/**
 * Sets or clears one frame's label and refits its clip's filled frames. Frames outside every
 * clip, and no-ops, return `labelling`.
 */
function withLabel(labelling: Labelling, frame: number, label: FrameLabel | null): Labelling {
  const clip = clipAt(labelling, frame);
  if (!clip) return labelling;
  const current = labelling.labels.get(frame);
  if (label === null ? current === undefined : sameLabel(current, label)) return labelling;
  const labels = new Map(labelling.labels);
  if (label === null) labels.delete(frame);
  else labels.set(frame, label);
  const clips = markChanged(current, label ?? undefined)
    ? uncheck(labelling.clips, frame)
    : labelling.clips;
  return refill({ ...labelling, clips, labels }, clip);
}

/**
 * The un-check rule (ADR 0030): a clip's check clears when a mark in it changes. It mirrors
 * `BallLabelStore.put_labels` and `resize_clip` on the server: keep them in step.
 */
function markChanged(before: FrameLabel | undefined, after: FrameLabel | undefined): boolean {
  return (before?.mark ?? null) !== (after?.mark ?? null);
}

/** `clips` with the one holding `frame` no longer checked. */
function uncheck(clips: readonly LabelClip[], frame: number): readonly LabelClip[] {
  return clips.map((c) =>
    c.eventsChecked && inRange(c, frame) ? { ...c, eventsChecked: false } : c,
  );
}

function sameLabel(a: FrameLabel | undefined, b: FrameLabel): boolean {
  return (
    a !== undefined &&
    a.state === b.state &&
    samePoint(a.point, b.point) &&
    a.mark === b.mark &&
    LABEL_KIND[a.source] === LABEL_KIND[b.source]
  );
}

/** A Keyframe on `frame`, keeping the mark of the Keyframe it replaces unless the ball is absent. */
function keyframe(
  labelling: Labelling,
  frame: number,
  state: BallLabelState,
  point: LabelPoint | null,
  model: ModelView,
): FrameLabel {
  const current = labelling.labels.get(frame);
  const kept = current && isKeyframe(current) && state !== "absent" ? current.mark : null;
  return { state, point, source: sourceOf(state, point, model), mark: kept };
}

/**
 * Accepts what is shown as a Keyframe: the existing label, then the proposal or its absence.
 */
export function accept(labelling: Labelling, frame: number, model: ModelView): Labelling {
  const current = labelling.labels.get(frame);
  if (current && !isKeyframe(current)) {
    return withLabel(
      labelling,
      frame,
      keyframe(labelling, frame, current.state, current.point, model),
    );
  }
  if (current) return labelling;
  const { proposal } = model;
  return proposal
    ? withLabel(labelling, frame, keyframe(labelling, frame, "visible", proposal.point, model))
    : withLabel(labelling, frame, keyframe(labelling, frame, "absent", null, model));
}

export function placePoint(
  labelling: Labelling,
  frame: number,
  point: LabelPoint,
  model: ModelView,
): Labelling {
  return withLabel(labelling, frame, keyframe(labelling, frame, "visible", point, model));
}

/**
 * A Keyframe or filled frame keeps its point as the estimate. Any other
 * frame, unlabelled or bulk-accepted, takes the point of a visible Keyframe on the frame before,
 * else the frame after, in its own Label Clip, else none. It never takes the model's point, as a
 * proposal or a bulk-accepted label: the model's guess where the operator can't see the ball is
 * often a decoy. Nor does it reach further, where the ball has moved on and the point would seed
 * fill-in.
 */
function occludedPoint(labelling: Labelling, frame: number): LabelPoint | null {
  const label = labelling.labels.get(frame);
  const clip = clipAt(labelling, frame);
  const seen = (t: number): LabelPoint | null => {
    if (!clip || !inRange(clip, t)) return null;
    const neighbour = labelling.labels.get(t);
    return neighbour && isKeyframe(neighbour) && neighbour.state === "visible"
      ? neighbour.point
      : null;
  };
  return label && isOperatorPoint(label) ? label.point : (seen(frame - 1) ?? seen(frame + 1));
}

export function markOccluded(labelling: Labelling, frame: number, model: ModelView): Labelling {
  return withLabel(
    labelling,
    frame,
    keyframe(labelling, frame, "occluded", occludedPoint(labelling, frame), model),
  );
}

export function markAbsent(labelling: Labelling, frame: number, model: ModelView): Labelling {
  return withLabel(labelling, frame, keyframe(labelling, frame, "absent", null, model));
}

/** Clears a frame's label. A filled frame stays as it is: its fill would only come back. */
export function clearLabel(labelling: Labelling, frame: number): Labelling {
  if (labelling.labels.get(frame)?.source === "interpolated") return labelling;
  return withLabel(labelling, frame, null);
}

/**
 * Without placement, toggle the mark at the saved position and promote it to a Keyframe.
 * A point places a visible Keyframe and sets the mark in one edit. "occluded" does the
 * same for a hidden event using the operator’s estimated position, if available.
 */
export function markEvent(
  labelling: Labelling,
  frame: number,
  mark: BallMark,
  model: ModelView,
  placement?: LabelPoint | "occluded",
): Labelling | string {
  if (placement !== undefined) {
    const hidden = placement === "occluded";
    const point = hidden ? occludedPoint(labelling, frame) : placement;
    const state = hidden ? "occluded" : "visible";
    return withLabel(labelling, frame, {
      state,
      point,
      source: sourceOf(state, point, model),
      mark,
    });
  }
  const label = labelling.labels.get(frame);
  if (!label) return "Hold C or B and click the ball to mark this frame";
  if (label.state === "absent") return "An absent ball can't be a contact or a bounce";
  const source = isKeyframe(label) ? label.source : sourceOf(label.state, label.point, model);
  return withLabel(labelling, frame, { ...label, source, mark: label.mark === mark ? null : mark });
}

/** Toggles a hard-case tag on a clip. */
export function toggleTag(labelling: Labelling, clip: LabelClip, tag: HardCase): Labelling {
  const tags = clip.tags.includes(tag)
    ? clip.tags.filter((t) => t !== tag)
    : [...clip.tags, tag].toSorted();
  return withTags(labelling, clip.start_frame, tags);
}

/** Sets the tags of the clip starting at `startFrame`. */
export function withTags(
  labelling: Labelling,
  startFrame: number,
  tags: readonly HardCase[],
): Labelling {
  return {
    ...labelling,
    clips: labelling.clips.map((c) => (c.start_frame === startFrame ? { ...c, tags } : c)),
  };
}

/** How many contact and bounce marks the clip holds. */
export function markCounts(labelling: Labelling, clip: ClipRange): Record<BallMark, number> {
  const counts: Record<BallMark, number> = { contact: 0, bounce: 0 };
  for (let frame = clip.start_frame; frame <= clip.end_frame; frame++) {
    const mark = labelling.labels.get(frame)?.mark;
    if (mark) counts[mark]++;
  }
  return counts;
}

/** Says whether every contact and first bounce in the clip starting at `startFrame` is marked. */
export function withEventsChecked(
  labelling: Labelling,
  startFrame: number,
  eventsChecked: boolean,
): Labelling {
  return {
    ...labelling,
    clips: labelling.clips.map((c) => (c.start_frame === startFrame ? { ...c, eventsChecked } : c)),
  };
}

/** Adds a clip, with no tags, or explains why it can't be added. */
export function addClip(labelling: Labelling, range: NewClip): Labelling | string {
  if (range.end_frame < range.start_frame) return "A Label Clip can't end before it starts";
  if (clipFrames(range) > MAX_CLIP_FRAMES) {
    return `A Label Clip is at most ${MAX_CLIP_FRAMES} frames long`;
  }
  const overlap = labelling.clips.find((c) => overlaps(c, range));
  if (overlap) {
    return `Frames ${range.start_frame}–${range.end_frame} overlap the Label Clip ${overlap.start_frame}–${overlap.end_frame}`;
  }
  const clip: LabelClip = {
    start_frame: range.start_frame,
    end_frame: range.end_frame,
    tags: [],
    eventsOnly: range.eventsOnly ?? false,
    eventsChecked: false,
  };
  const clips = [...labelling.clips, clip].toSorted((a, b) => a.start_frame - b.start_frame);
  return { ...labelling, clips };
}

function overlaps(a: ClipRange, b: ClipRange): boolean {
  return a.start_frame <= b.end_frame && b.start_frame <= a.end_frame;
}

/** Whether `frame` lies in `range`, both ends included. */
export function inRange(range: ClipRange, frame: number): boolean {
  return range.start_frame <= frame && frame <= range.end_frame;
}

/** How many of the clip's labels lie outside `range`: a resize to `range` deletes them. */
export function labelsOutside(labelling: Labelling, clip: ClipRange, range: ClipRange): number {
  let count = 0;
  for (let frame = clip.start_frame; frame <= clip.end_frame; frame++) {
    if (!inRange(range, frame) && labelling.labels.has(frame)) count++;
  }
  return count;
}

/**
 * Moves the edges of the clip starting at `startFrame` to `range`, keeping its tags, deleting its
 * labels outside `range`, unchecking its events and refitting its filled frames. Explains why when
 * it can't.
 */
export function resizeClip(
  labelling: Labelling,
  startFrame: number,
  range: ClipRange,
): Labelling | string {
  const clip = labelling.clips.find((c) => c.start_frame === startFrame);
  if (!clip) return `No Label Clip starts at frame ${startFrame}`;
  if (range.end_frame < range.start_frame) return "A Label Clip can't end before it starts";
  if (clipFrames(range) > MAX_CLIP_FRAMES) {
    return `A Label Clip is at most ${MAX_CLIP_FRAMES} frames long`;
  }
  if (sameClip(clip, range)) return labelling;
  const overlap = labelling.clips.find((c) => c !== clip && overlaps(c, range));
  if (overlap) {
    return `Frames ${range.start_frame}–${range.end_frame} overlap the Label Clip ${overlap.start_frame}–${overlap.end_frame}`;
  }
  return refill(withResize(labelling, startFrame, range), { ...clip, ...rangeOf(range) });
}

/**
 * The clip starting at `startFrame` moved to `range` with its labels outside it deleted, and no
 * refit: what the server holds once it takes the resize.
 */
export function withResize(labelling: Labelling, startFrame: number, range: ClipRange): Labelling {
  const clip = labelling.clips.find((c) => c.start_frame === startFrame);
  if (!clip) return labelling;
  const labels = new Map(labelling.labels);
  for (let frame = clip.start_frame; frame <= clip.end_frame; frame++) {
    if (!inRange(range, frame)) labels.delete(frame);
  }
  const clips = labelling.clips
    .map((c) =>
      c === clip && !sameClip(c, range)
        ? { ...c, start_frame: range.start_frame, end_frame: range.end_frame, eventsChecked: false }
        : c,
    )
    .toSorted((a, b) => a.start_frame - b.start_frame);
  return { ...labelling, clips, labels };
}

/** Deletes a clip and its labels. */
export function deleteClip(labelling: Labelling, startFrame: number): Labelling {
  const clip = labelling.clips.find((c) => c.start_frame === startFrame);
  if (!clip) return labelling;
  const labels = new Map(labelling.labels);
  for (let frame = clip.start_frame; frame <= clip.end_frame; frame++) labels.delete(frame);
  return { clips: labelling.clips.filter((c) => c !== clip), labels };
}

/** The frame after `frame`, staying on the clip's last frame. */
export function advance(clip: ClipRange, frame: number): number {
  return Math.min(frame + 1, clip.end_frame);
}

/** What bulk accept would do to a clip. */
export interface AcceptPreview {
  /** The labels it would add, by frame. */
  labels: ReadonlyMap<number, FrameLabel>;
  /** Unlabelled Suspect Frames it would leave for labelling by hand. */
  left: number;
}

/**
 * What bulk accept would do to `clip`: each unlabelled frame outside the suspect set takes its
 * proposal as a visible point, or absent where the model found nothing, and each unlabelled
 * Suspect Frame is left. Adds nothing when the review doesn't cover the clip.
 */
export function acceptPreview(
  labelling: Labelling,
  clip: LabelClip,
  { proposals, suspectIndices }: ProposalReview,
): AcceptPreview {
  const labels = new Map<number, FrameLabel>();
  let left = 0;
  if (clip.eventsOnly || proposals.length !== clipFrames(clip)) return { labels, left };
  for (const [index, proposal] of proposals.entries()) {
    const frame = clip.start_frame + index;
    if (labelling.labels.has(frame)) continue;
    if (suspectIndices.has(index)) {
      left++;
      continue;
    }
    labels.set(frame, {
      state: proposal ? "visible" : "absent",
      point: proposal?.point ?? null,
      source: "bulk_accepted",
      mark: null,
    });
  }
  return { labels, left };
}

export function bulkAccept(
  labelling: Labelling,
  clip: LabelClip,
  review: ProposalReview,
): Labelling {
  const { labels } = acceptPreview(labelling, clip, review);
  if (labels.size === 0) return labelling;
  return { ...labelling, labels: new Map([...labelling.labels, ...labels]) };
}

/** The next unlabelled frame after `frame`, with Suspect Frames first. Wraps within the clip. */
export function nextUnlabelled(
  labelling: Labelling,
  clip: ClipRange,
  frame: number,
  suspectIndices?: ReadonlySet<number>,
): number | null {
  const count = clipFrames(clip);
  const from = Math.min(Math.max(frame, clip.start_frame - 1), clip.end_frame);
  let next: number | null = null;
  for (let i = 1; i <= count; i++) {
    const index = (from - clip.start_frame + i) % count;
    const candidate = clip.start_frame + index;
    if (labelling.labels.has(candidate)) continue;
    if (!suspectIndices?.size || suspectIndices.has(index)) return candidate;
    next ??= candidate;
  }
  return next;
}

// --- Fill-in --------------------------------------------------------------------------------

/** A label the path can pass through: in play, with a point. */
type PathLabel = FrameLabel & { point: LabelPoint };

/** A picture with a Keyframe on any of its frames. */
interface Anchor {
  /** When the picture was filmed, in frames (`refill`). */
  time: number;
  /** Its first and last Keyframes: the same one unless several of its frames have their own. */
  first: FrameLabel;
  last: FrameLabel;
  /** Whether a fit may run on through the picture: no Keyframe in it is marked or off the path. */
  open: boolean;
}

/** A point the path goes through, and when. */
interface PathPoint {
  time: number;
  point: LabelPoint;
}

function onPath(label: FrameLabel): label is PathLabel {
  return label.state !== "absent" && label.point !== null;
}

function pathPoint(time: number, label: FrameLabel): PathPoint | null {
  return onPath(label) ? { time, point: label.point } : null;
}

/** The quadratic through three (t, value) samples, at `t`. */
function quadratic(samples: [number, number][], t: number): number {
  let sum = 0;
  for (const [i, [ti, vi]] of samples.entries()) {
    let weight = 1;
    for (const [j, [tj]] of samples.entries()) {
      if (j !== i) weight *= (t - tj) / (ti - tj);
    }
    sum += vi * weight;
  }
  return sum;
}

function clamp(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/**
 * The fill-in path between `a` and `b` at time `t`, x and y fitted separately with time as
 * parameter. A neighbouring Keyframe's point bends the path into a quadratic: with both, the
 * quadratics through (p, a, b) and (a, b, n) blend from left to right; with neither, the path is
 * a line.
 */
function pathAt(
  p: PathPoint | null,
  a: PathPoint,
  b: PathPoint,
  n: PathPoint | null,
  t: number,
): LabelPoint {
  const along = (axis: "x" | "y"): number => {
    const at = ({ time, point }: PathPoint): [number, number] => [time, point[axis]];
    const left = p ? quadratic([at(p), at(a), at(b)], t) : null;
    const right = n ? quadratic([at(a), at(b), at(n)], t) : null;
    const w = (t - a.time) / (b.time - a.time);
    if (left !== null && right !== null) return (1 - w) * left + w * right;
    if (left !== null) return left;
    if (right !== null) return right;
    return (1 - w) * a.point[axis] + w * b.point[axis];
  };
  return { x: clamp(along("x")), y: clamp(along("y")) };
}

/** The clip's frames grouped by the picture they show: a frame and the Repeated Frames after it. */
function picturesOf(clip: ClipRange, repeats: ReadonlySet<number> | undefined): number[][] {
  const pictures: number[][] = [];
  for (let frame = clip.start_frame; frame <= clip.end_frame; frame++) {
    const current = pictures.at(-1);
    if (current && repeats?.has(frame)) current.push(frame);
    else pictures.push([frame]);
  }
  return pictures;
}

/**
 * Drops the clip's filled frames and fills them again from its Keyframes, giving the frames that
 * show one picture one label. Only unlabelled frames are filled:
 *
 * - Where the picture has a Keyframe, its other frames copy the Keyframe's state and point, never
 *   its mark. An absent Keyframe, or one with no point, is not copied.
 * - Between two Keyframes with points, each picture takes one position on the path. Nothing is
 *   filled next to an absent Keyframe, and no fit crosses a contact or bounce mark. The label is
 *   occluded when both Keyframes are, else visible.
 *
 * The path runs on the order of the pictures, not their frame numbers: a broadcast films its
 * pictures evenly apart, but padding holds some of them for longer than others.
 */
export function refill(labelling: Labelling, clip: NewClip): Labelling {
  if (clip.eventsOnly) return labelling;
  const labels = new Map(labelling.labels);
  const fill = (frame: number, state: BallLabelState, point: LabelPoint) => {
    if (!labels.has(frame)) labels.set(frame, { state, point, source: "interpolated", mark: null });
  };
  const pictures = picturesOf(clip, labelling.repeats);
  const anchors: Anchor[] = [];
  for (const [i, frames] of pictures.entries()) {
    const keyframes: FrameLabel[] = [];
    for (const frame of frames) {
      const label = labels.get(frame);
      if (label?.source === "interpolated") labels.delete(frame);
      else if (label && isKeyframe(label)) keyframes.push(label);
    }
    const [first] = keyframes;
    if (!first) continue;
    // A frame copies the Keyframe before it in the picture, else the picture's first.
    let last = first;
    for (const frame of frames) {
      const label = labels.get(frame);
      if (label && isKeyframe(label)) last = label;
      else if (onPath(last)) fill(frame, last.state, last.point);
    }
    const open = keyframes.every((label) => label.mark === null && onPath(label));
    anchors.push({ time: clip.start_frame + i, first, last, open });
  }
  for (const [i, from] of anchors.entries()) {
    const to = anchors[i + 1];
    const a = pathPoint(from.time, from.last);
    const b = to ? pathPoint(to.time, to.first) : null;
    if (!to || !a || !b) continue;
    const before = from.open ? anchors[i - 1] : undefined;
    const after = to.open ? anchors[i + 2] : undefined;
    const p = before ? pathPoint(before.time, before.last) : null;
    const n = after ? pathPoint(after.time, after.first) : null;
    const state =
      from.last.state === "occluded" && to.first.state === "occluded" ? "occluded" : "visible";
    for (let t = a.time + 1; t < b.time; t++) {
      const point = pathAt(p, a, b, n, t);
      for (const frame of pictures[t - clip.start_frame] ?? []) fill(frame, state, point);
    }
  }
  return { ...labelling, labels };
}

// --- Syncing --------------------------------------------------------------------------------

/** The requests that take the server from `saved` to `next`, in the order to send them. */
export interface SyncPlan {
  deleteClips: number[];
  resizeClips: { from_start: number; clip: ClipRange }[];
  addClips: NewClip[];
  clipTags: { start_frame: number; tags: HardCase[] }[];
  frames: FrameLabelIn[];
  /** Sent last: the frames before them may clear a clip's check on the server. */
  eventsChecked: { start_frame: number; events_checked: boolean }[];
}

/** Whether two ranges have the same start and end. */
export function sameClip(a: ClipRange, b: ClipRange): boolean {
  return a.start_frame === b.start_frame && a.end_frame === b.end_frame;
}

function keptClip(a: LabelClip, b: LabelClip): boolean {
  return a.eventsOnly === b.eventsOnly && sameClip(a, b);
}

function sameTags(a: readonly HardCase[], b: readonly HardCase[]): boolean {
  return a.length === b.length && a.every((tag, i) => tag === b[i]);
}

function rangeOf({ start_frame, end_frame }: ClipRange): ClipRange {
  return { start_frame, end_frame };
}

export function syncPlan(
  saved: Labelling,
  next: Labelling,
  consultedAt: (frame: number) => boolean = () => true,
  proposalModelAt?: (frame: number) => string | null,
): SyncPlan {
  const gone = saved.clips.filter((c) => !next.clips.some((n) => keptClip(c, n)));
  const fresh = next.clips.filter((c) => !saved.clips.some((s) => keptClip(c, s)));
  // A changed clip that overlaps exactly one changed clip on the other side was resized. Clips
  // never overlap within one Labelling, so a resize never lands on frames another clip holds.
  const resizes = gone.flatMap((from) => {
    const onto = fresh.filter((c) => overlaps(c, from));
    const [to] = onto;
    return onto.length === 1 &&
      to &&
      to.eventsOnly === from.eventsOnly &&
      gone.filter((c) => overlaps(c, to)).length === 1
      ? [{ from, to }]
      : [];
  });
  const deleted = gone.filter((c) => !resizes.some((r) => r.from === c));
  const added = fresh.filter((c) => !resizes.some((r) => r.to === c));
  // A resized clip keeps its tags; an added one comes back from the server with none.
  const clipTags = next.clips.flatMap((clip) => {
    const before = added.includes(clip)
      ? undefined
      : (resizes.find((r) => r.to === clip)?.from ?? saved.clips.find((s) => keptClip(s, clip)));
    return sameTags(before?.tags ?? [], clip.tags)
      ? []
      : [{ start_frame: clip.start_frame, tags: [...clip.tags] }];
  });
  // Deleting a clip deletes its labels on the server, and resizing one deletes those outside it.
  const goneOnServer = (frame: number) =>
    deleted.some((c) => inRange(c, frame)) ||
    resizes.some(({ from, to }) => inRange(from, frame) && !inRange(to, frame));
  const frames: FrameLabelIn[] = [];
  const marksMoved: number[] = [];
  const all = new Set([...saved.labels.keys(), ...next.labels.keys()]);
  for (const frame of [...all].toSorted((a, b) => a - b)) {
    const before = goneOnServer(frame) ? undefined : saved.labels.get(frame);
    const after = next.labels.get(frame);
    if (markChanged(before, after)) marksMoved.push(frame);
    if (after === undefined) {
      if (before !== undefined) frames.push({ frame, label: null });
    } else if (!sameLabel(before, after)) {
      const consulted = consultedAt(frame);
      const proposalModel = consulted ? (proposalModelAt?.(frame) ?? null) : null;
      frames.push({
        frame,
        label: {
          state: after.state,
          point: after.point,
          kind: LABEL_KIND[after.source],
          mark: after.mark,
          consulted,
          ...(proposalModel !== null ? { proposal_model: proposalModel } : {}),
        },
      });
    }
  }
  // What the server holds once the other requests land: an added or resized clip is unchecked,
  // and so is one whose marks changed.
  const eventsChecked = next.clips.flatMap((clip) => {
    const kept = saved.clips.find((s) => keptClip(s, clip));
    const onServer =
      kept !== undefined && kept.eventsChecked && !marksMoved.some((f) => inRange(clip, f));
    return onServer === clip.eventsChecked
      ? []
      : [{ start_frame: clip.start_frame, events_checked: clip.eventsChecked }];
  });
  return {
    deleteClips: deleted.map((c) => c.start_frame),
    resizeClips: resizes.map(({ from, to }) => ({
      from_start: from.start_frame,
      clip: rangeOf(to),
    })),
    addClips: added.map((c) => (c.eventsOnly ? { ...rangeOf(c), eventsOnly: true } : rangeOf(c))),
    clipTags,
    frames,
    eventsChecked,
  };
}

/** A sync plan's frames in frame order, grouped by the Label Clip of `next` holding them: one request each. */
export function framesByClip(
  next: Labelling,
  frames: readonly FrameLabelIn[],
): { clip: LabelClip | undefined; frames: FrameLabelIn[] }[] {
  const groups: { clip: LabelClip | undefined; frames: FrameLabelIn[] }[] = [];
  for (const item of frames) {
    const clip = clipAt(next, item.frame);
    const group = groups.at(-1);
    if (group && group.clip === clip && group.frames.length < MAX_CLIP_FRAMES) {
      group.frames.push(item);
    } else groups.push({ clip, frames: [item] });
  }
  return groups;
}

/** `saved` with the given frames' labels taken from `next`: a sent chunk of a sync plan. */
export function withFramesFrom(
  saved: Labelling,
  next: Labelling,
  frames: readonly number[],
): Labelling {
  const labels = new Map(saved.labels);
  let clips = saved.clips;
  for (const frame of frames) {
    const label = next.labels.get(frame);
    if (markChanged(labels.get(frame), label)) clips = uncheck(clips, frame);
    if (label === undefined) labels.delete(frame);
    else labels.set(frame, label);
  }
  return { clips, labels };
}

export function isEmptyPlan(plan: SyncPlan): boolean {
  return (
    plan.deleteClips.length === 0 &&
    plan.resizeClips.length === 0 &&
    plan.addClips.length === 0 &&
    plan.clipTags.length === 0 &&
    plan.frames.length === 0 &&
    plan.eventsChecked.length === 0
  );
}
