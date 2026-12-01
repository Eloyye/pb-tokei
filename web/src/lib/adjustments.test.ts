import { describe, expect, it } from "vitest";
import type { Adjustment, Challenge, Game, Rally, RulebookRules, Score } from "../api/client";
import {
  type AnnotateContext,
  addAdjustment,
  deleteRally,
  editAdjustment,
  insertUnseenRally,
  markRallyStart,
  mergeIntoPreviousGame,
  NO_SELECTION,
  type Selection,
  splitRally,
} from "./annotate";
import { nestRallies, newGame } from "./games";
import { adjustmentsOf, newRally, newShot, observed, type Roster } from "./rallyLog";
import {
  type BetweenStep,
  normalizeGame,
  resolveWinner,
  scoreCandidates,
  scoreThrough,
  stepsBefore,
} from "./sideout";
import { ROSTER } from "./testRoster";

const PPA_2025: RulebookRules = {
  service_let: true,
  technical_foul: "deduct_point_or_award_at_zero",
  failed_challenge: "ppa_2025",
};
const MLP_2025: RulebookRules = {
  service_let: true,
  technical_foul: "award_opponent_point",
  failed_challenge: "mlp_2025",
};
const PPA_2026: RulebookRules = {
  service_let: true,
  technical_foul: "award_opponent_point",
  failed_challenge: "upa",
};

const rules = (r: RulebookRules | null): Roster => ({ ...ROSTER, rules: r });

const score = (serving: number, receiving: number, server_number: 1 | 2): Score => ({
  serving,
  receiving,
  server_number,
});

function rally(number: number, fields: Partial<Rally> = {}): Rally {
  return { ...newRally(number, number * 1000), end_frame: number * 1000 + 500, ...fields };
}

function adjustment(fields: Partial<Adjustment> & Pick<Adjustment, "kind">): Adjustment {
  return {
    team_id: "A",
    player_id: null,
    after_rally: 1,
    frame: null,
    score: null,
    ...fields,
  };
}

/** Rally 1: A serves at 0-0-2 (a1 to b1) and wins the Point. */
function opening(): Rally {
  return rally(1, {
    serving_team_id: observed("A"),
    server_id: observed("a1"),
    returner_id: observed("b1"),
    referee_call: observed("point"),
  });
}

function game(rallies: Rally[], adjustments: Adjustment[] = []): Game {
  return { number: 1, start_frame: null, end_frame: null, rallies, adjustments };
}

const facts = (r: Rally) => ({
  score: r.score.value,
  serving: r.serving_team_id.value,
  server: r.server_id.value,
  returner: r.returner_id.value,
});

function upheldBy(player: string): Challenge {
  return {
    challenger_id: observed(player),
    original_call: observed("out"),
    ruling: observed("upheld"),
  };
}

describe("scoreThrough", () => {
  const original = score(1, 0, 2);
  const corrected = { score: score(4, 2, 1), serving_team_id: "B" };
  const correction: BetweenStep = { type: "correction", ...corrected };
  const foul: BetweenStep = { type: "foul", offender: "A" };

  it("uses a Score Correction to establish the score and Serving Team after an Unknown score", () => {
    expect(scoreThrough(rules(PPA_2026), null, "A", [correction])).toEqual(corrected);
    expect(scoreThrough(rules(PPA_2026), null, "A", [foul])).toBeNull();
  });

  it("uses a Score Correction after a Technical Foul whose effect is Unknown", () => {
    expect(scoreThrough(rules(null), original, "A", [foul, correction])).toEqual(corrected);
  });

  it("has no score after a terminal Adjustment even when a Score Correction follows it", () => {
    expect(scoreThrough(rules(PPA_2026), original, "A", [{ type: "end" }, correction])).toBeNull();
  });
});

