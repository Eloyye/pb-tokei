import { type DragEvent, type ReactNode, useId, useState } from "react";
import type { CameraView, ComputeBackend, PlaySegment, ReorderTrackingIn } from "../api/client";
import { formatLength } from "../lib/frames";
import { CLOUD_PHASE_LABELS } from "../lib/players";
import { segmentKey, VIEW_LABELS } from "../lib/segments";
import { COMPUTE_BACKEND_OPTIONS, setComputeBackend, useSettings } from "../lib/settings";
import {
  type QueueItem,
  type QueueSpan,
  QueueAheadNote,
  queueOrder,
  STATUS_LABELS,
  spanLabel,
  spanSegment,
} from "./TrackingSpanList";

/** Why an untracked Play Segment can't be tracked yet. */
export type LockReason = "footage" | "calibration";

const LOCK_TEXT = {
  footage: "Download and convert footage first",
  calibration: "Needs a working Calibration",
} satisfies Record<LockReason, string>;

type Row<S> =
  | { kind: "active" | "trackable" | "done"; span: S }
  | { kind: "locked"; span: S; reason: LockReason };

const STATUS_KIND = {
  queued: "active",
  running: "active",
  done: "done",
  pending: "untracked",
  error: "untracked",
  cancelled: "untracked",
} as const satisfies Record<QueueSpan["status"], "active" | "done" | "untracked">;

function toRow<S extends QueueSpan>(span: S, lockReason: (span: S) => LockReason | null): Row<S> {
  const kind = STATUS_KIND[span.status];
  if (kind !== "untracked") return { kind, span };
  const reason = lockReason(span);
  return reason ? { kind: "locked", span, reason } : { kind: "trackable", span };
}

const byStart = <S extends QueueSpan>(a: Row<S>, b: Row<S>) =>
  a.span.start_frame - b.span.start_frame;

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * The rows the operator ticked, kept only in the calling panel. Each newly loaded status object
 * (compared by identity) drops the rows `selectable` no longer allows, so a row that is queued and
 * comes back untracked returns unticked. A null status is a reload in flight and leaves the
 * selection alone.
 */
function useSpanSelection<S extends QueueSpan>(
  loaded: object | null,
  spans: S[],
  selectable: (span: S) => boolean,
) {
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const [prunedFor, setPrunedFor] = useState(loaded);
  if (loaded !== null && loaded !== prunedFor) {
    setPrunedFor(loaded);
    const keep = new Set(spans.filter(selectable).map(segmentKey));
    setPicked((current) => new Set([...current].filter((key) => keep.has(key))));
  }
  return {
    selected: spans.filter((span) => picked.has(segmentKey(span))),
    isPicked: (span: S) => picked.has(segmentKey(span)),
    setMany: (many: S[], on: boolean) =>
      setPicked((current) => {
        const next = new Set(current);
        for (const span of many) {
          if (on) next.add(segmentKey(span));
          else next.delete(segmentKey(span));
        }
        return next;
      }),
    clear: () => setPicked(new Set()),
  };
}

/**
 * Calibrate's Players and Ball tracking queue: one card per Camera View, with work in progress
 * first, then Play Segments that can be tracked, then locked ones, and tracked ones folded away.
 */
