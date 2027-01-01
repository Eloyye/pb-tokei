import { describe, expect, it } from "vitest";
import type { Game, PlaySegment, RallyEntry } from "../api/client";
import { annotateKeyAction, segmentKeyAction } from "../lib/keymap";
import { newRally } from "../lib/rallyLog";
import type { PendingSegment } from "../lib/segments";
import { contextMenuItems, type ContextMenuTarget } from "./contextMenuItems";

const targets: ContextMenuTarget[] = [
  { kind: "rally", game: 0, rally: 0 },
  { kind: "shot", game: 0, rally: 0, entry: 0 },
  { kind: "gap", game: 0, rally: 0, entry: 1 },
  { kind: "segment", segment: { start_frame: 10, end_frame: 40, camera_view: "main" } },
  { kind: "game", game: 0 },
  { kind: "games" },
  { kind: "lane" },
];

it.each(targets)("matches the displayed $kind shortcuts to the keymap", (target) => {
  const entries: (RallyEntry | undefined)[] =
    target.kind === "gap"
      ? [
          { type: "gap", missing: "odd" },
          { type: "gap", missing: "even" },
        ]
      : [undefined];
  const rallies = [newRally(1, 10), { ...newRally(1, 10), status: "done" as const }];
  for (const [entry, rally] of entries.flatMap((e) => rallies.map((r) => [e, r] as const))) {
    const items = contextMenuItems(target, {
      workspace: target.kind === "segment" ? "calibrate" : "annotate",
      hasVideo: true,
      frame: 20,
      games: [{ number: 1, start_frame: null, end_frame: null, rallies: [rally] }],
      rally,
      entry,
      pending: { start: 5, camera_view: "main" },
      selectedSegment: { start_frame: 10, end_frame: 40, camera_view: "main" },
    });
    for (const { label, command, shortcut } of items) {
      if (command.kind !== "annotate" && command.kind !== "segment") continue;
      // Keyboard Shift+O follows the pending/playhead segment, never the selected clip.
      if (label === "End selected Play Segment at playhead") continue;
      // Un-Done deliberately has no key, so Enter stays one-way (#133; tested below).
      if (command.kind === "annotate" && command.action.type === "undone") continue;
      // Merging and deleting a Game and adding an Adjustment are menu-only.
      if (
        command.kind === "annotate" &&
        /^((merge|delete)Game|addAdjustment)$/.test(command.action.type)
      ) {
        continue;
      }
      expect(shortcut).toBeDefined();
      for (const alias of shortcut!.split(" ")) {
        const keys = alias.split("+");
        const key = keys.at(-1)!;
        const code = /^[A-Z]$/.test(key) ? `Key${key}` : /^\d$/.test(key) ? `Digit${key}` : key;
        const event = {
          key,
          code,
          shiftKey: keys.includes("Shift"),
          altKey: false,
          ctrlKey: keys.includes("Control"),
          metaKey: keys.includes("Meta"),
        };
        const parseKey = command.kind === "annotate" ? annotateKeyAction : segmentKeyAction;
        expect(parseKey(event)).toEqual(command.action);
      }
    }
  }
});

describe("Mark Done / Mark In progress", () => {
  const target: ContextMenuTarget = { kind: "rally", game: 0, rally: 0 };
  const labels = (rally: ReturnType<typeof newRally>, workspace: "annotate" | "review") =>
    contextMenuItems(target, {
      workspace,
      hasVideo: true,
      frame: 20,
      games: [{ number: 1, start_frame: null, end_frame: null, rallies: [rally] }],
      rally,
      entry: undefined,
    });

  it("offers Mark In progress, with no shortcut, instead of Mark Done on a Done Rally", () => {
    const done = { ...newRally(1, 10), status: "done" as const };
    const items = labels(done, "annotate");
    expect(items.some((item) => item.label === "Mark Done")).toBe(false);
    const undone = items.find((item) => item.label === "Mark In progress")!;
    expect(undone.command).toEqual({ kind: "annotate", action: { type: "undone" } });
    expect(undone.shortcut).toBeUndefined();
    expect(undone.disabledReason).toBeUndefined();
    expect(
      labels(done, "review").find((item) => item.label === "Mark In progress")!.disabledReason,
    ).toBe("Available in Annotate");
  });

  it("offers Mark Done on a Rally that is not Done", () => {
    const items = labels(newRally(1, 10), "annotate");
    expect(items.find((item) => item.label === "Mark Done")!.shortcut).toBe("Enter");
    expect(items.some((item) => item.label === "Mark In progress")).toBe(false);
  });
});

