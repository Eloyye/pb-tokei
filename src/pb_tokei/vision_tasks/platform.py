"""What the `cloud` Compute Backend needs from a GPU platform and an object store (ADR 0019).

Only interfaces live here. The real implementations belong to `pb_tokei.cloud`, the one module
allowed to reach them over the network; tests use the in-process fakes in `tests/fake_cloud.py`.
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum
from typing import Protocol

from pb_tokei.vision_tasks.request import VisionTaskRequest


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
class JobStatus:
    state: JobState
    error: str | None = None


class JobNotSucceededError(RuntimeError):
    """Raised when fetching the payload of a job that has not succeeded."""


class ObjectStore(Protocol):
    def put(self, key: str, data: bytes) -> None: ...

    def get(self, key: str) -> bytes:
        """Returns the object's bytes, or raises `KeyError` if there is none."""
        ...

    def exists(self, key: str) -> bool: ...


class ComputePlatform(Protocol):
    def submit(self, request: VisionTaskRequest, video_key: str) -> str:
        """Starts `request` on the video stored at `video_key` and returns the job id."""
        ...

    def poll(self, job_id: str) -> JobStatus: ...

    def fetch(self, job_id: str) -> bytes:
        """Returns a succeeded job's payload, or raises `JobNotSucceededError`."""
        ...

    def cancel(self, job_id: str) -> None:
        """Cancels a job that has not finished. A finished job keeps its state."""
        ...
