// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MatchDetail } from "../api/client";
import { SPEEDS } from "../lib/keymap";
import { DEFAULT_AUDIO, SETTINGS_KEY, setMuted, setVolume } from "../lib/settings";
import type { PlayerControls, PlayerState } from "../player/usePlayer";
import { type AnnotateTransport, Monitor } from "./Monitor";

const MATCH = {
  id: "match-1",
  slug: "test-match",
} as unknown as MatchDetail;

function makeState(overrides: Partial<PlayerState> = {}): PlayerState {
  return {
    frame: 0,
    previewFrame: null,
    totalFrames: 600,
    playing: false,
    speed: 1,
    ...overrides,
  };
}

function makeControls(): PlayerControls {
  return {
    seek: vi.fn<PlayerControls["seek"]>(),
    preview: vi.fn<PlayerControls["preview"]>(),
    step: vi.fn<PlayerControls["step"]>(),
    togglePlay: vi.fn<PlayerControls["togglePlay"]>(),
    pause: vi.fn<PlayerControls["pause"]>(),
    play: vi.fn<PlayerControls["play"]>(),
    setSpeed: vi.fn<PlayerControls["setSpeed"]>(),
  };
}

function makeAnnotate(): AnnotateTransport {
  return {
    onRallyStart: vi.fn<AnnotateTransport["onRallyStart"]>(),
    onRallyEnd: vi.fn<AnnotateTransport["onRallyEnd"]>(),
    onAddShot: vi.fn<AnnotateTransport["onAddShot"]>(),
    onRally: vi.fn<AnnotateTransport["onRally"]>(),
    onShot: vi.fn<AnnotateTransport["onShot"]>(),
    rallyRange: null,
  };
}

beforeEach(() => {
  setVolume(DEFAULT_AUDIO.volume);
  setMuted(DEFAULT_AUDIO.muted);
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  setVolume(DEFAULT_AUDIO.volume);
  setMuted(DEFAULT_AUDIO.muted);
  localStorage.clear();
});

function renderPlayback(speed: PlayerState["speed"] = 1, annotate?: AnnotateTransport) {
  const controls = makeControls();
  render(
    <Monitor
      match={MATCH}
      src="/video.mp4"
      title="Monitor"
      videoRef={createRef()}
      state={makeState({ speed })}
      controls={controls}
      gotoOpen={false}
      onCloseGoto={vi.fn<() => void>()}
      focused={false}
      cameraView={null}
      annotate={annotate}
    />,
  );

  return controls;
}

