"""Player Tracking queue items on the `cloud` Compute Backend (ADR 0019, issue #190).

Every test runs on the fake object store and GPU platform: jobs move only when a test calls
`advance()`, so each phase can be observed and cancelled.
"""

from __future__ import annotations

import json
import threading
import time
from collections.abc import Callable, Iterator, Sequence
from dataclasses import replace
from pathlib import Path

import numpy as np
import pytest
from fake_cloud import FakeComputePlatform, FakeObjectStore
from fastapi.testclient import TestClient
from test_player_tracking import (
    LOCAL,
    _BlockingVisionBackend,
    _FakeVisionBackend,
    _setup_api_match,
    _write_dummy_video,
)

from pb_tokei.annotate.app import create_app
from pb_tokei.annotate.cloud_job import (
    JOBS_FILE,
    UNCONFIRMED_SECONDS,
    CloudJobLog,
    SavedCloudJob,
)
from pb_tokei.annotate.cloud_tracking import (
    MAX_CLOUD_ITEMS,
    MAX_POLL_FAILURES,
    CloudServices,
    CloudSetupError,
    default_cloud_services,
)
from pb_tokei.annotate.players import PlayerTrackingOut, PlayerTrackingService, ReorderTrackingIn
from pb_tokei.camera_motion import CameraMotionCache
from pb_tokei.cloud.clips import FootageClip, UploadCancelledError, clip_key
from pb_tokei.cloud.cost import (
    DEFAULT_GPU,
    FIXED_GPU_SECONDS_PER_FRAME,
    GUARDRAILS_FILE,
    MIN_RUNS_FOR_MEDIAN,
    CloudBatchRefusedError,
    CloudGuardrails,
    CloudRunLog,
    CloudRunRecord,
    EstimateBasis,
    save_cloud_guardrails,
)
from pb_tokei.cloud.r2 import R2Config
from pb_tokei.convert import video_sha256
from pb_tokei.player_tracking import METHOD_VERSION, PlayerTrackingCache
from pb_tokei.player_vision import DeviceKind, PlayerTrackingError, RawDetection
from pb_tokei.rally_log import CameraView, MatchId, PlaySegment, new_id
from pb_tokei.state import state_dir
from pb_tokei.vision_tasks import ball
from pb_tokei.vision_tasks.ball import BallPoint, Candidates
from pb_tokei.vision_tasks.platform import (
    ComputeBackend,
    JobRefusedError,
    JobState,
    JobStatus,
    ObjectStore,
)
from pb_tokei.vision_tasks.player_layer1 import DETECTOR, PAYLOAD_VERSION, POSE
from pb_tokei.vision_tasks.request import (
    KindVersion,
    TaskKind,
    VisionTaskRequest,
    sample_frames_for_segment,
)
from pb_tokei.vision_tasks.stored import WorkerVersion, result_key, worker_version
from pb_tokei.vision_tasks.worker import run_vision_task

DETECTOR_MODEL = "fake-detector"
POSE_MODEL = "fake-pose"
CURRENT_PLAYER = KindVersion(
    method_version=METHOD_VERSION,
    payload_version=PAYLOAD_VERSION,
    models={DETECTOR: DETECTOR_MODEL, POSE: POSE_MODEL},
)
CURRENT_BALL = worker_version().kinds[TaskKind.BALL]
CURRENT_EVENTS = worker_version().kinds[TaskKind.BALL_EVENTS]
CURRENT = WorkerVersion(
    kinds={
        TaskKind.PLAYER_LAYER1: CURRENT_PLAYER,
        TaskKind.BALL: CURRENT_BALL,
        TaskKind.BALL_EVENTS: CURRENT_EVENTS,
    }
)
CLOUD = ComputeBackend.CLOUD
STORAGE = R2Config(
    account_id="a" * 32, access_key_id="key", secret_access_key="secret", bucket="footage"
)


def wait_for(condition: Callable[[], bool], timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while not condition():
        if time.monotonic() > deadline:
            raise AssertionError("timed out waiting for the condition")
        time.sleep(0.005)


class _FakeBall:
    """Finds the ball in the middle of every frame."""

    device = DeviceKind.CPU
    threshold = 0.5

    def __init__(self) -> None:
        self.windows = 0

    def load(self) -> None:
        pass

    def detect_windows(self, windows: Sequence[Sequence[np.ndarray]]) -> list[list[Candidates]]:
        self.windows += len(windows)
        return [[(BallPoint(0.5, 0.5, 0.9),) for _ in window] for window in windows]


class GatedPlatform(FakeComputePlatform):
    """The fake platform with failures and pauses a test can switch on: failed polls, held
    fetches and cancels, and failing cancels."""

    def __init__(
        self,
        store: FakeObjectStore,
        backend: _FakeVisionBackend,
        *,
        ball_backend: _FakeBall | None = None,
    ) -> None:
        super().__init__(store, backend, ball_backend=ball_backend or _FakeBall())
        self.gate_fetch = False
        self.fetching = threading.Event()
        self.release_fetch = threading.Event()
        self.gate_cancel = False
        self.cancelling = threading.Event()
        self.release_cancel = threading.Event()
        self.cancel_error: Exception | None = None
        self.cancelled: list[str] = []
        self.requests: list[VisionTaskRequest] = []
        self.poll_error: Exception | None = None
        self.failing_polls = 0
        """Fail this many polls, then poll normally again."""
        self.fetched_payload: bytes | None = None
        """What `fetch` returns instead of the job's payload, if set."""

    def submit(self, request: VisionTaskRequest, video_key: str) -> str:
        self.requests.append(request)
        return super().submit(request, video_key)

    def poll(self, job_id: str) -> JobStatus:
        if self.poll_error is not None:
            raise self.poll_error
        if self.failing_polls > 0:
            self.failing_polls -= 1
            raise ConnectionError("network blip")
        return super().poll(job_id)

    def fetch(self, job_id: str) -> bytes:
        if self.gate_fetch:
            self.fetching.set()
            assert self.release_fetch.wait(timeout=10)
        payload = super().fetch(job_id)
        return payload if self.fetched_payload is None else self.fetched_payload

    def cancel(self, job_id: str) -> None:
        if self.gate_cancel:
            self.cancelling.set()
            assert self.release_cancel.wait(timeout=10)
        if self.cancel_error is not None:
            raise self.cancel_error
        self.cancelled.append(job_id)
        super().cancel(job_id)

    def state(self, job_id: str) -> JobState:
        return super().poll(job_id).state

    def states(self) -> list[JobState]:
        return [self.state(f"job-{n}") for n in range(1, self.submitted + 1)]

    @property
    def submitted(self) -> int:
        return len(self._jobs)


class Uploads:
    """Stands in for cutting and uploading a clip: stores the whole test video under the clip's
    key, as a clip starting at frame 0. `hold` keeps uploads waiting until cancelled or
    released."""

    def __init__(self) -> None:
        self.started: list[int] = []
        self.hold = False
        self.release = threading.Event()
        self.interrupted = threading.Event()

    def __call__(
        self,
        store: ObjectStore,
        video: Path,
        start_frame: int,
        end_frame: int,
        clips_dir: Path,
        *,
        cancel: threading.Event | None = None,
    ) -> FootageClip:
        self.started.append(start_frame)
        while self.hold and not self.release.is_set():
            if cancel is not None and cancel.is_set():
                self.interrupted.set()
                raise UploadCancelledError("upload cancelled")
            time.sleep(0.005)
        key = clip_key(video_sha256(video), start_frame, end_frame)
        path = clips_dir / key
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"clip")
        store.put(key, video.read_bytes())
        return FootageClip(path, key, 0)


class Harness:
    def __init__(
        self,
        tmp_path: Path,
        *,
        worker: _FakeVisionBackend | None = None,
        deployed: WorkerVersion | None = CURRENT,
        segments: int = 6,
        local_backend: _FakeVisionBackend | None = None,
    ) -> None:
        self.video = tmp_path / "match.60fps.mp4"
        _write_dummy_video(self.video, n_frames=100)
        self.sha = video_sha256(self.video)
        self.cache_dir = tmp_path / "cache" / "player_tracking"
        self.motion = CameraMotionCache(tmp_path / "cache" / "camera_motion")
        self.match = MatchId(new_id())
        self.segments = [
            PlaySegment(start, start + 9, CameraView.MAIN) for start in range(0, 15 * segments, 15)
        ]
        self.store = FakeObjectStore()
        self.platform = GatedPlatform(self.store, worker or _FakeVisionBackend())
        self.uploads = Uploads()
        self.deployed = deployed
        self.version_checks = 0
        self.local_backend = local_backend or _FakeVisionBackend()
        self.local_ball = _FakeBall()
        self.services = CloudServices(
            self.store, self.platform, self._deployed_version, self.uploads
        )
        self.service = self.new_service()

    def _deployed_version(self) -> WorkerVersion | None:
        self.version_checks += 1
        return self.deployed

    def new_service(self) -> PlayerTrackingService:
        return PlayerTrackingService(
            self.cache_dir,
            self.motion,
            backend_factory=lambda _pref: self.local_backend,
            ball_backend_factory=lambda _pref: self.local_ball,
            cloud_factory=lambda: self.services,
            poll_seconds=0.005,
            detector_model=DETECTOR_MODEL,
            pose_model=POSE_MODEL,
        )

    def track(
        self,
        segments: Sequence[PlaySegment],
        backend: ComputeBackend = CLOUD,
        *,
        front: bool = False,
        task_kind: TaskKind = TaskKind.PLAYER_LAYER1,
    ) -> list[threading.Event]:
        return self.service.enqueue(
            self.match,
            self.video,
            self.sha,
            segments,
            device="cpu",
            front=front,
            backend=backend,
            task_kind=task_kind,
        )

    def status(self) -> PlayerTrackingOut:
        return self.service.status(
            self.match, self.video, self.sha, self.segments, set(self.segments)
        )

    def spans(self) -> list[tuple[str, str | None]]:
        return [
            (str(span.status), None if span.phase is None else span.phase.value)
            for span in self.status().spans
        ]

    def tracked(self, segment: PlaySegment) -> bool:
        return self.service.cache.has(self.sha, segment)

    def saved_jobs(self) -> list[str]:
        return [job.job_id for job in CloudJobLog(self.cache_dir).load()]

    def finish_jobs(self, done: Sequence[threading.Event]) -> None:
        """Advances the fake platform until every item is done."""
        deadline = time.monotonic() + 15
        while not all(event.is_set() for event in done):
            assert time.monotonic() < deadline, self.spans()
            self.platform.advance()
            time.sleep(0.01)


