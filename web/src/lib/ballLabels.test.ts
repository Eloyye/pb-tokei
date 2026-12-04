import { describe, expect, it } from "vitest";
import type { BallProposal } from "../api/client";
import {
  accept,
  addClip,
  advance,
  clearLabel,
  deleteClip,
  fromServer,
  isFinished,
  type Labelling,
  labelledCount,
  markAbsent,
  markOccluded,
  nextUnlabelled,
  placePoint,
  syncPlan,
} from "./ballLabels";

const PROPOSAL: BallProposal = { point: { x: 0.5, y: 0.25 }, confidence: 0.9 };
const CLIP = { start_frame: 10, end_frame: 13 };

function withClip(): Labelling {
  const result = addClip({ clips: [], labels: new Map() }, CLIP);
  if (typeof result === "string") throw new Error(result);
  return result;
}

describe("labelling a frame", () => {
  it("accepts the proposal as a confirmed visible point, or absent without a detection", () => {
    const labelling = accept(accept(withClip(), 10, PROPOSAL), 11, null);
    expect(labelling.labels.get(10)).toEqual({
      state: "visible",
      point: PROPOSAL.point,
      source: "confirmed",
    });
    expect(labelling.labels.get(11)).toEqual({ state: "absent", point: null, source: "confirmed" });
  });

  it("keeps an existing label when accepting, so A only moves on", () => {
    const placed = placePoint(withClip(), 10, { x: 0.1, y: 0.2 }, PROPOSAL);
    expect(accept(placed, 10, PROPOSAL)).toBe(placed);
    expect(placed.labels.get(10)?.source).toBe("changed");
  });

  it("marks occluded with the shown point as the estimate, and absent with no point", () => {
    const occluded = markOccluded(withClip(), 10, PROPOSAL);
    expect(occluded.labels.get(10)).toEqual({
      state: "occluded",
      point: PROPOSAL.point,
      source: "changed",
    });
    const moved = markOccluded(placePoint(withClip(), 11, { x: 0.3, y: 0.3 }, null), 11, null);
    expect(moved.labels.get(11)?.point).toEqual({ x: 0.3, y: 0.3 });
    expect(markAbsent(withClip(), 12, PROPOSAL).labels.get(12)).toEqual({
      state: "absent",
      point: null,
      source: "changed",
    });
  });

  it("ignores frames outside every clip and clears labels", () => {
    const labelling = withClip();
    expect(accept(labelling, 20, PROPOSAL)).toBe(labelling);
    const cleared = clearLabel(accept(labelling, 10, PROPOSAL), 10);
    expect(cleared.labels.size).toBe(0);
    expect(clearLabel(cleared, 10)).toBe(cleared);
  });
});

describe("clips", () => {
  it("refuses overlaps, reversed and over-long clips", () => {
    const labelling = withClip();
    expect(addClip(labelling, { start_frame: 13, end_frame: 20 })).toMatch(/overlap/);
    expect(addClip(labelling, { start_frame: 30, end_frame: 20 })).toMatch(/before it starts/);
    expect(addClip(labelling, { start_frame: 100, end_frame: 4000 })).toMatch(/at most/);
    const added = addClip(labelling, { start_frame: 0, end_frame: 2 });
    expect(typeof added === "string" ? added : added.clips).toEqual([
      { start_frame: 0, end_frame: 2 },
      CLIP,
    ]);
  });

  it("counts labelled frames, finishes when all are labelled, and deletes labels with a clip", () => {
    let labelling = withClip();
    for (const frame of [10, 11, 12]) labelling = accept(labelling, frame, null);
    expect(labelledCount(labelling, CLIP)).toBe(3);
    expect(isFinished(labelling, CLIP)).toBe(false);
    expect(isFinished(accept(labelling, 13, null), CLIP)).toBe(true);
    expect(deleteClip(labelling, 10)).toEqual({ clips: [], labels: new Map() });
  });

  it("advances within the clip and finds the next unlabelled frame, wrapping", () => {
    const labelling = accept(accept(withClip(), 10, null), 12, null);
    expect(advance(CLIP, 12)).toBe(13);
    expect(advance(CLIP, 13)).toBe(13);
    expect(nextUnlabelled(labelling, CLIP, 10)).toBe(11);
    expect(nextUnlabelled(labelling, CLIP, 13)).toBe(11);
    expect(nextUnlabelled(labelling, CLIP, 0)).toBe(11);
    expect(nextUnlabelled(accept(accept(labelling, 11, null), 13, null), CLIP, 10)).toBeNull();
  });
});

describe("syncing to the server", () => {
  it("sends only changed frames, and clip changes first", () => {
    const saved = accept(withClip(), 10, PROPOSAL);
    const next = clearLabel(markAbsent(saved, 11, null), 10);
    expect(syncPlan(saved, next)).toEqual({
      deleteClips: [],
      addClips: [],
      frames: [
        { frame: 10, label: null },
        { frame: 11, label: { state: "absent", point: null } },
      ],
    });
    expect(syncPlan(next, next)).toEqual({ deleteClips: [], addClips: [], frames: [] });
  });

  it("lets a deleted clip's labels go with it, and re-sends them when it comes back", () => {
    const saved = accept(withClip(), 10, PROPOSAL);
    const deleted = deleteClip(saved, 10);
    expect(syncPlan(saved, deleted)).toEqual({ deleteClips: [10], addClips: [], frames: [] });
    expect(syncPlan(deleted, saved)).toEqual({
      deleteClips: [],
      addClips: [CLIP],
      frames: [{ frame: 10, label: { state: "visible", point: PROPOSAL.point } }],
    });
  });

  it("reads the server's clips and labels", () => {
    const labelling = fromServer({
      segments: [],
      clips: [
        {
          ...CLIP,
          finished: false,
          labels: [
            { frame: 10, state: "absent", point: null, source: "confirmed", proposal: null },
          ],
        },
      ],
    });
    expect(labelling.clips).toEqual([CLIP]);
    expect(labelling.labels.get(10)).toEqual({ state: "absent", point: null, source: "confirmed" });
  });
});
