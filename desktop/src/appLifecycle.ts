import { APP_ORIGIN, DEFAULT_DESKTOP_PORT, parseDesktopArgs } from "./cli.js";
import { loadingWindowDataUrl } from "./loading.js";
import type { LogSink } from "./log.js";
import type { PortCheckResult } from "./port.js";
import { decideNavigation } from "./security.js";
import type { SecondInstanceAction, SecondInstanceDbOptions } from "./singleInstance.js";
import {
  classifySupervisorError,
  formatStartupDialog,
  formatUnexpectedExitDialog,
  frontEndCheckToStartupFailure,
  type FrontEndCheckResult,
  type StartupDialogContent,
} from "./startup.js";
import { BackendSupervisorError } from "./supervisor.js";

export interface ManagedWindow {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
  close(): void;
  loadURL(url: string): Promise<void>;
  onClosed(handler: () => void): void;
}

export interface ManagedMainWindow extends ManagedWindow {
  onceReadyToShow(handler: () => void): void;
  onceDidFinishLoad(handler: () => void): void;
  onNavigation(handler: (url: string) => boolean): void;
  onWindowOpen(handler: (url: string) => void): void;
}

export interface ManagedSupervisor {
  start(): Promise<void>;
  stop(): Promise<void>;
  stderrTail(): readonly string[];
}

export interface CreateSupervisorOptions {
  readonly port: number;
  readonly dbPath: string | null;
  readonly logSink: LogSink;
  readonly onUnexpectedExit: (exitCode: number | null, signal: NodeJS.Signals | null) => void;
}

export interface DesktopLifecycleDeps {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly port?: number;
  readonly appOrigin?: string;
  readonly requestSingleInstanceLock: () => boolean;
  readonly checkSecondInstanceDb: (
    options: SecondInstanceDbOptions,
  ) => Promise<SecondInstanceAction>;
  readonly denyAllPermissions: () => void;
  readonly checkPortFree: (port: number) => Promise<PortCheckResult>;
  readonly checkFrontEndFresh: () => Promise<FrontEndCheckResult>;
  readonly createLoadingWindow: () => ManagedWindow;
  readonly createMainWindow: () => ManagedMainWindow;
  readonly createLog: () => LogSink;
  readonly createSupervisor: (options: CreateSupervisorOptions) => ManagedSupervisor;
  readonly openExternal: (url: string) => void;
  readonly showErrorBox: (content: StartupDialogContent) => void;
  readonly writeStderr: (text: string) => void;
  readonly quit: () => void;
  readonly exit: (code: number) => void;
}

export interface DesktopController {
  onReady(): Promise<void>;
  handleSecondInstance(): void;
  handleWindowAllClosed(): void;
  handleBeforeQuit(): boolean;
  handleSignal(): void;
}

export type DesktopInitResult =
  | { readonly kind: "invalid_args" }
  | { readonly kind: "second_instance"; readonly done: Promise<void> }
  | { readonly kind: "primary"; readonly controller: DesktopController };

interface ControllerContext {
  readonly deps: DesktopLifecycleDeps;
  readonly dbPath: string | null;
  readonly port: number;
  readonly appOrigin: string;
}

function attachMainWindowSecurity(
  window: ManagedMainWindow,
  appOrigin: string,
  openExternal: (url: string) => void,
): void {
  window.onNavigation((url) => {
    const decision = decideNavigation(url, appOrigin);
    switch (decision.kind) {
      case "allow":
        return true;
      case "open_external":
        openExternal(decision.url);
        return false;
      case "deny":
        return false;
      default: {
        const exhaustive: never = decision;
        return exhaustive;
      }
    }
  });

  window.onWindowOpen((url) => {
    const decision = decideNavigation(url, appOrigin);
    switch (decision.kind) {
      case "allow":
        if (!window.isDestroyed()) {
          void window.loadURL(url).catch(() => {});
        }
        return;
      case "open_external":
        openExternal(decision.url);
        return;
      case "deny":
        return;
      default: {
        const exhaustive: never = decision;
        return exhaustive;
      }
    }
  });
}

