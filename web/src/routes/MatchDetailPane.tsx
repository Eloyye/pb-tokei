import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  type GameProgress,
  getMatch,
  isRetryable,
  type Match,
  type MatchPlayer,
  matchVideoUrl,
  type RallyStatus,
} from "../api/client";
import { frameToSeekTime } from "../lib/frames";
import { formatActiveTime, formatRatio, ratioClassName } from "../lib/operatorTime";
import { findResumeRally } from "../lib/rallyProgress";
import { OPERATOR_WORKSPACES, WORKSPACE_LABELS } from "../lib/workspaces";
import { disciplineLabel } from "./discipline";
import {
  type HomeMatch,
  pipeline,
  primaryAction,
  type PrimaryAction,
  STAGE_LABELS,
} from "./homeModel";
import { MatchDateEdit } from "./MatchDateEdit";
import { franchisesLabel, videoPill } from "./teams";

const RALLY_STATUS: Record<RallyStatus, string> = {
  done: "Done",
  in_progress: "In progress",
  empty: "Not started",
};

export function MatchDetailPane({ item, isContinue }: { item: HomeMatch; isContinue: boolean }) {
  const { match, stage } = item;
  const detail = useQuery({
    queryKey: ["matches", match.id],
    queryFn: ({ signal }) => getMatch(match.id, { signal }),
    retry: (failures, error) => failures < 3 && isRetryable(error),
  });
  const games = detail.data?.games;
  const resume = games ? findResumeRally(games) : null;
  const video = videoPill(match);
  const franchise = franchisesLabel(match);
  const action = primaryAction(item);
  const workspaceParams = { matchId: match.id, workspace: action.workspace };
  const search = action.resume ? { resume: true as const } : {};
  const buttonLabel = (
    <>
      {action.label}
      {resume && <span className="mono home-action-rally">{resume.label}</span>}
      <kbd aria-hidden="true">⏎</kbd>
      {stage === "done" && <kbd aria-hidden="true">R</kbd>}
    </>
  );

  return (
    <>
      <header className="home-detail-header">
        <div>
          {isContinue && <p className="home-continue-label">Continue where you left off</p>}
          <div className="home-match-meta">
            <span>{match.tournament}</span>
            <MatchDateEdit match={match} />
          </div>
          <h2 className="home-detail-teams">
            <span>
              <span className="swatch team-a" aria-hidden="true" />
              {match.team_a.join(" / ")}
            </span>
            <span className="home-team-vs">vs</span>
            <span>
              <span className="swatch team-b" aria-hidden="true" />
              {match.team_b.join(" / ")}
            </span>
          </h2>
          {(franchise || match.discipline) && (
            <p className="home-detail-meta">
              {[match.discipline && disciplineLabel(match.discipline), franchise]
                .filter(Boolean)
                .join(" · ")}
            </p>
          )}
        </div>
        <div className="home-detail-tags">
          <span className="pill home-stage-tag" data-stage={stage}>
            <span className="home-stage-dot" aria-hidden="true" /> {STAGE_LABELS[stage]}
          </span>
          <span
            className={`pill ${match.annotation_mode === "assisted" ? "pill-active" : "pill-none"}`}
          >
            {match.annotation_mode === "assisted" ? "Assisted" : "Gold"}
          </span>
          <span className={video.className}>{video.label}</span>
        </div>
      </header>

      {detail.isError && (
        <p className="notice error home-detail-error" role="alert">
          {detail.error.message}
        </p>
      )}
      <div className="home-hero">
        <div className="home-video">
          <MatchThumbnail
            match={match}
            action={action}
            resume={resume}
            loaded={detail.data !== undefined}
          />
          {match.video_status === "none" && !action.disabled && detail.data?.fix_command && (
            <code className="home-fix-command" title="Run in a terminal">
              {detail.data.fix_command}
            </code>
          )}
          <div className="home-actions">
            {action.disabled ? (
              <button type="button" className="button primary" disabled>
                {buttonLabel}
              </button>
            ) : (
              <Link
                to="/matches/$matchId/$workspace"
                params={workspaceParams}
                search={search}
                className="button primary"
              >
                {buttonLabel}
              </Link>
            )}
            <Link to="/matches/$matchId/edit" params={{ matchId: match.id }} className="button">
              Edit <kbd aria-hidden="true">E</kbd>
            </Link>
            {stage !== "done" && (
              <Link
                to="/matches/$matchId/$workspace"
                params={{ matchId: match.id, workspace: "report" }}
                className="button"
              >
                Report <kbd aria-hidden="true">R</kbd>
              </Link>
            )}
          </div>
        </div>

        <div className="home-match-info">
          <section>
            <h3>Players</h3>
            {detail.data ? (
              <Players players={detail.data.players} />
            ) : (
              detail.isPending && <p>Loading Players…</p>
            )}
          </section>
          <section>
            <h3>Pipeline</h3>
            <ol className="home-info-rows">
              {pipeline(match).map((step) => {
                const state = step.stage === stage ? "next" : step.done ? "done" : "todo";
                return (
                  <li key={step.stage} className="home-pipeline-step" data-state={state}>
                    <span>
                      <span className="home-step-mark" aria-hidden="true">
                        {step.done ? "✓" : "○"}
                      </span>
                      {step.label}
                    </span>
                    <span>{state === "next" ? "Next" : state === "done" ? "Done" : "Not yet"}</span>
                  </li>
                );
              })}
            </ol>
          </section>
          <section>
            <h3>
              Operator time{" "}
              <span className="mono">{formatActiveTime(match.operator_time.active_seconds)}</span>
            </h3>
            <dl className="home-info-rows">
              {OPERATOR_WORKSPACES.map((workspace) => (
                <div key={workspace}>
                  <dt>{WORKSPACE_LABELS[workspace]}</dt>
                  <dd className="mono">
                    {formatActiveTime(match.operator_time[`${workspace}_seconds`])}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
          <Ratio match={match} />
        </div>
      </div>

      <section className="home-games" aria-labelledby="home-games-heading">
        <header>
          <h3 id="home-games-heading">Games</h3>
          {games?.some((game) => game.rallies.length > 0) && (
            <div className="home-game-legend">
              {Object.entries(RALLY_STATUS).map(([status, label]) => (
                <span key={status}>
                  <span className="home-rally-mark" data-status={status} aria-hidden="true" />
                  {label}
                </span>
              ))}
              {resume && (
                <span>
                  <span className="home-rally-mark" data-resume="true" aria-hidden="true" />
                  Resume
                </span>
              )}
            </div>
          )}
        </header>
        {games && <GameStrips games={games} resumeLabel={resume?.label} />}
        {detail.isPending && <p>Loading Games…</p>}
      </section>
    </>
  );
}

type ResumeRally = ReturnType<typeof findResumeRally>;

function MatchThumbnail({
  match,
  action,
  resume,
  loaded,
}: {
  match: Match;
  action: PrimaryAction;
  resume: ResumeRally;
  loaded: boolean;
}) {
  const ready = match.video_status === "ready";
  const frame = resume?.rally.start_frame ?? null;
  const seconds = frame === null ? 0 : frameToSeekTime(frame);
  const jobPercent = match.footage_job?.percent;
  const content = (
    <>
      {ready ? (
        loaded && (
          // A muted still with no playback controls.
          <video
            aria-hidden="true"
            muted
            playsInline
            preload="metadata"
            src={`${matchVideoUrl(match.id)}#t=${seconds.toFixed(3)}`}
          />
        )
      ) : (
        <CourtSketch />
      )}
      <span className="home-thumb-tag">
        {ready
          ? "MAIN VIEW"
          : match.video_status === "not_converted"
            ? "NOT CONVERTED"
            : "NO VIDEO"}
      </span>
      {resume && (
        <span className="home-thumb-frame mono">
          {resume.label}
          {frame !== null && ` · frame ${frame}`}
        </span>
      )}
      {!ready && (
        <span className="home-thumb-center">
          <span className="home-thumb-action">{action.label}</span>
          {action.disabled && (
            <progress max={100} value={jobPercent ?? undefined} aria-label={action.label} />
          )}
        </span>
      )}
    </>
  );
  const className = `home-thumbnail${ready ? "" : " home-thumbnail-missing"}`;
  if (action.disabled) return <div className={className}>{content}</div>;
  return (
    <Link
      to="/matches/$matchId/$workspace"
      params={{ matchId: match.id, workspace: action.workspace }}
      search={action.resume ? { resume: true } : {}}
      className={className}
      aria-label={`Open ${action.label} from the preview`}
    >
      {content}
    </Link>
  );
}

function CourtSketch() {
  return (
    <svg viewBox="0 0 160 90" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
      <rect width="160" height="90" fill="var(--surround)" />
      <path d="M52 22H108L145 78H15Z" fill="var(--court)" />
      <path d="M39.4 41.1H120.6L132.6 58.9H27.4Z" fill="var(--court-fc)" />
      <path
        d="M52 22H108L145 78H15Z M39.4 41.1H120.6 M27.4 58.9H132.6 M80 22V41.1 M80 58.9V78"
        fill="none"
        stroke="var(--court-line)"
        strokeWidth="0.6"
      />
      <path d="M30 50H130" stroke="var(--court-line)" strokeWidth="1.4" />
    </svg>
  );
}

function Players({ players }: { players: MatchPlayer[] }) {
  return (
    <ul className="home-info-rows">
      {players.map((player) => (
        <li key={player.id}>
          <span>
            <span className={`swatch team-${player.team}`} aria-hidden="true" /> {player.name}
          </span>
          <span className="mono" title={`${player.handedness}-handed`}>
            {player.handedness === "left" ? "L" : "R"}
          </span>
        </li>
      ))}
    </ul>
  );
}

function Ratio({ match }: { match: Match }) {
  const budget = match.annotation_mode === "assisted" ? match.assisted_ratio_budget : null;
  const ratio = match.operator_time_ratio;
  return (
    <section>
      <h3>
        Ratio <span className={`mono ${ratioClassName(ratio, budget)}`}>{formatRatio(ratio)}</span>
      </h3>
      <dl className="home-info-rows">
        <div>
          <dt>Budget</dt>
          <dd className={budget === null ? "" : "mono"}>
            {budget === null ? "No budget (Gold)" : formatRatio(budget)}
          </dd>
        </div>
        <div>
          <dt>Broadcast</dt>
          <dd className="mono">
            {match.broadcast_seconds === null
              ? "Unknown"
              : formatActiveTime(match.broadcast_seconds)}
          </dd>
        </div>
      </dl>
      <p>Operator minutes ÷ full broadcast minutes</p>
    </section>
  );
}

function GameStrips({ games, resumeLabel }: { games: GameProgress[]; resumeLabel?: string }) {
  if (games.length === 0) return <p>No Games entered yet.</p>;
  return (
    <ul className="home-game-list">
      {games.map((game) => {
        const done = game.rallies.filter((rally) => rally.status === "done").length;
        return (
          <li key={game.number}>
            <span className="mono" aria-label={`Game ${game.number}`}>
              G{game.number}
            </span>
            <div className="home-rally-marks">
              {game.rallies.map((rally) => {
                const name = `G${game.number} R${rally.number}`;
                const here = name === resumeLabel;
                const label = `${name} · ${RALLY_STATUS[rally.status]}${here ? " · Resume" : ""}`;
                return (
                  <span
                    key={rally.number}
                    className="home-rally-mark"
                    data-status={rally.status}
                    data-resume={here || undefined}
                    title={label}
                  >
                    <span className="home-visually-hidden">{label}</span>
                  </span>
                );
              })}
            </div>
            <span className="mono" title={`${done} of ${game.rallies.length} Rallies Done`}>
              {done}/{game.rallies.length}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
