import path from "node:path";
import { app, BrowserWindow, dialog, session, shell } from "electron";
import {
  initializeDesktopApp,
  type ManagedMainWindow,
  type ManagedWindow,
} from "./appLifecycle.js";
import { buildBackendArgs } from "./cli.js";
import { RotatingLog } from "./log.js";
import { checkPortFree } from "./port.js";
import { SECURE_WEB_PREFERENCES } from "./security.js";
import { checkSecondInstanceDb } from "./singleInstance.js";
import { checkFrontEndFresh, type StartupDialogContent } from "./startup.js";
import { BackendSupervisor } from "./supervisor.js";

function showStartupErrorBox(content: StartupDialogContent): void {
  const body =
    content.detail.length > 0 ? `${content.message}\n\n${content.detail}` : content.message;
  dialog.showErrorBox(content.title, body);
}

function wrapLoadingWindow(win: BrowserWindow): ManagedWindow {
  return {
    isDestroyed: () => win.isDestroyed(),
    isMinimized: () => win.isMinimized(),
    restore: () => win.restore(),
    show: () => win.show(),
    focus: () => win.focus(),
    close: () => win.close(),
    loadURL: (url) => win.loadURL(url),
    onClosed: (handler) => {
      win.on("closed", handler);
    },
  };
}

function wrapMainWindow(win: BrowserWindow): ManagedMainWindow {
  return {
    ...wrapLoadingWindow(win),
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
  };
}

function runDesktopApp(): void {
  app.setName("pb-tokei");

  const repoRoot = path.resolve(import.meta.dirname, "..", "..");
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
    createMainWindow: () => {
      const window = new BrowserWindow({
        width: 1440,
        height: 900,
        minWidth: 960,
        minHeight: 600,
        show: false,
        title: "pb-tokei",
        webPreferences: SECURE_WEB_PREFERENCES,
      });
      return wrapMainWindow(window);
    },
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
    openExternal: (url) => {
      void shell.openExternal(url);
    },
    showErrorBox: showStartupErrorBox,
    writeStderr: (text) => {
      process.stderr.write(text);
    },
    quit: () => {
      app.quit();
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
    if (controller.handleBeforeQuit()) {
      event.preventDefault();
    }
  });

  process.on("SIGINT", () => {
    controller.handleSignal();
  });

  process.on("SIGTERM", () => {
    controller.handleSignal();
  });

  void app
    .whenReady()
    .then(() => controller.onReady())
    .catch(() => {
      app.exit(1);
    });
}

runDesktopApp();
