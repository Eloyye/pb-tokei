"""The annotation web app's HTTP API, and the built front end served from the same origin.

The Rally Log is opened afresh for each request and closed straight after, before any video
streams, so the CLI (`match add`, `download --match`) can still write to the DuckDB file while the
app runs. The app serves one Rally Log at a time and can switch to another, or to a new one,
without restarting (`POST /api/rally-log`).
"""

from __future__ import annotations

import datetime
import json
import logging
import math
import shlex
import shutil
import threading
from collections.abc import (
    AsyncGenerator,
    Awaitable,
    Callable,
    Generator,
    Iterable,
    Mapping,
    Sequence,
)
from contextlib import asynccontextmanager, contextmanager, suppress
from dataclasses import dataclass, replace
from enum import StrEnum
from functools import cache
from itertools import groupby
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Annotated, Literal
from urllib.parse import unquote
from uuid import UUID

import duckdb
from fastapi import Body, Depends, FastAPI, HTTPException, Query, Request, Response
from fastapi import Path as PathParam
from fastapi.responses import FileResponse, JSONResponse
from pydantic import AwareDatetime, BaseModel, Field, JsonValue, field_validator
from starlette.middleware.trustedhost import TrustedHostMiddleware

from pb_tokei.annotate.ball import (
    BallFlightsOut,
    BallTrackingEventsOut,
    BallTrackingFramesOut,
    BallTrackingService,
    no_ball_events,
    recorded_shots,
)
from pb_tokei.annotate.ball_labels import (
    BallLabelService,
    BallLabelsOut,
    BallLabelTarget,
    BallProposalsOut,
    FrameLabelIn,
    LabelClipCreateIn,
    LabelClipEventsCheckedIn,
    LabelClipIn,
    LabelClipOut,
    LabelClipTagsIn,
    RepeatedFramesOut,
    TestVideoIn,
    ball_label_target,
    match_name,
)
from pb_tokei.annotate.ball_model_settings import router as ball_model_settings_router
from pb_tokei.annotate.cloud_gpu_settings import Deployer
from pb_tokei.annotate.cloud_gpu_settings import router as cloud_gpu_router
from pb_tokei.annotate.cloud_settings import router as cloud_settings_router
from pb_tokei.annotate.cloud_tracking import CloudServices, default_cloud_services
from pb_tokei.annotate.footage_jobs import (
    FetchFootageIn,
    FootageJobConflictError,
    FootageJobOut,
    FootageJobService,
    FootageJobSummaryOut,
)
from pb_tokei.annotate.frontend import STATIC_DIR
from pb_tokei.annotate.games import GameIO, frames_in, games_from_domain
from pb_tokei.annotate.jobs import (
    BackgroundJobKind,
    BackgroundJobOut,
    JobsPausedIn,
    ReorderTrackingIn,
    TrackingSegment,
)
from pb_tokei.annotate.layer2 import Layer2SolveState
from pb_tokei.annotate.match_setup import (
    CreatedFranchiseMatchOut,
    CreatedMatchOut,
    CreateFranchiseMatchIn,
    CreateMatchIn,
    DeletedMatchOut,
    FranchiseEditOut,
    MergeIn,
    NewPlayerIn,
    NewTournamentIn,
    PlayerEditOut,
    PlayerOut,
    ReplacePlayerIn,
    RosterOut,
    TournamentEditOut,
    UpdateFranchiseIn,
    UpdateMatchIn,
    UpdatePlayerIn,
    UpdateTournamentIn,
    roster_catalog,
)
from pb_tokei.annotate.motion import (
    CameraMotionFramesOut,
    CameraMotionOut,
    CameraMotionService,
    LensOut,
    TrackCameraMotionIn,
)
from pb_tokei.annotate.players import (
    CloudTrackEstimateIn,
    PlayerAnchorIO,
    PlayerTrackingFramesOut,
    PlayerTrackingOut,
    PlayerTrackingService,
    TeamEndIO,
    TrackPlayersIn,
)
from pb_tokei.annotate.suspended_jobs import SuspendedJobs, SuspendedJobsFile
from pb_tokei.ball_event_scores import ready_segments
from pb_tokei.ball_labels import default_ball_labels_path
from pb_tokei.ball_tracking import BALL_TRACKABLE_VIEWS, default_ball_cache_dir
from pb_tokei.calibration import Matrix, assess, calibration_at, fit_landmarks
from pb_tokei.camera_motion import default_cache_dir, video_frame_count
from pb_tokei.cloud.cost import CloudBatchEstimate, CloudBatchRefusedError, CloudGuardrailsError
from pb_tokei.convert import (
    cached_video_sha256,
    playable_path_for,
    video_sha256,
)
from pb_tokei.database_paths import (
    database_creation_path,
    existing_database_path,
    prepare_database_parent,
    rally_log_workspace,
)
from pb_tokei.events.compare import (
    CompareQuery,
    Comparison,
    build_comparison,
    load_comparison,
)
from pb_tokei.events.leaderboard import (
    Leaderboard,
    LeaderboardQuery,
    build_leaderboard,
    load_leaderboard_matches,
)
from pb_tokei.events.match_filters import PlayerMatchFilters, TeamMatchFilters
from pb_tokei.events.report import MatchReport, build_report
from pb_tokei.events.stats import compute_stats
from pb_tokei.events.subject_report import (
    PlayerListEntry,
    PlayerReport,
    TeamListEntry,
    TeamReport,
    build_player_report,
    build_team_report,
    list_players,
    list_teams,
    load_player_matches,
    load_team_matches,
)
from pb_tokei.footage import (
    DEFAULT_FOOTAGE_DIR,
    CommandRunner,
    FootageDownloadError,
    StreamRunner,
    validate_cookies_from_browser,
    validate_url,
)
from pb_tokei.frame_reader import FrameReader
from pb_tokei.franchise_match import swept_by
from pb_tokei.landmark_detection import detect_landmarks
from pb_tokei.landmark_model import LandmarkPeaks, landmark_peaks
from pb_tokei.player_tracking import (
    MatchPlayerTracking,
    default_player_cache_dir,
    prioritise_segments,
)
from pb_tokei.player_vision import DevicePreference, PlayerTrackingError, VisionBackend
from pb_tokei.rally_log import (
    ASSISTED_RATIO_BUDGET,
    AnnotationMode,
    Calibration,
    CameraView,
    Discipline,
    FranchiseId,
    FranchisePosition,
    GameProgress,
    Gender,
    Handedness,
    ImagePoint,
    Landmark,
    Match,
    MatchId,
    MatchNotFound,
    MatchRoster,
    MatchSetup,
    MatchSummary,
    OperatorSession,
    OperatorTimeSummary,
    OperatorWorkspace,
    PlacedLandmark,
    PlayerAnchor,
    PlayerId,
    PlaySegment,
    PositionFrames,
    RallyLog,
    RecordNotFound,
    RosterMismatchError,
    SourceVideo,
    TeamEnd,
    TeamId,
    Tour,
    TournamentId,
    resolve_video_path,
)
from pb_tokei.rally_log.rule_check_flags import RuleCheckFlag
from pb_tokei.repeated_frames import RepeatedFramesCache, default_repeated_frames_dir
from pb_tokei.roster import (
    UNSET,
    ExactNameConflictError,
    RosterFranchiseMatch,
    RosterPlayer,
    Unset,
    edit_franchise,
    edit_match_setup,
    edit_player,
    edit_tournament,
    match_write_lock,
    merge_franchise,
    merge_player,
    merge_tournament,
    replace_match_player,
)
from pb_tokei.roster import (
    create_franchise_match as create_franchise_match_record,
)
from pb_tokei.roster import (
    create_match as create_match_record,
)
from pb_tokei.roster import (
    delete_match as delete_match_record,
)
from pb_tokei.rulebooks import RULEBOOKS, FailedChallengePolicy, TechnicalFoulEffect
from pb_tokei.state import (
    read_cookies_from_browser,
    read_recent_rally_logs,
    remove_recent_rally_log,
    write_cookies_from_browser,
    write_last_rally_log,
)
from pb_tokei.vision_tasks.ball import BallBackend
from pb_tokei.vision_tasks.platform import ComputeBackend
from pb_tokei.vision_tasks.request import TaskKind

# The server binds 127.0.0.1 only. Checking the Host header as well stops DNS rebinding: a page
# whose domain re-resolves to 127.0.0.1 would otherwise be same-origin with the app.
ALLOWED_HOSTS = ("127.0.0.1", "localhost")
MUTATING_METHODS = frozenset({"POST", "PUT", "DELETE", "PATCH"})

# Names the Rally Log a request means; see `_open_rally_log`.
RALLY_LOG_HEADER = "X-Rally-Log"
RALLY_LOG_SUFFIX = ".duckdb"
STALE_MATCH_MESSAGE = "This Match was edited elsewhere; reload"

_logger = logging.getLogger(__name__)


def _allowed_origins_for_host(host_header: str) -> frozenset[str]:
    """Origins allowed to make mutating requests to `host_header` (`127.0.0.1` or `localhost` on
    the same port)."""
    host, sep, port = host_header.strip().lower().partition(":")
    if host not in ALLOWED_HOSTS:
        return frozenset()
    if sep:
        if not port.isdigit():
            return frozenset()
        suffix = "" if port == "80" else f":{port}"
    else:
        suffix = ""
    return frozenset(f"http://{allowed}{suffix}" for allowed in ALLOWED_HOSTS)


class VideoStatus(StrEnum):
    NONE = "none"
    NOT_CONVERTED = "not_converted"
    READY = "ready"


class RecentRallyLogOut(BaseModel):
    """A Rally Log opened before; `exists` is false once its file has gone (moved, deleted, or
    on a drive that isn't mounted)."""

    path: str
    exists: bool


class RallyLogOut(BaseModel):
    """The Rally Log the app is serving (null until one is chosen), and those opened recently."""

    path: str | None
    recent: list[RecentRallyLogOut]


class OpenRallyLogIn(BaseModel):
    """A Rally Log to switch to, or with `create`, a new empty one to make and switch to.

    A relative `path` is taken from the open Rally Log's directory (the server's start directory
    when none is open), and `~` is expanded. A new Rally Log gets `.duckdb` added if its name
    lacks it.
    """

    path: str = Field(min_length=1)
    create: bool = False


class OperatorSessionIn(BaseModel):
    workspace: OperatorWorkspace
    started_at: AwareDatetime
    ended_at: AwareDatetime
    active_seconds: float = Field(ge=0, allow_inf_nan=False)

    @field_validator("active_seconds", mode="before")
    @classmethod
    def _json_safe_validation_input(cls, value: object) -> object:
        # Preserve the validation failure while keeping its input serializable in a 422 response.
        if isinstance(value, float) and not math.isfinite(value):
            return str(value)
        return value


RuleCheckFlagKey = Annotated[str, PathParam(min_length=1, max_length=128)]
RuleCheckEvidencePath = Annotated[str, Field(min_length=1, max_length=256)]


class RuleCheckFlagIn(BaseModel):
    note: str | None = Field(default=None, max_length=240)
    evidence: dict[RuleCheckEvidencePath, JsonValue] = Field(min_length=1)

    @field_validator("evidence")
    @classmethod
    def _evidence_value_size(
        cls, evidence: dict[RuleCheckEvidencePath, JsonValue]
    ) -> dict[RuleCheckEvidencePath, JsonValue]:
        if any(len(json.dumps(value, separators=(",", ":"))) > 1024 for value in evidence.values()):
            raise ValueError("A rule check evidence value cannot exceed 1 KiB of JSON")
        return evidence

    @field_validator("note")
    @classmethod
    def _one_line(cls, note: str | None) -> str | None:
        if note is None:
            return None
        if note and note.splitlines() != [note]:
            raise ValueError("Write the note on one line")
        return note.strip() or None


class RuleCheckFlagOut(RuleCheckFlagIn):
    key: str


class OperatorTimeOut(BaseModel):
    active_seconds: float
    calibrate_seconds: float
    annotate_seconds: float
    review_seconds: float

    @classmethod
    def from_summary(cls, time: OperatorTimeSummary) -> OperatorTimeOut:
        return cls(
            active_seconds=time.total_seconds,
            calibrate_seconds=time.calibrate_seconds,
            annotate_seconds=time.annotate_seconds,
            review_seconds=time.review_seconds,
        )


class MatchOut(BaseModel):
    """A Match's roster, footage status and active operator time."""

    id: UUID
    date: datetime.date | None
    tournament_id: UUID
    tournament: str
    discipline: Discipline | None
    team_a: tuple[str, str]
    team_b: tuple[str, str]
    franchise_a: str | None
    franchise_b: str | None
    franchise_position: FranchisePosition | None
    video_status: VideoStatus
    annotation_mode: AnnotationMode
    broadcast_seconds: float | None
    operator_time: OperatorTimeOut
    operator_time_ratio: float | None
    assisted_ratio_budget: float = ASSISTED_RATIO_BUDGET
    footage_job: FootageJobSummaryOut | None = None
    # Progress facts for Home's Match Stage and Continue Match.
    done_rallies: int = 0
    total_rallies: int = 0
    in_progress_rallies: int
    # Calibrate is done once every Play Segment is both mapped and tracked.
    total_segments: int
    mapped_segments: int
    tracked_segments: int
    reviewed: bool
    last_worked_at: datetime.datetime | None

    @classmethod
    def from_summary(
        cls,
        summary: MatchSummary,
        video_status: VideoStatus,
        footage_job: FootageJobSummaryOut | None = None,
        *,
        mapped_segments: int = 0,
        tracked_segments: int = 0,
    ) -> MatchOut:
        return MatchOut(
            id=summary.id,
            date=summary.date,
            tournament_id=summary.tournament_id,
            tournament=summary.tournament,
            discipline=summary.discipline,
            team_a=summary.team_a,
            team_b=summary.team_b,
            franchise_a=summary.franchise_a,
            franchise_b=summary.franchise_b,
            franchise_position=summary.franchise_position,
            video_status=video_status,
            annotation_mode=summary.annotation_mode,
            broadcast_seconds=summary.broadcast_seconds,
            operator_time=OperatorTimeOut.from_summary(summary.operator_time),
            operator_time_ratio=summary.operator_time_ratio,
            footage_job=footage_job,
            done_rallies=summary.done_rallies,
            total_rallies=summary.total_rallies,
            in_progress_rallies=summary.in_progress_rallies,
            total_segments=len(summary.play_segments),
            mapped_segments=mapped_segments,
            tracked_segments=tracked_segments,
            reviewed=summary.reviewed,
            last_worked_at=summary.last_worked_at,
        )


