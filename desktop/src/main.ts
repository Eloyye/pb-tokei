import fs from "node:fs";
import path from "node:path";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  powerMonitor,
  screen,
  session,
  shell,
} from "electron";
import {
  initializeDesktopApp,
  type ManagedBackend,
  type ManagedMainWindow,
  type ManagedWindow,
} from "./appLifecycle.js";
import { APP_ORIGIN, buildBackendArgs, buildBundledBackendArgs } from "./cli.js";
import {
  findMissingFootageTools,
  FOOTAGE_TOOLS_GUIDE_URL,
  formatAllToolsInstalledDialog,
  formatGuidedInstallDialog,
  HOMEBREW_INSTALL_COMMAND,
  mapGuidedInstallResponse,
  type FootageToolName,
} from "./footageTools.js";
import { fetchActiveJobs } from "./jobs.js";
import { BACKEND_COMMAND, isExecutableFile, preparePackagedLaunch } from "./localLaunch.js";
import { DEFAULT_LOG_FILE_NAME, RotatingLog } from "./log.js";
import { buildMenuTemplate } from "./menu.js";
import { PendingWriteTracker } from "./pendingWrites.js";
import { checkPortFree } from "./port.js";
import {
  mapBackendCrashResponse,
  mapQuitDialogResponse,
  readSaveFailureReasonWithTimeout,
  type BackendCrashChoice,
  type ConfirmDialogContent,
  type QuitDialogChoice,
} from "./quitDialogs.js";
import { PICK_RALLY_LOG_CHANNEL, pickRallyLog, type RallyLogDialog } from "./rallyLogDialog.js";
import { SECURE_WEB_PREFERENCES } from "./security.js";
import { checkSecondInstanceDb } from "./singleInstance.js";
import { checkFrontEndFresh, type StartupDialogContent } from "./startup.js";
import { BackendSupervisor } from "./supervisor.js";
import {
  chooseInitialWindowState,
  loadWindowState,
  recordSnapshot,
  saveWindowState,
} from "./windowState.js";

const MAIN_WINDOW_DEFAULTS = { width: 1440, height: 900, minWidth: 960, minHeight: 600 };
const STANDALONE_STARTUP_TIMEOUT_MS = 60_000;

let mainWindow: BrowserWindow | null = null;
let mainWindowShown = false;
let footageToolsDialogAbort: AbortController | null = null;

function dismissFootageToolsDialog(): void {
  footageToolsDialogAbort?.abort();
  footageToolsDialogAbort = null;
}

function windowStatePath(): string {
  return path.join(app.getPath("userData"), "window-state.json");
}

function saveMainWindowState(): void {
  if (mainWindow === null || mainWindow.isDestroyed() || !mainWindowShown) {
    return;
  }
  const bounds = mainWindow.getNormalBounds();
  const filePath = windowStatePath();
  saveWindowState(
    filePath,
    recordSnapshot(loadWindowState(filePath), {
      bounds,
      displayId: screen.getDisplayMatching(bounds).id,
      isMaximized: mainWindow.isMaximized(),
      isFullScreen: mainWindow.isFullScreen(),
    }),
  );
}

function createMainBrowserWindow(iconPath: string): BrowserWindow {
  const initial = chooseInitialWindowState(
    loadWindowState(windowStatePath()),
    screen.getAllDisplays().map((display) => ({ id: display.id, workArea: display.workArea })),
    MAIN_WINDOW_DEFAULTS,
  );
  const win = new BrowserWindow({
    ...initial.bounds,
    minWidth: MAIN_WINDOW_DEFAULTS.minWidth,
    minHeight: MAIN_WINDOW_DEFAULTS.minHeight,
    show: false,
    title: "pb-tokei",
    icon: iconPath,
    webPreferences: {
      ...SECURE_WEB_PREFERENCES,
      preload: path.join(import.meta.dirname, "preload.cjs"),
    },
  });
  win.once("show", () => {
    mainWindowShown = true;
    if (initial.isMaximized) {
      win.maximize();
    }
    if (initial.isFullScreen) {
      win.setFullScreen(true);
    }
  });
  win.on("close", saveMainWindowState);
  win.on("closed", () => {
    if (mainWindow === win) {
      mainWindow = null;
      mainWindowShown = false;
    }
  });
  mainWindow = win;
  return win;
}

