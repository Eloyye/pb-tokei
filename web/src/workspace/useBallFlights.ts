import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import {
  type Calibration,
  type Game,
  getBallFlights,
  getTabRallyLog,
  isRetryable,
  type Layer2SolveState,
  type PlayerAnchor,
  type PlayerTrackingSpanOut,
  type PlaySegment,
  type TeamEnd,
  type TrackingSpanOut,
} from "../api/client";
import { type BallFlights, indexBallFlights } from "../lib/courtBall";
import type { SaveStatus } from "../lib/saveQueue";
import { sameSegment, segmentAt } from "../lib/segments";
import { BALL_RETRY_MS, trackedSpansKey } from "./useBallTracking";

/**
 * Every Shot fact that could change a Play Segment's Flights. It takes more Shots than the server's
 * `recorded_shots` does, whatever their certainty: an extra one costs a refetch, and a missing one
 * would leave old Flights on the Court.
 */
function recordedShotInputs(games: readonly Game[], segment: PlaySegment) {
  const onSegment = (frame: number | null | undefined) =>
    frame != null && frame >= segment.start_frame && frame <= segment.end_frame;
  return games
    .flatMap((game) => game.rallies.flatMap((rally) => rally.entries))
    .flatMap((entry) =>
      entry.type === "shot" &&
      (onSegment(entry.contact_frame.value) || onSegment(entry.bounce_frame?.value))
        ? [
            [
              entry.contact_frame,
              entry.bounce_frame,
              entry.landing,
              entry.hitter_id,
              entry.contact_kind,
            ],
          ]
        : [],
    );
}

/**
 * The ball's Flights on the playhead's Play Segment, or null until they load. One
 * request covers a whole Play Segment. Each result is kept under the inputs it was fitted from, so
 * an edit to one of them shows nothing until it is saved and fitted again, and any other edit
 * changes nothing. While the server solves Player positions, it asks again until hitters are known.
 */
export function useBallFlights({
  matchId,
  enabled,
  saveStatus,
  segments,
  calibrations,
  anchors,
  teamEnds,
  games,
  trackedMotionSpans,
  playerSpans,
  playerSolveState,
  ballSpans,
  ballEventSpans,
  ballModel,
  frame,
}: {
  matchId: string;
  enabled: boolean;
  saveStatus: SaveStatus;
  segments: PlaySegment[] | null;
  calibrations: Calibration[];
  anchors: PlayerAnchor[];
  teamEnds: TeamEnd[];
  games: Game[];
  trackedMotionSpans: number;
  playerSpans: readonly PlayerTrackingSpanOut[] | undefined;
  playerSolveState: Layer2SolveState | null;
  ballSpans: readonly TrackingSpanOut[] | undefined;
  ballEventSpans: readonly TrackingSpanOut[] | undefined;
  ballModel: string | undefined;
  frame: number;
}): BallFlights | null {
  const activeSegment = segments ? segmentAt(segments, frame) : undefined;
  const fittable =
    enabled &&
    activeSegment !== undefined &&
    ballSpans?.some((span) => span.tracked && sameSegment(span, activeSegment)) === true;
  // Retrying a failed solve finds hitters the loaded Flights lack.
  const solveFailed = playerSolveState === "error";
  const inputs = useMemo(
    () =>
      fittable && activeSegment
        ? JSON.stringify({
            segments,
            calibrations,
            anchors,
            teamEnds,
            shots: recordedShotInputs(games, activeSegment),
            ballModel,
            trackedMotionSpans,
            ball: trackedSpansKey(ballSpans),
            learnedEvents: trackedSpansKey(ballEventSpans),
            players: trackedSpansKey(playerSpans),
            solveFailed,
          })
        : null,
    [
      fittable,
      activeSegment,
      segments,
      calibrations,
      anchors,
      teamEnds,
      games,
      ballModel,
      trackedMotionSpans,
      ballSpans,
      ballEventSpans,
      playerSpans,
      solveFailed,
    ],
  );
  const startFrame = activeSegment?.start_frame ?? 0;
  const { data } = useQuery({
    queryKey: ["ball-flights", getTabRallyLog(), matchId, startFrame, inputs],
    // The signal drops a request whose inputs changed: its answer may be fitted from the new ones.
    queryFn: ({ signal }) => getBallFlights(matchId, startFrame, signal),
    enabled: inputs !== null && saveStatus.state === "saved",
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    retry: (_failures, error) => isRetryable(error),
    retryDelay: BALL_RETRY_MS,
    refetchInterval: ({ state }) =>
      state.status === "success" && state.data?.player_solve === "solving" ? BALL_RETRY_MS : false,
  });
  return useMemo(() => (inputs !== null && data ? indexBallFlights(data) : null), [inputs, data]);
}
