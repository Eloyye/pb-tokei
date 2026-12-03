# The desktop app owns the annotation server's lifetime

In browser mode, a terminal runs `pb-tokei annotate` until you press Ctrl+C. In the desktop app, there is no terminal session for the operator to manage, so the Electron process starts and stops the annotation server itself.

Electron is the parent process and owns the annotation server's lifetime. `uv run pb-tokei desktop [--db <path>]` launches Electron from `desktop/`, and Electron spawns `uv run pb-tokei annotate --no-browser --exit-with-parent --port 8765 [--db <path>]` in its own process group.

- **Closing the window quits the app.** Window close, Command+Q, Dock Quit, and system logout or shutdown all run the same quit path. The app does not stay open in the macOS Dock after its window closes, because an idle backend would hold the Rally Log's DuckDB lock against CLI commands.
- **Quit sequence.** When you quit, Electron checks `GET /api/jobs` for running or queued footage, Camera Motion, and Player Tracking jobs. If any exist, a native dialog asks you to choose **Quit anyway** or **Cancel**. Electron skips this check if the backend is unreachable. Next, Electron closes the window. While any editor has saves that are pending, retrying, or refused, the web app's tab-wide `beforeunload` guard blocks unload. Electron listens to `will-prevent-unload` without calling `event.preventDefault()` (calling `preventDefault()` on `will-prevent-unload` overrides `beforeunload` and closes the window at once), letting the close stay cancelled silently, and retries closing every 250 ms for up to 5 s while saves land. If saves are still blocked after 5 s, a native dialog asks you to choose **Quit anyway** or **Cancel**. During system logout or shutdown, Electron skips dialogs (dismissing any already-open confirmation dialog) and still waits up to 5 s for saves. After the window unloads and sends the Operator Time `pagehide` flush, Electron sends `SIGTERM` to the backend's process group. If the group is still alive after 10 s, Electron sends `SIGKILL` (or `taskkill /T /F` on Windows).
- **Orphan protection.** Electron keeps the backend's stdin pipe open. When started with `pb-tokei annotate --exit-with-parent`, a background thread reads stdin and sets `server.should_exit = True` on EOF. Uvicorn then runs its normal lifespan shutdown, cancels running jobs, and closes the Rally Log even if Electron crashes or receives `SIGKILL`. `--exit-with-parent` is off by default so terminal sessions behave unchanged.
- **Fixed desktop port 8765.** The desktop backend binds `127.0.0.1:8765`, separate from the CLI default port 8000. If port 8765 is already in use, the desktop app shows a native dialog and quits. It never attaches to a server it did not start.
- **No preload API in v1.** The Electron window runs with `contextIsolation: true`, `sandbox: true`, and `nodeIntegration: false`. v1 had no preload script. The quit handshake relies on the standard `beforeunload` and `will-prevent-unload` browser events, so `web/` stays free of Electron-specific code. ADR 0020 later added a narrow preload bridge for native file dialogs, and it is not used for quitting.

## Considered Options

- **Have `pb-tokei annotate` launch Electron as a child:** rejected. Electron would not own the server's lifetime, so closing the window would have to signal a parent process or risk leaving the server running.
- **Follow the macOS "stay in the Dock" convention on window close:** rejected. Keeping the app alive without a window keeps the backend running and holds the Rally Log's DuckDB lock. That lock blocks CLI commands such as `match add` and `track`.
- **Pick a random free port on each launch:** rejected. A changing port changes the origin (`http://127.0.0.1:<port>`) and discards `localStorage` state such as panel sizes and settings on every launch.
- **Attach to an already-running server on port 8765:** rejected. The desktop app would not own that server's process group or stdin pipe, so quitting could neither stop it cleanly nor guarantee that the Rally Log lock is released.
- **Add a preload IPC API for quit coordination:** rejected for v1. A preload bridge would couple `web/` to Electron, while the standard `beforeunload` and `will-prevent-unload` path already reports unsaved state for both Chrome and Electron.

## Consequences

- Browser mode (`uv run pb-tokei annotate` on port 8000) and the desktop app (port 8765) keep separate `localStorage` origins and can run side by side against different Rally Logs.
- Stopping the backend cancels running or queued footage, Camera Motion, and Player Tracking jobs. Cancelled footage downloads keep their `.part` files and cancelled conversions remove temporary output (ADR 0009).
- Single-instance enforcement (`app.requestSingleInstanceLock()`) keeps one desktop window and one managed backend per user. A second launch focuses the open window.
- Native OS integration from the page goes through the narrow preload bridge in ADR 0020, which began with native file dialogs for the Rally Log picker.
