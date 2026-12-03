import { useSyncExternalStore } from "react";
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

export interface Settings {
  readonly version: typeof VERSION;
  readonly theme: Theme;
  readonly panelSizes: PanelSizes;
  readonly courtLayout: CourtLayout;
}

export const DEFAULT_SETTINGS: Settings = {
  version: VERSION,
  theme: "dark",
  panelSizes: DEFAULT_SIZES,
  courtLayout: DEFAULT_COURT_LAYOUT,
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

function parseSettings(stored: string | null): Settings {
  const record = asRecord(parseJson(stored));
  if (record?.version !== VERSION) return DEFAULT_SETTINGS;
  return {
    version: VERSION,
    theme: isTheme(record.theme) ? record.theme : DEFAULT_SETTINGS.theme,
    panelSizes: readPanelSizes(record.panelSizes),
    courtLayout: readCourtLayout(record.courtLayout),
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

export function setTheme(theme: string): void {
  if (isTheme(theme)) {
    updateSettings((settings) => (settings.theme === theme ? settings : { ...settings, theme }));
  }
}

export function syncTheme(): () => void {
  const systemLight = window.matchMedia("(prefers-color-scheme: light)");
  const root = document.documentElement;
  const apply = () => {
    const { theme } = getSnapshot();
    const resolved = theme === "system" ? (systemLight.matches ? "light" : "dark") : theme;
    if (root.dataset.theme !== resolved) root.dataset.theme = resolved;
  };
  const unsubscribe = subscribe(apply);
  systemLight.addEventListener("change", apply);
  apply();
  return () => {
    systemLight.removeEventListener("change", apply);
    unsubscribe();
  };
}

export function resetLayout(): void {
  updateSettings((settings) => ({
    ...settings,
    panelSizes: DEFAULT_SIZES,
    courtLayout: DEFAULT_COURT_LAYOUT,
  }));
}
