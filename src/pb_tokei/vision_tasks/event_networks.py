"""The contact and bounce networks, shared by their training (`pb_tokei.cloud`) and the
`ball_events` Vision Task."""

from __future__ import annotations

import io
from collections.abc import Sequence

import numpy as np
import torch
from torch import nn
from transformers import ResNetConfig, ResNetModel

from pb_tokei.ball_event_crops import CROP_PX, INPUT_PX
from pb_tokei.ball_event_model import FEATURE_COUNT, MARKS

WIDTH = 32
_DILATIONS = (1, 2, 4, 8, 16)
"""Dilations of the five blocks, each with two size-3 convolutions."""

REACH_FRAMES = sum(2 * dilation for dilation in _DILATIONS)
"""How far either side of a frame the networks look, about a second: the hit before a bounce and
the one after. `ball_events.SCORE_CONTEXT_FRAMES` must cover it."""


class _Block(nn.Module):
    def __init__(self, width: int, dilation: int) -> None:
        super().__init__()
        self.body = nn.Sequential(
            nn.Conv1d(width, width, 3, padding=dilation, dilation=dilation),
            nn.GroupNorm(8, width),
            nn.GELU(),
            nn.Dropout(0.2),
            nn.Conv1d(width, width, 3, padding=dilation, dilation=dilation),
            nn.GroupNorm(8, width),
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return nn.functional.gelu(x + self.body(x))


class EventNetwork(nn.Module):
    """`(batch, inputs, frames)` to `(batch, 2, frames)` logits."""

    def __init__(self, width: int = WIDTH, inputs: int = FEATURE_COUNT) -> None:
        super().__init__()
        self.net = nn.Sequential(
            nn.Conv1d(inputs, width, 1),
            *(_Block(width, d) for d in _DILATIONS),
            nn.Conv1d(width, len(MARKS), 1),
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.net(x)


PICTURE_FEATURES = 48
CROP_MARGIN = CROP_PX - INPUT_PX
_STAGES = 3
"""ResNet stages kept. The fourth is three quarters of the weights and sees 3x3 cells here."""
_MEAN = (0.485, 0.456, 0.406)
_STD = (0.229, 0.224, 0.225)


def untrained_encoder() -> ResNetModel:
    """ResNet-18 with random weights, to load trained ones into."""
    return ResNetModel(
        ResNetConfig(
            embedding_size=64,
            hidden_sizes=[64, 128, 256, 512],
            depths=[2, 2, 2, 2],
            layer_type="basic",
        )
    )


class ImageEventNetwork(nn.Module):
    """The path inputs and one picture per frame, to `(batch, 2, frames)` logits."""

    mean: torch.Tensor
    std: torch.Tensor

    def __init__(self, encoder: ResNetModel) -> None:
        super().__init__()
        self.embedder = encoder.embedder
        self.stages = nn.ModuleList(list(encoder.encoder.stages)[:_STAGES])
        # Edges and textures learned from a million photos: 725 marks can't improve them.
        for module in (self.embedder, self.stages[0]):
            module.requires_grad_(False)
        cells = (INPUT_PX // 16) ** 2
        self.head = nn.Sequential(
            nn.Conv2d(256, 16, 1),
            nn.Flatten(),
            nn.GELU(),
            nn.Dropout(0.3),
            nn.Linear(16 * cells, PICTURE_FEATURES),
        )
        self.events = EventNetwork(48, FEATURE_COUNT + PICTURE_FEATURES)
        self.register_buffer("mean", torch.tensor(_MEAN).view(1, 3, 1, 1), persistent=False)
        self.register_buffer("std", torch.tensor(_STD).view(1, 3, 1, 1), persistent=False)

    def train(self, mode: bool = True) -> ImageEventNetwork:
        """Keeps BatchNorm on its ImageNet statistics: one batch holds only eight scenes."""
        super().train(mode)
        self.embedder.eval()
        self.stages.eval()
        return self

    def encode(self, pictures: torch.Tensor) -> torch.Tensor:
        """`(n, 3, INPUT_PX, INPUT_PX)` in 0 to 1, to `(n, PICTURE_FEATURES)`."""
        x = self.embedder((pictures - self.mean) / self.std)
        for stage in self.stages:
            x = stage(x)
        return self.head(x)

    def forward(
        self, path: torch.Tensor, pictures: torch.Tensor, real: torch.Tensor
    ) -> torch.Tensor:
        """`real` is `(batch, frames)`, True where a window has a frame. `pictures` holds those
        frames only, in order."""
        encoded = self.encode(pictures)
        seen = encoded.new_zeros((*real.shape, PICTURE_FEATURES))
        seen[real] = encoded
        return self.events(torch.cat([path, seen.transpose(1, 2)], dim=1))


@torch.inference_mode()
def score_path(network: EventNetwork, inputs: torch.Tensor) -> torch.Tensor:
    """`(frames, 2)` scores of `(frames, FEATURE_COUNT)` path inputs."""
    return network(inputs.T[None])[0].sigmoid().T


@torch.inference_mode()
def score_images(
    network: ImageEventNetwork, inputs: torch.Tensor, crops: torch.Tensor
) -> torch.Tensor:
    """`score_path` with each frame's `(3, CROP_PX, CROP_PX)` RGB `uint8` crop."""
    middle = slice(CROP_MARGIN // 2, CROP_MARGIN // 2 + INPUT_PX)
    pictures = crops[:, :, middle, middle]
    seen = torch.cat([network.encode(part.float() / 255) for part in pictures.split(512)])
    return network.events(torch.cat([inputs, seen], dim=1).T[None])[0].sigmoid().T


def bundle_weights(path: Sequence[bytes], images: Sequence[bytes]) -> bytes:
    """One weights file from the final networks of a path round and of an image round."""
    if not path or not images:
        raise ValueError("An event model needs both path and image networks")

    def states(files: Sequence[bytes]) -> list[dict[str, torch.Tensor]]:
        return [
            torch.load(io.BytesIO(data), map_location="cpu", weights_only=True) for data in files
        ]

    buffer = io.BytesIO()
    torch.save({"path": states(path), "images": states(images)}, buffer)
    data = buffer.getvalue()
    load_event_networks(data, torch.device("cpu"))  # Fails now rather than on the worker.
    return data


def load_event_networks(
    data: bytes, device: torch.device
) -> tuple[list[EventNetwork], list[ImageEventNetwork]]:
    """`bundle_weights` output as networks ready to score."""
    states = torch.load(io.BytesIO(data), map_location="cpu", weights_only=True)
    path, images = [], []
    for state in states["path"]:
        network = EventNetwork()
        network.load_state_dict(state)
        path.append(network.to(device).eval())
    for state in states["images"]:
        network = ImageEventNetwork(untrained_encoder())
        network.load_state_dict(state)
        images.append(network.to(device).eval())
    return path, images


def average_scores(
    path: Sequence[EventNetwork],
    images: Sequence[ImageEventNetwork],
    inputs: torch.Tensor,
    crops: torch.Tensor,
) -> np.ndarray:
    """`(frames, 2)` scores: the mean of the path networks' mean and the image networks' mean."""
    of_path = torch.stack([score_path(network, inputs) for network in path]).mean(0)
    of_images = torch.stack([score_images(network, inputs, crops) for network in images]).mean(0)
    return ((of_path + of_images) / 2).cpu().numpy()
