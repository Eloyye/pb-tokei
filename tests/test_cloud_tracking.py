"""Player Tracking queue items on the `cloud` Compute Backend (ADR 0019, issue #190).

Every test runs on the fake object store and GPU platform: jobs move only when a test calls
`advance()`, so each phase can be observed and cancelled.
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable, Iterator, Sequence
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
from pb_tokei.annotate.cloud_tracking import (
    JOBS_FILE,
    MAX_CLOUD_ITEMS,
    CloudJobLog,
    CloudServices,
    CloudSetupError,
    SavedCloudJob,
)
from pb_tokei.annotate.players import PlayerTrackingOut, PlayerTrackingService, ReorderTrackingIn
from pb_tokei.camera_motion import CameraMotionCache
from pb_tokei.cloud.clips import FootageClip, UploadCancelledError, clip_key
from pb_tokei.convert import video_sha256
from pb_tokei.player_tracking import METHOD_VERSION
from pb_tokei.player_vision import PlayerTrackingError, RawDetection
from pb_tokei.rally_log import CameraView, MatchId, PlaySegment, new_id
from pb_tokei.vision_tasks.platform import ComputeBackend, JobState, JobStatus, ObjectStore
from pb_tokei.vision_tasks.player_layer1 import DETECTOR, PAYLOAD_VERSION, POSE
from pb_tokei.vision_tasks.stored import WorkerVersion, result_key, worker_version
from pb_tokei.vision_tasks.worker import run_vision_task

DETECTOR_MODEL = "fake-detector"
POSE_MODEL = "fake-pose"
CURRENT = WorkerVersion(
    method_version=METHOD_VERSION,
    payload_version=PAYLOAD_VERSION,
    models={DETECTOR: DETECTOR_MODEL, POSE: POSE_MODEL},
)
CLOUD = ComputeBackend.CLOUD


def wait_for(condition: Callable[[], bool], timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while not condition():
        if time.monotonic() > deadline:
            raise AssertionError("timed out waiting for the condition")
        time.sleep(0.005)


class GatedPlatform(FakeComputePlatform):
    """Holds `fetch` until `release_fetch` is set, so the fetching phase can be observed."""

    def __init__(self, store: FakeObjectStore, backend: _FakeVisionBackend) -> None:
        super().__init__(store, backend)
        self.gate_fetch = False
        self.fetching = threading.Event()
        self.release_fetch = threading.Event()
        self.cancelled: list[str] = []
        self.poll_error: Exception | None = None

    def poll(self, job_id: str) -> JobStatus:
        if self.poll_error is not None:
            raise self.poll_error
        return super().poll(job_id)

    def fetch(self, job_id: str) -> bytes:
        if self.gate_fetch:
            self.fetching.set()
            assert self.release_fetch.wait(timeout=10)
        return super().fetch(job_id)

    def cancel(self, job_id: str) -> None:
        self.cancelled.append(job_id)
        super().cancel(job_id)

    def states(self) -> list[JobState]:
        return [self.poll(f"job-{n}").state for n in range(1, self.submitted + 1)]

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
    ) -> list[threading.Event]:
        return self.service.enqueue(
            self.match, self.video, self.sha, segments, device="cpu", front=front, backend=backend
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
        return self.service.cache.has_layer1(self.sha, segment)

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
    assert h.saved_jobs() == ["job-1", "job-2", "job-3", "job-4"]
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
        assert h.platform.poll("job-1").state is JobState.CANCELLED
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
        (CURRENT.model_copy(update={"method_version": METHOD_VERSION - 1}), "out of date"),
        (CURRENT.model_copy(update={"models": {DETECTOR: "other", POSE: POSE_MODEL}}), "out of"),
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
    h.service.cache.put_layer1(h.sha, cached, b"")  # Only checked for existence.
    request = h.service.cache.layer1_request(h.sha, stored)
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
            local = client.post(f"{url}/track", json={"segment": first}).json()
            assert local["queue"][0]["backend"] == "local"
            assert local["queue"][0]["phase"] is None
            assert blocking.started.wait(timeout=5)

            cloud = client.post(f"{url}/track", json={"segment": second, "backend": "cloud"})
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
    request = h.service.cache.layer1_request(h.sha, segment)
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
