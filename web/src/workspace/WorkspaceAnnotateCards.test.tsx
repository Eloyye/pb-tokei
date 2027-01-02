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
import { inferred, newRally, newShot, numberShots, observed } from "../lib/rallyLog";
import { ROSTER } from "../lib/testRoster";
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
  id: "match-annotate-cards",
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
  done_rallies: 2,
  total_rallies: 4,
  games: [],
  total_segments: 0,
  mapped_segments: 0,
  tracked_segments: 0,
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

function multiGameMatch(): Game[] {
  const g1r1 = numberShots({
    ...newRally(1, 100),
    end_frame: 220,
    status: "done",
    score: observed({ serving: 0, receiving: 0, server_number: 2 }),
    serving_team_id: observed("A"),
    server_id: observed("a1"),
    returner_id: observed("b1"),
    entries: [{ ...newShot(110), hitter_id: observed("a1"), landing: observed({ x: 0, y: 15 }) }],
  });
  const g1r2 = numberShots({
    ...newRally(2, 260),
    end_frame: 380,
    status: "done",
    score: observed({ serving: 1, receiving: 0, server_number: 2 }),
    serving_team_id: observed("A"),
    server_id: observed("a1"),
    returner_id: observed("b2"),
    entries: [{ ...newShot(270), hitter_id: observed("a1"), landing: observed({ x: 0, y: 16 }) }],
  });
  const g2r1 = numberShots({
    ...newRally(1, 500),
    end_frame: 700,
    status: "in_progress",
    score: inferred({ serving: 0, receiving: 0, server_number: 2 }),
    serving_team_id: observed("A"),
    server_id: observed("a1"),
    returner_id: observed("b1"),
    entries: [
      {
        ...newShot(520),
        hitter_id: inferred("a1"),
        shot_class: observed("soft"),
        landing: observed({ x: 0, y: 15 }),
      },
    ],
  });
  const g2r2 = numberShots({
    ...newRally(2, 760),
    end_frame: 900,
    status: "empty",
    score: inferred({ serving: 1, receiving: 0, server_number: 2 }),
    serving_team_id: observed("A"),
    server_id: observed("a1"),
    returner_id: observed("b2"),
    entries: [],
  });
  return [
    { number: 1, start_frame: 100, end_frame: 380, rallies: [g1r1, g1r2] },
    {
      number: 2,
      start_frame: 500,
      end_frame: 900,
      rallies: [g2r1, g2r2],
      adjustments: [{ after_rally: 1, kind: "technical_foul", team_id: "A" }],
    },
  ];
}

