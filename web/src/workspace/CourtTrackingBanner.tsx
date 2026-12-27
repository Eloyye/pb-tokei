import type {
  PlayerTrackingOut,
  PlayerTrackingSpanOut,
  PlaySegment,
  TrackingSpanOut,
} from "../api/client";
import { CLOUD_PHASE_LABELS } from "../lib/players";
import type { TrackKinds } from "./usePlayerTracking";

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

/** A Play Segment's active item: what it is doing, and where it waits. */
interface ActiveItem {
  text: string;
  itemId: string | null;
  cancelling: boolean;
  running: boolean;
  /** Its place among the items waiting on its Compute Backend, from 1; 0 when it isn't waiting. */
  position: number;
}

function activeItem(span: TrackingSpanOut, tracking: PlayerTrackingOut): ActiveItem | null {
  const queued = span.status === "queued";
  const running = span.status === "running";
  if (!span.cancelling && !queued && !running) return null;
  const position = queued
    ? tracking.queue
        .filter((item) => item.status === "queued" && item.backend === span.backend)
        .findIndex((item) => item.id === span.item_id) + 1
    : 0;
  let text: string;
  if (span.cancelling) text = "Cancelling…";
  else if (running && span.backend === "cloud") {
    text = `Tracking on cloud: ${span.phase ? CLOUD_PHASE_LABELS[span.phase] : "Running"}`;
  } else if (running) text = `Tracking ${Math.round(tracking.progress)}%`;
  else if (position === 1) text = "Next up";
  else text = position > 1 ? `Queued (${ordinal(position)})` : "Queued";
  return { text, itemId: span.item_id, cancelling: span.cancelling, running, position };
}

/** The playhead Play Segment's tracking for one Task Kind, with Track now and Cancel. */
export function CourtTrackingBanner(props: CourtTrackingBannerProps) {
  const { segment, tracking, span, busy, error, onTrackNow, onCancel, onCalibrate } = props;
  const ball = props.taskKind === "ball";
  const needsCalibration = !ball && props.span?.mapped === false;
  const active = tracking && span ? activeItem(span, tracking) : null;
  const itemId = active?.itemId ?? null;

  let message: string;
  if (!segment) message = "Not live play";
  else if (!tracking || !span)
    message = ball ? "Checking ball tracking…" : "Checking Player Tracking…";
  else if (active) message = active.text;
  else if (needsCalibration) message = "Calibrate this Play Segment first";
  else message = `${ball ? "Ball" : "Players"} not tracked for this Play Segment`;

  const canTrack =
    segment && span && !needsCalibration && !span.tracked && (!active || active.position > 1);

  return (
    <BannerRow
      message={message}
      busy={busy}
      error={error}
      onCalibrate={needsCalibration && !active ? onCalibrate : undefined}
      onTrackNow={canTrack ? () => onTrackNow(segment) : undefined}
      onCancel={itemId !== null ? () => onCancel(itemId) : undefined}
      cancelling={active?.cancelling ?? false}
    />
  );
}

/**
 * The Court's banner for the playhead Play Segment: one message and one Track now for both its
 * Players and its ball. `ball` is undefined where the Court doesn't show the ball.
 */
