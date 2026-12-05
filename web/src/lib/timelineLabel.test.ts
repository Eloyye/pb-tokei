import { describe, expect, it } from "vitest";
import { barWidthPx, fitLabel } from "./timelineLabel";

// A form needs 10px of padding plus 6.75px per character.
const RALLY = ["R5 1-0-2", "R5", "5"];
const LONG_RALLY = ["R15 10-11-2", "R15", "15"];

describe("fitLabel", () => {
  it.each([
    [0, 64],
    [1, 63.9],
    [1, 23.5],
    [2, 23.4],
    [2, 16.75],
    [-1, 16.7],
    [-1, 0],
  ])("shows form %d of R5 1-0-2 on a %dpx bar", (form, barPx) => {
    expect(fitLabel(RALLY, barPx)).toBe(form);
  });

  it("measures each label by its own length", () => {
    expect(fitLabel(RALLY, 70)).toBe(0);
    expect(fitLabel(LONG_RALLY, 70)).toBe(1);
  });

  it("shows the longest form before the lane is measured", () => {
    expect(fitLabel(LONG_RALLY, null)).toBe(0);
  });
});

describe("barWidthPx", () => {
  it("scales a frame span by the lane's width", () => {
    expect(barWidthPx({ start: 0, end: 600 }, 100, 250, 1200)).toBe(300);
  });

  it("is unknown before the lane is measured", () => {
    expect(barWidthPx({ start: 0, end: 600 }, 100, 250, null)).toBeNull();
  });
});
