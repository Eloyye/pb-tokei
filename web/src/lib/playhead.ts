/**
 * The open player's playhead, for the top bar: a switch to another Match on the same video carries
 * it along. The player re-renders on every frame, so it is kept outside React and read on a switch.
 */
let playhead: number | null = null;

/** Records the playhead; null when no video is loaded. */
export function reportPlayhead(frame: number | null): void {
  playhead = frame;
}

export function currentPlayhead(): number | null {
  return playhead;
}
