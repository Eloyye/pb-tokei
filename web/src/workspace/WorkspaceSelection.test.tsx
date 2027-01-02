// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  type BallFlightsOut,
  type BallTrackingEventsOut,
  type BallTrackingFramesOut,
  type Calibration,
  type CalibrationOut,
  type CameraMotionFramesOut,
  type CameraMotionOut,
  type CloudBatchEstimate,
  type CloudTrackEstimateIn,
  type DetectLandmarksOut,
  type Game,
  type MatchDetail,
  notifyBallModelChanged,
  type OperatorTime,
  type PlayerAnchor,
  type PlayerTrackingFramesOut,
  type PlayerTrackingOut,
  type PlaySegment,
  type ReorderTrackingIn,
  type Shot,
  type ShotPosition,
  type TeamEnd,
  type TrackCameraMotionIn,
  type TrackPlayersIn,
} from "../api/client";
import { unproject } from "../lib/calibrations";
import { timeToFrame } from "../lib/frames";
import {
  type Fact,
  inferred,
  newRally,
  newShot,
  numberShots,
  observed,
  UNKNOWN,
} from "../lib/rallyLog";
import { setComputeBackend, setShowBallOverlay, setUiScale, SETTINGS_KEY } from "../lib/settings";
import { ROSTER } from "../lib/testRoster";
import type { OperatorWorkspace as WorkspaceName } from "../lib/workspaces";
import { type OpenSettings, OpenSettingsContext } from "../shell/settings";
import { ShortcutSheet } from "../shell/ShortcutSheet";
import { Workspace } from "./Workspace";

const apiMocks = vi.hoisted(() => ({
  getPlaySegments: vi.fn<(id: string) => Promise<PlaySegment[]>>(),
  replacePlaySegments: vi.fn<(id: string, segments: PlaySegment[]) => Promise<PlaySegment[]>>(),
  getCalibrations: vi.fn<() => Promise<CalibrationOut[]>>(),
  replaceCalibrations:
    vi.fn<(id: string, view: string, calibrations: Calibration[]) => Promise<CalibrationOut[]>>(),
  detectLandmarks:
    vi.fn<
      (
        id: string,
        view: string,
        frame: number,
        hints: Record<string, { x: number; y: number }>,
      ) => Promise<DetectLandmarksOut>
    >(),
  getPlayerAnchors: vi.fn<() => Promise<PlayerAnchor[]>>(),
  replacePlayerAnchors: vi.fn<(id: string, anchors: PlayerAnchor[]) => Promise<PlayerAnchor[]>>(),
  getTeamEnds: vi.fn<() => Promise<TeamEnd[]>>(),
  replaceTeamEnds: vi.fn<(id: string, ends: TeamEnd[]) => Promise<TeamEnd[]>>(),
  getGames: vi.fn<(id: string) => Promise<Game[]>>(),
  markMatchReviewed: vi.fn<(id: string, games: Game[], rallyLog: string | null) => Promise<void>>(),
  replaceGames: vi.fn<(id: string, games: Game[]) => Promise<Game[]>>(),
  getCameraMotion: vi.fn<() => Promise<CameraMotionOut>>(),
  trackCameraMotion:
    vi.fn<(id: string, body?: Partial<TrackCameraMotionIn>) => Promise<CameraMotionOut>>(),
  cancelCameraMotion: vi.fn<(id: string, itemId: string) => Promise<CameraMotionOut>>(),
  reorderCameraMotion:
    vi.fn<(id: string, itemId: string, order: ReorderTrackingIn) => Promise<CameraMotionOut>>(),
  getCameraMotionFrames: vi.fn<() => Promise<CameraMotionFramesOut>>(),
  getPlayerTracking: vi.fn<() => Promise<PlayerTrackingOut>>(),
  getPlayerTrackingFrames: vi.fn<() => Promise<PlayerTrackingFramesOut>>(),
  getBallTrackingFrames:
    vi.fn<(id: string, start: number, end: number) => Promise<BallTrackingFramesOut>>(),
  getBallTrackingEvents: vi.fn<(id: string) => Promise<BallTrackingEventsOut>>(),
  getBallFlights: vi.fn<(id: string, startFrame: number) => Promise<BallFlightsOut>>(),
  estimateCloudPlayerTracking:
    vi.fn<
      (
        id: string,
        body?: Partial<CloudTrackEstimateIn>,
        signal?: AbortSignal,
      ) => Promise<CloudBatchEstimate>
    >(),
  trackPlayers:
    vi.fn<(id: string, options: Partial<TrackPlayersIn>) => Promise<PlayerTrackingOut>>(),
  cancelPlayerTracking: vi.fn<(id: string, itemId: string) => Promise<PlayerTrackingOut>>(),
}));

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return {
    ...actual,
    getPlaySegments: apiMocks.getPlaySegments,
    replacePlaySegments: apiMocks.replacePlaySegments,
    getCalibrations: apiMocks.getCalibrations,
    replaceCalibrations: apiMocks.replaceCalibrations,
    detectLandmarks: apiMocks.detectLandmarks,
    getPlayerAnchors: apiMocks.getPlayerAnchors,
    replacePlayerAnchors: apiMocks.replacePlayerAnchors,
    getTeamEnds: apiMocks.getTeamEnds,
    replaceTeamEnds: apiMocks.replaceTeamEnds,
    getGames: apiMocks.getGames,
    getRuleCheckFlags: async () => [],
    markMatchReviewed: apiMocks.markMatchReviewed,
    replaceGames: apiMocks.replaceGames,
    getCameraMotion: apiMocks.getCameraMotion,
    trackCameraMotion: apiMocks.trackCameraMotion,
    cancelCameraMotion: apiMocks.cancelCameraMotion,
    reorderCameraMotion: apiMocks.reorderCameraMotion,
    getCameraMotionFrames: apiMocks.getCameraMotionFrames,
    getPlayerTracking: apiMocks.getPlayerTracking,
    getPlayerTrackingFrames: apiMocks.getPlayerTrackingFrames,
    getBallTrackingFrames: apiMocks.getBallTrackingFrames,
    getBallTrackingEvents: apiMocks.getBallTrackingEvents,
    getBallFlights: apiMocks.getBallFlights,
    estimateCloudPlayerTracking: apiMocks.estimateCloudPlayerTracking,
    trackPlayers: apiMocks.trackPlayers,
    cancelPlayerTracking: apiMocks.cancelPlayerTracking,
    upsertOperatorSession: vi.fn<() => Promise<OperatorTime>>(async () => ({
      active_seconds: 0,
      calibrate_seconds: 0,
      annotate_seconds: 0,
      review_seconds: 0,
    })),
  };
});

const MATCH: MatchDetail = {
  id: "match-selection",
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
  total_rallies: 1,
  games: [],
  total_segments: 1,
  mapped_segments: 1,
  tracked_segments: 1,
  in_progress_rallies: 1,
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

const at = (x: number, y: number): ShotPosition => ({
  position: observed({ x, y }),
  settled: inferred(Math.abs(y) <= 9),
});

function sampleGames(): Game[] {
  const r1 = numberShots({
    ...newRally(1, 100),
    end_frame: 300,
    status: "in_progress",
    score: observed({ serving: 0, receiving: 0, server_number: 2 }),
    serving_team_id: observed("A"),
    server_id: observed("a1"),
    returner_id: observed("b1"),
    entries: [
      {
        ...newShot(120),
        hitter_id: observed("a1"),
        positions: {
          a1: at(-4, -20),
          a2: at(4, -20),
          b1: at(4, 20),
          b2: at(-4, 8),
        },
      },
      {
        ...newShot(180),
        hitter_id: observed("b1"),
        positions: {
          a1: at(-3, -15),
          a2: at(3, -14),
          b1: at(3, 18),
          b2: at(-3, 7),
        },
      },
    ],
  });
  return [{ number: 1, start_frame: null, end_frame: null, rallies: [r1] }];
}

function liveTrackingFrames(): PlayerTrackingFramesOut {
  // Live tracked positions at frame 120 (distinct from Shot 1's recorded (-4, -20)).
  return {
    start_frame: 120,
    end_frame: 120,
    solve: "idle",
    frames: [
      {
        frame: 120,
        near_team_id: "A",
        players: [
          {
            player_id: "a1",
            position_x: 2,
            position_y: -8,
            position_certainty: "inferred",
            zone: "frontcourt",
            settled: true,
            settled_certainty: "inferred",
            image_x: null,
            image_y: null,
            bbox: null,
            anchor_kind: null,
          },
          {
            player_id: "a2",
            position_x: -2,
            position_y: -8,
            position_certainty: "inferred",
            zone: "frontcourt",
            settled: true,
            settled_certainty: "inferred",
            image_x: null,
            image_y: null,
            bbox: null,
            anchor_kind: null,
          },
          {
            player_id: "b1",
            position_x: 1,
            position_y: 9,
            position_certainty: "inferred",
            zone: "frontcourt",
            settled: false,
            settled_certainty: "inferred",
            image_x: null,
            image_y: null,
            bbox: null,
            anchor_kind: null,
          },
          {
            player_id: "b2",
            position_x: -1,
            position_y: 9,
            position_certainty: "inferred",
            zone: "frontcourt",
            settled: false,
            settled_certainty: "inferred",
            image_x: null,
            image_y: null,
            bbox: null,
            anchor_kind: null,
          },
        ],
        detections: [],
      },
    ],
  };
}

function renderWorkspace(
  workspace: WorkspaceName,
  games = sampleGames(),
  options?: {
    resume?: boolean;
    match?: MatchDetail;
    onOpenCalibrate?: () => void;
    onOpenSettings?: OpenSettings;
  },
) {
  apiMocks.getGames.mockResolvedValue(games);
  apiMocks.replaceGames.mockImplementation(async (_id: string, next: Game[]) => next);
  apiMocks.replacePlayerAnchors.mockImplementation(
    async (_id: string, next: PlayerAnchor[]) => next,
  );
  apiMocks.replaceTeamEnds.mockImplementation(async (_id: string, next: TeamEnd[]) => next);
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <OpenSettingsContext.Provider value={options?.onOpenSettings ?? (() => {})}>
        <Workspace
          match={options?.match ?? MATCH}
          workspace={workspace}
          resume={options?.resume}
          onOpenCalibrate={options?.onOpenCalibrate ?? (() => {})}
        />
      </OpenSettingsContext.Provider>
    </QueryClientProvider>,
  );
  const video = view.container.querySelector<HTMLVideoElement>("video")!;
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
  return { ...view, video };
}

/** A Calibration as the server returns it before it can be fitted. */
function unfitted(calibration: Calibration): CalibrationOut {
  return {
    ...calibration,
    complete: false,
    image_to_court: null,
    court_to_image: null,
    lens: null,
    errors: {},
    resolved_landmarks: {},
    unmapped_landmarks: [],
    worst_error_ft: null,
    needs_attention: false,
  };
}

function renderAnnotateWorkspace(games = sampleGames()) {
  return renderWorkspace("annotate", games);
}

beforeEach(() => {
  HTMLVideoElement.prototype.requestVideoFrameCallback = () => 1;
  HTMLVideoElement.prototype.cancelVideoFrameCallback = () => {};
  apiMocks.getPlaySegments.mockResolvedValue([
    { start_frame: 0, end_frame: 600, camera_view: "main" },
  ]);
  apiMocks.replacePlaySegments.mockImplementation(async (_id, segments) => segments);
  apiMocks.getCalibrations.mockResolvedValue([]);
  apiMocks.replaceCalibrations.mockImplementation(async (_id, _view, calibrations) =>
    calibrations.map(unfitted),
  );
  apiMocks.getPlayerAnchors.mockResolvedValue([]);
  apiMocks.getTeamEnds.mockResolvedValue([]);
  const motion: CameraMotionOut = {
    status: "ready",
    progress: 100,
    total_spans: 1,
    tracked_spans: 1,
    unmapped_ranges: [],
    spans: [],
    queue: [],
    error: null,
  };
  apiMocks.getCameraMotion.mockResolvedValue(motion);
  apiMocks.trackCameraMotion.mockResolvedValue(motion);
  apiMocks.cancelCameraMotion.mockResolvedValue(motion);
  apiMocks.reorderCameraMotion.mockResolvedValue(motion);
  apiMocks.getCameraMotionFrames.mockResolvedValue({
    start_frame: 0,
    end_frame: 0,
    court_to_image: [],
    lens: [],
    unmapped: [],
  });
  apiMocks.getPlayerTracking.mockResolvedValue({
    status: "ready",
    device: "cpu",
    total_segments: 1,
    tracked_segments: 1,
    progress: 100,
    spans: [],
    queue: [],
    error: null,
    opposite_end_flip_y_ft: 2.0,
    solve: { state: "idle", solved_segments: 0, total_segments: 0, error: null },
    ball_event_spans: [],
    ball_model: "wasb-sbdt/pickleball-v1",
    ball_model_warning: null,
    ball_spans: [],
  });
  apiMocks.getPlayerTrackingFrames.mockResolvedValue(liveTrackingFrames());
  apiMocks.getBallTrackingFrames.mockResolvedValue({
    start_frame: 0,
    end_frame: 0,
    model: null,
    frames: [],
  });
  apiMocks.getBallTrackingEvents.mockResolvedValue({
    events: [],
    model: null,
    player_solve: "idle",
    ball_solve: "idle",
    event_model: null,
    learned_segments: 0,
    rule_segments: 0,
  });
  apiMocks.getBallFlights.mockImplementation(async (_id, start_frame) => ({
    start_frame,
    end_frame: start_frame,
    model: null,
    player_solve: "idle",
    frames: [],
    events: [],
  }));
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it("saves the clamped Rallies width and the active Court slot's orientation", () => {
  const original = localStorage.getItem(SETTINGS_KEY);
  localStorage.setItem(
    SETTINGS_KEY,
    JSON.stringify({
      version: 1,
      theme: "light",
      palette: "high-contrast",
      colourOverrides: { "team-a": "#123456" },
      panelSizes: { side: 380, bottom: 250, rallies: 355 },
      courtLayout: { swapped: false, orientation: { main: "horizontal", side: "horizontal" } },
    }),
  );
  const write = vi.spyOn(localStorage, "setItem");
  try {
    const initial = renderAnnotateWorkspace();
    fireEvent.keyDown(screen.getByRole("button", { name: "Resize the Rallies panel (355 px)" }), {
      key: "ArrowRight",
    });
    const gutter = screen.getByRole("button", { name: "Resize the Rallies panel (360 px)" });
    expect(write).toHaveBeenCalledOnce();
    fireEvent.keyDown(gutter, { key: "ArrowRight" });
    expect(write).toHaveBeenCalledOnce();

    const monitor = initial.container.querySelector<HTMLElement>('[data-panel="monitor"]')!;
    fireEvent.click(within(monitor).getByRole("button", { name: "Swap Court and Monitor" }));
    fireEvent.click(screen.getByRole("button", { name: "Horizontal" }));
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "null")).toEqual({
      version: 1,
      theme: "light",
      palette: "high-contrast",
      colourOverrides: { "team-a": "#123456" },
      uiScale: 100,
      collapsedCalibrateSections: [],
      panelSizes: { side: 380, bottom: 250, rallies: 360 },
      courtLayout: { swapped: true, orientation: { main: "vertical", side: "horizontal" } },
      computeBackend: "local",
      audio: { volume: 1, muted: false },
      showBallOverlay: true,
      showAcceptPreview: false,
    });
    initial.unmount();

    const { container } = renderAnnotateWorkspace();
    expect(screen.getByRole("button", { name: "Resize the Rallies panel (360 px)" })).toBeTruthy();
    expect(container.querySelector('[data-panel="court"].area-main')).toBeTruthy();
    expect(
      screen.getByRole("img", { name: "Court diagram" }).getAttribute("data-orientation"),
    ).toBe("vertical");
  } finally {
    cleanup();
    write.mockRestore();
    if (original === null) localStorage.removeItem(SETTINGS_KEY);
    else localStorage.setItem(SETTINGS_KEY, original);
  }
});

it("scales panel limits and uses rem lengths at 150% UI scale without losing base sizes", () => {
  const original = localStorage.getItem(SETTINGS_KEY);
  localStorage.setItem(
    SETTINGS_KEY,
    JSON.stringify({
      version: 1,
      uiScale: 150,
      panelSizes: { side: 380, bottom: 250, rallies: 220 },
    }),
  );
  try {
    const { container } = renderAnnotateWorkspace();
    const grid = container.querySelector<HTMLElement>(".workspace")!;
    expect(grid.style.getPropertyValue("--w-side")).toBe("23.75rem");
    expect(grid.style.getPropertyValue("--h-bottom")).toBe("15.625rem");
    expect(grid.style.getPropertyValue("--w-rallies")).toBe("13.75rem");
    const sideGutter = screen.getByRole("button", { name: "Resize the right column (570 px)" });
    const bottomGutter = screen.getByRole("button", { name: "Resize the bottom row (375 px)" });

    vi.spyOn(grid, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 0, y: 0, width: 1600, height: 900 }),
    );
    const ralliesGutter = screen.getByRole("button", {
      name: "Resize the Rallies panel (330 px)",
    });

    fireEvent.pointerDown(sideGutter, { pointerId: 10, clientX: 1030 });
    fireEvent.pointerMove(sideGutter, { pointerId: 10, clientX: 1000 });
    fireEvent.pointerUp(sideGutter, { pointerId: 10, clientX: 1000 });
    expect(screen.getByRole("button", { name: "Resize the right column (600 px)" })).toBeTruthy();
    expect(grid.style.getPropertyValue("--w-side")).toBe("25rem");
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "null").panelSizes.side).toBe(400);

    fireEvent.pointerDown(sideGutter, { pointerId: 11, clientX: 1000 });
    fireEvent.pointerMove(sideGutter, { pointerId: 11, clientX: 500 });
    fireEvent.pointerUp(sideGutter, { pointerId: 11, clientX: 500 });
    expect(screen.getByRole("button", { name: "Resize the right column (840 px)" })).toBeTruthy();
    expect(grid.style.getPropertyValue("--w-side")).toBe("35rem");
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "null").panelSizes.side).toBe(560);

    fireEvent.pointerDown(bottomGutter, { pointerId: 12, clientY: 525 });
    fireEvent.pointerMove(bottomGutter, { pointerId: 12, clientY: 510 });
    fireEvent.pointerUp(bottomGutter, { pointerId: 12, clientY: 510 });
    expect(screen.getByRole("button", { name: "Resize the bottom row (390 px)" })).toBeTruthy();
    expect(grid.style.getPropertyValue("--h-bottom")).toBe("16.25rem");
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "null").panelSizes.bottom).toBe(260);

    fireEvent.pointerDown(bottomGutter, { pointerId: 13, clientY: 510 });
    fireEvent.pointerMove(bottomGutter, { pointerId: 13, clientY: 850 });
    fireEvent.pointerUp(bottomGutter, { pointerId: 13, clientY: 850 });
    expect(screen.getByRole("button", { name: "Resize the bottom row (255 px)" })).toBeTruthy();
    expect(grid.style.getPropertyValue("--h-bottom")).toBe("10.625rem");
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "null").panelSizes.bottom).toBe(170);

    fireEvent.pointerDown(ralliesGutter, { pointerId: 1, clientX: 330 });
    fireEvent.pointerMove(ralliesGutter, { pointerId: 1, clientX: 600 });
    fireEvent.pointerUp(ralliesGutter, { pointerId: 1, clientX: 600 });
    expect(screen.getByRole("button", { name: "Resize the Rallies panel (540 px)" })).toBeTruthy();
    expect(grid.style.getPropertyValue("--w-rallies")).toBe("22.5rem");
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "null").panelSizes.rallies).toBe(360);

    fireEvent.pointerDown(ralliesGutter, { pointerId: 2, clientX: 540 });
    fireEvent.pointerMove(ralliesGutter, { pointerId: 2, clientX: 100 });
    fireEvent.pointerUp(ralliesGutter, { pointerId: 2, clientX: 100 });
    expect(screen.getByRole("button", { name: "Resize the Rallies panel (255 px)" })).toBeTruthy();
    expect(grid.style.getPropertyValue("--w-rallies")).toBe("10.625rem");
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "null").panelSizes.rallies).toBe(170);

    fireEvent.pointerDown(ralliesGutter, { pointerId: 3, clientX: 255 });
    fireEvent.pointerMove(ralliesGutter, { pointerId: 3, clientX: 525 });
    fireEvent.pointerUp(ralliesGutter, { pointerId: 3, clientX: 525 });
    expect(screen.getByRole("button", { name: "Resize the Rallies panel (525 px)" })).toBeTruthy();

    fireEvent.keyDown(ralliesGutter, { key: "ArrowRight" });
    expect(screen.getByRole("button", { name: "Resize the Rallies panel (540 px)" })).toBeTruthy();
    fireEvent.keyDown(ralliesGutter, { key: "ArrowLeft" });
    expect(screen.getByRole("button", { name: "Resize the Rallies panel (525 px)" })).toBeTruthy();
    fireEvent.keyDown(ralliesGutter, { key: "ArrowRight" });
    expect(screen.getByRole("button", { name: "Resize the Rallies panel (540 px)" })).toBeTruthy();

    act(() => setUiScale(100));
    expect(screen.getByRole("button", { name: "Resize the right column (560 px)" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Resize the bottom row (170 px)" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Resize the Rallies panel (360 px)" })).toBeTruthy();
    expect(grid.style.getPropertyValue("--w-side")).toBe("35rem");
    expect(grid.style.getPropertyValue("--h-bottom")).toBe("10.625rem");
    expect(grid.style.getPropertyValue("--w-rallies")).toBe("22.5rem");
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "null").panelSizes).toEqual({
      side: 560,
      bottom: 170,
      rallies: 360,
    });
  } finally {
    cleanup();
    if (original === null) localStorage.removeItem(SETTINGS_KEY);
    else localStorage.setItem(SETTINGS_KEY, original);
  }
});

const requests = () => apiMocks.trackPlayers.mock.calls.map(([, options]) => options);

