import { describe, expect, it } from "vitest";
import type { BallProposal, LabelPoint } from "../api/client";
import {
  accept,
  acceptPreview,
  addClip,
  advance,
  bulkAccept,
  clearLabel,
  deleteClip,
  type FrameLabel,
  framesByClip,
  fromServer,
  isFinished,
  isKeyframe,
  type Labelling,
  labelledCount,
  labelsOutside,
  MAX_CLIP_FRAMES,
  markAbsent,
  markCounts,
  markOccluded,
  type ModelView,
  nextUnlabelled,
  placePoint,
  resizeClip,
  syncPlan,
  markEvent,
  toggleTag,
  withEventsChecked,
  withFramesFrom,
} from "./ballLabels";
import { commit, redo, startHistory, undo } from "./history";

const PROPOSAL: BallProposal = { point: { x: 0.5, y: 0.25 }, confidence: 0.9 };
const SEEN: ModelView = { consulted: true, proposal: PROPOSAL };
const NOTHING: ModelView = { consulted: true, proposal: null };
const HIDDEN: ModelView = { consulted: false, proposal: null };
const CLIP = { start_frame: 10, end_frame: 13, tags: [], eventsOnly: false, eventsChecked: false };
const LONG = { start_frame: 0, end_frame: 40, tags: [], eventsOnly: false, eventsChecked: false };

function withClip(clip = CLIP): Labelling {
  const result = addClip({ clips: [], labels: new Map() }, clip);
  if (typeof result === "string") throw new Error(result);
  return result;
}

function place(labelling: Labelling, points: [number, number, number][]): Labelling {
  return points.reduce(
    (current, [frame, x, y]) => placePoint(current, frame, { x, y }, NOTHING),
    labelling,
  );
}

function pointAt(labelling: Labelling, frame: number): LabelPoint | null | undefined {
  return labelling.labels.get(frame)?.point;
}

function filled(labelling: Labelling): number[] {
  return [...labelling.labels]
    .filter(([, label]) => label.source === "interpolated")
    .map(([frame]) => frame)
    .toSorted((a, b) => a - b);
}

function mustMark(result: Labelling | string): Labelling {
  if (typeof result === "string") throw new Error(result);
  return result;
}

describe("labelling a frame", () => {
  it("accepts the proposal as a confirmed visible point, or absent without a detection", () => {
    const labelling = accept(accept(withClip(), 10, SEEN), 11, NOTHING);
    expect(labelling.labels.get(10)).toEqual({
      state: "visible",
      point: PROPOSAL.point,
      source: "confirmed",
      mark: null,
    });
    expect(labelling.labels.get(11)).toEqual({
      state: "absent",
      point: null,
      source: "confirmed",
      mark: null,
    });
  });

  it("makes every Keyframe changed where no model is consulted", () => {
    const labelling = accept(markAbsent(withClip(), 11, HIDDEN), 10, HIDDEN);
    expect(labelling.labels.get(10)?.source).toBe("changed");
    expect(labelling.labels.get(11)?.source).toBe("changed");
  });

  it("keeps an existing Keyframe when accepting, so A only moves on", () => {
    const placed = placePoint(withClip(), 10, { x: 0.1, y: 0.2 }, SEEN);
    expect(accept(placed, 10, SEEN)).toBe(placed);
    expect(placed.labels.get(10)?.source).toBe("changed");
  });

  it("marks occluded with no point where nothing was seen next door, and absent with no point", () => {
    const occluded = markOccluded(withClip(), 10, SEEN);
    expect(occluded.labels.get(10)).toEqual({
      state: "occluded",
      point: null,
      source: "changed",
      mark: null,
    });
    const moved = markOccluded(
      placePoint(withClip(), 11, { x: 0.3, y: 0.3 }, NOTHING),
      11,
      NOTHING,
    );
    expect(moved.labels.get(11)?.point).toEqual({ x: 0.3, y: 0.3 });
    expect(markAbsent(withClip(), 12, SEEN).labels.get(12)).toEqual({
      state: "absent",
      point: null,
      source: "changed",
      mark: null,
    });
  });

  it("ignores frames outside every clip and clears labels", () => {
    const labelling = withClip();
    expect(accept(labelling, 20, SEEN)).toBe(labelling);
    const cleared = clearLabel(accept(labelling, 10, SEEN), 10);
    expect(cleared.labels.size).toBe(0);
    expect(clearLabel(cleared, 10)).toBe(cleared);
  });
});

