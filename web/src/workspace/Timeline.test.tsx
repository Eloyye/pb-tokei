// @vitest-environment happy-dom
import { act, cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BallEventOut, Game, PlaySegment, Rally } from "../api/client";
import { NO_SELECTION, type Selection, toggleRally, toggleShot } from "../lib/annotate";
import { newRally, newShot, numberShots, observed } from "../lib/rallyLog";
import { ROSTER } from "../lib/testRoster";
import { fitRange } from "../lib/timeline";
import { wheelEvent } from "../test/wheelEvent";
import { Timeline, type TimelineRallies } from "./Timeline";

afterEach(cleanup);

const SEGMENTS: PlaySegment[] = [{ start_frame: 450, end_frame: 750, camera_view: "main" }];

type TimelineProps = Parameters<typeof Timeline>[0];
type Playback = Pick<TimelineProps, "frame" | "playing">;

function renderTimeline(
  playback: Playback = { frame: 800, playing: false },
  {
    rallyLog,
    totalFrames = 3000,
    segments = SEGMENTS,
    ballEvents,
    ballEventsModel,
    ballEventsFrom,
  }: Partial<
    Pick<
      TimelineProps,
      "rallyLog" | "totalFrames" | "segments" | "ballEvents" | "ballEventsModel" | "ballEventsFrom"
    >
  > = {},
) {
  const onViewChange = vi.fn<TimelineProps["onViewChange"]>();
  const onPanningChange = vi.fn<NonNullable<TimelineProps["onPanningChange"]>>();
  const onSeek = vi.fn<TimelineProps["onSeek"]>();
  const onMoveEdge = vi.fn<TimelineProps["onMoveEdge"]>();
  const onPreviewEdge = vi.fn<TimelineProps["onPreviewEdge"]>();
  const onSelectSegment = vi.fn<NonNullable<TimelineProps["onSelectSegment"]>>();
  const onZoom = vi.fn<TimelineProps["onZoom"]>();

  function TimelineHarness({ frame, playing }: Playback) {
    const [view, setView] = useState({ start: 400, end: 1000 });
    return (
      <Timeline
        view={view}
        onViewChange={(next) => {
          onViewChange(next);
          setView(next);
        }}
        onPanningChange={onPanningChange}
        frame={frame}
        totalFrames={totalFrames}
        playing={playing}
        onSeek={onSeek}
        onZoom={onZoom}
        focused={false}
        segments={segments}
        onSelectSegment={onSelectSegment}
        pending={null}
        onMoveEdge={onMoveEdge}
        onPreviewEdge={onPreviewEdge}
        rallyLog={rallyLog}
        ballEvents={ballEvents}
        ballEventsModel={ballEventsModel}
        ballEventsFrom={ballEventsFrom}
      />
    );
  }

  const { container, rerender } = render(<TimelineHarness {...playback} />);
  const ruler = container.querySelector<HTMLElement>(".ruler")!;
  const overview = container.querySelector<HTMLElement>(".overview")!;
  vi.spyOn(ruler, "getBoundingClientRect").mockReturnValue(
    DOMRect.fromRect({ x: 100, width: 600, height: 22 }),
  );
  vi.spyOn(overview, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ width: 300 }));
  return {
    container,
    ruler,
    overview,
    scrubLayer: ruler,
    endHandle: container.querySelector<HTMLElement>(".seg-handle.end")!,
    onViewChange,
    onPanningChange,
    onSeek,
    onMoveEdge,
    onPreviewEdge,
    onSelectSegment,
    rerenderPlayback: (next: Playback) => rerender(<TimelineHarness {...next} />),
  };
}

describe("Timeline wheel input", () => {
  it("cancels a pinch on the Timeline body and preserves the playhead and focus", () => {
    const { ruler, onViewChange, onSeek } = renderTimeline();
    const toolbarButton = screen.getByRole("button", { name: "Zoom in" });
    toolbarButton.focus();

    const pinch = wheelEvent({ clientX: 250, deltaY: -100, ctrlKey: true });
    const preventDefault = vi.spyOn(pinch, "preventDefault");
    fireEvent(ruler, pinch);

    expect(preventDefault).toHaveBeenCalled();
    expect(pinch.defaultPrevented).toBe(true);
    expect(onViewChange).toHaveBeenCalledWith({ start: 450, end: 850 });
    expect(onSeek).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(toolbarButton);

    const outside = wheelEvent({ deltaY: 100 });
    fireEvent(toolbarButton, outside);
    expect(outside.defaultPrevented).toBe(false);
    expect(onViewChange).toHaveBeenCalledTimes(1);
  });

  it("accumulates wheel deltas received before the next render", () => {
    const { ruler, onViewChange } = renderTimeline();
    act(() => {
      fireEvent(ruler, wheelEvent({ clientX: 250, deltaX: 60 }));
      fireEvent(ruler, wheelEvent({ clientX: 250, deltaX: 60 }));
    });
    expect(onViewChange).toHaveBeenLastCalledWith({ start: 520, end: 1120 });
  });

  it("pans when scrolling on the Overview bar", () => {
    const { onViewChange } = renderTimeline();
    const overview = screen.getByRole("button", { name: "Centre the Timeline view here" });
    fireEvent(overview, wheelEvent({ clientX: 250, deltaY: -100 }));
    expect(onViewChange).toHaveBeenCalledWith({ start: 300, end: 900 });
  });

  it.each([
    { selector: ".track-head", playing: false },
    { selector: ".timeline-timecode", playing: false },
    { selector: ".ruler", playing: true },
  ])("zooms at the playhead on $selector (playing: $playing)", ({ selector, playing }) => {
    const { container, onViewChange } = renderTimeline({ frame: 800, playing });
    const target = container.querySelector<HTMLElement>(selector)!;
    // Use the same x for each target so this checks the event target and playback state.
    fireEvent(target, wheelEvent({ clientX: 250, deltaY: -100 }));
    expect(onViewChange).toHaveBeenCalledWith({
      start: expect.closeTo(533.333),
      end: expect.closeTo(933.333),
    });
  });

  it("locks a diagonal scroll to pan and still accepts a Ctrl pinch", () => {
    const { ruler, onViewChange } = renderTimeline();
    fireEvent(ruler, wheelEvent({ clientX: 250, deltaX: 20, deltaY: 4, timeStamp: 10 }));
    fireEvent(ruler, wheelEvent({ clientX: 250, deltaY: 20, timeStamp: 110 }));
    expect(onViewChange.mock.calls).toEqual([[{ start: 420, end: 1020 }]]);

    fireEvent(ruler, wheelEvent({ clientX: 250, deltaY: -100, ctrlKey: true, timeStamp: 135 }));
    expect(onViewChange).toHaveBeenNthCalledWith(2, { start: 470, end: 870 });
  });

  it("reapplies an active scrub to the panned view and stops on release", () => {
    const { scrubLayer, onSeek } = renderTimeline();
    fireEvent.pointerDown(scrubLayer, { pointerId: 1, clientX: 400 });
    expect(onSeek).toHaveBeenLastCalledWith(700);

    fireEvent(scrubLayer, wheelEvent({ clientX: 400, deltaX: 60 }));
    expect(onSeek).toHaveBeenLastCalledWith(760);

    fireEvent.pointerUp(scrubLayer, { pointerId: 1, clientX: 400 });
    fireEvent(scrubLayer, wheelEvent({ clientX: 400, deltaX: 60 }));
    expect(onSeek).toHaveBeenCalledTimes(2);
  });

  it("re-seeks to the scrub frame if playback has advanced", () => {
    const { scrubLayer, onSeek, rerenderPlayback } = renderTimeline({ frame: 700, playing: true });
    fireEvent.pointerDown(scrubLayer, { pointerId: 1, clientX: 400 });
    expect(onSeek).toHaveBeenCalledExactlyOnceWith(700);

    rerenderPlayback({ frame: 701, playing: true });
    // This pan changes the view by less than a frame, so the scrub target is still 700.
    fireEvent(scrubLayer, wheelEvent({ clientX: 400, deltaX: 0.5 }));
    expect(onSeek.mock.calls).toEqual([[700], [700]]);
  });

  it("commits the segment edge at the new pointer frame after a pan", () => {
    const { endHandle, onMoveEdge } = renderTimeline();
    fireEvent.pointerDown(endHandle, { pointerId: 1, clientX: 450 });

    act(() => {
      fireEvent(endHandle, wheelEvent({ clientX: 450, deltaX: 60 }));
      expect(onMoveEdge).not.toHaveBeenCalled();
      fireEvent.pointerUp(endHandle, { pointerId: 1, clientX: 450 });
    });
    expect(onMoveEdge).toHaveBeenCalledWith(450, "end", 810);
  });

  it.each(["pointerCancel", "lostPointerCapture"] as const)(
    "discards a segment edge preview on %s",
    (cancelEvent) => {
      const { endHandle, onMoveEdge } = renderTimeline();
      const segment = endHandle.closest<HTMLElement>(".seg")!;
      const originalWidth = Number.parseFloat(segment.style.width);
      fireEvent.pointerDown(endHandle, { pointerId: 1, clientX: 450 });
      fireEvent(endHandle, wheelEvent({ clientX: 450, deltaX: 60 }));
      expect(Number.parseFloat(segment.style.width)).toBeCloseTo(originalWidth + 10);

      fireEvent[cancelEvent](endHandle, { pointerId: 1 });
      expect(Number.parseFloat(segment.style.width)).toBeCloseTo(originalWidth);
      fireEvent.pointerUp(endHandle, { pointerId: 1, clientX: 450 });
      expect(onMoveEdge).not.toHaveBeenCalled();
    },
  );
});

