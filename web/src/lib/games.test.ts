import { describe, expect, it } from "vitest";
import type { Game, Rally } from "../api/client";
import {
  type AnnotateContext,
  markRallyEnd,
  markRallyStart,
  mergeIntoPreviousGame,
  NO_SELECTION,
  type Selection,
  setGameEdge,
  setRallyEdge,
  startNextGame,
} from "./annotate";
import { gameAtFrame, moveGameEdge, nestRallies, newGame, planNextGame } from "./games";
import { commit, startHistory, undo } from "./history";
import { newRally, observed } from "./rallyLog";
import { checkMatch } from "./ruleChecks";
import { ROSTER } from "./testRoster";

function framed(number: number, start: number, end: number | null = start + 100): Rally {
  return { ...newRally(number, start), end_frame: end };
}

function unseen(number: number, label: string): Rally {
  // The Referee Call tells Unseen Rallies apart after they move.
  return { ...newRally(number), referee_call: observed(label === "x" ? "point" : "side_out") };
}

function ctx(games: Game[], selection: Selection = NO_SELECTION, frame = 0): AnnotateContext {
  return { games, selection, roster: ROSTER, frame, lastFrame: 9999 };
}

const starts = (game: Game) => game.rallies.map((r) => r.start_frame);

describe("nesting Rallies into Games (ADR 0017)", () => {
  it("moves each framed Rally into the Game that holds it, renumbered and in frame order", () => {
    const games = [
      newGame(1, { start_frame: 0, end_frame: 999 }, [framed(1, 100), framed(2, 1200)]),
      newGame(2, { start_frame: 1000, end_frame: 2999 }, [framed(1, 1500)]),
    ];
    const { games: nested } = nestRallies(games, ROSTER, NO_SELECTION);
    expect(starts(nested[0]!)).toEqual([100]);
    expect(starts(nested[1]!)).toEqual([1200, 1500]);
    expect(nested[1]!.rallies.map((r) => r.number)).toEqual([1, 2]);
    // The moved Rally opens Game 2, so its non-Observed score is pre-filled to 0-0-2.
    expect(nested[1]!.rallies[0]!.score.value).toEqual({
      serving: 0,
      receiving: 0,
      server_number: 2,
    });
  });

  it("returns the same Games when nothing moves", () => {
    const games = [newGame(1, { start_frame: 0, end_frame: 999 }, [framed(1, 100)])];
    const result = nestRallies(games, ROSTER, NO_SELECTION);
    expect(result.games).toBe(games);
  });

  it("moves Unseen Rallies with the framed Rally before them", () => {
    const games = [
      newGame(1, { start_frame: 0, end_frame: 999 }, [
        framed(1, 100),
        unseen(2, "x"),
        framed(3, 1200),
        unseen(4, "y"),
      ]),
      newGame(2, { start_frame: 1000, end_frame: 2999 }, []),
    ];
    const { games: nested } = nestRallies(games, ROSTER, NO_SELECTION);
    expect(nested[0]!.rallies.map((r) => [r.start_frame, r.referee_call.value])).toEqual([
      [100, null],
      [null, "point"],
    ]);
    expect(nested[1]!.rallies.map((r) => [r.start_frame, r.referee_call.value])).toEqual([
      [1200, null],
      [null, "side_out"],
    ]);
  });

  it("keeps a leading Unseen Rally with the first framed Rally after it", () => {
    const games = [
      newGame(1, { start_frame: 0, end_frame: 999 }, []),
      newGame(2, { start_frame: 1000, end_frame: 2999 }, [unseen(1, "x"), framed(2, 500)]),
    ];
    const { games: nested } = nestRallies(games, ROSTER, NO_SELECTION);
    expect(nested[0]!.rallies.map((r) => r.start_frame)).toEqual([null, 500]);
    expect(nested[1]!.rallies).toEqual([]);
  });

  it("leaves a Game of only Unseen Rallies alone", () => {
    const games = [
      newGame(1, { start_frame: 0, end_frame: 999 }, [framed(1, 100)]),
      newGame(2, null, [unseen(1, "x"), unseen(2, "y")]),
    ];
    expect(nestRallies(games, ROSTER, NO_SELECTION).games).toBe(games);
  });

  it("keeps a Rally no Game holds in its Game, for the Issues lane to flag", () => {
    const games = [
      // Straddles the boundary between Game 1 and Game 2.
      newGame(1, { start_frame: 0, end_frame: 999 }, [framed(1, 950, 1050)]),
      // Outside every Game.
      newGame(2, { start_frame: 1000, end_frame: 1999 }, [framed(1, 2500)]),
    ];
    expect(nestRallies(games, ROSTER, NO_SELECTION).games).toBe(games);
  });

  it("keeps the selection on the Rally that moved", () => {
    const games = [
      newGame(1, { start_frame: 0, end_frame: 999 }, [framed(1, 100), framed(2, 1200)]),
      newGame(2, { start_frame: 1000, end_frame: 2999 }, [framed(1, 1500)]),
    ];
    const { selection } = nestRallies(games, ROSTER, { game: 0, rally: 1, entry: null });
    expect(selection).toEqual({ game: 1, rally: 0, entry: null });
  });

  it("re-nests a Rally whose edge drag carries it into the next Game", () => {
    const games = [
      newGame(1, { start_frame: 0, end_frame: 999 }, [framed(1, 100), framed(2, 800, 900)]),
      newGame(2, { start_frame: 1000, end_frame: 2999 }, [framed(1, 1500)]),
    ];
    // Ending it past Game 1's end leaves it straddling, so it stays.
    const straddling = setRallyEdge(ctx(games, { game: 0, rally: 1, entry: null }), "end", 1100);
    expect(straddling.games[0]!.rallies).toHaveLength(2);
    const errors = checkMatch(straddling.games, ROSTER).filter((i) => i.severity === "red");
    expect(errors.map((i) => [i.code, i.gameNumber, i.rallyNumber])).toContainEqual([
      "rally_straddles_game",
      1,
      2,
    ]);
    // Then moving its start into Game 2 moves it there, still selected.
    const moved = setRallyEdge(ctx(straddling.games, straddling.selection), "start", 1010);
    expect(starts(moved.games[0]!)).toEqual([100]);
    expect(starts(moved.games[1]!)).toEqual([1010, 1500]);
    expect(moved.selection).toEqual({ game: 1, rally: 0, entry: null });
    expect(moved.message).toMatch(/now G2 R1$/);
  });

  it("starts a new Rally in the Game that holds the playhead", () => {
    const games = [
      newGame(1, { start_frame: 0, end_frame: 999 }, [framed(1, 100)]),
      newGame(2, { start_frame: 1000, end_frame: 2999 }, [framed(1, 1500)]),
    ];
    // Game 1's Rally is selected, but the playhead is in Game 2, before its Rally 1.
    const started = markRallyStart(ctx(games, { game: 0, rally: 0, entry: null }, 1100));
    expect(starts(started.games[0]!)).toEqual([100]);
    expect(starts(started.games[1]!)).toEqual([1100, 1500]);
    expect(started.selection).toEqual({ game: 1, rally: 0, entry: null });
    expect(started.message).toMatch(/^G2 R1 started at frame 1100/);
  });

  it("re-nests when Shift+O ends an open Rally", () => {
    const games = [
      newGame(1, { start_frame: 0, end_frame: 999 }, [framed(1, 100)]),
      newGame(2, { start_frame: 1000, end_frame: 2999 }, [framed(1, 1100, null)]),
    ];
    const ended = markRallyEnd(ctx(games, { game: 1, rally: 0, entry: null }, 1300));
    expect(ended.games[1]!.rallies[0]!.end_frame).toBe(1300);
    expect(ended.selection).toEqual({ game: 1, rally: 0, entry: null });
  });

  it("extends a migrated Game's end on Shift+I and Shift+O unless a later Game is in the way", () => {
    // Migrated Match: each Game ends on its last framed Rally (open Rally 2 ends at its start).
    const migrated = [
      newGame(1, { start_frame: 100, end_frame: 300 }, [framed(1, 100, 180), framed(2, 300, null)]),
    ];
    // Closing the migrated open-ended Rally extends Game 1 so it doesn't straddle.
    const closed = markRallyEnd(ctx(migrated, { game: 0, rally: 1, entry: null }, 420));
    expect(closed.games[0]!.end_frame).toBe(420);
    expect(checkMatch(closed.games, ROSTER).filter((i) => i.field === "frames")).toEqual([]);

    // Starting and ending another Rally past the migrated end extends Game 1 cleanly.
    const started = markRallyStart(ctx(closed.games, closed.selection, 550));
    expect(started.games[0]!.end_frame).toBe(550);
    const finished = markRallyEnd(ctx(started.games, started.selection, 680));
    expect(finished.games[0]!.end_frame).toBe(680);
    expect(checkMatch(finished.games, ROSTER).filter((i) => i.field === "frames")).toEqual([]);

    // In a multi-Game migrated Match, Shift+I past Game 2 extends Game 2 even with Game 1 active.
    const twoGames = [
      newGame(1, { start_frame: 100, end_frame: 300 }, [framed(1, 100, 180), framed(2, 300, null)]),
      newGame(2, { start_frame: 500, end_frame: 640 }, [framed(1, 500, 640)]),
    ];
    const afterGame2 = markRallyStart(ctx(twoGames, NO_SELECTION, 720));
    expect(afterGame2.games[1]!.end_frame).toBe(720);
    expect(starts(afterGame2.games[1]!)).toEqual([500, 720]);
    expect(afterGame2.selection).toEqual({ game: 1, rally: 1, entry: null });
    expect(checkMatch(afterGame2.games, ROSTER).filter((i) => i.field === "frames")).toEqual([]);

    // Closing Game 1's open Rally into Game 2 must not extend Game 1 across Game 2.
    const blocked = markRallyEnd(ctx(twoGames, { game: 0, rally: 1, entry: null }, 520));
    // Blocked because G2 R1 starts at 500.
    expect(blocked.games).toBe(twoGames);
    const intoGame2 = [
      newGame(1, { start_frame: 100, end_frame: 300 }, [framed(1, 300, null)]),
      newGame(2, { start_frame: 500, end_frame: 640 }, [framed(1, 560, 640)]),
    ];
    const straddling = markRallyEnd(ctx(intoGame2, { game: 0, rally: 0, entry: null }, 520));
    expect(straddling.games[0]!.end_frame).toBe(300);
    expect(checkMatch(straddling.games, ROSTER).map((i) => i.code)).toContain(
      "rally_straddles_game",
    );
  });

  it("checks every Game's Rallies for overlap on Shift+I and Shift+O", () => {
    const games = [
      newGame(1, { start_frame: 0, end_frame: 999 }, [
        framed(1, 100, 200),
        framed(2, 990, 1010), // straddles into Game 2
      ]),
      newGame(2, { start_frame: 1000, end_frame: 2999 }, [framed(1, 1200, 1300)]),
    ];

    // Shift+I at frame 1005 picks Game 2 by span, yet must see G1 R2 and refuse to overlap it.
    const insideOther = markRallyStart(ctx(games, NO_SELECTION, 1005));
    expect(insideOther.games).toBe(games);
    expect(insideOther.selection).toEqual({ game: 0, rally: 1, entry: null });
    expect(insideOther.message).toBe("The playhead is inside G1 R2");

    // Moving a selected Rally's start inside another Game's Rally is also refused.
    const moveIntoOther = markRallyStart(ctx(games, { game: 1, rally: 0, entry: null }, 1005));
    expect(moveIntoOther.games).toBe(games);
    expect(moveIntoOther.message).toBe("Frame 1005 is inside G1 R2");

    // Shift+O extending an open Rally in Game 1 into or across a Rally in Game 2 is refused.
    const withOpen = [
      newGame(1, { start_frame: 0, end_frame: 999 }, [framed(1, 900, null)]),
      newGame(2, { start_frame: 1000, end_frame: 2999 }, [framed(1, 1200, 1300)]),
    ];
    const endInside = markRallyEnd(ctx(withOpen, { game: 0, rally: 0, entry: null }, 1250));
    expect(endInside.games).toBe(withOpen);
    expect(endInside.message).toBe("Rallies can't overlap: G2 R1 is in the way");
    const endAcross = markRallyEnd(ctx(withOpen, { game: 0, rally: 0, entry: null }, 1400));
    expect(endAcross.games).toBe(withOpen);
    expect(endAcross.message).toBe("Rallies can't overlap: G2 R1 is in the way");
  });
});

