"""Fine-tune a ball model from its published checkpoint on the Modal GPU: WASB-SBDT from the
pinned tennis model, or BlurBall or TrackNetV3 (`ball_architectures`)."""

from __future__ import annotations

import contextvars
import hashlib
import io
import math
import random
import tempfile
import time
from collections import deque
from collections.abc import Generator, Iterable, Iterator, Mapping, Sequence
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass, replace
from itertools import batched, combinations, islice
from pathlib import Path
from typing import Protocol

import numpy as np
import torch
from torch.nn.functional import binary_cross_entropy_with_logits, interpolate

from pb_tokei.ball_labels import BallLabel, ImagePoint, LabelState, Split
from pb_tokei.cloud.ball_architectures import (
    ARCHITECTURES,
    TRACKNET_INPAINT,
    TRACKNET_INPAINT_SEQ_LEN,
    TRACKNETV3,
    WASB,
    Architecture,
    background,
    read_base,
    windows_per_batch,
)
from pb_tokei.cloud.ball_decoys import training_decoys, validation_decoys
from pb_tokei.cloud.ball_diagnosis import REPEATED_FRAME_STEP
from pb_tokei.cloud.ball_round import (
    DEFAULT_OPTIONS,
    DEFAULT_SIGMA_PX,
    LOSS_BCE,
    LOSS_WBCE,
    LR_COSINE,
    SCOREBOARD_MARGIN_PX,
    THRESHOLDS,
    RoundOptions,
    ScoreboardBox,
    Scoreboards,
    TrainingClip,
    every_second_frame,
)
from pb_tokei.cloud.ball_scores import (
    EVENT_ZONE_RADIUS_FRAMES,
    Detector,
    Peaks,
    evaluate,
    macro_raw_f1,
    paired_difference,
    select,
)
from pb_tokei.cloud.r2 import R2Config, R2ObjectStore
from pb_tokei.player_vision import default_model_cache_dir
from pb_tokei.vision_tasks import ball
from pb_tokei.vision_tasks.frames import read_frames
from pb_tokei.vision_tasks.tracknet import rectify

_WASB = ARCHITECTURES[WASB]
_SIGMA = DEFAULT_SIGMA_PX
_POSITIVE_WEIGHT = 2.0
_LEARNING_RATE = 1e-4
_HIDDEN_RADIUS_PX = 12.0
_HIDDEN_DRIFT_PX = 6.0
_HIDDEN_ONE_SIDED_DRIFT_PX = 10.0
"""How far from its estimated place a hidden ball can be, in input pixels: the radius, plus a drift
for each frame to the nearest visible label. Measured on the training labels by hiding stretches
where the ball is visible, over 98.7% of real positions fall inside, with or without a hit."""
_HIDDEN_MAX_FRAMES = 20
"""The furthest visible label those distances were measured at."""
_BN_EPS = 1e-5
"""What BatchNorm adds to a variance, so a channel that never fires doesn't divide by zero."""

type State = dict[str, torch.Tensor]
type Predictions = dict[str, list[ball.BallPoint | None]]
type HiddenDiscs = Mapping[str, Mapping[int, tuple[ImagePoint, float]]]
"""Per clip and hidden frame, the disc the ball must be in: its centre and its radius in input
pixels."""


def _input_xy(width: int, height: int, point: ImagePoint) -> tuple[float, float]:
    scale = ball.INPUT_WIDTH / max(width, height)
    x = ball.INPUT_WIDTH / 2 + ((point.x - 0.5) * width - 0.5) * scale
    y = ball.INPUT_HEIGHT / 2 + ((point.y - 0.5) * height - 0.5) * scale
    return x, y


@dataclass(frozen=True)
class Window:
    clip_id: str
    images: np.ndarray
    width: int
    height: int
    labels: tuple[BallLabel | None, ...]

    def input_xy(self, point: ImagePoint) -> tuple[float, float]:
        return _input_xy(self.width, self.height, point)


@dataclass(frozen=True)
class _CachedClip:
    """One clip's warped `uint8` RGB frames backed by a read-only `.npy` memmap on disk."""

    item: TrainingClip
    frames: np.ndarray
    width: int
    height: int


@dataclass(frozen=True)
class MemmapWindow:
    """Lazy view of one training/scoring window backed by a disk `uint8` memmap.

    Exposes the same interface as `Window` while keeping only the active batch's float32 tensors
    in RAM instead of materialising the full split.
    """

    clip_id: str
    frames: np.ndarray
    indices: tuple[int, ...]
    width: int
    height: int
    labels: tuple[BallLabel | None, ...]
    arch: Architecture
    backdrop: np.ndarray | None = None
    blank_slices: tuple[slice, slice] | None = None

    def input_xy(self, point: ImagePoint) -> tuple[float, float]:
        return _input_xy(self.width, self.height, point)

    @property
    def images(self) -> np.ndarray:
        stacked = self.arch.stack([self.frames[i] for i in self.indices], self.backdrop)
        if self.blank_slices is not None:
            rows, columns = self.blank_slices
            stacked[:, rows, columns] = 0
        return stacked


type WindowLike = Window | MemmapWindow


def _as_eager_windows(data: Sequence[WindowLike]) -> list[Window]:
    return [
        w if isinstance(w, Window) else Window(w.clip_id, w.images, w.width, w.height, w.labels)
        for w in data
    ]


type Warped = tuple[int, tuple[int, int], np.ndarray]
"""A frame's number, its width and height, and its RGB pixels warped to the model's input."""


def warp(frames: Iterable[tuple[int, np.ndarray]]) -> Iterator[Warped]:
    for number, image in frames:
        height, width = image.shape[:2]
        yield number, (width, height), ball.warp_frame(image, width, height)


def windows(
    clip_id: str,
    frames: Iterable[tuple[int, np.ndarray]],
    labels: Sequence[BallLabel],
    arch: Architecture = _WASB,
) -> Iterator[Window]:
    """Match ball.extract. Mask repeated context in the tail for both loss and prediction."""
    return warped_windows(clip_id, warp(frames), labels, arch)


