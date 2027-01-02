import { queryOptions, skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type PointerEvent,
  type RefObject,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  addLabelClip,
  type BallLabelSegment,
  type BallLabels,
  type BallMark,
  type BallProposal,
  type BallProposals,
  type CameraView,
  type ComputeBackend,
  deleteLabelClip,
  getBallLabels,
  getBallProposals,
  getPlayerTracking,
  getRepeatedFrames,
  type HardCase,
  isRetryable,
  type LabelClipOut,
  type LabelPoint,
  type LabelSource,
  type LabelSplit,
  type MatchDetail,
  matchVideoUrl,
  type PlaySegment,
  putBallLabels,
  resizeLabelClip,
  setBallTestVideo,
  setLabelClipEventsChecked,
  setLabelClipTags,
  type TestVideoState,
  trackPlayers,
  type TrackingSpanOut,
} from "../api/client";
import {
  accept,
  type AcceptPreview,
  acceptPreview,
  addClip,
  advance,
  bulkAccept,
  type ClipRange,
  clearLabel,
  clipAt,
  clipFrames,
  deleteClip,
  type FrameLabel,
  framesByClip,
  fromServer,
  inRange,
  isKeyframe,
  type LabelClip,
  type Labelling,
  labelledCount,
  labelsOutside,
  markCounts,
  markEvent,
  markAbsent,
  markOccluded,
  type ModelView,
  nextUnlabelled,
  placePoint,
  type ProposalReview,
  resizeClip,
  sameClip,
  syncPlan,
  toggleTag,
  withEventsChecked,
  withFramesFrom,
  withResize,
  withTags,
} from "../lib/ballLabels";
import {
  SUSPECT_REASON_LABELS,
  suspectFrameIndices,
  suspectReasons,
  type SuspectReason,
} from "../lib/ballSuspects";
import { frameStates } from "../lib/ballTimeline";
import { nextFootage, nextUnchecked, resumeFrame } from "../lib/eventReview";
import { commit, type History, redo, startHistory, undo } from "../lib/history";
import { historyKeyAction, isTextEntry, keyAction } from "../lib/keymap";
import { baseSizeToRem } from "../lib/layout";
import { CLOUD_PHASE_LABELS } from "../lib/players";
import { createSaveQueue, type SaveQueue, type SaveStatus } from "../lib/saveQueue";
import { sameSegment, VIEW_TAGS } from "../lib/segments";
import { ON_BACKEND, setShowAcceptPreview, useSettings } from "../lib/settings";
import { fitRange, type FrameRange, fullView, reconcileView } from "../lib/timeline";
import { reportSaveStatus } from "../lib/unsavedChanges";
import { usePlayer } from "../player/usePlayer";
import { useOpenSettings } from "../shell/settings";
import {
  type BallTimelineMenuTarget,
  BallTimeline,
  type TimelineClip,
  type TimelineSegment,
} from "./BallTimeline";
import { CloudTrackConfirmDialog, type CloudTrackTarget } from "./CloudTrackConfirmDialog";
import { ContextMenu } from "./ContextMenu";
import { Loupe } from "./Loupe";
import { CONTEXT_MENU_LABELS, type MenuItem, type OpenContextMenu } from "./contextMenuItems";
import { Monitor } from "./Monitor";
import { EventReview } from "./EventReview";
import { Panel } from "./Panel";
import { useHeldKey } from "./useHeldKey";
import { type PictureRect, usePictureRect } from "./usePictureRect";

const SAVE_LABELS: Record<SaveStatus["state"], string> = {
  saved: "Saved",
  saving: "Saving…",
  retrying: "Save failed, retrying",
  refused: "Save refused",
};

const STATE_LABELS: Record<FrameLabel["state"], string> = {
  visible: "Visible",
  occluded: "Occluded",
  absent: "Absent",
};

const SOURCE_LABELS: Record<LabelSource, string> = {
  confirmed: "Confirmed",
  changed: "Changed",
  interpolated: "Filled",
  bulk_accepted: "Accepted in bulk",
};

const MARK_LABELS: Record<BallMark, string> = { contact: "Contact", bounce: "Bounce" };

/** The hard-case tag each digit key toggles, in key order. */
const TAG_KEYS: [string, HardCase][] = [
  ["1", "fast"],
  ["2", "lob_top"],
  ["3", "in_front_of_player"],
  ["4", "serve"],
  ["5", "net_dink"],
];

const TAG_LABELS: Record<HardCase, string> = {
  fast: "Fast",
  lob_top: "Lob top",
  in_front_of_player: "In front of player",
  serve: "Serve",
  net_dink: "Net dink",
};

const KEYS: [string, string][] = [
  ["⇧I / ⇧O", "Clip start / end at the playhead"],
  ["A", "Accept what's shown as a Keyframe, next frame"],
  ["⇧A", "Accept reviewed frames in bulk"],
  ["Click", "Place the ball here (visible Keyframe); paused, a 4× magnifier follows the pointer"],
  ["Hold H", "Hide the markers on the Monitor"],
  ["P", "Accept preview: show what ⇧A will write"],
  ["O", "Occluded (estimate: its own Keyframe or filled point, else a seen ball next door), next"],
  ["X", "Absent, next"],
  ["C / B", "Mark a contact / bounce, or hold while clicking the ball"],
  ["⇧C / ⇧B", "Mark a hidden contact / bounce"],
  ...TAG_KEYS.map(([key, tag]): [string, string] => [key, `${TAG_LABELS[tag]} tag on this clip`]),
  ["E", "Events checked: every contact and first bounce in this clip is marked"],
  ["Backspace", "Clear this frame's label"],
  ["⇧⌫", "Delete this Label Clip"],
  ["F", "Fit the timeline to this Label Clip, or its Play Segment"],
  ["N", "Next unlabelled frame, Suspect Frames first"],
  ["← / →", "One frame back / forward"],
  ["⌘Z / ⇧⌘Z", "Undo / redo"],
];

/** Frames either side of the playhead whose path is drawn. */
const PATH_FRAMES = 30;
const MAX_WATCH_RATE = 0.5;
const WATCH_HINT = `Watch every frame at ${MAX_WATCH_RATE}× or slower before accepting in bulk`;

const START_HINT = "Mark a Label Clip on a Play Segment: ⇧I at its start, ⇧O at its end";
const UNTRACKED_HINT =
  "Track the ball on this Play Segment to review its proposals: Track ball on its bar in the timeline";
const REPEATS_HINT = "Looking for repeated frames in this Play Segment…";
const POLL_MS = 1000;

/** The test video flag as this Match's video sees it. */
interface TestVideo {
  state: TestVideoState;
  /** A Match using the flagged video, when it is another video. */
  match: string | null;
}

interface ClipMeta {
  split: LabelSplit;
  camera_view: CameraView;
}

type ClipMetaMap = ReadonlyMap<string, ClipMeta>;

type SegmentCommand = { kind: "track" } | { kind: "fit" };

function rangeText(range: ClipRange): string {
  return `${range.start_frame}–${range.end_frame}`;
}

function labelsText(count: number): string {
  return `${count} label${count === 1 ? "" : "s"}`;
}

function eventCounts(labelling: Labelling, clip: ClipRange): string {
  const { contact, bounce } = markCounts(labelling, clip);
  return `${contact} contact${contact === 1 ? "" : "s"}, ${bounce} bounce${bounce === 1 ? "" : "s"}`;
}

function clipKey(clip: ClipRange): string {
  return `${clip.start_frame}-${clip.end_frame}`;
}

function watchPassKey(model: string | null, clip: ClipRange): string {
  return `${model ?? ""}:${clipKey(clip)}`;
}

function proposalsKey(
  matchId: string,
  clip: ClipRange | undefined,
  tracked: boolean,
  model: string | null,
) {
  return ["ball-proposals", matchId, clip?.start_frame, clip?.end_frame, tracked, model];
}

/**
 * The Repeated Frames of the Play Segment holding `range`, which fill-in needs. The footage
 * doesn't change, so each Play Segment is asked for once.
 */
function repeatedFramesQuery(matchId: string, range: ClipRange) {
  return queryOptions({
    queryKey: ["repeated-frames", matchId, range.start_frame, range.end_frame],
    queryFn: async ({ signal }): Promise<ReadonlySet<number>> =>
      new Set(await getRepeatedFrames(matchId, range.start_frame, range.end_frame, signal)),
    staleTime: Infinity,
  });
}

/** The Play Segment holding all of `range`. */
function segmentHolding(
  segments: readonly BallLabelSegment[],
  range: ClipRange,
): BallLabelSegment | undefined {
  return segments.find((s) => s.start_frame <= range.start_frame && range.end_frame <= s.end_frame);
}

