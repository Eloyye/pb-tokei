import type { Game, RuleCheckFlag } from "../api/client";
import { adjustmentsOf, isShot, letsOf, type Roster } from "./rallyLog";
import { isAdjustmentIssue, type RuleIssue, type RuleIssueCode } from "./ruleChecks";

const TEAM_DEPENDENT_CHECKS = new Set<RuleIssueCode>([
  "team_alternation",
  "serve_hitter_mismatch",
  "return_hitter_mismatch",
  "error_winner_mismatch",
  "service_fault_shot_number",
  "server_wrong_team",
  "returner_wrong_team",
  "official_scoreboard_mismatch",
  "winner_official_mismatch",
  "winner_scoreboard_mismatch",
  "score_sequence",
  "serving_team_sequence",
  "server_turn_sequence",
  "returner_turn_sequence",
  "server_parity",
  "returner_parity",
  "score_backwards",
  "score_jump",
]);

function evidenceSnapshot(games: readonly Game[], roster: Roster) {
  return { games, team_a_id: roster.teamA, team_b_id: roster.teamB };
}

/**
 * The Rally Log's key for an issue. `games` are numbered as the Rally Log has them, which for a
 * Franchise Match isn't the number the issue shows.
 */
export function ruleCheckFlagKey(games: readonly Game[], issue: RuleIssue): string {
  const prefix = `${games[issue.gameIndex]?.number ?? issue.gameNumber}:${issue.rallyNumber}`;
  if (isAdjustmentIssue(issue))
    return `${prefix}:adjustment-${issue.adjustmentIndex}:${issue.code}`;
  if (issue.entryIndex === null) return `${prefix}:rally:${issue.code}`;
  const entries = games[issue.gameIndex]?.rallies[issue.rallyIndex]?.entries ?? [];
  const shot = entries[issue.entryIndex];
  const number = isShot(shot) ? shot.shot_number.value : null;
  const unique =
    number !== null &&
    entries.filter((entry) => isShot(entry) && entry.shot_number.value === number).length === 1;
  const target = unique ? `shot-${number}` : `entry-${issue.entryIndex}`;
  return `${prefix}:${target}:${issue.code}`;
}

function fields(base: string | number, ...names: string[]): string[] {
  return names.map((name) => `${base}/${name}`);
}

