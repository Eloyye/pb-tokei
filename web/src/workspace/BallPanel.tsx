import { CalibrateSection } from "./CalibrateSection";
import type {
  BallEventSpanOut,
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
  onFindEvents,
  onCancelEvents,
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
  /** Finds the learned contacts and bounces of these Play Segments on cloud. */
  onFindEvents: (segments: PlaySegment[]) => void;
  onCancelEvents: (ids: string[]) => void;
}) {
  const openSettings = useOpenSettings();
  const spans = tracking?.ball_spans ?? [];
  const videoReady = tracking !== null && tracking.status !== "no_video";
  const tracked = spans.filter((span) => span.tracked).length;

  return (
    <div className="panel-body">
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
        {tracking && videoReady && (
          <BallEventsStatus
            spans={tracking.ball_event_spans}
            busy={busy}
            onFind={onFindEvents}
            onCancel={onCancelEvents}
          />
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
    </div>
  );
}

/** Where the learned contacts and bounces are found, and the button that finds the rest. */
function BallEventsStatus({
  spans,
  busy,
  onFind,
  onCancel,
}: {
  spans: readonly BallEventSpanOut[];
  busy: boolean;
  onFind: (segments: PlaySegment[]) => void;
  onCancel: (ids: string[]) => void;
}) {
  const active = spans.filter((span) => span.status === "queued" || span.status === "running");
  const activeIds = active.flatMap((span) =>
    span.item_id === null || span.cancelling ? [] : [span.item_id],
  );
  const waiting = spans.filter((span) => span.ready && !span.tracked && !active.includes(span));
  const found = spans.filter((span) => span.tracked).length;
  const errors = [...new Set(waiting.flatMap((span) => span.error ?? []))];

  return (
    <section className="ball-panel-events" aria-label="Contacts and bounces">
      <div className="ball-panel-model">
        <span>
          Contacts and bounces{" "}
          <span className="mono">
            {found}/{spans.length} found
          </span>
        </span>
        {active.length > 0 ? (
          <button
            type="button"
            className="button"
            disabled={busy || activeIds.length === 0}
            onClick={() => onCancel(activeIds)}
          >
            Cancel {active.length} in progress
          </button>
        ) : (
          <button
            type="button"
            className="button"
            disabled={busy || waiting.length === 0}
            title={
              waiting.length === 0 && found < spans.length
                ? "Track the ball and the Players first"
                : undefined
            }
            onClick={() =>
              onFind(
                waiting.map(({ start_frame, end_frame, camera_view }) => ({
                  start_frame,
                  end_frame,
                  camera_view,
                })),
              )
            }
          >
            {waiting.length > 0 ? `Find ${waiting.length} on cloud` : "Find on cloud"}
          </button>
        )}
      </div>
      {errors.map((message) => (
        <p key={message} className="fit-summary flagged" role="alert">
          {message}
        </p>
      ))}
    </section>
  );
}
