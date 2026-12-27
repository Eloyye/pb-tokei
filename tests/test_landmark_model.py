"""Tests for running the Landmark network on one frame."""

from __future__ import annotations

import hashlib
import io
from pathlib import Path

import numpy as np
import pytest
import torch
from fake_cloud import FakeObjectStore

from pb_tokei import landmark_model
from pb_tokei.landmark_network import (
    INPUT_HEIGHT,
    INPUT_WIDTH,
    LANDMARKS,
    LINES,
    LandmarkNetwork,
    heatmap_peaks,
)


def _blob(col: float, row: float, score: float = 0.9) -> torch.Tensor:
    """A quarter-size heatmap that peaks at cell `(col, row)`."""
    ys, xs = torch.meshgrid(
        torch.arange(INPUT_HEIGHT // 4), torch.arange(INPUT_WIDTH // 4), indexing="ij"
    )
    return score * torch.exp(-((xs - col) ** 2 + (ys - row) ** 2) / (2 * 1.5**2))


def _logits(col: float, row: float) -> torch.Tensor:
    """A quarter-size map whose every Landmark peaks at heatmap cell `(col, row)`."""
    return torch.logit(_blob(col, row), eps=1e-6).expand(1, LANDMARKS + LINES, -1, -1)


def test_a_peak_lies_between_heatmap_cells() -> None:
    x, y, score = heatmap_peaks(_logits(100.3, 60.6))[0, 0, 0].tolist()

    assert x * INPUT_WIDTH / 4 - 0.5 == pytest.approx(100.3, abs=0.2)
    assert y * INPUT_HEIGHT / 4 - 0.5 == pytest.approx(60.6, abs=0.2)
    assert 0.8 < score <= 0.9


def test_a_peak_at_the_frames_edge_stays_there() -> None:
    x, y, _score = heatmap_peaks(_logits(0.0, INPUT_HEIGHT / 4 - 1))[0, 0, 0].tolist()

    assert 0 <= x < 0.01 and 0.99 < y <= 1


def test_each_landmark_keeps_its_own_peaks_best_first() -> None:
    cells = [(10 + 15 * i, 20 + 8 * i) for i in range(LANDMARKS)]
    heat = torch.stack([_blob(*cell) for cell in cells] + [_blob(200, 20)] * LINES)
    heat[4] = torch.maximum(heat[4], _blob(180, 110, score=0.5))

    peaks = heatmap_peaks(torch.logit(heat, eps=1e-6)[None])[0]

    found = peaks[:, 0, :2] * torch.tensor([INPUT_WIDTH, INPUT_HEIGHT]) / 4 - 0.5
    torch.testing.assert_close(found, torch.tensor(cells).float(), atol=0.2, rtol=0)
    x, y, score = peaks[4, 1].tolist()
    assert (x * INPUT_WIDTH / 4 - 0.5, y * INPUT_HEIGHT / 4 - 0.5) == pytest.approx(
        (180, 110), abs=0.2
    )
    assert score == pytest.approx(0.5, abs=0.01)
    assert peaks[4, 2, 2] < 0.01


def test_a_court_line_is_not_a_landmark() -> None:
    heat = torch.zeros(LANDMARKS + LINES, INPUT_HEIGHT // 4, INPUT_WIDTH // 4)
    heat[LANDMARKS:] = _blob(100, 60)

    assert heatmap_peaks(torch.logit(heat, eps=1e-6)[None])[..., 2].max() < 0.01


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


def test_the_weights_come_from_r2_once(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    trained, saved = LandmarkNetwork(), io.BytesIO()
    torch.save(trained.state_dict(), saved)
    sha = hashlib.sha256(saved.getvalue()).hexdigest()
    store = FakeObjectStore()
    store.put(f"landmark-training/{sha}/weights.pth", saved.getvalue())
    monkeypatch.setattr("pb_tokei.cloud.r2.R2ObjectStore.from_settings", lambda: store)
    monkeypatch.setenv("PB_TOKEI_MODEL_CACHE_DIR", str(tmp_path))
    monkeypatch.setattr(landmark_model, "WEIGHTS_SHA256", sha)
    landmark_model._network.cache_clear()
    try:
        loaded = landmark_model._network()
        store.delete(f"landmark-training/{sha}/weights.pth")
        landmark_model._network.cache_clear()
        landmark_model._network()  # from the cache on disk
    finally:
        landmark_model._network.cache_clear()

    assert [p.name for p in (tmp_path / "landmarks").iterdir()] == [f"{sha}.pth"]
    assert not loaded.training
    torch.testing.assert_close(dict(loaded.state_dict()), dict(trained.state_dict()))


def test_the_pinned_weights_still_fit_the_network() -> None:
    """The names and shapes in the checkpoint `WEIGHTS_SHA256` pins. Weights trained for a changed
    network need a new sha256 there and a new fingerprint here."""
    state = LandmarkNetwork().state_dict()
    layers = "\n".join(f"{name} {tuple(value.shape)}" for name, value in sorted(state.items()))

    fingerprint = hashlib.sha256(layers.encode()).hexdigest()
    assert fingerprint == "f9098dd2197f5f17a654aae1cb95bad1a4ba672b7c1d4df052b1bda1e5d18ac5"
