import type { Game, Rally, RallyStartField, Score, WinnerSource } from "../api/client";
import {
  adjustmentsOf,
  type Fact,
  inferred,
  isRosterTeam,
  known,
  numberShots,
  observed,
  observedValue,
  otherTeam,
  partnerOf,
  type Roster,
  shotsOf,
  teamOf,
  UNKNOWN,
} from "./rallyLog";
import { type ChallengeContext, failedChallengeCost, technicalFoulScore } from "./rulebooks";

/**
 * Side-out doubles (ADR 0002): what each Rally's score, Serving Team, Server and Returner should
 * be given the Rally before it, and who won each Rally. Pre-filled values are Inferred and never
 * overwrite Observed ones.
 *
 * Which Player stands in the right-hand court on an even score (`evenRight`) is learned from the
 * legal serving box, which is tracked across each service turn: right at 0-0-2 and at every side
 * out, flipping on every Point and when the second server takes over. Stacking only moves Players
 * after the serve and return, so this works whether or not a Team stacks.
 */

export type Box = "right" | "left";

export type SideoutOutcome = "point" | "second_server" | "side_out";

/** The exact next score, Serving Team, and legal serving box transition after one Rally. */
export interface SideoutStep {
  outcome: SideoutOutcome;
  score: Score;
  serving_team_id: string;
  box: "flip" | "right";
}

/** The four facts a Rally is pre-filled with. */
export interface Expected {
  score: Fact<Score>;
  serving_team_id: Fact<string>;
  server_id: Fact<string>;
  returner_id: Fact<string>;
}

const NOTHING: Expected = {
  score: UNKNOWN,
  serving_team_id: UNKNOWN,
  server_id: UNKNOWN,
  returner_id: UNKNOWN,
};

/** Rally 1 of any Game: the first Serving Team starts at 0-0-2. */
export const OPENING: Expected = {
  ...NOTHING,
  score: inferred({ serving: 0, receiving: 0, server_number: 2 }),
};

/** Whether a score is the legal Game-opening 0-0-2. */
export function isOpeningScore(score: Score): boolean {
  return score.serving === 0 && score.receiving === 0 && score.server_number === 2;
}

/** Whether two scores have the same serving, receiving, and server numbers. */
export function sameScore(a: Score, b: Score): boolean {
  return (
    a.serving === b.serving && a.receiving === b.receiving && a.server_number === b.server_number
  );
}

interface WalkState {
  /** Per Team, the Player in the right-hand court when the Team's score is even. */
  evenRight: Map<string, string>;
}

export function flipBox(box: Box): Box {
  return box === "right" ? "left" : "right";
}

/** Advances the legal serving box by one `SideoutStep` transition (`"right"` or `"flip"`). */
export function applyBoxStep(step: SideoutStep["box"], previous: Box | null): Box | null {
  if (step === "right") return "right";
  return previous === null ? null : flipBox(previous);
}

function inferredOrUnknown(value: string | null): Fact<string> {
  return value === null ? UNKNOWN : inferred(value);
}

/**
 * Symmetric score-parity / serving-box mapping (stacking-safe: depends only on score parity and
 * legal serving box). Passing a Team's even-score right-court Player returns who legally stands
 * in `box` at `teamScore`; passing the Player seen in `box` at `teamScore` returns who stands in
 * the right-hand court on an even score (the relation is its own inverse).
 */
export function boxParityPlayer(
  roster: Roster,
  playerId: string,
  teamScore: number,
  box: Box,
): string | null {
  return (box === "right") === (teamScore % 2 === 0) ? playerId : partnerOf(roster, playerId);
}

/** The outcome and next score after a Rally, given whether the Serving Team won it. */
export function scoreAfter(
  score: Score,
  servingTeamWon: boolean,
): { outcome: SideoutOutcome; score: Score } {
  if (servingTeamWon) return { outcome: "point", score: { ...score, serving: score.serving + 1 } };
  if (score.server_number === 1) {
    return { outcome: "second_server", score: { ...score, server_number: 2 } };
  }
  return {
    outcome: "side_out",
    score: { serving: score.receiving, receiving: score.serving, server_number: 1 },
  };
}

