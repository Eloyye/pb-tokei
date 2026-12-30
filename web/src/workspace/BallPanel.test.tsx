// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  BallEventSpanOut,
  ComputeBackend,
  PlayerTrackingOut,
  PlaySegment,
  ReorderTrackingIn,
  TrackingSpanOut,
} from "../api/client";
import { setComputeBackend } from "../lib/settings";
import { OpenSettingsContext, type OpenSettings } from "../shell/settings";
import { BallPanel } from "./BallPanel";

afterEach(cleanup);

const ballSpan = (
  start: number,
  status: TrackingSpanOut["status"],
  overrides: Partial<TrackingSpanOut> = {},
): TrackingSpanOut => ({
  start_frame: start,
  end_frame: start + 9,
  camera_view: "main",
  tracked: status === "done",
  status,
  item_id: status === "queued" || status === "running" ? `item-${start}` : null,
  backend: status === "queued" || status === "running" ? "local" : null,
  phase: null,
  cancelling: false,
  error: status === "error" ? "Ball weights sha256 mismatch" : null,
  ...overrides,
});

function tracking(
  ballSpans: TrackingSpanOut[],
  overrides: Partial<PlayerTrackingOut> = {},
): PlayerTrackingOut {
  return {
    status: "idle",
    error: null,
    device: "cpu",
    progress: 0,
    tracked_segments: 0,
    total_segments: 0,
    opposite_end_flip_y_ft: 2,
    solve: { state: "idle", solved_segments: 0, total_segments: 0, error: null },
    ball_event_spans: [],
    ball_model: "wasb-sbdt/pickleball-v1",
    ball_model_warning: null,
    spans: [],
    ball_spans: ballSpans,
    queue: ballSpans
      .filter((span) => span.item_id !== null)
      .map((span) => ({
        start_frame: span.start_frame,
        end_frame: span.end_frame,
        camera_view: span.camera_view,
        id: span.item_id!,
        match_id: "match-1",
        task_kind: "ball" as const,
        status: span.status === "running" ? ("running" as const) : ("queued" as const),
        backend: "local" as const,
        phase: null,
      })),
    ...overrides,
  };
}

function renderPanel(ballSpans: TrackingSpanOut[], overrides: Partial<PlayerTrackingOut> = {}) {
  const onTrack =
    vi.fn<(segments: PlaySegment[], backend: ComputeBackend, onQueued: () => void) => void>();
  const openSettings = vi.fn<OpenSettings>();
  const onFindEvents = vi.fn<(segments: PlaySegment[]) => void>();
  const onCancelEvents = vi.fn<(ids: string[]) => void>();
  const panel = (status: PlayerTrackingOut | null) => (
    <OpenSettingsContext.Provider value={openSettings}>
      <BallPanel
        matchId="match-1"
        tracking={status}
        busy={false}
        error={null}
        onTrack={onTrack}
        onCancel={vi.fn<(id: string) => void>()}
        onReorder={vi.fn<(id: string, order: ReorderTrackingIn) => void>()}
        onSeek={vi.fn<(frame: number) => void>()}
        onFindEvents={onFindEvents}
        onCancelEvents={onCancelEvents}
      />
    </OpenSettingsContext.Provider>
  );
  const { rerender } = render(panel(tracking(ballSpans, overrides)));
  return {
    onTrack,
    openSettings,
    onFindEvents,
    onCancelEvents,
    rerender: (status: PlayerTrackingOut | null) => rerender(panel(status)),
  };
}

const checkbox = (start: number, view: "Main View" | "Sideline View" = "Main View") =>
  screen.queryByRole<HTMLInputElement>("checkbox", {
    name: `Select ${view} · ${start}–${start + 9}`,
  });

const trackSelected = (count: number) =>
  screen.getByRole<HTMLButtonElement>("button", {
    name: count === 0 ? "Track selected" : `Track ${count} selected`,
  });

it("offers a checkbox only on rows that can be tracked", () => {
  renderPanel([
    ballSpan(0, "pending"),
    ballSpan(10, "error"),
    ballSpan(20, "cancelled"),
    ballSpan(30, "running", { cancelling: true }),
    ballSpan(40, "done"),
    ballSpan(50, "queued"),
    ballSpan(60, "running"),
  ]);

  expect([0, 10, 20, 30, 40, 50, 60].map((start) => checkbox(start) !== null)).toEqual([
    true,
    true,
    true,
    false,
    false,
    false,
    false,
  ]);
  expect(screen.getByText("1/7 tracked")).toBeTruthy();
});

