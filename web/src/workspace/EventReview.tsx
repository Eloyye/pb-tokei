import { useEffect } from "react";
import type { BallMark, CameraView, MatchDetail } from "../api/client";
import { type LabelClip, type Labelling, markCounts } from "../lib/ballLabels";
import { nextUnchecked } from "../lib/eventReview";
import { formatTimecode } from "../lib/frames";
import { VIEW_LABELS } from "../lib/segments";

// Greater Zion event baseline, #347.
const EVENT_TARGETS = {
  contact: { title: "Contacts", goal: 300 },
  bounce: { title: "First bounces", goal: 200 },
} as const;

function Coverage({
  labelling,
  viewOf,
  showTargets,
}: {
  labelling: Labelling;
  viewOf: (clip: LabelClip) => CameraView | undefined;
  showTargets: boolean;
}) {
  const totals = { main: { contact: 0, bounce: 0 }, sideline: { contact: 0, bounce: 0 } };
  for (const c of labelling.clips) {
    if (!c.eventsChecked) continue;
    const view = viewOf(c);
    if (!view) continue;
    const counts = markCounts(labelling, c);
    totals[view].contact += counts.contact;
    totals[view].bounce += counts.bounce;
  }
  return (
    <>
      {(["contact", "bounce"] as const).map((mark) => {
        const total = totals.main[mark] + totals.sideline[mark];
        const { goal, title } = EVENT_TARGETS[mark];
        return (
          <div key={mark} className={mark}>
            <div className="event-row">
              {title}
              <span className="mono">
                {total}
                {showTargets && <span> / {goal}</span>}
              </span>
            </div>
            {showTargets && <progress aria-label={title} value={total} max={goal} />}
          </div>
        );
      })}
      <table>
        <thead>
          <tr>
            <th>Camera view</th>
            <th>Contacts</th>
            <th>Bounces</th>
          </tr>
        </thead>
        <tbody>
          {(["main", "sideline"] as const).map((view) => (
            <tr key={view}>
              <td>{VIEW_LABELS[view]}</td>
              <td>{totals[view].contact}</td>
              <td>{totals[view].bounce}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

function revealInQueue(button: HTMLButtonElement | null) {
  const queue = button?.parentElement;
  if (!button || !queue) return;
  const top = button.getBoundingClientRect().top - queue.getBoundingClientRect().top;
  if (top < 0) queue.scrollTop += top;
  else if (top + button.offsetHeight > queue.clientHeight)
    queue.scrollTop += top + button.offsetHeight - queue.clientHeight;
}

export function EventReview({
  labelling,
  clip,
  viewOf,
  match,
  otherMatches,
  isTest,
  frame,
  storageKey,
  onChoose,
  onMark,
  onCheck,
  onAdd,
  held,
}: {
  labelling: Labelling;
  clip: LabelClip | undefined;
  viewOf: (clip: LabelClip) => CameraView | undefined;
  match: MatchDetail;
  /** How many other Matches share this video, and so this queue. */
  otherMatches: number;
  isTest: boolean;
  frame: number;
  storageKey: string;
  onChoose: (c: LabelClip) => void;
  onMark: (m: BallMark) => void;
  onCheck: () => void;
  onAdd: (() => void) | undefined;
  held: BallMark | null;
}) {
  useEffect(() => {
    if (clip && !clip.eventsChecked) {
      try {
        localStorage.setItem(storageKey, String(frame));
      } catch {
        /* Review also works with storage disabled. */
      }
    }
  }, [clip, frame, storageKey]);
  const { clips, labels } = labelling;
  const counts = clip && markCounts(labelling, clip);
  const view = clip && viewOf(clip);
  const label = labels.get(frame);
  const next = nextUnchecked(clips, clip);
  const position =
    label?.state === "occluded"
      ? "Occluded"
      : label?.state === "absent"
        ? "Absent"
        : label?.source === "interpolated"
          ? "Filled position"
          : label?.source === "bulk_accepted"
            ? "Bulk accepted"
            : label
              ? "Visible Keyframe"
              : "No ball position";
  return (
    <div className="panel-body ball-label-panel event-review">
      <section>
        <div className="event-row">
          <h3>
            {clip
              ? `Clip ${clips.indexOf(clip) + 1}${view ? " · " + VIEW_LABELS[view] : ""}`
              : "Choose or add a clip"}
          </h3>
          {clip?.eventsOnly && <span>Events only</span>}
        </div>
        {clip && counts && (
          <>
            <div className="event-row">
              {counts.contact} contact{counts.contact === 1 ? "" : "s"}　{counts.bounce} bounce
              {counts.bounce === 1 ? "" : "s"}
              <span>{clip.eventsChecked ? "✓ Checked" : "Unchecked"}</span>
            </div>
            <div className="event-row">
              {position}
              <span>
                {label?.mark
                  ? `${label.mark === "contact" ? "Contact" : "Bounce"} · ${label.state === "occluded" ? "Inferred" : "Observed"}`
                  : "No mark"}
              </span>
            </div>
          </>
        )}
        <div className="event-buttons">
          {(["contact", "bounce"] as const).map((mark) => (
            <button
              key={mark}
              type="button"
              className={`button ${mark}`}
              disabled={!clip}
              aria-pressed={(held ?? label?.mark) === mark}
              onClick={() => onMark(mark)}
            >
              {mark === "contact" ? (
                <>
                  <kbd>C</kbd> Contact
                </>
              ) : (
                <>
                  <kbd>B</kbd> Bounce
                </>
              )}
            </button>
          ))}
        </div>
        <p className="ball-hint">
          Hold <kbd>C</kbd> or <kbd>B</kbd> and click to place the ball.
          <br />
          Press <kbd>⇧C</kbd> or <kbd>⇧B</kbd> for a hidden event.
        </p>
        <button
          className="button primary"
          type="button"
          disabled={!clip || (clip.eventsChecked && !next)}
          onClick={onCheck}
        >
          {clip?.eventsChecked
            ? next
              ? "Next unchecked"
              : "Review complete"
            : next || (clip?.eventsOnly && onAdd)
              ? "Checked & next"
              : "Mark checked"}{" "}
          <kbd>E</kbd>
        </button>
      </section>
      <section>
        <div className="event-row">
          <h3>{match.tournament}</h3>
          <span>Checked clips</span>
        </div>
        <Coverage labelling={labelling} viewOf={viewOf} showTargets={isTest} />
      </section>
      <section>
        <div className="event-row">
          <h3>Review queue</h3>
          <span>
            {clips.filter((c) => c.eventsChecked).length} / {clips.length} checked
          </span>
        </div>
        {otherMatches > 0 && (
          <p className="ball-hint">Same queue in all {otherMatches + 1} Matches on this video</p>
        )}
        <button type="button" className="button" disabled={!onAdd} onClick={onAdd}>
          {onAdd ? "Add events-only clip" : "No uncovered footage"}
        </button>
        <div className="event-queue">
          {clips.map((c, index) => {
            const camera = viewOf(c);
            return (
              <button
                type="button"
                key={c.start_frame}
                ref={c === clip ? revealInQueue : null}
                aria-current={c === clip}
                onClick={() => onChoose(c)}
              >
                <span>{c.eventsChecked ? "✓" : index + 1}</span>
                {camera ? VIEW_LABELS[camera] : "Unknown view"}
                <small>{c.eventsOnly ? "Events only" : "Ball labels"}</small>
                <span className="mono">{formatTimecode(c.start_frame)}</span>
              </button>
            );
          })}
        </div>
      </section>
    </div>
  );
}
