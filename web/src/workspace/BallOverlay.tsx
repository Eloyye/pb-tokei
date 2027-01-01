import type { RefObject } from "react";
import type { BounceBallEventOut, ContactBallEventOut } from "../api/client";
import { burstPath } from "../lib/burst";
import type { TrailPoint } from "../lib/hiddenBall";
import { BALL_TRAIL_FRAMES } from "./useBallTracking";
import { usePictureRect } from "./usePictureRect";

/** The ball events marked on the picture. */
export type MarkedBallEvent = ContactBallEventOut | BounceBallEventOut;

const NO_EVENTS: readonly MarkedBallEvent[] = [];

interface TrailSegment {
  key: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  opacity: number;
  interpolated: boolean;
}

function markLabel(event: MarkedBallEvent): string {
  if (event.kind === "contact") return `Contact at frame ${event.frame}`;
  const landing =
    event.court_x === null || event.court_y === null
      ? ""
      : ` (${event.court_x.toFixed(1)}, ${event.court_y.toFixed(1)} ft)`;
  return `Bounce at frame ${event.frame}${landing}`;
}

/** Whether one track, or an estimated path between two, runs through both points. */
function joined(a: TrailPoint, b: TrailPoint): boolean {
  return a.track_id === null || b.track_id === null || a.track_id === b.track_id;
}

/**
 * Read-only Layer 2 ball overlay over the Monitor picture. Draws a ~0.5 s fading trail broken
 * across frame gaps and track splits, plus a solid dot for detected frames or a hollow dashed
 * circle for interpolated and estimated frames. Marks a contact with a burst and a bounce with a ring.
 */
export function BallOverlay({
  videoRef,
  frame,
  currentPoint,
  trail,
  events = NO_EVENTS,
  model = null,
  warning = null,
}: {
  videoRef: RefObject<HTMLVideoElement | null>;
  frame: number;
  currentPoint: TrailPoint | null;
  trail: readonly TrailPoint[];
  /** Contacts and bounces at the playhead or just before it. */
  events?: readonly MarkedBallEvent[];
  model?: string | null;
  warning?: string | null;
}) {
  const rect = usePictureRect(videoRef);
  if (!rect) return null;

  const segments: TrailSegment[] = [];
  for (let i = 1; i < trail.length; i++) {
    const prev = trail[i - 1]!;
    const next = trail[i]!;
    if (next.frame !== prev.frame + 1 || !joined(prev, next)) continue;
    const age = Math.max(0, frame - next.frame);
    const opacity = Math.max(0.18, 1 - age / (BALL_TRAIL_FRAMES + 1));
    segments.push({
      key: `${prev.frame}-${next.frame}`,
      x1: prev.x * rect.width,
      y1: prev.y * rect.height,
      x2: next.x * rect.width,
      y2: next.y * rect.height,
      opacity,
      interpolated: prev.interpolated || next.interpolated,
    });
  }

  const hasGeometry = currentPoint !== null || segments.length > 0 || events.length > 0;
  if (!hasGeometry && !model && !warning) return null;

  const label = currentPoint
    ? currentPoint.interpolated
      ? "Ball track (interpolated)"
      : "Ball track"
    : segments.length > 0
      ? "Ball trail"
      : "Ball events";

  const dotX = currentPoint !== null ? currentPoint.x * rect.width : 0;
  const dotY = currentPoint !== null ? currentPoint.y * rect.height : 0;
  const dotRadius = currentPoint?.interpolated ? 5.5 : 5;

  return (
    <div
      className="ball-track-layer"
      style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }}
    >
      {hasGeometry && (
        <svg
          className="ball-track-svg"
          width={rect.width}
          height={rect.height}
          viewBox={`0 0 ${rect.width} ${rect.height}`}
          role="img"
          aria-label={label}
        >
          {segments.map((seg) => (
            <line
              key={`halo-${seg.key}`}
              className="ball-trail-halo"
              x1={seg.x1}
              y1={seg.y1}
              x2={seg.x2}
              y2={seg.y2}
              style={{ strokeOpacity: seg.opacity * 0.7 }}
            />
          ))}
          {segments.map((seg) => (
            <line
              key={`seg-${seg.key}`}
              className={`ball-trail-segment ${seg.interpolated ? "interpolated" : "detected"}`}
              data-interpolated={String(seg.interpolated)}
              x1={seg.x1}
              y1={seg.y1}
              x2={seg.x2}
              y2={seg.y2}
              style={{ strokeOpacity: seg.opacity }}
            />
          ))}
          {events.map((event, index) => {
            const isCurrent = event.frame === frame;
            const age = Math.max(0, frame - event.frame);
            const opacity = Math.max(0.3, 1 - (age / BALL_TRAIL_FRAMES) * 0.7);
            const cx = event.x * rect.width;
            const cy = event.y * rect.height;
            const eventLabel = markLabel(event);
            const rays = burstPath(cx, cy, isCurrent ? 11 : 9);
            const ringRadius = isCurrent ? 10 : 8;
            return (
              <g
                key={`${event.kind}-${event.frame}-${index}`}
                className={`ball-${event.kind}-marker`}
                data-frame={event.frame}
                data-current={String(isCurrent)}
                aria-label={eventLabel}
                style={{ opacity }}
              >
                <title>{eventLabel}</title>
                {event.kind === "contact" ? (
                  <>
                    <path className="ball-contact-burst-halo" d={rays} />
                    <path className="ball-contact-burst" d={rays} />
                  </>
                ) : (
                  <>
                    <circle className="ball-bounce-ring-halo" cx={cx} cy={cy} r={ringRadius} />
                    <circle className="ball-bounce-ring" cx={cx} cy={cy} r={ringRadius} />
                    <circle className="ball-bounce-center" cx={cx} cy={cy} r={2.5} />
                  </>
                )}
              </g>
            );
          })}
          {currentPoint !== null && (
            <>
              <circle className="ball-track-dot-halo" cx={dotX} cy={dotY} r={dotRadius} />
              <circle
                className={`ball-track-dot ${currentPoint.interpolated ? "interpolated" : "detected"}`}
                data-interpolated={String(currentPoint.interpolated)}
                cx={dotX}
                cy={dotY}
                r={dotRadius}
              />
            </>
          )}
        </svg>
      )}
      {(model || warning) && (
        <div className="ball-model-badge">
          {model && <span className="ball-model-id mono">{model}</span>}
          {warning && (
            <span className="ball-model-warning" role="alert">
              {warning}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
