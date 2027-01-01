import {
  type MouseEvent,
  type PointerEvent,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { BallEventOut, Game, PlaySegment, Rally, UnmappedRangeOut } from "../api/client";
import {
  moveRallyEdge,
  rallyEdgeBounds,
  type RallyEdge,
  type Selection,
  withRallyEdge,
} from "../lib/annotate";
import { formatScore, RALLY_STATUS_LABEL, type Roster, teamKey, teamOf } from "../lib/rallyLog";
import {
  type RuleIssue,
  ruleIssueTone,
  ruleIssueTooltip,
  timelineIssueMarkers,
} from "../lib/ruleChecks";
import { layoutShotLane, type ShotLaneItem } from "../lib/shotLayout";
import { clampFrame, formatTimecode } from "../lib/frames";
import { boundsOf, type GameEdge, gameEdgeBounds, moveGameEdge, withGameEdge } from "../lib/games";
import {
  describe,
  moveEdge,
  type PendingSegment,
  segmentEdgeBounds,
  VIEW_LABELS,
  VIEW_TAGS,
} from "../lib/segments";
import {
  centreOn,
  edgeSnapTargets,
  fitRange,
  type FrameRange,
  frameAt,
  fullView,
  panView,
  rulerTicks,
  snapEdgeFrame,
  type SnapTarget,
  type TimelineSpan,
  toPercent,
  type WheelAxisLock,
  wheelToView,
} from "../lib/timeline";
import { fitLabel, type LabelRoom, labelRoom, labelWidthRem } from "../lib/timelineLabel";
import type { OpenContextMenu } from "./contextMenuItems";
import { Icon } from "./icons";
import { Panel, PanelTitle } from "./Panel";

const TRACKS = [
  { id: "segments", label: "Segments", empty: "No Play Segments marked" },
  { id: "games", label: "Games", empty: "No Game has frames yet" },
  { id: "rallies", label: "Rallies", empty: "No Rallies yet" },
  { id: "shots", label: "Shots", empty: "No Shots yet" },
  { id: "ball", label: "Ball", empty: "" },
  { id: "issues", label: "Issues", empty: "" },
] as const;

const BALL_EVENT_LEGEND = [
  { kind: "contact", tag: "C", label: "Contact" },
  { kind: "bounce", tag: "B", label: "Bounce" },
  { kind: "net-crossing", tag: "N", label: "Net crossing" },
] as const;

const DRAG_THRESHOLD_PX = 3;
const MIDDLE_BUTTON = 1;
const MIDDLE_BUTTON_MASK = 4;

type EdgeTarget =
  | { kind: "segment"; start: number }
  | { kind: "rally"; game: number; rally: number }
  | { kind: "game"; game: number };

type EdgeSnapContext =
  | {
      kind: "segment";
      targets: SnapTarget[];
      bounds: { min: number; max: number } | null;
      segmentIndex: number;
    }
  | {
      kind: "rally" | "game";
      targets: SnapTarget[];
      bounds: { min: number; max: number } | null;
    };

interface EdgeDrag {
  kind: "edge";
  target: EdgeTarget;
  /** Replacing the list can change what the captured handle refers to. */
  source: readonly (Game | PlaySegment)[];
  edge: RallyEdge;
  frame: number;
  originX: number;
  originView: FrameRange;
  /** The un-snapped frame under the pointer, or null until the drag starts. */
  pointerFrame: number | null;
  /** Snap targets and legal bounds precomputed when the edge drag started. */
  snap: EdgeSnapContext;
  /** Whether ⌥/Alt is currently held to bypass snapping. */
  altKey: boolean;
  /** Visual frame of the snapped edge or playhead for the vertical guide line, or null. */
  snapGuide: number | null;
  /** Last frame sent to `onPreviewEdge`. */
  previewFrame: number | null;
  /** Last clamp reason sent to `onPreviewEdge`. */
  reason: string | null;
}

function clampBounds(
  bounds: { min: number; max: number } | null,
  maxFrame: number,
): { min: number; max: number } | null {
  if (!bounds) return null;
  const min = Math.max(0, bounds.min);
  const max = Math.min(maxFrame, bounds.max);
  return min <= max ? { min, max } : null;
}

function edgeSnapContext(
  target: EdgeTarget,
  edge: RallyEdge,
  segments: PlaySegment[] | null,
  games: readonly Game[] | undefined,
  playhead: number,
  totalFrames: number,
  separate: boolean,
): EdgeSnapContext | null {
  const maxFrame = Math.max(0, totalFrames - 1);
  const segmentSpans: TimelineSpan[] | undefined = segments?.map((s) => ({
    start: s.start_frame,
    end: s.end_frame,
  }));
  const rallySpans: TimelineSpan[] | undefined = games ? [] : undefined;
  let draggedRallyIndex = -1;
  if (games && rallySpans) {
    for (let gi = 0; gi < games.length; gi++) {
      const rallies = games[gi]!.rallies;
      for (let ri = 0; ri < rallies.length; ri++) {
        const rally = rallies[ri]!;
        if (rally.start_frame === null) continue;
        if (target.kind === "rally" && gi === target.game && ri === target.rally) {
          draggedRallyIndex = rallySpans.length;
        }
        rallySpans.push({ start: rally.start_frame, end: rally.end_frame });
      }
    }
  }
  // Games with bounds, by their position among them, so every edge can snap to Game edges.
  const boundedGames: TimelineSpan[] = [];
  let draggedGameIndex = -1;
  games?.forEach((game, gi) => {
    const bounds = boundsOf(game);
    if (!bounds) return;
    if (target.kind === "game" && gi === target.game) draggedGameIndex = boundedGames.length;
    boundedGames.push({ start: bounds.start_frame, end: bounds.end_frame });
  });
  const sources = {
    segments: segmentSpans,
    rallies: rallySpans,
    games: games ? boundedGames : undefined,
    playhead: totalFrames > 0 ? playhead : null,
  };

  if (target.kind === "segment") {
    if (!segments) return null;
    const segmentIndex = segments.findIndex((s) => s.start_frame === target.start);
    if (segmentIndex < 0) return null;
    return {
      kind: "segment",
      targets: edgeSnapTargets({ lane: "segment", index: segmentIndex, edge }, sources),
      bounds: clampBounds(segmentEdgeBounds(segments, target.start, edge), maxFrame),
      segmentIndex,
    };
  }

  if (target.kind === "game") {
    if (!games || draggedGameIndex < 0) return null;
    return {
      kind: "game",
      targets: edgeSnapTargets({ lane: "game", index: draggedGameIndex, edge }, sources),
      bounds: clampBounds(gameEdgeBounds(games, target.game, edge, separate), maxFrame),
    };
  }

  if (!games || draggedRallyIndex < 0) return null;
  return {
    kind: "rally",
    targets: edgeSnapTargets({ lane: "rally", index: draggedRallyIndex, edge }, sources),
    bounds: clampBounds(
      rallyEdgeBounds(
        games,
        { game: target.game, rally: target.rally, entry: null },
        edge,
        separate,
      ),
      maxFrame,
    ),
  };
}

interface PinDrag {
  game: number;
  rally: number;
  entry: number;
  from: number;
  frame: number;
  startX: number;
  moved: boolean;
}

type TimelineDrag = { pointerId: number; clientX: number } & (
  | { kind: "scrub"; frame: number | null }
  | { kind: "pan"; overview: boolean }
  | { kind: "selection"; clientY: number; moved: boolean }
  | EdgeDrag
  | ({ kind: "pin" } & PinDrag)
);

function preventMiddleDefault(event: MouseEvent<HTMLElement>) {
  if (event.button === MIDDLE_BUTTON) event.preventDefault();
}

/** Rally Log content and the actions available for its tracks. */
export interface TimelineRallies {
  games: readonly Game[];
  /**
   * Each Game's own Roster when every Game is a separate Match of a Franchise Match (ADR 0037).
   * Their Rallies can't move from one Game to another.
   */
  rosters?: readonly Roster[];
  selection: Selection;
  roster: Roster;
  issues?: readonly RuleIssue[];
  onSelectRally: (game: number, rally: number, mode?: "edge-drag") => void;
  onMoveRallyEdge?: (game: number, rally: number, edge: RallyEdge, frame: number) => void;
  /** Makes a Game the active Game. */
  onSelectGame?: (game: number) => void;
  /** Commits a Games lane edge drag (ADR 0017). */
  onMoveGameEdge?: (game: number, edge: GameEdge, frame: number) => void;
  onSelectEntry: (game: number, rally: number, entry: number) => void;
  onMoveContact?: (game: number, rally: number, entry: number, frame: number) => void;
  onSelectIssue?: (issue: RuleIssue) => void;
  /** Fits the view to the selected Rally (or the whole video without one). */
  onFitRally?: () => void;
}

/**
 * The Timeline: an overview of the whole video, a ruler with the playhead, and one lane per
 * track. Left dragging on the ruler or lanes scrubs, and middle dragging pans the view.
 */
export function Timeline({
  view,
  onViewChange,
  onPanningChange,
  frame,
  totalFrames,
  playing,
  onSeek,
  onZoom,
  focused,
  segments,
  otherSegments = [],
  selectedSegment,
  onSelectSegment,
  onContextMenu,
  unmappedRanges,
  pending,
  onMoveEdge,
  onPreviewEdge,
  rallyLog,
  ballEvents,
  ballEventsModel,
  ballEventsFrom,
}: {
  view: FrameRange;
  onViewChange: (view: FrameRange) => void;
  onPanningChange?: (panning: boolean) => void;
  frame: number;
  totalFrames: number;
  playing: boolean;
  onSeek: (frame: number) => void;
  onZoom: (direction: "in" | "out") => void;
  focused: boolean;
  /** The Match's Play Segments in frame order; null until loaded. */
  segments: PlaySegment[] | null;
  /** The Play Segments of the Franchise Match's other Games, which are edited from those Games. */
  otherSegments?: readonly { game: number; segment: PlaySegment; goTo: number }[];
  selectedSegment?: PlaySegment | null;
  onSelectSegment?: (segment: PlaySegment | null) => void;
  onContextMenu?: OpenContextMenu;
  /** Stretches inside Play Segments where Camera Motion failed registration. */
  unmappedRanges?: readonly UnmappedRangeOut[];
  /** A segment begun and not yet ended: drawn from its start to the playhead. */
  pending: PendingSegment | null;
  onMoveEdge: (segmentStart: number, edge: RallyEdge, frame: number) => void;
  /** Shows the pointer frame in the Monitor and any Rally clamp reason in the status bar. */
  onPreviewEdge: (frame: number | null, reason: string | null) => void;
  /** The Rally Log's Rallies and Shots. */
  rallyLog?: TimelineRallies;
  /** Detected ball contacts, bounces, and net crossings across tracked Main View segments. */
  ballEvents?: readonly BallEventOut[];
  ballEventsModel?: string | null;
  /** How many Play Segments' contacts and bounces are learned, and how many follow the rules. */
  ballEventsFrom?: { learned: number; rules: number };
}) {
  const whole = fullView(totalFrames);
  const ticks = rulerTicks(view);
  const hasVideo = totalFrames > 0;
  const games = rallyLog?.games;
  const separateGames = rallyLog?.rosters !== undefined;
  const rallyEdgeSource = rallyLog?.onMoveRallyEdge ? games : undefined;
  const gameEdgeSource = rallyLog?.onMoveGameEdge ? games : undefined;
  const canMoveContact = Boolean(rallyLog?.onMoveContact);
  const showBallEvents = Boolean(ballEvents && ballEvents.length > 0);
  const eventSource = ballEventsFrom ? describeEventSource(ballEventsFrom) : null;
  const showIssues = rallyLog?.issues !== undefined;

  const bodyRef = useRef<HTMLDivElement>(null);
  const rulerRef = useRef<HTMLDivElement>(null);
  const wheelLock = useRef<WheelAxisLock | undefined>(undefined);
  const queuedView = useRef<{ from: FrameRange; to: FrameRange } | null>(null);
  const activeDrag = useRef<TimelineDrag | null>(null);
  const [edgePreview, setEdgePreview] = useState<EdgeDrag>();
  const [pinPreview, setPinPreview] = useState<PinDrag>();
  const [shotsLane, setShotsLane] = useState<HTMLDivElement | null>(null);
  // Every lane is as wide as the Shots lane; 0 until it is laid out.
  const laneRem = useWidthRem(shotsLane);
  const labelLaneRem = laneRem > 0 ? laneRem : null;
  const edgeTarget = edgePreview?.target;
  const shownSegments =
    segments && edgePreview && edgeTarget?.kind === "segment"
      ? moveEdge(segments, null, edgeTarget.start, edgePreview.edge, edgePreview.frame).segments
      : segments;

  // Several drag or wheel events can arrive before React commits the view.
  const currentView = () => {
    const queued = queuedView.current;
    return queued?.from === view ? queued.to : view;
  };

  const queueViewChange = (next: FrameRange) => {
    const previous = currentView();
    if (next.start === previous.start && next.end === previous.end) return false;
    queuedView.current = { from: view, to: next };
    onViewChange(next);
    return true;
  };

  const applyDrag = (
    clientX: number,
    nextView: FrameRange,
    rect: DOMRect,
    fromWheel = false,
    altKey?: boolean,
  ) => {
    const drag = activeDrag.current;
    if (!drag || drag.kind === "pan" || drag.kind === "selection" || rect.width <= 0) return;
    const fraction = (clientX - rect.left) / rect.width;
    const rawFrame = nextView.start + fraction * (nextView.end - nextView.start);
    const target = clampFrame(frameAt(nextView, fraction), totalFrames);
    if (drag.kind === "edge") {
      const nextAltKey = altKey ?? drag.altKey;
      activeDrag.current = { ...drag, clientX, altKey: nextAltKey };
      const starting = drag.pointerFrame === null;
      if (
        starting &&
        Math.abs(clientX - drag.originX) < DRAG_THRESHOLD_PX &&
        nextView === drag.originView
      )
        return;

      const span = nextView.end - nextView.start;
      const pixelsPerFrame = span > 0 ? rect.width / span : 0;
      const snapped = snapEdgeFrame(rawFrame, drag.snap.targets, pixelsPerFrame, {
        disabled: nextAltKey,
        fallbackFrame: target,
        bounds: drag.snap.bounds,
      });

      let reached = snapped.frame;
      let reason: string | null = null;
      if (drag.target.kind === "rally") {
        if (!rallyLog) return;
        const { game, rally } = drag.target;
        const result = moveRallyEdge(
          rallyLog.games,
          { game, rally, entry: null },
          drag.edge,
          snapped.frame,
          separateGames,
        );
        if (result.frame === null) return;
        reached = result.frame;
        reason = result.reason;
        if (starting && (game !== rallyLog.selection.game || rally !== rallyLog.selection.rally)) {
          rallyLog.onSelectRally(game, rally, "edge-drag");
        }
      } else if (drag.target.kind === "game") {
        if (!rallyLog) return;
        const result = moveGameEdge(
          rallyLog.games,
          drag.target.game,
          drag.edge,
          snapped.frame,
          separateGames,
        );
        if (result.frame === null) return;
        reached = result.frame;
        reason = result.reason;
      } else if (drag.snap.kind === "segment" && segments) {
        const moved = moveEdge(segments, null, drag.target.start, drag.edge, snapped.frame);
        const seg = moved.segments[drag.snap.segmentIndex];
        if (seg) reached = drag.edge === "start" ? seg.start_frame : seg.end_frame;
      }

      const snapGuide =
        snapped.guideFrame !== null && reached === snapped.frame ? snapped.guideFrame : null;
      const previewFrame = snapGuide !== null ? reached : target;
      const unchanged =
        !starting &&
        target === drag.pointerFrame &&
        reached === drag.frame &&
        snapGuide === drag.snapGuide &&
        reason === drag.reason &&
        previewFrame === drag.previewFrame;
      if (unchanged) return;

      const next: TimelineDrag = {
        ...drag,
        clientX,
        altKey: nextAltKey,
        frame: reached,
        pointerFrame: target,
        snapGuide,
        previewFrame,
        reason,
      };
      activeDrag.current = next;
      if (starting || reached !== drag.frame || snapGuide !== drag.snapGuide) setEdgePreview(next);
      onPreviewEdge(previewFrame, reason);
      return;
    }

    if (drag.kind === "pin") {
      const moved =
        drag.moved ||
        Math.abs(clientX - drag.startX) >= DRAG_THRESHOLD_PX ||
        (fromWheel && target !== drag.from);
      if (!moved) {
        activeDrag.current = { ...drag, clientX };
        return;
      }
      const next = { ...drag, clientX, frame: target, moved: true };
      activeDrag.current = next;
      if (target !== drag.frame || !drag.moved) setPinPreview(next);
      return;
    }

    const next = { ...drag, clientX, frame: target };
    activeDrag.current = next;
    if (target !== drag.frame || (playing && target !== frame)) {
      // Playback can advance while the scrub still points to the same frame.
      onSeek(target);
    }
  };

  const moveDrag = (event: PointerEvent<HTMLElement>) => {
    const drag = activeDrag.current;
    if (drag?.pointerId !== event.pointerId) return;
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    if (drag.kind === "pan") {
      // With another mouse button held, a middle release arrives as a pointermove.
      if (!(event.buttons & MIDDLE_BUTTON_MASK)) {
        finishDrag(event);
        event.currentTarget.releasePointerCapture(event.pointerId);
        return;
      }
      const deltaX = event.clientX - drag.clientX;
      if (deltaX === 0) return;
      drag.clientX = event.clientX;
      const surface = drag.overview ? event.currentTarget : rulerRef.current;
      const width = surface?.getBoundingClientRect().width ?? 0;
      if (width <= 0) return;
      const previous = currentView();
      // The lanes move with the cursor. The Overview moves the window over the full video.
      const framesAcross = drag.overview ? whole.end : previous.end - previous.start;
      const viewDeltaX = drag.overview ? deltaX : -deltaX;
      queueViewChange(panView(previous, (viewDeltaX / width) * framesAcross, totalFrames));
      return;
    }
    if (drag.kind === "selection") {
      // React Compiler 1.0 skips Timeline when this uses logical assignment.
      if (!drag.moved) drag.moved = movedFromPress(drag, event);
      return;
    }
    const rect = rulerRef.current?.getBoundingClientRect();
    if (rect) applyDrag(event.clientX, currentView(), rect, false, event.altKey);
  };

  const startPinDrag = (
    event: PointerEvent<HTMLElement>,
    pin: Omit<PinDrag, "startX" | "moved">,
  ) => {
    if (event.button !== 0 || event.ctrlKey || activeDrag.current) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    activeDrag.current = {
      kind: "pin",
      pointerId: event.pointerId,
      clientX: event.clientX,
      startX: event.clientX,
      moved: false,
      ...pin,
    };
  };

  const clearEdgePreview = (drag: EdgeDrag) => {
    setEdgePreview(undefined);
    if (drag.pointerFrame !== null) onPreviewEdge(null, null);
  };

  const finishDrag = (event: PointerEvent<HTMLElement>, commit = false) => {
    const drag = activeDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    activeDrag.current = null;
    if (drag.kind === "pan") {
      onPanningChange?.(false);
      return;
    }
    if (drag.kind === "edge") {
      clearEdgePreview(drag);
      if (!commit) return;
      if (drag.target.kind === "segment") {
        onMoveEdge(drag.target.start, drag.edge, drag.frame);
      } else if (drag.target.kind === "game") {
        if (drag.pointerFrame === null) rallyLog?.onSelectGame?.(drag.target.game);
        else rallyLog?.onMoveGameEdge?.(drag.target.game, drag.edge, drag.frame);
      } else if (drag.pointerFrame === null) {
        rallyLog?.onSelectRally(drag.target.game, drag.target.rally);
      } else {
        rallyLog?.onMoveRallyEdge?.(drag.target.game, drag.target.rally, drag.edge, drag.frame);
      }
    }
    if (drag.kind === "pin") {
      setPinPreview(undefined);
      if (!commit) return;
      if (drag.moved) {
        if (drag.frame !== drag.from) {
          rallyLog?.onMoveContact?.(drag.game, drag.rally, drag.entry, drag.frame);
        }
      } else {
        rallyLog?.onSelectEntry(drag.game, drag.rally, drag.entry);
      }
    }
  };

  const startPan = (event: PointerEvent<HTMLElement>, overview = false) => {
    if (event.button !== MIDDLE_BUTTON) return;
    event.preventDefault();
    event.stopPropagation();
    if (!hasVideo || activeDrag.current) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    activeDrag.current = {
      kind: "pan",
      pointerId: event.pointerId,
      clientX: event.clientX,
      overview,
    };
    onPanningChange?.(true);
  };

  const startScrub = (event: PointerEvent<HTMLElement>, selected: PlaySegment | null = null) => {
    if (event.button !== 0 || event.ctrlKey || activeDrag.current) return;
    onSelectSegment?.(selected);
    if (!hasVideo) return;
    const rect = rulerRef.current?.getBoundingClientRect();
    if (!rect) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    activeDrag.current = {
      kind: "scrub",
      pointerId: event.pointerId,
      clientX: event.clientX,
      frame: null,
    };
    applyDrag(event.clientX, currentView(), rect);
  };
  const dragHandlers = {
    onPointerMove: moveDrag,
    onPointerUp: finishDrag,
    onPointerCancel: finishDrag,
    onLostPointerCapture: finishDrag,
  };
  const selectOnly = (select: () => void) => ({
    ...dragHandlers,
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      event.stopPropagation();
      if (event.button !== 0 || event.ctrlKey || activeDrag.current) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      activeDrag.current = {
        kind: "selection",
        pointerId: event.pointerId,
        clientX: event.clientX,
        clientY: event.clientY,
        moved: false,
      };
    },
    onPointerUp: (event: PointerEvent<HTMLElement>) => {
      const drag = activeDrag.current;
      if (drag?.kind !== "selection" || drag.pointerId !== event.pointerId) return;
      finishDrag(event);
      if (!drag.moved && !movedFromPress(drag, event)) select();
    },
    onClick: (event: MouseEvent<HTMLElement>) => {
      if (event.detail === 0) select();
    },
  });
  const scrubHandlers = { ...dragHandlers, onPointerDown: startScrub };
  const surfaceHandlers = { ...scrubHandlers, onPointerDownCapture: startPan };
  const openLaneMenu = (event: MouseEvent<HTMLElement>) => {
    // Issue markers keep their own click behavior and aren't empty space.
    if (event.target instanceof Element && event.target.closest("button")) return;
    const gamesLane = event.currentTarget.classList.contains("games");
    onContextMenu?.(event, gamesLane ? { kind: "games" } : { kind: "lane" });
  };

  const edgeHandle = (target: EdgeTarget, edge: RallyEdge, edgeFrame: number) =>
    hasVideo && (
      <span
        key={edge}
        className={`seg-handle ${edge}`}
        aria-hidden
        onPointerDown={(event) => {
          const source =
            target.kind === "segment"
              ? segments
              : target.kind === "game"
                ? gameEdgeSource
                : rallyEdgeSource;
          if (!source || event.button !== 0 || event.ctrlKey || activeDrag.current) return;
          const snap = edgeSnapContext(
            target,
            edge,
            segments,
            games,
            frame,
            totalFrames,
            separateGames,
          );
          if (!snap) return;
          event.stopPropagation();
          event.currentTarget.setPointerCapture(event.pointerId);
          activeDrag.current = {
            kind: "edge",
            target,
            source,
            edge,
            frame: edgeFrame,
            pointerId: event.pointerId,
            clientX: event.clientX,
            originX: event.clientX,
            originView: currentView(),
            pointerFrame: null,
            snap,
            altKey: event.altKey,
            snapGuide: null,
            previewFrame: null,
            reason: null,
          };
        }}
        onPointerMove={moveDrag}
        onPointerUp={(event) => finishDrag(event, true)}
        onPointerCancel={finishDrag}
        onLostPointerCapture={finishDrag}
        onClick={(event) => event.stopPropagation()}
      />
    );

  const onWheel = useEffectEvent((event: WheelEvent, pageHeight: number) => {
    event.preventDefault();
    const rect = rulerRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;

    const { clientX } = event;
    const target = event.target instanceof Element ? event.target : null;
    const overview = Boolean(target?.closest(".overview"));
    const overHeader = target?.closest(".track-head, .timeline-timecode");
    const previous = currentView();
    const pointerFraction =
      overHeader || clientX < rect.left
        ? undefined
        : Math.min(1, (clientX - rect.left) / rect.width);
    const { view: next, lock } = wheelToView(
      previous,
      event,
      {
        laneWidth: rect.width,
        pageHeight,
        pointerFraction,
        playing,
        frame,
        totalFrames,
        overview,
      },
      wheelLock.current,
    );
    wheelLock.current = lock;
    if (!queueViewChange(next)) return;
    const drag = activeDrag.current;
    if (drag) applyDrag(drag.clientX, next, rect, true, event.altKey);
  });

  useEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const listener = (event: WheelEvent) => onWheel(event, body.clientHeight);
    body.addEventListener("wheel", listener, { passive: false });
    return () => body.removeEventListener("wheel", listener);
  }, []);

  const onAltKey = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== "Alt") return;
    const drag = activeDrag.current;
    if (drag?.kind !== "edge") return;
    const altKey = event.type === "keydown";
    if (drag.altKey === altKey) return;
    const rect = rulerRef.current?.getBoundingClientRect();
    if (rect) applyDrag(drag.clientX, currentView(), rect, false, altKey);
  });

  useEffect(() => {
    const listener = (event: KeyboardEvent) => onAltKey(event);
    window.addEventListener("keydown", listener);
    window.addEventListener("keyup", listener);
    return () => {
      window.removeEventListener("keydown", listener);
      window.removeEventListener("keyup", listener);
    };
  }, []);

  const syncDrag = useEffectEvent(
    (
      nextView: FrameRange,
      currentRallyEdgeSource: readonly Game[] | undefined,
      currentGameEdgeSource: readonly Game[] | undefined,
      currentSegments: PlaySegment[] | null,
      contactIsEditable: boolean,
    ) => {
      const drag = activeDrag.current;
      // Switching to Calibrate can revoke Shot editing while a contact is being dragged.
      if (drag?.kind === "pin" && !contactIsEditable) {
        activeDrag.current = null;
        setPinPreview(undefined);
      }
      if (drag?.kind !== "edge") return;
      const source =
        drag.target.kind === "segment"
          ? currentSegments
          : drag.target.kind === "game"
            ? currentGameEdgeSource
            : currentRallyEdgeSource;
      if (drag.source !== source) {
        activeDrag.current = null;
        clearEdgePreview(drag);
        return;
      }
      // Toolbar and keyboard zooms change the view without going through the wheel handler.
      const rect = rulerRef.current?.getBoundingClientRect();
      if (rect) applyDrag(drag.clientX, nextView, rect);
    },
  );
  useLayoutEffect(
    () => syncDrag(view, rallyEdgeSource, gameEdgeSource, segments, canMoveContact),
    [view, rallyEdgeSource, gameEdgeSource, segments, canMoveContact],
  );

  const snapGuide =
    edgePreview &&
    edgePreview.snapGuide !== null &&
    edgePreview.snapGuide >= view.start &&
    edgePreview.snapGuide <= view.end
      ? edgePreview.snapGuide
      : null;

  return (
    <Panel
      id="timeline"
      focused={focused}
      className="area-timeline"
      tabs={<PanelTitle>Timeline</PanelTitle>}
      tools={
        <>
          <button
            type="button"
            className="icon-button"
            onClick={() => onZoom("out")}
            title="Zoom out (- or scroll down)"
            aria-label="Zoom out"
          >
            <Icon name="minus" />
          </button>
          <button
            type="button"
            className="icon-button"
            onClick={() => onZoom("in")}
            title="Zoom in (= or scroll up)"
            aria-label="Zoom in"
          >
            <Icon name="plus" />
          </button>
          {rallyLog?.onFitRally && (
            <button
              type="button"
              className="icon-button"
              title="Fit the selected Rally (8% padding)"
              onClick={rallyLog.onFitRally}
            >
              Fit Rally
            </button>
          )}
          <button type="button" className="icon-button" onClick={() => onViewChange(whole)}>
            Fit video
          </button>
        </>
      }
    >
      <div
        ref={bodyRef}
        className={`timeline-body${showBallEvents ? " with-ball" : ""}${showIssues ? " with-issues" : ""}`}
        onMouseDownCapture={preventMiddleDefault}
        onAuxClickCapture={preventMiddleDefault}
      >
        <div className="timeline-timecode">{formatTimecode(frame)}</div>
        <div
          className="overview"
          onPointerDownCapture={(event) => startPan(event, true)}
          {...dragHandlers}
        >
          <div
            className="overview-window"
            style={{
              left: `${toPercent(whole, view.start)}%`,
              width: `${((view.end - view.start) / whole.end) * 100}%`,
            }}
          />
          {rallyLog?.games.flatMap((game, gi) =>
            game.rallies.map((original, ri) => {
              const rally = rallyWithPreview(original, gi, ri, edgePreview);
              if (rally.start_frame === null) return null;
              const end = rallyEnd(rally);
              const team = teamKey(rosterAt(rallyLog, gi), rally.serving_team_id.value);
              return (
                <div
                  key={`ov-${game.number}-${rally.number}`}
                  className={`ov-block ${team ? `team-${team}` : ""}`}
                  style={{
                    left: `${(rally.start_frame / whole.end) * 100}%`,
                    width: `${((end + 1 - rally.start_frame) / whole.end) * 100}%`,
                  }}
                />
              );
            }),
          )}
          {hasVideo && (
            <div className="overview-playhead" style={{ left: `${(frame / whole.end) * 100}%` }} />
          )}
          <button
            type="button"
            aria-label="Centre the Timeline view here"
            style={{ position: "absolute", inset: 0, opacity: 0, cursor: "pointer" }}
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              const fraction = (event.clientX - rect.left) / rect.width;
              onViewChange(centreOn(view, fraction * whole.end, totalFrames));
            }}
          />
        </div>
        <div ref={rulerRef} className="ruler" title="Drag to scrub" {...surfaceHandlers}>
          {ticks.frames.map((f) => (
            <div key={f} className="tick" style={{ left: `${toPercent(view, f)}%` }}>
              <span>{formatTimecode(f)}</span>
            </div>
          ))}
          {ticks.step > 1 &&
            ticks.frames.map((f) => (
              <div
                key={`m${f}`}
                className="tick minor"
                style={{ left: `${toPercent(view, f + ticks.step / 2)}%` }}
              />
            ))}
        </div>
        {TRACKS.filter(
          ({ id }) => (showBallEvents || id !== "ball") && (showIssues || id !== "issues"),
        ).map((track, i) => (
          <div key={track.id} style={{ display: "contents" }}>
            <div className="track-head" style={{ gridRow: i + 3 }}>
              {track.label}
              {track.id === "segments" && (
                <span className="seg-legend">
                  {(["main", "sideline"] as const).map((cameraView) => (
                    <span
                      key={cameraView}
                      className={`seg-swatch ${cameraView}`}
                      title={VIEW_LABELS[cameraView]}
                    >
                      {VIEW_TAGS[cameraView][0]}
                    </span>
                  ))}
                </span>
              )}
              {track.id === "ball" && (
                <span className="ball-legend">
                  {BALL_EVENT_LEGEND.map((item) => (
                    <span key={item.kind} className={`ball-swatch ${item.kind}`} title={item.label}>
                      {item.tag}
                    </span>
                  ))}
                </span>
              )}
            </div>
            <div
              ref={track.id === "shots" ? setShotsLane : undefined}
              className={`lane ${track.id}`}
              style={{ gridRow: i + 3 }}
              title="Drag to scrub"
              {...surfaceHandlers}
              onContextMenu={openLaneMenu}
            >
              {track.id === "segments" &&
                otherSegments.map(({ game, segment, goTo }) => (
                  <button
                    key={`other-${game}-${segment.start_frame}`}
                    type="button"
                    className={`seg ${segment.camera_view} other`}
                    aria-label={`Game ${game}: ${describe(segment)}`}
                    title={`Game ${game}: ${describe(segment)}. Click to go there`}
                    style={{
                      left: `${toPercent(view, segment.start_frame)}%`,
                      width: `${toPercent(view, segment.end_frame + 1) - toPercent(view, segment.start_frame)}%`,
                    }}
                    {...selectOnly(() => onSeek(goTo))}
                  />
                ))}
              {track.id === "segments" && shownSegments?.length ? (
                // Keyed by position, which an edge drag never changes (segments can't pass each
                // other), so the dragged handle keeps its pointer capture.
                shownSegments.map((segment, index) => {
                  const original = segments![index]!;
                  const on = original === selectedSegment;
                  return (
                    <button
                      key={index}
                      type="button"
                      aria-pressed={on}
                      aria-label={describe(segment)}
                      className={`seg ${segment.camera_view} ${hasVideo ? "editable" : ""} ${on ? "on" : ""}`}
                      style={{
                        left: `${toPercent(view, segment.start_frame)}%`,
                        width: `${toPercent(view, segment.end_frame + 1) - toPercent(view, segment.start_frame)}%`,
                      }}
                      title={describe(segment)}
                      {...scrubHandlers}
                      onPointerDown={(event) => {
                        event.stopPropagation();
                        startScrub(event, original);
                      }}
                      onClick={(event) => {
                        if (event.detail === 0) onSelectSegment?.(original);
                      }}
                      onContextMenu={(event) =>
                        onContextMenu?.(event, { kind: "segment", segment: original })
                      }
                    >
                      <BarLabel
                        forms={[VIEW_TAGS[segment.camera_view]]}
                        room={labelRoom(
                          view,
                          segment.start_frame,
                          segment.end_frame + 1,
                          labelLaneRem,
                        )}
                      />
                      {(["start", "end"] as const).map((edge) =>
                        edgeHandle(
                          { kind: "segment", start: original.start_frame },
                          edge,
                          edge === "start" ? segment.start_frame : segment.end_frame,
                        ),
                      )}
                    </button>
                  );
                })
              ) : track.id === "games" && rallyLog?.games.some(boundsOf) ? (
                gameSpans(
                  rallyLog,
                  view,
                  labelLaneRem,
                  edgePreview,
                  edgeHandle,
                  selectOnly,
                  onContextMenu,
                )
              ) : track.id === "rallies" && rallyLog && hasFramedRallies(rallyLog.games) ? (
                rallyClips(
                  rallyLog,
                  view,
                  labelLaneRem,
                  edgePreview,
                  edgeHandle,
                  selectOnly,
                  onContextMenu,
                )
              ) : track.id === "shots" && rallyLog && hasShots(rallyLog.games) ? (
                <ShotMarks
                  rallyLog={rallyLog}
                  view={view}
                  laneRem={laneRem}
                  preview={pinPreview}
                  onPinDown={startPinDrag}
                  onMove={moveDrag}
                  onUp={finishDrag}
                  onFit={(start, end) => onViewChange(fitRange(start, end, totalFrames))}
                  selectOnly={selectOnly}
                  onContextMenu={onContextMenu}
                />
              ) : (
                track.empty &&
                !(track.id === "segments" && otherSegments.length > 0) && (
                  <span className="lane-empty">{track.empty}</span>
                )
              )}
              {track.id === "segments" && pending && (
                <div
                  className={`seg pending ${pending.camera_view}`}
                  style={{
                    left: `${toPercent(view, Math.min(pending.start, frame))}%`,
                    width: `${toPercent(view, Math.max(pending.start, frame) + 1) - toPercent(view, Math.min(pending.start, frame))}%`,
                  }}
                />
              )}
              {track.id === "segments" &&
                unmappedRanges?.map((range) => (
                  <button
                    key={`seg-unmapped:${range.start_frame}-${range.end_frame}`}
                    type="button"
                    className="seg-unmapped"
                    style={{
                      left: `${toPercent(view, range.start_frame)}%`,
                      width: `${toPercent(view, range.end_frame + 1) - toPercent(view, range.start_frame)}%`,
                    }}
                    title={`Unmapped frames ${range.start_frame}–${range.end_frame}: click to seek and re-anchor`}
                    aria-label={`Unmapped frames ${range.start_frame} to ${range.end_frame}`}
                    {...selectOnly(() => onSeek(range.start_frame))}
                  />
                ))}
              {track.id === "ball" && ballEventsModel && (
                <span
                  className="ball-events-model mono"
                  title={`Ball events from ${ballEventsModel}${eventSource ? `. ${eventSource.title}` : ""}`}
                >
                  {ballEventsModel}
                  {eventSource && ` · ${eventSource.label}`}
                </span>
              )}
              {track.id === "ball" && ballEvents && ballEvents.length > 0 && (
                <BallEventMarks
                  events={ballEvents}
                  model={ballEventsModel}
                  view={view}
                  roster={rallyLog?.roster}
                  onSeek={onSeek}
                  selectOnly={selectOnly}
                />
              )}
              {track.id === "issues" && rallyLog && <IssueMarks rallyLog={rallyLog} view={view} />}
            </div>
          </div>
        ))}
        <div className="track-head" style={{ gridRow: -2 }} />
        <div
          className="timeline-fill"
          style={{ gridRow: -2 }}
          title="Drag to scrub"
          {...surfaceHandlers}
          onContextMenu={openLaneMenu}
        />
        <div className="playhead-layer" aria-hidden>
          {hasVideo && <div className="playhead" style={{ left: `${toPercent(view, frame)}%` }} />}
          {snapGuide !== null && (
            <div className="snap-guide" style={{ left: `${toPercent(view, snapGuide)}%` }} />
          )}
        </div>
      </div>
    </Panel>
  );
}

