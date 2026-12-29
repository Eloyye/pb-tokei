"""`pb-tokei cloud ball-check`: the `ball` task on the cloud worker, per model, with nothing run
locally. The cloud is faked; no test downloads weights."""

from __future__ import annotations

import re
import subprocess
from collections.abc import Sequence
from dataclasses import replace
from pathlib import Path

import numpy as np
import pytest
from fake_cloud import FakeComputePlatform, FakeObjectStore

from pb_tokei.cli import main
from pb_tokei.cloud import ball_check, modal_client
from pb_tokei.cloud.ball_check import BallCheckError, agreement, run_ball_check
from pb_tokei.cloud.r2 import R2ObjectStore
from pb_tokei.convert import convert_footage
from pb_tokei.player_vision import DeviceKind
from pb_tokei.vision_tasks import ball
from pb_tokei.vision_tasks.ball import (
    BALL,
    DEFAULT_BALL_MODEL_ID,
    TENNIS_MODEL_ID,
    TRACKNETV3_PICKLEBALL_V1_MODEL_ID,
    BallPoint,
    Candidates,
)
from pb_tokei.vision_tasks.platform import JobState, JobStatus
from pb_tokei.vision_tasks.request import TaskKind
from pb_tokei.vision_tasks.stored import WorkerVersion, worker_version

TRACKNET, V1 = TRACKNETV3_PICKLEBALL_V1_MODEL_ID, DEFAULT_BALL_MODEL_ID


class _Ball:
    """Finds the ball at `x` on every other frame."""

    device = DeviceKind.CPU
    threshold = 0.5

    def __init__(self, x: float) -> None:
        self.x = x

    def load(self) -> None:
        pass

    def detect_windows(self, windows: Sequence[Sequence[np.ndarray]]) -> list[list[Candidates]]:
        return [
            [(BallPoint(self.x, 0.5, 0.9),) if i % 2 else () for i in range(len(w))]
            for w in windows
        ]


class _NoPlayers:
    device = DeviceKind.CPU

    def detect_batch(self, frames):
        raise AssertionError("ball-check never runs player_layer1")


class _Cloud(FakeComputePlatform):
    """Runs each ball model with its own backend, and finishes a job on its first poll so the
    real `time.sleep` is never reached."""

    def __init__(self, store: FakeObjectStore, balls: dict[str, _Ball], *, metrics=True) -> None:
        super().__init__(store, _NoPlayers())  # ty: ignore[invalid-argument-type]
        self.balls = balls
        self.metrics = metrics

    def _run(self, job):
        self._backends[TaskKind.BALL] = self.balls[job.request.models[BALL]]
        status = super()._run(job)
        return status if self.metrics else replace(status, metrics=None)

    def poll(self, job_id: str) -> JobStatus:
        self.advance()
        self.advance()
        return super().poll(job_id)


@pytest.fixture
def video(tmp_path: Path) -> Path:
    source = tmp_path / "match.mp4"
    subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-y",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=160x120:rate=60:duration=4",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            str(source),
        ],
        check=True,
    )
    return convert_footage(source).output_path


def _check(video: Path, tmp_path: Path, store: FakeObjectStore, cloud: _Cloud, models):
    return run_ball_check(
        video,
        70,
        130,
        models,
        store=store,
        platform=cloud,
        clips_dir=tmp_path / "clips",
        on_status=lambda _line: None,
    )


@pytest.mark.ffmpeg
def test_each_model_returns_its_own_points_for_the_same_frames(video: Path, tmp_path: Path) -> None:
    store = FakeObjectStore()
    cloud = _Cloud(store, {TRACKNET: _Ball(0.25), V1: _Ball(0.75)})

    first, second = _check(video, tmp_path, store, cloud, [TRACKNET, V1])

    assert (first.model, second.model) == (TRACKNET, V1)
    assert {p.x for p in first.points if p} == {0.25}
    assert {p.x for p in second.points if p} == {0.75}
    assert len(first.points) == len(second.points) == 61
    found = agreement(first.points, second.points, 160, 120)
    assert (found.both, found.close, found.largest_px) == (first.found, 0, pytest.approx(80.0))


@pytest.mark.ffmpeg
def test_a_model_runs_fresh_instead_of_reading_its_stored_result(
    video: Path, tmp_path: Path
) -> None:
    store = FakeObjectStore()
    _check(video, tmp_path, store, _Cloud(store, {V1: _Ball(0.25)}), [V1])

    (again,) = _check(video, tmp_path, store, _Cloud(store, {V1: _Ball(0.75)}), [V1])

    assert {p.x for p in again.points if p} == {0.75}


def test_models_agree_by_distance_in_source_pixels() -> None:
    a = [BallPoint(0.5, 0.5, 0.9), BallPoint(0.5, 0.5, 0.9), None, BallPoint(0.1, 0.1, 0.9)]
    b = [BallPoint(0.505, 0.5, 0.9), BallPoint(0.6, 0.5, 0.9), BallPoint(0.5, 0.5, 0.9), None]

    found = agreement(a, b, 1920, 1080)

    assert (found.both, found.close) == (2, 1)
    assert found.largest_px == pytest.approx(192.0)


