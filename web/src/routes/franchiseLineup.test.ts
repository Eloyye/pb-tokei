import { describe, expect, it } from "vitest";
import {
  addBackupEntry,
  applyTokenToSeat,
  canDropTokenOnSeat,
  clearGameSeat,
  createInitialFranchiseDraft,
  DEFAULT_GAME_BOARD,
  entryAssignedPositions,
  entryLabel,
  type FranchiseMatchDraft,
  franchiseMatchPlayers,
  isDefaultGameBoard,
  removeBackupEntry,
  resetGameBoard,
  seatGender,
  updateRosterSlot,
  validateFranchiseDraft,
} from "./franchiseLineup";
import type { PlayerSlotState } from "./PlayerField";
import type { RosterPlayerOption } from "./playerMatching";

const roster: RosterPlayerOption[] = [
  { id: "w1", name: "Anna Bright", handedness: "right", gender: "female" },
  { id: "w2", name: "Cara Lee", handedness: "left", gender: "female" },
  { id: "m1", name: "Ben Johns", handedness: "right", gender: "male" },
  { id: "m2", name: "Dan Kim", handedness: "right", gender: "male" },
  { id: "w3", name: "Ivy Chen", handedness: "right", gender: "female" },
  { id: "w4", name: "Jo Ruiz", handedness: "left", gender: "female" },
  { id: "m3", name: "Gus Lane", handedness: "right", gender: "male" },
  { id: "m4", name: "Hal Moss", handedness: "left", gender: "male" },
  { id: "w5", name: "Kira Park", handedness: "right", gender: "female" },
  { id: "m5", name: "Leo Vance", handedness: "left", gender: "male" },
];

function existing(id: string): PlayerSlotState {
  return { kind: "existing", id, backfillGender: "" };
}

function newPlayer(name: string, handedness: "left" | "right"): PlayerSlotState {
  return { kind: "new", name, handedness, gender: "", confirmedNearMatch: false };
}

function filledDraft(): FranchiseMatchDraft {
  let draft = createInitialFranchiseDraft();
  draft = updateRosterSlot(draft, "a", "w1", existing("w1"));
  draft = updateRosterSlot(draft, "a", "w2", existing("w2"));
  draft = updateRosterSlot(draft, "a", "m1", existing("m1"));
  draft = updateRosterSlot(draft, "a", "m2", existing("m2"));
  draft = updateRosterSlot(draft, "b", "w1", existing("w3"));
  draft = updateRosterSlot(draft, "b", "w2", existing("w4"));
  draft = updateRosterSlot(draft, "b", "m1", existing("m3"));
  draft = updateRosterSlot(draft, "b", "m2", existing("m4"));
  return draft;
}

describe("initial MLP order and labels", () => {
  it("starts with Women first, Game 1 Women's Doubles, Game 2 Men's Doubles, and Mixed in Games 3 and 4", () => {
    const draft = createInitialFranchiseDraft();
    expect(draft.rosters.a.map((entry) => [entry.id, entry.gender, entry.role])).toStrictEqual([
      ["w1", "female", "starter"],
      ["w2", "female", "starter"],
      ["m1", "male", "starter"],
      ["m2", "male", "starter"],
    ]);
    expect(draft.games).toStrictEqual(DEFAULT_GAME_BOARD);
    expect(draft.games[1]).toStrictEqual({ a: ["w1", "w2"], b: ["w1", "w2"] });
    expect(draft.games[2]).toStrictEqual({ a: ["m1", "m2"], b: ["m1", "m2"] });
    expect(draft.games[3]).toStrictEqual({ a: ["w1", "m1"], b: ["w1", "m1"] });
    expect(draft.games[4]).toStrictEqual({ a: ["w2", "m2"], b: ["w2", "m2"] });
    expect(draft.includeFourth).toBe(true);
    expect(isDefaultGameBoard(draft.games)).toBe(true);
  });

  it("seats each Team in its Position's Discipline with Women first in Mixed Doubles", () => {
    expect([seatGender(1, 0), seatGender(1, 1)]).toStrictEqual(["female", "female"]);
    expect([seatGender(2, 0), seatGender(2, 1)]).toStrictEqual(["male", "male"]);
    expect([seatGender(3, 0), seatGender(3, 1)]).toStrictEqual(["female", "male"]);
    expect([seatGender(4, 0), seatGender(4, 1)]).toStrictEqual(["female", "male"]);
  });

  it("numbers backup entries only when a Franchise has more than one of that gender", () => {
    let draft = createInitialFranchiseDraft();
    expect(draft.rosters.a.map((entry) => entryLabel(entry, draft.rosters.a))).toStrictEqual([
      "Woman 1",
      "Woman 2",
      "Man 1",
      "Man 2",
    ]);

    draft = addBackupEntry(draft, "a", "female");
    draft = addBackupEntry(draft, "a", "male");
    expect(
      draft.rosters.a.slice(4).map((entry) => entryLabel(entry, draft.rosters.a)),
    ).toStrictEqual(["Backup woman", "Backup man"]);

    draft = addBackupEntry(draft, "a", "female");
    expect(
      draft.rosters.a.slice(4).map((entry) => entryLabel(entry, draft.rosters.a)),
    ).toStrictEqual(["Backup woman 1", "Backup man", "Backup woman 2"]);
  });
});