it("keeps every row inside the panel's scroll container", () => {
  renderPanel(Array.from({ length: 12 }, (_, index) => ballSpan(index * 10, "pending")));

  expect(checkbox(110)!.closest(".panel-body")).toBeTruthy();
});

it("tracks the ticked rows in timeline order and clears the selection once queued", () => {
  const { onTrack } = renderPanel([
    ballSpan(0, "pending"),
    ballSpan(10, "pending"),
    ballSpan(20, "error"),
  ]);
  expect(trackSelected(0).disabled).toBe(true);

  fireEvent.click(checkbox(20)!);
  fireEvent.click(checkbox(0)!);
  fireEvent.click(trackSelected(2));

  expect(onTrack).toHaveBeenCalledOnce();
  const [segments, backend, onQueued] = onTrack.mock.calls[0]!;
  expect(segments).toEqual([
    { start_frame: 0, end_frame: 9, camera_view: "main" },
    { start_frame: 20, end_frame: 29, camera_view: "main" },
  ]);
  expect(backend).toBe("local");
  expect(trackSelected(2)).toBeTruthy(); // Kept until the request succeeds.

  act(onQueued);
  expect(trackSelected(0).disabled).toBe(true);
  expect(checkbox(0)!.checked).toBe(false);
});

it("tracks only what is selected, with no Track all untracked or Run on label", () => {
  renderPanel([ballSpan(0, "pending"), ballSpan(10, "done")]);
  expect(screen.queryByRole("button", { name: /Track all/ })).toBeNull();
  expect(screen.queryByText(/Run on/)).toBeNull();
  expect(screen.getByRole("combobox", { name: "Compute Backend" })).toBeTruthy();
});