class MatchPlayerOut(BaseModel):
    """One Player in a Match, with their Team assignment."""

    id: UUID
    name: str
    handedness: Handedness
    gender: Gender | None
    team_id: UUID
    team: Literal["a", "b"]


class RulebookRulesOut(BaseModel):
    """The rules of a Tournament's Rulebook that pre-fill applies (ADR 0018)."""

    service_let: bool
    technical_foul: TechnicalFoulEffect
    # None while the Rulebook's cost of a failed Challenge is unconfirmed.
    failed_challenge: FailedChallengePolicy | None

    @classmethod
    def from_rulebook_id(cls, rulebook_id: str) -> RulebookRulesOut | None:
        rulebook = RULEBOOKS.get(rulebook_id)
        if rulebook is None:
            return None
        return cls(
            service_let=rulebook.service_let,
            technical_foul=rulebook.technical_foul,
            failed_challenge=rulebook.failed_challenge,
        )


class FrameRangeOut(BaseModel):
    """Frames from `start_frame` to `end_frame`, inclusive."""

    start_frame: int
    end_frame: int

    @classmethod
    def of(cls, start_frame: int | None, end_frame: int | None) -> FrameRangeOut | None:
        if start_frame is None or end_frame is None:
            return None
        return cls(start_frame=start_frame, end_frame=end_frame)


class PositionMatchOut(BaseModel):
    """The Match at one Position of a Franchise Match, and where its Game is on the video."""

    match_id: UUID
    position: FranchisePosition
    # Whether it has the same source video as the Match asked for. Frames of another video mean
    # nothing on this one's Timeline.
    same_video: bool
    # As stored. A first Game covers the whole video until an operator moves its edges.
    games: FrameRangeOut | None
    rallies: FrameRangeOut | None

    @classmethod
    def from_frames(
        cls, frames: PositionFrames, source_video: SourceVideo | None
    ) -> PositionMatchOut:
        return cls(
            match_id=frames.match_id,
            position=frames.position,
            same_video=source_video is not None and frames.source_video == source_video,
            games=FrameRangeOut.of(frames.games_start, frames.games_end),
            rallies=FrameRangeOut.of(frames.rallies_start, frames.rallies_end),
        )


class MatchDetailOut(MatchOut):
    """A Match, plus its recorded video metadata, roster IDs, and fix command."""

    fix_command: str | None
    source_url: str | None
    original_present: bool
    footage_dir: str
    source_video_path: str | None
    video_frames: int | None
    tour: Tour
    rulebook: str
    # None when this version of the app doesn't define the stored Rulebook.
    rules: RulebookRulesOut | None
    franchise_match_id: UUID | None
    franchise_a_id: UUID | None
    franchise_b_id: UUID | None
    team_a_id: UUID
    team_b_id: UUID
    players: list[MatchPlayerOut]
    games: tuple[GameProgress, ...]
    # Every Match of this Match's Franchise Match in Position order, this one included. Empty
    # without a Franchise Match, or when this Match has no Position.
    positions: tuple[PositionMatchOut, ...]
    gold_set: bool
    # Game 4 of a Franchise Match only: the Franchise that won Games 1-3, so this Game should not
    # have been played. A warning, never a block.
    swept_by: str | None = None

    @classmethod
    def from_match(
        cls,
        match: MatchOut,
        roster: MatchRoster,
        setup: MatchSetup,
        fix_command: str | None,
        *,
        source_url: str | None,
        original_present: bool,
        footage_dir: Path,
        source_video_path: Path | None,
        video_frames: int | None,
        games: tuple[GameProgress, ...],
        gold_set: bool,
        swept_by: str | None,
        positions: tuple[PositionMatchOut, ...],
    ) -> MatchDetailOut:
        players = [
            *(
                MatchPlayerOut(
                    id=p.id,
                    name=p.name,
                    handedness=p.handedness,
                    gender=p.gender,
                    team_id=roster.team_a_id,
                    team="a",
                )
                for p in roster.team_a_players
            ),
            *(
                MatchPlayerOut(
                    id=p.id,
                    name=p.name,
                    handedness=p.handedness,
                    gender=p.gender,
                    team_id=roster.team_b_id,
                    team="b",
                )
                for p in roster.team_b_players
            ),
        ]
        fm = setup.franchise_match
        return MatchDetailOut(
            **match.model_dump(),
            fix_command=fix_command,
            source_url=source_url,
            original_present=original_present,
            footage_dir=str(footage_dir),
            source_video_path=None if source_video_path is None else str(source_video_path),
            video_frames=video_frames,
            tour=setup.tournament.tour,
            rulebook=setup.tournament.rulebook,
            rules=RulebookRulesOut.from_rulebook_id(setup.tournament.rulebook),
            franchise_match_id=None if fm is None else fm.id,
            franchise_a_id=None if fm is None else fm.franchise_a_id,
            franchise_b_id=None if fm is None else fm.franchise_b_id,
            team_a_id=roster.team_a_id,
            team_b_id=roster.team_b_id,
            players=players,
            games=games,
            gold_set=gold_set,
            swept_by=swept_by,
            positions=positions,
        )


class PlaySegmentIO(BaseModel):
    """Live play from one Camera View, from `start_frame` to `end_frame` inclusive."""

    start_frame: int = Field(ge=0)
    end_frame: int = Field(ge=0)
    camera_view: CameraView

    def to_domain(self) -> PlaySegment:
        return PlaySegment(self.start_frame, self.end_frame, self.camera_view)

    @classmethod
    def from_domain(cls, segment: PlaySegment) -> PlaySegmentIO:
        return PlaySegmentIO(
            start_frame=segment.start_frame,
            end_frame=segment.end_frame,
            camera_view=segment.camera_view,
        )


class PlacedLandmarkIO(BaseModel):
    """A Landmark clicked on a video frame, in normalised coordinates (0 to 1)."""

    x: float = Field(ge=0, le=1)
    y: float = Field(ge=0, le=1)
    frame: int = Field(ge=0)


class ImagePointIO(BaseModel):
    """A point in normalised image coordinates; mapped clicks may fall outside 0..1."""

    x: float
    y: float


class CalibrationIn(BaseModel):
    """One Calibration's clicked Landmarks; its Camera View is given by the URL."""

    effective_from_frame: int = Field(ge=0)
    reference_frame: int = Field(ge=0)
    landmarks: dict[Landmark, PlacedLandmarkIO]
    not_visible: list[Landmark] = Field(default_factory=list)

    def to_domain(self, camera_view: CameraView) -> Calibration:
        return Calibration(
            camera_view,
            self.effective_from_frame,
            self.reference_frame,
            {lm: PlacedLandmark(p.x, p.y, p.frame) for lm, p in self.landmarks.items()},
            frozenset(self.not_visible),
        )


class FramePointIO(BaseModel):
    """A point on a video frame, in normalised coordinates (0 to 1)."""

    x: float = Field(ge=0, le=1)
    y: float = Field(ge=0, le=1)

    @classmethod
    def from_domain(cls, point: ImagePoint) -> FramePointIO:
        return FramePointIO(x=point.x, y=point.y)


class DetectLandmarksIn(BaseModel):
    """A frame to find the court on, with the Landmarks already clicked on that frame."""

    frame: int = Field(ge=0)
    hints: dict[Landmark, FramePointIO] = Field(default_factory=dict)


class DetectLandmarksOut(BaseModel):
    """Where the Landmarks are on a frame. `found` is false when no court was found.

    `landmarks` were found on their painted lines; `not_visible` lie outside the frame;
    `expected` lie inside it, but their lines aren't seen there, so the operator clicks them.
    """

    found: bool
    landmarks: dict[Landmark, FramePointIO]
    not_visible: list[Landmark]
    expected: dict[Landmark, FramePointIO]


class LandmarkErrorOut(BaseModel):
    """How far off the fit puts a Landmark, in feet: with it, and refitted without it.

    JSON has no infinity, so an error that puts the click off the court (above the horizon) is
    null with `off_court` true. `leave_one_out_ft` is also null, with `off_court` false, when the
    other Landmarks can't be fitted without this one.
    """

    residual_ft: float | None
    leave_one_out_ft: float | None
    off_court: bool
    # Whether the error is big enough to flag: over `ERROR_WARNING_FT`, or off the court.
    needs_attention: bool


class CalibrationOut(CalibrationIn):
    """A Calibration with its fit. The matrices are None while it is incomplete.

    The matrices relate the court to the undistorted image, and `lens` bends that into the frame;
    a null lens means there is none.
    """

    camera_view: CameraView
    not_visible: list[Landmark]
    complete: bool
    image_to_court: list[list[float]] | None
    court_to_image: list[list[float]] | None
    lens: LensOut | None
    errors: dict[Landmark, LandmarkErrorOut]
    # Placed Landmarks mapped into `reference_frame` coordinates (used by the fit).
    resolved_landmarks: dict[Landmark, ImagePointIO]
    # Placed Landmarks from other frames that could not be mapped to `reference_frame`.
    unmapped_landmarks: list[Landmark]
    # Null with no fit, or when some click is off the court (that Landmark's `off_court` says so).
    worst_error_ft: float | None
    needs_attention: bool

    @classmethod
    def from_domain(
        cls,
        calibration: Calibration,
        *,
        frame_to_ref: Mapping[int, Matrix] | None = None,
    ) -> CalibrationOut:
        fit = assess(calibration, frame_to_ref=frame_to_ref)
        homography = fit.court_homography
        lens = None if homography is None else homography.lens
        return CalibrationOut(
            camera_view=calibration.camera_view,
            effective_from_frame=calibration.effective_from_frame,
            reference_frame=calibration.reference_frame,
            landmarks={
                lm: PlacedLandmarkIO(x=p.x, y=p.y, frame=p.frame)
                for lm, p in calibration.landmarks.items()
            },
            not_visible=sorted(calibration.not_visible, key=lambda lm: lm.value),
            complete=fit.complete,
            image_to_court=None if homography is None else _rows(homography.image_to_court),
            court_to_image=None if homography is None else _rows(homography.court_to_image),
            lens=None if lens is None else LensOut.from_domain(lens),
            errors={
                lm: LandmarkErrorOut(
                    residual_ft=_finite(e.residual_ft),
                    leave_one_out_ft=_finite(e.leave_one_out_ft),
                    off_court=e.off_court,
                    needs_attention=e.needs_attention,
                )
                for lm, e in fit.errors.items()
            },
            resolved_landmarks={
                lm: ImagePointIO(x=p.x, y=p.y) for lm, p in fit.resolved_landmarks.items()
            },
            unmapped_landmarks=sorted(fit.unmapped_landmarks, key=lambda lm: lm.value),
            worst_error_ft=_finite(fit.worst_error_ft),
            needs_attention=fit.needs_attention,
        )


def _finite(feet: float | None) -> float | None:
    return None if feet is None or math.isinf(feet) else feet


def _rows(matrix: Matrix) -> list[list[float]]:
    return [[float(v) for v in row] for row in matrix]


@dataclass(frozen=True)
class _MatchVideoInputs:
    """What the Camera Motion and Player Tracking status routes read for one Match."""

    match_id: MatchId
    video_path: Path | None
    video_sha256: str | None
    segments: tuple[PlaySegment, ...]
    calibrations: tuple[Calibration, ...]


@dataclass(frozen=True)
class _PlayerTrackingInputs:
    """What the Player Tracking frames route reads for one Match."""

    match_id: MatchId
    video_path: Path | None
    video_sha256: str | None
    roster: MatchRoster
    segments: tuple[PlaySegment, ...]
    calibrations: tuple[Calibration, ...]
    anchors: tuple[PlayerAnchor, ...]
    team_ends: tuple[TeamEnd, ...]


class _VideoState:
    """Where a Match's video stands on disk, resolved against the Rally Log's directory."""

    def __init__(
        self,
        source_video: SourceVideo | None,
        db_file: Path,
        recorded_sha256: str | None = None,
    ) -> None:
        self.source_video = source_video
        self._recorded_sha256 = recorded_sha256
        self.source_path: Path | None = None
        self.converted_path: Path | None = None
        if source_video is None:
            self.status = VideoStatus.NONE
            return
        self.source_path = resolve_video_path(source_video.path, db_file)
        self.converted_path = playable_path_for(self.source_path)
        self.status = (
            VideoStatus.READY if self.converted_path.is_file() else VideoStatus.NOT_CONVERTED
        )

    @property
    def original_present(self) -> bool:
        return (
            self.source_video is not None
            and self.source_path is not None
            and self.source_path.is_file()
        )

    @property
    def sha256(self) -> str | None:
        """The converted video's sha256 when known without reading the video.

        The hash memoized for the file as it is now wins over the recorded one, which goes stale
        when the video is re-converted or replaced.
        """
        if self.status is not VideoStatus.READY or self.converted_path is None:
            return None
        return cached_video_sha256(self.converted_path) or self._recorded_sha256

    @property
    def ready_url(self) -> str | None:
        if self.status is VideoStatus.READY and self.source_video is not None:
            return self.source_video.url
        return None

    def fix_command(self, match_id: MatchId, db_file: Path) -> str | None:
        if self.status is VideoStatus.READY:
            return None
        if not self.original_present or self.source_path is None:
            url = "<url>" if self.source_video is None else shlex.quote(self.source_video.url)
            return f"pb-tokei download {url} --match {match_id} --db {shlex.quote(str(db_file))}"
        return f"pb-tokei convert {shlex.quote(str(self.source_path))}"


