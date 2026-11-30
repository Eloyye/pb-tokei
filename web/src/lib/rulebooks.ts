import type { FailedChallengePolicy, Score, TechnicalFoulEffect } from "../api/client";

/**
 * The Rulebook rules pre-fill applies (ADR 0018). Which rule a Rulebook uses comes from the API
 * (`MatchDetail.rules`); what each named rule does mirrors `src/pb_tokei/rulebooks.py`, and both
 * suites assert `rulebook-cases.json` so the two can't drift.
 */

export type ChallengeCost = "none" | "timeout" | "point_penalty";

/** The challenging Team's allowances and conduct record immediately before the ruling. */
export interface ChallengeContext {
  free_challenge_available: boolean;
  timeout_available: boolean;
  prior_warning: boolean;
  prior_mark_or_foul: boolean;
}

function awardOpponentPoint(score: Score, offenderServing: boolean): Score {
  return offenderServing
    ? { ...score, receiving: score.receiving + 1 }
    : { ...score, serving: score.serving + 1 };
}

/** The score after a Technical Foul by the serving (or receiving) Team. */
export function technicalFoulScore(
  effect: TechnicalFoulEffect,
  score: Score,
  offenderServing: boolean,
): Score {
  if (effect === "deduct_point_or_award_at_zero") {
    if (offenderServing && score.serving > 0) return { ...score, serving: score.serving - 1 };
    if (!offenderServing && score.receiving > 0) {
      return { ...score, receiving: score.receiving - 1 };
    }
  }
  return awardOpponentPoint(score, offenderServing);
}

/** What an upheld (failed) Challenge costs under a Rulebook's policy. */
export function failedChallengeCost(
  policy: FailedChallengePolicy,
  context: ChallengeContext,
): ChallengeCost {
  switch (policy) {
    case "ppa_2025":
      return !context.free_challenge_available && context.prior_warning ? "point_penalty" : "none";
    case "mlp_2025":
      return context.free_challenge_available ? "none" : "point_penalty";
    case "upa":
      if (context.timeout_available) return "timeout";
      return context.prior_mark_or_foul ? "point_penalty" : "none";
  }
}
