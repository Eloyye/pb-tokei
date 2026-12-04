import type {
  ComputeBackend,
  PlayerTrackingOut,
  PlayerTrackingSpanOut,
  PlaySegment,
  ReorderTrackingIn,
} from "../api/client";
import { CLOUD_PHASE_LABELS } from "../lib/players";
import { VIEW_LABELS } from "../lib/segments";
import { COMPUTE_BACKEND_OPTIONS, setComputeBackend, useSettings } from "../lib/settings";
import {
  ON_BACKEND,
  spanSegment,
  STATUS_LABELS,
  TrackingSpanList,
  untracked,
} from "./TrackingSpanList";

export function PlayerTrackingQueue({
  matchId,
  tracking,
  busy,
  error,
  onTrackAll,
  onTrackBall,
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
  onTrackBall: (backend: ComputeBackend) => void;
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
  const ballItems = queue.filter((item) => item.match_id === matchId && item.task_kind === "ball");
  const ballSpans = tracking?.ball_spans ?? [];
  const ballTracked = ballSpans.filter((span) => span.tracked).length;
  const ballError = ballSpans.find((span) => span.error)?.error;
  const ballUntracked = ballTracked + ballItems.length < ballSpans.length;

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
        <label className="compute-backend-select">
          Run on
          <select
            aria-label="Compute Backend"
            value={computeBackend}
            onChange={(event) => setComputeBackend(event.currentTarget.value)}
          >
            {Object.entries(COMPUTE_BACKEND_OPTIONS).map(([value, name]) => (
              <option key={value} value={value}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="button primary"
          disabled={busy || !spans.some(canTrack)}
          onClick={() => onTrackAll(computeBackend)}
        >
          Track all untracked{onBackend}
        </button>
        <button
          type="button"
          className="button"
          disabled={busy || !videoReady || !ballUntracked}
          title={tracking && ballSpans.length === 0 ? "Needs Main View Play Segments" : undefined}
          onClick={() => onTrackBall(computeBackend)}
        >
          Track ball{onBackend}
        </button>
        {tracking && (
          <span className="fit-summary">
            Ball {ballTracked}/{ballSpans.length} tracked
          </span>
        )}
        {ballError && (
          <span className="fit-summary flagged">Ball tracking failed: {ballError}</span>
        )}
      </div>
      {ballItems.length > 0 && (
        <ul className="players-spans" aria-label="Ball tracking items">
          {ballItems.map((item) => {
            const label = `Ball · ${VIEW_LABELS[item.camera_view]} · ${item.start_frame}–${item.end_frame}`;
            return (
              <li key={item.id} className="tracking-segment">
                <span>{label}</span>
                <span className="span-state">
                  <span className={`backend-tag ${item.backend}`}>
                    {COMPUTE_BACKEND_OPTIONS[item.backend]}
                  </span>
                  <span className={`span-status ${item.status}`}>
                    {item.phase ? CLOUD_PHASE_LABELS[item.phase] : STATUS_LABELS[item.status]}
                  </span>
                </span>
                <div className="tracking-segment-actions">
                  <button
                    type="button"
                    className="button"
                    disabled={busy}
                    aria-label={`Cancel ${label}`}
                    onClick={() => onCancel(item.id)}
                  >
                    × Cancel
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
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
