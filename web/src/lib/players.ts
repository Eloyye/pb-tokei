import type {
  AnchorKind,
  Certainty,
  CloudPhase,
  FrameDetectionOut,
  Lens,
  MatchDetail,
  MatchPlayer,
  PlayerAnchor,
  PlayerTrackingFrameOut,
  TeamEnd,
  TrackedPlayerOut,
  Zone,
} from "../api/client";
import { type Point, project, unproject } from "./calibrations";

/**
 * Pure helpers for Player Tracking anchors, `team_ends`, Partner/End swaps, and Court projection.
 * Mirrors `lib/calibrations.ts` and `lib/segments.ts` so every edit is deterministic and undoable.
 */

export interface PlayerEdit {
  anchors: PlayerAnchor[];
  teamEnds: TeamEnd[];
  message: string;
  /** Suggested next Player to select (e.g. auto-advancing through unanchored Players). */
  nextSelected?: string | null;
}

/**
 * Minimum `|y|` (ft) for an anchor on the opposite side of the net to flip `team_ends`.
 * Must match `OPPOSITE_END_FLIP_Y_FT` in `src/pb_tokei/player_tracking.py`; overridden by
 * `PlayerTrackingOut.opposite_end_flip_y_ft` once tracking status loads.
 */
export const DEFAULT_OPPOSITE_END_FLIP_Y_FT = 2.0;

/** Effective `TeamEnd` at `frame`: latest starting at or before `frame`, or else the earliest. */
export function teamEndAt(teamEnds: readonly TeamEnd[], frame: number): TeamEnd | undefined {
  const ordered = teamEnds.toSorted((a, b) => a.effective_from_frame - b.effective_from_frame);
  return ordered.findLast((te) => te.effective_from_frame <= frame) ?? ordered[0];
}

/** Which Team (`"a"` or `"b"`) is currently drawn at the near end of the Court diagram. */
export function nearTeamKeyFor(
  match: Pick<MatchDetail, "team_a_id" | "team_b_id">,
  teamEnds: readonly TeamEnd[],
  frame: number,
  trackedNearTeamId?: string | null,
): "a" | "b" {
  const activeId = teamEndAt(teamEnds, frame)?.near_team_id ?? trackedNearTeamId ?? match.team_a_id;
  return activeId === match.team_b_id ? "b" : "a";
}

/** Short 2–3 character initials for each Player in a Match, disambiguating collisions. */
export function playerInitialsMap(players: readonly MatchPlayer[]): Map<string, string> {
  const raw = players.map((p) => {
    const tokens = p.name.trim().split(/[\s]+/).filter(Boolean);
    const first = tokens[0] ?? "?";
    const last = tokens.length > 1 ? tokens[tokens.length - 1]! : "";
    const base = last
      ? `${first[0] ?? ""}${last[0] ?? ""}`.toUpperCase()
      : first.slice(0, 2).toUpperCase();
    return { id: p.id, first, last, base };
  });

  const counts = new Map<string, number>();
  for (const item of raw) counts.set(item.base, (counts.get(item.base) ?? 0) + 1);

  const result = new Map<string, string>();
  for (const item of raw) {
    if ((counts.get(item.base) ?? 0) <= 1) {
      result.set(item.id, item.base);
      continue;
    }
    const extra = item.last.slice(0, 2).toUpperCase();
    result.set(item.id, `${item.first[0]?.toUpperCase() ?? ""}${extra}`.slice(0, 3));
  }
  return result;
}

export function zoneShortLabel(zone: Zone | null): string {
  switch (zone) {
    case "frontcourt":
      return "FC";
    case "midcourt":
      return "MC";
    case "backcourt":
      return "BC";
    default:
      return "—";
  }
}

export function settledLabel(settled: boolean | null, certainty: Certainty): string {
  if (certainty === "unknown" || settled === null) return "Unknown";
  return settled ? "Settled" : "Moving";
}

