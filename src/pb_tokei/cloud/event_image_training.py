"""Train the event network that also sees a picture around the ball. Needs a GPU, so it runs on
Modal, never on this computer outside tests."""

from __future__ import annotations

import io
import time
from collections.abc import Iterator, Mapping, Sequence

import numpy as np
import torch
from torch import nn
from torch.nn.functional import binary_cross_entropy_with_logits
from transformers import ResNetModel

from pb_tokei.ball_event_crops import INPUT_PX
from pb_tokei.ball_event_model import EventClip, features
from pb_tokei.cloud.event_options import Fitted, ImageOptions
from pb_tokei.cloud.event_training import Window, clip_shares, random_batch
from pb_tokei.vision_tasks.event_networks import (
    CROP_MARGIN,
    ImageEventNetwork,
    score_images,
    untrained_encoder,
)

ENCODER_ID = "microsoft/resnet-18"
ENCODER_REVISION = "65a5785d9156231087c481e0c7dd33a5ff6f7e3e"
"""ResNet-18 trained on ImageNet, Apache-2.0."""

type Crops = Mapping[str, torch.Tensor]
"""Each clip's `(frames, 3, CROP_PX, CROP_PX)` RGB `uint8` crops, on the training device."""


def fetch_encoder() -> ResNetModel:
    return ResNetModel.from_pretrained(ENCODER_ID, revision=ENCODER_REVISION)


def _window_pictures(
    crops: Crops, windows: Sequence[Window], rng: np.random.Generator
) -> torch.Tensor:
    """The windows' pictures, each window shifted, mirrored and recoloured as a whole, so neither
    the court's colours nor a perfectly centred ball can be learned by heart."""
    parts = []
    for w in windows:
        top, left = (int(v) for v in rng.integers(0, CROP_MARGIN + 1, 2))
        part = crops[w.clip_id][
            w.start : w.start + w.size, :, top : top + INPUT_PX, left : left + INPUT_PX
        ].float()
        part = part / 255
        if w.mirrored:
            part = part.flip(3)
        grey = part.mean(1, keepdim=True)
        saturation = float(rng.uniform(0, 1.4))
        gain = torch.tensor(rng.uniform(0.7, 1.3, (1, 3, 1, 1)), dtype=part.dtype)
        part = (grey + saturation * (part - grey)) * gain.to(part.device)
        parts.append(part.clamp(0, 1))
    return torch.cat(parts)


def _real_rows(windows: Sequence[Window], length: int, device: torch.device) -> torch.Tensor:
    sizes = torch.tensor([w.size for w in windows], device=device)
    return torch.arange(length, device=device)[None] < sizes[:, None]


def train_image_network(
    clips: Sequence[EventClip],
    crops: Crops,
    encoder: ResNetModel,
    seed: int,
    options: ImageOptions,
    device: torch.device,
) -> ImageEventNetwork:
    if not clips:
        raise ValueError("No clips to train on")
    torch.manual_seed(seed)
    rng = np.random.default_rng(seed)
    network = ImageEventNetwork(encoder).to(device).train()
    trained = [p for p in network.stages.parameters() if p.requires_grad]
    fresh = [*network.head.parameters(), *network.events.parameters()]
    rates = [options.encoder_learning_rate, options.learning_rate]
    optimiser = torch.optim.AdamW(
        [{"params": trained}, {"params": fresh}], lr=options.learning_rate, weight_decay=0.01
    )
    schedule = torch.optim.lr_scheduler.OneCycleLR(optimiser, rates, total_steps=options.steps)
    share = clip_shares(clips)
    for _ in range(options.steps):
        path, wanted, weight, windows = random_batch(clips, share, rng, options)
        path, wanted, weight = (t.to(device) for t in (path, wanted, weight))
        pictures = _window_pictures(crops, windows, rng)
        real = _real_rows(windows, options.window, device)
        with torch.autocast(device.type, dtype=torch.bfloat16, enabled=device.type == "cuda"):
            logits = network(path, pictures, real)
        loss = binary_cross_entropy_with_logits(logits.float(), wanted, weight, reduction="sum")
        optimiser.zero_grad()
        (loss / weight.sum().clamp(min=1)).backward()
        nn.utils.clip_grad_norm_([*trained, *fresh], 1.0)
        optimiser.step()
        schedule.step()
    return network.eval()


def score_image_clip(
    network: ImageEventNetwork, clip: EventClip, crops: Crops, device: torch.device
) -> np.ndarray:
    """`(frames, 2)` scores for the rows inside the Label Clip."""
    path = torch.from_numpy(features(clip)).to(device)
    return score_images(network, path, crops[clip.clip_id]).cpu().numpy()[clip.scored]


def fit_all(
    clips: Sequence[EventClip],
    crops: Mapping[str, np.ndarray],
    jobs: Sequence[tuple[str | None, int]],
    options: ImageOptions,
    encoder_weights: Mapping[str, torch.Tensor],
    device: torch.device,
    limit_seconds: float,
) -> Iterator[Fitted]:
    """Trains one network per job. Stops after the first if the rest wouldn't fit the limit."""
    held = {clip_id: torch.from_numpy(c).to(device) for clip_id, c in crops.items()}
    begun = time.perf_counter()
    for done, (held_out, seed) in enumerate(jobs, 1):
        started = time.perf_counter()
        encoder = untrained_encoder()
        encoder.load_state_dict(encoder_weights)
        rest = [c for c in clips if c.tournament != held_out]
        network = train_image_network(rest, held, encoder, seed, options, device)
        scores = {
            c.clip_id: score_image_clip(network, c, held, device)
            for c in clips
            if c.tournament == held_out
        }
        weights = b""
        if held_out is None:
            buffer = io.BytesIO()
            torch.save({k: v.cpu() for k, v in network.state_dict().items()}, buffer)
            weights = buffer.getvalue()
        yield Fitted(held_out, seed, weights, scores, time.perf_counter() - started)
        spent = time.perf_counter() - begun
        if done == 1 and spent * len(jobs) > limit_seconds:
            raise RuntimeError(
                f"One network took {spent:.0f}s, so {len(jobs)} would pass the "
                f"{limit_seconds:.0f}s limit"
            )
