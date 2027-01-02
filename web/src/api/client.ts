import createClient from "openapi-fetch";
import type { components, operations, paths } from "./schema";

const api = createClient<paths>();
const RALLY_LOG_HEADER = "X-Rally-Log";

/**
 * The Rally Log this tab loaded its data from, named in every request so that once the app has
 * switched Rally Log (in another tab, say) the server answers 409 instead of reading or saving
 * the wrong file. Null until the tab learns which Rally Log is open.
 */
let tabRallyLog: string | null = null;
const tabRallyLogListeners = new Set<() => void>();

api.use({
  onRequest({ request }) {
    if (tabRallyLog !== null && !request.headers.has(RALLY_LOG_HEADER)) {
      request.headers.set(RALLY_LOG_HEADER, encodeURIComponent(tabRallyLog));
    }
    return request;
  },
});

export function getTabRallyLog(): string | null {
  return tabRallyLog;
}

export function subscribeTabRallyLog(listener: () => void): () => void {
  tabRallyLogListeners.add(listener);
  return () => tabRallyLogListeners.delete(listener);
}

function setTabRallyLog(path: string | null) {
  if (path === tabRallyLog) return;
  tabRallyLog = path;
  for (const listener of tabRallyLogListeners) listener();
}

const ballModelListeners = new Set<() => void>();

export function subscribeBallModelChange(listener: () => void): () => void {
  ballModelListeners.add(listener);
  return () => {
    ballModelListeners.delete(listener);
  };
}

export function notifyBallModelChanged(): void {
  for (const listener of ballModelListeners) listener();
}

export type RallyLogInfo = Schemas["RallyLogOut"];
export type RecentRallyLog = Schemas["RecentRallyLogOut"];
export type Match = Awaited<ReturnType<typeof listMatches>>[number];
export type MatchDetail = Awaited<ReturnType<typeof getMatch>>;
export type CreateMatchIn = Schemas["CreateMatchIn"];
export type CreateFranchiseMatchIn = Schemas["CreateFranchiseMatchIn"];
export type FranchisePosition = Schemas["FranchisePosition"];
export type UpdateMatchIn = Schemas["UpdateMatchIn"];
export type ReplacePlayerIn = Schemas["ReplacePlayerIn"];
export type UpdatePlayerIn = Schemas["UpdatePlayerIn"];
export type UpdateTournamentIn = Schemas["UpdateTournamentIn"];
export type UpdateFranchiseIn = Schemas["UpdateFranchiseIn"];
export type MergeIn = Schemas["MergeIn"];
export type PlayerEditOut = Schemas["PlayerEditOut"];
export type TournamentEditOut = Schemas["TournamentEditOut"];
export type FranchiseEditOut = Schemas["FranchiseEditOut"];
export type DeletedMatchOut = Schemas["DeletedMatchOut"];
export type Discipline = Schemas["Discipline"];
export type Gender = Schemas["Gender"];
export type Handedness = Schemas["Handedness"];
export type Tour = Schemas["Tour"];
export type Roster = Awaited<ReturnType<typeof getRoster>>;
export type OperatorTime = Schemas["OperatorTimeOut"];
export type OperatorSessionIn = Schemas["OperatorSessionIn"];
export type CloudStorageSettings = Schemas["CloudStorageOut"];
export type CloudStorageCredentials = Schemas["R2Config"];
export type BallModelOption = Schemas["BallModelOptionOut"];
export type BallModelSettings = Schemas["BallModelOut"];
export type CloudGpu = Schemas["CloudGpuOut"];
export type CloudGuardrails = Schemas["CloudGuardrails"];
export type CloudBatchEstimate = Schemas["CloudBatchEstimate"];
export type CloudTrackEstimateIn = Schemas["CloudTrackEstimateIn"];
export type EstimateBasis = Schemas["EstimateBasis"];
export type CloudWorker = Schemas["CloudWorkerOut"];
export type CloudDeploy = Schemas["DeployOut"];
export type ModalToken = Schemas["ModalTokenIn"];
export type WorkerStorageKeys = Schemas["WorkerStorageIn"];

export const STALE_MATCH_MESSAGE = "This Match was edited elsewhere; reload";

export interface ExactNameConflict {
  id: string;
  name: string;
}

function rallyLogHeaders(rallyLog?: string | null): Record<string, string> | undefined {
  const path = rallyLog === undefined ? tabRallyLog : rallyLog;
  return path === null ? undefined : { [RALLY_LOG_HEADER]: encodeURIComponent(path) };
}

/** The Rally Log the app has open. A tab that hasn't loaded one yet takes it as its own. */
export async function getRallyLog(): Promise<RallyLogInfo> {
  const { data, error, response } = await api.GET("/api/rally-log");
  if (data === undefined) throw apiError(response, error);
  if (tabRallyLog === null) setTabRallyLog(data.path);
  return data;
}

/** Switches the app to another Rally Log, or with `create` to a new empty one, for this tab. */
export async function openRallyLog(path: string, create: boolean): Promise<RallyLogInfo> {
  const { data, error, response } = await api.POST("/api/rally-log", { body: { path, create } });
  if (data === undefined) throw apiError(response, error);
  setTabRallyLog(data.path);
  return data;
}

