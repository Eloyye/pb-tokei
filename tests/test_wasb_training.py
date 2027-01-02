from __future__ import annotations

import hashlib
import io
import math
from dataclasses import replace

import numpy as np
import pytest
import torch
from fake_cloud import FakeObjectStore

from pb_tokei.ball_labels import (
    BallLabel,
    ImagePoint,
    LabelClip,
    LabelledClip,
    LabelSource,
    LabelState,
    Split,
)
from pb_tokei.cloud import wasb_training
from pb_tokei.cloud.ball_round import RoundOptions, ScoreboardBox, TrainingClip
from pb_tokei.cloud.wasb_training import (
    Window,
    blank_scoreboard,
    checkpoint_change,
    compare_checkpoints,
    heatmap_loss,
    repeated_frames,
    replay_checkpoints,
    run_round,
    windows,
)
from pb_tokei.vision_tasks.ball import (
    INPUT_HEIGHT,
    INPUT_WIDTH,
    BallPoint,
    Candidates,
    heatmap_candidates,
    preprocess_window,
)


def _label(frame: int, state: LabelState = LabelState.VISIBLE) -> BallLabel:
    point = None if state is LabelState.ABSENT else ImagePoint(0.25, 0.75)
    return BallLabel(frame, state, point, LabelSource.CHANGED, None, None)


@pytest.mark.parametrize(
    ("count", "last_images", "last_labels"),
    [
        (1, [0, 0, 0], [0, None, None]),
        (2, [0, 1, 1], [0, 1, None]),
        (3, [0, 1, 2], [0, 1, 2]),
        (4, [1, 2, 3], [None, None, 3]),
        (5, [2, 3, 4], [None, 3, 4]),
    ],
)
def test_tail_matches_inference_and_supervises_each_frame_once(count, last_images, last_labels):
    frames = [np.full((18, 32, 3), i, np.uint8) for i in range(count)]
    labels = [_label(i) for i in range(count)]
    result = list(windows("clip", enumerate(frames), labels))
    assert [label for w in result for label in w.labels if label is not None] == labels
    assert [label.frame if label else None for label in result[-1].labels] == last_labels
    expected = preprocess_window([frames[i] for i in last_images])
    np.testing.assert_array_equal(result[-1].images, expected)


def test_rejects_misaligned_frames():
    with pytest.raises(ValueError):
        list(windows("clip", [(7, np.zeros((18, 32, 3), np.uint8))], [_label(8)]))


def test_occluded_even_with_an_estimate_and_repeated_context_have_no_loss():
    labels = (_label(0), _label(1, LabelState.OCCLUDED), None)
    w = Window("clip", np.empty(0), 1920, 1080, labels)
    logits = torch.full((1, 3, INPUT_HEIGHT, INPUT_WIDTH), -10.0)
    initial = heatmap_loss(logits, [w]).item()
    logits[:, 1:] = 10
    assert heatmap_loss(logits, [w]).item() == initial
    logits[0, 0, 216, 128] = 10
    assert heatmap_loss(logits, [w]).item() < initial


def _clip_of(states: str, *, estimate: ImagePoint | None = None) -> TrainingClip:
    """A clip with one label per letter: `v` is visible, moving 16 input pixels right a frame,
    `h` is hidden and `a` is absent."""
    labels = []
    for i, letter in enumerate(states):
        state = {"v": LabelState.VISIBLE, "h": LabelState.OCCLUDED, "a": LabelState.ABSENT}[letter]
        point = {"v": ImagePoint((64 + 16 * i) / INPUT_WIDTH, 0.5), "h": estimate, "a": None}[
            letter
        ]
        labels.append(BallLabel(10 + i, state, point, LabelSource.CHANGED, None, None))
    labelled = LabelledClip(LabelClip(10, 9 + len(labels)), tuple(labels))
    return TrainingClip("clip", "footage/x/0.mp4", 0, labelled, Split.TRAIN)


def _discs(states: str, **kwargs) -> dict[int, tuple[float, float]]:
    """Each hidden frame's disc as its centre's input column and its radius."""
    discs = wasb_training._hidden_discs([_clip_of(states, **kwargs)]).get("clip", {})
    return {f: (round(p.x * INPUT_WIDTH, 3), radius) for f, (p, radius) in discs.items()}


def test_a_hidden_ball_is_placed_from_the_visible_labels_around_it():
    # Between two visible labels: on the line, in a disc that grows towards the middle of the gap.
    assert _discs("vhhhv") == {11: (80, 18), 12: (96, 24), 13: (112, 18)}
    # Seen on one side only, so it stays at that label in a disc that grows faster.
    assert _discs("vhh") == {11: (64, 22), 12: (64, 32)}
    assert _discs("hv") == {10: (80, 22)}
    # An absent frame ends the search: the ball left the picture there.
    assert _discs("vahv") == {12: (112, 22)}
    assert _discs("ahha") == _discs("hh") == {}
    # The label's own estimate wins over the line.
    assert _discs("vhv", estimate=ImagePoint(0.5, 0.5)) == {11: (256, 18)}
    # Nothing is guessed further from a visible label than the distances were measured.
    assert sorted(_discs("v" + "h" * 25)) == list(range(11, 31))


@pytest.mark.parametrize("loss_name", ["bce", "wbce"])
def test_hidden_penalty_punishes_detections_only_away_from_the_hidden_ball(loss_name):
    item = _clip_of("vhv")
    w = Window("clip", np.empty(0), 1920, 1080, item.labelled.labels)
    discs = wasb_training._hidden_discs([item])

    def loss(peak: tuple[int, int] | None, hidden) -> float:
        logits = torch.full((1, 3, INPUT_HEIGHT, INPUT_WIDTH), -10.0)
        if peak is not None:
            logits[0, 1, peak[1], peak[0]] = 10
        params = wasb_training._target_params([w], "cpu", hidden)
        return heatmap_loss(logits, [w], loss_name=loss_name, target_params=params).item()

    x, y = (round(v) for v in w.input_xy(discs["clip"][11][0]))
    shoe, paddle = (x + 30, y + 60), (x + 5, y - 5)
    assert loss(shoe, discs) > loss(None, discs)
    assert loss(paddle, discs) == loss(None, discs)
    assert loss((x + 17, y), discs) == loss(None, discs) < loss((x + 20, y), discs)
    # Off, a hidden frame teaches nothing anywhere.
    assert loss(shoe, None) == loss(None, None)


