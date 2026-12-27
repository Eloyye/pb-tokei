from __future__ import annotations

import threading
from collections.abc import Callable, Generator, Sequence
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from fake_cloud import FakeObjectStore
from fastapi import FastAPI
from fastapi.testclient import TestClient
from test_cloud_tracking import GatedPlatform, Harness, Uploads, wait_for
from test_footage_jobs import URL_A, URL_B, FakeStreamRunner
from test_footage_jobs import _add_match as add_footage_match
from test_player_tracking import LOCAL, _FakeVisionBackend, _setup_api_match

from pb_tokei import camera_motion
from pb_tokei.annotate import players
from pb_tokei.annotate.app import create_app
from pb_tokei.annotate.cloud_tracking import MAX_CLOUD_ITEMS, CloudServices
from pb_tokei.annotate.suspended_jobs import SuspendedJobs, SuspendedJobsFile
from pb_tokei.camera_motion import CalibrationSpan, SpanMotion, TrackingCancelledError
from pb_tokei.cloud.cost import (
    DEFAULT_GPU,
    MIN_RUNS_FOR_MEDIAN,
    CloudGuardrails,
    CloudRunLog,
    CloudRunRecord,
    save_cloud_guardrails,
)
from pb_tokei.rally_log import CameraView, MatchId, PlaySegment, RallyLog, SourceVideo, new_id
from pb_tokei.roster import delete_match
from pb_tokei.state import write_last_rally_log
from pb_tokei.vision_tasks.request import TaskKind, VisionTaskRequest
from pb_tokei.vision_tasks.stored import worker_version

LOCAL_QUEUES = pytest.mark.parametrize("queue", ["camera-motion", "player-tracking"])


class GatedWork:
    def __init__(self) -> None:
        self.started: list[int] = []
        self._finish = threading.Semaphore(0)

    def finish(self, items: int = 1) -> None:
        self._finish.release(items)

    def _run(
        self,
        start_frame: int,
        on_progress: Callable[[int, int], None],
        cancel: threading.Event,
    ) -> None:
        self.started.append(start_frame)
        on_progress(1, 2)
        while not self._finish.acquire(timeout=0.005):
            if cancel.is_set():
                raise TrackingCancelledError("cancelled")

    def track_span(
        self,
        _video: Path,
        span: CalibrationSpan,
        _base: object,
        *,
        cancel: threading.Event,
        on_progress: Callable[[int, int], None],
    ) -> SpanMotion:
        self._run(span.start_frame, on_progress, cancel)
        n = span.frame_count
        return SpanMotion(
            start_frame=span.start_frame,
            end_frame=span.end_frame,
            camera_view=span.camera_view,
            calibration_effective_from=span.calibration.effective_from_frame,
            calibration_reference_frame=span.calibration.reference_frame,
            mapped=np.ones(n, dtype=bool),
            matrices=np.tile(np.eye(3), (n, 1, 1)),
            line_error_ft=np.zeros(n, dtype=np.float32),
        )

    def run_vision_task(
        self,
        request: VisionTaskRequest,
        _video: Path,
        *,
        backend: object,
        on_progress: Callable[[int, int], None],
        cancel: threading.Event,
    ) -> bytes:
        self._run(request.start_frame, on_progress, cancel)
        return b"payload"


@pytest.fixture
def work(monkeypatch: pytest.MonkeyPatch) -> GatedWork:
    gated = GatedWork()
    monkeypatch.setattr(camera_motion, "track_span", gated.track_span)
    monkeypatch.setattr(players, "run_vision_task", gated.run_vision_task)
    return gated


@contextmanager
def serve(db: Path | None, **options: Any) -> Generator[TestClient]:
    app = create_app(
        db,
        static_dir=Path("missing"),
        player_backend_factory=lambda _pref: _FakeVisionBackend(),
        **options,
    )
    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        yield client


def segment(start: int) -> dict[str, object]:
    return {"start_frame": start, "end_frame": start + 5, "camera_view": "main"}


def two_matches(tmp_path: Path) -> tuple[Path, MatchId, MatchId]:
    db, first, _roster, _video = _setup_api_match(tmp_path)
    second = MatchId(new_id())
    with RallyLog.open(db) as log:
        log.save_match(replace(log.load_match(first), id=second, play_segments=()))
        for match_id, starts in ((first, (0, 6, 12)), (second, (18, 24, 30))):
            log.replace_play_segments(
                match_id, [PlaySegment(s, s + 5, CameraView.MAIN) for s in starts]
            )
    return db, first, second