function renderRallies(
  selection = NO_SELECTION,
  {
    playback,
    segments,
    readOnly = false,
  }: { playback?: Playback; segments?: PlaySegment[]; readOnly?: boolean } = {},
) {
  const onSelectRally = vi.fn<TimelineRallies["onSelectRally"]>();
  const onMoveRallyEdge = vi.fn<NonNullable<TimelineRallies["onMoveRallyEdge"]>>();
  const onSelectEntry = vi.fn<TimelineRallies["onSelectEntry"]>();
  const onMoveContact = vi.fn<NonNullable<TimelineRallies["onMoveContact"]>>();
  const log: TimelineRallies = {
    roster: ROSTER,
    selection,
    issues: [],
    games: [
      {
        number: 1,
        start_frame: null,
        end_frame: null,
        rallies: [
          numberShots({
            ...newRally(1, 450),
            end_frame: 600,
            entries: [newShot(480), newShot(550)],
          }),
          newRally(2, 700),
          newRally(3),
        ],
      },
    ],
    onSelectRally,
    onMoveRallyEdge: readOnly ? undefined : onMoveRallyEdge,
    onSelectEntry,
    onMoveContact: readOnly ? undefined : onMoveContact,
    onFitRally: vi.fn<NonNullable<TimelineRallies["onFitRally"]>>(),
  };
  const timeline = renderTimeline(playback, { rallyLog: log, segments });
  const clip = screen.getByTitle(/^Game 1 Rally 1: frames 450–600 \(/);
  return { ...timeline, clip, onSelectRally, onMoveRallyEdge, onSelectEntry, onMoveContact };
}

describe("Timeline middle-button pan", () => {
  const press = { pointerId: 1, button: 1, buttons: 4, clientX: 200 };
  const move = { pointerId: 1, buttons: 4, clientX: 260 };
  const release = { pointerId: 1, button: 1, buttons: 0, clientX: 260 };

  it.each([
    ".ruler",
    ".lane.segments",
    ".lane.rallies",
    ".lane.shots",
    ".lane.issues",
    ".timeline-fill",
    ".seg",
    ".seg .seg-handle",
    ".clip",
    ".clip .seg-handle",
    ".pin",
  ])("grabs the Timeline from %s without scrubbing or editing", (selector) => {
    const timeline = renderRallies();
    const target = timeline.container.querySelector<HTMLElement>(selector)!;
    const surface = target.closest<HTMLElement>(".ruler, .lane, .timeline-fill")!;

    fireEvent.pointerDown(target, press);
    expect(surface.hasPointerCapture(press.pointerId)).toBe(true);
    expect(timeline.onViewChange).not.toHaveBeenCalled();
    fireEvent.pointerMove(surface, move);
    fireEvent.pointerUp(surface, release);

    expect(timeline.onViewChange).toHaveBeenCalledExactlyOnceWith({ start: 340, end: 940 });
    expect(timeline.onSeek).not.toHaveBeenCalled();
    expect(timeline.onSelectSegment).not.toHaveBeenCalled();
    expect(timeline.onSelectRally).not.toHaveBeenCalled();
    expect(timeline.onSelectEntry).not.toHaveBeenCalled();
    expect(timeline.onPreviewEdge).not.toHaveBeenCalled();
    expect(timeline.onMoveEdge).not.toHaveBeenCalled();
    expect(timeline.onMoveRallyEdge).not.toHaveBeenCalled();
    expect(timeline.onMoveContact).not.toHaveBeenCalled();
  });

  it("moves the Overview window with the cursor at the full-video scale", () => {
    const { overview, onViewChange, onSeek } = renderTimeline();
    const button = screen.getByRole("button", { name: "Centre the Timeline view here" });

    fireEvent.pointerDown(button, press);
    expect(overview.hasPointerCapture(press.pointerId)).toBe(true);
    fireEvent.pointerMove(overview, move);
    fireEvent.pointerUp(overview, release);

    expect(onViewChange).toHaveBeenCalledExactlyOnceWith({ start: 1000, end: 1600 });
    expect(onSeek).not.toHaveBeenCalled();
  });

  it("reveals later frames when dragging a lane to the left", () => {
    const { container, onViewChange } = renderTimeline();
    const lane = container.querySelector<HTMLElement>(".lane.segments")!;
    fireEvent.pointerDown(lane, press);
    fireEvent.pointerMove(lane, { ...move, clientX: 140 });
    expect(onViewChange).toHaveBeenCalledExactlyOnceWith({ start: 460, end: 1060 });
  });

  it.each([
    { selector: ".lane.segments", pastStartX: 700, pastEndX: -2300 },
    { selector: ".overview", pastStartX: 100, pastEndX: 800 },
  ])("clamps a pan on $selector to both video bounds", ({ selector, pastStartX, pastEndX }) => {
    const { container, onViewChange } = renderTimeline();
    const surface = container.querySelector<HTMLElement>(selector)!;

    fireEvent.pointerDown(surface, press);
    fireEvent.pointerMove(surface, { ...move, clientX: pastStartX });
    expect(onViewChange).toHaveBeenLastCalledWith({ start: 0, end: 600 });
    fireEvent.pointerMove(surface, { ...move, clientX: pastEndX });
    expect(onViewChange).toHaveBeenLastCalledWith({ start: 2400, end: 3000 });
  });

  it("cancels middle-click defaults and leaves the view alone without horizontal motion", () => {
    const { ruler, onViewChange, onSeek, onSelectSegment } = renderTimeline();
    const pointerDown = createEvent.pointerDown(ruler, press);
    const mouseDown = createEvent.mouseDown(ruler, press);
    const auxClick = new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true });

    fireEvent(ruler, pointerDown);
    fireEvent(ruler, mouseDown);
    fireEvent.pointerMove(ruler, { ...move, clientX: press.clientX, clientY: 10 });
    fireEvent.pointerUp(ruler, { ...release, clientX: press.clientX });
    fireEvent(ruler, auxClick);

    expect(pointerDown.defaultPrevented).toBe(true);
    expect(mouseDown.defaultPrevented).toBe(true);
    expect(auxClick.defaultPrevented).toBe(true);
    expect(onViewChange).not.toHaveBeenCalled();
    expect(onSeek).not.toHaveBeenCalled();
    expect(onSelectSegment).not.toHaveBeenCalled();
  });

  it("accumulates movement before React commits the next view", () => {
    const { ruler, onViewChange } = renderTimeline();
    fireEvent.pointerDown(ruler, press);
    act(() => {
      fireEvent.pointerMove(ruler, move);
      fireEvent.pointerMove(ruler, { ...move, clientX: 320 });
    });
    expect(onViewChange).toHaveBeenLastCalledWith({ start: 280, end: 880 });
  });

  it("preserves an active scrub when a second pointer presses the middle button", () => {
    const { ruler, onPanningChange, onSeek, onViewChange } = renderTimeline();
    fireEvent.pointerDown(ruler, { pointerId: 2, buttons: 1, clientX: 200 });

    const middleDown = createEvent.pointerDown(ruler, press);
    fireEvent(ruler, middleDown);
    fireEvent.pointerMove(ruler, move);
    expect(middleDown.defaultPrevented).toBe(true);
    expect(ruler.hasPointerCapture(press.pointerId)).toBe(false);
    expect(onPanningChange).not.toHaveBeenCalled();
    expect(onViewChange).not.toHaveBeenCalled();

    fireEvent.pointerMove(ruler, { pointerId: 2, buttons: 1, clientX: 260 });
    expect(onSeek.mock.calls).toEqual([[500], [560]]);
  });

  it("prevents the middle-click default with no video loaded", () => {
    const { ruler, onPanningChange, onSeek, onViewChange } = renderTimeline(undefined, {
      totalFrames: 0,
    });
    const middleDown = createEvent.pointerDown(ruler, press);

    fireEvent(ruler, middleDown);
    fireEvent.pointerMove(ruler, move);
    expect(middleDown.defaultPrevented).toBe(true);
    expect(ruler.hasPointerCapture(press.pointerId)).toBe(false);
    expect(onPanningChange).not.toHaveBeenCalled();
    expect(onSeek).not.toHaveBeenCalled();
    expect(onViewChange).not.toHaveBeenCalled();
  });

  it.each(["pointerUp", "pointerCancel", "lostPointerCapture"] as const)(
    "ends the pan on %s for the captured pointer",
    (finishEvent) => {
      const { ruler, onPanningChange, onViewChange } = renderTimeline();
      fireEvent.pointerDown(ruler, press);
      fireEvent[finishEvent](ruler, { ...release, pointerId: 2 });
      expect(onPanningChange.mock.calls).toEqual([[true]]);

      fireEvent[finishEvent](ruler, release);
      fireEvent.pointerMove(ruler, move);
      expect(onPanningChange.mock.calls).toEqual([[true], [false]]);
      expect(onViewChange).not.toHaveBeenCalled();
    },
  );

  it("ends the pan when the middle button is released while the left is still held", () => {
    const { ruler, onPanningChange, onViewChange } = renderTimeline();
    fireEvent.pointerDown(ruler, press);
    fireEvent.pointerMove(ruler, { ...move, button: 1, buttons: 1 });
    expect(onPanningChange.mock.calls).toEqual([[true], [false]]);
    expect(ruler.hasPointerCapture(press.pointerId)).toBe(false);
    expect(onViewChange).not.toHaveBeenCalled();
  });
});

