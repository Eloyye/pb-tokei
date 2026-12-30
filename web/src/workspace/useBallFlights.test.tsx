// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  type BallFlightsOut,
  type Calibration,
  type Game,
  getBallFlights,
  type PlaySegment,
  type TrackingSpanOut,
} from "../api/client";
import { newRally, newShot, observed } from "../lib/rallyLog";
import { useBallFlights } from "./useBallFlights";
import { BALL_RETRY_MS } from "./useBallTracking";

type Client = typeof import("../api/client");
type Inputs = Parameters<typeof useBallFlights>[0];

vi.mock("../api/client", async (importActual) => ({
  ...(await importActual<Client>()),
  getBallFlights: vi.fn<Client["getBallFlights"]>(),
}));

const FIRST: PlaySegment = { start_frame: 0, end_frame: 300, camera_view: "main" };
const SIDELINE: PlaySegment = { start_frame: 301, end_frame: 600, camera_view: "sideline" };
const SECOND: PlaySegment = { start_frame: 601, end_frame: 900, camera_view: "main" };
const CALIBRATION: Calibration = {
  camera_view: "main",
  effective_from_frame: 0,
  reference_frame: 0,
  landmarks: {},
  not_visible: [],
};

const span = (segment: PlaySegment, tracked = true): TrackingSpanOut => ({
  ...segment,
  tracked,
  status: tracked ? "done" : "pending",
  item_id: null,
  backend: null,
  phase: null,
  cancelling: false,
  error: null,
});

const response = (
  startFrame: number,
  height = 4,
  player_solve: BallFlightsOut["player_solve"] = "idle",
): BallFlightsOut => ({
  start_frame: startFrame,
  end_frame: startFrame + 299,
  model: "m",
  player_solve,
  frames: [{ frame: startFrame + 10, x: 0, y: 0, height, error_ft: 0.2 }],
  events: [],
});

const shot = { ...newShot(50), hitter_id: observed("a1") };
const gamesWith = (entry = shot): Game[] => [
  {
    number: 1,
    start_frame: null,
    end_frame: null,
    rallies: [{ ...newRally(1, 0), entries: [entry] }],
  },
];

const INPUTS: Inputs = {
  matchId: "match",
  enabled: true,
  saveStatus: { state: "saved" },
  segments: [FIRST, SIDELINE, SECOND],
  calibrations: [CALIBRATION],
  anchors: [],
  teamEnds: [],
  games: gamesWith(),
  trackedMotionSpans: 1,
  playerSpans: [],
  playerSolveState: "idle",
  ballSpans: [span(FIRST), span(SIDELINE), span(SECOND)],
  ballEventSpans: [],
  ballModel: "model-a",
  frame: 10,
};

function renderFlights(overrides: Partial<Inputs> = {}) {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const hook = renderHook((props: Inputs) => useBallFlights(props), {
    initialProps: { ...INPUTS, ...overrides },
    wrapper,
  });
  return {
    height: () => hook.result.current?.byFrame.values().next().value?.height ?? null,
    update: (next: Partial<Inputs>) => hook.rerender({ ...INPUTS, ...overrides, ...next }),
  };
}

const requests = () => vi.mocked(getBallFlights).mock.calls.map(([id, start]) => [id, start]);

