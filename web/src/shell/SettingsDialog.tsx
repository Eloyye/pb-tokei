import {
  type ComponentType,
  type KeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useState,
} from "react";
import { resetLayout } from "../lib/settings";
import { AccessibilitySettings } from "./AccessibilitySettings";
import { AppearanceSettings } from "./AppearanceSettings";
import { useBackdropClick } from "./backdropClick";
import { BallModelSettings } from "./BallModelSettings";
import { CloudGpuSettings } from "./CloudGpuSettings";
import { CloudStorageSettings } from "./CloudStorageSettings";
import {
  SETTINGS_SECTIONS,
  SettingsPaneContext,
  type SettingsSectionId,
  type UnsavedForm,
} from "./settings";

function DataSettings() {
  return (
    <section>
      <h3>Data</h3>
      <div className="settings-row">
        <span>Restore the default panel sizes and Court layout.</span>
        <button type="button" className="button" onClick={resetLayout}>
          Reset layout
        </button>
      </div>
    </section>
  );
}

const SECTION_CONTENT: Record<SettingsSectionId, ComponentType> = {
  appearance: AppearanceSettings,
  accessibility: AccessibilitySettings,
  "cloud-storage": CloudStorageSettings,
  "cloud-gpu": CloudGpuSettings,
  "ball-model": BallModelSettings,
  data: DataSettings,
};

const LAST = SETTINGS_SECTIONS.length - 1;

/** Where each menu key moves the selection, from the selected index. */
const MENU_KEYS: Partial<Record<string, (index: number) => number>> = {
  ArrowDown: (index) => (index === LAST ? 0 : index + 1),
  ArrowUp: (index) => (index === 0 ? LAST : index - 1),
  Home: () => 0,
  End: () => LAST,
};

const inDocumentOrder = (a: UnsavedForm, b: UnsavedForm) =>
  a.form.compareDocumentPosition(b.form) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;

const FLASH_MS = 1000;

const tabId = (section: SettingsSectionId) => `settings-tab-${section}`;
const paneId = (section: SettingsSectionId) => `settings-pane-${section}`;

export function SettingsDialog({
  dialogRef,
  section,
  onSectionChange,
  onClose,
}: {
  dialogRef: RefObject<HTMLDialogElement | null>;
  section: SettingsSectionId;
  onSectionChange: (section: SettingsSectionId) => void;
  onClose: () => void;
}) {
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, [dialogRef]);

  const [unsavedForms, setUnsavedForms] = useState<ReadonlyMap<string, UnsavedForm>>(
    () => new Map(),
  );
  const reportUnsaved = useCallback((key: string, unsaved: UnsavedForm | null) => {
    setUnsavedForms((forms) => {
      const next = new Map(forms);
      if (unsaved) next.set(key, unsaved);
      else next.delete(key);
      return next;
    });
  }, []);
  const unsavedSections = new Set(Array.from(unsavedForms.values(), (form) => form.section));

  const [flashing, setFlashing] = useState<HTMLFormElement | null>(null);
  useEffect(() => {
    if (!flashing) return;
    flashing.setAttribute("data-unsaved-flash", "");
    flashing.scrollIntoView({ block: "nearest" });
    const timer = setTimeout(() => setFlashing(null), FLASH_MS);
    return () => {
      clearTimeout(timer);
      flashing.removeAttribute("data-unsaved-flash");
    };
  }, [flashing]);

  const close = () => {
    dialogRef.current?.close();
    onClose();
  };
  // Panes render in menu order, so the first unsaved form in the page is in the first section.
  const backdrop = useBackdropClick(() => {
    const [first] = Array.from(unsavedForms.values()).toSorted(inDocumentOrder);
    if (!first) return close();
    onSectionChange(first.section);
    setFlashing(first.form);
  });

  const onMenuKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const move = MENU_KEYS[event.key];
    if (!move) return;
    event.preventDefault();
    const index = SETTINGS_SECTIONS.findIndex(({ id }) => id === section);
    const next = SETTINGS_SECTIONS[move(index)];
    if (!next) return;
    onSectionChange(next.id);
    document.getElementById(tabId(next.id))?.focus();
  };

  return (
    <dialog
      ref={dialogRef}
      className="sheet-card settings-card"
      aria-labelledby="settings-title"
      onClose={onClose}
      {...backdrop}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.defaultPrevented) {
          event.preventDefault();
          close();
        }
      }}
      onKeyUp={(event) => event.stopPropagation()}
    >
      <header>
        <h2 id="settings-title">Settings</h2>
        <button type="button" className="button" onClick={close}>
          Close <kbd>Esc</kbd>
        </button>
      </header>
      <div className="settings-body">
        <div
          role="tablist"
          aria-label="Settings sections"
          aria-orientation="vertical"
          className="settings-menu"
        >
          {SETTINGS_SECTIONS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              role="tab"
              id={tabId(id)}
              aria-selected={id === section}
              aria-controls={paneId(id)}
              tabIndex={id === section ? 0 : -1}
              onClick={() => onSectionChange(id)}
              onKeyDown={onMenuKeyDown}
            >
              {label}
              {unsavedSections.has(id) && (
                <span className="settings-unsaved-dot">
                  <span className="visually-hidden"> (unsaved changes)</span>
                </span>
              )}
            </button>
          ))}
        </div>
        {SETTINGS_SECTIONS.map(({ id }) => {
          const Content = SECTION_CONTENT[id];
          return (
            <div
              key={id}
              role="tabpanel"
              id={paneId(id)}
              aria-labelledby={tabId(id)}
              className="settings-pane"
              hidden={id !== section}
            >
              <SettingsPaneContext.Provider value={{ section: id, report: reportUnsaved }}>
                <Content />
              </SettingsPaneContext.Provider>
            </div>
          );
        })}
      </div>
    </dialog>
  );
}
