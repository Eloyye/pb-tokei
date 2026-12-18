import { createContext, useContext, useEffect, useId, useState } from "react";

/** The Settings sections, in menu order. */
export const SETTINGS_SECTIONS = [
  { id: "appearance", label: "Appearance" },
  { id: "accessibility", label: "Accessibility" },
  { id: "cloud-storage", label: "Cloud storage" },
  { id: "cloud-gpu", label: "Cloud GPU" },
  { id: "ball-model", label: "Ball model" },
  { id: "data", label: "Data" },
] as const;

export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]["id"];

/** Opens Settings on `section`, or on the section last viewed. */
export type OpenSettings = (section?: SettingsSectionId) => void;

export const OpenSettingsContext = createContext<OpenSettings>(() => {});

export function useOpenSettings(): OpenSettings {
  return useContext(OpenSettingsContext);
}

export interface UnsavedForm {
  section: SettingsSectionId;
  form: HTMLFormElement;
}

/** What Settings gives each section's pane: its id, and where its forms report unsaved values. */
export const SettingsPaneContext = createContext<{
  section: SettingsSectionId;
  report: (key: string, unsaved: UnsavedForm | null) => void;
} | null>(null);

function differsFromDefault(field: Element): boolean {
  if (field instanceof HTMLSelectElement) {
    return Array.from(field.options).some((option) => option.selected !== option.defaultSelected);
  }
  if (field instanceof HTMLInputElement && (field.type === "checkbox" || field.type === "radio")) {
    return field.checked !== field.defaultChecked;
  }
  return (
    (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) &&
    field.value !== field.defaultValue
  );
}

/**
 * Tells Settings while a form holds values that differ from where they started, so a backdrop
 * click does not discard them. A React-controlled form passes `controlledDirty`, since its
 * fields' defaults follow their values. Returns the ref for the <form>.
 */
export function useUnsavedForm(controlledDirty?: boolean) {
  const pane = useContext(SettingsPaneContext);
  const section = pane?.section;
  const report = pane?.report;
  const key = useId();
  const [form, setForm] = useState<HTMLFormElement | null>(null);
  const [fieldsDirty, setFieldsDirty] = useState(false);

  useEffect(() => {
    if (!form) return;
    const check = () => setFieldsDirty(Array.from(form.elements).some(differsFromDefault));
    // The reset event fires before the fields reset.
    const checkAfterReset = () => setTimeout(check);
    form.addEventListener("input", check);
    form.addEventListener("reset", checkAfterReset);
    return () => {
      form.removeEventListener("input", check);
      form.removeEventListener("reset", checkAfterReset);
    };
  }, [form]);

  const dirty = controlledDirty ?? fieldsDirty;
  useEffect(() => {
    if (!report || !section || !form || !dirty) return;
    report(key, { section, form });
    return () => report(key, null);
  }, [report, section, key, form, dirty]);

  return setForm;
}