describe("Game edges", () => {
  const games = [
    newGame(1, { start_frame: 0, end_frame: 999 }, [framed(1, 100, 300), framed(2, 600, 800)]),
    newGame(2, { start_frame: 1200, end_frame: 2000 }, [framed(1, 1300, 1400)]),
  ];

  it("can't overlap the neighbouring Game", () => {
    expect(moveGameEdge(games, 0, "end", 1500)).toEqual({
      frame: 1199,
      reason: "Stopped before Game 2 (frame 1199)",
    });
    expect(moveGameEdge(games, 1, "start", 500)).toEqual({
      frame: 1000,
      reason: "Stopped after Game 1 (frame 1000)",
    });
    expect(moveGameEdge(games, 0, "start", -40).frame).toBe(0);
    // Nor pass its own other edge. Passing a whole Rally leaves it outside, for the Issues lane.
    expect(moveGameEdge(games, 1, "start", 2500)).toEqual({
      frame: 2000,
      reason: "Stopped at this Game's end (frame 2000)",
    });
  });

  it("stops at the Rally edge it reaches first instead of splitting the Rally", () => {
    // Pulling Game 1's end back into Rally 2 stops at its end, keeping it in Game 1.
    expect(moveGameEdge(games, 0, "end", 700)).toEqual({
      frame: 800,
      reason: "Stopped at the end of G1 R2 (frame 800) so it isn't split",
    });
    // Pushing Game 2's start into its Rally from before stops at the Rally's start.
    expect(moveGameEdge(games, 1, "start", 1350).frame).toBe(1300);
    // Pulling Game 2's start back into Game 1's Rally 2 stops after it.
    const wide = [games[0]!, { ...games[1]!, start_frame: 1000 }];
    const shrunk = [{ ...games[0]!, end_frame: 500 }, games[1]!];
    expect(moveGameEdge(shrunk, 1, "start", 700)).toEqual({
      frame: 801,
      reason: "Stopped after G1 R2 (frame 801) so it isn't split",
    });
    // Pushing Game 1's end into a Rally from before stops just before it.
    expect(moveGameEdge(shrunk, 0, "end", 700).frame).toBe(599);
    expect(moveGameEdge(wide, 1, "start", 1100).frame).toBe(1100);
  });

  it("moves Rallies when an edge drag changes which Game holds them", () => {
    const shrunk = setGameEdge(ctx(games), 0, "end", 400);
    expect(shrunk.message).toBe("Game 1 ends at frame 400");
    // Rally 2 (600–800) is now outside every Game: it stays put and is flagged.
    expect(starts(shrunk.games[0]!)).toEqual([100, 600]);
    expect(checkMatch(shrunk.games, ROSTER).map((i) => i.code)).toContain("rally_outside_games");
    const grown = setGameEdge(ctx(shrunk.games), 1, "start", 401);
    expect(starts(grown.games[0]!)).toEqual([100]);
    expect(starts(grown.games[1]!)).toEqual([600, 1300]);
  });

  it("refuses a Game with no bounds", () => {
    expect(moveGameEdge([newGame(1, null)], 0, "end", 10)).toEqual({
      frame: null,
      reason: "This Game has no frames yet",
    });
  });
});

