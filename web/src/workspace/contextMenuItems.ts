import type { MouseEvent } from "react";
import type { FranchisePosition, Game, PlaySegment, Rally, RallyEntry } from "../api/client";
import { rallyStartTarget, splitRallyReason } from "../lib/annotate";
import { nextGameLabel, planNextGame } from "../lib/games";
import type { AnnotateAction, SegmentAction } from "../lib/keymap";
import type { GameStartPlan } from "../lib/positions";
import { type PendingSegment, segmentSplitBlocker } from "../lib/segments";
import type { OperatorWorkspace } from "../lib/workspaces";

export type ContextMenuTarget =
  | { kind: "rally"; game: number; rally: number }
  | { kind: "shot" | "gap"; game: number; rally: number; entry: number }
  | { kind: "segment"; segment: PlaySegment }
  | { kind: "game"; game: number }
  | { kind: "games" }
  /** A Franchise Match's Game that hasn't started. */
  | { kind: "start"; position: FranchisePosition }
  | { kind: "lane" };

export type OpenContextMenu<Target = ContextMenuTarget> = (
  event: MouseEvent<HTMLElement>,
  target: Target,
) => void;

export type MenuCommand =
  | { kind: "annotate"; action: AnnotateAction }
  | { kind: "segment"; action: SegmentAction; segment?: PlaySegment }
  | { kind: "fitRally" }
  | { kind: "fitVideo" };

export interface MenuItem<Command = MenuCommand> {
  label: string;
  command: Command;
  /** Space-separated ARIA key shortcuts. */
  shortcut?: string;
  disabledReason?: string;
}

export const CONTEXT_MENU_LABELS: Record<ContextMenuTarget["kind"], string> = {
  rally: "Rally actions",
  shot: "Shot actions",
  gap: "Observation Gap actions",
  segment: "Play Segment actions",
  game: "Game actions",
  games: "Games lane actions",
  start: "Start Game",
  lane: "Timeline actions",
};

