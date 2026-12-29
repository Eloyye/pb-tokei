"""The tracking queue's cloud dispatcher: what one cloud queue item does (ADR 0019).

Upload, submit, poll and fetch, the saved job ids that survive a restart, and the version
check. The shared queue, its order, its threads and the items' final states live in
`pb_tokei.annotate.players`.
"""

from __future__ import annotations

import contextlib
import math
import os
import tempfile
import threading
from collections.abc import Callable, Mapping
from dataclasses import dataclass, replace
from enum import StrEnum
from pathlib import Path
from typing import Protocol, runtime_checkable
from uuid import UUID

from pydantic import BaseModel

from pb_tokei import convert
from pb_tokei.cloud.clips import FootageClip, clip_frame_offset, clip_key, upload_play_segment
from pb_tokei.cloud.cost import DEFAULT_GPU, CloudRunLog, CloudRunRecord
from pb_tokei.player_vision import PlayerTrackingCancelledError
from pb_tokei.rally_log import CameraView, MatchId, PlaySegment
from pb_tokei.vision_tasks.platform import ComputePlatform, JobState, JobStatus, ObjectStore
from pb_tokei.vision_tasks.request import (
    InvalidPayloadError,
    KindVersion,
    TaskKind,
    VisionTaskRequest,
)
from pb_tokei.vision_tasks.stored import WorkerVersion, inputs_key, result_key
from pb_tokei.vision_tasks.worker import TASK_KINDS

MAX_CLOUD_ITEMS = 4
"""Cloud items the dispatcher runs at once, matching the GPU platform's container limit."""

POLL_SECONDS = 2.0
MAX_POLL_FAILURES = 5
"""Failed polls in a row before an item gives up. Its job stays saved, so tracking the Play
Segment again resumes it."""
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


class CloudCancelError(RuntimeError):
    """The platform did not confirm a cancel. The job stays saved, marked cancelling."""


class CloudStoppedError(Exception):
    """The Rally Log is closing. A submitted job keeps running and stays saved."""


class TaskCache(Protocol):
    """One Task Kind's payload cache beside the Rally Log, as the queue and dispatcher use it."""

    @property
    def task_kind(self) -> TaskKind: ...

    @property
    def cache_dir(self) -> Path: ...

    @property
    def stride(self) -> int: ...

    @property
    def models(self) -> Mapping[str, str]: ...

    @property
    def worker_models(self) -> Mapping[str, str]:
        """What the deployed worker must serve for this cache's requests, as
        `KindVersion.models`."""
        ...

    @property
    def method_version(self) -> int: ...

    def request(self, video_sha256: str, segment: PlaySegment) -> VisionTaskRequest:
        """The Vision Task for `segment` of the whole converted video."""
        ...

    def has(self, video_sha256: str, segment: PlaySegment) -> bool:
        """Whether `segment`'s payload is cached. Only checks the file exists."""
        ...

    def put(self, video_sha256: str, segment: PlaySegment, payload: bytes) -> None:
        """Atomically stores `segment`'s payload."""
        ...


@runtime_checkable
class InputsCache(Protocol):
    """A `TaskCache` whose Task Kind also needs inputs worked out here (`needs_inputs`)."""

    def inputs(self, video_path: Path, video_sha256: str, segment: PlaySegment) -> bytes: ...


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
        stale = sorted(
            kind.value
            for kind, version in expected.kinds.items()
            if deployed.kinds.get(kind) != version
        )
        detail = f" for {', '.join(stale)}" if stale else ""
        return f"The cloud worker is out of date{detail}. {DEPLOY_HINT}"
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
    task_kind: TaskKind = TaskKind.PLAYER_LAYER1
    """Defaults to the only kind jobs saved before ball tracking could be."""
    cancelling: bool = False
    """The operator cancelled the item but the platform did not confirm it. The next server for
    this Rally Log cancels the job again instead of polling it."""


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


