import random

import numpy as np
import pytest

from pb_tokei.ball_labels import BallLabel, ImagePoint, LabelSource, LabelState
from pb_tokei.cloud.ball_decoys import training_decoys, validation_decoys
from pb_tokei.cloud.wasb_training import windows


def _clip(count, *, last=None, color=(0, 240, 230)):
    frames = []
    labels = []
    for i in range(count):
        x, y = 150 + 5 * i, 192
        point = ImagePoint((x + 0.5) / 512, (y + 0.5) / 384)
        state = LabelState.VISIBLE
        image = np.zeros((384, 512, 3), np.uint8)
        if last is not None and i == count - 1:
            point = last
            state = LabelState.OCCLUDED
        else:
            image[y - 2 : y + 3, x - 2 : x + 3] = color
        labels.append(BallLabel(i, state, point, LabelSource.CHANGED, None, None))
        frames.append(image)
    return list(windows("clip", enumerate(frames), labels))


def test_training_pastes_still_clusters_on_only_some_windows_and_preserves_targets():
    data = _clip(19)
    original = _clip(19)
    assert training_decoys(data, random.Random(123)) == 3
    changed = []
    for w, before in zip(data, original, strict=True):
        assert w.labels == before.labels
        delta = w.images - before.images
        if delta.any():
            np.testing.assert_array_equal(delta[:3], delta[3:6])
            np.testing.assert_array_equal(delta[:3], delta[6:])
            for label in w.labels:
                assert label and label.point
                x = int(label.point.x * 512)
                assert not delta[:, 136:153, x - 8 : x + 9].any()
            changed.append(delta)
    assert len(changed) == 3
    assert not np.array_equal(changed[0], changed[1])
    np.testing.assert_array_equal(data[-1].images, original[-1].images)


def test_validation_uses_held_out_crops_and_one_cluster_through_the_tail():
    training_decoys(_clip(6, color=(255, 0, 0)), random.Random(123))
    data = _clip(4)
    centres = validation_decoys(data)
    assert len(centres["clip"]) >= 2
    repeat = _clip(4)
    assert validation_decoys(repeat) == centres
    for w, other in zip(data, repeat, strict=True):
        np.testing.assert_array_equal(w.images, other.images)
    original = _clip(4)
    for w, before in zip(data, original, strict=True):
        delta = w.images - before.images
        for frame in delta.reshape(3, 3, 288, 512):
            np.testing.assert_array_equal(frame, data[0].images[:3] - original[0].images[:3])
    for point in centres["clip"]:
        x, y = int(point.x * 512), int(point.y * 384) - 48
        for w in data:
            for red, green, blue in w.images[:, y, x].reshape(3, 3):
                assert red > 0 and green > 0 and blue < 0
    hidden = centres["clip"][0]
    moved = validation_decoys(_clip(4, last=hidden))
    for point in moved["clip"]:
        assert np.hypot((point.x - hidden.x) * 512, (point.y - hidden.y) * 384) > 10


def test_only_visible_ball_crops_can_seed_a_split():
    with pytest.raises(ValueError):
        validation_decoys(_clip(1, last=ImagePoint(0.5, 0.5)))


def test_decoy_training_never_silently_runs_the_control_on_a_short_clip():
    with pytest.raises(ValueError, match="complete window"):
        training_decoys(_clip(2), random.Random(123))
    assert training_decoys(_clip(3), random.Random(123)) == 1
