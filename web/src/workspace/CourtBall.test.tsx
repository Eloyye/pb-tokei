// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  BallFlightEventOut,
  BallFlightFrameOut,
  MatchDetail,
  PlayerTrackingFrameOut,
  Shot,
} from "../api/client";
import { indexBallFlights } from "../lib/courtBall";
import { type CourtOrientation, type CourtView, FIT_COURT } from "../lib/courtView";
import { newShot, observed } from "../lib/rallyLog";
import { ROSTER } from "../lib/testRoster";
import { CourtPanel } from "./SidePanels";

afterEach(cleanup);

const MATCH = {
  id: "match",
  team_a: ["Anna Bright", "Ben Johns"],
  team_b: ["Cara Lee", "Dan Kim"],
  team_a_id: "A",
  team_b_id: "B",
  players: [...ROSTER.players],
} as unknown as MatchDetail;

const HITTER = ROSTER.players[0]!;

const point = (frame: number, overrides: Partial<BallFlightFrameOut> = {}): BallFlightFrameOut => ({
  frame,
  x: 5,
  y: -10,
  height: 4,
  error_ft: 0.5,
  ...overrides,
});

const event = (
  kind: BallFlightEventOut["kind"],
  frame: number,
  overrides: Partial<BallFlightEventOut> = {},
): BallFlightEventOut => ({
  kind,
  frame,
  x: 5,
  y: -10,
  height: 0,
  error_ft: 0.5,
  hitter_id: null,
  recorded: true,
  ...overrides,
});

const flights = (frames: BallFlightFrameOut[], events: BallFlightEventOut[] = []) =>
  indexBallFlights({
    start_frame: 0,
    end_frame: 600,
    model: "m",
    player_solve: "idle",
    frames,
    events,
  });

const tracked: PlayerTrackingFrameOut = {
  frame: 100,
  near_team_id: "A",
  detections: [],
  players: [
    {
      player_id: HITTER.id,
      position_x: 6,
      position_y: -20,
      position_certainty: "inferred",
      zone: "backcourt",
      settled: false,
      settled_certainty: "inferred",
      image_x: null,
      image_y: null,
      bbox: null,
      anchor_kind: null,
    },
  ],
};

function navigation(orientation: CourtOrientation, view: CourtView = FIT_COURT) {
  return {
    orientation,
    view,
    setView: () => {},
    consumeSpaceForPan: () => false,
    toggleOrientation: () => {},
  };
}

function renderCourt(props: Partial<Parameters<typeof CourtPanel>[0]>) {
  const view = render(<CourtPanel match={MATCH} focused={false} roster={ROSTER} {...props} />);
  const find = (selector: string) => view.container.querySelector(selector);
  return {
    ...view,
    find,
    attributes: (selector: string, ...names: string[]) =>
      names.map((name) => Number(find(selector)!.getAttribute(name))),
  };
}

