import { useEffect, useRef, useState } from "react";
import {
  type CloudBatchEstimate,
  type CloudTrackEstimateIn,
  estimateCloudPlayerTracking,
  type PlaySegment,
  type TaskKind,
} from "../api/client";
import { formatDuration, formatEstimateBasis, formatUsd } from "../lib/cloudCost";
import { segmentKey, VIEW_LABELS } from "../lib/segments";

/**
 * What a cloud run would track: one Task Kind on the listed Play Segments, or on all its untracked
 * ones when `segments` is null, with the playhead's Play Segment first.
 */
export type CloudTrackTarget = {
  taskKind: TaskKind;
  segments: PlaySegment[] | null;
  priorityFrame: number | null;
};

type EstimateLoad =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "loaded"; estimate: CloudBatchEstimate };

type SubmitState = { kind: "idle" } | { kind: "submitting" } | { kind: "error"; message: string };

const ALL_UNTRACKED = {
  player_layer1: "All untracked mapped Play Segments",
  ball: "Ball on all untracked Play Segments",
  ball_events: "Contacts and bounces on every Play Segment with the ball and Players tracked",
} satisfies Record<TaskKind, string>;

const NONE_READY = {
  player_layer1: "No untracked mapped Play Segments are ready to run on cloud.",
  ball: "No untracked Play Segments are ready to run on cloud.",
  ball_events: "No Play Segments are waiting. Track the ball and the Players first.",
} satisfies Record<TaskKind, string>;

const TITLES = {
  player_layer1: "Track Players on cloud",
  ball: "Track ball on cloud",
  ball_events: "Find contacts and bounces on cloud",
} satisfies Record<TaskKind, string>;

const TARGET_PREFIX = {
  player_layer1: "",
  ball: "Ball on ",
  ball_events: "Contacts and bounces on ",
} satisfies Record<TaskKind, string>;

function estimateRequest(target: CloudTrackTarget): CloudTrackEstimateIn {
  return {
    task_kind: target.taskKind,
    segments: target.segments,
    priority_frame: target.priorityFrame,
  };
}

function targetKey(matchId: string, target: CloudTrackTarget): string {
  const segments = target.segments?.map(segmentKey).join(",") ?? "all";
  return `${matchId}:${target.taskKind}:${target.priorityFrame}:${segments}`;
}

function targetDescription({ taskKind, segments }: CloudTrackTarget): string {
  if (segments === null) return ALL_UNTRACKED[taskKind];
  const [only] = segments;
  const what =
    segments.length === 1 && only
      ? `${VIEW_LABELS[only.camera_view]} · ${only.start_frame}–${only.end_frame}`
      : `${segments.length} selected Play Segments`;
  return `${TARGET_PREFIX[taskKind]}${what}`;
}

function EstimateSummary({ estimate }: { estimate: CloudBatchEstimate }) {
  const segmentsLabel = `${estimate.segment_count} ${estimate.segment_count === 1 ? "Play Segment" : "Play Segments"}`;
  const framesLabel = `${estimate.frames.toLocaleString("en-US")} sampled ${estimate.frames === 1 ? "frame" : "frames"}`;
  const coldStartNote =
    estimate.cold_start_seconds > 0
      ? ` (includes ~${formatDuration(estimate.cold_start_seconds)} cold start)`
      : "";

  return (
    <dl className="cloud-estimate-list">
      <div className="cloud-estimate-row">
        <dt>Batch</dt>
        <dd>
          {segmentsLabel} · {framesLabel}
        </dd>
      </div>
      {estimate.skipped_segments > 0 && (
        <div className="cloud-estimate-row">
          <dt>Skipped</dt>
          <dd>
            {estimate.skipped_segments} already tracked or active{" "}
            {estimate.skipped_segments === 1 ? "Play Segment" : "Play Segments"}
          </dd>
        </div>
      )}
      <div className="cloud-estimate-row">
        <dt>Estimated cost</dt>
        <dd className={`cloud-estimate-cost mono${estimate.refused ? " over-limit" : ""}`}>
          {formatUsd(estimate.estimated_cost_usd)}
        </dd>
      </div>
      <div className="cloud-estimate-row">
        <dt>Estimated time</dt>
        <dd>
          {formatDuration(estimate.estimated_wall_seconds)}
          {coldStartNote && <span className="cloud-estimate-note">{coldStartNote}</span>}
        </dd>
      </div>
      <div className="cloud-estimate-row">
        <dt>Estimate basis</dt>
        <dd>{formatEstimateBasis(estimate)}</dd>
      </div>
      <div className="cloud-estimate-row">
        <dt>Per-batch limit</dt>
        <dd className="mono">{formatUsd(estimate.max_batch_cost_usd)}</dd>
      </div>
    </dl>
  );
}