function clipMetaOf(clips: LabelClipOut[]): ClipMetaMap {
  return new Map(clips.map((c) => [clipKey(c), { split: c.split, camera_view: c.camera_view }]));
}

function testVideoOf(out: BallLabels): TestVideo {
  return { state: out.test_video, match: out.test_video_match };
}

function playSegment(segment: BallLabelSegment): PlaySegment {
  return {
    start_frame: segment.start_frame,
    end_frame: segment.end_frame,
    camera_view: segment.camera_view,
  };
}

function canQueueSpan(span: TrackingSpanOut): boolean {
  return (
    span.status === "pending" ||
    span.status === "error" ||
    span.status === "cancelled" ||
    span.cancelling
  );
}

/** An untracked Play Segment's ball tracking state. */
function untrackedStatus(span: TrackingSpanOut | undefined): string {
  if (span?.cancelling) return "Cancelling";
  switch (span?.status) {
    case "running":
      return span.phase ? CLOUD_PHASE_LABELS[span.phase] : "Running";
    case "queued":
      return "Queued";
    case "error":
      return "Error";
    default:
      return "Untracked";
  }
}

/**
 * Ball tracking for this Match's Play Segments, polled while any of it is queued or running, so a
 * finished run shows up without a reload.
 */
function useBallTracking(matchId: string) {
  const queryClient = useQueryClient();
  const queryKey = ["ball-tracking", matchId];
  const status = useQuery({
    queryKey,
    queryFn: () => getPlayerTracking(matchId),
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchInterval: (query) =>
      query.state.data?.ball_spans.some((s) => s.status === "queued" || s.status === "running")
        ? POLL_MS
        : false,
  });
  const track = async (
    segments: PlaySegment[] | null,
    backend: ComputeBackend,
  ): Promise<string | null> => {
    try {
      const next = await trackPlayers(matchId, { task_kind: "ball", segments, backend });
      queryClient.setQueryData(queryKey, next);
      return null;
    } catch (cause) {
      return cause instanceof Error ? cause.message : "Could not track the ball";
    }
  };
  return {
    spans: status.data?.ball_spans,
    model: status.data?.ball_model ?? null,
    warning: status.data?.ball_model_warning ?? null,
    track,
  };
}

/**
 * The Label ball workspace: the ball labelled frame by frame in Label Clips, pre-filled with the
 * ball model's proposals (docs/annotation-ui.md, "Label ball"). Gold Set Matches are refused.
 * Labelling is training-data work, so it records no operator time.
 */
export function BallLabelPage({ match, startFrame }: { match: MatchDetail; startFrame?: number }) {
  if (match.gold_set) {
    return (
      <div className="notice ball-label-refusal" role="alert">
        <strong>This Match is in the Gold Set.</strong> Gold Set Matches only measure the system and
        never train it, so their ball is not labelled. Take the Match out of the Gold Set in Edit
        Match to label it.
      </div>
    );
  }
  if (match.video_status !== "ready") {
    return (
      <p className="notice">Ball labelling needs the converted video. Fetch it in Annotate.</p>
    );
  }
  return <BallLabelLoader match={match} startFrame={startFrame} />;
}