describe("Timeline Rally clip selection", () => {
  it("selects a read-only Rally on click and ignores a drag back to its starting point", () => {
    const { clip, onSelectRally } = renderRallies(NO_SELECTION, { readOnly: true });
    const press = { pointerId: 1, clientX: 200, clientY: 10 };

    fireEvent.pointerDown(clip, press);
    fireEvent.pointerMove(clip, { ...press, clientX: 240 });
    fireEvent.pointerMove(clip, press);
    fireEvent.pointerUp(clip, press);
    expect(onSelectRally).not.toHaveBeenCalled();

    fireEvent.pointerDown(clip, press);
    fireEvent.pointerUp(clip, press);
    expect(onSelectRally).toHaveBeenCalledExactlyOnceWith(0, 0);
  });
});

describe("Timeline Rally edge drags", () => {
  it("previews the clamped edge in both tracks and commits once without seeking", () => {
    const { clip, container, onMoveRallyEdge, onPreviewEdge, onSelectRally, onSeek } =
      renderRallies();
    const handle = clip.querySelector(".seg-handle.start")!;
    const overview = container.querySelector<HTMLElement>(".ov-block")!;
    fireEvent.pointerDown(handle, { pointerId: 1, clientX: 150 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 210 });

    expect(Number.parseFloat(clip.style.left)).toBeCloseTo((80 / 600) * 100);
    expect(overview.style.left).toBe("16%");
    expect(onPreviewEdge).toHaveBeenLastCalledWith(510, "Stopped at Shot 1's contact (frame 480)");
    expect(onSelectRally).toHaveBeenCalledExactlyOnceWith(0, 0, "edge-drag");
    expect(onMoveRallyEdge).not.toHaveBeenCalled();
    expect(onSeek).not.toHaveBeenCalled();

    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 210 });
    fireEvent.click(handle);
    expect(onPreviewEdge).toHaveBeenLastCalledWith(null, null);
    expect(onMoveRallyEdge).toHaveBeenCalledExactlyOnceWith(0, 0, "start", 480);
    expect(onSelectRally).toHaveBeenCalledTimes(1);
    expect(onSeek).not.toHaveBeenCalled();
  });

  it("selects on a plain click at the clip's edge", () => {
    const { clip, onMoveRallyEdge, onPreviewEdge, onSelectRally } = renderRallies();
    const handle = clip.querySelector(".seg-handle.start")!;
    fireEvent.pointerDown(handle, { pointerId: 1, clientX: 150 });
    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 150 });
    fireEvent.click(handle);

    expect(onSelectRally).toHaveBeenCalledExactlyOnceWith(0, 0);
    expect(onMoveRallyEdge).not.toHaveBeenCalled();
    expect(onPreviewEdge).not.toHaveBeenCalled();
  });

  it("recalculates the frame after wheel pan and zoom without reselecting the Rally", () => {
    const { clip, onMoveRallyEdge, onPreviewEdge, onSelectRally } = renderRallies({
      game: 0,
      rally: 0,
      entry: 1,
    });
    const handle = clip.querySelector(".seg-handle.end")!;
    fireEvent.pointerDown(handle, { pointerId: 1, clientX: 301 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 330 });

    fireEvent(handle, wheelEvent({ clientX: 330, deltaX: 30 }));
    expect(onPreviewEdge).toHaveBeenLastCalledWith(660, null);
    fireEvent(handle, wheelEvent({ clientX: 330, deltaY: -100, ctrlKey: true }));
    expect(onPreviewEdge).toHaveBeenLastCalledWith(660, null);

    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 330 });
    expect(onMoveRallyEdge).toHaveBeenCalledExactlyOnceWith(0, 0, "end", 660);
    expect(onSelectRally).not.toHaveBeenCalled();
  });

  it("renders a start handle for an open-ended Rally and omits Unseen Rallies", () => {
    const { container } = renderRallies();
    const open = screen.getByTitle(/^Game 1 Rally 2: frames 700–open \(/);
    expect(open.querySelector(".seg-handle.start")).toBeTruthy();
    expect(open.querySelector(".seg-handle.end")).toBeNull();
    expect(container.querySelectorAll(".clip")).toHaveLength(2);
  });
});