export function PlaySegmentQueue<S extends QueueSpan>({
  title,
  matchId,
  loaded,
  spans,
  queue,
  progress,
  busy,
  lockReason,
  onTrack,
  onCancel,
  onReorder,
  onSeek,
  onCalibrate,
}: {
  /** The tracking this queue runs, as the all-locked banner names it. */
  title: string;
  matchId: string;
  /** The status object the spans came from; null while it loads. */
  loaded: object | null;
  spans: S[];
  queue: QueueItem[];
  /** Sample progress of the local item that is running. */
  progress: number;
  busy: boolean;
  lockReason: (span: S) => LockReason | null;
  /** `onQueued` runs once the segments are queued. */
  onTrack: (segments: PlaySegment[], backend: ComputeBackend, onQueued: () => void) => void;
  onCancel: (id: string) => void;
  onReorder: (id: string, order: ReorderTrackingIn) => void;
  onSeek: (frame: number) => void;
  onCalibrate?: (frame: number) => void;
}) {
  const { computeBackend } = useSettings();
  const idPrefix = useId();
  const [openViews, setOpenViews] = useState<Partial<Record<CameraView, boolean>>>({});
  const [doneOpen, setDoneOpen] = useState<Partial<Record<CameraView, boolean>>>({});
  const [anchor, setAnchor] = useState<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);

  const { ordered, waitingBy } = queueOrder(spans, queue);
  const rows = ordered.map((span) => toRow(span, lockReason));
  const trackable = new Set(rows.filter((row) => row.kind === "trackable").map((row) => row.span));
  const selection = useSpanSelection(loaded, spans, (span) => trackable.has(span));

  const cards = (Object.keys(VIEW_LABELS) as CameraView[]).flatMap((view) => {
    const own = rows.filter((row) => row.span.camera_view === view);
    if (own.length === 0) return [];
    const of = (kind: Row<S>["kind"]) => own.filter((row) => row.kind === kind);
    const locked = of("locked");
    const needCalibration = locked.filter(
      (row) => row.kind === "locked" && row.reason === "calibration",
    );
    const allNeedCalibration = needCalibration.length === own.length;
    return [
      {
        view,
        label: VIEW_LABELS[view],
        total: own.length,
        active: of("active"),
        trackable: of("trackable").toSorted(byStart),
        locked: locked.toSorted(byStart),
        done: of("done").toSorted(byStart),
        needCalibration: needCalibration.length,
        allNeedCalibration,
        failed: own.filter((row) => row.span.status === "error").length,
        open: openViews[view] ?? !allNeedCalibration,
      },
    ];
  });
  const onScreen = cards.flatMap((card) =>
    card.open ? card.trackable.map((row) => row.span) : [],
  );
  const selected = selection.selected;

  const pick = (span: S, shift: boolean) => {
    const on = !selection.isPicked(span);
    const from = onScreen.findIndex((other) => segmentKey(other) === anchor);
    const to = onScreen.indexOf(span);
    selection.setMany(
      shift && from >= 0 && to >= 0
        ? onScreen.slice(Math.min(from, to), Math.max(from, to) + 1)
        : [span],
      on,
    );
    setAnchor(segmentKey(span));
  };

  const stopDrag = () => {
    setDragging(null);
    setDropTarget(null);
  };

  const seekButton = (span: S) => (
    <button
      type="button"
      className="pq-time"
      title={`Seek to ${spanLabel(span)}`}
      onClick={() => onSeek(span.start_frame)}
    >
      {formatLength(span.start_frame)}
    </button>
  );

  const range = (span: S) => (
    <span className="pq-range mono">
      {span.start_frame}–{span.end_frame}
    </span>
  );

  const activeRow = (span: S) => {
    const id = span.item_id;
    const label = spanLabel(span);
    const backend = span.backend ?? "local";
    const waiting = waitingBy[backend];
    const position = id === null ? -1 : waiting.indexOf(id);
    const movable = id !== null && position >= 0 && !busy;
    const canDrop = movable && dragging !== null && dragging !== id && waiting.includes(dragging);
    const status = span.cancelling
      ? "Cancelling"
      : span.phase
        ? CLOUD_PHASE_LABELS[span.phase]
        : STATUS_LABELS[span.status];
    const dropProps = {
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
    };
    return (
      <div
        key={segmentKey(span)}
        className={`pq-row active${dropTarget === id && canDrop ? " drop-target" : ""}`}
        draggable={movable}
        title={movable ? `Drag to reorder ${label}` : undefined}
        onDragStart={(event) => {
          if (!movable) return;
          event.dataTransfer.setData("text/plain", id);
          event.dataTransfer.effectAllowed = "move";
          setDragging(id);
        }}
        onDragEnd={stopDrag}
        {...dropProps}
      >
        <span />
        {seekButton(span)}
        <span className="pq-detail">
          {range(span)}
          {span.status === "running" && (
            <progress
              aria-label={`${label} progress`}
              className="fetch-bar"
              value={backend === "cloud" ? undefined : progress}
              max={100}
            />
          )}
        </span>
        <span className="pq-end">
          <span className={`backend-tag ${backend}`}>{COMPUTE_BACKEND_OPTIONS[backend]}</span>
          <span className={`pq-status ${span.status}`}>
            {status}
            {position >= 0 && ` #${position + 1}`}
          </span>
          {id !== null && position >= 0 && (
            <>
              <button
                type="button"
                className="pq-icon"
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
                className="pq-icon"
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
                className="pq-icon"
                disabled={busy || position === 0}
                aria-label={`Move ${label} to front`}
                title="Move to front"
                onClick={() => onReorder(id, { relative_to: null, placement: "before" })}
              >
                ⤒
              </button>
            </>
          )}
          {id !== null && (
            <button
              type="button"
              className="pq-icon"
              disabled={busy || span.cancelling}
              aria-label={`Cancel ${label}`}
              title="Cancel"
              onClick={() => onCancel(id)}
            >
              <CrossIcon />
            </button>
          )}
        </span>
      </div>
    );
  };

  const trackableRow = (span: S) => {
    const on = selection.isPicked(span);
    return (
      <div key={segmentKey(span)} className={`pq-row pickable${on ? " on" : ""}`}>
        <input
          id={`${idPrefix}${segmentKey(span)}`}
          type="checkbox"
          aria-label={`Select ${spanLabel(span)}`}
          checked={on}
          onChange={(event) =>
            pick(span, event.nativeEvent instanceof MouseEvent && event.nativeEvent.shiftKey)
          }
        />
        {seekButton(span)}
        <label htmlFor={`${idPrefix}${segmentKey(span)}`} className="pq-hit">
          <span className="pq-detail">
            {range(span)}
            {span.error && <span className="pq-error">{span.error}</span>}
          </span>
          <span className="pq-end">
            {span.status === "error" ? (
              <span className="pq-failed" title="Failed">
                <CrossIcon />
                <span className="visually-hidden">Failed</span>
              </span>
            ) : (
              <span className="pq-length mono">
                {formatLength(span.end_frame - span.start_frame + 1)}
              </span>
            )}
          </span>
        </label>
      </div>
    );
  };

  const lockedRow = (span: S, reason: LockReason) => (
    <div key={segmentKey(span)} className="pq-row locked">
      <LockIcon />
      {seekButton(span)}
      <span className="pq-detail">
        {range(span)}
        <span className="pq-reason">{LOCK_TEXT[reason]}</span>
      </span>
      <span className="pq-end">
        {reason === "calibration" && onCalibrate && (
          <button
            type="button"
            className="pq-calibrate"
            onClick={() => onCalibrate(span.start_frame)}
          >
            Calibrate
          </button>
        )}
      </span>
    </div>
  );

  const doneRow = (span: S) => (
    <div key={segmentKey(span)} className="pq-row done">
      <span />
      {seekButton(span)}
      <span className="pq-detail">{range(span)}</span>
      <span className="pq-end">
        <span className="pq-status done">Done</span>
      </span>
    </div>
  );

  return (
    <>
      <div className="pq-toolbar">
        <span className="pq-quick">
          <button
            type="button"
            className="pq-link"
            disabled={onScreen.length === 0}
            onClick={() => selection.setMany(onScreen, true)}
          >
            Select all
          </button>
          <span aria-hidden="true">·</span>
          <button
            type="button"
            className="pq-link"
            disabled={selected.length === 0}
            onClick={selection.clear}
          >
            None
          </button>
        </span>
        <span className="pq-split">
          <button
            type="button"
            className="pq-track"
            disabled={busy || selected.length === 0}
            onClick={() => onTrack(selected.map(spanSegment), computeBackend, selection.clear)}
          >
            {selected.length > 0 ? `Track ${selected.length} selected` : "Track selected"}
          </button>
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
        </span>
      </div>
      <QueueAheadNote queue={queue} matchId={matchId} />
      {loaded && spans.length === 0 && <p className="empty">No Play Segments</p>}
      <div className="pq-cards">
        {cards.map((card) => {
          const picks = card.trackable.map((row) => row.span);
          const pickedHere = picks.filter(selection.isPicked).length;
          const allPicked = picks.length > 0 && pickedHere === picks.length;
          const showDone = doneOpen[card.view] ?? false;
          return (
            <section key={card.view} className="pq-card" aria-label={card.label}>
              <div className="pq-card-head">
                <input
                  type="checkbox"
                  ref={(box) => {
                    if (box) box.indeterminate = pickedHere > 0 && !allPicked;
                  }}
                  aria-label={`Select every trackable ${card.label} Play Segment`}
                  checked={allPicked}
                  disabled={picks.length === 0}
                  onChange={() => selection.setMany(picks, !allPicked)}
                />
                <span className="pq-card-title">
                  <span>{card.label}</span>
                  <span className="pq-card-meta">
                    {plural(card.total, "Play Segment")} · {card.done.length} tracked
                    {pickedHere > 0 && ` · ${pickedHere} selected`}
                    {card.needCalibration > 0 && !card.allNeedCalibration && (
                      <span className="pq-warn">
                        {" "}
                        · {card.needCalibration} need{card.needCalibration === 1 ? "s" : ""}{" "}
                        Calibration
                      </span>
                    )}
                    {card.failed > 0 && (
                      <span className="pq-fail">
                        {" · "}
                        <CrossIcon />
                        {card.failed}
                        <span className="visually-hidden"> failed</span>
                      </span>
                    )}
                  </span>
                </span>
                <button
                  type="button"
                  className="pq-icon"
                  aria-label={`${card.label} Play Segments`}
                  aria-expanded={card.open}
                  onClick={() => {
                    if (card.open) selection.setMany(picks, false);
                    setOpenViews((views) => ({ ...views, [card.view]: !card.open }));
                  }}
                >
                  <Chevron open={card.open} />
                </button>
              </div>
              {card.allNeedCalibration && (
                <div className="pq-banner">
                  <span>
                    No working {card.label} Calibration yet, so {title} can’t map any of its{" "}
                    {plural(card.total, "Play Segment")}.
                  </span>
                  {onCalibrate && (
                    <button
                      type="button"
                      className="button"
                      onClick={() => onCalibrate(card.locked[0]!.span.start_frame)}
                    >
                      Calibrate
                    </button>
                  )}
                </div>
              )}
              <Fold open={card.open}>
                {card.active.map((row) => activeRow(row.span))}
                {card.trackable.map((row) => trackableRow(row.span))}
                {card.locked.map((row) => row.kind === "locked" && lockedRow(row.span, row.reason))}
                {card.done.length > 0 && (
                  <>
                    <button
                      type="button"
                      className="pq-done-bar"
                      aria-expanded={showDone}
                      onClick={() => setDoneOpen((views) => ({ ...views, [card.view]: !showDone }))}
                    >
                      <TickIcon />
                      <span className="pq-done-text">
                        {plural(card.done.length, "Play Segment")} tracked
                      </span>
                      <span className="pq-done-toggle">
                        {showDone ? "Hide" : "Show"}
                        <Chevron open={showDone} />
                      </span>
                    </button>
                    <Fold open={showDone}>{card.done.map((row) => doneRow(row.span))}</Fold>
                  </>
                )}
              </Fold>
            </section>
          );
        })}
      </div>
    </>
  );
}

