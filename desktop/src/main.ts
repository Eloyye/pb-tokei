import fs from "node:fs";
import path from "node:path";
import { app, BrowserWindow, dialog, Menu, powerMonitor, screen, session, shell } from "electron";
import {
  initializeDesktopApp,
  type BackendCrashChoice,
  type ManagedMainWindow,
  type ManagedWindow,
} from "./appLifecycle.js";
import { APP_ORIGIN, buildBackendArgs } from "./cli.js";
import { fetchActiveJobs, sanitizeSaveReason, type ConfirmDialogContent } from "./jobs.js";
import { DEFAULT_LOG_FILE_NAME, RotatingLog } from "./log.js";
import { buildMenuTemplate } from "./menu.js";
import { PendingWriteTracker } from "./pendingWrites.js";
import { checkPortFree } from "./port.js";
import type { QuitDialogChoice } from "./quitFlow.js";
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
const SAVE_REASON_TIMEOUT_MS = 500;
const READ_SAVE_FAILURE_REASON_SCRIPT = `(() => {
  const failed = document.querySelector(".save-state.refused, .save-state.retrying");
  if (failed) {
    const title = failed.getAttribute("title");
    if (title && title.trim().length > 0) return title.trim();
    return failed.textContent ? failed.textContent.trim() : null;
  }
  if (document.querySelector(".save-state.saving")) {
    return "changes are still saving";
  }
  return null;
})()`;

let mainWindow: BrowserWindow | null = null;
let mainWindowShown = false;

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
    webPreferences: SECURE_WEB_PREFERENCES,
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

async function readSaveFailureReason(win: BrowserWindow): Promise<string | null> {
  if (win.isDestroyed() || win.webContents.isDestroyed()) {
    return null;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    const raw: unknown = await Promise.race([
      win.webContents.executeJavaScript(READ_SAVE_FAILURE_REASON_SCRIPT, false),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          timer = undefined;
          resolve(null);
        }, SAVE_REASON_TIMEOUT_MS);
      }),
    ]);
    return sanitizeSaveReason(raw);
  } catch {
    return null;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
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

  const repoRoot = path.resolve(import.meta.dirname, "..", "..");
  const iconPath = path.resolve(import.meta.dirname, "..", "assets", "icon.png");
  const pendingWrites = new PendingWriteTracker();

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
    checkFrontEndFresh: () => checkFrontEndFresh({ command: "uv", repoRoot }),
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
    createSupervisor: ({ port, dbPath, logSink, onUnexpectedExit }) =>
      new BackendSupervisor({
        command: "uv",
        args: buildBackendArgs({ port, dbPath }),
        cwd: repoRoot,
        port,
        logSink,
        onUnexpectedExit,
      }),
    fetchActiveJobs: (port) => fetchActiveJobs({ port }),
    confirmQuitDialog: async (content: ConfirmDialogContent): Promise<QuitDialogChoice> => {
      const result = await showModalMessageBox(mainWindow, {
        type: "warning",
        title: content.title,
        message: content.message,
        detail: content.detail,
        buttons: [content.cancelLabel, content.confirmLabel],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      return result.response === 1 ? "quit_anyway" : "cancel";
    },
    confirmBackendCrash: async (content: StartupDialogContent): Promise<BackendCrashChoice> => {
      const result = await showModalMessageBox(mainWindow, {
        type: "error",
        title: content.title,
        message: content.message,
        detail: content.detail,
        buttons: ["Restart server", "Quit"],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });
      return result.response === 0 ? "restart" : "quit";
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
    saveMainWindowState();
    if (controller.handleBeforeQuit()) {
      event.preventDefault();
    }
  });

  process.on("SIGINT", () => {
    saveMainWindowState();
    controller.handleSignal();
  });

  process.on("SIGTERM", () => {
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
          }),
        ),
      );
      if (process.platform === "darwin") {
        app.dock?.setIcon(iconPath);
      }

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