describe("the ball on the Court", () => {
  // 5 ft right of centre, 10 ft on the near side. Its 4 ft of height is 20 units up the screen.
  it.each([
    { orientation: "vertical", zoom: 1, ground: [50, 100], lifted: [50, 80] },
    { orientation: "horizontal", zoom: 1, ground: [100, -50], lifted: [100, -70] },
    { orientation: "horizontal", zoom: 2, ground: [200, -100], lifted: [200, -140] },
  ] as const)(
    "sits on its shadow's court point, lifted up the screen ($orientation, $zoom×)",
    ({ orientation, zoom, ground, lifted }) => {
      const { attributes, find } = renderCourt({
        frame: 100,
        ballFlights: flights([point(99), point(100)]),
        navigation: navigation(orientation, { zoom, center: { x: 0, y: 0 } }),
      });
      expect(attributes(".court-ball .shadow", "cx", "cy")).toEqual(ground);
      expect(attributes(".court-ball .dot", "cx", "cy")).toEqual(lifted);
      expect(attributes(".court-ball-path .ground", "x2", "y2")).toEqual(ground);
      expect(attributes(".court-ball-path .lifted", "x2", "y2")).toEqual(lifted);
      expect(find(".court-ball .error")).toBeNull();
    },
  );

  it("circles an unsure ball at its error's true size on the court", () => {
    const { attributes } = renderCourt({
      frame: 100,
      ballFlights: flights([point(100, { error_ft: 1.2 })]),
      navigation: navigation("vertical", { zoom: 2, center: { x: 0, y: 0 } }),
    });
    expect(attributes(".court-ball .error", "r")).toEqual([24]);
  });

  it("reads out the ball's height and error after the timecode, only while it shows", () => {
    const ballFlights = flights([point(240, { height: 4.23 })]);
    const { find, rerender } = renderCourt({ frame: 240, ballFlights });
    expect(find(".court-mode")!.textContent).toBe("Live · 00:00:04:00 · 4.2 ft up · ±0.5 ft");
    expect(screen.getByLabelText("Ball 4.2 ft up · ±0.5 ft (5.0, -10.0 ft)")).toBeTruthy();
    rerender(<CourtPanel match={MATCH} focused={false} frame={241} ballFlights={ballFlights} />);
    expect(find(".court-mode")!.textContent).toBe("Live · 00:00:04:01");
    expect(find(".court-ball")).toBeNull();
  });

  it("bursts at a contact and rings its hitter's dot where the dot is", () => {
    const { attributes, find } = renderCourt({
      frame: 105,
      frameData: tracked,
      ballFlights: flights([], [event("contact", 100, { hitter_id: HITTER.id })]),
    });
    expect(
      screen.getByLabelText(`Contact by ${HITTER.name} at frame 100 (5.0, -10.0 ft)`),
    ).toBeTruthy();
    expect(attributes(".hitter-ring.ring-a", "cx", "cy")).toEqual([60, 200]);
    expect(find(".court-contact .burst")).toBeTruthy();
  });

  it("bursts without a ring when the hitter is not known", () => {
    const { find } = renderCourt({
      frame: 105,
      frameData: tracked,
      ballFlights: flights([], [event("contact", 100)]),
    });
    expect(screen.getByLabelText("Contact at frame 100 (5.0, -10.0 ft)")).toBeTruthy();
    expect(find(".hitter-ring")).toBeNull();
  });

  it("draws the ball above the Players and its trail below them, all click-through", () => {
    const { container } = renderCourt({
      frame: 105,
      ballFlights: flights([point(104), point(105)], [event("bounce", 100)]),
    });
    const order = [...container.querySelector("svg.court")!.children].map((child) =>
      child.getAttribute("class"),
    );
    const at = (name: string) => order.findIndex((value) => value?.startsWith(name));
    expect(at("court-ball-path")).toBeLessThan(at("court-player"));
    expect(at("court-ball-marks")).toBe(order.length - 1);
    for (const layer of [".court-ball-path", ".court-ball-marks"]) {
      expect(container.querySelector(layer)!.getAttribute("pointer-events")).toBe("none");
    }
  });
});

describe("a selected Shot's Flights", () => {
  const shot: Shot = {
    ...newShot(100),
    hitter_id: observed(HITTER.id),
    landing: observed({ x: 2, y: 12 }),
    positions: {
      [HITTER.id]: { position: observed({ x: 6, y: -20 }), settled: observed(false) },
    },
  };
  const frames = Array.from({ length: 101 }, (_, i) => point(100 + i));
  const events = [event("contact", 100), event("bounce", 140), event("contact", 180)];

  it("replaces the dashed arc with the whole path and keeps the landing", () => {
    const { container, find } = renderCourt({
      shot,
      frame: 300,
      ballFlights: flights(frames, events),
    });
    expect(container.querySelectorAll(".court-ball-path .lifted")).toHaveLength(80);
    expect(container.querySelectorAll(".court-contact")).toHaveLength(2);
    expect(container.querySelectorAll(".court-bounce")).toHaveLength(1);
    expect(find(".landing")).toBeTruthy();
    expect(find(".traj")).toBeNull();
    // The playhead is past this Shot.
    expect(find(".court-ball")).toBeNull();
  });

  it("shows the ball while the playhead is on the Shot", () => {
    const { find } = renderCourt({ shot, frame: 120, ballFlights: flights(frames, events) });
    expect(find(".court-ball")).toBeTruthy();
  });

  it("still sets the landing on a click", () => {
    const onSetLanding = vi.fn<(at: { x: number; y: number }) => void>();
    const { container } = renderCourt({
      shot,
      frame: 120,
      ballFlights: flights(frames, events),
      onSetLanding,
    });
    const svg = container.querySelector<SVGSVGElement>("svg.court")!;
    vi.spyOn(svg, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ width: 320, height: 672 }),
    );
    fireEvent.pointerDown(svg, { pointerId: 1, clientX: 180, clientY: 236 });
    expect(onSetLanding).toHaveBeenCalledExactlyOnceWith({ x: 2, y: 10 });
  });

  it.each([
    ["has no Contact Frame", { ...shot, contact_frame: newShot(0).landing as never }, frames],
    ["has no fitted Flight", shot, []],
  ])("keeps today's drawing when the Shot %s", (_name, selected, fitted) => {
    const { find } = renderCourt({
      shot: selected,
      frame: 120,
      ballFlights: flights(fitted, events),
    });
    expect(find(".traj")).toBeTruthy();
    expect(find(".landing")).toBeTruthy();
    expect(find(".court-ball-path")).toBeNull();
    expect(find(".court-ball-marks")).toBeNull();
  });
});
