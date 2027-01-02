// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BallTrackingEventsOut,
  BallTrackingFramesOut,
  CalibrationOut,
  CameraMotionFramesOut,
  CameraMotionOut,
  Game,
  MatchDetail,
  OperatorTime,
  PlayerAnchor,
  PlayerTrackingFramesOut,
  PlayerTrackingOut,
  PlaySegment,
  ReorderTrackingIn,
  RuleCheckFlag,
  TeamEnd,
  TrackCameraMotionIn,
} from "../api/client";
import { frameToSeekTime } from "../lib/frames";
import { newRally, newShot, numberShots, observed } from "../lib/rallyLog";
import { ROSTER } from "../lib/testRoster";
import { ShortcutSheet } from "../shell/ShortcutSheet";
import { wheelEvent } from "../test/wheelEvent";
import { Workspace } from "./Workspace";

const apiMocks = vi.hoisted(() => ({
  getPlaySegments: vi.fn<() => Promise<PlaySegment[]>>(),
  replacePlaySegments: vi.fn<(id: string, segments: PlaySegment[]) => Promise<PlaySegment[]>>(),
  getCalibrations: vi.fn<() => Promise<CalibrationOut[]>>(),
  getPlayerAnchors: vi.fn<() => Promise<PlayerAnchor[]>>(),
  getTeamEnds: vi.fn<() => Promise<TeamEnd[]>>(),
  getGames: vi.fn<() => Promise<Game[]>>(),
  replaceGames: vi.fn<(id: string, games: Game[]) => Promise<Game[]>>(),
  getRuleCheckFlags: vi.fn<() => Promise<RuleCheckFlag[]>>(),
  setRuleCheckFlag: vi.fn<(id: string, flag: RuleCheckFlag) => Promise<void>>(),
  deleteRuleCheckFlag: vi.fn<(id: string, key: string) => Promise<void>>(),
  getCameraMotion: vi.fn<() => Promise<CameraMotionOut>>(),
  trackCameraMotion:
    vi.fn<(id: string, body?: Partial<TrackCameraMotionIn>) => Promise<CameraMotionOut>>(),
  cancelCameraMotion: vi.fn<(id: string, itemId: string) => Promise<CameraMotionOut>>(),
  reorderCameraMotion:
    vi.fn<(id: string, itemId: string, order: ReorderTrackingIn) => Promise<CameraMotionOut>>(),
  getCameraMotionFrames: vi.fn<() => Promise<CameraMotionFramesOut>>(),
  getPlayerTracking: vi.fn<() => Promise<PlayerTrackingOut>>(),
  getPlayerTrackingFrames: vi.fn<() => Promise<PlayerTrackingFramesOut>>(),
  getBallTrackingFrames: vi.fn<() => Promise<BallTrackingFramesOut>>(),
  getBallTrackingEvents: vi.fn<() => Promise<BallTrackingEventsOut>>(),
}));

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return {
    ...actual,
    getPlaySegments: apiMocks.getPlaySegments,
    replacePlaySegments: apiMocks.replacePlaySegments,
    getCalibrations: apiMocks.getCalibrations,
    getPlayerAnchors: apiMocks.getPlayerAnchors,
    getTeamEnds: apiMocks.getTeamEnds,
    getGames: apiMocks.getGames,
    replaceGames: apiMocks.replaceGames,
    getRuleCheckFlags: apiMocks.getRuleCheckFlags,
    setRuleCheckFlag: apiMocks.setRuleCheckFlag,
    deleteRuleCheckFlag: apiMocks.deleteRuleCheckFlag,
    getCameraMotion: apiMocks.getCameraMotion,
    trackCameraMotion: apiMocks.trackCameraMotion,
    cancelCameraMotion: apiMocks.cancelCameraMotion,
    reorderCameraMotion: apiMocks.reorderCameraMotion,
    getCameraMotionFrames: apiMocks.getCameraMotionFrames,
    getPlayerTracking: apiMocks.getPlayerTracking,
    getPlayerTrackingFrames: apiMocks.getPlayerTrackingFrames,
    getBallTrackingFrames: apiMocks.getBallTrackingFrames,
    getBallTrackingEvents: apiMocks.getBallTrackingEvents,
    upsertOperatorSession: vi.fn<() => Promise<OperatorTime>>(async () => ({
      active_seconds: 0,
      calibrate_seconds: 0,
      annotate_seconds: 0,
      review_seconds: 0,
    })),
  };
});