def test_augmentation_moves_the_hidden_disc_with_the_picture():
    import random

    h, w = 64, 96
    cx, cy, radius = 30.0, 22.0, 8.0
    images = torch.zeros((1, 9, h, w))
    rows, columns = torch.arange(h)[:, None], torch.arange(w)
    images[0, 3:6] = ((columns - cx).square() + (rows - cy).square() <= radius**2).float()
    params = torch.tensor([[[50.0, 40.0, 1, 1, 0], [cx, cy, 0, 1, radius], [0, 0, 0, 0, 0]]])
    sizes = set()
    for seed in range(40):
        out, moved = wasb_training.augment_batch(
            images, params, unit_scale=True, rng=random.Random(seed)
        )
        x, y, visible, supervised, spared = moved[0, 1].tolist()
        assert (visible, supervised) == (0, 1)
        assert moved[0, 2].tolist() == [0, 0, 0, 0, 0]
        bright = out[0, 3] - out[0, 0] > 0.5
        distance = ((columns - x).square() + (rows - y).square()).sqrt()
        assert bright.any()
        assert float(distance[bright].max()) <= spared + 1
        sizes.add(round(spared, 1))
    assert min(sizes) == radius < max(sizes) <= radius * 1.2


@pytest.mark.parametrize("hidden_penalty", [False, True])
def test_a_round_teaches_on_hidden_training_frames_only_when_asked(monkeypatch, hidden_penalty):
    train = _clip_of("vhv")
    clips = [train, *(replace(train, id=s.value, split=s) for s in (Split.VAL, Split.TEST))]
    seen = []

    def fit(net, data, options, **kwargs):
        seen.append(kwargs["hidden"])
        yield from _epochs(net, data, options)

    _fake_gpu(monkeypatch, None)
    monkeypatch.setattr(wasb_training, "_epochs", fit)
    monkeypatch.setattr(
        wasb_training, "_load", lambda _, items, __, step=1, arch=None: [(c, step) for c in items]
    )
    monkeypatch.setattr(
        wasb_training,
        "_peaks",
        lambda net, data: {
            c.id: [(BallPoint(0.5, 0.5, 0.9),)] * len(c.labelled.labels[::step]) for c, step in data
        },
    )
    _, report = run_round(clips, RoundOptions(epochs=1, hidden_penalty=hidden_penalty))
    assert [None if h is None else {c: list(d) for c, d in h.items()} for h in seen] == [
        {"clip": [11]} if hidden_penalty else None
    ]
    assert report["settings"]["hidden_penalty"] is hidden_penalty
    assert report["settings"]["hidden_frames_taught"] == int(hidden_penalty)


def test_training_reads_windows_whose_ball_is_hidden_throughout_only_with_their_discs(monkeypatch):
    item = _clip_of("vhhhhv")
    labels = item.labelled.labels
    images = np.zeros((9, 16, 16), np.float32)
    first = Window("clip", images, 16, 16, labels[:3])
    hidden_only = Window("clip", images, 16, 16, (*labels[2:4], None))
    batches = []
    real = wasb_training._target_params

    def spy(batch, device, hidden=None):
        batches.append(len(batch))
        return real(batch, device, hidden)

    monkeypatch.setattr(wasb_training, "_target_params", spy)
    for hidden in (None, wasb_training._hidden_discs([item])):
        net = torch.nn.Conv2d(9, 3, kernel_size=1)
        options = RoundOptions(epochs=1, augment=True)
        (loss,) = wasb_training._epochs(net, [first, hidden_only], options, hidden=hidden)
        assert math.isfinite(loss)
    assert batches == [1, 2]


def test_absent_ball_penalizes_detections():
    w = Window("clip", np.empty(0), 1920, 1080, (_label(0, LabelState.ABSENT), None, None))
    logits = torch.full((1, 3, 1, 1), -10.0)
    assert heatmap_loss(-logits, [w]) > heatmap_loss(logits, [w])


def test_training_target_matches_decoder_on_a_four_by_three_source():
    peak = np.zeros((INPUT_HEIGHT, INPUT_WIDTH), dtype=np.float32)
    peak[191, 75] = 1
    (point,) = heatmap_candidates(peak, 640, 480)
    label = BallLabel(
        0, LabelState.VISIBLE, ImagePoint(point.x, point.y), LabelSource.CHANGED, None, None
    )
    w = Window("clip", np.empty(0), 640, 480, (label, None, None))
    correct = torch.full((1, 3, INPUT_HEIGHT, INPUT_WIDTH), -10.0)
    correct[0, 0, 191, 75] = 10
    assert heatmap_loss(correct, [w]) < heatmap_loss(correct.roll(-1, dims=-2), [w])


def _window(width: int, height: int, state: LabelState = LabelState.VISIBLE) -> Window:
    frames = [np.full((height, width, 3), 200, np.uint8)] * 3
    (window,) = windows("clip", enumerate(frames), [_label(i, state) for i in range(3)])
    return window


@pytest.mark.parametrize(
    ("size", "rows", "columns"),
    [((1024, 576), (28, 59), (50, 155)), ((768, 576), (0, 30), (50, 155))],
)
def test_blanking_paints_the_mean_colour_on_the_box_in_every_frame(size, rows, columns):
    w = _window(*size)
    before = w.images.copy()
    blank_scoreboard(w, ScoreboardBox(0.1, 0.1, 0.3, 0.2))
    changed = w.images != before
    assert (w.images[changed] == 0).all()
    for channel in changed:
        ys, xs = np.nonzero(channel)
        assert (ys.min(), ys.max() + 1) == rows
        assert (xs.min(), xs.max() + 1) == columns
        assert channel[slice(*rows), slice(*columns)].all()


def test_blanking_a_box_outside_the_cropped_input_changes_nothing():
    w = _window(768, 576)
    before = w.images.copy()
    blank_scoreboard(w, ScoreboardBox(0.1, 0.01, 0.3, 0.05))
    np.testing.assert_array_equal(w.images, before)


def test_blanking_refuses_a_box_near_a_ball_at_the_frames_real_size():
    # Wider than 16:9, the frame fills fewer input rows, so a gap that measures 4.6 pixels at
    # 16:9 is 3.4 pixels here.
    w = _window(2048, 858)
    box = ScoreboardBox(0, 0, 1, 0.75 - 0.016)
    assert box.distance_px(ImagePoint(0.25, 0.75)) > 4
    with pytest.raises(ValueError, match="covers the ball labelled on frame 0 of clip"):
        blank_scoreboard(w, box)
    blank_scoreboard(_window(1920, 1080), box)


def test_blanking_reaches_the_frame_edges():
    w = _window(1920, 1080, LabelState.ABSENT)
    blank_scoreboard(w, ScoreboardBox(0, 0, 1, 1))
    assert not w.images.any()