function showRallyLogDialog(
  parent: BrowserWindow | null,
  request: RallyLogDialog,
): Promise<Electron.OpenDialogReturnValue | Electron.SaveDialogReturnValue> {
  if (request.kind === "save") {
    return parent === null
      ? dialog.showSaveDialog(request.options)
      : dialog.showSaveDialog(parent, request.options);
  }
  return parent === null
    ? dialog.showOpenDialog(request.options)
    : dialog.showOpenDialog(parent, request.options);
}

function showLogs(): void {
  const logsDir = app.getPath("logs");
  const logFile = path.join(logsDir, DEFAULT_LOG_FILE_NAME);
  if (fs.existsSync(logFile)) {
    shell.showItemInFolder(logFile);
  } else {
    void shell.openPath(logsDir);
  }
}

function showStartupErrorBox(content: StartupDialogContent): void {
  const body =
    content.detail.length > 0 ? `${content.message}\n\n${content.detail}` : content.message;
  dialog.showErrorBox(content.title, body);
}

function showModalMessageBox(
  parent: BrowserWindow | null,
  options: Electron.MessageBoxOptions,
): Promise<Electron.MessageBoxReturnValue> {
  if (parent !== null && !parent.isDestroyed() && parent.isVisible()) {
    return dialog.showMessageBox(parent, options);
  }
  return dialog.showMessageBox(options);
}

function showGuidedInstallSheet(missing: readonly FootageToolName[]): void {
  if (footageToolsDialogAbort !== null) {
    return;
  }
  const abortController = new AbortController();
  footageToolsDialogAbort = abortController;
  const content = formatGuidedInstallDialog(missing);
  void showModalMessageBox(mainWindow, {
    type: "info",
    title: content.title,
    message: content.message,
    detail: content.detail,
    buttons: [...content.buttons],
    defaultId: content.defaultId,
    cancelId: content.cancelId,
    noLink: true,
    signal: abortController.signal,
  })
    .then((result) => {
      const choice = mapGuidedInstallResponse(result.response);
      if (choice === "copy_command") {
        clipboard.writeText(HOMEBREW_INSTALL_COMMAND);
      } else if (choice === "open_guide") {
        void shell.openExternal(FOOTAGE_TOOLS_GUIDE_URL);
      }
    })
    .catch(() => {})
    .finally(() => {
      if (footageToolsDialogAbort === abortController) {
        footageToolsDialogAbort = null;
      }
    });
}

function createUvBackend(repoRoot: string, env: NodeJS.ProcessEnv): ManagedBackend {
  return {
    backendKind: "uv",
    checkFrontEndFresh: () => checkFrontEndFresh({ command: BACKEND_COMMAND, repoRoot, env }),
    createSupervisor: ({ port, dbPath, logSink, onUnexpectedExit }) =>
      new BackendSupervisor({
        command: BACKEND_COMMAND,
        args: buildBackendArgs({ port, dbPath }),
        cwd: repoRoot,
        env,
        port,
        logSink,
        onUnexpectedExit,
      }),
  };
}

function readSaveFailureReason(win: BrowserWindow): Promise<string | null> {
  return readSaveFailureReasonWithTimeout({
    isDestroyed: () => win.isDestroyed() || win.webContents.isDestroyed(),
    executeJavaScript: (code) => win.webContents.executeJavaScript(code, false),
  });
}

function wrapLoadingWindow(win: BrowserWindow): ManagedWindow {
  return {
    isDestroyed: () => win.isDestroyed(),
    isMinimized: () => win.isMinimized(),
    restore: () => win.restore(),
    show: () => win.show(),
    focus: () => win.focus(),
    close: () => win.close(),
    destroy: () => win.destroy(),
    loadURL: (url) => win.loadURL(url),
    onClosed: (handler) => {
      win.on("closed", handler);
    },
  };
}