def warped_windows(
    clip_id: str,
    frames: Iterable[Warped],
    labels: Sequence[BallLabel],
    arch: Architecture,
    backdrop: np.ndarray | None = None,
) -> Iterator[Window]:
    """`windows` from frames already warped. `backdrop` is the clip's background, for an
    architecture that reads one."""
    size = arch.frames
    recent = deque[tuple[tuple[int, int], np.ndarray]](maxlen=size)
    for batch in batched(zip(frames, labels, strict=True), size, strict=False):
        for (number, dims, image), label in batch:
            if number != label.frame:
                raise ValueError(f"Label for {label.frame} on frame {number} in {clip_id}")
            recent.append((dims, image))
        width, height = recent[0][0]
        padding = size - len(recent)
        frames_in = [image for _, image in recent]
        images = arch.stack([*frames_in, *([frames_in[-1]] * padding)], backdrop)
        context = len(recent) - len(batch)
        targets = (None,) * context + tuple(label for _, label in batch) + (None,) * padding
        yield Window(clip_id, images, width, height, targets)


def _scoreboard_slices(
    clip_id: str,
    width: int,
    height: int,
    labels: Sequence[BallLabel | None],
    box: ScoreboardBox,
) -> tuple[slice, slice]:
    """Checks `box` stays outside `SCOREBOARD_MARGIN_PX` of every labelled ball at `(width, height)`
    and returns the `(rows, columns)` slices to blank in model input space."""
    left, top = _input_xy(width, height, ImagePoint(box.left, box.top))
    right, bottom = _input_xy(width, height, ImagePoint(box.right, box.bottom))
    for label in labels:
        if label and label.point:
            x, y = _input_xy(width, height, label.point)
            dx, dy = max(left - x, 0, x - right), max(top - y, 0, y - bottom)
            if math.hypot(dx, dy) <= SCOREBOARD_MARGIN_PX:
                raise ValueError(
                    f"The scoreboard box covers the ball labelled on frame {label.frame} of "
                    f"{clip_id}"
                )
    # A frame taller than 16:9 loses its top and bottom, so a box there can end above row 0.
    rows = slice(max(0, math.floor(top)), max(0, math.ceil(bottom) + 1))
    columns = slice(max(0, math.floor(left)), max(0, math.ceil(right) + 1))
    return rows, columns


def blank_scoreboard(window: Window, box: ScoreboardBox) -> None:
    """Paint the box with the mean input colour, which is 0 once ImageNet-normalised, rounded
    outwards to whole input pixels. Raises if the box comes within `SCOREBOARD_MARGIN_PX` of a
    labelled ball at this frame's size."""
    rows, columns = _scoreboard_slices(
        window.clip_id, window.width, window.height, window.labels, box
    )
    window.images[:, rows, columns] = 0


class _ObjectReader(Protocol):
    def get(self, key: str) -> bytes: ...


class _ClipMemmapStore:
    """Disk-backed `uint8` warped-frame cache shared across `_load` calls in one round or replay.

    Packs each uncached batch of clips into one read-only `.npy` memmap file so thousands of clips
    never exhaust file descriptors, and lets 60 fps, 30 fps, and WASB reference scoring reuse the
    same decoded test clips without re-downloading or re-decoding from R2.
    """

    def __init__(self, directory: Path) -> None:
        self._dir = directory
        self._next_file = 0
        self._files: list[Path] = []
        self._clips: dict[str, _CachedClip] = {}

    def ensure(self, store: _ObjectReader, clips: Sequence[TrainingClip]) -> list[_CachedClip]:
        missing = [c for c in clips if c.id not in self._clips]
        if missing:
            total_frames = sum(c.labelled.clip.frame_count for c in missing)
            if total_frames > 0:
                npy_path = self._dir / f"frames_{self._next_file}.npy"
                self._next_file += 1
                self._files.append(npy_path)
                writer = np.lib.format.open_memmap(
                    npy_path,
                    mode="w+",
                    dtype=np.uint8,
                    shape=(total_frames, ball.INPUT_HEIGHT, ball.INPUT_WIDTH, 3),
                )
                spans: list[tuple[TrainingClip, int, int, int, int]] = []
                offset = 0
                with tempfile.TemporaryDirectory(dir=self._dir) as tmp:
                    video = Path(tmp) / "clip.mp4"
                    for n, item in enumerate(missing, 1):
                        clip = item.labelled.clip
                        video.write_bytes(store.get(item.key))
                        request = ball.ball_request(
                            item.video_sha256,
                            clip.start_frame,
                            clip.end_frame,
                            frame_offset=item.offset,
                            model=ball.TENNIS_MODEL_ID,
                            method_version=ball.METHOD_VERSION,
                        )
                        start_offset = offset
                        width = height = 0
                        for (number, dims, image), label in zip(
                            warp(read_frames(request, video, None)),
                            item.labelled.labels,
                            strict=True,
                        ):
                            if number != label.frame:
                                raise ValueError(
                                    f"Label for {label.frame} on frame {number} in {item.id}"
                                )
                            if width == 0:
                                width, height = dims
                            writer[offset] = image
                            offset += 1
                        spans.append((item, start_offset, offset, width, height))
                        if n % 20 == 0 or n == len(missing):
                            print(f"Decoded {n}/{len(missing)} clips", flush=True)
                writer.flush()
                del writer
                reader = np.load(npy_path, mmap_mode="r")
                for item, start_offset, end_offset, width, height in spans:
                    self._clips[item.id] = _CachedClip(
                        item=item,
                        frames=reader[start_offset:end_offset],
                        width=width,
                        height=height,
                    )
        return [self._clips[c.id] for c in clips if c.id in self._clips]

    def clear(self) -> None:
        """Drop references and unlink `.npy` files so `train`/`val` disk frees before `test`."""
        self._clips.clear()
        for path in self._files:
            path.unlink(missing_ok=True)
        self._files.clear()


_MEMMAP_CACHE: contextvars.ContextVar[_ClipMemmapStore | None] = contextvars.ContextVar(
    "_MEMMAP_CACHE", default=None
)


