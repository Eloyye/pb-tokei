import { type RefObject, useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import {
  clampFrame,
  frameCount,
  frameToSeekTime,
  mediaTimeToFrame,
  timeToFrame,
} from "../lib/frames";
import type { Speed } from "../lib/keymap";
import { reportPlayhead } from "../lib/playhead";
import { useSettings } from "../lib/settings";
import { PlaybackCredit } from "./playbackCredit";

export interface PlayerState {
  /** The canonical playhead position. */
  frame: number;
  /** A temporary Monitor frame while dragging a Timeline edge. */
  previewFrame: number | null;
  totalFrames: number;
  playing: boolean;
  speed: Speed;
}

export interface PlayerControls {
  seek(frame: number): void;
  /** Shows a frame without moving the playhead. Pass null to return to it. */
  preview(frame: number | null): void;
  step(frames: number, pause: boolean): void;
  togglePlay(): void;
  /** Pauses if playing. */
  pause(): void;
  /** Plays from the current frame if paused. */
  play(): void;
  setSpeed(speed: Speed): void;
}

/**
 * Drives a `<video>` by frame number. Every seek goes to a frame's midpoint; while playing, the
 * frame on screen comes from `requestVideoFrameCallback`. When the server's frame count is known,
 * it caps the container duration so a longer audio track never produces frames past the video.
 * The video opens at `startFrame`.
 */
export function usePlayer(
  videoRef: RefObject<HTMLVideoElement | null>,
  knownFrames: number | null = null,
  onPlaybackFrame?: (frame: number, rate: number) => void,
  startFrame = 0,
): [PlayerState, PlayerControls] {
  const { audio } = useSettings();
  const [frame, setFrame] = useState(0);
  const [previewFrame, setPreviewFrame] = useState<number | null>(null);
  const [totalFrames, setTotalFrames] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeedState] = useState<Speed>(1);
  // The latest frame shown or asked for. Seeks start from it, so a held arrow key moves on
  // from the last step even while the browser is still seeking.
  const frameRef = useRef(0);
  const previewRef = useRef<number | null>(null);
  const totalRef = useRef(0);
  const knownFramesRef = useRef<number | null>(knownFrames);
  const startFrameRef = useRef(startFrame);
  const audioRef = useRef(audio);
  const playbackCreditRef = useRef<PlaybackCredit | null>(null);
  const reportPlaybackFrame = useEffectEvent((played: number, rate: number) => {
    onPlaybackFrame?.(played, rate);
  });

  // Kept: both Effects below depend on seek, and a new identity would re-attach the video's
  // listeners and run onLoadedMetadata's seek. The compiler doesn't guarantee stability.
  const seek = useCallback(
    (n: number) => {
      const video = videoRef.current;
      if (!video || totalRef.current === 0) return;
      const target = clampFrame(n, totalRef.current);
      frameRef.current = target;
      setFrame(target);
      if (previewRef.current === null) {
        playbackCreditRef.current?.seek(target);
        video.currentTime = frameToSeekTime(target);
      }
    },
    [videoRef],
  );

  const preview = (n: number | null) => {
    const video = videoRef.current;
    if (!video || totalRef.current === 0) return;
    const target = n === null ? null : clampFrame(n, totalRef.current);
    if (target === previewRef.current) return;
    previewRef.current = target;
    setPreviewFrame(target);
    if (!video.paused) video.pause();
    const shown = target ?? frameRef.current;
    playbackCreditRef.current?.seek(shown);
    video.currentTime = frameToSeekTime(shown);
  };

  const step = (frames: number, pause: boolean) => {
    const video = videoRef.current;
    if (!video) return;
    if (pause && !video.paused) video.pause();
    seek(frameRef.current + frames);
  };

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video || totalRef.current === 0 || previewRef.current !== null) return;
    if (!video.paused) {
      video.pause();
    } else if (frameRef.current < totalRef.current - 1) {
      // Rejected only when interrupted by a pause or a new source; the state follows events.
      video.play().catch(() => {});
    }
  };

  const pause = () => {
    const video = videoRef.current;
    if (video && !video.paused) video.pause();
  };

  const play = () => {
    const video = videoRef.current;
    if (!video || totalRef.current === 0 || !video.paused || previewRef.current !== null) return;
    if (frameRef.current < totalRef.current - 1) video.play().catch(() => {});
  };

  const setSpeed = (next: Speed) => {
    const video = videoRef.current;
    if (video) {
      video.defaultPlaybackRate = next;
      video.playbackRate = next;
    }
    setSpeedState(next);
  };

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const playbackCredit = new PlaybackCredit();
    playbackCreditRef.current = playbackCredit;

    const onLoadedMetadata = () => {
      video.volume = audioRef.current.volume;
      video.muted = audioRef.current.muted;
      const count = frameCount(video.duration);
      const cap = knownFramesRef.current;
      totalRef.current = cap !== null && cap > 0 ? Math.min(count, cap) : count;
      setTotalFrames(totalRef.current);
      seek(startFrameRef.current);
    };
    const onPlay = () => {
      setPlaying(true);
      if (!video.seeking) playbackCredit.play(timeToFrame(video.currentTime), video.playbackRate);
    };
    const onPause = () => {
      setPlaying(false);
      playbackCredit.pause();
      // Settle on the frame last shown, at its midpoint, so stepping on from here is exact.
      if (
        previewRef.current === null &&
        Math.abs(video.currentTime - frameToSeekTime(frameRef.current)) > 1e-6
      ) {
        seek(frameRef.current);
      }
    };

    let callbackId = 0;
    const onFrame = (_now: number, metadata: VideoFrameCallbackMetadata) => {
      callbackId = video.requestVideoFrameCallback(onFrame);
      if (previewRef.current !== null) return;
      const decoded = mediaTimeToFrame(metadata.mediaTime);
      const shown = clampFrame(decoded, totalRef.current);
      if (decoded === shown && totalRef.current > 0) {
        const rate = video.playbackRate;
        for (const played of playbackCredit.present(
          shown,
          video.paused ? null : rate,
          video.seeking,
        )) {
          reportPlaybackFrame(played, rate);
        }
      }
      if (!video.paused) {
        // A frame from before a seek must not pull the playhead back to where it was.
        if (video.seeking) return;
        frameRef.current = shown;
        setFrame(shown);
      } else if (
        !video.seeking &&
        frameRef.current === totalRef.current - 1 &&
        shown < frameRef.current
      ) {
        // The duration counted from the container (often set by a longer audio track) ran
        // past the last video frame; the one on screen after seeking to the end is the last.
        totalRef.current = shown + 1;
        setTotalFrames(shown + 1);
        frameRef.current = shown;
        setFrame(shown);
      }
      // Otherwise, when paused, the frame is whatever was last asked for: a callback from an
      // earlier seek must not move it back.
    };
    callbackId = video.requestVideoFrameCallback(onFrame);

    if (video.readyState >= HTMLMediaElement.HAVE_METADATA) onLoadedMetadata();
    video.addEventListener("loadedmetadata", onLoadedMetadata);
    video.addEventListener("play", onPlay);
    video.addEventListener("pause", onPause);
    return () => {
      playbackCreditRef.current = null;
      video.cancelVideoFrameCallback(callbackId);
      video.removeEventListener("loadedmetadata", onLoadedMetadata);
      video.removeEventListener("play", onPlay);
      video.removeEventListener("pause", onPause);
    };
  }, [videoRef, seek]);

  useEffect(() => {
    audioRef.current = audio;
    const video = videoRef.current;
    if (!video) return;
    video.volume = audio.volume;
    video.muted = audio.muted;
  }, [audio, videoRef]);

  useEffect(() => {
    knownFramesRef.current = knownFrames;
    if (knownFrames !== null && knownFrames > 0 && totalRef.current > knownFrames) {
      totalRef.current = knownFrames;
      setTotalFrames(knownFrames);
      if (frameRef.current >= knownFrames) seek(knownFrames - 1);
    }
  }, [knownFrames, seek]);

  useEffect(() => {
    reportPlayhead(totalFrames > 0 ? frame : null);
    return () => reportPlayhead(null);
  }, [frame, totalFrames]);

  return [
    { frame, previewFrame, totalFrames, playing, speed },
    { seek, preview, step, togglePlay, pause, play, setSpeed },
  ];
}
