// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CameraView,
  CloudPhase,
  ComputeBackend,
  PlayerTrackingOut,
  PlayerTrackingSpanOut,
  PlaySegment,
  ReorderTrackingIn,
  TrackingItemOut,
} from "../api/client";
import { setComputeBackend } from "../lib/settings";
import { PlayerTrackingQueue } from "./PlayerTrackingQueue";

afterEach(cleanup);

const span = (
  start: number,
  status: PlayerTrackingSpanOut["status"],
  id: string | null,
  view: CameraView = "main",
): PlayerTrackingSpanOut => ({
  start_frame: start,
  end_frame: start + 9,
  camera_view: view,
  item_id: id,
  backend: id === null ? null : "local",
  phase: null,
  tracked: status === "done",
  mapped: start !== 40,
  status,
  cancelling: false,
  error: null,
});

it("lists work in progress in queue order, with cancel and reorder through buttons and drag", () => {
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
    solve: { state: "idle", solved_segments: 0, total_segments: 0, error: null },
    ball_event_spans: [],
    ball_model: "wasb-sbdt/pickleball-v1",
    ball_model_warning: null,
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
  const props = queueProps(tracking);
  const { rerender } = render(<PlayerTrackingQueue {...props} />);

  expect(
    screen.getByRole("progressbar", { name: "Main View · 50–59 progress" }).getAttribute("value"),
  ).toBe("30");
  expect(screen.getAllByRole("progressbar")).toHaveLength(1);
  expect(
    screen.getAllByRole("button", { name: /^Cancel / }).map((b) => b.getAttribute("aria-label")),
  ).toEqual(["Cancel Main View · 50–59", "Cancel Main View · 20–29", "Cancel Main View · 10–19"]);
  expect(screen.getAllByText(/^(Running|Queued #\d)$/).map((s) => s.textContent)).toEqual([
    "Running",
    "Queued #2",
    "Queued #3",
  ]);
  expect(screen.queryByRole("button", { name: "Move Main View · 50–59 up" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Cancel Main View · 50–59" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel Main View · 10–19" }));
  expect(props.onCancel.mock.calls).toEqual([["running"], ["first"]]);

  fireEvent.click(screen.getByRole("button", { name: "Move Main View · 20–29 up" }));
  fireEvent.click(screen.getByRole("button", { name: "Move Main View · 20–29 down" }));
  fireEvent.click(screen.getByRole("button", { name: "Move Main View · 10–19 to front" }));

  const source = screen.getByTitle("Drag to reorder Main View · 10–19");
  const target = screen.getByTitle("Drag to reorder Main View · 20–29");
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
  expect(props.onReorder.mock.calls).toEqual([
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
  rerender(<PlayerTrackingQueue {...props} tracking={cancelling} busy />);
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
        solve: { state: "idle", solved_segments: 0, total_segments: 0, error: null },
        ball_event_spans: [],
        ball_model: "wasb-sbdt/pickleball-v1",
        ball_model_warning: null,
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
      onTrack={vi.fn<(segments: PlaySegment[]) => void>()}
      onCancel={vi.fn<(id: string) => void>()}
      onReorder={vi.fn<(id: string, order: ReorderTrackingIn) => void>()}
      onSeek={vi.fn<(frame: number) => void>()}
      onCalibrate={vi.fn<(frame: number) => void>()}
    />,
  );
  expect(screen.getByRole("status").textContent).toBe("2 items from other Matches ahead");
});

const queueProps = (tracking: PlayerTrackingOut) => ({
  matchId: "match-1",
  tracking,
  busy: false,
  error: null,
  onTrack:
    vi.fn<(segments: PlaySegment[], backend: ComputeBackend, onQueued: () => void) => void>(),
  onCancel: vi.fn<(id: string) => void>(),
  onReorder: vi.fn<(id: string, order: ReorderTrackingIn) => void>(),
  onSeek: vi.fn<(frame: number) => void>(),
  onCalibrate: vi.fn<(frame: number) => void>(),
});

const idle = (spans: PlayerTrackingSpanOut[]): PlayerTrackingOut => ({
  status: "idle",
  progress: 0,
  device: "cpu",
  error: null,
  total_segments: spans.length,
  tracked_segments: 0,
  opposite_end_flip_y_ft: 2,
  solve: { state: "idle", solved_segments: 0, total_segments: 0, error: null },
  ball_event_spans: [],
  ball_model: "wasb-sbdt/pickleball-v1",
  ball_model_warning: null,
  ball_spans: [],
  spans,
  queue: [],
});

it("keeps the tracking count current across Matches while the section is collapsed", () => {
  const tracking = idle([span(10, "pending", null)]);
  const props = queueProps(tracking);
  const { rerender } = render(<PlayerTrackingQueue {...props} />);
  fireEvent.click(screen.getByRole("button", { name: /Player Tracking.*0\/1 tracked/ }));
  expect(screen.queryByRole("button", { name: /Track selected/ })).toBeNull();

  rerender(
    <PlayerTrackingQueue
      {...props}
      matchId="match-2"
      tracking={{ ...tracking, tracked_segments: 1 }}
    />,
  );
  const heading = screen.getByRole("button", { name: /Player Tracking.*1\/1 tracked/ });
  expect(heading.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(heading);
  expect(screen.getByRole("button", { name: /Track selected/ })).toBeTruthy();
});

describe("Compute Backend choice", () => {
  afterEach(() => {
    act(() => setComputeBackend("local"));
    localStorage.clear();
  });

  it("tracks the selection on the chosen Compute Backend and keeps the choice in Settings", () => {
    const props = queueProps(idle([span(10, "pending", null)]));
    render(<PlayerTrackingQueue {...props} />);
    const backend = screen.getByRole<HTMLSelectElement>("combobox", { name: "Compute Backend" });
    expect(backend.value).toBe("local");
    expect([...backend.options].map((option) => option.textContent)).toEqual(["Local", "Cloud"]);
    expect(screen.queryByText(/Run on/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Track all/ })).toBeNull();

    fireEvent.click(checkbox(10)!);
    fireEvent.click(trackSelected(1));
    fireEvent.change(backend, { target: { value: "cloud" } });
    expect(JSON.parse(localStorage.getItem("pb-tokei:settings") ?? "{}").computeBackend).toBe(
      "cloud",
    );
    fireEvent.click(trackSelected(1));

    const segment = { start_frame: 10, end_frame: 19, camera_view: "main" };
    expect(props.onTrack.mock.calls.map((call) => call.slice(0, 2))).toEqual([
      [[segment], "local"],
      [[segment], "cloud"],
    ]);
  });

  it("keeps the choice from the Settings store", () => {
    act(() => setComputeBackend("cloud"));
    render(<PlayerTrackingQueue {...queueProps(idle([span(10, "pending", null)]))} />);
    expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Compute Backend" }).value).toBe(
      "cloud",
    );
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

  expect(
    screen.getAllByRole("button", { name: /^Cancel / }).map((b) => b.getAttribute("aria-label")),
  ).toEqual([60, 0, 10, 20, 30, 50].map((start) => `Cancel Main View · ${start}–${start + 9}`));
  expect(
    screen
      .getAllByText(/^(Uploading|Submitted|Running|Fetching|Queued #\d)$/)
      .map((s) => s.textContent),
  ).toEqual(["Queued #1", "Uploading", "Submitted", "Running", "Fetching", "Queued #1"]);
  expect(
    screen.getAllByText(/^(Local|Cloud)$/, { selector: "span" }).map((s) => s.textContent),
  ).toEqual(["Local", "Cloud", "Cloud", "Cloud", "Cloud", "Cloud"]);
  expect(checkbox(70)).toBeTruthy();
  expect(screen.getByText("The cloud job failed")).toBeTruthy();
  // Only a local item reports sample progress, so a cloud item's bar has no value.
  expect(
    screen.getByRole("progressbar", { name: "Main View · 20–29 progress" }).hasAttribute("value"),
  ).toBe(false);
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

const dragOnto = (source: HTMLElement, target: HTMLElement) => {
  const transfer = {
    setData: vi.fn<(type: string, value: string) => void>(),
    effectAllowed: "",
    dropEffect: "",
  };
  fireEvent.dragStart(source, { dataTransfer: transfer });
  fireEvent.dragOver(target, { dataTransfer: transfer });
  fireEvent.drop(target, { dataTransfer: transfer });
  fireEvent.dragEnd(source, { dataTransfer: transfer });
};

const queued = (spans: PlayerTrackingSpanOut[]): PlayerTrackingOut => ({
  ...idle(spans),
  status: "tracking",
  queue: spans.map((s) => item(s)),
});

const moveButtons = () =>
  screen.getAllByRole<HTMLButtonElement>("button", { name: /^Move Main View · 10–19/ });

describe("reordering", () => {
  const waiting = [
    span(0, "queued", "first"),
    span(10, "queued", "second"),
    span(20, "queued", "third"),
  ];

  it("disables moving and dragging while busy", () => {
    const props = queueProps(queued(waiting));
    const { rerender } = render(<PlayerTrackingQueue {...props} />);
    expect(moveButtons().map((button) => button.disabled)).toEqual([false, false, false]);

    rerender(<PlayerTrackingQueue {...props} busy />);
    expect(moveButtons().map((button) => button.disabled)).toEqual([true, true, true]);
    expect(screen.queryByTitle(/^Drag to reorder/)).toBeNull();
    const rows = screen.getAllByTitle(/^Seek to Main View/).map((seek) => seek.parentElement!);
    dragOnto(rows[1]!, rows[0]!);
    expect(props.onReorder).not.toHaveBeenCalled();
  });

  it("keeps a cloud item out of the local queue's order", () => {
    const cloud = { ...span(30, "queued", "cloud"), backend: "cloud" as const };
    const props = queueProps(queued([...waiting, cloud]));
    render(<PlayerTrackingQueue {...props} />);

    dragOnto(
      screen.getByTitle("Drag to reorder Main View · 30–39"),
      screen.getByTitle("Drag to reorder Main View · 0–9"),
    );
    dragOnto(
      screen.getByTitle("Drag to reorder Main View · 0–9"),
      screen.getByTitle("Drag to reorder Main View · 30–39"),
    );
    expect(props.onReorder).not.toHaveBeenCalled();
  });
});

it("shows nothing about the ball", () => {
  const ballItem: TrackingItemOut = {
    start_frame: 10,
    end_frame: 19,
    camera_view: "main",
    id: "ball-1",
    match_id: "match-1",
    task_kind: "ball",
    status: "running",
    backend: "local",
    phase: null,
  };
  const tracking: PlayerTrackingOut = {
    ...idle([span(10, "pending", null)]),
    status: "tracking",
    ball_spans: [
      {
        start_frame: 10,
        end_frame: 19,
        camera_view: "main",
        tracked: false,
        status: "error",
        item_id: null,
        backend: null,
        phase: null,
        cancelling: false,
        error: "Ball weights sha256 mismatch",
      },
    ],
    queue: [ballItem],
  };
  render(<PlayerTrackingQueue {...queueProps(tracking)} />);

  const panel = screen.getByRole("region", { name: "Player Tracking" });
  expect(panel.textContent).not.toMatch(/ball/i);
  expect(screen.queryByRole("button", { name: /ball/i })).toBeNull();
});

const checkbox = (start: number, view = "Main View") =>
  screen.queryByRole<HTMLInputElement>("checkbox", {
    name: `Select ${view} · ${start}–${start + 9}`,
  });

const trackSelected = (count: number) =>
  screen.getByRole<HTMLButtonElement>("button", {
    name: count === 0 ? "Track selected" : `Track ${count} selected`,
  });

describe("selection", () => {
  it("offers a checkbox only on mapped rows with nothing queued or running", () => {
    render(
      <PlayerTrackingQueue
        {...queueProps(
          idle([
            span(0, "pending", null),
            span(10, "error", null),
            span(20, "cancelled", null),
            { ...span(30, "running", "cancelling"), cancelling: true }, // Until the cancel lands.
            span(40, "pending", null), // Unmapped.
            span(50, "done", null),
            span(60, "queued", "queued"),
            span(70, "running", "running"),
          ]),
        )}
      />,
    );
    expect([0, 10, 20, 30, 40, 50, 60, 70].map((start) => checkbox(start) !== null)).toEqual([
      true,
      true,
      true,
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(screen.queryByRole("button", { name: /^Track Main View/ })).toBeNull();
    expect(screen.queryByText(/\+ Track/)).toBeNull();
  });

  it("offers no checkbox before the footage is ready", () => {
    render(
      <PlayerTrackingQueue
        {...queueProps({ ...idle([span(0, "pending", null)]), status: "no_video" })}
      />,
    );
    expect(checkbox(0)).toBeNull();
    expect(screen.getByText("Download and convert footage first")).toBeTruthy();
  });

  it("tracks the ticked rows in timeline order and clears the selection once queued", () => {
    const props = queueProps(
      idle([span(0, "pending", null), span(10, "pending", null), span(20, "error", null)]),
    );
    render(<PlayerTrackingQueue {...props} />);
    expect(trackSelected(0).disabled).toBe(true);

    fireEvent.click(checkbox(20)!);
    fireEvent.click(checkbox(0)!);
    fireEvent.click(trackSelected(2));

    expect(props.onTrack).toHaveBeenCalledOnce();
    const [segments, backend, onQueued] = props.onTrack.mock.calls[0]!;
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

  it("drops a ticked row once it can no longer be tracked", () => {
    const props = queueProps(idle([span(0, "pending", null), span(10, "pending", null)]));
    const { rerender } = render(<PlayerTrackingQueue {...props} />);
    fireEvent.click(checkbox(0)!);
    fireEvent.click(checkbox(10)!);

    rerender(
      <PlayerTrackingQueue
        {...props}
        tracking={idle([span(0, "queued", "first"), span(10, "pending", null)])}
      />,
    );
    expect(checkbox(0)).toBeNull();
    expect(trackSelected(1)).toBeTruthy();

    rerender(<PlayerTrackingQueue {...props} tracking={null} />);
    rerender(
      <PlayerTrackingQueue
        {...props}
        tracking={idle([span(0, "error", null), span(10, "pending", null)])}
      />,
    );
    expect(checkbox(0)!.checked).toBe(false);
    expect(checkbox(10)!.checked).toBe(true);
  });
  it("selects every trackable row of a Camera View, or every row on screen", () => {
    render(
      <PlayerTrackingQueue
        {...queueProps(
          idle([
            span(0, "pending", null),
            span(10, "pending", null),
            span(20, "done", null),
            span(100, "pending", null, "sideline"),
          ]),
        )}
      />,
    );
    const main = screen.getByRole<HTMLInputElement>("checkbox", {
      name: "Select every trackable Main View Play Segment",
    });
    fireEvent.click(checkbox(0)!);
    expect([main.checked, main.indeterminate]).toEqual([false, true]);
    expect(
      within(screen.getByRole("region", { name: "Main View" })).getByText(/· 1 selected$/),
    ).toBeTruthy();

    fireEvent.click(main);
    expect([checkbox(0)!.checked, checkbox(10)!.checked]).toEqual([true, true]);
    expect([main.checked, main.indeterminate]).toEqual([true, false]);
    expect(checkbox(100, "Sideline View")!.checked).toBe(false);
    fireEvent.click(main);
    expect(trackSelected(0).disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Select all" }));
    expect(trackSelected(3)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "None" }));
    expect(trackSelected(0).disabled).toBe(true);
  });

  it("selects or clears a range with Shift-click, across Camera Views in on-screen order", () => {
    const props = queueProps(
      idle([
        span(0, "pending", null),
        span(10, "pending", null),
        span(20, "pending", null),
        span(100, "pending", null, "sideline"),
        span(110, "pending", null, "sideline"),
      ]),
    );
    render(<PlayerTrackingQueue {...props} />);

    fireEvent.click(checkbox(10)!);
    fireEvent.click(checkbox(100, "Sideline View")!, { shiftKey: true });
    fireEvent.click(checkbox(0)!, { shiftKey: true });
    fireEvent.click(checkbox(20)!, { shiftKey: true });
    fireEvent.click(trackSelected(1));

    expect(props.onTrack.mock.calls[0]?.[0]).toEqual([
      { start_frame: 100, end_frame: 109, camera_view: "sideline" },
    ]);
  });

  it("unticks a Camera View's rows when its card collapses", () => {
    const props = queueProps(idle([span(0, "pending", null), span(10, "pending", null)]));
    render(<PlayerTrackingQueue {...props} />);
    fireEvent.click(checkbox(0)!);
    fireEvent.click(checkbox(10)!);
    expect(trackSelected(2)).toBeTruthy();

    const toggle = screen.getByRole("button", { name: "Main View Play Segments" });
    fireEvent.click(toggle);
    expect(trackSelected(0).disabled).toBe(true);

    fireEvent.click(toggle);
    expect([checkbox(0)!.checked, checkbox(10)!.checked]).toEqual([false, false]);
  });

  it("tracks only the open Camera View after another collapses", () => {
    const props = queueProps(
      idle([
        span(0, "pending", null),
        span(10, "pending", null),
        span(100, "pending", null, "sideline"),
        span(110, "pending", null, "sideline"),
      ]),
    );
    render(<PlayerTrackingQueue {...props} />);
    fireEvent.click(checkbox(0)!);
    fireEvent.click(screen.getByRole("button", { name: "Main View Play Segments" }));
    fireEvent.click(screen.getByRole("button", { name: "Select all" }));
    fireEvent.click(trackSelected(2));

    expect(props.onTrack.mock.calls[0]?.[0]).toEqual([
      { start_frame: 100, end_frame: 109, camera_view: "sideline" },
      { start_frame: 110, end_frame: 119, camera_view: "sideline" },
    ]);
  });

  it("offers a failed row again with its error", () => {
    const failed = { ...span(10, "error", null), error: "Cloud worker ran out of memory" };
    const props = queueProps(idle([span(0, "done", null), failed]));
    render(<PlayerTrackingQueue {...props} />);

    const card = screen.getByRole("region", { name: "Main View" });
    expect(card.textContent).toContain("1 failed");
    expect(within(card).getByText("Cloud worker ran out of memory")).toBeTruthy();
    expect(within(card).getByRole("img", { name: "Failed" })).toBeTruthy();
    fireEvent.click(checkbox(10)!);
    fireEvent.click(trackSelected(1));
    expect(props.onTrack.mock.calls[0]?.[0]).toEqual([
      { start_frame: 10, end_frame: 19, camera_view: "main" },
    ]);
  });
});

/** The Play Segments a seek button is offered for, so hidden rows drop out. */
const seekTargets = (container: HTMLElement) =>
  within(container)
    .getAllByRole("button")
    .map((button) => button.title)
    .filter((title) => title.startsWith("Seek to "))
    .map((title) => title.slice("Seek to ".length));

describe("locked and tracked rows", () => {
  it("says why a row is locked and opens Landmarks at it", () => {
    const props = queueProps(idle([span(0, "pending", null), span(40, "pending", null)]));
    render(<PlayerTrackingQueue {...props} />);

    const card = screen.getByRole("region", { name: "Main View" });
    expect(within(card).getByText("· 1 needs Calibration", { exact: false })).toBeTruthy();
    expect(checkbox(40)).toBeNull();
    expect(within(card).getByText("Needs a working Calibration")).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "Calibrate" }));
    expect(props.onCalibrate).toHaveBeenCalledExactlyOnceWith(40);
  });

  it("folds a Camera View with no working Calibration behind a banner", () => {
    const unmapped = (start: number) => ({
      ...span(start, "pending", null, "sideline"),
      mapped: false,
    });
    const props = queueProps(idle([span(0, "pending", null), unmapped(110), unmapped(100)]));
    render(<PlayerTrackingQueue {...props} />);

    const card = screen.getByRole("region", { name: "Sideline View" });
    expect(
      within(card).getByText(
        "No working Sideline View Calibration yet, so Player Tracking can’t map any of its 2 Play Segments.",
      ),
    ).toBeTruthy();
    expect(card.textContent).not.toContain("need");
    const toggle = within(card).getByRole("button", { name: "Sideline View Play Segments" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(seekTargets(card)).toEqual([]);
    expect(seekTargets(screen.getByRole("region", { name: "Main View" }))).toEqual([
      "Main View · 0–9",
    ]);

    fireEvent.click(within(card).getByRole("button", { name: "Calibrate" }));
    expect(props.onCalibrate).toHaveBeenCalledExactlyOnceWith(100);

    fireEvent.click(toggle);
    expect(seekTargets(card)).toEqual(["Sideline View · 100–109", "Sideline View · 110–119"]);
    expect(within(card).getAllByRole("button", { name: "Calibrate" })).toHaveLength(3);
  });

  it("folds tracked rows behind Show", () => {
    const props = queueProps(
      idle([span(0, "done", null), span(10, "done", null), span(20, "pending", null)]),
    );
    render(<PlayerTrackingQueue {...props} />);

    const card = screen.getByRole("region", { name: "Main View" });
    expect(within(card).getByText(/^3 Play Segments · 2 tracked/)).toBeTruthy();
    expect(seekTargets(card)).toEqual(["Main View · 20–29"]);
    const fold = within(card).getByRole("button", { name: /2 Play Segments tracked/ });
    expect([fold.getAttribute("aria-expanded"), fold.textContent]).toEqual([
      "false",
      "2 Play Segments trackedShow",
    ]);

    fireEvent.click(fold);
    expect(seekTargets(card)).toEqual([
      "Main View · 20–29",
      "Main View · 0–9",
      "Main View · 10–19",
    ]);
    expect(fold.textContent).toBe("2 Play Segments trackedHide");
    fireEvent.click(within(card).getByTitle("Seek to Main View · 10–19"));
    expect(props.onSeek).toHaveBeenCalledExactlyOnceWith(10);

    fireEvent.click(fold);
    expect(seekTargets(card)).toEqual(["Main View · 20–29"]);
  });
});

it("shows the local item's sample progress when cloud items run alongside it", () => {
  const spans = [
    { ...span(0, "running", "cloud-0"), backend: "cloud" as const, phase: "running" as const },
    span(10, "running", "local-10"),
  ];
  const tracking: PlayerTrackingOut = {
    ...idle(spans),
    status: "tracking",
    progress: 45,
    queue: spans.map((s) => item(s)),
  };
  render(<PlayerTrackingQueue {...queueProps(tracking)} />);
  expect(
    screen.getByRole("progressbar", { name: "Main View · 10–19 progress" }).getAttribute("value"),
  ).toBe("45");
  expect(
    screen.getByRole("progressbar", { name: "Main View · 0–9 progress" }).hasAttribute("value"),
  ).toBe(false);
});

const solving = (
  state: PlayerTrackingOut["solve"]["state"],
  solved: number,
  error: string | null = null,
): PlayerTrackingOut => ({
  ...idle([{ ...span(10, "done", null), mapped: true }]),
  status: "ready",
  tracked_segments: 1,
  solve: { state, solved_segments: solved, total_segments: 3, error },
});

describe("Solving positions", () => {
  it("shows the solve's progress while it runs, then clears once it lands", () => {
    const props = queueProps(solving("solving", 1));
    const { rerender } = render(<PlayerTrackingQueue {...props} />);
    expect(screen.getByText("Solving positions… 1/3")).toBeTruthy();
    const bar = screen.getByRole("progressbar", { name: "Solving positions" });
    expect([bar.getAttribute("value"), bar.getAttribute("max")]).toEqual(["1", "3"]);

    rerender(<PlayerTrackingQueue {...props} tracking={solving("idle", 3)} />);
    expect(screen.queryByText(/Solving positions/)).toBeNull();
    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("shows a running Play Segment's progress and the solve together", () => {
    const tracking = solving("solving", 2);
    const running = span(20, "running", "running");
    render(
      <PlayerTrackingQueue
        {...queueProps({
          ...tracking,
          status: "tracking",
          progress: 45,
          spans: [...tracking.spans, running],
          queue: [item(running)],
        })}
      />,
    );
    expect(
      screen.getByRole("progressbar", { name: "Main View · 20–29 progress" }).getAttribute("value"),
    ).toBe("45");
    expect(
      screen.getByRole("progressbar", { name: "Solving positions" }).getAttribute("value"),
    ).toBe("2");
  });

  it("shows an empty bar while solving a Match with no Play Segments", () => {
    render(
      <PlayerTrackingQueue
        {...queueProps({
          ...solving("solving", 0),
          solve: { state: "solving", solved_segments: 0, total_segments: 0, error: null },
        })}
      />,
    );
    expect(screen.getByText("Solving positions… 0/0")).toBeTruthy();
    const bar = screen.getByRole("progressbar", { name: "Solving positions" });
    expect([bar.getAttribute("value"), bar.getAttribute("max")]).toEqual(["0", "1"]);
  });

  it("says the solve failed even without a message", () => {
    render(<PlayerTrackingQueue {...queueProps(solving("error", 1))} />);
    expect(screen.getByRole("alert").textContent).toBe("Couldn't solve positions");
  });

  it("says why positions are missing when the solve failed", () => {
    render(<PlayerTrackingQueue {...queueProps(solving("error", 1, "Layer 1 file unreadable"))} />);
    expect(screen.getByRole("alert").textContent).toBe(
      "Couldn't solve positions: Layer 1 file unreadable",
    );
    expect(screen.queryByRole("progressbar")).toBeNull();
  });
});