class _VideoHasher:
    """Hashes converted videos on one background worker, so a request never waits on hashing.

    A path already waiting or being hashed is not queued again. A hash is recorded only when it
    differs from the recorded one and the file kept its size and mtime while it was read, so a
    video replaced mid-hash never overwrites the newer hash its footage job records.
    """

    def __init__(self, record: Callable[[MatchId, SourceVideo, str], None]) -> None:
        self._record = record
        self._lock = threading.Lock()
        self._waiting: dict[Path, tuple[MatchId, SourceVideo, str | None]] = {}
        self._running: Path | None = None
        self._worker: threading.Thread | None = None
        self._closed = False

    def request(
        self, path: Path, match_id: MatchId, source_video: SourceVideo, recorded: str | None
    ) -> None:
        with self._lock:
            if self._closed or path == self._running or path in self._waiting:
                return
            self._waiting[path] = (match_id, source_video, recorded)
            if self._worker is None:
                self._worker = threading.Thread(target=self._run, daemon=True)
                self._worker.start()

    def close(self) -> None:
        with self._lock:
            self._closed = True
            self._waiting.clear()
            worker = self._worker
        if worker is not None:
            worker.join()

    def _run(self) -> None:
        while True:
            with self._lock:
                if not self._waiting:
                    self._running = self._worker = None
                    return
                path = next(iter(self._waiting))
                match_id, source_video, recorded = self._waiting.pop(path)
                self._running = path
            # Best effort: a failure must not stop the worker, and the next read asks again.
            with suppress(Exception):
                before = path.stat()
                sha256 = video_sha256(path)
                after = path.stat()
                unchanged = (before.st_size, before.st_mtime_ns) == (
                    after.st_size,
                    after.st_mtime_ns,
                )
                if unchanged and sha256 != recorded:
                    self._record(match_id, source_video, sha256)


class _OpenRallyLog:
    """The Rally Log the app is serving, with the Camera Motion and footage services for its
    Matches.

    A request takes this once and uses it throughout, so switching Rally Log mid-request never
    splits one request across two files.
    """

    def __init__(
        self,
        db_file: Path,
        *,
        footage_runner: CommandRunner | StreamRunner | None = None,
        player_backend_factory: Callable[[DevicePreference], VisionBackend] | None = None,
        ball_backend_factory: Callable[[DevicePreference], BallBackend] | None = None,
        cloud_factory: Callable[[], CloudServices] = default_cloud_services,
    ) -> None:
        self.db_file = db_file
        self.motion = CameraMotionService(default_cache_dir(db_file))
        repeated_frames = RepeatedFramesCache(default_repeated_frames_dir(db_file))
        self.players = PlayerTrackingService(
            default_player_cache_dir(db_file),
            self.motion.cache,
            backend_factory=player_backend_factory,
            ball_backend_factory=ball_backend_factory,
            cloud_factory=cloud_factory,
            ball_cache_dir=default_ball_cache_dir(db_file),
            repeated_frames=repeated_frames,
        )
        self.footage = FootageJobService(db_file, runner=footage_runner)
        self.ball = BallTrackingService(
            self.players.ball_cache_for,
            self.motion.cache,
            repeated_frames,
            event_scores=self.players.event_scores_for,
        )
        self.ball_labels = BallLabelService(
            default_ball_labels_path(db_file),
            self.players.ball_cache_for,
            repeated_frames,
            self.video_match_name,
        )
        self._hasher = _VideoHasher(self._record_video_sha256)
        self._suspended = SuspendedJobsFile(db_file)
        self._io_cond = threading.Condition()
        self._closing = False
        self._closed = False
        self._active_io = 0

    def close(self) -> None:
        with self._io_cond:
            already_closing, self._closing = self._closing, True
        # Closing the services cancels their jobs, so only the first close still sees them.
        if not already_closing:
            self._save_running_and_queued_jobs()
        self.motion.close()
        self.footage.close()
        self.players.close()
        self.ball.close()
        self._hasher.close()
        with self._io_cond:
            self._closed = True
            while self._active_io > 0:
                self._io_cond.wait()

    def _save_running_and_queued_jobs(self) -> None:
        try:
            self._suspended.save(
                SuspendedJobs(
                    footage=self.footage.suspended_jobs(),
                    camera_motion=self.motion.suspended_jobs(),
                    tracking=self.players.suspended_jobs(),
                )
            )
        except OSError:
            _logger.warning("Couldn't save the background jobs to resume them later", exc_info=True)

    def set_paused(self, paused: bool) -> None:
        self.footage.set_paused(paused)
        self.motion.set_paused(paused)
        self.players.set_paused(paused)

    def resume_suspended_jobs(self) -> None:
        jobs = self._suspended.take()
        inputs = cache(self.motion_inputs)

        def has_match(match_id: UUID) -> bool:
            return self.run(lambda log: log.has_match(MatchId(match_id)))

        with match_write_lock:
            for match_id, motion_run in groupby(jobs.camera_motion, lambda job: job.match_id):
                with _skip_job_that_cannot_resume():
                    i = inputs(match_id)
                    if i.video_path is not None:
                        self.motion.enqueue(
                            i.match_id,
                            i.video_path,
                            i.segments,
                            i.calibrations,
                            requested=_surviving_segments(i.segments, motion_run),
                            explicit=True,
                            landmark_frame_to_ref=self.motion.cache.landmark_frame_to_ref(
                                i.video_path, i.segments, i.calibrations, cached_only=True
                            ),
                        )
            for (match_id, task_kind, backend, device), tracking_run in groupby(
                jobs.tracking, lambda job: (job.match_id, job.task_kind, job.backend, job.device)
            ):
                with _skip_job_that_cannot_resume():
                    i = inputs(match_id)
                    if i.video_path is not None:
                        self.players.enqueue(
                            i.match_id,
                            i.video_path,
                            i.video_sha256,
                            _surviving_segments(i.segments, tracking_run),
                            device=device,
                            backend=backend,
                            task_kind=task_kind,
                        )
            for job in jobs.footage:
                with _skip_job_that_cannot_resume():
                    matches = [
                        MatchId(match_id)
                        for match_id in (job.match_id, *job.shared_with)
                        if has_match(match_id)
                    ]
                    if not matches:
                        continue
                    original: Path | None = None
                    if job.url is None:
                        _summary, video = self.lookup(matches[0])
                        if not video.original_present:
                            continue
                        original = video.source_path
                    else:
                        validate_url(job.url)
                    if job.cookies_from_browser is not None:
                        validate_cookies_from_browser(job.cookies_from_browser)
                    self.footage.enqueue(
                        matches[0],
                        url=job.url,
                        convert_source=original,
                        cookies_from_browser=job.cookies_from_browser,
                        shared_with=matches[1:],
                    )

    def video(self, summary: MatchSummary) -> _VideoState:
        """The Match's video on disk. A converted video this process has not hashed yet gets
        hashed in the background, which fills a missing sha256 and replaces a stale one."""
        video = _VideoState(summary.source_video, self.db_file, summary.source_video_sha256)
        if (
            video.status is VideoStatus.READY
            and video.converted_path is not None
            and summary.source_video is not None
            and cached_video_sha256(video.converted_path) is None
        ):
            self._hasher.request(
                video.converted_path,
                summary.id,
                summary.source_video,
                summary.source_video_sha256,
            )
        return video

    def _record_video_sha256(
        self, match_id: MatchId, source_video: SourceVideo, sha256: str
    ) -> None:
        # A busy Rally Log or a deleted Match is fine: the next read asks again.
        with suppress(duckdb.Error, HTTPException):
            self.run_match_write(
                lambda log: log.set_match_video_sha256(
                    match_id, sha256, expected_source=source_video
                )
            )

    def match_views(
        self, summaries: list[MatchSummary]
    ) -> list[tuple[MatchOut, _VideoState, int | None]]:
        """Uses the converted footage on disk and caches changed counts for offline use."""
        views = []
        backfills = []
        for summary in summaries:
            video = self.video(summary)
            if video.status is VideoStatus.READY:
                frames = video_frame_count(video.converted_path)
                if frames is not None and frames != summary.source_video_frames:
                    summary = replace(summary, source_video_frames=frames)
                    backfills.append(summary)
            job = self.footage.summary(summary.id, ready_url=video.ready_url)
            # Calibrate progress costs per-Match disk work on every listing: a homography fit per
            # Calibration, cached-registration reads for off-reference Landmarks, and a stat per
            # Play Segment's Layer 1 cache. Nothing is registered or tracked, so it stays cheap at
            # today's scale; if Home gets slow, memoise the fits or count only the shown Matches.
            video_path = video.converted_path if video.status is VideoStatus.READY else None
            views.append(
                (
                    MatchOut.from_summary(
                        summary,
                        video.status,
                        job,
                        mapped_segments=self.motion.mapped_segments(
                            video_path, summary.play_segments, summary.calibrations
                        ),
                        tracked_segments=self.players.tracked_segments(
                            video.sha256, summary.play_segments
                        ),
                    ),
                    video,
                    summary.source_video_frames,
                )
            )

        if backfills:

            def backfill(log: RallyLog) -> None:
                for match in backfills:
                    log.set_match_video_frames(
                        match.id, match.source_video_frames, expected_source=match.source_video
                    )

            # A busy Rally Log can try again on the next read. This response has the live count.
            # The lock keeps this write from conflicting with the background sha256 write.
            with suppress(duckdb.Error):
                self.run_match_write(backfill)
        return views

    def lookup(self, match_id: UUID) -> tuple[MatchSummary, _VideoState]:
        summary = self.run(lambda log: _match_summary(log, match_id))
        return summary, self.video(summary)

    def lookup_for_write(self, match_id: UUID) -> tuple[MatchSummary, _VideoState]:
        summary = self.run_match_write(lambda log: _match_summary_for_write(log, match_id))
        return summary, self.video(summary)

    def match_detail(self, match_id: UUID) -> MatchDetailOut:
        mid = MatchId(match_id)

        def load(
            log: RallyLog,
        ) -> tuple[
            MatchSummary,
            MatchRoster,
            MatchSetup,
            tuple[GameProgress, ...],
            FranchiseId | None,
            tuple[PositionFrames, ...],
        ]:
            with log.transaction():
                summary = _match_summary(log, match_id)
                setup = log.get_match_setup(mid)
                sweeper = (
                    swept_by(log, setup.franchise_match.id)
                    if setup.franchise_match is not None
                    and setup.franchise_position is FranchisePosition.FOURTH
                    else None
                )
                return (
                    summary,
                    log.get_match_roster(mid),
                    setup,
                    log.get_game_progress(mid),
                    sweeper,
                    ()
                    if setup.franchise_match is None or setup.franchise_position is None
                    else log.franchise_match_frames(setup.franchise_match.id),
                )

        summary, roster, setup, games, sweeper, positions = self.run(load)
        fm = setup.franchise_match
        [(match, video, video_frames)] = self.match_views([summary])
        return MatchDetailOut.from_match(
            match,
            roster,
            setup,
            video.fix_command(summary.id, self.db_file),
            source_url=None if summary.source_video is None else summary.source_video.url,
            original_present=video.original_present,
            footage_dir=rally_log_workspace(self.db_file) / DEFAULT_FOOTAGE_DIR,
            source_video_path=video.source_path,
            video_frames=video_frames,
            games=games,
            gold_set=summary.gold_set,
            swept_by=(
                None
                if sweeper is None or fm is None
                else summary.franchise_a
                if sweeper == fm.franchise_a_id
                else summary.franchise_b
            ),
            positions=tuple(
                PositionMatchOut.from_frames(frames, summary.source_video) for frames in positions
            ),
        )

    def video_match_name(self, video_sha256: str) -> str | None:
        """A display name of a Match whose converted video is `video_sha256`, if there is one."""
        summaries = self.run(lambda log: log.list_matches())
        summary = next((s for s in summaries if s.source_video_sha256 == video_sha256), None)
        if summary is None:
            return None
        return match_name(summary)

    def ball_label_target(self, match_id: UUID) -> BallLabelTarget:
        summary, video = self.lookup(match_id)
        gold_set_videos, matches = self.run(lambda log: (log.gold_set_videos(), log.list_matches()))
        video_path = video.converted_path if video.status is VideoStatus.READY else None
        return ball_label_target(summary, video_path, video.sha256, gold_set_videos, matches)

    def motion_inputs(self, match_id: UUID) -> _MatchVideoInputs:
        mid = MatchId(match_id)

        def load(
            log: RallyLog,
        ) -> tuple[MatchSummary, tuple[PlaySegment, ...], tuple[Calibration, ...]]:
            summary = _match_summary(log, match_id)
            return summary, log.get_play_segments(mid), log.get_calibrations(mid)

        summary, segments, calibrations = self.run(load)
        video = self.video(summary)
        video_path = video.converted_path if video.status is VideoStatus.READY else None
        return _MatchVideoInputs(mid, video_path, video.sha256, segments, calibrations)

    def player_tracking_inputs(self, match_id: UUID) -> _PlayerTrackingInputs:
        mid = MatchId(match_id)

        def load(
            log: RallyLog,
        ) -> tuple[
            MatchSummary,
            MatchRoster,
            tuple[PlaySegment, ...],
            tuple[Calibration, ...],
            tuple[PlayerAnchor, ...],
            tuple[TeamEnd, ...],
        ]:
            summary = _match_summary(log, match_id)
            return (
                summary,
                log.get_match_roster(mid),
                log.get_play_segments(mid),
                log.get_calibrations(mid),
                log.get_player_anchors(mid),
                log.get_team_ends(mid),
            )

        summary, roster, segments, calibrations, anchors, team_ends = self.run(load)
        video = self.video(summary)
        video_path = video.converted_path if video.status is VideoStatus.READY else None
        return _PlayerTrackingInputs(
            mid, video_path, video.sha256, roster, segments, calibrations, anchors, team_ends
        )

    def latest_player_layer2(
        self, inputs: _PlayerTrackingInputs
    ) -> tuple[MatchPlayerTracking | None, str | None, Layer2SolveState]:
        """See `PlayerTrackingService.latest_layer2`."""
        return self.players.latest_layer2(
            inputs.match_id,
            inputs.video_path,
            inputs.video_sha256,
            inputs.roster,
            inputs.segments,
            inputs.calibrations,
            inputs.anchors,
            inputs.team_ends,
        )

    @contextmanager
    def _open_db(self) -> Generator[RallyLog]:
        """Opens the DuckDB file while preventing `close()` from returning mid-operation and
        refusing to recreate a closed or deleted file."""
        with self._io_cond:
            if self._closed:
                raise HTTPException(
                    status_code=409,
                    detail="This Rally Log was closed or deleted; reload",
                )
            self._active_io += 1
        try:
            with RallyLog.open(self.db_file) as log:
                yield log
        finally:
            with self._io_cond:
                self._active_io -= 1
                if self._active_io == 0:
                    self._io_cond.notify_all()

    def run[T](self, action: Callable[[RallyLog], T]) -> T:
        """Runs an action on the Rally Log: 404 for a missing record, 409 for an exact-name
        conflict or closed log, 422 for invalid data."""
        with self._open_db() as log:
            try:
                return action(log)
            except RecordNotFound as exc:
                raise HTTPException(status_code=404, detail=str(exc)) from None
            except ExactNameConflictError:
                raise
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from None

    def run_match_write[T](self, action: Callable[[RallyLog], T]) -> T:
        """Runs a workspace Rally Log write serialized with Match set-up edits and deletes so a
        stale snapshot cannot commit against a replaced Player or deleted Match (ADR 0016)."""
        with match_write_lock, self._open_db() as log:
            try:
                return action(log)
            except MatchNotFound:
                raise HTTPException(status_code=404, detail=STALE_MATCH_MESSAGE) from None
            except RosterMismatchError as exc:
                raise HTTPException(
                    status_code=422, detail=f"{STALE_MATCH_MESSAGE} ({exc})"
                ) from None
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from None

    def fit_calibrations(
        self,
        calibrations: list[Calibration] | tuple[Calibration, ...],
        segments: tuple[PlaySegment, ...],
        source_video: SourceVideo | None,
    ) -> list[CalibrationOut]:
        video = _VideoState(source_video, self.db_file)
        video_path = video.converted_path if video.status is VideoStatus.READY else None
        out: list[CalibrationOut] = []
        for cal in calibrations:
            f2r = (
                self.motion.cache.register_calibration_frames(video_path, cal, segments)
                if cal.has_off_reference_landmarks and video_path is not None
                else None
            )
            out.append(CalibrationOut.from_domain(cal, frame_to_ref=f2r))
        return out


