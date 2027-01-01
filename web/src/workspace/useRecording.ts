import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import {
  ApiError,
  type Calibration,
  type CalibrationOut,
  type CameraView,
  type FranchisePosition,
  type Game,
  getCalibrations,
  getGames,
  getPlayerAnchors,
  getPlaySegments,
  getTeamEnds,
  getTabRallyLog,
  isRetryable,
  isStaleMatchError,
  type PlayerAnchor,
  type PlaySegment,
  replaceCalibrations,
  replaceGames,
  replacePlayerAnchors,
  replacePlaySegments,
  replaceTeamEnds,
  STALE_MATCH_MESSAGE,
  type TeamEnd,
  toCalibration,
} from "../api/client";
import { commit, type History, redo, startHistory, undo } from "../lib/history";
import type { PlayerEdit } from "../lib/players";
import { handOverGames, type MatchGames, numberByPosition, separateGames } from "../lib/positions";
import { renumberGames } from "../lib/rallyLog";
import { withRetries } from "../lib/retry";
import { combineStatus, createSaveQueue, type SaveQueue, type SaveStatus } from "../lib/saveQueue";
import { reportSaveStatus } from "../lib/unsavedChanges";
import { type CalibrationEdit, fitKey } from "../lib/calibrations";
import { followStart, type PendingSegment, type SegmentEdit } from "../lib/segments";

/**
 * A Match's Play Segments, Calibrations, Player anchors, Team ends, and Games (Rallies, Shots,
 * Observation Gaps): editable with one undo history.
 */
export interface Recording {
  segments: PlaySegment[];
  calibrations: Calibration[];
  anchors: PlayerAnchor[];
  teamEnds: TeamEnd[];
  games: Game[];
}

/** One of the Matches edited together. Its Position in their Franchise Match names its Games. */
export interface RecordingMatch {
  matchId: string;
  position: FranchisePosition | null;
  /** Saving its Games clears its Review. */
  reviewed?: boolean;
}

type Recordings = Readonly<Record<string, Recording>>;

export interface RecordingState {
  /** The active Match's, null until loaded. */
  recording: Recording | null;
  /** Every Match's, by its id, null until loaded. */
  recordings: Recordings | null;
  /** A Match's Games as the Rally Log has them, where every Match numbers its own from 1. */
  storedGames: (matchId: string) => Game[];
  pending: PendingSegment | null;
  /** The last edit's hint, or a load error. */
  message: string | null;
  saveStatus: SaveStatus;
  /** Save state for the inputs to Camera Motion and Player Tracking. */
  trackingSaveStatus: SaveStatus;
  /**
   * Server fits keyed by `fitKey`. A segment edit hides off-reference fits until they are
   * refreshed. `currentFit` also checks that the fitted Landmarks match the edit.
   */
  fits: Map<string, CalibrationOut>;
  /** A segment edit left off-reference fits stale and their refresh hasn't failed. */
  fitsRefreshing: boolean;
  fitRefreshError: string | null;
}

/** Edits go to the active Match unless they name another. */
export interface RecordingControls {
  /** Applies a segment edit from `lib/segments` to the current segments and pending segment. */
  editSegments(
    edit: (segments: PlaySegment[], pending: PendingSegment | null) => SegmentEdit,
  ): void;
  /** Applies a Calibration edit from `lib/calibrations` to the current Calibrations. */
  editCalibrations(edit: (calibrations: Calibration[]) => CalibrationEdit, matchId?: string): void;
  /** Applies a Player anchor / `team_ends` edit from `lib/players`. */
  editPlayers(
    edit: (anchors: PlayerAnchor[], teamEnds: TeamEnd[]) => PlayerEdit,
  ): PlayerEdit | null;
  /**
   * Applies a Rally Log edit (`lib/annotate`) to the Games, returning its result. Edits that
   * leave the Games as they were record nothing.
   */
  editGames<R extends { games: Game[]; message: string }>(
    edit: (games: Game[]) => R,
    matchId?: string,
  ): R | null;
  /** Replaces the Games of several Matches, by Match id, as a single undo step. */
  replaceMatchGames(games: Readonly<Record<string, Game[]>>, message: string): void;
  /** Applies one edit across the whole Recording as a single undo step. */
  editRecording(edit: (recording: Recording) => { recording: Recording; message: string }): void;
  cancelPending(): void;
  /** Shows a hint in the status bar. */
  notify(message: string): void;
  retryCalibrationFits(): void;
  settleGameSaves(matchId?: string): Promise<void>;
  undo(): void;
  redo(): void;
}