describe("Court Player Tracking banner", () => {
  const segment = { start_frame: 0, end_frame: 600, camera_view: "main" } as const;
  const waiting = {
    ...segment,
    id: "own-item",
    match_id: MATCH.id,
    task_kind: "player_layer1",
    status: "queued",
    backend: "local",
    phase: null,
  } as const;
  const otherRunning = {
    ...waiting,
    id: "running",
    match_id: "another-match",
    task_kind: "player_layer1",
    status: "running",
  } as const;
  const otherWaiting = { ...waiting, id: "second-other", match_id: "another-match" } as const;
  const pending: PlayerTrackingOut = {
    status: "idle",
    device: "cpu",
    total_segments: 1,
    tracked_segments: 0,
    progress: 0,
    spans: [
      {
        ...segment,
        status: "pending",
        tracked: false,
        mapped: true,
        item_id: null,
        backend: null,
        phase: null,
        cancelling: false,
        error: null,
      },
    ],
    queue: [],
    error: null,
    opposite_end_flip_y_ft: 2,
    solve: { state: "idle", solved_segments: 0, total_segments: 0, error: null },
    ball_event_spans: [],
    ball_model: "wasb-sbdt/pickleball-v1",
    ball_model_warning: null,
    ball_spans: [],
  };
  const span = pending.spans[0]!;
  const nextUp: PlayerTrackingOut = {
    ...pending,
    status: "tracking",
    spans: [{ ...span, status: "queued", item_id: waiting.id, backend: "local" }],
    queue: [otherRunning, waiting],
  };

  it.each(["calibrate", "annotate", "review"] as const)(
    "offers Track now inside the right panel in %s",
    async (workspace) => {
      apiMocks.getPlayerTracking.mockResolvedValue(pending);
      apiMocks.trackPlayers.mockResolvedValue(nextUp);
      const { container } = renderWorkspace(workspace);
      const panel = within(
        container.querySelector<HTMLElement>(
          workspace === "calibrate" ? '[data-panel="calibration"]' : '[data-panel="court"]',
        )!,
      );
      expect(await panel.findByText("Players not tracked for this Play Segment")).toBeTruthy();
      fireEvent.click(panel.getByRole("button", { name: "Track now" }));
      expect(apiMocks.trackPlayers).toHaveBeenCalledWith(MATCH.id, {
        segments: [segment],
        front: true,
      });
      expect(await panel.findByText("Next up")).toBeTruthy();
    },
  );

  it.each(["annotate", "review"] as const)("opens Calibrate from %s", async (workspace) => {
    apiMocks.getPlayerTracking.mockResolvedValue({
      ...pending,
      spans: [{ ...span, mapped: false }],
    });
    const onOpenCalibrate = vi.fn<() => void>();
    renderWorkspace(workspace, [], { onOpenCalibrate });
    expect(await screen.findByText("Calibrate this Play Segment first")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open Calibrate" }));
    expect(onOpenCalibrate).toHaveBeenCalledOnce();
  });

  it("opens Landmarks from the Calibrate Players tab", async () => {
    apiMocks.getPlayerTracking.mockResolvedValue({
      ...pending,
      spans: [{ ...span, mapped: false }],
    });
    renderWorkspace("calibrate");
    fireEvent.click(screen.getByRole("tab", { name: "Players" }));
    fireEvent.click(await screen.findByRole("button", { name: "Open Calibrate" }));
    expect(screen.getByRole("tab", { name: "Landmarks", selected: true })).toBeTruthy();
  });

  it("shows the server-wide waiting position and can promote or cancel the same item", async () => {
    apiMocks.getPlayerTracking.mockResolvedValue({
      ...nextUp,
      queue: [otherRunning, otherWaiting, { ...otherWaiting, id: "third-other" }, waiting],
    });
    apiMocks.trackPlayers.mockResolvedValue(nextUp);
    apiMocks.cancelPlayerTracking.mockResolvedValue({
      ...pending,
      spans: [{ ...span, status: "cancelled", item_id: waiting.id }],
    });
    renderWorkspace("annotate");
    expect(await screen.findByText("Queued (3rd)")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Track now" }));
    expect(apiMocks.trackPlayers).toHaveBeenCalledWith(MATCH.id, {
      segments: [segment],
      front: true,
    });
    expect(await screen.findByText("Next up")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(apiMocks.cancelPlayerTracking).toHaveBeenCalledWith(MATCH.id, waiting.id);
    expect(await screen.findByText("Players not tracked for this Play Segment")).toBeTruthy();
  });

  it("shows progress and cancels a running item", async () => {
    const running: PlayerTrackingOut = {
      ...nextUp,
      progress: 42.3,
      spans: [{ ...span, status: "running", item_id: waiting.id }],
      queue: [{ ...waiting, status: "running" }],
    };
    apiMocks.getPlayerTracking.mockResolvedValue(running);
    apiMocks.cancelPlayerTracking.mockResolvedValue({
      ...running,
      spans: [{ ...span, status: "running", item_id: waiting.id, cancelling: true }],
    });
    renderWorkspace("review");
    expect(await screen.findByText("Tracking 42%")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(apiMocks.cancelPlayerTracking).toHaveBeenCalledWith(MATCH.id, waiting.id);
    expect(await screen.findByText("Cancelling…")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it.each([
    { action: "Track now", status: pending, request: apiMocks.trackPlayers },
    { action: "Cancel", status: nextUp, request: apiMocks.cancelPlayerTracking },
  ])("keeps a $action error on the affected Play Segment", async ({ action, status, request }) => {
    const first = { ...segment, end_frame: 0 };
    const second = { ...segment, start_frame: 1 };
    apiMocks.getPlaySegments.mockResolvedValue([first, second]);
    apiMocks.getPlayerTracking.mockResolvedValue({
      ...status,
      total_segments: 2,
      spans: [
        { ...status.spans[0]!, ...first },
        { ...span, ...second },
      ],
    });
    request.mockRejectedValueOnce(new Error("Could not update this Play Segment"));
    renderWorkspace("annotate", []);
    fireEvent.click(await screen.findByRole("button", { name: action }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not update this Play Segment",
    );

    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(await screen.findByRole("button", { name: "Track now" })).toBeTruthy();
    expect(screen.queryByText("Could not update this Play Segment")).toBeNull();

    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not update this Play Segment",
    );
  });

  it("shows the error once in the queue on Calibrate's Players tab", async () => {
    apiMocks.getPlayerTracking.mockResolvedValue(pending);
    apiMocks.trackPlayers.mockRejectedValueOnce(new Error("Could not queue this Play Segment"));
    renderWorkspace("calibrate", []);
    fireEvent.click(screen.getByRole("tab", { name: "Players" }));
    fireEvent.click(await screen.findByRole("button", { name: "Track now" }));

    const queue = screen.getByRole("region", { name: "Player Tracking" });
    expect(await within(queue).findByText("Could not queue this Play Segment")).toBeTruthy();
    expect(screen.getAllByText("Could not queue this Play Segment")).toHaveLength(1);
  });

  it("shows Not live play without an action outside Play Segments", async () => {
    const nextSegment = { ...segment, start_frame: 1 };
    apiMocks.getPlaySegments.mockResolvedValue([nextSegment]);
    apiMocks.getPlayerTracking.mockResolvedValue({
      ...pending,
      spans: [{ ...span, ...nextSegment }],
    });
    const { container } = renderWorkspace("annotate");
    const banner = within(
      (await screen.findByText("Not live play")).closest<HTMLElement>(".court-tracking-banner")!,
    );
    expect(banner.queryByRole("button")).toBeNull();
    expect(container.querySelector('[data-panel="court"] .court-tracking-banner')).toBeTruthy();

    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(await screen.findByRole("button", { name: "Track now" })).toBeTruthy();
    expect(screen.queryByText("Not live play")).toBeNull();
  });

  it("removes the banner on completion and renders live Players in Review", async () => {
    apiMocks.getPlayerTracking.mockResolvedValue(nextUp);
    apiMocks.getCameraMotion.mockResolvedValue({
      status: "idle",
      progress: 0,
      total_spans: 1,
      tracked_spans: 0,
      unmapped_ranges: [],
      spans: [],
      queue: [],
      error: null,
    });
    const frames = liveTrackingFrames();
    apiMocks.getPlayerTrackingFrames.mockResolvedValue({
      start_frame: 0,
      end_frame: 0,
      solve: "idle",
      frames: [{ ...frames.frames[0]!, frame: 0 }],
    });
    const { container } = renderWorkspace("review");
    expect(await screen.findByText("Next up")).toBeTruthy();
    apiMocks.getPlayerTracking.mockResolvedValue({
      ...pending,
      status: "ready",
      progress: 100,
      tracked_segments: 1,
      spans: [{ ...span, status: "done", tracked: true }],
    });
    const court = container.querySelector<HTMLElement>('[data-panel="court"]')!;
    await waitFor(() => expect(court.querySelector(".court-tracking-banner")).toBeNull(), {
      timeout: 2500,
    });
    await waitFor(() =>
      expect(court.querySelectorAll('[data-certainty="inferred"]')).toHaveLength(4),
    );
    expect(apiMocks.getCameraMotion).toHaveBeenCalledWith(MATCH.id);
    expect(apiMocks.trackCameraMotion).not.toHaveBeenCalled();
  });

  describe("with a ball to track", () => {
    const { mapped: _mapped, ...ballSpan } = span;
    const untracked: PlayerTrackingOut = { ...pending, ball_spans: [ballSpan] };
    const players = { segments: [segment], front: true };
    const ball = { ...players, task_kind: "ball" };
    const running = { ...span, status: "running", item_id: "p", backend: "local" } as const;
    beforeEach(() => apiMocks.getPlayerTracking.mockResolvedValue(untracked));

    it("queues the Players, then the ball, with one Track now", async () => {
      apiMocks.trackPlayers.mockResolvedValue({ ...untracked, spans: [running] });
      renderWorkspace("annotate");
      await screen.findByText("Players and ball not tracked for this Play Segment");
      fireEvent.click(screen.getByRole("button", { name: "Track now" }));
      await waitFor(() => expect(requests()).toEqual([players, ball]));
      expect(await screen.findByText("Players: Tracking 0% · Ball: Not tracked")).toBeTruthy();
    });

    it("keeps waiting Players ahead of the ball", async () => {
      apiMocks.trackPlayers.mockResolvedValue({ ...nextUp, ball_spans: [ballSpan] });
      renderWorkspace("annotate");
      fireEvent.click(await screen.findByRole("button", { name: "Track now" }));
      await waitFor(() => expect(requests()).toEqual([players, ball, players]));
    });

    it("stops and shows the error when the Players can't be queued", async () => {
      apiMocks.trackPlayers.mockRejectedValue(new Error("Tracking queue is closed"));
      renderWorkspace("annotate");
      fireEvent.click(await screen.findByRole("button", { name: "Track now" }));
      expect((await screen.findByRole("alert")).textContent).toBe("Tracking queue is closed");
      expect(requests()).toEqual([players]);
    });

    it("cancels both, the waiting ball before the running Players", async () => {
      apiMocks.getPlayerTracking.mockResolvedValue({
        ...untracked,
        status: "tracking",
        spans: [running],
        ball_spans: [{ ...ballSpan, status: "queued", item_id: "b", backend: "local" }],
      });
      apiMocks.cancelPlayerTracking.mockResolvedValue(untracked);
      const { container } = renderWorkspace("annotate");
      const court = within(container.querySelector<HTMLElement>('[data-panel="court"]')!);
      fireEvent.click(await court.findByRole("button", { name: "Cancel" }));
      await court.findByText("Players and ball not tracked for this Play Segment");
      expect(apiMocks.cancelPlayerTracking.mock.calls.map(([, id]) => id)).toEqual(["b", "p"]);
    });

    it("asks only for the ball once the Players are tracked, and keeps the anchoring hint", async () => {
      apiMocks.getPlayerTracking.mockResolvedValue({
        ...untracked,
        status: "ready",
        tracked_segments: 1,
        spans: [{ ...span, status: "done", tracked: true }],
      });
      renderWorkspace("annotate", []);
      expect(await screen.findByText("Ball not tracked for this Play Segment")).toBeTruthy();
      expect(screen.getByText(/^Anchor Players in Calibrate/)).toBeTruthy();
    });

    it("queues the Players and the ball in the Sideline View too", async () => {
      const sideline = { ...segment, camera_view: "sideline" } as const;
      apiMocks.getPlaySegments.mockResolvedValue([sideline]);
      apiMocks.getPlayerTracking.mockResolvedValue({
        ...untracked,
        spans: [{ ...span, ...sideline }],
        ball_spans: [{ ...ballSpan, ...sideline }],
      });
      apiMocks.trackPlayers.mockResolvedValue(untracked);
      renderWorkspace("annotate");
      await screen.findByText("Players and ball not tracked for this Play Segment");
      fireEvent.click(screen.getByRole("button", { name: "Track now" }));
      await waitFor(() =>
        expect(requests()).toEqual([
          { ...players, segments: [sideline] },
          { ...ball, segments: [sideline] },
        ]),
      );
    });
  });

  it("draws the ball at the playhead on the Court, whether or not the Monitor shows it", async () => {
    const tracked = { ...span, status: "done", tracked: true } as const;
    apiMocks.getPlayerTracking.mockResolvedValue({
      ...pending,
      status: "ready",
      tracked_segments: 1,
      spans: [tracked],
      ball_spans: [tracked],
    });
    apiMocks.getBallFlights.mockResolvedValue({
      start_frame: 0,
      end_frame: 600,
      model: "m",
      player_solve: "idle",
      frames: [
        { frame: 0, x: 5, y: -10, height: 4, error_ft: 0.5 },
        { frame: 1, x: 5, y: -9, height: 4.2, error_ft: 0.5 },
      ],
      events: [],
    });
    act(() => setShowBallOverlay(false));
    try {
      renderWorkspace("annotate", []);
      expect(await screen.findByLabelText("Ball 4.0 ft up · ±0.5 ft (5.0, -10.0 ft)")).toBeTruthy();
      fireEvent.keyDown(window, { key: "ArrowRight" });
      expect(await screen.findByLabelText("Ball 4.2 ft up · ±0.5 ft (5.0, -9.0 ft)")).toBeTruthy();
      fireEvent.keyDown(window, { key: "ArrowRight" });
      await waitFor(() => expect(screen.queryByLabelText(/^Ball \d/)).toBeNull());
      expect(apiMocks.getBallFlights).toHaveBeenCalledOnce();
      expect(apiMocks.getBallFlights.mock.calls[0]!.slice(0, 2)).toEqual([MATCH.id, 0]);
    } finally {
      act(() => setShowBallOverlay(true));
      localStorage.clear();
    }
  });

  it("offers anchoring guidance when a tracked Play Segment has no known positions", async () => {
    apiMocks.getPlayerTracking.mockResolvedValue({
      ...pending,
      status: "ready",
      progress: 100,
      tracked_segments: 1,
      spans: [{ ...span, status: "done", tracked: true }],
    });
    const { container } = renderWorkspace("annotate", []);
    await waitFor(() => expect(apiMocks.getPlayerTrackingFrames).toHaveBeenCalled());
    expect(container.querySelector(".court-tracking-banner")).toBeNull();
    expect(
      await screen.findByText(
        "Anchor Players in Calibrate → Players, or drag a dot onto the court",
      ),
    ).toBeTruthy();
  });
});

it("opens Annotate on the first unfinished Rally at its start frame", async () => {
  const games: Game[] = [
    {
      number: 1,
      start_frame: null,
      end_frame: null,
      rallies: [{ ...newRally(1, 100), status: "done" }],
    },
    {
      number: 2,
      start_frame: null,
      end_frame: null,
      rallies: [
        { ...newRally(1, 400), status: "empty", entries: [newShot(410)] },
        { ...newRally(2, 500), status: "in_progress" },
      ],
    },
  ];
  const { video } = renderWorkspace("annotate", games, { resume: true });
  await waitFor(() => expect(video.currentTime).toBeCloseTo((400 + 0.5) / 60, 5));
  expect(screen.getByText("R1 400–…")).toBeTruthy();
});

it("selects an unfinished Unseen Rally on resume without seeking", async () => {
  const games: Game[] = [
    {
      number: 1,
      start_frame: null,
      end_frame: null,
      rallies: [{ ...newRally(1, 100), status: "done" }, newRally(2), newRally(3, 400)],
    },
  ];
  const { video } = renderWorkspace("annotate", games, { resume: true });
  expect(await screen.findByTitle(/Unseen · click to deselect/)).toBeTruthy();
  expect(timeToFrame(video.currentTime)).toBe(0);
});

it.each([
  { resume: false, status: "in_progress" },
  { resume: true, status: "done" },
] as const)(
  "leaves the playhead alone for $status with resume=$resume",
  async ({ resume, status }) => {
    const games: Game[] = [
      {
        number: 1,
        start_frame: null,
        end_frame: null,
        rallies: [{ ...newRally(1, 100), end_frame: 300, status }],
      },
    ];
    const { container, video } = renderWorkspace("annotate", games, { resume });
    await screen.findByTitle(/^Game 1 Rally 1: frames 100–300 \(/);
    await act(async () => new Promise<void>((done) => requestAnimationFrame(() => done())));
    expect(container.querySelector(".r-row.on")).toBeNull();
    expect(timeToFrame(video.currentTime)).toBe(0);
  },
);

it("confirms the saved Rallies from the Assisted Review workspace", async () => {
  const games: Game[] = [
    {
      number: 1,
      start_frame: null,
      end_frame: null,
      rallies: [{ ...newRally(1, 100), status: "done" }],
    },
  ];
  apiMocks.markMatchReviewed.mockResolvedValue(undefined);
  renderWorkspace("review", games, { match: { ...MATCH, annotation_mode: "assisted" } });
  const confirm = screen.getByRole<HTMLButtonElement>("button", { name: "Mark Match reviewed" });
  await waitFor(() => expect(confirm.disabled).toBe(false));
  fireEvent.click(confirm);
  await waitFor(() =>
    expect(apiMocks.markMatchReviewed).toHaveBeenCalledWith(MATCH.id, games, null),
  );
});

describe("Workspace Timeline paging", () => {
  it("keeps playing and resumes paging on the next frame after a middle drag", async () => {
    let frameCallback: VideoFrameRequestCallback | null = null;
    HTMLVideoElement.prototype.requestVideoFrameCallback = (callback) => {
      frameCallback = callback;
      return 1;
    };
    const { container, video } = renderAnnotateWorkspace();
    await screen.findByTitle(/^Game 1 Rally 1: frames 100–300 \(/);
    const ruler = container.querySelector<HTMLElement>(".ruler")!;
    const overviewWindow = container.querySelector<HTMLElement>(".overview-window")!;
    const timecode = container.querySelector(".timeline-timecode")!;
    vi.spyOn(ruler, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ width: 600 }));

    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    Object.defineProperty(video, "paused", { value: false, configurable: true });
    fireEvent(video, new Event("play"));
    const pause = vi.spyOn(video, "pause");
    const emitFrame = (frame: number) =>
      act(() => frameCallback?.(0, { mediaTime: frame / 60 } as VideoFrameCallbackMetadata));

    fireEvent.pointerDown(ruler, { pointerId: 1, button: 1, buttons: 4, clientX: 300 });
    emitFrame(810);
    expect(overviewWindow.style.left).toBe("0%");

    fireEvent.pointerMove(ruler, { pointerId: 1, buttons: 4, clientX: 240 });
    expect(Number.parseFloat(overviewWindow.style.left)).toBeCloseTo((80 / 1200) * 100);
    const panned = overviewWindow.style.left;
    emitFrame(900);
    expect(timecode.textContent).toBe("00:00:15:00");
    expect(overviewWindow.style.left).toBe(panned);

    fireEvent.pointerUp(ruler, { pointerId: 1, button: 1, clientX: 240 });
    expect(overviewWindow.style.left).toBe(panned);
    emitFrame(960);
    expect(Number.parseFloat(overviewWindow.style.left)).toBeCloseTo((400 / 1200) * 100);
    expect(pause).not.toHaveBeenCalled();
  });
});

describe("Workspace Shot chip editing", () => {
  it("records the selected Shot’s bounce at the playhead and cycles each timing independently", async () => {
    const { container } = renderAnnotateWorkspace();
    const list = within(container.querySelector<HTMLElement>(".rally-list")!);
    fireEvent.click(await list.findByRole("button", { name: /R1/ }));
    const button = screen.getByRole("button", { name: "Set bounce here" });
    fireEvent.click(button);
    expect(screen.getByText("Bounce must be after contact at frame 120")).toBeTruthy();
    expect(apiMocks.replaceGames).not.toHaveBeenCalled();

    const expectSaved = (contact: Fact<number>, bounce: Fact<number>) =>
      waitFor(() => {
        const saved = apiMocks.replaceGames.mock.lastCall?.[1][0]?.rallies[0]?.entries[0];
        expect(saved).toMatchObject({
          contact_frame: contact,
          bounce_frame: bounce,
          landing: UNKNOWN,
        });
      });
    fireEvent.keyDown(window, { key: "ArrowRight" });
    fireEvent.click(button);
    await expectSaved(observed(120), observed(121));
    fireEvent.keyDown(window, { key: "ArrowRight" });
    fireEvent.keyDown(window, { key: "B", code: "KeyB", shiftKey: true });
    await expectSaved(observed(120), observed(122));
    fireEvent.keyDown(window, { key: "c" });
    await expectSaved(observed(120), inferred(122));
    fireEvent.keyDown(window, { key: "c" });
    await expectSaved(observed(120), UNKNOWN);
    fireEvent.keyDown(window, { key: "z", metaKey: true });
    await expectSaved(observed(120), inferred(122));
    fireEvent.click(screen.getByRole("button", { name: "Contact frame" }));
    fireEvent.keyDown(window, { key: "c" });
    await expectSaved(inferred(120), inferred(122));
    fireEvent.keyDown(window, { key: "c" });
    await expectSaved(UNKNOWN, inferred(122));
    expect(screen.getByRole("button", { name: "Set contact here" })).toBeTruthy();
  });

  it.each([
    ["Erne", "Erne E", "erne"],
    ["Net Cord", "Net Cord", "net_cord"],
  ] as const)("undoes each %s click independently", async (label, name, field) => {
    const games = sampleGames();
    renderAnnotateWorkspace(games);
    const pin = await screen.findByRole("button", { name: "Shot 1 at frame 120" });
    fireEvent.pointerDown(pin, { pointerId: 1, clientX: 120 });
    fireEvent.pointerUp(pin, { pointerId: 1, clientX: 120 });
    const group = within(screen.getByRole("radiogroup", { name: label }));
    const chip = group.getByRole("radio", { name, checked: false });
    const expectSaved = (fact: Fact<boolean>) =>
      waitFor(() => {
        const saved = apiMocks.replaceGames.mock.lastCall?.[1][0]?.rallies[0]?.entries[0];
        expect(saved).toMatchObject({ [field]: fact });
        expect(chip.getAttribute("aria-checked")).toBe(String(fact.value === true));
      });

    fireEvent.click(chip);
    await expectSaved(observed(true));
    fireEvent.click(chip);
    await expectSaved(UNKNOWN);

    fireEvent.keyDown(window, { key: "z", metaKey: true });
    await expectSaved(observed(true));
    fireEvent.keyDown(window, { key: "z", metaKey: true });
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenLastCalledWith(MATCH.id, games));
    expect(chip.getAttribute("aria-checked")).toBe("false");
    fireEvent.keyDown(window, { key: "z", metaKey: true });
    expect(screen.getByText("Nothing to undo")).toBeTruthy();
  });

  it("records the four new Error Kinds with chips and keys and undoes each key edit", async () => {
    const games = sampleGames();
    renderAnnotateWorkspace(games);
    const pin = await screen.findByRole("button", { name: "Shot 1 at frame 120" });
    fireEvent.pointerDown(pin, { pointerId: 1, clientX: 120 });
    fireEvent.pointerUp(pin, { pointerId: 1, clientX: 120 });
    const group = within(screen.getByRole("radiogroup", { name: "Error" }));
    const faults = [
      ["Touch 6", "net_touch"],
      ["Plane 7", "net_plane"],
      ["Serve 8", "service_fault"],
      ["Two-bounce 9", "two_bounce"],
    ] as const;
    const expectSaved = (kind: string | null, selectedChip?: string) =>
      waitFor(() => {
        const saved = apiMocks.replaceGames.mock.lastCall?.[1][0]?.rallies[0]?.entries[0];
        expect(saved).toMatchObject({ error: kind === null ? null : { kind: observed(kind) } });
        const checked = group.queryByRole("radio", { name: selectedChip, checked: true });
        expect(checked !== null).toBe(selectedChip !== undefined);
      });

    for (const [name, kind] of faults) {
      fireEvent.click(group.getByRole("radio", { name }));
      await expectSaved(kind, name);
      fireEvent.keyDown(window, { key: "z", metaKey: true });
      await expectSaved(null);
      fireEvent.keyDown(window, { key: name.at(-1) });
      await expectSaved(kind, name);
      fireEvent.keyDown(window, { key: "0" });
      await expectSaved(null);
      fireEvent.keyDown(window, { key: "z", metaKey: true });
      await expectSaved(kind, name);
      fireEvent.keyDown(window, { key: "z", metaKey: true });
      await expectSaved(null);
    }
    fireEvent.keyDown(window, { key: "z", metaKey: true });
    expect(screen.getByText("Nothing to undo")).toBeTruthy();
  });

  it("keeps Tab, C and E working while a Shot chip has focus", async () => {
    const { container } = renderAnnotateWorkspace();
    const list = within(container.querySelector<HTMLElement>(".rally-list")!);
    fireEvent.click(await list.findByRole("button", { name: /R1/ }));
    const group = within(screen.getByRole("radiogroup", { name: "Erne" }));
    const chip = group.getByRole("radio", { name: "Erne E" });
    fireEvent.click(chip);
    chip.focus();

    fireEvent.keyDown(chip, { key: "Tab" });
    expect(screen.getByRole("button", { name: "ATP", pressed: true })).toBeTruthy();
    fireEvent.keyDown(chip, { key: "Tab", shiftKey: true });
    expect(screen.getByRole("button", { name: "Erne", pressed: true })).toBeTruthy();

    fireEvent.keyDown(chip, { key: "c" });
    expect(chip.classList.contains("cert-inferred")).toBe(true);
    fireEvent.keyDown(chip, { key: "e" });
    expect(chip.getAttribute("aria-checked")).toBe("false");
    expect(chip.closest(".insp-row")?.querySelector(".cert-observed")?.textContent).toBe("No");
  });

  it("A accepts the Inferred Server as Observed in one undo step, but not from a text input or the Score picker", async () => {
    const games = sampleGames();
    const score = { serving: 0, receiving: 0, server_number: 2 } as const;
    games[0]!.rallies[0] = {
      ...games[0]!.rallies[0]!,
      score: inferred(score),
      server_id: inferred("a1"),
    };
    const { container } = renderAnnotateWorkspace(games);
    const list = within(container.querySelector<HTMLElement>(".rally-list")!);
    fireEvent.click(await list.findByRole("button", { name: /R1/ }));
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Server" }));
    const savedRally = () => apiMocks.replaceGames.mock.lastCall?.[1][0]?.rallies[0];

    fireEvent.keyDown(window, { key: "a" });
    await waitFor(() => expect(savedRally()?.server_id).toEqual(observed("a1")));
    const saves = apiMocks.replaceGames.mock.calls.length;
    fireEvent.keyDown(window, { key: "a" });
    expect(screen.getByText("Nothing to accept: the field is observed")).toBeTruthy();
    fireEvent.keyDown(window, { key: "z", metaKey: true });
    await waitFor(() => expect(savedRally()?.server_id).toEqual(inferred("a1")));
    expect(apiMocks.replaceGames.mock.calls.length).toBe(saves + 1);

    const input = document.createElement("input");
    container.append(input);
    input.focus();
    fireEvent.keyDown(input, { key: "a" });
    input.remove();
    expect(screen.getByRole("button", { name: "Server", pressed: true })).toBeTruthy();
    expect(apiMocks.replaceGames.mock.calls.length).toBe(saves + 1);

    fireEvent.keyDown(window, { key: "S", code: "KeyS", shiftKey: true });
    const slot = await screen.findByRole("textbox", { name: /serving/i });
    expect(screen.getByRole("button", { name: "Score called", pressed: true })).toBeTruthy();
    fireEvent.keyDown(slot, { key: "a" });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(apiMocks.replaceGames.mock.calls.length).toBe(saves + 1);
    expect(savedRally()?.score).toEqual(inferred(score));
  });

  it("A accepts the Inferred hitter at the Shot tab's field cursor", async () => {
    const games = sampleGames();
    const rally = games[0]!.rallies[0]!;
    const [first, ...rest] = rally.entries;
    games[0]!.rallies[0] = {
      ...rally,
      entries: [{ ...(first as Shot), hitter_id: inferred("a1") }, ...rest],
    };
    const { container } = renderAnnotateWorkspace(games);
    const list = within(container.querySelector<HTMLElement>(".rally-list")!);
    fireEvent.click(await list.findByRole("button", { name: /R1/ }));
    fireEvent.click(screen.getByRole("button", { name: "Hitter" }));
    expect(screen.getByRole("button", { name: "Hitter", pressed: true })).toBeTruthy();

    fireEvent.keyDown(window, { key: "a" });
    await waitFor(() =>
      expect(apiMocks.replaceGames.mock.lastCall?.[1][0]?.rallies[0]?.entries[0]).toMatchObject({
        hitter_id: observed("a1"),
      }),
    );
  });
});

describe("Workspace Shot and Rally deselection", () => {
  it("switches Court back to live tracked positions and Live header when deselecting a Shot", async () => {
    const { container } = renderAnnotateWorkspace();
    const rallyList = container.querySelector<HTMLElement>(".rally-list")!;
    const rallyRow = await within(rallyList).findByRole("button", { name: /R1/ });

    // Select Rally 1 (selects Shot 1 at contact frame 120).
    fireEvent.click(rallyRow);
    await waitFor(() =>
      expect(container.querySelector(".court-mode")?.textContent).toBe(
        "Shot 1 · contact 00:00:02:00",
      ),
    );
    // Shot 1 has a1 recorded at (-4, -20) -> SVG translate(-40, 200).
    expect(container.querySelector('[data-player-id="a1"]')?.getAttribute("transform")).toBe(
      "translate(-40, 200)",
    );

    // Clicking the Live button deselects the Shot, keeps the Rally, switches Inspector to Rally tab,
    // and renders live Player Tracking at frame 120: a1 at (2, -8) -> translate(20, 80).
    fireEvent.click(screen.getByRole("button", { name: "Live" }));
    await waitFor(() => {
      expect(container.querySelector(".court-mode")?.textContent).toBe("Live · 00:00:02:00");
      expect(container.querySelector('[data-player-id="a1"]')?.getAttribute("transform")).toBe(
        "translate(20, 80)",
      );
    });
    expect(screen.queryByRole("button", { name: "Live" })).toBeNull();
    expect(screen.getByRole("tab", { name: "Rally" }).getAttribute("aria-selected")).toBe("true");
    expect(rallyRow.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("Shot deselected: Court shows live tracking (Esc)")).toBeTruthy();

    // Selecting Shot 1 again and deselecting via its pin shows the shorter hint on repeat.
    const pin1 = screen.getByRole("button", { name: "Shot 1 at frame 120" });
    fireEvent.pointerDown(pin1, { pointerId: 1, clientX: 120 });
    fireEvent.pointerUp(pin1, { pointerId: 1, clientX: 120 });
    expect(container.querySelector(".court-mode")?.textContent).toBe(
      "Shot 1 · contact 00:00:02:00",
    );

    fireEvent.pointerDown(pin1, { pointerId: 2, clientX: 120 });
    fireEvent.pointerUp(pin1, { pointerId: 2, clientX: 120 });
    expect(container.querySelector(".court-mode")?.textContent).toBe("Live · 00:00:02:00");
    expect(screen.getByText("Shot deselected")).toBeTruthy();
  });

  it("Esc closes the Score editor first, then steps from Shot to Rally to nothing", async () => {
    const { container } = renderAnnotateWorkspace();
    const rallyList = container.querySelector<HTMLElement>(".rally-list")!;
    const rallyRow = await within(rallyList).findByRole("button", { name: /R1/ });
    fireEvent.click(rallyRow);
    expect(container.querySelector(".court-mode")?.textContent).toBe(
      "Shot 1 · contact 00:00:02:00",
    );

    // Esc in the inline Score editor preserves Shot selection.
    fireEvent.keyDown(window, { key: "S", code: "KeyS", shiftKey: true });
    const score = screen.getByRole("textbox", { name: "Serving score" });
    expect(document.activeElement).toBe(score);
    fireEvent.keyDown(score, { key: "Escape" });
    expect(screen.queryByRole("group", { name: "Score called" })).toBeNull();
    expect(container.querySelector(".court-mode")?.textContent).toBe(
      "Shot 1 · contact 00:00:02:00",
    );

    // First Esc with no editor open deselects the Shot and switches to the Rally tab.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(container.querySelector(".court-mode")?.textContent).toBe("Live · 00:00:02:00");
    expect(screen.getByRole("tab", { name: "Rally" }).getAttribute("aria-selected")).toBe("true");
    expect(rallyRow.getAttribute("aria-pressed")).toBe("true");

    // Second Esc deselects the Rally.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(rallyRow.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText("Rally deselected")).toBeTruthy();
    expect(screen.getByText(/No Rally selected/)).toBeTruthy();
  });

  it("keeps digits and Enter in the Score picker away from the Error keys and Mark Done", async () => {
    const games = sampleGames();
    games[0]!.rallies[0]!.score = inferred({ serving: 0, receiving: 0, server_number: 2 });
    const { container } = renderAnnotateWorkspace(games);
    const list = within(container.querySelector<HTMLElement>(".rally-list")!);
    fireEvent.click(await list.findByRole("button", { name: /R1/ }));

    // Shift+S then Enter records the Inferred score as Observed, and the Rally stays In progress.
    fireEvent.keyDown(window, { key: "S", code: "KeyS", shiftKey: true });
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalledTimes(1));
    let saved = apiMocks.replaceGames.mock.lastCall![1][0]!.rallies[0]!;
    expect(saved.score).toEqual(observed({ serving: 0, receiving: 0, server_number: 2 }));
    expect(saved.status).toBe("in_progress");

    fireEvent.keyDown(window, { key: "S", code: "KeyS", shiftKey: true });
    for (const key of ["1", "-", "2", "-", "1"])
      fireEvent.keyDown(document.activeElement!, { key });
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalledTimes(2));
    saved = apiMocks.replaceGames.mock.lastCall![1][0]!.rallies[0]!;
    expect(saved.score).toEqual(observed({ serving: 1, receiving: 2, server_number: 1 }));
    expect(saved.entries.map((entry) => (entry.type === "shot" ? entry.error : null))).toEqual(
      games[0]!.rallies[0]!.entries.map((entry) => (entry.type === "shot" ? entry.error : null)),
    );
  });

  it("Tabs through the inline Rally editors and undoes each chip click separately", async () => {
    const games = sampleGames();
    const { container } = renderAnnotateWorkspace(games);
    const list = within(container.querySelector<HTMLElement>(".rally-list")!);
    fireEvent.click(await list.findByRole("button", { name: /R1/ }));

    fireEvent.keyDown(window, { key: "S", code: "KeyS", shiftKey: true });
    const score = screen.getByRole("textbox", { name: "Serving score" });
    expect(document.activeElement).toBe(score);
    fireEvent.change(score, { target: { value: "4-2-1" } });
    fireEvent.keyDown(score, { key: "Tab" });
    const serving = screen.getByRole("radiogroup", { name: "Serving Team" });
    expect(serving.contains(document.activeElement)).toBe(true);
    expect(screen.queryByRole("group", { name: "Score called" })).toBeNull();
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalledTimes(1));
    const afterScore = apiMocks.replaceGames.mock.lastCall![1];
    expect(afterScore[0]!.rallies[0]!.score).toEqual(
      observed({ serving: 4, receiving: 2, server_number: 1 }),
    );

    const team = within(serving).getByRole("radio", { name: "Lee / Kim" });
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(document.activeElement).toBe(team);

    for (const name of ["Server", "Returner", "Winner in play", "Scoreboard"]) {
      fireEvent.keyDown(document.activeElement!, { key: "Tab" });
      expect(screen.getByRole("radiogroup", { name }).contains(document.activeElement)).toBe(true);
    }
    fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey: true });
    expect(
      screen.getByRole("radiogroup", { name: "Winner in play" }).contains(document.activeElement),
    ).toBe(true);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Winner" }));

    team.focus();
    fireEvent.click(team, { detail: 1 });
    expect(document.activeElement).toBe(document.body);
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalledTimes(2));
    const afterTeam = apiMocks.replaceGames.mock.lastCall![1];
    expect(afterTeam[0]!.rallies[0]!.serving_team_id).toEqual(observed("B"));

    const call = within(screen.getByRole("radiogroup", { name: "Referee Call" })).getByRole(
      "radio",
      {
        name: "Side out ⇧X",
      },
    );
    call.focus();
    fireEvent.click(call, { detail: 1 });
    expect(document.activeElement).toBe(document.body);
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalledTimes(3));
    expect(apiMocks.replaceGames.mock.lastCall![1][0]!.rallies[0]!.referee_call).toEqual(
      observed("side_out"),
    );

    for (const expected of [afterTeam, afterScore, games]) {
      fireEvent.keyDown(document.activeElement!, { key: "z", metaKey: true });
      await waitFor(() =>
        expect(apiMocks.replaceGames).toHaveBeenLastCalledWith(MATCH.id, expected),
      );
    }
  });

  it("toggles Challenge with Shift+C and undoes the Clear, Ruling and creation separately", async () => {
    const games = sampleGames();
    const { container } = renderAnnotateWorkspace(games);
    const list = within(container.querySelector<HTMLElement>(".rally-list")!);
    fireEvent.click(await list.findByRole("button", { name: /R1/ }));
    const toggle = () => fireEvent.keyDown(container, { key: "C", code: "KeyC", shiftKey: true });
    const undo = () => fireEvent.keyDown(container, { key: "z", metaKey: true });
    const saves = apiMocks.replaceGames.mock.calls;
    const latest = () => saves.at(-1)?.[1][0]?.rallies[0]?.challenge;

    toggle();
    const trigger = screen.getByRole("button", { name: "Challenge", expanded: true });
    expect(document.activeElement).toBe(trigger);
    const emptyChallenge = {
      challenger_id: { value: null, certainty: "unknown" },
      original_call: { value: null, certainty: "unknown" },
      ruling: { value: null, certainty: "unknown" },
    };
    await waitFor(() => expect(latest()).toEqual(emptyChallenge));
    toggle();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("Unknown · call Unknown · ruling Unknown")).toBeTruthy();
    expect(saves).toHaveLength(1);
    toggle();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(
      within(screen.getByRole("radiogroup", { name: "Ruling" })).getByRole("radio", {
        name: "Upheld",
      }),
    );
    await waitFor(() => expect(latest()?.ruling).toEqual(observed("upheld")));
    fireEvent.click(screen.getByRole("button", { name: "Clear Challenge" }));
    await waitFor(() => expect(latest()).toBeNull());

    undo();
    await waitFor(() => expect(latest()?.ruling).toEqual(observed("upheld")));
    undo();
    await waitFor(() => expect(latest()).toEqual(emptyChallenge));
    undo();
    await waitFor(() => expect(latest()).toBeNull());
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("records Lets from the Rally Inspector and undoes each edit separately", async () => {
    const { container, video } = renderAnnotateWorkspace();
    const list = within(container.querySelector<HTMLElement>(".rally-list")!);
    fireEvent.click(await list.findByRole("button", { name: /R1/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Rally" }));
    const panel = within(screen.getByRole("tabpanel"));
    const click = (name: string) => fireEvent.click(panel.getByRole("button", { name }));
    const latest = () => apiMocks.replaceGames.mock.lastCall?.[1][0]?.rallies[0]?.lets;
    const added = { reason: "unknown", start_frame: null, end_frame: null };
    const obstruction = { ...added, reason: "obstruction" };
    const started = { ...obstruction, start_frame: 60 };
    const ended = { ...started, end_frame: 61 };

    click("Add Let");
    await waitFor(() => expect(latest()).toEqual([added]));
    click("Set Let 1 start from the playhead");
    expect(screen.getByText("A Rally must start after its last Let (frame 120)")).toBeTruthy();
    expect(apiMocks.replaceGames).toHaveBeenCalledTimes(1);
    fireEvent.click(
      within(screen.getByRole("radiogroup", { name: "Let 1 reason" })).getByRole("radio", {
        name: "Obstruction",
      }),
    );
    await waitFor(() => expect(latest()).toEqual([obstruction]));
    fireEvent.keyDown(window, { key: "ArrowLeft", shiftKey: true });
    expect(timeToFrame(video.currentTime)).toBe(60);
    click("Set Let 1 start from the playhead");
    await waitFor(() => expect(latest()).toEqual([started]));
    click("Set Let 1 start from the playhead");
    expect(apiMocks.replaceGames).toHaveBeenCalledTimes(3);
    fireEvent.keyDown(window, { key: "ArrowRight" });
    click("Set Let 1 end from the playhead");
    await waitFor(() => expect(latest()).toEqual([ended]));
    click("Clear Let 1 start");
    const endOnly = { ...ended, start_frame: null };
    await waitFor(() => expect(latest()).toEqual([endOnly]));
    click("Add Let");
    await waitFor(() => expect(latest()).toEqual([endOnly, added]));
    click("Remove Let 1");
    await waitFor(() => expect(latest()).toEqual([added]));
    expect(apiMocks.replaceGames).toHaveBeenCalledTimes(7);

    for (const expected of [
      [endOnly, added],
      [endOnly],
      [ended],
      [started],
      [obstruction],
      [added],
      [],
    ]) {
      fireEvent.keyDown(container, { key: "z", metaKey: true });
      await waitFor(() => expect(latest()).toEqual(expected));
    }
    expect(screen.queryByRole("radiogroup", { name: "Let 1 reason" })).toBeNull();
  });

  it("shows a Rulebook issue on the Serve and still saves it when the Rally is marked Done", async () => {
    const games = sampleGames();
    const game = games[0]!;
    game.start_frame = 0;
    game.end_frame = 400;
    const rally = game.rallies[0]!;
    rally.entries = [
      {
        ...newShot(120),
        shot_number: inferred(1),
        hitter_id: observed("a1"),
        landing: observed({ x: 4, y: 18 }),
      },
    ];
    renderWorkspace("annotate", games, {
      match: {
        ...MATCH,
        rules: {
          service_let: true,
          failed_challenge: "upa",
          technical_foul: "award_opponent_point",
        },
      },
    });
    const pin = await screen.findByRole("button", { name: "Shot 1 at frame 120" });
    fireEvent.pointerDown(pin, { pointerId: 1, clientX: 120 });
    fireEvent.pointerUp(pin, { pointerId: 1, clientX: 120 });
    fireEvent.click(
      within(screen.getByRole("radiogroup", { name: "Net Cord" })).getByRole("radio", {
        name: "Net Cord",
      }),
    );
    const issue = await screen.findByRole("button", { name: /Shot issue.*should have been a Let/ });
    fireEvent.click(issue);
    expect(screen.getByRole("button", { name: "Net Cord", pressed: true })).toBeTruthy();
    expect(screen.getByRole("tabpanel").textContent).toContain(
      "Net Cord on the Serve should have been a Let",
    );
    fireEvent.keyDown(window, { key: "Enter" });
    await waitFor(() => {
      const saved = apiMocks.replaceGames.mock.lastCall?.[1][0]?.rallies[0];
      expect(saved?.status).toBe("done");
      expect(saved?.entries[0]).toMatchObject({ net_cord: observed(true) });
    });
  });

  it("takes an Issues lane marker to the offending Adjustment in a Game without Rallies", async () => {
    const games: Game[] = [
      {
        number: 1,
        start_frame: 0,
        end_frame: 400,
        rallies: [],
        adjustments: [
          { kind: "forfeit", team_id: "B", after_rally: 0, frame: null },
          { kind: "technical_foul", team_id: "A", after_rally: 0, frame: 100 },
        ],
      },
    ];
    renderAnnotateWorkspace(games);
    const issue = await screen.findByRole("button", {
      name: /Adjustment issue in Game 1.*after the Match ended with a Forfeit/,
    });
    fireEvent.click(issue);
    const row = screen.getByRole("group", { name: "Technical Foul after Rally 0" });
    expect(document.activeElement).toBe(row);
    expect(row.textContent).toContain("recorded after the Match ended with a Forfeit");
  });

  it("keeps Error number shortcuts, including repeated Kitchen Fault and zero to clear", async () => {
    const { container } = renderAnnotateWorkspace();
    const list = within(container.querySelector<HTMLElement>(".rally-list")!);
    fireEvent.click(await list.findByRole("button", { name: /R1/ }));
    const press = (key: string) => fireEvent.keyDown(container, { key, code: `Digit${key}` });
    const panel = within(screen.getByRole("tabpanel"));
    const players = () => within(panel.getByRole("radiogroup", { name: "Error's Player" }));

    press("3");
    expect(screen.getByRole("radio", { name: "Kitchen 3", checked: true })).toBeTruthy();
    expect(players().getByRole("radio", { name: "Bright", checked: true })).toBeTruthy();
    press("3");
    expect(players().getByRole("radio", { name: "Johns", checked: true })).toBeTruthy();
    press("0");
    expect(screen.queryByRole("radiogroup", { name: "Error's Player" })).toBeNull();
    expect(
      within(screen.getByRole("radiogroup", { name: "Error" })).queryByRole("radio", {
        checked: true,
      }),
    ).toBeNull();
  });

  it("refocuses an invalid score with Shift+S after blur, and drops the draft on Rally selection", async () => {
    const games = sampleGames();
    games[0]!.rallies.push({
      ...newRally(2),
      score: observed({ serving: 8, receiving: 3, server_number: 1 }),
    });
    const { container } = renderAnnotateWorkspace(games);
    const list = within(container.querySelector<HTMLElement>(".rally-list")!);
    fireEvent.click(await list.findByRole("button", { name: /R1/ }));
    const openScore = () => {
      fireEvent.keyDown(window, { key: "S", code: "KeyS", shiftKey: true });
      return within(container).getByRole<HTMLInputElement>("textbox", { name: "Serving score" });
    };

    const score = openScore();
    fireEvent.change(score, { target: { value: "4" } });
    fireEvent.blur(score);
    expect(screen.getByTitle("Invalid score").textContent).toBe("4-?-?");
    expect(openScore().value).toBe("4");
    // The reopened draft focuses its first empty slot.
    const receiving = screen.getByRole<HTMLInputElement>("textbox", { name: "Receiving score" });
    expect(document.activeElement).toBe(receiving);

    fireEvent.keyDown(receiving, { key: "Tab" });
    expect(
      screen.getByRole("radiogroup", { name: "Serving Team" }).contains(document.activeElement),
    ).toBe(true);
    expect(screen.getByTitle("Invalid score").textContent).toBe("4-?-?");
    fireEvent.click(list.getByRole("button", { name: /R2/ }));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByTitle("Invalid score")).toBeNull();
    const reopened = openScore();
    expect(reopened.value).toBe("");
    expect(reopened.placeholder).toBe("8");
    expect(apiMocks.replaceGames).not.toHaveBeenCalled();
  });

  it.each([
    {
      method: "Shift+Backspace",
      remove: () =>
        fireEvent.keyDown(window, { key: "Backspace", code: "Backspace", shiftKey: true }),
    },
    {
      method: "the Delete button",
      remove: () => fireEvent.click(screen.getByRole("button", { name: "Delete" })),
    },
  ])("drops the previous Rally's draft when deleted with $method", async ({ remove }) => {
    const games = sampleGames();
    games[0]!.rallies.push({
      ...newRally(2),
      score: observed({ serving: 8, receiving: 3, server_number: 1 }),
    });
    const { container } = renderAnnotateWorkspace(games);
    const list = within(container.querySelector<HTMLElement>(".rally-list")!);
    fireEvent.click(await list.findByRole("button", { name: /R1/ }));
    fireEvent.keyDown(window, { key: "S", code: "KeyS", shiftKey: true });
    const score = screen.getByRole("textbox", { name: "Serving score" });
    fireEvent.change(score, { target: { value: "4" } });
    fireEvent.blur(score);
    expect(screen.getByTitle("Invalid score").textContent).toBe("4-?-?");

    remove();
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalledTimes(1));
    expect(list.queryByRole("button", { name: /R2/ })).toBeNull();
    expect(screen.queryByTitle("Invalid score")).toBeNull();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByRole("group", { name: "Score called" })).toBeNull();
    fireEvent.keyDown(window, { key: "S", code: "KeyS", shiftKey: true });
    const reopened = screen.getByRole<HTMLInputElement>("textbox", { name: "Serving score" });
    expect([reopened.value, reopened.placeholder]).toEqual(["", "8"]);
  });

  it("clicking the selected Rally row or Timeline clip deselects both Rally and Shot, and Shift+I starts a new Rally", async () => {
    const { container } = renderAnnotateWorkspace();
    const rallyList = container.querySelector<HTMLElement>(".rally-list")!;
    const rallyRow = await within(rallyList).findByRole("button", { name: /R1/ });
    fireEvent.click(rallyRow);
    expect(rallyRow.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector(".court-mode")?.textContent).toBe(
      "Shot 1 · contact 00:00:02:00",
    );

    // Clicking the selected Rally row deselects it.
    fireEvent.click(rallyRow);
    expect(rallyRow.getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector(".court-mode")?.textContent).toBe("Live · 00:00:02:00");
    expect(screen.getByText("Rally deselected")).toBeTruthy();

    // Selecting again and clicking its Timeline clip also deselects both Rally and Shot.
    fireEvent.click(rallyRow);
    const clip = container.querySelector<HTMLButtonElement>(".clip.on")!;
    fireEvent.click(clip);
    expect(rallyRow.getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector(".clip.on")).toBeNull();
    expect(container.querySelector(".pin.on")).toBeNull();

    // Step forward past Rally 1 (120 + 600 = 720); with no Rally selected, Shift+I starts R2 there.
    fireEvent.keyDown(window, { key: "ArrowRight", altKey: true });
    fireEvent.keyDown(window, { key: "I", code: "KeyI", shiftKey: true });
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalled());
    const rows = within(rallyList).getAllByRole("button", { name: /R\d/ });
    expect(rows).toHaveLength(2);
    expect(rows[1]!.textContent).toContain("720–…");
  });

  it("pauses at a Rally end when selected, and plays past it once the Rally is deselected", async () => {
    let frameCallback: VideoFrameRequestCallback | null = null;
    HTMLVideoElement.prototype.requestVideoFrameCallback = (cb) => {
      frameCallback = cb;
      return 1;
    };
    const { container, video } = renderAnnotateWorkspace();
    const rallyList = container.querySelector<HTMLElement>(".rally-list")!;
    const rallyRow = await within(rallyList).findByRole("button", { name: /R1/ });

    let paused = true;
    Object.defineProperty(video, "paused", { get: () => paused, configurable: true });
    const pauseSpy = vi.spyOn(video, "pause").mockImplementation(() => {
      paused = true;
      video.dispatchEvent(new Event("pause"));
    });

    const emitFrame = (f: number) =>
      act(() => {
        frameCallback?.(0, {
          mediaTime: f / 60,
        } as VideoFrameCallbackMetadata);
      });

    // With Rally 1 selected (100–300), playing past frame 300 pauses at the Rally end.
    fireEvent.click(rallyRow);
    paused = false;
    fireEvent(video, new Event("play"));
    emitFrame(305);
    await waitFor(() => expect(pauseSpy).toHaveBeenCalledTimes(1));

    // Deselect Rally 1, seek back inside it (120), and play past 300: playback does not pause.
    fireEvent.click(rallyRow);
    fireEvent.keyDown(window, { key: "ArrowLeft", shiftKey: true });
    fireEvent.keyDown(window, { key: "ArrowLeft", shiftKey: true });
    fireEvent.keyDown(window, { key: "ArrowLeft", shiftKey: true });
    pauseSpy.mockClear();
    paused = false;
    fireEvent(video, new Event("play"));
    emitFrame(305);
    await waitFor(() =>
      expect(container.querySelector(".court-mode")?.textContent).toBe("Live · 00:00:05:05"),
    );
    expect(pauseSpy).not.toHaveBeenCalled();
  });

  it("deselects an Observation Gap without consuming the one-time Shot deselect hint", async () => {
    const games = sampleGames();
    const rally = games[0]!.rallies[0]!;
    rally.entries = [rally.entries[0]!, { type: "gap", missing: "odd" }, rally.entries[1]!];

    const { container } = renderAnnotateWorkspace(games);
    const rallyList = container.querySelector<HTMLElement>(".rally-list")!;
    const rallyRow = await within(rallyList).findByRole("button", { name: /R1/ });
    const gapPill = container.querySelector<HTMLButtonElement>(".gap-pill")!;

    // Select the Observation Gap, then click it again to deselect.
    fireEvent.click(gapPill);
    expect(gapPill.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(gapPill);
    expect(gapPill.getAttribute("aria-pressed")).toBe("false");
    expect(rallyRow.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("tab", { name: "Rally" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("Observation Gap deselected")).toBeTruthy();

    // Selecting the gap and pressing Esc also deselects it and keeps the Rally.
    fireEvent.click(gapPill);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(gapPill.getAttribute("aria-pressed")).toBe("false");
    expect(rallyRow.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("tab", { name: "Rally" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("Observation Gap deselected")).toBeTruthy();

    // The one-time Shot hint is still unused: deselecting a Shot shows the full message.
    const pin1 = screen.getByRole("button", { name: "Shot 1 at frame 120" });
    fireEvent.pointerDown(pin1, { pointerId: 1, clientX: 120 });
    fireEvent.pointerUp(pin1, { pointerId: 1, clientX: 120 });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByText("Shot deselected: Court shows live tracking (Esc)")).toBeTruthy();
  });

  it("handles Esc in Review mode (closes editor first, steps Shot → Rally, ignores repeat/modifiers)", async () => {
    const { container } = renderWorkspace("review");
    const rallyList = container.querySelector<HTMLElement>(".rally-list")!;
    const rallyRow = await within(rallyList).findByRole("button", { name: /R1/ });

    // Select Rally 1 (selects Shot 1).
    fireEvent.click(rallyRow);
    expect(container.querySelector(".court-mode")?.textContent).toBe(
      "Shot 1 · contact 00:00:02:00",
    );

    // Repeat and modified Esc presses do nothing.
    fireEvent.keyDown(window, { key: "Escape", repeat: true });
    fireEvent.keyDown(window, { key: "Escape", shiftKey: true });
    fireEvent.keyDown(window, { key: "Escape", ctrlKey: true });
    fireEvent.keyDown(window, { key: "Escape", metaKey: true });
    fireEvent.keyDown(window, { key: "Escape", altKey: true });
    expect(container.querySelector(".court-mode")?.textContent).toBe(
      "Shot 1 · contact 00:00:02:00",
    );

    // Esc in the Score editor keeps Shot 1 selected in Review too.
    fireEvent.click(screen.getByRole("tab", { name: "Rally" }));
    fireEvent.click(screen.getByRole("button", { name: "Score called" }));
    const score = screen.getByRole("textbox", { name: "Serving score" });
    expect(document.activeElement).toBe(score);
    fireEvent.keyDown(score, { key: "Escape" });
    expect(screen.queryByRole("group", { name: "Score called" })).toBeNull();
    expect(container.querySelector(".court-mode")?.textContent).toBe(
      "Shot 1 · contact 00:00:02:00",
    );

    // First Esc with no editor open deselects Shot 1 (keeps Rally 1).
    fireEvent.keyDown(window, { key: "Escape" });
    expect(container.querySelector(".court-mode")?.textContent).toBe("Live · 00:00:02:00");
    expect(rallyRow.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("tab", { name: "Rally" }).getAttribute("aria-selected")).toBe("true");

    // Second Esc deselects Rally 1.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(rallyRow.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText("Rally deselected")).toBeTruthy();
  });

  it("documents Esc deselection and Monitor landing clicks in the ShortcutSheet", () => {
    render(<ShortcutSheet onClose={vi.fn<() => void>()} />);
    expect(
      screen.getByText(
        "Close a form, cancel Player placement, or deselect the Shot then the Rally",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "Set the landing (ground bounce on mapped frames; Alt+click video over a Player); paused, a 4× magnifier follows the pointer",
      ),
    ).toBeTruthy();
    expect(screen.getByText("Cancel Player placement in Annotate")).toBeTruthy();
    expect(
      screen.getByText("Split Rally at playhead (when strictly inside the selected Rally)"),
    ).toBeTruthy();
  });
});

function mockLayerRect(layer: HTMLElement) {
  layer.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 0,
      width: 1000,
      height: 500,
      right: 1000,
      bottom: 500,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;
  layer.setPointerCapture = vi.fn<(pointerId: number) => void>();
  layer.hasPointerCapture = () => true;
  layer.releasePointerCapture = vi.fn<(pointerId: number) => void>();
}

function mappedCalibration(
  courtToImage: number[][] | null,
  cameraView: "main" | "sideline" = "main",
): CalibrationOut {
  return {
    camera_view: cameraView,
    effective_from_frame: 0,
    reference_frame: 0,
    landmarks: {},
    not_visible: [],
    complete: courtToImage !== null,
    image_to_court: courtToImage,
    court_to_image: courtToImage,
    lens: null,
    errors: {},
    resolved_landmarks: {},
    unmapped_landmarks: [],
    worst_error_ft: courtToImage ? 0.1 : null,
    needs_attention: false,
  };
}

/** Frame 120 with a1 tracked inside a detection box and a2 Unknown. */
function trackingWithA1Box(): PlayerTrackingFramesOut {
  return {
    start_frame: 120,
    end_frame: 120,
    solve: "idle",
    frames: [
      {
        frame: 120,
        near_team_id: "A",
        players: [
          {
            player_id: "a1",
            position_x: -4,
            position_y: -8,
            position_certainty: "observed",
            zone: "frontcourt",
            settled: true,
            settled_certainty: "observed",
            image_x: 0.3,
            image_y: 0.7,
            bbox: [0.25, 0.45, 0.35, 0.72],
            anchor_kind: null,
          },
          {
            player_id: "a2",
            position_x: null,
            position_y: null,
            position_certainty: "unknown",
            zone: null,
            settled: null,
            settled_certainty: "unknown",
            image_x: null,
            image_y: null,
            bbox: null,
            anchor_kind: null,
          },
        ],
        detections: [
          {
            x1: 0.25,
            y1: 0.45,
            x2: 0.35,
            y2: 0.72,
            foot_x: 0.3,
            foot_y: 0.7,
            score: 0.9,
            ankles_visible: true,
            feet_cropped: false,
            court_x: -4,
            court_y: -8,
            player_id: "a1",
          },
        ],
      },
    ],
  };
}

/** Opens R1 in Annotate and steps to bounce frame 121, where a Monitor click sets the landing. */
async function openBounceFrame() {
  const view = renderWorkspace("annotate");
  const rallyList = view.container.querySelector<HTMLElement>(".rally-list")!;
  fireEvent.click(await within(rallyList).findByRole("button", { name: /R1/ }));
  fireEvent.keyDown(window, { key: "ArrowRight" });
  // A static Calibration can show the crosshair before the tracked window starts loading.
  await waitFor(() => {
    expect(apiMocks.getCameraMotionFrames).toHaveBeenCalled();
    expect(view.container.querySelector(".player-layer.landing-click")).not.toBeNull();
  });
  return view;
}

describe("Monitor landing clicks and leaving Player placement (#94)", () => {
  const CONTACT_MATRIX = [
    [0.04, 0, 0.5],
    [0, -0.02, 0.5],
    [0, 0, 1],
  ];
  // Shifted matrix at the bounce frame (distinct from contact frame) so tests prove the playhead
  // frame's matrix + lens is used rather than the Shot's contact frame.
  const BOUNCE_MATRIX = [
    [0.025, 0, 0.52],
    [0, -0.015, 0.48],
    [0, 0, 1],
  ];
  const BOUNCE_LENS = { k1: 0.09, aspect: 16 / 9 };

  /** A sideline Play Segment whose bounce frame 121 has its own tracked matrix and lens. */
  const mockTrackedSideline = () => {
    apiMocks.getPlaySegments.mockResolvedValue([
      { start_frame: 0, end_frame: 600, camera_view: "sideline" },
    ]);
    apiMocks.getCalibrations.mockResolvedValue([mappedCalibration(CONTACT_MATRIX, "sideline")]);
    apiMocks.getCameraMotion.mockResolvedValue({
      status: "ready",
      progress: 100,
      total_spans: 1,
      tracked_spans: 1,
      unmapped_ranges: [],
      spans: [
        {
          start_frame: 0,
          end_frame: 600,
          camera_view: "sideline",
          calibrated: true,
          tracked: true,
          status: "done",
          item_id: null,
          cancelling: false,
          error: null,
          mapped_frames: 601,
          unmapped_frames: 0,
          unmapped_ranges: [],
        },
      ],
      queue: [],
      error: null,
    });
    apiMocks.getCameraMotionFrames.mockResolvedValue({
      start_frame: 0,
      end_frame: 600,
      court_to_image: Array.from({ length: 601 }, (_, f) =>
        f === 121 ? BOUNCE_MATRIX : CONTACT_MATRIX,
      ),
      lens: Array.from({ length: 601 }, (_, f) => (f === 121 ? BOUNCE_LENS : null)),
      unmapped: Array.from({ length: 601 }, () => false),
    });
  };

  it("maps Monitor click through the Calibration's own lens before the frame is tracked", async () => {
    mockTrackedSideline();
    const untracked = Array.from({ length: 601 }, () => null);
    apiMocks.getCameraMotionFrames.mockResolvedValue({
      start_frame: 0,
      end_frame: 600,
      court_to_image: untracked,
      lens: untracked,
      unmapped: untracked.map(() => false),
    });
    apiMocks.getCalibrations.mockResolvedValue([
      { ...mappedCalibration(BOUNCE_MATRIX, "sideline"), lens: BOUNCE_LENS },
    ]);
    const { container } = await openBounceFrame();
    const layer = container.querySelector<HTMLElement>(".player-layer")!;
    mockLayerRect(layer);

    fireEvent.pointerDown(layer, { pointerId: 1, button: 0, clientX: 700, clientY: 150 });
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalled());

    const savedShot = apiMocks.replaceGames.mock.calls.at(-1)![1][0]!.rallies[0]!.entries[0]!;
    if (savedShot.type !== "shot") throw new Error("expected Shot");
    const expected = unproject(BOUNCE_MATRIX, { x: 0.7, y: 0.3 }, BOUNCE_LENS)!;
    expect(savedShot.landing.value!.x).toBeCloseTo(expected.x, 5);
    expect(savedShot.landing.value!.y).toBeCloseTo(expected.y, 5);
  });

  it("maps Monitor click at the playhead frame with lens distortion, draws landing ✕, works with Players off, and undoes in one step", async () => {
    mockTrackedSideline();
    // Steps 1 frame forward from contact frame 120 to bounce frame 121.
    const { container } = await openBounceFrame();

    const layer = container.querySelector<HTMLElement>(".player-layer")!;
    mockLayerRect(layer);

    // Click at image (0.7, 0.3) -> (700, 150) on bounce frame 121.
    const click = { x: 0.7, y: 0.3 };
    const expected = unproject(BOUNCE_MATRIX, click, BOUNCE_LENS)!;
    const withoutLens = unproject(BOUNCE_MATRIX, click, null)!;
    expect(Math.hypot(expected.x - withoutLens.x, expected.y - withoutLens.y)).toBeGreaterThan(0.2);

    fireEvent.pointerDown(layer, { pointerId: 1, button: 0, clientX: 700, clientY: 150 });
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalled());

    const savedShot = apiMocks.replaceGames.mock.calls.at(-1)![1][0]!.rallies[0]!.entries[0]!;
    if (savedShot.type !== "shot") throw new Error("expected Shot");
    expect(savedShot.landing.certainty).toBe("observed");
    expect(savedShot.landing.value).not.toBeNull();
    expect(savedShot.landing.value!.x).toBeCloseTo(expected.x, 5);
    expect(savedShot.landing.value!.y).toBeCloseTo(expected.y, 5);

    // Landing ✕ appears on both the Monitor and the Court in Team A colour (hitter is a1).
    const monitorMark = container.querySelector<SVGSVGElement>(".monitor-landing.team-a");
    expect(monitorMark).not.toBeNull();
    expect(Number.parseFloat(monitorMark!.style.left)).toBeCloseTo(70, 1);
    expect(Number.parseFloat(monitorMark!.style.top)).toBeCloseTo(30, 1);
    expect(container.querySelector(".court .landing.team-a")).not.toBeNull();

    // Toggling the Players overlay off still shows the landing ✕ and accepts landing clicks.
    fireEvent.click(screen.getByRole("button", { name: "Players" }));
    expect(container.querySelector(".monitor-landing.team-a")).not.toBeNull();
    const layerNoPlayers = container.querySelector<HTMLElement>(".player-layer")!;
    mockLayerRect(layerNoPlayers);
    // Click near the edge (0.95, 0.01): unprojects just past COURT_BOUNDS (~18.6, ~33.8) and clamps to (16, 32).
    fireEvent.pointerDown(layerNoPlayers, { pointerId: 2, button: 0, clientX: 950, clientY: 5 });
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalledTimes(2));
    const clampedShot = apiMocks.replaceGames.mock.calls.at(-1)![1][0]!.rallies[0]!.entries[0]!;
    if (clampedShot.type !== "shot") throw new Error("expected Shot");
    expect(clampedShot.landing).toEqual(observed({ x: 16, y: 32 }));

    // One undo step reverts the second landing click back to the first.
    fireEvent.keyDown(window, { key: "z", metaKey: true });
    await waitFor(() =>
      expect(
        Number.parseFloat(container.querySelector<SVGSVGElement>(".monitor-landing")!.style.left),
      ).toBeCloseTo(70, 1),
    );
  });

  it("magnifies the picture under the pointer while paused, where a click sets the landing", async () => {
    mockTrackedSideline();
    const { container } = await openBounceFrame();
    const layer = container.querySelector<HTMLElement>(".player-layer")!;
    mockLayerRect(layer);
    expect(container.querySelector(".loupe")).toBeNull();

    fireEvent.pointerMove(layer, { clientX: 700, clientY: 150 });
    expect(container.querySelector(".loupe")?.textContent).toBe("Landing");

    const video = container.querySelector("video")!;
    fireEvent.play(video);
    expect(container.querySelector(".loupe")).toBeNull();
    fireEvent.pause(video);
    expect(container.querySelector(".loupe")).not.toBeNull();

    fireEvent.pointerLeave(layer);
    expect(container.querySelector(".loupe")).toBeNull();
  });

  it("hides the magnifier over a Player box that a click would assign the selected Player to", async () => {
    apiMocks.getCalibrations.mockResolvedValue([mappedCalibration(CONTACT_MATRIX, "main")]);
    apiMocks.getPlayerTrackingFrames.mockResolvedValue(trackingWithA1Box());
    const { container } = renderWorkspace("annotate");
    const rallyList = container.querySelector<HTMLElement>(".rally-list")!;
    fireEvent.click(await within(rallyList).findByRole("button", { name: /R1/ }));
    await waitFor(() =>
      expect(container.querySelector(".player-layer.landing-click")).not.toBeNull(),
    );
    const layer = container.querySelector<HTMLElement>(".player-layer")!;
    mockLayerRect(layer);
    // The a1 box spans x 0.25–0.35 and y 0.45–0.72 of the picture.
    const overBox = { clientX: 300, clientY: 300 };

    fireEvent.pointerMove(layer, overBox);
    expect(container.querySelector(".loupe")).not.toBeNull();

    // With a1 selected, a click on the box assigns instead of setting the landing.
    const dotA1 = screen.getByRole("button", { name: "Anna Bright foot position" });
    fireEvent.pointerDown(dotA1, { pointerId: 1, button: 0, clientX: 300, clientY: 350 });
    fireEvent.pointerUp(layer, { pointerId: 1, button: 0, clientX: 300, clientY: 350 });
    expect(dotA1.classList.contains("selected")).toBe(true);
    fireEvent.pointerMove(layer, overBox);
    expect(container.querySelector(".loupe")).toBeNull();
    fireEvent.pointerMove(layer, { clientX: 700, clientY: 150 });
    expect(container.querySelector(".loupe")).not.toBeNull();
  });

  it("treats unmapped frames (loading, outside segment, no Calibration, unmapped motion, above/near horizon) as no-ops with status reasons", async () => {
    let resolveFrames!: (value: CameraMotionFramesOut) => void;
    const pendingFrames = new Promise<CameraMotionFramesOut>((resolve) => {
      resolveFrames = resolve;
    });
    apiMocks.getPlaySegments.mockResolvedValue([
      { start_frame: 0, end_frame: 600, camera_view: "main" },
    ]);
    apiMocks.getCalibrations.mockResolvedValue([mappedCalibration(CONTACT_MATRIX, "main")]);
    apiMocks.getCameraMotion.mockResolvedValue({
      status: "ready",
      progress: 100,
      total_spans: 1,
      tracked_spans: 1,
      unmapped_ranges: [{ start_frame: 120, end_frame: 120, camera_view: "main" }],
      spans: [
        {
          start_frame: 0,
          end_frame: 600,
          camera_view: "main",
          calibrated: true,
          tracked: true,
          status: "done",
          item_id: null,
          cancelling: false,
          error: null,
          mapped_frames: 600,
          unmapped_frames: 1,
          unmapped_ranges: [{ start_frame: 120, end_frame: 120, camera_view: "main" }],
        },
      ],
      queue: [],
      error: null,
    });
    apiMocks.getCameraMotionFrames.mockReturnValueOnce(pendingFrames);

    const { container } = renderWorkspace("annotate");
    const rallyList = container.querySelector<HTMLElement>(".rally-list")!;
    const rallyRow = await within(rallyList).findByRole("button", { name: /R1/ });
    fireEvent.click(rallyRow);
    await waitFor(() => expect(apiMocks.getCameraMotionFrames).toHaveBeenCalled());

    const layer = container.querySelector<HTMLElement>(".player-layer")!;
    mockLayerRect(layer);

    // 0) Frame 121 while tracked Camera Motion window is still loading -> no-op with loading reason.
    fireEvent.keyDown(window, { key: "ArrowRight" });
    // No magnifier where a click can't set the landing.
    fireEvent.pointerMove(layer, { clientX: 500, clientY: 250 });
    expect(container.querySelector(".loupe")).toBeNull();
    fireEvent.pointerDown(layer, { pointerId: 10, button: 0, clientX: 500, clientY: 250 });
    expect(
      screen.getByText("Loading Camera Motion for this frame; try again in a moment"),
    ).toBeTruthy();
    expect(apiMocks.replaceGames).not.toHaveBeenCalled();

    // Resolve Camera Motion frames (horizon at y_img = 0.2 on frame 121).
    await act(async () => {
      resolveFrames({
        start_frame: 0,
        end_frame: 600,
        court_to_image: Array.from({ length: 601 }, (_, f) =>
          f === 120
            ? null
            : [
                [0.02, 0, 0.5],
                [0, 0.01, 0.6],
                [0, 0.05, 1],
              ],
        ),
        lens: Array.from({ length: 601 }, () => null),
        unmapped: Array.from({ length: 601 }, (_, f) => f === 120),
      });
      await pendingFrames;
    });
    await waitFor(() =>
      expect(container.querySelector(".player-layer.landing-click")).not.toBeNull(),
    );

    // 1) Above horizon (y_img = 0.1) and just below horizon (y_img = 0.22 -> y = 380 ft): both rejected.
    fireEvent.pointerDown(layer, { pointerId: 2, button: 0, clientX: 500, clientY: 50 });
    expect(screen.getByText(/off the court plane/i)).toBeTruthy();
    expect(apiMocks.replaceGames).not.toHaveBeenCalled();

    fireEvent.pointerDown(layer, { pointerId: 20, button: 0, clientX: 500, clientY: 110 });
    expect(screen.getByText(/off the court plane/i)).toBeTruthy();
    expect(apiMocks.replaceGames).not.toHaveBeenCalled();

    // 2) Step back to frame 120: unmapped by Camera Motion.
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    fireEvent.pointerMove(layer, { clientX: 500, clientY: 250 });
    expect(container.querySelector(".loupe")).toBeNull();
    fireEvent.pointerDown(layer, { pointerId: 1, button: 0, clientX: 500, clientY: 250 });
    expect(
      screen.getByText("Frame unmapped by Camera Motion; set the landing on the Court"),
    ).toBeTruthy();
    expect(apiMocks.replaceGames).not.toHaveBeenCalled();

    // 3) Step past frame 600 (Alt+→ jumps +600 frames to 720, outside Play Segment).
    fireEvent.keyDown(window, { key: "ArrowRight", altKey: true });
    fireEvent.pointerDown(layer, { pointerId: 3, button: 0, clientX: 500, clientY: 250 });
    expect(
      screen.getByText("Frame is outside a Play Segment; set the landing on the Court"),
    ).toBeTruthy();
    expect(apiMocks.replaceGames).not.toHaveBeenCalled();

    // 4) Uncalibrated Play Segment: no Calibration for Main View.
    cleanup();
    apiMocks.getCalibrations.mockResolvedValue([]);
    apiMocks.getCameraMotion.mockResolvedValue({
      status: "ready",
      progress: 0,
      total_spans: 0,
      tracked_spans: 0,
      unmapped_ranges: [],
      spans: [],
      queue: [],
      error: null,
    });
    const noCal = renderWorkspace("annotate");
    const noCalRally = await within(
      noCal.container.querySelector<HTMLElement>(".rally-list")!,
    ).findByRole("button", { name: /R1/ });
    fireEvent.click(noCalRally);
    const noCalLayer = noCal.container.querySelector<HTMLElement>(".player-layer")!;
    mockLayerRect(noCalLayer);
    fireEvent.pointerDown(noCalLayer, { pointerId: 1, button: 0, clientX: 500, clientY: 250 });
    expect(screen.getByText("No Main View Calibration; set the landing on the Court")).toBeTruthy();
    expect(apiMocks.replaceGames).not.toHaveBeenCalled();
  });

  it("Esc clears a selected Player before deselecting the Shot, and clicking the selected Player again deselects them", async () => {
    apiMocks.getCalibrations.mockResolvedValue([mappedCalibration(CONTACT_MATRIX, "main")]);
    apiMocks.getPlayerTrackingFrames.mockResolvedValue(trackingWithA1Box());

    const { container } = renderWorkspace("annotate");
    const rallyList = container.querySelector<HTMLElement>(".rally-list")!;
    const rallyRow = await within(rallyList).findByRole("button", { name: /R1/ });
    fireEvent.click(rallyRow);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Anna Bright foot position" })).toBeTruthy(),
    );

    const layer = container.querySelector<HTMLElement>(".player-layer")!;
    mockLayerRect(layer);
    const svg = container.querySelector<SVGSVGElement>("svg.court")!;
    svg.setPointerCapture = vi.fn<(pointerId: number) => void>();
    vi.spyOn(svg, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 0, y: 0, width: 320, height: 672 }),
    );

    // Select Unknown Player a2 on the Court diagram -> arms `.placing` crosshair on Monitor.
    const courtA2 = svg.querySelector<SVGGElement>('[data-player-id="a2"]')!;
    fireEvent.pointerDown(courtA2, { pointerId: 1, button: 0, clientX: 200, clientY: 200 });
    fireEvent.pointerUp(svg, { pointerId: 1, button: 0, clientX: 200, clientY: 200 });
    expect(courtA2.classList.contains("selected")).toBe(true);
    expect(layer.classList.contains("placing")).toBe(true);

    // Open Go-to popup (`/`): Esc closes only Go-to, preserving the selected Player and Shot.
    fireEvent.keyDown(window, { key: "/" });
    const gotoInput = screen.getByLabelText(/Go to a frame number/);
    fireEvent.keyDown(gotoInput, { key: "Escape" });
    expect(screen.queryByLabelText(/Go to a frame number/)).toBeNull();
    expect(layer.classList.contains("placing")).toBe(true);

    // Esc closes the Score editor first, then clears the selected Player
    // (preserving Shot 1!); next Esc deselects Shot 1; final Esc deselects Rally 1.
    fireEvent.keyDown(window, { key: "S", code: "KeyS", shiftKey: true });
    const score = screen.getByRole("textbox", { name: "Serving score" });
    fireEvent.keyDown(score, { key: "Escape" });
    expect(screen.queryByRole("group", { name: "Score called" })).toBeNull();
    expect(layer.classList.contains("placing")).toBe(true);
    expect(container.querySelector(".court-mode")?.textContent).toBe(
      "Shot 1 · contact 00:00:02:00",
    );

    fireEvent.keyDown(window, { key: "Escape" });
    expect(layer.classList.contains("placing")).toBe(false);
    expect(courtA2.classList.contains("selected")).toBe(false);
    expect(screen.getByText("Player placement cancelled")).toBeTruthy();
    expect(container.querySelector(".court-mode")?.textContent).toBe(
      "Shot 1 · contact 00:00:02:00",
    );

    // Now plain click on Monitor sets the landing cleanly (not blocked by a stuck placing state).
    fireEvent.pointerDown(layer, { pointerId: 2, button: 0, clientX: 500, clientY: 250 });
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalledTimes(1));

    // Clicking a2 again on the Court selects then deselects a2.
    fireEvent.pointerDown(courtA2, { pointerId: 3, button: 0, clientX: 200, clientY: 200 });
    fireEvent.pointerUp(svg, { pointerId: 3, button: 0, clientX: 200, clientY: 200 });
    expect(courtA2.classList.contains("selected")).toBe(true);
    fireEvent.pointerDown(courtA2, { pointerId: 4, button: 0, clientX: 200, clientY: 200 });
    fireEvent.pointerUp(svg, { pointerId: 4, button: 0, clientX: 200, clientY: 200 });
    expect(courtA2.classList.contains("selected")).toBe(false);

    // Clicking a1's foot dot on the Monitor overlay selects then deselects a1.
    const dotA1 = screen.getByRole("button", { name: "Anna Bright foot position" });
    fireEvent.pointerDown(dotA1, { pointerId: 5, button: 0, clientX: 300, clientY: 350 });
    fireEvent.pointerUp(layer, { pointerId: 5, button: 0, clientX: 300, clientY: 350 });
    expect(dotA1.classList.contains("selected")).toBe(true);
    fireEvent.pointerDown(dotA1, { pointerId: 6, button: 0, clientX: 300, clientY: 350 });
    fireEvent.pointerUp(layer, { pointerId: 6, button: 0, clientX: 300, clientY: 350 });
    expect(dotA1.classList.contains("selected")).toBe(false);

    // With no Player selected, Esc steps Shot -> Rally.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(container.querySelector(".court-mode")?.textContent).toBe("Live · 00:00:02:00");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByText("Rally deselected")).toBeTruthy();
  });

  it("leaves Calibrate → Players selection and Esc behaviour unchanged", async () => {
    const { container } = renderWorkspace("calibrate");
    fireEvent.click(screen.getByRole("tab", { name: "Players" }));
    const annaButton = screen.getByRole("button", { name: "Anna Bright" });
    expect(annaButton.getAttribute("aria-pressed")).toBe("true");

    // Clicking the already-selected Player in Calibrate → Players keeps them selected.
    fireEvent.click(annaButton);
    expect(annaButton.getAttribute("aria-pressed")).toBe("true");

    // Esc in Calibrate does not clear the selected Player.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(annaButton.getAttribute("aria-pressed")).toBe("true");
    expect(container.textContent).not.toContain("Player placement cancelled");
  });
});

