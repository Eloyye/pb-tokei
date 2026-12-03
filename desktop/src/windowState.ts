import fs from "node:fs";
import path from "node:path";

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DisplayInfo {
  readonly id: number;
  readonly workArea: Rect;
}

export interface WindowSnapshot {
  readonly bounds: Rect;
  readonly displayId: number;
  readonly isMaximized: boolean;
  readonly isFullScreen: boolean;
}

export interface WindowStateFile {
  readonly version: 1;
  readonly lastDisplayId: number;
  readonly byDisplay: Readonly<Record<string, WindowSnapshot>>;
}

export interface InitialWindowState {
  readonly bounds: Rect | { readonly width: number; readonly height: number };
  readonly isMaximized: boolean;
  readonly isFullScreen: boolean;
}

export interface WindowDefaults {
  readonly width: number;
  readonly height: number;
  readonly minWidth: number;
  readonly minHeight: number;
}

const MIN_VISIBLE_WIDTH = 100;
const MIN_VISIBLE_HEIGHT = 50;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function parseRect(raw: unknown): Rect | null {
  if (!isRecord(raw)) {
    return null;
  }
  const { x, y, width, height } = raw;
  if (
    !isFiniteNumber(x) ||
    !isFiniteNumber(y) ||
    !isFiniteNumber(width) ||
    !isFiniteNumber(height)
  ) {
    return null;
  }
  if (width <= 0 || height <= 0) {
    return null;
  }
  return { x, y, width, height };
}

function parseSnapshot(raw: unknown): WindowSnapshot | null {
  if (!isRecord(raw)) {
    return null;
  }
  const bounds = parseRect(raw.bounds);
  const { displayId, isMaximized, isFullScreen } = raw;
  if (
    bounds === null ||
    !isFiniteNumber(displayId) ||
    typeof isMaximized !== "boolean" ||
    typeof isFullScreen !== "boolean"
  ) {
    return null;
  }
  return { bounds, displayId, isMaximized, isFullScreen };
}

export function parseWindowStateFile(raw: unknown): WindowStateFile | null {
  if (!isRecord(raw) || raw.version !== 1 || !isFiniteNumber(raw.lastDisplayId)) {
    return null;
  }
  if (!isRecord(raw.byDisplay)) {
    return null;
  }
  const byDisplay: Record<string, WindowSnapshot> = {};
  for (const [key, value] of Object.entries(raw.byDisplay)) {
    const snapshot = parseSnapshot(value);
    if (snapshot === null) {
      return null;
    }
    byDisplay[key] = snapshot;
  }
  return { version: 1, lastDisplayId: raw.lastDisplayId, byDisplay };
}

export function recordSnapshot(
  previous: WindowStateFile | null,
  snapshot: WindowSnapshot,
): WindowStateFile {
  return {
    version: 1,
    lastDisplayId: snapshot.displayId,
    byDisplay: { ...previous?.byDisplay, [String(snapshot.displayId)]: snapshot },
  };
}

function overlap(a: Rect, b: Rect): { readonly width: number; readonly height: number } {
  return {
    width: Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x),
    height: Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y),
  };
}

function fitAxis(start: number, size: number, areaStart: number, areaSize: number): number {
  return Math.max(areaStart, Math.min(start, areaStart + areaSize - size));
}

export function chooseInitialWindowState(
  file: WindowStateFile | null,
  displays: readonly DisplayInfo[],
  defaults: WindowDefaults,
): InitialWindowState {
  const fallback: InitialWindowState = {
    bounds: { width: defaults.width, height: defaults.height },
    isMaximized: false,
    isFullScreen: false,
  };
  if (file === null) {
    return fallback;
  }
  const candidates = [
    ...displays.filter((display) => display.id === file.lastDisplayId),
    ...displays.filter((display) => display.id !== file.lastDisplayId),
  ];
  for (const display of candidates) {
    const snapshot = file.byDisplay[String(display.id)];
    if (snapshot !== undefined) {
      const restored = restoreOnDisplay(snapshot, display.workArea, defaults);
      if (restored !== null) {
        return restored;
      }
    }
  }
  return fallback;
}

function restoreOnDisplay(
  snapshot: WindowSnapshot,
  area: Rect,
  defaults: WindowDefaults,
): InitialWindowState | null {
  const visible = overlap(snapshot.bounds, area);
  if (visible.width < MIN_VISIBLE_WIDTH || visible.height < MIN_VISIBLE_HEIGHT) {
    return null;
  }
  const width = Math.max(defaults.minWidth, Math.min(snapshot.bounds.width, area.width));
  const height = Math.max(defaults.minHeight, Math.min(snapshot.bounds.height, area.height));
  return {
    bounds: {
      x: fitAxis(snapshot.bounds.x, width, area.x, area.width),
      y: fitAxis(snapshot.bounds.y, height, area.y, area.height),
      width,
      height,
    },
    isMaximized: snapshot.isMaximized,
    isFullScreen: snapshot.isFullScreen,
  };
}

export function loadWindowState(filePath: string): WindowStateFile | null {
  try {
    return parseWindowStateFile(JSON.parse(fs.readFileSync(filePath, "utf8")));
  } catch {
    return null;
  }
}

export function saveWindowState(filePath: string, file: WindowStateFile): void {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(tmpPath, `${JSON.stringify(file, null, 2)}\n`);
    fs.renameSync(tmpPath, filePath);
  } catch {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      return;
    }
  }
}
