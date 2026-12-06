import type { Game, Rally, Score, Shot } from "../api/client";
import {
  ADJUSTMENT_KIND_LABELS,
  RALLY_FIELDS,
  REFEREE_CALL_LABELS,
  type RallyField,
  type Selection,
  SHOT_FIELDS,
  type ShotField,
} from "./annotate";
import { boundsOf, gameHoldingRally, rallySpan } from "./games";
import {
  adjustmentsOf,
  isGap,
  isRosterTeam,
  isShot,
  known,
  letsOf,
  otherTeam,
  partnerOf,
  playerName,
  type Roster,
  teamOf,
  teamPlayers,
} from "./rallyLog";
import {
  applyBoxStep,
  type BetweenStep,
  type Box,
  boxParityPlayer,
  isOpeningScore,
  nextSideoutOutcomes,
  nextSideoutState,
  OPENING,
  refereeCallWinner,
  type SideoutOutcome,
  sameScore,
  scoreThrough,
  stepsBefore,
} from "./sideout";

/**
 * Live, non-blocking rule checks during annotation (#13; ADR 0003). Purely computed from the
 * Match's Games and Roster. An operator can flag a result as a false positive.
 * Checks never block saves, Mark Done, or navigation.
 */

/** Distance from the net to the non-volley zone (kitchen) line, in feet. */
export const KITCHEN_LINE_Y_FT = 7.0;
/** Distance from the centreline to each sideline, in feet. */
export const KITCHEN_SIDELINE_X_FT = 10.0;
/** Tolerance band inside the kitchen line, aligned with calibration.py's ERROR_WARNING_FT. */
export const KITCHEN_TOLERANCE_FT = 0.5;
/** Closer to the net than this inside the sidelines is a definite kitchen volley (Red). */
export const KITCHEN_STRICT_Y_FT = KITCHEN_LINE_Y_FT - KITCHEN_TOLERANCE_FT;

export type RuleSeverity = "red" | "amber";
type RuleIssueTone = RuleSeverity | "false-positive";

export type RuleIssueCode =
  | "team_alternation"
  | "serve_hitter_mismatch"
  | "return_hitter_mismatch"
  | "two_bounce_rule"
  | "kitchen_volley"
  | "kitchen_line_volley"
  | "non_final_error"
  | "error_winner_mismatch"
  | "missing_landing"
  | "serve_should_be_let"
  | "service_let_not_allowed"
  | "service_fault_shot_number"
  | "two_bounce_shot_number"
  | "after_match_end"
  | "match_end_position"
  | "negative_score"
  | "server_wrong_team"
  | "returner_wrong_team"
  | "referee_call_server_number_mismatch"
  | "official_scoreboard_mismatch"
  | "winner_official_mismatch"
  | "winner_scoreboard_mismatch"
  | "game_opening_score"
  | "score_sequence"
  | "serving_team_sequence"
  | "server_turn_sequence"
  | "returner_turn_sequence"
  | "server_parity"
  | "returner_parity"
  | "score_backwards"
  | "score_jump"
  | "rally_straddles_game"
  | "rally_outside_games"
  | "game_without_bounds";

export type ShotIssueField = Extract<
  ShotField,
  "hitter_id" | "contact_kind" | "landing" | "error" | "net_cord"
>;
export type RallyIssueField = Extract<
  RallyField,
  | "frames"
  | "score"
  | "serving_team_id"
  | "server_id"
  | "returner_id"
  | "referee_call"
  | "lets"
  | "winner_id"
>;
interface RuleIssueBase {
  /** Deterministic key built from the issue's location and code. */
  id: string;
  code: RuleIssueCode;
  severity: RuleSeverity;
  gameIndex: number;
  gameNumber: number;
  /** Concise human-readable explanation using GLOSSARY.md vocabulary and Player/Team names. */
  message: string;
  falsePositive?: { note?: string | null };
}

interface InspectorIssue extends RuleIssueBase {
  rallyIndex: number;
  rallyNumber: number;
  /** Index into `rally.entries` for Shot-level issues, or `null` for Rally-level issues. */
  entryIndex: number | null;
  /** `shot.contact_frame.value` for Shot-level issues, or `null`. */
  shotFrame: number | null;
  /** Target Inspector row key on the Shot or Rally tab. */
  field: ShotIssueField | RallyIssueField;
}

export interface AdjustmentIssue extends RuleIssueBase {
  field: "adjustment";
  adjustmentIndex: number;
  /** The preceding Rally's index and number, or -1 and 0 before the Game's first Rally. */
  rallyIndex: number;
  rallyNumber: number;
  entryIndex: null;
  shotFrame: null;
}

export type RuleIssue = InspectorIssue | AdjustmentIssue;

export function ruleIssueTone(issue: RuleIssue): RuleIssueTone {
  return issue.falsePositive ? "false-positive" : issue.severity;
}

export function ruleIssueTooltip(issue: RuleIssue): string {
  if (!issue.falsePositive) return issue.message;
  const note = issue.falsePositive.note;
  return `${issue.message} · false positive${note ? ` · ${note}` : ""}`;
}

export function isAdjustmentIssue(issue: RuleIssue): issue is AdjustmentIssue {
  return issue.field === "adjustment";
}

export function adjustmentRallySelection(issue: AdjustmentIssue): Selection {
  return {
    game: issue.gameIndex,
    rally: issue.rallyIndex < 0 ? null : issue.rallyIndex,
    entry: null,
  };
}

export interface IssueCounts {
  red: number;
  amber: number;
}

export interface TimelineShotMarker {
  key: string;
  gameIndex: number;
  rallyIndex: number;
  entryIndex: number;
  gameNumber: number;
  rallyNumber: number;
  shotFrame: number;
  severity: RuleIssueTone;
  primaryIssue: RuleIssue;
  issues: RuleIssue[];
  tooltip: string;
}

export interface TimelineRallyMarker {
  key: string;
  gameIndex: number;
  rallyIndex: number;
  gameNumber: number;
  rallyNumber: number;
  startFrame: number;
  endFrame: number;
  severity: RuleIssueTone;
  primaryIssue: RuleIssue;
  issues: RuleIssue[];
  tooltip: string;
}

interface TimelineAdjustmentMarker {
  frame: number;
  issue: AdjustmentIssue;
}

const OUTCOME_LABELS: Record<SideoutOutcome, string> = {
  point: "Point",
  second_server: "Second server",
  side_out: "Side out",
};

function knownTeam(
  roster: Roster,
  fact: { value: string | null; certainty: string },
): string | null {
  if (fact.value === null || fact.certainty === "unknown") return null;
  return isRosterTeam(roster, fact.value) ? fact.value : null;
}

function validScore(rally: Rally): Score | null {
  if (!known(rally.score)) return null;
  const score = rally.score.value;
  return score.serving >= 0 && score.receiving >= 0 ? score : null;
}

function formatScoreValue(score: Score): string {
  return `${score.serving}-${score.receiving}-${score.server_number}`;
}

