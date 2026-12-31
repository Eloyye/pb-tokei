"""`ball` Task Kind: the ball's image point on every frame of one Play Segment (ADR 0019,
ADR 0022).

Runs the model on windows of consecutive frames and keeps each frame's few highest heatmap peaks:
WASB-SBDT's HRNet on 3 frames, or TrackNetV3 on 8 frames and the segment's background. A frame's
detection is its highest peak when that exceeds the model's threshold. Layer 2 reads the rest to
follow the ball where the detector alone loses it. `BALL_WEIGHTS` pins each ball model by ID, and
`active_ball_model` says which one runs: `DEFAULT_BALL_MODEL_ID` unless another is chosen with
`pb-tokei ball-model use`. The payload is a single compressed `.npz` file holding each frame's
peaks, with a `meta` that records the payload version, the request fields that key it, the
threshold and the device that produced it. Calibration-free: the points are in normalised image
coordinates of the original frame.
"""

from __future__ import annotations

import hashlib
import io
import json
import math
import os
import shutil
import tempfile
import threading
import urllib.request
import zipfile
import zlib
from collections import deque
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any, BinaryIO, Protocol, runtime_checkable

import cv2
import numpy as np

from pb_tokei.player_vision import (
    DeviceKind,
    DevicePreference,
    PlayerTrackingError,
    VisionBackend,
    default_model_cache_dir,
    raise_if_cancelled,
    select_device,
)
from pb_tokei.state import atomic_write_text, state_dir
from pb_tokei.vision_tasks.frames import read_frames
from pb_tokei.vision_tasks.request import InvalidPayloadError, TaskKind, VisionTaskRequest

if TYPE_CHECKING:
    import torch
    from torch import nn

PAYLOAD_VERSION = 2
"""Bump whenever the payload layout changes, so payloads in the old layout are rejected."""

METHOD_VERSION = 3
"""Bump whenever how points are computed changes, so cached ball points rebuild."""

BALL = "ball"
"""The `ball` Task Kind's one model role."""

WASB_ARCHITECTURE = "wasb-sbdt"
TRACKNETV3_ARCHITECTURE = "tracknetv3"

TENNIS_MODEL_ID = "wasb-sbdt/tennis"
"""WASB-SBDT's tennis checkpoint, where training starts."""

PICKLEBALL_V1_MODEL_ID = "wasb-sbdt/pickleball-v1"
"""The tennis checkpoint fine-tuned on pickleball Label Clips (docs/ball-model-choice.md)."""

TRACKNETV3_PICKLEBALL_V1_MODEL_ID = "tracknetv3/pickleball-v1"
"""TrackNetV3's badminton checkpoint fine-tuned on pickleball Label Clips
(docs/ball-model-choice.md)."""

TRACKNETV3_PICKLEBALL_V2_MODEL_ID = "tracknetv3/pickleball-v2"
"""`tracknetv3/pickleball-v1` retrained with a focal loss, wider targets and augmentation
(docs/ball-model-choice.md)."""

TRACKNETV3_PICKLEBALL_V2_OVERLAP_MODEL_ID = "tracknetv3/pickleball-v2-overlap"
"""`tracknetv3/pickleball-v2`'s weights run on overlapping windows. In separate windows it could
lose the ball for a whole window at a time (docs/ball-model-choice.md)."""

TRACKNETV3_PICKLEBALL_V3_OVERLAP_MODEL_ID = "tracknetv3/pickleball-v3-overlap"
"""`tracknetv3/pickleball-v2-overlap` retrained with 30 more Label Clips around near-court hits
(docs/ball-model-choice.md)."""

DEFAULT_BALL_MODEL_ID = PICKLEBALL_V1_MODEL_ID

WASB_THRESHOLD = 0.5
"""WASB-SBDT's own detection threshold."""

FRAMES_PER_WINDOW = 3
"""WASB-SBDT's window."""
TRACKNET_FRAMES_PER_WINDOW = 8
BACKGROUND_SAMPLES = 64
"""Frames TrackNetV3's background is the median of, spread evenly over the segment."""
INPUT_WIDTH = 512
INPUT_HEIGHT = 288

HIT_RADIUS_PX = 4
"""Input pixels a detection may be from the labelled ball and still be a hit."""
MAX_CANDIDATES = 5
"""Heatmap peaks kept per frame."""
CANDIDATE_FLOOR = 0.05
"""A peak must exceed this to be kept, whatever the model's threshold."""
CANDIDATE_SEPARATION_PX = 2 * HIT_RADIUS_PX
"""Input pixels around a kept peak that no other peak may come from, far enough that two never
hit the same ball. Changing it changes the payload, so raise `METHOD_VERSION`."""
PEAK_RADIUS_PX = 4
"""Input pixels around a peak that place its centre."""

BALL_MODEL_FILE = "ball_model.json"
"""The saved choice of ball model in `state_dir()`."""

_BATCH_WINDOWS = 8
_MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
_STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)


@dataclass(frozen=True)
class PublicUrl:
    """A checkpoint anyone can download over HTTPS."""

    url: str

    def __post_init__(self) -> None:
        if not self.url.startswith("https://"):
            raise ValueError(f"Ball weights need an HTTPS URL, not {self.url!r}")


