// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  BallLabels,
  BallProposals,
  FrameLabelIn,
  LabelClipIn,
  LabelClipOut,
  MatchDetail,
} from "../api/client";
import { timeToFrame } from "../lib/frames";
import { ROSTER } from "../lib/testRoster";
import { BallLabelPage } from "./BallLabelPage";

const api = vi.hoisted(() => ({
  getBallLabels: vi.fn<() => Promise<BallLabels>>(),
  getBallProposals: vi.fn<(id: string, start: number, end: number) => Promise<BallProposals>>(),
  putBallLabels: vi.fn<(id: string, frames: FrameLabelIn[]) => Promise<void>>(),
  addLabelClip: vi.fn<(id: string, clip: LabelClipIn) => Promise<LabelClipOut>>(),
  deleteLabelClip: vi.fn<(id: string, startFrame: number) => Promise<void>>(),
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
  api.getBallLabels.mockResolvedValue({
    segments: [{ start_frame: 0, end_frame: 600, ball_tracked: true }],
    clips: [{ start_frame: 10, end_frame: 12, finished: false, labels: [] }],
  });
  api.getBallProposals.mockImplementation(async (_id, start, end) => ({
    start_frame: start,
    end_frame: end,
    proposals: Array.from({ length: end - start + 1 }, () => PROPOSAL),
  }));
  api.putBallLabels.mockResolvedValue();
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
      { frame: 10, label: { state: "visible", point: PROPOSAL.point } },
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
    { frame: 10, label: { state: "absent", point: null } },
  ]);

  fireEvent.keyDown(window, { key: "z", metaKey: true });

  await waitFor(() => expect(api.putBallLabels).toHaveBeenCalledTimes(2));
  expect(api.putBallLabels).toHaveBeenLastCalledWith("match-ball", [{ frame: 10, label: null }]);
  expect(screen.getByRole("button", { name: /^10–12/ }).textContent).toContain("0/3");

  fireEvent.keyDown(window, { key: "z", metaKey: true, shiftKey: true });
  await waitFor(() => expect(api.putBallLabels).toHaveBeenCalledTimes(3));
  expect(api.putBallLabels).toHaveBeenLastCalledWith("match-ball", [
    { frame: 10, label: { state: "absent", point: null } },
  ]);
});

it("marks a Label Clip with Shift+I and Shift+O and saves it", async () => {
  api.addLabelClip.mockResolvedValue({ start_frame: 0, end_frame: 3, finished: false, labels: [] });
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
  expect(api.putBallLabels).not.toHaveBeenCalled();
});

it("refuses to label a Gold Set Match", () => {
  renderPage({ ...MATCH, gold_set: true });

  expect(screen.getByRole("alert").textContent).toContain("This Match is in the Gold Set.");
  expect(document.querySelector("video")).toBeNull();
  expect(api.getBallLabels).not.toHaveBeenCalled();
});

it("refuses a Label Clip on a Play Segment whose ball isn't tracked", async () => {
  api.getBallLabels.mockResolvedValue({
    segments: [{ start_frame: 0, end_frame: 600, ball_tracked: false }],
    clips: [],
  });
  renderPage();
  const video = await openVideo();
  await screen.findByText("Track ball first");

  fireEvent.keyDown(window, { key: "I", code: "KeyI", shiftKey: true });
  fireEvent.keyDown(window, { key: "ArrowRight" });
  await waitFor(() => expect(timeToFrame(video.currentTime)).toBe(1));
  fireEvent.keyDown(window, { key: "O", code: "KeyO", shiftKey: true });

  await screen.findByText(/Track the ball on this Play Segment first/);
  expect(api.addLabelClip).not.toHaveBeenCalled();
});
