// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  Calibration,
  CalibrationOut,
  CameraMotionItemOut,
  CameraMotionOut,
  CameraMotionSpanOut,
  PlaySegment,
} from "../api/client";
import { fitKey } from "../lib/calibrations";
import { CalibrationPanel } from "./CalibrationPanel";

afterEach(() => {
  cleanup();
});

const SEGMENT: PlaySegment = { start_frame: 1000, end_frame: 1999, camera_view: "sideline" };

type PanelProps = Parameters<typeof CalibrationPanel>[0];

/** Auto-detect's button, whatever it reads. */
const button = () =>
  screen.getByRole<HTMLButtonElement>("button", { name: /^(Auto-detect|All Landmarks|Detecting)/ });

function motionSpan(
  start: number,
  status: CameraMotionSpanOut["status"],
  overrides: Partial<CameraMotionSpanOut> = {},
): CameraMotionSpanOut {
  const end = start + 9;
  return {
    start_frame: start,
    end_frame: end,
    camera_view: "main",
    calibrated: true,
    tracked: status === "done",
    status,
    item_id: status === "queued" || status === "running" ? `item-${start}` : null,
    cancelling: false,
    error: null,
    mapped_frames: status === "done" ? 10 : 0,
    unmapped_frames: 0,
    unmapped_ranges: [],
    ...overrides,
  };
}

function queueItem(
  span: CameraMotionSpanOut,
  overrides: Partial<CameraMotionItemOut> = {},
): CameraMotionItemOut {
  return {
    start_frame: span.start_frame,
    end_frame: span.end_frame,
    camera_view: span.camera_view,
    id: span.item_id ?? `item-${span.start_frame}`,
    match_id: "match-1",
    status: span.status === "running" ? "running" : "queued",
    ...overrides,
  };
}

function renderPanel(props: Partial<PanelProps> = {}) {
  const onSelect = vi.fn<PanelProps["onSelect"]>();
  const onSeek = vi.fn<PanelProps["onSeek"]>();
  const onDelete = vi.fn<PanelProps["onDelete"]>();
  const onReuse = vi.fn<PanelProps["onReuse"]>();
  const onReanchor = vi.fn<PanelProps["onReanchor"]>();
  const onMarkNotVisible = vi.fn<PanelProps["onMarkNotVisible"]>();
  const onClearLandmark = vi.fn<PanelProps["onClearLandmark"]>();
  const onConfirmLandmark = vi.fn<PanelProps["onConfirmLandmark"]>();
  const onConfirmAll = vi.fn<PanelProps["onConfirmAll"]>();
  const onCancelMotion = vi.fn<PanelProps["onCancelMotion"]>();
  const onReorderMotion = vi.fn<PanelProps["onReorderMotion"]>();
  const onRetryMotion = vi.fn<PanelProps["onRetryMotion"]>();
  const onAutoDetect = vi.fn<PanelProps["onAutoDetect"]>();
  const onUndoAutoDetect = vi.fn<PanelProps["onUndoAutoDetect"]>();

  const calibration: Calibration = {
    camera_view: "sideline",
    effective_from_frame: 1000,
    reference_frame: 1500,
    landmarks: {
      near_kitchen_left: { x: 0.2, y: 0.6, frame: 1500 },
      near_kitchen_right: { x: 0.8, y: 0.6, frame: 120 }, // carried over from outside segment
      far_kitchen_right: { x: 0.7, y: 0.3, frame: 1520 }, // clicked on another frame in segment
    },
    not_visible: ["near_baseline_left", "near_baseline_centre"],
  };

  const fit: CalibrationOut = {
    ...calibration,
    complete: false,
    image_to_court: null,
    court_to_image: null,
    errors: {},
    resolved_landmarks: {
      near_kitchen_left: { x: 0.2, y: 0.6 },
      far_kitchen_right: { x: 0.7, y: 0.3 },
    },
    unmapped_landmarks: ["near_kitchen_right"],
    worst_error_ft: null,
    needs_attention: true,
  };

  const element = (overrideProps: Partial<PanelProps>) => (
    <CalibrationPanel
      matchId="match-1"
      focused
      frame={1500}
      segment={SEGMENT}
      calibration={calibration}
      calibrations={[calibration]}
      fits={new Map([[fitKey(calibration), fit]])}
      motion={null}
      unmappedRange={undefined}
      selected="near_kitchen_right"
      onSelect={onSelect}
      onSeek={onSeek}
      onDelete={onDelete}
      onReuse={onReuse}
      onReanchor={onReanchor}
      onMarkNotVisible={onMarkNotVisible}
      onClearLandmark={onClearLandmark}
      onConfirmLandmark={onConfirmLandmark}
      onConfirmAll={onConfirmAll}
      onCancelMotion={onCancelMotion}
      onReorderMotion={onReorderMotion}
      onRetryMotion={onRetryMotion}
      onAutoDetect={onAutoDetect}
      onUndoAutoDetect={onUndoAutoDetect}
      {...props}
      {...overrideProps}
    />
  );

  const utils = render(element({}));

  return {
    ...utils,
    rerenderPanel: (nextProps: Partial<PanelProps>) => utils.rerender(element(nextProps)),
    onSelect,
    onSeek,
    onMarkNotVisible,
    onClearLandmark,
    onConfirmLandmark,
    onConfirmAll,
    onCancelMotion,
    onReorderMotion,
    onRetryMotion,
    onAutoDetect,
    onUndoAutoDetect,
  };
}

