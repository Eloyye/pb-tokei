import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  layoutShotLane,
  SHOT_LANE_METRICS,
  type ShotLaneItem,
  type ShotLaneMark,
} from "./shotLayout";

const m = SHOT_LANE_METRICS;
// 100rem lane over frames 0–1000: one rem is ten frames.
const VIEW = { start: 0, end: 1000 };
const LANE = 100;

const shot = (frame: number, label = "1", pinned = false): ShotLaneItem => ({
  kind: "shot",
  frame,
  label,
  pinned,
});
const gap = (frame: number, missing = "2"): ShotLaneItem => ({
  kind: "gap",
  frame,
  label: `${missing} gap`,
});

const rem = (n: number) => `${n}rem`;

const forms = (marks: ShotLaneMark<ShotLaneItem>[]) =>
  marks.map((mark) => (mark.kind === "badge" ? `badge:${mark.label}` : mark.form));

/** The drawn extent of a mark in rem, from the same widths the CSS uses. */
function extent(mark: ShotLaneMark<ShotLaneItem>, laneRem: number): [number, number] {
  const c = (mark.left / 100) * laneRem;
  let w: number;
  if (mark.kind === "badge") {
    w = Math.max(m.pinMinRem, mark.label.length * m.charRem + 2 * m.pinPadRem);
  } else if (mark.form === "tick") {
    w = m.tickRem;
  } else if (mark.item.kind === "gap") {
    w = mark.item.label.length * m.charRem + 2 * m.gapPadRem;
  } else {
    w = Math.max(m.pinMinRem, mark.item.label.length * m.charRem + 2 * m.pinPadRem);
  }
  return [c - w / 2, c + w / 2];
}

/** Every item in view is drawn by exactly one mark; none outside it is. */
function expectEveryItemOnce(
  marks: ShotLaneMark<ShotLaneItem>[],
  items: readonly ShotLaneItem[],
  view: { start: number; end: number },
) {
  const drawn = marks.flatMap((mark) => (mark.kind === "badge" ? mark.items : [mark.item]));
  const inView = items.filter((item) => item.frame >= view.start && item.frame <= view.end);
  expect(new Set(drawn).size).toBe(drawn.length);
  expect(drawn.length).toBe(inView.length);
}

function expectNoOverlap(marks: ShotLaneMark<ShotLaneItem>[], laneRem: number) {
  const spans = marks.map((mark) => ({ mark, span: extent(mark, laneRem) }));
  const sorted = spans.toSorted((a, b) => a.span[0] - b.span[0]);
  sorted.slice(1).forEach(({ span }, i) => {
    expect(span[0]).toBeGreaterThanOrEqual(sorted[i]?.span[1] ?? -Infinity);
  });
  // A label is never cut by the lane's edges (a bare tick may straddle one).
  for (const { span } of spans.filter(
    ({ mark }) => mark.kind === "badge" || mark.form === "full",
  )) {
    expect(span[0]).toBeGreaterThanOrEqual(0);
    expect(span[1]).toBeLessThanOrEqual(laneRem);
  }
}