function teamName(roster: Roster, teamId: string): string {
  const names = teamPlayers(roster, teamId)
    .map((p) => p.name.trim().split(/\s+/).at(-1) ?? p.name)
    .filter((n) => n.length > 0);
  if (names.length > 0) return names.join(" / ");
  return teamId === roster.teamA ? "Team A" : "Team B";
}

function shotLabel(shot: Shot): string {
  return known(shot.shot_number) ? String(shot.shot_number.value) : "?";
}

function isOverturnedChallenge(rally: Rally): boolean {
  return (
    rally.challenge !== null &&
    known(rally.challenge.ruling) &&
    rally.challenge.ruling.value === "overturned"
  );
}

function lastEntryErrorWinner(roster: Roster, rally: Rally): string | null {
  const last = rally.entries.at(-1);
  if (!isShot(last) || last.error === null || !known(last.error.player_id)) return null;
  const team = teamOf(roster, last.error.player_id.value);
  return team === null ? null : otherTeam(roster, team);
}

function makeIssue(
  gameIndex: number,
  rallyIndex: number,
  gameNumber: number,
  rallyNumber: number,
  entryIndex: number | null,
  shotFrame: number | null,
  code: RuleIssueCode,
  severity: RuleSeverity,
  field: InspectorIssue["field"],
  message: string,
): InspectorIssue {
  return {
    id: `${gameNumber}:${rallyNumber}:${entryIndex ?? "rally"}:${code}:${field}`,
    code,
    severity,
    gameIndex,
    rallyIndex,
    gameNumber,
    rallyNumber,
    entryIndex,
    shotFrame,
    field,
    message,
  };
}

function fieldRank(issue: RuleIssue): number {
  return issue.entryIndex === null
    ? RALLY_FIELDS.indexOf(issue.field as RallyField)
    : SHOT_FIELDS.indexOf(issue.field as ShotField);
}

function issueEntryRank(issue: RuleIssue): number {
  return isAdjustmentIssue(issue) ? Number.POSITIVE_INFINITY : (issue.entryIndex ?? -1);
}

function compareIssues(a: RuleIssue, b: RuleIssue): number {
  if (a.gameNumber !== b.gameNumber) return a.gameNumber - b.gameNumber;
  if (a.rallyNumber !== b.rallyNumber) return a.rallyNumber - b.rallyNumber;
  const aEntry = issueEntryRank(a);
  const bEntry = issueEntryRank(b);
  if (aEntry !== bEntry) return aEntry - bEntry;
  if (isAdjustmentIssue(a) && isAdjustmentIssue(b)) {
    return a.adjustmentIndex - b.adjustmentIndex;
  }
  const aRank = fieldRank(a);
  const bRank = fieldRank(b);
  if (aRank !== bRank) return aRank - bRank;
  if (a.severity !== b.severity) return a.severity === "red" ? -1 : 1;
  return 0;
}

