"""The trained Landmark model: its pinned weights, and its peaks for one frame.

It runs on the CPU, one frame per Auto-detect click, so it needs no GPU and uploads nothing
(ADR 0032). The weights are private, like the pickleball ball models' (ADR 0028).
"""

from __future__ import annotations

import threading
from collections.abc import Callable
from functools import cache
from typing import TYPE_CHECKING

import cv2
import numpy as np

from pb_tokei.player_vision import default_model_cache_dir
from pb_tokei.vision_tasks.ball import PrivateR2, ensure_file

if TYPE_CHECKING:
    from pb_tokei.landmark_network import LandmarkNetwork

WEIGHTS_SHA256 = "c9c4f8dc0efcfcf21c7248d479f0697b43251edd15dd325db78936d40ec722ec"

type LandmarkPeaks = Callable[[np.ndarray], np.ndarray]
"""A BGR frame's Landmark peaks, `(12, K, 3)`: x and y, normalised to the frame, and a score."""

_loading = threading.Lock()


@cache
def _network() -> LandmarkNetwork:
    import torch

    from pb_tokei.landmark_network import LandmarkNetwork

    target = default_model_cache_dir() / "landmarks" / f"{WEIGHTS_SHA256}.pth"
    source = PrivateR2(f"landmark-training/{WEIGHTS_SHA256}/weights.pth")
    path = ensure_file(source, WEIGHTS_SHA256, target)
    net = LandmarkNetwork()
    net.load_state_dict(torch.load(path, map_location="cpu", weights_only=True), strict=True)
    return net.eval()


def landmark_peaks(bgr: np.ndarray) -> np.ndarray:
    """The network's peaks for a frame. The first call fetches the weights (111 MB) from private
    R2 into the model cache; `PlayerTrackingError` if they can't be fetched."""
    import torch

    from pb_tokei.landmark_network import INPUT_HEIGHT, INPUT_WIDTH, heatmap_peaks

    with _loading:
        net = _network()
    small = cv2.resize(bgr, (INPUT_WIDTH, INPUT_HEIGHT), interpolation=cv2.INTER_AREA)
    with torch.inference_mode():
        frame = torch.from_numpy(small.transpose(2, 0, 1).copy()).float()[None]
        return heatmap_peaks(net(frame))[0].numpy()
