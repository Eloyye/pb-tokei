import { useQuery } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  type BallLabelSegment,
  type BallMark,
  type EventLabel,
  type EventRange,
  type MatchDetail,
  getEventRanges,
  isRetryable,
  replaceEventRanges,
} from "../api/client";
import { commit, redo, startHistory, undo } from "../lib/history";
import { historyKeyAction, isTextEntry } from "../lib/keymap";
import { createSaveQueue, type SaveQueue, type SaveStatus } from "../lib/saveQueue";
import { VIEW_TAGS } from "../lib/segments";
import { reportSaveStatus } from "../lib/unsavedChanges";
import { CourtDiagram } from "./CourtDiagram";
import { Panel, PanelTitle } from "./Panel";

export function LabelTabs({
  events,
  disabled,
  onSwitch,
}: {
  events: boolean;
  disabled: boolean;
  onSwitch: () => void;
}) {
  return (
    <>
      {["Positions", "Events"].map((label, i) => {
        const active = events === (i === 1);
        return (
          <button
            key={label}
            className={active ? "panel-tab active" : "panel-tab"}
            aria-pressed={active}
            disabled={disabled && !active}
            onClick={active ? undefined : onSwitch}
          >
            {label}
          </button>
        );
      })}
    </>
  );
}

interface Props {
  match: MatchDetail;
  frame: number;
  segments: BallLabelSegment[];
  seek: (frame: number) => void;
  onPositions: () => void;
}

export function BallEvents(props: Props) {
  const query = useQuery({
    queryKey: ["event-ranges", props.match.id],
    queryFn: ({ signal }) => getEventRanges(props.match.id, signal),
    gcTime: 0,
    staleTime: Infinity,
  });
  if (!query.data)
    return (
      <Panel
        id="labels"
        focused={false}
        className="area-side"
        tabs={<LabelTabs events disabled={false} onSwitch={props.onPositions} />}
      >
        <p className="notice">{query.error?.message ?? "Loading event ranges…"}</p>
      </Panel>
    );
  return <EventEditor {...props} initial={query.data} />;
}

function useEventSync(matchId: string, initial: EventRange[]) {
  const [status, setStatus] = useState<SaveStatus>({ state: "saved" });
  const [accepted, setAccepted] = useState(initial);
  const queue = useRef<SaveQueue<EventRange[]> | null>(null);
  useEffect(() => {
    let lastAcknowledged = initial;
    const saves = createSaveQueue<EventRange[]>(
      async (after) => {
        lastAcknowledged = await replaceEventRanges(matchId, lastAcknowledged, after);
        setAccepted(after);
      },
      {
        retryable: isRetryable,
        onStatus: (next) => {
          setStatus(next);
          reportSaveStatus(saves, next);
        },
      },
    );
    queue.current = saves;
    return () => {
      saves.close();
      void saves.settled().then(() => reportSaveStatus(saves, null));
    };
  }, [matchId, initial]);
  return { status, accepted, save: (next: EventRange[]) => queue.current?.push(next) };
}

type Bounds = Pick<EventRange, "start_frame" | "end_frame">;
function contains(range: Bounds, frame: number) {
  return range.start_frame <= frame && frame <= range.end_frame;
}

function invalidRange(next: Bounds, others: EventRange[], segments: BallLabelSegment[]) {
  if (next.end_frame < next.start_frame) return "End must be at or after start.";
  if (!segments.some((s) => contains(s, next.start_frame) && contains(s, next.end_frame)))
    return "Keep both ends in one Play Segment.";
  if (others.some((r) => next.start_frame <= r.end_frame && next.end_frame >= r.start_frame))
    return "This overlaps an existing range.";
  return null;
}

function reopenRestoredRanges(current: EventRange[], restored: EventRange[]) {
  return restored.map((range) =>
    range.reviewed && !current.includes(range) ? { ...range, reviewed: false } : range,
  );
}

function countLabel(count: number, noun: string) {
  return count + " " + noun + (count === 1 ? "" : "s");
}

