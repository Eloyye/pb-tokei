import { type MouseEvent, type PointerEvent, type RefObject, useMemo, useState } from "react";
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
import { usePictureRect } from "./usePictureRect";

type BoxCommand =
  | { kind: "choosePlayer" | "back" }
  | { kind: "assign" | "unassign" | "move"; playerId: string };

type BoxInteraction =
  | {
      kind: "menu";
      source: PlayerTrackingFrameOut;
      detection: FrameDetectionOut;
      point: Point | null;
      trigger: HTMLElement;
      position: Point;
      choosingPlayer: boolean;
    }
  | {
      kind: "move";
      source: PlayerTrackingFrameOut;
      playerId: string;
      at: Point;
      pointerId: number | null;
    };

export interface MonitorLanding {
  /** Projected normalised image coordinates `[0, 1]^2` on the playhead frame. */
  at: Point;
  /** Hitter's Team colour, or null when the hitter is Unknown. */
  team: "a" | "b" | null;
}

/**
 * Interactive layer over the Monitor picture (shared by `Calibrate → Players` and `Annotate`).
 * Draws detected person boxes, foot dots, and Player labels (when `showPlayers` is true), plus
 * the selected Shot's projected landing ✕ in Annotate.
 *
 * Unified 1-click / 1-drag interaction:
 * - `Alt`+click (with a Shot selected) -> always sets the Shot's landing, even over a Player.
 * - Click inside a detected person box (with a Player selected) -> assigns (`kind = identity`).
 * - Drag any Player's foot dot -> saves a `kind = position` anchor directly.
 * - Click empty court when placing an undetected Player -> saves a `kind = position` anchor.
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
  onSetLanding,
  onSelectPlayer,
  onDeselectPlayer,
  onAssignDetection,
  onMovePlayer,
  anchors,
  onUnassignPlayer,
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
  /** Fired when a click or `Alt`+click on the Monitor sets the selected Shot's landing. */
  onSetLanding?: (imagePoint: Point) => void;
  onSelectPlayer: (playerId: string) => void;
  /** When set, clicking the already-selected Player dot without dragging deselects them. */
  onDeselectPlayer?: () => void;
  onAssignDetection: (playerId: string, point: Point, detection: FrameDetectionOut) => void;
  onMovePlayer: (playerId: string, point: Point) => void;
  anchors?: readonly PlayerAnchor[];
  onUnassignPlayer?: (frame: number, playerId: string) => void;
  onOpenBoxMenu?: () => void;
  onBackgroundClick?: () => void;
}) {
  const rect = usePictureRect(videoRef);
  const [drag, setDrag] = useState<{
    pointerId: number;
    playerId: string;
    from: Point;
    at: Point;
    moved: boolean;
    alreadySelected: boolean;
  } | null>(null);
  const [interaction, setInteraction] = useState<BoxInteraction | null>(null);
  // Kept: without it the compiler treats these Maps as mutable up to their last read and merges
  // the JSX below into one cache block, so every frame rebuilds all of it.
  const initials = useMemo(() => playerInitialsMap(players), [players]);
  const playerById = useMemo(() => new Map(players.map((p) => [p.id, p])), [players]);

  const activeInteraction =
    editable && showPlayers && interaction?.source === frameData ? interaction : null;
  if (interaction !== activeInteraction) setInteraction(activeInteraction);

  if (!rect) return null;

  const detections = showPlayers ? (frameData?.detections ?? []) : [];
  const trackedPlayers = showPlayers ? (frameData?.players ?? []) : [];
  const menu = activeInteraction?.kind === "menu" ? activeInteraction : null;
  const move = activeInteraction?.kind === "move" ? activeInteraction : null;
  const moving = move ?? drag;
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
      source: frameData,
      detection,
      point,
      trigger,
      position: click ?? { x: bounds.left, y: bounds.bottom },
      choosingPlayer: false,
    });
  };

  const menuItems: MenuItem<BoxCommand>[] = menu?.choosingPlayer
    ? [
        ...players.map((player) => ({
          label: player.name,
          command: { kind: "assign" as const, playerId: player.id },
        })),
        { label: "Back", command: { kind: "back" } },
      ]
    : menu
      ? [
          {
            label: "Assign to…",
            command: { kind: "choosePlayer" },
            disabledReason: menu.point ? undefined : "This box is covered by another detection",
          },
        ]
      : [];
  if (menu && !menu.choosingPlayer && assignedForMenu) {
    const playerId = assignedForMenu.id;
    menuItems.push(
      {
        label: "Unassign",
        command: { kind: "unassign", playerId },
        disabledReason:
          onUnassignPlayer &&
          anchors?.some((a) => a.frame === menu.source.frame && a.player_id === playerId)
            ? undefined
            : "No anchor on this frame",
      },
      {
        label: "Move feet…",
        command: { kind: "move", playerId },
      },
    );
  }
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

  const cancelDrag = (event: PointerEvent) => {
    if (moving?.pointerId !== event.pointerId) return;
    if (move) setInteraction(null);
    else setDrag(null);
  };

  return (
    <>
      <div
        className={`player-layer ${move ? "moving-feet" : allowEmptyPlacement ? "placing" : onSetLanding && landingMapped ? "landing-click" : ""}`}
        style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }}
        onPointerMove={(event) => {
          if (!moving || (moving.pointerId !== null && moving.pointerId !== event.pointerId))
            return;
          const at = fraction(event.currentTarget, event.clientX, event.clientY);
          if (move) setInteraction({ ...move, at });
          else if (drag && event.currentTarget.hasPointerCapture?.(event.pointerId)) {
            setDrag({ ...drag, at, moved: true });
          }
        }}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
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
          if (event.altKey && onSetLanding) {
            event.stopPropagation();
            onSetLanding(at);
            return;
          }
          if (showPlayers) {
            // Detection boxes only have a Player action when a Player is selected for binding;
            // otherwise clicks inside a box fall through to landing/background (foot dots handle
            // their own selection and dragging above).
            const hit = findDetectionAtPoint(detections, at);
            if (hit && editable && selectedPlayerId) {
              event.stopPropagation();
              onAssignDetection(selectedPlayerId, at, hit);
              return;
            }
            if (allowEmptyPlacement && selectedPlayerId) {
              event.stopPropagation();
              onMovePlayer(selectedPlayerId, at);
              return;
            }
          }
          if (onSetLanding) {
            event.stopPropagation();
            onSetLanding(at);
            return;
          }
          onBackgroundClick?.();
        }}
        onPointerUp={(event) => {
          if (moving?.pointerId !== event.pointerId || (move && event.button !== 0)) return;
          if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
          }
          if (move) {
            setInteraction(null);
            onMovePlayer(
              move.playerId,
              fraction(event.currentTarget, event.clientX, event.clientY),
            );
            return;
          }
          if (!drag) return;
          if (drag.moved && (drag.at.x !== drag.from.x || drag.at.y !== drag.from.y)) {
            onMovePlayer(drag.playerId, drag.at);
          } else if (drag.alreadySelected) {
            onDeselectPlayer?.();
          }
          setDrag(null);
        }}
        onPointerCancel={cancelDrag}
        onLostPointerCapture={cancelDrag}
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
                onBlur={move ? () => setInteraction(null) : undefined}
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
                        if (move && event.key === "Escape") {
                          event.preventDefault();
                          setInteraction(null);
                          return;
                        }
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
            viewBox="-9 -9 18 18"
            role="img"
            aria-label="Landing"
          >
            <g className="halo">
              <line x1={-6} y1={-6} x2={6} y2={6} />
              <line x1={-6} y1={6} x2={6} y2={-6} />
            </g>
            <g className="mark">
              <line x1={-6} y1={-6} x2={6} y2={6} />
              <line x1={-6} y1={6} x2={6} y2={-6} />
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
                if (event.button !== 0) return;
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
                setDrag({
                  pointerId: event.pointerId,
                  playerId: player.id,
                  from,
                  at: from,
                  moved: false,
                  alreadySelected: isSelected,
                });
              }}
            >
              <span>{label}</span>
            </button>
          );
        })}
        {move && <output className="player-move-hint">Click to place feet. Esc to cancel.</output>}
      </div>
      {menu && (
        <ContextMenu
          key={menu.choosingPlayer ? "choose-player" : "box-actions"}
          label={menu.choosingPlayer ? "Assign to" : "Player box actions"}
          position={menu.position}
          items={menuItems}
          onClose={() => setInteraction(null)}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === "Escape") {
              event.preventDefault();
              menu.trigger.focus({ preventScroll: true });
              setInteraction(null);
            }
          }}
          onRun={(command) => {
            if (command.kind === "choosePlayer" || command.kind === "back") {
              setInteraction({ ...menu, choosingPlayer: command.kind === "choosePlayer" });
              return;
            }
            menu.trigger.focus({ preventScroll: true });
            setInteraction(null);
            if (command.kind === "assign" && menu.point) {
              onAssignDetection(command.playerId, menu.point, menu.detection);
            }
            if (command.kind === "unassign")
              onUnassignPlayer?.(menu.source.frame, command.playerId);
            if (command.kind === "move") {
              const tracked = trackedPlayers.find((tp) => tp.player_id === command.playerId);
              const at =
                tracked?.image_x != null && tracked.image_y != null
                  ? { x: tracked.image_x, y: tracked.image_y }
                  : { x: menu.detection.foot_x, y: menu.detection.foot_y };
              setInteraction({
                kind: "move",
                source: menu.source,
                playerId: command.playerId,
                at,
                pointerId: null,
              });
            }
          }}
        />
      )}
    </>
  );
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
