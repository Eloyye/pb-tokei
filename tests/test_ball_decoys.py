import random

import numpy as np
import pytest
import torch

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
from pb_tokei.cloud.ball_decoys import training_decoys, validation_decoys
from pb_tokei.cloud.ball_round import RoundOptions, TrainingClip
from pb_tokei.cloud.wasb_training import windows
from pb_tokei.vision_tasks.ball import BallPoint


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


def test_round_keeps_both_clean_predictions_separate_from_pasted_images(monkeypatch):
    class Net:
        def cuda(self):
            return self

        def to(self, **kwargs):
            return self

        def state_dict(self):
            return {}

    data = _clip(3)
    labels = tuple(label for label in data[0].labels if label)
    clip = TrainingClip("clip", "key", 0, LabelledClip(LabelClip(0, 2), labels), Split.TEST)
    training = TrainingClip("train", "other", 0, clip.labelled, Split.TRAIN)
    centre = validation_decoys(_clip(3))["clip"][0]
    clean = data[0].images.copy()

    def predict(net, batch):
        if np.array_equal(batch[0].images, clean):
            return {"clip": [BallPoint(p.x, p.y, 1) for label in labels if (p := label.point)]}
        return {"clip": [BallPoint(centre.x, centre.y, 1)] * 3}

    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(torch.cuda, "get_device_name", lambda: "fake")
    monkeypatch.setattr(wasb_training, "WasbHRNet", Net)
    monkeypatch.setattr(wasb_training.ball, "ensure_weights", lambda *_: None)
    monkeypatch.setattr(wasb_training.ball, "load_checkpoint", lambda *_: None)
    monkeypatch.setattr(wasb_training.R2Config, "from_env", lambda: None)
    monkeypatch.setattr(wasb_training.R2ObjectStore, "from_config", lambda _: None)
    monkeypatch.setattr(
        wasb_training, "_load", lambda _, clips, __: data if clips == [clip] else _clip(3)
    )
    monkeypatch.setattr(wasb_training, "_predict", predict)
    options = RoundOptions(seed=295, decoys=True, score_decoys=True)
    monkeypatch.setattr(wasb_training, "_fit", lambda *_: pytest.fail("Unusable validation clip"))
    data = _clip(1, last=centre)
    with pytest.raises(ValueError, match="No visible ball crops"):
        wasb_training.run_round([training, clip], 3, options)

    data = _clip(3)
    monkeypatch.setattr(wasb_training, "_fit", lambda *_: [])
    _, scores, settings = wasb_training.run_round([training, clip], 3, options)
    assert settings["seed"] == 295
    assert settings["decoy_windows"] == 1
    for model in ("trained", "baseline"):
        assert scores[model]["all"]["raw"]["f1"] == 1
        assert scores["pasted"][model]["all"]["raw"]["cluster_rate"] == 1
