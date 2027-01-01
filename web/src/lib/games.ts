import type { Adjustment, Game, Rally } from "../api/client";
import type { Selection } from "./annotate";
import { adjustmentsOf, followedRally, isFramed, renumberRallies, type Roster } from "./rallyLog";
import { normalizeGame } from "./sideout";

/**
 * Game spans on the video and which Game each Rally belongs to (ADR 0017). A Game's span is
 * inclusive at both ends, or it has no bounds yet. Games never overlap and follow Game number
 * order; gaps between them (timeouts, breaks) are allowed. A framed Rally belongs to the Game
 * whose span holds it, and an Unseen Rally moves with the framed Rally before it in its Game.
 */

export interface GameBounds {
  start_frame: number;
  end_frame: number;
}

export type GameEdge = "start" | "end";

export function newGame(number: number, bounds: GameBounds | null, rallies: Rally[] = []): Game {
  return {
    number,
    start_frame: bounds?.start_frame ?? null,
    end_frame: bounds?.end_frame ?? null,
    rallies,
    adjustments: [],
  };
}

/** A Game's span, or null while it has no bounds. */
export function boundsOf(game: Game): GameBounds | null {
  if (game.start_frame === null || game.end_frame === null) return null;
  return { start_frame: game.start_frame, end_frame: game.end_frame };
}

/** The frames a framed Rally covers (an open-ended Rally counts by its start); null if Unseen. */
export function rallySpan(rally: Rally): [number, number] | null {
  if (rally.start_frame === null) return null;
  return [rally.start_frame, Math.max(rally.start_frame, rally.end_frame ?? rally.start_frame)];
}

/** The index of the Game whose span holds `frame`, or -1. */
export function gameAtFrame(games: readonly Game[], frame: number): number {
  return games.findIndex((game) => {
    const bounds = boundsOf(game);
    return bounds !== null && bounds.start_frame <= frame && frame <= bounds.end_frame;
  });
}

/** The index of the Game whose span holds the whole framed Rally, or -1. */
export function gameHoldingRally(games: readonly Game[], rally: Rally): number {
  const span = rallySpan(rally);
  if (!span) return -1;
  return games.findIndex((game) => {
    const bounds = boundsOf(game);
    return bounds !== null && bounds.start_frame <= span[0] && span[1] <= bounds.end_frame;
  });
}

/** The index of the bounded Game nearest `index` in `direction`, or -1. */
export function boundedNeighbour(games: readonly Game[], index: number, direction: 1 | -1): number {
  for (let i = index + direction; i >= 0 && i < games.length; i += direction) {
    if (boundsOf(games[i]!)) return i;
  }
  return -1;
}

/**
 * Extends a bounded Game's end to cover `frame` when no later bounded Game is in the way
 * (for example, continuing to annotate a migrated Match past its last migrated Rally).
 */
export function extendGameEnd(games: Game[], gameIndex: number, frame: number): Game[] {
  const game = games[gameIndex];
  if (!game || game.end_frame === null || frame <= game.end_frame) return games;
  const next = boundedNeighbour(games, gameIndex, 1);
  if (next >= 0 && games[next]!.start_frame! <= frame) return games;
  const updated = [...games];
  updated[gameIndex] = { ...game, end_frame: frame };
  return updated;
}

/** A framed Rally and the Unseen Rallies that move with it. */
interface RallyGroup {
  anchor: Rally;
  members: Rally[];
}

/**
 * Re-nests every framed Rally into the Game whose span holds it, keeping a Rally that no Game
 * holds (outside every Game, or straddling a boundary) in its Game for the Issues lane to flag.
 * Unseen Rallies move with the framed Rally just before them in their Game; one before every
 * framed Rally of its Game moves with the first, and a Game with no framed Rally keeps its own.
 * Changed Games are renumbered and side-out facts recomputed from the first change. Returns the
 * same `games` when nothing moves, and the selection follows the selected Rally.
 */
