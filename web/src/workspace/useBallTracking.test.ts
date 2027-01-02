// @vitest-environment happy-dom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  type BallEventOut,
  type BallTrackingEventsOut,
  type BallTrackingFrameOut,
  type BallTrackingFramesOut,
  type Calibration,
  getBallTrackingEvents,
  getBallTrackingFrames,
  type Layer2SolveState,
  type PlayerAnchor,
  type PlayerTrackingSpanOut,
  type PlaySegment,
  type TeamEnd,
  type TrackingSpanOut,
} from "../api/client";
import type { SaveStatus } from "../lib/saveQueue";
import {
  BALL_RETRY_MS,
  BALL_TRAIL_FRAMES,
  BALL_WINDOW_SIZE,
  useBallEvents,
  useBallTracking,
} from "./useBallTracking";

type Client = typeof import("../api/client");

vi.mock("../api/client", async (importActual) => ({
  ...(await importActual<Client>()),
  getBallTrackingFrames: vi.fn<Client["getBallTrackingFrames"]>(),
  getBallTrackingEvents: vi.fn<Client["getBallTrackingEvents"]>(),
}));

const MAIN_SEG: PlaySegment = { start_frame: 0, end_frame: 300, camera_view: "main" };
const SIDELINE_SEG: PlaySegment = { start_frame: 301, end_frame: 600, camera_view: "sideline" };
const SEGMENTS: PlaySegment[] = [MAIN_SEG, SIDELINE_SEG];
const CALIBRATIONS: Calibration[] = [
  {
    camera_view: "main",
    effective_from_frame: 0,
    reference_frame: 0,
    landmarks: {},
    not_visible: [],
  },
];
const SAVED: SaveStatus = { state: "saved" };
const SAVING: SaveStatus = { state: "saving" };

function ballSpan(segment: PlaySegment, tracked: boolean): TrackingSpanOut {
  return {
    ...segment,
    tracked,
    status: tracked ? "done" : "pending",
    item_id: null,
    backend: null,
    phase: null,
    cancelling: false,
    error: null,
  };
}

function makePoint(
  frame: number,
  overrides: Partial<BallTrackingFrameOut> = {},
): BallTrackingFrameOut {
  return {
    frame,
    x: 0.2 + (frame % 100) * 0.005,
    y: 0.4,
    confidence: 0.9,
    interpolated: false,
    court_x: null,
    court_y: null,
    track_id: 1,
    ...overrides,
  };
}

const MODEL_A = "wasb-sbdt/pickleball-v1";
const MODEL_B = "tracknetv3/pickleball-v1";

function makeWindow(
  start: number,
  end: number,
  filter: (frame: number) => boolean = () => true,
  model: string | null = MODEL_A,
): BallTrackingFramesOut {
  const frames: BallTrackingFrameOut[] = [];
  for (let f = start; f <= end; f++) {
    if (filter(f)) frames.push(makePoint(f));
  }
  return { start_frame: start, end_frame: end, model, frames };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.mocked(getBallTrackingFrames).mockImplementation(async (_id, start, end) =>
    makeWindow(start, end),
  );
  vi.mocked(getBallTrackingEvents).mockResolvedValue({
    events: [],
    model: null,
    player_solve: "idle",
    ball_solve: "idle",
    event_model: null,
    learned_segments: 0,
    rule_segments: 0,
  });
});

afterEach(() => {
  vi.resetAllMocks();
});