export function contextMenuItems(
  target: ContextMenuTarget,
  {
    workspace,
    hasVideo,
    frame,
    lastFrame = null,
    games,
    rally,
    entry,
    pending = null,
    selectedSegment = null,
    planGameStart,
  }: {
    workspace: OperatorWorkspace;
    hasVideo: boolean;
    frame: number;
    /** The video's last frame, when known. */
    lastFrame?: number | null;
    games: readonly Game[];
    rally: Rally | undefined;
    entry: RallyEntry | undefined;
    pending?: PendingSegment | null;
    selectedSegment?: PlaySegment | null;
    /** How a Franchise Match's Game would start at the playhead, the next one by default. */
    planGameStart?: (position?: FranchisePosition) => GameStartPlan;
  },
): MenuItem[] {
  const noVideo = hasVideo ? undefined : "Load the video first";
  const annotateOnly = workspace === "annotate" ? undefined : "Available in Annotate";
  const segmentOnly = workspace === "calibrate" ? noVideo : "Available in Calibrate";
  const unframed = rally?.start_frame == null ? "Select a framed Rally first" : undefined;
  const rallyEndReason =
    noVideo ??
    unframed ??
    (rally?.start_frame != null && frame < rally.start_frame
      ? "Move the playhead to or after this Rally’s start"
      : undefined);
  const segmentEndReason = (seg: PlaySegment) =>
    frame < seg.start_frame ? "Move the playhead to or after this Play Segment’s start" : undefined;
  const fitRally: MenuItem = {
    label: "Fit Rally",
    command: { kind: "fitRally" },
    disabledReason:
      workspace === "calibrate" ? "Available in Annotate and Review" : (noVideo ?? unframed),
  };
  const annotate = (
    label: string,
    shortcut: string | undefined,
    action: AnnotateAction,
    reason?: string,
  ): MenuItem => ({
    label,
    ...(shortcut === undefined ? {} : { shortcut }),
    command: { kind: "annotate", action },
    disabledReason: annotateOnly ?? reason,
  });
  const segment = (
    label: string,
    action: SegmentAction,
    options: { shortcut?: string; reason?: string; segment?: PlaySegment } = {},
  ): MenuItem => ({
    label,
    ...(options.shortcut ? { shortcut: options.shortcut } : {}),
    command: {
      kind: "segment",
      action,
      ...(options.segment ? { segment: options.segment } : {}),
    },
    disabledReason: segmentOnly ?? options.reason,
  });

  /** Works in every workspace: calibrating a Franchise Match's Game needs to know where it is. */
  const startGame = (position?: FranchisePosition): MenuItem => {
    const plan = planGameStart!(position);
    const isNext = plan.number !== null && plan.number === planGameStart!().number;
    return {
      ...annotate(
        plan.number === null
          ? "Start next Game at playhead"
          : `Start Game ${plan.number} at playhead`,
        isNext && workspace === "annotate" ? "Shift+Enter" : undefined,
        { type: "nextGame", ...(position !== undefined && { position }) },
      ),
      disabledReason: noVideo ?? (plan.ok ? undefined : plan.reason),
    };
  };
  const nextGame = () => {
    if (planGameStart) return startGame();
    const plan = planNextGame(games, frame, lastFrame);
    return annotate(
      nextGameLabel(plan),
      "Shift+Enter",
      { type: "nextGame" },
      noVideo ?? (plan.ok ? undefined : plan.reason),
    );
  };

  switch (target.kind) {
    case "game": {
      const game = games[target.game];
      return [
        nextGame(),
        // A Franchise Match's Games have different Players, so they never merge.
        ...(planGameStart && target.game === 0
          ? []
          : [
              annotate(
                "Merge into previous Game",
                undefined,
                { type: "mergeGame", game: target.game },
                target.game === 0 ? `Game ${game?.number ?? 1} has no previous Game` : undefined,
              ),
            ]),
        annotate(
          "Delete Game",
          undefined,
          { type: "deleteGame", game: target.game },
          game && game.rallies.length > 0 ? `Game ${game.number} still has Rallies` : undefined,
        ),
        annotate(
          game && game.rallies.length > 0 ? "Add Adjustment before Rally 1" : "Add Adjustment",
          undefined,
          { type: "addAdjustment", game: target.game, afterRally: 0 },
          game ? undefined : "No such Game",
        ),
      ];
    }
    case "games":
      return [nextGame()];
    case "start":
      return [startGame(target.position)];
    case "rally":
      return [
        annotate(
          "Rally start at playhead",
          "Shift+I",
          { type: "rallyStart" },
          noVideo ?? (rally && rallyStartTarget(rally, frame).disabledReason),
        ),
        annotate("Rally end at playhead", "Shift+O", { type: "rallyEnd" }, rallyEndReason),
        annotate(
          "Split Rally at playhead",
          "Meta+K Control+K",
          { type: "splitRally" },
          noVideo ??
            splitRallyReason(games, { game: target.game, rally: target.rally, entry: null }, frame),
        ),
        annotate("Insert Unseen Rally after", "Shift+U", { type: "unseenRally" }),
        annotate("Add Adjustment after this Rally", undefined, {
          type: "addAdjustment",
          game: target.game,
          afterRally: target.rally + 1,
        }),
        annotate("Delete Rally", "Shift+Backspace", { type: "deleteRally" }),
        // No shortcut for un-Done: Enter stays one-way (#133).
        rally?.status === "done"
          ? annotate("Mark In progress", undefined, { type: "undone" })
          : annotate("Mark Done", "Enter", { type: "done" }),
        fitRally,
        annotate("Edit Score called", "Shift+S", { type: "editScore" }),
      ];
    case "shot":
      return [
        annotate("Delete Shot", "Backspace", { type: "deleteEntry" }),
        annotate("Odd Observation Gap after", "G", { type: "gap", parity: "odd" }),
        annotate("Even Observation Gap after", "Shift+G", { type: "gap", parity: "even" }),
        annotate("Swap hitter to partner", "X", { type: "swapPartner" }),
        annotate("Switch hitter’s Team", "Shift+H", { type: "switchTeam" }),
      ];
    case "gap": {
      const parity = entry?.type === "gap" && entry.missing === "odd" ? "even" : "odd";
      return [
        annotate("Delete Observation Gap", "Backspace", { type: "deleteEntry" }),
        annotate(`Change to ${parity}`, parity === "odd" ? "G" : "Shift+G", {
          type: "gap",
          parity,
        }),
      ];
    }
    case "segment": {
      const clip = (label: string, shortcut: string, action: SegmentAction, reason?: string) =>
        segment(label, action, { shortcut, reason, segment: target.segment });
      return [
        clip("Set Main View", "1", { type: "setView", view: "main" }),
        clip("Set Sideline View", "2", { type: "setView", view: "sideline" }),
        clip("Delete Play Segment", "Backspace", { type: "remove" }),
        clip(
          "Play Segment start at playhead",
          "Shift+I",
          { type: "markIn" },
          frame > target.segment.end_frame
            ? "Move the playhead to or before this Play Segment’s end"
            : undefined,
        ),
        clip(
          "Play Segment end at playhead",
          "Shift+O",
          { type: "markOut" },
          segmentEndReason(target.segment),
        ),
        clip(
          "Split Play Segment at playhead",
          "Meta+K Control+K",
          { type: "split" },
          segmentSplitBlocker(target.segment, frame),
        ),
      ];
    }
    case "lane":
      return [
        fitRally,
        { label: "Fit video", command: { kind: "fitVideo" }, disabledReason: noVideo },
        annotate("Rally start at playhead", "Shift+I", { type: "rallyStart" }, noVideo),
        ...(rally
          ? [
              annotate(
                "End selected Rally at playhead",
                "Shift+O",
                { type: "rallyEnd" },
                rallyEndReason,
              ),
            ]
          : []),
        segment("Play Segment start at playhead", { type: "markIn" }, { shortcut: "Shift+I" }),
        ...(pending
          ? [
              segment(
                "End pending Play Segment at playhead",
                { type: "markOut" },
                { shortcut: "Shift+O" },
              ),
            ]
          : []),
        ...(selectedSegment
          ? [
              segment(
                "End selected Play Segment at playhead",
                { type: "markOut" },
                { reason: segmentEndReason(selectedSegment), segment: selectedSegment },
              ),
            ]
          : []),
      ];
  }
}
