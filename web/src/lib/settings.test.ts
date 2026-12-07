// @vitest-environment happy-dom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const SETTINGS_KEY = "pb-tokei:settings";
const LEGACY_SIZES_KEY = "pb-tokei:panel-sizes";
const LEGACY_COURT_KEY = "pb-tokei:court-layout";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  vi.resetModules();
});

function signalStorageChange(key: string | null, newValue: string | null): void {
  window.dispatchEvent(new StorageEvent("storage", { key, newValue, storageArea: localStorage }));
}

describe("Settings parsing", () => {
  it.each([null, "null", "not JSON", "[]", '{"version":999,"panelSizes":{"side":450}}'])(
    "loads the defaults for %j",
    async (stored) => {
      if (stored !== null) localStorage.setItem(SETTINGS_KEY, stored);
      const { useSettings } = await import("./settings");

      expect(renderHook(useSettings).result.current).toEqual({
        version: 1,
        theme: "dark",
        palette: "default",
        colourOverrides: {},
        uiScale: 100,
        panelSizes: { side: 380, bottom: 250, rallies: 220 },
        courtLayout: { swapped: false, orientation: { main: "horizontal", side: "vertical" } },
        computeBackend: "local",
        audio: { volume: 1, muted: false },
        showBallOverlay: true,
        showAcceptPreview: false,
        collapsedCalibrateSections: [],
      });
    },
  );

  it("keeps valid fields, clamps sizes, and defaults invalid fields", async () => {
    localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({
        version: 1,
        theme: "system",
        panelSizes: { side: 420, bottom: 9999, rallies: "wide", monitor: 100 },
        courtLayout: { swapped: true, orientation: { main: "vertical", side: "diagonal" } },
        computeBackend: "cloud",
        collapsedCalibrateSections: ["ball-tracking", "anchors", "typo", "anchors", 17],
        extra: true,
      }),
    );
    const { useSettings } = await import("./settings");

    expect(renderHook(useSettings).result.current).toEqual({
      version: 1,
      theme: "system",
      palette: "default",
      colourOverrides: {},
      uiScale: 100,
      panelSizes: { side: 420, bottom: 440, rallies: 220 },
      courtLayout: { swapped: true, orientation: { main: "vertical", side: "vertical" } },
      computeBackend: "cloud",
      audio: { volume: 1, muted: false },
      showBallOverlay: true,
      showAcceptPreview: false,
      collapsedCalibrateSections: ["anchors", "ball-tracking"],
    });
  });

  it.each([undefined, "gpu", "constructor", true])(
    "runs Player Tracking locally for Compute Backend %j",
    async (computeBackend) => {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ version: 1, computeBackend }));
      const { useSettings } = await import("./settings");

      expect(renderHook(useSettings).result.current.computeBackend).toBe("local");
    },
  );

  it("opens all Calibrate sections when the stored preference is not an array", async () => {
    localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({ version: 1, collapsedCalibrateSections: "anchors" }),
    );
    const { useSettings } = await import("./settings");
    expect(renderHook(useSettings).result.current.collapsedCalibrateSections).toEqual([]);
  });

  it("restores collapsed sections after reloading the browser settings", async () => {
    const { toggleCalibrateSection } = await import("./settings");
    toggleCalibrateSection("main-calibrations");
    toggleCalibrateSection("ball-tracking");
    toggleCalibrateSection("main-calibrations");

    vi.resetModules();
    const { useSettings } = await import("./settings");
    expect(renderHook(useSettings).result.current.collapsedCalibrateSections).toEqual([
      "ball-tracking",
    ]);
  });

  it("saves the Compute Backend and ignores unknown values", async () => {
    const { useSettings, setComputeBackend } = await import("./settings");
    const { result } = renderHook(useSettings);

    act(() => setComputeBackend("cloud"));
    expect(result.current.computeBackend).toBe("cloud");
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}").computeBackend).toBe("cloud");
    act(() => setComputeBackend("gpu"));
    expect(result.current.computeBackend).toBe("cloud");
  });

  it.each([undefined, "sepia", "constructor", 3])("uses Dark for theme %j", async (theme) => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ version: 1, theme }));
    const { useSettings } = await import("./settings");

    expect(renderHook(useSettings).result.current.theme).toBe("dark");
  });

  it("loads only supported palette and override values", async () => {
    localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({
        version: 1,
        palette: "constructor",
        colourOverrides: { "team-a": "#C0FFEE", "team-b": "red", accent: "#123", warn: "#123456" },
      }),
    );
    const { useSettings } = await import("./settings");

    const settings = renderHook(useSettings).result.current;
    expect(settings.palette).toBe("default");
    expect(settings.colourOverrides).toEqual({ "team-a": "#c0ffee" });
  });

  it.each([90, 100, 110, 125, 150] as const)("keeps valid uiScale %s", async (uiScale) => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ version: 1, uiScale }));
    const { useSettings } = await import("./settings");

    expect(renderHook(useSettings).result.current.uiScale).toBe(uiScale);
  });

  it.each([undefined, null, "125", 0, 80, 120, 200, Number.NaN, true])(
    "defaults to 100 for invalid uiScale %j",
    async (uiScale) => {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ version: 1, uiScale }));
      const { useSettings } = await import("./settings");

      expect(renderHook(useSettings).result.current.uiScale).toBe(100);
    },
  );

  it("saves valid uiScale values and ignores invalid ones", async () => {
    const { setUiScale, useSettings } = await import("./settings");

    const { result } = renderHook(useSettings);
    act(() => setUiScale(125));
    expect(result.current.uiScale).toBe(125);
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}").uiScale).toBe(125);

    const saved = localStorage.getItem(SETTINGS_KEY);
    act(() => setUiScale(125));
    act(() => setUiScale(130));
    act(() => setUiScale(Number.NaN));
    expect(result.current.uiScale).toBe(125);
    expect(localStorage.getItem(SETTINGS_KEY)).toBe(saved);
  });

  it("parses and clamps audio settings and defaults invalid fields", async () => {
    localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({ version: 1, audio: { volume: 1.5, muted: true } }),
    );
    const { useSettings } = await import("./settings");
    expect(renderHook(useSettings).result.current.audio).toEqual({ volume: 1, muted: true });

    vi.resetModules();
    localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({ version: 1, audio: { volume: -0.25, muted: "yes" } }),
    );
    const clamped = await import("./settings");
    expect(renderHook(clamped.useSettings).result.current.audio).toEqual({
      volume: 0,
      muted: false,
    });

    vi.resetModules();
    localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({ version: 1, audio: { volume: "loud", muted: null } }),
    );
    const defaulted = await import("./settings");
    expect(renderHook(defaulted.useSettings).result.current.audio).toEqual({
      volume: 1,
      muted: false,
    });
  });

  it("updates, clamps, persists, and syncs audio settings", async () => {
    const { setMuted, setVolume, toggleMuted, useSettings } = await import("./settings");
    const { result } = renderHook(useSettings);

    act(() => setVolume(0.4));
    expect(result.current.audio).toEqual({ volume: 0.4, muted: false });
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}").audio).toEqual({
      volume: 0.4,
      muted: false,
    });

    const saved = localStorage.getItem(SETTINGS_KEY);
    act(() => setVolume(Number.NaN));
    act(() => setVolume(Number.POSITIVE_INFINITY));
    expect(result.current.audio).toEqual({ volume: 0.4, muted: false });
    expect(localStorage.getItem(SETTINGS_KEY)).toBe(saved);

    act(() => setMuted(true));
    expect(result.current.audio).toEqual({ volume: 0.4, muted: true });

    // Setting volume to 0 while muted stays muted.
    act(() => setVolume(0));
    expect(result.current.audio).toEqual({ volume: 0, muted: true });

    // Raising volume above 0 unmutes.
    act(() => setVolume(0.6));
    expect(result.current.audio).toEqual({ volume: 0.6, muted: false });

    // Toggling mute from unmuted with non-zero volume mutes and unmutes preserving volume.
    act(() => toggleMuted());
    expect(result.current.audio).toEqual({ volume: 0.6, muted: true });
    act(() => toggleMuted());
    expect(result.current.audio).toEqual({ volume: 0.6, muted: false });

    // Clamping to [0, 1].
    act(() => setVolume(2));
    expect(result.current.audio.volume).toBe(1);
    act(() => setVolume(-1));
    expect(result.current.audio.volume).toBe(0);

    // Toggling mute while volume === 0 unmutes and restores volume to 1.
    act(() => toggleMuted());
    expect(result.current.audio).toEqual({ volume: 1, muted: false });

    // Cross-tab sync updates audio.
    const incoming = JSON.stringify({
      ...result.current,
      audio: { volume: 0.25, muted: true },
    });
    act(() => {
      localStorage.setItem(SETTINGS_KEY, incoming);
      signalStorageChange(SETTINGS_KEY, incoming);
    });
    expect(result.current.audio).toEqual({ volume: 0.25, muted: true });
  });

  it("parses and persists showAcceptPreview, off unless stored as true", async () => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ version: 1, showAcceptPreview: true }));
    const initial = await import("./settings");
    expect(renderHook(initial.useSettings).result.current.showAcceptPreview).toBe(true);

    vi.resetModules();
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ version: 1, showAcceptPreview: "true" }));
    const { setShowAcceptPreview, useSettings } = await import("./settings");
    const { result } = renderHook(useSettings);
    expect(result.current.showAcceptPreview).toBe(false);

    act(() => setShowAcceptPreview(true));
    expect(result.current.showAcceptPreview).toBe(true);
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}").showAcceptPreview).toBe(true);
  });

  it("parses, toggles, persists, and syncs showBallOverlay", async () => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ version: 1, showBallOverlay: false }));
    const initial = await import("./settings");
    expect(renderHook(initial.useSettings).result.current.showBallOverlay).toBe(false);

    for (const invalid of [undefined, null, "false", 0, 1]) {
      vi.resetModules();
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ version: 1, showBallOverlay: invalid }));
      const mod = await import("./settings");
      expect(renderHook(mod.useSettings).result.current.showBallOverlay).toBe(true);
    }

    vi.resetModules();
    localStorage.clear();
    const { setShowBallOverlay, toggleBallOverlay, useSettings } = await import("./settings");
    const { result } = renderHook(useSettings);
    expect(result.current.showBallOverlay).toBe(true);

    act(() => toggleBallOverlay());
    expect(result.current.showBallOverlay).toBe(false);
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}").showBallOverlay).toBe(false);

    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    const before = result.current;
    act(() => setShowBallOverlay(false));
    expect(setItemSpy).not.toHaveBeenCalled();
    expect(result.current).toBe(before);
    setItemSpy.mockRestore();

    // Persists across reload.
    vi.resetModules();
    const reloaded = await import("./settings");
    const { result: reloadedResult } = renderHook(reloaded.useSettings);
    expect(reloadedResult.current.showBallOverlay).toBe(false);

    act(() => reloaded.setShowBallOverlay(true));
    expect(reloadedResult.current.showBallOverlay).toBe(true);
    act(() => reloaded.toggleBallOverlay());
    expect(reloadedResult.current.showBallOverlay).toBe(false);

    // Cross-tab storage event updates showBallOverlay.
    const incoming = JSON.stringify({ ...reloadedResult.current, showBallOverlay: true });
    act(() => {
      localStorage.setItem(SETTINGS_KEY, incoming);
      signalStorageChange(SETTINGS_KEY, incoming);
    });
    expect(reloadedResult.current.showBallOverlay).toBe(true);
  });
});

