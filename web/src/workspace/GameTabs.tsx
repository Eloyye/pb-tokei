import type { MouseEvent } from "react";
import { createPortal } from "react-dom";
import type { PositionMatch } from "../lib/positions";
import type { OperatorWorkspace } from "../lib/workspaces";
import { positionLabel } from "../routes/discipline";
import { useGameTabsSlot } from "../shell/gameTabsSlot";
import { MatchSwitchLink } from "../shell/MatchSwitchLink";

/**
 * G1–G4 in the top bar: each moves the playhead to where its Game starts, and the Game being worked
 * on is marked. A Game not started yet is dimmed. A Game on another video is a link to its Match.
 */
export function GameTabs({
  positions,
  workspace,
  activeId,
  starts,
  onOpen,
}: {
  positions: readonly PositionMatch[];
  workspace: OperatorWorkspace;
  activeId: string;
  /** The first frame of each started Game, by Game number. */
  starts: ReadonlyMap<number, number>;
  onOpen: (target: PositionMatch, event: MouseEvent<HTMLElement>) => void;
}) {
  const slot = useGameTabsSlot();
  if (!slot || positions.length < 2) return null;
  return createPortal(
    <nav className="game-switcher" aria-label="Franchise Match">
      {positions.map((target) => {
        const { match_id, position, same_video } = target;
        const label = positionLabel(position);
        const current = match_id === activeId;
        if (!same_video && !current) {
          return (
            <MatchSwitchLink
              key={match_id}
              target={target}
              workspace={workspace}
              label={label}
              title={`${label}, on another video`}
            >
              G{position}
            </MatchSwitchLink>
          );
        }
        const start = starts.get(position);
        return (
          <button
            key={match_id}
            type="button"
            className={start === undefined ? "unstarted" : undefined}
            aria-label={label}
            aria-current={current ? "true" : undefined}
            title={
              start === undefined
                ? `${label}: not started yet`
                : `${label}: starts at frame ${start} (Shift+PgUp / Shift+PgDn)`
            }
            // A mouse click leaves focus where it was, so Enter still marks a Rally Done afterwards.
            onMouseDown={(event) => event.preventDefault()}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") event.stopPropagation();
            }}
            onClick={(event) => onOpen(target, event)}
          >
            G{position}
          </button>
        );
      })}
    </nav>,
    slot,
  );
}
