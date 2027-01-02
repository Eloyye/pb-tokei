import hashlib
import json
import re
from contextlib import nullcontext
from dataclasses import asdict
from pathlib import Path

import duckdb
import pytest
from fake_cloud import FakeObjectStore
from modal.exception import OutputExpiredError

from pb_tokei import main
from pb_tokei.ball_labels import (
    BallLabel,
    BallLabelStore,
    BallMark,
    ImagePoint,
    LabelClip,
    LabelledClip,
    LabelSource,
    LabelState,
    Split,
    default_ball_labels_path,
)
from pb_tokei.cloud import ball_round, modal_training
from pb_tokei.cloud.ball_round import (
    RoundOptions,
    ScoreboardBox,
    TrainingClip,
    check_budget,
    plan_round,
    prepare_round,
)
from pb_tokei.cloud.ball_scores import Counts, count_hits, evaluate, macro_raw_f1, summary
from pb_tokei.cloud.clips import FootageClip, clip_key
from pb_tokei.cloud.cost import CloudGuardrails
from pb_tokei.convert import playable_path_for, video_sha256
from pb_tokei.rally_log import CameraView
from pb_tokei.vision_tasks.ball import BallPoint


def visible(frame: int) -> BallLabel:
    return BallLabel(
        frame, LabelState.VISIBLE, ImagePoint(0.5, 0.5), LabelSource.CHANGED, None, None
    )


@pytest.fixture
def round_db(tmp_path: Path) -> Path:
    db_path = tmp_path / "training.duckdb"
    with duckdb.connect(db_path) as db:
        db.execute(
            "create table tournaments as select * from (values (1,'Brisbane'),(2,'B')) t(id,name)"
        )
        db.execute("""create table matches (id integer, tournament_id integer,
                    source_video_sha256 varchar, source_video_path varchar, gold_set boolean)""")
        db.execute("""create table play_segments (match_id integer, start_frame integer,
                    end_frame integer, camera_view varchar)""")
        for number, (tournament, key, gold) in enumerate(
            [(1, "a", False), (2, "a", False), (2, "b", False), (2, "c", True), (2, "c", False)]
        ):
            db.execute(
                "insert into matches values (?,?,?,?,?)",
                [number, tournament, key * 64, key + ".webm", gold],
            )
        db.execute("insert into play_segments values (0,5,30,'sideline'), (2,5,30,'main')")
    with BallLabelStore.open(default_ball_labels_path(db_path)) as store:
        for key in "abcd":
            store.add_clip(key * 64, LabelClip(10, 10))
            store.put_labels(key * 64, {10: visible(10)})
            store.add_clip(key * 64, LabelClip(20, 21))
        store.add_clip("b" * 64, LabelClip(110, 110))
        store.put_labels("b" * 64, {110: visible(110)})
    return db_path


def test_whole_video_holdout_and_gold_exclusion_even_for_shared_footage(round_db: Path):
    clips = [c for group in plan_round([round_db], "Brisbane").values() for c in group]
    assert [(c.id, c.split) for c in clips] == [
        ("aaaaaaaaaaaa_10_10", Split.TEST),
        ("bbbbbbbbbbbb_10_10", Split.TRAIN),
        ("bbbbbbbbbbbb_110_110", Split.VAL),
    ]
    # The Label Clips are stored as Main View. The Play Segment decides.
    views = [c.labelled.clip.camera_view for c in clips]
    assert views == [CameraView.SIDELINE, CameraView.MAIN, CameraView.MAIN]
    with pytest.raises(ValueError, match="test tournament"):
        plan_round([round_db], "Bris")
    with BallLabelStore.open(default_ball_labels_path(round_db)) as store:
        store.set_test_video("b" * 64, True)
    with pytest.raises(ValueError, match="reserved"):
        plan_round([round_db], "Brisbane")


@pytest.fixture
def evaluation_db(round_db: Path) -> Path:
    """A second Rally Log beside `round_db`, sharing its labels, holding tournament Zion."""
    path = round_db.parent / "evaluation.duckdb"
    with duckdb.connect(path) as db:
        db.execute("create table tournaments as select 7 id, 'Zion' as name")
        db.execute(
            "create table matches as select 1 id, 7 tournament_id, ? source_video_sha256, "
            "'e.webm' source_video_path, false gold_set",
            ["e" * 64],
        )
        db.execute("""create table play_segments as select 1 match_id, 0 start_frame,
                    400 end_frame, 'sideline' camera_view""")
    with BallLabelStore.open(default_ball_labels_path(round_db)) as store:
        store.add_clip("e" * 64, LabelClip(150, 150))
        store.put_labels("e" * 64, {150: visible(150)})
        store.set_test_video("e" * 64, True)
    return path