class _Net:
    """Stands in for `WasbHRNet`: its one weight is the epoch it has trained to."""

    def __init__(self) -> None:
        self.epoch = 0

    def cuda(self):
        return self

    def to(self, **_):
        return self

    def state_dict(self):
        return {"epoch": torch.tensor(self.epoch)}

    def load_state_dict(self, state, strict=True):
        self.epoch = int(state["epoch"])


def _fake_gpu(monkeypatch, store) -> None:
    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(torch.cuda, "get_device_name", lambda: "fake")
    monkeypatch.setattr(wasb_training, "_net", lambda _arch: _Net())
    monkeypatch.setattr(wasb_training.ball, "ensure_weights", lambda *_: None)
    monkeypatch.setattr(wasb_training.ball, "load_checkpoint", lambda *_: None)
    monkeypatch.setattr(wasb_training.R2Config, "from_env", lambda: None)
    monkeypatch.setattr(wasb_training.R2ObjectStore, "from_config", lambda _: store)


def _epochs(net, data, options=wasb_training.DEFAULT_OPTIONS, **_kwargs):
    for epoch in range(1, options.epochs + 1):
        net.epoch = epoch
        yield 1 / epoch


def test_rounds_and_replays_blank_each_video_by_its_own_box(monkeypatch):
    videos = {"a" * 64: ScoreboardBox(0, 0, 0.25, 0.25), "b" * 64: ScoreboardBox(0.75, 0, 1, 0.25)}
    labelled = LabelledClip(LabelClip(0, 2), tuple(_label(i) for i in range(3)))
    clips = [
        TrainingClip(split.value, f"footage/{sha}/0-2.mp4", 0, labelled, split)
        for sha, split in (("a" * 64, Split.TRAIN), ("a" * 64, Split.VAL), ("b" * 64, Split.TEST))
    ]
    seen: dict[str, list[np.ndarray]] = {}

    class Store:
        def get(self, key):
            return b"clip"

    def see(net, data):
        peaks: dict[str, list[Candidates]] = {}
        for w in data:
            seen.setdefault(w.clip_id, []).append(w.images)
            for label in w.labels:
                if label:
                    peaks.setdefault(w.clip_id, []).append((BallPoint(0.5, 0.5, 0.9),))
        return peaks

    def fit(net, data, options=wasb_training.DEFAULT_OPTIONS, **_kwargs):
        see(net, data)
        yield from _epochs(net, data, options)

    frames = [np.full((288, 512, 3), 200, np.uint8)] * 3
    _fake_gpu(monkeypatch, Store())
    monkeypatch.setattr(wasb_training, "_heatmaps", lambda net, data: see(net, data) and [])
    monkeypatch.setattr(wasb_training, "_round_weights", lambda *_: b"weights")
    monkeypatch.setattr(wasb_training, "read_frames", lambda *_: enumerate(frames))
    monkeypatch.setattr(wasb_training, "_epochs", fit)
    monkeypatch.setattr(wasb_training, "_peaks", see)

    run_round(clips, RoundOptions(scoreboards=videos, epochs=1))
    for clip in ("train", "val"):
        for images in seen[clip]:
            assert not images[:, :72, :128].any()
            assert images[:, :72, 384:].all()
    # The trained, starting and shipped checkpoints each score the test windows at 60 and 30 fps.
    assert len(seen["test"]) == 6
    for images in seen["test"]:
        assert images[:, :72, :128].all()
        assert not images[:, :72, 384:].any()

    seen.clear()
    replay_checkpoints(clips, "c" * 64, videos)
    assert len(seen["train"]) == len(seen["test"]) == 2
    assert not any(images[:, :72, :128].any() for images in seen["train"])
    assert not any(images[:, :72, 384:].any() for images in seen["test"])

    seen.clear()
    run_round(clips, RoundOptions(epochs=1))
    assert all(images.all() for group in seen.values() for images in group)


def test_round_keeps_the_best_validation_epoch_and_scores_the_test_clips_at_its_threshold(
    monkeypatch,
):
    def clip(split: Split, frames: int) -> TrainingClip:
        labelled = LabelledClip(LabelClip(0, frames - 1), tuple(_label(i) for i in range(frames)))
        return TrainingClip(split.value, "footage/x/0.mp4", 0, labelled, split)

    clips = [clip(Split.TRAIN, 3), clip(Split.VAL, 4), clip(Split.TEST, 5)]
    ball_at = ImagePoint(0.25, 0.75)
    confidence = {
        # The tennis checkpoint finds the ball at 0.47; epoch 3 finds it at 0.42 on validation and
        # 0.45 on test. Every other epoch puts its peak elsewhere.
        (0, "val"): 0.47,
        (0, "test"): 0.47,
        (3, "val"): 0.42,
        (3, "test"): 0.45,
    }

    def peaks(net, data):
        result: dict[str, list[Candidates]] = {}
        for item, step in data:
            score = confidence.get((net.epoch, item.id))
            point = BallPoint(ball_at.x, ball_at.y, score or 0.9)
            if score is None:
                point = BallPoint(0.9, 0.1, 0.9)
            result[item.id] = [(point,)] * len(item.labelled.labels[::step])
        return result

    _fake_gpu(monkeypatch, None)
    monkeypatch.setattr(
        wasb_training, "_load", lambda _, clips, __, step=1, arch=None: [(c, step) for c in clips]
    )
    monkeypatch.setattr(wasb_training, "_epochs", _epochs)
    monkeypatch.setattr(wasb_training, "_peaks", peaks)

    weights, report = run_round(clips, RoundOptions(epochs=4))

    assert int(torch.load(io.BytesIO(weights))["model_state_dict"]["epoch"]) == 3
    assert report["selected"] == {"epoch": 3, "threshold": 0.4}
    assert report["baseline_threshold"] == 0.45
    assert [max(epoch.values()) for epoch in report["val_f1"]["trained"]] == [0, 0, 1, 0]
    assert report["val_f1"]["trained"][2]["0.40"] == 1
    assert report["val_f1"]["trained"][2]["0.45"] == 0
    assert report["settings"]["epoch_loss"] == [1, 1 / 2, 1 / 3, 1 / 4]
    for model in ("trained", "baseline"):
        assert report[model]["all"]["raw"]["f1"] == 1
        assert report["30fps"][model]["all"]["raw"]["f1"] == 1
    assert report["baseline_at_0.5"]["all"]["raw"]["detections"] == 0
    assert report["trained"]["all"]["raw"]["visible"] == 5
    assert report["30fps"]["trained"]["all"]["raw"]["visible"] == 3
    assert report["settings"]["trained_inference_gpu_seconds_per_frame"] >= 0