/** Removes a Rally Log from the recent list without touching its file on disk. */
export async function forgetRecentRallyLog(path: string): Promise<RallyLogInfo> {
  const { data, error, response } = await api.DELETE("/api/rally-log/recent", {
    params: { query: { path } },
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

/** Permanently deletes a Rally Log's file from disk and removes it from the recent list. */
export async function deleteRallyLog(path: string): Promise<RallyLogInfo> {
  const { data, error, response } = await api.DELETE("/api/rally-log", {
    params: { query: { path } },
  });
  if (data === undefined) throw apiError(response, error);
  if (data.path !== tabRallyLog) setTabRallyLog(data.path);
  return data;
}

export async function getCloudStorage(signal?: AbortSignal): Promise<CloudStorageSettings> {
  const { data, error, response } = await api.GET("/api/cloud-storage", { signal });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function saveCloudStorage(
  body: CloudStorageCredentials,
): Promise<CloudStorageSettings> {
  const { data, error, response } = await api.PUT("/api/cloud-storage", { body });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function removeCloudStorage(): Promise<CloudStorageSettings> {
  const { data, error, response } = await api.DELETE("/api/cloud-storage");
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function getBallModel(signal?: AbortSignal): Promise<BallModelSettings> {
  const { data, error, response } = await api.GET("/api/ball-model", { signal });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function saveBallModel(model: string): Promise<BallModelSettings> {
  const { data, error, response } = await api.PUT("/api/ball-model", { body: { model } });
  if (data === undefined) throw apiError(response, error);
  notifyBallModelChanged();
  return data;
}

export async function getCloudGpu(signal?: AbortSignal): Promise<CloudGpu> {
  const { data, error, response } = await api.GET("/api/cloud-gpu", { signal });
  if (data === undefined) throw apiError(response, error);
  return data;
}

/** Asks Modal for the worker Secret and the deployed version; takes seconds on a cold worker. */
export async function getCloudWorker(signal?: AbortSignal): Promise<CloudWorker> {
  const { data, error, response } = await api.GET("/api/cloud-gpu/worker", { signal });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function saveModalToken(body: ModalToken): Promise<CloudGpu> {
  const { data, error, response } = await api.PUT("/api/cloud-gpu/modal-token", { body });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function saveCloudGuardrails(body: CloudGuardrails): Promise<CloudGpu> {
  const { data, error, response } = await api.PUT("/api/cloud-gpu/guardrails", { body });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function saveWorkerStorage(body: WorkerStorageKeys): Promise<CloudWorker> {
  const { data, error, response } = await api.PUT("/api/cloud-gpu/worker-storage", { body });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function deployCloudWorker(): Promise<CloudDeploy> {
  const { data, error, response } = await api.POST("/api/cloud-gpu/deploy");
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function listMatches() {
  const { data, error, response } = await api.GET("/api/matches");
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function getRoster(rallyLog: string) {
  const { data, error, response } = await api.GET("/api/roster", {
    headers: { [RALLY_LOG_HEADER]: encodeURIComponent(rallyLog) },
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function createMatch(body: CreateMatchIn, rallyLog: string) {
  const { data, error, response } = await api.POST("/api/matches", {
    body,
    headers: { [RALLY_LOG_HEADER]: encodeURIComponent(rallyLog) },
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function createFranchiseMatch(body: CreateFranchiseMatchIn, rallyLog: string) {
  const { data, error, response } = await api.POST("/api/franchise-matches", {
    body,
    headers: { [RALLY_LOG_HEADER]: encodeURIComponent(rallyLog) },
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function getMatch(
  matchId: string,
  options?: { rallyLog?: string | null; signal?: AbortSignal },
) {
  const { data, error, response } = await api.GET("/api/matches/{match_id}", {
    params: { path: { match_id: matchId } },
    headers: rallyLogHeaders(options?.rallyLog),
    signal: options?.signal,
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function updateMatch(
  matchId: string,
  body: UpdateMatchIn,
  options?: { rallyLog?: string | null },
): Promise<MatchDetail> {
  const { data, error, response } = await api.PATCH("/api/matches/{match_id}", {
    params: { path: { match_id: matchId } },
    body,
    headers: rallyLogHeaders(options?.rallyLog),
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function markMatchReviewed(
  matchId: string,
  games: Game[],
  rallyLog: string | null,
): Promise<void> {
  const { error, response } = await api.PUT("/api/matches/{match_id}/review", {
    params: { path: { match_id: matchId } },
    body: games,
    headers: rallyLogHeaders(rallyLog),
  });
  if (!response.ok) throw apiError(response, error);
}

export async function deleteMatch(
  matchId: string,
  options?: { rallyLog?: string | null },
): Promise<DeletedMatchOut> {
  const { data, error, response } = await api.DELETE("/api/matches/{match_id}", {
    params: { path: { match_id: matchId } },
    headers: rallyLogHeaders(options?.rallyLog),
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function replaceMatchPlayer(
  matchId: string,
  body: ReplacePlayerIn,
  options?: { rallyLog?: string | null },
): Promise<MatchDetail> {
  const { data, error, response } = await api.POST("/api/matches/{match_id}/replace-player", {
    params: { path: { match_id: matchId } },
    body,
    headers: rallyLogHeaders(options?.rallyLog),
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function updatePlayer(
  playerId: string,
  body: UpdatePlayerIn,
  options?: { dryRun?: boolean; rallyLog?: string | null },
): Promise<PlayerEditOut> {
  const { data, error, response } = await api.PATCH("/api/players/{player_id}", {
    params: {
      path: { player_id: playerId },
      query: options?.dryRun ? { dry_run: true } : undefined,
    },
    body,
    headers: rallyLogHeaders(options?.rallyLog),
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function mergePlayer(
  playerId: string,
  body: MergeIn,
  options?: { dryRun?: boolean; rallyLog?: string | null },
): Promise<PlayerEditOut> {
  const { data, error, response } = await api.POST("/api/players/{player_id}/merge", {
    params: {
      path: { player_id: playerId },
      query: options?.dryRun ? { dry_run: true } : undefined,
    },
    body,
    headers: rallyLogHeaders(options?.rallyLog),
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function updateTournament(
  tournamentId: string,
  body: UpdateTournamentIn,
  options?: { dryRun?: boolean; rallyLog?: string | null },
): Promise<TournamentEditOut> {
  const { data, error, response } = await api.PATCH("/api/tournaments/{tournament_id}", {
    params: {
      path: { tournament_id: tournamentId },
      query: options?.dryRun ? { dry_run: true } : undefined,
    },
    body,
    headers: rallyLogHeaders(options?.rallyLog),
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function mergeTournament(
  tournamentId: string,
  body: MergeIn,
  options?: { dryRun?: boolean; rallyLog?: string | null },
): Promise<TournamentEditOut> {
  const { data, error, response } = await api.POST("/api/tournaments/{tournament_id}/merge", {
    params: {
      path: { tournament_id: tournamentId },
      query: options?.dryRun ? { dry_run: true } : undefined,
    },
    body,
    headers: rallyLogHeaders(options?.rallyLog),
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function updateFranchise(
  franchiseId: string,
  body: UpdateFranchiseIn,
  options?: { dryRun?: boolean; rallyLog?: string | null },
): Promise<FranchiseEditOut> {
  const { data, error, response } = await api.PATCH("/api/franchises/{franchise_id}", {
    params: {
      path: { franchise_id: franchiseId },
      query: options?.dryRun ? { dry_run: true } : undefined,
    },
    body,
    headers: rallyLogHeaders(options?.rallyLog),
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function mergeFranchise(
  franchiseId: string,
  body: MergeIn,
  options?: { dryRun?: boolean; rallyLog?: string | null },
): Promise<FranchiseEditOut> {
  const { data, error, response } = await api.POST("/api/franchises/{franchise_id}/merge", {
    params: {
      path: { franchise_id: franchiseId },
      query: options?.dryRun ? { dry_run: true } : undefined,
    },
    body,
    headers: rallyLogHeaders(options?.rallyLog),
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function getMatchReport(
  matchId: string,
  signal?: AbortSignal,
): Promise<Schemas["MatchReport"]> {
  const { data, error, response } = await api.GET("/api/matches/{match_id}/report", {
    params: { path: { match_id: matchId } },
    cache: "no-store",
    signal,
  });
  if (data === undefined) throw apiError(response, error);
  // openapi-fetch widens the schema's fixed-size tuples to arrays.
  return data as Schemas["MatchReport"];
}

export async function listPlayers(signal?: AbortSignal) {
  const { data, error, response } = await api.GET("/api/players", { cache: "no-store", signal });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function listTeams(signal?: AbortSignal): Promise<Schemas["TeamListEntry"][]> {
  const { data, error, response } = await api.GET("/api/teams", { cache: "no-store", signal });
  if (data === undefined) throw apiError(response, error);
  return data as Schemas["TeamListEntry"][];
}

export type TeamMatchFilters = NonNullable<operations["getTeam"]["parameters"]["query"]>;
export type PlayerMatchFilters = NonNullable<operations["getPlayer"]["parameters"]["query"]>;
export type LeaderboardQuery = NonNullable<operations["getLeaderboard"]["parameters"]["query"]>;
export type CompareQuery = NonNullable<operations["getComparison"]["parameters"]["query"]>;

export async function getPlayerReport(
  playerId: string,
  filters: PlayerMatchFilters,
  signal?: AbortSignal,
): Promise<Schemas["PlayerReport"]> {
  const { data, error, response } = await api.GET("/api/players/{player_id}", {
    params: { path: { player_id: playerId }, query: filters },
    cache: "no-store",
    signal,
  });
  if (data === undefined) throw apiError(response, error);
  return data as Schemas["PlayerReport"];
}

export async function getTeamReport(
  teamId: string,
  filters: TeamMatchFilters,
  signal?: AbortSignal,
): Promise<Schemas["TeamReport"]> {
  const { data, error, response } = await api.GET("/api/teams/{team_id}", {
    params: { path: { team_id: teamId }, query: filters },
    cache: "no-store",
    signal,
  });
  if (data === undefined) throw apiError(response, error);
  return data as Schemas["TeamReport"];
}

export async function getLeaderboard(
  query: LeaderboardQuery,
  signal?: AbortSignal,
): Promise<Schemas["Leaderboard"]> {
  const { data, error, response } = await api.GET("/api/leaderboard", {
    params: { query },
    cache: "no-store",
    signal,
  });
  if (data === undefined) throw apiError(response, error);
  return data as Schemas["Leaderboard"];
}

export async function getComparison(
  query: CompareQuery,
  signal?: AbortSignal,
): Promise<Schemas["Comparison"]> {
  const { data, error, response } = await api.GET("/api/compare", {
    params: { query },
    cache: "no-store",
    signal,
  });
  if (data === undefined) throw apiError(response, error);
  return data as Schemas["Comparison"];
}

export async function upsertOperatorSession(
  matchId: string,
  sessionId: string,
  body: OperatorSessionIn,
  options?: { keepalive?: boolean; rallyLog?: string },
): Promise<OperatorTime> {
  const rallyLog = options?.rallyLog ?? tabRallyLog;
  const { data, error, response } = await api.PUT(
    "/api/matches/{match_id}/operator-sessions/{session_id}",
    {
      params: { path: { match_id: matchId, session_id: sessionId } },
      body,
      headers: rallyLog === null ? undefined : { [RALLY_LOG_HEADER]: encodeURIComponent(rallyLog) },
      keepalive: options?.keepalive,
    },
  );
  if (data === undefined) throw apiError(response, error);
  return data;
}

type Schemas = components["schemas"];
export type CameraView = Schemas["CameraView"];
export type Landmark = Schemas["Landmark"];
export type PlacedLandmark = Schemas["PlacedLandmarkIO"];
/** Live play from one Camera View, `start_frame` to `end_frame` inclusive. */
export type PlaySegment = Schemas["PlaySegmentIO"];
export type CalibrationOut = Schemas["CalibrationOut"];
export type LandmarkErrorOut = Schemas["LandmarkErrorOut"];
export type CameraMotionOut = Schemas["CameraMotionOut"];
export type CameraMotionSpanOut = Schemas["CameraMotionSpanOut"];
export type CameraMotionItemOut = Schemas["CameraMotionItemOut"];
export type CameraMotionStatus = Schemas["CameraMotionStatus"];
export type CameraMotionFramesOut = Schemas["CameraMotionFramesOut"];
export type TrackCameraMotionIn = Schemas["TrackCameraMotionIn"];
export type Lens = Schemas["LensOut"];
export type UnmappedRangeOut = Schemas["UnmappedRangeOut"];
export type FootageJobOut = Schemas["FootageJobOut"];
export type FootageJobState = Schemas["FootageJobState"];
export type FootageJobSummaryOut = Schemas["FootageJobSummaryOut"];
export type FetchFootageIn = Schemas["FetchFootageIn"];
export type MatchPlayer = Schemas["MatchPlayerOut"];
export type AnchorKind = Schemas["AnchorKind"];
export type Certainty = Schemas["Certainty"];
export type Zone = Schemas["Zone"];
export type DeviceKind = Schemas["DeviceKind"];
export type ComputeBackend = Schemas["ComputeBackend"];
export type CloudPhase = Schemas["CloudPhase"];
export type PlayerAnchor = Schemas["PlayerAnchorIO"];
export type TeamEnd = Schemas["TeamEndIO"];
export type TrackPlayersIn = Schemas["TrackPlayersIn"];
export type ReorderTrackingIn = Schemas["ReorderTrackingIn"];
export type PlayerTrackingStatus = Schemas["PlayerTrackingStatus"];
export type Layer2SolveState = Schemas["Layer2SolveState"];
export type PlayerTrackingSpanOut = Schemas["PlayerTrackingSpanOut"];
export type TrackingSpanOut = Schemas["TrackingSpanOut"];
export type BallEventSpanOut = Schemas["BallEventSpanOut"];
export type TaskKind = Schemas["TaskKind"];
export type PlayerTrackingOut = Schemas["PlayerTrackingOut"];
export type TrackingItemOut = Schemas["TrackingItemOut"];
export type TrackedPlayerOut = Schemas["TrackedPlayerOut"];
export type FrameDetectionOut = Schemas["FrameDetectionOut"];
export type PlayerTrackingFrameOut = Schemas["PlayerTrackingFrameOut"];
export type PlayerTrackingFramesOut = Schemas["PlayerTrackingFramesOut"];
export type BallTrackingFrameOut = Schemas["BallTrackingFrameOut"];
export type BallTrackingFramesOut = Schemas["BallTrackingFramesOut"];
export type ContactBallEventOut = Schemas["ContactBallEventOut"];
export type BounceBallEventOut = Schemas["BounceBallEventOut"];
export type NetCrossingBallEventOut = Schemas["NetCrossingBallEventOut"];
export type NetCrossingDirection = Schemas["NetCrossingDirection"];
export type BallEventOut = ContactBallEventOut | BounceBallEventOut | NetCrossingBallEventOut;
export type BallTrackingEventsOut = Schemas["BallTrackingEventsOut"];
export type BallFlightFrameOut = Schemas["BallFlightFrameOut"];
export type BallFlightEventOut = Schemas["BallFlightEventOut"];
export type BallFlightsOut = Schemas["BallFlightsOut"];
export type Game = Schemas["GameIO"];
export type RuleCheckFlag = Schemas["RuleCheckFlagOut"];
export type GameProgress = Schemas["GameProgress"];
export type Rally = Schemas["RallyIO"];
export type Shot = Schemas["ShotIO"];
export type ObservationGap = Schemas["GapIO"];
export type RallyEntry = Shot | ObservationGap;
export type Score = Schemas["ScoreIO"];
export type CourtPoint = Schemas["CourtPointIO"];
export type ShotPosition = Schemas["PlayerPositionIO"];
export type ShotError = Schemas["ErrorIO"];
export type Challenge = Schemas["ChallengeIO"];
export type Let = Schemas["LetIO"];
export type Adjustment = Schemas["AdjustmentIO"];
export type AdjustmentKind = Schemas["AdjustmentKind"];
export type RulebookRules = Schemas["RulebookRulesOut"];
export type TechnicalFoulEffect = Schemas["TechnicalFoulEffect"];
export type FailedChallengePolicy = Schemas["FailedChallengePolicy"];
export type LetReason = Schemas["LetReason"];
export type RallyStartField = Schemas["RallyStartField"];
export type RallyStatus = Schemas["RallyStatus"];
export type RefereeCall = Schemas["RefereeCall"];
export type Ruling = Schemas["Ruling"];
export type WinnerSource = Schemas["WinnerSource"];
export type ShotClass = Schemas["ShotClass"];
export type BallLabels = Schemas["BallLabelsOut"];
export type BallLabelSegment = Schemas["BallLabelSegmentOut"];
export type BallLabelState = Schemas["LabelState"];
export type BallProposal = Schemas["BallProposalOut"];
export type BallProposals = Schemas["BallProposalsOut"];
export type FrameLabelIn = Schemas["FrameLabelIn"];
export type LabelClipIn = Schemas["LabelClipIn"];
export type LabelClipOut = Schemas["LabelClipOut"];
export type LabelPoint = Schemas["LabelPointIO"];
export type LabelSource = Schemas["LabelSource"];
export type LabelKind = Schemas["LabelKind"];
export type BallMark = Schemas["BallMark"];
export type HardCase = Schemas["HardCase"];
export type LabelSplit = Schemas["Split"];
export type TestVideoState = Schemas["TestVideoState"];
export type ContactKind = Schemas["ContactKind"];
export type ErrorKind = Schemas["ErrorKind"];
export type Parity = Schemas["Parity"];
/** A Calibration's own fields, without its fit: what is edited and saved. */
export type Calibration = Pick<
  CalibrationOut,
  "camera_view" | "effective_from_frame" | "reference_frame" | "landmarks" | "not_visible"
>;

/** A Calibration's own fields, dropping the fit the server computed. */
export function toCalibration({
  camera_view,
  effective_from_frame,
  reference_frame,
  landmarks,
  not_visible,
}: CalibrationOut): Calibration {
  return { camera_view, effective_from_frame, reference_frame, landmarks, not_visible };
}

export async function getPlaySegments(matchId: string): Promise<PlaySegment[]> {
  const { data, error, response } = await api.GET("/api/matches/{match_id}/play-segments", {
    params: { path: { match_id: matchId } },
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function replacePlaySegments(
  matchId: string,
  segments: PlaySegment[],
): Promise<PlaySegment[]> {
  const { data, error, response } = await api.PUT("/api/matches/{match_id}/play-segments", {
    params: { path: { match_id: matchId } },
    body: segments,
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function getCalibrations(matchId: string): Promise<CalibrationOut[]> {
  const { data, error, response } = await api.GET("/api/matches/{match_id}/calibrations", {
    params: { path: { match_id: matchId } },
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

/** Replaces one Camera View's Calibrations; the others are left as they are. */
export async function replaceCalibrations(
  matchId: string,
  cameraView: CameraView,
  calibrations: Calibration[],
): Promise<CalibrationOut[]> {
  const { data, error, response } = await api.PUT(
    "/api/matches/{match_id}/calibrations/{camera_view}",
    {
      params: { path: { match_id: matchId, camera_view: cameraView } },
      // The Camera View is in the path, not the body.
      body: calibrations.map(({ camera_view: _view, ...fields }) => fields),
    },
  );
  if (data === undefined) throw apiError(response, error);
  return data;
}

export type DetectLandmarksOut = Schemas["DetectLandmarksOut"];

/**
 * Finds the court on one frame and says where each Landmark is. `hints` are the
 * Landmarks already clicked on that frame. Saves nothing.
 */
export async function detectLandmarks(
  matchId: string,
  cameraView: CameraView,
  frame: number,
  hints: Partial<Record<Landmark, { x: number; y: number }>>,
): Promise<DetectLandmarksOut> {
  const { data, error, response } = await api.POST(
    "/api/matches/{match_id}/calibrations/{camera_view}/detect-landmarks",
    {
      params: { path: { match_id: matchId, camera_view: cameraView } },
      body: { frame, hints },
    },
  );
  if (data === undefined) throw apiError(response, error);
  return data;
}

/** The video's URL, naming this tab's Rally Log as a `<video>` element can't send headers. */
export function matchVideoUrl(matchId: string): string {
  const url = `/api/matches/${encodeURIComponent(matchId)}/video`;
  return tabRallyLog === null ? url : `${url}?rally_log=${encodeURIComponent(tabRallyLog)}`;
}

export async function getMatchFootage(matchId: string): Promise<FootageJobOut> {
  const { data, error, response } = await api.GET("/api/matches/{match_id}/footage", {
    params: { path: { match_id: matchId } },
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function fetchMatchFootage(
  matchId: string,
  body: FetchFootageIn,
): Promise<FootageJobOut> {
  const { data, error, response } = await api.POST("/api/matches/{match_id}/footage/fetch", {
    params: { path: { match_id: matchId } },
    body,
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function cancelMatchFootage(matchId: string): Promise<FootageJobOut> {
  const { data, error, response } = await api.POST("/api/matches/{match_id}/footage/cancel", {
    params: { path: { match_id: matchId } },
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function getCameraMotion(matchId: string): Promise<CameraMotionOut> {
  const { data, error, response } = await api.GET("/api/matches/{match_id}/camera-motion", {
    params: { path: { match_id: matchId } },
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function trackCameraMotion(
  matchId: string,
  body?: Partial<TrackCameraMotionIn>,
): Promise<CameraMotionOut> {
  const payload: TrackCameraMotionIn | undefined = body
    ? {
        segments: body.segments ?? null,
        priority_frame: body.priority_frame ?? null,
        wait: body.wait ?? false,
      }
    : undefined;
  const { data, error, response } = await api.POST("/api/matches/{match_id}/camera-motion/track", {
    params: { path: { match_id: matchId } },
    ...(payload ? { body: payload } : {}),
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function cancelCameraMotion(
  matchId: string,
  itemId: string,
): Promise<CameraMotionOut> {
  const { data, error, response } = await api.POST(
    "/api/matches/{match_id}/camera-motion/{item_id}/cancel",
    {
      params: { path: { match_id: matchId, item_id: itemId } },
    },
  );
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function reorderCameraMotion(
  matchId: string,
  itemId: string,
  order: ReorderTrackingIn,
): Promise<CameraMotionOut> {
  const { data, error, response } = await api.POST(
    "/api/matches/{match_id}/camera-motion/{item_id}/reorder",
    {
      params: { path: { match_id: matchId, item_id: itemId } },
      body: order,
    },
  );
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function getCameraMotionFrames(
  matchId: string,
  startFrame: number,
  endFrame: number,
): Promise<CameraMotionFramesOut> {
  const { data, error, response } = await api.GET("/api/matches/{match_id}/camera-motion/frames", {
    params: {
      path: { match_id: matchId },
      query: { start_frame: startFrame, end_frame: endFrame },
    },
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function getPlayerAnchors(matchId: string): Promise<PlayerAnchor[]> {
  const { data, error, response } = await api.GET("/api/matches/{match_id}/player-anchors", {
    params: { path: { match_id: matchId } },
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function replacePlayerAnchors(
  matchId: string,
  anchors: PlayerAnchor[],
): Promise<PlayerAnchor[]> {
  const { data, error, response } = await api.PUT("/api/matches/{match_id}/player-anchors", {
    params: { path: { match_id: matchId } },
    body: anchors,
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function getTeamEnds(matchId: string): Promise<TeamEnd[]> {
  const { data, error, response } = await api.GET("/api/matches/{match_id}/team-ends", {
    params: { path: { match_id: matchId } },
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function replaceTeamEnds(matchId: string, teamEnds: TeamEnd[]): Promise<TeamEnd[]> {
  const { data, error, response } = await api.PUT("/api/matches/{match_id}/team-ends", {
    params: { path: { match_id: matchId } },
    body: teamEnds,
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function getGames(matchId: string): Promise<Game[]> {
  const { data, error, response } = await api.GET("/api/matches/{match_id}/games", {
    params: { path: { match_id: matchId } },
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

/** Replaces all of a Match's Games, Rallies, Shots and Observation Gaps. */
export async function replaceGames(matchId: string, games: Game[]): Promise<Game[]> {
  const { data, error, response } = await api.PUT("/api/matches/{match_id}/games", {
    params: { path: { match_id: matchId } },
    body: games,
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function getRuleCheckFlags(matchId: string): Promise<RuleCheckFlag[]> {
  const { data, error, response } = await api.GET("/api/matches/{match_id}/rule-check-flags", {
    params: { path: { match_id: matchId } },
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function setRuleCheckFlag(matchId: string, flag: RuleCheckFlag): Promise<void> {
  const { key, ...body } = flag;
  const { error, response } = await api.PUT("/api/matches/{match_id}/rule-check-flags/{key}", {
    params: { path: { match_id: matchId, key } },
    body,
  });
  if (!response.ok) throw apiError(response, error);
}

export async function deleteRuleCheckFlag(matchId: string, key: string): Promise<void> {
  const { error, response } = await api.DELETE("/api/matches/{match_id}/rule-check-flags/{key}", {
    params: { path: { match_id: matchId, key } },
  });
  if (!response.ok) throw apiError(response, error);
}

export async function getPlayerTracking(matchId: string): Promise<PlayerTrackingOut> {
  const { data, error, response } = await api.GET("/api/matches/{match_id}/player-tracking", {
    params: { path: { match_id: matchId } },
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function trackPlayers(
  matchId: string,
  body?: Partial<TrackPlayersIn>,
): Promise<PlayerTrackingOut> {
  const payload: TrackPlayersIn = {
    task_kind: body?.task_kind ?? "player_layer1",
    segments: body?.segments ?? null,
    priority_frame: body?.priority_frame ?? null,
    front: body?.front ?? false,
    device: body?.device ?? "auto",
    backend: body?.backend ?? "local",
    wait: body?.wait ?? false,
  };
  const { data, error, response } = await api.POST(
    "/api/matches/{match_id}/player-tracking/track",
    {
      params: { path: { match_id: matchId } },
      body: payload,
    },
  );
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function estimateCloudPlayerTracking(
  matchId: string,
  body?: Partial<CloudTrackEstimateIn>,
  signal?: AbortSignal,
): Promise<CloudBatchEstimate> {
  const payload: CloudTrackEstimateIn = {
    task_kind: body?.task_kind ?? "player_layer1",
    segments: body?.segments ?? null,
    priority_frame: body?.priority_frame ?? null,
  };
  const { data, error, response } = await api.POST(
    "/api/matches/{match_id}/player-tracking/cloud-estimate",
    {
      params: { path: { match_id: matchId } },
      body: payload,
      signal,
    },
  );
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function cancelPlayerTracking(
  matchId: string,
  itemId: string,
): Promise<PlayerTrackingOut> {
  const { data, error, response } = await api.POST(
    "/api/matches/{match_id}/player-tracking/{item_id}/cancel",
    {
      params: { path: { match_id: matchId, item_id: itemId } },
    },
  );
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function reorderPlayerTracking(
  matchId: string,
  itemId: string,
  order: ReorderTrackingIn,
): Promise<PlayerTrackingOut> {
  const { data, error, response } = await api.POST(
    "/api/matches/{match_id}/player-tracking/{item_id}/reorder",
    {
      params: { path: { match_id: matchId, item_id: itemId } },
      body: order,
    },
  );
  if (data === undefined) throw apiError(response, error);
  return data;
}

/** Starts the Layer 2 solve again when it failed; does nothing otherwise. */
export async function retryLayer2Solve(matchId: string): Promise<PlayerTrackingOut> {
  const { data, error, response } = await api.POST(
    "/api/matches/{match_id}/player-tracking/solve/retry",
    { params: { path: { match_id: matchId } } },
  );
  if (data === undefined) throw apiError(response, error);
  return data;
}

/** Play Segments and Label Clips with their labels; 409 for a Gold Set Match. */
export async function getBallLabels(matchId: string, signal?: AbortSignal): Promise<BallLabels> {
  const { data, error, response } = await api.GET("/api/matches/{match_id}/ball-labels", {
    params: { path: { match_id: matchId } },
    signal,
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function getBallProposals(
  matchId: string,
  startFrame: number,
  endFrame: number,
  signal?: AbortSignal,
): Promise<BallProposals> {
  const { data, error, response } = await api.GET("/api/matches/{match_id}/ball-labels/proposals", {
    params: {
      path: { match_id: matchId },
      query: { start_frame: startFrame, end_frame: endFrame },
    },
    signal,
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

/**
 * The Repeated Frames of the Play Segment holding these frames, in order. The first call for a
 * Play Segment reads its video, which can take seconds.
 */
export async function getRepeatedFrames(
  matchId: string,
  startFrame: number,
  endFrame: number,
  signal?: AbortSignal,
): Promise<number[]> {
  const { data, error, response } = await api.GET(
    "/api/matches/{match_id}/ball-labels/repeated-frames",
    {
      params: {
        path: { match_id: matchId },
        query: { start_frame: startFrame, end_frame: endFrame },
      },
      signal,
    },
  );
  if (data === undefined) throw apiError(response, error);
  return data.frames;
}

export async function addLabelClip(
  matchId: string,
  { start_frame, end_frame, eventsOnly = false }: LabelClipIn & { eventsOnly?: boolean },
): Promise<LabelClipOut> {
  const { data, error, response } = await api.POST("/api/matches/{match_id}/ball-labels/clips", {
    params: { path: { match_id: matchId } },
    body: { start_frame, end_frame, events_only: eventsOnly },
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

/**
 * Moves the edges of the Label Clip starting at `startFrame`, deleting its labels outside the new
 * range; 404 if no clip starts there, 409 if it would overlap another.
 */
export async function resizeLabelClip(
  matchId: string,
  startFrame: number,
  clip: LabelClipIn,
): Promise<LabelClipOut> {
  const { data, error, response } = await api.PUT(
    "/api/matches/{match_id}/ball-labels/clips/{start_frame}",
    { params: { path: { match_id: matchId, start_frame: startFrame } }, body: clip },
  );
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function deleteLabelClip(matchId: string, startFrame: number): Promise<void> {
  const { error, response } = await api.DELETE(
    "/api/matches/{match_id}/ball-labels/clips/{start_frame}",
    { params: { path: { match_id: matchId, start_frame: startFrame } } },
  );
  if (!response.ok) throw apiError(response, error);
}

/** Replaces a Label Clip's hard-case tags; 404 if no Label Clip starts at `startFrame`. */
export async function setLabelClipTags(
  matchId: string,
  startFrame: number,
  tags: HardCase[],
): Promise<LabelClipOut> {
  const { data, error, response } = await api.PUT(
    "/api/matches/{match_id}/ball-labels/clips/{start_frame}/tags",
    { params: { path: { match_id: matchId, start_frame: startFrame } }, body: { tags } },
  );
  if (data === undefined) throw apiError(response, error);
  return data;
}

/**
 * Says whether every contact and first bounce in a Label Clip is marked; 404 if no Label Clip
 * starts at `startFrame`.
 */
export async function setLabelClipEventsChecked(
  matchId: string,
  startFrame: number,
  eventsChecked: boolean,
): Promise<LabelClipOut> {
  const { data, error, response } = await api.PUT(
    "/api/matches/{match_id}/ball-labels/clips/{start_frame}/events-checked",
    {
      params: { path: { match_id: matchId, start_frame: startFrame } },
      body: { events_checked: eventsChecked },
    },
  );
  if (data === undefined) throw apiError(response, error);
  return data;
}

/** Flags or unflags this Match's video as the test video; 409 when that isn't allowed. */
export async function setBallTestVideo(matchId: string, test: boolean): Promise<BallLabels> {
  const { data, error, response } = await api.PUT(
    "/api/matches/{match_id}/ball-labels/test-video",
    {
      params: { path: { match_id: matchId } },
      body: { test },
    },
  );
  if (data === undefined) throw apiError(response, error);
  return data;
}

/** Sets or (with a null label) clears frame labels in one write. */
export async function putBallLabels(matchId: string, frames: FrameLabelIn[]): Promise<void> {
  const { error, response } = await api.PUT("/api/matches/{match_id}/ball-labels/frames", {
    params: { path: { match_id: matchId } },
    body: frames,
  });
  if (!response.ok) throw apiError(response, error);
}

export async function getPlayerTrackingFrames(
  matchId: string,
  startFrame: number,
  endFrame: number,
): Promise<PlayerTrackingFramesOut> {
  const { data, error, response } = await api.GET(
    "/api/matches/{match_id}/player-tracking/frames",
    {
      params: {
        path: { match_id: matchId },
        query: { start_frame: startFrame, end_frame: endFrame },
      },
    },
  );
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function getBallTrackingFrames(
  matchId: string,
  startFrame: number,
  endFrame: number,
): Promise<BallTrackingFramesOut> {
  const { data, error, response } = await api.GET("/api/matches/{match_id}/ball-tracking/frames", {
    params: {
      path: { match_id: matchId },
      query: { start_frame: startFrame, end_frame: endFrame },
    },
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export async function getBallTrackingEvents(matchId: string): Promise<BallTrackingEventsOut> {
  const { data, error, response } = await api.GET("/api/matches/{match_id}/ball-tracking/events", {
    params: { path: { match_id: matchId } },
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

/** The ball's fitted path through the Main View Play Segment that starts at `startFrame`. */
export async function getBallFlights(
  matchId: string,
  startFrame: number,
  signal?: AbortSignal,
): Promise<BallFlightsOut> {
  const { data, error, response } = await api.GET("/api/matches/{match_id}/ball-tracking/flights", {
    params: { path: { match_id: matchId }, query: { start_frame: startFrame } },
    signal,
  });
  if (data === undefined) throw apiError(response, error);
  return data;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly conflict?: ExactNameConflict,
  ) {
    super(message);
  }
}

/** Whether a failed request may succeed if tried again: not a 4xx (a 422, a deleted Match). */
export function isRetryable(error: unknown): boolean {
  return !(error instanceof ApiError && error.status >= 400 && error.status < 500);
}

/** Whether a workspace save failed because the Match was edited or deleted elsewhere. */
export function isStaleMatchError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  if (error.status === 404) return true;
  if (error.status === 422) {
    return error.message.startsWith(STALE_MATCH_MESSAGE) || error.message.includes("not in Match");
  }
  return false;
}

function apiError(response: Response, body: unknown): ApiError {
  const detail =
    typeof body === "object" && body !== null && "detail" in body ? body.detail : undefined;
  const message = typeof detail === "string" ? detail : `${response.status} ${response.statusText}`;
  let conflict: ExactNameConflict | undefined;
  if (
    typeof body === "object" &&
    body !== null &&
    "existing_id" in body &&
    typeof body.existing_id === "string" &&
    "existing_name" in body &&
    typeof body.existing_name === "string"
  ) {
    conflict = { id: body.existing_id, name: body.existing_name };
  }
  return new ApiError(response.status, message, conflict);
}