export function CloudTrackConfirmDialog({
  matchId,
  target,
  onConfirm,
  onOpenSettings,
  onClose,
}: {
  matchId: string;
  target: CloudTrackTarget;
  onConfirm: () => Promise<string | null>;
  onOpenSettings: () => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const mountedRef = useRef(true);
  const closedRef = useRef(false);
  const requestKey = targetKey(matchId, target);
  const [loaded, setLoaded] = useState<{
    key: string;
    state: Exclude<EstimateLoad, { kind: "loading" }>;
  } | null>(null);
  const [submitState, setSubmitState] = useState<{ key: string; state: SubmitState } | null>(null);

  const load: EstimateLoad = loaded?.key === requestKey ? loaded.state : { kind: "loading" };
  const submit: SubmitState =
    submitState?.key === requestKey ? submitState.state : { kind: "idle" };
  const submitting = submit.kind === "submitting";

  useEffect(() => {
    mountedRef.current = true;
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    estimateCloudPlayerTracking(matchId, estimateRequest(target), controller.signal)
      .then((estimate) => {
        if (!controller.signal.aborted) {
          setLoaded({ key: requestKey, state: { kind: "loaded", estimate } });
        }
      })
      .catch((caught: unknown) => {
        if (controller.signal.aborted) return;
        setLoaded({
          key: requestKey,
          state: {
            kind: "error",
            message: caught instanceof Error ? caught.message : "Could not estimate cloud cost.",
          },
        });
      });
    return () => {
      controller.abort();
    };
  }, [matchId, target, requestKey]);

  const finishClose = () => {
    if (closedRef.current) return;
    closedRef.current = true;
    if (dialogRef.current?.open) dialogRef.current.close();
    onClose();
  };

  const close = () => {
    if (submitting) return;
    finishClose();
  };

  const openSettings = () => {
    close();
    onOpenSettings();
  };

  const handleConfirm = async () => {
    if (
      submitting ||
      load.kind !== "loaded" ||
      load.estimate.refused ||
      load.estimate.segment_count === 0
    ) {
      return;
    }
    setSubmitState({ key: requestKey, state: { kind: "submitting" } });
    try {
      const error = await onConfirm();
      if (!mountedRef.current) return;
      if (error === null) {
        finishClose();
      } else {
        setSubmitState({ key: requestKey, state: { kind: "error", message: error } });
      }
    } catch (caught) {
      if (!mountedRef.current) return;
      setSubmitState({
        key: requestKey,
        state: {
          kind: "error",
          message: caught instanceof Error ? caught.message : "Could not start cloud tracking.",
        },
      });
    }
  };

  const gpuLabel = load.kind === "loaded" ? `Modal ${load.estimate.gpu}` : null;

  return (
    <dialog
      ref={dialogRef}
      className="sheet-card edit-dialog cloud-confirm-dialog"
      aria-labelledby="cloud-track-confirm-title"
      onClose={() => {
        if (!closedRef.current) {
          closedRef.current = true;
          onClose();
        }
      }}
      onCancel={(event) => {
        if (submitting) event.preventDefault();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.defaultPrevented) {
          event.preventDefault();
          close();
        }
      }}
      onKeyUp={(event) => event.stopPropagation()}
    >
      <header>
        <h2 id="cloud-track-confirm-title">{TITLES[target.taskKind]}</h2>
        {gpuLabel && <span className="cloud-confirm-gpu mono">{gpuLabel}</span>}
      </header>
      <div className="edit-dialog-body">
        <p className="edit-dialog-scope">{targetDescription(target)}</p>

        {load.kind === "loading" && (
          <>
            <p className="cloud-confirm-status" aria-live="polite">
              Estimating cloud cost…
            </p>
            <div className="edit-dialog-actions">
              <button type="button" className="button" onClick={close}>
                Cancel
              </button>
            </div>
          </>
        )}

        {load.kind === "error" && (
          <>
            <p className="cloud-confirm-alert" role="alert">
              {load.message}
            </p>
            <div className="edit-dialog-actions">
              <button type="button" className="button" onClick={close}>
                Close
              </button>
            </div>
          </>
        )}

        {load.kind === "loaded" && load.estimate.segment_count === 0 && (
          <>
            <p className="cloud-confirm-status">
              {load.estimate.skipped_segments > 0
                ? "All requested Play Segments are already tracked or active in the queue."
                : NONE_READY[target.taskKind]}
            </p>
            <div className="edit-dialog-actions">
              <button type="button" className="button" onClick={close}>
                Close
              </button>
            </div>
          </>
        )}

        {load.kind === "loaded" && load.estimate.segment_count > 0 && load.estimate.refused && (
          <>
            <EstimateSummary estimate={load.estimate} />
            <p className="cloud-confirm-alert" role="alert">
              {load.estimate.refusal_reason ??
                `Estimated cloud cost (${formatUsd(load.estimate.estimated_cost_usd)}) exceeds the per-batch spending limit (${formatUsd(load.estimate.max_batch_cost_usd)}). Raise the per-batch limit in Settings > Cloud GPU to run this batch.`}
            </p>
            <div className="edit-dialog-actions">
              <button type="button" className="button primary" onClick={openSettings}>
                Open Settings
              </button>
              <button type="button" className="button" onClick={close}>
                Close
              </button>
            </div>
          </>
        )}

        {load.kind === "loaded" && load.estimate.segment_count > 0 && !load.estimate.refused && (
          <>
            <EstimateSummary estimate={load.estimate} />
            {submit.kind === "error" && (
              <p className="cloud-confirm-alert" role="alert">
                {submit.message}
              </p>
            )}
            <div className="edit-dialog-actions">
              <button
                type="button"
                className="button primary"
                disabled={submitting}
                onClick={() => void handleConfirm()}
              >
                {submitting
                  ? "Starting…"
                  : target.taskKind === "ball_events"
                    ? "Find on cloud"
                    : "Track on cloud"}
              </button>
              <button type="button" className="button" disabled={submitting} onClick={close}>
                Cancel
              </button>
            </div>
          </>
        )}
      </div>
    </dialog>
  );
}
