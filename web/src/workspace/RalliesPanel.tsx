import { useState } from "react";
import type { Adjustment, FranchisePosition, Game } from "../api/client";
import { positionLabel } from "../routes/discipline";
import type { Selection } from "../lib/annotate";
import type { GameStartPlan } from "../lib/positions";
import {
  adjustmentsOf,
  formatScore,
  RALLY_STATUS_LABEL,
  type Roster,
  teamKey,
} from "../lib/rallyLog";
import {
  type AdjustmentIssue,
  countIssuesByRally,
  isAdjustmentIssue,
  rallyIssueKey,
  type RuleIssue,
} from "../lib/ruleChecks";
import { AdjustmentRow } from "./AdjustmentRow";
import { Card } from "./Card";
import type { OpenContextMenu } from "./contextMenuItems";
import { Panel, PanelTitle } from "./Panel";
import { RALLY_STATUS_MARK, type StatusKind, StatusMark } from "./StatusMark";

/** True when a Game has at least one Rally and every Rally is Done. */
export function isFinishedGame(game: Game): boolean {
  return game.rallies.length > 0 && game.rallies.every((r) => r.status === "done");
}

/** Roll-up status glyph for a Game card header. */
export function gameStatusKind(game: Game): StatusKind {
  if (isFinishedGame(game)) return "done";
  if (game.rallies.some((r) => r.status === "done" || r.status === "in_progress")) {
    return "in_progress";
  }
  return "pending";
}

/**
 * The Match's Rallies grouped by Game: status, number, the Serving Team's colour and the score
 * called in its certainty style. Clicking a row (or `PgUp`/`PgDn`) moves to that Rally. A Game's
 * Adjustments are rows of their own between the Rallies they follow, edited in place.
 */