@dataclass(frozen=True)
class PrivateR2:
    """A checkpoint in the private R2 bucket, such as a Training Round's
    `ball-training/<sha256>/weights.pth`."""

    key: str


type WeightsSource = PublicUrl | PrivateR2


def round_weights_key(sha256: str) -> str:
    """Where a Training Round's checkpoint lives in private R2: its sha256 names it."""
    return f"ball-training/{sha256}/weights.pth"


@dataclass(frozen=True)
class BallWeights:
    """A ball model's pinned checkpoint: where it comes from, its sha256, and the threshold a
    frame's heatmap peak must exceed to count as a detection."""

    source: WeightsSource
    filename: str
    sha256: str
    threshold: float
    architecture: str = WASB_ARCHITECTURE
    """The network the checkpoint loads into: `WASB_ARCHITECTURE` or `TRACKNETV3_ARCHITECTURE`."""
    window_step: int = TRACKNET_FRAMES_PER_WINDOW
    """Frames from one TrackNetV3 window to the next. Fewer than a window's frames overlaps them,
    so each frame is judged beside different neighbours. WASB-SBDT's never overlap."""

    def __post_init__(self) -> None:
        if not 0 < self.threshold < 1:
            raise ValueError(f"A detection threshold lies between 0 and 1, not {self.threshold}")
        if self.architecture not in (WASB_ARCHITECTURE, TRACKNETV3_ARCHITECTURE):
            raise ValueError(f"No ball backend for architecture {self.architecture!r}")
        if not 1 <= self.window_step <= TRACKNET_FRAMES_PER_WINDOW:
            raise ValueError(
                f"A window step must be 1 to {TRACKNET_FRAMES_PER_WINDOW}, not {self.window_step}"
            )
        if (
            self.architecture == WASB_ARCHITECTURE
            and self.window_step != TRACKNET_FRAMES_PER_WINDOW
        ):
            raise ValueError("Only TrackNetV3's windows can overlap")

    @property
    def overlaps_windows(self) -> bool:
        return self.window_step < TRACKNET_FRAMES_PER_WINDOW


_PICKLEBALL_V1_SHA256 = "ff353907cc5b78ae9114795907dae44e01ed9a1b3f31ab4c737a1de8724de759"
_TRACKNETV3_PICKLEBALL_V1_SHA256 = (
    "09726938eac794f39eff5842f02033ad4809dbf9ff52ca344fffaa5b95c6a88a"
)
_TRACKNETV3_PICKLEBALL_V2_SHA256 = (
    "ff76ca2c16a9d1b5408d57adce268d1d2b8966c669c12ea74d283da352a969e8"
)
_TRACKNETV3_PICKLEBALL_V3_SHA256 = (
    "10ef6f20f05edf1d843d765463ca15bead06ac477b3994bddc4892fd77222665"
)

BALL_WEIGHTS: Mapping[str, BallWeights] = {
    TENNIS_MODEL_ID: BallWeights(
        source=PublicUrl(
            "https://drive.usercontent.google.com/download"
            "?id=14AeyIOCQ2UaQmbZLNQJa1H_eSwxUXk7z&export=download&confirm=t"
        ),
        filename="wasb_tennis_best.pth.tar",
        sha256="9d391239ab10c733f8e5bfadf16ab72838e7a8ebc88e8ae2038501c03d42b4bb",
        threshold=WASB_THRESHOLD,
    ),
    PICKLEBALL_V1_MODEL_ID: BallWeights(
        source=PrivateR2(round_weights_key(_PICKLEBALL_V1_SHA256)),
        filename="wasb_pickleball_v1.pth",
        sha256=_PICKLEBALL_V1_SHA256,
        threshold=0.30,
    ),
    TRACKNETV3_PICKLEBALL_V1_MODEL_ID: BallWeights(
        source=PrivateR2(round_weights_key(_TRACKNETV3_PICKLEBALL_V1_SHA256)),
        filename="tracknetv3_pickleball_v1.pth",
        sha256=_TRACKNETV3_PICKLEBALL_V1_SHA256,
        threshold=0.25,
        architecture=TRACKNETV3_ARCHITECTURE,
    ),
    TRACKNETV3_PICKLEBALL_V2_MODEL_ID: BallWeights(
        source=PrivateR2(round_weights_key(_TRACKNETV3_PICKLEBALL_V2_SHA256)),
        filename="tracknetv3_pickleball_v2.pth",
        sha256=_TRACKNETV3_PICKLEBALL_V2_SHA256,
        threshold=0.20,
        architecture=TRACKNETV3_ARCHITECTURE,
    ),
    TRACKNETV3_PICKLEBALL_V2_OVERLAP_MODEL_ID: BallWeights(
        source=PrivateR2(round_weights_key(_TRACKNETV3_PICKLEBALL_V2_SHA256)),
        filename="tracknetv3_pickleball_v2.pth",
        sha256=_TRACKNETV3_PICKLEBALL_V2_SHA256,
        threshold=0.20,
        architecture=TRACKNETV3_ARCHITECTURE,
        window_step=1,
    ),
    TRACKNETV3_PICKLEBALL_V3_OVERLAP_MODEL_ID: BallWeights(
        source=PrivateR2(round_weights_key(_TRACKNETV3_PICKLEBALL_V3_SHA256)),
        filename="tracknetv3_pickleball_v3.pth",
        sha256=_TRACKNETV3_PICKLEBALL_V3_SHA256,
        threshold=0.25,
        architecture=TRACKNETV3_ARCHITECTURE,
        window_step=1,
    ),
}
"""Every ball model by ID. An entry never changes once used, because cached ball points are keyed
by the ID. WASB-SBDT's tennis checkpoint comes from its MODEL_ZOO.md (6.1 MB). Each
pickleball version is a Training Round of its architecture validated on PPA Brisbane, with the
threshold that round picked."""


