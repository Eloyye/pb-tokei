// @vitest-environment happy-dom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type Calibration,
  type CameraMotionFramesOut,
  type CameraMotionItemOut,
  type CameraMotionOut,
  type CameraMotionSpanOut,
  cancelCameraMotion,
  getCameraMotion,
  getCameraMotionFrames,
  type PlaySegment,
  reorderCameraMotion,
  trackCameraMotion,
} from "../api/client";
import type { SaveStatus } from "../lib/saveQueue";
import { useCameraMotion, WINDOW_SIZE } from "./useCameraMotion";

type Client = typeof import("../api/client");

vi.mock("../api/client", async (importActual) => ({
  ...(await importActual<Client>()),
  getCameraMotion: vi.fn<Client["getCameraMotion"]>(),
  trackCameraMotion: vi.fn<Client["trackCameraMotion"]>(),
  cancelCameraMotion: vi.fn<Client["cancelCameraMotion"]>(),
  reorderCameraMotion: vi.fn<Client["reorderCameraMotion"]>(),
  getCameraMotionFrames: vi.fn<Client["getCameraMotionFrames"]>(),
}));

const SEGMENT: PlaySegment = { start_frame: 100, end_frame: 103, camera_view: "sideline" };
const SEGMENTS: PlaySegment[] = [SEGMENT];
const HALVES: PlaySegment[] = [
  { start_frame: 100, end_frame: 101, camera_view: "sideline" },
  { start_frame: 102, end_frame: 103, camera_view: "sideline" },
];
const CALIBRATIONS: Calibration[] = [
  {
    camera_view: "sideline",
    effective_from_frame: 100,
    reference_frame: 100,
    landmarks: {},
    not_visible: [],
  },
];
const SAVED = { state: "saved" as const };
const MATRIX_A = [
  [1, 0, 0.1],
  [0, 1, 0.2],
  [0, 0, 1],
];
const MATRIX_B = [
  [1, 0, 0.3],
  [0, 1, 0.4],
  [0, 0, 1],
];

function makeSpan(
  segment: PlaySegment = SEGMENT,
  overrides: Partial<CameraMotionSpanOut> = {},
): CameraMotionSpanOut {
  return {
    ...segment,
    calibrated: true,
    tracked: true,
    status: "done",
    item_id: null,
    cancelling: false,
    error: null,
    mapped_frames: segment.end_frame - segment.start_frame + 1,
    unmapped_frames: 0,
    unmapped_ranges: [],
    ...overrides,
  };
}

function makeQueueItem(
  id: string,
  status: CameraMotionItemOut["status"],
  overrides: Partial<CameraMotionItemOut> = {},
): CameraMotionItemOut {
  return {
    ...SEGMENT,
    id,
    match_id: "match-1",
    status,
    ...overrides,
  };
}

const READY_MOTION: CameraMotionOut = {
  status: "ready",
  error: null,
  progress: 100,
  tracked_spans: 1,
  total_spans: 1,
  unmapped_ranges: [{ start_frame: 102, end_frame: 102, camera_view: "sideline" }],
  spans: [
    makeSpan(SEGMENT, {
      mapped_frames: 3,
      unmapped_frames: 1,
      unmapped_ranges: [{ start_frame: 102, end_frame: 102, camera_view: "sideline" }],
    }),
  ],
  queue: [],
};

const LENS = { k1: 0.09, aspect: 16 / 9 };