function openContextMenu(target: Element, name: string) {
  const mouse = { button: 2, clientX: 425, clientY: 200 };
  fireEvent.pointerDown(target, { ...mouse, pointerId: 1 });
  expect(fireEvent.contextMenu(target, mouse)).toBe(false);
  return within(screen.getByRole("menu", { name }));
}

function expectMenuItems(menu: ReturnType<typeof within>, items: [string, string?, string?][]) {
  expect(menu.getAllByRole("menuitem")).toHaveLength(items.length);
  for (const [name, shortcut, shortcutLabel = shortcut] of items) {
    const option = menu.getByRole("menuitem", { name });
    expect(option.getAttribute("aria-keyshortcuts")).toBe(shortcut ?? null);
    expect(option.querySelector("kbd")?.textContent).toBe(shortcutLabel);
  }
}

describe("Monitor Player box actions", () => {
  const detection = {
    x1: 0.25,
    y1: 0.45,
    x2: 0.35,
    y2: 0.72,
    foot_x: 0.3,
    foot_y: 0.7,
    score: 0.9,
    ankles_visible: true,
    feet_cropped: false,
    court_x: null,
    court_y: null,
  };
  const identityAnchor: PlayerAnchor = {
    frame: 0,
    player_id: "a1",
    kind: "identity",
    image_x: 0.3,
    image_y: 0.5,
  };

  function trackingAtStart(playerId: string | null): PlayerTrackingFramesOut {
    const tracking = liveTrackingFrames();
    const tracked = tracking.frames[0]!;
    return {
      ...tracking,
      start_frame: 0,
      end_frame: 0,
      frames: [
        {
          ...tracked,
          frame: 0,
          players: tracked.players.map((player) =>
            player.player_id === playerId
              ? { ...player, position_certainty: "observed", image_x: 0.3, image_y: 0.7 }
              : player,
          ),
          detections: [{ ...detection, player_id: playerId }],
        },
      ],
    };
  }

  it.each(["calibrate", "annotate"] as const)(
    "assigns the Player chosen in the menu in %s",
    async (workspace) => {
      apiMocks.getPlayerTrackingFrames.mockResolvedValue(trackingAtStart(null));
      const { container } = renderWorkspace(workspace);
      if (workspace === "calibrate") fireEvent.click(screen.getByRole("tab", { name: "Players" }));
      const box = await screen.findByRole("button", { name: "Unassigned (Unknown)" });
      mockLayerRect(container.querySelector<HTMLElement>(".player-layer")!);
      expect(within(box).getByRole("tooltip", { hidden: true }).textContent).toBe(
        "Unassigned (Unknown)",
      );

      const click = { button: 2, clientX: 300, clientY: 250 };
      fireEvent.pointerDown(box, { ...click, pointerId: 1 });
      expect(fireEvent.contextMenu(box, click)).toBe(false);
      const actions = within(screen.getByRole("menu", { name: "Player box actions" }));
      expect(actions.queryByRole("menuitem", { name: "Unassign" })).toBeNull();
      expect(actions.queryByRole("menuitem", { name: "Move feet…" })).toBeNull();
      fireEvent.click(actions.getByRole("menuitem", { name: "Assign to…" }));
      const players = within(screen.getByRole("menu", { name: "Assign to" }));
      for (const player of ROSTER.players) {
        expect(players.getByRole("menuitem", { name: player.name })).toBeTruthy();
      }

      apiMocks.replacePlayerAnchors.mockImplementation(async (_id, anchors) => {
        apiMocks.getPlayerTrackingFrames.mockResolvedValue(trackingAtStart("b2"));
        return anchors;
      });
      fireEvent.click(players.getByRole("menuitem", { name: "Dan Kim" }));
      await waitFor(() =>
        expect(apiMocks.replacePlayerAnchors).toHaveBeenCalledWith(MATCH.id, [
          { ...identityAnchor, player_id: "b2" },
        ]),
      );
      expect(await screen.findByRole("button", { name: "Dan Kim (Observed)" })).toBeTruthy();
    },
  );

  it("opens by keyboard and unassigns only the Player's anchor on the box frame", async () => {
    const otherFrame = { ...identityAnchor, frame: 1 };
    const otherPlayer = { ...identityAnchor, player_id: "a2" };
    apiMocks.getPlayerAnchors.mockResolvedValue([identityAnchor, otherPlayer, otherFrame]);
    apiMocks.getPlayerTrackingFrames.mockResolvedValue(trackingAtStart("a1"));
    renderAnnotateWorkspace();
    const box = await screen.findByRole("button", { name: "Anna Bright (Observed)" });
    box.focus();
    fireEvent.keyDown(box, { key: "ContextMenu" });
    const actions = within(screen.getByRole("menu", { name: "Player box actions" }));
    fireEvent.click(actions.getByRole("menuitem", { name: "Unassign" }));
    await waitFor(() =>
      expect(apiMocks.replacePlayerAnchors).toHaveBeenCalledWith(MATCH.id, [
        otherPlayer,
        otherFrame,
      ]),
    );
  });

  it("disables Unassign when the assigned Player has no anchor on this frame", async () => {
    apiMocks.getPlayerAnchors.mockResolvedValue([{ ...identityAnchor, frame: 1 }]);
    apiMocks.getPlayerTrackingFrames.mockResolvedValue(trackingAtStart("a1"));
    renderAnnotateWorkspace();
    const box = await screen.findByRole("button", { name: "Anna Bright (Observed)" });
    box.focus();
    fireEvent.keyDown(box, { key: "ContextMenu" });
    const actions = within(screen.getByRole("menu", { name: "Player box actions" }));
    const unassign = actions.getByRole("menuitem", { name: "Unassign" });
    expect(unassign.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(unassign);
    expect(apiMocks.replacePlayerAnchors).not.toHaveBeenCalled();
    fireEvent.keyDown(unassign, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "Player box actions" })).toBeNull();
    expect(document.activeElement).toBe(box);
  });

  it("uses an uncovered point when assigning an overlapping box from the keyboard", async () => {
    const tracking = trackingAtStart("a1");
    const smaller = { ...detection, x1: 0.29, x2: 0.31, player_id: null };
    tracking.frames[0]!.detections.push(smaller);
    apiMocks.getPlayerTrackingFrames.mockResolvedValue(tracking);
    renderAnnotateWorkspace();
    const box = await screen.findByRole("button", { name: "Anna Bright (Observed)" });
    box.focus();
    fireEvent.keyDown(box, { key: "ContextMenu" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Assign to…" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Dan Kim" }));

    await waitFor(() => expect(apiMocks.replacePlayerAnchors).toHaveBeenCalledOnce());
    const [anchor] = apiMocks.replacePlayerAnchors.mock.calls[0]![1];
    expect(anchor).toMatchObject({ frame: 0, player_id: "b2", kind: "identity" });
    expect(anchor!.image_x).toBeGreaterThan(detection.x1);
    expect(anchor!.image_x).toBeLessThan(detection.x2);
    expect(anchor!.image_y).toBeGreaterThan(detection.y1);
    expect(anchor!.image_y).toBeLessThan(detection.y2);
    expect(anchor!.image_x < smaller.x1 || anchor!.image_x > smaller.x2).toBe(true);
  });

  it("disables assignment by keyboard when smaller boxes cover the entire target", async () => {
    const tracking = trackingAtStart("a1");
    tracking.frames[0]!.detections.push(
      { ...detection, x2: 0.31, player_id: null },
      { ...detection, x1: 0.29, player_id: null },
    );
    apiMocks.getPlayerTrackingFrames.mockResolvedValue(tracking);
    renderAnnotateWorkspace();
    const box = await screen.findByRole("button", { name: "Anna Bright (Observed)" });
    box.focus();
    fireEvent.keyDown(box, { key: "ContextMenu" });
    const assign = screen.getByRole("menuitem", { name: "Assign to…" });
    expect(assign.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(assign);
    expect(screen.queryByRole("menu", { name: "Assign to" })).toBeNull();
    const hide = screen.getByRole("menuitem", { name: "Not a player: hide" });
    expect(hide.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(hide);
    expect(apiMocks.replacePlayerAnchors).not.toHaveBeenCalled();
  });

  it.each([null, "a1"])(
    "hides a box as not a Player from the menu (assigned to %s)",
    async (playerId) => {
      apiMocks.getPlayerAnchors.mockResolvedValue([identityAnchor]);
      apiMocks.getPlayerTrackingFrames.mockResolvedValue(trackingAtStart(playerId));
      const { container } = renderAnnotateWorkspace();
      const box = await screen.findByRole("button", {
        name: playerId ? "Anna Bright (Observed)" : "Unassigned (Unknown)",
      });
      mockLayerRect(container.querySelector<HTMLElement>(".player-layer")!);
      const click = { button: 2, clientX: 310, clientY: 300 };
      fireEvent.pointerDown(box, { ...click, pointerId: 1 });
      fireEvent.contextMenu(box, click);
      const actions = within(screen.getByRole("menu", { name: "Player box actions" }));
      fireEvent.click(actions.getByRole("menuitem", { name: "Not a player: hide" }));
      await waitFor(() =>
        expect(apiMocks.replacePlayerAnchors).toHaveBeenCalledWith(MATCH.id, [
          identityAnchor,
          { frame: 0, player_id: null, kind: "ignore", image_x: 0.31, image_y: 0.6 },
        ]),
      );
    },
  );

  it.each(["Ctrl-click", "touch long press"])(
    "opens with %s without assigning the selected Player",
    async (gesture) => {
      apiMocks.getPlayerTrackingFrames.mockResolvedValue(trackingAtStart(null));
      const { container, video } = renderWorkspace("calibrate");
      fireEvent.click(screen.getByRole("tab", { name: "Players" }));
      const box = await screen.findByRole("button", { name: "Unassigned (Unknown)" });
      expect(screen.getByRole("button", { name: "Anna Bright" }).getAttribute("aria-pressed")).toBe(
        "true",
      );
      Object.defineProperty(video, "paused", { value: false, configurable: true });
      const pause = vi.spyOn(video, "pause");
      mockLayerRect(container.querySelector<HTMLElement>(".player-layer")!);
      const pointer = {
        button: 0,
        pointerId: 1,
        pointerType: gesture === "Ctrl-click" ? "mouse" : "touch",
        ctrlKey: gesture === "Ctrl-click",
        clientX: 300,
        clientY: 250,
      };
      fireEvent.pointerDown(box, pointer);
      fireEvent.contextMenu(box, pointer);
      fireEvent.pointerUp(box, pointer);
      expect(screen.getByRole("menu", { name: "Player box actions" })).toBeTruthy();
      expect(pause).toHaveBeenCalledOnce();
      expect(apiMocks.replacePlayerAnchors).not.toHaveBeenCalled();
    },
  );

  it("still assigns the selected Player after an ordinary touch tap", async () => {
    apiMocks.getPlayerTrackingFrames.mockResolvedValue(trackingAtStart(null));
    const { container } = renderWorkspace("calibrate");
    fireEvent.click(screen.getByRole("tab", { name: "Players" }));
    const box = await screen.findByRole("button", { name: "Unassigned (Unknown)" });
    mockLayerRect(container.querySelector<HTMLElement>(".player-layer")!);
    const tap = { button: 0, pointerId: 1, pointerType: "touch", clientX: 300, clientY: 250 };
    fireEvent.pointerDown(box, tap);
    fireEvent.pointerUp(box, tap);
    await waitFor(() =>
      expect(apiMocks.replacePlayerAnchors).toHaveBeenCalledExactlyOnceWith(MATCH.id, [
        identityAnchor,
      ]),
    );
  });

  it("keeps the next Player's menu open while the last label is still solving", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => void vi.useRealTimers());
    apiMocks.getPlayerTrackingFrames.mockImplementation(async () => {
      const tracking = trackingAtStart(null);
      const other = { ...detection, x1: 0.65, x2: 0.75, foot_x: 0.7, player_id: null };
      tracking.frames[0]!.detections.push(other);
      return { ...tracking, solve: "solving" };
    });
    renderAnnotateWorkspace();
    const assign = async (box: HTMLElement, name: string) => {
      box.focus();
      fireEvent.keyDown(box, { key: "ContextMenu" });
      fireEvent.click(screen.getByRole("menuitem", { name: "Assign to…" }));
      // Tracking is read again every second while it solves, and each read is a new object.
      const reads = apiMocks.getPlayerTrackingFrames.mock.calls.length;
      await act(async () => vi.advanceTimersByTimeAsync(1100));
      expect(apiMocks.getPlayerTrackingFrames.mock.calls.length).toBeGreaterThan(reads);
      fireEvent.click(screen.getByRole("menuitem", { name }));
    };

    const [first] = await screen.findAllByRole("button", { name: "Unassigned (Unknown)" });
    await assign(first!, "Anna Bright");
    // The label shows at once, and the other box can be named without waiting for the solve.
    expect(screen.getByRole("button", { name: /^Anna Bright \(/ })).toBeTruthy();
    await assign(screen.getByRole("button", { name: "Unassigned (Unknown)" }), "Dan Kim");
    expect(screen.getByRole("button", { name: /^Dan Kim \(/ })).toBeTruthy();
    await waitFor(() =>
      expect(apiMocks.replacePlayerAnchors).toHaveBeenLastCalledWith(MATCH.id, [
        expect.objectContaining({ player_id: "a1", kind: "identity" }),
        expect.objectContaining({ player_id: "b2", kind: "identity" }),
      ]),
    );
  });

  it("expires the Player box menu when the playhead leaves its tracking snapshot", async () => {
    apiMocks.getPlayerTrackingFrames.mockResolvedValue(trackingAtStart("a1"));
    renderAnnotateWorkspace();
    const box = await screen.findByRole("button", { name: "Anna Bright (Observed)" });
    box.focus();
    fireEvent.keyDown(box, { key: "ContextMenu" });
    expect(screen.getByRole("menu", { name: "Player box actions" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.queryByRole("menu", { name: "Player box actions" })).toBeNull();
    expect(apiMocks.replacePlayerAnchors).not.toHaveBeenCalled();
  });

  it.each(["Enter", " "])(
    "opens by keyboard activation with %j and returns from Assign to",
    async (key) => {
      apiMocks.getPlayerTrackingFrames.mockResolvedValue(trackingAtStart(null));
      renderAnnotateWorkspace();
      const box = await screen.findByRole("button", { name: "Unassigned (Unknown)" });
      fireEvent.click(box, { detail: 1 });
      expect(screen.queryByRole("menu")).toBeNull();

      box.focus();
      fireEvent.keyDown(box, { key, repeat: true });
      expect(screen.queryByRole("menu")).toBeNull();
      fireEvent.keyDown(box, { key });
      const assign = screen.getByRole("menuitem", { name: "Assign to…" });
      expect(fireEvent.keyDown(assign, { key, repeat: true })).toBe(false);
      fireEvent.click(assign);
      const player = screen.getByRole("menuitem", { name: "Anna Bright" });
      expect(fireEvent.keyDown(player, { key, repeat: true })).toBe(false);
      fireEvent.click(screen.getByRole("menuitem", { name: "Back" }));
      expect(screen.getByRole("menu", { name: "Player box actions" })).toBeTruthy();
      expect(apiMocks.replacePlayerAnchors).not.toHaveBeenCalled();
    },
  );

  it("saves the moved foot dot as a position anchor only after the drop", async () => {
    apiMocks.getPlayerAnchors.mockResolvedValue([identityAnchor]);
    apiMocks.getPlayerTrackingFrames.mockResolvedValue(trackingAtStart("a1"));
    const { container } = renderAnnotateWorkspace();
    const box = await screen.findByRole("button", { name: "Anna Bright (Observed)" });
    const layer = container.querySelector<HTMLElement>(".player-layer")!;
    mockLayerRect(layer);
    box.focus();
    const startMove = () => {
      fireEvent.keyDown(box, { key: "F10", shiftKey: true });
      fireEvent.click(screen.getByRole("menuitem", { name: "Move feet…" }));
    };
    startMove();
    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByText("Click to place feet. Esc to cancel.")).toBeNull();
    expect(apiMocks.replacePlayerAnchors).not.toHaveBeenCalled();

    startMove();
    fireEvent.blur(box, { relatedTarget: document.body });
    expect(screen.queryByText("Click to place feet. Esc to cancel.")).toBeNull();
    expect(apiMocks.replacePlayerAnchors).not.toHaveBeenCalled();

    startMove();
    fireEvent.pointerMove(layer, { pointerId: 2, clientX: 400, clientY: 375 });
    expect(screen.getByRole("button", { name: "Anna Bright foot position" }).style.left).toBe(
      "40%",
    );
    expect(apiMocks.replacePlayerAnchors).not.toHaveBeenCalled();

    const drop = { button: 0, pointerId: 2, clientX: 400, clientY: 375 };
    fireEvent.pointerDown(layer, drop);
    fireEvent.blur(box, { relatedTarget: document.body });
    fireEvent.pointerUp(layer, drop);
    await waitFor(() =>
      expect(apiMocks.replacePlayerAnchors).toHaveBeenCalledWith(MATCH.id, [
        { ...identityAnchor, kind: "position", image_x: 0.4, image_y: 0.75 },
      ]),
    );
  });
});

const rallyActions: [string, string?, string?][] = [
  ["Rally start at playhead", "Shift+I"],
  ["Rally end at playhead", "Shift+O"],
  ["Split Rally at playhead", "Meta+K Control+K", "⌘K / Ctrl+K"],
  ["Insert Unseen Rally after", "Shift+U"],
  ["Add Adjustment after this Rally"],
  ["Delete Rally", "Shift+Backspace"],
  ["Mark Done", "Enter"],
  ["Fit Rally"],
  ["Edit Score called", "Shift+S"],
];

describe("Workspace context menus", () => {
  it("opens the same menu on Rally clips and rows, selects without seeking, and dismisses it", async () => {
    const games = sampleGames();
    games[0]!.rallies.push(newRally(2));
    const { video, container } = renderAnnotateWorkspace(games);
    const playhead = video.currentTime;
    const clip = await screen.findByTitle(/^Game 1 Rally 1: frames 100–300 \(/);
    const row = within(container.querySelector<HTMLElement>(".rally-list")!).getByRole("button", {
      name: /R2/,
    });
    let menu = openContextMenu(clip, "Rally actions");
    expectMenuItems(menu, rallyActions);
    expect(clip.getAttribute("aria-pressed")).toBe("true");
    expect(video.currentTime).toBe(playhead);

    const first = menu.getByRole("menuitem", { name: "Rally start at playhead" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "End" });
    const score = menu.getByRole("menuitem", { name: "Edit Score called" });
    expect(document.activeElement).toBe(score);
    fireEvent.keyDown(score, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(clip);
    expect(clip.getAttribute("aria-pressed")).toBe("true");

    menu = openContextMenu(row, "Rally actions");
    expectMenuItems(menu, rallyActions);
    expect(row.getAttribute("aria-pressed")).toBe("true");
    expect(clip.getAttribute("aria-pressed")).toBe("false");
    expect(video.currentTime).toBe(playhead);
    const fit = menu.getByRole("menuitem", { name: "Fit Rally" });
    expect(fit.getAttribute("aria-disabled")).toBe("true");
    expect(fit.title).toBe("Select a framed Rally first");
    fireEvent.click(fit);
    expect(screen.queryByRole("menu")).toBeTruthy();
    fireEvent.click(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("explains why an open Rally's start can't move past its first Shot", async () => {
    const games = sampleGames();
    games[0]!.rallies[0]!.end_frame = null;
    renderAnnotateWorkspace(games);
    const clip = await screen.findByTitle(/^Game 1 Rally 1: frames 100–open \(/);
    for (let step = 0; step < 3; step++) {
      fireEvent.keyDown(window, { key: "ArrowRight", shiftKey: true });
    }
    const menu = openContextMenu(clip, "Rally actions");
    const start = menu.getByRole("menuitem", { name: "Rally start at playhead" });
    expect(start.getAttribute("aria-disabled")).toBe("true");
    expect(start.title).toBe("A Rally must start at or before its first Shot (frame 120)");
    fireEvent.click(start);
    expect(apiMocks.replaceGames).not.toHaveBeenCalled();
  });

  it("selects a Shot or Observation Gap and flips its parity with the existing command", async () => {
    const games = sampleGames();
    const rally = games[0]!.rallies[0]!;
    rally.entries.splice(1, 0, { type: "gap", missing: "odd" });
    const { video } = renderAnnotateWorkspace(games);
    const playhead = video.currentTime;
    const pin = await screen.findByRole("button", { name: "Shot 2 at frame 180" });
    const gap = screen.getByRole("button", { name: "odd gap" });
    const shotMenu = openContextMenu(pin, "Shot actions");
    expectMenuItems(shotMenu, [
      ["Delete Shot", "Backspace"],
      ["Odd Observation Gap after", "G"],
      ["Even Observation Gap after", "Shift+G"],
      ["Swap hitter to partner", "X"],
      ["Switch hitter’s Team", "Shift+H"],
    ]);
    expect(pin.getAttribute("aria-pressed")).toBe("true");
    expect(video.currentTime).toBe(playhead);

    const gapMenu = openContextMenu(gap, "Observation Gap actions");
    expectMenuItems(gapMenu, [
      ["Delete Observation Gap", "Backspace"],
      ["Change to even", "Shift+G"],
    ]);
    expect(gap.getAttribute("aria-pressed")).toBe("true");
    expect(pin.getAttribute("aria-pressed")).toBe("false");
    expect(video.currentTime).toBe(playhead);
    fireEvent.click(gapMenu.getByRole("menuitem", { name: "Change to even" }));
    expect(screen.getByText("Gap is now even")).toBeTruthy();
    const evenGap = screen.getByRole("button", { name: "even gap" });
    expectMenuItems(openContextMenu(evenGap, "Observation Gap actions"), [
      ["Delete Observation Gap", "Backspace"],
      ["Change to odd", "G"],
    ]);
  });

  it.each(["annotate", "calibrate", "review"] as const)(
    "shows the right Segment, Rally and empty lane availability in %s",
    async (workspace) => {
      const { container, video } = renderWorkspace(workspace);
      vi.spyOn(container.querySelector(".ruler")!, "getBoundingClientRect").mockReturnValue(
        DOMRect.fromRect({ width: 1200 }),
      );
      const segment = await screen.findByRole("button", {
        name: "Main View Play Segment, frames 0–600",
      });
      const row = container.querySelector<HTMLButtonElement>(".r-row")!;
      const playhead = video.currentTime;
      const segmentMenu = openContextMenu(segment, "Play Segment actions");
      expectMenuItems(segmentMenu, [
        ["Set Main View", "1"],
        ["Set Sideline View", "2"],
        ["Delete Play Segment", "Backspace"],
        ["Play Segment start at playhead", "Shift+I"],
        ["Play Segment end at playhead", "Shift+O"],
        ["Split Play Segment at playhead", "Meta+K Control+K", "⌘K / Ctrl+K"],
      ]);
      expect(segment.getAttribute("aria-pressed")).toBe("true");
      for (const option of segmentMenu.getAllByRole("menuitem")) {
        const reason =
          workspace !== "calibrate"
            ? "Available in Calibrate"
            : option.textContent?.startsWith("Split Play Segment")
              ? "Move the playhead past this Play Segment’s first frame"
              : "";
        expect(option.getAttribute("aria-disabled")).toBe(reason ? "true" : null);
        expect(option.title).toBe(reason);
      }
      if (workspace !== "calibrate") {
        fireEvent.click(segmentMenu.getByRole("menuitem", { name: "Delete Play Segment" }));
      }
      expect(apiMocks.replacePlaySegments).not.toHaveBeenCalled();

      const rallyMenu = openContextMenu(row, "Rally actions");
      const done = rallyMenu.getByRole("menuitem", { name: "Mark Done" });
      expect(done.getAttribute("aria-disabled")).toBe(workspace === "annotate" ? null : "true");
      expect(done.title).toBe(workspace === "annotate" ? "" : "Available in Annotate");

      const laneMenu = openContextMenu(
        container.querySelector(".lane.segments")!,
        "Timeline actions",
      );
      expectMenuItems(laneMenu, [
        ["Fit Rally"],
        ["Fit video"],
        ["Rally start at playhead", "Shift+I"],
        ["End selected Rally at playhead", "Shift+O"],
        ["Play Segment start at playhead", "Shift+I"],
      ]);
      expect(
        laneMenu.getByRole("menuitem", { name: "Fit Rally" }).getAttribute("aria-disabled"),
      ).toBe(workspace === "calibrate" ? "true" : null);
      expect(
        laneMenu.getByRole("menuitem", { name: "Fit video" }).getAttribute("aria-disabled"),
      ).toBeNull();
      expect(laneMenu.getByRole("menuitem", { name: "Rally start at playhead" }).title).toBe(
        workspace === "annotate" ? "" : "Available in Annotate",
      );
      expect(laneMenu.getByRole("menuitem", { name: "End selected Rally at playhead" }).title).toBe(
        workspace === "annotate"
          ? "Move the playhead to or after this Rally’s start"
          : "Available in Annotate",
      );
      expect(laneMenu.getByRole("menuitem", { name: "Play Segment start at playhead" }).title).toBe(
        workspace === "calibrate" ? "" : "Available in Calibrate",
      );
      expect(row.getAttribute("aria-pressed")).toBe("true");
      expect(video.currentTime).toBe(playhead);
    },
  );

  it("un-Dones a Done Rally from its context menu, keeps it selected, and undoes with ⌘Z", async () => {
    const games = sampleGames();
    games[0]!.rallies[0]!.status = "done";
    games[0]!.rallies.push(newRally(2));
    renderAnnotateWorkspace(games);
    const clip = await screen.findByTitle(/^Game 1 Rally 1: frames 100–300 \(/);
    const menu = openContextMenu(clip, "Rally actions");
    expectMenuItems(
      menu,
      rallyActions.map((item) => (item[0] === "Mark Done" ? ["Mark In progress"] : item)),
    );
    fireEvent.click(menu.getByRole("menuitem", { name: "Mark In progress" }));
    expect(screen.getByText("G1 R1 In progress")).toBeTruthy();
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalledTimes(1));
    const saved = apiMocks.replaceGames.mock.lastCall![1];
    expect(saved[0]!.rallies[0]!.status).toBe("in_progress");
    expect(clip.getAttribute("aria-pressed")).toBe("true");

    expectMenuItems(openContextMenu(clip, "Rally actions"), rallyActions);
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.keyDown(window, { key: "z", metaKey: true });
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenLastCalledWith(MATCH.id, games));
  });

  it("adds an Adjustment from a Rally row's menu, edits it in place, and undoes each step", async () => {
    const games = sampleGames();
    games[0]!.rallies.push(newRally(2));
    const { container } = renderAnnotateWorkspace(games);
    const list = within(container.querySelector<HTMLElement>(".rally-list")!);
    const r1 = await list.findByRole("button", { name: /R1/ });
    const menu = openContextMenu(r1, "Rally actions");
    fireEvent.click(menu.getByRole("menuitem", { name: "Add Adjustment after this Rally" }));
    const row = await list.findByRole("group", { name: "Technical Foul after Rally 1" });
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalledTimes(1));
    expect(apiMocks.replaceGames.mock.lastCall![1][0]!.adjustments).toEqual([
      expect.objectContaining({ kind: "technical_foul", after_rally: 1 }),
    ]);

    fireEvent.click(within(row).getByRole("radio", { name: "Retired" }));
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalledTimes(2));
    expect(apiMocks.replaceGames.mock.lastCall![1][0]!.adjustments?.[0]?.kind).toBe("retirement");

    fireEvent.keyDown(window, { key: "z", metaKey: true });
    expect(await list.findByRole("group", { name: "Technical Foul after Rally 1" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "z", metaKey: true });
    await waitFor(() => expect(list.queryByRole("group")).toBeNull());
  });

  it("un-Dones the right-clicked Done Rally row, not the selected Rally", async () => {
    const games = sampleGames();
    games[0]!.rallies[0]!.status = "done";
    games[0]!.rallies.push(newRally(2));
    const { container } = renderAnnotateWorkspace(games);
    const list = within(container.querySelector<HTMLElement>(".rally-list")!);
    const r2 = await list.findByRole("button", { name: /R2/ });
    fireEvent.click(r2);
    expect(r2.getAttribute("aria-pressed")).toBe("true");

    const menu = openContextMenu(list.getByRole("button", { name: /R1/ }), "Rally actions");
    fireEvent.click(menu.getByRole("menuitem", { name: "Mark In progress" }));
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalledTimes(1));
    const saved = apiMocks.replaceGames.mock.lastCall![1];
    expect(saved[0]!.rallies[0]!.status).toBe("in_progress");
    expect(saved[0]!.rallies[1]).toEqual(games[0]!.rallies[1]);
  });

  it("un-Dones a Done Rally by clicking its Inspector Status row; Enter only marks Done", async () => {
    const games = sampleGames();
    games[0]!.rallies[0]!.status = "done";
    games[0]!.rallies.push(newRally(2));
    renderAnnotateWorkspace(games);
    const clip = await screen.findByTitle(/^Game 1 Rally 1: frames 100–300 \(/);
    fireEvent.click(clip);
    expect(clip.getAttribute("aria-pressed")).toBe("true");

    // Enter on a Done Rally leaves it Done and moves on.
    fireEvent.keyDown(window, { key: "Enter" });
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalledTimes(1));
    expect(apiMocks.replaceGames.mock.lastCall![1][0]!.rallies[0]!.status).toBe("done");
    expect(clip.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(clip);
    fireEvent.click(screen.getByRole("tab", { name: "Rally" }));
    fireEvent.click(screen.getByRole("button", { name: "Status" }));
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalledTimes(2));
    expect(apiMocks.replaceGames.mock.lastCall![1][0]!.rallies[0]!.status).toBe("in_progress");
    expect(clip.getAttribute("aria-pressed")).toBe("true");
    const statusValue = screen.getByText("In progress");
    expect(statusValue.querySelector(".status-mark.in_progress")).toBeTruthy();

    // Clicking Status on a Rally that is not Done only moves the field cursor: no edit, no message.
    fireEvent.click(screen.getByRole("button", { name: "Status" }));
    await act(async () => {});
    expect(screen.getByText("In progress").querySelector(".status-mark.in_progress")).toBeTruthy();
    expect(screen.queryByText(/is not Done/)).toBeNull();
    expect(apiMocks.replaceGames).toHaveBeenCalledTimes(2);
  });

  it("deletes the right-clicked Shot with the same save, status and undo as Backspace", async () => {
    const games = sampleGames();
    renderAnnotateWorkspace(games);
    const pin = await screen.findByRole("button", { name: "Shot 2 at frame 180" });
    const menu = openContextMenu(pin, "Shot actions");
    fireEvent.click(menu.getByRole("menuitem", { name: "Delete Shot" }));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByText("Shot deleted")).toBeTruthy();
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalledTimes(1));
    const edited = apiMocks.replaceGames.mock.lastCall![1];
    expect(edited[0]!.rallies[0]!.entries).toHaveLength(1);
    expect(edited[0]!.rallies[0]!.entries[0]).toMatchObject({ contact_frame: observed(120) });

    fireEvent.keyDown(window, { key: "z", metaKey: true });
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenLastCalledWith(MATCH.id, games));
    fireEvent.keyDown(window, { key: "z", metaKey: true });
    expect(screen.getByText("Nothing to undo")).toBeTruthy();
    const restored = screen.getByRole("button", { name: "Shot 2 at frame 180" });
    openContextMenu(restored, "Shot actions");
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.keyDown(window, { key: "Backspace" });
    expect(screen.getByText("Shot deleted")).toBeTruthy();
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenLastCalledWith(MATCH.id, edited));
  });

  it("relabels a Play Segment from its clip menu or with 2 over the segment", async () => {
    const segments: PlaySegment[] = [
      { start_frame: 0, end_frame: 299, camera_view: "main" },
      { start_frame: 400, end_frame: 600, camera_view: "main" },
    ];
    apiMocks.getPlaySegments.mockResolvedValue(segments);
    const { video } = renderWorkspace("calibrate");
    const playhead = video.currentTime;
    const target = await screen.findByRole("button", {
      name: "Main View Play Segment, frames 400–600",
    });
    const menu = openContextMenu(target, "Play Segment actions");
    const markOut = menu.getByRole("menuitem", { name: "Play Segment end at playhead" });
    expect(markOut.getAttribute("aria-disabled")).toBe("true");
    expect(markOut.title).toBe("Move the playhead to or after this Play Segment’s start");
    fireEvent.click(menu.getByRole("menuitem", { name: "Set Sideline View" }));
    const changed = [segments[0]!, { ...segments[1]!, camera_view: "sideline" }];
    expect(screen.getByText("Sideline View Play Segment, frames 400–600")).toBeTruthy();
    expect(video.currentTime).toBe(playhead);
    await waitFor(() =>
      expect(apiMocks.replacePlaySegments).toHaveBeenCalledExactlyOnceWith(MATCH.id, changed),
    );

    fireEvent.keyDown(window, { key: "z", metaKey: true });
    await waitFor(() =>
      expect(apiMocks.replacePlaySegments).toHaveBeenLastCalledWith(MATCH.id, segments),
    );
    fireEvent.keyDown(window, { key: "ArrowRight", altKey: true });
    const keyFrame = video.currentTime;
    fireEvent.keyDown(window, { key: "2" });
    expect(screen.getByText("Sideline View Play Segment, frames 400–600")).toBeTruthy();
    expect(video.currentTime).toBe(keyFrame);
    await waitFor(() =>
      expect(apiMocks.replacePlaySegments).toHaveBeenLastCalledWith(MATCH.id, changed),
    );
  });

  it("splits the targeted Play Segment without seeking when the playhead is inside it", async () => {
    const first: PlaySegment = { start_frame: 0, end_frame: 80, camera_view: "main" };
    const second: PlaySegment = { start_frame: 100, end_frame: 200, camera_view: "sideline" };
    apiMocks.getPlaySegments.mockResolvedValue([first, second]);
    const { video } = renderWorkspace("calibrate");
    const target = await screen.findByRole("button", {
      name: "Sideline View Play Segment, frames 100–200",
    });
    fireEvent.keyDown(window, { key: "ArrowRight", shiftKey: true });
    const blocked = openContextMenu(target, "Play Segment actions").getByRole("menuitem", {
      name: "Split Play Segment at playhead",
    });
    expect(blocked.title).toBe("Move the playhead inside this Play Segment");
    fireEvent.click(blocked);
    expect(apiMocks.replacePlaySegments).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });

    fireEvent.keyDown(window, { key: "ArrowRight", shiftKey: true });
    const playhead = video.currentTime;
    const split = openContextMenu(target, "Play Segment actions").getByRole("menuitem", {
      name: "Split Play Segment at playhead",
    });
    expect(split.getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(split);
    await waitFor(() =>
      expect(apiMocks.replacePlaySegments).toHaveBeenCalledExactlyOnceWith(MATCH.id, [
        first,
        { ...second, end_frame: 119 },
        { ...second, start_frame: 120 },
      ]),
    );
    expect(video.currentTime).toBe(playhead);
  });

  it("keeps Play Segment shortcuts tied to the playhead and pending segment after clip clicks", async () => {
    const first: PlaySegment = { start_frame: 100, end_frame: 200, camera_view: "main" };
    const second: PlaySegment = { start_frame: 450, end_frame: 650, camera_view: "main" };
    apiMocks.getPlaySegments.mockResolvedValue([first, second]);
    const { container } = renderWorkspace("calibrate");
    vi.spyOn(container.querySelector(".ruler")!, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ width: 1200 }),
    );
    const clip = await screen.findByTitle("Main View Play Segment, frames 100–200");
    fireEvent.pointerDown(clip, { pointerId: 1, clientX: 150 });
    fireEvent.pointerUp(clip, { pointerId: 1, clientX: 150 });
    expect(clip.getAttribute("aria-pressed")).toBe("true");
    for (let step = 0; step < 3; step++) {
      fireEvent.keyDown(window, { key: "ArrowRight", shiftKey: true });
    }
    fireEvent.keyDown(window, { key: "I", shiftKey: true });
    expect(
      screen.getByText("Main View Play Segment from frame 330: Shift+O on its last frame"),
    ).toBeTruthy();
    expect(apiMocks.replacePlaySegments).not.toHaveBeenCalled();

    const laterClip = screen.getByTitle("Main View Play Segment, frames 450–650");
    fireEvent.pointerDown(laterClip, { pointerId: 2, clientX: 500 });
    fireEvent.pointerUp(laterClip, { pointerId: 2, clientX: 500 });
    expect(laterClip.getAttribute("aria-pressed")).toBe("true");
    fireEvent.keyDown(window, { key: "2" });
    expect(screen.getByText("Pending: Sideline View")).toBeTruthy();
    fireEvent.keyDown(window, { key: "O", shiftKey: true });
    await waitFor(() =>
      expect(apiMocks.replacePlaySegments).toHaveBeenCalledExactlyOnceWith(MATCH.id, [
        first,
        { start_frame: 330, end_frame: 449, camera_view: "sideline" },
        second,
      ]),
    );
  });

  it("splits a Rally via ⌘K and context menu, autosaves, shows reasons when unavailable, and undoes in one step", async () => {
    const games = sampleGames();
    const { container } = renderAnnotateWorkspace(games);
    const rallyList = container.querySelector<HTMLElement>(".rally-list")!;
    const rallyRow = await within(rallyList).findByRole("button", { name: /R1/ });

    // With no Rally selected, ⌘K is a no-op with a status-bar reason.
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(screen.getByText("Select a Rally first")).toBeTruthy();
    expect(apiMocks.replaceGames).not.toHaveBeenCalled();

    // Right-click Rally 1 while playhead is at frame 0 (before start 100): Split Rally is disabled with reason.
    const menuAtZero = openContextMenu(rallyRow, "Rally actions");
    const splitDisabled = menuAtZero.getByRole("menuitem", { name: "Split Rally at playhead" });
    expect(splitDisabled.getAttribute("aria-disabled")).toBe("true");
    expect(splitDisabled.title).toBe("Move the playhead past this Rally’s start (frame 100)");
    fireEvent.keyDown(splitDisabled, { key: "Escape" });

    // Select Rally 1 (seeks to Shot 1 at frame 120) and step +60 frames to Shot 2 at frame 180.
    fireEvent.click(rallyRow);
    fireEvent.click(rallyRow); // click once to deselect, then once to select & seek to 120
    fireEvent.keyDown(window, { key: "ArrowRight", shiftKey: true });

    // Split with ⌘K at frame 180 (repeat press must not cascade into a second split):
    // R1 is 100–179 (Shot 120), R2 is 180–300 (Shot 180).
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    fireEvent.keyDown(window, { key: "k", metaKey: true, repeat: true });
    expect(screen.getByText("Split Rally: G1 R1 (100–179) and G1 R2 (180–300)")).toBeTruthy();
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalledTimes(1));
    const afterSplit = apiMocks.replaceGames.mock.lastCall![1];
    expect(afterSplit[0]!.rallies.map((r) => [r.number, r.start_frame, r.end_frame])).toEqual([
      [1, 100, 179],
      [2, 180, 300],
    ]);

    // One undo step restores the original Rally exactly.
    fireEvent.keyDown(window, { key: "z", metaKey: true });
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenLastCalledWith(MATCH.id, games));
    expect(within(rallyList).getAllByRole("button", { name: /R\d/ })).toHaveLength(1);

    // Split from the Rally clip context menu at frame 180 produces the same result and undoes cleanly.
    const clip = await screen.findByTitle(/^Game 1 Rally 1: frames 100–300 \(/);
    const menuInside = openContextMenu(clip, "Rally actions");
    const splitEnabled = menuInside.getByRole("menuitem", { name: "Split Rally at playhead" });
    expect(splitEnabled.getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(splitEnabled);
    expect(screen.getByText("Split Rally: G1 R1 (100–179) and G1 R2 (180–300)")).toBeTruthy();
    await waitFor(() =>
      expect(apiMocks.replaceGames).toHaveBeenLastCalledWith(MATCH.id, afterSplit),
    );

    // Undo and split from the Rallies panel row context menu (enabled state).
    fireEvent.keyDown(window, { key: "z", metaKey: true });
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenLastCalledWith(MATCH.id, games));
    const restoredRow = within(rallyList).getByRole("button", { name: /R1/ });
    const rowMenu = openContextMenu(restoredRow, "Rally actions");
    const rowSplit = rowMenu.getByRole("menuitem", { name: "Split Rally at playhead" });
    expect(rowSplit.getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(rowSplit);
    await waitFor(() =>
      expect(apiMocks.replaceGames).toHaveBeenLastCalledWith(MATCH.id, afterSplit),
    );
  });

  it("starts the next Game at the playhead with Shift+Enter, merges it back from the Games lane, and undoes both", async () => {
    const games = sampleGames();
    games[0] = {
      ...games[0]!,
      start_frame: 0,
      end_frame: 1199,
      rallies: [...games[0]!.rallies, { ...newRally(2, 600), end_frame: 800 }],
    };
    const { container } = renderAnnotateWorkspace(games);
    const rallyList = container.querySelector<HTMLElement>(".rally-list")!;
    const rows = await within(rallyList).findAllByRole("button", { name: /R\d/ });

    // Inside Rally 1 (the playhead is on its first Shot), the next Game can't start.
    fireEvent.click(rows[0]!);
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", shiftKey: true });
    expect(
      screen.getByText(/^The playhead \(frame 120\) is inside G1 R1 \(frames 100–300\)/),
    ).toBeTruthy();
    expect(apiMocks.replaceGames).not.toHaveBeenCalled();

    // At Rally 2's start it can: Game 1 ends just before, and Rally 2 moves into Game 2.
    fireEvent.click(rows[1]!);
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", shiftKey: true });
    expect(
      screen.getByText(
        "Game 2 starts at frame 600; Game 1 ends at frame 599; 1 Rally moved into it",
      ),
    ).toBeTruthy();
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalledTimes(1));
    const split = apiMocks.replaceGames.mock.lastCall![1];
    expect(split.map((g) => [g.number, g.start_frame, g.end_frame, g.rallies.length])).toEqual([
      [1, 0, 599, 1],
      [2, 600, 1199, 1],
    ]);

    // Merge Game 2 back from its span's menu on the Games lane.
    const game2 = await screen.findByLabelText("Game 2: frames 600–1199");
    const menu = openContextMenu(game2, "Game actions");
    fireEvent.click(menu.getByRole("menuitem", { name: "Merge into previous Game" }));
    expect(screen.getByText("Game 2 merged into Game 1 (⌘Z to undo)")).toBeTruthy();
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalledTimes(2));
    const merged = apiMocks.replaceGames.mock.lastCall![1];
    expect(merged.map((g) => [g.number, g.start_frame, g.end_frame, g.rallies.length])).toEqual([
      [1, 0, 1199, 2],
    ]);

    fireEvent.keyDown(window, { key: "z", metaKey: true });
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenLastCalledWith(MATCH.id, split));
    fireEvent.keyDown(window, { key: "z", metaKey: true });
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenLastCalledWith(MATCH.id, games));
  });

  it("caps Game 1's end to the server's video_frames when container duration runs longer", async () => {
    // Video duration is 20s (1200 frames), while OpenCV reports 1195 frames (0..1194).
    renderWorkspace("annotate", [], { match: { ...MATCH, video_frames: 1195 } });
    await screen.findByText(/No Rally selected/);

    fireEvent.keyDown(window, { key: "I", code: "KeyI", shiftKey: true });
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalledTimes(1));
    const saved = apiMocks.replaceGames.mock.lastCall![1];
    expect(saved.map((g) => [g.number, g.start_frame, g.end_frame])).toEqual([[1, 0, 1194]]);
  });

  it("closes an open Rally inline editor when clicking a Game span on the Games lane", async () => {
    const games = sampleGames();
    games[0] = { ...games[0]!, start_frame: 0, end_frame: 1199 };
    const { container } = renderAnnotateWorkspace(games);
    const rallyList = container.querySelector<HTMLElement>(".rally-list")!;
    fireEvent.click(await within(rallyList).findByRole("button", { name: /R1/ }));

    fireEvent.keyDown(window, { key: "S", code: "KeyS", shiftKey: true });
    expect(screen.getByRole("textbox", { name: "Serving score" })).toBeTruthy();

    fireEvent.click(screen.getByLabelText("Game 1: frames 0–1199"));
    expect(screen.queryByRole("group", { name: "Score called" })).toBeNull();
  });

  it("splits a non-G1-R1 Rally (G2 R2) from its context menu without touching earlier Rallies", async () => {
    const g1r1 = sampleGames()[0]!.rallies[0]!;
    const g2r1 = { ...newRally(1, 350), end_frame: 420 };
    const g2r2 = { ...newRally(2, 450), end_frame: 650 };
    const games: Game[] = [
      { number: 1, start_frame: null, end_frame: null, rallies: [g1r1] },
      { number: 2, start_frame: null, end_frame: null, rallies: [g2r1, g2r2] },
    ];
    const { container } = renderAnnotateWorkspace(games);
    const clip = await screen.findByTitle(/^Game 2 Rally 2: frames 450–650 \(/);
    // Click G2 R2 (seeks to frame 450), then step +60 frames to 510 (inside G2 R2).
    fireEvent.click(clip);
    fireEvent.keyDown(window, { key: "ArrowRight", shiftKey: true });

    const menu = openContextMenu(clip, "Rally actions");
    fireEvent.click(menu.getByRole("menuitem", { name: "Split Rally at playhead" }));
    expect(screen.getByText("Split Rally: G2 R2 (450–509) and G2 R3 (510–650)")).toBeTruthy();
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalledTimes(1));
    const saved = apiMocks.replaceGames.mock.lastCall![1];
    expect(saved[0]!.rallies).toHaveLength(1);
    expect(saved[1]!.rallies.map((r) => [r.number, r.start_frame, r.end_frame])).toEqual([
      [1, 350, 420],
      [2, 450, 509],
      [3, 510, 650],
    ]);
    expect(
      within(container.querySelector<HTMLElement>(".rally-list")!).getAllByRole("button", {
        name: /R\d/,
      }),
    ).toHaveLength(4);
  });

  it("handles ⌘K before Rallies load and without a video loaded, leaving other Annotate keys ignored while loading", async () => {
    // 1) Before recording loads: ⌘K shows "Wait for Rallies to load", while other keys (e.g. M) stay ignored.
    let resolveGames!: (value: Game[]) => void;
    apiMocks.getGames.mockReturnValueOnce(
      new Promise<Game[]>((resolve) => {
        resolveGames = resolve;
      }),
    );
    const view = render(
      <QueryClientProvider client={new QueryClient()}>
        <Workspace match={MATCH} workspace="annotate" onOpenCalibrate={() => {}} />
      </QueryClientProvider>,
    );
    const addShotEvent = new KeyboardEvent("keydown", { key: "m", cancelable: true });
    window.dispatchEvent(addShotEvent);
    expect(addShotEvent.defaultPrevented).toBe(false);

    const splitWhileLoading = new KeyboardEvent("keydown", {
      key: "k",
      metaKey: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(splitWhileLoading);
    });
    expect(splitWhileLoading.defaultPrevented).toBe(true);
    expect(screen.getByText("Wait for Rallies to load")).toBeTruthy();
    expect(apiMocks.replaceGames).not.toHaveBeenCalled();

    // 2) Once Rallies load, with no video metadata loaded (totalFrames === 0), ⌘K explains "Load the video first".
    await act(async () => {
      resolveGames(sampleGames());
    });
    await within(view.container.querySelector<HTMLElement>(".rally-list")!).findByRole("button", {
      name: /R1/,
    });
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(screen.getByText("Load the video first")).toBeTruthy();
    expect(apiMocks.replaceGames).not.toHaveBeenCalled();
  });

  it("does not split Rallies on ⌘K in Calibrate or Review and explains the no-op in Review", async () => {
    const calibrate = renderWorkspace("calibrate");
    const calibrateRow = await within(
      calibrate.container.querySelector<HTMLElement>(".rally-list")!,
    ).findByRole("button", { name: /R1/ });
    // Select R1 (seeks to frame 120, inside both R1 and the Main View Play Segment 0–600).
    fireEvent.click(calibrateRow);
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(apiMocks.replaceGames).not.toHaveBeenCalled();
    await waitFor(() => expect(apiMocks.replacePlaySegments).toHaveBeenCalledTimes(1));

    cleanup();
    vi.clearAllMocks();

    const review = renderWorkspace("review");
    const reviewRow = await within(
      review.container.querySelector<HTMLElement>(".rally-list")!,
    ).findByRole("button", { name: /R1/ });
    fireEvent.click(reviewRow);
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(
      screen.getByText(
        "Split Rally is available in Annotate; Split Play Segment is available in Calibrate",
      ),
    ).toBeTruthy();
    expect(apiMocks.replaceGames).not.toHaveBeenCalled();
    expect(apiMocks.replacePlaySegments).not.toHaveBeenCalled();
  });

  it("starts and closes a pending Play Segment and ends a selected Play Segment from the lane menu", async () => {
    const first: PlaySegment = { start_frame: 100, end_frame: 200, camera_view: "main" };
    apiMocks.getPlaySegments.mockResolvedValue([first]);
    const { container } = renderWorkspace("calibrate");
    const lane = container.querySelector<HTMLElement>(".lane.segments")!;
    const clip = await screen.findByRole("button", {
      name: "Main View Play Segment, frames 100–200",
    });

    // Step playhead to frame 300 (outside any segment) and start a pending Play Segment via lane menu.
    for (let step = 0; step < 5; step++) {
      fireEvent.keyDown(window, { key: "ArrowRight", shiftKey: true });
    }
    const startMenu = openContextMenu(lane, "Timeline actions");
    fireEvent.click(startMenu.getByRole("menuitem", { name: "Play Segment start at playhead" }));
    expect(
      screen.getByText("Main View Play Segment from frame 300: Shift+O on its last frame"),
    ).toBeTruthy();
    expect(container.querySelector(".seg.pending")).toBeTruthy();
    expect(apiMocks.replacePlaySegments).not.toHaveBeenCalled();

    // Select the earlier clip via its context menu without moving the playhead (still at 300),
    // dismiss, then open the lane menu: both End pending and End selected appear and keep selection.
    openContextMenu(clip, "Play Segment actions");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(clip.getAttribute("aria-pressed")).toBe("true");

    // Step back to frame 240 (after first.start_frame 100, before pending.start 300).
    fireEvent.keyDown(window, { key: "ArrowLeft", shiftKey: true });
    const bothMenu = openContextMenu(lane, "Timeline actions");
    expect(clip.getAttribute("aria-pressed")).toBe("true");
    expect(
      bothMenu.getByRole("menuitem", { name: "End pending Play Segment at playhead" }),
    ).toBeTruthy();
    fireEvent.click(
      bothMenu.getByRole("menuitem", { name: "End selected Play Segment at playhead" }),
    );
    await waitFor(() =>
      expect(apiMocks.replacePlaySegments).toHaveBeenCalledExactlyOnceWith(MATCH.id, [
        { start_frame: 100, end_frame: 240, camera_view: "main" },
      ]),
    );
    // The pending Play Segment is still active; step to 420 and end it from the lane menu.
    expect(container.querySelector(".seg.pending")).toBeTruthy();
    for (let step = 0; step < 3; step++) {
      fireEvent.keyDown(window, { key: "ArrowRight", shiftKey: true });
    }
    const pendingMenu = openContextMenu(lane, "Timeline actions");
    fireEvent.click(
      pendingMenu.getByRole("menuitem", { name: "End pending Play Segment at playhead" }),
    );
    await waitFor(() =>
      expect(apiMocks.replacePlaySegments).toHaveBeenLastCalledWith(MATCH.id, [
        { start_frame: 100, end_frame: 240, camera_view: "main" },
        { start_frame: 300, end_frame: 420, camera_view: "main" },
      ]),
    );
    expect(container.querySelector(".seg.pending")).toBeNull();
  });

  it("ends the selected Rally from the empty lane menu in Annotate", async () => {
    const games = sampleGames();
    games[0]!.rallies[0]!.end_frame = null;
    const { container } = renderAnnotateWorkspace(games);
    const clip = await screen.findByTitle(/^Game 1 Rally 1: frames 100–open \(/);
    const lane = container.querySelector<HTMLElement>(".lane.rallies")!;

    // Select Rally 1 (seeks to Shot 1 at frame 120) and step +120 frames to 240.
    fireEvent.click(clip);
    fireEvent.keyDown(window, { key: "ArrowRight", shiftKey: true });
    fireEvent.keyDown(window, { key: "ArrowRight", shiftKey: true });

    const menu = openContextMenu(lane, "Timeline actions");
    const endRally = menu.getByRole("menuitem", { name: "End selected Rally at playhead" });
    expect(endRally.getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(endRally);
    expect(screen.getByText("G1 R1: frames 100–240")).toBeTruthy();
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalledTimes(1));
    expect(apiMocks.replaceGames.mock.lastCall![1][0]!.rallies[0]!.end_frame).toBe(240);
  });
});

