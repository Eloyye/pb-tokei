import type { FrameRange } from "./timeline";

/**
 * Which form of a Timeline bar's label fits the bar. Labels are set in the 0.6875rem mono font,
 * so a label's width follows from its character count. Widths are in rem.
 */

/** One character of the 0.6875rem mono label font, erring wide of a mono glyph (about 0.6em). */
export const MONO_CHAR_REM = 0.6875 * 0.62;

/** The bar's borders, the label's left indent and a gap before the bar's right edge. */
export const LABEL_PAD_REM = 0.625;

/** The bar width that shows `text` whole. */
export function labelWidthRem(text: string): number {
  return LABEL_PAD_REM + text.length * MONO_CHAR_REM;
}

/**
 * The index of the first of `candidates` (longest first) that fits a bar `barRem` wide, or -1
 * when none fits. Before the lane is measured (`barRem` null), the longest form shows.
 */
export function fitLabel(candidates: readonly string[], barRem: number | null): number {
  if (barRem === null) return 0;
  return candidates.findIndex((text) => labelWidthRem(text) <= barRem);
}

/** How wide frames `[start, endExclusive)` draw across a lane `laneRem` wide. */
export function barWidthRem(
  view: FrameRange,
  start: number,
  endExclusive: number,
  laneRem: number | null,
): number | null {
  return laneRem === null ? null : ((endExclusive - start) / (view.end - view.start)) * laneRem;
}