describe("side-out pre-fill across Adjustments", () => {
  it("applies a Technical Foul that awards the opponents a point (PPA 2026)", () => {
    const g = game([opening(), rally(2)], [adjustment({ kind: "technical_foul", team_id: "B" })]);
    const [, r2] = normalizeGame(g, rules(PPA_2026), -1).rallies;
    // 1-0-2 after the Point, then B's foul gives A a point: a1 stays the Server but moves to
    // the left-hand court at 2, so b1 (right-hand court at 0) returns again.
    expect(facts(r2!)).toEqual({
      score: score(2, 0, 2),
      serving: "A",
      server: "a1",
      returner: "b1",
    });
  });

  it("applies a Technical Foul that deducts a point (PPA 2025)", () => {
    const g = game([opening(), rally(2)], [adjustment({ kind: "technical_foul", team_id: "A" })]);
    const [, r2] = normalizeGame(g, rules(PPA_2025), -1).rallies;
    expect(facts(r2!)).toEqual({
      score: score(0, 0, 2),
      serving: "A",
      server: "a1",
      returner: "b1",
    });
    // Without the foul, the Point leaves 1-0-2 with b2 returning.
    const [, plain] = normalizeGame(game([opening(), rally(2)]), rules(PPA_2025), -1).rallies;
    expect(facts(plain!)).toEqual({
      score: score(1, 0, 2),
      serving: "A",
      server: "a1",
      returner: "b2",
    });
  });

  it("applies a pre-game Technical Foul using who serves Rally 1", () => {
    const g = game(
      [rally(1, { serving_team_id: observed("A"), server_id: observed("a1") }), rally(2)],
      [adjustment({ kind: "technical_foul", team_id: "B", after_rally: 0 })],
    );
    const [r1] = normalizeGame(g, rules(PPA_2026), -1).rallies;
    expect(r1!.score.value).toEqual(score(1, 0, 2));
  });

  it("leaves the score Unknown when the Rulebook isn't known", () => {
    const g = game([opening(), rally(2)], [adjustment({ kind: "technical_foul", team_id: "B" })]);
    const [, r2] = normalizeGame(g, rules(null), -1).rallies;
    expect(r2!.score.value).toBeNull();
    expect(r2!.serving_team_id.value).toBe("A");
  });

  it("takes a Score Correction's score and Serving Team", () => {
    const sameTurn = game(
      [opening(), rally(2)],
      [adjustment({ kind: "score_correction", team_id: "A", score: score(3, 0, 2) })],
    );
    const [, kept] = normalizeGame(sameTurn, rules(PPA_2026), -1).rallies;
    // Same Server's turn: a1 keeps serving, from the left at 3, so b2 returns.
    expect(facts(kept!)).toEqual({
      score: score(3, 0, 2),
      serving: "A",
      server: "a1",
      returner: "b2",
    });

    const handedOver = game(
      [opening(), rally(2)],
      [adjustment({ kind: "score_correction", team_id: "B", score: score(5, 3, 1) })],
    );
    const [, corrected] = normalizeGame(handedOver, rules(PPA_2026), -1).rallies;
    expect(facts(corrected!)).toEqual({
      score: score(5, 3, 1),
      serving: "B",
      server: null,
      returner: null,
    });
  });

  it("pre-fills a Score Correction even after an Unknown score", () => {
    const g = game(
      [rally(1), rally(2)],
      [adjustment({ kind: "score_correction", team_id: "A", score: score(5, 3, 1) })],
    );
    const [, r2] = normalizeGame(g, rules(PPA_2026), -1).rallies;
    expect(facts(r2!)).toEqual({
      score: score(5, 3, 1),
      serving: "A",
      server: null,
      returner: null,
    });
  });

  it("expects no Rally after a Retirement", () => {
    const g = game([opening(), rally(2)], [adjustment({ kind: "retirement", team_id: "B" })]);
    const [, r2] = normalizeGame(g, rules(PPA_2026), -1).rallies;
    expect(facts(r2!)).toEqual({ score: null, serving: null, server: null, returner: null });
  });

  it("charges a point only for a failed Challenge the Rulebook penalises", () => {
    // B challenges and loses Rally 1 twice in a row (Rallies 1 and 2): A wins both Points.
    const challenged = (number: number, fields: Partial<Rally> = {}) =>
      rally(number, { referee_call: observed("point"), challenge: upheldBy("b1"), ...fields });
    const g = game([
      challenged(1, { serving_team_id: observed("A"), server_id: observed("a1") }),
      challenged(2),
      rally(3),
    ]);
    // MLP 2025: B's first failed Challenge is free; the second costs a point, which the Technical
    // Foul rule awards to A.
    const [, m2, m3] = normalizeGame(g, rules(MLP_2025), -1).rallies;
    expect(m2!.score.value).toEqual(score(1, 0, 2));
    expect(m3!.score.value).toEqual(score(3, 0, 2));
    // PPA 2025 needs a prior warning, which isn't recorded: no cost.
    const [, , p3] = normalizeGame(g, rules(PPA_2025), -1).rallies;
    expect(p3!.score.value).toEqual(score(2, 0, 2));
    // PPA 2026 spends a timeout instead: no cost to the score.
    const [, , u3] = normalizeGame(g, rules(PPA_2026), -1).rallies;
    expect(u3!.score.value).toEqual(score(2, 0, 2));
  });

  it("infers a Rally's winner from the next Observed score through an Adjustment", () => {
    const r1 = rally(1, {
      score: observed(score(4, 2, 1)),
      serving_team_id: observed("A"),
      start_frame: 1000,
    });
    // B's Technical Foul gives A a point; the next score is 6-2-1, so A won the Rally (5-2-1).
    const next = rally(2, { score: observed(score(6, 2, 1)) });
    const g = game([r1, next], [adjustment({ kind: "technical_foul", team_id: "B" })]);
    const roster = rules(PPA_2026);
    const resolved = resolveWinner(roster, r1, next, stepsBefore(roster, g, 1));
    expect(resolved).toEqual({
      winner_id: { value: "A", certainty: "inferred" },
      winner_source: "next_serve",
    });
  });

  it("offers Score candidates carried through the Adjustments", () => {
    const previous = rally(1, { score: observed(score(4, 2, 1)), serving_team_id: observed("A") });
    const g = game([previous, rally(2)], [adjustment({ kind: "technical_foul", team_id: "B" })]);
    const roster = rules(PPA_2026);
    const candidates = scoreCandidates(previous, roster, stepsBefore(roster, g, 1));
    expect(candidates).toEqual([
      { outcome: "point", score: score(6, 2, 1) },
      // Second server: B (receiving) commits the foul, so A gains a point.
      { outcome: "second_server", score: score(5, 2, 2) },
    ]);
  });
});

