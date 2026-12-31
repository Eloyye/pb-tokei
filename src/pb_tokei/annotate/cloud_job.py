"""Submitted cloud jobs: the file that outlives a restart, and the TokeiFlow coordinator that
submits and follows each one (ADR 0036)."""

from __future__ import annotations

import contextlib
import os
import tempfile
import threading
import time
from collections.abc import Callable
from dataclasses import replace
from pathlib import Path
from typing import Any
from uuid import UUID

import tokeiflow as tf
from pydantic import BaseModel

from pb_tokei.annotate.flow import WORKSPACE
from pb_tokei.rally_log import CameraView
from pb_tokei.vision_tasks.platform import (
    ComputePlatform,
    JobRefusedError,
    JobState,
    JobStatus,
    ObjectStore,
)
from pb_tokei.vision_tasks.request import TaskKind

JOBS_FILE = "cloud_jobs.json"
UNCONFIRMED_SECONDS = 15 * 60
"""How long a job the platform never confirmed may still store a result: the longest Vision Task
timeout, and time to start."""

_BACKEND = "gpu"
_NODE = "payload"
_NO_ID = "unconfirmed"
"""Stands in for a job ID the platform never gave."""


class UnconfirmedJobError(RuntimeError):
    """The platform did not say whether it started the job. The job stays saved."""


class SavedCloudJob(BaseModel):
    """A submitted cloud job, kept until its result is stored or it can never give one."""

    job_id: str = ""
    """Empty until the platform confirms the job."""
    result_key: str
    match_id: UUID
    video_path: Path
    video_sha256: str
    start_frame: int
    end_frame: int
    camera_view: CameraView
    request: dict[str, object]
    task_kind: TaskKind = TaskKind.PLAYER_LAYER1
    """Defaults to the only kind jobs saved before ball tracking could be."""
    cancelling: bool = False
    """The operator cancelled the item but the platform did not confirm it. The next server for
    this Rally Log cancels the job again instead of polling it."""
    submitted_at: float = 0.0
    """Seconds since the epoch. With `result_key` it names a job the platform hasn't confirmed."""
    record: dict[str, Any] | None = None
    """TokeiFlow's record of the job. Jobs saved by an app without TokeiFlow have none."""

    @property
    def submission(self) -> str | None:
        """TokeiFlow's ID for the job, which it has before the platform gives one."""
        return None if self.record is None else self.record["submission"]

    @property
    def lost(self) -> bool:
        """Whether the platform never confirmed the job and it can no longer store a result."""
        if self.job_id:
            return False
        if self.record is None or self.record["phase"] not in ("Uncertain", "Succeeded"):
            return True
        return time.time() > self.submitted_at + UNCONFIRMED_SECONDS

    def is_same(self, other: SavedCloudJob) -> bool:
        if self.job_id and other.job_id:
            return self.job_id == other.job_id
        return (self.result_key, self.submitted_at) == (other.result_key, other.submitted_at)


class _SavedJobs(BaseModel):
    jobs: list[SavedCloudJob]
    unconfirmed: list[SavedCloudJob] = []
    """Jobs without an ID. They are apart because an older app expects one of every job."""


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

    def add(self, job: SavedCloudJob) -> None:
        """Saves `job`, replacing what was saved of it before."""
        with self._lock:
            self._write([*(saved for saved in self._read() if not saved.is_same(job)), job])

    def remove(self, job: SavedCloudJob) -> None:
        with self._lock:
            jobs = self._read()
            kept = [saved for saved in jobs if not saved.is_same(job)]
            if len(kept) != len(jobs):
                self._write(kept)

    def _read(self) -> list[SavedCloudJob]:
        try:
            saved = _SavedJobs.model_validate_json(self._path.read_bytes())
        except OSError, ValueError:
            # Missing, or unreadable: no job can be resumed from it.
            return []
        return [*saved.jobs, *saved.unconfirmed]

    def _write(self, jobs: list[SavedCloudJob]) -> None:
        if not jobs:
            self._path.unlink(missing_ok=True)
            return
        contents = _SavedJobs(
            jobs=[job for job in jobs if job.job_id],
            unconfirmed=[job for job in jobs if not job.job_id],
        )
        self._dir.mkdir(parents=True, exist_ok=True)
        fd, raw_tmp = tempfile.mkstemp(dir=self._dir, prefix=".cloud-jobs.", suffix=".tmp")
        tmp = Path(raw_tmp)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(contents.model_dump_json(indent=1))
                f.flush()
                os.fsync(f.fileno())
            tmp.replace(self._path)
        except BaseException:
            with contextlib.suppress(OSError):
                tmp.unlink(missing_ok=True)
            raise