/** The single exact next `(score, serving_team_id, box)` under side-out doubles rules. */
export function nextSideoutState(
  roster: Roster,
  score: Score,
  servingTeamId: string,
  winnerId: string,
): SideoutStep {
  const next = scoreAfter(score, winnerId === servingTeamId);
  const sideOut = next.outcome === "side_out";
  return {
    ...next,
    serving_team_id: sideOut ? otherTeam(roster, servingTeamId) : servingTeamId,
    box: sideOut ? "right" : "flip",
  };
}

/** A Score called the Score picker offers, with the outcome of the Rally before that leads to it. */
export interface ScoreCandidate {
  outcome: SideoutOutcome | "opening";
  score: Score;
}

/**
 * The legal Scores called for a Rally given the Rally before it in the same Game (undefined for
 * Rally 1): the Game-opening 0-0-2, or the Point and the Second server or Side out that follow the
 * previous score. None when the previous score is Unknown or the previous Rally was Unseen.
 */
export function scoreCandidates(
  previous: Rally | undefined,
  roster?: Roster,
  between: readonly BetweenStep[] = [],
): ScoreCandidate[] {
  const opening: Score = { serving: 0, receiving: 0, server_number: 2 };
  if (previous === undefined) {
    if (between.length === 0) return [{ outcome: "opening", score: opening }];
    if (!roster) return [];
    // A pre-game Technical Foul's effect depends on which Team serves first.
    const scores = [roster.teamA, roster.teamB].map((team) =>
      scoreThrough(roster, opening, team, between),
    );
    return scores
      .filter((after) => after !== null)
      .map((after) => ({ outcome: "opening" as const, score: after.score }))
      .filter((c, i, all) => all.findIndex((o) => sameScore(o.score, c.score)) === i);
  }
  const score = previous.score.value;
  if (score === null || previous.start_frame === null) return [];
  const outcomes = [scoreAfter(score, true), scoreAfter(score, false)];
  if (between.length === 0) return outcomes;
  const serving = previous.serving_team_id.value;
  if (!roster || serving === null) return [];
  return outcomes.flatMap((outcome) => {
    const servingTeam = outcome.outcome === "side_out" ? otherTeam(roster, serving) : serving;
    const after = scoreThrough(roster, outcome.score, servingTeam, between);
    return after === null ? [] : [{ ...outcome, score: after.score }];
  });
}

/** Both legal successors from `(score, servingTeamId)` when the Rally's winner is Unknown. */
export function nextSideoutOutcomes(
  roster: Roster,
  score: Score,
  servingTeamId: string,
): [SideoutStep, SideoutStep] {
  return [
    nextSideoutState(roster, score, servingTeamId, servingTeamId),
    nextSideoutState(roster, score, servingTeamId, otherTeam(roster, servingTeamId)),
  ];
}

/** The Player on `team` legally in the right-hand court at `score`. */
function rightCourtPlayer(
  roster: Roster,
  state: WalkState,
  team: string,
  score: number,
): string | null {
  const even = state.evenRight.get(team);
  if (even === undefined) return null;
  return boxParityPlayer(roster, even, score, "right");
}

/** What Rally k + 1 should be, from Rally k, and the legal serving box for it. */
function transition(
  roster: Roster,
  state: WalkState,
  previous: Rally,
): { expected: Expected; box: SideoutStep["box"] | null } {
  const score = previous.score.value;
  const serving = previous.serving_team_id.value;
  const winner = previous.winner_id.value;
  if (score === null || serving === null || winner === null) {
    return { expected: NOTHING, box: null };
  }
  const step = nextSideoutState(roster, score, serving, winner);
  const server = previous.server_id.value;
  const returner = previous.returner_id.value;
  const partner = (id: string | null) => (id === null ? null : partnerOf(roster, id));
  if (step.outcome === "point") {
    return {
      expected: {
        score: inferred(step.score),
        serving_team_id: inferred(step.serving_team_id),
        server_id: inferredOrUnknown(server),
        returner_id: inferredOrUnknown(partner(returner)),
      },
      box: step.box,
    };
  }
  if (step.outcome === "second_server") {
    return {
      expected: {
        score: inferred(step.score),
        serving_team_id: inferred(step.serving_team_id),
        server_id: inferredOrUnknown(partner(server)),
        returner_id: inferredOrUnknown(partner(returner)),
      },
      box: step.box,
    };
  }
  // Side out: the Receiving Team serves from the right-hand court, Server 1.
  return {
    expected: {
      score: inferred(step.score),
      serving_team_id: inferred(step.serving_team_id),
      server_id: inferredOrUnknown(
        rightCourtPlayer(roster, state, step.serving_team_id, step.score.serving),
      ),
      returner_id: inferredOrUnknown(
        rightCourtPlayer(roster, state, serving, step.score.receiving),
      ),
    },
    box: step.box,
  };
}

