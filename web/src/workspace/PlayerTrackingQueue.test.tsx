// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CloudPhase,
  ComputeBackend,
  PlayerTrackingOut,
  PlayerTrackingSpanOut,
  PlaySegment,
  ReorderTrackingIn,
  TrackingItemOut,
  TrackingSpanOut,
} from "../api/client";
import { setComputeBackend } from "../lib/settings";
import { PlayerTrackingQueue } from "./PlayerTrackingQueue";

afterEach(cleanup);

const span = (start: number, status: PlayerTrackingSpanOut["status"], id: string | null) => ({
  start_frame: start,
  end_frame: start + 9,
  camera_view: "main" as const,
  item_id: id,
  backend: id === null ? null : ("local" as const),
  phase: null,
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
    ball_spans: [],
    spans: [first, second, span(30, "done", null), span(40, "pending", null), running],
    queue: [
      {
        ...running,
        id: "running",
        match_id: "match-1",
        task_kind: "player_layer1",
        status: "running",
        backend: "local",
      },
      {
        ...first,
        id: "other",
        match_id: "match-2",
        task_kind: "player_layer1",
        status: "queued",
        backend: "local",
      },
      {
        ...second,
        id: "second",
        match_id: "match-1",
        task_kind: "player_layer1",
        status: "queued",
        backend: "local",
      },
      {
        ...first,
        id: "first",
        match_id: "match-1",
        task_kind: "player_layer1",
        status: "queued",
        backend: "local",
      },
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
    onTrackBall: vi.fn<() => void>(),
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
    "Main View · 50–59LocalRunning",
    "Main View · 20–29LocalQueued #2",
    "Main View · 10–19LocalQueued #3",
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
        ball_spans: [],
        spans: [],
        queue: [
          {
            start_frame: 0,
            end_frame: 10,
            camera_view: "main",
            id: "1",
            match_id: "other",
            task_kind: "player_layer1",
            status: "running",
            backend: "local",
            phase: null,
          },
          {
            start_frame: 12,
            end_frame: 20,
            camera_view: "main",
            id: "2",
            match_id: "other",
            task_kind: "player_layer1",
            status: "queued",
            backend: "local",
            phase: null,
          },
        ],
      }}
      busy={false}
      error={null}
      onTrackAll={vi.fn<() => void>()}
      onTrackBall={vi.fn<() => void>()}
      onTrack={vi.fn<(segment: PlaySegment) => void>()}
      onCancel={vi.fn<(id: string) => void>()}
      onReorder={vi.fn<(id: string, order: ReorderTrackingIn) => void>()}
      onSeek={vi.fn<(frame: number) => void>()}
    />,
  );
  expect(screen.getByRole("status").textContent).toBe("2 items from other Matches ahead");
});

const queueProps = (tracking: PlayerTrackingOut) => ({
  matchId: "match-1",
  tracking,
  busy: false,
  error: null,
  onTrackAll: vi.fn<(backend: ComputeBackend) => void>(),
  onTrackBall: vi.fn<(backend: ComputeBackend) => void>(),
  onTrack: vi.fn<(segment: PlaySegment, backend: ComputeBackend) => void>(),
  onCancel: vi.fn<(id: string) => void>(),
  onReorder: vi.fn<(id: string, order: ReorderTrackingIn) => void>(),
  onSeek: vi.fn<(frame: number) => void>(),
});

const idle = (spans: PlayerTrackingSpanOut[]): PlayerTrackingOut => ({
  status: "idle",
  progress: 0,
  device: "cpu",
  error: null,
  total_segments: spans.length,
  tracked_segments: 0,
  opposite_end_flip_y_ft: 2,
  ball_spans: [],
  spans,
  queue: [],
});

