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
  sessionStorage.clear();
});

const SEGMENT: PlaySegment = { start_frame: 1000, end_frame: 1999, camera_view: "sideline" };

type PanelProps = Parameters<typeof CalibrationPanel>[0];

/** Auto-detect's button, whatever it reads. */
const button = () =>
  screen.getByRole<HTMLButtonElement>("button", { name: /^(Auto-detect|All Landmarks|Detecting)/ });

function makeCalibration(
  effectiveFrom: number,
  refFrame: number,
  view: Calibration["camera_view"] = "sideline",
): Calibration {
  return {
    camera_view: view,
    effective_from_frame: effectiveFrom,
    reference_frame: refFrame,
    landmarks: {
      near_baseline_left: { x: 0.1 + effectiveFrom / 10000, y: 0.9, frame: refFrame },
    },
    not_visible: [],
  };
}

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

function seekTargets(container: HTMLElement) {
  return within(container)
    .getAllByRole("button")
    .map((btn) => btn.title)
    .filter((title) => title.startsWith("Seek to "))
    .map((title) => title.slice("Seek to ".length));
}

function dragOnto(source: HTMLElement, target: HTMLElement) {
  const transfer = {
    setData: vi.fn<(type: string, value: string) => void>(),
    effectAllowed: "",
    dropEffect: "",
  };
  fireEvent.dragStart(source, { dataTransfer: transfer });
  fireEvent.dragOver(target, { dataTransfer: transfer });
  fireEvent.drop(target, { dataTransfer: transfer });
  fireEvent.dragEnd(source, { dataTransfer: transfer });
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
    lens: null,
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
    onDelete,
    onReuse,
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
  it("shows placed, not visible, and remaining counts separately in the active Calibration card", () => {
    renderPanel();

    const card = screen.getByRole("region", { name: "Sideline View" });
    expect(within(card).getByText("from frame 1000 · ref 1500")).toBeTruthy();
    expect(within(card).getByText("3 placed")).toBeTruthy();
    expect(within(card).getByText("2 not visible")).toBeTruthy();
    expect(within(card).getByText("7 remaining")).toBeTruthy();
    // Active Calibration card is non-collapsible.
    expect(within(card).queryByRole("button", { name: /Toggle Sideline View/i })).toBeNull();
  });

  it("distinguishes confirmed, carried-over, and other-frame Landmarks and wires actions", () => {
    const { onMarkNotVisible, onClearLandmark, onConfirmAll, rerenderPanel } = renderPanel();

    expect(screen.getByText("1 confirmed on ref 1500 · 1 carried over")).toBeTruthy();
    expect(screen.getByText("carried f120")).toBeTruthy();
    expect(screen.getAllByText("unmapped").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole("button", { name: "Near baseline, left: not visible" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Near baseline, centreline: not visible" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Far kitchen line, right: placed (f1520)" }),
    ).toBeTruthy();

    // Selected Landmark is unmapped -> Confirm button is disabled in the action row.
    const confirmBtn = screen.getByRole<HTMLButtonElement>("button", { name: /Confirm on f1500/i });
    expect(confirmBtn.disabled).toBe(true);

    // `far_kitchen_right` is mapped in-frame -> Confirm all is available.
    fireEvent.click(screen.getByRole("button", { name: /Confirm all on f1500/i }));
    expect(onConfirmAll).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /^Not visible V$/i }));
    expect(onMarkNotVisible).toHaveBeenCalledWith("near_kitchen_right");

    fireEvent.click(screen.getByRole("button", { name: /^Clear X$/i }));
    expect(onClearLandmark).toHaveBeenCalledWith("near_kitchen_right");

    // Selecting `far_kitchen_right` shows its `f1520` tag in the selected Landmark bar.
    rerenderPanel({ selected: "far_kitchen_right" });
    expect(screen.getByText("f1520")).toBeTruthy();
  });

  it("enables Confirm on reference_frame for a mapped off-ref Landmark, and disables it off reference_frame", () => {
    const onRef = renderPanel({ selected: "far_kitchen_right" });
    const confirmOnRef = screen.getByRole<HTMLButtonElement>("button", {
      name: /Confirm on f1500/i,
    });
    expect(confirmOnRef.disabled).toBe(false);
    fireEvent.click(confirmOnRef);
    expect(onRef.onConfirmLandmark).toHaveBeenCalledWith("far_kitchen_right");

    cleanup();

    const offRef = renderPanel({ frame: 1520, selected: "near_kitchen_right" });
    const confirmOffRef = screen.getByRole<HTMLButtonElement>("button", { name: /^Confirm C$/i });
    expect(confirmOffRef.disabled).toBe(true);
    expect(confirmOffRef.title).toContain("reference frame 1500");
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
      // The Landmarks left to click show "click" on the court map and "click on video" when selected.
      expect(screen.getAllByText("click")).toHaveLength(2);
      expect(screen.getByText("click on video")).toBeTruthy();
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

    it("groups Play Segments by Camera View with in-progress rows in queue order, inline progress, cancel, and button/drag reorder without backend controls", () => {
      const running = motionSpan(50, "running", { item_id: "running" });
      const first = motionSpan(10, "queued", { item_id: "first" });
      const second = motionSpan(20, "queued", { item_id: "second" });
      const doneClean = motionSpan(30, "done");
      const sidelinePending = motionSpan(100, "pending", { camera_view: "sideline" });
      const motion: CameraMotionOut = {
        status: "tracking",
        error: null,
        progress: 42.4,
        tracked_spans: 1,
        total_spans: 5,
        unmapped_ranges: [],
        spans: [first, second, doneClean, running, sidelinePending],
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
      expect(within(section).queryByRole("button", { name: "Select all" })).toBeNull();
      expect(within(section).queryByRole("button", { name: "None" })).toBeNull();
      expect(within(section).queryByText(/^(Local|Cloud)$/)).toBeNull();
      expect(within(section).getByText("1/5 tracked")).toBeTruthy();

      const mainCard = within(section).getByRole("region", { name: "Main View" });
      const sidelineCard = within(section).getByRole("region", { name: "Sideline View" });
      expect(within(section).queryByRole("region", { name: "Unmapped ranges" })).toBeNull();
      expect(within(mainCard).getByText("4 Play Segments · 1 tracked")).toBeTruthy();
      expect(within(sidelineCard).getByText("1 Play Segment · 0 tracked")).toBeTruthy();

      expect(
        within(mainCard)
          .getByRole("progressbar", { name: "Main View · 50–59 progress" })
          .getAttribute("value"),
      ).toBe("42.4");
      expect(within(section).getAllByRole("progressbar")).toHaveLength(1);

      expect(seekTargets(mainCard)).toEqual([
        "Main View · 50–59",
        "Main View · 20–29",
        "Main View · 10–19",
      ]);
      expect(
        within(mainCard)
          .getAllByRole("button", { name: /^Cancel / })
          .map((btn) => btn.getAttribute("aria-label")),
      ).toEqual([
        "Cancel Main View · 50–59",
        "Cancel Main View · 20–29",
        "Cancel Main View · 10–19",
      ]);
      expect(
        within(mainCard)
          .getAllByText(/^(Running \d+%|Queued #\d)$/)
          .map((el) => el.textContent),
      ).toEqual(["Running 42%", "Queued #2", "Queued #3"]);
      expect(
        within(mainCard).queryByRole("button", { name: "Move Main View · 50–59 up" }),
      ).toBeNull();

      fireEvent.click(within(mainCard).getByTitle("Seek to Main View · 50–59"));
      expect(onSeek).toHaveBeenCalledWith(50);

      fireEvent.click(within(mainCard).getByRole("button", { name: "Cancel Main View · 50–59" }));
      fireEvent.click(within(mainCard).getByRole("button", { name: "Cancel Main View · 10–19" }));
      expect(onCancelMotion.mock.calls).toEqual([["running"], ["first"]]);

      fireEvent.click(within(mainCard).getByRole("button", { name: "Move Main View · 20–29 up" }));
      fireEvent.click(
        within(mainCard).getByRole("button", { name: "Move Main View · 20–29 down" }),
      );
      fireEvent.click(
        within(mainCard).getByRole("button", { name: "Move Main View · 10–19 to front" }),
      );

      const source = within(mainCard).getByTitle("Drag to reorder Main View · 10–19");
      const target = within(mainCard).getByTitle("Drag to reorder Main View · 20–29");
      dragOnto(source, target);
      dragOnto(target, source);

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
          spans: [{ ...running, cancelling: true }, first, second, doneClean, sidelinePending],
        },
        motionError: "Camera Motion item not found",
      });
      expect(within(section).getByRole("alert").textContent).toBe("Camera Motion item not found");
      expect(within(mainCard).getByText("Cancelling")).toBeTruthy();
      expect(within(mainCard).queryByText("Running 42%")).toBeNull();
      expect(
        within(mainCard).getByRole<HTMLButtonElement>("button", {
          name: "Cancel Main View · 50–59",
        }).disabled,
      ).toBe(true);

      rerenderPanel({ motion, motionBusy: true });
      expect(
        within(mainCard).getByRole<HTMLButtonElement>("button", {
          name: "Cancel Main View · 50–59",
        }).disabled,
      ).toBe(true);
      expect(
        within(mainCard).getByRole<HTMLButtonElement>("button", {
          name: "Cancel Main View · 10–19",
        }).disabled,
      ).toBe(true);
      expect(
        within(mainCard).getByRole<HTMLButtonElement>("button", {
          name: "Move Main View · 10–19 to front",
        }).disabled,
      ).toBe(true);
      expect(within(mainCard).queryByTitle(/^Drag to reorder/)).toBeNull();
      expect(source.getAttribute("draggable")).toBe("false");
      onReorderMotion.mockClear();
      dragOnto(source, target);
      expect(onReorderMotion).not.toHaveBeenCalled();
    });

    it("offers per-row Retry on failed rows and Track on cancelled and calibrated pending rows", () => {
      const errored = motionSpan(20, "error", {
        camera_view: "sideline",
        error: "ffmpeg read failed",
      });
      const cancelled = motionSpan(30, "cancelled");
      const pendingCalibrated = motionSpan(40, "pending");
      const motion: CameraMotionOut = {
        status: "error",
        error: "ffmpeg read failed",
        progress: 25,
        tracked_spans: 0,
        total_spans: 3,
        unmapped_ranges: [],
        spans: [errored, cancelled, pendingCalibrated],
        queue: [],
      };

      const { rerenderPanel, onRetryMotion } = renderPanel({ motion });
      const section = screen.getByRole("region", { name: "Camera Motion" });
      const mainCard = within(section).getByRole("region", { name: "Main View" });
      const sidelineCard = within(section).getByRole("region", { name: "Sideline View" });

      expect(within(section).queryByRole("progressbar")).toBeNull();
      expect(sidelineCard.textContent).toContain("1 failed");
      expect(within(sidelineCard).getByRole("img", { name: "Failed" })).toBeTruthy();
      expect(within(sidelineCard).getByText("ffmpeg read failed")).toBeTruthy();
      expect(within(section).queryByRole("button", { name: "Calibrate" })).toBeNull();

      fireEvent.click(
        within(sidelineCard).getByRole("button", { name: "Retry Sideline View · 20–29" }),
      );
      fireEvent.click(within(mainCard).getByRole("button", { name: "Track Main View · 30–39" }));
      fireEvent.click(within(mainCard).getByRole("button", { name: "Track Main View · 40–49" }));
      expect(onRetryMotion.mock.calls).toEqual([
        [{ start_frame: 20, end_frame: 29, camera_view: "sideline" }],
        [{ start_frame: 30, end_frame: 39, camera_view: "main" }],
        [{ start_frame: 40, end_frame: 49, camera_view: "main" }],
      ]);

      rerenderPanel({ motion, motionBusy: true });
      expect(
        within(sidelineCard).getByRole<HTMLButtonElement>("button", {
          name: "Retry Sideline View · 20–29",
        }).disabled,
      ).toBe(true);
      expect(
        within(mainCard).getByRole<HTMLButtonElement>("button", { name: "Track Main View · 30–39" })
          .disabled,
      ).toBe(true);
      expect(
        within(mainCard).getByRole<HTMLButtonElement>("button", { name: "Track Main View · 40–49" })
          .disabled,
      ).toBe(true);
    });

    it("locks uncalibrated rows and folds an all-uncalibrated Camera View behind a banner", () => {
      const motion: CameraMotionOut = {
        status: "ready",
        error: null,
        progress: 0,
        tracked_spans: 0,
        total_spans: 4,
        unmapped_ranges: [],
        spans: [
          motionSpan(10, "pending"),
          motionSpan(40, "pending", { calibrated: false }),
          motionSpan(110, "pending", { camera_view: "sideline", calibrated: false }),
          motionSpan(100, "pending", { camera_view: "sideline", calibrated: false }),
        ],
        queue: [],
      };

      const { onSeek } = renderPanel({ motion });
      const section = screen.getByRole("region", { name: "Camera Motion" });
      const mainCard = within(section).getByRole("region", { name: "Main View" });
      const sidelineCard = within(section).getByRole("region", { name: "Sideline View" });

      expect(within(mainCard).getByText("· 1 needs Calibration", { exact: false })).toBeTruthy();
      expect(within(mainCard).getByRole("img", { name: "Locked" })).toBeTruthy();
      expect(within(mainCard).getByText("Needs a working Calibration")).toBeTruthy();
      expect(
        within(mainCard).queryByRole("button", { name: /(Retry|Track) Main View · 40–49/ }),
      ).toBeNull();
      expect(within(mainCard).queryByRole("button", { name: "Calibrate" })).toBeNull();
      fireEvent.click(within(mainCard).getByTitle("Seek to Main View · 40–49"));
      expect(onSeek).toHaveBeenCalledWith(40);

      expect(
        within(sidelineCard).getByText(
          "No working Sideline View Calibration yet, so Camera Motion can’t map any of its 2 Play Segments.",
        ),
      ).toBeTruthy();
      expect(sidelineCard.textContent).not.toContain("need");
      expect(within(sidelineCard).queryByRole("button", { name: "Calibrate" })).toBeNull();
      const toggle = within(sidelineCard).getByRole("button", {
        name: "Sideline View Play Segments",
      });
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(seekTargets(sidelineCard)).toEqual([]);

      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(seekTargets(sidelineCard)).toEqual([
        "Sideline View · 100–109",
        "Sideline View · 110–119",
      ]);
      expect(within(sidelineCard).getAllByRole("img", { name: "Locked" })).toHaveLength(2);
      expect(within(sidelineCard).queryByRole("button", { name: /(Retry|Track)/ })).toBeNull();
    });

    it("folds tracked rows behind Show/Hide with unmapped counts and renders collapsible Unmapped ranges below the cards", () => {
      const mainRange = { start_frame: 12, end_frame: 14, camera_view: "main" as const };
      const sidelineRange = { start_frame: 60, end_frame: 60, camera_view: "sideline" as const };
      const doneUnmapped = motionSpan(10, "done", {
        mapped_frames: 7,
        unmapped_frames: 3,
        unmapped_ranges: [mainRange],
      });
      const doneClean = motionSpan(20, "done");
      const pending = motionSpan(30, "pending");
      const motion: CameraMotionOut = {
        status: "ready",
        error: null,
        progress: 0,
        tracked_spans: 2,
        total_spans: 3,
        unmapped_ranges: [mainRange, sidelineRange],
        spans: [doneUnmapped, doneClean, pending],
        queue: [],
      };

      const { onSeek } = renderPanel({ motion });
      const section = screen.getByRole("region", { name: "Camera Motion" });
      const mainCard = within(section).getByRole("region", { name: "Main View" });

      expect(within(section).getByText("4 unmapped")).toBeTruthy();
      expect(within(section).getByText("2/3 tracked")).toBeTruthy();
      expect(within(mainCard).getByText(/^3 Play Segments · 2 tracked/)).toBeTruthy();
      expect(within(mainCard).getByText("· 1 with unmapped frames", { exact: false })).toBeTruthy();

      expect(seekTargets(mainCard)).toEqual(["Main View · 30–39"]);
      const fold = within(mainCard).getByRole("button", { name: /2 Play Segments tracked/ });
      expect([fold.getAttribute("aria-expanded"), fold.textContent]).toEqual([
        "false",
        "2 Play Segments trackedShow",
      ]);

      fireEvent.click(fold);
      expect([fold.getAttribute("aria-expanded"), fold.textContent]).toEqual([
        "true",
        "2 Play Segments trackedHide",
      ]);
      expect(seekTargets(mainCard)).toEqual([
        "Main View · 30–39",
        "Main View · 10–19",
        "Main View · 20–29",
      ]);
      expect(within(mainCard).getByText("3 unmapped")).toBeTruthy();
      expect(within(mainCard).getByText("Done")).toBeTruthy();

      fireEvent.click(within(mainCard).getByTitle("Seek to Main View · 10–19"));
      fireEvent.click(within(mainCard).getByTitle("Seek to Main View · 20–29"));
      expect(onSeek.mock.calls).toEqual([[10], [20]]);

      fireEvent.click(fold);
      expect(seekTargets(mainCard)).toEqual(["Main View · 30–39"]);

      const unmappedCard = within(section).getByRole("region", { name: "Unmapped ranges" });
      expect(
        mainCard.compareDocumentPosition(unmappedCard) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(within(unmappedCard).getByText("2 ranges · 4 frames")).toBeTruthy();
      expect(within(unmappedCard).getByText("3 frames")).toBeTruthy();
      expect(within(unmappedCard).getByText("1 frame")).toBeTruthy();

      fireEvent.click(within(unmappedCard).getByTitle("Go to unmapped Main View frames 12–14"));
      fireEvent.click(within(unmappedCard).getByTitle("Go to unmapped Sideline View frames 60–60"));
      expect(onSeek.mock.calls).toEqual([[10], [20], [12], [60]]);

      const unmappedToggle = within(unmappedCard).getByRole("button", { name: "Unmapped ranges" });
      const bodyId = unmappedToggle.getAttribute("aria-controls");
      expect(bodyId).toBeTruthy();
      const body = document.getElementById(bodyId!);
      expect(unmappedToggle.getAttribute("aria-expanded")).toBe("true");

      fireEvent.click(unmappedToggle);
      expect(unmappedToggle.getAttribute("aria-expanded")).toBe("false");
      expect(body?.getAttribute("aria-hidden")).toBe("true");
      expect(body?.hasAttribute("inert")).toBe(true);
      expect(within(unmappedCard).queryByRole("button", { name: /Main View/ })).toBeNull();

      fireEvent.click(unmappedToggle);
      expect(unmappedToggle.getAttribute("aria-expanded")).toBe("true");
      expect(body?.hasAttribute("inert")).toBe(false);
      expect(within(unmappedCard).getByTitle("Go to unmapped Main View frames 12–14")).toBeTruthy();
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
      expect(within(section).queryByRole("region")).toBeNull();
    });
  });

  describe("Court map", () => {
    it("renders all 12 Landmark dots and selects on click or keyboard activation", () => {
      const { container, onSelect } = renderPanel({ selected: "near_kitchen_left" });
      const map = screen.getByLabelText("Court Landmarks");
      const nodes = map.querySelectorAll<SVGGElement>("[data-landmark]");
      expect(nodes).toHaveLength(12);

      const selectedNode = container.querySelector<SVGGElement>(
        '[data-landmark="near_kitchen_left"]',
      );
      expect(selectedNode?.getAttribute("aria-pressed")).toBe("true");
      expect(selectedNode?.querySelector(".selection-ring")).toBeTruthy();

      const target = container.querySelector<SVGGElement>('[data-landmark="far_baseline_right"]');
      expect(target?.getAttribute("aria-pressed")).toBe("false");
      expect(target?.querySelector(".selection-ring")).toBeNull();

      fireEvent.click(target!);
      fireEvent.keyDown(target!, { key: "Enter" });
      fireEvent.keyDown(target!, { key: " " });
      expect(onSelect.mock.calls).toEqual([
        ["far_baseline_right"],
        ["far_baseline_right"],
        ["far_baseline_right"],
      ]);
    });

    it("scales dot radius with error, colours within/over threshold, and prints error labels", () => {
      const calibration: Calibration = {
        camera_view: "sideline",
        effective_from_frame: 1000,
        reference_frame: 1500,
        landmarks: {
          near_baseline_left: { x: 0.1, y: 0.9, frame: 1500 },
          near_baseline_right: { x: 0.9, y: 0.9, frame: 1500 },
          far_baseline_left: { x: 0.2, y: 0.2, frame: 1500 },
          far_baseline_right: { x: 0.8, y: 0.2, frame: 1520 },
          far_kitchen_left: { x: 0.25, y: 0.4, frame: 120 },
        },
        not_visible: ["near_kitchen_centre"],
      };
      const fit: CalibrationOut = {
        ...calibration,
        complete: true,
        image_to_court: [
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
        ],
        lens: null,
        court_to_image: [
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
        ],
        errors: {
          near_baseline_left: {
            residual_ft: 0.12,
            leave_one_out_ft: 0.15,
            off_court: false,
            needs_attention: false,
          },
          near_baseline_right: {
            residual_ft: 0.65,
            leave_one_out_ft: 0.85,
            off_court: false,
            needs_attention: true,
          },
          far_baseline_left: {
            residual_ft: null,
            leave_one_out_ft: null,
            off_court: true,
            needs_attention: true,
          },
          far_baseline_right: {
            residual_ft: 0.3,
            leave_one_out_ft: null,
            off_court: false,
            needs_attention: false,
          },
        },
        resolved_landmarks: {
          far_baseline_right: { x: 0.8, y: 0.2 },
        },
        unmapped_landmarks: ["far_kitchen_left"],
        worst_error_ft: 0.85,
        needs_attention: true,
      };

      const { container } = renderPanel({
        calibration,
        calibrations: [calibration],
        fits: new Map([[fitKey(calibration), fit]]),
        selected: "near_baseline_left",
      });

      const dotRadius = (landmark: string) =>
        Number(
          container
            .querySelector<SVGCircleElement>(`[data-landmark="${landmark}"] .dot`)
            ?.getAttribute("r"),
        );

      const okDot = container.querySelector('[data-landmark="near_baseline_left"] .dot');
      const warnDot = container.querySelector('[data-landmark="near_baseline_right"] .dot');
      const offCourtDot = container.querySelector('[data-landmark="far_baseline_left"] .dot');
      const otherFrameNode = container.querySelector('[data-landmark="far_baseline_right"]');
      const unmappedNode = container.querySelector('[data-landmark="far_kitchen_left"]');
      const notVisibleNode = container.querySelector('[data-landmark="near_kitchen_centre"]');

      expect(okDot?.classList.contains("ok")).toBe(true);
      expect(warnDot?.classList.contains("warn")).toBe(true);
      expect(offCourtDot?.classList.contains("warn")).toBe(true);

      // Radius grows monotonically with error; off-court gets the maximum radius.
      expect(dotRadius("near_baseline_left")).toBeLessThan(dotRadius("near_baseline_right"));
      expect(dotRadius("near_baseline_right")).toBeLessThan(dotRadius("far_baseline_left"));
      expect(dotRadius("far_baseline_left")).toBe(10);

      // Labels printed beside dots on the court map.
      expect(
        container.querySelector('[data-landmark="near_baseline_left"] .dot-label')?.textContent,
      ).toBe("0.15 ft");
      expect(
        container.querySelector('[data-landmark="near_baseline_right"] .dot-label')?.textContent,
      ).toBe("0.85 ft");
      expect(
        container.querySelector('[data-landmark="far_baseline_left"] .dot-label')?.textContent,
      ).toBe("off court");
      expect(
        container.querySelector('[data-landmark="far_kitchen_left"] .dot-label')?.textContent,
      ).toBe("unmapped");

      // Off-reference and unmapped dots carry a dashed outer ring; not-visible gets a slash.
      expect(otherFrameNode?.querySelector(".other-frame-ring")).toBeTruthy();
      expect(unmappedNode?.querySelector(".other-frame-ring")).toBeTruthy();
      expect(notVisibleNode?.querySelector(".dot.not-visible")).toBeTruthy();
      expect(notVisibleNode?.querySelector(".not-visible-slash")).toBeTruthy();
    });
  });

  describe("Fit header status", () => {
    const fourLandmarks: Calibration["landmarks"] = {
      near_baseline_left: { x: 0.1, y: 0.9, frame: 1500 },
      near_baseline_right: { x: 0.9, y: 0.9, frame: 1500 },
      far_baseline_left: { x: 0.2, y: 0.2, frame: 1500 },
      far_baseline_right: { x: 0.8, y: 0.2, frame: 1500 },
    };
    const baseCal: Calibration = {
      camera_view: "sideline",
      effective_from_frame: 1000,
      reference_frame: 1500,
      landmarks: fourLandmarks,
      not_visible: [],
    };
    const makeFit = (overrides: Partial<CalibrationOut>): CalibrationOut => ({
      ...baseCal,
      complete: true,
      image_to_court: [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ],
      lens: null,
      court_to_image: [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ],
      errors: {},
      resolved_landmarks: {},
      unmapped_landmarks: [],
      worst_error_ft: 0.24,
      needs_attention: false,
      ...overrides,
    });

    it("covers every fit status state in the active Calibration card header", () => {
      // 3 placed -> needs 1 more Landmark (warn)
      const { rerenderPanel } = renderPanel();
      expect(
        within(screen.getByRole("region", { name: "Sideline View" })).getByText(
          "needs 1 more Landmark",
        ),
      ).toBeTruthy();

      // 4 placed without fit -> Fitting… (neutral)
      rerenderPanel({ calibration: baseCal, calibrations: [baseCal], fits: new Map() });
      expect(
        within(screen.getByRole("region", { name: "Sideline View" })).getByText("Fitting…"),
      ).toBeTruthy();

      // 4 placed, incomplete with unmapped -> Incomplete · 1 unmapped
      const unmappedFit = makeFit({
        complete: false,
        unmapped_landmarks: ["far_baseline_right"],
        worst_error_ft: null,
        needs_attention: true,
      });
      rerenderPanel({
        calibration: baseCal,
        calibrations: [baseCal],
        fits: new Map([[fitKey(baseCal), unmappedFit]]),
      });
      expect(
        within(screen.getByRole("region", { name: "Sideline View" })).getByText(
          "Incomplete · 1 unmapped",
        ),
      ).toBeTruthy();

      // 4 placed, incomplete without unmapped -> Needs 4 non-collinear Landmarks
      const collinearFit = makeFit({
        complete: false,
        unmapped_landmarks: [],
        worst_error_ft: null,
        needs_attention: false,
      });
      rerenderPanel({
        calibration: baseCal,
        calibrations: [baseCal],
        fits: new Map([[fitKey(baseCal), collinearFit]]),
      });
      expect(
        within(screen.getByRole("region", { name: "Sideline View" })).getByText(
          "Needs 4 non-collinear Landmarks",
        ),
      ).toBeTruthy();

      // Complete, worst_error_ft === null -> Off court
      const offCourtFit = makeFit({
        complete: true,
        worst_error_ft: null,
        needs_attention: true,
      });
      rerenderPanel({
        calibration: baseCal,
        calibrations: [baseCal],
        fits: new Map([[fitKey(baseCal), offCourtFit]]),
      });
      expect(
        within(screen.getByRole("region", { name: "Sideline View" })).getByText("Off court"),
      ).toBeTruthy();

      // Complete, needs_attention -> amber Fit · 0.82 ft without done mark
      const warnFit = makeFit({
        complete: true,
        worst_error_ft: 0.82,
        needs_attention: true,
      });
      rerenderPanel({
        calibration: baseCal,
        calibrations: [baseCal],
        fits: new Map([[fitKey(baseCal), warnFit]]),
      });
      const warnBadge = within(screen.getByRole("region", { name: "Sideline View" }))
        .getByText("Fit · 0.82 ft")
        .closest(".cal-fit-badge");
      expect(warnBadge?.classList.contains("warn")).toBe(true);
      expect(warnBadge?.querySelector(".status-mark")).toBeNull();

      // Complete with unmapped Landmarks -> amber Fit · 0.20 ft · 2 unmapped
      const completeUnmappedFit = makeFit({
        complete: true,
        worst_error_ft: 0.2,
        unmapped_landmarks: ["near_kitchen_left", "near_kitchen_right"],
        needs_attention: true,
      });
      rerenderPanel({
        calibration: baseCal,
        calibrations: [baseCal],
        fits: new Map([[fitKey(baseCal), completeUnmappedFit]]),
      });
      const completeUnmappedBadge = within(screen.getByRole("region", { name: "Sideline View" }))
        .getByText("Fit · 0.20 ft · 2 unmapped")
        .closest(".cal-fit-badge");
      expect(completeUnmappedBadge?.classList.contains("warn")).toBe(true);
      expect(completeUnmappedBadge?.querySelector(".status-mark")).toBeNull();

      // Complete, clean -> green Fit · 0.24 ft with done StatusMark
      const okFit = makeFit({
        complete: true,
        worst_error_ft: 0.24,
        needs_attention: false,
      });
      rerenderPanel({
        calibration: baseCal,
        calibrations: [baseCal],
        fits: new Map([[fitKey(baseCal), okFit]]),
      });
      const okBadge = within(screen.getByRole("region", { name: "Sideline View" }))
        .getByText("Fit · 0.24 ft")
        .closest(".cal-fit-badge");
      expect(okBadge?.classList.contains("ok")).toBe(true);
      expect(okBadge?.querySelector(".status-mark.done")).toBeTruthy();
    });
  });

  describe("Calibrations per Camera View cards", () => {
    it("folds older Calibrations while always showing latest and current, and wires seek, reuse, delete, and collapse", () => {
      const c1 = makeCalibration(100, 110);
      const c2 = makeCalibration(500, 510);
      const c3 = makeCalibration(1000, 1500);

      const { rerenderPanel, onSeek, onReuse, onDelete } = renderPanel({
        calibration: c3,
        calibrations: [c3, c1, c2],
      });

      const sidelineCard = screen.getByRole("region", { name: "Sideline View Calibrations" });
      expect(within(sidelineCard).getByText("3 Calibrations")).toBeTruthy();
      expect(within(sidelineCard).getByText("from frame 1000")).toBeTruthy();
      expect(within(sidelineCard).getByText("In effect")).toBeTruthy();

      // Current row (already in effect on this segment) has no Reuse button.
      const currentRow = within(sidelineCard)
        .getByRole("button", { name: /^from frame 1000\b/ })
        .closest<HTMLElement>(".cal-list-row")!;
      expect(within(currentRow).queryByRole("button", { name: "Reuse" })).toBeNull();

      // Older calibrations (100, 500) are folded by default.
      const foldBtn = within(sidelineCard).getByRole("button", { name: /2 older Calibrations/ });
      expect(foldBtn.getAttribute("aria-expanded")).toBe("false");
      expect(within(sidelineCard).queryByRole("button", { name: /^from frame 100\b/ })).toBeNull();

      fireEvent.click(foldBtn);
      expect(foldBtn.getAttribute("aria-expanded")).toBe("true");
      const from100 = within(sidelineCard).getByRole("button", { name: /^from frame 100\b/ });
      const from500 = within(sidelineCard).getByRole("button", { name: /^from frame 500\b/ });
      expect(
        from100.compareDocumentPosition(from500) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();

      // Clicking a row seeks to its reference frame; Reuse and Delete fire their callbacks.
      fireEvent.click(from100);
      expect(onSeek).toHaveBeenCalledWith(110);

      const row100 = from100.closest<HTMLElement>(".cal-list-row")!;
      fireEvent.click(within(row100).getByRole("button", { name: "Reuse" }));
      expect(onReuse).toHaveBeenCalledWith(c1);

      fireEvent.click(
        within(sidelineCard).getByRole("button", {
          name: "Delete the Sideline View Calibration from frame 500",
        }),
      );
      expect(onDelete).toHaveBeenCalledWith("sideline", 500);

      // When `current` is an older Calibration (c1), both c1 and latest (c3) are visible directly,
      // and only c2 is inside the fold.
      rerenderPanel({ calibration: c1, calibrations: [c3, c1, c2] });
      expect(
        within(sidelineCard).getByRole("button", { name: /1 older Calibration/ }),
      ).toBeTruthy();
      expect(within(sidelineCard).getByRole("button", { name: /^from frame 100\b/ })).toBeTruthy();
      expect(within(sidelineCard).getByRole("button", { name: /^from frame 1000\b/ })).toBeTruthy();

      // Collapsing the card persists in sessionStorage.
      const toggle = within(sidelineCard).getByRole("button", {
        name: "Toggle Sideline View Calibrations",
      });
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(JSON.parse(sessionStorage.getItem("pb-tokei:landmarks-card-open") ?? "{}")).toEqual({
        "main-calibrations": true,
        "sideline-calibrations": false,
      });
    });

    it("renders Main View Calibrations with Delete, hides Reuse for other-view rows, and shows empty states", () => {
      const mainCal: Calibration = {
        ...makeCalibration(200, 250),
        camera_view: "main",
      };
      const { rerenderPanel, onDelete } = renderPanel({
        calibrations: [mainCal],
      });

      const mainCard = screen.getByRole("region", { name: "Main View Calibrations" });
      expect(within(mainCard).getByText("1 Calibration")).toBeTruthy();
      expect(within(mainCard).getByRole("button", { name: /^from frame 200\b/ })).toBeTruthy();
      // Active segment is sideline, so Reuse is blocked on Main View rows.
      expect(within(mainCard).queryByRole("button", { name: "Reuse" })).toBeNull();

      fireEvent.click(
        within(mainCard).getByRole("button", {
          name: "Delete the Main View Calibration from frame 200",
        }),
      );
      expect(onDelete).toHaveBeenCalledWith("main", 200);

      rerenderPanel({ calibration: undefined, calibrations: [] });
      expect(
        within(screen.getByRole("region", { name: "Main View Calibrations" })).getByText(
          "None yet: click Landmarks on a Main View Play Segment.",
        ),
      ).toBeTruthy();
      expect(
        within(screen.getByRole("region", { name: "Sideline View Calibrations" })).getByText(
          "None yet: click Landmarks on a Sideline View Play Segment.",
        ),
      ).toBeTruthy();
    });
  });
});