const FRAMES_OUT: CameraMotionFramesOut = {
  start_frame: 100,
  end_frame: 103,
  court_to_image: [MATRIX_A, MATRIX_B, null, MATRIX_A],
  lens: [LENS, LENS, null, null],
  unmapped: [false, false, true, false],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((r, rej) => {
    resolve = r;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderMotionWithSegments() {
  const initialProps: { segments: PlaySegment[]; saveStatus: SaveStatus } = {
    segments: SEGMENTS,
    saveStatus: SAVED,
  };
  return renderHook(
    ({ segments, saveStatus }) =>
      useCameraMotion("match-1", true, saveStatus, segments, CALIBRATIONS, 100),
    { initialProps },
  );
}

beforeEach(() => {
  vi.mocked(getCameraMotion).mockResolvedValue(READY_MOTION);
  vi.mocked(trackCameraMotion).mockResolvedValue(READY_MOTION);
  vi.mocked(cancelCameraMotion).mockResolvedValue(READY_MOTION);
  vi.mocked(reorderCameraMotion).mockResolvedValue(READY_MOTION);
  vi.mocked(getCameraMotionFrames).mockResolvedValue(FRAMES_OUT);
});

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("useCameraMotion", () => {
  it("waits until a split saves before fetching Camera Motion for the new halves", async () => {
    const { result, rerender } = renderMotionWithSegments();
    await waitFor(() => expect(result.current.frameMatrix).toEqual(MATRIX_A));

    rerender({ segments: HALVES, saveStatus: { state: "saving" } });
    expect(result.current.motion).toBeNull();
    expect(result.current.frameMatrix).toBeUndefined();
    act(() => result.current.retryMotion(HALVES[0]!));
    expect(getCameraMotion).toHaveBeenCalledOnce();
    expect(getCameraMotionFrames).toHaveBeenCalledOnce();
    expect(trackCameraMotion).not.toHaveBeenCalled();

    const pending: CameraMotionOut = {
      status: "idle",
      error: null,
      progress: 0,
      tracked_spans: 0,
      total_spans: 2,
      unmapped_ranges: [],
      spans: HALVES.map((half) =>
        makeSpan(half, { tracked: false, status: "pending", mapped_frames: 0 }),
      ),
      queue: [],
    };
    const tracking: CameraMotionOut = {
      ...pending,
      status: "tracking",
      spans: HALVES.map((half, i) =>
        makeSpan(half, {
          tracked: false,
          status: i === 0 ? "running" : "queued",
          item_id: `item-${i}`,
          mapped_frames: 0,
        }),
      ),
      queue: HALVES.map((half, i) =>
        makeQueueItem(`item-${i}`, i === 0 ? "running" : "queued", half),
      ),
    };
    vi.mocked(getCameraMotion).mockResolvedValueOnce(pending);
    vi.mocked(trackCameraMotion).mockResolvedValueOnce(tracking);
    rerender({ segments: HALVES, saveStatus: SAVED });
    await waitFor(() => expect(result.current.motion?.status).toBe("tracking"));
    expect(result.current.motion?.spans).toEqual(tracking.spans);
    expect(getCameraMotionFrames).toHaveBeenCalledOnce();
    expect(trackCameraMotion).toHaveBeenCalledExactlyOnceWith("match-1", { priority_frame: 100 });
  });

  it("discards old frame and queue mutation responses even when undo restores the same Play Segment", async () => {
    const oldFrames = deferred<CameraMotionFramesOut>();
    const oldRetry = deferred<CameraMotionOut>();
    vi.mocked(getCameraMotionFrames).mockReturnValueOnce(oldFrames.promise);
    vi.mocked(trackCameraMotion).mockReturnValueOnce(oldRetry.promise);
    const { result, rerender } = renderMotionWithSegments();
    await waitFor(() => expect(getCameraMotionFrames).toHaveBeenCalledOnce());
    act(() => result.current.retryMotion(SEGMENT));
    expect(trackCameraMotion).toHaveBeenCalledExactlyOnceWith("match-1", { segments: [SEGMENT] });
    expect(result.current.queueBusy).toBe(true);

    rerender({ segments: HALVES, saveStatus: { state: "saving" } });
    rerender({ segments: SEGMENTS, saveStatus: SAVED });
    expect(result.current.queueBusy).toBe(false);
    await waitFor(() => expect(result.current.frameMatrix).toEqual(MATRIX_A));

    await act(async () => {
      oldFrames.resolve({ ...FRAMES_OUT, court_to_image: [MATRIX_B, MATRIX_B, null, MATRIX_A] });
      oldRetry.resolve({ ...READY_MOTION, status: "error", error: "Old tracking failure" });
    });
    expect(result.current.frameMatrix).toEqual(MATRIX_A);
    expect(result.current.motion?.status).toBe("ready");
    expect(result.current.queueBusy).toBe(false);
    expect(result.current.queueError).toBeNull();
    expect(getCameraMotionFrames).toHaveBeenCalledTimes(2);
  });

  it("auto-triggers calibrated pending spans with priority_frame and does not re-fetch on playhead scrub", async () => {
    vi.mocked(getCameraMotion).mockResolvedValueOnce({
      ...READY_MOTION,
      status: "idle",
      progress: 0,
      tracked_spans: 0,
      unmapped_ranges: [],
      spans: [makeSpan(SEGMENT, { tracked: false, status: "pending", mapped_frames: 0 })],
    });
    vi.mocked(trackCameraMotion).mockResolvedValueOnce(READY_MOTION);

    const { result, rerender } = renderHook(
      ({ frame }: { frame: number }) =>
        useCameraMotion("match-1", true, SAVED, SEGMENTS, CALIBRATIONS, frame),
      { initialProps: { frame: 101 } },
    );

    await waitFor(() => expect(result.current.frameMatrix).toEqual(MATRIX_B));
    expect(result.current.frameLens).toEqual(LENS);
    expect(trackCameraMotion).toHaveBeenCalledExactlyOnceWith("match-1", { priority_frame: 101 });
    expect(getCameraMotion).toHaveBeenCalledTimes(1);
    expect(getCameraMotionFrames).toHaveBeenCalledTimes(1);
    expect(getCameraMotionFrames).toHaveBeenCalledWith("match-1", 100, 103);
    expect(result.current.frameUnmapped).toBe(false);

    // Seeking onto an unmapped frame in the cached window returns null + frameUnmapped without re-fetching.
    rerender({ frame: 102 });
    expect(result.current.frameMatrix).toBeNull();
    expect(result.current.frameLens).toBeNull();
    expect(result.current.frameUnmapped).toBe(true);
    expect(getCameraMotion).toHaveBeenCalledTimes(1);
    expect(trackCameraMotion).toHaveBeenCalledTimes(1);
    expect(getCameraMotionFrames).toHaveBeenCalledTimes(1);
  });

  it("does not auto-requeue cancelled, errored, or uncalibrated pending spans", async () => {
    const cases: CameraMotionOut[] = [
      {
        status: "ready",
        error: null,
        progress: 0,
        tracked_spans: 0,
        total_spans: 1,
        unmapped_ranges: [],
        spans: [
          makeSpan(SEGMENT, {
            calibrated: true,
            tracked: false,
            status: "cancelled",
            mapped_frames: 0,
          }),
        ],
        queue: [],
      },
      {
        status: "error",
        error: "ffmpeg failed",
        progress: 0,
        tracked_spans: 0,
        total_spans: 1,
        unmapped_ranges: [],
        spans: [
          makeSpan(SEGMENT, {
            calibrated: true,
            tracked: false,
            status: "error",
            error: "ffmpeg failed",
            mapped_frames: 0,
          }),
        ],
        queue: [],
      },
      {
        status: "ready",
        error: null,
        progress: 0,
        tracked_spans: 0,
        total_spans: 1,
        unmapped_ranges: [],
        spans: [
          makeSpan(SEGMENT, {
            calibrated: false,
            tracked: false,
            status: "pending",
            mapped_frames: 0,
          }),
        ],
        queue: [],
      },
    ];

    for (const status of cases) {
      vi.mocked(getCameraMotion).mockResolvedValueOnce(status);
      const { result, unmount } = renderHook(() =>
        useCameraMotion("match-1", true, SAVED, SEGMENTS, CALIBRATIONS, 100),
      );
      await waitFor(() => expect(result.current.motion).toEqual(status));
      expect(trackCameraMotion).not.toHaveBeenCalled();
      unmount();
    }
  });

  it("auto-requeues a previously cancelled span after a Calibration edit makes it pending again", async () => {
    const cancelled: CameraMotionOut = {
      status: "ready",
      error: null,
      progress: 0,
      tracked_spans: 0,
      total_spans: 1,
      unmapped_ranges: [],
      spans: [makeSpan(SEGMENT, { tracked: false, status: "cancelled", mapped_frames: 0 })],
      queue: [],
    };
    const pending: CameraMotionOut = {
      ...cancelled,
      status: "idle",
      spans: [makeSpan(SEGMENT, { tracked: false, status: "pending", mapped_frames: 0 })],
    };
    const queued: CameraMotionOut = {
      ...pending,
      status: "tracking",
      spans: [
        makeSpan(SEGMENT, {
          tracked: false,
          status: "queued",
          item_id: "item-new",
          mapped_frames: 0,
        }),
      ],
      queue: [makeQueueItem("item-new", "queued")],
    };
    const edited: Calibration[] = [
      {
        ...CALIBRATIONS[0]!,
        landmarks: { near_kitchen_left: { x: 0.25, y: 0.6, frame: 100 } },
      },
    ];

    vi.mocked(getCameraMotion).mockResolvedValueOnce(cancelled).mockResolvedValueOnce(pending);
    vi.mocked(trackCameraMotion).mockResolvedValueOnce(queued);

    const { result, rerender } = renderHook(
      ({ calibrations, frame }: { calibrations: Calibration[]; frame: number }) =>
        useCameraMotion("match-1", true, SAVED, SEGMENTS, calibrations, frame),
      { initialProps: { calibrations: CALIBRATIONS, frame: 100 } },
    );

    await waitFor(() => expect(result.current.motion?.spans[0]?.status).toBe("cancelled"));
    expect(trackCameraMotion).not.toHaveBeenCalled();

    rerender({ calibrations: edited, frame: 103 });
    await waitFor(() => expect(result.current.motion?.status).toBe("tracking"));
    expect(trackCameraMotion).toHaveBeenCalledExactlyOnceWith("match-1", { priority_frame: 103 });
  });

  it("keeps an in-flight frame-window fetch when the playhead moves within the window", async () => {
    const framesReq = deferred<CameraMotionFramesOut>();
    vi.mocked(getCameraMotionFrames).mockReturnValueOnce(framesReq.promise);

    const { result, rerender } = renderHook(
      ({ frame }: { frame: number }) =>
        useCameraMotion("match-1", true, SAVED, SEGMENTS, CALIBRATIONS, frame),
      { initialProps: { frame: 100 } },
    );

    await waitFor(() => expect(getCameraMotionFrames).toHaveBeenCalledTimes(1));
    expect(result.current.frameLoading).toBe(true);

    // Advance the playhead during playback before the response resolves.
    rerender({ frame: 101 });
    rerender({ frame: 103 });
    expect(result.current.frameLoading).toBe(true);

    await act(async () => {
      framesReq.resolve(FRAMES_OUT);
      await framesReq.promise;
    });

    expect(result.current.frameLoading).toBe(false);
    expect(result.current.frameMatrix).toEqual(MATRIX_A);
    expect(getCameraMotionFrames).toHaveBeenCalledTimes(1);
  });

  it("sets frameMatrix to null and stops frameLoading if a frame-window fetch fails", async () => {
    vi.mocked(getCameraMotionFrames).mockRejectedValueOnce(new Error("network"));

    const { result } = renderHook(() =>
      useCameraMotion("match-1", true, SAVED, SEGMENTS, CALIBRATIONS, 100),
    );

    await waitFor(() => expect(result.current.frameMatrix).toBeNull());
    expect(result.current.frameLoading).toBe(false);
  });

  it("polls while tracking and re-triggers if tracking settles back to calibrated pending", async () => {
    vi.useFakeTimers();
    const tracking: CameraMotionOut = {
      status: "tracking",
      error: null,
      progress: 45,
      tracked_spans: 0,
      total_spans: 1,
      unmapped_ranges: [],
      spans: [
        makeSpan(SEGMENT, {
          tracked: false,
          status: "running",
          item_id: "item-1",
          mapped_frames: 0,
        }),
      ],
      queue: [makeQueueItem("item-1", "running")],
    };
    const pending: CameraMotionOut = {
      ...tracking,
      status: "idle",
      progress: 0,
      spans: [makeSpan(SEGMENT, { tracked: false, status: "pending", mapped_frames: 0 })],
      queue: [],
    };
    vi.mocked(getCameraMotion)
      .mockResolvedValueOnce(tracking)
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce(READY_MOTION);
    vi.mocked(trackCameraMotion).mockResolvedValueOnce(tracking);

    const { result } = renderHook(() =>
      useCameraMotion("match-1", true, SAVED, SEGMENTS, CALIBRATIONS, 100),
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.motion?.status).toBe("tracking");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1200);
    });
    expect(trackCameraMotion).toHaveBeenCalledExactlyOnceWith("match-1", { priority_frame: 100 });
    expect(result.current.motion?.status).toBe("tracking");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1200);
    });
    expect(result.current.motion?.status).toBe("ready");
    expect(result.current.frameMatrix).toEqual(MATRIX_A);

    const callsWhenReady = vi.mocked(getCameraMotion).mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3600);
    });
    expect(getCameraMotion).toHaveBeenCalledTimes(callsWhenReady);
  });

  it("supports cancelMotion, reorderMotion, and retryMotion with busy/error states and poll race protection", async () => {
    vi.useFakeTimers();
    const tracking: CameraMotionOut = {
      status: "tracking",
      error: null,
      progress: 25,
      tracked_spans: 0,
      total_spans: 1,
      unmapped_ranges: [],
      spans: [
        makeSpan(SEGMENT, {
          tracked: false,
          status: "queued",
          item_id: "item-1",
          mapped_frames: 0,
        }),
      ],
      queue: [
        makeQueueItem("other-1", "running", { match_id: "match-2" }),
        makeQueueItem("item-1", "queued"),
      ],
    };
    const cancelled: CameraMotionOut = {
      ...tracking,
      status: "ready",
      progress: 0,
      spans: [makeSpan(SEGMENT, { tracked: false, status: "cancelled", mapped_frames: 0 })],
      queue: [],
    };
    const stalePoll = deferred<CameraMotionOut>();
    const cancelReq = deferred<CameraMotionOut>();
    vi.mocked(getCameraMotion)
      .mockResolvedValueOnce(tracking)
      .mockReturnValueOnce(stalePoll.promise);
    vi.mocked(cancelCameraMotion).mockReturnValueOnce(cancelReq.promise);
    vi.mocked(reorderCameraMotion).mockRejectedValueOnce(new Error("Item is no longer waiting"));
    vi.mocked(trackCameraMotion).mockResolvedValueOnce(tracking);

    const { result } = renderHook(() =>
      useCameraMotion("match-1", true, SAVED, SEGMENTS, CALIBRATIONS, 100, true, true),
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.motion).toEqual(tracking);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1200);
    });
    expect(getCameraMotion).toHaveBeenCalledTimes(2);

    act(() => result.current.cancelMotion("item-1"));
    expect(result.current.queueBusy).toBe(true);
    expect(cancelCameraMotion).toHaveBeenCalledExactlyOnceWith("match-1", "item-1");

    await act(async () => {
      cancelReq.resolve(cancelled);
      await cancelReq.promise;
    });
    expect(result.current.queueBusy).toBe(false);
    expect(result.current.motion).toEqual(cancelled);

    await act(async () => {
      stalePoll.resolve(tracking);
      await stalePoll.promise;
    });
    expect(result.current.motion).toEqual(cancelled);

    await act(async () => {
      result.current.reorderMotion("item-1", { relative_to: null, placement: "before" });
      await Promise.resolve();
    });
    expect(reorderCameraMotion).toHaveBeenCalledExactlyOnceWith("match-1", "item-1", {
      relative_to: null,
      placement: "before",
    });
    expect(result.current.queueError).toBe("Item is no longer waiting");

    await act(async () => {
      result.current.retryMotion(SEGMENT);
      await Promise.resolve();
    });
    expect(trackCameraMotion).toHaveBeenCalledExactlyOnceWith("match-1", { segments: [SEGMENT] });
    expect(result.current.queueError).toBeNull();
    expect(result.current.motion).toEqual(tracking);
  });

  it("polls for other Matches in the queue only while watchQueue is true", async () => {
    vi.useFakeTimers();
    const otherMatchActive: CameraMotionOut = {
      ...READY_MOTION,
      queue: [makeQueueItem("other-1", "running", { match_id: "match-2" })],
    };
    const otherMatchDone: CameraMotionOut = {
      ...READY_MOTION,
      queue: [],
    };
    vi.mocked(getCameraMotion)
      .mockResolvedValueOnce(otherMatchActive)
      .mockResolvedValueOnce(otherMatchDone);

    const { result, rerender } = renderHook(
      ({ watchQueue }: { watchQueue: boolean }) =>
        useCameraMotion("match-1", true, SAVED, SEGMENTS, CALIBRATIONS, 100, true, watchQueue),
      { initialProps: { watchQueue: false } },
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.motion?.queue).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3600);
    });
    expect(getCameraMotion).toHaveBeenCalledTimes(1);

    rerender({ watchQueue: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1200);
    });
    expect(getCameraMotion).toHaveBeenCalledTimes(2);
    expect(result.current.motion?.queue).toHaveLength(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3600);
    });
    expect(getCameraMotion).toHaveBeenCalledTimes(2);
  });

  it("clears stale motion and cached windows when Calibrations change", async () => {
    const edited: Calibration[] = [
      {
        ...CALIBRATIONS[0]!,
        landmarks: { near_kitchen_left: { x: 0.25, y: 0.6, frame: 100 } },
      },
    ];
    const nextMotionReq = deferred<CameraMotionOut>();

    const { result, rerender } = renderHook(
      ({ calibrations }: { calibrations: Calibration[] }) =>
        useCameraMotion("match-1", true, SAVED, SEGMENTS, calibrations, 100),
      { initialProps: { calibrations: CALIBRATIONS } },
    );

    await waitFor(() => expect(result.current.frameMatrix).toEqual(MATRIX_A));

    vi.mocked(getCameraMotion).mockReturnValueOnce(nextMotionReq.promise);
    rerender({ calibrations: edited });

    // Stale motion and frame matrix are cleared immediately while the new scope loads.
    expect(result.current.motion).toBeNull();
    expect(result.current.frameMatrix).toBeUndefined();

    await act(async () => {
      nextMotionReq.resolve(READY_MOTION);
      await nextMotionReq.promise;
    });
    await waitFor(() => expect(result.current.frameMatrix).toEqual(MATRIX_A));
    expect(getCameraMotionFrames).toHaveBeenCalledTimes(2);
  });

  it("splits spans longer than WINDOW_SIZE into chunked frame requests", async () => {
    const longEnd = WINDOW_SIZE + 500;
    const longSegment: PlaySegment = { start_frame: 0, end_frame: longEnd, camera_view: "main" };
    const longMotion: CameraMotionOut = {
      status: "ready",
      error: null,
      progress: 100,
      tracked_spans: 1,
      total_spans: 1,
      unmapped_ranges: [],
      spans: [makeSpan(longSegment, { mapped_frames: longEnd + 1 })],
      queue: [],
    };
    vi.mocked(getCameraMotion).mockResolvedValue(longMotion);
    vi.mocked(getCameraMotionFrames).mockImplementation(async (_id, start, end) => ({
      start_frame: start,
      end_frame: end,
      court_to_image: Array.from({ length: end - start + 1 }, () =>
        start === 0 ? MATRIX_A : MATRIX_B,
      ),
      lens: Array.from({ length: end - start + 1 }, () => null),
      unmapped: Array.from({ length: end - start + 1 }, () => false),
    }));

    const { result, rerender } = renderHook(
      ({ frame }: { frame: number }) =>
        useCameraMotion("match-1", true, SAVED, [longSegment], CALIBRATIONS, frame),
      { initialProps: { frame: 100 } },
    );

    await waitFor(() => expect(result.current.frameMatrix).toEqual(MATRIX_A));
    expect(getCameraMotionFrames).toHaveBeenCalledWith("match-1", 0, WINDOW_SIZE - 1);

    rerender({ frame: WINDOW_SIZE + 10 });
    await waitFor(() => expect(result.current.frameMatrix).toEqual(MATRIX_B));
    expect(getCameraMotionFrames).toHaveBeenCalledWith("match-1", WINDOW_SIZE, longEnd);
  });

  it("retries tracking for a specific Play Segment when retryMotion is called after an error", async () => {
    vi.mocked(getCameraMotion).mockResolvedValueOnce({
      status: "error",
      error: "ffmpeg error",
      progress: 0,
      tracked_spans: 0,
      total_spans: 1,
      unmapped_ranges: [],
      spans: [
        makeSpan(SEGMENT, {
          tracked: false,
          status: "error",
          error: "ffmpeg error",
          mapped_frames: 0,
        }),
      ],
      queue: [],
    });

    const { result } = renderHook(() =>
      useCameraMotion("match-1", true, SAVED, SEGMENTS, CALIBRATIONS, 100),
    );

    await waitFor(() => expect(result.current.motion?.status).toBe("error"));
    expect(trackCameraMotion).not.toHaveBeenCalled();

    act(() => result.current.retryMotion(SEGMENT));
    await waitFor(() => expect(result.current.motion?.status).toBe("ready"));
    expect(trackCameraMotion).toHaveBeenCalledExactlyOnceWith("match-1", { segments: [SEGMENT] });
  });

  it("leaves uncalibrated frames inside a partially calibrated Play Segment undefined instead of unmapped", async () => {
    const partialSegment: PlaySegment = { start_frame: 0, end_frame: 3, camera_view: "sideline" };
    vi.mocked(getCameraMotion).mockResolvedValue({
      status: "ready",
      error: null,
      progress: 100,
      tracked_spans: 1,
      total_spans: 1,
      unmapped_ranges: [{ start_frame: 3, end_frame: 3, camera_view: "sideline" }],
      spans: [
        makeSpan(partialSegment, {
          tracked: true,
          status: "done",
          mapped_frames: 1,
          unmapped_frames: 1,
          unmapped_ranges: [{ start_frame: 3, end_frame: 3, camera_view: "sideline" }],
        }),
      ],
      queue: [],
    });
    vi.mocked(getCameraMotionFrames).mockResolvedValue({
      start_frame: 0,
      end_frame: 3,
      court_to_image: [null, null, MATRIX_A, null],
      lens: [null, null, LENS, null],
      unmapped: [false, false, false, true],
    });

    const { result, rerender } = renderHook(
      ({ frame }: { frame: number }) =>
        useCameraMotion("match-1", true, SAVED, [partialSegment], CALIBRATIONS, frame),
      { initialProps: { frame: 2 } },
    );

    await waitFor(() => expect(result.current.frameMatrix).toEqual(MATRIX_A));
    expect(result.current.frameUnmapped).toBe(false);

    rerender({ frame: 0 });
    expect(result.current.frameMatrix).toBeUndefined();
    expect(result.current.frameUnmapped).toBe(false);
    expect(result.current.frameLoading).toBe(false);

    rerender({ frame: 3 });
    expect(result.current.frameMatrix).toBeNull();
    expect(result.current.frameUnmapped).toBe(true);
  });

  it("does nothing while disabled or while edits are still saving", () => {
    const disabled = renderHook(() =>
      useCameraMotion("match-1", false, SAVED, SEGMENTS, CALIBRATIONS, 100),
    );
    const saving = renderHook(() =>
      useCameraMotion("match-1", true, { state: "saving" }, SEGMENTS, CALIBRATIONS, 100),
    );

    expect(getCameraMotion).not.toHaveBeenCalled();
    expect(disabled.result.current.motion).toBeNull();
    expect(disabled.result.current.frameMatrix).toBeUndefined();
    expect(saving.result.current.motion).toBeNull();
    expect(saving.result.current.frameMatrix).toBeUndefined();
  });
});