def track(client: TestClient, match: MatchId, queue: str, starts: Sequence[int], **body: Any):
    response = client.post(
        f"/api/matches/{match}/{queue}/track",
        json={"segments": [segment(start) for start in starts], **body},
    )
    assert response.status_code == 200, response.text
    return response.json()


def jobs(client: TestClient) -> list[tuple[str, str]]:
    return [
        (job["label"].partition("(")[2].rstrip(")") or job["label"], job["state"])
        for job in client.get("/api/jobs").json()
    ]


def pause(client: TestClient, paused: bool) -> list[dict[str, Any]]:
    response = client.put("/api/jobs/paused", json={"paused": paused})
    assert response.status_code == 200, response.text
    return response.json()


def suspended_file(db: Path) -> Path:
    return db.parent / ".pb-tokei-cache" / "suspended_jobs" / f"{db.name}.json"


@LOCAL_QUEUES
def test_a_paused_queue_finishes_its_running_item_and_starts_no_other(
    tmp_path: Path, work: GatedWork, queue: str
) -> None:
    db, match, _other = two_matches(tmp_path)
    with serve(db) as client:
        track(client, match, queue, [0, 6])
        wait_for(lambda: work.started == [0])

        listed = pause(client, True)
        assert pause(client, True) == listed == client.get("/api/jobs").json()
        assert [(job["state"], job["starts_over"]) for job in listed] == [
            ("running", True),
            ("queued", False),
        ]
        assert listed[0]["progress"] == 50.0
        assert listed[1]["progress"] is None

        track(client, match, queue, [12])
        work.finish()
        wait_for(lambda: jobs(client) == [("6-11", "queued"), ("12-17", "queued")])
        assert work.started == [0]

        pause(client, False)
        work.finish(2)
        wait_for(lambda: jobs(client) == [])
        assert work.started == [0, 6, 12]


def test_a_paused_footage_queue_finishes_its_running_job_and_starts_no_other(
    tmp_path: Path,
) -> None:
    db = tmp_path / "log.duckdb"
    first, second = add_footage_match(db), add_footage_match(db)
    downloading, converting = threading.Event(), threading.Event()
    downloaded, converted = threading.Event(), threading.Event()

    def on_download(_vid: str, _part: Path, _cancel: threading.Event | None) -> None:
        downloading.set()
        assert downloaded.wait(timeout=5)

    def on_convert(_source: Path, _temp: Path, _cancel: threading.Event | None) -> None:
        converting.set()
        assert converted.wait(timeout=5)

    runner = FakeStreamRunner(on_download_start=on_download, on_convert_start=on_convert)
    with serve(db, footage_runner=runner) as client:
        for match, url in ((first, URL_A), (second, URL_B)):
            client.post(f"/api/matches/{match}/footage/fetch", json={"url": url})
        assert downloading.wait(timeout=5)

        running, queued = pause(client, True)
        assert (running["label"], running["progress"], running["starts_over"]) == (
            "Downloading footage",
            25.0,
            False,
        )
        assert (queued["label"], queued["progress"], queued["starts_over"]) == (
            "Download footage",
            None,
            False,
        )
        downloaded.set()
        assert converting.wait(timeout=5)
        running = client.get("/api/jobs").json()[0]
        assert (running["label"], running["progress"], running["starts_over"]) == (
            "Converting footage",
            25.0,
            True,
        )
        converted.set()
        wait_for(lambda: jobs(client) == [("Download footage", "queued")])
        assert len(runner.download_calls) == 1

        pause(client, False)
        wait_for(lambda: jobs(client) == [])
        assert [call[-1] for call in runner.download_calls] == [URL_A, URL_B]


def test_pausing_keeps_running_cloud_items_and_submits_no_other(tmp_path: Path) -> None:
    h = Harness(tmp_path, segments=6)
    try:
        done = h.track(h.segments)
        wait_for(lambda: h.platform.submitted == MAX_CLOUD_ITEMS)
        h.service.set_paused(True)
        listed = h.service.active_jobs()
        assert [job.state for job in listed] == ["running"] * 4 + ["queued"] * 2
        assert [(job.progress, job.starts_over) for job in listed] == [(None, False)] * 6

        h.finish_jobs(done[:MAX_CLOUD_ITEMS])
        wait_for(lambda: len(h.service.active_jobs()) == 2)
        assert h.platform.submitted == MAX_CLOUD_ITEMS

        h.service.set_paused(False)
        h.finish_jobs(done)
        assert all(h.tracked(s) for s in h.segments)
    finally:
        h.service.close()


