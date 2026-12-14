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
import {
  effectiveSlotGender,
  otherSlotUsage,
  type PlayerChoice,
  slotProblem,
  slotToPayload,
} from "./playerSlots";

export type Side = "a" | "b";
export type Seat = 0 | 1;
export type RosterEntryId = string;

export interface RosterEntry {
  readonly id: RosterEntryId;
  readonly gender: Gender;
  readonly role: "starter" | "backup";
  readonly slot: PlayerSlotState;
}

export type TeamSeats = readonly [RosterEntryId | null, RosterEntryId | null];

export interface GameAssignment {
  readonly a: TeamSeats;
  readonly b: TeamSeats;
}

export type GameBoard = Record<FranchisePosition, GameAssignment>;

export interface FranchiseMatchDraft {
  readonly rosters: Record<Side, readonly RosterEntry[]>;
  readonly games: GameBoard;
  readonly includeFourth: boolean;
}

export interface SeatAddress {
  readonly position: FranchisePosition;
  readonly side: Side;
  readonly seat: Seat;
}

export type BoardToken =
  | { readonly kind: "roster"; readonly side: Side; readonly entryId: RosterEntryId }
  | {
      readonly kind: "seat";
      readonly position: FranchisePosition;
      readonly side: Side;
      readonly seat: Seat;
      readonly entryId: RosterEntryId;
    };

export const SIDES: readonly Side[] = ["a", "b"];
export const SEATS: readonly Seat[] = [0, 1];

export const SIDE_LABELS = { a: "Franchise A", b: "Franchise B" } as const satisfies Record<
  Side,
  string
>;
export const TEAM_LABELS = { a: "Team A", b: "Team B" } as const satisfies Record<Side, string>;

export const DEFAULT_GAME_BOARD: GameBoard = {
  1: { a: ["w1", "w2"], b: ["w1", "w2"] },
  2: { a: ["m1", "m2"], b: ["m1", "m2"] },
  3: { a: ["w1", "m1"], b: ["w1", "m1"] },
  4: { a: ["w2", "m2"], b: ["w2", "m2"] },
};

function createStarterRoster(): readonly RosterEntry[] {
  return [
    { id: "w1", gender: "female", role: "starter", slot: EMPTY_PLAYER_SLOT },
    { id: "w2", gender: "female", role: "starter", slot: EMPTY_PLAYER_SLOT },
    { id: "m1", gender: "male", role: "starter", slot: EMPTY_PLAYER_SLOT },
    { id: "m2", gender: "male", role: "starter", slot: EMPTY_PLAYER_SLOT },
  ];
}

export function createInitialFranchiseDraft(): FranchiseMatchDraft {
  return {
    rosters: { a: createStarterRoster(), b: createStarterRoster() },
    games: DEFAULT_GAME_BOARD,
    includeFourth: true,
  };
}

export function entryLabel(entry: RosterEntry, roster: readonly RosterEntry[]): string {
  const sameGroup = roster.filter(
    (item) => item.role === entry.role && item.gender === entry.gender,
  );
  const index = sameGroup.findIndex((item) => item.id === entry.id);
  const ordinal = index >= 0 ? index + 1 : 1;
  if (entry.role === "starter") {
    return `${entry.gender === "female" ? "Woman" : "Man"} ${ordinal}`;
  }
  const base = entry.gender === "female" ? "Backup woman" : "Backup man";
  return sameGroup.length <= 1 ? base : `${base} ${ordinal}`;
}

export function seatGender(position: FranchisePosition, seat: Seat): Gender {
  const discipline = POSITION_DISCIPLINES[position];
  if (discipline === "womens_doubles") return "female";
  if (discipline === "mens_doubles") return "male";
  return seat === 0 ? "female" : "male";
}

export function seatRoleLabel(position: FranchisePosition, seat: Seat): string {
  const discipline = POSITION_DISCIPLINES[position];
  if (discipline === "womens_doubles") return `Woman ${seat + 1}`;
  if (discipline === "mens_doubles") return `Man ${seat + 1}`;
  return seat === 0 ? "Woman" : "Man";
}

export function isEntryReady(entry: RosterEntry): boolean {
  return (
    entry.slot.kind === "existing" ||
    (entry.slot.kind === "new" && entry.slot.name.trim().length > 0)
  );
}

export function entryNeedsValidation(entry: RosterEntry): boolean {
  return (
    entry.role === "starter" ||
    entry.slot.kind !== "searching" ||
    entry.slot.query.trim().length > 0
  );
}

export function assignedReadyEntry(
  draft: FranchiseMatchDraft,
  position: FranchisePosition,
  side: Side,
  seat: Seat,
): RosterEntry | undefined {
  const entryId = draft.games[position][side][seat];
  if (!entryId) return undefined;
  const entry = draft.rosters[side].find((item) => item.id === entryId);
  return entry && isEntryReady(entry) ? entry : undefined;
}

