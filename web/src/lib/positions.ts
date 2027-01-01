import type { Game, MatchDetail } from "../api/client";
import { FPS } from "./frames";
import { boundsOf, type GameBounds, rallySpan } from "./games";

/** The Matches of a Franchise Match on one video: where each was played, and the next one along. */

export type PositionMatch = MatchDetail["positions"][number];

export interface PositionSpan extends GameBounds {
  match: PositionMatch;
}

/** An edge this close to the video's end counts as the end: a video's frame count can change a
 * little between when a Game was saved and now. */
const END_SLACK_FRAMES = FPS;

/**
 * Where a Match was played, or null when nothing says yet. A Match's first Game covers the whole
 * video until an operator moves its edges, so an edge still at the video's start or end says
 * nothing: the first or last framed Rally stands in for it.
 */
export function playedSpan(
  games: GameBounds | null,
  rallies: GameBounds | null,
  lastFrame: number,
): GameBounds | null {
  if (!games) return rallies;
  const startMoved = games.start_frame > 0;
  const endMoved = games.end_frame < lastFrame - END_SLACK_FRAMES;
  if (!startMoved && !endMoved) return rallies;
  return {
    start_frame: startMoved ? games.start_frame : (rallies?.start_frame ?? games.start_frame),
    end_frame: endMoved ? games.end_frame : (rallies?.end_frame ?? games.end_frame),
  };
}

function covering(spans: readonly GameBounds[]): GameBounds | null {
  if (spans.length === 0) return null;
  return {
    start_frame: Math.min(...spans.map((span) => span.start_frame)),
    end_frame: Math.max(...spans.map((span) => span.end_frame)),
  };
}

/** `playedSpan` of the open Match, from its Games as they are being edited. */
export function openMatchSpan(games: readonly Game[], lastFrame: number): GameBounds | null {
  const rallies = games
    .flatMap((game) => game.rallies)
    .map(rallySpan)
    .filter((span) => span !== null)
    .map(([start_frame, end_frame]) => ({ start_frame, end_frame }));
  return playedSpan(
    covering(games.map(boundsOf).filter((bounds) => bounds !== null)),
    covering(rallies),
    lastFrame,
  );
}

/** Where the Franchise Match's other Matches on this video were played, in Position order. */
export function otherMatchSpans(
  match: Pick<MatchDetail, "id" | "positions">,
  lastFrame: number | null,
): PositionSpan[] {
  if (lastFrame === null) return [];
  return match.positions.flatMap((other) => {
    if (other.match_id === match.id || !other.same_video) return [];
    const span = playedSpan(other.games, other.rallies, lastFrame);
    return span ? [{ ...span, match: other }] : [];
  });
}

const holds = (span: GameBounds, frame: number) =>
  span.start_frame <= frame && frame <= span.end_frame;

/**
 * The other Match being played at `frame`, or null when the open Match is or nobody is known to
 * be. Where spans overlap, the one that started last holds the frame.
 */
export function otherMatchAt(
  frame: number,
  open: GameBounds | null,
  others: readonly PositionSpan[],
): PositionMatch | null {
  if (open && holds(open, frame)) return null;
  const holding = others.filter((span) => holds(span, frame));
  const latest = Math.max(...holding.map((span) => span.start_frame));
  return holding.find((span) => span.start_frame === latest)?.match ?? null;
}

/** The Match `direction` Positions along, skipping missing ones, or null at either end. */
export function neighbourMatch(
  positions: readonly PositionMatch[],
  matchId: string,
  direction: 1 | -1,
): PositionMatch | null {
  const index = positions.findIndex((position) => position.match_id === matchId);
  return index < 0 ? null : (positions[index + direction] ?? null);
}

/**
 * The number the Game at `index` goes by on screen, 1 before there is one. A Franchise Match's
 * Match is one Game, stored as Game 1, that MLP calls by its Position.
 */
export function shownGameNumber(
  games: readonly Pick<Game, "number">[],
  index: number,
  position: number | null | undefined,
): number {
  if (position && games.length <= 1) return position;
  return games[index]?.number ?? 1;
}
