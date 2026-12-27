import type { BallFlightEventOut, BallFlightFrameOut, BallFlightsOut } from "../api/client";

/**
 * What the Court draws of the ball on one frame. Everything here depends on the frame alone, never
 * on a clock, so the drawing is the same whether the video plays, is paused, steps or is scrubbed.
 */

export const COURT_TRAIL_FRAMES = 30;
const CONTACT_FRAMES = 26;
const RIPPLE_FRAMES = 22;
/** A bounce's ring stays at full strength this long, then fades out by `BOUNCE_FRAMES`. */
const BOUNCE_HOLD_FRAMES = 20;
const BOUNCE_FRAMES = 90;

/** Likely error, in feet, above which the ball gets an error circle, is faded, and is hidden. */
const UNSURE_FT = 0.8;
const FAINT_FT = 1.5;
const HIDDEN_FT = 6;
/** A longer stretch without the ball ends a Shot's path: what follows may be another Rally. */
const LOST_FRAMES = 30;

/** One Play Segment's Flights, without the frames and events too unsure to draw. */
export interface BallFlights {
  startFrame: number;
  endFrame: number;
  byFrame: ReadonlyMap<number, BallFlightFrameOut>;
  events: readonly BallFlightEventOut[];
}

/** The ball between two consecutive frames. A missing frame leaves a gap. */
export interface BallStep {
  from: BallFlightFrameOut;
  to: BallFlightFrameOut;
  opacity: number;
}

export interface BallNow {
  at: BallFlightFrameOut;
  certainty: "sure" | "unsure" | "faint";
}

/** An expanding, fading ring. */
export interface BallRing {
  radius: number;
  width: number;
  opacity: number;
}

export type BallMark =
  | {
      kind: "contact";
      event: BallFlightEventOut;
      burst: { radius: number; opacity: number };
      /** The ring around the hitter's Player dot. */
      hitter: { playerId: string; ring: BallRing } | null;
    }
  | { kind: "bounce"; event: BallFlightEventOut; ripple: BallRing | null; opacity: number };

export interface CourtBall {
  path: readonly BallStep[];
  marks: readonly BallMark[];
  ball: BallNow | null;
}

/**
 * A Shot's Flights, from its contact to the next one, or to where the ball is lost. They don't
 * depend on the playhead.
 */
export interface ShotFlights {
  startFrame: number;
  endFrame: number;
  path: readonly BallStep[];
  marks: readonly BallMark[];
}

export function indexBallFlights(flights: BallFlightsOut): BallFlights {
  return {
    startFrame: flights.start_frame,
    endFrame: flights.end_frame,
    byFrame: new Map(
      flights.frames
        .filter((point) => point.error_ft <= HIDDEN_FT)
        .map((point) => [point.frame, point]),
    ),
    events: flights.events.filter((event) => event.error_ft <= HIDDEN_FT),
  };
}

/** The ball at the playhead with its fading trail, and the contacts and bounces just before it. */
export function liveBall(flights: BallFlights, frame: number): CourtBall {
  return {
    path: ballPath(flights, frame - COURT_TRAIL_FRAMES, frame, (at) =>
      clamp(1 - (frame - at) / (COURT_TRAIL_FRAMES + 1), 0.1, 1),
    ),
    marks: flights.events.flatMap((event) => liveMark(event, frame - event.frame) ?? []),
    ball: ballAt(flights, frame),
  };
}

/** A Shot's Flights from its Contact Frame, or null when none was fitted. */
export function shotFlights(flights: BallFlights, contactFrame: number): ShotFlights | null {
  if (contactFrame < flights.startFrame || contactFrame > flights.endFrame) return null;
  const nextContact = flights.events
    .filter((event) => event.kind === "contact" && event.frame > contactFrame)
    .reduce((first, event) => Math.min(first, event.frame), flights.endFrame);
  const endFrame = lastSeen(flights, contactFrame, nextContact);
  const path = ballPath(flights, contactFrame, endFrame, () => 0.85);
  if (path.length === 0) return null;
  return {
    startFrame: contactFrame,
    endFrame,
    path,
    marks: flights.events
      .filter((event) => event.frame >= contactFrame && event.frame <= endFrame)
      .map(steadyMark),
  };
}

/** The last frame with the ball, up to `end` or to where the ball is lost. */
function lastSeen(flights: BallFlights, start: number, end: number): number {
  let seen = start;
  for (let frame = start; frame <= end && frame - seen <= LOST_FRAMES; frame++) {
    if (flights.byFrame.has(frame)) seen = frame;
  }
  return seen;
}

/** A selected Shot's Flights, with the ball while the playhead is on them. */
export function shotBall(flights: BallFlights, shot: ShotFlights, frame: number): CourtBall {
  const { path, marks } = shot;
  const inRange = frame >= shot.startFrame && frame <= shot.endFrame;
  return { path, marks, ball: inRange ? ballAt(flights, frame) : null };
}

function ballAt(flights: BallFlights, frame: number): BallNow | null {
  const at = flights.byFrame.get(frame);
  if (!at) return null;
  const certainty = at.error_ft > FAINT_FT ? "faint" : at.error_ft > UNSURE_FT ? "unsure" : "sure";
  return { at, certainty };
}

function ballPath(
  flights: BallFlights,
  start: number,
  end: number,
  opacityAt: (frame: number) => number,
): BallStep[] {
  const steps: BallStep[] = [];
  let from = flights.byFrame.get(start);
  for (let frame = start + 1; frame <= end; frame++) {
    const to = flights.byFrame.get(frame);
    if (from && to) {
      steps.push({ from, to, opacity: opacityAt(frame) * (to.error_ft > FAINT_FT ? 0.45 : 1) });
    }
    from = to;
  }
  return steps;
}

function steadyMark(event: BallFlightEventOut): BallMark {
  return event.kind === "contact"
    ? { kind: "contact", event, burst: { radius: 5, opacity: 1 }, hitter: null }
    : { kind: "bounce", event, ripple: null, opacity: 1 };
}

/** The event's mark `age` frames after it, or null before it and once it has faded. */
function liveMark(event: BallFlightEventOut, age: number): BallMark | null {
  if (age < 0) return null;
  if (event.kind === "contact") {
    if (age >= CONTACT_FRAMES) return null;
    const progress = age / CONTACT_FRAMES;
    const opacity = 1 - progress;
    return {
      kind: "contact",
      event,
      burst: { radius: 5 + 9 * Math.sqrt(progress), opacity },
      hitter:
        event.hitter_id === null
          ? null
          : {
              playerId: event.hitter_id,
              ring: { radius: 13 + 7 * progress, width: 3.5 * opacity + 0.5, opacity },
            },
    };
  }
  if (age >= BOUNCE_FRAMES) return null;
  const progress = age / RIPPLE_FRAMES;
  return {
    kind: "bounce",
    event,
    ripple:
      progress < 1
        ? {
            radius: 4 + 18 * Math.sqrt(progress),
            width: 3 * (1 - progress) + 0.4,
            opacity: 1 - progress,
          }
        : null,
    opacity: clamp(1 - (age - BOUNCE_HOLD_FRAMES) / (BOUNCE_FRAMES - BOUNCE_HOLD_FRAMES), 0, 1),
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