@pytest.fixture
def harness(tmp_path: Path) -> Iterator[Harness]:
    h = Harness(tmp_path)
    yield h
    h.service.close()


def test_cloud_runs_four_items_at_once_alongside_the_local_worker(tmp_path: Path) -> None:
    local = _BlockingVisionBackend()
    h = Harness(tmp_path, local_backend=local, segments=7)
    try:
        local_done = h.track(h.segments[:1], ComputeBackend.LOCAL)
        assert local.started.wait(timeout=5)
        cloud_done = h.track(h.segments[1:])
        wait_for(lambda: h.platform.submitted == MAX_CLOUD_ITEMS)

        status = h.status()
        queue = [(item.start_frame, item.backend.value, item.status.value) for item in status.queue]
        assert queue == [
            (0, "local", "running"),
            (15, "cloud", "running"),
            (30, "cloud", "running"),
            (45, "cloud", "running"),
            (60, "cloud", "running"),
            (75, "cloud", "queued"),
            (90, "cloud", "queued"),
        ]
        assert [span.backend for span in status.spans] == [ComputeBackend.LOCAL] + [CLOUD] * 6
        assert sorted(h.uploads.started) == [15, 30, 45, 60]
        # Nothing else starts while four cloud items are out, however long they take.
        time.sleep(0.05)
        assert h.platform.submitted == MAX_CLOUD_ITEMS

        h.finish_jobs(cloud_done)
        assert h.platform.submitted == 6
        assert sorted(h.uploads.started) == [15, 30, 45, 60, 75, 90]
        assert all(h.tracked(segment) for segment in h.segments[1:])
        assert not local_done[0].is_set()
    finally:
        local.release.set()
    assert local_done[0].wait(timeout=10)
    assert [status for status, _phase in h.spans()] == ["done"] * 7
    assert h.saved_jobs() == []
    assert not (h.cache_dir / "clips" / clip_key(h.sha, 15, 24)).exists()
    h.service.close()


def test_cloud_item_moves_through_each_phase(harness: Harness) -> None:
    h = harness
    h.uploads.hold = True
    h.platform.gate_fetch = True
    segment = h.segments[0]
    (done,) = h.track([segment])

    wait_for(lambda: h.uploads.started == [0])
    assert h.spans()[0] == ("running", "uploading")
    assert h.status().queue[0].phase is not None
    h.uploads.release.set()
    wait_for(lambda: h.spans()[0] == ("running", "submitted"))
    assert h.saved_jobs() == ["job-1"]

    h.platform.advance()
    wait_for(lambda: h.spans()[0] == ("running", "running"))
    h.platform.advance()
    assert h.platform.fetching.wait(timeout=5)
    assert h.spans()[0] == ("running", "fetching")
    assert h.status().status == "tracking"

    h.platform.release_fetch.set()
    assert done.wait(timeout=5)
    assert h.spans()[0] == ("done", None)
    assert h.tracked(segment)
    assert h.saved_jobs() == []
    # The cached detections decode like a local run's.
    assert h.service.cache.get_layer1(h.sha, segment) is not None


def test_each_backend_keeps_its_own_order(harness: Harness) -> None:
    h = harness
    h.uploads.hold = True
    h.track(h.segments[:4])
    wait_for(lambda: len(h.uploads.started) == MAX_CLOUD_ITEMS)
    h.track(h.segments[4:])
    h.track([h.segments[5]], front=True)
    waiting = [item for item in h.status().queue if item.status == "queued"]
    assert [item.start_frame for item in waiting] == [75, 60]

    h.service.reorder(h.match, waiting[1].id, ReorderTrackingIn(relative_to=None))
    waiting = [item for item in h.status().queue if item.status == "queued"]
    assert [item.start_frame for item in waiting] == [60, 75]
    h.uploads.release.set()


def test_restart_resumes_saved_jobs_and_never_submits_them_twice(tmp_path: Path) -> None:
    h = Harness(tmp_path, segments=6)
    h.uploads.hold = True
    h.track(h.segments[:5])
    wait_for(lambda: len(h.uploads.started) == MAX_CLOUD_ITEMS)
    h.uploads.release.set()
    wait_for(lambda: h.platform.submitted == MAX_CLOUD_ITEMS)
    wait_for(lambda: len(h.saved_jobs()) == MAX_CLOUD_ITEMS)
    h.platform.advance()  # Every submitted job is now running on the platform.

    # A Rally Log switch or a server stop: polling stops, but submitted jobs keep running.
    h.service.close()
    assert h.platform.cancelled == []
    assert set(h.platform.states()) == {JobState.RUNNING}
    assert sorted(h.saved_jobs()) == ["job-1", "job-2", "job-3", "job-4"]
    assert not h.tracked(h.segments[4])

    h.service = h.new_service()
    status = h.status()
    assert [(span.status, span.backend) for span in status.spans[:4]] == [("running", CLOUD)] * 4
    assert status.spans[4].status == "pending"
    # Tracking a resumed Play Segment again reuses its item.
    resumed = h.track(h.segments[:4])

    h.finish_jobs(resumed)
    assert h.platform.submitted == MAX_CLOUD_ITEMS
    assert all(h.tracked(segment) for segment in h.segments[:4])
    assert h.saved_jobs() == []
    assert sorted(h.uploads.started) == [0, 15, 30, 45]
    h.service.close()


@pytest.mark.parametrize("stage", ["submit", "save"])
def test_close_keeps_a_cloud_job_being_recorded_for_restart(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, stage: str
) -> None:
    h = Harness(tmp_path)
    paused = threading.Event()
    release = threading.Event()

    def pause() -> None:
        paused.set()
        assert release.wait(timeout=10)

    with monkeypatch.context() as gates:
        if stage == "submit":
            submit = h.platform.submit

            def submit_then_pause(request: VisionTaskRequest, video_key: str) -> str:
                job_id = submit(request, video_key)
                pause()
                return job_id

            gates.setattr(h.platform, "submit", submit_then_pause)
        else:
            add = CloudJobLog.add

            def save_then_pause(log: CloudJobLog, job: SavedCloudJob) -> None:
                add(log, job)
                if job.job_id:
                    pause()

            gates.setattr(CloudJobLog, "add", save_then_pause)

        closer = threading.Thread(target=h.service.close)
        try:
            h.track(h.segments[:1])
            assert paused.wait(timeout=5)
            h.platform.advance()

            h.uploads.hold = True
            h.track(h.segments[1:2])
            wait_for(lambda: len(h.uploads.started) == 2)

            closer.start()
            assert h.uploads.interrupted.wait(timeout=5)
        finally:
            release.set()
            if closer.ident is None:
                h.service.close()
            else:
                closer.join(timeout=5)

    assert not closer.is_alive()
    assert h.platform.submitted == 1
    assert h.platform.cancelled == []
    assert h.platform.state("job-1") is JobState.RUNNING
    assert h.saved_jobs() == ["job-1"]

    h.uploads.hold = False
    h.service = h.new_service()
    try:
        h.finish_jobs(h.track(h.segments[:2]))
        assert h.platform.submitted == 2
        assert all(h.tracked(segment) for segment in h.segments[:2])
        assert h.saved_jobs() == []
    finally:
        h.service.close()


def test_close_prevents_submission_after_upload(tmp_path: Path) -> None:
    h = Harness(tmp_path)
    uploaded = threading.Event()
    interrupted = threading.Event()

    def upload_until_close(
        store: ObjectStore,
        video: Path,
        start_frame: int,
        end_frame: int,
        clips_dir: Path,
        *,
        cancel: threading.Event | None = None,
    ) -> FootageClip:
        clip = h.uploads(store, video, start_frame, end_frame, clips_dir, cancel=cancel)
        uploaded.set()
        if cancel is not None and cancel.wait(timeout=5):
            interrupted.set()
        return clip

    h.services = replace(h.services, upload=upload_until_close)
    (done,) = h.track(h.segments[:1])
    try:
        assert uploaded.wait(timeout=5)
    finally:
        h.service.close()

    assert interrupted.is_set()
    assert done.is_set()
    assert h.platform.submitted == 0
    assert h.saved_jobs() == []
    assert h.spans()[0] == ("cancelled", None)