def test_a_round_pools_rally_logs_and_finds_the_test_tournament_in_any(round_db, evaluation_db):
    plan = plan_round([round_db, evaluation_db], "Zion")
    assert {(c.id, c.split, c.labelled.clip.camera_view) for g in plan.values() for c in g} == {
        ("aaaaaaaaaaaa_10_10", Split.TRAIN, CameraView.SIDELINE),
        ("bbbbbbbbbbbb_10_10", Split.TRAIN, CameraView.MAIN),
        ("bbbbbbbbbbbb_110_110", Split.VAL, CameraView.MAIN),
        ("eeeeeeeeeeee_150_150", Split.TEST, CameraView.SIDELINE),
    }
    assert playable_path_for(round_db.parent / "e.webm") in plan
    with pytest.raises(ValueError, match="test tournament"):
        plan_round([round_db], "Zion")


def test_round_command_takes_each_rally_log(round_db, evaluation_db, monkeypatch, capsys):
    monkeypatch.setattr(ball_round, "load_cloud_guardrails", CloudGuardrails)
    args = ["ball-labels", "round", "--db", str(round_db), "--db", str(evaluation_db)]
    assert main([*args, "--test-tournament", "Zion", "--dry-run"]) == 0
    out = capsys.readouterr().out
    assert "train: 2 clips" in out
    assert "test: 1 clips, 1 frames {'sideline': 1}" in out


def test_a_round_refuses_rally_logs_with_different_labels(round_db: Path, tmp_path: Path):
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    other = elsewhere / "training.duckdb"
    other.write_bytes(round_db.read_bytes())
    with BallLabelStore.open(default_ball_labels_path(other)):
        pass
    with pytest.raises(ValueError, match="share one ball labels file"):
        plan_round([round_db, other], "Brisbane")


def test_exclusion_removes_reserved_video_even_when_shared_with_training(round_db: Path):
    with duckdb.connect(round_db) as db:
        db.execute("insert into tournaments values (3, 'Arizona')")
        db.execute("insert into matches values (5, 3, ?, 'd.webm', false)", ["d" * 64])
    with BallLabelStore.open(default_ball_labels_path(round_db)) as store:
        store.set_test_video("a" * 64, True)
    plan = plan_round([round_db], "Arizona", RoundOptions(exclude_tournament="Brisbane"))
    assert {(c.key, c.split) for group in plan.values() for c in group} == {
        (clip_key("b" * 64, 10, 10), Split.TRAIN),
        (clip_key("b" * 64, 110, 110), Split.VAL),
        (clip_key("d" * 64, 10, 10), Split.TEST),
    }
    with pytest.raises(ValueError, match="exclude"):
        plan_round([round_db], "Arizona", RoundOptions(exclude_tournament="Bris"))
    with pytest.raises(ValueError, match="share"):
        plan_round([round_db], "Brisbane", RoundOptions(exclude_tournament="B"))


def test_validation_tournament_takes_every_clip_of_its_footage(round_db: Path):
    with duckdb.connect(round_db) as db:
        db.execute("insert into tournaments values (3, 'Arizona')")
        db.execute("insert into matches values (5, 3, ?, 'd.webm', false)", ["d" * 64])
    plan = plan_round([round_db], "Brisbane", RoundOptions(val_tournaments=("Arizona",)))
    assert {(c.key, c.split) for group in plan.values() for c in group} == {
        (clip_key("a" * 64, 10, 10), Split.TEST),
        (clip_key("b" * 64, 10, 10), Split.TRAIN),
        (clip_key("b" * 64, 110, 110), Split.TRAIN),
        (clip_key("d" * 64, 10, 10), Split.VAL),
    }
    with pytest.raises(ValueError, match="validate"):
        plan_round([round_db], "Brisbane", RoundOptions(val_tournaments=("Ariz",)))
    with pytest.raises(ValueError, match="share"):
        plan_round([round_db], "Brisbane", RoundOptions(val_tournaments=("B",)))


def test_guardrails_apply_before_upload():
    assert 0 < check_budget(15189, 1131, 7689, 2.00) < 2.00
    with pytest.raises(ValueError):
        check_budget(15189, 1131, 7689, 0.01)
    with pytest.raises(ValueError):
        check_budget(500000, 1131, 7689, 1000)


def test_budget_pays_for_every_epoch_and_validation_pass():
    assert check_budget(0, 1000, 0, 2.00) > check_budget(0, 0, 0, 2.00)
    with pytest.raises(ValueError, match="timeout"):
        check_budget(70000, 0, 0, 1000)


def test_budget_uses_the_jobs_own_timeout():
    assert check_budget(0, 0, 60000, 2.00) > 0
    with pytest.raises(ValueError, match="timeout"):
        check_budget(0, 0, 60000, 2.00, modal_training.REPLAY_TIMEOUT_SECONDS)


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


def test_bootstrap_resamples_whole_clips_with_unequal_frame_counts():
    clips = [Counts(1, 3, 2), Counts(17, 19, 21), Counts(5, 10, 10)]
    result = summary(clips)
    assert result["f1"] == pytest.approx(46 / 65)
    assert result["f1_clip_bootstrap_95"] == pytest.approx([0.4, 0.85])
    assert result == summary(clips)
    assert summary(clips[:1])["f1_clip_bootstrap_95"] == pytest.approx([0.4, 0.4])


