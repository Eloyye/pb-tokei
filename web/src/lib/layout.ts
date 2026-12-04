import type { CourtOrientation } from "./courtView";

export const ROOT_FONT_SIZE_PX = 16;

/** Resizable panel sizes stored in 100%-scale base pixels and rendered in rem. */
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

export function clampSize(key: keyof PanelSizes, basePx: number): number {
  const [min, max] = LIMITS[key];
  return Math.round(Math.min(max, Math.max(min, basePx)));
}

export function baseSizeToScreenPx(basePx: number, scale: number): number {
  return Math.round(basePx * scale);
}

export function screenPxToBaseSize(key: keyof PanelSizes, screenPx: number, scale: number): number {
  return clampSize(key, screenPx / scale);
}

export function baseSizeToRem(basePx: number): string {
  return `${basePx / ROOT_FONT_SIZE_PX}rem`;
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