describe("Split Play Segment shortcut", () => {
  const shortcut = { key: "k", metaKey: true };

  it("autosaves both halves in one undo step from Calibrate → Players", async () => {
    const original: PlaySegment = { start_frame: 0, end_frame: 120, camera_view: "sideline" };
    apiMocks.getPlaySegments.mockResolvedValue([original]);
    renderWorkspace("calibrate");
    await screen.findByTitle("Sideline View Play Segment, frames 0–120");
    fireEvent.keyDown(window, shortcut);
    expect(screen.getByText("Move the playhead past this Play Segment’s first frame")).toBeTruthy();
    expect(apiMocks.replacePlaySegments).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("tab", { name: "Players" }));
    fireEvent.keyDown(window, { key: "ArrowRight", shiftKey: true });
    fireEvent.keyDown(window, shortcut);
    fireEvent.keyDown(window, { ...shortcut, repeat: true });
    expect(screen.getByText("Split Play Segment at frame 60")).toBeTruthy();
    await waitFor(() =>
      expect(apiMocks.replacePlaySegments).toHaveBeenCalledExactlyOnceWith(MATCH.id, [
        { ...original, end_frame: 59 },
        { ...original, start_frame: 60 },
      ]),
    );

    fireEvent.keyDown(window, { key: "z", metaKey: true });
    await waitFor(() =>
      expect(apiMocks.replacePlaySegments).toHaveBeenLastCalledWith(MATCH.id, [original]),
    );
    expect(screen.getByTitle("Sideline View Play Segment, frames 0–120")).toBeTruthy();
    fireEvent.keyDown(window, { key: "z", metaKey: true });
    expect(screen.getByText("Nothing to undo")).toBeTruthy();
    expect(apiMocks.replacePlaySegments).toHaveBeenCalledTimes(2);
  });

  it("explains the no-op in review without changing Play Segments", async () => {
    renderWorkspace("review");
    await screen.findByTitle("Main View Play Segment, frames 0–600");
    fireEvent.keyDown(window, { key: "ArrowRight" });
    fireEvent.keyDown(window, shortcut);
    expect(
      screen.getByText(
        "Split Rally is available in Annotate; Split Play Segment is available in Calibrate",
      ),
    ).toBeTruthy();
    expect(apiMocks.replacePlaySegments).not.toHaveBeenCalled();
  });
});

