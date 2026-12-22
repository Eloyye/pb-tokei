import { useSyncExternalStore } from "react";
import { isHexColour, readableInk } from "./colours";
import type { ComputeBackend } from "../api/client";
import {
  clampSize,
  type CourtLayout,
  type CourtSlot,
  DEFAULT_COURT_LAYOUT,
  DEFAULT_SIZES,
  type PanelSizes,
} from "./layout";

const VERSION = 1;
export const SETTINGS_KEY = "pb-tokei:settings";
const LEGACY_SIZES_KEY = "pb-tokei:panel-sizes";
const LEGACY_COURT_KEY = "pb-tokei:court-layout";

export const THEME_OPTIONS = { dark: "Dark", light: "Light", system: "Follow system" } as const;
type Theme = keyof typeof THEME_OPTIONS;
export const PALETTE_OPTIONS = {
  default: "Default",
  "high-contrast": "High contrast",
  "colour-blind-safe": "Colour-blind safe",
} as const;
type Palette = keyof typeof PALETTE_OPTIONS;

export const COLOUR_TARGETS = ["team-a", "team-b", "accent"] as const;
type ColourTarget = (typeof COLOUR_TARGETS)[number];
type ColourOverrides = Readonly<Partial<Record<ColourTarget, string>>>;

export const UI_SCALE_OPTIONS = [90, 100, 110, 125, 150] as const;
export type UiScale = (typeof UI_SCALE_OPTIONS)[number];

export const COMPUTE_BACKEND_OPTIONS = {
  local: "Local",
  cloud: "Cloud",
} as const satisfies Record<ComputeBackend, string>;

export const ON_BACKEND = {
  local: "",
  cloud: " on cloud",
} as const satisfies Record<ComputeBackend, string>;

export interface AudioSettings {
  readonly volume: number;
  readonly muted: boolean;
}

export const DEFAULT_AUDIO: AudioSettings = { volume: 1, muted: false };

const CALIBRATE_SECTIONS = [
  "main-calibrations",
  "sideline-calibrations",
  "camera-motion",
  "player-tracking",
  "players-on-frame",
  "court-preview",
  "anchors",
  "end-changes",
  "ball-tracking",
] as const;
export type CalibrateSectionId = (typeof CALIBRATE_SECTIONS)[number];

export interface Settings {
  readonly collapsedCalibrateSections: readonly CalibrateSectionId[];
  readonly version: typeof VERSION;
  readonly theme: Theme;
  readonly palette: Palette;
  readonly colourOverrides: ColourOverrides;
  readonly uiScale: UiScale;
  readonly panelSizes: PanelSizes;
  readonly courtLayout: CourtLayout;
  /** Where the Players tab's queue actions run Player Tracking. Cloud is never the default. */
  readonly computeBackend: ComputeBackend;
  readonly audio: AudioSettings;
  readonly showBallOverlay: boolean;
  /** Label ball draws the labels bulk accept would write in place of the model's proposals. */
  readonly showAcceptPreview: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  version: VERSION,
  collapsedCalibrateSections: [],
  theme: "dark",
  palette: "default",
  colourOverrides: {},
  uiScale: 100,
  panelSizes: DEFAULT_SIZES,
  courtLayout: DEFAULT_COURT_LAYOUT,
  computeBackend: "local",
  audio: DEFAULT_AUDIO,
  showBallOverlay: true,
  showAcceptPreview: false,
};