describe("Layout migration", () => {
  it("migrates both legacy keys and uses the versioned settings on reload", async () => {
    localStorage.setItem(LEGACY_SIZES_KEY, '{"side":430,"rallies":275}');
    localStorage.setItem(
      LEGACY_COURT_KEY,
      '{"swapped":true,"orientation":{"main":"vertical","side":"horizontal"}}',
    );
    const { useSettings } = await import("./settings");
    const { result, unmount } = renderHook(useSettings);
    const migrated = {
      version: 1,
      collapsedCalibrateSections: [],
      theme: "dark",
      palette: "default",
      colourOverrides: {},
      uiScale: 100,
      panelSizes: { side: 430, bottom: 250, rallies: 275 },
      courtLayout: { swapped: true, orientation: { main: "vertical", side: "horizontal" } },
      computeBackend: "local",
      audio: { volume: 1, muted: false },
      showBallOverlay: true,
      showAcceptPreview: false,
    };

    expect(result.current).toEqual(migrated);
    expect(localStorage.getItem(SETTINGS_KEY)).toBe(JSON.stringify(migrated));
    expect(localStorage.getItem(LEGACY_SIZES_KEY)).toBeNull();
    expect(localStorage.getItem(LEGACY_COURT_KEY)).toBeNull();

    unmount();
    localStorage.setItem(LEGACY_SIZES_KEY, '{"side":480}');
    vi.resetModules();
    const reloaded = await import("./settings");
    expect(renderHook(reloaded.useSettings).result.current).toEqual(migrated);
  });

  it("uses defaults when the versioned settings are corrupt even if a legacy key exists", async () => {
    localStorage.setItem(SETTINGS_KEY, "not JSON");
    localStorage.setItem(LEGACY_SIZES_KEY, '{"side":480}');
    const { useSettings, DEFAULT_SETTINGS } = await import("./settings");

    expect(renderHook(useSettings).result.current).toEqual(DEFAULT_SETTINGS);
  });

  it("keeps the legacy keys if migration cannot save them", async () => {
    localStorage.setItem(LEGACY_SIZES_KEY, '{"side":450}');
    localStorage.setItem(LEGACY_COURT_KEY, '{"swapped":true}');
    vi.spyOn(window, "localStorage", "get").mockReturnValue(
      new Proxy(localStorage, {
        get(storage, property) {
          if (property === "setItem") {
            return () => {
              throw new DOMException("Storage full", "QuotaExceededError");
            };
          }
          return Reflect.get(storage, property);
        },
      }),
    );
    const { useSettings } = await import("./settings");

    const { result } = renderHook(useSettings);
    expect(result.current.panelSizes.side).toBe(450);
    expect(result.current.courtLayout.swapped).toBe(true);
    expect(localStorage.getItem(SETTINGS_KEY)).toBeNull();
    expect(localStorage.getItem(LEGACY_SIZES_KEY)).toBe('{"side":450}');
    expect(localStorage.getItem(LEGACY_COURT_KEY)).toBe('{"swapped":true}');
  });
});

