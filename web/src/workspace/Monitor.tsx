import {
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import type { CameraView, MatchDetail } from "../api/client";
import { formatTimecode } from "../lib/frames";
import { parseGoto } from "../lib/goto";
import { changeSpeed, SPEEDS } from "../lib/keymap";
import { VIEW_LABELS } from "../lib/segments";
import { isEffectivelyMuted, setVolume, toggleMuted, useSettings } from "../lib/settings";
import type { PlayerControls, PlayerState } from "../player/usePlayer";
import { Icon } from "./icons";
import { FetchPanel } from "./FetchPanel";
import { Panel, PanelTitle } from "./Panel";

function cameraTag(view: CameraView | "none"): string {
  return view === "none" ? "NOT A PLAY SEGMENT" : VIEW_LABELS[view].toUpperCase();
}

/**
 * The Program Monitor: the Match's 60 fps video with the frame number and timecode over it, and
 * the transport under it. A Match without playable video shows the command that fixes it.
 */
export function Monitor({
  match,
  src,
  title,
  videoRef,
  state,
  controls,
  gotoOpen,
  onCloseGoto,
  focused,
  cameraView,
  overlay,
  headerTools,
  annotate,
  compact = false,
  swapButton,
}: {
  match: MatchDetail;
  src: string | null;
  title: string;
  videoRef: RefObject<HTMLVideoElement | null>;
  state: PlayerState;
  controls: PlayerControls;
  gotoOpen: boolean;
  onCloseGoto: () => void;
  focused: boolean;
  /** The Camera View of the Play Segment on screen, "none" outside one, null until known. */
  cameraView: CameraView | "none" | null;
  /** A layer over the picture, such as Calibrate's Landmarks; it takes clicks on the video. */
  overlay?: ReactNode;
  /** Extra controls in the Monitor header (e.g. Annotate's Player overlay toggle & swaps). */
  headerTools?: ReactNode;
  /** Annotate's Rally and Shot transport (docs/annotation-ui.md, "Monitor"). */
  annotate?: AnnotateTransport;
  /** The smaller slot above the Inspector. */
  compact?: boolean;
  swapButton?: ReactNode;
}) {
  const lastFrame = Math.max(0, state.totalFrames - 1);
  const shownFrame = state.previewFrame ?? state.frame;
  return (
    <Panel
      id="monitor"
      focused={focused}
      className={compact ? "area-side" : "area-main"}
      tabs={<PanelTitle>{title}</PanelTitle>}
      tools={
        <>
          {headerTools}
          {src && (
            <span className="monitor-readout mono">
              {compact
                ? formatTimecode(shownFrame)
                : `${shownFrame.toLocaleString("en-US")} / ${lastFrame.toLocaleString("en-US")}`}
            </span>
          )}
          {swapButton}
        </>
      }
    >
      <div className="viewer">
        {src ? (
          <>
            <video
              ref={videoRef}
              src={src}
              preload="auto"
              playsInline
              onClick={controls.togglePlay}
            />
            {state.previewFrame === null && overlay}
            {cameraView && (
              <div className={`overlay overlay-camera ${cameraView === "none" ? "off" : ""}`}>
                {cameraTag(cameraView)}
              </div>
            )}
            <div className="overlay overlay-frame">
              <span className="frame">
                <small>FRAME</small>
                {shownFrame.toLocaleString("en-US")}
              </span>
              {!compact && <span className="timecode">{formatTimecode(shownFrame)}</span>}
            </div>
            <div className="overlay overlay-right">
              <div className={`speed ${state.speed < 1 ? "slow" : ""}`}>{state.speed}×</div>
              {annotate?.rallyRange && <div className="rally-range">{annotate.rallyRange}</div>}
              <div className={state.playing ? "playing" : ""}>
                {state.playing ? "Playing" : "Paused"}
              </div>
            </div>
            {gotoOpen && (
              <GotoBox
                onGo={(frame) => {
                  controls.seek(frame);
                  onCloseGoto();
                }}
                onClose={onCloseGoto}
              />
            )}
          </>
        ) : (
          <FetchPanel match={match} />
        )}
      </div>
      <Transport state={state} controls={controls} disabled={!src} annotate={annotate} />
    </Panel>
  );
}

export interface AnnotateTransport {
  onRallyStart: () => void;
  onRallyEnd: () => void;
  onAddShot: () => void;
  onRally: (direction: 1 | -1) => void;
  onShot: (direction: 1 | -1) => void;
  /** The selected Rally's frames, shown bottom-right; null without one. */
  rallyRange: string | null;
}

function Transport({
  state,
  controls,
  disabled,
  annotate,
}: {
  state: PlayerState;
  controls: PlayerControls;
  disabled: boolean;
  annotate?: AnnotateTransport;
}) {
  if (annotate) {
    return (
      <div className="transport">
        <PlaybackGroup state={state} controls={controls} disabled={disabled} />
        <div className="transport-group transport-controls">
          <TransportButton
            icon="prevRally"
            label="Previous Rally (PgUp)"
            disabled={disabled}
            onClick={() => annotate.onRally(-1)}
          />
          <TransportButton
            icon="prevShot"
            label="Previous Shot (↑)"
            disabled={disabled}
            onClick={() => annotate.onShot(-1)}
          />
          <TransportButton
            icon="stepBack"
            label="Back one frame (←)"
            disabled={disabled}
            onClick={() => controls.step(-1, true)}
          />
          <button
            type="button"
            className="icon-button play"
            disabled={disabled}
            onClick={controls.togglePlay}
            title="Play / pause (Space): pauses at the Rally's end"
            aria-label={state.playing ? "Pause" : "Play"}
          >
            <Icon name={state.playing ? "pause" : "play"} />
          </button>
          <TransportButton
            icon="stepForward"
            label="Forward one frame (→)"
            disabled={disabled}
            onClick={() => controls.step(1, true)}
          />
          <TransportButton
            icon="nextShot"
            label="Next Shot (↓)"
            disabled={disabled}
            onClick={() => annotate.onShot(1)}
          />
          <TransportButton
            icon="nextRally"
            label="Next Rally (PgDn)"
            disabled={disabled}
            onClick={() => annotate.onRally(1)}
          />
        </div>
        <div className="transport-group end rally-actions">
          <TransportButton
            icon="markIn"
            label="Rally start at playhead (⇧I)"
            disabled={disabled}
            onClick={annotate.onRallyStart}
          />
          <TransportButton
            icon="markOut"
            label="Rally end at playhead (⇧O)"
            disabled={disabled}
            onClick={annotate.onRallyEnd}
          />
          <button
            type="button"
            className="icon-button mono"
            disabled={disabled}
            title="Add a Shot at the playhead (M)"
            onClick={annotate.onAddShot}
          >
            + Shot
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="transport">
      <PlaybackGroup state={state} controls={controls} disabled={disabled} />
      <div className="transport-group transport-controls">
        <TransportButton
          icon="secondBack"
          label="Back 1 second (Shift+←)"
          disabled={disabled}
          onClick={() => controls.step(-60, false)}
        />
        <TransportButton
          icon="stepBack"
          label="Back one frame (←)"
          disabled={disabled}
          onClick={() => controls.step(-1, true)}
        />
        <button
          type="button"
          className="icon-button play"
          disabled={disabled}
          onClick={controls.togglePlay}
          title="Play / pause (Space)"
          aria-label={state.playing ? "Pause" : "Play"}
        >
          <Icon name={state.playing ? "pause" : "play"} />
        </button>
        <TransportButton
          icon="stepForward"
          label="Forward one frame (→)"
          disabled={disabled}
          onClick={() => controls.step(1, true)}
        />
        <TransportButton
          icon="secondForward"
          label="Forward 1 second (Shift+→)"
          disabled={disabled}
          onClick={() => controls.step(60, false)}
        />
      </div>
      <div className="transport-group end">
        <span className="hint">
          <kbd>/</kbd> go to
        </span>
      </div>
    </div>
  );
}

// Let native controls handle their keys before workspace playback shortcuts.
function playbackKey(event: KeyboardEvent<HTMLInputElement | HTMLButtonElement>) {
  if (
    event.currentTarget instanceof HTMLInputElement
      ? [
          "ArrowLeft",
          "ArrowRight",
          "ArrowUp",
          "ArrowDown",
          "PageUp",
          "PageDown",
          "Home",
          "End",
        ].includes(event.key)
      : event.key === " " || event.key === "Enter"
  )
    event.stopPropagation();
}

const playbackButton = {
  onKeyDown: playbackKey,
  // Mouse users should retain workspace shortcuts after a click.
  onMouseDown: (event: MouseEvent<HTMLButtonElement>) => event.preventDefault(),
};

function PlaybackGroup({
  state,
  controls,
  disabled,
}: {
  state: PlayerState;
  controls: PlayerControls;
  disabled: boolean;
}) {
  const index = SPEEDS.indexOf(state.speed);
  function stepButton(direction: -1 | 1) {
    const next = changeSpeed(state.speed, direction);
    const label = direction < 0 ? "Slower" : "Faster";
    return (
      <button
        type="button"
        className="icon-button speed-step"
        {...playbackButton}
        aria-label={label}
        title={label}
        disabled={disabled || next === state.speed}
        onClick={() => controls.setSpeed(next)}
      >
        <svg
          viewBox="0 0 16 16"
          aria-hidden="true"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        >
          <path d={direction < 0 ? "M3 8H13" : "M3 8H13 M8 3V13"} />
        </svg>
      </button>
    );
  }

  return (
    <div className="transport-group playback-group">
      <div className="speed-stepper">
        {stepButton(-1)}
        <label className="speed-scale mono">
          {state.speed}×
          <span className="speed-marks" aria-hidden="true">
            {SPEEDS.map((speed) => (
              <i key={speed} className={speed === state.speed ? "current" : undefined} />
            ))}
          </span>
          <input
            type="range"
            min={0}
            max={SPEEDS.length - 1}
            value={index}
            disabled={disabled}
            aria-label="Playback speed"
            onKeyDown={playbackKey}
            aria-valuetext={state.speed + "×"}
            onPointerUp={(event) => event.currentTarget.blur()}
            onChange={(event) => {
              const speed = SPEEDS[event.currentTarget.valueAsNumber];
              if (speed !== undefined) controls.setSpeed(speed);
            }}
          />
        </label>
        {stepButton(1)}
      </div>
      <VolumeControl disabled={disabled} />
    </div>
  );
}

const VOLUME_CLOSE_DELAY_MS = 550;

function VolumeControl({ disabled }: { disabled: boolean }) {
  const { audio } = useSettings();
  const effectiveMuted = isEffectivelyMuted(audio);
  const muteLabel = effectiveMuted ? "Unmute" : "Mute";
  const [open, setOpen] = useState(false);
  const group = useRef<HTMLDivElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const dragging = useRef(false);
  const speaker = useRef<HTMLButtonElement>(null);
  const visible = open && !audio.muted && !disabled;

  function audioKey(event: KeyboardEvent<HTMLInputElement | HTMLButtonElement>) {
    if (event.key === "Escape" && visible) {
      event.stopPropagation();
      speaker.current?.focus();
      setOpen(false);
    } else playbackKey(event);
  }

  function reveal() {
    window.clearTimeout(timer.current);
    setOpen(true);
  }
  function scheduleClose() {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      if (!dragging.current && !group.current?.matches(":hover, :focus-within")) setOpen(false);
    }, VOLUME_CLOSE_DELAY_MS);
  }
  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    if (!visible) return;
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !group.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [visible]);

  return (
    <div
      className="volume-control"
      ref={group}
      onPointerEnter={(event) => {
        if (event.pointerType !== "touch") reveal();
      }}
      onPointerLeave={(event) => {
        if (event.pointerType !== "touch") scheduleClose();
      }}
      onFocus={(event) => {
        if (event.target.matches(":focus-visible")) reveal();
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) scheduleClose();
      }}
    >
      <button
        type="button"
        ref={speaker}
        className="icon-button speaker"
        onMouseDown={playbackButton.onMouseDown}
        onKeyDown={audioKey}
        disabled={disabled}
        aria-pressed={effectiveMuted}
        aria-label={muteLabel}
        title={muteLabel}
        onClick={() => {
          toggleMuted();
          setOpen(effectiveMuted);
        }}
      >
        <Icon name={effectiveMuted ? "muted" : "volume"} />
      </button>
      <button
        type="button"
        className="icon-button volume-expand"
        onMouseDown={playbackButton.onMouseDown}
        onKeyDown={audioKey}
        aria-label="Adjust volume"
        aria-expanded={visible}
        disabled={disabled || audio.muted}
        onClick={() => setOpen(!open)}
      >
        ⌃
      </button>
      <div className="volume-level" inert={!visible}>
        <input
          type="range"
          className="volume-slider"
          onKeyDown={audioKey}
          min={0}
          max={1}
          step={0.01}
          value={audio.muted ? 0 : audio.volume}
          disabled={disabled}
          aria-label="Volume"
          aria-valuetext={effectiveMuted ? "Muted" : Math.round(audio.volume * 100) + "%"}
          onPointerDown={(event) => {
            dragging.current = true;
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onLostPointerCapture={(event) => {
            dragging.current = false;
            event.currentTarget.blur();
            if (event.pointerType !== "touch") scheduleClose();
          }}
          onChange={(event) => setVolume(event.currentTarget.valueAsNumber)}
        />
        <span className="mono">{Math.round(audio.volume * 100)}%</span>
      </div>
    </div>
  );
}

function TransportButton({
  icon,
  label,
  disabled,
  onClick,
}: {
  icon: Parameters<typeof Icon>[0]["name"];
  label: string;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="icon-button"
      disabled={disabled}
      onClick={onClick}
      title={label}
      aria-label={label}
    >
      <Icon name={icon} />
    </button>
  );
}

function GotoBox({ onGo, onClose }: { onGo: (frame: number) => void; onClose: () => void }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [text, setText] = useState("");
  const [invalid, setInvalid] = useState(false);
  useEffect(() => inputRef.current?.focus(), []);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const frame = parseGoto(text);
    if (frame === null) setInvalid(true);
    else onGo(frame);
  };
  return (
    <form className="goto" onSubmit={submit}>
      <label htmlFor="goto-input">Go to a frame number, m:ss or h:mm:ss.sss</label>
      <input
        id="goto-input"
        ref={inputRef}
        value={text}
        autoComplete="off"
        placeholder="e.g. 4210 or 1:12"
        aria-invalid={invalid}
        onChange={(event) => {
          setText(event.target.value);
          setInvalid(false);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            onClose();
          }
        }}
        onBlur={onClose}
      />
    </form>
  );
}
