/**
 * The lineups of a new MLP Franchise Match and the Matches they play.
 *
 * Each Franchise lists two men and two women. The men play Game 1 (Men's Doubles), the women play
 * Game 2 (Women's Doubles), one man-woman pair plays Game 3 (Mixed Doubles) and the other pair
 * plays Game 4. A Game can swap in substitutes as long as it keeps its Position's Discipline.
 */
import type { CreateFranchiseMatchIn, FranchisePosition, Gender } from "../api/client";
import {
  DISCIPLINES,
  FRANCHISE_POSITIONS,
  POSITION_DISCIPLINES,
  positionLabel,
  REQUIRED_FRANCHISE_POSITIONS,
} from "./discipline";
import { EMPTY_PLAYER_SLOT, type PlayerSlotState } from "./PlayerField";
import { normalizeName, type OtherSlotUsage, type RosterPlayerOption } from "./playerMatching";
import { otherSlotUsage, type PlayerChoice, slotToPayload } from "./playerSlots";

export type Seat = 0 | 1;
export type Side = "a" | "b";
type Four<T> = readonly [T, T, T, T];

/** Man 1, Man 2, Woman 1, Woman 2. */
export type LineupSlots = Four<PlayerSlotState>;

export interface Lineup {
  slots: LineupSlots;
  /** The man and the woman who pair up in Game 3; the other two play Game 4. */
  game3: { man: Seat; woman: Seat };
}

/** One Game's Players: Team A's two seats, then Team B's. */
export type MatchupSlots = Four<PlayerSlotState>;

export const LINEUP_ROLES = [
  { label: "Man 1", gender: "male" },
  { label: "Man 2", gender: "male" },
  { label: "Woman 1", gender: "female" },
  { label: "Woman 2", gender: "female" },
] as const satisfies Four<{ label: string; gender: Gender }>;

export const EMPTY_LINEUP: Lineup = {
  slots: [EMPTY_PLAYER_SLOT, EMPTY_PLAYER_SLOT, EMPTY_PLAYER_SLOT, EMPTY_PLAYER_SLOT],
  game3: { man: 0, woman: 0 },
};

export const SIDES: readonly Side[] = ["a", "b"];

/** The gender a seat of a Game's Team needs; in Mixed Doubles the man sits first. */
export function seatGender(position: FranchisePosition, seat: Seat): Gender {
  const discipline = POSITION_DISCIPLINES[position];
  if (discipline === "mens_doubles") return "male";
  if (discipline === "womens_doubles") return "female";
  return seat === 0 ? "male" : "female";
}

/** The lineup slots of the two Players a Franchise sends to a Game. */
export function lineupSeats(position: FranchisePosition, game3: Lineup["game3"]): [number, number] {
  switch (position) {
    case 1:
      return [0, 1];
    case 2:
      return [2, 3];
    case 3:
      return [game3.man, 2 + game3.woman];
    case 4:
      return [1 - game3.man, 2 + (1 - game3.woman)];
  }
}

/** The Players the two lineups send to a Game. */
export function lineupMatchup(
  position: FranchisePosition,
  lineups: Record<Side, Lineup>,
): MatchupSlots {
  const [a1, a2] = lineupSeats(position, lineups.a.game3);
  const [b1, b2] = lineupSeats(position, lineups.b.game3);
  return [lineups.a.slots[a1]!, lineups.a.slots[a2]!, lineups.b.slots[b1]!, lineups.b.slots[b2]!];
}

export type Overrides = Partial<Record<FranchisePosition, MatchupSlots>>;

export const SIDE_LABELS = { a: "Franchise A", b: "Franchise B" } as const satisfies Record<
  Side,
  string
>;
export const TEAM_LABELS = { a: "Team A", b: "Team B" } as const satisfies Record<Side, string>;