beforeEach(() => {
  vi.mocked(getBallFlights).mockImplementation(async (_id, start) => response(start));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe("useBallFlights", () => {
  it("asks once per Play Segment and keeps each answer", async () => {
    const { height, update } = renderFlights();
    await waitFor(() => expect(height()).toBe(4));
    update({ frame: 200 });
    update({ frame: 650 });
    expect(height()).toBeNull();
    await waitFor(() => expect(height()).toBe(4));
    update({ frame: 10 });
    expect(height()).toBe(4);
    expect(requests()).toEqual([
      ["match", 0],
      ["match", 601],
    ]);
  });

  it("follows the ball in the Sideline View", async () => {
    const { height } = renderFlights({ frame: 400 });
    await waitFor(() => expect(height()).toBe(4));
    expect(requests()).toEqual([["match", 301]]);
  });

  it.each<[string, Partial<Inputs>]>([
    ["it is off", { enabled: false }],
    ["there are unsaved changes", { saveStatus: { state: "saving" } }],
    ["the Play Segments haven't loaded", { segments: null }],
    ["the playhead is outside every Play Segment", { frame: 1000 }],
    ["the ball isn't tracked there", { ballSpans: [span(FIRST, false), span(SECOND)] }],
  ])("asks for nothing while %s", async (_name, overrides) => {
    const { height, update } = renderFlights(overrides);
    await act(async () => {});
    expect(height()).toBeNull();
    expect(getBallFlights).not.toHaveBeenCalled();
    update({ ...INPUTS });
    await waitFor(() => expect(height()).toBe(4));
  });

  it.each<[string, Partial<Inputs>]>([
    ["the Calibration", { calibrations: [{ ...CALIBRATION, reference_frame: 12 }] }],
    ["the Play Segments", { segments: [FIRST, SIDELINE] }],
    [
      "an anchor",
      { anchors: [{ frame: 1, kind: "identity", player_id: "a1", image_x: 0, image_y: 0 }] },
    ],
    ["Team ends", { teamEnds: [{ effective_from_frame: 0, near_team_id: "A" }] }],
    ["the ball model", { ballModel: "model-b" }],
    ["tracked Camera Motion", { trackedMotionSpans: 2 }],
    ["tracked Players", { playerSpans: [{ ...span(FIRST), mapped: true }] }],
    ["the tracked ball", { ballSpans: [span(FIRST)] }],
    ["a Contact Frame", { games: gamesWith({ ...shot, contact_frame: observed(51) }) }],
    ["a Bounce Frame", { games: gamesWith({ ...shot, bounce_frame: observed(70) }) }],
    ["a landing", { games: gamesWith({ ...shot, landing: observed({ x: 1, y: 2 }) }) }],
    ["a hitter", { games: gamesWith({ ...shot, hitter_id: observed("b1") }) }],
    ["a Contact Kind", { games: gamesWith({ ...shot, contact_kind: observed("volley") }) }],
  ])("shows nothing after %s changes until it is saved and fitted again", async (_name, change) => {
    const { height, update } = renderFlights();
    await waitFor(() => expect(height()).toBe(4));
    vi.mocked(getBallFlights).mockImplementation(async (_id, start) => response(start, 7));

    update({ ...change, saveStatus: { state: "saving" } });
    expect(height()).toBeNull();
    await act(async () => {});
    expect(getBallFlights).toHaveBeenCalledTimes(1);

    update(change);
    await waitFor(() => expect(height()).toBe(7));
    expect(getBallFlights).toHaveBeenCalledTimes(2);
  });

  it("asks again once contacts and bounces are found, but not while they are", async () => {
    const { height, update } = renderFlights({ ballEventSpans: [span(FIRST, false)] });
    await waitFor(() => expect(height()).toBe(4));
    update({ ballEventSpans: [{ ...span(FIRST, false), status: "running" }] });
    expect(requests()).toHaveLength(1);

    vi.mocked(getBallFlights).mockResolvedValue(response(0, 7));
    update({ ballEventSpans: [span(FIRST)] });
    await waitFor(() => expect(height()).toBe(7));
  });

  it("keeps showing the ball while an edit it doesn't depend on saves", async () => {
    const { height, update } = renderFlights();
    await waitFor(() => expect(height()).toBe(4));
    const games = gamesWith({ ...shot, shot_class: observed("hard") });
    update({ games, saveStatus: { state: "saving" } });
    expect(height()).toBe(4);
    update({ games });
    await act(async () => {});
    expect(height()).toBe(4);
    expect(getBallFlights).toHaveBeenCalledTimes(1);
  });

  it("drops an answer that arrives after its inputs changed, even if they change back", async () => {
    let answer!: (value: BallFlightsOut) => void;
    vi.mocked(getBallFlights).mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const { height, update } = renderFlights();
    await waitFor(() => expect(getBallFlights).toHaveBeenCalledTimes(1));
    update({ ballModel: "model-b" });
    await waitFor(() => expect(height()).toBe(4));
    await act(async () => answer(response(0, 99)));
    update({});
    expect(height()).toBeNull();
    await waitFor(() => expect(height()).toBe(4));
  });

  it("asks again while Player positions are being solved", async () => {
    vi.useFakeTimers();
    vi.mocked(getBallFlights)
      .mockResolvedValueOnce(response(0, 4, "solving"))
      .mockResolvedValueOnce(response(0, 5));
    const { height } = renderFlights();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(height()).toBe(4);
    await act(() => vi.advanceTimersByTimeAsync(BALL_RETRY_MS));
    expect(height()).toBe(5);
    await act(() => vi.advanceTimersByTimeAsync(BALL_RETRY_MS * 3));
    expect(getBallFlights).toHaveBeenCalledTimes(2);
  });

  it("retries a failed request, but not one the server refused", async () => {
    vi.useFakeTimers();
    vi.mocked(getBallFlights).mockRejectedValueOnce(new Error("offline"));
    const { height, update } = renderFlights();
    await act(() => vi.advanceTimersByTimeAsync(BALL_RETRY_MS + 1));
    expect(height()).toBe(4);
    expect(getBallFlights).toHaveBeenCalledTimes(2);

    vi.mocked(getBallFlights).mockRejectedValue(new ApiError(404, "No such Play Segment"));
    update({ frame: 650 });
    await act(() => vi.advanceTimersByTimeAsync(BALL_RETRY_MS * 3));
    expect(height()).toBeNull();
    expect(getBallFlights).toHaveBeenCalledTimes(3);
  });
});
