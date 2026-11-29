import type { PlayerTrackingOut, PlaySegment } from "../api/client";

function ordinal(position: number): string {
  const suffix =
    position % 100 >= 11 && position % 100 <= 13
      ? "th"
      : (["st", "nd", "rd"][(position % 10) - 1] ?? "th");
  return `${position}${suffix}`;
}

export function CourtTrackingBanner({
  segment,
  tracking,
  busy,
  error,
  onTrackNow,
  onCancel,
  onCalibrate,
}: {
  segment: PlaySegment | undefined;
  tracking: PlayerTrackingOut | null;
  busy: boolean;
  error: string | null;
  onTrackNow: (segment: PlaySegment) => void;
  onCancel: (itemId: string) => void;
  onCalibrate: () => void;
}) {
  const span = tracking?.spans.find(
    (candidate) =>
      candidate.start_frame === segment?.start_frame &&
      candidate.end_frame === segment.end_frame &&
      candidate.camera_view === segment.camera_view,
  );
  const itemId = span?.item_id ?? null;
  const queued = span?.status === "queued";
  const running = span?.status === "running";
  const position =
    queued && tracking
      ? tracking.queue
          .filter((item) => item.status === "queued")
          .findIndex((item) => item.id === itemId) + 1
      : 0;

  let message: string;
  if (!segment) message = "Not live play";
  else if (!tracking || !span || tracking.status === "no_video") return null;
  else if (span.cancelling) message = "Cancelling…";
  else if (running) message = `Tracking ${Math.round(tracking.progress)}%`;
  else if (queued) {
    message =
      position === 1 ? "Next up" : position > 1 ? `Queued (${ordinal(position)})` : "Queued";
  } else if (!span.mapped) message = "Calibrate this Play Segment first";
  else if (span.tracked) return null;
  else message = "Players not tracked for this Play Segment";

  const canTrack =
    segment && span?.mapped && !span.tracked && !running && (!queued || position > 1);
  const canCalibrate = span && !span.mapped && !running && !queued;
  const bannerError = span && (error ?? span.error);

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
      {bannerError && <div role="alert">{bannerError}</div>}
    </div>
  );
}