@contextmanager
def _memmap_cache() -> Generator[_ClipMemmapStore]:
    with tempfile.TemporaryDirectory(prefix="pb-tokei-memmap-") as tmp:
        cache = _ClipMemmapStore(Path(tmp))
        token = _MEMMAP_CACHE.set(cache)
        try:
            yield cache
        finally:
            cache.clear()
            _MEMMAP_CACHE.reset(token)


def _memmap_windows(
    cached: _CachedClip,
    step: int,
    arch: Architecture,
    box: ScoreboardBox | None,
    phase: int = 0,
) -> Iterator[MemmapWindow]:
    stepped_indices = range(phase, len(cached.frames), step)
    if not stepped_indices:
        return
    stepped_labels = cached.item.labelled.labels[phase::step]
    backdrop = background(cached.frames[phase::step]) if arch.background else None
    size = arch.frames
    recent = deque[int](maxlen=size)
    for batch in batched(zip(stepped_indices, stepped_labels, strict=True), size, strict=False):
        for idx, _ in batch:
            recent.append(idx)
        padding = size - len(recent)
        indices = (*recent, *([recent[-1]] * padding))
        context = len(recent) - len(batch)
        targets = (None,) * context + tuple(label for _, label in batch) + (None,) * padding
        blank_slices = (
            _scoreboard_slices(cached.item.id, cached.width, cached.height, targets, box)
            if box is not None
            else None
        )
        yield MemmapWindow(
            clip_id=cached.item.id,
            frames=cached.frames,
            indices=indices,
            width=cached.width,
            height=cached.height,
            labels=targets,
            arch=arch,
            backdrop=backdrop,
            blank_slices=blank_slices,
        )


def _load(
    store: _ObjectReader,
    clips: list[TrainingClip],
    scoreboards: Scoreboards | None,
    step: int = 1,
    arch: Architecture = _WASB,
    phase: int = 0,
) -> list[WindowLike]:
    """Each clip's windows from every `step`th frame, starting `phase` frames in. An architecture
    that reads a background takes it from those same frames. Uses disk-backed `uint8` memmaps
    when `_memmap_cache()` is active."""
    cache = _MEMMAP_CACHE.get()
    if cache is not None:
        cached_clips = cache.ensure(store, clips)
        return [
            window
            for cached in cached_clips
            for window in _memmap_windows(
                cached,
                step,
                arch,
                None if scoreboards is None else scoreboards[cached.item.video_sha256],
                phase,
            )
        ]

    result: list[WindowLike] = []
    with tempfile.TemporaryDirectory() as tmp:
        video = Path(tmp) / "clip.mp4"
        for n, item in enumerate(clips, 1):
            clip = item.labelled.clip
            video.write_bytes(store.get(item.key))
            request = ball.ball_request(
                item.video_sha256,
                clip.start_frame,
                clip.end_frame,
                frame_offset=item.offset,
                model=ball.TENNIS_MODEL_ID,
                method_version=ball.METHOD_VERSION,
            )
            frames = warp(islice(read_frames(request, video, None), phase, None, step))
            labels = item.labelled.labels[phase::step]
            if arch.background and labels:
                warped = list(frames)
                backdrop = background([image for _, _, image in warped])
                clip_windows = warped_windows(item.id, warped, labels, arch, backdrop)
            else:
                clip_windows = warped_windows(item.id, frames, labels, arch)
            for window in clip_windows:
                if scoreboards is not None:
                    blank_scoreboard(window, scoreboards[item.video_sha256])
                result.append(window)
            if n % 20 == 0 or n == len(clips):
                print(f"Decoded {n}/{len(clips)} clips", flush=True)
    return result


def _target(
    window: WindowLike, label: BallLabel | None, hidden: HiddenDiscs | None = None
) -> tuple[float, float, bool, bool, float]:
    """One frame's `x, y, visible, supervised, spared`. The loss skips pixels within `spared` of
    `(x, y)`, which is above 0 only on a hidden frame."""
    if label is None:
        return 0, 0, False, False, 0
    if label.state is LabelState.OCCLUDED:
        disc = (hidden or {}).get(window.clip_id, {}).get(label.frame)
        if disc is None:
            return 0, 0, False, False, 0
        centre, radius = disc
        return *window.input_xy(centre), False, True, radius
    if label.point is None:
        return 0, 0, False, True, 0
    return *window.input_xy(label.point), True, True, 0


def _target_params(
    batch: Sequence[WindowLike], device: torch.device | str, hidden: HiddenDiscs | None = None
) -> torch.Tensor:
    return torch.tensor(
        [[_target(w, label, hidden) for label in w.labels] for w in batch],
        device=device,
        dtype=torch.float32,
    )


def _nearest_visible(labels: Sequence[BallLabel], index: int, step: int) -> int | None:
    """The first visible label `step` by `step` from a hidden one, with only hidden ones between."""
    index += step
    while 0 <= index < len(labels) and labels[index].state is LabelState.OCCLUDED:
        index += step
    if 0 <= index < len(labels) and labels[index].state is LabelState.VISIBLE:
        return index
    return None


def _hidden_discs(clips: Sequence[TrainingClip]) -> dict[str, dict[int, tuple[ImagePoint, float]]]:
    """Where the ball must be on each hidden frame: around the label's own estimate, or else the
    line between the visible labels on either side, or the only one. A frame with no visible label
    within `_HIDDEN_MAX_FRAMES` is left out, so it teaches nothing."""
    discs: dict[str, dict[int, tuple[ImagePoint, float]]] = {}
    for item in clips:
        labels = item.labelled.labels
        for i, label in enumerate(labels):
            if label.state is not LabelState.OCCLUDED:
                continue
            sides = [_nearest_visible(labels, i, step) for step in (-1, 1)]
            points = [
                (abs(i - j), point) for j in sides if j is not None if (point := labels[j].point)
            ]
            if not points:
                continue
            distance = min(away for away, _ in points)
            if distance > _HIDDEN_MAX_FRAMES:
                continue
            (before, a), (after, b) = points[0], points[-1]
            share = before / (before + after)
            centre = label.point or ImagePoint(a.x + (b.x - a.x) * share, a.y + (b.y - a.y) * share)
            drift = _HIDDEN_DRIFT_PX if len(points) == 2 else _HIDDEN_ONE_SIDED_DRIFT_PX
            discs.setdefault(item.id, {})[label.frame] = (
                centre,
                _HIDDEN_RADIUS_PX + drift * distance,
            )
    return discs