describe("Split Rally menu item availability", () => {
  const target: ContextMenuTarget = { kind: "rally", game: 0, rally: 0 };
  const splitItem = (options: Parameters<typeof contextMenuItems>[1]) =>
    contextMenuItems(target, options).find((item) => item.label === "Split Rally at playhead")!;

  it("enables Split Rally in Annotate when start < frame <= end and explains why otherwise", () => {
    const rally = { ...newRally(1, 100), end_frame: 300 };
    const games: Game[] = [{ number: 1, start_frame: null, end_frame: null, rallies: [rally] }];
    const at = (frame: number, overrides: Partial<Parameters<typeof contextMenuItems>[1]> = {}) =>
      splitItem({
        workspace: "annotate",
        hasVideo: true,
        frame,
        games,
        rally,
        entry: undefined,
        ...overrides,
      });

    expect(at(101).disabledReason).toBeUndefined();
    expect(at(300).disabledReason).toBeUndefined();
    expect(at(100).disabledReason).toBe("Move the playhead past this Rally’s start (frame 100)");
    expect(at(301).disabledReason).toBe(
      "Move the playhead to or before this Rally’s end (frame 300)",
    );
    expect(at(200, { hasVideo: false }).disabledReason).toBe("Load the video first");
    expect(at(200, { workspace: "review" }).disabledReason).toBe("Available in Annotate");
    expect(at(200, { workspace: "calibrate" }).disabledReason).toBe("Available in Annotate");

    const unseen = newRally(1);
    expect(
      at(200, {
        games: [{ number: 1, start_frame: null, end_frame: null, rallies: [unseen] }],
        rally: unseen,
      }).disabledReason,
    ).toBe("An Unseen Rally has no frames");
  });

  it("checks later Rallies when splitting an open-ended Rally", () => {
    const open = newRally(1, 100);
    const next = { ...newRally(2, 500), end_frame: 700 };
    const games: Game[] = [
      { number: 1, start_frame: null, end_frame: null, rallies: [open, next] },
    ];
    expect(
      splitItem({
        workspace: "annotate",
        hasVideo: true,
        frame: 499,
        games,
        rally: open,
        entry: undefined,
      }).disabledReason,
    ).toBeUndefined();
    expect(
      splitItem({
        workspace: "annotate",
        hasVideo: true,
        frame: 500,
        games,
        rally: open,
        entry: undefined,
      }).disabledReason,
    ).toBe("Rallies can't overlap: G1 R2 starts at frame 500");
  });

  it("evaluates Split Rally bounds against a non-zero Game and Rally target", () => {
    const g2r2 = newRally(2, 400);
    const g2r3 = { ...newRally(3, 600), end_frame: 750 };
    const games: Game[] = [
      {
        number: 1,
        start_frame: null,
        end_frame: null,
        rallies: [{ ...newRally(1, 10), end_frame: 100 }],
      },
      {
        number: 2,
        start_frame: null,
        end_frame: null,
        rallies: [{ ...newRally(1, 200), end_frame: 300 }, g2r2, g2r3],
      },
    ];
    const g2r2Target: ContextMenuTarget = { kind: "rally", game: 1, rally: 1 };
    const at = (frame: number) =>
      contextMenuItems(g2r2Target, {
        workspace: "annotate",
        hasVideo: true,
        frame,
        games,
        rally: g2r2,
        entry: undefined,
      }).find((item) => item.label === "Split Rally at playhead")!;

    expect(at(400).disabledReason).toBe("Move the playhead past this Rally’s start (frame 400)");
    expect(at(500).disabledReason).toBeUndefined();
    expect(at(600).disabledReason).toBe("Rallies can't overlap: G2 R3 starts at frame 600");
  });
});

