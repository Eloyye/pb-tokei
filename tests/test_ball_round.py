from pathlib import Path

import duckdb
import pytest

from pb_tokei.ball_labels import (
    BallLabel,
    BallLabelStore,
    ImagePoint,
    LabelClip,
    LabelledClip,
    LabelSource,
    LabelState,
    Split,
    default_ball_labels_path,
)
from pb_tokei.cloud.ball_round import TrainingClip, check_budget, plan_round
from pb_tokei.cloud.ball_scores import Counts, count_hits, evaluate
from pb_tokei.rally_log import CameraView
from pb_tokei.vision_tasks.ball import BallPoint


def visible(frame: int) -> BallLabel:
    return BallLabel(
        frame, LabelState.VISIBLE, ImagePoint(0.5, 0.5), LabelSource.CHANGED, None, None
    )


def test_whole_video_holdout_and_gold_exclusion_even_for_shared_footage(tmp_path: Path):
    db_path = tmp_path / "training.duckdb"
    with duckdb.connect(db_path) as db:
        db.execute(
            "create table tournaments as select * from (values (1,'Brisbane'),(2,'B')) t(id,name)"
        )
        db.execute("""create table matches (tournament_id integer, source_video_sha256 varchar,
                    source_video_path varchar, gold_set boolean)""")
        for tournament, key, gold in [
            (1, "a", False),
            (2, "a", False),
            (2, "b", False),
            (2, "c", True),
            (2, "c", False),
        ]:
            db.execute(
                "insert into matches values (?,?,?,?)", [tournament, key * 64, key + ".webm", gold]
            )
    with BallLabelStore.open(default_ball_labels_path(db_path)) as store:
        for key in "abcd":
            store.add_clip(key * 64, LabelClip(10, 10))
            store.put_labels(key * 64, {10: visible(10)})
            store.add_clip(key * 64, LabelClip(20, 21))
    clips = [c for group in plan_round(db_path, "Brisbane").values() for c in group]
    assert [(c.id, c.split) for c in clips] == [
        ("aaaaaaaaaaaa_10_10", Split.TEST),
        ("bbbbbbbbbbbb_10_10", Split.TRAIN),
    ]
    with pytest.raises(ValueError, match="test tournament"):
        plan_round(db_path, "Bris")
    with BallLabelStore.open(default_ball_labels_path(db_path)) as store:
        store.set_test_video("b" * 64, True)
    with pytest.raises(ValueError, match="reserved"):
        plan_round(db_path, "Brisbane")


def test_guardrails_apply_before_upload():
    assert 0 < check_budget(12569, 3751, 2.00) < 2.00
    with pytest.raises(ValueError):
        check_budget(12569, 3751, 0.01)
    with pytest.raises(ValueError):
        check_budget(500000, 3751, 1000)


def test_hits_use_model_pixels_and_ignore_occlusions():
    labels = [
        visible(0),
        visible(1),
        visible(2),
        BallLabel(3, LabelState.ABSENT, None, LabelSource.CHANGED, None, None),
        BallLabel(4, LabelState.OCCLUDED, None, LabelSource.CHANGED, None, None),
    ]
    hit = BallPoint(0.5 + 4 / 512, 0.5, 0.9)
    miss = BallPoint(0.5, 0.5 + 5 / 288, 0.9)
    assert count_hits(labels, [hit, miss, None, hit, hit]) == Counts(1, 3, 3)
    with pytest.raises(ValueError):
        count_hits(labels, [hit])


def test_report_separates_views_and_raw_from_solved_points():
    def item(view: CameraView, split: Split) -> TrainingClip:
        labelled = LabelledClip(LabelClip(0, 4, view), tuple(visible(i) for i in range(5)))
        return TrainingClip(view.value, "key", 0, labelled, split)

    clips = [
        item(CameraView.MAIN, Split.TEST),
        item(CameraView.SIDELINE, Split.TEST),
        item(CameraView.MAIN, Split.TRAIN),
    ]
    point = BallPoint(0.5, 0.5, 0.95)
    scores = evaluate(clips, {"main": [point, point, None, point, point], "sideline": [None] * 5})
    assert scores["main"]["raw"]["recall"] == 0.8
    assert scores["main"]["tracked"]["f1"] == 1
    assert scores["sideline"]["tracked"]["f1"] == 0
    assert scores["all"]["tracked"]["f1"] == pytest.approx(2 / 3)
    assert scores["all"]["tracked"]["f1_clip_bootstrap_95"] == [0, 1]
