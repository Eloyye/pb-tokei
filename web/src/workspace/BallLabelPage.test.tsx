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
  MatchDetail,
  PlayerTrackingOut,
  TrackingSpanOut,
  TrackPlayersIn,
} from "../api/client";
import { FPS, timeToFrame } from "../lib/frames";
import { setComputeBackend } from "../lib/settings";
import { ROSTER } from "../lib/testRoster";
import { BallLabelPage } from "./BallLabelPage";

const api = vi.hoisted(() => ({
  getBallLabels: vi.fn<() => Promise<BallLabels>>(),
  getBallProposals: vi.fn<(id: string, start: number, end: number) => Promise<BallProposals>>(),
  putBallLabels: vi.fn<(id: string, frames: FrameLabelIn[]) => Promise<void>>(),
  addLabelClip: vi.fn<(id: string, clip: LabelClipIn) => Promise<LabelClipOut>>(),
  deleteLabelClip: vi.fn<(id: string, startFrame: number) => Promise<void>>(),
  setLabelClipTags:
    vi.fn<(id: string, startFrame: number, tags: HardCase[]) => Promise<LabelClipOut>>(),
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
  franchise_a_id: null,
  franchise_b_id: null,
  team_a_id: "A",
  team_b_id: "B",
  players: [...ROSTER.players],
};

const PROPOSAL = { point: { x: 0.5, y: 0.25 }, confidence: 0.9 };

const SEGMENT = { start_frame: 0, end_frame: 600, camera_view: "main" } as const;

function ballTracking(span: Partial<TrackingSpanOut>): PlayerTrackingOut {
  return {
    status: "idle",
    error: null,
    device: "cpu",
    progress: 0,
    tracked_segments: 0,
    total_segments: 1,
    opposite_end_flip_y_ft: 2,
    solve: { state: "idle", solved_segments: 0, total_segments: 0, error: null },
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
  };
}

const UNTRACKED = ballTracking({ tracked: false, status: "pending" });

function clipOut(start: number, end: number, more: Partial<LabelClipOut> = {}): LabelClipOut {
  return {
    start_frame: start,
    end_frame: end,
    finished: false,
    labels: [],
    tags: [],
    split: "train",
    ...more,
  };
}

function overview(more: Partial<BallLabels> = {}): BallLabels {
  return {
    segments: [{ start_frame: 0, end_frame: 600, ball_tracked: true }],
    clips: [clipOut(10, 12)],
    test_video: "none",
    test_video_match: null,
    ...more,
  };
}

const UNTRACKED_SEGMENTS = [{ start_frame: 0, end_frame: 600, ball_tracked: false }];

function renderPage(match: MatchDetail = MATCH) {
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <BallLabelPage match={match} />
    </QueryClientProvider>,
  );
  return view;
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
    proposals: Array.from({ length: end - start + 1 }, () => PROPOSAL),
  }));
  api.putBallLabels.mockResolvedValue();
  api.getPlayerTracking.mockResolvedValue(ballTracking({}));
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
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
        label: { state: "visible", point: PROPOSAL.point, kind: "keyframe", mark: null },
      },
    ]),
  );
  await waitFor(() => expect(timeToFrame(video.currentTime)).toBe(11));
  expect(screen.getByRole("button", { name: /^10–12/ }).textContent).toContain("1/3");
  await screen.findByText("Saved");
});

