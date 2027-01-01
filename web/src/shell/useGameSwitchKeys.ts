import { useQuery } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useEffect, useEffectEvent } from "react";
import { getMatch } from "../api/client";
import { isTextEntry, matchSwitchKeyAction } from "../lib/keymap";
import { currentPlayhead } from "../lib/playhead";
import { neighbourMatch, playedStart, type PositionMatch } from "../lib/positions";
import type { Workspace } from "../lib/workspaces";

declare module "@tanstack/react-router" {
  interface HistoryState {
    /** The frame a Match opens at. */
    playhead?: number;
  }
}

/**
 * `Shift+PgUp` / `Shift+PgDn` on the pages that show one Match at a time (Label ball and the
 * report): opens the previous or next Match of the Franchise Match in the same workspace, where its
 * Game starts. Until that Game has started, it opens at the playhead if the Matches share a video.
 */
export function useGameSwitchKeys(matchId: string, workspace: Workspace): void {
  const navigate = useNavigate();
  const router = useRouter();
  const { data } = useQuery({
    queryKey: ["matches", matchId],
    queryFn: () => getMatch(matchId),
    // The keys keep working while the Match just opened loads.
    placeholderData: (previous) =>
      previous?.positions.some((position) => position.match_id === matchId) ? previous : undefined,
  });
  const positions = data?.positions ?? [];

  const open = (target: PositionMatch) => {
    // Until this Match's video loads, the frame it was itself opened at still stands.
    const carried = target.same_video
      ? (currentPlayhead() ?? router.state.location.state.playhead)
      : undefined;
    const playhead = playedStart(target) ?? carried;
    void navigate({
      to: "/matches/$matchId/$workspace",
      params: { matchId: target.match_id, workspace },
      state: playhead === undefined ? {} : { playhead },
    });
  };
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || isTextEntry(event.target)) return;
    if (event.target instanceof Element && event.target.closest("dialog")) return;
    const direction = matchSwitchKeyAction(event);
    if (direction === null || positions.length < 2) return;
    event.preventDefault();
    if (event.repeat) return;
    const target = neighbourMatch(positions, matchId, direction);
    if (target) open(target);
  });
  useEffect(() => {
    const down = (event: KeyboardEvent) => onKeyDown(event);
    window.addEventListener("keydown", down);
    return () => window.removeEventListener("keydown", down);
  }, []);
}
