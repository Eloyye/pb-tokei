import path from "node:path";
import { app, BrowserWindow, dialog, session, shell, type Event } from "electron";
import { APP_ORIGIN, buildBackendArgs, DEFAULT_DESKTOP_PORT, parseDesktopArgs } from "./cli.js";
import { loadingWindowDataUrl } from "./loading.js";
import { RotatingLog } from "./log.js";
import { checkPortFree } from "./port.js";
import { decideNavigation, SECURE_WEB_PREFERENCES } from "./security.js";
import { checkSecondInstanceDb } from "./singleInstance.js";
import {
  checkFrontEndFresh,
  classifySupervisorError,
  formatStartupDialog,
  frontEndCheckToStartupFailure,
  type StartupDialogContent,
} from "./startup.js";
import { BackendSupervisor, BackendSupervisorError } from "./supervisor.js";

function showStartupErrorBox(content: StartupDialogContent): void {
  const body =
    content.detail.length > 0 ? `${content.message}\n\n${content.detail}` : content.message;
  dialog.showErrorBox(content.title, body);
}

function handleNavigation(event: Event, url: string): void {
  const decision = decideNavigation(url, APP_ORIGIN);
  switch (decision.kind) {
    case "allow":
      return;
    case "open_external":
      event.preventDefault();
      void shell.openExternal(decision.url);
      return;
    case "deny":
      event.preventDefault();
      return;
    default: {
      const exhaustive: never = decision;
      return exhaustive;
    }
  }
}

function attachMainWindowSecurity(mainWindow: BrowserWindow): void {
  mainWindow.webContents.on("will-navigate", (event) => {
    handleNavigation(event, event.url);
  });

  mainWindow.webContents.on("will-redirect", (event) => {
    handleNavigation(event, event.url);
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const decision = decideNavigation(url, APP_ORIGIN);
    switch (decision.kind) {
      case "allow":
        if (!mainWindow.isDestroyed()) {
          void mainWindow.loadURL(url);
        }
        return { action: "deny" };
      case "open_external":
        void shell.openExternal(decision.url);
        return { action: "deny" };
      case "deny":
        return { action: "deny" };
      default: {
        const exhaustive: never = decision;
        return exhaustive;
      }
    }
  });
}

