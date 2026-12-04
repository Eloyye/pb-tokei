import { useState } from "react";
import type {
  ComputeBackend,
  PlayerTrackingOut,
  PlayerTrackingSpanOut,
  PlaySegment,
  ReorderTrackingIn,
  TrackingItemOut,
} from "../api/client";
import { CLOUD_PHASE_LABELS } from "../lib/players";
import { VIEW_LABELS } from "../lib/segments";
import { COMPUTE_BACKEND_OPTIONS, setComputeBackend, useSettings } from "../lib/settings";

const STATUS_LABELS = {
  pending: "Untracked",
  queued: "Queued",
  running: "Running",
  done: "Done",
  error: "Error",
  cancelled: "Cancelled",
} satisfies Record<PlayerTrackingSpanOut["status"], string>;

const ON_BACKEND = { local: "", cloud: " on cloud" } satisfies Record<ComputeBackend, string>;

/** Items from other Matches ahead of this Match's first item on each Compute Backend. */
function otherMatchesAhead(queue: TrackingItemOut[], matchId: string, backend: ComputeBackend) {
  const items = queue.filter((item) => item.backend === backend);
  const first = items.findIndex((item) => item.match_id === matchId);
  return first === -1 ? items.length : first;
}

function aheadNote(count: number, backend: ComputeBackend) {
  const items = count === 1 ? "1 item" : `${count} items`;
  return `${items} from other Matches ahead${ON_BACKEND[backend]}`;
}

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
  const [dragging, setDragging] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const queue = tracking?.queue ?? [];
  const queueIndex = new Map(queue.map((item, index) => [item.id, index]));
  // Each Compute Backend keeps its own waiting order.
  const waitingOn = (backend: ComputeBackend) =>
    queue
      .filter((item) => item.status === "queued" && item.backend === backend)
      .map((item) => item.id);
  const waitingBy = { local: waitingOn("local"), cloud: waitingOn("cloud") };
  const spans = (tracking?.spans ?? []).toSorted(
    (a, b) =>
      (queueIndex.get(a.item_id ?? "") ?? queue.length) -
      (queueIndex.get(b.item_id ?? "") ?? queue.length),
  );
  const ahead = (["local", "cloud"] as const)
    .map((backend) => ({ backend, count: otherMatchesAhead(queue, matchId, backend) }))
    .filter(({ count }) => count > 0);
  const runningHere = spans.some((span) => span.status === "running" && span.backend !== "cloud");
  const onBackend = ON_BACKEND[computeBackend];
  const videoReady = tracking !== null && tracking.status !== "no_video";
  const ballItems = queue.filter((item) => item.match_id === matchId && item.task_kind === "ball");
  const ballSpans = tracking?.ball_spans ?? [];
  const ballTracked = ballSpans.filter((span) => span.tracked).length;
  const ballError = ballSpans.find((span) => span.error)?.error;
  const ballUntracked = ballTracked + ballItems.length < ballSpans.length;

  const canTrack = (span: PlayerTrackingSpanOut) =>
    span.mapped &&
    videoReady &&
    (span.status === "pending" ||
      span.status === "error" ||
      span.status === "cancelled" ||
      span.cancelling);

  const stopDrag = () => {
    setDragging(null);
    setDropTarget(null);
  };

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
      {ahead.length > 0 && (
        <output className="fit-summary tracking-queue-note">
          {ahead.map(({ backend, count }) => aheadNote(count, backend)).join(" · ")}
        </output>
      )}
      {tracking && spans.length === 0 && <p className="empty">No Play Segments</p>}
      {spans.length > 0 && (
        <ul className="players-spans" aria-label="Play Segments">
          {spans.map((span) => {
            const id = span.item_id;
            const backend = span.backend ?? "local";
            const waiting = waitingBy[backend];
            const position = id === null ? -1 : waiting.indexOf(id);
            const active = span.status === "queued" || span.status === "running";
            const movable = id !== null && position >= 0 && !busy;
            const canDrop =
              movable && dragging !== null && dragging !== id && waiting.includes(dragging);
            const label = `${VIEW_LABELS[span.camera_view]} · ${span.start_frame}–${span.end_frame}`;
            const trackReason = !videoReady
              ? "Download and convert footage first"
              : span.mapped
                ? undefined
                : "Needs a working Calibration";
            return (
              <li
                key={span.start_frame}
                className={`tracking-segment ${dropTarget === id && canDrop ? "drop-target" : ""}`}
              >
                <button
                  type="button"
                  draggable={movable}
                  title={movable ? `Seek or drag to reorder ${label}` : `Seek to ${label}`}
                  onClick={() => onSeek(span.start_frame)}
                  onDragOver={(event) => {
                    if (!canDrop) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "move";
                    setDropTarget(id);
                  }}
                  onDragLeave={(event) => {
                    if (
                      !(event.relatedTarget instanceof Node) ||
                      !event.currentTarget.contains(event.relatedTarget)
                    ) {
                      setDropTarget(null);
                    }
                  }}
                  onDrop={(event) => {
                    if (!canDrop) return;
                    event.preventDefault();
                    onReorder(dragging, {
                      relative_to: id,
                      placement: waiting.indexOf(dragging) < position ? "after" : "before",
                    });
                    stopDrag();
                  }}
                  onDragStart={(event) => {
                    if (!movable) return;
                    event.dataTransfer.setData("text/plain", id);
                    event.dataTransfer.effectAllowed = "move";
                    setDragging(id);
                  }}
                  onDragEnd={stopDrag}
                >
                  <span>{label}</span>
                  <span className="span-state">
                    {active && span.backend && (
                      <span className={`backend-tag ${span.backend}`}>
                        {COMPUTE_BACKEND_OPTIONS[span.backend]}
                      </span>
                    )}
                    <span className={`span-status ${span.status}`}>
                      {span.cancelling
                        ? "Cancelling"
                        : span.phase
                          ? CLOUD_PHASE_LABELS[span.phase]
                          : STATUS_LABELS[span.status]}
                      {position >= 0 && ` #${position + 1}`}
                    </span>
                  </span>
                </button>
                <div className="tracking-segment-actions">
                  {id !== null && active ? (
                    <button
                      type="button"
                      className="button"
                      disabled={busy || span.cancelling}
                      aria-label={`Cancel ${label}`}
                      onClick={() => onCancel(id)}
                    >
                      × Cancel
                    </button>
                  ) : (
                    span.status !== "done" && (
                      <button
                        type="button"
                        className="button"
                        disabled={busy || !canTrack(span)}
                        aria-label={`Track ${label}${onBackend}`}
                        title={trackReason}
                        onClick={() =>
                          onTrack(
                            {
                              start_frame: span.start_frame,
                              end_frame: span.end_frame,
                              camera_view: span.camera_view,
                            },
                            computeBackend,
                          )
                        }
                      >
                        + Track{onBackend}
                      </button>
                    )
                  )}
                  {id !== null && position >= 0 && (
                    <>
                      <button
                        type="button"
                        className="button"
                        disabled={busy || position === 0}
                        aria-label={`Move ${label} up`}
                        title="Move up"
                        onClick={() =>
                          onReorder(id, { relative_to: waiting[position - 1], placement: "before" })
                        }
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="button"
                        disabled={busy || position === waiting.length - 1}
                        aria-label={`Move ${label} down`}
                        title="Move down"
                        onClick={() =>
                          onReorder(id, { relative_to: waiting[position + 1], placement: "after" })
                        }
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        className="button"
                        disabled={busy || position === 0}
                        aria-label={`Move ${label} to front`}
                        onClick={() => onReorder(id, { relative_to: null, placement: "before" })}
                      >
                        Move to front
                      </button>
                    </>
                  )}
                </div>
                {span.error && <p className="fit-summary flagged">{span.error}</p>}
                {span.status !== "done" &&
                  span.status !== "queued" &&
                  span.status !== "running" &&
                  trackReason && <p className="fit-summary">{trackReason}</p>}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
