import type { BallProposal, BallProposals } from "../api/client";

/** Why ball tracking on the server doubts a proposal (`pb_tokei.ball_suspects`). */
export type TrackerReason = BallProposals["suspects"][number][number];

/** Why a frame is a Suspect Frame: the server's tracking reasons, or this page's path checks. */
export type SuspectReason =
  | TrackerReason
  | "low_confidence"
  | "off_path"
  | "detection_gap"
  | "sharp_turn";

export const SUSPECT_REASON_LABELS: Record<SuspectReason, string> = {
  low_confidence: "low confidence",
  off_path: "off the fitted path",
  detection_gap: "next to a detection gap",
  sharp_turn: "near a sharp turn",
  dropped_by_tracker: "dropped by the tracker",
  filled_in: "filled in by the tracker",
  short_track: "on a short track",
  track_switch: "at a track switch",
  stationary: "not moving",
};

const THRESHOLDS = {
  minConfidence: 0.7,
  fitRadius: 4,
  referenceHeight: 1080,
  maxErrorPx: 8,
  minTurnLegPx: 2,
  minTurnDegrees: 60,
  maxLegBendDegrees: 25,
  turnRadius: 3,
};

interface PixelVector {
  x: number;
  y: number;
}

interface Sample {
  t: number;
  point: PixelVector;
}

function fittedPoint(points: readonly (PixelVector | null)[], index: number): PixelVector | null {
  const samples: Sample[] = [];
  let t1 = 0;
  let t2 = 0;
  let t3 = 0;
  let t4 = 0;
  // Exclude the candidate so its proposal cannot pull the quadratic fit toward itself.
  for (let t = -THRESHOLDS.fitRadius; t <= THRESHOLDS.fitRadius; t++) {
    const point = points[index + t];
    if (t === 0 || !point) continue;
    samples.push({ t, point });
    t1 += t;
    t2 += t ** 2;
    t3 += t ** 3;
    t4 += t ** 4;
  }
  if (samples.length < 3 || (samples[0]?.t ?? 0) >= 0 || (samples.at(-1)?.t ?? 0) <= 0) return null;

  const determinant = t2 * t4 - t3 ** 2;
  const projectedLinear = (t1 * t4 - t2 * t3) / determinant;
  const projectedQuadratic = (t2 ** 2 - t1 * t3) / determinant;
  let weights = 0;
  let x = 0;
  let y = 0;
  for (const { t, point } of samples) {
    const weight = 1 - projectedLinear * t - projectedQuadratic * t ** 2;
    weights += weight;
    x += weight * point.x;
    y += weight * point.y;
  }
  return { x: x / weights, y: y / weights };
}

function difference(a: PixelVector, b: PixelVector): PixelVector {
  return { x: a.x - b.x, y: a.y - b.y };
}

function endpointVelocity(inner: PixelVector, outer: PixelVector): PixelVector {
  return { x: (3 * inner.x - outer.x) / 2, y: (3 * inner.y - outer.y) / 2 };
}

function length(point: PixelVector): number {
  return Math.hypot(point.x, point.y);
}

function cosine(a: PixelVector, b: PixelVector): number {
  return (a.x * b.x + a.y * b.y) / (length(a) * length(b));
}

const turnCosine = Math.cos((THRESHOLDS.minTurnDegrees * Math.PI) / 180);
const legCosine = Math.cos((THRESHOLDS.maxLegBendDegrees * Math.PI) / 180);

function sharpTurn(points: readonly (PixelVector | null)[], index: number): boolean {
  const before = points[index - 2];
  const previous = points[index - 1];
  const current = points[index];
  const next = points[index + 1];
  const after = points[index + 2];
  if (!before || !previous || !current || !next || !after) return false;

  const incoming = difference(current, previous);
  const outgoing = difference(next, current);
  const earlier = difference(previous, before);
  const later = difference(after, next);
  const sustainedLegs =
    cosine(incoming, earlier) >= legCosine && cosine(outgoing, later) >= legCosine;
  if (!sustainedLegs) return false;

  // Evaluating both velocities at the centre frame keeps a smooth quadratic's tangents aligned.
  const approach = endpointVelocity(incoming, earlier);
  const departure = endpointVelocity(outgoing, later);
  return (
    length(approach) >= THRESHOLDS.minTurnLegPx &&
    length(departure) >= THRESHOLDS.minTurnLegPx &&
    cosine(approach, departure) <= turnCosine
  );
}

/** Suspect indices relative to the first frame of a clip. */
export function suspectFrameIndices(
  proposals: readonly (BallProposal | null)[],
  picture: { width: number; height: number },
  tracker?: readonly (readonly TrackerReason[])[],
): ReadonlySet<number> {
  return new Set(suspectReasons(proposals, picture, tracker).keys());
}

/**
 * Each Suspect Frame's reasons, by index relative to the first frame of a clip: the path checks
 * here, then the server's `tracker` reasons for the same frames.
 */
export function suspectReasons(
  proposals: readonly (BallProposal | null)[],
  picture: { width: number; height: number },
  tracker: readonly (readonly TrackerReason[])[] = [],
): ReadonlyMap<number, readonly SuspectReason[]> {
  const referenceWidth = (picture.width * THRESHOLDS.referenceHeight) / picture.height;
  const points = proposals.map((p) =>
    p === null
      ? null
      : { x: p.point.x * referenceWidth, y: p.point.y * THRESHOLDS.referenceHeight },
  );
  const suspects = new Map<number, Set<SuspectReason>>();
  const add = (i: number, reason: SuspectReason) => {
    const reasons = suspects.get(i) ?? new Set<SuspectReason>();
    suspects.set(i, reasons.add(reason));
  };
  for (const [i, proposal] of proposals.entries()) {
    const previous = proposals[i - 1];
    const next = proposals[i + 1];
    const hasTransition =
      previous !== undefined && next !== undefined && (previous === null) !== (next === null);
    const missingNextToDetection = proposal === null && Boolean(previous || next);
    const point = points[i];
    const predicted = point && fittedPoint(points, i);
    if (hasTransition || missingNextToDetection) add(i, "detection_gap");
    if (proposal && proposal.confidence < THRESHOLDS.minConfidence) add(i, "low_confidence");
    if (point && predicted && length(difference(point, predicted)) > THRESHOLDS.maxErrorPx) {
      add(i, "off_path");
    }
    for (const reason of tracker[i] ?? []) add(i, reason);
    if (sharpTurn(points, i)) {
      for (
        let near = Math.max(0, i - THRESHOLDS.turnRadius);
        near <= Math.min(proposals.length - 1, i + THRESHOLDS.turnRadius);
        near++
      ) {
        add(near, "sharp_turn");
      }
    }
  }
  return new Map([...suspects].map(([i, reasons]) => [i, [...reasons]]));
}
