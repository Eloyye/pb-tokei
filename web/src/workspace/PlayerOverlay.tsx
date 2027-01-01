import {
  type MouseEvent,
  type PointerEvent,
  type RefObject,
  useEffect,
  useMemo,
  useState,
} from "react";
import type {
  FrameDetectionOut,
  MatchPlayer,
  PlayerAnchor,
  PlayerTrackingFrameOut,
} from "../api/client";
import type { Point } from "../lib/calibrations";
import { findDetectionAtPoint, playerInitialsMap } from "../lib/players";
import { ContextMenu } from "./ContextMenu";
import type { MenuItem } from "./contextMenuItems";
import { Loupe } from "./Loupe";
import { usePictureRect } from "./usePictureRect";

type BoxCommand =
  | { kind: "choosePlayer" | "back" | "hide" }
  | { kind: "assign" | "unassign" | "move"; playerId: string };

type BoxMenu = {
  kind: "menu";
  trackingSnapshot: PlayerTrackingFrameOut;
  detection: FrameDetectionOut;
  point: Point | null;
  trigger: HTMLElement;
  position: Point;
  choosingPlayer: boolean;
};

type OverlayInteraction =
  | BoxMenu
  | {
      kind: "boxTap";
      trackingSnapshot: PlayerTrackingFrameOut;
      detection: FrameDetectionOut;
      at: Point;
      pointerId: number;
    }
  | {
      kind: "move";
      trackingSnapshot: PlayerTrackingFrameOut;
      playerId: string;
      at: Point;
      pointerId: number | null;
    }
  | {
      kind: "drag";
      playerId: string;
      at: Point;
      pointerId: number;
      from: Point;
      alreadySelected: boolean;
    };

/** What a click on the picture does. */
type PictureClick =
  | { kind: "assign"; playerId: string; hit: FrameDetectionOut }
  | { kind: "place"; playerId: string }
  | { kind: "landing"; setLanding: (imagePoint: Point) => void }
  | { kind: "background" };

export interface MonitorLanding {
  /** Projected normalised image coordinates `[0, 1]^2` on the playhead frame. */
  at: Point;
  /** Hitter's Team colour, or null when the hitter is Unknown. */
  team: "a" | "b" | null;
}

/**
 * Interactive layer over the Monitor picture (shared by `Calibrate → Players` and `Annotate`).
 * Draws detected person boxes, foot dots, and Player labels (when `showPlayers` is true), plus
 * the selected Shot's projected landing ✕ in Annotate. While `magnify` is on and a click would set
 * the landing, a 4× magnifier follows the pointer.
 *
 * Unified 1-click / 1-drag interaction:
 * - `Alt`+click (with a Shot selected) -> always sets the Shot's landing, even over a Player.
 * - Click inside a detected person box (with a Player selected) -> assigns (`kind = identity`).
 * - Drag any Player's foot dot -> saves a `kind = position` anchor directly.
 * - Click empty court when placing an undetected Player -> saves a `kind = position` anchor.
 * - Right-click a box -> Assign, Unassign, Move feet, or hide a box that is not a Player.
 * - Plain click elsewhere with a Shot selected -> sets the Shot's landing; otherwise plays/pauses.
 */
