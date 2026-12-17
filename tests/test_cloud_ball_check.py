"""`pb-tokei cloud ball-check`: the `ball` task on the cloud worker, per model, with nothing run
locally. The cloud is faked; no test downloads weights."""

from __future__ import annotations

import subprocess
from collections.abc import Sequence
from pathlib import Path

import numpy as np
import pytest
from fake_cloud import FakeComputePlatform, FakeObjectStore

from pb_tokei.cli import main
from pb_tokei.cloud import ball_check, modal_client
from pb_tokei.cloud.ball_check import BallCheckError, agreement, run_ball_check
from pb_tokei.convert import convert_footage
from pb_tokei.player_vision import DeviceKind
from pb_tokei.vision_tasks.ball import (
    DEFAULT_BALL_MODEL_ID,
    TRACKNETV3_PICKLEBALL_V1_MODEL_ID,
    BallPoint,
)
from pb_tokei.vision_tasks.platform import JobState, JobStatus
from pb_tokei.vision_tasks.stored import WorkerVersion


class _Ball:
    """Finds the ball in the middle of every other frame."""

    device = DeviceKind.CPU

    def load(self) -> None:
        pass

    def detect_windows(
        self, windows: Sequence[Sequence[np.ndarray]]
    ) -> list[list[BallPoint | None]]:
        return [
            [BallPoint(0.5, 0.5, 0.9) if i % 2 else None for i in range(len(w))] for w in windows
        ]


class _NoPlayers:
    device = DeviceKind.CPU

    def detect_batch(self, frames):
        raise AssertionError("ball-check never runs player_layer1")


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


@pytest.mark.ffmpeg
def test_each_model_runs_fresh_on_the_cloud_for_the_same_frames(
    video: Path, tmp_path: Path
) -> None:
    store = FakeObjectStore()
    platform = FakeComputePlatform(store, _NoPlayers(), ball_backend=_Ball())  # ty: ignore[invalid-argument-type]
    models = [TRACKNETV3_PICKLEBALL_V1_MODEL_ID, DEFAULT_BALL_MODEL_ID]

    runs = run_ball_check(
        video,
        70,
        130,
        models,
        store=store,
        platform=platform,
        clips_dir=tmp_path / "clips",
        on_status=lambda _line: None,
        sleep=lambda _seconds: platform.advance(),
    )

    assert [r.model for r in runs] == models
    assert all(len(r.points) == 61 and 0 < r.found < 61 for r in runs)
    assert agreement(runs[0].points, runs[1].points, 160, 120).close == runs[0].found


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
        ([DEFAULT_BALL_MODEL_ID], 9, 0, "not a range"),
        ([DEFAULT_BALL_MODEL_ID], 0, ball_check.MAX_FRAMES, "over the check's limit"),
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
            platform=FakeComputePlatform(store, _NoPlayers()),  # ty: ignore[invalid-argument-type]
            clips_dir=tmp_path,
            on_status=lambda _line: None,
        )


@pytest.mark.ffmpeg
def test_a_failed_job_names_its_model(
    video: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = FakeObjectStore()
    platform = FakeComputePlatform(store, _NoPlayers(), ball_backend=_Ball())  # ty: ignore[invalid-argument-type]
    monkeypatch.setattr(platform, "poll", lambda _job: JobStatus(JobState.FAILED, "out of memory"))

    with pytest.raises(BallCheckError, match=f"{DEFAULT_BALL_MODEL_ID} job failed: out of memory"):
        run_ball_check(
            video,
            70,
            130,
            [DEFAULT_BALL_MODEL_ID],
            store=store,
            platform=platform,
            clips_dir=tmp_path / "clips",
            on_status=lambda _line: None,
        )


@pytest.mark.ffmpeg
def test_the_command_refuses_an_outdated_worker(
    video: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(modal_client, "deployed_version", lambda: WorkerVersion(kinds={}))

    assert main(["cloud", "ball-check", str(video), "--start", "0", "--end", "9"]) == 1
    assert "out of date" in capsys.readouterr().err
