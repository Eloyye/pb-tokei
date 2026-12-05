import type { FrameRange } from "./timeline";

/**
 * Which form of a Timeline bar's label fits the bar. Labels are set in the mono font at 11px,
 * so a label's width follows from its character count.
 */

/** One character of the 11px mono label font, rounded up across SF Mono, Menlo and Consolas. */
export const CHAR_PX = 6.75;

/** The bar's borders, the label's left indent and a gap before the bar's right edge. */
export const LABEL_PAD_PX = 10;

/** The bar width, in pixels, that shows `text` whole. */
export function labelWidthPx(text: string): number {
  return LABEL_PAD_PX + text.length * CHAR_PX;
}

/**
 * The index of the first of `candidates` (longest first) that fits a bar `barPx` wide, or -1
 * when none fits. Before the lane is measured (`barPx` null), the longest form shows.
 */
export function fitLabel(candidates: readonly string[], barPx: number | null): number {
  if (barPx === null) return 0;
  return candidates.findIndex((text) => labelWidthPx(text) <= barPx);
}

/** How wide frames `[start, endExclusive)` draw across a lane `laneWidth` pixels wide. */
export function barWidthPx(
  view: FrameRange,
  start: number,
  endExclusive: number,
  laneWidth: number | null,
): number | null {
  return laneWidth === null ? null : ((endExclusive - start) / (view.end - view.start)) * laneWidth;
}