/** Runs Shot-level rule checks on one Rally. */
function checkShots(
  roster: Roster,
  gameIndex: number,
  rallyIndex: number,
  gameNumber: number,
  rally: Rally,
  out: RuleIssue[],
): void {
  const servingTeam = knownTeam(roster, rally.serving_team_id);
  const overturned = isOverturnedChallenge(rally);
  const rallyWinner = knownTeam(roster, rally.winner_id);
  const rallyServer = known(rally.server_id) ? rally.server_id.value : null;
  const rallyReturner = known(rally.returner_id) ? rally.returner_id.value : null;

  let expectedTeam: string | null = servingTeam;
  let seenAnyShot = false;
  let seenKnownHitterShot = false;
  let hasLeadingGap = false;
  let hasMidGap = false;
  let oddGapsSinceAnchor = 0;
  let unknownShotsSinceAnchor = 0;

  for (let ei = 0; ei < rally.entries.length; ei++) {
    const entry = rally.entries[ei]!;
    if (isGap(entry)) {
      if (!seenAnyShot) hasLeadingGap = true;
      else hasMidGap = true;
      if (entry.missing === "odd") {
        oddGapsSinceAnchor += 1;
        if (expectedTeam !== null) expectedTeam = otherTeam(roster, expectedTeam);
      }
      continue;
    }

    const shot = entry;
    const contactFrame = known(shot.contact_frame) ? shot.contact_frame.value : null;
    const emit = (
      code: RuleIssueCode,
      severity: RuleSeverity,
      field: ShotIssueField,
      message: string,
    ) =>
      out.push(
        makeIssue(
          gameIndex,
          rallyIndex,
          gameNumber,
          rally.number,
          ei,
          contactFrame,
          code,
          severity,
          field,
          message,
        ),
      );

    // Check 1: Team alternation & leading/mid-Rally Observation Gap (Red).
    let flaggedAlternation = false;
    const hitterId = known(shot.hitter_id) ? shot.hitter_id.value : null;
    const hitterTeam = hitterId === null ? null : teamOf(roster, hitterId);
    if (hitterTeam !== null) {
      if (expectedTeam !== null && hitterTeam !== expectedTeam) {
        flaggedAlternation = true;
        const parity = oddGapsSinceAnchor % 2 === 1 ? "odd" : "even";
        let message: string;
        if (!seenAnyShot && !hasLeadingGap && !seenKnownHitterShot) {
          message = `Serve is hit by ${teamName(roster, hitterTeam)}, but ${teamName(roster, expectedTeam)} is the Serving Team.`;
        } else if (hasLeadingGap && !seenKnownHitterShot && unknownShotsSinceAnchor === 0) {
          message = `After a leading ${parity} Observation Gap, expected ${teamName(roster, expectedTeam)} to hit, not ${teamName(roster, hitterTeam)}.`;
        } else if (hasMidGap && unknownShotsSinceAnchor === 0) {
          message = `After an ${parity} Observation Gap, expected ${teamName(roster, expectedTeam)} to hit, not ${teamName(roster, hitterTeam)}.`;
        } else if (unknownShotsSinceAnchor > 0) {
          message = `Teams must alternate: expected ${teamName(roster, expectedTeam)} to hit Shot ${shotLabel(shot)}, not ${teamName(roster, hitterTeam)}.`;
        } else {
          message = `Teams must alternate: Shot ${shotLabel(shot)} is hit by the same Team as the previous Shot.`;
        }
        emit("team_alternation", "red", "hitter_id", message);
      }
      // Re-anchor forward from this Shot's actual hitter so one mistake does not cascade.
      expectedTeam = otherTeam(roster, hitterTeam);
      seenKnownHitterShot = true;
      hasLeadingGap = false;
      hasMidGap = false;
      oddGapsSinceAnchor = 0;
      unknownShotsSinceAnchor = 0;
    } else {
      // Unknown hitter counts as one team flip.
      unknownShotsSinceAnchor += 1;
      if (expectedTeam !== null) expectedTeam = otherTeam(roster, expectedTeam);
    }
    seenAnyShot = true;

    const shotNum = known(shot.shot_number) ? shot.shot_number.value : null;
    const error = shot.error;
    const errorKind = error !== null && known(error.kind) ? error.kind.value : null;
    const errorPlayer = error !== null && known(error.player_id) ? error.player_id.value : null;
    const errorTeam = errorPlayer === null ? null : teamOf(roster, errorPlayer);
    const receivingTeamFault = servingTeam !== null && errorTeam === otherTeam(roster, servingTeam);
    const netCord = shot.net_cord;

    if (
      shotNum === 1 &&
      roster.rules?.service_let === true &&
      netCord !== undefined &&
      known(netCord) &&
      netCord.value === true &&
      error === null
    ) {
      emit(
        "serve_should_be_let",
        "amber",
        "net_cord",
        "Net Cord on the Serve should have been a Let under this Rulebook.",
      );
    }
    if (
      errorKind === "service_fault" &&
      shotNum !== null &&
      shotNum !== 1 &&
      (shotNum !== 2 || (servingTeam !== null && errorTeam === servingTeam))
    ) {
      emit(
        "service_fault_shot_number",
        "red",
        "error",
        `Service Fault on Shot ${shotNum}; it can only occur on the Serve or be called against the Receiving Team on the Return.`,
      );
    }
    if (errorKind === "two_bounce" && shotNum !== null && shotNum !== 2 && shotNum !== 3) {
      emit(
        "two_bounce_shot_number",
        "red",
        "error",
        `Two-Bounce Error on Shot ${shotNum}; it can only occur on Shot 2 or 3.`,
      );
    }

    // Check 2: Serve hitter != Rally.server_id (Amber; suppressed if Check 1 fired).
    if (
      !flaggedAlternation &&
      shotNum === 1 &&
      hitterId !== null &&
      rallyServer !== null &&
      hitterId !== rallyServer
    ) {
      emit(
        "serve_hitter_mismatch",
        "amber",
        "hitter_id",
        `The Serve is hit by ${playerName(roster, hitterId)}, but the Server is ${playerName(roster, rallyServer)}.`,
      );
    }

    // Check 3: Return hitter != Rally.returner_id (Amber; suppressed if Check 1 fired).
    if (
      !flaggedAlternation &&
      shotNum === 2 &&
      !(errorKind === "service_fault" && receivingTeamFault) &&
      hitterId !== null &&
      rallyReturner !== null &&
      hitterId !== rallyReturner
    ) {
      emit(
        "return_hitter_mismatch",
        "amber",
        "hitter_id",
        `The Return is hit by ${playerName(roster, hitterId)}, but the Returner is ${playerName(roster, rallyReturner)}.`,
      );
    }

    const isVolley = known(shot.contact_kind) && shot.contact_kind.value === "volley";

    // Check 4: Two-bounce rule — Shots 2 and 3 must be Bounces (Red).
    if (
      isVolley &&
      (shotNum === 2 || shotNum === 3) &&
      !(errorKind === "two_bounce" && (errorPlayer === null || errorPlayer === hitterId))
    ) {
      emit(
        "two_bounce_rule",
        "red",
        "contact_kind",
        `Shot ${shotNum} must be a Bounce (two-bounce rule).`,
      );
    }

    // Check 5: No Volley from inside the kitchen (Red < 6.5 ft, Amber 6.5..7.0 ft).
    if (isVolley && hitterId !== null) {
      const position = shot.positions[hitterId]?.position;
      const isErne = known(shot.erne) && shot.erne.value === true;
      const isHitterKitchenFault =
        shot.error !== null &&
        known(shot.error.kind) &&
        shot.error.kind.value === "kitchen_fault" &&
        (!known(shot.error.player_id) || shot.error.player_id.value === hitterId);
      if (position && known(position) && !isErne && !isHitterKitchenFault) {
        const { x, y } = position.value;
        const dist = Math.abs(y);
        if (Math.abs(x) <= KITCHEN_SIDELINE_X_FT) {
          if (dist < KITCHEN_STRICT_Y_FT) {
            emit(
              "kitchen_volley",
              "red",
              "contact_kind",
              `Volley from inside the kitchen (${dist.toFixed(1)} ft from net).`,
            );
          } else if (dist <= KITCHEN_LINE_Y_FT) {
            emit(
              "kitchen_line_volley",
              "amber",
              "contact_kind",
              `Volley at the kitchen line (${dist.toFixed(1)} ft from net) — check Contact Kind or foot position.`,
            );
          }
        }
      }
    }

    // Check 6: Error on a non-final Shot (Red).
    const isLastEntry = ei === rally.entries.length - 1;
    const finalError = isLastEntry ? shot.error : null;
    if (shot.error !== null && !isLastEntry) {
      emit(
        "non_final_error",
        "red",
        "error",
        `Error recorded on Shot ${shotLabel(shot)}, but the Rally continues after it.`,
      );
    }

    // Check 7: Last-Shot Error disagrees with Rally.winner_id (Amber).
    if (finalError !== null && known(finalError.player_id) && rallyWinner !== null && !overturned) {
      const errorPlayerTeam = teamOf(roster, finalError.player_id.value);
      if (errorPlayerTeam !== null) {
        const errorWinner = otherTeam(roster, errorPlayerTeam);
        if (errorWinner !== rallyWinner) {
          emit(
            "error_winner_mismatch",
            "amber",
            "error",
            `Error by ${playerName(roster, finalError.player_id.value)} implies ${teamName(roster, errorWinner)} won, but Rally winner is ${teamName(roster, rallyWinner)}.`,
          );
        }
      }
    }

    // Missing landing on Serve or Return (#99) (Amber).
    if ((shotNum === 1 || shotNum === 2) && !known(shot.landing) && finalError === null) {
      const label = shotNum === 1 ? "Serve" : "Return";
      emit(
        "missing_landing",
        "amber",
        "landing",
        `${label} has no landing — click the Court or Monitor to record it.`,
      );
    }
  }
}

/**
 * Computes the legal serving box (`"right"` / `"left"` / `null`) for `rallies[i]`, following
 * #12's exact box-tracking rules (right at Game opening 0-0-2 and at every side-out, flipping
 * on Points and Second servers, null when it cannot be established until the next side-out).
 */
function nextLegalBox(
  roster: Roster,
  rallies: readonly Rally[],
  i: number,
  prevBox: Box | null,
): Box | null {
  const rally = rallies[i]!;
  const currScore = validScore(rally);
  const currServing = knownTeam(roster, rally.serving_team_id);

  if (i === 0) {
    if (currScore === null || isOpeningScore(currScore)) return "right";
    return null;
  }

  const prev = rallies[i - 1]!;
  const prevScore = validScore(prev);
  const prevServing = knownTeam(roster, prev.serving_team_id);
  const prevWinner = knownTeam(roster, prev.winner_id);

  if (prevScore !== null && prevServing !== null) {
    const outcomes = nextSideoutOutcomes(roster, prevScore, prevServing);
    if (currScore !== null && currServing !== null) {
      const matched = outcomes.find(
        (step) => sameScore(currScore, step.score) && currServing === step.serving_team_id,
      );
      return matched ? applyBoxStep(matched.box, prevBox) : null;
    }
    if (prevWinner !== null) {
      const step = nextSideoutState(roster, prevScore, prevServing, prevWinner);
      if (currServing !== null && currServing !== step.serving_team_id) return null;
      return applyBoxStep(step.box, prevBox);
    }
    if (currServing !== null && currServing !== prevServing && prevScore.server_number === 2) {
      return "right";
    }
    return null;
  }

  // Previous score or serving team was Unknown: an adjacent team switch starting Server 1 is a side-out.
  if (
    prevServing !== null &&
    currServing !== null &&
    currServing !== prevServing &&
    (currScore === null || currScore.server_number === 1)
  ) {
    return "right";
  }
  return null;
}

