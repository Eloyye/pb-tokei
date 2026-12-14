// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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

describe("Monitor PlaybackGroup", () => {
  it.each([
    { label: "standard (Calibrate/Review)", annotate: undefined },
    { label: "Annotate", annotate: makeAnnotate() },
  ])("renders a speed menu, mute toggle, and volume slider in $label transport", ({ annotate }) => {
    const controls = makeControls();
    render(
      <Monitor
        match={MATCH}
        src="/video.mp4"
        title="Monitor"
        videoRef={createRef()}
        state={makeState({ speed: 0.5 })}
        controls={controls}
        gotoOpen={false}
        onCloseGoto={vi.fn<() => void>()}
        focused={false}
        cameraView={null}
        annotate={annotate}
      />,
    );

    const menu = screen.getByRole("combobox", { name: "Playback speed" }) as HTMLSelectElement;
    expect(menu.value).toBe("0.5");
    expect(Array.from(menu.options, (option) => option.text)).toEqual(
      SPEEDS.map((speed) => `${speed}×`),
    );

    menu.focus();
    fireEvent.change(menu, { target: { value: "2" } });
    expect(document.activeElement).toBe(menu);

    fireEvent.pointerDown(menu);
    fireEvent.change(menu, { target: { value: "0.25" } });
    expect(document.activeElement).not.toBe(menu);
    expect(controls.setSpeed).toHaveBeenCalledWith(0.25);

    const muteButton = screen.getByRole("button", { name: "Mute" });
    expect(muteButton.getAttribute("aria-pressed")).toBe("false");
    expect(muteButton.getAttribute("title")).toBe("Mute");

    const slider = screen.getByRole("slider", { name: "Volume" }) as HTMLInputElement;
    expect(slider.value).toBe("1");
    expect(slider.getAttribute("aria-valuetext")).toBe("100%");
  });

  it("updates and persists volume and mute state from the transport controls", () => {
    render(
      <Monitor
        match={MATCH}
        src="/video.mp4"
        title="Monitor"
        videoRef={createRef()}
        state={makeState()}
        controls={makeControls()}
        gotoOpen={false}
        onCloseGoto={vi.fn<() => void>()}
        focused={false}
        cameraView={null}
      />,
    );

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

    // Moving the slider above 0 unmutes and persists.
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

    const menu = screen.getByRole("combobox", { name: "Playback speed" }) as HTMLSelectElement;
    expect(menu.disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Mute" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("slider", { name: "Volume" }) as HTMLInputElement).disabled).toBe(
      true,
    );
  });
});
