import type { ReactNode } from "react";
import type { ReorderTrackingIn } from "../api/client";
import { CLOUD_PHASE_LABELS } from "../lib/players";
import { COMPUTE_BACKEND_OPTIONS } from "../lib/settings";
import {
  type QueueItem,
  type QueueSpan,
  QueueAheadNote,
  queueOrder,
  STATUS_LABELS,
  spanLabel,
  useQueueReorder,
} from "./PlaySegmentQueue";

/**
 * One tracking queue's Play Segments in queue order: status, Cancel, and reordering of waiting
 * items among the shared queue's items on the same Compute Backend.
 */
export function TrackingSpanList<S extends QueueSpan>({
  label,
  matchId,
  spans,
  queue,
  busy,
  onCancel,
  onReorder,
  onSeek,
  renderActions,
  statusLabel,
  note,
}: {
  label: string;
  matchId: string;
  spans: S[];
  queue: QueueItem[];
  busy: boolean;
  onCancel: (id: string) => void;
  onReorder: (id: string, order: ReorderTrackingIn) => void;
  onSeek: (frame: number) => void;
  /** Rendered inside the row's actions bar alongside Cancel and reorder controls. */
  renderActions?: (span: S, label: string) => ReactNode;
  /** Overrides the non-cancelling status text and appends an optional extra className. */
  statusLabel?: (span: S) => { text: string; className?: string } | undefined;
  note?: (span: S) => string | undefined;
}) {
  const { ordered, waitingBy } = queueOrder(spans, queue);
  const rowDrag = useQueueReorder(waitingBy, busy, onReorder);

  return (
    <>
      <QueueAheadNote queue={queue} matchId={matchId} />
      {ordered.length > 0 && (
        <ul className="players-spans" aria-label={label}>
          {ordered.map((span) => {
            const id = span.item_id;
            const { waiting, position, movable, isDropTarget, dragProps } = rowDrag(span);
            const active = span.status === "queued" || span.status === "running";
            const rowLabel = spanLabel(span);
            const rowNote = note?.(span);
            const customStatus = span.cancelling ? undefined : statusLabel?.(span);
            const statusText = span.cancelling
              ? "Cancelling"
              : (customStatus?.text ??
                (span.phase ? CLOUD_PHASE_LABELS[span.phase] : STATUS_LABELS[span.status]));
            const statusClass = customStatus?.className
              ? `span-status ${span.status} ${customStatus.className}`
              : `span-status ${span.status}`;
            const extraActions = renderActions?.(span, rowLabel);
            const hasActions =
              (id !== null && (active || position >= 0)) ||
              (extraActions !== undefined && extraActions !== null && extraActions !== false);
            return (
              <li
                key={span.start_frame}
                className={`tracking-segment ${isDropTarget ? "drop-target" : ""}`}
              >
                <div className="tracking-segment-head">
                  <button
                    type="button"
                    title={movable ? `Seek or drag to reorder ${rowLabel}` : `Seek to ${rowLabel}`}
                    onClick={() => onSeek(span.start_frame)}
                    {...dragProps}
                  >
                    <span>{rowLabel}</span>
                    <span className="span-state">
                      {active && span.backend && (
                        <span className={`backend-tag ${span.backend}`}>
                          {COMPUTE_BACKEND_OPTIONS[span.backend]}
                        </span>
                      )}
                      <span className={statusClass}>
                        {statusText}
                        {position >= 0 && ` #${position + 1}`}
                      </span>
                    </span>
                  </button>
                </div>
                {hasActions && (
                  <div className="tracking-segment-actions">
                    {id !== null && active && (
                      <button
                        type="button"
                        className="button"
                        disabled={busy || span.cancelling}
                        aria-label={`Cancel ${rowLabel}`}
                        onClick={() => onCancel(id)}
                      >
                        × Cancel
                      </button>
                    )}
                    {id !== null && position >= 0 && (
                      <>
                        <button
                          type="button"
                          className="button"
                          disabled={busy || position === 0}
                          aria-label={`Move ${rowLabel} up`}
                          title="Move up"
                          onClick={() =>
                            onReorder(id, {
                              relative_to: waiting[position - 1],
                              placement: "before",
                            })
                          }
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="button"
                          disabled={busy || position === waiting.length - 1}
                          aria-label={`Move ${rowLabel} down`}
                          title="Move down"
                          onClick={() =>
                            onReorder(id, {
                              relative_to: waiting[position + 1],
                              placement: "after",
                            })
                          }
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          className="button"
                          disabled={busy || position === 0}
                          aria-label={`Move ${rowLabel} to front`}
                          onClick={() => onReorder(id, { relative_to: null, placement: "before" })}
                        >
                          Move to front
                        </button>
                      </>
                    )}
                    {extraActions}
                  </div>
                )}
                {span.error && <p className="fit-summary flagged">{span.error}</p>}
                {rowNote && <p className="fit-summary">{rowNote}</p>}
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