/** The serving box when the transition doesn't say: from who serves and the even-score Player. */
function boxFromServer(state: WalkState, rally: Rally): Box | null {
  const score = rally.score.value;
  const serving = rally.serving_team_id.value;
  const server = rally.server_id.value;
  if (score === null || serving === null || server === null) return null;
  const even = state.evenRight.get(serving);
  if (even === undefined) return null;
  return (server === even) === (score.serving % 2 === 0) ? "right" : "left";
}

/** Learns who is in the right-hand court on an even score, from a Rally's Server and Returner. */
function learn(roster: Roster, state: WalkState, rally: Rally, box: Box | null): void {
  const score = rally.score.value;
  const serving = rally.serving_team_id.value;
  if (score === null || serving === null || box === null) return;
  const receiving = otherTeam(roster, serving);
  const server = rally.server_id.value;
  const returner = rally.returner_id.value;
  if (server !== null) {
    const even = boxParityPlayer(roster, server, score.serving, box);
    if (even !== null) state.evenRight.set(serving, even);
  }
  if (returner !== null) {
    const even = boxParityPlayer(roster, returner, score.receiving, box);
    if (even !== null) state.evenRight.set(receiving, even);
  }
}

function canInferStartField(rally: Rally, field: RallyStartField): boolean {
  return rally[field].certainty !== "observed" && !rally.cleared_start_fields?.includes(field);
}

/** Fills start facts unless they are Observed or the operator cleared them. */
function prefill(rally: Rally, expected: Expected): Rally {
  return {
    ...rally,
    score: rally.score.certainty === "observed" ? rally.score : expected.score,
    serving_team_id: canInferStartField(rally, "serving_team_id")
      ? expected.serving_team_id
      : rally.serving_team_id,
    server_id: canInferStartField(rally, "server_id") ? expected.server_id : rally.server_id,
    returner_id: canInferStartField(rally, "returner_id")
      ? expected.returner_id
      : rally.returner_id,
  };
}

/** Infer the Serving Team and Server from Shot 1 and Returner from Shot 2 if their hitters are Observed. */
function syncFromShots(roster: Roster, rally: Rally): Rally {
  let next = rally;
  for (const shot of shotsOf(rally)) {
    const number = shot.shot_number.value;
    const hitter = shot.hitter_id;
    if (hitter.certainty !== "observed" || hitter.value === null) continue;
    if (number === 1) {
      const team = teamOf(roster, hitter.value);
      if (canInferStartField(next, "server_id")) {
        next = { ...next, server_id: inferred(hitter.value) };
      }
      if (team !== null && canInferStartField(next, "serving_team_id")) {
        next = { ...next, serving_team_id: inferred(team) };
      }
    } else if (number === 2 && canInferStartField(next, "returner_id")) {
      next = { ...next, returner_id: inferred(hitter.value) };
    }
  }
  return next;
}

/** The winner seen in play: the Team opposite the Player whose Error ended the Rally. */
function playWinnerFromError(roster: Roster, rally: Rally): string | null {
  const last = shotsOf(rally).at(-1);
  const player = last?.error?.player_id.value;
  if (!player) return null;
  const team = teamOf(roster, player);
  return team === null ? null : otherTeam(roster, team);
}

export function refereeCallWinner(roster: Roster, rally: Rally): string | null {
  if (!known(rally.referee_call) || !known(rally.serving_team_id)) return null;
  const serving = rally.serving_team_id.value;
  if (!isRosterTeam(roster, serving)) return null;
  return rally.referee_call.value === "point" ? serving : otherTeam(roster, serving);
}

/**
 * The outcome that leads from a Rally's score to the next Rally's, and whether the Serving Team
 * won it. Null when the next score follows from no outcome.
 */