@pytest.mark.parametrize("half_rate", [False, True])
def test_half_rate_trains_on_both_halves_of_the_training_clips_only(monkeypatch, half_rate):
    clips = [
        TrainingClip(
            split.value,
            "footage/x/0.mp4",
            0,
            LabelledClip(LabelClip(0, 3), tuple(_label(i) for i in range(4))),
            split,
        )
        for split in Split
    ]
    loads: list[tuple[str, int, int]] = []
    trained_on: list[tuple[int, int]] = []

    def load(_, items, __, step=1, arch=None, phase=0):
        loads.extend((c.id, step, phase) for c in items)
        return [(c, step, phase) for c in items]

    def fit(net, data, options=wasb_training.DEFAULT_OPTIONS, **_kwargs):
        trained_on.extend((step, phase) for _, step, phase in data)
        yield from _epochs(net, data, options)

    def peaks(net, data):
        point = BallPoint(0.25, 0.75, 0.9)
        return {c.id: [(point,)] * len(c.labelled.labels[p::step]) for c, step, p in data}

    _fake_gpu(monkeypatch, None)
    monkeypatch.setattr(wasb_training, "_load", load)
    monkeypatch.setattr(wasb_training, "_epochs", fit)
    monkeypatch.setattr(wasb_training, "_peaks", peaks)

    _, report = run_round(clips, RoundOptions(epochs=1, half_rate=half_rate))

    halves = [(2, 0), (2, 1)] if half_rate else []
    assert trained_on == [(1, 0), *halves]
    assert [(step, phase) for c, step, phase in loads if c == "val"] == [(1, 0)]
    assert [(step, phase) for c, step, phase in loads if c == "test"] == [(1, 0), (2, 0)]
    assert report["settings"]["half_rate"] is half_rate


def test_no_local_fallback(monkeypatch):
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    with pytest.raises(RuntimeError, match="CUDA"):
        run_round([], wasb_training.RoundOptions(epochs=3))
    with pytest.raises(RuntimeError, match="CUDA"):
        replay_checkpoints([], "a" * 64, None)


def test_replay_refuses_a_checkpoint_whose_bytes_changed(monkeypatch):
    class Store:
        def get(self, key):
            return b"tampered"

    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(wasb_training.ball, "ensure_weights", lambda *_: None)
    monkeypatch.setattr(wasb_training.R2Config, "from_env", lambda: None)
    monkeypatch.setattr(wasb_training.R2ObjectStore, "from_config", lambda _: Store())
    monkeypatch.setattr(
        wasb_training.ball, "load_checkpoint", lambda *_: pytest.fail("Weights loaded")
    )
    with pytest.raises(ValueError, match="has sha256"):
        replay_checkpoints([], "a" * 64, None)


def _state(weight: float = 1.0, mean: float = 0.0, var: float = 4.0) -> dict[str, torch.Tensor]:
    return {
        "conv.weight": torch.full((2, 2), weight),
        "bn.weight": torch.full((4,), weight),
        "bn.running_mean": torch.full((4,), mean),
        "bn.running_var": torch.full((4,), var),
        "bn.num_batches_tracked": torch.tensor(7),
    }


def test_checkpoint_change_reads_batchnorm_in_the_old_scale():
    change = checkpoint_change(_state(), _state(weight=1.1, mean=1.0, var=1.0))
    assert change["weight_change"] == pytest.approx(0.1)
    assert change["bn_mean_shift_p50"] == pytest.approx(0.5, rel=1e-4)
    assert change["bn_var_ratio_p50"] == pytest.approx(0.25, rel=1e-4)
    assert checkpoint_change(_state(), _state())["bn_mean_shift_p95"] == 0


def test_checkpoint_change_keeps_the_quantiles_in_order():
    after = _state() | {
        "bn.running_mean": torch.tensor([0.0, 1.0, 2.0, 4.0]),
        "bn.running_var": torch.tensor([1.0, 4.0, 8.0, 16.0]),
    }
    change = checkpoint_change(_state(), after)
    assert change["bn_mean_shift_p50"] == pytest.approx(0.75, rel=1e-4)
    assert change["bn_mean_shift_p95"] == pytest.approx(1.85, rel=1e-4)
    assert change["bn_var_ratio_p5"] == pytest.approx(0.3625, rel=1e-4)
    assert change["bn_var_ratio_p50"] == pytest.approx(1.5, rel=1e-4)
    assert change["bn_var_ratio_p95"] == pytest.approx(3.7, rel=1e-4)


def test_checkpoint_change_survives_a_channel_that_never_fired():
    change = checkpoint_change(_state(var=0.0), _state(mean=1.0, var=0.0))
    assert all(math.isfinite(v) for v in change.values())
    assert change["bn_var_ratio_p50"] == 1


def test_checkpoint_change_rejects_another_architecture():
    other = _state()
    del other["conv.weight"]
    with pytest.raises(ValueError, match="different layers"):
        checkpoint_change(_state(), other)


def test_compare_pairs_every_checkpoint_and_checks_its_hash(monkeypatch, tmp_path):
    def saved(state: dict[str, torch.Tensor]) -> bytes:
        out = io.BytesIO()
        torch.save({"model_state_dict": {f"module.{k}": v for k, v in state.items()}}, out)
        return out.getvalue()

    tennis = tmp_path / "tennis.pth"
    tennis.write_bytes(saved(_state()))
    store = FakeObjectStore()
    shas = []
    for weight in (1.1, 1.2):
        data = saved(_state(weight=weight))
        shas.append(hashlib.sha256(data).hexdigest())
        store.put(f"ball-training/{shas[-1]}/weights.pth", data)
    monkeypatch.setattr(wasb_training.ball, "ensure_weights", lambda *_: tennis)
    monkeypatch.setattr(wasb_training.R2Config, "from_env", lambda: None)
    monkeypatch.setattr(wasb_training.R2ObjectStore, "from_config", lambda _: store)
    changes = compare_checkpoints(shas)
    assert [(c["from"], c["to"]) for c in changes] == [
        ("baseline", shas[0]),
        ("baseline", shas[1]),
        (shas[0], shas[1]),
    ]
    assert changes[1]["weight_change"] == pytest.approx(0.2)
    store.put(f"ball-training/{shas[0]}/weights.pth", b"changed")
    with pytest.raises(ValueError, match="has sha256"):
        compare_checkpoints(shas)