function movedFromPress(
  drag: Extract<TimelineDrag, { kind: "selection" }>,
  event: PointerEvent<HTMLElement>,
) {
  return (
    Math.hypot(event.clientX - drag.clientX, event.clientY - drag.clientY) >= DRAG_THRESHOLD_PX
  );
}

type SelectOnly = (select: () => void) => React.HTMLAttributes<HTMLElement>;

/** Where a Rally's clip ends: its end frame, or while open its last Shot (or start). */
function rallyEnd(rally: Game["rallies"][number]): number {
  if (rally.end_frame !== null) return rally.end_frame;
  const frames = rally.entries.flatMap((e) =>
    e.type === "shot" && e.contact_frame.value !== null ? [e.contact_frame.value] : [],
  );
  return Math.max(rally.start_frame ?? 0, ...frames) + 30;
}

function hasFramedRallies(games: readonly Game[]): boolean {
  return games.some((g) => g.rallies.some((r) => r.start_frame !== null));
}

function hasShots(games: readonly Game[]): boolean {
  return games.some((g) => g.rallies.some((r) => r.entries.length > 0));
}

function rallyWithPreview(
  rally: Rally,
  game: number,
  index: number,
  preview: EdgeDrag | undefined,
): Rally {
  const target = preview?.target;
  return preview && target?.kind === "rally" && target.game === game && target.rally === index
    ? withRallyEdge(rally, preview.edge, preview.frame)
    : rally;
}

