"""In-process fakes for the `cloud` Compute Backend (ADR 0019).

Tests use these in place of the real GPU platform and object store, so real cloud calls never
run in CI. The fake platform runs each job through the real Vision Task entry point.
"""

from __future__ import annotations

import hashlib
import tempfile
import threading
from dataclasses import dataclass
from pathlib import Path

from pb_tokei.player_vision import VisionBackend
from pb_tokei.vision_tasks.platform import JobNotSucceededError, JobState, JobStatus
from pb_tokei.vision_tasks.request import VisionTaskRequest
from pb_tokei.vision_tasks.worker import cache_key, run_vision_task


def result_key(request: VisionTaskRequest) -> str:
    return f"results/{request.task_kind.value}/{cache_key(request)}"


class FakeObjectStore:
    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        self.uploads: dict[str, tuple[str, dict[int, bytes]]] = {}
        self._upload_count = 0
        self._lock = threading.Lock()

    def put(self, key: str, data: bytes) -> None:
        with self._lock:
            self.objects[key] = bytes(data)

    def get(self, key: str) -> bytes:
        with self._lock:
            return self.objects[key]

    def exists(self, key: str) -> bool:
        with self._lock:
            return key in self.objects

    def start_multipart(self, key: str) -> str:
        with self._lock:
            self._upload_count += 1
            upload_id = f"upload-{self._upload_count}"
            self.uploads[upload_id] = (key, {})
            return upload_id

    def uploaded_parts(self, key: str, upload_id: str) -> dict[int, str]:
        with self._lock:
            return {n: _etag(data) for n, data in self._upload(key, upload_id).items()}

    def put_part(self, key: str, upload_id: str, part_number: int, data: bytes) -> str:
        with self._lock:
            self._upload(key, upload_id)[part_number] = bytes(data)
            return _etag(data)

    def complete_multipart(self, key: str, upload_id: str, parts: dict[int, str]) -> None:
        with self._lock:
            uploaded = self._upload(key, upload_id)
            if key in self.objects:
                raise FileExistsError(key)
            if {n: _etag(data) for n, data in uploaded.items()} != parts:
                raise ValueError(f"parts of {upload_id} do not match the uploaded parts")
            self.objects[key] = b"".join(uploaded[n] for n in sorted(uploaded))
            del self.uploads[upload_id]

    def abort_multipart(self, key: str, upload_id: str) -> None:
        with self._lock:
            self._upload(key, upload_id)
            del self.uploads[upload_id]

    def _upload(self, key: str, upload_id: str) -> dict[int, bytes]:
        upload_key, parts = self.uploads[upload_id]
        if upload_key != key:
            raise KeyError(upload_id)
        return parts


def _etag(data: bytes) -> str:
    return hashlib.md5(data).hexdigest()


@dataclass
class _Job:
    request: VisionTaskRequest
    video_key: str
    status: JobStatus


class FakeComputePlatform:
    """Jobs move only when a test calls `advance()`, so every state can be observed."""

    def __init__(self, store: FakeObjectStore, backend: VisionBackend) -> None:
        self._store = store
        self._backend = backend
        self._jobs: dict[str, _Job] = {}
        self._lock = threading.Lock()

    def submit(self, request: VisionTaskRequest, video_key: str) -> str:
        with self._lock:
            job_id = f"job-{len(self._jobs) + 1}"
            self._jobs[job_id] = _Job(request, video_key, JobStatus(JobState.QUEUED))
            return job_id

    def poll(self, job_id: str) -> JobStatus:
        with self._lock:
            return self._jobs[job_id].status

    def fetch(self, job_id: str) -> bytes:
        with self._lock:
            job = self._jobs[job_id]
            if job.status.state is not JobState.SUCCEEDED:
                raise JobNotSucceededError(f"{job_id} is {job.status.state.value}")
        return self._store.get(result_key(job.request))

    def cancel(self, job_id: str) -> None:
        with self._lock:
            job = self._jobs[job_id]
            if not job.status.state.finished:
                job.status = JobStatus(JobState.CANCELLED)

    def advance(self) -> None:
        """Runs every running job to completion as the cloud worker would, then starts every
        queued job."""
        with self._lock:
            running = [j for j in self._jobs.values() if j.status.state is JobState.RUNNING]
            for job in self._jobs.values():
                if job.status.state is JobState.QUEUED:
                    job.status = JobStatus(JobState.RUNNING)
        for job in running:
            status = self._run(job)
            with self._lock:
                if job.status.state is JobState.RUNNING:
                    job.status = status

    def _run(self, job: _Job) -> JobStatus:
        try:
            with tempfile.TemporaryDirectory() as tmp:
                video = Path(tmp) / "range.mp4"
                video.write_bytes(self._store.get(job.video_key))
                payload = run_vision_task(job.request, video, backend=self._backend)
            self._store.put(result_key(job.request), payload)
        except Exception as exc:
            return JobStatus(JobState.FAILED, f"{type(exc).__name__}: {exc}")
        return JobStatus(JobState.SUCCEEDED)