export function nestRallies(
  games: readonly Game[],
  roster: Roster,
  selection: Selection,
): { games: readonly Game[]; selection: Selection } {
  const kept: Rally[][] = games.map(() => []);
  const groups: RallyGroup[][] = games.map(() => []);
  games.forEach((game, gi) => {
    const own: RallyGroup[] = [];
    let lead: Rally[] = [];
    for (const rally of game.rallies) {
      if (isFramed(rally)) {
        own.push({ anchor: rally, members: [...lead, rally] });
        lead = [];
      } else if (own.length > 0) {
        own.at(-1)!.members.push(rally);
      } else {
        lead.push(rally);
      }
    }
    kept[gi] = lead;
    for (const group of own) {
      const home = gameHoldingRally(games, group.anchor);
      groups[home >= 0 ? home : gi]!.push(group);
    }
  });

  const placed = games.map((_, gi) => [
    ...kept[gi]!,
    ...groups[gi]!.toSorted((a, b) => a.anchor.start_frame! - b.anchor.start_frame!).flatMap(
      (group) => group.members,
    ),
  ]);
  const firstChange = games.map((game, gi) => {
    const rallies = placed[gi]!;
    const at = rallies.findIndex((rally, ri) => rally !== game.rallies[ri]);
    if (at >= 0) return at;
    return rallies.length === game.rallies.length ? -1 : rallies.length;
  });
  if (firstChange.every((at) => at < 0)) return { games, selection };

  const adjustments = followingAdjustments(games, placed);
  const nested = games.map((game, gi) => {
    const from = firstChange[gi]!;
    if (from < 0) return game;
    return normalizeGame(
      { ...game, rallies: renumberRallies(placed[gi]!), adjustments: adjustments[gi]! },
      roster,
      from - 1,
    );
  });

  const selected =
    selection.rally === null ? undefined : games[selection.game]?.rallies[selection.rally];
  if (!selected) return { games: nested, selection };
  for (let gi = 0; gi < placed.length; gi++) {
    const ri = placed[gi]!.indexOf(selected);
    if (ri >= 0) return { games: nested, selection: { ...selection, game: gi, rally: ri } };
  }
  return { games: nested, selection };
}

/**
 * Each Game's Adjustments once its Rallies are `placed`: an Adjustment stays after the Rally
 * `followedRally` names, in whichever Game that Rally now is, and one before a Game's first Rally
 * stays there.
 */
function followingAdjustments(
  games: readonly Game[],
  placed: readonly (readonly Rally[])[],
): Adjustment[][] {
  const result: Adjustment[][] = games.map((game) =>
    adjustmentsOf(game).filter((adjustment) => followedRally(adjustment, game.rallies.length) < 0),
  );
  const following = new Map<Rally, Adjustment[]>();
  for (const game of games) {
    for (const adjustment of adjustmentsOf(game)) {
      const rally = game.rallies[followedRally(adjustment, game.rallies.length)];
      if (rally) following.set(rally, [...(following.get(rally) ?? []), adjustment]);
    }
  }
  placed.forEach((rallies, gi) => {
    rallies.forEach((rally, ri) => {
      for (const adjustment of following.get(rally) ?? []) {
        result[gi]!.push(
          adjustment.after_rally === ri + 1 ? adjustment : { ...adjustment, after_rally: ri + 1 },
        );
      }
    });
  });
  return result;
}

/**
 * The frames a Game edge can move between: the neighbouring Game (or frame 0) and the Game's
 * other edge. Null for a Game with no bounds. Used to keep Timeline snapping inside them.
 * `separate` Games are each a Match of their own (ADR 0037) and can't take in another's Rallies.
 */
export function gameEdgeBounds(
  games: readonly Game[],
  gameIndex: number,
  edge: GameEdge,
  separate = false,
): { min: number; max: number } | null {
  const game = games[gameIndex];
  const bounds = game && boundsOf(game);
  if (!bounds) return null;
  const other = separate ? otherRallyBeyond(games, gameIndex, edge) : null;
  if (edge === "start") {
    const previous = games[boundedNeighbour(games, gameIndex, -1)];
    const min = Math.max(previous ? previous.end_frame! + 1 : 0, other ? other.last + 1 : 0);
    return { min, max: bounds.end_frame };
  }
  const next = games[boundedNeighbour(games, gameIndex, 1)];
  const max = Math.min(next ? next.start_frame! - 1 : Infinity, other ? other.first - 1 : Infinity);
  return { min: bounds.start_frame, max };
}