describe("Monitor PlaybackGroup", () => {
  it.each([
    { label: "standard (Calibrate/Review)", annotate: undefined },
    { label: "Annotate", annotate: makeAnnotate() },
  ])(
    "renders a speed stepper, mute toggle, and volume slider in $label transport",
    ({ annotate }) => {
      const controls = renderPlayback(0.5, annotate);
      const rate = screen.getByRole("slider", { name: "Playback speed" }) as HTMLInputElement;
      expect(rate.getAttribute("aria-valuetext")).toBe("0.5×");
      expect(rate.closest(".transport")?.firstElementChild).toBe(rate.closest(".playback-group"));
      fireEvent.click(screen.getByRole("button", { name: "Faster" }));
      expect(controls.setSpeed).toHaveBeenCalledWith(1);
      fireEvent.click(screen.getByRole("button", { name: "Slower" }));
      expect(controls.setSpeed).toHaveBeenCalledWith(0.25);
      SPEEDS.forEach((speed, index) => {
        if (speed === 0.5) return;
        fireEvent.change(rate, { target: { value: String(index) } });
        expect(controls.setSpeed).toHaveBeenLastCalledWith(speed);
      });

      const muteButton = screen.getByRole("button", { name: "Mute" });
      expect(muteButton.getAttribute("aria-pressed")).toBe("false");
      expect(muteButton.getAttribute("title")).toBe("Mute");

      const slider = screen.getByRole("slider", { name: "Volume" }) as HTMLInputElement;
      expect(slider.value).toBe("1");
      expect(slider.getAttribute("aria-valuetext")).toBe("100%");
    },
  );

  it("keeps volume available while moving from the speaker to the slider", () => {
    renderPlayback();
    const muteButton = screen.getByRole("button", { name: "Mute" });
    const slider = screen.getByRole("slider", { name: "Volume" });
    const level = slider.parentElement!;
    expect(level.hasAttribute("inert")).toBe(true);
    vi.useFakeTimers();
    try {
      fireEvent.pointerOver(muteButton, { pointerType: "mouse" });
      expect(level.hasAttribute("inert")).toBe(false);
      fireEvent.pointerOut(muteButton, { pointerType: "mouse" });
      act(() => vi.advanceTimersByTime(400));
      expect(level.hasAttribute("inert")).toBe(false);
      fireEvent.pointerOver(slider, { pointerType: "mouse" });
      act(() => vi.advanceTimersByTime(600));
      expect(level.hasAttribute("inert")).toBe(false);
      fireEvent.pointerOut(slider, { pointerType: "mouse" });
      act(() => vi.advanceTimersByTime(600));
      expect(level.hasAttribute("inert")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([SPEEDS[0], SPEEDS[SPEEDS.length - 1]])("disables only the step beyond %s×", (speed) => {
    renderPlayback(speed);
    expect(screen.getByRole("button", { name: "Slower" }).hasAttribute("disabled")).toBe(
      speed === SPEEDS[0],
    );
    expect(screen.getByRole("button", { name: "Faster" }).hasAttribute("disabled")).toBe(
      speed === SPEEDS.at(-1),
    );
  });

  it("reserves native control keys while passing workspace shortcuts through", () => {
    renderPlayback();
    const keydown = vi.fn<(event: KeyboardEvent) => void>();
    window.addEventListener("keydown", keydown);
    try {
      const mute = screen.getByRole("button", { name: "Mute" });
      fireEvent.pointerOver(mute);
      for (const slider of screen.getAllByRole("slider")) {
        for (const key of ["ArrowLeft", "Home", "PageUp"]) fireEvent.keyDown(slider, { key });
      }
      for (const name of ["Slower", "Faster", "Mute"]) {
        const button = screen.getByRole("button", { name });
        for (const key of [" ", "Enter"]) fireEvent.keyDown(button, { key });
      }
      expect(keydown).not.toHaveBeenCalled();
      fireEvent.keyDown(mute, { key: "ArrowLeft" });
      fireEvent.keyDown(screen.getByRole("slider", { name: "Volume" }), { key: "m" });
      expect(keydown).toHaveBeenCalledTimes(2);
    } finally {
      window.removeEventListener("keydown", keydown);
    }
  });

  it("returns focus on Escape and dismisses a touch disclosure on outside taps", () => {
    renderPlayback();
    const speaker = screen.getByRole("button", { name: "Mute" });
    const slider = screen.getByRole("slider", { name: "Volume" });
    fireEvent.pointerOver(speaker);
    act(() => slider.focus());
    fireEvent.keyDown(slider, { key: "Escape" });
    expect(document.activeElement).toBe(speaker);
    expect(slider.parentElement?.hasAttribute("inert")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Adjust volume" }));
    expect(slider.parentElement?.hasAttribute("inert")).toBe(false);
    fireEvent.pointerDown(document.body, { pointerType: "touch" });
    expect(slider.parentElement?.hasAttribute("inert")).toBe(true);
  });

  it("updates and persists volume and mute state from the transport controls", () => {
    renderPlayback();
    fireEvent.pointerOver(screen.getByRole("button", { name: "Mute" }));
    const slider = screen.getByRole("slider", { name: "Volume" }) as HTMLInputElement;
    fireEvent.change(slider, { target: { value: "0.4" } });
    expect(slider.value).toBe("0.4");
    expect(slider.getAttribute("aria-valuetext")).toBe("40%");
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}").audio).toEqual({
      volume: 0.4,
      muted: false,
    });

    fireEvent.click(screen.getByRole("button", { name: "Mute" }));
    const unmuteButton = screen.getByRole("button", { name: "Unmute" });
    expect(unmuteButton.getAttribute("aria-pressed")).toBe("true");
    expect(slider.value).toBe("0");
    expect(slider.getAttribute("aria-valuetext")).toBe("Muted");
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}").audio).toEqual({
      volume: 0.4,
      muted: true,
    });

    expect(slider.parentElement?.hasAttribute("inert")).toBe(true);
    fireEvent.click(unmuteButton);
    expect(slider.value).toBe("0.4");
    expect(slider.parentElement?.hasAttribute("inert")).toBe(false);
    fireEvent.change(slider, { target: { value: "0.75" } });
    expect(screen.getByRole("button", { name: "Mute" }).getAttribute("aria-pressed")).toBe("false");
    expect(slider.getAttribute("aria-valuetext")).toBe("75%");
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}").audio).toEqual({
      volume: 0.75,
      muted: false,
    });

    // Dragging volume to 0 shows Unmute, and clicking Unmute restores volume to 1.
    fireEvent.change(slider, { target: { value: "0" } });
    const unmuteAtZero = screen.getByRole("button", { name: "Unmute" });
    expect(unmuteAtZero.getAttribute("aria-pressed")).toBe("true");
    expect(slider.getAttribute("aria-valuetext")).toBe("Muted");
    fireEvent.click(unmuteAtZero);
    expect(screen.getByRole("button", { name: "Mute" }).getAttribute("aria-pressed")).toBe("false");
    expect(slider.value).toBe("1");
    expect(slider.getAttribute("aria-valuetext")).toBe("100%");
  });

  it("disables playback controls when no video source is available", () => {
    const queryClient = new QueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <Monitor
          match={MATCH}
          src={null}
          title="Monitor"
          videoRef={createRef()}
          state={makeState()}
          controls={makeControls()}
          gotoOpen={false}
          onCloseGoto={vi.fn<() => void>()}
          focused={false}
          cameraView={null}
        />
      </QueryClientProvider>,
    );

    const rate = screen.getByRole("slider", { name: "Playback speed" }) as HTMLInputElement;
    expect(rate.disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Mute" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("slider", { name: "Volume" }) as HTMLInputElement).disabled).toBe(
      true,
    );
  });
});