export function PlayerOverlay({
  videoRef,
  players,
  frameData,
  selectedPlayerId,
  editable,
  showPlayers = true,
  clickEmptyPlaces,
  landing = null,
  landingMapped = false,
  magnify = false,
  onSetLanding,
  onSelectPlayer,
  onDeselectPlayer,
  onAssignDetection,
  onMovePlayer,
  anchors,
  onUnassignPlayer,
  onHideDetection,
  onOpenBoxMenu,
  onBackgroundClick,
}: {
  videoRef: RefObject<HTMLVideoElement | null>;
  players: readonly MatchPlayer[];
  frameData: PlayerTrackingFrameOut | undefined;
  selectedPlayerId: string | null;
  editable: boolean;
  /** Whether Player detection boxes and foot dots are visible and interactive. */
  showPlayers?: boolean;
  /** When true, clicking outside any person box places `selectedPlayerId` as a position anchor. */
  clickEmptyPlaces: boolean;
  /** The selected Shot's landing projected onto the playhead frame, if mapped and in-frame. */
  landing?: MonitorLanding | null;
  /** Whether the playhead frame has a court mapping (shows the landing crosshair cursor). */
  landingMapped?: boolean;
  /** Whether the landing magnifier may follow the pointer, as it should while the video is paused. */
  magnify?: boolean;
  /** Fired when a click or `Alt`+click on the Monitor sets the selected Shot's landing. */
  onSetLanding?: (imagePoint: Point) => void;
  onSelectPlayer: (playerId: string) => void;
  /** When set, clicking the already-selected Player dot without dragging deselects them. */
  onDeselectPlayer?: () => void;
  onAssignDetection: (playerId: string, point: Point, detection: FrameDetectionOut) => void;
  onMovePlayer: (playerId: string, point: Point) => void;
  anchors?: readonly PlayerAnchor[];
  onUnassignPlayer?: (anchor: PlayerAnchor) => void;
  /** Saves an `ignore` anchor marking the box under `point` on `frame` as not a Player. */
  onHideDetection?: (frame: number, point: Point) => void;
  onOpenBoxMenu?: () => void;
  onBackgroundClick?: () => void;
}) {
  const rect = usePictureRect(videoRef);
  const [interaction, setInteraction] = useState<OverlayInteraction | null>(null);
  const [pointer, setPointer] = useState<Point | null>(null);
  // Kept: without it the compiler treats these Maps as mutable up to their last read and merges
  // the JSX below into one cache block, so every frame rebuilds all of it.
  const initials = useMemo(() => playerInitialsMap(players), [players]);
  const playerById = useMemo(() => new Map(players.map((p) => [p.id, p])), [players]);

  // Tracking re-reads the same frame every second while positions solve, so only another frame
  // (not newer data for this one) ends an open menu, tap or move.
  const leftSnapshotFrame =
    interaction &&
    "trackingSnapshot" in interaction &&
    interaction.trackingSnapshot.frame !== frameData?.frame;
  const activeInteraction = editable && showPlayers && !leftSnapshotFrame ? interaction : null;
  if (interaction !== activeInteraction) setInteraction(activeInteraction);

  const placingFeet = activeInteraction?.kind === "move";
  useEffect(() => {
    if (!placingFeet) return;
    const cancelOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setInteraction(null);
    };
    window.addEventListener("keydown", cancelOnEscape, true);
    return () => window.removeEventListener("keydown", cancelOnEscape, true);
  }, [placingFeet]);

  if (!rect) return null;

  const detections = showPlayers ? (frameData?.detections ?? []) : [];
  const trackedPlayers = showPlayers ? (frameData?.players ?? []) : [];
  const menu = activeInteraction?.kind === "menu" ? activeInteraction : null;
  const boxTap = activeInteraction?.kind === "boxTap" ? activeInteraction : null;
  const moving =
    activeInteraction?.kind === "drag" || activeInteraction?.kind === "move"
      ? activeInteraction
      : null;
  const move = moving?.kind === "move" ? moving : null;
  const assignedForMenu = menu?.detection.player_id
    ? playerById.get(menu.detection.player_id)
    : undefined;

  const openBoxMenu = (detection: FrameDetectionOut, trigger: HTMLElement, click?: Point) => {
    if (!frameData) return;
    const bounds = trigger.getBoundingClientRect();
    const clickedPoint = click && fraction(trigger.closest(".player-layer")!, click.x, click.y);
    const point =
      clickedPoint && findDetectionAtPoint(detections, clickedPoint) === detection
        ? clickedPoint
        : pointInDetection(detection, detections);
    onOpenBoxMenu?.();
    setInteraction({
      kind: "menu",
      trackingSnapshot: frameData,
      detection,
      point,
      trigger,
      position: click ?? { x: bounds.left, y: bounds.bottom },
      choosingPlayer: false,
    });
  };

  const runBoxCommand = (command: BoxCommand) => {
    if (!menu) return;
    if (command.kind === "choosePlayer" || command.kind === "back") {
      setInteraction({ ...menu, choosingPlayer: command.kind === "choosePlayer" });
      return;
    }
    menu.trigger.focus({ preventScroll: true });
    setInteraction(null);
    switch (command.kind) {
      case "assign":
        if (menu.point) onAssignDetection(command.playerId, menu.point, menu.detection);
        break;
      case "unassign": {
        const anchor = frameAnchorFor(menu, command.playerId, anchors);
        if (anchor) onUnassignPlayer?.(anchor);
        break;
      }
      case "hide":
        if (menu.point) onHideDetection?.(menu.trackingSnapshot.frame, menu.point);
        break;
      case "move": {
        const tracked = trackedPlayers.find((tp) => tp.player_id === command.playerId);
        const at =
          tracked?.image_x != null && tracked.image_y != null
            ? { x: tracked.image_x, y: tracked.image_y }
            : { x: menu.detection.foot_x, y: menu.detection.foot_y };
        setInteraction({
          kind: "move",
          trackingSnapshot: menu.trackingSnapshot,
          playerId: command.playerId,
          at,
          pointerId: null,
        });
      }
    }
  };
  const selectedTracked = trackedPlayers.find((p) => p.player_id === selectedPlayerId);
  // In Annotate (`clickEmptyPlaces === false`), only treat an empty-court click as placement when
  // tracking has loaded and the explicitly selected Player is Unknown on this frame; otherwise a
  // click sets the landing (with a Shot selected) or plays/pauses the video.
  const selectedKnownUnknown = selectedTracked?.position_certainty === "unknown";
  const allowEmptyPlacement =
    showPlayers &&
    editable &&
    selectedPlayerId !== null &&
    (clickEmptyPlaces || selectedKnownUnknown);

  /** What a plain (non-`Alt`) click on the picture does, given the detection box under it. */
  const plainClick = (hit: FrameDetectionOut | null): PictureClick =>
    hit && editable && selectedPlayerId
      ? { kind: "assign", playerId: selectedPlayerId, hit }
      : allowEmptyPlacement && selectedPlayerId
        ? { kind: "place", playerId: selectedPlayerId }
        : onSetLanding
          ? { kind: "landing", setLanding: onSetLanding }
          : { kind: "background" };

  // The magnifier shows only where a plain click would set the landing.
  const showLoupe =
    magnify &&
    landingMapped &&
    pointer &&
    !moving &&
    !menu &&
    plainClick(findDetectionAtPoint(detections, pointer)).kind === "landing";

  const cancelPointerInteraction = (event: PointerEvent) => {
    if ((moving ?? boxTap)?.pointerId === event.pointerId) setInteraction(null);
  };

  const activatePicture = (event: PointerEvent, at: Point, hit: FrameDetectionOut | null) => {
    const click: PictureClick =
      event.altKey && onSetLanding
        ? { kind: "landing", setLanding: onSetLanding }
        : plainClick(hit);
    if (click.kind !== "background") event.stopPropagation();
    switch (click.kind) {
      case "assign":
        onAssignDetection(click.playerId, at, click.hit);
        break;
      case "place":
        onMovePlayer(click.playerId, at);
        break;
      case "landing":
        click.setLanding(at);
        break;
      case "background":
        onBackgroundClick?.();
    }
  };

  return (
    <>
      <div
        className={`player-layer ${move ? "moving-feet" : allowEmptyPlacement ? "placing" : onSetLanding && landingMapped ? "landing-click" : ""}`}
        style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }}
        onBlur={(event) => {
          if (move?.pointerId === null && !event.currentTarget.contains(event.relatedTarget)) {
            setInteraction(null);
          }
        }}
        onPointerMove={(event) => {
          const at = fraction(event.currentTarget, event.clientX, event.clientY);
          // Only Annotate with a Shot selected can magnify, so only it tracks the pointer.
          if (onSetLanding) setPointer(at);
          if (!moving || (moving.pointerId !== null && moving.pointerId !== event.pointerId))
            return;
          if (moving.kind === "drag" && !event.currentTarget.hasPointerCapture?.(event.pointerId))
            return;
          setInteraction({ ...moving, at });
        }}
        onPointerDown={(event) => {
          if (event.button !== 0 || event.ctrlKey || boxTap) return;
          const at = fraction(event.currentTarget, event.clientX, event.clientY);
          if (move) {
            if (move.pointerId === null) {
              event.preventDefault();
              event.stopPropagation();
              event.currentTarget.setPointerCapture?.(event.pointerId);
              setInteraction({ ...move, at, pointerId: event.pointerId });
            }
            return;
          }
          const hit = findDetectionAtPoint(detections, at);
          if (event.pointerType === "touch" && editable && frameData && hit) {
            event.stopPropagation();
            setInteraction({
              kind: "boxTap",
              trackingSnapshot: frameData,
              detection: hit,
              at,
              pointerId: event.pointerId,
            });
            return;
          }
          activatePicture(event, at, hit);
        }}
        onPointerUp={(event) => {
          if (boxTap?.pointerId === event.pointerId) {
            setInteraction(null);
            const point = fraction(event.currentTarget, event.clientX, event.clientY);
            const tapped = findDetectionAtPoint(boxTap.trackingSnapshot.detections, point);
            if (tapped === boxTap.detection) {
              activatePicture(event, boxTap.at, boxTap.detection);
            }
            return;
          }
          if (!moving || moving.pointerId !== event.pointerId || (move && event.button !== 0))
            return;
          if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
          }
          setInteraction(null);
          if (moving.kind === "move") {
            onMovePlayer(
              moving.playerId,
              fraction(event.currentTarget, event.clientX, event.clientY),
            );
          } else if (moving.at.x !== moving.from.x || moving.at.y !== moving.from.y) {
            onMovePlayer(moving.playerId, moving.at);
          } else if (moving.alreadySelected) {
            onDeselectPlayer?.();
          }
        }}
        onPointerLeave={() => setPointer(null)}
        onPointerCancel={cancelPointerInteraction}
        onLostPointerCapture={cancelPointerInteraction}
      >
        {detections
          .map((det, idx) => ({ det, idx }))
          .toSorted((a, b) => detectionArea(b.det) - detectionArea(a.det) || b.idx - a.idx)
          .map(({ det, idx }) => {
            const assigned = det.player_id ? playerById.get(det.player_id) : undefined;
            const certainty =
              trackedPlayers.find((tp) => tp.player_id === assigned?.id)?.position_certainty ??
              "unknown";
            const label = `${assigned?.name ?? "Unassigned"} (${certainty[0]!.toUpperCase()}${certainty.slice(1)})`;
            const teamClass = assigned ? `team-${assigned.team}` : "unassigned";
            const isSelected = assigned?.id === selectedPlayerId;
            const Box = editable ? "button" : "div";
            return (
              <Box
                key={`${idx}-${det.x1.toFixed(3)}-${det.y1.toFixed(3)}`}
                type={editable ? "button" : undefined}
                className={`player-box ${teamClass} ${isSelected ? "selected" : ""} ${det.feet_cropped ? "cropped" : ""} ${det.x1 >= 0.5 ? "tooltip-left" : ""}`}
                style={{
                  left: `${det.x1 * 100}%`,
                  top: `${det.y1 * 100}%`,
                  width: `${(det.x2 - det.x1) * 100}%`,
                  height: `${(det.y2 - det.y1) * 100}%`,
                }}
                aria-label={editable ? label : undefined}
                aria-haspopup={editable ? "menu" : undefined}
                onContextMenu={
                  editable
                    ? (event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        const click =
                          event.clientX || event.clientY
                            ? { x: event.clientX, y: event.clientY }
                            : undefined;
                        openBoxMenu(det, event.currentTarget, click);
                      }
                    : undefined
                }
                onKeyDown={
                  editable
                    ? (event) => {
                        if (
                          event.key === "ContextMenu" ||
                          (event.shiftKey && event.key === "F10") ||
                          event.key === "Enter" ||
                          event.key === " "
                        ) {
                          event.preventDefault();
                          if (!event.repeat) openBoxMenu(det, event.currentTarget);
                        }
                      }
                    : undefined
                }
                onClick={
                  editable
                    ? (event: MouseEvent<HTMLElement>) => {
                        if (event.detail === 0) openBoxMenu(det, event.currentTarget);
                      }
                    : undefined
                }
              >
                <span
                  className="player-box-foot"
                  style={{
                    left: `${((det.foot_x - det.x1) / Math.max(1e-4, det.x2 - det.x1)) * 100}%`,
                    top: `${((det.foot_y - det.y1) / Math.max(1e-4, det.y2 - det.y1)) * 100}%`,
                  }}
                />
                <span className="player-box-tooltip" role="tooltip">
                  {label}
                </span>
              </Box>
            );
          })}
        {landing && (
          <svg
            className={`monitor-landing team-${landing.team ?? "none"}`}
            style={{ left: `${landing.at.x * 100}%`, top: `${landing.at.y * 100}%` }}
            viewBox="-6 -6 12 12"
            role="img"
            aria-label="Landing"
          >
            <g className="halo">
              <line x1={-4} y1={-4} x2={4} y2={4} />
              <line x1={-4} y1={4} x2={4} y2={-4} />
            </g>
            <g className="mark">
              <line x1={-4} y1={-4} x2={4} y2={4} />
              <line x1={-4} y1={4} x2={4} y2={-4} />
            </g>
          </svg>
        )}
        {trackedPlayers.map((tp) => {
          const player = playerById.get(tp.player_id);
          if (!player) return null;
          const activeDrag = moving?.playerId === player.id ? moving : null;
          const ix = activeDrag ? activeDrag.at.x : tp.image_x;
          const iy = activeDrag ? activeDrag.at.y : tp.image_y;
          if (ix === null || iy === null) return null;
          const label = initials.get(player.id) ?? "?";
          const inferred = tp.position_certainty === "inferred";
          const isSelected = player.id === selectedPlayerId;
          return (
            <button
              key={player.id}
              type="button"
              className={`player-dot team-${player.team} ${inferred ? "inferred" : ""} ${isSelected ? "selected" : ""} ${tp.anchor_kind ? "anchored" : ""}`}
              style={{ left: `${ix * 100}%`, top: `${iy * 100}%` }}
              aria-label={`${player.name} foot position`}
              title={`${player.name} (${tp.position_certainty}${tp.anchor_kind ? `, ${tp.anchor_kind} anchor` : ""}) — drag to move`}
              onPointerDown={(event) => {
                if (event.button !== 0 || event.ctrlKey) return;
                if (move) return;
                if (event.altKey && onSetLanding) return;
                event.stopPropagation();
                if (!isSelected) onSelectPlayer(player.id);
                if (!editable) {
                  if (isSelected) onDeselectPlayer?.();
                  return;
                }
                event.currentTarget.parentElement?.setPointerCapture?.(event.pointerId);
                const from = { x: ix, y: iy };
                setInteraction({
                  kind: "drag",
                  pointerId: event.pointerId,
                  playerId: player.id,
                  from,
                  at: from,
                  alreadySelected: isSelected,
                });
              }}
            >
              <span>{label}</span>
            </button>
          );
        })}
        {move && <output className="player-move-hint">Click to place feet. Esc to cancel.</output>}
        {showLoupe && <Loupe videoRef={videoRef} rect={rect} pointer={pointer} label="Landing" />}
      </div>
      {menu && (
        <ContextMenu
          key={menu.choosingPlayer ? "choose-player" : "box-actions"}
          label={menu.choosingPlayer ? "Assign to" : "Player box actions"}
          position={menu.position}
          items={boxMenuItems(
            menu,
            players,
            assignedForMenu?.id,
            onUnassignPlayer ? anchors : undefined,
          )}
          onClose={() => setInteraction(null)}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === "Escape") {
              event.preventDefault();
              menu.trigger.focus({ preventScroll: true });
              setInteraction(null);
            }
          }}
          onRun={runBoxCommand}
        />
      )}
    </>
  );
}

