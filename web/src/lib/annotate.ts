import type {
  Adjustment,
  AdjustmentKind,
  Challenge,
  ContactKind,
  CourtPoint,
  ErrorKind,
  Game,
  Let,
  Parity,
  Rally,
  RallyEntry,
  RallyStartField,
  RefereeCall,
  Score,
  Shot,
  ShotClass,
  ShotError,
  ShotPosition,
  Zone,
} from "../api/client";
import { clampCourtPoint } from "./courtView";
import {
  boundedNeighbour,
  boundsOf,
  extendGameEnd,
  type GameBounds,
  type GameEdge,
  gameAtFrame,
  lastFramedEnd,
  moveGameEdge,
  nestRallies,
  newGame,
  planNextGame,
  rallySpan,
  withGameEdge,
} from "./games";
import {
  adjustmentsOf,
  contactZoneFor,
  type Fact,
  followRallies,
  FRONTCOURT_MAX_Y_FT,
  firstPlayer,
  formatScore,
  inferred,
  isFramed,
  isGap,
  isShot,
  known,
  letsOf,
  newRally,
  newShot,
  observed,
  otherTeam,
  partnerOf,
  playerName,
  renumberGames,
  renumberRallies,
  type Roster,
  sameFact,
  shotsOf,
  sortEntries,
  teamOf,
  teamPlayers,
  UNKNOWN,
  withAllPositions,
} from "./rallyLog";
import { manualWinner, nextSideoutState, normalizeGame } from "./sideout";

/**
 * Rally and Shot entry in the Annotate workspace (#12): every key's edit to the Match's Games as
 * a pure function, so each one is one undo step (docs/annotation-ui.md, "Keymap").
 */

/** What the operator is working on: a Game, a Rally in it, and a Shot or Observation Gap. */
export interface Selection {
  /** Index into the Games: the active Game. */
  game: number;
  /** Index into the active Game's Rallies. */
  rally: number | null;
  /** Index into the selected Rally's entries. */
  entry: number | null;
}

export const NO_SELECTION: Selection = { game: 0, rally: null, entry: null };

export interface AnnotateContext {
  games: Game[];
  selection: Selection;
  roster: Roster;
  /** The playhead. */
  frame: number;
  /** The video's last frame, when known: a Match's first Game runs to it. */
  lastFrame?: number | null;
}

export interface AnnotateEdit {
  games: Game[];
  selection: Selection;
  message: string;
}

/** The Rally under the selection, if there is one. */
export function selectedRally(games: readonly Game[], selection: Selection): Rally | undefined {
  if (selection.rally === null) return undefined;
  return games[selection.game]?.rallies[selection.rally];
}

export function selectedEntry(
  games: readonly Game[],
  selection: Selection,
): RallyEntry | undefined {
  if (selection.entry === null) return undefined;
  return selectedRally(games, selection)?.entries[selection.entry];
}

export function selectedShot(games: readonly Game[], selection: Selection): Shot | undefined {
  const entry = selectedEntry(games, selection);
  return isShot(entry) ? entry : undefined;
}

/** A valid selection for these Games: indices clamped, entries dropped when gone. */
export function clampSelection(games: readonly Game[], selection: Selection): Selection {
  if (games.length === 0) return NO_SELECTION;
  const game = Math.min(Math.max(0, selection.game), games.length - 1);
  const rallies = games[game]!.rallies;
  const rally =
    selection.rally === null || rallies.length === 0
      ? null
      : Math.min(selection.rally, rallies.length - 1);
  const entries = rally === null ? [] : rallies[rally]!.entries;
  const entry =
    rally === null || selection.entry === null || selection.entry >= entries.length
      ? null
      : selection.entry;
  return { game, rally, entry };
}

/** Selects a Rally and its first Shot (if any). */
export function selectRally(games: readonly Game[], game: number, rally: number): Selection {
  const entries = games[game]?.rallies[rally]?.entries ?? [];
  const first = entries.findIndex(isShot);
  return { game, rally, entry: first < 0 ? null : first };
}

/**
 * Toggles a Rally: clicking the selected Rally clears it (and any Shot) while keeping the active
 * Game; clicking another Rally selects it and its first Shot.
 */
export function toggleRally(
  games: readonly Game[],
  selection: Selection,
  game: number,
  rally: number,
): Selection {
  if (selection.game === game && selection.rally === rally) {
    return { game, rally: null, entry: null };
  }
  return selectRally(games, game, rally);
}

/**
 * Toggles a Shot (or Observation Gap): clicking the selected one deselects it while keeping the
 * Rally selected; clicking another selects it.
 */
export function toggleShot(
  selection: Selection,
  game: number,
  rally: number,
  entry: number,
): Selection {
  if (selection.game === game && selection.rally === rally && selection.entry === entry) {
    return { game, rally, entry: null };
  }
  return { game, rally, entry };
}

/**
 * `Esc` (with no inline form open): steps back one selection level — Shot (or Observation Gap) →
 * Rally → nothing — keeping the active Game.
 */
export function deselectSelection(selection: Selection): Selection {
  if (selection.entry !== null) return { ...selection, entry: null };
  if (selection.rally !== null) return { ...selection, rally: null, entry: null };
  return selection;
}

function unchanged(ctx: AnnotateContext, message: string): AnnotateEdit {
  return { games: ctx.games, selection: ctx.selection, message };
}

function rallyLabel(game: Game, rally: Rally): string {
  return `G${game.number} R${rally.number}`;
}

/**
 * Replaces one Game, normalising it (Shot numbers, winners, cascade after `fromIndex`). When
 * Rallies were added, removed or moved, `newIndexOf` maps each old Rally index to its new one
 * (-1 for before the first) so every Adjustment stays after the same Rally.
 */
function withGame(
  ctx: AnnotateContext,
  gameIndex: number,
  rallies: Rally[],
  fromIndex: number,
  newIndexOf?: (oldIndex: number) => number,
): Game[] {
  const games = [...ctx.games];
  const game = games[gameIndex]!;
  const adjustments = adjustmentsOf(game);
  games[gameIndex] = normalizeGame(
    {
      ...game,
      rallies: renumberRallies(rallies),
      ...(newIndexOf && adjustments.length > 0
        ? { adjustments: followRallies(adjustments, game.rallies.length, newIndexOf) }
        : {}),
    },
    ctx.roster,
    fromIndex,
  );
  return games;
}

/** Where old Rally indices go when one Rally is inserted at `at`. */
function afterInsertAt(at: number): (oldIndex: number) => number {
  return (i) => (i >= at ? i + 1 : i);
}

/** Where old Rally indices go when the Rally at `from` moves to `to`. */
function afterMove(from: number, to: number): (oldIndex: number) => number {
  return (i) => {
    if (i === from) return to;
    const without = i > from ? i - 1 : i;
    return without >= to ? without + 1 : without;
  };
}

function bounceProblem(entries: readonly RallyEntry[]): string | undefined {
  let lastBounce: number | null = null;
  for (const shot of entries) {
    if (!isShot(shot)) continue;
    const contact = shot.contact_frame.value;
    if (contact !== null && lastBounce !== null && contact <= lastBounce)
      return `Bounce must be before the next contact at frame ${contact}`;
    const bounce = shot.bounce_frame?.value;
    if (bounce != null) {
      if (contact !== null && bounce <= contact)
        return `Bounce must be after contact at frame ${contact}`;
      lastBounce = bounce;
    }
  }
}

/** An edit to the selected Rally: its first edit makes it In progress; later Rallies cascade. */
function editRally(
  ctx: AnnotateContext,
  change: (rally: Rally) => Rally | string,
  selection?: (rally: Rally) => Selection,
): AnnotateEdit {
  const { selection: sel } = ctx;
  const rally = selectedRally(ctx.games, sel);
  if (!rally || sel.rally === null)
    return unchanged(ctx, "Select a Rally first (Shift+I starts one)");
  const changed = change(rally);
  if (typeof changed === "string") return unchanged(ctx, changed);
  if (changed.entries !== rally.entries) {
    const problem = bounceProblem(changed.entries);
    if (problem) return unchanged(ctx, problem);
  }
  const next: Rally = {
    ...changed,
    status: changed.status === "empty" ? "in_progress" : changed.status,
  };
  const rallies = [...ctx.games[sel.game]!.rallies];
  rallies[sel.rally] = next;
  const games = withGame(ctx, sel.game, rallies, sel.rally);
  return {
    games,
    selection: selection?.(next) ?? sel,
    message: "",
  };
}

/** An edit to the selected Shot. */
function editShot(
  ctx: AnnotateContext,
  change: (shot: Shot, rally: Rally) => Shot | string,
  message: (shot: Shot) => string,
): AnnotateEdit {
  const entry = ctx.selection.entry;
  const shot = selectedShot(ctx.games, ctx.selection);
  if (!shot || entry === null) return unchanged(ctx, "Select a Shot first (M adds one)");
  let after: Shot | undefined;
  const edit = editRally(ctx, (rally) => {
    const changed = change(shot, rally);
    if (typeof changed === "string") return changed;
    after = changed;
    const entries = [...rally.entries];
    entries[entry] = changed;
    return { ...rally, entries };
  });
  if (!after || edit.games === ctx.games) return edit;
  const saved = selectedShot(edit.games, edit.selection) ?? after;
  return { ...edit, message: message(saved) };
}

// --- Games and Rallies --------------------------------------------------------------------

/** Game 1 runs over the whole video when it is known (ADR 0017). */
function ensureGame(ctx: AnnotateContext): AnnotateContext {
  if (ctx.games.length > 0) return { ...ctx, selection: clampSelection(ctx.games, ctx.selection) };
  const last = ctx.lastFrame ?? null;
  const game = newGame(1, last === null ? null : { start_frame: 0, end_frame: last });
  return { ...ctx, games: [game], selection: NO_SELECTION };
}

/**
 * After an edit that moves a Rally or a Game boundary, re-nests each framed Rally into the Game
 * that holds it (ADR 0017) and says when the selected Rally changed Game.
 */
function nested(ctx: AnnotateContext, edit: AnnotateEdit): AnnotateEdit {
  if (edit.games === ctx.games) return edit;
  const result = nestRallies(edit.games, ctx.roster, edit.selection);
  if (result.games === edit.games) return edit;
  const games = [...result.games];
  const { selection } = result;
  let message = edit.message;
  if (selection.rally !== null && selection.game !== edit.selection.game) {
    const game = games[selection.game]!;
    message += `${message ? "; " : ""}now ${rallyLabel(game, game.rallies[selection.rally]!)}`;
  }
  return { games, selection, message };
}

