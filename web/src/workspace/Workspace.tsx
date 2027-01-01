import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import {
  type Calibration,
  type CalibrationOut,
  type ComputeBackend,
  deleteRuleCheckFlag,
  detectLandmarks,
  type FrameDetectionOut,
  type Game,
  getRuleCheckFlags,
  getTabRallyLog,
  type Landmark,
  type Lens,
  type MatchDetail,
  matchVideoUrl,
  type PlayerAnchor,
  type PlaySegment,
  setRuleCheckFlag,
} from "../api/client";
import {
  calibrationAt,
  calibrationKeyFor,
  clearLandmark,
  confirmAllLandmarks,
  confirmLandmark,
  currentFit,
  deleteCalibration,
  fillDetectedLandmarks,
  fitKey,
  landmarkCounts,
  landmarkLabel,
  markNotVisible,
  newCalibration,
  nextLandmark,
  placeLandmark,
  type Point,
  reanchorCalibration,
  restoreCalibration,
  reuseCalibration,
  skipLandmark,
  unmappedRangeAt,
  unproject,
} from "../lib/calibrations";
import {
  type AnnotateContext,
  type AnnotateEdit,
  acceptInferred,
  addAdjustment,
  addShot,
  clampSelection,
  cycleCertainty,
  deleteEntry,
  deleteGame,
  mergeIntoPreviousGame,
  deleteRally,
  deselectSelection,
  EMPTY_CHALLENGE,
  editAdjustment,
  insertUnseenRally,
  markRallyDone,
  markRallyInProgress,
  markRallyEnd,
  markRallyStart,
  moveContact,
  moveShotPosition,
  NO_SELECTION,
  nextRallySelection,
  nextShotSelection,
  parkedOnShot,
  RALLY_FIELDS,
  type RallyField,
  type Selection,
  SHOT_FIELDS,
  type ShotField,
  type Stash,
  selectedEntry,
  selectedRally,
  selectedShot,
  selectRally,
  setBounceFrame,
  setChallenge,
  setContactKind,
  setError,
  setLanding,
  setRallyEdge,
  setRefereeCall,
  setShotClass,
  splitRally,
  splitRallyReason,
  setGameEdge,
  startNextGame,
  swapHitterToPartner,
  swapShotTeammates,
  switchHitterTeam,
  syncShotPositions,
  toggleFlag,
  toggleGap,
  toggleRally,
  toggleShot,
} from "../lib/annotate";
import { derivedJobs } from "../lib/derivedWork";
import { openMatchSpan, otherMatchAt, otherMatchSpans } from "../lib/positions";
import { COURT_BOUNDS, type CourtView, FIT_COURT } from "../lib/courtView";
import {
  type AnnotateAction,
  annotateKeyAction,
  type CalibrationAction,
  calibrationKeyAction,
  historyKeyAction,
  isPanelSwapKey,
  isSplitKey,
  isTextEntry,
  keyAction,
  type PlayerAction,
  ruleIssueKeyAction,
  type SegmentAction,
  segmentKeyAction,
  zoomKeyAction,
} from "../lib/keymap";
import {
  baseSizeToRem,
  baseSizeToScreenPx,
  clampSize,
  type CourtSlot,
  type PanelSizes,
  screenPxToBaseSize,
} from "../lib/layout";
import {
  CLOUD_PHASE_LABELS,
  courtPointToImage,
  deletePlayerAnchor,
  hideDetection,
  deleteTeamEnd,
  imagePointToCourt,
  setPlayerAnchor,
  swapTeamEnds,
  swapTeamPartners,
} from "../lib/players";
import { isShot, positionsFromTracking, rosterOf, shotsOf, teamKey } from "../lib/rallyLog";
import { attachRuleCheckFlags, ruleCheckFlag, ruleCheckFlagKey } from "../lib/ruleCheckFlags";
import { ON_BACKEND, toggleBallOverlay, updateSettings, useSettings } from "../lib/settings";
import { findResumeRally } from "../lib/rallyProgress";
import {
  adjustmentRallySelection,
  checkMatch,
  countIssues,
  formatIssueHint,
  isAdjustmentIssue,
  nextRuleIssue,
  type RuleIssue,
} from "../lib/ruleChecks";
import {
  markIn,
  markOut,
  moveEdge,
  removeAt,
  sameSegment,
  segmentAt,
  setCameraView,
  splitPlaySegmentAt,
  VIEW_LABELS,
} from "../lib/segments";
import { fitRange, type FrameRange, fullView, reconcileView, zoomView } from "../lib/timeline";
import { ZOOM_STEP } from "../lib/wheel";
import type { OperatorWorkspace as WorkspaceName } from "../lib/workspaces";
import { usePlayer } from "../player/usePlayer";
import { useOpenSettings } from "../shell/settings";
import { MatchReviewAction } from "./MatchReviewAction";
import { RuleIssueAction } from "./RuleIssueBadge";
import { Monitor } from "./Monitor";
import { Icon } from "./icons";
import type { PanelId } from "./Panel";
import { BallOverlay, type MarkedBallEvent } from "./BallOverlay";
import { BallPanel } from "./BallPanel";
import { CalibrationOverlay } from "./CalibrationOverlay";
import { type AutoDetectStatus, type CalibrateTab, CalibrationPanel } from "./CalibrationPanel";
import { CloudTrackConfirmDialog, type CloudTrackTarget } from "./CloudTrackConfirmDialog";
import { ContextMenu } from "./ContextMenu";
import {
  CONTEXT_MENU_LABELS,
  contextMenuItems,
  type ContextMenuTarget,
  type MenuCommand,
  type OpenContextMenu,
} from "./contextMenuItems";
import type { CourtNavigation } from "./CourtDiagram";
import { CourtSegmentBanner, CourtTrackingBanner } from "./CourtTrackingBanner";
import { type MonitorLanding, PlayerOverlay } from "./PlayerOverlay";
import { PlayersPanel } from "./PlayersPanel";
import { InspectorPanel, type InspectorTab, type RallyEditor } from "./Inspector";
import { RalliesPanel } from "./RalliesPanel";
import { CourtPanel } from "./SidePanels";
import { Splitter } from "./Splitter";
import { StatusBar } from "./StatusBar";
import { Timeline } from "./Timeline";
import { useBallFlights } from "./useBallFlights";
import { BALL_TRAIL_FRAMES, useBallEvents, useBallTracking } from "./useBallTracking";
import { type CameraMotionState, useCameraMotion } from "./useCameraMotion";
import { usePlayerTracking } from "./usePlayerTracking";
import { useActionQueue } from "./useActionQueue";
import { type RecordingControls, useRecording } from "./useRecording";

/**
 * Extra feet beyond `COURT_BOUNDS` that a Monitor landing click may unproject to before we treat
 * it as a near-horizon / off-court click rather than clamping it to the surround.
 */
const MONITOR_LANDING_MARGIN_FT = 6;

const CALIBRATE_MONITOR_TITLES = {
  landmarks: "Program: Calibrate",
  players: "Program: Players",
  ball: "Program: Ball",
} satisfies Record<CalibrateTab, string>;

type FrameMapping =
  | { ok: true; courtToImage: number[][]; lens: Lens | null }
  | { ok: false; reason: string };

/** Resolves the playhead frame's court-to-image mapping and lens, or explains why it is unmapped. */
function resolveFrameMapping(
  segment: PlaySegment | undefined,
  calibration: Calibration | undefined,
  activeFit: CalibrationOut | undefined,
  fits: Map<string, CalibrationOut>,
  cameraMotion: CameraMotionState,
): FrameMapping {
  if (!segment) {
    return { ok: false, reason: "Frame is outside a Play Segment; set the landing on the Court" };
  }
  if (!calibration) {
    return {
      ok: false,
      reason: `No ${VIEW_LABELS[segment.camera_view]} Calibration; set the landing on the Court`,
    };
  }
  if (cameraMotion.frameUnmapped) {
    return { ok: false, reason: "Frame unmapped by Camera Motion; set the landing on the Court" };
  }
  if (cameraMotion.frameLoading) {
    return { ok: false, reason: "Loading Camera Motion for this frame; try again in a moment" };
  }
  const tracked = cameraMotion.frameMatrix !== undefined;
  const staticFit = activeFit?.court_to_image ? activeFit : fits.get(fitKey(calibration));
  const courtToImage = tracked ? cameraMotion.frameMatrix : staticFit?.court_to_image;
  if (!courtToImage) {
    return { ok: false, reason: "Frame not mapped to the court; set the landing on the Court" };
  }
  const lens = (tracked ? cameraMotion.frameLens : staticFit?.lens) ?? null;
  return { ok: true, courtToImage, lens };
}

const MESSAGES: Record<WorkspaceName, string> = {
  calibrate:
    "Mark Play Segments with Shift+I and Shift+O, 1 / 2 for Main or Sideline; calibrate Landmarks, then track and anchor Players.",
  annotate:
    "⇧I at a Serve starts a Rally, M adds a Shot at each contact, Enter marks it Done; ? lists every key.",
  review: "Check the Rallies, then mark the Match reviewed.",
};

interface MenuSelection {
  games: readonly Game[];
  selection: Selection;
}

/** A cloud run waiting on the operator's confirmation. */
interface PendingCloudTrack {
  target: CloudTrackTarget;
  /** Runs once the run is queued. */
  onQueued?: () => void;
}

interface OpenMenu {
  workspace: WorkspaceName;
  target: ContextMenuTarget;
  position: { x: number; y: number };
  trigger: HTMLElement;
  selection?: MenuSelection;
}

function swapPanels(): void {
  updateSettings((settings) => ({
    ...settings,
    courtLayout: { ...settings.courtLayout, swapped: !settings.courtLayout.swapped },
  }));
}

function resize(key: keyof PanelSizes, value: number): void {
  const size = clampSize(key, value);
  updateSettings((settings) => {
    if (settings.panelSizes[key] === size) return settings;
    return { ...settings, panelSizes: { ...settings.panelSizes, [key]: size } };
  });
}

/**
 * A Match open in one workspace: Monitor, Court and Inspector over Rallies and Timeline, with
 * resizable gutters. The player lives here so the Monitor and the Timeline share it.
 */
