import { describe, expect, it } from "vitest";
import {
  baseSizeToRem,
  baseSizeToScreenPx,
  clampSize,
  ROOT_FONT_SIZE_PX,
  screenPxToBaseSize,
} from "./layout";

describe("clampSize", () => {
  it("keeps each panel within its 100%-scale base limits", () => {
    expect(clampSize("side", 100)).toBe(300);
    expect(clampSize("side", 9999)).toBe(560);
    expect(clampSize("bottom", 300.4)).toBe(300);
    expect(clampSize("rallies", 100)).toBe(170);
    expect(clampSize("rallies", 9999)).toBe(360);
  });
});

describe("baseSizeToScreenPx and screenPxToBaseSize", () => {
  it("converts between 100%-scale base units and rounded screen pixels", () => {
    expect(baseSizeToScreenPx(380, 0.9)).toBe(342);
    expect(baseSizeToScreenPx(380, 1)).toBe(380);
    expect(baseSizeToScreenPx(380, 1.1)).toBe(418);
    expect(baseSizeToScreenPx(380, 1.25)).toBe(475);
    expect(baseSizeToScreenPx(380, 1.5)).toBe(570);
    expect(baseSizeToScreenPx(355, 1.5)).toBe(533);

    expect(screenPxToBaseSize("rallies", 540, 1.5)).toBe(360);
    expect(screenPxToBaseSize("rallies", 9999, 1.5)).toBe(360);
    expect(screenPxToBaseSize("rallies", 100, 1.5)).toBe(170);
    expect(screenPxToBaseSize("bottom", 100, 1.25)).toBe(170);
    expect(screenPxToBaseSize("bottom", 9999, 1.5)).toBe(440);
    expect(screenPxToBaseSize("side", 600, 1.5)).toBe(400);
    expect(screenPxToBaseSize("side", 342, 0.9)).toBe(380);
  });
});

describe("baseSizeToRem", () => {
  it("converts 100%-scale base pixels to rem using the 16 px root font size", () => {
    expect(ROOT_FONT_SIZE_PX).toBe(16);
    expect(baseSizeToRem(380)).toBe("23.75rem");
    expect(baseSizeToRem(250)).toBe("15.625rem");
    expect(baseSizeToRem(220)).toBe("13.75rem");
    expect(baseSizeToRem(360)).toBe("22.5rem");
  });
});
