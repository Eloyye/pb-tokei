import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_STDERR_TAIL_LINES, StderrTailBuffer } from "./log.js";
import type { SupervisorError } from "./supervisor.js";

const UV_INSTALL_URL = "https://docs.astral.sh/uv/getting-started/installation/";

export type BackendKind = "uv" | "bundled";

export type StartupFailure =
  | { readonly kind: "port_in_use"; readonly port: number }
  | { readonly kind: "uv_missing"; readonly detail: string }
  | { readonly kind: "frontend_stale"; readonly stderrTail: readonly string[] }
  | {
      readonly kind: "backend_failed";
      readonly error: SupervisorError;
      readonly logFilePath?: string;
    };

export type FrontEndCheckResult =
  | { readonly kind: "ok" }
  | { readonly kind: "uv_missing"; readonly detail: string }
  | { readonly kind: "frontend_stale"; readonly stderrTail: readonly string[] }
  | {
      readonly kind: "failed";
      readonly exitCode: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly stderrTail: readonly string[];
    };

export interface FrontEndCheckOptions {
  readonly command: string;
  readonly repoRoot: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface StartupDialogContent {
  readonly title: string;
  readonly message: string;
  readonly detail: string;
}

export interface UnexpectedExitInfo {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderrTail: readonly string[];
  readonly logFilePath?: string;
}

function hasErrnoCode(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function isDirectory(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function mentionsFrontEndStale(lines: readonly string[]): boolean {
  const joined = lines.join("\n").toLowerCase();
  return (
    joined.includes("pb-tokei dev update") ||
    joined.includes("front end is not built") ||
    joined.includes("front end is stale")
  );
}

export function checkFrontEndFresh(options: FrontEndCheckOptions): Promise<FrontEndCheckResult> {
  const webDir = path.join(options.repoRoot, "web");
  if (!isDirectory(webDir)) {
    return Promise.resolve({ kind: "ok" });
  }

  return new Promise((resolve) => {
    const stderrBuffer = new StderrTailBuffer(DEFAULT_STDERR_TAIL_LINES);
    const child = spawn(
      options.command,
      ["run", "python", "-m", "pb_tokei.annotate.frontend", "check"],
      {
        cwd: options.repoRoot,
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );

    let settled = false;

    child.stdout.resume();
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderrBuffer.push(chunk);
    });

    child.once("error", (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      if (hasErrnoCode(error) && error.code === "ENOENT") {
        resolve({ kind: "uv_missing", detail: error.message });
        return;
      }
      resolve({
        kind: "failed",
        exitCode: null,
        signal: null,
        stderrTail: [error.message],
      });
    });

    child.once("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) {
        return;
      }
      settled = true;
      if (code === 0) {
        resolve({ kind: "ok" });
        return;
      }
      const stderrTail = stderrBuffer.tail();
      if (mentionsFrontEndStale(stderrTail)) {
        resolve({ kind: "frontend_stale", stderrTail });
        return;
      }
      resolve({ kind: "failed", exitCode: code, signal, stderrTail });
    });
  });
}

export function classifySupervisorError(
  error: SupervisorError,
  logFilePath?: string,
  backendKind: BackendKind = "uv",
): StartupFailure {
  if (backendKind === "uv" && error.kind === "spawn_failed" && error.code === "ENOENT") {
    return { kind: "uv_missing", detail: error.message };
  }
  if (error.kind === "early_exit" && mentionsFrontEndStale(error.stderrTail)) {
    return { kind: "frontend_stale", stderrTail: error.stderrTail };
  }
  if (logFilePath !== undefined) {
    return { kind: "backend_failed", error, logFilePath };
  }
  return { kind: "backend_failed", error };
}

export function frontEndCheckToStartupFailure(
  result: Exclude<FrontEndCheckResult, { readonly kind: "ok" }>,
  logFilePath?: string,
): StartupFailure {
  switch (result.kind) {
    case "uv_missing":
      return { kind: "uv_missing", detail: result.detail };
    case "frontend_stale":
      return { kind: "frontend_stale", stderrTail: result.stderrTail };
    case "failed": {
      const error: SupervisorError = {
        kind: "early_exit",
        exitCode: result.exitCode,
        signal: result.signal,
        stderrTail: result.stderrTail,
      };
      if (logFilePath !== undefined) {
        return { kind: "backend_failed", error, logFilePath };
      }
      return { kind: "backend_failed", error };
    }
    default: {
      const exhaustive: never = result;
      return exhaustive;
    }
  }
}

function formatExitReason(exitCode: number | null, signal: NodeJS.Signals | null): string {
  return signal !== null ? `signal ${signal}` : `exit code ${exitCode ?? "unknown"}`;
}

function summarizeBackendError(error: SupervisorError): string {
  switch (error.kind) {
    case "spawn_failed":
      return `Could not start the annotation server: ${error.message}`;
    case "early_exit": {
      const reason = formatExitReason(error.exitCode, error.signal);
      return `The annotation server exited during startup (${reason}).`;
    }
    case "health_timeout": {
      const seconds = Math.max(1, Math.round(error.timeoutMs / 1000));
      return `The annotation server did not become ready within ${seconds} seconds.`;
    }
    case "stopped_during_start":
      return "The annotation server was stopped before startup completed.";
    default: {
      const exhaustive: never = error;
      return exhaustive;
    }
  }
}

export function formatUnexpectedExitDialog(info: UnexpectedExitInfo): StartupDialogContent {
  const reason = formatExitReason(info.exitCode, info.signal);
  const tailLines = info.stderrTail.slice(-DEFAULT_STDERR_TAIL_LINES);
  const detailParts: string[] = [];
  if (tailLines.length > 0) {
    detailParts.push(tailLines.join("\n"));
  }
  if (info.logFilePath !== undefined) {
    detailParts.push(`Log file: ${info.logFilePath}`);
  }
  return {
    title: "pb-tokei server stopped unexpectedly",
    message: `The annotation server stopped unexpectedly (${reason}).`,
    detail: detailParts.join("\n\n"),
  };
}

export function formatStartupDialog(failure: StartupFailure): StartupDialogContent {
  switch (failure.kind) {
    case "port_in_use":
      return {
        title: "pb-tokei cannot start",
        message: `Port ${failure.port} is in use, probably by another pb-tokei desktop or annotate server.`,
        detail: "Close the other server and try starting pb-tokei again.",
      };
    case "uv_missing":
      return {
        title: "uv is required",
        message: `Could not find uv on your PATH. Install uv (${UV_INSTALL_URL}) and try again.`,
        detail: failure.detail,
      };
    case "frontend_stale":
      return {
        title: "Web front end is missing or stale",
        message: "The built web front end is missing or stale. Run `uv run pb-tokei dev update`.",
        detail: failure.stderrTail.join("\n"),
      };
    case "backend_failed": {
      const detailParts: string[] = [];
      if (failure.error.stderrTail.length > 0) {
        detailParts.push(failure.error.stderrTail.join("\n"));
      }
      if (failure.logFilePath !== undefined) {
        detailParts.push(`Log file: ${failure.logFilePath}`);
      }
      return {
        title: "pb-tokei server failed to start",
        message: summarizeBackendError(failure.error),
        detail: detailParts.join("\n\n"),
      };
    }
    default: {
      const exhaustive: never = failure;
      return exhaustive;
    }
  }
}