describe("useSettings", () => {
  it("updates all subscribers, persists changes, and resets both layout preferences", async () => {
    const { useSettings, updateSettings, resetLayout, DEFAULT_SETTINGS } =
      await import("./settings");
    const first = renderHook(useSettings);
    const second = renderHook(useSettings);
    const modified = {
      ...DEFAULT_SETTINGS,
      theme: "light",
      uiScale: 125,
      panelSizes: { ...DEFAULT_SETTINGS.panelSizes, side: 450 },
      courtLayout: { swapped: true, orientation: { main: "vertical", side: "horizontal" } },
    } as const;

    act(() => updateSettings(() => modified));
    expect(first.result.current).toEqual(modified);
    expect(second.result.current).toBe(first.result.current);
    expect(localStorage.getItem(SETTINGS_KEY)).toBe(JSON.stringify(modified));

    act(resetLayout);
    const restored = { ...DEFAULT_SETTINGS, theme: "light", uiScale: 125 };
    expect(first.result.current).toEqual(restored);
    expect(second.result.current).toBe(first.result.current);
    expect(localStorage.getItem(SETTINGS_KEY)).toBe(JSON.stringify(restored));
  });

  it("reads the latest value across tabs and handles removal and clearing", async () => {
    const { useSettings, DEFAULT_SETTINGS } = await import("./settings");
    const { result } = renderHook(useSettings);
    const incoming = JSON.stringify({
      ...DEFAULT_SETTINGS,
      panelSizes: { ...DEFAULT_SETTINGS.panelSizes, side: 450 },
    });

    act(() => {
      localStorage.setItem(SETTINGS_KEY, incoming);
      signalStorageChange(SETTINGS_KEY, "outdated value");
    });
    expect(result.current.panelSizes.side).toBe(450);

    act(() => {
      localStorage.removeItem(SETTINGS_KEY);
      signalStorageChange(SETTINGS_KEY, null);
    });
    expect(result.current).toEqual(DEFAULT_SETTINGS);

    act(() => {
      localStorage.setItem(SETTINGS_KEY, incoming);
      signalStorageChange(SETTINGS_KEY, incoming);
    });
    expect(result.current.panelSizes.side).toBe(450);
    act(() => {
      localStorage.clear();
      signalStorageChange(null, null);
    });
    expect(result.current).toEqual(DEFAULT_SETTINGS);
  });

  it("preserves another tab's edit even before its storage event arrives", async () => {
    const { useSettings, updateSettings, DEFAULT_SETTINGS } = await import("./settings");
    const { result } = renderHook(useSettings);
    const incoming = JSON.stringify({
      ...DEFAULT_SETTINGS,
      panelSizes: { ...DEFAULT_SETTINGS.panelSizes, side: 450 },
    });
    localStorage.setItem(SETTINGS_KEY, incoming);

    act(() => {
      updateSettings((settings) => ({
        ...settings,
        courtLayout: { ...settings.courtLayout, swapped: true },
      }));
      signalStorageChange(SETTINGS_KEY, incoming);
    });
    expect(result.current.panelSizes.side).toBe(450);
    expect(result.current.courtLayout.swapped).toBe(true);
  });

  it("starts from defaults and keeps changes in memory when storage access is denied", async () => {
    vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new DOMException("Storage blocked", "SecurityError");
    });
    const { useSettings, updateSettings, DEFAULT_SETTINGS } = await import("./settings");
    const { result } = renderHook(useSettings);
    expect(result.current).toEqual(DEFAULT_SETTINGS);

    act(() => {
      updateSettings((settings) => ({
        ...settings,
        panelSizes: { ...settings.panelSizes, side: 450 },
      }));
      updateSettings((settings) => ({
        ...settings,
        courtLayout: { ...settings.courtLayout, swapped: true },
      }));
    });
    expect(result.current.panelSizes.side).toBe(450);
    expect(result.current.courtLayout.swapped).toBe(true);
  });
});

