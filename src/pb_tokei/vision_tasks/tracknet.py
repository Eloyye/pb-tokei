"""TrackNetV3's two networks: TrackNet, which finds the ball in 8 frames at once, and InpaintNet,
the trajectory rectifier that fills gaps in TrackNet's points.

Vendored from qaz812345/TrackNetV3 `model.py` at 6eda442, with the inpaint mask and rectification
steps from its `test.py` and `predict.py` (non-overlapping windows). Module and parameter names
match upstream so its checkpoints load strictly. Two changes: TrackNet returns logits, so
training can use a numerically stable loss in bfloat16 (upstream ends `forward` with a
parameter-free sigmoid), and `padding="same"` is spelled out as `padding=1`.

Copyright (c) 2024 qaz812345. Licensed under the MIT License.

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

import math
from collections.abc import Sequence

import numpy as np
import torch
from torch import nn

FRAMES_PER_WINDOW = 8
"""TrackNetV3's published `seq_len`."""

INPUT_CHANNELS = 3 * (FRAMES_PER_WINDOW + 1)
"""Its published `bg_mode='concat'`: the background's RGB, then each frame's."""

COORDINATE_FLOOR = 50 / math.hypot(288, 512)
"""Upstream's `COOR_TH`: a rectified point this near the top-left corner in both axes means no
ball, since upstream writes a missing point as (0, 0)."""

EDGE_FRACTION = 0.05
"""Upstream's `th_h = h * 0.05`: a gap is filled only where the ball sat below the top 5% of the
frame on both of its sides, so a ball that left over the top stays gone."""


class Conv2DBlock(nn.Module):
    def __init__(self, in_dim: int, out_dim: int) -> None:
        super().__init__()
        self.conv = nn.Conv2d(in_dim, out_dim, kernel_size=3, padding=1, bias=False)
        self.bn = nn.BatchNorm2d(out_dim)
        self.relu = nn.ReLU()

    def forward(self, x: torch.Tensor) -> torch.Tensor:  # ty: ignore[invalid-mutable-override]
        return self.relu(self.bn(self.conv(x)))


class Double2DConv(nn.Module):
    def __init__(self, in_dim: int, out_dim: int) -> None:
        super().__init__()
        self.conv_1 = Conv2DBlock(in_dim, out_dim)
        self.conv_2 = Conv2DBlock(out_dim, out_dim)

    def forward(self, x: torch.Tensor) -> torch.Tensor:  # ty: ignore[invalid-mutable-override]
        return self.conv_2(self.conv_1(x))


class Triple2DConv(nn.Module):
    def __init__(self, in_dim: int, out_dim: int) -> None:
        super().__init__()
        self.conv_1 = Conv2DBlock(in_dim, out_dim)
        self.conv_2 = Conv2DBlock(out_dim, out_dim)
        self.conv_3 = Conv2DBlock(out_dim, out_dim)

    def forward(self, x: torch.Tensor) -> torch.Tensor:  # ty: ignore[invalid-mutable-override]
        return self.conv_3(self.conv_2(self.conv_1(x)))


class TrackNet(nn.Module):
    """(B, 27, 288, 512) background and 8 frames, RGB in [0, 1], oldest frame first, to
    (B, 8, 288, 512) logits. Any height and width divisible by 8 work."""

    def __init__(self) -> None:
        super().__init__()
        self.down_block_1 = Double2DConv(INPUT_CHANNELS, 64)
        self.down_block_2 = Double2DConv(64, 128)
        self.down_block_3 = Triple2DConv(128, 256)
        self.bottleneck = Triple2DConv(256, 512)
        self.up_block_1 = Triple2DConv(768, 256)
        self.up_block_2 = Double2DConv(384, 128)
        self.up_block_3 = Double2DConv(192, 64)
        self.predictor = nn.Conv2d(64, FRAMES_PER_WINDOW, (1, 1))
        self.pool = nn.MaxPool2d((2, 2), stride=(2, 2))
        self.up = nn.Upsample(scale_factor=2)

    def forward(self, x: torch.Tensor) -> torch.Tensor:  # ty: ignore[invalid-mutable-override]
        x1 = self.down_block_1(x)
        x2 = self.down_block_2(self.pool(x1))
        x3 = self.down_block_3(self.pool(x2))
        x = self.bottleneck(self.pool(x3))
        x = self.up_block_1(torch.cat([self.up(x), x3], dim=1))
        x = self.up_block_2(torch.cat([self.up(x), x2], dim=1))
        x = self.up_block_3(torch.cat([self.up(x), x1], dim=1))
        return self.predictor(x)