/** Converts `(serving, receiving)` score to `[teamA, teamB]` score. */
function teamScores(roster: Roster, score: Score, servingTeamId: string): [number, number] {
  return servingTeamId === roster.teamA
    ? [score.serving, score.receiving]
    : [score.receiving, score.serving];
}

type RallyEmitter = (
  code: RuleIssueCode,
  severity: RuleSeverity,
  field: RallyIssueField,
  message: string,
) => void;

/** Check 8: intra-rally roster & score impossibilities (Red). */
function checkIntraRallyImpossibilities(
  roster: Roster,
  rally: Rally,
  servingTeam: string | null,
  emit: RallyEmitter,
): { serverFlagged: boolean; returnerFlagged: boolean } {
  const rawScore = known(rally.score) ? rally.score.value : null;
  if (rawScore !== null && (rawScore.serving < 0 || rawScore.receiving < 0)) {
    emit("negative_score", "red", "score", "Score cannot be negative.");
  }

  let serverFlagged = false;
  const serverId = known(rally.server_id) ? rally.server_id.value : null;
  if (serverId !== null && servingTeam !== null && teamOf(roster, serverId) !== servingTeam) {
    serverFlagged = true;
    emit(
      "server_wrong_team",
      "red",
      "server_id",
      `${playerName(roster, serverId)} is not on the Serving Team (${teamName(roster, servingTeam)}).`,
    );
  }

  let returnerFlagged = false;
  const returnerId = known(rally.returner_id) ? rally.returner_id.value : null;
  if (returnerId !== null && servingTeam !== null && teamOf(roster, returnerId) === servingTeam) {
    returnerFlagged = true;
    const receiving = otherTeam(roster, servingTeam);
    emit(
      "returner_wrong_team",
      "red",
      "returner_id",
      `${playerName(roster, returnerId)} is on the Serving Team, not the Receiving Team (${teamName(roster, receiving)}).`,
    );
  }

  return { serverFlagged, returnerFlagged };
}

/** Check 9: Referee Call vs score.server_number mismatch (Amber). */
function checkRefereeCallServerNumber(rally: Rally, emit: RallyEmitter): void {
  if (!known(rally.referee_call) || !known(rally.score)) return;
  const call = rally.referee_call.value;
  const serverNum = rally.score.value.server_number;
  if (call === "side_out" && serverNum === 1) {
    emit(
      "referee_call_server_number_mismatch",
      "amber",
      "referee_call",
      "Referee Call is Side out, but score has Server 1 (expected Second server).",
    );
  } else if (call === "second_server" && serverNum === 2) {
    emit(
      "referee_call_server_number_mismatch",
      "amber",
      "referee_call",
      "Referee Call is Second server, but score has Server 2 (expected Side out).",
    );
  }
}

/** Check 10: post-Challenge official call, scoreboard reading, and winner_id agreement (Amber). */
function checkWinnerAgreement(roster: Roster, rally: Rally, emit: RallyEmitter): void {
  const overturned = isOverturnedChallenge(rally);
  const rawCallWinner = refereeCallWinner(roster, rally);
  const lastErrorWinner = lastEntryErrorWinner(roster, rally);
  const officialWinner = overturned
    ? rawCallWinner !== null
      ? otherTeam(roster, rawCallWinner)
      : lastErrorWinner !== null
        ? otherTeam(roster, lastErrorWinner)
        : null
    : rawCallWinner;
  const sbWinner = knownTeam(roster, rally.scoreboard_winner_id);
  const winner = knownTeam(roster, rally.winner_id);

  let flaggedOfficialVsScoreboard = false;
  if (officialWinner !== null && sbWinner !== null && officialWinner !== sbWinner) {
    flaggedOfficialVsScoreboard = true;
    if (overturned) {
      emit(
        "official_scoreboard_mismatch",
        "amber",
        "winner_id",
        `Overturned Challenge gives the Rally to ${teamName(roster, officialWinner)}, but the scoreboard says ${teamName(roster, sbWinner)}.`,
      );
    } else {
      const callLabel = REFEREE_CALL_LABELS[rally.referee_call.value!];
      emit(
        "official_scoreboard_mismatch",
        "amber",
        "winner_id",
        `Referee Call (${callLabel}) says ${teamName(roster, officialWinner)} won, but the scoreboard says ${teamName(roster, sbWinner)}.`,
      );
    }
  }

  if (winner !== null && officialWinner !== null && winner !== officialWinner) {
    const source = overturned ? "Challenge" : "Referee Call";
    emit(
      "winner_official_mismatch",
      "amber",
      "winner_id",
      `Rally winner is ${teamName(roster, winner)}, but ${source} says ${teamName(roster, officialWinner)} won.`,
    );
  } else if (
    !flaggedOfficialVsScoreboard &&
    winner !== null &&
    sbWinner !== null &&
    winner !== sbWinner
  ) {
    emit(
      "winner_scoreboard_mismatch",
      "amber",
      "winner_id",
      `Rally winner is ${teamName(roster, winner)}, but the scoreboard says ${teamName(roster, sbWinner)}.`,
    );
  }
}

type SameTurnOutcome = Exclude<SideoutOutcome, "side_out">;

type ScoreState = NonNullable<ReturnType<typeof scoreThrough>>;

function checkExpectedScore(
  roster: Roster,
  expected: readonly ScoreState[],
  score: Score | null,
  servingTeam: string | null,
  context: string,
  emit: RallyEmitter,
): void {
  if (expected.length === 0 || (score === null && servingTeam === null)) return;
  const matchingScores = expected.filter(
    (state) => score === null || sameScore(state.score, score),
  );
  if (matchingScores.some((state) => servingTeam === null || servingTeam === state.serving_team_id))
    return;

  const teamMismatch = matchingScores.length > 0;
  const showTeam = teamMismatch || expected.length === 1;
  const describeScore = (value: Score | null, team: string | null) => {
    if (value === null) return team === null ? "Unknown" : teamName(roster, team);
    const label = formatScoreValue(value);
    return showTeam && team !== null ? `${label} (${teamName(roster, team)})` : label;
  };
  const labels = [
    ...new Set(expected.map((state) => describeScore(state.score, state.serving_team_id))),
  ];
  emit(
    "score_sequence",
    "amber",
    teamMismatch ? "serving_team_id" : "score",
    `${context}, expected ${labels.join(" or ")}, got ${describeScore(score, servingTeam)}.`,
  );
}

