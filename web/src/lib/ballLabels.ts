/**
 * Ball labelling's client model: Label Clips and one label per frame, edited by pure functions
 * so each edit is one undo step (docs/annotation-ui.md, "Label ball").
 */
import type {
  BallLabels,
  BallLabelState,
  BallProposal,
  FrameLabelIn,
  LabelPoint,
  LabelSource,
} from "../api/client";

export interface LabelClip {
  start_frame: number;
  end_frame: number;
}

export interface FrameLabel {
  state: BallLabelState;
  /** Required when visible, an estimate when occluded, null when absent. */
  point: LabelPoint | null;
  source: LabelSource;
}

/** The longest Label Clip the server takes (a minute of video). */
export const MAX_CLIP_FRAMES = 3600;

export interface Labelling {
  /** In frame order, never overlapping. */
  clips: readonly LabelClip[];
  labels: ReadonlyMap<number, FrameLabel>;
}

export function fromServer(out: BallLabels): Labelling {
  const labels = new Map<number, FrameLabel>();
  for (const clip of out.clips) {
    for (const { frame, state, point, source } of clip.labels) {
      labels.set(frame, { state, point, source });
    }
  }
  return {
    clips: out.clips.map(({ start_frame, end_frame }) => ({ start_frame, end_frame })),
    labels,
  };
}

export function clipAt(labelling: Labelling, frame: number): LabelClip | undefined {
  return labelling.clips.find((c) => c.start_frame <= frame && frame <= c.end_frame);
}

export function clipFrames(clip: LabelClip): number {
  return clip.end_frame - clip.start_frame + 1;
}

export function labelledCount(labelling: Labelling, clip: LabelClip): number {
  let count = 0;
  for (let frame = clip.start_frame; frame <= clip.end_frame; frame++) {
    if (labelling.labels.has(frame)) count++;
  }
  return count;
}

export function isFinished(labelling: Labelling, clip: LabelClip): boolean {
  return labelledCount(labelling, clip) === clipFrames(clip);
}

function samePoint(a: LabelPoint | null, b: LabelPoint | null): boolean {
  return a === b || (a !== null && b !== null && a.x === b.x && a.y === b.y);
}

/**
 * `confirmed` when the label is the proposal unchanged: visible at the proposed point, or absent
 * where the model found nothing. Anything else is `changed`.
 */
export function sourceOf(
  state: BallLabelState,
  point: LabelPoint | null,
  proposal: BallProposal | null,
): LabelSource {
  const confirmed =
    proposal === null
      ? state === "absent"
      : state === "visible" && samePoint(point, proposal.point);
  return confirmed ? "confirmed" : "changed";
}

/** The point on screen for a frame: its label's, else the proposal's. */
export function shownPoint(
  labelling: Labelling,
  frame: number,
  proposal: BallProposal | null,
): LabelPoint | null {
  const label = labelling.labels.get(frame);
  return label ? label.point : (proposal?.point ?? null);
}

/** Sets or clears one frame's label. Frames outside every clip, and no-ops, return `labelling`. */
function withLabel(labelling: Labelling, frame: number, label: FrameLabel | null): Labelling {
  if (!clipAt(labelling, frame)) return labelling;
  const current = labelling.labels.get(frame);
  if (label === null ? current === undefined : sameLabel(current, label)) return labelling;
  const labels = new Map(labelling.labels);
  if (label === null) labels.delete(frame);
  else labels.set(frame, label);
  return { ...labelling, labels };
}

function sameLabel(a: FrameLabel | undefined, b: FrameLabel): boolean {
  return a !== undefined && a.state === b.state && samePoint(a.point, b.point);
}

function labelled(
  state: BallLabelState,
  point: LabelPoint | null,
  proposal: BallProposal | null,
): FrameLabel {
  return { state, point, source: sourceOf(state, point, proposal) };
}

/** Accepts what is shown: an existing label stays; otherwise the proposal, or absent without one. */
export function accept(
  labelling: Labelling,
  frame: number,
  proposal: BallProposal | null,
): Labelling {
  if (labelling.labels.has(frame)) return labelling;
  return proposal
    ? withLabel(labelling, frame, labelled("visible", proposal.point, proposal))
    : withLabel(labelling, frame, labelled("absent", null, null));
}

