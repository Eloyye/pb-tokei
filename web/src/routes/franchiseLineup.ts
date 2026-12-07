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

export interface Lineup {
  slots: Record<LineupRole, PlayerSlotState>;
  /** The man and the woman who pair up in Game 3; the other two play Game 4. */
  game3: { man: Seat; woman: Seat };
}

/** One Game's Players: Team A's two seats, then Team B's. */
export type MatchupSlots = Four<PlayerSlotState>;

export const LINEUP_ROLES = {
  man1: { label: "Man 1", gender: "male", required: true },
  man2: { label: "Man 2", gender: "male", required: true },
  woman1: { label: "Woman 1", gender: "female", required: true },
  woman2: { label: "Woman 2", gender: "female", required: true },
  backupMan: { label: "Backup man", gender: "male", required: false },
  backupWoman: { label: "Backup woman", gender: "female", required: false },
} as const satisfies Record<string, { label: string; gender: Gender; required: boolean }>;

export type LineupRole = keyof typeof LINEUP_ROLES;
export const LINEUP_ROLE_KEYS = Object.keys(LINEUP_ROLES) as LineupRole[];
export const STARTING_MEN = ["man1", "man2"] as const;
export const STARTING_WOMEN = ["woman1", "woman2"] as const;

export const EMPTY_LINEUP: Lineup = {
  slots: {
    man1: EMPTY_PLAYER_SLOT,
    man2: EMPTY_PLAYER_SLOT,
    woman1: EMPTY_PLAYER_SLOT,
    woman2: EMPTY_PLAYER_SLOT,
    backupMan: EMPTY_PLAYER_SLOT,
    backupWoman: EMPTY_PLAYER_SLOT,
  },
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
export function lineupSeats(
  position: FranchisePosition,
  game3: Lineup["game3"],
): readonly [LineupRole, LineupRole] {
  switch (position) {
    case 1:
      return STARTING_MEN;
    case 2:
      return STARTING_WOMEN;
    case 3:
      return [STARTING_MEN[game3.man], STARTING_WOMEN[game3.woman]];
    case 4:
      return [STARTING_MEN[(1 - game3.man) as Seat], STARTING_WOMEN[(1 - game3.woman) as Seat]];
  }
}

/** A role follows edits to the Franchise's lineup. A PlayerSlotState belongs to this Game. */
export type MatchupAssignment = LineupRole | PlayerSlotState;
export type MatchupAssignments = Four<MatchupAssignment>;
export type Overrides = Partial<Record<FranchisePosition, MatchupAssignments>>;

export function lineupAssignments(
  position: FranchisePosition,
  lineups: Record<Side, Lineup>,
): MatchupAssignments {
  const [a1, a2] = lineupSeats(position, lineups.a.game3);
  const [b1, b2] = lineupSeats(position, lineups.b.game3);
  return [a1, a2, b1, b2];
}

export function resolveMatchup(
  [a1, a2, b1, b2]: MatchupAssignments,
  lineups: Record<Side, Lineup>,
): MatchupSlots {
  function resolve(assignment: MatchupAssignment, side: Side): PlayerSlotState {
    return typeof assignment === "string" ? lineups[side].slots[assignment] : assignment;
  }
  return [resolve(a1, "a"), resolve(a2, "a"), resolve(b1, "b"), resolve(b2, "b")];
}

export function lineupSlotNeedsValidation(role: LineupRole, slot: PlayerSlotState): boolean {
  return LINEUP_ROLES[role].required || slot.kind !== "searching" || !!slot.query.trim();
}

export const SIDE_LABELS = { a: "Franchise A", b: "Franchise B" } as const satisfies Record<
  Side,
  string
>;
export const TEAM_LABELS = { a: "Team A", b: "Team B" } as const satisfies Record<Side, string>;

/** Every lineup slot except one, labelled with its Franchise and role. */
export function lineupUsage(
  lineups: Record<Side, Lineup>,
  self: { side: Side; role: LineupRole } | null,
): OtherSlotUsage {
  return otherSlotUsage(
    SIDES.flatMap((side) =>
      LINEUP_ROLE_KEYS.flatMap((role) =>
        self?.side === side && self.role === role
          ? []
          : [
              {
                slot: lineups[side].slots[role],
                label: `${SIDE_LABELS[side]} ${LINEUP_ROLES[role].label}`,
              },
            ],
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
  lineups: Record<Side, Lineup>,
): { value: FranchiseMatchPlayers } | { error: string } {
  const lineupSides = new Map<string, Side>();
  for (const side of SIDES) {
    for (const role of LINEUP_ROLE_KEYS) {
      const choice = slotToPayload(lineups[side].slots[role], roster, LINEUP_ROLES[role].gender);
      if (choice !== null) lineupSides.set(choiceKey(choice), side);
    }
  }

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
      const lineupSide = lineupSides.get(key);
      if (lineupSide && lineupSide !== side) {
        return { error: `${name} can't play for both Franchises.` };
      }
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
