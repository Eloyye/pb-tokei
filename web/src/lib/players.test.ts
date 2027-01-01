import { describe, expect, it } from "vitest";
import type {
  FrameDetectionOut,
  MatchDetail,
  PlayerAnchor,
  PlayerTrackingFrameOut,
  TeamEnd,
} from "../api/client";
import {
  courtPointToImage,
  deletePlayerAnchor,
  deleteTeamEnd,
  findDetectionAtPoint,
  hideDetection,
  imagePointToCourt,
  nearTeamKeyFor,
  playerInitialsMap,
  setPlayerAnchor,
  swapTeamEnds,
  swapTeamPartners,
  teamEndAt,
  withPendingIdentities,
} from "./players";

const MATCH: Pick<MatchDetail, "team_a_id" | "team_b_id" | "team_a" | "team_b" | "players"> = {
  team_a_id: "team-a",
  team_b_id: "team-b",
  team_a: ["Anna Bright", "Anna-Leigh Waters"],
  team_b: ["Jorja Johnson", "Tyra Black"],
  players: [
    {
      id: "p-a1",
      name: "Anna Bright",
      handedness: "right",
      gender: "female",
      team_id: "team-a",
      team: "a",
    },
    {
      id: "p-a2",
      name: "Anna-Leigh Waters",
      handedness: "right",
      gender: "female",
      team_id: "team-a",
      team: "a",
    },
    {
      id: "p-b1",
      name: "Jorja Johnson",
      handedness: "right",
      gender: "female",
      team_id: "team-b",
      team: "b",
    },
    {
      id: "p-b2",
      name: "Tyra Black",
      handedness: "right",
      gender: "female",
      team_id: "team-b",
      team: "b",
    },
  ],
};

const box = (x: number, courtY: number, playerId: string | null = null): FrameDetectionOut => ({
  x1: x - 0.05,
  y1: 0.4,
  x2: x + 0.05,
  y2: 0.7,
  foot_x: x,
  foot_y: 0.7,
  score: 0.9,
  ankles_visible: true,
  feet_cropped: false,
  court_x: 0,
  court_y: courtY,
  player_id: playerId,
});
const frameWith = (detections: FrameDetectionOut[]): PlayerTrackingFrameOut => ({
  frame: 90,
  near_team_id: null,
  players: MATCH.players.map(({ id }) => ({
    player_id: id,
    position_x: null,
    position_y: null,
    position_certainty: "unknown",
    zone: null,
    settled: null,
    settled_certainty: "unknown",
    image_x: null,
    image_y: null,
    bbox: null,
    anchor_kind: null,
  })),
  detections,
});
const label = (playerId: string, x: number, frame = 90): PlayerAnchor => ({
  frame,
  player_id: playerId,
  kind: "identity",
  image_x: x,
  image_y: 0.5,
});
const names = (data: PlayerTrackingFrameOut) => data.detections.map((d) => d.player_id);

