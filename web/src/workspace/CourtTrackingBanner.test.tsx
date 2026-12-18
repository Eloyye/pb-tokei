// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { PlayerTrackingOut, PlayerTrackingSpanOut, PlaySegment } from "../api/client";
import { CourtTrackingBanner } from "./CourtTrackingBanner";

afterEach(cleanup);

const segment: PlaySegment = { start_frame: 0, end_frame: 99, camera_view: "main" };

function renderBanner(span: PlayerTrackingSpanOut, queue: PlayerTrackingOut["queue"]) {
  const tracking: PlayerTrackingOut = {
    status: "tracking",
    progress: 37,
    device: "cpu",
    error: null,
    total_segments: 1,
    tracked_segments: 0,
    opposite_end_flip_y_ft: 2,
    solve: { state: "idle", solved_segments: 0, total_segments: 0, error: null },
    ball_model: "wasb-sbdt/pickleball-v1",
    ball_model_warning: null,
    ball_spans: [],
    spans: [span],
    queue,
  };
  render(
    <CourtTrackingBanner
      segment={segment}
      tracking={tracking}
      span={span}
      busy={false}
      error={null}
      onTrackNow={vi.fn<(segment: PlaySegment) => void>()}
      onCancel={vi.fn<(itemId: string) => void>()}
      onCalibrate={vi.fn<() => void>()}
    />,
  );
}

const span = (overrides: Partial<PlayerTrackingSpanOut>): PlayerTrackingSpanOut => ({
  ...segment,
  tracked: false,
  mapped: true,
  status: "running",
  item_id: "item",
  backend: "cloud",
  phase: "submitted",
  cancelling: false,
  error: null,
  ...overrides,
});

it("shows a running cloud item's phase instead of the local progress", () => {
  renderBanner(span({}), []);
  expect(screen.getByText("Tracking on cloud: Submitted")).toBeTruthy();
});

const waitingItem = (id: string, backend: "local" | "cloud") => ({
  ...segment,
  id,
  match_id: "match",
  task_kind: "player_layer1" as const,
  status: "queued" as const,
  backend,
  phase: null,
});

it("counts the waiting position among items of the same Compute Backend", () => {
  renderBanner(span({ status: "queued", phase: null }), [
    waitingItem("local-1", "local"),
    waitingItem("local-2", "local"),
    waitingItem("item", "cloud"),
  ]);
  expect(screen.getByText("Next up")).toBeTruthy();
});