describe("Game menus (ADR 0017)", () => {
  const games: Game[] = [
    {
      number: 1,
      start_frame: 0,
      end_frame: 499,
      rallies: [{ ...newRally(1, 100), end_frame: 300 }],
    },
    { number: 2, start_frame: 500, end_frame: 999, rallies: [] },
  ];
  const items = (target: ContextMenuTarget, frame: number, hasVideo = true) =>
    contextMenuItems(target, {
      workspace: "annotate",
      hasVideo,
      frame,
      lastFrame: 999,
      games,
      rally: undefined,
      entry: undefined,
    }).map(({ label, disabledReason, command }) => ({
      label,
      disabledReason,
      type: command.kind === "annotate" ? command.action.type : command.kind,
    }));

  it("offers Start Game N + 1, Merge into previous Game and Delete Game on a Game", () => {
    expect(items({ kind: "game", game: 1 }, 400)).toEqual([
      { label: "Start Game 2 at playhead", disabledReason: undefined, type: "nextGame" },
      { label: "Merge into previous Game", disabledReason: undefined, type: "mergeGame" },
      { label: "Delete Game", disabledReason: undefined, type: "deleteGame" },
      { label: "Add Adjustment", disabledReason: undefined, type: "addAdjustment" },
    ]);
    expect(items({ kind: "game", game: 0 }, 400).map((i) => i.disabledReason)).toEqual([
      undefined,
      "Game 1 has no previous Game",
      "Game 1 still has Rallies",
      undefined,
    ]);
    expect(items({ kind: "game", game: 0 }, 400).at(-1)?.label).toBe(
      "Add Adjustment before Rally 1",
    );
  });

  it("adds an Adjustment after the Rally the menu is on", () => {
    const item = contextMenuItems(
      { kind: "rally", game: 0, rally: 2 },
      {
        workspace: "annotate",
        hasVideo: true,
        frame: 0,
        games: [],
        rally: newRally(3, 10),
        entry: undefined,
      },
    ).find((i) => i.label === "Add Adjustment after this Rally");
    expect(item?.command).toEqual({
      kind: "annotate",
      action: { type: "addAdjustment", game: 0, afterRally: 3 },
    });
  });

  it("says why the next Game can't start inside a Rally or without video", () => {
    expect(items({ kind: "games" }, 200)).toEqual([
      {
        label: "Start Game 2 at playhead",
        disabledReason:
          "The playhead (frame 200) is inside G1 R1 (frames 100–300): move it to the Rally's start or past its end",
        type: "nextGame",
      },
    ]);
    expect(items({ kind: "games" }, 700)[0]!.label).toBe("Start Game 3 at playhead");
    expect(items({ kind: "games" }, 700, false)[0]!.disabledReason).toBe("Load the video first");
  });
});