function unassignedGameError(position: FranchisePosition): string {
  return `Assign every Player in Game ${position}.`;
}

function isMixedSwapPositions(source: FranchisePosition, target: FranchisePosition): boolean {
  return (
    source !== target &&
    POSITION_DISCIPLINES[source] === "mixed_doubles" &&
    POSITION_DISCIPLINES[target] === "mixed_doubles"
  );
}

export function isMixedSwap(
  token: BoardToken,
  target: SeatAddress,
): token is Extract<BoardToken, { kind: "seat" }> {
  return token.kind === "seat" && isMixedSwapPositions(token.position, target.position);
}

export function canDropTokenOnSeat(
  token: BoardToken,
  target: SeatAddress,
  draft: FranchiseMatchDraft,
): boolean {
  if (token.side !== target.side) return false;
  if (
    !draft.includeFourth &&
    (target.position === 4 || (token.kind === "seat" && token.position === 4))
  ) {
    return false;
  }
  const entry = draft.rosters[token.side].find((item) => item.id === token.entryId);
  if (!entry || !isEntryReady(entry)) return false;
  if (entry.gender !== seatGender(target.position, target.seat)) return false;

  const targetSeats = draft.games[target.position][target.side];
  if (token.kind === "seat") {
    if (draft.games[token.position][token.side][token.seat] !== token.entryId) return false;
    if (token.position === target.position) return false;
    if (isMixedSwapPositions(token.position, target.position)) {
      return targetSeats[target.seat] !== token.entryId;
    }
    return !targetSeats.includes(token.entryId);
  }
  return !targetSeats.includes(token.entryId);
}

function setSeat(board: GameBoard, address: SeatAddress, value: RosterEntryId | null): GameBoard {
  const game = board[address.position];
  const seats = game[address.side];
  const nextSeats: TeamSeats = address.seat === 0 ? [value, seats[1]] : [seats[0], value];
  return {
    ...board,
    [address.position]: {
      ...game,
      [address.side]: nextSeats,
    },
  };
}

export function applyTokenToSeat(
  draft: FranchiseMatchDraft,
  token: BoardToken,
  target: SeatAddress,
): FranchiseMatchDraft {
  if (!canDropTokenOnSeat(token, target, draft)) return draft;
  if (isMixedSwap(token, target)) {
    const displaced = draft.games[target.position][target.side][target.seat];
    const withTarget = setSeat(draft.games, target, token.entryId);
    const withSource = setSeat(
      withTarget,
      { position: token.position, side: token.side, seat: token.seat },
      displaced,
    );
    return { ...draft, games: withSource };
  }
  return { ...draft, games: setSeat(draft.games, target, token.entryId) };
}

export function clearGameSeat(
  draft: FranchiseMatchDraft,
  target: SeatAddress,
): FranchiseMatchDraft {
  if (draft.games[target.position][target.side][target.seat] === null) return draft;
  return { ...draft, games: setSeat(draft.games, target, null) };
}

export function resetGameBoard(draft: FranchiseMatchDraft): FranchiseMatchDraft {
  return { ...draft, games: DEFAULT_GAME_BOARD };
}

export function isDefaultGameBoard(games: GameBoard): boolean {
  return FRANCHISE_POSITIONS.every((position) =>
    SIDES.every((side) =>
      SEATS.every(
        (seat) => games[position][side][seat] === DEFAULT_GAME_BOARD[position][side][seat],
      ),
    ),
  );
}

export function updateRosterSlot(
  draft: FranchiseMatchDraft,
  side: Side,
  entryId: RosterEntryId,
  nextSlot: PlayerSlotState,
): FranchiseMatchDraft {
  return {
    ...draft,
    rosters: {
      ...draft.rosters,
      [side]: draft.rosters[side].map((entry) =>
        entry.id === entryId ? { ...entry, slot: nextSlot } : entry,
      ),
    },
  };
}

export function addBackupEntry(
  draft: FranchiseMatchDraft,
  side: Side,
  gender: Gender,
): FranchiseMatchDraft {
  const prefix = gender === "female" ? "bw-" : "bm-";
  let highest = 0;
  for (const entry of draft.rosters[side]) {
    if (!entry.id.startsWith(prefix)) continue;
    const parsed = Number.parseInt(entry.id.slice(prefix.length), 10);
    if (Number.isFinite(parsed) && parsed > highest) highest = parsed;
  }
  const entry: RosterEntry = {
    id: `${prefix}${highest + 1}`,
    gender,
    role: "backup",
    slot: EMPTY_PLAYER_SLOT,
  };
  return {
    ...draft,
    rosters: {
      ...draft.rosters,
      [side]: [...draft.rosters[side], entry],
    },
  };
}

