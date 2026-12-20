import { describe, expect, it } from "vitest";
import type { LabelClip } from "./ballLabels";
import { nextFootage, nextUnchecked } from "./eventReview";

const range = (start_frame: number, end_frame: number) => ({ start_frame, end_frame });

describe("nextFootage", () => {
  it.each([
    [600, 609],
    [601, 609],
    [599, 608],
  ])("caps a gap of %i frames at ten seconds", (length, end) => {
    expect(nextFootage([range(10, 900)], [range(10 + length, 900)])).toEqual(range(10, end));
  });

  const segments = [range(0, 99), range(110, 199)];
  it("stays in one segment and skips a covered prefix", () => {
    expect(nextFootage(segments, [range(0, 49)])).toEqual(range(50, 99));
    expect(nextFootage(segments, [range(0, 49), range(50, 99)])).toEqual(range(110, 199));
    expect(nextFootage(segments, [range(0, 115), range(130, 180)])).toEqual(range(116, 129));
  });
  it("stops once no footage remains", () => {
    expect(nextFootage(segments, segments)).toBeUndefined();
    expect(nextFootage([], [])).toBeUndefined();
  });
});

describe("nextUnchecked", () => {
  const first: LabelClip = { ...range(0, 10), tags: [], eventsOnly: false, eventsChecked: false };
  const second = { ...first, ...range(11, 20), eventsChecked: true };
  const last = { ...first, ...range(21, 30), eventsOnly: true };
  it("skips checked clips and wraps around without returning the current clip", () => {
    const clips = [first, second, last];
    expect(nextUnchecked(clips, first)).toBe(last);
    expect(nextUnchecked(clips, last)).toBe(first);
    expect(nextUnchecked([first, second], first)).toBeUndefined();
  });
  it("has no next clip when all are checked", () => {
    expect(nextUnchecked([second])).toBeUndefined();
  });
});
