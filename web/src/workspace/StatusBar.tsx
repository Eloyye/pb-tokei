import type { ReactNode } from "react";
import { type MatchDetail, STALE_MATCH_MESSAGE } from "../api/client";
import type { DerivedJob } from "../lib/derivedWork";
import { FPS, formatLength } from "../lib/frames";
import {
  formatActiveTime,
  formatRatio,
  operatorRatio,
  operatorTimeTitle,
  ratioClassName,
} from "../lib/operatorTime";
import type { IssueCounts } from "../lib/ruleChecks";
import type { SaveStatus } from "../lib/saveQueue";
import type { OperatorWorkspace } from "../lib/workspaces";
import type { PositionMatch } from "../lib/positions";
import { useOpenHelp } from "../shell/help";
import { MatchSwitchLink } from "../shell/MatchSwitchLink";
import { DerivedWorkIndicator } from "./DerivedWorkIndicator";
import { type StatusKind, StatusMark } from "./StatusMark";
import { useOperatorTime } from "./useOperatorTime";

const SAVE_LABELS: Record<SaveStatus["state"], string> = {
  saved: "Saved",
  saving: "Saving…",
  retrying: "Save failed, retrying",
  refused: "Save refused",
};

const SAVE_STATUS_MARK: Record<SaveStatus["state"], StatusKind> = {
  saved: "done",
  saving: "running",
  retrying: "failed",
  refused: "failed",
};

/**
 * Save state, the derived work an edit set off, the current hint, operator time, and the shortcut button.
 * On a Franchise Match's Game 4, it also warns when one Franchise already won Games 1-3, and in any
 * of its Matches it warns while the playhead is in another one, which `wrongMatch` names.
 */
export function StatusBar({
  message,
  saveStatus,
  derivedJobs,
  match,
  workspace,
  wrongMatch,
  issueCounts,
  onNextIssue,
  reviewAction,
}: {
  message: string;
  saveStatus: SaveStatus;
  derivedJobs: DerivedJob[];
  match: Pick<
    MatchDetail,
    | "id"
    | "video_status"
    | "operator_time"
    | "annotation_mode"
    | "broadcast_seconds"
    | "assisted_ratio_budget"
    | "swept_by"
    | "franchise_position"
  >;
  workspace: OperatorWorkspace;
  wrongMatch?: PositionMatch | null;
  issueCounts?: IssueCounts;
  onNextIssue?: () => void;
  reviewAction?: ReactNode;
}) {
  const openHelp = useOpenHelp();
  const failed = saveStatus.state === "retrying" || saveStatus.state === "refused";
  const stale = saveStatus.state === "refused" && saveStatus.error === STALE_MATCH_MESSAGE;
  const { time, idle } = useOperatorTime(match, workspace);
  const ratio = operatorRatio(time.active_seconds, match.broadcast_seconds);
  const budget =
    match.annotation_mode === "assisted" || workspace === "review"
      ? match.assisted_ratio_budget
      : null;
  const budgetLabel = formatRatio(budget);
  const length =
    match.broadcast_seconds === null
      ? "broadcast length unavailable"
      : formatLength(match.broadcast_seconds * FPS);
  const showIssues = workspace !== "calibrate" && issueCounts !== undefined;
  const totalIssues = showIssues ? issueCounts.red + issueCounts.amber : 0;
  return (
    <footer className="statusbar">
      <output
        className={`save-state ${saveStatus.state}`}
        title={"error" in saveStatus ? saveStatus.error : undefined}
      >
        <StatusMark kind={SAVE_STATUS_MARK[saveStatus.state]} decorative />
        {SAVE_LABELS[saveStatus.state]}
        {failed && "error" in saveStatus && `: ${saveStatus.error}`}
        {stale && (
          <button type="button" className="sb-reload" onClick={() => window.location.reload()}>
            Reload
          </button>
        )}
      </output>
      {saveStatus.state === "saved" && <DerivedWorkIndicator jobs={derivedJobs} />}
      {wrongMatch && (
        <span className="sb-wrong-match">
          <output>
            ⚠ This is Game {wrongMatch.position}, but Game {match.franchise_position} is open.
          </output>
          <MatchSwitchLink target={wrongMatch} workspace={workspace}>
            Switch to Game {wrongMatch.position}
          </MatchSwitchLink>
        </span>
      )}
      <span className="message">{message}</span>
      <span
        className={`mono active-time${idle ? " idle" : ""}`}
        title={`${operatorTimeTitle(time)}${idle ? " (paused — idle)" : ""}`}
      >
        Active {formatActiveTime(time.active_seconds)}
      </span>
      <span
        className={`mono ${ratioClassName(ratio, budget)}`}
        title={`Operator minutes ÷ broadcast minutes (${length})${budget !== null ? ` · Assisted budget ${budgetLabel}` : ""}`}
      >
        Ratio {formatRatio(ratio)}
        {budget !== null && ratio !== null && ` / ${budgetLabel}`}
      </span>
      {match.swept_by && (
        <span
          className="sb-swept"
          title="A Franchise that wins Games 1-3 has won the Franchise Match, so Game 4 is not played. Check this Match belongs here."
        >
          ⚠ {match.swept_by} won Games 1-3: Game 4 is not played at 3-0
        </span>
      )}
      {showIssues && (
        <span>
          <button
            type="button"
            className="sb-issues"
            title={
              totalIssues > 0
                ? "Jump to next rule issue (F8; Shift+F8 for previous)"
                : "No rule issues in this Match (F8)"
            }
            onClick={onNextIssue}
          >
            {totalIssues === 0 && <StatusMark kind="done" decorative />}
            {issueCounts.red > 0 && <span className="sb-red">● {issueCounts.red}</span>}
            {issueCounts.amber > 0 && <span className="sb-amber">● {issueCounts.amber}</span>}
            <span>{totalIssues === 0 ? "No issues" : totalIssues === 1 ? "issue" : "issues"}</span>
          </button>
        </span>
      )}
      {reviewAction}
      <span>
        <button type="button" onClick={openHelp}>
          <kbd>?</kbd> shortcuts
        </button>
      </span>
    </footer>
  );
}
