from __future__ import annotations

import numpy as np
import pytest
import torch

from pb_tokei.ball_labels import BallLabel, ImagePoint, LabelSource, LabelState
from pb_tokei.cloud.wasb_training import Window, heatmap_loss, run_round, windows
from pb_tokei.vision_tasks.ball import INPUT_HEIGHT, INPUT_WIDTH, heatmap_peak, preprocess_window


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


def test_absent_ball_penalizes_detections():
    w = Window("clip", np.empty(0), 1920, 1080, (_label(0, LabelState.ABSENT), None, None))
    logits = torch.full((1, 3, 1, 1), -10.0)
    assert heatmap_loss(-logits, [w]) > heatmap_loss(logits, [w])


def test_training_target_matches_decoder_on_a_four_by_three_source():
    peak = np.zeros((INPUT_HEIGHT, INPUT_WIDTH), dtype=np.float32)
    peak[191, 75] = 1
    point = heatmap_peak(peak, 640, 480)
    assert point
    label = BallLabel(
        0, LabelState.VISIBLE, ImagePoint(point.x, point.y), LabelSource.CHANGED, None, None
    )
    w = Window("clip", np.empty(0), 640, 480, (label, None, None))
    correct = torch.full((1, 3, INPUT_HEIGHT, INPUT_WIDTH), -10.0)
    correct[0, 0, 191, 75] = 10
    assert heatmap_loss(correct, [w]) < heatmap_loss(correct.roll(-1, dims=-2), [w])


def test_no_local_fallback(monkeypatch):
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    with pytest.raises(RuntimeError, match="CUDA"):
        run_round([], 3)
