import { describe, expect, it } from "vitest";
import type { Game, Rally, Shot, ShotPosition } from "../api/client";
import {
  acceptInferred,
  type AnnotateContext,
  type AnnotateEdit,
  type RallyFieldEdit,
  addShot,
  cycleCertainty,
  deleteEntry,
  deleteGame,
  deleteRally,
  deselectSelection,
  insertUnseenRally,
  markRallyDone,
  markRallyInProgress,
  markRallyEnd,
  markRallyStart,
  moveContact,
  moveRallyEdge,
  moveShotPosition,
  NO_SELECTION,
  nextRallySelection,
  nextShotSelection,
  rallyEdgeBounds,
  type Selection,
  selectedRally,
  selectedShot,
  setBounceFrame,
  setChallenge,
  setChallengeField,
  setContactZone,
  setError,
  setErrorPlayer,
  setFlag,
  setHitter,
  setLanding,
  setRallyField,
  setRallyEdge,
  setRefereeCall,
  splitRally,
  startNextGame,
  swapHitterToPartner,
  swapShotTeammates,
  switchHitterTeam,
  syncShotPositions,
  toggleFlag,
  toggleGap,
  toggleRally,
  toggleShot,
} from "./annotate";
import { commit, startHistory, undo } from "./history";
import { inferred, newRally, newShot, numberShots, observed, UNKNOWN } from "./rallyLog";
import { checkMatch } from "./ruleChecks";
import { normalizeGame } from "./sideout";
import { ROSTER } from "./testRoster";

function ctx(games: Game[] = [], selection: Selection = NO_SELECTION, frame = 0): AnnotateContext {
  return { games, selection, roster: ROSTER, frame };
}

/** Applies edits in order at the given frames, as the keys would. */
function run(steps: [number, (c: AnnotateContext) => AnnotateEdit][]): AnnotateEdit {
  let state: AnnotateEdit = { games: [], selection: NO_SELECTION, message: "" };
  for (const [frame, step] of steps) state = step(ctx(state.games, state.selection, frame));
  return state;
}

const at = (x: number, y: number): ShotPosition => ({
  position: observed({ x, y }),
  settled: inferred(Math.abs(y) <= 9),
});

const snapshot: Record<string, ShotPosition> = {
  a1: at(-5, -21),
  a2: at(5, -20),
  b1: at(4, 21),
  b2: at(-3, 4),
};

function shotAt(edit: AnnotateEdit, index: number): Shot {
  const entry = selectedRally(edit.games, edit.selection)!.entries[index];
  if (entry?.type !== "shot") throw new Error(`entry ${index} isn't a Shot`);
  return entry;
}

describe("editing Rally fields", () => {
  const score = { serving: 0, receiving: 0, server_number: 2 } as const;
  const selection = { game: 0, rally: 0, entry: null };

  const withRally = (facts: Partial<Rally> = {}) =>
    ctx(
      [{ number: 1, start_frame: null, end_frame: null, rallies: [{ ...newRally(1), ...facts }] }],
      selection,
    );

  it("records a re-entered Inferred Score as Observed, and an Observed one as unchanged", () => {
    const context = withRally({ score: inferred(score), serving_team_id: inferred("A") });
    const accepted = setRallyField(context, { field: "score", value: { ...score } });
    expect(selectedRally(accepted.games, selection)?.score).toEqual(observed(score));
    const again = ctx(accepted.games, selection);
    expect(setRallyField(again, { field: "score", value: { ...score } }).games).toBe(again.games);

    const confirmed = setRallyField(context, { field: "serving_team_id", value: "A" });
    expect(selectedRally(confirmed.games, selection)).toMatchObject({
      score: inferred(score),
      serving_team_id: observed("A"),
    });
  });

  it.each<{ facts: Partial<Rally>; change: RallyFieldEdit }>([
    {
      facts: { scoreboard_winner_id: observed("A") },
      change: { field: "scoreboard_winner_id", value: "A" },
    },
    {
      facts: { manual_winner_id: "A", winner_id: observed("A"), winner_source: "play" },
      change: { field: "winner_id", value: "A" },
    },
    {
      facts: { winner_id: inferred("A"), winner_source: "play" },
      change: { field: "winner_id", value: null },
    },
    {
      facts: { winner_id: inferred("A"), winner_source: "referee_call" },
      change: { field: "winner_id", value: null },
    },
    {
      facts: { winner_id: observed("A"), winner_source: "challenge" },
      change: { field: "winner_id", value: null },
    },
  ])("keeps the same Games for a no-op edit ($facts, $change)", ({ facts, change }) => {
    const context = withRally(facts);
    expect(setRallyField(context, change).games).toBe(context.games);
  });

  it("clears an Observed winner in play and its source", () => {
    const context = withRally({
      manual_winner_id: "A",
      winner_id: observed("A"),
      winner_source: "play",
    });
    const cleared = setRallyField(context, { field: "winner_id", value: null });
    expect(selectedRally(cleared.games, selection)).toMatchObject({
      manual_winner_id: null,
      winner_id: UNKNOWN,
      winner_source: null,
    });
  });

  it("retains the Winner in play through a Challenge and restores it when the Challenge is cleared", () => {
    const context = withRally({ manual_winner_id: "A" });
    const challenged = setChallenge(context, {
      challenger_id: UNKNOWN,
      original_call: UNKNOWN,
      ruling: observed("overturned"),
    });
    expect(selectedRally(challenged.games, selection)).toMatchObject({
      manual_winner_id: "A",
      winner_id: observed("B"),
      winner_source: "challenge",
    });
    const cleared = setChallenge(ctx(challenged.games, selection), null);
    expect(selectedRally(cleared.games, selection)).toMatchObject({
      manual_winner_id: "A",
      winner_id: observed("A"),
      winner_source: "play",
    });
  });

  it("edits the Ruling without changing the other Challenge facts and recomputes the Winner", () => {
    const challenge = {
      challenger_id: inferred("b1"),
      original_call: observed("Out"),
      ruling: observed("upheld" as const),
    };
    const context = withRally({ challenge, manual_winner_id: "A" });
    const overturned = setChallengeField(context, "ruling", "overturned");
    expect(selectedRally(overturned.games, selection)).toMatchObject({
      challenge: { ...challenge, ruling: observed("overturned") },
      winner_id: observed("B"),
      winner_source: "challenge",
    });
    const cleared = setChallengeField(ctx(overturned.games, selection), "ruling", null);
    expect(selectedRally(cleared.games, selection)).toMatchObject({
      challenge: { ...challenge, ruling: UNKNOWN },
      winner_id: observed("A"),
      winner_source: "play",
    });
  });

  it("keeps the Rally unchanged when there is no Challenge to edit", () => {
    const context = withRally();
    const edit = setChallengeField(context, "ruling", "upheld");
    expect(edit.games).toBe(context.games);
    expect(edit.message).toBe("No Challenge to change");
  });

  it.each([
    ["serving_team_id", "A"],
    ["server_id", "a1"],
    ["returner_id", "b2"],
  ] as const)("keeps a cleared %s Unknown through Shot sync and side-out pre-fill", (field, id) => {
    const preceding = {
      ...newRally(1),
      score: observed(score),
      serving_team_id: observed("A"),
      server_id: observed("a1"),
      returner_id: observed("b1"),
      manual_winner_id: "A",
    };
    const rally = {
      ...newRally(2),
      entries: [
        { ...newShot(120), hitter_id: observed("a1") },
        { ...newShot(170), hitter_id: observed("b2") },
      ],
    };
    const game = normalizeGame(
      { number: 1, start_frame: null, end_frame: null, rallies: [preceding, rally] },
      ROSTER,
      -1,
    );
    expect(game.rallies[1]![field]).toEqual(inferred(id));
    const second = { ...selection, rally: 1 };
    const cleared = setRallyField(ctx([game], second), { field, value: null });
    const call = setRefereeCall(ctx(cleared.games, second), "point");
    const cascaded = normalizeGame(call.games[0]!, ROSTER, 0);
    expect(cascaded.rallies[1]![field]).toEqual(UNKNOWN);
    const restored = setRallyField(ctx([cascaded], second), { field, value: id });
    expect(selectedRally(restored.games, second)).toMatchObject({
      [field]: observed(id),
      cleared_start_fields: [],
    });
  });
});