def test_replay_keeps_each_checkpoints_peaks_apart(monkeypatch, tmp_path):
    tennis = tmp_path / "tennis.pth"
    tennis.write_bytes(b"10")
    trained = b"20"
    sha = hashlib.sha256(trained).hexdigest()
    frames = [np.full((18, 32, 3), level, np.uint8) for level in (5, 5, 90)]
    data = list(windows("clip", enumerate(frames), [_label(i) for i in range(3)]))

    class Net:
        column = 0

        def cuda(self):
            return self

        def to(self, **_):
            return self

    def load(net, path, device):
        net.column = int(path.read_bytes())

    def heatmaps(net, windows):
        for w in windows:
            for _ in w.labels:
                heatmap = np.zeros((INPUT_HEIGHT, INPUT_WIDTH), np.float32)
                heatmap[0, net.column] = 0.9
                yield w, heatmap

    class Store:
        def get(self, key):
            return {f"ball-training/{sha}/weights.pth": trained}[key]

    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(torch.cuda, "get_device_name", lambda: "fake")
    monkeypatch.setattr(wasb_training, "_net", lambda _arch: Net())
    monkeypatch.setattr(wasb_training, "_heatmaps", heatmaps)
    monkeypatch.setattr(wasb_training, "_load", lambda *_: data)
    monkeypatch.setattr(wasb_training.ball, "ensure_weights", lambda *_: tennis)
    monkeypatch.setattr(wasb_training.ball, "load_checkpoint", load)
    monkeypatch.setattr(wasb_training.R2Config, "from_env", lambda: None)
    monkeypatch.setattr(wasb_training.R2ObjectStore, "from_config", lambda _: Store())
    result = replay_checkpoints([], sha, None)
    columns = {
        model: [round((peaks[0][0] - 0.5 / 32) * INPUT_WIDTH) for peaks in clips["clip"]]
        for model, clips in result["peaks"].items()
    }
    assert columns == {"baseline": [10] * 3, "trained": [20] * 3}
    assert result["sha256"]["trained"] == sha
    assert result["repeated"] == {"clip": [False, True, False]}


def test_repeated_frames_compare_across_windows_within_one_clip():
    def clip(name, levels):
        frames = [np.full((18, 32, 3), level, np.uint8) for level in levels]
        return windows(name, enumerate(frames), [_label(i) for i in range(len(levels))])

    data = [*clip("a", [10, 10, 40, 40, 80]), *clip("b", [80])]
    assert repeated_frames(data) == {"a": [False, True, False, True, False], "b": [False]}


def test_a_tracknet_round_starts_from_its_base_and_scores_v1_on_wasb_windows(monkeypatch):
    def clip(split: Split) -> TrainingClip:
        labelled = LabelledClip(LabelClip(0, 3), tuple(_label(i) for i in range(4)))
        return TrainingClip(split.value, "footage/x/0.mp4", 0, labelled, split)

    clips = [clip(Split.TRAIN), clip(Split.VAL), clip(Split.TEST)]
    loads: list[tuple[str, int, str]] = []
    bases: list[str] = []

    def load(_, items, __, step=1, arch=wasb_training._WASB):
        loads.extend((c.id, step, arch.name) for c in items)
        return [(c, step) for c in items]

    def peaks(net, data):
        point = BallPoint(0.25, 0.75, 0.9)
        return {c.id: [(point,)] * len(c.labelled.labels[::step]) for c, step in data}

    def read_base(base, store):
        bases.append(base.filename)
        return {"epoch": torch.tensor(0)}

    _fake_gpu(monkeypatch, None)
    monkeypatch.setattr(wasb_training, "read_base", read_base)
    monkeypatch.setattr(wasb_training, "_load", load)
    monkeypatch.setattr(wasb_training, "_epochs", _epochs)
    monkeypatch.setattr(wasb_training, "_peaks", peaks)
    monkeypatch.setattr(wasb_training, "_rectified", lambda store, items, found: len(items))

    _, report = run_round(clips, RoundOptions(architecture="tracknetv3", epochs=2))

    assert bases == ["TrackNet_best.pt"] * 2
    assert report["architecture"] == report["settings"]["architecture"] == "tracknetv3"
    assert report["settings"]["base_model"] == "tracknetv3/badminton"
    assert report["settings"]["frames_per_window"] == 8
    assert report["settings"]["batch_windows"] == 3
    assert report["rectified"] == {"60fps": 3, "30fps": 1}
    assert report["reference"]["all"]["raw"]["f1"] == 1
    assert report["difference"]["all"]["tracked"]["f1_difference"] == 0
    assert ("test", 1, "wasb-sbdt") in loads and ("test", 2, "wasb-sbdt") in loads
    assert {name for c, _, name in loads if c != "test"} == {"tracknetv3"}


def test_repeated_frames_and_replay_support_tracknetv3(monkeypatch):
    from pb_tokei.cloud.ball_architectures import ARCHITECTURES, TRACKNETV3, background
    from pb_tokei.cloud.wasb_training import warp, warped_windows

    arch = ARCHITECTURES[TRACKNETV3]
    levels = [10, 10, 40, 40, 80, 90, 90, 100, 100]
    frames = [np.full((18, 32, 3), level, np.uint8) for level in levels]
    warped = list(warp(enumerate(frames)))
    backdrop = background([img for _, _, img in warped])
    data = list(
        warped_windows("clip", warped, [_label(i) for i in range(len(levels))], arch, backdrop)
    )
    assert repeated_frames(data, arch) == {
        "clip": [False, True, False, True, False, False, True, False, True]
    }

    trained_bytes = b"tracknet-trained"
    sha = hashlib.sha256(trained_bytes).hexdigest()

    class Net:
        column = 0

        def cuda(self):
            return self

        def to(self, **_):
            return self

        def load_state_dict(self, state, strict=True):
            self.column = int(state["col"])

    def load_trained(net, path, device):
        net.column = 25

    def heatmaps(net, windows_data):
        for w in windows_data:
            for label in w.labels:
                if label is not None:
                    hm = np.zeros((INPUT_HEIGHT, INPUT_WIDTH), np.float32)
                    hm[0, net.column] = 0.9
                    yield w, hm

    class Store:
        def get(self, key):
            return {f"ball-training/{sha}/weights.pth": trained_bytes}[key]

    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(torch.cuda, "get_device_name", lambda: "fake")
    monkeypatch.setattr(wasb_training, "_net", lambda _arch: Net())
    monkeypatch.setattr(wasb_training, "read_base", lambda base, store: {"col": torch.tensor(12)})
    monkeypatch.setattr(wasb_training, "_heatmaps", heatmaps)
    monkeypatch.setattr(wasb_training, "_load", lambda *_: data)
    monkeypatch.setattr(wasb_training.ball, "load_checkpoint", load_trained)
    monkeypatch.setattr(wasb_training.R2Config, "from_env", lambda: None)
    monkeypatch.setattr(wasb_training.R2ObjectStore, "from_config", lambda _: Store())

    result = replay_checkpoints([], sha, None, architecture=TRACKNETV3)
    assert arch.base is not None
    assert result["architecture"] == TRACKNETV3
    assert result["sha256"]["baseline"] == arch.base.sha256
    assert result["sha256"]["trained"] == sha
    assert result["repeated"] == repeated_frames(data, arch)
    columns = {
        model: [round((peaks[0][0] - 0.5 / 32) * INPUT_WIDTH) for peaks in clips["clip"]]
        for model, clips in result["peaks"].items()
    }
    assert columns == {"baseline": [12] * len(levels), "trained": [25] * len(levels)}


