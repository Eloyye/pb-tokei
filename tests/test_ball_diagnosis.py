import json
from contextlib import nullcontext
from dataclasses import replace

import pytest
from botocore.exceptions import EndpointConnectionError
from fake_cloud import FakeObjectStore
from modal.exception import Error as ModalError

from pb_tokei import main
from pb_tokei.ball_labels import (
    BallLabel,
    BallMark,
    ImagePoint,
    LabelClip,
    LabelledClip,
    LabelSource,
    LabelState,
    Split,
)
from pb_tokei.ball_tracking import LAYER2_METHOD_VERSION, SOLVER_PARAMS, solve_segment_ball
from pb_tokei.cloud import modal_training
from pb_tokei.cloud.ball_diagnosis import (
    diagnose,
    is_turn,
    print_diagnosis,
    report_differences,
    without_jump_rule,
)
from pb_tokei.cloud.ball_round import ScoreboardBox, TrainingClip
from pb_tokei.player_vision import DeviceKind
from pb_tokei.rally_log import CameraView
from pb_tokei.vision_tasks.ball import BallPoint, SegmentBall

SHA = "c" * 64
OTHER_SHA = "e" * 64
TRAY = [0.2, 0.2, 0.9]
VIDEO = "a" * 64
BOX = {"left": 0.0, "top": 0.0, "right": 0.25, "bottom": 0.2}
AT_0_5 = {"baseline": 0.5, "trained": 0.5}


def _label(frame: int, x: float | None, source: LabelSource = LabelSource.CHANGED) -> BallLabel:
    if x is None:
        return BallLabel(frame, LabelState.ABSENT, None, LabelSource.CHANGED, None, None)
    return BallLabel(frame, LabelState.VISIBLE, ImagePoint(x, 0.5), source, None, None)


def _clip(labels: list[BallLabel]) -> TrainingClip:
    clip = LabelClip(0, len(labels) - 1, CameraView.SIDELINE)
    key = f"footage/{VIDEO}/0-9.mp4"
    return TrainingClip("aaaaaaaaaaaa_0", key, 0, LabelledClip(clip, tuple(labels)), Split.TEST)


def _replay(peaks: list, repeated: list[bool] | None = None) -> dict:
    return {
        "sha256": {"trained": SHA},
        "peaks": {"trained": {"aaaaaaaaaaaa_0": peaks}},
        "repeated": {"aaaaaaaaaaaa_0": repeated or [False] * len(peaks)},
    }


def _x(i: int) -> float:
    return 0.4 + i * 0.01


def test_separates_a_recurring_decoy_from_other_errors():
    labels = [_label(i, _x(i)) for i in range(15)] + [_label(15, None), _label(16, None)]
    peaks = [[[_x(i), 0.5, 0.9]] for i in range(15)] + [[], [[0.9, 0.9, 0.8]]]
    for i in range(10):
        peaks[i] = [TRAY, [_x(i), 0.5, 0.8 if i < 6 else 0.3]]
    peaks[12] = [[_x(12), 0.6, 0.9]]
    peaks[13] = [[_x(13), 0.5, 0.4]]
    view = diagnose([_clip(labels)], _replay(peaks), AT_0_5)["views"]["sideline"]["trained"]
    assert view["outcomes"] == {
        "static_decoy": 10,
        "hit": 3,
        "misplaced": 1,
        "miss": 1,
        "quiet": 1,
        "false_alarm": 1,
    }
    assert view["ball_peak"] == {
        "static_decoy_ball_above_threshold": 6,
        "static_decoy_ball_below_threshold": 4,
        "misplaced_no_ball_peak": 1,
        "miss_ball_below_threshold": 1,
    }
    assert view["spot_vs_ball"] == {
        "102.4,57.6": {
            "frames": 10,
            "spot_higher": 10,
            "median_spot_confidence": 0.9,
            "median_ball_confidence": 0.8,
        }
    }
    assert view["scores"]["raw"]["hits"] == 3
    assert view["scores"]["spots_masked_raw"]["hits"] == 9
    assert view["lag"]["0"] == 3