def test_pausing_covers_a_rally_log_opened_later(tmp_path: Path, work: GatedWork) -> None:
    db, match, _other = two_matches(tmp_path)
    with serve(None) as client:
        assert pause(client, True) == []
        assert client.post("/api/rally-log", json={"path": str(db)}).status_code == 200
        track(client, match, "camera-motion", [0])
        track(client, match, "player-tracking", [6])
        assert [job["state"] for job in client.get("/api/jobs").json()] == ["queued"] * 2
        assert work.started == []

        work.finish(2)
        pause(client, False)
        wait_for(lambda: sorted(work.started) == [0, 6])


@LOCAL_QUEUES
def test_reopening_a_rally_log_queues_its_jobs_again_in_order(
    tmp_path: Path, work: GatedWork, queue: str
) -> None:
    db, first, second = two_matches(tmp_path)
    with serve(db) as client:
        track(client, first, queue, [0, 6, 12])
        queued = track(client, second, queue, [18, 24, 30])["queue"]
        ids = {item["start_frame"]: item["id"] for item in queued}
        wait_for(lambda: work.started == [0])
        moved = client.post(
            f"/api/matches/{second}/{queue}/{ids[24]}/reorder",
            json={"relative_to": ids[6], "placement": "after"},
        )
        assert moved.status_code == 200
        client.post(f"/api/matches/{second}/{queue}/{ids[18]}/cancel")
    assert work.started == [0]
    assert suspended_file(db).is_file()

    work.started.clear()
    with serve(db) as client:
        assert not suspended_file(db).exists()
        wait_for(lambda: work.started == [0])
        assert jobs(client) == [
            ("0-5", "running"),
            ("6-11", "queued"),
            ("24-29", "queued"),
            ("12-17", "queued"),
            ("30-35", "queued"),
        ]
        work.finish(5)
        wait_for(lambda: jobs(client) == [])
        assert work.started == [0, 6, 24, 12, 30]
    assert not suspended_file(db).exists()


@LOCAL_QUEUES
def test_a_cancelled_running_item_does_not_come_back(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, queue: str
) -> None:
    db, match, _other = two_matches(tmp_path)
    started: list[int] = []
    release = threading.Event()

    def ignores_cancel(start_frame: int) -> None:
        started.append(start_frame)
        assert release.wait(timeout=5)

    monkeypatch.setattr(
        camera_motion, "track_span", lambda _v, span, _b, **_kw: ignores_cancel(span.start_frame)
    )
    monkeypatch.setattr(
        players, "run_vision_task", lambda request, _v, **_kw: ignores_cancel(request.start_frame)
    )
    with serve(db) as client:
        running = track(client, match, queue, [0, 6])["queue"][0]
        wait_for(lambda: started == [0])
        client.post(f"/api/matches/{match}/{queue}/{running['id']}/cancel")
        save = SuspendedJobsFile.save

        def save_then_release(self: SuspendedJobsFile, suspended: SuspendedJobs) -> None:
            save(self, suspended)
            release.set()

        monkeypatch.setattr(SuspendedJobsFile, "save", save_then_release)

    release.clear()
    started.clear()
    with serve(db) as client:
        wait_for(lambda: started == [6])
        assert jobs(client) == [("6-11", "running")]
        release.set()


@LOCAL_QUEUES
def test_jobs_of_a_deleted_match_or_play_segment_are_skipped(
    tmp_path: Path, work: GatedWork, queue: str
) -> None:
    db, first, second = two_matches(tmp_path)
    with serve(db) as client:
        track(client, second, queue, [18])
        track(client, first, queue, [0, 6, 12])
        wait_for(lambda: work.started == [18])

    with RallyLog.open(db) as log:
        delete_match(log, second)
        log.replace_play_segments(first, [PlaySegment(s, s + 5, CameraView.MAIN) for s in (0, 12)])
    work.started.clear()
    with serve(db) as client:
        wait_for(lambda: work.started == [0])
        assert jobs(client) == [("0-5", "running"), ("12-17", "queued")]


def test_jobs_come_back_after_switching_away_and_back(tmp_path: Path, work: GatedWork) -> None:
    db, match, _other = two_matches(tmp_path)
    elsewhere = tmp_path / "other.duckdb"
    with serve(db) as client:
        track(client, match, "camera-motion", [0, 6])
        wait_for(lambda: work.started == [0])

        created = client.post("/api/rally-log", json={"path": str(elsewhere), "create": True})
        assert created.status_code == 200, created.text
        assert client.get("/api/jobs").json() == []

        client.post("/api/rally-log", json={"path": str(db)})
        wait_for(lambda: work.started == [0, 0])
        assert jobs(client) == [("0-5", "running"), ("6-11", "queued")]