function ctx(games: Game[], selection: Selection = NO_SELECTION, frame = 0): AnnotateContext {
  return { games, selection, roster: rules(PPA_2026), frame, lastFrame: 99999 };
}

const afters = (g: Game) => adjustmentsOf(g).map((a) => [a.kind, a.after_rally]);

const followed = (g: Game) =>
  adjustmentsOf(g).map((a) => [
    a.team_id,
    a.after_rally,
    g.rallies[a.after_rally - 1]!.start_frame,
  ]);

const remark = (games: Game[], index: number, frame: number) =>
  markRallyStart(ctx(games, { game: 0, rally: index, entry: null }, frame)).games[0]!;

describe("Adjustment edits", () => {
  it("adds, edits and deletes an Adjustment in one step each, re-pre-filling what follows", () => {
    const games = [normalizeGame(game([opening(), rally(2)]), rules(PPA_2026), -1)];
    const added = addAdjustment(ctx(games), 0, 1);
    expect(adjustmentsOf(added.games[0]!)).toEqual([
      adjustment({ kind: "technical_foul", team_id: "A" }),
    ]);
    // A's own foul under PPA 2026 gives B a point.
    expect(added.games[0]!.rallies[1]!.score.value).toEqual(score(1, 1, 2));

    const corrected = editAdjustment(ctx(added.games), 0, 0, { kind: "score_correction" });
    const [correction] = adjustmentsOf(corrected.games[0]!);
    // A Score Correction starts from the next Rally's score.
    expect(correction!.score).toEqual(score(1, 1, 2));
    const fixed = editAdjustment(ctx(corrected.games), 0, 0, { score: score(7, 3, 1) });
    expect(fixed.games[0]!.rallies[1]!.score.value).toEqual(score(7, 3, 1));

    const retired = editAdjustment(ctx(fixed.games), 0, 0, { kind: "retirement" });
    expect(adjustmentsOf(retired.games[0]!)[0]!.score).toBeNull();

    const withPlayer = editAdjustment(ctx(retired.games), 0, 0, { player_id: "a2" });
    const otherTeam = editAdjustment(ctx(withPlayer.games), 0, 0, { team_id: "B" });
    expect(adjustmentsOf(otherTeam.games[0]!)[0]).toMatchObject({ team_id: "B", player_id: null });

    const deleted = editAdjustment(ctx(otherTeam.games), 0, 0, null);
    expect(adjustmentsOf(deleted.games[0]!)).toEqual([]);
    expect(deleted.games[0]!.rallies[1]!.score.value).toEqual(score(1, 0, 2));
  });

  it("starts a Score Correction after the last Rally from the score that Rally leads to", () => {
    const games = [normalizeGame(game([opening()]), rules(PPA_2026), -1)];
    const added = addAdjustment(ctx(games), 0, 1);
    const corrected = editAdjustment(ctx(added.games), 0, 0, { kind: "score_correction" });
    // A won Rally 1's Point at 0-0-2.
    expect(adjustmentsOf(corrected.games[0]!)[0]!.score).toEqual(score(1, 0, 2));
  });

  it("adds to an empty Game before its first Rally", () => {
    const edit = addAdjustment(ctx([newGame(1, null)]), 0, 0);
    expect(adjustmentsOf(edit.games[0]!)).toEqual([
      adjustment({ kind: "technical_foul", team_id: "A", after_rally: 0 }),
    ]);
  });

  it("keeps each Adjustment after the same Rally as Rallies are added, split and deleted", () => {
    const base = game(
      [rally(1), rally(2), rally(3)],
      [
        adjustment({ kind: "forfeit", after_rally: 0 }),
        adjustment({ kind: "technical_foul", after_rally: 1 }),
        adjustment({ kind: "retirement", after_rally: 3 }),
      ],
    );

    // Inserting an Unseen Rally after Rally 1 puts it after the foul, which still follows Rally 1.
    const inserted = insertUnseenRally(ctx([base], { game: 0, rally: 0, entry: null }));
    expect(afters(inserted.games[0]!)).toEqual([
      ["forfeit", 0],
      ["technical_foul", 1],
      ["retirement", 4],
    ]);

    // Splitting Rally 1 leaves the foul after its second part.
    const shots = [
      { ...newShot(1100), hitter_id: observed("a1") },
      { ...newShot(1300), hitter_id: observed("b1") },
    ];
    const withShots = game(
      [rally(1, { entries: shots }), rally(2), rally(3)],
      adjustmentsOf(base).slice(),
    );
    const split = splitRally(ctx([withShots], { game: 0, rally: 0, entry: null }, 1200));
    expect(afters(split.games[0]!)).toEqual([
      ["forfeit", 0],
      ["technical_foul", 2],
      ["retirement", 4],
    ]);

    // Deleting Rally 1 moves the foul to before the first Rally; the rest move up.
    const deleted = deleteRally(ctx([base], { game: 0, rally: 0, entry: null }));
    expect(afters(deleted.games[0]!)).toEqual([
      ["forfeit", 0],
      ["technical_foul", 0],
      ["retirement", 2],
    ]);
  });

  it("keeps each Adjustment after the same Rally when a re-marked start moves it", () => {
    const each = [1, 2, 3, 4].map((n) =>
      adjustment({ kind: "technical_foul", team_id: n % 2 ? "A" : "B", after_rally: n }),
    );
    const rallies = [rally(1), rally(2), rally(3), rally(4)];

    // Rally 3 now starts before Rally 2: its Adjustment moves up with it.
    const earlier = remark([game(rallies, each)], 2, 1700);
    expect(earlier.rallies.map((r) => r.start_frame)).toEqual([1000, 1700, 2000, 4000]);
    expect(followed(earlier)).toEqual([
      ["A", 1, 1000],
      ["A", 2, 1700],
      ["B", 3, 2000],
      ["B", 4, 4000],
    ]);

    // Mirror: an open-ended Rally 1 starts after Rally 2.
    const open = [rally(1, { end_frame: null }), ...rallies.slice(1)];
    const later = remark([game(open, each)], 0, 2700);
    expect(later.rallies.map((r) => r.start_frame)).toEqual([2000, 2700, 3000, 4000]);
    expect(followed(later)).toEqual([
      ["B", 1, 2000],
      ["A", 2, 2700],
      ["A", 3, 3000],
      ["B", 4, 4000],
    ]);

    // A start that keeps the Rally in place changes nothing.
    const inPlace = remark([game(rallies, each)], 1, 1900);
    expect(adjustmentsOf(inPlace)).toEqual(each);
  });

  it("keeps Adjustments after their Rally when Games merge", () => {
    const first = game(
      [rally(1), rally(2)],
      [adjustment({ kind: "technical_foul", after_rally: 2 })],
    );
    const second = {
      ...game(
        [rally(1, { start_frame: 3000, end_frame: 3500 })],
        [adjustment({ kind: "forfeit", after_rally: 0 })],
      ),
      number: 2,
    };
    const merged = mergeIntoPreviousGame(ctx([first, second]), 1);
    expect(adjustmentsOf(merged.games[0]!).map((a) => [a.kind, a.after_rally])).toEqual([
      ["technical_foul", 2],
      ["forfeit", 2],
    ]);
  });

  it("keeps Adjustments after the same Rally when Rallies re-nest across Games", () => {
    const tf = adjustment({ kind: "technical_foul", after_rally: 2 });
    const correction = adjustment({
      kind: "score_correction",
      after_rally: 1,
      score: score(1, 0, 1),
    });
    const pregame = adjustment({ kind: "forfeit", team_id: "B", after_rally: 0 });
    const games: Game[] = [
      {
        ...newGame(1, { start_frame: 0, end_frame: 1999 }, [
          { ...newRally(1, 100), end_frame: 200 },
          // Rally 2 lies in Game 2's span and takes the Technical Foul with it.
          { ...newRally(2, 2100), end_frame: 2200 },
        ]),
        adjustments: [correction, tf],
      },
      {
        ...newGame(2, { start_frame: 2000, end_frame: 3999 }, [
          { ...newRally(1, 2500), end_frame: 2600 },
        ]),
        adjustments: [pregame],
      },
    ];
    const { games: nested } = nestRallies(games, rules(PPA_2026), NO_SELECTION);
    expect(nested[0]!.rallies.map((r) => r.start_frame)).toEqual([100]);
    expect(adjustmentsOf(nested[0]!)).toEqual([correction]);
    expect(nested[1]!.rallies.map((r) => r.start_frame)).toEqual([2100, 2500]);
    expect(adjustmentsOf(nested[1]!)).toEqual([pregame, { ...tf, after_rally: 1 }]);
  });

  it("treats an Adjustment past the last Rally as after the last when re-nesting", () => {
    const past = adjustment({ kind: "retirement", after_rally: 5 });
    const games: Game[] = [
      {
        ...newGame(1, { start_frame: 0, end_frame: 1999 }, [
          { ...newRally(1, 100), end_frame: 200 },
          { ...newRally(2, 2100), end_frame: 2200 },
        ]),
        adjustments: [past],
      },
      newGame(2, { start_frame: 2000, end_frame: 3999 }),
    ];
    const { games: nested } = nestRallies(games, rules(PPA_2026), NO_SELECTION);
    expect(adjustmentsOf(nested[0]!)).toEqual([]);
    expect(adjustmentsOf(nested[1]!)).toEqual([{ ...past, after_rally: 1 }]);
  });
});
