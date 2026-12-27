"""The ball model architectures a Training Round can fine-tune, each from its own published
checkpoint (#250).

Every architecture reads the same 512x288 input geometry (`ball.warp_frame`) and writes one
heatmap per frame, so labels, scores and `ball.heatmap_candidates` are shared. They differ in how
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
    from torch import nn

    from pb_tokei.cloud.r2 import R2ObjectStore

WASB = "wasb-sbdt"
BLURBALL = "blurball"
TRACKNETV3 = "tracknetv3"

BATCH_FRAMES = 24
"""Frames per training and scoring step, whatever the window size."""


def windows_per_batch(frames: int) -> int:
    """Windows per batch for windows of `frames` frames: about `BATCH_FRAMES` frames a step."""
    return max(1, BATCH_FRAMES // frames)


def _wasb() -> nn.Module:
    from pb_tokei.vision_tasks.hrnet import WasbHRNet

    return WasbHRNet()


def _blurball() -> nn.Module:
    from pb_tokei.vision_tasks.hrnet import WasbHRNet

    return WasbHRNet(squeeze_excite=True)


def _tracknet() -> nn.Module:
    from pb_tokei.vision_tasks.tracknet import TrackNet

    return TrackNet()


def _inpaintnet() -> nn.Module:
    from pb_tokei.vision_tasks.tracknet import InpaintNet

    return InpaintNet()


@dataclass(frozen=True)
class BaseCheckpoint:
    """A published checkpoint, copied once into private R2 by `ball-labels fetch-base` so rounds
    never depend on the publisher's host."""

    origin: str
    """Where it was published, as a person would open it."""
    download: str
    """What `fetch-base` reads it from."""
    filename: str
    state_key: str
    """Where the checkpoint dict keeps its state dict."""
    build: Callable[[], nn.Module]
    """The vendored network its state dict loads into."""
    sha256: str | None = None
    """None until `fetch-base` has copied it into R2 and its digest is recorded here."""

    @property
    def key(self) -> str:
        if self.sha256 is None:
            raise ValueError(
                f"{self.filename} is not in R2 yet: run `ball-labels fetch-base` and record its "
                "sha256"
            )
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
    """GPU time per frame relative to WASB-SBDT. Initial estimates use FLOPs per frame at
    512x288 (WASB-SBDT and BlurBall 18.8 G); TrackNetV3 uses 0.5, conservatively rounded up from
    its measured 0.44x L4 ratio (0.0036 vs 0.0081 s/frame in `docs/ball-model-choice.md`)."""
    stack: Callable[[Sequence[np.ndarray], np.ndarray | None], np.ndarray]
    """Warped RGB frames, oldest first, and the clip's background, as one window's input."""
    build: Callable[[], nn.Module]
    """The vendored network, untrained."""
    background: bool = False
    """Whether `stack` needs the clip's background."""
    base: BaseCheckpoint | None = None
    """None starts from `ball.TENNIS_MODEL_ID`."""

    @property
    def batch_windows(self) -> int:
        return windows_per_batch(self.frames)

    @property
    def checkpoints(self) -> tuple[BaseCheckpoint, ...]:
        """The published checkpoints `fetch-base` copies for this architecture."""
        if self.base is None:
            return ()
        return (self.base, TRACKNET_INPAINT) if self.name == TRACKNETV3 else (self.base,)

    def window_bytes(self) -> int:
        return self.channels * ball.INPUT_HEIGHT * ball.INPUT_WIDTH * 4


def _imagenet(frames: Sequence[np.ndarray], _: np.ndarray | None) -> np.ndarray:
    return ball.normalise_window(frames)


def _unit_with_background(
    frames: Sequence[np.ndarray], background: np.ndarray | None
) -> np.ndarray:
    if background is None:
        raise ValueError("TrackNetV3 needs the clip's background")
    return ball.background_window(frames, background)


TRACKNET_DRIVE_ID = "1CfzE87a0f6LhBp0kniSl1-89zaLCZ8cA"
"""TrackNetV3_ckpts.zip on Google Drive, linked from TrackNetV3's README."""
TRACKNET_ZIP = f"https://drive.google.com/file/d/{TRACKNET_DRIVE_ID}"
TRACKNET_ZIP_DOWNLOAD = (
    f"https://drive.usercontent.google.com/download?id={TRACKNET_DRIVE_ID}"
    "&export=download&confirm=t"
)
BLURBALL_SHARE = "https://cloud.cs.uni-tuebingen.de/index.php/s/6Z8TpM3sXRKHzGC"
"""The authors' Nextcloud share, linked from BlurBall's README."""

TRACKNET_INPAINT = BaseCheckpoint(
    origin=TRACKNET_ZIP,
    download=TRACKNET_ZIP_DOWNLOAD,
    filename="InpaintNet_best.pt",
    state_key="model",
    build=_inpaintnet,
    sha256="5749b66b8002f3ad9e0af841604004706fc796df30599e6bf01952696009688c",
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
        build=_wasb,
    ),
    BLURBALL: Architecture(
        name=BLURBALL,
        base_model="blurball/table-tennis",
        frames=3,
        channels=9,
        cost_factor=1.05,
        stack=_imagenet,
        build=_blurball,
        base=BaseCheckpoint(
            origin=BLURBALL_SHARE,
            download=BLURBALL_SHARE,
            filename="blurball.pth.tar",
            state_key="model_state_dict",
            build=_blurball,
        ),
    ),
    TRACKNETV3: Architecture(
        name=TRACKNETV3,
        base_model="tracknetv3/badminton",
        frames=8,
        channels=27,
        cost_factor=0.5,
        stack=_unit_with_background,
        build=_tracknet,
        background=True,
        base=BaseCheckpoint(
            origin=TRACKNET_ZIP,
            download=TRACKNET_ZIP_DOWNLOAD,
            filename="TrackNet_best.pt",
            state_key="model",
            build=_tracknet,
            sha256="df867641a02712b021f04548ff4b1208ddfdb47f629ab2094ceb978667e83b1a",
        ),
    ),
}


background = ball.segment_background
"""A clip's background, as the `ball` Task Kind takes a segment's."""


def read_base(base: BaseCheckpoint, store: R2ObjectStore) -> dict[str, torch.Tensor]:
    """The base checkpoint's state dict from private R2, after checking its sha256."""
    import torch

    data = store.get(base.key)
    if (digest := hashlib.sha256(data).hexdigest()) != base.sha256:
        raise ValueError(f"{base.key} in R2 has sha256 {digest}")
    checkpoint = torch.load(io.BytesIO(data), map_location="cpu", weights_only=True)
    return {k.removeprefix("module."): v for k, v in checkpoint[base.state_key].items()}