describe("Start Game N + 1 at the playhead", () => {
  const games = [
    newGame(1, { start_frame: 0, end_frame: 9999 }, [
      framed(1, 100, 300),
      unseen(2, "x"),
      framed(3, 600, 800),
      unseen(4, "y"),
      framed(5, 1100, 1200),
    ]),
  ];

  it("ends the current Game before the playhead and moves later Rallies into the new one", () => {
    const edit = startNextGame(ctx(games, NO_SELECTION, 500));
    expect(edit.games.map((g) => [g.number, g.start_frame, g.end_frame])).toEqual([
      [1, 0, 499],
      [2, 500, 9999],
    ]);
    expect(edit.games[0]!.rallies.map((r) => r.start_frame)).toEqual([100, null]);
    expect(edit.games[1]!.rallies.map((r) => [r.number, r.start_frame])).toEqual([
      [1, 600],
      [2, null],
      [3, 1100],
    ]);
    expect(edit.selection).toEqual({ game: 1, rally: null, entry: null });
    expect(edit.message).toBe(
      "Game 2 starts at frame 500; Game 1 ends at frame 499; 3 Rallies moved into it",
    );
  });

  it("is blocked when the playhead is inside a Rally", () => {
    const edit = startNextGame(ctx(games, NO_SELECTION, 700));
    expect(edit.games).toBe(games);
    expect(edit.message).toBe(
      "The playhead (frame 700) is inside G1 R3 (frames 600–800): move it to the Rally's start or past its end",
    );
    // At a Rally's start is fine: that Rally opens the new Game.
    expect(startNextGame(ctx(games, NO_SELECTION, 600)).games[1]!.rallies[0]!.start_frame).toBe(
      600,
    );
  });

  it("is undoable in one step", () => {
    const history = commit(startHistory(games), startNextGame(ctx(games, NO_SELECTION, 500)).games);
    expect(undo(history).present).toBe(games);
  });

  it("fills a gap after a Game without stretching it", () => {
    const spaced = [newGame(1, { start_frame: 0, end_frame: 400 }, [framed(1, 100)])];
    const plan = planNextGame(spaced, 600, 9999);
    expect(plan.ok && plan.games.map((g) => [g.start_frame, g.end_frame])).toEqual([
      [0, 400],
      [600, 9999],
    ]);
  });

  it("starts Game 1 at the playhead when there is none, and gives an unbounded Game bounds", () => {
    const first = planNextGame([], 50, 9999);
    expect(first.ok && first.games).toEqual([newGame(1, { start_frame: 50, end_frame: 9999 })]);
    const legacy = planNextGame([newGame(1, null, [framed(1, 100)])], 500, 9999);
    expect(legacy.ok && legacy.games.map((g) => [g.start_frame, g.end_frame])).toEqual([
      [100, 499],
      [500, 9999],
    ]);
    expect(planNextGame(games, 0, 9999)).toMatchObject({
      ok: false,
      reason: "Game 1 already starts at frame 0",
    });
    const late = [newGame(1, { start_frame: 300, end_frame: 900 })];
    expect(planNextGame(late, 100, 9999)).toMatchObject({
      ok: false,
      reason: "The playhead is before Game 1 (frame 300)",
    });
  });

  it("never overlaps the previous bounded Game when ending an unbounded Game (migration overlap)", () => {
    const migrationOverlap = [
      newGame(1, { start_frame: 100, end_frame: 300 }, [framed(1, 100, 180)]),
      newGame(2, null, []),
      newGame(3, { start_frame: 500, end_frame: 640 }, [framed(1, 500, 560), framed(2, 600, 640)]),
      // Left unbounded by migration because its Rally starts before Game 3 ends.
      newGame(4, null, [framed(1, 550, 700)]),
    ];
    const ok = planNextGame(migrationOverlap, 800, 9999);
    expect(ok.ok).toBe(true);
    expect(ok.ok && ok.games.map((g) => [g.number, g.start_frame, g.end_frame])).toEqual([
      [1, 100, 300],
      [2, null, null],
      [3, 500, 640],
      [4, 641, 799],
      [5, 800, 9999],
    ]);

    // When the playhead leaves no room after Game 3, block with a reason instead of overlapping.
    const tight = [
      newGame(3, { start_frame: 500, end_frame: 640 }, [framed(1, 500, 560)]),
      newGame(4, null, [framed(1, 550, 600)]),
    ];
    expect(planNextGame(tight, 641, 9999)).toEqual({
      ok: false,
      reason:
        "No room for Game 4 after Game 3 (ends at frame 640): move the playhead past frame 641",
      number: 5,
    });
    expect(planNextGame(tight, 620, 9999)).toEqual({
      ok: false,
      reason:
        "No room for Game 4 after Game 3 (ends at frame 640): move the playhead past frame 641",
      number: 5,
    });

    // A later unbounded Game with a late Rally must not hide an earlier bounded Game's start.
    const lateUnbounded = [
      newGame(1, { start_frame: 0, end_frame: 400 }, [framed(1, 100, 200)]),
      newGame(2, null, [framed(1, 900, 950)]),
      newGame(3, { start_frame: 600, end_frame: 800 }, [framed(1, 650, 700)]),
    ];
    const inserted = planNextGame(lateUnbounded, 450, 9999);
    expect(inserted.ok).toBe(true);
    expect(
      inserted.ok && inserted.games.map((g) => [g.number, g.start_frame, g.end_frame]),
    ).toEqual([
      [1, 0, 400],
      [2, 450, 599],
      [3, null, null],
      [4, 600, 800],
    ]);
  });

  it("finds the Game holding a frame", () => {
    const split = startNextGame(ctx(games, NO_SELECTION, 500)).games;
    expect([gameAtFrame(split, 10), gameAtFrame(split, 500), gameAtFrame([], 0)]).toEqual([
      0, 1, -1,
    ]);
  });
});

