"""Tests for running the Landmark network on one frame."""

from __future__ import annotations

import numpy as np
import pytest
import torch

from pb_tokei import landmark_model
from pb_tokei.landmark_network import (
    INPUT_HEIGHT,
    INPUT_WIDTH,
    LANDMARKS,
    LINES,
    LandmarkNetwork,
    heatmap_peaks,
)


def _logits(col: float, row: float) -> torch.Tensor:
    """A quarter-size map whose every Landmark peaks at heatmap cell `(col, row)`."""
    ys, xs = torch.meshgrid(
        torch.arange(INPUT_HEIGHT // 4), torch.arange(INPUT_WIDTH // 4), indexing="ij"
    )
    heat = 0.9 * torch.exp(-((xs - col) ** 2 + (ys - row) ** 2) / (2 * 1.5**2))
    return torch.logit(heat, eps=1e-6).expand(1, LANDMARKS + LINES, -1, -1)


def test_a_peak_lies_between_heatmap_cells() -> None:
    x, y, score = heatmap_peaks(_logits(100.3, 60.6))[0, 0, 0].tolist()

    assert x * INPUT_WIDTH / 4 - 0.5 == pytest.approx(100.3, abs=0.2)
    assert y * INPUT_HEIGHT / 4 - 0.5 == pytest.approx(60.6, abs=0.2)
    assert 0.8 < score <= 0.9


def test_a_peak_at_the_frames_edge_stays_there() -> None:
    x, y, _score = heatmap_peaks(_logits(0.0, INPUT_HEIGHT / 4 - 1))[0, 0, 0].tolist()

    assert 0 <= x < 0.01 and 0.99 < y <= 1


def test_the_network_maps_a_frame_to_a_quarter_size_heatmap() -> None:
    with torch.inference_mode():
        out = LandmarkNetwork().eval()(torch.zeros(1, 3, 64, 96))

    assert out.shape == (1, LANDMARKS + LINES, 16, 24)


def test_any_frame_size_goes_in_as_bgr(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[torch.Tensor] = []

    def network(frame: torch.Tensor) -> torch.Tensor:
        seen.append(frame)
        return _logits(120.0, 68.0)

    monkeypatch.setattr(landmark_model, "_network", lambda: network)
    blue = np.zeros((720, 1280, 3), np.uint8)
    blue[..., 0] = 200

    peaks = landmark_model.landmark_peaks(blue)

    assert peaks.shape == (LANDMARKS, 3, 3)
    assert seen[0].shape == (1, 3, INPUT_HEIGHT, INPUT_WIDTH)
    assert seen[0].mean(dim=(0, 2, 3)).tolist() == [200, 0, 0]