/** Finds the smallest detected person box containing `point`, or null if none contains it. */
export function findDetectionAtPoint(
  detections: readonly FrameDetectionOut[],
  point: Point,
): FrameDetectionOut | null {
  let best: FrameDetectionOut | null = null;
  let bestArea = Number.POSITIVE_INFINITY;
  for (const det of detections) {
    if (point.x >= det.x1 && point.x <= det.x2 && point.y >= det.y1 && point.y <= det.y2) {
      const area = Math.max(1e-9, (det.x2 - det.x1) * (det.y2 - det.y1));
      if (area < bestArea) {
        bestArea = area;
        best = det;
      }
    }
  }
  return best;
}

/**
 * `frameData` with the Player anchors on its frame already applied, for showing a label before
 * the court solve that reads it lands. An unanchored partner is named too when theirs is the only
 * other box on that side of the net, as `_infer_partner_anchors` does in
 * `src/pb_tokei/player_tracking.py`. Returns `frameData` itself when the names already agree.
 */
export function withPendingIdentities(
  frameData: PlayerTrackingFrameOut,
  anchors: readonly PlayerAnchor[],
  players: readonly MatchPlayer[],
): PlayerTrackingFrameOut {
  const { detections } = frameData;
  const onFrame = anchors.filter((a) => a.frame === frameData.frame);
  const named = new Map<string, FrameDetectionOut>();
  for (const anchor of onFrame) {
    if (anchor.player_id === null) continue;
    // A `position` anchor marks feet, so it only names a box whose lower quarter it falls in.
    const candidates =
      anchor.kind === "position"
        ? detections.filter((det) => anchor.image_y >= det.y2 - (det.y2 - det.y1) / 4)
        : detections;
    const box = findDetectionAtPoint(candidates, { x: anchor.image_x, y: anchor.image_y });
    if (box) named.set(anchor.player_id, box);
  }
  for (const [playerId, box] of Array.from(named)) {
    const team = players.find((p) => p.id === playerId)?.team;
    const partner = players.find((p) => p.team === team && p.id !== playerId);
    if (!partner || onFrame.some((a) => a.player_id === partner.id)) continue;
    const sameSide = detections.filter(
      (det) =>
        det !== box &&
        det.court_y !== null &&
        box.court_y !== null &&
        det.court_y * box.court_y > 0,
    );
    const [other] = sameSide;
    if (sameSide.length === 1 && other && ![...named.values()].includes(other)) {
      named.set(partner.id, other);
    }
  }
  if ([...named].every(([playerId, box]) => box.player_id === playerId)) return frameData;

  const playerOf = new Map([...named].map(([playerId, box]) => [box, playerId]));
  const pendingDetections = detections.map((det) => {
    const playerId =
      playerOf.get(det) ?? (det.player_id && named.has(det.player_id) ? null : det.player_id);
    return playerId === det.player_id ? det : { ...det, player_id: playerId };
  });
  const pendingPlayers = frameData.players.map((tracked): TrackedPlayerOut => {
    const index = pendingDetections.findIndex((det) => det.player_id === tracked.player_id);
    const box = detections[index];
    if (box?.player_id === tracked.player_id) return tracked;
    const lostBox = detections.some((det) => det.player_id === tracked.player_id);
    if (!box && !lostBox) return tracked;
    return {
      ...tracked,
      position_x: box?.court_x ?? null,
      position_y: box?.court_y ?? null,
      position_certainty: box && box.court_y !== null ? "observed" : "unknown",
      zone: null,
      settled: null,
      settled_certainty: "unknown",
      image_x: box?.foot_x ?? null,
      image_y: box?.foot_y ?? null,
      bbox: box ? [box.x1, box.y1, box.x2, box.y2] : null,
    };
  });
  return { ...frameData, detections: pendingDetections, players: pendingPlayers };
}