describe("Timeline lane menu items", () => {
  type Context = Parameters<typeof contextMenuItems>[1];
  const segment: PlaySegment = { start_frame: 100, end_frame: 200, camera_view: "main" };
  const pending: PendingSegment = { start: 300, camera_view: "sideline" };
  const rally = { ...newRally(1, 100), end_frame: 250 };

  const laneItems = (overrides: Partial<Context> = {}) =>
    contextMenuItems(
      { kind: "lane" },
      {
        workspace: "calibrate",
        hasVideo: true,
        frame: 350,
        games: [{ number: 1, start_frame: null, end_frame: null, rallies: [rally] }],
        rally: undefined,
        entry: undefined,
        ...overrides,
      },
    );

  const itemByLabel = (label: string, overrides: Partial<Context> = {}) =>
    laneItems(overrides).find((item) => item.label === label);

  it("omits conditional end items when nothing is pending or selected", () => {
    expect(laneItems().map((item) => item.label)).toEqual([
      "Fit Rally",
      "Fit video",
      "Rally start at playhead",
      "Play Segment start at playhead",
    ]);
  });

  it("offers Play Segment start at playhead in Calibrate and explains when disabled", () => {
    const enabled = itemByLabel("Play Segment start at playhead", { workspace: "calibrate" })!;
    expect(enabled.shortcut).toBe("Shift+I");
    expect(enabled.command).toEqual({ kind: "segment", action: { type: "markIn" } });
    expect(enabled.disabledReason).toBeUndefined();

    expect(
      itemByLabel("Play Segment start at playhead", { workspace: "annotate" })!.disabledReason,
    ).toBe("Available in Calibrate");
    expect(
      itemByLabel("Play Segment start at playhead", { workspace: "review" })!.disabledReason,
    ).toBe("Available in Calibrate");
    expect(
      itemByLabel("Play Segment start at playhead", { workspace: "calibrate", hasVideo: false })!
        .disabledReason,
    ).toBe("Load the video first");
  });

  it("offers End pending Play Segment at playhead when a segment is pending", () => {
    expect(itemByLabel("End pending Play Segment at playhead")).toBeUndefined();

    const forward = itemByLabel("End pending Play Segment at playhead", { pending, frame: 350 })!;
    expect(forward.shortcut).toBe("Shift+O");
    expect(forward.command).toEqual({ kind: "segment", action: { type: "markOut" } });
    expect(forward.disabledReason).toBeUndefined();

    // Closing a pending Play Segment works backwards too (markOut uses min/max).
    expect(
      itemByLabel("End pending Play Segment at playhead", { pending, frame: 250 })!.disabledReason,
    ).toBeUndefined();

    expect(
      itemByLabel("End pending Play Segment at playhead", { pending, workspace: "annotate" })!
        .disabledReason,
    ).toBe("Available in Calibrate");
    expect(
      itemByLabel("End pending Play Segment at playhead", { pending, workspace: "review" })!
        .disabledReason,
    ).toBe("Available in Calibrate");
    expect(
      itemByLabel("End pending Play Segment at playhead", { pending, hasVideo: false })!
        .disabledReason,
    ).toBe("Load the video first");
  });

  it("offers End selected Play Segment at playhead with start-frame and workspace guards", () => {
    expect(itemByLabel("End selected Play Segment at playhead")).toBeUndefined();

    const atStart = itemByLabel("End selected Play Segment at playhead", {
      selectedSegment: segment,
      frame: 100,
    })!;
    expect(atStart.shortcut).toBeUndefined();
    expect(atStart.command).toEqual({
      kind: "segment",
      action: { type: "markOut" },
      segment,
    });
    expect(atStart.disabledReason).toBeUndefined();

    expect(
      itemByLabel("End selected Play Segment at playhead", {
        selectedSegment: segment,
        frame: 250,
      })!.disabledReason,
    ).toBeUndefined();

    expect(
      itemByLabel("End selected Play Segment at playhead", {
        selectedSegment: segment,
        frame: 99,
      })!.disabledReason,
    ).toBe("Move the playhead to or after this Play Segment’s start");

    expect(
      itemByLabel("End selected Play Segment at playhead", {
        selectedSegment: segment,
        workspace: "annotate",
        frame: 99,
      })!.disabledReason,
    ).toBe("Available in Calibrate");
    expect(
      itemByLabel("End selected Play Segment at playhead", {
        selectedSegment: segment,
        workspace: "review",
      })!.disabledReason,
    ).toBe("Available in Calibrate");
    expect(
      itemByLabel("End selected Play Segment at playhead", {
        selectedSegment: segment,
        hasVideo: false,
        frame: 99,
      })!.disabledReason,
    ).toBe("Load the video first");
  });

  it("keeps End pending and End selected Play Segment distinct when both are active", () => {
    const items = laneItems({ pending, selectedSegment: segment, frame: 250 });
    const endPending = items.find((item) => item.label === "End pending Play Segment at playhead")!;
    const endSelected = items.find(
      (item) => item.label === "End selected Play Segment at playhead",
    )!;
    expect(endPending.command).toEqual({ kind: "segment", action: { type: "markOut" } });
    expect(endSelected.command).toEqual({
      kind: "segment",
      action: { type: "markOut" },
      segment,
    });
  });

  it("offers End selected Rally at playhead with workspace, video, unframed and start guards", () => {
    expect(
      itemByLabel("End selected Rally at playhead", { workspace: "annotate" }),
    ).toBeUndefined();

    const enabled = itemByLabel("End selected Rally at playhead", {
      workspace: "annotate",
      rally,
      frame: 100,
    })!;
    expect(enabled.shortcut).toBe("Shift+O");
    expect(enabled.command).toEqual({ kind: "annotate", action: { type: "rallyEnd" } });
    expect(enabled.disabledReason).toBeUndefined();

    expect(
      itemByLabel("End selected Rally at playhead", {
        workspace: "annotate",
        rally: newRally(1, 100),
        frame: 200,
      })!.disabledReason,
    ).toBeUndefined();

    expect(
      itemByLabel("End selected Rally at playhead", {
        workspace: "annotate",
        rally,
        frame: 99,
      })!.disabledReason,
    ).toBe("Move the playhead to or after this Rally’s start");

    const unseen = newRally(1);
    expect(
      itemByLabel("End selected Rally at playhead", {
        workspace: "annotate",
        games: [{ number: 1, start_frame: null, end_frame: null, rallies: [unseen] }],
        rally: unseen,
        frame: 200,
      })!.disabledReason,
    ).toBe("Select a framed Rally first");

    expect(
      itemByLabel("End selected Rally at playhead", {
        workspace: "calibrate",
        rally,
        frame: 99,
      })!.disabledReason,
    ).toBe("Available in Annotate");
    expect(
      itemByLabel("End selected Rally at playhead", {
        workspace: "review",
        rally,
      })!.disabledReason,
    ).toBe("Available in Annotate");
    expect(
      itemByLabel("End selected Rally at playhead", {
        workspace: "annotate",
        hasVideo: false,
        rally,
        frame: 99,
      })!.disabledReason,
    ).toBe("Load the video first");
  });

  it("guards Rally end at playhead on the Rally menu when playhead is before start", () => {
    const end = contextMenuItems(
      { kind: "rally", game: 0, rally: 0 },
      {
        workspace: "annotate",
        hasVideo: true,
        frame: 99,
        games: [{ number: 1, start_frame: null, end_frame: null, rallies: [rally] }],
        rally,
        entry: undefined,
      },
    ).find((item) => item.label === "Rally end at playhead")!;
    expect(end.disabledReason).toBe("Move the playhead to or after this Rally’s start");
  });
});

