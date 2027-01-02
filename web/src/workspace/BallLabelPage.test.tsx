// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  BallLabels,
  BallProposal,
  BallProposals,
  HardCase,
  CloudBatchEstimate,
  CloudTrackEstimateIn,
  FrameLabelIn,
  LabelClipIn,
  LabelClipOut,
  LabelSource,
  MatchDetail,
  PlayerTrackingOut,
  TrackingSpanOut,
  TrackPlayersIn,
} from "../api/client";
import { ApiError } from "../api/client";
import { FPS, timeToFrame } from "../lib/frames";
import { fitRange } from "../lib/timeline";
import { setComputeBackend, setShowAcceptPreview } from "../lib/settings";
import { ROSTER } from "../lib/testRoster";
import { BallLabelPage } from "./BallLabelPage";

const api = vi.hoisted(() => ({
  getBallLabels: vi.fn<() => Promise<BallLabels>>(),
  getBallProposals: vi.fn<(id: string, start: number, end: number) => Promise<BallProposals>>(),
  getRepeatedFrames: vi.fn<(id: string, start: number, end: number) => Promise<number[]>>(),
  putBallLabels: vi.fn<(id: string, frames: FrameLabelIn[]) => Promise<void>>(),
  addLabelClip: vi.fn<(id: string, clip: LabelClipIn) => Promise<LabelClipOut>>(),
  deleteLabelClip: vi.fn<(id: string, startFrame: number) => Promise<void>>(),
  resizeLabelClip:
    vi.fn<(id: string, startFrame: number, clip: LabelClipIn) => Promise<LabelClipOut>>(),
  setLabelClipTags:
    vi.fn<(id: string, startFrame: number, tags: HardCase[]) => Promise<LabelClipOut>>(),
  setLabelClipEventsChecked:
    vi.fn<(id: string, startFrame: number, eventsChecked: boolean) => Promise<LabelClipOut>>(),
  setBallTestVideo: vi.fn<(id: string, test: boolean) => Promise<BallLabels>>(),
  getPlayerTracking: vi.fn<(id: string) => Promise<PlayerTrackingOut>>(),
  trackPlayers: vi.fn<(id: string, body?: Partial<TrackPlayersIn>) => Promise<PlayerTrackingOut>>(),
  estimateCloudPlayerTracking:
    vi.fn<(id: string, body?: Partial<CloudTrackEstimateIn>) => Promise<CloudBatchEstimate>>(),
}));

vi.mock("../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/client")>()),
  ...api,
}));

const MATCH: MatchDetail = {
  id: "match-ball",
  date: "2026-04-12",
  tournament: "PPA Atlanta Open 2026",
  team_a: ["Anna Bright", "Ben Johns"],
  team_b: ["Cara Lee", "Dan Kim"],
  discipline: "mixed_doubles",
  franchise_a: null,
  franchise_b: null,
  franchise_position: null,
  video_status: "ready",
  annotation_mode: "gold",
  assisted_ratio_budget: 0.25,
  broadcast_seconds: null,
  operator_time_ratio: null,
  operator_time: {
    active_seconds: 0,
    calibrate_seconds: 0,
    annotate_seconds: 0,
    review_seconds: 0,
  },
  footage_job: null,
  done_rallies: 0,
  total_rallies: 0,
  games: [],
  total_segments: 1,
  mapped_segments: 1,
  tracked_segments: 1,
  in_progress_rallies: 0,
  last_worked_at: null,
  reviewed: false,
  gold_set: false,
  fix_command: null,
  source_url: null,
  original_present: true,
  footage_dir: "/data/footage",
  source_video_path: null,
  video_frames: null,
  tournament_id: "t-1",
  tour: "ppa",
  rulebook: "ppa-2026",
  rules: null,
  franchise_match_id: null,
  positions: [],
  franchise_a_id: null,
  franchise_b_id: null,
  team_a_id: "A",
  team_b_id: "B",
  players: [...ROSTER.players],
};

const PROPOSAL = { point: { x: 0.5, y: 0.25 }, confidence: 0.9 };

const SEGMENT = { start_frame: 0, end_frame: 600, camera_view: "main" } as const;
const SIDELINE_SEGMENT = { start_frame: 601, end_frame: 900, camera_view: "sideline" } as const;

const DEFAULT_MODEL = "wasb-sbdt/pickleball-v1";

function ballTracking(
  span: Partial<TrackingSpanOut>,
  overrides: Partial<PlayerTrackingOut> = {},
): PlayerTrackingOut {
  return {
    status: "idle",
    error: null,
    device: "cpu",
    progress: 0,
    tracked_segments: 0,
    total_segments: 1,
    opposite_end_flip_y_ft: 2,
    solve: { state: "idle", solved_segments: 0, total_segments: 0, error: null },
    ball_event_spans: [],
    ball_model: DEFAULT_MODEL,
    ball_model_warning: null,
    spans: [],
    queue: [],
    ball_spans: [
      {
        ...SEGMENT,
        tracked: true,
        status: "done",
        item_id: null,
        backend: null,
        phase: null,
        cancelling: false,
        error: null,
        ...span,
      },
    ],
    ...overrides,
  };
}

const UNTRACKED = ballTracking({ tracked: false, status: "pending" });

function clipOut(start: number, end: number, more: Partial<LabelClipOut> = {}): LabelClipOut {
  return {
    start_frame: start,
    end_frame: end,
    camera_view: "main",
    finished: false,
    labels: [],
    tags: [],
    split: "train",
    events_only: false,
    events_checked: false,
    ...more,
  };
}

function overview(more: Partial<BallLabels> = {}): BallLabels {
  return {
    segments: [
      {
        start_frame: 0,
        end_frame: 600,
        camera_view: "main",
        ball_tracked: true,
        other_match: null,
      },
    ],
    clips: [clipOut(10, 12)],
    test_video: "none",
    test_video_match: null,
    other_matches: 0,
    ...more,
  };
}

const UNTRACKED_SEGMENTS = [
  {
    start_frame: 0,
    end_frame: 600,
    camera_view: "main" as const,
    ball_tracked: false,
    other_match: null,
  },
];

function renderPage(match: MatchDetail = MATCH) {
  const queryClient = new QueryClient();
  const view = render(
    <QueryClientProvider client={queryClient}>
      <BallLabelPage match={match} />
    </QueryClientProvider>,
  );
  return { ...view, queryClient };
}

/** Waits until the playhead clip's repeated frames are known, which label edits wait for. */
async function repeatsKnown(queryClient: QueryClient) {
  await waitFor(() => {
    const known = queryClient.getQueriesData({ queryKey: ["repeated-frames", MATCH.id] });
    expect(known.some(([, frames]) => frames)).toBe(true);
  });
}

async function openVideo() {
  const video = await waitFor(() => {
    const found = document.querySelector<HTMLVideoElement>("video");
    if (!found) throw new Error("no video yet");
    return found;
  });
  Object.defineProperties(video, {
    duration: { value: 20, configurable: true },
    clientWidth: { value: 1000, configurable: true },
    clientHeight: { value: 500, configurable: true },
    videoWidth: { value: 1000, configurable: true },
    videoHeight: { value: 500, configurable: true },
    offsetLeft: { value: 0, configurable: true },
    offsetTop: { value: 0, configurable: true },
  });
  fireEvent(video, new Event("loadedmetadata"));
  return video;
}

beforeEach(() => {
  HTMLVideoElement.prototype.requestVideoFrameCallback = () => 1;
  HTMLVideoElement.prototype.cancelVideoFrameCallback = () => {};
  api.getBallLabels.mockResolvedValue(overview());
  api.getBallProposals.mockImplementation(async (_id, start, end) => ({
    start_frame: start,
    end_frame: end,
    model: DEFAULT_MODEL,
    proposals: Array.from({ length: end - start + 1 }, () => PROPOSAL),
    suspects: Array.from({ length: end - start + 1 }, () => []),
  }));
  api.getRepeatedFrames.mockResolvedValue([]);
  api.putBallLabels.mockResolvedValue();
  api.getPlayerTracking.mockResolvedValue(ballTracking({}));
});

afterEach(() => {
  cleanup();
  setShowAcceptPreview(false);
  localStorage.removeItem("pb-tokei:event-review:match-ball:");
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it("accepts the proposal with A, saves it, and moves to the next frame", async () => {
  renderPage();
  const video = await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));
  await waitFor(() => expect(timeToFrame(video.currentTime)).toBe(10));
  await screen.findByText("0.500, 0.250 · 90%");

  fireEvent.keyDown(window, { key: "a" });

  await waitFor(() =>
    expect(api.putBallLabels).toHaveBeenCalledWith("match-ball", [
      {
        frame: 10,
        label: {
          state: "visible",
          point: PROPOSAL.point,
          kind: "keyframe",
          mark: null,
          consulted: true,
          proposal_model: DEFAULT_MODEL,
        },
      },
    ]),
  );
  await waitFor(() => expect(timeToFrame(video.currentTime)).toBe(11));
  expect(screen.getByRole("button", { name: /^10–12/ }).textContent).toContain("1/3");
  await screen.findByText("Saved");
});

it("gives a repeated frame the label of the picture it repeats", async () => {
  api.getRepeatedFrames.mockResolvedValue([9, 11, 13]);
  renderPage();
  await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));
  await screen.findByText("0.500, 0.250 · 90%");
  expect(api.getRepeatedFrames).toHaveBeenCalledTimes(1);
  expect(api.getRepeatedFrames.mock.calls[0]?.slice(0, 3)).toEqual(["match-ball", 0, 600]);

  fireEvent.keyDown(window, { key: "a" });

  await waitFor(() => expect(api.putBallLabels).toHaveBeenCalledTimes(1));
  expect(api.putBallLabels).toHaveBeenCalledWith("match-ball", [
    {
      frame: 10,
      label: expect.objectContaining({ kind: "keyframe", point: PROPOSAL.point }),
    },
    {
      frame: 11,
      label: expect.objectContaining({
        kind: "interpolated",
        state: "visible",
        point: PROPOSAL.point,
        mark: null,
      }),
    },
  ]);

  // A contact mark stays on its own frame.
  fireEvent.keyDown(window, { key: "ArrowLeft" });
  fireEvent.keyDown(window, { key: "c" });
  fireEvent.keyUp(window, { key: "c" });
  await waitFor(() => expect(api.putBallLabels).toHaveBeenCalledTimes(2));
  expect(api.putBallLabels).toHaveBeenLastCalledWith("match-ball", [
    { frame: 10, label: expect.objectContaining({ kind: "keyframe", mark: "contact" }) },
  ]);
});