function wrapMainWindow(win: BrowserWindow): ManagedMainWindow {
  return {
    ...wrapLoadingWindow(win),
    destroy: () => {
      saveMainWindowState();
      win.destroy();
    },
    onceReadyToShow: (handler) => {
      win.once("ready-to-show", handler);
    },
    onceDidFinishLoad: (handler) => {
      win.webContents.once("did-finish-load", handler);
    },
    onNavigation: (handler) => {
      win.webContents.on("will-navigate", (event) => {
        if (!handler(event.url)) {
          event.preventDefault();
        }
      });
      win.webContents.on("will-redirect", (event) => {
        if (!handler(event.url)) {
          event.preventDefault();
        }
      });
    },
    onWindowOpen: (handler) => {
      win.webContents.setWindowOpenHandler(({ url }) => {
        handler(url);
        return { action: "deny" };
      });
    },
    onClose: (handler) => {
      win.on("close", (event) => {
        handler(event);
      });
    },
    onWillPreventUnload: (handler) => {
      // Do not call event.preventDefault(): in Electron, preventDefault() on will-prevent-unload
      // overrides beforeunload and closes the window at once (ADR 0019).
      win.webContents.on("will-prevent-unload", () => {
        handler();
      });
    },
    onSessionEnd: (handler) => {
      win.on("session-end", () => {
        handler();
      });
    },
    reload: () => {
      win.webContents.reload();
    },
    readSaveFailureReason: () => readSaveFailureReason(win),
  };
}