function parseJson(stored: string | null): unknown {
  try {
    return stored === null ? null : JSON.parse(stored);
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

function isTheme(value: unknown): value is Theme {
  return typeof value === "string" && Object.hasOwn(THEME_OPTIONS, value);
}

function isPalette(value: unknown): value is Palette {
  return typeof value === "string" && Object.hasOwn(PALETTE_OPTIONS, value);
}

function readColourOverrides(value: unknown): ColourOverrides {
  const record = asRecord(value);
  const overrides: Partial<Record<ColourTarget, string>> = {};
  for (const target of COLOUR_TARGETS) {
    const colour = record?.[target];
    if (isHexColour(colour)) overrides[target] = colour.toLowerCase();
  }
  return overrides;
}

function isUiScale(value: unknown): value is UiScale {
  return typeof value === "number" && UI_SCALE_OPTIONS.some((scale) => scale === value);
}

function isComputeBackend(value: unknown): value is ComputeBackend {
  return typeof value === "string" && Object.hasOwn(COMPUTE_BACKEND_OPTIONS, value);
}

function readPanelSizes(value: unknown): PanelSizes {
  const record = asRecord(value);
  const pick = (key: keyof PanelSizes) => {
    const size = record?.[key];
    return typeof size === "number" && Number.isFinite(size)
      ? clampSize(key, size)
      : DEFAULT_SIZES[key];
  };
  return { side: pick("side"), bottom: pick("bottom"), rallies: pick("rallies") };
}

function readCourtLayout(value: unknown): CourtLayout {
  const record = asRecord(value);
  const orientation = asRecord(record?.orientation);
  const pick = (slot: CourtSlot) => {
    const direction = orientation?.[slot];
    return direction === "horizontal" || direction === "vertical"
      ? direction
      : DEFAULT_COURT_LAYOUT.orientation[slot];
  };
  return {
    swapped: typeof record?.swapped === "boolean" ? record.swapped : DEFAULT_COURT_LAYOUT.swapped,
    orientation: { main: pick("main"), side: pick("side") },
  };
}

function clampVolume(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function readAudio(value: unknown): AudioSettings {
  const record = asRecord(value);
  const volume = record?.volume;
  return {
    volume:
      typeof volume === "number" && Number.isFinite(volume)
        ? clampVolume(volume)
        : DEFAULT_AUDIO.volume,
    muted: typeof record?.muted === "boolean" ? record.muted : DEFAULT_AUDIO.muted,
  };
}

function parseSettings(stored: string | null): Settings {
  const record = asRecord(parseJson(stored));
  if (record?.version !== VERSION) return DEFAULT_SETTINGS;
  return {
    version: VERSION,
    collapsedCalibrateSections: CALIBRATE_SECTIONS.filter(
      (section) =>
        Array.isArray(record.collapsedCalibrateSections) &&
        record.collapsedCalibrateSections.includes(section),
    ),
    theme: isTheme(record.theme) ? record.theme : DEFAULT_SETTINGS.theme,
    palette: isPalette(record.palette) ? record.palette : DEFAULT_SETTINGS.palette,
    colourOverrides: readColourOverrides(record.colourOverrides),
    uiScale: isUiScale(record.uiScale) ? record.uiScale : DEFAULT_SETTINGS.uiScale,
    panelSizes: readPanelSizes(record.panelSizes),
    courtLayout: readCourtLayout(record.courtLayout),
    computeBackend: isComputeBackend(record.computeBackend)
      ? record.computeBackend
      : DEFAULT_SETTINGS.computeBackend,
    audio: readAudio(record.audio),
    showBallOverlay:
      typeof record.showBallOverlay === "boolean"
        ? record.showBallOverlay
        : DEFAULT_SETTINGS.showBallOverlay,
    showAcceptPreview:
      typeof record.showAcceptPreview === "boolean"
        ? record.showAcceptPreview
        : DEFAULT_SETTINGS.showAcceptPreview,
  };
}

let persistedValue: string | null = null;
let snapshot = loadSettings();
const listeners = new Set<() => void>();

function persistSettings(storage: Storage, settings: Settings): void {
  const serialized = JSON.stringify(settings);
  storage.setItem(SETTINGS_KEY, serialized);
  persistedValue = serialized;
}

function loadSettings(): Settings {
  try {
    const storage = window.localStorage;
    persistedValue = storage.getItem(SETTINGS_KEY);
    return persistedValue === null ? migrateLayout(storage) : parseSettings(persistedValue);
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function migrateLayout(storage: Storage): Settings {
  const sizes = storage.getItem(LEGACY_SIZES_KEY);
  const court = storage.getItem(LEGACY_COURT_KEY);
  if (sizes === null && court === null) return DEFAULT_SETTINGS;

  const migrated = {
    ...DEFAULT_SETTINGS,
    panelSizes: readPanelSizes(parseJson(sizes)),
    courtLayout: readCourtLayout(parseJson(court)),
  };
  try {
    persistSettings(storage, migrated);
    storage.removeItem(LEGACY_SIZES_KEY);
    storage.removeItem(LEGACY_COURT_KEY);
  } catch {
    // If migration cannot be saved, leave the legacy keys available on reload.
  }
  return migrated;
}

function publish(settings: Settings): void {
  if (snapshot === settings) return;
  snapshot = settings;
  for (const listener of listeners) listener();
}

function refreshSettings(event?: StorageEvent): void {
  if (event && event.key !== null && event.key !== SETTINGS_KEY) return;
  let stored: string | null;
  try {
    const storage = window.localStorage;
    if (event && event.storageArea !== storage) return;
    stored = storage.getItem(SETTINGS_KEY);
  } catch {
    return;
  }
  if (stored === persistedValue) return;
  persistedValue = stored;
  publish(parseSettings(stored));
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    window.addEventListener("storage", refreshSettings);
    refreshSettings();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener("storage", refreshSettings);
  };
}

function getSnapshot(): Settings {
  return snapshot;
}

export function useSettings(): Settings {
  return useSyncExternalStore(subscribe, getSnapshot, () => DEFAULT_SETTINGS);
}

export function updateSettings(update: (current: Settings) => Settings): void {
  // A tab can save before this one receives its storage event.
  refreshSettings();
  const settings = update(snapshot);
  if (settings === snapshot) return;
  try {
    persistSettings(window.localStorage, settings);
  } catch {
    // Changes still apply within this tab when storage is unavailable.
  }
  publish(settings);
}

export function toggleCalibrateSection(section: CalibrateSectionId): void {
  updateSettings((settings) => {
    const collapsed = settings.collapsedCalibrateSections;
    return {
      ...settings,
      collapsedCalibrateSections: collapsed.includes(section)
        ? collapsed.filter((id) => id !== section)
        : [...collapsed, section],
    };
  });
}

export function setTheme(theme: string): void {
  if (isTheme(theme)) {
    updateSettings((settings) => (settings.theme === theme ? settings : { ...settings, theme }));
  }
}

export function setPalette(palette: string): void {
  if (isPalette(palette)) {
    updateSettings((settings) =>
      settings.palette === palette ? settings : { ...settings, palette },
    );
  }
}

export function setUiScale(uiScale: number): void {
  if (isUiScale(uiScale)) {
    updateSettings((settings) =>
      settings.uiScale === uiScale ? settings : { ...settings, uiScale },
    );
  }
}

export function setComputeBackend(computeBackend: string): void {
  if (isComputeBackend(computeBackend)) {
    updateSettings((settings) =>
      settings.computeBackend === computeBackend ? settings : { ...settings, computeBackend },
    );
  }
}

export function setColourOverride(target: ColourTarget, hex: string | null): void {
  if (hex !== null && !isHexColour(hex)) return;
  const colour = hex?.toLowerCase();
  updateSettings((settings) => {
    if (settings.colourOverrides[target] === colour) return settings;
    const colourOverrides = { ...settings.colourOverrides };
    if (colour === undefined) delete colourOverrides[target];
    else colourOverrides[target] = colour;
    return { ...settings, colourOverrides };
  });
}

export function syncAppearance(): () => void {
  const systemLight = window.matchMedia("(prefers-color-scheme: light)");
  const root = document.documentElement;
  const apply = () => {
    const { theme, palette, colourOverrides, uiScale } = getSnapshot();
    const resolved = theme === "system" ? (systemLight.matches ? "light" : "dark") : theme;
    if (root.dataset.theme !== resolved) root.dataset.theme = resolved;
    if (root.dataset.palette !== palette) root.dataset.palette = palette;
    if (uiScale === 100) {
      root.style.removeProperty("font-size");
    } else {
      const fontSize = `${uiScale}%`;
      if (root.style.fontSize !== fontSize) root.style.fontSize = fontSize;
    }
    for (const target of COLOUR_TARGETS) {
      const colour = colourOverrides[target];
      const property = `--${target}-override`;
      if (colour === undefined) {
        root.style.removeProperty(property);
        root.style.removeProperty(`${property}-ink`);
      } else if (root.style.getPropertyValue(property) !== colour) {
        root.style.setProperty(property, colour);
        root.style.setProperty(`${property}-ink`, readableInk(colour));
      }
    }
  };
  const unsubscribe = subscribe(apply);
  systemLight.addEventListener("change", apply);
  apply();
  return () => {
    systemLight.removeEventListener("change", apply);
    unsubscribe();
  };
}

export function isEffectivelyMuted(audio: AudioSettings): boolean {
  return audio.muted || audio.volume === 0;
}

export function setVolume(volume: number): void {
  if (!Number.isFinite(volume)) return;
  const clamped = clampVolume(volume);
  updateSettings((settings) => {
    const muted = settings.audio.muted && clamped === 0;
    if (settings.audio.volume === clamped && settings.audio.muted === muted) return settings;
    return { ...settings, audio: { volume: clamped, muted } };
  });
}

export function setMuted(muted: boolean): void {
  updateSettings((settings) =>
    settings.audio.muted === muted
      ? settings
      : { ...settings, audio: { ...settings.audio, muted } },
  );
}

export function toggleMuted(): void {
  updateSettings((settings) => {
    if (isEffectivelyMuted(settings.audio)) {
      return {
        ...settings,
        audio: {
          volume: settings.audio.volume === 0 ? DEFAULT_AUDIO.volume : settings.audio.volume,
          muted: false,
        },
      };
    }
    return { ...settings, audio: { ...settings.audio, muted: true } };
  });
}

export function setShowBallOverlay(showBallOverlay: boolean): void {
  updateSettings((settings) =>
    settings.showBallOverlay === showBallOverlay ? settings : { ...settings, showBallOverlay },
  );
}

export function toggleBallOverlay(): void {
  updateSettings((settings) => ({
    ...settings,
    showBallOverlay: !settings.showBallOverlay,
  }));
}

export function setShowAcceptPreview(showAcceptPreview: boolean): void {
  updateSettings((settings) =>
    settings.showAcceptPreview === showAcceptPreview
      ? settings
      : { ...settings, showAcceptPreview },
  );
}

export function resetLayout(): void {
  updateSettings((settings) => ({
    ...settings,
    panelSizes: DEFAULT_SIZES,
    courtLayout: DEFAULT_COURT_LAYOUT,
  }));
}
