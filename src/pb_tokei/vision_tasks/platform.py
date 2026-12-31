"""What the `cloud` Compute Backend needs from a GPU platform and an object store (ADR 0019).

Only interfaces live here. The real implementations belong to `pb_tokei.cloud`, the one module
allowed to reach them over the network; tests use the in-process fakes in `tests/fake_cloud.py`.
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum
from typing import Protocol

from pb_tokei.vision_tasks.request import VisionTaskRequest


class ComputeBackend(StrEnum):
    """Where a Vision Task runs: on the operator's machine, or on a serverless GPU."""

    LOCAL = "local"
    CLOUD = "cloud"


class JobState(StrEnum):
    QUEUED = "queued"
    RUNNING = "running"
    SUCCEEDED = "succeeded"
    FAILED = "failed"
    CANCELLED = "cancelled"

    @property
    def finished(self) -> bool:
        return self in (JobState.SUCCEEDED, JobState.FAILED, JobState.CANCELLED)


@dataclass(frozen=True)
class JobRunMetrics:
    gpu_seconds: float
    device: str | None = None


@dataclass(frozen=True)
class JobStatus:
    state: JobState
    error: str | None = None
    metrics: JobRunMetrics | None = None


class JobNotSucceededError(RuntimeError):
    """Raised when fetching the payload of a job that has not succeeded."""


class JobRefusedError(RuntimeError):
    """The platform certainly started no job."""


class ObjectStore(Protocol):
    def put(self, key: str, data: bytes) -> None: ...

    def get(self, key: str) -> bytes:
        """Returns the object's bytes, or raises `KeyError` if there is none."""
        ...

    def exists(self, key: str) -> bool: ...

    def delete(self, key: str) -> None:
        """Deletes the object under `key`, if any."""
        ...

    def start_multipart(self, key: str) -> str:
        """Starts a multipart upload to `key` and returns its upload id. Nothing is visible under
        `key` until `complete_multipart`."""
        ...

    def uploaded_parts(self, key: str, upload_id: str) -> dict[int, str]:
        """Returns the etag of each part uploaded so far by part number, or raises `KeyError` if
        the upload is unknown, completed, aborted or expired."""
        ...

    def put_part(self, key: str, upload_id: str, part_number: int, data: bytes) -> str:
        """Uploads one part (numbered from 1) and returns its etag."""
        ...

    def complete_multipart(self, key: str, upload_id: str, parts: dict[int, str]) -> None:
        """Publishes the upload under `key`. Raises `FileExistsError`, leaving the upload pending,
        if an object already exists under `key`."""
        ...

    def abort_multipart(self, key: str, upload_id: str) -> None: ...


class ComputePlatform(Protocol):
    def submit(self, request: VisionTaskRequest, video_key: str) -> str:
        """Starts `request` on the video stored at `video_key` and returns the job id.

        Raises `JobRefusedError` when it certainly started no job. After any other error, a job
        may be running.
        """
        ...

    def poll(self, job_id: str) -> JobStatus: ...

    def fetch(self, job_id: str) -> bytes:
        """Returns a succeeded job's payload, or raises `JobNotSucceededError`."""
        ...

    def cancel(self, job_id: str) -> None:
        """Cancels a job that has not finished. A finished job keeps its state."""
        ...
