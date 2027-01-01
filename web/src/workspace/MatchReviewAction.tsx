import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type Game, getTabRallyLog, markMatchReviewed, type MatchDetail } from "../api/client";
import { annotationComplete } from "../lib/rallyProgress";
import { type CalibrateProgress, calibrateDone } from "../lib/calibrateProgress";

export function MatchReviewAction({
  match,
  name = "Match",
  games,
  saved,
}: {
  match: Pick<MatchDetail, "id" | "video_status" | "reviewed"> & CalibrateProgress;
  /** What is reviewed: one Game of a Franchise Match, or the Match. */
  name?: string;
  /** The Match's Games as the Rally Log has them. */
  games: Game[];
  saved: boolean;
}) {
  const queryClient = useQueryClient();
  const confirm = useMutation({
    mutationFn: ({ snapshot, rallyLog }: { snapshot: Game[]; rallyLog: string | null }) =>
      markMatchReviewed(match.id, snapshot, rallyLog),
    onSuccess: async (_, { rallyLog }) => {
      if (getTabRallyLog() !== rallyLog) return;
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["matches"], exact: true }),
        queryClient.invalidateQueries({ queryKey: ["matches", match.id], exact: true }),
      ]);
    },
  });
  const ready = match.video_status === "ready" && calibrateDone(match);
  // Use the editor's Games so reopening a Rally is reflected before the API summary refreshes.
  const rallies = games.flatMap((game) => game.rallies);
  const allDone = annotationComplete(
    rallies.filter((rally) => rally.status === "done").length,
    rallies.length,
  );
  if (match.reviewed && allDone) return <span>{name} reviewed</span>;
  return (
    <span>
      <button
        type="button"
        disabled={!ready || !allDone || !saved || confirm.isPending}
        title="Finish Calibration and mark every Rally Done before completing Review"
        onClick={() => confirm.mutate({ snapshot: games, rallyLog: getTabRallyLog() })}
      >
        {confirm.isPending ? "Confirming Review…" : `Mark ${name} reviewed`}
      </button>
      {confirm.error && <span role="alert"> {confirm.error.message}</span>}
    </span>
  );
}