function gameWithPreview(game: Game, index: number, preview: EdgeDrag | undefined): Game {
  const target = preview?.target;
  return preview && target?.kind === "game" && target.game === index
    ? withGameEdge(game, preview.edge, preview.frame)
    : game;
}

const rosterAt = ({ roster, rosters }: TimelineRallies, game: number) => rosters?.[game] ?? roster;

/** The Games lane: each Game with bounds as a span labelled "Game N", with draggable edges. */
function gameSpans(
  rallyLog: TimelineRallies,
  view: FrameRange,
  laneRem: number | null,
  preview: EdgeDrag | undefined,
  edgeHandle: (target: EdgeTarget, edge: RallyEdge, frame: number) => React.ReactNode,
  selectOnly: SelectOnly,
  onContextMenu?: OpenContextMenu,
) {
  const { games, selection } = rallyLog;
  return games.map((original, gi) => {
    const game = gameWithPreview(original, gi, preview);
    const bounds = boundsOf(game);
    if (!bounds) return null;
    const on = gi === selection.game;
    const target = { kind: "game", game: gi } as const;
    const select = () => rallyLog.onSelectGame?.(gi);
    const { number } = game;
    const label = `Game ${number}: frames ${bounds.start_frame}–${bounds.end_frame}`;
    const forms = [`Game ${number}`, `G${number}`];
    const room = labelRoom(view, bounds.start_frame, bounds.end_frame + 1, laneRem);
    return (
      <button
        // Keyed by position, which an edge drag never changes (Games can't pass each other).
        key={`game-${gi}`}
        type="button"
        aria-pressed={on}
        aria-label={label}
        className={`game-span ${on ? "on" : ""}`}
        style={{
          left: `${toPercent(view, bounds.start_frame)}%`,
          width: `${toPercent(view, bounds.end_frame + 1) - toPercent(view, bounds.start_frame)}%`,
        }}
        title={
          rallyLog.onMoveGameEdge
            ? `${label} (drag an edge to move it; right-click for more)`
            : label
        }
        {...(rallyLog.onMoveGameEdge
          ? {
              onPointerDown: (event: PointerEvent<HTMLElement>) => event.stopPropagation(),
              onClick: select,
            }
          : selectOnly(select))}
        onContextMenu={(event) => onContextMenu?.(event, target)}
      >
        <BarLabel forms={forms} room={room} />
        {rallyLog.onMoveGameEdge && (
          <>
            {edgeHandle(target, "start", bounds.start_frame)}
            {edgeHandle(target, "end", bounds.end_frame)}
          </>
        )}
      </button>
    );
  });
}