describe("Compute Backend choice", () => {
  afterEach(() => {
    act(() => setComputeBackend("local"));
    localStorage.clear();
  });

  it("runs locally until cloud is chosen, then labels every action as on cloud", () => {
    const props = queueProps(idle([span(10, "pending", null)]));
    render(<PlayerTrackingQueue {...props} />);
    const backend = screen.getByRole<HTMLSelectElement>("combobox", { name: "Compute Backend" });
    expect(backend.value).toBe("local");
    fireEvent.click(screen.getByRole("button", { name: "Track all untracked" }));
    fireEvent.click(screen.getByRole("button", { name: "Track Main View · 10–19" }));

    fireEvent.change(backend, { target: { value: "cloud" } });
    expect(JSON.parse(localStorage.getItem("pb-tokei:settings") ?? "{}").computeBackend).toBe(
      "cloud",
    );
    expect(screen.queryByRole("button", { name: "Track all untracked" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Track all untracked on cloud" }));
    const trackOne = screen.getByRole("button", { name: "Track Main View · 10–19 on cloud" });
    expect(trackOne.textContent).toBe("+ Track on cloud");
    fireEvent.click(trackOne);

    const segment = { start_frame: 10, end_frame: 19, camera_view: "main" };
    expect(props.onTrackAll.mock.calls).toEqual([["local"], ["cloud"]]);
    expect(props.onTrack.mock.calls).toEqual([
      [segment, "local"],
      [segment, "cloud"],
    ]);
  });

  it("keeps the choice from the Settings store", () => {
    act(() => setComputeBackend("cloud"));
    render(<PlayerTrackingQueue {...queueProps(idle([span(10, "pending", null)]))} />);
    expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Compute Backend" }).value).toBe(
      "cloud",
    );
    expect(screen.getByRole("button", { name: "Track all untracked on cloud" })).toBeTruthy();
  });
});

const item = (s: PlayerTrackingSpanOut, matchId = "match-1"): TrackingItemOut => ({
  start_frame: s.start_frame,
  end_frame: s.end_frame,
  camera_view: s.camera_view,
  id: s.item_id ?? "",
  match_id: matchId,
  task_kind: "player_layer1",
  status: s.status as "queued" | "running",
  backend: s.backend ?? "local",
  phase: s.phase,
});

it("shows each item's backend and cloud phase, numbering each backend's waiting items", () => {
  const cloud = (start: number, status: "queued" | "running", phase: CloudPhase | null) => ({
    ...span(start, status, `cloud-${start}`),
    backend: "cloud" as const,
    phase,
  });
  const spans = [
    cloud(0, "running", "uploading"),
    cloud(10, "running", "submitted"),
    cloud(20, "running", "running"),
    cloud(30, "running", "fetching"),
    cloud(50, "queued", null),
    span(60, "queued", "local-60"),
    { ...span(70, "error", "cloud-70"), backend: "cloud" as const, error: "The cloud job failed" },
  ];
  const tracking: PlayerTrackingOut = {
    ...idle(spans),
    status: "tracking",
    progress: 0,
    queue: [
      { ...item(span(90, "running", "other-local")), match_id: "match-2" },
      item(spans[5]!),
      ...spans.slice(0, 5).map((s) => item(s)),
    ],
  };
  render(<PlayerTrackingQueue {...queueProps(tracking)} />);

  const rows = within(screen.getByRole("list", { name: "Play Segments" })).getAllByRole("listitem");
  expect(rows.map((row) => row.firstElementChild?.textContent)).toEqual([
    "Main View · 60–69LocalQueued #1",
    "Main View · 0–9CloudUploading",
    "Main View · 10–19CloudSubmitted",
    "Main View · 20–29CloudRunning",
    "Main View · 30–39CloudFetching",
    "Main View · 50–59CloudQueued #1",
    "Main View · 70–79Error",
  ]);
  expect(screen.getByText("The cloud job failed")).toBeTruthy();
  // Only a local item reports sample progress.
  expect(screen.queryByRole("progressbar")).toBeNull();
  expect(screen.getByRole("status").textContent).toBe("1 item from other Matches ahead");
  for (const start of [0, 10, 20, 30, 50]) {
    expect(
      screen.getByRole("button", { name: `Cancel Main View · ${start}–${start + 9}` }),
    ).toBeTruthy();
  }
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Move Main View · 50–59 up" }).disabled,
  ).toBe(true);
});

const ballItem = (id: string, status: "queued" | "running", matchId = "match-1") => ({
  start_frame: 10,
  end_frame: 19,
  camera_view: "main" as const,
  id,
  match_id: matchId,
  task_kind: "ball" as const,
  status,
  backend: "local" as const,
  phase: null,
});

const ballSpan = (start: number, tracked: boolean): TrackingSpanOut => ({
  start_frame: start,
  end_frame: start + 9,
  camera_view: "main",
  tracked,
  status: tracked ? "done" : "pending",
  item_id: null,
  backend: null,
  phase: null,
  cancelling: false,
  error: null,
});

it("tracks the ball on the chosen Compute Backend and lists this Match's ball items", () => {
  const tracking: PlayerTrackingOut = {
    ...idle([span(10, "pending", null), span(20, "pending", null)]),
    ball_spans: [ballSpan(10, false), ballSpan(20, false)],
  };
  const props = queueProps(tracking);
  const { rerender } = render(<PlayerTrackingQueue {...props} />);

  expect(screen.getByText("Ball 0/2 tracked")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Track ball" }));
  expect(props.onTrackBall.mock.calls).toEqual([["local"]]);
  expect(screen.queryByRole("list", { name: "Ball tracking items" })).toBeNull();

  const queued: PlayerTrackingOut = {
    ...tracking,
    status: "tracking",
    ball_spans: [ballSpan(10, false), ballSpan(20, true)],
    queue: [ballItem("ball-1", "running"), ballItem("ball-other", "queued", "match-2")],
  };
  rerender(<PlayerTrackingQueue {...props} tracking={queued} />);
  const rows = within(screen.getByRole("list", { name: "Ball tracking items" })).getAllByRole(
    "listitem",
  );
  expect(rows.map((row) => row.firstElementChild?.textContent)).toEqual([
    "Ball · Main View · 10–19",
  ]);
  expect(screen.getByText("Ball 1/2 tracked")).toBeTruthy();
  // Every Main View Play Segment is tracked or queued.
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Track ball" }).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Cancel Ball · Main View · 10–19" }));
  expect(props.onCancel.mock.calls).toEqual([["ball-1"]]);

  act(() => setComputeBackend("cloud"));
  rerender(<PlayerTrackingQueue {...props} tracking={tracking} />);
  fireEvent.click(screen.getByRole("button", { name: "Track ball on cloud" }));
  expect(props.onTrackBall.mock.calls).toEqual([["local"], ["cloud"]]);
  act(() => setComputeBackend("local"));
  localStorage.clear();
});

it("shows why ball tracking failed beside the ball count", () => {
  const tracking: PlayerTrackingOut = {
    ...idle([span(10, "pending", null)]),
    ball_spans: [{ ...ballSpan(10, false), error: "Ball weights sha256 mismatch" }],
  };
  render(<PlayerTrackingQueue {...queueProps(tracking)} />);

  expect(screen.getByText("Ball 0/1 tracked")).toBeTruthy();
  expect(screen.getByText("Ball tracking failed: Ball weights sha256 mismatch")).toBeTruthy();
});