function renderGames() {
  const onSelectGame = vi.fn<NonNullable<TimelineRallies["onSelectGame"]>>();
  const onMoveGameEdge = vi.fn<NonNullable<TimelineRallies["onMoveGameEdge"]>>();
  const onContextMenu = vi.fn<NonNullable<TimelineProps["onContextMenu"]>>();
  const log: TimelineRallies = {
    roster: ROSTER,
    selection: { game: 1, rally: null, entry: null },
    games: [
      { number: 1, start_frame: 400, end_frame: 599, rallies: [newRally(1, 450)] },
      { number: 2, start_frame: 700, end_frame: 900, rallies: [] },
      { number: 3, start_frame: null, end_frame: null, rallies: [] },
    ],
    onSelectRally: vi.fn<TimelineRallies["onSelectRally"]>(),
    onMoveRallyEdge: vi.fn<NonNullable<TimelineRallies["onMoveRallyEdge"]>>(),
    onSelectEntry: vi.fn<TimelineRallies["onSelectEntry"]>(),
    onSelectGame,
    onMoveGameEdge,
  };
  log.games[0]!.rallies[0]!.end_frame = 550;
  const view = render(
    <Timeline
      view={{ start: 400, end: 1000 }}
      onViewChange={vi.fn<() => void>()}
      frame={800}
      totalFrames={3000}
      playing={false}
      onSeek={vi.fn<() => void>()}
      onZoom={vi.fn<() => void>()}
      focused={false}
      segments={[]}
      pending={null}
      onMoveEdge={vi.fn<() => void>()}
      onPreviewEdge={vi.fn<() => void>()}
      onContextMenu={onContextMenu}
      rallyLog={log}
    />,
  );
  const ruler = view.container.querySelector<HTMLElement>(".ruler")!;
  vi.spyOn(ruler, "getBoundingClientRect").mockReturnValue(
    DOMRect.fromRect({ x: 100, width: 600, height: 22 }),
  );
  return { ...view, onSelectGame, onMoveGameEdge, onContextMenu };
}

describe("Timeline Games lane", () => {
  it("draws each Game with bounds as a labelled span, above the Rallies", () => {
    const { container } = renderGames();
    const spans = [...container.querySelectorAll<HTMLElement>(".lane.games .game-span")];
    expect(spans.map((s) => s.textContent)).toEqual(["Game 1", "Game 2"]);
    expect(spans[0]!.getAttribute("aria-label")).toBe("Game 1: frames 400–599");
    expect(spans[1]!.getAttribute("aria-pressed")).toBe("true");
    expect(Number.parseFloat(spans[1]!.style.left)).toBeCloseTo((300 / 600) * 100);
    const heads = [...container.querySelectorAll(".track-head")].map((h) => h.textContent);
    expect(heads.indexOf("Games")).toBe(heads.indexOf("Rallies") - 1);
  });

  it("names a Franchise Match's Game by its Position, and shows the other Matches", () => {
    const { container } = renderTimeline(undefined, {
      rallyLog: {
        games: [{ ...GAME, start_frame: 700, end_frame: 900 }],
        position: 2,
        otherMatches: [
          {
            start_frame: 410,
            end_frame: 599,
            match: { match_id: "m1", position: 1, same_video: true, games: null, rallies: null },
          },
        ],
        selection: { game: 0, rally: null, entry: null },
        roster: ROSTER,
        onSelectRally: () => {},
        onSelectEntry: () => {},
      },
    });
    const spans = [...container.querySelectorAll<HTMLElement>(".lane.games .game-span")];
    expect(spans.map((s) => s.textContent)).toEqual(["Game 2", "Game 1"]);
    expect(spans.map((s) => s.tagName)).toEqual(["BUTTON", "DIV"]);
    expect(spans[1]!.title).toBe("Game 1, another Match: frames 410–599");
  });

  it("stops an edge at the neighbouring Game and commits the clamped frame", () => {
    const { container, onMoveGameEdge } = renderGames();
    const game1 = screen.getByLabelText("Game 1: frames 400–599");
    const handle = game1.querySelector(".seg-handle.end")!;
    fireEvent.pointerDown(handle, { pointerId: 1, clientX: 299 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 450 });
    // The preview shows the edge held back before Game 2.
    expect(container.querySelector(".game-span")!.getAttribute("aria-label")).toBe(
      "Game 1: frames 400–699",
    );
    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 450 });
    expect(onMoveGameEdge).toHaveBeenCalledExactlyOnceWith(0, "end", 699);
  });

  it("stops at a Rally's edge rather than splitting it", () => {
    const { onMoveGameEdge } = renderGames();
    const handle = screen
      .getByLabelText("Game 1: frames 400–599")
      .querySelector(".seg-handle.end")!;
    fireEvent.pointerDown(handle, { pointerId: 1, clientX: 299 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 200 });
    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 200 });
    expect(onMoveGameEdge).toHaveBeenCalledExactlyOnceWith(0, "end", 550);
  });

  it("snaps a Game edge to a Rally's edge and to the next Game, with a guide line", () => {
    const { container, onMoveGameEdge } = renderGames();
    const handle = screen
      .getByLabelText("Game 1: frames 400–599")
      .querySelector(".seg-handle.end")!;
    fireEvent.pointerDown(handle, { pointerId: 1, clientX: 299 });
    // 4 px left of Rally 1's visual end (frame 551): Game 1 ends with the Rally, at 550.
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 247 });
    const guide = () => container.querySelector<HTMLElement>(".snap-guide");
    expect(Number.parseFloat(guide()!.style.left)).toBeCloseTo((151 / 600) * 100);
    // 5 px before Game 2's start (frame 700): Game 1 ends just before it.
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 395 });
    expect(Number.parseFloat(guide()!.style.left)).toBeCloseTo((300 / 600) * 100);
    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 395 });
    expect(onMoveGameEdge).toHaveBeenCalledExactlyOnceWith(0, "end", 699);
  });

  it("selects a Game on click and opens Game and lane menus", () => {
    const { container, onSelectGame, onContextMenu } = renderGames();
    const game2 = screen.getByLabelText("Game 2: frames 700–900");
    fireEvent.click(game2);
    expect(onSelectGame).toHaveBeenCalledExactlyOnceWith(1);
    fireEvent.contextMenu(game2);
    expect(onContextMenu).toHaveBeenLastCalledWith(expect.anything(), { kind: "game", game: 1 });
    fireEvent.contextMenu(container.querySelector(".lane.games")!);
    expect(onContextMenu).toHaveBeenLastCalledWith(expect.anything(), { kind: "games" });
  });
});

// View is [400, 1000) across 600 px (1 px/frame), starting at x = 100.
function xForFrame(f: number): number {
  return 100 + (f - 400);
}

