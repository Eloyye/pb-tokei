import { CalibrateSection } from "./CalibrateSection";
import type { ReactNode } from "react";
import type {
  Calibration,
  CalibrationOut,
  CameraMotionOut,
  CameraView,
  Landmark,
  PlaySegment,
  ReorderTrackingIn,
  UnmappedRangeOut,
} from "../api/client";
import {
  autoDetectSummary,
  courtPoint,
  currentFit,
  isCarriedOver,
  isInFramePoint,
  landmarkCounts,
  LANDMARK_ERROR_WARNING_FT,
  LANDMARKS,
  landmarkLabel,
  MIN_LANDMARKS_FOR_FIT,
  type Point,
  reuseBlocker,
} from "../lib/calibrations";
import { formatLength } from "../lib/frames";
import { VIEW_LABELS } from "../lib/segments";
import { Card } from "./Card";
import { Fold } from "./Fold";
import { Panel, PanelTitle } from "./Panel";
import { PlaySegmentQueue, plural } from "./PlaySegmentQueue";
import { StatusMark } from "./StatusMark";
import { useSessionFoldState } from "./useSessionFoldState";

const CALIBRATE_TABS = ["landmarks", "players", "ball"] as const;

const LANDMARKS_CARD_OPEN_KEY = "pb-tokei:landmarks-card-open";
const DEFAULT_LANDMARKS_CARD_OPEN = {
  "main-calibrations": true,
  "sideline-calibrations": true,
} as const;

const CALIBRATION_VIEWS: readonly {
  view: CameraView;
  cardKey: keyof typeof DEFAULT_LANDMARKS_CARD_OPEN;
}[] = [
  { view: "main", cardKey: "main-calibrations" },
  { view: "sideline", cardKey: "sideline-calibrations" },
];

type FitHeaderStatus =
  | { tone: "ok"; label: string }
  | { tone: "warn"; label: string }
  | { tone: "neutral"; label: string };

type LandmarkDotState =
  | { kind: "not_visible" }
  | { kind: "remaining"; clickVideo: boolean }
  | { kind: "unmapped"; frame: number; carried: boolean }
  | {
      kind: "placed";
      frame: number;
      otherFrame: boolean;
      carried: boolean;
      errorFt: number | null;
      offCourt: boolean;
      needsAttention: boolean;
      leaveOneOut: boolean;
    };

/**
 * Auto-detect on the Calibration in effect, for this session: running, what the last run did, or
 * why it failed. Workspace drops it when the Calibration changes or a new run starts.
 */
export type AutoDetectStatus =
  | { state: "running"; frame: number }
  | {
      state: "done";
      frame: number;
      /** How many remaining Landmarks were placed, and marked not visible as out of shot. */
      placed: number;
      notVisible: number;
      /** The remaining Landmarks left for the operator to click. */
      left: Landmark[];
      /** Where the court fit expects each left Landmark on `frame`, if inside it. */
      expected: Partial<Record<Landmark, Point>>;
      /** Whether Undo can put the Calibration back as it was before. */
      undoable: boolean;
    }
  | { state: "failed"; frame: number }
  | { state: "error"; frame: number; message: string };
export type CalibrateTab = (typeof CALIBRATE_TABS)[number];

const TAB_LABELS = {
  landmarks: "Landmarks",
  players: "Players",
  ball: "Ball",
} satisfies Record<CalibrateTab, string>;

/**
 * Calibrate's right column: `Landmarks | Players | Ball` tab switch. Under `Landmarks`, shows
 * the Calibration in effect at the playhead and all Calibrations of each Camera View; under
 * `Players` and `Ball`, renders that tab's tracking panel.
 */