describe("useBallTracking", () => {
  it("fetches only when enabled, saved, and on a tracked Play Segment", async () => {
    const trackedMainSpans = [ballSpan(MAIN_SEG, true), ballSpan(SIDELINE_SEG, false)];
    const untrackedSpans = [ballSpan(MAIN_SEG, false), ballSpan(SIDELINE_SEG, false)];
    const trackedSidelineSpans = [ballSpan(MAIN_SEG, false), ballSpan(SIDELINE_SEG, true)];

    interface Props {
      enabled: boolean;
      saveStatus: SaveStatus;
      ballSpans: readonly TrackingSpanOut[] | undefined;
      frame: number;
    }

    const { result, rerender } = renderHook(
      ({ enabled, saveStatus, ballSpans, frame }: Props) =>
        useBallTracking(
          "match-1",
          enabled,
          saveStatus,
          SEGMENTS,
          CALIBRATIONS,
          1,
          ballSpans,
          frame,
        ),
      {
        initialProps: {
          enabled: false,
          saveStatus: SAVED,
          ballSpans: trackedMainSpans,
          frame: 50,
        } as Props,
      },
    );

    expect(getBallTrackingFrames).not.toHaveBeenCalled();
    expect(result.current).toEqual({ currentPoint: null, trail: [], model: null });

    rerender({ enabled: true, saveStatus: SAVED, ballSpans: trackedMainSpans, frame: 350 });
    expect(getBallTrackingFrames).not.toHaveBeenCalled();
    expect(result.current).toEqual({ currentPoint: null, trail: [], model: null });

    rerender({ enabled: true, saveStatus: SAVED, ballSpans: trackedMainSpans, frame: 700 });
    expect(getBallTrackingFrames).not.toHaveBeenCalled();
    expect(result.current).toEqual({ currentPoint: null, trail: [], model: null });

    rerender({ enabled: true, saveStatus: SAVED, ballSpans: untrackedSpans, frame: 50 });
    expect(getBallTrackingFrames).not.toHaveBeenCalled();
    expect(result.current).toEqual({ currentPoint: null, trail: [], model: null });

    rerender({ enabled: true, saveStatus: SAVING, ballSpans: trackedMainSpans, frame: 50 });
    expect(getBallTrackingFrames).not.toHaveBeenCalled();
    expect(result.current).toEqual({ currentPoint: null, trail: [], model: null });

    rerender({ enabled: true, saveStatus: SAVED, ballSpans: trackedMainSpans, frame: 50 });
    await waitFor(() => expect(result.current.currentPoint?.frame).toBe(50));
    expect(result.current.model).toBe(MODEL_A);
    expect(getBallTrackingFrames).toHaveBeenCalledExactlyOnceWith("match-1", 0, 300);
    expect(result.current.trail).toHaveLength(BALL_TRAIL_FRAMES + 1);
    expect(result.current.trail[0]?.frame).toBe(50 - BALL_TRAIL_FRAMES);
    expect(result.current.trail.at(-1)?.frame).toBe(50);

    rerender({ enabled: true, saveStatus: SAVED, ballSpans: trackedMainSpans, frame: 10 });
    expect(getBallTrackingFrames).toHaveBeenCalledTimes(1);
    expect(result.current.currentPoint?.frame).toBe(10);
    expect(result.current.trail.map((p) => p.frame)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    rerender({ enabled: true, saveStatus: SAVED, ballSpans: trackedSidelineSpans, frame: 350 });
    await waitFor(() => expect(result.current.currentPoint?.frame).toBe(350));
    expect(getBallTrackingFrames).toHaveBeenCalledTimes(2);
    expect(getBallTrackingFrames).toHaveBeenLastCalledWith("match-1", 301, 600);
    expect(result.current.trail).toHaveLength(BALL_TRAIL_FRAMES + 1);
    expect(result.current.trail[0]?.frame).toBe(350 - BALL_TRAIL_FRAMES);
    expect(result.current.trail.at(-1)?.frame).toBe(350);

    rerender({ enabled: false, saveStatus: SAVED, ballSpans: trackedSidelineSpans, frame: 350 });
    expect(result.current).toEqual({ currentPoint: null, trail: [], model: null });
    expect(getBallTrackingFrames).toHaveBeenCalledTimes(2);
  });

  it("fetches the Sideline View segment and bounds its trail across an adjacent Main/Sideline cut", async () => {
    const bothTracked = [ballSpan(MAIN_SEG, true), ballSpan(SIDELINE_SEG, true)];

    const { result, rerender } = renderHook(
      ({ frame }: { frame: number }) =>
        useBallTracking("match-1", true, SAVED, SEGMENTS, CALIBRATIONS, 1, bothTracked, frame),
      { initialProps: { frame: 300 } },
    );

    await waitFor(() => expect(result.current.currentPoint?.frame).toBe(300));
    expect(getBallTrackingFrames).toHaveBeenCalledExactlyOnceWith("match-1", 0, 300);

    rerender({ frame: 305 });
    await waitFor(() => expect(result.current.currentPoint?.frame).toBe(305));
    expect(getBallTrackingFrames).toHaveBeenCalledTimes(2);
    expect(getBallTrackingFrames).toHaveBeenLastCalledWith("match-1", 301, 600);
    expect(result.current.trail.map((p) => p.frame)).toEqual([301, 302, 303, 304, 305]);
  });

  it("returns null currentPoint with recent trail when the playhead frame has no point", async () => {
    vi.mocked(getBallTrackingFrames).mockImplementation(async (_id, start, end) =>
      makeWindow(start, end, (f) => f !== 40),
    );
    const trackedSpans = [ballSpan(MAIN_SEG, true)];

    const { result } = renderHook(() =>
      useBallTracking("match-1", true, SAVED, SEGMENTS, CALIBRATIONS, 1, trackedSpans, 40),
    );

    await waitFor(() => expect(result.current.trail.length).toBe(BALL_TRAIL_FRAMES));
    expect(result.current.currentPoint).toBeNull();
    expect(result.current.trail[0]?.frame).toBe(10);
    expect(result.current.trail.at(-1)?.frame).toBe(39);
  });

  it("pads chunk boundaries backwards by BALL_TRAIL_FRAMES so trails never clip", async () => {
    const longSeg: PlaySegment = { start_frame: 100, end_frame: 2500, camera_view: "main" };
    const trackedSpans = [ballSpan(longSeg, true)];

    const { result, rerender } = renderHook(
      ({ frame }: { frame: number }) =>
        useBallTracking("match-1", true, SAVED, [longSeg], CALIBRATIONS, 1, trackedSpans, frame),
      { initialProps: { frame: 100 } },
    );

    await waitFor(() => expect(result.current.currentPoint?.frame).toBe(100));
    expect(getBallTrackingFrames).toHaveBeenCalledExactlyOnceWith(
      "match-1",
      100,
      100 + BALL_WINDOW_SIZE - 1,
    );

    const chunk1Start = 100 + BALL_WINDOW_SIZE;
    rerender({ frame: chunk1Start });
    await waitFor(() => expect(result.current.currentPoint?.frame).toBe(chunk1Start));
    expect(getBallTrackingFrames).toHaveBeenCalledTimes(2);
    expect(getBallTrackingFrames).toHaveBeenLastCalledWith(
      "match-1",
      chunk1Start - BALL_TRAIL_FRAMES,
      chunk1Start + BALL_WINDOW_SIZE - 1,
    );
    expect(result.current.trail).toHaveLength(BALL_TRAIL_FRAMES + 1);
    expect(result.current.trail[0]?.frame).toBe(chunk1Start - BALL_TRAIL_FRAMES);
    expect(result.current.trail.at(-1)?.frame).toBe(chunk1Start);

    rerender({ frame: chunk1Start + 50 });
    expect(getBallTrackingFrames).toHaveBeenCalledTimes(2);
    expect(result.current.currentPoint?.frame).toBe(chunk1Start + 50);

    const chunk2Start = 100 + 2 * BALL_WINDOW_SIZE;
    rerender({ frame: chunk2Start });
    await waitFor(() => expect(result.current.currentPoint?.frame).toBe(chunk2Start));
    expect(getBallTrackingFrames).toHaveBeenCalledTimes(3);
    expect(getBallTrackingFrames).toHaveBeenLastCalledWith(
      "match-1",
      chunk2Start - BALL_TRAIL_FRAMES,
      2500,
    );
  });

  it("refetches when Calibration, tracked Camera Motion, or tracked ball spans change and ignores stale responses", async () => {
    const stale = deferred<BallTrackingFramesOut>();
    vi.mocked(getBallTrackingFrames).mockReturnValueOnce(stale.promise);

    interface Props {
      calibrations: Calibration[];
      trackedMotionSpans: number;
      ballSpans: TrackingSpanOut[];
    }
    const initialSpans = [ballSpan(MAIN_SEG, true)];

    const { result, rerender } = renderHook(
      ({ calibrations, trackedMotionSpans, ballSpans }: Props) =>
        useBallTracking(
          "match-1",
          true,
          SAVED,
          SEGMENTS,
          calibrations,
          trackedMotionSpans,
          ballSpans,
          50,
        ),
      {
        initialProps: {
          calibrations: CALIBRATIONS,
          trackedMotionSpans: 0,
          ballSpans: initialSpans,
        },
      },
    );

    await waitFor(() => expect(getBallTrackingFrames).toHaveBeenCalledTimes(1));

    const nextCalibrations: Calibration[] = [{ ...CALIBRATIONS[0]!, reference_frame: 12 }];
    rerender({
      calibrations: nextCalibrations,
      trackedMotionSpans: 0,
      ballSpans: initialSpans,
    });
    await waitFor(() => expect(getBallTrackingFrames).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.currentPoint?.frame).toBe(50));

    stale.resolve({
      start_frame: 0,
      end_frame: 300,
      model: MODEL_A,
      frames: [makePoint(50, { x: 0.99 })],
    });
    await Promise.resolve();
    expect(result.current.currentPoint?.x).toBe(makePoint(50).x);

    rerender({
      calibrations: nextCalibrations,
      trackedMotionSpans: 1,
      ballSpans: initialSpans,
    });
    await waitFor(() => expect(getBallTrackingFrames).toHaveBeenCalledTimes(3));

    const extraMain: PlaySegment = { start_frame: 700, end_frame: 800, camera_view: "main" };
    rerender({
      calibrations: nextCalibrations,
      trackedMotionSpans: 1,
      ballSpans: [ballSpan(extraMain, true), ballSpan(MAIN_SEG, true)],
    });
    await waitFor(() => expect(getBallTrackingFrames).toHaveBeenCalledTimes(4));
  });

  it("ignores responses resolving after unmount and allows retry after a failed fetch", async () => {
    const pending = deferred<BallTrackingFramesOut>();
    vi.mocked(getBallTrackingFrames).mockReturnValueOnce(pending.promise);
    const trackedSpans = [ballSpan(MAIN_SEG, true)];

    const first = renderHook(() =>
      useBallTracking("match-1", true, SAVED, SEGMENTS, CALIBRATIONS, 1, trackedSpans, 20),
    );
    await waitFor(() => expect(getBallTrackingFrames).toHaveBeenCalledTimes(1));
    first.unmount();
    pending.resolve(makeWindow(0, 300));
    await Promise.resolve();

    vi.mocked(getBallTrackingFrames)
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(async (_id, start, end) => makeWindow(start, end));

    const second = renderHook(
      ({ enabled }: { enabled: boolean }) =>
        useBallTracking("match-1", enabled, SAVED, SEGMENTS, CALIBRATIONS, 1, trackedSpans, 20),
      { initialProps: { enabled: true } },
    );
    await waitFor(() => expect(getBallTrackingFrames).toHaveBeenCalledTimes(2));
    expect(second.result.current).toEqual({ currentPoint: null, trail: [], model: null });

    second.rerender({ enabled: false });
    second.rerender({ enabled: true });
    await waitFor(() => expect(second.result.current.currentPoint?.frame).toBe(20));
    expect(getBallTrackingFrames).toHaveBeenCalledTimes(3);
  });

  it("retries transient fetch errors automatically and stops on non-retryable 4xx errors", async () => {
    vi.useFakeTimers();
    try {
      const trackedSpans = [ballSpan(MAIN_SEG, true)];
      vi.mocked(getBallTrackingFrames)
        .mockRejectedValueOnce(new Error("offline"))
        .mockImplementationOnce(async (_id, start, end) => makeWindow(start, end));

      const transient = renderHook(() =>
        useBallTracking("match-1", true, SAVED, SEGMENTS, CALIBRATIONS, 1, trackedSpans, 20),
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(getBallTrackingFrames).toHaveBeenCalledTimes(1);
      expect(transient.result.current.currentPoint).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(BALL_RETRY_MS);
      });
      expect(getBallTrackingFrames).toHaveBeenCalledTimes(2);
      expect(transient.result.current.currentPoint?.frame).toBe(20);
      transient.unmount();

      vi.mocked(getBallTrackingFrames).mockRejectedValueOnce(new ApiError(422, "Invalid range"));
      const nonRetryable = renderHook(() =>
        useBallTracking("match-1", true, SAVED, SEGMENTS, CALIBRATIONS, 1, trackedSpans, 20),
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(getBallTrackingFrames).toHaveBeenCalledTimes(3);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(BALL_RETRY_MS * 3);
      });
      expect(getBallTrackingFrames).toHaveBeenCalledTimes(3);
      nonRetryable.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries after returning to a chunk while its initial fetch is in flight, cancels retry on unmount, and ignores untracked ballSpans churn", async () => {
    vi.useFakeTimers();
    try {
      const longSeg: PlaySegment = { start_frame: 0, end_frame: 2200, camera_view: "main" };
      const trackedSpans = [ballSpan(longSeg, true)];
      const chunk0Pending = deferred<BallTrackingFramesOut>();
      vi.mocked(getBallTrackingFrames)
        .mockReturnValueOnce(chunk0Pending.promise)
        .mockImplementationOnce(async (_id, start, end) => makeWindow(start, end))
        .mockImplementationOnce(async (_id, start, end) => makeWindow(start, end));

      const roundTrip = renderHook(
        ({ frame }: { frame: number }) =>
          useBallTracking("match-1", true, SAVED, [longSeg], CALIBRATIONS, 1, trackedSpans, frame),
        { initialProps: { frame: 10 } },
      );
      expect(getBallTrackingFrames).toHaveBeenCalledTimes(1);

      roundTrip.rerender({ frame: BALL_WINDOW_SIZE + 10 });
      await act(async () => {
        await Promise.resolve();
      });
      expect(getBallTrackingFrames).toHaveBeenCalledTimes(2);

      roundTrip.rerender({ frame: 10 });
      expect(getBallTrackingFrames).toHaveBeenCalledTimes(2);

      await act(async () => {
        chunk0Pending.reject(new Error("offline"));
        await Promise.resolve();
      });
      expect(roundTrip.result.current.currentPoint).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(BALL_RETRY_MS);
      });
      expect(getBallTrackingFrames).toHaveBeenCalledTimes(3);
      expect(roundTrip.result.current.currentPoint?.frame).toBe(10);
      roundTrip.unmount();

      vi.mocked(getBallTrackingFrames).mockRejectedValueOnce(new Error("offline"));
      const cancelled = renderHook(() =>
        useBallTracking("match-1", true, SAVED, [longSeg], CALIBRATIONS, 1, trackedSpans, 10),
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(getBallTrackingFrames).toHaveBeenCalledTimes(4);
      cancelled.unmount();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(BALL_RETRY_MS * 2);
      });
      expect(getBallTrackingFrames).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }

    const otherMain: PlaySegment = { start_frame: 700, end_frame: 800, camera_view: "main" };
    vi.mocked(getBallTrackingFrames).mockImplementation(async (_id, start, end) =>
      makeWindow(start, end),
    );
    const polling = renderHook(
      ({ ballSpans }: { ballSpans: TrackingSpanOut[] }) =>
        useBallTracking("match-1", true, SAVED, SEGMENTS, CALIBRATIONS, 1, ballSpans, 50),
      { initialProps: { ballSpans: [ballSpan(MAIN_SEG, true), ballSpan(otherMain, false)] } },
    );
    await waitFor(() => expect(polling.result.current.currentPoint?.frame).toBe(50));
    const callsAfterLoad = vi.mocked(getBallTrackingFrames).mock.calls.length;

    polling.rerender({
      ballSpans: [{ ...ballSpan(otherMain, false), status: "running" }, ballSpan(MAIN_SEG, true)],
    });
    expect(vi.mocked(getBallTrackingFrames).mock.calls.length).toBe(callsAfterLoad);
    expect(polling.result.current.currentPoint?.frame).toBe(50);
    polling.unmount();
  });

  it("refetches and clears stale points immediately when ballModel switches between tracked models", async () => {
    const spans = [ballSpan(MAIN_SEG, true)];
    const modelBPending = deferred<BallTrackingFramesOut>();
    vi.mocked(getBallTrackingFrames)
      .mockResolvedValueOnce({
        start_frame: 0,
        end_frame: 300,
        model: MODEL_A,
        frames: [makePoint(50, { x: 0.25 })],
      })
      .mockReturnValueOnce(modelBPending.promise);

    const { result, rerender } = renderHook(
      ({ ballModel }: { ballModel: string }) =>
        useBallTracking("match-1", true, SAVED, SEGMENTS, CALIBRATIONS, 1, spans, 50, ballModel),
      { initialProps: { ballModel: MODEL_A } },
    );

    await waitFor(() => expect(result.current.currentPoint?.x).toBe(0.25));
    expect(result.current.model).toBe(MODEL_A);

    rerender({ ballModel: MODEL_B });
    expect(result.current).toEqual({ currentPoint: null, trail: [], model: null });
    expect(getBallTrackingFrames).toHaveBeenCalledTimes(2);

    modelBPending.resolve({
      start_frame: 0,
      end_frame: 300,
      model: MODEL_B,
      frames: [makePoint(50, { x: 0.72 })],
    });
    await waitFor(() => expect(result.current.currentPoint?.x).toBe(0.72));
    expect(result.current.model).toBe(MODEL_B);
  });
});