describe("occluded estimate", () => {
  const DECOY: ModelView = {
    consulted: true,
    proposal: { point: { x: 0.9, y: 0.1 }, confidence: 0.5 },
  };

  it("takes a visible Keyframe's point from the frame before or after, not the proposal", () => {
    const before = place(withClip(LONG), [[5, 0.6, 0.35]]);
    expect(pointAt(markOccluded(before, 6, DECOY), 6)).toEqual({ x: 0.6, y: 0.35 });
    const after = place(withClip(LONG), [[7, 0.7, 0.4]]);
    expect(pointAt(markOccluded(after, 6, DECOY), 6)).toEqual({ x: 0.7, y: 0.4 });
  });

  it("leaves no point beyond the next frame or next to an occluded Keyframe", () => {
    // O moves on, so a run of O presses must not carry one point through the occlusion.
    let labelling = place(withClip(LONG), [[5, 0.6, 0.35]]);
    labelling = markOccluded(labelling, 6, DECOY);
    labelling = markOccluded(labelling, 7, DECOY);
    expect(pointAt(labelling, 6)).toEqual({ x: 0.6, y: 0.35 });
    expect(pointAt(labelling, 7)).toBeNull();
    expect(pointAt(markOccluded(withClip(LONG), 20, DECOY), 20)).toBeNull();
  });

  it("ignores absent and bulk-accepted neighbours, and the next clip's Keyframes", () => {
    const absent = markAbsent(withClip(LONG), 5, NOTHING);
    expect(pointAt(markOccluded(absent, 6, DECOY), 6)).toBeNull();

    const review = { proposals: [PROPOSAL, null, null, null], suspectIndices: new Set<number>() };
    const accepted = bulkAccept(withClip(), CLIP, review);
    expect(accepted.labels.get(10)?.source).toBe("bulk_accepted");
    expect(pointAt(markOccluded(accepted, 11, DECOY), 11)).toBeNull();

    const touching = addClip(place(withClip(), [[13, 0.4, 0.4]]), {
      start_frame: 14,
      end_frame: 20,
    });
    if (typeof touching === "string") throw new Error(touching);
    expect(pointAt(markOccluded(touching, 14, DECOY), 14)).toBeNull();
  });

  it("drops a bulk-accepted frame's own point for a seen neighbour's, or none", () => {
    const review = {
      proposals: [null, PROPOSAL, PROPOSAL, null],
      suspectIndices: new Set<number>(),
    };
    const accepted = bulkAccept(withClip(), CLIP, review);
    expect(pointAt(accepted, 11)).toEqual(PROPOSAL.point);
    expect(pointAt(markOccluded(accepted, 11, DECOY), 11)).toBeNull();

    const seen = bulkAccept(place(withClip(), [[10, 0.6, 0.35]]), CLIP, review);
    const occluded = markOccluded(seen, 11, DECOY);
    expect(occluded.labels.get(11)).toMatchObject({
      state: "occluded",
      point: { x: 0.6, y: 0.35 },
    });

    const after = bulkAccept(place(withClip(), [[13, 0.7, 0.4]]), CLIP, review);
    expect(after.labels.get(12)?.source).toBe("bulk_accepted");
    expect(pointAt(markOccluded(after, 12, DECOY), 12)).toEqual({ x: 0.7, y: 0.4 });
  });

  it("keeps a filled frame's point", () => {
    const labelling = place(withClip(LONG), [
      [0, 0.1, 0.1],
      [4, 0.5, 0.5],
    ]);
    const fill = pointAt(labelling, 2);
    expect(labelling.labels.get(2)?.source).toBe("interpolated");
    expect(pointAt(markOccluded(labelling, 2, DECOY), 2)).toEqual(fill);
  });
});

describe("proposal review", () => {
  const review = {
    proposals: [PROPOSAL, PROPOSAL, null, null],
    suspectIndices: new Set([0, 2]),
  };

  it("visits unlabelled suspects first, including after wrapping, then falls back", () => {
    const before = withClip();
    expect(nextUnlabelled(before, CLIP, 10, review.suspectIndices)).toBe(12);
    expect(nextUnlabelled(before, CLIP, 12, review.suspectIndices)).toBe(10);

    const fixed = markAbsent(markAbsent(before, 10, SEEN), 12, NOTHING);
    expect(nextUnlabelled(fixed, CLIP, 10, review.suspectIndices)).toBe(11);
  });

  it("leaves suspects unlabelled and creates no edit for incomplete or already accepted proposals", () => {
    const before = withClip();
    expect(bulkAccept(before, CLIP, { ...review, proposals: [PROPOSAL] })).toBe(before);

    const accepted = bulkAccept(before, CLIP, review);
    expect([...accepted.labels.keys()]).toEqual([11, 13]);
    expect(bulkAccept(accepted, CLIP, review)).toBe(accepted);
  });

  it("previews exactly the labels bulk accept writes, without changing the labelling", () => {
    const before = markAbsent(withClip(), 11, SEEN);
    const preview = acceptPreview(before, CLIP, review);
    expect([...preview.labels]).toEqual([
      [13, { state: "absent", point: null, source: "bulk_accepted", mark: null }],
    ]);
    // Suspect Frames 10 and 12 stay unlabelled.
    expect(preview.left).toBe(2);
    expect(before.labels.has(13)).toBe(false);
    const accepted = bulkAccept(before, CLIP, review);
    expect(new Map([...accepted.labels].filter(([f]) => !before.labels.has(f)))).toEqual(
      preview.labels,
    );
    // A Suspect Frame labelled by hand is no longer left.
    expect(acceptPreview(markAbsent(before, 10, SEEN), CLIP, review).left).toBe(1);

    const fresh = acceptPreview(withClip(), CLIP, review).labels;
    expect(fresh.get(11)).toEqual({
      state: "visible",
      point: PROPOSAL.point,
      source: "bulk_accepted",
      mark: null,
    });
    expect(acceptPreview(withClip(), CLIP, { ...review, proposals: [PROPOSAL] }).labels.size).toBe(
      0,
    );
  });

  it("saves a bulk label as a confirmed Keyframe when A accepts the same point by hand", () => {
    const accepted = bulkAccept(withClip(), CLIP, review);
    const confirmed = accept(accepted, 11, SEEN);
    expect(confirmed.labels.get(11)?.source).toBe("confirmed");
    expect(syncPlan(accepted, confirmed).frames).toEqual([
      {
        frame: 11,
        label: {
          state: "visible",
          point: PROPOSAL.point,
          kind: "keyframe",
          mark: null,
          consulted: true,
        },
      },
    ]);
  });
});

/** An exact parabola, as a ball in flight traces in image coordinates. */
function parabolaX(t: number): number {
  return 0.1 + 0.01 * t;
}

function parabolaY(t: number): number {
  return 0.9 - 0.002 * (t - 12) ** 2;
}