describe("Timeline edge snapping", () => {
  it("snaps a Rally end to next.start_frame - 1 with a guide line on next.start_frame", () => {
    const { clip, container, onMoveRallyEdge, onPreviewEdge } = renderRallies();
    const handle = clip.querySelector(".seg-handle.end")!;

    fireEvent.pointerDown(handle, { pointerId: 1, clientX: xForFrame(601) });
    // 5 px before Rally 2's start (frame 700).
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: xForFrame(695) });

    const guide = container.querySelector<HTMLElement>(".snap-guide");
    expect(guide).not.toBeNull();
    expect(Number.parseFloat(guide!.style.left)).toBeCloseTo(50);
    expect(onPreviewEdge).toHaveBeenLastCalledWith(699, null);

    fireEvent.pointerUp(handle, { pointerId: 1, clientX: xForFrame(695) });
    expect(container.querySelector(".snap-guide")).toBeNull();
    expect(onMoveRallyEdge).toHaveBeenCalledExactlyOnceWith(0, 0, "end", 699);
  });

  it("snaps a Rally start to prev.end_frame + 1 with a guide line at the touching seam", () => {
    const { container, onMoveRallyEdge } = renderRallies();
    const rally2 = screen.getByTitle(/^Game 1 Rally 2: frames 700–open \(/);
    const handle = rally2.querySelector(".seg-handle.start")!;

    fireEvent.pointerDown(handle, { pointerId: 1, clientX: xForFrame(700) });
    // 4 px right of Rally 1's visual end edge (frame 601).
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: xForFrame(605) });

    const guide = container.querySelector<HTMLElement>(".snap-guide");
    expect(guide).not.toBeNull();
    expect(Number.parseFloat(guide!.style.left)).toBeCloseTo((201 / 600) * 100);

    fireEvent.pointerUp(handle, { pointerId: 1, clientX: xForFrame(605) });
    expect(onMoveRallyEdge).toHaveBeenCalledExactlyOnceWith(0, 1, "start", 601);
  });

  it("snaps a Rally edge to a Play Segment edge and to the playhead", () => {
    const { clip, container, onMoveRallyEdge, onPreviewEdge } = renderRallies(NO_SELECTION, {
      playback: { frame: 640, playing: false },
      segments: [{ start_frame: 420, end_frame: 680, camera_view: "main" }],
    });
    const endHandle = clip.querySelector(".seg-handle.end")!;

    fireEvent.pointerDown(endHandle, { pointerId: 1, clientX: xForFrame(601) });
    // Within 8 px of the playhead at frame 640: right edge (639 + 1) lands flush on the playhead.
    fireEvent.pointerMove(endHandle, { pointerId: 1, clientX: xForFrame(635) });
    expect(
      Number.parseFloat(container.querySelector<HTMLElement>(".snap-guide")!.style.left),
    ).toBeCloseTo((240 / 600) * 100);
    expect(onPreviewEdge).toHaveBeenLastCalledWith(639, null);

    // Move within 8 px of the Play Segment's end (frame 680, visual right edge 681).
    fireEvent.pointerMove(endHandle, { pointerId: 1, clientX: xForFrame(676) });
    expect(
      Number.parseFloat(container.querySelector<HTMLElement>(".snap-guide")!.style.left),
    ).toBeCloseTo((281 / 600) * 100);

    fireEvent.pointerUp(endHandle, { pointerId: 1, clientX: xForFrame(676) });
    expect(onMoveRallyEdge).toHaveBeenCalledExactlyOnceWith(0, 0, "end", 680);
  });

  it("snaps Play Segment edges to Rally edges, neighbouring Play Segments, and the playhead", () => {
    const { container, onMoveEdge } = renderRallies(NO_SELECTION, {
      playback: { frame: 740, playing: false },
      segments: [
        { start_frame: 420, end_frame: 500, camera_view: "main" },
        { start_frame: 820, end_frame: 900, camera_view: "sideline" },
      ],
    });
    const firstEndHandle = container.querySelectorAll<HTMLElement>(".seg .seg-handle.end")[0]!;

    fireEvent.pointerDown(firstEndHandle, { pointerId: 1, clientX: xForFrame(501) });
    // Snap to Rally 1's end (frame 600, visual edge 601).
    fireEvent.pointerMove(firstEndHandle, { pointerId: 1, clientX: xForFrame(596) });
    expect(
      Number.parseFloat(container.querySelector<HTMLElement>(".snap-guide")!.style.left),
    ).toBeCloseTo((201 / 600) * 100);
    // Snap to the playhead (frame 740).
    fireEvent.pointerMove(firstEndHandle, { pointerId: 1, clientX: xForFrame(744) });
    expect(
      Number.parseFloat(container.querySelector<HTMLElement>(".snap-guide")!.style.left),
    ).toBeCloseTo((340 / 600) * 100);
    // Snap to the next Play Segment's start - 1 (frame 819, guide on 820).
    fireEvent.pointerMove(firstEndHandle, { pointerId: 1, clientX: xForFrame(815) });
    expect(
      Number.parseFloat(container.querySelector<HTMLElement>(".snap-guide")!.style.left),
    ).toBeCloseTo((420 / 600) * 100);

    fireEvent.pointerUp(firstEndHandle, { pointerId: 1, clientX: xForFrame(815) });
    expect(container.querySelector(".snap-guide")).toBeNull();
    expect(onMoveEdge).toHaveBeenCalledExactlyOnceWith(420, "end", 819);
  });

  it("turns snapping off while Alt is held and reacts immediately to Alt keydown/keyup mid-drag", () => {
    const { clip, container, onMoveRallyEdge, onPreviewEdge } = renderRallies();
    const handle = clip.querySelector(".seg-handle.end")!;

    fireEvent.pointerDown(handle, { pointerId: 1, clientX: xForFrame(601) });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: xForFrame(695) });
    expect(container.querySelector(".snap-guide")).not.toBeNull();
    expect(onPreviewEdge).toHaveBeenLastCalledWith(699, null);

    // Other modifier keys leave snapping unchanged.
    fireEvent.keyDown(window, { key: "Shift" });
    expect(container.querySelector(".snap-guide")).not.toBeNull();
    expect(onPreviewEdge).toHaveBeenLastCalledWith(699, null);

    // Pressing Alt mid-drag immediately unsnaps without moving the pointer.
    fireEvent.keyDown(window, { key: "Alt" });
    expect(container.querySelector(".snap-guide")).toBeNull();
    expect(onPreviewEdge).toHaveBeenLastCalledWith(695, null);

    // Releasing Alt mid-drag immediately re-snaps without moving the pointer.
    fireEvent.keyUp(window, { key: "Alt" });
    expect(container.querySelector(".snap-guide")).not.toBeNull();
    expect(onPreviewEdge).toHaveBeenLastCalledWith(699, null);

    // Moving while Alt is held stays unsnapped and commits the un-snapped frame.
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: xForFrame(696), altKey: true });
    expect(container.querySelector(".snap-guide")).toBeNull();
    expect(onPreviewEdge).toHaveBeenLastCalledWith(696, null);

    fireEvent.pointerUp(handle, { pointerId: 1, clientX: xForFrame(696), altKey: true });
    expect(onMoveRallyEdge).toHaveBeenCalledExactlyOnceWith(0, 0, "end", 696);
  });

  it("does not snap to targets blocked by Rally Shot limits", () => {
    const { clip, container, onMoveRallyEdge, onPreviewEdge } = renderRallies(NO_SELECTION, {
      playback: { frame: 546, playing: false },
    });
    const handle = clip.querySelector(".seg-handle.end")!;

    fireEvent.pointerDown(handle, { pointerId: 1, clientX: xForFrame(601) });
    // Shot 2 is at frame 550; playhead at 546 is unreachable and must not produce a snap guide.
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: xForFrame(548) });
    expect(container.querySelector(".snap-guide")).toBeNull();
    expect(onPreviewEdge).toHaveBeenLastCalledWith(548, "Stopped at Shot 2's contact (frame 550)");

    fireEvent.pointerUp(handle, { pointerId: 1, clientX: xForFrame(548) });
    expect(onMoveRallyEdge).toHaveBeenCalledExactlyOnceWith(0, 0, "end", 550);
  });
});

function sampleGames(): Game[] {
  return [
    {
      number: 1,
      start_frame: null,
      end_frame: null,
      rallies: [
        numberShots({
          ...newRally(1, 100),
          end_frame: 400,
          serving_team_id: observed("A"),
          entries: [
            { ...newShot(150), hitter_id: observed("a1") },
            { ...newShot(220), hitter_id: observed("b1") },
          ],
        }),
      ],
    },
  ];
}

function renderInteractiveTimeline(initialSelection: Selection = { game: 0, rally: 0, entry: 0 }) {
  const games = sampleGames();
  const onSelectEntry = vi.fn<TimelineRallies["onSelectEntry"]>();
  const onSelectRally = vi.fn<TimelineRallies["onSelectRally"]>();
  const onMoveContact = vi.fn<NonNullable<TimelineRallies["onMoveContact"]>>();

  function Harness() {
    const [view, setView] = useState({ start: 0, end: 1000 });
    const [selection, setSelection] = useState<Selection>(initialSelection);
    return (
      <Timeline
        view={view}
        onViewChange={setView}
        frame={150}
        totalFrames={3000}
        playing={false}
        onSeek={vi.fn<() => void>()}
        onZoom={vi.fn<() => void>()}
        focused={false}
        segments={[]}
        pending={null}
        onMoveEdge={vi.fn<() => void>()}
        onPreviewEdge={vi.fn<() => void>()}
        rallyLog={{
          games,
          selection,
          roster: ROSTER,
          onSelectRally: (gi, ri, mode) => {
            onSelectRally(gi, ri, mode);
            setSelection((cur) => toggleRally(games, cur, gi, ri));
          },
          onMoveRallyEdge: vi.fn<NonNullable<TimelineRallies["onMoveRallyEdge"]>>(),
          onSelectEntry: (gi, ri, ei) => {
            onSelectEntry(gi, ri, ei);
            setSelection((cur) => toggleShot(cur, gi, ri, ei));
          },
          onMoveContact,
          onFitRally: vi.fn<() => void>(),
        }}
      />
    );
  }

  const result = render(<Harness />);
  const ruler = result.container.querySelector<HTMLElement>(".ruler")!;
  vi.spyOn(ruler, "getBoundingClientRect").mockReturnValue(
    DOMRect.fromRect({ x: 0, width: 1000, height: 22 }),
  );
  return { ...result, onSelectEntry, onSelectRally, onMoveContact };
}