it("places no label until the repeated frames are known, and says why", async () => {
  let finish: ((frames: number[]) => void) | undefined;
  api.getRepeatedFrames.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const { queryClient } = renderPage();
  await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));
  await screen.findByText("0.500, 0.250 · 90%");

  fireEvent.keyDown(window, { key: "a" });
  expect(screen.getByText("Looking for repeated frames in this Play Segment…")).toBeTruthy();
  fireEvent.keyDown(window, { key: "C", shiftKey: true });
  expect(api.putBallLabels).not.toHaveBeenCalled();

  finish?.([11]);
  await repeatsKnown(queryClient);
  fireEvent.keyDown(window, { key: "a" });
  await waitFor(() => expect(api.putBallLabels).toHaveBeenCalledTimes(1));
  expect(api.putBallLabels.mock.calls[0]?.[1].map((f) => f.frame)).toEqual([10, 11]);
});

it("adds no undo step when marking a frame that already has that mark", async () => {
  renderPage();
  await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));
  await screen.findByText("0.500, 0.250 · 90%");
  fireEvent.keyDown(window, { key: "C", shiftKey: true });
  await waitFor(() => expect(api.putBallLabels).toHaveBeenCalledTimes(1));
  fireEvent.keyDown(window, { key: "C", shiftKey: true });

  fireEvent.keyDown(window, { key: "z", metaKey: true });

  await waitFor(() => expect(api.putBallLabels).toHaveBeenCalledTimes(2));
  expect(api.putBallLabels).toHaveBeenLastCalledWith("match-ball", [{ frame: 10, label: null }]);
});

it("says so when it can't look for repeated frames", async () => {
  api.getRepeatedFrames.mockRejectedValue(new ApiError(500, "The video can't be read"));
  const { queryClient } = renderPage();
  queryClient.setDefaultOptions({ queries: { retry: false } });
  await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));
  await screen.findByText("0.500, 0.250 · 90%");

  fireEvent.keyDown(window, { key: "x" });

  expect(
    await screen.findByText("Could not look for repeated frames: The video can't be read"),
  ).toBeTruthy();
  expect(api.putBallLabels).not.toHaveBeenCalled();
});

it("magnifies the bare picture under the pointer while paused", async () => {
  const { container } = renderPage();
  await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));
  await screen.findByText("0.500, 0.250 · 90%");
  const layer = container.querySelector<HTMLElement>(".ball-label-layer")!;
  layer.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 500);
  expect(container.querySelector(".loupe")).toBeNull();

  fireEvent.pointerMove(layer, { clientX: 900, clientY: 100 });

  // Near the right edge it flips left of the pointer (132px wide, 18px gap) to stay inside.
  let loupe = container.querySelector<HTMLElement>(".loupe");
  expect(loupe?.style.left).toBe("750px");
  expect(loupe?.style.top).toBe("118px");

  // Near the bottom it flips above the pointer.
  fireEvent.pointerMove(layer, { clientX: 100, clientY: 450 });
  loupe = container.querySelector<HTMLElement>(".loupe");
  expect(loupe?.style.left).toBe("118px");
  expect(loupe?.style.top).toBe("300px");

  fireEvent.pointerLeave(layer);
  expect(container.querySelector(".loupe")).toBeNull();
});

it("leaves the magnifier off while the video plays", async () => {
  const { container } = renderPage();
  const video = await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));
  await screen.findByText("0.500, 0.250 · 90%");
  const layer = container.querySelector<HTMLElement>(".ball-label-layer")!;
  layer.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 500);

  fireEvent.play(video);
  fireEvent.pointerMove(layer, { clientX: 500, clientY: 250 });
  expect(container.querySelector(".loupe")).toBeNull();

  fireEvent.pause(video);
  await waitFor(() => expect(container.querySelector(".loupe")).not.toBeNull());
});

it("hides the markers on the Monitor while H is held", async () => {
  const { container } = renderPage();
  await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));
  await screen.findByText("0.500, 0.250 · 90%");
  fireEvent.keyDown(window, { key: "a" });
  fireEvent.keyDown(window, { key: "ArrowLeft" });
  await waitFor(() => expect(container.querySelector(".ball-marker")).not.toBeNull());
  expect(container.querySelector(".ball-proposal")).not.toBeNull();

  fireEvent.keyDown(window, { key: "h" });
  expect(container.querySelector(".ball-marker")).toBeNull();
  expect(container.querySelector(".ball-proposal")).toBeNull();
  expect(container.querySelector(".ball-path")).toBeNull();

  fireEvent.keyUp(window, { key: "h" });
  expect(container.querySelector(".ball-marker")).not.toBeNull();
  expect(container.querySelector(".ball-proposal")).not.toBeNull();

  fireEvent.keyDown(window, { key: "h" });
  expect(container.querySelector(".ball-marker")).toBeNull();
  fireEvent.blur(window);
  expect(container.querySelector(".ball-marker")).not.toBeNull();

  // Not with a modifier, which belongs to another action.
  fireEvent.keyDown(window, { key: "h", altKey: true });
  expect(container.querySelector(".ball-marker")).not.toBeNull();
});

it("undoes a label and syncs the undo to the server", async () => {
  renderPage();
  await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));
  await screen.findByText("0.500, 0.250 · 90%");
  fireEvent.keyDown(window, { key: "x" });
  await waitFor(() => expect(api.putBallLabels).toHaveBeenCalledTimes(1));
  expect(api.putBallLabels).toHaveBeenLastCalledWith("match-ball", [
    {
      frame: 10,
      label: {
        state: "absent",
        point: null,
        kind: "keyframe",
        mark: null,
        consulted: true,
        proposal_model: DEFAULT_MODEL,
      },
    },
  ]);

  fireEvent.keyDown(window, { key: "z", metaKey: true });

  await waitFor(() => expect(api.putBallLabels).toHaveBeenCalledTimes(2));
  expect(api.putBallLabels).toHaveBeenLastCalledWith("match-ball", [{ frame: 10, label: null }]);
  expect(screen.getByRole("button", { name: /^10–12/ }).textContent).toContain("0/3");

  fireEvent.keyDown(window, { key: "z", metaKey: true, shiftKey: true });
  await waitFor(() => expect(api.putBallLabels).toHaveBeenCalledTimes(3));
  expect(api.putBallLabels).toHaveBeenLastCalledWith("match-ball", [
    {
      frame: 10,
      label: {
        state: "absent",
        point: null,
        kind: "keyframe",
        mark: null,
        consulted: true,
        proposal_model: DEFAULT_MODEL,
      },
    },
  ]);
});

it("requires slow playback of every frame before bulk accept, then saves and undoes one batch", async () => {
  api.getBallLabels.mockResolvedValue(
    overview({
      clips: [
        clipOut(10, 17, {
          labels: [
            {
              frame: 15,
              state: "occluded",
              source: "changed",
              point: null,
              mark: null,
              proposal: null,
              proposal_model: "test-model",
            },
          ],
        }),
      ],
    }),
  );
  const points: (BallProposal | null)[] = [
    PROPOSAL,
    PROPOSAL,
    { ...PROPOSAL, confidence: 0.6 },
    PROPOSAL,
    null,
    null,
    null,
    null,
  ];
  api.getBallProposals.mockResolvedValue({
    start_frame: 10,
    end_frame: 17,
    model: DEFAULT_MODEL,
    proposals: points,
    suspects: points.map(() => []),
  });
  let onPresent: VideoFrameRequestCallback | undefined;
  HTMLVideoElement.prototype.requestVideoFrameCallback = (callback) => {
    onPresent = callback;
    return 1;
  };
  const { container } = renderPage();
  const video = await openVideo();
  let paused = true;
  Object.defineProperty(video, "paused", { get: () => paused });
  const present = (frame: number) =>
    act(() => onPresent?.(0, { mediaTime: frame / FPS } as VideoFrameCallbackMetadata));
  const press = (key: string, shiftKey = false) => fireEvent.keyDown(video, { key, shiftKey });

  fireEvent.click(await screen.findByRole("button", { name: /^10–17/ }));
  await screen.findByText("Watched 0/8 frames at 0.5× or slower");
  expect(container.querySelector(".ball-proposal-path")).toBeTruthy();
  press("n");
  expect(timeToFrame(video.currentTime)).toBe(12);
  expect(screen.getByText("Suspect Frame")).toBeTruthy();
  expect(screen.getByText("low confidence")).toBeTruthy();
  expect(container.querySelectorAll(".ball-suspect-marker")).toHaveLength(3);
  // Frames 13 and 14 are after the playhead, so their trail and diamonds are dimmed.
  expect(container.querySelectorAll(".ball-suspect-marker.ahead")).toHaveLength(2);
  const behind = container.querySelectorAll(".ball-proposal-path:not(.ahead)");
  const ahead = container.querySelectorAll(".ball-proposal-path.ahead");
  expect(behind).toHaveLength(1);
  expect(ahead).toHaveLength(1);
  // Frames 10–12 behind and 12–13 ahead: the runs share frame 12, so the line stays joined.
  expect(behind[0]?.getAttribute("points")?.split(" ")).toHaveLength(3);
  expect(ahead[0]?.getAttribute("points")?.split(" ")).toHaveLength(2);

  for (let frame = 12; frame < 17; frame++) {
    present(frame);
    press("ArrowRight");
  }
  present(17);
  press("A", true);
  expect(screen.getByText(/Watch every frame at 0.5× or slower/)).toBeTruthy();
  expect(api.putBallLabels).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: /^10–17/ }));
  paused = false;
  for (let frame = 10; frame <= 17; frame++) present(frame);
  expect(screen.getByText("Watched 0/8 frames at 0.5× or slower")).toBeTruthy();

  paused = true;
  fireEvent.click(screen.getByRole("button", { name: /^10–17/ }));
  press("[");
  expect(video.playbackRate).toBe(0.5);
  paused = false;
  present(10);
  present(11);
  for (let frame = 13; frame <= 17; frame++) present(frame);
  expect(screen.getByText("Watched 7/8 frames at 0.5× or slower")).toBeTruthy();
  press("A", true);
  expect(api.putBallLabels).not.toHaveBeenCalled();

  paused = true;
  fireEvent.click(screen.getByRole("button", { name: /^10–17/ }));
  paused = false;
  for (let frame = 10; frame <= 13; frame++) present(frame);
  expect(screen.getByText("Watched 8/8 frames at 0.5× or slower")).toBeTruthy();

  press("A", true);
  await waitFor(() => expect(api.putBallLabels).toHaveBeenCalledTimes(1));
  expect(api.putBallLabels).toHaveBeenLastCalledWith("match-ball", [
    ...[10, 11].map((frame) => ({
      frame,
      label: {
        kind: "bulk_accepted",
        mark: null,
        point: PROPOSAL.point,
        state: "visible",
        consulted: true,
        proposal_model: DEFAULT_MODEL,
      },
    })),
    ...[16, 17].map((frame) => ({
      frame,
      label: {
        kind: "bulk_accepted",
        mark: null,
        point: null,
        state: "absent",
        consulted: true,
        proposal_model: DEFAULT_MODEL,
      },
    })),
  ]);
  expect(screen.getByRole("button", { name: /^10–17/ }).textContent).toContain("5/8");

  fireEvent.keyDown(window, { key: "z", metaKey: true });
  await waitFor(() => expect(api.putBallLabels).toHaveBeenCalledTimes(2));
  expect(api.putBallLabels).toHaveBeenLastCalledWith(
    "match-ball",
    [10, 11, 16, 17].map((frame) => ({ frame, label: null })),
  );
  expect(screen.getByRole("button", { name: /^10–17/ }).textContent).toContain("1/8");
});