function inputs(games: readonly Game[], issue: RuleIssue): string[] {
  const { gameIndex: gi, rallyIndex: ri, entryIndex: ei } = issue;
  const game = games[gi]!;
  const item = game.rallies[ri];
  const rally = `${gi}/rallies/${ri}`;
  const shot = `${rally}/entries/${ei}`;
  const current = item && ei !== null ? item.entries[ei] : undefined;
  const rallyFields = (...names: string[]) => fields(rally, ...names);
  const shotFields = (...names: string[]) => fields(shot, ...names);
  const entryLength = `${rally}/entries/length`;
  const lastPlayer = `${rally}/entries/${(item?.entries.length ?? 0) - 1}/error/player_id`;
  const terminalAdjustments = () =>
    games
      .slice(0, gi + 1)
      .flatMap((g, index) => [
        `${index}/adjustments/length`,
        ...adjustmentsOf(g).flatMap((_, ai) =>
          fields(`${index}/adjustments/${ai}`, "kind", "after_rally"),
        ),
      ]);
  const previous = (index: number, ...names: string[]) =>
    fields(`${gi}/rallies/${index}`, ...names);
  const scoreFields = ["score", "serving_team_id"];
  const affectedByAdjustment = () => [
    ...terminalAdjustments(),
    ...adjustmentsOf(game).flatMap((adjustment, ai) =>
      adjustment.after_rally <= ri ? fields(`${gi}/adjustments/${ai}`, "team_id", "score") : [],
    ),
    ...game.rallies
      .slice(0, ri)
      .flatMap((_, i) => previous(i, "challenge/challenger_id", "challenge/ruling")),
  ];
  const alternation = () => [
    ...rallyFields("serving_team_id"),
    ...(item?.entries.slice(0, ei ?? 0) ?? []).flatMap((entry, index) =>
      fields(`${rally}/entries/${index}`, isShot(entry) ? "hitter_id" : "missing"),
    ),
    ...shotFields("hitter_id"),
  ];

  switch (issue.code) {
    case "team_alternation":
      return alternation();
    case "serve_hitter_mismatch":
      return [...alternation(), ...rallyFields("server_id")];
    case "return_hitter_mismatch":
      return [...alternation(), ...rallyFields("returner_id"), ...shotFields("error")];
    case "two_bounce_rule":
      return shotFields("contact_kind", "error", "hitter_id");
    case "kitchen_volley":
    case "kitchen_line_volley": {
      const hitter = isShot(current) ? current.hitter_id.value : null;
      return shotFields(
        "contact_kind",
        "hitter_id",
        "erne",
        "error",
        `positions/${hitter}/position`,
      );
    }
    case "non_final_error":
      return [...shotFields("error"), entryLength];
    case "error_winner_mismatch":
      return [
        ...shotFields("error/player_id"),
        ...rallyFields("winner_id", "challenge/ruling"),
        entryLength,
      ];
    case "missing_landing":
      return [
        ...shotFields("landing", ...(ei === (item?.entries.length ?? 0) - 1 ? ["error"] : [])),
        entryLength,
      ];
    case "serve_should_be_let":
      return shotFields("net_cord", "error");
    case "service_fault_shot_number":
      return [
        ...shotFields("error/kind"),
        ...(isShot(current) && current.shot_number.value === 2
          ? [...rallyFields("serving_team_id"), ...shotFields("error/player_id")]
          : []),
      ];
    case "two_bounce_shot_number":
      return shotFields("error/kind");
    case "after_match_end":
    case "match_end_position":
      return terminalAdjustments();
    case "negative_score":
    case "game_opening_score":
      return rallyFields("score");
    case "server_wrong_team":
      return rallyFields("server_id", "serving_team_id");
    case "returner_wrong_team":
      return rallyFields("returner_id", "serving_team_id");
    case "referee_call_server_number_mismatch":
      return rallyFields("referee_call", "score/certainty", "score/value/server_number");
    case "service_let_not_allowed":
      return [
        `${rally}/lets/length`,
        ...letsOf(item!).map((_, index) => `${rally}/lets/${index}/reason`),
      ];
    case "official_scoreboard_mismatch":
    case "winner_official_mismatch":
    case "winner_scoreboard_mismatch":
      return [
        ...rallyFields(
          "serving_team_id",
          "referee_call",
          "challenge/ruling",
          ...(issue.code === "official_scoreboard_mismatch" ? [] : ["winner_id"]),
          ...(issue.code === "winner_official_mismatch" ? [] : ["scoreboard_winner_id"]),
        ),
        entryLength,
        lastPlayer,
      ];
    case "score_sequence":
    case "serving_team_sequence":
    case "server_turn_sequence":
    case "returner_turn_sequence": {
      const playerField =
        issue.code === "server_turn_sequence" || issue.code === "returner_turn_sequence"
          ? [issue.field]
          : [];
      return [
        ...rallyFields(...scoreFields, ...playerField),
        ...(ri > 0
          ? previous(
              ri - 1,
              ...scoreFields,
              "winner_id",
              "referee_call",
              "challenge/ruling",
              ...playerField,
            )
          : []),
        ...affectedByAdjustment(),
      ];
    }
    case "server_parity":
    case "returner_parity":
      return [
        ...game.rallies
          .slice(0, ri + 1)
          .flatMap((_, i) => previous(i, ...scoreFields, "winner_id", "server_id", "returner_id")),
        ...affectedByAdjustment(),
      ];
    case "score_backwards":
    case "score_jump": {
      const earlier = game.rallies.slice(0, ri);
      const lastKnown = earlier.findLastIndex(
        (candidate) => candidate.score.value !== null && candidate.serving_team_id.value !== null,
      );
      return [
        ...earlier.flatMap((_, i) => (i >= lastKnown ? previous(i, ...scoreFields) : [])),
        ...rallyFields(...scoreFields),
        ...affectedByAdjustment(),
      ];
    }
    case "game_without_bounds":
      return fields(gi, "start_frame", "end_frame");
    case "rally_straddles_game":
    case "rally_outside_games":
      return [
        "length",
        ...games.flatMap((_, i) => fields(i, "start_frame", "end_frame")),
        ...rallyFields("start_frame", "end_frame"),
      ];
  }
}

