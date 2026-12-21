import { useId, useState } from "react";
import type { CameraView, ComputeBackend, PlaySegment, ReorderTrackingIn } from "../api/client";
import { formatLength } from "../lib/frames";
import { CLOUD_PHASE_LABELS } from "../lib/players";
import { segmentKey, VIEW_LABELS } from "../lib/segments";
import { COMPUTE_BACKEND_OPTIONS, setComputeBackend, useSettings } from "../lib/settings";
import { Card } from "./Card";
import { Fold } from "./Fold";
import { SplitAction, type SplitActionOption } from "./SplitAction";
import { StatusMark } from "./StatusMark";
import {
  type QueueItem,
  type QueueSpan,
  QueueAheadNote,
  queueOrder,
  STATUS_LABELS,
  spanLabel,
  spanSegment,
  useQueueReorder,
} from "./TrackingSpanList";

const BACKEND_ENTRIES: Record<ComputeBackend, SplitActionOption<ComputeBackend>> = {
  local: { value: "local", label: COMPUTE_BACKEND_OPTIONS.local },
  cloud: { value: "cloud", label: COMPUTE_BACKEND_OPTIONS.cloud },
};

const BACKEND_OPTIONS: readonly [
  SplitActionOption<ComputeBackend>,
  ...SplitActionOption<ComputeBackend>[],
] = [BACKEND_ENTRIES.local, BACKEND_ENTRIES.cloud];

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
  const [anchor, setAnchor] = useState<string | null>(null);

  const { ordered, waitingBy } = queueOrder(spans, queue);
  const rowDrag = useQueueReorder(waitingBy, busy, onReorder);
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
    const { waiting, position, movable, isDropTarget, dragProps } = rowDrag(span);
    const status = span.cancelling
      ? "Cancelling"
      : span.phase
        ? CLOUD_PHASE_LABELS[span.phase]
        : STATUS_LABELS[span.status];
    return (
      <div
        key={segmentKey(span)}
        className={`pq-row active${isDropTarget ? " drop-target" : ""}`}
        title={movable ? `Drag to reorder ${label}` : undefined}
        {...dragProps}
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
              <CancelIcon />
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
          className="pq-check"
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
              <StatusMark kind="failed" badge />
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
      <StatusMark kind="locked" />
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
        <SplitAction
          label={selected.length > 0 ? `Track ${selected.length} selected` : "Track selected"}
          disabled={busy || selected.length === 0}
          value={computeBackend}
          onValueChange={setComputeBackend}
          options={BACKEND_OPTIONS}
          selectLabel="Compute Backend"
          onAction={(backend) => onTrack(selected.map(spanSegment), backend, selection.clear)}
        />
      </div>
      <QueueAheadNote queue={queue} matchId={matchId} />
      {loaded && spans.length === 0 && <p className="empty">No Play Segments</p>}
      <div className="pq-cards">
        {cards.map((card) => {
          const picks = card.trackable.map((row) => row.span);
          const pickedHere = picks.filter(selection.isPicked).length;
          const allPicked = picks.length > 0 && pickedHere === picks.length;
          return (
            <Card
              key={card.view}
              header={card.label}
              summary={
                <>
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
                      <StatusMark kind="failed" decorative />
                      {card.failed}
                      <span className="visually-hidden"> failed</span>
                    </span>
                  )}
                </>
              }
              leading={
                <input
                  type="checkbox"
                  className="pq-check"
                  ref={(box) => {
                    if (box) box.indeterminate = pickedHere > 0 && !allPicked;
                  }}
                  aria-label={`Select every trackable ${card.label} Play Segment`}
                  checked={allPicked}
                  disabled={picks.length === 0}
                  onChange={() => selection.setMany(picks, !allPicked)}
                />
              }
              banner={
                card.allNeedCalibration ? (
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
                ) : undefined
              }
              open={card.open}
              onOpenChange={(next) => {
                if (!next) selection.setMany(picks, false);
                setOpenViews((views) => ({ ...views, [card.view]: next }));
              }}
              toggleLabel={`${card.label} Play Segments`}
            >
              {card.active.map((row) => activeRow(row.span))}
              {card.trackable.map((row) => trackableRow(row.span))}
              {card.locked.map((row) => row.kind === "locked" && lockedRow(row.span, row.reason))}
              {card.done.length > 0 && (
                <Fold
                  label={`${plural(card.done.length, "Play Segment")} tracked`}
                  leading={<StatusMark kind="done" decorative />}
                >
                  {card.done.map((row) => doneRow(row.span))}
                </Fold>
              )}
            </Card>
          );
        })}
      </div>
    </>
  );
}

function CancelIcon() {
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
