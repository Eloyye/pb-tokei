import { describe, expect, it } from "vitest";
import type { BallEventOut } from "../api/client";
import { type TrailPoint, withHiddenBall } from "./hiddenBall";

const seen = (frame: number, interpolated = false, track_id = 1): TrailPoint => ({
  frame,
  x: 0.5,
  y: 0.5,
  interpolated,
  track_id,
});

const contact = (frame: number, hidden: number[]): BallEventOut => ({
  kind: "contact",
  frame,
  x: 0.2,
  y: 0.2,
  confidence: 0.9,
  hitter_id: null,
  hitter_confidence: 0,
  hidden_path: hidden.map((f) => ({ frame: f, x: 0.2, y: 0.2 })),
});

describe("withHiddenBall", () => {
  it("replaces the straight line and fills missing frames up to the playhead", () => {
    const trail = [seen(10), seen(11, true), seen(14, false, 2)];
    const path = withHiddenBall(trail, [contact(12, [11, 12, 13])], 0, 14);

    expect(path.map((p) => [p.frame, p.x, p.interpolated, p.track_id])).toEqual([
      [10, 0.5, false, 1],
      [11, 0.2, true, null],
      [12, 0.2, true, null],
      [13, 0.2, true, null],
      [14, 0.5, false, 2],
    ]);
  });

  it("shows the path before the playhead reaches the contact, but nothing ahead of it", () => {
    const path = withHiddenBall([seen(10)], [contact(13, [11, 12, 13, 14])], 0, 12);
    expect(path.map((p) => p.frame)).toEqual([10, 11, 12]);
  });

  it("leaves out frames before the trail", () => {
    const path = withHiddenBall([seen(13)], [contact(11, [10, 11, 12])], 12, 13);
    expect(path.map((p) => p.frame)).toEqual([12, 13]);
  });

  it("never moves a ball the track shows", () => {
    const trail = [seen(10), seen(11)];
    expect(withHiddenBall(trail, [contact(11, [11])], 0, 11)).toEqual(trail);
  });

  it("returns the trail itself when nothing is hidden or the track isn't loaded", () => {
    const trail = [seen(10)];
    expect(withHiddenBall(trail, [contact(10, [])], 0, 10)).toBe(trail);
    expect(withHiddenBall([], [contact(10, [10])], 0, 10)).toEqual([]);
  });
});
