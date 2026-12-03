import { type RefObject, useEffect } from "react";
import { resetLayout, setTheme, THEME_OPTIONS, useSettings } from "../lib/settings";
import { CloudGpuSettings } from "./CloudGpuSettings";
import { CloudStorageSettings } from "./CloudStorageSettings";

const EMPTY_SECTIONS = ["Accessibility", "Keyboard", "Playback & Timeline"];

export function SettingsDialog({
  dialogRef,
  onClose,
}: {
  dialogRef: RefObject<HTMLDialogElement | null>;
  onClose: () => void;
}) {
  const { theme } = useSettings();
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, [dialogRef]);

  const close = () => {
    dialogRef.current?.close();
    onClose();
  };

  return (
    <dialog
      ref={dialogRef}
      className="sheet-card settings-card"
      aria-labelledby="settings-title"
      onClose={onClose}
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
      <div className="settings-sections">
        <section>
          <h3>Appearance</h3>
          <label className="settings-row">
            Theme
            <select
              className="settings-theme-select"
              value={theme}
              onChange={(event) => setTheme(event.currentTarget.value)}
            >
              {Object.entries(THEME_OPTIONS).map(([value, name]) => (
                <option key={value} value={value}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        </section>
        {EMPTY_SECTIONS.map((title) => (
          <section key={title}>
            <h3>{title}</h3>
          </section>
        ))}
        <CloudStorageSettings />
        <CloudGpuSettings />
        <section>
          <h3>Data</h3>
          <div className="settings-row">
            <span>Restore the default panel sizes and Court layout.</span>
            <button type="button" className="button" onClick={resetLayout}>
              Reset layout
            </button>
          </div>
        </section>
      </div>
    </dialog>
  );
}
