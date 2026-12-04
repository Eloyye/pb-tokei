import { describe, expect, it, vi } from "vitest";
import {
  initializeDesktopApp,
  type BackendCrashChoice,
  type CreateSupervisorOptions,
  type DesktopController,
  type DesktopLifecycleDeps,
  type ManagedBackend,
  type ManagedMainWindow,
  type ManagedSupervisor,
  type ManagedWindow,
} from "./appLifecycle.js";
import { APP_ORIGIN, DEFAULT_DESKTOP_PORT } from "./cli.js";
import type { FootageToolName } from "./footageTools.js";
import type { JobsCheckResult } from "./jobs.js";
import { loadingWindowDataUrl } from "./loading.js";
import type { LogSink } from "./log.js";
import type { PortCheckResult } from "./port.js";
import type { ConfirmDialogContent, QuitDialogChoice } from "./quitDialogs.js";
import type { SecondInstanceAction, SecondInstanceDbOptions } from "./singleInstance.js";
import type { BackendKind, FrontEndCheckResult, StartupDialogContent } from "./startup.js";
import { BackendSupervisorError } from "./supervisor.js";

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolveFn: ((value: T) => void) | undefined;
  let rejectFn: ((error: unknown) => void) | undefined;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return {
    promise,
    resolve: (value: T) => resolveFn?.(value),
    reject: (error: unknown) => rejectFn?.(error),
  };
}

class FakeWindow implements ManagedMainWindow {
  readonly name: string;
  readonly loadedUrls: string[] = [];
  destroyed = false;
  minimized = false;
  showCount = 0;
  focusCount = 0;
  restoreCount = 0;
  closeCount = 0;
  destroyCount = 0;
  reloadCount = 0;
  blockedUnloadAttempts = 0;
  saveFailureReason: string | null = null;

  private readonly closeHandlers: Array<(event: { preventDefault(): void }) => void> = [];
  private readonly closedHandlers: Array<() => void> = [];
  private readonly willPreventUnloadHandlers: Array<() => void> = [];
  private readonly sessionEndHandlers: Array<() => void> = [];
  private readonly readyToShowHandlers: Array<() => void> = [];
  private readonly didFinishLoadHandlers: Array<() => void> = [];
  private readonly navigationHandlers: Array<(url: string) => boolean> = [];
  private readonly windowOpenHandlers: Array<(url: string) => void> = [];
  private readonly onLoadUrl: (url: string, win: FakeWindow) => Promise<void>;
  private readonly onEvent: (event: string) => void;
  private readonly onAfterClose: () => void;

