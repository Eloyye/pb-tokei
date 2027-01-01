import type { FranchisePosition, Game, MatchDetail } from "../api/client";
import type { Selection } from "./annotate";
import { FPS } from "./frames";
import {
  boundsOf,
  type GameBounds,
  type GameEdge,
  moveGameEdge,
  newGame,
  rallyCutAt,
  rallySpan,
  withGameEdge,
} from "./games";
import { adjustmentsOf } from "./rallyLog";

/**
 * A Franchise Match worked on as one: its Matches on one video, each a single Game that goes by its
 * Position (ADR 0037). The Matches stay separate in the Rally Log. Here their Games make one list,
 * in order and never overlapping, and the playhead decides which Match is being worked on.
 */

export type PositionMatch = MatchDetail["positions"][number];

/** One Match and its Games. Without a Position it is the only Match, with its own Game numbers. */
export interface MatchGames {
  matchId: string;
  position: FranchisePosition | null;
  games: readonly Game[];
}

/** Where a Game of the combined list is kept. */
export interface GameSlot {
  matchId: string;
  /** Its index among its own Match's Games. */
  index: number;
}

export interface CombinedGames {
  games: Game[];
  slots: GameSlot[];
}

/** An edge this close to the video's end counts as the end: a video's frame count can change a
 * little between when a Game was saved and now. */
const END_SLACK_FRAMES = FPS;

const isEndMoved = ({ end_frame }: GameBounds, lastFrame: number) =>
  end_frame < lastFrame - END_SLACK_FRAMES;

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
  const endMoved = isEndMoved(games, lastFrame);
  if (!startMoved && !endMoved) return rallies;
  return {
    start_frame: startMoved ? games.start_frame : (rallies?.start_frame ?? games.start_frame),
    end_frame: endMoved ? games.end_frame : (rallies?.end_frame ?? games.end_frame),
  };
}

