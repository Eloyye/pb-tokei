import type { BackgroundJob } from "./jobs.js";

/** The quit bar's IPC channels. `preload.cts` repeats them, since a sandboxed preload cannot import them. */
export const QUIT_STATUS_CHANNEL = "pb-tokei:quit-status";
export const ANSWER_QUIT_CHANNEL = "pb-tokei:answer-quit";

export interface QuitStatus {
  readonly segments: number;
  readonly conversions: number;
  readonly progress: number;
  readonly queued: number;
  readonly othersRunning: boolean;
}

export type QuitAnswer = "shown" | "quit_now" | "keep_open";

export function quitStatus(jobs: readonly BackgroundJob[]): QuitStatus | null {
  const running = jobs.filter((job) => job.state === "running");
  const finishing = running.filter((job) => job.startsOver);
  if (finishing.length === 0) {
    return null;
  }
  const conversions = finishing.filter((job) => job.kind === "footage").length;
  return {
    segments: finishing.length - conversions,
    conversions,
    progress: Math.min(...finishing.map((job) => job.progress ?? 0)),
    queued: jobs.length - running.length,
    othersRunning: running.length > finishing.length,
  };
}

export function parseQuitAnswer(
  appOrigin: string,
  senderOrigin: string | undefined,
  raw: unknown,
): QuitAnswer {
  if (senderOrigin !== appOrigin) {
    throw new Error(`answerQuit refused for origin ${String(senderOrigin)}`);
  }
  if (raw !== "shown" && raw !== "quit_now" && raw !== "keep_open") {
    throw new Error('answerQuit needs "shown", "quit_now" or "keep_open"');
  }
  return raw;
}