class UnknownBallModelError(PlayerTrackingError):
    """A ball model ID that `BALL_WEIGHTS` does not hold."""


def check_ball_model(model: str) -> str:
    """`model`, if `BALL_WEIGHTS` holds it."""
    if model not in BALL_WEIGHTS:
        raise UnknownBallModelError(
            f"Unknown ball model {model!r}. Known ball models: {', '.join(sorted(BALL_WEIGHTS))}"
        )
    return model


def active_ball_model() -> str:
    """The ball model chosen with `pb-tokei ball-model use`, else `DEFAULT_BALL_MODEL_ID`."""
    try:
        raw = (state_dir() / BALL_MODEL_FILE).read_text()
    except FileNotFoundError, NotADirectoryError:
        return DEFAULT_BALL_MODEL_ID
    try:
        model = json.loads(raw)["model"]
    except ValueError, KeyError, TypeError:
        model = None
    if not isinstance(model, str) or model not in BALL_WEIGHTS:
        raise UnknownBallModelError(
            f"The saved ball model {model!r} is not known to this version of pb-tokei. "
            "Choose one with `pb-tokei ball-model use`."
        )
    return model


@dataclass(frozen=True)
class ResolvedBallModel:
    """The active ball model from `ball_model.json` and any fallback warning."""

    model: str
    warning: str | None = None


def resolve_ball_model() -> ResolvedBallModel:
    """The active ball model, falling back to `DEFAULT_BALL_MODEL_ID` with a warning when
    `ball_model.json` names an unknown model."""
    try:
        return ResolvedBallModel(active_ball_model())
    except UnknownBallModelError as error:
        return ResolvedBallModel(
            DEFAULT_BALL_MODEL_ID,
            warning=f"{error} Using {DEFAULT_BALL_MODEL_ID}.",
        )


def use_ball_model(model: str) -> None:
    """Saves `model` as the ball model to run."""
    check_ball_model(model)
    atomic_write_text(
        state_dir() / BALL_MODEL_FILE, json.dumps({"model": model}) + "\n", prefix=".ball_model."
    )


def served_models() -> dict[str, str]:
    """Every ball model a worker serves, with its pinned sha256, by ID."""
    return {model: weights.sha256 for model, weights in BALL_WEIGHTS.items()}


@dataclass(frozen=True)
class BallPoint:
    """The ball on one frame, in normalised image coordinates `[0, 1]^2` of the original frame,
    where `(0, 0)` is the top-left corner of the top-left pixel."""

    x: float
    y: float
    confidence: float


type Candidates = tuple[BallPoint, ...]
"""One frame's heatmap peaks, highest first."""


def detection(candidates: Sequence[BallPoint], threshold: float) -> BallPoint | None:
    """The detector's point on a frame: its highest peak, if that exceeds `threshold`."""
    return candidates[0] if candidates and candidates[0].confidence > threshold else None


@dataclass(frozen=True)
class SegmentBall:
    """The `ball` cache unit: `points[i]` is frame `start_frame + i`, or None with no detection.

    `candidates[i]` holds that frame's heatmap peaks and `threshold` what a detection exceeds.
    Leave both out for points that come without a heatmap: each is then its frame's only peak.
    """

    start_frame: int
    end_frame: int
    model: str
    points: tuple[BallPoint | None, ...]
    device: DeviceKind
    candidates: tuple[Candidates, ...] = ()
    threshold: float = 0.0

    def __post_init__(self) -> None:
        if not self.candidates:
            object.__setattr__(
                self, "candidates", tuple(() if p is None else (p,) for p in self.points)
            )
        if len(self.candidates) != len(self.points):
            raise ValueError(
                f"{len(self.candidates)} frames of candidates for {len(self.points)} points"
            )

    @classmethod
    def from_candidates(
        cls,
        start_frame: int,
        end_frame: int,
        model: str,
        candidates: Iterable[Sequence[BallPoint]],
        threshold: float,
        device: DeviceKind,
    ) -> SegmentBall:
        peaks = tuple(tuple(frame) for frame in candidates)
        points = tuple(detection(frame, threshold) for frame in peaks)
        return cls(start_frame, end_frame, model, points, device, peaks, threshold)


