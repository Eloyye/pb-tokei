import type { BackgroundJob, JobsCheckResult } from "./jobs.js";
import {
  formatSuspendJobsDialog,
  formatUnsavedChangesDialog,
  type ConfirmDialogContent,
  type QuitDialogChoice,
} from "./quitDialogs.js";
import { quitStatus, type QuitAnswer, type QuitStatus } from "./quitStatus.js";

export type { QuitDialogChoice } from "./quitDialogs.js";

export const DEFAULT_QUIT_RETRY_INTERVAL_MS = 250;
export const DEFAULT_QUIT_SAVE_WAIT_TIMEOUT_MS = 5_000;
const DEFAULT_JOBS_POLL_INTERVAL_MS = 500;
const DEFAULT_BAR_SHOWN_TIMEOUT_MS = 1_500;

const PAUSE_ATTEMPTS = 3;
const UNPAUSE_ATTEMPTS = 5;

export type QuitTrigger = "interactive" | "shutdown";

export type QuitPhase =
  | { readonly kind: "idle" }
  | { readonly kind: "checking_jobs"; readonly trigger: QuitTrigger }
  | { readonly kind: "winding_down" }
  | { readonly kind: "confirming_jobs" }
  | { readonly kind: "closing_window"; readonly trigger: QuitTrigger }
  | { readonly kind: "confirming_unsaved" }
  | { readonly kind: "stopping_backend"; readonly exitCode: number }
  | { readonly kind: "exited"; readonly exitCode: number };

export interface QuitWindow {
  isDestroyed(): boolean;
  close(): void;
  destroy(): void;
  sendQuitStatus(status: QuitStatus | null): void;
  readSaveFailureReason(): Promise<string | null>;
}

export interface QuitFlowDeps {
  readonly getMainWindow: () => QuitWindow | null;
  readonly closeLoadingWindow: () => void;
  readonly isBackendRunning: () => boolean;
  readonly focusWindow: () => void;
  readonly setJobsPaused: (paused: boolean) => Promise<JobsCheckResult>;
  readonly fetchActiveJobs: () => Promise<JobsCheckResult>;
  readonly confirmQuitWithJobs: (
    content: ConfirmDialogContent,
    signal: AbortSignal,
  ) => Promise<QuitDialogChoice>;
  readonly confirmQuitWithUnsaved: (
    content: ConfirmDialogContent,
    signal: AbortSignal,
  ) => Promise<QuitDialogChoice>;
  readonly waitForPendingPageRequests: () => Promise<void>;
  readonly stopSupervisor: () => Promise<void>;
  readonly closeLog: () => void;
  readonly exit: (code: number) => void;
  readonly onReturnedToIdle?: () => void;
  readonly retryIntervalMs?: number;
  readonly saveWaitTimeoutMs?: number;
  readonly jobsPollIntervalMs?: number;
  readonly barShownTimeoutMs?: number;
  readonly now?: () => number;
}

type WindDownOutcome =
  | { readonly kind: "quit" }
  | { readonly kind: "keep_open" }
  | { readonly kind: "bar_not_shown"; readonly jobCount: number };

type CloseWaitOutcome = "closed" | "timed_out" | "aborted";

interface ActiveCloseWaiter {
  onWillPreventUnload(): void;
  onClosed(): void;
  abort(): void;
}

const unreachable = (): JobsCheckResult => ({ kind: "unreachable" });