function outcomeFromScores(
  score: Score,
  nextScore: Score,
): { outcome: SideoutOutcome; servingWon: boolean } | null {
  for (const servingWon of [true, false]) {
    const next = scoreAfter(score, servingWon);
    if (sameScore(next.score, nextScore)) return { outcome: next.outcome, servingWon };
  }
  return null;
}

/**
 * The winner implied by the next Rally's Serve: who serves it, its score called, or its Server.
 * Only the next Rally's Observed facts count, to avoid circles.
 */
function nextServeWinner(
  roster: Roster,
  rally: Rally,
  next: Rally | undefined,
  between: readonly BetweenStep[],
): string | null {
  const serving = rally.serving_team_id.value;
  if (!next || serving === null) return null;
  if (between.length > 0) return winnerThroughSteps(roster, rally, next, between);
  const receiving = otherTeam(roster, serving);
  const nextServing = observedValue(next.serving_team_id);
  if (nextServing !== null && nextServing !== serving) return receiving;
  const score = rally.score.value;
  const nextScore = observedValue(next.score);
  const fromScore = score !== null && nextScore !== null && outcomeFromScores(score, nextScore);
  // A Side out hands the Serve over, so it can't follow an Observed unchanged Serving Team.
  if (fromScore && !(nextServing !== null && fromScore.outcome === "side_out")) {
    return fromScore.servingWon ? serving : receiving;
  }
  // Same Serving Team: a Point keeps the Server, a Second server hands over to the partner.
  if (nextServing === null) return null;
  const server = rally.server_id.value;
  const nextServer = observedValue(next.server_id);
  if (server !== null && nextServer !== null) {
    return nextServer === server ? serving : receiving;
  }
  return null;
}

/**
 * The winner implied by the next Rally's Observed score when something happened in between:
 * the one outcome that, carried through `between`, gives that score and Serving Team.
 */
function winnerThroughSteps(
  roster: Roster,
  rally: Rally,
  next: Rally,
  between: readonly BetweenStep[],
): string | null {
  const score = rally.score.value;
  const serving = rally.serving_team_id.value;
  const nextScore = observedValue(next.score);
  if (score === null || serving === null || nextScore === null) return null;
  const nextServing = observedValue(next.serving_team_id);
  const winners = [serving, otherTeam(roster, serving)].filter((winner) => {
    const step = nextSideoutState(roster, score, serving, winner);
    const after = scoreThrough(roster, step.score, step.serving_team_id, between);
    return (
      after !== null &&
      sameScore(after.score, nextScore) &&
      (nextServing === null || nextServing === after.serving_team_id)
    );
  });
  return winners.length === 1 ? winners[0]! : null;
}

/** A Winner in play entered by the operator. */
export function manualWinner(rally: Rally): string | null {
  return rally.manual_winner_id ?? null;
}

/**
 * Who won a Rally and how we know, highest priority first: Challenge, Referee Call, scoreboard,
 * next Serve, then play (a winner the operator set by hand, else one inferred from an Error).
 */
export function resolveWinner(
  roster: Roster,
  rally: Rally,
  next: Rally | undefined,
  between: readonly BetweenStep[] = [],
): { winner_id: Fact<string>; winner_source: WinnerSource | null } {
  const fromError = playWinnerFromError(roster, rally);
  const manual = manualWinner(rally);
  const fromCall = refereeCallWinner(roster, rally);
  const ruling = rally.challenge?.ruling.value ?? null;
  if (ruling !== null) {
    const base = fromCall ?? manual ?? fromError;
    if (base !== null) {
      return {
        winner_id: observed(ruling === "upheld" ? base : otherTeam(roster, base)),
        winner_source: "challenge",
      };
    }
  }
  if (fromCall !== null) return { winner_id: inferred(fromCall), winner_source: "referee_call" };
  if (known(rally.scoreboard_winner_id)) {
    return { winner_id: inferred(rally.scoreboard_winner_id.value), winner_source: "scoreboard" };
  }
  const fromNext = nextServeWinner(roster, rally, next, between);
  if (fromNext !== null) return { winner_id: inferred(fromNext), winner_source: "next_serve" };
  // Within play, a winner the operator entered outranks one worked out from an Error.
  if (manual !== null) return { winner_id: observed(manual), winner_source: "play" };
  if (fromError !== null) return { winner_id: inferred(fromError), winner_source: "play" };
  return { winner_id: UNKNOWN, winner_source: null };
}