@runtime_checkable
class BallBackend(Protocol):
    """Finds the ball in windows of 3 consecutive BGR frames, oldest first."""

    device: DeviceKind
    threshold: float
    """What a frame's highest peak must exceed to count as a detection."""

    def load(self) -> None: ...

    def detect_windows(self, windows: Sequence[Sequence[np.ndarray]]) -> list[list[Candidates]]:
        """The heatmap peaks on each frame of each window."""
        ...


def ball_request(
    video_sha256: str,
    start_frame: int,
    end_frame: int,
    *,
    model: str,
    method_version: int,
    frame_offset: int = 0,
) -> VisionTaskRequest:
    return VisionTaskRequest(
        task_kind=TaskKind.BALL,
        video_sha256=video_sha256,
        start_frame=start_frame,
        end_frame=end_frame,
        frame_offset=frame_offset,
        stride=1,
        models={BALL: model},
        method_version=method_version,
    )


def cache_key(request: VisionTaskRequest) -> str:
    """Stable hash keying ball points for one Play Segment. Leaves out the frame offset and
    device, and includes `PAYLOAD_VERSION`, as `player_layer1.cache_key` does."""
    payload = {
        "task_kind": request.task_kind.value,
        "payload_version": PAYLOAD_VERSION,
        "method_version": request.method_version,
        "video": {"sha256": request.video_sha256},
        "start_frame": request.start_frame,
        "end_frame": request.end_frame,
        "stride": request.stride,
        "model": request.models[BALL],
    }
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:32]


type AnyBallBackend = BallBackend | BackgroundBallBackend

_shared_backends: dict[tuple[DeviceKind, str], AnyBallBackend] = {}
_shared_backends_lock = threading.Lock()


def ball_backend(
    *, device: DevicePreference = "auto", model: str, model_cache_dir: Path | None = None
) -> WasbBallBackend | TrackNetBallBackend:
    """The backend that runs `model`'s architecture."""
    weights = BALL_WEIGHTS[check_ball_model(model)]
    kind = (
        TrackNetBallBackend if weights.architecture == TRACKNETV3_ARCHITECTURE else WasbBallBackend
    )
    return kind(device=device, model=model, model_cache_dir=model_cache_dir)


def shared_backend(device: DevicePreference, model: str) -> AnyBallBackend:
    """One backend per device and model per process, so the weights load only once."""
    kind = select_device(device)
    with _shared_backends_lock:
        backend = _shared_backends.get((kind, model))
        if backend is None:
            backend = ball_backend(device=kind.value, model=model)
            _shared_backends[(kind, model)] = backend
        return backend


def prepare(request: VisionTaskRequest) -> None:
    shared_backend("auto", request.models[BALL]).load()


def run(
    request: VisionTaskRequest,
    video_path: Path,
    *,
    backend: VisionBackend | AnyBallBackend | None = None,
    on_progress: Callable[[int, int], None] | None = None,
    cancel: threading.Event | None = None,
) -> bytes:
    """Finds the ball on every frame of the request's range of `video_path` and returns the
    encoded payload."""
    if backend is not None and not isinstance(backend, BallBackend | BackgroundBallBackend):
        raise TypeError(f"A ball Vision Task needs a BallBackend, not {type(backend).__name__}")
    active = backend if backend is not None else shared_backend("auto", request.models[BALL])
    points = extract(request, video_path, active, on_progress=on_progress, cancel=cancel)
    return encode_payload(request, points)


def extract(
    request: VisionTaskRequest,
    video_path: Path,
    backend: AnyBallBackend,
    *,
    batch_windows: int = _BATCH_WINDOWS,
    on_progress: Callable[[int, int], None] | None = None,
    cancel: threading.Event | None = None,
) -> SegmentBall:
    """Runs `backend` over windows of 3 frames starting at `start_frame`, every 3 frames, so each
    frame of the range is read exactly once.

    When 1 or 2 frames are left over, the last window is the range's last 3 frames and only its
    new frames are kept. A range shorter than 3 frames repeats its last frame to fill the window.
    Holds at most one batch of windows in memory. A `BackgroundBallBackend` goes through
    `extract_with_background` instead.
    """
    if isinstance(backend, BackgroundBallBackend):
        return extract_with_background(
            request, video_path, backend, on_progress=on_progress, cancel=cancel
        )
    n = request.end_frame - request.start_frame + 1
    candidates: list[Candidates] = []
    windows: list[list[np.ndarray]] = []
    kept: list[slice] = []

    def flush() -> None:
        if not windows:
            return
        raise_if_cancelled(cancel)
        found = backend.detect_windows(windows)
        for window_candidates, keep in zip(found, kept, strict=True):
            candidates.extend(window_candidates[keep])
        windows.clear()
        kept.clear()
        if on_progress is not None:
            on_progress(len(candidates), n)

    pending: list[np.ndarray] = []
    recent: deque[np.ndarray] = deque(maxlen=FRAMES_PER_WINDOW)
    # `read_frames` raises on a short read before the loop ends, so the last batch never runs.
    for _frame_num, frame_bgr in read_frames(request, video_path, None, cancel):
        pending.append(frame_bgr)
        recent.append(frame_bgr)
        if len(pending) == FRAMES_PER_WINDOW:
            windows.append(pending)
            kept.append(slice(0, FRAMES_PER_WINDOW))
            pending = []
            if len(windows) >= batch_windows:
                flush()
    if pending:
        left = len(pending)
        if n >= FRAMES_PER_WINDOW:
            windows.append(list(recent))
            kept.append(slice(FRAMES_PER_WINDOW - left, FRAMES_PER_WINDOW))
        else:
            windows.append(pending + [pending[-1]] * (FRAMES_PER_WINDOW - left))
            kept.append(slice(0, left))
    flush()
    return SegmentBall.from_candidates(
        request.start_frame,
        request.end_frame,
        request.models[BALL],
        candidates,
        backend.threshold,
        backend.device,
    )