function BallLabelLoader({ match, startFrame }: { match: MatchDetail; startFrame?: number }) {
  // Not kept once closed: labels saved meanwhile would make a cached copy stale.
  const overview = useQuery({
    queryKey: ["ball-labels", match.id],
    queryFn: ({ signal }) => getBallLabels(match.id, signal),
    gcTime: 0,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  if (overview.isPending) return <p className="notice">Loading ball labels…</p>;
  // A failed refresh keeps the editor, and the edits in it, open.
  if (!overview.data) return <p className="notice error">{overview.error.message}</p>;
  return (
    <BallLabeller
      match={match}
      startFrame={startFrame}
      segments={overview.data.segments}
      otherMatches={overview.data.other_matches}
      initial={fromServer(overview.data)}
      initialClipMeta={clipMetaOf(overview.data.clips)}
      initialTestVideo={testVideoOf(overview.data)}
    />
  );
}

/**
 * Saves each Labelling by sending the server what changed since the last one it took, with
 * `consultedAt` and `proposalModelAt` as they stood at the edit: whether each frame was labelled
 * against proposals and which model produced them. The baseline moves on with each request that
 * lands, so a save cut short resumes where it stopped. Frames go in one request per Label Clip, so
 * a clip the server refuses doesn't hold back the others; the refusal is reported once the rest has
 * landed. Each clip the server returns updates `setClipMeta`. The last function returned sends the
 * latest Labelling again.
 */
interface PendingSave {
  labelling: Labelling;
  consultedAt: (frame: number) => boolean;
  proposalModelAt: (frame: number) => string | null;
}

function useLabelSync(
  matchId: string,
  initial: Labelling,
  setClipMeta: (update: (current: ClipMetaMap) => ClipMetaMap) => void,
): [
  SaveStatus,
  (
    next: Labelling,
    consultedAt: (frame: number) => boolean,
    proposalModelAt: (frame: number) => string | null,
  ) => void,
  () => void,
] {
  const [status, setStatus] = useState<SaveStatus>({ state: "saved" });
  const initialRef = useRef(initial);
  const queueRef = useRef<SaveQueue<PendingSave> | null>(null);
  const latestRef = useRef<PendingSave | null>(null);
  useEffect(() => {
    let cancelled = false;
    const owner = {};
    let saved = initialRef.current;
    const clipSaved = (out: LabelClipOut) =>
      setClipMeta((current) =>
        new Map(current).set(clipKey(out), { split: out.split, camera_view: out.camera_view }),
      );
    const queue = createSaveQueue<PendingSave>(
      async ({ labelling: next, consultedAt, proposalModelAt }) => {
        const plan = syncPlan(saved, next, consultedAt, proposalModelAt);
        for (const start of plan.deleteClips) {
          await deleteLabelClip(matchId, start);
          saved = deleteClip(saved, start);
        }
        for (const { from_start, clip } of plan.resizeClips) {
          const out = await resizeLabelClip(matchId, from_start, clip);
          const from = saved.clips.find((c) => c.start_frame === from_start);
          setClipMeta((current) => {
            const moved = new Map(current);
            if (from) moved.delete(clipKey(from));
            return moved.set(clipKey(out), { split: out.split, camera_view: out.camera_view });
          });
          saved = withResize(saved, from_start, clip);
        }
        for (const clip of plan.addClips) {
          clipSaved(await addLabelClip(matchId, clip));
          const added = addClip(saved, clip);
          if (typeof added !== "string") saved = added;
        }
        for (const { start_frame, tags } of plan.clipTags) {
          clipSaved(await setLabelClipTags(matchId, start_frame, tags));
          saved = withTags(saved, start_frame, tags);
        }
        const refused = new Map<number | undefined, Error>();
        for (const { clip, frames } of framesByClip(next, plan.frames)) {
          try {
            await putBallLabels(matchId, frames);
          } catch (error) {
            if (isRetryable(error) || !(error instanceof Error)) throw error;
            refused.set(clip?.start_frame, error);
            continue;
          }
          saved = withFramesFrom(
            saved,
            next,
            frames.map((f) => f.frame),
          );
        }
        for (const { start_frame, events_checked } of plan.eventsChecked) {
          if (refused.has(start_frame)) continue;
          clipSaved(await setLabelClipEventsChecked(matchId, start_frame, events_checked));
          saved = withEventsChecked(saved, start_frame, events_checked);
        }
        const [refusal] = refused.values();
        if (refusal) throw refusal;
        saved = next;
      },
      {
        retryable: isRetryable,
        onStatus: (next) => {
          reportSaveStatus(owner, next);
          if (!cancelled) setStatus(next);
        },
      },
    );
    queueRef.current = queue;
    return () => {
      cancelled = true;
      queue.close();
      if (queue.status().state !== "saved") reportSaveStatus(owner, { state: "saving" });
      void queue.settled().then(() => reportSaveStatus(owner, null));
    };
  }, [matchId, setClipMeta]);
  return [
    status,
    (labelling, consultedAt, proposalModelAt) => {
      latestRef.current = { labelling, consultedAt, proposalModelAt };
      queueRef.current?.push(latestRef.current);
    },
    () => {
      if (latestRef.current) queueRef.current?.push(latestRef.current);
    },
  ];
}

function BallLabeller({
  match,
  startFrame,
  segments,
  otherMatches,
  initial,
  initialClipMeta,
  initialTestVideo,
}: {
  match: MatchDetail;
  startFrame?: number;
  segments: BallLabelSegment[];
  otherMatches: number;
  initial: Labelling;
  initialClipMeta: ClipMetaMap;
  initialTestVideo: TestVideo;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const queryClient = useQueryClient();
  const rect = usePictureRect(videoRef);
  const [watchPasses, setWatchPasses] = useState<ReadonlyMap<string, ReadonlySet<number>>>(
    () => new Map(),
  );
  const [state, controls] = usePlayer(videoRef, match.video_frames, watchFrame, startFrame);
  const { frame, speed, totalFrames, playing } = state;
  const [history, setHistory] = useState<History<Labelling>>(() => startHistory(initial));
  const [clipMeta, setClipMeta] = useState<ClipMetaMap>(initialClipMeta);
  const [testVideo, setTestVideo] = useState<TestVideo>(initialTestVideo);
  const [testBusy, setTestBusy] = useState(false);
  /** While `H` is held the Monitor shows the bare picture, so markers don't hide the ball. */
  const markersHidden = useHeldKey("h");
  const [saveStatus, save, retrySave] = useLabelSync(match.id, initial, setClipMeta);
  /** On the test video the model is never shown, and no Play Segment needs ball tracking. */
  const isTest = testVideo.state === "this";
  const [pendingStart, setPendingStart] = useState<number | null>(null);
  const [message, setMessage] = useState(START_HINT);
  const [gotoOpen, setGotoOpen] = useState(false);
  const [cloudTarget, setCloudTarget] = useState<CloudTrackTarget | null>(null);
  const [trackBusy, setTrackBusy] = useState(false);
  const { computeBackend, panelSizes, showAcceptPreview } = useSettings();
  const openSettings = useOpenSettings();
  const ballTracking = useBallTracking(match.id);
  // Other Matches' Play Segments have no live tracking status here, so a new ball model reloads
  // whether theirs are tracked.
  const ballModel = ballTracking.model;
  const loadedModel = useRef<string | null>(null);
  useEffect(() => {
    if (loadedModel.current !== null && loadedModel.current !== ballModel) {
      void queryClient.invalidateQueries({ queryKey: ["ball-labels", match.id] });
    }
    loadedModel.current = ballModel;
  }, [ballModel, match.id, queryClient]);
  const clip = clipAt(history.present, frame);
  // A clip in a Play Segment that another Match's hides is asked for by its own frames.
  const filledFootage = clip && !clip.eventsOnly ? (segmentHolding(segments, clip) ?? clip) : null;
  const repeated = useQuery(
    filledFootage
      ? repeatedFramesQuery(match.id, filledFootage)
      : { queryKey: ["repeated-frames"], queryFn: skipToken },
  );
  /** Why fill-in can't run on the playhead clip yet, or null when it can. */
  const awaitingRepeats =
    !filledFootage || repeated.data
      ? null
      : repeated.isError
        ? `Could not look for repeated frames: ${repeated.error.message}`
        : REPEATS_HINT;
  const repeats = repeated.data;
  /** Carries the playhead clip's Repeated Frames, so no edit to it can fill without them. */
  const labelling = useMemo(
    (): Labelling => ({ ...history.present, repeats }),
    [history.present, repeats],
  );
  const [view, setView] = useState<FrameRange>(() => fullView(totalFrames));
  const [previousPosition, setPreviousPosition] = useState({ frame, totalFrames });
  const [panning, setPanning] = useState(false);
  const [menu, setMenu] = useState<{
    segment: BallLabelSegment;
    position: { x: number; y: number };
  } | null>(null);
  /** A resized clip waiting for the server's split, and the split it had before. */
  const [splitWatch, setSplitWatch] = useState<{
    range: ClipRange;
    was: LabelSplit;
  } | null>(null);

  // Reconciled while rendering so duration and playhead updates use one view, as in Annotate.
  if (previousPosition.totalFrames !== totalFrames || previousPosition.frame !== frame) {
    const position = { frame, totalFrames };
    const nextView = reconcileView(view, previousPosition, position, !panning);
    setPreviousPosition(position);
    if (nextView !== view) setView(nextView);
  }
  const watchedSplit = splitWatch && clipMeta.get(clipKey(splitWatch.range))?.split;
  if (splitWatch && watchedSplit) {
    setSplitWatch(null);
    if (watchedSplit !== splitWatch.was) {
      setMessage(
        `Label Clip ${rangeText(splitWatch.range)} now ${watchedSplit} (was ${splitWatch.was})`,
      );
    }
  }

  const ballSpan = (s: BallLabelSegment) =>
    ballTracking.spans?.find((span) => sameSegment(span, playSegment(s)));
  /** The live ball tracking status once it loads, before that the overview's. */
  const ballTracked = (s: BallLabelSegment) => ballSpan(s)?.tracked ?? s.ball_tracked;
  const trackBall = (s: BallLabelSegment) => {
    const segment = playSegment(s);
    if (computeBackend === "cloud") {
      setCloudTarget({ taskKind: "ball", segments: [segment], priorityFrame: null });
      return;
    }
    setTrackBusy(true);
    void ballTracking.track([segment], "local").then((error) => {
      setTrackBusy(false);
      if (error !== null) setMessage(error);
    });
  };

  const [reviewing, setReviewing] = useState(false);
  const [held, setHeld] = useState<BallMark | null>(null);
  const storageKey = `pb-tokei:event-review:${match.id}:${match.source_video_path ?? ""}`;
  const playbackEnd = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!reviewing || !playing) {
      playbackEnd.current = undefined;
      return;
    }
    playbackEnd.current ??= clip?.end_frame;
    const end = playbackEnd.current;
    if (end !== undefined && frame >= end) {
      controls.pause();
      controls.seek(end);
    }
  }, [reviewing, playing, frame, clip, controls]);
  const uncovered = reviewing ? nextFootage(segments, labelling.clips) : undefined;
  const viewOf = (c: LabelClip) =>
    clipMeta.get(clipKey(c))?.camera_view ?? segmentHolding(segments, c)?.camera_view;
  const marks = useMemo(() => {
    if (!reviewing) return;
    const events: { frame: number; mark: BallMark }[] = [];
    for (const [eventFrame, { mark }] of labelling.labels) {
      if (mark) events.push({ frame: eventFrame, mark });
    }
    return events;
  }, [reviewing, labelling.labels]);
  const segment = segments.find((s) => s.start_frame <= frame && frame <= s.end_frame);
  const hasTracking = segment !== undefined && ballTracked(segment);
  /** Labels here are made against the ball model's proposals; elsewhere they record no model. */
  const consulted = !isTest && !clip?.eventsOnly && hasTracking;
  const proposals = useQuery({
    queryKey: proposalsKey(match.id, clip, hasTracking, ballTracking.model),
    queryFn:
      clip && consulted
        ? ({ signal }) => getBallProposals(match.id, clip.start_frame, clip.end_frame, signal)
        : skipToken,
    staleTime: Infinity,
  });
  const proposalModel = clip && consulted ? (proposals.data?.model ?? null) : null;
  const points = proposals.data?.proposals;
  const trackerSuspects = proposals.data?.suspects;
  const sourceWidth = rect?.sourceWidth;
  const sourceHeight = rect?.sourceHeight;
  const reviewed = useMemo(() => {
    if (
      isTest ||
      !hasTracking ||
      !clip ||
      clip.eventsOnly ||
      points?.length !== clipFrames(clip) ||
      !sourceWidth ||
      !sourceHeight
    ) {
      return null;
    }
    const picture = { width: sourceWidth, height: sourceHeight };
    const reasons = suspectReasons(points, picture, trackerSuspects);
    const review: ProposalReview = { proposals: points, suspectIndices: new Set(reasons.keys()) };
    return { review, reasons };
  }, [clip, hasTracking, isTest, points, trackerSuspects, sourceWidth, sourceHeight]);
  const review = reviewed?.review ?? null;
  /** Why Accept preview can't show here, or null when it can. */
  const previewBlocker = clip?.eventsOnly
    ? "Events-only clips do not accept proposals"
    : isTest
      ? "Accept preview is unavailable on the test video"
      : !clip
        ? "The playhead is not in a Label Clip"
        : hasTracking
          ? null
          : UNTRACKED_HINT;
  const previewOn = !reviewing && showAcceptPreview && previewBlocker === null;
  /** With Accept preview on, what ⇧A would do to the playhead clip. */
  const preview = useMemo(
    () => (previewOn && clip && review ? acceptPreview(labelling, clip, review) : null),
    [previewOn, clip, review, labelling],
  );
  const accepting = preview?.labels ?? null;
  const watched = clip ? (watchPasses.get(watchPassKey(ballTracking.model, clip))?.size ?? 0) : 0;
  const watchComplete = clip !== undefined && watched === clipFrames(clip);
  const awaitingProposals = proposals.isError
    ? proposals.error.message
    : "Loading the ball model's proposals…";
  const awaitingReview = hasTracking ? awaitingProposals : UNTRACKED_HINT;

  function watchFrame(played: number, rate: number) {
    if (isTest || !rect || rate > MAX_WATCH_RATE || rate <= 0) return;
    const watchedClip = clipAt(labelling, played);
    if (!watchedClip || watchedClip.eventsOnly) return;
    const data = queryClient.getQueryData<BallProposals>(
      proposalsKey(match.id, watchedClip, true, ballTracking.model),
    );
    if (data?.proposals.length !== clipFrames(watchedClip)) return;
    const key = watchPassKey(ballTracking.model, watchedClip);
    setWatchPasses((passes) => {
      const seen = passes.get(key);
      if (seen?.has(played)) return passes;
      return new Map(passes).set(key, new Set(seen).add(played));
    });
  }
  // Undefined while the clip's proposals load; null where the model found no ball, and always
  // on the test video and where the ball isn't tracked.
  const proposal: BallProposal | null | undefined = !clip
    ? undefined
    : !consulted
      ? null
      : proposals.data
        ? (proposals.data.proposals[frame - clip.start_frame] ?? null)
        : undefined;
  const label = labelling.labels.get(frame);
  const settled = isSettled(labelling, frame);

  /** Whether a frame is labelled against proposals now: tracked, and not on the test video. */
  const consultedAt = (next: Labelling, f: number) => {
    const s = segments.find((seg) => seg.start_frame <= f && f <= seg.end_frame);
    return !isTest && !clipAt(next, f)?.eventsOnly && s !== undefined && ballTracked(s);
  };
  const record = (next: History<Labelling>) => {
    setHistory(next);
    const clipModels = new Map<string, string | null>();
    if (!isTest) {
      for (const targetClip of next.present.clips) {
        const model =
          clip && sameClip(targetClip, clip)
            ? proposalModel
            : (queryClient.getQueryData<BallProposals>(
                proposalsKey(match.id, targetClip, true, ballTracking.model),
              )?.model ?? null);
        clipModels.set(clipKey(targetClip), model);
      }
    }
    const proposalModelAt = (f: number): string | null => {
      if (isTest) return null;
      const targetClip = clipAt(next.present, f);
      return targetClip ? (clipModels.get(clipKey(targetClip)) ?? null) : null;
    };
    save(next.present, (f) => consultedAt(next.present, f), proposalModelAt);
  };
  const edit = (change: (current: Labelling) => Labelling): Labelling => {
    const next = change(labelling);
    if (next !== labelling) record(commit(history, next));
    return next;
  };
  const goTo = (target: number) => {
    controls.pause();
    controls.seek(target);
  };

  const acceptReviewed = () => {
    if (isTest) return setMessage("Bulk accept is unavailable on the test video");
    if (reviewing) return setMessage("Switch to Ball labels to accept proposals");
    if (testBusy) return setMessage("Wait for the test video setting to save");
    if (!clip) return setMessage(START_HINT);
    if (clip.eventsOnly) return setMessage("Events-only clips do not accept proposals");
    if (!review || !proposalModel) return setMessage(awaitingReview);
    if (!watchComplete) return setMessage(WATCH_HINT);
    const next = edit((current) => bulkAccept(current, clip, review));
    const added = next.labels.size - labelling.labels.size;
    setMessage(
      added ? `Accepted ${added} frames in bulk` : "No unlabelled frames to accept in bulk",
    );
  };

  /** Runs a label edit on the playhead frame, or says why it can't. */
  const labelFrame = (
    change: (current: Labelling, model: ModelView) => Labelling,
    moveOn: boolean,
  ) => {
    if (!clip) return setMessage(START_HINT);
    if (proposal === undefined) {
      return setMessage(awaitingProposals);
    }
    if (awaitingRepeats !== null) return setMessage(awaitingRepeats);
    const model: ModelView = { consulted, proposal };
    const labelled = edit((current) => change(current, model)).labels.get(frame);
    setMessage(`Frame ${frame}: ${labelled ? labelText(labelled) : "unlabelled"}`);
    if (moveOn) goTo(advance(clip, frame));
  };

  const markFrame = (mark: BallMark, placement?: LabelPoint | "occluded") => {
    controls.pause();
    if (!clip) return setMessage(START_HINT);
    if (proposal === undefined) return setMessage(awaitingProposals);
    if (awaitingRepeats !== null) return setMessage(awaitingRepeats);
    const result = markEvent(labelling, frame, mark, { consulted, proposal }, placement);
    if (typeof result === "string") return setMessage(result);
    if (result !== labelling) record(commit(history, result));
    const on = result.labels.get(frame)?.mark === mark;
    setMessage(`Frame ${frame}: ${MARK_LABELS[mark].toLowerCase()} mark ${on ? "on" : "off"}`);
  };

  const tagClip = (tag: HardCase) => {
    if (!clip) return setMessage(START_HINT);
    record(commit(history, toggleTag(labelling, clip, tag)));
    const on = !clip.tags.includes(tag);
    setMessage(
      `Label Clip ${clip.start_frame}–${clip.end_frame}: ${TAG_LABELS[tag]} tag ${on ? "on" : "off"}`,
    );
  };

  const checkEvents = (target: LabelClip) => {
    const on = !target.eventsChecked;
    record(commit(history, withEventsChecked(labelling, target.start_frame, on)));
    setMessage(
      `Label Clip ${target.start_frame}–${target.end_frame}: ${
        on ? "events checked, so it is scored" : "events not checked"
      }`,
    );
  };

  const changeTestVideo = (test: boolean) => {
    setTestBusy(true);
    setBallTestVideo(match.id, test).then(
      (out) => {
        setTestVideo(testVideoOf(out));
        if (test) setWatchPasses(new Map());
        setClipMeta(clipMetaOf(out.clips));
        setTestBusy(false);
        setMessage(
          test
            ? "This video is the test video: proposals are hidden and its Label Clips are the test set"
            : "This video is no longer the test video",
        );
      },
      (cause: unknown) => {
        setTestBusy(false);
        setMessage(cause instanceof Error ? cause.message : "Could not change the test video");
      },
    );
  };

  const openClip = (target: ClipRange, start = target.start_frame, play = false) => {
    playbackEnd.current = target.end_frame;
    goTo(start);
    setView(fitRange(target.start_frame, target.end_frame, totalFrames));
    if (play) controls.play();
  };
  const enterReview = () => {
    setReviewing(true);
    controls.pause();
    controls.setSpeed(0.5);
    const saved = resumeFrame(storageKey);
    const resume =
      saved !== null && Number.isSafeInteger(saved) ? clipAt(labelling, saved) : undefined;
    if (resume && !resume.eventsChecked && saved !== null) {
      openClip(resume, saved);
      setMessage(`Resumed event review at frame ${saved}`);
      return;
    }
    const target = nextUnchecked(labelling.clips) ?? clip ?? labelling.clips[0];
    if (target) openClip(target);
    setMessage("Mark every contact and first bounce, then press E to check the clip");
  };
  const finishClip = () => {
    if (!clip) return setMessage("Choose or add a Label Clip first");
    controls.pause();
    const next = nextUnchecked(labelling.clips, clip);
    if (!next && !clip.eventsChecked && clip.eventsOnly && uncovered) {
      const checked = withEventsChecked(labelling, clip.start_frame, true);
      const added = addClip(checked, { ...uncovered, eventsOnly: true });
      if (typeof added === "string") return setMessage(added);
      record(commit(history, added));
      openClip(uncovered, uncovered.start_frame, true);
      setMessage(`Checked ${rangeText(clip)}. Review events in ${rangeText(uncovered)}`);
      return;
    }
    if (!clip.eventsChecked) checkEvents(clip);
    if (next) openClip(next, next.start_frame, true);
    else setMessage("All Label Clips checked");
  };
  const markStart = () => {
    if (!segment) return setMessage("The playhead is not on a Play Segment");
    setPendingStart(frame);
    setMessage(`Label Clip starts at frame ${frame}: ⇧O at its end`);
  };
  /** The Play Segment holding `range`, or why there is none. */
  const segmentFor = (range: ClipRange): BallLabelSegment | string => {
    return segmentHolding(segments, range) ?? "A Label Clip must lie inside one Play Segment";
  };

  /** Adds a Label Clip on `range` and seeks to its start, or says why it can't. */
  const addClipAt = (range: ClipRange): boolean => {
    const inside = segmentFor(range);
    const added =
      typeof inside === "string"
        ? inside
        : addClip(labelling, reviewing ? { ...range, eventsOnly: true } : range);
    if (typeof added === "string") {
      setMessage(added);
      return false;
    }
    record(commit(history, added));
    setMessage(`Added Label Clip ${rangeText(range)}`);
    if (reviewing) openClip(range);
    else goTo(range.start_frame);
    return true;
  };
  const markEnd = () => {
    if (pendingStart === null) return setMessage("Set the Label Clip's start first (⇧I)");
    const range = {
      start_frame: Math.min(pendingStart, frame),
      end_frame: Math.max(pendingStart, frame),
    };
    if (addClipAt(range)) setPendingStart(null);
  };

  /**
   * Moves a clip's edges to `range`, asking first when labels outside it would be deleted. Its
   * watch pass keeps the frames still inside, and the status bar says if its split changes.
   */
  const resizeClipTo = (clipStart: number, range: ClipRange) => {
    const from = labelling.clips.find((c) => c.start_frame === clipStart);
    if (!from) return;
    const inside = segmentFor(range);
    if (typeof inside === "string") return setMessage(inside);
    // The clip may be away from the playhead, so it needs its own Play Segment's repeated frames,
    // which nothing may have asked for yet.
    const query = repeatedFramesQuery(match.id, inside);
    const clipRepeats = queryClient.getQueryData(query.queryKey);
    if (!from.eventsOnly && !clipRepeats) {
      void queryClient.prefetchQuery(query);
      return setMessage(`${REPEATS_HINT} Resize the Label Clip again in a moment`);
    }
    const resized = resizeClip({ ...labelling, repeats: clipRepeats }, clipStart, range);
    if (typeof resized === "string") return setMessage(resized);
    const lost = labelsOutside(labelling, from, range);
    const question = `Resize Label Clip ${rangeText(from)} to ${rangeText(range)}? Its ${labelsText(lost)} outside the new range will be deleted.`;
    if (lost > 0 && !window.confirm(question)) return;
    record(commit(history, resized));
    setWatchPasses((passes) => {
      const fromSuffix = `:${clipKey(from)}`;
      const activeFromKey = watchPassKey(ballTracking.model, from);
      let changed = false;
      const next = new Map<string, ReadonlySet<number>>();
      for (const [key, seen] of passes) {
        if (!key.endsWith(fromSuffix)) {
          next.set(key, seen);
          continue;
        }
        changed = true;
        if (key === activeFromKey) {
          const kept = new Set([...seen].filter((f) => inRange(range, f)));
          if (kept.size > 0) next.set(watchPassKey(ballTracking.model, range), kept);
        }
      }
      return changed ? next : passes;
    });
    const was = clipMeta.get(clipKey(from))?.split;
    if (was) setSplitWatch({ range, was });
    setMessage(
      `Resized Label Clip ${rangeText(from)} to ${rangeText(range)}${lost > 0 ? `, deleting ${labelsText(lost)}` : ""}`,
    );
  };

  /** Deletes a clip, asking first when it has labels. */
  const removeClip = (target: LabelClip) => {
    const count = labelledCount(labelling, target);
    const question = `Delete Label Clip ${rangeText(target)} and its ${labelsText(count)}?`;
    if (count > 0 && !window.confirm(question)) return;
    edit((current) => deleteClip(current, target.start_frame));
    setWatchPasses((passes) => {
      const suffix = `:${clipKey(target)}`;
      let changed = false;
      const next = new Map<string, ReadonlySet<number>>();
      for (const [key, seen] of passes) {
        if (key.endsWith(suffix)) changed = true;
        else next.set(key, seen);
      }
      return changed ? next : passes;
    });
    setMessage(`Deleted Label Clip ${rangeText(target)}`);
  };

  const togglePreview = () => {
    if (reviewing) return setMessage("Switch to Ball labels to preview proposals");
    if (previewBlocker !== null) return setMessage(previewBlocker);
    setShowAcceptPreview(!showAcceptPreview);
    setMessage(
      showAcceptPreview ? "Accept preview off" : "Accept preview on: showing what ⇧A will write",
    );
  };

  const fitView = () => {
    const target = clip ?? segment;
    if (!target) return setMessage("The playhead is not on a Play Segment");
    setView(fitRange(target.start_frame, target.end_frame, totalFrames));
  };

  const trackLabel = `Track ball${ON_BACKEND[computeBackend]}`;
  /** Why the ball on `s` can't be tracked now, or null when it can. On the test video it never needs to be. */
  const trackBlocker = (s: BallLabelSegment): string | null => {
    const span = ballSpan(s);
    if (isTest) return "The test video needs no ball tracking";
    if (ballTracked(s)) return "The ball is already tracked here";
    if (s.other_match !== null) return `Track the ball from ${s.other_match}`;
    if (span && !canQueueSpan(span))
      return `Ball tracking is ${untrackedStatus(span).toLowerCase()}`;
    if (!span) return "Loading ball tracking…";
    return trackBusy ? "Starting ball tracking…" : null;
  };
  const timelineSegments = segments.map((s): TimelineSegment => {
    const span = ballSpan(s);
    const tracked = ballTracked(s);
    const blocker = trackBlocker(s);
    const offered = !tracked && !isTest && s.other_match === null && (!span || canQueueSpan(span));
    return {
      start_frame: s.start_frame,
      end_frame: s.end_frame,
      camera_view: s.camera_view,
      tracked,
      status: tracked ? "Ball tracked" : untrackedStatus(span),
      error: span?.error ?? null,
      track: offered ? { label: trackLabel, disabled: blocker !== null } : null,
    };
  });
  const segmentOf = (range: ClipRange) => segments.find((s) => s.start_frame === range.start_frame);
  const timelineClips = labelling.clips.map((c): TimelineClip => ({
    start_frame: c.start_frame,
    end_frame: c.end_frame,
    done: labelledCount(labelling, c),
    total: clipFrames(c),
    split: clipMeta.get(clipKey(c))?.split,
    eventsOnly: c.eventsOnly,
    entry:
      reviewing || c.eventsOnly
        ? c.start_frame
        : (nextUnlabelled(labelling, c, c.start_frame - 1) ?? c.start_frame),
  }));
  // Suspect Frames come from the playhead clip's review, and from other clips whose proposals are
  // already cached. Accept preview follows the panel's checkbox, so every clip shows it or none.
  const strips = useMemo(() => {
    const picture =
      sourceWidth && sourceHeight ? { width: sourceWidth, height: sourceHeight } : null;
    const reviewOf = (c: LabelClip): ProposalReview | undefined => {
      if (c === clip) return review ?? undefined;
      if (isTest || c.eventsOnly || !picture) return undefined;
      const cached = queryClient.getQueryData<BallProposals>(
        proposalsKey(match.id, c, true, ballTracking.model),
      );
      return cached?.proposals.length === clipFrames(c)
        ? {
            proposals: cached.proposals,
            suspectIndices: suspectFrameIndices(cached.proposals, picture, cached.suspects),
          }
        : undefined;
    };
    return new Map(
      labelling.clips.map((c) => {
        const r = reviewOf(c);
        const adding =
          c === clip
            ? accepting
            : previewOn && r
              ? acceptPreview(labelling, c, r).labels
              : undefined;
        return [c.start_frame, frameStates(labelling, c, r?.suspectIndices, adding ?? undefined)];
      }),
    );
  }, [
    labelling,
    clip,
    review,
    accepting,
    previewOn,
    isTest,
    sourceWidth,
    sourceHeight,
    queryClient,
    match.id,
    ballTracking.model,
  ]);

  const openSegmentMenu: OpenContextMenu<BallTimelineMenuTarget> = (event, target) => {
    event.preventDefault();
    event.stopPropagation();
    const s = segmentOf(target.segment);
    if (s) setMenu({ segment: s, position: { x: event.clientX, y: event.clientY } });
  };
  const segmentMenuItems = (s: BallLabelSegment): MenuItem<SegmentCommand>[] => {
    const fit: MenuItem<SegmentCommand> = {
      label: "Fit the timeline to this Play Segment",
      command: { kind: "fit" },
    };
    if (isTest) return [fit];
    const track: MenuItem<SegmentCommand> = {
      label: trackLabel,
      command: { kind: "track" },
      disabledReason: trackBlocker(s) ?? undefined,
    };
    return [track, fit];
  };
  const runSegmentCommand = (command: SegmentCommand) => {
    if (!menu) return;
    setMenu(null);
    const s = menu.segment;
    if (command.kind === "track") trackBall(s);
    else setView(fitRange(s.start_frame, s.end_frame, totalFrames));
  };

  const step = (direction: "undo" | "redo") => {
    const next = direction === "undo" ? undo(history) : redo(history);
    if (next === history)
      return setMessage(direction === "undo" ? "Nothing to undo" : "Nothing to redo");
    record(next);
    setMessage(direction === "undo" ? "Undid the last edit" : "Redid the last edit");
    if (reviewing && direction === "undo") {
      const reopened = next.present.clips.find(
        (c) => !c.eventsChecked && clipAt(labelling, c.start_frame)?.eventsChecked,
      );
      if (reopened) {
        openClip(reopened);
        setMessage(`Reopened Label Clip ${rangeText(reopened)}`);
      }
    }
  };

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      cloudTarget !== null ||
      menu !== null ||
      isTextEntry(event.target)
    ) {
      return;
    }
    const historyAction = historyKeyAction(event);
    if (historyAction) {
      event.preventDefault();
      if (!event.repeat) step(historyAction);
      return;
    }
    if (!event.ctrlKey && !event.metaKey && !event.altKey) {
      const key = event.key.toLowerCase();
      if (key === "c" || key === "b") {
        event.preventDefault();
        if (event.repeat) return;
        const mark = key === "c" ? "contact" : "bounce";
        if (event.shiftKey) return markFrame(mark, "occluded");
        controls.pause();
        setHeld(mark);
        return;
      }
      if (event.shiftKey && key === "a") {
        event.preventDefault();
        if (!event.repeat) acceptReviewed();
        return;
      }
      if (event.shiftKey && key === "backspace") {
        event.preventDefault();
        if (event.repeat) return;
        return clip ? removeClip(clip) : setMessage("The playhead is not in a Label Clip");
      }
      if (event.shiftKey && (key === "i" || key === "o")) {
        event.preventDefault();
        if (!event.repeat) (key === "i" ? markStart : markEnd)();
        return;
      }
      if (!event.shiftKey) {
        switch (key) {
          case "a":
            event.preventDefault();
            return labelFrame((l, p) => accept(l, frame, p), true);
          case "o":
            event.preventDefault();
            return labelFrame((l, p) => markOccluded(l, frame, p), true);
          case "x":
            event.preventDefault();
            return labelFrame((l, p) => markAbsent(l, frame, p), true);
          case "backspace":
            event.preventDefault();
            return labelFrame((l) => clearLabel(l, frame), false);
          case "n": {
            event.preventDefault();
            if (!clip) return setMessage(START_HINT);
            if (consulted && !review) return setMessage(awaitingProposals);
            const next = nextUnlabelled(labelling, clip, frame, review?.suspectIndices);
            if (next === null) return setMessage("Every frame in this Label Clip is labelled");
            return goTo(next);
          }
          case "f":
            event.preventDefault();
            return fitView();
          case "p":
            event.preventDefault();
            if (!event.repeat) togglePreview();
            return;
          case "e":
            event.preventDefault();
            if (event.repeat) return;
            return reviewing ? finishClip() : clip ? checkEvents(clip) : setMessage(START_HINT);
        }
        const tag = TAG_KEYS.find(([tagKey]) => tagKey === key)?.[1];
        if (tag) {
          event.preventDefault();
          if (!event.repeat) tagClip(tag);
          return;
        }
      }
    }
    const action = keyAction(event, speed);
    if (!action) return;
    event.preventDefault();
    if (event.repeat && action.type !== "step") return;
    switch (action.type) {
      case "togglePlay":
        return controls.togglePlay();
      case "step":
        return controls.step(action.frames, action.pause);
      case "setSpeed":
        return controls.setSpeed(action.speed);
      case "openGoto":
        return setGotoOpen(true);
    }
  });
  const releaseMark = useEffectEvent((event: KeyboardEvent) => {
    if (!held || event.key.toLowerCase() !== held[0]) return;
    setHeld(null);
    if (
      !event.metaKey &&
      !event.ctrlKey &&
      !isTextEntry(event.target) &&
      !menu &&
      !cloudTarget &&
      !gotoOpen
    )
      markFrame(held);
  });
  useEffect(() => {
    const up = (event: KeyboardEvent) => releaseMark(event);
    const cancel = () => setHeld(null);
    const down = (event: KeyboardEvent) => onKeyDown(event);
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", cancel);
    };
  }, []);

  // Fixed per Match, so equal renders don't reload the video.
  const src = matchVideoUrl(match.id);

  return (
    <div className="match-frame">
      <div
        className="ball-label-workspace"
        style={{ "--h-bottom": baseSizeToRem(panelSizes.bottom) } as React.CSSProperties}
      >
        <Monitor
          match={match}
          src={src}
          title="Program: Label ball"
          videoRef={videoRef}
          state={state}
          controls={controls}
          gotoOpen={gotoOpen}
          onCloseGoto={() => setGotoOpen(false)}
          focused={false}
          cameraView={segment ? segment.camera_view : null}
          overlay={
            rect && (
              <BallOverlay
                videoRef={videoRef}
                rect={rect}
                magnify={!playing}
                markersHidden={markersHidden}
                proposal={clip && !accepting ? (proposal ?? null) : null}
                proposalModel={proposalModel}
                warning={ballTracking.warning}
                settled={settled}
                label={label ?? accepting?.get(frame) ?? null}
                accepting={!label && accepting?.has(frame) === true}
                path={clip ? pathAround(labelling, clip, frame, accepting) : []}
                trail={
                  clip && review && !accepting
                    ? proposalTrailAround(review, labelling, clip, frame)
                    : null
                }
                suspect={
                  clip && !settled && review?.suspectIndices.has(frame - clip.start_frame)
                    ? accepting && !label
                      ? "Left for you (suspect)"
                      : "Suspect Frame"
                    : null
                }
                held={held}
                onPlace={(point) => {
                  if (held) {
                    setHeld(null);
                    markFrame(held, point);
                  } else labelFrame((l, m) => placePoint(l, frame, point, m), false);
                }}
              />
            )
          }
        />
        <Panel
          id="labels"
          focused={false}
          className="area-side"
          tabs={
            <>
              <button
                type="button"
                className={`panel-tab ${!reviewing ? "active" : ""}`}
                aria-pressed={!reviewing}
                onClick={() => {
                  controls.pause();
                  setReviewing(false);
                }}
              >
                Ball labels
              </button>
              <button
                type="button"
                disabled={!totalFrames}
                className={`panel-tab ${reviewing ? "active" : ""}`}
                aria-pressed={reviewing}
                onClick={() => {
                  if (!reviewing) enterReview();
                }}
              >
                Review events
              </button>
            </>
          }
        >
          {saveStatus.state === "refused" && (
            <div className="ball-unsaved" role="alert">
              <strong>Your latest edits aren't saved.</strong> {saveStatus.error}. Leaving this page
              discards them.
              <button type="button" className="button" onClick={retrySave}>
                Try again
              </button>
            </div>
          )}
          {reviewing ? (
            <EventReview
              labelling={labelling}
              clip={clip}
              viewOf={viewOf}
              match={match}
              otherMatches={otherMatches}
              isTest={isTest}
              frame={frame}
              storageKey={storageKey}
              onChoose={(c) => openClip(c)}
              onMark={markFrame}
              onCheck={finishClip}
              onAdd={uncovered ? () => addClipAt(uncovered) : undefined}
              held={held}
            />
          ) : (
            <div className="panel-body ball-label-panel">
              {ballTracking.warning && (
                <p className="fit-summary flagged" role="alert">
                  {ballTracking.warning}
                </p>
              )}
              <section aria-labelledby="ball-frame-heading">
                <h3 id="ball-frame-heading">Frame {frame.toLocaleString("en-US")}</h3>
                <dl className="ball-frame-facts">
                  <dt>Proposal</dt>
                  <dd>
                    {clip?.eventsOnly
                      ? "Hidden on events-only clips"
                      : isTest && clip
                        ? "Hidden on the test video"
                        : clip && !hasTracking
                          ? "Ball not tracked"
                          : proposalText(clip !== undefined, proposal)}
                  </dd>
                  {proposalModel && (
                    <>
                      <dt>Model</dt>
                      <dd className="mono">{proposalModel}</dd>
                    </>
                  )}
                  <dt>Label</dt>
                  <dd>{label ? labelText(label) : clip ? "Unlabelled" : "Not in a Label Clip"}</dd>
                  <dt>Source</dt>
                  <dd>{label ? SOURCE_LABELS[label.source] : "—"}</dd>
                  <dt>Mark</dt>
                  <dd>{label?.mark ? MARK_LABELS[label.mark] : "—"}</dd>
                  <dt>Suspect</dt>
                  <SuspectFact
                    reasons={clip && reviewed?.reasons.get(frame - clip.start_frame)}
                    settled={settled}
                  />
                </dl>
                {pendingStart !== null && (
                  <p className="ball-pending">Clip start at {pendingStart}: ⇧O at its end</p>
                )}
              </section>
              {clip && !clip.eventsOnly && !isTest && (
                <section className="ball-review" aria-labelledby="ball-review-heading">
                  <h3 id="ball-review-heading">Review proposals</h3>
                  <p className="ball-hint">
                    {review
                      ? `Watched ${watched}/${clipFrames(clip)} frames at ${MAX_WATCH_RATE}× or slower`
                      : awaitingReview}
                  </p>
                  <button
                    type="button"
                    className="button"
                    disabled={!review || !proposalModel || !watchComplete || testBusy}
                    onClick={acceptReviewed}
                  >
                    Accept reviewed frames (⇧A)
                  </button>
                </section>
              )}
              <section aria-labelledby="ball-preview-heading">
                <h3 id="ball-preview-heading">Accept preview</h3>
                <label className="ball-preview-toggle" title={previewBlocker ?? undefined}>
                  <input
                    type="checkbox"
                    checked={previewOn}
                    disabled={previewBlocker !== null}
                    onChange={(event) => setShowAcceptPreview(event.currentTarget.checked)}
                  />
                  Show what ⇧A will write (P)
                </label>
                <p className="ball-hint">
                  {previewBlocker !== null
                    ? "Unavailable here"
                    : !previewOn
                      ? "Off: the Monitor shows the model's proposals"
                      : preview
                        ? onAcceptText(preview)
                        : awaitingReview}
                </p>
              </section>
              <section aria-labelledby="ball-clips-heading">
                <h3 id="ball-clips-heading">Label Clips</h3>
                {labelling.clips.length === 0 ? (
                  <p className="ball-empty">None yet.</p>
                ) : (
                  <ul className="ball-list">
                    {labelling.clips.map((c) => {
                      const done = labelledCount(labelling, c);
                      const total = clipFrames(c);
                      const meta = clipMeta.get(clipKey(c));
                      const split = meta?.split;
                      const cameraView = viewOf(c);
                      return (
                        <li key={c.start_frame} className={c === clip ? "current" : undefined}>
                          <button
                            type="button"
                            className="ball-seek"
                            onClick={() => goTo(c.start_frame)}
                          >
                            <span className="mono">
                              {c.start_frame}–{c.end_frame}
                            </span>
                            <span className="mono">
                              {c.eventsOnly ? "Events only" : `${done}/${total}`}
                            </span>
                            {cameraView && (
                              <span className="ball-view">{VIEW_TAGS[cameraView]}</span>
                            )}
                            {!c.eventsOnly && done === total && (
                              <span className="ball-finished">✓ finished</span>
                            )}
                            {split && <span className="ball-split">{split}</span>}
                            {c.tags.length > 0 && (
                              <span className="ball-tags">
                                {c.tags.map((t) => TAG_LABELS[t]).join(", ")}
                              </span>
                            )}
                          </button>
                          <label
                            className="ball-events-checked"
                            title="Every contact and first bounce in this clip is marked, so the clip is scored. Changing a mark or the clip's frames clears it."
                          >
                            <input
                              type="checkbox"
                              checked={c.eventsChecked}
                              onChange={() => checkEvents(c)}
                            />
                            Events checked <span className="mono">{eventCounts(labelling, c)}</span>
                          </label>
                          <button
                            type="button"
                            className="icon-button"
                            aria-label={`Delete Label Clip ${c.start_frame}–${c.end_frame}`}
                            title="Delete this Label Clip and its labels"
                            onClick={() => removeClip(c)}
                          >
                            ×
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
              <section aria-labelledby="ball-test-heading">
                <h3 id="ball-test-heading">Test set</h3>
                <label className="ball-test-video">
                  <input
                    type="checkbox"
                    checked={isTest}
                    disabled={testBusy || testVideo.state === "other"}
                    onChange={(event) => changeTestVideo(event.currentTarget.checked)}
                  />
                  Test video
                </label>
                <p className="ball-hint">
                  {testVideo.state === "other"
                    ? `Test video is ${testVideo.match ?? "another video"}`
                    : "Proposals are hidden here, and this video's Label Clips are the test set."}
                </p>
              </section>
              <section aria-labelledby="ball-keys-heading">
                <h3 id="ball-keys-heading">Keys</h3>
                <dl className="ball-keys">
                  {KEYS.map(([keys, action]) => (
                    <div key={keys}>
                      <dt>
                        <kbd>{keys}</kbd>
                      </dt>
                      <dd>{action}</dd>
                    </div>
                  ))}
                </dl>
              </section>
            </div>
          )}
        </Panel>
        <BallTimeline
          marks={marks}
          view={view}
          onViewChange={setView}
          onPanningChange={setPanning}
          frame={frame}
          totalFrames={totalFrames}
          playing={playing}
          segments={timelineSegments}
          clips={timelineClips}
          pendingStart={pendingStart}
          frameStates={(c) => strips.get(c.start_frame) ?? frameStates(labelling, c)}
          onSeek={reviewing ? goTo : controls.seek}
          onFit={fitView}
          onDrawClip={addClipAt}
          onResizeClip={resizeClipTo}
          onTrackSegment={(target) => {
            const s = segmentOf(target);
            if (s) trackBall(s);
          }}
          onContextMenu={openSegmentMenu}
        />
      </div>
      <footer className="statusbar">
        <span
          className={`save-state ${saveStatus.state}`}
          title={"error" in saveStatus ? saveStatus.error : undefined}
        >
          {SAVE_LABELS[saveStatus.state]}
          {"error" in saveStatus && `: ${saveStatus.error}`}
        </span>
        <span className="message">{message}</span>
      </footer>
      {menu && (
        <ContextMenu
          label={CONTEXT_MENU_LABELS.segment}
          position={menu.position}
          items={segmentMenuItems(menu.segment)}
          onRun={runSegmentCommand}
          onClose={() => setMenu(null)}
        />
      )}
      {cloudTarget !== null && (
        <CloudTrackConfirmDialog
          matchId={match.id}
          target={cloudTarget}
          onConfirm={() => ballTracking.track(cloudTarget.segments, "cloud")}
          onOpenSettings={() => openSettings("cloud-gpu")}
          onClose={() => setCloudTarget(null)}
        />
      )}
    </div>
  );
}

/** The playhead clip's outcome of ⇧A: frames that take a ball, no ball, or stay unlabelled. */
function onAcceptText({ labels, left }: AcceptPreview): string {
  const absent = [...labels.values()].filter((l) => l.state === "absent").length;
  return `On accept: ${labels.size - absent} ball · ${absent} no ball · ${left} left for you`;
}

/**
 * Whether the operator's label settles `frame`: a Keyframe is the answer there, not the model's
 * doubt. A filled or bulk-accepted label settles nothing, since no one looked at that frame.
 */
function isSettled(labelling: Labelling, frame: number): boolean {
  const label = labelling.labels.get(frame);
  return label !== undefined && isKeyframe(label);
}

/**
 * The panel's Suspect line: why ball tracking doubts the frame, or, once the operator has labelled
 * it as a Keyframe, that their label settled the doubt (the reasons move to the tooltip).
 */
function SuspectFact({
  reasons,
  settled,
}: {
  reasons: readonly SuspectReason[] | undefined;
  settled: boolean;
}) {
  if (!reasons?.length) return <dd>—</dd>;
  const why = reasons.map((r) => SUSPECT_REASON_LABELS[r]).join(", ");
  return settled ? (
    <dd title={`Doubted: ${why}`}>Doubted, settled by your label</dd>
  ) : (
    <dd>{why}</dd>
  );
}

function proposalText(inClip: boolean, proposal: BallProposal | null | undefined): string {
  if (!inClip) return "—";
  if (proposal === undefined) return "Loading…";
  if (proposal === null) return "No detection";
  return `${pointText(proposal.point)} · ${Math.round(proposal.confidence * 100)}%`;
}

function labelText(label: FrameLabel): string {
  return label.point
    ? `${STATE_LABELS[label.state]} at ${pointText(label.point)}`
    : STATE_LABELS[label.state];
}

/** A labelled frame on the drawn path, or one bulk accept would label (`accepting`). */
interface PathPoint {
  frame: number;
  point: LabelPoint;
  kind: "keyframe" | "filled" | "accepting";
  mark: BallMark | null;
}

/**
 * The clip's labelled points within `PATH_FRAMES` of the playhead, in runs of consecutive frames:
 * an absent or unlabelled frame breaks the path. With `accepting`, the frames bulk accept would
 * label count as labelled, so the path is the clip as it will be after ⇧A.
 */
function pathAround(
  labelling: Labelling,
  clip: LabelClip,
  frame: number,
  accepting?: ReadonlyMap<number, FrameLabel> | null,
): PathPoint[][] {
  const runs: PathPoint[][] = [];
  let run: PathPoint[] = [];
  const first = Math.max(clip.start_frame, frame - PATH_FRAMES);
  const last = Math.min(clip.end_frame, frame + PATH_FRAMES);
  for (let f = first; f <= last; f++) {
    const saved = labelling.labels.get(f);
    const label = saved ?? accepting?.get(f);
    if (label?.point && label.state !== "absent") {
      const kind = !saved ? "accepting" : isKeyframe(label) ? "keyframe" : "filled";
      run.push({ frame: f, point: label.point, kind, mark: label.mark });
    } else if (run.length > 0) {
      runs.push(run);
      run = [];
    }
  }
  if (run.length > 0) runs.push(run);
  return runs;
}

interface TrailPoint {
  frame: number;
  point: LabelPoint;
}

/** `ahead` marks frames after the playhead, drawn dimmed: the ball hasn't got there yet. */
interface TrailRun {
  ahead: boolean;
  points: TrailPoint[];
}

interface ProposalTrail {
  runs: TrailRun[];
  suspects: (TrailPoint & { ahead: boolean })[];
}

/**
 * The model's proposals within `PATH_FRAMES` of the playhead, and its Suspect Frames there. A
 * Suspect Frame the operator has labelled as a Keyframe gets no diamond: their label settled it.
 */
function proposalTrailAround(
  { proposals, suspectIndices }: ProposalReview,
  labelling: Labelling,
  clip: LabelClip,
  frame: number,
): ProposalTrail {
  const runs: TrailRun[] = [];
  const suspects: ProposalTrail["suspects"] = [];
  let run: TrailRun | null = null;
  const first = Math.max(0, frame - clip.start_frame - PATH_FRAMES);
  const last = Math.min(proposals.length - 1, frame - clip.start_frame + PATH_FRAMES);
  for (let index = first; index <= last; index++) {
    const proposalFrame = clip.start_frame + index;
    const point = proposals[index]?.point;
    const ahead = proposalFrame > frame;
    if (point) {
      if (run === null || run.ahead !== ahead) {
        // A run split at the playhead repeats its last point so the line stays joined.
        run = { ahead, points: run ? run.points.slice(-1) : [] };
        runs.push(run);
      }
      run.points.push({ frame: proposalFrame, point });
    } else {
      run = null;
    }
    if (suspectIndices.has(index) && !isSettled(labelling, proposalFrame)) {
      const nearby = point ?? proposals[index - 1]?.point ?? proposals[index + 1]?.point;
      if (nearby) suspects.push({ frame: proposalFrame, point: nearby, ahead });
    }
  }
  return { runs, suspects };
}

function at(point: LabelPoint) {
  return { left: `${point.x * 100}%`, top: `${point.y * 100}%` };
}

function pointText(point: LabelPoint): string {
  return `${point.x.toFixed(3)}, ${point.y.toFixed(3)}`;
}

/**
 * The ball over the Monitor: the model's proposal as a hollow ring and the frame's label as a
 * solid marker coloured by state (an occluded estimate is dashed, a filled frame a small dotted
 * ring). The clip's path near the playhead is drawn as a line with solid dots at Keyframes and
 * hollow ones at filled frames; marked Keyframes are tagged C or B. The model's trail and
 * Suspect Frame diamonds after the playhead are dimmed. On a frame the operator has labelled as a
 * Keyframe (`settled`) the proposal ring is dimmed: kept for comparison, but the label is the
 * answer. With Accept preview on, the caller passes no proposal or trail, and `accepting` marks a
 * label bulk accept would add, drawn in the accent colour. A click places the ball. While
 * `magnify` is on, a 4× magnifier of the bare video follows the pointer, and while
 * `markersHidden` is on every marker is left off so nothing covers the ball.
 */
function BallOverlay({
  held,
  videoRef,
  rect,
  magnify,
  markersHidden,
  proposal,
  proposalModel,
  warning,
  settled,
  label,
  accepting,
  path,
  trail,
  suspect,
  onPlace,
}: {
  videoRef: RefObject<HTMLVideoElement | null>;
  rect: PictureRect;
  magnify: boolean;
  held: BallMark | null;
  markersHidden: boolean;
  proposal: BallProposal | null;
  proposalModel: string | null;
  warning: string | null;
  /** The frame has a Keyframe, so the proposal is only shown for comparison. */
  settled: boolean;
  label: FrameLabel | null;
  accepting: boolean;
  path: PathPoint[][];
  trail: ProposalTrail | null;
  /** The Suspect Frame badge's text, or null on a frame no one doubts. */
  suspect: string | null;
  onPlace: (point: LabelPoint) => void;
}) {
  const px = (point: LabelPoint) => ({ x: point.x * rect.width, y: point.y * rect.height });
  const filled = label?.source === "interpolated";
  const markerClass = accepting ? "accepting" : filled ? "filled" : label?.state;
  const [pointer, setPointer] = useState<LabelPoint | null>(null);
  const show = !markersHidden;
  const proposalTitle = proposalModel
    ? settled
      ? `Ball model proposal (${proposalModel}; your label stands)`
      : `Ball model proposal (${proposalModel})`
    : settled
      ? "Ball model proposal (your label stands)"
      : "Ball model proposal";
  return (
    <div
      className="ball-label-layer"
      style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }}
      onPointerMove={(event: PointerEvent<HTMLDivElement>) => setPointer(imagePoint(event))}
      onPointerLeave={() => setPointer(null)}
      onPointerDown={(event: PointerEvent<HTMLDivElement>) => onPlace(imagePoint(event))}
    >
      {held && <span className="ball-held-mark">{MARK_LABELS[held]} · Click the ball</span>}
      {show && (path.length > 0 || trail) && (
        <svg
          className="ball-path"
          width={rect.width}
          height={rect.height}
          viewBox={`0 0 ${rect.width} ${rect.height}`}
          aria-hidden="true"
        >
          {trail?.runs.map((run) => (
            <polyline
              className={run.ahead ? "ball-proposal-path ahead" : "ball-proposal-path"}
              key={`${run.ahead}-${run.points[0]?.frame}`}
              points={run.points.map(({ point }) => `${px(point).x},${px(point).y}`).join(" ")}
            />
          ))}
          {path.map((run) => (
            <polyline
              key={run[0]?.frame}
              points={run.map((p) => `${px(p.point).x},${px(p.point).y}`).join(" ")}
            />
          ))}
          {path.flat().map((p) => {
            const { x, y } = px(p.point);
            return (
              <g key={p.frame}>
                <circle className={p.kind} cx={x} cy={y} r={p.kind === "filled" ? 2 : 2.5} />
                {p.mark && (
                  <text x={x + 6} y={y - 6}>
                    {p.mark === "contact" ? "C" : "B"}
                  </text>
                )}
              </g>
            );
          })}
          {trail?.suspects.map((p) => {
            const { x, y } = px(p.point);
            return (
              <rect
                className={p.ahead ? "ball-suspect-marker ahead" : "ball-suspect-marker"}
                key={p.frame}
                x={x - 3}
                y={y - 3}
                width={6}
                height={6}
                transform={`rotate(45 ${x} ${y})`}
              />
            );
          })}
        </svg>
      )}
      {show && proposal && (
        <span
          className={settled ? "ball-proposal settled" : "ball-proposal"}
          style={at(proposal.point)}
          title={proposalTitle}
        />
      )}
      {show && (proposalModel || warning) && (
        <div className="ball-model-badge">
          {proposalModel && <span className="ball-model-id mono">{proposalModel}</span>}
          {warning && (
            <span className="ball-model-warning" role="alert">
              {warning}
            </span>
          )}
        </div>
      )}
      {show && label?.point && (
        <span
          className={`ball-marker ${markerClass}`}
          style={at(label.point)}
          title={`${labelText(label)}${accepting ? " (on accept)" : filled ? " (filled)" : ""}`}
        />
      )}
      {label?.state === "absent" && (
        <output className={accepting ? "ball-absent accepting" : "ball-absent"}>
          {accepting ? "NO BALL (on accept)" : "NO BALL"}
        </output>
      )}
      {suspect && <div className="ball-suspect">{suspect}</div>}
      {magnify && pointer && <Loupe videoRef={videoRef} rect={rect} pointer={pointer} />}
    </div>
  );
}

/** Where the pointer is across the picture, as image coordinates clamped to [0, 1]. */
function imagePoint(event: PointerEvent<HTMLDivElement>): LabelPoint {
  const box = event.currentTarget.getBoundingClientRect();
  return {
    x: Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)),
    y: Math.min(1, Math.max(0, (event.clientY - box.top) / box.height)),
  };
}