@contextmanager
def _skip_job_that_cannot_resume() -> Generator[None]:
    try:
        yield
    except Exception:
        _logger.warning("Skipped a suspended job that can't be queued again", exc_info=True)


def _surviving_segments(
    segments: Sequence[PlaySegment], wanted: Iterable[TrackingSegment]
) -> list[PlaySegment]:
    by_bounds = {(s.start_frame, s.end_frame, s.camera_view): s for s in segments}
    found = (by_bounds.get((w.start_frame, w.end_frame, w.camera_view)) for w in wanted)
    return [segment for segment in found if segment is not None]


def _match_summary(log: RallyLog, match_id: UUID) -> MatchSummary:
    try:
        return log.get_match_summary(MatchId(match_id))
    except KeyError:
        raise HTTPException(status_code=404, detail=f"Match not found: {match_id}") from None


def _match_summary_for_write(log: RallyLog, match_id: UUID) -> MatchSummary:
    try:
        return log.get_match_summary(MatchId(match_id))
    except KeyError:
        raise MatchNotFound(MatchId(match_id)) from None


class _RallyLogs:
    """Which Rally Log the app serves (one at a time, or none yet); switching swaps it for every
    later request."""

    def __init__(
        self,
        db_file: Path | None,
        *,
        footage_runner: CommandRunner | StreamRunner | None = None,
        player_backend_factory: Callable[[DevicePreference], VisionBackend] | None = None,
        ball_backend_factory: Callable[[DevicePreference], BallBackend] | None = None,
        cloud_factory: Callable[[], CloudServices] = default_cloud_services,
    ) -> None:
        self._lock = threading.Lock()
        self._footage_runner = footage_runner
        self._player_backend_factory = player_backend_factory
        self._ball_backend_factory = ball_backend_factory
        self._cloud_factory = cloud_factory
        self._paused = False
        self._current = None if db_file is None else self._open(db_file)

    def _open(self, db_file: Path) -> _OpenRallyLog:
        rally_log = _OpenRallyLog(
            db_file,
            footage_runner=self._footage_runner,
            player_backend_factory=self._player_backend_factory,
            ball_backend_factory=self._ball_backend_factory,
            cloud_factory=self._cloud_factory,
        )
        rally_log.set_paused(self._paused)
        rally_log.resume_suspended_jobs()
        return rally_log

    @property
    def current(self) -> _OpenRallyLog | None:
        return self._current

    def set_paused(self, paused: bool) -> None:
        with self._lock:
            self._paused = paused
            if self._current is not None:
                self._current.set_paused(paused)

    def switch(self, db_file: Path) -> None:
        """Serves `db_file` from now on, suspending the old Rally Log's background jobs."""
        with self._lock:
            old = self._current
            if old is not None and old.db_file == db_file:
                return
            new = self._open(db_file)
            if old is not None:
                old.close()
            self._current = new

    def forget_recent(self, target: Path) -> None:
        """Removes `target` from the recent list unless it is the open Rally Log."""
        with self._lock:
            if self._current is not None and self._current.db_file == target:
                raise HTTPException(
                    status_code=409,
                    detail=(
                        "Can't remove the open Rally Log from recent; "
                        "switch to another one or delete it."
                    ),
                )
            remove_recent_rally_log(target)

    def delete(self, target: Path) -> None:
        """Permanently deletes `target` (and its DuckDB WAL sidecar) and removes it from recent."""
        with self._lock:
            was_open = self._current is not None and self._current.db_file == target
            if not was_open and target not in read_recent_rally_logs():
                raise HTTPException(
                    status_code=404, detail=f"Rally Log not in recent list: {target}"
                )
            if not target.is_file():
                raise HTTPException(status_code=404, detail=f"Rally Log not found: {target}")
            if not was_open:
                _check_is_rally_log(target)
            else:
                assert self._current is not None
                self._current.close()
                self._current = None
            try:
                target.unlink()
                with suppress(OSError):
                    SuspendedJobsFile(target).discard()
                target.with_name(target.name + ".wal").unlink(missing_ok=True)
            except OSError as exc:
                if was_open and target.is_file():
                    self._current = self._open(target)
                raise HTTPException(
                    status_code=422, detail=f"Couldn't delete {target}: {exc}"
                ) from None
            remove_recent_rally_log(target)

    def close(self) -> None:
        with self._lock:
            old = self._current
        if old is not None:
            old.close()


def _open_rally_log(request: Request) -> _OpenRallyLog:
    """The open Rally Log, provided it is the one the request means.

    The front end names the Rally Log it loaded its data from in `X-Rally-Log` (percent-encoded),
    or in a `rally_log` query parameter where it can't set headers (video). So a tab left on a
    Rally Log another tab has switched away from gets a 409 rather than reading or saving the
    wrong file. Requests naming none (curl, scripts) take whichever is open.
    """
    rally_logs: _RallyLogs = request.app.state.rally_logs
    current = rally_logs.current
    if current is None:
        raise HTTPException(status_code=409, detail="No Rally Log is open: open or create one")
    header = request.headers.get(RALLY_LOG_HEADER)
    # A <video> element can't send headers, so its URL carries the path as a query parameter.
    wanted = unquote(header) if header is not None else request.query_params.get("rally_log")
    if wanted is not None and wanted != str(current.db_file):
        raise HTTPException(
            status_code=409,
            detail=f"The app has switched to another Rally Log ({current.db_file}); reload",
        )
    return current


OpenLog = Annotated[_OpenRallyLog, Depends(_open_rally_log)]


def _check_is_rally_log(path: Path) -> None:
    """422 unless `path` holds a Rally Log.

    Only a file DuckDB can't read at all counts as not a Rally Log. A Rally Log that is just busy
    (the CLI holds its lock, or a request here has it open) raises `duckdb.Error`, which the app
    answers with 503 so the operator tries again.
    """
    try:
        is_log = RallyLog.is_rally_log(path)
    except duckdb.IOException as exc:
        if "not a valid DuckDB database file" not in str(exc):
            raise
        is_log = False
    if not is_log:
        raise HTTPException(status_code=422, detail=f"Not a Rally Log: {path}")


def _publish_new_rally_log(staged: Path, target: Path) -> None:
    try:
        target.hardlink_to(staged)
    except FileExistsError:
        raise
    except OSError:
        with staged.open("rb") as source:
            destination = target.open("xb")
            try:
                with destination:
                    shutil.copyfileobj(source, destination)
            except OSError:
                target.unlink(missing_ok=True)
                raise


def _prior_landmarks(
    calibrations: Sequence[Calibration], camera_view: CameraView, frame: int
) -> dict[Landmark, ImagePoint] | None:
    """The placed Landmarks of the view's nearest Calibration besides the one in effect at `frame`.

    The latest before `frame` comes first, then the earliest after it. None when there's none.
    """
    current = calibration_at(calibrations, camera_view, frame)
    others = sorted(
        (c for c in calibrations if c.camera_view is camera_view and c is not current),
        key=lambda c: (c.effective_from_frame > frame, abs(c.effective_from_frame - frame)),
    )
    for other in others:
        placed = {lm: ImagePoint(p.x, p.y) for lm, p in other.landmarks.items()}
        if placed:
            return placed
    return None


def _select_segments(
    segments: Sequence[PlaySegment],
    runnable: set[PlaySegment],
    wanted: list[TrackingSegment] | None,
    priority_frame: int | None,
    not_runnable: str,
) -> list[PlaySegment]:
    if wanted is None:
        chosen = runnable
    elif not wanted:
        raise HTTPException(status_code=422, detail="Choose at least one Play Segment")
    else:
        by_bounds = {(s.start_frame, s.end_frame, s.camera_view): s for s in segments}
        chosen = set()
        for want in wanted:
            matched = by_bounds.get((want.start_frame, want.end_frame, want.camera_view))
            if matched is None:
                raise HTTPException(status_code=422, detail="This Play Segment has changed")
            if matched not in runnable:
                raise HTTPException(status_code=422, detail=not_runnable)
            chosen.add(matched)
    return [s for s in prioritise_segments(segments, priority_frame) if s in chosen]


def _resolve_camera_motion_segments(
    rally_log: _OpenRallyLog,
    match_id: UUID,
    wanted: list[TrackingSegment] | None,
    priority_frame: int | None,
) -> tuple[
    _MatchVideoInputs, Path, list[PlaySegment], dict[tuple[CameraView, int], dict[int, Matrix]]
]:
    i = rally_log.motion_inputs(match_id)
    if i.video_path is None:
        raise HTTPException(status_code=422, detail="Download and convert footage first")
    reg_map = rally_log.motion.cache.landmark_frame_to_ref(i.video_path, i.segments, i.calibrations)
    calibrated = rally_log.motion.calibrated_segments(
        i.video_path, i.segments, i.calibrations, landmark_frame_to_ref=reg_map
    )
    requested = _select_segments(
        i.segments,
        calibrated,
        wanted,
        priority_frame,
        "This Play Segment needs a working Calibration",
    )
    return i, i.video_path, requested, reg_map


def _resolve_tracking_segments(
    rally_log: _OpenRallyLog,
    match_id: UUID,
    wanted: list[TrackingSegment] | None,
    priority_frame: int | None,
    task_kind: TaskKind,
) -> tuple[_MatchVideoInputs, Path, list[PlaySegment]]:
    """The Play Segments to run, in timeline order with the playhead's first: the `wanted` ones,
    or all a Task Kind can run on when None. Player Tracking runs on mapped Play Segments, and
    ball tracking on Main View and Sideline View ones, as it works in image space and needs no
    Calibration. Contacts and bounces are found where both the ball and the Players are tracked."""
    i = rally_log.motion_inputs(match_id)
    segments, video_path = i.segments, i.video_path
    if task_kind is TaskKind.BALL:
        runnable = {s for s in segments if s.camera_view in BALL_TRACKABLE_VIEWS}
        not_runnable = "Ball tracking runs on Main View and Sideline View Play Segments only"
    elif task_kind is TaskKind.BALL_EVENTS:
        runnable = ready_segments(rally_log.players.event_scores_for(), i.video_sha256, segments)
        not_runnable = "Track the ball and the Players on this Play Segment first"
    else:
        runnable = rally_log.motion.mapped_play_segments(video_path, segments, i.calibrations)
        not_runnable = "This Play Segment needs a working Calibration"
    if video_path is None:
        raise HTTPException(status_code=422, detail="Download and convert footage first")
    requested = _select_segments(segments, runnable, wanted, priority_frame, not_runnable)
    return i, video_path, requested