describe("Cloud Player Tracking confirmation in Workspace", () => {
  const segment: PlaySegment = { start_frame: 0, end_frame: 600, camera_view: "main" };
  const pending: PlayerTrackingOut = {
    status: "idle",
    device: "cpu",
    total_segments: 1,
    tracked_segments: 0,
    progress: 0,
    spans: [
      {
        ...segment,
        status: "pending",
        tracked: false,
        mapped: true,
        item_id: null,
        backend: null,
        phase: null,
        cancelling: false,
        error: null,
      },
    ],
    queue: [],
    error: null,
    opposite_end_flip_y_ft: 2,
    solve: { state: "idle", solved_segments: 0, total_segments: 0, error: null },
    ball_event_spans: [],
    ball_model: "wasb-sbdt/pickleball-v1",
    ball_model_warning: null,
    ball_spans: [],
  };
  const queuedCloud: PlayerTrackingOut = {
    ...pending,
    status: "tracking",
    spans: [{ ...pending.spans[0]!, status: "queued", item_id: "cloud-1", backend: "cloud" }],
    queue: [
      {
        ...segment,
        id: "cloud-1",
        match_id: MATCH.id,
        task_kind: "player_layer1",
        status: "queued",
        backend: "cloud",
        phase: null,
      },
    ],
  };
  const allowedEstimate: CloudBatchEstimate = {
    task_kind: "player_layer1",
    gpu: "L4",
    segment_count: 1,
    skipped_segments: 0,
    frames: 151,
    gpu_seconds_per_frame: 0.07,
    basis: "fixed",
    sample_count: 0,
    min_samples_for_median: 5,
    cold_start_seconds: 25,
    compute_gpu_seconds: 10.57,
    estimated_gpu_seconds: 35.57,
    price_per_second_usd: 0.000222,
    estimated_cost_usd: 0.0079,
    estimated_wall_seconds: 36,
    max_batch_cost_usd: 2,
    refused: false,
    refusal_reason: null,
  };

  afterEach(() => {
    act(() => setComputeBackend("local"));
    localStorage.clear();
  });

  it("keeps local tracking immediate without a confirmation dialog", async () => {
    apiMocks.getPlayerTracking.mockResolvedValue(pending);
    apiMocks.trackPlayers.mockResolvedValue(queuedCloud);

    renderWorkspace("calibrate", []);
    fireEvent.click(screen.getByRole("tab", { name: "Players" }));
    await screen.findByText("0/1 tracked");

    fireEvent.click(screen.getByRole("checkbox", { name: "Select Main View · 0–600" }));
    fireEvent.click(screen.getByRole("button", { name: "Track 1 selected" }));
    expect(apiMocks.estimateCloudPlayerTracking).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Track Players on cloud" })).toBeNull();
    expect(apiMocks.trackPlayers).toHaveBeenCalledWith(MATCH.id, {
      task_kind: "player_layer1",
      segments: [segment],
      priority_frame: 0,
      backend: "local",
    });
  });

  it("opens the confirmation dialog before submitting cloud tracking and submits only on confirm", async () => {
    apiMocks.getPlayerTracking.mockResolvedValue(pending);
    apiMocks.estimateCloudPlayerTracking.mockResolvedValue(allowedEstimate);
    apiMocks.trackPlayers.mockResolvedValue(queuedCloud);

    renderWorkspace("calibrate", []);
    fireEvent.click(screen.getByRole("tab", { name: "Players" }));
    await screen.findByText("0/1 tracked");

    fireEvent.change(screen.getByRole("combobox", { name: "Compute Backend" }), {
      target: { value: "cloud" },
    });

    fireEvent.click(screen.getByRole("checkbox", { name: "Select Main View · 0–600" }));
    fireEvent.click(screen.getByRole("button", { name: "Track 1 selected" }));
    const dialog = await screen.findByRole("dialog", { name: "Track Players on cloud" });
    expect(apiMocks.estimateCloudPlayerTracking).toHaveBeenCalledWith(
      MATCH.id,
      { task_kind: "player_layer1", segments: [segment], priority_frame: 0 },
      expect.any(AbortSignal),
    );
    expect(apiMocks.trackPlayers).not.toHaveBeenCalled();
    // The selection waits on the confirmation.
    expect(screen.getByRole("button", { name: "Track 1 selected" })).toBeTruthy();

    fireEvent.click(await within(dialog).findByRole("button", { name: "Track on cloud" }));
    await waitFor(() =>
      expect(apiMocks.trackPlayers).toHaveBeenCalledWith(MATCH.id, {
        task_kind: "player_layer1",
        segments: [segment],
        priority_frame: 0,
        backend: "cloud",
      }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Track Players on cloud" })).toBeNull(),
    );
    expect(screen.getByRole("button", { name: "Track selected" })).toBeTruthy();
  });

  it("refuses over-limit cloud batches without calling trackPlayers and opens Settings", async () => {
    apiMocks.getPlayerTracking.mockResolvedValue(pending);
    apiMocks.estimateCloudPlayerTracking.mockResolvedValue({
      ...allowedEstimate,
      estimated_cost_usd: 3.5,
      refused: true,
      refusal_reason:
        "Estimated cloud cost ($3.50) exceeds the per-batch spending limit ($2.00). Raise the per-batch limit in Settings > Cloud GPU to run this batch.",
    });
    const onOpenSettings = vi.fn<OpenSettings>();

    renderWorkspace("calibrate", [], { onOpenSettings });
    fireEvent.click(screen.getByRole("tab", { name: "Players" }));
    await screen.findByText("0/1 tracked");

    fireEvent.change(screen.getByRole("combobox", { name: "Compute Backend" }), {
      target: { value: "cloud" },
    });

    fireEvent.click(screen.getByRole("checkbox", { name: "Select Main View · 0–600" }));
    fireEvent.click(screen.getByRole("button", { name: "Track 1 selected" }));
    const dialog = await screen.findByRole("dialog", { name: "Track Players on cloud" });
    expect(apiMocks.estimateCloudPlayerTracking).toHaveBeenCalledWith(
      MATCH.id,
      { task_kind: "player_layer1", segments: [segment], priority_frame: 0 },
      expect.any(AbortSignal),
    );
    expect(await within(dialog).findByRole("alert")).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Track on cloud" })).toBeNull();
    expect(apiMocks.trackPlayers).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Open Settings" }));
    expect(onOpenSettings).toHaveBeenCalledExactlyOnceWith("cloud-gpu");
    expect(screen.queryByRole("dialog", { name: "Track Players on cloud" })).toBeNull();
    expect(apiMocks.trackPlayers).not.toHaveBeenCalled();
  });
});

describe("Monitor Ball overlay", () => {
  const mainSegment: PlaySegment = { start_frame: 0, end_frame: 200, camera_view: "main" };
  const sidelineSegment: PlaySegment = {
    start_frame: 201,
    end_frame: 400,
    camera_view: "sideline",
  };

  beforeEach(() => {
    act(() => setShowBallOverlay(true));
    apiMocks.getPlaySegments.mockResolvedValue([mainSegment, sidelineSegment]);
    apiMocks.getPlayerTracking.mockResolvedValue({
      status: "ready",
      device: "cpu",
      total_segments: 2,
      tracked_segments: 2,
      progress: 100,
      spans: [],
      queue: [],
      error: null,
      opposite_end_flip_y_ft: 2,
      solve: { state: "idle", solved_segments: 0, total_segments: 0, error: null },
      ball_event_spans: [],
      ball_model: "wasb-sbdt/pickleball-v1",
      ball_model_warning: null,
      ball_spans: [
        {
          ...mainSegment,
          tracked: true,
          status: "done",
          item_id: null,
          backend: null,
          phase: null,
          cancelling: false,
          error: null,
        },
        {
          ...sidelineSegment,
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
    apiMocks.getBallTrackingFrames.mockImplementation(async (_id, start, end) =>
      start === 0
        ? {
            start_frame: start,
            end_frame: end,
            model: "wasb-sbdt/pickleball-v1",
            frames: [
              {
                frame: 0,
                x: 0.25,
                y: 0.5,
                confidence: 0.9,
                interpolated: false,
                court_x: null,
                court_y: null,
                track_id: 1,
              },
              {
                frame: 1,
                x: 0.3,
                y: 0.48,
                confidence: 0.88,
                interpolated: false,
                court_x: null,
                court_y: null,
                track_id: 1,
              },
              {
                frame: 2,
                x: 0.35,
                y: 0.46,
                confidence: 0.5,
                interpolated: true,
                court_x: null,
                court_y: null,
                track_id: 1,
              },
            ],
          }
        : {
            start_frame: start,
            end_frame: end,
            model: "wasb-sbdt/pickleball-v1",
            frames: [
              {
                frame: 249,
                x: 0.6,
                y: 0.4,
                confidence: 0.92,
                interpolated: false,
                court_x: null,
                court_y: null,
                track_id: 2,
              },
              {
                frame: 250,
                x: 0.65,
                y: 0.38,
                confidence: 0.95,
                interpolated: false,
                court_x: null,
                court_y: null,
                track_id: 2,
              },
            ],
          },
    );
  });

  afterEach(() => {
    act(() => setShowBallOverlay(true));
    localStorage.clear();
  });

  it("toggles the read-only Ball overlay across Main View and Sideline View, persists showBallOverlay, and hides outside Play Segments", async () => {
    const { container } = renderWorkspace("annotate", []);
    const monitor = container.querySelector<HTMLElement>('[data-panel="monitor"]')!;
    const toggle = within(monitor).getByRole("button", { name: "Ball" });
    expect(toggle.textContent).toBe("");
    expect(toggle.querySelector("svg path")?.getAttribute("d")).toBeTruthy();
    expect(toggle.getAttribute("aria-pressed")).toBe("true");

    fireEvent.keyDown(window, { key: "ArrowRight" });
    fireEvent.keyDown(window, { key: "ArrowRight" });
    await waitFor(() => expect(container.querySelector(".ball-track-dot")).not.toBeNull());

    expect(apiMocks.getBallTrackingFrames).toHaveBeenCalledExactlyOnceWith(MATCH.id, 0, 200);
    expect(container.querySelectorAll(".ball-trail-segment")).toHaveLength(2);
    expect(container.querySelector(".ball-track-dot")?.getAttribute("data-interpolated")).toBe(
      "true",
    );

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}").showBallOverlay).toBe(false);
    expect(container.querySelector(".ball-track-layer")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}").showBallOverlay).toBe(true);
    await waitFor(() => expect(container.querySelector(".ball-track-dot")).not.toBeNull());

    fireEvent.keyDown(window, { key: "/" });
    const gotoInput = screen.getByLabelText("Go to a frame number, m:ss or h:mm:ss.sss");
    fireEvent.change(gotoInput, { target: { value: "250" } });
    fireEvent.submit(gotoInput.closest("form")!);
    await waitFor(() => expect(within(monitor).getByText("SIDELINE VIEW")).toBeTruthy());
    await waitFor(() => expect(container.querySelector(".ball-track-dot")).not.toBeNull());
    expect(apiMocks.getBallTrackingFrames).toHaveBeenLastCalledWith(MATCH.id, 201, 400);
    expect(container.querySelectorAll(".ball-trail-segment")).toHaveLength(1);
    expect(container.querySelector(".ball-track-dot")?.getAttribute("data-interpolated")).toBe(
      "false",
    );

    fireEvent.click(toggle);
    expect(container.querySelector(".ball-track-layer")).toBeNull();
    fireEvent.click(toggle);
    await waitFor(() => expect(container.querySelector(".ball-track-dot")).not.toBeNull());

    const callsBeforeGap = apiMocks.getBallTrackingFrames.mock.calls.length;
    fireEvent.keyDown(window, { key: "/" });
    const gapInput = screen.getByLabelText("Go to a frame number, m:ss or h:mm:ss.sss");
    fireEvent.change(gapInput, { target: { value: "500" } });
    fireEvent.submit(gapInput.closest("form")!);
    await waitFor(() => expect(within(monitor).getByText("NOT A PLAY SEGMENT")).toBeTruthy());
    expect(container.querySelector(".ball-track-layer")).toBeNull();
    expect(apiMocks.getBallTrackingFrames).toHaveBeenCalledTimes(callsBeforeGap);
  });

  it.each(["calibrate", "review"] as const)(
    "shows the Ball toggle in the Monitor header in %s",
    async (workspace) => {
      const { container } = renderWorkspace(workspace, []);
      const monitor = container.querySelector<HTMLElement>('[data-panel="monitor"]')!;
      const toggle = within(monitor).getByRole("button", { name: "Ball" });
      expect(toggle.getAttribute("aria-pressed")).toBe("true");
      await waitFor(() => expect(container.querySelector(".ball-track-dot")).not.toBeNull());
    },
  );

  it("renders Timeline ball event ticks and Monitor contact and bounce markers, keeping ticks visible when Ball overlay is toggled off", async () => {
    apiMocks.getBallTrackingEvents.mockResolvedValue({
      events: [
        {
          kind: "contact",
          frame: 1,
          x: 0.25,
          y: 0.5,
          confidence: 0.92,
          hitter_id: "a1",
          hitter_confidence: 0.88,
          hidden_path: [],
        },
        {
          kind: "bounce",
          frame: 2,
          x: 0.35,
          y: 0.46,
          confidence: 0.85,
          court_x: -2.4,
          court_y: 8.5,
        },
        {
          kind: "net_crossing",
          frame: 10,
          x: 0.5,
          y: 0.4,
          confidence: 0.78,
          direction: "near_to_far",
        },
      ],
      model: "wasb-sbdt/pickleball-v1",
      player_solve: "idle",
      ball_solve: "idle",
      event_model: null,
      learned_segments: 0,
      rule_segments: 0,
    });

    const { container } = renderWorkspace("annotate", []);
    const monitor = container.querySelector<HTMLElement>('[data-panel="monitor"]')!;
    const timeline = container.querySelector<HTMLElement>('[data-panel="timeline"]')!;
    const toggle = within(monitor).getByRole("button", { name: "Ball" });

    await waitFor(() =>
      expect(within(timeline).queryAllByRole("button", { name: /at frame/ })).not.toHaveLength(0),
    );
    expect(apiMocks.getBallTrackingEvents).toHaveBeenCalledExactlyOnceWith(MATCH.id);

    const contactTick = within(timeline).getByRole("button", {
      name: "Contact at frame 1, Anna Bright (92%) · wasb-sbdt/pickleball-v1",
    });
    const bounceTick = within(timeline).getByRole("button", {
      name: "Bounce at frame 2 (-2.4, 8.5 ft, 85%) · wasb-sbdt/pickleball-v1",
    });
    const netTick = within(timeline).getByRole("button", {
      name: "Net crossing (near to far) at frame 10 (78%) · wasb-sbdt/pickleball-v1",
    });
    expect(timeline.querySelector(".ball-events-model")?.textContent).toBe(
      "wasb-sbdt/pickleball-v1",
    );
    expect(contactTick.dataset.kind).toBe("contact");
    expect(bounceTick.dataset.kind).toBe("bounce");
    expect(netTick.dataset.kind).toBe("net_crossing");

    const markedFrames = () =>
      [...monitor.querySelectorAll<SVGGElement>(".ball-track-svg [data-frame]")].map(
        (marker) => marker.dataset.frame,
      );
    expect(markedFrames()).toEqual([]);
    fireEvent.click(contactTick);
    await waitFor(() => expect(markedFrames()).toEqual(["1"]));
    expect(monitor.querySelector(".ball-contact-marker")?.getAttribute("aria-label")).toBe(
      "Contact at frame 1",
    );

    fireEvent.click(bounceTick);
    await waitFor(() => expect(monitor.querySelector(".ball-bounce-marker")).not.toBeNull());
    const bounceMarker = monitor.querySelector<SVGGElement>(".ball-bounce-marker")!;
    expect(bounceMarker.dataset.frame).toBe("2");
    expect(bounceMarker.dataset.current).toBe("true");
    expect(bounceMarker.getAttribute("aria-label")).toBe("Bounce at frame 2 (-2.4, 8.5 ft)");

    // A net crossing gets a tick but no mark: only the events before it stay on the picture.
    fireEvent.click(netTick);
    await waitFor(() => expect(bounceMarker.dataset.current).toBe("false"));
    expect(markedFrames()).toEqual(["1", "2"]);

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(monitor.querySelector(".ball-track-layer")).toBeNull();
    expect(monitor.querySelector(".ball-bounce-marker")).toBeNull();
    expect(timeline.querySelectorAll(".ball-tick")).toHaveLength(3);

    fireEvent.click(toggle);
    await waitFor(() => expect(monitor.querySelector(".ball-bounce-marker")).not.toBeNull());
  });

  const trackedStatus = (
    ballModel: string,
    tracked: boolean,
    extraSpan: Partial<PlayerTrackingOut["ball_spans"][number]> = {},
    warning: string | null = null,
  ): PlayerTrackingOut => ({
    status: extraSpan.status === "running" || extraSpan.status === "queued" ? "tracking" : "ready",
    device: "cpu",
    total_segments: 2,
    tracked_segments: 2,
    progress: 100,
    spans: [],
    queue: [],
    error: null,
    opposite_end_flip_y_ft: 2,
    solve: { state: "idle", solved_segments: 0, total_segments: 0, error: null },
    ball_event_spans: [],
    ball_model: ballModel,
    ball_model_warning: warning,
    ball_spans: [
      {
        ...mainSegment,
        tracked,
        status: tracked ? "done" : "pending",
        item_id: null,
        backend: null,
        phase: null,
        cancelling: false,
        error: null,
        ...extraSpan,
      },
      {
        ...sidelineSegment,
        tracked,
        status: tracked ? "done" : "pending",
        item_id: null,
        backend: null,
        phase: null,
        cancelling: false,
        error: null,
      },
    ],
  });

  it("switches live between tracked models and shows Track ball with zero stale points when switching to an untracked model", async () => {
    apiMocks.getBallTrackingEvents.mockResolvedValue({
      events: [
        {
          kind: "contact",
          frame: 0,
          x: 0.25,
          y: 0.5,
          confidence: 0.9,
          hitter_id: "a1",
          hitter_confidence: 0.88,
          hidden_path: [],
        },
      ],
      model: "wasb-sbdt/pickleball-v1",
      player_solve: "idle",
      ball_solve: "idle",
      event_model: null,
      learned_segments: 0,
      rule_segments: 0,
    });

    const { container, video } = renderWorkspace("annotate", []);
    const monitor = container.querySelector<HTMLElement>('[data-panel="monitor"]')!;
    const timeline = container.querySelector<HTMLElement>('[data-panel="timeline"]')!;
    const playSpy = vi.spyOn(video, "play").mockResolvedValue();

    await waitFor(() =>
      expect(monitor.querySelector(".ball-model-id")?.textContent).toBe("wasb-sbdt/pickleball-v1"),
    );
    expect(monitor.querySelector(".ball-track-dot")?.getAttribute("cx")).toBe("250");
    expect(timeline.querySelector(".ball-events-model")?.textContent).toBe(
      "wasb-sbdt/pickleball-v1",
    );

    apiMocks.getPlayerTracking.mockResolvedValue(trackedStatus("tracknetv3/pickleball-v1", true));
    apiMocks.getBallTrackingFrames.mockResolvedValue({
      start_frame: 0,
      end_frame: 200,
      model: "tracknetv3/pickleball-v1",
      frames: [
        {
          frame: 0,
          x: 0.7,
          y: 0.4,
          confidence: 0.95,
          interpolated: false,
          court_x: null,
          court_y: null,
          track_id: 9,
        },
      ],
    });
    apiMocks.getBallTrackingEvents.mockResolvedValue({
      events: [
        {
          kind: "bounce",
          frame: 5,
          x: 0.7,
          y: 0.4,
          confidence: 0.8,
          court_x: 1.0,
          court_y: 4.0,
        },
      ],
      model: "tracknetv3/pickleball-v1",
      player_solve: "idle",
      ball_solve: "idle",
      event_model: null,
      learned_segments: 0,
      rule_segments: 0,
    });
    act(() => notifyBallModelChanged());

    await waitFor(() =>
      expect(monitor.querySelector(".ball-model-id")?.textContent).toBe("tracknetv3/pickleball-v1"),
    );
    expect(monitor.querySelector(".ball-track-dot")?.getAttribute("cx")).toBe("700");
    expect(timeline.querySelector(".ball-events-model")?.textContent).toBe(
      "tracknetv3/pickleball-v1",
    );
    expect(
      within(timeline).getByRole("button", {
        name: "Bounce at frame 5 (1.0, 4.0 ft, 80%) · tracknetv3/pickleball-v1",
      }),
    ).toBeTruthy();

    apiMocks.getPlayerTracking.mockResolvedValue(trackedStatus("wasb-sbdt/tennis", false));
    apiMocks.trackPlayers.mockResolvedValue(
      trackedStatus("wasb-sbdt/tennis", false, {
        status: "queued",
        item_id: "ball-item-1",
        backend: "local",
      }),
    );
    apiMocks.cancelPlayerTracking.mockResolvedValue(
      trackedStatus("wasb-sbdt/tennis", false, {
        status: "running",
        item_id: "ball-item-1",
        backend: "local",
        cancelling: true,
      }),
    );
    act(() => notifyBallModelChanged());

    const trackButton = await within(monitor).findByRole("button", { name: "Track ball" });
    expect(monitor.querySelector(".ball-track-layer")).toBeNull();
    expect(monitor.querySelector(".ball-track-dot")).toBeNull();
    expect(monitor.querySelector(".ball-untracked-overlay .ball-model-id")?.textContent).toBe(
      "wasb-sbdt/tennis",
    );
    expect(timeline.querySelector(".lane.ball")).toBeNull();

    fireEvent.click(trackButton);
    expect(playSpy).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(apiMocks.trackPlayers).toHaveBeenCalledWith(MATCH.id, {
        task_kind: "ball",
        segments: [mainSegment],
        priority_frame: 0,
        backend: "local",
      }),
    );

    const cancelButton = await within(monitor).findByRole("button", { name: /Cancel/ });
    expect(within(monitor).getByText("Queued")).toBeTruthy();
    fireEvent.click(cancelButton);
    await waitFor(() =>
      expect(apiMocks.cancelPlayerTracking).toHaveBeenCalledWith(MATCH.id, "ball-item-1"),
    );
    expect(await within(monitor).findByText("Cancelling…")).toBeTruthy();
  });

  it("shows an unknown saved ball model warning on the Monitor ball overlay", async () => {
    const warning =
      "The saved ball model 'retired-v0' is not known. Using wasb-sbdt/pickleball-v1.";
    apiMocks.getPlayerTracking.mockResolvedValue({
      status: "ready",
      device: "cpu",
      total_segments: 2,
      tracked_segments: 2,
      progress: 100,
      spans: [],
      queue: [],
      error: null,
      opposite_end_flip_y_ft: 2,
      solve: { state: "idle", solved_segments: 0, total_segments: 0, error: null },
      ball_event_spans: [],
      ball_model: "wasb-sbdt/pickleball-v1",
      ball_model_warning: warning,
      ball_spans: [
        {
          ...mainSegment,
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

    const { container } = renderWorkspace("annotate", []);
    const monitor = container.querySelector<HTMLElement>('[data-panel="monitor"]')!;
    const alert = await within(monitor).findByRole("alert");
    expect(alert.textContent).toBe(warning);
    expect(monitor.querySelector(".ball-track-layer")?.querySelectorAll("button")).toHaveLength(0);
  });
});

async function openBallTab() {
  const view = renderWorkspace("calibrate", []);
  fireEvent.click(screen.getByRole("tab", { name: "Ball" }));
  const panel = within(screen.getByRole("region", { name: "Ball Tracking" }));
  await panel.findByText("1/4 tracked");
  return { ...view, panel };
}

describe("Calibrate Ball tab", () => {
  const first: PlaySegment = { start_frame: 0, end_frame: 300, camera_view: "main" };
  const sideline: PlaySegment = { start_frame: 301, end_frame: 600, camera_view: "sideline" };
  const third: PlaySegment = { start_frame: 601, end_frame: 900, camera_view: "main" };
  const done: PlaySegment = { start_frame: 901, end_frame: 1100, camera_view: "main" };
  const idleSpan = {
    status: "pending",
    tracked: false,
    item_id: null,
    backend: null,
    phase: null,
    cancelling: false,
    error: null,
  } as const;
  const status: PlayerTrackingOut = {
    status: "idle",
    device: "cpu",
    total_segments: 4,
    tracked_segments: 0,
    progress: 0,
    spans: [first, sideline, third, done].map((segment) => ({
      ...segment,
      ...idleSpan,
      mapped: true,
    })),
    ball_spans: [
      { ...first, ...idleSpan },
      { ...sideline, ...idleSpan },
      { ...third, ...idleSpan },
      { ...done, ...idleSpan, status: "done", tracked: true },
    ],
    queue: [],
    error: null,
    opposite_end_flip_y_ft: 2,
    solve: { state: "idle", solved_segments: 0, total_segments: 0, error: null },
    ball_event_spans: [],
    ball_model: "wasb-sbdt/pickleball-v1",
    ball_model_warning: null,
  };

  const ballEstimate: CloudBatchEstimate = {
    task_kind: "ball",
    gpu: "L4",
    segment_count: 2,
    skipped_segments: 0,
    frames: 600,
    gpu_seconds_per_frame: 0.01,
    basis: "fixed",
    sample_count: 0,
    min_samples_for_median: 5,
    cold_start_seconds: 25,
    compute_gpu_seconds: 6,
    estimated_gpu_seconds: 31,
    price_per_second_usd: 0.000222,
    estimated_cost_usd: 0.0069,
    estimated_wall_seconds: 31,
    max_batch_cost_usd: 2,
    refused: false,
    refusal_reason: null,
  };

  beforeEach(() => {
    apiMocks.getPlaySegments.mockResolvedValue([first, sideline, third, done]);
    apiMocks.getPlayerTracking.mockResolvedValue(status);
    apiMocks.trackPlayers.mockResolvedValue(status);
  });

  afterEach(() => {
    act(() => setComputeBackend("local"));
    localStorage.clear();
  });

  it("lists Main View and Sideline View Play Segments and shows nothing about Players", async () => {
    const { panel } = await openBallTab();

    const seekTargets = (view: string) =>
      within(panel.getByRole("region", { name: view }))
        .getAllByRole("button")
        .map((button) => button.title)
        .filter((title) => title.startsWith("Seek to"));
    expect(seekTargets("Main View")).toEqual([
      "Seek to Main View · 0–300",
      "Seek to Main View · 601–900",
    ]);
    expect(seekTargets("Sideline View")).toEqual(["Seek to Sideline View · 301–600"]);
    fireEvent.click(panel.getByRole("button", { name: /1 Play Segment tracked/ }));
    expect(seekTargets("Main View")).toContain("Seek to Main View · 901–1100");
    expect(panel.queryByText(/Sideline View Play Segments are not ball-tracked/i)).toBeNull();
    expect(screen.queryByRole("region", { name: "Player Tracking" })).toBeNull();
    expect(screen.queryByText("Players not tracked for this Play Segment")).toBeNull();
  });

  it("tracks the ticked Play Segments in one request from the playhead and clears the selection", async () => {
    const { panel, video } = await openBallTab();
    const trackSelected = (count: number) =>
      panel.getByRole<HTMLButtonElement>("button", {
        name: count === 0 ? "Track selected" : `Track ${count} selected`,
      });
    expect(trackSelected(0).disabled).toBe(true);
    expect(panel.queryByRole("checkbox", { name: "Select Main View · 901–1100" })).toBeNull();

    fireEvent.click(panel.getByRole("checkbox", { name: "Select Main View · 0–300" }));
    fireEvent.click(panel.getByRole("checkbox", { name: "Select Main View · 601–900" }));
    fireEvent.click(panel.getByTitle("Seek to Main View · 601–900"));
    await waitFor(() => expect(timeToFrame(video.currentTime)).toBe(third.start_frame));
    fireEvent.click(trackSelected(2));

    await waitFor(() => expect(trackSelected(0)).toBeTruthy());
    // The request lists the selection in timeline order; the server runs the playhead's first.
    expect(apiMocks.trackPlayers).toHaveBeenCalledExactlyOnceWith(MATCH.id, {
      task_kind: "ball",
      segments: [first, third],
      priority_frame: third.start_frame,
      backend: "local",
    });
    expect(
      panel.getByRole<HTMLInputElement>("checkbox", { name: "Select Main View · 0–300" }).checked,
    ).toBe(false);
  });

  it("keeps the selection when tracking it fails", async () => {
    apiMocks.trackPlayers.mockRejectedValue(new Error("Tracking queue is full"));
    const { panel } = await openBallTab();

    fireEvent.click(panel.getByRole("checkbox", { name: "Select Main View · 0–300" }));
    fireEvent.click(panel.getByRole("checkbox", { name: "Select Main View · 601–900" }));
    fireEvent.click(panel.getByRole("button", { name: "Track 2 selected" }));

    expect((await panel.findByRole("alert")).textContent).toBe("Tracking queue is full");
    expect(apiMocks.trackPlayers).toHaveBeenCalledOnce();
    expect(
      panel.getByRole<HTMLButtonElement>("button", { name: "Track 2 selected" }).disabled,
    ).toBe(false);
    for (const name of ["Select Main View · 0–300", "Select Main View · 601–900"]) {
      expect(panel.getByRole<HTMLInputElement>("checkbox", { name }).checked).toBe(true);
    }
  });

  it("keeps the selection when the confirmed cloud run fails", async () => {
    apiMocks.estimateCloudPlayerTracking.mockResolvedValue(ballEstimate);
    apiMocks.trackPlayers.mockRejectedValue(new Error("Modal is unreachable"));
    const { panel } = await openBallTab();
    fireEvent.change(panel.getByRole("combobox", { name: "Compute Backend" }), {
      target: { value: "cloud" },
    });

    fireEvent.click(panel.getByRole("checkbox", { name: "Select Main View · 0–300" }));
    fireEvent.click(panel.getByRole("checkbox", { name: "Select Main View · 601–900" }));
    fireEvent.click(panel.getByRole("button", { name: "Track 2 selected" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Track ball on cloud" }));
    fireEvent.click(await dialog.findByRole("button", { name: "Track on cloud" }));

    expect((await dialog.findByRole("alert")).textContent).toBe("Modal is unreachable");
    expect((await panel.findByRole("alert")).textContent).toBe("Modal is unreachable");
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Track ball on cloud" })).toBeNull(),
    );
    expect(
      panel.getByRole<HTMLButtonElement>("button", { name: "Track 2 selected" }).disabled,
    ).toBe(false);
    for (const name of ["Select Main View · 0–300", "Select Main View · 601–900"]) {
      expect(panel.getByRole<HTMLInputElement>("checkbox", { name }).checked).toBe(true);
    }
  });

  it("asks for one cloud confirmation for the whole selection", async () => {
    apiMocks.estimateCloudPlayerTracking.mockResolvedValue(ballEstimate);
    const { panel } = await openBallTab();
    fireEvent.change(panel.getByRole("combobox", { name: "Compute Backend" }), {
      target: { value: "cloud" },
    });

    fireEvent.click(panel.getByRole("checkbox", { name: "Select Main View · 0–300" }));
    fireEvent.click(panel.getByRole("checkbox", { name: "Select Sideline View · 301–600" }));
    fireEvent.click(panel.getByRole("button", { name: "Track 2 selected" }));

    const dialog = within(await screen.findByRole("dialog", { name: "Track ball on cloud" }));
    expect(dialog.getByText("Ball on 2 selected Play Segments")).toBeTruthy();
    expect(apiMocks.estimateCloudPlayerTracking).toHaveBeenCalledExactlyOnceWith(
      MATCH.id,
      { task_kind: "ball", segments: [first, sideline], priority_frame: 0 },
      expect.any(AbortSignal),
    );
    expect(apiMocks.trackPlayers).not.toHaveBeenCalled();

    fireEvent.click(await dialog.findByRole("button", { name: "Track on cloud" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Track ball on cloud" })).toBeNull(),
    );
    expect(apiMocks.trackPlayers).toHaveBeenCalledExactlyOnceWith(MATCH.id, {
      task_kind: "ball",
      segments: [first, sideline],
      priority_frame: 0,
      backend: "cloud",
    });
    expect(panel.getByRole("button", { name: "Track selected" })).toBeTruthy();
  });

  it("offers Track now for the playhead's untracked Main View and Sideline View Play Segments", async () => {
    const { container, panel, video } = await openBallTab();
    const calibration = within(container.querySelector<HTMLElement>('[data-panel="calibration"]')!);

    expect(calibration.getByText("Ball not tracked for this Play Segment")).toBeTruthy();
    fireEvent.click(calibration.getByRole("button", { name: "Track now" }));
    expect(apiMocks.trackPlayers).toHaveBeenLastCalledWith(MATCH.id, {
      task_kind: "ball",
      segments: [first],
      front: true,
    });

    fireEvent.click(panel.getByTitle("Seek to Sideline View · 301–600"));
    await waitFor(() => expect(timeToFrame(video.currentTime)).toBe(sideline.start_frame));
    expect(calibration.getByText("Ball not tracked for this Play Segment")).toBeTruthy();
    fireEvent.click(calibration.getByRole("button", { name: "Track now" }));
    expect(apiMocks.trackPlayers).toHaveBeenLastCalledWith(MATCH.id, {
      task_kind: "ball",
      segments: [sideline],
      front: true,
    });
  });
});

async function openPlayersTab() {
  const view = renderWorkspace("calibrate", []);
  fireEvent.click(screen.getByRole("tab", { name: "Players" }));
  const panel = within(screen.getByRole("region", { name: "Player Tracking" }));
  await panel.findByText("0/3 tracked");
  return { ...view, panel };
}

/** Only the open Players tab's rows have these checkboxes. */
const playerCheckbox = (name: string) =>
  screen.getByRole<HTMLInputElement>("checkbox", { name: `Select ${name}` });

describe("Calibrate Players tab selection", () => {
  const first: PlaySegment = { start_frame: 0, end_frame: 300, camera_view: "main" };
  const unmapped: PlaySegment = { start_frame: 301, end_frame: 600, camera_view: "sideline" };
  const third: PlaySegment = { start_frame: 601, end_frame: 900, camera_view: "main" };
  const status: PlayerTrackingOut = {
    status: "idle",
    device: "cpu",
    total_segments: 3,
    tracked_segments: 0,
    progress: 0,
    spans: [first, unmapped, third].map((segment) => ({
      ...segment,
      status: "pending",
      tracked: false,
      mapped: segment !== unmapped,
      item_id: null,
      backend: null,
      phase: null,
      cancelling: false,
      error: null,
    })),
    ball_spans: [],
    queue: [],
    error: null,
    opposite_end_flip_y_ft: 2,
    solve: { state: "idle", solved_segments: 0, total_segments: 0, error: null },
    ball_event_spans: [],
    ball_model: "wasb-sbdt/pickleball-v1",
    ball_model_warning: null,
  };
  const estimate: CloudBatchEstimate = {
    task_kind: "player_layer1",
    gpu: "L4",
    segment_count: 2,
    skipped_segments: 0,
    frames: 600,
    gpu_seconds_per_frame: 0.07,
    basis: "fixed",
    sample_count: 0,
    min_samples_for_median: 5,
    cold_start_seconds: 25,
    compute_gpu_seconds: 42,
    estimated_gpu_seconds: 67,
    price_per_second_usd: 0.000222,
    estimated_cost_usd: 0.0149,
    estimated_wall_seconds: 67,
    max_batch_cost_usd: 2,
    refused: false,
    refusal_reason: null,
  };
  beforeEach(() => {
    apiMocks.getPlaySegments.mockResolvedValue([first, unmapped, third]);
    apiMocks.getPlayerTracking.mockResolvedValue(status);
    apiMocks.trackPlayers.mockResolvedValue(status);
  });

  afterEach(() => {
    act(() => setComputeBackend("local"));
    localStorage.clear();
  });

  it("tracks the ticked mapped Play Segments in one request from the playhead", async () => {
    const { panel, video } = await openPlayersTab();
    expect(panel.queryByRole("checkbox", { name: "Select Sideline View · 301–600" })).toBeNull();

    fireEvent.click(playerCheckbox("Main View · 0–300"));
    fireEvent.click(playerCheckbox("Main View · 601–900"));
    fireEvent.click(panel.getByTitle("Seek to Main View · 601–900"));
    await waitFor(() => expect(timeToFrame(video.currentTime)).toBe(third.start_frame));
    fireEvent.click(panel.getByRole("button", { name: "Track 2 selected" }));

    await waitFor(() => expect(panel.getByRole("button", { name: "Track selected" })).toBeTruthy());
    expect(apiMocks.trackPlayers).toHaveBeenCalledExactlyOnceWith(MATCH.id, {
      task_kind: "player_layer1",
      segments: [first, third],
      priority_frame: third.start_frame,
      backend: "local",
    });
    expect(playerCheckbox("Main View · 0–300").checked).toBe(false);
  });

  it("opens Landmarks at a Play Segment that needs a Calibration", async () => {
    const { panel, video } = await openPlayersTab();
    expect(
      panel.getByText(
        "No working Sideline View Calibration yet, so Player Tracking can’t map any of its 1 Play Segment.",
      ),
    ).toBeTruthy();

    fireEvent.click(panel.getByRole("button", { name: "Calibrate" }));

    expect(screen.getByRole("tab", { name: "Landmarks" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    await waitFor(() => expect(timeToFrame(video.currentTime)).toBe(unmapped.start_frame));
  });

  it("keeps the selection when tracking it fails", async () => {
    apiMocks.trackPlayers.mockRejectedValue(new Error("Tracking queue is full"));
    const { panel } = await openPlayersTab();

    fireEvent.click(playerCheckbox("Main View · 0–300"));
    fireEvent.click(panel.getByRole("button", { name: "Track 1 selected" }));

    expect((await panel.findByRole("alert")).textContent).toBe("Tracking queue is full");
    expect(
      panel.getByRole<HTMLButtonElement>("button", { name: "Track 1 selected" }).disabled,
    ).toBe(false);
    expect(playerCheckbox("Main View · 0–300").checked).toBe(true);
  });

  it("asks for one cloud confirmation for the selection and keeps it when cancelled", async () => {
    apiMocks.estimateCloudPlayerTracking.mockResolvedValue(estimate);
    const { panel } = await openPlayersTab();
    fireEvent.change(panel.getByRole("combobox", { name: "Compute Backend" }), {
      target: { value: "cloud" },
    });

    fireEvent.click(playerCheckbox("Main View · 0–300"));
    fireEvent.click(playerCheckbox("Main View · 601–900"));
    fireEvent.click(panel.getByRole("button", { name: "Track 2 selected" }));

    const dialog = within(await screen.findByRole("dialog", { name: "Track Players on cloud" }));
    expect(dialog.getByText("2 selected Play Segments")).toBeTruthy();
    expect(apiMocks.estimateCloudPlayerTracking).toHaveBeenCalledExactlyOnceWith(
      MATCH.id,
      { task_kind: "player_layer1", segments: [first, third], priority_frame: 0 },
      expect.any(AbortSignal),
    );

    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Track Players on cloud" })).toBeNull(),
    );
    expect(apiMocks.trackPlayers).not.toHaveBeenCalled();
    expect(panel.getByRole("button", { name: "Track 2 selected" })).toBeTruthy();
    expect(playerCheckbox("Main View · 601–900").checked).toBe(true);
  });
});

const savedCalibration = () => apiMocks.replaceCalibrations.mock.lastCall?.[2][0];
const calibrationPanel = (container: HTMLElement) =>
  within(container.querySelector<HTMLElement>('[data-panel="calibration"]')!);
/** A detection that finds the court and places Near Baseline Centre at `x`. */
const centreFoundAt = (x: number): DetectLandmarksOut => ({
  found: true,
  landmarks: { near_baseline_centre: { x, y: 0.9 } },
  not_visible: [],
  expected: {},
});

describe("Calibrate Auto-detect", () => {
  const clicked: Calibration = {
    camera_view: "main",
    effective_from_frame: 0,
    reference_frame: 0,
    landmarks: { near_baseline_left: { x: 0.11, y: 0.88, frame: 0 } },
    not_visible: ["far_baseline_right"],
  };

  it("A fills only the remaining Landmarks on this frame, and the undo icon puts them back", async () => {
    apiMocks.getCalibrations.mockResolvedValue([unfitted(clicked)]);
    apiMocks.detectLandmarks.mockResolvedValue({
      found: true,
      landmarks: {
        near_baseline_left: { x: 0.1, y: 0.9 },
        near_baseline_centre: { x: 0.5, y: 0.9 },
        far_kitchen_left: { x: 0.3, y: 0.4 },
      },
      not_visible: ["near_baseline_right", "far_baseline_right"],
      expected: { far_kitchen_centre: { x: 0.5, y: 0.4 } },
    });
    const { container } = renderWorkspace("calibrate");
    const panel = calibrationPanel(container);
    expect(await panel.findByText("1 placed")).toBeTruthy();

    fireEvent.keyDown(window, { key: "a" });

    // The click on this frame is a hint.
    expect(apiMocks.detectLandmarks).toHaveBeenCalledWith(MATCH.id, "main", 0, {
      near_baseline_left: { x: 0.11, y: 0.88 },
    });
    expect(
      await panel.findByText("Placed 2 · 1 out of shot, marked not visible · 7 left for you"),
    ).toBeTruthy();
    await waitFor(() =>
      expect(savedCalibration()).toEqual({
        ...clicked,
        landmarks: {
          ...clicked.landmarks,
          near_baseline_centre: { x: 0.5, y: 0.9, frame: 0 },
          far_kitchen_left: { x: 0.3, y: 0.4, frame: 0 },
        },
        not_visible: ["near_baseline_right", "far_baseline_right"],
      }),
    );
    // The first remaining Landmark is selected; the ones left say to click on the video.
    expect(panel.getByRole("button", { pressed: true }).textContent).toContain(
      "Near kitchen line, left",
    );
    expect(panel.getAllByText("click")).toHaveLength(7);
    expect(panel.getByText("click on video")).toBeTruthy();

    // A Landmark the court fit expects but couldn't see is ringed where it should be.
    expect(container.querySelector(".landmark-expected")).toBeNull();
    fireEvent.click(panel.getByRole("button", { name: /Far kitchen line, centreline/ }));
    const ring = container.querySelector<HTMLElement>(".landmark-expected");
    expect(ring?.style.left).toBe("50%");
    expect(ring?.style.top).toBe("40%");

    fireEvent.click(panel.getByRole("button", { name: "Undo auto-detect" }));
    await waitFor(() => expect(savedCalibration()).toEqual(clicked));
    expect(panel.getByRole("button", { name: /^Auto-detect 10 remaining/ })).toBeTruthy();
    expect(panel.queryByText("click on video")).toBeNull();
  });

  it("saves nothing when it finds no court", async () => {
    apiMocks.detectLandmarks.mockResolvedValue({
      found: false,
      landmarks: {},
      not_visible: [],
      expected: {},
    });
    const { container } = renderWorkspace("calibrate");
    const panel = calibrationPanel(container);

    fireEvent.click(await panel.findByRole("button", { name: /^Auto-detect Landmarks/ }));

    expect(
      await panel.findByText(
        "No court found on frame 0. Try a frame with a clearer view of the lines, or click the Landmarks by hand.",
      ),
    ).toBeTruthy();
    expect(apiMocks.detectLandmarks).toHaveBeenCalledWith(MATCH.id, "main", 0, {});
    expect(apiMocks.replaceCalibrations).not.toHaveBeenCalled();
  });

  it("drops a detection that a newer one overtook", async () => {
    const later: Calibration = {
      camera_view: "main",
      effective_from_frame: 1,
      reference_frame: 1,
      landmarks: {},
      not_visible: [],
    };
    apiMocks.getCalibrations.mockResolvedValue([unfitted(clicked), unfitted(later)]);
    const resolvers: ((out: DetectLandmarksOut) => void)[] = [];
    apiMocks.detectLandmarks.mockImplementation(
      () => new Promise<DetectLandmarksOut>((resolve) => resolvers.push(resolve)),
    );
    const { container } = renderWorkspace("calibrate");
    expect(await calibrationPanel(container).findByText("1 placed")).toBeTruthy();

    fireEvent.keyDown(window, { key: "a" });
    fireEvent.keyDown(window, { key: "ArrowRight" });
    fireEvent.keyDown(window, { key: "a" });
    await waitFor(() => expect(resolvers).toHaveLength(2));
    expect(apiMocks.detectLandmarks).toHaveBeenLastCalledWith(MATCH.id, "main", 1, {});

    await act(async () => resolvers[0]!(centreFoundAt(0.4)));
    await act(async () => resolvers[1]!(centreFoundAt(0.6)));

    await waitFor(() => expect(apiMocks.replaceCalibrations).toHaveBeenCalled());
    const saved = apiMocks.replaceCalibrations.mock.calls.flatMap(([, , list]) => list);
    expect(saved.map((c) => c.landmarks.near_baseline_centre?.x)).not.toContain(0.4);
    expect(saved.at(-1)).toEqual({
      ...later,
      landmarks: { near_baseline_centre: { x: 0.6, y: 0.9, frame: 1 } },
    });
  });

  it("shows why a detection failed and saves nothing", async () => {
    apiMocks.detectLandmarks.mockRejectedValue(new Error("boom"));
    const { container } = renderWorkspace("calibrate");
    const panel = calibrationPanel(container);

    fireEvent.click(await panel.findByRole("button", { name: /^Auto-detect Landmarks/ }));

    expect((await panel.findByRole("alert")).textContent).toContain("boom");
    expect(apiMocks.replaceCalibrations).not.toHaveBeenCalled();
  });
});

const LAST_FRAME = 1199;
const POSITIONS = ([1, 2, 3, 4] as const).map((position) => ({
  match_id: `m${position}`,
  position,
  same_video: true,
  games: null,
  rallies: null,
}));
const FRANCHISE_MATCHES = POSITIONS.map(({ match_id, position }): MatchDetail => {
  const player = (id: string, name: string, team_id: string) => ({
    ...ROSTER.players[0]!,
    id: `${match_id}-${id}`,
    name: `${name} ${position}`,
    team_id,
  });
  return {
    ...MATCH,
    id: match_id,
    franchise_position: position,
    positions: POSITIONS,
    team_a_id: `${match_id}-A`,
    team_b_id: `${match_id}-B`,
    players: [
      player("a1", "Ada", `${match_id}-A`),
      player("a2", "Ann", `${match_id}-A`),
      player("b1", "Bea", `${match_id}-B`),
      player("b2", "Bo", `${match_id}-B`),
    ],
  };
});
const savedGame = (
  start_frame: number,
  end_frame: number,
  rallies: Game["rallies"] = [],
): Game => ({
  number: 1,
  start_frame,
  end_frame,
  rallies,
});
const TWO_GAMES = {
  m1: [savedGame(0, 499, [{ ...newRally(1, 100), end_frame: 200 }])],
  m2: [savedGame(500, LAST_FRAME, [{ ...newRally(1, 600), end_frame: 700 }])],
};

/** The page around the workspace, which keeps the open Match in the URL. */
function FranchisePage({ initial, workspace }: { initial: string; workspace: WorkspaceName }) {
  const [activeId, setActiveId] = useState(initial);
  return (
    <>
      <output aria-label="Open Match">{activeId}</output>
      <Workspace
        match={FRANCHISE_MATCHES.find(({ id }) => id === activeId)!}
        matches={FRANCHISE_MATCHES}
        onActiveMatch={setActiveId}
        workspace={workspace}
        onOpenCalibrate={() => {}}
      />
    </>
  );
}

async function renderTogether(
  games: Record<string, Game[]>,
  { initial = "m1", workspace = "annotate" as WorkspaceName } = {},
) {
  apiMocks.getGames.mockImplementation(async (id) => games[id] ?? []);
  apiMocks.replaceGames.mockImplementation(async (_id, next) => next);
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <FranchisePage initial={initial} workspace={workspace} />
    </QueryClientProvider>,
  );
  const video = view.container.querySelector("video")!;
  Object.defineProperty(video, "duration", { value: 20, configurable: true });
  fireEvent(video, new Event("loadedmetadata"));
  await waitFor(() => expect(gameCard(1)).not.toBeNull());
  await act(async () => {});
  return { ...view, video };
}
const gameCard = (number: number) => screen.queryByRole("region", { name: `Game ${number}` });
const openGame = (number: number) =>
  fireEvent.click(within(gameCard(number)!).getByRole("button", { name: `Game ${number}` }));
/** The Games Rallies marks as the one being worked on. */
const activeGames = () =>
  [1, 2, 3, 4].filter((number) => gameCard(number)?.classList.contains("active"));
const onCourt = () =>
  [...document.querySelectorAll("[data-player-id]")].map((el) => el.getAttribute("data-player-id"));
const openMatch = () => screen.getByLabelText("Open Match").textContent;
const shownFrame = (video: HTMLVideoElement) => timeToFrame(video.currentTime);

/** Makes Player Tracking wait; call the result to answer. */
function holdTracking(): () => void {
  const waiting: ((frames: PlayerTrackingFramesOut) => void)[] = [];
  apiMocks.getPlayerTrackingFrames.mockImplementation(
    () => new Promise((resolve) => waiting.push(resolve)),
  );
  return () => waiting.splice(0).forEach((resolve) => resolve(liveTrackingFrames()));
}

describe("a Franchise Match as one", () => {
  it("moves the playhead to a Game's start from Rallies, without reloading the video", async () => {
    const { video } = await renderTogether(TWO_GAMES);
    const src = video.src;
    expect(shownFrame(video)).toBe(0);
    expect(activeGames()).toEqual([1]);
    expect(onCourt()).toContain("m1-a1");

    openGame(2);
    expect(shownFrame(video)).toBe(500);
    expect(activeGames()).toEqual([2]);
    expect(openMatch()).toBe("m2");
    expect(onCourt()).toContain("m2-a1");
    expect(onCourt()).not.toContain("m1-a1");

    openGame(1);
    expect(shownFrame(video)).toBe(0);
    expect(openMatch()).toBe("m1");
    expect(video.src).toBe(src);
    expect(video.isConnected).toBe(true);
  });

  it("lists every Game in Rallies and follows the playhead into the next", async () => {
    const { video, container } = await renderTogether(TWO_GAMES);
    const rallies = container.querySelector<HTMLElement>('[data-panel="rallies"]')!;
    expect(within(rallies).getByRole("region", { name: "Game 1" })).toBeTruthy();
    expect(within(rallies).getByRole("region", { name: "Game 2" })).toBeTruthy();
    expect(container.querySelectorAll(".lane.games .game-span")).toHaveLength(2);

    // PgDn steps through the Rallies of both Games.
    fireEvent.click(screen.getByRole("tab", { name: "Rally" }));
    fireEvent.keyDown(window, { key: "PageDown" });
    fireEvent.keyDown(window, { key: "PageDown" });
    expect(shownFrame(video)).toBe(600);
    expect(activeGames()).toEqual([2]);
    expect(screen.getByRole("region", { name: "Game 2 · Rally 1" })).toBeTruthy();

    // Stepping back over the boundary works on Game 1 again.
    openGame(2);
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(shownFrame(video)).toBe(499);
    expect(activeGames()).toEqual([1]);
    expect(openMatch()).toBe("m1");
  });

  it("starts a Game from Rallies at the playhead, as one undo step", async () => {
    const { video } = await renderTogether(TWO_GAMES);
    openGame(2);
    for (let i = 0; i < 5; i++) fireEvent.keyDown(window, { key: "ArrowRight", shiftKey: true });
    const start = shownFrame(video);
    expect(start).toBeGreaterThan(700);
    expect(gameCard(3)).toBeNull();

    fireEvent.click(screen.getByTitle("Start Game 3 at the playhead"));
    expect(shownFrame(video)).toBe(start);
    expect(activeGames()).toEqual([3]);
    await waitFor(() =>
      expect(apiMocks.replaceGames.mock.calls).toEqual([
        ["m2", [{ ...TWO_GAMES.m2[0], end_frame: start - 1 }]],
        ["m3", [{ ...savedGame(start, LAST_FRAME), adjustments: [] }]],
      ]),
    );

    fireEvent.keyDown(window, { key: "z", code: "KeyZ", metaKey: true });
    expect(gameCard(3)).toBeNull();
    expect(activeGames()).toEqual([2]);
  });

  it("steps through the Games' starts with Shift+PgDn and Shift+PgUp", async () => {
    const { video } = await renderTogether(TWO_GAMES);
    fireEvent.keyDown(window, { key: "PageDown", shiftKey: true });
    expect(shownFrame(video)).toBe(500);
    expect(activeGames()).toEqual([2]);

    fireEvent.keyDown(window, { key: "PageDown", shiftKey: true });
    expect(shownFrame(video)).toBe(500);
    expect(screen.getByText(/Game 3 hasn't started yet: .* click Start here/)).toBeTruthy();

    fireEvent.keyDown(window, { key: "PageUp", shiftKey: true });
    expect(shownFrame(video)).toBe(0);
    expect(activeGames()).toEqual([1]);
  });

  it("goes to the Rally before a Game from its start", async () => {
    const { video } = await renderTogether({
      ...TWO_GAMES,
      m2: [savedGame(500, 799, [{ ...newRally(1, 600), end_frame: 700 }])],
      m3: [savedGame(800, LAST_FRAME, [{ ...newRally(1, 900), end_frame: 950 }])],
    });
    openGame(2);
    fireEvent.keyDown(window, { key: "PageUp" });
    expect(shownFrame(video)).toBe(100);
    expect(activeGames()).toEqual([1]);
  });

  it("names the Game that a Rally started between Games joins", async () => {
    const { video } = await renderTogether({
      ...TWO_GAMES,
      m1: [savedGame(0, 299, TWO_GAMES.m1[0]!.rallies)],
    });
    openGame(2);
    fireEvent.keyDown(window, { key: "ArrowLeft", shiftKey: true });
    const gap = shownFrame(video);
    expect(gap).toBeGreaterThan(299);
    expect(activeGames()).toEqual([1]);
    fireEvent.keyDown(window, { key: "I", code: "KeyI", shiftKey: true });
    expect(screen.getByText(new RegExp(`Game 1 now covers frames 0–${gap}$`))).toBeTruthy();
  });

  it("keeps a Shot's positions when another Game opens while Sync from tracking waits", async () => {
    const shot: Shot = {
      ...newShot(120),
      positions: {
        "m1-a1": { position: observed({ x: -4, y: -20 }), settled: observed(true) },
      },
    };
    const first = { ...TWO_GAMES.m1[0]!.rallies[0]!, entries: [shot] };
    await renderTogether({ ...TWO_GAMES, m1: [savedGame(0, 499, [first])] });
    fireEvent.keyDown(window, { key: "PageDown" });
    fireEvent.click(screen.getByRole("tab", { name: "Shot" }));
    const answer = holdTracking();
    fireEvent.click(screen.getByRole("button", { name: "Sync from tracking" }));
    openGame(2);
    await act(async () => answer());
    expect(screen.getByText(/sync that Shot again/)).toBeTruthy();
    expect(apiMocks.replaceGames).not.toHaveBeenCalled();
  });

  it("adds a Shot to the Game it was marked in when tracking answers after a switch", async () => {
    const open = { ...newRally(1, 100), end_frame: 200 };
    await renderTogether({ ...TWO_GAMES, m1: [savedGame(0, 499, [open])] });
    fireEvent.keyDown(window, { key: "PageDown" });
    const answer = holdTracking();
    fireEvent.keyDown(window, { key: "m", code: "KeyM" });
    openGame(2);
    await act(async () => answer());
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalledOnce());
    const [id, saved] = apiMocks.replaceGames.mock.calls[0]!;
    expect(id).toBe("m1");
    expect(saved[0]!.rallies[0]!.entries).toHaveLength(1);
    expect(activeGames()).toEqual([2]);
  });

  it("opens at the Match's own Game", async () => {
    const { video } = await renderTogether(TWO_GAMES, { initial: "m2" });
    await waitFor(() => expect(shownFrame(video)).toBe(500));
    expect(openMatch()).toBe("m2");
  });

  it("opens a Game not started yet in the Game on screen, and says so", async () => {
    await renderTogether(TWO_GAMES, { initial: "m4" });
    await waitFor(() => expect(openMatch()).toBe("m1"));
    expect(screen.getByText(/Game 4 hasn't started yet/)).toBeTruthy();
  });

  it("saves a Rally to the Match whose Game holds the playhead", async () => {
    const { video } = await renderTogether(TWO_GAMES);
    openGame(2);
    fireEvent.keyDown(window, { key: "I", code: "KeyI", shiftKey: true });
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalled());
    const [id, saved] = apiMocks.replaceGames.mock.calls[0]!;
    expect(id).toBe("m2");
    expect(saved[0]!.number).toBe(1);
    expect(saved[0]!.rallies.map(({ start_frame }) => start_frame)).toEqual([500, 600]);
    expect(shownFrame(video)).toBe(500);
  });

  it("calibrates the Game at the playhead", async () => {
    apiMocks.getPlaySegments.mockImplementation(async (id) =>
      // It begins in Game 1, as a cut between Games can.
      id === "m2" ? [{ start_frame: 300, end_frame: 800, camera_view: "main" }] : [],
    );
    const { container, video } = await renderTogether(TWO_GAMES, { workspace: "calibrate" });
    const other = container.querySelector(".seg.other")!;
    fireEvent.pointerDown(other, { pointerId: 1, clientX: 320 });
    fireEvent.pointerUp(other, { pointerId: 1, clientX: 320 });
    expect(shownFrame(video)).toBe(500);
    expect(activeGames()).toEqual([2]);
    expect(container.querySelector(".seg.other")).toBeNull();
    expect(container.querySelector(".lane.segments .seg, .seg.main")).not.toBeNull();
  });
});