def test_restart_after_a_lost_poll_resumes_from_the_saved_job(tmp_path: Path) -> None:
    """An item that errored while polling keeps its saved job, and tracking it again polls that
    job instead of submitting a new one."""
    h = Harness(tmp_path)
    (done,) = h.track(h.segments[:1])
    wait_for(lambda: h.platform.submitted == 1)
    h.platform.poll_error = ConnectionError("network down")
    assert done.wait(timeout=10)
    assert h.spans()[0][0] == "error"
    assert "network down" in (h.status().spans[0].error or "")
    assert h.saved_jobs() == ["job-1"]

    h.platform.poll_error = None
    retried = h.track(h.segments[:1])
    h.finish_jobs(retried)
    assert h.platform.submitted == 1
    assert h.tracked(h.segments[0])
    assert h.saved_jobs() == []
    h.service.close()


def test_rally_log_switch_cancels_items_not_yet_submitted(tmp_path: Path) -> None:
    h = Harness(tmp_path)
    h.uploads.hold = True
    done = h.track(h.segments[:5])
    wait_for(lambda: len(h.uploads.started) == MAX_CLOUD_ITEMS)
    h.service.close()
    assert all(event.is_set() for event in done)
    assert h.platform.submitted == 0
    assert h.saved_jobs() == []
    assert h.store.uploads == {}
    with pytest.raises(RuntimeError, match="closed"):
        h.track(h.segments[:1])


@pytest.mark.parametrize("phase", ["queued", "uploading", "submitted", "running", "fetching"])
def test_cancel_works_in_every_phase(harness: Harness, phase: str) -> None:
    h = harness
    segment = h.segments[MAX_CLOUD_ITEMS] if phase == "queued" else h.segments[0]
    if phase == "queued":
        h.uploads.hold = True
        h.track(h.segments[:MAX_CLOUD_ITEMS])
        wait_for(lambda: len(h.uploads.started) == MAX_CLOUD_ITEMS)
    elif phase == "uploading":
        h.uploads.hold = True
    elif phase == "fetching":
        h.platform.gate_fetch = True
    (done,) = h.track([segment])

    if phase == "queued":
        assert h.status().spans[MAX_CLOUD_ITEMS].status == "queued"
    elif phase == "uploading":
        wait_for(lambda: h.uploads.started == [0])
    else:
        wait_for(lambda: h.platform.submitted == 1)
        if phase in ("running", "fetching"):
            h.platform.advance()
            wait_for(lambda: h.spans()[0] == ("running", "running"))
        if phase == "fetching":
            h.platform.advance()
            assert h.platform.fetching.wait(timeout=5)
    item_id = h.status().spans[h.segments.index(segment)].item_id
    assert item_id is not None

    h.service.cancel(h.match, item_id)
    h.platform.release_fetch.set()
    assert done.wait(timeout=10)
    span = h.status().spans[h.segments.index(segment)]
    assert (span.status, span.tracked) == ("cancelled", False)
    assert h.saved_jobs() == []
    if phase in ("submitted", "running"):
        assert h.platform.cancelled == ["job-1"]
        assert h.platform.state("job-1") is JobState.CANCELLED
    if phase == "uploading":
        assert h.platform.submitted == 0
    h.uploads.release.set()


def test_failed_job_errors_its_item_and_the_dispatcher_carries_on(tmp_path: Path) -> None:
    class FailsFirstBatch(_FakeVisionBackend):
        def detect_batch(self, frames_bgr: Sequence[np.ndarray]) -> list[tuple[RawDetection, ...]]:
            detections = super().detect_batch(frames_bgr)
            if self.calls == len(frames_bgr):
                raise PlayerTrackingError("Simulated GPU out-of-memory")
            return detections

    h = Harness(tmp_path, worker=FailsFirstBatch())
    done = h.track(h.segments[:2])
    h.finish_jobs(done)
    spans = h.status().spans[:2]
    # The two run at once, so either may be the one that fails.
    assert sorted(span.status for span in spans) == ["done", "error"]
    (failed,) = [span for span in spans if span.status == "error"]
    assert failed.error is not None
    assert "The cloud job failed" in failed.error
    assert "Simulated GPU out-of-memory" in failed.error
    assert not failed.tracked
    assert h.saved_jobs() == []
    h.service.close()


@pytest.mark.parametrize(
    ("deployed", "message"),
    [
        (None, "not deployed"),
        (
            WorkerVersion(
                kinds={
                    TaskKind.PLAYER_LAYER1: CURRENT_PLAYER.model_copy(
                        update={"method_version": METHOD_VERSION - 1}
                    ),
                    TaskKind.BALL: CURRENT_BALL,
                    TaskKind.BALL_EVENTS: CURRENT_EVENTS,
                }
            ),
            "out of date for player_layer1",
        ),
        (
            WorkerVersion(
                kinds={
                    TaskKind.PLAYER_LAYER1: CURRENT_PLAYER.model_copy(
                        update={"models": {DETECTOR: "other", POSE: POSE_MODEL}}
                    ),
                    TaskKind.BALL: CURRENT_BALL,
                    TaskKind.BALL_EVENTS: CURRENT_EVENTS,
                }
            ),
            "out of",
        ),
        (WorkerVersion(kinds={}), "out of date"),
    ],
)
def test_outdated_worker_blocks_submission(
    tmp_path: Path, deployed: WorkerVersion | None, message: str
) -> None:
    h = Harness(tmp_path, deployed=deployed)
    done = h.track(h.segments[:3])
    assert all(event.wait(timeout=10) for event in done)
    errors = [span.error or "" for span in h.status().spans[:3]]
    assert all(message in error and "Run `pb-tokei cloud deploy`" in error for error in errors)
    assert h.platform.submitted == 0
    assert h.uploads.started == []
    assert h.version_checks == 1  # Checked once for the batch.

    # A new batch checks again, so deploying in between is picked up.
    h.deployed = CURRENT
    h.finish_jobs(h.track(h.segments[:1]))
    assert h.version_checks == 2
    assert h.tracked(h.segments[0])
    h.service.close()


def test_results_already_cached_or_in_the_store_need_no_gpu(harness: Harness) -> None:
    h = harness
    cached, stored, uploaded = h.segments[:3]
    h.service.cache.put(h.sha, cached, b"")  # Only checked for existence.
    request = h.service.cache.request(h.sha, stored)
    payload = run_vision_task(request, h.video, backend=_FakeVisionBackend())
    h.store.put(result_key(request), payload)
    h.store.put(clip_key(h.sha, uploaded.start_frame, uploaded.end_frame), h.video.read_bytes())

    done = h.service.enqueue(h.match, h.video, None, [cached, stored], device="cpu", backend=CLOUD)
    assert all(event.wait(timeout=10) for event in done)
    assert [span.status for span in h.status().spans[:2]] == ["done", "done"]
    assert h.tracked(stored)
    assert h.platform.submitted == 0
    assert h.version_checks == 0

    # A clip already in the store goes straight to submitted.
    h.finish_jobs(h.track([uploaded]))
    assert h.uploads.started == []
    assert h.platform.submitted == 1
    assert h.tracked(uploaded)


def test_cloud_setup_errors_end_the_item_with_the_reason(tmp_path: Path) -> None:
    h = Harness(tmp_path)

    def not_set_up() -> CloudServices:
        raise CloudSetupError("Set up Cloud storage in Settings first.")

    service = PlayerTrackingService(
        h.cache_dir, h.motion, cloud_factory=not_set_up, poll_seconds=0.005
    )
    (done,) = service.enqueue(h.match, h.video, h.sha, h.segments[:1], device="cpu", backend=CLOUD)
    assert done.wait(timeout=10)
    span = service.status(h.match, h.video, h.sha, h.segments, set(h.segments)).spans[0]
    assert (span.status, span.error) == ("error", "Set up Cloud storage in Settings first.")
    service.close()
    h.service.close()


def test_saved_jobs_file_lives_in_the_cache_folder_and_survives_bad_contents(
    tmp_path: Path,
) -> None:
    (tmp_path / JOBS_FILE).write_text("not json")
    log = CloudJobLog(tmp_path)
    assert log.load() == []


def test_http_api_queues_on_the_chosen_backend(tmp_path: Path) -> None:
    db, match_id, _roster, video = _setup_api_match(tmp_path)
    store = FakeObjectStore()
    platform = GatedPlatform(store, _FakeVisionBackend())
    uploads = Uploads()
    uploads.hold = True
    services = CloudServices(store, platform, worker_version, uploads)
    blocking = _BlockingVisionBackend()
    static = tmp_path / "static"
    static.mkdir()
    app = create_app(
        db,
        static_dir=static,
        player_backend_factory=lambda _pref: blocking,
        cloud_factory=lambda: services,
    )
    url = f"/api/matches/{match_id}/player-tracking"
    first = {"start_frame": 0, "end_frame": 16, "camera_view": "main"}
    second = {"start_frame": 20, "end_frame": 36, "camera_view": "main"}
    try:
        with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
            local = client.post(f"{url}/track", json={"segments": [first]}).json()
            assert local["queue"][0]["backend"] == "local"
            assert local["queue"][0]["phase"] is None
            assert blocking.started.wait(timeout=5)

            cloud = client.post(f"{url}/track", json={"segments": [second], "backend": "cloud"})
            assert cloud.status_code == 200
            wait_for(lambda: uploads.started == [20])
            status = client.get(url).json()
            assert [
                (item["backend"], item["status"], item["phase"]) for item in status["queue"]
            ] == [
                ("local", "running", None),
                ("cloud", "running", "uploading"),
            ]
            assert [(span["backend"], span["phase"]) for span in status["spans"]] == [
                ("local", None),
                ("cloud", "uploading"),
            ]
            assert status["status"] == "tracking"
            assert status["device"] == "cpu"
            assert client.post(f"{url}/track", json={"backend": "gpu"}).status_code == 422

            cloud_id = status["queue"][1]["id"]
            cancelled = client.post(f"{url}/{cloud_id}/cancel").json()
            # The held upload sees the cancel within a few milliseconds.
            span = cancelled["spans"][1]
            assert span["cancelling"] or span["status"] == "cancelled"
            wait_for(lambda: client.get(url).json()["spans"][1]["status"] == "cancelled")
    finally:
        blocking.release.set()
        uploads.release.set()
    assert platform.submitted == 0
    assert video.is_file()