class Conv1DBlock(nn.Module):
    def __init__(self, in_dim: int, out_dim: int) -> None:
        super().__init__()
        self.conv = nn.Conv1d(in_dim, out_dim, kernel_size=3, padding=1, bias=True)
        self.relu = nn.LeakyReLU()

    def forward(self, x: torch.Tensor) -> torch.Tensor:  # ty: ignore[invalid-mutable-override]
        return self.relu(self.conv(x))


class Double1DConv(nn.Module):
    def __init__(self, in_dim: int, out_dim: int) -> None:
        super().__init__()
        self.conv_1 = Conv1DBlock(in_dim, out_dim)
        self.conv_2 = Conv1DBlock(out_dim, out_dim)

    def forward(self, x: torch.Tensor) -> torch.Tensor:  # ty: ignore[invalid-mutable-override]
        return self.conv_2(self.conv_1(x))


class InpaintNet(nn.Module):
    """(B, L, 2) normalised points and (B, L, 1) inpaint mask to (B, L, 2) rectified points."""

    def __init__(self) -> None:
        super().__init__()
        self.down_1 = Conv1DBlock(3, 32)
        self.down_2 = Conv1DBlock(32, 64)
        self.down_3 = Conv1DBlock(64, 128)
        self.buttleneck = Double1DConv(128, 256)
        self.up_1 = Conv1DBlock(384, 128)
        self.up_2 = Conv1DBlock(192, 64)
        self.up_3 = Conv1DBlock(96, 32)
        self.predictor = nn.Conv1d(32, 2, 3, padding=1)
        self.sigmoid = nn.Sigmoid()

    def forward(self, x: torch.Tensor, m: torch.Tensor) -> torch.Tensor:  # ty: ignore[invalid-mutable-override]
        x = torch.cat([x, m], dim=2).permute(0, 2, 1)
        x1 = self.down_1(x)
        x2 = self.down_2(x1)
        x3 = self.down_3(x2)
        x = self.buttleneck(x3)
        x = self.up_1(torch.cat([x, x3], dim=1))
        x = self.up_2(torch.cat([x, x2], dim=1))
        x = self.up_3(torch.cat([x, x1], dim=1))
        return self.sigmoid(self.predictor(x)).permute(0, 2, 1)


def inpaint_mask(points: Sequence[tuple[float, float] | None]) -> list[bool]:
    """Upstream's `generate_inpaint_mask` on normalised points: which missing frames to fill. A
    gap is filled when the ball sat below the top `EDGE_FRACTION` of the frame on both of its
    sides, and a leading gap when it did where it first appears. Like upstream, a gap that
    starts on the second frame or reaches the last one is never filled."""
    mask = [False] * len(points)
    n = len(points)
    i = j = 0
    while j < n:
        while i < n - 1 and points[i] is not None:
            i += 1
        j = i
        while j < n - 1 and points[j] is None:
            j += 1
        if j == i:
            break
        after = points[j]
        before = points[i - 1] if i > 0 else None
        if i == 0 and after is not None and after[1] > EDGE_FRACTION:
            mask[:j] = [True] * j
        elif (
            i > 1
            and before is not None
            and before[1] > EDGE_FRACTION
            and (after is not None and after[1] > EDGE_FRACTION)
        ):
            mask[i:j] = [True] * (j - i)
        i = j
    return mask


@torch.inference_mode()
def rectify(
    net: InpaintNet, points: Sequence[tuple[float, float] | None], seq_len: int, device: str
) -> list[tuple[float, float] | None]:
    """TrackNetV3's rectification over one segment, in non-overlapping windows of `seq_len`
    with the last one padded by repeating the final point, as upstream's `nonoverlap` mode does.
    Only masked frames change; a point that lands at the corner means no ball."""
    mask = inpaint_mask(points)
    coords = np.array([(0.0, 0.0) if p is None else p for p in points], np.float32).reshape(-1, 2)
    result: list[tuple[float, float] | None] = []
    for start in range(0, len(points), seq_len):
        part = slice(start, start + seq_len)
        x, m = coords[part], np.array(mask[part], np.float32)[:, None]
        pad = seq_len - len(x)
        x = np.concatenate([x, np.repeat(x[-1:], pad, 0)])
        m = np.concatenate([m, np.repeat(m[-1:], pad, 0)])
        xt = torch.from_numpy(x)[None].to(device)
        mt = torch.from_numpy(m)[None].to(device)
        out = (net(xt, mt) * mt + xt * (1 - mt))[0, : seq_len - pad].float().cpu().numpy()
        for px, py in out.tolist():
            gone = px < COORDINATE_FLOOR and py < COORDINATE_FLOOR
            result.append(None if gone else (px, py))
    return result
