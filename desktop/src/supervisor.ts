import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import { APP_HOST } from "./cli.js";
import { DEFAULT_STDERR_TAIL_LINES, StderrTailBuffer, type LogSink } from "./log.js";

export const DEFAULT_HEALTH_PATH = "/api/rally-log";
export const DEFAULT_POLL_INTERVAL_MS = 100;
export const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
export const DEFAULT_GRACE_PERIOD_MS = 10_000;

const CLOSE_DRAIN_FALLBACK_MS = 250;
const PROCESS_GROUP_POLL_INTERVAL_MS = 25;
const POST_KILL_FALLBACK_MS = 2_000;

export type SupervisorError =
  | {
      readonly kind: "spawn_failed";
      readonly code: string | undefined;
      readonly message: string;
      readonly stderrTail: readonly string[];
    }
  | {
      readonly kind: "early_exit";
      readonly exitCode: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly stderrTail: readonly string[];
    }
  | {
      readonly kind: "health_timeout";
      readonly timeoutMs: number;
      readonly stderrTail: readonly string[];
    }
  | {
      readonly kind: "stopped_during_start";
      readonly stderrTail: readonly string[];
    };

export type SupervisorState =
  | { readonly kind: "idle" }
  | { readonly kind: "starting"; readonly pid: number | undefined }
  | { readonly kind: "running"; readonly pid: number | undefined }
  | { readonly kind: "stopping"; readonly pid: number | undefined }
  | { readonly kind: "stopped" }
  | { readonly kind: "failed"; readonly error: SupervisorError };

export class BackendSupervisorError extends Error {
  readonly detail: SupervisorError;

  constructor(detail: SupervisorError) {
    super(formatSupervisorErrorMessage(detail));
    this.name = "BackendSupervisorError";
    this.detail = detail;
  }
}

export interface BackendSupervisorOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly port: number;
  readonly host?: string;
  readonly healthPath?: string;
  readonly pollIntervalMs?: number;
  readonly startupTimeoutMs?: number;
  readonly gracePeriodMs?: number;
  readonly logSink?: LogSink;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly onUnexpectedExit?: (exitCode: number | null, signal: NodeJS.Signals | null) => void;
  readonly killWindowsTree?: (pid: number) => Promise<void> | void;
}

function formatSupervisorErrorMessage(detail: SupervisorError): string {
  switch (detail.kind) {
    case "spawn_failed":
      return `Failed to spawn backend: ${detail.message}`;
    case "early_exit": {
      const reason =
        detail.signal !== null
          ? `signal ${detail.signal}`
          : `exit code ${detail.exitCode ?? "unknown"}`;
      return `Backend exited before becoming healthy (${reason})`;
    }
    case "health_timeout":
      return `Backend did not become healthy within ${detail.timeoutMs}ms`;
    case "stopped_during_start":
      return "Backend was stopped before startup completed";
    default: {
      const exhaustive: never = detail;
      return exhaustive;
    }
  }
}

function hasErrnoCode(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function isPosixProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error: unknown) {
    if (hasErrnoCode(error) && error.code === "ESRCH") {
      return false;
    }
    return true;
  }
}

function sendPosixSignal(child: ChildProcess, pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error: unknown) {
    if (hasErrnoCode(error) && error.code === "ESRCH") {
      return;
    }
    child.kill(signal);
  }
}

function defaultKillWindowsTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    killer.once("error", () => resolve());
    killer.once("close", () => resolve());
  });
}

export class BackendSupervisor {
  private readonly command: string;
  private readonly args: readonly string[];
  private readonly cwd: string;
  private readonly port: number;
  private readonly host: string;
  private readonly healthPath: string;
  private readonly pollIntervalMs: number;
  private readonly startupTimeoutMs: number;
  private readonly gracePeriodMs: number;
  private readonly logSink: LogSink | undefined;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly onUnexpectedExit:
    | ((exitCode: number | null, signal: NodeJS.Signals | null) => void)
    | undefined;
  private readonly killWindowsTree: (pid: number) => Promise<void> | void;
  private readonly stderrBuffer = new StderrTailBuffer(DEFAULT_STDERR_TAIL_LINES);

  private currentState: SupervisorState = { kind: "idle" };
  private child: ChildProcess | null = null;
  private stopPromise: Promise<void> | null = null;
  private terminationPromise: Promise<void> | null = null;
  private cancelStartup: (() => void) | null = null;
  private rejectStartup: ((error: BackendSupervisorError) => void) | null = null;

