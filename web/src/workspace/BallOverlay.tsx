import type { RefObject } from "react";
import type { BallTrackingFrameOut } from "../api/client";
import { BALL_TRAIL_FRAMES } from "./useBallTracking";
import { usePictureRect } from "./usePictureRect";

interface TrailSegment {
  key: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  opacity: number;
  interpolated: boolean;
}

/**
 * Read-only Layer 2 ball overlay over the Monitor picture. Draws a ~0.5 s fading trail broken
 * across frame gaps and track splits, plus a solid dot for detected frames or a hollow dashed
 * circle for interpolated frames.
 */
export function BallOverlay({
  videoRef,
  frame,
  currentPoint,
  trail,
}: {
  videoRef: RefObject<HTMLVideoElement | null>;
  frame: number;
  currentPoint: BallTrackingFrameOut | null;
  trail: readonly BallTrackingFrameOut[];
}) {
  const rect = usePictureRect(videoRef);
  if (!rect) return null;

  const segments: TrailSegment[] = [];
  for (let i = 1; i < trail.length; i++) {
    const prev = trail[i - 1]!;
    const next = trail[i]!;
    if (next.frame !== prev.frame + 1 || next.track_id !== prev.track_id) continue;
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

  if (currentPoint === null && segments.length === 0) return null;

  const label = currentPoint
    ? currentPoint.interpolated
      ? "Ball track (interpolated)"
      : "Ball track"
    : "Ball trail";

  const dotX = currentPoint !== null ? currentPoint.x * rect.width : 0;
  const dotY = currentPoint !== null ? currentPoint.y * rect.height : 0;
  const dotRadius = currentPoint?.interpolated ? 5.5 : 5;

  return (
    <div
      className="ball-track-layer"
      style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }}
    >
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
    </div>
  );
}