/** The frame a Match's Game starts on as the Rally Log has it, or null when nothing says yet. */
export function playedStart({ position, games, rallies }: PositionMatch): number | null {
  if (games && (games.start_frame > 0 || position === 1)) return games.start_frame;
  return rallies?.start_frame ?? null;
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
 * Names a Match's Games by its Position: the Rally Log numbers every Match's Games from 1. A second
 * Game left in one Match counts on from there. Returns the same list when nothing changes.
 */
export function numberByPosition(games: Game[], position: FranchisePosition | null): Game[] {
  const first = position ?? 1;
  if (games.every((game, i) => game.number === first + i)) return games;
  return games.map((game, i) =>
    game.number === first + i ? game : { ...game, number: first + i },
  );
}

/** Every Match's Games as one list, in Game order. */
export function combineGames(matches: readonly MatchGames[]): CombinedGames {
  const all = matches
    .flatMap(({ matchId, games }) => games.map((game, index) => ({ game, matchId, index })))
    .toSorted((a, b) => a.game.number - b.game.number);
  return {
    games: all.map(({ game }) => game),
    slots: all.map(({ matchId, index }) => ({ matchId, index })),
  };
}

/** A Match's own selection, as a selection in the combined list. */
export function combinedSelection(
  { slots }: CombinedGames,
  matchId: string,
  selection: Selection,
): Selection {
  const game = slots.findIndex((slot) => slot.matchId === matchId && slot.index === selection.game);
  return game < 0 ? { game: -1, rally: null, entry: null } : { ...selection, game };
}

const holds = (span: GameBounds, frame: number) =>
  span.start_frame <= frame && frame <= span.end_frame;

/** The Match whose Game holds `frame`, or null. */
export function matchHolding({ games, slots }: CombinedGames, frame: number): string | null {
  const index = games.findIndex((game) => {
    const bounds = boundsOf(game);
    return bounds !== null && holds(bounds, frame);
  });
  return slots[index]?.matchId ?? null;
}

/**
 * The Match that `frame` counts as: the one whose Game holds it, else the last one that ended
 * before it, else the first to start. Null while no Game has frames.
 */
export function matchOwning(combined: CombinedGames, frame: number): string | null {
  const holding = matchHolding(combined, frame);
  if (holding !== null) return holding;
  const { games, slots } = combined;
  const before = games.findLastIndex((game) => game.end_frame !== null && game.end_frame < frame);
  return slots[before >= 0 ? before : games.findIndex(boundsOf)]?.matchId ?? null;
}

// --- Starting and moving Games -----------------------------------------------------------------

export type GameStartPlan =
  | { ok: true; number: number; games: Record<string, Game[]>; message: string }
  | { ok: false; number: number | null; reason: string };

const isMarked = (match: MatchGames) => match.games.some(boundsOf);

/** The bounded Game nearest `position` among the Matches before (-1) or after (1) it. */
function nearestMarked(matches: readonly MatchGames[], position: number, direction: 1 | -1) {
  const marked = matches.flatMap((match) =>
    match.games.flatMap((game, index) =>
      boundsOf(game) && (game.number - position) * direction > 0 ? [{ match, game, index }] : [],
    ),
  );
  marked.sort((a, b) => (a.game.number - b.game.number) * direction);
  return marked[0];
}

/** The Position Shift+Enter starts at `frame`: the one after the last Game started before it. */
function nextPosition(matches: readonly MatchGames[], frame: number): FranchisePosition | null {
  const started = matches.flatMap(({ games }) =>
    games.flatMap((game) =>
      game.start_frame !== null && game.start_frame <= frame ? [game.number] : [],
    ),
  );
  const last = Math.max(0, ...started);
  return matches.find(({ position }) => position !== null && position > last)?.position ?? null;
}

/**
 * How starting a Game at the playhead would go: its Match gets a Game from there, and the Game
 * before it ends on the frame before. The Game runs to where the one before it ended, or to the
 * next Game or the video's end. Without a `position` it is the next Game in order. Rallies never
 * move to another Match, whose Players are different people, so a Rally in the way stops it.
 */
export function planGameStart(
  matches: readonly MatchGames[],
  frame: number,
  lastFrame: number | null,
  position = nextPosition(matches, frame),
): GameStartPlan {
  const refuse = (reason: string) => ({ ok: false, number: position, reason }) as const;
  const target = matches.find((match) => match.position === position);
  if (position === null || !target) {
    const last = matches.at(-1)?.position;
    return refuse(`Game ${last} is the last Game on this video`);
  }
  const own = matches
    .flatMap(({ games }) => games)
    .find((game) => game.number === position && boundsOf(game));
  if (own) {
    return refuse(
      `Game ${position} already starts at frame ${own.start_frame}: drag its edge in the Timeline to move it`,
    );
  }
  const cut = rallyCutAt(
    matches.flatMap(({ games }) => games),
    frame,
  );
  if (cut) {
    return refuse(
      `The playhead is inside G${cut.game.number} R${cut.rally.number}: move it to the Rally's start or past its end`,
    );
  }
  const before = nearestMarked(matches, position, -1);
  const after = nearestMarked(matches, position, 1);
  if (after && after.game.start_frame! <= frame) {
    return refuse(
      `Game ${after.game.number} starts first, at frame ${after.game.start_frame}: move the playhead before it`,
    );
  }
  if (before && frame <= before.game.start_frame!) {
    return refuse(
      `Move the playhead past Game ${before.game.number}'s start (frame ${before.game.start_frame})`,
    );
  }
  const later = before?.game.rallies.find((rally) => (rallySpan(rally)?.[1] ?? -1) >= frame);
  if (before && later) {
    return refuse(
      `G${before.game.number} R${later.number} is after the playhead: start Game ${position} after it, or delete it first`,
    );
  }

  const splits = before !== undefined && before.game.end_frame! >= frame;
  const room = after ? after.game.start_frame! - 1 : Math.max(frame, lastFrame ?? frame);
  const end = splits ? Math.min(before.game.end_frame!, room) : room;
  const existing = target.games[0];
  const outside = existing?.rallies.find((rally) => {
    const span = rallySpan(rally);
    return span !== null && (span[0] < frame || span[1] > end);
  });
  if (outside) {
    return refuse(`G${position} R${outside.number} would be outside Game ${position}`);
  }
  const started: Game = {
    ...(existing ?? newGame(position, null)),
    start_frame: frame,
    end_frame: end,
  };
  const games: Record<string, Game[]> = {
    [target.matchId]: [started, ...target.games.slice(1)],
  };
  if (splits) {
    const { match, index } = before;
    games[match.matchId] = match.games.map((game, i) =>
      i === index ? { ...game, end_frame: frame - 1 } : game,
    );
  }
  const ended = splits ? `; Game ${before.game.number} ends at frame ${frame - 1}` : "";
  return {
    ok: true,
    number: position,
    games,
    message: `Game ${position} starts at frame ${frame}${ended}`,
  };
}

/**
 * The Games a Match has once a Rally starts in it at `frame`. A Match with no Game frames yet gets a
 * Game over the free frames there. It starts at `frame` itself while an earlier Game isn't marked,
 * to leave room for it. Refused inside another Match's Game.
 */
export function gamesForRallyAt(
  matches: readonly MatchGames[],
  matchId: string,
  frame: number,
  lastFrame: number | null,
): { ok: true; games: Game[] } | { ok: false; reason: string } {
  const own = matches.find((match) => match.matchId === matchId)!;
  const position = own.position ?? 1;
  const holding = matches
    .filter((match) => match.matchId !== matchId)
    .flatMap(({ games }) => games)
    .find((game) => {
      const bounds = boundsOf(game);
      return bounds !== null && holds(bounds, frame);
    });
  if (holding) {
    return {
      ok: false,
      reason: `The playhead is in Game ${holding.number} (frames ${holding.start_frame}–${holding.end_frame}), not Game ${position}`,
    };
  }
  if (isMarked(own)) return { ok: true, games: [...own.games] };
  const before = nearestMarked(matches, position, -1)?.game;
  const after = nearestMarked(matches, position, 1)?.game;
  if ((before && frame < before.start_frame!) || (after && frame > after.end_frame!)) {
    const other = before && frame < before.start_frame! ? before : after!;
    return {
      ok: false,
      reason: `Game ${position} is played ${other === before ? "after" : "before"} Game ${other.number} (frames ${other.start_frame}–${other.end_frame})`,
    };
  }
  const previous = matches.findLast((match) => (match.position ?? 0) < position);
  const start =
    previous === undefined
      ? 0
      : before && previous.games.includes(before)
        ? before.end_frame! + 1
        : frame;
  const end = after ? after.start_frame! - 1 : lastFrame;
  const bounds = end === null ? null : { start_frame: start, end_frame: Math.max(start, end) };
  const [first = newGame(position, null), ...rest] = own.games;
  return { ok: true, games: [bounds ? { ...first, ...bounds } : first, ...rest] };
}

/** Says which Game an edit made longer, or nothing: a Rally started between Games joins the last. */
export function grownGame(before: readonly Game[], after: readonly Game[]): string {
  const grown = after.find((game, i) => {
    const was = before[i] && boundsOf(before[i]);
    const now = boundsOf(game);
    return was && now && (now.start_frame < was.start_frame || now.end_frame > was.end_frame);
  });
  return grown
    ? `; Game ${grown.number} now covers frames ${grown.start_frame}–${grown.end_frame}`
    : "";
}

/** Commits a Games lane edge drag on the combined list. Every Rally stays in its own Match. */
export function moveCombinedGameEdge(
  { games, slots }: CombinedGames,
  index: number,
  edge: GameEdge,
  target: number,
): { slot: GameSlot; game: Game; message: string } | { slot: null; message: string } {
  const { frame, reason } = moveGameEdge(games, index, edge, target, true);
  const game = games[index];
  const slot = slots[index];
  if (!game || !slot || frame === null) return { slot: null, message: reason ?? "" };
  if ((edge === "start" ? game.start_frame : game.end_frame) === frame) {
    return { slot: null, message: reason ?? `Game ${game.number} unchanged` };
  }
  return {
    slot,
    game: withGameEdge(game, edge, frame),
    message: reason ?? `Game ${game.number} ${edge}s at frame ${frame}`,
  };
}

// --- Loading Matches that were annotated one at a time ------------------------------------------

function rallyBounds({ rallies }: Game): GameBounds | null {
  const spans = rallies.map(rallySpan).filter((span) => span !== null);
  if (spans.length === 0) return null;
  return {
    start_frame: Math.min(...spans.map(([start]) => start)),
    end_frame: Math.max(...spans.map(([, end]) => end)),
  };
}

const withBounds = (game: Game, bounds: GameBounds | null): Game => ({
  ...game,
  start_frame: bounds?.start_frame ?? null,
  end_frame: bounds?.end_frame ?? null,
});

const overlap = (a: GameBounds, b: GameBounds) =>
  a.start_frame <= b.end_frame && b.start_frame <= a.end_frame;

function videoEnd(matches: readonly MatchGames[], lastFrame: number | null): number {
  const ends = matches.flatMap(({ games }) => games.map((game) => game.end_frame ?? 0));
  return lastFrame ?? Math.max(0, ...ends);
}

/**
 * Hands the empty Games an operator marked inside one Match ("+ Game" in Game 1's) to the Matches
 * they belong to. A Match that already says where it was played keeps its own frames. They move
 * together or not at all, since a Match numbers its Games in a row: `kept` names the ones that
 * can't, because they have Rallies (which name their own Match's Players) or no Match to go to.
 */
export function handOverGames(
  matches: readonly MatchGames[],
  lastFrame: number | null,
): { matches: MatchGames[]; moved: number[]; kept: number[] } {
  const last = videoEnd(matches, lastFrame);
  const result = matches.map((match) => ({ ...match }));
  const moved: number[] = [];
  const kept: number[] = [];
  for (const source of result) {
    const [first, ...extra] = source.games;
    if (!first || extra.length === 0) continue;
    const targets = extra.map((game) => {
      const empty = game.rallies.length === 0 && adjustmentsOf(game).length === 0;
      return empty
        ? result.find((match) => match.position === game.number && match.games.length < 2)
        : undefined;
    });
    if (targets.includes(undefined)) {
      kept.push(...extra.map((game) => game.number));
      continue;
    }
    extra.forEach((game, i) => {
      const target = targets[i]!;
      const own = target.games[0] ?? newGame(game.number, null);
      if (acceptsBounds(own, boundsOf(game), last)) {
        target.games = [withBounds(own, boundsOf(game))];
      }
      moved.push(game.number);
    });
    source.games = [first];
  }
  return { matches: result, moved, kept };
}

/** Whether a Game no operator has marked yet can take `bounds`: they must hold all its Rallies. */
function acceptsBounds(own: Game, bounds: GameBounds | null, lastFrame: number): boolean {
  if (!bounds) return false;
  const rallies = rallyBounds(own);
  const played = playedSpan(boundsOf(own), rallies, lastFrame);
  if (!played) return true;
  return (
    rallies !== null &&
    played.start_frame === rallies.start_frame &&
    played.end_frame === rallies.end_frame &&
    bounds.start_frame <= rallies.start_frame &&
    rallies.end_frame <= bounds.end_frame
  );
}

/**
 * Shrinks Games that still cover the whole video to where their Match was played, so the Games of
 * separately annotated Matches no longer overlap. An edge nobody moved then stops at the
 * neighbouring Game. A Game that overlaps nothing keeps its frames.
 */
export function separateGames(
  matches: readonly MatchGames[],
  lastFrame: number | null,
): MatchGames[] {
  const last = videoEnd(matches, lastFrame);
  const framed = matches.map((match) => ({
    ...match,
    games: match.games.map((game) => (boundsOf(game) ? game : withBounds(game, rallyBounds(game)))),
  }));
  // Untouched Games first: once they shrink, one with a moved edge may overlap nothing.
  const untouched = (bounds: GameBounds) => playedSpan(bounds, null, last) === null;
  const shrunk = shrinkOverlapping(shrinkOverlapping(framed, last, untouched), last, () => true);
  return clipUnmovedEdges(shrunk, last);
}

/** Ends a Game before the next one, and starts it after the one before, where its own edge is still
 * the video's. Its Rallies stay inside. */
function clipUnmovedEdges(matches: readonly MatchGames[], lastFrame: number): MatchGames[] {
  const clip = (
    list: readonly MatchGames[],
    change: (game: Game, bounds: GameBounds, others: readonly Game[]) => GameBounds,
  ): MatchGames[] => {
    const marked = list.flatMap(({ games }) => games.filter((game) => boundsOf(game)));
    return list.map((match) => ({
      ...match,
      games: match.games.map((game) => {
        const bounds = boundsOf(game);
        if (!bounds) return game;
        const clipped = change(game, bounds, marked);
        return clipped === bounds ? game : withBounds(game, clipped);
      }),
    }));
  };
  const ended = clip(matches, (game, bounds, others) => {
    const starts = others
      .filter((other) => other.number > game.number)
      .map((other) => other.start_frame!)
      .filter((start) => start > bounds.start_frame && start <= bounds.end_frame);
    if (isEndMoved(bounds, lastFrame) || starts.length === 0) return bounds;
    const end_frame = Math.max(Math.min(...starts) - 1, rallyBounds(game)?.end_frame ?? 0);
    return { ...bounds, end_frame };
  });
  return clip(ended, (game, bounds, others) => {
    const ends = others
      .filter((other) => other.number < game.number)
      .map((other) => other.end_frame!)
      .filter((end) => end >= bounds.start_frame && end < bounds.end_frame);
    if (bounds.start_frame > 0 || ends.length === 0) return bounds;
    const first = rallyBounds(game)?.start_frame ?? Infinity;
    return { ...bounds, start_frame: Math.min(Math.max(...ends) + 1, first) };
  });
}

function shrinkOverlapping(
  matches: readonly MatchGames[],
  lastFrame: number,
  applies: (bounds: GameBounds) => boolean,
): MatchGames[] {
  return matches.map((match) => {
    const others = matches
      .filter((other) => other !== match)
      .flatMap(({ games }) => games.map(boundsOf).filter((bounds) => bounds !== null));
    const games = match.games.map((game) => {
      const bounds = boundsOf(game);
      if (!bounds || !applies(bounds) || !others.some((other) => overlap(other, bounds))) {
        return game;
      }
      return withBounds(game, playedSpan(bounds, rallyBounds(game), lastFrame));
    });
    return { ...match, games };
  });
}