/**
 * Something between two Rallies that changes the score or ends the Game (ADR 0018): a Technical
 * Foul or a failed Challenge's point penalty (both scored by the Rulebook's Technical Foul rule),
 * a Score Correction, or a Retirement or Forfeit.
 */
export type BetweenStep =
  | { type: "foul"; offender: string }
  | { type: "correction"; score: Score; serving_team_id: string }
  | { type: "end" };

/**
 * The challenging Team's allowances before the ruling on Rally `index`, as far as the Rally Log
 * can tell. A Team has one free Challenge per Game, used by its first failed Challenge; a
 * Technical Foul against it earlier in the Game is a prior Foul. Timeouts and warnings aren't
 * recorded, so a timeout is taken to be left and no warning to have been given.
 */
export function challengeContext(
  roster: Roster,
  game: Game,
  index: number,
  team: string,
): ChallengeContext {
  const failedBefore = game.rallies.slice(0, index).some((rally) => {
    const challenger = rally.challenge?.challenger_id.value ?? null;
    return (
      rally.challenge?.ruling.value === "upheld" &&
      challenger !== null &&
      teamOf(roster, challenger) === team
    );
  });
  const fouledBefore = adjustmentsOf(game).some(
    (adjustment) =>
      adjustment.kind === "technical_foul" &&
      adjustment.team_id === team &&
      adjustment.after_rally <= index,
  );
  return {
    free_challenge_available: !failedBefore,
    timeout_available: true,
    prior_warning: false,
    prior_mark_or_foul: fouledBefore,
  };
}

/**
 * The Team that loses a point penalty for a failed (upheld) Challenge on Rally `index`, or null
 * when the Challenge costs no point. An unconfirmed or unknown Rulebook cost counts as none.
 */
function failedChallengePenalty(roster: Roster, game: Game, index: number): string | null {
  const challenge = game.rallies[index]?.challenge;
  const challenger = challenge?.challenger_id.value ?? null;
  const policy = roster.rules?.failed_challenge ?? null;
  if (challenge?.ruling.value !== "upheld" || challenger === null || policy === null) return null;
  const team = teamOf(roster, challenger);
  if (team === null) return null;
  const cost = failedChallengeCost(policy, challengeContext(roster, game, index, team));
  return cost === "point_penalty" ? team : null;
}

/**
 * What happens between Rally `index - 1` and Rally `index` of a Game (`index` 0: before the
 * first Rally; `index` = the number of Rallies: after the last): the failed-Challenge cost of the
 * earlier Rally, then the Adjustments after it, in order.
 */
export function stepsBefore(roster: Roster, game: Game, index: number): BetweenStep[] {
  const steps: BetweenStep[] = [];
  const penalised = index > 0 ? failedChallengePenalty(roster, game, index - 1) : null;
  if (penalised !== null) steps.push({ type: "foul", offender: penalised });
  for (const adjustment of adjustmentsOf(game)) {
    if (adjustment.after_rally !== index) continue;
    if (adjustment.kind === "technical_foul") {
      steps.push({ type: "foul", offender: adjustment.team_id });
    } else if (adjustment.kind === "score_correction") {
      if (adjustment.score) {
        steps.push({
          type: "correction",
          score: adjustment.score,
          serving_team_id: adjustment.team_id,
        });
      }
    } else {
      steps.push({ type: "end" });
    }
  }
  return steps;
}

/**
 * The score and Serving Team after `steps`, from `score` with `servingTeamId` serving; null when
 * the Rulebook can't say or the Game ends. A Score Correction can establish an Unknown score.
 */
export function scoreThrough(
  roster: Roster,
  score: Score | null,
  servingTeamId: string,
  steps: readonly BetweenStep[],
): { score: Score; serving_team_id: string } | null {
  let state = score === null ? null : { score, serving_team_id: servingTeamId };
  for (const step of steps) {
    if (step.type === "end") return null;
    if (step.type === "correction") {
      state = { score: step.score, serving_team_id: step.serving_team_id };
      continue;
    }
    const effect = roster.rules?.technical_foul;
    state =
      effect && state
        ? {
            ...state,
            score: technicalFoulScore(effect, state.score, step.offender === state.serving_team_id),
          }
        : null;
  }
  return state;
}

