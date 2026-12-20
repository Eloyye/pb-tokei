import type { ClipRange, LabelClip } from "./ballLabels";
import { FPS } from "./frames";

const EVENTS_ONLY_CLIP_FRAMES = 10 * FPS;

/** The first uncovered stretch of a Play Segment, capped at ten seconds per check. */
export function nextFootage(
  segments: readonly ClipRange[],
  clips: readonly ClipRange[],
): ClipRange | undefined {
  for (const segment of segments) {
    let start = segment.start_frame;
    let end = segment.end_frame;
    for (const clip of clips) {
      if (clip.start_frame > start) {
        end = Math.min(end, clip.start_frame - 1);
        break;
      }
      start = Math.max(start, clip.end_frame + 1);
    }
    if (start <= end)
      return { start_frame: start, end_frame: Math.min(end, start + EVENTS_ONLY_CLIP_FRAMES - 1) };
  }
}

export function nextUnchecked(clips: readonly LabelClip[], current?: LabelClip) {
  return (
    clips.find((c) => !c.eventsChecked && (!current || c.start_frame > current.start_frame)) ??
    clips.find((c) => !c.eventsChecked && c.start_frame !== current?.start_frame)
  );
}

export function resumeFrame(key: string) {
  try {
    const saved = localStorage.getItem(key);
    return saved === null ? null : Number(saved);
  } catch {
    return null;
  }
}
