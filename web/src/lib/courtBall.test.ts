import { describe, expect, it } from "vitest";
import type { BallFlightEventOut, BallFlightFrameOut, BallFlightsOut } from "../api/client";
import { indexBallFlights, liveBall, shotBall, shotFlights } from "./courtBall";

const point = (frame: number, error_ft = 0.3): BallFlightFrameOut => ({
  frame,
  x: 1,
  y: frame / 10,
  height: 4,
  error_ft,
});

const event = (
  kind: BallFlightEventOut["kind"],
  frame: number,
  overrides: Partial<BallFlightEventOut> = {},
): BallFlightEventOut => ({
  kind,
  frame,
  x: 1,
  y: 2,
  height: 0,
  error_ft: 0.3,
  hitter_id: null,
  recorded: false,
  ...overrides,
});

const range = (start: number, end: number) =>
  Array.from({ length: end - start + 1 }, (_, i) => start + i);

function flights(
  frames: BallFlightFrameOut[],
  events: BallFlightEventOut[] = [],
  end_frame = 400,
): ReturnType<typeof indexBallFlights> {
  const out: BallFlightsOut = {
    start_frame: 0,
    end_frame,
    model: "m",
    player_solve: "idle",
    frames,
    events,
  };
  return indexBallFlights(out);
}

const stepFrames = (path: readonly { from: { frame: number }; to: { frame: number } }[]) =>
  path.map(({ from, to }) => [from.frame, to.frame]);

describe("liveBall", () => {
  it("trails the last 30 frames, fading with age", () => {
    const { path, ball } = liveBall(flights(range(0, 100).map((f) => point(f))), 90);
    expect(ball?.at.frame).toBe(90);
    expect(path).toHaveLength(30);
    expect(path[0]!.from.frame).toBe(60);
    expect(path.at(-1)).toMatchObject({ to: { frame: 90 }, opacity: 1 });
    const opacities = path.map((step) => step.opacity);
    expect(opacities).toEqual(opacities.toSorted((a, b) => a - b));
    expect(opacities[0]).toBeCloseTo(0.1);
  });

  it("never joins the frames either side of a gap", () => {
    const { path } = liveBall(flights([10, 11, 14, 15].map((f) => point(f))), 15);
    expect(stepFrames(path)).toEqual([
      [10, 11],
      [14, 15],
    ]);
  });

  it("keeps the trail but hides the ball on a frame with no fit", () => {
    const { path, ball } = liveBall(flights([10, 11].map((f) => point(f))), 12);
    expect(ball).toBeNull();
    expect(stepFrames(path)).toEqual([[10, 11]]);
  });

  it.each([
    [0.8, "sure"],
    [0.81, "unsure"],
    [1.5, "unsure"],
    [1.51, "faint"],
    [6, "faint"],
  ] as const)("marks a likely error of %s ft as %s", (error, certainty) => {
    expect(liveBall(flights([point(5, error)]), 5).ball?.certainty).toBe(certainty);
  });

  it("treats a frame more than 6 ft unsure as missing, from the trail too", () => {
    const track = flights([point(4), point(5, 6.1), point(6), point(7)]);
    expect(liveBall(track, 5).ball).toBeNull();
    expect(stepFrames(liveBall(track, 7).path)).toEqual([[6, 7]]);
  });

  it("fades the trail where the fit is faint", () => {
    const { path } = liveBall(flights([point(4), point(5), point(6, 2)]), 6);
    expect(path[0]!.opacity).toBeGreaterThan(0.9);
    expect(path[1]!.opacity).toBeCloseTo(0.45);
  });

  it("bursts a contact outwards for 26 frames and pulses its hitter", () => {
    const track = flights([], [event("contact", 100, { hitter_id: "a1" })]);
    const at = (frame: number) => {
      const mark = liveBall(track, frame).marks[0];
      return mark?.kind === "contact" ? mark : null;
    };
    expect(at(99)).toBeNull();
    expect(at(100)?.burst).toEqual({ radius: 5, opacity: 1 });
    expect(at(113)?.burst.opacity).toBeCloseTo(0.5);
    expect(at(113)?.burst.radius).toBeGreaterThan(5);
    expect(at(113)?.hitter?.playerId).toBe("a1");
    expect(at(113)?.hitter?.ring.radius).toBeCloseTo(16.5);
    expect(at(126)).toBeNull();
    // Stepping back shows the same frame again.
    expect(at(113)).toEqual(at(113));
  });

  it("pulses no one when the hitter is not known", () => {
    expect(liveBall(flights([], [event("contact", 100)]), 105).marks).toMatchObject([
      { kind: "contact", hitter: null },
    ]);
  });

  it("ripples a bounce for 22 frames, then fades its ring out by 90", () => {
    const track = flights([], [event("bounce", 100)]);
    const at = (frame: number) => {
      const mark = liveBall(track, frame).marks[0];
      return mark?.kind === "bounce" ? mark : null;
    };
    expect(at(99)).toBeNull();
    expect(at(100)?.ripple).not.toBeNull();
    expect(at(121)?.ripple).not.toBeNull();
    expect(at(122)?.ripple).toBeNull();
    expect(at(120)?.opacity).toBe(1);
    expect(at(155)?.opacity).toBeCloseTo(0.5);
    expect(at(189)?.opacity).toBeGreaterThan(0);
    expect(at(190)).toBeNull();
  });
});