it("previews what bulk accept will write in place of the proposals, and follows edits", async () => {
  api.getBallLabels.mockResolvedValue(
    overview({
      clips: [
        clipOut(10, 17, {
          labels: [
            {
              frame: 15,
              state: "occluded",
              source: "changed",
              point: null,
              mark: null,
              proposal: null,
              proposal_model: "test-model",
            },
          ],
        }),
      ],
    }),
  );
  // Frame 12 is low confidence, 13 borders the gap and 14 is missing next to a detection, so
  // bulk accept takes 10 and 11 as visible and 16 and 17 as absent.
  const points: (BallProposal | null)[] = [
    PROPOSAL,
    PROPOSAL,
    { ...PROPOSAL, confidence: 0.6 },
    PROPOSAL,
    null,
    null,
    null,
    null,
  ];
  api.getBallProposals.mockResolvedValue({
    start_frame: 10,
    end_frame: 17,
    model: DEFAULT_MODEL,
    proposals: points,
    suspects: points.map(() => []),
  });
  const { container } = renderPage();
  const video = await openVideo();
  const press = (key: string) => fireEvent.keyDown(video, { key });
  fireEvent.click(await screen.findByRole("button", { name: /^10–17/ }));
  await screen.findByText("Watched 0/8 frames at 0.5× or slower");
  expect(container.querySelector(".ball-proposal")).not.toBeNull();

  press("p");
  expect(screen.getByText("On accept: 2 ball · 2 no ball · 3 left for you")).toBeTruthy();
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: /Show what ⇧A/ }).checked).toBe(
    true,
  );
  expect(container.querySelector(".ball-proposal")).toBeNull();
  expect(container.querySelector(".ball-proposal-path")).toBeNull();
  expect(container.querySelector(".ball-suspect-marker")).toBeNull();
  expect(container.querySelector(".ball-marker.accepting")).not.toBeNull();
  expect(container.querySelectorAll(".ball-path circle.accepting")).toHaveLength(2);
  // Nothing is saved until Shift+A.
  expect(api.putBallLabels).not.toHaveBeenCalled();

  press("n");
  expect(timeToFrame(video.currentTime)).toBe(12);
  expect(screen.getByText("Left for you (suspect)")).toBeTruthy();
  expect(container.querySelector(".ball-marker")).toBeNull();

  for (let i = 0; i < 4; i++) press("ArrowRight");
  expect(timeToFrame(video.currentTime)).toBe(16);
  expect(screen.getByText("NO BALL (on accept)")).toBeTruthy();

  press("x");
  await waitFor(() => expect(api.putBallLabels).toHaveBeenCalledTimes(1));
  expect(screen.getByText("On accept: 2 ball · 1 no ball · 3 left for you")).toBeTruthy();

  press("p");
  expect(screen.getByText("Off: the Monitor shows the model's proposals")).toBeTruthy();
  expect(container.querySelector(".ball-proposal-path")).not.toBeNull();
});

function previewCheckbox() {
  return screen.getByRole<HTMLInputElement>("checkbox", { name: /Show what ⇧A/ });
}

it("turns Accept preview on from the panel checkbox once the playhead is in a Label Clip", async () => {
  renderPage();
  const video = await openVideo();
  await screen.findByRole("button", { name: /^10–12/ });

  // The playhead starts at frame 0, outside the clip.
  fireEvent.keyDown(video, { key: "p" });
  expect(
    screen.getByText("The playhead is not in a Label Clip", { selector: ".message" }),
  ).toBeTruthy();
  expect(previewCheckbox().disabled).toBe(true);

  fireEvent.click(screen.getByRole("button", { name: /^10–12/ }));
  await screen.findByText("Watched 0/3 frames at 0.5× or slower");
  expect(previewCheckbox().disabled).toBe(false);
  fireEvent.click(previewCheckbox());
  expect(previewCheckbox().checked).toBe(true);
  expect(screen.getByText("On accept: 3 ball · 0 no ball · 0 left for you")).toBeTruthy();
});

it("refuses Accept preview on an untracked Play Segment and points at Track ball", async () => {
  api.getBallLabels.mockResolvedValue(overview({ segments: UNTRACKED_SEGMENTS }));
  api.getPlayerTracking.mockResolvedValue(UNTRACKED);
  renderPage();
  const video = await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));
  fireEvent.keyDown(video, { key: "p" });

  expect(
    await screen.findByText(/Track the ball on this Play Segment to review/, {
      selector: ".message",
    }),
  ).toBeTruthy();
  const checkbox = screen.getByRole<HTMLInputElement>("checkbox", { name: /Show what ⇧A/ });
  expect(checkbox.disabled).toBe(true);
  expect(checkbox.checked).toBe(false);
});

it("refuses Accept preview on the test video and names why", async () => {
  api.getBallLabels.mockResolvedValue(overview({ test_video: "this" }));
  renderPage();
  const video = await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));
  fireEvent.keyDown(video, { key: "p" });

  const reason = "Accept preview is unavailable on the test video";
  expect(await screen.findByText(reason, { selector: ".message" })).toBeTruthy();
  const checkbox = screen.getByRole<HTMLInputElement>("checkbox", { name: /Show what ⇧A/ });
  expect(checkbox.disabled).toBe(true);
  expect(checkbox.checked).toBe(false);
});

it("makes a frame ball tracking doubts a Suspect Frame and names the tracker's reason", async () => {
  api.getBallProposals.mockResolvedValue({
    start_frame: 10,
    end_frame: 12,
    model: DEFAULT_MODEL,
    proposals: [PROPOSAL, PROPOSAL, PROPOSAL],
    suspects: [[], ["short_track", "stationary"], []],
  });
  renderPage();
  const video = await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));
  await screen.findByText("Watched 0/3 frames at 0.5× or slower");
  fireEvent.keyDown(video, { key: "n" });

  expect(timeToFrame(video.currentTime)).toBe(11);
  expect(screen.getByText("Suspect Frame")).toBeTruthy();
  expect(screen.getByText("on a short track, not moving")).toBeTruthy();
});

/** Clip 10–12 where ball tracking doubts frames 10 and 11, and frame 11 has a `source` label. */
function doubtedClipLabelledAt11(source: LabelSource) {
  api.getBallLabels.mockResolvedValue(
    overview({
      clips: [
        clipOut(10, 12, {
          labels: [
            {
              frame: 11,
              state: "visible",
              point: { x: 0.2, y: 0.6 },
              source,
              proposal: PROPOSAL,
              proposal_model: "m",
              mark: null,
            },
          ],
        }),
      ],
    }),
  );
  api.getBallProposals.mockResolvedValue({
    start_frame: 10,
    end_frame: 12,
    model: DEFAULT_MODEL,
    proposals: [PROPOSAL, PROPOSAL, PROPOSAL],
    suspects: [["stationary"], ["short_track", "stationary"], []],
  });
}

it.each(["confirmed", "changed"] as const)(
  "lets a %s Keyframe settle a Suspect Frame, keeping the proposal dimmed to compare",
  async (source) => {
    doubtedClipLabelledAt11(source);
    const { container } = renderPage();
    const video = await openVideo();
    fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));
    await screen.findByText("Watched 0/3 frames at 0.5× or slower");

    // Frame 10 is unlabelled, so the model's doubt still stands there.
    expect(timeToFrame(video.currentTime)).toBe(10);
    expect(screen.getByText("Suspect Frame")).toBeTruthy();
    expect(screen.getByText("not moving")).toBeTruthy();
    // Only frame 10 gets a diamond: the operator settled frame 11.
    expect(container.querySelectorAll(".ball-suspect-marker")).toHaveLength(1);
    expect(container.querySelector(".ball-proposal.settled")).toBeNull();

    fireEvent.keyDown(window, { key: "ArrowRight" });
    await waitFor(() => expect(timeToFrame(video.currentTime)).toBe(11));
    expect(screen.queryByText("Suspect Frame")).toBeNull();
    const fact = screen.getByText("Doubted, settled by your label");
    expect(fact.getAttribute("title")).toBe("Doubted: on a short track, not moving");
    expect(screen.queryByText("on a short track, not moving")).toBeNull();
    expect(container.querySelectorAll(".ball-suspect-marker")).toHaveLength(1);
    const ring = container.querySelector(".ball-proposal");
    expect(ring?.classList.contains("settled")).toBe(true);
    expect(container.querySelector(".ball-marker.visible")).not.toBeNull();

    // Clearing the label reopens the frame, and the model's doubt shows again.
    fireEvent.keyDown(video, { key: "Backspace" });
    expect(await screen.findByText("Suspect Frame")).toBeTruthy();
    expect(screen.getByText("on a short track, not moving")).toBeTruthy();
    expect(container.querySelectorAll(".ball-suspect-marker")).toHaveLength(2);
    expect(container.querySelector(".ball-proposal.settled")).toBeNull();
  },
);

it.each(["interpolated", "bulk_accepted"] as const)(
  "leaves a Suspect Frame with a %s label doubted, since no one looked at it",
  async (source) => {
    doubtedClipLabelledAt11(source);
    const { container } = renderPage();
    const video = await openVideo();
    fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));
    await screen.findByText("Watched 0/3 frames at 0.5× or slower");

    // Seeking to the clip lands on unlabelled frame 10 or 12, so step onto frame 11 from there.
    const key = timeToFrame(video.currentTime) < 11 ? "ArrowRight" : "ArrowLeft";
    fireEvent.keyDown(window, { key });
    await waitFor(() => expect(timeToFrame(video.currentTime)).toBe(11));
    expect(screen.getByText("Suspect Frame")).toBeTruthy();
    expect(screen.getByText("on a short track, not moving")).toBeTruthy();
    expect(screen.queryByText("Doubted, settled by your label")).toBeNull();
    expect(container.querySelectorAll(".ball-suspect-marker")).toHaveLength(2);
    expect(container.querySelector(".ball-proposal")).not.toBeNull();
    expect(container.querySelector(".ball-proposal.settled")).toBeNull();
  },
);

