import { describe, expect, it } from "vitest";
import { barWidthRem, fitLabel } from "./timelineLabel";

// A form needs 0.625rem of padding plus 0.42625rem per character.
const RALLY = ["R5 1-0-2", "R5", "5"];
const LONG_RALLY = ["R15 10-11-2", "R15", "15"];

describe("fitLabel", () => {
  it.each([
    [0, 4.035],
    [1, 4.03],
    [1, 1.4775],
    [2, 1.477],
    [2, 1.05125],
    [-1, 1.05],
    [-1, 0],
  ])("shows form %d of R5 1-0-2 on a %srem bar", (form, barPx) => {
    expect(fitLabel(RALLY, barPx)).toBe(form);
  });

  it("measures each label by its own length", () => {
    expect(fitLabel(RALLY, 4.5)).toBe(0);
    expect(fitLabel(LONG_RALLY, 4.5)).toBe(1);
  });

  it("shows the longest form before the lane is measured", () => {
    expect(fitLabel(LONG_RALLY, null)).toBe(0);
  });
});

describe("barWidthRem", () => {
  it("scales a frame span by the lane's width", () => {
    expect(barWidthRem({ start: 0, end: 600 }, 100, 250, 72)).toBe(18);
  });

  it("is unknown before the lane is measured", () => {
    expect(barWidthRem({ start: 0, end: 600 }, 100, 250, null)).toBeNull();
  });
});