def test_run_round_selects_epoch_by_macro_val_f1_across_tournaments(monkeypatch):
    def clip(cid: str, split: Split, frames: int, tournament: str) -> TrainingClip:
        labelled = LabelledClip(LabelClip(0, frames - 1), tuple(_label(i) for i in range(frames)))
        return TrainingClip(cid, "footage/x/0.mp4", 0, labelled, split, tournament=tournament)

    # Val has 2 tournaments with very different sizes: Small (2f) and Large (20f).
    # Epoch 1 gets 0% on Small and 100% on Large -> pooled F1 = 20/22 (0.91), macro F1 = 0.50.
    # Epoch 2 gets 100% on Small and 70% on Large -> pooled F1 = 16/22 (0.73), macro F1 = 0.85.
    # Macro selection must pick epoch 2!
    clips = [
        clip("train", Split.TRAIN, 3, "T"),
        clip("val_small", Split.VAL, 2, "Brisbane"),
        clip("val_large", Split.VAL, 20, "Arizona"),
        clip("test", Split.TEST, 4, "Zion"),
    ]
    hit = (BallPoint(0.25, 0.75, 0.9),)
    miss = (BallPoint(0.9, 0.1, 0.9),)

    def peaks(net, data):
        out: dict[str, list[Candidates]] = {}
        for item, step in data:
            n = len(item.labelled.labels[::step])
            if item.id == "val_small":
                out[item.id] = [hit if net.epoch == 2 else miss] * n
            elif item.id == "val_large":
                if net.epoch == 1:
                    out[item.id] = [hit] * n
                elif net.epoch == 2:
                    # 14 hits + 6 frames with no peak -> 14/20 recall, 100% precision.
                    out[item.id] = [hit] * 14 + [()] * (n - 14)
                else:
                    out[item.id] = [miss] * n
            else:
                out[item.id] = [hit] * n
        return out

    _fake_gpu(monkeypatch, None)
    monkeypatch.setattr(
        wasb_training, "_load", lambda _, items, __, step=1, arch=None: [(c, step) for c in items]
    )
    monkeypatch.setattr(wasb_training, "_epochs", _epochs)
    monkeypatch.setattr(wasb_training, "_peaks", peaks)

    _, report = run_round(clips, RoundOptions(val_tournaments=("Arizona", "Brisbane"), epochs=2))
    assert report["selected"]["epoch"] == 2
    assert set(report["val_f1"]["by_tournament"]["trained"]) == {"Arizona", "Brisbane"}
    assert report["val_f1"]["by_tournament"]["trained"]["Brisbane"] == pytest.approx(1.0)
    assert report["val_f1"]["by_tournament"]["trained"]["Arizona"] == pytest.approx(28 / 34)


def test_memmap_streaming_matches_eager_windows_and_decodes_each_clip_once(monkeypatch):
    from pb_tokei.cloud.ball_architectures import ARCHITECTURES, TRACKNETV3, WASB

    sha = "a" * 64
    n_frames = 11
    labels = tuple(_label(i) for i in range(n_frames))
    clip = TrainingClip(
        "clip_11",
        f"footage/{sha}/0-10.mp4",
        0,
        LabelledClip(LabelClip(0, n_frames - 1), labels),
        Split.TEST,
    )
    # Distinct per-frame BGR images so every window & 30fps subsample & median background is tested.
    raw_frames = [np.full((180, 320, 3), (i * 21) % 256, np.uint8) for i in range(n_frames)]
    store_gets = 0
    decodes = 0

    class Store:
        def get(self, key: str) -> bytes:
            nonlocal store_gets
            store_gets += 1
            return b"clip-bytes"

    def fake_read_frames(_request, _video, _cancel):
        nonlocal decodes
        decodes += 1
        yield from enumerate(raw_frames)

    monkeypatch.setattr(wasb_training, "read_frames", fake_read_frames)
    store = Store()
    box = {sha: ScoreboardBox(0.0, 0.0, 0.15, 0.15)}

    eager_wasb_60 = wasb_training._load(store, [clip], box, step=1, arch=ARCHITECTURES[WASB])
    eager_wasb_30 = wasb_training._load(store, [clip], box, step=2, arch=ARCHITECTURES[WASB])
    eager_tn_60 = wasb_training._load(store, [clip], None, step=1, arch=ARCHITECTURES[TRACKNETV3])
    eager_tn_30 = wasb_training._load(store, [clip], None, step=2, arch=ARCHITECTURES[TRACKNETV3])
    odd_wasb = wasb_training._load(store, [clip], box, 2, ARCHITECTURES[WASB], phase=1)
    odd_tn = wasb_training._load(store, [clip], None, 2, ARCHITECTURES[TRACKNETV3], phase=1)
    for odd in (odd_wasb, odd_tn):
        assert [label.frame for w in odd for label in w.labels if label] == [1, 3, 5, 7, 9]

    store_gets = decodes = 0
    with wasb_training._memmap_cache() as cache:
        mem_tn_60 = wasb_training._load(store, [clip], None, step=1, arch=ARCHITECTURES[TRACKNETV3])
        mem_tn_30 = wasb_training._load(store, [clip], None, step=2, arch=ARCHITECTURES[TRACKNETV3])
        mem_wasb_60 = wasb_training._load(store, [clip], box, step=1, arch=ARCHITECTURES[WASB])
        mem_wasb_30 = wasb_training._load(store, [clip], box, step=2, arch=ARCHITECTURES[WASB])

        # Every view (TrackNetV3 60/30 fps + WASB 60/30 fps) decoded the clip from R2 ONCE.
        assert store_gets == 1
        assert decodes == 1
        assert all(isinstance(w, wasb_training.MemmapWindow) for w in mem_tn_60)
        assert len(list(cache._dir.glob("*.npy"))) == 1

        for mem_group, eager_group in (
            (mem_tn_60, eager_tn_60),
            (mem_tn_30, eager_tn_30),
            (mem_wasb_60, eager_wasb_60),
            (mem_wasb_30, eager_wasb_30),
            (wasb_training._load(store, [clip], box, 2, ARCHITECTURES[WASB], phase=1), odd_wasb),
            (wasb_training._load(store, [clip], None, 2, ARCHITECTURES[TRACKNETV3], 1), odd_tn),
        ):
            assert len(mem_group) == len(eager_group)
            for mw, ew in zip(mem_group, eager_group, strict=True):
                assert (mw.clip_id, mw.width, mw.height, mw.labels) == (
                    ew.clip_id,
                    ew.width,
                    ew.height,
                    ew.labels,
                )
                np.testing.assert_array_equal(mw.images, ew.images)

        # Invalid scoreboard box covering the ball at (0.25, 0.75) still fails eagerly on load.
        bad_box = {sha: ScoreboardBox(0.2, 0.7, 0.3, 0.8)}
        with pytest.raises(ValueError, match="covers the ball"):
            wasb_training._load(store, [clip], bad_box, step=1, arch=ARCHITECTURES[WASB])

        cache.clear()
        assert list(cache._dir.glob("*.npy")) == []


