// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  PlayerTrackingOut,
  PlayerTrackingSpanOut,
  PlaySegment,
  ReorderTrackingIn,
} from "../api/client";
import { PlayerTrackingQueue } from "./PlayerTrackingQueue";

afterEach(cleanup);

const span = (start: number, status: PlayerTrackingSpanOut["status"], id: string | null) => ({
  start_frame: start,
  end_frame: start + 9,
  camera_view: "main" as const,
  item_id: id,
  tracked: status === "done",
  mapped: start !== 40,
  status,
  cancelling: false,
  error: null,
});

it("shows the shared queue and supports cancel and reorder through buttons and drag", () => {
  const running = span(50, "running", "running");
  const first = span(10, "queued", "first");
  const second = span(20, "queued", "second");
  const tracking: PlayerTrackingOut = {
    status: "tracking",
    progress: 30,
    device: "cpu",
    error: null,
    total_segments: 5,
    tracked_segments: 1,
    opposite_end_flip_y_ft: 2,
    spans: [first, second, span(30, "done", null), span(40, "pending", null), running],
    queue: [
      { ...running, id: "running", match_id: "match-1", status: "running" },
      { ...first, id: "other", match_id: "match-2", status: "queued" },
      { ...second, id: "second", match_id: "match-1", status: "queued" },
      { ...first, id: "first", match_id: "match-1", status: "queued" },
    ],
  };
  const onCancel = vi.fn<(id: string) => void>();
  const onReorder = vi.fn<(id: string, order: ReorderTrackingIn) => void>();
  const props = {
    matchId: "match-1",
    tracking,
    busy: false,
    error: null,
    onTrackAll: vi.fn<() => void>(),
    onTrack: vi.fn<(segment: PlaySegment) => void>(),
    onCancel,
    onReorder,
    onSeek: vi.fn<(frame: number) => void>(),
  };
  const { rerender } = render(<PlayerTrackingQueue {...props} />);

  expect(screen.getByRole("progressbar").getAttribute("value")).toBe("30");
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: /Track Main View · 40/ }).disabled,
  ).toBe(true);
  expect(screen.getByText("Needs a working Calibration")).toBeTruthy();
  expect(screen.getByText("Done")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Move Main View · 50–59 up" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Cancel Main View · 50–59" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel Main View · 10–19" }));
  expect(onCancel.mock.calls).toEqual([["running"], ["first"]]);

  const rows = within(screen.getByRole("list", { name: "Play Segments" })).getAllByRole("listitem");
  expect(rows.slice(0, 3).map((row) => row.firstElementChild?.textContent)).toEqual([
    "Main View · 50–59Running",
    "Main View · 20–29Queued #2",
    "Main View · 10–19Queued #3",
  ]);
  fireEvent.click(screen.getByRole("button", { name: "Move Main View · 20–29 up" }));
  fireEvent.click(screen.getByRole("button", { name: "Move Main View · 20–29 down" }));
  fireEvent.click(screen.getByRole("button", { name: "Move Main View · 10–19 to front" }));

  const source = screen.getByRole("button", { name: /Queued #3/ });
  const target = screen.getByRole("button", { name: /Queued #2/ });
  const transfer = {
    setData: vi.fn<(type: string, value: string) => void>(),
    effectAllowed: "",
    dropEffect: "",
  };
  fireEvent.dragStart(source, { dataTransfer: transfer });
  fireEvent.dragOver(target, { dataTransfer: transfer });
  fireEvent.drop(target, { dataTransfer: transfer });
  fireEvent.dragStart(target, { dataTransfer: transfer });
  fireEvent.dragOver(source, { dataTransfer: transfer });
  fireEvent.drop(source, { dataTransfer: transfer });
  expect(onReorder.mock.calls).toEqual([
    ["second", { relative_to: "other", placement: "before" }],
    ["second", { relative_to: "first", placement: "after" }],
    ["first", { relative_to: null, placement: "before" }],
    ["first", { relative_to: "second", placement: "before" }],
    ["second", { relative_to: "first", placement: "after" }],
  ]);

  const cancelling = { ...tracking, spans: [{ ...running, cancelling: true }, first, second] };
  rerender(<PlayerTrackingQueue {...props} tracking={cancelling} error="Queue changed" />);
  expect(screen.getByRole("alert").textContent).toBe("Queue changed");
  expect(screen.getByText("Cancelling")).toBeTruthy();
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Cancel Main View · 50–59" }).disabled,
  ).toBe(true);
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Track all untracked" }).disabled,
  ).toBe(false);
  rerender(<PlayerTrackingQueue {...props} tracking={cancelling} busy />);
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Track all untracked" }).disabled,
  ).toBe(true);
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Move Main View · 10–19 to front" })
      .disabled,
  ).toBe(true);
  expect(source.getAttribute("draggable")).toBe("false");
});

it("shows other Matches ahead of the first item for this Match", () => {
  render(
    <PlayerTrackingQueue
      matchId="match-1"
      tracking={{
        status: "idle",
        progress: 0,
        device: "cpu",
        error: null,
        total_segments: 0,
        tracked_segments: 0,
        opposite_end_flip_y_ft: 2,
        spans: [],
        queue: [
          {
            start_frame: 0,
            end_frame: 10,
            camera_view: "main",
            id: "1",
            match_id: "other",
            status: "running",
          },
          {
            start_frame: 12,
            end_frame: 20,
            camera_view: "main",
            id: "2",
            match_id: "other",
            status: "queued",
          },
        ],
      }}
      busy={false}
      error={null}
      onTrackAll={vi.fn<() => void>()}
      onTrack={vi.fn<(segment: PlaySegment) => void>()}
      onCancel={vi.fn<(id: string) => void>()}
      onReorder={vi.fn<(id: string, order: ReorderTrackingIn) => void>()}
      onSeek={vi.fn<(frame: number) => void>()}
    />,
  );
  expect(screen.getByRole("status").textContent).toBe("2 items from other Matches ahead");
});
