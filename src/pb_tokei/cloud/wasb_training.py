"""Fine-tune the pinned WASB tennis model on the Modal GPU."""

from __future__ import annotations

import hashlib
import io
import math
import random
import tempfile
import time
from collections import deque
from collections.abc import Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass, replace
from itertools import batched, combinations, islice
from pathlib import Path

import numpy as np
import torch
from torch.nn.functional import binary_cross_entropy_with_logits

from pb_tokei.ball_labels import BallLabel, ImagePoint, LabelState, Split
from pb_tokei.cloud.ball_decoys import training_decoys, validation_decoys
from pb_tokei.cloud.ball_diagnosis import (
    REPEATED_FRAME_STEP,
    REPLAY_FLOOR,
    REPLAY_PEAKS,
    REPLAY_SEPARATION_PX,
)
from pb_tokei.cloud.ball_round import (
    SCOREBOARD_MARGIN_PX,
    THRESHOLDS,
    RoundOptions,
    ScoreboardBox,
    Scoreboards,
    TrainingClip,
    every_second_frame,
)
from pb_tokei.cloud.ball_scores import evaluate, raw_f1, select
from pb_tokei.cloud.r2 import R2Config, R2ObjectStore
from pb_tokei.player_vision import default_model_cache_dir
from pb_tokei.vision_tasks import ball
from pb_tokei.vision_tasks.frames import read_frames
from pb_tokei.vision_tasks.hrnet import WasbHRNet

_BATCH_SIZE = 8
_SIGMA = 1.5
_POSITIVE_WEIGHT = 2.0
_LEARNING_RATE = 1e-4
_BN_EPS = 1e-5
"""What BatchNorm adds to a variance, so a channel that never fires doesn't divide by zero."""

type State = dict[str, torch.Tensor]
type Predictions = dict[str, list[ball.BallPoint | None]]
type Peaks = dict[str, list[ball.BallPoint]]
"""Each clip's heatmap maximum on every frame, whatever its confidence."""


@dataclass(frozen=True)
class Window:
    clip_id: str
    images: np.ndarray
    width: int
    height: int
    labels: tuple[BallLabel | None, ...]

    def input_xy(self, point: ImagePoint) -> tuple[float, float]:
        scale = ball.INPUT_WIDTH / max(self.width, self.height)
        x = ball.INPUT_WIDTH / 2 + ((point.x - 0.5) * self.width - 0.5) * scale
        y = ball.INPUT_HEIGHT / 2 + ((point.y - 0.5) * self.height - 0.5) * scale
        return x, y


def windows(
    clip_id: str, frames: Iterable[tuple[int, np.ndarray]], labels: Sequence[BallLabel]
) -> Iterator[Window]:
    """Match ball.extract. Mask repeated context in the tail for both loss and prediction."""
    size = ball.FRAMES_PER_WINDOW
    recent = deque[np.ndarray](maxlen=size)
    for batch in batched(zip(frames, labels, strict=True), size, strict=False):
        for (number, image), label in batch:
            if number != label.frame:
                raise ValueError(f"Label for {label.frame} on frame {number} in {clip_id}")
            recent.append(image)
        height, width = recent[0].shape[:2]
        padding = size - len(recent)
        images = ball.preprocess_window([*recent, *([recent[-1]] * padding)])
        context = len(recent) - len(batch)
        targets = (None,) * context + tuple(label for _, label in batch) + (None,) * padding
        yield Window(clip_id, images, width, height, targets)


def blank_scoreboard(window: Window, box: ScoreboardBox) -> None:
    """Paint the box with the mean input colour, which is 0 once normalised, rounded outwards to
    whole input pixels. Raises if the box comes within `SCOREBOARD_MARGIN_PX` of a labelled ball
    at this frame's size."""
    left, top = window.input_xy(ImagePoint(box.left, box.top))
    right, bottom = window.input_xy(ImagePoint(box.right, box.bottom))
    for label in window.labels:
        if label and label.point:
            x, y = window.input_xy(label.point)
            dx, dy = max(left - x, 0, x - right), max(top - y, 0, y - bottom)
            if math.hypot(dx, dy) <= SCOREBOARD_MARGIN_PX:
                raise ValueError(
                    f"The scoreboard box covers the ball labelled on frame {label.frame} of "
                    f"{window.clip_id}"
                )
    # A frame taller than 16:9 loses its top and bottom, so a box there can end above row 0.
    rows = slice(max(0, math.floor(top)), max(0, math.ceil(bottom) + 1))
    columns = slice(max(0, math.floor(left)), max(0, math.ceil(right) + 1))
    window.images[:, rows, columns] = 0