def _event_zone_frames(clips: Sequence[TrainingClip]) -> dict[str, frozenset[int]]:
    """Per-clip frame numbers within ±EVENT_ZONE_RADIUS_FRAMES of checked contact/bounce marks."""
    zones: dict[str, frozenset[int]] = {}
    for item in clips:
        if not item.labelled.events_checked:
            continue
        mark_frames = [label.frame for label in item.labelled.labels if label.mark is not None]
        if not mark_frames:
            continue
        zones[item.id] = frozenset(
            f
            for mf in mark_frames
            for f in range(mf - EVENT_ZONE_RADIUS_FRAMES, mf + EVENT_ZONE_RADIUS_FRAMES + 1)
        )
    return zones


def _frame_weights(
    batch: Sequence[WindowLike],
    event_zone_frames: Mapping[str, frozenset[int]] | None,
    event_zone_weight: float,
    device: torch.device | str,
) -> torch.Tensor | None:
    if event_zone_weight <= 1.0 or not event_zone_frames:
        return None
    rows: list[list[float]] = []
    any_boosted = False
    for w in batch:
        zone = event_zone_frames.get(w.clip_id)
        if not zone:
            rows.append([1.0] * len(w.labels))
            continue
        row: list[float] = []
        for label in w.labels:
            if label is not None and label.frame in zone:
                row.append(event_zone_weight)
                any_boosted = True
            else:
                row.append(1.0)
        rows.append(row)
    if not any_boosted:
        return None
    return torch.tensor(rows, device=device, dtype=torch.float32)