class CloudJob:
    """One cloud job on TokeiFlow's external coordinator.

    TokeiFlow has the job saved before the platform hears of it, so neither a crash nor a lost
    reply can hide a job that costs money. It never submits a job again by itself, and a cancelled
    job never succeeds.

    Use it as a context manager, from one thread.
    """

    def __init__(
        self,
        saved: SavedCloudJob,
        platform: ComputePlatform,
        store: ObjectStore,
        save: Callable[[SavedCloudJob], None],
    ) -> None:
        """`save` keeps what a restart needs. TokeiFlow submits nothing when it raises."""
        self.saved = saved
        self._platform = platform
        self._store = store
        self._save = save
        self._start: Callable[[], str] | None = None
        self._allowed: Callable[[], bool] = lambda: True
        self._status = JobStatus(JobState.QUEUED)
        self._cancelled = False
        self._platform_error: Exception | None = None
        self._save_error: Exception | None = None

        kind = saved.task_kind.value
        builder = tf.GraphBuilder(workspace=WORKSPACE)
        builder.add_input("result_key", str, saved.result_key)
        builder.external(
            kind, version=(1, 0, 0), profile=kind, inputs={"result_key": str}, output=str
        )
        builder.add_node(_NODE, kind, {"result_key": "result_key"})
        try:
            self._external = self._open()
        except tf.ExternalError:
            # Another TokeiFlow version wrote the record. `resume` starts a new one.
            self.saved = saved.model_copy(update={"record": None})
            self._external = self._open()
        self._flow = builder.build_coordinator(max_concurrency=1)

    def _open(self) -> tf.ExternalCoordinator:
        external = tf.ExternalCoordinator(
            journal=_Journal(self),
            authority=lambda _proposal, _approval: self._allowed() or "no longer wanted",
        )
        external.register_backend(_BACKEND, _Backend(self))
        return external

    def __enter__(self) -> CloudJob:
        return self

    def __exit__(self, *_exc: object) -> None:
        self._flow.shutdown()

    @property
    def _phase(self) -> str:
        return "Absent" if self.saved.record is None else self.saved.record["phase"]

    @property
    def _open_ended(self) -> bool:
        return self._phase in ("Uncertain", "Active")

    def submit(self, approval: str, start: Callable[[], str], allowed: Callable[[], bool]) -> None:
        """Saves the job, then calls `start`, which submits it and returns its ID. `approval` says
        which request of the operator the job answers.

        Raises `tokeiflow.DispatchDeniedError` when `allowed` says no at the last moment, what
        `save` raised when the job can't be saved, `JobRefusedError` when the platform refuses it
        and `UnconfirmedJobError` when the platform gives no clear answer.
        """
        self._start, self._allowed = start, allowed
        proposal = self._external.propose(self._flow, _NODE, _BACKEND)
        try:
            self._external.dispatch(self._flow, proposal.approve(approval))
        except tf.DispatchDeniedError:
            raise
        except tf.ExternalError as exc:
            raise self._save_error or exc from None
        if self._phase == "Rejected":
            raise self._platform_error or JobRefusedError("The GPU platform refused the job")
        if self._phase == "Uncertain":
            raise UnconfirmedJobError(
                "The GPU platform did not confirm that the cloud job started "
                f"({self._platform_error}). Track the Play Segment again to look for its result."
            ) from self._platform_error

    def resume(self) -> None:
        """Takes over a saved job. One without a record this TokeiFlow can read gets a new record,
        and is not submitted again."""
        if self.saved.record is not None:
            return

        def started() -> str:
            if not self.saved.job_id:
                raise UnconfirmedJobError("its reply was lost")
            return self.saved.job_id

        with contextlib.suppress(UnconfirmedJobError):
            self.submit("resumed", started, lambda: True)

    def check(self) -> JobStatus:
        """Where the job is now. Raises what the platform raised when it could not say."""
        self._reconcile()
        if self._platform_error is not None:
            raise self._platform_error
        if self._open_ended or self._phase == "Succeeded":
            return self._status
        ended = JobState.CANCELLED if self._phase == "Cancelled" else JobState.FAILED
        return replace(self._status, state=ended)

    def cancel(self) -> None:
        """Cancels the job, unless it has ended. Raises when the platform did not confirm."""
        if not self._open_ended:
            return
        self._platform_error = None
        with contextlib.suppress(tf.ExternalError):
            # When the request can't be saved, the next line still passes it on.
            self._external.cancel(self._submission)
        if self._platform_error is None:
            self._reconcile()
        if self._open_ended and not self._cancelled:
            raise self._platform_error or RuntimeError("The GPU platform was not reached")

    def fetch(self) -> bytes:
        """A succeeded job's payload."""
        if self.saved.job_id:
            return self._platform.fetch(self.saved.job_id)
        return self._store.get(self.saved.result_key)

    @property
    def _submission(self) -> str:
        submission = self.saved.submission
        assert submission is not None
        return submission

    def _reconcile(self) -> None:
        self._platform_error = None
        if self.saved.record is not None:
            self._external.reconcile(self._flow, submission=self._submission)


