import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  formatSuspendJobsDialog,
  formatUnsavedChangesDialog,
  mapBackendCrashResponse,
  mapQuitDialogResponse,
  READ_SAVE_FAILURE_REASON_SCRIPT,
  readSaveFailureReasonWithTimeout,
  sanitizeSaveReason,
} from "./quitDialogs.js";

interface FakeElement {
  readonly classes: readonly string[];
  readonly title?: string;
  readonly textContent?: string;
}

function evalSaveReasonScript(elements: readonly FakeElement[]): unknown {
  const matchesSelector = (el: FakeElement, selector: string): boolean =>
    selector
      .split(",")
      .map((part) => part.trim())
      .some((part) => {
        const required = part.split(".").filter((token) => token.length > 0);
        return required.every((cls) => el.classes.includes(cls));
      });

  const document = {
    querySelector(selector: string) {
      const found = elements.find((el) => matchesSelector(el, selector));
      if (!found) {
        return null;
      }
      return {
        getAttribute(name: string) {
          return name === "title" ? (found.title ?? null) : null;
        },
        textContent: found.textContent ?? null,
      };
    },
  };

  return vm.runInNewContext(READ_SAVE_FAILURE_REASON_SCRIPT, { document });
}

describe("formatSuspendJobsDialog", () => {
  it("stays the same few lines however many jobs there are", () => {
    expect(formatSuspendJobsDialog(25)).toEqual({
      title: "Background work in progress",
      message: "Suspend 25 background jobs and quit?",
      detail: "Work in progress starts over. Everything else resumes next time.",
      confirmLabel: "Suspend and Quit",
      cancelLabel: "Cancel",
    });
    expect(formatSuspendJobsDialog(1).message).toBe("Suspend 1 background job and quit?");
  });
});

describe("sanitizeSaveReason and formatUnsavedChangesDialog", () => {
  it("normalizes whitespace and control characters and caps length at 300 characters", () => {
    expect(sanitizeSaveReason(null)).toBeNull();
    expect(sanitizeSaveReason(42)).toBeNull();
    expect(sanitizeSaveReason("  \n\t\r\x00 ")).toBeNull();
    expect(sanitizeSaveReason("  503\tService\n\x07Unavailable  ")).toBe("503 Service Unavailable");

    const longReason = "a".repeat(350);
    const sanitized = sanitizeSaveReason(longReason);
    expect(sanitized).not.toBeNull();
    expect(sanitized?.length).toBeLessThanOrEqual(300);
    expect(sanitized?.endsWith("…")).toBe(true);
  });

  it("formats unsaved changes dialog with and without a save failure reason", () => {
    expect(formatUnsavedChangesDialog("503 Service Unavailable")).toEqual({
      title: "Unsaved changes",
      message: "Some changes aren't saved: 503 Service Unavailable",
      detail: "Quitting now will lose changes that have not been saved.",
      confirmLabel: "Quit anyway",
      cancelLabel: "Cancel",
    });

    expect(formatUnsavedChangesDialog(null)).toEqual({
      title: "Unsaved changes",
      message: "Some changes aren't saved.",
      detail: "Quitting now will lose changes that have not been saved.",
      confirmLabel: "Quit anyway",
      cancelLabel: "Cancel",
    });

    expect(formatUnsavedChangesDialog("   \n  ")).toEqual({
      title: "Unsaved changes",
      message: "Some changes aren't saved.",
      detail: "Quitting now will lose changes that have not been saved.",
      confirmLabel: "Quit anyway",
      cancelLabel: "Cancel",
    });
  });
});

describe("READ_SAVE_FAILURE_REASON_SCRIPT", () => {
  it("extracts title for refused and retrying elements, falls back to textContent, and handles saving/saved", () => {
    expect(
      evalSaveReasonScript([
        {
          classes: ["save-state", "refused"],
          title: "This Match was edited elsewhere; reload",
          textContent: "Save refused: This Match was edited elsewhere; reloadReload",
        },
      ]),
    ).toBe("This Match was edited elsewhere; reload");

    expect(
      evalSaveReasonScript([
        {
          classes: ["save-state", "retrying"],
          title: "503 Service Unavailable",
          textContent: "Save failed, retrying: 503 Service Unavailable",
        },
      ]),
    ).toBe("503 Service Unavailable");

    expect(
      evalSaveReasonScript([
        {
          classes: ["save-state", "retrying"],
          textContent: "  Save failed, retrying  ",
        },
      ]),
    ).toBe("Save failed, retrying");

    expect(
      evalSaveReasonScript([
        {
          classes: ["save-state", "saving"],
          textContent: "Saving…",
        },
      ]),
    ).toBe("changes are still saving");

    expect(
      evalSaveReasonScript([
        {
          classes: ["save-state", "saved"],
          textContent: "Saved",
        },
      ]),
    ).toBeNull();

    expect(evalSaveReasonScript([])).toBeNull();
  });
});

describe("readSaveFailureReasonWithTimeout and dialog button mapping", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sanitizes page output, handles destroyed or rejecting pages, and enforces timeout", async () => {
    await expect(
      readSaveFailureReasonWithTimeout({
        isDestroyed: () => true,
        executeJavaScript: () => Promise.resolve("ignored"),
      }),
    ).resolves.toBeNull();

    await expect(
      readSaveFailureReasonWithTimeout({
        isDestroyed: () => false,
        executeJavaScript: () => Promise.resolve("  409\nConflict  "),
      }),
    ).resolves.toBe("409 Conflict");

    await expect(
      readSaveFailureReasonWithTimeout({
        isDestroyed: () => false,
        executeJavaScript: () => Promise.reject(new Error("renderer crashed")),
      }),
    ).resolves.toBeNull();

    const hungPromise = readSaveFailureReasonWithTimeout(
      {
        isDestroyed: () => false,
        executeJavaScript: () => new Promise(() => {}),
      },
      500,
    );
    await vi.advanceTimersByTimeAsync(500);
    await expect(hungPromise).resolves.toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("maps native message box button indices to typed quit and crash choices", () => {
    expect(mapQuitDialogResponse(0)).toBe("cancel");
    expect(mapQuitDialogResponse(1)).toBe("quit_anyway");
    expect(mapQuitDialogResponse(2)).toBe("cancel");

    expect(mapBackendCrashResponse(0)).toBe("restart");
    expect(mapBackendCrashResponse(1)).toBe("quit");
    expect(mapBackendCrashResponse(2)).toBe("quit");
  });
});
