import { CalibrateSection } from "./CalibrateSection";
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
  useSpanSelection,
} from "./TrackingSpanList";

/**
 * Calibrate's Players tab queue: Player Tracking for the Play Segments the operator ticks, or all
 * untracked ones. Only mapped rows can be ticked, since Player Tracking needs a working Calibration.
 */
export function PlayerTrackingQueue({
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
  const queue = tracking?.queue ?? [];
  const spans = tracking?.spans ?? [];
  const running = spans.filter((span) => span.status === "running");
  // Only a local item reports sample progress, so a cloud-only run shows an indeterminate bar.
  const runningLocally = running.some((span) => span.backend !== "cloud");
  const solve = tracking?.solve;
  const onBackend = ON_BACKEND[computeBackend];
  const videoReady = tracking !== null && tracking.status !== "no_video";

  const selectable = (span: PlayerTrackingSpanOut) => span.mapped && videoReady && untracked(span);
  const selection = useSpanSelection(tracking, spans, selectable);
  const selected = selection.selected;
  const trackReason = (span: PlayerTrackingSpanOut) =>
    !videoReady
      ? "Download and convert footage first"
      : span.mapped
        ? undefined
        : "Needs a working Calibration";

  return (
    <CalibrateSection
      section="player-tracking"
      title="Player Tracking"
      badge={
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
      }
      className="players-status"
    >
      {running.length > 0 && tracking && (
        <progress
          aria-label="Running Play Segment progress"
          className="fetch-bar"
          value={runningLocally ? tracking.progress : undefined}
          max={100}
        />
      )}
      {solve?.state === "solving" && (
        <div className="players-solve">
          <span>
            Solving positions… {solve.solved_segments}/{solve.total_segments}
          </span>
          <progress
            aria-label="Solving positions"
            className="fetch-bar"
            value={solve.solved_segments}
            max={Math.max(solve.total_segments, 1)}
          />
        </div>
      )}
      {solve?.state === "error" && (
        <p className="fit-summary flagged" role="alert">
          Couldn't solve positions{solve.error ? `: ${solve.error}` : ""}
        </p>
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
          onClick={() => onTrack(selected.map(spanSegment), computeBackend, selection.clear)}
        >
          Track selected ({selected.length})
        </button>
        <button
          type="button"
          className="button"
          disabled={busy || !spans.some(selectable)}
          onClick={() => onTrack(null, computeBackend, selection.clear)}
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
        renderLeading={(span, label) =>
          selectable(span) && (
            <input
              type="checkbox"
              aria-label={`Select ${label}`}
              checked={selection.isPicked(span)}
              onChange={() => selection.toggle(span)}
            />
          )
        }
        note={(span) =>
          span.status === "done" || span.status === "queued" || span.status === "running"
            ? undefined
            : trackReason(span)
        }
      />
    </CalibrateSection>
  );
}
