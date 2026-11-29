import type { Match } from "../api/client";
import { annotationComplete } from "../lib/rallyProgress";
import type { Workspace } from "../lib/workspaces";
import { normalizeName } from "./nameMatching";
import { franchisesLabel, isActiveFootageJob, teamsLabel, videoPill } from "./teams";

export const STAGES = ["video", "calibrate", "annotate", "review", "done"] as const;
export type MatchStage = (typeof STAGES)[number];
export const STAGE_FILTERS = ["all", ...STAGES] as const;
export type StageFilter = (typeof STAGE_FILTERS)[number];

export const STAGE_LABELS: Record<StageFilter, string> = {
  all: "All",
  video: "Needs video",
  calibrate: "Calibrate",
  annotate: "Annotate",
  review: "Review",
  done: "Done",
};

type CalibrateProgress = Pick<Match, "total_segments" | "mapped_segments" | "tracked_segments">;

/** Calibrate is done once the Match has Play Segments and every one is mapped and tracked. */
export function calibrateDone(match: CalibrateProgress): boolean {
  const total = match.total_segments;
  return total > 0 && match.mapped_segments === total && match.tracked_segments === total;
}

export function calibrateProgress(match: CalibrateProgress): string {
  const total = match.total_segments;
  return `${match.mapped_segments}/${total} mapped · ${match.tracked_segments}/${total} tracked`;
}

export function pipeline(match: Match) {
  const steps = [
    { stage: "video", label: "Video", done: match.video_status === "ready" },
    {
      stage: "calibrate",
      label: "Calibrate",
      done: calibrateDone(match),
      detail: calibrateProgress(match),
    },
    {
      stage: "annotate",
      label: "Annotate",
      done: annotationComplete(match.done_rallies, match.total_rallies),
    },
  ] as const;
  return match.annotation_mode === "assisted"
    ? [...steps, { stage: "review", label: "Review", done: match.reviewed } as const]
    : steps;
}

export function matchStage(match: Match): MatchStage {
  return pipeline(match).find((step) => !step.done)?.stage ?? "done";
}

export interface HomeMatch {
  match: Match;
  stage: MatchStage;
}

export interface PrimaryAction {
  label: string;
  workspace: Workspace;
  disabled?: boolean;
  resume?: true;
}

function annotationStarted(match: Match): boolean {
  return (
    match.done_rallies > 0 ||
    match.in_progress_rallies > 0 ||
    match.operator_time.annotate_seconds > 0
  );
}

export function primaryAction({ match, stage }: HomeMatch): PrimaryAction {
  switch (stage) {
    case "video":
      if (isActiveFootageJob(match.footage_job?.state)) {
        return { label: videoPill(match).label, workspace: "annotate", disabled: true };
      }
      if (match.footage_job?.state === "error")
        return { label: "Retry fetch", workspace: "annotate" };
      return {
        label: match.video_status === "not_converted" ? "Convert video" : "Fetch video",
        workspace: "annotate",
      };
    case "calibrate":
      return { label: "Calibrate", workspace: "calibrate" };
    case "annotate":
      return {
        label: annotationStarted(match) ? "Resume" : "Annotate",
        workspace: "annotate",
        resume: true,
      };
    case "review":
      return { label: "Review", workspace: "review" };
    case "done":
      return { label: "Report", workspace: "report" };
  }
}

/** With no recorded work, continue the newest unfinished Match in the list's date order. */
export function pickContinue(items: readonly HomeMatch[]): HomeMatch | undefined {
  let result: HomeMatch | undefined;
  let latest = -Infinity;
  for (const item of items) {
    if (item.stage === "done") continue;
    const workedAt =
      item.match.last_worked_at === null ? -Infinity : Date.parse(item.match.last_worked_at);
    if (!result || workedAt > latest) {
      result = item;
      latest = workedAt;
    }
  }
  return result;
}

export function filterByName(items: HomeMatch[], query: string): HomeMatch[] {
  const words = normalizeName(query).split(" ");
  if (!words[0]) return items;
  return items.filter(({ match }) => {
    const names = normalizeName(
      [match.tournament, teamsLabel(match), franchisesLabel(match)].join(" "),
    );
    return words.every((word) => names.includes(word));
  });
}

interface TournamentGroup {
  id: string;
  name: string;
  firstDate: string | null;
  lastDate: string | null;
  items: HomeMatch[];
}

/** Keep the server's date order within each group and use every Match for the date range. */
export function groupByTournament(all: HomeMatch[], visible: HomeMatch[]): TournamentGroup[] {
  const groups = new Map<string, TournamentGroup>();
  for (const { match } of all) {
    const { tournament_id: id, tournament: name, date } = match;
    const group = groups.get(id) ?? { id, name, firstDate: null, lastDate: null, items: [] };
    if (date !== null) {
      if (group.firstDate === null || date < group.firstDate) group.firstDate = date;
      if (group.lastDate === null || date > group.lastDate) group.lastDate = date;
    }
    groups.set(id, group);
  }
  const visibleGroups = new Set<TournamentGroup>();
  for (const item of visible) {
    const group = groups.get(item.match.tournament_id)!;
    group.items.push(item);
    visibleGroups.add(group);
  }
  return [...visibleGroups];
}
