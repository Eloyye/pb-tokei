import http from "node:http";
import { APP_HOST } from "./cli.js";

const DEFAULT_JOBS_TIMEOUT_MS = 2_000;
const DEFAULT_MATCHES_TIMEOUT_MS = 1_000;
const MAX_JOBS_RESPONSE_BYTES = 1024 * 1024;
const MAX_MATCHES_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_SAVE_REASON_LENGTH = 300;

export type BackgroundJobKind = "footage" | "camera_motion" | "player_tracking";
export type BackgroundJobState = "running" | "queued";

export interface BackgroundJob {
  readonly kind: BackgroundJobKind;
  readonly matchId: string;
  readonly label: string;
  readonly state: BackgroundJobState;
}

export type JobsCheckResult =
  | {
      readonly kind: "ok";
      readonly jobs: readonly BackgroundJob[];
      readonly matchNames: ReadonlyMap<string, string>;
    }
  | { readonly kind: "unreachable" };

export interface ConfirmDialogContent {
  readonly title: string;
  readonly message: string;
  readonly detail: string;
  readonly confirmLabel: string;
  readonly cancelLabel: string;
}

export interface FetchActiveJobsOptions {
  readonly port: number;
  readonly host?: string;
  readonly timeoutMs?: number;
  readonly matchesTimeoutMs?: number;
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
  const { kind, match_id: matchId, label, state } = raw;
  if (!isBackgroundJobKind(kind) || !isBackgroundJobState(state)) {
    return null;
  }
  if (typeof matchId !== "string" || matchId.trim().length === 0) {
    return null;
  }
  if (typeof label !== "string" || label.trim().length === 0) {
    return null;
  }
  return {
    kind,
    matchId: matchId.trim(),
    label: label.trim(),
    state,
  };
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

function parseTeamNames(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const names: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") {
      return null;
    }
    const trimmed = entry.trim();
    if (trimmed.length > 0) {
      names.push(trimmed);
    }
  }
  return names.length > 0 ? names : null;
}

function parseMatchNames(raw: unknown): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  if (!Array.isArray(raw)) {
    return names;
  }
  for (const item of raw) {
    if (!isRecord(item)) {
      continue;
    }
    const id = item.id;
    if (typeof id !== "string" || id.trim().length === 0) {
      continue;
    }
    const teamA = parseTeamNames(item.team_a);
    const teamB = parseTeamNames(item.team_b);
    if (teamA !== null && teamB !== null) {
      names.set(id.trim(), `${teamA.join(" / ")} vs ${teamB.join(" / ")}`);
    }
  }
  return names;
}

function fetchJson(options: {
  readonly host: string;
  readonly port: number;
  readonly requestPath: string;
  readonly timeoutMs: number;
  readonly maxBytes: number;
}): Promise<JsonFetchResult> {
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
        method: "GET",
        agent: false,
        headers: { connection: "close" },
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

    request.end();
  });
}

export async function fetchActiveJobs(options: FetchActiveJobsOptions): Promise<JobsCheckResult> {
  const host = options.host ?? APP_HOST;
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_JOBS_TIMEOUT_MS);
  const matchesTimeoutMs = Math.max(1, options.matchesTimeoutMs ?? DEFAULT_MATCHES_TIMEOUT_MS);

  const jobsResponse = await fetchJson({
    host,
    port: options.port,
    requestPath: "/api/jobs",
    timeoutMs,
    maxBytes: MAX_JOBS_RESPONSE_BYTES,
  });

  if (jobsResponse.kind !== "ok") {
    return { kind: "unreachable" };
  }

  const jobs = parseJobsPayload(jobsResponse.value);
  if (jobs === null) {
    return { kind: "unreachable" };
  }

  if (jobs.length === 0) {
    return { kind: "ok", jobs, matchNames: new Map() };
  }

  const matchesResponse = await fetchJson({
    host,
    port: options.port,
    requestPath: "/api/matches",
    timeoutMs: matchesTimeoutMs,
    maxBytes: MAX_MATCHES_RESPONSE_BYTES,
  });

  const matchNames =
    matchesResponse.kind === "ok"
      ? parseMatchNames(matchesResponse.value)
      : new Map<string, string>();

  return { kind: "ok", jobs, matchNames };
}

function isFootageDownload(job: BackgroundJob): boolean {
  return job.kind === "footage" && job.label.toLowerCase().includes("download");
}

function formatJobLine(job: BackgroundJob, matchNames?: ReadonlyMap<string, string>): string {
  const matchName = matchNames?.get(job.matchId);
  const base =
    matchName !== undefined && matchName.length > 0 ? `${job.label} for ${matchName}` : job.label;
  return job.state === "running" ? `${base}…` : `${base} (queued)`;
}

export function formatRunningJobsDialog(
  jobs: readonly BackgroundJob[],
  matchNames?: ReadonlyMap<string, string>,
): ConfirmDialogContent {
  const first = jobs[0];
  if (jobs.length === 1 && first !== undefined) {
    return {
      title: "Background work in progress",
      message: formatJobLine(first, matchNames),
      detail: isFootageDownload(first)
        ? "Quitting cancels it; downloads resume next time."
        : "Quitting cancels it.",
      confirmLabel: "Quit anyway",
      cancelLabel: "Cancel",
    };
  }

  const lines = jobs.map((job) => `- ${formatJobLine(job, matchNames)}`);
  const footer = jobs.some(isFootageDownload)
    ? "Quitting cancels them; downloads resume next time."
    : "Quitting cancels them.";

  return {
    title: "Background work in progress",
    message: `${jobs.length} background jobs are active.`,
    detail: lines.length > 0 ? `${lines.join("\n")}\n\n${footer}` : footer,
    confirmLabel: "Quit anyway",
    cancelLabel: "Cancel",
  };
}

export function sanitizeSaveReason(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  let withoutControls = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    withoutControls += code < 0x20 || code === 0x7f ? " " : raw[i];
  }
  const collapsed = withoutControls.replace(/\s+/g, " ").trim();
  if (collapsed.length === 0) {
    return null;
  }
  if (collapsed.length <= MAX_SAVE_REASON_LENGTH) {
    return collapsed;
  }
  return `${collapsed.slice(0, MAX_SAVE_REASON_LENGTH - 1).trimEnd()}…`;
}

export function formatUnsavedChangesDialog(reason: string | null): ConfirmDialogContent {
  const sanitized = sanitizeSaveReason(reason);
  return {
    title: "Unsaved changes",
    message:
      sanitized !== null ? `Some changes aren't saved: ${sanitized}` : "Some changes aren't saved.",
    detail: "Quitting now will lose changes that have not been saved.",
    confirmLabel: "Quit anyway",
    cancelLabel: "Cancel",
  };
}