function playerSpan(segment: PlaySegment, tracked: boolean): PlayerTrackingSpanOut {
  return {
    ...segment,
    tracked,
    mapped: tracked,
    status: tracked ? "done" : "pending",
    item_id: null,
    backend: null,
    phase: null,
    cancelling: false,
    error: null,
  };
}

const SAMPLE_EVENTS: readonly BallEventOut[] = [
  {
    kind: "contact",
    frame: 40,
    x: 0.25,
    y: 0.5,
    confidence: 0.9,
    hitter_id: "a1",
    hitter_confidence: 0.85,
    hidden_path: [],
  },
  {
    kind: "bounce",
    frame: 55,
    x: 0.6,
    y: 0.45,
    confidence: 0.88,
    court_x: 1.5,
    court_y: 8.2,
  },
];

const NONE: never[] = [];
const FOUND_SPANS = [ballSpan(MAIN_SEG, true)];
const FROM_RULES = { learned: 0, rules: 0 };

describe("useBallEvents", () => {
  it("fetches only when enabled, saved, segments loaded, and at least one ball span is tracked", async () => {
    vi.mocked(getBallTrackingEvents).mockResolvedValue({
      events: [...SAMPLE_EVENTS],
      model: MODEL_A,
      player_solve: "idle",
      ball_solve: "idle",
      event_model: null,
      learned_segments: 0,
      rule_segments: 0,
    });
    const trackedBall = [ballSpan(MAIN_SEG, true)];
    const untrackedBall = [ballSpan(MAIN_SEG, false)];

    interface Props {
      enabled: boolean;
      saveStatus: SaveStatus;
      segments: PlaySegment[] | null;
      ballSpans: readonly TrackingSpanOut[] | undefined;
    }

    const { result, rerender } = renderHook(
      ({ enabled, saveStatus, segments, ballSpans }: Props) =>
        useBallEvents(
          "match-1",
          enabled,
          saveStatus,
          segments,
          CALIBRATIONS,
          [],
          [],
          1,
          [],
          "idle",
          ballSpans,
          undefined,
        ),
      {
        initialProps: {
          enabled: false,
          saveStatus: SAVED,
          segments: SEGMENTS,
          ballSpans: trackedBall,
        } as Props,
      },
    );

    expect(getBallTrackingEvents).not.toHaveBeenCalled();
    expect(result.current).toEqual({ events: [], model: null, from: FROM_RULES });

    rerender({ enabled: true, saveStatus: SAVED, segments: null, ballSpans: trackedBall });
    expect(getBallTrackingEvents).not.toHaveBeenCalled();
    expect(result.current).toEqual({ events: [], model: null, from: FROM_RULES });

    rerender({ enabled: true, saveStatus: SAVED, segments: SEGMENTS, ballSpans: untrackedBall });
    expect(getBallTrackingEvents).not.toHaveBeenCalled();
    expect(result.current).toEqual({ events: [], model: null, from: FROM_RULES });

    rerender({
      enabled: true,
      saveStatus: SAVED,
      segments: SEGMENTS,
      ballSpans: [ballSpan(MAIN_SEG, false), ballSpan(SIDELINE_SEG, true)],
    });
    expect(getBallTrackingEvents).not.toHaveBeenCalled();
    expect(result.current).toEqual({ events: [], model: null, from: FROM_RULES });

    rerender({ enabled: true, saveStatus: SAVING, segments: SEGMENTS, ballSpans: trackedBall });
    expect(getBallTrackingEvents).not.toHaveBeenCalled();
    expect(result.current).toEqual({ events: [], model: null, from: FROM_RULES });

    rerender({ enabled: true, saveStatus: SAVED, segments: SEGMENTS, ballSpans: trackedBall });
    await waitFor(() =>
      expect(result.current).toEqual({ events: SAMPLE_EVENTS, model: MODEL_A, from: FROM_RULES }),
    );
    expect(getBallTrackingEvents).toHaveBeenCalledExactlyOnceWith("match-1");

    rerender({ enabled: false, saveStatus: SAVED, segments: SEGMENTS, ballSpans: trackedBall });
    expect(result.current).toEqual({ events: [], model: null, from: FROM_RULES });
  });

  it("asks again until the server has solved the ball's path", async () => {
    vi.useFakeTimers();
    try {
      const answer = (ballSolve: Layer2SolveState, events: BallEventOut[]) => ({
        events,
        model: MODEL_A,
        player_solve: "idle" as const,
        ball_solve: ballSolve,
        event_model: null,
        learned_segments: 0,
        rule_segments: 0,
      });
      const moved = SAMPLE_EVENTS.slice(0, 1);
      vi.mocked(getBallTrackingEvents)
        .mockResolvedValueOnce(answer("solving", [...SAMPLE_EVENTS]))
        .mockResolvedValue(answer("idle", moved));
      const spans = [ballSpan(MAIN_SEG, true)];

      const { result } = renderHook(() =>
        useBallEvents(
          "match-1",
          true,
          SAVED,
          SEGMENTS,
          CALIBRATIONS,
          NONE,
          NONE,
          1,
          NONE,
          "idle",
          spans,
          undefined,
        ),
      );

      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(result.current.events).toEqual(SAMPLE_EVENTS);
      await act(() => vi.advanceTimersByTimeAsync(BALL_RETRY_MS));
      expect(result.current.events).toEqual(moved);
      await act(() => vi.advanceTimersByTimeAsync(10 * BALL_RETRY_MS));
      expect(getBallTrackingEvents).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refetches when Calibration, Camera Motion, anchors, teamEnds, player spans, player solve state, or ballModel change and ignores stale responses", async () => {
    const stale = deferred<BallTrackingEventsOut>();
    vi.mocked(getBallTrackingEvents)
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValue({
        events: [...SAMPLE_EVENTS],
        model: MODEL_A,
        player_solve: "idle",
        ball_solve: "idle",
        event_model: null,
        learned_segments: 0,
        rule_segments: 0,
      });

    interface Props {
      calibrations: Calibration[];
      anchors: PlayerAnchor[];
      teamEnds: TeamEnd[];
      trackedMotionSpans: number;
      playerSpans: PlayerTrackingSpanOut[];
      playerSolveState: Layer2SolveState | null;
      ballSpans: TrackingSpanOut[];
      ballEventSpans: readonly TrackingSpanOut[] | undefined;
      ballModel: string;
    }
    const initialBall = [ballSpan(MAIN_SEG, true)];
    const initialPlayers = [playerSpan(MAIN_SEG, true)];
    const initialProps: Props = {
      calibrations: CALIBRATIONS,
      anchors: [],
      teamEnds: [],
      trackedMotionSpans: 0,
      playerSpans: initialPlayers,
      playerSolveState: "solving",
      ballSpans: initialBall,
      ballEventSpans: undefined,
      ballModel: MODEL_A,
    };

    const { result, rerender } = renderHook(
      (props: Props) =>
        useBallEvents(
          "match-1",
          true,
          SAVED,
          SEGMENTS,
          props.calibrations,
          props.anchors,
          props.teamEnds,
          props.trackedMotionSpans,
          props.playerSpans,
          props.playerSolveState,
          props.ballSpans,
          props.ballEventSpans,
          props.ballModel,
        ),
      { initialProps },
    );

    await waitFor(() => expect(getBallTrackingEvents).toHaveBeenCalledTimes(1));

    const nextCalibrations: Calibration[] = [{ ...CALIBRATIONS[0]!, reference_frame: 12 }];
    rerender({ ...initialProps, calibrations: nextCalibrations });
    await waitFor(() =>
      expect(result.current).toEqual({ events: SAMPLE_EVENTS, model: MODEL_A, from: FROM_RULES }),
    );
    expect(getBallTrackingEvents).toHaveBeenCalledTimes(2);

    stale.resolve({
      events: [
        {
          kind: "net_crossing",
          frame: 99,
          x: 0.5,
          y: 0.5,
          confidence: 0.5,
          direction: "far_to_near",
        },
      ],
      model: MODEL_A,
      player_solve: "idle",
      ball_solve: "idle",
      event_model: null,
      learned_segments: 0,
      rule_segments: 0,
    });
    await Promise.resolve();
    expect(result.current).toEqual({ events: SAMPLE_EVENTS, model: MODEL_A, from: FROM_RULES });

    const anchor: PlayerAnchor = {
      frame: 20,
      kind: "identity",
      player_id: "a1",
      image_x: 0.2,
      image_y: 0.3,
    };
    rerender({ ...initialProps, calibrations: nextCalibrations, anchors: [anchor] });
    await waitFor(() => expect(getBallTrackingEvents).toHaveBeenCalledTimes(3));

    const teamEnd: TeamEnd = { effective_from_frame: 0, near_team_id: "A" };
    rerender({
      ...initialProps,
      calibrations: nextCalibrations,
      anchors: [anchor],
      teamEnds: [teamEnd],
    });
    await waitFor(() => expect(getBallTrackingEvents).toHaveBeenCalledTimes(4));

    rerender({
      ...initialProps,
      calibrations: nextCalibrations,
      anchors: [anchor],
      teamEnds: [teamEnd],
      trackedMotionSpans: 1,
    });
    await waitFor(() => expect(getBallTrackingEvents).toHaveBeenCalledTimes(5));

    rerender({
      ...initialProps,
      calibrations: nextCalibrations,
      anchors: [anchor],
      teamEnds: [teamEnd],
      trackedMotionSpans: 1,
      playerSolveState: "idle",
    });
    await waitFor(() => expect(getBallTrackingEvents).toHaveBeenCalledTimes(6));

    const otherMain: PlaySegment = { start_frame: 700, end_frame: 800, camera_view: "main" };
    rerender({
      ...initialProps,
      calibrations: nextCalibrations,
      anchors: [anchor],
      teamEnds: [teamEnd],
      trackedMotionSpans: 1,
      playerSolveState: "idle",
      playerSpans: [
        playerSpan(MAIN_SEG, true),
        { ...playerSpan(otherMain, false), status: "running" },
      ],
      ballSpans: [ballSpan(MAIN_SEG, true), { ...ballSpan(otherMain, false), status: "running" }],
    });
    expect(getBallTrackingEvents).toHaveBeenCalledTimes(6);

    rerender({
      ...initialProps,
      calibrations: nextCalibrations,
      anchors: [anchor],
      teamEnds: [teamEnd],
      trackedMotionSpans: 1,
      playerSolveState: "idle",
      playerSpans: [playerSpan(MAIN_SEG, true), playerSpan(otherMain, true)],
      ballSpans: [ballSpan(MAIN_SEG, true), ballSpan(otherMain, false)],
    });
    await waitFor(() => expect(getBallTrackingEvents).toHaveBeenCalledTimes(7));

    vi.mocked(getBallTrackingEvents).mockResolvedValueOnce({
      events: [SAMPLE_EVENTS[0]!],
      model: MODEL_B,
      player_solve: "idle",
      ball_solve: "idle",
      event_model: null,
      learned_segments: 0,
      rule_segments: 0,
    });
    rerender({
      ...initialProps,
      calibrations: nextCalibrations,
      anchors: [anchor],
      teamEnds: [teamEnd],
      trackedMotionSpans: 1,
      playerSolveState: "idle",
      playerSpans: [playerSpan(MAIN_SEG, true), playerSpan(otherMain, true)],
      ballSpans: [ballSpan(MAIN_SEG, true), ballSpan(otherMain, false)],
      ballModel: MODEL_B,
    });
    expect(result.current).toEqual({ events: [], model: null, from: FROM_RULES });
    await waitFor(() =>
      expect(result.current).toEqual({
        events: [SAMPLE_EVENTS[0]!],
        model: MODEL_B,
        from: FROM_RULES,
      }),
    );
    expect(getBallTrackingEvents).toHaveBeenCalledTimes(8);
  });

  it("counts learned Play Segments, and fetches again once more events are found", async () => {
    vi.mocked(getBallTrackingEvents).mockResolvedValue({
      events: [...SAMPLE_EVENTS],
      model: MODEL_A,
      player_solve: "idle",
      ball_solve: "idle",
      event_model: "ball-events/pickleball-v1",
      learned_segments: 2,
      rule_segments: 1,
    });
    const ballSpans = [ballSpan(MAIN_SEG, true)];
    const { result, rerender } = renderHook(
      ({ found }: { found: boolean }) =>
        useBallEvents(
          "match-1",
          true,
          SAVED,
          SEGMENTS,
          CALIBRATIONS,
          NONE,
          NONE,
          1,
          NONE,
          "idle",
          ballSpans,
          found ? FOUND_SPANS : NONE,
        ),
      { initialProps: { found: false } },
    );
    await waitFor(() => expect(result.current.from).toEqual({ learned: 2, rules: 1 }));
    expect(getBallTrackingEvents).toHaveBeenCalledTimes(1);

    rerender({ found: true });
    await waitFor(() => expect(getBallTrackingEvents).toHaveBeenCalledTimes(2));
  });

  it("retries transient errors, stops on 4xx, and polls while player_solve is solving", async () => {
    vi.useFakeTimers();
    try {
      const trackedBall = [ballSpan(MAIN_SEG, true)];
      const intermediateEvents: BallEventOut[] = [
        {
          kind: "contact",
          frame: 40,
          x: 0.25,
          y: 0.5,
          confidence: 0.9,
          hitter_id: null,
          hitter_confidence: 0,
          hidden_path: [],
        },
      ];
      vi.mocked(getBallTrackingEvents)
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValueOnce({
          events: intermediateEvents,
          model: MODEL_A,
          player_solve: "solving",
          ball_solve: "idle",
          event_model: null,
          learned_segments: 0,
          rule_segments: 0,
        })
        .mockResolvedValueOnce({
          events: [...SAMPLE_EVENTS],
          model: MODEL_A,
          player_solve: "idle",
          ball_solve: "idle",
          event_model: null,
          learned_segments: 0,
          rule_segments: 0,
        });

      const hook = renderHook(() =>
        useBallEvents(
          "match-1",
          true,
          SAVED,
          SEGMENTS,
          CALIBRATIONS,
          [],
          [],
          1,
          [],
          "idle",
          trackedBall,
          undefined,
        ),
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(getBallTrackingEvents).toHaveBeenCalledTimes(1);
      expect(hook.result.current).toEqual({ events: [], model: null, from: FROM_RULES });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(BALL_RETRY_MS);
      });
      expect(getBallTrackingEvents).toHaveBeenCalledTimes(2);
      expect(hook.result.current).toEqual({
        events: intermediateEvents,
        model: MODEL_A,
        from: FROM_RULES,
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(BALL_RETRY_MS);
      });
      expect(getBallTrackingEvents).toHaveBeenCalledTimes(3);
      expect(hook.result.current).toEqual({
        events: SAMPLE_EVENTS,
        model: MODEL_A,
        from: FROM_RULES,
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(BALL_RETRY_MS * 3);
      });
      expect(getBallTrackingEvents).toHaveBeenCalledTimes(3);
      hook.unmount();

      vi.mocked(getBallTrackingEvents).mockRejectedValueOnce(new ApiError(404, "Not found"));
      const notFound = renderHook(() =>
        useBallEvents(
          "match-1",
          true,
          SAVED,
          SEGMENTS,
          CALIBRATIONS,
          [],
          [],
          1,
          [],
          "idle",
          trackedBall,
          undefined,
        ),
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(getBallTrackingEvents).toHaveBeenCalledTimes(4);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(BALL_RETRY_MS * 3);
      });
      expect(getBallTrackingEvents).toHaveBeenCalledTimes(4);
      notFound.unmount();

      vi.mocked(getBallTrackingEvents).mockResolvedValueOnce({
        events: intermediateEvents,
        model: MODEL_A,
        player_solve: "solving",
        ball_solve: "idle",
        event_model: null,
        learned_segments: 0,
        rule_segments: 0,
      });
      const cancelled = renderHook(() =>
        useBallEvents(
          "match-1",
          true,
          SAVED,
          SEGMENTS,
          CALIBRATIONS,
          [],
          [],
          1,
          [],
          "idle",
          trackedBall,
          undefined,
        ),
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(getBallTrackingEvents).toHaveBeenCalledTimes(5);
      cancelled.unmount();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(BALL_RETRY_MS * 3);
      });
      expect(getBallTrackingEvents).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });
});
