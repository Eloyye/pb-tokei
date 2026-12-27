"""The Landmark network: one broadcast frame in, a heatmap for each Landmark out.

A ConvNeXt-Tiny backbone (Liu et al. 2022) with a feature pyramid down to a quarter of the input's
size. `scripts/landmarks/` trains it. The backbone is written out here with the parameter names of
the library that trains it, so its checkpoints load without that library.
"""

from __future__ import annotations

import torch
from torch import nn
from torch.nn import functional as F

INPUT_WIDTH, INPUT_HEIGHT = 960, 544
LANDMARKS, LINES = 12, 8
"""The network also learns the 8 court lines, which only training reads."""

_DEPTHS = (3, 3, 9, 3)
_WIDTHS = (96, 192, 384, 768)
_CHANNELS = 128
_MEAN = (0.485, 0.456, 0.406)
_STD = (0.229, 0.224, 0.225)


class _ChannelNorm(nn.LayerNorm):
    """A layer norm over the channels of a `(B, C, H, W)` tensor."""

    def __init__(self, channels: int) -> None:
        super().__init__(channels, eps=1e-6)

    def forward(self, input: torch.Tensor) -> torch.Tensor:
        return super().forward(input.permute(0, 2, 3, 1)).permute(0, 3, 1, 2)


class _Mlp(nn.Module):
    def __init__(self, channels: int) -> None:
        super().__init__()
        self.fc1 = nn.Linear(channels, 4 * channels)
        self.fc2 = nn.Linear(4 * channels, channels)

    def forward(self, x: torch.Tensor) -> torch.Tensor:  # ty: ignore[invalid-mutable-override]
        return self.fc2(F.gelu(self.fc1(x)))


class _Block(nn.Module):
    def __init__(self, channels: int) -> None:
        super().__init__()
        self.conv_dw = nn.Conv2d(channels, channels, 7, padding=3, groups=channels)
        self.norm = nn.LayerNorm(channels, eps=1e-6)
        self.mlp = _Mlp(channels)
        self.gamma = nn.Parameter(torch.ones(channels))

    def forward(self, x: torch.Tensor) -> torch.Tensor:  # ty: ignore[invalid-mutable-override]
        y = self.mlp(self.norm(self.conv_dw(x).permute(0, 2, 3, 1)))
        return x + (y * self.gamma).permute(0, 3, 1, 2)


class _Stage(nn.Module):
    def __init__(self, inputs: int, channels: int, depth: int, *, first: bool) -> None:
        super().__init__()
        self.downsample = (
            nn.Identity()
            if first
            else nn.Sequential(_ChannelNorm(inputs), nn.Conv2d(inputs, channels, 2, stride=2))
        )
        self.blocks = nn.Sequential(*(_Block(channels) for _ in range(depth)))

    def forward(self, x: torch.Tensor) -> torch.Tensor:  # ty: ignore[invalid-mutable-override]
        return self.blocks(self.downsample(x))


class _Backbone(nn.Module):
    """Features at a 4th, 8th, 16th and 32nd of the frame's size."""

    def __init__(self) -> None:
        super().__init__()
        self.stem_0 = nn.Conv2d(3, _WIDTHS[0], 4, stride=4)
        self.stem_1 = _ChannelNorm(_WIDTHS[0])
        inputs = (_WIDTHS[0], *_WIDTHS)
        for i, (channels, depth) in enumerate(zip(_WIDTHS, _DEPTHS, strict=True)):
            self.add_module(f"stages_{i}", _Stage(inputs[i], channels, depth, first=i == 0))

    def forward(self, x: torch.Tensor) -> list[torch.Tensor]:  # ty: ignore[invalid-mutable-override]
        x = self.stem_1(self.stem_0(x))
        features = []
        for i in range(len(_WIDTHS)):
            x = self.get_submodule(f"stages_{i}")(x)
            features.append(x)
        return features


def _conv(inputs: int, outputs: int) -> nn.Sequential:
    return nn.Sequential(
        nn.Conv2d(inputs, outputs, 3, padding=1, bias=False), nn.GroupNorm(16, outputs), nn.GELU()
    )


class LandmarkNetwork(nn.Module):
    """Takes `(B, 3, INPUT_HEIGHT, INPUT_WIDTH)` BGR frames of 0 to 255; gives a quarter-size
    `(B, LANDMARKS + LINES, H, W)` map of logits, Landmarks first in `Landmark` order."""

    mean: torch.Tensor
    std: torch.Tensor

    def __init__(self) -> None:
        super().__init__()
        self.backbone = _Backbone()
        self.lateral = nn.ModuleList(nn.Conv2d(c, _CHANNELS, 1) for c in _WIDTHS)
        self.smooth = nn.ModuleList(_conv(_CHANNELS, _CHANNELS) for _ in _WIDTHS)
        # Which end of the court is which takes the whole frame to tell.
        self.context = nn.Sequential(nn.AdaptiveAvgPool2d(1), nn.Conv2d(_WIDTHS[-1], _CHANNELS, 1))
        self.head = nn.Sequential(
            _conv(_CHANNELS, _CHANNELS),
            _conv(_CHANNELS, _CHANNELS),
            nn.Conv2d(_CHANNELS, LANDMARKS + LINES, 1),
        )
        self.register_buffer("mean", torch.tensor(_MEAN).view(1, 3, 1, 1) * 255)
        self.register_buffer("std", torch.tensor(_STD).view(1, 3, 1, 1) * 255)

    def forward(self, bgr: torch.Tensor) -> torch.Tensor:  # ty: ignore[invalid-mutable-override]
        features = self.backbone((bgr.flip(1) - self.mean) / self.std)
        x = self.smooth[-1](self.lateral[-1](features[-1]) + self.context(features[-1]))
        for i in range(len(features) - 2, -1, -1):
            x = F.interpolate(x, size=features[i].shape[-2:], mode="bilinear", align_corners=False)
            x = self.smooth[i](x + self.lateral[i](features[i]))
        return self.head(x)


def heatmap_peaks(logits: torch.Tensor, count: int = 3) -> torch.Tensor:
    """The best `count` peaks of each Landmark, `(B, LANDMARKS, count, 3)`: x and y, normalised
    to the frame, and the score from 0 to 1."""
    heat = logits[:, :LANDMARKS].float().sigmoid()
    height, width = heat.shape[-2:]
    top = heat * (heat == F.max_pool2d(heat, 7, 1, 3))
    score, index = top.flatten(2).topk(count)
    y, x = index // width, index % width
    # The peak's centre of mass over 5 x 5 cells places it between cells.
    around = torch.arange(-2, 3, device=heat.device)
    dy, dx = (d.flatten() for d in torch.meshgrid(around, around, indexing="ij"))
    padded = F.pad(heat, (2, 2, 2, 2)).flatten(2)[:, :, None].expand(-1, -1, count, -1)
    near = padded.gather(3, (y[..., None] + 2 + dy) * (width + 4) + x[..., None] + 2 + dx)
    total = near.sum(-1).clamp_min(1e-6)
    return torch.stack(
        [
            (x + (near * dx).sum(-1) / total + 0.5) / width,
            (y + (near * dy).sum(-1) / total + 0.5) / height,
            score,
        ],
        -1,
    )