/**
 * Applies `steps` to what the next Rally is expected to be, and to its legal serving box. A
 * score change that keeps the Server's turn keeps the Server; the Players of a Team whose score
 * changes parity swap sides, which moves the serving box or the Returner. `servingTeam` stands in
 * for the expected Serving Team when it is Unknown (before a Game's first Rally).
 */
function applySteps(
  roster: Roster,
  expected: Expected,
  box: Box | null,
  steps: readonly BetweenStep[],
  servingTeam: string | null,
): { expected: Expected; box: Box | null } {
  let next = expected;
  let nextBox = box;
  for (const step of steps) {
    if (step.type === "end") return { expected: NOTHING, box: null };
    const before = next.score.value;
    const serving = next.serving_team_id.value ?? servingTeam;
    if (step.type === "correction" && (before === null || serving === null)) {
      // A Score Correction states the whole score and Serving Team, so it re-anchors pre-fill
      // even after an Unknown score; who serves and returns stays Unknown.
      next = {
        score: inferred(step.score),
        serving_team_id: inferred(step.serving_team_id),
        server_id: UNKNOWN,
        returner_id: UNKNOWN,
      };
      nextBox = null;
      continue;
    }
    const after =
      before === null || serving === null ? null : scoreThrough(roster, before, serving, [step]);
    if (after === null || before === null) {
      next = { ...next, score: UNKNOWN, returner_id: UNKNOWN };
      nextBox = null;
      continue;
    }
    const sameTurn =
      after.serving_team_id === serving && after.score.server_number === before.server_number;
    if (!sameTurn) {
      next = {
        score: inferred(after.score),
        serving_team_id: inferred(after.serving_team_id),
        server_id: UNKNOWN,
        returner_id: UNKNOWN,
      };
      nextBox = null;
      continue;
    }
    const servingSwaps = (after.score.serving - before.serving) % 2 !== 0;
    const receivingSwaps = (after.score.receiving - before.receiving) % 2 !== 0;
    const returner = next.returner_id.value;
    const partner = returner === null ? null : partnerOf(roster, returner);
    next = {
      ...next,
      score: inferred(after.score),
      serving_team_id:
        next.serving_team_id.value === null ? next.serving_team_id : inferred(serving),
      returner_id: servingSwaps === receivingSwaps ? next.returner_id : inferredOrUnknown(partner),
    };
    if (servingSwaps && nextBox !== null) nextBox = flipBox(nextBox);
  }
  return { expected: next, box: nextBox };
}

/**
 * Brings a Game up to date after an edit: numbers Shots, syncs Server and Returner from Shots 1
 * and 2, resolves every winner, and pre-fills the Rallies after `fromIndex` (forward cascade) for
 * facts that are neither Observed nor explicitly cleared. Pass -1 to pre-fill all of them.
 */
export function normalizeGame(game: Game, roster: Roster, fromIndex: number): Game {
  const rallies = game.rallies.map(numberShots);
  const state: WalkState = { evenRight: new Map() };
  let box: Box | null = null;
  for (let i = 0; i < rallies.length; i++) {
    let rally = rallies[i]!;
    let expected = OPENING;
    let nextBox: Box | null = "right";
    if (i > 0) {
      const step = transition(roster, state, rallies[i - 1]!);
      expected = step.expected;
      nextBox = step.box === null ? null : applyBoxStep(step.box, box);
    }
    // Earlier Rallies are final by now, so a failed Challenge's cost on Rally i - 1 can be read.
    const steps = stepsBefore(roster, { ...game, rallies }, i);
    if (steps.length > 0) {
      ({ expected, box: nextBox } = applySteps(
        roster,
        expected,
        nextBox,
        steps,
        rally.serving_team_id.value,
      ));
    }
    if (i > fromIndex) rally = prefill(rally, expected);
    rally = syncFromShots(roster, rally);
    box = nextBox ?? boxFromServer(state, rally);
    learn(roster, state, rally, box);
    const after = stepsBefore(roster, { ...game, rallies }, i + 1);
    rally = { ...rally, ...resolveWinner(roster, rally, rallies[i + 1], after) };
    rallies[i] = rally;
  }
  return { ...game, rallies };
}
