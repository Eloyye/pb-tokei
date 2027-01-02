import json
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

import cv2
import numpy as np
import pytest
from test_ball_labels import _add_match

from pb_tokei.ball_labels import (
    BallLabel,
    BallLabelStore,
    ImagePoint,
    LabelSource,
    LabelState,
    default_ball_labels_path,
)
from pb_tokei.convert import video_sha256
from pb_tokei.rally_log import CameraView, MatchId, PlaySegment, RallyLog

SCRIPT = Path(__file__).parents[1] / "scripts/import_ball_keyframes.py"


def _batch(db: Path) -> tuple[MatchId, dict[str, Any]]:
    match_id, _, sha = _add_match(db, "game", width=32, height=24)
    with RallyLog.open(db) as log:
        log.set_match_video_frames(match_id, 12)
        log.replace_play_segments(match_id, [PlaySegment(0, 3, CameraView.MAIN)])
    return match_id, {
        "match_id": str(match_id),
        "video_sha256": sha,
        "camera_view": "sideline",
        "keyframes": [
            {"frame": 4, "x": 0.0, "y": 0.25},
            {"frame": 6, "x": 0.25, "y": 0},
            {"frame": 8, "x": 0.5, "y": 0.25},
        ],
    }


def _moving_batch(db: Path, frames_per_picture: int) -> tuple[MatchId, dict[str, Any]]:
    """A clip on 60 fps footage of a moving square that shows each picture for that many frames."""
    match_id, clip = _batch(db)
    video = db.parent / "footage/game.60fps.mp4"
    writer = cv2.VideoWriter(str(video), cv2.VideoWriter.fourcc(*"mp4v"), 60.0, (480, 270))
    assert writer.isOpened()
    for frame in range(12):
        image = np.zeros((270, 480, 3), dtype=np.uint8)
        x = 10 + 20 * (frame // frames_per_picture)
        image[100:140, x : x + 40] = 255
        writer.write(image)
    writer.release()
    sha = video_sha256(video)
    with RallyLog.open(db) as log:
        log.set_match_video_sha256(match_id, sha)
        log.replace_play_segments(match_id, [])
    keyframes = [{"frame": 2, "x": 0.0, "y": 0.5}, {"frame": 8, "x": 0.6, "y": 0.5}]
    return match_id, {**clip, "video_sha256": sha, "keyframes": keyframes}


def _run(db: Path, batch: list[dict[str, Any]], *args: str) -> subprocess.CompletedProcess[str]:
    path = db.with_suffix(".json")
    path.write_text(json.dumps(batch))
    return subprocess.run(
        [sys.executable, SCRIPT, path, "--db", db, *args], capture_output=True, text=True
    )


@pytest.mark.skipif(not shutil.which("bun"), reason="The checkout uses Bun to fill labels")
def test_preview_import_and_retry(tmp_path: Path) -> None:
    db = tmp_path / "training.duckdb"
    match_id, clip = _batch(db)
    labels = default_ball_labels_path(db)
    preview = _run(db, [clip])
    assert preview.returncode == 0, preview.stderr
    assert "sideline=5" in preview.stdout
    assert not labels.exists()
    with RallyLog.open(db) as log:
        assert log.get_play_segments(match_id) == (PlaySegment(0, 3, CameraView.MAIN),)

    for added in (5, 0):
        result = _run(db, [clip], "--apply")
        assert result.returncode == 0, result.stderr
        assert f"added {added} frames" in result.stdout
    clip["keyframes"][1]["x"] = 0.4
    refused = _run(db, [clip], "--apply")
    assert refused.returncode == 2
    assert "Refusing to overwrite existing Label Clips" in refused.stderr
    assert f"{clip['video_sha256']} frames 4-8: Keyframes or marks differ" in refused.stderr
    assert "Repeated Frames" not in refused.stderr
    with RallyLog.open(db) as log:
        assert log.get_play_segments(match_id) == (
            PlaySegment(0, 3, CameraView.MAIN),
            PlaySegment(4, 8, CameraView.SIDELINE),
        )
    with BallLabelStore.open(labels) as store:
        [saved] = store.clips(clip["video_sha256"])
        assert saved.finished
        assert saved.clip.camera_view is CameraView.SIDELINE
        assert [label.frame for label in saved.labels if label.is_keyframe] == [4, 6, 8]
        assert saved.labels[1].source is LabelSource.INTERPOLATED
        assert saved.labels[1].point == ImagePoint(0.125, 0.0625)
        assert saved.labels[2].point == ImagePoint(0.25, 0)
        assert all(label.proposal_model is None for label in saved.labels)


@pytest.mark.skipif(not shutil.which("bun"), reason="The checkout uses Bun to fill labels")
@pytest.mark.parametrize("in_play_segment", [True, False], ids=["existing-segment", "new-segment"])
@pytest.mark.parametrize(
    ("frames_per_picture", "xs"),
    [
        (1, [0.0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6]),
        (2, [0.0, 0.0, 0.2, 0.2, 0.4, 0.4, 0.6]),
    ],
    ids=["unpadded", "padded"],
)
def test_repeated_frames_take_the_label_of_their_picture(
    tmp_path: Path, frames_per_picture: int, xs: list[float], in_play_segment: bool
) -> None:
    db = tmp_path / "training.duckdb"
    match_id, clip = _moving_batch(db, frames_per_picture)
    if in_play_segment:
        with RallyLog.open(db) as log:
            log.replace_play_segments(match_id, [PlaySegment(0, 11, CameraView.SIDELINE)])

    for added in (7, 0):
        result = _run(db, [clip], "--apply")
        assert result.returncode == 0, result.stderr
        assert f"added {added} frames" in result.stdout

    with BallLabelStore.open(default_ball_labels_path(db)) as store:
        [saved] = store.clips(clip["video_sha256"])
    assert [label.point.x for label in saved.labels if label.point] == pytest.approx(xs)
    assert [label.frame for label in saved.labels if label.is_keyframe] == [2, 8]


@pytest.mark.skipif(not shutil.which("bun"), reason="The checkout uses Bun to fill labels")
def test_one_refusal_lists_every_saved_clip_that_differs(tmp_path: Path) -> None:
    db = tmp_path / "training.duckdb"
    match_id, clip = _moving_batch(db, frames_per_picture=2)
    sha = clip["video_sha256"]
    edited = {**clip, "keyframes": [{"frame": 10, "x": 0.5, "y": 0.5}]}
    assert _run(db, [clip, edited], "--apply").returncode == 0
    with RallyLog.open(db) as log:
        segments = log.get_play_segments(match_id)
    assert segments == (
        PlaySegment(2, 8, CameraView.SIDELINE),
        PlaySegment(10, 10, CameraView.SIDELINE),
    )
    # The labels an import that ignored Repeated Frames gave.
    by_frame_number = {
        frame: BallLabel(
            frame,
            LabelState.VISIBLE,
            ImagePoint((frame - 2) / 10, 0.5),
            LabelSource.INTERPOLATED,
            None,
            None,
        )
        for frame in range(3, 8)
    }
    with BallLabelStore.open(default_ball_labels_path(db)) as store:
        store.put_labels(sha, by_frame_number)
        before = store.clips(sha)

    edited["keyframes"] = [{"frame": 10, "x": 0.4, "y": 0.5}]
    new = {**clip, "keyframes": [{"frame": 0, "x": 0.5, "y": 0.5}]}
    refused = _run(db, [clip, edited, new], "--apply")

    assert refused.returncode == 2
    assert f"{sha} frames 2-8: only filled labels differ" in refused.stderr
    assert f"{sha} frames 10-10: Keyframes or marks differ" in refused.stderr
    assert "imported before the importer took Repeated Frames into account" in refused.stderr
    assert "leave them out of the manifest" in refused.stderr
    with BallLabelStore.open(default_ball_labels_path(db)) as store:
        assert store.clips(sha) == before
    with RallyLog.open(db) as log:
        assert log.get_play_segments(match_id) == segments


def test_preview_needs_the_converted_video_too(tmp_path: Path) -> None:
    db = tmp_path / "training.duckdb"
    _, clip = _batch(db)
    (tmp_path / "footage/game.60fps.mp4").unlink()

    preview = _run(db, [clip])

    assert preview.returncode == 2
    assert "Finding Repeated Frames needs the converted video" in preview.stderr
    assert not default_ball_labels_path(db).exists()


@pytest.mark.parametrize(
    ("failure", "expected"),
    [
        ("gap", "advance by 1 to 6 frames"),
        ("segment", "Play Segments overlap"),
        ("overlap", "Overlapping Label Clip"),
        ("gold", "Protected Gold Set or test video"),
        ("test", "Protected Gold Set or test video"),
        ("hash", "No matching converted video"),
        ("bounds", "Frame 12 outside"),
        ("missing video", "Finding Repeated Frames needs the converted video"),
        ("replaced video", "is not the converted video recorded"),
        ("short video", "can't be read to its end"),
    ],
)
def test_invalid_batch_saves_nothing(tmp_path: Path, failure: str, expected: str) -> None:
    db = tmp_path / "training.duckdb"
    match_id, clip = _batch(db)
    labels = default_ball_labels_path(db)
    video = tmp_path / "footage/game.60fps.mp4"
    other = {**clip, "keyframes": [{"frame": 10, "x": 0.5, "y": 0.5}]}
    match failure:
        case "gap":
            other["keyframes"].insert(0, {"frame": 3, "x": 0, "y": 0})
        case "segment":
            other["keyframes"][0]["frame"] = 3
        case "overlap":
            other["keyframes"][0]["frame"] = 8
        case "gold":
            with RallyLog.open(db) as log:
                log.set_match_gold_set(match_id, True)
        case "test":
            with BallLabelStore.open(labels) as store:
                store.set_test_video(clip["video_sha256"], True)
        case "hash":
            other["video_sha256"] = "0" * 64
        case "bounds":
            other["keyframes"][0]["frame"] = 12
        case "missing video":
            video.unlink()
        case "replaced video":
            video.write_bytes(video.read_bytes() + b"again")
        case "short video":
            with RallyLog.open(db) as log:
                log.set_match_video_frames(match_id, 20)
            other["keyframes"][0]["frame"] = 15
    result = _run(db, [clip, other], "--apply")
    assert result.returncode == 2, result.stderr
    assert expected in result.stderr
    with RallyLog.open(db) as log:
        assert log.get_play_segments(match_id) == (PlaySegment(0, 3, CameraView.MAIN),)
    with BallLabelStore.open(labels) as store:
        assert store.videos() == ()


@pytest.mark.skipif(not shutil.which("bun"), reason="The checkout uses Bun to fill labels")
def test_shared_video_has_one_total_and_one_gold_exclusion(tmp_path: Path) -> None:
    db = tmp_path / "training.duckdb"
    _, clip = _batch(db)
    second_id, _, _ = _add_match(db, "second", width=32, height=24)
    with RallyLog.open(db) as log:
        log.set_match_video_frames(second_id, 12)
        log.set_match_video_sha256(second_id, clip["video_sha256"])
        log.set_match_gold_set(second_id, True)
    protected = _run(db, [clip], "--apply")
    assert protected.returncode == 2
    assert "Protected Gold Set or test video" in protected.stderr
    with RallyLog.open(db) as log:
        log.set_match_gold_set(second_id, False)
    other = {
        **clip,
        "match_id": str(second_id),
        "camera_view": "main",
        "keyframes": [{"frame": 10, "x": 0.5, "y": 0.5}],
    }
    result = _run(db, [clip, other], "--apply")
    assert result.returncode == 0, result.stderr
    assert result.stdout.splitlines() == [
        f"{clip['video_sha256']} added 6 frames main=1 sideline=5"
    ]
    with RallyLog.open(db) as log:
        assert log.get_play_segments(second_id) == (PlaySegment(10, 10, CameraView.MAIN),)