def test_a_job_saved_by_an_older_app_is_not_resubmitted(tmp_path: Path) -> None:
    h = Harness(tmp_path)
    segment = h.segments[0]
    request = h.service.cache.request(h.sha, segment)
    CloudJobLog(h.cache_dir).add(
        SavedCloudJob(
            job_id="old-job",
            result_key="results/player_layer1/old-key",
            match_id=h.match,
            video_path=h.video,
            video_sha256=h.sha,
            start_frame=segment.start_frame,
            end_frame=segment.end_frame,
            camera_view=segment.camera_view,
            request=request.to_json(),
        )
    )
    h.service.close()
    h.service = h.new_service()
    wait_for(lambda: h.spans()[0][0] == "error")
    assert "older version of pb-tokei" in (h.status().spans[0].error or "")
    assert h.platform.submitted == 0
    assert h.saved_jobs() == []
    h.service.close()


def test_a_job_saved_before_task_kinds_still_resumes(tmp_path: Path) -> None:
    h = Harness(tmp_path)
    segment = h.segments[0]
    request = h.service.cache.request(h.sha, segment)
    video_key = clip_key(h.sha, segment.start_frame, segment.end_frame)
    h.store.put(video_key, h.video.read_bytes())
    job_id = h.platform.submit(request, video_key)
    # The jobs file as an app from before ball tracking wrote it: no `task_kind`.
    old_job = {
        "job_id": job_id,
        "result_key": result_key(request),
        "match_id": str(h.match),
        "video_path": str(h.video),
        "video_sha256": h.sha,
        "start_frame": segment.start_frame,
        "end_frame": segment.end_frame,
        "camera_view": segment.camera_view.value,
        "request": request.to_json(),
        "cancelling": False,
    }
    h.cache_dir.mkdir(parents=True, exist_ok=True)
    (h.cache_dir / JOBS_FILE).write_text(json.dumps({"jobs": [old_job]}))

    h.service.close()
    h.service = h.new_service()

    def advanced_and_tracked() -> bool:
        h.platform.advance()
        return h.tracked(segment)

    wait_for(advanced_and_tracked)
    assert h.platform.submitted == 1
    wait_for(lambda: h.saved_jobs() == [])
    h.service.close()


# --- Ball items --------------------------------------------------------------------------------

BALL = TaskKind.BALL


def test_ball_and_player_items_for_one_segment_queue_and_cancel_independently(
    harness: Harness,
) -> None:
    h = harness
    segment = h.segments[0]
    h.uploads.hold = True
    player = h.track([segment])
    ball_done = h.track([segment], task_kind=BALL)
    assert h.track([segment], task_kind=BALL) == ball_done  # A duplicate reuses its ticket.

    queue = h.status().queue
    assert sorted(item.task_kind.value for item in queue) == ["ball", "player_layer1"]
    assert sorted(job.label for job in h.service.active_jobs()) == [
        "Ball tracking on cloud (0-9)",
        "Player tracking on cloud (0-9)",
    ]
    ball_item = next(item for item in queue if item.task_kind is BALL)
    h.service.cancel(h.match, ball_item.id)
    assert ball_done[0].wait(timeout=10)
    assert [item.task_kind for item in h.status().queue] == [TaskKind.PLAYER_LAYER1]

    h.uploads.release.set()
    h.finish_jobs(player)
    assert h.tracked(segment)
    assert not h.service.ball_cache.has(h.sha, segment)

    # Tracked again, the ball item runs on the fake cloud end to end.
    h.finish_jobs(h.track([segment], task_kind=BALL))
    assert h.service.ball_cache.has(h.sha, segment)
    status = h.status()
    assert [span.status for span in status.ball_spans] == ["done"] + ["pending"] * (
        len(h.segments) - 1
    )
    request = h.service.ball_cache.request(h.sha, segment)
    stored = ball.decode_payload(request, h.store.get(result_key(request)))
    assert len(stored.points) == segment.end_frame - segment.start_frame + 1
    assert h.saved_jobs() == []


def test_a_play_segment_edit_cancels_both_kinds_of_item(harness: Harness) -> None:
    h = harness
    h.uploads.hold = True
    done = h.track(h.segments[:1]) + h.track(h.segments[:1], task_kind=BALL)

    h.service.discard_changed_segments(h.match, h.segments[1:])

    assert all(event.wait(timeout=10) for event in done)
    assert h.status().queue == []
    assert h.platform.submitted == 0


def test_an_events_item_without_its_tracking_fails_before_anything_is_uploaded(
    harness: Harness,
) -> None:
    h = harness
    (done,) = h.track(h.segments[:1], task_kind=TaskKind.BALL_EVENTS)

    assert done.wait(timeout=10)
    span = h.status().ball_event_spans[0]
    assert (span.status, span.ready) == ("error", False)
    assert "Track the ball and the Players" in (span.error or "")
    assert h.platform.submitted == 0
    assert h.uploads.started == []
    assert h.store.objects == {}


def test_a_local_ball_item_runs_on_the_ball_backend_only(harness: Harness) -> None:
    h = harness
    done = h.track(h.segments[:1], ComputeBackend.LOCAL, task_kind=BALL)

    assert all(event.wait(timeout=10) for event in done)
    assert h.service.ball_cache.has(h.sha, h.segments[0])
    assert not h.tracked(h.segments[0])
    assert h.local_ball.windows == 4  # 10 frames: windows at 0, 3 and 6, then frames 7-9.
    assert h.local_backend.calls == 0


class _FailingBall(_FakeBall):
    def detect_windows(self, windows: Sequence[Sequence[np.ndarray]]) -> list[list[Candidates]]:
        raise RuntimeError("Ball weights sha256 mismatch")


class _BlockingBall(_FakeBall):
    """Holds its second batch of windows until released."""

    def __init__(self) -> None:
        super().__init__()
        self.blocked = threading.Event()
        self.release = threading.Event()

    def detect_windows(self, windows: Sequence[Sequence[np.ndarray]]) -> list[list[Candidates]]:
        if self.windows:
            self.blocked.set()
            assert self.release.wait(timeout=10)
        return super().detect_windows(windows)


class _GatedBall(_FakeBall):
    """Holds every batch of windows until released."""

    def __init__(self) -> None:
        super().__init__()
        self.started = threading.Event()
        self.release = threading.Event()

    def detect_windows(self, windows: Sequence[Sequence[np.ndarray]]) -> list[list[Candidates]]:
        self.started.set()
        assert self.release.wait(timeout=10)
        return super().detect_windows(windows)


def test_ball_spans_report_each_play_segments_own_status(harness: Harness) -> None:
    h = harness
    sideline = PlaySegment(91, 99, CameraView.SIDELINE)
    h.segments = [*h.segments[:4], sideline]
    failed, done, running, queued = h.segments[:4]
    h.local_ball = _FailingBall()
    assert all(e.wait(timeout=10) for e in h.track([failed], ComputeBackend.LOCAL, task_kind=BALL))
    h.local_ball = _FakeBall()
    assert all(
        e.wait(timeout=10) for e in h.track([done, sideline], ComputeBackend.LOCAL, task_kind=BALL)
    )
    gated = _GatedBall()
    h.local_ball = gated
    events = h.track([running, queued], ComputeBackend.LOCAL, task_kind=BALL)
    try:
        assert gated.started.wait(timeout=10)
        status = h.status()
        assert [(s.start_frame, s.camera_view, s.status, s.error) for s in status.ball_spans] == [
            (failed.start_frame, CameraView.MAIN, "error", "Ball weights sha256 mismatch"),
            (done.start_frame, CameraView.MAIN, "done", None),
            (running.start_frame, CameraView.MAIN, "running", None),
            (queued.start_frame, CameraView.MAIN, "queued", None),
            (sideline.start_frame, CameraView.SIDELINE, "done", None),
        ]
        assert [s.item_id for s in status.ball_spans[2:4]] == [item.id for item in status.queue]
        assert status.status == "tracking"
        assert [s.status for s in status.spans] == ["pending"] * 5  # No player items.
    finally:
        gated.release.set()
    assert all(event.wait(timeout=10) for event in events)
    assert [s.status for s in h.status().ball_spans] == ["error", "done", "done", "done", "done"]


