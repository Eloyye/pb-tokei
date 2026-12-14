"""Paste still balls into WASB inputs, leaving every heatmap target intact."""

import random
from typing import TYPE_CHECKING

import cv2
import numpy as np

from pb_tokei.ball_labels import ImagePoint, LabelState
from pb_tokei.vision_tasks.ball import _MEAN, _STD, INPUT_HEIGHT, INPUT_WIDTH

if TYPE_CHECKING:
    from pb_tokei.cloud.wasb_training import Window


def _crops(windows: list[Window]) -> list[np.ndarray]:
    ranked = []
    for w in windows:
        for i, label in enumerate(w.labels):
            if not label or label.state is not LabelState.VISIBLE or label.point is None:
                continue
            x, y = w.input_xy(label.point)
            col, row = round(x), round(y)
            if not (3 <= col < INPUT_WIDTH - 3 and 3 <= row < INPUT_HEIGHT - 3):
                continue
            patch = w.images[3 * i : 3 * i + 3, row - 3 : row + 4, col - 3 : col + 4]
            rgb = patch.transpose(1, 2, 0) * _STD + _MEAN
            red, green, blue = rgb[2:5, 2:5].mean(axis=(0, 1))
            score = red + 2 * green - blue - rgb[:, :, :2].mean()
            ranked.append((score, rgb))
    if not ranked:
        raise ValueError("No visible ball crops in this split")
    ranked.sort(key=lambda pair: pair[0], reverse=True)
    return [rgb for _, rgb in ranked[: max(1, len(ranked) // 10)]]


def _paste(group: list[Window], crops: list[np.ndarray], rng: random.Random) -> list[ImagePoint]:
    width, height = group[0].width, group[0].height
    scale = INPUT_WIDTH / max(width, height)
    left = (INPUT_WIDTH - width * scale) / 2
    top = (INPUT_HEIGHT - height * scale) / 2
    avoid = [
        (left + (label.point.x * width - 0.5) * scale, top + (label.point.y * height - 0.5) * scale)
        for w in group
        for label in w.labels
        if label and label.point
    ]
    for _ in range(100):
        x = rng.randint(16 + round(left), INPUT_WIDTH - 16 - round(left))
        y = rng.randint(16 + max(0, round(top)), INPUT_HEIGHT - 16 - max(0, round(top)))
        if all(abs(x - u) > 32 or abs(y - v) > 32 for u, v in avoid):
            break
    else:
        raise ValueError(f"No clear decoy position in {group[0].clip_id}")

    radius = rng.randint(3, 5)
    size = 2 * radius + 1
    axis = np.arange(-radius, radius + 1, dtype=np.float32)
    alpha = np.clip((radius - np.hypot(axis, axis[:, None])) / 2, 0, 1)
    centres = []
    for i in range(rng.randint(3, 6)):
        col = x + (i % 3 - 1) * (radius + 1) + rng.randint(-1, 1)
        row = y + i // 3 * (radius + 1) + rng.randint(-1, 1)
        rgb = cv2.resize(rng.choice(crops), (size, size))
        blurred = cv2.GaussianBlur(rgb, (3, 3), rng.uniform(0.2, 0.85))
        patch = (np.clip(blurred * rng.uniform(0.85, 1.15), 0, 1) - _MEAN) / _STD
        for w in group:
            area = w.images[:, row - radius : row + radius + 1, col - radius : col + radius + 1]
            frames = area.reshape(-1, 3, size, size)
            frames += alpha * (patch.transpose(2, 0, 1) - frames)
        centres.append(
            ImagePoint(((col - left) / scale + 0.5) / width, ((row - top) / scale + 0.5) / height)
        )
    return centres


def training_decoys(windows: list[Window], rng: random.Random) -> int:
    """Paste clusters in place and return the number of complete windows changed."""
    crops = _crops(windows)
    full = [w for w in windows if None not in w.labels]
    if not full:
        raise ValueError("Decoy training needs at least one complete window")
    selected = rng.sample(full, max(1, len(full) // 2))
    for w in selected:
        _paste([w], crops, rng)
    return len(selected)


def validation_decoys(windows: list[Window]) -> dict[str, list[ImagePoint]]:
    """Paste one fixed cluster per clip in place and return its normalised ball centres."""
    clips: dict[str, list[Window]] = {}
    for w in windows:
        clips.setdefault(w.clip_id, []).append(w)
    crops = _crops(windows)
    return {key: _paste(group, crops, random.Random(key)) for key, group in clips.items()}
