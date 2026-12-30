from __future__ import annotations

from dataclasses import replace
from pathlib import Path

import cv2
import numpy as np
import pytest
import torch
from test_ball_event_model import flight

from pb_tokei.ball_event_crops import (
    CROP_PX,
    INPUT_PX,
    crop_centres,
    cut,
    load_or_cut_crops,
    pack,
    unpack,
)
from pb_tokei.cloud.event_image_training import (
    ImageEventNetwork,
    _window_pictures,
    fit_all,
    untrained_encoder,
)
from pb_tokei.cloud.event_options import ImageOptions, training_jobs
from pb_tokei.cloud.event_round import Untracked, price_round
from pb_tokei.cloud.event_training import Window
from pb_tokei.vision_tasks.ball import TRACKNETV3_PICKLEBALL_V2_MODEL_ID


def test_a_crop_is_centred_on_the_ball_at_any_resolution_and_black_off_screen() -> None:
    for height, width in ((1080, 1920), (720, 1280)):
        frame = np.full((height, width, 3), 60, dtype=np.uint8)
        cv2.circle(frame, (width // 4, height // 2), height // 100, (0, 255, 255), -1)
        crop = cut(frame, np.array([0.25, 0.5]))
        rows, columns = np.nonzero(crop[:, :, 2] > 150)
        assert (rows.mean(), columns.mean()) == pytest.approx((CROP_PX / 2, CROP_PX / 2), abs=1)
    corner = cut(frame, np.array([0.0, 0.0]))
    assert not corner[: CROP_PX // 2 - 2].any()
    assert corner[CROP_PX // 2 + 2 :, CROP_PX // 2 + 2 :].all()


def test_a_lost_ball_is_looked_for_between_its_positions_either_side() -> None:
    clip = flight()
    ball = clip.ball.copy()
    ball[50:60] = np.nan
    centres = crop_centres(replace(clip, ball=ball))
    assert centres is not None
    assert np.isfinite(centres).all()
    assert min(ball[49, 0], ball[60, 0]) <= centres[55, 0] <= max(ball[49, 0], ball[60, 0])
    assert crop_centres(replace(clip, ball=np.full_like(ball, np.nan))) is None


def test_crops_come_from_the_clips_own_frames_and_are_cached(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from pb_tokei import ball_event_crops

    class Reader:
        opened = 0

        def __init__(self, _path: Path) -> None:
            Reader.opened += 1
            self.is_open, self.at = True, -1

        def __enter__(self) -> Reader:
            return self

        def __exit__(self, *_: object) -> None: ...

        def seek(self, frame: int) -> None:
            self.at = frame - 1

        def grab(self) -> bool:
            self.at += 1
            return self.at < 180

        def retrieve(self) -> np.ndarray:
            return np.full((108, 192, 3), self.at, dtype=np.uint8)

    monkeypatch.setattr(ball_event_crops, "FrameReader", Reader)
    clip = replace(flight(), first_frame=20, start_frame=20, end_frame=179)
    data = load_or_cut_crops(tmp_path / "v.mp4", clip, tmp_path)
    crops = unpack(data)
    assert crops.shape == (160, 3, CROP_PX, CROP_PX)
    middle = crops[:, 0, CROP_PX // 2, CROP_PX // 2].astype(int)
    assert np.abs(middle - np.arange(20, 180)).max() <= 1
    assert load_or_cut_crops(tmp_path / "v.mp4", clip, tmp_path) == data
    assert Reader.opened == 1
    with pytest.raises(ValueError, match="ended inside"):
        load_or_cut_crops(
            tmp_path / "v.mp4",
            replace(clip, first_frame=40, start_frame=40, end_frame=199),
            tmp_path,
        )


def test_packing_keeps_colour_order() -> None:
    blue = np.zeros((CROP_PX, CROP_PX, 3), dtype=np.uint8)
    blue[:, :, 0] = 200
    red, green, back = unpack(pack([blue]))[0].mean((1, 2))
    assert back > 190
    assert max(red, green) < 10


def test_a_mirrored_window_mirrors_its_pictures() -> None:
    crops = torch.zeros(4, 3, CROP_PX, CROP_PX, dtype=torch.uint8)
    crops[..., : CROP_PX // 2] = 200
    windows = [Window("a", 1, 3, False), Window("a", 0, 2, True)]
    pictures = _window_pictures({"a": crops}, windows, np.random.default_rng(0))
    assert pictures.shape == (5, 3, INPUT_PX, INPUT_PX)
    assert (pictures[:3, :, :, 0] > pictures[:3, :, :, -1]).all()
    assert (pictures[3:, :, :, 0] < pictures[3:, :, :, -1]).all()


def test_the_whole_image_job_runs_and_leaves_the_encoders_first_layers_alone() -> None:
    clips = [flight(i, tournament="AB"[i % 2], frames=40, every=20) for i in range(4)]
    rng = np.random.default_rng(0)
    crops = {
        c.clip_id: rng.integers(0, 255, (40, 3, CROP_PX, CROP_PX), dtype=np.uint8) for c in clips
    }
    options = ImageOptions(steps=2, batch=2, window=48, seeds=1)
    weights = untrained_encoder().state_dict()
    jobs = training_jobs(["A", "B"], options)
    cpu = torch.device("cpu")
    fitted = list(fit_all(clips, crops, jobs, options, weights, cpu, 1e9))
    assert [set(f.scores) for f in fitted] == [{"A/0", "A/2"}, {"B/1", "B/3"}, set()]
    assert all(
        s.shape == (40, 2) and np.isfinite(s).all() for f in fitted for s in f.scores.values()
    )
    assert [bool(f.weights) for f in fitted] == [False, False, True]
    network = ImageEventNetwork(untrained_encoder())
    import io

    state = torch.load(io.BytesIO(fitted[-1].weights))
    network.load_state_dict(state)
    frozen = [k for k in state if k.startswith("embedder.")]
    assert frozen
    assert all(torch.equal(state[k], weights[k]) for k in frozen)
    moved = [k for k in state if k.startswith("stages.2.") and k.endswith("convolution.weight")]
    assert all(not torch.equal(state[k], weights[f"encoder.{k}"]) for k in moved)

    with pytest.raises(RuntimeError, match="limit"):
        list(fit_all(clips, crops, jobs, options, weights, cpu, 0))


def test_the_image_price_includes_the_gpu() -> None:
    price = price_round(Untracked(), 6, ImageOptions(), TRACKNETV3_PICKLEBALL_V2_MODEL_ID)
    rate = 0.000222 + 2 * 0.0000131 + 8 * 0.00000222
    assert price.training_usd == pytest.approx((25 + 21 * 800 * 0.2) * rate)
    assert price.training_limit_usd == pytest.approx(5400 * rate)