function raceWithAbort<T>(work: Promise<T>, signal: AbortSignal, onAbortValue: T): Promise<T> {
  if (signal.aborted) {
    work.catch(() => {});
    return Promise.resolve(onAbortValue);
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(onAbortValue);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export class QuitFlowController {
  private readonly deps: QuitFlowDeps;
  private readonly retryIntervalMs: number;
  private readonly saveWaitTimeoutMs: number;
  private readonly jobsPollIntervalMs: number;
  private readonly barShownTimeoutMs: number;
  private readonly now: () => number;

  private currentPhase: QuitPhase = { kind: "idle" };
  private activeQuitPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private closeWaiter: ActiveCloseWaiter | null = null;
  private windDownAnswer: ((answer: QuitAnswer) => void) | null = null;
  private unpausing: Promise<void> = Promise.resolve();
  private interruptAbortController: AbortController | null = null;
  private shutdownRequested = false;

  constructor(deps: QuitFlowDeps) {
    this.deps = deps;
    this.retryIntervalMs = Math.max(1, deps.retryIntervalMs ?? DEFAULT_QUIT_RETRY_INTERVAL_MS);
    this.saveWaitTimeoutMs = Math.max(
      1,
      deps.saveWaitTimeoutMs ?? DEFAULT_QUIT_SAVE_WAIT_TIMEOUT_MS,
    );
    this.jobsPollIntervalMs = deps.jobsPollIntervalMs ?? DEFAULT_JOBS_POLL_INTERVAL_MS;
    this.barShownTimeoutMs = deps.barShownTimeoutMs ?? DEFAULT_BAR_SHOWN_TIMEOUT_MS;
    this.now = deps.now ?? Date.now;
  }

  get phase(): QuitPhase {
    return this.currentPhase;
  }

  isQuitting(): boolean {
    return this.currentPhase.kind !== "idle";
  }

  shouldPreventMainWindowClose(): boolean {
    return (
      this.currentPhase.kind !== "closing_window" &&
      this.currentPhase.kind !== "stopping_backend" &&
      this.currentPhase.kind !== "exited"
    );
  }

  handleBeforeQuit(): boolean {
    if (this.currentPhase.kind === "exited") {
      return false;
    }
    void this.requestQuit("interactive");
    return true;
  }

  handleWillPreventUnload(): void {
    if (this.currentPhase.kind !== "closing_window") {
      return;
    }
    this.closeWaiter?.onWillPreventUnload();
  }

  handleMainWindowClosed(): void {
    if (this.currentPhase.kind !== "closing_window") {
      return;
    }
    this.closeWaiter?.onClosed();
  }

  handleQuitAnswer(answer: QuitAnswer): void {
    this.windDownAnswer?.(answer);
  }

  requestQuit(trigger: QuitTrigger): Promise<void> {
    if (this.currentPhase.kind === "exited") {
      return Promise.resolve();
    }

    if (this.stopPromise !== null) {
      return this.stopPromise;
    }

    if (this.activeQuitPromise !== null) {
      if (trigger === "shutdown") {
        this.shutdownRequested = true;
        if (this.currentPhase.kind === "checking_jobs") {
          this.currentPhase = { kind: "checking_jobs", trigger: "shutdown" };
        } else if (this.currentPhase.kind === "closing_window") {
          this.currentPhase = { kind: "closing_window", trigger: "shutdown" };
        }
        this.interruptAbortController?.abort();
      }
      return this.activeQuitPromise;
    }

    this.shutdownRequested = trigger === "shutdown";
    const promise = this.runQuitSequence(trigger).finally(() => {
      if (this.activeQuitPromise === promise) {
        this.activeQuitPromise = null;
      }
    });
    const phaseKind = this.phase.kind;
    if (phaseKind !== "idle" && phaseKind !== "exited") {
      this.activeQuitPromise = promise;
    }
    return promise;
  }

  forceQuit(exitCode: number): Promise<void> {
    if (this.currentPhase.kind === "exited") {
      return Promise.resolve();
    }
    if (this.stopPromise !== null) {
      return this.stopPromise;
    }

    this.interruptAbortController?.abort();
    this.interruptAbortController = null;
    this.closeWaiter?.abort();
    this.closeWaiter = null;

    this.currentPhase = { kind: "stopping_backend", exitCode };
    this.deps.closeLoadingWindow();
    const win = this.deps.getMainWindow();
    if (win !== null && !win.isDestroyed()) {
      win.destroy();
    }

    return this.stopBackendAndExit(exitCode, false);
  }

  private isStoppingOrExited(): boolean {
    return this.currentPhase.kind === "stopping_backend" || this.currentPhase.kind === "exited";
  }

  private returnToIdle(): void {
    this.currentPhase = { kind: "idle" };
    this.activeQuitPromise = null;
    this.shutdownRequested = false;
    this.sendQuitStatus(null);
    this.unpausing = this.unpauseJobs().catch(() => {});
    this.deps.onReturnedToIdle?.();
  }

  private async pauseJobs(): Promise<JobsCheckResult> {
    let result = unreachable();
    for (let attempt = 0; attempt < PAUSE_ATTEMPTS; attempt += 1) {
      result = await this.deps.setJobsPaused(true).catch(unreachable);
      if (result.kind === "ok" || this.shutdownRequested || !this.deps.isBackendRunning()) {
        break;
      }
    }
    return result;
  }

  private async unpauseJobs(): Promise<void> {
    for (let attempt = 0; attempt < UNPAUSE_ATTEMPTS; attempt += 1) {
      if (this.isQuitting() || !this.deps.isBackendRunning()) {
        return;
      }
      const result = await this.deps.setJobsPaused(false).catch(unreachable);
      if (result.kind === "ok") {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, this.jobsPollIntervalMs));
    }
  }

  private sendQuitStatus(status: QuitStatus | null): void {
    const win = this.deps.getMainWindow();
    if (win !== null && !win.isDestroyed()) {
      win.sendQuitStatus(status);
    }
  }

  private async finishRunningJobs(jobs: readonly BackgroundJob[]): Promise<QuitDialogChoice> {
    const status = quitStatus(jobs);
    if (status === null) {
      return "quit_anyway";
    }
    this.currentPhase = { kind: "winding_down" };
    this.deps.focusWindow();
    const outcome = await this.runInterruptible<WindDownOutcome>(
      (signal) => this.windDown(jobs.length, status, signal),
      { kind: "quit" },
    );
    if (outcome.kind !== "bar_not_shown") {
      return outcome.kind === "keep_open" ? "cancel" : "quit_anyway";
    }
    this.currentPhase = { kind: "confirming_jobs" };
    return this.runInterruptible(
      (signal) => this.deps.confirmQuitWithJobs(formatSuspendJobsDialog(outcome.jobCount), signal),
      "quit_anyway",
    );
  }

  private windDown(
    initialJobCount: number,
    initialStatus: QuitStatus,
    signal: AbortSignal,
  ): Promise<WindDownOutcome> {
    return new Promise((resolve) => {
      let jobCount = initialJobCount;
      let pollTimer: NodeJS.Timeout | undefined;

      const finish = (outcome: WindDownOutcome): void => {
        clearTimeout(pollTimer);
        clearTimeout(shownTimer);
        this.windDownAnswer = null;
        resolve(outcome);
      };

      const poll = async (): Promise<void> => {
        const result = await this.deps.fetchActiveJobs().catch(unreachable);
        if (this.windDownAnswer !== onAnswer) {
          return;
        }
        if (!this.deps.isBackendRunning()) {
          finish({ kind: "quit" });
          return;
        }
        if (result.kind === "ok") {
          const status = quitStatus(result.jobs);
          if (status === null) {
            finish({ kind: "quit" });
            return;
          }
          jobCount = result.jobs.length;
          this.sendQuitStatus(status);
        }
        schedulePoll();
      };
      const schedulePoll = (): void => {
        pollTimer = setTimeout(() => void poll(), this.jobsPollIntervalMs);
      };

      const onAnswer = (answer: QuitAnswer): void => {
        switch (answer) {
          case "shown":
            clearTimeout(shownTimer);
            return;
          case "quit_now":
            finish({ kind: "quit" });
            return;
          case "keep_open":
            finish({ kind: "keep_open" });
            return;
          default: {
            const exhaustive: never = answer;
            return exhaustive;
          }
        }
      };

      const shownTimer = setTimeout(
        () => finish({ kind: "bar_not_shown", jobCount }),
        this.barShownTimeoutMs,
      );
      this.windDownAnswer = onAnswer;
      signal.addEventListener("abort", () => finish({ kind: "quit" }), { once: true });
      this.sendQuitStatus(initialStatus);
      schedulePoll();
    });
  }

  private async runInterruptible<T>(
    start: (signal: AbortSignal) => Promise<T>,
    onAbortValue: T,
  ): Promise<T> {
    if (this.shutdownRequested || this.isStoppingOrExited()) {
      return onAbortValue;
    }
    const abortController = new AbortController();
    this.interruptAbortController = abortController;
    try {
      return await raceWithAbort(
        start(abortController.signal),
        abortController.signal,
        onAbortValue,
      );
    } finally {
      if (this.interruptAbortController === abortController) {
        this.interruptAbortController = null;
      }
    }
  }

  private async runQuitSequence(initialTrigger: QuitTrigger): Promise<void> {
    let trigger: QuitTrigger = initialTrigger;

    try {
      if (trigger === "interactive" && this.deps.isBackendRunning()) {
        this.currentPhase = { kind: "checking_jobs", trigger };
        await this.unpausing;
        const jobsResult = await this.pauseJobs();

        if (this.isStoppingOrExited()) {
          return this.stopPromise ?? Promise.resolve();
        }

        if (this.shutdownRequested || this.currentPhase.trigger === "shutdown") {
          trigger = "shutdown";
        } else if (jobsResult.kind === "ok") {
          const choice = await this.finishRunningJobs(jobsResult.jobs);

          if (this.isStoppingOrExited()) {
            return this.stopPromise ?? Promise.resolve();
          }

          if (this.shutdownRequested) {
            trigger = "shutdown";
          } else if (choice === "cancel") {
            this.returnToIdle();
            return;
          }
        }
      }

      this.deps.closeLoadingWindow();

      let closedGracefully = false;
      const win = this.deps.getMainWindow();
      if (win !== null && !win.isDestroyed()) {
        const outcome = await this.waitForMainWindowClose(win, trigger);

        if (this.isStoppingOrExited() || outcome === "aborted") {
          return this.stopPromise ?? Promise.resolve();
        }

        if (this.shutdownRequested) {
          trigger = "shutdown";
        } else if (this.currentPhase.kind === "closing_window") {
          trigger = this.currentPhase.trigger;
        }

        if (outcome === "closed" || win.isDestroyed()) {
          closedGracefully = true;
        } else if (trigger === "shutdown") {
          win.destroy();
        } else {
          this.currentPhase = { kind: "confirming_unsaved" };
          const reason = await this.runInterruptible(
            () => win.readSaveFailureReason().catch(() => null),
            null,
          );

          if (this.isStoppingOrExited()) {
            return this.stopPromise ?? Promise.resolve();
          }

          if (win.isDestroyed()) {
            closedGracefully = true;
          } else if (this.shutdownRequested) {
            win.destroy();
          } else {
            const choice = await this.runInterruptible(
              (signal) =>
                this.deps.confirmQuitWithUnsaved(formatUnsavedChangesDialog(reason), signal),
              "quit_anyway",
            );

            if (this.isStoppingOrExited()) {
              return this.stopPromise ?? Promise.resolve();
            }

            if (win.isDestroyed()) {
              closedGracefully = true;
            } else if (choice === "cancel" && !this.shutdownRequested) {
              this.returnToIdle();
              return;
            } else {
              win.destroy();
            }
          }
        }
      }

      this.currentPhase = { kind: "stopping_backend", exitCode: 0 };
      return this.stopBackendAndExit(0, closedGracefully);
    } catch {
      if (this.isStoppingOrExited()) {
        return this.stopPromise ?? Promise.resolve();
      }
      if (this.shutdownRequested) {
        const win = this.deps.getMainWindow();
        if (win !== null && !win.isDestroyed()) {
          win.destroy();
        }
        this.currentPhase = { kind: "stopping_backend", exitCode: 0 };
        return this.stopBackendAndExit(0, false);
      }
      this.returnToIdle();
      return;
    }
  }

  private waitForMainWindowClose(win: QuitWindow, trigger: QuitTrigger): Promise<CloseWaitOutcome> {
    this.currentPhase = { kind: "closing_window", trigger };

    return new Promise<CloseWaitOutcome>((resolve) => {
      let settled = false;
      let retryTimer: NodeJS.Timeout | undefined;
      let deadlineTimer: NodeJS.Timeout | undefined;
      const deadline = this.now() + this.saveWaitTimeoutMs;

      const clearTimers = (): void => {
        if (retryTimer !== undefined) {
          clearTimeout(retryTimer);
          retryTimer = undefined;
        }
        if (deadlineTimer !== undefined) {
          clearTimeout(deadlineTimer);
          deadlineTimer = undefined;
        }
      };

      const finish = (outcome: CloseWaitOutcome): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimers();
        if (this.closeWaiter === waiter) {
          this.closeWaiter = null;
        }
        resolve(outcome);
      };

      const waiter: ActiveCloseWaiter = {
        onWillPreventUnload: () => {
          if (settled || retryTimer !== undefined) {
            return;
          }
          const remaining = deadline - this.now();
          if (remaining <= 0) {
            finish("timed_out");
            return;
          }
          const delay = Math.min(this.retryIntervalMs, remaining);
          retryTimer = setTimeout(() => {
            retryTimer = undefined;
            if (settled || this.currentPhase.kind !== "closing_window") {
              return;
            }
            if (win.isDestroyed()) {
              finish("closed");
              return;
            }
            win.close();
          }, delay);
        },
        onClosed: () => {
          finish("closed");
        },
        abort: () => {
          finish("aborted");
        },
      };

      this.closeWaiter = waiter;
      deadlineTimer = setTimeout(() => {
        deadlineTimer = undefined;
        finish("timed_out");
      }, this.saveWaitTimeoutMs);

      win.close();
    });
  }

  private stopBackendAndExit(exitCode: number, closedGracefully: boolean): Promise<void> {
    if (this.stopPromise !== null) {
      return this.stopPromise;
    }

    const work = (async () => {
      try {
        if (closedGracefully) {
          await this.deps.waitForPendingPageRequests().catch(() => {});
        }
        await this.deps.stopSupervisor().catch(() => {});
      } finally {
        this.deps.closeLog();
        this.currentPhase = { kind: "exited", exitCode };
        this.activeQuitPromise = null;
        this.deps.exit(exitCode);
      }
    })();

    this.stopPromise = work;
    return work;
  }
}
