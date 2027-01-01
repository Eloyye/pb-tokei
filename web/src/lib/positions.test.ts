import { describe, expect, it } from "vitest";
import { newGame } from "./games";
import type { FranchisePosition, Game, Rally } from "../api/client";
import {
  combinedSelection,
  combineGames,
  gamesForRallyAt,
  handOverGames,
  type MatchGames,
  matchOwning,
  moveCombinedGameEdge,
  neighbourMatch,
  numberByPosition,
  planGameStart,
  playedSpan,
  playedStart,
  type PositionMatch,
  separateGames,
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

it("steps over a missing Position and stops at either end", () => {
  const positions = [position(1), position(3), position(4)];
  expect(neighbourMatch(positions, "m1", 1)?.position).toBe(3);
  expect(neighbourMatch(positions, "m3", -1)?.position).toBe(1);
  expect(neighbourMatch(positions, "m4", 1)).toBeNull();
  expect(neighbourMatch(positions, "m1", -1)).toBeNull();
  expect(neighbourMatch(positions, "gone", 1)).toBeNull();
});

it("takes a Match's start from its Game once moved, and from its Rallies until then", () => {
  expect(playedStart(position(2, { games: span(3000, 5000) }))).toBe(3000);
  expect(playedStart(position(2, { games: span(0, LAST), rallies: span(900, 950) }))).toBe(900);
  expect(playedStart(position(1, { games: span(0, LAST) }))).toBe(0);
  expect(playedStart(position(2, { games: span(0, LAST) }))).toBeNull();
});

it("numbers a Match's Games from its Position, keeping the list when they already are", () => {
  const games = [newGame(1, null), newGame(2, null)];
  expect(numberByPosition(games, 3).map(({ number }) => number)).toEqual([3, 4]);
  expect(numberByPosition(games, 1)).toBe(games);
  expect(numberByPosition(games, null)).toBe(games);
});

const rally = (number: number, start: number, end: number | null = start + 100): Rally => ({
  ...newRally(number, start),
  end_frame: end,
});
/** A Match's only Game, or none. */
const match = (
  number: FranchisePosition,
  bounds: [number, number] | null = null,
  rallies: Rally[] = [],
): MatchGames => ({
  matchId: `m${number}`,
  position: number,
  games: bounds || rallies.length ? [newGame(number, bounds && span(...bounds), rallies)] : [],
});
const framesOf = (matches: readonly MatchGames[]) =>
  combineGames(matches).games.map((g) => [g.number, g.start_frame, g.end_frame]);
const apply = (matches: readonly MatchGames[], games: Record<string, Game[]>) =>
  matches.map((m) => ({ ...m, games: games[m.matchId] ?? m.games }));

describe("one list of Games", () => {
  const matches = [match(1, [0, 999]), match(2), match(3, [3000, 3999])];
  const combined = combineGames(matches);

  it("keeps where each Game is stored", () => {
    expect(combined.games.map(({ number }) => number)).toEqual([1, 3]);
    expect(combined.slots).toEqual([
      { matchId: "m1", index: 0 },
      { matchId: "m3", index: 0 },
    ]);
    const selection = { game: 0, rally: 2, entry: null };
    expect(combinedSelection(combined, "m3", selection)).toEqual({ ...selection, game: 1 });
    expect(combinedSelection(combined, "m2", selection).game).toBe(-1);
  });

  it("gives every frame to the Game there, or to the last one played before it", () => {
    expect(matchOwning(combined, 999)).toBe("m1");
    expect(matchOwning(combined, 2000)).toBe("m1");
    expect(matchOwning(combined, 3000)).toBe("m3");
    expect(matchOwning(combined, 9000)).toBe("m3");
    expect(matchOwning(combineGames([match(2, [500, 900])]), 10)).toBe("m2");
    expect(matchOwning(combineGames([match(1)]), 10)).toBeNull();
  });

  it("moves an edge only as far as the neighbouring Game", () => {
    expect(moveCombinedGameEdge(combined, 1, "start", 2500)).toMatchObject({
      slot: { matchId: "m3", index: 0 },
      game: { number: 3, start_frame: 2500, end_frame: 3999 },
    });
    expect(moveCombinedGameEdge(combined, 1, "start", 500)).toMatchObject({
      game: { start_frame: 1000 },
    });
  });
});

describe("planGameStart", () => {
  const four = [match(1, [0, LAST]), match(2), match(3), match(4)];

  it("starts Games 2, 3 and 4 in turn, each ending the one before, and no fifth", () => {
    let matches: MatchGames[] = four;
    for (const frame of [2000, 4000, 6000]) {
      const plan = planGameStart(matches, frame, LAST);
      if (!plan.ok) throw new Error(plan.reason);
      matches = apply(matches, plan.games);
    }
    expect(framesOf(matches)).toEqual([
      [1, 0, 1999],
      [2, 2000, 3999],
      [3, 4000, 5999],
      [4, 6000, LAST],
    ]);
    expect(planGameStart(matches, 7000, LAST)).toMatchObject({
      ok: false,
      number: null,
      reason: "Game 4 is the last Game on this video",
    });
  });

  it("fills in a skipped Game between its neighbours", () => {
    const matches = [match(1, [0, 1999]), match(2), match(3, [4000, LAST]), match(4)];
    const plan = planGameStart(matches, 2500, LAST, 2);
    expect(plan).toMatchObject({ ok: true, number: 2 });
    expect(plan.ok && framesOf(apply(matches, plan.games))[1]).toEqual([2, 2500, 3999]);
  });

  it.each([
    ["twice", four, 100, 1, /already starts at frame 0/],
    ["after a later Game", [match(1), match(2, [500, 900])], 600, 1, /Game 2 starts first/],
    ["before an earlier Game", [match(1, [500, LAST]), match(2)], 400, 2, /past Game 1's start/],
    ["inside a Rally", [match(1, [0, LAST], [rally(1, 300)]), match(2)], 350, 2, /inside G1 R1/],
    [
      "before one of the earlier Game's Rallies",
      [match(1, [0, LAST], [rally(1, 300)]), match(2)],
      200,
      2,
      /G1 R1 is after the playhead/,
    ],
  ] as const)("refuses to start a Game %s", (_when, matches, frame, number, reason) => {
    const plan = planGameStart(matches, frame, LAST, number);
    expect(plan.ok ? plan.message : plan.reason).toMatch(reason);
    expect(plan.ok).toBe(false);
  });
});

const rallyAt = (matches: MatchGames[], id: string, frame: number) =>
  gamesForRallyAt(matches, id, frame, LAST);

describe("gamesForRallyAt", () => {
  it("gives a Match without a Game the free frames around the Rally", () => {
    const matches = [match(1, [0, 1999]), match(2), match(3, [4000, LAST])];
    expect(rallyAt(matches, "m2", 2500)).toMatchObject({
      games: [{ number: 2, start_frame: 2000, end_frame: 3999 }],
    });
    expect(rallyAt([match(1), match(2)], "m1", 700)).toMatchObject({
      games: [{ number: 1, start_frame: 0, end_frame: LAST }],
    });
    // Game 1 isn't marked yet: leave it the frames before.
    expect(rallyAt([match(1), match(2)], "m2", 700)).toMatchObject({
      games: [{ start_frame: 700 }],
    });
  });

  it("refuses frames in another Match's Game, or out of order", () => {
    const matches = [match(1, [1000, 1999]), match(2), match(3, [4000, 5000])];
    expect(rallyAt(matches, "m2", 1500)).toMatchObject({
      reason: expect.stringMatching(/in Game 1/),
    });
    expect(rallyAt(matches, "m2", 100)).toMatchObject({
      reason: expect.stringMatching(/after Game 1/),
    });
    expect(rallyAt(matches, "m2", 6000)).toMatchObject({
      reason: expect.stringMatching(/before Game 3/),
    });
  });
});

/** Game 1's Match with Games 2 and 3 marked inside it. */
const marked = (rallies: Rally[] = []): MatchGames => ({
  matchId: "m1",
  position: 1,
  games: [
    newGame(1, span(0, 999)),
    newGame(2, span(1000, 1999), rallies),
    newGame(3, span(2000, LAST)),
  ],
});

describe("Matches annotated one at a time", () => {
  it("hands Games marked inside Game 1 to their own Matches", () => {
    const { matches, moved, kept } = handOverGames([marked(), match(2), match(3, [0, LAST])], LAST);
    expect(moved).toEqual([2, 3]);
    expect(kept).toEqual([]);
    expect(matches.map(({ games }) => games.length)).toEqual([1, 1, 1]);
    expect(framesOf(matches)).toEqual([
      [1, 0, 999],
      [2, 1000, 1999],
      [3, 2000, LAST],
    ]);
  });

  it("leaves a Match that already says where it was played", () => {
    const own = match(2, [1200, 1900], [rally(1, 1300)]);
    const { matches } = handOverGames([marked(), own, match(3)], LAST);
    expect(matches[1]).toEqual(own);
  });

  it("moves none of them when one has Rallies or has no Match to go to", () => {
    const withRally = [marked([rally(1, 1100)]), match(2), match(3)];
    expect(handOverGames(withRally, LAST)).toEqual({ matches: withRally, moved: [], kept: [2, 3] });
    expect(handOverGames([marked(), match(2)], LAST)).toMatchObject({ moved: [], kept: [2, 3] });
  });

  it("stops an edge nobody moved at the neighbouring Game", () => {
    const separated = (...matches: MatchGames[]) => framesOf(separateGames(matches, LAST));
    // Only each Game's start was dragged.
    expect(separated(match(1, [0, 2000]), match(2, [3000, LAST]), match(3, [6000, LAST]))).toEqual([
      [1, 0, 2000],
      [2, 3000, 5999],
      [3, 6000, LAST],
    ]);
    // Only each Game's end was dragged.
    expect(separated(match(1, [0, 2000]), match(2, [0, 5000]))).toEqual([
      [1, 0, 2000],
      [2, 2001, 5000],
    ]);
    // Its own Rallies stay inside, and frames an operator chose stay as they are.
    const late = match(1, [500, LAST], [rally(1, 3050)]);
    expect(separated(late, match(2, [3100, LAST]))[0]).toEqual([1, 500, 3150]);
    expect(separated(match(1, [500, 4000]), match(2, [3000, 6000]))).toEqual([
      [1, 500, 4000],
      [2, 3000, 6000],
    ]);
  });

  it("shrinks overlapping whole-video Games to their Rallies, and only those", () => {
    const first = match(1, [0, LAST], [rally(1, 600), rally(2, 1400)]);
    const second = match(2, [0, LAST]);
    const third = match(3, [3000, LAST]);
    expect(framesOf(separateGames([first, second, third], LAST))).toEqual([
      [1, 600, 1500],
      [2, null, null],
      [3, 3000, LAST],
    ]);
    expect(framesOf(separateGames([match(1, [0, LAST]), match(2)], LAST))).toEqual([[1, 0, LAST]]);
  });
});
