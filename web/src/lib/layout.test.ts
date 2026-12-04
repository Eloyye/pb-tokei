import { describe, expect, it } from "vitest";
import {
  baseSizeToRem,
  baseSizeToScreenPx,
  clampSize,
  panelLimits,
  ROOT_FONT_SIZE_PX,
  screenPxToBaseSize,
} from "./layout";

describe("panelLimits", () => {
  it("scales each panel's min and max limits and rounds to whole pixels", () => {
    expect(panelLimits("side")).toEqual([300, 560]);
    expect(panelLimits("side", 0.9)).toEqual([270, 504]);
    expect(panelLimits("side", 1.1)).toEqual([330, 616]);
    expect(panelLimits("side", 1.25)).toEqual([375, 700]);
    expect(panelLimits("side", 1.5)).toEqual([450, 840]);

    expect(panelLimits("bottom", 0.9)).toEqual([153, 396]);
    expect(panelLimits("bottom", 1.1)).toEqual([187, 484]);
    expect(panelLimits("bottom", 1.25)).toEqual([213, 550]);
    expect(panelLimits("bottom", 1.5)).toEqual([255, 660]);

    expect(panelLimits("rallies", 0.9)).toEqual([153, 324]);
    expect(panelLimits("rallies", 1.1)).toEqual([187, 396]);
    expect(panelLimits("rallies", 1.25)).toEqual([213, 450]);
    expect(panelLimits("rallies", 1.5)).toEqual([255, 540]);
  });
});

describe("clampSize", () => {
  it("keeps each panel within its base limits by default", () => {
    expect(clampSize("side", 100)).toBe(300);
    expect(clampSize("side", 9999)).toBe(560);
    expect(clampSize("bottom", 300.4)).toBe(300);
    expect(clampSize("rallies", 100)).toBe(170);
    expect(clampSize("rallies", 9999)).toBe(360);
  });

  it.each([
    [0.9, "side", 200, 270, 600, 504],
    [1, "side", 200, 300, 600, 560],
    [1.1, "side", 200, 330, 700, 616],
    [1.25, "bottom", 100, 213, 700, 550],
    [1.5, "rallies", 100, 255, 700, 540],
  ] as const)("clamps %s panel at scale %s", (scale, key, low, expectedLow, high, expectedHigh) => {
    expect(clampSize(key, low, scale)).toBe(expectedLow);
    expect(clampSize(key, high, scale)).toBe(expectedHigh);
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
