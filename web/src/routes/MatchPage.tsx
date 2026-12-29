import { useQuery } from "@tanstack/react-query";
import { getRouteApi, useBlocker } from "@tanstack/react-router";
import { getMatch } from "../api/client";
import { tabSaveStatus } from "../lib/unsavedChanges";
import { isWorkspace, type OperatorWorkspace } from "../lib/workspaces";
import { BallLabelPage } from "../workspace/BallLabelPage";
import { Workspace } from "../workspace/Workspace";
import { ReportPage } from "./ReportPage";

const route = getRouteApi("/matches/$matchId/$workspace");

export function MatchPage() {
  const { matchId, workspace } = route.useParams();
  const { resume } = route.useSearch();
  if (!isWorkspace(workspace)) return <p className="notice">Page not found.</p>;
  if (workspace === "report") return <ReportPage matchId={matchId} />;
  if (workspace === "label") return <LabelPage matchId={matchId} />;
  return <AnnotationPage matchId={matchId} workspace={workspace} resume={resume === true} />;
}

function AnnotationPage({
  matchId,
  workspace,
  resume,
}: {
  matchId: string;
  workspace: OperatorWorkspace;
  resume: boolean;
}) {
  const match = useQuery({ queryKey: ["matches", matchId], queryFn: () => getMatch(matchId) });
  const navigate = route.useNavigate();

  if (match.isPending) return <p className="notice">Loading Match…</p>;
  if (match.isError) return <p className="notice error">{match.error.message}</p>;
  // Keyed by Match so switching Matches starts a fresh player and Timeline, and by whether the
  // video is playable: the player attaches to the <video> when it mounts, so a video that
  // becomes ready while the Match is open (the Match is refetched on window focus) needs a
  // fresh Workspace too.
  const playable = match.data.video_status === "ready";
  return (
    <Workspace
      key={`${matchId}:${playable}`}
      match={match.data}
      workspace={workspace}
      resume={resume}
      onOpenCalibrate={() =>
        void navigate({
          to: "/matches/$matchId/$workspace",
          params: { matchId, workspace: "calibrate" },
        })
      }
    />
  );
}

function LabelPage({ matchId }: { matchId: string }) {
  // `unsavedChanges` guards closing the tab; this guards moving to another page in the app.
  useBlocker({
    shouldBlockFn: () =>
      tabSaveStatus().state === "refused" &&
      !window.confirm("Your latest ball labels aren't saved. Leave and lose them?"),
    enableBeforeUnload: false,
  });
  const match = useQuery({ queryKey: ["matches", matchId], queryFn: () => getMatch(matchId) });
  if (match.isPending) return <p className="notice">Loading Match…</p>;
  if (match.isError) return <p className="notice error">{match.error.message}</p>;
  // Keyed like the annotation workspaces: a fresh player when the video becomes ready.
  const playable = match.data.video_status === "ready";
  return <BallLabelPage key={`${matchId}:${playable}:${match.data.gold_set}`} match={match.data} />;
}
