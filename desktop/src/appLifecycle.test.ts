import { describe, expect, it } from "vitest";
import {
  initializeDesktopApp,
  type CreateSupervisorOptions,
  type DesktopController,
  type DesktopLifecycleDeps,
  type ManagedMainWindow,
  type ManagedSupervisor,
  type ManagedWindow,
} from "./appLifecycle.js";
import { APP_ORIGIN, DEFAULT_DESKTOP_PORT } from "./cli.js";
import { loadingWindowDataUrl } from "./loading.js";
import type { LogSink } from "./log.js";
import type { PortCheckResult } from "./port.js";
import type { SecondInstanceAction, SecondInstanceDbOptions } from "./singleInstance.js";
import type { FrontEndCheckResult, StartupDialogContent } from "./startup.js";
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

  private readonly closedHandlers: Array<() => void> = [];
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
    this.closeCount += 1;
    this.destroyed = true;
    this.onEvent(`${this.name}.close`);
    for (const handler of this.closedHandlers) {
      handler();
    }
    this.onAfterClose();
  }

  loadURL(url: string): Promise<void> {
    this.loadedUrls.push(url);
    this.onEvent(`${this.name}.loadURL`);
    return this.onLoadUrl(url, this);
  }

  onClosed(handler: () => void): void {
    this.closedHandlers.push(handler);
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

  triggerNavigation(url: string): boolean {
    return this.navigationHandlers.every((handler) => handler(url));
  }

  triggerWindowOpen(url: string): void {
    for (const handler of this.windowOpenHandlers) {
      handler(url);
    }
  }
}

interface HarnessOptions {
  readonly argv?: readonly string[];
  readonly cwd?: string;
  readonly gotLock?: boolean;
  readonly checkSecondInstanceDb?: (
    options: SecondInstanceDbOptions,
  ) => Promise<SecondInstanceAction>;
  readonly checkPortFree?: (port: number) => Promise<PortCheckResult>;
  readonly checkFrontEndFresh?: () => Promise<FrontEndCheckResult>;
  readonly onLoadingLoadUrl?: (url: string, win: FakeWindow) => Promise<void>;
  readonly onMainLoadUrl?: (url: string, win: FakeWindow) => Promise<void>;
  readonly startSupervisor?: () => Promise<void>;
  readonly stopSupervisor?: () => Promise<void>;
  readonly stderrTail?: () => readonly string[];
}