function runDesktopApp(): void {
  app.setName("pb-tokei");

  const iconPath = path.resolve(import.meta.dirname, "..", "assets", "icon.png");
  const pendingWrites = new PendingWriteTracker();
  let activeSearchPath: readonly string[] = (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter((directory) => path.isAbsolute(directory));

  const checkFootageTools = (): void => {
    if (footageToolsDialogAbort !== null) {
      return;
    }
    const missing = findMissingFootageTools(activeSearchPath, isExecutableFile);
    if (missing.length > 0) {
      showGuidedInstallSheet(missing);
      return;
    }
    const abortController = new AbortController();
    footageToolsDialogAbort = abortController;
    const content = formatAllToolsInstalledDialog();
    void showModalMessageBox(mainWindow, {
      type: "info",
      title: content.title,
      message: content.message,
      detail: content.detail,
      buttons: ["OK"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      signal: abortController.signal,
    })
      .catch(() => {})
      .finally(() => {
        if (footageToolsDialogAbort === abortController) {
          footageToolsDialogAbort = null;
        }
      });
  };

  const init = initializeDesktopApp({
    argv: process.argv,
    cwd: process.env.INIT_CWD ?? process.cwd(),
    requestSingleInstanceLock: () => app.requestSingleInstanceLock(),
    checkSecondInstanceDb,
    denyAllPermissions: () => {
      session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
        callback(false);
      });
      session.defaultSession.setPermissionCheckHandler(() => false);
    },
    checkPortFree,
    prepareBackend: async () => {
      if (process.platform === "darwin" && app.isPackaged) {
        const launch = await preparePackagedLaunch({
          appPath: app.getAppPath(),
          resourcesPath: process.resourcesPath,
        });
        if (launch.kind === "error") {
          return launch;
        }
        activeSearchPath = launch.searchPath;
        if (launch.kind === "standalone") {
          return {
            kind: "ready",
            missingFootageTools: launch.missingFootageTools,
            backend: {
              backendKind: "bundled",
              checkFrontEndFresh: () => Promise.resolve({ kind: "ok" }),
              createSupervisor: ({ port, dbPath, logSink, onUnexpectedExit }) =>
                new BackendSupervisor({
                  command: launch.pythonExecutable,
                  args: buildBundledBackendArgs({ port, dbPath }),
                  cwd: launch.cwd,
                  env: launch.env,
                  port,
                  startupTimeoutMs: STANDALONE_STARTUP_TIMEOUT_MS,
                  logSink,
                  onUnexpectedExit,
                }),
            },
          };
        }
        return {
          kind: "ready",
          backend: createUvBackend(launch.repoRoot, launch.env),
        };
      }

      const repoRoot = path.resolve(import.meta.dirname, "..", "..");
      return {
        kind: "ready",
        backend: createUvBackend(repoRoot, process.env),
      };
    },
    onMissingFootageTools: showGuidedInstallSheet,
    createLoadingWindow: () => {
      const splash = new BrowserWindow({
        width: 360,
        height: 180,
        resizable: false,
        minimizable: false,
        maximizable: false,
        show: true,
        title: "pb-tokei",
        icon: iconPath,
        webPreferences: SECURE_WEB_PREFERENCES,
      });
      splash.webContents.on("will-navigate", (event) => {
        event.preventDefault();
      });
      splash.webContents.on("will-redirect", (event) => {
        event.preventDefault();
      });
      splash.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      return wrapLoadingWindow(splash);
    },
    createMainWindow: () => wrapMainWindow(createMainBrowserWindow(iconPath)),
    createLog: () => new RotatingLog({ logsDir: app.getPath("logs") }),
    fetchActiveJobs: (port) => fetchActiveJobs({ port }),
    confirmQuitDialog: async (
      content: ConfirmDialogContent,
      signal: AbortSignal,
    ): Promise<QuitDialogChoice> => {
      const result = await showModalMessageBox(mainWindow, {
        type: "warning",
        title: content.title,
        message: content.message,
        detail: content.detail,
        buttons: [content.cancelLabel, content.confirmLabel],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        signal,
      });
      return mapQuitDialogResponse(result.response);
    },
    confirmBackendCrash: async (
      content: StartupDialogContent,
      signal: AbortSignal,
    ): Promise<BackendCrashChoice> => {
      const result = await showModalMessageBox(mainWindow, {
        type: "error",
        title: content.title,
        message: content.message,
        detail: content.detail,
        buttons: ["Restart server", "Quit"],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
        signal,
      });
      return mapBackendCrashResponse(result.response);
    },
    waitForPendingPageRequests: () => pendingWrites.waitForDrain(),
    openExternal: (url) => {
      void shell.openExternal(url);
    },
    showErrorBox: showStartupErrorBox,
    writeStderr: (text) => {
      process.stderr.write(text);
    },
    exit: (code) => {
      app.exit(code);
    },
  });

  if (init.kind !== "primary") {
    return;
  }

  const { controller } = init;

  app.on("second-instance", () => {
    controller.handleSecondInstance();
  });

  app.on("window-all-closed", () => {
    controller.handleWindowAllClosed();
  });

  app.on("before-quit", (event) => {
    dismissFootageToolsDialog();
    saveMainWindowState();
    if (controller.handleBeforeQuit()) {
      event.preventDefault();
    }
  });

  process.on("SIGINT", () => {
    dismissFootageToolsDialog();
    saveMainWindowState();
    controller.handleSignal();
  });

  process.on("SIGTERM", () => {
    dismissFootageToolsDialog();
    saveMainWindowState();
    controller.handleSignal();
  });

  void app
    .whenReady()
    .then(() => {
      Menu.setApplicationMenu(
        Menu.buildFromTemplate(
          buildMenuTemplate({
            platform: process.platform,
            appName: app.name,
            onShowLogs: showLogs,
            onCheckFootageTools: checkFootageTools,
          }),
        ),
      );
      if (process.platform === "darwin") {
        app.dock?.setIcon(iconPath);
      }

      ipcMain.handle(PICK_RALLY_LOG_CHANNEL, (event, raw: unknown) =>
        pickRallyLog(
          {
            appOrigin: APP_ORIGIN,
            showDialog: (request) =>
              showRallyLogDialog(BrowserWindow.fromWebContents(event.sender), request),
          },
          event.senderFrame?.origin,
          raw,
        ),
      );

      const apiFilter = { urls: [`${APP_ORIGIN}/api/*`] };
      session.defaultSession.webRequest.onBeforeRequest(apiFilter, (details, callback) => {
        pendingWrites.onRequestStart(details.id, details.method);
        callback({});
      });
      session.defaultSession.webRequest.onCompleted(apiFilter, (details) => {
        pendingWrites.onRequestEnd(details.id);
      });
      session.defaultSession.webRequest.onErrorOccurred(apiFilter, (details) => {
        pendingWrites.onRequestEnd(details.id);
      });

      powerMonitor.on("shutdown", (event?: Electron.Event) => {
        event?.preventDefault();
        dismissFootageToolsDialog();
        saveMainWindowState();
        controller.handleSystemShutdown();
      });

      return controller.onReady();
    })
    .catch(() => {
      app.exit(1);
    });
}

runDesktopApp();
