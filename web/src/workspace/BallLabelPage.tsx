import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { type PointerEvent, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import {
  addLabelClip,
  type BallLabelSegment,
  type BallLabels,
  type BallMark,
  type BallProposal,
  type BallProposals,
  type ComputeBackend,
  deleteLabelClip,
  getBallLabels,
  getBallProposals,
  getPlayerTracking,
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
  setLabelClipTags,
  type TestVideoState,
  trackPlayers,
  type TrackingSpanOut,
} from "../api/client";
import {
  accept,
  addClip,
  advance,
  bulkAccept,
  type ClipRange,
  clearLabel,
  clipAt,
  clipFrames,
  deleteClip,
  type FrameLabel,
  fromServer,
  isKeyframe,
  type LabelClip,
  type Labelling,
  labelledCount,
  MAX_CLIP_FRAMES,
  markAbsent,
  markOccluded,
  type ModelView,
  nextUnlabelled,
  placePoint,
  type ProposalReview,
  syncPlan,
  toggleMark,
  toggleTag,
  withFramesFrom,
  withResize,
  withTags,
} from "../lib/ballLabels";
import { suspectFrameIndices } from "../lib/ballSuspects";
import { commit, type History, redo, startHistory, undo } from "../lib/history";
import { historyKeyAction, isTextEntry, keyAction } from "../lib/keymap";
import { CLOUD_PHASE_LABELS } from "../lib/players";
import { createSaveQueue, type SaveQueue, type SaveStatus } from "../lib/saveQueue";
import { sameSegment } from "../lib/segments";
import { useSettings } from "../lib/settings";
import { reportSaveStatus } from "../lib/unsavedChanges";
import { usePlayer } from "../player/usePlayer";
import { useOpenSettings } from "../shell/settings";
import { CloudTrackConfirmDialog, type CloudTrackTarget } from "./CloudTrackConfirmDialog";
import { Monitor } from "./Monitor";
import { Panel, PanelTitle } from "./Panel";
import { ON_BACKEND, untracked } from "./TrackingSpanList";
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
  ["Click", "Place the ball here (visible Keyframe)"],
  ["O", "Occluded (keeps the point as an estimate), next"],
  ["X", "Absent, next"],
  ["C / B", "Contact / bounce mark on this Keyframe"],
  ...TAG_KEYS.map(([key, tag]): [string, string] => [key, `${TAG_LABELS[tag]} tag on this clip`]),
  ["Backspace", "Clear this frame's label"],
  ["N", "Next unlabelled frame, Suspect Frames first"],
  ["← / →", "One frame back / forward"],
  ["⌘Z / ⇧⌘Z", "Undo / redo"],
];

/** Frames either side of the playhead whose path is drawn. */
const PATH_FRAMES = 30;
const MAX_WATCH_RATE = 0.5;
const WATCH_HINT = `Watch every frame at ${MAX_WATCH_RATE}× or slower before accepting in bulk`;

const START_HINT = "Mark a Label Clip on a Main View Play Segment: ⇧I at its start, ⇧O at its end";
const UNTRACKED_HINT =
  "Track the ball on this Play Segment first: Track ball on its row in Main View Play Segments";
const POLL_MS = 1000;

/** The test video flag as this Match's video sees it. */
interface TestVideo {
  state: TestVideoState;
  /** A Match using the flagged video, when it is another video. */
  match: string | null;
}

/** Each saved Label Clip's split, by `clipKey`: it comes from the server, which computes it. */
type Splits = ReadonlyMap<string, LabelSplit>;

function clipKey(clip: ClipRange): string {
  return `${clip.start_frame}-${clip.end_frame}`;
}

function proposalsKey(matchId: string, clip: ClipRange | undefined, tracked: boolean) {
  return ["ball-proposals", matchId, clip?.start_frame, clip?.end_frame, tracked];
}

function splitsOf(clips: LabelClipOut[]): Splits {
  return new Map(clips.map((c) => [clipKey(c), c.split]));
}

function testVideoOf(out: BallLabels): TestVideo {
  return { state: out.test_video, match: out.test_video_match };
}