export function Workspace({
  match,
  workspace,
  resume = false,
  startFrame,
  onOpenCalibrate,
}: {
  match: MatchDetail;
  workspace: WorkspaceName;
  resume?: boolean;
  /** The frame the video opens at, the first by default. */
  startFrame?: number;
  onOpenCalibrate: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [state, controls] = usePlayer(videoRef, match.video_frames, undefined, startFrame);
  const { frame, previewFrame, totalFrames, playing, speed } = state;
  const lastFrame =
    totalFrames > 0
      ? totalFrames - 1
      : match.video_frames !== null && match.video_frames > 0
        ? match.video_frames - 1
        : null;
  const { step, togglePlay, setSpeed } = controls;
  const [gotoOpen, setGotoOpen] = useState(false);
  const [view, setView] = useState<FrameRange>(() => fullView(totalFrames));
  const [panningTimeline, setPanningTimeline] = useState(false);
  const [previousPosition, setPreviousPosition] = useState({ frame, totalFrames });
  const {
    panelSizes: sizes,
    courtLayout,
    uiScale,
    showBallOverlay,
    computeBackend,
  } = useSettings();
  const scale = uiScale / 100;
  const [focused, setFocused] = useState<PanelId>("monitor");
  const gridRef = useRef<HTMLDivElement>(null);
  const queryClient = useQueryClient();
  const ruleFlagsKey = ["rule-check-flags", getTabRallyLog(), match.id];
  const [recordingState, recording] = useRecording(match.id, () => {
    void queryClient.invalidateQueries({ queryKey: ["matches"], exact: true });
    // The Franchise Match's other Matches show where this one is on the video.
    for (const id of new Set([match.id, ...match.positions.map((other) => other.match_id)])) {
      void queryClient.invalidateQueries({ queryKey: ["matches", id], exact: true });
    }
    void queryClient.invalidateQueries({ queryKey: ruleFlagsKey, exact: true });
  });
  const defaultMessage =
    workspace === "review" && match.annotation_mode === "gold"
      ? "Gold Matches have no Review step."
      : MESSAGES[workspace];
  const { notify } = recording;
  useEffect(() => notify(defaultMessage), [defaultMessage, notify]);
  const [edgeDragHint, setEdgeDragHint] = useState<string | null>(null);
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  const closeMenu = () => setMenu(null);
  const openSettings = useOpenSettings();
  const [pendingCloudTrack, setPendingCloudTrack] = useState<PendingCloudTrack | null>(null);
  const calibrating = workspace === "calibrate";
  const annotating = workspace === "annotate";
  const reviewing = workspace === "review";
  const showRuleChecks = annotating || reviewing;
  const { data: ruleFlags, error: ruleFlagsError } = useQuery({
    queryKey: ruleFlagsKey,
    queryFn: () => getRuleCheckFlags(match.id),
    enabled: showRuleChecks,
  });
  const [calibrateTab, setCalibrateTab] = useState<CalibrateTab>("landmarks");
  const [courtView, setCourtView] = useState<CourtView>(FIT_COURT);
  // Keydown records deferred playback ("play") or focused button activation ("control").
  // A pan changes either to "used", suppressing the release. Keyup or blur returns it to "up".
  const spaceKey = useRef<"up" | "play" | "control" | "used">("up");
  const swapped = !calibrating && courtLayout.swapped;
  const courtSlot: CourtSlot = swapped ? "main" : "side";
  const courtNavigation: CourtNavigation = {
    orientation: courtLayout.orientation[courtSlot],
    view: courtView,
    setView: setCourtView,
    consumeSpaceForPan: () => {
      if (spaceKey.current === "up") return false;
      spaceKey.current = "used";
      return true;
    },
    toggleOrientation: () =>
      updateSettings((settings) => {
        const { orientation } = settings.courtLayout;
        return {
          ...settings,
          courtLayout: {
            ...settings.courtLayout,
            orientation: {
              ...orientation,
              [courtSlot]: orientation[courtSlot] === "vertical" ? "horizontal" : "vertical",
            },
          },
        };
      }),
  };
  const [calibrateSelectedPlayerId, setCalibrateSelectedPlayerId] = useState<string | null>(
    () => match.players[0]?.id ?? null,
  );
  // In Annotate, no Player is selected until the operator explicitly clicks one in CourtPanel or
  // the Monitor overlay; clicking the already-selected Player again deselects them.
  const [annotateSelectedPlayerId, setAnnotateSelectedPlayerId] = useState<string | null>(null);
  const selectedPlayerId = calibrating ? calibrateSelectedPlayerId : annotateSelectedPlayerId;
  const setSelectedPlayerId = calibrating
    ? setCalibrateSelectedPlayerId
    : setAnnotateSelectedPlayerId;
  const deselectPlayer = calibrating ? undefined : () => setAnnotateSelectedPlayerId(null);
  const [showPlayerOverlay, setShowPlayerOverlay] = useState(true);

  // Rally and Shot entry (#12): what is selected, the Inspector's tab, field cursor and editor.
  const roster = rosterOf(match);
  // Kept: the compiler assumes checkMatch may mutate games, so without this it caches nothing
  // derived from games across the hooks below.
  const games = useMemo(() => recordingState.recording?.games ?? [], [recordingState.recording]);
  const otherMatches = otherMatchSpans(match, lastFrame);
  // Before the Games load, the open Match's own span is unknown and any frame could look wrong.
  const wrongMatch =
    recordingState.recording && totalFrames > 0
      ? otherMatchAt(frame, openMatchSpan(games, totalFrames - 1), otherMatches)
      : null;
  const [rallySelection, setRallySelection] = useState<Selection>(NO_SELECTION);
  const current = clampSelection(games, rallySelection);
  const currentRally = selectedRally(games, current);
  const currentShot = selectedShot(games, current);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("shot");
  const [cursor, setCursor] = useState<Record<InspectorTab, number>>({ shot: 0, rally: 0 });
  const [editor, setEditor] = useState<RallyEditor | null>(null);
  // Undo can remove the Challenge while its rows are expanded.
  if (editor === "challenge" && !currentRally?.challenge) setEditor(null);
  // The editor belongs to the selected Rally and its Inspector tab.
  const changeRallySelection = (next: Selection) => {
    if (next.game !== current.game || next.rally !== current.rally) setEditor(null);
    setRallySelection(next);
  };
  const showInspectorTab = (tab: InspectorTab) => {
    if (tab !== inspectorTab) setEditor(null);
    setInspectorTab(tab);
  };
  const stashRef = useRef<Stash>(new Map());
  const lastJumpedIssueIdRef = useRef<string | null>(null);
  const shotDeselectHintShownRef = useRef(false);

  // Live non-blocking rule checks (#13) across all Games in Annotate and Review.
  // Kept for the same reason as games: the compiler would rerun checkMatch on every frame.
  const ruleIssues = useMemo(
    () =>
      showRuleChecks
        ? attachRuleCheckFlags(games, roster, checkMatch(games, roster), ruleFlags ?? [])
        : [],
    [showRuleChecks, games, roster, ruleFlags],
  );
  const issueCounts = countIssues(ruleIssues);
  const changeRuleFlag = async (issue: RuleIssue, note: string | null) => {
    const log = getTabRallyLog();
    await recording.settleGameSaves();
    if (getTabRallyLog() !== log) return;
    if (note === null) await deleteRuleCheckFlag(match.id, ruleCheckFlagKey(games, issue));
    else await setRuleCheckFlag(match.id, ruleCheckFlag(games, roster, issue, note || null));
    await queryClient.invalidateQueries({ queryKey: ruleFlagsKey, exact: true });
  };

  const segments = recordingState.recording?.segments ?? null;
  const [segmentSelection, setSegmentSelection] = useState<PlaySegment | null>(null);
  const selectedSegment =
    segmentSelection && segments?.includes(segmentSelection) ? segmentSelection : null;
  if (segmentSelection && !selectedSegment) setSegmentSelection(null);
  if (
    menu &&
    (menu.workspace !== workspace ||
      (menu.selection && menu.selection.games !== games) ||
      (menu.target.kind === "segment" && menu.target.segment !== selectedSegment))
  ) {
    setMenu(null);
  }
  const segment = (segments && segmentAt(segments, frame)) || undefined;
  const monitorSegment =
    previewFrame !== null && segments ? segmentAt(segments, previewFrame) : segment;

  // Calibration at the playhead: the one in effect for its Play Segment's Camera View, and the
  // Landmark to place next. The selection belongs to one Calibration; on another, it restarts.
  const calibrations = recordingState.recording?.calibrations ?? [];
  const anchors = recordingState.recording?.anchors ?? [];
  const teamEnds = recordingState.recording?.teamEnds ?? [];
  const videoReady = match.video_status === "ready";
  const showingTrackingQueue = calibrating && calibrateTab !== "landmarks";
  const cameraMotion = useCameraMotion(
    match.id,
    videoReady,
    recordingState.trackingSaveStatus,
    segments,
    calibrations,
    frame,
    calibrating,
    calibrating && calibrateTab === "landmarks",
  );
  const playerTracking = usePlayerTracking(
    match.id,
    videoReady,
    recordingState.trackingSaveStatus,
    segments,
    calibrations,
    anchors,
    teamEnds,
    cameraMotion.motion?.tracked_spans ?? 0,
    frame,
    showingTrackingQueue,
  );
  const ballTracking = useBallTracking(
    match.id,
    videoReady && showBallOverlay,
    recordingState.trackingSaveStatus,
    segments,
    calibrations,
    cameraMotion.motion?.tracked_spans ?? 0,
    playerTracking.status?.ball_spans,
    frame,
    playerTracking.status?.ball_model,
  );
  const ballEvents = useBallEvents(
    match.id,
    videoReady,
    recordingState.trackingSaveStatus,
    segments,
    calibrations,
    anchors,
    teamEnds,
    cameraMotion.motion?.tracked_spans ?? 0,
    playerTracking.status?.spans,
    playerTracking.windowSolve ?? playerTracking.status?.solve.state ?? null,
    playerTracking.status?.ball_spans,
    playerTracking.status?.ball_event_spans,
    playerTracking.status?.ball_model,
  );
  const ballFlights = useBallFlights({
    matchId: match.id,
    enabled: videoReady && !calibrating,
    saveStatus: recordingState.saveStatus,
    segments,
    calibrations,
    anchors,
    teamEnds,
    games,
    trackedMotionSpans: cameraMotion.motion?.tracked_spans ?? 0,
    playerSpans: playerTracking.status?.spans,
    playerSolveState: playerTracking.windowSolve ?? playerTracking.status?.solve.state ?? null,
    ballSpans: playerTracking.status?.ball_spans,
    ballEventSpans: playerTracking.status?.ball_event_spans,
    ballModel: playerTracking.status?.ball_model,
    frame,
  });
  const {
    status: playheadTracking,
    span: playheadSpan,
    error: playheadTrackingError,
  } = playerTracking.playhead;
  const showTrackingBanner =
    videoReady &&
    segments !== null &&
    playheadTracking?.status !== "no_video" &&
    !(playheadSpan?.status === "done" && playheadSpan.mapped);
  const openLandmarks = () => {
    setCalibrateTab("landmarks");
    setFocused("calibration");
    if (!calibrating) onOpenCalibrate();
  };
  const trackingBanner = showTrackingBanner ? (
    <CourtTrackingBanner
      segment={segment}
      tracking={playheadTracking}
      span={playheadSpan}
      busy={playerTracking.status === null || playerTracking.queueBusy}
      error={showingTrackingQueue ? null : (playheadTrackingError ?? playheadSpan?.error ?? null)}
      onTrackNow={(playSegment) =>
        void playerTracking.startTracking({ segments: [playSegment], front: true })
      }
      onCancel={playerTracking.cancelTracking}
      onCalibrate={openLandmarks}
    />
  ) : null;
  const playheadBallSpan =
    segment && playheadTracking?.ball_spans.find((span) => sameSegment(span, segment));
  const ballBanner =
    videoReady && playheadBallSpan && !playheadBallSpan.tracked ? (
      <CourtTrackingBanner
        taskKind="ball"
        segment={segment}
        tracking={playheadTracking}
        span={playheadBallSpan}
        busy={playerTracking.status === null || playerTracking.queueBusy}
        error={null}
        onTrackNow={(playSegment) =>
          void playerTracking.startTracking({
            task_kind: "ball",
            segments: [playSegment],
            front: true,
          })
        }
        onCancel={playerTracking.cancelTracking}
      />
    ) : null;
  const courtBallMissing = videoReady && playheadBallSpan?.tracked === false;
  const courtSpanErrors = [playheadSpan, playheadBallSpan].flatMap((span) => span?.error ?? []);
  const courtBanner =
    showTrackingBanner || courtBallMissing ? (
      <CourtSegmentBanner
        segment={segment}
        tracking={playheadTracking}
        players={playheadSpan}
        ball={playheadBallSpan}
        busy={playerTracking.status === null || playerTracking.queueBusy}
        error={playheadTrackingError ?? (courtSpanErrors.join(" · ") || null)}
        onTrackNow={playerTracking.trackSegment}
        onCancel={playerTracking.cancelSegment}
        onCalibrate={openLandmarks}
      />
    ) : null;
  /** Queues the target and runs `onQueued` once it is queued; resolves to the error, if any. */
  const startTrack = async (
    target: CloudTrackTarget,
    backend: ComputeBackend,
    onQueued?: () => void,
  ) => {
    const error = await playerTracking.startTracking({
      task_kind: target.taskKind,
      segments: target.segments,
      priority_frame: target.priorityFrame,
      backend,
    });
    if (error === null) onQueued?.();
    return error;
  };
  /** Starts the target locally, or asks to confirm the cloud run first. */
  const requestTrack = (target: CloudTrackTarget, backend: ComputeBackend, onQueued?: () => void) =>
    backend === "cloud"
      ? setPendingCloudTrack({ target, onQueued })
      : void startTrack(target, backend, onQueued);
  const unmappedRanges = cameraMotion.motion?.unmapped_ranges ?? [];
  const unmappedHere = unmappedRangeAt(unmappedRanges, frame);
  const calibration = segment && calibrationAt(calibrations, segment.camera_view, frame);
  const calibrationKey = segment ? calibrationKeyFor(segment, calibration) : null;
  const activeFit = calibration ? currentFit(recordingState.fits, calibration) : undefined;
  const frameMapping = resolveFrameMapping(
    segment,
    calibration,
    activeFit,
    recordingState.fits,
    cameraMotion,
  );
  const activeCourtToImage = frameMapping.ok ? frameMapping.courtToImage : null;
  const activeLens = frameMapping.ok ? frameMapping.lens : null;

  const oppositeEndFlipYFt = playerTracking.status?.opposite_end_flip_y_ft;

  const assignPlayerDetection = (playerId: string, point: Point, detection: FrameDetectionOut) => {
    const courtY =
      detection.court_y ??
      imagePointToCourt(
        { x: detection.foot_x, y: detection.foot_y },
        activeCourtToImage,
        activeLens,
      )?.y ??
      null;
    const result = recording.editPlayers((curAnchors, curEnds) =>
      setPlayerAnchor(
        curAnchors,
        curEnds,
        match,
        frame,
        playerId,
        "identity",
        point,
        courtY,
        oppositeEndFlipYFt,
      ),
    );
    if (calibrating) {
      if (result?.nextSelected) setCalibrateSelectedPlayerId(result.nextSelected);
    } else {
      setAnnotateSelectedPlayerId(null);
    }
  };

  const movePlayerOnMonitor = (playerId: string, point: Point) => {
    const courtY = imagePointToCourt(point, activeCourtToImage, activeLens)?.y ?? null;
    recording.editPlayers((curAnchors, curEnds) =>
      setPlayerAnchor(
        curAnchors,
        curEnds,
        match,
        frame,
        playerId,
        "position",
        point,
        courtY,
        oppositeEndFlipYFt,
      ),
    );
    if (!calibrating) setAnnotateSelectedPlayerId(null);
  };

  const removePlayerAnchor = (anchor: PlayerAnchor) =>
    recording.editPlayers((curAnchors, curEnds) =>
      deletePlayerAnchor(curAnchors, curEnds, anchor, match.players),
    );

  const hidePlayerDetection = (detectionFrame: number, point: Point) =>
    recording.editPlayers((curAnchors, curEnds) =>
      hideDetection(curAnchors, curEnds, detectionFrame, point),
    );

  const movePlayerOnCourt = (playerId: string, courtPoint: Point) => {
    const imagePt = courtPointToImage(courtPoint, activeCourtToImage, activeLens);
    if (!imagePt) {
      recording.notify(
        segment
          ? "Calibrate this Camera View first (or point is outside the video frame)"
          : "Seek to a calibrated Play Segment to place Players",
      );
      return;
    }
    recording.editPlayers((curAnchors, curEnds) =>
      setPlayerAnchor(
        curAnchors,
        curEnds,
        match,
        frame,
        playerId,
        "position",
        imagePt,
        courtPoint.y,
        oppositeEndFlipYFt,
      ),
    );
    if (!calibrating) setAnnotateSelectedPlayerId(null);
  };

  const placeSelectedOnCourt = (courtPoint: Point) => {
    if (!selectedPlayerId) return recording.notify("Select a Player first");
    movePlayerOnCourt(selectedPlayerId, courtPoint);
  };

  const swapTeam = (team: "a" | "b") => {
    if (annotating && parkedOnShot(games, current, frame)) {
      // Parked on the selected Shot's contact: swap those teammates on the Shot too, as one step.
      const teamId = team === "a" ? match.team_a_id : match.team_b_id;
      return recording.editRecording((rec) => {
        const players = swapTeamPartners(
          rec.anchors,
          rec.teamEnds,
          match,
          team,
          frame,
          playerTracking.frameData,
        );
        const shot = swapShotTeammates(
          { games: rec.games, selection: current, roster, frame },
          teamId,
        );
        return {
          recording: {
            ...rec,
            anchors: players.anchors,
            teamEnds: players.teamEnds,
            games: shot.games,
          },
          message: `${players.message}; ${shot.message.toLowerCase()}`,
        };
      });
    }
    recording.editPlayers((curAnchors, curEnds) =>
      swapTeamPartners(curAnchors, curEnds, match, team, frame, playerTracking.frameData),
    );
  };

  const swapEnds = () => {
    recording.editPlayers((curAnchors, curEnds) =>
      swapTeamEnds(curAnchors, curEnds, match, frame, playerTracking.frameData?.near_team_id),
    );
  };
  /** Runs a Rally Log edit (`lib/annotate`) and follows its selection. */
  const annotateEdit = (
    edit: (ctx: AnnotateContext) => AnnotateEdit,
    at: { frame?: number; selection?: Selection } = {},
  ): AnnotateEdit | null => {
    const result = recording.editGames((list) =>
      edit({
        games: list,
        selection: clampSelection(list, at.selection ?? rallySelection),
        roster,
        frame: at.frame ?? frame,
        lastFrame,
      }),
    );
    if (result) changeRallySelection(result.selection);
    return result;
  };

  /** The field under the cursor on the shown Inspector tab, which `C` and `A` act on. */
  const cursorField = (): ShotField | RallyField | undefined =>
    inspectorTab === "shot" ? SHOT_FIELDS[cursor.shot] : RALLY_FIELDS[cursor.rally];

  /** Moves the field cursor to a field, on the Inspector tab that owns it. */
  const focusField = (tab: InspectorTab, field: ShotField | RallyField) => {
    showInspectorTab(tab);
    const index =
      tab === "shot"
        ? SHOT_FIELDS.indexOf(field as ShotField)
        : RALLY_FIELDS.indexOf(field as RallyField);
    if (index >= 0) setCursor((c) => ({ ...c, [tab]: index }));
  };

  const toggleChallenge = () => {
    if (!currentRally) return recording.notify("Select a Rally first");
    focusField("rally", "challenge");
    if (editor === "challenge") return setEditor(null);
    if (!currentRally.challenge) annotateEdit((ctx) => setChallenge(ctx, EMPTY_CHALLENGE));
    setEditor("challenge");
  };

  /** Maps a Monitor click on the playhead frame to court feet and sets the selected Shot's landing. */
  const setLandingFromMonitor = (imagePoint: Point) => {
    if (!currentShot) return;
    if (!frameMapping.ok) {
      recording.notify(frameMapping.reason);
      return;
    }
    const courtPoint = unproject(frameMapping.courtToImage, imagePoint, frameMapping.lens);
    if (
      !courtPoint ||
      Math.abs(courtPoint.x) > COURT_BOUNDS.x + MONITOR_LANDING_MARGIN_FT ||
      Math.abs(courtPoint.y) > COURT_BOUNDS.y + MONITOR_LANDING_MARGIN_FT
    ) {
      recording.notify(
        "Click is off the court plane; click the bounce on the ground or set the landing on the Court",
      );
      return;
    }
    focusField("shot", "landing");
    annotateEdit((c) => setLanding(c, courtPoint));
  };

  // Kept: the compiler can't cache this projection, so PlayerOverlay would get a new landing
  // on every render.
  const monitorLanding: MonitorLanding | null = useMemo(() => {
    if (!annotating || !currentShot?.landing.value || !activeCourtToImage) return null;
    const at = courtPointToImage(currentShot.landing.value, activeCourtToImage, activeLens);
    if (!at) return null;
    const hitter = currentShot.hitter_id.value;
    const team = teamKey(roster, match.players.find((p) => p.id === hitter)?.team_id ?? null);
    return { at, team };
  }, [annotating, currentShot, activeCourtToImage, activeLens, roster, match.players]);

  /** Fits the Timeline to a Rally (8% padding); false for an Unseen Rally. */
  const fitRally = (rally = currentRally): boolean => {
    if (!rally || rally.start_frame === null) return false;
    const last = shotsOf(rally).at(-1)?.contact_frame.value ?? rally.start_frame;
    const end = rally.end_frame ?? Math.max(rally.start_frame, last);
    setView(fitRange(rally.start_frame, end, totalFrames));
    return true;
  };
  const fitVideo = () => setView(fullView(totalFrames));

  /** Selects a Rally (its first Shot), fits the Timeline to it and seeks to its start. */
  const goToRally = (next: Selection) => {
    changeRallySelection(next);
    const rally = selectedRally(games, next);
    if (!rally) return;
    fitRally(rally);
    const shot = next.entry === null ? undefined : rally.entries[next.entry];
    const target = isShot(shot) ? shot.contact_frame.value : rally.start_frame;
    if (target !== null) controls.seek(target);
  };

  const didResume = useRef(false);
  const resumeAt = useEffectEvent((game: number, rally: number) => {
    showInspectorTab("rally");
    goToRally({ game, rally, entry: null });
  });
  const loadedGames = recordingState.recording?.games;
  useEffect(() => {
    if (!annotating || !resume) {
      didResume.current = false;
      return;
    }
    if (didResume.current || !loadedGames) return;
    const point = findResumeRally(loadedGames);
    // A framed Rally must wait for the video's frame count so the seek is not clamped to 0.
    if (point && point.rally.start_frame !== null && totalFrames === 0) return;
    if (!point) {
      didResume.current = true;
      return;
    }
    const request = requestAnimationFrame(() => {
      didResume.current = true;
      resumeAt(point.gameIndex, point.rallyIndex);
    });
    return () => cancelAnimationFrame(request);
  }, [annotating, resume, loadedGames, totalFrames]);

  /** Selects a Shot or Observation Gap and seeks to a Shot's contact. */
  const goToEntry = (next: Selection) => {
    changeRallySelection(next);
    const entry = selectedRally(games, next)?.entries[next.entry ?? -1];
    if (isShot(entry) && entry.contact_frame.value !== null)
      controls.seek(entry.contact_frame.value);
  };

  /** Applies a deselection step, choosing the Inspector tab and status hint. */
  const applyDeselect = (next: Selection) => {
    if (next.rally === current.rally && next.entry === current.entry) return;
    changeRallySelection(next);
    if (next.rally === null) {
      recording.notify("Rally deselected");
      return;
    }
    showInspectorTab("rally");
    if (!isShot(selectedEntry(games, current))) {
      recording.notify("Observation Gap deselected");
      return;
    }
    if (!shotDeselectHintShownRef.current) {
      shotDeselectHintShownRef.current = true;
      recording.notify("Shot deselected: Court shows live tracking (Esc)");
    } else {
      recording.notify("Shot deselected");
    }
  };

  /** Selects a Rally, or deselects it when clicked again. */
  const selectOrToggleRally = (gi: number, ri: number) => {
    const next = toggleRally(games, current, gi, ri);
    if (next.rally === null) applyDeselect(next);
    else goToRally(next);
  };

  /**
   * `Esc`: closes Go-to popup or Rally editor first, then cancels Player placement (Annotate),
   * then steps selection Shot → Rally → none.
   */
  const handleEscape = () => {
    if (gotoOpen) return setGotoOpen(false);
    if (editor !== null) return setEditor(null);
    if (annotating && annotateSelectedPlayerId !== null) {
      setAnnotateSelectedPlayerId(null);
      recording.notify("Player placement cancelled");
      return;
    }
    applyDeselect(deselectSelection(current));
  };
  /** Navigates straight to a rule issue's Game, Rally, Shot, Inspector tab, and field cursor. */
  const jumpToIssue = (issue: RuleIssue) => {
    const activeIssues = ruleIssues.filter((i) => !i.falsePositive);
    const index = activeIssues.findIndex((i) => i.id === issue.id);
    lastJumpedIssueIdRef.current = issue.id;
    setEditor(null);
    if (isAdjustmentIssue(issue)) {
      changeRallySelection(adjustmentRallySelection(issue));
      setFocused("rallies");
      document.getElementById(issue.id)?.focus();
    } else if (issue.entryIndex !== null) {
      changeRallySelection({
        game: issue.gameIndex,
        rally: issue.rallyIndex,
        entry: issue.entryIndex,
      });
      if (issue.shotFrame !== null) controls.seek(issue.shotFrame);
      focusField("shot", issue.field as ShotField);
    } else {
      const sameRally = current.game === issue.gameIndex && current.rally === issue.rallyIndex;
      changeRallySelection(
        sameRally ? current : selectRally(games, issue.gameIndex, issue.rallyIndex),
      );
      const rally = games[issue.gameIndex]?.rallies[issue.rallyIndex];
      if (rally && rally.start_frame !== null) {
        fitRally(rally);
        controls.seek(rally.start_frame);
      }
      focusField("rally", issue.field as RallyField);
    }
    recording.notify(
      index < 0 ? issue.message : formatIssueHint(issue, index, activeIssues.length),
    );
  };

  /** Cycles chronologically to the next (`1`) or previous (`-1`) rule issue in the Match. */
  const cycleRuleIssue = (direction: 1 | -1) => {
    const focusedField =
      inspectorTab === "shot" ? SHOT_FIELDS[cursor.shot] : RALLY_FIELDS[cursor.rally];
    const next = nextRuleIssue(
      ruleIssues,
      {
        selection: current,
        inspectorTab,
        focusedField,
        lastIssueId: lastJumpedIssueIdRef.current,
      },
      direction,
    );
    if (next) jumpToIssue(next.issue);
    else recording.notify("No rule issues in this Match");
  };

  const snapshotAt = async (at: number) => {
    const cached = playerTracking.cachedAt(at);
    return positionsFromTracking(
      roster,
      cached === undefined ? await playerTracking.trackingAt(at) : (cached ?? undefined),
    );
  };

  /** Adds a Shot at `at`; returns a promise while it waits for Player Tracking. */
  const addShotAt = (at: number): Promise<void> | undefined => {
    const cached = playerTracking.cachedAt(at);
    const add = (tracking: Parameters<typeof positionsFromTracking>[1]) => {
      const result = annotateEdit((c) => addShot(c, positionsFromTracking(roster, tracking)), {
        frame: at,
      });
      if (result && result.games !== games) focusField("shot", "hitter_id");
    };
    if (cached !== undefined) {
      add(cached ?? undefined);
      return undefined;
    }
    return playerTracking.trackingAt(at).then(add);
  };

  const syncFromTracking = async () => {
    const at = currentShot?.contact_frame.value;
    if (at === undefined || at === null) return recording.notify("Select a Shot first");
    const snapshot = await snapshotAt(at);
    annotateEdit((c) => syncShotPositions(c, snapshot));
  };

  // Annotate's Space: at the selected Rally's end, replay it (or play on once it is Done).
  const togglePlayAnnotate = () => {
    const rally = currentRally;
    if (
      !playing &&
      rally &&
      rally.end_frame !== null &&
      rally.start_frame !== null &&
      frame === rally.end_frame &&
      rally.status !== "done"
    ) {
      controls.seek(rally.start_frame);
      controls.play();
      return;
    }
    togglePlay();
  };

  /** A shortcut or menu action, at the frame it was requested on. */
  const executeAnnotate = ({
    action,
    frame: at,
    target,
  }: {
    action: AnnotateAction;
    frame: number;
    target?: MenuSelection;
  }) => {
    // An earlier queued edit (for example, adding a Shot) can change these indices.
    if (target && target.games !== games) {
      return recording.notify("Rallies changed. Open the context menu again");
    }
    const edit = (operation: (ctx: AnnotateContext) => AnnotateEdit) =>
      annotateEdit(operation, { frame: at, selection: target?.selection });
    const activeSelection = target?.selection ?? current;
    switch (action.type) {
      case "rallyStart":
        focusField("rally", "frames");
        return edit(markRallyStart);
      case "rallyEnd":
        focusField("rally", "frames");
        return edit(markRallyEnd);
      case "splitRally": {
        if (totalFrames === 0) return recording.notify("Load the video first");
        const canSplit = splitRallyReason(games, activeSelection, at) === undefined;
        const result = edit(splitRally);
        if (result && canSplit) {
          setEditor(null);
          focusField("rally", "frames");
        }
        return result;
      }
      case "refereeCall":
        focusField("rally", "referee_call");
        return edit((c) => setRefereeCall(c, action.call));
      case "editScore":
        if (!selectedRally(games, activeSelection)) return recording.notify("Select a Rally first");
        changeRallySelection(activeSelection);
        focusField("rally", "score");
        return setEditor("score");
      case "toggleChallenge":
        return toggleChallenge();
      case "unseenRally":
        focusField("rally", "score");
        return edit(insertUnseenRally);
      case "deleteRally":
        setEditor(null);
        return edit(deleteRally);
      case "done": {
        const result = edit(markRallyDone);
        if (result && result.selection.rally !== activeSelection.rally) goToRally(result.selection);
        return;
      }
      case "undone":
        return edit(markRallyInProgress);
      case "nextGame":
        return edit(startNextGame);
      case "mergeGame":
        return edit((c) => mergeIntoPreviousGame(c, action.game));
      case "deleteGame":
        return edit((c) => deleteGame(c, action.game));
      case "addAdjustment":
        return edit((c) => addAdjustment(c, action.game, action.afterRally));
      case "addShot":
        return addShotAt(at);
      case "setBounceFrame":
        focusField("shot", "bounce_frame");
        return edit(setBounceFrame);
      case "shotClass":
        focusField("shot", "shot_class");
        return edit((c) => setShotClass(c, action.value));
      case "contactKind":
        focusField("shot", "contact_kind");
        return edit((c) => setContactKind(c, action.value));
      case "swapPartner":
        focusField("shot", "hitter_id");
        return edit(swapHitterToPartner);
      case "switchTeam":
        focusField("shot", "hitter_id");
        return edit(switchHitterTeam);
      case "flag":
        focusField("shot", action.flag);
        return edit((c) => toggleFlag(c, action.flag));
      case "error":
        focusField("shot", "error");
        return edit((c) => setError(c, action.kind));
      case "gap":
        showInspectorTab("shot");
        return edit((c) => toggleGap(c, action.parity));
      case "deleteEntry":
        return edit(deleteEntry);
      case "cycleCertainty": {
        const field = cursorField();
        if (!field) return;
        let nextStash = stashRef.current;
        edit((c) => {
          const result = cycleCertainty(c, inspectorTab, field, stashRef.current);
          nextStash = result.stash;
          return result.edit;
        });
        stashRef.current = nextStash;
        return;
      }
      case "acceptInferred": {
        const field = cursorField();
        if (!field) return;
        return edit((c) => acceptInferred(c, inspectorTab, field));
      }
      case "shot": {
        const next = nextShotSelection(games, current, action.direction);
        if (!next) return recording.notify(action.direction === 1 ? "Last Shot" : "First Shot");
        showInspectorTab("shot");
        return goToEntry(next);
      }
      case "rally": {
        const next = nextRallySelection(games, current, action.direction);
        if (!next) return recording.notify(action.direction === 1 ? "Last Rally" : "First Rally");
        return goToRally(next);
      }
      case "cursor": {
        const length = inspectorTab === "shot" ? SHOT_FIELDS.length : RALLY_FIELDS.length;
        return setCursor((c) => ({
          ...c,
          [inspectorTab]: (c[inspectorTab] + action.direction + length) % length,
        }));
      }
      case "escape":
        return handleEscape();
    }
  };

  // While `M` waits for Player Tracking, later Annotate commands queue with their frame.
  // Keyboard commands follow the latest selection, while menu commands keep their target.
  const queueAnnotate = useActionQueue(executeAnnotate);
  const runAnnotate = (action: AnnotateAction, at = frame, target?: MenuSelection) =>
    queueAnnotate({ action, frame: at, target });

  const editPlaySegments: RecordingControls["editSegments"] = (edit) =>
    recording.editSegments((list, pending) => {
      const result = edit(list, pending);
      if (selectedSegment && result.segments !== list) {
        const start = selectedSegment.start_frame;
        const nextStart = result.startMoved?.from === start ? result.startMoved.to : start;
        setSegmentSelection(result.segments.find((s) => s.start_frame === nextStart) ?? null);
      }
      return result;
    });

  // The keyboard and lane start/pending actions follow the playhead and pending segment;
  // clip menu items and "End selected Play Segment" pass an explicit target clip.
  const runSegment = (action: SegmentAction, target?: PlaySegment) => {
    if (action.type === "split") {
      if (!calibrating) return recording.notify("Split Play Segment is available in Calibrate");
      if (totalFrames === 0) return recording.notify("Load the video first");
      if (!segments) return recording.notify("Wait for Play Segments to load");
    }
    if (action.type === "cancel") {
      setSegmentSelection(null);
      return recording.cancelPending();
    }
    editPlaySegments((list, pending) => {
      if (target && !list.includes(target)) {
        return { segments: list, pending, startMoved: null, message: "That Play Segment is gone" };
      }
      switch (action.type) {
        case "markIn":
          return markIn(list, pending, frame, target);
        case "markOut":
          return markOut(list, pending, frame, target);
        case "split":
          return splitPlaySegmentAt(list, pending, frame, target);
        case "setView":
          return setCameraView(list, pending, frame, action.view, target);
        case "remove":
          return removeAt(list, pending, frame, target);
      }
    });
  };

  const openMenu: OpenContextMenu = (event, target) => {
    event.preventDefault();
    event.stopPropagation();
    let selection: Selection | undefined;
    switch (target.kind) {
      case "rally":
        selection = selectRally(games, target.game, target.rally);
        showInspectorTab("rally");
        // The menu also replaces an open editor on the same Rally.
        setEditor(null);
        break;
      case "shot":
      case "gap":
        selection = { game: target.game, rally: target.rally, entry: target.entry };
        showInspectorTab("shot");
        break;
      case "game":
        selection = { game: target.game, rally: null, entry: null };
        break;
    }
    if (selection) changeRallySelection(selection);
    if (target.kind === "segment") setSegmentSelection(target.segment);
    else if (target.kind !== "lane") setSegmentSelection(null);
    const trigger = event.currentTarget;
    setFocused(trigger.closest('[data-panel="rallies"]') ? "rallies" : "timeline");
    const { clientX: x, clientY: y } = event;
    const rect = event.button === 0 && x === 0 && y === 0 ? trigger.getBoundingClientRect() : null;
    setMenu({
      workspace,
      target,
      position: rect ? { x: rect.left, y: rect.bottom } : { x, y },
      trigger,
      selection: selection && { games, selection },
    });
  };

  const runMenuCommand = (command: MenuCommand) => {
    if (!menu) return;
    menu.trigger.focus({ preventScroll: true });
    closeMenu();
    switch (command.kind) {
      case "annotate":
        return runAnnotate(command.action, frame, menu.selection);
      case "segment":
        return runSegment(command.action, command.segment);
      case "fitRally":
        return fitRally();
      case "fitVideo":
        return fitVideo();
    }
  };

  const [selection, setSelection] = useState<{ key: string | null; landmark: Landmark | null }>({
    key: null,
    landmark: null,
  });
  const selected =
    selection.key === calibrationKey
      ? selection.landmark
      : nextLandmark(calibration?.landmarks ?? {}, null, calibration?.not_visible ?? []);
  const select = (landmark: Landmark | null) => setSelection({ key: calibrationKey, landmark });

  const place = (landmark: Landmark, point: Point, how: "click" | "drag") => {
    if (!segment) return;
    recording.editCalibrations((list) => {
      const edit = placeLandmark(list, segment, frame, landmark, point);
      // The first click creates the Calibration; the selection follows it either way.
      if (edit.edited) {
        const next =
          how === "drag"
            ? landmark
            : nextLandmark(edit.edited.landmarks, landmark, edit.edited.not_visible);
        setSelection({ key: fitKey(edit.edited), landmark: next });
      }
      return edit;
    });
  };

  const setNotVisible = (landmark: Landmark) => {
    if (!segment) return;
    recording.editCalibrations((list) => {
      const edit = markNotVisible(list, segment, frame, landmark);
      if (edit.edited) {
        const next = nextLandmark(edit.edited.landmarks, landmark, edit.edited.not_visible);
        setSelection({ key: fitKey(edit.edited), landmark: next });
      }
      return edit;
    });
  };

  const confirmOne = (landmark: Landmark) => {
    if (!segment) return;
    const resolved =
      calibration && frame === calibration.reference_frame
        ? activeFit?.resolved_landmarks[landmark]
        : undefined;
    recording.editCalibrations((list) =>
      confirmLandmark(list, segment.camera_view, frame, landmark, resolved),
    );
  };

  const confirmAllHere = () => {
    if (!segment) return;
    const resolved =
      calibration && frame === calibration.reference_frame
        ? activeFit?.resolved_landmarks
        : undefined;
    recording.editCalibrations((list) =>
      confirmAllLandmarks(list, segment.camera_view, frame, resolved),
    );
  };

  // Auto-detect's session state, for the Calibration `key` it ran on (or created). For Undo,
  // `edited` is the Calibration it changed and `before` how it was, null if Auto-detect made it.
  const [autoDetectRun, setAutoDetectRun] = useState<{
    key: string;
    status: AutoDetectStatus;
    undo?: { edited: Calibration; before: Calibration | null };
  } | null>(null);
  const autoDetectRequest = useRef(0);
  if (
    autoDetectRun &&
    autoDetectRun.key !== calibrationKey &&
    autoDetectRun.status.state !== "running"
  ) {
    setAutoDetectRun(null);
  }
  const autoDetect = autoDetectRun?.key === calibrationKey ? autoDetectRun : null;

  const runAutoDetect = async () => {
    if (!segment || !calibrationKey) {
      return recording.notify("Go to a Play Segment to calibrate its Camera View");
    }
    if (autoDetect?.status.state === "running") return;
    if (!videoReady) return recording.notify("Auto-detect needs the converted video");
    if (landmarkCounts(calibration).remaining === 0) {
      return recording.notify("All Landmarks placed: clear one to detect it again");
    }
    const at = frame;
    const onSegment = segment;
    const key = calibrationKey;
    // Landmarks clicked on this frame seed the search and say which way round the court is.
    const hints = Object.fromEntries(
      Object.entries(calibration?.landmarks ?? {})
        .filter(([, placed]) => placed.frame === at)
        .map(([landmark, placed]) => [landmark, { x: placed.x, y: placed.y }]),
    );
    const request = ++autoDetectRequest.current;
    setAutoDetectRun({ key, status: { state: "running", frame: at } });
    let detected;
    try {
      detected = await detectLandmarks(match.id, onSegment.camera_view, at, hints);
    } catch (error) {
      if (request !== autoDetectRequest.current) return;
      const message = error instanceof Error ? error.message : String(error);
      return setAutoDetectRun({ key, status: { state: "error", frame: at, message } });
    }
    if (request !== autoDetectRequest.current) return;
    if (!detected.found) return setAutoDetectRun({ key, status: { state: "failed", frame: at } });
    recording.editCalibrations((list) => {
      const before = calibrationAt(list, onSegment.camera_view, at) ?? null;
      const edit = fillDetectedLandmarks(list, onSegment, at, detected);
      const editedKey = edit.edited ? fitKey(edit.edited) : key;
      const expected = Object.fromEntries(
        edit.left.flatMap((landmark) => {
          const point = detected.expected[landmark];
          return point ? [[landmark, point]] : [];
        }),
      );
      setAutoDetectRun({
        key: editedKey,
        undo: edit.edited && { edited: edit.edited, before },
        status: {
          state: "done",
          frame: at,
          placed: edit.placed.length,
          notVisible: edit.notVisible.length,
          left: edit.left,
          expected,
          undoable: Boolean(edit.edited),
        },
      });
      if (edit.edited) {
        const first = nextLandmark(edit.edited.landmarks, null, edit.edited.not_visible);
        setSelection({ key: editedKey, landmark: first });
      }
      return edit;
    });
  };

  const undoAutoDetect = () => {
    const undo = autoDetect?.undo;
    if (!undo) return;
    recording.editCalibrations((list) => restoreCalibration(list, undo.edited, undo.before));
    setAutoDetectRun(null);
  };

  // Where Auto-detect expects the selected Landmark on this frame, while it is still to click.
  const expectedAt =
    autoDetect?.status.state === "done" &&
    autoDetect.status.frame === frame &&
    selected &&
    !calibration?.landmarks[selected] &&
    !calibration?.not_visible.includes(selected)
      ? (autoDetect.status.expected[selected] ?? null)
      : null;

  const calibrate = (action: CalibrationAction) => {
    if (!segment) return recording.notify("Go to a Play Segment to calibrate its Camera View");
    switch (action) {
      case "new":
        return recording.editCalibrations((list) => newCalibration(list, segment, frame));
      case "skip": {
        const next = skipLandmark(selected);
        select(next);
        return recording.notify(`Next: ${landmarkLabel(next)}`);
      }
      case "clear":
        if (!selected) return recording.notify("Pick a Landmark in the list first");
        return recording.editCalibrations((list) =>
          clearLandmark(list, segment.camera_view, frame, selected),
        );
      case "notVisible":
        if (!selected) return recording.notify("Pick a Landmark in the list first");
        return setNotVisible(selected);
      case "confirm":
        if (!selected) return recording.notify("Pick a Landmark in the list first");
        return confirmOne(selected);
      case "autoDetect":
        return void runAutoDetect();
    }
  };

  // Reconcile the Timeline while rendering so duration and playhead updates use one view.
  // Page on frame changes outside a middle-button pan.
  if (previousPosition.totalFrames !== totalFrames || previousPosition.frame !== frame) {
    const position = { frame, totalFrames };
    const nextView = reconcileView(view, previousPosition, position, !panningTimeline);
    setPreviousPosition(position);
    if (nextView !== view) setView(nextView);
  }

  // Annotate pauses at the selected Rally's end frame, unless the Rally is Done or playback
  // started after it (docs/annotation-ui.md, "Monitor").
  const [playStart, setPlayStart] = useState<{ playing: boolean; frame: number | null }>({
    playing,
    frame: null,
  });
  if (playStart.playing !== playing) {
    setPlayStart({ playing, frame: playing ? frame : null });
  }
  const pauseAtEnd = useEffectEvent((shown: number) => {
    const rally = currentRally;
    const start = playStart.frame;
    if (!annotating || !playing || !rally || rally.end_frame === null) return;
    if (rally.status === "done" || start === null || start > rally.end_frame) return;
    if (shown >= rally.end_frame) {
      controls.pause();
      controls.seek(rally.end_frame);
      recording.notify("End of Rally: Space replays it, Enter marks it Done");
    }
  });
  useEffect(() => {
    if (playing) pauseAtEnd(frame);
  }, [frame, playing]);

  const zoom = (direction: "in" | "out") =>
    setView((v) => zoomView(v, direction === "in" ? 1 / ZOOM_STEP : ZOOM_STEP, frame, totalFrames));

  // An Effect Event reads the latest frame, speed and controls, so the window listener is added
  // once instead of again on every frame during playback.
  const playPause = () => (annotating ? togglePlayAnnotate() : togglePlay());
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const run = (action: PlayerAction) => {
      switch (action.type) {
        case "togglePlay":
          return playPause();
        case "step":
          return step(action.frames, action.pause);
        case "setSpeed":
          return setSpeed(action.speed);
        case "openGoto":
          return setGotoOpen(true);
      }
    };
    if (event.defaultPrevented || pendingCloudTrack !== null) return;
    if (menu) {
      if (event.key === "Escape") {
        event.preventDefault();
        menu.trigger.focus({ preventScroll: true });
        closeMenu();
      }
      return;
    }
    if (isTextEntry(event.target)) return;
    if (
      (event.key === " " || event.key === "Enter") &&
      event.target instanceof Element &&
      event.target.closest(
        "button[data-court-control], .players-status button, .ball-untracked-overlay button, [data-calibrate-section-toggle], .badge button, .card-toggle, .players-swap-group button",
      )
    ) {
      if (!event.repeat && keyAction(event, speed)?.type === "togglePlay") {
        spaceKey.current = "control";
      }
      return;
    }
    if (!calibrating && isPanelSwapKey(event)) {
      event.preventDefault();
      if (!event.repeat) swapPanels();
      return;
    }
    if (showRuleChecks && recordingState.recording) {
      const issueDirection = ruleIssueKeyAction(event);
      if (issueDirection !== null) {
        event.preventDefault();
        if (!event.repeat) cycleRuleIssue(issueDirection);
        return;
      }
    }
    if (totalFrames > 0) {
      const historyAction = historyKeyAction(event);
      if (historyAction) {
        event.preventDefault();
        if (!event.repeat) recording[historyAction]();
        return;
      }
    }
    if (isSplitKey(event)) {
      event.preventDefault();
      if (event.repeat) return;
      switch (workspace) {
        case "annotate":
          if (!recordingState.recording) return recording.notify("Wait for Rallies to load");
          runAnnotate({ type: "splitRally" });
          return;
        case "calibrate":
          runSegment({ type: "split" });
          return;
        case "review":
          recording.notify(
            "Split Rally is available in Annotate; Split Play Segment is available in Calibrate",
          );
          return;
      }
    }
    if (annotating && recordingState.recording) {
      const annotateAction = annotateKeyAction(event);
      if (annotateAction) {
        event.preventDefault();
        if (event.repeat && annotateAction.type !== "shot" && annotateAction.type !== "cursor") {
          return;
        }
        runAnnotate(annotateAction);
        return;
      }
    }
    // Review does not run `annotateKeyAction`, so handle unmodified `Esc` here to match Annotate's
    // editor-close and Shot → Rally deselection.
    if (
      reviewing &&
      recordingState.recording &&
      event.key === "Escape" &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey
    ) {
      event.preventDefault();
      if (!event.repeat) handleEscape();
      return;
    }
    if (calibrating && totalFrames > 0) {
      const segmentAction = segmentKeyAction(event);
      if (segmentAction) {
        event.preventDefault();
        if (!event.repeat) runSegment(segmentAction);
        return;
      }
      if (calibrateTab === "landmarks") {
        const calibrationAction = calibrationKeyAction(event);
        if (calibrationAction) {
          event.preventDefault();
          if (!event.repeat) calibrate(calibrationAction);
          return;
        }
      }
    }
    const zoomDirection = zoomKeyAction(event);
    if (zoomDirection) {
      event.preventDefault();
      zoom(zoomDirection);
      return;
    }
    const action = keyAction(event, speed);
    if (!action) return;
    event.preventDefault();
    // Only frame stepping repeats while a key is held.
    if (event.repeat && action.type !== "step") return;
    if (action.type === "togglePlay" && (!calibrating || calibrateTab !== "landmarks")) {
      // Wait to see whether the operator uses Space for a Court pan.
      spaceKey.current = "play";
      return;
    }
    run(action);
  });

  const onKeyUp = useEffectEvent((event: KeyboardEvent) => {
    if (pendingCloudTrack !== null) return;
    if (event.key !== " " && event.code !== "Space") return;
    const previous = spaceKey.current;
    spaceKey.current = "up";
    if (previous === "used") {
      // A pan can start with a header button focused. Release must not activate that button.
      event.preventDefault();
    } else if (previous === "play" && !event.defaultPrevented && !isTextEntry(event.target)) {
      playPause();
    }
  });
  useEffect(() => {
    const down = (event: KeyboardEvent) => onKeyDown(event);
    const up = (event: KeyboardEvent) => onKeyUp(event);
    const blur = () => {
      spaceKey.current = "up";
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", blur);
    };
  }, []);

  // The panel last pressed gets the focus outline.
  useEffect(() => {
    const grid = gridRef.current;
    if (!grid) return;
    const onPointerDown = (event: PointerEvent) => {
      const panel = event.target instanceof Element ? event.target.closest("[data-panel]") : null;
      if (panel instanceof HTMLElement) setFocused(panel.dataset.panel as PanelId);
    };
    grid.addEventListener("pointerdown", onPointerDown);
    return () => grid.removeEventListener("pointerdown", onPointerDown);
  }, []);

  const gridRect = () => gridRef.current?.getBoundingClientRect();

  // Fixed per Match: a URL that changed on a later render would reload the video. Keep this a
  // plain string derived only from id and video_status so equal renders compare equal.
  const src = match.video_status === "ready" ? matchVideoUrl(match.id) : null;

  const swapButton = !calibrating && (
    <button
      type="button"
      className="icon-button panel-swap"
      data-court-control
      aria-label="Swap Court and Monitor"
      aria-pressed={swapped}
      title={"Swap Court and Monitor (`)"}
      onClick={swapPanels}
    >
      ⇄
    </button>
  );

  const interactiveOverlay =
    calibrating && calibrateTab === "landmarks" && segments ? (
      <CalibrationOverlay
        videoRef={videoRef}
        frame={frame}
        calibration={calibration}
        fit={activeFit}
        lastFit={calibration && recordingState.fits.get(fitKey(calibration))}
        frameMatrix={cameraMotion.frameMatrix}
        frameLens={cameraMotion.frameLens}
        unmapped={cameraMotion.frameUnmapped}
        selected={selected}
        expected={expectedAt}
        editable={Boolean(segment)}
        onPlace={place}
        onSelect={select}
        onBlocked={recording.notify}
      />
    ) : (calibrating && calibrateTab === "players") ||
      (annotating && (showPlayerOverlay || Boolean(currentShot))) ? (
      <PlayerOverlay
        key={workspace}
        videoRef={videoRef}
        players={match.players}
        frameData={playerTracking.frameData}
        selectedPlayerId={selectedPlayerId}
        editable={Boolean(segment)}
        showPlayers={calibrating || showPlayerOverlay}
        clickEmptyPlaces={calibrating && calibrateTab === "players"}
        landing={monitorLanding}
        landingMapped={frameMapping.ok}
        magnify={!playing}
        onSetLanding={annotating && currentShot ? setLandingFromMonitor : undefined}
        onSelectPlayer={setSelectedPlayerId}
        onDeselectPlayer={deselectPlayer}
        onAssignDetection={assignPlayerDetection}
        onMovePlayer={movePlayerOnMonitor}
        anchors={anchors}
        onUnassignPlayer={removePlayerAnchor}
        onHideDetection={hidePlayerDetection}
        onOpenBoxMenu={controls.pause}
        onBackgroundClick={annotating ? togglePlayAnnotate : undefined}
      />
    ) : null;
  const markedBallEvents: MarkedBallEvent[] = [];
  if (showBallOverlay && segment) {
    const firstMarked = Math.max(segment.start_frame, frame - BALL_TRAIL_FRAMES);
    for (const ev of ballEvents.events) {
      if (ev.kind !== "net_crossing" && ev.frame >= firstMarked && ev.frame <= frame) {
        markedBallEvents.push(ev);
      }
    }
  }
  const untrackedBallStatus = playheadBallSpan?.cancelling
    ? "Cancelling…"
    : playheadBallSpan?.status === "running"
      ? playheadBallSpan.backend === "cloud"
        ? `Tracking on cloud: ${playheadBallSpan.phase ? CLOUD_PHASE_LABELS[playheadBallSpan.phase] : "Running"}`
        : `Tracking ${Math.round(playheadTracking?.progress ?? 0)}%`
      : playheadBallSpan?.status === "queued"
        ? "Queued"
        : null;
  const ballOverlay =
    showBallOverlay && segment ? (
      videoReady && playheadTracking && playheadBallSpan && !playheadBallSpan.tracked ? (
        <div
          className="ball-untracked-overlay"
          role="presentation"
          onClick={(event) => event.stopPropagation()}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <span className="ball-model-id mono">{playheadTracking.ball_model}</span>
          {playheadTracking.ball_model_warning && (
            <span className="ball-model-warning" role="alert">
              {playheadTracking.ball_model_warning}
            </span>
          )}
          <div className="ball-untracked-actions">
            {playheadBallSpan.cancelling ? (
              <span>Cancelling…</span>
            ) : playheadBallSpan.status === "running" || playheadBallSpan.status === "queued" ? (
              <>
                <span>{untrackedBallStatus}</span>
                {playheadBallSpan.item_id !== null && (
                  <button
                    type="button"
                    className="button"
                    disabled={playerTracking.status === null || playerTracking.queueBusy}
                    onClick={() => playerTracking.cancelTracking(playheadBallSpan.item_id!)}
                  >
                    <span aria-hidden="true">× </span>Cancel
                  </button>
                )}
              </>
            ) : (
              <button
                type="button"
                className="button primary"
                disabled={playerTracking.status === null || playerTracking.queueBusy}
                onClick={() =>
                  requestTrack(
                    { taskKind: "ball", segments: [segment], priorityFrame: frame },
                    computeBackend,
                  )
                }
              >
                Track ball{ON_BACKEND[computeBackend]}
              </button>
            )}
          </div>
        </div>
      ) : (
        <BallOverlay
          videoRef={videoRef}
          frame={frame}
          currentPoint={ballTracking.currentPoint}
          trail={ballTracking.trail}
          events={markedBallEvents}
          model={ballTracking.model}
          warning={playheadTracking?.ball_model_warning ?? null}
        />
      )
    ) : null;

  const content = (
    <div className="match-frame">
      <div
        ref={gridRef}
        className="workspace"
        style={
          {
            "--w-side": baseSizeToRem(sizes.side),
            "--h-bottom": baseSizeToRem(sizes.bottom),
            "--w-rallies": baseSizeToRem(sizes.rallies),
          } as React.CSSProperties
        }
      >
        <div className={`workspace-top ${calibrating ? "calibrating" : ""}`}>
          <Monitor
            match={match}
            src={src}
            title={calibrating ? CALIBRATE_MONITOR_TITLES[calibrateTab] : "Program"}
            videoRef={videoRef}
            state={state}
            controls={annotating ? { ...controls, togglePlay: togglePlayAnnotate } : controls}
            annotate={
              annotating
                ? {
                    onRallyStart: () => runAnnotate({ type: "rallyStart" }),
                    onRallyEnd: () => runAnnotate({ type: "rallyEnd" }),
                    onAddShot: () => runAnnotate({ type: "addShot" }),
                    onRally: (direction) => runAnnotate({ type: "rally", direction }),
                    onShot: (direction) => runAnnotate({ type: "shot", direction }),
                    rallyRange:
                      currentRally && currentRally.start_frame !== null
                        ? `R${currentRally.number} ${currentRally.start_frame}–${currentRally.end_frame ?? "…"}`
                        : null,
                  }
                : undefined
            }
            gotoOpen={gotoOpen}
            onCloseGoto={() => setGotoOpen(false)}
            focused={focused === "monitor"}
            compact={swapped}
            swapButton={swapButton}
            cameraView={segments ? (monitorSegment?.camera_view ?? "none") : null}
            headerTools={
              src && (
                <div className="monitor-player-tools">
                  {annotating && (
                    <button
                      type="button"
                      className={`icon-button ${showPlayerOverlay ? "active" : ""}`}
                      aria-pressed={showPlayerOverlay}
                      title="Toggle Player overlay on the Monitor"
                      onClick={() => setShowPlayerOverlay((v) => !v)}
                    >
                      Players
                    </button>
                  )}
                  <button
                    type="button"
                    className={`icon-button ${showBallOverlay ? "active" : ""}`}
                    aria-label="Ball"
                    aria-pressed={showBallOverlay}
                    title="Toggle Ball overlay on the Monitor"
                    onClick={toggleBallOverlay}
                  >
                    <Icon name="ball" />
                  </button>
                  {annotating && (
                    <>
                      <button
                        type="button"
                        className="icon-button"
                        title="Swap Team A partners from the playhead forward"
                        onClick={() => swapTeam("a")}
                      >
                        Swap A
                      </button>
                      <button
                        type="button"
                        className="icon-button"
                        title="Swap Team B partners from the playhead forward"
                        onClick={() => swapTeam("b")}
                      >
                        Swap B
                      </button>
                      <button
                        type="button"
                        className="icon-button"
                        title="Swap near and far Team ends from the playhead forward"
                        onClick={swapEnds}
                      >
                        Swap ends
                      </button>
                    </>
                  )}
                </div>
              )
            }
            overlay={
              interactiveOverlay || ballOverlay ? (
                <>
                  {ballOverlay}
                  {interactiveOverlay}
                </>
              ) : undefined
            }
          />
          <Splitter
            className="splitter-side"
            orientation="vertical"
            label="Resize the right column"
            value={baseSizeToScreenPx(sizes.side, scale)}
            onDrag={(x) => {
              const rect = gridRect();
              if (rect) resize("side", screenPxToBaseSize("side", rect.right - x, scale));
            }}
            onNudge={(delta) => resize("side", sizes.side - delta)}
          />
          {calibrating ? (
            <CalibrationPanel
              matchId={match.id}
              focused={focused === "calibration"}
              frame={frame}
              segment={segment}
              calibration={calibration}
              calibrations={calibrations}
              fits={recordingState.fits}
              motion={cameraMotion.motion}
              motionBusy={cameraMotion.queueBusy}
              motionError={cameraMotion.queueError}
              unmappedRange={unmappedHere}
              selected={selected}
              onSelect={select}
              onSeek={controls.seek}
              onDelete={(cameraView, from) =>
                recording.editCalibrations((list) => deleteCalibration(list, cameraView, from))
              }
              onReuse={(source) => {
                if (!segment) return;
                recording.editCalibrations((list) =>
                  reuseCalibration(list, source, segment, frame),
                );
              }}
              onReanchor={() => {
                if (!segment) return;
                recording.editCalibrations((list) => reanchorCalibration(list, segment, frame));
              }}
              onMarkNotVisible={setNotVisible}
              onClearLandmark={(landmark) => {
                if (!segment) return;
                recording.editCalibrations((list) =>
                  clearLandmark(list, segment.camera_view, frame, landmark),
                );
              }}
              onConfirmLandmark={confirmOne}
              onConfirmAll={confirmAllHere}
              autoDetect={autoDetect?.status ?? null}
              autoDetectUnavailable={
                videoReady ? undefined : "Auto-detect needs the converted video"
              }
              onAutoDetect={() => void runAutoDetect()}
              onUndoAutoDetect={undoAutoDetect}
              onCancelMotion={cameraMotion.cancelMotion}
              onReorderMotion={cameraMotion.reorderMotion}
              onRetryMotion={cameraMotion.retryMotion}
              activeTab={calibrateTab}
              onTabChange={setCalibrateTab}
              trackingBanner={calibrateTab === "ball" ? ballBanner : trackingBanner}
              ballPanel={
                <BallPanel
                  matchId={match.id}
                  tracking={playerTracking.status}
                  busy={playerTracking.queueBusy}
                  error={playerTracking.queueError}
                  onTrack={(ballSegments, backend, onQueued) =>
                    requestTrack(
                      { taskKind: "ball", segments: ballSegments, priorityFrame: frame },
                      backend,
                      onQueued,
                    )
                  }
                  onCancel={playerTracking.cancelTracking}
                  onReorder={playerTracking.reorderTracking}
                  onSeek={controls.seek}
                  onFindEvents={(eventSegments) =>
                    requestTrack(
                      { taskKind: "ball_events", segments: eventSegments, priorityFrame: frame },
                      "cloud",
                    )
                  }
                  onCancelEvents={playerTracking.cancelItems}
                />
              }
              playersPanel={
                <PlayersPanel
                  match={match}
                  frame={frame}
                  tracking={playerTracking.status}
                  frameData={playerTracking.frameData}
                  anchors={anchors}
                  teamEnds={teamEnds}
                  selectedPlayerId={selectedPlayerId}
                  onSelectPlayer={setSelectedPlayerId}
                  queueBusy={playerTracking.queueBusy}
                  queueError={playerTracking.queueError}
                  onTrack={(playerSegments, backend, onQueued) =>
                    requestTrack(
                      { taskKind: "player_layer1", segments: playerSegments, priorityFrame: frame },
                      backend,
                      onQueued,
                    )
                  }
                  onCancelTrack={playerTracking.cancelTracking}
                  onReorderTrack={playerTracking.reorderTracking}
                  onSwapTeam={swapTeam}
                  onSwapEnds={swapEnds}
                  onMovePlayerOnCourt={movePlayerOnCourt}
                  onPlacePlayerOnCourt={placeSelectedOnCourt}
                  courtNavigation={courtNavigation}
                  onSeek={controls.seek}
                  onCalibrate={(start) => {
                    setCalibrateTab("landmarks");
                    controls.seek(start);
                  }}
                  onDeleteAnchor={removePlayerAnchor}
                  onDeleteTeamEnd={(effectiveFrom) =>
                    recording.editPlayers((curAnchors, curEnds) =>
                      deleteTeamEnd(curAnchors, curEnds, effectiveFrom),
                    )
                  }
                />
              }
            />
          ) : (
            <>
              <CourtPanel
                match={match}
                focused={focused === "court"}
                slot={courtSlot}
                navigation={courtNavigation}
                swapButton={swapButton}
                trackingBanner={courtBanner}
                playersPending={showTrackingBanner}
                ballFlights={ballFlights}
                frame={frame}
                frameData={playerTracking.frameData}
                teamEnds={teamEnds}
                selectedPlayerId={selectedPlayerId}
                onSelectPlayer={setSelectedPlayerId}
                onDeselectPlayer={deselectPlayer}
                onMovePlayer={movePlayerOnCourt}
                onPlaceOnCourt={placeSelectedOnCourt}
                roster={roster}
                shot={currentShot}
                previousShot={
                  currentRally && current.entry !== null
                    ? shotsOf(currentRally).findLast(
                        (s) => currentRally.entries.indexOf(s) < current.entry!,
                      )
                    : undefined
                }
                onSetLanding={(point) => {
                  focusField("shot", "landing");
                  annotateEdit((c) => setLanding(c, point));
                }}
                onMoveShotPlayer={(playerId, point) => {
                  annotateEdit((c) => moveShotPosition(c, playerId, point));
                  setAnnotateSelectedPlayerId(null);
                }}
                onDeselectShot={() => {
                  if (current.entry !== null) applyDeselect({ ...current, entry: null });
                }}
              />
              <InspectorPanel
                focused={focused === "inspector"}
                tab={inspectorTab}
                onTabChange={showInspectorTab}
                games={games}
                position={match.franchise_position}
                selection={current}
                roster={roster}
                frame={frame}
                cursor={cursor}
                onCursor={(tab, index) => setCursor((c) => ({ ...c, [tab]: index }))}
                editor={editor}
                onOpenEditor={setEditor}
                onCloseEditor={(field) => setEditor((active) => (active === field ? null : active))}
                onToggleChallenge={toggleChallenge}
                onEdit={(edit) => annotateEdit(edit)}
                onMoveContactHere={() => {
                  if (current.entry === null) return;
                  annotateEdit((c) => moveContact(c, current.entry!, frame));
                }}
                onSyncFromTracking={() => void syncFromTracking()}
                onDeleteRally={() => runAnnotate({ type: "deleteRally" })}
                issues={showRuleChecks ? ruleIssues : undefined}
                onSelectIssue={jumpToIssue}
              />
            </>
          )}
        </div>
        <Splitter
          className="splitter-bottom"
          orientation="horizontal"
          label="Resize the bottom row"
          value={baseSizeToScreenPx(sizes.bottom, scale)}
          onDrag={(_x, y) => {
            const rect = gridRect();
            if (rect) resize("bottom", screenPxToBaseSize("bottom", rect.bottom - y, scale));
          }}
          onNudge={(delta) => resize("bottom", sizes.bottom - delta)}
        />
        <RalliesPanel
          focused={focused === "rallies"}
          games={games}
          position={match.franchise_position}
          selection={current}
          roster={roster}
          issues={showRuleChecks ? ruleIssues : undefined}
          onSelectRally={selectOrToggleRally}
          onContextMenu={openMenu}
          onSelectGame={(gi) => changeRallySelection({ game: gi, rally: null, entry: null })}
          onAddUnseen={() => runAnnotate({ type: "unseenRally" })}
          onAddGame={() => runAnnotate({ type: "nextGame" })}
          onDeleteGame={(gi) => annotateEdit((c) => deleteGame(c, gi))}
          onEditAdjustment={(gi, index, change) =>
            annotateEdit((c) => editAdjustment(c, gi, index, change))
          }
        />
        <Splitter
          className="splitter-rallies"
          orientation="vertical"
          label="Resize the Rallies panel"
          value={baseSizeToScreenPx(sizes.rallies, scale)}
          onDrag={(x) => {
            const rect = gridRect();
            if (rect) resize("rallies", screenPxToBaseSize("rallies", x - rect.left, scale));
          }}
          onNudge={(delta) => resize("rallies", sizes.rallies + delta)}
        />
        <Timeline
          view={view}
          onViewChange={setView}
          onPanningChange={setPanningTimeline}
          frame={frame}
          totalFrames={totalFrames}
          playing={playing}
          onSeek={controls.seek}
          onZoom={zoom}
          focused={focused === "timeline"}
          segments={segments}
          selectedSegment={selectedSegment}
          onSelectSegment={setSegmentSelection}
          onContextMenu={openMenu}
          unmappedRanges={calibrating ? unmappedRanges : undefined}
          pending={calibrating ? recordingState.pending : null}
          onMoveEdge={(segmentStart, edge, to) =>
            editPlaySegments((list, pending) => moveEdge(list, pending, segmentStart, edge, to))
          }
          onPreviewEdge={(target, reason) => {
            controls.preview(target);
            setEdgeDragHint(reason);
          }}
          ballEvents={ballEvents.events}
          ballEventsModel={ballEvents.model}
          ballEventsFrom={ballEvents.from}
          rallyLog={{
            games,
            position: match.franchise_position,
            otherMatches,
            selection: current,
            roster,
            onSelectRally: (gi, ri, mode) => {
              if (calibrating) {
                changeRallySelection({ game: gi, rally: ri, entry: null });
                const start = games[gi]?.rallies[ri]?.start_frame;
                if (start != null) controls.seek(start);
              } else if (mode === "edge-drag") {
                changeRallySelection(selectRally(games, gi, ri));
                showInspectorTab("rally");
              } else {
                selectOrToggleRally(gi, ri);
              }
            },
            onSelectEntry: (gi, ri, ei) => {
              if (calibrating) {
                goToEntry({ game: gi, rally: ri, entry: ei });
                return;
              }
              const next = toggleShot(current, gi, ri, ei);
              if (next.entry === null) {
                applyDeselect(next);
              } else {
                showInspectorTab("shot");
                goToEntry(next);
              }
            },
            ...(showRuleChecks && { issues: ruleIssues, onSelectIssue: jumpToIssue }),
            onSelectGame: (gi) => changeRallySelection({ game: gi, rally: null, entry: null }),
            ...(!calibrating && {
              // The selection follows the Rally if it moves to another Game (ADR 0017).
              onMoveRallyEdge: (gi, ri, edge, to) =>
                annotateEdit((c) => setRallyEdge(c, edge, to), {
                  selection:
                    current.game === gi && current.rally === ri
                      ? current
                      : { game: gi, rally: ri, entry: null },
                }),
              onMoveGameEdge: (gi, edge, to) => annotateEdit((c) => setGameEdge(c, gi, edge, to)),
              onMoveContact: (gi, ri, ei, to) =>
                annotateEdit((c) => moveContact(c, ei, to), {
                  selection: { game: gi, rally: ri, entry: ei },
                }),
              onFitRally: () => {
                if (!fitRally()) fitVideo();
              },
            }),
          }}
        />
      </div>
      <StatusBar
        message={
          edgeDragHint ||
          (showRuleChecks && ruleFlagsError?.message) ||
          recordingState.message ||
          defaultMessage
        }
        saveStatus={recordingState.saveStatus}
        derivedJobs={derivedJobs({
          fits: {
            refreshing: recordingState.fitsRefreshing,
            error: recordingState.fitRefreshError,
            retry: recording.retryCalibrationFits,
          },
          cameraMotion,
          playerTracking,
        })}
        match={match}
        workspace={workspace}
        wrongMatch={wrongMatch}
        issueCounts={showRuleChecks ? issueCounts : undefined}
        onNextIssue={() => cycleRuleIssue(1)}
        reviewAction={
          reviewing &&
          match.annotation_mode === "assisted" && (
            <MatchReviewAction
              match={match}
              games={games}
              saved={recordingState.saveStatus.state === "saved"}
            />
          )
        }
      />
      {menu && (
        <ContextMenu
          label={CONTEXT_MENU_LABELS[menu.target.kind]}
          position={menu.position}
          items={contextMenuItems(menu.target, {
            workspace,
            hasVideo: totalFrames > 0,
            frame,
            lastFrame,
            games,
            rally: currentRally,
            entry: selectedEntry(games, current),
            pending: recordingState.pending,
            selectedSegment,
          })}
          onRun={runMenuCommand}
          onClose={closeMenu}
        />
      )}
      {pendingCloudTrack !== null && (
        <CloudTrackConfirmDialog
          matchId={match.id}
          target={pendingCloudTrack.target}
          onConfirm={() =>
            startTrack(pendingCloudTrack.target, "cloud", pendingCloudTrack.onQueued)
          }
          onOpenSettings={() => openSettings("cloud-gpu")}
          onClose={() => setPendingCloudTrack(null)}
        />
      )}
    </div>
  );
  return (
    <RuleIssueAction.Provider value={showRuleChecks && ruleFlags ? changeRuleFlag : null}>
      {content}
    </RuleIssueAction.Provider>
  );
}
