import type { Discipline, FranchisePosition, Gender, Handedness } from "../api/client";

export const DISCIPLINES = {
  mens_doubles: "Men's Doubles",
  womens_doubles: "Women's Doubles",
  mixed_doubles: "Mixed Doubles",
} satisfies Record<Discipline, string>;

export const DISCIPLINE_LIST: readonly Discipline[] = [
  "mens_doubles",
  "womens_doubles",
  "mixed_doubles",
];

/** Each Position of a Franchise Match is played in one Discipline. */
export const POSITION_DISCIPLINES = {
  1: "mens_doubles",
  2: "womens_doubles",
  3: "mixed_doubles",
  4: "mixed_doubles",
} as const satisfies Record<FranchisePosition, Discipline>;

export const FRANCHISE_POSITIONS: readonly FranchisePosition[] = [1, 2, 3, 4];

/** Every Franchise Match plays Games 1–3. Game 4 is not played after a 3–0. */
export const REQUIRED_FRANCHISE_POSITIONS: readonly FranchisePosition[] = [1, 2, 3];

/** "Game 3 · Mixed Doubles". */
export function positionLabel(position: FranchisePosition): string {
  return `Game ${position} · ${DISCIPLINES[POSITION_DISCIPLINES[position]]}`;
}

export function disciplineLabel(discipline: Discipline | null | undefined): string {
  return discipline ? DISCIPLINES[discipline] : "—";
}

export function genderLabel(gender: Gender | null | undefined): string {
  if (gender === "male") return "Male";
  if (gender === "female") return "Female";
  return "—";
}

export function genderTitle(gender: Gender | null | undefined): string {
  return gender ? genderLabel(gender) : "Gender unknown";
}

export function genderSymbol(gender: Gender | null | undefined): "♂" | "♀" | "?" {
  if (gender === "male") return "♂";
  if (gender === "female") return "♀";
  return "?";
}

export function genderShort(gender: Gender | null | undefined): "M" | "W" | "?" {
  if (gender === "male") return "M";
  if (gender === "female") return "W";
  return "?";
}

export function playerMetaBadge(player: {
  handedness: Handedness;
  gender: Gender | null | undefined;
}): string {
  const hand = player.handedness === "left" ? "L" : "R";
  return `${hand} · ${genderShort(player.gender)}`;
}

export function teamDiscipline(
  genders: readonly [Gender | null | "", Gender | null | ""],
): Discipline | null {
  const [first, second] = genders;
  if (!first || !second) return null;
  if (first === second) {
    return first === "male" ? "mens_doubles" : "womens_doubles";
  }
  return "mixed_doubles";
}

export function deriveMatchDiscipline(
  teamA: readonly [Gender | null | "", Gender | null | ""],
  teamB: readonly [Gender | null | "", Gender | null | ""],
): { discipline: Discipline | null; error: string | null } {
  const discA = teamDiscipline(teamA);
  const discB = teamDiscipline(teamB);
  if (!discA || !discB) return { discipline: null, error: null };
  if (discA !== discB) {
    return {
      discipline: null,
      error: `Invalid Match lineup: ${DISCIPLINES[discA]} vs ${DISCIPLINES[discB]} (must be Men's Doubles, Women's Doubles, or Mixed Doubles).`,
    };
  }
  return { discipline: discA, error: null };
}

export function requiredGenderForSlot(
  helper: Discipline | "",
  partnerGender: Gender | null | "",
): Gender | null {
  if (helper === "mens_doubles") return "male";
  if (helper === "womens_doubles") return "female";
  if (helper === "mixed_doubles") {
    if (partnerGender === "male") return "female";
    if (partnerGender === "female") return "male";
  }
  return null;
}

export function isGenderEligible(
  gender: Gender | null | undefined,
  required: Gender | null,
): boolean {
  return required === null || !gender || gender === required;
}

export function franchiseMatchLabel(match: {
  team_a: readonly string[];
  team_b: readonly string[];
  discipline: Discipline | null;
  position?: FranchisePosition | null;
}): string {
  const teams = `${match.team_a.join(" / ")} vs ${match.team_b.join(" / ")}`;
  if (match.position) return `${positionLabel(match.position)}: ${teams}`;
  return `${teams} (${disciplineLabel(match.discipline)})`;
}