/**
 * A bar's label in the longest of `forms` that fits the bar's part in view, or nothing when none
 * fits. It starts at the view's left edge when the bar starts left of the view. `full` replaces
 * the text of the longest form.
 */
export function BarLabel({
  forms,
  room,
  full,
}: {
  forms: readonly string[];
  room: LabelRoom | null;
  full?: React.ReactNode;
}) {
  const form = fitLabel(forms, room?.widthRem ?? null);
  if (form < 0) return null;
  return (
    <span
      className="clip-label"
      style={room && room.offsetRem > 0 ? { marginLeft: `${room.offsetRem}rem` } : undefined}
    >
      {form === 0 && full ? full : forms[form]}
    </span>
  );
}

function rallyClips(
  rallyLog: TimelineRallies,
  view: FrameRange,
  laneRem: number | null,
  preview: EdgeDrag | undefined,
  edgeHandle: (target: EdgeTarget, edge: RallyEdge, frame: number) => React.ReactNode,
  selectOnly: SelectOnly,
  onContextMenu?: OpenContextMenu,
) {
  const { games, selection } = rallyLog;
  return games.flatMap((game, gi) =>
    game.rallies.map((original, ri) => {
      const rally = rallyWithPreview(original, gi, ri, preview);
      if (rally.start_frame === null) return null;
      const end = rallyEnd(rally);
      const team = teamKey(rosterAt(rallyLog, gi), rally.serving_team_id.value);
      const on = gi === selection.game && ri === selection.rally;
      const target = { kind: "rally", game: gi, rally: ri } as const;
      const select = () => rallyLog.onSelectRally(gi, ri);
      const title = `Game ${game.number} Rally ${rally.number}: frames ${rally.start_frame}–${rally.end_frame ?? "open"} (${RALLY_STATUS_LABEL[rally.status]})`;
      const score = formatScore(rally.score);
      const forms = [`R${rally.number} ${score}`, `R${rally.number}`, `${rally.number}`];
      const room = labelRoom(view, rally.start_frame, end + 1, laneRem);
      const form = fitLabel(forms, room?.widthRem ?? null);
      const fullLabel = (
        <>
          R{rally.number} <span className="score">{score}</span>
        </>
      );
      const clip = (
        <button
          key={`clip-${gi}-${ri}`}
          type="button"
          aria-pressed={on}
          aria-label={title}
          className={`clip status-${rally.status} ${team ? `team-${team}` : ""} ${on ? "on" : ""} ${rally.end_frame === null ? "open" : ""}`}
          style={{
            left: `${toPercent(view, rally.start_frame)}%`,
            width: `${toPercent(view, end + 1) - toPercent(view, rally.start_frame)}%`,
          }}
          title={title}
          {...(rallyLog.onMoveRallyEdge
            ? {
                onPointerDown: (event: PointerEvent<HTMLElement>) => event.stopPropagation(),
                onClick: select,
              }
            : selectOnly(select))}
          onContextMenu={(event) => onContextMenu?.(event, target)}
        >
          <BarLabel forms={forms} room={room} full={fullLabel} />
          {rallyLog.onMoveRallyEdge && edgeHandle(target, "start", rally.start_frame)}
          {rallyLog.onMoveRallyEdge &&
            rally.end_frame !== null &&
            edgeHandle(target, "end", rally.end_frame)}
        </button>
      );
      if (!on || form === 0 || laneRem === null) return clip;
      // The selected Rally's full label, drawn over its neighbours inside the lane.
      const clipLeft = (toPercent(view, rally.start_frame) / 100) * laneRem;
      const clipRight = (toPercent(view, end + 1) / 100) * laneRem;
      if (clipRight <= 0 || clipLeft >= laneRem) return clip;
      const tagWidth = labelWidthRem(forms[0]!);
      return [
        clip,
        <span
          key={`clip-tag-${gi}-${ri}`}
          className={`clip-tag ${team ? `team-${team}` : ""}`}
          style={{
            left: `${Math.max(0, Math.min(clipLeft, laneRem - tagWidth))}rem`,
            width: `${tagWidth}rem`,
          }}
          aria-hidden
        >
          {fullLabel}
        </span>,
      ];
    }),
  );
}