describe("Timeline Shot pin selection and drag", () => {
  it("deselects the selected Shot pin on click (and ignores tiny pointer jitter)", () => {
    const { container, onSelectEntry, onMoveContact } = renderInteractiveTimeline();
    const pin = screen.getByRole("button", { name: "Shot 1 at frame 150" });
    expect(pin.getAttribute("aria-pressed")).toBe("true");
    expect(pin.className).toContain("on");

    fireEvent.pointerDown(pin, { pointerId: 1, clientX: 150 });
    fireEvent.pointerMove(pin, { pointerId: 1, clientX: 152 });
    fireEvent.pointerUp(pin, { pointerId: 1, clientX: 152 });

    expect(onSelectEntry).toHaveBeenCalledExactlyOnceWith(0, 0, 0);
    expect(onMoveContact).not.toHaveBeenCalled();
    expect(pin.getAttribute("aria-pressed")).toBe("false");
    expect(pin.className).not.toContain("on");
    // Rally clip stays selected.
    expect(container.querySelector(".clip.on")).toBeTruthy();
  });

  it("fires only onMoveContact when dragging the selected Shot pin, without deselecting it", () => {
    const { onSelectEntry, onMoveContact } = renderInteractiveTimeline();
    const pin = screen.getByRole("button", { name: "Shot 1 at frame 150" });

    fireEvent.pointerDown(pin, { pointerId: 1, clientX: 150 });
    fireEvent.pointerMove(pin, { pointerId: 1, clientX: 190 });
    fireEvent.pointerUp(pin, { pointerId: 1, clientX: 190 });

    expect(onMoveContact).toHaveBeenCalledExactlyOnceWith(0, 0, 0, 190);
    expect(onSelectEntry).not.toHaveBeenCalled();
    expect(pin.getAttribute("aria-pressed")).toBe("true");
  });

  it("does not deselect when dragging the selected pin away and back to its original frame", () => {
    const { onSelectEntry, onMoveContact } = renderInteractiveTimeline();
    const pin = screen.getByRole("button", { name: "Shot 1 at frame 150" });

    fireEvent.pointerDown(pin, { pointerId: 1, clientX: 150 });
    fireEvent.pointerMove(pin, { pointerId: 1, clientX: 190 });
    fireEvent.pointerMove(pin, { pointerId: 1, clientX: 150 });
    fireEvent.pointerUp(pin, { pointerId: 1, clientX: 150 });

    expect(onMoveContact).not.toHaveBeenCalled();
    expect(onSelectEntry).not.toHaveBeenCalled();
    expect(pin.getAttribute("aria-pressed")).toBe("true");
  });

  it("deselects the selected Rally clip and its Shot when clicked again", () => {
    const { container, onSelectRally } = renderInteractiveTimeline();
    const clip = container.querySelector<HTMLButtonElement>(".clip.on")!;
    fireEvent.click(clip);

    expect(onSelectRally).toHaveBeenCalledExactlyOnceWith(0, 0, undefined);
    expect(container.querySelector(".clip.on")).toBeNull();
    expect(container.querySelector(".pin.on")).toBeNull();
  });

  it("moves contact without deselecting when wheel panning changes the frame under a held pin", () => {
    const { onSelectEntry, onMoveContact } = renderInteractiveTimeline();
    const pin = screen.getByRole("button", { name: "Shot 1 at frame 150" });

    fireEvent.pointerDown(pin, { pointerId: 1, clientX: 150 });
    act(() => {
      fireEvent(pin, wheelEvent({ clientX: 150, deltaX: 60 }));
      fireEvent.pointerUp(pin, { pointerId: 1, clientX: 150 });
    });

    expect(onMoveContact).toHaveBeenCalledExactlyOnceWith(0, 0, 0, 210);
    expect(onSelectEntry).not.toHaveBeenCalled();
    expect(pin.getAttribute("aria-pressed")).toBe("true");
  });

  it("still resolves as a click when a wheel event leaves the held pin on its original frame", () => {
    const { onSelectEntry, onMoveContact } = renderInteractiveTimeline();
    const pin = screen.getByRole("button", { name: "Shot 1 at frame 150" });

    fireEvent.pointerDown(pin, { pointerId: 1, clientX: 150 });
    act(() => {
      // Zooming centered on the pin's frame (x = 150 -> frame 150) keeps target === drag.from.
      fireEvent(pin, wheelEvent({ clientX: 150, deltaY: -100, ctrlKey: true }));
      fireEvent.pointerUp(pin, { pointerId: 1, clientX: 150 });
    });

    expect(onMoveContact).not.toHaveBeenCalled();
    expect(onSelectEntry).toHaveBeenCalledExactlyOnceWith(0, 0, 0);
    expect(pin.getAttribute("aria-pressed")).toBe("false");
  });
});

// The harness shows frames 400 to 1000 across a 600px (37.5rem) lane: 16 frames per rem.
function renderMeasured(games: Game[], selection: Selection = NO_SELECTION) {
  const rect = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.classList.contains("shots") ? DOMRect.fromRect({ width: 600 }) : rect.call(this);
  });
  const rallyLog: TimelineRallies = {
    roster: ROSTER,
    selection,
    games,
    onSelectRally: vi.fn<TimelineRallies["onSelectRally"]>(),
    onSelectEntry: vi.fn<TimelineRallies["onSelectEntry"]>(),
  };
  return renderTimeline(undefined, {
    rallyLog,
    segments: [
      { start_frame: 450, end_frame: 549, camera_view: "main" },
      { start_frame: 550, end_frame: 555, camera_view: "sideline" },
    ],
  });
}

const rally = (number: number, start: number, end: number, status: Rally["status"]): Rally => ({
  ...newRally(number, start),
  end_frame: end,
  status,
  score: observed({ serving: 1, receiving: 0, server_number: 2 }),
});

const GAME: Game = {
  number: 1,
  start_frame: null,
  end_frame: null,
  rallies: [
    rally(1, 450, 549, "done"),
    rally(2, 560, 584, "in_progress"),
    rally(3, 590, 606, "empty"),
    rally(4, 610, 614, "done"),
  ],
};

const clipLabels = (container: HTMLElement) =>
  [...container.querySelectorAll(".lane.rallies .clip")].map(
    (clip) => clip.querySelector(".clip-label")?.textContent ?? "",
  );