function boxMenuItems(
  menu: BoxMenu,
  players: readonly MatchPlayer[],
  assignedPlayerId?: string,
  anchors?: readonly PlayerAnchor[],
): MenuItem<BoxCommand>[] {
  if (menu.choosingPlayer) {
    return [
      ...players.map((player) => ({
        label: player.name,
        command: { kind: "assign" as const, playerId: player.id },
      })),
      { label: "Back", command: { kind: "back" } },
    ];
  }
  const covered = menu.point ? undefined : "This box is covered by another detection";
  const assign: MenuItem<BoxCommand> = {
    label: "Assign to…",
    command: { kind: "choosePlayer" },
    disabledReason: covered,
  };
  const hide: MenuItem<BoxCommand> = {
    label: "Not a player: hide",
    command: { kind: "hide" },
    disabledReason: covered,
  };
  if (!assignedPlayerId) return [assign, hide];
  const hasAnchor = frameAnchorFor(menu, assignedPlayerId, anchors) !== undefined;
  return [
    assign,
    {
      label: "Unassign",
      command: { kind: "unassign", playerId: assignedPlayerId },
      disabledReason: hasAnchor ? undefined : "No anchor on this frame",
    },
    { label: "Move feet…", command: { kind: "move", playerId: assignedPlayerId } },
    hide,
  ];
}