interface EntryAt {
  game: number;
  rally: number | null;
  entry: number | null;
}

/** Whether `other` (a selection or a dragged pin) is the Rally Log entry at `at`. */
function sameEntry(at: EntryAt, other: EntryAt | undefined): boolean {
  return (
    other !== undefined &&
    at.game === other.game &&
    at.rally === other.rally &&
    at.entry === other.entry
  );
}

interface ShotLaneEntry extends ShotLaneItem {
  game: number;
  rally: number;
  entry: number;
  team: string | null;
  inferred: boolean;
  /** Whether this entry is the selected one. */
  on: boolean;
  /** The gap's unseen-Shot parity, for a Gap pill. */
  missing?: string;
}

function ShotMarks({
  rallyLog,
  view,
  laneRem,
  preview,
  onPinDown,
  onMove,
  onUp,
  onFit,
  selectOnly,
  onContextMenu,
}: {
  rallyLog: TimelineRallies;
  view: FrameRange;
  /** The Shots lane's width in rem, or 0 before it is measured. */
  laneRem: number;
  preview: PinDrag | undefined;
  onPinDown: (event: PointerEvent<HTMLElement>, pin: Omit<PinDrag, "startX" | "moved">) => void;
  onMove: (event: PointerEvent<HTMLElement>) => void;
  onUp: (event: PointerEvent<HTMLElement>, commit?: boolean) => void;
  /** Fits the view to frames `start` to `end`. */
  onFit: (start: number, end: number) => void;
  selectOnly: SelectOnly;
  onContextMenu?: OpenContextMenu;
}) {
  const { games, selection, onMoveContact } = rallyLog;
  const items: ShotLaneEntry[] = games.flatMap((game, gi) => {
    const roster = rosterAt(rallyLog, gi);
    return game.rallies.flatMap((rally, ri) => {
      const frames = rally.entries.map((e, ei) => {
        if (e.type !== "shot") return null;
        return preview && sameEntry({ game: gi, rally: ri, entry: ei }, preview)
          ? preview.frame
          : e.contact_frame.value;
      });
      return rally.entries.flatMap((entry, ei): ShotLaneEntry[] => {
        const at = { game: gi, rally: ri, entry: ei };
        const on = sameEntry(at, selection);
        // The selected entry and a pin being dragged are always drawn full.
        const pinned = on || sameEntry(at, preview);
        if (entry.type === "gap") {
          // Halfway between the Shots around it (or the Rally's start / end).
          const before = frames.slice(0, ei).findLast((f) => f !== null) ?? rally.start_frame;
          const after = frames.slice(ei + 1).find((f) => f !== null) ?? rally.end_frame;
          const a = before ?? after;
          const b = after ?? before;
          if (a === null || a === undefined || b === null || b === undefined) return [];
          const label = `${entry.missing} gap`;
          return [
            {
              ...at,
              kind: "gap",
              frame: (a + b) / 2,
              label,
              pinned,
              on,
              team: null,
              inferred: false,
              missing: entry.missing,
            },
          ];
        }
        const frame = frames[ei];
        if (frame === null || frame === undefined) return [];
        const hitter = entry.hitter_id.value;
        return [
          {
            ...at,
            kind: "shot",
            frame,
            label: String(entry.shot_number.value ?? "?"),
            pinned,
            on,
            team: hitter === null ? null : teamKey(roster, teamOf(roster, hitter)),
            inferred: entry.hitter_id.certainty === "inferred",
          },
        ];
      });
    });
  });
  return layoutShotLane(items, view, laneRem).map((mark) => {
    if (mark.kind === "badge") {
      const teams = new Set(mark.items.filter((i) => i.kind === "shot").map((i) => i.team));
      const [team] = teams.size === 1 ? teams : [null];
      const counts = [
        mark.shots > 0 && `${mark.shots} Shot${mark.shots === 1 ? "" : "s"}`,
        mark.gaps > 0 && `${mark.gaps} gap${mark.gaps === 1 ? "" : "s"}`,
      ]
        .filter(Boolean)
        .join(", ");
      const label = `${counts}, frames ${Math.round(mark.start)}–${Math.round(mark.end)}`;
      const first = mark.items[0];
      return (
        <button
          key={`badge-${first?.game}-${first?.rally}-${first?.entry}`}
          type="button"
          className={`shot-badge ${team ? `team-${team}` : ""} ${mark.gaps > 0 ? "gaps" : ""}`}
          style={{ left: `${mark.left}%` }}
          title={`${label} (click to zoom)`}
          aria-label={label}
          {...selectOnly(() => onFit(Math.floor(mark.start), Math.ceil(mark.end)))}
        >
          {mark.label}
        </button>
      );
    }
    const { item, form, left } = mark;
    const { game: gi, rally: ri, entry: ei, on } = item;
    const select = () => rallyLog.onSelectEntry(gi, ri, ei);
    const tick = form === "tick" ? "tick" : "";
    if (item.kind === "gap") {
      return (
        <button
          key={`gap-${gi}-${ri}-${ei}`}
          type="button"
          aria-pressed={on}
          aria-label={item.label}
          className={`gap-pill ${tick} ${on ? "on" : ""}`}
          style={{ left: `${left}%` }}
          title={`An ${item.missing} number of Shots unseen${onMoveContact ? ` (${on ? "click to deselect, " : "click, then "}⌫ deletes or G / ⇧G flips)` : ""}`}
          {...(onMoveContact
            ? {
                onPointerDown: (event: PointerEvent<HTMLElement>) => event.stopPropagation(),
                onClick: select,
              }
            : selectOnly(select))}
          onContextMenu={(event) =>
            onContextMenu?.(event, { kind: "gap", game: gi, rally: ri, entry: ei })
          }
        >
          {!tick && item.label}
        </button>
      );
    }
    const frame = item.frame;
    const label = `Shot ${item.label} at frame ${frame}`;
    return (
      <button
        key={`pin-${gi}-${ri}-${ei}`}
        type="button"
        aria-pressed={on}
        className={`pin ${tick} ${item.team ? `team-${item.team}` : ""} ${item.inferred ? "inferred" : ""} ${on ? "on" : ""} ${onMoveContact ? "draggable" : ""}`}
        style={{ left: `${left}%` }}
        title={
          onMoveContact
            ? `${label} (${on ? "click to deselect, or " : ""}drag to move its contact)`
            : label
        }
        aria-label={label}
        {...(onMoveContact
          ? {
              onPointerDown: (event: PointerEvent<HTMLElement>) =>
                onPinDown(event, { game: gi, rally: ri, entry: ei, from: frame, frame }),
              onPointerMove: onMove,
              onPointerUp: (event: PointerEvent<HTMLElement>) => onUp(event, true),
              onPointerCancel: onUp,
              onLostPointerCapture: onUp,
            }
          : selectOnly(select))}
        onContextMenu={(event) =>
          onContextMenu?.(event, { kind: "shot", game: gi, rally: ri, entry: ei })
        }
      >
        {!tick && item.label}
      </button>
    );
  });
}