describe("drag-and-drop eligibility and board updates", () => {
  it("accepts valid roster drops and rejects wrong gender, opposing Franchise, same-game duplicates, and unready entries", () => {
    let draft = filledDraft();
    draft = addBackupEntry(draft, "a", "female");
    draft = updateRosterSlot(draft, "a", "bw-1", existing("w5"));
    draft = addBackupEntry(draft, "a", "male");

    const backupWoman = { kind: "roster", side: "a", entryId: "bw-1" } as const;
    expect(canDropTokenOnSeat(backupWoman, { position: 1, side: "a", seat: 1 }, draft)).toBe(true);
    const updated = applyTokenToSeat(draft, backupWoman, { position: 1, side: "a", seat: 1 });
    expect(updated.games[1].a).toStrictEqual(["w1", "bw-1"]);
    expect(isDefaultGameBoard(updated.games)).toBe(false);

    const man = { kind: "roster", side: "a", entryId: "m1" } as const;
    expect(canDropTokenOnSeat(man, { position: 1, side: "a", seat: 0 }, draft)).toBe(false);
    expect(canDropTokenOnSeat(man, { position: 3, side: "a", seat: 0 }, draft)).toBe(false);

    expect(canDropTokenOnSeat(backupWoman, { position: 1, side: "b", seat: 0 }, draft)).toBe(false);

    const w1 = { kind: "roster", side: "a", entryId: "w1" } as const;
    expect(canDropTokenOnSeat(w1, { position: 1, side: "a", seat: 1 }, draft)).toBe(false);
    expect(canDropTokenOnSeat(w1, { position: 1, side: "a", seat: 0 }, draft)).toBe(false);

    const emptyBackupMan = { kind: "roster", side: "a", entryId: "bm-1" } as const;
    expect(canDropTokenOnSeat(emptyBackupMan, { position: 2, side: "a", seat: 0 }, draft)).toBe(
      false,
    );

    expect(applyTokenToSeat(draft, man, { position: 1, side: "a", seat: 0 })).toBe(draft);
  });

  it("swaps Mixed Doubles seats between Game 3 and Game 4, and copies from Gender Doubles into Mixed", () => {
    const draft = filledDraft();
    const game4Woman = {
      kind: "seat",
      position: 4,
      side: "a",
      seat: 0,
      entryId: "w2",
    } as const;
    expect(canDropTokenOnSeat(game4Woman, { position: 3, side: "a", seat: 0 }, draft)).toBe(true);
    const swapped = applyTokenToSeat(draft, game4Woman, { position: 3, side: "a", seat: 0 });
    expect(swapped.games[3].a).toStrictEqual(["w2", "m1"]);
    expect(swapped.games[4].a).toStrictEqual(["w1", "m2"]);

    const game1Woman1 = {
      kind: "seat",
      position: 1,
      side: "a",
      seat: 0,
      entryId: "w1",
    } as const;
    expect(canDropTokenOnSeat(game1Woman1, { position: 1, side: "a", seat: 1 }, draft)).toBe(false);

    const game1Woman2 = {
      kind: "seat",
      position: 1,
      side: "a",
      seat: 1,
      entryId: "w2",
    } as const;
    expect(canDropTokenOnSeat(game1Woman2, { position: 3, side: "a", seat: 0 }, draft)).toBe(true);
    const copied = applyTokenToSeat(draft, game1Woman2, { position: 3, side: "a", seat: 0 });
    expect(copied.games[1].a).toStrictEqual(["w1", "w2"]);
    expect(copied.games[3].a).toStrictEqual(["w2", "m1"]);
    expect(copied.games[4].a).toStrictEqual(["w2", "m2"]);

    expect(
      canDropTokenOnSeat(
        { kind: "seat", position: 4, side: "a", seat: 0, entryId: "w2" },
        { position: 3, side: "a", seat: 0 },
        copied,
      ),
    ).toBe(false);
  });

  it("adds monotonic backup IDs, clears seats when a backup is removed, and resets Games", () => {
    let draft = filledDraft();
    draft = addBackupEntry(draft, "a", "female");
    draft = addBackupEntry(draft, "a", "female");
    expect(draft.rosters.a.slice(4).map((entry) => entry.id)).toStrictEqual(["bw-1", "bw-2"]);

    draft = updateRosterSlot(draft, "a", "bw-1", existing("w5"));
    draft = applyTokenToSeat(
      draft,
      { kind: "roster", side: "a", entryId: "bw-1" },
      { position: 3, side: "a", seat: 0 },
    );
    expect(entryAssignedPositions(draft.games, true, "a", "bw-1")).toStrictEqual([3]);
    expect(entryAssignedPositions(draft.games, true, "a", "w1")).toStrictEqual([1]);

    draft = removeBackupEntry(draft, "a", "bw-1");
    expect(draft.rosters.a.map((entry) => entry.id)).toStrictEqual([
      "w1",
      "w2",
      "m1",
      "m2",
      "bw-2",
    ]);
    expect(draft.games[3].a).toStrictEqual([null, "m1"]);

    draft = addBackupEntry(draft, "a", "female");
    expect(draft.rosters.a.at(-1)?.id).toBe("bw-3");

    expect(removeBackupEntry(draft, "a", "w1")).toBe(draft);

    draft = clearGameSeat(draft, { position: 1, side: "b", seat: 1 });
    expect(draft.games[1].b).toStrictEqual(["w1", null]);
    draft = resetGameBoard(draft);
    expect(isDefaultGameBoard(draft.games)).toBe(true);
  });
});