function frameAnchorFor(
  menu: BoxMenu,
  playerId: string,
  anchors: readonly PlayerAnchor[] | undefined,
): PlayerAnchor | undefined {
  return anchors?.find((a) => a.frame === menu.trackingSnapshot.frame && a.player_id === playerId);
}

function detectionArea(det: FrameDetectionOut): number {
  return Math.max(1e-9, (det.x2 - det.x1) * (det.y2 - det.y1));
}

function pointInDetection(
  det: FrameDetectionOut,
  detections: readonly FrameDetectionOut[],
): Point | null {
  const center = { x: (det.x1 + det.x2) / 2, y: (det.y1 + det.y2) / 2 };
  if (findDetectionAtPoint(detections, center) === det) return center;

  const xs = intervalMidpoints(
    det.x1,
    det.x2,
    detections.flatMap((box) => [box.x1, box.x2]),
  );
  const ys = intervalMidpoints(
    det.y1,
    det.y2,
    detections.flatMap((box) => [box.y1, box.y2]),
  );
  for (const x of xs) {
    for (const y of ys) {
      const point = { x, y };
      if (findDetectionAtPoint(detections, point) === det) return point;
    }
  }
  return null;
}

function intervalMidpoints(min: number, max: number, edges: number[]): number[] {
  const stops = [
    min,
    ...edges.filter((edge) => min < edge && edge < max).toSorted((a, b) => a - b),
    max,
  ];
  return stops.slice(1).map((end, i) => (stops[i]! + end) / 2);
}

function fraction(element: Element, x: number, y: number): Point {
  const box = element.getBoundingClientRect();
  return {
    x: Math.min(1, Math.max(0, (x - box.left) / box.width)),
    y: Math.min(1, Math.max(0, (y - box.top) / box.height)),
  };
}