class _Journal:
    """`tokeiflow.JournalAdapter` that keeps TokeiFlow's record in its `SavedCloudJob`."""

    def __init__(self, job: CloudJob) -> None:
        self._job = job

    def load(self) -> list[dict[str, Any]]:
        record = self._job.saved.record
        return [] if record is None else [record]

    def commit(self, changed: list[dict[str, Any]], removed: list[str]) -> None:
        """`removed` only names a record whose first save failed, so nothing is saved of it."""
        job = self._job
        for record in changed:
            job.saved = job.saved.model_copy(
                update={
                    "record": record,
                    "cancelling": record["cancel_requested"] or job.saved.cancelling,
                }
            )
        if changed:
            try:
                job._save(job.saved)
            except Exception as exc:
                job._save_error = exc
                raise


class _Backend:
    """`tokeiflow.ExternalBackend` on the app's `ComputePlatform`.

    It keeps the platform's exceptions for `CloudJob` to raise, since TokeiFlow passes on only
    what they mean for the job.
    """

    def __init__(self, job: CloudJob) -> None:
        self._job = job

    def capabilities(self) -> tf.BackendCapabilities:
        return tf.BackendCapabilities(revision="1", profiles={kind.value for kind in TaskKind})

    def estimate(self, work: tf.ExternalWork) -> tf.ResourceEstimate:
        """Unknown here: the app prices and limits a whole batch before it queues any item."""
        return tf.ResourceEstimate()

    def submit(self, submission: str, work: tf.ExternalWork) -> str | None:
        job = self._job
        assert job._start is not None
        try:
            job_id = job._start()
        except JobRefusedError as exc:
            job._platform_error = exc
            raise tf.SubmissionRejected("refused") from None
        except Exception as exc:
            job._platform_error = exc
            return None
        job.saved = job.saved.model_copy(update={"job_id": job_id})
        return job_id

    def lookup(self, submission: str, remote_id: str | None) -> tf.JobStatus:
        """Goes by the saved ID, since TokeiFlow has none for an unconfirmed job."""
        job = self._job
        job_id = job.saved.job_id or _NO_ID
        if job._cancelled:
            return tf.JobStatus.cancelled(job_id)
        try:
            if not job.saved.job_id:
                return self._look_for_result()
            job._status = status = job._platform.poll(job_id)
        except Exception as exc:
            job._platform_error = exc
            return tf.JobStatus.unknown()
        match status.state:
            case JobState.SUCCEEDED:
                return tf.JobStatus.succeeded(job_id, job.saved.result_key)
            case JobState.FAILED:
                return tf.JobStatus.failed(job_id, "job_failed")
            case JobState.CANCELLED:
                return tf.JobStatus.cancelled(job_id)
            case JobState.QUEUED | JobState.RUNNING:
                return tf.JobStatus.running(job_id)

    def _look_for_result(self) -> tf.JobStatus:
        """An unconfirmed job shows itself only by storing its result."""
        job = self._job
        if job._store.exists(job.saved.result_key):
            job._status = JobStatus(JobState.SUCCEEDED)
            return tf.JobStatus.succeeded(_NO_ID, job.saved.result_key)
        if job.saved.lost:
            job._status = JobStatus(JobState.FAILED, "The GPU platform never started it.")
            return tf.JobStatus.absent()
        return tf.JobStatus.unknown()

    def cancel(self, submission: str, remote_id: str) -> bool:
        job = self._job
        try:
            job._platform.cancel(remote_id)
        except Exception as exc:
            job._platform_error = exc
            return False
        job._cancelled = True
        return True
