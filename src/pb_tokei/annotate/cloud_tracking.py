"""The tracking queue's cloud dispatcher: what one cloud queue item does (ADR 0019).

Upload, submit, poll and fetch, and the version check. `pb_tokei.annotate.cloud_job` submits and
follows the job itself and saves it for a restart. The shared queue, its order and the items'
final states live in `pb_tokei.annotate.players`.
"""

from __future__ import annotations

import contextlib
import math
import threading
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass, replace
from enum import StrEnum
from pathlib import Path
from typing import Protocol, runtime_checkable
from uuid import UUID

import tokeiflow as tf

from pb_tokei import convert
from pb_tokei.annotate.cloud_job import CloudJob, CloudJobLog, SavedCloudJob
from pb_tokei.cloud.clips import FootageClip, clip_frame_offset, clip_key, upload_play_segment
from pb_tokei.cloud.cost import DEFAULT_GPU, CloudRunLog, CloudRunRecord
from pb_tokei.player_vision import PlayerTrackingCancelledError
from pb_tokei.rally_log import MatchId, PlaySegment
from pb_tokei.vision_tasks.platform import (
    ComputePlatform,
    JobRefusedError,
    JobState,
    JobStatus,
    ObjectStore,
)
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


class CloudWork(Protocol):
    """What the dispatcher reads and sets on one cloud queue item. `job` and `phase` change only
    under the queue's lock, so its status reads see them consistently.

    `cancel` requests cancellation of the job. `wake` ends an upload or wakes a poll
    during cancellation or shutdown.
    """

    id: UUID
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
    wake: threading.Event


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
        self._held: dict[UUID, SavedCloudJob] = {}
        """The saved job each item is working on, which no other item may take over."""

    @property
    def run_log(self) -> CloudRunLog:
        return self._run_log

    def record_run(self, run: CloudRunRecord) -> None:
        with contextlib.suppress(OSError):
            self._run_log.record(run)

    def saved_jobs(self) -> list[SavedCloudJob]:
        """The jobs a previous server for this Rally Log saved."""
        return self._jobs.load()

    def hold(self, item: CloudWork, job: SavedCloudJob) -> None:
        """Keeps other items from taking over `job` until `item` is released."""
        with self._lock:
            self._held[item.id] = job

    def release(self, item: CloudWork) -> None:
        """Lets another item take over `item`'s job, if it is still saved."""
        with self._lock:
            self._held.pop(item.id, None)

    def forget(self, job: SavedCloudJob) -> None:
        """Drops a saved job that can no longer give a result, or whose result is cached. A
        failed write only leaves it saved: the next server finds its result cached or its job
        finished, and drops it then."""
        with contextlib.suppress(OSError):
            self._jobs.remove(job)

    def settle_cancelled(self, item: CloudWork, failure: Exception | None) -> None:
        """After a cancelled item's run ends, drops its saved job if the job is done with, or
        keeps it marked cancelling for the next server if the platform may still run it."""
        with self._lock:
            job = self._held.get(item.id)
        if job is None or isinstance(failure, PlayerTrackingCancelledError | CloudCancelError):
            return  # Nothing was submitted, or `_cancel` already settled the job.
        if failure is None or item.phase is CloudPhase.FETCHING or not job.job_id:
            # The job finished, and its result is discarded. Or it has no ID to cancel it by.
            self.forget(job)
        else:
            with contextlib.suppress(OSError):
                self._jobs.add(job.model_copy(update={"cancelling": True}))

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
        if item.job is None and item.wake.is_set():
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
                self.forget(item.job)
                raise RuntimeError(
                    "This cloud job was submitted by an older version of pb-tokei. Track the "
                    "Play Segment again."
                )
            if cache.has(item.video_sha256, item.segment):
                self.forget(item.job)
                return CloudItemResult(None)
        elif item.job is None and cache.has(item.video_sha256, item.segment):
            return CloudItemResult(None)
        cloud = self._cloud_services()

        if item.job is None:
            saved = self._take_saved(item, key)
            if saved is not None:
                self._set(item, job=saved, phase=CloudPhase.SUBMITTED)
            elif cloud.store.exists(key):
                self._set(item, phase=CloudPhase.FETCHING)
                return CloudItemResult(_checked(request, cloud.store.get(key)), run=None)
        if item.job is not None:
            with self._open(item, cloud, item.job) as job:
                job.resume()
                return self._follow(item, job, request)

        self._check_worker(cloud)
        video_key, frame_offset = self._upload(item, cloud, cache, request)
        request = replace(request, frame_offset=frame_offset)
        new = SavedCloudJob(
            result_key=key,
            match_id=item.match_id,
            video_path=item.video_path,
            video_sha256=request.video_sha256,
            start_frame=item.segment.start_frame,
            end_frame=item.segment.end_frame,
            camera_view=item.segment.camera_view,
            request=request.to_json(),
            task_kind=request.task_kind,
            submitted_at=time.time(),
        )
        with self._open(item, cloud, new) as job:
            self._submit(item, job, lambda: cloud.platform.submit(request, video_key))
            return self._follow(item, job, request)

    def _open(self, item: CloudWork, cloud: CloudServices, saved: SavedCloudJob) -> CloudJob:
        def save(job: SavedCloudJob) -> None:
            self.hold(item, job)
            self._jobs.add(job)

        return CloudJob(saved, cloud.platform, cloud.store, save)

    def _take_saved(self, item: CloudWork, key: str) -> SavedCloudJob | None:
        """A saved job for `key` that no other item holds and that is not being cancelled, now
        held by `item`."""
        with self._lock:
            for job in self._jobs.load():
                if job.result_key != key or job.cancelling:
                    continue
                if any(job.is_same(held) for held in self._held.values()):
                    continue
                if job.lost:
                    self.forget(job)
                    continue
                self._held[item.id] = job
                return job
        return None

    def _upload(
        self, item: CloudWork, cloud: CloudServices, cache: TaskCache, request: VisionTaskRequest
    ) -> tuple[str, int]:
        """Uploads the Task Kind's inputs, if it has any, and the Play Segment's clip unless it is
        in the store already. Returns the clip's key and frame offset."""
        segment = item.segment
        if isinstance(cache, InputsCache):
            inputs = cache.inputs(item.video_path, request.video_sha256, segment)
            cloud.store.put(inputs_key(request), inputs)
        video_key = clip_key(request.video_sha256, segment.start_frame, segment.end_frame)
        if cloud.store.exists(video_key):
            return video_key, clip_frame_offset(segment.start_frame)
        self._set(item, phase=CloudPhase.UPLOADING)
        clip = cloud.upload(
            cloud.store,
            item.video_path,
            segment.start_frame,
            segment.end_frame,
            self._jobs_dir / "clips",
            cancel=item.wake,
        )
        # The clip is in the store now. Keep only the cache, not a copy of the footage.
        clip.path.unlink(missing_ok=True)
        return clip.key, clip.frame_offset

    def _submit(self, item: CloudWork, job: CloudJob, start: Callable[[], str]) -> None:
        """Submits `job` unless the item was cancelled or stopped by then."""
        try:
            job.submit(str(item.id), start, lambda: not (item.cancel.is_set() or item.stopped))
        except tf.DispatchDeniedError:
            if item.cancel.is_set():
                raise PlayerTrackingCancelledError("Player Tracking job was cancelled") from None
            if item.stopped:
                raise CloudStoppedError from None
            raise
        except JobRefusedError:
            self.forget(job.saved)
            raise
        self._set(item, job=job.saved, phase=CloudPhase.SUBMITTED)

    def _follow(
        self, item: CloudWork, job: CloudJob, request: VisionTaskRequest
    ) -> CloudItemResult:
        """Waits for a submitted job and fetches its payload."""
        status = self._poll_until_finished(item, job)
        if status.state is JobState.FAILED:
            self.forget(job.saved)
            raise RuntimeError(f"The cloud job failed: {status.error or 'no details'}")
        if status.state is JobState.CANCELLED:
            self.forget(job.saved)
            raise RuntimeError("The cloud job was cancelled on the GPU platform.")
        self._set(item, phase=CloudPhase.FETCHING)
        try:
            payload = _checked(request, job.fetch())
        except InvalidPayloadError:
            self.forget(job.saved)
            raise
        return CloudItemResult(payload, run=_run_record(request, status))

    def _poll_until_finished(self, item: CloudWork, job: CloudJob) -> JobStatus:
        """Polls until the job finishes. Cancelling the item cancels the job, and stopping
        leaves it running. `MAX_POLL_FAILURES` failed polls in a row end the item with an error
        and keep the job saved."""
        failures = 0
        while True:
            if item.cancel.is_set():
                self._cancel(job)
            if item.stopped:
                raise CloudStoppedError
            try:
                status = job.check()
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
            item.wake.wait(self._poll_seconds)

    def _cancel(self, job: CloudJob) -> None:
        """Cancels the job and drops it. If the platform does not confirm, the job stays saved,
        marked cancelling, so the next server for this Rally Log cancels it again."""
        if not job.saved.job_id:
            self.forget(job.saved)
            raise CloudCancelError(
                "The GPU platform never confirmed the cloud job, so pb-tokei could not cancel it. "
                "If it did start, it runs to its end."
            )
        try:
            job.cancel()
        except Exception as exc:
            raise CloudCancelError(
                f"Could not cancel the cloud job ({_describe(exc)}). pb-tokei cancels it again "
                "the next time it opens this Rally Log."
            ) from exc
        self.forget(job.saved)
        raise PlayerTrackingCancelledError("Player Tracking job was cancelled")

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


def _run_record(request: VisionTaskRequest, status: JobStatus) -> CloudRunRecord | None:
    """The GPU run behind a finished job, if it was measured."""
    metrics = status.metrics
    if metrics is None or not math.isfinite(metrics.gpu_seconds) or metrics.gpu_seconds <= 0:
        return None
    return CloudRunRecord(
        task_kind=request.task_kind,
        device=(metrics.device or "").strip() or DEFAULT_GPU,
        frames=len(request.sample_frames()),
        gpu_seconds=metrics.gpu_seconds,
        models=dict(request.models),
        method_version=request.method_version,
    )


def _checked(request: VisionTaskRequest, payload: bytes) -> bytes:
    """`payload`, once it decodes as `request`'s payload."""
    TASK_KINDS[request.task_kind].validate(request, payload)
    return payload


def _describe(exc: BaseException) -> str:
    return str(exc) or type(exc).__name__