/**
 * Next Player to select after anchoring `currentId` on `frame`: prefers a Team with nobody anchored
 * on `frame`, since one label also names the partner, then a Player not yet anchored on `frame`, or
 * `currentId` if all are done.
 */
export function nextUnanchoredPlayer(
  players: readonly MatchPlayer[],
  anchors: readonly PlayerAnchor[],
  currentId: string | null,
  frame: number,
): string | null {
  if (players.length === 0) return null;
  const anchoredOnFrame = new Set(anchors.filter((a) => a.frame === frame).map((a) => a.player_id));
  const startedTeams = new Set(players.filter((p) => anchoredOnFrame.has(p.id)).map((p) => p.team));
  const start = currentId ? players.findIndex((p) => p.id === currentId) + 1 : 0;
  const inOrder = [...players.slice(start), ...players.slice(0, start)];
  const next =
    inOrder.find((p) => !startedTeams.has(p.team)) ??
    inOrder.find((p) => !anchoredOnFrame.has(p.id));
  return next?.id ?? currentId ?? players[0]!.id;
}

/**
 * Saves an anchor for `playerId` on `frame`, seeding `teamEnds` if empty or flipping `teamEnds`
 * from `frame` onward if `courtY` is clearly on the opposite end.
 */
export function setPlayerAnchor(
  anchors: PlayerAnchor[],
  teamEnds: TeamEnd[],
  match: Pick<MatchDetail, "team_a_id" | "team_b_id" | "players">,
  frame: number,
  playerId: string,
  kind: AnchorKind,
  point: Point,
  courtY?: number | null,
  oppositeEndFlipYFt = DEFAULT_OPPOSITE_END_FLIP_Y_FT,
): PlayerEdit {
  const player = match.players.find((p) => p.id === playerId);
  if (!player) return { anchors, teamEnds, message: "Select a Player first" };

  const clamped = { x: clamp01(point.x), y: clamp01(point.y) };
  const updated: PlayerAnchor = {
    frame,
    player_id: playerId,
    kind,
    image_x: clamped.x,
    image_y: clamped.y,
  };
  const nextAnchors = [
    ...anchors.filter((a) => !(a.frame === frame && a.player_id === playerId)),
    updated,
  ].toSorted(compareAnchors);

  let nextTeamEnds = teamEnds;
  if (courtY !== null && courtY !== undefined && Number.isFinite(courtY)) {
    const otherTeamId = player.team_id === match.team_a_id ? match.team_b_id : match.team_a_id;
    const impliedNear = courtY < 0 ? player.team_id : otherTeamId;
    if (teamEnds.length === 0 && Math.abs(courtY) >= 0.5) {
      nextTeamEnds = [{ effective_from_frame: 0, near_team_id: impliedNear }];
    } else if (Math.abs(courtY) >= oppositeEndFlipYFt) {
      const active = teamEndAt(teamEnds, frame);
      if (!active || active.near_team_id !== impliedNear) {
        nextTeamEnds = [
          ...teamEnds.filter((te) => te.effective_from_frame !== frame),
          { effective_from_frame: frame, near_team_id: impliedNear },
        ].toSorted((a, b) => a.effective_from_frame - b.effective_from_frame);
      }
    }
  }

  const nextSelected =
    kind === "identity"
      ? nextUnanchoredPlayer(match.players, nextAnchors, playerId, frame)
      : playerId;
  const verb = kind === "identity" ? "anchored" : "positioned";
  return {
    anchors: nextAnchors,
    teamEnds: nextTeamEnds,
    message: `${player.name} ${verb} on frame ${frame}`,
    nextSelected,
  };
}

/**
 * Identifies an anchor: a Player anchor by frame and Player, an `ignore` anchor (no Player) by
 * frame and image point.
 */
export function anchorKey(anchor: PlayerAnchor): string {
  return anchor.player_id === null
    ? `${anchor.frame}:ignore:${anchor.image_x}:${anchor.image_y}`
    : `${anchor.frame}:${anchor.player_id}`;
}