// Evidence paths follow the Rally Log contract in rally_log/rule_check_flags.py.
function valueAt(snapshot: unknown, path: string): unknown {
  let value = snapshot;
  for (const part of path.split("/")) {
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, part)) return null;
    if (Array.isArray(value) && part !== "length" && !/^(0|[1-9][0-9]{0,9})$/.test(part)) {
      return null;
    }
    value = (value as Record<string, unknown>)[part];
  }
  return value ?? null;
}

function sameEvidenceValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => sameEvidenceValue(value, right[index]))
    );
  }
  if (typeof left !== "object" || left === null || typeof right !== "object" || right === null) {
    return false;
  }
  const entries = Object.entries(left);
  const other = right as Record<string, unknown>;
  return (
    entries.length === Object.keys(other).length &&
    entries.every(
      ([key, value]) => Object.hasOwn(other, key) && sameEvidenceValue(value, other[key]),
    )
  );
}

export function evidenceMatches(snapshot: unknown, evidence: RuleCheckFlag["evidence"]): boolean {
  return Object.entries(evidence).every(([path, expected]) =>
    sameEvidenceValue(valueAt(snapshot, path), expected),
  );
}

function evidencePaths(games: readonly Game[], issue: RuleIssue): string[] {
  const { gameIndex, rallyIndex, entryIndex } = issue;
  const base = `${gameIndex}/rallies/${rallyIndex}`;
  const identity = [`${gameIndex}/number`];
  if (!isAdjustmentIssue(issue)) {
    identity.push(`${base}/number`);
    if (entryIndex !== null) identity.push(`${base}/entries/${entryIndex}/shot_number`);
  }
  const paths = [...new Set([...identity, ...inputs(games, issue)])].map((path) => `games/${path}`);
  if (TEAM_DEPENDENT_CHECKS.has(issue.code)) paths.push("team_a_id", "team_b_id");
  return paths;
}

export function ruleCheckFlag(
  games: readonly Game[],
  roster: Roster,
  issue: RuleIssue,
  note: string | null,
): RuleCheckFlag {
  const snapshot = evidenceSnapshot(games, roster);
  return {
    key: ruleCheckFlagKey(games, issue),
    note,
    evidence: Object.fromEntries(
      evidencePaths(games, issue).map((path) => [path, valueAt(snapshot, path)]),
    ),
  };
}

export function attachRuleCheckFlags(
  games: readonly Game[],
  roster: Roster,
  issues: readonly RuleIssue[],
  flags: readonly RuleCheckFlag[],
): RuleIssue[] {
  if (flags.length === 0) return [...issues];
  const byKey = new Map(flags.map((flag) => [flag.key, flag]));
  const snapshot = evidenceSnapshot(games, roster);
  return issues.map((issue) => {
    const flag = byKey.get(ruleCheckFlagKey(games, issue));
    if (!flag || !evidenceMatches(snapshot, flag.evidence)) return issue;
    const currentPaths = evidencePaths(games, issue);
    return currentPaths.length === Object.keys(flag.evidence).length &&
      currentPaths.every((path) => Object.hasOwn(flag.evidence, path))
      ? { ...issue, falsePositive: { note: flag.note ?? null } }
      : issue;
  });
}