describe("Merge into previous Game", () => {
  const games = [
    newGame(1, { start_frame: 0, end_frame: 499 }, [framed(1, 100)]),
    newGame(2, { start_frame: 600, end_frame: 999 }, [framed(1, 700), unseen(2, "x")]),
    newGame(3, { start_frame: 1000, end_frame: 1999 }, []),
  ];

  it("extends the previous Game over this one, moves its Rallies and renumbers Games", () => {
    const edit = mergeIntoPreviousGame(ctx(games, { game: 1, rally: 1, entry: null }), 1);
    expect(edit.games.map((g) => [g.number, g.start_frame, g.end_frame])).toEqual([
      [1, 0, 999],
      [2, 1000, 1999],
    ]);
    expect(edit.games[0]!.rallies.map((r) => [r.number, r.start_frame])).toEqual([
      [1, 100],
      [2, 700],
      [3, null],
    ]);
    // Rally 2 no longer opens a Game, so its non-Observed score follows Rally 1's.
    expect(edit.games[0]!.rallies[1]!.score.value).not.toEqual({
      serving: 0,
      receiving: 0,
      server_number: 2,
    });
    expect(edit.selection).toEqual({ game: 0, rally: 2, entry: null });
    expect(edit.message).toBe("Game 2 merged into Game 1 (⌘Z to undo)");
    const history = commit(startHistory(games), edit.games);
    expect(undo(history).present).toBe(games);
  });

  it("extends a bounded previous Game over an unbounded Game's framed Rallies without overlapping the next Game", () => {
    const migrationOverlap = [
      newGame(1, { start_frame: 500, end_frame: 640 }, [framed(1, 500, 560), framed(2, 600, 640)]),
      newGame(2, null, [framed(1, 550, 700)]),
    ];
    const merged = mergeIntoPreviousGame(ctx(migrationOverlap), 1);
    expect(merged.games.map((g) => [g.number, g.start_frame, g.end_frame])).toEqual([
      [1, 500, 700],
    ]);
    expect(checkMatch(merged.games, ROSTER).filter((i) => i.field === "frames")).toEqual([]);

    // Clamped below the next bounded Game's start when one follows.
    const withNext = [
      ...migrationOverlap,
      newGame(3, { start_frame: 680, end_frame: 900 }, [framed(1, 720, 800)]),
    ];
    const clamped = mergeIntoPreviousGame(ctx(withNext), 1);
    expect(clamped.games.map((g) => [g.number, g.start_frame, g.end_frame])).toEqual([
      [1, 500, 679],
      [2, 680, 900],
    ]);
  });

  it("has no previous Game for Game 1", () => {
    const edit = mergeIntoPreviousGame(ctx(games), 0);
    expect(edit.games).toBe(games);
    expect(edit.message).toBe("Game 1 has no previous Game");
  });
});