const MATCH: MatchDetail = {
  id: "match-rule-checks",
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
  total_rallies: 2,
  games: [],
  total_segments: 0,
  mapped_segments: 0,
  tracked_segments: 0,
  in_progress_rallies: 2,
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
      { ...newShot(110), hitter_id: observed("a1"), landing: observed({ x: 0, y: 15 }) },
      {
        ...newShot(150),
        hitter_id: observed("b1"),
        contact_kind: observed("volley"),
        landing: observed({ x: 0, y: -18 }),
      }, // Red Check 4
    ],
  });
  const r2Unseen = numberShots({
    ...newRally(2, null),
    end_frame: null,
    status: "in_progress",
    score: observed({ serving: -1, receiving: 0, server_number: 2 }), // Red Check 8
    serving_team_id: observed("A"),
  });
  return [{ number: 1, start_frame: 0, end_frame: 1_000_000, rallies: [r1, r2Unseen] }];
}

function renderWorkspace(workspace: "annotate" | "review" | "calibrate", games: Game[]) {
  apiMocks.getGames.mockResolvedValue(games);
  apiMocks.replaceGames.mockImplementation(async (_id: string, next: Game[]) => next);
  const client = new QueryClient();
  const tree = (active: typeof workspace) => (
    <QueryClientProvider client={client}>
      <Workspace match={MATCH} workspace={active} onOpenCalibrate={() => {}} />
    </QueryClientProvider>
  );
  const result = render(tree(workspace));
  return { ...result, setWorkspace: (active: typeof workspace) => result.rerender(tree(active)) };
}

