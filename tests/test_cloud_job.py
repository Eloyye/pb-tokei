"""Saved cloud jobs and `CloudJob` on their own, with a platform that does what each test says."""

from __future__ import annotations

import time
from pathlib import Path
from uuid import uuid4

import pytest
from fake_cloud import FakeObjectStore

from pb_tokei.annotate.cloud_job import (
    UNCONFIRMED_SECONDS,
    CloudJob,
    CloudJobLog,
    SavedCloudJob,
    UnconfirmedJobError,
)
from pb_tokei.rally_log import CameraView
from pb_tokei.vision_tasks.platform import JobState, JobStatus
from pb_tokei.vision_tasks.request import VisionTaskRequest


class _Platform:
    """One job, in the state the test sets."""

    def __init__(self) -> None:
        self.state = JobState.RUNNING
        self.poll_error: Exception | None = None
        self.cancel_error: Exception | None = None
        self.cancelled: list[str] = []

    def submit(self, request: VisionTaskRequest, video_key: str) -> str:
        raise NotImplementedError

    def poll(self, job_id: str) -> JobStatus:
        if self.poll_error is not None:
            raise self.poll_error
        return JobStatus(self.state)

    def cancel(self, job_id: str) -> None:
        if self.cancel_error is not None:
            raise self.cancel_error
        self.cancelled.append(job_id)

    def fetch(self, job_id: str) -> bytes:
        return b"payload"


class _Jobs:
    """Opens `CloudJob`s on one platform, store and saved jobs file."""

    def __init__(self, tmp_path: Path) -> None:
        self.platform = _Platform()
        self.store = FakeObjectStore()
        self.log = CloudJobLog(tmp_path)
        self.save_error: Exception | None = None

    def open(self, saved: SavedCloudJob) -> CloudJob:
        def save(job: SavedCloudJob) -> None:
            if self.save_error is not None:
                raise self.save_error
            self.log.add(job)

        return CloudJob(saved, self.platform, self.store, save)

    def started(self) -> CloudJob:
        job = self.open(_new_job())
        job.submit("approved", lambda: "job-1", lambda: True)
        return job

    def unconfirmed(self) -> SavedCloudJob:
        """A saved job whose reply was lost."""

        def lose_reply() -> str:
            raise ConnectionError("reply lost")

        with self.open(_new_job()) as job, pytest.raises(UnconfirmedJobError):
            job.submit("approved", lose_reply, lambda: True)
        (saved,) = self.log.load()
        return saved


@pytest.fixture
def jobs(tmp_path: Path) -> _Jobs:
    return _Jobs(tmp_path)


def _new_job(result_key: str = "results/a") -> SavedCloudJob:
    return SavedCloudJob(
        result_key=result_key,
        match_id=uuid4(),
        video_path=Path("video.mp4"),
        video_sha256="a" * 64,
        start_frame=0,
        end_frame=16,
        camera_view=CameraView.MAIN,
        request={},
        submitted_at=time.time(),
    )


def _unreadable(saved: SavedCloudJob) -> SavedCloudJob:
    """`saved` with a record from a TokeiFlow version this one can't read."""
    return saved.model_copy(update={"record": {"phase": "Uncertain", "submission": "other"}})


# --- Which jobs can still give a result -----------------------------------------------------------


@pytest.mark.parametrize(("seconds_left", "lost"), [(1, False), (-1, True)])
def test_an_unconfirmed_job_is_lost_only_after_its_time_is_up(
    jobs: _Jobs, monkeypatch: pytest.MonkeyPatch, seconds_left: int, lost: bool
) -> None:
    saved = jobs.unconfirmed()
    now = saved.submitted_at + UNCONFIRMED_SECONDS - seconds_left
    monkeypatch.setattr("pb_tokei.annotate.cloud_job.time.time", lambda: now)
    assert saved.lost is lost
    assert not saved.model_copy(update={"job_id": "job-1"}).lost


@pytest.mark.parametrize("record", [None, {"phase": "Rejected", "submission": "s"}])
def test_a_job_that_was_never_sent_or_was_refused_is_lost_at_once(record: dict | None) -> None:
    assert _new_job().model_copy(update={"record": record}).lost


# --- The saved jobs file --------------------------------------------------------------------------


def test_a_job_is_the_same_whatever_tokeiflow_knows_of_it(jobs: _Jobs) -> None:
    saved = jobs.unconfirmed()
    other = _new_job()
    jobs.log.add(other)
    for changed in (
        _unreadable(saved),
        saved.model_copy(update={"record": None}),
        saved.model_copy(update={"job_id": "job-1"}),
    ):
        jobs.log.add(changed)
        assert sorted(jobs.log.load(), key=lambda job: job.submitted_at) == [changed, other]
    jobs.log.remove(saved)
    assert jobs.log.load() == [other]


# --- Following a job ------------------------------------------------------------------------------


def test_a_job_that_succeeded_before_a_restart_still_reports_it(jobs: _Jobs) -> None:
    with jobs.started() as job:
        jobs.platform.state = JobState.SUCCEEDED
        assert job.check().state is JobState.SUCCEEDED
    (saved,) = jobs.log.load()
    with jobs.open(saved) as reopened:
        reopened.resume()
        assert reopened.check().state is JobState.SUCCEEDED
        assert reopened.fetch() == b"payload"


def test_an_unconfirmed_job_tokeiflow_cannot_read_is_still_looked_for(jobs: _Jobs) -> None:
    saved = _unreadable(jobs.unconfirmed())
    jobs.log.add(saved)
    with jobs.open(saved) as job:
        job.resume()
        assert not job.check().state.finished
        assert [found.submitted_at for found in jobs.log.load()] == [saved.submitted_at]
        jobs.store.put(saved.result_key, b"payload")
        assert job.check().state is JobState.SUCCEEDED
        assert job.fetch() == b"payload"


# --- Cancelling -----------------------------------------------------------------------------------


def test_a_cancel_reaches_the_platform_when_neither_saving_nor_polling_works(jobs: _Jobs) -> None:
    with jobs.started() as job:
        jobs.save_error = OSError("No space left on device")
        jobs.platform.poll_error = ConnectionError("poll failed")
        job.cancel()
    assert jobs.platform.cancelled == ["job-1"]


@pytest.mark.parametrize("save_error", [None, OSError("No space left on device")])
def test_a_cancel_the_platform_does_not_confirm_is_an_error(
    jobs: _Jobs, save_error: Exception | None
) -> None:
    with jobs.started() as job:
        jobs.save_error = save_error
        jobs.platform.cancel_error = ConnectionError("Modal unreachable")
        with pytest.raises(ConnectionError, match="Modal unreachable"):
            job.cancel()
    assert jobs.platform.cancelled == []


def test_a_cancel_that_reached_nobody_is_an_error(
    jobs: _Jobs, monkeypatch: pytest.MonkeyPatch
) -> None:
    class DropsIt:
        def cancel(self, _submission: str) -> None: ...
        def reconcile(self, *_args: object, **_kwargs: object) -> None: ...

    with jobs.started() as job:
        monkeypatch.setattr(job, "_external", DropsIt())
        with pytest.raises(RuntimeError, match="not reached"):
            job.cancel()
