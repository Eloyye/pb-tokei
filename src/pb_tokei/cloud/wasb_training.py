"""Fine-tune the pinned WASB tennis model on the Modal GPU."""

from __future__ import annotations

import io
import math
import random
import tempfile
import time
from collections import deque
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass
from itertools import batched
from pathlib import Path
from typing import TYPE_CHECKING

import numpy as np
import torch
from torch.nn.functional import binary_cross_entropy_with_logits

from pb_tokei.ball_labels import BallLabel, LabelState, Split
from pb_tokei.cloud.r2 import R2Config, R2ObjectStore
from pb_tokei.player_vision import default_model_cache_dir
from pb_tokei.vision_tasks import ball
from pb_tokei.vision_tasks.frames import read_frames
from pb_tokei.vision_tasks.hrnet import WasbHRNet

if TYPE_CHECKING:
    from pb_tokei.cloud.ball_round import TrainingClip

_BATCH_SIZE = 8
_SIGMA = 1.5
_POSITIVE_WEIGHT = 2.0
_LEARNING_RATE = 1e-4
_SEED = 294

type Predictions = dict[str, list[ball.BallPoint | None]]


@dataclass(frozen=True)
class Window:
    clip_id: str
    images: np.ndarray
    width: int
    height: int
    labels: tuple[BallLabel | None, ...]


def windows(
    clip_id: str, frames: Iterable[tuple[int, np.ndarray]], labels: Sequence[BallLabel]
) -> Iterator[Window]:
    """Match ball.extract. Mask repeated context in the tail for both loss and prediction."""
    size = ball.FRAMES_PER_WINDOW
    recent = deque[np.ndarray](maxlen=size)
    for batch in batched(zip(frames, labels, strict=True), size, strict=False):
        for (number, image), label in batch:
            if number != label.frame:
                raise ValueError(f"Label for {label.frame} on frame {number} in {clip_id}")
            recent.append(image)
        height, width = recent[0].shape[:2]
        padding = size - len(recent)
        images = ball.preprocess_window([*recent, *([recent[-1]] * padding)])
        context = len(recent) - len(batch)
        targets = (None,) * context + tuple(label for _, label in batch) + (None,) * padding
        yield Window(clip_id, images, width, height, targets)


def _load(store: R2ObjectStore, clips: list[TrainingClip]) -> list[Window]:
    result: list[Window] = []
    with tempfile.TemporaryDirectory() as tmp:
        video = Path(tmp) / "clip.mp4"
        for n, item in enumerate(clips, 1):
            clip = item.labelled.clip
            video.write_bytes(store.get(item.key))
            request = ball.ball_request(
                item.key.split("/")[1],
                clip.start_frame,
                clip.end_frame,
                frame_offset=item.offset,
                model=ball.DEFAULT_BALL_MODEL_ID,
                method_version=ball.METHOD_VERSION,
            )
            frames = read_frames(request, video, None)
            result.extend(windows(item.id, frames, item.labelled.labels))
            if n % 20 == 0 or n == len(clips):
                print(f"Decoded {n}/{len(clips)} clips", flush=True)
    return result


def _target(window: Window, label: BallLabel | None) -> tuple[float, float, bool, bool]:
    if label is None or label.state is LabelState.OCCLUDED:
        return 0, 0, False, False
    if label.point is None:
        return 0, 0, False, True
    scale = ball.INPUT_WIDTH / max(window.width, window.height)
    x = ball.INPUT_WIDTH / 2 + ((label.point.x - 0.5) * window.width - 0.5) * scale
    y = ball.INPUT_HEIGHT / 2 + ((label.point.y - 0.5) * window.height - 0.5) * scale
    return x, y, True, True


def heatmap_loss(logits: torch.Tensor, batch: Sequence[Window]) -> torch.Tensor:
    """Mean weighted BCE per supervised frame. Absent frames teach an empty heatmap."""
    params = torch.tensor(
        [[_target(w, label) for label in w.labels] for w in batch],
        device=logits.device,
        dtype=torch.float32,
    )
    x, y, visible, supervised = params[..., None, None].unbind(2)
    dx = torch.arange(logits.shape[-1], device=logits.device) - x
    dy = torch.arange(logits.shape[-2], device=logits.device)[:, None] - y
    targets = visible * torch.exp(-(dx.square() + dy.square()) / (2 * _SIGMA**2))
    loss = binary_cross_entropy_with_logits(
        logits.float(), targets, pos_weight=targets.new_tensor(_POSITIVE_WEIGHT), reduction="none"
    )
    return (loss * supervised).sum() / supervised.sum().clamp_min(1)