describe("shotFlights", () => {
  const track = flights(
    range(80, 300).map((f) => point(f)),
    [
      event("contact", 100, { hitter_id: "a1" }),
      event("bounce", 140),
      event("contact", 180),
      event("bounce", 220),
    ],
  );

  it("runs from the Shot's contact to the next one with steady marks", () => {
    const shot = shotFlights(track, 100)!;
    expect(shot).toMatchObject({ startFrame: 100, endFrame: 180 });
    expect(shot.path).toHaveLength(80);
    expect(new Set(shot.path.map((step) => step.opacity)).size).toBe(1);
    expect(shot.marks).toMatchObject([
      { kind: "contact", event: { frame: 100 }, burst: { opacity: 1 }, hitter: null },
      { kind: "bounce", event: { frame: 140 }, ripple: null, opacity: 1 },
      { kind: "contact", event: { frame: 180 } },
    ]);
  });

  it("shows the ball only while the playhead is on the Shot, and the same path throughout", () => {
    const shot = shotFlights(track, 100)!;
    const frames = [99, 100, 180, 181].map((frame) => shotBall(track, shot, frame));
    expect(frames.map(({ ball }) => ball?.at.frame)).toEqual([undefined, 100, 180, undefined]);
    for (const { path, marks } of frames) {
      expect(path).toBe(shot.path);
      expect(marks).toBe(shot.marks);
    }
  });

  it("runs a Rally's last Shot to the last fitted frame", () => {
    const shot = shotFlights(track, 180)!;
    expect(shot.path.at(-1)!.to.frame).toBe(300);
    expect(shot.marks.map(({ event: { frame } }) => frame)).toEqual([180, 220]);
  });

  it("bridges a short gap but stops where the ball is lost, before the next Rally", () => {
    const frames = [...range(100, 130), ...range(150, 200), ...range(260, 300)];
    const shot = shotFlights(
      flights(
        frames.map((f) => point(f)),
        [event("contact", 100), event("bounce", 190), event("contact", 260)],
      ),
      100,
    )!;
    expect(shot.endFrame).toBe(200);
    expect(shot.path.at(-1)!.to.frame).toBe(200);
    expect(shot.marks.map((mark) => mark.event.frame)).toEqual([100, 190]);
  });

  it("has nothing for a Shot outside the Play Segment or with no fitted frames", () => {
    expect(shotFlights(track, 900)).toBeNull();
    expect(shotFlights(flights([point(5), point(6)], [event("contact", 200)]), 200)).toBeNull();
  });
});
