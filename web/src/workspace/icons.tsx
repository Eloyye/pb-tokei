const DIGIT_ONE = "M6.2 7.5 8 6.3h1v5.3H7.6V8.1l-1.4.9z";
// SVG nonzero fill cuts out dimples when they wind opposite the ball outline.
const DIMPLE_AFTER_MOVE = "a1.2 1.2 0 1 1 2.4 0 1.2 1.2 0 1 1-2.4 0";

const PATHS = {
  play: "M4.5 2.5v11l9-5.5z",
  pause: "M4 3h3v10H4zM9 3h3v10H9z",
  stepBack: "M2 3h1.75v10H2zM11.5 3l1.25 1.25L9 8l3.75 3.75L11.5 13l-5-5z",
  stepForward: "M14 3h-1.75v10H14zM4.5 3 3.25 4.25 7 8l-3.75 3.75L4.5 13l5-5z",
  secondBack: `M8 0 4.5 2.75 8 5.5V3.6A5 5 0 1 1 3.7 6l-1.45-.85A6.7 6.7 0 1 0 8 1.9z${DIGIT_ONE}`,
  secondForward: `M8 0l3.5 2.75L8 5.5V3.6A5 5 0 1 0 12.3 6l1.45-.85A6.7 6.7 0 1 1 8 1.9z${DIGIT_ONE}`,
  ball: `M1 8a7 7 0 1 0 14 0A7 7 0 1 0 1 8M6.5 8a1.5 1.5 0 1 1 3 0 1.5 1.5 0 1 1-3 0M2.5 8${DIMPLE_AFTER_MOVE}M11.1 8${DIMPLE_AFTER_MOVE}M4.6 4.3${DIMPLE_AFTER_MOVE}M9 4.3${DIMPLE_AFTER_MOVE}M4.6 11.7${DIMPLE_AFTER_MOVE}M9 11.7${DIMPLE_AFTER_MOVE}`,
  minus: "M3 7h10v2H3z",
  plus: "M7 3h2v4h4v2H9v4H7V9H3V7h4z",
  // A Rally's start and end brackets, previous / next Shot (up / down), and previous / next Rally.
  markIn: "M4 2h6v2H6v8h4v2H4z",
  markOut: "M6 2h6v12H6v-2h4V4H6z",
  prevShot: "M8 3l5 6H3zM3 11h10v2H3z",
  nextShot: "M8 13l5-6H3zM3 3h10v2H3z",
  prevRally: "M2 3h2v10H2zM14 3v10L9 8zM9 3v10L4 8z",
  nextRally: "M12 3h2v10h-2zM2 3v10l5-5zM7 3v10l5-5z",
  volume:
    "M2 6h3l4-3v10L5 10H2zM11.5 5.2a3.5 3.5 0 0 1 0 5.6l-1-1.1a2 2 0 0 0 0-3.4zM13.3 3.4a6 6 0 0 1 0 9.2l-1-1.1a4.5 4.5 0 0 0 0-7z",
  muted: "M2 6h3l4-3v10L5 10H2zM11 6l4 4-1 1-4-4zm3 0l1 1-4 4-1-1z",
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name }: { name: IconName }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  );
}
