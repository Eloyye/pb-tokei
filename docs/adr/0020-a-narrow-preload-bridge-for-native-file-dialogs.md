# A narrow preload bridge for native file dialogs

ADR 0019 shipped the desktop app with no preload script, so `web/` stayed free of Electron-specific code. The Rally Log picker then made desktop operators type file paths. A browser page can't show a native file dialog that returns a path, so the desktop app now has a preload bridge. It's limited to native needs the page can't meet any other way.

The main window loads a sandboxed CommonJS preload (`desktop/src/preload.cts`). It exposes one object, `window.pbTokeiDesktop`, through `contextBridge`. Its first function is `pickRallyLog({ create, openPath })`. It takes the open Rally Log's path (`""` when none is open) and returns the chosen absolute path, or `null` if the operator cancels.

- **One function per native need.** The bridge carries no general IPC, file system, or shell access. Each new capability adds a function with a fixed request shape and an ADR update.
- **Main parses and checks every call.** `ipcMain.handle("pb-tokei:pick-rally-log")` refuses any sender frame whose origin isn't `http://127.0.0.1:8765`, and any request that isn't `{ create: boolean, openPath: string }`. It finds the starting folder with `path.dirname`, so the host's path rules apply. On macOS, for example, a backslash is part of a file name, not a separator. It shows the dialog as a sheet on the sender's window.
- **Quitting uses two more functions.** `onQuitStatus(listener)` gives the page the wind-down's progress, or `null` when it is called off, and `answerQuit("shown" | "quit_now" | "keep_open")` sends the page's answer (ADR 0019). Main sends only counts and a percentage, and refuses other origins and other answers. The page can't start a quit or learn about one any other way.
- **The window keeps its sandbox.** `contextIsolation: true`, `sandbox: true`, and `nodeIntegration: false` don't change. The loading window gets no preload.
- **`web/` feature-detects.** The picker checks for `window.pbTokeiDesktop?.pickRallyLog`. If it's there, the picker shows **Open…** (an open dialog filtered to `.duckdb`) and **New Rally Log…** (a save dialog that suggests `rally_log.duckdb`), and both start in the open Rally Log's folder. Without it, as in a browser, the picker keeps the typed-path field. Cancelling leaves the picker unchanged, including any error it shows. Either way the chosen path goes verbatim to the same `POST /api/rally-log` (only the typed field is trimmed), so the server's rules still apply (ADR 0008). A new Rally Log never overwrites a file. If the macOS save panel's "Replace" confirmation is accepted, the server still refuses and the picker shows its error.

## Considered Options

- **Keep typed paths in the desktop app:** rejected. A native dialog is what desktop users expect, and typing absolute paths is slow and error-prone.
- **An `<input type="file">` in the page:** rejected. Browsers hide the chosen file's path, and the server opens the Rally Log by path.
- **A generic IPC bridge (`invoke(channel, ...args)`):** rejected. Every page script could then reach every handler. With a single named function, the allowed surface is fixed.
- **Show the dialog from the native menu instead of the page:** rejected. The picker already owns the switch flow (waiting for saves, flushing Operator Time, going Home), and moving it to main would duplicate that flow.

## Consequences

- `web/` holds one Electron-aware module, `web/src/shell/desktopBridge.ts`. Everything else stays browser-only.
- The sandboxed preload can't import the shell's ESM modules, so the channel name appears in both `preload.cts` and `rallyLogDialog.ts`. A test checks that they match.
- In the desktop app, recent Rally Logs and the native dialogs replace the typed path. Relative paths, which the typed field resolved from the open Rally Log's folder, remain available in the browser.