/** What an anchor is about, for lists and messages: its Player's name, or "Not a player". */
export function anchorLabel(anchor: PlayerAnchor, players: readonly MatchPlayer[]): string {
  if (anchor.player_id === null) return "Not a player";
  return players.find((p) => p.id === anchor.player_id)?.name ?? "Player";
}

/** Orders anchors like the Rally Log: frame, then Player (`ignore` anchors last), then point. */
function compareAnchors(a: PlayerAnchor, b: PlayerAnchor): number {
  return (
    a.frame - b.frame ||
    Number(a.player_id === null) - Number(b.player_id === null) ||
    (a.player_id ?? "").localeCompare(b.player_id ?? "") ||
    a.image_x - b.image_x ||
    a.image_y - b.image_y
  );
}

/** Marks the detection under `point` on `frame` as not a Player, so tracking hides its track. */
export function hideDetection(
  anchors: PlayerAnchor[],
  teamEnds: TeamEnd[],
  frame: number,
  point: Point,
): PlayerEdit {
  const hidden: PlayerAnchor = {
    frame,
    player_id: null,
    kind: "ignore",
    image_x: clamp01(point.x),
    image_y: clamp01(point.y),
  };
  if (anchors.some((a) => anchorKey(a) === anchorKey(hidden))) {
    return { anchors, teamEnds, message: "Box already hidden" };
  }
  return {
    anchors: [...anchors, hidden].toSorted(compareAnchors),
    teamEnds,
    message: `Hid a non-Player box on frame ${frame}`,
  };
}

export function deletePlayerAnchor(
  anchors: PlayerAnchor[],
  teamEnds: TeamEnd[],
  anchor: PlayerAnchor,
  players: readonly MatchPlayer[],
): PlayerEdit {
  const key = anchorKey(anchor);
  const nextAnchors = anchors.filter((a) => anchorKey(a) !== key);
  if (nextAnchors.length === anchors.length) {
    return { anchors, teamEnds, message: "Anchor already removed" };
  }
  return {
    anchors: nextAnchors,
    teamEnds,
    message: `Removed ${anchorLabel(anchor, players)} anchor on frame ${anchor.frame}`,
  };
}

/**
 * 1-click Swap A / Swap B acting from `frame` forward: writes coordinate anchors swapping the two
 * partners' current image positions on `frame` (preserving `identity` kind inside detection boxes).
 */
export function swapTeamPartners(
  anchors: PlayerAnchor[],
  teamEnds: TeamEnd[],
  match: Pick<MatchDetail, "players">,
  team: "a" | "b",
  frame: number,
  frameData: PlayerTrackingFrameOut | undefined,
): PlayerEdit {
  const teammates = match.players.filter((p) => p.team === team);
  if (teammates.length !== 2) {
    return { anchors, teamEnds, message: `Team ${team.toUpperCase()} needs two Players to swap` };
  }
  const [p1, p2] = teammates as [MatchPlayer, MatchPlayer];
  const pt1 = currentImagePointFor(p1.id, frame, anchors, frameData);
  const pt2 = currentImagePointFor(p2.id, frame, anchors, frameData);
  if (!pt1 || !pt2) {
    return {
      anchors,
      teamEnds,
      message: `Both Team ${team.toUpperCase()} Players need positions on frame ${frame} to swap`,
    };
  }
  const detections = frameData?.detections ?? [];
  const kindFor1: AnchorKind = findDetectionAtPoint(detections, pt2) ? "identity" : "position";
  const kindFor2: AnchorKind = findDetectionAtPoint(detections, pt1) ? "identity" : "position";

  const nextAnchors = [
    ...anchors.filter(
      (a) => !(a.frame === frame && (a.player_id === p1.id || a.player_id === p2.id)),
    ),
    { frame, player_id: p1.id, kind: kindFor1, image_x: pt2.x, image_y: pt2.y },
    { frame, player_id: p2.id, kind: kindFor2, image_x: pt1.x, image_y: pt1.y },
  ].toSorted(compareAnchors);

  return {
    anchors: nextAnchors,
    teamEnds,
    message: `Swapped Team ${team.toUpperCase()} (${p1.name} ↔ ${p2.name}) from frame ${frame}`,
  };
}

