import { useEffect } from "react";
import type { BallMark, CameraView, MatchDetail } from "../api/client";
import { type ClipRange, type LabelClip, type Labelling, markCounts } from "../lib/ballLabels";
import { FPS, formatTimecode } from "../lib/frames";
import { VIEW_LABELS } from "../lib/segments";

export function nextFootage(
  segments: readonly ClipRange[],
  clips: readonly ClipRange[],
): ClipRange | undefined {
  for (const segment of segments) {
    let start = segment.start_frame;
    let end = segment.end_frame;
    for (const clip of clips) {
      if (clip.start_frame > start) {
        end = Math.min(end, clip.start_frame - 1);
        break;
      }
      start = Math.max(start, clip.end_frame + 1);
    }
    if (start <= end) return { start_frame: start, end_frame: Math.min(end, start + 10 * FPS - 1) };
  }
}

export function nextUnchecked(clips: readonly LabelClip[], current?: LabelClip) {
  return (
    clips.find((c) => !c.eventsChecked && (!current || c.start_frame > current.start_frame)) ??
    clips.find((c) => !c.eventsChecked && c !== current)
  );
}

export function resumeFrame(key: string) {
  try {
    const saved = localStorage.getItem(key);
    return saved === null ? null : Number(saved);
  } catch {
    return null;
  }
}

function Coverage({
  labelling,
  viewOf,
  targets,
}: {
  labelling: Labelling;
  viewOf: (clip: LabelClip) => CameraView | undefined;
  targets: boolean;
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
        const goal = mark === "contact" ? 300 : 200;
        const title = mark === "contact" ? "Contacts" : "First bounces";
        return (
          <div key={mark} className={mark}>
            <div className="event-row">
              {title}
              <span className="mono">
                {total}
                {targets && <span> / {goal}</span>}
              </span>
            </div>
            {targets && <progress aria-label={title} value={total} max={goal} />}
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
        <Coverage labelling={labelling} viewOf={viewOf} targets={isTest} />
      </section>
      <section>
        <div className="event-row">
          <h3>Review queue</h3>
          <span>
            {clips.filter((c) => c.eventsChecked).length} / {clips.length} checked
          </span>
        </div>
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