/** Animates open and shut; shut, its content leaves the tab order and the accessibility tree. */
function Fold({ open, children }: { open: boolean; children: ReactNode }) {
  return (
    <div className={`pq-fold${open ? " open" : ""}`} aria-hidden={!open} inert={!open}>
      <div>{children}</div>
    </div>
  );
}

function Chevron({ open }: { open: boolean }) {
  return (
    <svg
      className={`pq-chevron${open ? " open" : ""}`}
      width="12"
      height="12"
      viewBox="0 0 14 14"
      fill="none"
      aria-hidden="true"
    >
      <path d="M3.5 5.5l3.5 3.5 3.5-3.5" stroke="currentColor" strokeWidth="1.6" />
    </svg>
  );
}

function CrossIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
      <path
        d="M2.5 2.5l5 5M7.5 2.5l-5 5"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  );
}

function TickIcon() {
  return (
    <svg
      className="pq-tick"
      width="14"
      height="14"
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden="true"
    >
      <path d="M2.5 6.2l2.3 2.3 4.7-4.8" stroke="currentColor" strokeWidth="1.8" />
    </svg>
  );
}

function LockIcon() {
  return (
    <svg
      className="pq-lock"
      width="16"
      height="16"
      viewBox="0 0 18 18"
      fill="none"
      aria-hidden="true"
    >
      <rect x="4" y="8" width="10" height="7" rx="1.5" stroke="currentColor" strokeWidth="1.5" />
      <path d="M6.5 8V6a2.5 2.5 0 015 0v2" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}
