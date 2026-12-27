import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BackgroundJob, JobsCheckResult } from "./jobs.js";
import type { ConfirmDialogContent, QuitDialogChoice } from "./quitDialogs.js";
import { QuitFlowController, type QuitFlowDeps, type QuitWindow } from "./quitFlow.js";
import type { QuitAnswer, QuitStatus } from "./quitStatus.js";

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

const TRACKING: BackgroundJob = {
  kind: "player_tracking",
  state: "running",
  progress: 40,
  startsOver: true,
};
const QUEUED: BackgroundJob = {
  kind: "player_tracking",
  state: "queued",
  progress: null,
  startsOver: false,
};
const DOWNLOAD: BackgroundJob = {
  kind: "footage",
  state: "running",
  progress: 10,
  startsOver: false,
};

const jobsResult = (...jobs: readonly BackgroundJob[]): JobsCheckResult => ({ kind: "ok", jobs });

class FakeQuitWindow implements QuitWindow {
  destroyed = false;
  closeAttempts = 0;
  destroyCalls = 0;
  blockedAttempts = 0;
  hung = false;
  saveFailureReason: string | null = null;
  readReasonDeferred: Deferred<string | null> | null = null;
  bar: QuitStatus | null = null;
  answerWhenShown: QuitAnswer | null = "shown";

  private controller: QuitFlowController | null = null;
  private readonly events: string[];

  constructor(events: string[]) {
    this.events = events;
  }