/** A framed Rally (other than `except`) whose span holds `frame`, across every Game. */
function rallyContaining(
  games: readonly Game[],
  frame: number,
  except: { game: number; rally: number } | null,
): { gameIndex: number; rallyIndex: number; game: Game; rally: Rally } | undefined {
  for (let gi = 0; gi < games.length; gi++) {
    const game = games[gi]!;
    for (let ri = 0; ri < game.rallies.length; ri++) {
      if (except && gi === except.game && ri === except.rally) continue;
      const rally = game.rallies[ri]!;
      const span = rallySpan(rally);
      if (span && span[0] <= frame && frame <= span[1]) {
        return { gameIndex: gi, rallyIndex: ri, game, rally };
      }
    }
  }
  return undefined;
}

/** A framed Rally (other than `except`) starting within `[start, end]`, across every Game. */
function rallyStartingIn(
  games: readonly Game[],
  start: number,
  end: number,
  except: { game: number; rally: number },
): { game: Game; rally: Rally } | undefined {
  for (let gi = 0; gi < games.length; gi++) {
    const game = games[gi]!;
    for (let ri = 0; ri < game.rallies.length; ri++) {
      if (gi === except.game && ri === except.rally) continue;
      const rally = game.rallies[ri]!;
      if (rally.start_frame !== null && rally.start_frame >= start && rally.start_frame <= end) {
        return { game, rally };
      }
    }
  }
  return undefined;
}

/** Moves the Rally at `index` among the framed Rallies by start frame; returns its new index. */
function placeChronologically(rallies: Rally[], index: number): number {
  const [rally] = rallies.splice(index, 1);
  const start = rally!.start_frame ?? 0;
  let at = rallies.findIndex((r) => r.start_frame !== null && r.start_frame > start);
  if (at < 0) at = rallies.length;
  rallies.splice(at, 0, rally!);
  return at;
}

function firstShotFrame(rally: Rally): number | null {
  const first = shotsOf(rally).find(
    (s) => s.contact_frame.value !== null || s.bounce_frame?.value != null,
  );
  return first?.contact_frame.value ?? first?.bounce_frame?.value ?? null;
}

function lastShotFrame(rally: Rally): number | null {
  const last = shotsOf(rally).findLast(
    (s) => s.contact_frame.value !== null || s.bounce_frame?.value != null,
  );
  return last?.bounce_frame?.value ?? last?.contact_frame.value ?? null;
}

function firstRallyStartAfterLets(lets: readonly Let[]): number | null {
  const last = lets.findLast((attempt) => attempt.end_frame != null || attempt.start_frame != null);
  const lastFrame = last?.end_frame ?? last?.start_frame;
  return lastFrame == null ? null : lastFrame + 1;
}

function rallyStartProblem(lets: readonly Let[], frame: number | null): string | null {
  const firstStart = firstRallyStartAfterLets(lets);
  return firstStart !== null && frame !== null && frame < firstStart
    ? `A Rally must start after its last Let (frame ${firstStart - 1})`
    : null;
}

export type RallyEdge = "start" | "end";

type RallyEdgeLimits =
  | { ok: false; frame: number | null; reason: string }
  | {
      ok: true;
      start: boolean;
      low: number;
      high: number;
      outerReason: string;
      innerLabel: string;
    };

/** With `separate` Games, each a Match of its own (ADR 0037), a Rally can't enter another Game. */
function rallyEdgeLimits(
  games: readonly Game[],
  selection: Selection,
  edge: RallyEdge,
  separate = false,
): RallyEdgeLimits {
  const rally = selectedRally(games, selection);
  if (!rally || rally.start_frame === null) {
    return { ok: false, frame: null, reason: "Select a framed Rally first" };
  }
  const start = edge === "start";
  const current = start ? rally.start_frame : rally.end_frame;
  if (current === null) {
    return { ok: false, frame: null, reason: "Set the open-ended Rally's end with Shift+O" };
  }

  // The Timeline covers every Game. An earlier open Rally still has a start that this
  // Rally can't move past. Other earlier Rallies might extend past that start.
  const ordered = framedRallies(games).toSorted(
    (a, b) => a.value.start_frame! - b.value.start_frame!,
  );
  const at = ordered.findIndex((r) => r.game === selection.game && r.rally === selection.rally);
  const neighbours = start ? ordered.slice(0, at) : ordered.slice(at + 1, at + 2);
  let outerFrame = start ? 0 : Infinity;
  let outerReason = "Stopped at the start of the video (frame 0)";
  for (const { value: other, gameNumber } of neighbours) {
    const boundary = start ? (other.end_frame ?? other.start_frame!) + 1 : other.start_frame! - 1;
    if (start ? boundary < outerFrame : boundary > outerFrame) continue;
    outerFrame = boundary;
    const label = `G${gameNumber} R${other.number}`;
    const limit = start && other.end_frame === null ? `the start of ${label}` : label;
    outerReason = `Stopped ${start ? "after" : "before"} ${limit} (frame ${boundary})`;
  }
  for (const [gi, game] of separate ? games.entries() : []) {
    const bounds = gi === selection.game ? null : boundsOf(game);
    if (!bounds || (start ? bounds.end_frame >= current : bounds.start_frame <= current)) continue;
    const boundary = start ? bounds.end_frame + 1 : bounds.start_frame - 1;
    if (start ? boundary <= outerFrame : boundary >= outerFrame) continue;
    outerFrame = boundary;
    outerReason = `Stopped ${start ? "after" : "before"} Game ${game.number} (frame ${boundary})`;
  }
  const firstStart = start ? firstRallyStartAfterLets(letsOf(rally)) : null;
  if (firstStart !== null && firstStart > outerFrame) {
    outerFrame = firstStart;
    outerReason = `Stopped after this Rally's last Let (frame ${outerFrame})`;
  }

  let innerFrame = start ? (rally.end_frame ?? Infinity) : rally.start_frame;
  let innerLabel = start ? "this Rally's end" : "this Rally's start";
  for (const shot of shotsOf(rally)) {
    const number = shot.shot_number.value;
    for (const [name, frame] of [
      ["contact", shot.contact_frame.value],
      ["bounce", shot.bounce_frame?.value],
    ] as const) {
      if (frame == null || (start ? frame > innerFrame : frame < innerFrame)) continue;
      innerFrame = frame;
      innerLabel = `${number === null ? "a Shot" : `Shot ${number}`}'s ${name}`;
    }
  }

  const [low, high] = start ? [outerFrame, innerFrame] : [innerFrame, outerFrame];
  if (low > high) {
    return { ok: false, frame: current, reason: `No frame fits this Rally's ${edge} limits` };
  }
  return { ok: true, start, low, high, outerReason, innerLabel };
}

/** Legal inclusive frame bounds `[min, max]` for dragging a Rally's edge, or null if none fit. */
export function rallyEdgeBounds(
  games: readonly Game[],
  selection: Selection,
  edge: RallyEdge,
  separate = false,
): { min: number; max: number } | null {
  const limits = rallyEdgeLimits(games, selection, edge, separate);
  return limits.ok ? { min: limits.low, max: limits.high } : null;
}

/** The nearest legal frame for a Rally edge drag, and why it stopped there. */
export function moveRallyEdge(
  games: readonly Game[],
  selection: Selection,
  edge: RallyEdge,
  frame: number,
  separate = false,
): { frame: number | null; reason: string | null } {
  const limits = rallyEdgeLimits(games, selection, edge, separate);
  if (!limits.ok) return { frame: limits.frame, reason: limits.reason };
  const { start, low, high, outerReason, innerLabel } = limits;
  if (frame < low || frame > high) {
    const clamped = frame < low ? low : high;
    const stoppedOutside = start ? frame < low : frame > high;
    return {
      frame: clamped,
      reason: stoppedOutside ? outerReason : `Stopped at ${innerLabel} (frame ${clamped})`,
    };
  }
  return { frame, reason: null };
}

/** Replaces one bound on a copy of the Rally, for preview and commit. */
export function withRallyEdge(rally: Rally, edge: RallyEdge, frame: number): Rally {
  return edge === "start" ? { ...rally, start_frame: frame } : { ...rally, end_frame: frame };
}

/**
 * Commits a Timeline edge drag without changing the selected entry or the Rally's order in its
 * Game; the Rally then moves to the Game that holds it, if that changed.
 */
export function setRallyEdge(ctx: AnnotateContext, edge: RallyEdge, target: number): AnnotateEdit {
  return nested(ctx, moveRallyEdgeTo(ctx, edge, target));
}

function moveRallyEdgeTo(ctx: AnnotateContext, edge: RallyEdge, target: number): AnnotateEdit {
  const { frame, reason } = moveRallyEdge(ctx.games, ctx.selection, edge, target);
  const rally = selectedRally(ctx.games, ctx.selection);
  if (!rally || frame === null) return unchanged(ctx, reason ?? "");
  const current = edge === "start" ? rally.start_frame : rally.end_frame;
  const label = rallyLabel(ctx.games[ctx.selection.game]!, rally);
  if (current === frame) return unchanged(ctx, reason ?? `${label} unchanged`);
  const edit = editRally(ctx, (r) => withRallyEdge(r, edge, frame));
  return { ...edit, message: reason ?? `${label} ${edge}s at frame ${frame}` };
}

/** How Rally start at the playhead would act on a selected Rally. */
export function rallyStartTarget(
  rally: Rally,
  frame: number,
): { targetsSelectedRally: boolean; disabledReason?: string } {
  if (isFramed(rally) && rally.end_frame !== null && frame > rally.end_frame) {
    return {
      targetsSelectedRally: false,
      disabledReason: "Move the playhead to or before this Rally’s end",
    };
  }
  const letProblem = rallyStartProblem(letsOf(rally), frame);
  if (letProblem) return { targetsSelectedRally: true, disabledReason: letProblem };
  const first = firstShotFrame(rally);
  if (first !== null && frame > first) {
    return {
      targetsSelectedRally: !isFramed(rally) || rally.end_frame !== null,
      disabledReason: `A Rally must start at or before its first Shot (frame ${first})`,
    };
  }
  return { targetsSelectedRally: true };
}

/**
 * `Shift+I`: starts a new open-ended Rally at the playhead (when none is selected, or the
 * playhead is past the selected Rally's end), or moves the selected Rally's start here.
 */
export function markRallyStart(input: AnnotateContext): AnnotateEdit {
  const ctx = ensureGame(input);
  return nested(ctx, startRally(ctx));
}

