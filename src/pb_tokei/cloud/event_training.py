"""Train the contact and bounce network on ball tracks. Runs on Modal, never on this computer
outside tests; `cloud.modal_events` holds the job."""

from __future__ import annotations

import io
import time
from collections.abc import Sequence
from dataclasses import dataclass, replace

import numpy as np
import torch
from torch import nn
from torch.nn.functional import binary_cross_entropy_with_logits

from pb_tokei.ball_event_model import FEATURE_COUNT, MARKS, EventClip, features, mirrored, targets
from pb_tokei.cloud.event_options import EventOptions, Fitted
from pb_tokei.vision_tasks.event_networks import EventNetwork, score_path


def _augmented(
    clip: EventClip, rng: np.random.Generator, options: EventOptions
) -> tuple[np.ndarray, bool]:
    """Network inputs for the clip, mirrored half the time, with position noise and gaps, and
    whether it was mirrored."""
    flipped = bool(rng.random() < 0.5)
    if flipped:
        clip = mirrored(clip)
    ball = clip.ball.copy()
    ball[:, :2] += rng.normal(0, options.jitter, (len(ball), 2))
    for _ in range(rng.integers(0, options.drop_spans + 1)):
        start = rng.integers(0, len(ball))
        ball[start : start + rng.integers(1, 9)] = np.nan
    boxes = clip.boxes
    if rng.random() < 0.1:
        boxes = np.full_like(boxes, np.nan)
    return features(replace(clip, ball=ball, boxes=boxes)), flipped


@dataclass(frozen=True)
class Window:
    """Where one row of a batch comes from: rows `start` to `start + size` of a clip's track."""

    clip_id: str
    start: int
    size: int
    mirrored: bool


def random_batch(
    clips: Sequence[EventClip],
    share: np.ndarray,
    rng: np.random.Generator,
    options: EventOptions,
) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor, list[Window]]:
    """Inputs, targets and loss weights of random windows. Rows outside a Label Clip have no
    weight."""
    x = np.zeros((options.batch, options.window, FEATURE_COUNT), dtype=np.float32)
    y = np.zeros((options.batch, options.window, len(MARKS)), dtype=np.float32)
    weight = np.zeros_like(y)
    windows = []
    for row, index in enumerate(rng.choice(len(clips), options.batch, p=share)):
        clip = clips[int(index)]
        inputs, flipped = _augmented(clip, rng, options)
        wanted = targets(clip, options.sigma)
        inside = np.zeros((len(inputs), 1), dtype=np.float32)
        inside[clip.scored] = 1
        start = int(rng.integers(0, max(1, len(inputs) - options.window + 1)))
        part = slice(start, start + options.window)
        size = len(inputs[part])
        windows.append(Window(clip.clip_id, start, size, flipped))
        x[row, :size] = inputs[part]
        y[row, :size] = wanted[part]
        weight[row, :size] = (inside * (1 + options.mark_weight * wanted))[part]

    def channels_first(array: np.ndarray) -> torch.Tensor:
        return torch.from_numpy(array).transpose(1, 2)

    return channels_first(x), channels_first(y), channels_first(weight), windows


def clip_shares(clips: Sequence[EventClip]) -> np.ndarray:
    """How often to draw each clip: by its length, so every frame is as likely."""
    frames = np.array([c.end_frame - c.start_frame + 1 for c in clips], dtype=float)
    return frames / frames.sum()


def train_network(clips: Sequence[EventClip], seed: int, options: EventOptions) -> EventNetwork:
    """One network trained for a fixed number of steps, so no clip is needed to stop it."""
    if not clips:
        raise ValueError("No clips to train on")
    torch.manual_seed(seed)
    rng = np.random.default_rng(seed)
    network = EventNetwork().train()
    optimiser = torch.optim.AdamW(network.parameters(), lr=options.learning_rate, weight_decay=0.01)
    schedule = torch.optim.lr_scheduler.OneCycleLR(
        optimiser, options.learning_rate, total_steps=options.steps
    )
    share = clip_shares(clips)
    for _ in range(options.steps):
        x, y, weight, _ = random_batch(clips, share, rng, options)
        loss = binary_cross_entropy_with_logits(network(x), y, weight, reduction="sum")
        optimiser.zero_grad()
        (loss / weight.sum().clamp(min=1)).backward()
        nn.utils.clip_grad_norm_(network.parameters(), 1.0)
        optimiser.step()
        schedule.step()
    return network.eval()


def score_clip(network: EventNetwork, clip: EventClip) -> np.ndarray:
    """`(frames, 2)` scores for the rows inside the Label Clip."""
    return score_path(network, torch.from_numpy(features(clip))).numpy()[clip.scored]


def fit(
    clips: Sequence[EventClip], held_out: str | None, seed: int, options: EventOptions
) -> Fitted:
    """Trains on every tournament but `held_out` and scores that one's clips."""
    started = time.perf_counter()
    network = train_network([c for c in clips if c.tournament != held_out], seed, options)
    scores = {c.clip_id: score_clip(network, c) for c in clips if c.tournament == held_out}
    buffer = io.BytesIO()
    torch.save(network.state_dict(), buffer)
    return Fitted(held_out, seed, buffer.getvalue(), scores, time.perf_counter() - started)