it("refuses Shift+A on the test video without fetching or showing proposals", async () => {
  api.getBallLabels.mockResolvedValue(overview({ test_video: "this" }));
  const { container } = renderPage();
  await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));
  fireEvent.keyDown(window, { key: "A", shiftKey: true });

  expect(await screen.findByText("Bulk accept is unavailable on the test video")).toBeTruthy();
  expect(screen.getByText("Hidden on the test video")).toBeTruthy();
  expect(container.querySelector(".ball-proposal-path")).toBeNull();
  expect(api.getBallProposals).not.toHaveBeenCalled();
  expect(api.putBallLabels).not.toHaveBeenCalled();
});

it("labels an untracked Label Clip without proposals and keeps bulk accept for tracking", async () => {
  api.getBallLabels.mockResolvedValue(overview({ segments: UNTRACKED_SEGMENTS }));
  api.getPlayerTracking.mockResolvedValue(UNTRACKED);
  renderPage();
  await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));
  await screen.findByText("Ball not tracked");

  fireEvent.keyDown(window, { key: "A", shiftKey: true });
  expect(await screen.findAllByText(/Track the ball on this Play Segment to review/)).toHaveLength(
    2,
  );
  const button = screen.getByRole<HTMLButtonElement>("button", { name: /Accept reviewed frames/ });
  expect(button.disabled).toBe(true);

  fireEvent.keyDown(window, { key: "x" });
  await waitFor(() =>
    expect(api.putBallLabels).toHaveBeenCalledWith("match-ball", [
      {
        frame: 10,
        label: { state: "absent", point: null, kind: "keyframe", mark: null, consulted: false },
      },
    ]),
  );
  fireEvent.keyDown(window, { key: "ArrowLeft" });
  // Nothing was proposed, so an absent ball is the operator's call, not a confirmation.
  expect(await screen.findByText("Changed")).toBeTruthy();
  expect(api.getBallProposals).not.toHaveBeenCalled();
});

it("marks a Label Clip with Shift+I and Shift+O and saves it", async () => {
  api.addLabelClip.mockResolvedValue(clipOut(0, 3, { split: "val" }));
  renderPage();
  const video = await openVideo();
  await screen.findByRole("button", { name: /^10–12/ });

  fireEvent.keyDown(window, { key: "I", code: "KeyI", shiftKey: true });
  for (let i = 0; i < 3; i++) fireEvent.keyDown(window, { key: "ArrowRight" });
  await waitFor(() => expect(timeToFrame(video.currentTime)).toBe(3));
  fireEvent.keyDown(window, { key: "O", code: "KeyO", shiftKey: true });

  await waitFor(() =>
    expect(api.addLabelClip).toHaveBeenCalledWith("match-ball", { start_frame: 0, end_frame: 3 }),
  );
  expect(screen.getByRole("button", { name: /^0–3/ }).textContent).toContain("0/4");
  await waitFor(() =>
    expect(screen.getByRole("button", { name: /^0–3/ }).textContent).toContain("val"),
  );
  expect(api.putBallLabels).not.toHaveBeenCalled();
});

it("refuses to label a Gold Set Match", () => {
  renderPage({ ...MATCH, gold_set: true });

  expect(screen.getByRole("alert").textContent).toContain("This Match is in the Gold Set.");
  expect(document.querySelector("video")).toBeNull();
  expect(api.getBallLabels).not.toHaveBeenCalled();
});

it("takes a Label Clip on an untracked Play Segment without tracking the ball", async () => {
  api.getBallLabels.mockResolvedValue(overview({ segments: UNTRACKED_SEGMENTS, clips: [] }));
  api.getPlayerTracking.mockResolvedValue(UNTRACKED);
  api.addLabelClip.mockResolvedValue(clipOut(0, 0));
  renderPage();
  await openVideo();
  await screen.findByRole("button", { name: "Track ball (0–600)" });

  fireEvent.keyDown(window, { key: "I", code: "KeyI", shiftKey: true });
  fireEvent.keyDown(window, { key: "O", code: "KeyO", shiftKey: true });

  await waitFor(() =>
    expect(api.addLabelClip).toHaveBeenCalledWith("match-ball", { start_frame: 0, end_frame: 0 }),
  );
  expect(api.trackPlayers).not.toHaveBeenCalled();
});

it("tracks one Play Segment's ball from its timeline bar and shows it tracked once it is done", async () => {
  api.getBallLabels.mockResolvedValue(overview({ segments: UNTRACKED_SEGMENTS, clips: [] }));
  api.getPlayerTracking.mockResolvedValue(UNTRACKED);
  const queued = ballTracking({ tracked: false, status: "queued", item_id: "ball-1" });
  api.trackPlayers.mockResolvedValue(queued);
  api.addLabelClip.mockResolvedValue(clipOut(0, 0));
  renderPage();
  await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: "Track ball (0–600)" }));

  expect(api.trackPlayers).toHaveBeenCalledExactlyOnceWith("match-ball", {
    task_kind: "ball",
    segments: [SEGMENT],
    backend: "local",
  });
  expect(await screen.findByTitle(/^Main View Play Segment 0–600: Queued/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Track ball/ })).toBeNull();

  api.getPlayerTracking.mockResolvedValue(ballTracking({}));
  expect(
    await screen.findByTitle(/^Main View Play Segment 0–600: Ball tracked/, {}, { timeout: 3000 }),
  ).toBeTruthy();
  fireEvent.keyDown(window, { key: "I", code: "KeyI", shiftKey: true });
  fireEvent.keyDown(window, { key: "O", code: "KeyO", shiftKey: true });
  await waitFor(() =>
    expect(api.addLabelClip).toHaveBeenCalledWith("match-ball", { start_frame: 0, end_frame: 0 }),
  );
});

it("offers Track ball for pending, error, cancelled, and cancelling spans, and hides it for queued and running spans", async () => {
  const cases = [
    { start: 0, end: 99, status: "pending" as const, cancelling: false, offered: true },
    { start: 100, end: 199, status: "error" as const, cancelling: false, offered: true },
    { start: 200, end: 299, status: "cancelled" as const, cancelling: false, offered: true },
    { start: 300, end: 399, status: "running" as const, cancelling: true, offered: true },
    { start: 400, end: 499, status: "queued" as const, cancelling: false, offered: false },
    { start: 500, end: 599, status: "running" as const, cancelling: false, offered: false },
  ];
  api.getBallLabels.mockResolvedValue(
    overview({
      segments: cases.map((c) => ({
        start_frame: c.start,
        end_frame: c.end,
        camera_view: "main" as const,
        ball_tracked: false,
        other_match: null,
      })),
      clips: [],
    }),
  );
  api.getPlayerTracking.mockResolvedValue(
    ballTracking(
      {},
      {
        status: "tracking",
        ball_spans: cases.map((c) => ({
          start_frame: c.start,
          end_frame: c.end,
          camera_view: "main" as const,
          tracked: false,
          status: c.status,
          item_id: c.status === "queued" || c.status === "running" ? `item-${c.start}` : null,
          backend: c.status === "queued" || c.status === "running" ? "local" : null,
          phase: null,
          cancelling: c.cancelling,
          error: c.status === "error" ? "Ball model failed" : null,
        })),
      },
    ),
  );

  renderPage();
  await openVideo();
  await screen.findByRole("button", { name: "Track ball (0–99)" });

  for (const c of cases) {
    const button = screen.queryByRole("button", { name: `Track ball (${c.start}–${c.end})` });
    expect(Boolean(button)).toBe(c.offered);
  }
});

it("confirms the cost before tracking one Play Segment's ball on cloud", async () => {
  api.getBallLabels.mockResolvedValue(overview({ segments: UNTRACKED_SEGMENTS, clips: [] }));
  api.getPlayerTracking.mockResolvedValue(UNTRACKED);
  api.estimateCloudPlayerTracking.mockReturnValue(new Promise(() => {}));
  act(() => setComputeBackend("cloud"));
  try {
    renderPage();
    await openVideo();
    fireEvent.click(await screen.findByRole("button", { name: "Track ball on cloud (0–600)" }));

    const dialog = within(await screen.findByRole("dialog", { name: "Track ball on cloud" }));
    expect(dialog.getByText("Ball on Main View · 0–600")).toBeTruthy();
    expect(api.estimateCloudPlayerTracking).toHaveBeenCalledWith(
      "match-ball",
      { task_kind: "ball", segments: [SEGMENT], priority_frame: null },
      expect.any(AbortSignal),
    );
    expect(api.trackPlayers).not.toHaveBeenCalled();
  } finally {
    act(() => setComputeBackend("local"));
    localStorage.clear();
  }
});

it("fills the frames between two Keyframes and saves them as interpolated", async () => {
  renderPage();
  const video = await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));
  await screen.findByText("0.500, 0.250 · 90%");

  fireEvent.keyDown(window, { key: "a" });
  await waitFor(() => expect(timeToFrame(video.currentTime)).toBe(11));
  fireEvent.keyDown(window, { key: "ArrowRight" });
  await waitFor(() => expect(timeToFrame(video.currentTime)).toBe(12));
  fireEvent.keyDown(window, { key: "a" });

  await waitFor(() =>
    expect(api.putBallLabels).toHaveBeenLastCalledWith("match-ball", [
      {
        frame: 11,
        label: {
          state: "visible",
          point: PROPOSAL.point,
          kind: "interpolated",
          mark: null,
          consulted: true,
          proposal_model: DEFAULT_MODEL,
        },
      },
      {
        frame: 12,
        label: {
          state: "visible",
          point: PROPOSAL.point,
          kind: "keyframe",
          mark: null,
          consulted: true,
          proposal_model: DEFAULT_MODEL,
        },
      },
    ]),
  );
  expect(screen.getByRole("button", { name: /^10–12/ }).textContent).toContain("3/3");
  fireEvent.keyDown(window, { key: "ArrowLeft" });
  expect(await screen.findByText("Filled")).toBeTruthy();
});