def create_app(
    db_path: Path | None,
    *,
    static_dir: Path = STATIC_DIR,
    footage_runner: CommandRunner | StreamRunner | None = None,
    player_backend_factory: Callable[[DevicePreference], VisionBackend] | None = None,
    ball_backend_factory: Callable[[DevicePreference], BallBackend] | None = None,
    cloud_factory: Callable[[], CloudServices] = default_cloud_services,
    peaks_of: LandmarkPeaks = landmark_peaks,
) -> FastAPI:
    """Builds the app, serving the Rally Log at `db_path`, or none until one is chosen in the app.

    Relative `SourceVideo.path` values are resolved against the Rally Log's workspace (ADR 0007).
    """
    rally_logs = _RallyLogs(
        None if db_path is None else existing_database_path(db_path),
        footage_runner=footage_runner,
        player_backend_factory=player_backend_factory,
        ball_backend_factory=ball_backend_factory,
        cloud_factory=cloud_factory,
    )

    cloud_deployer = Deployer()

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncGenerator[None]:
        try:
            yield
        finally:
            cloud_deployer.close()
            rally_logs.close()

    app = FastAPI(title="pb-tokei annotate", lifespan=lifespan)
    app.state.rally_logs = rally_logs
    app.state.cloud_deployer = cloud_deployer
    app.include_router(cloud_settings_router)
    app.include_router(cloud_gpu_router)
    app.include_router(ball_model_settings_router)

    # Reject cross-site mutating requests (POST, PUT, DELETE, PATCH) from other pages open in the
    # browser. Added before TrustedHostMiddleware so Host is checked outermost first.
    @app.middleware("http")
    async def check_same_origin(
        request: Request,
        call_next: Callable[[Request], Awaitable[Response]],
    ) -> Response:
        if request.method in MUTATING_METHODS:
            origin = request.headers.get("origin")
            host = request.headers.get("host", "")
            if origin not in _allowed_origins_for_host(host):
                return JSONResponse(
                    status_code=403,
                    content={"detail": "Cross-site request blocked: invalid Origin"},
                )
        return await call_next(request)

    app.add_middleware(TrustedHostMiddleware, allowed_hosts=list(ALLOWED_HOSTS))

    @app.exception_handler(duckdb.Error)
    async def rally_log_unavailable(_request: Request, exc: duckdb.Error) -> JSONResponse:
        # Most often the CLI is writing to the file at that moment; a retry will succeed.
        return JSONResponse(status_code=503, content={"detail": f"Rally Log unavailable: {exc}"})

    @app.exception_handler(ExactNameConflictError)
    async def exact_name_conflict(_request: Request, exc: ExactNameConflictError) -> JSONResponse:
        return JSONResponse(
            status_code=409,
            content={
                "detail": str(exc),
                "existing_id": str(exc.existing_id),
                "existing_name": exc.existing_name,
            },
        )

    # --- Rally Log -----------------------------------------------------------------------

    def rally_log_out() -> RallyLogOut:
        current = rally_logs.current
        return RallyLogOut(
            path=None if current is None else str(current.db_file),
            recent=[
                RecentRallyLogOut(path=str(p), exists=p.is_file()) for p in read_recent_rally_logs()
            ],
        )

    @app.get("/api/rally-log", operation_id="getRallyLog")
    def get_rally_log() -> RallyLogOut:
        return rally_log_out()

    def background_jobs() -> list[BackgroundJobOut]:
        current = rally_logs.current
        if current is None:
            return []
        jobs: list[BackgroundJobOut] = []
        for kind, items in (
            (BackgroundJobKind.FOOTAGE, current.footage.active_jobs()),
            (BackgroundJobKind.CAMERA_MOTION, current.motion.active_jobs()),
            (BackgroundJobKind.PLAYER_TRACKING, current.players.active_jobs()),
        ):
            for item in items:
                jobs.append(
                    BackgroundJobOut(
                        kind=kind,
                        match_id=item.match_id,
                        label=item.label,
                        state=item.state,
                        progress=item.progress,
                        starts_over=item.starts_over,
                    )
                )
        return jobs

    @app.get("/api/jobs", operation_id="listJobs")
    def list_jobs(response: Response) -> list[BackgroundJobOut]:
        response.headers["Cache-Control"] = "no-store"
        return background_jobs()

    @app.put("/api/jobs/paused", operation_id="setJobsPaused")
    def set_jobs_paused(body: JobsPausedIn) -> list[BackgroundJobOut]:
        """Pauses or unpauses every job queue. While paused, running jobs carry on, and queued and
        newly queued ones wait."""
        rally_logs.set_paused(body.paused)
        return background_jobs()

    @app.post("/api/rally-log", operation_id="openRallyLog")
    def open_rally_log(body: OpenRallyLogIn) -> RallyLogOut:
        """Switches the app to another Rally Log, or creates an empty one, and remembers it.

        404 if the file to open doesn't exist, 422 if it isn't a Rally Log or the folder for a new
        one doesn't exist, 409 if a new one's file already exists.
        """
        current = rally_logs.current
        base = Path.cwd() if current is None else current.db_file.parent
        requested = base / Path(body.path).expanduser()
        if body.create:
            if requested.suffix != RALLY_LOG_SUFFIX:
                requested = requested.with_name(requested.name + RALLY_LOG_SUFFIX)
            existing = existing_database_path(requested)
            if existing.exists():
                raise HTTPException(status_code=409, detail=f"Already exists: {existing}")
            try:
                target = database_creation_path(requested)
                prepare_database_parent(target)
                if not target.parent.is_dir():
                    raise HTTPException(status_code=422, detail=f"No such folder: {target.parent}")
                with TemporaryDirectory(dir=target.parent, prefix=".rally-log-") as temp:
                    staged = Path(temp) / target.name
                    with RallyLog.open(staged):
                        pass
                    try:
                        _publish_new_rally_log(staged, target)
                    except FileExistsError:
                        raise HTTPException(
                            status_code=409, detail=f"Already exists: {target}"
                        ) from None
            except (duckdb.Error, OSError, ValueError) as exc:
                raise HTTPException(
                    status_code=422, detail=f"Couldn't create {requested}: {exc}"
                ) from None
        else:
            target = existing_database_path(requested)
            if current is None or target != current.db_file:
                if not target.is_file():
                    raise HTTPException(status_code=404, detail=f"Rally Log not found: {target}")
                _check_is_rally_log(target)
        rally_logs.switch(target)
        write_last_rally_log(target)
        return rally_log_out()

    def _resolve_absolute_rally_log_path(path: str) -> Path:
        raw = Path(path).expanduser()
        if not raw.is_absolute():
            raise HTTPException(status_code=422, detail=f"Rally Log path must be absolute: {path}")
        return existing_database_path(raw)

    @app.delete("/api/rally-log/recent", operation_id="forgetRecentRallyLog")
    def forget_recent_rally_log(
        path: Annotated[str, Query(min_length=1)],
    ) -> RallyLogOut:
        """Removes a Rally Log from the recent list without touching its file on disk."""
        target = _resolve_absolute_rally_log_path(path)
        rally_logs.forget_recent(target)
        return rally_log_out()

    @app.delete("/api/rally-log", operation_id="deleteRallyLog")
    def delete_rally_log(
        path: Annotated[str, Query(min_length=1)],
    ) -> RallyLogOut:
        """Permanently deletes a Rally Log's `.duckdb` file (and DuckDB WAL sidecar) from disk
        and removes it from the recent list."""
        target = _resolve_absolute_rally_log_path(path)
        rally_logs.delete(target)
        return rally_log_out()

    # --- Players and Teams ---------------------------------------------------------------

    @app.get("/api/players", operation_id="listPlayers")
    def get_players(response: Response, rally_log: OpenLog) -> list[PlayerListEntry]:
        response.headers["Cache-Control"] = "no-store"
        return rally_log.run(list_players)

    @app.get(
        "/api/players/{player_id}", operation_id="getPlayer", response_model_exclude_unset=True
    )
    def get_player(
        player_id: UUID,
        response: Response,
        rally_log: OpenLog,
        filters: Annotated[PlayerMatchFilters, Query()],
    ) -> PlayerReport:
        snapshot = rally_log.run(lambda log: load_player_matches(log, PlayerId(player_id), filters))
        if snapshot is None:
            raise HTTPException(status_code=404, detail=f"Player not found: {player_id}")
        response.headers["Cache-Control"] = "no-store"
        return build_player_report(*snapshot)

    @app.patch("/api/players/{player_id}", operation_id="updatePlayer")
    def update_player(
        player_id: UUID, body: UpdatePlayerIn, rally_log: OpenLog, dry_run: bool = False
    ) -> PlayerEditOut:
        """Renames a Player or fixes handedness/gender across all Matches."""
        player, affected = rally_log.run(
            lambda log: edit_player(
                log,
                PlayerId(player_id),
                name=(
                    body.name
                    if "name" in body.model_fields_set and body.name is not None
                    else UNSET
                ),
                handedness=(
                    body.handedness
                    if "handedness" in body.model_fields_set and body.handedness is not None
                    else UNSET
                ),
                gender=(
                    body.gender
                    if "gender" in body.model_fields_set and body.gender is not None
                    else UNSET
                ),
                dry_run=dry_run,
            )
        )
        return PlayerEditOut(
            player=PlayerOut.from_domain(player), affected_matches=affected, dry_run=dry_run
        )

    @app.post("/api/players/{player_id}/merge", operation_id="mergePlayer")
    def merge_player_route(
        player_id: UUID, body: MergeIn, rally_log: OpenLog, dry_run: bool = False
    ) -> PlayerEditOut:
        """Replaces a Player with another across every Match and deletes the old one."""
        player, affected = rally_log.run(
            lambda log: merge_player(log, PlayerId(player_id), PlayerId(body.into), dry_run=dry_run)
        )
        return PlayerEditOut(
            player=PlayerOut.from_domain(player), affected_matches=affected, dry_run=dry_run
        )

    @app.patch("/api/tournaments/{tournament_id}", operation_id="updateTournament")
    def update_tournament(
        tournament_id: UUID,
        body: UpdateTournamentIn,
        rally_log: OpenLog,
        dry_run: bool = False,
    ) -> TournamentEditOut:
        """Edits a Tournament's name, Tour, or Rulebook across all its Matches."""
        tournament, affected = rally_log.run(
            lambda log: edit_tournament(
                log,
                TournamentId(tournament_id),
                name=body.name if body.name is not None else UNSET,
                tour=body.tour if body.tour is not None else UNSET,
                rulebook=body.rulebook if body.rulebook is not None else UNSET,
                dry_run=dry_run,
            )
        )
        return TournamentEditOut(tournament=tournament, affected_matches=affected, dry_run=dry_run)

    @app.post("/api/tournaments/{tournament_id}/merge", operation_id="mergeTournament")
    def merge_tournament_route(
        tournament_id: UUID, body: MergeIn, rally_log: OpenLog, dry_run: bool = False
    ) -> TournamentEditOut:
        """Moves every Match and Franchise Match onto another Tournament and deletes the old one."""
        tournament, affected = rally_log.run(
            lambda log: merge_tournament(
                log, TournamentId(tournament_id), TournamentId(body.into), dry_run=dry_run
            )
        )
        return TournamentEditOut(tournament=tournament, affected_matches=affected, dry_run=dry_run)

    @app.patch("/api/franchises/{franchise_id}", operation_id="updateFranchise")
    def update_franchise(
        franchise_id: UUID, body: UpdateFranchiseIn, rally_log: OpenLog, dry_run: bool = False
    ) -> FranchiseEditOut:
        """Renames a Franchise across all Franchise Matches."""
        franchise, affected = rally_log.run(
            lambda log: edit_franchise(
                log, FranchiseId(franchise_id), name=body.name, dry_run=dry_run
            )
        )
        return FranchiseEditOut(franchise=franchise, affected_matches=affected, dry_run=dry_run)

    @app.post("/api/franchises/{franchise_id}/merge", operation_id="mergeFranchise")
    def merge_franchise_route(
        franchise_id: UUID, body: MergeIn, rally_log: OpenLog, dry_run: bool = False
    ) -> FranchiseEditOut:
        """Moves every Franchise Match onto another Franchise and deletes the old one."""
        franchise, affected = rally_log.run(
            lambda log: merge_franchise(
                log, FranchiseId(franchise_id), FranchiseId(body.into), dry_run=dry_run
            )
        )
        return FranchiseEditOut(franchise=franchise, affected_matches=affected, dry_run=dry_run)

    @app.get("/api/teams", operation_id="listTeams")
    def get_teams(response: Response, rally_log: OpenLog) -> list[TeamListEntry]:
        response.headers["Cache-Control"] = "no-store"
        return rally_log.run(list_teams)

    @app.get("/api/teams/{team_id}", operation_id="getTeam", response_model_exclude_unset=True)
    def get_team(
        team_id: UUID,
        response: Response,
        rally_log: OpenLog,
        filters: Annotated[TeamMatchFilters, Query()],
    ) -> TeamReport:
        snapshot = rally_log.run(lambda log: load_team_matches(log, TeamId(team_id), filters))
        if snapshot is None:
            raise HTTPException(status_code=404, detail=f"Team not found: {team_id}")
        response.headers["Cache-Control"] = "no-store"
        return build_team_report(*snapshot)

    @app.get("/api/leaderboard", operation_id="getLeaderboard")
    def get_leaderboard(
        response: Response, rally_log: OpenLog, query: Annotated[LeaderboardQuery, Query()]
    ) -> Leaderboard:
        snapshot = rally_log.run(lambda log: load_leaderboard_matches(log, query))
        response.headers["Cache-Control"] = "no-store"
        return build_leaderboard(snapshot, query)

    @app.get("/api/compare", operation_id="getComparison")
    def get_comparison(
        response: Response, rally_log: OpenLog, query: Annotated[CompareQuery, Query()]
    ) -> Comparison:
        snapshot = rally_log.run(lambda log: load_comparison(log, query))
        response.headers["Cache-Control"] = "no-store"
        return build_comparison(snapshot)

    # --- Matches -------------------------------------------------------------------------

    @app.get("/api/matches", operation_id="listMatches")
    def list_matches(rally_log: OpenLog) -> list[MatchOut]:
        summaries = rally_log.run(lambda log: log.list_matches())
        return [match for match, _, _ in rally_log.match_views(summaries)]

    @app.get("/api/roster", operation_id="getRoster")
    def get_roster(rally_log: OpenLog) -> RosterOut:
        """The records used to fill in the New Match form for this Rally Log."""
        return rally_log.run(roster_catalog)

    def fetch_new_footage(rally_log: _OpenRallyLog, match_ids: Sequence[MatchId], url: str) -> None:
        """Starts one download of a new set-up's footage for all its Matches (ADR 0009)."""
        if not (url := url.strip()):
            return
        first, *others = match_ids
        try:
            validate_url(url)
            rally_log.footage.enqueue(
                first, url=url, cookies_from_browser=read_cookies_from_browser(), shared_with=others
            )
        except (FootageDownloadError, RuntimeError) as exc:
            for match_id in match_ids:
                rally_log.footage.record_enqueue_error(match_id, url, str(exc))

    @app.post("/api/matches", operation_id="createMatch", status_code=201)
    def create_match(body: CreateMatchIn, rally_log: OpenLog) -> CreatedMatchOut:
        """Sets up a PPA or APP Match and optionally starts fetching its footage after it is
        saved."""
        team_a, team_b = body.resolved_teams()
        match = rally_log.run(
            lambda log: create_match_record(
                log,
                date=body.date,
                tournament=body.tournament,
                tour=body.tour,
                rulebook=body.rulebook,
                team_a=team_a,
                team_b=team_b,
            )
        )
        fetch_new_footage(rally_log, [match.id], body.footage_url or "")
        return CreatedMatchOut(id=match.id)

    @app.post("/api/franchise-matches", operation_id="createFranchiseMatch", status_code=201)
    def create_franchise_match(
        body: CreateFranchiseMatchIn, rally_log: OpenLog
    ) -> CreatedFranchiseMatchOut:
        """Sets up a new MLP Franchise Match and its Matches, then optionally fetches the one
        broadcast they share."""
        matches = rally_log.run(
            lambda log: create_franchise_match_record(
                log,
                date=body.date,
                tournament=body.tournament,
                rulebook=body.rulebook,
                franchise_a=body.franchise_a,
                franchise_b=body.franchise_b,
                players=body.player_slots(),
                matchups=body.matchups(),
            )
        )
        match_ids = [match.id for match in matches]
        fetch_new_footage(rally_log, match_ids, body.footage_url or "")
        franchise_match_id = matches[0].franchise_match_id
        assert franchise_match_id is not None
        return CreatedFranchiseMatchOut(id=franchise_match_id, match_ids=match_ids)

    @app.get("/api/matches/{match_id}", operation_id="getMatch")
    def get_match(match_id: UUID, rally_log: OpenLog) -> MatchDetailOut:
        return rally_log.match_detail(match_id)

    @app.put("/api/matches/{match_id}/review", operation_id="markMatchReviewed", status_code=204)
    def mark_match_reviewed(match_id: UUID, body: list[GameIO], rally_log: OpenLog) -> None:
        """Confirms Review against the exact saved Rally Log the operator reviewed."""

        def confirm(log: RallyLog) -> bool:
            with log.transaction():
                summary = _match_summary_for_write(log, match_id)
                if rally_log.video(summary).status is not VideoStatus.READY:
                    raise ValueError("Review requires playable video")
                return log.mark_match_reviewed(
                    MatchId(match_id), [game.to_domain() for game in body]
                )

        if not rally_log.run_match_write(confirm):
            raise HTTPException(
                status_code=409,
                detail="The Rallies changed. Reload the Match before marking it reviewed.",
            )

    @app.patch("/api/matches/{match_id}", operation_id="updateMatch")
    def update_match(match_id: UUID, body: UpdateMatchIn, rally_log: OpenLog) -> MatchDetailOut:
        """Updates a Match's date, Tournament, Franchise Match, Position, and/or Gold Set flag."""
        mid = MatchId(match_id)
        date_arg: datetime.date | Unset = (
            body.date if "date" in body.model_fields_set and body.date is not None else UNSET
        )
        tournament_arg: TournamentId | tuple[str, Tour, str | None] | Unset
        if "tournament" not in body.model_fields_set or body.tournament is None:
            tournament_arg = UNSET
        elif isinstance(body.tournament, NewTournamentIn):
            tournament_arg = (body.tournament.name, body.tournament.tour, body.tournament.rulebook)
        else:
            tournament_arg = TournamentId(body.tournament)

        fm_arg: RosterFranchiseMatch | None | Unset
        if "franchise_match" not in body.model_fields_set:
            fm_arg = UNSET
            create_new_fm = False
        elif body.franchise_match is None:
            fm_arg = None
            create_new_fm = False
        else:
            fm_arg = body.franchise_match.to_edit_roster()
            create_new_fm = body.franchise_match.create_new
        position_arg: FranchisePosition | None | Unset = (
            body.franchise_position if "franchise_position" in body.model_fields_set else UNSET
        )

        def apply(log: RallyLog) -> None:
            with log.transaction():
                if body.edits_setup:
                    edit_match_setup(
                        log,
                        mid,
                        date=date_arg,
                        tournament=tournament_arg,
                        franchise_match=fm_arg,
                        create_new_franchise_match=create_new_fm,
                        franchise_position=position_arg,
                    )
                if body.gold_set is not None:
                    log.set_match_gold_set(mid, body.gold_set)

        rally_log.run(apply)
        return rally_log.match_detail(match_id)

    @app.delete("/api/matches/{match_id}", operation_id="deleteMatch")
    def delete_match(match_id: UUID, rally_log: OpenLog) -> DeletedMatchOut:
        """Hard-deletes a Match and any orphans, then cancels any footage/tracking jobs for it."""
        mid = MatchId(match_id)
        rally_log.run(lambda log: delete_match_record(log, mid))
        rally_log.players.cancel_match(mid)
        rally_log.footage.cancel(mid)
        rally_log.footage.wait_for(mid, timeout=5.0)
        rally_log.motion.cancel_match(mid)
        return DeletedMatchOut(id=match_id)

    @app.post("/api/matches/{match_id}/replace-player", operation_id="replaceMatchPlayer")
    def replace_match_player_route(
        match_id: UUID, body: ReplacePlayerIn, rally_log: OpenLog
    ) -> MatchDetailOut:
        """Replaces one Player in a Match and rewrites every annotation reference."""
        mid = MatchId(match_id)
        target = (
            RosterPlayer(body.to.name, body.to.handedness, body.to.gender)
            if isinstance(body.to, NewPlayerIn)
            else PlayerId(body.to)
        )
        rally_log.run(
            lambda log: replace_match_player(log, mid, PlayerId(body.from_player_id), target)
        )
        return rally_log.match_detail(match_id)

    @app.get(
        "/api/matches/{match_id}/report",
        operation_id="getMatchReport",
        response_model_exclude_unset=True,
    )
    def get_match_report(match_id: UUID, response: Response, rally_log: OpenLog) -> MatchReport:
        mid = MatchId(match_id)

        def load(log: RallyLog) -> tuple[Match, MatchRoster, str]:
            with log.transaction():
                roster = log.get_match_roster(mid)
                match = log.load_match(mid)
                tournament = log.get_tournament(match.tournament_id).name
            return match, roster, tournament

        match, roster, tournament = rally_log.run(load)
        response.headers["Cache-Control"] = "no-store"
        return build_report(match, roster, tournament, compute_stats(((match, roster),)))

    @app.put(
        "/api/matches/{match_id}/operator-sessions/{session_id}",
        operation_id="upsertOperatorSession",
    )
    def upsert_operator_session(
        match_id: UUID, session_id: UUID, body: OperatorSessionIn, rally_log: OpenLog
    ) -> OperatorTimeOut:
        def save(log: RallyLog) -> OperatorTimeSummary:
            session = OperatorSession(
                session_id, body.workspace, body.started_at, body.ended_at, body.active_seconds
            )
            return log.upsert_operator_session(MatchId(match_id), session)

        return OperatorTimeOut.from_summary(rally_log.run_match_write(save))

    @app.get("/api/matches/{match_id}/footage", operation_id="getMatchFootage")
    def get_match_footage(match_id: UUID, rally_log: OpenLog) -> FootageJobOut:
        summary, video = rally_log.lookup(match_id)
        return rally_log.footage.status(summary.id, ready_url=video.ready_url)

    @app.post("/api/matches/{match_id}/footage/fetch", operation_id="fetchMatchFootage")
    def fetch_match_footage(
        match_id: UUID,
        body: FetchFootageIn,
        rally_log: OpenLog,
    ) -> FootageJobOut:
        """Queues a background download and/or 60 fps conversion for a Match (ADR 0009)."""
        summary, video = rally_log.lookup(match_id)

        should_save_cookies = "cookies_from_browser" in body.model_fields_set
        if should_save_cookies:
            raw_cookies = body.cookies_from_browser
            if raw_cookies is None or not raw_cookies.strip():
                cookies_spec: str | None = None
            else:
                try:
                    cookies_spec = validate_cookies_from_browser(raw_cookies)
                except FootageDownloadError as exc:
                    raise HTTPException(status_code=422, detail=str(exc)) from None
        else:
            cookies_spec = read_cookies_from_browser()

        raw_url = None if body.url is None else body.url.strip()
        provided_url = raw_url if raw_url else None
        if provided_url is not None:
            try:
                validate_url(provided_url)
            except FootageDownloadError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from None

        recorded_url = None if summary.source_video is None else summary.source_video.url
        same_as_recorded = provided_url is None or (
            recorded_url is not None and provided_url == recorded_url
        )

        # Already playable for the same URL: nothing to do.
        if video.status is VideoStatus.READY and same_as_recorded:
            return rally_log.footage.status(summary.id, ready_url=video.ready_url)

        convert_source: Path | None = None
        target_url: str | None = None
        if same_as_recorded and video.original_present and video.source_path is not None:
            # Original is already on disk: skip straight to converting.
            convert_source = video.source_path
        elif provided_url is not None:
            target_url = provided_url
        elif recorded_url is not None:
            try:
                validate_url(recorded_url)
            except FootageDownloadError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from None
            target_url = recorded_url
        else:
            raise HTTPException(
                status_code=422,
                detail="Provide a video URL: this Match has no recorded Source Video yet",
            )

        try:
            job = rally_log.footage.enqueue(
                summary.id,
                url=target_url,
                convert_source=convert_source,
                cookies_from_browser=cookies_spec,
            )
        except FootageJobConflictError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from None

        if should_save_cookies:
            write_cookies_from_browser(cookies_spec)
            job = job.model_copy(update={"cookies_from_browser": cookies_spec})
        return job

    @app.post("/api/matches/{match_id}/footage/cancel", operation_id="cancelMatchFootage")
    def cancel_match_footage(match_id: UUID, rally_log: OpenLog) -> FootageJobOut:
        """Cancels an active footage job or removes a queued one."""
        summary, _video = rally_log.lookup(match_id)
        return rally_log.footage.cancel(summary.id)

    @app.get(
        "/api/matches/{match_id}/video",
        operation_id="getMatchVideo",
        response_class=FileResponse,
        responses={200: {"content": {"video/mp4": {}}}, 206: {"content": {"video/mp4": {}}}},
    )
    def get_match_video(match_id: UUID, rally_log: OpenLog) -> FileResponse:
        # The Rally Log is closed before the file streams, which can take as long as playback.
        _summary, video = rally_log.lookup(match_id)
        if video.status is not VideoStatus.READY or video.converted_path is None:
            raise HTTPException(status_code=404, detail=f"No converted video for Match {match_id}")
        return FileResponse(video.converted_path, media_type="video/mp4")

    # --- Play Segments and Calibrations --------------------------------------------------

    @app.get("/api/matches/{match_id}/play-segments", operation_id="getPlaySegments")
    def get_play_segments(match_id: UUID, rally_log: OpenLog) -> list[PlaySegmentIO]:
        segments = rally_log.run(lambda log: log.get_play_segments(MatchId(match_id)))
        return [PlaySegmentIO.from_domain(s) for s in segments]

    @app.put("/api/matches/{match_id}/play-segments", operation_id="replacePlaySegments")
    def replace_play_segments(
        match_id: UUID, body: list[PlaySegmentIO], rally_log: OpenLog
    ) -> list[PlaySegmentIO]:
        """Replaces all of a Match's Play Segments. 422 if any two share a frame."""

        def change(log: RallyLog) -> tuple[PlaySegment, ...]:
            mid = MatchId(match_id)
            log.replace_play_segments(mid, [s.to_domain() for s in body])
            segments = log.get_play_segments(mid)
            calibrations = log.get_calibrations(mid)
            rally_log.players.discard_changed_segments(mid, segments)
            rally_log.motion.reconcile(mid, segments, calibrations)
            return segments

        return [PlaySegmentIO.from_domain(s) for s in rally_log.run_match_write(change)]

    @app.get("/api/matches/{match_id}/calibrations", operation_id="getCalibrations")
    def get_calibrations(match_id: UUID, rally_log: OpenLog) -> list[CalibrationOut]:
        mid = MatchId(match_id)

        def load(
            log: RallyLog,
        ) -> tuple[tuple[Calibration, ...], tuple[PlaySegment, ...], SourceVideo | None]:
            calibrations = log.get_calibrations(mid)
            segments = log.get_play_segments(mid)
            summary = log.get_match_summary(mid)
            return calibrations, segments, summary.source_video

        calibrations, segments, source_video = rally_log.run(load)
        return rally_log.fit_calibrations(calibrations, segments, source_video)

    @app.put(
        "/api/matches/{match_id}/calibrations/{camera_view}", operation_id="replaceCalibrations"
    )
    def replace_calibrations(
        match_id: UUID, camera_view: CameraView, body: list[CalibrationIn], rally_log: OpenLog
    ) -> list[CalibrationOut]:
        """Replaces a Match's Calibrations of one Camera View, returning them with their fits."""
        mid = MatchId(match_id)
        summary, video = rally_log.lookup_for_write(match_id)
        if video.status is VideoStatus.READY and video.converted_path is not None:
            frame_count = video_frame_count(video.converted_path)
            if frame_count is not None:
                for item in body:
                    if item.reference_frame >= frame_count:
                        raise HTTPException(
                            status_code=422,
                            detail=(
                                f"reference_frame {item.reference_frame} is outside the video "
                                f"(length {frame_count} frames)"
                            ),
                        )
                    for lm, placed in item.landmarks.items():
                        if placed.frame >= frame_count:
                            raise HTTPException(
                                status_code=422,
                                detail=(
                                    f"Landmark {lm.value} frame {placed.frame} is outside the "
                                    f"video (length {frame_count} frames)"
                                ),
                            )

        def change(
            log: RallyLog,
        ) -> tuple[list[Calibration], tuple[PlaySegment, ...]]:
            calibrations = [c.to_domain(camera_view) for c in body]
            log.replace_calibrations(mid, camera_view, calibrations)
            saved = log.get_calibrations(mid)
            segments = log.get_play_segments(mid)
            rally_log.motion.reconcile(mid, segments, saved)
            return [c for c in saved if c.camera_view is camera_view], segments

        saved_of_view, segments = rally_log.run_match_write(change)
        return rally_log.fit_calibrations(saved_of_view, segments, summary.source_video)

    @app.post(
        "/api/matches/{match_id}/calibrations/{camera_view}/detect-landmarks",
        operation_id="detectLandmarks",
    )
    def detect_calibration_landmarks(
        match_id: UUID, camera_view: CameraView, body: DetectLandmarksIn, rally_log: OpenLog
    ) -> DetectLandmarksOut:
        """Finds the court on a frame and says where each Landmark is. 503 if the Landmark model's
        weights can't be fetched and the hints don't place the court without it.

        Writes nothing: the operator's Calibration is saved by `replaceCalibrations`. An earlier
        Calibration of the view decides which way round the court is when no hints do.
        """
        mid = MatchId(match_id)
        _summary, video = rally_log.lookup(match_id)
        if video.status is not VideoStatus.READY or video.converted_path is None:
            raise HTTPException(status_code=409, detail="The Match's video isn't converted yet")
        frame_count = video_frame_count(video.converted_path)
        if frame_count is not None and body.frame >= frame_count:
            raise HTTPException(
                status_code=422,
                detail=f"frame {body.frame} is outside the video (length {frame_count} frames)",
            )
        with FrameReader(video.converted_path) as reader:
            reader.seek(body.frame)
            bgr = reader.read() if reader.is_open else None
        if bgr is None:
            raise HTTPException(status_code=422, detail=f"frame {body.frame} can't be read")
        hints = {lm: ImagePoint(p.x, p.y) for lm, p in body.hints.items()}
        try:
            peaks = peaks_of(bgr)
        except PlayerTrackingError as exc:
            if fit_landmarks(hints) is None:
                raise HTTPException(status_code=503, detail=str(exc)) from exc
            peaks = None
        calibrations = rally_log.run(lambda log: log.get_calibrations(mid))
        detection = detect_landmarks(
            bgr,
            peaks=peaks,
            view=camera_view,
            hints=hints,
            prior=_prior_landmarks(calibrations, camera_view, body.frame),
        )
        if detection is None:
            return DetectLandmarksOut(found=False, landmarks={}, not_visible=[], expected={})
        return DetectLandmarksOut(
            found=True,
            landmarks={lm: FramePointIO.from_domain(p) for lm, p in detection.placed.items()},
            not_visible=sorted(detection.out_of_shot, key=list(Landmark).index),
            expected={lm: FramePointIO.from_domain(p) for lm, p in detection.expected.items()},
        )

    # --- Games, Rallies and Shots ----------------------------------------------------------

    @app.get("/api/matches/{match_id}/games", operation_id="getGames")
    def get_games(match_id: UUID, rally_log: OpenLog) -> list[GameIO]:
        return games_from_domain(rally_log.run(lambda log: log.get_games(MatchId(match_id))))

    @app.put("/api/matches/{match_id}/games", operation_id="replaceGames")
    def replace_games(match_id: UUID, body: list[GameIO], rally_log: OpenLog) -> list[GameIO]:
        """Replaces all of a Match's Games, Adjustments, Rallies, Lets, Shots and Observation
        Gaps, leaving its Play Segments, Calibrations, Player anchors and Team ends. 422 if a
        frame is outside the video or a Team or Player isn't in the Match."""
        mid = MatchId(match_id)
        _summary, video = rally_log.lookup_for_write(match_id)
        if video.status is VideoStatus.READY and video.converted_path is not None:
            frame_count = video_frame_count(video.converted_path)
            if frame_count is not None:
                for what, frame in frames_in(body):
                    if frame >= frame_count:
                        raise HTTPException(
                            status_code=422,
                            detail=(
                                f"{what} frame {frame} is outside the video "
                                f"(length {frame_count} frames)"
                            ),
                        )

        def change(log: RallyLog) -> list[GameIO]:
            log.replace_games(mid, [g.to_domain() for g in body])
            return games_from_domain(log.get_games(mid))

        return rally_log.run_match_write(change)

    @app.get("/api/matches/{match_id}/rule-check-flags", operation_id="getRuleCheckFlags")
    def get_rule_check_flags(match_id: UUID, rally_log: OpenLog) -> list[RuleCheckFlagOut]:
        flags = rally_log.run(lambda log: log.get_rule_check_flags(MatchId(match_id)))
        return [
            RuleCheckFlagOut(key=flag.key, note=flag.note, evidence=flag.evidence) for flag in flags
        ]

    @app.put(
        "/api/matches/{match_id}/rule-check-flags/{key}",
        operation_id="setRuleCheckFlag",
        status_code=204,
    )
    def set_rule_check_flag(
        match_id: UUID, key: RuleCheckFlagKey, body: RuleCheckFlagIn, rally_log: OpenLog
    ) -> None:
        flag = RuleCheckFlag(key, body.note, body.evidence)
        if not rally_log.run_match_write(
            lambda log: log.set_rule_check_flag(MatchId(match_id), flag)
        ):
            raise HTTPException(
                status_code=409, detail="The rule check's inputs changed. Reload to flag it."
            )

    @app.delete(
        "/api/matches/{match_id}/rule-check-flags/{key}",
        operation_id="deleteRuleCheckFlag",
        status_code=204,
    )
    def delete_rule_check_flag(match_id: UUID, key: RuleCheckFlagKey, rally_log: OpenLog) -> None:
        rally_log.run_match_write(lambda log: log.delete_rule_check_flag(MatchId(match_id), key))

    # --- Camera Motion -------------------------------------------------------------------

    @app.get("/api/matches/{match_id}/camera-motion", operation_id="getCameraMotion")
    def get_camera_motion(match_id: UUID, rally_log: OpenLog) -> CameraMotionOut:
        i = rally_log.motion_inputs(match_id)
        return rally_log.motion.status(i.match_id, i.video_path, i.segments, i.calibrations)

    @app.post("/api/matches/{match_id}/camera-motion/track", operation_id="trackCameraMotion")
    def track_camera_motion(
        match_id: UUID,
        rally_log: OpenLog,
        wait: bool = False,
        body: Annotated[TrackCameraMotionIn | None, Body()] = None,
    ) -> CameraMotionOut:
        """Queues Camera Motion tracking for the listed Play Segments or all calibrated ones."""
        opts = TrackCameraMotionIn() if body is None else body
        pre = rally_log.motion_inputs(match_id)
        if pre.video_path is not None:
            rally_log.motion.cache.landmark_frame_to_ref(
                pre.video_path, pre.segments, pre.calibrations
            )
        with match_write_lock:
            i, video_path, requested, reg_map = _resolve_camera_motion_segments(
                rally_log, match_id, opts.segments, opts.priority_frame
            )
            try:
                events = rally_log.motion.enqueue(
                    i.match_id,
                    video_path,
                    i.segments,
                    i.calibrations,
                    requested=requested,
                    explicit=opts.segments is not None,
                    landmark_frame_to_ref=reg_map,
                )
            except RuntimeError as exc:
                raise HTTPException(status_code=409, detail=str(exc)) from None
        if wait or opts.wait:
            for event in events:
                event.wait()
        return get_camera_motion(match_id, rally_log)

    @app.post(
        "/api/matches/{match_id}/camera-motion/{item_id}/cancel",
        operation_id="cancelCameraMotion",
    )
    def cancel_camera_motion(match_id: UUID, item_id: UUID, rally_log: OpenLog) -> CameraMotionOut:
        """Cancels one waiting or running Camera Motion queue item."""
        try:
            rally_log.motion.cancel(MatchId(match_id), item_id)
        except KeyError:
            raise HTTPException(status_code=404, detail="Camera Motion item not found") from None
        return get_camera_motion(match_id, rally_log)

    @app.post(
        "/api/matches/{match_id}/camera-motion/{item_id}/reorder",
        operation_id="reorderCameraMotion",
    )
    def reorder_camera_motion(
        match_id: UUID, item_id: UUID, body: ReorderTrackingIn, rally_log: OpenLog
    ) -> CameraMotionOut:
        """Moves one waiting Camera Motion item relative to the server-wide queue."""
        try:
            rally_log.motion.reorder(MatchId(match_id), item_id, body)
        except KeyError:
            raise HTTPException(status_code=404, detail="Camera Motion item not found") from None
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from None
        return get_camera_motion(match_id, rally_log)

    @app.get("/api/matches/{match_id}/camera-motion/frames", operation_id="getCameraMotionFrames")
    def get_camera_motion_frames(
        match_id: UUID,
        rally_log: OpenLog,
        start_frame: int = Query(ge=0),
        end_frame: int = Query(ge=0),
    ) -> CameraMotionFramesOut:
        """Per-frame court-to-image matrices across an inclusive frame window."""
        i = rally_log.motion_inputs(match_id)
        try:
            return rally_log.motion.frames(
                i.video_path, i.segments, i.calibrations, start_frame, end_frame
            )
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from None

    # --- Player Anchors, Team Ends, and Player Tracking ----------------------------------

    @app.get("/api/matches/{match_id}/player-anchors", operation_id="getPlayerAnchors")
    def get_player_anchors(match_id: UUID, rally_log: OpenLog) -> list[PlayerAnchorIO]:
        anchors = rally_log.run(lambda log: log.get_player_anchors(MatchId(match_id)))
        return [PlayerAnchorIO.from_domain(a) for a in anchors]

    @app.put("/api/matches/{match_id}/player-anchors", operation_id="replacePlayerAnchors")
    def replace_player_anchors(
        match_id: UUID, body: list[PlayerAnchorIO], rally_log: OpenLog
    ) -> list[PlayerAnchorIO]:
        """Replaces all operator-placed Player anchors for a Match."""
        mid = MatchId(match_id)
        _summary, video = rally_log.lookup_for_write(match_id)
        if video.status is VideoStatus.READY and video.converted_path is not None:
            frame_count = video_frame_count(video.converted_path)
            if frame_count is not None:
                for item in body:
                    if item.frame >= frame_count:
                        raise HTTPException(
                            status_code=422,
                            detail=(
                                f"Player anchor frame {item.frame} is outside the video "
                                f"(length {frame_count} frames)"
                            ),
                        )

        def change(log: RallyLog) -> tuple[PlayerAnchor, ...]:
            log.replace_player_anchors(mid, [a.to_domain() for a in body])
            return log.get_player_anchors(mid)

        return [PlayerAnchorIO.from_domain(a) for a in rally_log.run_match_write(change)]

    @app.get("/api/matches/{match_id}/team-ends", operation_id="getTeamEnds")
    def get_team_ends(match_id: UUID, rally_log: OpenLog) -> list[TeamEndIO]:
        ends = rally_log.run(lambda log: log.get_team_ends(MatchId(match_id)))
        return [TeamEndIO.from_domain(te) for te in ends]

    @app.put("/api/matches/{match_id}/team-ends", operation_id="replaceTeamEnds")
    def replace_team_ends(
        match_id: UUID, body: list[TeamEndIO], rally_log: OpenLog
    ) -> list[TeamEndIO]:
        """Replaces all `team_ends` records for a Match."""
        mid = MatchId(match_id)
        _summary, video = rally_log.lookup_for_write(match_id)
        if video.status is VideoStatus.READY and video.converted_path is not None:
            frame_count = video_frame_count(video.converted_path)
            if frame_count is not None:
                for item in body:
                    if item.effective_from_frame >= frame_count:
                        raise HTTPException(
                            status_code=422,
                            detail=(
                                f"TeamEnd frame {item.effective_from_frame} is outside the video "
                                f"(length {frame_count} frames)"
                            ),
                        )

        def change(log: RallyLog) -> tuple[TeamEnd, ...]:
            log.replace_team_ends(mid, [te.to_domain() for te in body])
            return log.get_team_ends(mid)

        return [TeamEndIO.from_domain(te) for te in rally_log.run_match_write(change)]

    @app.get("/api/matches/{match_id}/player-tracking", operation_id="getPlayerTracking")
    def get_player_tracking(match_id: UUID, rally_log: OpenLog) -> PlayerTrackingOut:
        """Returns Match segment states and the ordered server-wide active queue."""
        i = rally_log.motion_inputs(match_id)
        mapped = rally_log.motion.mapped_play_segments(i.video_path, i.segments, i.calibrations)
        return rally_log.players.status(
            i.match_id, i.video_path, i.video_sha256, i.segments, mapped
        )

    @app.post(
        "/api/matches/{match_id}/player-tracking/cloud-estimate",
        operation_id="estimateCloudPlayerTracking",
    )
    def estimate_cloud_player_tracking(
        match_id: UUID,
        rally_log: OpenLog,
        response: Response,
        body: Annotated[CloudTrackEstimateIn | None, Body()] = None,
    ) -> CloudBatchEstimate:
        """Estimates cloud GPU cost and time for the listed Play Segments or all of the Task
        Kind's untracked Play Segments."""
        response.headers["Cache-Control"] = "no-store"
        opts = CloudTrackEstimateIn() if body is None else body
        i, video_path, requested = _resolve_tracking_segments(
            rally_log, match_id, opts.segments, opts.priority_frame, opts.task_kind
        )
        try:
            return rally_log.players.estimate_cloud_batch(
                i.match_id, video_path, i.video_sha256, requested, opts.task_kind
            )
        except CloudGuardrailsError as exc:
            raise HTTPException(status_code=500, detail=str(exc)) from None

    @app.post("/api/matches/{match_id}/player-tracking/track", operation_id="trackPlayers")
    def track_players(
        match_id: UUID,
        rally_log: OpenLog,
        body: Annotated[TrackPlayersIn | None, Body()] = None,
    ) -> PlayerTrackingOut:
        """Queues the listed Play Segments or all of the Task Kind's untracked Play Segments."""
        opts = TrackPlayersIn() if body is None else body
        if opts.task_kind is TaskKind.BALL_EVENTS and opts.backend is ComputeBackend.LOCAL:
            raise HTTPException(
                status_code=422, detail="Finding contacts and bounces runs on cloud only"
            )
        with match_write_lock:
            i, video_path, requested = _resolve_tracking_segments(
                rally_log, match_id, opts.segments, opts.priority_frame, opts.task_kind
            )
            try:
                events = rally_log.players.enqueue(
                    i.match_id,
                    video_path,
                    i.video_sha256,
                    requested,
                    device=opts.device,
                    front=opts.front,
                    backend=opts.backend,
                    task_kind=opts.task_kind,
                )
            except CloudGuardrailsError as exc:
                raise HTTPException(status_code=500, detail=str(exc)) from None
            except CloudBatchRefusedError as exc:
                raise HTTPException(status_code=409, detail=str(exc)) from None
            except RuntimeError as exc:
                raise HTTPException(status_code=409, detail=str(exc)) from None
        if opts.wait:
            for event in events:
                event.wait()
        return get_player_tracking(match_id, rally_log)

    @app.post(
        "/api/matches/{match_id}/player-tracking/{item_id}/cancel",
        operation_id="cancelPlayerTracking",
    )
    def cancel_player_tracking(
        match_id: UUID, item_id: UUID, rally_log: OpenLog
    ) -> PlayerTrackingOut:
        """Cancels one waiting or running queue item."""
        try:
            rally_log.players.cancel(MatchId(match_id), item_id)
        except KeyError:
            raise HTTPException(status_code=404, detail="Player Tracking item not found") from None
        return get_player_tracking(match_id, rally_log)

    @app.post(
        "/api/matches/{match_id}/player-tracking/{item_id}/reorder",
        operation_id="reorderPlayerTracking",
    )
    def reorder_player_tracking(
        match_id: UUID, item_id: UUID, body: ReorderTrackingIn, rally_log: OpenLog
    ) -> PlayerTrackingOut:
        """Moves one waiting item relative to the server-wide queue."""
        try:
            rally_log.players.reorder(MatchId(match_id), item_id, body)
        except KeyError:
            raise HTTPException(status_code=404, detail="Player Tracking item not found") from None
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from None
        return get_player_tracking(match_id, rally_log)

    @app.post(
        "/api/matches/{match_id}/player-tracking/solve/retry", operation_id="retryLayer2Solve"
    )
    def retry_layer2_solve(match_id: UUID, rally_log: OpenLog) -> PlayerTrackingOut:
        """Starts the Layer 2 solve again when it failed. Does nothing otherwise.

        Starts it through the frames path, the only place that assembles Layer 2 inputs.
        """
        rally_log.players.retry_solve(MatchId(match_id))
        get_player_tracking_frames(match_id, rally_log, start_frame=0, end_frame=0)
        return get_player_tracking(match_id, rally_log)

    @app.get(
        "/api/matches/{match_id}/player-tracking/frames", operation_id="getPlayerTrackingFrames"
    )
    def get_player_tracking_frames(
        match_id: UUID,
        rally_log: OpenLog,
        start_frame: int = Query(ge=0),
        end_frame: int = Query(ge=0),
    ) -> PlayerTrackingFramesOut:
        """Windowed detections and resolved Player positions, Zones, and Settled facts."""
        i = rally_log.player_tracking_inputs(match_id)
        try:
            return rally_log.players.frames(
                i.match_id,
                i.video_path,
                i.video_sha256,
                i.roster,
                i.segments,
                i.calibrations,
                i.anchors,
                i.team_ends,
                start_frame,
                end_frame,
            )
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from None

    @app.get("/api/matches/{match_id}/ball-tracking/frames", operation_id="getBallTrackingFrames")
    def get_ball_tracking_frames(
        match_id: UUID,
        rally_log: OpenLog,
        start_frame: int = Query(ge=0),
        end_frame: int = Query(ge=0),
    ) -> BallTrackingFramesOut:
        """Windowed Layer 2 ball tracks and court projections on Main View and Sideline View Play
        Segments."""
        i = rally_log.motion_inputs(match_id)
        try:
            return rally_log.ball.frames(
                i.video_path,
                i.video_sha256,
                i.segments,
                i.calibrations,
                start_frame,
                end_frame,
            )
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from None

    @app.get("/api/matches/{match_id}/ball-tracking/events", operation_id="getBallTrackingEvents")
    def get_ball_tracking_events(
        match_id: UUID,
        rally_log: OpenLog,
    ) -> BallTrackingEventsOut:
        """Contacts, bounces and net crossings on tracked Play Segments: contacts and bounces from
        the learned event model where it has run, and from the Main View event rules elsewhere."""
        i = rally_log.player_tracking_inputs(match_id)
        if not rally_log.ball.has_tracked_segments(i.video_sha256, i.segments):
            return no_ball_events()
        player_tracking, player_key, player_solve = rally_log.latest_player_layer2(i)
        return rally_log.ball.events(
            i.video_path,
            i.video_sha256,
            i.segments,
            i.calibrations,
            player_tracking=player_tracking,
            player_layer2_key=player_key,
            player_solve=player_solve,
        )

    @app.get("/api/matches/{match_id}/ball-tracking/flights", operation_id="getBallFlights")
    def get_ball_flights(
        match_id: UUID,
        rally_log: OpenLog,
        start_frame: int = Query(ge=0),
    ) -> BallFlightsOut:
        """The ball's fitted 3D path in the Play Segment that starts at `start_frame`. 404 when
        there is none."""
        i = rally_log.player_tracking_inputs(match_id)
        segment = next((s for s in i.segments if s.start_frame == start_frame), None)
        if segment is None:
            raise HTTPException(status_code=404, detail="No Play Segment starts there")
        player_tracking, player_key, player_solve = None, None, Layer2SolveState.IDLE
        if rally_log.ball.has_tracked_segments(i.video_sha256, (segment,)):
            player_tracking, player_key, player_solve = rally_log.latest_player_layer2(i)
        games = rally_log.run(lambda log: log.get_games(i.match_id))
        return rally_log.ball.flights(
            i.video_path,
            i.video_sha256,
            segment,
            i.segments,
            i.calibrations,
            recorded_shots(games, segment),
            player_tracking=player_tracking,
            player_layer2_key=player_key,
            player_solve=player_solve,
        )

    # --- Ball labels ---------------------------------------------------------------------

    @app.get("/api/matches/{match_id}/ball-labels", operation_id="getBallLabels")
    def get_ball_labels(match_id: UUID, rally_log: OpenLog) -> BallLabelsOut:
        """The Main View and Sideline View Play Segments and Label Clips with their labels. 409 in
        the Gold Set."""
        return rally_log.ball_labels.overview(rally_log.ball_label_target(match_id))

    @app.get("/api/matches/{match_id}/ball-labels/proposals", operation_id="getBallProposals")
    def get_ball_proposals(
        match_id: UUID,
        rally_log: OpenLog,
        start_frame: int = Query(ge=0),
        end_frame: int = Query(ge=0),
    ) -> BallProposalsOut:
        """The ball model's cached point on each frame, inside one Main View or Sideline View Play
        Segment."""
        target = rally_log.ball_label_target(match_id)
        return rally_log.ball_labels.proposals(target, start_frame, end_frame)

    @app.get(
        "/api/matches/{match_id}/ball-labels/repeated-frames", operation_id="getRepeatedFrames"
    )
    def get_repeated_frames(
        match_id: UUID,
        rally_log: OpenLog,
        start_frame: int = Query(ge=0),
        end_frame: int = Query(ge=0),
    ) -> RepeatedFramesOut:
        """The Repeated Frames of the Play Segment holding these frames, which fill-in gives the
        label of the picture they repeat. Reads the video the first time, which takes seconds."""
        target = rally_log.ball_label_target(match_id)
        return rally_log.ball_labels.repeated_frames(target, start_frame, end_frame)

    @app.post("/api/matches/{match_id}/ball-labels/clips", operation_id="addLabelClip")
    def add_label_clip(match_id: UUID, body: LabelClipCreateIn, rally_log: OpenLog) -> LabelClipOut:
        """Adds a Label Clip inside one Main View or Sideline View Play Segment. 409 if it overlaps
        another."""
        return rally_log.ball_labels.add_clip(rally_log.ball_label_target(match_id), body)

    @app.put(
        "/api/matches/{match_id}/ball-labels/clips/{start_frame}", operation_id="resizeLabelClip"
    )
    def resize_label_clip(
        match_id: UUID, start_frame: int, body: LabelClipIn, rally_log: OpenLog
    ) -> LabelClipOut:
        """Moves the edges of the Label Clip starting at `start_frame`, deleting its labels
        outside the new range. 404 if no clip starts there, 409 if it would overlap another."""
        target = rally_log.ball_label_target(match_id)
        return rally_log.ball_labels.resize_clip(target, start_frame, body)

    @app.delete(
        "/api/matches/{match_id}/ball-labels/clips/{start_frame}",
        operation_id="deleteLabelClip",
        status_code=204,
    )
    def delete_label_clip(match_id: UUID, start_frame: int, rally_log: OpenLog) -> None:
        """Deletes the Label Clip starting at `start_frame` and its labels."""
        rally_log.ball_labels.delete_clip(rally_log.ball_label_target(match_id), start_frame)

    @app.put("/api/matches/{match_id}/ball-labels/test-video", operation_id="setBallTestVideo")
    def set_ball_test_video(match_id: UUID, body: TestVideoIn, rally_log: OpenLog) -> BallLabelsOut:
        """Flags or unflags this Match's video as the test video: its clips are the test set and
        it shows no proposals. 409 when another video is flagged or this one has labels made
        against proposals."""
        target = rally_log.ball_label_target(match_id)
        return rally_log.ball_labels.set_test_video(target, body.test)

    @app.put(
        "/api/matches/{match_id}/ball-labels/clips/{start_frame}/tags",
        operation_id="setLabelClipTags",
    )
    def set_label_clip_tags(
        match_id: UUID, start_frame: int, body: LabelClipTagsIn, rally_log: OpenLog
    ) -> LabelClipOut:
        """Replaces a Label Clip's hard-case tags. 404 if no Label Clip starts at `start_frame`."""
        target = rally_log.ball_label_target(match_id)
        return rally_log.ball_labels.set_clip_tags(target, start_frame, body)

    @app.put(
        "/api/matches/{match_id}/ball-labels/clips/{start_frame}/events-checked",
        operation_id="setLabelClipEventsChecked",
    )
    def set_label_clip_events_checked(
        match_id: UUID, start_frame: int, body: LabelClipEventsCheckedIn, rally_log: OpenLog
    ) -> LabelClipOut:
        """Says whether every contact and first bounce in a Label Clip is marked. 404 if no
        Label Clip starts at `start_frame`."""
        target = rally_log.ball_label_target(match_id)
        return rally_log.ball_labels.set_events_checked(target, start_frame, body)

    @app.put(
        "/api/matches/{match_id}/ball-labels/frames",
        operation_id="putBallLabels",
        status_code=204,
    )
    def put_ball_labels(match_id: UUID, body: list[FrameLabelIn], rally_log: OpenLog) -> None:
        """Sets or clears frame labels in one write. 422 for a frame outside every Label Clip."""
        rally_log.ball_labels.put_frames(rally_log.ball_label_target(match_id), body)

    @app.get("/api/{rest:path}", include_in_schema=False)
    def unknown_api(rest: str) -> None:
        raise HTTPException(status_code=404, detail=f"Not found: /api/{rest}")

    static_root = static_dir.resolve()

    @app.get("/{path:path}", include_in_schema=False)
    def front_end(path: str) -> FileResponse:
        # Built assets are served as files; any other path is a front-end route, so it gets
        # index.html and the router in the browser takes over (e.g. a reload on /matches/<id>).
        candidate = (static_root / path).resolve()
        if path and candidate.is_relative_to(static_root) and candidate.is_file():
            return FileResponse(candidate)
        index = static_root / "index.html"
        if not index.is_file():
            raise HTTPException(status_code=404, detail="Front end not built")
        return FileResponse(index, headers={"Cache-Control": "no-cache"})

    return app