def test_a_rally_log_opened_while_paused_queues_its_suspended_jobs_and_starts_none(
    tmp_path: Path, work: GatedWork
) -> None:
    db, match, _other = two_matches(tmp_path)
    with serve(db) as client:
        track(client, match, "player-tracking", [0, 6])
        wait_for(lambda: work.started == [0])

    work.started.clear()
    with serve(None) as client:
        pause(client, True)
        client.post("/api/rally-log", json={"path": str(db)})
        assert jobs(client) == [("0-5", "queued"), ("6-11", "queued")]
        assert work.started == []


@pytest.mark.parametrize("saved", [b"{", b"\xff\xfe", b'{"tracking": [{"match_id": "x"}]}'])
def test_an_unreadable_suspended_file_does_not_stop_the_rally_log_opening(
    tmp_path: Path, saved: bytes, caplog: pytest.LogCaptureFixture
) -> None:
    db, _match, _other = two_matches(tmp_path)
    suspended_file(db).parent.mkdir(parents=True)
    suspended_file(db).write_bytes(saved)
    with serve(db) as client:
        assert len(client.get("/api/matches").json()) == 2
        assert client.get("/api/jobs").json() == []
    assert "Couldn't read the suspended jobs" in caplog.text


def test_a_failed_save_does_not_stop_a_switch(
    tmp_path: Path,
    work: GatedWork,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    def full_disk(_self: SuspendedJobsFile, _jobs: SuspendedJobs) -> None:
        raise OSError("No space left on device")

    monkeypatch.setattr(SuspendedJobsFile, "save", full_disk)
    db, match, _other = two_matches(tmp_path)
    with serve(db) as client:
        track(client, match, "camera-motion", [0, 6])
        track(client, match, "player-tracking", [0])
        wait_for(lambda: work.started == [0, 0])
        assert isinstance(client.app, FastAPI)
        old = client.app.state.rally_logs.current

        body = {"path": str(tmp_path / "other.duckdb"), "create": True}
        assert client.post("/api/rally-log", json=body).status_code == 200
        assert [s.active_jobs() for s in (old.motion, old.players, old.footage)] == [[], [], []]
        assert work.started == [0, 0]
    assert "Couldn't save the background jobs" in caplog.text


def test_closing_again_while_the_first_close_waits_keeps_the_saved_jobs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db, match, _other = two_matches(tmp_path)
    started, release = threading.Event(), threading.Event()

    def ignores_cancel(*_args: object, **_kwargs: object) -> SpanMotion:
        started.set()
        assert release.wait(timeout=5)
        raise TrackingCancelledError("cancelled")

    monkeypatch.setattr(camera_motion, "track_span", ignores_cancel)
    with serve(db) as client:
        track(client, match, "camera-motion", [0])
        assert started.wait(timeout=5)
        assert isinstance(client.app, FastAPI)
        rally_log = client.app.state.rally_logs.current
        closes = [threading.Thread(target=rally_log.close) for _ in range(2)]
        closes[0].start()
        wait_for(lambda: rally_log.motion.active_jobs() == [])
        closes[1].start()
        release.set()
        for close in closes:
            close.join(timeout=5)
            assert not close.is_alive()
    assert suspended_file(db).is_file()


@pytest.mark.parametrize("is_open", [True, False])
def test_deleting_a_rally_log_deletes_its_suspended_jobs(
    tmp_path: Path, work: GatedWork, is_open: bool
) -> None:
    db, match, _other = two_matches(tmp_path)
    write_last_rally_log(db)
    with serve(db) as client:
        track(client, match, "camera-motion", [0, 6])
        wait_for(lambda: work.started == [0])
        if not is_open:
            client.post(
                "/api/rally-log", json={"path": str(tmp_path / "other.duckdb"), "create": True}
            )
            assert suspended_file(db).is_file()
        deleted = client.delete("/api/rally-log", params={"path": str(db)})
        assert deleted.status_code == 200, deleted.text
        assert not suspended_file(db).exists()


def test_a_rally_log_that_could_not_be_deleted_gets_its_jobs_back(
    tmp_path: Path, work: GatedWork, monkeypatch: pytest.MonkeyPatch
) -> None:
    db, match, _other = two_matches(tmp_path)
    write_last_rally_log(db)
    unlink = Path.unlink

    def fail_for_db(self: Path, missing_ok: bool = False) -> None:
        if self == db.resolve():
            raise PermissionError("file is locked")
        unlink(self, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", fail_for_db)
    with serve(db) as client:
        track(client, match, "camera-motion", [0, 6])
        wait_for(lambda: work.started == [0])
        assert client.delete("/api/rally-log", params={"path": str(db)}).status_code == 422
        wait_for(lambda: work.started == [0, 0])
        assert jobs(client) == [("0-5", "running"), ("6-11", "queued")]


def test_footage_jobs_come_back_in_order_for_the_matches_that_are_left(tmp_path: Path) -> None:
    db = tmp_path / "log.duckdb"
    first, gone, shared, no_original, last = (add_footage_match(db) for _ in range(5))
    deleted_source, source = tmp_path / "deleted.mkv", tmp_path / "original.mkv"
    with RallyLog.open(db) as log:
        for match, path in ((no_original, deleted_source), (last, source)):
            path.write_bytes(b"video")
            log.set_match_source_video(match, SourceVideo(URL_A, path.stem, path))
    downloading = threading.Event()

    def hold(_vid: str, _part: Path, cancel: threading.Event | None) -> None:
        downloading.set()
        assert cancel is not None and cancel.wait(timeout=5)

    with serve(db, footage_runner=FakeStreamRunner(on_download_start=hold)) as client:
        client.post(f"/api/matches/{first}/footage/fetch", json={"url": URL_A})
        assert downloading.wait(timeout=5)
        assert isinstance(client.app, FastAPI)
        footage = client.app.state.rally_logs.current.footage
        footage.enqueue(gone, url=URL_B, shared_with=[shared])
        footage.enqueue(no_original, convert_source=deleted_source)
        footage.enqueue(last, convert_source=source)

    deleted_source.unlink()
    with RallyLog.open(db) as log:
        delete_match(log, gone)
    runner = FakeStreamRunner()
    with serve(db, footage_runner=runner) as client:
        wait_for(lambda: jobs(client) == [])
        ready = {m["id"]: m["video_status"] for m in client.get("/api/matches").json()}
        assert (ready[str(first)], ready[str(shared)]) == ("ready", "ready")
    assert [call[-1] for call in runner.download_calls] == [URL_A, URL_B]
    converted = [Path(call[call.index("-i") + 1]) for call in runner.convert_calls]
    assert converted[-1] == source
    assert deleted_source not in converted


def test_a_submitted_cloud_job_is_resumed_once_beside_the_unsubmitted_one(
    tmp_path: Path,
) -> None:
    db, match, _other = two_matches(tmp_path)
    store = FakeObjectStore()
    platform = GatedPlatform(store, _FakeVisionBackend())
    uploads = Uploads()
    services = CloudServices(store, platform, worker_version, uploads)
    url = f"/api/matches/{match}/player-tracking"

    def phases(client: TestClient) -> list[tuple[int, str | None]]:
        return sorted(
            (item["start_frame"], item["phase"]) for item in client.get(url).json()["queue"]
        )

    with serve(db, cloud_factory=lambda: services) as client:
        track(client, match, "player-tracking", [0], backend="cloud")
        wait_for(lambda: phases(client) == [(0, "submitted")])
        uploads.hold = True
        track(client, match, "player-tracking", [6], backend="cloud")
        wait_for(lambda: uploads.started == [0, 6])

    uploads.hold = False
    with serve(db, cloud_factory=lambda: services) as client:
        wait_for(lambda: phases(client) == [(0, "submitted"), (6, "submitted")])
    assert [request.start_frame for request in platform.requests] == [0, 6]


def test_a_suspended_cloud_batch_over_the_spending_limit_is_skipped(
    tmp_path: Path, work: GatedWork
) -> None:
    db, match, _other = two_matches(tmp_path)
    store = FakeObjectStore()
    platform = GatedPlatform(store, _FakeVisionBackend())
    uploads = Uploads()
    uploads.hold = True
    services = CloudServices(store, platform, worker_version, uploads)
    with serve(db, cloud_factory=lambda: services) as client:
        track(client, match, "player-tracking", [0], backend="cloud")
        wait_for(lambda: uploads.started == [0])
        track(client, match, "player-tracking", [6])
        wait_for(lambda: work.started == [6])

    worker = worker_version().kinds[TaskKind.PLAYER_LAYER1]
    for _ in range(MIN_RUNS_FOR_MEDIAN):
        CloudRunLog().record(
            CloudRunRecord(
                task_kind=TaskKind.PLAYER_LAYER1,
                device=DEFAULT_GPU,
                frames=1,
                gpu_seconds=1000.0,
                models=dict(worker.models),
                method_version=worker.method_version,
            )
        )
    save_cloud_guardrails(CloudGuardrails(max_batch_cost_usd=0.01))
    with serve(db, cloud_factory=lambda: services) as client:
        wait_for(lambda: work.started == [6, 6])
        assert jobs(client) == [("6-11", "running")]
    assert platform.submitted == 0