def test_a_spot_below_ten_errors_is_not_a_decoy():
    labels = [_label(i, _x(i)) for i in range(9)]
    view = diagnose([_clip(labels)], _replay([[TRAY]] * 9), AT_0_5)["views"]["sideline"]["trained"]
    assert view["outcomes"] == {"misplaced": 9}


def test_spot_vs_ball_keeps_spots_apart_and_counts_the_frames_the_ball_wins():
    other = [0.2, 0.8, 0.95]
    labels = [_label(i, _x(i)) for i in range(24)]
    peaks = [[TRAY, [_x(i), 0.5, 0.7]] for i in range(10)]
    peaks += [[[_x(i), 0.5, 0.95], TRAY] for i in range(10, 14)]
    peaks += [[other, TRAY, [_x(i), 0.5, 0.7]] for i in range(14, 24)]
    view = diagnose([_clip(labels)], _replay(peaks), AT_0_5)["views"]["sideline"]["trained"]
    assert view["outcomes"] == {"static_decoy": 20, "hit": 4}
    won = {spot: (v["frames"], v["spot_higher"]) for spot, v in view["spot_vs_ball"].items()}
    assert sorted(won.values()) == [(10, 10), (24, 20)]


def test_off_label_counts_split_filled_frames_that_repeat():
    labels = [_label(0, 0.4), _label(1, 0.45, LabelSource.INTERPOLATED), _label(2, 0.5)]
    peaks = [[[0.4, 0.5, 0.9]], [[0.4, 0.5, 0.9]], [[0.5, 0.5, 0.9]]]
    report = diagnose([_clip(labels)], _replay(peaks, [False, True, False]), AT_0_5)
    assert report["views"]["sideline"]["trained"]["off_label"] == {
        "keyframe_new_frame": 2,
        "filled_repeated_frame": 1,
        "filled_repeated_frame_off": 1,
    }
    (frame,) = report["frames"]
    assert (frame["frame"], frame["outcome"], frame["label_source"]) == (
        1,
        "misplaced",
        "interpolated",
    )


def test_isolates_what_the_jump_rule_changes():
    labels = [_label(i, 0.2 + i * 0.02) for i in range(7)]
    peaks = [[[0.2 + i * 0.02, 0.5, 0.9]] for i in range(7)]
    peaks[3] = [[0.26, 0.56, 0.99]]
    view = diagnose([_clip(labels)], _replay(peaks), AT_0_5)["views"]["sideline"]["trained"]
    assert view["rule"] == {"changed": 1, "helped": 1}
    assert view["scores"]["previous_solver"]["hits"] == 6
    assert view["scores"]["jump_rule_solver"]["hits"] == 7
    assert view["tracked"]["interpolated_hits"] == 1


def test_solver_without_the_rule_follows_the_spike():
    points = [BallPoint(0.2 + i * 0.02, 0.5, 0.9) for i in range(7)]
    points[3] = BallPoint(0.26, 0.56, 0.99)
    segment = SegmentBall(0, 6, "fake", tuple(points), DeviceKind.CPU)
    params = without_jump_rule(SOLVER_PARAMS[CameraView.MAIN])
    spike = solve_segment_ball(segment, params=params).points[3]
    assert spike and spike.y == 0.56
    smooth = solve_segment_ball(segment).points[3]
    assert smooth and smooth.y == pytest.approx(0.5)


def test_turns_need_a_sharp_bend_between_moving_stretches():
    there_and_back = [_label(i, 0.4 + 0.02 * min(i, 8 - i)) for i in range(9)]
    assert is_turn(there_and_back, 4)
    assert not is_turn([_label(i, 0.4 + 0.02 * i) for i in range(9)], 4)
    assert not is_turn([_label(i, 0.4) for i in range(9)], 4)
    assert not is_turn(there_and_back, 1)


def test_rejects_predictions_for_other_frames():
    with pytest.raises(ValueError, match="different frames"):
        diagnose([_clip([_label(0, 0.4)])], _replay([[], []]), AT_0_5)