def _load(
    store: R2ObjectStore, clips: list[TrainingClip], scoreboards: Scoreboards | None, step: int = 1
) -> list[Window]:
    """Each clip's windows from every `step`th frame, starting with its first."""
    result: list[Window] = []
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
                model=ball.DEFAULT_BALL_MODEL_ID,
                method_version=ball.METHOD_VERSION,
            )
            frames = islice(read_frames(request, video, None), 0, None, step)
            for window in windows(item.id, frames, item.labelled.labels[::step]):
                if scoreboards is not None:
                    blank_scoreboard(window, scoreboards[item.video_sha256])
                result.append(window)
            if n % 20 == 0 or n == len(clips):
                print(f"Decoded {n}/{len(clips)} clips", flush=True)
    return result


def _target(window: Window, label: BallLabel | None) -> tuple[float, float, bool, bool]:
    if label is None or label.state is LabelState.OCCLUDED:
        return 0, 0, False, False
    if label.point is None:
        return 0, 0, False, True
    x, y = window.input_xy(label.point)
    return x, y, True, True


def heatmap_loss(logits: torch.Tensor, batch: Sequence[Window]) -> torch.Tensor:
    """Mean weighted BCE per supervised frame. Absent frames teach an empty heatmap."""
    params = torch.tensor(
        [[_target(w, label) for label in w.labels] for w in batch],
        device=logits.device,
        dtype=torch.float32,
    )
    x, y, visible, supervised = params[..., None, None].unbind(2)
    dx = torch.arange(logits.shape[-1], device=logits.device) - x
    dy = torch.arange(logits.shape[-2], device=logits.device)[:, None] - y
    targets = visible * torch.exp(-(dx.square() + dy.square()) / (2 * _SIGMA**2))
    loss = binary_cross_entropy_with_logits(
        logits.float(), targets, pos_weight=targets.new_tensor(_POSITIVE_WEIGHT), reduction="none"
    )
    return (loss * supervised).sum() / supervised.sum().clamp_min(1)


def _inputs(batch: Sequence[Window]) -> torch.Tensor:
    images = torch.from_numpy(np.stack([w.images for w in batch]))
    return images.to("cuda", memory_format=torch.channels_last)


def _epochs(net: WasbHRNet, data: list[Window], epochs: int, seed: int) -> Iterator[float]:
    """Trains `net` one epoch at a time and yields each epoch's mean BCE."""
    data = [
        w
        for w in data
        if any(label and label.state is not LabelState.OCCLUDED for label in w.labels)
    ]
    if not data:
        raise ValueError("No supervised training frames")
    rng = random.Random(seed)
    optimizer = torch.optim.AdamW(net.parameters(), lr=_LEARNING_RATE)
    for epoch in range(1, epochs + 1):
        net.train()
        rng.shuffle(data)
        total = 0.0
        steps = math.ceil(len(data) / _BATCH_SIZE)
        for step, batch in enumerate(batched(data, _BATCH_SIZE, strict=False), 1):
            optimizer.zero_grad(set_to_none=True)
            with torch.autocast("cuda", dtype=torch.bfloat16):
                logits = net(_inputs(batch))
            loss = heatmap_loss(logits, batch)
            value = loss.item()
            if not math.isfinite(value):
                raise ValueError(f"Non-finite training loss on epoch {epoch}, step {step}")
            loss.backward()
            torch.nn.utils.clip_grad_norm_(net.parameters(), 5.0, error_if_nonfinite=True)
            optimizer.step()
            total += value
            if step % 100 == 0 or step == steps:
                print(
                    f"Epoch {epoch}/{epochs}, step {step}/{steps}, BCE {total / step:.3f}",
                    flush=True,
                )
        torch.cuda.synchronize()
        yield total / steps


@torch.inference_mode()
def _heatmaps(net: WasbHRNet, data: list[Window]) -> Iterator[tuple[Window, np.ndarray]]:
    """Each labelled frame's sigmoid heatmap, in frame order within a clip."""
    net.eval()
    for batch in batched(data, _BATCH_SIZE, strict=False):
        heatmaps = torch.sigmoid(net(_inputs(batch))).cpu().numpy()
        for w, maps in zip(batch, heatmaps, strict=True):
            for heatmap, label in zip(maps, w.labels, strict=True):
                if label is not None:
                    yield w, heatmap


def _peaks(net: WasbHRNet, data: list[Window]) -> Peaks:
    peaks: Peaks = {}
    for w, heatmap in _heatmaps(net, data):
        peaks.setdefault(w.clip_id, []).append(ball.heatmap_argmax(heatmap, w.width, w.height))
    return peaks


