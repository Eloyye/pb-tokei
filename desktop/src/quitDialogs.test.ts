import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BackgroundJob } from "./jobs.js";
import {
  formatRunningJobsDialog,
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

describe("formatRunningJobsDialog", () => {
  const matchNames = new Map<string, string>([
    ["m-1", "Anna Bright / Ben Johns vs Eve Park / Sam Lee"],
    ["m-2", "Alex Kim / Pat Chen vs Jordan Fox / Riley Wu"],
  ]);

  it("formats a single footage download with resume guidance and match name", () => {
    const jobs: readonly BackgroundJob[] = [
      {
        kind: "footage",
        matchId: "m-1",
        label: "Downloading footage",
        state: "running",
      },
    ];

    expect(formatRunningJobsDialog(jobs, matchNames)).toEqual({
      title: "Background work in progress",
      message: "Downloading footage for Anna Bright / Ben Johns vs Eve Park / Sam Lee…",
      detail: "Quitting cancels it; downloads resume next time.",
      confirmLabel: "Quit anyway",
      cancelLabel: "Cancel",
    });
  });

  it("formats a single queued footage conversion without download resume guidance", () => {
    const jobs: readonly BackgroundJob[] = [
      {
        kind: "footage",
        matchId: "m-1",
        label: "Convert footage",
        state: "queued",
      },
    ];

    expect(formatRunningJobsDialog(jobs, matchNames)).toEqual({
      title: "Background work in progress",
      message: "Convert footage for Anna Bright / Ben Johns vs Eve Park / Sam Lee (queued)",
      detail: "Quitting cancels it.",
      confirmLabel: "Quit anyway",
      cancelLabel: "Cancel",
    });
  });

  it("formats camera motion and player tracking jobs without match name when unavailable", () => {
    const cameraJob: readonly BackgroundJob[] = [
      {
        kind: "camera_motion",
        matchId: "unknown",
        label: "Camera motion",
        state: "running",
      },
    ];
    expect(formatRunningJobsDialog(cameraJob)).toEqual({
      title: "Background work in progress",
      message: "Camera motion…",
      detail: "Quitting cancels it.",
      confirmLabel: "Quit anyway",
      cancelLabel: "Cancel",
    });

    const trackingJob: readonly BackgroundJob[] = [
      {
        kind: "player_tracking",
        matchId: "m-2",
        label: "Player tracking (120-480)",
        state: "queued",
      },
    ];
    expect(formatRunningJobsDialog(trackingJob, matchNames)).toEqual({
      title: "Background work in progress",
      message:
        "Player tracking (120-480) for Alex Kim / Pat Chen vs Jordan Fox / Riley Wu (queued)",
      detail: "Quitting cancels it.",
      confirmLabel: "Quit anyway",
      cancelLabel: "Cancel",
    });
  });

  it("formats multiple jobs with bullets and plural download guidance when any is a download", () => {
    const jobsWithDownload: readonly BackgroundJob[] = [
      {
        kind: "footage",
        matchId: "m-1",
        label: "Downloading footage",
        state: "running",
      },
      {
        kind: "player_tracking",
        matchId: "m-2",
        label: "Player tracking (0-300)",
        state: "queued",
      },
    ];

    expect(formatRunningJobsDialog(jobsWithDownload, matchNames)).toEqual({
      title: "Background work in progress",
      message: "2 background jobs are active.",
      detail: [
        "- Downloading footage for Anna Bright / Ben Johns vs Eve Park / Sam Lee…",
        "- Player tracking (0-300) for Alex Kim / Pat Chen vs Jordan Fox / Riley Wu (queued)",
        "",
        "Quitting cancels them; downloads resume next time.",
      ].join("\n"),
      confirmLabel: "Quit anyway",
      cancelLabel: "Cancel",
    });

    const nonDownloadJobs: readonly BackgroundJob[] = [
      {
        kind: "camera_motion",
        matchId: "m-1",
        label: "Camera motion",
        state: "running",
      },
      {
        kind: "player_tracking",
        matchId: "unknown",
        label: "Player tracking (0-300)",
        state: "queued",
      },
    ];

    expect(formatRunningJobsDialog(nonDownloadJobs, matchNames)).toEqual({
      title: "Background work in progress",
      message: "2 background jobs are active.",
      detail: [
        "- Camera motion for Anna Bright / Ben Johns vs Eve Park / Sam Lee…",
        "- Player tracking (0-300) (queued)",
        "",
        "Quitting cancels them.",
      ].join("\n"),
      confirmLabel: "Quit anyway",
      cancelLabel: "Cancel",
    });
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