def _published(**scores) -> dict:
    """A round report whose counts are `clips, hits, detections, visible` by series."""
    keys = ("clips", "hits", "detections", "visible")
    return {
        "sha256": SHA,
        "layer2_version": LAYER2_METHOD_VERSION,
        "trained": {
            "sideline": {name: dict(zip(keys, v, strict=True)) for name, v in scores.items()}
        },
    }


def test_report_differences_name_the_series_that_changed():
    labels = [_label(i, _x(i)) for i in range(12)]
    diagnosis = diagnose([_clip(labels)], _replay([[[_x(i), 0.5, 0.9]] for i in range(12)]), AT_0_5)
    same = _published(raw=(1, 12, 12, 12), tracked=(1, 12, 12, 12))
    assert report_differences(diagnosis, same) == []
    (raw,) = report_differences(diagnosis, _published(raw=(1, 11, 12, 12), tracked=(1, 12, 12, 12)))
    assert raw.startswith("trained sideline raw")
    older_solver = _published(raw=(1, 12, 12, 12), tracked=(1, 0, 0, 12)) | {"layer2_version": 1}
    assert report_differences(diagnosis, older_solver) == []
    assert report_differences(diagnosis, same | {"trained": {}}) == [
        "trained sideline: not in the round report"
    ]


class _Command:
    """`ball-labels diagnose` with fakes for the databases, R2 and Modal."""

    def __init__(self, tmp_path, monkeypatch) -> None:
        self.item = _clip([_label(i, _x(i)) for i in range(12)])
        self.plan = {tmp_path / "v.mp4": [self.item, replace(self.item, split=Split.TRAIN)]}
        self.sent: list[tuple] = []
        self.error: Exception | None = None
        self.cache = tmp_path / ".pb-tokei-cache" / "ball-rounds"
        self.db = tmp_path / "training.duckdb"
        self.db.touch()
        store = FakeObjectStore()
        for sha in (SHA, OTHER_SHA):
            store.put(f"ball-training/{sha}/weights.pth", b"weights")
            report = _published(raw=(1, 0, 12, 12), tracked=(1, 0, 12, 12)) | {"sha256": sha}
            store.put(f"ball-training/{sha}/report.json", json.dumps(report).encode())
        monkeypatch.setattr(modal_training, "plan_round", lambda *_: self.plan)
        monkeypatch.setattr(modal_training, "upload_clips", lambda *_: None)
        monkeypatch.setattr(modal_training, "replay", self)
        monkeypatch.setattr(modal_training.app, "run", lambda: nullcontext())
        monkeypatch.setattr(modal_training.R2ObjectStore, "from_settings", lambda: store)

    def remote(self, clips, sha256, scoreboards):
        self.sent.append((clips, sha256, scoreboards))
        if self.error:
            raise self.error
        return _replay([[TRAY]] * 12) | {"sha256": {"trained": sha256}}

    def __call__(self, sha: str = SHA, *extra: str) -> int:
        args = ["ball-labels", "diagnose", "--db", str(self.db), "--test-tournament", "Example"]
        return main([*args, "--checkpoint", sha, *extra])


@pytest.fixture
def command(tmp_path, monkeypatch) -> _Command:
    return _Command(tmp_path, monkeypatch)


def test_command_prints_counts_and_keeps_frames_in_the_private_report(command, capsys):
    assert command() == 0
    out = capsys.readouterr().out
    assert "static_decoy 12" in out
    assert command.item.id not in out
    report = json.loads((command.cache / SHA / "diagnosis.json").read_text())
    assert len(report["frames"]) == 12


def test_command_checks_the_replay_against_the_round_report(command, capsys):
    assert command() == 0
    assert "Difference from the round report: none" in capsys.readouterr().out
    path = command.cache / SHA / "report.json"
    path.write_text(json.dumps(_published(raw=(1, 3, 12, 12), tracked=(1, 0, 12, 12))))
    assert command() == 0
    assert "trained sideline raw: clips, hits" in capsys.readouterr().out
    assert len(json.loads((command.cache / SHA / "diagnosis.json").read_text())["differences"]) == 1


