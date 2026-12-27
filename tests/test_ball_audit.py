from __future__ import annotations

import json
from pathlib import Path

import duckdb
import pytest

from pb_tokei import main
from pb_tokei.ball_audit import audit_ball_labels, format_ball_audit
from pb_tokei.ball_labels import (
    BallLabel,
    BallLabelStore,
    BallMark,
    HardCase,
    ImagePoint,
    LabelClip,
    LabelSource,
    LabelState,
    default_ball_labels_path,
)
from pb_tokei.rally_log import CameraView


def _label(
    frame: int,
    state: LabelState = LabelState.VISIBLE,
    *,
    source: LabelSource = LabelSource.CHANGED,
    mark: BallMark | None = None,
) -> BallLabel:
    point = None if state is LabelState.ABSENT else ImagePoint(0.5, 0.5)
    return BallLabel(frame, state, point, source, None, None, mark)


@pytest.fixture
def audit_dbs(tmp_path: Path) -> tuple[Path, Path]:
    train_db = tmp_path / "ball_training.duckdb"
    eval_db = tmp_path / "evaluation_set_rally_log.duckdb"
    with duckdb.connect(train_db) as db:
        db.execute(
            "CREATE TABLE tournaments AS SELECT * FROM "
            "(VALUES (1, 'APP Arizona'), (2, 'PPA Brisbane')) t(id, name)"
        )
        db.execute(
            "CREATE TABLE matches (id INTEGER, tournament_id INTEGER, "
            "source_video_sha256 VARCHAR, source_video_path VARCHAR, gold_set BOOLEAN)"
        )
        db.execute(
            "CREATE TABLE play_segments (match_id INTEGER, start_frame INTEGER, "
            "end_frame INTEGER, camera_view VARCHAR)"
        )
        db.execute(
            "INSERT INTO matches VALUES "
            "(1, 1, ?, 'az.webm', FALSE), "
            "(2, 2, ?, 'br.webm', FALSE), "
            "(3, 2, ?, 'gold.webm', TRUE)",
            ["a" * 64, "b" * 64, "c" * 64],
        )
        # Arizona clip 0-9 is stored as Main in SQLite, overridden to Sideline by Play Segment.
        db.execute("INSERT INTO play_segments VALUES (1, 0, 100, 'sideline'), (2, 0, 100, 'main')")

    with duckdb.connect(eval_db) as db:
        db.execute("CREATE TABLE tournaments AS SELECT 10 AS id, 'PPA Greater Zion' AS name")
        db.execute(
            "CREATE TABLE matches AS SELECT 1 AS id, 10 AS tournament_id, "
            "? AS source_video_sha256, 'gz.webm' AS source_video_path, FALSE AS gold_set",
            ["e" * 64],
        )
        db.execute(
            "CREATE TABLE play_segments AS SELECT 1 AS match_id, 0 AS start_frame, "
            "200 AS end_frame, 'main' AS camera_view"
        )

    with BallLabelStore.open(default_ball_labels_path(train_db)) as store:
        # Arizona: 1 finished clip (stored main -> play segment sideline), 0 absent, 0 checked.
        store.add_clip("a" * 64, LabelClip(0, 3, CameraView.MAIN))
        store.put_labels(
            "a" * 64,
            {
                0: _label(0, mark=BallMark.CONTACT),
                1: _label(1, source=LabelSource.INTERPOLATED),
                2: _label(2, LabelState.OCCLUDED),
                3: _label(3),
            },
        )
        store.set_clip_tags("a" * 64, 0, [HardCase.FAST, HardCase.SERVE])

        # Brisbane: 1 finished Main clip (with 1 absent out of 4 = 25%) + 1 unfinished clip.
        store.add_clip("b" * 64, LabelClip(10, 13, CameraView.MAIN))
        store.put_labels(
            "b" * 64,
            {
                10: _label(10),
                11: _label(11),
                12: _label(12),
                13: _label(13, LabelState.ABSENT),
            },
        )
        store.add_clip("b" * 64, LabelClip(30, 35, CameraView.MAIN))
        store.put_labels("b" * 64, {30: _label(30)})

        # Gold Set video clip (must be excluded from totals and flagged in warnings).
        store.add_clip("c" * 64, LabelClip(0, 2, CameraView.MAIN))
        store.put_labels("c" * 64, {0: _label(0), 1: _label(1), 2: _label(2)})

        # Greater Zion (reserved test video): 1 finished checked clip + 1 events-only checked clip.
        store.set_test_video("e" * 64, True)
        store.add_clip("e" * 64, LabelClip(0, 3, CameraView.MAIN))
        store.put_labels(
            "e" * 64,
            {
                0: _label(0, mark=BallMark.CONTACT),
                1: _label(1, LabelState.OCCLUDED, mark=BallMark.BOUNCE),
                2: _label(2),
                3: _label(3, LabelState.ABSENT),
            },
        )
        store.set_events_checked("e" * 64, 0, True)
        store.add_clip("e" * 64, LabelClip(50, 59, CameraView.MAIN), events_only=True)
        store.put_labels("e" * 64, {55: _label(55, mark=BallMark.CONTACT)})
        store.set_events_checked("e" * 64, 50, True)

        # Unmatched video present only in ball_labels.sqlite.
        store.add_clip("f" * 64, LabelClip(0, 1, CameraView.MAIN))

    return train_db, eval_db


