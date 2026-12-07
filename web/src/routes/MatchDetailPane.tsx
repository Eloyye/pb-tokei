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
import { disciplineLabel, genderSymbol, genderTitle, positionLabel } from "./discipline";
import {
  type HomeMatch,
  pipeline,
  primaryAction,
  type PrimaryAction,
  STAGE_LABELS,
} from "./homeModel";
import { MatchDateEdit } from "./MatchDateEdit";
import { franchisesLabel, isActiveFootageJob, videoPill } from "./teams";

const RALLY_STATUS: Record<RallyStatus, string> = {
  done: "Done",
  in_progress: "In progress",
  empty: "Not started",
};

type StepState = "done" | "next" | "todo" | "busy" | "error";

const STEP_STATE_LABELS: Record<StepState, string> = {
  done: "Done",
  next: "Next",
  todo: "Not yet",
  busy: "Fetching",
  error: "Failed",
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
      <span>
        {action.label}
        {action.resume && resume && <span className="home-action-rally"> · {resume.label}</span>}
      </span>
      <span className="home-action-keys">
        <kbd aria-hidden="true">⏎</kbd>
        {stage === "done" && <kbd aria-hidden="true">R</kbd>}
      </span>
    </>
  );

  return (
    <div className="home-detail-body">
      <header className="home-detail-header">
        <div className="home-detail-heading">
          {isContinue && <p className="home-continue-label">Continue where you left off</p>}
          <div className="home-match-meta">
            <span>{match.tournament}</span>
            <span aria-hidden="true">·</span>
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
              {[
                match.franchise_position
                  ? positionLabel(match.franchise_position)
                  : match.discipline && disciplineLabel(match.discipline),
                franchise,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          )}
        </div>
        <div className="home-detail-tags">
          <span className="home-stage-tag" data-stage={stage}>
            {STAGE_LABELS[stage]}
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
          <div className="home-thumbnail-frame">
            <MatchThumbnail
              match={match}
              action={action}
              resume={resume}
              loaded={detail.data !== undefined}
            />
            {match.video_status === "none" && !action.disabled && detail.data?.fix_command && (
              <code className="home-fix-command" title="Or run this in a terminal">
                {detail.data.fix_command}
              </code>
            )}
          </div>
          <div className="home-actions">
            {action.disabled ? (
              <button type="button" className="home-primary" disabled>
                {buttonLabel}
              </button>
            ) : (
              <Link
                to="/matches/$matchId/$workspace"
                params={workspaceParams}
                search={search}
                className="home-primary"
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
          <section className="home-card">
            <h3 className="home-card-title">Players</h3>
            {detail.data ? (
              <Players players={detail.data.players} />
            ) : (
              detail.isPending && <p className="home-faint">Loading Players…</p>
            )}
          </section>
          <Pipeline item={item} />
          <div className="home-card-pair">
            <OperatorTime match={match} />
            <Ratio match={match} />
          </div>
        </div>
      </div>

      <section className="home-card home-games" aria-labelledby="home-games-heading">
        <header>
          <h3 id="home-games-heading" className="home-card-title">
            Games
          </h3>
          <span className="mono home-faint">
            {match.done_rallies} / {match.total_rallies} Rallies Done
          </span>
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
        {detail.isPending && <p className="home-faint">Loading Games…</p>}
      </section>
    </div>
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
      <span className="home-thumb-shade" aria-hidden="true" />
      <span className="home-thumb-tag mono">
        {ready
          ? "MAIN VIEW"
          : match.video_status === "not_converted"
            ? "NOT CONVERTED"
            : "NO VIDEO"}
      </span>
      {resume && (
        <span className="home-thumb-frame mono">
          {resume.label}
          {frame !== null && <span> · frame {frame}</span>}
        </span>
      )}
      <span className="home-thumb-center">
        {action.disabled ? (
          <span className="home-thumb-fetch">
            <span>{action.label}</span>
            <progress max={100} value={jobPercent ?? undefined} aria-label={action.label} />
          </span>
        ) : (
          <span className="home-thumb-action">
            <PlayIcon />
            {action.label}
          </span>
        )}
      </span>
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

function PlayIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 14 14" aria-hidden="true">
      <path d="M3 1.5v11l9-5.5z" fill="currentColor" />
    </svg>
  );
}

/** A broadcast-angle court in the app's court colors, standing in for a missing video frame. */
function CourtSketch() {
  // Court corners in a 160×90 frame; the near baseline is wider than the far one.
  const far = { y: 24, l: 52, r: 108 };
  const near = { y: 80, l: 18, r: 142 };
  const at = (t: number) => ({
    y: far.y + (near.y - far.y) * t,
    l: far.l + (near.l - far.l) * t,
    r: far.r + (near.r - far.r) * t,
  });
  const across = (t: number) => {
    const p = at(t);
    return `M${p.l} ${p.y}H${p.r}`;
  };
  const mid = (t: number) => {
    const p = at(t);
    return { x: (p.l + p.r) / 2, y: p.y };
  };
  // The Kitchen reaches 7 ft either side of the net on a 44 ft court.
  const kitchenFar = 0.5 - 7 / 44;
  const kitchenNear = 0.5 + 7 / 44;
  const kf = at(kitchenFar);
  const kn = at(kitchenNear);
  const net = at(0.5);
  return (
    <svg
      className="home-court-sketch"
      viewBox="0 0 160 90"
      preserveAspectRatio="xMidYMid slice"
      aria-hidden="true"
    >
      <rect width="160" height="90" fill="var(--surround)" />
      <path
        d={`M${far.l} ${far.y}H${far.r}L${near.r} ${near.y}H${near.l}Z`}
        fill="var(--court)"
        stroke="var(--court-line)"
        strokeWidth="0.6"
      />
      <path
        d={`M${kf.l} ${kf.y}L${kn.l} ${kn.y}H${kn.r}L${kf.r} ${kf.y}Z`}
        fill="var(--court-fc)"
      />
      <path
        d={`${across(kitchenFar)}${across(kitchenNear)}M${mid(0).x} ${mid(0).y}L${mid(kitchenFar).x} ${mid(kitchenFar).y}M${mid(kitchenNear).x} ${mid(kitchenNear).y}L${mid(1).x} ${mid(1).y}`}
        stroke="var(--court-line)"
        strokeWidth="0.5"
        fill="none"
      />
      <path
        d={`M${net.l - 3} ${net.y}H${net.r + 3}`}
        stroke="var(--court-line)"
        strokeWidth="1.4"
        opacity="0.8"
      />
    </svg>
  );
}

function Players({ players }: { players: MatchPlayer[] }) {
  return (
    <ul className="home-players">
      {players.map((player) => {
        const label = genderTitle(player.gender);
        return (
          <li key={player.id}>
            <span className={`swatch team-${player.team}`} aria-hidden="true" />
            <span className="home-player-identity">
              <span className="home-player-name">{player.name}</span>
              {/* oxlint-disable jsx-a11y/prefer-tag-over-role -- Label the text glyph as a single icon. */}
              <span
                className="home-player-gender"
                data-gender={player.gender ?? "unknown"}
                role="img"
                aria-label={label}
                title={label}
              >
                {genderSymbol(player.gender)}
              </span>
              {/* oxlint-enable jsx-a11y/prefer-tag-over-role */}
            </span>
            <span className="home-hand mono" title={`${player.handedness}-handed`}>
              {player.handedness === "left" ? "L" : "R"}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function Pipeline({ item: { match, stage } }: { item: HomeMatch }) {
  const fetching = isActiveFootageJob(match.footage_job?.state);
  const failed = match.footage_job?.state === "error";
  const percent = match.footage_job?.percent ?? null;
  const steps = pipeline(match).map((step) => {
    let state: StepState = step.done ? "done" : "todo";
    if (step.stage === stage) state = "next";
    if (step.stage === "video" && !step.done && fetching) state = "busy";
    if (step.stage === "video" && !step.done && failed) state = "error";
    return { ...step, state };
  });
  return (
    <section className="home-card">
      <h3 className="home-card-title">Pipeline</h3>
      <div className="home-pipeline-bar" aria-hidden="true">
        {steps.map((step) => (
          <span key={step.stage} data-state={step.state}>
            <span className="home-pipeline-segment">
              {step.state === "busy" && percent !== null && (
                <span style={{ width: `${percent}%` }} />
              )}
            </span>
            {step.label}
          </span>
        ))}
      </div>
      <ol className="home-steps">
        {steps.map((step) => (
          <li key={step.stage} className="home-pipeline-step" data-state={step.state}>
            <span className="home-step-mark" aria-hidden="true" />
            {step.label}
            {"detail" in step && <span className="home-step-detail mono">{step.detail}</span>}
            <span className="home-step-state">{STEP_STATE_LABELS[step.state]}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

function OperatorTime({ match }: { match: Match }) {
  const time = match.operator_time;
  const total = OPERATOR_WORKSPACES.reduce((sum, w) => sum + time[`${w}_seconds`], 0);
  return (
    <section className="home-card">
      <h3 className="home-card-title home-card-stat">
        Operator time <span className="mono home-big">{formatActiveTime(time.active_seconds)}</span>
      </h3>
      {total > 0 ? (
        <span className="home-split" aria-hidden="true">
          {OPERATOR_WORKSPACES.map((workspace) => (
            <span
              key={workspace}
              data-workspace={workspace}
              style={{ width: `${(time[`${workspace}_seconds`] / total) * 100}%` }}
            />
          ))}
        </span>
      ) : (
        <span className="home-faint">No time yet</span>
      )}
      <dl className="home-split-legend">
        {OPERATOR_WORKSPACES.map((workspace) => (
          <div key={workspace}>
            <dt>
              <span className="home-split-key" data-workspace={workspace} aria-hidden="true" />
              {WORKSPACE_LABELS[workspace]}
            </dt>
            <dd className="mono">{formatActiveTime(time[`${workspace}_seconds`])}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function Ratio({ match }: { match: Match }) {
  const budget = match.annotation_mode === "assisted" ? match.assisted_ratio_budget : null;
  const ratio = match.operator_time_ratio;
  return (
    <section className="home-card" title="Operator minutes ÷ full broadcast minutes">
      <h3 className="home-card-title home-card-stat">
        Ratio{" "}
        <span className={`mono home-big ${ratioClassName(ratio, budget)}`}>
          {formatRatio(ratio)}
        </span>
      </h3>
      {budget !== null && (
        <span className="home-budget" aria-hidden="true">
          <span
            data-over={ratio !== null && ratio > budget ? "" : undefined}
            style={{ width: `${ratio === null ? 0 : Math.min(100, (ratio / budget) * 100)}%` }}
          />
        </span>
      )}
      <dl className="home-split-legend">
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
    </section>
  );
}

function GameStrips({ games, resumeLabel }: { games: GameProgress[]; resumeLabel?: string }) {
  if (games.length === 0) return <p className="home-faint">No Games entered yet.</p>;
  return (
    <ul className="home-game-list">
      {games.map((game) => {
        const done = game.rallies.filter((rally) => rally.status === "done").length;
        return (
          <li key={game.number}>
            <span className="mono home-game-name" aria-label={`Game ${game.number}`}>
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
            <span
              className="mono home-faint"
              title={`${done} of ${game.rallies.length} Rallies Done`}
            >
              {done}/{game.rallies.length}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