it("marks a contact or bounce on the playhead Keyframe with C and B", async () => {
  renderPage();
  const video = await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));
  await screen.findByText("0.500, 0.250 · 90%");

  fireEvent.keyDown(window, { key: "c" });
  fireEvent.keyUp(window, { key: "c" });
  expect(await screen.findByText("Hold C or B and click the ball to mark this frame")).toBeTruthy();
  fireEvent.keyDown(window, { key: "a" });
  await waitFor(() => expect(timeToFrame(video.currentTime)).toBe(11));
  fireEvent.keyDown(window, { key: "ArrowLeft" });
  await waitFor(() => expect(timeToFrame(video.currentTime)).toBe(10));
  fireEvent.keyDown(window, { key: "c" });
  fireEvent.keyUp(window, { key: "c" });
  expect(await screen.findByText("Frame 10: contact mark on")).toBeTruthy();
  fireEvent.keyDown(window, { key: "b" });
  fireEvent.keyUp(window, { key: "b" });

  await waitFor(() =>
    expect(api.putBallLabels).toHaveBeenLastCalledWith("match-ball", [
      { frame: 10, label: expect.objectContaining({ kind: "keyframe", mark: "bounce" }) },
    ]),
  );
  expect(screen.getByText("Bounce")).toBeTruthy();
  const keys = within(screen.getByRole("region", { name: "Keys" }));
  expect(keys.getByText("C / B")).toBeTruthy();
  expect(keys.getByText("Serve tag on this clip")).toBeTruthy();
});

it("toggles a hard-case tag on the playhead's Label Clip with a digit key", async () => {
  api.setLabelClipTags.mockResolvedValue(clipOut(10, 12, { tags: ["serve"] }));
  renderPage();
  await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));

  fireEvent.keyDown(window, { key: "4" });

  expect(await screen.findByText("Label Clip 10–12: Serve tag on")).toBeTruthy();
  await waitFor(() =>
    expect(api.setLabelClipTags).toHaveBeenCalledWith("match-ball", 10, ["serve"]),
  );
  expect(screen.getByRole("button", { name: /^10–12/ }).textContent).toContain("Serve");
  fireEvent.keyDown(window, { key: "4" });
  expect(await screen.findByText("Label Clip 10–12: Serve tag off")).toBeTruthy();
  await waitFor(() => expect(api.setLabelClipTags).toHaveBeenLastCalledWith("match-ball", 10, []));
});

function eventsCheckedBox(): HTMLInputElement {
  return screen.getByRole("checkbox", { name: /Events checked/ }) as HTMLInputElement;
}

it("checks a Label Clip's events from its checkbox or E, and a mark change unchecks it", async () => {
  api.setLabelClipEventsChecked.mockResolvedValue(clipOut(10, 12, { events_checked: true }));
  renderPage();
  const video = await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));
  await screen.findByText("0.500, 0.250 · 90%");
  expect(eventsCheckedBox().checked).toBe(false);
  expect(eventsCheckedBox().parentElement?.textContent).toContain("0 contacts, 0 bounces");

  fireEvent.click(eventsCheckedBox());
  expect(await screen.findByText("Label Clip 10–12: events checked, so it is scored")).toBeTruthy();
  await waitFor(() =>
    expect(api.setLabelClipEventsChecked).toHaveBeenCalledWith("match-ball", 10, true),
  );
  expect(eventsCheckedBox().checked).toBe(true);

  fireEvent.keyDown(window, { key: "a" });
  await waitFor(() => expect(timeToFrame(video.currentTime)).toBe(11));
  fireEvent.keyDown(window, { key: "ArrowLeft" });
  await waitFor(() => expect(timeToFrame(video.currentTime)).toBe(10));
  fireEvent.keyDown(window, { key: "c" });
  fireEvent.keyUp(window, { key: "c" });
  await screen.findByText("Frame 10: contact mark on");
  expect(eventsCheckedBox().checked).toBe(false);
  expect(eventsCheckedBox().parentElement?.textContent).toContain("1 contact, 0 bounces");

  fireEvent.keyDown(window, { key: "e" });
  expect(await screen.findByText("Label Clip 10–12: events checked, so it is scored")).toBeTruthy();
  await waitFor(() =>
    expect(api.setLabelClipEventsChecked).toHaveBeenLastCalledWith("match-ball", 10, true),
  );
  expect(api.setLabelClipEventsChecked).toHaveBeenCalledTimes(2);
  expect(api.putBallLabels).toHaveBeenLastCalledWith("match-ball", [
    { frame: 10, label: expect.objectContaining({ mark: "contact" }) },
  ]);
});

it("flags the test video, hides proposals and takes clips on untracked Play Segments", async () => {
  api.getBallLabels.mockResolvedValue(overview({ segments: UNTRACKED_SEGMENTS }));
  api.getPlayerTracking.mockResolvedValue(UNTRACKED);
  api.setBallTestVideo.mockResolvedValue(
    overview({
      segments: UNTRACKED_SEGMENTS,
      clips: [clipOut(10, 12, { split: "test" })],
      test_video: "this",
    }),
  );
  api.addLabelClip.mockResolvedValue(clipOut(9, 9, { split: "test" }));
  const { queryClient } = renderPage();
  await openVideo();
  expect((await screen.findByRole("button", { name: /^10–12/ })).textContent).toContain("train");

  fireEvent.click(screen.getByRole("checkbox", { name: "Test video" }));

  await waitFor(() => expect(api.setBallTestVideo).toHaveBeenCalledWith("match-ball", true));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: /^10–12/ }).textContent).toContain("test"),
  );
  expect((screen.getByRole("checkbox", { name: "Test video" }) as HTMLInputElement).checked).toBe(
    true,
  );
  expect(screen.queryByRole("button", { name: /Track ball/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /^10–12/ }));
  expect(await screen.findByText("Hidden on the test video")).toBeTruthy();
  await repeatsKnown(queryClient);
  fireEvent.keyDown(window, { key: "x" });
  await waitFor(() =>
    expect(api.putBallLabels).toHaveBeenCalledWith("match-ball", [
      {
        frame: 10,
        label: { state: "absent", point: null, kind: "keyframe", mark: null, consulted: false },
      },
    ]),
  );
  fireEvent.keyDown(window, { key: "ArrowLeft" });
  expect(await screen.findByText("Changed")).toBeTruthy();
  expect(api.getBallProposals).not.toHaveBeenCalled();

  fireEvent.keyDown(window, { key: "ArrowLeft" });
  fireEvent.keyDown(window, { key: "I", code: "KeyI", shiftKey: true });
  fireEvent.keyDown(window, { key: "O", code: "KeyO", shiftKey: true });
  await waitFor(() =>
    expect(api.addLabelClip).toHaveBeenCalledWith("match-ball", { start_frame: 9, end_frame: 9 }),
  );
});

it("shows the server's refusal of the test video flag", async () => {
  api.setBallTestVideo.mockRejectedValue(
    new Error("This video has labels made against the ball model's proposals"),
  );
  renderPage();
  await openVideo();

  fireEvent.click(await screen.findByRole("checkbox", { name: "Test video" }));

  expect(
    await screen.findByText("This video has labels made against the ball model's proposals"),
  ).toBeTruthy();
  expect((screen.getByRole("checkbox", { name: "Test video" }) as HTMLInputElement).checked).toBe(
    false,
  );
});

it("disables the test video flag when another Match's video holds it", async () => {
  api.getBallLabels.mockResolvedValue(
    overview({ test_video: "other", test_video_match: "Ann / Bo vs Cy / Di (Open)" }),
  );
  renderPage();
  await openVideo();

  const flag = (await screen.findByRole("checkbox", { name: "Test video" })) as HTMLInputElement;

  expect(flag.disabled).toBe(true);
  expect(screen.getByText("Test video is Ann / Bo vs Cy / Di (Open)")).toBeTruthy();
});

const PX_PER_FRAME = 10;

/** Where frame `frame` is on the timeline, laid out `PX_PER_FRAME` from x = 0. */
function x(frame: number): number {
  return frame * PX_PER_FRAME;
}

/** Lays the timeline out `PX_PER_FRAME` from x = 0 over the 20 s video. */
async function timelineLanes() {
  const ruler = await waitFor(() => {
    const found = document.querySelector<HTMLElement>(".ruler");
    if (!found) throw new Error("no timeline yet");
    return found;
  });
  vi.spyOn(ruler, "getBoundingClientRect").mockReturnValue(
    DOMRect.fromRect({ x: 0, width: x(20 * FPS), height: 22 }),
  );
  return { clips: document.querySelector<HTMLElement>(".lane.ball-clips")! };
}

/** Answers the page's confirms with `answers` in turn. */
function stubConfirm(...answers: boolean[]) {
  const confirm = vi.fn<(message: string) => boolean>();
  for (const answer of answers) confirm.mockReturnValueOnce(answer);
  vi.stubGlobal("confirm", confirm);
  return confirm;
}

function drag(element: HTMLElement, from: number, to: number) {
  fireEvent.pointerDown(element, { pointerId: 1, button: 0, clientX: from });
  fireEvent.pointerMove(element, { pointerId: 1, clientX: to });
  fireEvent.pointerUp(element, { pointerId: 1, clientX: to });
}

function handle(name: RegExp, edge: "start" | "end"): HTMLElement {
  return screen.getByRole("button", { name }).querySelector<HTMLElement>(`.seg-handle.${edge}`)!;
}

it("draws a Label Clip by dragging over a Play Segment on the timeline and resizes it by an edge", async () => {
  api.addLabelClip.mockResolvedValue(clipOut(100, 150));
  api.resizeLabelClip.mockResolvedValue(clipOut(100, 120));
  const confirm = stubConfirm(true);
  renderPage();
  await openVideo();
  await screen.findByRole("button", { name: /^10–12/ });
  const lanes = await timelineLanes();

  drag(lanes.clips, x(100.5), x(150.5));

  await waitFor(() =>
    expect(api.addLabelClip).toHaveBeenCalledWith("match-ball", {
      start_frame: 100,
      end_frame: 150,
    }),
  );
  drag(handle(/^Label Clip 100–150/, "end"), x(151), x(120.5));

  await waitFor(() =>
    expect(api.resizeLabelClip).toHaveBeenCalledWith("match-ball", 100, {
      start_frame: 100,
      end_frame: 120,
    }),
  );
  expect(screen.getByRole("button", { name: /^100–120/ }).textContent).toContain("0/21");
  expect(confirm).not.toHaveBeenCalled();
  expect(screen.queryByRole("region", { name: "Main View Play Segments" })).toBeNull();
  expect(screen.queryByText("Main View Play Segments")).toBeNull();
});

/** The clip 10–12 with frame 10 labelled absent. */
const LABELLED_CLIP = clipOut(10, 12, {
  labels: [
    {
      frame: 10,
      state: "absent",
      point: null,
      source: "confirmed",
      proposal: null,
      proposal_model: "m",
      mark: null,
    },
  ],
});

