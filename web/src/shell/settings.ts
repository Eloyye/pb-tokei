import { createContext, useContext } from "react";

/** The Settings sections, in menu order. */
export const SETTINGS_SECTIONS = [
  { id: "appearance", label: "Appearance" },
  { id: "accessibility", label: "Accessibility" },
  { id: "cloud-storage", label: "Cloud storage" },
  { id: "cloud-gpu", label: "Cloud GPU" },
  { id: "data", label: "Data" },
] as const;

export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]["id"];

/** Opens Settings on `section`, or on the section last viewed. */
export type OpenSettings = (section?: SettingsSectionId) => void;

export const OpenSettingsContext = createContext<OpenSettings>(() => {});

export function useOpenSettings(): OpenSettings {
  return useContext(OpenSettingsContext);
}