describe("Appearance", () => {
  it("applies stored and cross-tab preferences and follows the system only when selected", async () => {
    localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({
        version: 1,
        theme: "light",
        palette: "high-contrast",
        colourOverrides: { "team-a": "#ffffff" },
        uiScale: 125,
      }),
    );
    const { setColourOverride, setPalette, setTheme, setUiScale, syncAppearance } =
      await import("./settings");
    const media = window.matchMedia("(prefers-color-scheme: light)");
    const matches = vi.spyOn(media, "matches", "get").mockReturnValue(false);
    vi.spyOn(window, "matchMedia").mockReturnValue(media);
    const root = document.documentElement;
    const stop = syncAppearance();

    try {
      expect(root.dataset.theme).toBe("light");
      expect(root.dataset.palette).toBe("high-contrast");
      expect(root.style.fontSize).toBe("125%");
      expect(root.style.getPropertyValue("--team-a-override")).toBe("#ffffff");
      expect(root.style.getPropertyValue("--team-a-override-ink")).toBe("#000000");
      const incoming = JSON.stringify({
        version: 1,
        theme: "system",
        palette: "colour-blind-safe",
        colourOverrides: { "team-b": "#121212" },
        uiScale: 150,
      });
      localStorage.setItem(SETTINGS_KEY, incoming);
      signalStorageChange(SETTINGS_KEY, incoming);
      expect(root.dataset.theme).toBe("dark");
      expect(root.dataset.palette).toBe("colour-blind-safe");
      expect(root.style.fontSize).toBe("150%");
      expect(root.style.getPropertyValue("--team-a-override")).toBe("");
      expect(root.style.getPropertyValue("--team-a-override-ink")).toBe("");
      expect(root.style.getPropertyValue("--team-b-override")).toBe("#121212");
      expect(root.style.getPropertyValue("--team-b-override-ink")).toBe("#ffffff");

      matches.mockReturnValue(true);
      media.dispatchEvent(new Event("change"));
      expect(root.dataset.theme).toBe("light");
      expect(root.dataset.palette).toBe("colour-blind-safe");
      expect(root.style.fontSize).toBe("150%");
      expect(root.style.getPropertyValue("--team-b-override")).toBe("#121212");
      expect(localStorage.getItem(SETTINGS_KEY)).toBe(incoming);

      setColourOverride("team-b", "#ffff00");
      expect(root.style.getPropertyValue("--team-b-override")).toBe("#ffff00");
      expect(root.style.getPropertyValue("--team-b-override-ink")).toBe("#000000");
      const savedOverride = localStorage.getItem(SETTINGS_KEY);
      setColourOverride("team-b", "#fff");
      setPalette("sepia");
      setUiScale(130);
      expect(root.dataset.palette).toBe("colour-blind-safe");
      expect(root.style.fontSize).toBe("150%");
      expect(root.style.getPropertyValue("--team-b-override")).toBe("#ffff00");
      expect(localStorage.getItem(SETTINGS_KEY)).toBe(savedOverride);

      setUiScale(100);
      expect(root.style.fontSize).toBe("");
      setUiScale(90);
      expect(root.style.fontSize).toBe("90%");

      setTheme("dark");
      expect(root.dataset.theme).toBe("dark");
      media.dispatchEvent(new Event("change"));
      expect(root.dataset.theme).toBe("dark");
    } finally {
      stop();
      delete root.dataset.theme;
      delete root.dataset.palette;
      root.style.removeProperty("font-size");
      root.style.removeProperty("--team-b-override");
      root.style.removeProperty("--team-b-override-ink");
    }
  });
});
