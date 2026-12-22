import { CalibrateSection } from "./CalibrateSection";
import type { ReactNode } from "react";
import type {
  Calibration,
  CalibrationOut,
  CameraMotionOut,
  CameraView,
  Landmark,
  LandmarkErrorOut,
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
  LANDMARKS,
  landmarkLabel,
  type Point,
  reuseBlocker,
} from "../lib/calibrations";
import { VIEW_LABELS } from "../lib/segments";
import { Panel, PanelTitle } from "./Panel";
import { spanSegment } from "./PlaySegmentQueue";
import { TrackingSpanList } from "./TrackingSpanList";

const CALIBRATE_TABS = ["landmarks", "players", "ball"] as const;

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
  const selectedNotVisible = selected ? notVisibleSet.has(selected) : false;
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
        {segment ? (
          <section className="cal-current">
            <h3>
              {VIEW_LABELS[segment.camera_view]}
              <span>
                {calibration
                  ? `from frame ${calibration.effective_from_frame} · ref ${calibration.reference_frame}`
                  : "not calibrated yet"}
              </span>
            </h3>
            <p className="cal-counts">
              <span>{counts.placed} placed</span>
              <span aria-hidden>·</span>
              <span>{counts.notVisible} not visible</span>
              <span aria-hidden>·</span>
              <span>{counts.remaining} remaining</span>
            </p>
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
            <div className="cal-body">
              <LandmarkCourt
                calibration={calibration}
                errors={fit?.errors ?? {}}
                unmapped={unmappedSet}
                selected={selected}
                onSelect={onSelect}
              />
              <ol className="landmarks">
                {LANDMARKS.map((landmark) => {
                  const placed = calibration?.landmarks[landmark];
                  const isNotVisible = notVisibleSet.has(landmark);
                  const isOffRef = Boolean(
                    placed && calibration && placed.frame !== calibration.reference_frame,
                  );
                  const carried = Boolean(
                    placed &&
                    calibration &&
                    isCarriedOver(placed.frame, calibration.reference_frame, segment),
                  );
                  const isUnmapped = unmappedSet.has(landmark);
                  return (
                    <li key={landmark}>
                      <button
                        type="button"
                        className={`${landmark === selected ? "selected" : ""} ${isNotVisible ? "not-visible" : ""}`}
                        aria-pressed={landmark === selected}
                        onClick={() => onSelect(landmark)}
                      >
                        <span className="landmark-name">
                          {landmarkLabel(landmark)}
                          {isOffRef && placed && (
                            <span
                              className={`frame-tag ${carried ? "carried" : ""}`}
                              title={
                                carried
                                  ? `Carried over from frame ${placed.frame} (reference frame is ${calibration?.reference_frame})`
                                  : `Clicked on frame ${placed.frame} (mapped to reference frame ${calibration?.reference_frame})`
                              }
                            >
                              {carried ? `carried f${placed.frame}` : `f${placed.frame}`}
                            </span>
                          )}
                        </span>
                        <ErrorCell
                          placed={Boolean(placed)}
                          notVisible={isNotVisible}
                          unmapped={isUnmapped}
                          clickVideo={!placed && !isNotVisible && leftForYou.has(landmark)}
                          clickedFrame={placed?.frame}
                          referenceFrame={calibration?.reference_frame}
                          error={fit?.errors[landmark]}
                        />
                      </button>
                    </li>
                  );
                })}
              </ol>
            </div>
            {selected && (
              <div className="cal-selected-actions">
                <button
                  type="button"
                  className="button cal-not-visible"
                  disabled={selectedNotVisible}
                  title="Mark the selected Landmark as not visible (V)"
                  onClick={() => onMarkNotVisible(selected)}
                >
                  <EyeOffIcon /> Not visible <kbd>V</kbd>
                </button>
                <button
                  type="button"
                  className="button cal-clear"
                  disabled={!selectedPlaced && !selectedNotVisible}
                  title="Clear the selected Landmark back to remaining (X)"
                  onClick={() => onClearLandmark(selected)}
                >
                  <CrossIcon /> Clear <kbd>X</kbd>
                </button>
                {canConfirmSelected && (
                  <button
                    type="button"
                    className="button"
                    title={`Confirm ${landmarkLabel(selected)} on frame ${frame} (C)`}
                    onClick={() => onConfirmLandmark(selected)}
                  >
                    Confirm on f{frame} <kbd>C</kbd>
                  </button>
                )}
              </div>
            )}
            <p className={`fit-summary ${fit?.needs_attention ? "flagged" : ""}`}>
              {fitSummary(counts.placed, fit)}
            </p>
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
          </section>
        ) : (
          <p className="empty">
            Go to a Play Segment to calibrate its Camera View. Mark one with Shift+I and Shift+O.
          </p>
        )}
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
        {(["main", "sideline"] as const).map((view) => (
          <CalibrationList
            key={view}
            view={view}
            calibrations={calibrations.filter((c) => c.camera_view === view)}
            all={calibrations}
            fits={fits}
            current={calibration}
            segment={segment}
            onSeek={onSeek}
            onDelete={onDelete}
            onReuse={onReuse}
          />
        ))}
        <p className="cal-keys">
          <kbd>A</kbd> auto-detect · <kbd>Click</kbd> place · <kbd>V</kbd> not visible ·{" "}
          <kbd>C</kbd> confirm · <kbd>Tab</kbd> skip · <kbd>X</kbd> clear · <kbd>N</kbd> new
          Calibration
        </p>
      </div>
    </Panel>
  );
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

