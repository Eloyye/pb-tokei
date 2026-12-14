import json
from contextlib import nullcontext
from dataclasses import replace

import pytest
from fake_cloud import FakeObjectStore
from modal.exception import Error as ModalError

from pb_tokei import main
from pb_tokei.ball_labels import (
    BallLabel,
    ImagePoint,
    LabelClip,
    LabelledClip,
    LabelSource,
    LabelState,
    Split,
)
from pb_tokei.ball_tracking import SOLVER_PARAMS, solve_segment_ball
from pb_tokei.cloud import modal_training
from pb_tokei.cloud.ball_diagnosis import diagnose, is_turn, without_jump_rule
from pb_tokei.cloud.ball_round import TrainingClip
from pb_tokei.player_vision import DeviceKind
from pb_tokei.rally_log import CameraView
from pb_tokei.vision_tasks.ball import BallPoint, SegmentBall

SHA = "c" * 64
OTHER_SHA = "e" * 64
TRAY = [0.2, 0.2, 0.9]


def _label(frame: int, x: float | None, source: LabelSource = LabelSource.CHANGED) -> BallLabel:
    if x is None:
        return BallLabel(frame, LabelState.ABSENT, None, LabelSource.CHANGED, None, None)
    return BallLabel(frame, LabelState.VISIBLE, ImagePoint(x, 0.5), source, None, None)


def _clip(labels: list[BallLabel]) -> TrainingClip:
    clip = LabelClip(0, len(labels) - 1, CameraView.SIDELINE)
    return TrainingClip("aaaaaaaaaaaa_0", "key", 0, LabelledClip(clip, tuple(labels)), Split.TEST)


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
    view = diagnose([_clip(labels)], _replay(peaks))["views"]["sideline"]["trained"]
    assert view["outcomes"] == {
        "static_decoy": 10,
        "hit": 3,
        "misplaced": 1,
        "miss": 1,
        "quiet": 1,
        "false_alarm": 1,
    }
    assert view["decoy_ball"] == {"ball_above_threshold": 6, "ball_below_threshold": 4}
    assert view["scores"]["raw"]["hits"] == 3
    assert view["scores"]["spots_masked_raw"]["hits"] == 9
    assert view["lag"]["0"] == 3


def test_a_spot_below_ten_errors_is_not_a_decoy():
    labels = [_label(i, _x(i)) for i in range(9)]
    view = diagnose([_clip(labels)], _replay([[TRAY]] * 9))["views"]["sideline"]["trained"]
    assert view["outcomes"] == {"misplaced": 9}


def test_off_label_counts_split_filled_frames_that_repeat():
    labels = [_label(0, 0.4), _label(1, 0.45, LabelSource.INTERPOLATED), _label(2, 0.5)]
    peaks = [[[0.4, 0.5, 0.9]], [[0.4, 0.5, 0.9]], [[0.5, 0.5, 0.9]]]
    report = diagnose([_clip(labels)], _replay(peaks, [False, True, False]))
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
    view = diagnose([_clip(labels)], _replay(peaks))["views"]["sideline"]["trained"]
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
        diagnose([_clip([_label(0, 0.4)])], _replay([[], []]))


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
        monkeypatch.setattr(modal_training, "plan_round", lambda *_: self.plan)
        monkeypatch.setattr(modal_training, "upload_clips", lambda *_: None)
        monkeypatch.setattr(modal_training, "replay", self)
        monkeypatch.setattr(modal_training.app, "run", lambda: nullcontext())
        monkeypatch.setattr(modal_training.R2ObjectStore, "from_settings", lambda: store)

    def remote(self, clips, sha256):
        self.sent.append((clips, sha256))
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


def test_command_replays_the_test_clips_once(command):
    assert command() == command() == 0
    assert command.sent == [([command.item], SHA)]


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
    ("sha", "message"), [("d" * 64, "No round checkpoint"), ("387f9fba", "full sha256")]
)
def test_bad_checkpoint_stops_before_the_gpu(command, capsys, sha, message):
    assert command(sha) == 1
    assert message in capsys.readouterr().err
    assert command.sent == []


def test_modal_failure_is_reported_and_caches_nothing(command, capsys):
    command.error = ModalError("worker stopped")
    assert command() == 1
    assert "Cloud replay failed" in capsys.readouterr().err
    assert list(command.cache.rglob("replay-*.json")) == []