const canStart = () => ({ ok: true, number: 3, games: {}, message: "" }) as const;
const cantStart = () => ({ ok: false, number: 3, reason: "Game 4 starts first" }) as const;

describe("a Franchise Match's Games", () => {
  const context = {
    workspace: "calibrate" as const,
    hasVideo: true,
    frame: 20,
    games: [{ number: 2, start_frame: 0, end_frame: 90, rallies: [] }],
    rally: undefined,
    entry: undefined,
  };

  it("start from any workspace, with the reason when they can't", () => {
    const ready = { ...context, planGameStart: canStart };
    expect(contextMenuItems({ kind: "start", position: 3 }, ready)).toEqual([
      {
        label: "Start Game 3 at playhead",
        command: { kind: "annotate", action: { type: "nextGame", position: 3 } },
        disabledReason: undefined,
      },
    ]);
    expect(
      contextMenuItems({ kind: "games" }, { ...context, planGameStart: cantStart }),
    ).toMatchObject([{ disabledReason: "Game 4 starts first" }]);
  });

  it("can't merge: each has its own Players", () => {
    const target = { kind: "game", game: 0 } as const;
    const merge = { label: "Merge into previous Game" };
    expect(contextMenuItems(target, context)).toContainEqual(expect.objectContaining(merge));
    expect(contextMenuItems(target, { ...context, planGameStart: canStart })).not.toContainEqual(
      expect.objectContaining(merge),
    );
  });
});