function checkAdjustedScore(
  roster: Roster,
  prev: Rally | undefined,
  steps: readonly BetweenStep[],
  score: Score | null,
  servingTeam: string | null,
  emit: RallyEmitter,
): void {
  const prevScore = prev ? validScore(prev) : OPENING.score.value;
  const prevServing = prev ? knownTeam(roster, prev.serving_team_id) : servingTeam;
  const teams = prevServing === null ? [roster.teamA, roster.teamB] : [prevServing];
  const winner = prev ? knownTeam(roster, prev.winner_id) : null;
  const expected = teams.flatMap((team) => {
    const starts =
      prev && prevScore
        ? winner === null
          ? nextSideoutOutcomes(roster, prevScore, team)
          : [nextSideoutState(roster, prevScore, team, winner)]
        : [{ score: prevScore, serving_team_id: team }];
    return starts.flatMap((start) => {
      const state = scoreThrough(roster, start.score, start.serving_team_id, steps);
      return state === null ? [] : [state];
    });
  });
  const context = prev
    ? `After Rally ${prev.number} and the events that followed`
    : "After pre-game Adjustments";
  checkExpectedScore(roster, expected, score, servingTeam, context, emit);
}

/** Infers the expected side-out outcome after `prev` when at least one adjacent score is Unknown. */
function outcomeWithoutBothScores(
  prevServing: string,
  prevWinner: string | null,
  prevServerNum: 1 | 2 | null,
  prevCall: SideoutOutcome | null,
): SideoutOutcome | null {
  if (prevWinner === prevServing) return "point";
  if (prevWinner !== null) {
    if (prevServerNum === 1) return "second_server";
    if (prevServerNum === 2) return "side_out";
    return prevCall === "second_server" || prevCall === "side_out" ? prevCall : null;
  }
  return prevCall;
}

/** Infers whether an adjacent same-Serving-Team transition was a Point or Second server. */
function sameTurnStep(
  roster: Roster,
  prevServing: string,
  prevWinner: string | null,
  prevScore: Score | null,
  score: Score | null,
  prevCall: SideoutOutcome | null,
): SameTurnOutcome | null {
  if (prevWinner === prevServing) return "point";
  if (prevWinner !== null) {
    const prevServerNum = prevScore?.server_number ?? null;
    if (prevServerNum === 1 || (prevServerNum === null && prevCall === "second_server")) {
      return "second_server";
    }
    return null;
  }
  if (prevScore !== null && score !== null) {
    const matched = nextSideoutOutcomes(roster, prevScore, prevServing).find(
      (step) => step.serving_team_id === prevServing && sameScore(score, step.score),
    );
    return matched && matched.outcome !== "side_out" ? matched.outcome : null;
  }
  return prevCall === "point" || prevCall === "second_server" ? prevCall : null;
}

/** Checks 11b, 11c, and 11d: adjacent Rally k -> k+1 score, Serving Team, Server, and Returner. */
function checkAdjacentTransition(
  roster: Roster,
  prev: Rally,
  rally: Rally,
  score: Score | null,
  servingTeam: string | null,
  steps: readonly BetweenStep[],
  flags: { serverFlagged: boolean; returnerFlagged: boolean },
  emit: RallyEmitter,
): void {
  if (steps.length > 0) {
    checkAdjustedScore(roster, prev, steps, score, servingTeam, emit);
    // A foul can move the Returner, and a Score Correction can change the service turn.
    return;
  }
  const prevScore = validScore(prev);
  const prevServing = knownTeam(roster, prev.serving_team_id);
  const prevWinner = knownTeam(roster, prev.winner_id);
  const prevCall =
    !isOverturnedChallenge(prev) && known(prev.referee_call) ? prev.referee_call.value : null;

  if (prevServing === null || servingTeam === null) return;

  // 11b: Score & Serving Team transition when both scores and Serving Teams are known.
  if (prevScore !== null && score !== null) {
    const expected =
      prevWinner === null
        ? nextSideoutOutcomes(roster, prevScore, prevServing)
        : [nextSideoutState(roster, prevScore, prevServing, prevWinner)];
    const outcome = expected.length === 1 ? `, ${OUTCOME_LABELS[expected[0]!.outcome]}` : "";
    checkExpectedScore(
      roster,
      expected,
      score,
      servingTeam,
      `After Rally ${prev.number} (${formatScoreValue(prevScore)}${outcome})`,
      emit,
    );
  } else {
    // 11c: Serving Team continuity when either score is Unknown.
    const expectedOutcome = outcomeWithoutBothScores(
      prevServing,
      prevWinner,
      prevScore?.server_number ?? null,
      prevCall,
    );
    if (expectedOutcome !== null) {
      const expectedServing =
        expectedOutcome === "side_out" ? otherTeam(roster, prevServing) : prevServing;
      if (servingTeam !== expectedServing) {
        emit(
          "serving_team_sequence",
          "amber",
          "serving_team_id",
          `After Rally ${prev.number} (${OUTCOME_LABELS[expectedOutcome]}), expected ${teamName(roster, expectedServing)} to serve, not ${teamName(roster, servingTeam)}.`,
        );
      }
    }
  }

  // 11d: Server & Returner continuity within a service turn.
  if (servingTeam !== prevServing) return;
  const turnStep = sameTurnStep(roster, prevServing, prevWinner, prevScore, score, prevCall);
  if (turnStep === null) return;

  const serverId = known(rally.server_id) ? rally.server_id.value : null;
  const prevServer = known(prev.server_id) ? prev.server_id.value : null;
  if (
    !flags.serverFlagged &&
    prevServer !== null &&
    teamOf(roster, prevServer) === prevServing &&
    serverId !== null
  ) {
    const expectedServer = turnStep === "point" ? prevServer : partnerOf(roster, prevServer);
    if (expectedServer !== null && serverId !== expectedServer) {
      flags.serverFlagged = true;
      emit(
        "server_turn_sequence",
        "amber",
        "server_id",
        turnStep === "point"
          ? `After a Point in Rally ${prev.number}, Server should stay ${playerName(roster, expectedServer)}, not ${playerName(roster, serverId)}.`
          : `After Second server in Rally ${prev.number}, Server should switch to ${playerName(roster, expectedServer)}, not ${playerName(roster, serverId)}.`,
      );
    }
  }

  const receiving = otherTeam(roster, prevServing);
  const returnerId = known(rally.returner_id) ? rally.returner_id.value : null;
  const prevReturner = known(prev.returner_id) ? prev.returner_id.value : null;
  if (
    !flags.returnerFlagged &&
    prevReturner !== null &&
    teamOf(roster, prevReturner) === receiving &&
    returnerId !== null
  ) {
    const expectedReturner = partnerOf(roster, prevReturner);
    if (expectedReturner !== null && returnerId !== expectedReturner) {
      flags.returnerFlagged = true;
      const reason = turnStep === "point" ? "a Point" : "Second server";
      emit(
        "returner_turn_sequence",
        "amber",
        "returner_id",
        `After ${reason} in Rally ${prev.number}, Returner should switch to ${playerName(roster, expectedReturner)}, not ${playerName(roster, returnerId)}.`,
      );
    }
  }
}

