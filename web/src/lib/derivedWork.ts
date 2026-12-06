import type {
  CameraMotionOut,
  PlayerTrackingFramesOut,
  PlayerTrackingOut,
  PlaySegment,
} from "../api/client";

export type DerivedJobKind = "calibration-fits" | "camera-motion" | "positions";

export type DerivedJob =
  | { kind: DerivedJobKind; state: "running"; progress: { done: number; total: number } | null }
  | { kind: DerivedJobKind; state: "failed"; error: string; onRetry: () => void };

export const DERIVED_JOB_LABELS: Record<DerivedJobKind, string> = {
  "calibration-fits": "Calibration fits",
  "camera-motion": "Camera Motion",
  positions: "positions",
};

export interface DerivedWorkInputs {
  fits: { refreshing: boolean; error: string | null; retry: () => void };
  cameraMotion: {
    motion: CameraMotionOut | null;
    retryMotion: (...segments: PlaySegment[]) => void;
  };
  playerTracking: {
    status: PlayerTrackingOut | null;
    windowSolve: PlayerTrackingFramesOut["solve"] | null;
    retrySolve: () => void;
  };
}

/** The work an edit set off, in pipeline order: Calibration fits, Camera Motion, positions. */
export function derivedJobs({
  fits,
  cameraMotion,
  playerTracking,
}: DerivedWorkInputs): DerivedJob[] {
  const jobs: DerivedJob[] = [];
  if (fits.error !== null) {
    jobs.push({
      kind: "calibration-fits",
      state: "failed",
      error: fits.error,
      onRetry: fits.retry,
    });
  } else if (fits.refreshing) {
    jobs.push({ kind: "calibration-fits", state: "running", progress: null });
  }

  const { motion } = cameraMotion;
  if (motion?.status === "tracking") {
    jobs.push({
      kind: "camera-motion",
      state: "running",
      progress: { done: motion.tracked_spans, total: motion.total_spans },
    });
  } else if (motion?.status === "error") {
    const failed = motion.spans
      .filter((span) => span.status === "error")
      .map(({ start_frame, end_frame, camera_view }) => ({ start_frame, end_frame, camera_view }));
    jobs.push({
      kind: "camera-motion",
      state: "failed",
      error: motion.error ?? "Camera Motion failed",
      onRetry: () => cameraMotion.retryMotion(...failed),
    });
  }

  const solve = playerTracking.status?.solve;
  const { windowSolve } = playerTracking;
  if (windowSolve === "solving" || solve?.state === "solving") {
    jobs.push({
      kind: "positions",
      state: "running",
      progress:
        solve?.state === "solving" && solve.total_segments > 0
          ? { done: solve.solved_segments, total: solve.total_segments }
          : null,
    });
  } else if (windowSolve === "error" || solve?.state === "error") {
    jobs.push({
      kind: "positions",
      state: "failed",
      error: solve?.error ?? "Couldn't solve positions",
      onRetry: playerTracking.retrySolve,
    });
  }
  return jobs;
}