describe("Game rule checks (ADR 0017)", () => {
  it("flags straddling and outside Rallies as errors and a Game with no bounds as a warning", () => {
    const games = [
      newGame(1, { start_frame: 0, end_frame: 999 }, [framed(1, 100), framed(2, 950, 1050)]),
      newGame(2, { start_frame: 1100, end_frame: 1999 }, [framed(1, 1200), framed(2, 2500)]),
      newGame(3, null, [framed(1, 3000), unseen(2, "x")]),
      newGame(4, null, []),
    ];
    const issues = checkMatch(games, ROSTER).filter((i) => i.field === "frames");
    expect(issues.map((i) => [i.code, i.severity, i.gameNumber, i.rallyNumber])).toEqual([
      ["rally_straddles_game", "red", 1, 2],
      ["rally_outside_games", "red", 2, 2],
      ["game_without_bounds", "amber", 3, 1],
    ]);
    expect(issues[0]!.message).toBe(
      "Game 1 Rally 2 (frames 950–1050) straddles a boundary of Game 1 (frames 0–999); a Rally belongs to one Game.",
    );
    expect(issues[1]!.message).toBe(
      "Game 2 Rally 2 (frames 2500–2600) is outside every Game; drag a Game's edge over it on the Games lane.",
    );
  });
});
