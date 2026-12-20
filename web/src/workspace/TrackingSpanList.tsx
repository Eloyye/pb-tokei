import { type DragEvent, type ReactNode, useState } from "react";
import type {
  CloudPhase,
  ComputeBackend,
  ReorderTrackingIn,
  TrackingItemOut,
  TrackingSpanOut,
} from "../api/client";
import { CLOUD_PHASE_LABELS } from "../lib/players";
import { VIEW_LABELS } from "../lib/segments";
import { COMPUTE_BACKEND_OPTIONS } from "../lib/settings";

/** Minimal span shape shared by Player Tracking, Ball Tracking, and Camera Motion rows. */
export interface QueueSpan extends Omit<TrackingSpanOut, "backend" | "phase"> {
  backend?: ComputeBackend | null;
  phase?: CloudPhase | null;
}

/** Minimal queue-item shape shared by local-only and cloud-capable tracking queues. */
export interface QueueItem extends Omit<TrackingItemOut, "backend" | "phase" | "task_kind"> {
  backend?: ComputeBackend | null;
  phase?: CloudPhase | null;
}

export const STATUS_LABELS = {
  pending: "Untracked",
  queued: "Queued",
  running: "Running",
  done: "Done",
  error: "Error",
  cancelled: "Cancelled",
} satisfies Record<QueueSpan["status"], string>;

export const ON_BACKEND = { local: "", cloud: " on cloud" } satisfies Record<
  ComputeBackend,
  string
>;

/** A span with no item waiting or running for it, so it can be tracked (again). */
export function untracked(span: QueueSpan): boolean {
  return (
    span.status === "pending" ||
    span.status === "error" ||
    span.status === "cancelled" ||
    span.cancelling
  );
}

export function spanSegment(span: QueueSpan) {
  return {
    start_frame: span.start_frame,
    end_frame: span.end_frame,
    camera_view: span.camera_view,
  };
}

export function spanLabel(span: QueueSpan): string {
  return `${VIEW_LABELS[span.camera_view]} · ${span.start_frame}–${span.end_frame}`;
}

/**
 * `spans` in the shared queue's order, and each Compute Backend's waiting item ids in their own
 * order.
 */
export function queueOrder<S extends QueueSpan>(spans: S[], queue: QueueItem[]) {
  const queueIndex = new Map(queue.map((item, index) => [item.id, index]));
  const waitingOn = (backend: ComputeBackend) =>
    queue
      .filter((item) => item.status === "queued" && (item.backend ?? "local") === backend)
      .map((item) => item.id);
  return {
    ordered: spans.toSorted(
      (a, b) =>
        (queueIndex.get(a.item_id ?? "") ?? queue.length) -
        (queueIndex.get(b.item_id ?? "") ?? queue.length),
    ),
    waitingBy: { local: waitingOn("local"), cloud: waitingOn("cloud") },
  };
}

/**
 * Drag-to-reorder among each Compute Backend's waiting items. Called per row, it gives the row its
 * waiting position, whether it can move, whether a drag hovers over it, and its drag props.
 */
export function useQueueReorder(
  waitingBy: Record<ComputeBackend, string[]>,
  busy: boolean,
  onReorder: (id: string, order: ReorderTrackingIn) => void,
) {
  const [dragging, setDragging] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);

  const stopDrag = () => {
    setDragging(null);
    setDropTarget(null);
  };

  return (span: QueueSpan) => {
    const id = span.item_id;
    const waiting = waitingBy[span.backend ?? "local"];
    const position = id === null ? -1 : waiting.indexOf(id);
    const movable = id !== null && position >= 0 && !busy;
    const canDrop = movable && dragging !== null && dragging !== id && waiting.includes(dragging);
    return {
      waiting,
      position,
      movable,
      isDropTarget: canDrop && dropTarget === id,
      dragProps: {
        draggable: movable,
        onDragStart: (event: DragEvent) => {
          if (!movable) return;
          event.dataTransfer.setData("text/plain", id);
          event.dataTransfer.effectAllowed = "move";
          setDragging(id);
        },
        onDragEnd: stopDrag,
        onDragOver: (event: DragEvent) => {
          if (!canDrop) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          setDropTarget(id);
        },
        onDragLeave: (event: DragEvent) => {
          if (
            !(event.relatedTarget instanceof Node) ||
            !event.currentTarget.contains(event.relatedTarget)
          ) {
            setDropTarget(null);
          }
        },
        onDrop: (event: DragEvent) => {
          if (!canDrop) return;
          event.preventDefault();
          onReorder(dragging, {
            relative_to: id,
            placement: waiting.indexOf(dragging) < position ? "after" : "before",
          });
          stopDrag();
        },
      },
    };
  };
}

/** Items from other Matches ahead of this Match's first item on each Compute Backend. */
function otherMatchesAhead(queue: QueueItem[], matchId: string, backend: ComputeBackend) {
  const items = queue.filter((item) => (item.backend ?? "local") === backend);
  const first = items.findIndex((item) => item.match_id === matchId);
  return first === -1 ? items.length : first;
}

function aheadNote(count: number, backend: ComputeBackend) {
  const items = count === 1 ? "1 item" : `${count} items`;
  return `${items} from other Matches ahead${ON_BACKEND[backend]}`;
}

/** How many items from other Matches wait ahead of this Match's first one, per Compute Backend. */
export function QueueAheadNote({ queue, matchId }: { queue: QueueItem[]; matchId: string }) {
  const ahead = (["local", "cloud"] as const)
    .map((backend) => ({ backend, count: otherMatchesAhead(queue, matchId, backend) }))
    .filter(({ count }) => count > 0);
  if (ahead.length === 0) return null;
  return (
    <output className="fit-summary tracking-queue-note">
      {ahead.map(({ backend, count }) => aheadNote(count, backend)).join(" · ")}
    </output>
  );
}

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
