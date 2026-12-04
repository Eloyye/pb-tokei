import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type PointerEvent,
  type RefObject,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import {
  addLabelClip,
  type BallLabelSegment,
  type BallProposal,
  type ComputeBackend,
  deleteLabelClip,
  getBallLabels,
  getBallProposals,
  getPlayerTracking,
  isRetryable,
  type LabelPoint,
  type MatchDetail,
  matchVideoUrl,
  type PlaySegment,
  putBallLabels,
  trackPlayers,
  type TrackingSpanOut,
} from "../api/client";
import {
  accept,
  addClip,
  advance,
  clearLabel,
  clipAt,
  clipFrames,
  deleteClip,
  type FrameLabel,
  fromServer,
  type Labelling,
  labelledCount,
  markAbsent,
  markOccluded,
  nextUnlabelled,
  placePoint,
  syncPlan,
} from "../lib/ballLabels";
import { commit, type History, redo, startHistory, undo } from "../lib/history";
import { historyKeyAction, isTextEntry, keyAction } from "../lib/keymap";
import { CLOUD_PHASE_LABELS } from "../lib/players";
import { createSaveQueue, type SaveQueue, type SaveStatus } from "../lib/saveQueue";
import { useSettings } from "../lib/settings";
import { reportSaveStatus } from "../lib/unsavedChanges";
import { usePlayer } from "../player/usePlayer";
import { useOpenSettings } from "../shell/settings";
import { CloudTrackConfirmDialog, type CloudTrackTarget } from "./CloudTrackConfirmDialog";
import { Monitor } from "./Monitor";
import { Panel, PanelTitle } from "./Panel";
import { ON_BACKEND, untracked } from "./TrackingSpanList";
import { usePictureRect } from "./usePictureRect";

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

const KEYS: [string, string][] = [
  ["⇧I / ⇧O", "Clip start / end at the playhead"],
  ["A", "Accept what's shown, next frame"],
  ["Click", "Place the ball here (visible)"],
  ["O", "Occluded (keeps the point as an estimate), next"],
  ["X", "Absent, next"],
  ["Backspace", "Clear this frame's label"],
  ["N", "Next unlabelled frame in the clip"],
  ["← / →", "One frame back / forward"],
  ["⌘Z / ⇧⌘Z", "Undo / redo"],
];

const START_HINT = "Mark a Label Clip on a Main View Play Segment: ⇧I at its start, ⇧O at its end";
const UNTRACKED_HINT =
  "Track the ball on this Play Segment first: Track ball on its row in Main View Play Segments";
const POLL_MS = 1000;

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
    />
  );
}

/**
 * Saves each Labelling by sending the server what changed since the last one it took. The
 * baseline moves on with each request that lands, so a save cut short resumes where it stopped.
 */
