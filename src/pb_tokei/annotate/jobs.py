"""Shared background job types for `GET /api/jobs`."""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum
from uuid import UUID

from pydantic import BaseModel

from pb_tokei.rally_log import MatchId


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


class BackgroundJobOut(BaseModel):
    """One active or queued background job across footage, camera motion, and player tracking."""

    kind: BackgroundJobKind
    match_id: UUID
    label: str
    state: BackgroundJobState