/** Check 11e: stacking-safe even_right[Team] parity for Server and Returner. */
function checkServingBoxParity(
  roster: Roster,
  rally: Rally,
  score: Score,
  servingTeam: string,
  legalServingBox: Box,
  evenRight: Map<string, string>,
  flags: { serverFlagged: boolean; returnerFlagged: boolean },
  emit: RallyEmitter,
): void {
  const receiving = otherTeam(roster, servingTeam);
  const serverId = known(rally.server_id) ? rally.server_id.value : null;
  const returnerId = known(rally.returner_id) ? rally.returner_id.value : null;

  if (serverId !== null && teamOf(roster, serverId) === servingTeam) {
    const evenS = evenRight.get(servingTeam);
    if (evenS !== undefined) {
      const expectedServer = boxParityPlayer(roster, evenS, score.serving, legalServingBox);
      if (expectedServer !== null && serverId !== expectedServer && !flags.serverFlagged) {
        emit(
          "server_parity",
          "amber",
          "server_id",
          `Expected ${playerName(roster, expectedServer)} to serve from the ${legalServingBox} box at score ${score.serving}, not ${playerName(roster, serverId)}.`,
        );
      }
    } else {
      const learned = boxParityPlayer(roster, serverId, score.serving, legalServingBox);
      if (learned !== null) evenRight.set(servingTeam, learned);
    }
  }

  if (returnerId !== null && teamOf(roster, returnerId) === receiving) {
    const evenR = evenRight.get(receiving);
    if (evenR !== undefined) {
      const expectedReturner = boxParityPlayer(roster, evenR, score.receiving, legalServingBox);
      if (expectedReturner !== null && returnerId !== expectedReturner && !flags.returnerFlagged) {
        emit(
          "returner_parity",
          "amber",
          "returner_id",
          `Expected ${playerName(roster, expectedReturner)} to return in the ${legalServingBox} box at score ${score.receiving}, not ${playerName(roster, returnerId)}.`,
        );
      }
    } else {
      const learned = boxParityPlayer(roster, returnerId, score.receiving, legalServingBox);
      if (learned !== null) evenRight.set(receiving, learned);
    }
  }
}

/** Check 11f: cross-gap score monotonicity across intermediate Unknown-score Rallies. */
function checkCrossGapMonotonicity(
  roster: Roster,
  prevKnown: Rally,
  spanCount: number,
  score: Score,
  servingTeam: string,
  emit: RallyEmitter,
): void {
  const prevKnownScore = validScore(prevKnown)!;
  const prevKnownServing = knownTeam(roster, prevKnown.serving_team_id)!;
  const [prevA, prevB] = teamScores(roster, prevKnownScore, prevKnownServing);
  const [currA, currB] = teamScores(roster, score, servingTeam);
  if (currA < prevA || currB < prevB) {
    emit(
      "score_backwards",
      "amber",
      "score",
      `Score went backwards from Rally ${prevKnown.number} (${prevA}-${prevB} → ${currA}-${currB}).`,
    );
    return;
  }
  const delta = currA - prevA + (currB - prevB);
  if (delta > spanCount) {
    emit(
      "score_jump",
      "amber",
      "score",
      `Score jumped by ${delta} across ${spanCount} Rallies since Rally ${prevKnown.number} — missing Unseen Rally?`,
    );
  }
}

/** Runs Shot-level and Rally-level rule checks across one Game. */
function checkGame(
  roster: Roster,
  gameIndex: number,
  game: Game,
  playableRallies: number,
  out: RuleIssue[],
): void {
  const evenRight = new Map<string, string>();
  let legalServingBox: Box | null = null;
  let lastKnownScoreIdx: number | null = null;

  for (let ri = 0; ri < game.rallies.length; ri++) {
    const rally = game.rallies[ri]!;
    const emit: RallyEmitter = (code, severity, field, message) =>
      out.push(
        makeIssue(
          gameIndex,
          ri,
          game.number,
          rally.number,
          null,
          null,
          code,
          severity,
          field,
          message,
        ),
      );

    checkShots(roster, gameIndex, ri, game.number, rally, out);

    const score = validScore(rally);
    const servingTeam = knownTeam(roster, rally.serving_team_id);

    const flags = checkIntraRallyImpossibilities(roster, rally, servingTeam, emit);
    checkRefereeCallServerNumber(rally, emit);
    checkWinnerAgreement(roster, rally, emit);

    if (
      roster.rules?.service_let === false &&
      letsOf(rally).some((attempt) => attempt.reason === "service_net_cord")
    ) {
      emit(
        "service_let_not_allowed",
        "amber",
        "lets",
        "This Rulebook plays a net-cord Serve that lands in, but a Service net-cord Let was recorded.",
      );
    }

    // Once the Match ends, there is no legal score for another Rally.
    if (ri >= playableRallies) continue;

    const steps = stepsBefore(roster, game, ri);
    if (ri === 0 && steps.length > 0) {
      checkAdjustedScore(roster, undefined, steps, score, servingTeam, emit);
    } else if (ri === 0 && score !== null && !isOpeningScore(score)) {
      emit(
        "game_opening_score",
        "amber",
        "score",
        `Game ${game.number} Rally ${rally.number} starts at ${formatScoreValue(score)}, expected 0-0-2 under side-out doubles rules.`,
      );
    }

    if (ri > 0) {
      checkAdjacentTransition(
        roster,
        game.rallies[ri - 1]!,
        rally,
        score,
        servingTeam,
        steps,
        flags,
        emit,
      );
    }

    // The plain side-out transition can't establish court positions across Adjustments.
    legalServingBox =
      steps.length > 0 ? null : nextLegalBox(roster, game.rallies, ri, legalServingBox);
    if (score !== null && servingTeam !== null && legalServingBox !== null) {
      checkServingBoxParity(
        roster,
        rally,
        score,
        servingTeam,
        legalServingBox,
        evenRight,
        flags,
        emit,
      );
    }

    // A point penalty can reverse the score, and a Score Correction can reset it entirely.
    if (steps.length > 0) lastKnownScoreIdx = null;
    if (score !== null && servingTeam !== null) {
      if (lastKnownScoreIdx !== null && lastKnownScoreIdx < ri - 1) {
        checkCrossGapMonotonicity(
          roster,
          game.rallies[lastKnownScoreIdx]!,
          ri - lastKnownScoreIdx,
          score,
          servingTeam,
          emit,
        );
      }
      lastKnownScoreIdx = ri;
    }
  }
}

