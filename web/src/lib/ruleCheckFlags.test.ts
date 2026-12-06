import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Game, RuleCheckFlag } from "../api/client";
import { newRally, newShot, numberShots, observed, inferred, isShot } from "./rallyLog";
import { attachRuleCheckFlags, evidenceMatches, ruleCheckFlag } from "./ruleCheckFlags";
import { checkMatch, countIssues, countIssuesByRally } from "./ruleChecks";
import { ROSTER } from "./testRoster";

const fixture: {
  snapshot: unknown;
  cases: { name: string; evidence: RuleCheckFlag["evidence"]; matches: boolean }[];
} = JSON.parse(
  readFileSync(
    new URL("../../../tests/fixtures/rule-check-evidence.json", import.meta.url),
    "utf8",
  ),
);

it.each(fixture.cases)("matches saved evidence for $name", ({ evidence, matches }) => {
  expect(evidenceMatches(fixture.snapshot, evidence)).toBe(matches);
});

function games(): Game[] {
  const volley = {
    ...newShot(120),
    hitter_id: observed("b1"),
    contact_kind: observed("volley" as const),
    landing: observed({ x: 0, y: 18 }),
    positions: { b1: { position: inferred({ x: 1, y: 5 }), settled: observed(false) } },
  };
  const rally = numberShots({
    ...newRally(1, 100),
    entries: [
      { ...newShot(110), landing: observed({ x: 1, y: 20 }) },
      volley,
      { ...volley, contact_frame: observed(130) },
    ],
  });
  return [
    { number: 1, start_frame: 0, end_frame: 300, rallies: [rally, { ...rally, number: 2 }] },
    { number: 2, start_frame: 301, end_frame: 600, rallies: [{ ...rally, start_frame: 400 }] },
  ];
}

describe("rule check flags", () => {
  it("affects one check code on one Shot in one Rally and Game", () => {
    const match = games();
    const issues = checkMatch(match, ROSTER);
    const volley = issues.find((i) => i.code === "kitchen_volley" && i.entryIndex === 1)!;
    const flag = ruleCheckFlag(match, ROSTER, volley, "An inferred position");
    const flagged = attachRuleCheckFlags(match, ROSTER, issues, [flag]);
    expect(flagged.filter((issue) => issue.falsePositive).map((issue) => issue.id)).toEqual([
      volley.id,
    ]);
    expect(countIssues(flagged).red).toBe(countIssues(issues).red - 1);
    expect(countIssuesByRally(flagged).get("0:0")?.red).toBe(
      countIssuesByRally(issues).get("0:0")!.red - 1,
    );
  });

  it("clears a Team-dependent flag when the Teams swap and keeps an unrelated flag", () => {
    const match = games();
    const issues = checkMatch(match, ROSTER);
    const alternation = issues.find((issue) => issue.code === "team_alternation")!;
    const volley = issues.find((issue) => issue.code === "kitchen_volley")!;
    const flags = [alternation, volley].map((issue) => ruleCheckFlag(match, ROSTER, issue, null));
    const swapped = { ...ROSTER, teamA: ROSTER.teamB, teamB: ROSTER.teamA };
    const visible = attachRuleCheckFlags(match, swapped, checkMatch(match, swapped), flags);
    const currentAlternation = visible.find((issue) => issue.id === alternation.id);
    expect(currentAlternation).toBeDefined();
    expect(currentAlternation?.falsePositive).toBeUndefined();
    expect(visible.find((issue) => issue.id === volley.id)?.falsePositive).toBeDefined();
  });

  it("clears for a changed hitter position even when the same rule still fires", () => {
    const match = games();
    const issues = checkMatch(match, ROSTER);
    const volley = issues.find((i) => i.code === "kitchen_volley")!;
    const flag = ruleCheckFlag(match, ROSTER, volley, null);
    const rally = match[0]!.rallies[0]!;
    const shot = rally.entries[1];
    if (!isShot(shot)) throw new Error("expected a Shot");

    const modified = structuredClone(match);
    modified[0]!.rallies[0]!.entries[1] = {
      ...shot,
      landing: observed({ x: 5, y: 18 }),
      positions: { b1: { position: inferred({ x: 1, y: 5 }), settled: observed(true) } },
    };
    expect(
      attachRuleCheckFlags(modified, ROSTER, checkMatch(modified, ROSTER), [flag]).find(
        (i) => i.id === volley.id,
      )?.falsePositive,
    ).toBeDefined();

    modified[0]!.rallies[0]!.entries[1] = {
      ...shot,
      positions: { b1: { position: inferred({ x: 1, y: 5.5 }), settled: observed(false) } },
    };
    const restored = attachRuleCheckFlags(modified, ROSTER, checkMatch(modified, ROSTER), [
      flag,
    ]).find((i) => i.id === volley.id);
    expect(restored?.message).toContain("5.5 ft");
    expect(restored?.falsePositive).toBeUndefined();
  });
});