  constructor(options: BackendSupervisorOptions) {
    this.command = options.command;
    this.args = [...options.args];
    this.cwd = options.cwd;
    this.port = options.port;
    this.host = options.host ?? APP_HOST;
    this.healthPath = options.healthPath ?? DEFAULT_HEALTH_PATH;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.gracePeriodMs = options.gracePeriodMs ?? DEFAULT_GRACE_PERIOD_MS;
    this.logSink = options.logSink;
    this.env = options.env;
    this.platform = options.platform ?? process.platform;
    this.onUnexpectedExit = options.onUnexpectedExit;
    this.killWindowsTree = options.killWindowsTree ?? defaultKillWindowsTree;
  }

  get state(): SupervisorState {
    return this.currentState;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  stderrTail(): readonly string[] {
    return this.logSink ? this.logSink.stderrTail() : this.stderrBuffer.tail();
  }

  start(): Promise<void> {
    if (this.currentState.kind !== "idle") {
      return Promise.reject(
        new Error(`Cannot start supervisor from state "${this.currentState.kind}"`),
      );
    }

    const child = spawn(this.command, [...this.args], {
      cwd: this.cwd,
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: this.platform !== "win32",
      windowsHide: true,
    });

    this.child = child;
    this.currentState = { kind: "starting", pid: child.pid };

    child.stdin.on("error", () => {
      // Ignore EPIPE if the child exits while stdin is open or closing.
    });

    child.stdout.on("data", (chunk: Buffer | string) => {
      this.logSink?.writeStdout(chunk);
    });

    child.stderr.on("data", (chunk: Buffer | string) => {
      this.stderrBuffer.push(chunk);
      this.logSink?.writeStderr(chunk);
    });

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let pollTimer: NodeJS.Timeout | undefined;
      let startupTimer: NodeJS.Timeout | undefined;
      let earlyExitDrainTimer: NodeJS.Timeout | undefined;
      let activeProbe: http.ClientRequest | null = null;
      let exitInfo: {
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
      } | null = null;

      const clearStartupResources = (): void => {
        if (pollTimer !== undefined) {
          clearTimeout(pollTimer);
          pollTimer = undefined;
        }
        if (startupTimer !== undefined) {
          clearTimeout(startupTimer);
          startupTimer = undefined;
        }
        if (earlyExitDrainTimer !== undefined) {
          clearTimeout(earlyExitDrainTimer);
          earlyExitDrainTimer = undefined;
        }
        if (activeProbe !== null) {
          activeProbe.destroy();
          activeProbe = null;
        }
      };

      const finishStartResolve = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearStartupResources();
        this.cancelStartup = null;
        this.rejectStartup = null;
        this.currentState = { kind: "running", pid: child.pid };
        resolve();
      };

      const finishStartReject = (
        detail: SupervisorError,
        nextState: SupervisorState = { kind: "failed", error: detail },
      ): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearStartupResources();
        this.cancelStartup = null;
        this.rejectStartup = null;
        this.currentState = nextState;
        this.child = null;
        if (child.stdin !== null && !child.stdin.destroyed) {
          child.stdin.destroy();
        }
        child.stdout?.destroy();
        child.stderr?.destroy();
        reject(new BackendSupervisorError(detail));
      };

      this.cancelStartup = clearStartupResources;
      this.rejectStartup = (error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearStartupResources();
        this.cancelStartup = null;
        this.rejectStartup = null;
        reject(error);
      };

      const onSpawnError = (error: Error): void => {
        if (settled) {
          return;
        }
        const detail: SupervisorError = {
          kind: "spawn_failed",
          code: hasErrnoCode(error) ? error.code : undefined,
          message: error.message,
          stderrTail: this.stderrTail(),
        };
        finishStartReject(detail);
      };