describe("Timeline labels", () => {
  afterEach(() => vi.restoreAllMocks());

  it("shows the longest form of each label that fits its bar whole", () => {
    const { container } = renderMeasured([GAME]);
    expect(clipLabels(container)).toEqual(["R1 1-0-2", "R2", "3", ""]);
    const segments = [...container.querySelectorAll(".lane.segments .seg")];
    expect(segments.map((seg) => seg.textContent)).toEqual(["MAIN", ""]);
  });

  it("shows each Rally's status as its fill and names it in the tooltip", () => {
    const { container } = renderMeasured([GAME]);
    const clips = [...container.querySelectorAll<HTMLElement>(".lane.rallies .clip")];
    expect(clips.map((clip) => clip.classList.contains("status-done"))).toEqual([
      true,
      false,
      false,
      true,
    ]);
    expect(clips[1]!.classList.contains("status-in_progress")).toBe(true);
    expect(clips[2]!.classList.contains("status-empty")).toBe(true);
    expect(clips[1]!.title).toBe("Game 1 Rally 2: frames 560–584 (In progress)");
    expect(clips[1]!.getAttribute("aria-label")).toBe(clips[1]!.title);
  });

  it("tags the selected Rally with its full label when the clip is too narrow", () => {
    const { container } = renderMeasured([GAME], { game: 0, rally: 3, entry: null });
    const tag = container.querySelector<HTMLElement>(".lane.rallies .clip-tag")!;
    expect(tag.textContent).toBe("R4 1-0-2");
    // Frame 610 is 210 frames into the view.
    expect(tag.style.left).toBe("13.125rem");
  });

  it("keeps the selected Rally's tag inside the lane's right edge", () => {
    const game = { ...GAME, rallies: [rally(1, 995, 999, "done")] };
    const { container } = renderMeasured([game], { game: 0, rally: 0, entry: null });
    const tag = container.querySelector<HTMLElement>(".lane.rallies .clip-tag")!;
    // An 8-character tag, 4.035rem wide, ends at the lane's 37.5rem edge.
    expect(Number.parseFloat(tag.style.left)).toBeCloseTo(33.465);
  });

  it("draws no tag when the selected Rally's own label fits", () => {
    const { container } = renderMeasured([GAME], { game: 0, rally: 0, entry: null });
    expect(container.querySelector(".clip-tag")).toBeNull();
  });

  it("keeps a label at the view's left edge for a bar that starts left of the view", () => {
    const game = {
      ...GAME,
      start_frame: 300,
      end_frame: 999,
      rallies: [rally(1, 380, 420, "done")],
    };
    const { container } = renderMeasured([game]);
    const gameLabel = container.querySelector<HTMLElement>(".game-span .clip-label")!;
    expect(gameLabel.textContent).toBe("Game 1");
    // The view starts 100 frames into the Game: 6.25rem at 16 frames per rem.
    expect(gameLabel.style.marginLeft).toBe("6.25rem");
    // R1 fits the whole 41-frame clip, but only its last 21 frames are in view.
    const rallyLabel = container.querySelector<HTMLElement>(".clip .clip-label")!;
    expect(rallyLabel.textContent).toBe("1");
    expect(rallyLabel.style.marginLeft).toBe("1.25rem");
  });

  it("shortens the Game label to G1 on a narrow Game", () => {
    const narrow = { ...GAME, start_frame: 450, end_frame: 479 };
    const { container } = renderMeasured([narrow]);
    expect(container.querySelector(".game-span")!.textContent).toBe("G1");
  });
});

/** A Shot at `frame` hit by `hitter`. */
const hit = (frame: number, hitter: string) => ({
  ...newShot(frame),
  hitter_id: observed(hitter),
});

/** A Rally from `start` to `end` holding `entries`, its Shots numbered. */
function rallyOf(number: number, start: number, end: number, entries: Rally["entries"]): Rally {
  return numberShots({ ...newRally(number, start), end_frame: end, entries });
}

/** By default one Rally: ten Shots a frame apart, a lone Shot, then two Shots half a rem apart. */
function renderDenseShots(
  selection: Selection = NO_SELECTION,
  rallies: Rally[] = [
    rallyOf(
      1,
      450,
      900,
      [...Array.from({ length: 10 }, (_, i) => 500 + i), 700, 850, 858].map((f) => newShot(f)),
    ),
  ],
) {
  // A 600px (37.5rem) Shots lane over the harness's frames 400–1000: 16 frames per rem.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    return DOMRect.fromRect({ width: this.classList.contains("shots") ? 600 : 0 });
  });
  const log: TimelineRallies = {
    roster: ROSTER,
    selection,
    games: [{ number: 1, start_frame: null, end_frame: null, rallies }],
    onSelectRally: vi.fn<TimelineRallies["onSelectRally"]>(),
    onSelectEntry: vi.fn<TimelineRallies["onSelectEntry"]>(),
    onMoveContact: vi.fn<NonNullable<TimelineRallies["onMoveContact"]>>(),
  };
  return renderTimeline(undefined, { rallyLog: log });
}

describe("Timeline Shots lane when zoomed out", () => {
  afterEach(() => vi.restoreAllMocks());

  it("merges crowded Shots into a count badge, ticks near ones, and numbers lone ones", () => {
    const { container } = renderDenseShots();

    const badge = screen.getByRole("button", { name: "10 Shots, frames 500–509" });
    expect(badge.textContent).toBe("10");
    expect(screen.queryByRole("button", { name: "Shot 1 at frame 500" })).toBeNull();

    expect(screen.getByRole("button", { name: "Shot 11 at frame 700" }).textContent).toBe("11");
    for (const name of ["Shot 12 at frame 850", "Shot 13 at frame 858"]) {
      const tick = screen.getByRole("button", { name });
      expect(tick.className).toContain("tick");
      expect(tick.textContent).toBe("");
    }
    expect(container.querySelectorAll(".lane.shots button")).toHaveLength(4);
  });

  it("zooms to a badge's Shots when it is clicked", () => {
    const { onViewChange } = renderDenseShots();
    fireEvent.click(screen.getByRole("button", { name: "10 Shots, frames 500–509" }));
    expect(onViewChange).toHaveBeenCalledExactlyOnceWith(fitRange(500, 509, 3000));
  });

  it("keeps the selected Shot numbered inside a crowd", () => {
    renderDenseShots({ game: 0, rally: 0, entry: 4 });
    const selected = screen.getByRole("button", { name: "Shot 5 at frame 504" });
    expect(selected.textContent).toBe("5");
    expect(selected.getAttribute("aria-pressed")).toBe("true");
    // Its neighbours on either side merge instead of drawing under it.
    expect(screen.getByRole("button", { name: /^4 Shots, frames 500–503/ }).textContent).toBe("4");
    expect(screen.getByRole("button", { name: /^5 Shots, frames 505–509/ }).textContent).toBe("5");
  });

  it("keeps a selected Gap pill labelled inside a crowd", () => {
    const shots = Array.from({ length: 10 }, (_, i) => newShot(500 + i));
    const entries: Rally["entries"] = [...shots.slice(0, 5), { type: "gap", missing: "odd" }];
    entries.push(...shots.slice(5));
    renderDenseShots({ game: 0, rally: 0, entry: 5 }, [rallyOf(1, 450, 900, entries)]);

    const gap = screen.getByRole("button", { name: "odd gap" });
    expect(gap.textContent).toBe("odd gap");
    expect(gap.getAttribute("aria-pressed")).toBe("true");
    expect(gap.className).not.toContain("tick");
  });

  it("colours a one-team badge, dashes one holding gaps, and counts in its title", () => {
    renderDenseShots(NO_SELECTION, [
      rallyOf(1, 450, 600, [
        hit(500, "a1"),
        { type: "gap", missing: "even" },
        hit(501, "a1"),
        hit(502, "a2"),
      ]),
      rallyOf(2, 690, 701, [hit(700, "b1"), { type: "gap", missing: "odd" }]),
      rallyOf(3, 800, 900, [hit(850, "a1"), hit(851, "b1")]),
    ]);

    const teamA = screen.getByRole("button", { name: "3 Shots, 1 gap, frames 500–502" });
    expect(teamA.className).toMatch(/\bteam-a\b/);
    expect(teamA.className).toMatch(/\bgaps\b/);
    const single = screen.getByRole("button", { name: "1 Shot, 1 gap, frames 700–701" });
    expect(single.textContent).toBe("1");
    expect(single.className).toMatch(/\bteam-b\b/);
    const mixed = screen.getByRole("button", { name: "2 Shots, frames 850–851" });
    expect(mixed.className).not.toMatch(/\bteam-|\bgaps\b/);
    expect(mixed.title).toBe("2 Shots, frames 850–851 (click to zoom)");
  });
});