beforeEach(() => {
  // happy-dom lacks requestVideoFrameCallback / cancelVideoFrameCallback on HTMLVideoElement.
  HTMLVideoElement.prototype.requestVideoFrameCallback = () => 1;
  HTMLVideoElement.prototype.cancelVideoFrameCallback = () => {};
  apiMocks.getPlaySegments.mockResolvedValue([]);
  apiMocks.replacePlaySegments.mockImplementation(async (_id, segments) => segments);
  apiMocks.getCalibrations.mockResolvedValue([]);
  apiMocks.getPlayerAnchors.mockResolvedValue([]);
  apiMocks.getTeamEnds.mockResolvedValue([]);
  apiMocks.getRuleCheckFlags.mockResolvedValue([]);
  const motion: CameraMotionOut = {
    status: "ready",
    progress: 0,
    total_spans: 0,
    tracked_spans: 0,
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
    status: "idle",
    device: "cpu",
    total_segments: 0,
    tracked_segments: 0,
    progress: 0,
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
  apiMocks.getPlayerTrackingFrames.mockResolvedValue({
    start_frame: 0,
    end_frame: 0,
    solve: "idle",
    frames: [],
  });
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
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.clearAllMocks();
});

describe("Workspace Court layout", () => {
  it("swaps slots in Annotate and Review, preserves the video and sizes, and restores on reload", () => {
    const { container, setWorkspace, unmount } = renderWorkspace("annotate", []);
    const monitor = container.querySelector<HTMLElement>('[data-panel="monitor"]')!;
    const court = container.querySelector<HTMLElement>('[data-panel="court"]')!;
    const sizes = container.querySelector<HTMLElement>(".workspace")!.style.cssText;
    const video = loadVideoMetadata(container);
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(monitor.classList.contains("area-main")).toBe(true);
    expect(court.classList.contains("area-side")).toBe(true);
    expect(court.querySelector("svg")?.getAttribute("data-orientation")).toBe("vertical");

    fireEvent.click(within(monitor).getByRole("button", { name: "Swap Court and Monitor" }));
    expect(court.classList.contains("area-main")).toBe(true);
    expect(monitor.classList.contains("area-side")).toBe(true);
    expect(court.querySelector("svg")?.getAttribute("data-orientation")).toBe("horizontal");
    expect(container.querySelector<HTMLElement>(".workspace")!.style.cssText).toBe(sizes);
    expect(monitor.querySelector("video")).toBe(video);
    expect(video.currentTime).toBe(frameToSeekTime(1));
    expect(within(monitor).getByRole("button", { name: "Play" })).toBeTruthy();
    expect(monitor.querySelector(".panel-head .monitor-readout")?.textContent).toBe("00:00:00:01");
    const players = within(monitor).getByRole("button", { name: "Players" });
    fireEvent.click(players);
    expect(players.getAttribute("aria-pressed")).toBe("false");
    for (const name of ["Swap A", "Swap B", "Swap ends"]) {
      expect(within(monitor).getByRole("button", { name })).toBeTruthy();
    }
    fireEvent.pointerDown(court);
    fireEvent.pointerDown(video);
    expect(monitor.classList.contains("focused")).toBe(true);

    setWorkspace("calibrate");
    expect(monitor.classList.contains("area-main")).toBe(true);
    expect(screen.queryByRole("button", { name: "Swap Court and Monitor" })).toBeNull();
    fireEvent.keyDown(window, { key: "`" });
    expect(monitor.classList.contains("area-main")).toBe(true);

    setWorkspace("review");
    expect(monitor.classList.contains("area-side")).toBe(true);
    fireEvent.keyDown(window, { key: "`" });
    expect(monitor.classList.contains("area-main")).toBe(true);
    fireEvent.click(
      within(container.querySelector<HTMLElement>('[data-panel="court"]')!).getByRole("button", {
        name: "Swap Court and Monitor",
      }),
    );
    expect(monitor.classList.contains("area-side")).toBe(true);
    unmount();

    const reloaded = renderWorkspace("annotate", []);
    expect(reloaded.container.querySelector('[data-panel="court"].area-main')).toBeTruthy();
    expect(reloaded.container.querySelector('[data-panel="monitor"].area-side')).toBeTruthy();
  });

  it("remembers the orientation of each slot separately", () => {
    const { container, unmount } = renderWorkspace("annotate", []);
    const orientation = () =>
      within(container)
        .getByRole("img", { name: "Court diagram" })
        .getAttribute("data-orientation");
    fireEvent.click(screen.getByRole("button", { name: "Vertical" }));
    expect(orientation()).toBe("horizontal");
    fireEvent.keyDown(window, { key: "`" });
    expect(orientation()).toBe("horizontal");
    fireEvent.click(screen.getByRole("button", { name: "Horizontal" }));
    expect(orientation()).toBe("vertical");
    unmount();

    const reloaded = renderWorkspace("annotate", []);
    const svg = within(reloaded.container).getByRole("img", { name: "Court diagram" });
    expect(svg.getAttribute("data-orientation")).toBe("vertical");
    fireEvent.keyDown(window, { key: "`" });
    expect(svg.getAttribute("data-orientation")).toBe("horizontal");
  });

  it.each(["annotate", "calibrate"] as const)(
    "uses Space for a Court pan and for standalone playback in %s",
    (workspace) => {
      const { container } = renderWorkspace(workspace, []);
      const video = loadVideoMetadata(container);
      const play = vi.spyOn(video, "play").mockResolvedValue();
      if (workspace === "calibrate") {
        fireEvent.click(screen.getByRole("tab", { name: "Players" }));
      }
      const svg = container.querySelector<SVGSVGElement>("svg.court")!;
      vi.spyOn(svg, "getBoundingClientRect").mockReturnValue(
        DOMRect.fromRect({ width: 320, height: 672 }),
      );
      svg.setPointerCapture = vi.fn<(pointerId: number) => void>();
      fireEvent(svg, wheelEvent({ clientX: 160, clientY: 336, deltaY: -100 }));
      const drawing = svg.querySelector(".surround")!.parentElement!;
      expect(drawing.getAttribute("transform")).toBe("matrix(1.5 0 0 1.5 0 0)");

      const fit = screen.getByRole("button", { name: "Fit" });
      if (workspace === "annotate") fit.focus();
      const keyTarget = workspace === "annotate" ? fit : window;
      fireEvent.keyDown(keyTarget, { key: " " });
      fireEvent.pointerDown(svg, { pointerId: 1, clientX: 160, clientY: 336 });
      fireEvent.pointerMove(svg, { pointerId: 1, clientX: 190, clientY: 360 });
      fireEvent.pointerUp(svg, { pointerId: 1, clientX: 190, clientY: 360 });
      expect(fireEvent.keyUp(keyTarget, { key: " " })).toBe(false);
      expect(drawing.getAttribute("transform")).toBe("matrix(1.5 0 0 1.5 30 24)");
      expect(play).not.toHaveBeenCalled();

      fireEvent.click(fit);
      expect(drawing.getAttribute("transform")).toBe("matrix(1 0 0 1 0 0)");
      fireEvent.keyDown(window, { key: " " });
      fireEvent.keyUp(window, { key: " " });
      expect(play).toHaveBeenCalledTimes(1);
    },
  );

  it("drops a pending Space playback action on blur or when focus moves into a text input", () => {
    const { container } = renderWorkspace("annotate", []);
    const play = vi.spyOn(loadVideoMetadata(container), "play").mockResolvedValue();

    fireEvent.keyDown(window, { key: " " });
    fireEvent.blur(window);
    fireEvent.keyUp(window, { key: " " });
    expect(play).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: " " });
    fireEvent.keyDown(window, { key: "/" });
    const input = screen.getByRole("textbox", { name: /go to a frame number/i });
    expect(document.activeElement).toBe(input);
    fireEvent.keyUp(input, { key: " " });
    expect(play).not.toHaveBeenCalled();
  });

  it("keeps sections collapsed independently across Calibrate tabs and leaves their activation keys to the browser", () => {
    const { container } = renderWorkspace("calibrate", []);
    const play = vi.spyOn(loadVideoMetadata(container), "play").mockResolvedValue();
    const main = screen.getByRole("button", { name: /Main View Calibrations/ });
    main.focus();
    for (const key of ["Enter", " "]) {
      expect(fireEvent.keyDown(main, { key })).toBe(true);
      expect(fireEvent.keyUp(main, { key })).toBe(true);
    }
    expect(play).not.toHaveBeenCalled();
    fireEvent.click(main);
    expect(main.getAttribute("aria-expanded")).toBe("false");
    expect(
      document.getElementById(main.getAttribute("aria-controls")!)?.hasAttribute("inert"),
    ).toBe(true);
    expect(
      screen
        .getByRole("button", { name: /Sideline View Calibrations/ })
        .getAttribute("aria-expanded"),
    ).toBe("true");

    fireEvent.click(screen.getByRole("tab", { name: "Players" }));
    const court = screen.getByRole("button", { name: "Toggle Court preview" });
    court.focus();
    for (const key of ["Enter", " "]) {
      expect(fireEvent.keyDown(court, { key })).toBe(true);
      expect(fireEvent.keyUp(court, { key })).toBe(true);
    }
    const swapA = screen.getByRole("button", { name: /Swap A/i });
    swapA.focus();
    for (const key of ["Enter", " "]) {
      expect(fireEvent.keyDown(swapA, { key })).toBe(true);
      expect(fireEvent.keyUp(swapA, { key })).toBe(true);
    }
    expect(play).not.toHaveBeenCalled();
    fireEvent.click(court);
    expect(court.getAttribute("aria-expanded")).toBe("false");
    expect(
      document.getElementById(court.getAttribute("aria-controls")!)?.hasAttribute("inert"),
    ).toBe(true);
    expect(screen.getByRole("button", { name: "Fit" })).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Ball" }));
    expect(
      screen.getByRole("button", { name: /Ball Tracking/ }).getAttribute("aria-expanded"),
    ).toBe("true");
    fireEvent.click(screen.getByRole("tab", { name: "Landmarks" }));
    const restored = screen.getByRole("button", { name: /Main View Calibrations/ });
    expect(restored.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(restored);
    expect(document.getElementById(restored.getAttribute("aria-controls")!)?.hidden).toBe(false);
  });

  it("lets a focused Court control handle Space without toggling playback", () => {
    const { container } = renderWorkspace("annotate", []);
    const play = vi.spyOn(loadVideoMetadata(container), "play").mockResolvedValue();
    const fit = screen.getByRole("button", { name: "Fit" });
    fit.focus();

    expect(fireEvent.keyDown(fit, { key: " " })).toBe(true);
    expect(fireEvent.keyUp(fit, { key: " " })).toBe(true);
    expect(play).not.toHaveBeenCalled();
  });

  it("replays the selected Rally from its start on Space release at its end", async () => {
    const { container } = renderWorkspace("annotate", sampleGames());
    const video = loadVideoMetadata(container);
    const play = vi.spyOn(video, "play").mockResolvedValue();
    await screen.findByTitle(/^Game 1 Rally 1: frames 100–300 \(/);
    fireEvent.click(container.querySelector(".r-row")!);
    fireEvent.keyDown(window, { key: "/" });
    const input = screen.getByRole("textbox", { name: /go to a frame number/i });
    fireEvent.change(input, { target: { value: "300" } });
    fireEvent.submit(input.closest("form")!);
    expect(video.currentTime).toBe(frameToSeekTime(300));

    fireEvent.keyDown(window, { key: " " });
    expect(play).not.toHaveBeenCalled();
    fireEvent.keyUp(window, { key: " " });
    expect(video.currentTime).toBe(frameToSeekTime(100));
    expect(play).toHaveBeenCalledTimes(1);
  });
});

function loadVideoMetadata(container: HTMLElement) {
  const video = container.querySelector<HTMLVideoElement>("video")!;
  Object.defineProperty(video, "duration", { value: 20, configurable: true });
  fireEvent(video, new Event("loadedmetadata"));
  return video;
}

function mockFullTimelineRuler(container: HTMLElement) {
  const ruler = container.querySelector<HTMLElement>(".ruler")!;
  vi.spyOn(ruler, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ width: 1200 }));
}

