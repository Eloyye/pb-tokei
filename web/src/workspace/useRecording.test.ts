// @vitest-environment happy-dom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  type CalibrationOut,
  type Game,
  getCalibrations,
  getGames,
  getPlayerAnchors,
  getPlaySegments,
  getTeamEnds,
  type PlaySegment,
  replaceCalibrations,
  replaceGames,
  replacePlayerAnchors,
  replacePlaySegments,
  replaceTeamEnds,
} from "../api/client";
import { clearLandmark, currentFit, fitKey, placeLandmark } from "../lib/calibrations";
import { addShot, markRallyStart, NO_SELECTION, swapShotTeammates } from "../lib/annotate";
import { newGame } from "../lib/games";
import { newRally } from "../lib/rallyLog";
import { markIn, markOut, splitPlaySegmentAt } from "../lib/segments";
import { ROSTER } from "../lib/testRoster";
import { tabSaveStatus, waitUntilSaved } from "../lib/unsavedChanges";
import { useRecording, useRecordings } from "./useRecording";

type Client = typeof import("../api/client");

vi.mock("../api/client", async (importActual) => ({
  ...(await importActual<Client>()),
  getPlaySegments: vi.fn<Client["getPlaySegments"]>(),
  getCalibrations: vi.fn<Client["getCalibrations"]>(),
  getPlayerAnchors: vi.fn<Client["getPlayerAnchors"]>(),
  getTeamEnds: vi.fn<Client["getTeamEnds"]>(),
  getGames: vi.fn<Client["getGames"]>(),
  replaceGames: vi.fn<Client["replaceGames"]>(),
  replacePlaySegments: vi.fn<Client["replacePlaySegments"]>(),
  replaceCalibrations: vi.fn<Client["replaceCalibrations"]>(),
  replacePlayerAnchors: vi.fn<Client["replacePlayerAnchors"]>(),
  replaceTeamEnds: vi.fn<Client["replaceTeamEnds"]>(),
}));

const SEGMENTS: PlaySegment[] = [
  { start_frame: 100, end_frame: 199, camera_view: "main" },
  { start_frame: 300, end_frame: 399, camera_view: "sideline" },
];

function calibrationOut(view: "main" | "sideline", from: number): CalibrationOut {
  return {
    camera_view: view,
    effective_from_frame: from,
    reference_frame: from,
    landmarks: {},
    not_visible: [],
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

async function loaded(onProgressSaved?: () => void) {
  const hook = renderHook(() => useRecording("match-1", onProgressSaved));
  await waitFor(() => expect(hook.result.current[0].recording).not.toBeNull());
  return hook;
}

/** Lets the save queues send what the last edit pushed. */
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  vi.mocked(getPlaySegments).mockResolvedValue(SEGMENTS);
  vi.mocked(getCalibrations).mockResolvedValue([
    calibrationOut("main", 100),
    calibrationOut("sideline", 300),
  ]);
  vi.mocked(getPlayerAnchors).mockResolvedValue([]);
  vi.mocked(getTeamEnds).mockResolvedValue([]);
  vi.mocked(getGames).mockResolvedValue([]);
  vi.mocked(replaceGames).mockImplementation(async (_id, games) => games);
  vi.mocked(replacePlaySegments).mockImplementation(async (_id, segments) => segments);
  vi.mocked(replaceCalibrations).mockResolvedValue([]);
  vi.mocked(replacePlayerAnchors).mockImplementation(async (_id, anchors) => anchors);
  vi.mocked(replaceTeamEnds).mockImplementation(async (_id, ends) => ends);
});

const heldSaves: (() => void)[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const release of heldSaves.splice(0)) release();
  cleanup();
  await flush();
  vi.clearAllMocks();
  if (tabSaveStatus().state !== "saved") {
    throw new Error(`useRecording test leaked save status: ${tabSaveStatus().state}`);
  }
});

