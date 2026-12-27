import type { Point } from "../lib/calibrations";
import type { BallMark, BallNow, BallRing, BallStep } from "../lib/courtBall";
import { COURT_UNITS_PER_FT, type courtTransform } from "../lib/courtView";

type ToSvg = ReturnType<typeof courtTransform>["toSvg"];

/** How far up the screen one foot of height lifts the ball, in SVG units. */
const LIFT_PER_FT = COURT_UNITS_PER_FT / 2;

const BURST_RAYS = Array.from({ length: 8 }, (_, i) => ({
  x: Math.cos((i * Math.PI) / 4),
  y: Math.sin((i * Math.PI) / 4),
  length: i % 2 === 0 ? 6.5 : 4,
}));

/** The ball's path: a dark line along the ground and a lifted one at its height. */
export function CourtBallPath({
  path,
  toSvg,
  zoom,
}: {
  path: readonly BallStep[];
  toSvg: ToSvg;
  zoom: number;
}) {
  const lift = LIFT_PER_FT * zoom;
  const steps = path.map(({ from, to, opacity }) => ({
    frame: to.frame,
    opacity,
    start: toSvg(from),
    end: toSvg(to),
    startLift: from.height * lift,
    endLift: to.height * lift,
  }));
  return (
    <g className="court-ball-path" pointerEvents="none">
      {steps.map(({ frame, opacity, start, end }) => (
        <line
          key={`ground-${frame}`}
          className="ground"
          x1={start.x}
          y1={start.y}
          x2={end.x}
          y2={end.y}
          opacity={opacity}
        />
      ))}
      {steps.map(({ frame, opacity, start, end, startLift, endLift }) => (
        <line
          key={`lifted-${frame}`}
          className="lifted"
          x1={start.x}
          y1={start.y - startLift}
          x2={end.x}
          y2={end.y - endLift}
          opacity={opacity}
        />
      ))}
    </g>
  );
}

/** Contacts, bounces and the ball itself. Takes no pointer events: what is below stays clickable. */
export function CourtBallMarks({
  marks,
  ball,
  dots,
  toSvg,
  zoom,
}: {
  marks: readonly BallMark[];
  ball: BallNow | null;
  /** The Player dots as drawn, in court feet, to ring a contact's hitter. */
  dots: readonly { player: { id: string; name: string; team: "a" | "b" }; at: Point }[];
  toSvg: ToSvg;
  zoom: number;
}) {
  return (
    <g className="court-ball-marks" pointerEvents="none">
      {marks.map((mark) => {
        const { event } = mark;
        const { x, y } = toSvg(event);
        const key = `${mark.kind}-${event.frame}`;
        if (mark.kind === "bounce") {
          const label = `Bounce at frame ${event.frame} (${feet(event)})`;
          return (
            <g key={key} className="court-bounce" aria-label={label}>
              <title>{label}</title>
              {mark.ripple && <Ring className="ripple" at={{ x, y }} ring={mark.ripple} />}
              <g opacity={mark.opacity}>
                <circle className="halo" cx={x} cy={y} r={5} />
                <circle className="ring" cx={x} cy={y} r={5} />
                <circle className="center" cx={x} cy={y} r={1.5} />
              </g>
            </g>
          );
        }
        const { burst, hitter } = mark;
        const hitterDot = hitter && dots.find(({ player }) => player.id === hitter.playerId);
        const name = dots.find(({ player }) => player.id === event.hitter_id)?.player.name;
        const label = `Contact${name ? ` by ${name}` : ""} at frame ${event.frame} (${feet(event)})`;
        const rays = BURST_RAYS.map((ray) => {
          const end = burst.radius + ray.length;
          return `M${x + ray.x * burst.radius} ${y + ray.y * burst.radius}L${x + ray.x * end} ${y + ray.y * end}`;
        }).join("");
        return (
          <g key={key} className="court-contact" aria-label={label}>
            <title>{label}</title>
            <g opacity={burst.opacity}>
              <path className="halo" d={rays} />
              <path className="burst" d={rays} />
            </g>
            {hitterDot && (
              <Ring
                className={`hitter-ring ring-${hitterDot.player.team}`}
                at={toSvg(hitterDot.at)}
                ring={hitter.ring}
              />
            )}
          </g>
        );
      })}
      {ball && <Ball ball={ball} toSvg={toSvg} zoom={zoom} />}
    </g>
  );
}

function Ball({ ball, toSvg, zoom }: { ball: BallNow; toSvg: ToSvg; zoom: number }) {
  const { at, certainty } = ball;
  const { x, y } = toSvg(at);
  const top = y - at.height * LIFT_PER_FT * zoom;
  const label = `Ball ${ballReading(ball)} (${feet(at)})`;
  return (
    <g className={`court-ball ${certainty}`} aria-label={label}>
      <title>{label}</title>
      {certainty !== "sure" && (
        <circle className="error" cx={x} cy={y} r={at.error_ft * COURT_UNITS_PER_FT * zoom} />
      )}
      <ellipse className="shadow" cx={x} cy={y} rx={5} ry={3.4} />
      <line className="stem" x1={x} y1={y} x2={x} y2={top} />
      <circle className="dot" cx={x} cy={top} r={4.6} />
    </g>
  );
}

function Ring({ className, at, ring }: { className: string; at: Point; ring: BallRing }) {
  return (
    <circle
      className={className}
      cx={at.x}
      cy={at.y}
      r={ring.radius}
      strokeWidth={ring.width}
      opacity={ring.opacity}
    />
  );
}

/** The ball's height and likely error, such as "4.2 ft up · ±0.5 ft". */
export function ballReading({ at }: BallNow): string {
  return `${at.height.toFixed(1)} ft up · ±${at.error_ft.toFixed(1)} ft`;
}

function feet({ x, y }: Point): string {
  return `${x.toFixed(1)}, ${y.toFixed(1)} ft`;
}
