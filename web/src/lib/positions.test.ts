import { describe, expect, it } from "vitest";
import { newGame } from "./games";
import {
  neighbourMatch,
  openMatchSpan,
  otherMatchAt,
  otherMatchSpans,
  playedSpan,
  type PositionMatch,
  shownGameNumber,
} from "./positions";
import { newRally } from "./rallyLog";

const LAST = 7199;
const span = (start_frame: number, end_frame: number) => ({ start_frame, end_frame });

function position(
  number: PositionMatch["position"],
  overrides: Partial<PositionMatch> = {},
): PositionMatch {
  return {
    match_id: `m${number}`,
    position: number,
    same_video: true,
    games: null,
    rallies: null,
    ...overrides,
  };
}

describe("playedSpan", () => {
  it("doesn't take a first Game's whole-video span for where the Match was played", () => {
    expect(playedSpan(span(0, LAST), null, LAST)).toBeNull();
    expect(playedSpan(span(0, LAST), span(600, 1500), LAST)).toEqual(span(600, 1500));
  });

  it("counts an end within a second of the video's as not moved", () => {
    expect(playedSpan(span(0, LAST - 60), null, LAST)).toBeNull();
    expect(playedSpan(span(0, LAST - 61), null, LAST)).toEqual(span(0, LAST - 61));
  });

  it("trusts an edge an operator moved, and fills in the other from the Rallies", () => {
    expect(playedSpan(span(100, 2000), span(600, 1500), LAST)).toEqual(span(100, 2000));
    expect(playedSpan(span(0, 2000), span(600, 1500), LAST)).toEqual(span(600, 2000));
    expect(playedSpan(span(100, LAST), span(600, 1500), LAST)).toEqual(span(100, 1500));
    expect(playedSpan(span(0, 2000), null, LAST)).toEqual(span(0, 2000));
  });

  it("uses the Rallies when the Game has no bounds", () => {
    expect(playedSpan(null, span(600, 1500), LAST)).toEqual(span(600, 1500));
    expect(playedSpan(null, null, LAST)).toBeNull();
  });
});

it("finds the open Match's span from its framed Rallies", () => {
  const rallies = [
    { ...newRally(1, 600), end_frame: 900 },
    newRally(2, null),
    newRally(3, 1400), // open-ended
  ];
  expect(openMatchSpan([newGame(1, span(0, LAST), rallies)], LAST)).toEqual(span(600, 1400));
  expect(openMatchSpan([newGame(1, span(0, LAST))], LAST)).toBeNull();
  expect(openMatchSpan([], LAST)).toBeNull();
});

it("lists only the other Matches on the same video with a known span", () => {
  const first = position(1, { rallies: span(100, 900) });
  const match = {
    id: "m2",
    positions: [
      first,
      position(2, { rallies: span(1000, 1900) }),
      position(3, { games: span(0, LAST) }),
      position(4, { rallies: span(4000, 4900), same_video: false }),
    ],
  };
  expect(otherMatchSpans(match, LAST)).toEqual([{ ...span(100, 900), match: first }]);
  expect(otherMatchSpans(match, null)).toEqual([]);
});

describe("otherMatchAt", () => {
  const first = { ...span(0, 1000), match: position(1) };
  const third = { ...span(3000, LAST), match: position(3) };
  const fourth = { ...span(5000, LAST), match: position(4) };

  it("names the other Match under the playhead, both ends included", () => {
    expect(otherMatchAt(0, null, [first])?.position).toBe(1);
    expect(otherMatchAt(1000, null, [first])?.position).toBe(1);
    expect(otherMatchAt(1001, null, [first])).toBeNull();
  });

  it("says nothing inside the open Match's own span", () => {
    expect(otherMatchAt(900, span(800, 2000), [first])).toBeNull();
    expect(otherMatchAt(700, span(800, 2000), [first])?.position).toBe(1);
  });

  it("gives overlapping frames to the Match that started last", () => {
    expect(otherMatchAt(6000, null, [third, fourth])?.position).toBe(4);
    expect(otherMatchAt(4000, null, [third, fourth])?.position).toBe(3);
  });
});

it("steps over a missing Position and stops at either end", () => {
  const positions = [position(1), position(3), position(4)];
  expect(neighbourMatch(positions, "m1", 1)?.position).toBe(3);
  expect(neighbourMatch(positions, "m3", -1)?.position).toBe(1);
  expect(neighbourMatch(positions, "m4", 1)).toBeNull();
  expect(neighbourMatch(positions, "m1", -1)).toBeNull();
  expect(neighbourMatch(positions, "gone", 1)).toBeNull();
});

it("names a Franchise Match's only Game by its Position", () => {
  const game = newGame(1, null);
  expect(shownGameNumber([game], 0, 3)).toBe(3);
  expect(shownGameNumber([], 0, 3)).toBe(3);
  expect(shownGameNumber([game], 0, null)).toBe(1);
  expect(shownGameNumber([], 0, null)).toBe(1);
  const second = newGame(2, null);
  expect(shownGameNumber([game, second], 1, 3)).toBe(2);
});