def test_command_counts_detections_at_the_rounds_own_threshold(command):
    assert command() == 0
    path = command.cache / SHA / "report.json"
    report = json.loads(path.read_text())
    diagnosis = command.cache / SHA / "diagnosis.json"
    for threshold, detections in ((0.85, 12), (0.95, 0)):
        path.write_text(json.dumps(report | {"selected": {"epoch": 2, "threshold": threshold}}))
        assert command() == 0
        scores = json.loads(diagnosis.read_text())["views"]["sideline"]["trained"]["scores"]
        assert scores["raw"]["detections"] == detections


def test_command_replays_the_test_clips_once(command):
    assert command() == command() == 0
    assert command.sent == [([command.item], SHA, None)]


def test_command_blanks_the_boxes_the_round_blanked(command, capsys):
    assert command() == 0
    path = command.cache / SHA / "report.json"
    report = json.loads(path.read_text())

    def blanked(box: dict) -> None:
        path.write_text(json.dumps(report | {"options": {"scoreboards": {VIDEO: box}}}))

    blanked(BOX)
    assert command() == command() == 0
    blanked(BOX | {"right": 0.3})
    assert command() == 0
    boxes = [scoreboards and scoreboards[VIDEO] for _, _, scoreboards in command.sent]
    assert boxes == [None, ScoreboardBox(**BOX), ScoreboardBox(**BOX | {"right": 0.3})]
    blanked(BOX | {"bottom": 0.6, "right": 0.6})
    assert command() == 1
    assert "covers the ball" in capsys.readouterr().err
    assert len(command.sent) == 3


def test_command_replays_again_for_other_clips_checkpoints_or_settings(command, monkeypatch):
    assert command() == command(OTHER_SHA) == 0
    for group in command.plan.values():
        group.append(replace(command.item, key="another"))
    assert command() == 0
    monkeypatch.setattr(modal_training, "REPLAY_SETTINGS", ("changed",))
    assert command() == 0
    assert len(command.sent) == 4


def test_command_refuses_a_cached_replay_of_another_checkpoint(command, capsys):
    assert command() == 0
    (path,) = (command.cache / SHA).glob("replay-*.json")
    path.write_text(json.dumps(_replay([[TRAY]] * 12) | {"sha256": {"trained": OTHER_SHA}}))
    assert command() == 1
    assert "another checkpoint" in capsys.readouterr().err


def test_dry_run_sends_nothing(command):
    assert command(SHA, "--dry-run") == 0
    assert command.sent == []


@pytest.mark.parametrize(
    ("sha", "message"), [("d" * 64, "No round report"), ("387f9fba", "full sha256")]
)
def test_bad_checkpoint_stops_before_the_gpu(command, capsys, sha, message):
    assert command(sha) == 1
    assert message in capsys.readouterr().err
    assert command.sent == []


def test_missing_weights_stop_before_the_gpu(command, capsys):
    path = command.cache / ("d" * 64) / "report.json"
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps({"sha256": "d" * 64}))
    assert command("d" * 64) == 1
    assert "No round checkpoint" in capsys.readouterr().err
    assert command.sent == []


def test_modal_failure_is_reported_and_caches_nothing(command, capsys):
    command.error = ModalError("worker stopped")
    assert command() == 1
    assert "Cloud replay failed" in capsys.readouterr().err
    assert list(command.cache.rglob("replay-*.json")) == []


def _round_report(sha: str, seed: int, **settings) -> dict:
    score = {"raw": {"f1": 0.5}, "tracked": {"f1": 0.75}}
    return {
        "sha256": sha,
        "test_tournament": "Example",
        "radius_px": 4,
        "clips": {"train": ["a_0"], "test": ["b_0"]},
        "settings": {
            "seed": seed,
            "decoy_windows": 0,
            "epoch_bce": [70.0, 44.0, 41.5],
            "fit_seconds": float(seed),
            "learning_rate": 1e-4,
        }
        | settings,
        "trained": {"main": score},
    }


