// @vitest-environment happy-dom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type Calibration,
  cancelPlayerTracking,
  getPlayerTracking,
  getPlayerTrackingFrames,
  notifyBallModelChanged,
  type PlayerAnchor,
  type PlayerTrackingFrameOut,
  type PlayerTrackingFramesOut,
  type PlayerTrackingOut,
  type PlaySegment,
  reorderPlayerTracking,
  retryLayer2Solve,
  type TeamEnd,
  trackPlayers,
} from "../api/client";
import type { SaveStatus } from "../lib/saveQueue";
import { PLAYER_WINDOW_SIZE, usePlayerTracking } from "./usePlayerTracking";

type Client = typeof import("../api/client");

vi.mock("../api/client", async (importActual) => ({
  ...(await importActual<Client>()),
  getPlayerTracking: vi.fn<Client["getPlayerTracking"]>(),
  trackPlayers: vi.fn<Client["trackPlayers"]>(),
  cancelPlayerTracking: vi.fn<Client["cancelPlayerTracking"]>(),
  reorderPlayerTracking: vi.fn<Client["reorderPlayerTracking"]>(),
  getPlayerTrackingFrames: vi.fn<Client["getPlayerTrackingFrames"]>(),
  retryLayer2Solve: vi.fn<Client["retryLayer2Solve"]>(),
}));

const SEGMENT: PlaySegment = { start_frame: 0, end_frame: 399, camera_view: "main" };
const SEGMENTS = [SEGMENT];
const CALIBRATIONS: Calibration[] = [
  {
    camera_view: "main",
    effective_from_frame: 0,
    reference_frame: 0,
    landmarks: {},
    not_visible: [],
  },
];
const EMPTY_ANCHORS: PlayerAnchor[] = [];
const EMPTY_ENDS: TeamEnd[] = [];
const SAVED = { state: "saved" as const };

const LOCAL_ITEM = { backend: "local", phase: null } as const;

const SPAN = {
  ...SEGMENT,
  tracked: false,
  status: "pending" as const,
  mapped: true,
  item_id: null,
  backend: null,
  phase: null,
  cancelling: false,
  error: null,
};

const IDLE_STATUS: PlayerTrackingOut = {
  status: "idle",
  error: null,
  device: "mps",
  progress: 0,
  tracked_segments: 0,
  total_segments: 1,
  opposite_end_flip_y_ft: 2.0,
  solve: { state: "idle", solved_segments: 0, total_segments: 0, error: null },
  ball_event_spans: [],
  ball_model: "wasb-sbdt/pickleball-v1",
  ball_model_warning: null,
  ball_spans: [],
  spans: [SPAN],
  queue: [],
};

const TRACKING_STATUS: PlayerTrackingOut = {
  ...IDLE_STATUS,
  status: "tracking",
  progress: 40,
  spans: [{ ...SPAN, item_id: "item-1", status: "running", backend: "local" }],
  queue: [
    {
      ...SEGMENT,
      id: "item-1",
      match_id: "match-1",
      task_kind: "player_layer1",
      status: "running",
      ...LOCAL_ITEM,
    },
  ],
};

const READY_STATUS: PlayerTrackingOut = {
  ...IDLE_STATUS,
  status: "ready",
  progress: 100,
  tracked_segments: 1,
  spans: [{ ...SPAN, tracked: true, status: "done" }],
};

/** A status whose Players are waiting, running or not queued. */
function playersAre(status: "pending" | "queued" | "running"): PlayerTrackingOut {
  const item_id = status === "pending" ? null : "item-1";
  return { ...TRACKING_STATUS, spans: [{ ...SPAN, item_id, status }] };
}

function makeFramesWindow(start: number, end: number): PlayerTrackingFramesOut {
  const frames: PlayerTrackingFrameOut[] = [];
  for (let f = start; f <= end; f++) {
    frames.push({
      frame: f,
      near_team_id: "team-a",
      players: [],
      detections: [],
    });
  }
  return { start_frame: start, end_frame: end, frames, solve: "idle" };
}

