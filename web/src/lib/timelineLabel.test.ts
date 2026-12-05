import { describe, expect, it } from "vitest";
import { fitLabel, labelRoom } from "./timelineLabel";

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

// A 72rem lane over frames 0 to 600: 0.12rem per frame.
describe("labelRoom", () => {
  const view = { start: 0, end: 600 };

  it("gives a bar inside the view its whole width", () => {
    expect(labelRoom(view, 100, 250, 72)).toEqual({ offsetRem: 0, widthRem: 18 });
  });

  it("starts the label at the view's left edge for a bar that starts before it", () => {
    const room = labelRoom({ start: 100, end: 700 }, 50, 250, 72)!;
    expect(room.offsetRem).toBeCloseTo(6);
    expect(room.widthRem).toBeCloseTo(18);
  });

  it("counts only the part of a bar left of the view's right edge", () => {
    expect(labelRoom(view, 500, 700, 72)!.widthRem).toBeCloseTo(12);
  });

  it("is unknown before the lane is measured", () => {
    expect(labelRoom(view, 100, 250, null)).toBeNull();
  });
});
