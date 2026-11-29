import type { Match } from "../api/client";

export type CalibrateProgress = Pick<
  Match,
  "total_segments" | "mapped_segments" | "tracked_segments"
>;

/** Calibrate is done once the Match has Play Segments and every one is mapped and tracked. */
export function calibrateDone(match: CalibrateProgress): boolean {
  const total = match.total_segments;
  return total > 0 && match.mapped_segments === total && match.tracked_segments === total;
}

export function calibrateProgress(match: CalibrateProgress): string {
  const total = match.total_segments;
  return `${match.mapped_segments}/${total} mapped · ${match.tracked_segments}/${total} tracked`;
}