function fitSummary(placed: number, fit: CalibrationOut | undefined): string {
  if (placed === 0)
    return "Click the highlighted Landmark on the video, or press V if not visible.";
  if (!fit) return "Fitting…";
  const unmappedCount = fit.unmapped_landmarks.length;
  if (!fit.complete) {
    if (unmappedCount > 0) {
      return `Incomplete: ${unmappedCount} off-reference ${unmappedCount === 1 ? "Landmark" : "Landmarks"} couldn't be mapped to the reference frame.`;
    }
    return "Incomplete: place at least 4 Landmarks, not all on one line.";
  }
  if (fit.worst_error_ft === null) return "A Landmark is off the court: move it onto its line.";
  const base = `Worst error ${fit.worst_error_ft.toFixed(2)} ft`;
  if (unmappedCount > 0) {
    return `${base} · ${unmappedCount} unmapped from other ${unmappedCount === 1 ? "frame" : "frames"}`;
  }
  return `${base}${fit.needs_attention ? ": check the flagged Landmarks" : ""}`;
}

function ErrorCell({
  placed,
  notVisible,
  unmapped,
  clickVideo,
  clickedFrame,
  referenceFrame,
  error,
}: {
  placed: boolean;
  notVisible: boolean;
  unmapped: boolean;
  /** Auto-detect left it for the operator to click. */
  clickVideo: boolean;
  clickedFrame: number | undefined;
  referenceFrame: number | undefined;
  error: LandmarkErrorOut | undefined;
}) {
  if (notVisible) return <span className="error-cell not-visible">not visible</span>;
  if (!placed && clickVideo) return <span className="error-cell click-video">click on video</span>;
  if (!placed) return <span className="error-cell unplaced">—</span>;
  if (unmapped) {
    return (
      <span
        className="error-cell flagged"
        title={`Could not register frame ${clickedFrame} to reference frame ${referenceFrame}: re-click or confirm on the reference frame`}
      >
        unmapped
      </span>
    );
  }
  if (!error) return <span className="error-cell">placed</span>;
  const feet = error.leave_one_out_ft ?? error.residual_ft;
  return (
    <span
      className={`error-cell ${error.needs_attention ? "flagged" : ""}`}
      title={
        error.leave_one_out_ft !== null
          ? "Leave-one-out error: how far off the fit without this Landmark puts it"
          : "Error of the fit including this Landmark"
      }
    >
      {error.off_court ? "off court" : `${feet?.toFixed(2)} ft`}
    </span>
  );
}

