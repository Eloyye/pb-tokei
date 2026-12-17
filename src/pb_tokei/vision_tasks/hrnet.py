"""The HRNet that WASB-SBDT uses to find the ball, in its tennis configuration (ADR 0022), and
BlurBall's variant of it.

Vendored from nttcom/WASB-SBDT `src/models/hrnet.py`, itself adapted from Microsoft's HRNet
`cls_hrnet.py`, and reduced to the one configuration that the tennis checkpoint and the models
fine-tuned from it need: 3 stacked RGB frames in, one heatmap logit per frame out, both at
288x512. Module and parameter names match
upstream so its checkpoints load strictly. Where upstream leaves a `None` in a layer list (a
branch passed through as is), this keeps the parameter-free `nn.Identity`.

`squeeze_excite=True` gives cogsys-tuebingen/blurball's `src/models/blurball.py` at 2f0f549:
the same network with a Squeeze-and-Excitation block at the end of every basic block. BlurBall's
repository builds on WASB-SBDT and is released under WASB-SBDT's MIT licence.

Copyright (c) Microsoft. Licensed under the MIT License.
Copyright (c) 2023 NTT Communications Corporation. Licensed under the MIT License.

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
associated documentation files (the "Software"), to deal in the Software without restriction,
including without limitation the rights to use, copy, modify, merge, publish, distribute,
sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions: The above copyright notice and this
permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT
OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import cast

import torch
from torch import nn

from pb_tokei.vision_tasks.ball import FRAMES_PER_WINDOW

_STEM_CHANNELS = 64
_STAGE1_PLANES = 32
_STAGE_CHANNELS = ((16, 32), (16, 32, 64), (16, 32, 64, 128))
_BLOCKS_PER_BRANCH = 2
_SE_REDUCTION = 16


def _conv3x3(in_planes: int, out_planes: int, stride: int = 1) -> nn.Conv2d:
    return nn.Conv2d(in_planes, out_planes, kernel_size=3, stride=stride, padding=1, bias=False)


class SEBlock(nn.Module):
    """BlurBall's Squeeze-and-Excitation: scales each channel by a gate from its global mean."""

    def __init__(self, channels: int) -> None:
        super().__init__()
        self.pool = nn.AdaptiveAvgPool2d(1)
        self.fc = nn.Sequential(
            nn.Linear(channels, channels // _SE_REDUCTION, bias=False),
            nn.ReLU(inplace=True),
            nn.Linear(channels // _SE_REDUCTION, channels, bias=False),
            nn.Sigmoid(),
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:  # ty: ignore[invalid-mutable-override]
        gate = self.fc(self.pool(x).flatten(1))
        return x * gate[:, :, None, None]


class BasicBlock(nn.Module):
    def __init__(self, planes: int, squeeze_excite: bool = False) -> None:
        super().__init__()
        self.conv1 = _conv3x3(planes, planes)
        self.bn1 = nn.BatchNorm2d(planes)
        self.relu = nn.ReLU(inplace=True)
        self.conv2 = _conv3x3(planes, planes)
        self.bn2 = nn.BatchNorm2d(planes)
        self.se = SEBlock(planes) if squeeze_excite else nn.Identity()

    def forward(self, x: torch.Tensor) -> torch.Tensor:  # ty: ignore[invalid-mutable-override]
        out = self.relu(self.bn1(self.conv1(x)))
        out = self.se(self.bn2(self.conv2(out)))
        return self.relu(out + x)


class Bottleneck(nn.Module):
    expansion = 4

    def __init__(self, inplanes: int, planes: int) -> None:
        super().__init__()
        out_planes = planes * self.expansion
        self.conv1 = nn.Conv2d(inplanes, planes, kernel_size=1, bias=False)
        self.bn1 = nn.BatchNorm2d(planes)
        self.conv2 = _conv3x3(planes, planes)
        self.bn2 = nn.BatchNorm2d(planes)
        self.conv3 = nn.Conv2d(planes, out_planes, kernel_size=1, bias=False)
        self.bn3 = nn.BatchNorm2d(out_planes)
        self.relu = nn.ReLU(inplace=True)
        self.downsample = nn.Sequential(
            nn.Conv2d(inplanes, out_planes, kernel_size=1, bias=False),
            nn.BatchNorm2d(out_planes),
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:  # ty: ignore[invalid-mutable-override]
        out = self.relu(self.bn1(self.conv1(x)))
        out = self.relu(self.bn2(self.conv2(out)))
        out = self.bn3(self.conv3(out))
        return self.relu(out + self.downsample(x))


def _fuse_layer(channels: Sequence[int], i: int, j: int) -> nn.Module:
    """Brings branch `j`'s output to branch `i`'s resolution and channels."""
    if j > i:
        return nn.Sequential(
            nn.Conv2d(channels[j], channels[i], kernel_size=1, bias=False),
            nn.BatchNorm2d(channels[i]),
            nn.Upsample(scale_factor=2 ** (j - i), mode="nearest"),
        )
    if j == i:
        return nn.Identity()
    steps: list[nn.Module] = []
    for k in range(i - j):
        if k == i - j - 1:
            steps.append(
                nn.Sequential(_conv3x3(channels[j], channels[i], 2), nn.BatchNorm2d(channels[i]))
            )
        else:
            steps.append(
                nn.Sequential(
                    _conv3x3(channels[j], channels[j], 2),
                    nn.BatchNorm2d(channels[j]),
                    nn.ReLU(inplace=True),
                )
            )
    return nn.Sequential(*steps)


class HighResolutionModule(nn.Module):
    """Runs each resolution branch, then sums every branch into every other one."""

    def __init__(self, channels: Sequence[int], squeeze_excite: bool) -> None:
        super().__init__()
        n = len(channels)
        self.branches = nn.ModuleList(
            nn.Sequential(*(BasicBlock(c, squeeze_excite) for _ in range(_BLOCKS_PER_BRANCH)))
            for c in channels
        )
        self.fuse_layers = nn.ModuleList(
            nn.ModuleList(_fuse_layer(channels, i, j) for j in range(n)) for i in range(n)
        )
        self.relu = nn.ReLU(inplace=True)

    def forward(self, xs: list[torch.Tensor]) -> list[torch.Tensor]:  # ty: ignore[invalid-mutable-override]
        xs = [branch(x) for branch, x in zip(self.branches, xs, strict=True)]
        fused: list[torch.Tensor] = []
        for layers in self.fuse_layers:
            # Summed from branch 0 up, as upstream does, so float rounding matches its outputs.
            terms = [layer(x) for layer, x in zip(cast(nn.ModuleList, layers), xs, strict=True)]
            y = terms[0]
            for term in terms[1:]:
                y = y + term
            fused.append(self.relu(y))
        return fused


def _transition(previous: Sequence[int], current: Sequence[int]) -> nn.ModuleList:
    """Adapts the existing branches' channels and adds one branch at half the resolution."""
    layers: list[nn.Module] = []
    for i, channels in enumerate(current):
        if i < len(previous):
            layers.append(
                nn.Identity()
                if channels == previous[i]
                else nn.Sequential(
                    _conv3x3(previous[i], channels), nn.BatchNorm2d(channels), nn.ReLU(inplace=True)
                )
            )
        else:
            layers.append(
                nn.Sequential(
                    nn.Sequential(
                        _conv3x3(previous[-1], channels, 2),
                        nn.BatchNorm2d(channels),
                        nn.ReLU(inplace=True),
                    )
                )
            )
    return nn.ModuleList(layers)


class WasbHRNet(nn.Module):
    """(B, 9, 288, 512) normalised RGB frames, oldest first, to (B, 3, 288, 512) logits. With
    `squeeze_excite`, BlurBall's network: the same input and output."""

    def __init__(self, *, squeeze_excite: bool = False) -> None:
        super().__init__()
        self.conv1 = _conv3x3(3 * FRAMES_PER_WINDOW, _STEM_CHANNELS)
        self.bn1 = nn.BatchNorm2d(_STEM_CHANNELS)
        self.conv2 = _conv3x3(_STEM_CHANNELS, _STEM_CHANNELS)
        self.bn2 = nn.BatchNorm2d(_STEM_CHANNELS)
        self.relu = nn.ReLU(inplace=True)
        self.layer1 = nn.Sequential(Bottleneck(_STEM_CHANNELS, _STAGE1_PLANES))
        stage1_out = [_STAGE1_PLANES * Bottleneck.expansion]
        stage2, stage3, stage4 = _STAGE_CHANNELS
        self.transition1 = _transition(stage1_out, stage2)
        self.stage2 = nn.Sequential(HighResolutionModule(stage2, squeeze_excite))
        self.transition2 = _transition(stage2, stage3)
        self.stage3 = nn.Sequential(HighResolutionModule(stage3, squeeze_excite))
        self.transition3 = _transition(stage3, stage4)
        self.stage4 = nn.Sequential(HighResolutionModule(stage4, squeeze_excite))
        self.final_layers = nn.ModuleList([nn.Conv2d(stage4[0], FRAMES_PER_WINDOW, kernel_size=1)])

    def forward(self, x: torch.Tensor) -> torch.Tensor:  # ty: ignore[invalid-mutable-override]
        x = self.relu(self.bn1(self.conv1(x)))
        x = self.relu(self.bn2(self.conv2(x)))
        xs = [self.layer1(x)]
        for transition, stage in (
            (self.transition1, self.stage2),
            (self.transition2, self.stage3),
            (self.transition3, self.stage4),
        ):
            inputs = [layer(xs[min(i, len(xs) - 1)]) for i, layer in enumerate(transition)]
            xs = stage(inputs)
        return self.final_layers[0](xs[0])