class CloudWork(Protocol):
    """What the dispatcher reads and sets on one cloud queue item. `job` and `phase` change only
    under the queue's lock, so its status reads see them consistently.

    `cancel` requests cancellation of the job. `interrupt` ends an upload or wakes a poll
    during cancellation or shutdown.
    """

    match_id: MatchId
    video_path: Path
    task_kind: TaskKind
    model: str | None
    segment: PlaySegment
    video_sha256: str | None
    job: SavedCloudJob | None
    phase: CloudPhase | None
    stopped: bool
    cancel: threading.Event
    interrupt: threading.Event


@dataclass(frozen=True)
class CloudItemResult:
    payload: bytes | None
    run: CloudRunRecord | None = None


@dataclass(frozen=True)
class _WorkerCheck:
    mismatch: str | None
    """Why the deployed worker can't take jobs, or None if it can."""


class CloudDispatcher:
    """Runs one cloud item at a time per call to `run`, from the queue's cloud threads.

    `_lock` guards the dispatcher's own state: the cloud services, the worker check and which
    saved jobs an item holds. It is never held across a network call. `_check_lock` only makes
    concurrent items wait for one version check instead of each starting their own.
    """

    def __init__(
        self,
        cache_for: Callable[[TaskKind, str | None], TaskCache],
        queue_lock: threading.Lock,
        *,
        jobs_dir: Path,
        factory: Callable[[], CloudServices],
        poll_seconds: float,
        run_log: CloudRunLog | None = None,
    ) -> None:
        self._cache_for = cache_for
        self._queue_lock = queue_lock
        self._factory = factory
        self._poll_seconds = poll_seconds
        self._jobs_dir = jobs_dir
        self._jobs = CloudJobLog(jobs_dir)
        self._run_log = CloudRunLog() if run_log is None else run_log
        self._lock = threading.Lock()
        self._check_lock = threading.Lock()
        self._services: CloudServices | None = None
        self._worker_check: _WorkerCheck | None = None
        self._held: set[str] = set()
        """Saved job ids an item is working on, which no other item may take over."""

    @property
    def run_log(self) -> CloudRunLog:
        return self._run_log

    def record_run(self, run: CloudRunRecord) -> None:
        with contextlib.suppress(OSError):
            self._run_log.record(run)

    def resume_jobs(self) -> list[SavedCloudJob]:
        """The jobs a previous server for this Rally Log saved, now held by the caller's items."""
        jobs = self._jobs.load()
        with self._lock:
            self._held.update(job.job_id for job in jobs)
        return jobs

    def release(self, item: CloudWork) -> None:
        """Lets another item take over `item`'s saved job, if it is still saved."""
        if item.job is not None:
            with self._lock:
                self._held.discard(item.job.job_id)

    def forget(self, job_id: str) -> None:
        """Drops a saved job that can no longer give a result, or whose result is cached. A
        failed write only leaves it saved: the next server finds its result cached or its job
        finished, and drops it then."""
        with contextlib.suppress(OSError):
            self._jobs.remove(job_id)

    def settle_cancelled(self, item: CloudWork, failure: Exception | None) -> None:
        """After a cancelled item's run ends, drops its saved job if the job is done with, or
        keeps it marked cancelling for the next server if the platform may still run it."""
        job = item.job
        if job is None or isinstance(failure, PlayerTrackingCancelledError | CloudCancelError):
            return  # Nothing was submitted, or `_cancel` already settled the job.
        if failure is None or item.phase is CloudPhase.FETCHING:
            self.forget(job.job_id)  # The job finished. Its result is discarded.
        else:
            self._mark_cancelling(job)

    def batch_done(self) -> None:
        """Starts the next cloud batch afresh: the worker is checked again, and the cloud
        settings are read again. The queue calls this only when no cloud item is active, so no
        item is using either."""
        with self._lock:
            self._services = None
            self._worker_check = None

    def run(self, item: CloudWork) -> CloudItemResult:
        """Uploads, submits, polls, and fetches one item. Returns any measured GPU run and the
        payload to cache. The payload can be absent if already cached or interrupted early.

        Raises `CloudStoppedError` when shutdown stops submission or polling, and
        `CloudCancelError` when a cancel was not confirmed.
        """
        if item.job is None and item.interrupt.is_set():
            return CloudItemResult(None)
        if item.video_sha256 is None:
            item.video_sha256 = convert.video_sha256(item.video_path)
        cache = self._cache_for(item.task_kind, item.model)
        request = cache.request(item.video_sha256, item.segment)
        key = result_key(request)
        if item.job is not None and not item.cancel.is_set():
            if item.job.result_key != key:
                # Saved by an older version of this app. Its result lands under its old key in
                # the store. Submitting anew is the operator's call: cloud is never implicit.
                self.forget(item.job.job_id)
                raise RuntimeError(
                    "This cloud job was submitted by an older version of pb-tokei. Track the "
                    "Play Segment again."
                )
            if cache.has(item.video_sha256, item.segment):
                self.forget(item.job.job_id)
                return CloudItemResult(None)
        elif item.job is None and cache.has(item.video_sha256, item.segment):
            return CloudItemResult(None)
        cloud = self._cloud_services()

        if item.job is None:
            saved = self._take_saved(key)
            if saved is not None:
                self._set(item, job=saved, phase=CloudPhase.SUBMITTED)
            elif cloud.store.exists(key):
                self._set(item, phase=CloudPhase.FETCHING)
                return CloudItemResult(_checked(request, cloud.store.get(key)), run=None)
            else:
                self._check_worker(cloud)
                self._submit(item, cloud, cache, request, key)

        job = item.job
        assert job is not None
        status = self._poll_until_finished(item, cloud, job)
        if status.state is JobState.FAILED:
            self.forget(job.job_id)
            raise RuntimeError(f"The cloud job failed: {status.error or 'no details'}")
        if status.state is JobState.CANCELLED:
            self.forget(job.job_id)
            raise RuntimeError("The cloud job was cancelled on the GPU platform.")
        self._set(item, phase=CloudPhase.FETCHING)
        try:
            payload = _checked(request, cloud.platform.fetch(job.job_id))
        except InvalidPayloadError:
            self.forget(job.job_id)
            raise
        run: CloudRunRecord | None = None
        if (
            status.metrics is not None
            and math.isfinite(status.metrics.gpu_seconds)
            and status.metrics.gpu_seconds > 0
        ):
            frames = len(request.sample_frames())
            device = (
                status.metrics.device.strip()
                if status.metrics.device and status.metrics.device.strip()
                else DEFAULT_GPU
            )
            run = CloudRunRecord(
                task_kind=request.task_kind,
                device=device,
                frames=frames,
                gpu_seconds=status.metrics.gpu_seconds,
                models=dict(request.models),
                method_version=request.method_version,
            )
        return CloudItemResult(payload, run=run)

    def _take_saved(self, key: str) -> SavedCloudJob | None:
        """A saved job for `key` that no other item holds and that is not being cancelled."""
        with self._lock:
            for job in self._jobs.load():
                if job.result_key == key and not job.cancelling and job.job_id not in self._held:
                    self._held.add(job.job_id)
                    return job
        return None

    def _submit(
        self,
        item: CloudWork,
        cloud: CloudServices,
        cache: TaskCache,
        request: VisionTaskRequest,
        key: str,
    ) -> None:
        """Uploads the Task Kind's inputs, if it has any, and the Play Segment's clip unless it is
        in the store already, then submits the job and saves its id before the item counts as
        submitted."""
        segment = item.segment
        sha256 = request.video_sha256
        if isinstance(cache, InputsCache):
            inputs = cache.inputs(item.video_path, sha256, segment)
            cloud.store.put(inputs_key(request), inputs)
        video_key = clip_key(sha256, segment.start_frame, segment.end_frame)
        if cloud.store.exists(video_key):
            frame_offset = clip_frame_offset(segment.start_frame)
        else:
            self._set(item, phase=CloudPhase.UPLOADING)
            clip = cloud.upload(
                cloud.store,
                item.video_path,
                segment.start_frame,
                segment.end_frame,
                self._jobs_dir / "clips",
                cancel=item.interrupt,
            )
            # The clip is in the store now. Keep only the cache, not a copy of the footage.
            clip.path.unlink(missing_ok=True)
            video_key, frame_offset = clip.key, clip.frame_offset
        if item.cancel.is_set():
            raise PlayerTrackingCancelledError("Player Tracking job was cancelled")
        if item.stopped:
            raise CloudStoppedError
        request = replace(request, frame_offset=frame_offset)
        job_id = cloud.platform.submit(request, video_key)
        job = SavedCloudJob(
            job_id=job_id,
            result_key=key,
            match_id=item.match_id,
            video_path=item.video_path,
            video_sha256=sha256,
            start_frame=segment.start_frame,
            end_frame=segment.end_frame,
            camera_view=segment.camera_view,
            request=request.to_json(),
            task_kind=request.task_kind,
        )
        with self._lock:
            self._held.add(job_id)
        try:
            self._jobs.add(job)
        except Exception:
            # Unsaved, the job could never be resumed or cancelled later: stop it now.
            with contextlib.suppress(Exception):
                cloud.platform.cancel(job_id)
            raise
        self._set(item, job=job, phase=CloudPhase.SUBMITTED)

    def _poll_until_finished(
        self, item: CloudWork, cloud: CloudServices, job: SavedCloudJob
    ) -> JobStatus:
        """Polls until the job finishes. Cancelling the item cancels the job, and stopping
        leaves it running. `MAX_POLL_FAILURES` failed polls in a row end the item with an error
        and keep the job saved."""
        failures = 0
        while True:
            if item.cancel.is_set():
                self._cancel(cloud, job)
            if item.stopped:
                raise CloudStoppedError
            try:
                status = cloud.platform.poll(job.job_id)
            except Exception:
                failures += 1
                if failures >= MAX_POLL_FAILURES:
                    raise
            else:
                failures = 0
                if status.state.finished:
                    return status
                if status.state is JobState.RUNNING:
                    self._set(item, phase=CloudPhase.RUNNING)
            item.interrupt.wait(self._poll_seconds)

    def _cancel(self, cloud: CloudServices, job: SavedCloudJob) -> None:
        """Cancels the job and drops it. If the platform does not confirm, the job stays saved,
        marked cancelling, so the next server for this Rally Log cancels it again."""
        try:
            cloud.platform.cancel(job.job_id)
        except Exception as exc:
            self._mark_cancelling(job)
            raise CloudCancelError(
                f"Could not cancel the cloud job ({_describe(exc)}). pb-tokei cancels it again "
                "the next time it opens this Rally Log."
            ) from exc
        self.forget(job.job_id)
        raise PlayerTrackingCancelledError("Player Tracking job was cancelled")

    def _mark_cancelling(self, job: SavedCloudJob) -> None:
        with contextlib.suppress(OSError):
            self._jobs.add(job.model_copy(update={"cancelling": True}))

    def _set(
        self,
        item: CloudWork,
        *,
        job: SavedCloudJob | None = None,
        phase: CloudPhase | None = None,
    ) -> None:
        with self._queue_lock:
            if job is not None:
                item.job = job
            if phase is not None:
                item.phase = phase

    def _cloud_services(self) -> CloudServices:
        with self._lock:
            if self._services is None:
                self._services = self._factory()
            return self._services

    def _check_worker(self, cloud: CloudServices) -> None:
        """Refuses to submit to a deployed worker that would not compute what a local run does.
        Checked once per cloud batch, since each check may start a container."""
        with self._check_lock:
            with self._lock:
                check = self._worker_check
            if check is None:
                expected = WorkerVersion(
                    kinds={
                        kind: KindVersion(
                            method_version=cache.method_version,
                            payload_version=TASK_KINDS[kind].version.payload_version,
                            models=dict(cache.worker_models),
                        )
                        for kind in TaskKind
                        for cache in (self._cache_for(kind, None),)
                    }
                )
                check = _WorkerCheck(worker_mismatch(cloud.deployed_version(), expected))
                with self._lock:
                    self._worker_check = check
        if check.mismatch is not None:
            raise CloudSetupError(check.mismatch)


def _checked(request: VisionTaskRequest, payload: bytes) -> bytes:
    """`payload`, once it decodes as `request`'s payload."""
    TASK_KINDS[request.task_kind].validate(request, payload)
    return payload


def _describe(exc: BaseException) -> str:
    return str(exc) or type(exc).__name__
