"""The background jobs a Rally Log had when it closed, to queue again when it opens (ADR 0019)."""

from __future__ import annotations

import logging
from pathlib import Path
from uuid import UUID

from pydantic import BaseModel

from pb_tokei.annotate.jobs import TrackingSegment
from pb_tokei.camera_motion import DEFAULT_CACHE_DIR_NAME
from pb_tokei.database_paths import rally_log_workspace
from pb_tokei.player_vision import DevicePreference
from pb_tokei.state import atomic_write_text
from pb_tokei.vision_tasks.platform import ComputeBackend
from pb_tokei.vision_tasks.request import TaskKind

_logger = logging.getLogger(__name__)


class SuspendedCameraMotion(TrackingSegment):
    match_id: UUID


class SuspendedTracking(TrackingSegment):
    match_id: UUID
    task_kind: TaskKind
    backend: ComputeBackend
    device: DevicePreference


class SuspendedFootage(BaseModel):
    match_id: UUID
    url: str | None
    """None converts the Match's original video, which is already on disk."""
    cookies_from_browser: str | None
    shared_with: tuple[UUID, ...]


class SuspendedJobs(BaseModel):
    footage: list[SuspendedFootage] = []
    camera_motion: list[SuspendedCameraMotion] = []
    tracking: list[SuspendedTracking] = []


class SuspendedJobsFile:
    def __init__(self, db_file: Path) -> None:
        self._path = (
            rally_log_workspace(db_file)
            / DEFAULT_CACHE_DIR_NAME
            / "suspended_jobs"
            / f"{db_file.name}.json"
        )

    def save(self, jobs: SuspendedJobs) -> None:
        if jobs == SuspendedJobs():
            self.discard()
        else:
            atomic_write_text(self._path, jobs.model_dump_json(indent=1), prefix=".suspended-jobs.")

    def take(self) -> SuspendedJobs:
        try:
            raw = self._path.read_bytes()
            self.discard()
            return SuspendedJobs.model_validate_json(raw)
        except FileNotFoundError:
            return SuspendedJobs()
        except OSError, ValueError:
            _logger.warning("Couldn't read the suspended jobs in %s", self._path, exc_info=True)
            return SuspendedJobs()

    def discard(self) -> None:
        self._path.unlink(missing_ok=True)