type WindowSpan = tuple[list[int], slice]
"""A window's frame indices, and the part of it whose results are kept."""


def window_spans(n: int, size: int, step: int | None = None) -> list[WindowSpan]:
    """The windows over `n` frames: every `size` frames, then the last `size` frames for the
    remainder, or the frames repeating the last one when there are fewer than `size`. A `step`
    below `size` overlaps them, and every window is then kept whole."""
    step = size if step is None else step
    if not 1 <= step <= size:
        raise ValueError(f"A window step must be 1 to {size}, got {step}")
    if step < size <= n:
        starts = list(range(0, n - size + 1, step))
        if starts[-1] != n - size:
            starts.append(n - size)
        return [(list(range(i, i + size)), slice(0, size)) for i in starts]
    spans = [(list(range(i, i + size)), slice(0, size)) for i in range(0, n - size + 1, size)]
    left = n % size
    if left and n >= size:
        spans.append((list(range(n - size, n)), slice(size - left, size)))
    elif left:
        spans.append(([*range(n), *[n - 1] * (size - n)], slice(0, n)))
    return spans


def merge_heatmaps(
    spans: Iterable[WindowSpan], heatmaps: Iterable[np.ndarray]
) -> Iterator[np.ndarray]:
    """Each frame's heatmap, in frame order, from each window's `(frames, height, width)` ones.
    A frame in several windows gets their mean. On Brisbane that beat TrackNetV3's own default,
    which weights each window by how near its middle the frame is."""
    waiting: dict[int, list[np.ndarray]] = {}

    def merged(frame: int) -> np.ndarray:
        found = waiting.pop(frame)
        return found[0] if len(found) == 1 else np.mean(found, axis=0)

    for (indices, keep), maps in zip(spans, heatmaps, strict=True):
        for frame in sorted(f for f in waiting if f < indices[0]):
            yield merged(frame)
        for frame, heatmap in zip(indices[keep], maps[keep], strict=True):
            waiting.setdefault(frame, []).append(heatmap)
    for frame in sorted(waiting):
        yield merged(frame)


def segment_background(
    frames_rgb: Sequence[np.ndarray] | np.ndarray, samples: int = BACKGROUND_SAMPLES
) -> np.ndarray:
    """The per-pixel median over up to `samples` frames spread evenly from the first to the last,
    as TrackNetV3 estimates a rally's background."""
    picks = np.linspace(0, len(frames_rgb) - 1, min(samples, len(frames_rgb))).astype(int)
    sampled = np.asarray([frames_rgb[i] for i in picks])
    return np.median(sampled, axis=0).astype(np.uint8)


def background_window(frames_rgb: Sequence[np.ndarray], background: np.ndarray) -> np.ndarray:
    """TrackNetV3's `bg_mode='concat'` input: the background's RGB, then each frame's, oldest
    first, scaled to [0, 1]."""
    stacked = np.concatenate([background, *frames_rgb], axis=2).transpose(2, 0, 1)
    return np.ascontiguousarray(stacked, dtype=np.float32) / np.float32(255)


@runtime_checkable
class BackgroundBallBackend(Protocol):
    """Finds the ball in windows of warped RGB frames given the segment's background."""

    device: DeviceKind
    threshold: float
    """What a frame's highest peak must exceed to count as a detection."""
    frames_per_window: int
    window_step: int
    """Frames from one window to the next; see `window_spans`."""

    def load(self) -> None: ...

    def heatmaps(
        self, windows: Sequence[Sequence[np.ndarray]], background: np.ndarray
    ) -> np.ndarray:
        """Each window's sigmoid heatmaps, `(windows, frames, height, width)`."""
        ...


def _window_heatmaps(
    backend: BackgroundBallBackend,
    frames: np.ndarray,
    background: np.ndarray,
    spans: Sequence[WindowSpan],
    batch_windows: int,
    on_progress: Callable[[int, int], None] | None,
    cancel: threading.Event | None,
) -> Iterator[np.ndarray]:
    for start in range(0, len(spans), batch_windows):
        raise_if_cancelled(cancel)
        batch = spans[start : start + batch_windows]
        yield from backend.heatmaps(
            [[frames[i] for i in indices] for indices, _ in batch], background
        )
        if on_progress is not None:
            on_progress(batch[-1][0][-1] + 1, len(frames))