describe("framing Rallies", () => {
  it("Shift+I starts Game 1's Rally 1 open-ended at 0-0-2 and Shift+O closes it", () => {
    const started = run([[100, markRallyStart]]);
    expect(started.games).toHaveLength(1);
    const rally = selectedRally(started.games, started.selection)!;
    expect(rally).toMatchObject({ number: 1, start_frame: 100, end_frame: null, status: "empty" });
    expect(rally.score).toEqual(inferred({ serving: 0, receiving: 0, server_number: 2 }));

    const ended = run([
      [100, markRallyStart],
      [400, markRallyEnd],
    ]);
    expect(selectedRally(ended.games, ended.selection)).toMatchObject({
      start_frame: 100,
      end_frame: 400,
      status: "in_progress",
    });
  });

  it("refuses to end a Rally before it starts", () => {
    const edit = run([
      [100, markRallyStart],
      [50, markRallyEnd],
    ]);
    expect(selectedRally(edit.games, edit.selection)!.end_frame).toBeNull();
    expect(edit.message).toMatch(/can't end before it starts/);
  });

  it("starts the next Rally past the end, moves the start inside, and keeps Rallies apart", () => {
    const two = run([
      [100, markRallyStart],
      [400, markRallyEnd],
      [600, markRallyStart],
      [900, markRallyEnd],
    ]);
    const game = two.games[0]!;
    expect(game.rallies.map((r) => [r.number, r.start_frame, r.end_frame])).toEqual([
      [1, 100, 400],
      [2, 600, 900],
    ]);

    // Moving Rally 2's start inside Rally 1 is refused.
    const overlap = markRallyStart(ctx(two.games, two.selection, 300));
    expect(overlap.games).toBe(two.games);
    expect(overlap.message).toMatch(/inside G1 R1/);

    // Moving it within its own frames works.
    const moved = markRallyStart(ctx(two.games, two.selection, 650));
    expect(moved.games[0]!.rallies[1]!.start_frame).toBe(650);

    // A new Rally before Rally 1 is placed (and numbered) first.
    const early = markRallyStart(ctx(two.games, NO_SELECTION, 20));
    expect(early.games[0]!.rallies.map((r) => r.start_frame)).toEqual([20, 100, 600]);
    expect(early.selection.rally).toBe(0);
  });

  it("inserts Unseen Rallies, starts Game 2, deletes Rallies and empty Games", () => {
    const edit = run([
      [100, markRallyStart],
      [400, markRallyEnd],
      [400, insertUnseenRally],
    ]);
    const rallies = edit.games[0]!.rallies;
    expect(rallies).toHaveLength(2);
    expect(rallies[1]).toMatchObject({ number: 2, start_frame: null, end_frame: null });

    const game2 = startNextGame(ctx(edit.games, edit.selection, 1000));
    expect(game2.games.map((g) => g.number)).toEqual([1, 2]);
    expect(game2.selection).toEqual({ game: 1, rally: null, entry: null });
    const rally1 = markRallyStart(ctx(game2.games, game2.selection, 2000));
    expect(rally1.games[1]!.rallies[0]!.score.value).toEqual({
      serving: 0,
      receiving: 0,
      server_number: 2,
    });

    expect(deleteGame(ctx(game2.games, game2.selection), 1).games).toHaveLength(1);
    expect(deleteGame(ctx(game2.games, game2.selection), 0).message).toMatch(/still has Rallies/);

    const deleted = deleteRally(ctx(edit.games, edit.selection));
    expect(deleted.games[0]!.rallies).toHaveLength(1);
  });

  it("Enter marks the Rally Done and moves on", () => {
    const edit = run([
      [100, markRallyStart],
      [400, markRallyEnd],
      [600, markRallyStart],
      [900, markRallyEnd],
    ]);
    const first = { game: 0, rally: 0, entry: null };
    const done = markRallyDone(ctx(edit.games, first));
    expect(done.games[0]!.rallies[0]!.status).toBe("done");
    expect(done.selection.rally).toBe(1);
    const last = markRallyDone(ctx(done.games, done.selection));
    expect(last.selection.rally).toBe(1);
    expect(last.message).toMatch(/Space plays on/);
  });

  it("Enter on a Done Rally leaves it Done and moves on", () => {
    const edit = run([
      [100, markRallyStart],
      [400, markRallyEnd],
      [600, markRallyStart],
      [900, markRallyEnd],
    ]);
    const first = { game: 0, rally: 0, entry: null };
    const done = markRallyDone(ctx(edit.games, first));
    const again = markRallyDone(ctx(done.games, first));
    expect(again.games[0]!.rallies[0]!.status).toBe("done");
    expect(again.selection.rally).toBe(1);
  });

  it("un-Done returns a Done Rally to In progress and keeps it selected", () => {
    const edit = run([
      [100, markRallyStart],
      [400, markRallyEnd],
      [600, markRallyStart],
      [900, markRallyEnd],
    ]);
    const first = { game: 0, rally: 0, entry: null };
    const done = markRallyDone(ctx(edit.games, first));
    const before = structuredClone(done.games);
    const undone = markRallyInProgress(ctx(done.games, first));
    expect(undone.games[0]!.rallies[0]!.status).toBe("in_progress");
    expect(undone.games[0]!.rallies[1]).toBe(done.games[0]!.rallies[1]);
    expect(undone.selection).toEqual(first);
    expect(undone.message).toBe("G1 R1 In progress");
    expect(done.games).toEqual(before);

    // An empty Rally that was marked Done still comes back In progress, never Empty.
    const empty = markRallyDone(
      ctx([{ number: 1, start_frame: null, end_frame: null, rallies: [newRally(1)] }], first),
    );
    expect(markRallyInProgress(ctx(empty.games, first)).games[0]!.rallies[0]!.status).toBe(
      "in_progress",
    );

    const notDone = markRallyInProgress(ctx(undone.games, first));
    expect(notDone.games).toBe(undone.games);
    expect(notDone.message).toMatch(/is not Done/);
    expect(markRallyInProgress(ctx(edit.games, NO_SELECTION)).message).toMatch(/Select a Rally/);
  });

  it("keeps a Shot's positions when there is no Player Tracking to sync", () => {
    const edit = run([
      [100, markRallyStart],
      [150, (c) => addShot(c, snapshot)],
    ]);
    const context = ctx(edit.games, { game: 0, rally: 0, entry: 0 }, 150);
    expect(syncShotPositions(context, null)).toMatchObject({
      games: edit.games,
      message: "No Player Tracking for this Shot: positions unchanged",
    });
    expect(syncShotPositions(context, null).games).toBe(edit.games);
    expect(syncShotPositions(context, { ...snapshot, a1: at(-1, -2) }).games).not.toBe(edit.games);
  });

  it("navigates Rallies across Games and Shots within a Rally", () => {
    const edit = run([
      [100, markRallyStart],
      [150, (c) => addShot(c, null)],
      [180, (c) => addShot(c, null)],
      [400, markRallyEnd],
      [1000, startNextGame],
      [2000, markRallyStart],
    ]);
    const start = { game: 0, rally: 0, entry: 0 };
    expect(nextShotSelection(edit.games, start, 1)).toEqual({ ...start, entry: 1 });
    expect(nextShotSelection(edit.games, { ...start, entry: 1 }, 1)).toBeUndefined();
    expect(nextRallySelection(edit.games, start, 1)).toEqual({ game: 1, rally: 0, entry: null });
    expect(nextRallySelection(edit.games, { game: 1, rally: 0, entry: null }, -1)).toEqual(start);
  });

  it("steps from the playhead when a Franchise Match's Game has no Rally selected", () => {
    const games = [1, 2, 3].map((number) => ({
      number,
      start_frame: number * 1000,
      end_frame: number * 1000 + 999,
      rallies: [newRally(1, number * 1000 + 100), newRally(2, number * 1000 + 500)],
    }));
    const from = (game: number, frame: number, direction: 1 | -1) => {
      const found = nextRallySelection(games, { game, rally: null, entry: null }, direction, frame);
      return found && [games[found.game]!.number, found.rally! + 1];
    };
    // At Game 2's start, its own Rallies are all ahead.
    expect(from(1, 2000, -1)).toEqual([1, 2]);
    expect(from(1, 2000, 1)).toEqual([2, 1]);
    expect(from(1, 2300, -1)).toEqual([2, 1]);
    expect(from(0, 1000, -1)).toBeUndefined();
    // The active Match's Game hasn't started.
    expect(from(-1, 2000, 1)).toEqual([2, 1]);
    expect(from(-1, 2000, -1)).toEqual([1, 2]);
    expect(from(-1, 9000, 1)).toBeUndefined();
  });

  it("toggles Shot and Rally selection and steps back with Esc", () => {
    const edit = run([
      [100, markRallyStart],
      [150, (c) => addShot(c, null)],
      [180, (c) => addShot(c, null)],
      [400, markRallyEnd],
      [1000, startNextGame],
      [2000, markRallyStart],
      [2050, (c) => addShot(c, null)],
    ]);
    const shot1: Selection = { game: 0, rally: 0, entry: 0 };

    // Clicking the selected Shot deselects it and keeps the Rally.
    expect(toggleShot(shot1, 0, 0, 0)).toEqual({ game: 0, rally: 0, entry: null });
    // Clicking another Shot selects it.
    expect(toggleShot(shot1, 0, 0, 1)).toEqual({ game: 0, rally: 0, entry: 1 });
    // Clicking a Shot when only the Rally is selected selects it.
    expect(toggleShot({ game: 0, rally: 0, entry: null }, 0, 0, 1)).toEqual({
      game: 0,
      rally: 0,
      entry: 1,
    });

    // Clicking the selected Rally clears both Rally and Shot while keeping the active Game.
    expect(toggleRally(edit.games, { game: 1, rally: 0, entry: 0 }, 1, 0)).toEqual({
      game: 1,
      rally: null,
      entry: null,
    });
    // Clicking another Rally selects it and its first Shot.
    expect(toggleRally(edit.games, { game: 1, rally: 0, entry: 0 }, 0, 0)).toEqual({
      game: 0,
      rally: 0,
      entry: 0,
    });

    // Esc steps from Shot → Rally → nothing (keeping active Game), then stays unchanged.
    const afterFirstEsc = deselectSelection({ game: 1, rally: 0, entry: 0 });
    expect(afterFirstEsc).toEqual({ game: 1, rally: 0, entry: null });
    const afterSecondEsc = deselectSelection(afterFirstEsc);
    expect(afterSecondEsc).toEqual({ game: 1, rally: null, entry: null });
    expect(deselectSelection(afterSecondEsc)).toBe(afterSecondEsc);
  });

  it("Referee Calls set the winner, and the same call again clears it", () => {
    const edit = run([
      [100, markRallyStart],
      [100, (c) => setRefereeCall(c, "side_out")],
    ]);
    const rally = selectedRally(edit.games, edit.selection)!;
    expect(rally.referee_call).toEqual(observed("side_out"));
    const cleared = setRefereeCall(ctx(edit.games, edit.selection), "side_out");
    expect(selectedRally(cleared.games, cleared.selection)!.referee_call).toEqual(UNKNOWN);
  });
});

describe("dragging Rally edges", () => {
  const selection = { game: 1, rally: 1, entry: null };
  const rally = numberShots({
    ...newRally(2, 300),
    end_frame: 500,
    entries: [newShot(330), newShot(480)],
  });
  function gamesWith(target = rally): Game[] {
    return [
      {
        number: 1,
        start_frame: null,
        end_frame: null,
        rallies: [{ ...newRally(1, 100), end_frame: 200 }],
      },
      { number: 2, start_frame: null, end_frame: null, rallies: [newRally(1), target] },
      { number: 3, start_frame: null, end_frame: null, rallies: [newRally(1, 600)] },
    ];
  }

  it.each([
    ["start", 100, 201, "Stopped after G1 R1 (frame 201)"],
    ["start", 450, 330, "Stopped at Shot 1's contact (frame 330)"],
    ["end", 400, 480, "Stopped at Shot 2's contact (frame 480)"],
    ["end", 650, 599, "Stopped before G3 R1 (frame 599)"],
  ] as const)("clamps the %s at frame %i to %i", (edge, target, frame, reason) => {
    expect(moveRallyEdge(gamesWith(), selection, edge, target)).toEqual({ frame, reason });
  });

  it("moves freely within the limits and stops at the other edge when there are no Shots", () => {
    const games = gamesWith({ ...rally, entries: [] });
    expect(moveRallyEdge(games, selection, "start", 390)).toEqual({ frame: 390, reason: null });
    expect(moveRallyEdge(games, selection, "start", 550)).toEqual({
      frame: 500,
      reason: "Stopped at this Rally's end (frame 500)",
    });
    expect(moveRallyEdge(games, selection, "end", 250)).toEqual({
      frame: 300,
      reason: "Stopped at this Rally's start (frame 300)",
    });
  });

  it("offers only the start edge on an open-ended Rally and neither edge on an Unseen Rally", () => {
    const games = gamesWith({ ...rally, end_frame: null });
    expect(moveRallyEdge(games, selection, "start", 320)).toEqual({ frame: 320, reason: null });
    expect(moveRallyEdge(games, selection, "start", 450).frame).toBe(330);
    expect(moveRallyEdge(games, selection, "end", 450).frame).toBeNull();
    expect(moveRallyEdge(games, { ...selection, rally: 0 }, "start", 250).frame).toBeNull();
  });

  it("keeps a start edge after an earlier open-ended Rally's start", () => {
    const games: Game[] = [
      {
        number: 1,
        start_frame: null,
        end_frame: null,
        rallies: [{ ...newRally(1, 0), end_frame: 40 }, newRally(2, 100), { ...rally, number: 3 }],
      },
    ];
    expect(moveRallyEdge(games, { game: 0, rally: 2, entry: null }, "start", 50)).toEqual({
      frame: 101,
      reason: "Stopped after the start of G1 R2 (frame 101)",
    });
  });

  it("stops at frame zero and respects an unnumbered Shot's known contact", () => {
    const games = [
      {
        number: 1,
        start_frame: null,
        end_frame: null,
        rallies: [{ ...rally, entries: [newShot(330)] }],
      },
    ];
    const first = { game: 0, rally: 0, entry: null };
    expect(moveRallyEdge(games, first, "start", -10)).toEqual({
      frame: 0,
      reason: "Stopped at the start of the video (frame 0)",
    });
    expect(moveRallyEdge(games, first, "start", 400)).toEqual({
      frame: 330,
      reason: "Stopped at a Shot's contact (frame 330)",
    });
  });

  it("exposes legal bounds via rallyEdgeBounds and returns null when none fit", () => {
    expect(rallyEdgeBounds(gamesWith(), selection, "start")).toEqual({ min: 201, max: 330 });
    expect(rallyEdgeBounds(gamesWith(), selection, "end")).toEqual({ min: 480, max: 599 });
    // Open-ended Rally allows start bounds, not end bounds; Unseen Rally allows neither.
    const openGames = gamesWith({ ...rally, end_frame: null });
    expect(rallyEdgeBounds(openGames, selection, "start")).toEqual({ min: 201, max: 330 });
    expect(rallyEdgeBounds(openGames, selection, "end")).toBeNull();
    expect(rallyEdgeBounds(openGames, { ...selection, rally: 0 }, "start")).toBeNull();
    // Crossed limits (Shot contact outside the neighbouring Rally's boundary) return null.
    const crossedGames = gamesWith({
      ...rally,
      entries: [newShot(150), newShot(650)],
    });
    expect(rallyEdgeBounds(crossedGames, selection, "start")).toBeNull();
    expect(rallyEdgeBounds(crossedGames, selection, "end")).toBeNull();
  });

  it("commits a clamped frame and keeps the selected Shot", () => {
    const games = gamesWith();
    const pickedShot = { ...selection, entry: 1 };
    const edit = setRallyEdge(ctx(games, pickedShot), "start", 450);
    expect(edit.selection).toEqual(pickedShot);
    expect(selectedRally(edit.games, pickedShot)).toMatchObject({
      start_frame: 330,
      end_frame: 500,
      status: "in_progress",
    });
    expect(selectedRally(games, pickedShot)?.start_frame).toBe(300);
  });

  it("leaves the Rally alone if no end frame fits between the last Shot and next Rally", () => {
    const games = gamesWith({ ...rally, entries: [newShot(620)] });
    const edit = setRallyEdge(ctx(games, selection), "end", 580);
    expect(edit.games).toBe(games);
    expect(edit.message).toBe("No frame fits this Rally's end limits");
  });

  it("keeps Shift+O's warning for an end before the last Shot", () => {
    const edit = markRallyEnd(ctx(gamesWith(), selection, 400));
    expect(selectedRally(edit.games, selection)?.end_frame).toBe(400);
    expect(edit.message).toContain("before its last Shot (frame 480)");
  });
});

describe("Split Rally at playhead", () => {
  it("cuts [start, end] into [start, T-1] and [T, end] (including T === end) and rejects invalid bounds", () => {
    const base = run([
      [100, markRallyStart],
      [400, markRallyEnd],
    ]);

    // T <= start and T > end are no-ops with clear reasons.
    for (const [frame, pattern] of [
      [50, /past this Rally’s start \(frame 100\)/],
      [100, /past this Rally’s start \(frame 100\)/],
      [401, /to or before this Rally’s end \(frame 400\)/],
    ] as const) {
      const rejected = splitRally(ctx(base.games, base.selection, frame));
      expect(rejected.games).toBe(base.games);
      expect(rejected.selection).toEqual(base.selection);
      expect(rejected.message).toMatch(pattern);
    }

    // No Rally selected or Unseen Rally or 1-frame Rally are no-ops.
    expect(splitRally(ctx(base.games, NO_SELECTION, 250)).message).toBe("Select a Rally first");
    const unseen: Game[] = [
      { number: 1, start_frame: null, end_frame: null, rallies: [newRally(1)] },
    ];
    expect(splitRally(ctx(unseen, { game: 0, rally: 0, entry: null }, 250)).message).toBe(
      "An Unseen Rally has no frames",
    );
    const singleFrame: Game[] = [
      {
        number: 1,
        start_frame: null,
        end_frame: null,
        rallies: [{ ...newRally(1, 100), end_frame: 100 }],
      },
    ];
    expect(splitRally(ctx(singleFrame, { game: 0, rally: 0, entry: null }, 100)).message).toBe(
      "This Rally is only one frame long",
    );

    // Mid-Rally split: [100, 249] and [250, 400], both In progress, selects the second Rally.
    const mid = splitRally(ctx(base.games, base.selection, 250));
    expect(
      mid.games[0]!.rallies.map((r) => [r.number, r.start_frame, r.end_frame, r.status]),
    ).toEqual([
      [1, 100, 249, "in_progress"],
      [2, 250, 400, "in_progress"],
    ]);
    expect(mid.selection).toEqual({ game: 0, rally: 1, entry: null });
    expect(mid.message).toBe("Split Rally: G1 R1 (100–249) and G1 R2 (250–400)");

    // Split at T === end: [100, 399] and 1-frame [400, 400].
    const atEnd = splitRally(ctx(base.games, base.selection, 400));
    expect(atEnd.games[0]!.rallies.map((r) => [r.start_frame, r.end_frame])).toEqual([
      [100, 399],
      [400, 400],
    ]);
  });

  it("splits an open-ended Rally leaving the second open-ended and prevents overlapping a later Rally", () => {
    const open = run([
      [100, markRallyStart],
      [120, (c) => addShot(c, null)],
      [280, (c) => addShot(c, null)],
    ]);
    const split = splitRally(ctx(open.games, open.selection, 200));
    expect(split.games[0]!.rallies.map((r) => [r.start_frame, r.end_frame, r.status])).toEqual([
      [100, 199, "in_progress"],
      [200, null, "in_progress"],
    ]);
    expect(split.games[0]!.rallies[0]!.entries).toHaveLength(1);
    expect(split.games[0]!.rallies[1]!.entries).toHaveLength(1);
    expect(split.message).toBe("Split Rally: G1 R1 (100–199) and G1 R2 (200–…)");

    // With a later Rally at frame 500, splitting at >= 500 is refused while 499 succeeds.
    const withNext: Game[] = [
      {
        number: 1,
        start_frame: null,
        end_frame: null,
        rallies: [open.games[0]!.rallies[0]!, { ...newRally(2, 500), end_frame: 700 }],
      },
    ];
    const overlap = splitRally(ctx(withNext, { game: 0, rally: 0, entry: null }, 500));
    expect(overlap.games).toBe(withNext);
    expect(overlap.message).toBe("Rallies can't overlap: G1 R2 starts at frame 500");

    const tight: Game[] = [
      {
        number: 1,
        start_frame: null,
        end_frame: null,
        rallies: [newRally(1, 100), { ...newRally(2, 101), end_frame: 200 }],
      },
    ];
    expect(splitRally(ctx(tight, { game: 0, rally: 0, entry: null }, 100)).message).toBe(
      "No room to Split Rally before G1 R2 (frame 101)",
    );

    const beforeNext = splitRally(ctx(withNext, { game: 0, rally: 0, entry: null }, 499));
    expect(beforeNext.games[0]!.rallies.map((r) => [r.number, r.start_frame, r.end_frame])).toEqual(
      [
        [1, 100, 498],
        [2, 499, null],
        [3, 500, 700],
      ],
    );
  });

  it("assigns Shots by contact frame (>= T to second) and keeps Observation Gaps at the split with the first", () => {
    const rally = numberShots({
      ...newRally(1, 100),
      end_frame: 400,
      entries: [
        newShot(120),
        { type: "gap", missing: "odd" },
        newShot(200),
        { type: "gap", missing: "even" },
        newShot(260),
      ],
    });
    const games: Game[] = [{ number: 1, start_frame: null, end_frame: null, rallies: [rally] }];
    const split = splitRally(ctx(games, { game: 0, rally: 0, entry: null }, 200));
    const [first, second] = split.games[0]!.rallies;
    // Shot 120 and the Gap sitting right at the split stay with the first Rally.
    expect(
      first!.entries.map((e) => (e.type === "shot" ? e.contact_frame.value : e.missing)),
    ).toEqual([120, "odd"]);
    // Shot at exactly T = 200 goes to the second Rally, along with the Gap after it and Shot 260.
    expect(
      second!.entries.map((e) => (e.type === "shot" ? e.contact_frame.value : e.missing)),
    ).toEqual([200, "even", 260]);
    // Shot 200 (previously after the odd gap -> Unknown number) becomes Shot 1; Shot 260 stays Unknown after the even gap.
    const secondShots = second!.entries.filter((e) => e.type === "shot");
    expect(secondShots.map((s) => s.shot_number)).toEqual([observed(1), UNKNOWN]);

    // A leading Observation Gap stays with the first Rally when all Shots are >= T.
    const leadGapRally = numberShots({
      ...newRally(1, 100),
      end_frame: 400,
      entries: [{ type: "gap", missing: "odd" }, newShot(250), newShot(300)],
    });
    const leadSplit = splitRally(
      ctx(
        [{ number: 1, start_frame: null, end_frame: null, rallies: [leadGapRally] }],
        { game: 0, rally: 0, entry: null },
        200,
      ),
    );
    expect(leadSplit.games[0]!.rallies[0]!.entries).toEqual([{ type: "gap", missing: "odd" }]);
    const leadSecondShots = leadSplit.games[0]!.rallies[1]!.entries as Shot[];
    expect(leadSecondShots.map((s) => s.shot_number.value)).toEqual([1, 2]);
  });

  it("distributes start and end facts, marks both In progress, fills second via side-out, and cascades later Rallies", () => {
    const challenge = {
      challenger_id: observed("b1"),
      original_call: observed("Out"),
      ruling: observed("upheld" as const),
    };
    const combined = numberShots({
      ...newRally(1, 100),
      end_frame: 500,
      status: "done",
      score: observed({ serving: 0, receiving: 0, server_number: 2 }),
      serving_team_id: observed("A"),
      server_id: observed("a1"),
      returner_id: observed("b1"),
      referee_call: observed("side_out"),
      challenge,
      scoreboard_winner_id: observed("B"),
      winner_id: observed("B"),
      winner_source: "challenge",
      entries: [
        { ...newShot(120), hitter_id: inferred("a1") },
        {
          ...newShot(160),
          hitter_id: inferred("b1"),
          contact_kind: inferred("bounce"),
          // Rally 1 actually ended here with b1's Net Error -> Team A won a Point (0-0-2 -> 1-0-2).
          error: { kind: observed("net"), player_id: observed("b1") },
        },
        { ...newShot(260), hitter_id: inferred("a1"), contact_kind: inferred("bounce") },
        { ...newShot(310), hitter_id: inferred("b1") },
        { ...newShot(360), hitter_id: inferred("a1") },
      ],
    });
    const laterInferred: Rally = {
      ...newRally(2, 600),
      end_frame: 800,
      status: "done",
      score: inferred({ serving: 0, receiving: 0, server_number: 1 }),
      serving_team_id: inferred("B"),
      server_id: inferred("b1"),
      returner_id: inferred("a1"),
      referee_call: observed("point"),
    };
    const laterObserved: Rally = {
      ...newRally(3, 900),
      end_frame: 1100,
      status: "done",
      score: observed({ serving: 5, receiving: 5, server_number: 1 }),
      serving_team_id: inferred("B"),
      server_id: observed("b2"),
      returner_id: inferred("a2"),
    };
    const games: Game[] = [
      {
        number: 1,
        start_frame: null,
        end_frame: null,
        rallies: [combined, laterInferred, laterObserved],
      },
    ];

    const split = splitRally(ctx(games, { game: 0, rally: 0, entry: 0 }, 260));
    const [r1, r2, r3, r4] = split.games[0]!.rallies;
    expect(split.games[0]!.rallies.map((r) => r.number)).toEqual([1, 2, 3, 4]);

    // First Rally keeps start facts, clears end facts, becomes In progress, resolves winner from Shot 2 Error.
    expect(r1).toMatchObject({
      number: 1,
      start_frame: 100,
      end_frame: 259,
      status: "in_progress",
      score: observed({ serving: 0, receiving: 0, server_number: 2 }),
      serving_team_id: observed("A"),
      server_id: observed("a1"),
      returner_id: observed("b1"),
      referee_call: UNKNOWN,
      challenge: null,
      scoreboard_winner_id: UNKNOWN,
      winner_id: inferred("A"),
      winner_source: "play",
    });

    // Second Rally gets end facts, becomes In progress, and side-out pre-fills 1-0-2 A a1->b2 (Inferred).
    expect(r2).toMatchObject({
      number: 2,
      start_frame: 260,
      end_frame: 500,
      status: "in_progress",
      score: inferred({ serving: 1, receiving: 0, server_number: 2 }),
      serving_team_id: inferred("A"),
      server_id: inferred("a1"),
      returner_id: inferred("b2"),
      referee_call: observed("side_out"),
      challenge,
      scoreboard_winner_id: observed("B"),
      winner_id: observed("B"),
      winner_source: "challenge",
    });

    // Second Rally's Shots renumber 1..3 and recompute Inferred hitters (b2 Returner!) & Contact Kinds.
    const r2Shots = r2!.entries as Shot[];
    expect(r2Shots.map((s) => s.shot_number.value)).toEqual([1, 2, 3]);
    expect(r2Shots.map((s) => s.hitter_id)).toEqual([
      inferred("a1"),
      inferred("b2"),
      inferred("a1"),
    ]);
    expect(r2Shots.map((s) => s.contact_kind)).toEqual([
      UNKNOWN,
      inferred("bounce"),
      inferred("bounce"),
    ]);

    // Later Rallies renumber and cascade from r2 (1-0-2 side out -> 0-1-1 B b1->a2), preserving Observed facts.
    expect(r3).toMatchObject({
      number: 3,
      status: "done",
      score: inferred({ serving: 0, receiving: 1, server_number: 1 }),
      serving_team_id: inferred("B"),
      server_id: inferred("b1"),
      returner_id: inferred("a2"),
    });
    expect(r4).toMatchObject({
      number: 4,
      status: "done",
      // Observed score and server survive; non-Observed facts recompute from r3's Point (B wins -> 1-1-1, Returner flips a2 -> a1).
      score: observed({ serving: 5, receiving: 5, server_number: 1 }),
      serving_team_id: inferred("B"),
      server_id: observed("b2"),
      returner_id: inferred("a1"),
    });
  });

  it("moves a manual Observed play winner to the second Rally and keeps Observed Shot facts untouched for rule checks", () => {
    const manualRally = numberShots({
      ...newRally(1, 100),
      end_frame: 400,
      score: observed({ serving: 0, receiving: 0, server_number: 2 }),
      serving_team_id: observed("A"),
      server_id: observed("a1"),
      returner_id: observed("b1"),
      winner_id: observed("A"),
      winner_source: "play",
      manual_winner_id: "A",
      entries: [
        // Shot 1 ends the first Rally with b1's Body Hit -> Team A wins a Point, so second Rally pre-fills Serving Team A (Server a1).
        {
          ...newShot(120),
          hitter_id: observed("a1"),
          error: { kind: observed("body_hit"), player_id: observed("b1") },
        },
        // Old Shot 2 (Inferred Bounce) becomes new Shot 1 -> Contact Kind becomes Unknown, hitter flips to Server a1.
        {
          ...newShot(200),
          hitter_id: inferred("b1"),
          contact_kind: inferred("bounce"),
          positions: snapshot,
          contact_zone: observed("backcourt"),
        },
        // Old Shot 3 with Observed Volley and Observed wrong-Team hitter (a2) becomes new Shot 2 -> preserved so rule checks flag both!
        {
          ...newShot(250),
          hitter_id: observed("a2"),
          contact_kind: observed("volley"),
          shot_class: observed("hard"),
          erne: observed(true),
          atp: observed(true),
          landing: observed({ x: 3, y: 12 }),
          positions: snapshot,
          contact_zone: observed("midcourt"),
          error: { kind: observed("out"), player_id: observed("a2") },
        },
        // Old Shot 4 with Inferred hitter and Inferred Error player aligns to new alternating hitter.
        {
          ...newShot(300),
          hitter_id: inferred("a1"),
          contact_kind: UNKNOWN,
          positions: { ...snapshot, b1: at(4, 14) },
          contact_zone: observed("backcourt"),
          error: { kind: observed("net"), player_id: inferred("a1") },
        },
      ],
    });
    const games: Game[] = [
      { number: 1, start_frame: null, end_frame: null, rallies: [manualRally] },
    ];
    const split = splitRally(ctx(games, { game: 0, rally: 0, entry: 0 }, 200));
    const [r1, r2] = split.games[0]!.rallies;

    expect(r1!.winner_id).toEqual(inferred("A"));
    expect(r1!.winner_source).toBe("play");
    expect(r1!.manual_winner_id).toBeNull();
    // Manual Observed play winner moved to r2 and survived normalizeGame (outranks r2's last-Shot Error).
    expect(r2!.winner_id).toEqual(observed("A"));
    expect(r2!.winner_source).toBe("play");
    expect(r2!.manual_winner_id).toBe("A");

    const [s1, s2, s3] = r2!.entries as Shot[];
    expect(s1!.shot_number).toEqual(observed(1));
    expect(s1!.hitter_id).toEqual(inferred("a1"));
    expect(s1!.contact_kind).toEqual(UNKNOWN);
    expect(s1!.contact_zone).toEqual(observed("backcourt"));

    // All Observed facts on new Shot 2 survive untouched.
    expect(s2!.shot_number).toEqual(observed(2));
    expect(s2!.hitter_id).toEqual(observed("a2"));
    expect(s2!.contact_kind).toEqual(observed("volley"));
    expect(s2!.shot_class).toEqual(observed("hard"));
    expect(s2!.erne).toEqual(observed(true));
    expect(s2!.atp).toEqual(observed(true));
    expect(s2!.landing).toEqual(observed({ x: 3, y: 12 }));
    expect(s2!.contact_zone).toEqual(observed("midcourt"));
    expect(s2!.error).toEqual({ kind: observed("out"), player_id: observed("a2") });

    // New Shot 3 alternates from Observed Shot 2 (Team A -> Team B = b1), gets Inferred Bounce,
    // updates its position-derived Contact Zone (backcourt -> midcourt) and Inferred Error player.
    expect(s3!.shot_number).toEqual(observed(3));
    expect(s3!.hitter_id).toEqual(inferred("b1"));
    expect(s3!.contact_kind).toEqual(inferred("bounce"));
    expect(s3!.contact_zone).toEqual(observed("midcourt"));
    expect(s3!.error).toEqual({ kind: observed("net"), player_id: inferred("b1") });

    // Rule checks flag the Observed Volley on Shot 2 (two-bounce rule) and wrong-Team Shot 2!
    const issues = checkMatch(split.games, ROSTER).filter((i) => i.rallyIndex === 1);
    expect(issues.some((i) => i.code === "two_bounce_rule" && i.entryIndex === 1)).toBe(true);
    expect(issues.some((i) => i.code === "team_alternation" && i.entryIndex === 1)).toBe(true);
  });

  it("clears first Rally's manual winner when no Error remains and infers opposite Server from Observed Shot 2 when Serving Team is Unknown", () => {
    const rally = numberShots({
      ...newRally(1, 100),
      end_frame: 400,
      winner_id: observed("B"),
      winner_source: "play",
      manual_winner_id: "B",
      entries: [
        { ...newShot(120), hitter_id: inferred("a1") },
        { ...newShot(200), hitter_id: inferred("a1") },
        { ...newShot(250), hitter_id: observed("a2") },
      ],
    });
    const split = splitRally(
      ctx(
        [{ number: 1, start_frame: null, end_frame: null, rallies: [rally] }],
        { game: 0, rally: 0, entry: 0 },
        200,
      ),
    );
    const [r1, r2] = split.games[0]!.rallies;
    expect(r1!.winner_id).toEqual(UNKNOWN);
    expect(r1!.winner_source).toBeNull();
    expect(r2!.winner_id).toEqual(observed("B"));
    expect(r2!.winner_source).toBe("play");
    expect(r2!.score).toEqual(UNKNOWN);
    expect(r2!.returner_id).toEqual(inferred("a2"));
    const [s1, s2] = r2!.entries as Shot[];
    expect(s1!.hitter_id).toEqual(inferred("b1"));
    expect(s2!.hitter_id).toEqual(observed("a2"));
  });

  it("recomputes Inferred Body Hit, Unknown next hitter, and unrelated Inferred Error Players on split", () => {
    // 1) Inferred body_hit: hitter changes from a1 to b1, so opponent nearest landing (a2) is picked;
    //    without a landing, falls back to the first opponent (a1).
    const bodyHitRally = numberShots({
      ...newRally(1, 100),
      end_frame: 400,
      score: observed({ serving: 0, receiving: 0, server_number: 2 }),
      serving_team_id: observed("A"),
      server_id: observed("a1"),
      returner_id: observed("b1"),
      entries: [
        // Team A loses (a1 error) -> side out to Team B serving (b1) at 0-0-1.
        {
          ...newShot(120),
          hitter_id: observed("a1"),
          error: { kind: observed("net"), player_id: observed("a1") },
        },
        // New Shot 1: hitter flips from inferred("a1") -> inferred("b1"); landing near a2 (5, -20).
        {
          ...newShot(200),
          hitter_id: inferred("a1"),
          landing: observed({ x: 5, y: -19 }),
          positions: snapshot,
          error: { kind: observed("body_hit"), player_id: inferred("b2") },
        },
        // New Shot 2: hitter flips from inferred("b1") -> inferred("a1"); landing Unknown -> first opponent b1.
        {
          ...newShot(250),
          hitter_id: inferred("b1"),
          error: { kind: observed("body_hit"), player_id: inferred("a2") },
        },
      ],
    });
    const bodySplit = splitRally(
      ctx(
        [{ number: 1, start_frame: null, end_frame: null, rallies: [bodyHitRally] }],
        { game: 0, rally: 0, entry: 0 },
        200,
      ),
    );
    const bodyShots = bodySplit.games[0]!.rallies[1]!.entries as Shot[];
    expect(bodyShots[0]!.hitter_id).toEqual(inferred("b1"));
    expect(bodyShots[0]!.error!.player_id).toEqual(inferred("a2"));
    expect(bodyShots[1]!.hitter_id).toEqual(inferred("a1"));
    expect(bodyShots[1]!.error!.player_id).toEqual(inferred("b1"));

    // 2) nextHitter === null (Shot follows an Unknown-hitter Shot after a Gap): Inferred Error
    //    matching previous hitter becomes Unknown.
    // 3) Unrelated Inferred Error Player (e.g. partner a2 on Kitchen Fault when hitter was a1):
    //    stays unchanged even when the hitter flips.
    const edgeErrorRally = numberShots({
      ...newRally(1, 100),
      end_frame: 500,
      entries: [
        { ...newShot(120), hitter_id: observed("a1") },
        // New Shot 1 (observed a1)
        { ...newShot(200), hitter_id: observed("a1") },
        // New Shot 2: hitter flips from inferred("a1") -> inferred("b1"), unrelated partner a2 kept.
        {
          ...newShot(240),
          hitter_id: inferred("a1"),
          error: { kind: observed("kitchen_fault"), player_id: inferred("a2") },
        },
        // Shot with an Observed non-roster hitter: teamOf returns null, so the following Shot's
        // defaultHitter returns null and its Inferred Error matching previous hitter becomes UNKNOWN.
        { type: "gap", missing: "odd" },
        { ...newShot(280), hitter_id: observed("non-roster-player") },
        {
          ...newShot(320),
          hitter_id: inferred("b1"),
          error: { kind: observed("out"), player_id: inferred("b1") },
        },
      ],
    });
    const edgeSplit = splitRally(
      ctx(
        [{ number: 1, start_frame: null, end_frame: null, rallies: [edgeErrorRally] }],
        { game: 0, rally: 0, entry: 0 },
        200,
      ),
    );
    const edgeEntries = edgeSplit.games[0]!.rallies[1]!.entries;
    const kitchenShot = edgeEntries[1] as Shot;
    expect(kitchenShot.hitter_id).toEqual(inferred("b1"));
    expect(kitchenShot.error!.player_id).toEqual(inferred("a2"));
    const nullNextShot = edgeEntries[4] as Shot;
    expect(nullNextShot.hitter_id).toEqual(UNKNOWN);
    expect(nullNextShot.error!.player_id).toEqual(UNKNOWN);
  });

  it("keeps Unknown-frame Shots with the side of their preceding known-frame Shot on split", () => {
    const unknownBefore: Shot = { ...newShot(0), contact_frame: UNKNOWN };
    const unknownAfter: Shot = { ...newShot(0), contact_frame: UNKNOWN };
    const rally = numberShots({
      ...newRally(1, 100),
      end_frame: 400,
      entries: [newShot(120), unknownBefore, newShot(250), unknownAfter],
    });
    const split = splitRally(
      ctx(
        [{ number: 1, start_frame: null, end_frame: null, rallies: [rally] }],
        { game: 0, rally: 0, entry: 0 },
        200,
      ),
    );
    const [first, second] = split.games[0]!.rallies;
    expect((first!.entries as Shot[]).map((s) => s.contact_frame.value)).toEqual([120, null]);
    expect((second!.entries as Shot[]).map((s) => s.contact_frame.value)).toEqual([250, null]);
  });

  it("restores the original Rally exactly in a single undo step without mutating prior state", () => {
    const initial = run([
      [100, markRallyStart],
      [120, (c) => addShot(c, snapshot)],
      [170, (c) => addShot(c, snapshot)],
      [250, (c) => addShot(c, snapshot)],
      [300, (c) => addShot(c, snapshot)],
      [400, markRallyEnd],
      [400, (c) => setRefereeCall(c, "point")],
      [400, markRallyDone],
    ]);
    const beforeSnapshot = structuredClone(initial.games);
    const history = startHistory(initial.games);
    const split = splitRally(ctx(history.present, { game: 0, rally: 0, entry: 0 }, 250));
    const afterSplit = commit(history, split.games);
    expect(afterSplit.present[0]!.rallies).toHaveLength(2);
    // Original state was not mutated.
    expect(history.present).toEqual(beforeSnapshot);
    // One undo step restores the original Rally exactly (including status "done", frames, Shots, facts).
    const undone = undo(afterSplit);
    expect(undone.present).toEqual(beforeSnapshot);
    expect(undone.past).toHaveLength(0);
  });
});

describe("Shot entry", () => {
  it("M snapshots positions, defaults hitters by alternating Teams and infers Bounce", () => {
    const edit = run([
      [100, markRallyStart],
      [120, (c) => addShot(c, snapshot)],
      [170, (c) => addShot(c, snapshot)],
      [230, (c) => addShot(c, snapshot)],
      [290, (c) => addShot(c, snapshot)],
    ]);
    const shots = selectedRally(edit.games, edit.selection)!.entries as Shot[];
    expect(shots.map((s) => s.shot_number.value)).toEqual([1, 2, 3, 4]);
    expect(shots.map((s) => s.hitter_id.value)).toEqual(["a1", "b1", "a1", "b1"]);
    expect(shots.every((s) => s.hitter_id.certainty === "inferred")).toBe(true);
    expect(shots.map((s) => s.contact_kind)).toEqual([
      UNKNOWN,
      inferred("bounce"),
      inferred("bounce"),
      UNKNOWN,
    ]);
    expect(shots[0]!.erne).toEqual(observed(false));
    expect(shots[0]!.error).toBeNull();
    expect(shots[0]!.positions.a1).toEqual(snapshot.a1);
    expect(shots[0]!.contact_zone).toEqual(observed("backcourt"));
    expect(edit.selection.entry).toBe(3);
  });

  it("M derives Serving Team from Server when Unknown and ignores a Server or Returner on the wrong Team", () => {
    // Serving Team Unknown, Server a1 -> Shot 1 is a1 and Shot 2 is B's first Player (b1).
    const unknownServing: Game[] = [
      {
        number: 1,
        start_frame: null,
        end_frame: null,
        rallies: [{ ...newRally(1, 100), server_id: observed("a1") }],
      },
    ];
    let state = addShot(ctx(unknownServing, { game: 0, rally: 0, entry: null }, 120), null);
    state = addShot(ctx(state.games, state.selection, 160), null);
    expect((state.games[0]!.rallies[0]!.entries as Shot[]).map((s) => s.hitter_id)).toEqual([
      inferred("a1"),
      inferred("b1"),
    ]);

    // Serving Team B, Server a1 (wrong Team) -> Shot 1 defaults to B's first Player (b1).
    const wrongServer: Game[] = [
      {
        number: 1,
        start_frame: null,
        end_frame: null,
        rallies: [
          { ...newRally(1, 100), serving_team_id: observed("B"), server_id: observed("a1") },
        ],
      },
    ];
    const s1 = addShot(ctx(wrongServer, { game: 0, rally: 0, entry: null }, 120), null);
    expect(selectedShot(s1.games, s1.selection)!.hitter_id).toEqual(inferred("b1"));

    // Serving Team A, Returner a2 (wrong Team) -> Shot 2 defaults to B's first Player (b1).
    const wrongReturner: Game[] = [
      {
        number: 1,
        start_frame: null,
        end_frame: null,
        rallies: [
          {
            ...newRally(1, 100),
            serving_team_id: observed("A"),
            server_id: observed("a1"),
            returner_id: observed("a2"),
          },
        ],
      },
    ];
    let r = addShot(ctx(wrongReturner, { game: 0, rally: 0, entry: null }, 120), null);
    r = addShot(ctx(r.games, r.selection, 160), null);
    expect((r.games[0]!.rallies[0]!.entries as Shot[]).map((s) => s.hitter_id)).toEqual([
      inferred("a1"),
      inferred("b1"),
    ]);
  });

  it("leaves positions Unknown without Player Tracking, and refuses bad frames", () => {
    const edit = run([
      [100, markRallyStart],
      [400, markRallyEnd],
      [150, (c) => addShot(c, null)],
    ]);
    const shot = selectedShot(edit.games, edit.selection)!;
    expect(Object.values(shot.positions).every((p) => p.position.certainty === "unknown")).toBe(
      true,
    );
    expect(shot.contact_zone).toEqual(UNKNOWN);
    expect(addShot(ctx(edit.games, edit.selection, 150), null).message).toMatch(/already a Shot/);
    expect(addShot(ctx(edit.games, edit.selection, 50), null).message).toMatch(/starts at frame/);
    expect(addShot(ctx(edit.games, edit.selection, 500), null).message).toMatch(/ends at frame/);
    expect(addShot(ctx([], NO_SELECTION, 50), null).message).toMatch(/Shift\+I/);
  });

  it("X swaps to the partner and Shift+H to the other Team, both Observed", () => {
    const edit = run([
      [100, markRallyStart],
      [120, (c) => addShot(c, snapshot)],
      [120, swapHitterToPartner],
    ]);
    const serve = selectedShot(edit.games, edit.selection)!;
    expect(serve.hitter_id).toEqual(observed("a2"));
    expect(serve.contact_zone).toEqual(observed("backcourt"));
    // Shot 1's Observed hitter becomes the Server.
    expect(selectedRally(edit.games, edit.selection)!.server_id).toEqual(inferred("a2"));
    const other = switchHitterTeam(ctx(edit.games, edit.selection));
    expect(selectedShot(other.games, other.selection)!.hitter_id).toEqual(observed("b1"));
  });

  it("updates the inferred Error's Player and the position-derived Zone with the hitter", () => {
    const base = run([
      [100, markRallyStart],
      [120, (c) => addShot(c, snapshot)],
      [120, (c) => setError(c, "net")],
    ]);
    const cleared = setHitter(ctx(base.games, base.selection), null);
    expect(shotAt(cleared, 0)).toMatchObject({
      hitter_id: UNKNOWN,
      contact_zone: UNKNOWN,
      error: { kind: observed("net"), player_id: UNKNOWN },
    });

    for (const state of [base, cleared]) {
      const reassigned = setHitter(ctx(state.games, state.selection), "b2");
      expect(shotAt(reassigned, 0)).toMatchObject({
        hitter_id: observed("b2"),
        contact_zone: observed("frontcourt"),
        error: { kind: observed("net"), player_id: inferred("b2") },
      });
    }
  });

  it("keeps a hand-set Contact Zone and an Observed Error's Player when clearing the hitter", () => {
    const base = run([
      [100, markRallyStart],
      [120, (c) => addShot(c, snapshot)],
      [120, (c) => setContactZone(c, "midcourt")],
      [120, (c) => setError(c, "net")],
      [120, (c) => setErrorPlayer(c, "a1")],
    ]);
    const cleared = setHitter(ctx(base.games, base.selection), null);
    expect(shotAt(cleared, 0)).toMatchObject({
      hitter_id: UNKNOWN,
      contact_zone: observed("midcourt"),
      error: { kind: observed("net"), player_id: observed("a1") },
    });
  });

  it("keeps an inferred Body Hit attribution when clearing or replacing the hitter", () => {
    const base = run([
      [100, markRallyStart],
      [120, (c) => addShot(c, snapshot)],
      [120, (c) => setError(c, "body_hit")],
    ]);
    for (const hitter of [null, "a2"]) {
      const updated = setHitter(ctx(base.games, base.selection), hitter);
      expect(shotAt(updated, 0).error).toEqual({
        kind: observed("body_hit"),
        player_id: inferred("b1"),
      });
    }
  });

  it.each([
    ["erne", "Erne"],
    ["atp", "ATP"],
  ] as const)("clears %s to Unknown and toggles to Observed Yes or No", (flag, label) => {
    const base = run([
      [100, markRallyStart],
      [120, (c) => addShot(c, snapshot)],
      [120, (c) => setFlag(c, flag, true)],
    ]);
    expect(shotAt(base, 0)[flag]).toEqual(observed(true));

    const cleared = setFlag(ctx(base.games, base.selection), flag, null);
    expect(shotAt(cleared, 0)[flag]).toEqual(UNKNOWN);
    expect(cleared.message).toBe(`${label} Unknown`);

    const on = toggleFlag(ctx(cleared.games, cleared.selection), flag);
    expect(shotAt(on, 0)[flag]).toEqual(observed(true));
    const off = toggleFlag(ctx(on.games, on.selection), flag);
    expect(shotAt(off, 0)[flag]).toEqual(observed(false));
    expect(off.message).toBe(`${label} off`);
  });

  it("Observation Gaps make later Shot Numbers Unknown and shift the expected Team", () => {
    const edit = run([
      [100, markRallyStart],
      [120, (c) => addShot(c, null)],
      [120, (c) => toggleGap(c, "odd")],
      [300, (c) => addShot(c, null)],
    ]);
    const entries = selectedRally(edit.games, edit.selection)!.entries;
    expect(entries.map((e) => e.type)).toEqual(["shot", "gap", "shot"]);
    const after = shotAt(edit, 2);
    expect(after.shot_number).toEqual(UNKNOWN);
    // One missing Shot (odd): the same Team as Shot 1 hits next.
    expect(after.hitter_id.value).toBe("a1");

    // Same key removes, the other key flips.
    const onFirst = { ...edit.selection, entry: 0 };
    const flipped = toggleGap(ctx(edit.games, onFirst), "even");
    expect(selectedRally(flipped.games, flipped.selection)!.entries[1]).toEqual({
      type: "gap",
      missing: "even",
    });
    const removed = toggleGap(ctx(edit.games, onFirst), "odd");
    expect(selectedRally(removed.games, removed.selection)!.entries.map((e) => e.type)).toEqual([
      "shot",
      "shot",
    ]);
  });

  it("puts a leading gap before any Shot", () => {
    const edit = run([
      [100, markRallyStart],
      [100, (c) => toggleGap(c, "even")],
      [300, (c) => addShot(c, null)],
    ]);
    const entries = selectedRally(edit.games, edit.selection)!.entries;
    expect(entries[0]).toEqual({ type: "gap", missing: "even" });
    const shot = shotAt(edit, 1);
    expect(shot.shot_number).toEqual(UNKNOWN);
    expect(shot.hitter_id.value).toBe("a1");
  });

  it("Body Hit defaults to the opponent nearest the landing and repeats cycle opponents", () => {
    const base = run([
      [100, markRallyStart],
      [120, (c) => addShot(c, snapshot)],
      [120, (c) => setLanding(c, { x: -3, y: 6 })],
      [120, (c) => setError(c, "body_hit")],
    ]);
    const error = selectedShot(base.games, base.selection)!.error!;
    expect(error.kind).toEqual(observed("body_hit"));
    expect(error.player_id).toEqual(inferred("b2"));
    const cycled = setError(ctx(base.games, base.selection), "body_hit");
    expect(selectedShot(cycled.games, cycled.selection)!.error!.player_id).toEqual(observed("b1"));
    // The Error decides the winner: A, the Team that wasn't hit.
    expect(selectedRally(base.games, base.selection)!.winner_id).toEqual(inferred("A"));

    const cleared = setError(ctx(base.games, base.selection), null);
    expect(selectedShot(cleared.games, cleared.selection)!.error).toBeNull();
    expect(selectedRally(cleared.games, cleared.selection)!.winner_id).toEqual(UNKNOWN);
  });

  it("a winner from an Error goes with its Shot, but one entered by hand survives clearing it", () => {
    const base = run([
      [100, markRallyStart],
      [120, (c) => addShot(c, snapshot)],
      [120, (c) => setError(c, "net")],
    ]);
    expect(selectedRally(base.games, base.selection)!.winner_id).toEqual(inferred("B"));
    const deleted = deleteEntry(ctx(base.games, base.selection));
    expect(selectedRally(deleted.games, deleted.selection)!.winner_id).toEqual(UNKNOWN);

    const byHand = setRallyField(ctx(base.games, base.selection), {
      field: "winner_id",
      value: "A",
    });
    const cleared = setError(ctx(byHand.games, byHand.selection), null);
    expect(selectedRally(cleared.games, cleared.selection)!.winner_id).toEqual(observed("A"));
    expect(selectedRally(cleared.games, cleared.selection)!.winner_source).toBe("play");
  });

  it("clears Error attribution without clearing its kind", () => {
    const shot = run([
      [100, markRallyStart],
      [120, (c) => addShot(c, snapshot)],
    ]);
    const withoutError = setErrorPlayer(ctx(shot.games, shot.selection), null);
    expect(withoutError.games).toBe(shot.games);
    expect(withoutError.message).toBe("No Error to change");

    const withError = setError(ctx(shot.games, shot.selection), "net");
    const cleared = setErrorPlayer(ctx(withError.games, withError.selection), null);
    expect(selectedShot(cleared.games, cleared.selection)?.error).toEqual({
      kind: observed("net"),
      player_id: UNKNOWN,
    });
    expect(selectedRally(cleared.games, cleared.selection)?.winner_id).toEqual(UNKNOWN);
  });

  it("infers the Rally winner from the Player who committed Net Touch and keeps the attribution on repeat", () => {
    const base = run([
      [100, markRallyStart],
      [120, (c) => addShot(c, snapshot)],
      [120, (c) => setError(c, "net_touch")],
      [120, (c) => setErrorPlayer(c, "b2")],
    ]);
    expect(selectedShot(base.games, base.selection)?.hitter_id).toEqual(inferred("a1"));
    expect(selectedRally(base.games, base.selection)?.winner_id).toEqual(inferred("A"));
    expect(selectedRally(base.games, base.selection)?.winner_source).toBe("play");
    const repeated = setError(ctx(base.games, base.selection), "net_touch");
    expect(selectedShot(repeated.games, repeated.selection)?.error?.player_id).toEqual(
      observed("b2"),
    );
    expect(selectedRally(repeated.games, repeated.selection)?.winner_id).toEqual(inferred("A"));
  });

  it("Kitchen Fault defaults to the hitter and repeats cycle to the partner", () => {
    const base = run([
      [100, markRallyStart],
      [120, (c) => addShot(c, snapshot)],
      [120, (c) => setError(c, "kitchen_fault")],
    ]);
    expect(selectedShot(base.games, base.selection)!.error!.player_id).toEqual(inferred("a1"));
    const cycled = setError(ctx(base.games, base.selection), "kitchen_fault");
    expect(selectedShot(cycled.games, cycled.selection)!.error!.player_id).toEqual(observed("a2"));
  });

  it("dragging a dot edits only that Shot, and out of the Frontcourt isn't Settled", () => {
    const base = run([
      [100, markRallyStart],
      [120, (c) => addShot(c, snapshot)],
      [150, (c) => addShot(c, snapshot)],
    ]);
    const onFirst = { ...base.selection, entry: 0 };
    const moved = moveShotPosition(ctx(base.games, onFirst), "b2", { x: 1, y: 14 });
    const first = shotAt(moved, 0);
    expect(first.positions.b2).toEqual({
      position: observed({ x: 1, y: 14 }),
      settled: observed(false),
    });
    expect(shotAt(moved, 1).positions.b2).toEqual(snapshot.b2);
    // The hitter's Contact Zone follows their dot.
    const hitterMoved = moveShotPosition(ctx(base.games, onFirst), "a1", { x: 0, y: -8 });
    expect(shotAt(hitterMoved, 0).contact_zone).toEqual(observed("frontcourt"));
  });

  it("swapping teammates on the selected Shot swaps positions, hitter and Error", () => {
    const base = run([
      [100, markRallyStart],
      [120, (c) => addShot(c, snapshot)],
      [120, (c) => setError(c, "net")],
    ]);
    const swapped = swapShotTeammates(ctx(base.games, base.selection), "A");
    const shot = selectedShot(swapped.games, swapped.selection)!;
    expect(shot.positions.a1).toEqual(snapshot.a2);
    expect(shot.positions.a2).toEqual(snapshot.a1);
    expect(shot.hitter_id.value).toBe("a2");
    expect(shot.error!.player_id.value).toBe("a2");
  });

  it("moving a contact re-sorts the Shots and keeps the moved one selected", () => {
    const base = run([
      [100, markRallyStart],
      [120, (c) => addShot(c, null)],
      [150, (c) => addShot(c, null)],
    ]);
    const moved = moveContact(ctx(base.games, { ...base.selection, entry: 0 }), 0, 200);
    const frames = selectedRally(moved.games, moved.selection)!.entries.map((e) =>
      e.type === "shot" ? e.contact_frame.value : null,
    );
    expect(frames).toEqual([150, 200]);
    expect(moved.selection.entry).toBe(1);
    expect(moveContact(ctx(base.games, base.selection), 0, 150).message).toMatch(/already/);
  });

  it("keeps the bounce strictly between contacts, including when contacts change", () => {
    const base = run([
      [100, markRallyStart],
      [120, (c) => addShot(c, null)],
      [130, setBounceFrame],
      [150, (c) => addShot(c, null)],
      [200, markRallyEnd],
    ]);
    const first = { ...base.selection, entry: 0 };
    const second = { ...base.selection, entry: 1 };
    expect(setBounceFrame(ctx(base.games, first, 150)).message).toMatch(/before the next contact/);
    expect(setBounceFrame(ctx(base.games, second, 201)).message).toMatch(/ends at frame/);
    expect(moveContact(ctx(base.games, first), 0, 130).games).toBe(base.games);
    expect(moveContact(ctx(base.games, second), 1, 129).games).toBe(base.games);
    expect(addShot(ctx(base.games, first, 130), null).games).toBe(base.games);
    const hidden = cycleCertainty(ctx(base.games, first), "shot", "bounce_frame", new Map());
    const cleared = cycleCertainty(
      ctx(hidden.edit.games, first),
      "shot",
      "bounce_frame",
      hidden.stash,
    );
    const moved = moveContact(ctx(cleared.edit.games, first), 0, 135);
    const restore = cycleCertainty(ctx(moved.games, first), "shot", "bounce_frame", cleared.stash);
    expect(restore.edit.games).toBe(moved.games);
    expect(restore.edit.message).toMatch(/after contact/);
  });

  it("keeps an untimed contact in Shot order when the next Shot is added", () => {
    const base = run([
      [100, markRallyStart],
      [120, (c) => addShot(c, null)],
      [150, (c) => addShot(c, null)],
      [150, (c) => cycleCertainty(c, "shot", "contact_frame", new Map()).edit],
      [150, (c) => cycleCertainty(c, "shot", "contact_frame", new Map()).edit],
      [180, (c) => addShot(c, null)],
    ]);
    expect(shotAt(base, 0).contact_frame).toEqual(observed(120));
    expect(shotAt(base, 1).contact_frame).toEqual(UNKNOWN);
    expect(shotAt(base, 2).contact_frame).toEqual(observed(180));
  });

  it("refuses to restore a contact frame now occupied by another Shot", () => {
    const base = run([
      [100, markRallyStart],
      [120, (c) => addShot(c, null)],
      [120, (c) => cycleCertainty(c, "shot", "contact_frame", new Map()).edit],
    ]);
    const cleared = cycleCertainty(
      ctx(base.games, base.selection),
      "shot",
      "contact_frame",
      new Map(),
    );
    const next = addShot(ctx(cleared.edit.games, base.selection, 120), null);
    const restore = cycleCertainty(
      ctx(next.games, base.selection),
      "shot",
      "contact_frame",
      cleared.stash,
    );
    expect(restore.edit.games).toBe(next.games);
    expect(restore.edit.message).toMatch(/already a Shot/);
  });

  it("Backspace deletes the selected Shot", () => {
    const base = run([
      [100, markRallyStart],
      [120, (c) => addShot(c, null)],
      [150, (c) => addShot(c, null)],
    ]);
    const deleted = deleteEntry(ctx(base.games, base.selection));
    expect(selectedRally(deleted.games, deleted.selection)!.entries).toHaveLength(1);
    expect(deleted.selection.entry).toBe(0);
  });

  it("C cycles Observed → Inferred → Unknown and back, restoring the stashed value", () => {
    const base = run([
      [100, markRallyStart],
      [120, (c) => addShot(c, null)],
    ]);
    let state = { games: base.games, selection: base.selection };
    let stash: ReadonlyMap<string, unknown> = new Map();
    const step = () => {
      const result = cycleCertainty(ctx(state.games, state.selection), "shot", "erne", stash);
      state = result.edit;
      stash = result.stash;
      return selectedShot(state.games, state.selection)!.erne;
    };
    expect(step()).toEqual(inferred(false));
    expect(step()).toEqual(UNKNOWN);
    expect(step()).toEqual(observed(false));
    expect(stash.size).toBe(0);
  });
});

/** One Game with one Rally holding one Shot, for the `A` tests. */
function oneShotGames(facts: Partial<Rally>, shot: Partial<Shot> = {}): Game[] {
  return [
    {
      number: 1,
      start_frame: null,
      end_frame: null,
      rallies: [{ ...newRally(1, 100), ...facts, entries: [{ ...newShot(120), ...shot }] }],
    },
  ];
}

const rallyOf = (list: Game[]) => list[0]!.rallies[0]!;
const shotOf = (list: Game[]) => rallyOf(list).entries[0] as Shot;

describe("A accepts an Inferred value as Observed", () => {
  const score = { serving: 0, receiving: 0, server_number: 2 } as const;
  const rallySelection = { game: 0, rally: 0, entry: null };
  const shotSelection = { game: 0, rally: 0, entry: 0 };

  /** Accepts `field` and checks one undo step puts the Inferred fact back. */
  function acceptAndUndo(
    initial: Game[],
    tab: "shot" | "rally",
    field: Parameters<typeof acceptInferred>[2],
    read: (games: Game[]) => unknown,
  ) {
    const history = startHistory(initial);
    const selection = tab === "shot" ? shotSelection : rallySelection;
    const before = read(history.present);
    const edit = acceptInferred(ctx(history.present, selection), tab, field);
    expect(edit.games).not.toBe(history.present);
    expect(edit.message).toBe("Certainty: observed");
    const accepted = commit(history, edit.games);
    const undone = undo(accepted);
    expect(undone.present).toBe(initial);
    expect(read(undone.present)).toEqual(before);
    return read(accepted.present);
  }

  it.each<[Parameters<typeof acceptInferred>[2], Partial<Rally>, unknown]>([
    ["server_id", { server_id: inferred("a1") }, "a1"],
    ["returner_id", { returner_id: inferred("b1") }, "b1"],
    ["serving_team_id", { serving_team_id: inferred("A") }, "A"],
    ["score", { score: inferred(score) }, score],
  ])("makes an Inferred Rally %s Observed with the same value", (field, facts, value) => {
    const initial = oneShotGames(facts);
    expect(rallyOf(initial)[field as keyof Rally]).toEqual(inferred(value));
    const after = acceptAndUndo(initial, "rally", field, (g) => rallyOf(g)[field as keyof Rally]);
    expect(after).toEqual(observed(value));
  });

  it("makes an Inferred Shot field Observed with the same value", () => {
    const initial = oneShotGames({}, { hitter_id: inferred("a1") });
    expect(acceptAndUndo(initial, "shot", "hitter_id", (g) => shotOf(g).hitter_id)).toEqual(
      observed("a1"),
    );
  });

  it("makes an Inferred Error kind Observed, keeping its Player", () => {
    const initial = oneShotGames(
      {},
      { error: { kind: inferred("net"), player_id: observed("a1") } },
    );
    expect(acceptAndUndo(initial, "shot", "error", (g) => shotOf(g).error)).toEqual({
      kind: observed("net"),
      player_id: observed("a1"),
    });
  });

  it.each<{
    name: string;
    tab: "shot" | "rally";
    field: Parameters<typeof acceptInferred>[2];
    initial: Game[];
    selection?: Selection;
    message: string;
  }>([
    {
      name: "an Observed Server",
      tab: "rally",
      field: "server_id",
      initial: oneShotGames({ server_id: observed("a1") }),
      message: "Nothing to accept: the field is observed",
    },
    {
      name: "an Unknown Returner",
      tab: "rally",
      field: "returner_id",
      initial: oneShotGames({ returner_id: UNKNOWN }),
      message: "Nothing to accept: the field is unknown",
    },
    {
      name: "the Winner",
      tab: "rally",
      field: "winner_id",
      initial: oneShotGames({ winner_id: inferred("A"), winner_source: "play" }),
      message: "The winner is worked out from its sources",
    },
    {
      name: "the Status",
      tab: "rally",
      field: "status",
      initial: oneShotGames({}),
      message: "This field has no certainty",
    },
    {
      name: "an Observed Shot Class",
      tab: "shot",
      field: "shot_class",
      initial: oneShotGames({}, { shot_class: observed("soft") }),
      message: "Nothing to accept: the field is observed",
    },
    {
      name: "an Unknown Net Cord",
      tab: "shot",
      field: "net_cord",
      initial: oneShotGames({}, { net_cord: UNKNOWN }),
      message: "Nothing to accept: the field is unknown",
    },
    {
      name: "a Shot with no Error",
      tab: "shot",
      field: "error",
      initial: oneShotGames({}, { error: null }),
      message: "No Error on this Shot",
    },
    {
      name: "a Shot field with no Shot selected",
      tab: "shot",
      field: "hitter_id",
      initial: oneShotGames({}, { hitter_id: inferred("a1") }),
      selection: { game: 0, rally: 0, entry: null },
      message: "Select a Shot first",
    },
    {
      name: "a Rally field with no Rally selected",
      tab: "rally",
      field: "server_id",
      initial: oneShotGames({ server_id: inferred("a1") }),
      selection: { game: 0, rally: null, entry: null },
      message: "Select a Rally first",
    },
  ])("leaves $name as it is and says why", ({ tab, field, initial, selection, message }) => {
    const target = selection ?? (tab === "shot" ? shotSelection : rallySelection);
    const edit = acceptInferred(ctx(initial, target), tab, field);
    expect(edit.games).toBe(initial);
    expect(edit.message).toBe(message);
  });

  it("gives C the same reason when the field has no certainty", () => {
    const initial = oneShotGames({});
    const result = cycleCertainty(ctx(initial, rallySelection), "rally", "status", new Map());
    expect(result.edit.games).toBe(initial);
    expect(result.edit.message).toBe("This field has no certainty");
  });
});

function trackedPlayer(id: string, known: boolean) {
  return {
    player_id: id,
    position_x: known ? 1 : null,
    position_y: known ? -20 : null,
    position_certainty: known ? ("inferred" as const) : ("unknown" as const),
    zone: null,
    settled: known ? false : null,
    settled_certainty: known ? ("inferred" as const) : ("unknown" as const),
    image_x: null,
    image_y: null,
    bbox: null,
    anchor_kind: null,
  };
}

/** A tracked frame where only a1 is known (or nobody). */
function trackedFrame(known: boolean) {
  return {
    frame: 10,
    near_team_id: null,
    players: ["a1", "a2", "b1", "b2"].map((id) => trackedPlayer(id, known && id === "a1")),
    detections: [],
  };
}

describe("positionsFromTracking", () => {
  it("keeps Tracking's certainties, and gives nothing when Tracking knows nothing", async () => {
    const { positionsFromTracking } = await import("./rallyLog");
    const positions = positionsFromTracking(ROSTER, trackedFrame(true))!;
    expect(positions.a1).toEqual({
      position: inferred({ x: 1, y: -20 }),
      settled: inferred(false),
    });
    expect(positions.b2).toEqual({ position: UNKNOWN, settled: UNKNOWN });
    expect(positionsFromTracking(ROSTER, trackedFrame(false))).toBeNull();
    expect(positionsFromTracking(ROSTER, undefined)).toBeNull();
  });
});
