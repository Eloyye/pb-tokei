/**
 * The open player's playhead, for `useGameSwitchKeys`: opening another Match on the same video carries it
 * along while that Match's Game hasn't started. The player re-renders on every frame, so it is kept outside React and read on a switch.
 * `usePlayer` writes it and `useGameSwitchKeys` reads it. It holds one frame, so only one player may be
 * mounted at a time.
 */
let playhead: number | null = null;

/** Records the playhead; null when no video is loaded. */
export function reportPlayhead(frame: number | null): void {
  playhead = frame;
}

export function currentPlayhead(): number | null {
  return playhead;
}