def extract_with_background(
    request: VisionTaskRequest,
    video_path: Path,
    backend: BackgroundBallBackend,
    *,
    batch_windows: int = 3,
    on_progress: Callable[[int, int], None] | None = None,
    cancel: threading.Event | None = None,
) -> SegmentBall:
    """`extract` for a model that reads the segment's background. Decodes the range once,
    keeping each frame warped to the input size in a temporary file (0.44 MB a frame), then
    takes the background from those frames, runs the windows of `window_spans` and reads each
    frame's peaks from its merged heatmap."""
    n = request.end_frame - request.start_frame + 1
    size = backend.frames_per_window
    candidates: list[Candidates] = []
    with tempfile.TemporaryDirectory(prefix="pb-tokei-ball-") as tmp:
        frames = np.lib.format.open_memmap(
            Path(tmp) / "frames.npy",
            mode="w+",
            dtype=np.uint8,
            shape=(n, INPUT_HEIGHT, INPUT_WIDTH, 3),
        )
        width = height = 0
        for i, (_frame_num, frame_bgr) in enumerate(read_frames(request, video_path, None, cancel)):
            height, width = frame_bgr.shape[:2]
            frames[i] = warp_frame(frame_bgr, width, height)
        backdrop = segment_background(frames)
        spans = window_spans(n, size, backend.window_step)

        heatmaps = _window_heatmaps(
            backend, frames, backdrop, spans, batch_windows, on_progress, cancel
        )
        for heatmap in merge_heatmaps(spans, heatmaps):
            candidates.append(heatmap_candidates(heatmap, width, height))
        del frames, heatmaps
    return SegmentBall.from_candidates(
        request.start_frame,
        request.end_frame,
        request.models[BALL],
        candidates,
        backend.threshold,
        backend.device,
    )


def _meta(request: VisionTaskRequest) -> dict[str, object]:
    return {
        "task_kind": request.task_kind.value,
        "payload_version": PAYLOAD_VERSION,
        "method_version": request.method_version,
        "start_frame": request.start_frame,
        "end_frame": request.end_frame,
        "stride": request.stride,
        "model": request.models[BALL],
    }


def encode_payload(request: VisionTaskRequest, ball: SegmentBall) -> bytes:
    """Serialises `ball` for `request` to one compressed `.npz` file. `candidates` holds each
    frame's `(x, y, confidence)` rows, highest peak first and padded with NaN."""
    candidates = np.full((len(ball.candidates), MAX_CANDIDATES, 3), math.nan, dtype=np.float32)
    for i, frame in enumerate(ball.candidates):
        for j, p in enumerate(frame):
            candidates[i, j] = p.x, p.y, p.confidence
    meta = _meta(request) | {"device": ball.device.value, "threshold": ball.threshold}
    out = io.BytesIO()
    np.savez_compressed(
        out,
        allow_pickle=False,
        meta=np.frombuffer(json.dumps(meta, sort_keys=True).encode("utf-8"), dtype=np.uint8),
        candidates=candidates,
    )
    return out.getvalue()


def decode_payload(request: VisionTaskRequest, data: bytes) -> SegmentBall:
    """Parses a payload, raising `InvalidPayloadError` unless it is one `request` produced."""
    try:
        with np.load(io.BytesIO(data), allow_pickle=False) as npz:
            meta = json.loads(bytes(npz["meta"].tolist()).decode("utf-8"))
            device = DeviceKind(meta.pop("device"))
            threshold = float(meta.pop("threshold"))
            candidates = npz["candidates"]
    except (
        OSError,
        ValueError,
        KeyError,
        TypeError,
        AttributeError,
        EOFError,
        zipfile.BadZipFile,
        zlib.error,
    ) as exc:
        raise InvalidPayloadError(f"Not a ball payload: {exc}") from exc

    if meta != _meta(request):
        raise InvalidPayloadError(f"Payload is for {meta}, not {_meta(request)}")
    n = request.end_frame - request.start_frame + 1
    if not 0 <= threshold < 1:
        raise InvalidPayloadError(f"Payload has a detection threshold of {threshold}")
    if candidates.dtype != np.float32 or candidates.shape != (n, MAX_CANDIDATES, 3):
        raise InvalidPayloadError("Payload does not hold one row of candidates per frame")
    kept = ~np.isnan(candidates).all(axis=2)
    if np.any(kept[:, 1:] & ~kept[:, :-1]):
        raise InvalidPayloadError("Payload skips a candidate")
    values = candidates[kept]
    if not np.all((values >= 0) & (values <= 1)):
        raise InvalidPayloadError("Payload has a ball point outside the frame")
    confidence = np.where(kept, candidates[..., 2], 0.0)
    if np.any(confidence[:, 1:] > confidence[:, :-1]):
        raise InvalidPayloadError("Payload candidates are not highest first")
    counts = kept.sum(axis=1).tolist()
    return SegmentBall.from_candidates(
        request.start_frame,
        request.end_frame,
        request.models[BALL],
        (
            [BallPoint(*row) for row in rows[:count]]
            for rows, count in zip(candidates.tolist(), counts, strict=True)
        ),
        threshold,
        device,
    )


# --- The WASB-SBDT model -----------------------------------------------------------------------


def _scale(width: int, height: int) -> float:
    """WASB-SBDT's affine scale from a frame to the model's 512x288 input."""
    return INPUT_WIDTH / max(width, height)