export function CalibrationPanel({
  matchId,
  focused,
  frame,
  segment,
  calibration,
  calibrations,
  fits,
  motion,
  motionBusy = false,
  motionError = null,
  unmappedRange,
  selected,
  onSelect,
  onSeek,
  onDelete,
  onReuse,
  onReanchor,
  onMarkNotVisible,
  onClearLandmark,
  onConfirmLandmark,
  onConfirmAll,
  onCancelMotion,
  onReorderMotion,
  onRetryMotion,
  autoDetect = null,
  autoDetectUnavailable,
  onAutoDetect,
  onUndoAutoDetect,
  activeTab = "landmarks",
  onTabChange,
  playersPanel,
  ballPanel,
  trackingBanner,
}: {
  matchId: string;
  focused: boolean;
  frame: number;
  /** The Play Segment under the playhead. */
  segment: PlaySegment | undefined;
  /** The Calibration in effect there. */
  calibration: Calibration | undefined;
  calibrations: Calibration[];
  fits: Map<string, CalibrationOut>;
  motion: CameraMotionOut | null;
  motionBusy?: boolean;
  motionError?: string | null;
  /** The unmapped Camera Motion range at the playhead, if any. */
  unmappedRange: UnmappedRangeOut | undefined;
  selected: Landmark | null;
  onSelect: (landmark: Landmark) => void;
  onSeek: (frame: number) => void;
  onDelete: (view: CameraView, effectiveFrom: number) => void;
  /** Puts an earlier Calibration's points in effect from the current Play Segment's start. */
  onReuse: (source: Calibration) => void;
  /** Creates a new Calibration starting at the playhead frame to re-anchor Camera Motion. */
  onReanchor: () => void;
  /** Marks a Landmark as not visible in the active Calibration. */
  onMarkNotVisible: (landmark: Landmark) => void;
  /** Clears a placed or not-visible Landmark back to remaining. */
  onClearLandmark: (landmark: Landmark) => void;
  /** Confirms a placed Landmark from another frame onto the playhead frame. */
  onConfirmLandmark: (landmark: Landmark) => void;
  /** Confirms all off-frame Landmarks onto the playhead frame. */
  onConfirmAll: () => void;
  /** Cancels one waiting or running Camera Motion queue item. */
  onCancelMotion: (itemId: string) => void;
  /** Reorders one waiting Camera Motion queue item. */
  onReorderMotion: (itemId: string, order: ReorderTrackingIn) => void;
  /** Retries or tracks Camera Motion for one Play Segment. */
  onRetryMotion: (segment: PlaySegment) => void;
  /** Auto-detect's state on the Calibration in effect, if it ran or is running. */
  autoDetect?: AutoDetectStatus | null;
  /** Why Auto-detect can't run here (no converted video, say), if it can't. */
  autoDetectUnavailable?: string;
  /** Detects the remaining Landmarks on the current frame (A). */
  onAutoDetect: () => void;
  /** Puts the Calibration back as it was before Auto-detect. */
  onUndoAutoDetect: () => void;
  /** Active tab in the Calibrate right panel. */
  activeTab?: CalibrateTab;
  onTabChange?: (tab: CalibrateTab) => void;
  /** Content rendered when the `Players` tab is active. */
  playersPanel?: ReactNode;
  /** Content rendered when the `Ball` tab is active. */
  ballPanel?: ReactNode;
  trackingBanner?: ReactNode;
}) {
  const [cardOpen, setCardOpen] = useSessionFoldState(
    LANDMARKS_CARD_OPEN_KEY,
    DEFAULT_LANDMARKS_CARD_OPEN,
  );

  const fit = calibration && currentFit(fits, calibration);
  const counts = landmarkCounts(calibration);
  const notVisibleSet = new Set(calibration?.not_visible ?? []);
  const unmappedSet = new Set(fit?.unmapped_landmarks ?? []);
  const onRef = !calibration || frame === calibration.reference_frame;
  const carriedOverCount =
    calibration && segment
      ? Object.values(calibration.landmarks).filter(
          (p) => p && isCarriedOver(p.frame, calibration.reference_frame, segment),
        ).length
      : 0;
  const selectedPlaced = selected ? calibration?.landmarks[selected] : undefined;
  const leftForYou = new Set(autoDetect?.state === "done" ? autoDetect.left : []);
  const confirmableCount =
    calibration && onRef
      ? LANDMARKS.filter((lm) => {
          const placed = calibration.landmarks[lm];
          return (
            placed &&
            placed.frame !== calibration.reference_frame &&
            isInFramePoint(fit?.resolved_landmarks[lm])
          );
        }).length
      : 0;
  const canConfirmSelected = Boolean(
    onRef &&
    selected &&
    selectedPlaced &&
    selectedPlaced.frame !== frame &&
    isInFramePoint(fit?.resolved_landmarks[selected]),
  );

  const dotStates = segment
    ? new Map<Landmark, LandmarkDotState>(
        LANDMARKS.map((landmark) => [
          landmark,
          landmarkDotState(
            landmark,
            calibration,
            segment,
            fit,
            notVisibleSet,
            unmappedSet,
            leftForYou,
          ),
        ]),
      )
    : null;
  const selectedState = selected && dotStates ? dotStates.get(selected) : undefined;

  const tabs = onTabChange ? (
    <div role="tablist" aria-label="Calibrate" style={{ display: "flex" }}>
      {CALIBRATE_TABS.map((t) => (
        <button
          key={t}
          type="button"
          role="tab"
          aria-selected={activeTab === t}
          className={`panel-tab ${activeTab === t ? "active" : ""}`}
          onClick={() => onTabChange(t)}
        >
          {TAB_LABELS[t]}
        </button>
      ))}
    </div>
  ) : (
    <PanelTitle>Calibration</PanelTitle>
  );

  const trackingPanel = { landmarks: undefined, players: playersPanel, ball: ballPanel }[activeTab];
  if (trackingPanel) {
    return (
      <Panel id="calibration" focused={focused} tabs={tabs}>
        {trackingBanner}
        {trackingPanel}
      </Panel>
    );
  }

  return (
    <Panel id="calibration" focused={focused} tabs={tabs}>
      {trackingBanner}
      <div className="panel-body calibration-panel">
        <div className="cal-cards">
          {segment && dotStates ? (
            <Card
              className="cal-current-card"
              header={VIEW_LABELS[segment.camera_view]}
              summary={
                <span className="cal-card-summary">
                  <span className="mono">
                    {calibration
                      ? `from frame ${calibration.effective_from_frame} · ref ${calibration.reference_frame}`
                      : "not calibrated yet"}
                  </span>
                  <span className="cal-summary-counts mono">
                    <span>{counts.placed} placed</span>
                    <span aria-hidden>·</span>
                    <span>{counts.notVisible} not visible</span>
                    <span aria-hidden>·</span>
                    <span>{counts.remaining} remaining</span>
                  </span>
                </span>
              }
              actions={<FitStatusBadge status={fitHeaderStatus(counts.placed, fit)} />}
            >
              <div className="cal-card-body">
                <AutoDetect
                  remaining={counts.remaining}
                  status={autoDetect}
                  unavailable={autoDetectUnavailable}
                  onRun={onAutoDetect}
                  onUndo={onUndoAutoDetect}
                />
                {calibration && (counts.otherFrame > 0 || !onRef) && (
                  <div className="cal-frame-bar">
                    <span>
                      {carriedOverCount > 0
                        ? `${counts.confirmedOnRef} confirmed on ref ${calibration.reference_frame} · ${carriedOverCount} carried over`
                        : counts.otherFrame > 0
                          ? `${counts.confirmedOnRef} on ref ${calibration.reference_frame} · ${counts.otherFrame} from other ${counts.otherFrame === 1 ? "frame" : "frames"}`
                          : `Viewing frame ${frame} · clicks map to ref ${calibration.reference_frame}`}
                    </span>
                    <div className="cal-frame-actions">
                      {!onRef && (
                        <button
                          type="button"
                          className="icon-button"
                          title={`Seek to reference frame ${calibration.reference_frame}`}
                          onClick={() => onSeek(calibration.reference_frame)}
                        >
                          Go to ref {calibration.reference_frame}
                        </button>
                      )}
                      {onRef && confirmableCount > 0 && (
                        <button
                          type="button"
                          className="icon-button"
                          title={`Confirm ${confirmableCount} mapped off-reference ${confirmableCount === 1 ? "Landmark" : "Landmarks"} on frame ${frame}`}
                          onClick={onConfirmAll}
                        >
                          Confirm all on f{frame}
                        </button>
                      )}
                    </div>
                  </div>
                )}
                <LandmarkCourtMap states={dotStates} selected={selected} onSelect={onSelect} />
                <LandmarkCourtKey />
                {selected && selectedState && (
                  <SelectedLandmarkBar
                    selected={selected}
                    state={selectedState}
                    frame={frame}
                    referenceFrame={calibration?.reference_frame}
                    onRef={onRef}
                    canConfirm={canConfirmSelected}
                    onConfirm={onConfirmLandmark}
                    onMarkNotVisible={onMarkNotVisible}
                    onClear={onClearLandmark}
                  />
                )}
                {unmappedRange && (
                  <div className="motion-unmapped-callout">
                    <span>
                      Tracking lost on frames {unmappedRange.start_frame}–{unmappedRange.end_frame}.
                      Positions here are Unknown.
                    </span>
                    <button type="button" className="button" onClick={onReanchor}>
                      New Calibration at frame {frame}
                    </button>
                  </div>
                )}
              </div>
            </Card>
          ) : (
            <p className="empty">
              Go to a Play Segment to calibrate its Camera View. Mark one with Shift+I and Shift+O.
            </p>
          )}
        </div>
        <CameraMotionSection
          matchId={matchId}
          motion={motion}
          busy={motionBusy}
          error={motionError}
          onCancel={onCancelMotion}
          onReorder={onReorderMotion}
          onRetry={onRetryMotion}
          onSeek={onSeek}
        />
        <div className="cal-cards">
          {CALIBRATION_VIEWS.map(({ view, cardKey }) => (
            <CalibrationList
              key={view}
              view={view}
              calibrations={calibrations.filter((c) => c.camera_view === view)}
              all={calibrations}
              fits={fits}
              current={calibration}
              segment={segment}
              open={cardOpen[cardKey]}
              onOpenChange={(open) => setCardOpen(cardKey, open)}
              onSeek={onSeek}
              onDelete={onDelete}
              onReuse={onReuse}
            />
          ))}
        </div>
        <p className="cal-keys">
          <kbd>A</kbd> auto-detect · <kbd>Click</kbd> place · <kbd>V</kbd> not visible ·{" "}
          <kbd>C</kbd> confirm · <kbd>Tab</kbd> skip · <kbd>X</kbd> clear · <kbd>N</kbd> new
          Calibration
        </p>
      </div>
    </Panel>
  );
}