function startRally(ctx: AnnotateContext): AnnotateEdit {
  const { frame } = ctx;
  const rallyIndex = ctx.selection.rally;
  const rally = selectedRally(ctx.games, ctx.selection);
  const startTarget = rally && rallyStartTarget(rally, frame);
  const movesSelected = Boolean(rally && rallyIndex !== null && startTarget?.targetsSelectedRally);
  // A new Rally goes into the Game that holds the playhead; past a later bounded Game it joins
  // the last bounded Game before the playhead rather than an earlier active Game.
  const holding = movesSelected ? -1 : gameAtFrame(ctx.games, frame);
  const lastBefore =
    movesSelected || holding >= 0
      ? -1
      : ctx.games.findLastIndex((g) => g.end_frame !== null && g.end_frame < frame);
  const gameIndex =
    holding >= 0
      ? holding
      : !movesSelected && lastBefore > ctx.selection.game
        ? lastBefore
        : ctx.selection.game;
  const game = ctx.games[gameIndex]!;

  if (rally && rallyIndex !== null && startTarget?.targetsSelectedRally) {
    const inside = rallyContaining(ctx.games, frame, { game: gameIndex, rally: rallyIndex });
    if (inside) {
      return unchanged(ctx, `Frame ${frame} is inside ${rallyLabel(inside.game, inside.rally)}`);
    }
    if (startTarget.disabledReason) {
      return unchanged(ctx, startTarget.disabledReason);
    }
    const rallies = [...game.rallies];
    rallies[rallyIndex] = {
      ...rally,
      start_frame: frame,
      status: rally.status === "empty" ? "in_progress" : rally.status,
    };
    const at = placeChronologically(rallies, rallyIndex);
    const games = extendGameEnd(
      withGame(ctx, gameIndex, rallies, Math.min(at, rallyIndex) - 1, afterMove(rallyIndex, at)),
      gameIndex,
      frame,
    );
    return {
      games,
      selection: { ...ctx.selection, rally: at },
      message: `${rallyLabel(game, rally)} starts at frame ${frame}`,
    };
  }
  if (rally && rally.end_frame === null) {
    return unchanged(ctx, "Close this Rally with Shift+O before starting the next");
  }
  const inside = rallyContaining(ctx.games, frame, null);
  if (inside) {
    return {
      ...unchanged(ctx, `The playhead is inside ${rallyLabel(inside.game, inside.rally)}`),
      selection: selectRally(ctx.games, inside.gameIndex, inside.rallyIndex),
    };
  }
  const rallies = [...game.rallies];
  let at = rallies.findIndex((r) => r.start_frame !== null && r.start_frame > frame);
  if (at < 0) at = rallies.length;
  rallies.splice(at, 0, newRally(at + 1, frame));
  const games = extendGameEnd(
    withGame(ctx, gameIndex, rallies, at - 1, afterInsertAt(at)),
    gameIndex,
    frame,
  );
  const created = games[gameIndex]!.rallies[at]!;
  return {
    games,
    selection: { game: gameIndex, rally: at, entry: null },
    message: `${rallyLabel(games[gameIndex]!, created)} started at frame ${frame} (score ${formatScore(created.score)}); M adds Shots, Shift+O ends it`,
  };
}

/** `Shift+O`: ends the selected Rally at the playhead. */
export function markRallyEnd(ctx: AnnotateContext): AnnotateEdit {
  return nested(ctx, endRally(ctx));
}

function endRally(ctx: AnnotateContext): AnnotateEdit {
  const { frame, selection } = ctx;
  const rally = selectedRally(ctx.games, selection);
  if (!rally || selection.rally === null) return unchanged(ctx, "Start a Rally with Shift+I first");
  if (rally.start_frame === null) {
    return unchanged(ctx, "Frame this Unseen Rally's start with Shift+I first");
  }
  if (frame < rally.start_frame) {
    return unchanged(ctx, `A Rally can't end before it starts (frame ${rally.start_frame})`);
  }
  const game = ctx.games[selection.game]!;
  const except = { game: selection.game, rally: selection.rally };
  const blocker =
    rallyContaining(ctx.games, frame, except) ??
    rallyStartingIn(ctx.games, rally.start_frame, frame, except);
  if (blocker) {
    return unchanged(
      ctx,
      `Rallies can't overlap: ${rallyLabel(blocker.game, blocker.rally)} is in the way`,
    );
  }
  const last = lastShotFrame(rally);
  const edit = editRally(ctx, (r) => ({ ...r, end_frame: frame }));
  const games = extendGameEnd(edit.games, selection.game, frame);
  const label = rallyLabel(game, rally);
  return {
    ...edit,
    games,
    message:
      last !== null && frame < last
        ? `${label} now ends at frame ${frame}, before its last Shot (frame ${last})`
        : `${label}: frames ${rally.start_frame}–${frame}`,
  };
}

/**
 * Why the selected Rally can't be split at `frame`, or undefined when `start < frame ≤ end`
 * (and for an open-ended Rally, before any later framed Rally).
 */
export function splitRallyReason(
  games: readonly Game[],
  selection: Selection,
  frame: number,
): string | undefined {
  const rally = selectedRally(games, selection);
  if (!rally || selection.rally === null) return "Select a Rally first";
  if (rally.start_frame === null) return "An Unseen Rally has no frames";
  if (rally.end_frame !== null && rally.end_frame <= rally.start_frame) {
    return "This Rally is only one frame long";
  }
  let nextFramed: { value: Rally; gameNumber: number } | undefined;
  if (rally.end_frame === null) {
    for (const candidate of framedRallies(games)) {
      if (candidate.game === selection.game && candidate.rally === selection.rally) continue;
      if (candidate.value.start_frame! <= rally.start_frame) continue;
      if (!nextFramed || candidate.value.start_frame! < nextFramed.value.start_frame!) {
        nextFramed = candidate;
      }
    }
    if (nextFramed && nextFramed.value.start_frame! <= rally.start_frame + 1) {
      return `No room to Split Rally before G${nextFramed.gameNumber} R${nextFramed.value.number} (frame ${nextFramed.value.start_frame})`;
    }
  }
  if (frame <= rally.start_frame) {
    return `Move the playhead past this Rally’s start (frame ${rally.start_frame})`;
  }
  if (rally.end_frame !== null && frame > rally.end_frame) {
    return `Move the playhead to or before this Rally’s end (frame ${rally.end_frame})`;
  }
  if (nextFramed && frame >= nextFramed.value.start_frame!) {
    return `Rallies can't overlap: G${nextFramed.gameNumber} R${nextFramed.value.number} starts at frame ${nextFramed.value.start_frame}`;
  }
  return undefined;
}

/**
 * Recomputes non-Observed hitters and Contact Kinds on the second Rally's Shots after a split,
 * using its side-out pre-filled start facts and new Shot Numbers. Observed facts never change.
 */
function recomputeSplitShots(roster: Roster, rally: Rally): Rally {
  const entries = [...rally.entries];
  let changed = false;
  let afterGap = false;
  let shotNumber = 0;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (isGap(entry)) {
      afterGap = true;
      continue;
    }
    shotNumber += 1;
    const number = afterGap ? null : shotNumber;
    let shot = entry;

    if (shot.hitter_id.certainty !== "observed") {
      const previousHitter = shot.hitter_id.value;
      const hitter = defaultHitter(roster, { ...rally, entries }, i);
      const nextHitter: Fact<string> = hitter === null ? UNKNOWN : inferred(hitter);
      if (!sameFact(shot.hitter_id, nextHitter)) {
        const error = recomputeInferredErrorPlayer(roster, shot, previousHitter, hitter);
        const withNext = { ...shot, hitter_id: nextHitter, error };
        let contact_zone = shot.contact_zone;
        if (hitter !== previousHitter) {
          const manualObservedZone =
            shot.contact_zone.certainty === "observed" &&
            !sameFact(shot.contact_zone, contactZoneFor(shot));
          contact_zone = manualObservedZone ? shot.contact_zone : contactZoneFor(withNext);
        }
        shot = { ...withNext, contact_zone };
      }
    }

    if (shot.contact_kind.certainty !== "observed") {
      const nextKind = defaultContactKind(number);
      if (!sameFact(shot.contact_kind, nextKind)) {
        shot = { ...shot, contact_kind: nextKind };
      }
    }

    if (shot !== entry) {
      entries[i] = shot;
      changed = true;
    }
  }
  return changed ? { ...rally, entries } : rally;
}

/**
 * `⌘K`: splits the selected Rally at the playhead (`start < T ≤ end`) into `[start, T−1]` and
 * `[T, end]` (keeping an open-ended Rally's second part open-ended). Start-of-Rally facts stay
 * with the first Rally, end-of-Rally facts move to the second, Shots go by contact frame (`≥ T`
 * to the second; an Observation Gap at the split stays with the first), both become In progress,
 * and non-Observed facts on the second Rally and every later Rally in the Game are recomputed.
 */
export function splitRally(ctx: AnnotateContext): AnnotateEdit {
  return nested(ctx, splitRallyAt(ctx));
}

function splitRallyAt(ctx: AnnotateContext): AnnotateEdit {
  const { frame, selection, roster } = ctx;
  const reason = splitRallyReason(ctx.games, selection, frame);
  if (reason) return unchanged(ctx, reason);
  const rallyIndex = selection.rally!;
  const game = ctx.games[selection.game]!;
  const rally = game.rallies[rallyIndex]!;

  const firstEntries: RallyEntry[] = [];
  const secondEntries: RallyEntry[] = [];
  let destination = firstEntries;
  for (const entry of rally.entries) {
    if (isShot(entry) && entry.contact_frame.value !== null) {
      destination = entry.contact_frame.value < frame ? firstEntries : secondEntries;
    }
    destination.push(entry);
  }

  const first: Rally = {
    ...rally,
    end_frame: frame - 1,
    status: "in_progress",
    referee_call: UNKNOWN,
    challenge: null,
    winner_id: UNKNOWN,
    winner_source: null,
    manual_winner_id: null,
    scoreboard_winner_id: UNKNOWN,
    entries: firstEntries,
  };
  const second: Rally = {
    ...newRally(rally.number + 1, frame),
    end_frame: rally.end_frame,
    status: "in_progress",
    referee_call: rally.referee_call,
    challenge: rally.challenge,
    winner_id: rally.winner_id,
    winner_source: rally.winner_source,
    manual_winner_id: rally.manual_winner_id,
    scoreboard_winner_id: rally.scoreboard_winner_id,
    entries: secondEntries,
  };

  const rallies = [...game.rallies];
  rallies.splice(rallyIndex, 1, first, second);
  // Two passes are needed because side-out pre-fill and Shot-default recomputation depend on each
  // other in opposite directions:
  // 1. Normalize from `rallyIndex` so `first` resolves its winner (e.g. from its last Shot's Error)
  //    and `second` gets its side-out start facts (and Observed Shot 1/2 sync) before recomputing
  //    `second`'s non-Observed hitters and Contact Kinds.
  // 2. If recomputing `second`'s Shots updated an Inferred Error's Player on `second`'s last Shot,
  //    normalize from `rallyIndex + 1` so `second`'s `play` winner and all later Rallies stay in sync.
  // Adjustments after the split Rally follow its second part.
  const prefilled = normalizeGame(
    {
      ...game,
      rallies: renumberRallies(rallies),
      adjustments: followRallies(
        adjustmentsOf(game),
        game.rallies.length,
        afterInsertAt(rallyIndex),
      ),
    },
    roster,
    rallyIndex,
  );
  const normalizedSecond = prefilled.rallies[rallyIndex + 1]!;
  const recomputedSecond = recomputeSplitShots(roster, normalizedSecond);
  let finalGame = prefilled;
  if (recomputedSecond !== normalizedSecond) {
    const updatedRallies = [...prefilled.rallies];
    updatedRallies[rallyIndex + 1] = recomputedSecond;
    finalGame = normalizeGame({ ...prefilled, rallies: updatedRallies }, roster, rallyIndex + 1);
  }

  const games = [...ctx.games];
  games[selection.game] = finalGame;
  const firstLabel = rallyLabel(finalGame, finalGame.rallies[rallyIndex]!);
  const secondLabel = rallyLabel(finalGame, finalGame.rallies[rallyIndex + 1]!);
  return {
    games,
    selection: selectRally(games, selection.game, rallyIndex + 1),
    message: `Split Rally: ${firstLabel} (${rally.start_frame}–${frame - 1}) and ${secondLabel} (${frame}–${rally.end_frame ?? "…"})`,
  };
}

