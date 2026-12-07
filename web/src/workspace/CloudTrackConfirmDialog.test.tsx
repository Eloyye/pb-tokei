// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudBatchEstimate, PlaySegment } from "../api/client";
import { CloudTrackConfirmDialog, type CloudTrackTarget } from "./CloudTrackConfirmDialog";

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return {
    ...actual,
    estimateCloudPlayerTracking: vi.fn<typeof actual.estimateCloudPlayerTracking>(),
  };
});

import { estimateCloudPlayerTracking } from "../api/client";

const SEGMENT: PlaySegment = { start_frame: 120, end_frame: 959, camera_view: "main" };
const SIDELINE_SEGMENT: PlaySegment = {
  start_frame: 1000,
  end_frame: 1500,
  camera_view: "sideline",
};

const ALLOWED_ESTIMATE: CloudBatchEstimate = {
  task_kind: "player_layer1",
  gpu: "L4",
  segment_count: 3,
  skipped_segments: 1,
  frames: 450,
  gpu_seconds_per_frame: 0.07,
  basis: "fixed",
  sample_count: 2,
  min_samples_for_median: 5,
  cold_start_seconds: 25,
  compute_gpu_seconds: 31.5,
  estimated_gpu_seconds: 56.5,
  price_per_second_usd: 0.000222,
  estimated_cost_usd: 0.012543,
  estimated_wall_seconds: 45,
  max_batch_cost_usd: 2,
  refused: false,
  refusal_reason: null,
};

const REFUSED_ESTIMATE: CloudBatchEstimate = {
  ...ALLOWED_ESTIMATE,
  segment_count: 40,
  skipped_segments: 0,
  frames: 40000,
  basis: "median",
  sample_count: 7,
  estimated_cost_usd: 3.15,
  estimated_wall_seconds: 200,
  max_batch_cost_usd: 2,
  refused: true,
  refusal_reason:
    "Estimated cloud cost ($3.15) exceeds the per-batch spending limit ($2.00). Raise the per-batch limit in Settings > Cloud GPU to run this batch.",
};

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function renderDialog(
  target: CloudTrackTarget = { taskKind: "player_layer1", segments: null, priorityFrame: 25 },
  overrides?: {
    onConfirm?: () => Promise<string | null>;
    onOpenSettings?: () => void;
    onClose?: () => void;
  },
) {
  const onConfirm = overrides?.onConfirm ?? vi.fn<() => Promise<string | null>>(async () => null);
  const onOpenSettings = overrides?.onOpenSettings ?? vi.fn<() => void>();
  const onClose = overrides?.onClose ?? vi.fn<() => void>();
  render(
    <CloudTrackConfirmDialog
      matchId="match-1"
      target={target}
      onConfirm={onConfirm}
      onOpenSettings={onOpenSettings}
      onClose={onClose}
    />,
  );
  return { onConfirm, onOpenSettings, onClose };
}