function renderAnnotateWorkspace(games: Game[]) {
  apiMocks.getGames.mockResolvedValue(games);
  apiMocks.replaceGames.mockImplementation(async (_id, next) => next);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <Workspace match={MATCH} workspace="annotate" onOpenCalibrate={vi.fn<() => void>()} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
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

describe("Workspace Annotate cards and StatusBar E2E", () => {
  it("starts finished Game 1 folded, unfolds it via PgUp from Game 2, returns via PgDn, and edits an Adjustment inside a Game card", async () => {
    renderAnnotateWorkspace(multiGameMatch());

    const game1Card = await screen.findByRole("region", { name: "Game 1" });
    const game2Card = screen.getByRole("region", { name: "Game 2" });
    const game1Toggle = within(game1Card).getByRole("button", { name: "Toggle Game 1" });
    const game2Toggle = within(game2Card).getByRole("button", { name: "Toggle Game 2" });

    // Game 1 is finished and starts folded; Game 2 is active and open.
    expect(game1Toggle.getAttribute("aria-expanded")).toBe("false");
    expect(game1Card.querySelector(".card-head .status-mark.done")).toBeTruthy();
    expect(game2Toggle.getAttribute("aria-expanded")).toBe("true");
    expect(game2Card.querySelector(".card-head .status-mark.in_progress")).toBeTruthy();

    // Select Game 2 Rally 1, then press PgUp to navigate into finished Game 1.
    const g2r1Row = within(game2Card).getByRole("button", { name: /R1.*0-0-2/ });
    fireEvent.click(g2r1Row);
    expect(g2r1Row.getAttribute("aria-pressed")).toBe("true");

    fireEvent.keyDown(window, { key: "PageUp" });
    expect(game1Toggle.getAttribute("aria-expanded")).toBe("true");
    expect(game1Card.classList.contains("active")).toBe(true);
    expect(
      within(game1Card)
        .getByRole("button", { name: /R2.*1-0-2/ })
        .getAttribute("aria-pressed"),
    ).toBe("true");

    // PgDn moves back to Game 2 Rally 1.
    fireEvent.keyDown(window, { key: "PageDown" });
    expect(g2r1Row.getAttribute("aria-pressed")).toBe("true");

    // Edit the Adjustment row living between R1 and R2 inside Game 2's card.
    const adjRow = within(game2Card).getByRole("group", { name: "Technical Foul after Rally 1" });
    fireEvent.click(within(adjRow).getByRole("radio", { name: "Correction" }));
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalled());
    const correctionRow = within(game2Card).getByRole("group", {
      name: "Score Correction after Rally 1",
    });
    const scoreInput = within(correctionRow).getByLabelText("Corrected score");
    fireEvent.change(scoreInput, { target: { value: "3-1-2" } });
    fireEvent.keyDown(scoreInput, { key: "Enter" });
    await waitFor(() =>
      expect(apiMocks.replaceGames.mock.lastCall?.[1][1]?.adjustments?.[0]).toMatchObject({
        kind: "score_correction",
        score: { serving: 3, receiving: 1, server_number: 2 },
      }),
    );
  });

  it("keeps Inspector field cursor navigation (Tab/Shift+Tab), A (accept inferred), and C (cycle certainty) working across Shot and Rally cards when secondary cards are folded", async () => {
    renderAnnotateWorkspace(multiGameMatch());

    const game2Card = await screen.findByRole("region", { name: "Game 2" });
    fireEvent.click(within(game2Card).getByRole("button", { name: /R1.*0-0-2/ }));

    // Select Shot 1 in the Shot tab and fold Positions at contact & Derived cards.
    const shotCard = screen.getByRole("region", { name: "Shot 1" });
    fireEvent.click(screen.getByRole("button", { name: "Toggle Positions at contact" }));
    fireEvent.click(screen.getByRole("button", { name: "Toggle Derived" }));
    expect(
      screen
        .getByRole("button", { name: "Toggle Positions at contact" })
        .getAttribute("aria-expanded"),
    ).toBe("false");
    expect(
      screen.getByRole("button", { name: "Toggle Derived" }).getAttribute("aria-expanded"),
    ).toBe("false");

    // Cursor starts on Hitter (inferred a1); pressing A accepts it as Observed.
    const hitterRow = within(shotCard)
      .getByRole("button", { name: "Hitter" })
      .closest<HTMLElement>(".insp-row")!;
    expect(hitterRow.className).toContain("cursor");
    const brightChip = within(hitterRow).getByRole("radio", { name: "Bright" });
    expect(brightChip.classList.contains("cert-inferred")).toBe(true);

    fireEvent.keyDown(window, { key: "a" });
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalledTimes(1));
    expect(brightChip.classList.contains("cert-observed")).toBe(true);

    // Tab moves cursor to Shot Class; Shift+Tab moves back; C cycles certainty on Shot Class.
    fireEvent.keyDown(window, { key: "Tab" });
    const shotClassRow = within(shotCard)
      .getByRole("button", { name: "Shot Class" })
      .closest(".insp-row")!;
    expect(shotClassRow.className).toContain("cursor");

    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(hitterRow.className).toContain("cursor");

    fireEvent.keyDown(window, { key: "Tab" });
    fireEvent.keyDown(window, { key: "c" });
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalledTimes(2));
    expect(apiMocks.replaceGames.mock.lastCall?.[1][1]?.rallies[0]?.entries[0]).toMatchObject({
      type: "shot",
      shot_class: { value: "soft", certainty: "inferred" },
    });

    // Switch to Rally tab, move cursor to Score called with Tab, and accept inferred score with A.
    fireEvent.click(screen.getByRole("tab", { name: "Rally" }));
    const rallyCard = screen.getByRole("region", { name: "Game 2 · Rally 1" });
    expect(rallyCard.querySelector(".card-head .status-mark.in_progress")).toBeTruthy();

    fireEvent.keyDown(window, { key: "Tab" });
    const scoreRow = within(rallyCard)
      .getByRole("button", { name: "Score called" })
      .closest(".insp-row")!;
    expect(scoreRow.className).toContain("cursor");
    expect(scoreRow.querySelector(".val.cert-inferred")).toBeTruthy();

    fireEvent.keyDown(window, { key: "a" });
    await waitFor(() => expect(apiMocks.replaceGames).toHaveBeenCalledTimes(3));
    expect(scoreRow.querySelector(".val.cert-observed")).toBeTruthy();
  });

  it("updates StatusBar save StatusMark live from running to done to failed across edits", async () => {
    renderAnnotateWorkspace(multiGameMatch());

    const game2Card = await screen.findByRole("region", { name: "Game 2" });
    fireEvent.click(within(game2Card).getByRole("button", { name: /R1.*0-0-2/ }));

    // Initially Saved with done StatusMark.
    const saveState = document.querySelector(".statusbar .save-state")!;
    expect(saveState.textContent).toContain("Saved");
    expect(saveState.querySelector(".status-mark.done")).toBeTruthy();

    // Trigger an edit while replaceGames is in flight -> running StatusMark.
    let resolveSave!: (games: Game[]) => void;
    apiMocks.replaceGames.mockImplementationOnce(
      () =>
        new Promise<Game[]>((resolve) => {
          resolveSave = resolve;
        }),
    );

    fireEvent.keyDown(window, { key: "h" });
    await waitFor(() => {
      expect(saveState.textContent).toContain("Saving…");
      expect(saveState.querySelector(".status-mark.running")).toBeTruthy();
    });

    // Resolve save -> done StatusMark.
    resolveSave(apiMocks.replaceGames.mock.lastCall![1]);
    await waitFor(() => {
      expect(saveState.textContent).toContain("Saved");
      expect(saveState.querySelector(".status-mark.done")).toBeTruthy();
    });

    // Trigger another edit whose save fails -> failed StatusMark.
    apiMocks.replaceGames.mockRejectedValueOnce(new Error("server unavailable"));
    fireEvent.keyDown(window, { key: "s" });
    await waitFor(() => {
      expect(saveState.textContent).toContain("Save failed, retrying: server unavailable");
      expect(saveState.querySelector(".status-mark.failed")).toBeTruthy();
    });
  });

  it("unfolds a manually folded finished Game when navigating to another Rally inside the same Game", async () => {
    renderAnnotateWorkspace(multiGameMatch());

    const game1Card = await screen.findByRole("region", { name: "Game 1" });
    const game1Toggle = within(game1Card).getByRole("button", { name: "Toggle Game 1" });
    expect(game1Toggle.getAttribute("aria-expanded")).toBe("false");

    // Unfold Game 1 manually, select R1, then manually fold Game 1 again.
    fireEvent.click(game1Toggle);
    expect(game1Toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(within(game1Card).getByRole("button", { name: /R1.*0-0-2/ }));
    fireEvent.click(game1Toggle);
    expect(game1Toggle.getAttribute("aria-expanded")).toBe("false");

    // Pressing PgDn moves to R2 within the same Game 1 and must unfold Game 1 so R2 is visible.
    fireEvent.keyDown(window, { key: "PageDown" });
    expect(game1Toggle.getAttribute("aria-expanded")).toBe("true");
    expect(
      within(game1Card)
        .getByRole("button", { name: /R2.*1-0-2/ })
        .getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("unfolds finished Game 1 when clicking a Game 1 Rally clip on the Timeline", async () => {
    const { container } = renderAnnotateWorkspace(multiGameMatch());

    const game1Card = await screen.findByRole("region", { name: "Game 1" });
    const game2Card = screen.getByRole("region", { name: "Game 2" });
    const game1Toggle = within(game1Card).getByRole("button", { name: "Toggle Game 1" });
    expect(game1Toggle.getAttribute("aria-expanded")).toBe("false");

    // Select a Rally in Game 2 first so Game 1 stays folded.
    fireEvent.click(within(game2Card).getByRole("button", { name: /R1.*0-0-2/ }));
    expect(game1Toggle.getAttribute("aria-expanded")).toBe("false");

    // Click Game 1 Rally 1's clip on the Timeline (first .clip in the Rally lane).
    const g1Clip = container.querySelector<HTMLButtonElement>(".clip")!;
    expect(g1Clip).toBeTruthy();
    fireEvent.click(g1Clip);

    expect(game1Toggle.getAttribute("aria-expanded")).toBe("true");
    expect(
      within(game1Card)
        .getByRole("button", { name: /R1.*0-0-2/ })
        .getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("unfolds finished Game 1 when F8 jumps to a Rule Check issue inside it", async () => {
    const games = multiGameMatch();
    // Remove Serve landing in finished Game 1 Rally 1 to create a real amber Rule Check issue.
    const g1r1Shot = games[0]!.rallies[0]!.entries[0]!;
    if (g1r1Shot.type === "shot") {
      g1r1Shot.landing = { value: null, certainty: "unknown" };
    }
    renderAnnotateWorkspace(games);

    const game1Card = await screen.findByRole("region", { name: "Game 1" });
    const game2Card = screen.getByRole("region", { name: "Game 2" });
    const game1Toggle = within(game1Card).getByRole("button", { name: "Toggle Game 1" });
    expect(game1Toggle.getAttribute("aria-expanded")).toBe("false");

    // Select Game 2 Rally 1, then press F8 to jump to the Rule Check issue in Game 1 Rally 1.
    fireEvent.click(within(game2Card).getByRole("button", { name: /R1.*0-0-2/ }));
    expect(game1Toggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.keyDown(window, { key: "F8" });
    expect(game1Toggle.getAttribute("aria-expanded")).toBe("true");
    expect(
      within(game1Card)
        .getByRole("button", { name: /R1.*0-0-2/ })
        .getAttribute("aria-pressed"),
    ).toBe("true");
  });
});