describe("players helpers", () => {
  it("resolves teamEndAt with effective-from semantics and nearTeamKeyFor", () => {
    const ends: TeamEnd[] = [
      { effective_from_frame: 100, near_team_id: "team-a" },
      { effective_from_frame: 500, near_team_id: "team-b" },
    ];
    expect(teamEndAt([], 50)).toBeUndefined();
    expect(teamEndAt(ends, 50)?.near_team_id).toBe("team-a");
    expect(teamEndAt(ends, 100)?.near_team_id).toBe("team-a");
    expect(teamEndAt(ends, 499)?.near_team_id).toBe("team-a");
    expect(teamEndAt(ends, 500)?.near_team_id).toBe("team-b");
    expect(nearTeamKeyFor(MATCH, ends, 500)).toBe("b");
    expect(nearTeamKeyFor(MATCH, [], 50, "team-b")).toBe("b");
  });

  it("computes initials and disambiguates collisions", () => {
    const map = playerInitialsMap([
      {
        id: "1",
        name: "Anna Wright",
        handedness: "right",
        gender: "female",
        team_id: "team-a",
        team: "a",
      },
      {
        id: "2",
        name: "Anna Waters",
        handedness: "right",
        gender: "female",
        team_id: "team-a",
        team: "a",
      },
      {
        id: "3",
        name: "Tyra Black",
        handedness: "right",
        gender: "female",
        team_id: "team-b",
        team: "b",
      },
    ]);
    expect(map.get("1")).toBe("AWR");
    expect(map.get("2")).toBe("AWA");
    expect(map.get("3")).toBe("TB");
  });

  it("picks the smallest detected person box containing a click", () => {
    const detections: FrameDetectionOut[] = [
      {
        x1: 0.1,
        y1: 0.1,
        x2: 0.6,
        y2: 0.9,
        foot_x: 0.35,
        foot_y: 0.9,
        score: 0.9,
        ankles_visible: true,
        feet_cropped: false,
        court_x: -2,
        court_y: -10,
        player_id: null,
      },
      {
        x1: 0.25,
        y1: 0.2,
        x2: 0.4,
        y2: 0.6,
        foot_x: 0.32,
        foot_y: 0.6,
        score: 0.85,
        ankles_visible: true,
        feet_cropped: false,
        court_x: -1,
        court_y: -7,
        player_id: null,
      },
    ];
    expect(findDetectionAtPoint(detections, { x: 0.3, y: 0.4 })).toBe(detections[1]);
    expect(findDetectionAtPoint(detections, { x: 0.9, y: 0.9 })).toBeNull();
  });

  it("seeds teamEnds on first anchor, flips on opposite end, and auto-advances selection", () => {
    const first = setPlayerAnchor([], [], MATCH, 120, "p-a1", "identity", { x: 0.3, y: 0.7 }, -10);
    expect(first.anchors).toEqual([
      { frame: 120, player_id: "p-a1", kind: "identity", image_x: 0.3, image_y: 0.7 },
    ]);
    expect(first.teamEnds).toEqual([{ effective_from_frame: 0, near_team_id: "team-a" }]);
    // One label names both partners, so the other Team comes next.
    expect(first.nextSelected).toBe("p-b1");

    // Placing Team A player clearly on the far end (y = +10) records an end flip from frame 600.
    const flipped = setPlayerAnchor(
      first.anchors,
      first.teamEnds,
      MATCH,
      600,
      "p-a1",
      "position",
      { x: 0.5, y: 0.2 },
      10,
    );
    expect(flipped.teamEnds).toEqual([
      { effective_from_frame: 0, near_team_id: "team-a" },
      { effective_from_frame: 600, near_team_id: "team-b" },
    ]);

    const removed = deletePlayerAnchor(
      flipped.anchors,
      flipped.teamEnds,
      first.anchors[0]!,
      MATCH.players,
    );
    expect(removed.anchors).toHaveLength(1);
    const removedEnd = deleteTeamEnd(removed.anchors, removed.teamEnds, 600);
    expect(removedEnd.teamEnds).toHaveLength(1);
  });

  it("hides non-Player boxes with ignore anchors that delete one at a time", () => {
    const ends: TeamEnd[] = [{ effective_from_frame: 0, near_team_id: "team-a" }];
    const anchored = setPlayerAnchor([], ends, MATCH, 90, "p-a1", "identity", { x: 0.3, y: 0.7 });
    const left = hideDetection(anchored.anchors, ends, 90, { x: 0.1, y: 0.5 });
    const right = hideDetection(left.anchors, left.teamEnds, 90, { x: 0.8, y: 0.5 });
    expect(left.message).toBe("Hid a non-Player box on frame 90");
    expect(right.teamEnds).toBe(ends);
    expect(right.anchors).toEqual([
      { frame: 90, player_id: "p-a1", kind: "identity", image_x: 0.3, image_y: 0.7 },
      { frame: 90, player_id: null, kind: "ignore", image_x: 0.1, image_y: 0.5 },
      { frame: 90, player_id: null, kind: "ignore", image_x: 0.8, image_y: 0.5 },
    ]);
    expect(hideDetection(right.anchors, ends, 90, { x: 0.8, y: 0.5 }).anchors).toBe(right.anchors);

    const shown = deletePlayerAnchor(right.anchors, ends, right.anchors[2]!, MATCH.players);
    expect(shown.message).toBe("Removed Not a player anchor on frame 90");
    expect(shown.anchors).toEqual(left.anchors);
    // Player helpers skip ignore anchors: the anchored Player still counts, the rest are free.
    expect(
      setPlayerAnchor(shown.anchors, ends, MATCH, 90, "p-a2", "identity", { x: 0.6, y: 0.7 })
        .nextSelected,
    ).toBe("p-b1");
  });

  describe("withPendingIdentities", () => {
    it("names all four Players from one label per Team", () => {
      const data = frameWith([box(0.1, -8), box(0.3, -9), box(0.6, 8), box(0.8, 9)]);
      const pending = withPendingIdentities(
        data,
        [label("p-a2", 0.1), label("p-b1", 0.8)],
        MATCH.players,
      );
      expect(names(pending)).toEqual(["p-a2", "p-a1", "p-b2", "p-b1"]);
      expect(pending.players.find((p) => p.player_id === "p-a1")).toMatchObject({
        position_y: -9,
        position_certainty: "observed",
        image_x: 0.3,
      });
    });

    it("leaves the partner unnamed when a third person stands on their side", () => {
      const data = frameWith([box(0.1, -8), box(0.3, -9), box(0.5, -20)]);
      const pending = withPendingIdentities(data, [label("p-a1", 0.1)], MATCH.players);
      expect(names(pending)).toEqual(["p-a1", null, null]);
    });

    it("still names the partner once a labeled Player's feet are moved", () => {
      const data = frameWith([box(0.1, -8), box(0.3, -9)]);
      const moved: PlayerAnchor = { ...label("p-a1", 0.1), kind: "position", image_y: 0.69 };
      expect(names(withPendingIdentities(data, [moved], MATCH.players))).toEqual(["p-a1", "p-a2"]);
      // Feet placed high in a box belong to someone standing behind it.
      expect(withPendingIdentities(data, [{ ...moved, image_y: 0.45 }], MATCH.players)).toBe(data);
    });

    it("moves both names when a label corrects swapped partners", () => {
      const data = frameWith([box(0.1, -8, "p-a1"), box(0.3, -9, "p-a2")]);
      const pending = withPendingIdentities(data, [label("p-a1", 0.3)], MATCH.players);
      expect(names(pending)).toEqual(["p-a2", "p-a1"]);
    });

    it("returns the same frame when nothing changes or the label is on another frame", () => {
      const named = frameWith([box(0.1, -8, "p-a1"), box(0.3, -9, "p-a2")]);
      expect(withPendingIdentities(named, [label("p-a1", 0.1)], MATCH.players)).toBe(named);
      expect(withPendingIdentities(named, [label("p-a2", 0.1, 50)], MATCH.players)).toBe(named);
    });
  });

  it("swaps Team partners and Team ends from playhead forward", () => {
    const frameData: PlayerTrackingFrameOut = {
      frame: 200,
      near_team_id: "team-a",
      players: [
        {
          player_id: "p-a1",
          position_x: -4,
          position_y: -8,
          position_certainty: "observed",
          zone: "frontcourt",
          settled: true,
          settled_certainty: "observed",
          image_x: 0.3,
          image_y: 0.7,
          bbox: [0.25, 0.4, 0.35, 0.72],
          anchor_kind: null,
        },
        {
          player_id: "p-a2",
          position_x: 4,
          position_y: -8,
          position_certainty: "observed",
          zone: "frontcourt",
          settled: true,
          settled_certainty: "observed",
          image_x: 0.7,
          image_y: 0.7,
          bbox: [0.65, 0.4, 0.75, 0.72],
          anchor_kind: null,
        },
      ],
      detections: [
        {
          x1: 0.25,
          y1: 0.4,
          x2: 0.35,
          y2: 0.72,
          foot_x: 0.3,
          foot_y: 0.7,
          score: 0.9,
          ankles_visible: true,
          feet_cropped: false,
          court_x: -4,
          court_y: -8,
          player_id: "p-a1",
        },
        {
          x1: 0.65,
          y1: 0.4,
          x2: 0.75,
          y2: 0.72,
          foot_x: 0.7,
          foot_y: 0.7,
          score: 0.9,
          ankles_visible: true,
          feet_cropped: false,
          court_x: 4,
          court_y: -8,
          player_id: "p-a2",
        },
      ],
    };
    const swapped = swapTeamPartners([], [], MATCH, "a", 200, frameData);
    expect(swapped.anchors).toEqual<PlayerAnchor[]>([
      { frame: 200, player_id: "p-a1", kind: "identity", image_x: 0.7, image_y: 0.7 },
      { frame: 200, player_id: "p-a2", kind: "identity", image_x: 0.3, image_y: 0.7 },
    ]);

    const endsSwapped = swapTeamEnds(
      [],
      [{ effective_from_frame: 0, near_team_id: "team-a" }],
      MATCH,
      400,
    );
    expect(endsSwapped.teamEnds).toEqual([
      { effective_from_frame: 0, near_team_id: "team-a" },
      { effective_from_frame: 400, near_team_id: "team-b" },
    ]);
  });

  it("round-trips courtPointToImage and imagePointToCourt through radial lens distortion", () => {
    const matrix = [
      [0.04, 0, 0.5],
      [0, -0.02, 0.5],
      [0, 0, 1],
    ];
    const lens = { k1: 0.09, aspect: 16 / 9 };
    const img = courtPointToImage({ x: 6, y: -12 }, matrix, lens);
    expect(img).not.toBeNull();
    const back = imagePointToCourt(img!, matrix, lens);
    expect(back).not.toBeNull();
    expect(back!.x).toBeCloseTo(6, 2);
    expect(back!.y).toBeCloseTo(-12, 2);
  });
});