/** `Shift+U`: inserts an Unseen Rally after the selected one (or at the end of the Game). */
export function insertUnseenRally(input: AnnotateContext): AnnotateEdit {
  const ctx = ensureGame(input);
  const gameIndex = ctx.selection.game;
  const game = ctx.games[gameIndex]!;
  const at = ctx.selection.rally === null ? game.rallies.length : ctx.selection.rally + 1;
  const rallies = [...game.rallies];
  rallies.splice(at, 0, newRally(at + 1));
  const games = withGame(ctx, gameIndex, rallies, at - 1, afterInsertAt(at));
  return {
    games,
    selection: { game: gameIndex, rally: at, entry: null },
    message: `Unseen ${rallyLabel(games[gameIndex]!, games[gameIndex]!.rallies[at]!)} inserted`,
  };
}

/**
 * `Shift+Enter`: Start Game N + 1 at the playhead. Ends the current Game on the frame before the
 * playhead, starts the new Game there and moves the framed Rallies after the playhead, with their
 * Unseen neighbours, into it. Blocked while the playhead is inside a Rally (ADR 0017).
 */
export function startNextGame(ctx: AnnotateContext): AnnotateEdit {
  const plan = planNextGame(ctx.games, ctx.frame, ctx.lastFrame ?? null);
  if (!plan.ok) return unchanged(ctx, plan.reason);
  const edit = nested(ctx, {
    games: plan.games,
    selection: { game: plan.created, rally: null, entry: null },
    message: "",
  });
  const created = edit.games[plan.created]!;
  const ended = plan.ended === null ? undefined : edit.games[plan.ended];
  const moved = created.rallies.length;
  const parts = [
    `Game ${created.number} starts at frame ${created.start_frame ?? ctx.frame}`,
    ...(ended ? [`Game ${ended.number} ends at frame ${ended.end_frame}`] : []),
    moved > 0
      ? `${moved} ${moved === 1 ? "Rally" : "Rallies"} moved into it`
      : "Shift+I starts its Rally 1 at 0-0-2",
  ];
  return { ...edit, message: parts.join("; ") };
}

/** Commits a Games lane edge drag; Rallies then move to the Game that holds them. */
export function setGameEdge(
  ctx: AnnotateContext,
  gameIndex: number,
  edge: GameEdge,
  target: number,
): AnnotateEdit {
  const { frame, reason } = moveGameEdge(ctx.games, gameIndex, edge, target);
  const game = ctx.games[gameIndex];
  if (!game || frame === null) return unchanged(ctx, reason ?? "");
  const current = edge === "start" ? game.start_frame : game.end_frame;
  if (current === frame) return unchanged(ctx, reason ?? `Game ${game.number} unchanged`);
  const games = [...ctx.games];
  games[gameIndex] = withGameEdge(game, edge, frame);
  const edit = nested(ctx, { games, selection: ctx.selection, message: "" });
  return { ...edit, message: reason ?? `Game ${game.number} ${edge}s at frame ${frame}` };
}

/**
 * Merge into previous Game: the previous Game's end extends over this Game, this Game's Rallies
 * follow the previous Game's (side-out facts recomputed), and the Games are renumbered.
 */
export function mergeIntoPreviousGame(ctx: AnnotateContext, gameIndex: number): AnnotateEdit {
  const game = ctx.games[gameIndex];
  if (!game) return unchanged(ctx, "No such Game");
  if (gameIndex === 0) return unchanged(ctx, `Game ${game.number} has no previous Game`);
  const previous = ctx.games[gameIndex - 1]!;
  const earlier = boundsOf(previous);
  const later = boundsOf(game);
  let bounds: GameBounds | null;
  if (earlier && later) {
    bounds = { start_frame: earlier.start_frame, end_frame: later.end_frame };
  } else if (earlier) {
    const rallyEnd = lastFramedEnd([game]);
    const nextBounded = ctx.games[boundedNeighbour(ctx.games, gameIndex, 1)];
    const maxEnd = nextBounded ? nextBounded.start_frame! - 1 : Infinity;
    const endFrame =
      rallyEnd === null
        ? earlier.end_frame
        : Math.min(Math.max(earlier.end_frame, rallyEnd), maxEnd);
    bounds = { start_frame: earlier.start_frame, end_frame: endFrame };
  } else {
    bounds = later;
  }
  const merged = normalizeGame(
    {
      ...previous,
      start_frame: bounds?.start_frame ?? null,
      end_frame: bounds?.end_frame ?? null,
      rallies: renumberRallies([...previous.rallies, ...game.rallies]),
      // The merged Game's Adjustments follow its Rallies, after the previous Game's last.
      adjustments: [
        ...adjustmentsOf(previous),
        ...followRallies(
          adjustmentsOf(game),
          game.rallies.length,
          (i) => i + previous.rallies.length,
        ).map((adjustment) =>
          // Before this Game's first Rally becomes after the previous Game's last.
          adjustment.after_rally === 0
            ? { ...adjustment, after_rally: previous.rallies.length }
            : adjustment,
        ),
      ],
    },
    ctx.roster,
    previous.rallies.length - 1,
  );
  const games = renumberGames(
    ctx.games.flatMap((g, i) => (i === gameIndex ? [] : i === gameIndex - 1 ? [merged] : [g])),
  );
  const { selection } = ctx;
  const moved =
    selection.game === gameIndex
      ? {
          game: gameIndex - 1,
          rally: selection.rally === null ? null : selection.rally + previous.rallies.length,
          entry: selection.rally === null ? null : selection.entry,
        }
      : selection.game > gameIndex
        ? { ...selection, game: selection.game - 1 }
        : selection;
  const edit = nested(ctx, { games, selection: moved, message: "" });
  return {
    ...edit,
    message: `Game ${game.number} merged into Game ${previous.number} (⌘Z to undo)`,
  };
}

/** Deletes an empty Game (Games are renumbered). */
export function deleteGame(ctx: AnnotateContext, gameIndex: number): AnnotateEdit {
  const game = ctx.games[gameIndex];
  if (!game) return unchanged(ctx, "No such Game");
  if (game.rallies.length > 0) return unchanged(ctx, `Game ${game.number} still has Rallies`);
  const games = renumberGames(ctx.games.filter((_, i) => i !== gameIndex));
  return {
    games,
    selection: clampSelection(games, {
      game: Math.max(0, ctx.selection.game - (ctx.selection.game >= gameIndex ? 1 : 0)),
      rally: null,
      entry: null,
    }),
    message: `Game ${game.number} deleted`,
  };
}

/** `Shift+Backspace`: deletes the selected Rally. */
export function deleteRally(ctx: AnnotateContext): AnnotateEdit {
  const { selection } = ctx;
  const rally = selectedRally(ctx.games, selection);
  if (!rally || selection.rally === null) return unchanged(ctx, "Select a Rally to delete");
  const game = ctx.games[selection.game]!;
  const rallies = game.rallies.filter((_, i) => i !== selection.rally);
  const deleted = selection.rally;
  // Adjustments after the deleted Rally now follow the Rally before it.
  const games = withGame(ctx, selection.game, rallies, deleted - 1, (i) =>
    i >= deleted ? i - 1 : i,
  );
  const next = rallies.length === 0 ? null : Math.min(selection.rally, rallies.length - 1);
  return {
    games,
    selection:
      next === null
        ? { game: selection.game, rally: null, entry: null }
        : selectRally(games, selection.game, next),
    message: `${rallyLabel(game, rally)} deleted (⌘Z to undo)`,
  };
}

/** `Enter`: marks the selected Rally Done and moves to the next one. */
export function markRallyDone(ctx: AnnotateContext): AnnotateEdit {
  const { selection } = ctx;
  const rally = selectedRally(ctx.games, selection);
  if (!rally || selection.rally === null) return unchanged(ctx, "Select a Rally first");
  const rallies = [...ctx.games[selection.game]!.rallies];
  rallies[selection.rally] = { ...rally, status: "done" };
  const games = [...ctx.games];
  games[selection.game] = { ...games[selection.game]!, rallies };
  const label = rallyLabel(games[selection.game]!, rally);
  const next = nextRallySelection(games, selection, 1);
  if (next) {
    return { games, selection: next, message: `${label} Done` };
  }
  return {
    games,
    selection,
    message: `${label} Done. Space plays on to find the next Rally; Shift+I starts it`,
  };
}

/**
 * Un-Done: returns the selected Done Rally to In progress (never Empty, ADR 0013) and keeps it
 * selected. `Enter` stays one-way so stepping through Done Rallies never un-Dones them.
 */
export function markRallyInProgress(ctx: AnnotateContext): AnnotateEdit {
  const { selection } = ctx;
  const rally = selectedRally(ctx.games, selection);
  if (!rally || selection.rally === null) return unchanged(ctx, "Select a Rally first");
  const game = ctx.games[selection.game]!;
  const label = rallyLabel(game, rally);
  if (rally.status !== "done") return unchanged(ctx, `${label} is not Done`);
  const rallies = [...game.rallies];
  rallies[selection.rally] = { ...rally, status: "in_progress" };
  const games = [...ctx.games];
  games[selection.game] = { ...game, rallies };
  return { games, selection, message: `${label} In progress` };
}

/**
 * The Rally `direction` steps from the selected one, across Games; undefined at either end. In a
 * Franchise Match, entering a Game selects none of its Rallies: `playhead` then says which Rallies
 * are behind, and stands in for a Game that hasn't started.
 */