def test_wbce_loss_is_finite_and_suppresses_easy_background_gradient() -> None:
    import math

    label = BallLabel(0, LabelState.VISIBLE, ImagePoint(0.5, 0.5), LabelSource.CHANGED, None, None)
    w = Window("c", np.zeros((9, 32, 32), np.float32), 32, 32, (label,))
    params = torch.tensor([[[16.0, 16.0, 1.0, 1.0, 0.0]]], dtype=torch.float32)

    # Extreme logits must never produce NaN/Inf.
    extreme = torch.full((1, 1, 32, 32), -30.0)
    extreme[0, 0, 16, 16] = 30.0
    val = heatmap_loss(extreme, [w], loss_name="wbce", sigma_px=2.5, target_params=params).item()
    assert math.isfinite(val) and val >= 0.0

    # Easy background (p ≈ 0.01) contributes orders of magnitude less loss under WBCE than BCE,
    # while a missed positive peak still carries strong loss.
    dx = torch.arange(32, dtype=torch.float32) - 16.0
    dy = torch.arange(32, dtype=torch.float32)[:, None] - 16.0
    gauss = torch.exp(-(dx.square() + dy.square()) / (2 * 1.5**2))
    easy_bg_miss = torch.full((1, 1, 32, 32), -4.5)
    easy_bg_hit = easy_bg_miss + 9.0 * gauss[None, None]
    wbce_miss = heatmap_loss(easy_bg_miss, [w], loss_name="wbce", target_params=params).item()
    wbce_hit = heatmap_loss(easy_bg_hit, [w], loss_name="wbce", target_params=params).item()
    bce_miss = heatmap_loss(easy_bg_miss, [w], loss_name="bce", target_params=params).item()
    bce_hit = heatmap_loss(easy_bg_hit, [w], loss_name="bce", target_params=params).item()
    # WBCE focuses much more strongly on the missed ball vs easy background than plain BCE.
    assert wbce_miss / max(wbce_hit, 1e-9) > bce_miss / max(bce_hit, 1e-9)
    assert wbce_miss > wbce_hit * 10.0


def test_augment_batch_keeps_targets_aligned_and_preserves_background_equality() -> None:
    import random

    # 27 channels (TrackNetV3 unit scale): background (0:3) + 8 frames (3:27).
    h, w = 64, 96
    tx, ty = 30.0, 22.0
    images = torch.full((1, 27, h, w), 0.3, dtype=torch.float32)
    # Place an unmistakable bright ball pixel on frame 0 (channels 3:6) and keep bg+frame1 equal.
    images[0, 3:6, int(ty), int(tx)] = 1.0
    params = torch.tensor(
        [[[tx, ty, 1.0, 1.0, 0.0]] + [[0.0, 0.0, 0.0, 1.0, 0.0]] * 7], dtype=torch.float32
    )

    saw_flip = False
    saw_crop = False
    saw_photo = False
    for seed in range(40):
        aug_img, aug_params = wasb_training.augment_batch(
            images, params, unit_scale=True, rng=random.Random(seed)
        )
        assert float(aug_img.min()) >= 0.0
        assert float(aug_img.max()) <= 1.0
        # Background (0:3) and frame 1 (6:9) started identical -> must remain identical after aug!
        torch.testing.assert_close(aug_img[0, 0:3], aug_img[0, 6:9])

        # Find the bright ball peak on frame 0 (channel 3 minus channel 6 background).
        diff = aug_img[0, 3] - aug_img[0, 6]
        peak_flat = int(diff.argmax().item())
        peak_y, peak_x = divmod(peak_flat, w)
        new_x = float(aug_params[0, 0, 0].item())
        new_y = float(aug_params[0, 0, 1].item())
        assert abs(peak_x - new_x) <= 1.0
        assert abs(peak_y - new_y) <= 1.0

        if abs(new_x - ((w - 1) - tx)) < 1.0 and abs(new_y - ty) < 1.0:
            saw_flip = True
        if abs(new_y - ty) > 1.5:
            saw_crop = True
        if abs(float(aug_img[0, 0, 0, 0].item()) - 0.3) > 1e-3:
            saw_photo = True

    assert saw_flip and saw_crop and saw_photo

    # ImageNet (WASB) augmentation produces finite values without NaN/Inf.
    wasb_img = torch.zeros((1, 9, h, w), dtype=torch.float32)
    wasb_params = torch.tensor([[[tx, ty, 1.0, 1.0, 0], [0, 0, 0, 1, 0], [0, 0, 0, 1, 0]]])
    out_wasb, _ = wasb_training.augment_batch(
        wasb_img, wasb_params, unit_scale=False, rng=random.Random(7)
    )
    assert torch.isfinite(out_wasb).all()