describe("CalibrationPanel", () => {
  it("shows placed, not visible, and remaining counts separately", () => {
    renderPanel();

    expect(screen.getByText("3 placed")).toBeTruthy();
    expect(screen.getByText("2 not visible")).toBeTruthy();
    expect(screen.getByText("7 remaining")).toBeTruthy();
  });

  it("distinguishes confirmed, carried-over, and other-frame Landmarks and wires actions", () => {
    const { onMarkNotVisible, onClearLandmark, onConfirmAll } = renderPanel();

    expect(screen.getByText("1 confirmed on ref 1500 · 1 carried over")).toBeTruthy();
    expect(screen.getByText("carried f120")).toBeTruthy();
    expect(screen.getByText("f1520")).toBeTruthy();
    expect(screen.getByText("unmapped")).toBeTruthy();
    expect(screen.getAllByText("not visible")).toHaveLength(2);

    // Selected Landmark is unmapped -> Confirm button is hidden.
    expect(screen.queryByRole("button", { name: /Confirm on f1500/i })).toBeNull();

    // `far_kitchen_right` is mapped in-frame -> Confirm all is available.
    fireEvent.click(screen.getByRole("button", { name: /Confirm all on f1500/i }));
    expect(onConfirmAll).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /^Not visible V$/i }));
    expect(onMarkNotVisible).toHaveBeenCalledWith("near_kitchen_right");

    fireEvent.click(screen.getByRole("button", { name: /^Clear X$/i }));
    expect(onClearLandmark).toHaveBeenCalledWith("near_kitchen_right");
  });

  it("shows Confirm on reference_frame for a mapped off-ref Landmark, and hides it off reference_frame", () => {
    const onRef = renderPanel({ selected: "far_kitchen_right" });
    fireEvent.click(screen.getByRole("button", { name: /Confirm on f1500/i }));
    expect(onRef.onConfirmLandmark).toHaveBeenCalledWith("far_kitchen_right");

    cleanup();

    const offRef = renderPanel({ frame: 1520, selected: "near_kitchen_right" });
    expect(screen.queryByRole("button", { name: /Confirm on f/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Confirm all on f/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Go to ref 1500/i }));
    expect(offRef.onSeek).toHaveBeenCalledWith(1500);
  });

  describe("Auto-detect", () => {
    const empty: Calibration = {
      camera_view: "sideline",
      effective_from_frame: 1000,
      reference_frame: 1500,
      landmarks: {},
      not_visible: [],
    };

    it("names what it will fill, and is disabled once every Landmark is placed or marked", () => {
      const { rerenderPanel, onAutoDetect } = renderPanel();
      expect(button().textContent).toBe("Auto-detect 7 remainingA");
      expect(
        screen.getByText("Fills the 7 remaining Landmarks. Your clicks stay where they are."),
      ).toBeTruthy();
      fireEvent.click(button());
      expect(onAutoDetect).toHaveBeenCalledOnce();

      rerenderPanel({ calibration: empty });
      expect(button().textContent).toBe("Auto-detect LandmarksA");
      expect(
        screen.getByText(
          "Finds the court lines on this frame and places every Landmark it can see.",
        ),
      ).toBeTruthy();

      const all = Object.fromEntries(
        ["far_kitchen_left", "far_kitchen_centre", "far_baseline_left", "far_baseline_centre"].map(
          (lm) => [lm, { x: 0.5, y: 0.5, frame: 1500 }],
        ),
      );
      rerenderPanel({
        calibration: {
          ...empty,
          landmarks: all,
          not_visible: [
            "near_baseline_left",
            "near_baseline_centre",
            "near_baseline_right",
            "near_kitchen_left",
            "near_kitchen_centre",
            "near_kitchen_right",
            "far_kitchen_right",
            "far_baseline_right",
          ],
        },
      });
      expect(button().textContent).toBe("All Landmarks placedA");
      expect(button().disabled).toBe(true);
    });

    it("can't run without the converted video", () => {
      renderPanel({ autoDetectUnavailable: "Auto-detect needs the converted video" });
      expect(button().disabled).toBe(true);
      expect(button().title).toBe("Auto-detect needs the converted video");
    });

    it("shows it running, then what it placed, with an icon to undo it", () => {
      const { rerenderPanel, onUndoAutoDetect } = renderPanel({
        autoDetect: { state: "running", frame: 1500 },
      });
      expect(button().textContent).toBe("Detecting…A");
      expect(button().disabled).toBe(true);
      expect(screen.getByRole("status").textContent).toBe("Looking for court lines on frame 1500…");

      rerenderPanel({
        selected: "far_kitchen_left",
        autoDetect: {
          state: "done",
          frame: 1500,
          placed: 7,
          notVisible: 3,
          left: ["far_kitchen_left", "far_kitchen_centre"],
          expected: {},
          undoable: true,
        },
      });
      expect(screen.getByRole("status").textContent).toBe(
        "✓Placed 7 · 3 out of shot, marked not visible · 2 left for you",
      );
      // The Landmarks left to click say so in the list.
      expect(screen.getAllByText("click on video")).toHaveLength(2);
      fireEvent.click(screen.getByRole("button", { name: "Undo auto-detect" }));
      expect(onUndoAutoDetect).toHaveBeenCalledOnce();

      rerenderPanel({
        autoDetect: {
          state: "done",
          frame: 1500,
          placed: 0,
          notVisible: 0,
          left: ["far_kitchen_left"],
          expected: {},
          undoable: false,
        },
      });
      expect(screen.getByRole("status").textContent).toBe("✓1 left for you");
      expect(screen.queryByRole("button", { name: "Undo auto-detect" })).toBeNull();
    });

    it("says when it found no court, or the request failed", () => {
      const { rerenderPanel } = renderPanel({ autoDetect: { state: "failed", frame: 1500 } });
      expect(screen.getByRole("alert").textContent).toBe(
        "✕No court found on frame 1500. Try a frame with a clearer view of the lines, or click the Landmarks by hand.",
      );
      expect(button().textContent).toBe("Auto-detect 7 remainingA");

      rerenderPanel({ autoDetect: { state: "error", frame: 1500, message: "Server error" } });
      expect(screen.getByRole("alert").textContent).toBe("✕Server error");
    });
  });

  describe("Camera Motion queue", () => {
    it("hides the Camera Motion section when no video is ready or both spans and queue are empty", () => {
      const { rerenderPanel } = renderPanel({ motion: null });
      expect(screen.queryByRole("region", { name: "Camera Motion" })).toBeNull();

      rerenderPanel({
        motion: {
          status: "no_video",
          error: null,
          progress: 0,
          tracked_spans: 0,
          total_spans: 0,
          unmapped_ranges: [],
          spans: [],
          queue: [],
        },
      });
      expect(screen.queryByRole("region", { name: "Camera Motion" })).toBeNull();

      rerenderPanel({
        motion: {
          status: "ready",
          error: null,
          progress: 0,
          tracked_spans: 0,
          total_spans: 0,
          unmapped_ranges: [],
          spans: [],
          queue: [],
        },
      });
      expect(screen.queryByRole("region", { name: "Camera Motion" })).toBeNull();
    });

    it("renders Play Segments in queue order with running progress, cancel, and button/drag reorder without a Compute Backend picker", () => {
      const running = motionSpan(50, "running", { item_id: "running" });
      const first = motionSpan(10, "queued", { item_id: "first" });
      const second = motionSpan(20, "queued", { item_id: "second" });
      const doneClean = motionSpan(30, "done");
      const motion: CameraMotionOut = {
        status: "tracking",
        error: null,
        progress: 42.4,
        tracked_spans: 1,
        total_spans: 4,
        unmapped_ranges: [],
        spans: [first, second, doneClean, running],
        queue: [
          queueItem(running, { id: "running", match_id: "match-1", status: "running" }),
          queueItem(first, { id: "other", match_id: "match-2", status: "queued" }),
          queueItem(second, { id: "second", match_id: "match-1", status: "queued" }),
          queueItem(first, { id: "first", match_id: "match-1", status: "queued" }),
        ],
      };

      const { rerenderPanel, onCancelMotion, onReorderMotion, onSeek } = renderPanel({ motion });
      const section = screen.getByRole("region", { name: "Camera Motion" });

      expect(within(section).queryByRole("combobox", { name: "Compute Backend" })).toBeNull();
      expect(within(section).queryByRole("checkbox")).toBeNull();
      expect(within(section).getByText("1/4 tracked")).toBeTruthy();

      expect(
        within(section)
          .getByRole("progressbar", { name: "Running Play Segment progress" })
          .getAttribute("value"),
      ).toBe("42.4");

      const list = within(section).getByRole("list", { name: "Camera Motion Play Segments" });
      const rows = within(list).getAllByRole("listitem");
      expect(rows.map((row) => row.firstElementChild?.textContent)).toEqual([
        "Main View · 50–59Running 42%",
        "Main View · 20–29Queued #2",
        "Main View · 10–19Queued #3",
        "Main View · 30–39Done",
      ]);

      fireEvent.click(within(section).getByRole("button", { name: /Main View · 30–39/ }));
      expect(onSeek).toHaveBeenCalledWith(30);

      fireEvent.click(within(section).getByRole("button", { name: "Cancel Main View · 50–59" }));
      fireEvent.click(within(section).getByRole("button", { name: "Cancel Main View · 10–19" }));
      expect(onCancelMotion.mock.calls).toEqual([["running"], ["first"]]);

      fireEvent.click(within(section).getByRole("button", { name: "Move Main View · 20–29 up" }));
      fireEvent.click(within(section).getByRole("button", { name: "Move Main View · 20–29 down" }));
      fireEvent.click(
        within(section).getByRole("button", { name: "Move Main View · 10–19 to front" }),
      );

      const source = within(section).getByRole("button", { name: /Queued #3/ });
      const target = within(section).getByRole("button", { name: /Queued #2/ });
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

      expect(onReorderMotion.mock.calls).toEqual([
        ["second", { relative_to: "other", placement: "before" }],
        ["second", { relative_to: "first", placement: "after" }],
        ["first", { relative_to: null, placement: "before" }],
        ["first", { relative_to: "second", placement: "before" }],
        ["second", { relative_to: "first", placement: "after" }],
      ]);

      rerenderPanel({
        motion: {
          ...motion,
          spans: [{ ...running, cancelling: true }, first, second, doneClean],
        },
        motionError: "Camera Motion item not found",
      });
      expect(within(section).getByRole("alert").textContent).toBe("Camera Motion item not found");
      expect(within(section).getByText("Cancelling")).toBeTruthy();
      expect(within(section).queryByText("Running 42%")).toBeNull();
      expect(
        within(section).getByRole<HTMLButtonElement>("button", { name: "Cancel Main View · 50–59" })
          .disabled,
      ).toBe(true);

      rerenderPanel({ motion, motionBusy: true });
      expect(
        within(section).getByRole<HTMLButtonElement>("button", {
          name: "Move Main View · 10–19 to front",
        }).disabled,
      ).toBe(true);
      expect(source.getAttribute("draggable")).toBe("false");
    });

    it("offers per-row Retry on errored rows, Track on cancelled rows, uncalibrated notes, and renders unmapped ranges below the list", () => {
      const unmappedRange = { start_frame: 12, end_frame: 14, camera_view: "main" as const };
      const doneUnmapped = motionSpan(10, "done", {
        mapped_frames: 7,
        unmapped_frames: 3,
        unmapped_ranges: [unmappedRange],
      });
      const errored = motionSpan(20, "error", {
        camera_view: "sideline",
        error: "ffmpeg read failed",
      });
      const cancelled = motionSpan(30, "cancelled");
      const uncalibrated = motionSpan(40, "pending", { calibrated: false });
      const motion: CameraMotionOut = {
        status: "error",
        error: "ffmpeg read failed",
        progress: 25,
        tracked_spans: 1,
        total_spans: 4,
        unmapped_ranges: [unmappedRange],
        spans: [doneUnmapped, errored, cancelled, uncalibrated],
        queue: [],
      };

      const { rerenderPanel, onRetryMotion, onSeek } = renderPanel({ motion });
      const section = screen.getByRole("region", { name: "Camera Motion" });

      expect(within(section).queryByRole("progressbar")).toBeNull();
      expect(within(section).getByText("1/4 tracked")).toBeTruthy();
      expect(within(section).getAllByText("3 unmapped")).toHaveLength(2);

      const segmentList = within(section).getByRole("list", {
        name: "Camera Motion Play Segments",
      });
      const doneStatus = within(segmentList).getByText("3 unmapped");
      expect(doneStatus.className).toContain("flagged");

      expect(within(segmentList).getByText("ffmpeg read failed")).toBeTruthy();
      expect(within(section).getAllByRole("button", { name: /Retry/ })).toHaveLength(1);
      fireEvent.click(within(section).getByRole("button", { name: "Retry Sideline View · 20–29" }));
      expect(onRetryMotion).toHaveBeenCalledWith({
        start_frame: 20,
        end_frame: 29,
        camera_view: "sideline",
      });

      fireEvent.click(within(section).getByRole("button", { name: "Track Main View · 30–39" }));
      expect(onRetryMotion).toHaveBeenLastCalledWith({
        start_frame: 30,
        end_frame: 39,
        camera_view: "main",
      });

      expect(within(segmentList).getByText("Needs a working Calibration")).toBeTruthy();
      expect(within(section).queryByRole("button", { name: /40–49/ })).not.toBeNull();
      expect(
        within(section).queryByRole("button", { name: /(Retry|Track) Main View · 40–49/ }),
      ).toBeNull();

      const unmappedList = within(section).getByRole("list", { name: "Unmapped ranges" });
      expect(
        segmentList.compareDocumentPosition(unmappedList) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      fireEvent.click(within(unmappedList).getByRole("button", { name: /Main View · 12–14/ }));
      expect(onSeek).toHaveBeenCalledWith(12);

      rerenderPanel({ motion, motionBusy: true });
      expect(
        within(section).getByRole<HTMLButtonElement>("button", {
          name: "Retry Sideline View · 20–29",
        }).disabled,
      ).toBe(true);
      expect(
        within(section).getByRole<HTMLButtonElement>("button", { name: "Track Main View · 30–39" })
          .disabled,
      ).toBe(true);
    });

    it("shows other Matches ahead even when this Match has no Play Segments", () => {
      const motion: CameraMotionOut = {
        status: "ready",
        error: null,
        progress: 0,
        tracked_spans: 0,
        total_spans: 0,
        unmapped_ranges: [],
        spans: [],
        queue: [
          {
            start_frame: 0,
            end_frame: 10,
            camera_view: "main",
            id: "other-1",
            match_id: "match-2",
            status: "running",
          },
          {
            start_frame: 12,
            end_frame: 20,
            camera_view: "main",
            id: "other-2",
            match_id: "match-2",
            status: "queued",
          },
        ],
      };

      renderPanel({ motion });
      const section = screen.getByRole("region", { name: "Camera Motion" });
      expect(within(section).getByRole("status").textContent).toBe(
        "2 items from other Matches ahead",
      );
      expect(within(section).queryByRole("progressbar")).toBeNull();
    });
  });
});
