import { useQueries, useQuery } from "@tanstack/react-query";
import { getRouteApi, useBlocker, useLocation } from "@tanstack/react-router";
import { getMatch, type MatchDetail } from "../api/client";
import { useGameSwitchKeys } from "../shell/useGameSwitchKeys";
import { tabSaveStatus } from "../lib/unsavedChanges";
import { isWorkspace, type OperatorWorkspace } from "../lib/workspaces";
import { BallLabelPage } from "../workspace/BallLabelPage";
import { Workspace } from "../workspace/Workspace";
import { ReportPage } from "./ReportPage";

const route = getRouteApi("/matches/$matchId/$workspace");

export function MatchPage() {
  const { matchId, workspace } = route.useParams();
  const { resume } = route.useSearch();
  // Set by a switch from another Match.
  const startFrame = useLocation({ select: (location) => location.state.playhead });
  if (!isWorkspace(workspace)) return <p className="notice">Page not found.</p>;
  if (workspace === "report") return <ReportPage matchId={matchId} />;
  if (workspace === "label") return <LabelPage matchId={matchId} startFrame={startFrame} />;
  return (
    <AnnotationPage
      matchId={matchId}
      workspace={workspace}
      resume={resume === true}
      startFrame={startFrame}
    />
  );
}

function AnnotationPage({
  matchId,
  workspace,
  resume,
  startFrame,
}: {
  matchId: string;
  workspace: OperatorWorkspace;
  resume: boolean;
  startFrame: number | undefined;
}) {
  const match = useQuery({ queryKey: ["matches", matchId], queryFn: () => getMatch(matchId) });
  const navigate = route.useNavigate();
  // A Franchise Match is worked on as one (ADR 0037): every Match on this video opens together.
  const together = (match.data?.positions ?? []).filter((position) => position.same_video);
  const ids = together.length > 1 ? together.map((position) => position.match_id) : [matchId];
  const matches = useQueries({
    queries: ids.map((id) => ({ queryKey: ["matches", id], queryFn: () => getMatch(id) })),
    combine: (results) => ({
      data: results.flatMap(({ data }): MatchDetail[] => (data ? [data] : [])),
      error: results.find((result) => result.isError && !result.data)?.error ?? null,
    }),
  });

  if (match.isPending) return <p className="notice">Loading Match…</p>;
  if (match.isError) return <p className="notice error">{match.error.message}</p>;
  if (matches.error) return <p className="notice error">{matches.error.message}</p>;
  if (matches.data.length < ids.length) return <p className="notice">Loading Match…</p>;
  // Keyed by Match so opening another starts a fresh player and Timeline, and by whether the
  // video is playable: the player attaches to the <video> when it mounts, so a video that
  // becomes ready while the Match is open (the Match is refetched on window focus) needs a
  // fresh Workspace too. The URL follows the playhead between Matches opened together.
  const playable = matches.data.some(({ video_status }) => video_status === "ready");
  return (
    <Workspace
      key={`${ids.join()}:${playable}`}
      match={match.data}
      matches={matches.data}
      onActiveMatch={(id) =>
        void navigate({
          to: "/matches/$matchId/$workspace",
          params: { matchId: id, workspace },
          replace: true,
        })
      }
      workspace={workspace}
      resume={resume}
      startFrame={startFrame}
      onOpenCalibrate={() =>
        void navigate({
          to: "/matches/$matchId/$workspace",
          params: { matchId, workspace: "calibrate" },
        })
      }
    />
  );
}

function LabelPage({ matchId, startFrame }: { matchId: string; startFrame: number | undefined }) {
  useGameSwitchKeys(matchId, "label");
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
  return (
    <BallLabelPage
      key={`${matchId}:${playable}:${match.data.gold_set}`}
      match={match.data}
      startFrame={startFrame}
    />
  );
}
