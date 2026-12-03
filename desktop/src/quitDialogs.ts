import type { BackgroundJob } from "./jobs.js";

export const DEFAULT_SAVE_REASON_TIMEOUT_MS = 500;

const MAX_SAVE_REASON_LENGTH = 300;

export interface ConfirmDialogContent {
  readonly title: string;
  readonly message: string;
  readonly detail: string;
  readonly confirmLabel: string;
  readonly cancelLabel: string;
}

export type QuitDialogChoice = "quit_anyway" | "cancel";
export type BackendCrashChoice = "restart" | "quit";

export interface SaveReasonPage {
  isDestroyed(): boolean;
  executeJavaScript(code: string): Promise<unknown>;
}

// Mirrors the `.save-state <state>` classes rendered in web/src/workspace/StatusBar.tsx
// from SaveStatus in web/src/lib/saveQueue.ts so desktop stays free of a preload bridge (ADR 0019).
export const READ_SAVE_FAILURE_REASON_SCRIPT = `(() => {
  const failed = document.querySelector(".save-state.refused, .save-state.retrying");
  if (failed) {
    const title = failed.getAttribute("title");
    if (title && title.trim().length > 0) return title.trim();
    return failed.textContent ? failed.textContent.trim() : null;
  }
  if (document.querySelector(".save-state.saving")) {
    return "changes are still saving";
  }
  return null;
})()`;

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
  const trimmed = reason !== null ? reason.trim() : "";
  return {
    title: "Unsaved changes",
    message:
      trimmed.length > 0 ? `Some changes aren't saved: ${trimmed}` : "Some changes aren't saved.",
    detail: "Quitting now will lose changes that have not been saved.",
    confirmLabel: "Quit anyway",
    cancelLabel: "Cancel",
  };
}

export async function readSaveFailureReasonWithTimeout(
  page: SaveReasonPage,
  timeoutMs: number = DEFAULT_SAVE_REASON_TIMEOUT_MS,
): Promise<string | null> {
  if (page.isDestroyed()) {
    return null;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    const raw: unknown = await Promise.race([
      page.executeJavaScript(READ_SAVE_FAILURE_REASON_SCRIPT),
      new Promise<null>((resolve) => {
        timer = setTimeout(
          () => {
            timer = undefined;
            resolve(null);
          },
          Math.max(1, timeoutMs),
        );
      }),
    ]);
    return sanitizeSaveReason(raw);
  } catch {
    return null;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export function mapQuitDialogResponse(responseIndex: number): QuitDialogChoice {
  return responseIndex === 1 ? "quit_anyway" : "cancel";
}

export function mapBackendCrashResponse(responseIndex: number): BackendCrashChoice {
  return responseIndex === 0 ? "restart" : "quit";
}
