import { describe, expect, it } from "vitest";
import {
  EMPTY_LINEUP,
  franchiseMatchPlayers,
  type Lineup,
  lineupAssignments,
  lineupSeats,
  type MatchupSlots,
  resolveMatchup,
  seatGender,
} from "./franchiseLineup";
import type { PlayerSlotState } from "./PlayerField";
import type { RosterPlayerOption } from "./playerMatching";

const roster: RosterPlayerOption[] = [
  { id: "m1", name: "Ben Johns", handedness: "right", gender: "male" },
  { id: "m2", name: "Dan Kim", handedness: "right", gender: "male" },
  { id: "w1", name: "Anna Bright", handedness: "right", gender: "female" },
  { id: "w2", name: "Cara Lee", handedness: "left", gender: "female" },
  { id: "m3", name: "Gus Lane", handedness: "right", gender: "male" },
  { id: "m4", name: "Hal Moss", handedness: "left", gender: "male" },
  { id: "w3", name: "Ivy Chen", handedness: "right", gender: "female" },
  { id: "w4", name: "Jo Ruiz", handedness: "left", gender: "female" },
];

function existing(id: string): PlayerSlotState {
  return { kind: "existing", id, backfillGender: "" };
}

function newPlayer(name: string, handedness: "left" | "right"): PlayerSlotState {
  return { kind: "new", name, handedness, gender: "", confirmedNearMatch: false };
}

function lineup(ids: [string, string, string, string], game3: Lineup["game3"]): Lineup {
  return {
    slots: {
      ...EMPTY_LINEUP.slots,
      man1: existing(ids[0]),
      man2: existing(ids[1]),
      woman1: existing(ids[2]),
      woman2: existing(ids[3]),
    },
    game3,
  };
}

describe("the Games a lineup plays", () => {
  it.each([
    { game3: { man: 0, woman: 0 }, third: ["man1", "woman1"], fourth: ["man2", "woman2"] },
    { game3: { man: 0, woman: 1 }, third: ["man1", "woman2"], fourth: ["man2", "woman1"] },
    { game3: { man: 1, woman: 0 }, third: ["man2", "woman1"], fourth: ["man1", "woman2"] },
    { game3: { man: 1, woman: 1 }, third: ["man2", "woman2"], fourth: ["man1", "woman1"] },
  ] as const)("pairs $game3 in Game 3 and the others in Game 4", ({ game3, third, fourth }) => {
    expect(lineupSeats(1, game3)).toStrictEqual(["man1", "man2"]);
    expect(lineupSeats(2, game3)).toStrictEqual(["woman1", "woman2"]);
    expect(lineupSeats(3, game3)).toStrictEqual(third);
    expect(lineupSeats(4, game3)).toStrictEqual(fourth);
  });

  it("seats each Team in its Position's Discipline", () => {
    expect([seatGender(1, 0), seatGender(1, 1)]).toStrictEqual(["male", "male"]);
    expect([seatGender(2, 0), seatGender(2, 1)]).toStrictEqual(["female", "female"]);
    expect([seatGender(3, 0), seatGender(3, 1)]).toStrictEqual(["male", "female"]);
    expect([seatGender(4, 0), seatGender(4, 1)]).toStrictEqual(["male", "female"]);
  });

  it("takes Team A from Franchise A and Team B from Franchise B", () => {
    const lineups = {
      a: lineup(["m1", "m2", "w1", "w2"], { man: 1, woman: 0 }),
      b: lineup(["m3", "m4", "w3", "w4"], { man: 0, woman: 1 }),
    };
    expect(resolveMatchup(lineupAssignments(3, lineups), lineups)).toStrictEqual([
      existing("m2"),
      existing("w1"),
      existing("m3"),
      existing("w4"),
    ]);
  });
});

describe("the Players and Matches sent", () => {
  const game1: MatchupSlots = [existing("m1"), existing("m2"), existing("m3"), existing("m4")];
  const emptyLineups = { a: EMPTY_LINEUP, b: EMPTY_LINEUP };

  it("lists a Player once however many Games they play", () => {
    const zoe = newPlayer("Zoe Park", "left");
    const result = franchiseMatchPlayers(
      [
        { position: 2, slots: [existing("w1"), existing("w2"), existing("w3"), zoe] },
        { position: 3, slots: [existing("m1"), existing("w1"), existing("m3"), zoe] },
      ],
      roster,
      emptyLineups,
    );
    expect(result).toStrictEqual({
      value: {
        players: [
          "w1",
          "w2",
          "w3",
          { name: "Zoe Park", handedness: "left", gender: "female" },
          "m1",
          "m3",
        ],
        matches: [
          { position: 2, team_a: [0, 1], team_b: [2, 3] },
          { position: 3, team_a: [4, 0], team_b: [5, 3] },
        ],
      },
    });
  });

  it.each([
    {
      error: "Game 1 · Men's Doubles: a Player can't appear twice in a Match.",
      slots: [existing("m1"), existing("m1"), existing("m3"), existing("m4")],
    },
    {
      error: "Game 1 · Men's Doubles: Anna Bright can't play Men's Doubles.",
      slots: [existing("m1"), existing("w1"), existing("m3"), existing("m4")],
    },
  ] as const)("refuses a Game where $error", ({ error, slots }) => {
    expect(franchiseMatchPlayers([{ position: 1, slots }], roster, emptyLineups)).toStrictEqual({
      error,
    });
  });

  it("refuses a Player on both Franchises", () => {
    const result = franchiseMatchPlayers(
      [
        { position: 1, slots: game1 },
        { position: 3, slots: [existing("m3"), existing("w1"), existing("m1"), existing("w3")] },
      ],
      roster,
      emptyLineups,
    );
    expect(result).toStrictEqual({ error: "Gus Lane can't play for both Franchises." });
  });

  it("refuses a newly entered backup who is assigned to the opposing Franchise", () => {
    const lineups = {
      ...emptyLineups,
      a: {
        ...EMPTY_LINEUP,
        slots: { ...EMPTY_LINEUP.slots, backupWoman: newPlayer("Nora Hall", "left") },
      },
    };
    const result = franchiseMatchPlayers(
      [
        {
          position: 3,
          slots: [existing("m1"), existing("w1"), existing("m3"), newPlayer("NORA HALL", "left")],
        },
      ],
      roster,
      lineups,
    );
    expect(result).toStrictEqual({ error: "NORA HALL can't play for both Franchises." });
  });

  it("refuses a new Player entered with different handedness", () => {
    const result = franchiseMatchPlayers(
      [
        {
          position: 2,
          slots: [newPlayer("Zoe Park", "left"), existing("w1"), existing("w3"), existing("w4")],
        },
        {
          position: 3,
          slots: [existing("m1"), newPlayer(" zoe park ", "right"), existing("m3"), existing("w3")],
        },
      ],
      roster,
      emptyLineups,
    );
    expect(result).toStrictEqual({
      error: "zoe park has a different gender or handedness in another Game.",
    });
  });
});