/**
 * 1-click Swap ends acting from `frame` forward: writes a `team_ends` record flipping which Team
 * plays at the near end (works even on frames with missing detections).
 */
export function swapTeamEnds(
  anchors: PlayerAnchor[],
  teamEnds: TeamEnd[],
  match: Pick<MatchDetail, "team_a_id" | "team_b_id" | "team_a" | "team_b">,
  frame: number,
  trackedNearTeamId?: string | null,
): PlayerEdit {
  const currentNear =
    teamEndAt(teamEnds, frame)?.near_team_id ?? trackedNearTeamId ?? match.team_a_id;
  const nextNear = currentNear === match.team_a_id ? match.team_b_id : match.team_a_id;
  const nextEnds = [
    ...teamEnds.filter((te) => te.effective_from_frame !== frame),
    { effective_from_frame: frame, near_team_id: nextNear },
  ].toSorted((a, b) => a.effective_from_frame - b.effective_from_frame);
  const label = nextNear === match.team_a_id ? match.team_a.join(" / ") : match.team_b.join(" / ");
  return {
    anchors,
    teamEnds: nextEnds,
    message: `Near end set to ${label} from frame ${frame}`,
  };
}

export function deleteTeamEnd(
  anchors: PlayerAnchor[],
  teamEnds: TeamEnd[],
  effectiveFromFrame: number,
): PlayerEdit {
  const nextEnds = teamEnds.filter((te) => te.effective_from_frame !== effectiveFromFrame);
  if (nextEnds.length === teamEnds.length) {
    return { anchors, teamEnds, message: "End change already removed" };
  }
  return {
    anchors,
    teamEnds: nextEnds,
    message: `Removed end change at frame ${effectiveFromFrame}`,
  };
}

/** Projects a court point `(x, y)` in feet into normalised image coordinates `[0, 1]^2`. */
export function courtPointToImage(
  courtPt: Point,
  courtToImage: number[][] | null | undefined,
  lens?: Lens | null,
): Point | null {
  if (!courtToImage) return null;
  const mapped = project(courtToImage, courtPt, lens);
  if (!mapped || !Number.isFinite(mapped.x) || !Number.isFinite(mapped.y)) return null;
  if (mapped.x < 0 || mapped.x > 1 || mapped.y < 0 || mapped.y > 1) return null;
  return mapped;
}

/** Inverts a `3x3` court-to-image matrix (with optional lens undistortion) to map to court feet. */
export function imagePointToCourt(
  imagePt: Point,
  courtToImage: number[][] | null | undefined,
  lens?: Lens | null,
): Point | null {
  return courtToImage ? unproject(courtToImage, imagePt, lens) : null;
}

function currentImagePointFor(
  playerId: string,
  frame: number,
  anchors: readonly PlayerAnchor[],
  frameData: PlayerTrackingFrameOut | undefined,
): Point | null {
  const tracked: TrackedPlayerOut | undefined = frameData?.players.find(
    (p) => p.player_id === playerId,
  );
  if (tracked && tracked.image_x !== null && tracked.image_y !== null) {
    return { x: tracked.image_x, y: tracked.image_y };
  }
  const anchor = anchors.find((a) => a.frame === frame && a.player_id === playerId);
  if (anchor) return { x: anchor.image_x, y: anchor.image_y };
  return null;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/** A running cloud item's phase: `uploading → submitted → running → fetching` (ADR 0019). */
export const CLOUD_PHASE_LABELS = {
  uploading: "Uploading",
  submitted: "Submitted",
  running: "Running",
  fetching: "Fetching",
} satisfies Record<CloudPhase, string>;
