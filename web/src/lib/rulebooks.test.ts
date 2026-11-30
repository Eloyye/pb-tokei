import { describe, expect, it } from "vitest";
import type { FailedChallengePolicy, Score, TechnicalFoulEffect } from "../api/client";
import CASES from "./rulebook-cases.json";
import {
  type ChallengeContext,
  type ChallengeCost,
  failedChallengeCost,
  technicalFoulScore,
} from "./rulebooks";

// tests/test_rulebooks.py asserts the same cases against src/pb_tokei/rulebooks.py.
describe("Rulebook rules match the server's (rulebook-cases.json)", () => {
  it.each(CASES.technical_foul)("$effect at $score.serving-$score.receiving", (c) => {
    expect(
      technicalFoulScore(c.effect as TechnicalFoulEffect, c.score as Score, c.offender_serving),
    ).toEqual(c.expected);
  });

  it.each(CASES.failed_challenge)("$policy costs $cost", (c) => {
    expect(
      failedChallengeCost(c.policy as FailedChallengePolicy, c.context as ChallengeContext),
    ).toBe(c.cost as ChallengeCost);
  });
});
