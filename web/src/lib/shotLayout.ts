import { type FrameRange, toPercent } from "./timeline";
import { MONO_CHAR_REM } from "./timelineLabel";

/**
 * Sizes on the Timeline's Shots lane, in rem, kept in step with `.pin`, `.gap-pill` and
 * `.shot-badge` in styles.css. `charRem` is the mono label character every Timeline label is
 * measured with.
 */
export const SHOT_LANE_METRICS = {
  charRem: MONO_CHAR_REM,
  pinPadRem: 0.1875,
  pinMinRem: 1.125,
  /** A gap pill's padding plus its 1px dashed border, per side. */
  gapPadRem: 0.3125 + 0.0625,
  tickRem: 0.25,
  /** The least clear space between two marks. */
  sepRem: 0.125,
};

export type ShotLaneMetrics = typeof SHOT_LANE_METRICS;

/** A Shot pin or Gap pill to place on the lane. */
export interface ShotLaneItem {
  kind: "shot" | "gap";
  frame: number;
  /** The text the full mark shows: a Shot Number, or "2 gap". */
  label: string;
  /** Always drawn full (the selected Shot, or a pin being dragged), never merged. */
  pinned?: boolean;
}

/**
 * One mark on the lane. `left` is the mark's centre as a percentage across the lane. An item
 * is drawn `full` (numbered pin or labelled gap pill) when it fits whole, otherwise as a bare
 * `tick`; items too close for even ticks merge into a badge counting them.
 */
export type ShotLaneMark<T extends ShotLaneItem> =
  | {
      kind: "item";
      form: "full" | "tick";
      item: T;
      index: number;
      left: number;
    }
  | {
      kind: "badge";
      items: T[];
      /** The lowest input index among `items`, so marks keep a stable order. */
      index: number;
      left: number;
      start: number;
      end: number;
      shots: number;
      gaps: number;
      /** What the badge shows: its Shot count, or its gap count when it holds no Shot. */
      label: string;
    };

interface Placed<T> {
  item: T;
  index: number;
  x: number;
}

interface Group<T> {
  members: Placed<T>[];
  lo: number;
  hi: number;
  /** The centre and width the group is drawn at, clamped into its free interval. */
  c: number;
  w: number;
}

function labelWidth(chars: number, pad: number, m: ShotLaneMetrics): number {
  return chars * m.charRem + 2 * pad;
}

function fullWidth(item: ShotLaneItem, m: ShotLaneMetrics): number {
  return item.kind === "gap"
    ? labelWidth(item.label.length, m.gapPadRem, m)
    : Math.max(m.pinMinRem, labelWidth(item.label.length, m.pinPadRem, m));
}

function badgeCounts(members: readonly Placed<ShotLaneItem>[]) {
  const shots = members.filter((p) => p.item.kind === "shot").length;
  const gaps = members.length - shots;
  return { shots, gaps, label: String(shots > 0 ? shots : gaps) };
}

function badgeWidth(members: readonly Placed<ShotLaneItem>[], m: ShotLaneMetrics): number {
  return Math.max(m.pinMinRem, labelWidth(badgeCounts(members).label.length, m.pinPadRem, m));
}

/**
 * Places a lane's Shot pins and Gap pills so no two marks overlap and no label is cut off.
 * `laneRem` is the lane's width in rem; with no width yet (0) every item is drawn full.
 * Items outside the view are left out; every item in view appears in exactly one mark.
 */
