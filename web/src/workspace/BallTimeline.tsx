import {
  type CSSProperties,
  type MouseEvent,
  type PointerEvent,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { BallMark, CameraView, LabelSplit } from "../api/client";
import { type ClipRange, sameClip } from "../lib/ballLabels";
import {
  binStates,
  type ClipEdge,
  dragTo,
  drawDrag,
  type EdgeDrag,
  FRAME_STATES,
  type FrameState,
  freeSpan,
  resizeDrag,
  roomAround,
  snapTargets,
} from "../lib/ballTimeline";
import { clampFrame, formatTimecode } from "../lib/frames";
import { VIEW_LABELS, VIEW_TAGS } from "../lib/segments";
import {
  centreOn,
  type FrameRange,
  frameAt,
  fullView,
  panView,
  rulerTicks,
  snapEdgeFrame,
  toPercent,
  type WheelAxisLock,
  wheelToView,
  zoomView,
} from "../lib/timeline";
import { labelRoom, labelWidthRem } from "../lib/timelineLabel";
import { ZOOM_STEP } from "../lib/wheel";
import type { OpenContextMenu } from "./contextMenuItems";
import { Icon } from "./icons";
import { Panel, PanelTitle } from "./Panel";
import { BarLabel, useWidthRem } from "./Timeline";

const DRAG_THRESHOLD_PX = 3;
const MIDDLE_BUTTON = 1;
const MIDDLE_BUTTON_MASK = 4;

/** Each frame state's colour on the Frames lane: a theme colour and its opacity. */
const FRAME_COLOURS: Record<FrameState, [string, number]> = {
  keyframe: ["--ok", 1],
  filled: ["--ok", 0.45],
  occluded: ["--warn", 1],
  absent: ["--faint", 1],
  accept_ball: ["--accent", 0.55],
  accept_absent: ["--accent", 0.2],
  unlabelled: ["--line-2", 1],
  suspect: ["--fail", 1],
};

const FRAMES_TITLE =
  "Each frame of a Label Clip: Keyframe, filled, occluded, absent, unlabelled, or Suspect Frame (red). With Accept preview on, frames in the accent colour take a ball on accept, and paler ones no ball";

/** A Play Segment as the timeline shows it. */
export interface TimelineSegment extends ClipRange {
  camera_view: CameraView;
  tracked: boolean;
  /** Its ball tracking state in words: "Ball tracked", "Untracked", "Queued", … */
  status: string;
  /** Why ball tracking failed, when it did. */
  error: string | null;
  /** The Track ball button where tracking is offered, else null. */
  track: { label: string; disabled: boolean } | null;
}

/** A Label Clip as the timeline shows it. */
export interface TimelineClip extends ClipRange {
  eventsOnly?: boolean;
  done: number;
  total: number;
  split: LabelSplit | undefined;
  /** Where a click on it seeks: its first unlabelled frame, or its start once finished. */
  entry: number;
}

export type BallTimelineMenuTarget = { kind: "segment"; segment: TimelineSegment };

/** A clip edge being drawn or dragged. */
interface ClipDrag {
  kind: "draw" | "resize";
  originX: number;
  /** The resized clip's start, or null while drawing a new one. */
  clipStart: number | null;
  /** For a resize, the edge dragged; a drawn clip's moving edge follows the pointer's side. */
  edge: ClipEdge | null;
  drag: EdgeDrag;
  altKey: boolean;
  /** The clip so far: null until the pointer moves past the drag threshold. */
  range: ClipRange | null;
  /** The line the moving edge snapped to, or null. */
  guide: number | null;
}

type Drag = { pointerId: number; clientX: number } & (
  | { kind: "scrub"; frame: number | null }
  | { kind: "pan"; overview: boolean }
  /** A press on a clip's body: a click seeks to its entry frame, a drag scrubs. */
  | { kind: "clip"; originX: number; entry: number; frame: number | null }
  | ClipDrag
);

function preventMiddleDefault(event: MouseEvent<HTMLElement>) {
  if (event.button === MIDDLE_BUTTON) event.preventDefault();
}

function spanStyle(view: FrameRange, range: ClipRange) {
  return {
    left: `${toPercent(view, range.start_frame)}%`,
    width: `${toPercent(view, range.end_frame + 1) - toPercent(view, range.start_frame)}%`,
  };
}

/**
 * The Label ball timeline: an overview, a ruler with the playhead, and three lanes. Segments shows
 * the Play Segments by Camera View and ball tracking state; Label Clips takes a drag or
 * double-click to draw a clip and an edge drag to resize one; Frames shows each clip frame's
 * state. Left dragging elsewhere scrubs, middle dragging pans and the wheel zooms, as on
 * Annotate's Timeline.
 */
export function BallTimeline({
  view,
  onViewChange,
  onPanningChange,
  frame,
  totalFrames,
  playing,
  segments,
  clips,
  pendingStart,
  marks,
  frameStates,
  onSeek,
  onFit,
  onDrawClip,
  onResizeClip,
  onTrackSegment,
  onContextMenu,
}: {
  view: FrameRange;
  onViewChange: (view: FrameRange) => void;
  onPanningChange?: (panning: boolean) => void;
  frame: number;
  totalFrames: number;
  playing: boolean;
  /** Play Segments, in frame order. */
  segments: readonly TimelineSegment[];
  /** Label Clips, in frame order. */
  clips: readonly TimelineClip[];
  /** A clip start set with ⇧I: drawn from there to the playhead. */
  pendingStart: number | null;
  /** Each frame of a clip as an index into `FRAME_STATES`. */
  marks?: readonly { frame: number; mark: BallMark }[];
  frameStates: (clip: ClipRange) => Uint8Array;
  onSeek: (frame: number) => void;
  /** Fits the view to the Label Clip under the playhead, or its Play Segment. */
  onFit: () => void;
  onDrawClip: (range: ClipRange) => void;
  onResizeClip: (startFrame: number, range: ClipRange) => void;
  onTrackSegment: (segment: TimelineSegment) => void;
  onContextMenu?: OpenContextMenu<BallTimelineMenuTarget>;
}) {
  const whole = fullView(totalFrames);
  const ticks = rulerTicks(view);
  const hasVideo = totalFrames > 0;
  const bodyRef = useRef<HTMLDivElement>(null);
  const rulerRef = useRef<HTMLDivElement>(null);
  const wheelLock = useRef<WheelAxisLock | undefined>(undefined);
  const queuedView = useRef<{ from: FrameRange; to: FrameRange } | null>(null);
  const activeDrag = useRef<Drag | null>(null);
  const [preview, setPreview] = useState<ClipDrag | null>(null);
  const [clipsLane, setClipsLane] = useState<HTMLDivElement | null>(null);
  const laneRem = useWidthRem(clipsLane);
  const labelLaneRem = laneRem > 0 ? laneRem : null;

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

  const seekTo = (drag: { frame: number | null }, target: number) => {
    // Playback can advance while the scrub still points to the same frame.
    if (target !== drag.frame || (playing && target !== frame)) onSeek(target);
  };

  const applyDrag = (clientX: number, nextView: FrameRange, rect: DOMRect, altKey?: boolean) => {
    const drag = activeDrag.current;
    if (!drag || drag.kind === "pan" || rect.width <= 0) return;
    const fraction = (clientX - rect.left) / rect.width;
    const target = clampFrame(frameAt(nextView, fraction), totalFrames);
    if (drag.kind === "scrub") {
      activeDrag.current = { ...drag, clientX, frame: target };
      seekTo(drag, target);
      return;
    }
    if (drag.kind === "clip") {
      if (drag.frame === null && Math.abs(clientX - drag.originX) < DRAG_THRESHOLD_PX) return;
      activeDrag.current = { ...drag, clientX, frame: target };
      seekTo(drag, target);
      return;
    }
    const nextAltKey = altKey ?? drag.altKey;
    if (drag.range === null && Math.abs(clientX - drag.originX) < DRAG_THRESHOLD_PX) {
      activeDrag.current = { ...drag, clientX, altKey: nextAltKey };
      return;
    }
    const span = nextView.end - nextView.start;
    const rawFrame = nextView.start + fraction * span;
    const edge = drag.edge ?? (rawFrame < drag.drag.fixed ? "start" : "end");
    const targets = snapTargets(edge, segments, clips, frame, drag.clipStart ?? undefined);
    const snapped = snapEdgeFrame(rawFrame, targets, span > 0 ? rect.width / span : 0, {
      disabled: nextAltKey,
      fallbackFrame: target,
      bounds: drag.drag.bounds,
    });
    const range = dragTo(drag.drag, snapped.frame);
    const next = {
      ...drag,
      clientX,
      altKey: nextAltKey,
      range,
      guide: snapped.guideFrame,
    };
    activeDrag.current = next;
    if (!drag.range || !sameClip(drag.range, range) || drag.guide !== next.guide) setPreview(next);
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
    const rect = rulerRef.current?.getBoundingClientRect();
    if (rect) applyDrag(event.clientX, currentView(), rect, event.altKey);
  };

  const finishDrag = (event: PointerEvent<HTMLElement>, commit = false) => {
    const drag = activeDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    activeDrag.current = null;
    switch (drag.kind) {
      case "pan":
        return onPanningChange?.(false);
      case "clip":
        if (commit && drag.frame === null) onSeek(drag.entry);
        return;
      case "draw":
        setPreview(null);
        if (!commit) return;
        if (drag.range) onDrawClip(drag.range);
        else onSeek(drag.drag.fixed);
        return;
      case "resize": {
        setPreview(null);
        const original = clips.find((c) => c.start_frame === drag.clipStart);
        if (commit && drag.range && original && !sameClip(original, drag.range)) {
          onResizeClip(original.start_frame, drag.range);
        }
        return;
      }
    }
  };

  const capture = (event: PointerEvent<HTMLElement>, drag: Drag) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    activeDrag.current = drag;
  };
  const canStart = (event: PointerEvent<HTMLElement>) =>
    event.button === 0 && !event.ctrlKey && !activeDrag.current && hasVideo;

  const startPan = (event: PointerEvent<HTMLElement>, overview = false) => {
    if (event.button !== MIDDLE_BUTTON) return;
    event.preventDefault();
    event.stopPropagation();
    if (!hasVideo || activeDrag.current) return;
    capture(event, { kind: "pan", pointerId: event.pointerId, clientX: event.clientX, overview });
    onPanningChange?.(true);
  };

  const pointerFrame = (clientX: number) => {
    const rect = rulerRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return null;
    return clampFrame(frameAt(currentView(), (clientX - rect.left) / rect.width), totalFrames);
  };

  const startScrub = (event: PointerEvent<HTMLElement>) => {
    if (!canStart(event)) return;
    const rect = rulerRef.current?.getBoundingClientRect();
    if (!rect) return;
    capture(event, {
      kind: "scrub",
      pointerId: event.pointerId,
      clientX: event.clientX,
      frame: null,
    });
    applyDrag(event.clientX, currentView(), rect);
  };

  const startDraw = (event: PointerEvent<HTMLElement>) => {
    if (!canStart(event)) return;
    const anchor = pointerFrame(event.clientX);
    const room = anchor === null ? null : roomAround(segments, clips, anchor);
    if (anchor === null || !room) return startScrub(event);
    capture(event, {
      kind: "draw",
      pointerId: event.pointerId,
      clientX: event.clientX,
      originX: event.clientX,
      clipStart: null,
      edge: null,
      drag: drawDrag(room, anchor),
      altKey: event.altKey,
      range: null,
      guide: null,
    });
  };

  const startClipPress = (event: PointerEvent<HTMLElement>, clip: TimelineClip) => {
    event.stopPropagation();
    if (!canStart(event)) return;
    capture(event, {
      kind: "clip",
      pointerId: event.pointerId,
      clientX: event.clientX,
      originX: event.clientX,
      entry: clip.entry,
      frame: null,
    });
  };

  const startResize = (event: PointerEvent<HTMLElement>, clip: TimelineClip, edge: ClipEdge) => {
    event.stopPropagation();
    if (!canStart(event)) return;
    const room = roomAround(segments, clips, clip.start_frame, clip.start_frame);
    if (!room) return;
    capture(event, {
      kind: "resize",
      pointerId: event.pointerId,
      clientX: event.clientX,
      originX: event.clientX,
      clipStart: clip.start_frame,
      edge,
      drag: resizeDrag(room, clip, edge),
      altKey: event.altKey,
      range: null,
      guide: null,
    });
  };

  const dragHandlers = {
    onPointerMove: moveDrag,
    onPointerUp: (event: PointerEvent<HTMLElement>) => finishDrag(event, true),
    onPointerCancel: finishDrag,
    onLostPointerCapture: finishDrag,
  };
  const scrubSurface = {
    ...dragHandlers,
    onPointerDown: startScrub,
    onPointerDownCapture: startPan,
  };

  const onWheel = useEffectEvent((event: WheelEvent, pageHeight: number) => {
    event.preventDefault();
    const rect = rulerRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const target = event.target instanceof Element ? event.target : null;
    const overview = Boolean(target?.closest(".overview"));
    const overHeader = target?.closest(".track-head, .timeline-timecode");
    const previous = currentView();
    const pointerFraction =
      overHeader || event.clientX < rect.left
        ? undefined
        : Math.min(1, (event.clientX - rect.left) / rect.width);
    const { view: next, lock } = wheelToView(
      previous,
      event,
      { laneWidth: rect.width, pageHeight, pointerFraction, playing, frame, totalFrames, overview },
      wheelLock.current,
    );
    wheelLock.current = lock;
    if (!queueViewChange(next)) return;
    const drag = activeDrag.current;
    if (drag) applyDrag(drag.clientX, next, rect, event.altKey);
  });
  useEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const listener = (event: WheelEvent) => onWheel(event, body.clientHeight);
    body.addEventListener("wheel", listener, { passive: false });
    return () => body.removeEventListener("wheel", listener);
  }, []);

  const onAltKey = useEffectEvent((event: KeyboardEvent) => {
    const drag = activeDrag.current;
    if (event.key !== "Alt" || (drag?.kind !== "draw" && drag?.kind !== "resize")) return;
    const rect = rulerRef.current?.getBoundingClientRect();
    if (rect) applyDrag(drag.clientX, currentView(), rect, event.type === "keydown");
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

  const zoom = (factor: number) => onViewChange(zoomView(view, factor, frame, totalFrames));
  const shownRange = (clip: TimelineClip): ClipRange =>
    preview?.kind === "resize" && preview.clipStart === clip.start_frame && preview.range
      ? preview.range
      : clip;
  const drawn = preview?.kind === "draw" ? preview.range : null;
  const pending =
    pendingStart === null
      ? null
      : { start_frame: Math.min(pendingStart, frame), end_frame: Math.max(pendingStart, frame) };
  const guide =
    preview?.guide != null && preview.guide >= view.start && preview.guide <= view.end
      ? preview.guide
      : null;

  return (
    <Panel
      id="timeline"
      focused={false}
      className="area-timeline"
      tabs={<PanelTitle>Timeline</PanelTitle>}
      tools={
        <>
          <button
            type="button"
            className="icon-button"
            onClick={() => zoom(ZOOM_STEP)}
            title="Zoom out (scroll down)"
            aria-label="Zoom out"
          >
            <Icon name="minus" />
          </button>
          <button
            type="button"
            className="icon-button"
            onClick={() => zoom(1 / ZOOM_STEP)}
            title="Zoom in (scroll up)"
            aria-label="Zoom in"
          >
            <Icon name="plus" />
          </button>
          <button
            type="button"
            className="icon-button"
            title="Fit the Label Clip under the playhead, or its Play Segment (F)"
            onClick={onFit}
          >
            Fit clip
          </button>
          <button type="button" className="icon-button" onClick={() => onViewChange(whole)}>
            Fit video
          </button>
        </>
      }
    >
      <div
        ref={bodyRef}
        className={`timeline-body ball-timeline${marks ? " with-events" : ""}`}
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
          {clips.map((clip) => (
            <div
              key={clip.start_frame}
              className="ov-block"
              style={{
                left: `${(clip.start_frame / whole.end) * 100}%`,
                width: `${((clip.end_frame + 1 - clip.start_frame) / whole.end) * 100}%`,
              }}
            />
          ))}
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
        <div ref={rulerRef} className="ruler" title="Drag to scrub" {...scrubSurface}>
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

        <div className="track-head" style={{ gridRow: 3 }}>
          Segments
        </div>
        <div
          className="lane ball-segments"
          style={{ gridRow: 3 }}
          title="Drag to scrub"
          {...scrubSurface}
        >
          {segments.length === 0 && (
            <span className="lane-empty">No Play Segments: mark them in Calibrate</span>
          )}
          {segments.map((segment) => {
            const { start_frame: start, end_frame: end } = segment;
            const room = labelRoom(view, start, end + 1, labelLaneRem);
            const track = segment.track;
            const trackName = track && `${track.label} (${start}–${end})`;
            const trackRem = track ? labelWidthRem(track.label) + 0.5 : 0;
            const inline = track !== null && (room === null || room.widthRem >= trackRem + 2);
            const tag = VIEW_TAGS[segment.camera_view];
            const title = `${VIEW_LABELS[segment.camera_view]} Play Segment ${start}–${end}: ${segment.status}${segment.error ? ` (${segment.error})` : ""}`;
            return (
              <div
                key={start}
                className={`seg ball-seg ${segment.camera_view} ${segment.tracked ? "tracked" : "untracked"}`}
                style={spanStyle(view, segment)}
                title={`${title}${track ? "; right-click to track its ball" : ""}`}
                onContextMenu={(event) => onContextMenu?.(event, { kind: "segment", segment })}
              >
                <BarLabel
                  forms={[`${tag} · ${segment.status}`, tag]}
                  room={room && inline ? { ...room, widthRem: room.widthRem - trackRem } : room}
                />
                {inline && track && (
                  <button
                    type="button"
                    className="ball-seg-track"
                    aria-label={trackName ?? undefined}
                    disabled={track.disabled}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={() => onTrackSegment(segment)}
                  >
                    {track.label}
                  </button>
                )}
              </div>
            );
          })}
        </div>

        <div className="track-head" style={{ gridRow: 4 }}>
          Label Clips
        </div>
        <div
          ref={setClipsLane}
          className="lane ball-clips"
          style={{ gridRow: 4 }}
          title="Drag over a Play Segment to draw a Label Clip, or double-click to fill the space"
          {...dragHandlers}
          onPointerDown={startDraw}
          onPointerDownCapture={startPan}
          onDoubleClick={(event) => {
            if (event.target instanceof Element && event.target.closest("button")) return;
            const at = pointerFrame(event.clientX);
            const span = at === null ? null : freeSpan(segments, clips, at);
            if (span) onDrawClip(span);
          }}
        >
          {clips.length === 0 && !drawn && !pending && (
            <span className="lane-empty">Drag over a Play Segment to draw a Label Clip</span>
          )}
          {clips.map((clip) => {
            const shown = shownRange(clip);
            const finished = !clip.eventsOnly && clip.done === clip.total;
            const on = clip.start_frame <= frame && frame <= clip.end_frame;
            const progress = clip.eventsOnly ? "Events only" : `${clip.done}/${clip.total}`;
            const done = finished ? " ✓" : "";
            const name = `Label Clip ${clip.start_frame}–${clip.end_frame}: ${progress}${clip.split ? `, ${clip.split}` : ""}${finished ? ", finished" : ""}`;
            return (
              <button
                key={clip.start_frame}
                type="button"
                aria-label={name}
                aria-pressed={on}
                className={`clip ball-clip ${finished ? "finished" : ""} ${on ? "on" : ""}`}
                style={spanStyle(view, shown)}
                title={`${name} (click for its first unlabelled frame, drag an edge to resize)`}
                {...dragHandlers}
                onPointerDown={(event) => startClipPress(event, clip)}
                onClick={(event) => {
                  if (event.detail === 0) onSeek(clip.entry);
                }}
              >
                <BarLabel
                  forms={[
                    `${progress}${clip.split ? ` ${clip.split}` : ""}${done}`,
                    `${progress}${done}`,
                  ]}
                  room={labelRoom(view, shown.start_frame, shown.end_frame + 1, labelLaneRem)}
                />
                {(["start", "end"] as const).map((edge) => (
                  <span
                    key={edge}
                    className={`seg-handle ${edge}`}
                    aria-hidden
                    {...dragHandlers}
                    onPointerDown={(event) => startResize(event, clip, edge)}
                    onClick={(event) => event.stopPropagation()}
                  />
                ))}
              </button>
            );
          })}
          {drawn && <div className="clip ball-clip drawing" style={spanStyle(view, drawn)} />}
          {pending && <div className="clip ball-clip pending" style={spanStyle(view, pending)} />}
        </div>

        <div className="track-head" style={{ gridRow: 5 }} title={FRAMES_TITLE}>
          Frames
        </div>
        <div
          className="lane ball-frames"
          style={{ gridRow: 5 }}
          title="Click to seek to a frame"
          {...scrubSurface}
        >
          {clips.map((clip) => {
            const first = Math.max(clip.start_frame, view.start);
            const end = Math.min(clip.end_frame + 1, view.end);
            return (
              end > first && (
                <FrameStrip
                  key={clip.start_frame}
                  states={frameStates(clip)}
                  from={first - clip.start_frame}
                  to={end - clip.start_frame}
                  style={spanStyle(view, { start_frame: first, end_frame: end - 1 })}
                />
              )
            );
          })}
        </div>

        {marks && (
          <>
            <div className="track-head" style={{ gridRow: 6 }}>
              Events
            </div>
            <div className="lane event-lane" style={{ gridRow: 6 }} {...scrubSurface}>
              {marks.map(
                ({ frame: at, mark }) =>
                  at >= view.start &&
                  at < view.end && (
                    <button
                      key={at}
                      type="button"
                      className={mark}
                      title={`${mark === "contact" ? "Contact" : "Bounce"} at frame ${at}`}
                      style={{ left: `clamp(0.6rem, ${toPercent(view, at)}%, 100% - 0.6rem)` }}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={() => onSeek(at)}
                    >
                      {mark === "contact" ? "C" : "B"}
                    </button>
                  ),
              )}
            </div>
          </>
        )}
        <div className="track-head" style={{ gridRow: -2 }} />
        <div
          className="timeline-fill"
          style={{ gridRow: -2 }}
          title="Drag to scrub"
          {...scrubSurface}
        />
        <div className="playhead-layer" aria-hidden>
          {hasVideo && <div className="playhead" style={{ left: `${toPercent(view, frame)}%` }} />}
          {guide !== null && (
            <div className="snap-guide" style={{ left: `${toPercent(view, guide)}%` }} />
          )}
        </div>
      </div>
    </Panel>
  );
}

/**
 * One clip's frames on the Frames lane, drawn on a canvas over the clip's part in view (frames
 * `from` to `to` of it): each pixel column shows the most important state of the frames it covers.
 */
function FrameStrip({
  states,
  from,
  to,
  style,
}: {
  states: Uint8Array;
  from: number;
  to: number;
  style: CSSProperties;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(0);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const measure = () => setWidth(canvas.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context || width <= 0) return;
    const columns = Math.max(1, Math.round(width * devicePixelRatio));
    canvas.width = columns;
    canvas.height = 1;
    const computed = getComputedStyle(canvas);
    const paints = FRAME_STATES.map((state) => {
      const [variable, alpha] = FRAME_COLOURS[state];
      return { colour: computed.getPropertyValue(variable).trim(), alpha };
    });
    context.clearRect(0, 0, columns, 1);
    for (const [column, state] of binStates(states, from, to, columns).entries()) {
      const paint = paints[state];
      if (!paint) continue;
      context.globalAlpha = paint.alpha;
      context.fillStyle = paint.colour;
      context.fillRect(column, 0, 1, 1);
    }
  }, [states, from, to, width]);

  return <canvas ref={canvasRef} className="ball-frame-strip" style={style} aria-hidden />;
}