describe("Timeline Ball events lane", () => {
  const SAMPLE_BALL_EVENTS: readonly BallEventOut[] = [
    {
      kind: "contact",
      frame: 350,
      x: 0.2,
      y: 0.4,
      confidence: 0.9,
      hitter_id: "a1",
      hitter_confidence: 0.85,
    },
    {
      kind: "contact",
      frame: 500,
      x: 0.25,
      y: 0.5,
      confidence: 0.914,
      hitter_id: "a1",
      hitter_confidence: 0.87,
    },
    {
      kind: "contact",
      frame: 550,
      x: 0.3,
      y: 0.5,
      confidence: 0.72,
      hitter_id: null,
      hitter_confidence: 0,
    },
    {
      kind: "bounce",
      frame: 650,
      x: 0.6,
      y: 0.45,
      confidence: 0.846,
      court_x: -3.26,
      court_y: 9.42,
    },
    {
      kind: "net_crossing",
      frame: 750,
      x: 0.5,
      y: 0.35,
      confidence: 0.77,
      direction: "near_to_far",
    },
    {
      kind: "net_crossing",
      frame: 850,
      x: 0.5,
      y: 0.36,
      confidence: 0.68,
      direction: "far_to_near",
    },
    {
      kind: "bounce",
      frame: 1100,
      x: 0.7,
      y: 0.5,
      confidence: 0.8,
      court_x: 2.0,
      court_y: -8.0,
    },
  ];

  it("hides the Ball lane when ballEvents is omitted or empty", () => {
    const omitted = renderTimeline();
    expect(omitted.container.querySelector(".lane.ball")).toBeNull();
    expect(omitted.container.querySelector(".timeline-body")?.classList.contains("with-ball")).toBe(
      false,
    );
    cleanup();

    const empty = renderTimeline(undefined, { ballEvents: [] });
    expect(empty.container.querySelector(".lane.ball")).toBeNull();
    expect(empty.container.querySelector(".timeline-body")?.classList.contains("with-ball")).toBe(
      false,
    );
  });

  it("renders in-view contact, bounce, and net-crossing ticks with legend, roster hitter names, and click-to-seek", () => {
    const rallyLog: TimelineRallies = {
      roster: ROSTER,
      selection: NO_SELECTION,
      issues: [],
      games: [],
      onSelectRally: vi.fn<TimelineRallies["onSelectRally"]>(),
      onSelectEntry: vi.fn<TimelineRallies["onSelectEntry"]>(),
    };
    const { container, onSeek } = renderTimeline(undefined, {
      rallyLog,
      ballEvents: SAMPLE_BALL_EVENTS,
    });

    const body = container.querySelector<HTMLElement>(".timeline-body")!;
    expect(body.classList.contains("with-ball")).toBe(true);
    expect(body.classList.contains("with-issues")).toBe(true);

    const heads = [...container.querySelectorAll(".track-head")].map((h) => h.textContent);
    expect(heads.indexOf("BallCBN")).toBe(heads.indexOf("Shots") + 1);
    expect(heads.indexOf("Issues")).toBe(heads.indexOf("BallCBN") + 1);

    const swatches = [...container.querySelectorAll<HTMLElement>(".ball-legend .ball-swatch")];
    expect(swatches.map((s) => [s.textContent, s.title])).toEqual([
      ["C", "Contact"],
      ["B", "Bounce"],
      ["N", "Net crossing"],
    ]);

    const ticks = [...container.querySelectorAll<HTMLButtonElement>(".lane.ball .ball-tick")];
    expect(ticks).toHaveLength(5);

    const namedContact = screen.getByRole("button", {
      name: "Contact at frame 500, Anna Bright (91%)",
    });
    expect(namedContact.classList.contains("contact")).toBe(true);
    expect(namedContact.dataset.kind).toBe("contact");
    expect(namedContact.dataset.frame).toBe("500");
    expect(Number.parseFloat(namedContact.style.left)).toBeCloseTo((100 / 600) * 100);

    const unnamedContact = screen.getByRole("button", {
      name: "Contact at frame 550 (72%)",
    });
    expect(unnamedContact.dataset.kind).toBe("contact");

    const bounce = screen.getByRole("button", {
      name: "Bounce at frame 650 (-3.3, 9.4 ft, 85%)",
    });
    expect(bounce.classList.contains("bounce")).toBe(true);
    expect(bounce.dataset.kind).toBe("bounce");

    const nearToFar = screen.getByRole("button", {
      name: "Net crossing (near to far) at frame 750 (77%)",
    });
    expect(nearToFar.classList.contains("net-crossing")).toBe(true);
    expect(nearToFar.dataset.kind).toBe("net_crossing");

    const farToNear = screen.getByRole("button", {
      name: "Net crossing (far to near) at frame 850 (68%)",
    });
    expect(farToNear.classList.contains("net-crossing")).toBe(true);

    fireEvent.pointerDown(bounce, { pointerId: 1, clientX: 350, clientY: 10 });
    fireEvent.pointerMove(bounce, { pointerId: 1, clientX: 365, clientY: 10 });
    fireEvent.pointerUp(bounce, { pointerId: 1, clientX: 365, clientY: 10 });
    expect(onSeek).not.toHaveBeenCalled();

    fireEvent.pointerDown(bounce, { pointerId: 1, clientX: 350, clientY: 10 });
    fireEvent.pointerUp(bounce, { pointerId: 1, clientX: 350, clientY: 10 });
    expect(onSeek).toHaveBeenCalledExactlyOnceWith(650);

    fireEvent.click(nearToFar);
    expect(onSeek).toHaveBeenLastCalledWith(750);
  });

  it("shows the producing model ID in the Ball lane and appends it to tick labels without changing the track head", () => {
    const rallyLog: TimelineRallies = {
      roster: ROSTER,
      selection: NO_SELECTION,
      issues: [],
      games: [],
      onSelectRally: vi.fn<TimelineRallies["onSelectRally"]>(),
      onSelectEntry: vi.fn<TimelineRallies["onSelectEntry"]>(),
    };
    const { container } = renderTimeline(undefined, {
      rallyLog,
      ballEvents: SAMPLE_BALL_EVENTS,
      ballEventsModel: "tracknetv3/pickleball-v1",
    });

    const heads = [...container.querySelectorAll(".track-head")].map((h) => h.textContent);
    expect(heads.indexOf("BallCBN")).toBe(heads.indexOf("Shots") + 1);

    const modelBadge = container.querySelector<HTMLElement>(".lane.ball .ball-events-model");
    expect(modelBadge?.textContent).toBe("tracknetv3/pickleball-v1");
    expect(modelBadge?.title).toBe("Ball events from tracknetv3/pickleball-v1");

    expect(
      screen.getByRole("button", {
        name: "Contact at frame 500, Anna Bright (91%) · tracknetv3/pickleball-v1",
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: "Bounce at frame 650 (-3.3, 9.4 ft, 85%) · tracknetv3/pickleball-v1",
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: "Net crossing (near to far) at frame 750 (77%) · tracknetv3/pickleball-v1",
      }),
    ).toBeTruthy();
  });
});

it.each([
  { from: { learned: 0, rules: 3 }, label: "tracknet", title: "Ball events from tracknet" },
  {
    from: { learned: 2, rules: 0 },
    label: "tracknet · learned",
    title: "Ball events from tracknet. Learned contacts and bounces",
  },
  {
    from: { learned: 1, rules: 2 },
    label: "tracknet · learned on 1/3",
    title:
      "Ball events from tracknet. Learned contacts and bounces on 1 of 3 Play Segments, and the older rules on the rest",
  },
])("says which Play Segments have learned events: $label", ({ from, label, title }) => {
  const { container } = renderTimeline(undefined, {
    ballEvents: [
      {
        kind: "contact",
        frame: 800,
        x: 0.5,
        y: 0.5,
        confidence: 0.9,
        hitter_id: null,
        hitter_confidence: 0,
      },
    ],
    ballEventsModel: "tracknet",
    ballEventsFrom: from,
  });

  const shown = container.querySelector<HTMLElement>(".ball-events-model")!;
  expect(shown.textContent).toBe(label);
  expect(shown.title).toBe(title);
});