def detections(peaks: Mapping[str, Sequence[ball.BallPoint]], threshold: float) -> Predictions:
    """The detector's points at `threshold`: each peak that exceeds it."""
    return {
        clip: [p if p.confidence > threshold else None for p in frames]
        for clip, frames in peaks.items()
    }


def top_peaks(heatmap: np.ndarray, width: int, height: int) -> list[ball.BallPoint]:
    """Up to `REPLAY_PEAKS` separate peaks above `REPLAY_FLOOR`, highest first. The first is the
    detector's own point whenever it exceeds the detection threshold."""
    rest = heatmap.copy()
    peaks: list[ball.BallPoint] = []
    while len(peaks) < REPLAY_PEAKS:
        peak = ball.heatmap_argmax(rest, width, height)
        if peak.confidence <= REPLAY_FLOOR:
            break
        peaks.append(peak)
        row, col = np.unravel_index(int(np.argmax(rest)), rest.shape)
        r = REPLAY_SEPARATION_PX
        rest[max(0, row - r) : row + r + 1, max(0, col - r) : col + r + 1] = 0
    return peaks


def repeated_frames(data: list[Window]) -> dict[str, list[bool]]:
    """Which frames repeat the one before, as 50 fps footage converted to 60 fps does."""
    result: dict[str, list[bool]] = {}
    previous: dict[str, np.ndarray] = {}
    for w in data:
        for image, label in zip(np.split(w.images, ball.FRAMES_PER_WINDOW), w.labels, strict=True):
            if label is None:
                continue
            last = previous.get(w.clip_id)
            repeated = last is not None and np.abs(image - last).mean() < REPEATED_FRAME_STEP
            result.setdefault(w.clip_id, []).append(bool(repeated))
            previous[w.clip_id] = image
    return result


def _round_weights(store: R2ObjectStore, sha256: str) -> bytes:
    weights = store.get(f"ball-training/{sha256}/weights.pth")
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
    base = ball.BALL_WEIGHTS[ball.DEFAULT_BALL_MODEL_ID]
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
    clips: list[TrainingClip], sha256: str, scoreboards: Scoreboards | None
) -> dict:
    """Both checkpoints' top heatmap peaks on every frame of `clips`, with their checked hashes."""
    if not torch.cuda.is_available():
        raise RuntimeError("Ball replay requires a CUDA GPU on Modal")
    started = time.monotonic()
    base = ball.BALL_WEIGHTS[ball.DEFAULT_BALL_MODEL_ID]
    tennis = ball.ensure_weights(base, default_model_cache_dir())
    store = R2ObjectStore.from_config(R2Config.from_env())
    weights = _round_weights(store, sha256)
    data = _load(store, clips, scoreboards)
    net = WasbHRNet().cuda().to(memory_format=torch.channels_last)
    models: dict[str, dict[str, list[list[list[float]]]]] = {}
    with tempfile.TemporaryDirectory() as tmp:
        trained = Path(tmp) / "weights.pth"
        trained.write_bytes(weights)
        for name, path in (("baseline", tennis), ("trained", trained)):
            ball.load_checkpoint(net, path, "cuda")
            frames = models.setdefault(name, {})
            for w, heatmap in _heatmaps(net, data):
                frames.setdefault(w.clip_id, []).append(
                    [[p.x, p.y, p.confidence] for p in top_peaks(heatmap, w.width, w.height)]
                )
    return {
        "sha256": {"baseline": base.sha256, "trained": sha256},
        "gpu": torch.cuda.get_device_name(),
        "gpu_seconds": time.monotonic() - started,
        "peaks": models,
        "repeated": repeated_frames(data),
    }