function playSegment(segment: BallLabelSegment): PlaySegment {
  return { start_frame: segment.start_frame, end_frame: segment.end_frame, camera_view: "main" };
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
 * Ball tracking for this Match's Main View Play Segments, polled while any of it is queued or
 * running, so a finished run shows up without a reload.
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
  return { spans: status.data?.ball_spans, track };
}

/**
 * The Label ball workspace: the ball labelled frame by frame in Label Clips, pre-filled with the
 * ball model's proposals (docs/annotation-ui.md, "Label ball"). Gold Set Matches are refused.
 * Labelling is training-data work, so it records no operator time.
 */
export function BallLabelPage({ match }: { match: MatchDetail }) {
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
  return <BallLabelLoader match={match} />;
}

function BallLabelLoader({ match }: { match: MatchDetail }) {
  // Not kept once closed: labels saved meanwhile would make a cached copy stale.
  const overview = useQuery({
    queryKey: ["ball-labels", match.id],
    queryFn: ({ signal }) => getBallLabels(match.id, signal),
    gcTime: 0,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  if (overview.isPending) return <p className="notice">Loading ball labels…</p>;
  if (overview.isError) return <p className="notice error">{overview.error.message}</p>;
  return (
    <BallLabeller
      match={match}
      segments={overview.data.segments}
      initial={fromServer(overview.data)}
      initialSplits={splitsOf(overview.data.clips)}
      initialTestVideo={testVideoOf(overview.data)}
    />
  );
}

/**
 * Saves each Labelling by sending the server what changed since the last one it took. The
 * baseline moves on with each request that lands, so a save cut short resumes where it stopped.
 * Frames go in requests of at most `MAX_CLIP_FRAMES`. Each clip the server returns updates
 * `setSplits`.
 */
function useLabelSync(
  matchId: string,
  initial: Labelling,
  setSplits: (update: (current: Splits) => Splits) => void,
): [SaveStatus, (next: Labelling) => void] {
  const [status, setStatus] = useState<SaveStatus>({ state: "saved" });
  const initialRef = useRef(initial);
  const queueRef = useRef<SaveQueue<Labelling> | null>(null);
  useEffect(() => {
    let cancelled = false;
    const owner = {};
    let saved = initialRef.current;
    const clipSaved = (out: LabelClipOut) =>
      setSplits((current) => new Map(current).set(clipKey(out), out.split));
    const queue = createSaveQueue<Labelling>(
      async (next) => {
        const plan = syncPlan(saved, next);
        for (const start of plan.deleteClips) {
          await deleteLabelClip(matchId, start);
          saved = deleteClip(saved, start);
        }
        for (const { from_start, clip } of plan.resizeClips) {
          const out = await resizeLabelClip(matchId, from_start, clip);
          const from = saved.clips.find((c) => c.start_frame === from_start);
          setSplits((current) => {
            const moved = new Map(current);
            if (from) moved.delete(clipKey(from));
            return moved.set(clipKey(out), out.split);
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
        for (let i = 0; i < plan.frames.length; i += MAX_CLIP_FRAMES) {
          const chunk = plan.frames.slice(i, i + MAX_CLIP_FRAMES);
          await putBallLabels(matchId, chunk);
          saved = withFramesFrom(
            saved,
            next,
            chunk.map((f) => f.frame),
          );
        }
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
  }, [matchId, setSplits]);
  return [status, (next) => queueRef.current?.push(next)];
}

function BallLabeller({
  match,
  segments,
  initial,
  initialSplits,
  initialTestVideo,
}: {
  match: MatchDetail;
  segments: BallLabelSegment[];
  initial: Labelling;
  initialSplits: Splits;
  initialTestVideo: TestVideo;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const queryClient = useQueryClient();
  const rect = usePictureRect(videoRef);
  const [watchPasses, setWatchPasses] = useState<ReadonlyMap<string, ReadonlySet<number>>>(
    () => new Map(),
  );
  const [state, controls] = usePlayer(videoRef, match.video_frames, watchFrame);
  const { frame, speed } = state;
  const [history, setHistory] = useState<History<Labelling>>(() => startHistory(initial));
  const [splits, setSplits] = useState<Splits>(initialSplits);
  const [testVideo, setTestVideo] = useState<TestVideo>(initialTestVideo);
  const [testBusy, setTestBusy] = useState(false);
  const [saveStatus, save] = useLabelSync(match.id, initial, setSplits);
  /** On the test video the model is never shown, and no Play Segment needs ball tracking. */
  const isTest = testVideo.state === "this";
  const [pendingStart, setPendingStart] = useState<number | null>(null);
  const [message, setMessage] = useState(START_HINT);
  const [gotoOpen, setGotoOpen] = useState(false);
  const [cloudTarget, setCloudTarget] = useState<CloudTrackTarget | null>(null);
  const [trackBusy, setTrackBusy] = useState(false);
  const { computeBackend } = useSettings();
  const openSettings = useOpenSettings();
  const ballTracking = useBallTracking(match.id);
  const labelling = history.present;

  const ballSpan = (s: BallLabelSegment) =>
    ballTracking.spans?.find((span) => sameSegment(span, playSegment(s)));
  /** The live ball tracking status once it loads, before that the overview's. */
  const ballTracked = (s: BallLabelSegment) => ballSpan(s)?.tracked ?? s.ball_tracked;
  const labellable = (s: BallLabelSegment) => isTest || ballTracked(s);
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

  const clip = clipAt(labelling, frame);
  const segment = segments.find((s) => s.start_frame <= frame && frame <= s.end_frame);
  const hasTracking = segment !== undefined && ballTracked(segment);
  const proposals = useQuery({
    queryKey: proposalsKey(match.id, clip, hasTracking),
    queryFn:
      clip && !isTest
        ? ({ signal }) => getBallProposals(match.id, clip.start_frame, clip.end_frame, signal)
        : skipToken,
    staleTime: Infinity,
  });
  const points = proposals.data?.proposals;
  const sourceWidth = rect?.sourceWidth;
  const sourceHeight = rect?.sourceHeight;
  const review = useMemo<ProposalReview | null>(() => {
    if (
      isTest ||
      !hasTracking ||
      !clip ||
      points?.length !== clipFrames(clip) ||
      !sourceWidth ||
      !sourceHeight
    ) {
      return null;
    }
    return {
      proposals: points,
      suspectIndices: suspectFrameIndices(points, { width: sourceWidth, height: sourceHeight }),
    };
  }, [clip, hasTracking, isTest, points, sourceWidth, sourceHeight]);
  const watched = clip ? (watchPasses.get(clipKey(clip))?.size ?? 0) : 0;
  const watchComplete = clip !== undefined && watched === clipFrames(clip);
  const awaitingProposals = proposals.isError
    ? proposals.error.message
    : "Loading the ball model's proposals…";
  const awaitingReview = hasTracking ? awaitingProposals : UNTRACKED_HINT;

  function watchFrame(played: number, rate: number) {
    if (isTest || !rect || rate > MAX_WATCH_RATE || rate <= 0) return;
    const watchedClip = clipAt(labelling, played);
    if (!watchedClip) return;
    const data = queryClient.getQueryData<BallProposals>(proposalsKey(match.id, watchedClip, true));
    if (data?.proposals.length !== clipFrames(watchedClip)) return;
    const key = clipKey(watchedClip);
    setWatchPasses((passes) => {
      const seen = passes.get(key);
      if (seen?.has(played)) return passes;
      return new Map(passes).set(key, new Set(seen).add(played));
    });
  }
  // Undefined while the clip's proposals load; null where the model found no ball, and always
  // on the test video.
  const proposal: BallProposal | null | undefined = !clip
    ? undefined
    : isTest
      ? null
      : proposals.data
        ? (proposals.data.proposals[frame - clip.start_frame] ?? null)
        : undefined;
  const label = labelling.labels.get(frame);

  const record = (next: History<Labelling>) => {
    setHistory(next);
    save(next.present);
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
    if (testBusy) return setMessage("Wait for the test video setting to save");
    if (!clip) return setMessage(START_HINT);
    if (!review) return setMessage(awaitingReview);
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
    const model: ModelView = { consulted: !isTest, proposal };
    const labelled = edit((current) => change(current, model)).labels.get(frame);
    setMessage(`Frame ${frame}: ${labelled ? labelText(labelled) : "unlabelled"}`);
    if (moveOn) goTo(advance(clip, frame));
  };

  const markFrame = (mark: BallMark) => {
    if (!clip) return setMessage(START_HINT);
    const result = toggleMark(labelling, frame, mark);
    if (typeof result === "string") return setMessage(result);
    record(commit(history, result));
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

  const changeTestVideo = (test: boolean) => {
    setTestBusy(true);
    setBallTestVideo(match.id, test).then(
      (out) => {
        setTestVideo(testVideoOf(out));
        if (test) setWatchPasses(new Map());
        setSplits(splitsOf(out.clips));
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

  const markStart = () => {
    if (!segment) return setMessage("The playhead is not on a Main View Play Segment");
    if (!labellable(segment)) return setMessage(UNTRACKED_HINT);
    setPendingStart(frame);
    setMessage(`Label Clip starts at frame ${frame}: ⇧O at its end`);
  };
  const markEnd = () => {
    if (pendingStart === null) return setMessage("Set the Label Clip's start first (⇧I)");
    const range = {
      start_frame: Math.min(pendingStart, frame),
      end_frame: Math.max(pendingStart, frame),
    };
    const inside = segments.find(
      (s) => s.start_frame <= range.start_frame && range.end_frame <= s.end_frame,
    );
    if (!inside) return setMessage("A Label Clip must lie inside one Main View Play Segment");
    if (!labellable(inside)) return setMessage(UNTRACKED_HINT);
    const added = addClip(labelling, range);
    if (typeof added === "string") return setMessage(added);
    record(commit(history, added));
    setPendingStart(null);
    setMessage(`Added Label Clip ${range.start_frame}–${range.end_frame}`);
    goTo(range.start_frame);
  };

  const step = (direction: "undo" | "redo") => {
    const next = direction === "undo" ? undo(history) : redo(history);
    if (next === history)
      return setMessage(direction === "undo" ? "Nothing to undo" : "Nothing to redo");
    record(next);
  };

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || cloudTarget !== null || isTextEntry(event.target)) return;
    const historyAction = historyKeyAction(event);
    if (historyAction) {
      event.preventDefault();
      if (!event.repeat) step(historyAction);
      return;
    }
    if (!event.ctrlKey && !event.metaKey && !event.altKey) {
      const key = event.key.toLowerCase();
      if (event.shiftKey && key === "a") {
        event.preventDefault();
        if (!event.repeat) acceptReviewed();
        return;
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
            if (!isTest && hasTracking && !review) return setMessage(awaitingProposals);
            const next = nextUnlabelled(labelling, clip, frame, review?.suspectIndices);
            if (next === null) return setMessage("Every frame in this Label Clip is labelled");
            return goTo(next);
          }
          case "c":
          case "b":
            event.preventDefault();
            if (!event.repeat) markFrame(key === "c" ? "contact" : "bounce");
            return;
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
  useEffect(() => {
    const down = (event: KeyboardEvent) => onKeyDown(event);
    window.addEventListener("keydown", down);
    return () => window.removeEventListener("keydown", down);
  }, []);

  // Fixed per Match, so equal renders don't reload the video.
  const src = matchVideoUrl(match.id);

  return (
    <div className="match-frame">
      <div className="ball-label-workspace">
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
          cameraView={segment ? "main" : null}
          overlay={
            rect && (
              <BallOverlay
                rect={rect}
                proposal={clip ? (proposal ?? null) : null}
                label={label ?? null}
                path={clip ? pathAround(labelling, clip, frame) : []}
                trail={clip && review ? proposalTrailAround(review, clip, frame) : null}
                suspect={!!clip && (review?.suspectIndices.has(frame - clip.start_frame) ?? false)}
                onPlace={(point) => labelFrame((l, m) => placePoint(l, frame, point, m), false)}
              />
            )
          }
        />
        <Panel
          id="labels"
          focused={false}
          className="area-side"
          tabs={<PanelTitle>Ball labels</PanelTitle>}
        >
          <div className="panel-body ball-label-panel">
            <section aria-labelledby="ball-frame-heading">
              <h3 id="ball-frame-heading">Frame {frame.toLocaleString("en-US")}</h3>
              <dl className="ball-frame-facts">
                <dt>Proposal</dt>
                <dd>
                  {isTest && clip
                    ? "Hidden on the test video"
                    : proposalText(clip !== undefined, proposal)}
                </dd>
                <dt>Label</dt>
                <dd>{label ? labelText(label) : clip ? "Unlabelled" : "Not in a Label Clip"}</dd>
                <dt>Source</dt>
                <dd>{label ? SOURCE_LABELS[label.source] : "—"}</dd>
                <dt>Mark</dt>
                <dd>{label?.mark ? MARK_LABELS[label.mark] : "—"}</dd>
              </dl>
              {pendingStart !== null && (
                <p className="ball-pending">Clip start at {pendingStart}: ⇧O at its end</p>
              )}
            </section>
            {clip && !isTest && (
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
                  disabled={!review || !watchComplete || testBusy}
                  onClick={acceptReviewed}
                >
                  Accept reviewed frames (⇧A)
                </button>
              </section>
            )}
            <section aria-labelledby="ball-clips-heading">
              <h3 id="ball-clips-heading">Label Clips</h3>
              {labelling.clips.length === 0 ? (
                <p className="ball-empty">None yet.</p>
              ) : (
                <ul className="ball-list">
                  {labelling.clips.map((c) => {
                    const done = labelledCount(labelling, c);
                    const total = clipFrames(c);
                    const split = splits.get(clipKey(c));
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
                            {done}/{total}
                          </span>
                          {done === total && <span className="ball-finished">✓ finished</span>}
                          {split && <span className="ball-split">{split}</span>}
                          {c.tags.length > 0 && (
                            <span className="ball-tags">
                              {c.tags.map((t) => TAG_LABELS[t]).join(", ")}
                            </span>
                          )}
                        </button>
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={`Delete Label Clip ${c.start_frame}–${c.end_frame}`}
                          title="Delete this Label Clip and its labels"
                          onClick={() => {
                            edit((current) => deleteClip(current, c.start_frame));
                            setWatchPasses((passes) => {
                              const next = new Map(passes);
                              next.delete(clipKey(c));
                              return next;
                            });
                            setMessage(`Deleted Label Clip ${c.start_frame}–${c.end_frame}`);
                          }}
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
            <section aria-labelledby="ball-segments-heading">
              <h3 id="ball-segments-heading">Main View Play Segments</h3>
              {segments.length === 0 ? (
                <p className="ball-empty">None. Mark Play Segments in Calibrate.</p>
              ) : (
                <ul className="ball-list">
                  {segments.map((s) => {
                    const span = ballSpan(s);
                    const tracked = ballTracked(s);
                    // On the test video ball tracking is never needed, so it isn't offered.
                    const trackLabel = `Track ball${ON_BACKEND[computeBackend]}`;
                    return (
                      <li key={s.start_frame} className={s === segment ? "current" : undefined}>
                        <button
                          type="button"
                          className="ball-seek"
                          onClick={() => goTo(s.start_frame)}
                        >
                          <span className="mono">
                            {s.start_frame}–{s.end_frame}
                          </span>
                          <span
                            className={tracked ? "ball-tracked" : "ball-untracked"}
                            title={span?.error ?? undefined}
                          >
                            {tracked ? "Ball tracked" : untrackedStatus(span)}
                          </span>
                        </button>
                        {!tracked && !isTest && (!span || untracked(span)) && (
                          <button
                            type="button"
                            className="button"
                            disabled={trackBusy || !span}
                            aria-label={`${trackLabel} (${s.start_frame}–${s.end_frame})`}
                            onClick={() => trackBall(s)}
                          >
                            {trackLabel}
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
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
        </Panel>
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

/** A labelled frame on the drawn path. */
interface PathPoint {
  frame: number;
  point: LabelPoint;
  keyframe: boolean;
  mark: BallMark | null;
}

/**
 * The clip's labelled points within `PATH_FRAMES` of the playhead, in runs of consecutive frames:
 * an absent or unlabelled frame breaks the path.
 */
function pathAround(labelling: Labelling, clip: LabelClip, frame: number): PathPoint[][] {
  const runs: PathPoint[][] = [];
  let run: PathPoint[] = [];
  const first = Math.max(clip.start_frame, frame - PATH_FRAMES);
  const last = Math.min(clip.end_frame, frame + PATH_FRAMES);
  for (let f = first; f <= last; f++) {
    const label = labelling.labels.get(f);
    if (label?.point && label.state !== "absent") {
      run.push({ frame: f, point: label.point, keyframe: isKeyframe(label), mark: label.mark });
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

interface ProposalTrail {
  runs: TrailPoint[][];
  suspects: TrailPoint[];
}

function proposalTrailAround(
  { proposals, suspectIndices }: ProposalReview,
  clip: LabelClip,
  frame: number,
): ProposalTrail {
  const runs: TrailPoint[][] = [];
  const suspects: TrailPoint[] = [];
  let run: TrailPoint[] | null = null;
  const first = Math.max(0, frame - clip.start_frame - PATH_FRAMES);
  const last = Math.min(proposals.length - 1, frame - clip.start_frame + PATH_FRAMES);
  for (let index = first; index <= last; index++) {
    const proposalFrame = clip.start_frame + index;
    const point = proposals[index]?.point;
    if (point) {
      if (run === null) {
        run = [];
        runs.push(run);
      }
      run.push({ frame: proposalFrame, point });
    } else {
      run = null;
    }
    if (suspectIndices.has(index)) {
      const nearby = point ?? proposals[index - 1]?.point ?? proposals[index + 1]?.point;
      if (nearby) suspects.push({ frame: proposalFrame, point: nearby });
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
 * hollow ones at filled frames; marked Keyframes are tagged C or B. A click places the ball.
 */
function BallOverlay({
  rect,
  proposal,
  label,
  path,
  trail,
  suspect,
  onPlace,
}: {
  rect: PictureRect;
  proposal: BallProposal | null;
  label: FrameLabel | null;
  path: PathPoint[][];
  trail: ProposalTrail | null;
  suspect: boolean;
  onPlace: (point: LabelPoint) => void;
}) {
  const px = (point: LabelPoint) => ({ x: point.x * rect.width, y: point.y * rect.height });
  const filled = label?.source === "interpolated";
  return (
    <div
      className="ball-label-layer"
      style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }}
      onPointerDown={(event: PointerEvent<HTMLDivElement>) => {
        const box = event.currentTarget.getBoundingClientRect();
        onPlace({
          x: Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)),
          y: Math.min(1, Math.max(0, (event.clientY - box.top) / box.height)),
        });
      }}
    >
      {(path.length > 0 || trail) && (
        <svg
          className="ball-path"
          width={rect.width}
          height={rect.height}
          viewBox={`0 0 ${rect.width} ${rect.height}`}
          aria-hidden="true"
        >
          {trail?.runs.map((run) => (
            <polyline
              className="ball-proposal-path"
              key={run[0]?.frame}
              points={run.map(({ point }) => `${px(point).x},${px(point).y}`).join(" ")}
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
                <circle
                  className={p.keyframe ? "keyframe" : "filled"}
                  cx={x}
                  cy={y}
                  r={p.keyframe ? 2.5 : 2}
                />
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
                className="ball-suspect-marker"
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
      {proposal && (
        <span className="ball-proposal" style={at(proposal.point)} title="Ball model proposal" />
      )}
      {label?.point && (
        <span
          className={`ball-marker ${filled ? "filled" : label.state}`}
          style={at(label.point)}
          title={`${labelText(label)}${filled ? " (filled)" : ""}`}
        />
      )}
      {label?.state === "absent" && <output className="ball-absent">NO BALL</output>}
      {suspect && <div className="ball-suspect">Suspect Frame</div>}
    </div>
  );
}
