import { APP_ORIGIN, DEFAULT_DESKTOP_PORT, parseDesktopArgs } from "./cli.js";
import type { FootageToolName } from "./footageTools.js";
import type { JobsCheckResult } from "./jobs.js";
import { loadingWindowDataUrl } from "./loading.js";
import type { LogSink } from "./log.js";
import type { PortCheckResult } from "./port.js";
import type { BackendCrashChoice, ConfirmDialogContent, QuitDialogChoice } from "./quitDialogs.js";
import { QuitFlowController } from "./quitFlow.js";
import type { QuitAnswer, QuitStatus } from "./quitStatus.js";
import { decideNavigation } from "./security.js";
import type { SecondInstanceAction, SecondInstanceDbOptions } from "./singleInstance.js";
import {
  classifySupervisorError,
  formatStartupDialog,
  formatUnexpectedExitDialog,
  frontEndCheckToStartupFailure,
  type BackendKind,
  type FrontEndCheckResult,
  type StartupDialogContent,
} from "./startup.js";
import { BackendSupervisorError } from "./supervisor.js";

export type { BackendCrashChoice } from "./quitDialogs.js";

export interface ManagedWindow {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
  close(): void;
  destroy(): void;
  loadURL(url: string): Promise<void>;
  onClosed(handler: () => void): void;
}

