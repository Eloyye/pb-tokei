// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { frameToSeekTime } from "../lib/frames";
import { currentPlayhead } from "../lib/playhead";
import { DEFAULT_AUDIO, SETTINGS_KEY, setMuted, setVolume } from "../lib/settings";
import { usePlayer } from "./usePlayer";

/** Just enough of a `<video>` for `usePlayer`: seeks and frame callbacks are driven by the test. */
class FakeVideo extends EventTarget {
  currentTime = 0;
  duration = 10; // 600 frames
  paused = true;
  seeking = false;
  readyState = 0;
  playbackRate = 1;
  defaultPlaybackRate = 1;
  volume = 1;
  muted = false;
  private frameCallback: VideoFrameRequestCallback | null = null;

  play = vi.fn<() => Promise<void>>(async () => {
    this.paused = false;
    this.dispatchEvent(new Event("play"));
  });

  pause = vi.fn<() => void>(() => {
    this.paused = true;
    this.dispatchEvent(new Event("pause"));
  });

  requestVideoFrameCallback(callback: VideoFrameRequestCallback): number {
    this.frameCallback = callback;
    return 1;
  }

  cancelVideoFrameCallback(): void {
    this.frameCallback = null;
  }

  /** The browser puts `frame` on screen. */
  present(frame: number): void {
    const callback = this.frameCallback;
    act(() => callback?.(0, { mediaTime: frame / 60 } as VideoFrameCallbackMetadata));
  }

  loadMetadata(): void {
    this.readyState = 1;
    act(() => {
      this.dispatchEvent(new Event("loadedmetadata"));
    });
  }
}

let video: FakeVideo;

function renderPlayer(
  knownFrames: number | null = null,
  onPlaybackFrame?: (frame: number, rate: number) => void,
  startFrame?: number,
) {
  const ref = { current: video as unknown as HTMLVideoElement };
  const { result, unmount } = renderHook(() =>
    usePlayer(ref, knownFrames, onPlaybackFrame, startFrame),
  );
  video.loadMetadata();
  return {
    state: () => result.current[0],
    controls: () => result.current[1],
    unmount,
  };
}

beforeEach(() => {
  video = new FakeVideo();
  setVolume(DEFAULT_AUDIO.volume);
  setMuted(DEFAULT_AUDIO.muted);
  localStorage.clear();
});

afterEach(() => {
  setVolume(DEFAULT_AUDIO.volume);
  setMuted(DEFAULT_AUDIO.muted);
  localStorage.clear();
});