function fitHeaderStatus(placed: number, fit: CalibrationOut | undefined): FitHeaderStatus {
  if (fit?.complete) {
    if (fit.worst_error_ft === null) return { tone: "warn", label: "Off court" };
    const unmapped = fit.unmapped_landmarks.length;
    const label = `Fit · ${fit.worst_error_ft.toFixed(2)} ft${unmapped > 0 ? ` · ${unmapped} unmapped` : ""}`;
    return fit.needs_attention ? { tone: "warn", label } : { tone: "ok", label };
  }
  if (placed < MIN_LANDMARKS_FOR_FIT) {
    const needed = MIN_LANDMARKS_FOR_FIT - placed;
    return {
      tone: "warn",
      label: `needs ${needed} more ${needed === 1 ? "Landmark" : "Landmarks"}`,
    };
  }
  if (!fit) return { tone: "neutral", label: "Fitting…" };
  if (fit.unmapped_landmarks.length > 0) {
    return { tone: "warn", label: `Incomplete · ${fit.unmapped_landmarks.length} unmapped` };
  }
  return { tone: "warn", label: `Needs ${MIN_LANDMARKS_FOR_FIT} non-collinear Landmarks` };
}

function FitStatusBadge({ status }: { status: FitHeaderStatus }) {
  return (
    <span className={`cal-fit-badge ${status.tone}`}>
      {status.tone === "ok" && <StatusMark kind="done" decorative />}
      <span>{status.label}</span>
    </span>
  );
}