function createDesktopController(context: ControllerContext): DesktopController {
  const { deps, dbPath, port, appOrigin } = context;

  let loadingWindow: ManagedWindow | null = null;
  let mainWindow: ManagedMainWindow | null = null;
  let mainWindowRevealed = false;
  let supervisor: ManagedSupervisor | null = null;
  let log: LogSink | null = null;
  let suppressQuitOnWindowClose = false;
  let failingStartup = false;
  let quitRequested = false;
  let shutdownCompleted = false;
  let shutdownPromise: Promise<void> | null = null;

  const isShuttingDown = (): boolean => shutdownPromise !== null || quitRequested;

  const requestQuit = (): void => {
    if (quitRequested || shutdownPromise !== null) {
      return;
    }
    quitRequested = true;
    deps.quit();
  };

  const closeLoadingWindow = (): void => {
    const win = loadingWindow;
    loadingWindow = null;
    if (win !== null && !win.isDestroyed()) {
      win.close();
    }
  };

  const closeMainWindow = (): void => {
    const win = mainWindow;
    mainWindow = null;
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
      } catch {
      } finally {
        log?.close();
        log = null;
        shutdownCompleted = true;
        deps.exit(exitCode);
      }
    })();
    return shutdownPromise;
  };

  const failStartup = async (content: StartupDialogContent): Promise<void> => {
    if (shutdownPromise !== null || failingStartup) {
      return;
    }
    failingStartup = true;
    suppressQuitOnWindowClose = true;
    closeLoadingWindow();
    closeMainWindow();
    deps.showErrorBox(content);
    await shutdownAndQuit(1);
  };

  return {
    async onReady(): Promise<void> {
      try {
        deps.denyAllPermissions();

        const portStatus = await deps.checkPortFree(port);
        if (isShuttingDown()) {
          return;
        }
        if (!portStatus.available) {
          await failStartup(formatStartupDialog({ kind: "port_in_use", port }));
          return;
        }

        const splash = deps.createLoadingWindow();
        loadingWindow = splash;

        splash.onClosed(() => {
          if (loadingWindow === splash) {
            loadingWindow = null;
            if (!suppressQuitOnWindowClose) {
              requestQuit();
            }
          }
        });

        await splash.loadURL(loadingWindowDataUrl());
        if (isShuttingDown()) {
          return;
        }

        const backendLog = deps.createLog();
        log = backendLog;

        const frontEndStatus = await deps.checkFrontEndFresh();
        if (isShuttingDown()) {
          return;
        }
        if (frontEndStatus.kind !== "ok") {
          await failStartup(
            formatStartupDialog(frontEndCheckToStartupFailure(frontEndStatus, backendLog.filePath)),
          );
          return;
        }

        const backendSupervisor = deps.createSupervisor({
          port,
          dbPath,
          logSink: backendLog,
          onUnexpectedExit: (exitCode, signal) => {
            if (isShuttingDown() || failingStartup) {
              return;
            }
            const content = formatUnexpectedExitDialog({
              exitCode,
              signal,
              stderrTail: backendSupervisor.stderrTail(),
              logFilePath: backendLog.filePath,
            });
            void failStartup(content);
          },
        });
        supervisor = backendSupervisor;

        try {
          await backendSupervisor.start();
        } catch (error: unknown) {
          if (isShuttingDown() || failingStartup) {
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

        if (isShuttingDown() || failingStartup) {
          return;
        }

        const window = deps.createMainWindow();
        mainWindow = window;
        mainWindowRevealed = false;

        attachMainWindowSecurity(window, appOrigin, deps.openExternal);

        window.onClosed(() => {
          if (mainWindow === window) {
            mainWindow = null;
          }
          if (!suppressQuitOnWindowClose) {
            requestQuit();
          }
        });

        let revealed = false;
        const revealMainWindow = (): void => {
          if (revealed || isShuttingDown() || failingStartup) {
            return;
          }
          revealed = true;
          mainWindowRevealed = true;
          if (!window.isDestroyed()) {
            window.show();
          }
          closeLoadingWindow();
        };

        window.onceReadyToShow(revealMainWindow);
        window.onceDidFinishLoad(revealMainWindow);

        await window.loadURL(`${appOrigin}/`);
      } catch (error: unknown) {
        if (isShuttingDown() || failingStartup) {
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        await failStartup({
          title: "pb-tokei failed to start",
          message,
          detail: log !== null ? `Log file: ${log.filePath}` : "",
        });
      }
    },

    handleSecondInstance(): void {
      const target =
        mainWindow !== null &&
        !mainWindow.isDestroyed() &&
        (mainWindowRevealed || loadingWindow === null)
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
    },

    handleWindowAllClosed(): void {
      if (!suppressQuitOnWindowClose) {
        requestQuit();
      }
    },

    handleBeforeQuit(): boolean {
      if (shutdownCompleted) {
        return false;
      }
      void shutdownAndQuit(0);
      return true;
    },

    handleSignal(): void {
      requestQuit();
    },
  };
}

export function initializeDesktopApp(deps: DesktopLifecycleDeps): DesktopInitResult {
  const parsedArgs = parseDesktopArgs(deps.argv, deps.cwd);
  if (parsedArgs.kind === "error") {
    deps.writeStderr(`${parsedArgs.message}\n`);
    deps.exit(1);
    return { kind: "invalid_args" };
  }

  const port = deps.port ?? DEFAULT_DESKTOP_PORT;
  const appOrigin = deps.appOrigin ?? APP_ORIGIN;

  if (!deps.requestSingleInstanceLock()) {
    const done = deps
      .checkSecondInstanceDb({
        requestedDbPath: parsedArgs.dbPath,
        port,
      })
      .then((action) => {
        if (action.kind === "warn_and_exit") {
          deps.writeStderr(`${action.message}\n`);
          deps.exit(1);
          return;
        }
        deps.exit(0);
      })
      .catch(() => {
        deps.exit(1);
      });
    return { kind: "second_instance", done };
  }

  const controller = createDesktopController({
    deps,
    dbPath: parsedArgs.dbPath,
    port,
    appOrigin,
  });
  return { kind: "primary", controller };
}
