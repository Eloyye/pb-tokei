"""The ball model architectures a Training Round can fine-tune, each from its own published
checkpoint (#250).

Every architecture reads the same 512x288 input geometry (`ball.warp_frame`) and writes one
heatmap per frame, so labels, scores and `ball.heatmap_argmax` are shared. They differ in how
many frames a window holds, how the frames are normalised, and where training starts.
"""

from __future__ import annotations

import hashlib
import io
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np

from pb_tokei.vision_tasks import ball

if TYPE_CHECKING:
    import torch

    from pb_tokei.cloud.r2 import R2ObjectStore

WASB = "wasb-sbdt"
BLURBALL = "blurball"
TRACKNETV3 = "tracknetv3"


@dataclass(frozen=True)
class BaseCheckpoint:
    """A published checkpoint, copied once into private R2 by `ball-labels fetch-base` so rounds
    never depend on the publisher's host. `origin` records where it was published."""

    origin: str
    filename: str
    sha256: str
    state_key: str
    """Where the checkpoint dict keeps its state dict."""

    @property
    def key(self) -> str:
        return f"ball-bases/{self.sha256}/{self.filename}"


@dataclass(frozen=True)
class Architecture:
    name: str
    base_model: str
    """The ID its starting checkpoint is reported under."""
    frames: int
    """Frames per window, each with its own heatmap."""
    channels: int
    cost_factor: float
    """GPU time per frame relative to WASB-SBDT, from FLOPs per frame at 512x288 (WASB-SBDT and
    BlurBall 18.8 G, TrackNetV3 28.5 G). A round measures the real figure."""
    stack: Callable[[Sequence[np.ndarray], np.ndarray | None], np.ndarray]
    """Warped RGB frames, oldest first, and the clip's background, as one window's input."""
    background: bool = False
    """Whether `stack` needs the clip's background."""
    base: BaseCheckpoint | None = None
    """None starts from `ball.TENNIS_MODEL_ID`."""

    def window_bytes(self) -> int:
        return self.channels * ball.INPUT_HEIGHT * ball.INPUT_WIDTH * 4


def _imagenet(frames: Sequence[np.ndarray], _: np.ndarray | None) -> np.ndarray:
    return ball.normalise_window(frames)


def _unit_with_background(
    frames: Sequence[np.ndarray], background: np.ndarray | None
) -> np.ndarray:
    """TrackNetV3's `bg_mode='concat'` input: background then frames, RGB scaled to [0, 1]."""
    if background is None:
        raise ValueError("TrackNetV3 needs the clip's background")
    stacked = np.concatenate([background, *frames], axis=2).transpose(2, 0, 1)
    return np.ascontiguousarray(stacked, dtype=np.float32) / np.float32(255)


TRACKNET_ZIP = "https://drive.google.com/file/d/1CfzE87a0f6LhBp0kniSl1-89zaLCZ8cA"
"""TrackNetV3_ckpts.zip, linked from TrackNetV3's README."""

TRACKNET_INPAINT = BaseCheckpoint(
    origin=TRACKNET_ZIP,
    filename="InpaintNet_best.pt",
    sha256="5749b66b8002f3ad9e0af841604004706fc796df30599e6bf01952696009688c",
    state_key="model",
)
"""TrackNetV3's badminton rectifier, used as published: it is not fine-tuned."""

TRACKNET_INPAINT_SEQ_LEN = 16
"""The rectifier's published `seq_len`."""

ARCHITECTURES: dict[str, Architecture] = {
    WASB: Architecture(
        name=WASB,
        base_model=ball.TENNIS_MODEL_ID,
        frames=3,
        channels=9,
        cost_factor=1.0,
        stack=_imagenet,
    ),
    BLURBALL: Architecture(
        name=BLURBALL,
        base_model="blurball/table-tennis",
        frames=3,
        channels=9,
        cost_factor=1.05,
        stack=_imagenet,
        base=BaseCheckpoint(
            origin="https://cloud.cs.uni-tuebingen.de/index.php/s/6Z8TpM3sXRKHzGC",
            filename="blurball.pth.tar",
            sha256="",
            state_key="model_state_dict",
        ),
    ),
    TRACKNETV3: Architecture(
        name=TRACKNETV3,
        base_model="tracknetv3/badminton",
        frames=8,
        channels=27,
        cost_factor=1.5,
        stack=_unit_with_background,
        background=True,
        base=BaseCheckpoint(
            origin=TRACKNET_INPAINT.origin,
            filename="TrackNet_best.pt",
            sha256="df867641a02712b021f04548ff4b1208ddfdb47f629ab2094ceb978667e83b1a",
            state_key="model",
        ),
    ),
}


def background(frames_rgb: Sequence[np.ndarray], samples: int = 64) -> np.ndarray:
    """The clip's per-pixel median over up to `samples` evenly spaced frames, as TrackNetV3
    estimates a rally's background."""
    step = max(1, len(frames_rgb) // samples)
    return np.median(np.stack(frames_rgb[::step][:samples]), axis=0).astype(np.uint8)


def read_base(base: BaseCheckpoint, store: R2ObjectStore) -> dict[str, torch.Tensor]:
    """The base checkpoint's state dict from private R2, after checking its sha256."""
    import torch

    if not base.sha256:
        raise ValueError(f"{base.filename} is not in R2 yet: run `ball-labels fetch-base` first")
    data = store.get(base.key)
    if (digest := hashlib.sha256(data).hexdigest()) != base.sha256:
        raise ValueError(f"{base.key} in R2 has sha256 {digest}")
    checkpoint = torch.load(io.BytesIO(data), map_location="cpu", weights_only=True)
    return {k.removeprefix("module."): v for k, v in checkpoint[base.state_key].items()}