/**
 * Game bounds (ADR 0017): a framed Rally must sit inside its Game's span. One that straddles a
 * Game boundary or falls outside every Game is Red. A Game with no bounds yet is Amber, flagged
 * on its first Rally; its framed Rallies aren't also flagged as outside every Game.
 */
function checkGameBounds(games: readonly Game[], gameIndex: number, out: RuleIssue[]): void {
  const game = games[gameIndex]!;
  const emit = (ri: number, code: RuleIssueCode, severity: RuleSeverity, message: string) =>
    out.push(
      makeIssue(
        gameIndex,
        ri,
        game.number,
        game.rallies[ri]!.number,
        null,
        null,
        code,
        severity,
        "frames",
        message,
      ),
    );
  const bounds = boundsOf(game);
  if (!bounds) {
    if (game.rallies.length > 0) {
      emit(
        0,
        "game_without_bounds",
        "amber",
        `Game ${game.number} has no start or end frame yet, so its Rallies can't be checked against it.`,
      );
    }
    return;
  }
  game.rallies.forEach((rally, ri) => {
    const span = rallySpan(rally);
    if (!span) return;
    const [start, end] = span;
    // Inside its own Game, or inside another that the next edit re-nests it into.
    if (gameHoldingRally(games, rally) >= 0) return;
    const frames = start === end ? `frame ${start}` : `frames ${start}–${end}`;
    const label = `Game ${game.number} Rally ${rally.number} (${frames})`;
    const crossed = games.find((other) => {
      const b = boundsOf(other);
      return b !== null && start <= b.end_frame && b.start_frame <= end;
    });
    if (crossed) {
      const b = boundsOf(crossed)!;
      emit(
        ri,
        "rally_straddles_game",
        "red",
        `${label} straddles a boundary of Game ${crossed.number} (frames ${b.start_frame}–${b.end_frame}); a Rally belongs to one Game.`,
      );
    } else {
      emit(
        ri,
        "rally_outside_games",
        "red",
        `${label} is outside every Game; drag a Game's edge over it on the Games lane.`,
      );
    }
  });
}

interface MatchEnd {
  label: string;
  gameIndex: number;
  afterRally: number;
}

/** Checks the position of terminal Adjustments and everything recorded after them in the Match. */
function checkMatchEnd(games: readonly Game[], out: RuleIssue[]): MatchEnd | null {
  let endedBy: MatchEnd | null = null;
  for (const [gameIndex, game] of games.entries()) {
    for (const [adjustmentIndex, adjustment] of adjustmentsOf(game).entries()) {
      const { kind, after_rally: afterRally } = adjustment;
      const label = ADJUSTMENT_KIND_LABELS[kind];
      const where = afterRally === 0 ? "before the first Rally" : `after Rally ${afterRally}`;
      let code: RuleIssueCode = "match_end_position";
      let message: string | undefined;
      if (endedBy !== null) {
        code = "after_match_end";
        message = `${label} ${where} is recorded after the Match ended with a ${endedBy.label}.`;
      } else if (kind === "retirement" || kind === "forfeit") {
        endedBy = { label, gameIndex, afterRally };
        if (kind === "retirement" && afterRally === 0) {
          message = "A Retirement must follow at least one Rally in its Game.";
        } else if (kind === "forfeit" && afterRally !== 0) {
          message = `Forfeit after Rally ${afterRally}; a Forfeit must come before the first Rally of its Game.`;
        }
      }
      if (message !== undefined) {
        out.push({
          id: `${game.number}:adjustment:${adjustmentIndex}:${code}`,
          gameIndex,
          gameNumber: game.number,
          rallyIndex: afterRally - 1,
          rallyNumber: afterRally,
          entryIndex: null,
          shotFrame: null,
          field: "adjustment",
          adjustmentIndex,
          code,
          severity: "red",
          message,
        });
      }
    }
    if (endedBy !== null) {
      const firstAfter = endedBy.gameIndex === gameIndex ? endedBy.afterRally : 0;
      for (let ri = firstAfter; ri < game.rallies.length; ri++) {
        out.push(
          makeIssue(
            gameIndex,
            ri,
            game.number,
            game.rallies[ri]!.number,
            null,
            null,
            "after_match_end",
            "red",
            "frames",
            `Rally recorded after the Match ended with a ${endedBy.label}.`,
          ),
        );
      }
    }
  }
  return endedBy;
}

/**
 * Evaluates all rule checks across every Game and Rally of a Match, returning issues in
 * canonical chronological order: Game.number → Rally.number → Rally-level (Inspector field order)
 * → Shot-level (entryIndex order, then Inspector field order).
 */
export function checkMatch(games: readonly Game[], roster: Roster): RuleIssue[] {
  const out: RuleIssue[] = [];
  const matchEnd = checkMatchEnd(games, out);
  for (let gi = 0; gi < games.length; gi++) {
    const game = games[gi]!;
    const playableRallies =
      !matchEnd || gi < matchEnd.gameIndex
        ? game.rallies.length
        : gi === matchEnd.gameIndex
          ? matchEnd.afterRally
          : 0;
    checkGameBounds(games, gi, out);
    checkGame(roster, gi, game, playableRallies, out);
  }
  out.sort(compareIssues);
  return out;
}

/** Counts total Red and Amber issues. */
export function countIssues(issues: readonly RuleIssue[]): IssueCounts {
  let red = 0;
  let amber = 0;
  for (const issue of issues) {
    if (issue.falsePositive) continue;
    if (issue.severity === "red") red += 1;
    else amber += 1;
  }
  return { red, amber };
}

export function rallyIssueKey(gameIndex: number, rallyIndex: number): string {
  return `${gameIndex}:${rallyIndex}`;
}

/** Per-Rally Red and Amber counts (combining Shot-level and Rally-level issues). */
export function countIssuesByRally(issues: readonly RuleIssue[]): Map<string, IssueCounts> {
  const map = new Map<string, IssueCounts>();
  for (const issue of issues) {
    if (issue.falsePositive || isAdjustmentIssue(issue)) continue;
    const key = rallyIssueKey(issue.gameIndex, issue.rallyIndex);
    const counts = map.get(key) ?? { red: 0, amber: 0 };
    if (issue.severity === "red") counts.red += 1;
    else counts.amber += 1;
    map.set(key, counts);
  }
  return map;
}

function primaryOf(group: readonly RuleIssue[]): RuleIssue {
  const active = group.filter((issue) => !issue.falsePositive);
  return active.find((issue) => issue.severity === "red") ?? active[0] ?? group[0]!;
}

/**
 * Merges rule issues into clickable Timeline markers: one triangle per offending Shot (with known
 * contact frame), one bar per offending framed or open-ended Rally, and one triangle per
 * offending Adjustment with a frame or a neighboring Rally or Game boundary to anchor it.
 */