function landmarkDotState(
  landmark: Landmark,
  calibration: Calibration | undefined,
  segment: PlaySegment,
  fit: CalibrationOut | undefined,
  notVisibleSet: ReadonlySet<Landmark>,
  unmappedSet: ReadonlySet<Landmark>,
  leftForYou: ReadonlySet<Landmark>,
): LandmarkDotState {
  if (notVisibleSet.has(landmark)) return { kind: "not_visible" };
  const placed = calibration?.landmarks[landmark];
  if (!placed) return { kind: "remaining", clickVideo: leftForYou.has(landmark) };
  const otherFrame = Boolean(calibration && placed.frame !== calibration.reference_frame);
  const carried = Boolean(
    calibration && isCarriedOver(placed.frame, calibration.reference_frame, segment),
  );
  if (unmappedSet.has(landmark)) {
    return { kind: "unmapped", frame: placed.frame, carried };
  }
  const error = fit?.errors[landmark];
  const errorFt = error ? (error.leave_one_out_ft ?? error.residual_ft) : null;
  return {
    kind: "placed",
    frame: placed.frame,
    otherFrame,
    carried,
    errorFt,
    offCourt: Boolean(error?.off_court),
    needsAttention: Boolean(error?.needs_attention),
    leaveOneOut: error?.leave_one_out_ft !== null && error?.leave_one_out_ft !== undefined,
  };
}

/**
 * Auto-detect's button and the line under it saying what it will do, is doing, or did. It fills
 * only the remaining Landmarks, so the operator's clicks stay where they are.
 */
function AutoDetect({
  remaining,
  status,
  unavailable,
  onRun,
  onUndo,
}: {
  remaining: number;
  status: AutoDetectStatus | null;
  unavailable: string | undefined;
  onRun: () => void;
  onUndo: () => void;
}) {
  const running = status?.state === "running";
  const label = running
    ? "Detecting…"
    : remaining === LANDMARKS.length
      ? "Auto-detect Landmarks"
      : remaining > 0
        ? `Auto-detect ${remaining} remaining`
        : "All Landmarks placed";
  return (
    <div className="auto-detect">
      <button
        type="button"
        className="button primary auto-detect-button"
        disabled={running || remaining === 0 || unavailable !== undefined}
        aria-busy={running}
        title={
          unavailable ?? "Find the court lines on this frame and place the remaining Landmarks (A)"
        }
        onClick={onRun}
      >
        {running ? <span className="auto-detect-spinner" aria-hidden /> : <ViewfinderIcon />}
        <span className="auto-detect-label">{label}</span>
        <kbd>A</kbd>
      </button>
      <AutoDetectLine remaining={remaining} status={status} onUndo={onUndo} />
    </div>
  );
}

function AutoDetectLine({
  remaining,
  status,
  onUndo,
}: {
  remaining: number;
  status: AutoDetectStatus | null;
  onUndo: () => void;
}) {
  switch (status?.state) {
    case "running":
      return (
        <output className="auto-detect-status">
          Looking for court lines on frame {status.frame}…
        </output>
      );
    case "done":
      return (
        <output className="auto-detect-status done">
          <span className="auto-detect-mark" aria-hidden>
            ✓
          </span>
          <span>{autoDetectSummary(status.placed, status.notVisible, status.left.length)}</span>
          {status.undoable && (
            <button
              type="button"
              className="icon-button auto-detect-undo"
              aria-label="Undo auto-detect"
              title="Undo auto-detect"
              onClick={onUndo}
            >
              <UndoIcon />
            </button>
          )}
        </output>
      );
    case "failed":
      return (
        <p className="auto-detect-status failed" role="alert">
          <span className="auto-detect-mark" aria-hidden>
            ✕
          </span>
          <span>
            No court found on frame {status.frame}. Try a frame with a clearer view of the lines, or
            click the Landmarks by hand.
          </span>
        </p>
      );
    case "error":
      return (
        <p className="auto-detect-status failed" role="alert">
          <span className="auto-detect-mark" aria-hidden>
            ✕
          </span>
          <span>{status.message}</span>
        </p>
      );
    default:
      if (remaining === 0) return null;
      return (
        <p className="auto-detect-status hint">
          {remaining === LANDMARKS.length
            ? "Finds the court lines on this frame and places every Landmark it can see."
            : `Fills the ${remaining} remaining ${remaining === 1 ? "Landmark" : "Landmarks"}. Your clicks stay where they are.`}
        </p>
      );
  }
}

