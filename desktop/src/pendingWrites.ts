const DEFAULT_DRAIN_TIMEOUT_MS = 2_000;
const DEFAULT_DRAIN_SETTLE_MS = 50;
const READ_ONLY_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export interface WaitForDrainOptions {
  readonly timeoutMs?: number;
  readonly settleMs?: number;
}

interface DrainWaiter {
  readonly onWriteStarted: () => void;
  readonly onWriteEnded: () => void;
}

export class PendingWriteTracker {
  private readonly inFlight = new Set<number>();
  private readonly waiters = new Set<DrainWaiter>();

  get pendingCount(): number {
    return this.inFlight.size;
  }

  onRequestStart(id: number, method: string): void {
    if (READ_ONLY_METHODS.has(method.toUpperCase())) {
      return;
    }
    this.inFlight.add(id);
    for (const waiter of this.waiters) {
      waiter.onWriteStarted();
    }
  }

  onRequestEnd(id: number): void {
    if (!this.inFlight.delete(id)) {
      return;
    }
    if (this.inFlight.size === 0) {
      for (const waiter of this.waiters) {
        waiter.onWriteEnded();
      }
    }
  }

  waitForDrain(options: WaitForDrainOptions = {}): Promise<void> {
    const timeoutMs = Math.max(0, options.timeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS);
    const settleMs = Math.max(0, Math.min(timeoutMs, options.settleMs ?? DEFAULT_DRAIN_SETTLE_MS));

    if (timeoutMs === 0) {
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      let done = false;
      let sawWrite = this.inFlight.size > 0;
      let timeoutTimer: NodeJS.Timeout | undefined;
      let settleTimer: NodeJS.Timeout | undefined;

      const clearSettleTimer = (): void => {
        if (settleTimer !== undefined) {
          clearTimeout(settleTimer);
          settleTimer = undefined;
        }
      };

      const finish = (): void => {
        if (done) {
          return;
        }
        done = true;
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
        clearSettleTimer();
        this.waiters.delete(waiter);
        resolve();
      };

      const waiter: DrainWaiter = {
        onWriteStarted: () => {
          sawWrite = true;
          clearSettleTimer();
        },
        onWriteEnded: () => {
          if (sawWrite && this.inFlight.size === 0) {
            finish();
          }
        },
      };

      this.waiters.add(waiter);

      if (!sawWrite) {
        if (settleMs === 0) {
          finish();
          return;
        }
        settleTimer = setTimeout(() => {
          settleTimer = undefined;
          if (this.inFlight.size === 0) {
            finish();
          }
        }, settleMs);
      }

      timeoutTimer = setTimeout(() => {
        timeoutTimer = undefined;
        finish();
      }, timeoutMs);
    });
  }
}