function runDesktopApp(): void {
  app.setName("pb-tokei");

  const parsedArgs = parseDesktopArgs(process.argv, process.env.INIT_CWD ?? process.cwd());
  if (parsedArgs.kind === "error") {
    process.stderr.write(`${parsedArgs.message}\n`);
    app.exit(1);
    return;
  }

  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    void checkSecondInstanceDb({
      requestedDbPath: parsedArgs.dbPath,
      port: DEFAULT_DESKTOP_PORT,
    })
      .then((action) => {
        if (action.kind === "warn_and_exit") {
          process.stderr.write(`${action.message}\n`);
          app.exit(1);
          return;
        }
        app.exit(0);
      })
      .catch(() => {
        app.exit(1);
      });
    return;
  }

  let loadingWindow: BrowserWindow | null = null;
  let mainWindow: BrowserWindow | null = null;
  let supervisor: BackendSupervisor | null = null;
  let log: RotatingLog | null = null;
  let suppressQuitOnWindowClose = false;
  let shutdownCompleted = false;
  let shutdownPromise: Promise<void> | null = null;

  const closeLoadingWindow = (): void => {
    const win = loadingWindow;
    loadingWindow = null;
    if (win !== null && !win.isDestroyed()) {
      win.close();
    }
  };

  const shutdownAndQuit = (exitCode: number): Promise<void> => {
    if (shutdownPromise !== null) {
      return shutdownPromise;
    }
    shutdownPromise = (async () => {
      try {
        if (supervisor !== null) {
          await supervisor.stop();
        }
      } finally {
        log?.close();
        log = null;
        shutdownCompleted = true;
        app.exit(exitCode);
      }
    })();
    return shutdownPromise;
  };

  const failStartup = async (content: StartupDialogContent): Promise<void> => {
    if (shutdownPromise !== null) {
      return;
    }
    suppressQuitOnWindowClose = true;
    closeLoadingWindow();
    const openMain = mainWindow;
    mainWindow = null;
    if (openMain !== null && !openMain.isDestroyed()) {
      openMain.close();
    }
    showStartupErrorBox(content);
    await shutdownAndQuit(1);
  };

  app.on("second-instance", () => {
    const target =
      mainWindow !== null && !mainWindow.isDestroyed()
        ? mainWindow
        : loadingWindow !== null && !loadingWindow.isDestroyed()
          ? loadingWindow
          : null;
    if (target === null) {
      return;
    }
    if (target.isMinimized()) {
      target.restore();
    }
    target.show();
    target.focus();
  });

  app.on("window-all-closed", () => {
    if (!suppressQuitOnWindowClose) {
      app.quit();
    }
  });

  app.on("before-quit", (event) => {
    if (shutdownCompleted) {
      return;
    }
    event.preventDefault();
    void shutdownAndQuit(0);
  });

  process.on("SIGINT", () => {
    app.quit();
  });

  process.on("SIGTERM", () => {
    app.quit();
  });

  void app
    .whenReady()
    .then(async () => {
      session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
        callback(false);
      });
      session.defaultSession.setPermissionCheckHandler(() => false);

      const portStatus = await checkPortFree(DEFAULT_DESKTOP_PORT);
      if (!portStatus.available) {
        await failStartup(formatStartupDialog({ kind: "port_in_use", port: DEFAULT_DESKTOP_PORT }));
        return;
      }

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
      loadingWindow = splash;

      splash.webContents.on("will-navigate", (event) => {
        event.preventDefault();
      });
      splash.webContents.on("will-redirect", (event) => {
        event.preventDefault();
      });
      splash.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      splash.on("closed", () => {
        if (loadingWindow === splash) {
          loadingWindow = null;
          app.quit();
        }
      });

      await splash.loadURL(loadingWindowDataUrl());
      if (shutdownPromise !== null) {
        return;
      }

      const repoRoot = path.resolve(import.meta.dirname, "..", "..");
      const backendLog = new RotatingLog({ logsDir: app.getPath("logs") });
      log = backendLog;

      const frontEndStatus = await checkFrontEndFresh({ command: "uv", repoRoot });
      if (shutdownPromise !== null) {
        return;
      }
      if (frontEndStatus.kind !== "ok") {
        await failStartup(
          formatStartupDialog(frontEndCheckToStartupFailure(frontEndStatus, backendLog.filePath)),
        );
        return;
      }

      const backendSupervisor = new BackendSupervisor({
        command: "uv",
        args: buildBackendArgs({
          port: DEFAULT_DESKTOP_PORT,
          dbPath: parsedArgs.dbPath,
        }),
        cwd: repoRoot,
        port: DEFAULT_DESKTOP_PORT,
        logSink: backendLog,
      });
      supervisor = backendSupervisor;

      try {
        await backendSupervisor.start();
      } catch (error: unknown) {
        if (shutdownPromise !== null) {
          return;
        }
        if (error instanceof BackendSupervisorError) {
          await failStartup(
            formatStartupDialog(classifySupervisorError(error.detail, backendLog.filePath)),
          );
        } else {
          const message = error instanceof Error ? error.message : String(error);
          await failStartup({
            title: "pb-tokei server failed to start",
            message,
            detail: `Log file: ${backendLog.filePath}`,
          });
        }
        return;
      }

      if (shutdownPromise !== null) {
        return;
      }

      const window = new BrowserWindow({
        width: 1440,
        height: 900,
        minWidth: 960,
        minHeight: 600,
        show: false,
        title: "pb-tokei",
        webPreferences: SECURE_WEB_PREFERENCES,
      });
      mainWindow = window;

      attachMainWindowSecurity(window);

      window.on("closed", () => {
        mainWindow = null;
        app.quit();
      });

      let revealed = false;
      const revealMainWindow = (): void => {
        if (revealed) {
          return;
        }
        revealed = true;
        if (!window.isDestroyed()) {
          window.show();
        }
        closeLoadingWindow();
      };

      window.once("ready-to-show", revealMainWindow);
      window.webContents.once("did-finish-load", revealMainWindow);

      await window.loadURL(`${APP_ORIGIN}/`);
    })
    .catch((error: unknown) => {
      if (shutdownPromise !== null) {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      void failStartup({
        title: "pb-tokei failed to start",
        message,
        detail: log !== null ? `Log file: ${log.filePath}` : "",
      });
    });
}

runDesktopApp();