describe("validation and Franchise Match payloads", () => {
  it("lists each participating Player once in Women-first order and omits unused backups", () => {
    let draft = filledDraft();
    draft = updateRosterSlot(draft, "b", "w2", newPlayer("Zoe Park", "left"));
    draft = addBackupEntry(draft, "a", "female");
    draft = updateRosterSlot(draft, "a", "bw-1", existing("w5"));
    draft = addBackupEntry(draft, "b", "male");
    draft = updateRosterSlot(draft, "b", "bm-1", existing("m5"));
    draft = applyTokenToSeat(
      draft,
      { kind: "roster", side: "a", entryId: "bw-1" },
      { position: 3, side: "a", seat: 0 },
    );
    draft = applyTokenToSeat(
      draft,
      { kind: "roster", side: "a", entryId: "bw-1" },
      { position: 4, side: "a", seat: 0 },
    );

    expect(validateFranchiseDraft(draft, roster)).toBeNull();
    expect(franchiseMatchPlayers(draft, roster)).toStrictEqual({
      value: {
        players: [
          "w1",
          "w2",
          "w3",
          { name: "Zoe Park", handedness: "left", gender: "female" },
          "m1",
          "m2",
          "m3",
          "m4",
          "w5",
        ],
        matches: [
          { position: 1, team_a: [0, 1], team_b: [2, 3] },
          { position: 2, team_a: [4, 5], team_b: [6, 7] },
          { position: 3, team_a: [8, 4], team_b: [2, 6] },
          { position: 4, team_a: [8, 5], team_b: [3, 7] },
        ],
      },
    });
  });

  it("blocks empty Game seats, cleared backups still in Games, and missing starters", () => {
    const draft = filledDraft();
    expect(
      validateFranchiseDraft(clearGameSeat(draft, { position: 3, side: "a", seat: 0 }), roster),
    ).toBe("Assign every Player in Game 3.");

    let withBackup = addBackupEntry(draft, "a", "female");
    withBackup = updateRosterSlot(withBackup, "a", "bw-1", existing("w5"));
    withBackup = applyTokenToSeat(
      withBackup,
      { kind: "roster", side: "a", entryId: "bw-1" },
      { position: 4, side: "a", seat: 0 },
    );
    const clearedBackup = updateRosterSlot(withBackup, "a", "bw-1", {
      kind: "searching",
      query: "",
    });
    expect(validateFranchiseDraft(clearedBackup, roster)).toBe("Assign every Player in Game 4.");

    const missingStarter = updateRosterSlot(draft, "b", "m1", { kind: "searching", query: "" });
    expect(validateFranchiseDraft(missingStarter, roster)).toBe(
      "Choose or create every Player in both lineups.",
    );
  });

  it("refuses duplicate Players in one Game, wrong-gender roster entries, and cross-Franchise Players", () => {
    const draft = filledDraft();
    const sameGameDup: FranchiseMatchDraft = {
      ...draft,
      games: { ...draft.games, 1: { a: ["w1", "w1"], b: ["w1", "w2"] } },
    };
    expect(franchiseMatchPlayers(sameGameDup, roster)).toStrictEqual({
      error: "Game 1 · Women's Doubles: a Player can't appear twice in a Match.",
    });

    const wrongGender = updateRosterSlot(draft, "a", "w2", existing("m1"));
    expect(franchiseMatchPlayers(wrongGender, roster)).toStrictEqual({
      error: "Game 1 · Women's Doubles: Ben Johns can't play Women's Doubles.",
    });

    const bothFranchises = updateRosterSlot(draft, "b", "w1", existing("w1"));
    expect(franchiseMatchPlayers(bothFranchises, roster)).toStrictEqual({
      error: "Anna Bright can't play for both Franchises.",
    });
  });
});