/** The last solve's window, outdated while a newer solve runs or after it failed. */
function outdatedWindow(
  start: number,
  end: number,
  solve: "solving" | "error",
): PlayerTrackingFramesOut {
  const window = makeFramesWindow(start, end);
  return {
    ...window,
    solve,
    frames: window.frames.map((frame) => ({ ...frame, near_team_id: "team-b" })),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.mocked(getPlayerTracking).mockResolvedValue(IDLE_STATUS);
  vi.mocked(trackPlayers).mockResolvedValue(TRACKING_STATUS);
  vi.mocked(cancelPlayerTracking).mockResolvedValue(IDLE_STATUS);
  vi.mocked(getPlayerTrackingFrames).mockImplementation(async (_id, s, e) =>
    makeFramesWindow(s, e),
  );
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.useRealTimers();
});

/** Tracking at frame 10 of SEGMENTS, for a new Shot's snapshot. */
function renderAt(enabled = true, anchors: PlayerAnchor[] = EMPTY_ANCHORS) {
  return renderHook(() =>
    usePlayerTracking(
      "match-1",
      enabled,
      SAVED,
      SEGMENTS,
      CALIBRATIONS,
      anchors,
      EMPTY_ENDS,
      0,
      10,
    ),
  );
}

describe("usePlayerTracking", () => {
  it("drops the original status and frame data when a split is awaiting autosave", async () => {
    vi.mocked(getPlayerTracking).mockResolvedValue(READY_STATUS);
    const initialProps: { segments: PlaySegment[]; saveStatus: SaveStatus } = {
      segments: SEGMENTS,
      saveStatus: SAVED,
    };
    const { result, rerender } = renderHook(
      ({ segments, saveStatus }) =>
        usePlayerTracking(
          "match-1",
          true,
          saveStatus,
          segments,
          CALIBRATIONS,
          EMPTY_ANCHORS,
          EMPTY_ENDS,
          0,
          10,
        ),
      { initialProps },
    );
    await waitFor(() => expect(result.current.frameData?.frame).toBe(10));
    const stale = deferred<PlayerTrackingFramesOut>();
    vi.mocked(getPlayerTrackingFrames).mockReturnValueOnce(stale.promise);
    const requested = result.current.trackingAt(350);

    const halves: PlaySegment[] = [
      { start_frame: 0, end_frame: 124, camera_view: "main" },
      { start_frame: 125, end_frame: 399, camera_view: "main" },
    ];
    rerender({ segments: halves, saveStatus: { state: "saving" } });
    expect(result.current.status).toBeNull();
    expect(result.current.playhead.span).toBeUndefined();
    expect(result.current.frameData).toBeUndefined();
    expect(result.current.cachedAt(10)).toBeUndefined();
    expect(await result.current.trackingAt(10)).toBeUndefined();
    expect(getPlayerTrackingFrames).toHaveBeenCalledTimes(2);

    const pending: PlayerTrackingOut = {
      ...IDLE_STATUS,
      total_segments: 2,
      spans: halves.map((segment) => ({ ...SPAN, ...segment })),
    };
    vi.mocked(getPlayerTracking).mockResolvedValueOnce(pending);
    rerender({ segments: halves, saveStatus: SAVED });
    await waitFor(() => expect(result.current.status).toEqual(pending));
    expect(result.current.cachedAt(10)).toBeNull();
    expect(trackPlayers).not.toHaveBeenCalled();

    rerender({ segments: SEGMENTS, saveStatus: { state: "saving" } });
    rerender({ segments: SEGMENTS, saveStatus: SAVED });
    await waitFor(() => expect(result.current.status).toEqual(READY_STATUS));
    stale.resolve(makeFramesWindow(350, 350));
    expect(await requested).toBeUndefined();
  });

  it("loads status without auto-triggering tracking, then polls after explicit startTracking until ready", async () => {
    vi.useFakeTimers();
    vi.mocked(getPlayerTracking)
      .mockResolvedValueOnce(IDLE_STATUS)
      .mockResolvedValueOnce(TRACKING_STATUS)
      .mockResolvedValueOnce(READY_STATUS);

    const { result } = renderHook(() =>
      usePlayerTracking(
        "match-1",
        true,
        SAVED,
        SEGMENTS,
        CALIBRATIONS,
        EMPTY_ANCHORS,
        EMPTY_ENDS,
        0,
        25,
      ),
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.status?.status).toBe("idle");
    expect(trackPlayers).not.toHaveBeenCalled();

    // Explicit trigger passes priority_frame and enters polling mode.
    await act(async () => {
      result.current.startTracking({ priority_frame: 25 });
      await Promise.resolve();
    });
    expect(trackPlayers).toHaveBeenCalledWith("match-1", { priority_frame: 25 });
    await act(async () => {
      result.current.startTracking({ priority_frame: 25, backend: "cloud" });
      await Promise.resolve();
    });
    expect(trackPlayers).toHaveBeenLastCalledWith("match-1", {
      priority_frame: 25,
      backend: "cloud",
    });
    expect(result.current.status?.status).toBe("tracking");

    // First poll still tracking -> schedules next poll.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100);
    });
    expect(result.current.status?.status).toBe("tracking");

    // Second poll completes ready -> fetches the aligned frame window.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100);
    });
    expect(result.current.status?.status).toBe("ready");
    expect(getPlayerTrackingFrames).toHaveBeenCalledWith("match-1", 0, PLAYER_WINDOW_SIZE - 1);
    expect(result.current.frameData?.frame).toBe(25);
  });

  it("cancels an active tracking job and polls only while its Play Segment is at the playhead", async () => {
    vi.useFakeTimers();
    vi.mocked(getPlayerTracking).mockResolvedValue(TRACKING_STATUS);

    const { result, rerender } = renderHook(
      ({ frame }) =>
        usePlayerTracking(
          "match-1",
          true,
          SAVED,
          SEGMENTS,
          CALIBRATIONS,
          EMPTY_ANCHORS,
          EMPTY_ENDS,
          0,
          frame,
        ),
      { initialProps: { frame: 10 } },
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.status?.status).toBe("tracking");

    await act(async () => {
      result.current.cancelTracking("item-1");
      await Promise.resolve();
    });
    expect(cancelPlayerTracking).toHaveBeenCalledWith("match-1", "item-1");
    expect(result.current.status?.status).toBe("idle");

    vi.mocked(getPlayerTracking).mockResolvedValue(IDLE_STATUS);
    const callsAfterCancel = vi.mocked(getPlayerTracking).mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(getPlayerTracking).toHaveBeenCalledTimes(callsAfterCancel + 1);
    rerender({ frame: 400 });
    const callsOutsidePlay = vi.mocked(getPlayerTracking).mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(getPlayerTracking).toHaveBeenCalledTimes(callsOutsidePlay);
  });

  describe("Track now and Cancel for a whole Play Segment", () => {
    const front = { segments: [SEGMENT], front: true };
    const ball = { ...front, task_kind: "ball" };

    it.each([
      ["both, with its Players waiting", "both", "queued", [front, ball, front]],
      ["both, with its Players running", "both", "running", [front, ball]],
      ["only its Players", "player_layer1", "queued", [front]],
      ["only its ball", "ball", "pending", [ball]],
      ["its ball, behind its waiting Players", "ball", "queued", [ball, front]],
    ] as const)("queues %s at the front", async (_name, kinds, status, requests) => {
      vi.mocked(trackPlayers).mockResolvedValue(playersAre(status));
      const { result } = renderAt();
      await waitFor(() => expect(result.current.status).not.toBeNull());

      act(() => result.current.trackSegment(SEGMENT, kinds));
      await waitFor(() => expect(result.current.queueBusy).toBe(false));
      expect(vi.mocked(trackPlayers).mock.calls).toEqual(
        requests.map((request) => ["match-1", request]),
      );
    });

    it("doesn't queue the ball when its Players can't be queued", async () => {
      vi.mocked(trackPlayers).mockRejectedValue(new Error("Queue is closed"));
      const { result } = renderAt();
      await waitFor(() => expect(result.current.status).not.toBeNull());

      act(() => result.current.trackSegment(SEGMENT, "both"));
      await waitFor(() => expect(result.current.playhead.error).toBe("Queue is closed"));
      expect(trackPlayers).toHaveBeenCalledTimes(1);
    });

    it("cancels its items in the order given", async () => {
      const { result } = renderAt();
      await waitFor(() => expect(result.current.status).not.toBeNull());

      act(() => result.current.cancelSegment(SEGMENT, ["waiting", "running"]));
      await waitFor(() => expect(result.current.queueBusy).toBe(false));
      expect(vi.mocked(cancelPlayerTracking).mock.calls).toEqual([
        ["match-1", "waiting"],
        ["match-1", "running"],
      ]);
    });
  });

  it("fetches once on entering each tracked Play Segment and keeps its banner status during a save", async () => {
    vi.useFakeTimers();
    const second = { ...SEGMENT, start_frame: 400, end_frame: 799 };
    const segments = [SEGMENT, second];
    const readySpans = READY_STATUS.spans.map((span) => ({ ...span, ...second, mapped: false }));
    vi.mocked(getPlayerTracking).mockResolvedValue({
      ...READY_STATUS,
      total_segments: 2,
      tracked_segments: 2,
      spans: [...READY_STATUS.spans, ...readySpans],
    });
    const initialProps: { frame: number; saveStatus: SaveStatus } = {
      frame: 10,
      saveStatus: SAVED,
    };
    const { result, rerender } = renderHook(
      ({ frame, saveStatus }) =>
        usePlayerTracking(
          "match-1",
          true,
          saveStatus,
          segments,
          CALIBRATIONS,
          EMPTY_ANCHORS,
          EMPTY_ENDS,
          0,
          frame,
        ),
      { initialProps },
    );
    await act(async () => {});
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(getPlayerTracking).toHaveBeenCalledTimes(1);
    rerender({ frame: 20, saveStatus: SAVED });
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(getPlayerTracking).toHaveBeenCalledTimes(1);

    rerender({ frame: 400, saveStatus: SAVED });
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(getPlayerTracking).toHaveBeenCalledTimes(2);
    expect(result.current.playhead.span?.start_frame).toBe(second.start_frame);

    rerender({ frame: 400, saveStatus: { state: "saving" } });
    expect(result.current.status).toBeNull();
    expect(result.current.playhead.span).toEqual(readySpans[0]);
    // The boxes stay on screen while an edit saves.
    expect(result.current.frameData?.frame).toBe(400);
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(getPlayerTracking).toHaveBeenCalledTimes(2);
  });

  it("polls the status while the Layer 2 solve runs, and stops once it lands", async () => {
    vi.useFakeTimers();
    const solving = (solved: number): PlayerTrackingOut => ({
      ...READY_STATUS,
      solve: { state: "solving", solved_segments: solved, total_segments: 2, error: null },
    });
    vi.mocked(getPlayerTracking)
      .mockResolvedValueOnce(solving(0))
      .mockResolvedValueOnce(solving(1))
      .mockResolvedValue({
        ...READY_STATUS,
        solve: { state: "idle", solved_segments: 2, total_segments: 2, error: null },
      });
    const { result } = renderAt();
    await act(async () => {});
    expect(result.current.status?.solve.solved_segments).toBe(0);

    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(result.current.status?.solve.solved_segments).toBe(1);
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(result.current.status?.solve.state).toBe("idle");

    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(getPlayerTracking).toHaveBeenCalledTimes(3);
  });

  it("caches frame windows across seeks and fetches the next window past PLAYER_WINDOW_SIZE", async () => {
    vi.mocked(getPlayerTracking).mockResolvedValue(READY_STATUS);

    const { result, rerender } = renderHook(
      ({ frame }: { frame: number }) =>
        usePlayerTracking(
          "match-1",
          true,
          SAVED,
          SEGMENTS,
          CALIBRATIONS,
          EMPTY_ANCHORS,
          EMPTY_ENDS,
          0,
          frame,
        ),
      { initialProps: { frame: 10 } },
    );

    await waitFor(() => expect(result.current.frameData?.frame).toBe(10));
    expect(getPlayerTrackingFrames).toHaveBeenCalledTimes(1);
    expect(getPlayerTrackingFrames).toHaveBeenCalledWith("match-1", 0, PLAYER_WINDOW_SIZE - 1);

    // Seeking within the same window reuses the cached window without a new fetch.
    rerender({ frame: 120 });
    expect(result.current.frameData?.frame).toBe(120);
    expect(getPlayerTrackingFrames).toHaveBeenCalledTimes(1);

    // Seeking into the second chunk fetches [PLAYER_WINDOW_SIZE, 399].
    rerender({ frame: 350 });
    await waitFor(() => expect(result.current.frameData?.frame).toBe(350));
    expect(getPlayerTrackingFrames).toHaveBeenCalledTimes(2);
    expect(getPlayerTrackingFrames).toHaveBeenLastCalledWith("match-1", PLAYER_WINDOW_SIZE, 399);
  });

  it("ignores stale status and frame responses after switching to another Match", async () => {
    const match1Status = deferred<PlayerTrackingOut>();
    const match2Status = deferred<PlayerTrackingOut>();
    const match1Frames = deferred<PlayerTrackingFramesOut>();

    vi.mocked(getPlayerTracking)
      .mockReturnValueOnce(match1Status.promise)
      .mockReturnValueOnce(match2Status.promise);
    vi.mocked(getPlayerTrackingFrames).mockReturnValueOnce(match1Frames.promise);

    const { result, rerender } = renderHook(
      ({ matchId }: { matchId: string }) =>
        usePlayerTracking(
          matchId,
          true,
          SAVED,
          SEGMENTS,
          CALIBRATIONS,
          EMPTY_ANCHORS,
          EMPTY_ENDS,
          0,
          5,
        ),
      { initialProps: { matchId: "match-1" } },
    );

    // Switch to match-2 while match-1's status request is still in flight.
    rerender({ matchId: "match-2" });
    expect(result.current.status).toBeNull();

    // Resolve match-1 late: must NOT overwrite match-2's status!
    await act(async () => {
      match1Status.resolve(READY_STATUS);
      await match1Status.promise;
    });
    expect(result.current.status).toBeNull();

    // Now resolve match-2 cleanly.
    await act(async () => {
      match2Status.resolve({ ...IDLE_STATUS, device: "cpu" });
      await match2Status.promise;
    });
    expect(result.current.status?.device).toBe("cpu");
  });

  it("refreshes a visible idle queue and keeps an older poll from overwriting an action", async () => {
    vi.useFakeTimers();
    const oldPoll = deferred<PlayerTrackingOut>();
    const updated: PlayerTrackingOut = {
      ...IDLE_STATUS,
      queue: [
        {
          ...SEGMENT,
          id: "other",
          match_id: "match-2",
          task_kind: "player_layer1",
          status: "running",
          ...LOCAL_ITEM,
        },
      ],
    };
    vi.mocked(getPlayerTracking)
      .mockResolvedValueOnce(IDLE_STATUS)
      .mockResolvedValueOnce(updated)
      .mockReturnValueOnce(oldPoll.promise);
    vi.mocked(reorderPlayerTracking).mockRejectedValueOnce(new Error("Item is no longer waiting"));

    const { result } = renderHook(() =>
      usePlayerTracking(
        "match-1",
        true,
        SAVED,
        SEGMENTS,
        CALIBRATIONS,
        EMPTY_ANCHORS,
        EMPTY_ENDS,
        0,
        10,
        true,
      ),
    );
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(result.current.status?.queue).toEqual(updated.queue);
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    await act(async () => result.current.startTracking({ segments: [SEGMENT] }));
    expect(trackPlayers).toHaveBeenCalledWith("match-1", { segments: [SEGMENT] });
    await act(async () => oldPoll.resolve(updated));
    expect(result.current.status).toEqual(TRACKING_STATUS);

    await act(async () => result.current.reorderTracking("item-1", { placement: "before" }));
    expect(reorderPlayerTracking).toHaveBeenCalledWith("match-1", "item-1", {
      placement: "before",
    });
    expect(result.current.queueError).toBe("Item is no longer waiting");
  });

  it("returns null from startTracking on success and the error message on failure", async () => {
    vi.mocked(trackPlayers)
      .mockResolvedValueOnce(TRACKING_STATUS)
      .mockRejectedValueOnce(new Error("Estimated cloud cost exceeds limit."));
    const { result } = renderAt();
    await waitFor(() => expect(result.current.status).toEqual(IDLE_STATUS));

    let okResult: string | null = "unset";
    await act(async () => {
      okResult = await result.current.startTracking({ priority_frame: 10, backend: "cloud" });
    });
    expect(okResult).toBeNull();

    let errResult: string | null = null;
    await act(async () => {
      errResult = await result.current.startTracking({ priority_frame: 10, backend: "cloud" });
    });
    expect(errResult).toBe("Estimated cloud cost exceeds limit.");
    expect(result.current.queueError).toBe("Estimated cloud cost exceeds limit.");
  });

  it("shows an outdated window and asks for it again until the solve lands", async () => {
    vi.useFakeTimers();
    vi.mocked(getPlayerTracking).mockResolvedValue(READY_STATUS);
    vi.mocked(getPlayerTrackingFrames)
      .mockImplementationOnce(async (_id, start, end) => outdatedWindow(start, end, "solving"))
      .mockImplementationOnce(async (_id, start, end) => outdatedWindow(start, end, "solving"));
    const { result } = renderAt();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current.frameData?.near_team_id).toBe("team-b");
    expect(getPlayerTrackingFrames).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(getPlayerTrackingFrames).toHaveBeenCalledTimes(2);
    expect(result.current.frameData?.near_team_id).toBe("team-b");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(getPlayerTrackingFrames).toHaveBeenCalledTimes(3);
    expect(result.current.frameData?.near_team_id).toBe("team-a");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(getPlayerTrackingFrames).toHaveBeenCalledTimes(3);
  });

  it("stops asking for a window once its solve failed", async () => {
    vi.useFakeTimers();
    vi.mocked(getPlayerTracking).mockResolvedValue(READY_STATUS);
    vi.mocked(getPlayerTrackingFrames)
      .mockImplementationOnce(async (_id, start, end) => outdatedWindow(start, end, "solving"))
      .mockImplementationOnce(async (_id, start, end) => outdatedWindow(start, end, "error"));
    const { result } = renderAt();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(getPlayerTrackingFrames).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(getPlayerTrackingFrames).toHaveBeenCalledTimes(2);
    expect(result.current.frameData?.near_team_id).toBe("team-b");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(getPlayerTrackingFrames).toHaveBeenCalledTimes(2);
  });

  it("re-reads the status once the loaded window starts solving, and polls it until it lands", async () => {
    vi.useFakeTimers();
    const solving: PlayerTrackingOut = {
      ...READY_STATUS,
      solve: { state: "solving", solved_segments: 1, total_segments: 2, error: null },
    };
    vi.mocked(getPlayerTracking)
      .mockResolvedValueOnce(READY_STATUS)
      .mockResolvedValueOnce(solving)
      .mockResolvedValue(READY_STATUS);
    vi.mocked(getPlayerTrackingFrames).mockImplementationOnce(async (_id, start, end) =>
      outdatedWindow(start, end, "solving"),
    );
    const { result } = renderAt();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current.windowSolve).toBe("solving");
    expect(result.current.status?.solve.solved_segments).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(result.current.windowSolve).toBe("idle");
    expect(result.current.status?.solve.state).toBe("idle");
  });

  it("counts an edit's window as solving until it arrives, and not after its request fails", async () => {
    vi.mocked(getPlayerTracking).mockResolvedValue(READY_STATUS);
    const anchor: PlayerAnchor = {
      frame: 5,
      player_id: "p1",
      kind: "identity",
      image_x: 0.5,
      image_y: 0.5,
    };
    const { result, rerender } = renderHook(
      ({ anchors }) =>
        usePlayerTracking(
          "match-1",
          true,
          SAVED,
          SEGMENTS,
          CALIBRATIONS,
          anchors,
          EMPTY_ENDS,
          0,
          10,
        ),
      { initialProps: { anchors: EMPTY_ANCHORS } },
    );
    await waitFor(() => expect(result.current.windowSolve).toBe("idle"));

    const edited = deferred<PlayerTrackingFramesOut>();
    vi.mocked(getPlayerTrackingFrames).mockReturnValueOnce(edited.promise);
    rerender({ anchors: [anchor] });
    expect(result.current.windowSolve).toBe("solving");
    expect(result.current.frameData?.frame).toBe(10);

    await act(async () => edited.resolve(makeFramesWindow(0, 299)));
    expect(result.current.windowSolve).toBe("idle");

    vi.mocked(getPlayerTrackingFrames).mockRejectedValueOnce(new Error("offline"));
    rerender({ anchors: EMPTY_ANCHORS });
    await waitFor(() => expect(result.current.windowSolve).toBeNull());
    expect(result.current.frameData).toBeUndefined();
  });

  it("retries a failed solve and asks for the loaded window again", async () => {
    vi.useFakeTimers();
    const failed: PlayerTrackingOut = {
      ...READY_STATUS,
      solve: { state: "error", solved_segments: 0, total_segments: 1, error: "court solve failed" },
    };
    vi.mocked(getPlayerTracking).mockResolvedValue(failed);
    vi.mocked(getPlayerTrackingFrames)
      .mockImplementationOnce(async (_id, start, end) => outdatedWindow(start, end, "error"))
      .mockImplementationOnce(async (_id, start, end) => outdatedWindow(start, end, "solving"));
    vi.mocked(retryLayer2Solve).mockResolvedValue({
      ...READY_STATUS,
      solve: { state: "solving", solved_segments: 0, total_segments: 1, error: null },
    });
    const { result } = renderAt();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current.windowSolve).toBe("error");

    vi.mocked(getPlayerTracking).mockResolvedValue({
      ...READY_STATUS,
      solve: { state: "solving", solved_segments: 0, total_segments: 1, error: null },
    });
    await act(async () => {
      result.current.retrySolve();
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(retryLayer2Solve).toHaveBeenCalledWith("match-1");
    expect(getPlayerTrackingFrames).toHaveBeenCalledTimes(2);
    expect(result.current.windowSolve).toBe("solving");
    expect(result.current.status?.solve.state).toBe("solving");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(result.current.windowSolve).toBe("idle");
  });

  it("reports a failed retry and asks for no window", async () => {
    vi.useFakeTimers();
    vi.mocked(getPlayerTracking).mockResolvedValue({
      ...READY_STATUS,
      solve: { state: "error", solved_segments: 0, total_segments: 1, error: "court solve failed" },
    });
    vi.mocked(getPlayerTrackingFrames).mockImplementationOnce(async (_id, start, end) =>
      outdatedWindow(start, end, "error"),
    );
    vi.mocked(retryLayer2Solve).mockRejectedValue(new Error("Rally Log unavailable"));
    const { result } = renderAt();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current.windowSolve).toBe("error");

    await act(async () => {
      result.current.retrySolve();
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current.queueError).toBe("Rally Log unavailable");
    expect(getPlayerTrackingFrames).toHaveBeenCalledTimes(1);
    expect(result.current.windowSolve).toBe("error");
  });

  it("keeps asking for an outdated window after a request fails", async () => {
    vi.useFakeTimers();
    vi.mocked(getPlayerTracking).mockResolvedValue(READY_STATUS);
    vi.mocked(getPlayerTrackingFrames)
      .mockImplementationOnce(async (_id, start, end) => outdatedWindow(start, end, "solving"))
      .mockRejectedValueOnce(new Error("Failed to fetch"));
    const { result } = renderAt();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current.frameData?.near_team_id).toBe("team-b");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(getPlayerTrackingFrames).toHaveBeenCalledTimes(2);
    expect(result.current.frameData?.near_team_id).toBe("team-b");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(getPlayerTrackingFrames).toHaveBeenCalledTimes(3);
    expect(result.current.frameData?.near_team_id).toBe("team-a");
  });

  describe("Player Tracking for a new Shot (cachedAt / trackingAt)", () => {
    it("asks for a fetch until the status has loaded, then knows nothing is tracked", async () => {
      const status = deferred<PlayerTrackingOut>();
      vi.mocked(getPlayerTracking).mockReturnValue(status.promise);
      const { result } = renderAt();
      expect(result.current.cachedAt(10)).toBeUndefined();

      await act(async () => status.resolve(IDLE_STATUS));
      expect(result.current.cachedAt(10)).toBeNull();
    });

    it("needs a fetch when an anchor exists but the frame isn't loaded", async () => {
      vi.mocked(getPlayerTracking).mockResolvedValue(IDLE_STATUS);
      vi.mocked(getPlayerTrackingFrames).mockReturnValue(new Promise(() => {}));
      const anchor: PlayerAnchor = {
        frame: 5,
        player_id: "p1",
        kind: "identity",
        image_x: 0.5,
        image_y: 0.5,
      };
      const { result } = renderAt(true, [anchor]);
      await waitFor(() => expect(getPlayerTracking).toHaveBeenCalled());
      expect(result.current.cachedAt(10)).toBeUndefined();
    });

    it("serves a loaded frame without fetching, and fetches one frame otherwise", async () => {
      vi.mocked(getPlayerTracking).mockResolvedValue(READY_STATUS);
      const { result } = renderAt();
      await waitFor(() => expect(result.current.frameData?.frame).toBe(10));
      expect(result.current.cachedAt(42)?.frame).toBe(42);
      expect((await result.current.trackingAt(42))?.frame).toBe(42);
      expect(getPlayerTrackingFrames).toHaveBeenCalledTimes(1);

      // Outside the loaded window (frame 350 is in the next one): a one-frame fetch.
      expect(result.current.cachedAt(350)).toBeUndefined();
      expect((await result.current.trackingAt(350))?.frame).toBe(350);
      expect(getPlayerTrackingFrames).toHaveBeenLastCalledWith("match-1", 350, 350);
    });

    it("gives nothing without video, and nothing when a fetch fails", async () => {
      const disabled = renderAt(false);
      expect(disabled.result.current.cachedAt(10)).toBeNull();
      expect(await disabled.result.current.trackingAt(10)).toBeUndefined();
      disabled.unmount();

      vi.mocked(getPlayerTracking).mockResolvedValue(READY_STATUS);
      vi.mocked(getPlayerTrackingFrames).mockRejectedValue(new Error("offline"));
      const { result } = renderAt();
      expect(await result.current.trackingAt(350)).toBeUndefined();
    });

    it("waits for the solve to land before a new Shot takes positions", async () => {
      vi.useFakeTimers();
      vi.mocked(getPlayerTracking).mockResolvedValue(READY_STATUS);
      let solved = false;
      vi.mocked(getPlayerTrackingFrames).mockImplementation(async (_id, start, end) =>
        solved ? makeFramesWindow(start, end) : outdatedWindow(start, end, "solving"),
      );
      const { result } = renderAt();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(result.current.frameData?.near_team_id).toBe("team-b");
      expect(result.current.cachedAt(10)).toBeUndefined();

      const snapshot: { done: boolean; frame?: PlayerTrackingFrameOut } = { done: false };
      void result.current.trackingAt(10).then((frame) => {
        snapshot.done = true;
        snapshot.frame = frame;
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(snapshot.done).toBe(false);

      solved = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(snapshot.frame?.near_team_id).toBe("team-a");
      expect(result.current.cachedAt(10)?.near_team_id).toBe("team-a");
    });

    it("gives a new Shot nothing, and stops asking, when the solve failed", async () => {
      vi.useFakeTimers();
      vi.mocked(getPlayerTracking).mockResolvedValue(READY_STATUS);
      vi.mocked(getPlayerTrackingFrames).mockImplementation(async (_id, start, end) =>
        outdatedWindow(start, end, "error"),
      );
      const { result } = renderAt();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(result.current.frameData?.near_team_id).toBe("team-b");
      expect(result.current.cachedAt(10)).toBeUndefined();
      expect(await result.current.trackingAt(10)).toBeUndefined();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(getPlayerTrackingFrames).toHaveBeenCalledTimes(2);
    });
  });

  it("refetches tracking status immediately when the ball model changes while polling is off", async () => {
    vi.mocked(getPlayerTracking).mockResolvedValue(READY_STATUS);
    vi.mocked(getPlayerTrackingFrames).mockResolvedValue(
      makeFramesWindow(0, PLAYER_WINDOW_SIZE - 1),
    );

    const { result } = renderHook(() =>
      usePlayerTracking(
        "match-1",
        true,
        SAVED,
        SEGMENTS,
        CALIBRATIONS,
        EMPTY_ANCHORS,
        EMPTY_ENDS,
        0,
        10,
        false,
      ),
    );
    await waitFor(() => expect(result.current.status?.ball_model).toBe("wasb-sbdt/pickleball-v1"));
    await waitFor(() => expect(result.current.frameData).toBeDefined());
    const callsBeforeSwitch = vi.mocked(getPlayerTracking).mock.calls.length;

    vi.mocked(getPlayerTracking).mockResolvedValue({
      ...READY_STATUS,
      ball_event_spans: [],
      ball_model: "tracknetv3/pickleball-v1",
    });
    act(() => notifyBallModelChanged());

    await waitFor(() => expect(result.current.status?.ball_model).toBe("tracknetv3/pickleball-v1"));
    expect(getPlayerTracking).toHaveBeenCalledTimes(callsBeforeSwitch + 1);
  });
});