export interface ManagedMainWindow extends ManagedWindow {
  onceReadyToShow(handler: () => void): void;
  onceDidFinishLoad(handler: () => void): void;
  onNavigation(handler: (url: string) => boolean): void;
  onWindowOpen(handler: (url: string) => void): void;
  onClose(handler: (event: { preventDefault(): void }) => void): void;
  onWillPreventUnload(handler: () => void): void;
  onSessionEnd(handler: () => void): void;
  reload(): void;
  sendQuitStatus(status: QuitStatus | null): void;
  readSaveFailureReason(): Promise<string | null>;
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

export interface ManagedBackend {
  readonly backendKind?: BackendKind;
  readonly checkFrontEndFresh: () => Promise<FrontEndCheckResult>;
  readonly createSupervisor: (options: CreateSupervisorOptions) => ManagedSupervisor;
}

export interface DesktopLifecycleDeps {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly port?: number;
  readonly appOrigin?: string;
  readonly quitSaveWaitTimeoutMs?: number;
  readonly quitRetryIntervalMs?: number;
  readonly requestSingleInstanceLock: () => boolean;
  readonly checkSecondInstanceDb: (
    options: SecondInstanceDbOptions,
  ) => Promise<SecondInstanceAction>;
  readonly denyAllPermissions: () => void;
  readonly checkPortFree: (port: number) => Promise<PortCheckResult>;
  readonly prepareBackend: () => Promise<
    | {
        readonly kind: "ready";
        readonly backend: ManagedBackend;
        readonly missingFootageTools?: readonly FootageToolName[];
      }
    | { readonly kind: "error"; readonly dialog: StartupDialogContent }
  >;
  readonly onMissingFootageTools?: (missing: readonly FootageToolName[]) => void;
  readonly createLoadingWindow: () => ManagedWindow;
  readonly createMainWindow: () => ManagedMainWindow;
  readonly createLog: () => LogSink;
  readonly fetchActiveJobs: (port: number) => Promise<JobsCheckResult>;
  readonly setJobsPaused: (port: number, paused: boolean) => Promise<JobsCheckResult>;
  readonly confirmQuitDialog: (
    content: ConfirmDialogContent,
    signal: AbortSignal,
  ) => Promise<QuitDialogChoice>;
  readonly confirmBackendCrash: (
    content: StartupDialogContent,
    signal: AbortSignal,
  ) => Promise<BackendCrashChoice>;
  readonly waitForPendingPageRequests: () => Promise<void>;
  readonly openExternal: (url: string) => void;
  readonly showErrorBox: (content: StartupDialogContent) => void;
  readonly writeStderr: (text: string) => void;
  readonly exit: (code: number) => void;
}

export interface DesktopController {
  onReady(): Promise<void>;
  handleSecondInstance(): void;
  handleWindowAllClosed(): void;
  handleBeforeQuit(): boolean;
  handleQuitAnswer(answer: QuitAnswer): void;
  handleSignal(): void;
  handleSystemShutdown(): void;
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

type BackendState = "idle" | "starting" | "running" | "crashed" | "restarting";

interface BackendCrash {
  readonly dialog: StartupDialogContent;
  readonly backend: ManagedBackend;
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

function formatSupervisorStartError(
  error: unknown,
  logFilePath: string,
  backendKind?: BackendKind,
): StartupDialogContent {
  if (error instanceof BackendSupervisorError) {
    return formatStartupDialog(classifySupervisorError(error.detail, logFilePath, backendKind));
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    title: "pb-tokei server failed to start",
    message,
    detail: `Log file: ${logFilePath}`,
  };
}

function createDesktopController(context: ControllerContext): DesktopController {
  const { deps, dbPath, port, appOrigin } = context;

  let loadingWindow: ManagedWindow | null = null;
  let mainWindow: ManagedMainWindow | null = null;
  let mainWindowRevealed = false;
  let supervisor: ManagedSupervisor | null = null;
  let log: LogSink | null = null;
  let backendState: BackendState = "idle";
  let failingStartup = false;
  let handlingCrash = false;
  let pendingCrash: BackendCrash | null = null;
  let crashDialogAbortController: AbortController | null = null;

  const closeLoadingWindow = (): void => {
    const win = loadingWindow;
    loadingWindow = null;
    if (win !== null && !win.isDestroyed()) {
      win.close();
    }
  };

  const destroyMainWindow = (): void => {
    const win = mainWindow;
    mainWindow = null;
    mainWindowRevealed = false;
    if (win !== null && !win.isDestroyed()) {
      win.destroy();
    }
  };

  const focusOpenWindow = (): void => {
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
  };

  const quitFlow = new QuitFlowController({
    getMainWindow: () => mainWindow,
    closeLoadingWindow,
    isBackendRunning: () => backendState === "running",
    focusWindow: focusOpenWindow,
    setJobsPaused: (paused) => deps.setJobsPaused(port, paused),
    fetchActiveJobs: () => deps.fetchActiveJobs(port),
    confirmQuitWithJobs: (content, signal) => deps.confirmQuitDialog(content, signal),
    confirmQuitWithUnsaved: (content, signal) => deps.confirmQuitDialog(content, signal),
    waitForPendingPageRequests: () => deps.waitForPendingPageRequests(),
    stopSupervisor: async () => {
      const current = supervisor;
      if (current !== null) {
        await current.stop();
      }
    },
    closeLog: () => {
      const current = log;
      log = null;
      current?.close();
    },
    exit: (code) => {
      deps.exit(code);
    },
    onReturnedToIdle: () => {
      if (pendingCrash !== null && !failingStartup && !handlingCrash) {
        const crash = pendingCrash;
        pendingCrash = null;
        void handleUnexpectedBackendExit(crash);
      }
    },
    retryIntervalMs: deps.quitRetryIntervalMs,
    saveWaitTimeoutMs: deps.quitSaveWaitTimeoutMs,
  });

  const isShuttingDown = (): boolean => quitFlow.isQuitting();

  const failStartup = async (content: StartupDialogContent): Promise<void> => {
    if (
      failingStartup ||
      quitFlow.phase.kind === "stopping_backend" ||
      quitFlow.phase.kind === "exited"
    ) {
      return;
    }
    failingStartup = true;
    crashDialogAbortController?.abort();
    closeLoadingWindow();
    destroyMainWindow();
    deps.showErrorBox(content);
    await quitFlow.forceQuit(1);
  };

  const createManagedSupervisor = (
    backend: ManagedBackend,
    backendLog: LogSink,
  ): ManagedSupervisor => {
    const created = backend.createSupervisor({
      port,
      dbPath,
      logSink: backendLog,
      onUnexpectedExit: (exitCode, signal) => {
        if (supervisor !== created || failingStartup) {
          return;
        }
        const phase = quitFlow.phase.kind;
        if (phase === "stopping_backend" || phase === "exited") {
          return;
        }
        backendState = "crashed";
        const crash = {
          backend,
          dialog: formatUnexpectedExitDialog({
            exitCode,
            signal,
            stderrTail: created.stderrTail(),
            logFilePath: backendLog.filePath,
          }),
        };
        if (quitFlow.isQuitting()) {
          pendingCrash = crash;
          return;
        }
        void handleUnexpectedBackendExit(crash);
      },
    });
    return created;
  };

  const handleUnexpectedBackendExit = async ({ dialog, backend }: BackendCrash): Promise<void> => {
    if (handlingCrash || failingStartup || quitFlow.isQuitting()) {
      return;
    }

    if (mainWindow === null || mainWindow.isDestroyed()) {
      await failStartup(dialog);
      return;
    }

    handlingCrash = true;
    let dialogContent = dialog;

    const deferCrashIfQuitIsReversible = (): boolean => {
      if (!quitFlow.isQuitting()) {
        return false;
      }
      const phase = quitFlow.phase.kind;
      if (phase !== "stopping_backend" && phase !== "exited") {
        pendingCrash = { dialog: dialogContent, backend };
      }
      return true;
    };

    try {
      while (true) {
        if (failingStartup || deferCrashIfQuitIsReversible()) {
          return;
        }

        const abortController = new AbortController();
        crashDialogAbortController = abortController;
        let choice: BackendCrashChoice;
        try {
          choice = await deps.confirmBackendCrash(dialogContent, abortController.signal);
        } catch {
          if (failingStartup || deferCrashIfQuitIsReversible()) {
            return;
          }
          choice = "quit";
        } finally {
          if (crashDialogAbortController === abortController) {
            crashDialogAbortController = null;
          }
        }

        if (failingStartup || deferCrashIfQuitIsReversible()) {
          return;
        }

        if (choice === "quit") {
          await quitFlow.forceQuit(1);
          return;
        }

        const activeLog = log ?? deps.createLog();
        log = activeLog;
        backendState = "restarting";
        const restartedSupervisor = createManagedSupervisor(backend, activeLog);
        supervisor = restartedSupervisor;

        try {
          await restartedSupervisor.start();
        } catch (error: unknown) {
          backendState = "crashed";
          const phase = quitFlow.phase.kind;
          if (failingStartup || phase === "stopping_backend" || phase === "exited") {
            return;
          }
          const failureDialog = formatSupervisorStartError(
            error,
            activeLog.filePath,
            backend.backendKind,
          );
          if (quitFlow.isQuitting()) {
            pendingCrash = { dialog: failureDialog, backend };
            return;
          }
          dialogContent = failureDialog;
          continue;
        }

        backendState = "running";
        if (failingStartup || quitFlow.isQuitting()) {
          return;
        }

        if (mainWindow !== null && !mainWindow.isDestroyed()) {
          if (mainWindowRevealed) {
            mainWindow.reload();
          } else {
            void mainWindow.loadURL(`${appOrigin}/`).catch(() => {});
          }
        }
        return;
      }
    } finally {
      handlingCrash = false;
    }
  };

  const controller: DesktopController = {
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
            if (!failingStartup && !quitFlow.isQuitting()) {
              void quitFlow.requestQuit("interactive");
            }
          }
        });