      const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
        exitInfo = { code, signal };
        if (this.currentState.kind !== "starting" || settled) {
          return;
        }
        if (pollTimer !== undefined) {
          clearTimeout(pollTimer);
          pollTimer = undefined;
        }
        if (activeProbe !== null) {
          activeProbe.destroy();
          activeProbe = null;
        }
        earlyExitDrainTimer = setTimeout(() => {
          earlyExitDrainTimer = undefined;
          if (settled || this.currentState.kind !== "starting") {
            return;
          }
          const detail: SupervisorError = {
            kind: "early_exit",
            exitCode: code,
            signal,
            stderrTail: this.stderrTail(),
          };
          finishStartReject(detail);
        }, CLOSE_DRAIN_FALLBACK_MS);
      };

      const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (this.currentState.kind === "starting" && !settled) {
          const detail: SupervisorError = {
            kind: "early_exit",
            exitCode: code ?? exitInfo?.code ?? null,
            signal: signal ?? exitInfo?.signal ?? null,
            stderrTail: this.stderrTail(),
          };
          finishStartReject(detail);
          return;
        }

        if (this.currentState.kind === "running") {
          this.currentState = { kind: "stopped" };
          this.child = null;
          this.onUnexpectedExit?.(code, signal);
        }
      };

      child.once("error", onSpawnError);
      child.once("exit", onExit);
      child.once("close", onClose);

      const deadline = Date.now() + this.startupTimeoutMs;

      const schedulePoll = (): void => {
        if (settled || this.currentState.kind !== "starting" || exitInfo !== null) {
          return;
        }
        pollTimer = setTimeout(() => {
          pollTimer = undefined;
          runProbe();
        }, this.pollIntervalMs);
      };

      const runProbe = (): void => {
        if (settled || this.currentState.kind !== "starting" || exitInfo !== null) {
          return;
        }
        const remainingMs = Math.max(50, deadline - Date.now());
        const probeTimeoutMs = Math.min(2_000, remainingMs);
        let probeDone = false;

        const finishProbe = (healthy: boolean): void => {
          if (probeDone) {
            return;
          }
          probeDone = true;
          activeProbe = null;
          if (settled || this.currentState.kind !== "starting" || exitInfo !== null) {
            return;
          }
          if (healthy) {
            finishStartResolve();
            return;
          }
          schedulePoll();
        };

        const request = http.request(
          {
            hostname: this.host,
            port: this.port,
            path: this.healthPath,
            method: "GET",
            agent: false,
            headers: { connection: "close" },
            timeout: probeTimeoutMs,
          },
          (response) => {
            const healthy = response.statusCode === 200;
            response.resume();
            response.once("end", () => finishProbe(healthy));
            response.once("close", () => finishProbe(healthy));
            response.once("error", () => finishProbe(false));
          },
        );

        activeProbe = request;

        request.once("timeout", () => {
          request.destroy();
          finishProbe(false);
        });

        request.once("error", () => {
          finishProbe(false);
        });

        request.end();
      };

      startupTimer = setTimeout(() => {
        startupTimer = undefined;
        if (settled || this.currentState.kind !== "starting") {
          return;
        }
        clearStartupResources();
        this.currentState = { kind: "stopping", pid: child.pid };
        void this.terminateChild(child).then(() => {
          const detail: SupervisorError = {
            kind: "health_timeout",
            timeoutMs: this.startupTimeoutMs,
            stderrTail: this.stderrTail(),
          };
          const nextState: SupervisorState =
            this.stopPromise !== null ? { kind: "stopped" } : { kind: "failed", error: detail };
          finishStartReject(detail, nextState);
        });
      }, this.startupTimeoutMs);

      runProbe();
    });
  }

  stop(): Promise<void> {
    if (this.stopPromise !== null) {
      return this.stopPromise;
    }

    if (
      this.currentState.kind === "idle" ||
      this.currentState.kind === "stopped" ||
      this.currentState.kind === "failed"
    ) {
      return Promise.resolve();
    }

    const child = this.child;
    const wasStarting = this.currentState.kind === "starting";
    const pendingStartReject = this.rejectStartup;
    this.cancelStartup?.();
    this.cancelStartup = null;
    this.rejectStartup = null;
    this.currentState = { kind: "stopping", pid: child?.pid };

    const stopWork = (async () => {
      try {
        if (child !== null) {
          await this.terminateChild(child);
        }
      } finally {
        this.child = null;
        this.currentState = { kind: "stopped" };
        if (wasStarting && pendingStartReject !== null) {
          pendingStartReject(
            new BackendSupervisorError({
              kind: "stopped_during_start",
              stderrTail: this.stderrTail(),
            }),
          );
        }
      }
    })();

    this.stopPromise = stopWork;
    return stopWork;
  }

  private terminateChild(child: ChildProcess): Promise<void> {
    if (this.terminationPromise !== null) {
      return this.terminationPromise;
    }

    this.terminationPromise = new Promise<void>((resolve) => {
      let done = false;
      let graceTimer: NodeJS.Timeout | undefined;
      let closeFallbackTimer: NodeJS.Timeout | undefined;
      let groupPollTimer: NodeJS.Timeout | undefined;
      let postKillFallbackTimer: NodeJS.Timeout | undefined;

      const clearGraceTimer = (): void => {
        if (graceTimer !== undefined) {
          clearTimeout(graceTimer);
          graceTimer = undefined;
        }
      };

      const clearCloseFallbackTimer = (): void => {
        if (closeFallbackTimer !== undefined) {
          clearTimeout(closeFallbackTimer);
          closeFallbackTimer = undefined;
        }
      };

      const clearGroupPollTimer = (): void => {
        if (groupPollTimer !== undefined) {
          clearInterval(groupPollTimer);
          groupPollTimer = undefined;
        }
      };

      const clearPostKillFallbackTimer = (): void => {
        if (postKillFallbackTimer !== undefined) {
          clearTimeout(postKillFallbackTimer);
          postKillFallbackTimer = undefined;
        }
      };

      const finish = (): void => {
        if (done) {
          return;
        }
        done = true;
        clearGraceTimer();
        clearCloseFallbackTimer();
        clearGroupPollTimer();
        clearPostKillFallbackTimer();
        child.off("exit", onExit);
        child.off("close", onClose);
        if (child.stdin !== null && !child.stdin.destroyed) {
          child.stdin.destroy();
        }
        child.stdout?.destroy();
        child.stderr?.destroy();
        resolve();
      };

      const pid = child.pid;
      const isPosix = this.platform !== "win32";
      let childExited = child.exitCode !== null || child.signalCode !== null;
      let streamsDrained = childExited;

      const ensureGroupPoll = (): void => {
        if (done || groupPollTimer !== undefined || pid === undefined) {
          return;
        }
        groupPollTimer = setInterval(() => {
          checkPosixCompletion();
        }, PROCESS_GROUP_POLL_INTERVAL_MS);
      };

      const checkPosixCompletion = (): void => {
        if (done || !childExited || pid === undefined) {
          return;
        }
        if (!isPosixProcessGroupAlive(pid)) {
          clearGraceTimer();
          clearGroupPollTimer();
          if (streamsDrained) {
            finish();
          }
          return;
        }
        ensureGroupPoll();
      };

      const onClose = (): void => {
        childExited = true;
        streamsDrained = true;
        clearCloseFallbackTimer();
        if (!isPosix) {
          finish();
          return;
        }
        checkPosixCompletion();
      };

      const onExit = (): void => {
        childExited = true;
        if (!isPosix) {
          clearGraceTimer();
          closeFallbackTimer = setTimeout(finish, CLOSE_DRAIN_FALLBACK_MS);
          return;
        }
        closeFallbackTimer = setTimeout(() => {
          closeFallbackTimer = undefined;
          streamsDrained = true;
          checkPosixCompletion();
        }, CLOSE_DRAIN_FALLBACK_MS);
        checkPosixCompletion();
      };

      if (pid === undefined) {
        finish();
        return;
      }

      if (childExited && (!isPosix || !isPosixProcessGroupAlive(pid))) {
        finish();
        return;
      }

      if (!childExited) {
        child.once("close", onClose);
        child.once("exit", onExit);

        if (child.stdin !== null && !child.stdin.destroyed) {
          child.stdin.end();
        }
      }

      if (isPosix) {
        sendPosixSignal(child, pid, "SIGTERM");
        if (childExited) {
          ensureGroupPoll();
        }
      }

      graceTimer = setTimeout(() => {
        graceTimer = undefined;
        if (done) {
          return;
        }
        const childStillAlive = child.exitCode === null && child.signalCode === null;
        if (!isPosix) {
          if (!childStillAlive) {
            return;
          }
          void Promise.resolve(this.killWindowsTree(pid)).catch(() => {});
          return;
        }

        if (!childStillAlive && !isPosixProcessGroupAlive(pid)) {
          checkPosixCompletion();
          return;
        }

        sendPosixSignal(child, pid, "SIGKILL");
        ensureGroupPoll();
        postKillFallbackTimer = setTimeout(finish, POST_KILL_FALLBACK_MS);
      }, this.gracePeriodMs);
    });

    return this.terminationPromise;
  }
}
