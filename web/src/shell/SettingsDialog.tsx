import { type ComponentType, type KeyboardEvent, type RefObject, useEffect } from "react";
import { resetLayout } from "../lib/settings";
import { AccessibilitySettings } from "./AccessibilitySettings";
import { AppearanceSettings } from "./AppearanceSettings";
import { useBackdropClick } from "./backdropClick";
import { CloudGpuSettings } from "./CloudGpuSettings";
import { CloudStorageSettings } from "./CloudStorageSettings";
import { SETTINGS_SECTIONS, type SettingsSectionId } from "./settings";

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

  const close = () => {
    dialogRef.current?.close();
    onClose();
  };
  const backdrop = useBackdropClick(close);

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
              <Content />
            </div>
          );
        })}
      </div>
    </dialog>
  );
}