export function nextRallySelection(
  games: readonly Game[],
  selection: Selection,
  direction: 1 | -1,
  playhead: number | null = null,
): Selection | undefined {
  const startOf = ([gi, ri]: [number, number]) => games[gi]!.rallies[ri]!.start_frame;
  const isBehind = (at: [number, number], frame: number) => {
    if (selection.game >= 0 && at[0] !== selection.game) return at[0] < selection.game;
    const start = startOf(at);
    return start !== null && start < frame;
  };
  const flat: [number, number][] = games.flatMap((g, gi) =>
    g.rallies.map((_, ri) => [gi, ri] as [number, number]),
  );
  if (flat.length === 0) return undefined;
  const current = flat.findIndex(([gi, ri]) => gi === selection.game && ri === selection.rally);
  const target =
    current < 0
      ? direction === 1
        ? flat.findIndex((at) =>
            selection.game < 0 && playhead !== null
              ? (startOf(at) ?? -1) >= playhead
              : at[0] >= selection.game,
          )
        : playhead === null
          ? flat.length - 1
          : flat.findLastIndex((at) => isBehind(at, playhead))
      : current + direction;
  const found = flat[target];
  return found ? selectRally(games, found[0], found[1]) : undefined;
}

/** The Shot `direction` steps from the selected entry in the selected Rally. */
export function nextShotSelection(
  games: readonly Game[],
  selection: Selection,
  direction: 1 | -1,
): Selection | undefined {
  const rally = selectedRally(games, selection);
  if (!rally) return undefined;
  const shots = rally.entries.flatMap((e, i) => (isShot(e) ? [i] : []));
  if (shots.length === 0) return undefined;
  const current = selection.entry;
  const target =
    current === null
      ? direction === 1
        ? shots[0]
        : shots.at(-1)
      : direction === 1
        ? shots.find((i) => i > current)
        : shots.findLast((i) => i < current);
  return target === undefined ? undefined : { ...selection, entry: target };
}

/** `Shift+P` / `Shift+2` / `Shift+X`: records the Referee Call (again clears it). */
export function setRefereeCall(ctx: AnnotateContext, call: RefereeCall): AnnotateEdit {
  const rally = selectedRally(ctx.games, ctx.selection);
  const clearing =
    rally?.referee_call.value === call && rally.referee_call.certainty === "observed";
  return recordRefereeCall(ctx, clearing ? null : call);
}

function recordRefereeCall(ctx: AnnotateContext, call: RefereeCall | null): AnnotateEdit {
  const edit = editRally(ctx, (r) => ({
    ...r,
    referee_call: call === null ? UNKNOWN : observed(call),
  }));
  if (!edit.message)
    edit.message =
      call === null ? "Referee Call cleared" : `Referee Call: ${REFEREE_CALL_LABELS[call]}`;
  return edit;
}

export type RallyChoiceField = RallyStartField | "winner_id" | "scoreboard_winner_id";

export type RallyFieldEdit =
  | { field: "score"; value: Score | null }
  | { field: "referee_call"; value: RefereeCall | null }
  | { field: RallyChoiceField; value: string | null };

/** Records one Rally field, then recomputes its dependent facts. */
export function setRallyField(ctx: AnnotateContext, change: RallyFieldEdit): AnnotateEdit {
  if (change.field === "referee_call") return recordRefereeCall(ctx, change.value);
  const labels = {
    score: "Score called",
    serving_team_id: "Serving Team",
    server_id: "Server",
    returner_id: "Returner",
    winner_id: "Winner in play",
    scoreboard_winner_id: "Scoreboard",
  };
  const label = labels[change.field];
  const edit = editRally(ctx, (rally) => {
    if (change.field === "score") {
      // Re-entering an Inferred score records it as Observed: the operator heard it called.
      const score = change.value === null ? UNKNOWN : observed(change.value);
      const same =
        rally.score.certainty === score.certainty &&
        formatScore(rally.score) === formatScore(score);
      if (same) return `${label} unchanged`;
      return { ...rally, score };
    }
    if (change.field === "winner_id") {
      if (manualWinner(rally) === change.value) return `${label} unchanged`;
      return { ...rally, manual_winner_id: change.value };
    }
    const fact = change.value === null ? UNKNOWN : observed(change.value);
    if (sameFact(rally[change.field], fact)) return `${label} unchanged`;
    const edited = { ...rally, [change.field]: fact };
    if (change.field === "scoreboard_winner_id") return edited;

    const cleared = rally.cleared_start_fields ?? [];
    if (change.value === null)
      return { ...edited, cleared_start_fields: [...cleared, change.field] };
    if (cleared.includes(change.field)) {
      return { ...edited, cleared_start_fields: cleared.filter((field) => field !== change.field) };
    }
    return edited;
  });
  if (!edit.message) edit.message = `${label} saved`;
  return edit;
}

export const EMPTY_CHALLENGE: Challenge = {
  challenger_id: UNKNOWN,
  original_call: UNKNOWN,
  ruling: UNKNOWN,
};

/** Records the Challenge (null clears it) and recomputes the effective Winner. */
export function setChallenge(ctx: AnnotateContext, challenge: Challenge | null): AnnotateEdit {
  const edit = editRally(ctx, (r) => ({ ...r, challenge }));
  if (!edit.message) edit.message = challenge ? "Challenge recorded" : "Challenge cleared";
  return edit;
}

export function setChallengeField<K extends keyof Challenge>(
  ctx: AnnotateContext,
  field: K,
  value: Challenge[K]["value"],
): AnnotateEdit {
  const challenge = selectedRally(ctx.games, ctx.selection)?.challenge;
  if (!challenge) return unchanged(ctx, "No Challenge to change");
  return setChallenge(ctx, { ...challenge, [field]: value === null ? UNKNOWN : observed(value) });
}

export function addLet(ctx: AnnotateContext): AnnotateEdit {
  return updateLets(ctx, (lets) => [
    ...lets,
    { reason: "unknown", start_frame: null, end_frame: null },
  ]);
}

/** Patch one Let, or remove it. One call produces one undoable change. */
export function editLet(
  ctx: AnnotateContext,
  index: number,
  change: Partial<Let> | null,
): AnnotateEdit {
  return updateLets(ctx, (lets) => {
    const attempt = lets[index];
    if (!attempt) return null;
    if (change === null) return lets.toSpliced(index, 1);
    const next = { ...attempt, ...change };
    if (
      next.reason === attempt.reason &&
      next.start_frame === attempt.start_frame &&
      next.end_frame === attempt.end_frame
    ) {
      return null;
    }
    return lets.with(index, next);
  });
}

function updateLets(
  ctx: AnnotateContext,
  change: (lets: readonly Let[]) => Let[] | null,
): AnnotateEdit {
  const { game: gameIndex, rally: rallyIndex } = ctx.selection;
  const game = ctx.games[gameIndex];
  const rally = rallyIndex === null ? undefined : game?.rallies[rallyIndex];
  if (!game || !rally || rallyIndex === null) return unchanged(ctx, "Select a Rally first");
  const lets = change(letsOf(rally));
  if (lets === null) return unchanged(ctx, "");
  const problem = letsProblem(lets, rally.start_frame, ctx.lastFrame);
  if (problem) return unchanged(ctx, problem);

  // Lets describe attempts before this Rally, so editing them leaves its recorded facts alone.
  const rallies = game.rallies.with(rallyIndex, { ...rally, lets });
  return { ...unchanged(ctx, ""), games: ctx.games.with(gameIndex, { ...game, rallies }) };
}

export const ADJUSTMENT_KIND_LABELS: Record<AdjustmentKind, string> = {
  technical_foul: "Technical Foul",
  score_correction: "Score Correction",
  retirement: "Retirement",
  forfeit: "Forfeit",
};

/**
 * "Add Adjustment after this Rally" (`afterRally` 0: before the Game's first Rally): a Technical
 * Foul against the Team that served the Rally (else Team A), after any Adjustments already there.
 */
export function addAdjustment(
  ctx: AnnotateContext,
  gameIndex: number,
  afterRally: number,
): AnnotateEdit {
  const game = ctx.games[gameIndex];
  if (!game) return unchanged(ctx, "No such Game");
  if (afterRally < 0 || afterRally > game.rallies.length) return unchanged(ctx, "No such Rally");
  const served = game.rallies[afterRally - 1]?.serving_team_id.value ?? null;
  const adjustment: Adjustment = {
    kind: "technical_foul",
    team_id: served ?? ctx.roster.teamA,
    player_id: null,
    after_rally: afterRally,
    frame: null,
    score: null,
  };
  const adjustments = [...adjustmentsOf(game)];
  const at = adjustments.findLastIndex((a) => a.after_rally <= afterRally) + 1;
  adjustments.splice(at, 0, adjustment);
  const where = afterRally === 0 ? "before Rally 1" : `after Rally ${afterRally}`;
  return withAdjustments(ctx, gameIndex, adjustments, afterRally, `Adjustment added ${where}`);
}

/**
 * Patches one of a Game's Adjustments, or deletes it (`change` null): one undo step. Choosing a
 * Score Correction starts its score from `correctionStart`; another kind drops the score. Changing the Team drops a Player who isn't on it.
 */
export function editAdjustment(
  ctx: AnnotateContext,
  gameIndex: number,
  index: number,
  change: Partial<Omit<Adjustment, "after_rally">> | null,
): AnnotateEdit {
  const game = ctx.games[gameIndex];
  const adjustment = game && adjustmentsOf(game)[index];
  if (!game || !adjustment) return unchanged(ctx, "No such Adjustment");
  const after = adjustment.after_rally;
  if (change === null) {
    return withAdjustments(
      ctx,
      gameIndex,
      adjustmentsOf(game).toSpliced(index, 1),
      after,
      `${ADJUSTMENT_KIND_LABELS[adjustment.kind]} deleted`,
    );
  }
  const next: Adjustment = { ...adjustment, ...change };
  if (next.kind !== "score_correction") next.score = null;
  else if (!next.score) next.score = correctionStart(ctx.roster, game, after);
  if (next.player_id && teamOf(ctx.roster, next.player_id) !== next.team_id) next.player_id = null;
  if (
    next.kind === adjustment.kind &&
    next.team_id === adjustment.team_id &&
    (next.player_id ?? null) === (adjustment.player_id ?? null) &&
    (next.frame ?? null) === (adjustment.frame ?? null) &&
    sameScoreOrNull(next.score ?? null, adjustment.score ?? null)
  ) {
    return unchanged(ctx, "");
  }
  return withAdjustments(
    ctx,
    gameIndex,
    adjustmentsOf(game).with(index, next),
    after,
    `${ADJUSTMENT_KIND_LABELS[next.kind]} updated`,
  );
}

function sameScoreOrNull(a: Score | null, b: Score | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.serving === b.serving && a.receiving === b.receiving && a.server_number === b.server_number
  );
}

/**
 * A Score Correction's first score: the next Rally's score when it has one, else the score after
 * the Rally before it (or that Rally's own score while its winner is Unknown), else 0-0-2.
 */