describe("CloudTrackConfirmDialog", () => {
  it("shows the estimate breakdown, submits on confirmation, and closes on success", async () => {
    vi.mocked(estimateCloudPlayerTracking).mockResolvedValueOnce(ALLOWED_ESTIMATE);
    let resolveConfirm!: (value: string | null) => void;
    const onConfirm = vi.fn<() => Promise<string | null>>(
      () =>
        new Promise((resolve) => {
          resolveConfirm = resolve;
        }),
    );
    const { onClose } = renderDialog(
      { taskKind: "player_layer1", segments: null, priorityFrame: 42 },
      { onConfirm },
    );

    expect(screen.getByText("Estimating cloud cost…")).toBeTruthy();
    await screen.findByText("$0.01");

    expect(estimateCloudPlayerTracking).toHaveBeenCalledWith(
      "match-1",
      { task_kind: "player_layer1", segments: null, priority_frame: 42 },
      expect.any(AbortSignal),
    );
    expect(screen.getByText("3 Play Segments · 450 sampled frames")).toBeTruthy();
    expect(screen.getByText("1 already tracked or active Play Segment")).toBeTruthy();
    expect(screen.getByText(/45 s/)).toBeTruthy();
    expect(screen.getByText(/includes ~25 s cold start/)).toBeTruthy();
    expect(screen.getByText("Fixed L4 estimate (2/5 real runs recorded)")).toBeTruthy();
    expect(screen.getByText("$2.00")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Track on cloud" }));
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Starting…" }).disabled).toBe(
      true,
    );
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    resolveConfirm(null);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it("estimates a ball batch with its own title", async () => {
    vi.mocked(estimateCloudPlayerTracking).mockResolvedValueOnce(ALLOWED_ESTIMATE);
    renderDialog({ taskKind: "ball", segments: null, priorityFrame: 7 });

    expect(await screen.findByRole("dialog", { name: "Track ball on cloud" })).toBeTruthy();
    expect(screen.getByText("Ball on all untracked Play Segments")).toBeTruthy();
    expect(estimateCloudPlayerTracking).toHaveBeenCalledWith(
      "match-1",
      { task_kind: "ball", segments: null, priority_frame: 7 },
      expect.any(AbortSignal),
    );
  });

  it("refuses over-limit batches with no submit or override button and routes to Settings", async () => {
    vi.mocked(estimateCloudPlayerTracking).mockResolvedValueOnce(REFUSED_ESTIMATE);
    const { onConfirm, onOpenSettings, onClose } = renderDialog();

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Settings > Cloud GPU");
    expect(alert.textContent).toContain("$3.15");
    expect(screen.getByText("$3.15")).toBeTruthy();
    expect(screen.getByText(/3 min 20 s/)).toBeTruthy();
    expect(screen.getByText("Median of 7 real L4 runs")).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: /Track on cloud|Override|Continue|Proceed/i }),
    ).toBeNull();
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "Open Settings",
      "Close",
    ]);

    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(onOpenSettings).toHaveBeenCalledOnce();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("stays open and shows an alert when the server refuses during submission", async () => {
    vi.mocked(estimateCloudPlayerTracking).mockResolvedValueOnce(ALLOWED_ESTIMATE);
    const refusalMessage =
      "Estimated cloud cost ($0.01) exceeds the per-batch spending limit ($0.01). Raise the per-batch limit in Settings > Cloud GPU to run this batch.";
    const onConfirm = vi.fn<() => Promise<string | null>>(async () => refusalMessage);
    const { onClose } = renderDialog(
      { taskKind: "player_layer1", segments: null, priorityFrame: 0 },
      { onConfirm },
    );

    fireEvent.click(await screen.findByRole("button", { name: "Track on cloud" }));

    expect((await screen.findByRole("alert")).textContent).toBe(refusalMessage);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("passes the single Play Segment payload to estimateCloudPlayerTracking", async () => {
    vi.mocked(estimateCloudPlayerTracking).mockResolvedValueOnce({
      ...ALLOWED_ESTIMATE,
      segment_count: 1,
      skipped_segments: 0,
      frames: 140,
      estimated_cost_usd: 0.006,
    });
    renderDialog({ taskKind: "player_layer1", segments: [SEGMENT], priorityFrame: null });

    await screen.findByText("$0.006");
    expect(estimateCloudPlayerTracking).toHaveBeenCalledWith(
      "match-1",
      { task_kind: "player_layer1", segments: [SEGMENT], priority_frame: null },
      expect.any(AbortSignal),
    );
    expect(screen.getByText("Main View · 120–959")).toBeTruthy();
    expect(screen.getByText("1 Play Segment · 140 sampled frames")).toBeTruthy();
  });

  it("estimates a single Sideline View ball Play Segment", async () => {
    vi.mocked(estimateCloudPlayerTracking).mockResolvedValueOnce({
      ...ALLOWED_ESTIMATE,
      task_kind: "ball",
      segment_count: 1,
      skipped_segments: 0,
      frames: 501,
    });
    renderDialog({ taskKind: "ball", segments: [SIDELINE_SEGMENT], priorityFrame: null });

    expect(await screen.findByRole("dialog", { name: "Track ball on cloud" })).toBeTruthy();
    expect(screen.getByText("Ball on Sideline View · 1000–1500")).toBeTruthy();
    expect(estimateCloudPlayerTracking).toHaveBeenCalledWith(
      "match-1",
      { task_kind: "ball", segments: [SIDELINE_SEGMENT], priority_frame: null },
      expect.any(AbortSignal),
    );
  });

  it("estimates a selection of ball Play Segments as one batch", async () => {
    vi.mocked(estimateCloudPlayerTracking).mockResolvedValueOnce(ALLOWED_ESTIMATE);
    renderDialog({ taskKind: "ball", segments: [SEGMENT, SIDELINE_SEGMENT], priorityFrame: 1200 });

    expect(await screen.findByRole("dialog", { name: "Track ball on cloud" })).toBeTruthy();
    expect(screen.getByText("Ball on 2 selected Play Segments")).toBeTruthy();
    expect(estimateCloudPlayerTracking).toHaveBeenCalledOnce();
    expect(estimateCloudPlayerTracking).toHaveBeenCalledWith(
      "match-1",
      { task_kind: "ball", segments: [SEGMENT, SIDELINE_SEGMENT], priority_frame: 1200 },
      expect.any(AbortSignal),
    );
  });

  it("shows the empty ball message when no untracked Play Segments are ready", async () => {
    vi.mocked(estimateCloudPlayerTracking).mockResolvedValueOnce({
      ...ALLOWED_ESTIMATE,
      task_kind: "ball",
      segment_count: 0,
      skipped_segments: 0,
      frames: 0,
      estimated_cost_usd: 0,
      estimated_wall_seconds: 0,
    });
    renderDialog({ taskKind: "ball", segments: null, priorityFrame: 0 });

    expect(
      await screen.findByText("No untracked Play Segments are ready to run on cloud."),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Track on cloud" })).toBeNull();
  });

  it("handles zero runnable Play Segments and estimate fetch failures without a submit button", async () => {
    vi.mocked(estimateCloudPlayerTracking).mockResolvedValueOnce({
      ...ALLOWED_ESTIMATE,
      segment_count: 0,
      skipped_segments: 2,
      frames: 0,
      estimated_cost_usd: 0,
      estimated_wall_seconds: 0,
    });
    const first = renderDialog();

    await screen.findByText(/already tracked or active/i);
    expect(screen.queryByRole("button", { name: "Track on cloud" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(first.onClose).toHaveBeenCalledOnce();
    cleanup();

    vi.mocked(estimateCloudPlayerTracking).mockRejectedValueOnce(
      new Error("Saved cloud guardrails are invalid."),
    );
    const second = renderDialog();

    expect((await screen.findByRole("alert")).textContent).toBe(
      "Saved cloud guardrails are invalid.",
    );
    expect(screen.queryByRole("button", { name: "Track on cloud" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(second.onClose).toHaveBeenCalledOnce();
  });

  it("stops workspace keyboard shortcuts while open and closes on Escape", async () => {
    vi.mocked(estimateCloudPlayerTracking).mockResolvedValueOnce(ALLOWED_ESTIMATE);
    const shortcut = vi.fn<(event: KeyboardEvent) => void>();
    window.addEventListener("keydown", shortcut);
    window.addEventListener("keyup", shortcut);
    try {
      const { onClose } = renderDialog();
      const dialog = await screen.findByRole("dialog", { name: "Track Players on cloud" });
      await screen.findByRole("button", { name: "Track on cloud" });

      fireEvent.keyDown(dialog, { key: "ArrowRight" });
      fireEvent.keyUp(dialog, { key: " " });
      expect(shortcut).not.toHaveBeenCalled();

      fireEvent.keyDown(dialog, { key: "Escape" });
      expect(shortcut).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener("keydown", shortcut);
      window.removeEventListener("keyup", shortcut);
    }
  });
});