/** Every lineup slot except one, labelled with its Franchise and role. */
export function lineupUsage(
  lineups: Record<Side, Lineup>,
  self: { side: Side; index: number } | null,
): OtherSlotUsage {
  return otherSlotUsage(
    SIDES.flatMap((side) =>
      lineups[side].slots.flatMap((slot, index) =>
        self?.side === side && self.index === index
          ? []
          : [{ slot, label: `${SIDE_LABELS[side]} ${LINEUP_ROLES[index]!.label}` }],
      ),
    ),
  );
}

/** The other seats of one Game, labelled with their Team. */
export function matchupUsage(slots: MatchupSlots, selfIndex: number): OtherSlotUsage {
  return otherSlotUsage(
    slots.flatMap((slot, index) =>
      index === selfIndex ? [] : [{ slot, label: TEAM_LABELS[seatSide(index)] }],
    ),
  );
}

export function franchisePositions(includeFourth: boolean): readonly FranchisePosition[] {
  return includeFourth ? FRANCHISE_POSITIONS : REQUIRED_FRANCHISE_POSITIONS;
}

export function seatSide(index: number): Side {
  return index < 2 ? "a" : "b";
}

export function seatOf(index: number): Seat {
  return (index % 2) as Seat;
}

export type FranchiseMatchPlayers = Pick<CreateFranchiseMatchIn, "players" | "matches">;

/**
 * The Players and Matches to send: every Player that plays is listed once, in the order they
 * first play, and each Match names its Players by their index in that list.
 */
export function franchiseMatchPlayers(
  matchups: readonly { position: FranchisePosition; slots: MatchupSlots }[],
  roster: readonly RosterPlayerOption[],
): { value: FranchiseMatchPlayers } | { error: string } {
  const players: PlayerChoice[] = [];
  const listed = new Map<string, { index: number; side: Side; choice: PlayerChoice }>();
  const matches: CreateFranchiseMatchIn["matches"] = [];

  for (const { position, slots } of matchups) {
    const label = positionLabel(position);
    const indices: number[] = [];
    for (let i = 0; i < slots.length; i++) {
      const side = seatSide(i);
      const gender = seatGender(position, seatOf(i));
      const slot = slots[i]!;
      const choice = slotToPayload(slot, roster, gender);
      if (choice === null) return { error: "Choose or create every Player." };
      const name = choiceName(choice, roster);
      const known = typeof choice === "string" ? roster.find(({ id }) => id === choice) : undefined;
      if (known?.gender && known.gender !== gender) {
        return {
          error: `${label}: ${name} can't play ${DISCIPLINES[POSITION_DISCIPLINES[position]]}.`,
        };
      }
      const key = choiceKey(choice);
      const seen = listed.get(key);
      if (seen === undefined) {
        listed.set(key, { index: players.length, side, choice });
        indices.push(players.length);
        players.push(choice);
        continue;
      }
      if (seen.side !== side) return { error: `${name} can't play for both Franchises.` };
      if (indices.includes(seen.index)) {
        return { error: `${label}: a Player can't appear twice in a Match.` };
      }
      if (!sameChoice(seen.choice, choice)) {
        return { error: `${name} has a different gender or handedness in another Game.` };
      }
      indices.push(seen.index);
    }
    const [a1, a2, b1, b2] = indices as [number, number, number, number];
    matches.push({ position, team_a: [a1, a2], team_b: [b1, b2] });
  }
  return { value: { players, matches } };
}

function choiceKey(choice: PlayerChoice): string {
  if (typeof choice === "string") return `id:${choice}`;
  if ("id" in choice) return `id:${choice.id}`;
  return `new:${normalizeName(choice.name)}`;
}

function choiceName(choice: PlayerChoice, roster: readonly RosterPlayerOption[]): string {
  if (typeof choice !== "string" && "name" in choice) return choice.name;
  const id = typeof choice === "string" ? choice : choice.id;
  return roster.find((player) => player.id === id)?.name ?? "A Player";
}

function sameChoice(first: PlayerChoice, second: PlayerChoice): boolean {
  if (typeof first === "string" || typeof second === "string") return first === second;
  if ("id" in first || "id" in second) {
    return "id" in first && "id" in second && first.gender === second.gender;
  }
  return first.handedness === second.handedness && first.gender === second.gender;
}