def test_cloud_ball_tracking_runs_on_sideline_view_play_segments(tmp_path: Path) -> None:
    db, match_id, _roster, _video = _setup_api_match(tmp_path)
    sideline = PlaySegment(20, 36, CameraView.SIDELINE)
    main_seg = PlaySegment(0, 16, CameraView.MAIN)
    from pb_tokei.rally_log import RallyLog

    with RallyLog.open(db) as log:
        log.replace_calibrations(match_id, CameraView.MAIN, ())
        log.replace_play_segments(match_id, (main_seg, sideline))

    class _MovingBall(_FakeBall):
        def detect_windows(self, windows: Sequence[Sequence[np.ndarray]]) -> list[list[Candidates]]:
            out: list[list[Candidates]] = []
            for idx, window in enumerate(windows):
                base = (self.windows + idx) * 3
                out.append(
                    [(BallPoint(0.10 + 0.03 * (base + j), 0.5, 0.9),) for j in range(len(window))]
                )
            self.windows += len(windows)
            return out

    store = FakeObjectStore()
    platform = GatedPlatform(store, _FakeVisionBackend(), ball_backend=_MovingBall())
    uploads = Uploads()
    services = CloudServices(store, platform, worker_version, uploads)
    static = tmp_path / "static"
    static.mkdir()
    app = create_app(
        db,
        static_dir=static,
        player_backend_factory=lambda _pref: _FakeVisionBackend(),
        cloud_factory=lambda: services,
    )
    url = f"/api/matches/{match_id}/player-tracking"
    sideline_body = {"start_frame": 20, "end_frame": 36, "camera_view": "sideline"}

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        est = client.post(
            f"{url}/cloud-estimate", json={"task_kind": "ball", "segments": [sideline_body]}
        )
        assert est.status_code == 200
        assert (est.json()["segment_count"], est.json()["frames"]) == (1, 17)

        queued = client.post(
            f"{url}/track",
            json={"task_kind": "ball", "backend": "cloud", "segments": [sideline_body]},
        )
        assert queued.status_code == 200
        wait_for(lambda: platform.submitted == 1)
        platform.advance()
        platform.advance()
        wait_for(lambda: client.get(url).json()["ball_spans"][1]["status"] == "done")

        status = client.get(url).json()
        assert [
            (s["start_frame"], s["camera_view"], s["status"]) for s in status["ball_spans"]
        ] == [(0, "main", "pending"), (20, "sideline", "done")]

        frames = client.get(
            f"/api/matches/{match_id}/ball-tracking/frames",
            params={"start_frame": 20, "end_frame": 36},
        )
        assert frames.status_code == 200
        solved_frames = frames.json()["frames"]
        assert [f["frame"] for f in solved_frames] == list(range(20, 37))
        assert all(
            f["track_id"] == 1 and f["court_x"] is None and f["court_y"] is None
            for f in solved_frames
        )


def test_a_failed_ball_item_reports_its_error_apart_from_player_errors(harness: Harness) -> None:
    h = harness
    h.local_ball = _FailingBall()
    done = h.track(h.segments[:1], ComputeBackend.LOCAL, task_kind=BALL)

    assert all(event.wait(timeout=10) for event in done)
    status = h.status()
    failed = status.ball_spans[0]
    assert (failed.status, failed.error) == ("error", "Ball weights sha256 mismatch")
    assert status.error is None
    assert status.spans[0].error is None
    assert status.queue == []

    # Once the segment has ball points, the old failure is no longer reported.
    h.local_ball = _FakeBall()
    assert all(
        e.wait(timeout=10) for e in h.track(h.segments[:1], ComputeBackend.LOCAL, task_kind=BALL)
    )
    tracked = h.status().ball_spans[0]
    assert (tracked.status, tracked.error) == ("done", None)


def test_a_running_local_ball_item_drives_progress_and_device(harness: Harness) -> None:
    h = harness
    ball_backend = _BlockingBall()
    ball_backend.device = DeviceKind.MPS
    h.local_ball = ball_backend
    # 30 frames: a batch of 8 windows, then one of 2, which blocks.
    segment = PlaySegment(0, 29, CameraView.MAIN)
    done = h.track([segment], ComputeBackend.LOCAL, task_kind=BALL)
    try:
        assert ball_backend.blocked.wait(timeout=10)
        status = h.status()
        assert status.status == "tracking"
        assert (status.progress, status.device) == (80.0, DeviceKind.MPS)
    finally:
        ball_backend.release.set()
    assert all(event.wait(timeout=10) for event in done)


def test_cloud_estimate_and_refusal_cover_ball_items(harness: Harness) -> None:
    h = harness
    estimate = h.service.estimate_cloud_batch(h.match, h.video, h.sha, h.segments[:3], BALL)
    assert estimate.task_kind is BALL
    assert estimate.frames == 30  # Every frame of three 10-frame Play Segments.
    assert estimate.gpu_seconds_per_frame == FIXED_GPU_SECONDS_PER_FRAME[BALL]

    log = CloudRunLog()
    for _ in range(MIN_RUNS_FOR_MEDIAN):
        log.record(
            CloudRunRecord(
                task_kind=BALL,
                device=DEFAULT_GPU,
                frames=1,
                gpu_seconds=100.0,
                models=dict(h.service.ball_cache.models),
                method_version=h.service.ball_cache.method_version,
            )
        )
    save_cloud_guardrails(CloudGuardrails(max_batch_cost_usd=0.5))
    player = h.service.estimate_cloud_batch(h.match, h.video, h.sha, h.segments[:3])
    assert not player.refused  # Ball runs never feed the Player Tracking estimate.

    with pytest.raises(CloudBatchRefusedError):
        h.track(h.segments[:3], task_kind=BALL)
    assert h.status().queue == []


# --- Failure paths found in review ---------------------------------------------------------


