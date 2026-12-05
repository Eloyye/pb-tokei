import { describe, expect, it, vi } from "vitest";
import type { CameraMotionOut, PlayerTrackingOut } from "../api/client";
import { type DerivedWorkInputs, derivedJobs } from "./derivedWork";

const MOTION: CameraMotionOut = {
  status: "ready",
  error: null,
  spans: [],
  total_spans: 4,
  tracked_spans: 4,
  unmapped_ranges: [],
};

const STATUS: PlayerTrackingOut = {
  status: "ready",
  error: null,
  device: "mps",
  progress: 100,
  tracked_segments: 1,
  total_segments: 1,
  opposite_end_flip_y_ft: 2,
  solve: { state: "idle", solved_segments: 12, total_segments: 12, error: null },
  ball_spans: [],
  spans: [],
  queue: [],
};

const retryFits = vi.fn<() => void>();
const retrack = vi.fn<() => void>();
const retrySolve = vi.fn<() => void>();

function inputs({
  fits = {},
  motion = {},
  solve,
  windowSolve = "idle",
}: {
  fits?: Partial<DerivedWorkInputs["fits"]>;
  motion?: Partial<CameraMotionOut>;
  solve?: Partial<PlayerTrackingOut["solve"]>;
  windowSolve?: DerivedWorkInputs["playerTracking"]["windowSolve"];
} = {}): DerivedWorkInputs {
  return {
    fits: { refreshing: false, error: null, retry: retryFits, ...fits },
    cameraMotion: { motion: { ...MOTION, ...motion }, retrack },
    playerTracking: {
      status: { ...STATUS, solve: { ...STATUS.solve, ...solve } },
      windowSolve,
      retrySolve,
    },
  };
}

describe("derivedJobs", () => {
  it("is empty when nothing is pending", () => {
    expect(derivedJobs(inputs())).toEqual([]);
    expect(
      derivedJobs({
        ...inputs(),
        cameraMotion: { motion: null, retrack },
        playerTracking: { status: null, windowSolve: null, retrySolve },
      }),
    ).toEqual([]);
  });

  it("lists running work in pipeline order with its progress", () => {
    expect(
      derivedJobs(
        inputs({
          fits: { refreshing: true },
          motion: { status: "tracking", tracked_spans: 1 },
          solve: { state: "solving", solved_segments: 3 },
        }),
      ),
    ).toEqual([
      { kind: "calibration-fits", state: "running", progress: null },
      { kind: "camera-motion", state: "running", progress: { done: 1, total: 4 } },
      { kind: "positions", state: "running", progress: { done: 3, total: 12 } },
    ]);
  });

  it("counts positions as running while the loaded window solves, before the status knows", () => {
    expect(derivedJobs(inputs({ windowSolve: "solving" }))).toEqual([
      { kind: "positions", state: "running", progress: null },
    ]);
    expect(derivedJobs(inputs({ solve: { state: "solving", total_segments: 0 } }))).toEqual([
      { kind: "positions", state: "running", progress: null },
    ]);
  });

  it("reports failures with their retry", () => {
    expect(
      derivedJobs(
        inputs({
          fits: { error: "Couldn't refresh Calibration fits (offline)" },
          motion: { status: "error", error: null },
          solve: { state: "error", error: "court solve failed" },
        }),
      ),
    ).toEqual([
      {
        kind: "calibration-fits",
        state: "failed",
        error: "Couldn't refresh Calibration fits (offline)",
        onRetry: retryFits,
      },
      { kind: "camera-motion", state: "failed", error: "Camera Motion failed", onRetry: retrack },
      { kind: "positions", state: "failed", error: "court solve failed", onRetry: retrySolve },
    ]);
  });

  it("reports a failed window solve, and a running solve over an older failure", () => {
    expect(derivedJobs(inputs({ windowSolve: "error" }))).toEqual([
      {
        kind: "positions",
        state: "failed",
        error: "Couldn't solve positions",
        onRetry: retrySolve,
      },
    ]);
    expect(
      derivedJobs(inputs({ windowSolve: "solving", solve: { state: "error", error: "old" } })),
    ).toEqual([{ kind: "positions", state: "running", progress: null }]);
  });
});