  attach(controller: QuitFlowController): void {
    this.controller = controller;
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  close(): void {
    if (this.destroyed) {
      return;
    }
    this.closeAttempts += 1;
    this.events.push(`win.close:${this.closeAttempts}`);
    if (this.hung) {
      return;
    }
    if (this.blockedAttempts > 0) {
      this.blockedAttempts -= 1;
      this.controller?.handleWillPreventUnload();
      return;
    }
    this.destroyed = true;
    this.events.push("win.closed");
    this.controller?.handleMainWindowClosed();
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyCalls += 1;
    this.destroyed = true;
    this.events.push("win.destroy");
    this.controller?.handleMainWindowClosed();
  }

  sendQuitStatus(status: QuitStatus | null): void {
    const appeared = this.bar === null && status !== null;
    this.bar = status;
    if (appeared && this.answerWhenShown !== null) {
      this.controller?.handleQuitAnswer(this.answerWhenShown);
    }
  }

  readSaveFailureReason(): Promise<string | null> {
    this.events.push("win.readSaveFailureReason");
    if (this.readReasonDeferred !== null) {
      return this.readReasonDeferred.promise;
    }
    return Promise.resolve(this.saveFailureReason);
  }
}

interface HarnessOptions {
  readonly hasMainWindow?: boolean;
  readonly isBackendRunning?: () => boolean;
  readonly setJobsPaused?: (paused: boolean) => Promise<JobsCheckResult>;
  readonly fetchActiveJobs?: () => Promise<JobsCheckResult>;
  readonly confirmQuitWithJobs?: (
    content: ConfirmDialogContent,
    signal: AbortSignal,
  ) => Promise<QuitDialogChoice>;
  readonly confirmQuitWithUnsaved?: (
    content: ConfirmDialogContent,
    signal: AbortSignal,
  ) => Promise<QuitDialogChoice>;
  readonly waitForPendingPageRequests?: () => Promise<void>;
  readonly stopSupervisor?: () => Promise<void>;
  readonly closeLoadingWindow?: () => void;
  readonly onReturnedToIdle?: () => void;
}

function createHarness(options: HarnessOptions = {}) {
  const events: string[] = [];
  const jobsDialogs: ConfirmDialogContent[] = [];
  const unsavedDialogs: ConfirmDialogContent[] = [];
  const exitCodes: number[] = [];
  const pauseCalls: boolean[] = [];
  let focusCalls = 0;
  let waitPageRequestsCalls = 0;
  let stopSupervisorCalls = 0;
  let closeLogCalls = 0;
  let closeLoadingCalls = 0;

  const mainWindow = options.hasMainWindow === false ? null : new FakeQuitWindow(events);

  const deps: QuitFlowDeps = {
    getMainWindow: () => mainWindow,
    closeLoadingWindow: () => {
      closeLoadingCalls += 1;
      events.push("closeLoadingWindow");
      options.closeLoadingWindow?.();
    },
    isBackendRunning: options.isBackendRunning ?? (() => true),
    focusWindow: () => {
      focusCalls += 1;
    },
    setJobsPaused: async (paused) => {
      pauseCalls.push(paused);
      events.push(`setJobsPaused:${paused}`);
      return options.setJobsPaused?.(paused) ?? jobsResult();
    },
    fetchActiveJobs: options.fetchActiveJobs ?? (() => Promise.resolve(jobsResult(TRACKING))),
    confirmQuitWithJobs: async (content, signal) => {
      jobsDialogs.push(content);
      events.push("confirmQuitWithJobs");
      if (options.confirmQuitWithJobs) {
        return options.confirmQuitWithJobs(content, signal);
      }
      return "quit_anyway";
    },
    confirmQuitWithUnsaved: async (content, signal) => {
      unsavedDialogs.push(content);
      events.push("confirmQuitWithUnsaved");
      if (options.confirmQuitWithUnsaved) {
        return options.confirmQuitWithUnsaved(content, signal);
      }
      return "quit_anyway";
    },
    waitForPendingPageRequests: async () => {
      waitPageRequestsCalls += 1;
      events.push("waitForPendingPageRequests");
      if (options.waitForPendingPageRequests) {
        await options.waitForPendingPageRequests();
      }
    },
    stopSupervisor: async () => {
      stopSupervisorCalls += 1;
      events.push("stopSupervisor");
      if (options.stopSupervisor) {
        await options.stopSupervisor();
      }
    },
    closeLog: () => {
      closeLogCalls += 1;
      events.push("closeLog");
    },
    exit: (code) => {
      exitCodes.push(code);
      events.push(`exit:${code}`);
    },
    onReturnedToIdle: options.onReturnedToIdle,
  };

  const controller = new QuitFlowController(deps);
  mainWindow?.attach(controller);

  return {
    controller,
    mainWindow,
    events,
    jobsDialogs,
    unsavedDialogs,
    exitCodes,
    pauseCalls,
    getFocusCalls: () => focusCalls,
    getWaitPageRequestsCalls: () => waitPageRequestsCalls,
    getStopSupervisorCalls: () => stopSupervisorCalls,
    getCloseLogCalls: () => closeLogCalls,
    getCloseLoadingCalls: () => closeLoadingCalls,
  };
}

describe("QuitFlowController", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("closes window and drains pending page requests before stopping supervisor on a clean quit", async () => {
    const harness = createHarness();

    expect(harness.controller.shouldPreventMainWindowClose()).toBe(true);
    await harness.controller.requestQuit("interactive");

    expect(harness.events).toEqual([
      "setJobsPaused:true",
      "closeLoadingWindow",
      "win.close:1",
      "win.closed",
      "waitForPendingPageRequests",
      "stopSupervisor",
      "closeLog",
      "exit:0",
    ]);
    expect(harness.jobsDialogs).toEqual([]);
    expect(harness.unsavedDialogs).toEqual([]);
    expect(harness.controller.phase).toEqual({ kind: "exited", exitCode: 0 });
    expect(harness.controller.handleBeforeQuit()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("doesn't wait when the server can't be reached or no running job would start over", async () => {
    for (const { result, pauseCalls } of [
      { result: { kind: "unreachable" } as const, pauseCalls: [true, true, true] },
      { result: jobsResult(DOWNLOAD, QUEUED, QUEUED), pauseCalls: [true] },
    ]) {
      const harness = createHarness({ setJobsPaused: () => Promise.resolve(result) });

      await harness.controller.requestQuit("interactive");

      expect(harness.jobsDialogs).toEqual([]);
      expect(harness.mainWindow?.bar).toBeNull();
      expect(harness.pauseCalls).toEqual(pauseCalls);
      expect(harness.exitCodes).toEqual([0]);
    }
  });

  it("retries closing every 250ms while saves land and exits without a dialog when they succeed", async () => {
    const harness = createHarness();
    if (harness.mainWindow !== null) {
      harness.mainWindow.blockedAttempts = 3;
    }

    const quitPromise = harness.controller.requestQuit("interactive");
    await vi.advanceTimersByTimeAsync(750);
    await quitPromise;

    expect(harness.mainWindow?.closeAttempts).toBe(4);
    expect(harness.mainWindow?.destroyCalls).toBe(0);
    expect(harness.unsavedDialogs).toEqual([]);
    expect(harness.getWaitPageRequestsCalls()).toBe(1);
    expect(harness.getStopSupervisorCalls()).toBe(1);
    expect(harness.exitCodes).toEqual([0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shows unsaved dialog with save failure reason after 5s and honors Cancel and Quit anyway", async () => {
    let returnedToIdle = 0;
    let choice: QuitDialogChoice = "cancel";
    const harness = createHarness({
      confirmQuitWithUnsaved: () => Promise.resolve(choice),
      onReturnedToIdle: () => {
        returnedToIdle += 1;
      },
    });
    if (harness.mainWindow !== null) {
      harness.mainWindow.blockedAttempts = 100;
      harness.mainWindow.saveFailureReason = "503 Service Unavailable";
    }

    const firstQuit = harness.controller.requestQuit("interactive");
    await vi.advanceTimersByTimeAsync(5_000);
    await firstQuit;

    expect(harness.unsavedDialogs).toHaveLength(1);
    expect(harness.unsavedDialogs[0]?.message).toBe(
      "Some changes aren't saved: 503 Service Unavailable",
    );
    expect(harness.mainWindow?.destroyed).toBe(false);
    expect(harness.mainWindow?.destroyCalls).toBe(0);
    expect(harness.getStopSupervisorCalls()).toBe(0);
    expect(harness.controller.phase).toEqual({ kind: "idle" });
    expect(harness.pauseCalls).toEqual([true, false]);
    expect(returnedToIdle).toBe(1);

    choice = "quit_anyway";
    const secondQuit = harness.controller.requestQuit("interactive");
    await vi.advanceTimersByTimeAsync(5_000);
    await secondQuit;

    expect(harness.unsavedDialogs).toHaveLength(2);
    expect(harness.mainWindow?.destroyed).toBe(true);
    expect(harness.mainWindow?.destroyCalls).toBe(1);
    expect(harness.getWaitPageRequestsCalls()).toBe(0);
    expect(harness.getStopSupervisorCalls()).toBe(1);
    expect(harness.getCloseLogCalls()).toBe(1);
    expect(harness.exitCodes).toEqual([0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("triggers the unsaved dialog after 5s when the renderer hangs without firing events", async () => {
    const harness = createHarness();
    if (harness.mainWindow !== null) {
      harness.mainWindow.hung = true;
      harness.mainWindow.saveFailureReason = null;
    }

    const quitPromise = harness.controller.requestQuit("interactive");
    await vi.advanceTimersByTimeAsync(5_000);
    await quitPromise;

    expect(harness.mainWindow?.closeAttempts).toBe(1);
    expect(harness.unsavedDialogs).toHaveLength(1);
    expect(harness.unsavedDialogs[0]?.message).toBe("Some changes aren't saved.");
    expect(harness.mainWindow?.destroyCalls).toBe(1);
    expect(harness.exitCodes).toEqual([0]);
  });

  it("ignores re-entrant quit triggers across every active quit phase", async () => {
    const jobsDeferred = createDeferred<JobsCheckResult>();
    const confirmJobsDeferred = createDeferred<QuitDialogChoice>();
    const confirmUnsavedDeferred = createDeferred<QuitDialogChoice>();
    const stopDeferred = createDeferred<void>();

    const harness = createHarness({
      setJobsPaused: () => jobsDeferred.promise,
      confirmQuitWithJobs: () => confirmJobsDeferred.promise,
      confirmQuitWithUnsaved: () => confirmUnsavedDeferred.promise,
      stopSupervisor: () => stopDeferred.promise,
    });
    if (harness.mainWindow !== null) {
      harness.mainWindow.blockedAttempts = 100;
      harness.mainWindow.answerWhenShown = null;
    }

    const first = harness.controller.requestQuit("interactive");
    expect(harness.controller.phase).toEqual({ kind: "checking_jobs", trigger: "interactive" });
    expect(harness.controller.handleBeforeQuit()).toBe(true);
    const second = harness.controller.requestQuit("interactive");
    expect(second).toBe(first);

    jobsDeferred.resolve(jobsResult(TRACKING));
    await vi.advanceTimersByTimeAsync(0);

    expect(harness.controller.phase).toEqual({ kind: "winding_down" });
    expect(harness.controller.shouldPreventMainWindowClose()).toBe(true);
    expect(harness.controller.handleBeforeQuit()).toBe(true);
    expect(harness.controller.requestQuit("interactive")).toBe(first);
    expect(harness.pauseCalls).toEqual([true]);
    expect(harness.getFocusCalls()).toBe(1);

    await vi.advanceTimersByTimeAsync(1_500);
    expect(harness.controller.phase).toEqual({ kind: "confirming_jobs" });
    expect(harness.controller.requestQuit("interactive")).toBe(first);
    expect(harness.jobsDialogs).toHaveLength(1);

    confirmJobsDeferred.resolve("quit_anyway");
    await vi.advanceTimersByTimeAsync(0);

    expect(harness.controller.phase).toEqual({ kind: "closing_window", trigger: "interactive" });
    expect(harness.controller.shouldPreventMainWindowClose()).toBe(false);
    expect(harness.controller.requestQuit("interactive")).toBe(first);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(harness.controller.phase).toEqual({ kind: "confirming_unsaved" });
    expect(harness.controller.requestQuit("interactive")).toBe(first);
    expect(harness.unsavedDialogs).toHaveLength(1);

    confirmUnsavedDeferred.resolve("quit_anyway");
    await vi.advanceTimersByTimeAsync(0);

    expect(harness.controller.phase).toEqual({ kind: "stopping_backend", exitCode: 0 });
    expect(harness.controller.handleBeforeQuit()).toBe(true);
    expect(harness.getStopSupervisorCalls()).toBe(1);

    stopDeferred.resolve();
    await first;

    expect(harness.controller.phase).toEqual({ kind: "exited", exitCode: 0 });
    expect(harness.getStopSupervisorCalls()).toBe(1);
    expect(harness.exitCodes).toEqual([0]);
  });

  it("upgrades an in-flight interactive quit to shutdown and skips remaining dialogs", async () => {
    const jobsDeferred = createDeferred<JobsCheckResult>();
    const harness = createHarness({
      setJobsPaused: () => jobsDeferred.promise,
    });
    if (harness.mainWindow !== null) {
      harness.mainWindow.blockedAttempts = 100;
    }

    const quitPromise = harness.controller.requestQuit("interactive");
    expect(harness.controller.phase).toEqual({ kind: "checking_jobs", trigger: "interactive" });

    const shutdownPromise = harness.controller.requestQuit("shutdown");
    expect(shutdownPromise).toBe(quitPromise);
    expect(harness.controller.phase).toEqual({ kind: "checking_jobs", trigger: "shutdown" });

    jobsDeferred.resolve(jobsResult(TRACKING));
    await vi.advanceTimersByTimeAsync(5_000);
    await quitPromise;

    expect(harness.jobsDialogs).toEqual([]);
    expect(harness.unsavedDialogs).toEqual([]);
    expect(harness.mainWindow?.destroyCalls).toBe(1);
    expect(harness.getStopSupervisorCalls()).toBe(1);
    expect(harness.exitCodes).toEqual([0]);
  });

  it("upgrades closing_window to shutdown so timeout force-destroys without unsaved dialog", async () => {
    const harness = createHarness();
    if (harness.mainWindow !== null) {
      harness.mainWindow.blockedAttempts = 100;
    }

    const quitPromise = harness.controller.requestQuit("interactive");
    await vi.advanceTimersByTimeAsync(250);
    expect(harness.controller.phase).toEqual({ kind: "closing_window", trigger: "interactive" });

    const upgraded = harness.controller.requestQuit("shutdown");
    expect(upgraded).toBe(quitPromise);
    expect(harness.controller.phase).toEqual({ kind: "closing_window", trigger: "shutdown" });

    await vi.advanceTimersByTimeAsync(4_750);
    await quitPromise;

    expect(harness.unsavedDialogs).toEqual([]);
    expect(harness.mainWindow?.destroyCalls).toBe(1);
    expect(harness.exitCodes).toEqual([0]);
  });

  it("runs shutdown quit without dialogs while still waiting up to 5s for saves", async () => {
    const cleanShutdown = createHarness({
      setJobsPaused: () => Promise.resolve(jobsResult(TRACKING)),
    });
    if (cleanShutdown.mainWindow !== null) {
      cleanShutdown.mainWindow.blockedAttempts = 4;
    }

    const cleanPromise = cleanShutdown.controller.requestQuit("shutdown");
    await vi.advanceTimersByTimeAsync(1_000);
    await cleanPromise;

    expect(cleanShutdown.pauseCalls).toEqual([]);
    expect(cleanShutdown.jobsDialogs).toEqual([]);
    expect(cleanShutdown.unsavedDialogs).toEqual([]);
    expect(cleanShutdown.mainWindow?.destroyCalls).toBe(0);
    expect(cleanShutdown.getWaitPageRequestsCalls()).toBe(1);
    expect(cleanShutdown.getStopSupervisorCalls()).toBe(1);
    expect(cleanShutdown.exitCodes).toEqual([0]);

    const timedOutShutdown = createHarness();
    if (timedOutShutdown.mainWindow !== null) {
      timedOutShutdown.mainWindow.blockedAttempts = 100;
    }

    const timedOutPromise = timedOutShutdown.controller.requestQuit("shutdown");
    await vi.advanceTimersByTimeAsync(5_000);
    await timedOutPromise;

    expect(timedOutShutdown.unsavedDialogs).toEqual([]);
    expect(timedOutShutdown.mainWindow?.destroyCalls).toBe(1);
    expect(timedOutShutdown.getWaitPageRequestsCalls()).toBe(0);
    expect(timedOutShutdown.getStopSupervisorCalls()).toBe(1);
    expect(timedOutShutdown.exitCodes).toEqual([0]);
  });

  it("ignores will-prevent-unload events outside the quit flow", async () => {
    const harness = createHarness();

    harness.controller.handleWillPreventUnload();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(harness.controller.phase).toEqual({ kind: "idle" });
    expect(harness.mainWindow?.closeAttempts).toBe(0);
    expect(harness.exitCodes).toEqual([]);
  });

  it("blocks window close while reading save failure reason after timeout", async () => {
    const reasonDeferred = createDeferred<string | null>();
    const harness = createHarness({
      confirmQuitWithUnsaved: () => Promise.resolve("cancel"),
    });
    if (harness.mainWindow !== null) {
      harness.mainWindow.blockedAttempts = 100;
      harness.mainWindow.readReasonDeferred = reasonDeferred;
    }

    const quitPromise = harness.controller.requestQuit("interactive");
    await vi.advanceTimersByTimeAsync(5_000);

    expect(harness.controller.phase).toEqual({ kind: "confirming_unsaved" });
    expect(harness.controller.shouldPreventMainWindowClose()).toBe(true);

    reasonDeferred.resolve("changes are still saving");
    await quitPromise;

    expect(harness.unsavedDialogs[0]?.message).toBe(
      "Some changes aren't saved: changes are still saving",
    );
    expect(harness.controller.phase).toEqual({ kind: "idle" });
  });

  it("recovers cleanly when pausing the jobs or a confirmation dialog rejects", async () => {
    const rejectingJobsHarness = createHarness({
      setJobsPaused: () => Promise.reject(new Error("socket exploded")),
    });
    await rejectingJobsHarness.controller.requestQuit("interactive");
    expect(rejectingJobsHarness.exitCodes).toEqual([0]);

    let failDialog = true;
    const rejectingDialogHarness = createHarness({
      setJobsPaused: () => Promise.resolve(jobsResult(TRACKING)),
      confirmQuitWithJobs: () =>
        failDialog ? Promise.reject(new Error("dialog failed")) : Promise.resolve("quit_anyway"),
    });

    if (rejectingDialogHarness.mainWindow !== null) {
      rejectingDialogHarness.mainWindow.answerWhenShown = null;
    }
    const failedQuit = rejectingDialogHarness.controller.requestQuit("interactive");
    await vi.advanceTimersByTimeAsync(1_500);
    await failedQuit;
    expect(rejectingDialogHarness.controller.phase).toEqual({ kind: "idle" });
    expect(rejectingDialogHarness.pauseCalls).toEqual([true, false]);
    expect(rejectingDialogHarness.exitCodes).toEqual([]);

    failDialog = false;
    const retriedQuit = rejectingDialogHarness.controller.requestQuit("interactive");
    await vi.advanceTimersByTimeAsync(1_500);
    await retriedQuit;
    expect(rejectingDialogHarness.exitCodes).toEqual([0]);
  });

  it("dismisses an open jobs dialog on system shutdown and completes exit without waiting for a click", async () => {
    const dialogDeferred = createDeferred<QuitDialogChoice>();
    let observedSignal: AbortSignal | undefined;
    let returnedToIdle = 0;
    const harness = createHarness({
      setJobsPaused: () => Promise.resolve(jobsResult(TRACKING)),
      confirmQuitWithJobs: (_content, signal) => {
        observedSignal = signal;
        return dialogDeferred.promise;
      },
      onReturnedToIdle: () => {
        returnedToIdle += 1;
      },
    });

    if (harness.mainWindow !== null) {
      harness.mainWindow.answerWhenShown = null;
    }

    const quitPromise = harness.controller.requestQuit("interactive");
    await vi.advanceTimersByTimeAsync(1_500);
    expect(harness.controller.phase).toEqual({ kind: "confirming_jobs" });
    expect(observedSignal?.aborted).toBe(false);

    const shutdownPromise = harness.controller.requestQuit("shutdown");
    expect(shutdownPromise).toBe(quitPromise);
    expect(observedSignal?.aborted).toBe(true);

    await quitPromise;
    dialogDeferred.resolve("cancel");

    expect(returnedToIdle).toBe(0);
    expect(harness.mainWindow?.destroyed).toBe(true);
    expect(harness.getStopSupervisorCalls()).toBe(1);
    expect(harness.exitCodes).toEqual([0]);
  });

  it("dismisses an open unsaved dialog on system shutdown and destroys the window", async () => {
    const dialogDeferred = createDeferred<QuitDialogChoice>();
    let observedSignal: AbortSignal | undefined;
    let returnedToIdle = 0;
    const harness = createHarness({
      confirmQuitWithUnsaved: (_content, signal) => {
        observedSignal = signal;
        return dialogDeferred.promise;
      },
      onReturnedToIdle: () => {
        returnedToIdle += 1;
      },
    });
    if (harness.mainWindow !== null) {
      harness.mainWindow.blockedAttempts = 100;
    }

    const quitPromise = harness.controller.requestQuit("interactive");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(harness.controller.phase).toEqual({ kind: "confirming_unsaved" });
    expect(observedSignal?.aborted).toBe(false);

    const shutdownPromise = harness.controller.requestQuit("shutdown");
    expect(shutdownPromise).toBe(quitPromise);
    expect(observedSignal?.aborted).toBe(true);

    await quitPromise;
    dialogDeferred.resolve("cancel");

    expect(returnedToIdle).toBe(0);
    expect(harness.mainWindow?.destroyCalls).toBe(1);
    expect(harness.getStopSupervisorCalls()).toBe(1);
    expect(harness.exitCodes).toEqual([0]);
  });

  it("aborts pending save-reason read on system shutdown and skips the unsaved dialog", async () => {
    const reasonDeferred = createDeferred<string | null>();
    const harness = createHarness();
    if (harness.mainWindow !== null) {
      harness.mainWindow.blockedAttempts = 100;
      harness.mainWindow.readReasonDeferred = reasonDeferred;
    }

    const quitPromise = harness.controller.requestQuit("interactive");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(harness.controller.phase).toEqual({ kind: "confirming_unsaved" });

    harness.controller.requestQuit("shutdown");
    await quitPromise;
    reasonDeferred.resolve("late reason");

    expect(harness.unsavedDialogs).toEqual([]);
    expect(harness.mainWindow?.destroyCalls).toBe(1);
    expect(harness.getStopSupervisorCalls()).toBe(1);
    expect(harness.exitCodes).toEqual([0]);
  });

  it("still closes the log and exits 0 when waitForPendingPageRequests or stopSupervisor rejects", async () => {
    const pageFlushFail = createHarness({
      waitForPendingPageRequests: () => Promise.reject(new Error("drain failed")),
    });
    await pageFlushFail.controller.requestQuit("interactive");
    expect(pageFlushFail.getStopSupervisorCalls()).toBe(1);
    expect(pageFlushFail.getCloseLogCalls()).toBe(1);
    expect(pageFlushFail.exitCodes).toEqual([0]);

    const stopFail = createHarness({
      stopSupervisor: () => Promise.reject(new Error("stop failed")),
    });
    await stopFail.controller.requestQuit("interactive");
    expect(stopFail.getStopSupervisorCalls()).toBe(1);
    expect(stopFail.getCloseLogCalls()).toBe(1);
    expect(stopFail.exitCodes).toEqual([0]);
  });

  it("does not leave a stale promise after a synchronous dep throw and still stops backend on shutdown", async () => {
    let shouldThrow = true;
    const interactiveHarness = createHarness({
      isBackendRunning: () => {
        if (shouldThrow) {
          throw new Error("sync boom");
        }
        return false;
      },
    });

    await interactiveHarness.controller.requestQuit("interactive");
    expect(interactiveHarness.controller.phase).toEqual({ kind: "idle" });
    expect(interactiveHarness.exitCodes).toEqual([]);

    shouldThrow = false;
    await interactiveHarness.controller.requestQuit("interactive");
    expect(interactiveHarness.exitCodes).toEqual([0]);

    const shutdownHarness = createHarness({
      closeLoadingWindow: () => {
        throw new Error("sync splash boom");
      },
    });
    await shutdownHarness.controller.requestQuit("shutdown");
    expect(shutdownHarness.mainWindow?.destroyCalls).toBe(1);
    expect(shutdownHarness.getStopSupervisorCalls()).toBe(1);
    expect(shutdownHarness.getCloseLogCalls()).toBe(1);
    expect(shutdownHarness.exitCodes).toEqual([0]);
  });

  it("forceQuit cancels active close retries, destroys the window, stops backend, and exits with code", async () => {
    const harness = createHarness();
    if (harness.mainWindow !== null) {
      harness.mainWindow.blockedAttempts = 100;
    }

    const quitPromise = harness.controller.requestQuit("interactive");
    await vi.advanceTimersByTimeAsync(250);
    expect(harness.controller.phase).toEqual({ kind: "closing_window", trigger: "interactive" });

    await harness.controller.forceQuit(1);
    await quitPromise;

    expect(harness.mainWindow?.destroyCalls).toBe(1);
    expect(harness.getWaitPageRequestsCalls()).toBe(0);
    expect(harness.getStopSupervisorCalls()).toBe(1);
    expect(harness.getCloseLogCalls()).toBe(1);
    expect(harness.exitCodes).toEqual([1]);
    expect(harness.controller.phase).toEqual({ kind: "exited", exitCode: 1 });
    expect(vi.getTimerCount()).toBe(0);
  });
});

async function startWindDown(options: HarnessOptions = {}) {
  const harness = createHarness({
    setJobsPaused: () => Promise.resolve(jobsResult(TRACKING, QUEUED)),
    ...options,
  });
  const quit = harness.controller.requestQuit("interactive");
  await vi.advanceTimersByTimeAsync(0);
  expect(harness.controller.phase).toEqual({ kind: "winding_down" });
  return { ...harness, quit };
}

describe("winding down", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("pauses the queues, shows progress on every poll, and quits once the work is finished", async () => {
    let jobs = jobsResult({ ...TRACKING, progress: 80 }, QUEUED);
    const harness = await startWindDown({ fetchActiveJobs: () => Promise.resolve(jobs) });

    expect(harness.pauseCalls).toEqual([true]);
    expect(harness.getFocusCalls()).toBe(1);
    expect(harness.mainWindow?.bar).toEqual({
      segments: 1,
      conversions: 0,
      progress: 40,
      queued: 1,
      othersRunning: false,
    });

    await vi.advanceTimersByTimeAsync(500);
    expect(harness.mainWindow?.bar?.progress).toBe(80);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.controller.phase).toEqual({ kind: "winding_down" });
    expect(harness.jobsDialogs).toEqual([]);

    jobs = jobsResult(QUEUED);
    await vi.advanceTimersByTimeAsync(500);
    await harness.quit;
    expect(harness.mainWindow?.destroyCalls).toBe(0);
    expect(harness.pauseCalls).toEqual([true]);
    expect(harness.exitCodes).toEqual([0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("still finishes the work when the server is too busy to answer the first pause", async () => {
    let attempts = 0;
    const harness = await startWindDown({
      setJobsPaused: () => {
        attempts += 1;
        return Promise.resolve(attempts === 1 ? { kind: "unreachable" } : jobsResult(TRACKING));
      },
    });

    expect(harness.mainWindow?.bar?.segments).toBe(1);
    expect(harness.exitCodes).toEqual([]);

    harness.controller.handleQuitAnswer("quit_now");
    await harness.quit;
  });

  it("quits at once when the page answers quit_now", async () => {
    const harness = await startWindDown();

    harness.controller.handleQuitAnswer("quit_now");
    await harness.quit;

    expect(harness.jobsDialogs).toEqual([]);
    expect(harness.pauseCalls).toEqual([true]);
    expect(harness.exitCodes).toEqual([0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stays open, hides the bar and unpauses when the page answers keep_open", async () => {
    const harness = await startWindDown();

    harness.controller.handleQuitAnswer("keep_open");
    await harness.quit;

    expect(harness.controller.phase).toEqual({ kind: "idle" });
    expect(harness.mainWindow?.destroyed).toBe(false);
    expect(harness.mainWindow?.bar).toBeNull();
    expect(harness.pauseCalls).toEqual([true, false]);
    expect(harness.getStopSupervisorCalls()).toBe(0);
    expect(harness.exitCodes).toEqual([]);

    harness.controller.handleQuitAnswer("quit_now");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(harness.controller.phase).toEqual({ kind: "idle" });
  });

  it("quits at once on system shutdown", async () => {
    const harness = await startWindDown();

    expect(harness.controller.requestQuit("shutdown")).toBe(harness.quit);
    await harness.quit;

    expect(harness.jobsDialogs).toEqual([]);
    expect(harness.pauseCalls).toEqual([true]);
    expect(harness.exitCodes).toEqual([0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rides out failed polls while the backend runs, and quits once it has stopped", async () => {
    let backendRunning = true;
    let polls = 0;
    const harness = await startWindDown({
      isBackendRunning: () => backendRunning,
      fetchActiveJobs: () => {
        polls += 1;
        return polls % 2 === 0
          ? Promise.reject(new Error("timed out"))
          : Promise.resolve({ kind: "unreachable" });
      },
    });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(polls).toBe(10);
    expect(harness.controller.phase).toEqual({ kind: "winding_down" });
    expect(harness.mainWindow?.bar?.progress).toBe(40);

    backendRunning = false;
    await vi.advanceTimersByTimeAsync(500);
    await harness.quit;
    expect(harness.exitCodes).toEqual([0]);
  });

  it("asks in a short native dialog when the page doesn't show the bar", async () => {
    let choice: QuitDialogChoice = "cancel";
    const jobs = jobsResult(TRACKING, ...Array.from({ length: 24 }, () => QUEUED));
    const harness = createHarness({
      setJobsPaused: () => Promise.resolve(jobs),
      fetchActiveJobs: () => Promise.resolve(jobs),
      confirmQuitWithJobs: () => Promise.resolve(choice),
    });
    if (harness.mainWindow !== null) {
      harness.mainWindow.answerWhenShown = null;
    }

    const cancelled = harness.controller.requestQuit("interactive");
    await vi.advanceTimersByTimeAsync(1_499);
    expect(harness.jobsDialogs).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await cancelled;

    expect(harness.jobsDialogs).toHaveLength(1);
    expect(harness.jobsDialogs[0]?.message).toBe("Suspend 25 background jobs and quit?");
    expect(harness.jobsDialogs[0]?.detail).not.toContain("\n");
    expect(harness.controller.phase).toEqual({ kind: "idle" });
    expect(harness.mainWindow?.bar).toBeNull();
    expect(harness.pauseCalls).toEqual([true, false]);

    choice = "quit_anyway";
    const quit = harness.controller.requestQuit("interactive");
    await vi.advanceTimersByTimeAsync(1_500);
    await quit;
    expect(harness.pauseCalls).toEqual([true, false, true]);
    expect(harness.exitCodes).toEqual([0]);
  });

  it("asks in the native dialog when there is no main window", async () => {
    const harness = await startWindDown({ hasMainWindow: false });
    await vi.advanceTimersByTimeAsync(1_500);
    await harness.quit;
    expect(harness.jobsDialogs).toHaveLength(1);
    expect(harness.exitCodes).toEqual([0]);
  });

  it("retries a failed unpause, but not once a new quit has paused the jobs again", async () => {
    let unpauseWorks = false;
    const harness = await startWindDown({
      setJobsPaused: (paused) =>
        Promise.resolve(
          paused || unpauseWorks ? jobsResult(TRACKING) : { kind: "unreachable" as const },
        ),
    });

    harness.controller.handleQuitAnswer("keep_open");
    await harness.quit;
    await vi.advanceTimersByTimeAsync(500);
    expect(harness.pauseCalls).toEqual([true, false, false]);

    void harness.controller.requestQuit("interactive");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(harness.pauseCalls).toEqual([true, false, false, true]);
    expect(harness.controller.phase).toEqual({ kind: "winding_down" });

    unpauseWorks = true;
    harness.controller.handleQuitAnswer("keep_open");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(harness.pauseCalls).toEqual([true, false, false, true, false]);
  });

  it("gives up unpausing after five tries", async () => {
    const harness = await startWindDown({
      setJobsPaused: (paused) =>
        Promise.resolve(paused ? jobsResult(TRACKING) : { kind: "unreachable" as const }),
    });

    harness.controller.handleQuitAnswer("keep_open");
    await harness.quit;
    await vi.advanceTimersByTimeAsync(60_000);

    expect(harness.pauseCalls).toEqual([true, false, false, false, false, false]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