@pytest.fixture
def compare(tmp_path, monkeypatch):
    store = FakeObjectStore()
    sent: list[list[str]] = []

    class Remote:
        @staticmethod
        def remote(shas):
            sent.append(shas)
            stats = dict.fromkeys(
                [f"bn_mean_shift_{p}" for p in ("p50", "p95")]
                + [f"bn_var_ratio_{p}" for p in ("p5", "p50", "p95")],
                1.0,
            )
            return [{"from": "baseline", "to": shas[0], "weight_change": 0.05} | stats]

    monkeypatch.setattr(modal_training, "compare", Remote)
    monkeypatch.setattr(modal_training.app, "run", lambda: nullcontext())
    monkeypatch.setattr(modal_training.R2ObjectStore, "from_settings", lambda: store)
    db = tmp_path / "training.duckdb"
    db.touch()

    def run(*reports: dict) -> tuple[int, list[list[str]]]:
        for r in reports:
            if "missing" in r:
                continue
            store.put(f"ball-training/{r['sha256']}/report.json", json.dumps(r).encode())
        flags = [arg for r in reports for arg in ("--checkpoint", r["sha256"])]
        return main(["ball-labels", "compare", "--db", str(db), *flags]), sent

    return run


def test_compare_prints_each_round_and_its_change(compare, capsys):
    code, sent = compare(_round_report(SHA, 294), _round_report(OTHER_SHA, 295, decoy_windows=9))
    assert code == 0
    assert sent == [[SHA, OTHER_SHA]]
    out = capsys.readouterr().out
    assert "seed 294, 0 decoy windows: BCE 70.00 / 44.00 / 41.50" in out
    assert "seed 295, 9 decoy windows" in out
    assert "baseline to cccccccc: weights 5.00%" in out

    r1 = _round_report("1" * 64, 294, loss="wbce", epoch_loss=[12.34, 6.78])
    r2 = _round_report("2" * 64, 295, loss="wbce", epoch_loss=[11.00, 5.50])
    r1["settings"].pop("epoch_bce")
    r2["settings"].pop("epoch_bce")
    code, _ = compare(r1, r2)
    assert code == 0
    wbce_out = capsys.readouterr().out
    assert "WBCE 12.34 / 6.78" in wbce_out
    assert "WBCE 11.00 / 5.50" in wbce_out


def test_compare_refuses_rounds_trained_differently(compare, capsys):
    code, sent = compare(_round_report(SHA, 294), _round_report(OTHER_SHA, 295, learning_rate=1e-3))
    assert code == 1
    assert "differ in learning_rate" in capsys.readouterr().err
    assert sent == []


def test_compare_refuses_a_setting_only_a_later_round_has(compare, capsys):
    code, sent = compare(_round_report(SHA, 294), _round_report(OTHER_SHA, 295, warmup_steps=100))
    assert code == 1
    assert "differ in warmup_steps" in capsys.readouterr().err
    assert sent == []


def test_compare_refuses_rounds_that_blanked_different_boxes(compare, capsys):
    blanked = _round_report(OTHER_SHA, 295) | {"options": {"scoreboards": {VIDEO: BOX}}}
    code, sent = compare(_round_report(SHA, 294), blanked)
    assert code == 1
    assert "differ in scoreboards" in capsys.readouterr().err
    assert sent == []


def test_compare_accepts_rounds_from_different_gpus(compare):
    code, _ = compare(_round_report(SHA, 294, gpu="L4"), _round_report(OTHER_SHA, 295, gpu="A10"))
    assert code == 0


def test_compare_needs_each_rounds_report(compare, capsys):
    code, sent = compare(_round_report(SHA, 294), {"sha256": OTHER_SHA, "missing": True})
    assert code == 1
    assert f"No round report for {OTHER_SHA}" in capsys.readouterr().err
    assert sent == []


