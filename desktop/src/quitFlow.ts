import {
  formatRunningJobsDialog,
  formatUnsavedChangesDialog,
  type ConfirmDialogContent,
  type JobsCheckResult,
} from "./jobs.js";

export const DEFAULT_QUIT_RETRY_INTERVAL_MS = 250;
export const DEFAULT_QUIT_SAVE_WAIT_TIMEOUT_MS = 5_000;

export type QuitTrigger = "interactive" | "shutdown";

export type QuitPhase =
  | { readonly kind: "idle" }
  | { readonly kind: "checking_jobs"; readonly trigger: QuitTrigger }
  | { readonly kind: "confirming_jobs" }
  | { readonly kind: "closing_window"; readonly trigger: QuitTrigger }
  | { readonly kind: "confirming_unsaved" }
  | { readonly kind: "stopping_backend"; readonly exitCode: number }
  | { readonly kind: "exited"; readonly exitCode: number };

export type QuitDialogChoice = "quit_anyway" | "cancel";

export interface QuitWindow {
  isDestroyed(): boolean;
  close(): void;
  destroy(): void;
  readSaveFailureReason(): Promise<string | null>;
}

export interface QuitFlowDeps {
  readonly getMainWindow: () => QuitWindow | null;
  readonly closeLoadingWindow: () => void;
  readonly isBackendRunning: () => boolean;
  readonly fetchActiveJobs: () => Promise<JobsCheckResult>;
  readonly confirmQuitWithJobs: (content: ConfirmDialogContent) => Promise<QuitDialogChoice>;
  readonly confirmQuitWithUnsaved: (content: ConfirmDialogContent) => Promise<QuitDialogChoice>;
  readonly waitForPendingPageRequests: () => Promise<void>;
  readonly stopSupervisor: () => Promise<void>;
  readonly closeLog: () => void;
  readonly exit: (code: number) => void;
  readonly onReturnedToIdle?: () => void;
  readonly retryIntervalMs?: number;
  readonly saveWaitTimeoutMs?: number;
  readonly now?: () => number;
}

type CloseWaitOutcome = "closed" | "timed_out" | "aborted";

interface ActiveCloseWaiter {
  onWillPreventUnload(): void;
  onClosed(): void;
  abort(): void;
}

export class QuitFlowController {
  private readonly deps: QuitFlowDeps;
  private readonly retryIntervalMs: number;
  private readonly saveWaitTimeoutMs: number;
  private readonly now: () => number;

  private currentPhase: QuitPhase = { kind: "idle" };
  private activeQuitPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private closeWaiter: ActiveCloseWaiter | null = null;
  private shutdownRequested = false;

  constructor(deps: QuitFlowDeps) {
    this.deps = deps;
    this.retryIntervalMs = Math.max(1, deps.retryIntervalMs ?? DEFAULT_QUIT_RETRY_INTERVAL_MS);
    this.saveWaitTimeoutMs = Math.max(
      1,
      deps.saveWaitTimeoutMs ?? DEFAULT_QUIT_SAVE_WAIT_TIMEOUT_MS,
    );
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
      }
      return this.activeQuitPromise;
    }

    this.shutdownRequested = trigger === "shutdown";
    const promise = this.runQuitSequence(trigger);
    this.activeQuitPromise = promise;
    return promise;
  }

  forceQuit(exitCode: number): Promise<void> {
    if (this.currentPhase.kind === "exited") {
      return Promise.resolve();
    }
    if (this.stopPromise !== null) {
      return this.stopPromise;
    }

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
    this.deps.onReturnedToIdle?.();
  }

  private async runQuitSequence(initialTrigger: QuitTrigger): Promise<void> {
    let trigger: QuitTrigger = initialTrigger;

    try {
      if (trigger === "interactive" && this.deps.isBackendRunning()) {
        this.currentPhase = { kind: "checking_jobs", trigger };
        const jobsResult = await this.deps
          .fetchActiveJobs()
          .catch((): JobsCheckResult => ({ kind: "unreachable" }));

        if (this.isStoppingOrExited()) {
          return this.stopPromise ?? Promise.resolve();
        }

        if (this.shutdownRequested || this.currentPhase.trigger === "shutdown") {
          trigger = "shutdown";
        } else if (jobsResult.kind === "ok" && jobsResult.jobs.length > 0) {
          this.currentPhase = { kind: "confirming_jobs" };
          const choice = await this.deps.confirmQuitWithJobs(
            formatRunningJobsDialog(jobsResult.jobs, jobsResult.matchNames),
          );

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
          const reason = await win.readSaveFailureReason().catch(() => null);

          if (this.isStoppingOrExited()) {
            return this.stopPromise ?? Promise.resolve();
          }

          if (win.isDestroyed()) {
            closedGracefully = true;
          } else if (this.shutdownRequested) {
            win.destroy();
          } else {
            const choice = await this.deps.confirmQuitWithUnsaved(
              formatUnsavedChangesDialog(reason),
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
      if (!this.isStoppingOrExited()) {
        this.returnToIdle();
      }
      return this.stopPromise ?? Promise.resolve();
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
