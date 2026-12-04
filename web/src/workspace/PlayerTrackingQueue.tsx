import type {
  ComputeBackend,
  PlayerTrackingOut,
  PlayerTrackingSpanOut,
  PlaySegment,
  ReorderTrackingIn,
} from "../api/client";
import { useSettings } from "../lib/settings";
import {
  ON_BACKEND,
  RunOnSelect,
  spanSegment,
  TrackingSpanList,
  untracked,
} from "./TrackingSpanList";

export function PlayerTrackingQueue({
  matchId,
  tracking,
  busy,
  error,
  onTrackAll,
  onTrack,
  onCancel,
  onReorder,
  onSeek,
}: {
  matchId: string;
  tracking: PlayerTrackingOut | null;
  busy: boolean;
  error: string | null;
  onTrackAll: (backend: ComputeBackend) => void;
  onTrack: (segment: PlaySegment, backend: ComputeBackend) => void;
  onCancel: (id: string) => void;
  onReorder: (id: string, order: ReorderTrackingIn) => void;
  onSeek: (frame: number) => void;
}) {
  const { computeBackend } = useSettings();
  const queue = tracking?.queue ?? [];
  const spans = tracking?.spans ?? [];
  const runningHere = spans.some((span) => span.status === "running" && span.backend !== "cloud");
  const onBackend = ON_BACKEND[computeBackend];
  const videoReady = tracking !== null && tracking.status !== "no_video";

  const canTrack = (span: PlayerTrackingSpanOut) => span.mapped && videoReady && untracked(span);
  const trackReason = (span: PlayerTrackingSpanOut) =>
    !videoReady
      ? "Download and convert footage first"
      : span.mapped
        ? undefined
        : "Needs a working Calibration";

  return (
    <section className="cal-view players-status" aria-label="Player Tracking">
      <h3>
        Player Tracking
        <span className="players-badges">
          {tracking?.device && (
            <span className="device-badge" title="PyTorch compute device">
              {tracking.device.toUpperCase()}
            </span>
          )}
          <span>
            {tracking
              ? `${tracking.tracked_segments}/${tracking.total_segments} tracked`
              : "loading…"}
          </span>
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
          disabled={busy || !spans.some(canTrack)}
          onClick={() => onTrackAll(computeBackend)}
        >
          Track all untracked{onBackend}
        </button>
      </div>
      {tracking && spans.length === 0 && <p className="empty">No Play Segments</p>}
      <TrackingSpanList
        label="Play Segments"
        matchId={matchId}
        spans={spans}
        queue={queue}
        busy={busy}
        onCancel={onCancel}
        onReorder={onReorder}
        onSeek={onSeek}
        renderAction={(span, label) =>
          span.status !== "done" && (
            <button
              type="button"
              className="button"
              disabled={busy || !canTrack(span)}
              aria-label={`Track ${label}${onBackend}`}
              title={trackReason(span)}
              onClick={() => onTrack(spanSegment(span), computeBackend)}
            >
              + Track{onBackend}
            </button>
          )
        }
        note={(span) =>
          span.status === "done" || span.status === "queued" || span.status === "running"
            ? undefined
            : trackReason(span)
        }
      />
    </section>
  );
}