function useLabelSync(
  matchId: string,
  initial: Labelling,
): [SaveStatus, (next: Labelling) => void] {
  const [status, setStatus] = useState<SaveStatus>({ state: "saved" });
  const initialRef = useRef(initial);
  const queueRef = useRef<SaveQueue<Labelling> | null>(null);
  useEffect(() => {
    let cancelled = false;
    const owner = {};
    let saved = initialRef.current;
    const queue = createSaveQueue<Labelling>(
      async (next) => {
        const plan = syncPlan(saved, next);
        for (const start of plan.deleteClips) {
          await deleteLabelClip(matchId, start);
          saved = deleteClip(saved, start);
        }
        for (const clip of plan.addClips) {
          await addLabelClip(matchId, clip);
          const added = addClip(saved, clip);
          if (typeof added !== "string") saved = added;
        }
        if (plan.frames.length > 0) await putBallLabels(matchId, plan.frames);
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
  }, [matchId]);
  return [status, (next) => queueRef.current?.push(next)];
}

function BallLabeller({
  match,
  segments,
  initial,
}: {
  match: MatchDetail;
  segments: BallLabelSegment[];
  initial: Labelling;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [state, controls] = usePlayer(videoRef, match.video_frames);
  const { frame, speed } = state;
  const [history, setHistory] = useState<History<Labelling>>(() => startHistory(initial));
  const [saveStatus, save] = useLabelSync(match.id, initial);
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
    ballTracking.spans?.find(
      (span) => span.start_frame === s.start_frame && span.end_frame === s.end_frame,
    );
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

  const clip = clipAt(labelling, frame);
  const proposals = useQuery({
    queryKey: ["ball-proposals", match.id, clip?.start_frame, clip?.end_frame],
    queryFn: clip
      ? ({ signal }) => getBallProposals(match.id, clip.start_frame, clip.end_frame, signal)
      : skipToken,
    staleTime: Infinity,
  });
  // Undefined while the clip's proposals load; null where the model found no ball.
  const proposal: BallProposal | null | undefined =
    clip && proposals.data
      ? (proposals.data.proposals[frame - clip.start_frame] ?? null)
      : undefined;
  const label = labelling.labels.get(frame);
  const segment = segments.find((s) => s.start_frame <= frame && frame <= s.end_frame);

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

  /** Runs a label edit on the playhead frame, or says why it can't. */
  const labelFrame = (
    change: (current: Labelling, proposal: BallProposal | null) => Labelling,
    moveOn: boolean,
  ) => {
    if (!clip) return setMessage(START_HINT);
    if (proposal === undefined) {
      return setMessage(
        proposals.isError ? proposals.error.message : "Loading the ball model's proposals…",
      );
    }
    const labelled = edit((current) => change(current, proposal)).labels.get(frame);
    setMessage(`Frame ${frame}: ${labelled ? labelText(labelled) : "unlabelled"}`);
    if (moveOn) goTo(advance(clip, frame));
  };

  const markStart = () => {
    if (!segment) return setMessage("The playhead is not on a Main View Play Segment");
    if (!ballTracked(segment)) return setMessage(UNTRACKED_HINT);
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
    if (!ballTracked(inside)) return setMessage(UNTRACKED_HINT);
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
            const next = nextUnlabelled(labelling, clip, frame);
            if (next === null) return setMessage("Every frame in this Label Clip is labelled");
            return goTo(next);
          }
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
            <BallOverlay
              videoRef={videoRef}
              proposal={clip ? (proposal ?? null) : null}
              label={label ?? null}
              onPlace={(point) => labelFrame((l, p) => placePoint(l, frame, point, p), false)}
            />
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
                <dd>{proposalText(clip !== undefined, proposal)}</dd>
                <dt>Label</dt>
                <dd>{label ? labelText(label) : clip ? "Unlabelled" : "Not in a Label Clip"}</dd>
                <dt>Source</dt>
                <dd>{label ? (label.source === "confirmed" ? "Confirmed" : "Changed") : "—"}</dd>
              </dl>
              {pendingStart !== null && (
                <p className="ball-pending">Clip start at {pendingStart}: ⇧O at its end</p>
              )}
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
                        </button>
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={`Delete Label Clip ${c.start_frame}–${c.end_frame}`}
                          title="Delete this Label Clip and its labels"
                          onClick={() => {
                            edit((current) => deleteClip(current, c.start_frame));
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
            <section aria-labelledby="ball-segments-heading">
              <h3 id="ball-segments-heading">Main View Play Segments</h3>
              {segments.length === 0 ? (
                <p className="ball-empty">None. Mark Play Segments in Calibrate.</p>
              ) : (
                <ul className="ball-list">
                  {segments.map((s) => {
                    const span = ballSpan(s);
                    const tracked = ballTracked(s);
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
                        {!tracked && (!span || untracked(span)) && (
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

function at(point: LabelPoint) {
  return { left: `${point.x * 100}%`, top: `${point.y * 100}%` };
}

function pointText(point: LabelPoint): string {
  return `${point.x.toFixed(3)}, ${point.y.toFixed(3)}`;
}

/**
 * The ball over the Monitor: the model's proposal as a hollow ring and the frame's label as a
 * solid marker coloured by state (an occluded estimate is dashed). A click places the ball.
 */
function BallOverlay({
  videoRef,
  proposal,
  label,
  onPlace,
}: {
  videoRef: RefObject<HTMLVideoElement | null>;
  proposal: BallProposal | null;
  label: FrameLabel | null;
  onPlace: (point: LabelPoint) => void;
}) {
  const rect = usePictureRect(videoRef);
  if (!rect) return null;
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
      {proposal && (
        <span className="ball-proposal" style={at(proposal.point)} title="Ball model proposal" />
      )}
      {label?.point && (
        <span
          className={`ball-marker ${label.state}`}
          style={at(label.point)}
          title={labelText(label)}
        />
      )}
      {label?.state === "absent" && <output className="ball-absent">NO BALL</output>}
    </div>
  );
}