        await splash.loadURL(loadingWindowDataUrl());
        if (isShuttingDown()) {
          return;
        }

        const prepared = await deps.prepareBackend();
        if (isShuttingDown()) {
          return;
        }
        if (prepared.kind === "error") {
          await failStartup(prepared.dialog);
          return;
        }
        const { backend, missingFootageTools } = prepared;

        const backendLog = deps.createLog();
        log = backendLog;

        const frontEndStatus = await backend.checkFrontEndFresh();
        if (isShuttingDown()) {
          return;
        }
        if (frontEndStatus.kind !== "ok") {
          await failStartup(
            formatStartupDialog(frontEndCheckToStartupFailure(frontEndStatus, backendLog.filePath)),
          );
          return;
        }

        const backendSupervisor = createManagedSupervisor(backend, backendLog);
        supervisor = backendSupervisor;
        backendState = "starting";

        try {
          await backendSupervisor.start();
        } catch (error: unknown) {
          if (isShuttingDown() || failingStartup) {
            return;
          }
          backendState = "idle";
          await failStartup(
            formatSupervisorStartError(error, backendLog.filePath, backend.backendKind),
          );
          return;
        }

        if (isShuttingDown() || failingStartup) {
          return;
        }

        backendState = "running";

        const window = deps.createMainWindow();
        mainWindow = window;
        mainWindowRevealed = false;

        attachMainWindowSecurity(window, appOrigin, deps.openExternal);

        window.onClose((event) => {
          if (quitFlow.shouldPreventMainWindowClose()) {
            event.preventDefault();
            void quitFlow.requestQuit("interactive");
          }
        });

        window.onWillPreventUnload(() => {
          quitFlow.handleWillPreventUnload();
        });

        window.onSessionEnd(() => {
          controller.handleSystemShutdown();
        });

        window.onClosed(() => {
          if (mainWindow === window) {
            mainWindow = null;
            mainWindowRevealed = false;
          }
          quitFlow.handleMainWindowClosed();
          if (!failingStartup && !quitFlow.isQuitting()) {
            void quitFlow.requestQuit("interactive");
          }
        });

        let revealed = false;
        const revealMainWindow = (): void => {
          const windowStaysOpen = quitFlow.shouldPreventMainWindowClose();
          if (revealed || !windowStaysOpen || failingStartup) {
            return;
          }
          revealed = true;
          mainWindowRevealed = true;
          if (!window.isDestroyed()) {
            window.show();
          }
          closeLoadingWindow();
          if (missingFootageTools !== undefined && missingFootageTools.length > 0) {
            deps.onMissingFootageTools?.(missingFootageTools);
          }
        };

        window.onceReadyToShow(revealMainWindow);
        window.onceDidFinishLoad(revealMainWindow);

        await window.loadURL(`${appOrigin}/`);
      } catch (error: unknown) {
        if (isShuttingDown() || failingStartup || handlingCrash || backendState === "crashed") {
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
      focusOpenWindow();
    },

    handleWindowAllClosed(): void {
      if (!failingStartup && !quitFlow.isQuitting()) {
        void quitFlow.requestQuit("interactive");
      }
    },

    handleBeforeQuit(): boolean {
      return quitFlow.handleBeforeQuit();
    },

    handleQuitAnswer(answer: QuitAnswer): void {
      quitFlow.handleQuitAnswer(answer);
    },

    handleSignal(): void {
      crashDialogAbortController?.abort();
      void quitFlow.requestQuit("shutdown");
    },

    handleSystemShutdown(): void {
      crashDialogAbortController?.abort();
      void quitFlow.requestQuit("shutdown");
    },
  };

  return controller;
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