const VIEWS: CameraView[] = ["main", "sideline"];

function hasOffReferenceLandmarks(calibration: Calibration): boolean {
  return Object.values(calibration.landmarks).some(
    (point) => point.frame !== calibration.reference_frame,
  );
}

interface Queues {
  segments: SaveQueue<PlaySegment[]>;
  calibrations: Record<CameraView, SaveQueue<Calibration[]>>;
  anchors: SaveQueue<PlayerAnchor[]>;
  teamEnds: SaveQueue<TeamEnd[]>;
  games: SaveQueue<Game[]>;
}

interface MatchQueues {
  queues: Queues;
  tracking: SaveQueue<never>[];
  all: SaveQueue<never>[];
}

interface MatchFits {
  fits: Map<string, CalibrationOut>;
  /** False once a segment edit may have left off-reference fits stale. */
  matchSegments: boolean;
  error: string | null;
}

const NO_FITS: MatchFits = { fits: new Map(), matchSegments: true, error: null };
const SAVED: SaveStatus = { state: "saved" };

/** One Match's Recording, as `useRecordings` keeps several. */
export function useRecording(
  matchId: string,
  onProgressSaved?: (matchId: string) => void,
): [RecordingState, RecordingControls] {
  return useRecordings([{ matchId, position: null }], matchId, null, onProgressSaved);
}

/**
 * Loads the Recordings of the Matches worked on together (a Franchise Match's, on one video) and
 * keeps them editable. Every change is recorded in one undo history and autosaved to its own Match,
 * each list in its own queue so saves never land out of order. Matches annotated one at a time are
 * first brought into one order of Games (`handOverGames`, `separateGames`).
 */