describe("layoutShotLane", () => {
  it("draws every Shot as a numbered pin when they are well apart", () => {
    const marks = layoutShotLane([shot(200), shot(500), shot(800)], VIEW, LANE);
    expect(forms(marks)).toEqual(["full", "full", "full"]);
    expect(marks.map((mark) => mark.left)).toEqual([20, 50, 80]);
  });

  it("draws every item full until the lane has been measured", () => {
    const marks = layoutShotLane([shot(500), shot(501), shot(502)], VIEW, 0);
    expect(forms(marks)).toEqual(["full", "full", "full"]);
  });

  it("drops to bare ticks when numbers would touch but ticks still clear", () => {
    // 0.5rem apart: too close for 1.125rem pins, room for 0.25rem ticks.
    const marks = layoutShotLane([shot(500), shot(505)], VIEW, LANE);
    expect(forms(marks)).toEqual(["tick", "tick"]);
  });

  it("keeps a lone pin full beside ticks it clears", () => {
    const marks = layoutShotLane([shot(500), shot(505), shot(600)], VIEW, LANE);
    expect(forms(marks)).toEqual(["tick", "tick", "full"]);
  });

  it("merges Shots too close for ticks into one badge counting them", () => {
    const marks = layoutShotLane([shot(500), shot(501), shot(502), shot(503)], VIEW, LANE);
    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({
      kind: "badge",
      label: "4",
      shots: 4,
      gaps: 0,
      start: 500,
      end: 503,
    });
    expect(marks[0]?.left).toBeCloseTo(50.15);
  });

  it("keeps merging when a growing badge reaches the one before it", () => {
    // Ten Shots a frame apart, then a run that reaches back into them.
    const items = [...Array.from({ length: 10 }, (_, i) => shot(500 + i)), shot(515), shot(516)];
    const marks = layoutShotLane(items, VIEW, LANE);
    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({
      kind: "badge",
      label: "12",
      start: 500,
      end: 516,
    });
  });

  it("counts Gap pills into a badge but numbers it by Shots", () => {
    const marks = layoutShotLane([shot(500), gap(501), shot(502)], VIEW, LANE);
    expect(marks[0]).toMatchObject({
      kind: "badge",
      label: "2",
      shots: 2,
      gaps: 1,
    });
  });

  it("numbers a badge of only Gap pills by its gaps", () => {
    const marks = layoutShotLane([gap(500), gap(501)], VIEW, LANE);
    expect(marks[0]).toMatchObject({
      kind: "badge",
      label: "2",
      shots: 0,
      gaps: 2,
    });
  });

  it("shows a Gap pill whole when its label fits", () => {
    expect(forms(layoutShotLane([shot(400), gap(500), shot(600)], VIEW, LANE))).toEqual([
      "full",
      "full",
      "full",
    ]);
  });

  it("keeps the pinned Shot numbered and pushes its neighbours aside", () => {
    const items = [shot(497), shot(498), shot(500, "3", true), shot(502), shot(503)];
    const marks = layoutShotLane(items, VIEW, LANE);
    const pinned = marks.find((mark) => mark.kind === "item" && mark.item.pinned);
    expect(pinned).toMatchObject({ form: "full", left: 50 });
    expect(forms(marks)).toEqual(["badge:2", "full", "badge:2"]);
    expectNoOverlap(marks, LANE);
  });

  it("keeps a pinned Gap pill labelled inside a crowd", () => {
    const items = [shot(497), shot(498), gap(500), shot(502), shot(503)];
    items[2] = { ...gap(500), pinned: true };
    const marks = layoutShotLane(items, VIEW, LANE);
    expect(forms(marks)).toEqual(["badge:2", "full", "badge:2"]);
    expectNoOverlap(marks, LANE);
  });

  it("nudges a pinned pin at the lane's edge inside it and still marks its neighbour", () => {
    // Selected Shot at 0.2rem, a neighbour at 0.1rem under it.
    const marks = layoutShotLane([shot(1), shot(2, "1", true)], VIEW, LANE);
    expect(marks[1]).toMatchObject({ kind: "item", form: "full", left: m.pinMinRem / 2 });
    expect(marks[0]).toMatchObject({ kind: "item", form: "tick" });
    expectNoOverlap(marks, LANE);
  });

  it("turns a pin cut by the lane's edge into a tick", () => {
    expect(forms(layoutShotLane([shot(2), shot(998)], VIEW, LANE))).toEqual(["tick", "tick"]);
  });

  it("leaves out items outside the view", () => {
    const marks = layoutShotLane([shot(100), shot(500), shot(900)], { start: 400, end: 600 }, LANE);
    expect(marks.map((mark) => (mark.kind === "item" ? mark.item.frame : null))).toEqual([500]);
  });

  it("returns marks in input order, not position order", () => {
    // The second item (being dragged) has moved before the first.
    const marks = layoutShotLane([shot(500), shot(200, "2", true), shot(800)], VIEW, LANE);
    expect(marks.map((mark) => mark.index)).toEqual([0, 1, 2]);
  });

  it("never overlaps marks or cuts a label at any zoom of a dense Match", () => {
    // About 55 minutes of video: 120 Rallies of 3–14 Shots a second apart, with some gaps.
    const items: ShotLaneItem[] = [];
    let seed = 7;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let r = 0; r < 120; r++) {
      const start = 600 + r * 820;
      const count = 3 + Math.floor(random() * 12);
      for (let s = 0; s < count; s++) {
        const frame = start + s * (20 + Math.floor(random() * 25));
        items.push(shot(frame, String(s + 1), r === 60 && s === 2));
        if (random() < 0.05) items.push(gap(frame + 10, random() < 0.5 ? "an odd" : "an even"));
      }
    }
    const total = 99_531;
    const seen = new Set<string>();
    for (const laneRem of [20, 45, 70, 140]) {
      for (const span of [total, 30_000, 8000, 2000, 400, 90]) {
        for (const start of [0, 31_000, total - span]) {
          const view = { start, end: start + span };
          const marks = layoutShotLane(items, view, laneRem);
          expectNoOverlap(marks, laneRem);
          expectEveryItemOnce(marks, items, view);
          for (const mark of marks) seen.add(mark.kind === "badge" ? "badge" : mark.form);
          // The pinned Shot is always drawn full whenever it is in view.
          const pinned = items.find((item) => item.pinned)!;
          const x = ((pinned.frame - view.start) / span) * laneRem;
          const pinnedFull = marks.some(
            (mark) => mark.kind === "item" && mark.item === pinned && mark.form === "full",
          );
          expect(pinnedFull).toBe(x >= 0 && x <= laneRem);
        }
      }
    }
    expect([...seen].toSorted()).toEqual(["badge", "full", "tick"]);
  });

  it("drops no item and overlaps nothing with pinned pins at the lane's edges or side by side", () => {
    const frames = Array.from({ length: 200 }, (_, i) => i * 5);
    for (const pinnedAt of [[0], [995], [0, 5], [495, 500], [0, 995], [490, 495, 500]]) {
      const items = frames.map((f) => shot(f, String(f), pinnedAt.includes(f)));
      for (const laneRem of [10, 37.5, 100]) {
        const marks = layoutShotLane(items, VIEW, laneRem);
        expectNoOverlap(marks, laneRem);
        expectEveryItemOnce(marks, items, VIEW);
        const full = marks.filter((mark) => mark.kind === "item" && mark.item.pinned);
        expect(full.map((mark) => mark.kind === "item" && mark.form)).toEqual(
          pinnedAt.map(() => "full"),
        );
      }
    }
  });

  it("keeps the sizes it lays out by in step with styles.css", () => {
    const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
    const rule = (selector: string) => {
      const start = css.indexOf(`\n${selector} {`);
      if (start < 0) throw new Error(`No ${selector} rule in styles.css`);
      return css.slice(start, css.indexOf("}", start));
    };
    for (const selector of [".pin", ".shot-badge"]) {
      expect(rule(selector)).toContain(`min-width: ${rem(m.pinMinRem)};`);
      expect(rule(selector)).toContain(`padding: 0 ${rem(m.pinPadRem)};`);
      expect(rule(selector)).toContain("font: 600 0.6875rem/1.375rem var(--mono);");
    }
    expect(rule(".gap-pill")).toContain(`padding: 0 ${rem(m.gapPadRem - 0.0625)};`);
    expect(rule(".gap-pill")).toContain("border: 1px dashed");
    expect(rule(".gap-pill")).toContain("font: 0.6875rem/1.125rem var(--mono);");
    expect(rule(".pin.tick,\n.gap-pill.tick")).toContain(`width: ${rem(m.tickRem)};`);
  });
});
