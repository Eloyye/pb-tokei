import http from "node:http";
import { APP_HOST } from "./cli.js";

const DEFAULT_JOBS_TIMEOUT_MS = 2_000;
const MAX_JOBS_RESPONSE_BYTES = 1024 * 1024;

export type BackgroundJobKind = "footage" | "camera_motion" | "player_tracking";
export type BackgroundJobState = "running" | "queued";

export interface BackgroundJob {
  readonly kind: BackgroundJobKind;
  readonly state: BackgroundJobState;
  readonly progress: number | null;
  readonly startsOver: boolean;
}

export type JobsCheckResult =
  | { readonly kind: "ok"; readonly jobs: readonly BackgroundJob[] }
  | { readonly kind: "unreachable" };

export interface JobsRequestOptions {
  readonly port: number;
  readonly host?: string;
  readonly timeoutMs?: number;
}

type JsonFetchResult =
  | { readonly kind: "ok"; readonly value: unknown }
  | { readonly kind: "failed" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isBackgroundJobKind(value: unknown): value is BackgroundJobKind {
  return value === "footage" || value === "camera_motion" || value === "player_tracking";
}

function isBackgroundJobState(value: unknown): value is BackgroundJobState {
  return value === "running" || value === "queued";
}

function parseBackgroundJob(raw: unknown): BackgroundJob | null {
  if (!isRecord(raw)) {
    return null;
  }
  const { kind, state, progress, starts_over: startsOver } = raw;
  if (!isBackgroundJobKind(kind) || !isBackgroundJobState(state)) {
    return null;
  }
  if ((progress !== null && typeof progress !== "number") || typeof startsOver !== "boolean") {
    return null;
  }
  return { kind, state, progress, startsOver };
}

function parseJobsPayload(raw: unknown): readonly BackgroundJob[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const jobs: BackgroundJob[] = [];
  for (const item of raw) {
    const parsed = parseBackgroundJob(item);
    if (parsed !== null) {
      jobs.push(parsed);
    }
  }
  return jobs;
}

interface JsonRequest {
  readonly method: "GET" | "PUT";
  readonly host: string;
  readonly port: number;
  readonly requestPath: string;
  readonly body?: string;
  readonly timeoutMs: number;
  readonly maxBytes: number;
}

function sameOriginWriteHeaders({ host, port }: JsonRequest): http.OutgoingHttpHeaders {
  return { "content-type": "application/json", origin: `http://${host}:${port}` };
}

function fetchJson(options: JsonRequest): Promise<JsonFetchResult> {
  return new Promise((resolve) => {
    let settled = false;
    let deadlineTimer: NodeJS.Timeout | undefined;

    const finish = (result: JsonFetchResult): void => {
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
        hostname: options.host,
        port: options.port,
        path: options.requestPath,
        method: options.method,
        agent: false,
        headers: {
          connection: "close",
          ...(options.body === undefined ? {} : sameOriginWriteHeaders(options)),
        },
        timeout: options.timeoutMs,
      },
      (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          finish({ kind: "failed" });
          return;
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;

        response.on("data", (chunk: Buffer | string) => {
          const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
          totalBytes += buffer.byteLength;
          if (totalBytes > options.maxBytes) {
            request.destroy();
            finish({ kind: "failed" });
            return;
          }
          chunks.push(buffer);
        });

        response.once("end", () => {
          try {
            const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            finish({ kind: "ok", value: parsed });
          } catch {
            finish({ kind: "failed" });
          }
        });

        response.once("error", () => {
          finish({ kind: "failed" });
        });

        response.once("close", () => {
          if (!response.complete) {
            finish({ kind: "failed" });
          }
        });
      },
    );

    deadlineTimer = setTimeout(() => {
      deadlineTimer = undefined;
      request.destroy();
      finish({ kind: "failed" });
    }, options.timeoutMs);

    request.once("timeout", () => {
      request.destroy();
      finish({ kind: "failed" });
    });

    request.once("error", () => {
      finish({ kind: "failed" });
    });

    request.end(options.body);
  });
}

async function requestJobs(
  options: JobsRequestOptions,
  request: Pick<JsonRequest, "method" | "requestPath" | "body">,
): Promise<JobsCheckResult> {
  const response = await fetchJson({
    ...request,
    host: options.host ?? APP_HOST,
    port: options.port,
    timeoutMs: Math.max(1, options.timeoutMs ?? DEFAULT_JOBS_TIMEOUT_MS),
    maxBytes: MAX_JOBS_RESPONSE_BYTES,
  });
  const jobs = response.kind === "ok" ? parseJobsPayload(response.value) : null;
  return jobs === null ? { kind: "unreachable" } : { kind: "ok", jobs };
}

export function fetchActiveJobs(options: JobsRequestOptions): Promise<JobsCheckResult> {
  return requestJobs(options, { method: "GET", requestPath: "/api/jobs" });
}

export function setJobsPaused(
  options: JobsRequestOptions & { readonly paused: boolean },
): Promise<JobsCheckResult> {
  return requestJobs(options, {
    method: "PUT",
    requestPath: "/api/jobs/paused",
    body: JSON.stringify({ paused: options.paused }),
  });
}
