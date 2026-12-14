import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import {
  deleteRallyLog,
  forgetRecentRallyLog,
  openRallyLog,
  type RallyLogInfo,
} from "../api/client";
import { flushOperatorTimeBeforeSwitch, waitUntilSaved } from "../lib/unsavedChanges";
import { nativeRallyLogPicker } from "./desktopBridge";
import { announceRallyLogSwitch, rallyLogFileName, rallyLogFolder } from "./rallyLog";

type PickerPhase =
  | { kind: "idle" }
  | { kind: "confirm-delete"; path: string }
  | { kind: "busy"; message: string };

/**
 * Switches the app to another Rally Log, or a new one, without restarting the server. Queued
 * saves land first; then the app goes Home on the new Rally Log and other tabs are told. The
 * desktop app picks the file in a native dialog; a browser types its path.
 */
export function RallyLogPicker({
  rallyLog,
  onClose,
}: {
  rallyLog: RallyLogInfo | undefined;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const openPath = rallyLog?.path ?? null;
  const [field, setField] = useState(() => (openPath === null ? "" : rallyLogFolder(openPath)));
  const [phase, setPhase] = useState<PickerPhase>({ kind: "idle" });
  const [error, setError] = useState<string | null>(null);
  const [pickNative] = useState(nativeRallyLogPicker);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    // showModal focuses the first button; the path field is what the operator types into.
    const input = inputRef.current;
    if (input) {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
  }, []);

  const adoptRallyLog = async (info: RallyLogInfo) => {
    announceRallyLogSwitch();
    queryClient.setQueryData(["rally-log"], info);
    await navigate({ to: "/" });
    await queryClient.resetQueries({ predicate: (q) => q.queryKey[0] !== "rally-log" });
  };

  const choose = async (path: string, create: boolean) => {
    setError(null);
    try {
      setPhase({ kind: "busy", message: "Saving changes…" });
      await waitUntilSaved();
      setPhase({ kind: "busy", message: create ? "Creating…" : "Opening…" });
      await flushOperatorTimeBeforeSwitch();
      const info = await openRallyLog(path, create);
      await adoptRallyLog(info);
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setPhase({ kind: "idle" });
    }
  };

  const forget = async (path: string) => {
    setError(null);
    setPhase({ kind: "busy", message: "Removing…" });
    try {
      const info = await forgetRecentRallyLog(path);
      queryClient.setQueryData(["rally-log"], info);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setPhase({ kind: "idle" });
    }
  };

  const deleteFile = async (path: string) => {
    setError(null);
    setPhase({ kind: "busy", message: "Deleting…" });
    try {
      const info = await deleteRallyLog(path);
      if (info.path !== openPath) {
        await adoptRallyLog(info);
      } else {
        queryClient.setQueryData(["rally-log"], info);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setPhase({ kind: "idle" });
    }
  };

  // A cancelled dialog leaves the picker as it was, error included; `choose` clears it.
  const chooseNative = async (pick: NonNullable<typeof pickNative>, create: boolean) => {
    let picked: string | null;
    try {
      picked = await pick({ create, openPath: openPath ?? "" });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      return;
    }
    if (picked !== null) await choose(picked, create);
  };

  const busy = phase.kind === "busy" ? phase.message : null;
  const disabled = phase.kind === "busy";
  const confirmingOpen = phase.kind === "confirm-delete" && phase.path === openPath;
  const hasPath = field.trim() !== "";

  return (
    <dialog
      ref={dialogRef}
      className="sheet-card picker-card"
      aria-labelledby="picker-title"
      onClose={onClose}
      onCancel={(event) => {
        if (phase.kind === "busy") {
          event.preventDefault();
        } else if (phase.kind === "confirm-delete") {
          event.preventDefault();
          setPhase({ kind: "idle" });
        }
      }}
    >
      <header>
        <h2 id="picker-title">Rally Log</h2>
        <button type="button" className="button" onClick={onClose} disabled={disabled}>
          Close <kbd>Esc</kbd>
        </button>
      </header>
      <div className="picker-body">
        <p className="picker-open">
          {openPath === null ? (
            "No Rally Log is open. Open one, or make a new one."
          ) : (
            <>
              Open: <span className="mono">{openPath}</span>
            </>
          )}
        </p>

        {rallyLog && rallyLog.recent.length > 0 && (
          <section>
            <h3>Recent</h3>
            <ul className="picker-recent">
              {rallyLog.recent.map((recent) => {
                const isOpen = recent.path === openPath;
                const name = rallyLogFileName(recent.path);
                return (
                  <li key={recent.path} className="picker-recent-row">
                    <button
                      type="button"
                      className="picker-recent-open"
                      title={recent.path}
                      disabled={disabled || isOpen || !recent.exists}
                      onClick={() => void choose(recent.path, false)}
                    >
                      <span className="mono">{name}</span>
                      <span className="picker-folder">{rallyLogFolder(recent.path)}</span>
                      {isOpen ? (
                        <span className="pill pill-ready">open</span>
                      ) : !recent.exists ? (
                        <span className="pill pill-missing">missing</span>
                      ) : null}
                    </button>
                    <div className="picker-recent-actions">
                      {!isOpen && (
                        <button
                          type="button"
                          className="picker-row-action"
                          aria-label={`Remove ${name} from recent`}
                          title={
                            recent.exists ? "Remove from recent (keeps file)" : "Remove from recent"
                          }
                          disabled={disabled}
                          onClick={() => void forget(recent.path)}
                        >
                          <RemoveIcon />
                        </button>
                      )}
                      {recent.exists && (
                        <button
                          type="button"
                          className="picker-row-action picker-row-action-danger"
                          aria-label={`Delete ${name}`}
                          title="Delete Rally Log file"
                          disabled={disabled}
                          onClick={() => {
                            setError(null);
                            setPhase({ kind: "confirm-delete", path: recent.path });
                          }}
                        >
                          <TrashIcon />
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {phase.kind === "confirm-delete" && (
          <section className="edit-dialog-confirm picker-confirm" aria-label="Confirm deletion">
            <p>
              Delete <strong>{rallyLogFileName(phase.path)}</strong> from disk?
            </p>
            <p className="picker-confirm-path mono">{phase.path}</p>
            <p className="picker-confirm-detail">
              This permanently deletes the <code>.duckdb</code> file and can&apos;t be undone.
              {confirmingOpen ? " The open Rally Log will be closed." : ""}
            </p>
            <div className="edit-dialog-actions">
              <button type="button" className="button" onClick={() => setPhase({ kind: "idle" })}>
                Cancel
              </button>
              <button
                type="button"
                className="button danger"
                onClick={() => void deleteFile(phase.path)}
              >
                Delete file
              </button>
            </div>
          </section>
        )}

        {pickNative ? (
          <div>
            <div className="picker-actions">
              <button
                type="button"
                className="button"
                disabled={disabled}
                onClick={() => void chooseNative(pickNative, false)}
              >
                Open…
              </button>
              <button
                type="button"
                className="button"
                disabled={disabled}
                onClick={() => void chooseNative(pickNative, true)}
              >
                New Rally Log…
              </button>
              {busy && <span className="picker-busy">{busy}</span>}
            </div>
            <p className="picker-hint">
              New Rally Log makes an empty one and adds <code>.duckdb</code> if needed.
            </p>
          </div>
        ) : (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (hasPath) void choose(field.trim(), false);
            }}
          >
            <h3>
              <label htmlFor="rally-log-path">Path</label>
            </h3>
            <input
              ref={inputRef}
              id="rally-log-path"
              className="picker-path mono"
              value={field}
              onChange={(event) => setField(event.target.value)}
              placeholder="/path/to/rally_log.duckdb"
              spellCheck={false}
              autoComplete="off"
              disabled={disabled}
            />
            <div className="picker-actions">
              <button type="submit" className="button" disabled={disabled || !hasPath}>
                Open
              </button>
              <button
                type="button"
                className="button"
                disabled={disabled || !hasPath}
                onClick={() => void choose(field.trim(), true)}
              >
                New Rally Log
              </button>
              {busy && <span className="picker-busy">{busy}</span>}
            </div>
            <p className="picker-hint">
              A relative path starts from the open Rally Log's folder. New Rally Log makes an empty
              one at the path and adds <code>.duckdb</code> if needed.
            </p>
          </form>
        )}
        {error && (
          <p className="picker-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </dialog>
  );
}

function RemoveIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M4.25 4.25l7.5 7.5M11.75 4.25l-7.5 7.5" />
    </svg>
  );
}

function TrashIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.5 4.25h11" />
      <path d="M6 4.25V2.75a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5" />
      <path d="M4 4.25l.7 9a1.25 1.25 0 0 0 1.25 1.15h4.1a1.25 1.25 0 0 0 1.25-1.15l.7-9" />
      <path d="M6.5 7v4.25M9.5 7v4.25" />
    </svg>
  );
}
