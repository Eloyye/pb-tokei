import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ApiError, isRetryable, listMatches, type Match } from "../api/client";
import { isTextEntry } from "../lib/keymap";
import { useOpenRallyLogPicker } from "../shell/rallyLog";
import {
  filterByName,
  groupByTournament,
  type HomeMatch,
  matchStage,
  pickContinue,
  primaryAction,
  type PrimaryAction,
  STAGE_FILTERS,
  STAGE_LABELS,
  type StageFilter,
} from "./homeModel";
import { MatchDetailPane } from "./MatchDetailPane";
import { positionLabel } from "./discipline";
import { isActiveFootageJob, teamsLabel } from "./teams";
import "./home.css";

const POLL_MS = 1000;

export function MatchList() {
  const openPicker = useOpenRallyLogPicker();
  const matches = useQuery({
    queryKey: ["matches"],
    queryFn: listMatches,
    retry: (failures, error) => failures < 3 && isRetryable(error),
    refetchInterval: (query) =>
      query.state.data?.some((match) => isActiveFootageJob(match.footage_job?.state))
        ? POLL_MS
        : false,
  });

  if (matches.isPending) return <p className="notice">Loading Matches…</p>;
  if (matches.isError) {
    // 409: no Rally Log is open yet, or another tab has switched it.
    const conflict = matches.error instanceof ApiError && matches.error.status === 409;
    return (
      <p className="notice error">
        {matches.error.message}
        {conflict && (
          <>
            {" "}
            <button type="button" className="button" onClick={openPicker}>
              Choose a Rally Log
            </button>
          </>
        )}
      </p>
    );
  }

  return <Home matches={matches.data} />;
}

function Home({ matches }: { matches: Match[] }) {
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [stageFilter, setStageFilter] = useState<StageFilter>("all");
  const [selection, setSelection] = useState<string | null>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const rows = useRef(new Map<string, HTMLButtonElement>());

  const all = matches.map((match) => ({ match, stage: matchStage(match) }));
  const continueId = pickContinue(all)?.match.id;
  const matching = filterByName(all, query);
  const counts: Record<StageFilter, number> = {
    all: matching.length,
    video: 0,
    calibrate: 0,
    annotate: 0,
    review: 0,
    done: 0,
  };
  for (const item of matching) counts[item.stage]++;
  const groups = groupByTournament(
    all,
    stageFilter === "all" ? matching : matching.filter((item) => item.stage === stageFilter),
  );
  // Move in visible row order, including when a Tournament has nonconsecutive Match dates.
  const visible = groups.flatMap((group) => group.items);
  const selected =
    visible.find((item) => item.match.id === selection) ??
    visible.find((item) => item.match.id === continueId) ??
    visible[0];
  const selectedId = selected?.match.id;

  const revealSelection = useEffectEvent((id: string) => {
    rows.current.get(id)?.scrollIntoView({ block: "nearest" });
  });
  useEffect(() => {
    if (selectedId) revealSelection(selectedId);
  }, [selectedId]);

  function moveSelection(direction: number) {
    if (!selected) return;
    const index = visible.indexOf(selected);
    const next = visible[index + direction];
    if (!next) return;
    setSelection(next.match.id);
    rows.current.get(next.match.id)?.focus({ preventScroll: true });
  }

  const onKey = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      isTextEntry(event.target)
    )
      return;

    const key = event.key.toLowerCase();
    if (key === "arrowdown" || key === "j" || key === "arrowup" || key === "k") {
      if (!selected) return;
      event.preventDefault();
      moveSelection(key === "arrowdown" || key === "j" ? 1 : -1);
      return;
    }
    const stage = /^[1-6]$/.test(key) ? STAGE_FILTERS[Number(key) - 1] : undefined;
    if (stage) {
      event.preventDefault();
      setStageFilter(stage);
      return;
    }
    if (key === "/") {
      event.preventDefault();
      filterRef.current?.focus();
      return;
    }
    if (key === "n") {
      event.preventDefault();
      if (!event.repeat) void navigate({ to: "/matches/new" });
      return;
    }
    if (!selected || (key !== "enter" && key !== "e" && key !== "r")) return;
    // Enter activates a focused control normally. A Match row uses Home's primary action.
    if (
      key === "enter" &&
      event.target instanceof Element &&
      event.target.closest("button:not([data-home-match]), a[href], summary")
    )
      return;

    event.preventDefault();
    if (event.repeat) return;
    const matchId = selected.match.id;
    if (key === "e") {
      void navigate({ to: "/matches/$matchId/edit", params: { matchId } });
      return;
    }
    const action: PrimaryAction =
      key === "r" ? { label: "Report", workspace: "report" } : primaryAction(selected);
    if (!action.disabled) {
      void navigate({
        to: "/matches/$matchId/$workspace",
        params: { matchId, workspace: action.workspace },
        search: action.resume ? { resume: true } : {},
      });
    }
  });

  useEffect(() => {
    const listener = (event: KeyboardEvent) => onKey(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  return (
    <main className="home">
      <section className="home-list" aria-labelledby="home-list-heading">
        <header className="home-list-header">
          <h1 id="home-list-heading">
            Matches{" "}
            <span className="mono" aria-hidden="true">
              {visible.length}
            </span>
          </h1>
          <Link
            to="/matches/new"
            className="home-ghost"
            title="New Match (N)"
            aria-label="New Match"
          >
            + New
          </Link>
        </header>
        <div className="home-list-controls">
          <label className="home-filter">
            <input
              ref={filterRef}
              type="search"
              aria-label="Filter Matches"
              placeholder="Filter Matches"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.nativeEvent.isComposing ||
                  (event.key !== "Escape" && event.key !== "Enter")
                )
                  return;
                event.preventDefault();
                const row = selectedId && rows.current.get(selectedId);
                if (row) row.focus({ preventScroll: true });
                else event.currentTarget.blur();
              }}
            />
            <kbd aria-hidden="true">/</kbd>
          </label>
          <fieldset className="home-stage-filters" aria-label="Filter by Match Stage">
            {STAGE_FILTERS.map((stage, index) => (
              <button
                key={stage}
                type="button"
                aria-pressed={stage === stageFilter}
                data-stage={stage}
                data-empty={counts[stage] === 0 || undefined}
                title={`${STAGE_LABELS[stage]} (${index + 1})`}
                onClick={() => setStageFilter(stage)}
              >
                {STAGE_LABELS[stage]} <span className="mono">{counts[stage]}</span>
              </button>
            ))}
          </fieldset>
        </div>
        <div className="home-match-groups">
          {groups.map((group) => (
            <section key={group.id} aria-labelledby={`tournament-${group.id}`}>
              <h2 className="home-tournament" id={`tournament-${group.id}`}>
                {group.name}
                <span className="mono">
                  {group.firstDate ?? "Undated"}
                  {group.lastDate !== group.firstDate && ` – ${group.lastDate}`}
                </span>
              </h2>
              <ul>
                {group.items.map((item) => (
                  <MatchRow
                    key={item.match.id}
                    item={item}
                    selected={item.match.id === selectedId}
                    isContinue={item.match.id === continueId}
                    onSelect={() => setSelection(item.match.id)}
                    rowRef={(row) => {
                      if (row) rows.current.set(item.match.id, row);
                      else rows.current.delete(item.match.id);
                    }}
                  />
                ))}
              </ul>
            </section>
          ))}
          {visible.length === 0 && (
            <p className="home-empty">
              {all.length === 0 ? "No Matches yet." : "No Matches match these filters."}
            </p>
          )}
        </div>
      </section>
      <section className="home-detail" aria-label="Match details">
        {selected && (
          <MatchDetailPane
            key={selectedId}
            item={selected}
            isContinue={selectedId === continueId}
          />
        )}
        <KeyHints />
      </section>
    </main>
  );
}