def test_round_checks_every_split_and_footage_before_upload(tmp_path, monkeypatch):
    db = tmp_path / "training.duckdb"
    train = tmp_path / "train.mp4"
    test = tmp_path / "test.mp4"
    train.write_bytes(b"train")
    test.write_bytes(b"test")

    def item(path, split, label, start=0):
        key = clip_key(video_sha256(path), start, start)
        clip = LabelClip(start, start)
        return TrainingClip(f"{path.stem}{start}", key, 0, LabelledClip(clip, (label,)), split)

    a = item(train, Split.TRAIN, visible(0))
    v = item(train, Split.VAL, visible(5), 5)
    b = item(test, Split.TEST, visible(0))
    plan = {train: [a, v], test: [b]}
    monkeypatch.setattr(ball_round, "plan_round", lambda *_: plan)
    monkeypatch.setattr(ball_round, "load_cloud_guardrails", CloudGuardrails)
    monkeypatch.setattr(
        ball_round.R2ObjectStore, "from_settings", lambda: pytest.fail("R2 accessed")
    )
    monkeypatch.setattr(modal_training.app, "run", lambda **_: pytest.fail("Modal accessed"))
    modal_training.run([db], "Example", RoundOptions(), dry_run=True, resume=False)
    with monkeypatch.context() as limited:
        limit = CloudGuardrails(max_batch_cost_usd=0.01)
        limited.setattr(ball_round, "load_cloud_guardrails", lambda: limit)
        plan[test] = [b] * 200
        prepare_round([db], "Example", tmp_path, dry_run=True)
        with pytest.raises(ValueError, match="GPU budget"):
            prepare_round(
                [db], "Example", tmp_path, dry_run=True, options=RoundOptions(score_decoys=True)
            )
    plan[test] = [b]
    with monkeypatch.context() as small:
        small.setattr(ball_round, "HOST_MEMORY_MIB", 20)
        prepare_round([db], "Example", tmp_path, dry_run=True)
        with pytest.raises(ValueError, match="memory budget"):
            prepare_round(
                [db], "Example", tmp_path, dry_run=True, options=RoundOptions(score_decoys=True)
            )
    plan[train] = [a]
    with pytest.raises(ValueError, match="No visible ball in finished val"):
        prepare_round([db], "Example", tmp_path, dry_run=True)
    plan[train] = [a, v]
    plan[test] = [
        item(
            test, Split.TEST, BallLabel(0, LabelState.ABSENT, None, LabelSource.CHANGED, None, None)
        )
    ]
    with pytest.raises(ValueError, match="No visible"):
        prepare_round([db], "Example", tmp_path, dry_run=False)
    plan[test] = [b]
    with monkeypatch.context() as small:
        small.setattr(ball_round, "HOST_MEMORY_MIB", 1)
        with pytest.raises(ValueError, match="memory budget"):
            prepare_round([db], "Example", tmp_path, dry_run=False)
    train.write_bytes(b"changed")
    with pytest.raises(ValueError, match="does not match"):
        prepare_round([db], "Example", tmp_path, dry_run=False)
    train.write_bytes(b"train")
    store = FakeObjectStore()
    monkeypatch.setattr(ball_round.R2ObjectStore, "from_settings", lambda: store)
    store.put(a.key, b"existing")
    store.put(v.key, b"existing")
    monkeypatch.setattr(
        ball_round, "cut_play_segment", lambda *_: FootageClip(test, "wrong-key", 0)
    )
    with pytest.raises(ValueError, match="changed before upload"):
        prepare_round([db], "Example", tmp_path, dry_run=False)
    assert store.objects == {a.key: b"existing", v.key: b"existing"}
    store.put(b.key, b"existing")
    assert prepare_round([db], "Example", tmp_path, dry_run=False) == [a, v, b]


def test_dry_run_shows_frames_per_split_and_view(tmp_path, monkeypatch, capsys):
    def item(split, view, frames):
        clip = LabelClip(0, frames - 1, view)
        labelled = LabelledClip(clip, tuple(visible(i) for i in range(frames)))
        return TrainingClip(split.value, "key", 0, labelled, split)

    plan = {
        tmp_path / "v.mp4": [
            item(Split.TRAIN, CameraView.MAIN, 30),
            item(Split.TRAIN, CameraView.SIDELINE, 20),
            item(Split.VAL, CameraView.MAIN, 10),
            item(Split.TEST, CameraView.SIDELINE, 5),
        ]
    }
    monkeypatch.setattr(ball_round, "plan_round", lambda *_: plan)
    monkeypatch.setattr(ball_round, "load_cloud_guardrails", CloudGuardrails)
    prepare_round([tmp_path / "db.duckdb"], "Example", tmp_path, dry_run=True)
    out = capsys.readouterr().out
    assert "train: 2 clips, 50 frames {'main': 30, 'sideline': 20}" in out
    assert "val: 1 clips, 10 frames {'main': 10}" in out
    assert "test: 1 clips, 5 frames {'sideline': 5}" in out
    assert "test at 30 fps: 3 frames" in out