export function CourtSegmentBanner({
  segment,
  tracking,
  players,
  ball,
  busy,
  error,
  onTrackNow,
  onCancel,
  onCalibrate,
}: {
  segment: PlaySegment | undefined;
  tracking: PlayerTrackingOut | null;
  players: PlayerTrackingSpanOut | undefined;
  ball: TrackingSpanOut | undefined;
  busy: boolean;
  error: string | null;
  onTrackNow: (segment: PlaySegment, kinds: TrackKinds) => void;
  onCancel: (segment: PlaySegment, itemIds: readonly [string, ...string[]]) => void;
  onCalibrate: () => void;
}) {
  const needsCalibration = players?.mapped === false;
  const playersActive = tracking && players ? activeItem(players, tracking) : null;
  const ballActive = tracking && ball ? activeItem(ball, tracking) : null;
  const playersMissing = players !== undefined && !players.tracked;
  const ballMissing = ball !== undefined && !ball.tracked;
  const canTrackPlayers = playersMissing && !needsCalibration;

  let message: string;
  if (!segment) message = "Not live play";
  else if (!tracking || !players) message = "Checking Player Tracking…";
  else if (playersActive && !ballMissing) message = playersActive.text;
  else if (playersActive || ballActive) {
    const parts = [`Ball: ${ballActive?.text ?? "Not tracked"}`];
    if (playersActive || playersMissing || needsCalibration) {
      const idle = needsCalibration ? "Not calibrated" : "Not tracked";
      parts.unshift(`Players: ${playersActive?.text ?? idle}`);
    }
    message = parts.join(" · ");
  } else if (needsCalibration) message = "Calibrate this Play Segment first";
  else {
    const missing = !ballMissing ? "Players" : playersMissing ? "Players and ball" : "Ball";
    message = `${missing} not tracked for this Play Segment`;
  }

  // Queue what isn't in the queue yet. Once it all is, Track now moves waiting work to the front.
  const playersPlace = playersActive?.position ?? 0;
  const ballPlace = ballActive?.position ?? 0;
  const firstPlace = Math.min(playersPlace || Infinity, ballPlace || Infinity);
  const unqueued = trackKinds(canTrackPlayers && !playersActive, ballMissing && !ballActive);
  const waiting = trackKinds(canTrackPlayers && playersPlace > 0, ballMissing && ballPlace > 0);
  const kinds = unqueued ?? (firstPlace > 1 ? waiting : null);

  // Waiting work goes first: cancelling the running item would start it.
  const [firstId, ...otherIds] = [ballActive, playersActive]
    .filter((item) => item !== null)
    .toSorted((a, b) => Number(a.running) - Number(b.running))
    .flatMap((item) => (item.cancelling ? [] : (item.itemId ?? [])));
  const cancelling = firstId === undefined;

  return (
    <BannerRow
      message={message}
      busy={busy}
      error={error}
      onCalibrate={needsCalibration && !playersActive ? onCalibrate : undefined}
      onTrackNow={segment && kinds ? () => onTrackNow(segment, kinds) : undefined}
      trackTitle={
        needsCalibration && kinds === "ball"
          ? "Track the ball; Players need Calibration"
          : undefined
      }
      onCancel={
        segment && (playersActive || ballActive)
          ? () => firstId !== undefined && onCancel(segment, [firstId, ...otherIds])
          : undefined
      }
      cancelling={cancelling}
    />
  );
}

function trackKinds(players: boolean, ball: boolean): TrackKinds | null {
  if (players && ball) return "both";
  return players ? "player_layer1" : ball ? "ball" : null;
}

/** A banner's message and the buttons whose handlers are given. */
function BannerRow({
  message,
  busy,
  error,
  onCalibrate,
  onTrackNow,
  trackTitle,
  onCancel,
  cancelling,
}: {
  message: string;
  busy: boolean;
  error: string | null;
  onCalibrate: (() => void) | undefined;
  onTrackNow: (() => void) | undefined;
  trackTitle?: string;
  onCancel: (() => void) | undefined;
  cancelling: boolean;
}) {
  return (
    <div className="court-tracking-banner">
      <div className="court-tracking-row">
        <span>{message}</span>
        <div className="court-tracking-actions">
          {onCalibrate && (
            <button type="button" className="button" data-court-control onClick={onCalibrate}>
              Open Calibrate
            </button>
          )}
          {onTrackNow && (
            <button
              type="button"
              className="button primary"
              data-court-control
              title={trackTitle}
              disabled={busy}
              onClick={onTrackNow}
            >
              Track now
            </button>
          )}
          {onCancel && (
            <button
              type="button"
              className="button"
              data-court-control
              disabled={busy || cancelling}
              onClick={onCancel}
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