@pytest.mark.parametrize(
    ("models", "start", "end", "message"),
    [
        ([], 0, 9, "at least one"),
        (["nope/v1"], 0, 9, "Unknown ball model"),
        ([V1], 9, 0, "not a range"),
        ([V1], 0, ball_check.MAX_FRAMES, "over the check's limit"),
    ],
)
def test_a_check_is_refused_before_anything_uploads(
    tmp_path: Path, models: list[str], start: int, end: int, message: str
) -> None:
    store = FakeObjectStore()
    with pytest.raises(ValueError, match=message):
        run_ball_check(
            tmp_path / "v.mp4",
            start,
            end,
            models,
            store=store,
            platform=_Cloud(store, {}),
            clips_dir=tmp_path,
            on_status=lambda _line: None,
        )
    assert not store.objects


@pytest.mark.ffmpeg
def test_a_failed_job_names_its_model(
    video: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = FakeObjectStore()
    cloud = _Cloud(store, {V1: _Ball(0.5)})
    monkeypatch.setattr(cloud, "poll", lambda _job: JobStatus(JobState.FAILED, "out of memory"))

    with pytest.raises(BallCheckError, match=f"{V1} job failed: out of memory"):
        _check(video, tmp_path, store, cloud, [V1])


@pytest.fixture
def cloud(monkeypatch: pytest.MonkeyPatch) -> _Cloud:
    """The command's cloud, faked: a current worker, an in-memory R2 and per-model balls."""
    store = FakeObjectStore()
    fake = _Cloud(store, {TRACKNET: _Ball(0.25), V1: _Ball(0.75), TENNIS_MODEL_ID: _Ball(0.5)})
    monkeypatch.setattr(modal_client, "deployed_version", worker_version)
    monkeypatch.setattr(R2ObjectStore, "from_settings", classmethod(lambda _cls: store))
    monkeypatch.setattr(modal_client, "ModalComputePlatform", lambda _store: fake)
    return fake


def _command(video: Path, *models: str) -> list[str]:
    flags = [arg for m in models for arg in ("--ball-model", m)]
    return ["cloud", "ball-check", str(video), "--start", "70", "--end", "130", *flags]


@pytest.mark.ffmpeg
def test_the_command_reports_each_model_and_how_they_agree(
    video: Path, cloud: _Cloud, capsys: pytest.CaptureFixture[str]
) -> None:
    assert main(_command(video, TRACKNET, V1)) == 0

    out = capsys.readouterr().out.splitlines()
    first = re.fullmatch(
        rf"{TRACKNET}: ball on (\d+)/61 frames \(.*%\); .* s wall, .* GPU-s on L4 "
        r"\(.* s/frame, \$.*\)\.",
        out[0],
    )
    assert first and int(first[1]) > 0
    assert out[1].startswith(f"{V1}: ball on {first[1]}/61 frames")
    assert out[2] == (
        f"{TRACKNET} vs {V1}: both found it on {first[1]} frames, 0 within 10 px, "
        "largest gap 80.0 px."
    )


@pytest.mark.ffmpeg
def test_the_command_says_when_gpu_time_is_not_reported(
    video: Path, cloud: _Cloud, capsys: pytest.CaptureFixture[str]
) -> None:
    cloud.metrics = False

    assert main(_command(video, V1)) == 0
    assert capsys.readouterr().out.strip().endswith("s wall, GPU time not reported.")


@pytest.mark.ffmpeg
def test_without_models_it_runs_the_chosen_one_and_the_default(
    video: Path, cloud: _Cloud, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(ball, "active_ball_model", lambda: TENNIS_MODEL_ID)
    assert main(_command(video)) == 0
    out = capsys.readouterr().out.splitlines()
    assert [line.split(":")[0] for line in out[:2]] == [TENNIS_MODEL_ID, V1]
    assert out[2].startswith(f"{TENNIS_MODEL_ID} vs {V1}:")

    monkeypatch.setattr(ball, "active_ball_model", lambda: V1)
    assert main(_command(video)) == 0
    (only,) = capsys.readouterr().out.splitlines()
    assert only.startswith(f"{V1}:")


@pytest.mark.ffmpeg
def test_the_command_refuses_an_outdated_worker(
    video: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(modal_client, "deployed_version", lambda: WorkerVersion(kinds={}))

    assert main(["cloud", "ball-check", str(video), "--start", "0", "--end", "9"]) == 1
    assert "out of date" in capsys.readouterr().err


def test_the_command_refuses_a_video_it_cannot_read(
    tmp_path: Path, cloud: _Cloud, capsys: pytest.CaptureFixture[str]
) -> None:
    missing = tmp_path / "missing.60fps.mp4"

    assert main(["cloud", "ball-check", str(missing), "--start", "0", "--end", "9"]) == 1
    assert f"Cannot read {missing}" in capsys.readouterr().err


@pytest.mark.ffmpeg
def test_a_broken_saved_model_choice_is_an_error_not_a_traceback(
    video: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    def broken() -> str:
        raise ball.UnknownBallModelError("Saved ball model 'gone/v9' is not registered")

    monkeypatch.setattr(ball, "active_ball_model", broken)

    assert main(["cloud", "ball-check", str(video), "--start", "0", "--end", "9"]) == 1
    assert "error: Saved ball model 'gone/v9'" in capsys.readouterr().err
