import { describe, expect, it } from "vitest";
import { APP_ORIGIN } from "./cli.js";
import type { BackgroundJob } from "./jobs.js";
import { parseQuitAnswer, quitStatus } from "./quitStatus.js";

function job(overrides: Partial<BackgroundJob> = {}): BackgroundJob {
  return {
    kind: "player_tracking",
    state: "running",
    progress: 50,
    startsOver: true,
    ...overrides,
  };
}

const QUEUED = job({ state: "queued", progress: null, startsOver: false });

describe("quitStatus", () => {
  it("is null when no running job would start over", () => {
    expect(quitStatus([])).toBeNull();
    expect(quitStatus([QUEUED, job({ kind: "footage", startsOver: false })])).toBeNull();
  });

  it("counts what is being finished, what is queued, and the least progress", () => {
    expect(
      quitStatus([
        job({ progress: 71.5 }),
        job({ kind: "camera_motion", progress: 52.7 }),
        job({ kind: "footage", progress: 90 }),
        QUEUED,
        QUEUED,
      ]),
    ).toEqual({ segments: 2, conversions: 1, progress: 52.7, queued: 2, othersRunning: false });
  });

  it("notes other running jobs without counting their progress, and takes unknown progress as 0", () => {
    expect(quitStatus([job({ progress: 30 }), job({ progress: 5, startsOver: false })])).toEqual({
      segments: 1,
      conversions: 0,
      progress: 30,
      queued: 0,
      othersRunning: true,
    });
    expect(quitStatus([job({ progress: null })])?.progress).toBe(0);
  });
});

describe("parseQuitAnswer", () => {
  it("accepts the three answers from the app's own origin only", () => {
    for (const answer of ["shown", "quit_now", "keep_open"]) {
      expect(parseQuitAnswer(APP_ORIGIN, APP_ORIGIN, answer)).toBe(answer);
      for (const origin of ["https://example.com", "http://127.0.0.1:8000", "null", undefined]) {
        expect(() => parseQuitAnswer(APP_ORIGIN, origin, answer)).toThrow(/refused/);
      }
    }
    for (const raw of [undefined, null, "", "quit", ["shown"], { answer: "shown" }]) {
      expect(() => parseQuitAnswer(APP_ORIGIN, APP_ORIGIN, raw)).toThrow(/needs/);
    }
  });
});
