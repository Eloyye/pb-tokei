import { useState } from "react";
import type {
  ComputeBackend,
  PlayerTrackingOut,
  PlaySegment,
  ReorderTrackingIn,
  TrackingSpanOut,
} from "../api/client";
import { useSettings } from "../lib/settings";
import {
  ON_BACKEND,
  RunOnSelect,
  spanSegment,
  TrackingSpanList,
  untracked,
} from "./TrackingSpanList";

function segmentKey(segment: PlaySegment): string {
  return `${segment.camera_view}:${segment.start_frame}-${segment.end_frame}`;
}

/**
 * Calibrate's Ball tab: ball tracking for the Main View Play Segments the operator ticks, or all
 * untracked ones. The selection lives only here and only holds rows that can still be tracked.
 */
export function BallPanel({
  matchId,
  tracking,
  busy,
  error,
  onTrack,
  onCancel,
  onReorder,
  onSeek,
}: {
  matchId: string;
  tracking: PlayerTrackingOut | null;
  busy: boolean;
  error: string | null;
  /** Tracks `segments`, or every untracked one when null; `onQueued` runs once they are queued. */
  onTrack: (segments: PlaySegment[] | null, backend: ComputeBackend, onQueued: () => void) => void;
  onCancel: (id: string) => void;
  onReorder: (id: string, order: ReorderTrackingIn) => void;
  onSeek: (frame: number) => void;
}) {
  const { computeBackend } = useSettings();
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const spans = tracking?.ball_spans ?? [];
  const videoReady = tracking !== null && tracking.status !== "no_video";
  const selectable = (span: TrackingSpanOut) => videoReady && untracked(span);
  const selected = spans.filter((span) => selectable(span) && picked.has(segmentKey(span)));
  const tracked = spans.filter((span) => span.tracked).length;
  const runningHere = spans.some((span) => span.status === "running" && span.backend !== "cloud");
  const onBackend = ON_BACKEND[computeBackend];
  const clearSelection = () => setPicked(new Set());

  const toggle = (span: TrackingSpanOut) =>
    setPicked((current) => {
      const next = new Set(current);
      const key = segmentKey(span);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  return (
    <section className="cal-view players-status" aria-label="Ball Tracking">
      <h3>
        Ball Tracking
        <span className="players-badges">
          <span>{tracking ? `${tracked}/${spans.length} tracked` : "loading…"}</span>
        </span>
      </h3>
      {runningHere && tracking && (
        <progress
          aria-label="Running Play Segment progress"
          className="fetch-bar"
          value={tracking.progress}
          max={100}
        />
      )}
      {error && (
        <p className="fit-summary flagged" role="alert">
          {error}
        </p>
      )}
      <div className="players-actions">
        <RunOnSelect />
        <button
          type="button"
          className="button primary"
          disabled={busy || selected.length === 0}
          onClick={() => onTrack(selected.map(spanSegment), computeBackend, clearSelection)}
        >
          Track selected ({selected.length})
        </button>
        <button
          type="button"
          className="button"
          disabled={busy || !spans.some(selectable)}
          onClick={() => onTrack(null, computeBackend, clearSelection)}
        >
          Track all untracked{onBackend}
        </button>
      </div>
      <p className="fit-summary">Sideline View Play Segments are not ball-tracked.</p>
      {tracking && spans.length === 0 && <p className="empty">No Main View Play Segments</p>}
      <TrackingSpanList
        label="Main View Play Segments"
        matchId={matchId}
        spans={spans}
        queue={tracking?.queue ?? []}
        busy={busy}
        onCancel={onCancel}
        onReorder={onReorder}
        onSeek={onSeek}
        renderLeading={(span, label) =>
          selectable(span) && (
            <input
              type="checkbox"
              aria-label={`Select ${label}`}
              checked={picked.has(segmentKey(span))}
              onChange={() => toggle(span)}
            />
          )
        }
      />
    </section>
  );
}