function createHarness(options: HarnessOptions = {}) {
  const events: string[] = [];
  const errorDialogs: StartupDialogContent[] = [];
  const externalUrls: string[] = [];
  const stderrChunks: string[] = [];
  const exitCodes: number[] = [];
  const openWindows = new Set<FakeWindow>();
  const exitDeferred = createDeferred<number>();

  let controllerRef: DesktopController | null = null;
  let loadingWindow: FakeWindow | null = null;
  let mainWindow: FakeWindow | null = null;
  let createdSupervisorOptions: CreateSupervisorOptions | null = null;
  let supervisorStartCalls = 0;
  let supervisorStopCalls = 0;
  let frontEndCheckCalls = 0;
  let logCloseCalls = 0;
  let quitCalls = 0;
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

  const deps: DesktopLifecycleDeps = {
    argv: options.argv ?? ["electron", "."],
    cwd: options.cwd ?? "/tmp/pb-tokei-work",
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
    checkFrontEndFresh: async () => {
      frontEndCheckCalls += 1;
      events.push("checkFrontEndFresh");
      if (options.checkFrontEndFresh) {
        return options.checkFrontEndFresh();
      }
      return { kind: "ok" };
    },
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
    createSupervisor: (supervisorOptions): ManagedSupervisor => {
      events.push("createSupervisor");
      createdSupervisorOptions = supervisorOptions;
      return {
        start: () => {
          supervisorStartCalls += 1;
          events.push("supervisor.start");
          if (options.startSupervisor) {
            return options.startSupervisor();
          }
          return Promise.resolve();
        },
        stop: () => {
          supervisorStopCalls += 1;
          events.push("supervisor.stop");
          if (options.stopSupervisor) {
            return options.stopSupervisor();
          }
          return Promise.resolve();
        },
        stderrTail: () => (options.stderrTail ? options.stderrTail() : stderrLines),
      };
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
    quit: () => {
      quitCalls += 1;
      events.push("quit");
      if (controllerRef !== null && !controllerRef.handleBeforeQuit()) {
        deps.exit(0);
      }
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
    externalUrls,
    stderrChunks,
    exitCodes,
    waitForExit: () => exitDeferred.promise,
    getLoadingWindow: () => loadingWindow,
    getMainWindow: () => mainWindow,
    getSupervisorOptions: () => createdSupervisorOptions,
    getSupervisorStartCalls: () => supervisorStartCalls,
    getSupervisorStopCalls: () => supervisorStopCalls,
    getFrontEndCheckCalls: () => frontEndCheckCalls,
    getLogCloseCalls: () => logCloseCalls,
    getQuitCalls: () => quitCalls,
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
    expect(harness.getQuitCalls()).toBe(0);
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
    expect(harness.getQuitCalls()).toBe(0);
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
    expect(harness.getQuitCalls()).toBe(0);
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
    expect(harness.getQuitCalls()).toBe(0);
    expect(harness.errorDialogs).toHaveLength(1);
    expect(harness.errorDialogs[0]?.title).toBe("pb-tokei failed to start");
    expect(harness.errorDialogs[0]?.message).toContain("ERR_CONNECTION_REFUSED");
    expect(harness.errorDialogs[0]?.detail).toContain("Log file: /tmp/pb-tokei/backend.log");
    expect(harness.getSupervisorStopCalls()).toBe(1);
    expect(harness.getLogCloseCalls()).toBe(1);
    expect(harness.exitCodes).toEqual([1]);
  });

  it("shows crash dialog with stderr tail and log path and exits 1 on unexpected backend exit", async () => {
    const harness = createHarness();
    const controller = harness.getController();

    await controller.onReady();
    harness.setStderrLines(["Traceback (most recent call last):", "RuntimeError: duckdb crashed"]);

    const supervisorOptions = harness.getSupervisorOptions();
    expect(supervisorOptions).not.toBeNull();
    supervisorOptions?.onUnexpectedExit(42, null);

    const exitCode = await harness.waitForExit();

    expect(exitCode).toBe(1);
    expect(harness.exitCodes).toEqual([1]);
    expect(harness.getQuitCalls()).toBe(0);
    expect(harness.getMainWindow()?.destroyed).toBe(true);
    expect(harness.errorDialogs).toHaveLength(1);
    expect(harness.errorDialogs[0]?.title).toBe("pb-tokei server stopped unexpectedly");
    expect(harness.errorDialogs[0]?.message).toContain("exit code 42");
    expect(harness.errorDialogs[0]?.detail).toContain("RuntimeError: duckdb crashed");
    expect(harness.errorDialogs[0]?.detail).toContain("Log file: /tmp/pb-tokei/backend.log");
    expect(harness.getSupervisorStopCalls()).toBe(1);
    expect(harness.getLogCloseCalls()).toBe(1);
  });

  it("stops supervisor, closes log, and exits 0 on normal main window close", async () => {
    const harness = createHarness();
    const controller = harness.getController();

    await controller.onReady();
    harness.getMainWindow()?.close();

    const exitCode = await harness.waitForExit();

    expect(exitCode).toBe(0);
    expect(harness.exitCodes).toEqual([0]);
    expect(harness.getQuitCalls()).toBe(1);
    expect(harness.getSupervisorStopCalls()).toBe(1);
    expect(harness.getLogCloseCalls()).toBe(1);
    expect(harness.errorDialogs).toEqual([]);
    expect(controller.handleBeforeQuit()).toBe(false);
  });

  it("handles re-entrant before-quit by calling supervisor.stop() only once", async () => {
    const stopDeferred = createDeferred<void>();
    const harness = createHarness({
      stopSupervisor: () => stopDeferred.promise,
    });
    const controller = harness.getController();

    await controller.onReady();

    expect(controller.handleBeforeQuit()).toBe(true);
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
    expect(harness.getSupervisorStopCalls()).toBe(1);
    expect(harness.getLogCloseCalls()).toBe(1);
  });
});