def test_resume_from_another_directory_handles_mismatch_and_expired_call(
    tmp_path, monkeypatch, capsys
):
    db = tmp_path / "training.duckdb"
    db.touch()
    report = {
        "sha256": "b" * 64,
        "test_tournament": "Example",
        "weights": "weights.pth",
        "settings": {"gpu": "L4", "gpu_seconds": 3},
        "baseline": {},
        "trained": {},
    }

    class Call:
        object_id = "fc-test"

        def get(self):
            return report

    monkeypatch.setattr(modal_training, "prepare_round", lambda *args, **kwargs: [])
    monkeypatch.setattr(modal_training.app, "run", lambda **kwargs: nullcontext())
    monkeypatch.setattr(modal_training.train, "spawn", lambda *_: Call())
    monkeypatch.setattr(
        modal_training.modal.FunctionCall, "from_id", lambda key: {"fc-test": Call()}[key]
    )
    args = ["ball-labels", "round", "--db", str(db), "--test-tournament", "Example"]
    assert main(args) == 0
    path = tmp_path / ".pb-tokei-cache" / "ball-rounds" / report["sha256"] / "report.json"
    assert json.loads(path.read_text()) == report
    monkeypatch.chdir(tmp_path.parent)
    identity = hashlib.sha256(f"{db.resolve()}\0Example".encode()).hexdigest()
    assert (path.parent.parent / identity / "call-id").read_text() == "fc-test"
    args.append("--resume")
    assert main(args) == 0
    for variant in (
        ["--exclude-tournament", "Brisbane"],
        ["--seed", "295"],
        ["--decoys"],
        ["--score-decoys"],
    ):
        assert main([*args, *variant]) == 1
        assert "No saved training round" in capsys.readouterr().err
    report["options"] = {"seed": 295}
    assert main(args) == 1
    assert "different round options" in capsys.readouterr().err
    del report["options"]
    report["test_tournament"] = "Other"
    assert main(args) == 1
    assert "different test tournament" in capsys.readouterr().err
    assert json.loads(path.read_text())["test_tournament"] == "Example"

    def expired(key):
        raise OutputExpiredError("expired")

    monkeypatch.setattr(modal_training.modal.FunctionCall, "from_id", expired)
    assert main(args) == 1
    assert "OutputExpiredError" in capsys.readouterr().err


def test_cluster_rates_count_each_frame_once_even_near_two_crops():
    def clip(view: CameraView) -> TrainingClip:
        labelled = LabelledClip(LabelClip(0, 4, view), tuple(visible(i) for i in range(5)))
        return TrainingClip(view.value, "key", 0, labelled, Split.TEST)

    clips = [clip(CameraView.MAIN), clip(CameraView.SIDELINE)]
    point = BallPoint(0.25, 0.25, 0.95)
    predictions: dict[str, list[BallPoint | None]] = {
        "main": [point] * 5,
        "sideline": [None, point, None, None, None],
    }
    centres = {
        "main": [ImagePoint(0.25, 0.25), ImagePoint(0.25 + 4 / 512, 0.25)],
        "sideline": [ImagePoint(0.25, 0.25 + 5 / 288)],
    }
    scores = evaluate(clips, predictions, centres)
    assert scores["main"]["raw"]["on_cluster"] == 5
    assert scores["main"]["tracked"]["cluster_rate"] == 1
    assert scores["sideline"]["raw"]["cluster_rate"] == 0
    assert scores["all"]["raw"]["cluster_rate"] == 0.5
    assert scores["all"]["raw"]["frames"] == 10
    assert scores["all"]["raw"]["f1"] == 0


@pytest.mark.parametrize("seed", [-1, 2**63])
def test_invalid_training_seed_fails_even_on_dry_run(tmp_path, capsys, seed):
    db = tmp_path / "training.duckdb"
    db.touch()
    args = ["ball-labels", "round", "--db", str(db), "--test-tournament", "Example"]
    assert main([*args, "--seed", str(seed), "--dry-run"]) == 1
    assert "--seed" in capsys.readouterr().err


BOX = {"left": 0.05, "top": 0.05, "right": 0.25, "bottom": 0.15}