export function placePoint(
  labelling: Labelling,
  frame: number,
  point: LabelPoint,
  proposal: BallProposal | null,
): Labelling {
  return withLabel(labelling, frame, labelled("visible", point, proposal));
}

/** Marks the ball occluded, keeping the point on screen as the estimate. */
export function markOccluded(
  labelling: Labelling,
  frame: number,
  proposal: BallProposal | null,
): Labelling {
  const point = shownPoint(labelling, frame, proposal);
  return withLabel(labelling, frame, labelled("occluded", point, proposal));
}

export function markAbsent(
  labelling: Labelling,
  frame: number,
  proposal: BallProposal | null,
): Labelling {
  return withLabel(labelling, frame, labelled("absent", null, proposal));
}

export function clearLabel(labelling: Labelling, frame: number): Labelling {
  return withLabel(labelling, frame, null);
}

/** Adds a clip, or explains why it can't be added. */
export function addClip(labelling: Labelling, clip: LabelClip): Labelling | string {
  if (clip.end_frame < clip.start_frame) return "A Label Clip can't end before it starts";
  if (clipFrames(clip) > MAX_CLIP_FRAMES) {
    return `A Label Clip is at most ${MAX_CLIP_FRAMES} frames long`;
  }
  const overlap = labelling.clips.find(
    (c) => c.start_frame <= clip.end_frame && clip.start_frame <= c.end_frame,
  );
  if (overlap) {
    return `Frames ${clip.start_frame}–${clip.end_frame} overlap the Label Clip ${overlap.start_frame}–${overlap.end_frame}`;
  }
  const clips = [...labelling.clips, clip].toSorted((a, b) => a.start_frame - b.start_frame);
  return { ...labelling, clips };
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
export function advance(clip: LabelClip, frame: number): number {
  return Math.min(frame + 1, clip.end_frame);
}

/** The next unlabelled frame in the clip after `frame`, wrapping to its start; null if none. */
export function nextUnlabelled(
  labelling: Labelling,
  clip: LabelClip,
  frame: number,
): number | null {
  const count = clipFrames(clip);
  const from = Math.min(Math.max(frame, clip.start_frame - 1), clip.end_frame);
  for (let i = 1; i <= count; i++) {
    const candidate = clip.start_frame + ((from - clip.start_frame + i) % count);
    if (!labelling.labels.has(candidate)) return candidate;
  }
  return null;
}

/** The requests that take the server from `saved` to `next`, in the order to send them. */
export interface SyncPlan {
  deleteClips: number[];
  addClips: LabelClip[];
  frames: FrameLabelIn[];
}

function sameClip(a: LabelClip, b: LabelClip): boolean {
  return a.start_frame === b.start_frame && a.end_frame === b.end_frame;
}

export function syncPlan(saved: Labelling, next: Labelling): SyncPlan {
  const deleted = saved.clips.filter((c) => !next.clips.some((n) => sameClip(c, n)));
  const added = next.clips.filter((c) => !saved.clips.some((s) => sameClip(c, s)));
  // Deleting a clip deletes its labels on the server too.
  const inDeleted = (frame: number) =>
    deleted.some((c) => c.start_frame <= frame && frame <= c.end_frame);
  const frames: FrameLabelIn[] = [];
  const all = new Set([...saved.labels.keys(), ...next.labels.keys()]);
  for (const frame of [...all].toSorted((a, b) => a - b)) {
    const before = inDeleted(frame) ? undefined : saved.labels.get(frame);
    const after = next.labels.get(frame);
    if (after === undefined) {
      if (before !== undefined) frames.push({ frame, label: null });
    } else if (!sameLabel(before, after)) {
      frames.push({ frame, label: { state: after.state, point: after.point } });
    }
  }
  return {
    deleteClips: deleted.map((c) => c.start_frame),
    addClips: added,
    frames,
  };
}

export function isEmptyPlan(plan: SyncPlan): boolean {
  return plan.deleteClips.length === 0 && plan.addClips.length === 0 && plan.frames.length === 0;
}