function EventEditor({
  match,
  segments,
  initial,
  frame,
  seek,
  onPositions,
}: Props & { initial: EventRange[] }) {
  const { status, accepted, save } = useEventSync(match.id, initial);
  const [history, setHistory] = useState(() => startHistory(initial));
  const [start, setStart] = useState<number | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [index, setIndex] = useState(-1);
  const [message, setMessage] = useState("");
  const ranges =
    status.state === "refused" ? reopenRestoredRanges(accepted, history.present) : history.present;
  const range = ranges.find((r) => r.start_frame === selected);
  const event = range?.events[index];
  const segment = segments.find((s) => contains(s, frame));
  const reviewed = ranges.filter((r) => r.reviewed && accepted.includes(r));
  const labels = reviewed.flatMap((r) => r.events);
  const contacts = labels.filter((e) => e.kind === "contact").length;

  function select(r: EventRange | undefined, i = -1) {
    setSelected(r?.start_frame ?? null);
    setIndex(i);
    setStart(null);
    setMessage("");
  }

  function change(previous: EventRange | undefined, next: EventRange | undefined, i = -1) {
    const updated = ranges.filter((r) => r !== previous);
    if (next) {
      const error = invalidRange(next, updated, segments);
      if (error) return setMessage(error);
      if (next.events.some((e) => e.frame !== null && !contains(next, e.frame)))
        return setMessage("Move or remove events outside the new bounds first.");
      updated.push(next);
      updated.sort((a, b) => a.start_frame - b.start_frame);
    }
    setHistory(commit(history, updated));
    save(updated);
    select(next, i);
    if (!previous && next) seek(next.start_frame);
  }

  function step(action: "undo" | "redo") {
    const next = action === "undo" ? undo(history) : redo(history);
    if (next === history) return;
    const present = reopenRestoredRanges(ranges, next.present);
    setHistory({ ...next, present });
    save(present);
    select(present.find((r) => !ranges.includes(r)) ?? present.find((r) => contains(r, frame)));
  }

  function markStart() {
    if (!segment) return setMessage("Choose a Play Segment first.");
    select(undefined);
    setStart(frame);
  }
  function markEnd() {
    if (start === null) return setMessage("Set a range start with ⇧I first.");
    if (!segment) return setMessage("Choose an end in the same Play Segment.");
    change(undefined, {
      start_frame: start,
      end_frame: frame,
      camera_view: segment.camera_view,
      reviewed: false,
      events: [],
    });
  }
  function add(kind: BallMark) {
    const target = ranges.find((r) => contains(r, frame));
    if (!target || start !== null)
      return setMessage("Set both range ends around this frame first.");
    const existing = target.events.findIndex((e) => e.frame === frame && e.kind === kind);
    if (existing >= 0) return select(target, existing);
    const label: EventLabel = {
      kind,
      frame,
      certainty: "observed",
      hitter_id: null,
      landing: null,
      landing_certainty: "unknown",
    };
    change(
      target,
      { ...target, reviewed: false, events: [...target.events, label] },
      target.events.length,
    );
  }
  function edit(patch: Partial<EventLabel> | null) {
    if (!range || !event) return;
    const events = range.events.slice();
    if (patch) {
      const updated = { ...event, ...patch };
      if (updated.frame !== null && !contains(range, updated.frame))
        return setMessage("Move the playhead inside the range first.");
      if (
        updated.frame !== null &&
        events.some((e, i) => i !== index && e.kind === updated.kind && e.frame === updated.frame)
      )
        return setMessage("That event already exists on this frame.");
      if (
        Object.keys(patch).every(
          (key) => event[key as keyof EventLabel] === updated[key as keyof EventLabel],
        )
      )
        return;
      events[index] = updated;
    } else events.splice(index, 1);
    change(range, { ...range, reviewed: false, events }, patch ? index : -1);
  }
  function timing(certainty: EventLabel["certainty"]) {
    edit({ certainty, frame: certainty === "unknown" ? null : (event?.frame ?? frame) });
  }

  const keydown = useEffectEvent((e: KeyboardEvent) => {
    if (e.defaultPrevented || isTextEntry(e.target)) return;
    const action = historyKeyAction(e);
    if (action) {
      e.preventDefault();
      if (!e.repeat) step(action);
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
    const key = e.key.toLowerCase();
    if (e.shiftKey) {
      if (key === "i") markStart();
      if (key === "o") markEnd();
      return;
    }
    if (key === "escape") select(undefined);
    if (key === "c" || key === "b") add(key === "c" ? "contact" : "bounce");
    if (!event) return;
    if (key === "backspace") {
      e.preventDefault();
      edit(null);
    }
    if (key === "i") timing("inferred");
    if (key === "u") timing("unknown");
    const hitter = match.players[Number(key) - 1];
    if (hitter && event.kind === "contact") edit({ hitter_id: hitter.id });
  });
  useEffect(() => {
    const handler = (e: KeyboardEvent) => keydown(e);
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  return (
    <>
      <Panel
        id="labels"
        className="area-side"
        focused={false}
        tabs={<LabelTabs events disabled={status.state !== "saved"} onSwitch={onPositions} />}
        tools={
          <span className={"save-state " + status.state}>
            {status.state === "saved" ? "Saved" : status.state}
          </span>
        }
      >
        <div className="panel-body ball-label-panel event-controls">
          {"error" in status && (
            <p role="alert" className="error">
              {status.error}
            </p>
          )}
          {message && (
            <p role="alert" className="ball-pending">
              {message}
            </p>
          )}
          <section>
            <h3>New range · frame {frame}</h3>
            {segment && (
              <input
                aria-label="Seek in Play Segment"
                type="range"
                min={segment.start_frame}
                max={segment.end_frame}
                value={frame}
                onChange={(e) => seek(Number(e.currentTarget.value))}
              />
            )}

            <div className="event-actions">
              <button className="button" onClick={markStart}>
                Start ⇧I
              </button>
              <button className="button" disabled={start === null} onClick={markEnd}>
                End ⇧O
              </button>
              {start !== null && (
                <button className="button" onClick={() => select(undefined)}>
                  Cancel
                </button>
              )}
              <button
                className="button"
                disabled={!history.past.length}
                onClick={() => step("undo")}
              >
                Undo
              </button>
            </div>
            {start !== null && (
              <p className="ball-pending">Started at {start} · seek to the last frame.</p>
            )}
            {!range && start === null && (
              <p className="ball-hint">
                Set both ends in one Play Segment, or select a saved range below.
              </p>
            )}
          </section>
          {range && (
            <section>
              <h3>
                {range.start_frame}–{range.end_frame} ·{" "}
                {reviewed.includes(range) ? "Reviewed" : "Draft"}
              </h3>
              <div className="event-actions">
                <button
                  className="button"
                  disabled={range.start_frame === frame}
                  onClick={() => change(range, { ...range, start_frame: frame, reviewed: false })}
                >
                  Set start here
                </button>
                <button
                  className="button"
                  disabled={range.end_frame === frame}
                  onClick={() => change(range, { ...range, end_frame: frame, reviewed: false })}
                >
                  Set end here
                </button>
                <button className="button" onClick={() => change(range, undefined)}>
                  Delete range
                </button>
              </div>
              <p className="ball-hint">
                Check every contact and first bounce, including serves. Review even if there are no
                events.
              </p>
              <button
                className="button"
                disabled={status.state !== "saved"}
                onClick={() => change(range, { ...range, reviewed: !range.reviewed }, index)}
              >
                {reviewed.includes(range) ? "Reopen draft" : "Mark reviewed"}
              </button>
            </section>
          )}
          <section>
            <div className="event-actions">
              <button className="button" onClick={() => add("contact")}>
                Contact C
              </button>
              <button className="button" onClick={() => add("bounce")}>
                Bounce B
              </button>
            </div>
            {event && (
              <>
                <h3>
                  {event.kind === "contact" ? "Contact" : "Bounce"} ·{" "}
                  {event.frame === null ? "Unknown time" : "frame " + event.frame}
                </h3>
                <fieldset className="event-actions" aria-label="Timing certainty">
                  <button
                    className="button"
                    aria-pressed={event.certainty === "observed"}
                    onClick={() => timing("observed")}
                  >
                    Observed
                  </button>
                  <button
                    className="button"
                    aria-pressed={event.certainty === "inferred"}
                    onClick={() => timing("inferred")}
                  >
                    Inferred I
                  </button>
                  <button
                    className="button"
                    aria-pressed={event.certainty === "unknown"}
                    onClick={() => timing("unknown")}
                  >
                    Unknown U
                  </button>
                </fieldset>
                <p className="ball-hint">
                  Hidden within ±2 frames? Infer the time. Otherwise use Unknown to clear it.
                </p>
                <div className="event-actions">
                  <button
                    className="button"
                    onClick={() =>
                      edit({
                        frame,
                        certainty: event.certainty === "unknown" ? "observed" : event.certainty,
                      })
                    }
                  >
                    Use playhead
                  </button>
                  <button className="button" onClick={() => edit(null)}>
                    Delete event ⌫
                  </button>
                </div>
              </>
            )}
          </section>
          {event?.kind === "contact" && (
            <section>
              <h3>Hitter</h3>
              <div className="event-actions">
                {match.players.map((p, i) => (
                  <button
                    key={p.id}
                    className="button"
                    aria-pressed={event.hitter_id === p.id}
                    onClick={() => edit({ hitter_id: p.id })}
                  >
                    {i + 1} · {p.name}
                  </button>
                ))}
                <button
                  className="button"
                  aria-pressed={event.hitter_id === null}
                  onClick={() => edit({ hitter_id: null })}
                >
                  Unknown hitter
                </button>
              </div>
            </section>
          )}
          {event?.kind === "bounce" && (
            <section>
              <h3>
                Landing ·{" "}
                {event.landing
                  ? event.landing.x.toFixed(1) + ", " + event.landing.y.toFixed(1) + " ft"
                  : "click the court"}
              </h3>
              <fieldset className="event-actions" aria-label="Landing certainty">
                {(["observed", "inferred", "unknown"] as const).map((c) => (
                  <button
                    key={c}
                    className="button"
                    disabled={!event.landing && c !== "unknown"}
                    aria-pressed={event.landing_certainty === c}
                    onClick={() =>
                      edit({
                        landing_certainty: c,
                        landing: c === "unknown" ? null : event.landing,
                      })
                    }
                  >
                    {c}
                  </button>
                ))}
              </fieldset>
              <CourtDiagram
                nearTeam="Near"
                farTeam="Far"
                landing={event.landing && { ...event.landing, team: null, from: null }}
                onClickCourt={(landing) =>
                  edit({
                    landing,
                    landing_certainty:
                      event.landing_certainty === "unknown" ? "observed" : event.landing_certainty,
                  })
                }
              />
            </section>
          )}
        </div>
      </Panel>
      <Panel
        id="timeline"
        focused={false}
        className="area-timeline"
        tabs={<PanelTitle>Event ranges</PanelTitle>}
        tools={
          <span>
            {reviewed.length}/{ranges.length} reviewed · {countLabel(contacts, "contact")} ·{" "}
            {countLabel(labels.length - contacts, "bounce")} ·{" "}
            {labels.filter((e) => e.frame === null).length} untimed
          </span>
        }
      >
        <div className="event-browser panel-body">
          <section>
            <h3>Play Segments</h3>
            {segments.length === 0 && (
              <p className="ball-empty">No Play Segments. Set one in Calibrate first.</p>
            )}
            <ul className="ball-list">
              {segments.map((s) => (
                <li key={s.start_frame} className={segment === s ? "current" : ""}>
                  <button
                    className="ball-seek"
                    onClick={() => {
                      select(undefined);
                      seek(s.start_frame);
                    }}
                  >
                    {VIEW_TAGS[s.camera_view]} · {s.start_frame}–{s.end_frame}
                  </button>
                </li>
              ))}
            </ul>
          </section>
          <section>
            <h3>Saved ranges</h3>
            {!ranges.length && <p className="ball-empty">Set a start and end with ⇧I and ⇧O.</p>}
            <ul className="ball-list">
              {ranges.map((r) => (
                <li key={r.start_frame} className={r === range ? "current" : ""}>
                  <button
                    className="ball-seek"
                    onClick={() => {
                      select(r);
                      seek(r.start_frame);
                    }}
                  >
                    {VIEW_TAGS[r.camera_view]} · {r.start_frame}–{r.end_frame}{" "}
                    <span className={reviewed.includes(r) ? "ball-finished" : "ball-untracked"}>
                      {reviewed.includes(r) ? "Reviewed" : "Draft"}
                    </span>{" "}
                    {countLabel(r.events.length, "event")}
                  </button>
                </li>
              ))}
            </ul>
          </section>
          <section>
            <h3>Events in selection</h3>
            {!range?.events.length && (
              <p className="ball-empty">
                {range ? "No events yet." : "Select a range to inspect its events."}
              </p>
            )}
            <ul className="ball-list">
              {range?.events.map((e, i) => (
                <li key={i} className={i === index ? "current" : ""}>
                  <button
                    className="ball-seek"
                    onClick={() => {
                      select(range, i);
                      if (e.frame !== null) seek(e.frame);
                    }}
                  >
                    {e.frame ?? "—"} · {e.kind} · {e.certainty}{" "}
                    {e.kind === "contact"
                      ? (match.players.find((p) => p.id === e.hitter_id)?.name ?? "Unknown hitter")
                      : "landing " + e.landing_certainty}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        </div>
      </Panel>
    </>
  );
}
