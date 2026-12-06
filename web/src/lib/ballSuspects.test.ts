import { describe, expect, it } from "vitest";
import type { BallProposal } from "../api/client";
import { suspectFrameIndices } from "./ballSuspects";

const HD = { width: 1920, height: 1080 };
const CENTRE = 10;

function proposal(x: number, y: number, confidence = 1): BallProposal {
  return { point: { x: x / HD.width, y: y / HD.height }, confidence };
}

function path(yAt: (t: number) => number): (BallProposal | null)[] {
  return Array.from({ length: 21 }, (_, i) => {
    const t = i - CENTRE;
    return proposal(960 + 8 * t, 540 + yAt(t));
  });
}

describe("suspectFrameIndices", () => {
  it("keeps a clean parabola, even when its apparent direction changes rapidly at the apex", () => {
    expect(
      suspectFrameIndices(
        path((t) => 5 * t * t),
        HD,
      ),
    ).toEqual(new Set());
  });

  it("flags a lone proposal off the parabolic path", () => {
    const proposals = path((t) => t * t);
    proposals[CENTRE] = proposal(960, 555);

    expect(suspectFrameIndices(proposals, HD)).toEqual(new Set([10]));
  });

  it("scales the eight-pixel tolerance to the source height", () => {
    const picture = { width: 1280, height: 720 };
    const proposals = path((t) => t * t);
    proposals[CENTRE] = proposal(960, 548);
    expect(suspectFrameIndices(proposals, HD)).toEqual(new Set());
    expect(suspectFrameIndices(proposals, picture)).toEqual(new Set());

    proposals[CENTRE] = proposal(960, 548.1);
    expect(suspectFrameIndices(proposals, picture)).toEqual(new Set([10]));
  });

  it("measures horizontal error in pixels at the source aspect ratio", () => {
    const proposals = path(() => 0);
    proposals[CENTRE] = proposal(969, 540);

    expect(suspectFrameIndices(proposals, HD)).toEqual(new Set([10]));
    expect(suspectFrameIndices(proposals, { width: 1440, height: 1080 })).toEqual(new Set());
  });

  it("flags both sides of each detection boundary in a gap", () => {
    const proposals = path(() => 0);
    proposals.fill(null, 8, 13);

    expect(suspectFrameIndices(proposals, HD)).toEqual(new Set([7, 8, 12, 13]));
  });

  it("flags a single missed detection and its neighbours", () => {
    const proposals = path(() => 0);
    proposals[CENTRE] = null;

    expect(suspectFrameIndices(proposals, HD)).toEqual(new Set([9, 10, 11]));
  });

  it("flags a missed detection at either edge of the clip", () => {
    const proposals = path(() => 0);
    proposals[0] = null;
    proposals[20] = null;

    expect(suspectFrameIndices(proposals, HD)).toEqual(new Set([0, 1, 19, 20]));
  });

  it("keeps an entirely undetected clip eligible for bulk acceptance", () => {
    expect(suspectFrameIndices([null, null, null], HD)).toEqual(new Set());
  });

  it("flags confidence below 0.7, including at a clip edge", () => {
    const proposals = path(() => 0);
    proposals[0] = proposal(880, 540, 0.69);
    proposals[CENTRE] = proposal(960, 540, 0.7);

    expect(suspectFrameIndices(proposals, HD)).toEqual(new Set([0]));
  });

  it("flags the three frames on each side of a sharp turn as well as the turn itself", () => {
    expect(
      suspectFrameIndices(
        path((t) => 6 * Math.abs(t)),
        HD,
      ),
    ).toEqual(new Set([7, 8, 9, 10, 11, 12, 13]));
  });
});
