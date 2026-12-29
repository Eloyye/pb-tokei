"""Settings of an event network training job, importable without torch or Modal."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass

import numpy as np

CPU_CORES = 1
"""A network this small trains no faster per core on more of them."""
MEMORY_MIB = 2048
TIMEOUT_SECONDS = 900
"""Limit for one network."""
MAX_CONTAINERS = 8


@dataclass(frozen=True)
class EventOptions:
    steps: int = 1200
    batch: int = 32
    window: int = 128
    seeds: int = 3
    """Networks whose scores are averaged."""
    learning_rate: float = 2e-3
    sigma: float = 1.5
    """Frames of tolerance in the target around a mark."""
    mark_weight: float = 8.0
    """Extra loss on frames at a mark, which are about 1 in 40."""
    drop_spans: int = 2
    """Most stretches of track hidden per window. The tracker learned from some of this footage,
    so its tracks are cleaner here than on a new tournament."""
    jitter: float = 0.0008
    """Noise added to ball positions, about 1.5 px at 1080p."""
    seconds_per_step: float = 0.15
    """Estimated time of one step on the training container, for pricing: 0.061 s measured on one
    core of an M-series Mac, times 2.5 for a slower cloud core."""


DEFAULT_OPTIONS = EventOptions()


IMAGE_CPU_CORES = 2
IMAGE_MEMORY_MIB = 8192
IMAGE_TIMEOUT_SECONDS = 5400
"""Limit for the whole image job, which trains its networks one after another on one GPU."""


@dataclass(frozen=True)
class ImageOptions(EventOptions):
    """The network that also sees a picture around the ball on every frame."""

    steps: int = 800
    batch: int = 8
    window: int = 96
    learning_rate: float = 1e-3
    encoder_learning_rate: float = 1e-4
    """Lower, because the picture encoder starts from ImageNet weights."""
    seconds_per_step: float = 0.2
    """Estimated on an L4 for 768 pictures: see docs/cloud-gpu.md."""


@dataclass(frozen=True)
class Fitted:
    """One trained network and its scores on the tournament it never saw. `held_out` is None for a
    network trained on everything."""

    held_out: str | None
    seed: int
    weights: bytes
    scores: Mapping[str, np.ndarray]
    seconds: float


def training_jobs(
    tournaments: Sequence[str], options: EventOptions
) -> list[tuple[str | None, int]]:
    """The tournament each network leaves out and its seed. The last ones leave out none."""
    names = sorted(set(tournaments))
    if len(names) < 2:
        raise ValueError("Holding a tournament out needs clips from at least two")
    return [(name, seed) for name in (*names, None) for seed in range(options.seeds)]


def mean_scores(fitted: Sequence[Fitted]) -> dict[str, np.ndarray]:
    """Each clip's scores, averaged over the networks that never saw it."""
    clip_ids = {clip_id for f in fitted for clip_id in f.scores}
    return {
        clip_id: np.mean([f.scores[clip_id] for f in fitted if clip_id in f.scores], axis=0)
        for clip_id in sorted(clip_ids)
    }