export function RalliesPanel({
  focused,
  games,
  selection,
  roster,
  rosters,
  franchise,
  issues,
  onSelectRally,
  onContextMenu,
  onSelectGame,
  onAddUnseen,
  onAddGame,
  onDeleteGame,
  onEditAdjustment,
}: {
  focused: boolean;
  games: readonly Game[];
  selection: Selection;
  roster: Roster;
  /** Each Game's own Roster, when the Games are a Franchise Match's. */
  rosters?: readonly Roster[];
  /** Set when the Games are a Franchise Match's: the ones still to start, and how the next would. */
  franchise?: {
    unstarted: readonly FranchisePosition[];
    next: GameStartPlan;
    onStart: (position: FranchisePosition) => void;
  };
  issues?: readonly RuleIssue[];
  onSelectRally: (game: number, rally: number) => void;
  onContextMenu?: OpenContextMenu;
  onSelectGame: (game: number) => void;
  onAddUnseen: () => void;
  onAddGame: () => void;
  onDeleteGame: (game: number) => void;
  onEditAdjustment?: (
    game: number,
    index: number,
    change: Partial<Omit<Adjustment, "after_rally">> | null,
  ) => void;
}) {
  const selectedRallyGameNumber =
    selection.rally !== null ? (games[selection.game]?.number ?? null) : null;
  const selectedRallyKey =
    selectedRallyGameNumber !== null ? `${selectedRallyGameNumber}:${selection.rally}` : null;
  const [foldOverrides, setFoldOverrides] = useState<Record<number, boolean>>({});
  const [lastSelectedRallyKey, setLastSelectedRallyKey] = useState<string | null>(selectedRallyKey);
  if (selectedRallyKey !== lastSelectedRallyKey) {
    setLastSelectedRallyKey(selectedRallyKey);
    if (selectedRallyGameNumber !== null && foldOverrides[selectedRallyGameNumber] === false) {
      setFoldOverrides((prev) => {
        const next = { ...prev };
        delete next[selectedRallyGameNumber];
        return next;
      });
    }
  }

  const all = games.flatMap((g) => g.rallies);
  const nextStart = franchise?.next;
  const done = all.filter((r) => r.status === "done").length;
  const countsByRally = issues ? countIssuesByRally(issues) : null;
  const adjustmentIssues = new Map<string, AdjustmentIssue>();
  for (const issue of issues ?? []) {
    if (isAdjustmentIssue(issue)) {
      adjustmentIssues.set(`${issue.gameIndex}:${issue.adjustmentIndex}`, issue);
    }
  }
  const adjustmentRows = (gi: number, afterRally: number) =>
    adjustmentsOf(games[gi]!).map(
      (adjustment, index) =>
        adjustment.after_rally === afterRally && (
          <AdjustmentRow
            key={`adj-${index}`}
            adjustment={adjustment}
            issue={adjustmentIssues.get(`${gi}:${index}`)}
            roster={rosters?.[gi] ?? roster}
            onChange={(change) => onEditAdjustment?.(gi, index, change)}
          />
        ),
    );
  return (
    <Panel
      id="rallies"
      focused={focused}
      className="area-rallies"
      tabs={<PanelTitle>Rallies</PanelTitle>}
      tools={
        <span className="rallies-tools" style={{ display: "contents" }}>
          <span className="mono" title="Rallies Done out of all Rallies">
            {done} / {all.length}
          </span>
          <button
            type="button"
            className="icon-button"
            title="Insert an Unseen Rally after this one (Shift+U)"
            onClick={onAddUnseen}
          >
            + Unseen
          </button>
          <button
            type="button"
            className="icon-button"
            title={
              nextStart && !nextStart.ok
                ? nextStart.reason
                : `Start ${nextStart ? `Game ${nextStart.number}` : "the next Game"} at the playhead (Shift+Enter)`
            }
            aria-disabled={nextStart && !nextStart.ok ? true : undefined}
            onClick={onAddGame}
          >
            + Game{nextStart?.ok && ` ${nextStart.number}`}
          </button>
        </span>
      }
    >
      <div className="rally-list" aria-label="Rallies">
        {games.length === 0 && !franchise && (
          <p className="empty">
            No Rallies yet. Press <kbd>⇧I</kbd> at a Serve to start Game 1's first Rally.
          </p>
        )}
        {games.map((game, gi) => {
          const { number } = game;
          const doneCount = game.rallies.filter((r) => r.status === "done").length;
          const finished = isFinishedGame(game);
          const hasSelectedRally = selection.rally !== null && selection.game === gi;
          const open = foldOverrides[game.number] ?? (!finished || hasSelectedRally);
          return (
            <Card
              key={`${gi}:${game.number}`}
              label={`Game ${number}`}
              className={`game-card${gi === selection.game ? " active" : ""}${finished ? " finished" : ""}`}
              leading={<StatusMark kind={gameStatusKind(game)} decorative />}
              header={
                <button
                  type="button"
                  className="game-card-select"
                  onClick={() => onSelectGame(gi)}
                  onContextMenu={(event) => onContextMenu?.(event, { kind: "game", game: gi })}
                  title={
                    franchise
                      ? "Go to this Game's start (right-click for Game actions)"
                      : "Make this the active Game (right-click for Game actions)"
                  }
                >
                  Game {number}
                </button>
              }
              summary={
                game.rallies.length === 0 ? "Empty" : `${doneCount}/${game.rallies.length} done`
              }
              actions={
                game.rallies.length === 0 ? (
                  <button
                    type="button"
                    className="game-card-delete"
                    title={`Delete the empty Game ${number}`}
                    aria-label={`Delete Game ${number}`}
                    onClick={() => onDeleteGame(gi)}
                  >
                    ×
                  </button>
                ) : undefined
              }
              open={open}
              onOpenChange={(next) =>
                setFoldOverrides((prev) => ({ ...prev, [game.number]: next }))
              }
            >
              <div className="game-card-body">
                {adjustmentRows(gi, 0)}
                {game.rallies
                  .map((rally, ri) => {
                    const team = teamKey(rosters?.[gi] ?? roster, rally.serving_team_id.value);
                    const on = gi === selection.game && ri === selection.rally;
                    const counts = countsByRally?.get(rallyIssueKey(gi, ri));
                    const hasIssues = Boolean(counts && (counts.red > 0 || counts.amber > 0));
                    return (
                      <button
                        key={ri}
                        type="button"
                        aria-pressed={on}
                        className={`r-row ${on ? "on" : ""}`}
                        onClick={() => onSelectRally(gi, ri)}
                        onContextMenu={(event) =>
                          onContextMenu?.(event, { kind: "rally", game: gi, rally: ri })
                        }
                        title={`${RALLY_STATUS_LABEL[rally.status]}${rally.start_frame === null ? " · Unseen" : ""}${on ? " · click to deselect" : ""}`}
                      >
                        <StatusMark kind={RALLY_STATUS_MARK[rally.status]} decorative />
                        <span className="num">R{rally.number}</span>
                        <span className={`sc cert-${rally.score.certainty}`}>
                          <span className={`swatch ${team ? `team-${team}` : "unknown"}`} />
                          {formatScore(rally.score)}
                        </span>
                        <span className="r-meta">
                          <span className="frames">
                            {rally.start_frame === null
                              ? "unseen"
                              : `${rally.start_frame}–${rally.end_frame ?? "…"}`}
                          </span>
                          {hasIssues && counts && (
                            <span className="iss">
                              {counts.red > 0 && (
                                <span
                                  className="red"
                                  title={`${counts.red} red ${counts.red === 1 ? "issue" : "issues"}`}
                                >
                                  {counts.red}
                                </span>
                              )}
                              {counts.amber > 0 && (
                                <span
                                  className="amber"
                                  title={`${counts.amber} amber ${counts.amber === 1 ? "issue" : "issues"}`}
                                >
                                  {counts.amber}
                                </span>
                              )}
                            </span>
                          )}
                        </span>
                      </button>
                    );
                  })
                  .flatMap((row, ri) => [row, adjustmentRows(gi, ri + 1)])}
              </div>
            </Card>
          );
        })}
        {franchise?.unstarted.map((position) => (
          <div key={`start-${position}`} className="game-unstarted">
            <span>{positionLabel(position)}</span>
            <button
              type="button"
              className="icon-button"
              title={`Start Game ${position} at the playhead`}
              onClick={() => franchise.onStart(position)}
            >
              Start here
            </button>
          </div>
        ))}
      </div>
    </Panel>
  );
}