it("seeks to a clip's first unlabelled frame, asks before a resize deletes labels, and reports the new split", async () => {
  api.getBallLabels.mockResolvedValue(overview({ clips: [LABELLED_CLIP] }));
  api.resizeLabelClip.mockResolvedValue(clipOut(11, 12, { split: "val" }));
  const confirm = stubConfirm(false, true);
  renderPage();
  const video = await openVideo();
  await screen.findByRole("button", { name: /^10–12/ });
  await timelineLanes();
  const bar = screen.getByRole("button", { name: /^Label Clip 10–12/ });
  fireEvent.pointerDown(bar, { pointerId: 1, button: 0, clientX: x(12) });
  fireEvent.pointerUp(bar, { pointerId: 1, clientX: x(12) });
  // A click goes to the clip's first unlabelled frame.
  await waitFor(() => expect(timeToFrame(video.currentTime)).toBe(11));

  drag(handle(/^Label Clip 10–12/, "start"), x(10), x(11.5));
  expect(confirm).toHaveBeenLastCalledWith(
    "Resize Label Clip 10–12 to 11–12? Its 1 label outside the new range will be deleted.",
  );
  expect(screen.getByRole("button", { name: /^10–12/ })).toBeTruthy();

  drag(handle(/^Label Clip 10–12/, "start"), x(10), x(11.5));

  await waitFor(() =>
    expect(api.resizeLabelClip).toHaveBeenCalledWith("match-ball", 10, {
      start_frame: 11,
      end_frame: 12,
    }),
  );
  expect(await screen.findByText("Label Clip 11–12 now val (was train)")).toBeTruthy();
  expect(screen.getByRole("button", { name: /^11–12/ }).textContent).toContain("0/2");
  expect(api.putBallLabels).not.toHaveBeenCalled();
});

it("looks for repeated frames before resizing a clip away from the playhead", async () => {
  const keyframe = { x: 0.4, y: 0.3 };
  api.getBallLabels.mockResolvedValue(
    overview({
      segments: [
        { ...SEGMENT, ball_tracked: true, other_match: null },
        { ...SIDELINE_SEGMENT, ball_tracked: true, other_match: null },
      ],
      clips: [
        clipOut(10, 12),
        clipOut(700, 720, {
          camera_view: "sideline",
          labels: [
            {
              frame: 720,
              state: "visible",
              point: keyframe,
              source: "changed",
              proposal: null,
              proposal_model: null,
              mark: null,
            },
          ],
        }),
      ],
    }),
  );
  api.getRepeatedFrames.mockImplementation(async (_id, start) => (start === 601 ? [721] : []));
  api.resizeLabelClip.mockResolvedValue(clipOut(700, 730, { camera_view: "sideline" }));
  const { queryClient } = renderPage();
  await openVideo();
  await screen.findByRole("button", { name: /^700–720/ });
  await timelineLanes();

  drag(handle(/^Label Clip 700–720/, "end"), x(721), x(730.5));
  expect(screen.getByText(/Resize the Label Clip again in a moment/)).toBeTruthy();
  expect(api.resizeLabelClip).not.toHaveBeenCalled();

  await repeatsKnown(queryClient);
  drag(handle(/^Label Clip 700–720/, "end"), x(721), x(730.5));

  await waitFor(() => expect(api.putBallLabels).toHaveBeenCalledTimes(1));
  expect(api.resizeLabelClip).toHaveBeenCalledWith("match-ball", 700, {
    start_frame: 700,
    end_frame: 730,
  });
  expect(api.putBallLabels).toHaveBeenCalledWith("match-ball", [
    { frame: 721, label: expect.objectContaining({ kind: "interpolated", point: keyframe }) },
  ]);
});

it("resizes an events-only clip away from the playhead without looking for repeated frames", async () => {
  api.getBallLabels.mockResolvedValue(
    overview({
      segments: [
        { ...SEGMENT, ball_tracked: true, other_match: null },
        { ...SIDELINE_SEGMENT, ball_tracked: true, other_match: null },
      ],
      clips: [clipOut(700, 720, { camera_view: "sideline", events_only: true })],
    }),
  );
  api.resizeLabelClip.mockResolvedValue(
    clipOut(700, 730, { camera_view: "sideline", events_only: true }),
  );
  renderPage();
  await openVideo();
  await screen.findByRole("button", { name: /^700–720/ });
  await timelineLanes();

  drag(handle(/^Label Clip 700–720/, "end"), x(721), x(730.5));

  await waitFor(() =>
    expect(api.resizeLabelClip).toHaveBeenCalledWith("match-ball", 700, {
      start_frame: 700,
      end_frame: 730,
    }),
  );
  expect(api.getRepeatedFrames).not.toHaveBeenCalled();
});

it("deletes the playhead's Label Clip with Shift+Backspace after confirming its labels", async () => {
  api.getBallLabels.mockResolvedValue(overview({ clips: [LABELLED_CLIP] }));
  api.deleteLabelClip.mockResolvedValue();
  const confirm = stubConfirm(true);
  renderPage();
  const video = await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));
  await waitFor(() => expect(timeToFrame(video.currentTime)).toBe(10));

  fireEvent.keyDown(window, { key: "Backspace", shiftKey: true });

  expect(confirm).toHaveBeenCalledWith("Delete Label Clip 10–12 and its 1 label?");
  await waitFor(() => expect(api.deleteLabelClip).toHaveBeenCalledWith("match-ball", 10));
  expect(screen.queryByRole("button", { name: /^10–12/ })).toBeNull();
});

function windowStyle() {
  return document.querySelector<HTMLElement>(".overview-window")!.style;
}

it("fits the timeline to the playhead's Label Clip with F, or to its Play Segment outside one", async () => {
  renderPage();
  const video = await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));
  await waitFor(() => expect(timeToFrame(video.currentTime)).toBe(10));
  const total = 20 * FPS;
  const expectView = (view: { start: number; end: number }) => {
    expect(windowStyle().left).toBe(`${(view.start / total) * 100}%`);
    expect(windowStyle().width).toBe(`${((view.end - view.start) / total) * 100}%`);
  };

  fireEvent.keyDown(window, { key: "f" });
  expectView(fitRange(10, 12, total));

  for (let i = 0; i < 3; i++) fireEvent.keyDown(window, { key: "ArrowRight" });
  await waitFor(() => expect(timeToFrame(video.currentTime)).toBe(13));
  fireEvent.keyDown(window, { key: "f" });
  expectView(fitRange(0, 600, total));
});