describe("usePlayer", () => {
  it("opens paused on frame 0 once the duration is known", () => {
    const player = renderPlayer();

    expect(player.state()).toEqual({
      frame: 0,
      previewFrame: null,
      totalFrames: 600,
      playing: false,
      speed: 1,
    });
    expect(video.currentTime).toBe(frameToSeekTime(0));
  });

  it("opens at the start frame it is given, kept inside the video", () => {
    const player = renderPlayer(null, undefined, 250);
    expect(player.state().frame).toBe(250);
    expect(video.currentTime).toBe(frameToSeekTime(250));

    video = new FakeVideo();
    expect(renderPlayer(null, undefined, 5000).state().frame).toBe(599);
  });

  it("reports the playhead while its video is loaded", () => {
    const player = renderPlayer();
    act(() => player.controls().seek(120));
    expect(currentPlayhead()).toBe(120);
    player.unmount();
    expect(currentPlayhead()).toBeNull();
  });

  it("adds up quick steps before any seek has finished", () => {
    const player = renderPlayer();

    act(() => {
      player.controls().step(1, true);
      player.controls().step(1, true);
    });

    expect(player.state().frame).toBe(2);
    expect(video.currentTime).toBe(frameToSeekTime(2));
  });

  it("keeps the frame asked for when a stale callback arrives while paused", () => {
    const player = renderPlayer();
    act(() => player.controls().seek(10));

    video.present(9);

    expect(player.state().frame).toBe(10);
  });

  it("follows the frame on screen while playing, and settles on it when paused", () => {
    const player = renderPlayer();
    act(() => player.controls().togglePlay());
    video.currentTime = 0.7123; // somewhere inside frame 42

    video.present(42);
    expect(player.state()).toMatchObject({ frame: 42, playing: true });

    act(() => player.controls().togglePlay());
    expect(player.state()).toMatchObject({ frame: 42, playing: false });
    expect(video.currentTime).toBe(frameToSeekTime(42));
  });

  it("reports decoded playback frames without crediting a seek or a skipped frame", () => {
    const played = vi.fn<(frame: number, rate: number) => void>();
    const { controls } = renderPlayer(null, played);
    act(() => {
      controls().setSpeed(0.5);
      controls().play();
      controls().seek(12);
    });
    video.seeking = true;
    video.present(11);
    video.seeking = false;
    video.present(12);
    expect(played).not.toHaveBeenCalled();

    video.present(13);
    video.present(15);
    act(() => controls().seek(20));
    video.present(20);
    video.present(22);
    expect(played.mock.calls).toEqual([
      [12, 0.5],
      [13, 0.5],
      [15, 0.5],
      [22, 0.5],
    ]);
  });

  it("credits an already displayed starting frame when playback presents its successor", () => {
    const played = vi.fn<(frame: number, rate: number) => void>();
    const { controls } = renderPlayer(null, played);
    act(() => {
      controls().setSpeed(0.5);
      controls().seek(12);
    });
    video.present(12);
    act(() => controls().play());
    expect(played).not.toHaveBeenCalled();

    video.present(13);
    expect(played.mock.calls).toEqual([
      [12, 0.5],
      [13, 0.5],
    ]);
  });

  it("discards pending credit when playback pauses before the successor", () => {
    const played = vi.fn<(frame: number, rate: number) => void>();
    const { controls } = renderPlayer(null, played);
    act(() => {
      controls().setSpeed(0.5);
      controls().play();
      controls().seek(12);
    });
    video.present(12);
    act(() => controls().pause());
    video.present(11);
    expect(played).not.toHaveBeenCalled();

    act(() => controls().play());
    video.present(13);
    expect(played.mock.calls).toEqual([[13, 0.5]]);
  });

  it("credits only the new frame when the speed changes before its presentation", () => {
    const played = vi.fn<(frame: number, rate: number) => void>();
    const { controls } = renderPlayer(null, played);
    act(() => {
      controls().play();
      controls().seek(12);
    });
    video.present(12);
    act(() => controls().setSpeed(0.5));

    video.present(13);
    expect(played.mock.calls).toEqual([[13, 0.5]]);
  });

  it("steps from the frame on screen, pausing first", () => {
    const player = renderPlayer();
    act(() => player.controls().togglePlay());
    video.present(42);

    act(() => player.controls().step(-1, true));

    expect(video.pause).toHaveBeenCalled();
    expect(player.state()).toMatchObject({ frame: 41, playing: false });
    expect(video.currentTime).toBe(frameToSeekTime(41));
  });

  it("pauses for an edge preview and restores the playhead frame when it ends", () => {
    const player = renderPlayer();
    act(() => player.controls().play());
    video.present(42);

    act(() => player.controls().preview(72));
    video.present(72);

    expect(video.pause).toHaveBeenCalledOnce();
    expect(player.state()).toMatchObject({ frame: 42, previewFrame: 72, playing: false });
    expect(video.currentTime).toBe(frameToSeekTime(72));

    act(() => player.controls().preview(null));
    expect(player.state()).toMatchObject({ frame: 42, previewFrame: null, playing: false });
    expect(video.currentTime).toBe(frameToSeekTime(42));
  });

  it("keeps the preview visible through a seek and follows playback after the preview clears", () => {
    const player = renderPlayer();
    act(() => player.controls().preview(72));
    act(() => {
      player.controls().seek(25);
      player.controls().play();
      player.controls().togglePlay();
    });
    expect(video.play).not.toHaveBeenCalled();
    expect(video.currentTime).toBe(frameToSeekTime(72));
    expect(player.state()).toMatchObject({ frame: 25, previewFrame: 72, playing: false });

    act(() => player.controls().preview(null));
    expect(video.currentTime).toBe(frameToSeekTime(25));
    act(() => player.controls().play());
    video.present(26);
    expect(player.state()).toMatchObject({ frame: 26, previewFrame: null, playing: true });
  });

  it("clamps steps to the first and last frame", () => {
    const player = renderPlayer();

    act(() => player.controls().step(-5, true));
    expect(player.state().frame).toBe(0);

    act(() => player.controls().seek(10_000));
    expect(player.state().frame).toBe(599);
  });

  it("takes the frame on screen as the last when the video ends before its duration", () => {
    const player = renderPlayer();
    act(() => player.controls().seek(599));

    video.present(598);

    expect(player.state()).toMatchObject({ frame: 598, totalFrames: 599 });
  });

  it("doesn't shorten the video on a callback from a seek still in progress", () => {
    const player = renderPlayer();
    act(() => player.controls().seek(599));
    video.seeking = true;

    video.present(598);

    expect(player.state()).toMatchObject({ frame: 599, totalFrames: 600 });
  });

  it("doesn't play from the last frame", () => {
    const player = renderPlayer();
    act(() => player.controls().seek(599));

    act(() => player.controls().togglePlay());

    expect(video.play).not.toHaveBeenCalled();
    expect(player.state().playing).toBe(false);
  });

  it("caps container duration to the server's known frame count", () => {
    const player = renderPlayer(598);

    expect(player.state().totalFrames).toBe(598);
    act(() => player.controls().seek(10_000));
    expect(player.state().frame).toBe(597);
  });

  it("sets the playback rate", () => {
    const player = renderPlayer();

    act(() => player.controls().setSpeed(0.25));

    expect(player.state().speed).toBe(0.25);
    expect(video.playbackRate).toBe(0.25);
  });

  it("applies stored audio settings and live updates to the video element", () => {
    const stored = JSON.stringify({
      version: 1,
      audio: { volume: 0.35, muted: true },
    });
    localStorage.setItem(SETTINGS_KEY, stored);
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: SETTINGS_KEY,
        newValue: stored,
        storageArea: localStorage,
      }),
    );

    renderPlayer();
    expect(video.volume).toBe(0.35);
    expect(video.muted).toBe(true);

    act(() => setVolume(0.75));
    expect(video.volume).toBe(0.75);
    expect(video.muted).toBe(false);

    act(() => setMuted(true));
    expect(video.muted).toBe(true);

    // Re-applies stored audio on loadedmetadata even if the media element resets.
    video.volume = 1;
    video.muted = false;
    act(() => {
      video.dispatchEvent(new Event("loadedmetadata"));
    });
    expect(video.volume).toBe(0.75);
    expect(video.muted).toBe(true);
  });
});

it("reuses the playback controls when only the current frame changes", () => {
  const { controls, state } = renderPlayer();
  const initial = controls();
  act(() => initial.seek(12));
  expect(state().frame).toBe(12);
  expect(controls()).toBe(initial);
});
