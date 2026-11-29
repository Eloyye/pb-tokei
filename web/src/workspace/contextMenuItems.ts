import type { MouseEvent } from "react";
import type { Game, PlaySegment, Rally, RallyEntry } from "../api/client";
import { rallyStartTarget, splitRallyReason } from "../lib/annotate";
import { nextGameLabel, planNextGame } from "../lib/games";
import type { AnnotateAction, SegmentAction } from "../lib/keymap";
import { segmentSplitBlocker } from "../lib/segments";
import type { OperatorWorkspace } from "../lib/workspaces";

export type ContextMenuTarget =
  | { kind: "rally"; game: number; rally: number }
  | { kind: "shot" | "gap"; game: number; rally: number; entry: number }
  | { kind: "segment"; segment: PlaySegment }
  | { kind: "game"; game: number }
  | { kind: "games" }
  | { kind: "lane" };

export type OpenContextMenu = (event: MouseEvent<HTMLElement>, target: ContextMenuTarget) => void;

export type MenuCommand =
  | { kind: "annotate"; action: AnnotateAction }
  | { kind: "segment"; action: SegmentAction }
  | { kind: "fitRally" }
  | { kind: "fitVideo" };

export interface MenuItem {
  label: string;
  command: MenuCommand;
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
  }: {
    workspace: OperatorWorkspace;
    hasVideo: boolean;
    frame: number;
    /** The video's last frame, when known. */
    lastFrame?: number | null;
    games: readonly Game[];
    rally: Rally | undefined;
    entry: RallyEntry | undefined;
  },
): MenuItem[] {
  const noVideo = hasVideo ? undefined : "Load the video first";
  const annotateOnly = workspace === "annotate" ? undefined : "Available in Annotate";
  const segmentOnly = workspace === "calibrate" ? noVideo : "Available in Calibrate";
  const unframed = rally?.start_frame == null ? "Select a framed Rally first" : undefined;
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
    shortcut: string,
    action: SegmentAction,
    reason?: string,
  ): MenuItem => ({
    label,
    shortcut,
    command: { kind: "segment", action },
    disabledReason: segmentOnly ?? reason,
  });

  const nextGame = () => {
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
        annotate(
          "Merge into previous Game",
          undefined,
          { type: "mergeGame", game: target.game },
          target.game === 0 ? `Game ${game?.number ?? 1} has no previous Game` : undefined,
        ),
        annotate(
          "Delete Game",
          undefined,
          { type: "deleteGame", game: target.game },
          game && game.rallies.length > 0 ? `Game ${game.number} still has Rallies` : undefined,
        ),
      ];
    }
    case "games":
      return [nextGame()];
    case "rally":
      return [
        annotate(
          "Rally start at playhead",
          "Shift+I",
          { type: "rallyStart" },
          noVideo ?? (rally && rallyStartTarget(rally, frame).disabledReason),
        ),
        annotate("Rally end at playhead", "Shift+O", { type: "rallyEnd" }, noVideo ?? unframed),
        annotate(
          "Split Rally at playhead",
          "Meta+K Control+K",
          { type: "splitRally" },
          noVideo ??
            splitRallyReason(games, { game: target.game, rally: target.rally, entry: null }, frame),
        ),
        annotate("Insert Unseen Rally after", "Shift+U", { type: "unseenRally" }),
        annotate("Delete Rally", "Shift+Backspace", { type: "deleteRally" }),
        // No shortcut for un-Done: Enter stays one-way (#133).
        rally?.status === "done"
          ? annotate("Mark In progress", undefined, { type: "undone" })
          : annotate("Mark Done", "Enter", { type: "done" }),
        fitRally,
        annotate("Rally details", "Shift+S", { type: "rallyForm" }),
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
    case "segment":
      return [
        segment("Set Main View", "1", { type: "setView", view: "main" }),
        segment("Set Sideline View", "2", { type: "setView", view: "sideline" }),
        segment("Delete Play Segment", "Backspace", { type: "remove" }),
        segment(
          "Play Segment start at playhead",
          "Shift+I",
          { type: "markIn" },
          frame > target.segment.end_frame
            ? "Move the playhead to or before this Play Segment’s end"
            : undefined,
        ),
        segment(
          "Play Segment end at playhead",
          "Shift+O",
          { type: "markOut" },
          frame < target.segment.start_frame
            ? "Move the playhead to or after this Play Segment’s start"
            : undefined,
        ),
        segment(
          "Split Play Segment at playhead",
          "Meta+K Control+K",
          { type: "split" },
          segmentSplitBlocker(target.segment, frame),
        ),
      ];
    case "lane":
      return [
        fitRally,
        { label: "Fit video", command: { kind: "fitVideo" }, disabledReason: noVideo },
        annotate("Rally start at playhead", "Shift+I", { type: "rallyStart" }, noVideo),
      ];
  }
}