def test_load_report_reads_r2_once(tmp_path, monkeypatch):
    store = FakeObjectStore()
    store.put(f"ball-training/{SHA}/report.json", json.dumps(_round_report(SHA, 294)).encode())
    monkeypatch.setattr(modal_training.R2ObjectStore, "from_settings", lambda: store)
    db = tmp_path / "training.duckdb"
    first = modal_training.load_report(db, SHA)
    monkeypatch.setattr(
        modal_training.R2ObjectStore, "from_settings", lambda: pytest.fail("Read R2 again")
    )
    assert modal_training.load_report(db, SHA) == first


def test_load_report_refuses_another_rounds_report(tmp_path):
    db = tmp_path / "training.duckdb"
    path = tmp_path / ".pb-tokei-cache" / "ball-rounds" / SHA / "report.json"
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps(_round_report(OTHER_SHA, 294)))
    with pytest.raises(ValueError, match="describes another checkpoint"):
        modal_training.load_report(db, SHA)


def test_load_report_explains_an_r2_failure(tmp_path, monkeypatch):
    class Offline:
        def get(self, key: str) -> bytes:
            raise EndpointConnectionError(endpoint_url="https://r2.example")

    monkeypatch.setattr(modal_training.R2ObjectStore, "from_settings", Offline)
    with pytest.raises(RuntimeError, match="Could not read the round report"):
        modal_training.load_report(tmp_path / "training.duckdb", SHA)


def test_diagnose_passes_tracknetv3_architecture_to_replay_and_separates_cache(
    tmp_path, monkeypatch
):
    item = _clip([_label(i, _x(i)) for i in range(12)])
    plan = {tmp_path / "v.mp4": [item]}
    sent: list[tuple] = []
    cache = tmp_path / ".pb-tokei-cache" / "ball-rounds"
    db = tmp_path / "training.duckdb"
    db.touch()
    store = FakeObjectStore()
    store.put(f"ball-training/{SHA}/weights.pth", b"weights")
    report = _published(raw=(1, 0, 12, 12), tracked=(1, 0, 12, 12)) | {
        "sha256": SHA,
        "architecture": "tracknetv3",
    }
    store.put(f"ball-training/{SHA}/report.json", json.dumps(report).encode())

    class Remote:
        @staticmethod
        def remote(clips, sha256, scoreboards, architecture="wasb-sbdt"):
            sent.append((sha256, architecture))
            return _replay([[TRAY]] * 12) | {
                "sha256": {"trained": sha256},
                "architecture": architecture,
            }

    monkeypatch.setattr(modal_training, "plan_round", lambda *_: plan)
    monkeypatch.setattr(modal_training, "upload_clips", lambda *_: None)
    monkeypatch.setattr(modal_training, "replay", Remote)
    monkeypatch.setattr(modal_training.app, "run", lambda: nullcontext())
    monkeypatch.setattr(modal_training.R2ObjectStore, "from_settings", lambda: store)

    args = ["ball-labels", "diagnose", "--db", str(db), "--test-tournament", "Example"]
    assert main([*args, "--checkpoint", SHA]) == 0
    assert sent == [(SHA, "tracknetv3")]
    first_cache = list((cache / SHA).glob("replay-*.json"))
    assert len(first_cache) == 1

    # Re-running reuses the TrackNetV3 cache without another Modal call.
    assert main([*args, "--checkpoint", SHA]) == 0
    assert len(sent) == 1

    # A WASB report for the same clips gets a distinct replay cache key.
    report_path = cache / SHA / "report.json"
    report_path.write_text(json.dumps(report | {"architecture": "wasb-sbdt"}))
    assert main([*args, "--checkpoint", SHA]) == 0
    assert sent == [(SHA, "tracknetv3"), (SHA, "wasb-sbdt")]
    assert len(list((cache / SHA).glob("replay-*.json"))) == 2