describe("fill-in", () => {
  it("keeps bulk-accepted labels when Keyframes fill the surrounding frames", () => {
    const reviewed = bulkAccept(withClip(), CLIP, {
      proposals: [null, PROPOSAL, null, null],
      suspectIndices: new Set([0, 2, 3]),
    });
    const edited = place(reviewed, [
      [10, 0.1, 0.2],
      [13, 0.3, 0.4],
    ]);
    expect(edited.labels.get(11)).toEqual({
      state: "visible",
      point: PROPOSAL.point,
      source: "bulk_accepted",
      mark: null,
    });
    expect(filled(edited)).toEqual([12]);
  });

  it("fills the frames between two Keyframes along a line", () => {
    const labelling = place(withClip(LONG), [
      [0, 0.1, 0.2],
      [4, 0.5, 0.6],
    ]);
    expect(filled(labelling)).toEqual([1, 2, 3]);
    expect(labelling.labels.get(2)).toEqual({
      state: "visible",
      point: { x: expect.closeTo(0.3), y: expect.closeTo(0.4) },
      source: "interpolated",
      mark: null,
    });
    expect(labelledCount(labelling, LONG)).toBe(5);
  });

  it("follows a parabola through the neighbouring Keyframes", () => {
    const labelling = place(
      withClip(LONG),
      [0, 6, 12, 18, 24].map((t): [number, number, number] => [t, parabolaX(t), parabolaY(t)]),
    );
    for (const t of [3, 9, 14, 21]) {
      expect(pointAt(labelling, t)?.x).toBeCloseTo(parabolaX(t), 10);
      expect(pointAt(labelling, t)?.y).toBeCloseTo(parabolaY(t), 10);
    }
  });

  it("never fits across a contact or bounce mark", () => {
    // A bounce at frame 10: down to it, back up after it.
    const keys: [number, number, number][] = [
      [0, 0.5, 0.1],
      [5, 0.5, 0.5],
      [10, 0.5, 0.9],
      [15, 0.5, 0.5],
      [20, 0.5, 0.1],
    ];
    const smooth = place(withClip(LONG), keys);
    const bounced = mustMark(markEvent(smooth, 10, "bounce", NOTHING));
    // Without the mark the curve through 5, 10 and 15 overshoots the bounce; with it each side
    // is fitted on its own and stays on its straight line.
    expect(pointAt(smooth, 8)?.y).toBeGreaterThan(0.75);
    expect(pointAt(bounced, 8)?.y).toBeCloseTo(0.5 + (0.4 * 3) / 5, 10);
    expect(pointAt(bounced, 12)?.y).toBeCloseTo(0.9 - (0.4 * 2) / 5, 10);
    expect(bounced.labels.get(10)?.mark).toBe("bounce");
  });

  it("fills nothing next to an absent Keyframe", () => {
    const labelling = markAbsent(
      place(withClip(LONG), [
        [0, 0.1, 0.1],
        [8, 0.3, 0.3],
      ]),
      4,
      NOTHING,
    );
    expect(filled(labelling)).toEqual([]);
    const occludedNoPoint = markOccluded(place(withClip(LONG), [[0, 0.1, 0.1]]), 6, NOTHING);
    expect(occludedNoPoint.labels.get(6)?.point).toBeNull();
    expect(filled(occludedNoPoint)).toEqual([]);
  });

  it("fills occluded only between two occluded Keyframes", () => {
    let labelling = place(withClip(LONG), [
      [0, 0.1, 0.1],
      [4, 0.2, 0.2],
      [8, 0.3, 0.3],
    ]);
    labelling = markOccluded(labelling, 4, NOTHING);
    expect(labelling.labels.get(2)?.state).toBe("visible");
    labelling = markOccluded(labelling, 8, NOTHING);
    expect(labelling.labels.get(2)?.state).toBe("visible");
    expect(labelling.labels.get(6)?.state).toBe("occluded");
  });

  it("refits when a Keyframe moves and when one is deleted", () => {
    const start = place(withClip(LONG), [
      [0, 0.1, 0.1],
      [4, 0.5, 0.5],
    ]);
    const moved = placePoint(start, 4, { x: 0.9, y: 0.1 }, NOTHING);
    expect(pointAt(moved, 2)).toEqual({ x: expect.closeTo(0.5), y: expect.closeTo(0.1) });

    const extended = placePoint(moved, 8, { x: 0.9, y: 0.9 }, NOTHING);
    const deleted = clearLabel(extended, 4);
    expect(filled(deleted)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(pointAt(deleted, 4)).toEqual({ x: expect.closeTo(0.5), y: expect.closeTo(0.5) });
    expect(filled(clearLabel(deleted, 8))).toEqual([]);
  });

  it("turns a filled frame into a Keyframe when labelled, and Backspace leaves it be", () => {
    const labelling = place(withClip(LONG), [
      [0, 0.1, 0.1],
      [4, 0.5, 0.5],
    ]);
    const shown = labelling.labels.get(2) as FrameLabel;
    const accepted = accept(labelling, 2, NOTHING);
    expect(accepted.labels.get(2)).toEqual({ ...shown, source: "changed" });
    expect(isKeyframe(accepted.labels.get(2) as FrameLabel)).toBe(true);
    expect(filled(accepted)).toEqual([1, 3]);

    const placed = placePoint(labelling, 3, { x: 0.2, y: 0.9 }, NOTHING);
    expect(placed.labels.get(3)?.source).toBe("changed");
    expect(clearLabel(labelling, 2)).toBe(labelling);
  });

  it("undoes an edit and its fill in one step", () => {
    let history = startHistory(place(withClip(LONG), [[0, 0.1, 0.1]]));
    const before = history.present;
    history = commit(history, placePoint(history.present, 4, { x: 0.5, y: 0.5 }, NOTHING));
    expect(filled(history.present)).toEqual([1, 2, 3]);
    history = undo(history);
    expect(history.present).toBe(before);
    expect(filled(history.present)).toEqual([]);
    expect(filled(redo(history).present)).toEqual([1, 2, 3]);
  });
});

/** A clip on footage that holds `rate` pictures a second at 60 fps. */
function padded(rate: number): Labelling {
  const pictureAt = (frame: number) => Math.floor((frame * rate) / 60);
  const repeats = new Set<number>();
  for (let frame = 1; frame <= LONG.end_frame; frame++) {
    if (pictureAt(frame) === pictureAt(frame - 1)) repeats.add(frame);
  }
  return { ...withClip(LONG), repeats };
}

function expectPoints(labelling: Labelling, points: [number[], number, number][]) {
  for (const [frames, x, y] of points) {
    for (const frame of frames) {
      expect(pointAt(labelling, frame)?.x, `x at ${frame}`).toBeCloseTo(x, 10);
      expect(pointAt(labelling, frame)?.y, `y at ${frame}`).toBeCloseTo(y, 10);
    }
  }
}

/** A height that falls faster with each picture. */
function parabola(picture: number): number {
  return 0.9 - 0.02 * picture * picture;
}

describe("fill-in on Repeated Frames", () => {
  it("gives both frames of a 2-frame hold one point", () => {
    const labelling = place(padded(30), [
      [0, 0, 0.1],
      [8, 0.8, 0.5],
    ]);
    expectPoints(labelling, [
      [[0, 1], 0, 0.1],
      [[2, 3], 0.2, 0.2],
      [[4, 5], 0.4, 0.3],
      [[6, 7], 0.6, 0.4],
      [[8, 9], 0.8, 0.5],
    ]);
    expect(filled(labelling)).toEqual([1, 2, 3, 4, 5, 6, 7, 9]);
  });

  it("moves evenly from picture to picture where holds of 3 and 2 frames alternate", () => {
    const line = place(padded(25), [
      [0, 0, 0.5],
      [12, 0.5, 0],
    ]);
    expectPoints(line, [
      [[0, 1, 2], 0, 0.5],
      [[3, 4], 0.1, 0.4],
      [[5, 6, 7], 0.2, 0.3],
      [[8, 9], 0.3, 0.2],
      [[10, 11], 0.4, 0.1],
      [[12, 13, 14], 0.5, 0],
    ]);
    expect(filled(line)).toHaveLength(13);

    // Keyframes on pictures 0, 2, 4 and 7 of a parabola: the fit finds the others on it.
    const curve = place(padded(25), [
      [0, 0, parabola(0)],
      [5, 0.2, parabola(2)],
      [10, 0.4, parabola(4)],
      [17, 0.7, parabola(7)],
    ]);
    expectPoints(curve, [
      [[3, 4], 0.1, parabola(1)],
      [[8, 9], 0.3, parabola(3)],
      [[12, 13, 14], 0.5, parabola(5)],
      [[15, 16], 0.6, parabola(6)],
    ]);
  });

  it("copies a Keyframe placed on any frame of a picture to its other frames", () => {
    const alone = place(padded(25), [[6, 0.3, 0.4]]);
    expect(filled(alone)).toEqual([5, 7]);
    expectPoints(alone, [[[5, 7], 0.3, 0.4]]);
    expect(alone.labels.get(5)).toEqual({
      state: "visible",
      point: { x: 0.3, y: 0.4 },
      source: "interpolated",
      mark: null,
    });
    expect(clearLabel(alone, 6).labels.size).toBe(0);

    // The path reaches the picture when it was filmed, whichever of its frames has the Keyframe.
    const path = place(padded(25), [
      [2, 0, 0],
      [11, 0.4, 0.8],
    ]);
    expectPoints(path, [
      [[0, 1], 0, 0],
      [[3, 4], 0.1, 0.2],
      [[5, 6, 7], 0.2, 0.4],
      [[8, 9], 0.3, 0.6],
      [[10], 0.4, 0.8],
    ]);

    const hidden = markOccluded(alone, 6, NOTHING);
    expect(hidden.labels.get(7)).toMatchObject({ state: "occluded", point: { x: 0.3, y: 0.4 } });
  });

  it("keeps several Keyframes on one picture, and bulk-accepted labels, as they are", () => {
    const labelling = place(padded(25), [
      [0, 0, 0.1],
      [5, 0.2, 0.1],
      [7, 0.3, 0.1],
      [10, 0.5, 0.1],
    ]);
    // The path arrives at the picture's first Keyframe and leaves from its last.
    expect(pointAt(labelling, 5)).toEqual({ x: 0.2, y: 0.1 });
    expect(pointAt(labelling, 6)).toEqual({ x: 0.2, y: 0.1 });
    expect(pointAt(labelling, 7)).toEqual({ x: 0.3, y: 0.1 });
    const withMark = mustMark(markEvent(labelling, 7, "bounce", NOTHING));
    expectPoints(withMark, [
      [[3, 4], 0.1, 0.1],
      [[8, 9], 0.4, 0.1],
    ]);

    const bulk: FrameLabel = {
      state: "visible",
      point: { x: 0.9, y: 0.9 },
      source: "bulk_accepted",
      mark: null,
    };
    const held = { ...padded(30), labels: new Map([[3, bulk]]) };
    const around = place(held, [
      [0, 0, 0],
      [4, 0.4, 0],
    ]);
    expect(around.labels.get(3)).toBe(bulk);
    expect(pointAt(around, 2)?.x).toBeCloseTo(0.2, 10);
  });

  it("copies a marked Keyframe without its mark, and fits each side apart", () => {
    const points: [number, number, number][] = [
      [0, 0, 0],
      [5, 0.2, 0.2],
      [10, 0.4, 0],
      [15, 0.6, 0.2],
    ];
    const open = place(padded(25), points);
    expect(pointAt(open, 3)?.y).not.toBeCloseTo(0.1, 3);

    const withMark = mustMark(markEvent(open, 5, "contact", NOTHING));
    expect(withMark.labels.get(5)?.mark).toBe("contact");
    for (const frame of [6, 7]) {
      expect(withMark.labels.get(frame)).toEqual({
        state: "visible",
        point: { x: 0.2, y: 0.2 },
        source: "interpolated",
        mark: null,
      });
    }
    expect(markCounts(withMark, LONG)).toEqual({ contact: 1, bounce: 0 });
    expectPoints(withMark, [[[3, 4], 0.1, 0.1]]);

    // A mark on any Keyframe of the picture stops the fit.
    const second = mustMark(markEvent(open, 7, "contact", NOTHING, { x: 0.2, y: 0.2 }));
    expect(second.labels.get(5)?.mark).toBeNull();
    expectPoints(second, [[[3, 4], 0.1, 0.1]]);
  });

  it("copies no absent Keyframe and fills no path next to one", () => {
    const before = place(padded(30), [
      [0, 0.1, 0.1],
      [6, 0.3, 0.1],
    ]);
    const labelling = markAbsent(before, 2, NOTHING);
    expect(filled(labelling)).toEqual([1, 7]);

    const unseen = markOccluded(padded(30), 2, NOTHING);
    expect(unseen.labels.get(2)?.point).toBeNull();
    expect(filled(unseen)).toEqual([]);
  });

  it("starts a picture at the clip's first frame, and copies to frames a resize adds", () => {
    const clip = { ...CLIP, start_frame: 11, end_frame: 12 };
    const labelling = place({ ...withClip(clip), repeats: new Set([11, 13, 15]) }, [
      [12, 0.2, 0.3],
    ]);
    expect(filled(labelling)).toEqual([]);
    const grown = mustMark(resizeClip(labelling, 11, { start_frame: 11, end_frame: 14 }));
    expect(filled(grown)).toEqual([13]);
    expect(pointAt(grown, 13)).toEqual({ x: 0.2, y: 0.3 });
  });

  it("leaves events-only clips alone", () => {
    const sparse = { ...withClip({ ...LONG, eventsOnly: true }), repeats: new Set([1, 2]) };
    const withMark = mustMark(markEvent(sparse, 0, "contact", HIDDEN, { x: 0.1, y: 0.2 }));
    expect([...withMark.labels.keys()]).toEqual([0]);
  });

  it("fills footage without repeats exactly as it did before they counted", () => {
    const points: [number, number, number][] = [
      [3, 0.11, 0.52],
      [7, 0.27, 0.31],
      [12, 0.43, 0.27],
      [16, 0.61, 0.44],
    ];
    for (const repeats of [undefined, new Set<number>()]) {
      const placed = place({ ...withClip(LONG), repeats }, points);
      const labelling = mustMark(markEvent(placed, 12, "bounce", NOTHING));
      // Recorded from the fill-in that interpolated by frame number.
      expect(filled(labelling).map((f) => [f, pointAt(labelling, f)])).toEqual([
        [4, { x: 0.15266666666666667, y: 0.45266666666666666 }],
        [5, { x: 0.19355555555555556, y: 0.3952222222222222 }],
        [6, { x: 0.23266666666666663, y: 0.3476666666666666 }],
        [8, { x: 0.3055555555555556, y: 0.28222222222222226 }],
        [9, { x: 0.3393333333333333, y: 0.2643333333333333 }],
        [10, { x: 0.37133333333333335, y: 0.25633333333333336 }],
        [11, { x: 0.40155555555555555, y: 0.25822222222222224 }],
        [13, { x: 0.475, y: 0.3125 }],
        [14, { x: 0.52, y: 0.355 }],
        [15, { x: 0.5650000000000001, y: 0.3975 }],
      ]);
    }
  });
});

describe("marks and tags", () => {
  it("toggles and replaces marks, promoting filled points to Keyframes", () => {
    const labelling = place(withClip(LONG), [
      [0, 0.1, 0.1],
      [4, 0.5, 0.5],
    ]);
    const contact = mustMark(markEvent(labelling, 4, "contact", NOTHING));
    expect(contact.labels.get(4)?.mark).toBe("contact");
    expect(mustMark(markEvent(contact, 4, "bounce", NOTHING)).labels.get(4)?.mark).toBe("bounce");
    expect(mustMark(markEvent(contact, 4, "contact", NOTHING)).labels.get(4)?.mark).toBeNull();
    const promoted = mustMark(markEvent(labelling, 2, "contact", HIDDEN));
    expect(promoted.labels.get(2)).toEqual({
      state: "visible",
      point: pointAt(labelling, 2),
      source: "changed",
      mark: "contact",
    });
    expect(markEvent(labelling, 9, "contact", NOTHING)).toMatch(/click the ball/);
    expect(markEvent(markAbsent(labelling, 9, NOTHING), 9, "contact", NOTHING)).toMatch(/absent/);
    // Moving a marked Keyframe keeps its mark; marking it absent drops it.
    expect(placePoint(contact, 4, { x: 0.6, y: 0.6 }, NOTHING).labels.get(4)?.mark).toBe("contact");
    expect(markAbsent(contact, 4, NOTHING).labels.get(4)?.mark).toBeNull();
  });

  it("places visible and hidden events in a single edit, ignoring proposals for hidden points", () => {
    const before = withEventsChecked(withClip(), 10, true);
    const visible = mustMark(markEvent(before, 10, "bounce", HIDDEN, PROPOSAL.point));
    expect(visible.labels.get(10)).toEqual({
      state: "visible",
      point: PROPOSAL.point,
      source: "changed",
      mark: "bounce",
    });
    expect(checked(visible)).toEqual([false]);
    expect(undo(commit(startHistory(before), visible)).present).toEqual(before);
    const hidden = mustMark(markEvent(visible, 13, "contact", SEEN, "occluded"));
    expect(hidden.labels.get(13)).toEqual({
      state: "occluded",
      point: null,
      source: "changed",
      mark: "contact",
    });
    expect(markEvent(hidden, 13, "contact", SEEN, "occluded")).toBe(hidden);
  });

  it("toggles a clip's tags, kept sorted", () => {
    const labelling = withClip();
    const serve = toggleTag(labelling, labelling.clips[0]!, "serve");
    const both = toggleTag(serve, serve.clips[0]!, "fast");
    expect(both.clips[0]?.tags).toEqual(["fast", "serve"]);
    expect(toggleTag(both, both.clips[0]!, "serve").clips[0]?.tags).toEqual(["fast"]);
  });
});

describe("clips", () => {
  it("leaves events-only footage sparse across edits, proposal review and resize", () => {
    const sparse = { ...CLIP, eventsOnly: true };
    const labelling = place(withClip(sparse), [
      [10, 0.2, 0.4],
      [13, 0.3, 0.8],
    ]);
    expect(filled(labelling)).toEqual([]);
    const review = {
      proposals: [PROPOSAL, PROPOSAL, PROPOSAL, PROPOSAL],
      suspectIndices: new Set<number>(),
    };
    expect(bulkAccept(labelling, sparse, review)).toBe(labelling);
    const grown = mustMark(resizeClip(labelling, 10, { start_frame: 9, end_frame: 13 }));
    expect(grown.clips[0]?.eventsOnly).toBe(true);
    expect(filled(grown)).toEqual([]);
    const plan = syncPlan(withClip(), labelling, () => false);
    expect(plan.deleteClips).toEqual([10]);
    expect(plan.addClips).toEqual([{ start_frame: 10, end_frame: 13, eventsOnly: true }]);
    expect(plan.frames).toHaveLength(2);
    expect(syncPlan(labelling, grown).resizeClips).toEqual([
      { from_start: 10, clip: { start_frame: 9, end_frame: 13 } },
    ]);
  });

  it("refuses overlaps, reversed and over-long clips", () => {
    const labelling = withClip();
    expect(addClip(labelling, { start_frame: 13, end_frame: 20 })).toMatch(/overlap/);
    expect(addClip(labelling, { start_frame: 30, end_frame: 20 })).toMatch(/before it starts/);
    expect(addClip(labelling, { start_frame: 100, end_frame: 4000 })).toMatch(/at most/);
    const added = addClip(labelling, { start_frame: 0, end_frame: 2 });
    expect(typeof added === "string" ? added : added.clips).toEqual([
      { start_frame: 0, end_frame: 2, tags: [], eventsOnly: false, eventsChecked: false },
      CLIP,
    ]);
  });

  it("counts labelled frames, finishes when all are labelled, and deletes labels with a clip", () => {
    let labelling = withClip();
    for (const frame of [10, 11, 12]) labelling = accept(labelling, frame, NOTHING);
    expect(labelledCount(labelling, CLIP)).toBe(3);
    expect(isFinished(labelling, CLIP)).toBe(false);
    expect(isFinished(accept(labelling, 13, NOTHING), CLIP)).toBe(true);
    expect(deleteClip(labelling, 10)).toEqual({ clips: [], labels: new Map() });
  });

  it("resizes a clip, keeping its tags and dropping the labels left outside", () => {
    const tagged = toggleTag(withClip(LONG), LONG, "serve");
    const labelling = place(tagged, [
      [2, 0.1, 0.1],
      [6, 0.5, 0.5],
    ]);
    const shrunk = { start_frame: 0, end_frame: 4 };
    expect(labelsOutside(labelling, LONG, shrunk)).toBe(2);
    const resized = mustMark(resizeClip(labelling, 0, shrunk));
    expect(resized.clips).toEqual([
      { ...shrunk, tags: ["serve"], eventsOnly: false, eventsChecked: false },
    ]);
    expect([...resized.labels.keys()].toSorted((a, b) => a - b)).toEqual([2]);
    const grown = mustMark(resizeClip(resized, 0, { start_frame: 0, end_frame: 3599 }));
    expect(grown.clips[0]?.end_frame).toBe(3599);
    expect(grown.labels).toEqual(resized.labels);
  });

  it("refuses a resize onto another clip, past the longest clip, or of a missing clip", () => {
    const labelling = mustMark(addClip(withClip(), { start_frame: 20, end_frame: 25 }));
    expect(resizeClip(labelling, 10, { start_frame: 10, end_frame: 20 })).toMatch(/overlap/);
    expect(resizeClip(labelling, 10, { start_frame: 10, end_frame: 3610 })).toMatch(/at most/);
    expect(resizeClip(labelling, 11, { start_frame: 11, end_frame: 12 })).toMatch(/No Label Clip/);
    expect(resizeClip(labelling, 10, { start_frame: 10, end_frame: 13 })).toBe(labelling);
  });

  it("advances within the clip and finds the next unlabelled frame, wrapping", () => {
    const labelling = accept(accept(withClip(), 10, NOTHING), 12, NOTHING);
    expect(advance(CLIP, 12)).toBe(13);
    expect(advance(CLIP, 13)).toBe(13);
    expect(nextUnlabelled(labelling, CLIP, 10)).toBe(11);
    expect(nextUnlabelled(labelling, CLIP, 13)).toBe(11);
    expect(nextUnlabelled(labelling, CLIP, 0)).toBe(11);
    expect(
      nextUnlabelled(accept(accept(labelling, 11, NOTHING), 13, NOTHING), CLIP, 10),
    ).toBeNull();
  });
});

function checked(labelling: Labelling): boolean[] {
  return labelling.clips.map((c) => c.eventsChecked);
}

/** A checked clip 10–13 with a contact at 10, and a checked clip 20–25 with no marks. */
function marked(): Labelling {
  const contact = mustMark(markEvent(place(withClip(), [[10, 0.1, 0.1]]), 10, "contact", NOTHING));
  const both = mustMark(addClip(contact, { start_frame: 20, end_frame: 25 }));
  return withEventsChecked(withEventsChecked(both, 10, true), 20, true);
}

describe("checking a clip's events", () => {
  it("counts a clip's marks", () => {
    const labelling = mustMark(markEvent(place(marked(), [[12, 0.2, 0.2]]), 12, "bounce", NOTHING));
    expect(markCounts(labelling, CLIP)).toEqual({ contact: 1, bounce: 1 });
    expect(markCounts(labelling, { start_frame: 20, end_frame: 25 })).toEqual({
      contact: 0,
      bounce: 0,
    });
  });

  it("keeps the check when the ball moves, and clears only its clip's when a mark changes", () => {
    const labelling = marked();
    expect(checked(placePoint(labelling, 10, { x: 0.4, y: 0.4 }, NOTHING))).toEqual([true, true]);
    expect(checked(markOccluded(labelling, 10, NOTHING))).toEqual([true, true]);
    expect(checked(markAbsent(labelling, 10, NOTHING))).toEqual([false, true]);
    expect(checked(clearLabel(labelling, 10))).toEqual([false, true]);
    expect(checked(mustMark(markEvent(labelling, 10, "bounce", NOTHING)))).toEqual([false, true]);
    const point = placePoint(labelling, 21, { x: 0.3, y: 0.3 }, NOTHING);
    expect(checked(mustMark(markEvent(point, 21, "contact", NOTHING)))).toEqual([true, false]);
  });

  it("clears the check when the clip's frames move", () => {
    const labelling = marked();
    expect(
      checked(mustMark(resizeClip(labelling, 10, { start_frame: 10, end_frame: 14 }))),
    ).toEqual([false, true]);
  });

  it("sends the check last, and only where the server's differs", () => {
    const saved = withClip();
    const checkedClip = withEventsChecked(saved, 10, true);
    expect(syncPlan(saved, checkedClip).eventsChecked).toEqual([
      { start_frame: 10, events_checked: true },
    ]);
    expect(syncPlan(checkedClip, checkedClip).eventsChecked).toEqual([]);
    // A mark sent in the same plan clears the server's check, so it is sent again.
    const remarked = withEventsChecked(
      mustMark(markEvent(place(checkedClip, [[11, 0.1, 0.1]]), 11, "bounce", NOTHING)),
      10,
      true,
    );
    expect(syncPlan(checkedClip, remarked).eventsChecked).toEqual([
      { start_frame: 10, events_checked: true },
    ]);
    // An added clip starts unchecked on the server.
    expect(syncPlan(deleteClip(checkedClip, 10), checkedClip).eventsChecked).toEqual([
      { start_frame: 10, events_checked: true },
    ]);
    // Unchecking a kept clip is sent; a mark change that already cleared it needs nothing.
    expect(syncPlan(checkedClip, saved).eventsChecked).toEqual([
      { start_frame: 10, events_checked: false },
    ]);
    const unmarked = mustMark(
      markEvent(place(checkedClip, [[11, 0.1, 0.1]]), 11, "bounce", NOTHING),
    );
    expect(syncPlan(checkedClip, unmarked).eventsChecked).toEqual([]);
  });

  it("unchecks the saved clip when a sent chunk changes one of its marks", () => {
    const saved = withEventsChecked(place(withClip(), [[11, 0.1, 0.1]]), 10, true);
    const next = mustMark(markEvent(saved, 11, "contact", NOTHING));
    expect(checked(withFramesFrom(saved, next, [12]))).toEqual([true]);
    expect(checked(withFramesFrom(saved, next, [11]))).toEqual([false]);
  });
});

describe("syncing to the server", () => {
  it("sends only changed frames, and clip changes first", () => {
    const saved = accept(withClip(), 10, SEEN);
    const next = clearLabel(markAbsent(saved, 11, NOTHING), 10);
    expect(syncPlan(saved, next)).toEqual({
      deleteClips: [],
      resizeClips: [],
      addClips: [],
      clipTags: [],
      frames: [
        { frame: 10, label: null },
        {
          frame: 11,
          label: { state: "absent", point: null, kind: "keyframe", mark: null, consulted: true },
        },
      ],
      eventsChecked: [],
    });
    expect(syncPlan(next, next)).toEqual({
      deleteClips: [],
      resizeClips: [],
      addClips: [],
      clipTags: [],
      frames: [],
      eventsChecked: [],
    });
  });

  it("sends filled frames as interpolated, marks, and promotions to Keyframes", () => {
    const saved = place(withClip(LONG), [[0, 0.1, 0.1]]);
    const next = mustMark(
      markEvent(placePoint(saved, 2, { x: 0.3, y: 0.3 }, NOTHING), 2, "contact", NOTHING),
    );
    expect(syncPlan(saved, next).frames).toEqual([
      {
        frame: 1,
        label: {
          state: "visible",
          point: { x: expect.closeTo(0.2), y: expect.closeTo(0.2) },
          kind: "interpolated",
          mark: null,
          consulted: true,
        },
      },
      {
        frame: 2,
        label: {
          state: "visible",
          point: { x: 0.3, y: 0.3 },
          kind: "keyframe",
          mark: "contact",
          consulted: true,
        },
      },
    ]);
    const promoted = accept(next, 1, NOTHING);
    expect(syncPlan(next, promoted).frames).toEqual([
      { frame: 1, label: expect.objectContaining({ kind: "keyframe" }) },
    ]);
  });

  it("sends changed tags, including a new clip's, after adding it", () => {
    const saved = withClip();
    const tagged = toggleTag(saved, saved.clips[0]!, "lob_top");
    expect(syncPlan(saved, tagged).clipTags).toEqual([{ start_frame: 10, tags: ["lob_top"] }]);
    const deleted = deleteClip(tagged, 10);
    expect(syncPlan(deleted, tagged)).toEqual({
      deleteClips: [],
      resizeClips: [],
      addClips: [{ start_frame: 10, end_frame: 13 }],
      clipTags: [{ start_frame: 10, tags: ["lob_top"] }],
      frames: [],
      eventsChecked: [],
    });
  });

  it("lets a deleted clip's labels go with it, and re-sends them when it comes back", () => {
    const saved = accept(withClip(), 10, SEEN);
    const deleted = deleteClip(saved, 10);
    expect(syncPlan(saved, deleted)).toEqual({
      deleteClips: [10],
      resizeClips: [],
      addClips: [],
      clipTags: [],
      frames: [],
      eventsChecked: [],
    });
    expect(syncPlan(deleted, saved)).toEqual({
      deleteClips: [],
      resizeClips: [],
      addClips: [{ start_frame: 10, end_frame: 13 }],
      clipTags: [],
      frames: [
        {
          frame: 10,
          label: {
            state: "visible",
            point: PROPOSAL.point,
            kind: "keyframe",
            mark: null,
            consulted: true,
          },
        },
      ],
      eventsChecked: [],
    });
  });

  it("sends a resize, letting labels outside go with it and restoring them on undo", () => {
    const saved = place(withClip(LONG), [
      [2, 0.1, 0.1],
      [30, 0.5, 0.5],
    ]);
    const history = commit(
      startHistory(saved),
      mustMark(resizeClip(saved, 0, { start_frame: 0, end_frame: 9 })),
    );
    // Frames 10 to 30 go with the resize on the server; the fill left without Keyframe 30 is
    // cleared like any other.
    expect(syncPlan(saved, history.present)).toEqual({
      deleteClips: [],
      resizeClips: [{ from_start: 0, clip: { start_frame: 0, end_frame: 9 } }],
      addClips: [],
      clipTags: [],
      frames: [3, 4, 5, 6, 7, 8, 9].map((frame) => ({ frame, label: null })),
      eventsChecked: [],
    });
    const restored = syncPlan(history.present, undo(history).present);
    expect(restored.resizeClips).toEqual([
      { from_start: 0, clip: { start_frame: 0, end_frame: 40 } },
    ]);
    expect(restored.frames.map((f) => f.frame)).toEqual([...Array(28).keys()].map((i) => i + 3));
  });

  it("keeps a resized clip's tags, and sends a grow onto a neighbour's old frames as re-adds", () => {
    const saved = mustMark(
      addClip(toggleTag(withClip(), CLIP, "fast"), { start_frame: 20, end_frame: 30 }),
    );
    const moved = mustMark(resizeClip(saved, 10, { start_frame: 12, end_frame: 15 }));
    expect(syncPlan(saved, moved)).toMatchObject({
      resizeClips: [{ from_start: 10, clip: { start_frame: 12, end_frame: 15 } }],
      clipTags: [],
    });
    const shrunk = mustMark(resizeClip(saved, 20, { start_frame: 25, end_frame: 30 }));
    const next = mustMark(resizeClip(shrunk, 10, { start_frame: 10, end_frame: 22 }));
    expect(syncPlan(saved, next)).toMatchObject({
      deleteClips: [10, 20],
      resizeClips: [],
      addClips: [
        { start_frame: 10, end_frame: 22 },
        { start_frame: 25, end_frame: 30 },
      ],
      clipTags: [{ start_frame: 10, tags: ["fast"] }],
    });
  });

  it("sends a clip replaced by two as a delete and two adds", () => {
    const saved = withClip(LONG);
    const next = mustMark(
      addClip(withClip({ ...LONG, end_frame: 10 }), {
        start_frame: 20,
        end_frame: 30,
      }),
    );
    const plan = syncPlan(saved, next);
    expect(plan.deleteClips).toEqual([0]);
    expect(plan.resizeClips).toEqual([]);
    expect(plan.addClips).toEqual([
      { start_frame: 0, end_frame: 10 },
      { start_frame: 20, end_frame: 30 },
    ]);
  });

  it("moves the baseline on by the frames a request saved", () => {
    const saved = withClip();
    const next = markAbsent(accept(saved, 10, SEEN), 11, NOTHING);
    const half = withFramesFrom(saved, next, [10]);
    expect(syncPlan(half, next).frames.map((f) => f.frame)).toEqual([11]);
  });

  it("includes proposal_model only on consulted frames with a loaded model", () => {
    const saved = withClip();
    const next = markAbsent(markAbsent(accept(saved, 10, SEEN), 11, NOTHING), 12, HIDDEN);
    const plan = syncPlan(
      saved,
      next,
      (frame) => frame !== 12,
      (frame) => (frame === 11 ? null : "wasb-sbdt/pickleball-v1"),
    );
    expect(plan.frames).toEqual([
      {
        frame: 10,
        label: {
          state: "visible",
          point: PROPOSAL.point,
          kind: "keyframe",
          mark: null,
          consulted: true,
          proposal_model: "wasb-sbdt/pickleball-v1",
        },
      },
      {
        frame: 11,
        label: { state: "absent", point: null, kind: "keyframe", mark: null, consulted: true },
      },
      {
        frame: 12,
        label: { state: "absent", point: null, kind: "keyframe", mark: null, consulted: false },
      },
    ]);
  });

  it("reads the server's clips, labels and tags", () => {
    const labelling = fromServer({
      segments: [],
      test_video: "none",
      test_video_match: null,
      other_matches: 0,
      clips: [
        {
          start_frame: 10,
          end_frame: 13,
          camera_view: "main",
          finished: false,
          tags: ["serve", "fast"],
          split: "train",
          events_only: false,
          events_checked: true,
          labels: [
            {
              frame: 10,
              state: "visible",
              point: { x: 0.1, y: 0.1 },
              source: "confirmed",
              proposal: null,
              proposal_model: "m",
              mark: "contact",
            },
            {
              frame: 11,
              state: "visible",
              point: { x: 0.2, y: 0.2 },
              source: "interpolated",
              proposal: null,
              proposal_model: "m",
              mark: null,
            },
          ],
        },
      ],
    });
    expect(labelling.clips).toEqual([{ ...CLIP, tags: ["fast", "serve"], eventsChecked: true }]);
    expect(labelling.labels.get(10)).toEqual({
      state: "visible",
      point: { x: 0.1, y: 0.1 },
      source: "confirmed",
      mark: "contact",
    });
    expect(labelling.labels.get(11)?.source).toBe("interpolated");
  });
});

function clears(from: number, count: number) {
  return Array.from({ length: count }, (_, i) => ({ frame: from + i, label: null }));
}

describe("framesByClip", () => {
  it("groups frames by Label Clip, with frames outside every clip on their own", () => {
    const labelling = addClip(withClip(), { ...CLIP, start_frame: 14, end_frame: 20 });
    if (typeof labelling === "string") throw new Error(labelling);
    const groups = framesByClip(labelling, [...clears(5, 2), ...clears(12, 4), ...clears(30, 1)]);
    expect(groups.map((g) => [g.clip?.start_frame, g.frames.map((f) => f.frame)])).toEqual([
      [undefined, [5, 6]],
      [10, [12, 13]],
      [14, [14, 15]],
      [undefined, [30]],
    ]);
  });

  it("sends at most MAX_CLIP_FRAMES frames together and drops none", () => {
    const frames = clears(100, MAX_CLIP_FRAMES + 5);
    const groups = framesByClip(withClip(), frames);
    expect(groups.map((g) => g.frames.length)).toEqual([MAX_CLIP_FRAMES, 5]);
    expect(groups.flatMap((g) => g.frames)).toEqual(frames);
  });
});