/** The nearest framed Rally of another Game that lies past this Game's edge. */
function otherRallyBeyond(games: readonly Game[], gameIndex: number, edge: GameEdge) {
  const { start_frame, end_frame } = games[gameIndex]!;
  if (start_frame === null || end_frame === null) return null;
  const beyond = games.flatMap((game, gi) =>
    gi === gameIndex
      ? []
      : game.rallies.flatMap((rally) => {
          const span = rallySpan(rally);
          if (!span || (edge === "start" ? span[1] >= start_frame : span[0] <= end_frame)) {
            return [];
          }
          return [{ game, rally, first: span[0], last: span[1] }];
        }),
  );
  beyond.sort((a, b) => (edge === "start" ? b.last - a.last : a.first - b.first));
  return beyond[0] ?? null;
}

/**
 * The nearest legal frame for a Game edge drag, and why it stopped there. An edge stops at the
 * neighbouring Game (Games can't overlap), at the Game's other edge, and at the edge of a Rally
 * it would otherwise cut in two: the edge it reaches first coming from where the Game edge is.
 * Between `separate` Games it also stops before taking in another Game's Rally.
 */
export function moveGameEdge(
  games: readonly Game[],
  gameIndex: number,
  edge: GameEdge,
  frame: number,
  separate = false,
): { frame: number | null; reason: string | null } {
  const game = games[gameIndex];
  const bounds = game && boundsOf(game);
  if (!game || !bounds) return { frame: null, reason: "This Game has no frames yet" };
  const start = edge === "start";
  const current = start ? bounds.start_frame : bounds.end_frame;

  let low: number;
  let high: number;
  let lowReason: string;
  let highReason: string;
  if (start) {
    const previous = games[boundedNeighbour(games, gameIndex, -1)];
    low = previous ? previous.end_frame! + 1 : 0;
    lowReason = previous
      ? `Stopped after Game ${previous.number} (frame ${low})`
      : "Stopped at the start of the video (frame 0)";
    high = bounds.end_frame;
    highReason = `Stopped at this Game's end (frame ${high})`;
  } else {
    const next = games[boundedNeighbour(games, gameIndex, 1)];
    low = bounds.start_frame;
    lowReason = `Stopped at this Game's start (frame ${low})`;
    high = next ? next.start_frame! - 1 : Infinity;
    highReason = next ? `Stopped before Game ${next.number} (frame ${high})` : "";
  }
  const blocker = separate ? otherRallyBeyond(games, gameIndex, edge) : null;
  if (blocker) {
    const label = `G${blocker.game.number} R${blocker.rally.number}`;
    if (start && blocker.last + 1 > low) {
      low = blocker.last + 1;
      lowReason = `Stopped after ${label} (frame ${low}), a Rally of another Game`;
    } else if (!start && blocker.first - 1 < high) {
      high = blocker.first - 1;
      highReason = `Stopped before ${label} (frame ${high}), a Rally of another Game`;
    }
  }
  if (low > high) return { frame: current, reason: `No frame fits this Game's ${edge} limits` };

  let target = Math.min(Math.max(frame, low), high);
  let reason = frame < low ? lowReason : frame > high ? highReason : null;
  const cutting = (at: number) => {
    for (const other of games) {
      for (const rally of other.rallies) {
        const span = rallySpan(rally);
        if (!span) continue;
        const [first, last] = span;
        if (start ? first < at && at <= last : first <= at && at < last) {
          return { rally, game: other, first, last };
        }
      }
    }
    return undefined;
  };
  const cut = target === current ? undefined : cutting(target);
  if (cut) {
    // Coming from the current edge, the drag meets one edge of the Rally first.
    const outward = start ? target < current : target > current;
    const excluded = start ? cut.last + 1 : cut.first - 1;
    const included = start ? cut.first : cut.last;
    const stop = outward ? excluded : included;
    target = Math.min(Math.max(stop, low), high);
    if (cutting(target)) return { frame: current, reason: `No frame fits this Game's ${edge}` };
    const label = `G${cut.game.number} R${cut.rally.number}`;
    reason = outward
      ? `Stopped ${start ? "after" : "before"} ${label} (frame ${target}) so it isn't split`
      : `Stopped at the ${start ? "start" : "end"} of ${label} (frame ${target}) so it isn't split`;
  }
  return { frame: target, reason };
}

/** Replaces one bound on a copy of the Game, for preview and commit. */
export function withGameEdge(game: Game, edge: GameEdge, frame: number): Game {
  return edge === "start" ? { ...game, start_frame: frame } : { ...game, end_frame: frame };
}

