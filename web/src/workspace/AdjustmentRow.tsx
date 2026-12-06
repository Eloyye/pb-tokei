import { useState } from "react";
import type { Adjustment, AdjustmentKind } from "../api/client";
import { ADJUSTMENT_KIND_LABELS } from "../lib/annotate";
import { observed, parseScore, type Roster, teamKey, teamPlayers, UNKNOWN } from "../lib/rallyLog";
import type { AdjustmentIssue } from "../lib/ruleChecks";
import { ChipGroup, type ChipOption } from "./ChipGroup";
import { RuleIssueBadge } from "./RuleIssueBadge";

const KIND_CHIPS: readonly ChipOption<AdjustmentKind>[] = (
  [
    ["technical_foul", "Tech Foul"],
    ["score_correction", "Correction"],
    ["retirement", "Retired"],
    ["forfeit", "Forfeit"],
  ] as const
).map(([value, label]) => ({ value, label, title: ADJUSTMENT_KIND_LABELS[value] }));

const TEAM_TITLE: Record<AdjustmentKind, string> = {
  technical_foul: "The offending Team",
  score_correction: "The Serving Team under the corrected score",
  retirement: "The Team that stopped playing",
  forfeit: "The Team that forfeited",
};

function surname(name: string): string {
  return name.trim().split(/\s+/).at(-1) || name;
}

function formatScore(score: Adjustment["score"]): string {
  return score ? `${score.serving}-${score.receiving}-${score.server_number}` : "";
}

/**
 * One Adjustment between Rallies in the Rallies panel (ADR 0018): its kind and Team chips, an
 * optional Player, and the corrected score for a Score Correction. Every change is one undo step.
 */
export function AdjustmentRow({
  adjustment,
  issue,
  roster,
  onChange,
}: {
  adjustment: Adjustment;
  issue?: AdjustmentIssue;
  roster: Roster;
  onChange: (change: Partial<Omit<Adjustment, "after_rally">> | null) => void;
}) {
  const label = ADJUSTMENT_KIND_LABELS[adjustment.kind];
  const teams: ChipOption<string>[] = [roster.teamA, roster.teamB].map((team) => {
    const names = teamPlayers(roster, team).map((p) => surname(p.name));
    return {
      value: team,
      label: (
        <>
          <span className={`swatch team-${teamKey(roster, team)}`} />
          {names.join(" / ")}
        </>
      ),
      title: TEAM_TITLE[adjustment.kind],
    };
  });
  const players: ChipOption<string>[] = teamPlayers(roster, adjustment.team_id).map((p) => ({
    value: p.id,
    label: surname(p.name),
    title: p.name,
  }));
  return (
    <fieldset
      className="adj-row"
      aria-label={`${label} after Rally ${adjustment.after_rally}`}
      id={issue?.id}
      tabIndex={issue ? -1 : undefined}
    >
      <div className="adj-head">
        <span className="adj-mark" aria-hidden="true">
          ⚑
        </span>
        <ChipGroup
          label="Adjustment kind"
          fact={observed(adjustment.kind)}
          options={KIND_CHIPS}
          onChoose={(kind) => kind && onChange({ kind })}
        />
        <button
          type="button"
          className="adj-delete"
          title={`Delete this ${label} (⌘Z to undo)`}
          aria-label={`Delete ${label}`}
          onClick={() => onChange(null)}
        >
          ×
        </button>
      </div>
      <ChipGroup
        label="Team"
        fact={observed(adjustment.team_id)}
        options={teams}
        onChoose={(team_id) => team_id && onChange({ team_id })}
      />
      <ChipGroup
        label="Player"
        fact={adjustment.player_id ? observed(adjustment.player_id) : UNKNOWN}
        options={players}
        onChoose={(player_id) => onChange({ player_id })}
      />
      {adjustment.kind === "score_correction" && (
        <CorrectedScore
          key={formatScore(adjustment.score)}
          score={adjustment.score ?? null}
          onSave={(score) => onChange({ score })}
        />
      )}
      {issue && <RuleIssueBadge issue={issue} />}
    </fieldset>
  );
}

function CorrectedScore({
  score,
  onSave,
}: {
  score: Adjustment["score"];
  onSave: (score: NonNullable<Adjustment["score"]>) => void;
}) {
  const [text, setText] = useState(formatScore(score));
  const parsed = parseScore(text);
  const commit = () => {
    if (parsed) onSave(parsed);
    else setText(formatScore(score));
  };
  return (
    <label className="adj-score">
      Corrected score
      <input
        className="mono"
        value={text}
        aria-invalid={parsed === null}
        placeholder="4-2-1"
        title="Serving score, receiving score, server number"
        onChange={(event) => setText(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Enter") commit();
          if (event.key === "Escape") setText(formatScore(score));
        }}
      />
    </label>
  );
}