def test_a_failed_write_while_finishing_never_keeps_a_cloud_slot(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    h = Harness(tmp_path, segments=6)

    def disk_full(*_args: object, **_kwargs: object) -> None:
        raise OSError("No space left on device")

    monkeypatch.setattr(PlayerTrackingCache, "put", disk_full)
    monkeypatch.setattr(CloudJobLog, "remove", disk_full)
    done = h.track(h.segments)
    h.finish_jobs(done)  # More items than slots: a stuck slot would hang here.
    spans = h.status().spans
    assert [span.status for span in spans] == ["error"] * 6
    assert all("No space left on device" in (span.error or "") for span in spans)
    assert h.status().queue == []
    h.service.close()


def test_saved_job_removal_failure_still_finishes_the_item(
    harness: Harness, monkeypatch: pytest.MonkeyPatch
) -> None:
    h = harness

    def read_only(*_args: object, **_kwargs: object) -> None:
        raise OSError("Read-only file system")

    monkeypatch.setattr(CloudJobLog, "remove", read_only)
    h.finish_jobs(h.track(h.segments[:1]))
    assert h.spans()[0] == ("done", None)
    assert h.tracked(h.segments[0])
    # The next server finds the result cached and drops the job then.
    monkeypatch.undo()
    assert h.saved_jobs() == ["job-1"]
    h.service.close()
    h.service = h.new_service()
    wait_for(lambda: h.saved_jobs() == [])
    assert h.platform.submitted == 1


def test_an_unconfirmed_cancel_keeps_the_job_and_cancels_it_after_a_restart(
    tmp_path: Path,
) -> None:
    h = Harness(tmp_path)
    (done,) = h.track(h.segments[:1])
    wait_for(lambda: h.platform.submitted == 1)
    h.platform.advance()
    h.platform.cancel_error = ConnectionError("Modal unreachable")
    item_id = h.status().spans[0].item_id
    assert item_id is not None
    h.service.cancel(h.match, item_id)
    assert done.wait(timeout=10)

    span = h.status().spans[0]
    assert span.status == "error"
    assert "Could not cancel the cloud job (Modal unreachable)" in (span.error or "")
    (saved,) = CloudJobLog(h.cache_dir).load()
    assert (saved.job_id, saved.cancelling) == ("job-1", True)
    assert h.platform.state("job-1") is JobState.RUNNING

    # Tracking it again submits a new job rather than taking over the one being cancelled.
    h.platform.cancel_error = None
    retried = h.track(h.segments[:1])
    wait_for(lambda: h.platform.submitted == 2)
    retried_id = h.status().spans[0].item_id
    assert retried_id is not None
    h.service.cancel(h.match, retried_id)
    assert retried[0].wait(timeout=10)

    # The next server cancels the saved job instead of polling it.
    h.service.close()
    h.service = h.new_service()
    # The job is dropped just before the item settles, so wait for the item.
    wait_for(lambda: h.status().spans[0].status == "cancelled")
    assert h.saved_jobs() == []
    assert h.platform.state("job-1") is JobState.CANCELLED
    assert not h.tracked(h.segments[0])
    h.service.close()


def test_nothing_is_submitted_when_the_job_cannot_be_saved_first(
    harness: Harness, monkeypatch: pytest.MonkeyPatch
) -> None:
    h = harness

    def read_only(*_args: object, **_kwargs: object) -> None:
        raise OSError("Read-only file system")

    monkeypatch.setattr(CloudJobLog, "add", read_only)
    (done,) = h.track(h.segments[:1])
    assert done.wait(timeout=10)
    span = h.status().spans[0]
    assert (span.status, span.error) == ("error", "Read-only file system")
    assert h.platform.submitted == 0


def test_a_job_id_that_cannot_be_saved_at_first_is_saved_while_polling(
    harness: Harness, monkeypatch: pytest.MonkeyPatch
) -> None:
    h = harness
    add = CloudJobLog.add
    failures = iter([OSError("No space left on device")] * 2)

    def full_for_a_while(log: CloudJobLog, job: SavedCloudJob) -> None:
        if job.job_id and (failure := next(failures, None)) is not None:
            raise failure
        add(log, job)

    monkeypatch.setattr(CloudJobLog, "add", full_for_a_while)
    done = h.track(h.segments[:1])
    wait_for(lambda: h.saved_jobs() == ["job-1"])
    h.finish_jobs(done)
    assert h.spans()[0] == ("done", None)
    assert h.platform.submitted == 1
    assert h.saved_jobs() == []


def test_a_cancel_reaches_the_platform_even_when_it_cannot_be_saved(
    harness: Harness, monkeypatch: pytest.MonkeyPatch
) -> None:
    h = harness

    def disk_full(*_args: object, **_kwargs: object) -> None:
        raise OSError("No space left on device")

    (done,) = h.track(h.segments[:1])
    wait_for(lambda: h.saved_jobs() == ["job-1"])
    monkeypatch.setattr(CloudJobLog, "add", disk_full)
    item_id = h.status().spans[0].item_id
    assert item_id is not None
    h.service.cancel(h.match, item_id)
    assert done.wait(timeout=10)
    assert h.spans()[0] == ("cancelled", None)
    assert h.platform.cancelled == ["job-1"]


# --- Submissions the platform does not confirm ---------------------------------------------------


def _lose_replies(h: Harness, monkeypatch: pytest.MonkeyPatch, *, started: bool = True) -> None:
    """The platform starts each job, or not, and its reply never arrives."""

    def submit(request: VisionTaskRequest, video_key: str) -> str:
        if started:
            GatedPlatform.submit(h.platform, request, video_key)
        raise ConnectionError("reply lost")

    monkeypatch.setattr(h.platform, "submit", submit)


def _let_time_pass(h: Harness) -> None:
    """Makes the saved unconfirmed jobs too old to still store a result."""
    path = h.cache_dir / JOBS_FILE
    saved = json.loads(path.read_text())
    for job in saved["unconfirmed"]:
        job["submitted_at"] -= UNCONFIRMED_SECONDS + 1
    path.write_text(json.dumps(saved))


def test_a_job_whose_reply_was_lost_is_found_by_its_result_and_never_paid_for_twice(
    harness: Harness, monkeypatch: pytest.MonkeyPatch
) -> None:
    h = harness
    with monkeypatch.context() as offline:
        _lose_replies(h, offline)
        (done,) = h.track(h.segments[:1])
        assert done.wait(timeout=10)
    span = h.status().spans[0]
    assert span.status == "error"
    assert "did not confirm that the cloud job started (reply lost)" in (span.error or "")
    assert h.saved_jobs() == [""]

    (done,) = h.track(h.segments[:1])
    wait_for(lambda: h.spans()[0] == ("running", "submitted"))
    h.finish_jobs([done])
    assert h.spans()[0] == ("done", None)
    assert h.tracked(h.segments[0])
    assert h.platform.submitted == 1
    assert h.saved_jobs() == []


@pytest.mark.parametrize("started", [True, False])
def test_the_next_server_settles_a_job_submitted_just_before_a_crash(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, started: bool
) -> None:
    h = Harness(tmp_path)
    with monkeypatch.context() as crash:
        _lose_replies(h, crash, started=started)
        (done,) = h.track(h.segments[:1])
        assert done.wait(timeout=10)
    h.service.close()
    if not started:
        _let_time_pass(h)

    h.service = h.new_service()
    try:
        (done,) = h.track(h.segments[:1])
        h.finish_jobs([done])
        if started:
            assert h.spans()[0] == ("done", None)
        else:
            error = h.status().spans[0].error
            assert error == "The cloud job failed: The GPU platform never started it."
            assert h.saved_jobs() == []
            h.finish_jobs(h.track(h.segments[:1]))
        assert h.tracked(h.segments[0])
        assert h.platform.submitted == 1
        assert h.saved_jobs() == []
    finally:
        h.service.close()


def test_a_job_that_may_still_run_is_never_submitted_again(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    h = Harness(tmp_path)
    with monkeypatch.context() as crash:
        _lose_replies(h, crash)
        (done,) = h.track(h.segments[:1])
        assert done.wait(timeout=10)
    h.service.close()

    for _restart in range(2):
        h.service = h.new_service()
        (done,) = h.track(h.segments[:1])
        wait_for(lambda: h.spans()[0] == ("running", "submitted"))
        assert not done.wait(timeout=0.1)  # Several polls find no result.
        h.service.close()
        assert (h.platform.submitted, h.saved_jobs()) == (1, [""])


def test_tracking_again_replaces_a_job_that_never_started(
    harness: Harness, monkeypatch: pytest.MonkeyPatch
) -> None:
    h = harness
    with monkeypatch.context() as offline:
        _lose_replies(h, offline, started=False)
        (done,) = h.track(h.segments[:1])
        assert done.wait(timeout=10)
    _let_time_pass(h)
    h.finish_jobs(h.track(h.segments[:1]))
    assert h.spans()[0] == ("done", None)
    assert h.platform.submitted == 1
    assert h.saved_jobs() == []


def test_cancelling_an_unconfirmed_job_says_it_may_still_run(
    harness: Harness, monkeypatch: pytest.MonkeyPatch
) -> None:
    h = harness
    with monkeypatch.context() as offline:
        _lose_replies(h, offline)
        (done,) = h.track(h.segments[:1])
        assert done.wait(timeout=10)
    (done,) = h.track(h.segments[:1])
    wait_for(lambda: h.spans()[0] == ("running", "submitted"))
    item_id = h.status().spans[0].item_id
    assert item_id is not None
    h.service.cancel(h.match, item_id)
    assert done.wait(timeout=10)
    span = h.status().spans[0]
    assert span.status == "error"
    assert "If it did start, it runs to its end" in (span.error or "")
    assert h.saved_jobs() == []

    # The operator can now choose to pay for another.
    h.track(h.segments[:1])
    wait_for(lambda: h.platform.submitted == 2)


def test_a_refused_job_errors_and_can_be_submitted_again(
    harness: Harness, monkeypatch: pytest.MonkeyPatch
) -> None:
    h = harness

    def refuse(_request: VisionTaskRequest, _video_key: str) -> str:
        raise JobRefusedError("AuthError: Token missing")

    with monkeypatch.context() as refused:
        refused.setattr(h.platform, "submit", refuse)
        (done,) = h.track(h.segments[:1])
        assert done.wait(timeout=10)
    span = h.status().spans[0]
    assert (span.status, span.error) == ("error", "AuthError: Token missing")
    assert h.saved_jobs() == []
    h.finish_jobs(h.track(h.segments[:1]))
    assert h.spans()[0] == ("done", None)


# --- The saved jobs file across app versions -----------------------------------------------------


def test_an_older_app_can_read_every_job_that_has_an_id(
    harness: Harness, monkeypatch: pytest.MonkeyPatch
) -> None:
    """It requires an ID of every entry in `jobs`, and ignores keys it does not know."""
    h = harness
    h.track(h.segments[:1])
    wait_for(lambda: h.saved_jobs() == ["job-1"])
    _lose_replies(h, monkeypatch)
    (done,) = h.track(h.segments[1:2])
    assert done.wait(timeout=10)
    saved = json.loads((h.cache_dir / JOBS_FILE).read_text())
    assert [job["job_id"] for job in saved["jobs"]] == ["job-1"]
    assert [job["start_frame"] for job in saved["unconfirmed"]] == [h.segments[1].start_frame]


def test_a_job_resumes_when_tokeiflow_cannot_read_its_record(tmp_path: Path) -> None:
    h = Harness(tmp_path)
    h.track(h.segments[:1])
    wait_for(lambda: h.saved_jobs() == ["job-1"])
    h.service.close()
    path = h.cache_dir / JOBS_FILE
    saved = json.loads(path.read_text())
    saved["jobs"][0]["record"] = {"phase": "Active", "submission": "from another version"}
    path.write_text(json.dumps(saved))

    h.service = h.new_service()
    try:
        h.finish_jobs(h.track(h.segments[:1]))
        assert h.spans()[0] == ("done", None)
        assert h.platform.submitted == 1
        assert h.saved_jobs() == []
    finally:
        h.service.close()


def test_tracking_again_while_a_cancel_is_in_flight_submits_a_new_job(harness: Harness) -> None:
    h = harness
    segment = h.segments[0]
    (first,) = h.track([segment])
    wait_for(lambda: h.saved_jobs() == ["job-1"])
    h.platform.gate_cancel = True
    first_id = h.status().spans[0].item_id
    assert first_id is not None
    h.service.cancel(h.match, first_id)
    assert h.platform.cancelling.wait(timeout=5)

    # The first item still holds job-1 while its cancel is in flight.
    (second,) = h.track([segment])
    wait_for(lambda: h.platform.submitted == 2)
    h.platform.release_cancel.set()
    assert first.wait(timeout=10)
    h.finish_jobs([second])
    assert h.spans()[0] == ("done", None)
    assert h.platform.state("job-1") is JobState.CANCELLED
    assert h.saved_jobs() == []


@pytest.mark.parametrize(
    ("bursts", "status"),
    [
        ([MAX_POLL_FAILURES - 1], "done"),
        ([MAX_POLL_FAILURES - 1, MAX_POLL_FAILURES - 1], "done"),
        ([MAX_POLL_FAILURES], "error"),
    ],
)
def test_polling_gives_up_only_after_enough_failures_in_a_row(
    harness: Harness, bursts: list[int], status: str
) -> None:
    h = harness
    (done,) = h.track(h.segments[:1])
    wait_for(lambda: h.platform.submitted == 1)
    for failures in bursts:
        h.platform.failing_polls = failures
        wait_for(lambda: h.platform.failing_polls == 0 or done.is_set())
        if failures < MAX_POLL_FAILURES:
            h.platform.advance()
            wait_for(lambda: h.spans()[0] == ("running", "running") or done.is_set())
    h.finish_jobs([done])
    assert h.spans()[0][0] == status
    assert h.saved_jobs() == ([] if status == "done" else ["job-1"])


def test_a_job_cancelled_on_the_platform_errors_and_is_forgotten(harness: Harness) -> None:
    h = harness
    (done,) = h.track(h.segments[:1])
    wait_for(lambda: h.platform.submitted == 1)
    FakeComputePlatform.cancel(h.platform, "job-1")
    assert done.wait(timeout=10)
    span = h.status().spans[0]
    assert (span.status, span.error) == (
        "error",
        "The cloud job was cancelled on the GPU platform.",
    )
    assert h.saved_jobs() == []
    assert not span.tracked


@pytest.mark.parametrize("where", ["fetched", "stored"])
@pytest.mark.parametrize(
    ("task_kind", "contents", "message"),
    [
        (TaskKind.PLAYER_LAYER1, "garbage", "Not a player_layer1 payload"),
        (BALL, "garbage", "Not a ball payload"),
        (BALL, "player payload", "Not a ball payload"),
    ],
)
def test_an_invalid_payload_errors_and_is_not_cached(
    harness: Harness, where: str, task_kind: TaskKind, contents: str, message: str
) -> None:
    h = harness
    segment = h.segments[0]
    cache = h.service.ball_cache if task_kind is BALL else h.service.cache
    request = cache.request(h.sha, segment)
    payload = (
        b"not a payload"
        if contents == "garbage"
        else run_vision_task(
            h.service.cache.request(h.sha, segment), h.video, backend=_FakeVisionBackend()
        )
    )
    if where == "fetched":
        h.platform.fetched_payload = payload
    else:
        # A result already in the store is read without a GPU call.
        h.store.put(result_key(request), payload)
    h.finish_jobs(h.track([segment], task_kind=task_kind))
    status = h.status()
    span = status.spans[0]
    if task_kind is BALL:
        assert span.status == "pending"
        assert status.ball_spans[0].status == "error"
        error = status.ball_spans[0].error
    else:
        assert span.status == "error"
        error = span.error
    assert message in (error or "")
    assert not cache.has(h.sha, segment)
    assert list(cache.cache_dir.glob("*.npz")) == []
    assert h.saved_jobs() == []
    assert h.platform.submitted == (1 if where == "fetched" else 0)


def test_a_clip_already_in_the_store_maps_its_frames_from_the_keyframe(harness: Harness) -> None:
    h = harness
    segment = h.segments[3]  # Frames 45-54: the clip starts on the keyframe at frame 30.
    h.store.put(clip_key(h.sha, segment.start_frame, segment.end_frame), h.video.read_bytes())
    h.finish_jobs(h.track([segment]))
    (request,) = h.platform.requests
    assert (request.frame_offset, request.start_frame) == (30, 45)
    assert h.uploads.started == []
    assert h.tracked(segment)


def test_default_cloud_services_say_what_to_set_up(monkeypatch: pytest.MonkeyPatch) -> None:
    from pb_tokei.cloud import modal_client, r2

    def no_storage() -> object:
        raise r2.R2ConfigError("PB_TOKEI_R2_ACCOUNT_ID is not set.")

    monkeypatch.setattr(r2, "load_r2_config", no_storage)
    with pytest.raises(CloudSetupError, match="Set up Cloud storage in Settings first"):
        default_cloud_services()

    monkeypatch.setattr(r2, "load_r2_config", lambda: ("saved", STORAGE))
    monkeypatch.setattr(modal_client, "modal_profile", lambda: None)
    with pytest.raises(CloudSetupError, match="No Modal token"):
        default_cloud_services()

    monkeypatch.setattr(modal_client, "modal_profile", lambda: "team")
    services = default_cloud_services()
    assert isinstance(services.platform, modal_client.ModalComputePlatform)

    def unreachable() -> object:
        raise modal_client.ModalError("ConnectionError: offline")

    monkeypatch.setattr(modal_client, "deployed_version", unreachable)
    with pytest.raises(CloudSetupError, match="Could not check the cloud worker"):
        services.deployed_version()


def test_real_cloud_runs_record_gpu_seconds_and_switch_estimate_to_median(tmp_path: Path) -> None:
    h = Harness(tmp_path, segments=6)
    try:
        expected_frames = len(sample_frames_for_segment(0, 9, h.service.cache.stride))
        assert expected_frames == 4
        h.platform.job_duration = 1.6

        before = h.service.estimate_cloud_batch(h.match, h.video, h.sha, h.segments[5:])
        assert before.basis is EstimateBasis.FIXED
        assert before.sample_count == 0

        h.finish_jobs(h.track(h.segments[:MIN_RUNS_FOR_MEDIAN]))
        recorded = CloudRunLog().load()
        assert len(recorded) == MIN_RUNS_FOR_MEDIAN
        assert all(
            r.frames == expected_frames
            and r.gpu_seconds == pytest.approx(1.6)
            and r.device == DEFAULT_GPU
            and r.models == {DETECTOR: DETECTOR_MODEL, POSE: POSE_MODEL}
            and r.method_version == METHOD_VERSION
            for r in recorded
        )

        after = h.service.estimate_cloud_batch(h.match, h.video, h.sha, h.segments[5:])
        assert after.basis is EstimateBasis.MEDIAN
        assert after.sample_count == MIN_RUNS_FOR_MEDIAN
        assert after.gpu_seconds_per_frame == pytest.approx(1.6 / expected_frames)
    finally:
        h.service.close()


def test_cache_hits_cancelled_and_failed_cloud_items_do_not_record_runs(tmp_path: Path) -> None:
    h = Harness(tmp_path, segments=4)
    try:
        h.platform.job_duration = 2.0
        r2_cached, cancelled_fetch, invalid_payload = h.segments[:3]

        req = h.service.cache.request(h.sha, r2_cached)
        payload = run_vision_task(req, h.video, backend=_FakeVisionBackend())
        h.store.put(result_key(req), payload)
        assert all(e.wait(timeout=10) for e in h.track([r2_cached]))
        assert h.tracked(r2_cached)
        assert CloudRunLog().load() == []

        h.platform.gate_fetch = True
        (cancel_done,) = h.track([cancelled_fetch])
        wait_for(lambda: h.platform.submitted == 1)
        h.platform.advance()
        h.platform.advance()
        assert h.platform.fetching.wait(timeout=5)
        item_id = h.status().spans[1].item_id
        assert item_id is not None
        h.service.cancel(h.match, item_id)
        h.platform.release_fetch.set()
        assert cancel_done.wait(timeout=10)
        assert h.status().spans[1].status == "cancelled"
        assert CloudRunLog().load() == []

        h.platform.gate_fetch = False
        h.platform.fetched_payload = b"not a payload"
        h.finish_jobs(h.track([invalid_payload]))
        assert h.status().spans[2].status == "error"
        assert CloudRunLog().load() == []
    finally:
        h.service.close()


def test_http_cloud_estimate_and_server_side_refusal_without_override(tmp_path: Path) -> None:
    db, match_id, _roster, _video = _setup_api_match(tmp_path)
    store = FakeObjectStore()
    platform = GatedPlatform(store, _FakeVisionBackend())
    uploads = Uploads()
    uploads.hold = True
    services = CloudServices(store, platform, worker_version, uploads)
    blocking = _BlockingVisionBackend()
    static = tmp_path / "static"
    static.mkdir()
    app = create_app(
        db,
        static_dir=static,
        player_backend_factory=lambda _pref: blocking,
        cloud_factory=lambda: services,
    )
    url = f"/api/matches/{match_id}/player-tracking"
    first = {"start_frame": 0, "end_frame": 16, "camera_view": "main"}
    second = {"start_frame": 20, "end_frame": 36, "camera_view": "main"}

    expected = worker_version().kinds[TaskKind.PLAYER_LAYER1]
    log = CloudRunLog()
    for _ in range(MIN_RUNS_FOR_MEDIAN):
        log.record(
            CloudRunRecord(
                task_kind=TaskKind.PLAYER_LAYER1,
                device=DEFAULT_GPU,
                frames=5,
                gpu_seconds=50.0,
                models=dict(expected.models),
                method_version=expected.method_version,
            )
        )
    save_cloud_guardrails(CloudGuardrails(max_batch_cost_usd=0.02))

    try:
        with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
            one_est = client.post(f"{url}/cloud-estimate", json={"segments": [first]})
            assert one_est.status_code == 200
            assert one_est.headers["Cache-Control"] == "no-store"
            one_body = one_est.json()
            assert one_body["basis"] == "median"
            assert one_body["segment_count"] == 1
            assert one_body["skipped_segments"] == 0
            assert one_body["frames"] == 5
            assert one_body["refused"] is False
            assert one_body["refusal_reason"] is None

            all_est = client.post(f"{url}/cloud-estimate", json={})
            assert all_est.status_code == 200
            all_body = all_est.json()
            assert all_body["segment_count"] == 2
            assert all_body["skipped_segments"] == 0
            assert all_body["frames"] == 10
            assert all_body["refused"] is True
            assert "$0.03" in (all_body["refusal_reason"] or "")
            assert "$0.02" in (all_body["refusal_reason"] or "")
            assert "Settings > Cloud GPU" in (all_body["refusal_reason"] or "")

            refused = client.post(f"{url}/track", json={"backend": "cloud"})
            assert refused.status_code == 409
            detail = refused.json()["detail"]
            assert "$0.03" in detail
            assert "$0.02" in detail
            assert "Settings > Cloud GPU" in detail
            assert client.get(url).json()["queue"] == []
            assert uploads.started == []
            assert platform.submitted == 0

            local_resp = client.post(f"{url}/track", json={"segments": [first], "backend": "local"})
            assert local_resp.status_code == 200
            assert blocking.started.wait(timeout=5)
            after_active = client.post(f"{url}/cloud-estimate", json={}).json()
            assert after_active["segment_count"] == 1
            assert after_active["skipped_segments"] == 1
            assert after_active["frames"] == 5
            assert after_active["refused"] is False

            blocking.release.set()
            wait_for(lambda: client.get(url).json()["spans"][0]["tracked"] is True)
            after_cached = client.post(f"{url}/cloud-estimate", json={}).json()
            assert after_cached["segment_count"] == 1
            assert after_cached["skipped_segments"] == 1
            assert after_cached["refused"] is False

            assert (
                client.put(
                    "/api/cloud-gpu/guardrails", json={"max_batch_cost_usd": 0.01}
                ).status_code
                == 200
            )
            assert (
                client.post(
                    f"{url}/track", json={"segments": [second], "backend": "cloud"}
                ).status_code
                == 409
            )
            assert platform.submitted == 0

            assert (
                client.put(
                    "/api/cloud-gpu/guardrails", json={"max_batch_cost_usd": 0.05}
                ).status_code
                == 200
            )
            accepted = client.post(f"{url}/track", json={"segments": [second], "backend": "cloud"})
            assert accepted.status_code == 200
            wait_for(lambda: uploads.started == [20])
    finally:
        blocking.release.set()
        uploads.release.set()


def test_corrupt_guardrails_blocks_cloud_submission_while_local_still_works(
    tmp_path: Path,
) -> None:
    db, match_id, _roster, _video = _setup_api_match(tmp_path)
    store = FakeObjectStore()
    platform = GatedPlatform(store, _FakeVisionBackend())
    uploads = Uploads()
    static = tmp_path / "static"
    static.mkdir()
    app = create_app(
        db,
        static_dir=static,
        player_backend_factory=lambda _pref: _FakeVisionBackend(),
        cloud_factory=lambda: CloudServices(store, platform, worker_version, uploads),
    )
    first = {"start_frame": 0, "end_frame": 16, "camera_view": "main"}
    url = f"/api/matches/{match_id}/player-tracking"
    guardrails_path = state_dir() / GUARDRAILS_FILE
    guardrails_path.parent.mkdir(parents=True, exist_ok=True)
    guardrails_path.write_text("{corrupt", encoding="utf-8")

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        est = client.post(f"{url}/cloud-estimate", json={})
        assert est.status_code == 500
        assert "Settings > Cloud GPU" in est.json()["detail"]

        track_cloud = client.post(f"{url}/track", json={"backend": "cloud"})
        assert track_cloud.status_code == 500
        assert "Settings > Cloud GPU" in track_cloud.json()["detail"]
        assert client.get(url).json()["queue"] == []
        assert uploads.started == []
        assert platform.submitted == 0

        track_local = client.post(
            f"{url}/track", json={"segments": [first], "backend": "local", "wait": True}
        )
        assert track_local.status_code == 200
        assert track_local.json()["spans"][0]["tracked"] is True


def test_cloud_ball_tracking_runs_the_chosen_model_once_the_worker_serves_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    chosen = "wasb-sbdt/pickleball-test"
    weights = ball.BallWeights(
        ball.PrivateR2("ball-training/abc/weights.pth"), "p.pth", "a" * 64, 0.3
    )
    monkeypatch.setattr(ball, "BALL_WEIGHTS", {**ball.BALL_WEIGHTS, chosen: weights})
    ball.use_ball_model(chosen)
    h = Harness(tmp_path, deployed=CURRENT)
    segment = h.segments[0]

    (done,) = h.track([segment], task_kind=BALL)
    assert done.wait(timeout=10)
    assert "out of date for ball" in (h.status().ball_spans[0].error or "")
    assert h.platform.submitted == 0

    serving = CURRENT_BALL.model_copy(update={"models": ball.served_models()})
    h.deployed = WorkerVersion(kinds=CURRENT.kinds | {BALL: serving})
    h.finish_jobs(h.track([segment], task_kind=BALL))
    assert [request.models for request in h.platform.requests] == [{ball.BALL: chosen}]
    assert h.service.ball_cache.has(h.sha, segment)
    h.service.close()


def test_cloud_ball_job_keeps_its_started_model_across_live_switch_and_restart(
    tmp_path: Path,
) -> None:
    model_a, model_b = ball.DEFAULT_BALL_MODEL_ID, ball.TENNIS_MODEL_ID
    h = Harness(tmp_path, deployed=CURRENT)
    segment = h.segments[0]
    try:
        h.track([segment], task_kind=BALL)
        wait_for(lambda: h.platform.submitted == 1)

        ball.use_ball_model(model_b)
        mid_status = h.status()
        assert mid_status.ball_model == model_b
        assert mid_status.ball_spans[0].tracked is False
        assert mid_status.ball_spans[0].status == "pending"

        h.service.close()
        h.service = h.new_service()
        deadline = time.monotonic() + 15
        while h.saved_jobs():
            assert time.monotonic() < deadline
            h.platform.advance()
            time.sleep(0.01)

        after_b = h.status()
        assert after_b.ball_model == model_b
        assert after_b.ball_spans[0].tracked is False
        assert after_b.ball_spans[0].status == "pending"
        assert not h.service.ball_cache_for(model_b).has(h.sha, segment)
        assert h.service.ball_cache_for(model_a).has(h.sha, segment)

        ball.use_ball_model(model_a)
        after_a = h.status()
        assert after_a.ball_model == model_a
        assert after_a.ball_spans[0].tracked is True
        assert after_a.ball_spans[0].status == "done"
    finally:
        h.service.close()


def test_resume_saved_ball_jobs_fallback_handles_legacy_unregistered_and_resolves_once(
    tmp_path: Path,
    isolate_state_dir: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    active = ball.DEFAULT_BALL_MODEL_ID
    h = Harness(tmp_path, deployed=CURRENT)
    seg_no_models, seg_bad_models, seg_unregistered = h.segments[:3]
    active_cache = h.service.ball_cache_for(active)
    try:
        req0 = active_cache.request(h.sha, seg_no_models)
        req1 = active_cache.request(h.sha, seg_bad_models)
        req2_old = replace(
            active_cache.request(h.sha, seg_unregistered),
            models={ball.BALL: "wasb-sbdt/retired-v0"},
        )
        for seg in (seg_no_models, seg_bad_models):
            h.store.put(clip_key(h.sha, seg.start_frame, seg.end_frame), h.video.read_bytes())
        job0_id = h.platform.submit(
            req0, clip_key(h.sha, seg_no_models.start_frame, seg_no_models.end_frame)
        )
        job1_id = h.platform.submit(
            req1, clip_key(h.sha, seg_bad_models.start_frame, seg_bad_models.end_frame)
        )

        job_log = CloudJobLog(h.cache_dir)
        job_log.add(
            SavedCloudJob(
                job_id=job0_id,
                result_key=result_key(req0),
                match_id=h.match,
                video_path=h.video,
                video_sha256=h.sha,
                start_frame=seg_no_models.start_frame,
                end_frame=seg_no_models.end_frame,
                camera_view=seg_no_models.camera_view,
                request={k: v for k, v in req0.to_json().items() if k != "models"},
                task_kind=BALL,
            )
        )
        job_log.add(
            SavedCloudJob(
                job_id=job1_id,
                result_key=result_key(req1),
                match_id=h.match,
                video_path=h.video,
                video_sha256=h.sha,
                start_frame=seg_bad_models.start_frame,
                end_frame=seg_bad_models.end_frame,
                camera_view=seg_bad_models.camera_view,
                request={**req1.to_json(), "models": ["not-a-dict"]},
                task_kind=BALL,
            )
        )
        job_log.add(
            SavedCloudJob(
                job_id="unregistered-job",
                result_key=result_key(req2_old),
                match_id=h.match,
                video_path=h.video,
                video_sha256=h.sha,
                start_frame=seg_unregistered.start_frame,
                end_frame=seg_unregistered.end_frame,
                camera_view=seg_unregistered.camera_view,
                request=req2_old.to_json(),
                task_kind=BALL,
            )
        )

        isolate_state_dir.mkdir(parents=True, exist_ok=True)
        (isolate_state_dir / ball.BALL_MODEL_FILE).write_text('{"model": "wasb-sbdt/gone"}\n')
        h.service.close()

        real_resolve = ball.resolve_ball_model
        resolve_calls = 0

        def spy_resolve() -> ball.ResolvedBallModel:
            nonlocal resolve_calls
            resolve_calls += 1
            return real_resolve()

        monkeypatch.setattr(ball, "resolve_ball_model", spy_resolve)
        capsys.readouterr()

        h.service = h.new_service()
        # One call from __init__ startup resolution and one shared fallback call in
        # _resume_saved_jobs across all three fallback BALL jobs.
        assert resolve_calls == 2
        assert capsys.readouterr().err.count(f"Using {active}.") == 1

        deadline = time.monotonic() + 15
        while h.saved_jobs():
            assert time.monotonic() < deadline
            h.platform.advance()
            time.sleep(0.01)

        assert resolve_calls == 2
        assert h.service.ball_cache_for(active).has(h.sha, seg_no_models)
        assert h.service.ball_cache_for(active).has(h.sha, seg_bad_models)
        assert not h.service.ball_cache_for(active).has(h.sha, seg_unregistered)
        assert h.platform.submitted == 2

        status = h.status()
        assert status.ball_spans[0].status == "done"
        assert status.ball_spans[0].tracked is True
        assert status.ball_spans[1].status == "done"
        assert status.ball_spans[1].tracked is True
        assert status.ball_spans[2].status == "error"
        assert "older version of pb-tokei" in (status.ball_spans[2].error or "")
        assert h.saved_jobs() == []
    finally:
        h.service.close()
