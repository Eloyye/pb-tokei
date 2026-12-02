import { describe, expect, it } from "vitest";
import { clampSize } from "./layout";

describe("clampSize", () => {
  it("keeps each panel within its limits", () => {
    expect(clampSize("side", 100)).toBe(300);
    expect(clampSize("side", 9999)).toBe(560);
    expect(clampSize("bottom", 300.4)).toBe(300);
    expect(clampSize("rallies", 100)).toBe(170);
    expect(clampSize("rallies", 9999)).toBe(360);
  });
});
