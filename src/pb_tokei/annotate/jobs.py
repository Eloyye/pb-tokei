from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, Field

from pb_tokei.rally_log import CameraView, MatchId


class BackgroundJobKind(StrEnum):
    FOOTAGE = "footage"
    CAMERA_MOTION = "camera_motion"
    PLAYER_TRACKING = "player_tracking"


class BackgroundJobState(StrEnum):
    RUNNING = "running"
    QUEUED = "queued"


@dataclass(frozen=True)
class ActiveJob:
    match_id: MatchId
    label: str
    state: BackgroundJobState
    progress: float | None = None
    starts_over: bool = False


class BackgroundJobOut(BaseModel):
    """One active or queued background job across footage, camera motion, and player tracking."""

    kind: BackgroundJobKind
    match_id: UUID
    label: str
    state: BackgroundJobState
    progress: float | None = Field(description="Percent done, or null when queued or unknown.")
    starts_over: bool = Field(
        description=(
            "Running work on this machine whose progress is lost if the server stops now. False "
            "for a download, which keeps its partial file, and for a cloud item."
        )
    )


class JobsPausedIn(BaseModel):
    paused: bool


class TrackingItemState(StrEnum):
    QUEUED = "queued"
    RUNNING = "running"
    DONE = "done"
    ERROR = "error"
    CANCELLED = "cancelled"


class TrackingSegment(BaseModel):
    start_frame: int = Field(ge=0)
    end_frame: int = Field(ge=0)
    camera_view: CameraView


class ReorderTrackingIn(BaseModel):
    """Places a waiting item before or after another waiting item, or at the front of the
    waiting queue."""

    relative_to: UUID | None = None
    placement: Literal["before", "after"] = "before"