@pytest.fixture
def blank_round(round_db, tmp_path, monkeypatch):
    """`ball-labels round --blank-scoreboards` with fakes for R2 and Modal."""
    sent: list[RoundOptions] = []

    class Call:
        object_id = "fc-test"

        def get(self):
            return {
                "sha256": "b" * 64,
                "test_tournament": "Brisbane",
                "weights": "weights.pth",
                "settings": {"gpu": "L4", "gpu_seconds": 3},
                "options": asdict(sent[-1]),
                "baseline": {},
                "trained": {},
            }

    def spawn(clips, tournament, options):
        sent.append(options)
        return Call()

    monkeypatch.setattr(ball_round, "load_cloud_guardrails", CloudGuardrails)
    monkeypatch.setattr(ball_round, "upload_clips", lambda *_: None)
    monkeypatch.setattr(modal_training.app, "run", lambda **_: nullcontext())
    monkeypatch.setattr(modal_training.train, "spawn", spawn)
    path = tmp_path / "boxes.json"

    def run(boxes: object, *flags: str) -> tuple[int, list[RoundOptions]]:
        path.write_text(json.dumps(boxes))
        args = ["ball-labels", "round", "--db", str(round_db), "--test-tournament", "Brisbane"]
        return main([*args, "--blank-scoreboards", str(path), *flags]), sent

    return run


def test_blanked_round_sends_and_records_its_boxes(blank_round, tmp_path):
    code, sent = blank_round({"a" * 64: BOX, "b" * 64: BOX})
    assert code == 0
    assert sent[0].scoreboards == {"a" * 64: ScoreboardBox(**BOX), "b" * 64: ScoreboardBox(**BOX)}
    (report,) = tmp_path.rglob("report.json")
    assert json.loads(report.read_text())["options"]["scoreboards"]["a" * 64] == BOX


@pytest.mark.parametrize(
    ("box", "message"),
    [
        (BOX | {"right": 0.52, "bottom": 0.52}, "covers the ball labelled on frame 10"),
        (BOX | {"right": 0.5 - 3 / 512, "bottom": 0.52}, "covers the ball labelled on frame 10"),
        (BOX | {"right": 0.52, "bottom": 0.5 - 3 / 288}, "covers the ball labelled on frame 10"),
        (BOX | {"right": 0.5 - 3 / 512, "bottom": 0.5 - 2 / 288}, "covers the ball labelled"),
        (BOX | {"right": 0.01}, "left < right"),
        ({"left": 0.1}, "need left, top, right and bottom"),
        ([0.05, 0.05, 0.25, 0.15], "need left, top, right and bottom"),
    ],
)
def test_a_bad_box_stops_the_round_before_modal(blank_round, capsys, box, message):
    code, sent = blank_round({"a" * 64: BOX, "b" * 64: box})
    assert code == 1
    assert message in capsys.readouterr().err
    assert sent == []


@pytest.mark.parametrize(
    "box",
    [
        BOX | {"right": 0.5 - 5 / 512, "bottom": 0.52},
        BOX | {"right": 0.52, "bottom": 0.5 - 5 / 288},
        BOX | {"right": 0.5 - 4 / 512, "bottom": 0.5 - 4 / 288},
    ],
)
def test_a_box_just_outside_the_margin_is_accepted(blank_round, box):
    code, sent = blank_round({"a" * 64: BOX, "b" * 64: box})
    assert code == 0
    assert sent[0].scoreboards and sent[0].scoreboards["b" * 64] == ScoreboardBox(**box)


@pytest.mark.parametrize("flag", ["--decoys", "--score-decoys"])
def test_blanking_refuses_decoys(blank_round, capsys, flag):
    code, sent = blank_round({"a" * 64: BOX, "b" * 64: BOX}, flag)
    assert code == 1
    assert "can't be combined with decoys" in capsys.readouterr().err
    assert sent == []


def test_every_video_in_the_round_needs_a_box(blank_round, capsys):
    code, sent = blank_round({"a" * 64: BOX})
    assert code == 1
    assert f"No scoreboard box for video {'b' * 64}" in capsys.readouterr().err
    assert sent == []