def test_audit_pools_rally_logs_excludes_gold_and_flags_data_health(
    audit_dbs: tuple[Path, Path],
) -> None:
    train_db, eval_db = audit_dbs
    audit = audit_ball_labels([train_db, eval_db])

    assert audit.test_video == "e" * 64
    assert audit.unmatched_videos == ("f" * 64,)

    by_name = {t.name: t for t in audit.tournaments}
    assert set(by_name) == {"APP Arizona", "PPA Brisbane", "PPA Greater Zion"}

    az = by_name["APP Arizona"]
    assert az.view_mismatches == 1
    assert az.views["sideline"].finished_clips == 1
    assert az.views["sideline"].finished_frames == 4
    assert az.views["sideline"].visible == 3
    assert az.views["sideline"].occluded == 1
    assert az.views["sideline"].absent == 0
    assert az.views["sideline"].unchecked_marked_clips == 1
    assert az.views["all"].tags["fast"] == 1
    assert az.views["all"].tags["serve"] == 1

    br = by_name["PPA Brisbane"]
    assert br.gold_set_videos == ("c" * 64,)
    assert br.views["main"].finished_clips == 1
    assert br.views["main"].unfinished_clips == 1
    assert br.views["main"].absent == 1

    gz = by_name["PPA Greater Zion"]
    assert gz.is_test_video
    assert gz.views["main"].finished_clips == 1
    assert gz.views["main"].checked_clips == 2
    assert gz.views["main"].checked_events_only_clips == 1
    assert gz.views["main"].checked_frames == 14
    assert gz.views["main"].contacts_observed == 2
    assert gz.views["main"].bounces_inferred == 1

    # Gold Set video and test video stay out of dev totals.
    assert audit.dev_totals["all"].finished_clips == 2
    assert audit.dev_totals["all"].finished_frames == 8
    assert audit.dev_totals["main"].finished_frames == 4
    assert audit.dev_totals["sideline"].finished_frames == 4
    assert audit.dev_totals["all"].checked_clips == 0

    assert audit.test_totals["all"].finished_clips == 1
    assert audit.test_totals["all"].checked_clips == 2
    assert audit.test_totals["all"].contacts == 2
    assert audit.test_totals["all"].bounces == 1

    joined_warnings = "\n".join(audit.warnings)
    assert "Gold Set video" in joined_warnings
    assert "low absent-frame share" in joined_warnings
    assert "different Camera View" in joined_warnings
    assert "unfinished position" in joined_warnings
    assert "Dev pool has 0 event-checked clips" in joined_warnings
    assert "not in the provided Rally Logs" in joined_warnings

    text = format_ball_audit(audit)
    assert "APP Arizona" in text
    assert "PPA Greater Zion" in text
    assert "TEST VIDEO" in text
    assert "Dev pool:" in text
    assert "Warnings:" in text


def test_audit_cli_prints_text_and_json_and_refuses_split_labels(
    audit_dbs: tuple[Path, Path], tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    train_db, eval_db = audit_dbs
    args = ["ball-labels", "audit", "--db", str(train_db), "--db", str(eval_db)]
    assert main(args) == 0
    out = capsys.readouterr().out
    assert "Ball labels audit:" in out
    assert "PPA Greater Zion" in out

    assert main([*args, "--json"]) == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["test_video"] == "e" * 64
    assert payload["dev_totals"]["all"]["finished_frames"] == 8
    assert payload["test_totals"]["all"]["contacts_observed"] == 2

    other_dir = tmp_path / "other"
    other_dir.mkdir()
    other_db = other_dir / "other.duckdb"
    other_db.write_bytes(train_db.read_bytes())
    with BallLabelStore.open(default_ball_labels_path(other_db)):
        pass
    assert main(["ball-labels", "audit", "--db", str(train_db), "--db", str(other_db)]) == 1
    assert "share one ball labels file" in capsys.readouterr().err