export function removeBackupEntry(
  draft: FranchiseMatchDraft,
  side: Side,
  entryId: RosterEntryId,
): FranchiseMatchDraft {
  const target = draft.rosters[side].find((entry) => entry.id === entryId);
  if (!target || target.role !== "backup") return draft;

  let games = draft.games;
  for (const position of FRANCHISE_POSITIONS) {
    for (const seat of SEATS) {
      if (games[position][side][seat] === entryId) {
        games = setSeat(games, { position, side, seat }, null);
      }
    }
  }
  return {
    ...draft,
    rosters: {
      ...draft.rosters,
      [side]: draft.rosters[side].filter((entry) => entry.id !== entryId),
    },
    games,
  };
}

export function mapRosterSlots(
  draft: FranchiseMatchDraft,
  update: (slot: PlayerSlotState) => PlayerSlotState,
): FranchiseMatchDraft {
  return {
    ...draft,
    rosters: {
      a: draft.rosters.a.map((entry) => ({ ...entry, slot: update(entry.slot) })),
      b: draft.rosters.b.map((entry) => ({ ...entry, slot: update(entry.slot) })),
    },
  };
}

export function franchisePositions(includeFourth: boolean): readonly FranchisePosition[] {
  return includeFourth ? FRANCHISE_POSITIONS : REQUIRED_FRANCHISE_POSITIONS;
}

export function entryAssignedPositions(
  games: GameBoard,
  includeFourth: boolean,
  side: Side,
  entryId: RosterEntryId,
): FranchisePosition[] {
  return franchisePositions(includeFourth).filter((position) =>
    games[position][side].includes(entryId),
  );
}

export function rosterUsage(
  rosters: Record<Side, readonly RosterEntry[]>,
  self: { side: Side; entryId: RosterEntryId } | null,
): OtherSlotUsage {
  return otherSlotUsage(
    SIDES.flatMap((side) => {
      const roster = rosters[side];
      return roster.flatMap((entry) =>
        self?.side === side && self.entryId === entry.id
          ? []
          : [
              {
                slot: entry.slot,
                label: `${SIDE_LABELS[side]} ${entryLabel(entry, roster)}`,
              },
            ],
      );
    }),
  );
}

export function validateFranchiseDraft(
  draft: FranchiseMatchDraft,
  players: readonly RosterPlayerOption[],
): string | null {
  for (const side of SIDES) {
    for (const entry of draft.rosters[side]) {
      if (!entryNeedsValidation(entry)) continue;
      const problem = slotProblem(entry.slot, {
        players,
        others: rosterUsage(draft.rosters, { side, entryId: entry.id }),
        gender: effectiveSlotGender(entry.slot, players, entry.gender),
        missing: "Choose or create every Player in both lineups.",
        duplicate: "A Player can't be in a lineup twice.",
      });
      if (problem) return problem;
    }
  }
  for (const position of franchisePositions(draft.includeFourth)) {
    for (const side of SIDES) {
      for (const seat of SEATS) {
        if (!assignedReadyEntry(draft, position, side, seat)) {
          return unassignedGameError(position);
        }
      }
    }
  }
  return null;
}

export type FranchiseMatchPlayers = Pick<CreateFranchiseMatchIn, "players" | "matches">;

/**
 * The Players and Matches to send: every Player that plays is listed once, in the order they
 * first play, and each Match names its Players by their index in that list.
 */
export function franchiseMatchPlayers(
  draft: FranchiseMatchDraft,
  roster: readonly RosterPlayerOption[],
): { value: FranchiseMatchPlayers } | { error: string } {
  const lineupSides = new Map<string, Side>();
  for (const side of SIDES) {
    for (const entry of draft.rosters[side]) {
      const choice = slotToPayload(entry.slot, roster, entry.gender);
      if (choice === null) continue;
      const key = choiceKey(choice);
      const existingSide = lineupSides.get(key);
      if (existingSide && existingSide !== side) {
        return { error: `${choiceName(choice, roster)} can't play for both Franchises.` };
      }
      lineupSides.set(key, side);
    }
  }

  const players: PlayerChoice[] = [];
  const listed = new Map<string, { index: number; side: Side; choice: PlayerChoice }>();
  const matches: CreateFranchiseMatchIn["matches"] = [];

  for (const position of franchisePositions(draft.includeFourth)) {
    const label = positionLabel(position);
    const indices: number[] = [];
    for (const side of SIDES) {
      for (const seat of SEATS) {
        const entry = assignedReadyEntry(draft, position, side, seat);
        const gender = seatGender(position, seat);
        const choice = entry ? slotToPayload(entry.slot, roster, gender) : null;
        if (!entry || choice === null) return { error: unassignedGameError(position) };

        const name = choiceName(choice, roster);
        const known =
          typeof choice === "string" ? roster.find(({ id }) => id === choice) : undefined;
        if (entry.gender !== gender || (known?.gender && known.gender !== gender)) {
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