def test_multi_tournament_validation_normalizes_and_splits_both_tournaments(
    round_db: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    assert RoundOptions(val_tournaments=("Arizona",)).val_tournaments == ("Arizona",)
    assert RoundOptions(val_tournaments=("Zion", "Arizona", "Arizona")).val_tournaments == (
        "Arizona",
        "Zion",
    )
    assert RoundOptions(val_tournaments=()).val_tournaments == ()
    expected_v1_base = {
        "exclude_tournament": None,
        "val_tournaments": [],
        "seed": 294,
        "decoys": False,
        "score_decoys": False,
        "scoreboards": None,
        "architecture": "wasb-sbdt",
        "epochs": 8,
        "loss": "bce",
        "sigma_px": 1.5,
        "augment": False,
        "lr_schedule": "constant",
        "event_zone_weight": 1.0,
        "half_rate": False,
        "hidden_penalty": False,
    }
    assert modal_training._canonical_options({"val_tournament": "Arizona", "seed": 294}) == {
        **expected_v1_base,
        "val_tournaments": ["Arizona"],
    }
    assert modal_training._canonical_options({"val_tournament": None}) == expected_v1_base

    with duckdb.connect(round_db) as db:
        db.execute("insert into tournaments values (3, 'Arizona'), (4, 'Orlando')")
        db.execute("insert into matches values (5, 3, ?, 'd.webm', false)", ["d" * 64])
        db.execute("insert into matches values (6, 4, ?, 'f.webm', false)", ["f" * 64])
    with BallLabelStore.open(default_ball_labels_path(round_db)) as store:
        store.add_clip("f" * 64, LabelClip(10, 10))
        store.put_labels("f" * 64, {10: visible(10)})

    plan = plan_round([round_db], "Brisbane", RoundOptions(val_tournaments=("Orlando", "Arizona")))
    clips = [c for group in plan.values() for c in group]
    by_sha = {c.video_sha256: (c.split, c.tournament) for c in clips}
    assert by_sha["a" * 64] == (Split.TEST, "Brisbane")
    assert by_sha["b" * 64] == (Split.TRAIN, "B")
    assert by_sha["d" * 64] == (Split.VAL, "Arizona")
    assert by_sha["f" * 64] == (Split.VAL, "Orlando")

    with pytest.raises(ValueError, match="validate"):
        plan_round([round_db], "Brisbane", RoundOptions(val_tournaments=("Arizona", "Missing")))
    with pytest.raises(ValueError, match="share"):
        plan_round([round_db], "Brisbane", RoundOptions(val_tournaments=("Arizona", "B")))

    monkeypatch.setattr(ball_round, "load_cloud_guardrails", CloudGuardrails)
    args = [
        "ball-labels",
        "round",
        "--db",
        str(round_db),
        "--test-tournament",
        "Brisbane",
        "--val-tournament",
        "Orlando",
        "--val-tournament",
        "Arizona",
        "--dry-run",
    ]
    assert main(args) == 0
    assert "val: 2 clips" in capsys.readouterr().out


def test_macro_raw_f1_weights_validation_tournaments_equally() -> None:
    def clip(cid: str, frames: int, tournament: str) -> TrainingClip:
        labelled = LabelledClip(LabelClip(0, frames - 1), tuple(visible(i) for i in range(frames)))
        return TrainingClip(cid, "key", 0, labelled, Split.VAL, tournament=tournament)

    small = clip("small", 10, "Brisbane")
    large = clip("large", 90, "Arizona")
    hit = BallPoint(0.5, 0.5, 0.9)
    preds: dict[str, list[BallPoint | None]] = {"small": [hit] * 10, "large": [None] * 90}
    score, by_t = macro_raw_f1([small, large], preds)
    assert by_t == {"Arizona": 0.0, "Brisbane": 1.0}
    assert score == pytest.approx(0.5)


def test_evaluate_event_zone_checked_only_radius_boundary_30fps_and_omitted_keys() -> None:
    def pos(f: int) -> ImagePoint:
        return ImagePoint(0.2 + 0.03 * f, 0.5)

    checked_labels = tuple(
        BallLabel(
            f,
            LabelState.ABSENT if f >= 12 else LabelState.VISIBLE,
            None if f >= 12 else pos(f),
            LabelSource.CHANGED,
            None,
            None,
            BallMark.CONTACT if f == 4 else BallMark.BOUNCE if f == 9 else None,
        )
        for f in range(16)
    )
    checked_clip = TrainingClip(
        "checked",
        "key",
        0,
        LabelledClip(LabelClip(0, 15), checked_labels, events_checked=True),
        Split.TEST,
    )
    # Unchecked clip carrying a fill-in mark must NOT contribute to event_zone (ADR 0030).
    unchecked_labels = tuple(
        BallLabel(
            f,
            LabelState.VISIBLE,
            pos(f),
            LabelSource.CHANGED,
            None,
            None,
            BallMark.CONTACT if f == 5 else None,
        )
        for f in range(10)
    )
    unchecked_clip = TrainingClip(
        "unchecked",
        "key",
        0,
        LabelledClip(LabelClip(0, 9), unchecked_labels, events_checked=False),
        Split.TEST,
    )
    # Miss 3..5 around contact@4, hit 6..11 around bounce@9, plus 1 FP on absent@14.
    # Miss frame 0 (distance 4 > radius 3 from contact@4) and hit frame 1 (distance 3 == radius 3).
    checked_points: list[BallPoint | None] = [
        None
        if f in (0, 3, 4, 5, 12, 13, 15)
        else BallPoint(0.85, 0.2, 0.95)
        if f == 14
        else BallPoint(pos(f).x, pos(f).y, 0.95)
        for f in range(16)
    ]
    # Unchecked clip misses every frame; if it leaked into event_zone, contact recall would drop.
    unchecked_points: list[BallPoint | None] = [None] * 10
    scores = evaluate(
        [checked_clip, unchecked_clip],
        {"checked": checked_points, "unchecked": unchecked_points},
    )
    ez = scores["main"]["event_zone"]
    assert ez["radius_frames"] == 3
    assert ez["marks"] == {"contact": 1, "bounce": 1}
    # Contact zone = frames 1..7 (frame 0 at distance 4 is outside; frame 1 at distance 3 is in).
    assert ez["by_mark"]["contact"]["raw"]["visible"] == 7
    assert ez["by_mark"]["contact"]["raw"]["recall"] == pytest.approx(4 / 7)
    assert ez["by_mark"]["contact"]["tracked"]["recall"] == pytest.approx(1.0)
    # Bounce zone = frames 6..11 (6 visible, 12 is absent): raw & tracked hit all 6.
    assert ez["by_mark"]["bounce"]["raw"]["recall"] == pytest.approx(1.0)
    assert ez["by_mark"]["bounce"]["tracked"]["recall"] == pytest.approx(1.0)

    ab = scores["main"]["absent"]
    assert ab["frames"] == 4
    assert ab["raw_fp"] == 1
    assert ab["raw_fp_rate"] == pytest.approx(0.25)
    # Isolated 1-frame FP on frame 14 is dropped by Layer 2 min_track_detections -> 0 tracked FP.
    assert ab["tracked_fp"] == 0
    assert ab["tracked_fp_rate"] == 0.0

    # Clip with no checked marks and no absent frames omits event_zone and absent keys entirely.
    plain_scores = evaluate([unchecked_clip], {"unchecked": unchecked_points})
    assert "event_zone" not in plain_scores["main"]
    assert "absent" not in plain_scores["main"]

    # 30 fps subsampling preserves an odd-frame mark onto its nearest kept frame (even if
    # interpolated) and scores with the scaled radius (EVENT_ZONE_RADIUS_FRAMES // 2 == 1).
    odd_mark_labels = tuple(
        BallLabel(
            f,
            LabelState.VISIBLE,
            pos(f),
            LabelSource.CHANGED if f == 5 else LabelSource.INTERPOLATED,
            None,
            None,
            BallMark.BOUNCE if f == 5 else None,
        )
        for f in range(12)
    )
    odd_clip = TrainingClip(
        "odd",
        "key",
        0,
        LabelledClip(LabelClip(0, 11), odd_mark_labels, events_checked=True),
        Split.TEST,
    )
    halved = ball_round.every_second_frame(odd_clip)
    assert [label.mark for label in halved.labelled.labels].count(BallMark.BOUNCE) == 1
    # Source frame 5 drops; nearest kept index is 2 (source frame 4, renumbered frame 2).
    assert halved.labelled.labels[2].mark is BallMark.BOUNCE
    # Miss kept frame 0 (distance 2 > radius 1) and hit kept frames 1, 2, 3 (within ±1).
    halved_points: list[BallPoint | None] = [
        None if i == 0 else BallPoint(pos(2 * i).x, pos(2 * i).y, 0.95) for i in range(6)
    ]
    scores_30 = evaluate([halved], {"odd": halved_points}, event_zone_radius=1)
    ez_30 = scores_30["main"]["event_zone"]
    assert ez_30["radius_frames"] == 1
    assert ez_30["marks"] == {"contact": 0, "bounce": 1}
    assert ez_30["raw"]["visible"] == 3
    assert ez_30["raw"]["recall"] == pytest.approx(1.0)


def test_streaming_round_allows_large_frame_counts_in_12gb_ram_and_checks_disk_budget(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def clip(split: Split, frames: int) -> TrainingClip:
        labelled = LabelledClip(LabelClip(0, frames - 1), tuple(visible(i) for i in range(frames)))
        return TrainingClip(split.value, "key", 0, labelled, split)

    # 12,000 train + 3,000 val + 5,000 test frames on TrackNetV3 (~30 GiB eager float32 windows),
    # which easily fits in 12 GiB RAM + 64 GiB ephemeral disk when streamed from uint8 memmaps.
    plan = {
        tmp_path / "v.mp4": [
            clip(Split.TRAIN, 12_000),
            clip(Split.VAL, 3_000),
            clip(Split.TEST, 5_000),
        ]
    }
    monkeypatch.setattr(ball_round, "plan_round", lambda *_: plan)
    monkeypatch.setattr(
        ball_round, "load_cloud_guardrails", lambda: CloudGuardrails(max_batch_cost_usd=5.0)
    )
    monkeypatch.setattr(ball_round, "check_budget", lambda *args, **kwargs: 1.0)
    assert ball_round.HOST_MEMORY_MIB == 12288
    prepare_round(
        [tmp_path / "db.duckdb"],
        "Example",
        tmp_path,
        dry_run=True,
        options=RoundOptions(architecture="tracknetv3"),
    )
    with monkeypatch.context() as small_disk:
        # 15,000 train+val frames * 442,368 B ≈ 6.18 GiB > 0.75 * 4 GiB = 3 GiB.
        small_disk.setattr(ball_round, "HOST_DISK_MIB", 4096)
        with pytest.raises(ValueError, match="disk budget"):
            prepare_round(
                [tmp_path / "db.duckdb"],
                "Example",
                tmp_path,
                dry_run=True,
                options=RoundOptions(architecture="tracknetv3"),
            )


def test_half_rate_doubles_the_training_frames_in_the_budget(
    round_db: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    budgeted: list[tuple[int, int, int]] = []

    def record(train: int, val: int, test: int, *_: object, **__: object) -> float:
        budgeted.append((train, val, test))
        return 1.0

    monkeypatch.setattr(ball_round, "check_budget", record)
    for half_rate in (False, True):
        prepare_round(
            [round_db],
            "Brisbane",
            round_db.parent,
            dry_run=True,
            options=RoundOptions(half_rate=half_rate),
        )
    (train, val, test), halved = budgeted

    assert train > 0
    assert halved == (2 * train, val, test)
    assert f"train at 60 and 30 fps: {2 * train} frames" in capsys.readouterr().out


@pytest.mark.parametrize(("decoys", "score_decoys"), [(True, False), (False, True)])
def test_half_rate_is_refused_with_decoys(decoys: bool, score_decoys: bool) -> None:
    with pytest.raises(ValueError, match="half-rate"):
        RoundOptions(half_rate=True, decoys=decoys, score_decoys=score_decoys)


def test_training_recipe_options_validation_budget_and_cli(
    round_db: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    with pytest.raises(ValueError, match="epochs"):
        RoundOptions(epochs=0)
    with pytest.raises(ValueError, match="loss"):
        RoundOptions(loss="focal")
    with pytest.raises(ValueError, match="sigma"):
        RoundOptions(sigma_px=0.0)
    with pytest.raises(ValueError, match="LR schedule"):
        RoundOptions(lr_schedule="step")
    with pytest.raises(ValueError, match="event-zone-weight"):
        RoundOptions(event_zone_weight=0.5)

    cost_8 = check_budget(10_000, 1_000, 2_000, 5.0, epochs=8)
    cost_12 = check_budget(10_000, 1_000, 2_000, 5.0, epochs=12)
    assert cost_12 > cost_8

    # Legacy reports lacking newer recipe fields normalize to explicit v1 defaults.
    legacy = {
        "exclude_tournament": None,
        "val_tournament": None,
        "seed": 294,
        "decoys": False,
        "score_decoys": False,
        "scoreboards": None,
        "architecture": "wasb-sbdt",
    }
    assert modal_training._canonical_options(legacy) == {
        "exclude_tournament": None,
        "val_tournaments": [],
        "seed": 294,
        "decoys": False,
        "score_decoys": False,
        "scoreboards": None,
        "architecture": "wasb-sbdt",
        "epochs": 8,
        "loss": "bce",
        "sigma_px": 1.5,
        "augment": False,
        "lr_schedule": "constant",
        "event_zone_weight": 1.0,
        "half_rate": False,
        "hidden_penalty": False,
    }

    # Calibrated TrackNetV3 cost_factor (0.5x) keeps a 12-epoch round on ~12.6k train frames
    # comfortably below the default $2.00 per-batch guardrail.
    from pb_tokei.cloud.ball_architectures import ARCHITECTURES, TRACKNETV3

    tn_cost = check_budget(
        12_569,
        3_751,
        5_122 + 2_567,
        CloudGuardrails().max_batch_cost_usd,
        cost_factor=ARCHITECTURES[TRACKNETV3].cost_factor,
        reference=5_122 + 2_567,
        epochs=12,
    )
    assert tn_cost < 1.25

    monkeypatch.setattr(ball_round, "load_cloud_guardrails", CloudGuardrails)
    args = [
        "ball-labels",
        "round",
        "--db",
        str(round_db),
        "--test-tournament",
        "Brisbane",
        "--architecture",
        "tracknetv3",
        "--loss",
        "wbce",
        "--sigma",
        "2.5",
        "--augment",
        "--lr-schedule",
        "cosine",
        "--epochs",
        "12",
        "--event-zone-weight",
        "2.0",
        "--dry-run",
    ]
    assert main(args) == 0
    plain = capsys.readouterr().out
    assert "Estimated L4 GPU cost for tracknetv3" in plain
    assert "train at 60 and 30 fps" not in plain

    runs = []
    monkeypatch.setattr(modal_training, "run", lambda *run, **_: runs.append(run[2]))
    assert main(args) == main([*args, "--hidden-penalty"]) == 0
    assert [options.hidden_penalty for options in runs] == [False, True]
    monkeypatch.undo()
    monkeypatch.setattr(ball_round, "load_cloud_guardrails", CloudGuardrails)
    capsys.readouterr()

    assert main([*args, "--half-rate"]) == 0
    halved = capsys.readouterr().out
    train = re.search(r"^train: \d+ clips, (\d+) frames", halved, re.MULTILINE)
    assert train is not None
    train_frames = int(train[1])
    assert f"train at 60 and 30 fps: {2 * train_frames} frames" in halved