/** A viewfinder: four corner brackets round a dot. */
function ViewfinderIcon() {
  return (
    <svg className="stroke-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2 5.5V2h3.5M10.5 2H14v3.5M14 10.5V14h-3.5M5.5 14H2v-3.5" />
      <circle cx="8" cy="8" r="1.5" />
    </svg>
  );
}

/** An eye struck through. */
function EyeOffIcon() {
  return (
    <svg className="stroke-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8s-2.4 4.5-6.5 4.5S1.5 8 1.5 8z" />
      <circle cx="8" cy="8" r="2" />
      <path d="M2.5 13.5l11-11" />
    </svg>
  );
}

function CrossIcon() {
  return (
    <svg className="stroke-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}

/** A curved arrow turning back. */
function UndoIcon() {
  return (
    <svg className="stroke-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M5.5 3 2.5 6l3 3" />
      <path d="M2.5 6h7a3.5 3.5 0 0 1 0 7H6" />
    </svg>
  );
}

function SelectedLandmarkBar({
  selected,
  state,
  frame,
  referenceFrame,
  onRef,
  canConfirm,
  onConfirm,
  onMarkNotVisible,
  onClear,
}: {
  selected: Landmark;
  state: LandmarkDotState;
  frame: number;
  referenceFrame: number | undefined;
  onRef: boolean;
  canConfirm: boolean;
  onConfirm: (landmark: Landmark) => void;
  onMarkNotVisible: (landmark: Landmark) => void;
  onClear: (landmark: Landmark) => void;
}) {
  const name = landmarkLabel(selected);
  const frameTag =
    state.kind === "unmapped" || (state.kind === "placed" && state.otherFrame)
      ? { frame: state.frame, carried: state.carried }
      : null;

  const confirmTitle = canConfirm
    ? `Confirm ${name} on frame ${frame} (C)`
    : state.kind === "remaining" || state.kind === "not_visible"
      ? `${name} isn't placed`
      : !onRef && referenceFrame !== undefined
        ? `Go to reference frame ${referenceFrame} to confirm ${name} (C)`
        : state.kind === "placed" && !state.otherFrame
          ? `${name} is already confirmed on frame ${frame}`
          : `Can't confirm ${name} automatically: re-click on frame ${frame}`;

  return (
    <div className="cal-selected-bar">
      <div className="cal-selected-info">
        <span className="cal-selected-name">
          <span>{name}</span>
          {frameTag && (
            <span
              className={`frame-tag ${frameTag.carried ? "carried" : ""}`}
              title={
                frameTag.carried
                  ? `Carried over from frame ${frameTag.frame} (reference frame is ${referenceFrame})`
                  : `Clicked on frame ${frameTag.frame} (mapped to reference frame ${referenceFrame})`
              }
            >
              {frameTag.carried ? `carried f${frameTag.frame}` : `f${frameTag.frame}`}
            </span>
          )}
        </span>
        <SelectedLandmarkStatus state={state} referenceFrame={referenceFrame} />
      </div>
      <div className="cal-selected-actions">
        <button
          type="button"
          className="button"
          disabled={!canConfirm}
          title={confirmTitle}
          onClick={() => onConfirm(selected)}
        >
          {onRef ? `Confirm on f${frame}` : "Confirm"} <kbd>C</kbd>
        </button>
        <button
          type="button"
          className="button cal-not-visible"
          disabled={state.kind === "not_visible"}
          title="Mark the selected Landmark as not visible (V)"
          onClick={() => onMarkNotVisible(selected)}
        >
          <EyeOffIcon /> Not visible <kbd>V</kbd>
        </button>
        <button
          type="button"
          className="button cal-clear"
          disabled={state.kind === "remaining"}
          title="Clear the selected Landmark back to remaining (X)"
          onClick={() => onClear(selected)}
        >
          <CrossIcon /> Clear <kbd>X</kbd>
        </button>
      </div>
    </div>
  );
}

function SelectedLandmarkStatus({
  state,
  referenceFrame,
}: {
  state: LandmarkDotState;
  referenceFrame: number | undefined;
}) {
  switch (state.kind) {
    case "not_visible":
      return <span className="cal-selected-status muted">not visible</span>;
    case "remaining":
      return state.clickVideo ? (
        <span className="cal-selected-status warn">click on video</span>
      ) : (
        <span className="cal-selected-status muted">not placed</span>
      );
    case "unmapped":
      return (
        <span
          className="cal-selected-status warn"
          title={`Could not register frame ${state.frame} to reference frame ${referenceFrame}: re-click or confirm on the reference frame`}
        >
          unmapped
        </span>
      );
    case "placed": {
      if (state.offCourt) {
        return (
          <span
            className="cal-selected-status warn"
            title="This Landmark projects off the court: move it onto its line"
          >
            off court
          </span>
        );
      }
      if (state.errorFt === null) {
        return <span className="cal-selected-status">placed</span>;
      }
      return (
        <span
          className={`cal-selected-status ${state.needsAttention ? "warn" : "ok"}`}
          title={
            state.leaveOneOut
              ? "Leave-one-out error: how far off the fit without this Landmark puts it"
              : "Error of the fit including this Landmark"
          }
        >
          {state.errorFt.toFixed(2)} ft
        </span>
      );
    }
  }
}

function isSameCalibration(a: Calibration, b: Calibration | undefined): boolean {
  return (
    b !== undefined &&
    a.camera_view === b.camera_view &&
    a.effective_from_frame === b.effective_from_frame
  );
}

function splitCalibrations(
  calibrations: readonly Calibration[],
  current: Calibration | undefined,
): { visible: Calibration[]; older: Calibration[] } {
  const sorted = calibrations.toSorted((a, b) => a.effective_from_frame - b.effective_from_frame);
  if (sorted.length === 0) return { visible: [], older: [] };
  const latest = sorted[sorted.length - 1];
  const visible: Calibration[] = [];
  const older: Calibration[] = [];
  for (const c of sorted) {
    if (c === latest || isSameCalibration(c, current)) {
      visible.push(c);
    } else {
      older.push(c);
    }
  }
  return { visible, older };
}

function CalibrationList({
  view,
  calibrations,
  all,
  fits,
  current,
  segment,
  open,
  onOpenChange,
  onSeek,
  onDelete,
  onReuse,
}: {
  view: CameraView;
  calibrations: Calibration[];
  /** Every Calibration, both views: what "Reuse" checks against. */
  all: Calibration[];
  fits: Map<string, CalibrationOut>;
  current: Calibration | undefined;
  segment: PlaySegment | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSeek: (frame: number) => void;
  onDelete: (view: CameraView, effectiveFrom: number) => void;
  onReuse: (source: Calibration) => void;
}) {
  const { visible, older } = splitCalibrations(calibrations, current);

  const renderRow = (c: Calibration) => {
    const fit = currentFit(fits, c);
    const reuseOn = segment && reuseBlocker(all, c, segment) === null ? segment : undefined;
    const worst = fit ? fitWorst(fit) : "…";
    const isCurrent = isSameCalibration(c, current);
    return (
      <div key={c.effective_from_frame} className={`cal-list-row${isCurrent ? " current" : ""}`}>
        <button
          type="button"
          className="cal-list-main"
          title={`Go to frame ${c.reference_frame}, where it was clicked`}
          onClick={() => onSeek(c.reference_frame)}
        >
          <span className="cal-list-from mono">
            from frame {c.effective_from_frame}
            {isCurrent && <span className="cal-in-effect-tag">In effect</span>}
          </span>
          <span className={`cal-list-fit mono${fit?.needs_attention ? " flagged" : ""}`}>
            {worst}
          </span>
        </button>
        {reuseOn && (
          <button
            type="button"
            className="pq-row-action cal-list-reuse"
            title={`The camera is back at this angle: use these points from frame ${reuseOn.start_frame}`}
            onClick={() => onReuse(c)}
          >
            Reuse
          </button>
        )}
        <button
          type="button"
          className="icon-button cal-list-delete"
          aria-label={`Delete the ${VIEW_LABELS[view]} Calibration from frame ${c.effective_from_frame}`}
          title="Delete this Calibration"
          onClick={() => onDelete(view, c.effective_from_frame)}
        >
          ×
        </button>
      </div>
    );
  };

  return (
    <Card
      className="cal-list-card"
      header={`${VIEW_LABELS[view]} Calibrations`}
      summary={plural(calibrations.length, "Calibration")}
      open={open}
      onOpenChange={onOpenChange}
    >
      {calibrations.length === 0 ? (
        <p className="empty cal-list-empty">
          None yet: click Landmarks on a {VIEW_LABELS[view]} Play Segment.
        </p>
      ) : (
        <div className="cal-list-rows">
          {visible.map(renderRow)}
          {older.length > 0 && (
            <Fold label={plural(older.length, "older Calibration")}>{older.map(renderRow)}</Fold>
          )}
        </div>
      )}
    </Card>
  );
}

function CameraMotionSection({
  matchId,
  motion,
  busy,
  error,
  onCancel,
  onReorder,
  onRetry,
  onSeek,
}: {
  matchId: string;
  motion: CameraMotionOut | null;
  busy: boolean;
  error: string | null;
  onCancel: (itemId: string) => void;
  onReorder: (itemId: string, order: ReorderTrackingIn) => void;
  onRetry: (segment: PlaySegment) => void;
  onSeek: (frame: number) => void;
}) {
  if (
    !motion ||
    motion.status === "no_video" ||
    (motion.spans.length === 0 && motion.queue.length === 0)
  ) {
    return null;
  }
  const unmappedCount = motion.unmapped_ranges.reduce(
    (sum, r) => sum + (r.end_frame - r.start_frame + 1),
    0,
  );

  return (
    <CalibrateSection
      section="camera-motion"
      title="Camera Motion"
      badge={
        <span className="players-badges">
          {unmappedCount > 0 && <span className="flagged">{unmappedCount} unmapped</span>}
          <span>
            {motion.tracked_spans}/{motion.total_spans} tracked
          </span>
        </span>
      }
      className="cal-motion"
    >
      {error && (
        <p className="fit-summary flagged" role="alert">
          {error}
        </p>
      )}
      <PlaySegmentQueue
        mode="row"
        title="Camera Motion"
        matchId={matchId}
        loaded={motion}
        spans={motion.spans}
        queue={motion.queue}
        progress={motion.progress}
        busy={busy}
        lockReason={(span) => (span.calibrated ? null : "calibration")}
        onTrack={onRetry}
        onCancel={onCancel}
        onReorder={onReorder}
        onSeek={onSeek}
      >
        {motion.unmapped_ranges.length > 0 && (
          <Card
            header="Unmapped ranges"
            summary={
              <span className="pq-warn">
                {plural(motion.unmapped_ranges.length, "range")} · {plural(unmappedCount, "frame")}
              </span>
            }
            collapsible
            toggleLabel="Unmapped ranges"
          >
            {motion.unmapped_ranges.map((range) => {
              const count = range.end_frame - range.start_frame + 1;
              return (
                <button
                  key={`${range.camera_view}:${range.start_frame}-${range.end_frame}`}
                  type="button"
                  className="pq-row pq-row-button"
                  title={`Go to unmapped ${VIEW_LABELS[range.camera_view]} frames ${range.start_frame}–${range.end_frame}`}
                  onClick={() => onSeek(range.start_frame)}
                >
                  <span />
                  <span className="pq-time-text mono">{formatLength(range.start_frame)}</span>
                  <span className="pq-detail">
                    <span>{VIEW_LABELS[range.camera_view]}</span>
                    <span className="pq-range mono">
                      {range.start_frame}–{range.end_frame}
                    </span>
                  </span>
                  <span className="pq-end">
                    <span className="pq-status warn">{plural(count, "frame")}</span>
                  </span>
                </button>
              );
            })}
          </Card>
        )}
      </PlaySegmentQueue>
    </CalibrateSection>
  );
}

function fitWorst(fit: CalibrationOut): string {
  if (!fit.complete) return "incomplete";
  return fit.worst_error_ft === null ? "off court" : `${fit.worst_error_ft.toFixed(2)} ft`;
}

/** Feet to the court map's SVG units: 5 to the foot, the near (Main View camera's) end down. */
const MAP_SCALE = 5;
const mapX = (feet: number) => feet * MAP_SCALE;
const mapY = (feet: number) => -feet * MAP_SCALE;

function landmarkDotRadius(state: LandmarkDotState): number {
  switch (state.kind) {
    case "not_visible":
    case "remaining":
      return 4.5;
    case "unmapped":
      return 7.5;
    case "placed":
      if (state.offCourt) return 10;
      if (state.errorFt === null) return 5;
      return 4.5 + Math.min(Math.max(state.errorFt, 0), 1.0) * 5.5;
  }
}

function dotErrorLabel(state: LandmarkDotState): string | null {
  switch (state.kind) {
    case "not_visible":
      return null;
    case "remaining":
      return state.clickVideo ? "click" : null;
    case "unmapped":
      return "unmapped";
    case "placed":
      if (state.offCourt) return "off court";
      return state.errorFt !== null ? `${state.errorFt.toFixed(2)} ft` : null;
  }
}

function dotLabelTone(state: LandmarkDotState): "ok" | "warn" {
  switch (state.kind) {
    case "placed":
      return state.needsAttention || state.offCourt ? "warn" : "ok";
    case "unmapped":
    case "remaining":
    case "not_visible":
      return "warn";
  }
}

function dotLabelPosition(
  landmark: Landmark,
  at: Point,
  cx: number,
  cy: number,
  r: number,
): {
  x: number;
  y: number;
  textAnchor: "start" | "middle" | "end";
  dominantBaseline: "auto" | "central";
} {
  if (at.x < 0) {
    return { x: cx - (r + 5), y: cy, textAnchor: "end", dominantBaseline: "central" };
  }
  if (at.x > 0) {
    return { x: cx + (r + 5), y: cy, textAnchor: "start", dominantBaseline: "central" };
  }
  if (landmark === "far_baseline_centre" || landmark === "near_kitchen_centre") {
    return { x: cx, y: cy - (r + 5), textAnchor: "middle", dominantBaseline: "auto" };
  }
  return { x: cx, y: cy + (r + 11), textAnchor: "middle", dominantBaseline: "auto" };
}

function landmarkAriaLabel(landmark: Landmark, state: LandmarkDotState): string {
  const name = landmarkLabel(landmark);
  switch (state.kind) {
    case "not_visible":
      return `${name}: not visible`;
    case "remaining":
      return state.clickVideo ? `${name}: click on video` : `${name}: not placed`;
    case "unmapped": {
      const from = state.carried ? `carried f${state.frame}` : `f${state.frame}`;
      return `${name}: unmapped (${from})`;
    }
    case "placed": {
      const detail = state.offCourt
        ? "off court"
        : state.errorFt !== null
          ? `${state.errorFt.toFixed(2)} ft`
          : "placed";
      if (!state.otherFrame) return `${name}: ${detail}`;
      const from = state.carried ? `carried f${state.frame}` : `f${state.frame}`;
      return `${name}: ${detail} (${from})`;
    }
  }
}

/**
 * Interactive top-down court map with all 12 Landmarks. Dot radius scales with error, colour
 * distinguishes within-threshold (accent) from over-threshold (warn), and clicking selects.
 */
function LandmarkCourtMap({
  states,
  selected,
  onSelect,
}: {
  states: ReadonlyMap<Landmark, LandmarkDotState>;
  selected: Landmark | null;
  onSelect: (landmark: Landmark) => void;
}) {
  return (
    <svg className="cal-court-map" viewBox="-120 -152 240 308" aria-label="Court Landmarks">
      <rect
        className="court-surface"
        x={mapX(-10)}
        y={mapY(22)}
        width={mapX(20)}
        height={mapX(44)}
      />
      <rect
        className="court-kitchen"
        x={mapX(-10)}
        y={mapY(7)}
        width={mapX(20)}
        height={mapX(14)}
      />
      <rect className="line" x={mapX(-10)} y={mapY(22)} width={mapX(20)} height={mapX(44)} />
      {[-7, 7].map((y) => (
        <line key={y} className="line" x1={mapX(-10)} y1={mapY(y)} x2={mapX(10)} y2={mapY(y)} />
      ))}
      <line className="line" x1={0} y1={mapY(-22)} x2={0} y2={mapY(-7)} />
      <line className="line" x1={0} y1={mapY(7)} x2={0} y2={mapY(22)} />
      <line className="net" x1={mapX(-11)} y1={0} x2={mapX(11)} y2={0} />
      <text className="court-end-label" x={0} y={-138} fontSize={8.5} textAnchor="middle">
        Far
      </text>
      <text className="court-end-label" x={0} y={146} fontSize={8.5} textAnchor="middle">
        Near · camera
      </text>
      {LANDMARKS.map((landmark) => {
        const at = courtPoint(landmark);
        const cx = mapX(at.x);
        const cy = mapY(at.y);
        const state = states.get(landmark) ?? { kind: "remaining", clickVideo: false };
        const r = landmarkDotRadius(state);
        const isSelected = landmark === selected;
        const label = dotErrorLabel(state);
        const labelPos = label !== null ? dotLabelPosition(landmark, at, cx, cy, r) : null;
        const ariaLabel = landmarkAriaLabel(landmark, state);
        const hasOffRefRing =
          state.kind === "unmapped" || (state.kind === "placed" && state.otherFrame);
        const isWarn =
          state.kind === "unmapped" ||
          (state.kind === "placed" && (state.needsAttention || state.offCourt));

        return (
          /* oxlint-disable jsx-a11y/prefer-tag-over-role -- SVG <g> cannot use an HTML <button>. */
          <g
            key={landmark}
            role="button"
            tabIndex={0}
            className={`landmark-node${isSelected ? " selected" : ""}`}
            aria-label={ariaLabel}
            aria-pressed={isSelected}
            data-landmark={landmark}
            onClick={() => onSelect(landmark)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onSelect(landmark);
              }
            }}
          >
            {/* oxlint-enable jsx-a11y/prefer-tag-over-role */}
            <title>{ariaLabel}</title>
            <circle className="hit" cx={cx} cy={cy} r={14} />
            {isSelected && <circle className="selection-ring" cx={cx} cy={cy} r={r + 4.5} />}
            {hasOffRefRing && (
              <circle
                className={`other-frame-ring ${isWarn ? "warn" : "ok"}`}
                cx={cx}
                cy={cy}
                r={r + 2.5}
              />
            )}
            {state.kind === "not_visible" && (
              <>
                <circle className="dot not-visible" cx={cx} cy={cy} r={r} />
                <line
                  className="not-visible-slash"
                  x1={cx - r * 0.7}
                  y1={cy + r * 0.7}
                  x2={cx + r * 0.7}
                  y2={cy - r * 0.7}
                />
              </>
            )}
            {state.kind === "remaining" && (
              <circle
                className={`dot remaining${state.clickVideo ? " click-video" : ""}`}
                cx={cx}
                cy={cy}
                r={r}
              />
            )}
            {state.kind === "unmapped" && (
              <circle className="dot unmapped warn" cx={cx} cy={cy} r={r} />
            )}
            {state.kind === "placed" && (
              <circle className={`dot placed ${isWarn ? "warn" : "ok"}`} cx={cx} cy={cy} r={r} />
            )}
            {label !== null && labelPos !== null && (
              <text
                className={`dot-label ${dotLabelTone(state)}`}
                x={labelPos.x}
                y={labelPos.y}
                fontSize={8.5}
                textAnchor={labelPos.textAnchor}
                dominantBaseline={labelPos.dominantBaseline}
              >
                {label}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

/** One-line legend under the court map explaining dot colour, size, remaining, and not visible. */
function LandmarkCourtKey() {
  return (
    <div className="cal-court-key" aria-label="Court map legend">
      <span className="cal-key-item">
        <span className="cal-key-dot ok" aria-hidden />≤ {LANDMARK_ERROR_WARNING_FT} ft
      </span>
      <span className="cal-key-item">
        <span className="cal-key-dot warn" aria-hidden />
        &gt; {LANDMARK_ERROR_WARNING_FT} ft
      </span>
      <span className="cal-key-item">size = error</span>
      <span className="cal-key-item">
        <span className="cal-key-dot remaining" aria-hidden />
        remaining
      </span>
      <span className="cal-key-item">
        <span className="cal-key-dot not-visible" aria-hidden />
        not visible
      </span>
    </div>
  );
}