  constructor(options: {
    readonly name: string;
    readonly onEvent: (event: string) => void;
    readonly onAfterClose: () => void;
    readonly onLoadUrl?: (url: string, win: FakeWindow) => Promise<void>;
  }) {
    this.name = options.name;
    this.onEvent = options.onEvent;
    this.onAfterClose = options.onAfterClose;
    this.onLoadUrl = options.onLoadUrl ?? (() => Promise.resolve());
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  isMinimized(): boolean {
    return this.minimized;
  }

  restore(): void {
    this.minimized = false;
    this.restoreCount += 1;
    this.onEvent(`${this.name}.restore`);
  }

  show(): void {
    this.showCount += 1;
    this.onEvent(`${this.name}.show`);
  }

  focus(): void {
    this.focusCount += 1;
    this.onEvent(`${this.name}.focus`);
  }

  close(): void {
    if (this.destroyed) {
      return;
    }
    let prevented = false;
    const event = {
      preventDefault: () => {
        prevented = true;
      },
    };
    for (const handler of this.closeHandlers) {
      handler(event);
    }
    if (prevented) {
      return;
    }
    if (this.blockedUnloadAttempts > 0) {
      this.blockedUnloadAttempts -= 1;
      for (const handler of this.willPreventUnloadHandlers) {
        handler();
      }
      return;
    }
    this.closeCount += 1;
    this.destroyed = true;
    this.onEvent(`${this.name}.close`);
    for (const handler of this.closedHandlers) {
      handler();
    }
    this.onAfterClose();
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyCount += 1;
    this.destroyed = true;
    this.onEvent(`${this.name}.destroy`);
    for (const handler of this.closedHandlers) {
      handler();
    }
    this.onAfterClose();
  }

  reload(): void {
    this.reloadCount += 1;
    this.onEvent(`${this.name}.reload`);
  }

  readSaveFailureReason(): Promise<string | null> {
    this.onEvent(`${this.name}.readSaveFailureReason`);
    return Promise.resolve(this.saveFailureReason);
  }

  loadURL(url: string): Promise<void> {
    this.loadedUrls.push(url);
    this.onEvent(`${this.name}.loadURL`);
    return this.onLoadUrl(url, this);
  }

  onClose(handler: (event: { preventDefault(): void }) => void): void {
    this.closeHandlers.push(handler);
  }

  onClosed(handler: () => void): void {
    this.closedHandlers.push(handler);
  }

  onWillPreventUnload(handler: () => void): void {
    this.willPreventUnloadHandlers.push(handler);
  }

  onSessionEnd(handler: () => void): void {
    this.sessionEndHandlers.push(handler);
  }

  onceReadyToShow(handler: () => void): void {
    this.readyToShowHandlers.push(handler);
  }

  onceDidFinishLoad(handler: () => void): void {
    this.didFinishLoadHandlers.push(handler);
  }

  onNavigation(handler: (url: string) => boolean): void {
    this.navigationHandlers.push(handler);
  }

  onWindowOpen(handler: (url: string) => void): void {
    this.windowOpenHandlers.push(handler);
  }

  emitReadyToShow(): void {
    const handlers = this.readyToShowHandlers.splice(0);
    for (const handler of handlers) {
      handler();
    }
  }

  emitDidFinishLoad(): void {
    const handlers = this.didFinishLoadHandlers.splice(0);
    for (const handler of handlers) {
      handler();
    }
  }

  emitSessionEnd(): void {
    for (const handler of this.sessionEndHandlers) {
      handler();
    }
  }

  triggerNavigation(url: string): boolean {
    return this.navigationHandlers.every((handler) => handler(url));
  }

  triggerWindowOpen(url: string): void {
    for (const handler of this.windowOpenHandlers) {
      handler(url);
    }
  }
}

interface SupervisorRecord {
  readonly index: number;
  readonly options: CreateSupervisorOptions;
  startCalls: number;
  stopCalls: number;
}

interface HarnessOptions {
  readonly argv?: readonly string[];
  readonly cwd?: string;
  readonly gotLock?: boolean;
  readonly quitSaveWaitTimeoutMs?: number;
  readonly quitRetryIntervalMs?: number;
  readonly checkSecondInstanceDb?: (
    options: SecondInstanceDbOptions,
  ) => Promise<SecondInstanceAction>;
  readonly checkPortFree?: (port: number) => Promise<PortCheckResult>;
  readonly checkBackendPrerequisites?: () => Promise<StartupDialogContent | null>;
  readonly backendKind?: BackendKind;
  readonly missingFootageTools?: readonly FootageToolName[];
  readonly onMissingFootageTools?: (missing: readonly FootageToolName[]) => void;
  readonly checkFrontEndFresh?: () => Promise<FrontEndCheckResult>;
  readonly onLoadingLoadUrl?: (url: string, win: FakeWindow) => Promise<void>;
  readonly onMainLoadUrl?: (url: string, win: FakeWindow) => Promise<void>;
  readonly startSupervisor?: (index: number) => Promise<void>;
  readonly stopSupervisor?: (index: number) => Promise<void>;
  readonly fetchActiveJobs?: (port: number) => Promise<JobsCheckResult>;
  readonly confirmQuitDialog?: (
    content: ConfirmDialogContent,
    signal: AbortSignal,
  ) => Promise<QuitDialogChoice>;
  readonly confirmBackendCrash?: (
    content: StartupDialogContent,
    signal: AbortSignal,
  ) => Promise<BackendCrashChoice>;
  readonly waitForPendingPageRequests?: () => Promise<void>;
  readonly stderrTail?: () => readonly string[];
}

function createHarness(options: HarnessOptions = {}) {
  const events: string[] = [];
  const errorDialogs: StartupDialogContent[] = [];
  const quitDialogs: ConfirmDialogContent[] = [];
  const crashDialogs: StartupDialogContent[] = [];
  const externalUrls: string[] = [];
  const stderrChunks: string[] = [];
  const exitCodes: number[] = [];
  const openWindows = new Set<FakeWindow>();
  const supervisors: SupervisorRecord[] = [];
  const exitDeferred = createDeferred<number>();

  let controllerRef: DesktopController | null = null;
  let loadingWindow: FakeWindow | null = null;
  let mainWindow: FakeWindow | null = null;
  let supervisorStartCalls = 0;
  let supervisorStopCalls = 0;
  let frontEndCheckCalls = 0;
  let fetchJobsCalls = 0;
  let waitPageRequestsCalls = 0;
  let logCloseCalls = 0;
  let stderrLines: readonly string[] = [];

  const log: LogSink = {
    filePath: "/tmp/pb-tokei/backend.log",
    writeStdout: () => {},
    writeStderr: () => {},
    stderrTail: () => (options.stderrTail ? options.stderrTail() : stderrLines),
    close: () => {
      logCloseCalls += 1;
      events.push("log.close");
    },
  };

  const notifyAfterClose = (win: FakeWindow): void => {
    openWindows.delete(win);
    if (openWindows.size === 0) {
      controllerRef?.handleWindowAllClosed();
    }
  };

  const backend: ManagedBackend = {
    backendKind: options.backendKind,
    checkFrontEndFresh: async () => {
      frontEndCheckCalls += 1;
      events.push("checkFrontEndFresh");
      if (options.checkFrontEndFresh) {
        return options.checkFrontEndFresh();
      }
      return { kind: "ok" };
    },
    createSupervisor: (supervisorOptions): ManagedSupervisor => {
      const index = supervisors.length;
      const record: SupervisorRecord = {
        index,
        options: supervisorOptions,
        startCalls: 0,
        stopCalls: 0,
      };
      supervisors.push(record);
      events.push("createSupervisor");
      return {
        start: () => {
          record.startCalls += 1;
          supervisorStartCalls += 1;
          events.push("supervisor.start");
          if (options.startSupervisor) {
            return options.startSupervisor(index);
          }
          return Promise.resolve();
        },
        stop: () => {
          record.stopCalls += 1;
          supervisorStopCalls += 1;
          events.push("supervisor.stop");
          if (options.stopSupervisor) {
            return options.stopSupervisor(index);
          }
          return Promise.resolve();
        },
        stderrTail: () => (options.stderrTail ? options.stderrTail() : stderrLines),
      };
    },
  };

  const deps: DesktopLifecycleDeps = {
    argv: options.argv ?? ["electron", "."],
    cwd: options.cwd ?? "/tmp/pb-tokei-work",
    quitSaveWaitTimeoutMs: options.quitSaveWaitTimeoutMs,
    quitRetryIntervalMs: options.quitRetryIntervalMs,
    requestSingleInstanceLock: () => options.gotLock ?? true,
    checkSecondInstanceDb:
      options.checkSecondInstanceDb ?? (() => Promise.resolve({ kind: "focus_only" })),
    denyAllPermissions: () => {
      events.push("denyAllPermissions");
    },
    checkPortFree: async (port) => {
      events.push(`checkPortFree:${port}`);
      if (options.checkPortFree) {
        return options.checkPortFree(port);
      }
      return { available: true };
    },
    prepareBackend: async () => {
      events.push("prepareBackend");
      const dialog = (await options.checkBackendPrerequisites?.()) ?? null;
      return dialog === null
        ? {
            kind: "ready",
            backend,
            ...(options.missingFootageTools !== undefined
              ? { missingFootageTools: options.missingFootageTools }
              : {}),
          }
        : { kind: "error", dialog };
    },
    onMissingFootageTools: options.onMissingFootageTools,
    createLoadingWindow: (): ManagedWindow => {
      events.push("createLoadingWindow");
      const win = new FakeWindow({
        name: "loadingWindow",
        onEvent: (event) => events.push(event),
        onAfterClose: () => notifyAfterClose(win),
        onLoadUrl: options.onLoadingLoadUrl,
      });
      loadingWindow = win;
      openWindows.add(win);
      return win;
    },
    createMainWindow: (): ManagedMainWindow => {
      events.push("createMainWindow");
      const win = new FakeWindow({
        name: "mainWindow",
        onEvent: (event) => events.push(event),
        onAfterClose: () => notifyAfterClose(win),
        onLoadUrl:
          options.onMainLoadUrl ??
          ((_url, windowInstance) => {
            windowInstance.emitReadyToShow();
            windowInstance.emitDidFinishLoad();
            return Promise.resolve();
          }),
      });
      mainWindow = win;
      openWindows.add(win);
      return win;
    },
    createLog: () => {
      events.push("createLog");
      return log;
    },
    fetchActiveJobs: async (port) => {
      fetchJobsCalls += 1;
      events.push(`fetchActiveJobs:${port}`);
      if (options.fetchActiveJobs) {
        return options.fetchActiveJobs(port);
      }
      return { kind: "ok", jobs: [], matchNames: new Map() };
    },
    confirmQuitDialog: async (content, signal) => {
      quitDialogs.push(content);
      events.push("confirmQuitDialog");
      if (options.confirmQuitDialog) {
        return options.confirmQuitDialog(content, signal);
      }
      return "quit_anyway";
    },
    confirmBackendCrash: async (content, signal) => {
      crashDialogs.push(content);
      events.push("confirmBackendCrash");
      if (options.confirmBackendCrash) {
        return options.confirmBackendCrash(content, signal);
      }
      return "quit";
    },
    waitForPendingPageRequests: async () => {
      waitPageRequestsCalls += 1;
      events.push("waitForPendingPageRequests");
      if (options.waitForPendingPageRequests) {
        await options.waitForPendingPageRequests();
      }
    },
    openExternal: (url) => {
      externalUrls.push(url);
      events.push(`openExternal:${url}`);
    },
    showErrorBox: (content) => {
      errorDialogs.push(content);
      events.push("showErrorBox");
    },
    writeStderr: (text) => {
      stderrChunks.push(text);
    },
    exit: (code) => {
      exitCodes.push(code);
      events.push(`exit:${code}`);
      exitDeferred.resolve(code);
    },
  };

  const init = initializeDesktopApp(deps);
  if (init.kind === "primary") {
    controllerRef = init.controller;
  }

  return {
    init,
    getController: (): DesktopController => {
      if (init.kind !== "primary") {
        throw new Error(`Expected primary init result, got ${init.kind}`);
      }
      return init.controller;
    },
    events,
    errorDialogs,
    quitDialogs,
    crashDialogs,
    externalUrls,
    stderrChunks,
    exitCodes,
    supervisors,
    waitForExit: () => exitDeferred.promise,
    getLoadingWindow: () => loadingWindow,
    getMainWindow: () => mainWindow,
    getSupervisorOptions: () => supervisors[supervisors.length - 1]?.options ?? null,
    getSupervisorStartCalls: () => supervisorStartCalls,
    getSupervisorStopCalls: () => supervisorStopCalls,
    getFrontEndCheckCalls: () => frontEndCheckCalls,
    getFetchJobsCalls: () => fetchJobsCalls,
    getWaitPageRequestsCalls: () => waitPageRequestsCalls,
    getLogCloseCalls: () => logCloseCalls,
    setStderrLines: (lines: readonly string[]) => {
      stderrLines = lines;
    },
  };
}

describe("initializeDesktopApp and desktop lifecycle", () => {
  it("runs happy-path startup in order and reveals the main window once", async () => {
    const harness = createHarness({
      argv: ["electron", ".", "--db", "/tmp/season.duckdb"],
    });
    const controller = harness.getController();

    await controller.onReady();

    expect(harness.events).toEqual([
      "denyAllPermissions",
      `checkPortFree:${DEFAULT_DESKTOP_PORT}`,
      "createLoadingWindow",
      "loadingWindow.loadURL",
      "prepareBackend",
      "createLog",
      "checkFrontEndFresh",
      "createSupervisor",
      "supervisor.start",
      "createMainWindow",
      "mainWindow.loadURL",
      "mainWindow.show",
      "loadingWindow.close",
    ]);
    expect(harness.getLoadingWindow()?.loadedUrls).toEqual([loadingWindowDataUrl()]);
    expect(harness.getMainWindow()?.loadedUrls).toEqual([`${APP_ORIGIN}/`]);
    expect(harness.getMainWindow()?.showCount).toBe(1);
    expect(harness.getLoadingWindow()?.closeCount).toBe(1);
    expect(harness.getSupervisorOptions()?.dbPath).toBe("/tmp/season.duckdb");
    expect(harness.errorDialogs).toEqual([]);
    expect(harness.exitCodes).toEqual([]);
  });

  it("shows port-in-use dialog and exits 1 without checking front end or starting supervisor", async () => {
    const harness = createHarness({
      checkPortFree: () => Promise.resolve({ available: false }),
    });
    const controller = harness.getController();

    await controller.onReady();

    expect(harness.errorDialogs).toHaveLength(1);
    expect(harness.errorDialogs[0]?.message).toContain(`Port ${DEFAULT_DESKTOP_PORT} is in use`);
    expect(harness.exitCodes).toEqual([1]);
    expect(harness.getFrontEndCheckCalls()).toBe(0);
    expect(harness.getSupervisorStartCalls()).toBe(0);
    expect(harness.getLoadingWindow()).toBeNull();
  });

  it("shows the splash while checking prerequisites and presents a startup error", async () => {
    const checking = createDeferred();
    const prerequisites = createDeferred<StartupDialogContent>();
    const harness = createHarness({
      checkBackendPrerequisites: () => {
        checking.resolve();
        return prerequisites.promise;
      },
    });
    const startup = harness.getController().onReady();

    await checking.promise;

    expect(harness.getLoadingWindow()?.loadedUrls).toEqual([loadingWindowDataUrl()]);
    expect(harness.getLoadingWindow()?.destroyed).toBe(false);

    const dialog = { title: "Prerequisites missing", message: "Install uv.", detail: "" };
    prerequisites.resolve(dialog);
    await startup;

    expect(harness.getLoadingWindow()?.destroyed).toBe(true);
    expect(harness.errorDialogs).toEqual([dialog]);
    expect(harness.getFrontEndCheckCalls()).toBe(0);
    expect(harness.getSupervisorStartCalls()).toBe(0);
    expect(harness.exitCodes).toEqual([1]);
  });

  it("does not start the backend when the splash closes during prerequisite checks", async () => {
    const checking = createDeferred();
    const prerequisites = createDeferred<null>();
    const harness = createHarness({
      checkBackendPrerequisites: () => {
        checking.resolve();
        return prerequisites.promise;
      },
    });
    const startup = harness.getController().onReady();
    await checking.promise;

    harness.getLoadingWindow()?.close();
    expect(await harness.waitForExit()).toBe(0);
    prerequisites.resolve(null);
    await startup;

    expect(harness.getFrontEndCheckCalls()).toBe(0);
    expect(harness.getSupervisorStartCalls()).toBe(0);
    expect(harness.errorDialogs).toEqual([]);
  });

  it("closes splash, shows dev update dialog, and exits 1 when front end is stale", async () => {
    const harness = createHarness({
      checkFrontEndFresh: () =>
        Promise.resolve({
          kind: "frontend_stale",
          stderrTail: ["error: the built front end is stale"],
        }),
    });
    const controller = harness.getController();

    await controller.onReady();

    expect(harness.getLoadingWindow()?.destroyed).toBe(true);
    expect(harness.errorDialogs).toHaveLength(1);
    expect(harness.errorDialogs[0]?.message).toContain("uv run pb-tokei dev update");
    expect(harness.getSupervisorStartCalls()).toBe(0);
    expect(harness.getLogCloseCalls()).toBe(1);
    expect(harness.exitCodes).toEqual([1]);
  });

  it("closes splash, shows Install uv dialog, and exits 1 when supervisor fails with ENOENT", async () => {
    const harness = createHarness({
      startSupervisor: () =>
        Promise.reject(
          new BackendSupervisorError({
            kind: "spawn_failed",
            code: "ENOENT",
            message: "spawn uv ENOENT",
            stderrTail: [],
          }),
        ),
    });
    const controller = harness.getController();

    await controller.onReady();

    expect(harness.getLoadingWindow()?.destroyed).toBe(true);
    expect(harness.errorDialogs).toHaveLength(1);
    expect(harness.errorDialogs[0]?.title).toBe("uv is required");
    expect(harness.errorDialogs[0]?.message).toContain("Install uv");
    expect(harness.getSupervisorStopCalls()).toBe(1);
    expect(harness.getLogCloseCalls()).toBe(1);
    expect(harness.exitCodes).toEqual([1]);
  });

  it("does not race to quit with exit 0 when mainWindow.loadURL rejects", async () => {
    const harness = createHarness({
      onMainLoadUrl: () => Promise.reject(new Error("ERR_CONNECTION_REFUSED")),
    });
    const controller = harness.getController();

    await controller.onReady();

    expect(harness.getMainWindow()?.destroyed).toBe(true);
    expect(harness.getLoadingWindow()?.destroyed).toBe(true);
    expect(harness.errorDialogs).toHaveLength(1);
    expect(harness.errorDialogs[0]?.title).toBe("pb-tokei failed to start");
    expect(harness.errorDialogs[0]?.message).toContain("ERR_CONNECTION_REFUSED");
    expect(harness.errorDialogs[0]?.detail).toContain("Log file: /tmp/pb-tokei/backend.log");
    expect(harness.getSupervisorStopCalls()).toBe(1);
    expect(harness.getLogCloseCalls()).toBe(1);
    expect(harness.exitCodes).toEqual([1]);
  });

  it("runs jobs check, closes window, drains pending writes, and stops supervisor on window close", async () => {
    const harness = createHarness();
    const controller = harness.getController();

    await controller.onReady();
    harness.events.length = 0;

    harness.getMainWindow()?.close();
    const exitCode = await harness.waitForExit();

    expect(exitCode).toBe(0);
    expect(harness.events).toEqual([
      `fetchActiveJobs:${DEFAULT_DESKTOP_PORT}`,
      "mainWindow.close",
      "waitForPendingPageRequests",
      "supervisor.stop",
      "log.close",
      "exit:0",
    ]);
    expect(harness.exitCodes).toEqual([0]);
    expect(harness.getSupervisorStopCalls()).toBe(1);
    expect(harness.getLogCloseCalls()).toBe(1);
    expect(harness.errorDialogs).toEqual([]);
    expect(controller.handleBeforeQuit()).toBe(false);
  });

  it("shares the quit flow between Cmd+Q and window close including jobs confirm and cancel", async () => {
    const firstDialogShown = createDeferred<void>();
    const firstChoice = createDeferred<QuitDialogChoice>();
    let dialogCall = 0;
    const harness = createHarness({
      fetchActiveJobs: () =>
        Promise.resolve({
          kind: "ok",
          jobs: [
            {
              kind: "footage",
              matchId: "m-1",
              label: "Downloading footage",
              state: "running",
            },
          ],
          matchNames: new Map([["m-1", "A / B vs C / D"]]),
        }),
      confirmQuitDialog: () => {
        dialogCall += 1;
        if (dialogCall === 1) {
          firstDialogShown.resolve();
          return firstChoice.promise;
        }
        return Promise.resolve("quit_anyway");
      },
    });
    const controller = harness.getController();

    await controller.onReady();

    harness.getMainWindow()?.close();
    await firstDialogShown.promise;
    firstChoice.resolve("cancel");
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });

    expect(harness.quitDialogs).toHaveLength(1);
    expect(harness.quitDialogs[0]?.message).toBe("Downloading footage for A / B vs C / D…");
    expect(harness.getMainWindow()?.destroyed).toBe(false);
    expect(harness.getSupervisorStopCalls()).toBe(0);
    expect(harness.exitCodes).toEqual([]);

    expect(controller.handleBeforeQuit()).toBe(true);
    const exitCode = await harness.waitForExit();

    expect(exitCode).toBe(0);
    expect(harness.quitDialogs).toHaveLength(2);
    expect(harness.getMainWindow()?.destroyed).toBe(true);
    expect(harness.getWaitPageRequestsCalls()).toBe(1);
    expect(harness.getSupervisorStopCalls()).toBe(1);
    expect(harness.getLogCloseCalls()).toBe(1);
  });

