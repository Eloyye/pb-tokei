import { CalibrateSection } from "./CalibrateSection";
import type {
  ComputeBackend,
  PlayerTrackingOut,
  PlaySegment,
  ReorderTrackingIn,
} from "../api/client";
import { PlaySegmentQueue } from "./PlaySegmentQueue";

/**
 * Calibrate's Players tab queue: Player Tracking for the Play Segments the operator selects. Only
 * mapped Play Segments can be selected, since Player Tracking needs a working Calibration.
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
  onCalibrate,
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
  /** Opens the Landmarks tab at `frame` to make a working Calibration there. */
  onCalibrate: (frame: number) => void;
}) {
  const solve = tracking?.solve;
  const videoReady = tracking !== null && tracking.status !== "no_video";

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
      <PlaySegmentQueue
        mode="select"
        title="Player Tracking"
        matchId={matchId}
        loaded={tracking}
        spans={tracking?.spans ?? []}
        queue={tracking?.queue ?? []}
        progress={tracking?.progress ?? 0}
        busy={busy}
        lockReason={(span) => (!videoReady ? "footage" : span.mapped ? null : "calibration")}
        onTrack={onTrack}
        onCancel={onCancel}
        onReorder={onReorder}
        onSeek={onSeek}
        onCalibrate={onCalibrate}
      />
    </CalibrateSection>
  );
}