it("locks every row until the footage is ready", () => {
  renderPanel([ballSpan(0, "pending")], { status: "no_video" });
  expect(checkbox(0)).toBeNull();
  expect(screen.getByText("Download and convert footage first")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Calibrate" })).toBeNull();
});

it("drops a ticked row from the selection once it leaves the selectable rows", () => {
  const { rerender } = renderPanel([ballSpan(0, "pending"), ballSpan(10, "pending")]);
  fireEvent.click(checkbox(0)!);
  fireEvent.click(checkbox(10)!);

  rerender(tracking([ballSpan(0, "queued"), ballSpan(10, "pending")]));
  expect(checkbox(0)).toBeNull();
  expect(trackSelected(1)).toBeTruthy();

  rerender(null); // A save briefly clears the status; the selection survives it.
  rerender(tracking([ballSpan(0, "error"), ballSpan(10, "pending")]));
  expect(checkbox(0)!.checked).toBe(false);
  expect(checkbox(10)!.checked).toBe(true);
  expect(trackSelected(1)).toBeTruthy();
});

it("selects and submits Main View and Sideline View spans with their Camera Views", () => {
  const { onTrack } = renderPanel([
    ballSpan(0, "pending"),
    ballSpan(10, "pending", { camera_view: "sideline" }),
    ballSpan(20, "done", { camera_view: "sideline" }),
  ]);

  expect(screen.getByText("1/3 tracked")).toBeTruthy();
  expect(screen.queryByText(/Sideline View Play Segments are not ball-tracked/i)).toBeNull();
  expect(checkbox(20, "Sideline View")).toBeNull();

  fireEvent.click(checkbox(10, "Sideline View")!);
  fireEvent.click(checkbox(0, "Main View")!);
  fireEvent.click(trackSelected(2));

  expect(onTrack).toHaveBeenCalledOnce();
  expect(onTrack.mock.calls[0]?.slice(0, 2)).toEqual([
    [
      { start_frame: 0, end_frame: 9, camera_view: "main" },
      { start_frame: 10, end_frame: 19, camera_view: "sideline" },
    ],
    "local",
  ]);
});

it("shows an empty Play Segments message when there are no spans", () => {
  renderPanel([]);
  expect(screen.getByText("No Play Segments")).toBeTruthy();
  expect(screen.queryByText(/Sideline View Play Segments are not ball-tracked/i)).toBeNull();
});

it("shows the active ball model, opens Settings > Ball model, and displays any warning", () => {
  const warning = "The saved ball model 'old-model' is not known. Using wasb-sbdt/pickleball-v1.";
  const { openSettings } = renderPanel([ballSpan(0, "pending")], {
    ball_event_spans: [],
    ball_model: "wasb-sbdt/pickleball-v1",
    ball_model_warning: warning,
  });

  expect(screen.getByText("wasb-sbdt/pickleball-v1")).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toBe(warning);

  fireEvent.click(screen.getByRole("button", { name: "Change model" }));
  expect(openSettings).toHaveBeenCalledExactlyOnceWith("ball-model");
});

it("offers a failed row again with its error", () => {
  const { onTrack } = renderPanel([ballSpan(0, "done"), ballSpan(10, "error")]);

  const card = screen.getByRole("region", { name: "Main View" });
  expect(card.textContent).toContain("1 failed");
  expect(within(card).getByText("Ball weights sha256 mismatch")).toBeTruthy();
  expect(within(card).getByRole("img", { name: "Failed" })).toBeTruthy();
  fireEvent.click(checkbox(10)!);
  fireEvent.click(trackSelected(1));
  expect(onTrack.mock.calls[0]?.[0]).toEqual([
    { start_frame: 10, end_frame: 19, camera_view: "main" },
  ]);
});

it("folds tracked rows behind Show", () => {
  renderPanel([ballSpan(0, "done"), ballSpan(10, "pending")]);

  const card = screen.getByRole("region", { name: "Main View" });
  const seekTargets = () =>
    within(card)
      .getAllByRole("button")
      .map((button) => button.title)
      .filter((title) => title.startsWith("Seek to "));
  expect(seekTargets()).toEqual(["Seek to Main View · 10–19"]);
  const fold = within(card).getByRole("button", { name: /1 Play Segment tracked/ });
  expect(fold.textContent).toBe("1 Play Segment trackedShow");

  fireEvent.click(fold);
  expect(seekTargets()).toEqual(["Seek to Main View · 10–19", "Seek to Main View · 0–9"]);
  expect(fold.textContent).toBe("1 Play Segment trackedHide");
});

it("tracks the selection on the chosen Compute Backend", () => {
  const { onTrack } = renderPanel([ballSpan(0, "pending")]);
  fireEvent.click(checkbox(0)!);
  fireEvent.change(screen.getByRole("combobox", { name: "Compute Backend" }), {
    target: { value: "cloud" },
  });
  fireEvent.click(trackSelected(1));
  act(() => setComputeBackend("local"));
  localStorage.clear();

  expect(onTrack.mock.calls[0]?.slice(0, 2)).toEqual([
    [{ start_frame: 0, end_frame: 9, camera_view: "main" }],
    "cloud",
  ]);
});

const eventSpan = (
  start: number,
  status: TrackingSpanOut["status"],
  ready = true,
): BallEventSpanOut => ({ ...ballSpan(start, status), ready });
const findButton = () =>
  screen.getByRole<HTMLButtonElement>("button", { name: /^Find .*on cloud$/ });

describe("contacts and bounces", () => {
  it("finds only the Play Segments that are ready and not found yet", () => {
    const { onFindEvents } = renderPanel([], {
      ball_event_spans: [
        eventSpan(0, "done"),
        eventSpan(10, "pending"),
        eventSpan(20, "pending", false),
        eventSpan(30, "error"),
      ],
    });

    expect(screen.getByText("1/4 found")).toBeTruthy();
    expect(findButton().textContent).toBe("Find 2 on cloud");
    fireEvent.click(findButton());
    expect(onFindEvents).toHaveBeenCalledExactlyOnceWith([
      { start_frame: 10, end_frame: 19, camera_view: "main" },
      { start_frame: 30, end_frame: 39, camera_view: "main" },
    ]);
  });

  it("says what to do first when no Play Segment is ready", () => {
    renderPanel([], { ball_event_spans: [eventSpan(0, "pending", false)] });

    expect(findButton().disabled).toBe(true);
    expect(findButton().title).toBe("Track the ball and the Players first");
  });

  it("cancels every item in progress", () => {
    const { onCancelEvents } = renderPanel([], {
      ball_event_spans: [eventSpan(0, "running"), eventSpan(10, "queued"), eventSpan(20, "done")],
    });

    fireEvent.click(screen.getByRole("button", { name: "Cancel 2 in progress" }));
    expect(onCancelEvents).toHaveBeenCalledExactlyOnceWith(["item-0", "item-10"]);
  });
});
