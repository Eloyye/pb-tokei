import { describe, expect, it } from "vitest";
import { type FrameLabel, type Labelling, MAX_CLIP_FRAMES } from "./ballLabels";
import {
  binStates,
  dragTo,
  drawDrag,
  FRAME_STATES,
  type FrameState,
  frameStates,
  freeSpan,
  resizeDrag,
  roomAround,
  snapTargets,
} from "./ballTimeline";
import { snapEdgeFrame } from "./timeline";

const SEGMENTS = [
  { start_frame: 100, end_frame: 200 },
  { start_frame: 300, end_frame: 10_000 },
];
const CLIPS = [
  { start_frame: 120, end_frame: 140 },
  { start_frame: 170, end_frame: 180 },
];

function range(start_frame: number, end_frame: number) {
  return { start_frame, end_frame };
}

function names(states: Uint8Array): FrameState[] {
  return [...states].map((i) => FRAME_STATES[i]!);
}

describe("room for a Label Clip", () => {
  it("is the segment between the neighbouring clips, and none on a clip or off a segment", () => {
    expect(roomAround(SEGMENTS, CLIPS, 150)).toEqual(range(141, 169));
    expect(roomAround(SEGMENTS, CLIPS, 110)).toEqual(range(100, 119));
    expect(roomAround(SEGMENTS, CLIPS, 190)).toEqual(range(181, 200));
    expect(roomAround(SEGMENTS, CLIPS, 130)).toBeNull();
    expect(roomAround(SEGMENTS, CLIPS, 250)).toBeNull();
    expect(roomAround(SEGMENTS, CLIPS, 130, 120)).toEqual(range(100, 169));
  });

  it("caps a double-click's clip at the longest clip, centred on the frame where it fits", () => {
    expect(freeSpan(SEGMENTS, CLIPS, 150)).toEqual(range(141, 169));
    expect(freeSpan(SEGMENTS, CLIPS, 5000)).toEqual(range(3200, 3200 + MAX_CLIP_FRAMES - 1));
    expect(freeSpan(SEGMENTS, CLIPS, 400)).toEqual(range(300, 300 + MAX_CLIP_FRAMES - 1));
    expect(freeSpan(SEGMENTS, CLIPS, 9990)).toEqual(range(10_001 - MAX_CLIP_FRAMES, 10_000));
    expect(freeSpan(SEGMENTS, CLIPS, 250)).toBeNull();
  });
});

describe("dragging a clip edge", () => {
  it("clamps a drawn clip to its room and the longest clip, either way from the press", () => {
    const room = roomAround(SEGMENTS, CLIPS, 150)!;
    expect(dragTo(drawDrag(room, 150), 160)).toEqual(range(150, 160));
    expect(dragTo(drawDrag(room, 150), 175)).toEqual(range(150, 169));
    expect(dragTo(drawDrag(room, 150), 90)).toEqual(range(141, 150));
    const long = roomAround(SEGMENTS, CLIPS, 400)!;
    expect(dragTo(drawDrag(long, 400), 9000)).toEqual(range(400, 400 + MAX_CLIP_FRAMES - 1));
  });

  it("clamps a resized edge to the neighbours and never past the other edge", () => {
    const clip = CLIPS[0]!;
    const room = roomAround(SEGMENTS, CLIPS, clip.start_frame, clip.start_frame)!;
    expect(dragTo(resizeDrag(room, clip, "end"), 200)).toEqual(range(120, 169));
    expect(dragTo(resizeDrag(room, clip, "end"), 50)).toEqual(range(120, 120));
    expect(dragTo(resizeDrag(room, clip, "start"), 0)).toEqual(range(100, 140));
    expect(dragTo(resizeDrag(room, clip, "start"), 160)).toEqual(range(140, 140));
  });

  it("snaps an edge onto the line of a segment, a neighbour or the playhead", () => {
    const end = snapTargets("end", SEGMENTS, CLIPS, 160, 120);
    const start = snapTargets("start", SEGMENTS, CLIPS, 160, 120);
    // An end edge dropped near a neighbour's start ends the frame before it.
    expect(snapEdgeFrame(169.6, end, 10).frame).toBe(169);
    expect(snapEdgeFrame(160.3, start, 10).frame).toBe(160);
    expect(snapEdgeFrame(140.9, end, 10).frame).toBe(140);
    expect(snapEdgeFrame(141.2, end, 10).frame).toBe(141);
  });
});

function label(state: FrameLabel["state"], source: FrameLabel["source"]): FrameLabel {
  return { state, point: state === "absent" ? null : { x: 0.5, y: 0.5 }, source, mark: null };
}

describe("frame states", () => {
  const labelling: Labelling = {
    clips: [{ start_frame: 10, end_frame: 16, tags: [], eventsOnly: false, eventsChecked: false }],
    labels: new Map([
      [10, label("visible", "changed")],
      [11, label("visible", "interpolated")],
      [12, label("occluded", "interpolated")],
      [13, label("absent", "confirmed")],
      [16, label("visible", "bulk_accepted")],
    ]),
  };
  const clip = { start_frame: 10, end_frame: 16 };

  it("gives each frame its state, with unlabelled Suspect Frames marked", () => {
    expect(names(frameStates(labelling, clip, new Set([0, 5])))).toEqual([
      "keyframe",
      "filled",
      "occluded",
      "absent",
      "unlabelled",
      "suspect",
      "filled",
    ]);
  });

  it("marks unlabelled frames by what Accept preview says bulk accept will give them", () => {
    const accepting = new Map<number, FrameLabel>([
      [14, label("absent", "bulk_accepted")],
      [15, label("visible", "bulk_accepted")],
      // A labelled frame keeps its own state.
      [10, label("absent", "bulk_accepted")],
    ]);
    expect(names(frameStates(labelling, clip, new Set(), accepting))).toEqual([
      "keyframe",
      "filled",
      "occluded",
      "absent",
      "accept_absent",
      "accept_ball",
      "filled",
    ]);
  });

  it("shows the most important state where a pixel covers several frames", () => {
    const states = frameStates(labelling, clip, new Set([5]));
    expect(names(binStates(states, 0, 7, 2))).toEqual(["absent", "suspect"]);
    expect(names(binStates(states, 0, 4, 2))).toEqual(["filled", "absent"]);
    expect(names(binStates(states, 0, 2, 4))).toEqual(["keyframe", "keyframe", "filled", "filled"]);
  });
});
