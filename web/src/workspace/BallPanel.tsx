import { CalibrateSection } from "./CalibrateSection";
import type {
  ComputeBackend,
  PlayerTrackingOut,
  PlaySegment,
  ReorderTrackingIn,
  TrackingSpanOut,
} from "../api/client";
import { useSettings } from "../lib/settings";
import { useOpenSettings } from "../shell/settings";
import {
  ON_BACKEND,
  RunOnSelect,
  spanSegment,
  TrackingSpanList,
  untracked,
  useSpanSelection,
} from "./TrackingSpanList";

/**
 * Calibrate's Ball tab: ball tracking for the Play Segments the operator ticks, or all untracked
 * ones.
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
  const openSettings = useOpenSettings();
  const spans = tracking?.ball_spans ?? [];
  const videoReady = tracking !== null && tracking.status !== "no_video";
  const selectable = (span: TrackingSpanOut) => videoReady && untracked(span);
  const selection = useSpanSelection(tracking, spans, selectable);
  const selected = selection.selected;
  const tracked = spans.filter((span) => span.tracked).length;
  const runningHere = spans.some((span) => span.status === "running" && span.backend !== "cloud");
  const onBackend = ON_BACKEND[computeBackend];

  return (
    <CalibrateSection
      section="ball-tracking"
      title="Ball Tracking"
      badge={
        <span className="players-badges">
          <span>{tracking ? `${tracked}/${spans.length} tracked` : "loading…"}</span>
        </span>
      }
      className="players-status"
    >
      {tracking && (
        <div className="ball-panel-model">
          <span>
            Model <span className="mono">{tracking.ball_model}</span>
          </span>
          <button type="button" className="button" onClick={() => openSettings("ball-model")}>
            Change model
          </button>
        </div>
      )}
      {tracking?.ball_model_warning && (
        <p className="fit-summary flagged" role="alert">
          {tracking.ball_model_warning}
        </p>
      )}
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
              checked={selection.isPicked(span)}
              onChange={() => selection.toggle(span)}
            />
          )
        }
      />
    </CalibrateSection>
  );
}