it("shows selectable, read-only Rally and Shot lanes in Calibrate without the Issues lane", async () => {
  const games = sampleGames();
  games[0]!.rallies[0]!.entries.splice(1, 0, { type: "gap", missing: "odd" });
  const { container } = renderWorkspace("calibrate", games);
  const video = loadVideoMetadata(container);
  mockFullTimelineRuler(container);
  const timeline = within(container.querySelector<HTMLElement>('[data-panel="timeline"]')!);
  const clip = await timeline.findByTitle(/^Game 1 Rally 1: frames 100–300 \(/);
  const shot = timeline.getByRole("button", { name: "Shot 2 at frame 150" });
  const gap = timeline.getByRole("button", { name: "odd gap" });
  expect(timeline.queryByText("Issues")).toBeNull();
  expect(clip.querySelector(".seg-handle")).toBeNull();
  expect(shot.title).toBe("Shot 2 at frame 150");
  expect(shot.classList.contains("draggable")).toBe(false);
  expect(gap.title).toBe("An odd number of Shots unseen");

  const initialTime = video.currentTime;
  for (const [target, x] of [
    [clip, 100],
    [shot, 150],
    [gap, 130],
  ] as const) {
    fireEvent.pointerDown(target, { pointerId: 1, clientX: x, clientY: 5 });
    fireEvent.pointerMove(target, { pointerId: 1, clientX: x + 20, clientY: 5 });
    fireEvent.pointerUp(target, { pointerId: 1, clientX: x + 20, clientY: 5 });
    fireEvent.click(target, { detail: 1 });
    expect(target.getAttribute("aria-pressed")).toBe("false");
    expect(video.currentTime).toBe(initialTime);
  }

  fireEvent.pointerDown(clip, { pointerId: 1, clientX: 100, clientY: 5 });
  fireEvent.pointerUp(clip, { pointerId: 1, clientX: 100, clientY: 5 });
  fireEvent.click(clip, { detail: 1 });
  expect(clip.getAttribute("aria-pressed")).toBe("true");
  expect(video.currentTime).toBe(frameToSeekTime(100));

  fireEvent.pointerDown(shot, { pointerId: 1, clientX: 150, clientY: 5 });
  fireEvent.pointerUp(shot, { pointerId: 1, clientX: 150, clientY: 5 });
  fireEvent.click(shot, { detail: 1 });
  expect(shot.getAttribute("aria-pressed")).toBe("true");
  expect(video.currentTime).toBe(frameToSeekTime(150));

  fireEvent.pointerDown(gap, { pointerId: 1, clientX: 130, clientY: 5 });
  fireEvent.pointerUp(gap, { pointerId: 1, clientX: 130, clientY: 5 });
  fireEvent.click(gap, { detail: 1 });
  expect(gap.getAttribute("aria-pressed")).toBe("true");
  expect(video.currentTime).toBe(frameToSeekTime(150));

  for (const [target, action] of [
    [clip, "Delete Rally"],
    [shot, "Delete Shot"],
    [gap, "Delete Observation Gap"],
  ] as const) {
    fireEvent.contextMenu(target, { button: 2 });
    const item = screen.getByRole("menuitem", { name: action });
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(item.title).toBe("Available in Annotate");
    fireEvent.keyDown(item, { key: "Escape" });
  }
  expect(apiMocks.replaceGames).not.toHaveBeenCalled();
});

describe("Workspace live rule checks and F8 navigation", () => {
  it("flags a Shot check in Annotate, skips it with F8, and unflags it in Review after reload", async () => {
    const games = sampleGames();
    const flags = new Map<string, RuleCheckFlag>();
    apiMocks.getRuleCheckFlags.mockImplementation(async () => [...flags.values()]);
    apiMocks.setRuleCheckFlag.mockImplementation(async (_id, flag) => {
      flags.set(flag.key, flag);
    });
    apiMocks.deleteRuleCheckFlag.mockImplementation(async (_id, key) => {
      flags.delete(key);
    });
    const room = renderWorkspace("annotate", games);
    loadVideoMetadata(room.container);
    await screen.findByRole("button", { name: /● 2\s*issues/ });
    fireEvent.keyDown(window, { key: "F8" });
    fireEvent.click(await screen.findByRole("button", { name: "Flag" }));
    fireEvent.change(screen.getByRole("textbox", { name: "False positive note (optional)" }), {
      target: { value: "Foot was outside the kitchen" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save flag" }));
    await screen.findByText("false positive");
    expect(screen.getByText(/Foot was outside the kitchen/).closest(".badge")?.className).toContain(
      "false-positive",
    );
    expect(screen.getByRole("button", { name: /● 1\s*issue$/ })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /Shot issue at frame 150: .*false positive/ }).className,
    ).toContain("false-positive");
    expect(apiMocks.replaceGames).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "F8" });
    expect(screen.getByText(/Issue 1\/1 · G1 R2 · Score cannot be negative/)).toBeTruthy();
    room.unmount();

    const review = renderWorkspace("review", games);
    loadVideoMetadata(review.container);
    fireEvent.click(
      await screen.findByRole("button", { name: /Shot issue at frame 150: .*false positive/ }),
    );
    expect(await screen.findByText(/Foot was outside the kitchen/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Unflag" }));
    await screen.findByRole("button", { name: /● 2\s*issues/ });
    expect(screen.queryByText("false positive")).toBeNull();
  });

  it("cycles issues with F8 / Shift+F8 (including Unseen Rallies), updates live on edit & undo/redo, and never blocks Enter", async () => {
    const { container } = renderWorkspace("annotate", sampleGames());
    loadVideoMetadata(container);
    // Wait for Games to load and StatusBar to display 2 red issues.
    const statusIssues = await screen.findByRole("button", { name: /● 2\s*issues/ });
    expect(statusIssues).toBeTruthy();

    // F8 jumps to Issue 1/2: G1 R1 Shot 2 two-bounce rule -> Shot tab, Contact Kind cursor.
    fireEvent.keyDown(window, { key: "F8" });
    expect(screen.getByText(/Issue 1\/2 · G1 R1 · Shot 2 must be a Bounce/)).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Contact Kind" }).closest(".insp-row")?.className,
    ).toContain("cursor");

    // F8 again jumps to Issue 2/2: Unseen G1 R2 negative score -> Rally tab, Score called cursor.
    fireEvent.keyDown(window, { key: "F8" });
    expect(screen.getByText(/Issue 2\/2 · G1 R2 · Score cannot be negative\./)).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Score called" }).closest(".insp-row")?.className,
    ).toContain("cursor");

    // Shift+F8 steps back to Issue 1/2 (Shot 2).
    fireEvent.keyDown(window, { key: "F8", shiftKey: true });
    expect(screen.getByText(/Issue 1\/2 · G1 R1 · Shot 2 must be a Bounce/)).toBeTruthy();

    // Held/repeated F8 keydown is ignored and does not advance selection.
    fireEvent.keyDown(window, { key: "F8", repeat: true });
    expect(screen.getByText(/Issue 1\/2 · G1 R1 · Shot 2 must be a Bounce/)).toBeTruthy();

    // F8 is ignored inside a text input.
    const input = document.createElement("input");
    document.body.appendChild(input);
    try {
      fireEvent.keyDown(input, { key: "F8" });
      expect(screen.getByText(/Issue 1\/2 · G1 R1 · Shot 2 must be a Bounce/)).toBeTruthy();
    } finally {
      input.remove();
    }

    // Pressing Enter (Mark Done) is NEVER blocked by Red issues!
    fireEvent.keyDown(window, { key: "Enter" });
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalled());
    const r1Row = container.querySelectorAll(".r-row")[0]!;
    expect(r1Row.querySelector(".status-mark.done")).toBeTruthy();

    // Clicking the Timeline Shot triangle selects Shot 2, switches to Shot tab, and focuses Contact Kind.
    const tri = container.querySelector<HTMLButtonElement>(".issue-tri")!;
    fireEvent.click(tri);
    expect(screen.getByText(/Issue 1\/2 · G1 R1 · Shot 2 must be a Bounce/)).toBeTruthy();

    // Fixing Shot 2 to Bounce (`b`) clears Issue 1 live across StatusBar, Timeline, and Rallies.
    fireEvent.keyDown(window, { key: "b" });
    await screen.findByRole("button", { name: /● 1\s*issue$/ });
    expect(container.querySelectorAll(".issue-tri")).toHaveLength(0);

    // Undo (Cmd+Z) restores Issue 1 live, and Redo (Shift+Cmd+Z) clears it again!
    fireEvent.keyDown(window, { key: "z", metaKey: true });
    await screen.findByRole("button", { name: /● 2\s*issues/ });
    expect(container.querySelectorAll(".issue-tri")).toHaveLength(1);

    fireEvent.keyDown(window, { key: "Z", metaKey: true, shiftKey: true });
    await screen.findByRole("button", { name: /● 1\s*issue$/ });
    expect(container.querySelectorAll(".issue-tri")).toHaveLength(0);

    // StatusBar click jumps straight to the remaining Unseen Rally issue.
    fireEvent.click(screen.getByRole("button", { name: /● 1\s*issue$/ }));
    expect(screen.getByText(/Issue 1\/1 · G1 R2 · Score cannot be negative\./)).toBeTruthy();
  });

  it("navigates via F8 / Shift+F8 and 'Shot issues in this Rally' in Review", async () => {
    const { container } = renderWorkspace("review", sampleGames());
    await screen.findByRole("button", { name: /● 2\s*issues/ });

    // F8 in Review cycles through issues and shows hints in the status bar.
    fireEvent.keyDown(window, { key: "F8" });
    expect(screen.getByText(/Issue 1\/2 · G1 R1 · Shot 2 must be a Bounce/)).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Contact Kind" }).closest(".insp-row")?.className,
    ).toContain("cursor");

    // F8 again advances to Unseen Rally 2 on the Rally tab; Shift+F8 steps back.
    fireEvent.keyDown(window, { key: "F8" });
    expect(screen.getByText(/Issue 2\/2 · G1 R2 · Score cannot be negative\./)).toBeTruthy();
    fireEvent.keyDown(window, { key: "F8", shiftKey: true });
    expect(screen.getByText(/Issue 1\/2 · G1 R1 · Shot 2 must be a Bounce/)).toBeTruthy();

    // Clicking 'Shot issues in this Rally' from the Rally tab jumps back to Shot 2.
    expect(container.querySelectorAll(".r-row")[0]!.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("tab", { name: "Rally" }));
    const shotIssueBtn = screen.getByRole("button", { name: /Shot 2:.*two-bounce rule/ });
    fireEvent.click(shotIssueBtn);
    expect(screen.getByText(/Issue 1\/2 · G1 R1 · Shot 2 must be a Bounce/)).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Contact Kind" }).closest(".insp-row")?.className,
    ).toContain("cursor");
  });

  it("shows 'No rule issues in this Match' on F8 when clean, and works in Review", async () => {
    const clean: Game[] = [
      {
        number: 1,
        start_frame: 0,
        end_frame: 1_000_000,
        rallies: [
          numberShots({
            ...newRally(1, 100),
            end_frame: 300,
            score: observed({ serving: 0, receiving: 0, server_number: 2 }),
            serving_team_id: observed("A"),
          }),
        ],
      },
    ];
    renderWorkspace("review", clean);
    await screen.findByRole("button", { name: "No issues" });
    fireEvent.keyDown(window, { key: "F8" });
    expect(screen.getByText("No rule issues in this Match")).toBeTruthy();
  });

  it("lists F8 / Shift+F8 in ShortcutSheet", () => {
    const showModal = vi.fn<() => void>();
    HTMLDialogElement.prototype.showModal = showModal;
    render(<ShortcutSheet onClose={vi.fn<() => void>()} />);
    expect(screen.getByText("Next / previous rule issue")).toBeTruthy();
    expect(screen.getByText("F8")).toBeTruthy();
    expect(screen.getByText("⇧F8")).toBeTruthy();
  });

  it("warns on missing Serve and Return landings across Timeline, Inspector, and StatusBar, and clears live on landing click", async () => {
    const games: Game[] = [
      {
        number: 1,
        start_frame: 0,
        end_frame: 1_000_000,
        rallies: [
          numberShots({
            ...newRally(1, 100),
            end_frame: 300,
            status: "in_progress",
            score: observed({ serving: 0, receiving: 0, server_number: 2 }),
            serving_team_id: observed("A"),
            server_id: observed("a1"),
            returner_id: observed("b1"),
            entries: [
              { ...newShot(110), hitter_id: observed("a1") },
              { ...newShot(150), hitter_id: observed("b1"), contact_kind: observed("bounce") },
            ],
          }),
        ],
      },
    ];
    const { container } = renderWorkspace("annotate", games);
    loadVideoMetadata(container);

    // StatusBar shows 2 amber issues (Serve and Return) and Timeline shows 2 amber triangles.
    const statusIssues = await screen.findByRole("button", { name: /● 2\s*issues/ });
    expect(statusIssues.querySelector(".sb-red")).toBeNull();
    expect(statusIssues.querySelector(".sb-amber")?.textContent).toBe("● 2");
    expect(container.querySelectorAll(".issue-tri.amber")).toHaveLength(2);

    // F8 jumps to Shot 1's Landing row with an inline amber badge.
    fireEvent.keyDown(window, { key: "F8" });
    expect(screen.getByText(/Issue 1\/2 · G1 R1 · Serve has no landing/)).toBeTruthy();
    const landingRow = screen.getByRole("button", { name: "Landing" }).closest(".insp-row")!;
    expect(landingRow.className).toContain("cursor");
    expect(landingRow.querySelector(".badge.amber")?.textContent).toContain("Serve has no landing");

    // Enter (Mark Done) is never blocked by the warning.
    fireEvent.keyDown(window, { key: "Enter" });
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalled());
    expect(container.querySelector(".r-row .status-mark.done")).toBeTruthy();

    // Clicking the Court diagram records the Serve's landing and clears its warning live.
    const svg = container.querySelector<SVGSVGElement>("svg.court")!;
    vi.spyOn(svg, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 0, y: 0, width: 320, height: 672 }),
    );
    fireEvent.pointerDown(svg.querySelector(".zone-bc")!, {
      pointerId: 1,
      clientX: 160,
      clientY: 136,
    });
    await screen.findByRole("button", { name: /● 1\s*issue$/ });
    expect(container.querySelectorAll(".issue-tri.amber")).toHaveLength(1);
  });
});