/** Holds the next Play Segments save in flight; the returned function lets it land. */
function holdNextSegmentsSave(): () => void {
  let land: (() => void) | undefined;
  vi.mocked(replacePlaySegments).mockImplementationOnce(
    (_id, segments) =>
      new Promise((resolve) => {
        land = () => resolve(segments);
      }),
  );
  const release = () => {
    land?.();
    land = undefined;
  };
  heldSaves.push(release);
  return release;
}

function isUnloadBlocked(): boolean {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

/** An Annotate context at frame 100 with nothing selected. */
function ctx(games: Parameters<typeof markRallyStart>[0]["games"]) {
  return { games, selection: NO_SELECTION, roster: ROSTER, frame: 100 };
}

it("refreshes Home progress after Games and Calibration saves land", async () => {
  const onProgressSaved = vi.fn<() => void>();
  const { result } = await loaded(onProgressSaved);
  act(() => result.current[1].editSegments((s, p) => markIn(s, p, 500)));
  act(() => result.current[1].editSegments((s, p) => markOut(s, p, 600)));
  await flush();
  expect(onProgressSaved).not.toHaveBeenCalled();

  let finishGames: (() => void) | undefined;
  vi.mocked(replaceGames).mockImplementationOnce(
    (_id, games) =>
      new Promise((resolve) => {
        finishGames = () => resolve(games);
      }),
  );
  act(() => result.current[1].editGames((games) => markRallyStart(ctx(games))));
  await flush();
  expect(replaceGames).toHaveBeenCalledOnce();
  expect(onProgressSaved).not.toHaveBeenCalled();
  await act(async () => finishGames?.());
  expect(onProgressSaved).toHaveBeenCalledOnce();

  act(() =>
    result.current[1].editCalibrations((list) =>
      placeLandmark(list, SEGMENTS[0]!, 150, "near_kitchen_left", { x: 0.25, y: 0.5 }),
    ),
  );
  await flush();
  expect(replaceCalibrations).toHaveBeenCalledOnce();
  expect(onProgressSaved).toHaveBeenCalledTimes(2);
});

describe("useRecording with a Rally Log switch", () => {
  it("holds a switch until its queued save has landed", async () => {
    const { result } = await loaded();
    const finishSave = holdNextSegmentsSave();
    let switched = false;

    act(() => result.current[1].editSegments((s, p) => markIn(s, p, 500)));
    act(() => result.current[1].editSegments((s, p) => markOut(s, p, 600)));
    const waiting = waitUntilSaved().then(() => {
      switched = true;
    });
    await flush();
    expect(switched).toBe(false);

    await act(async () => finishSave());
    await waiting;
    expect(switched).toBe(true);
  });

  it("keeps the tab unsaved after the editor closes until its last save lands", async () => {
    const { result, unmount } = await loaded();
    const finishSave = holdNextSegmentsSave();

    act(() => result.current[1].editSegments((s, p) => markIn(s, p, 500)));
    act(() => result.current[1].editSegments((s, p) => markOut(s, p, 600)));
    unmount();
    expect(tabSaveStatus().state).toBe("saving");

    finishSave();
    await flush();
    expect(tabSaveStatus().state).toBe("saved");
  });
});

describe("useRecording beforeunload guard", () => {
  it("blocks unload while a save is pending and releases once it lands", async () => {
    const { result, unmount } = await loaded();
    const finishSave = holdNextSegmentsSave();
    expect(isUnloadBlocked()).toBe(false);

    act(() => result.current[1].editSegments((s, p) => markIn(s, p, 500)));
    act(() => result.current[1].editSegments((s, p) => markOut(s, p, 600)));
    expect(isUnloadBlocked()).toBe(true);

    await act(async () => finishSave());
    await flush();
    expect(isUnloadBlocked()).toBe(false);

    unmount();
    await flush();
  });

  it("keeps blocking unload after unmount until a closing save lands", async () => {
    const { result, unmount } = await loaded();
    const finishSave = holdNextSegmentsSave();

    act(() => result.current[1].editSegments((s, p) => markIn(s, p, 500)));
    act(() => result.current[1].editSegments((s, p) => markOut(s, p, 600)));
    expect(isUnloadBlocked()).toBe(true);

    unmount();
    expect(isUnloadBlocked()).toBe(true);

    finishSave();
    await flush();
    expect(isUnloadBlocked()).toBe(false);
  });

  it("blocks unload when a save is refused", async () => {
    vi.mocked(replaceGames).mockRejectedValueOnce(new ApiError(422, "segments overlap"));
    const { result, unmount } = await loaded();

    act(() => {
      result.current[1].editGames((games) => markRallyStart(ctx(games)));
    });
    await flush();

    expect(result.current[0].saveStatus).toEqual({
      state: "refused",
      error: "segments overlap",
    });
    expect(isUnloadBlocked()).toBe(true);

    unmount();
    await flush();
    expect(isUnloadBlocked()).toBe(false);
  });
});

describe("useRecording", () => {
  it("waits for a split save and retries a failed off-reference Calibration fit refresh", async () => {
    const fit = calibrationOut("main", 100);
    fit.landmarks.near_baseline_left = { x: 0.2, y: 0.8, frame: 155 };
    fit.resolved_landmarks.near_baseline_left = { x: 0.25, y: 0.8 };
    const nextFit: CalibrationOut = {
      ...fit,
      resolved_landmarks: {},
      unmapped_landmarks: ["near_baseline_left"],
    };
    vi.mocked(getCalibrations)
      .mockResolvedValueOnce([fit])
      .mockRejectedValueOnce(new ApiError(409, "Rally Log unavailable"))
      .mockResolvedValueOnce([nextFit]);
    const { result } = await loaded();
    const finishSave = holdNextSegmentsSave();
    expect(result.current[0].fits.get(fitKey(fit))).toBe(fit);
    expect(result.current[0].fitsRefreshing).toBe(false);

    act(() =>
      result.current[1].editSegments((list, pending) => splitPlaySegmentAt(list, pending, 150)),
    );
    expect(result.current[0].fits.has(fitKey(fit))).toBe(false);
    expect(result.current[0].fitsRefreshing).toBe(true);
    expect(getCalibrations).toHaveBeenCalledTimes(1);

    await act(async () => finishSave());
    const message = "Couldn't refresh Calibration fits (Rally Log unavailable)";
    await waitFor(() => expect(result.current[0].fitRefreshError).toBe(message));
    expect(result.current[0].message).toBe(message);
    expect(result.current[0].fits.has(fitKey(fit))).toBe(false);
    expect(result.current[0].fitsRefreshing).toBe(false);

    act(() => result.current[1].retryCalibrationFits());
    expect(result.current[0].fitsRefreshing).toBe(true);
    await waitFor(() => expect(result.current[0].fits.get(fitKey(fit))).toBe(nextFit));
    expect(result.current[0].fitRefreshError).toBeNull();
    expect(result.current[0].fitsRefreshing).toBe(false);
    expect(replaceCalibrations).not.toHaveBeenCalled();
  });

  it("refreshes no fits after a split when no Landmark is off its reference frame", async () => {
    const { result } = await loaded();
    act(() =>
      result.current[1].editSegments((list, pending) => splitPlaySegmentAt(list, pending, 150)),
    );
    expect(result.current[0].fitsRefreshing).toBe(false);
    await flush();
    expect(getCalibrations).toHaveBeenCalledTimes(1);
  });

  it("loads segments and Calibrations without the server's fit", async () => {
    const { result } = await loaded();

    expect(result.current[0].recording?.segments).toEqual(SEGMENTS);
    expect(result.current[0].recording?.calibrations[0]).toEqual({
      camera_view: "main",
      effective_from_frame: 100,
      reference_frame: 100,
      landmarks: {},
      not_visible: [],
    });
  });

  it("saves only the segments after a segments-only edit", async () => {
    const { result } = await loaded();

    act(() => result.current[1].editSegments((s, p) => markIn(s, p, 500)));
    act(() => result.current[1].editSegments((s, p) => markOut(s, p, 600)));
    await flush();

    expect(replacePlaySegments).toHaveBeenCalledTimes(1);
    expect(vi.mocked(replacePlaySegments).mock.calls[0]![1]).toContainEqual({
      start_frame: 500,
      end_frame: 600,
      camera_view: "sideline",
    });
    expect(replaceCalibrations).not.toHaveBeenCalled();
  });

  it("moves and saves only that view's Calibrations when a start moves", async () => {
    const { result } = await loaded();

    act(() => result.current[1].editSegments((s, p) => markIn(s, p, 150)));
    await flush();

    expect(replacePlaySegments).toHaveBeenCalledTimes(1);
    expect(replaceCalibrations).toHaveBeenCalledTimes(1);
    expect(replaceCalibrations).toHaveBeenCalledWith("match-1", "main", [
      {
        camera_view: "main",
        effective_from_frame: 150,
        reference_frame: 100,
        landmarks: {},
        not_visible: [],
      },
    ]);
  });

  it("records no step and saves nothing for an edit that changes nothing", async () => {
    const { result } = await loaded();

    act(() => result.current[1].editSegments((s, p) => markIn(s, p, 100)));
    act(() => result.current[1].undo());
    await flush();

    expect(result.current[0].message).toBe("Nothing to undo");
    expect(replacePlaySegments).not.toHaveBeenCalled();
    expect(replaceCalibrations).not.toHaveBeenCalled();
  });

  it("undoes a moved start, its Calibration included, in one step", async () => {
    const { result } = await loaded();
    act(() => result.current[1].editSegments((s, p) => markIn(s, p, 150)));
    await flush();

    act(() => result.current[1].undo());
    await flush();

    expect(result.current[0].recording?.segments).toEqual(SEGMENTS);
    expect(result.current[0].recording?.calibrations[0]?.effective_from_frame).toBe(100);
    expect(vi.mocked(replacePlaySegments).mock.calls.at(-1)![1]).toEqual(SEGMENTS);
    expect(vi.mocked(replaceCalibrations).mock.calls.at(-1)).toEqual([
      "match-1",
      "main",
      [
        {
          camera_view: "main",
          effective_from_frame: 100,
          reference_frame: 100,
          landmarks: {},
          not_visible: [],
        },
      ],
    ]);
  });

  it("saves a Calibration edit and keeps the fit the server returns", async () => {
    const fitted = {
      ...calibrationOut("main", 100),
      landmarks: { near_kitchen_left: { x: 0.25, y: 0.5, frame: 150 } },
      complete: true,
    };
    vi.mocked(replaceCalibrations).mockResolvedValue([fitted]);
    const { result } = await loaded();

    act(() =>
      result.current[1].editCalibrations((list) =>
        placeLandmark(list, SEGMENTS[0]!, 150, "near_kitchen_left", { x: 0.25, y: 0.5 }),
      ),
    );
    const edited = result.current[0].recording!.calibrations[0]!;
    expect(currentFit(result.current[0].fits, edited)).toBeUndefined();
    await flush();

    expect(replacePlaySegments).not.toHaveBeenCalled();
    expect(replaceCalibrations).toHaveBeenCalledWith("match-1", "main", [edited]);
    expect(currentFit(result.current[0].fits, edited)).toBe(fitted);
  });

  it("undoes and redoes a Calibration edit, saving only its view", async () => {
    const { result } = await loaded();
    const before = result.current[0].recording!.calibrations;
    act(() =>
      result.current[1].editCalibrations((list) =>
        placeLandmark(list, SEGMENTS[0]!, 150, "near_kitchen_left", { x: 0.25, y: 0.5 }),
      ),
    );
    const after = result.current[0].recording!.calibrations;
    await flush();
    vi.mocked(replaceCalibrations).mockClear();

    act(() => result.current[1].undo());
    expect(result.current[0].recording!.calibrations).toEqual(before);
    await flush();
    expect(replaceCalibrations).toHaveBeenCalledTimes(1);
    expect(replaceCalibrations).toHaveBeenCalledWith("match-1", "main", [before[0]]);

    act(() => result.current[1].redo());
    expect(result.current[0].recording!.calibrations).toEqual(after);
  });

  it("records no undo step for a Calibration edit that changes nothing", async () => {
    const { result } = await loaded();
    act(() =>
      result.current[1].editCalibrations((list) =>
        placeLandmark(list, SEGMENTS[0]!, 150, "near_kitchen_left", { x: 0.25, y: 0.5 }),
      ),
    );

    act(() =>
      result.current[1].editCalibrations((list) =>
        clearLandmark(list, "main", 150, "far_kitchen_left"),
      ),
    );
    expect(result.current[0].message).toMatch(/isn't placed/);
    act(() => result.current[1].undo());

    // The undo took back the placement, the edit before the one that changed nothing.
    expect(result.current[0].recording!.calibrations[0]!.landmarks).toEqual({});
  });

  it("treats a fit as stale after an undo until that save comes back", async () => {
    const point = { x: 0.25, y: 0.5 };
    // The save sends as soon as the edit is made, so its fit is set up first.
    vi.mocked(replaceCalibrations)
      .mockResolvedValueOnce([
        {
          ...calibrationOut("main", 100),
          landmarks: { near_kitchen_left: { ...point, frame: 150 } },
        },
      ])
      .mockResolvedValueOnce([calibrationOut("main", 100)]);
    const { result } = await loaded();
    act(() =>
      result.current[1].editCalibrations((list) =>
        placeLandmark(list, SEGMENTS[0]!, 150, "near_kitchen_left", point),
      ),
    );
    const placed = result.current[0].recording!.calibrations[0]!;
    await flush();
    expect(currentFit(result.current[0].fits, placed)).toBeDefined();

    act(() => result.current[1].undo());
    const restored = result.current[0].recording!.calibrations[0]!;

    expect(currentFit(result.current[0].fits, restored)).toBeUndefined();
    await flush();
    expect(currentFit(result.current[0].fits, restored)).toBeDefined();
  });

  it("keeps the other view's fits when one view is saved", async () => {
    const { result } = await loaded();
    const sidelineKey = fitKey({ camera_view: "sideline", effective_from_frame: 300 });
    expect(result.current[0].fits.has(sidelineKey)).toBe(true);

    act(() =>
      result.current[1].editCalibrations((list) =>
        placeLandmark(list, SEGMENTS[0]!, 150, "near_kitchen_left", { x: 0.25, y: 0.5 }),
      ),
    );
    await flush();

    expect(result.current[0].fits.has(sidelineKey)).toBe(true);
  });

  it("retries loading while the Rally Log is busy", async () => {
    vi.useFakeTimers();
    vi.mocked(getPlaySegments).mockRejectedValueOnce(new ApiError(503, "busy"));

    const { result } = renderHook(() => useRecording("match-1"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    expect(getPlaySegments).toHaveBeenCalledTimes(2);
    expect(result.current[0].recording?.segments).toEqual(SEGMENTS);
  });

  it("reports a load that can't succeed", async () => {
    vi.mocked(getPlaySegments).mockRejectedValue(new ApiError(404, "Match not found"));

    const { result } = renderHook(() => useRecording("match-1"));

    await waitFor(() => expect(result.current[0].message).toMatch(/Match not found/));
    expect(getPlaySegments).toHaveBeenCalledTimes(1);
    expect(result.current[0].recording).toBeNull();
  });

  it("autosaves and undoes/redoes Player anchor and team_ends edits", async () => {
    const { result } = await loaded();

    act(() =>
      result.current[1].editPlayers(() => ({
        anchors: [{ frame: 120, player_id: "p1", kind: "identity", image_x: 0.3, image_y: 0.7 }],
        teamEnds: [{ effective_from_frame: 0, near_team_id: "team-a" }],
        message: "Anchored p1",
      })),
    );
    await flush();

    expect(replacePlayerAnchors).toHaveBeenCalledWith("match-1", [
      { frame: 120, player_id: "p1", kind: "identity", image_x: 0.3, image_y: 0.7 },
    ]);
    expect(replaceTeamEnds).toHaveBeenCalledWith("match-1", [
      { effective_from_frame: 0, near_team_id: "team-a" },
    ]);

    act(() => result.current[1].undo());
    await flush();
    expect(result.current[0].recording?.anchors).toEqual([]);
    expect(result.current[0].recording?.teamEnds).toEqual([]);
    expect(vi.mocked(replacePlayerAnchors).mock.calls.at(-1)).toEqual(["match-1", []]);
    expect(vi.mocked(replaceTeamEnds).mock.calls.at(-1)).toEqual(["match-1", []]);

    act(() => result.current[1].redo());
    await flush();
    expect(result.current[0].recording?.anchors).toHaveLength(1);
    expect(result.current[0].recording?.teamEnds).toHaveLength(1);
  });

  it("autosaves Rally Log edits and undoes them with the rest of the Recording", async () => {
    const { result } = await loaded();

    let started: ReturnType<typeof markRallyStart> | null = null;
    act(() => {
      started = result.current[1].editGames((games) => markRallyStart(ctx(games)));
    });
    expect(result.current[0].saveStatus.state).toBe("saving");
    expect(result.current[0].trackingSaveStatus.state).toBe("saved");
    await flush();
    expect(result.current[0].recording?.games).toHaveLength(1);
    expect(vi.mocked(replaceGames).mock.calls.at(-1)?.[1]).toHaveLength(1);
    expect(replacePlaySegments).not.toHaveBeenCalled();

    act(() => result.current[1].editSegments((s, p) => markIn(s, p, 500)));
    act(() => result.current[1].editSegments((s, p) => markOut(s, p, 600)));
    act(() => result.current[1].undo());
    act(() => result.current[1].undo());
    await flush();
    expect(result.current[0].recording?.games).toEqual([]);
    expect(vi.mocked(replaceGames).mock.calls.at(-1)).toEqual(["match-1", []]);

    act(() => result.current[1].redo());
    await flush();
    expect(result.current[0].recording?.games).toEqual(started!.games);
  });

  it("shows the reload message without retrying when a save hits a stale or deleted Match", async () => {
    vi.mocked(replaceGames).mockRejectedValueOnce(
      new ApiError(422, "This Match was edited elsewhere; reload (Player a1 is not in Match)"),
    );
    const { result } = await loaded();

    act(() => {
      result.current[1].editGames((games) => markRallyStart(ctx(games)));
    });
    await flush();

    expect(result.current[0].saveStatus).toEqual({
      state: "refused",
      error: "This Match was edited elsewhere; reload",
    });
    expect(replaceGames).toHaveBeenCalledTimes(1);

    // Deleted Match (404) on another queue also shows the reload message.
    vi.mocked(replacePlaySegments).mockRejectedValueOnce(new ApiError(404, "Match not found"));
    act(() => result.current[1].editSegments((s, p) => markIn(s, p, 500)));
    act(() => result.current[1].editSegments((s, p) => markOut(s, p, 600)));
    await flush();
    expect(result.current[0].saveStatus).toEqual({
      state: "refused",
      error: "This Match was edited elsewhere; reload",
    });
  });

  it("records a Swap on the anchors and the selected Shot as one undo step", async () => {
    const { result } = await loaded();
    let selection = NO_SELECTION;
    act(() => {
      const started = result.current[1].editGames((games) =>
        markRallyStart({ games, selection, roster: ROSTER, frame: 100 }),
      );
      selection = started!.selection;
    });
    act(() => {
      const added = result.current[1].editGames((games) =>
        addShot({ games, selection, roster: ROSTER, frame: 120 }, null),
      );
      selection = added!.selection;
    });
    const before = result.current[0].recording!;
    act(() =>
      result.current[1].editRecording((recording) => ({
        recording: {
          ...recording,
          anchors: [{ frame: 120, player_id: "a1", kind: "position", image_x: 0.5, image_y: 0.5 }],
          games: swapShotTeammates(
            { games: recording.games, selection, roster: ROSTER, frame: 120 },
            "A",
          ).games,
        },
        message: "Swapped",
      })),
    );
    expect(result.current[0].recording!.anchors).toHaveLength(1);
    act(() => result.current[1].undo());
    expect(result.current[0].recording).toEqual(before);
  });
});

const game = (number: number, start: number, end: number, rallies: Game["rallies"] = []) =>
  newGame(number, { start_frame: start, end_frame: end }, rallies);

describe("a Franchise Match's Matches together", () => {
  const LAST = 9999;
  const MATCHES = [
    { matchId: "m1", position: 1 as const },
    { matchId: "m2", position: 2 as const },
    { matchId: "m3", position: 3 as const },
  ];
  const INSIDE_ONE = [game(1, 0, 2999), game(2, 3000, 5999), game(3, 6000, LAST)];
  async function loadedTogether(games: Record<string, Game[]>, activeId = "m1") {
    vi.mocked(getGames).mockImplementation(async (id) => games[id] ?? []);
    const saved = vi.fn<(matchId: string) => void>();
    const hook = renderHook(({ active }) => useRecordings(MATCHES, active, LAST, saved), {
      initialProps: { active: activeId },
    });
    await waitFor(() => expect(hook.result.current[0].recording).not.toBeNull());
    return { ...hook, saved };
  }
  const starts = (state: ReturnType<typeof useRecordings>[0]) =>
    MATCHES.map(({ matchId }) =>
      state.recordings![matchId]!.games.map((g) => [g.number, g.start_frame, g.end_frame]),
    );

  it("numbers Games by Position on screen, and from 1 in the Rally Log", async () => {
    const stored = [game(1, 5000, 6000)];
    const { result, saved } = await loadedTogether({ m3: stored }, "m3");
    expect(result.current[0].recording!.games[0]!.number).toBe(3);
    expect(result.current[0].storedGames("m3")).toBe(stored);
    await flush();
    expect(replaceGames).not.toHaveBeenCalled();

    act(() =>
      result.current[1].editGames((games) => ({
        games: [{ ...games[0]!, end_frame: 7000 }],
        message: "Moved",
      })),
    );
    await flush();
    expect(replaceGames).toHaveBeenCalledExactlyOnceWith("m3", [game(1, 5000, 7000)]);
    expect(saved).toHaveBeenCalledWith("m3");
  });

  it("changes two Matches as one undo step, and names the other Game it undoes", async () => {
    const { result } = await loadedTogether({ m1: [game(1, 0, LAST)] });
    act(() =>
      result.current[1].replaceMatchGames(
        { m1: [game(1, 0, 3999)], m2: [game(2, 4000, LAST)] },
        "Game 2 starts",
      ),
    );
    await flush();
    expect(vi.mocked(replaceGames).mock.calls).toEqual([
      ["m1", [game(1, 0, 3999)]],
      ["m2", [game(1, 4000, LAST)]],
    ]);

    act(() => result.current[1].undo());
    expect(starts(result.current[0])).toEqual([[[1, 0, LAST]], [], []]);
    expect(result.current[0].message).toBe("Undone in Game 2");
    await flush();
    expect(vi.mocked(replaceGames).mock.calls.slice(2)).toEqual([
      ["m1", [game(1, 0, LAST)]],
      ["m2", []],
    ]);
  });

  it("moves Games marked inside Game 1 to their Matches, and can undo it", async () => {
    const { result } = await loadedTogether({ m1: INSIDE_ONE });
    expect(starts(result.current[0])).toEqual([
      [[1, 0, 2999]],
      [[2, 3000, 5999]],
      [[3, 6000, LAST]],
    ]);
    expect(result.current[0].message).toContain("Games 2 and 3 marked inside another Game");
    await flush();
    // Game 1 gives them up last, once the others have them.
    expect(vi.mocked(replaceGames).mock.calls).toEqual([
      ["m2", [game(1, 3000, 5999)]],
      ["m3", [game(1, 6000, LAST)]],
      ["m1", [game(1, 0, 2999)]],
    ]);

    act(() => result.current[1].undo());
    await flush();
    expect(vi.mocked(replaceGames).mock.calls.slice(3)).toEqual([
      ["m1", INSIDE_ONE],
      ["m2", []],
      ["m3", []],
    ]);
  });

  it("keeps every Game in Game 1's Match when another can't save its own", async () => {
    vi.mocked(replaceGames).mockImplementation(async (id, games) => {
      if (id === "m2") throw new ApiError(422, "No");
      return games;
    });
    const { result } = await loadedTogether({ m1: INSIDE_ONE });
    await waitFor(() => expect(result.current[0].saveStatus.state).toBe("refused"));
    await flush();
    expect(vi.mocked(replaceGames).mock.calls.map(([id]) => id)).toEqual(["m2", "m3"]);
  });

  it("finishes a hand-over that stopped halfway", async () => {
    const { result } = await loadedTogether({
      m1: INSIDE_ONE,
      m2: [game(1, 3000, 5999)],
      m3: [game(1, 6000, LAST)],
    });
    expect(starts(result.current[0]).map((games) => games.length)).toEqual([1, 1, 1]);
    await flush();
    expect(vi.mocked(replaceGames).mock.calls).toEqual([["m1", [game(1, 0, 2999)]]]);
  });

  it("gives nothing up when the hand-over is undone before it is saved", async () => {
    const saves: (() => void)[] = [];
    vi.mocked(replaceGames).mockImplementation(async (_id, games) => {
      await new Promise<void>((resolve) => saves.push(resolve));
      return games;
    });
    const { result } = await loadedTogether({ m1: INSIDE_ONE });
    act(() => result.current[1].undo());
    for (let i = 0; i < 5; i++) {
      for (const save of saves.splice(0)) save();
      await flush();
    }
    const last = new Map(vi.mocked(replaceGames).mock.calls);
    expect(last.get("m1")).toEqual(INSIDE_ONE);
    expect(last.get("m2")).toEqual([]);
    expect(vi.mocked(replaceGames).mock.calls.filter(([id]) => id === "m1")).toHaveLength(1);
  });

  it("says whose Review a hand-over clears", async () => {
    vi.mocked(getGames).mockImplementation(async (id) => (id === "m1" ? INSIDE_ONE : []));
    const reviewed = MATCHES.map((match) => ({ ...match, reviewed: match.matchId === "m1" }));
    const { result } = renderHook(() => useRecordings(reviewed, "m1", LAST));
    await waitFor(() => expect(result.current[0].message).toMatch(/; Game 1 needs Review again$/));
  });

  it("keeps them, unsaved and untouched, when one has Rallies", async () => {
    const rally = { ...newRally(1, 3100), end_frame: 3200 };
    const { result } = await loadedTogether({
      m1: [game(1, 0, 2999), game(2, 3000, 5999, [rally])],
    });
    expect(result.current[0].message).toContain("Game 2 can't be separated yet");
    await flush();
    expect(replaceGames).not.toHaveBeenCalled();
  });

  it("shows overlapping whole-video Games apart without saving them", async () => {
    const rally = { ...newRally(1, 400), end_frame: 500 };
    const { result } = await loadedTogether({
      m1: [game(1, 0, LAST, [rally])],
      m2: [game(1, 0, LAST)],
    });
    expect(starts(result.current[0])).toEqual([[[1, 400, 500]], [[2, null, null]], []]);
    await flush();
    expect(replaceGames).not.toHaveBeenCalled();
  });

  it("drops no edit when another Match becomes active", async () => {
    const { result, rerender } = await loadedTogether({});
    act(() => result.current[1].editSegments((list, pending) => markIn(list, pending, 500)));
    expect(result.current[0].pending).not.toBeNull();
    rerender({ active: "m2" });
    expect(result.current[0].pending).toBeNull();
    act(() => result.current[1].editCalibrations(() => ({ calibrations: [], message: "" })));
    rerender({ active: "m1" });
    expect(result.current[0].pending).not.toBeNull();
    await flush();
    expect(vi.mocked(replaceCalibrations).mock.calls.map(([id]) => id)).toEqual(["m2", "m2"]);
  });
});
