import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { APP_HOST } from "./cli.js";

export const ALREADY_RUNNING_DIFFERENT_DB_MESSAGE =
  "pb-tokei desktop is already running; switch Rally Log in the app";

const DEFAULT_QUERY_TIMEOUT_MS = 1_500;
const MAX_RESPONSE_BYTES = 1024 * 1024;

export type SecondInstanceAction =
  | { readonly kind: "focus_only" }
  | { readonly kind: "warn_and_exit"; readonly message: string };

export interface SecondInstanceDbOptions {
  readonly requestedDbPath: string | null;
  readonly port: number;
  readonly host?: string;
  readonly timeoutMs?: number;
}

type ParsedRallyLogResponse =
  | { readonly ok: true; readonly path: string | null }
  | { readonly ok: false };

function parseRallyLogPath(raw: unknown): ParsedRallyLogResponse {
  if (typeof raw !== "object" || raw === null || !("path" in raw)) {
    return { ok: false };
  }
  const value = raw.path;
  if (value === null || typeof value === "string") {
    return { ok: true, path: value };
  }
  return { ok: false };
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
): Promise<ParsedRallyLogResponse> {
  return new Promise((resolve) => {
    let settled = false;
    let deadlineTimer: NodeJS.Timeout | undefined;

    const finish = (result: ParsedRallyLogResponse): void => {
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
          finish({ ok: false });
          return;
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;

        response.on("data", (chunk: Buffer | string) => {
          const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
          totalBytes += buffer.byteLength;
          if (totalBytes > MAX_RESPONSE_BYTES) {
            request.destroy();
            finish({ ok: false });
            return;
          }
          chunks.push(buffer);
        });

        response.once("end", () => {
          try {
            const parsedJson: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            finish(parseRallyLogPath(parsedJson));
          } catch {
            finish({ ok: false });
          }
        });

        response.once("error", () => {
          finish({ ok: false });
        });
      },
    );

    deadlineTimer = setTimeout(() => {
      deadlineTimer = undefined;
      request.destroy();
      finish({ ok: false });
    }, timeoutMs);

    request.once("timeout", () => {
      request.destroy();
      finish({ ok: false });
    });

    request.once("error", () => {
      finish({ ok: false });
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
  const timeoutMs = options.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS;
  const response = await fetchCurrentRallyLogPath(host, options.port, timeoutMs);

  if (!response.ok || response.path === null) {
    return { kind: "warn_and_exit", message: ALREADY_RUNNING_DIFFERENT_DB_MESSAGE };
  }

  if (canonicalizePath(response.path) === canonicalizePath(options.requestedDbPath)) {
    return { kind: "focus_only" };
  }

  return { kind: "warn_and_exit", message: ALREADY_RUNNING_DIFFERENT_DB_MESSAGE };
}