export function layoutShotLane<T extends ShotLaneItem>(
  items: readonly T[],
  view: FrameRange,
  laneRem: number,
  m: ShotLaneMetrics = SHOT_LANE_METRICS,
): ShotLaneMark<T>[] {
  const toLeft = (x: number) => (x / laneRem) * 100;
  if (!(laneRem > 0)) {
    return items.map((item, index) => ({
      kind: "item",
      form: "full",
      item,
      index,
      left: toPercent(view, item.frame),
    }));
  }

  const placed: Placed<T>[] = items
    .map((item, index) => ({
      item,
      index,
      x: (toPercent(view, item.frame) / 100) * laneRem,
    }))
    .filter(({ x }) => x >= 0 && x <= laneRem)
    .toSorted((a, b) => a.x - b.x || a.index - b.index);

  // Pinned items are drawn full, nudged inside the lane's edges and clear of each other.
  const pinned = placed
    .filter((p) => p.item.pinned)
    .map((p) => ({ ...p, half: fullWidth(p.item, m) / 2 }));
  let edge = -m.sepRem;
  for (const p of pinned) {
    p.x = Math.max(p.x, p.half, edge + m.sepRem + p.half);
    edge = p.x + p.half;
  }
  edge = laneRem + m.sepRem;
  for (const p of pinned.toReversed()) {
    p.x = Math.min(p.x, laneRem - p.half, edge - m.sepRem - p.half);
    edge = p.x - p.half;
  }

  // They cut the lane into free intervals; the rest are laid out inside those.
  const intervals: { L: number; R: number; members: Placed<T>[] }[] = [];
  let freeFrom = 0;
  for (const p of pinned) {
    intervals.push({ L: freeFrom, R: p.x - p.half - m.sepRem, members: [] });
    freeFrom = p.x + p.half + m.sepRem;
  }
  intervals.push({ L: freeFrom, R: laneRem, members: [] });
  // Only intervals that can hold any badge take items, so every item gets a mark.
  const minWidth = Math.max(m.pinMinRem, labelWidth(String(placed.length).length, m.pinPadRem, m));
  const usable = intervals.filter(({ L, R }) => R - L >= minWidth);
  const widest = intervals.reduce((a, b) => (b.R - b.L > a.R - a.L ? b : a));
  const targets = usable.length > 0 ? usable : [widest];
  for (const p of placed) {
    if (p.item.pinned) continue;
    // The interval holding x, or failing that (x under a pinned pin) the nearest one.
    let best: (typeof intervals)[number] | undefined;
    let bestDistance = Infinity;
    for (const interval of targets) {
      const distance =
        p.x < interval.L ? interval.L - p.x : p.x > interval.R ? p.x - interval.R : 0;
      if (distance < bestDistance) {
        best = interval;
        bestDistance = distance;
      }
    }
    best?.members.push(p);
  }

  const marks: ShotLaneMark<T>[] = pinned.map((p) => ({
    kind: "item",
    form: "full",
    item: p.item,
    index: p.index,
    left: toLeft(p.x),
  }));

  for (const { L, R, members } of targets) {
    const place = (g: Omit<Group<T>, "c" | "w">): Group<T> => {
      const w = g.members.length === 1 ? m.tickRem : badgeWidth(g.members, m);
      const mid = (g.lo + g.hi) / 2;
      const c = R - L < w ? (L + R) / 2 : Math.min(Math.max(mid, L + w / 2), R - w / 2);
      return { ...g, c, w };
    };
    const overlaps = (a: Group<T>, b: Group<T>) => a.c + a.w / 2 + m.sepRem > b.c - b.w / 2;

    // Merge left to right: a merged badge may grow into the group before it, so keep merging.
    const groups: Group<T>[] = [];
    for (const p of members) {
      let group = place({ members: [p], lo: p.x, hi: p.x });
      for (let prev = groups.at(-1); prev && overlaps(prev, group); prev = groups.at(-1)) {
        groups.pop();
        group = place({
          members: [...prev.members, ...group.members],
          lo: Math.min(prev.lo, group.lo),
          hi: Math.max(prev.hi, group.hi),
        });
      }
      groups.push(group);
    }

    // Promote lone ticks to full marks where the whole label clears its neighbours.
    let prevRight = L - m.sepRem;
    groups.forEach((g, i) => {
      if (g.members.length > 1) {
        const frames = g.members.map((p) => p.item.frame);
        marks.push({
          kind: "badge",
          items: g.members.map((p) => p.item),
          index: Math.min(...g.members.map((p) => p.index)),
          left: toLeft(g.c),
          start: Math.min(...frames),
          end: Math.max(...frames),
          ...badgeCounts(g.members),
        });
        prevRight = g.c + g.w / 2;
        return;
      }
      const [p] = g.members;
      if (!p) return;
      const half = fullWidth(p.item, m) / 2;
      const next = groups[i + 1];
      const nextLeft = next ? next.c - next.w / 2 : R + m.sepRem;
      const fits =
        p.x - half >= Math.max(L, prevRight + m.sepRem) &&
        p.x + half <= Math.min(R, nextLeft - m.sepRem);
      marks.push({
        kind: "item",
        form: fits ? "full" : "tick",
        item: p.item,
        index: p.index,
        // A tick nudged off a pinned pin or the lane's edge sits at its clamped centre.
        left: toLeft(fits ? p.x : g.c),
      });
      prevRight = fits ? p.x + half : g.c + m.tickRem / 2;
    });
  }

  // Input order, so a pin keeps its place among its siblings (and its pointer capture) as
  // the marks around it change form.
  return marks.toSorted((a, b) => a.index - b.index);
}