it("undoes a label and syncs the undo to the server", async () => {
  renderPage();
  await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));
  await screen.findByText("0.500, 0.250 · 90%");
  fireEvent.keyDown(window, { key: "x" });
  await waitFor(() => expect(api.putBallLabels).toHaveBeenCalledTimes(1));
  expect(api.putBallLabels).toHaveBeenLastCalledWith("match-ball", [
    { frame: 10, label: { state: "absent", point: null, kind: "keyframe", mark: null } },
  ]);

  fireEvent.keyDown(window, { key: "z", metaKey: true });

  await waitFor(() => expect(api.putBallLabels).toHaveBeenCalledTimes(2));
  expect(api.putBallLabels).toHaveBeenLastCalledWith("match-ball", [{ frame: 10, label: null }]);
  expect(screen.getByRole("button", { name: /^10–12/ }).textContent).toContain("0/3");

  fireEvent.keyDown(window, { key: "z", metaKey: true, shiftKey: true });
  await waitFor(() => expect(api.putBallLabels).toHaveBeenCalledTimes(3));
  expect(api.putBallLabels).toHaveBeenLastCalledWith("match-ball", [
    { frame: 10, label: { state: "absent", point: null, kind: "keyframe", mark: null } },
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
  api.getBallProposals.mockResolvedValue({ start_frame: 10, end_frame: 17, proposals: points });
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
  expect(container.querySelectorAll(".ball-suspect-marker")).toHaveLength(3);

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
      label: { kind: "bulk_accepted", mark: null, point: PROPOSAL.point, state: "visible" },
    })),
    ...[16, 17].map((frame) => ({
      frame,
      label: { kind: "bulk_accepted", mark: null, point: null, state: "absent" },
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

it("requires cached tracking before reviewing an existing Label Clip", async () => {
  api.getBallLabels.mockResolvedValue(overview({ segments: UNTRACKED_SEGMENTS }));
  api.getPlayerTracking.mockResolvedValue(UNTRACKED);
  api.getBallProposals.mockResolvedValue({
    start_frame: 10,
    end_frame: 12,
    proposals: [null, null, null],
  });
  renderPage();
  await openVideo();
  fireEvent.click(await screen.findByRole("button", { name: /^10–12/ }));
  await screen.findByText("No detection");

  fireEvent.keyDown(window, { key: "A", shiftKey: true });
  expect(await screen.findAllByText(/Track the ball on this Play Segment first/)).toHaveLength(2);
  const button = screen.getByRole<HTMLButtonElement>("button", { name: /Accept reviewed frames/ });
  expect(button.disabled).toBe(true);
  expect(api.putBallLabels).not.toHaveBeenCalled();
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

it("refuses a Label Clip on an untracked Play Segment and points at Track ball", async () => {
  api.getBallLabels.mockResolvedValue(overview({ segments: UNTRACKED_SEGMENTS, clips: [] }));
  api.getPlayerTracking.mockResolvedValue(UNTRACKED);
  renderPage();
  await openVideo();
  await screen.findByRole("button", { name: "Track ball (0–600)" });

  fireEvent.keyDown(window, { key: "I", code: "KeyI", shiftKey: true });

  expect(
    await screen.findByText(
      "Track the ball on this Play Segment first: Track ball on its row in Main View Play Segments",
    ),
  ).toBeTruthy();
  fireEvent.keyDown(window, { key: "O", code: "KeyO", shiftKey: true });
  expect(await screen.findByText("Set the Label Clip's start first (⇧I)")).toBeTruthy();
  expect(api.addLabelClip).not.toHaveBeenCalled();
  expect(api.trackPlayers).not.toHaveBeenCalled();
});

it("tracks one Play Segment's ball from its row and takes Label Clips once it is done", async () => {
  api.getBallLabels.mockResolvedValue(overview({ segments: UNTRACKED_SEGMENTS, clips: [] }));
  api.getPlayerTracking.mockResolvedValue(UNTRACKED);
  const queued = ballTracking({ tracked: false, status: "queued", item_id: "ball-1" });
  api.trackPlayers.mockResolvedValue(queued);
  api.addLabelClip.mockResolvedValue(clipOut(0, 0));
  renderPage();
  await openVideo();
  const segments = within(screen.getByRole("region", { name: "Main View Play Segments" }));

  fireEvent.click(await segments.findByRole("button", { name: "Track ball (0–600)" }));

  expect(api.trackPlayers).toHaveBeenCalledExactlyOnceWith("match-ball", {
    task_kind: "ball",
    segments: [SEGMENT],
    backend: "local",
  });
  expect(await segments.findByText("Queued")).toBeTruthy();
  expect(segments.queryByRole("button", { name: /Track ball/ })).toBeNull();

  api.getPlayerTracking.mockResolvedValue(ballTracking({}));
  expect(await segments.findByText("Ball tracked", {}, { timeout: 3000 })).toBeTruthy();
  fireEvent.keyDown(window, { key: "I", code: "KeyI", shiftKey: true });
  fireEvent.keyDown(window, { key: "O", code: "KeyO", shiftKey: true });
  await waitFor(() =>
    expect(api.addLabelClip).toHaveBeenCalledWith("match-ball", { start_frame: 0, end_frame: 0 }),
  );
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
        label: { state: "visible", point: PROPOSAL.point, kind: "interpolated", mark: null },
      },
      {
        frame: 12,
        label: { state: "visible", point: PROPOSAL.point, kind: "keyframe", mark: null },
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
  expect(
    await screen.findByText("Marks go on Keyframes: label this frame by hand first"),
  ).toBeTruthy();
  fireEvent.keyDown(window, { key: "a" });
  await waitFor(() => expect(timeToFrame(video.currentTime)).toBe(11));
  fireEvent.keyDown(window, { key: "ArrowLeft" });
  await waitFor(() => expect(timeToFrame(video.currentTime)).toBe(10));
  fireEvent.keyDown(window, { key: "c" });
  expect(await screen.findByText("Frame 10: contact mark on")).toBeTruthy();
  fireEvent.keyDown(window, { key: "b" });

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
  api.addLabelClip.mockResolvedValue(clipOut(0, 0, { split: "test" }));
  renderPage();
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
  fireEvent.keyDown(window, { key: "x" });
  await waitFor(() =>
    expect(api.putBallLabels).toHaveBeenCalledWith("match-ball", [
      { frame: 10, label: { state: "absent", point: null, kind: "keyframe", mark: null } },
    ]),
  );
  fireEvent.keyDown(window, { key: "ArrowLeft" });
  expect(await screen.findByText("Changed")).toBeTruthy();
  expect(api.getBallProposals).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: /^0–600/ }));
  fireEvent.keyDown(window, { key: "I", code: "KeyI", shiftKey: true });
  fireEvent.keyDown(window, { key: "O", code: "KeyO", shiftKey: true });
  await waitFor(() =>
    expect(api.addLabelClip).toHaveBeenCalledWith("match-ball", { start_frame: 0, end_frame: 0 }),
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