function correctionStart(roster: Roster, game: Game, afterRally: number): Score {
  const next = game.rallies[afterRally]?.score.value;
  if (next) return next;
  const previous = game.rallies[afterRally - 1];
  const score = previous?.score.value ?? null;
  const serving = previous?.serving_team_id.value ?? null;
  const winner = previous?.winner_id.value ?? null;
  if (score !== null && serving !== null && winner !== null) {
    return nextSideoutState(roster, score, serving, winner).score;
  }
  return score ?? { serving: 0, receiving: 0, server_number: 2 };
}

/** Replaces a Game's Adjustments and re-pre-fills the Rallies after `afterRally`. */
function withAdjustments(
  ctx: AnnotateContext,
  gameIndex: number,
  adjustments: Adjustment[],
  afterRally: number,
  message: string,
): AnnotateEdit {
  const games = [...ctx.games];
  games[gameIndex] = normalizeGame(
    { ...games[gameIndex]!, adjustments },
    ctx.roster,
    afterRally - 1,
  );
  return { games, selection: ctx.selection, message };
}

/** Input feedback for Let frames. The server also validates them in model.py's _check_let_frames. */
function letsProblem(
  lets: readonly Let[],
  rallyStart: number | null,
  lastVideoFrame: number | null | undefined,
): string | null {
  const lastFrame = Math.min(lastVideoFrame ?? Infinity, 2 ** 31 - 1);
  let previous = -1;
  for (const [index, attempt] of lets.entries()) {
    const start = attempt.start_frame ?? attempt.end_frame;
    const end = attempt.end_frame ?? attempt.start_frame;
    if (start == null || end == null) continue;
    const label = `Let ${index + 1}`;
    if (end < start) return `${label} ends before it starts`;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > lastFrame) {
      return `${label} frames must be within the video`;
    }
    if (start <= previous) return `${label} must follow the earlier Lets`;
    previous = end;
  }
  return rallyStartProblem(lets, rallyStart);
}

// --- Shots --------------------------------------------------------------------------------

/** Two-bounce rule: the Return and third Shot default to Inferred Bounce, others to Unknown. */
function defaultContactKind(shotNumber: number | null): Fact<ContactKind> {
  return shotNumber === 2 || shotNumber === 3 ? inferred<ContactKind>("bounce") : UNKNOWN;
}

/** The hitter a new Shot at `index` defaults to, and why. */
function defaultHitter(roster: Roster, rally: Rally, index: number): string | null {
  const entries = rally.entries;
  const before = entries.slice(0, index);
  const gapBefore = before.some(isGap);
  const shotsBefore = before.filter(isShot).length;
  const serverTeam = rally.server_id.value === null ? null : teamOf(roster, rally.server_id.value);
  const returnerTeam =
    rally.returner_id.value === null ? null : teamOf(roster, rally.returner_id.value);
  const serving =
    rally.serving_team_id.value ??
    serverTeam ??
    (returnerTeam === null ? null : otherTeam(roster, returnerTeam));
  // Ignore a Server or Returner who disagrees with the Serving Team (for example, when an
  // Observed Shot 1 flipped the Serving Team while Returner was still pre-filled from before).
  if (!gapBefore && shotsBefore === 0) {
    const server =
      rally.server_id.value !== null && (serving === null || serverTeam === serving)
        ? rally.server_id.value
        : null;
    return server ?? firstPlayer(roster, serving ?? roster.teamA);
  }
  if (!gapBefore && shotsBefore === 1) {
    const receiving = serving === null ? roster.teamB : otherTeam(roster, serving);
    const returner =
      rally.returner_id.value !== null && returnerTeam === receiving
        ? rally.returner_id.value
        : null;
    return returner ?? firstPlayer(roster, receiving);
  }
  // Teams alternate: count the odd Observation Gaps since the last Shot with a known hitter.
  let oddGaps = 0;
  for (let i = index - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (isGap(entry)) {
      if (entry.missing === "odd") oddGaps += 1;
      continue;
    }
    const hitter = entry.hitter_id.value;
    const team = hitter === null ? null : teamOf(roster, hitter);
    if (team === null) return null;
    return firstPlayer(roster, oddGaps % 2 === 0 ? otherTeam(roster, team) : team);
  }
  // Only Observation Gaps before it: Shot 1 is the Serving Team's.
  const servingTeam = serving ?? roster.teamA;
  return firstPlayer(roster, oddGaps % 2 === 0 ? servingTeam : otherTeam(roster, servingTeam));
}

/**
 * `M`: adds a Shot at the playhead to the selected Rally, with the four Players' positions and
 * Settled facts snapshotted from Player Tracking (null leaves them Unknown).
 */
export function addShot(
  ctx: AnnotateContext,
  snapshot: Record<string, ShotPosition> | null,
): AnnotateEdit {
  const { frame, selection, roster } = ctx;
  const rally = selectedRally(ctx.games, selection);
  if (!rally || selection.rally === null) {
    return unchanged(ctx, "Start a Rally with Shift+I before adding Shots");
  }
  if (rally.start_frame !== null && frame < rally.start_frame) {
    return unchanged(ctx, `This Rally starts at frame ${rally.start_frame}`);
  }
  if (rally.end_frame !== null && frame > rally.end_frame) {
    return unchanged(ctx, `This Rally ends at frame ${rally.end_frame}; Shift+O moves its end`);
  }
  if (shotsOf(rally).some((s) => s.contact_frame.value === frame)) {
    return unchanged(ctx, `There is already a Shot at frame ${frame}`);
  }
  const shot: Shot = {
    ...newShot(frame),
    positions: withAllPositions(roster, snapshot ?? {}),
  };
  const entries = sortEntries([...rally.entries, shot]);
  const index = entries.indexOf(shot);
  const placed = { ...rally, entries };
  const hitter = defaultHitter(roster, placed, index);
  const before = entries.slice(0, index);
  const number = before.some(isGap) ? null : before.filter(isShot).length + 1;
  const filled: Shot = {
    ...shot,
    hitter_id: hitter === null ? UNKNOWN : inferred(hitter),
    contact_kind: defaultContactKind(number),
  };
  const withZone: Shot = { ...filled, contact_zone: contactZoneFor(filled) };
  entries[index] = withZone;
  const edit = editRally(
    ctx,
    (r) => ({ ...r, entries }),
    () => ({ ...selection, entry: index }),
  );
  if (edit.games === ctx.games) return edit;
  const label = number === null ? "Shot ?" : `Shot ${number}`;
  edit.message = `${label} at frame ${frame}: hitter ${playerName(roster, hitter)} (inferred)${
    snapshot ? "" : "; positions Unknown until Players are tracked"
  }`;
  return edit;
}

export const REFEREE_CALL_LABELS: Record<RefereeCall, string> = {
  point: "Point",
  second_server: "Second server",
  side_out: "Side out",
};

export const SHOT_CLASS_LABELS: Record<ShotClass, string> = {
  soft: "Soft",
  hard: "Hard",
  lob: "Lob",
  overhead: "Overhead",
};

export const CONTACT_KIND_LABELS: Record<ContactKind, string> = {
  volley: "Volley",
  bounce: "Bounce",
};

export const ERROR_LABELS: Record<ErrorKind, string> = {
  net: "Net",
  out: "Out",
  kitchen_fault: "Kitchen Fault",
  double_hit: "Double Hit",
  body_hit: "Body Hit",
  net_touch: "Net Touch",
  net_plane: "Net Plane",
  service_fault: "Service Fault",
  two_bounce: "Two-Bounce",
};

const FLAG_LABELS = { erne: "Erne", atp: "ATP", net_cord: "Net Cord" } as const;
export type ShotFlag = keyof typeof FLAG_LABELS;

export const ZONE_LABELS: Record<Zone, string> = {
  frontcourt: "Frontcourt",
  midcourt: "Midcourt",
  backcourt: "Backcourt",
};

export function setShotClass(ctx: AnnotateContext, value: ShotClass | null): AnnotateEdit {
  return editShot(
    ctx,
    (s) => ({ ...s, shot_class: value === null ? UNKNOWN : observed(value) }),
    () => `Shot Class: ${value === null ? "Unknown" : SHOT_CLASS_LABELS[value]}`,
  );
}

export function setContactKind(ctx: AnnotateContext, value: ContactKind | null): AnnotateEdit {
  return editShot(
    ctx,
    (s) => ({ ...s, contact_kind: value === null ? UNKNOWN : observed(value) }),
    () => `Contact Kind: ${value === null ? "Unknown" : CONTACT_KIND_LABELS[value]}`,
  );
}

function editFlag(
  ctx: AnnotateContext,
  flag: ShotFlag,
  choose: (current: boolean | null) => boolean | null,
): AnnotateEdit {
  const label = FLAG_LABELS[flag];
  return editShot(
    ctx,
    (s) => {
      const value = choose(s[flag]?.value ?? null);
      return { ...s, [flag]: value === null ? UNKNOWN : observed(value) };
    },
    (s) => {
      const value = s[flag]?.value ?? null;
      return `${label} ${value === null ? "Unknown" : value ? "on" : "off"}`;
    },
  );
}

export function setFlag(ctx: AnnotateContext, flag: ShotFlag, value: boolean | null): AnnotateEdit {
  return editFlag(ctx, flag, () => value);
}

export function toggleFlag(ctx: AnnotateContext, flag: ShotFlag): AnnotateEdit {
  return editFlag(ctx, flag, (current) => !current);
}

/** Sets or clears the hitter, keeping the Contact Zone and the hitter's own Error in step. */
function withHitter(shot: Shot, hitter: string | null): Shot {
  const previous = shot.hitter_id.value;
  let error = shot.error;
  if (error && error.kind.value !== "body_hit" && error.player_id.value === previous) {
    const player = error.player_id;
    if (hitter !== null) {
      error = {
        ...error,
        player_id: known(player) ? { ...player, value: hitter } : inferred(hitter),
      };
    } else if (player.certainty === "inferred") {
      // An Observed Error's Player is a separate fact even after the hitter is cleared.
      error = { ...error, player_id: UNKNOWN };
    }
  }
  const next = { ...shot, hitter_id: hitter === null ? UNKNOWN : observed(hitter), error };
  if (hitter === null && sameFact(shot.contact_zone, contactZoneFor(shot))) {
    return { ...next, contact_zone: UNKNOWN };
  }
  return { ...next, contact_zone: syncedZone(next) };
}

/** The Contact Zone from the hitter's position, unless it was set by hand with no position. */
function syncedZone(shot: Shot): Fact<Zone> {
  const fromPosition = contactZoneFor(shot);
  if (known(fromPosition)) return fromPosition;
  return shot.contact_zone.certainty === "observed" ? shot.contact_zone : UNKNOWN;
}

