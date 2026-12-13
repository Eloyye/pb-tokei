import json
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest
from test_ball_labels import _add_match

from pb_tokei.ball_labels import BallLabelStore, ImagePoint, LabelSource, default_ball_labels_path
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
    assert "Refusing to overwrite existing Label Clip" in refused.stderr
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
    ],
)
def test_invalid_batch_saves_nothing(tmp_path: Path, failure: str, expected: str) -> None:
    db = tmp_path / "training.duckdb"
    match_id, clip = _batch(db)
    labels = default_ball_labels_path(db)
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