/** The element's width in rem, kept current as it (or the UI scale) resizes; 0 before then. */
export function useWidthRem(element: HTMLElement | null): number {
  const [rem, setRem] = useState(0);
  useLayoutEffect(() => {
    if (!element) return;
    const measure = () => {
      const remPx = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      setRem(element.getBoundingClientRect().width / remPx);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return rem;
}

/** Which Play Segments' contacts and bounces are learned; null while all follow the rules. */
function describeEventSource({ learned, rules }: { learned: number; rules: number }) {
  if (learned === 0) return null;
  const total = learned + rules;
  return rules === 0
    ? { label: "learned", title: "Learned contacts and bounces" }
    : {
        label: `learned on ${learned}/${total}`,
        title: `Learned contacts and bounces on ${learned} of ${total} Play Segments, and the older rules on the rest`,
      };
}

function ballEventLabel(
  event: BallEventOut,
  roster: Roster | undefined,
  model?: string | null,
): string {
  const pct = Math.round(event.confidence * 100);
  const suffix = model ? ` · ${model}` : "";
  if (event.kind === "contact") {
    const hitterName =
      event.hitter_id !== null
        ? (roster?.players.find((player) => player.id === event.hitter_id)?.name ?? null)
        : null;
    const base =
      hitterName !== null
        ? `Contact at frame ${event.frame}, ${hitterName} (${pct}%)`
        : `Contact at frame ${event.frame} (${pct}%)`;
    return `${base}${suffix}`;
  }
  if (event.kind === "bounce") {
    const landing =
      event.court_x === null || event.court_y === null
        ? ""
        : `${event.court_x.toFixed(1)}, ${event.court_y.toFixed(1)} ft, `;
    return `Bounce at frame ${event.frame} (${landing}${pct}%)${suffix}`;
  }
  const direction = event.direction === "near_to_far" ? "near to far" : "far to near";
  return `Net crossing (${direction}) at frame ${event.frame} (${pct}%)${suffix}`;
}

function BallEventMarks({
  events,
  model,
  view,
  roster,
  onSeek,
  selectOnly,
}: {
  events: readonly BallEventOut[];
  model?: string | null;
  view: FrameRange;
  roster: Roster | undefined;
  onSeek: (frame: number) => void;
  selectOnly: SelectOnly;
}) {
  return (
    <>
      {events.map((event, index) => {
        if (event.frame < view.start || event.frame > view.end) return null;
        const kindClass = event.kind === "net_crossing" ? "net-crossing" : event.kind;
        const label = ballEventLabel(event, roster, model);
        return (
          <button
            key={`ball-${event.kind}-${event.frame}-${index}`}
            type="button"
            className={`ball-tick ${kindClass}`}
            data-kind={event.kind}
            data-frame={event.frame}
            style={{ left: `${toPercent(view, event.frame)}%` }}
            title={label}
            aria-label={label}
            {...selectOnly(() => onSeek(event.frame))}
          />
        );
      })}
    </>
  );
}

function IssueMarks({ rallyLog, view }: { rallyLog: TimelineRallies; view: FrameRange }) {
  const issues = rallyLog.issues;
  if (!issues || issues.length === 0) return null;
  const { rallies, shots, adjustments } = timelineIssueMarkers(rallyLog.games, issues);
  return (
    <>
      {rallies.map((marker) => (
        <button
          key={`issue-bar-${marker.key}`}
          type="button"
          className={`issue-bar ${marker.severity}`}
          style={{
            left: `${toPercent(view, marker.startFrame)}%`,
            width: `${toPercent(view, marker.endFrame + 1) - toPercent(view, marker.startFrame)}%`,
          }}
          title={marker.tooltip}
          aria-label={`Rally issue G${marker.gameNumber} R${marker.rallyNumber}: ${marker.tooltip}`}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={() => rallyLog.onSelectIssue?.(marker.primaryIssue)}
        />
      ))}
      {shots.map((marker) => (
        <button
          key={`issue-tri-${marker.key}`}
          type="button"
          className={`issue-tri ${marker.severity}`}
          style={{ left: `${toPercent(view, marker.shotFrame)}%` }}
          title={marker.tooltip}
          aria-label={`Shot issue at frame ${marker.shotFrame}: ${marker.tooltip}`}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={() => rallyLog.onSelectIssue?.(marker.primaryIssue)}
        />
      ))}
      {adjustments.map(({ frame, issue }) => (
        <button
          key={issue.id}
          type="button"
          className={`issue-tri ${ruleIssueTone(issue)}`}
          style={{ left: `${toPercent(view, frame)}%` }}
          title={ruleIssueTooltip(issue)}
          aria-label={`Adjustment issue in Game ${issue.gameNumber}: ${ruleIssueTooltip(issue)}`}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={() => rallyLog.onSelectIssue?.(issue)}
        />
      ))}
    </>
  );
}