/** `X`: the hitter's partner hit it instead. */
export function swapHitterToPartner(ctx: AnnotateContext): AnnotateEdit {
  return editShot(
    ctx,
    (s) => {
      const hitter = s.hitter_id.value;
      const partner = hitter === null ? null : partnerOf(ctx.roster, hitter);
      if (partner === null) return "Set the hitter first (Shift+H picks a Team)";
      return withHitter(s, partner);
    },
    (s) => `Hitter: ${playerName(ctx.roster, s.hitter_id.value)}`,
  );
}

/** `Shift+H`: the other Team hit it. */
export function switchHitterTeam(ctx: AnnotateContext): AnnotateEdit {
  return editShot(
    ctx,
    (s) => {
      const hitter = s.hitter_id.value;
      const team = hitter === null ? null : teamOf(ctx.roster, hitter);
      const target = team === null ? ctx.roster.teamA : otherTeam(ctx.roster, team);
      const player = firstPlayer(ctx.roster, target);
      return player === null ? "No Players in this Match" : withHitter(s, player);
    },
    (s) => `Hitter: ${playerName(ctx.roster, s.hitter_id.value)}`,
  );
}

/** Sets or clears the hitter directly in the Inspector. */
export function setHitter(ctx: AnnotateContext, playerId: string | null): AnnotateEdit {
  return editShot(
    ctx,
    (s) => withHitter(s, playerId),
    () => `Hitter: ${playerName(ctx.roster, playerId)}`,
  );
}

function distance(a: CourtPoint, b: CourtPoint): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** The default Player for a Body Hit Error: opponent nearest the landing, else first opponent. */
function defaultBodyHitPlayer(roster: Roster, shot: Shot, hitter: string): string | null {
  const team = teamOf(roster, hitter);
  const opponents = team === null ? [] : teamPlayers(roster, otherTeam(roster, team));
  const landing = shot.landing.value;
  const nearest =
    landing === null
      ? undefined
      : opponents
          .map((p) => ({ id: p.id, at: shot.positions[p.id]?.position.value ?? null }))
          .filter((p): p is { id: string; at: CourtPoint } => p.at !== null)
          .toSorted((a, b) => distance(a.at, landing) - distance(b.at, landing))[0]?.id;
  return nearest ?? opponents[0]?.id ?? null;
}

/** Keeps an Inferred Error's Player aligned when the Shot's Inferred hitter changes on split. */
function recomputeInferredErrorPlayer(
  roster: Roster,
  shot: Shot,
  previousHitter: string | null,
  nextHitter: string | null,
): ShotError | null {
  const error = shot.error;
  if (!error || error.player_id.certainty === "observed") return error;
  if (nextHitter === null) {
    return error.player_id.value === previousHitter ? { ...error, player_id: UNKNOWN } : error;
  }
  if (error.kind.value === "body_hit") {
    const player = defaultBodyHitPlayer(roster, shot, nextHitter);
    return { ...error, player_id: player === null ? UNKNOWN : inferred(player) };
  }
  if (error.player_id.value === previousHitter || error.player_id.value === null) {
    return { ...error, player_id: inferred(nextHitter) };
  }
  return error;
}

/**
 * `1`–`9`: the Shot's Error. The Error's Player defaults to the hitter, or for a Body Hit to the
 * opponent nearest the landing. Repeating `5` or `3` cycles the Player and repeating `6`–`9`
 * keeps the Player. `0` (null) clears.
 */
export function setError(ctx: AnnotateContext, kind: ErrorKind | null): AnnotateEdit {
  const { roster } = ctx;
  if (kind === null) {
    // A winner worked out from this Error is recomputed without it; one entered by hand stays.
    return editShot(
      ctx,
      (s) => ({ ...s, error: null }),
      () => "Error cleared",
    );
  }
  return editShot(
    ctx,
    (s) => {
      const hitter = s.hitter_id.value;
      const current = s.error;
      if (
        current?.kind.value === kind &&
        (kind === "net_touch" ||
          kind === "net_plane" ||
          kind === "service_fault" ||
          kind === "two_bounce")
      ) {
        return { ...s, error: { ...current, kind: observed(kind) } };
      }
      const repeat =
        current?.kind.value === kind && current.player_id.value !== null && hitter !== null;
      let player: Fact<string> = UNKNOWN;
      if (hitter !== null) {
        const team = teamOf(roster, hitter);
        const opponents = team === null ? [] : teamPlayers(roster, otherTeam(roster, team));
        if (kind === "body_hit") {
          if (repeat) {
            const other = opponents.find((p) => p.id !== current!.player_id.value);
            player = other ? observed(other.id) : current!.player_id;
          } else {
            const fallback = defaultBodyHitPlayer(roster, s, hitter);
            player = fallback === null ? UNKNOWN : inferred(fallback);
          }
        } else if (kind === "kitchen_fault" && repeat) {
          const other = current!.player_id.value === hitter ? partnerOf(roster, hitter) : hitter;
          player = other === null ? current!.player_id : observed(other);
        } else {
          player = inferred(hitter);
        }
      }
      return { ...s, error: { kind: observed(kind), player_id: player } };
    },
    (s) =>
      `Error: ${ERROR_LABELS[kind]} by ${playerName(roster, s.error?.player_id.value ?? null)}`,
  );
}

/** Sets the Error's Player directly (Inspector). */
export function setErrorPlayer(ctx: AnnotateContext, playerId: string | null): AnnotateEdit {
  return editShot(
    ctx,
    (s) =>
      s.error
        ? {
            ...s,
            error: { ...s.error, player_id: playerId === null ? UNKNOWN : observed(playerId) },
          }
        : "No Error to change",
    () => `Error's Player: ${playerName(ctx.roster, playerId)}`,
  );
}

/**
 * `G` / `Shift+G`: an Observation Gap after the selected Shot (or a leading gap before any
 * Shot). The same key again removes it; the other key flips odd and even.
 */
export function toggleGap(ctx: AnnotateContext, parity: Parity): AnnotateEdit {
  const rally = selectedRally(ctx.games, ctx.selection);
  if (!rally) return unchanged(ctx, "Select a Rally first");
  const selected = ctx.selection.entry;
  const noShots = shotsOf(rally).length === 0;
  let at: number;
  if (isGap(selected === null ? undefined : rally.entries[selected])) at = selected!;
  else if (noShots) at = 0;
  else if (selected === null) return unchanged(ctx, "Select a Shot to put the gap after");
  else at = selected + 1;
  const existing = rally.entries[at];
  const entries = [...rally.entries];
  let message: string;
  let entry: number | null = ctx.selection.entry;
  if (isGap(existing)) {
    if (existing.missing === parity) {
      entries.splice(at, 1);
      message = `${parity === "odd" ? "Odd" : "Even"} gap removed`;
      if (entry === at) entry = at > 0 ? at - 1 : entries.length > 0 ? 0 : null;
    } else {
      entries[at] = { type: "gap", missing: parity };
      message = `Gap is now ${parity}`;
    }
  } else {
    entries.splice(at, 0, { type: "gap", missing: parity });
    message = `${parity === "odd" ? "Odd" : "Even"} Observation Gap added${at === 0 ? " before the first Shot" : ""}`;
    if (noShots) entry = 0;
  }
  const edit = editRally(
    ctx,
    (r) => ({ ...r, entries }),
    () => ({ ...ctx.selection, entry }),
  );
  return { ...edit, message };
}

/** `Backspace`: deletes the selected Shot or Observation Gap. */
export function deleteEntry(ctx: AnnotateContext): AnnotateEdit {
  const index = ctx.selection.entry;
  const entry = selectedEntry(ctx.games, ctx.selection);
  if (!entry || index === null) return unchanged(ctx, "Select a Shot or gap to delete");
  let remaining = 0;
  const edit = editRally(
    ctx,
    (r) => {
      const entries = r.entries.filter((_, i) => i !== index);
      remaining = entries.length;
      return { ...r, entries };
    },
    () => ({ ...ctx.selection, entry: remaining === 0 ? null : Math.max(0, index - 1) }),
  );
  return { ...edit, message: `${entry.type === "gap" ? "Observation Gap" : "Shot"} deleted` };
}

/** Moves a Shot's contact to `frame` (Move contact here, or dragging its pin). */
export function moveContact(ctx: AnnotateContext, entryIndex: number, frame: number): AnnotateEdit {
  const rally = selectedRally(ctx.games, ctx.selection);
  const shot = rally?.entries[entryIndex];
  if (!rally || !isShot(shot)) return unchanged(ctx, "Select a Shot first");
  if (rally.start_frame !== null && frame < rally.start_frame) {
    return unchanged(ctx, `This Rally starts at frame ${rally.start_frame}`);
  }
  if (rally.end_frame !== null && frame > rally.end_frame) {
    return unchanged(ctx, `This Rally ends at frame ${rally.end_frame}`);
  }
  if (shotsOf(rally).some((s) => s !== shot && s.contact_frame.value === frame)) {
    return unchanged(ctx, `There is already a Shot at frame ${frame}`);
  }
  const moved: Shot = { ...shot, contact_frame: observed(frame) };
  const entries = rally.entries.map((e) => (e === shot ? moved : e));
  const sorted = sortEntries(entries);
  const at = sorted.indexOf(moved);
  const edit = editRally(
    { ...ctx, selection: { ...ctx.selection, entry: entryIndex } },
    (r) => ({ ...r, entries: sorted }),
    () => ({ ...ctx.selection, entry: at }),
  );
  if (edit.games === ctx.games) return edit;
  return { ...edit, message: `Contact moved to frame ${frame}` };
}

export function setBounceFrame(ctx: AnnotateContext): AnnotateEdit {
  const { frame } = ctx;
  return editShot(
    ctx,
    (shot, rally) => {
      if (rally.start_frame !== null && frame < rally.start_frame)
        return `This Rally starts at frame ${rally.start_frame}`;
      if (rally.end_frame !== null && frame > rally.end_frame)
        return `This Rally ends at frame ${rally.end_frame}`;
      return { ...shot, bounce_frame: observed(frame) };
    },
    () => `Bounce at frame ${frame}`,
  );
}

/** Clicking the court: the Shot's landing. */
export function setLanding(ctx: AnnotateContext, point: CourtPoint): AnnotateEdit {
  const p = clampCourtPoint(point);
  return editShot(
    ctx,
    (s) => ({ ...s, landing: observed(p) }),
    () => `Landing (${p.x.toFixed(1)}, ${p.y.toFixed(1)} ft)`,
  );
}

/**
 * Dragging a Player's dot on the Court diagram: that Shot's position only (Observed). A Player
 * dragged out of the Frontcourt isn't Settled; the hitter's Contact Zone follows.
 */
