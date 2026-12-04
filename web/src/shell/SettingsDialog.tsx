import { type RefObject, useEffect } from "react";
import { resetLayout } from "../lib/settings";
import { AccessibilitySettings } from "./AccessibilitySettings";
import { AppearanceSettings } from "./AppearanceSettings";
import { CloudGpuSettings } from "./CloudGpuSettings";
import { CloudStorageSettings } from "./CloudStorageSettings";

const EMPTY_SECTIONS = ["Keyboard", "Playback & Timeline"];

export function SettingsDialog({
  dialogRef,
  onClose,
}: {
  dialogRef: RefObject<HTMLDialogElement | null>;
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
        <AppearanceSettings />
        <AccessibilitySettings />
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