describe("Workspace Timeline edge edits", () => {
  it("clears a Rally edge preview when switching to Calibrate during a drag", async () => {
    const { container, setWorkspace } = renderWorkspace("annotate", sampleGames());
    const video = loadVideoMetadata(container);
    mockFullTimelineRuler(container);
    const clip = await screen.findByTitle(/^Game 1 Rally 1: frames 100–300 \(/);
    const handle = clip.querySelector(".seg-handle.end")!;
    fireEvent.pointerDown(handle, { pointerId: 1, clientX: 301 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 350 });
    expect(clip.title).toMatch(/^Game 1 Rally 1: frames 100–350 \(/);
    expect(video.currentTime).toBe(frameToSeekTime(350));

    setWorkspace("calibrate");
    expect(clip.title).toMatch(/^Game 1 Rally 1: frames 100–300 \(/);
    expect(clip.querySelector(".seg-handle")).toBeNull();
    expect(video.currentTime).toBe(frameToSeekTime(0));
    fireEvent.pointerUp(clip, { pointerId: 1, clientX: 350 });
    expect(apiMocks.replaceGames).not.toHaveBeenCalled();
  });

  it("clears a Shot contact preview when switching to Calibrate during a drag", async () => {
    const { container, setWorkspace } = renderWorkspace("annotate", sampleGames());
    loadVideoMetadata(container);
    mockFullTimelineRuler(container);
    const shot = await screen.findByRole("button", { name: "Shot 2 at frame 150" });
    fireEvent.pointerDown(shot, { pointerId: 1, clientX: 150 });
    fireEvent.pointerMove(shot, { pointerId: 1, clientX: 170 });
    expect(screen.getByRole("button", { name: "Shot 2 at frame 170" })).toBe(shot);

    setWorkspace("calibrate");
    expect(screen.getByRole("button", { name: "Shot 2 at frame 150" })).toBe(shot);
    fireEvent.pointerUp(shot, { pointerId: 1, clientX: 170 });
    expect(shot.getAttribute("aria-pressed")).toBe("false");
    expect(apiMocks.replaceGames).not.toHaveBeenCalled();
  });

  it.each(["annotate", "review"] as const)(
    "renders and commits Play Segment edges in %s",
    async (workspace) => {
      apiMocks.getPlaySegments.mockResolvedValue([
        { start_frame: 400, end_frame: 600, camera_view: "main" },
        { start_frame: 650, end_frame: 800, camera_view: "sideline" },
      ]);
      const { container } = renderWorkspace(workspace, sampleGames());
      loadVideoMetadata(container);
      mockFullTimelineRuler(container);
      const segment = await screen.findByTitle("Main View Play Segment, frames 400–600");
      expect(segment.querySelector(".seg-handle.start")).toBeTruthy();
      const handle = segment.querySelector(".seg-handle.end")!;
      fireEvent.pointerDown(handle, { pointerId: 1, clientX: 601 });
      fireEvent.pointerMove(handle, { pointerId: 1, clientX: 700 });
      expect(apiMocks.replacePlaySegments).not.toHaveBeenCalled();

      fireEvent.pointerUp(handle, { pointerId: 1, clientX: 700 });
      await waitFor(() =>
        expect(apiMocks.replacePlaySegments).toHaveBeenCalledExactlyOnceWith(MATCH.id, [
          { start_frame: 400, end_frame: 649, camera_view: "main" },
          { start_frame: 650, end_frame: 800, camera_view: "sideline" },
        ]),
      );
    },
  );

  it("previews the pointer frame and records one undoable Rally edit in Review", async () => {
    const games = sampleGames();
    const { container } = renderWorkspace("review", games);
    const video = loadVideoMetadata(container);
    mockFullTimelineRuler(container);
    const clip = await screen.findByTitle(/^Game 1 Rally 1: frames 100–300 \(/);
    const handle = clip.querySelector(".seg-handle.end")!;
    fireEvent.pointerDown(handle, { pointerId: 1, clientX: 301 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 120 });
    expect(screen.getByText("Stopped at Shot 2's contact (frame 150)")).toBeTruthy();
    expect(video.currentTime).toBe(frameToSeekTime(120));
    expect(container.querySelector<HTMLElement>(".playhead")?.style.left).toBe("0%");
    expect(screen.getByRole("tab", { name: "Rally" }).getAttribute("aria-selected")).toBe("true");
    expect(apiMocks.replaceGames).not.toHaveBeenCalled();

    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 120 });
    expect(video.currentTime).toBe(frameToSeekTime(0));
    expect(screen.getByTitle(/^Game 1 Rally 1: frames 100–150 \(/)).toBe(clip);
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalledTimes(1));

    fireEvent.pointerDown(handle, { pointerId: 2, clientX: 151 });
    fireEvent.pointerMove(handle, { pointerId: 2, clientX: 200 });
    expect(video.currentTime).toBe(frameToSeekTime(200));
    fireEvent.keyDown(window, { key: "z", metaKey: true });
    expect(video.currentTime).toBe(frameToSeekTime(0));
    fireEvent.pointerUp(handle, { pointerId: 2, clientX: 200 });
    expect(screen.getByTitle(/^Game 1 Rally 1: frames 100–300 \(/)).toBe(clip);
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenLastCalledWith(MATCH.id, games));

    fireEvent.keyDown(window, { key: "z", metaKey: true });
    expect(screen.getByText("Nothing to undo")).toBeTruthy();
    expect(apiMocks.replaceGames).toHaveBeenCalledTimes(2);
  });
});