function CalibrationList({
  view,
  calibrations,
  all,
  fits,
  current,
  segment,
  onSeek,
  onDelete,
  onReuse,
}: {
  view: CameraView;
  calibrations: Calibration[];
  /** Every Calibration, both views: what "Use here" checks against. */
  all: Calibration[];
  fits: Map<string, CalibrationOut>;
  current: Calibration | undefined;
  segment: PlaySegment | undefined;
  onSeek: (frame: number) => void;
  onDelete: (view: CameraView, effectiveFrom: number) => void;
  onReuse: (source: Calibration) => void;
}) {
  return (
    <CalibrateSection
      section={`${view}-calibrations`}
      title={`${VIEW_LABELS[view]} Calibrations`}
      badge={<span>{calibrations.length}</span>}
    >
      {calibrations.length === 0 ? (
        <p className="empty">None yet: click Landmarks on a {VIEW_LABELS[view]} Play Segment.</p>
      ) : (
        <ul>
          {calibrations
            .toSorted((a, b) => a.effective_from_frame - b.effective_from_frame)
            .map((c) => {
              const fit = currentFit(fits, c);
              // The Play Segment under the playhead, if "Use here" can put these points on it.
              const reuseOn =
                segment && reuseBlocker(all, c, segment) === null ? segment : undefined;
              const worst = fit ? fitWorst(fit) : "…";
              return (
                <li key={c.effective_from_frame} className={c === current ? "current" : ""}>
                  <button
                    type="button"
                    title={`Go to frame ${c.reference_frame}, where it was clicked`}
                    onClick={() => onSeek(c.reference_frame)}
                  >
                    from frame {c.effective_from_frame}
                    <span className={fit?.needs_attention ? "flagged" : ""}>{worst}</span>
                  </button>
                  {reuseOn && (
                    <button
                      type="button"
                      className="icon-button reuse"
                      title={`The camera is back at this angle: use these points from frame ${reuseOn.start_frame}`}
                      onClick={() => onReuse(c)}
                    >
                      Use here
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`Delete the ${VIEW_LABELS[view]} Calibration from frame ${c.effective_from_frame}`}
                    title="Delete this Calibration"
                    onClick={() => onDelete(view, c.effective_from_frame)}
                  >
                    ×
                  </button>
                </li>
              );
            })}
        </ul>
      )}
    </CalibrateSection>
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
  const runningHere = motion.spans.some((span) => span.status === "running");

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
      {runningHere && (
        <progress
          aria-label="Running Play Segment progress"
          className="fetch-bar"
          value={motion.progress}
          max={100}
        />
      )}
      {error && (
        <p className="fit-summary flagged" role="alert">
          {error}
        </p>
      )}
      <TrackingSpanList
        label="Camera Motion Play Segments"
        matchId={matchId}
        spans={motion.spans}
        queue={motion.queue}
        busy={busy}
        onCancel={onCancel}
        onReorder={onReorder}
        onSeek={onSeek}
        statusLabel={(span) => {
          if (span.status === "done" && span.unmapped_frames > 0) {
            return { text: `${span.unmapped_frames} unmapped`, className: "flagged" };
          }
          if (span.status === "running" && !span.cancelling) {
            return { text: `Running ${Math.round(motion.progress)}%` };
          }
          return undefined;
        }}
        renderActions={(span, rowLabel) => {
          if (span.status === "error" && span.calibrated) {
            return (
              <button
                type="button"
                className="button"
                disabled={busy}
                aria-label={`Retry ${rowLabel}`}
                onClick={() => onRetry(spanSegment(span))}
              >
                Retry
              </button>
            );
          }
          if (span.status === "cancelled" && span.calibrated) {
            return (
              <button
                type="button"
                className="button"
                disabled={busy}
                aria-label={`Track ${rowLabel}`}
                onClick={() => onRetry(spanSegment(span))}
              >
                Track
              </button>
            );
          }
          return undefined;
        }}
        note={(span) => (!span.calibrated ? "Needs a working Calibration" : undefined)}
      />
      {motion.unmapped_ranges.length > 0 && (
        <div className="motion-unmapped">
          <h4>Unmapped ranges</h4>
          <ul aria-label="Unmapped ranges">
            {motion.unmapped_ranges.map((range) => {
              const count = range.end_frame - range.start_frame + 1;
              return (
                <li key={`${range.camera_view}:${range.start_frame}-${range.end_frame}`}>
                  <button
                    type="button"
                    title={`Go to unmapped ${VIEW_LABELS[range.camera_view]} frames ${range.start_frame}–${range.end_frame}`}
                    onClick={() => onSeek(range.start_frame)}
                  >
                    <span>
                      {VIEW_LABELS[range.camera_view]} · {range.start_frame}–{range.end_frame}
                    </span>
                    <span className="flagged">{count}f</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </CalibrateSection>
  );
}

function fitWorst(fit: CalibrationOut): string {
  if (!fit.complete) return "incomplete";
  return fit.worst_error_ft === null ? "off court" : `${fit.worst_error_ft.toFixed(2)} ft`;
}

/** Feet to the mini court's SVG units: 4 to the foot, the near (Main View camera's) end down. */
const X = (feet: number) => feet * 4;
const Y = (feet: number) => -feet * 4;

/** A small top-down court with the 12 Landmarks: placed ones filled, not visible dimmed, selected ringed. */
function LandmarkCourt({
  calibration,
  errors,
  unmapped,
  selected,
  onSelect,
}: {
  calibration: Calibration | undefined;
  errors: CalibrationOut["errors"];
  unmapped: ReadonlySet<Landmark>;
  selected: Landmark | null;
  onSelect: (landmark: Landmark) => void;
}) {
  const points = calibration?.landmarks ?? {};
  const notVisible = new Set(calibration?.not_visible ?? []);
  return (
    <svg className="landmark-court" viewBox="-52 -100 104 200" role="img" aria-label="Landmarks">
      <rect className="line" x={X(-10)} y={Y(22)} width={X(20)} height={X(44)} />
      {[-7, 7].map((y) => (
        <line key={y} className="line" x1={X(-10)} y1={Y(y)} x2={X(10)} y2={Y(y)} />
      ))}
      <line className="line" x1={0} y1={Y(-22)} x2={0} y2={Y(-7)} />
      <line className="line" x1={0} y1={Y(7)} x2={0} y2={Y(22)} />
      <line className="net" x1={X(-11)} y1={0} x2={X(11)} y2={0} />
      {LANDMARKS.map((landmark) => {
        const at = courtPoint(landmark);
        const placed = points[landmark];
        const otherFrame = Boolean(
          placed && calibration && placed.frame !== calibration.reference_frame,
        );
        const isNotVisible = notVisible.has(landmark);
        const classes = [
          "dot",
          placed ? "placed" : "",
          otherFrame ? "other-frame" : "",
          isNotVisible ? "not-visible" : "",
          landmark === selected ? "selected" : "",
          errors[landmark]?.needs_attention || unmapped.has(landmark) ? "flagged" : "",
        ];
        return (
          <circle
            key={landmark}
            className={classes.join(" ")}
            cx={X(at.x)}
            cy={Y(at.y)}
            r={4}
            onClick={() => onSelect(landmark)}
          >
            <title>
              {landmarkLabel(landmark)}
              {isNotVisible
                ? " (not visible)"
                : otherFrame && placed
                  ? ` (frame ${placed.frame})`
                  : ""}
            </title>
          </circle>
        );
      })}
    </svg>
  );
}
