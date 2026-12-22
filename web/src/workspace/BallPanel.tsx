import { CalibrateSection } from "./CalibrateSection";
import type {
  ComputeBackend,
  PlayerTrackingOut,
  PlaySegment,
  ReorderTrackingIn,
} from "../api/client";
import { useOpenSettings } from "../shell/settings";
import { PlaySegmentQueue } from "./PlaySegmentQueue";

/** Calibrate's Ball tab: ball tracking for the Play Segments the operator selects. */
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
  /** `onQueued` runs once the segments are queued. */
  onTrack: (segments: PlaySegment[], backend: ComputeBackend, onQueued: () => void) => void;
  onCancel: (id: string) => void;
  onReorder: (id: string, order: ReorderTrackingIn) => void;
  onSeek: (frame: number) => void;
}) {
  const openSettings = useOpenSettings();
  const spans = tracking?.ball_spans ?? [];
  const videoReady = tracking !== null && tracking.status !== "no_video";
  const tracked = spans.filter((span) => span.tracked).length;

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
      {error && (
        <p className="fit-summary flagged" role="alert">
          {error}
        </p>
      )}
      <PlaySegmentQueue
        mode="select"
        title="Ball Tracking"
        matchId={matchId}
        loaded={tracking}
        spans={spans}
        queue={tracking?.queue ?? []}
        progress={tracking?.progress ?? 0}
        busy={busy}
        lockReason={() => (videoReady ? null : "footage")}
        onTrack={onTrack}
        onCancel={onCancel}
        onReorder={onReorder}
        onSeek={onSeek}
      />
    </CalibrateSection>
  );
}