/** A framed Rally that `frame` falls strictly inside, so a Game boundary there would cut it. */
export function rallyCutAt(
  games: readonly Game[],
  frame: number,
): { game: Game; rally: Rally } | undefined {
  for (const game of games) {
    for (const rally of game.rallies) {
      const span = rallySpan(rally);
      if (span && span[0] < frame && frame <= span[1]) return { game, rally };
    }
  }
  return undefined;
}

function firstFramedStart(game: Game): number | null {
  return game.rallies.find(isFramed)?.start_frame ?? null;
}

export function lastFramedEnd(games: readonly Game[]): number | null {
  let last: number | null = null;
  for (const game of games) {
    for (const rally of game.rallies) {
      const span = rallySpan(rally);
      if (span) last = Math.max(last ?? span[1], span[1]);
    }
  }
  return last;
}

/**
 * How Start Game N + 1 at the playhead would go: which Game it ends on the frame before the
 * playhead (giving that Game bounds if it had none) and the new Game's span, up to the next
 * Game or the end of the video; or why it can't.
 */
export type NextGamePlan =
  | { ok: true; ended: number | null; games: Game[]; created: number }
  | { ok: false; reason: string; number: number };

export function planNextGame(
  games: readonly Game[],
  frame: number,
  lastFrame: number | null,
): NextGamePlan {
  const cut = rallyCutAt(games, frame);
  if (games.length === 0) {
    if (cut) return { ok: false, reason: cutReason(cut, frame), number: 1 };
    const bounds =
      lastFrame === null ? null : { start_frame: frame, end_frame: Math.max(frame, lastFrame) };
    return { ok: true, ended: null, games: [newGame(1, bounds)], created: 0 };
  }

  const starts = games.map((game) => game.start_frame ?? firstFramedStart(game));
  let current = starts.findLastIndex((start) => start !== null && start <= frame);
  if (current < 0) {
    const first = starts.findIndex((start) => start !== null);
    if (first >= 0) {
      return {
        ok: false,
        reason: `The playhead is before Game ${games[first]!.number} (frame ${starts[first]})`,
        number: 1,
      };
    }
    // No Game has a frame yet: end the last one at the playhead.
    current = games.length - 1;
  }
  const game = games[current]!;
  const number = game.number + 1;
  if (cut) return { ok: false, reason: cutReason(cut, frame), number };
  const previous = games[boundedNeighbour(games, current, -1)];
  const minStart = previous ? previous.end_frame! + 1 : 0;
  const rawStart = starts[current] ?? 0;
  const start = Math.max(rawStart, minStart);
  if (frame <= start) {
    return {
      ok: false,
      reason:
        previous && rawStart < minStart
          ? `No room for Game ${game.number} after Game ${previous.number} (ends at frame ${previous.end_frame}): move the playhead past frame ${minStart}`
          : frame === start
            ? `Game ${game.number} already starts at frame ${frame}`
            : `Move the playhead past Game ${game.number}'s start (frame ${start})`,
      number,
    };
  }

  let nextStart: number | null = null;
  for (let i = current + 1; i < starts.length; i++) {
    const candidate = starts[i];
    if (candidate != null && (nextStart === null || candidate < nextStart)) {
      nextStart = candidate;
    }
  }
  const end = game.end_frame;
  const newEnd =
    end !== null && end >= frame
      ? end
      : nextStart !== null
        ? nextStart - 1
        : lastFrame !== null
          ? Math.max(frame, lastFrame)
          : Math.max(frame, lastFramedEnd(games) ?? frame);
  const ended: Game = {
    ...game,
    start_frame: start,
    end_frame: end !== null && end < frame ? end : frame - 1,
  };
  const next = [...games];
  next.splice(current, 1, ended, newGame(number, { start_frame: frame, end_frame: newEnd }));
  return {
    ok: true,
    ended: current,
    games: next.map((g, i) => (g.number === i + 1 ? g : { ...g, number: i + 1 })),
    created: current + 1,
  };
}

function cutReason({ game, rally }: { game: Game; rally: Rally }, frame: number): string {
  const end = rally.end_frame ?? rally.start_frame;
  return `The playhead (frame ${frame}) is inside G${game.number} R${rally.number} (frames ${rally.start_frame}–${end}): move it to the Rally's start or past its end`;
}

/** The label of Start Game N + 1 at the playhead, for menus. */
export function nextGameLabel(plan: NextGamePlan): string {
  const number = plan.ok ? plan.games[plan.created]!.number : plan.number;
  return `Start Game ${number} at playhead`;
}