export function moveShotPosition(
  ctx: AnnotateContext,
  playerId: string,
  point: CourtPoint,
): AnnotateEdit {
  const p = clampCourtPoint(point);
  return editShot(
    ctx,
    (s) => {
      const current = s.positions[playerId] ?? { position: UNKNOWN, settled: UNKNOWN };
      const settled = Math.abs(p.y) > FRONTCOURT_MAX_Y_FT ? observed(false) : current.settled;
      const next = {
        ...s,
        positions: { ...s.positions, [playerId]: { position: observed(p), settled } },
      };
      return s.hitter_id.value === playerId ? { ...next, contact_zone: syncedZone(next) } : next;
    },
    () => `${playerName(ctx.roster, playerId)} at (${p.x.toFixed(1)}, ${p.y.toFixed(1)} ft)`,
  );
}

/** Clicking a Player's Settled badge: Unknown → Settled → Moving → Unknown. */
export function cycleSettled(ctx: AnnotateContext, playerId: string): AnnotateEdit {
  return editShot(
    ctx,
    (s) => {
      const current = s.positions[playerId] ?? { position: UNKNOWN, settled: UNKNOWN };
      const settled: Fact<boolean> =
        current.settled.value === null
          ? observed(true)
          : current.settled.value
            ? observed(false)
            : UNKNOWN;
      return { ...s, positions: { ...s.positions, [playerId]: { ...current, settled } } };
    },
    (s) => {
      const value = s.positions[playerId]?.settled.value ?? null;
      return `${playerName(ctx.roster, playerId)}: ${value === null ? "Settled Unknown" : value ? "Settled" : "Moving"}`;
    },
  );
}

/** Sets or clears the Shot's Contact Zone by hand. */
export function setContactZone(ctx: AnnotateContext, value: Zone | null): AnnotateEdit {
  return editShot(
    ctx,
    (s) => ({ ...s, contact_zone: value === null ? UNKNOWN : observed(value) }),
    () => `Contact Zone: ${value === null ? "Unknown" : ZONE_LABELS[value]}`,
  );
}

/**
 * Sync from tracking: re-pulls every Player's position and Settled fact for the Shot. Without
 * tracking (none there, or it couldn't be read) the Shot keeps what it has.
 */
export function syncShotPositions(
  ctx: AnnotateContext,
  snapshot: Record<string, ShotPosition> | null,
): AnnotateEdit {
  if (!snapshot) return unchanged(ctx, "No Player Tracking for this Shot: positions unchanged");
  return editShot(
    ctx,
    (s) => {
      const next = { ...s, positions: withAllPositions(ctx.roster, snapshot) };
      return { ...next, contact_zone: syncedZone(next) };
    },
    () => "Positions synced from Player Tracking",
  );
}

/**
 * Swap A / Swap B parked on the selected Shot's contact: swaps those teammates on this Shot too
 * (positions, and the hitter or Error's Player if it was one of them).
 */
export function swapShotTeammates(ctx: AnnotateContext, teamId: string): AnnotateEdit {
  const [a, b] = teamPlayers(ctx.roster, teamId).map((p) => p.id);
  if (a === undefined || b === undefined) return unchanged(ctx, "No such Team");
  const swap = (id: string | null) => (id === a ? b : id === b ? a : id);
  return editShot(
    ctx,
    (s) => {
      const positions = { ...s.positions };
      const pa = s.positions[a];
      const pb = s.positions[b];
      if (pb) positions[a] = pb;
      else delete positions[a];
      if (pa) positions[b] = pa;
      else delete positions[b];
      const next: Shot = {
        ...s,
        positions,
        hitter_id: { ...s.hitter_id, value: swap(s.hitter_id.value) },
        error: s.error
          ? {
              ...s.error,
              player_id: { ...s.error.player_id, value: swap(s.error.player_id.value) },
            }
          : null,
      };
      return { ...next, contact_zone: syncedZone(next) };
    },
    () => "Teammates swapped on this Shot",
  );
}

// --- Certainty cycling --------------------------------------------------------------------

export type ShotField =
  | "hitter_id"
  | "shot_class"
  | "contact_kind"
  | "contact_zone"
  | ShotFlag
  | "contact_frame"
  | "bounce_frame"
  | "landing"
  | "error";
export type RallyField =
  | "frames"
  | "score"
  | "serving_team_id"
  | "server_id"
  | "returner_id"
  | "referee_call"
  | "challenge"
  | "lets"
  | "winner_id"
  | "scoreboard_winner_id"
  | "status";

export const SHOT_FIELDS: ShotField[] = [
  "hitter_id",
  "shot_class",
  "contact_kind",
  "contact_zone",
  "erne",
  "atp",
  "net_cord",
  "contact_frame",
  "bounce_frame",
  "landing",
  "error",
];
export const RALLY_FIELDS: RallyField[] = [
  "frames",
  "score",
  "serving_team_id",
  "server_id",
  "returner_id",
  "referee_call",
  "challenge",
  "lets",
  "winner_id",
  "scoreboard_winner_id",
  "status",
];

/** Rally facts `C` can cycle (Observed → Inferred → Unknown → Observed) and `A` can accept. */
const CYCLABLE_RALLY: ReadonlySet<RallyField> = new Set([
  "score",
  "serving_team_id",
  "server_id",
  "returner_id",
  "referee_call",
  "scoreboard_winner_id",
]);

/** Values set aside when a fact cycles to Unknown, restored when it cycles back. */
export type Stash = ReadonlyMap<string, unknown>;

/** One step of `C`: Observed → Inferred → Unknown (stashing the value) → Observed (restoring). */
export function cycleFact<T>(
  fact: Fact<T>,
  stashed: T | undefined,
): { fact: Fact<T>; stash: T | undefined } | null {
  if (fact.certainty === "observed")
    return { fact: { ...fact, certainty: "inferred" }, stash: stashed };
  if (fact.certainty === "inferred") return { fact: UNKNOWN, stash: fact.value ?? undefined };
  if (stashed === undefined) return null;
  return { fact: observed(stashed), stash: undefined };
}

function stashKey(selection: Selection, games: readonly Game[], field: string): string {
  const rally = selectedRally(games, selection);
  return `${games[selection.game]?.number}:${rally?.number}:${selection.entry ?? "rally"}:${field}`;
}

/**
 * The focused field's Fact and how to write a new one back, or why it has no certainty. `apply`
 * takes `Fact<unknown>`, so the compiler no longer checks the value's type: only pass it a value
 * read from this same field (its own value, or one the `C` stash took from it).
 */
type FocusedFact =
  | { fact: Fact<unknown>; apply: (next: Fact<unknown>) => AnnotateEdit }
  | { reason: string };

function focusedFact(
  ctx: AnnotateContext,
  tab: "shot" | "rally",
  field: ShotField | RallyField,
): FocusedFact {
  if (tab === "shot") {
    const shot = selectedShot(ctx.games, ctx.selection);
    if (!shot) return { reason: "Select a Shot first" };
    if (field === "error") {
      const error = shot.error;
      if (!error) return { reason: "No Error on this Shot" };
      return {
        fact: error.kind,
        apply: (kind) =>
          editShot(
            ctx,
            (s) => ({ ...s, error: { ...error, kind: kind as typeof error.kind } }),
            () => "",
          ),
      };
    }
    const name = field as Exclude<ShotField, "error">;
    return {
      fact: shot[name] ?? UNKNOWN,
      apply: (next) =>
        editShot(
          ctx,
          (s) => ({ ...s, [name]: next }),
          () => "",
        ),
    };
  }
  const rally = selectedRally(ctx.games, ctx.selection);
  if (!rally) return { reason: "Select a Rally first" };
  if (!CYCLABLE_RALLY.has(field as RallyField)) {
    const reason =
      field === "winner_id"
        ? "The winner is worked out from its sources"
        : "This field has no certainty";
    return { reason };
  }
  const name = field as "score";
  return {
    fact: rally[name] as Fact<unknown>,
    apply: (next) =>
      editRally(ctx, (r) => {
        const updated = { ...r, [name]: next } as Rally;
        if (next.value !== null && r.cleared_start_fields?.some((cleared) => cleared === field)) {
          updated.cleared_start_fields = r.cleared_start_fields.filter(
            (cleared) => cleared !== field,
          );
        }
        return updated;
      }),
  };
}

/** `C` on the focused field. Returns the edit and the updated stash. */
export function cycleCertainty(
  ctx: AnnotateContext,
  tab: "shot" | "rally",
  field: ShotField | RallyField,
  stash: Stash,
): { edit: AnnotateEdit; stash: Stash } {
  const focused = focusedFact(ctx, tab, field);
  if ("reason" in focused) return { edit: unchanged(ctx, focused.reason), stash };
  const key = stashKey(ctx.selection, ctx.games, field);
  const cycled = cycleFact(focused.fact, stash.get(key));
  if (!cycled) {
    return { edit: unchanged(ctx, "Nothing to restore: set a value with its key"), stash };
  }
  const nextStash = new Map(stash);
  if (cycled.stash === undefined) nextStash.delete(key);
  else nextStash.set(key, cycled.stash);
  const restored = focused.fact.value === null ? cycled.fact.value : null;
  let edit: AnnotateEdit;
  if (field === "contact_frame" && typeof restored === "number") {
    edit = moveContact(ctx, ctx.selection.entry!, restored);
  } else if (field === "bounce_frame" && typeof restored === "number") {
    edit = setBounceFrame({ ...ctx, frame: restored });
  } else {
    edit = focused.apply(cycled.fact);
  }
  if (edit.games === ctx.games) return { edit, stash };
  return { edit: { ...edit, message: `Certainty: ${cycled.fact.certainty}` }, stash: nextStash };
}

/**
 * `A` on the focused field: an Inferred value becomes Observed with the same value. Observed and
 * Unknown fields, and the derived Winner, are left as they are.
 */
export function acceptInferred(
  ctx: AnnotateContext,
  tab: "shot" | "rally",
  field: ShotField | RallyField,
): AnnotateEdit {
  const focused = focusedFact(ctx, tab, field);
  if ("reason" in focused) return unchanged(ctx, focused.reason);
  if (focused.fact.certainty !== "inferred") {
    return unchanged(ctx, `Nothing to accept: the field is ${focused.fact.certainty}`);
  }
  const edit = focused.apply({ ...focused.fact, certainty: "observed" });
  return { ...edit, message: "Certainty: observed" };
}

/** Whether the playhead is parked on the selected Shot's contact frame. */
export function parkedOnShot(games: readonly Game[], selection: Selection, frame: number): boolean {
  return selectedShot(games, selection)?.contact_frame.value === frame;
}

/** Framed Rallies of every Game, for the Timeline. */
export function framedRallies(
  games: readonly Game[],
): { game: number; rally: number; value: Rally; gameNumber: number }[] {
  return games.flatMap((g, gi) =>
    g.rallies.flatMap((r, ri) =>
      isFramed(r) ? [{ game: gi, rally: ri, value: r, gameNumber: g.number }] : [],
    ),
  );
}
