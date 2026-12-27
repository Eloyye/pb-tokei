/** Asks the desktop app's native file dialog for a Rally Log: an absolute path, or `null` if cancelled. */
export type PickRallyLog = (request: {
  create: boolean;
  /** The open Rally Log's path, or "" when none is open; the dialog starts in its folder. */
  openPath: string;
}) => Promise<string | null>;

export interface QuitStatus {
  segments: number;
  conversions: number;
  progress: number;
  queued: number;
  othersRunning: boolean;
}

export type QuitAnswer = "shown" | "quit_now" | "keep_open";

export interface QuitBridge {
  onQuitStatus: (listener: (status: QuitStatus | null) => void) => () => void;
  answerQuit: (answer: QuitAnswer) => Promise<void>;
}

declare global {
  interface Window {
    /** Present only in the desktop app, from its preload (ADR 0020). */
    pbTokeiDesktop?: { pickRallyLog?: PickRallyLog } & Partial<QuitBridge>;
  }
}

/** The desktop app's native Rally Log dialog, or `null` in a browser. */
export function nativeRallyLogPicker(): PickRallyLog | null {
  const pick = typeof window === "undefined" ? undefined : window.pbTokeiDesktop?.pickRallyLog;
  return typeof pick === "function" ? pick : null;
}

export function quitBridge(): QuitBridge | null {
  const { onQuitStatus, answerQuit } = window.pbTokeiDesktop ?? {};
  return onQuitStatus && answerQuit ? { onQuitStatus, answerQuit } : null;
}
