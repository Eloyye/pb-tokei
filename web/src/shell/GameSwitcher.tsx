import { useQuery } from "@tanstack/react-query";
import { useEffect, useEffectEvent } from "react";
import { getMatch } from "../api/client";
import { isTextEntry, matchSwitchKeyAction } from "../lib/keymap";
import { neighbourMatch } from "../lib/positions";
import type { Workspace } from "../lib/workspaces";
import { positionLabel } from "../routes/discipline";
import { MatchSwitchLink, useSwitchMatch } from "./MatchSwitchLink";

/**
 * G1–G4 on the pages that show one Match at a time (Label ball and the report): the Matches of the
 * open Match's Franchise Match. Each opens in the same workspace.
 * Nothing shows for a Match that has no others.
 */
export function GameSwitcher({ matchId, workspace }: { matchId: string; workspace: Workspace }) {
  const { data } = useQuery({
    queryKey: ["matches", matchId],
    queryFn: () => getMatch(matchId),
    // The switcher stays put while the Match it just opened loads.
    placeholderData: (previous) =>
      previous?.positions.some((position) => position.match_id === matchId) ? previous : undefined,
  });
  const positions = data?.positions ?? [];
  const switchMatch = useSwitchMatch(workspace);

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || isTextEntry(event.target)) return;
    if (event.target instanceof Element && event.target.closest("dialog")) return;
    const direction = matchSwitchKeyAction(event);
    if (direction === null || positions.length < 2) return;
    event.preventDefault();
    if (event.repeat) return;
    const target = neighbourMatch(positions, matchId, direction);
    if (target) switchMatch(target);
  });
  useEffect(() => {
    const down = (event: KeyboardEvent) => onKeyDown(event);
    window.addEventListener("keydown", down);
    return () => window.removeEventListener("keydown", down);
  }, []);

  if (positions.length < 2) return null;
  return (
    <nav className="game-switcher" aria-label="Franchise Match">
      {positions.map((target) => {
        const label = positionLabel(target.position);
        return (
          <MatchSwitchLink
            key={target.match_id}
            target={target}
            workspace={workspace}
            current={target.match_id === matchId}
            label={label}
            title={`${label} (Shift+PgUp / Shift+PgDn)`}
          >
            G{target.position}
          </MatchSwitchLink>
        );
      })}
    </nav>
  );
}
