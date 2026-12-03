/**
 * Tracks every editor's save status in this tab. Rally Log switches and Match reports wait on
 * queued saves, and `beforeunload` blocks tab close while any editor is saving, retrying, or
 * refused.
 */
import { combineStatus, type SaveStatus } from "./saveQueue";

const statuses = new Map<object, SaveStatus>();
const listeners = new Set<() => void>();
const operatorTimeFlushes = new Set<() => Promise<void>>();
let beforeUnloadTarget: Window | null = null;

function preventUnload(event: BeforeUnloadEvent): void {
  event.preventDefault();
}

function detachBeforeUnloadGuard(): void {
  if (!beforeUnloadTarget) return;
  beforeUnloadTarget.removeEventListener("beforeunload", preventUnload);
  beforeUnloadTarget = null;
}

function syncBeforeUnloadGuard(): void {
  if (tabSaveStatus().state === "saved" || typeof window === "undefined") {
    detachBeforeUnloadGuard();
    return;
  }
  if (beforeUnloadTarget !== window) {
    detachBeforeUnloadGuard();
    window.addEventListener("beforeunload", preventUnload);
    beforeUnloadTarget = window;
  }
}

/**
 * Records an editor's save status (`null` when the editor closes) and syncs the tab-wide
 * `beforeunload` guard.
 */
export function reportSaveStatus(owner: object, status: SaveStatus | null): void {
  if (status === null) statuses.delete(owner);
  else statuses.set(owner, status);
  syncBeforeUnloadGuard();
  for (const listener of listeners) listener();
}

/** The worst save status of every open editor in this tab. */
export function tabSaveStatus(): SaveStatus {
  return combineStatus([...statuses.values()]);
}

export const SAVE_WAIT_MS = 15000;

/**
 * Resolves once every queued save in this tab has landed. Rejects at once if a save is failing
 * (retrying or refused), since those changes would be lost or sent to the wrong Rally Log, and
 * after `timeoutMs` if saves are still going.
 */
export function waitUntilSaved(timeoutMs = SAVE_WAIT_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      listeners.delete(check);
      if (error) reject(error);
      else resolve();
    };
    const check = () => {
      const status = tabSaveStatus();
      if (status.state === "saved") finish();
      else if (status.state !== "saving") {
        finish(new Error(`Changes aren't saved (${status.error}). Undo them or reload first.`));
      }
    };
    const timer = setTimeout(
      () => finish(new Error("Changes are still saving; try again in a moment.")),
      timeoutMs,
    );
    listeners.add(check);
    check();
  });
}

/** Background timing has its own best-effort flush, independent of annotation saves. */
export function registerOperatorTimeFlush(flush: () => Promise<void>): () => void {
  operatorTimeFlushes.add(flush);
  return () => operatorTimeFlushes.delete(flush);
}

export async function flushOperatorTimeBeforeSwitch(timeoutMs = 2000): Promise<void> {
  if (operatorTimeFlushes.size === 0) return;
  const pending = Promise.allSettled(
    [...operatorTimeFlushes].map((flush) => Promise.resolve().then(flush)),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      pending,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