def test_cosine_lr_schedule_and_event_zone_frame_weighting() -> None:
    from pb_tokei.ball_labels import BallMark

    assert wasb_training._lr_factor(0, total_steps=100, warmup_steps=10) == pytest.approx(0.1)
    assert wasb_training._lr_factor(10, total_steps=100, warmup_steps=10) == pytest.approx(1.0)
    mid = wasb_training._lr_factor(55, total_steps=100, warmup_steps=10)
    assert 0.5 < mid < 0.55
    assert wasb_training._lr_factor(100, total_steps=100, warmup_steps=10) == pytest.approx(0.05)

    checked_labels = tuple(
        BallLabel(
            f,
            LabelState.VISIBLE,
            ImagePoint(0.5, 0.5),
            LabelSource.CHANGED,
            None,
            None,
            BallMark.CONTACT if f == 5 else None,
        )
        for f in range(12)
    )
    checked = TrainingClip(
        "checked",
        "key",
        0,
        LabelledClip(LabelClip(0, 11), checked_labels, events_checked=True),
        Split.TRAIN,
    )
    unchecked = TrainingClip(
        "unchecked",
        "key",
        0,
        LabelledClip(LabelClip(0, 11), checked_labels, events_checked=False),
        Split.TRAIN,
    )
    zones = wasb_training._event_zone_frames([checked, unchecked])
    assert zones == {"checked": frozenset(range(2, 9))}

    # Frame weights upweight the event-zone frame in heatmap_loss.
    w = Window("checked", np.zeros((9, 16, 16), np.float32), 16, 16, checked_labels[:3])
    logits = torch.full((1, 3, 16, 16), -4.0)
    # Frame 0 & 1 outside zone (weight 1), frame 2 inside zone (weight 4) with high loss.
    logits[0, 2] = 3.0
    weights = wasb_training._frame_weights([w], zones, 4.0, "cpu")
    assert weights is not None
    assert weights.tolist() == [[1.0, 1.0, 4.0]]
    unweighted = heatmap_loss(logits, [w]).item()
    weighted = heatmap_loss(logits, [w], frame_weights=weights).item()
    assert weighted > unweighted


def test_run_round_wires_v2_options_and_epochs_runs_cosine_wbce_augment_on_cpu(
    monkeypatch,
) -> None:
    from pb_tokei.ball_labels import BallMark

    def marked_clip(cid: str, split: Split, *, checked: bool) -> TrainingClip:
        labels = tuple(
            BallLabel(
                i,
                LabelState.VISIBLE,
                ImagePoint(0.5, 0.5),
                LabelSource.CHANGED,
                None,
                None,
                BallMark.CONTACT if i == 1 else None,
            )
            for i in range(3)
        )
        return TrainingClip(
            cid,
            "footage/x/0.mp4",
            0,
            LabelledClip(LabelClip(0, 2), labels, events_checked=checked),
            split,
        )

    clips = [
        marked_clip("train_checked", Split.TRAIN, checked=True),
        marked_clip("train_unchecked", Split.TRAIN, checked=False),
        marked_clip("val_checked", Split.VAL, checked=True),
        marked_clip("test_checked", Split.TEST, checked=True),
    ]
    recorded: list[tuple[RoundOptions, object]] = []

    def rec_epochs(
        net, data, options=wasb_training.DEFAULT_OPTIONS, *, event_zone_frames=None, hidden=None
    ):
        recorded.append((options, event_zone_frames))
        yield from _epochs(net, data, options)

    def peaks(net, data):
        return {
            item.id: [(BallPoint(0.5, 0.5, 0.9),)] * len(item.labelled.labels[::step])
            for item, step in data
        }

    _fake_gpu(monkeypatch, None)
    monkeypatch.setattr(
        wasb_training, "_load", lambda _, items, __, step=1, arch=None: [(c, step) for c in items]
    )
    monkeypatch.setattr(wasb_training, "_epochs", rec_epochs)
    monkeypatch.setattr(wasb_training, "_peaks", peaks)

    opts = RoundOptions(
        epochs=2,
        loss="wbce",
        sigma_px=2.5,
        augment=True,
        lr_schedule="cosine",
        event_zone_weight=2.0,
    )
    _, report = run_round(clips, opts)
    assert len(recorded) == 1
    assert recorded[0][0] == opts
    assert recorded[0][1] == {"train_checked": frozenset(range(-2, 5))}
    assert report["settings"]["loss"] == "wbce"
    assert report["settings"]["max_epochs"] == 2
    assert report["settings"]["epoch_loss"] == [1.0, 0.5]

    recorded.clear()
    run_round(clips, RoundOptions(epochs=1, event_zone_weight=1.0))
    assert recorded[0][1] is None

    # Exercise the real _epochs loop on CPU and verify augment, WBCE/sigma/weights, and LR curve.
    monkeypatch.undo()
    real_augment = wasb_training.augment_batch
    real_loss = wasb_training.heatmap_loss
    aug_calls = 0
    loss_calls: list[tuple[str, float, bool]] = []
    lrs: list[float] = []

    def spy_augment(*args, **kwargs):
        nonlocal aug_calls
        aug_calls += 1
        return real_augment(*args, **kwargs)

    def spy_loss(*args, **kwargs):
        loss_calls.append(
            (kwargs["loss_name"], kwargs["sigma_px"], kwargs["frame_weights"] is not None)
        )
        return real_loss(*args, **kwargs)

    real_step = torch.optim.AdamW.step

    def spy_step(self, *args, **kwargs):
        lrs.append(self.param_groups[0]["lr"])
        return real_step(self, *args, **kwargs)

    monkeypatch.setattr(wasb_training, "augment_batch", spy_augment)
    monkeypatch.setattr(wasb_training, "heatmap_loss", spy_loss)
    monkeypatch.setattr(torch.optim.AdamW, "step", spy_step)

    net = torch.nn.Conv2d(9, 3, kernel_size=1)
    # 10 windows -> 2 steps per epoch at batch_windows=8; 3 epochs -> 6 total steps.
    labels = tuple(_label(i) for i in range(3))
    windows = [
        Window("train_checked", np.zeros((9, 16, 16), np.float32), 16, 16, labels)
        for _ in range(10)
    ]
    epoch_losses = list(
        wasb_training._epochs(
            net,
            windows,
            RoundOptions(
                epochs=3,
                loss="wbce",
                sigma_px=2.5,
                augment=True,
                lr_schedule="cosine",
                event_zone_weight=2.0,
            ),
            event_zone_frames={"train_checked": frozenset({0, 1})},
        )
    )
    assert len(epoch_losses) == 3 and all(math.isfinite(x) for x in epoch_losses)
    assert aug_calls == 6
    assert loss_calls == [("wbce", 2.5, True)] * 6
    # Warmup starts at 0.1x, peaks at 1.0x after epoch 1 (step 2), and decays toward 0.05x.
    assert lrs[0] == pytest.approx(wasb_training._LEARNING_RATE * 0.1)
    assert max(lrs) == pytest.approx(wasb_training._LEARNING_RATE)
    assert lrs[-1] < max(lrs)

    # Constant schedule with augment=False skips augment_batch and keeps LR flat.
    aug_calls = 0
    loss_calls.clear()
    lrs.clear()
    list(
        wasb_training._epochs(
            net,
            windows,
            RoundOptions(epochs=2, loss="bce", sigma_px=1.5, augment=False, lr_schedule="constant"),
        )
    )
    assert aug_calls == 0
    assert loss_calls == [("bce", 1.5, False)] * 4
    assert all(lr == pytest.approx(wasb_training._LEARNING_RATE) for lr in lrs)