export function timelineIssueMarkers(
  games: readonly Game[],
  issues: readonly RuleIssue[],
): {
  shots: TimelineShotMarker[];
  rallies: TimelineRallyMarker[];
  adjustments: TimelineAdjustmentMarker[];
} {
  const shotGroups = new Map<string, RuleIssue[]>();
  const rallyGroups = new Map<string, RuleIssue[]>();
  const adjustments: TimelineAdjustmentMarker[] = [];

  for (const issue of issues) {
    if (isAdjustmentIssue(issue)) {
      const game = games[issue.gameIndex];
      if (!game) continue;
      const adjustment = adjustmentsOf(game)[issue.adjustmentIndex];
      if (!adjustment) continue;
      const before = game.rallies[issue.rallyIndex];
      const after = game.rallies[issue.rallyIndex + 1];
      const frame =
        adjustment.frame ??
        before?.end_frame ??
        after?.start_frame ??
        before?.start_frame ??
        game.start_frame;
      if (frame != null) adjustments.push({ frame, issue });
    } else if (issue.entryIndex !== null) {
      if (issue.shotFrame === null) continue;
      const key = `${issue.gameIndex}:${issue.rallyIndex}:${issue.entryIndex}`;
      const list = shotGroups.get(key);
      if (list) list.push(issue);
      else shotGroups.set(key, [issue]);
    } else {
      const key = rallyIssueKey(issue.gameIndex, issue.rallyIndex);
      const list = rallyGroups.get(key);
      if (list) list.push(issue);
      else rallyGroups.set(key, [issue]);
    }
  }

  const shots: TimelineShotMarker[] = [];
  for (const [key, group] of shotGroups) {
    const primary = primaryOf(group);
    shots.push({
      key,
      gameIndex: primary.gameIndex,
      rallyIndex: primary.rallyIndex,
      entryIndex: primary.entryIndex!,
      gameNumber: primary.gameNumber,
      rallyNumber: primary.rallyNumber,
      shotFrame: primary.shotFrame!,
      severity: ruleIssueTone(primary),
      primaryIssue: primary,
      issues: group,
      tooltip: group.map(ruleIssueTooltip).join("\n"),
    });
  }

  const rallies: TimelineRallyMarker[] = [];
  for (const [key, group] of rallyGroups) {
    const primary = primaryOf(group);
    const rally = games[primary.gameIndex]?.rallies[primary.rallyIndex];
    if (!rally || rally.start_frame === null) continue;
    let endFrame: number;
    if (rally.end_frame !== null) {
      endFrame = Math.max(rally.start_frame, rally.end_frame);
    } else {
      let lastShotFrame: number | null = null;
      for (const entry of rally.entries) {
        if (isShot(entry) && known(entry.contact_frame)) {
          lastShotFrame =
            lastShotFrame === null
              ? entry.contact_frame.value
              : Math.max(lastShotFrame, entry.contact_frame.value);
        }
      }
      endFrame = Math.max(rally.start_frame, lastShotFrame ?? rally.start_frame);
    }
    rallies.push({
      key,
      gameIndex: primary.gameIndex,
      rallyIndex: primary.rallyIndex,
      gameNumber: primary.gameNumber,
      rallyNumber: primary.rallyNumber,
      startFrame: rally.start_frame,
      endFrame,
      severity: ruleIssueTone(primary),
      primaryIssue: primary,
      issues: group,
      tooltip: group.map(ruleIssueTooltip).join("\n"),
    });
  }

  return { shots, rallies, adjustments };
}

export interface IssueNavigationContext {
  selection: Selection;
  inspectorTab: "shot" | "rally";
  focusedField: ShotField | RallyField | undefined;
  lastIssueId: string | null;
}

function matchesFocus(issue: RuleIssue, ctx: IssueNavigationContext): boolean {
  if (isAdjustmentIssue(issue)) {
    const { game, rally, entry } = adjustmentRallySelection(issue);
    return (
      game === ctx.selection.game && rally === ctx.selection.rally && entry === ctx.selection.entry
    );
  }
  if (
    issue.gameIndex !== ctx.selection.game ||
    issue.rallyIndex !== ctx.selection.rally ||
    issue.field !== ctx.focusedField
  ) {
    return false;
  }
  return issue.entryIndex === null
    ? ctx.inspectorTab === "rally"
    : ctx.inspectorTab === "shot" && ctx.selection.entry === issue.entryIndex;
}

function compareTuples(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < a.length; i++) {
    if (a[i]! !== b[i]!) return a[i]! - b[i]!;
  }
  return 0;
}

/**
 * Picks the next (`direction = 1`) or previous (`direction = -1`) rule issue relative to the
 * current selection/focus, wrapping around at either end. Returns `null` when there are 0 issues.
 */
export function nextRuleIssue(
  allIssues: readonly RuleIssue[],
  ctx: IssueNavigationContext,
  direction: 1 | -1,
): { issue: RuleIssue; index: number } | null {
  const issues = allIssues.filter((issue) => !issue.falsePositive);
  if (issues.length === 0) return null;

  if (ctx.lastIssueId !== null) {
    const lastIndex = issues.findIndex((i) => i.id === ctx.lastIssueId);
    if (lastIndex >= 0 && matchesFocus(issues[lastIndex]!, ctx)) {
      const nextIndex = (lastIndex + direction + issues.length) % issues.length;
      return { issue: issues[nextIndex]!, index: nextIndex };
    }
  }

  const { selection, inspectorTab, focusedField } = ctx;
  if (selection.rally === null) {
    const index =
      direction === 1
        ? issues.findIndex((i) => i.gameIndex >= selection.game)
        : issues.findLastIndex((i) => i.gameIndex < selection.game);
    const resolved = index >= 0 ? index : direction === 1 ? 0 : issues.length - 1;
    return { issue: issues[resolved]!, index: resolved };
  }

  const currentPos: readonly number[] =
    inspectorTab === "rally"
      ? [
          selection.game,
          selection.rally,
          -1,
          focusedField ? RALLY_FIELDS.indexOf(focusedField as RallyField) : -1,
        ]
      : selection.entry !== null
        ? [
            selection.game,
            selection.rally,
            selection.entry,
            focusedField ? SHOT_FIELDS.indexOf(focusedField as ShotField) : -1,
          ]
        : [selection.game, selection.rally, -1, -1];

  const posOf = (issue: RuleIssue): readonly number[] => [
    issue.gameIndex,
    issue.rallyIndex,
    issueEntryRank(issue),
    fieldRank(issue),
  ];

  const index =
    direction === 1
      ? issues.findIndex((i) => compareTuples(posOf(i), currentPos) > 0)
      : issues.findLastIndex((i) => compareTuples(posOf(i), currentPos) < 0);
  const resolved = index >= 0 ? index : direction === 1 ? 0 : issues.length - 1;
  return { issue: issues[resolved]!, index: resolved };
}

/** Concise status bar hint shown when jumping to a rule issue. */
export function formatIssueHint(issue: RuleIssue, index: number, total: number): string {
  const location = isAdjustmentIssue(issue)
    ? `G${issue.gameNumber}`
    : `G${issue.gameNumber} R${issue.rallyNumber}`;
  return `Issue ${index + 1}/${total} · ${location} · ${issue.message}`;
}
