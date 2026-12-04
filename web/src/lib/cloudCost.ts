import type { CloudBatchEstimate } from "../api/client";

export const MIN_MAX_BATCH_COST_USD = 0.01;
export const MAX_MAX_BATCH_COST_USD = 1000;

export type ParsedBatchLimit = { ok: true; value: number } | { ok: false; error: string };

export function formatUsd(amount: number): string {
  const value = Object.is(amount, -0) ? 0 : amount;
  if (value > 0 && value < 0.01) {
    return `$${value.toFixed(3)}`;
  }
  return `$${value.toFixed(2)}`;
}

export function formatHourlyRate(pricePerSecondUsd: number): string {
  return `${formatUsd(pricePerSecondUsd * 3600)}/hr`;
}

export function formatDuration(seconds: number): string {
  const totalSeconds = Math.max(0, Math.round(seconds));
  if (totalSeconds < 60) return `${totalSeconds} s`;
  if (totalSeconds < 3600) {
    const minutes = Math.floor(totalSeconds / 60);
    const remSeconds = totalSeconds % 60;
    return remSeconds > 0 ? `${minutes} min ${remSeconds} s` : `${minutes} min`;
  }
  const totalMinutes = Math.round(totalSeconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `${hours} hr ${minutes} min` : `${hours} hr`;
}

export function formatEstimateBasis(
  estimate: Pick<CloudBatchEstimate, "basis" | "gpu" | "sample_count" | "min_samples_for_median">,
): string {
  switch (estimate.basis) {
    case "fixed":
      return `Fixed ${estimate.gpu} estimate (${estimate.sample_count}/${estimate.min_samples_for_median} real runs recorded)`;
    case "median":
      return `Median of ${estimate.sample_count} real ${estimate.gpu} ${estimate.sample_count === 1 ? "run" : "runs"}`;
    default: {
      const exhaustive: never = estimate.basis;
      return exhaustive;
    }
  }
}

export function parseMaxBatchCostUsd(raw: string): ParsedBatchLimit {
  const trimmed = raw.trim();
  const parsed = Number(trimmed);
  if (
    trimmed === "" ||
    !Number.isFinite(parsed) ||
    parsed < MIN_MAX_BATCH_COST_USD ||
    parsed > MAX_MAX_BATCH_COST_USD
  ) {
    return {
      ok: false,
      error: `Enter a per-batch spending limit between ${formatUsd(MIN_MAX_BATCH_COST_USD)} and ${formatUsd(MAX_MAX_BATCH_COST_USD)}.`,
    };
  }
  return { ok: true, value: parsed };
}
