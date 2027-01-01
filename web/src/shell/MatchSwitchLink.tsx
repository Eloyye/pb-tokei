import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { currentPlayhead } from "../lib/playhead";
import { playedStart, type PositionMatch } from "../lib/positions";
import type { Workspace } from "../lib/workspaces";

declare module "@tanstack/react-router" {
  interface HistoryState {
    /** The frame a Match opens at. */
    playhead?: number;
  }
}

/**
 * Opens another Match of the Franchise Match in `workspace`, where its Game starts. Until it has
 * started, it opens at the playhead if it shares the video.
 */
export function useSwitchMatch(workspace: Workspace): (target: PositionMatch) => void {
  const navigate = useNavigate();
  const router = useRouter();
  return (target) => {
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
}

/** A link to another Match of the Franchise Match. */
export function MatchSwitchLink({
  target,
  workspace,
  current = false,
  className,
  label,
  title,
  children,
}: {
  target: PositionMatch;
  workspace: Workspace;
  current?: boolean;
  className?: string;
  label?: string;
  title?: string;
  children: ReactNode;
}) {
  const switchMatch = useSwitchMatch(workspace);
  return (
    <Link
      to="/matches/$matchId/$workspace"
      params={{ matchId: target.match_id, workspace }}
      className={className}
      aria-label={label}
      aria-current={current ? "page" : undefined}
      title={title}
      // A mouse click leaves focus where it was, so Enter still marks a Rally Done afterwards.
      onMouseDown={(event) => event.preventDefault()}
      // Annotate takes Enter, which would stop it from following a focused link.
      onKeyDown={(event) => {
        if (event.key === "Enter") event.stopPropagation();
      }}
      onClick={(event) => {
        // Leave "open in a new tab" to the browser.
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        if (!current) switchMatch(target);
      }}
    >
      {children}
    </Link>
  );
}
