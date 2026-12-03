import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { APP_HOST } from "./cli.js";

export const ALREADY_RUNNING_DIFFERENT_DB_MESSAGE =
  "pb-tokei desktop is already running; switch Rally Log in the app";

const DEFAULT_QUERY_TIMEOUT_MS = 2_500;
const DEFAULT_RETRY_INTERVAL_MS = 100;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const RETRYABLE_NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

export type SecondInstanceAction =
  | { readonly kind: "focus_only" }
  | { readonly kind: "warn_and_exit"; readonly message: string };

export interface SecondInstanceDbOptions {
  readonly requestedDbPath: string | null;
  readonly port: number;
  readonly host?: string;
  readonly timeoutMs?: number;
  readonly retryIntervalMs?: number;
}

type RallyLogProbeResult =
  | { readonly kind: "ok"; readonly path: string | null }
  | { readonly kind: "retryable" }
  | { readonly kind: "definitive_failure" };

function parseRallyLogPath(raw: unknown): RallyLogProbeResult {
  if (typeof raw !== "object" || raw === null || !("path" in raw)) {
    return { kind: "definitive_failure" };
  }
  const value = raw.path;
  if (value === null || typeof value === "string") {
    return { kind: "ok", path: value };
  }
  return { kind: "definitive_failure" };
}

function isRetryableNetworkError(error: unknown): boolean {
  if (error instanceof AggregateError) {
    return error.errors.some((entry) => isRetryableNetworkError(entry));
  }
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    return RETRYABLE_NETWORK_ERROR_CODES.has(error.code);
  }
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function canonicalizePath(filePath: string): string {
  const resolved = path.resolve(filePath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    try {
      const realParent = fs.realpathSync(path.dirname(resolved));
      return path.join(realParent, path.basename(resolved));
    } catch {
      return resolved;
    }
  }
}

function fetchCurrentRallyLogPath(
  host: string,
  port: number,
  timeoutMs: number,
): Promise<RallyLogProbeResult> {
  return new Promise((resolve) => {
    let settled = false;
    let deadlineTimer: NodeJS.Timeout | undefined;

    const finish = (result: RallyLogProbeResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (deadlineTimer !== undefined) {
        clearTimeout(deadlineTimer);
        deadlineTimer = undefined;
      }
      resolve(result);
    };

    const request = http.request(
      {
        hostname: host,
        port,
        path: "/api/rally-log",
        method: "GET",
        agent: false,
        headers: { connection: "close" },
        timeout: timeoutMs,
      },
      (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          finish({ kind: "definitive_failure" });
          return;
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;

        response.on("data", (chunk: Buffer | string) => {
          const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
          totalBytes += buffer.byteLength;
          if (totalBytes > MAX_RESPONSE_BYTES) {
            request.destroy();
            finish({ kind: "definitive_failure" });
            return;
          }
          chunks.push(buffer);
        });

        response.once("end", () => {
          try {
            const parsedJson: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            finish(parseRallyLogPath(parsedJson));
          } catch {
            finish({ kind: "definitive_failure" });
          }
        });

        response.once("error", (error: unknown) => {
          finish(
            isRetryableNetworkError(error) ? { kind: "retryable" } : { kind: "definitive_failure" },
          );
        });
      },
    );

    deadlineTimer = setTimeout(() => {
      deadlineTimer = undefined;
      request.destroy();
      finish({ kind: "definitive_failure" });
    }, timeoutMs);

    request.once("timeout", () => {
      request.destroy();
      finish({ kind: "definitive_failure" });
    });

    request.once("error", (error: unknown) => {
      finish(
        isRetryableNetworkError(error) ? { kind: "retryable" } : { kind: "definitive_failure" },
      );
    });

    request.end();
  });
}

export async function checkSecondInstanceDb(
  options: SecondInstanceDbOptions,
): Promise<SecondInstanceAction> {
  if (options.requestedDbPath === null) {
    return { kind: "focus_only" };
  }

  const host = options.host ?? APP_HOST;
  const totalTimeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS);
  const retryIntervalMs = Math.max(1, options.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS);
  const deadline = Date.now() + totalTimeoutMs;

  while (true) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return { kind: "warn_and_exit", message: ALREADY_RUNNING_DIFFERENT_DB_MESSAGE };
    }

    const probe = await fetchCurrentRallyLogPath(host, options.port, remainingMs);
    switch (probe.kind) {
      case "ok":
        if (probe.path === null) {
          return { kind: "warn_and_exit", message: ALREADY_RUNNING_DIFFERENT_DB_MESSAGE };
        }
        if (canonicalizePath(probe.path) === canonicalizePath(options.requestedDbPath)) {
          return { kind: "focus_only" };
        }
        return { kind: "warn_and_exit", message: ALREADY_RUNNING_DIFFERENT_DB_MESSAGE };
      case "definitive_failure":
        return { kind: "warn_and_exit", message: ALREADY_RUNNING_DIFFERENT_DB_MESSAGE };
      case "retryable": {
        const waitMs = Math.min(retryIntervalMs, deadline - Date.now());
        if (waitMs <= 0) {
          return { kind: "warn_and_exit", message: ALREADY_RUNNING_DIFFERENT_DB_MESSAGE };
        }
        await sleep(waitMs);
        break;
      }
      default: {
        const exhaustive: never = probe;
        return exhaustive;
      }
    }
  }
}
