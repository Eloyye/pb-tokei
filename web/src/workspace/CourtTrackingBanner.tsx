import type {
  PlayerTrackingOut,
  PlayerTrackingSpanOut,
  PlaySegment,
  TrackingSpanOut,
} from "../api/client";
import { CLOUD_PHASE_LABELS } from "../lib/players";

function ordinal(position: number): string {
  const suffix =
    position % 100 >= 11 && position % 100 <= 13
      ? "th"
      : (["st", "nd", "rd"][(position % 10) - 1] ?? "th");
  return `${position}${suffix}`;
}

type CourtTrackingBannerProps = {
  segment: PlaySegment | undefined;
  tracking: PlayerTrackingOut | null;
  busy: boolean;
  error: string | null;
  onTrackNow: (segment: PlaySegment) => void;
  onCancel: (itemId: string) => void;
} & (
  | { taskKind?: "player_layer1"; span: PlayerTrackingSpanOut | undefined; onCalibrate: () => void }
  /** Ball tracking works in image space, so it needs no Calibration. */
  | { taskKind: "ball"; span: TrackingSpanOut | undefined; onCalibrate?: undefined }
);

/** The playhead Play Segment's tracking for one Task Kind, with Track now and Cancel. */
export function CourtTrackingBanner(props: CourtTrackingBannerProps) {
  const { segment, tracking, span, busy, error, onTrackNow, onCancel, onCalibrate } = props;
  const ball = props.taskKind === "ball";
  const needsCalibration = !ball && props.span?.mapped === false;
  const itemId = span?.item_id ?? null;
  const queued = span?.status === "queued";
  const running = span?.status === "running";
  const position =
    queued && tracking
      ? tracking.queue
          .filter((item) => item.status === "queued" && item.backend === span.backend)
          .findIndex((item) => item.id === itemId) + 1
      : 0;

  let message: string;
  if (!segment) message = "Not live play";
  else if (!tracking || !span)
    message = ball ? "Checking ball tracking…" : "Checking Player Tracking…";
  else if (span.cancelling) message = "Cancelling…";
  else if (running && span.backend === "cloud") {
    message = `Tracking on cloud: ${span.phase ? CLOUD_PHASE_LABELS[span.phase] : "Running"}`;
  } else if (running) message = `Tracking ${Math.round(tracking.progress)}%`;
  else if (queued) {
    message =
      position === 1 ? "Next up" : position > 1 ? `Queued (${ordinal(position)})` : "Queued";
  } else if (needsCalibration) message = "Calibrate this Play Segment first";
  else message = `${ball ? "Ball" : "Players"} not tracked for this Play Segment`;

  const canTrack =
    segment && span && !needsCalibration && !span.tracked && !running && (!queued || position > 1);
  const canCalibrate = onCalibrate && needsCalibration && !running && !queued;

  return (
    <div className="court-tracking-banner">
      <div className="court-tracking-row">
        <span>{message}</span>
        <div className="court-tracking-actions">
          {canCalibrate && (
            <button type="button" className="button" data-court-control onClick={onCalibrate}>
              Open Calibrate
            </button>
          )}
          {canTrack && (
            <button
              type="button"
              className="button primary"
              data-court-control
              disabled={busy}
              onClick={() => onTrackNow(segment)}
            >
              Track now
            </button>
          )}
          {itemId !== null && (queued || running) && (
            <button
              type="button"
              className="button"
              data-court-control
              disabled={busy || span?.cancelling}
              onClick={() => onCancel(itemId)}
            >
              <span aria-hidden="true">× </span>Cancel
            </button>
          )}
        </div>
      </div>
      {error && <div role="alert">{error}</div>}
    </div>
  );
}
