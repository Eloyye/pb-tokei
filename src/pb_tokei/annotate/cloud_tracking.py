"""What Player Tracking's cloud dispatcher needs besides the queue itself (ADR 0019).

The cloud services it calls, its saved job ids, and the version check. The queue, its order
and its threads live in `pb_tokei.annotate.players`.
"""

from __future__ import annotations

import contextlib
import os
import tempfile
import threading
from collections.abc import Callable
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from typing import Protocol
from uuid import UUID

from pydantic import BaseModel

from pb_tokei.cloud.clips import FootageClip, upload_play_segment
from pb_tokei.rally_log import CameraView
from pb_tokei.vision_tasks.platform import ComputePlatform, ObjectStore
from pb_tokei.vision_tasks.stored import WorkerVersion

MAX_CLOUD_ITEMS = 4
"""Cloud items the dispatcher runs at once, matching the GPU platform's container limit."""

POLL_SECONDS = 2.0
JOBS_FILE = "cloud_jobs.json"
DEPLOY_HINT = "Run `pb-tokei cloud deploy`, or Deploy in Settings > Cloud GPU."


class CloudPhase(StrEnum):
    """Where a running cloud item is: `uploading → submitted → running → fetching`."""

    UPLOADING = "uploading"
    SUBMITTED = "submitted"
    RUNNING = "running"
    FETCHING = "fetching"


class CloudSetupError(RuntimeError):
    """Cloud storage or the GPU platform is not set up. The message tells the operator what to
    do."""


class ClipUploader(Protocol):
    def __call__(
        self,
        store: ObjectStore,
        video: Path,
        start_frame: int,
        end_frame: int,
        clips_dir: Path,
        *,
        cancel: threading.Event | None = None,
    ) -> FootageClip: ...


@dataclass(frozen=True)
class CloudServices:
    """The object store, GPU platform and deployed-version lookup a cloud item uses."""

    store: ObjectStore
    platform: ComputePlatform
    deployed_version: Callable[[], WorkerVersion | None]
    upload: ClipUploader = upload_play_segment


def default_cloud_services() -> CloudServices:
    """R2 from the saved settings and the deployed Modal worker. Makes no network call."""
    from pb_tokei.cloud import modal_client
    from pb_tokei.cloud.r2 import R2ConfigError, R2ObjectStore, R2SettingsError

    try:
        store = R2ObjectStore.from_settings()
    except (R2ConfigError, R2SettingsError) as exc:
        raise CloudSetupError(f"Set up Cloud storage in Settings first. {exc}".strip()) from None
    if modal_client.modal_profile() is None:
        raise CloudSetupError("No Modal token. Add one in Settings > Cloud GPU.")
    return CloudServices(store, modal_client.ModalComputePlatform(store), _deployed_version)


def _deployed_version() -> WorkerVersion | None:
    from pb_tokei.cloud import modal_client

    try:
        return modal_client.deployed_version()
    except modal_client.ModalError as exc:
        raise CloudSetupError(f"Could not check the cloud worker: {exc}") from None


def worker_mismatch(deployed: WorkerVersion | None, expected: WorkerVersion) -> str | None:
    """Why the deployed worker can't take jobs from this app, or None if it can."""
    if deployed is None:
        return f"The cloud worker is not deployed. {DEPLOY_HINT}"
    if deployed != expected:
        return (
            f"The cloud worker is out of date (method {deployed.method_version}, "
            f"models {', '.join(sorted(deployed.models.values()))}). {DEPLOY_HINT}"
        )
    return None


class SavedCloudJob(BaseModel):
    """A submitted cloud job, kept until its result is stored or it can never give one."""

    job_id: str
    result_key: str
    match_id: UUID
    video_path: Path
    video_sha256: str
    start_frame: int
    end_frame: int
    camera_view: CameraView
    request: dict[str, object]


class _SavedJobs(BaseModel):
    jobs: list[SavedCloudJob]


class CloudJobLog:
    """Submitted cloud jobs in a small file in the cache folder, never in the Rally Log, so a
    server restart polls them again instead of submitting them twice."""

    def __init__(self, cache_dir: Path) -> None:
        self._dir = cache_dir
        self._path = cache_dir / JOBS_FILE
        self._lock = threading.Lock()

    def load(self) -> list[SavedCloudJob]:
        with self._lock:
            return self._read()

    def find(self, result_key: str) -> SavedCloudJob | None:
        with self._lock:
            return next((job for job in self._read() if job.result_key == result_key), None)

    def add(self, job: SavedCloudJob) -> None:
        with self._lock:
            jobs = [saved for saved in self._read() if saved.job_id != job.job_id]
            self._write([*jobs, job])

    def remove(self, job_id: str) -> None:
        with self._lock:
            jobs = self._read()
            kept = [job for job in jobs if job.job_id != job_id]
            if len(kept) != len(jobs):
                self._write(kept)

    def _read(self) -> list[SavedCloudJob]:
        try:
            return _SavedJobs.model_validate_json(self._path.read_bytes()).jobs
        except OSError, ValueError:
            # Missing, or unreadable: no job can be resumed from it.
            return []

    def _write(self, jobs: list[SavedCloudJob]) -> None:
        if not jobs:
            self._path.unlink(missing_ok=True)
            return
        self._dir.mkdir(parents=True, exist_ok=True)
        fd, raw_tmp = tempfile.mkstemp(dir=self._dir, prefix=".cloud-jobs.", suffix=".tmp")
        tmp = Path(raw_tmp)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(_SavedJobs(jobs=jobs).model_dump_json(indent=1))
            tmp.replace(self._path)
        except BaseException:
            with contextlib.suppress(OSError):
                tmp.unlink(missing_ok=True)
            raise