def preprocess_window(frames_bgr: Sequence[np.ndarray]) -> np.ndarray:
    """Stacks 3 BGR frames, oldest first, into WASB-SBDT's (9, 288, 512) normalised RGB input.

    Each frame is scaled about its centre by the first frame's size into 512x288, as upstream
    does: a 16:9 frame fills it exactly.
    """
    height, width = frames_bgr[0].shape[:2]
    return normalise_window([warp_frame(frame, width, height) for frame in frames_bgr])


def warp_frame(frame_bgr: np.ndarray, width: int, height: int) -> np.ndarray:
    """One BGR frame as (288, 512, 3) RGB, scaled about its centre by `width` x `height` as
    WASB-SBDT does, with black outside the frame."""
    k = _scale(width, height)
    affine = np.array(
        [[k, 0.0, INPUT_WIDTH / 2 - k * width / 2], [0.0, k, INPUT_HEIGHT / 2 - k * height / 2]]
    )
    return cv2.warpAffine(
        cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2RGB),
        affine,
        (INPUT_WIDTH, INPUT_HEIGHT),
        flags=cv2.INTER_LINEAR,
        borderMode=cv2.BORDER_CONSTANT,
        borderValue=(0, 0, 0),
    )


def normalise_window(frames_rgb: Sequence[np.ndarray]) -> np.ndarray:
    """Warped RGB frames, oldest first, as WASB-SBDT's channel-stacked ImageNet-normalised input."""
    channels = [
        ((frame.astype(np.float32) / 255.0 - _MEAN) / _STD).transpose(2, 0, 1)
        for frame in frames_rgb
    ]
    return np.ascontiguousarray(np.concatenate(channels, axis=0), dtype=np.float32)


def heatmap_candidates(heatmap: np.ndarray, width: int, height: int) -> Candidates:
    """The ball's possible places on a frame of `width` x `height` from its (288, 512) sigmoid
    heatmap: up to `MAX_CANDIDATES` peaks above `CANDIDATE_FLOOR`, highest first."""
    rest = heatmap.copy()
    peaks: list[BallPoint] = []
    while len(peaks) < MAX_CANDIDATES:
        row, col = divmod(int(np.argmax(rest)), rest.shape[1])
        score = float(rest[row, col])
        if score <= CANDIDATE_FLOOR:
            break
        peaks.append(_heatmap_point(*_peak_centre(rest, row, col), score, width, height))
        r = CANDIDATE_SEPARATION_PX
        rest[max(0, row - r) : row + r + 1, max(0, col - r) : col + r + 1] = 0
    return tuple(peaks)


def _peak_centre(heatmap: np.ndarray, row: int, col: int) -> tuple[float, float]:
    """The peak's row and column to a fraction of a pixel: the weighted mean of the pixels within
    `PEAK_RADIUS_PX` that are at least half as high as `heatmap[row, col]`. Whole pixels make a
    smooth flight jitter, which ball events read as contacts."""
    top, left = max(0, row - PEAK_RADIUS_PX), max(0, col - PEAK_RADIUS_PX)
    near = heatmap[top : row + PEAK_RADIUS_PX + 1, left : col + PEAK_RADIUS_PX + 1]
    weights = np.where(near >= heatmap[row, col] / 2, near, 0).astype(np.float64)
    total = weights.sum()
    rows, cols = np.arange(near.shape[0]), np.arange(near.shape[1])
    return (
        top + float(weights.sum(axis=1) @ rows / total),
        left + float(weights.sum(axis=0) @ cols / total),
    )


def _heatmap_point(row: float, col: float, score: float, width: int, height: int) -> BallPoint:
    """A heatmap position mapped back through the inverse of the input affine.

    Heatmap position `(col, row)` maps to frame pixel `(x, y)`, and its centre to `(x + 0.5) /
    width, (y + 0.5) / height` in normalised coordinates.
    """
    k = _scale(width, height)
    x = (col - INPUT_WIDTH / 2) / k + width / 2
    y = (row - INPUT_HEIGHT / 2) / k + height / 2
    return BallPoint(
        x=min(1.0, max(0.0, (x + 0.5) / width)),
        y=min(1.0, max(0.0, (y + 0.5) / height)),
        confidence=score,
    )


def weights_path(weights: BallWeights, cache_dir: Path) -> Path:
    return cache_dir / "ball" / weights.filename


def _file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _fetch(source: WeightsSource, dest: Path) -> None:
    match source:
        case PublicUrl(url):
            with urllib.request.urlopen(url, timeout=60) as response, dest.open("wb") as out:
                shutil.copyfileobj(response, out)
        case PrivateR2(key):
            from botocore.exceptions import BotoCoreError, ClientError

            from pb_tokei.cloud.r2 import R2ConfigError, R2ObjectStore, R2SettingsError

            try:
                dest.write_bytes(R2ObjectStore.from_settings().get(key))
            except (KeyError, R2ConfigError, R2SettingsError, BotoCoreError, ClientError) as exc:
                raise PlayerTrackingError(f"Could not fetch weights {key} from R2: {exc}") from exc


