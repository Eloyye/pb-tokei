import { describe, expect, it, vi } from "vitest";
import type { CameraMotionOut, PlayerTrackingOut, PlaySegment } from "../api/client";
import { type DerivedWorkInputs, derivedJobs } from "./derivedWork";

const MOTION: CameraMotionOut = {
  status: "ready",
  error: null,
  progress: 100,
  queue: [],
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
  ball_model: "wasb-sbdt/pickleball-v1",
  ball_model_warning: null,
  ball_spans: [],
  ball_event_spans: [],
  spans: [],
  queue: [],
};

function motionSpan(start: number, status: "done" | "error"): CameraMotionOut["spans"][number] {
  return {
    start_frame: start,
    end_frame: start + 99,
    camera_view: "main",
    status,
    error: status === "error" ? "registration failed" : null,
    calibrated: true,
    cancelling: false,
    item_id: null,
    tracked: status === "done",
    mapped_frames: 0,
    unmapped_frames: 0,
    unmapped_ranges: [],
  };
}

const retryFits = vi.fn<() => void>();
const retryMotion = vi.fn<(...segments: PlaySegment[]) => void>();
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
    cameraMotion: { motion: { ...MOTION, ...motion }, retryMotion },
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
        cameraMotion: { motion: null, retryMotion },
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
    ).toMatchObject([
      {
        kind: "calibration-fits",
        state: "failed",
        error: "Couldn't refresh Calibration fits (offline)",
        onRetry: retryFits,
      },
      { kind: "camera-motion", state: "failed", error: "Camera Motion failed" },
      { kind: "positions", state: "failed", error: "court solve failed", onRetry: retrySolve },
    ]);
  });

  it("retries only the Play Segments whose Camera Motion failed", () => {
    const [job] = derivedJobs(
      inputs({
        motion: {
          status: "error",
          error: "registration failed",
          spans: [motionSpan(0, "done"), motionSpan(100, "error"), motionSpan(200, "error")],
        },
      }),
    );
    expect(job).toMatchObject({
      kind: "camera-motion",
      state: "failed",
      error: "registration failed",
    });
    if (job?.state === "failed") job.onRetry();
    expect(retryMotion).toHaveBeenCalledWith(
      { start_frame: 100, end_frame: 199, camera_view: "main" },
      { start_frame: 200, end_frame: 299, camera_view: "main" },
    );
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