it("shows Sideline View Play Segments in the timeline and Monitor and tracks them locally or on cloud", async () => {
  api.getBallLabels.mockResolvedValue(
    overview({
      segments: [
        { ...SEGMENT, ball_tracked: true, other_match: null },
        { ...SIDELINE_SEGMENT, ball_tracked: false, other_match: null },
      ],
      clips: [],
    }),
  );
  const untrackedBoth: PlayerTrackingOut = {
    ...ballTracking({}),
    total_segments: 2,
    ball_spans: [
      ...ballTracking({}).ball_spans,
      {
        ...SIDELINE_SEGMENT,
        tracked: false,
        status: "pending",
        item_id: null,
        backend: null,
        phase: null,
        cancelling: false,
        error: null,
      },
    ],
  };
  api.getPlayerTracking.mockResolvedValue(untrackedBoth);
  api.trackPlayers.mockResolvedValue({
    ...untrackedBoth,
    ball_spans: [
      untrackedBoth.ball_spans[0]!,
      { ...untrackedBoth.ball_spans[1]!, status: "queued", item_id: "ball-side" },
    ],
  });
  api.estimateCloudPlayerTracking.mockReturnValue(new Promise(() => {}));

  const { container } = renderPage();
  const video = await openVideo();

  const bar = await screen.findByTitle(/^Sideline View Play Segment 601–900: Untracked/);
  expect(bar.classList.contains("sideline")).toBe(true);
  expect(bar.textContent).toContain("SIDE");

  fireEvent.keyDown(window, { key: "/" });
  const gotoInput = screen.getByLabelText("Go to a frame number, m:ss or h:mm:ss.sss");
  fireEvent.change(gotoInput, { target: { value: "650" } });
  fireEvent.submit(gotoInput.closest("form")!);
  await waitFor(() => expect(timeToFrame(video.currentTime)).toBe(650));
  const monitor = within(container.querySelector<HTMLElement>('[data-panel="monitor"]')!);
  expect(monitor.getByText("SIDELINE VIEW")).toBeTruthy();

  act(() => setComputeBackend("cloud"));
  try {
    fireEvent.click(await screen.findByRole("button", { name: "Track ball on cloud (601–900)" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Track ball on cloud" }));
    expect(dialog.getByText("Ball on Sideline View · 601–900")).toBeTruthy();
    expect(api.estimateCloudPlayerTracking).toHaveBeenCalledWith(
      "match-ball",
      { task_kind: "ball", segments: [SIDELINE_SEGMENT], priority_frame: null },
      expect.any(AbortSignal),
    );
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Track ball on cloud" })).toBeNull(),
    );
  } finally {
    act(() => setComputeBackend("local"));
    localStorage.clear();
  }

  fireEvent.click(await screen.findByRole("button", { name: "Track ball (601–900)" }));
  expect(api.trackPlayers).toHaveBeenCalledExactlyOnceWith("match-ball", {
    task_kind: "ball",
    segments: [SIDELINE_SEGMENT],
    backend: "local",
  });
  expect(await screen.findByTitle(/^Sideline View Play Segment 601–900: Queued/)).toBeTruthy();
});

it("draws a Label Clip on a tracked Sideline View Play Segment, tags it SIDE, and saves labels with proposals", async () => {
  api.getBallLabels.mockResolvedValue(
    overview({
      segments: [
        { ...SEGMENT, ball_tracked: true, other_match: null },
        { ...SIDELINE_SEGMENT, ball_tracked: true, other_match: null },
      ],
      clips: [],
    }),
  );
  api.getPlayerTracking.mockResolvedValue({
    ...ballTracking({}),
    total_segments: 2,
    ball_spans: [
      ...ballTracking({}).ball_spans,
      {
        ...SIDELINE_SEGMENT,
        tracked: true,
        status: "done",
        item_id: null,
        backend: null,
        phase: null,
        cancelling: false,
        error: null,
      },
    ],
  });
  let resolveAdd!: (value: LabelClipOut) => void;
  api.addLabelClip.mockImplementation(
    () =>
      new Promise<LabelClipOut>((resolve) => {
        resolveAdd = resolve;
      }),
  );

  renderPage();
  const video = await openVideo();
  const bar = await screen.findByTitle(/^Sideline View Play Segment 601–900: Ball tracked/);
  expect(bar.classList.contains("sideline")).toBe(true);
  expect(bar.classList.contains("tracked")).toBe(true);

  fireEvent.keyDown(window, { key: "/" });
  const gotoInput = screen.getByLabelText("Go to a frame number, m:ss or h:mm:ss.sss");
  fireEvent.change(gotoInput, { target: { value: "610" } });
  fireEvent.submit(gotoInput.closest("form")!);
  await waitFor(() => expect(timeToFrame(video.currentTime)).toBe(610));

  fireEvent.keyDown(window, { key: "I", code: "KeyI", shiftKey: true });
  fireEvent.keyDown(window, { key: "ArrowRight" });
  fireEvent.keyDown(window, { key: "ArrowRight" });
  await waitFor(() => expect(timeToFrame(video.currentTime)).toBe(612));
  fireEvent.keyDown(window, { key: "O", code: "KeyO", shiftKey: true });

  const clipButton = await screen.findByRole("button", { name: /^610–612/ });
  expect(clipButton.textContent).toContain("0/3");
  expect(clipButton.textContent).toContain("SIDE");

  resolveAdd(clipOut(610, 612, { camera_view: "sideline", split: "val" }));
  await waitFor(() => expect(clipButton.textContent).toContain("val"));
  expect(api.addLabelClip).toHaveBeenCalledWith("match-ball", { start_frame: 610, end_frame: 612 });
  await screen.findByText("0.500, 0.250 · 90%");

  fireEvent.keyDown(window, { key: "a" });
  await waitFor(() =>
    expect(api.putBallLabels).toHaveBeenCalledWith("match-ball", [
      {
        frame: 610,
        label: {
          state: "visible",
          point: PROPOSAL.point,
          kind: "keyframe",
          mark: null,
          consulted: true,
          proposal_model: DEFAULT_MODEL,
        },
      },
    ]),
  );
  expect(clipButton.textContent).toContain("1/3");
  expect(clipButton.textContent).toContain("SIDE");
});

it("shows the proposal model ID in the panel and overlay, shows any saved-model warning, and reloads proposals while resetting watch passes on model switch", async () => {
  const warning = "The saved ball model 'retired-v0' is not known. Using wasb-sbdt/pickleball-v1.";
  api.getPlayerTracking.mockResolvedValue(
    ballTracking({}, { ball_model: DEFAULT_MODEL, ball_model_warning: warning }),
  );
  let onPresent: VideoFrameRequestCallback | undefined;
  HTMLVideoElement.prototype.requestVideoFrameCallback = (callback) => {
    onPresent = callback;
    return 1;
  };

  const { container, queryClient } = renderPage();
  const video = await openVideo();
  let paused = true;
  Object.defineProperty(video, "paused", { get: () => paused });
  const present = (frame: number) =>
    act(() => onPresent?.(0, { mediaTime: frame / FPS } as VideoFrameCallbackMetadata));

  fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));
  await waitFor(() => expect(timeToFrame(video.currentTime)).toBe(10));
  await screen.findByText("0.500, 0.250 · 90%");

  const facts = container.querySelector<HTMLElement>(".ball-frame-facts")!;
  expect(within(facts).getByText("Model")).toBeTruthy();
  expect(within(facts).getByText(DEFAULT_MODEL)).toBeTruthy();

  const overlayBadge = container.querySelector<HTMLElement>(".ball-label-layer .ball-model-badge");
  expect(overlayBadge?.querySelector(".ball-model-id")?.textContent).toBe(DEFAULT_MODEL);
  expect(overlayBadge?.querySelector('[role="alert"]')?.textContent).toBe(warning);

  const panelAlerts = within(
    container.querySelector<HTMLElement>(".ball-label-panel")!,
  ).getAllByRole("alert");
  expect(panelAlerts.map((node) => node.textContent)).toEqual([warning]);

  const proposalRing = container.querySelector<HTMLElement>(".ball-proposal");
  expect(proposalRing?.title).toBe(`Ball model proposal (${DEFAULT_MODEL})`);

  video.playbackRate = 0.5;
  paused = false;
  present(10);
  present(11);
  present(12);
  paused = true;
  await screen.findByText("Watched 3/3 frames at 0.5× or slower");

  const nextModel = "tracknetv3/pickleball-v1";
  const nextProposal = { point: { x: 0.75, y: 0.6 }, confidence: 0.82 };
  api.getPlayerTracking.mockResolvedValue(
    ballTracking({}, { ball_model: nextModel, ball_model_warning: null }),
  );
  api.getBallProposals.mockResolvedValue({
    start_frame: 10,
    end_frame: 12,
    model: nextModel,
    proposals: [nextProposal, nextProposal, nextProposal],
    suspects: [[], [], []],
  });

  await act(async () => {
    await queryClient.invalidateQueries({ queryKey: ["ball-tracking"] });
    await queryClient.invalidateQueries({ queryKey: ["ball-proposals"] });
  });

  await screen.findByText("0.750, 0.600 · 82%");
  expect(within(facts).getByText(nextModel)).toBeTruthy();
  expect(container.querySelector(".ball-label-layer .ball-model-id")?.textContent).toBe(nextModel);
  expect(container.querySelector(".ball-proposal")?.getAttribute("title")).toBe(
    `Ball model proposal (${nextModel})`,
  );
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText("Watched 0/3 frames at 0.5× or slower")).toBeTruthy();
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Accept reviewed frames (⇧A)" }).disabled,
  ).toBe(true);
});

it("sends BallProposalsOut.model as proposal_model on consulted Keyframes and bulk-accepted labels, and omits it on blind and test-video labels", async () => {
  const proposalModel = "tracknetv3/pickleball-v1";
  const proposalPoint = { x: 0.6, y: 0.4 };
  api.getPlayerTracking.mockResolvedValue(ballTracking({}, { ball_model: proposalModel }));
  api.getBallProposals.mockResolvedValue({
    start_frame: 10,
    end_frame: 12,
    model: proposalModel,
    proposals: [
      { point: proposalPoint, confidence: 0.9 },
      { point: proposalPoint, confidence: 0.9 },
      { point: proposalPoint, confidence: 0.9 },
    ],
    suspects: [[], [], []],
  });
  let onPresent: VideoFrameRequestCallback | undefined;
  HTMLVideoElement.prototype.requestVideoFrameCallback = (callback) => {
    onPresent = callback;
    return 1;
  };

  renderPage();
  const video = await openVideo();
  let paused = true;
  Object.defineProperty(video, "paused", { get: () => paused });
  const present = (frame: number) =>
    act(() => onPresent?.(0, { mediaTime: frame / FPS } as VideoFrameCallbackMetadata));

  fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));
  await screen.findByText("0.600, 0.400 · 90%");

  // Consulted Keyframe sends proposal_model from BallProposalsOut.model.
  fireEvent.keyDown(window, { key: "a" });
  await waitFor(() =>
    expect(api.putBallLabels).toHaveBeenLastCalledWith("match-ball", [
      {
        frame: 10,
        label: {
          state: "visible",
          point: proposalPoint,
          kind: "keyframe",
          mark: null,
          consulted: true,
          proposal_model: proposalModel,
        },
      },
    ]),
  );

  // Watch the remaining clip frames and bulk accept: sends proposal_model on every bulk label.
  video.playbackRate = 0.5;
  paused = false;
  present(10);
  present(11);
  present(12);
  paused = true;
  await screen.findByText("Watched 3/3 frames at 0.5× or slower");

  fireEvent.keyDown(video, { key: "A", shiftKey: true });
  await waitFor(() => expect(api.putBallLabels).toHaveBeenCalledTimes(2));
  expect(api.putBallLabels).toHaveBeenLastCalledWith("match-ball", [
    {
      frame: 11,
      label: {
        state: "visible",
        point: proposalPoint,
        kind: "bulk_accepted",
        mark: null,
        consulted: true,
        proposal_model: proposalModel,
      },
    },
    {
      frame: 12,
      label: {
        state: "visible",
        point: proposalPoint,
        kind: "bulk_accepted",
        mark: null,
        consulted: true,
        proposal_model: proposalModel,
      },
    },
  ]);

  // Blind label on an untracked segment omits proposal_model.
  cleanup();
  api.putBallLabels.mockClear();
  api.getBallLabels.mockResolvedValue(overview({ segments: UNTRACKED_SEGMENTS }));
  api.getPlayerTracking.mockResolvedValue(UNTRACKED);
  const blind = renderPage();
  await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));
  await screen.findByText("Ball not tracked");
  await repeatsKnown(blind.queryClient);
  fireEvent.keyDown(window, { key: "x" });
  await waitFor(() => expect(api.putBallLabels).toHaveBeenCalledTimes(1));
  const blindSent = api.putBallLabels.mock.calls[0]?.[1]?.[0]?.label;
  expect(blindSent).toEqual({
    state: "absent",
    point: null,
    kind: "keyframe",
    mark: null,
    consulted: false,
  });
  expect("proposal_model" in (blindSent ?? {})).toBe(false);

  // Test-video label omits proposal_model even when the segment is tracked.
  cleanup();
  api.putBallLabels.mockClear();
  api.getBallLabels.mockResolvedValue(overview({ test_video: "this" }));
  api.getPlayerTracking.mockResolvedValue(ballTracking({}, { ball_model: proposalModel }));
  const hidden = renderPage();
  await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));
  await screen.findByText("Hidden on the test video");
  await repeatsKnown(hidden.queryClient);
  fireEvent.keyDown(window, { key: "x" });
  await waitFor(() => expect(api.putBallLabels).toHaveBeenCalledTimes(1));
  const testSent = api.putBallLabels.mock.calls[0]?.[1]?.[0]?.label;
  expect(testSent).toEqual({
    state: "absent",
    point: null,
    kind: "keyframe",
    mark: null,
    consulted: false,
  });
  expect("proposal_model" in (testSent ?? {})).toBe(false);
});