def augment_batch(
    images: torch.Tensor,
    target_params: torch.Tensor,
    *,
    unit_scale: bool,
    rng: random.Random,
) -> tuple[torch.Tensor, torch.Tensor]:
    """Window-consistent spatial and photometric augmentation for training batches.

    Every transform applies identically across all frames in a window and (for TrackNetV3) its
    median background, while keeping all visible ball targets inside the cropped frame. The disc
    around a hidden ball moves and grows with the picture, but may leave the crop.
    """
    out_images = images.clone()
    out_params = target_params.clone()
    batch_size, channels, height, width = out_images.shape
    mean_rgb: torch.Tensor | None = None
    std_rgb: torch.Tensor | None = None
    if not unit_scale and channels % 3 == 0:
        mean_rgb = torch.tensor(ball._MEAN, device=out_images.device, dtype=out_images.dtype).view(
            1, 3, 1, 1
        )
        std_rgb = torch.tensor(ball._STD, device=out_images.device, dtype=out_images.dtype).view(
            1, 3, 1, 1
        )

    for b in range(batch_size):
        img = out_images[b]
        vis = out_params[b, :, 2] > 0.5
        placed = vis | (out_params[b, :, 4] > 0)

        if rng.random() < 0.5:
            img = torch.flip(img, dims=[-1])
            if placed.any():
                out_params[b, placed, 0] = (width - 1.0) - out_params[b, placed, 0]

        if rng.random() < 0.5:
            scale = rng.uniform(0.85, 1.0)
            crop_w = max(8, min(width, round(width * scale)))
            crop_h = max(8, min(height, round(height * scale)))
            if crop_w < width or crop_h < height:
                x0_lo, x0_hi = 0, width - crop_w
                y0_lo, y0_hi = 0, height - crop_h
                if vis.any():
                    xs = out_params[b, vis, 0]
                    ys = out_params[b, vis, 1]
                    margin = 4.0
                    x0_lo = max(0, math.ceil(float(xs.max()) + margin - (crop_w - 1)))
                    x0_hi = min(width - crop_w, math.floor(float(xs.min()) - margin))
                    y0_lo = max(0, math.ceil(float(ys.max()) + margin - (crop_h - 1)))
                    y0_hi = min(height - crop_h, math.floor(float(ys.min()) - margin))
                if x0_lo <= x0_hi and y0_lo <= y0_hi:
                    x0 = rng.randint(x0_lo, x0_hi)
                    y0 = rng.randint(y0_lo, y0_hi)
                    cropped = img[:, y0 : y0 + crop_h, x0 : x0 + crop_w]
                    img = interpolate(
                        cropped.unsqueeze(0),
                        size=(height, width),
                        mode="bilinear",
                        align_corners=False,
                    ).squeeze(0)
                    if placed.any():
                        out_params[b, placed, 0] = (out_params[b, placed, 0] - x0 + 0.5) * (
                            width / crop_w
                        ) - 0.5
                        out_params[b, placed, 1] = (out_params[b, placed, 1] - y0 + 0.5) * (
                            height / crop_h
                        ) - 0.5
                        out_params[b, placed, 4] *= max(width / crop_w, height / crop_h)

        if channels % 3 == 0 and rng.random() < 0.8:
            rgb = img.reshape(channels // 3, 3, height, width)
            if mean_rgb is not None and std_rgb is not None:
                rgb = rgb * std_rgb + mean_rgb
            gain = torch.tensor(
                [rng.uniform(0.85, 1.15) for _ in range(3)],
                device=img.device,
                dtype=img.dtype,
            ).view(1, 3, 1, 1)
            contrast = rng.uniform(0.85, 1.15)
            brightness = rng.uniform(-0.08, 0.08)
            rgb = rgb * gain
            # One affine map across all frames and the background preserves their median relation.
            win_mean = rgb.mean(dim=(0, 2, 3), keepdim=True)
            rgb = ((rgb - win_mean) * contrast + win_mean + brightness).clamp(0.0, 1.0)
            if mean_rgb is not None and std_rgb is not None:
                rgb = (rgb - mean_rgb) / std_rgb
            img = rgb.reshape(channels, height, width)

        out_images[b] = img

    return out_images, out_params


def heatmap_loss(
    logits: torch.Tensor,
    batch: Sequence[WindowLike],
    *,
    loss_name: str = LOSS_BCE,
    sigma_px: float = _SIGMA,
    target_params: torch.Tensor | None = None,
    frame_weights: torch.Tensor | None = None,
) -> torch.Tensor:
    """Mean heatmap loss per supervised frame. Absent frames teach an empty heatmap, and hidden
    frames with a disc in `target_params` teach one outside it.

    Supports `bce` (weighted BCE with `pos_weight=2.0`) and `wbce` (Quality Focal / TrackNetV3
    weighted BCE `(y - p)^2 * BCE(z, y)`, which equals TrackNetV3's focal WBCE on 0/1 pixels
    and has an unbiased optimum at `p = y` on soft Gaussian targets).
    """
    params = _target_params(batch, logits.device) if target_params is None else target_params
    x, y, visible, supervised, spared = params[..., None, None].unbind(2)
    dx = torch.arange(logits.shape[-1], device=logits.device) - x
    dy = torch.arange(logits.shape[-2], device=logits.device)[:, None] - y
    distance_squared = dx.square() + dy.square()
    targets = visible * torch.exp(-distance_squared / (2 * sigma_px**2))
    z = logits.float()
    if loss_name == LOSS_WBCE:
        p = torch.sigmoid(z)
        bce = binary_cross_entropy_with_logits(z, targets, reduction="none")
        loss = (targets - p).square() * bce
    elif loss_name == LOSS_BCE:
        loss = binary_cross_entropy_with_logits(
            z, targets, pos_weight=targets.new_tensor(_POSITIVE_WEIGHT), reduction="none"
        )
    else:
        raise ValueError(f"Unknown heatmap loss {loss_name!r}")
    weight = supervised if frame_weights is None else supervised * frame_weights[..., None, None]
    taught = distance_squared >= spared.square()
    return (loss * weight * taught).sum() / weight.sum().clamp_min(1)


def _inputs(batch: Sequence[WindowLike], device: torch.device | str = "cuda") -> torch.Tensor:
    images = torch.from_numpy(np.stack([w.images for w in batch]))
    return images.to(device, memory_format=torch.channels_last)


def batch_windows(data: Sequence[WindowLike]) -> int:
    """Windows per batch for `data`, as `Architecture.batch_windows` gives it for their size."""
    return windows_per_batch(len(data[0].labels)) if data else 1


def _lr_factor(step: int, total_steps: int, warmup_steps: int) -> float:
    """Linear warmup from 0.1x to 1.0x over `warmup_steps`, then cosine decay to 0.05x."""
    if warmup_steps > 0 and step < warmup_steps:
        return 0.1 + 0.9 * (step / warmup_steps)
    decay_steps = max(1, total_steps - warmup_steps)
    progress = min(1.0, max(0.0, (step - warmup_steps) / decay_steps))
    return 0.05 + 0.95 * 0.5 * (1.0 + math.cos(math.pi * progress))


def _epochs(
    net: torch.nn.Module,
    data: Sequence[WindowLike],
    options: RoundOptions = DEFAULT_OPTIONS,
    *,
    event_zone_frames: Mapping[str, frozenset[int]] | None = None,
    hidden: HiddenDiscs | None = None,
) -> Iterator[float]:
    """Trains `net` one epoch at a time and yields each epoch's mean heatmap loss."""
    supervised = [w for w in data if any(_target(w, label, hidden)[3] for label in w.labels)]
    if not supervised:
        raise ValueError("No supervised training frames")
    epochs = options.epochs
    rng = random.Random(options.seed)
    optimizer = torch.optim.AdamW(net.parameters(), lr=_LEARNING_RATE)
    size = batch_windows(supervised)
    steps = math.ceil(len(supervised) / size)
    total_steps = max(1, epochs * steps)
    warmup_steps = steps if epochs > 1 else 0
    scheduler = (
        torch.optim.lr_scheduler.LambdaLR(
            optimizer, lambda step: _lr_factor(step, total_steps, warmup_steps)
        )
        if options.lr_schedule == LR_COSINE
        else None
    )
    unit_scale = ARCHITECTURES[options.architecture].background
    loss_label = options.loss.upper()
    device = next(net.parameters()).device
    use_cuda = device.type == "cuda"
    for epoch in range(1, epochs + 1):
        net.train()
        rng.shuffle(supervised)
        total = 0.0
        for step, batch in enumerate(batched(supervised, size, strict=False), 1):
            optimizer.zero_grad(set_to_none=True)
            images = _inputs(batch, device=device)
            params = _target_params(batch, device, hidden)
            if options.augment:
                images, params = augment_batch(images, params, unit_scale=unit_scale, rng=rng)
            weights = _frame_weights(batch, event_zone_frames, options.event_zone_weight, device)
            with torch.autocast("cuda", dtype=torch.bfloat16) if use_cuda else nullcontext():
                logits = net(images)
            loss = heatmap_loss(
                logits,
                batch,
                loss_name=options.loss,
                sigma_px=options.sigma_px,
                target_params=params,
                frame_weights=weights,
            )
            value = loss.item()
            if not math.isfinite(value):
                raise ValueError(f"Non-finite training loss on epoch {epoch}, step {step}")
            loss.backward()
            torch.nn.utils.clip_grad_norm_(net.parameters(), 5.0, error_if_nonfinite=True)
            optimizer.step()
            if scheduler is not None:
                scheduler.step()
            total += value
            if step % 100 == 0 or step == steps:
                print(
                    f"Epoch {epoch}/{epochs}, step {step}/{steps}, {loss_label} {total / step:.3f}",
                    flush=True,
                )
        if use_cuda:
            torch.cuda.synchronize()
        yield total / steps


@torch.inference_mode()
def _heatmaps(
    net: torch.nn.Module, data: Sequence[WindowLike]
) -> Iterator[tuple[WindowLike, np.ndarray]]:
    """Each labelled frame's sigmoid heatmap, in frame order within a clip."""
    net.eval()
    for batch in batched(data, batch_windows(data), strict=False):
        heatmaps = torch.sigmoid(net(_inputs(batch))).cpu().numpy()
        for w, maps in zip(batch, heatmaps, strict=True):
            for heatmap, label in zip(maps, w.labels, strict=True):
                if label is not None:
                    yield w, heatmap


def _peaks(net: torch.nn.Module, data: Sequence[WindowLike]) -> Peaks:
    peaks: dict[str, list[ball.Candidates]] = {}
    for w, heatmap in _heatmaps(net, data):
        peaks.setdefault(w.clip_id, []).append(ball.heatmap_candidates(heatmap, w.width, w.height))
    return peaks


def detections(peaks: Peaks, threshold: float) -> Predictions:
    """The detector's points at `threshold`: each frame's highest peak, if it exceeds that."""
    return {
        clip: [ball.detection(frame, threshold) for frame in frames]
        for clip, frames in peaks.items()
    }


_UNIT_REPEATED_FRAME_STEP = 0.15 / 255.0
"""`REPEATED_FRAME_STEP` in [0, 1] scale for architectures without ImageNet normalisation."""


def repeated_frames(
    data: Sequence[WindowLike], arch: Architecture = _WASB
) -> dict[str, list[bool]]:
    """Which frames repeat the one before, as 50 fps footage converted to 60 fps does."""
    result: dict[str, list[bool]] = {}
    previous: dict[str, np.ndarray] = {}
    offset = 3 if arch.background else 0
    step_threshold = _UNIT_REPEATED_FRAME_STEP if arch.background else REPEATED_FRAME_STEP
    for w in data:
        for image, label in zip(np.split(w.images[offset:], arch.frames), w.labels, strict=True):
            if label is None:
                continue
            last = previous.get(w.clip_id)
            repeated = last is not None and np.abs(image - last).mean() < step_threshold
            result.setdefault(w.clip_id, []).append(bool(repeated))
            previous[w.clip_id] = image
    return result


def _round_weights(store: R2ObjectStore, sha256: str) -> bytes:
    weights = store.get(ball.round_weights_key(sha256))
    if (digest := hashlib.sha256(weights).hexdigest()) != sha256:
        raise ValueError(f"Checkpoint {sha256} in R2 has sha256 {digest}")
    return weights


def checkpoint_change(before: State, after: State) -> dict[str, float]:
    """How far `after` moved from `before`, over every learned weight and BatchNorm channel.

    `weight_change` is the relative L2 distance. `bn_mean_shift` is the running mean's move in
    units of the old running standard deviation, and `bn_var_ratio` the new variance over the old.
    """
    if before.keys() != after.keys():
        raise ValueError("The checkpoints have different layers")

    def stack(state: State, *suffixes: str) -> torch.Tensor:
        return torch.cat([v.flatten().double() for k, v in state.items() if k.endswith(suffixes)])

    old, new = (stack(s, ".weight", ".bias") for s in (before, after))
    mean, new_mean = (stack(s, ".running_mean") for s in (before, after))
    var, new_var = (stack(s, ".running_var") + _BN_EPS for s in (before, after))
    shift = (new_mean - mean).abs() / var.sqrt()
    ratio = new_var / var
    return {
        "weight_change": ((new - old).norm() / old.norm()).item(),
        "bn_mean_shift_p50": shift.quantile(0.5).item(),
        "bn_mean_shift_p95": shift.quantile(0.95).item(),
        "bn_var_ratio_p5": ratio.quantile(0.05).item(),
        "bn_var_ratio_p50": ratio.quantile(0.5).item(),
        "bn_var_ratio_p95": ratio.quantile(0.95).item(),
    }


def compare_checkpoints(sha256s: Sequence[str]) -> list[dict]:
    """`checkpoint_change` from the tennis checkpoint to each round's, then between rounds."""
    base = ball.BALL_WEIGHTS[ball.TENNIS_MODEL_ID]
    tennis = ball.ensure_weights(base, default_model_cache_dir())
    store = R2ObjectStore.from_config(R2Config.from_env())
    states = {"baseline": ball.read_checkpoint(tennis, "cpu")} | {
        sha: ball.read_checkpoint(io.BytesIO(_round_weights(store, sha)), "cpu") for sha in sha256s
    }
    return [
        {"from": a, "to": b} | checkpoint_change(states[a], states[b])
        for a, b in combinations(states, 2)
    ]


def replay_checkpoints(
    clips: list[TrainingClip],
    sha256: str,
    scoreboards: Scoreboards | None,
    architecture: str = WASB,
) -> dict:
    """Both checkpoints' top heatmap peaks on every frame of `clips`, with their checked hashes."""
    if not torch.cuda.is_available():
        raise RuntimeError("Ball replay requires a CUDA GPU on Modal")
    if architecture not in ARCHITECTURES:
        raise ValueError(
            f"Unknown architecture {architecture!r}: choose from {', '.join(ARCHITECTURES)}"
        )
    started = time.monotonic()
    arch = ARCHITECTURES[architecture]
    store = R2ObjectStore.from_config(R2Config.from_env())
    weights = _round_weights(store, sha256)
    with _memmap_cache():
        data = _load(store, clips, scoreboards, 1, arch)
        net, base_sha256 = _base_net(arch, store)
        models: dict[str, dict[str, list[list[list[float]]]]] = {}

        def record(name: str) -> None:
            frames = models.setdefault(name, {})
            for w, heatmap in _heatmaps(net, data):
                frames.setdefault(w.clip_id, []).append(
                    [
                        [p.x, p.y, p.confidence]
                        for p in ball.heatmap_candidates(heatmap, w.width, w.height)
                    ]
                )

        record("baseline")
        with tempfile.TemporaryDirectory() as tmp:
            trained = Path(tmp) / "weights.pth"
            trained.write_bytes(weights)
            ball.load_checkpoint(net, trained, "cuda")
            record("trained")
        repeated = repeated_frames(data, arch)
    return {
        "sha256": {"baseline": base_sha256, "trained": sha256},
        "architecture": arch.name,
        "gpu": torch.cuda.get_device_name(),
        "gpu_seconds": time.monotonic() - started,
        "peaks": models,
        "repeated": repeated,
    }


def _net(arch: Architecture) -> torch.nn.Module:
    return arch.build().cuda().to(memory_format=torch.channels_last)


def _base_net(arch: Architecture, store: R2ObjectStore) -> tuple[torch.nn.Module, str]:
    """The architecture's starting checkpoint on the GPU, and that checkpoint's sha256."""
    net = _net(arch)
    if arch.base is None:
        weights = ball.BALL_WEIGHTS[ball.TENNIS_MODEL_ID]
        ball.load_checkpoint(net, ball.ensure_weights(weights, default_model_cache_dir()), "cuda")
        return net, weights.sha256
    net.load_state_dict(read_base(arch.base, store), strict=True)
    assert arch.base.sha256 is not None  # read_base refuses a checkpoint not yet in R2
    return net, arch.base.sha256


def _reference_net() -> torch.nn.Module:
    """The shipped `wasb-sbdt/pickleball-v1`, which every candidate is scored against."""
    net = _net(_WASB)
    weights = ball.BALL_WEIGHTS[ball.PICKLEBALL_V1_MODEL_ID]
    ball.load_checkpoint(net, ball.ensure_weights(weights, default_model_cache_dir()), "cuda")
    return net


def fill_gaps(
    points: Sequence[ball.BallPoint | None], fixed: Sequence[tuple[float, float] | None]
) -> list[ball.BallPoint | None]:
    """`points` with each gap the rectifier filled, at full confidence. Detected points are kept
    as found, and a gap it left empty stays empty."""
    return [
        p if p is not None else None if q is None else ball.BallPoint(q[0], q[1], 1.0)
        for p, q in zip(points, fixed, strict=True)
    ]


def _rectified(store: R2ObjectStore, clips: list[TrainingClip], predictions: Predictions) -> dict:
    """Raw scores after TrackNetV3's published rectifier fills gaps in `predictions`."""
    inpaint = TRACKNET_INPAINT.build().cuda()
    inpaint.load_state_dict(read_base(TRACKNET_INPAINT, store), strict=True)
    inpaint.eval()
    rectified: Predictions = {}
    for clip, points in predictions.items():
        xy = [None if p is None else (p.x, p.y) for p in points]
        fixed = rectify(inpaint, xy, TRACKNET_INPAINT_SEQ_LEN, "cuda")
        rectified[clip] = fill_gaps(points, fixed)
    return {view: scores["raw"] for view, scores in evaluate(clips, rectified).items()}


def run_round(
    clips: list[TrainingClip], options: RoundOptions = DEFAULT_OPTIONS
) -> tuple[bytes, dict]:
    """Fine-tunes the round's architecture from its published checkpoint for up to
    `options.epochs`, keeps the epoch and threshold with the best raw F1 on the `val` clips, and
    scores it, its starting checkpoint and the shipped `wasb-sbdt/pickleball-v1` on the `test`
    clips once, at 60 and 30 fps. Returns the checkpoint and its report."""
    if not torch.cuda.is_available():
        raise RuntimeError("Ball training requires a CUDA GPU on Modal")
    started = time.monotonic()
    torch.manual_seed(options.seed)
    arch = ARCHITECTURES[options.architecture]
    store = R2ObjectStore.from_config(R2Config.from_env())
    net, base_sha256 = _base_net(arch, store)
    baseline_net, _ = _base_net(arch, store)
    by_split = {split: [c for c in clips if c.split is split] for split in Split}
    use_memmap = not (options.decoys or options.score_decoys)
    with _memmap_cache() if use_memmap else nullcontext() as memmap:
        train: Sequence[WindowLike] = _load(
            store, by_split[Split.TRAIN], options.scoreboards, arch=arch
        )
        if options.decoys:
            train_eager = _as_eager_windows(train)
            augmented = training_decoys(train_eager, random.Random(options.seed))
            train = train_eager
        else:
            augmented = 0
        if options.half_rate:
            # Both halves, so every labelled frame trains at 30 fps as well as at 60.
            train = [
                *train,
                *(
                    window
                    for phase in (0, 1)
                    for window in _load(
                        store,
                        by_split[Split.TRAIN],
                        options.scoreboards,
                        step=2,
                        arch=arch,
                        phase=phase,
                    )
                ),
            ]
        val = _load(store, by_split[Split.VAL], options.scoreboards, arch=arch)
        test: Sequence[WindowLike] | None = None
        pasted: list[Window] = []
        clusters: dict[str, list[ImagePoint]] = {}
        if options.score_decoys:
            test = _load(store, by_split[Split.TEST], options.scoreboards)
            pasted = [replace(w, images=w.images.copy()) for w in _as_eager_windows(test)]
            clusters = validation_decoys(pasted)

        val_clips = by_split[Split.VAL]
        val_tournaments = {c.tournament for c in val_clips if c.tournament}

        def val_f1(peaks: Peaks) -> tuple[dict[float, float], dict[float, dict[str, float]]]:
            scores: dict[float, float] = {}
            by_t: dict[float, dict[str, float]] = {}
            for t in THRESHOLDS:
                macro, per_tournament = macro_raw_f1(val_clips, detections(peaks, t))
                scores[t] = macro
                by_t[t] = per_tournament
            return scores, by_t

        train_event_zones = (
            _event_zone_frames(by_split[Split.TRAIN]) if options.event_zone_weight > 1.0 else None
        )
        hidden = _hidden_discs(by_split[Split.TRAIN]) if options.hidden_penalty else None
        baseline_val, baseline_val_by_t = val_f1(_peaks(baseline_net, val))
        fit_start = time.monotonic()
        losses: list[float] = []
        history: list[dict[float, float]] = []
        history_by_t: list[dict[float, dict[str, float]]] = []
        best: State = {}
        for epoch, loss in enumerate(
            _epochs(
                net,
                train,
                options,
                event_zone_frames=train_event_zones,
                hidden=hidden,
            ),
            1,
        ):
            losses.append(loss)
            epoch_scores, epoch_by_t = val_f1(_peaks(net, val))
            history.append(epoch_scores)
            history_by_t.append(epoch_by_t)
            if select(history)[0] == epoch:
                best = {k: v.detach().clone() for k, v in net.state_dict().items()}
            print(f"Epoch {epoch}: val raw F1 {max(history[-1].values()):.4f}", flush=True)
        fit_seconds = time.monotonic() - fit_start
        del train, val
        if memmap is not None:
            memmap.clear()
        epoch, threshold = select(history)
        _, baseline_threshold = select([baseline_val])
        net.load_state_dict(best)

        out = io.BytesIO()
        torch.save({"model_state_dict": net.state_dict()}, out)
        if test is None:
            test = _load(store, by_split[Split.TEST], options.scoreboards, arch=arch)
        test_30fps = _load(store, by_split[Split.TEST], options.scoreboards, step=2, arch=arch)
        halved = [every_second_frame(c) for c in by_split[Split.TEST]]
        predict_start = time.monotonic()
        trained = _peaks(net, test)
        trained_seconds = time.monotonic() - predict_start
        baseline_start = time.monotonic()
        baseline = _peaks(baseline_net, test)
        baseline_seconds = time.monotonic() - baseline_start
        trained_30fps, baseline_30fps = _peaks(net, test_30fps), _peaks(baseline_net, test_30fps)
        if arch is _WASB:
            reference_test, reference_30fps = test, test_30fps
        else:
            reference_test = _load(store, by_split[Split.TEST], options.scoreboards)
            reference_30fps = _load(store, by_split[Split.TEST], options.scoreboards, step=2)
        reference_net = _reference_net()
        reference_threshold = ball.BALL_WEIGHTS[ball.PICKLEBALL_V1_MODEL_ID].threshold
        reference_start = time.monotonic()
        reference = Detector(_peaks(reference_net, reference_test), reference_threshold)
        reference_seconds = time.monotonic() - reference_start
        reference_half = Detector(_peaks(reference_net, reference_30fps), reference_threshold)
        test_frames = sum(c.labelled.clip.frame_count for c in by_split[Split.TEST])
        found, found_30fps = Detector(trained, threshold), Detector(trained_30fps, threshold)
        val_report: dict = {
            "trained": [{f"{t:.2f}": f1 for t, f1 in scores.items()} for scores in history],
            "baseline": {f"{t:.2f}": f1 for t, f1 in baseline_val.items()},
        }
        if len(val_tournaments) > 1:
            val_report["by_tournament"] = {
                "trained": history_by_t[epoch - 1][threshold],
                "baseline": baseline_val_by_t[baseline_threshold],
            }
        report: dict = {
            "architecture": arch.name,
            "selected": {"epoch": epoch, "threshold": threshold},
            "baseline_threshold": baseline_threshold,
            "val_f1": val_report,
            "trained": evaluate(clips, found),
            "baseline": evaluate(clips, Detector(baseline, baseline_threshold)),
            "baseline_at_0.5": evaluate(clips, Detector(baseline, ball.WASB_THRESHOLD)),
            "reference": evaluate(clips, reference),
            "difference": paired_difference(clips, found, reference),
            "30fps": {
                "trained": evaluate(
                    halved, found_30fps, event_zone_radius=EVENT_ZONE_RADIUS_FRAMES // 2
                ),
                "baseline": evaluate(
                    halved,
                    Detector(baseline_30fps, baseline_threshold),
                    event_zone_radius=EVENT_ZONE_RADIUS_FRAMES // 2,
                ),
                "baseline_at_0.5": evaluate(
                    halved,
                    Detector(baseline_30fps, ball.WASB_THRESHOLD),
                    event_zone_radius=EVENT_ZONE_RADIUS_FRAMES // 2,
                ),
                "reference": evaluate(
                    halved, reference_half, event_zone_radius=EVENT_ZONE_RADIUS_FRAMES // 2
                ),
                "difference": paired_difference(halved, found_30fps, reference_half),
            },
        }
        if arch.name == TRACKNETV3:
            report["rectified"] = {
                "60fps": _rectified(store, clips, detections(trained, threshold)),
                "30fps": _rectified(store, halved, detections(trained_30fps, threshold)),
            }
        if options.score_decoys:
            report["pasted"] = {
                "baseline": evaluate(
                    clips, Detector(_peaks(baseline_net, pasted), baseline_threshold), clusters
                ),
                "trained": evaluate(clips, Detector(_peaks(net, pasted), threshold), clusters),
            }
        report["settings"] = {
            "architecture": arch.name,
            "base_model": arch.base_model,
            "base_sha256": base_sha256,
            "reference_model": ball.PICKLEBALL_V1_MODEL_ID,
            "reference_threshold": reference_threshold,
            "frames_per_window": arch.frames,
            "gpu": torch.cuda.get_device_name(),
            "seed": options.seed,
            "decoy_windows": augmented,
            "max_epochs": options.epochs,
            "thresholds": list(THRESHOLDS),
            "optimizer": "AdamW",
            "learning_rate": _LEARNING_RATE,
            "lr_schedule": options.lr_schedule,
            "loss": options.loss,
            "augment": options.augment,
            "event_zone_weight": options.event_zone_weight,
            "half_rate": options.half_rate,
            "hidden_penalty": options.hidden_penalty,
            "hidden_frames_taught": sum(len(frames) for frames in (hidden or {}).values()),
            "batch_windows": arch.batch_windows,
            "sigma_px": options.sigma_px,
            "positive_weight": _POSITIVE_WEIGHT,
            "epoch_loss": losses,
            "fit_seconds": fit_seconds,
            "trained_inference_seconds": trained_seconds,
            "baseline_inference_seconds": baseline_seconds,
            "reference_inference_seconds": reference_seconds,
            "trained_inference_gpu_seconds_per_frame": trained_seconds / max(1, test_frames),
            "reference_inference_gpu_seconds_per_frame": reference_seconds / max(1, test_frames),
            "gpu_seconds": time.monotonic() - started,
        }
        return out.getvalue(), report
