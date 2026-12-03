import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  chooseInitialWindowState,
  type DisplayInfo,
  loadWindowState,
  parseWindowStateFile,
  recordSnapshot,
  saveWindowState,
  type WindowSnapshot,
} from "./windowState.js";

const DEFAULTS = { width: 1440, height: 900, minWidth: 960, minHeight: 600 };
const PRIMARY: DisplayInfo = { id: 1, workArea: { x: 0, y: 25, width: 1920, height: 1055 } };
const EXTERNAL: DisplayInfo = { id: 2, workArea: { x: 1920, y: 0, width: 2560, height: 1440 } };

const DEFAULT_STATE = {
  bounds: { width: 1440, height: 900 },
  isMaximized: false,
  isFullScreen: false,
};

function snapshot(overrides: Partial<WindowSnapshot> = {}): WindowSnapshot {
  return {
    bounds: { x: 100, y: 120, width: 1200, height: 800 },
    displayId: 1,
    isMaximized: false,
    isFullScreen: false,
    ...overrides,
  };
}

describe("window state persistence", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function tempFile(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pb-tokei-window-state-"));
    tempDirs.push(root);
    return path.join(root, "nested", "window-state.json");
  }

  it("round-trips a saved file", () => {
    const filePath = tempFile();
    const file = recordSnapshot(null, snapshot({ isMaximized: true }));
    saveWindowState(filePath, file);
    expect(loadWindowState(filePath)).toEqual(file);
  });

  it("loads nothing from a missing or malformed file", () => {
    const filePath = tempFile();
    expect(loadWindowState(filePath)).toBeNull();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, "{not json");
    expect(loadWindowState(filePath)).toBeNull();
  });
});

describe("parseWindowStateFile", () => {
  it("rejects malformed shapes", () => {
    const valid = recordSnapshot(null, snapshot());
    const malformed: unknown[] = [
      null,
      [],
      { ...valid, version: 2 },
      { ...valid, lastDisplayId: "1" },
      { ...valid, byDisplay: null },
      { ...valid, byDisplay: { "1": { ...snapshot(), isMaximized: "yes" } } },
      { ...valid, byDisplay: { "1": snapshot({ bounds: { x: 0, y: 0, width: 0, height: 10 } }) } },
      {
        ...valid,
        byDisplay: { "1": snapshot({ bounds: { x: Number.NaN, y: 0, width: 10, height: 10 } }) },
      },
    ];
    for (const raw of malformed) {
      expect(parseWindowStateFile(raw)).toBeNull();
    }
    expect(parseWindowStateFile(JSON.parse(JSON.stringify(valid)))).toEqual(valid);
  });
});

describe("recordSnapshot", () => {
  it("keeps other displays' entries and tracks the last display", () => {
    const first = recordSnapshot(null, snapshot());
    const second = recordSnapshot(first, snapshot({ displayId: 2 }));
    expect(second.lastDisplayId).toBe(2);
    expect(Object.keys(second.byDisplay).toSorted()).toEqual(["1", "2"]);
    expect(second.byDisplay["1"]).toEqual(snapshot());
  });
});

describe("chooseInitialWindowState", () => {
  it("uses the default size with no file", () => {
    expect(chooseInitialWindowState(null, [PRIMARY], DEFAULTS)).toEqual(DEFAULT_STATE);
  });

  it("restores bounds, maximized and full-screen on the same display", () => {
    const file = recordSnapshot(
      null,
      snapshot({
        displayId: 2,
        bounds: { x: 2000, y: 100, width: 1600, height: 1000 },
        isMaximized: true,
        isFullScreen: true,
      }),
    );
    expect(chooseInitialWindowState(file, [PRIMARY, EXTERNAL], DEFAULTS)).toEqual({
      bounds: { x: 2000, y: 100, width: 1600, height: 1000 },
      isMaximized: true,
      isFullScreen: true,
    });
  });

  it("falls back to the default when the saved display is gone", () => {
    const file = recordSnapshot(null, snapshot({ displayId: 2, isFullScreen: true }));
    expect(chooseInitialWindowState(file, [PRIMARY], DEFAULTS)).toEqual(DEFAULT_STATE);
  });

  it("restores another connected display's state when the last display is gone", () => {
    const onPrimary = recordSnapshot(null, snapshot({ displayId: 1, isMaximized: true }));
    const file = recordSnapshot(onPrimary, snapshot({ displayId: 2 }));
    expect(chooseInitialWindowState(file, [PRIMARY], DEFAULTS)).toEqual({
      bounds: { x: 100, y: 120, width: 1200, height: 800 },
      isMaximized: true,
      isFullScreen: false,
    });
  });

  it("falls back to the default when no connected display has a snapshot", () => {
    const file = {
      version: 1 as const,
      lastDisplayId: 2,
      byDisplay: { "3": snapshot({ displayId: 3 }) },
    };
    expect(chooseInitialWindowState(file, [PRIMARY, EXTERNAL], DEFAULTS)).toEqual(DEFAULT_STATE);
  });

  it("keeps the minimum size on a work area smaller than it, pinned to the origin", () => {
    const small: DisplayInfo = { id: 1, workArea: { x: 0, y: 0, width: 800, height: 500 } };
    const file = recordSnapshot(
      null,
      snapshot({ bounds: { x: 50, y: 50, width: 700, height: 400 } }),
    );
    expect(chooseInitialWindowState(file, [small], DEFAULTS).bounds).toEqual({
      x: 0,
      y: 0,
      width: 960,
      height: 600,
    });
  });

  it("falls back to the default when the window would be offscreen", () => {
    const file = recordSnapshot(
      null,
      snapshot({ bounds: { x: 5000, y: 5000, width: 1200, height: 800 }, isMaximized: true }),
    );
    expect(chooseInitialWindowState(file, [PRIMARY], DEFAULTS)).toEqual(DEFAULT_STATE);
  });

  it("clamps oversized and partly offscreen bounds into the work area", () => {
    const file = recordSnapshot(
      null,
      snapshot({ bounds: { x: 1500, y: -200, width: 3000, height: 2000 } }),
    );
    expect(chooseInitialWindowState(file, [PRIMARY], DEFAULTS).bounds).toEqual({
      x: 0,
      y: 25,
      width: 1920,
      height: 1055,
    });

    const shifted = recordSnapshot(
      null,
      snapshot({ bounds: { x: 1700, y: 900, width: 1000, height: 700 } }),
    );
    expect(chooseInitialWindowState(shifted, [PRIMARY], DEFAULTS).bounds).toEqual({
      x: 920,
      y: 380,
      width: 1000,
      height: 700,
    });
  });

  it("never restores smaller than the minimum size", () => {
    const file = recordSnapshot(
      null,
      snapshot({ bounds: { x: 100, y: 100, width: 400, height: 300 } }),
    );
    expect(chooseInitialWindowState(file, [PRIMARY], DEFAULTS).bounds).toEqual({
      x: 100,
      y: 100,
      width: 960,
      height: 600,
    });
  });
});
