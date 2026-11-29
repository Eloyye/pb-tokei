import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type Game, getTabRallyLog, markMatchReviewed, type MatchDetail } from "../api/client";
import { findResumeRally } from "../lib/rallyProgress";

export function MatchReviewAction({
  match,
  games,
  saved,
}: {
  match: MatchDetail;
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
  const ready = match.video_status === "ready" && match.has_calibration;
  const allDone = games.some((game) => game.rallies.length > 0) && findResumeRally(games) === null;
  if (match.reviewed && allDone) return <span>Match reviewed</span>;
  return (
    <span>
      <button
        type="button"
        disabled={!ready || !allDone || !saved || confirm.isPending}
        title="Finish Calibration and mark every Rally Done before completing Review"
        onClick={() => confirm.mutate({ snapshot: games, rallyLog: getTabRallyLog() })}
      >
        {confirm.isPending ? "Confirming Review…" : "Mark Match reviewed"}
      </button>
      {confirm.error && <span role="alert"> {confirm.error.message}</span>}
    </span>
  );
}
