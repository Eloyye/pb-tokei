interface Candidate {
  frame: number;
  rate: number | null;
}

/** Reports frames presented during playback, including an already displayed start frame once
 * playback presents its immediate successor at the same rate. */
export class PlaybackCredit {
  private presented: number | null = null;
  private candidate: Candidate | null = null;

  seek(frame: number): void {
    this.candidate = { frame, rate: null };
  }

  play(frame: number, rate: number): void {
    if (this.presented === frame) this.candidate = { frame, rate };
  }

  pause(): void {
    this.candidate = null;
  }

  present(frame: number, rate: number | null, seeking: boolean): readonly number[] {
    this.presented = frame;
    const candidate = this.candidate;
    if (candidate?.frame === frame) {
      if (rate !== null && candidate.rate === null) this.candidate = { frame, rate };
      return [];
    }
    if (rate === null || seeking) return [];
    this.candidate = null;
    return candidate?.frame === frame - 1 && candidate.rate === rate
      ? [candidate.frame, frame]
      : [frame];
  }
}