it("reviews unchecked clips in order, counts checked marks and resumes on the same frame", async () => {
  api.getBallLabels.mockResolvedValue(
    overview({
      test_video: "this",
      clips: [
        clipOut(10, 12),
        clipOut(13, 15, { events_checked: true }),
        clipOut(20, 22, { camera_view: "sideline" }),
      ],
    }),
  );
  api.setLabelClipEventsChecked.mockResolvedValue(clipOut(10, 12, { events_checked: true }));
  const page = renderPage();
  const video = await openVideo();
  const play = vi.spyOn(video, "play").mockResolvedValue();
  fireEvent.click(await screen.findByRole("button", { name: "Review events" }));
  expect(timeToFrame(video.currentTime)).toBe(10);
  expect(video.playbackRate).toBe(0.5);
  await repeatsKnown(page.queryClient);
  fireEvent.keyDown(window, { key: "C", shiftKey: true });
  expect(screen.getByText("Contact · Inferred")).toBeTruthy();
  expect(screen.getByTitle("Contact at frame 10")).toBeTruthy();
  const progress = screen.getByRole("progressbar", { name: "Contacts" }) as HTMLProgressElement;
  expect(progress.value).toBe(0);
  fireEvent.keyDown(window, { key: "e" });
  expect(timeToFrame(video.currentTime)).toBe(20);
  expect(play).toHaveBeenCalled();
  expect(progress.value).toBe(1);
  await waitFor(() =>
    expect(api.setLabelClipEventsChecked).toHaveBeenCalledWith("match-ball", 10, true),
  );
  expect(api.putBallLabels).toHaveBeenCalledWith("match-ball", [
    {
      frame: 10,
      label: expect.objectContaining({ state: "occluded", mark: "contact", consulted: false }),
    },
  ]);
  fireEvent.keyDown(window, { key: "ArrowRight" });
  page.unmount();
  renderPage();
  const reopened = await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: "Review events" }));
  expect(timeToFrame(reopened.currentTime)).toBe(21);
  expect(api.getBallProposals).not.toHaveBeenCalled();
});

it("adds only uncovered footage, places a bounce in one gesture and undoes it in one step", async () => {
  api.getBallLabels.mockResolvedValue(overview({ clips: [clipOut(0, 4), clipOut(10, 12)] }));
  api.addLabelClip.mockResolvedValue(clipOut(5, 9, { events_only: true }));
  const { container } = renderPage();
  const video = await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: "Review events" }));
  fireEvent.click(screen.getByRole("button", { name: "Add events-only clip" }));
  expect(timeToFrame(video.currentTime)).toBe(5);
  await waitFor(() =>
    expect(api.addLabelClip).toHaveBeenCalledWith("match-ball", {
      start_frame: 5,
      end_frame: 9,
      eventsOnly: true,
    }),
  );
  const layer = container.querySelector<HTMLElement>(".ball-label-layer")!;
  layer.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 500);
  fireEvent.keyDown(window, { key: "b" });
  fireEvent.pointerDown(layer, { clientX: 300, clientY: 250 });
  fireEvent.keyUp(window, { key: "b" });
  expect(screen.getByText("Bounce · Observed")).toBeTruthy();
  await waitFor(() =>
    expect(api.putBallLabels).toHaveBeenCalledWith("match-ball", [
      {
        frame: 5,
        label: expect.objectContaining({
          mark: "bounce",
          point: { x: 0.3, y: 0.5 },
          consulted: false,
        }),
      },
    ]),
  );
  fireEvent.keyDown(window, { key: "z", metaKey: true });
  expect(screen.getByText("No ball position")).toBeTruthy();
  expect(screen.queryByTitle("Bounce at frame 5")).toBeNull();
});

it("continues the last events-only clip into uncovered footage without checking it", async () => {
  api.getBallLabels.mockResolvedValue(overview({ clips: [clipOut(0, 5, { events_only: true })] }));
  api.setLabelClipEventsChecked.mockResolvedValue(
    clipOut(0, 5, { events_only: true, events_checked: true }),
  );
  api.addLabelClip.mockResolvedValue(clipOut(6, 600, { events_only: true }));
  renderPage();
  const video = await openVideo();
  vi.spyOn(video, "play").mockResolvedValue();
  fireEvent.click(await screen.findByRole("button", { name: "Review events" }));
  fireEvent.keyDown(window, { key: "e" });
  expect(timeToFrame(video.currentTime)).toBe(6);
  await waitFor(() =>
    expect(api.setLabelClipEventsChecked).toHaveBeenCalledWith("match-ball", 0, true),
  );
  expect(api.addLabelClip).toHaveBeenCalledWith("match-ball", {
    start_frame: 6,
    end_frame: 600,
    eventsOnly: true,
  });
  expect(screen.getByText("Unchecked")).toBeTruthy();
  fireEvent.keyDown(window, { key: "z", metaKey: true });
  expect(timeToFrame(video.currentTime)).toBe(0);
  expect(screen.getByText("Reopened Label Clip 0–5")).toBeTruthy();
});

it.each([5, 99])(
  "skips stale resume frame %i and stops after the last position clip",
  async (saved) => {
    localStorage.setItem("pb-tokei:event-review:match-ball:", String(saved));
    api.getBallLabels.mockResolvedValue(
      overview({ clips: [clipOut(0, 5, { events_checked: true }), clipOut(10, 12)] }),
    );
    api.setLabelClipEventsChecked.mockResolvedValue(clipOut(10, 12, { events_checked: true }));
    renderPage();
    const video = await openVideo();
    fireEvent.click(await screen.findByRole("button", { name: "Review events" }));
    expect(timeToFrame(video.currentTime)).toBe(10);
    fireEvent.keyDown(window, { key: "e" });
    await waitFor(() =>
      expect(api.setLabelClipEventsChecked).toHaveBeenCalledWith("match-ball", 10, true),
    );
    expect(api.addLabelClip).not.toHaveBeenCalled();
    expect(screen.getByText("All Label Clips checked")).toBeTruthy();
  },
);

it("reviews another Match's clips on a shared video and says the queue is shared", async () => {
  api.getBallLabels.mockResolvedValue(
    overview({
      segments: [
        ...overview().segments,
        {
          start_frame: 700,
          end_frame: 800,
          camera_view: "main",
          ball_tracked: false,
          other_match: "Game 2",
        },
      ],
      clips: [clipOut(700, 702, { events_only: true })],
      // More than the timeline names: a Match whose segments all overlap others isn't on it.
      other_matches: 2,
    }),
  );
  api.setLabelClipEventsChecked.mockResolvedValue(
    clipOut(700, 702, { events_only: true, events_checked: true }),
  );
  renderPage();
  await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: "Review events" }));
  expect(screen.getByText(/Same queue in all 3 Matches on this video/)).toBeTruthy();
  fireEvent.keyDown(window, { key: "C", shiftKey: true });
  await waitFor(() =>
    expect(api.putBallLabels).toHaveBeenCalledWith("match-ball", [
      { frame: 700, label: expect.objectContaining({ mark: "contact", consulted: false }) },
    ]),
  );
});

it("saves the other clips when one is refused, warns, and saves the rest on Try again", async () => {
  const refusal = new ApiError(409, "Frame 10 can't be labelled");
  api.getBallLabels.mockResolvedValue(
    overview({
      segments: [
        { ...overview().segments[0]!, start_frame: 10, end_frame: 12 },
        { ...overview().segments[0]!, start_frame: 20, end_frame: 22 },
      ],
      clips: [clipOut(10, 12, { events_only: true }), clipOut(20, 22, { events_only: true })],
    }),
  );
  api.putBallLabels.mockImplementation(async (_id, frames) => {
    if (frames.some((f) => f.frame === 10)) throw refusal;
  });
  api.setLabelClipEventsChecked.mockImplementation(async (_id, start, checked) =>
    clipOut(start, start + 2, { events_only: true, events_checked: checked }),
  );
  renderPage();
  const video = await openVideo();
  vi.spyOn(video, "play").mockResolvedValue();
  fireEvent.click(await screen.findByRole("button", { name: "Review events" }));
  fireEvent.keyDown(window, { key: "C", shiftKey: true });
  fireEvent.keyDown(window, { key: "e" });
  expect((await screen.findByRole("alert")).textContent).toContain("Frame 10 can't be labelled");
  expect(timeToFrame(video.currentTime)).toBe(20);
  fireEvent.keyDown(window, { key: "B", shiftKey: true });
  fireEvent.keyDown(window, { key: "e" });

  await waitFor(() =>
    expect(api.setLabelClipEventsChecked).toHaveBeenCalledWith("match-ball", 20, true),
  );
  expect(api.setLabelClipEventsChecked).not.toHaveBeenCalledWith("match-ball", 10, true);
  const alert = await screen.findByRole("alert");

  api.putBallLabels.mockClear();
  api.putBallLabels.mockResolvedValue();
  fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
  await screen.findByText("Saved");
  expect(api.putBallLabels.mock.calls.map(([, frames]) => frames.map((f) => f.frame))).toEqual([
    [10],
  ]);
  expect(api.setLabelClipEventsChecked).toHaveBeenLastCalledWith("match-ball", 10, true);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("leaves tracking another Match's Play Segment to that Match", async () => {
  api.getBallLabels.mockResolvedValue(
    overview({
      segments: [
        { ...SEGMENT, ball_tracked: false, other_match: null },
        { ...SIDELINE_SEGMENT, ball_tracked: false, other_match: "Game 2" },
      ],
      other_matches: 1,
    }),
  );
  api.getPlayerTracking.mockResolvedValue(UNTRACKED);
  renderPage();
  await openVideo();
  await screen.findByRole("button", { name: "Track ball (0–600)" });
  expect(screen.queryByRole("button", { name: "Track ball (601–900)" })).toBeNull();

  fireEvent.contextMenu(screen.getByTitle(/^Sideline View Play Segment 601–900/));
  const item = await screen.findByRole("menuitem", { name: /^Track ball/ });
  expect(item.title).toBe("Track the ball from Game 2");
});

it("reloads which Play Segments are tracked only when the ball model changes", async () => {
  const { queryClient } = renderPage();
  await openVideo();
  await screen.findByTitle(/^Main View Play Segment 0–600: Ball tracked/);
  expect(api.getBallLabels).toHaveBeenCalledTimes(1);

  await act(() => queryClient.invalidateQueries({ queryKey: ["ball-tracking", "match-ball"] }));
  expect(api.getPlayerTracking).toHaveBeenCalledTimes(2);
  expect(api.getBallLabels).toHaveBeenCalledTimes(1);

  api.getPlayerTracking.mockResolvedValue(ballTracking({}, { ball_model: "tracknetv3/other" }));
  await act(() => queryClient.invalidateQueries({ queryKey: ["ball-tracking", "match-ball"] }));
  await waitFor(() => expect(api.getBallLabels).toHaveBeenCalledTimes(2));
});

it("retries a server error without calling the edit refused", async () => {
  api.getBallLabels.mockResolvedValue(
    overview({ clips: [clipOut(10, 12, { events_only: true })] }),
  );
  api.putBallLabels.mockRejectedValueOnce(new ApiError(503, "Busy"));
  renderPage();
  await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: "Review events" }));
  fireEvent.keyDown(window, { key: "C", shiftKey: true });
  await screen.findByText("Save failed, retrying: Busy");
  expect(screen.queryByRole("alert")).toBeNull();
  await screen.findByText("Saved", {}, { timeout: 3000 });
  expect(api.putBallLabels).toHaveBeenCalledTimes(2);
});
