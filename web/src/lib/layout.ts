import type { CourtOrientation } from "./courtView";

/** The workspace's resizable panel sizes, in CSS pixels. */

export interface PanelSizes {
  /** Width of the right column. */
  readonly side: number;
  /** Height of the bottom row (Rallies and Timeline). */
  readonly bottom: number;
  /** Width of the Rallies panel. */
  readonly rallies: number;
}

export const DEFAULT_SIZES: PanelSizes = { side: 380, bottom: 250, rallies: 220 };

const LIMITS: Record<keyof PanelSizes, [number, number]> = {
  side: [300, 560],
  bottom: [170, 440],
  rallies: [170, 360],
};

/** `value` for panel `key`, rounded and kept within that panel's limits. */
export function clampSize(key: keyof PanelSizes, value: number): number {
  const [min, max] = LIMITS[key];
  return Math.round(Math.min(max, Math.max(min, value)));
}

export type CourtSlot = "main" | "side";

export interface CourtLayout {
  readonly swapped: boolean;
  readonly orientation: Readonly<Record<CourtSlot, CourtOrientation>>;
}

export const DEFAULT_COURT_LAYOUT: CourtLayout = {
  swapped: false,
  orientation: { main: "horizontal", side: "vertical" },
};