def ensure_weights(
    weights: BallWeights,
    cache_dir: Path,
    *,
    fetch: Callable[[WeightsSource, Path], None] = _fetch,
) -> Path:
    """The checkpoint's path in `cache_dir`, fetched first if it isn't there (`ensure_file`)."""
    return ensure_file(weights.source, weights.sha256, weights_path(weights, cache_dir), fetch)


def ensure_file(
    source: WeightsSource,
    sha256: str,
    target: Path,
    fetch: Callable[[WeightsSource, Path], None] = _fetch,
) -> Path:
    """`target`, fetched first unless a file with this sha256 is there already. A public URL
    downloads directly; a private R2 key reads through the saved R2 credentials, or the
    `PB_TOKEI_R2_*` variables on the worker. The file lands under a temporary name and is renamed
    only once its sha256 matches, so a failed or tampered fetch never reaches the cache."""
    if target.is_file() and _file_sha256(target) == sha256:
        return target
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, raw_tmp = tempfile.mkstemp(dir=target.parent, prefix=f".{target.name}.")
    os.close(fd)
    tmp = Path(raw_tmp)
    try:
        fetch(source, tmp)
        digest = _file_sha256(tmp)
        if digest != sha256:
            raise PlayerTrackingError(
                f"Fetched weights {target.name} have sha256 {digest}, expected {sha256}"
            )
        tmp.replace(target)
    finally:
        tmp.unlink(missing_ok=True)
    return target


def read_checkpoint(source: Path | BinaryIO, device: str) -> dict[str, torch.Tensor]:
    """A WASB-SBDT checkpoint's `model_state_dict`, under this module's names."""
    import torch

    checkpoint = torch.load(source, map_location=device, weights_only=True)
    return {
        key.removeprefix("module."): value for key, value in checkpoint["model_state_dict"].items()
    }


def load_checkpoint(net: nn.Module, path: Path, device: str) -> None:
    """Loads a WASB-SBDT checkpoint into `net`, strictly."""
    net.load_state_dict(read_checkpoint(path, device), strict=True)


class WasbBallBackend:
    """WASB-SBDT's HRNet on CUDA, Apple MPS or CPU, loaded on first use."""

    def __init__(
        self,
        *,
        device: DevicePreference = "auto",
        model: str = DEFAULT_BALL_MODEL_ID,
        model_cache_dir: Path | None = None,
    ) -> None:
        self._weights = BALL_WEIGHTS[check_ball_model(model)]
        self.device = select_device(device)
        self.model = model
        self.threshold = self._weights.threshold
        self._cache_dir = default_model_cache_dir() if model_cache_dir is None else model_cache_dir
        self._net: Any = None

    def load(self) -> None:
        if self._net is not None:
            return
        import torch

        from pb_tokei.vision_tasks.hrnet import WasbHRNet

        path = ensure_weights(self._weights, self._cache_dir)
        net = WasbHRNet()
        load_checkpoint(net, path, self.device.value)
        self._net = net.to(torch.device(self.device.value)).eval()

    def detect_windows(self, windows: Sequence[Sequence[np.ndarray]]) -> list[list[Candidates]]:
        import torch

        self.load()
        sizes = [window[0].shape[:2] for window in windows]
        batch = torch.from_numpy(np.stack([preprocess_window(window) for window in windows]))
        with torch.inference_mode():
            logits = self._net(batch.to(torch.device(self.device.value)))
            heatmaps = torch.sigmoid(logits).float().cpu().numpy()
        return [
            [heatmap_candidates(heatmaps[b, j], width, height) for j in range(FRAMES_PER_WINDOW)]
            for b, (height, width) in enumerate(sizes)
        ]


class TrackNetBallBackend:
    """TrackNetV3's TrackNet on CUDA, Apple MPS or CPU, loaded on first use. It reads 8 frames
    and the segment's background, so `extract` hands it whole segments."""

    frames_per_window = TRACKNET_FRAMES_PER_WINDOW

    def __init__(
        self,
        *,
        device: DevicePreference = "auto",
        model: str,
        model_cache_dir: Path | None = None,
    ) -> None:
        self._weights = BALL_WEIGHTS[check_ball_model(model)]
        if self._weights.architecture != TRACKNETV3_ARCHITECTURE:
            raise ValueError(f"{model} is not a TrackNetV3 model")
        self.device = select_device(device)
        self.model = model
        self.threshold = self._weights.threshold
        self.window_step = self._weights.window_step
        self._cache_dir = default_model_cache_dir() if model_cache_dir is None else model_cache_dir
        self._net: Any = None

    def load(self) -> None:
        if self._net is not None:
            return
        import torch

        from pb_tokei.vision_tasks.tracknet import TrackNet

        path = ensure_weights(self._weights, self._cache_dir)
        net = TrackNet()
        load_checkpoint(net, path, self.device.value)
        self._net = net.to(torch.device(self.device.value)).eval()

    def heatmaps(
        self, windows: Sequence[Sequence[np.ndarray]], background: np.ndarray
    ) -> np.ndarray:
        import torch

        self.load()
        batch = torch.from_numpy(np.stack([background_window(w, background) for w in windows]))
        with torch.inference_mode():
            logits = self._net(batch.to(torch.device(self.device.value)))
            return torch.sigmoid(logits).float().cpu().numpy()