  it("handles re-entrant before-quit by calling supervisor.stop() only once", async () => {
    const stopEntered = createDeferred<void>();
    const stopDeferred = createDeferred<void>();
    const harness = createHarness({
      stopSupervisor: () => {
        stopEntered.resolve();
        return stopDeferred.promise;
      },
    });
    const controller = harness.getController();

    await controller.onReady();

    expect(controller.handleBeforeQuit()).toBe(true);
    expect(controller.handleBeforeQuit()).toBe(true);
    await stopEntered.promise;
    expect(controller.handleBeforeQuit()).toBe(true);
    expect(harness.getSupervisorStopCalls()).toBe(1);
    expect(harness.exitCodes).toEqual([]);

    stopDeferred.resolve();
    const exitCode = await harness.waitForExit();

    expect(exitCode).toBe(0);
    expect(harness.getSupervisorStopCalls()).toBe(1);
    expect(harness.getLogCloseCalls()).toBe(1);
    expect(harness.exitCodes).toEqual([0]);
    expect(controller.handleBeforeQuit()).toBe(false);
  });

  it("skips dialogs on system shutdown while still waiting for pending saves", async () => {
    vi.useFakeTimers();
    try {
      const harness = createHarness({
        fetchActiveJobs: () =>
          Promise.resolve({
            kind: "ok",
            jobs: [
              {
                kind: "camera_motion",
                matchId: "m-1",
                label: "Camera motion",
                state: "running",
              },
            ],
            matchNames: new Map(),
          }),
      });
      const controller = harness.getController();

      await controller.onReady();
      const main = harness.getMainWindow();
      expect(main).not.toBeNull();
      if (main !== null) {
        main.blockedUnloadAttempts = 2;
      }

      controller.handleSystemShutdown();
      await vi.advanceTimersByTimeAsync(500);
      const exitCode = await harness.waitForExit();

      expect(exitCode).toBe(0);
      expect(harness.getFetchJobsCalls()).toBe(0);
      expect(harness.quitDialogs).toEqual([]);
      expect(main?.destroyed).toBe(true);
      expect(main?.destroyCount).toBe(0);
      expect(harness.getWaitPageRequestsCalls()).toBe(1);
      expect(harness.getSupervisorStopCalls()).toBe(1);
      expect(harness.getLogCloseCalls()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("routes Windows session-end through the non-interactive system shutdown path", async () => {
    const harness = createHarness({
      fetchActiveJobs: () =>
        Promise.resolve({
          kind: "ok",
          jobs: [
            {
              kind: "footage",
              matchId: "m-1",
              label: "Downloading footage",
              state: "running",
            },
          ],
          matchNames: new Map(),
        }),
    });
    const controller = harness.getController();

    await controller.onReady();
    harness.getMainWindow()?.emitSessionEnd();

    const exitCode = await harness.waitForExit();
    expect(exitCode).toBe(0);
    expect(harness.getFetchJobsCalls()).toBe(0);
    expect(harness.quitDialogs).toEqual([]);
    expect(harness.getSupervisorStopCalls()).toBe(1);
  });

  it("offers Restart server or Quit on unexpected backend exit and exits 1 on Quit", async () => {
    const harness = createHarness({
      confirmBackendCrash: () => Promise.resolve("quit"),
    });
    const controller = harness.getController();

    await controller.onReady();
    harness.setStderrLines(["Traceback (most recent call last):", "RuntimeError: duckdb crashed"]);

    harness.getSupervisorOptions()?.onUnexpectedExit(42, null);

    const exitCode = await harness.waitForExit();

    expect(exitCode).toBe(1);
    expect(harness.exitCodes).toEqual([1]);
    expect(harness.getMainWindow()?.destroyed).toBe(true);
    expect(harness.getMainWindow()?.destroyCount).toBe(1);
    expect(harness.crashDialogs).toHaveLength(1);
    expect(harness.crashDialogs[0]?.title).toBe("pb-tokei server stopped unexpectedly");
    expect(harness.crashDialogs[0]?.message).toContain("exit code 42");
    expect(harness.crashDialogs[0]?.detail).toContain("RuntimeError: duckdb crashed");
    expect(harness.crashDialogs[0]?.detail).toContain("Log file: /tmp/pb-tokei/backend.log");
    expect(harness.getSupervisorStopCalls()).toBe(1);
    expect(harness.getLogCloseCalls()).toBe(1);
  });

  it("restarts the backend, reloads the main window, and stops the new supervisor on subsequent quit", async () => {
    const harness = createHarness({
      confirmBackendCrash: () => Promise.resolve("restart"),
    });
    const controller = harness.getController();

    await controller.onReady();
    const main = harness.getMainWindow();
    expect(harness.supervisors).toHaveLength(1);

    harness.supervisors[0]?.options.onUnexpectedExit(137, "SIGKILL");
    await vi.waitFor(() => {
      expect(main?.reloadCount).toBe(1);
    });

    expect(harness.crashDialogs).toHaveLength(1);
    expect(harness.supervisors).toHaveLength(2);
    expect(harness.supervisors[1]?.startCalls).toBe(1);
    expect(harness.events.filter((event) => event === "prepareBackend")).toHaveLength(1);
    expect(main?.destroyed).toBe(false);
    expect(harness.exitCodes).toEqual([]);

    controller.handleBeforeQuit();
    const exitCode = await harness.waitForExit();

    expect(exitCode).toBe(0);
    expect(harness.supervisors[0]?.stopCalls).toBe(0);
    expect(harness.supervisors[1]?.stopCalls).toBe(1);
    expect(harness.getLogCloseCalls()).toBe(1);
  });

  it("re-prompts Restart server or Quit when restart fails and exits 1 on Quit", async () => {
    const choices: BackendCrashChoice[] = ["restart", "quit"];
    const harness = createHarness({
      startSupervisor: (index) => {
        if (index === 1) {
          return Promise.reject(
            new BackendSupervisorError({
              kind: "early_exit",
              exitCode: 1,
              signal: null,
              stderrTail: ["Address already in use"],
            }),
          );
        }
        return Promise.resolve();
      },
      confirmBackendCrash: () => Promise.resolve(choices.shift() ?? "quit"),
    });
    const controller = harness.getController();

    await controller.onReady();
    harness.supervisors[0]?.options.onUnexpectedExit(1, null);

    const exitCode = await harness.waitForExit();

    expect(exitCode).toBe(1);
    expect(harness.crashDialogs).toHaveLength(2);
    expect(harness.crashDialogs[0]?.title).toBe("pb-tokei server stopped unexpectedly");
    expect(harness.crashDialogs[1]?.title).toBe("pb-tokei server failed to start");
    expect(harness.crashDialogs[1]?.detail).toContain("Address already in use");
    expect(harness.getMainWindow()?.destroyed).toBe(true);
    expect(harness.getLogCloseCalls()).toBe(1);
  });

  it("surfaces a crash dialog if the backend dies during a quit that the user cancels", async () => {
    const quitDialogShown = createDeferred<void>();
    const confirmJobsDeferred = createDeferred<QuitDialogChoice>();
    const harness = createHarness({
      fetchActiveJobs: () =>
        Promise.resolve({
          kind: "ok",
          jobs: [
            {
              kind: "footage",
              matchId: "m-1",
              label: "Downloading footage",
              state: "running",
            },
          ],
          matchNames: new Map(),
        }),
      confirmQuitDialog: () => {
        quitDialogShown.resolve();
        return confirmJobsDeferred.promise;
      },
      confirmBackendCrash: () => Promise.resolve("quit"),
    });
    const controller = harness.getController();

    await controller.onReady();

    controller.handleBeforeQuit();
    await quitDialogShown.promise;
    expect(harness.quitDialogs).toHaveLength(1);

    harness.supervisors[0]?.options.onUnexpectedExit(9, null);
    expect(harness.crashDialogs).toEqual([]);

    confirmJobsDeferred.resolve("cancel");

    const exitCode = await harness.waitForExit();
    expect(exitCode).toBe(1);
    expect(harness.crashDialogs).toHaveLength(1);
    expect(harness.crashDialogs[0]?.message).toContain("exit code 9");
  });

  it("tracks restarted backend state accurately when a concurrent quit is cancelled", async () => {
    vi.useFakeTimers();
    try {
      const restartStarted = createDeferred<void>();
      const restartDeferred = createDeferred<void>();
      let confirmChoice: QuitDialogChoice = "cancel";
      const harness = createHarness({
        startSupervisor: (index) => {
          if (index === 1) {
            restartStarted.resolve();
            return restartDeferred.promise;
          }
          return Promise.resolve();
        },
        confirmBackendCrash: () => Promise.resolve("restart"),
        confirmQuitDialog: () => Promise.resolve(confirmChoice),
      });
      const controller = harness.getController();

      await controller.onReady();
      const main = harness.getMainWindow();
      expect(main).not.toBeNull();
      if (main !== null) {
        main.blockedUnloadAttempts = 100;
      }

      harness.supervisors[0]?.options.onUnexpectedExit(1, null);
      await restartStarted.promise;

      controller.handleBeforeQuit();
      await vi.advanceTimersByTimeAsync(250);

      restartDeferred.resolve();
      await vi.advanceTimersByTimeAsync(4_750);

      expect(harness.quitDialogs).toHaveLength(1);
      expect(harness.getFetchJobsCalls()).toBe(0);

      confirmChoice = "quit_anyway";
      if (main !== null) {
        main.blockedUnloadAttempts = 0;
      }
      controller.handleBeforeQuit();
      const exitCode = await harness.waitForExit();
      expect(exitCode).toBe(0);
      expect(harness.getFetchJobsCalls()).toBe(1);
      expect(harness.supervisors[1]?.stopCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-prompts the crash dialog if Restart server is picked during a quit that gets cancelled", async () => {
    vi.useFakeTimers();
    try {
      const firstCrashDialogShown = createDeferred<void>();
      const firstCrashChoice = createDeferred<BackendCrashChoice>();
      const secondCrashDialogShown = createDeferred<void>();
      let crashPromptCount = 0;
      const harness = createHarness({
        confirmBackendCrash: () => {
          crashPromptCount += 1;
          if (crashPromptCount === 1) {
            firstCrashDialogShown.resolve();
            return firstCrashChoice.promise;
          }
          secondCrashDialogShown.resolve();
          return Promise.resolve("restart");
        },
        confirmQuitDialog: () => Promise.resolve("cancel"),
      });
      const controller = harness.getController();

      await controller.onReady();
      const main = harness.getMainWindow();
      expect(main).not.toBeNull();
      if (main !== null) {
        main.blockedUnloadAttempts = 100;
      }

      harness.supervisors[0]?.options.onUnexpectedExit(7, null);
      await firstCrashDialogShown.promise;

      controller.handleBeforeQuit();
      await vi.advanceTimersByTimeAsync(250);

      firstCrashChoice.resolve("restart");
      await vi.advanceTimersByTimeAsync(0);
      expect(harness.supervisors).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(4_750);
      await secondCrashDialogShown.promise;

      await vi.waitFor(() => {
        expect(main?.reloadCount).toBe(1);
      });
      expect(harness.crashDialogs).toHaveLength(2);
      expect(harness.quitDialogs).toHaveLength(1);
      expect(harness.supervisors).toHaveLength(2);
      expect(harness.events.filter((event) => event === "prepareBackend")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts an open crash dialog when system shutdown arrives", async () => {
    const crashDialogShown = createDeferred<void>();
    let observedSignal: AbortSignal | undefined;
    const harness = createHarness({
      confirmBackendCrash: (_content, signal) => {
        observedSignal = signal;
        crashDialogShown.resolve();
        return new Promise<BackendCrashChoice>((resolve) => {
          signal.addEventListener("abort", () => resolve("quit"), { once: true });
        });
      },
    });
    const controller = harness.getController();

    await controller.onReady();
    harness.supervisors[0]?.options.onUnexpectedExit(1, null);
    await crashDialogShown.promise;
    expect(observedSignal?.aborted).toBe(false);

    controller.handleSystemShutdown();
    expect(observedSignal?.aborted).toBe(true);

    const exitCode = await harness.waitForExit();
    expect(exitCode).toBe(0);
  });

  it("loads appOrigin instead of calling reload when restarting after a crash before window reveal", async () => {
    const initialLoadDeferred = createDeferred<void>();
    let loadCalls = 0;
    const harness = createHarness({
      onMainLoadUrl: () => {
        loadCalls += 1;
        if (loadCalls === 1) {
          return initialLoadDeferred.promise;
        }
        return Promise.resolve();
      },
      confirmBackendCrash: () => Promise.resolve("restart"),
    });
    const controller = harness.getController();

    const readyPromise = controller.onReady();
    await vi.waitFor(() => {
      expect(harness.getMainWindow()).not.toBeNull();
    });

    const main = harness.getMainWindow();
    harness.supervisors[0]?.options.onUnexpectedExit(1, null);
    await vi.waitFor(() => {
      expect(main?.loadedUrls).toEqual([`${APP_ORIGIN}/`, `${APP_ORIGIN}/`]);
    });

    expect(main?.reloadCount).toBe(0);
    expect(harness.supervisors).toHaveLength(2);

    initialLoadDeferred.resolve();
    await readyPromise;
  });

  it("falls back to failStartup with no Restart prompt when backend crashes with no main window", async () => {
    const mainLoadDeferred = createDeferred<void>();
    const harness = createHarness({
      onMainLoadUrl: () => mainLoadDeferred.promise,
    });
    const controller = harness.getController();

    const readyPromise = controller.onReady();
    await vi.waitFor(() => {
      expect(harness.getMainWindow()).not.toBeNull();
    });

    const main = harness.getMainWindow();
    if (main !== null) {
      main.destroyed = true;
    }

    harness.supervisors[0]?.options.onUnexpectedExit(99, null);
    const exitCode = await harness.waitForExit();

    expect(exitCode).toBe(1);
    expect(harness.crashDialogs).toEqual([]);
    expect(harness.errorDialogs).toHaveLength(1);
    expect(harness.errorDialogs[0]?.message).toContain("exit code 99");

    mainLoadDeferred.resolve();
    await readyPromise;
  });

  it("shuts down cleanly with exit 0 and no error dialog when user closes splash during startup", async () => {
    const startEntered = createDeferred<void>();
    const startDeferred = createDeferred<void>();
    const harness = createHarness({
      startSupervisor: () => {
        startEntered.resolve();
        return startDeferred.promise;
      },
      stopSupervisor: () => {
        startDeferred.reject(
          new BackendSupervisorError({
            kind: "stopped_during_start",
            stderrTail: [],
          }),
        );
        return Promise.resolve();
      },
    });
    const controller = harness.getController();

    const readyPromise = controller.onReady();
    await startEntered.promise;

    expect(harness.getSupervisorStartCalls()).toBe(1);
    harness.getLoadingWindow()?.close();

    await readyPromise;
    const exitCode = await harness.waitForExit();

    expect(exitCode).toBe(0);
    expect(harness.exitCodes).toEqual([0]);
    expect(harness.errorDialogs).toEqual([]);
    expect(harness.getMainWindow()).toBeNull();
    expect(harness.getFetchJobsCalls()).toBe(0);
    expect(harness.getSupervisorStopCalls()).toBe(1);
    expect(harness.getLogCloseCalls()).toBe(1);
  });

  it("focuses splash while starting and main window once revealed on second-instance", async () => {
    const startEntered = createDeferred<void>();
    const startDeferred = createDeferred<void>();
    const harness = createHarness({
      startSupervisor: () => {
        startEntered.resolve();
        return startDeferred.promise;
      },
    });
    const controller = harness.getController();

    const readyPromise = controller.onReady();
    await startEntered.promise;

    const splash = harness.getLoadingWindow();
    expect(splash).not.toBeNull();
    if (splash !== null) {
      splash.minimized = true;
    }

    controller.handleSecondInstance();
    expect(splash?.restoreCount).toBe(1);
    expect(splash?.showCount).toBe(1);
    expect(splash?.focusCount).toBe(1);

    startDeferred.resolve();
    await readyPromise;

    const main = harness.getMainWindow();
    expect(main).not.toBeNull();
    if (main !== null) {
      main.minimized = true;
    }

    controller.handleSecondInstance();
    expect(main?.restoreCount).toBe(1);
    expect(main?.showCount).toBe(2);
    expect(main?.focusCount).toBe(1);
  });

  it("exits immediately on invalid args and handles second-instance lock outcomes", async () => {
    const invalidHarness = createHarness({
      argv: ["electron", ".", "--db"],
    });
    expect(invalidHarness.init.kind).toBe("invalid_args");
    expect(invalidHarness.exitCodes).toEqual([1]);
    expect(invalidHarness.stderrChunks.join("")).toContain("--db requires a non-empty path");

    const focusOnlyHarness = createHarness({
      gotLock: false,
      checkSecondInstanceDb: () => Promise.resolve({ kind: "focus_only" }),
    });
    expect(focusOnlyHarness.init.kind).toBe("second_instance");
    if (focusOnlyHarness.init.kind === "second_instance") {
      await focusOnlyHarness.init.done;
    }
    expect(focusOnlyHarness.exitCodes).toEqual([0]);
    expect(focusOnlyHarness.stderrChunks).toEqual([]);

    const differentDbHarness = createHarness({
      argv: ["electron", ".", "--db", "/tmp/other.duckdb"],
      gotLock: false,
      checkSecondInstanceDb: () =>
        Promise.resolve({
          kind: "warn_and_exit",
          message: "pb-tokei desktop is already running; switch Rally Log in the app",
        }),
    });
    expect(differentDbHarness.init.kind).toBe("second_instance");
    if (differentDbHarness.init.kind === "second_instance") {
      await differentDbHarness.init.done;
    }
    expect(differentDbHarness.exitCodes).toEqual([1]);
    expect(differentDbHarness.stderrChunks.join("")).toContain("already running");
  });

  it("enforces main window navigation and popup security policy and handles OS signals", async () => {
    const harness = createHarness();
    const controller = harness.getController();

    await controller.onReady();
    const main = harness.getMainWindow();
    expect(main).not.toBeNull();

    expect(main?.triggerNavigation(`${APP_ORIGIN}/matches/1`)).toBe(true);
    expect(main?.triggerNavigation("https://example.com/docs")).toBe(false);
    expect(main?.triggerNavigation("file:///etc/passwd")).toBe(false);
    expect(harness.externalUrls).toEqual(["https://example.com/docs"]);

    main?.triggerWindowOpen(`${APP_ORIGIN}/matches/2`);
    main?.triggerWindowOpen("https://docs.astral.sh/uv/");
    main?.triggerWindowOpen("javascript:alert(1)");
    expect(main?.loadedUrls).toEqual([`${APP_ORIGIN}/`, `${APP_ORIGIN}/matches/2`]);
    expect(harness.externalUrls).toEqual([
      "https://example.com/docs",
      "https://docs.astral.sh/uv/",
    ]);

    controller.handleSignal();
    const exitCode = await harness.waitForExit();
    expect(exitCode).toBe(0);
    expect(harness.getFetchJobsCalls()).toBe(0);
    expect(harness.getSupervisorStopCalls()).toBe(1);
    expect(harness.getLogCloseCalls()).toBe(1);
  });

  it("notifies about missing footage tools once on main window reveal and stays quiet when none are missing", async () => {
    const reported: Array<readonly FootageToolName[]> = [];
    const harnessWithMissing = createHarness({
      missingFootageTools: ["ffmpeg", "yt-dlp"],
      onMissingFootageTools: (missing) => {
        reported.push(missing);
      },
    });

    await harnessWithMissing.getController().onReady();
    expect(reported).toEqual([["ffmpeg", "yt-dlp"]]);

    const onEmptyMissing = vi.fn<(missing: readonly FootageToolName[]) => void>();
    const harnessWithoutMissing = createHarness({
      missingFootageTools: [],
      onMissingFootageTools: onEmptyMissing,
    });

    await harnessWithoutMissing.getController().onReady();
    expect(onEmptyMissing).not.toHaveBeenCalled();
  });

  it("reports a server start error instead of missing uv when a bundled backend fails with ENOENT", async () => {
    const harness = createHarness({
      backendKind: "bundled",
      startSupervisor: () =>
        Promise.reject(
          new BackendSupervisorError({
            kind: "spawn_failed",
            code: "ENOENT",
            message:
              "spawn /Applications/pb-tokei.app/Contents/Resources/backend/python/bin/python3 ENOENT",
            stderrTail: [],
          }),
        ),
    });

    await harness.getController().onReady();
    expect(harness.exitCodes).toEqual([1]);
    expect(harness.errorDialogs).toHaveLength(1);
    expect(harness.errorDialogs[0]?.title).toBe("pb-tokei server failed to start");
    expect(harness.errorDialogs[0]?.message).not.toContain("uv");
    expect(harness.errorDialogs[0]?.detail).toContain("Log file: /tmp/pb-tokei/backend.log");
  });
});