def _inputs(batch: Sequence[Window]) -> torch.Tensor:
    images = torch.from_numpy(np.stack([w.images for w in batch]))
    return images.to("cuda", memory_format=torch.channels_last)


def _fit(net: WasbHRNet, data: list[Window], epochs: int) -> list[float]:
    data = [
        w
        for w in data
        if any(label and label.state is not LabelState.OCCLUDED for label in w.labels)
    ]
    if not data:
        raise ValueError("No supervised training frames")
    rng = random.Random(_SEED)
    optimizer = torch.optim.AdamW(net.parameters(), lr=_LEARNING_RATE)
    net.train()
    losses = []
    for epoch in range(1, epochs + 1):
        rng.shuffle(data)
        total = 0.0
        steps = math.ceil(len(data) / _BATCH_SIZE)
        for step, batch in enumerate(batched(data, _BATCH_SIZE, strict=False), 1):
            optimizer.zero_grad(set_to_none=True)
            with torch.autocast("cuda", dtype=torch.bfloat16):
                logits = net(_inputs(batch))
            loss = heatmap_loss(logits, batch)
            value = loss.item()
            if not math.isfinite(value):
                raise ValueError(f"Non-finite training loss on epoch {epoch}, step {step}")
            loss.backward()
            torch.nn.utils.clip_grad_norm_(net.parameters(), 5.0, error_if_nonfinite=True)
            optimizer.step()
            total += value
            if step % 100 == 0 or step == steps:
                print(
                    f"Epoch {epoch}/{epochs}, step {step}/{steps}, BCE {total / step:.3f}",
                    flush=True,
                )
        losses.append(total / steps)
    torch.cuda.synchronize()
    return losses


@torch.inference_mode()
def _predict(net: WasbHRNet, data: list[Window]) -> Predictions:
    net.eval()
    predictions: Predictions = {}
    for batch in batched(data, _BATCH_SIZE, strict=False):
        heatmaps = torch.sigmoid(net(_inputs(batch))).cpu().numpy()
        for w, maps in zip(batch, heatmaps, strict=True):
            points = predictions.setdefault(w.clip_id, [])
            for heatmap, label in zip(maps, w.labels, strict=True):
                if label is not None:
                    points.append(ball.heatmap_peak(heatmap, w.width, w.height))
    return predictions


def run_round(
    clips: list[TrainingClip], epochs: int
) -> tuple[bytes, Predictions, Predictions, dict]:
    if not torch.cuda.is_available():
        raise RuntimeError("Ball training requires a CUDA GPU on Modal")
    if epochs < 1:
        raise ValueError("Training requires at least one epoch")
    started = time.monotonic()
    torch.manual_seed(_SEED)
    weights = ball.BALL_WEIGHTS[ball.DEFAULT_BALL_MODEL_ID]
    checkpoint = ball.ensure_weights(weights, default_model_cache_dir())
    net = WasbHRNet().cuda().to(memory_format=torch.channels_last)
    ball.load_checkpoint(net, checkpoint, "cuda")
    store = R2ObjectStore.from_config(R2Config.from_env())
    train = _load(store, [c for c in clips if c.split is Split.TRAIN])
    fit_start = time.monotonic()
    losses = _fit(net, train, epochs)
    fit_seconds = time.monotonic() - fit_start
    del train

    out = io.BytesIO()
    torch.save({"model_state_dict": net.state_dict()}, out)
    test = _load(store, [c for c in clips if c.split is Split.TEST])
    predict_start = time.monotonic()
    trained = _predict(net, test)
    trained_seconds = time.monotonic() - predict_start
    ball.load_checkpoint(net, checkpoint, "cuda")
    baseline_start = time.monotonic()
    baseline = _predict(net, test)
    settings = {
        "base_model": ball.DEFAULT_BALL_MODEL_ID,
        "base_sha256": weights.sha256,
        "gpu": torch.cuda.get_device_name(),
        "seed": _SEED,
        "epochs": epochs,
        "optimizer": "AdamW",
        "learning_rate": _LEARNING_RATE,
        "batch_windows": _BATCH_SIZE,
        "sigma_px": _SIGMA,
        "positive_weight": _POSITIVE_WEIGHT,
        "threshold": ball.SCORE_THRESHOLD,
        "epoch_bce": losses,
        "fit_seconds": fit_seconds,
        "trained_inference_seconds": trained_seconds,
        "baseline_inference_seconds": time.monotonic() - baseline_start,
        "gpu_seconds": time.monotonic() - started,
    }
    return out.getvalue(), baseline, trained, settings
