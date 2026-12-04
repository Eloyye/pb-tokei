import { describe, expect, it } from "vitest";
import {
  formatDuration,
  formatEstimateBasis,
  formatHourlyRate,
  formatUsd,
  parseMaxBatchCostUsd,
} from "./cloudCost";

describe("formatUsd", () => {
  it("formats zero, sub-cent amounts with 3 decimals, and cents or higher with 2 decimals", () => {
    expect(formatUsd(0)).toBe("$0.00");
    expect(formatUsd(-0)).toBe("$0.00");
    expect(formatUsd(0.006)).toBe("$0.006");
    expect(formatUsd(0.0005)).toBe("$0.001");
    expect(formatUsd(0.01)).toBe("$0.01");
    expect(formatUsd(0.042)).toBe("$0.04");
    expect(formatUsd(2)).toBe("$2.00");
    expect(formatUsd(12.345)).toBe("$12.35");
  });
});

describe("formatHourlyRate", () => {
  it("converts Modal per-second GPU rates to hourly USD labels", () => {
    expect(formatHourlyRate(0.000222)).toBe("$0.80/hr");
  });
});

describe("formatDuration", () => {
  it("formats seconds, minutes+seconds, and hours+minutes without 60s rollovers", () => {
    expect(formatDuration(-5)).toBe("0 s");
    expect(formatDuration(0)).toBe("0 s");
    expect(formatDuration(45)).toBe("45 s");
    expect(formatDuration(59.4)).toBe("59 s");
    expect(formatDuration(59.6)).toBe("1 min");
    expect(formatDuration(60)).toBe("1 min");
    expect(formatDuration(200)).toBe("3 min 20 s");
    expect(formatDuration(3599)).toBe("59 min 59 s");
    expect(formatDuration(3600)).toBe("1 hr");
    expect(formatDuration(3900)).toBe("1 hr 5 min");
  });
});

describe("formatEstimateBasis", () => {
  it("describes fixed baseline progress and measured median runs", () => {
    expect(
      formatEstimateBasis({
        basis: "fixed",
        gpu: "L4",
        sample_count: 2,
        min_samples_for_median: 5,
      }),
    ).toBe("Fixed L4 estimate (2/5 real runs recorded)");

    expect(
      formatEstimateBasis({
        basis: "median",
        gpu: "L4",
        sample_count: 7,
        min_samples_for_median: 5,
      }),
    ).toBe("Median of 7 real L4 runs");
  });
});

describe("parseMaxBatchCostUsd", () => {
  it("accepts finite amounts within bounds and rejects empty, non-numeric, or out-of-range inputs", () => {
    expect(parseMaxBatchCostUsd("0.01")).toEqual({ ok: true, value: 0.01 });
    expect(parseMaxBatchCostUsd(" 2.50 ")).toEqual({ ok: true, value: 2.5 });
    expect(parseMaxBatchCostUsd("1000")).toEqual({ ok: true, value: 1000 });

    for (const invalid of ["", "   ", "abc", "0", "0.009", "-1", "1000.01", "Infinity", "NaN"]) {
      expect(parseMaxBatchCostUsd(invalid)).toEqual({
        ok: false,
        error: "Enter a per-batch spending limit between $0.01 and $1000.00.",
      });
    }
  });
});