def run_round(
    clips: list[TrainingClip], max_epochs: int, options: RoundOptions
) -> tuple[bytes, dict]:
    """Fine-tunes the tennis checkpoint for up to `max_epochs`, keeps the epoch and threshold with
    the best raw F1 on the `val` clips, and scores it and the tennis checkpoint on the `test`
    clips once, at 60 and 30 fps. Returns the checkpoint and its report."""
    if not torch.cuda.is_available():
        raise RuntimeError("Ball training requires a CUDA GPU on Modal")
    if max_epochs < 1:
        raise ValueError("Training requires at least one epoch")
    started = time.monotonic()
    torch.manual_seed(options.seed)
    weights = ball.BALL_WEIGHTS[ball.DEFAULT_BALL_MODEL_ID]
    checkpoint = ball.ensure_weights(weights, default_model_cache_dir())
    net = WasbHRNet().cuda().to(memory_format=torch.channels_last)
    ball.load_checkpoint(net, checkpoint, "cuda")
    tennis = WasbHRNet().cuda().to(memory_format=torch.channels_last)
    ball.load_checkpoint(tennis, checkpoint, "cuda")
    store = R2ObjectStore.from_config(R2Config.from_env())
    by_split = {split: [c for c in clips if c.split is split] for split in Split}
    train = _load(store, by_split[Split.TRAIN], options.scoreboards)
    augmented = training_decoys(train, random.Random(options.seed)) if options.decoys else 0
    val = _load(store, by_split[Split.VAL], options.scoreboards)
    test = None
    if options.score_decoys:
        test = _load(store, by_split[Split.TEST], options.scoreboards)
        pasted = [replace(w, images=w.images.copy()) for w in test]
        clusters = validation_decoys(pasted)

    def val_f1(peaks: Peaks) -> dict[float, float]:
        return {t: raw_f1(by_split[Split.VAL], detections(peaks, t)) for t in THRESHOLDS}

    baseline_val = val_f1(_peaks(tennis, val))
    fit_start = time.monotonic()
    losses: list[float] = []
    history: list[dict[float, float]] = []
    best: State = {}
    for epoch, loss in enumerate(_epochs(net, train, max_epochs, options.seed), 1):
        losses.append(loss)
        history.append(val_f1(_peaks(net, val)))
        if select(history)[0] == epoch:
            best = {k: v.detach().clone() for k, v in net.state_dict().items()}
        print(f"Epoch {epoch}: val raw F1 {max(history[-1].values()):.4f}", flush=True)
    fit_seconds = time.monotonic() - fit_start
    del train, val
    epoch, threshold = select(history)
    _, baseline_threshold = select([baseline_val])
    net.load_state_dict(best)

    out = io.BytesIO()
    torch.save({"model_state_dict": net.state_dict()}, out)
    if test is None:
        test = _load(store, by_split[Split.TEST], options.scoreboards)
    test_30fps = _load(store, by_split[Split.TEST], options.scoreboards, step=2)
    halved = [every_second_frame(c) for c in by_split[Split.TEST]]
    predict_start = time.monotonic()
    trained = _peaks(net, test)
    trained_seconds = time.monotonic() - predict_start
    baseline_start = time.monotonic()
    baseline = _peaks(tennis, test)
    baseline_seconds = time.monotonic() - baseline_start
    trained_30fps, baseline_30fps = _peaks(net, test_30fps), _peaks(tennis, test_30fps)
    test_frames = sum(c.labelled.clip.frame_count for c in by_split[Split.TEST])
    report: dict = {
        "selected": {"epoch": epoch, "threshold": threshold},
        "baseline_threshold": baseline_threshold,
        "val_f1": {
            "trained": [{f"{t:.2f}": f1 for t, f1 in scores.items()} for scores in history],
            "baseline": {f"{t:.2f}": f1 for t, f1 in baseline_val.items()},
        },
        "trained": evaluate(clips, detections(trained, threshold)),
        "baseline": evaluate(clips, detections(baseline, baseline_threshold)),
        "baseline_at_0.5": evaluate(clips, detections(baseline, ball.SCORE_THRESHOLD)),
        "30fps": {
            "trained": evaluate(halved, detections(trained_30fps, threshold)),
            "baseline": evaluate(halved, detections(baseline_30fps, baseline_threshold)),
            "baseline_at_0.5": evaluate(halved, detections(baseline_30fps, ball.SCORE_THRESHOLD)),
        },
    }
    if options.score_decoys:
        report["pasted"] = {
            "baseline": evaluate(
                clips, detections(_peaks(tennis, pasted), baseline_threshold), clusters
            ),
            "trained": evaluate(clips, detections(_peaks(net, pasted), threshold), clusters),
        }
    report["settings"] = {
        "base_model": ball.DEFAULT_BALL_MODEL_ID,
        "base_sha256": weights.sha256,
        "gpu": torch.cuda.get_device_name(),
        "seed": options.seed,
        "decoy_windows": augmented,
        "max_epochs": max_epochs,
        "thresholds": list(THRESHOLDS),
        "optimizer": "AdamW",
        "learning_rate": _LEARNING_RATE,
        "batch_windows": _BATCH_SIZE,
        "sigma_px": _SIGMA,
        "positive_weight": _POSITIVE_WEIGHT,
        "epoch_bce": losses,
        "fit_seconds": fit_seconds,
        "trained_inference_seconds": trained_seconds,
        "baseline_inference_seconds": baseline_seconds,
        "trained_inference_gpu_seconds_per_frame": trained_seconds / max(1, test_frames),
        "gpu_seconds": time.monotonic() - started,
    }
    return out.getvalue(), report