export function useRecordings(
  matches: readonly RecordingMatch[],
  activeId: string,
  lastFrame: number | null,
  onProgressSaved?: (matchId: string) => void,
): [RecordingState, RecordingControls] {
  const [history, setHistory] = useState<History<Recordings> | null>(null);
  const [pendingState, setPendingState] = useState<{
    matchId: string;
    segment: PendingSegment;
  } | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [{ saveStatus, tracking }, setSaveStatuses] = useState<{
    saveStatus: SaveStatus;
    tracking: Readonly<Record<string, SaveStatus>>;
  }>({ saveStatus: SAVED, tracking: {} });
  const [allFits, setAllFits] = useState<Readonly<Record<string, MatchFits>>>({});
  // Key handlers run outside render, so they read the latest state from refs.
  const historyRef = useRef<History<Recordings> | null>(null);
  const pendingRef = useRef<typeof pendingState>(null);
  const queuesRef = useRef<Map<string, MatchQueues> | null>(null);
  // Games shown with other numbers or frames than the Rally Log has, until an edit saves them.
  const [stored] = useState(() => new WeakMap<Game[], Game[]>());
  const toStored = (games: Game[]) => stored.get(games) ?? renumberGames(games);
  const progressSaved = useEffectEvent((matchId: string, rallyLog: string | null) => {
    if (getTabRallyLog() === rallyLog) onProgressSaved?.(matchId);
  });
  const changeFits = (matchId: string, change: (fits: MatchFits) => MatchFits) =>
    setAllFits((previous) => ({ ...previous, [matchId]: change(previous[matchId] ?? NO_FITS) }));

  const videoEnd = useEffectEvent(() => lastFrame);
  /**
   * Saves a hand-over, which no operator asked for, so that no Game is ever lost: a Match gives its
   * Games up only once the Matches they went to have saved them. Until then the Rally Log has them
   * twice, and the next load hands them over again. Returns the Positions whose Review it clears.
   */
  const saveHandover = useEffectEvent((before: Recordings, after: Recordings): number[] => {
    const changed = Object.entries(after).flatMap(([matchId, { games }]) => {
      const was = before[matchId]!.games;
      const queue = queuesRef.current?.get(matchId)?.queues.games;
      if (!queue || toStored(was) === toStored(games)) return [];
      return [{ matchId, games, queue, givesUp: games.length < was.length }];
    });
    const receivers = changed.filter(({ givesUp }) => !givesUp);
    for (const { queue, games } of receivers) queue.push(games);
    void Promise.all(receivers.map(({ queue }) => queue.settled())).then(() => {
      if (receivers.some(({ queue }) => queue.status().state !== "saved")) return;
      for (const { matchId, games, queue, givesUp } of changed) {
        // An undo or a later edit has already saved its own Games.
        const current = historyRef.current?.present[matchId]?.games;
        if (givesUp && current === games) queue.push(games);
      }
    });
    return matches.flatMap(({ matchId, position, reviewed }) =>
      reviewed && position !== null && changed.some((change) => change.matchId === matchId)
        ? [position]
        : [],
    );
  });
  // Reloads only when the Matches change, not whenever the caller makes a new list of them.
  const matchKey = JSON.stringify(
    matches.map(({ matchId, position }): RecordingMatch => ({ matchId, position })),
  );
  const openMatches = useMemo(() => JSON.parse(matchKey) as RecordingMatch[], [matchKey]);
  useEffect(() => {
    const end = videoEnd();
    let cancelled = false;
    const saveStatusOwner = {};
    const byMatch = new Map<string, MatchQueues>();
    const everyQueue = () => [...byMatch.values()].flatMap(({ all }) => all);
    const onStatus = () => {
      const combined = combineStatus(everyQueue().map((q) => q.status()));
      reportSaveStatus(saveStatusOwner, combined);
      if (cancelled) return;
      setSaveStatuses({
        saveStatus: combined,
        tracking: Object.fromEntries(
          [...byMatch].map(([id, queues]) => [
            id,
            combineStatus(queues.tracking.map((q) => q.status())),
          ]),
        ),
      });
    };
    const queue = <T>(save: (value: T) => Promise<unknown>) =>
      createSaveQueue(
        async (value: T) => {
          try {
            return await save(value);
          } catch (error) {
            if (isStaleMatchError(error)) {
              throw new ApiError(
                error instanceof ApiError ? error.status : 409,
                STALE_MATCH_MESSAGE,
              );
            }
            throw error;
          }
        },
        { retryable: isRetryable, onStatus },
      );
    const openQueues = (matchId: string): MatchQueues => {
      // A view's saved Calibrations come back fitted; their fits replace that view's.
      const saveCalibrations = async (view: CameraView, list: Calibration[]) => {
        const rallyLog = getTabRallyLog();
        const saved = await replaceCalibrations(matchId, view, list);
        progressSaved(matchId, rallyLog);
        if (cancelled) return;
        setAllFits((previous) => {
          const current = previous[matchId] ?? NO_FITS;
          const next = new Map([...current.fits].filter(([, fit]) => fit.camera_view !== view));
          for (const fit of saved) next.set(fitKey(fit), fit);
          return { ...previous, [matchId]: { ...current, fits: next } };
        });
      };
      const queues: Queues = {
        segments: queue((segments: PlaySegment[]) => replacePlaySegments(matchId, segments)),
        calibrations: {
          main: queue((list: Calibration[]) => saveCalibrations("main", list)),
          sideline: queue((list: Calibration[]) => saveCalibrations("sideline", list)),
        },
        anchors: queue((anchors: PlayerAnchor[]) => replacePlayerAnchors(matchId, anchors)),
        teamEnds: queue((teamEnds: TeamEnd[]) => replaceTeamEnds(matchId, teamEnds)),
        games: queue(async (games: Game[]) => {
          const rallyLog = getTabRallyLog();
          await replaceGames(matchId, stored.get(games) ?? renumberGames(games));
          progressSaved(matchId, rallyLog);
        }),
      };
      const trackingQueues = [
        queues.segments,
        ...VIEWS.map((view) => queues.calibrations[view]),
        queues.anchors,
        queues.teamEnds,
      ];
      // Games save the Rally Log's manually recorded facts, including Shot snapshots.
      return { queues, tracking: trackingQueues, all: [...trackingQueues, queues.games] };
    };
    for (const { matchId } of openMatches) byMatch.set(matchId, openQueues(matchId));
    queuesRef.current = byMatch;

    const load = async ({ matchId }: RecordingMatch) => {
      const [segments, calibrations, anchors, teamEnds, games] = await Promise.all([
        getPlaySegments(matchId),
        getCalibrations(matchId),
        getPlayerAnchors(matchId),
        getTeamEnds(matchId),
        getGames(matchId),
      ]);
      return { segments, calibrations, anchors, teamEnds, games };
    };
    // The Rally Log answers 503 while another request holds the file; that passes, so retry.
    Promise.all(
      openMatches.map((match) => withRetries(() => load(match), { retryable: isRetryable })),
    ).then(
      (loaded) => {
        if (cancelled) return;
        const original = openMatches.map((match, i) => ({
          ...match,
          games: numberByPosition(loaded[i]!.games, match.position),
        }));
        const recordingsWith = (list: readonly MatchGames[]): Recordings =>
          Object.fromEntries(
            list.map(({ matchId, games }, i) => {
              const { calibrations, ...rest } = loaded[i]!;
              return [
                matchId,
                { ...rest, calibrations: calibrations.map(toCalibration), games: games as Game[] },
              ];
            }),
          );
        original.forEach(({ games }, i) => stored.set(games, loaded[i]!.games));
        /** Shown Games that a hand-over didn't change still stand for what the Rally Log has. */
        const separated = (list: readonly MatchGames[]) => {
          if (list.length < 2) return list;
          return separateGames(list, end).map((match, i) => {
            const games = match.games as Game[];
            if (list[i]!.games === original[i]!.games) stored.set(games, loaded[i]!.games);
            return { ...match, games };
          });
        };
        const before = recordingsWith(separated(original));
        let start = startHistory(before);
        if (original[0]?.position !== null) {
          const { matches: handed, moved, kept } = handOverGames(original, end);
          if (moved.length > 0) {
            const after = recordingsWith(separated(handed));
            start = commit(start, after);
            const unreviewed = saveHandover(before, after);
            const review =
              unreviewed.length > 0
                ? `; ${gameNumbers(unreviewed)} ${unreviewed.length === 1 ? "needs" : "need"} Review again`
                : "";
            setMessage(
              `${gameNumbers(moved)} marked inside another Game now ${moved.length === 1 ? "has its" : "have their"} own (⌘Z to undo)${review}`,
            );
          } else if (kept.length > 0) {
            setMessage(
              `${gameNumbers(kept)} can't be separated yet: each needs a Match of its own, and no Rallies saved with another Game's Players`,
            );
          }
        }
        historyRef.current = start;
        setHistory(start);
        setAllFits(
          Object.fromEntries(
            openMatches.map(({ matchId }, i) => [
              matchId,
              {
                ...NO_FITS,
                fits: new Map(loaded[i]!.calibrations.map((fit) => [fitKey(fit), fit])),
              },
            ]),
          ),
        );
      },
      (error: unknown) => {
        if (!cancelled) setMessage(`Couldn't load the Rally Log: ${errorMessage(error)}`);
      },
    );
    return () => {
      cancelled = true;
      const allQueues = everyQueue();
      for (const q of allQueues) q.close();
      // A closing queue still flushes its latest value; Rally Log switches and beforeunload wait for it.
      if (allQueues.some((q) => q.status().state !== "saved")) {
        reportSaveStatus(saveStatusOwner, { state: "saving" });
      }
      void Promise.all(allQueues.map((q) => q.settled())).then(() =>
        reportSaveStatus(saveStatusOwner, null),
      );
    };
  }, [openMatches, stored]);

  // Kept: rule checks are computed from it, and a new identity would rerun them on every frame.
  const present = history?.present;
  const storedGames = useCallback(
    (matchId: string) => {
      const games = present?.[matchId]?.games ?? [];
      return stored.get(games) ?? renumberGames(games);
    },
    [present, stored],
  );
  const active = history?.present[activeId] ?? null;
  const { segments: currentSegments, calibrations: currentCalibrations } = active ?? {};
  const {
    fits,
    matchSegments: fitsMatchSegments,
    error: fitRefreshError,
  } = allFits[activeId] ?? NO_FITS;
  const trackingSaveStatus = tracking[activeId] ?? SAVED;
  // A segment boundary can change which off-reference Landmarks register to the reference frame.
  const fitsRefreshing =
    !fitsMatchSegments &&
    fitRefreshError === null &&
    currentCalibrations?.some(hasOffReferenceLandmarks) === true;
  useEffect(() => {
    if (!fitsRefreshing || trackingSaveStatus.state !== "saved") return;
    let cancelled = false;
    const isCurrent = () => {
      const current = historyRef.current?.present[activeId];
      return (
        !cancelled &&
        current?.segments === currentSegments &&
        current?.calibrations === currentCalibrations
      );
    };
    void withRetries(() => getCalibrations(activeId), { retryable: isRetryable }).then(
      (updated) => {
        if (!isCurrent()) return;
        setAllFits((previous) => ({
          ...previous,
          [activeId]: {
            ...(previous[activeId] ?? NO_FITS),
            fits: new Map(updated.map((fit) => [fitKey(fit), fit])),
            matchSegments: true,
          },
        }));
      },
      (error: unknown) => {
        if (!isCurrent()) return;
        const reason = `Couldn't refresh Calibration fits (${errorMessage(error)})`;
        setAllFits((previous) => ({
          ...previous,
          [activeId]: { ...(previous[activeId] ?? NO_FITS), error: reason },
        }));
        setMessage(reason);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [activeId, currentSegments, currentCalibrations, fitsRefreshing, trackingSaveStatus.state]);
  const currentFits = fitsMatchSegments
    ? fits
    : new Map([...fits].filter(([, fit]) => !hasOffReferenceLandmarks(fit)));

  const saveChanges = (matchId: string, before: Recording, after: Recording) => {
    const queues = queuesRef.current?.get(matchId)?.queues;
    if (!queues) return;
    const segmentsChanged = before.segments !== after.segments;
    if (segmentsChanged || before.calibrations !== after.calibrations) {
      changeFits(matchId, (current) => ({
        ...current,
        error: null,
        matchSegments: current.matchSegments && !segmentsChanged,
      }));
    }
    if (segmentsChanged) queues.segments.push(after.segments);
    for (const view of VIEWS) {
      const list = ofView(after.calibrations, view);
      if (JSON.stringify(ofView(before.calibrations, view)) !== JSON.stringify(list)) {
        queues.calibrations[view].push(list);
      }
    }
    if (before.anchors !== after.anchors) queues.anchors.push(after.anchors);
    if (before.teamEnds !== after.teamEnds) queues.teamEnds.push(after.teamEnds);
    if (before.games !== after.games) queues.games.push(after.games);
  };

  const update = (next: History<Recordings>) => {
    const previous = historyRef.current;
    historyRef.current = next;
    setHistory(next);
    if (!previous || !queuesRef.current) return;
    for (const [matchId, after] of Object.entries(next.present)) {
      const before = previous.present[matchId];
      if (before && before !== after) saveChanges(matchId, before, after);
    }
  };

  const recordingOf = (matchId = activeId) => historyRef.current?.present[matchId] ?? null;
  const change = (matchId: string, recording: Recording) => {
    const current = historyRef.current;
    if (!current) return;
    const position = matches.find((match) => match.matchId === matchId)?.position ?? null;
    const games = position === null ? recording.games : numberByPosition(recording.games, position);
    const next = games === recording.games ? recording : { ...recording, games };
    update(commit(current, { ...current.present, [matchId]: next }));
  };

  const setPendingSegment = (segment: PendingSegment | null) => {
    const next = segment && { matchId: activeId, segment };
    pendingRef.current = next;
    setPendingState(next);
  };
  const pendingOf = (state: typeof pendingState) =>
    state?.matchId === activeId ? state.segment : null;

  const editSegments: RecordingControls["editSegments"] = (edit) => {
    const current = recordingOf();
    if (!current) return;
    const result = edit(current.segments, pendingOf(pendingRef.current));
    setPendingSegment(result.pending);
    setMessage(result.message);
    if (result.segments === current.segments) return;
    change(activeId, {
      ...current,
      segments: result.segments,
      calibrations: result.startMoved
        ? followStart(current.calibrations, result.startMoved)
        : current.calibrations,
    });
  };

  const editCalibrations: RecordingControls["editCalibrations"] = (edit, matchId = activeId) => {
    const current = recordingOf(matchId);
    if (!current) return;
    const result = edit(current.calibrations);
    setMessage(result.message);
    if (result.calibrations === current.calibrations) return;
    change(matchId, { ...current, calibrations: result.calibrations });
  };

  const editPlayers: RecordingControls["editPlayers"] = (edit) => {
    const current = recordingOf();
    if (!current) return null;
    const result = edit(current.anchors, current.teamEnds);
    setMessage(result.message);
    if (result.anchors === current.anchors && result.teamEnds === current.teamEnds) return result;
    change(activeId, { ...current, anchors: result.anchors, teamEnds: result.teamEnds });
    return result;
  };

  const editGames = <R extends { games: Game[]; message: string }>(
    edit: (games: Game[]) => R,
    matchId = activeId,
  ): R | null => {
    const current = recordingOf(matchId);
    if (!current) return null;
    const result = edit(current.games);
    setMessage(result.message);
    if (result.games !== current.games) change(matchId, { ...current, games: result.games });
    return result;
  };

  const replaceMatchGames: RecordingControls["replaceMatchGames"] = (games, hint) => {
    const current = historyRef.current;
    if (!current) return;
    setMessage(hint);
    const changed = Object.entries(games).map(([matchId, list]) => [
      matchId,
      { ...current.present[matchId]!, games: list },
    ]);
    update(commit(current, { ...current.present, ...Object.fromEntries(changed) }));
  };

  const editRecording: RecordingControls["editRecording"] = (edit) => {
    const current = recordingOf();
    if (!current) return;
    const result = edit(current);
    setMessage(result.message);
    change(activeId, result.recording);
  };

  const cancelPending = () => {
    if (!pendingOf(pendingRef.current)) return;
    setPendingSegment(null);
    setMessage("Pending Play Segment dropped");
  };

  /** Steps through the history, naming the other Games it changed: they may be off screen. */
  const stepHistory = (next: History<Recordings>, hint: string) => {
    const before = historyRef.current!.present;
    const others = matches.flatMap(({ matchId, position }) =>
      matchId !== activeId && position !== null && before[matchId] !== next.present[matchId]
        ? [position]
        : [],
    );
    update(next);
    setMessage(others.length > 0 ? `${hint} in ${gameNumbers(others)}` : hint);
  };

  const undoEdit = () => {
    const current = historyRef.current;
    if (!current) return;
    if (current.past.length === 0) return setMessage("Nothing to undo");
    stepHistory(undo(current), "Undone");
  };

  const redoEdit = () => {
    const current = historyRef.current;
    if (!current) return;
    if (current.future.length === 0) return setMessage("Nothing to redo");
    stepHistory(redo(current), "Redone");
  };

  const controls: RecordingControls = {
    editSegments,
    editCalibrations,
    editPlayers,
    editGames,
    replaceMatchGames,
    editRecording,
    cancelPending,
    notify: setMessage,
    retryCalibrationFits: () => {
      changeFits(activeId, (current) => ({ ...current, error: null }));
      setMessage((current) => (current === fitRefreshError ? null : current));
    },
    settleGameSaves: (matchId = activeId) =>
      queuesRef.current?.get(matchId)?.queues.games.settled() ?? Promise.resolve(),
    undo: undoEdit,
    redo: redoEdit,
  };

  return [
    {
      recording: active,
      recordings: history?.present ?? null,
      storedGames,
      pending: pendingOf(pendingState),
      message,
      saveStatus,
      trackingSaveStatus,
      fits: currentFits,
      fitsRefreshing,
      fitRefreshError,
    },
    controls,
  ];
}

function ofView(calibrations: Calibration[], view: CameraView): Calibration[] {
  return calibrations.filter((c) => c.camera_view === view);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** "Game 2", "Games 2 and 3" or "Games 2, 3 and 4". */
function gameNumbers(numbers: readonly number[]): string {
  const sorted = numbers.toSorted((a, b) => a - b);
  const last = sorted.at(-1);
  return sorted.length === 1
    ? `Game ${last}`
    : `Games ${sorted.slice(0, -1).join(", ")} and ${last}`;
}