function KeyHints() {
  return (
    <p className="home-keyhints" aria-hidden="true">
      <span>
        <kbd>J</kbd>
        <kbd>K</kbd> move
      </span>
      <span>
        <kbd>⏎</kbd> open
      </span>
      <span>
        <kbd>E</kbd> edit
      </span>
      <span>
        <kbd>R</kbd> report
      </span>
      <span>
        <kbd>N</kbd> new
      </span>
      <span>
        <kbd>/</kbd> filter
      </span>
      <span>
        <kbd>1</kbd>–<kbd>6</kbd> Stage
      </span>
    </p>
  );
}

function MatchRow({
  item: { match, stage },
  selected,
  isContinue,
  onSelect,
  rowRef,
}: {
  item: HomeMatch;
  selected: boolean;
  isContinue: boolean;
  onSelect: () => void;
  rowRef: (row: HTMLButtonElement | null) => void;
}) {
  const progress = `${match.done_rallies} of ${match.total_rallies} Rallies Done`;
  const position = match.franchise_position ? positionLabel(match.franchise_position) : null;
  return (
    <li>
      <button
        ref={rowRef}
        type="button"
        className="home-match-row"
        data-home-match=""
        data-stage={stage}
        aria-label={`${position ? `${position} · ` : ""}${teamsLabel(match)} · ${STAGE_LABELS[stage]} · ${progress}${isContinue ? " · Continue Match" : ""}`}
        aria-pressed={selected}
        tabIndex={selected ? 0 : -1}
        onClick={onSelect}
      >
        <span className="home-stage-dot" aria-hidden="true" title={STAGE_LABELS[stage]} />
        <span className="home-row-teams" title={teamsLabel(match)}>
          {position && (
            <span className="home-row-position" title={position}>
              G{match.franchise_position}
            </span>
          )}
          {match.team_a.join(" / ")} <span>vs</span> {match.team_b.join(" / ")}
        </span>
        {isContinue ? (
          <span className="home-continue-dot" aria-hidden="true" title="Continue Match" />
        ) : (
          <span />
        )}
        <span className="home-row-progress mono" title={progress}>
          {match.total_rallies > 0 && `${match.done_rallies}/${match.total_rallies}`}
        </span>
      </button>
    </li>
  );
}