def test_diagnose_scores_topk_and_hysteresis_with_event_zone_and_absent(capsys):
    # 16-frame clip: visible 0..13 with a contact at frame 7, absent 14..15.
    # Frames 4..10 dip below threshold (0.20) to 0.12 so single-peak splits and drops them,
    # while hysteresis bridges all 7 frames without firing on the absent tail.
    labels = [
        BallLabel(
            i,
            LabelState.VISIBLE,
            ImagePoint(0.15 + i * 0.02, 0.50),
            LabelSource.CHANGED,
            None,
            None,
            mark=BallMark.CONTACT if i == 7 else None,
        )
        for i in range(14)
    ] + [_label(14, None), _label(15, None)]
    clip = LabelClip(0, 15, CameraView.MAIN)
    labelled = LabelledClip(clip, tuple(labels), events_checked=True)
    item = TrainingClip("aaaaaaaaaaaa_0", f"footage/{VIDEO}/0-15.mp4", 0, labelled, Split.TEST)
    peaks = [[[0.15 + i * 0.02, 0.50, 0.12 if 4 <= i <= 10 else 0.80]] for i in range(14)] + [
        [[0.85, 0.85, 0.90]],
        [],
    ]
    report = diagnose([item], _replay(peaks), {"trained": 0.20})
    view = report["views"]["main"]["trained"]
    assert view["scores"]["jump_rule_solver"]["hits"] == 7
    assert (
        view["scores"]["topk_solver"]["hits"],
        view["scores"]["topk_solver"]["detections"],
        view["scores"]["topk_solver"]["visible"],
    ) == (7, 7, 14)
    assert view["scores"]["hysteresis_bridge_solver"]["hits"] == 14
    assert view["scores"]["hysteresis_topk_solver"]["hits"] == 14
    assert (
        view["event_zone"]["jump_rule_solver"]["hits"],
        view["event_zone"]["jump_rule_solver"]["detections"],
        view["event_zone"]["jump_rule_solver"]["visible"],
    ) == (0, 0, 7)
    assert (
        view["event_zone"]["hysteresis_bridge_solver"]["hits"],
        view["event_zone"]["hysteresis_bridge_solver"]["detections"],
        view["event_zone"]["hysteresis_bridge_solver"]["visible"],
    ) == (7, 7, 7)
    assert view["event_zone"]["hysteresis_topk_solver"]["hits"] == 7
    assert view["absent"]["raw"] == {"frames": 2, "fp": 1, "fp_rate": 0.5}
    assert view["absent"]["hysteresis_bridge_solver"] == {"frames": 2, "fp": 0, "fp_rate": 0.0}
    assert view["absent"]["hysteresis_topk_solver"] == {"frames": 2, "fp": 0, "fp_rate": 0.0}
    assert view["below_threshold"] == {"conf_0.12_plus": 7, "long_gap": 7}
    assert view["hysteresis_vs_jump"] == {"gained_hits": 7}

    print_diagnosis(report)
    out = capsys.readouterr().out
    assert "hysteresis_bridge_solver" in out
    assert "hysteresis_topk_solver" in out
    assert "event_zone (±3f):" in out
    assert "absent (2f): raw 1 (50.0%)" in out

    # Unchecked clip with no absent frames omits both event_zone and absent sections.
    plain_labels = tuple(_label(i, 0.2 + i * 0.02) for i in range(6))
    plain_item = TrainingClip(
        "aaaaaaaaaaaa_0",
        f"footage/{VIDEO}/0-5.mp4",
        0,
        LabelledClip(LabelClip(0, 5, CameraView.MAIN), plain_labels, events_checked=False),
        Split.TEST,
    )
    plain_peaks = [[[0.2 + i * 0.02, 0.50, 0.80]] for i in range(6)]
    plain_report = diagnose([plain_item], _replay(plain_peaks), {"trained": 0.20})
    plain_view = plain_report["views"]["main"]["trained"]
    assert "event_zone" not in plain_view
    assert "absent" not in plain_view
    print_diagnosis(plain_report)
    plain_out = capsys.readouterr().out
    assert "event_zone" not in plain_out
    assert "absent (" not in plain_out
