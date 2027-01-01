/** The ball's estimated path where a hit hides it, drawn in place of the track's straight line. */
import type { BallEventOut, BallTrackingFrameOut } from "../api/client";

/** A point of the Monitor's ball trail. */
export interface TrailPoint extends Pick<
  BallTrackingFrameOut,
  "frame" | "x" | "y" | "interpolated"
> {
  /** Null for an estimated point, which joins the tracks on either side. */
  track_id: number | null;
}

/**
 * `trail`, which runs from `firstFrame` to `frame`, with the estimated ball on the frames around a
 * contact that hides it. An empty trail stays empty, since its track isn't loaded.
 */
export function withHiddenBall(
  trail: readonly TrailPoint[],
  events: readonly BallEventOut[],
  firstFrame: number,
  frame: number,
): readonly TrailPoint[] {
  const hidden = events.flatMap((event) =>
    event.kind === "contact"
      ? event.hidden_path.filter((point) => point.frame >= firstFrame && point.frame <= frame)
      : [],
  );
  if (trail.length === 0 || hidden.length === 0) return trail;
  const byFrame = new Map(trail.map((point) => [point.frame, point]));
  for (const point of hidden) {
    // Two contacts can share a gap. The track itself always wins.
    if (byFrame.get(point.frame)?.interpolated === false) continue;
    byFrame.set(point.frame, { ...point, interpolated: true, track_id: null });
  }
  return [...byFrame.values()].toSorted((a, b) => a.frame - b.frame);
}
