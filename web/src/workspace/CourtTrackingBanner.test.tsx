// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  PlayerTrackingOut,
  PlayerTrackingSpanOut,
  PlaySegment,
  TrackingSpanOut,
} from "../api/client";
import { CourtSegmentBanner, CourtTrackingBanner } from "./CourtTrackingBanner";
import type { TrackKinds } from "./usePlayerTracking";

afterEach(cleanup);

const segment: PlaySegment = { start_frame: 0, end_frame: 99, camera_view: "main" };

function trackingWith(
  spans: PlayerTrackingSpanOut[],
  queue: PlayerTrackingOut["queue"],
): PlayerTrackingOut {
  return {
    status: "tracking",
    progress: 37,
    device: "cpu",
    error: null,
    total_segments: 1,
    tracked_segments: 0,
    opposite_end_flip_y_ft: 2,
    solve: { state: "idle", solved_segments: 0, total_segments: 0, error: null },
    ball_event_spans: [],
    ball_model: "wasb-sbdt/pickleball-v1",
    ball_model_warning: null,
    ball_spans: [],
    spans,
    queue,
  };
}

function renderBanner(span: PlayerTrackingSpanOut, queue: PlayerTrackingOut["queue"]) {
  render(
    <CourtTrackingBanner
      segment={segment}
      tracking={trackingWith([span], queue)}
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

const item = (id: string, status: "queued" | "running") =>
  ({ status, item_id: id, backend: "local" }) as const;
const button = (name: string) => screen.queryByRole<HTMLButtonElement>("button", { name });

describe("CourtSegmentBanner", () => {
  const players = span({ status: "pending", item_id: null, backend: null, phase: null });
  const ball = { ...players };
  const done = { status: "done", tracked: true } as const;

  function renderCourtBanner({
    playersSpan = {},
    ballSpan = {},
    queue = [],
  }: {
    playersSpan?: Partial<PlayerTrackingSpanOut>;
    ballSpan?: Partial<TrackingSpanOut> | null;
    queue?: PlayerTrackingOut["queue"];
  }) {
    const onTrackNow = vi.fn<(segment: PlaySegment, kinds: TrackKinds) => void>();
    const onCancel =
      vi.fn<(segment: PlaySegment, itemIds: readonly [string, ...string[]]) => void>();
    render(
      <CourtSegmentBanner
        segment={segment}
        tracking={trackingWith([], queue)}
        players={{ ...players, ...playersSpan }}
        ball={ballSpan === null ? undefined : { ...ball, ...ballSpan }}
        busy={false}
        error={null}
        onTrackNow={onTrackNow}
        onCancel={onCancel}
        onCalibrate={vi.fn<() => void>()}
      />,
    );
    return { onTrackNow, onCancel };
  }

  it.each([
    {
      message: "Players and ball not tracked for this Play Segment",
      kinds: "both",
    },
    {
      message: "Players not tracked for this Play Segment",
      ballSpan: done,
      kinds: "player_layer1",
    },
    {
      message: "Ball not tracked for this Play Segment",
      playersSpan: done,
      kinds: "ball",
    },
    {
      // The Sideline View: the Court doesn't show the ball there.
      message: "Players not tracked for this Play Segment",
      ballSpan: null,
      kinds: "player_layer1",
    },
  ])("tracks what is missing: $kinds", ({ message, kinds, playersSpan, ballSpan }) => {
    const { onTrackNow } = renderCourtBanner({ playersSpan, ballSpan });
    expect(screen.getByText(message)).toBeTruthy();
    expect(button("Cancel")).toBeNull();
    fireEvent.click(button("Track now")!);
    expect(onTrackNow).toHaveBeenCalledExactlyOnceWith(segment, kinds);
  });

  it("asks for a Calibration first but still tracks the ball without one", () => {
    const { onTrackNow } = renderCourtBanner({ playersSpan: { mapped: false } });
    expect(screen.getByText("Calibrate this Play Segment first")).toBeTruthy();
    expect(button("Open Calibrate")).toBeTruthy();
    fireEvent.click(button("Track now")!);
    expect(onTrackNow).toHaveBeenCalledExactlyOnceWith(segment, "ball");
  });

  it("keeps Open Calibrate while the ball runs without a Calibration", () => {
    renderCourtBanner({
      playersSpan: { mapped: false },
      ballSpan: item("ball", "running"),
    });
    expect(screen.getByText("Players: Not calibrated · Ball: Tracking 37%")).toBeTruthy();
    expect(button("Open Calibrate")).toBeTruthy();
    expect(button("Track now")).toBeNull();
  });

  it("shows both kinds while one runs and the other waits, and cancels the waiting one first", () => {
    const { onCancel } = renderCourtBanner({
      playersSpan: item("players", "running"),
      ballSpan: item("ball", "queued"),
      queue: [waitingItem("ball", "local")],
    });
    expect(screen.getByText("Players: Tracking 37% · Ball: Next up")).toBeTruthy();
    expect(button("Track now")).toBeNull();
    fireEvent.click(button("Cancel")!);
    expect(onCancel).toHaveBeenCalledExactlyOnceWith(segment, ["ball", "players"]);
  });

  it("queues only the ball when the Players are already in the queue", () => {
    const { onTrackNow } = renderCourtBanner({
      playersSpan: item("players", "queued"),
      queue: [waitingItem("players", "local")],
    });
    expect(screen.getByText("Players: Next up · Ball: Not tracked")).toBeTruthy();
    fireEvent.click(button("Track now")!);
    expect(onTrackNow).toHaveBeenCalledExactlyOnceWith(segment, "ball");
  });

  it("offers to move both to the front only while other work is ahead of them", () => {
    const own = [waitingItem("players", "local"), waitingItem("ball", "local")];
    const spans = { playersSpan: item("players", "queued"), ballSpan: item("ball", "queued") };
    const behind = renderCourtBanner({ ...spans, queue: [waitingItem("other", "local"), ...own] });
    expect(screen.getByText("Players: Queued (2nd) · Ball: Queued (3rd)")).toBeTruthy();
    fireEvent.click(button("Track now")!);
    expect(behind.onTrackNow).toHaveBeenCalledExactlyOnceWith(segment, "both");
    cleanup();

    renderCourtBanner({ ...spans, queue: own });
    expect(screen.getByText("Players: Next up · Ball: Queued (2nd)")).toBeTruthy();
    expect(button("Track now")).toBeNull();
  });

  it("disables Cancel only once every item is cancelling", () => {
    const running = { ...item("players", "running"), cancelling: true };
    const waiting = renderCourtBanner({
      playersSpan: running,
      ballSpan: item("ball", "queued"),
    });
    fireEvent.click(button("Cancel")!);
    expect(waiting.onCancel).toHaveBeenCalledExactlyOnceWith(segment, ["ball"]);
    cleanup();

    renderCourtBanner({ playersSpan: running, ballSpan: done });
    expect(screen.getByText("Cancelling…")).toBeTruthy();
    expect(button("Cancel")!.disabled).toBe(true);
  });
});
