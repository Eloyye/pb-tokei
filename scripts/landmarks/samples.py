"""Training samples: labelled broadcast frames and synthetic courts, heavily varied."""

from __future__ import annotations

import json
import random
from pathlib import Path

import cv2
import numpy as np
from synthetic import COURT, SEGMENTS, _distort, render

from pb_tokei.landmark_network import INPUT_HEIGHT as HEIGHT
from pb_tokei.landmark_network import INPUT_WIDTH as WIDTH
from pb_tokei.landmark_network import LANDMARKS, LINES

STRIDE = 4
"""The network's heatmaps are this many times smaller than its input."""
LINE_POINTS = 48
# Mirroring a frame swaps left and right.
MIRROR_LANDMARKS = [2, 1, 0, 5, 4, 3, 8, 7, 6, 11, 10, 9]
MIRROR_LINES = [0, 1, 2, 3, 5, 4, 6, 7]


def project_lines(court_to_image: np.ndarray, k1: float, aspect: float = 16 / 9) -> np.ndarray:
    """`(8, LINE_POINTS, 2)` normalised points along the court lines, NaN behind the camera."""
    t = np.linspace(0, 1, LINE_POINTS)[:, None]
    court = np.concatenate([COURT[a] * (1 - t) + COURT[b] * t for a, b in SEGMENTS])
    q = np.column_stack([court, np.ones(len(court))]) @ court_to_image.T
    out = np.full((len(court), 2), np.nan)
    ok = q[:, 2] > 1e-6
    out[ok] = _distort(q[ok, :2] / q[ok, 2:], k1, aspect)
    out[np.abs(out - 0.5).max(1) > 3] = np.nan
    return out.reshape(LINES, LINE_POINTS, 2)


def heatmaps(points: np.ndarray, lines: np.ndarray) -> np.ndarray:
    w, h = WIDTH // STRIDE, HEIGHT // STRIDE
    out = np.zeros((LANDMARKS + LINES, h, w), np.float32)
    ys, xs = np.mgrid[0:h, 0:w]
    for i, (x, y) in enumerate(points):
        if np.isfinite([x, y]).all() and 0 <= x < 1 and 0 <= y < 1:
            cx, cy = x * w - 0.5, y * h - 0.5
            g = np.exp(-((xs - cx) ** 2 + (ys - cy) ** 2) / (2 * 1.5**2))
            g[min(h - 1, max(0, round(cy))), min(w - 1, max(0, round(cx)))] = 1.0
            out[i] = g
    for i, line in enumerate(lines):
        px = (line[np.isfinite(line).all(1)] * [w, h] - 0.5) * 16
        if len(px) > 1:
            canvas = np.zeros((h, w), np.uint8)
            cv2.polylines(canvas, [np.round(px).astype(np.int32)], False, 255, 1, cv2.LINE_AA, 4)
            out[LANDMARKS + i] = canvas / 255.0
    return out


def warp(rng: np.random.Generator, image: np.ndarray, points: np.ndarray, lines: np.ndarray):
    """A random zoom, shift, turn and tilt, and half the time a mirror."""
    if rng.random() < 0.5:
        image = image[:, ::-1].copy()
        points = (points * [-1, 1] + [1, 0])[MIRROR_LANDMARKS]
        lines = (lines * [-1, 1] + [1, 0])[MIRROR_LINES]
    if rng.random() < 0.15:
        return image, points, lines
    zoom = np.exp(rng.uniform(np.log(0.65), np.log(1.7)))
    a = np.radians(rng.normal(0, 4))
    c, s = np.cos(a) * zoom, np.sin(a) * zoom
    corners = np.array([[-1, -1], [1, -1], [1, 1], [-1, 1]]) * [WIDTH / 2, HEIGHT / 2]
    moved = corners @ np.array([[c, s], [-s, c]])
    moved += rng.normal(0, 0.05, (4, 2)) * [WIDTH, HEIGHT]
    moved += rng.uniform(-0.2, 0.2, 2) * [WIDTH, HEIGHT] * max(zoom, 1 / zoom) * 0.7
    middle = np.array([WIDTH / 2, HEIGHT / 2])
    h = cv2.getPerspectiveTransform(
        (corners + middle).astype(np.float32), (moved + middle).astype(np.float32)
    )
    # Never a reflected border: it would show a second court that the labels don't name.
    border = [cv2.BORDER_CONSTANT, cv2.BORDER_REPLICATE][rng.integers(0, 2)]
    fill = rng.integers(0, 256, 3).tolist()
    image = cv2.warpPerspective(
        image, h, (WIDTH, HEIGHT), flags=cv2.INTER_LINEAR, borderMode=border, borderValue=fill
    )
    size = np.array([WIDTH, HEIGHT])

    def move(p: np.ndarray) -> np.ndarray:
        q = np.column_stack([p.reshape(-1, 2) * size, np.ones(p.size // 2)]) @ h.T
        ok = q[:, 2] > 1e-6
        out = np.full((len(q), 2), np.nan)
        out[ok] = q[ok, :2] / q[ok, 2:] / size
        return out.reshape(p.shape)

    return image, move(points), move(lines)


def recolour(rng: np.random.Generator, image: np.ndarray) -> np.ndarray:
    if rng.random() < 0.7:
        hsv = cv2.cvtColor(image, cv2.COLOR_BGR2HSV).astype(np.float32)
        hsv[..., 0] = (hsv[..., 0] + rng.uniform(-90, 90) * (rng.random() < 0.6)) % 180
        hsv[..., 1] = np.clip(hsv[..., 1] * rng.uniform(0.2, 1.5), 0, 255)
        image = cv2.cvtColor(hsv.astype(np.uint8), cv2.COLOR_HSV2BGR)
    x = image.astype(np.float32)
    x = 255 * (np.clip(x, 0, 255) / 255) ** rng.uniform(0.6, 1.7)
    x = (x - 128) * rng.uniform(0.6, 1.25) + 128 + rng.uniform(-25, 25)
    if rng.random() < 0.25:
        x = cv2.GaussianBlur(x, (0, 0), rng.uniform(0.4, 2.2))
    if rng.random() < 0.15:
        n = int(rng.integers(3, 15))
        kernel = np.zeros((n, n), np.float32)
        d = rng.uniform(0, np.pi)
        m = (n - 1) / 2
        a = (int(m - m * np.cos(d)), int(m - m * np.sin(d)))
        b = (int(m + m * np.cos(d)), int(m + m * np.sin(d)))
        cv2.line(kernel, a, b, 1.0, 1)
        x = cv2.filter2D(x, -1, kernel / max(kernel.sum(), 1))
    if rng.random() < 0.3:
        x = x + rng.normal(0, rng.uniform(2, 14), x.shape).astype(np.float32)
    image = np.clip(x, 0, 255).astype(np.uint8)
    if rng.random() < 0.3:  # low-bitrate footage
        f = rng.uniform(0.35, 0.9)
        small = cv2.resize(image, None, fx=f, fy=f, interpolation=cv2.INTER_AREA)
        ok, data = cv2.imencode(
            ".jpg", small, [cv2.IMWRITE_JPEG_QUALITY, int(rng.integers(20, 80))]
        )
        small = cv2.imdecode(data, cv2.IMREAD_COLOR)
        assert small is not None
        image = cv2.resize(small, (WIDTH, HEIGHT), interpolation=cv2.INTER_LINEAR)
    for _ in range(rng.integers(0, 4)):  # things in the way
        w, h = rng.integers(15, 130), rng.integers(20, 200)
        x0, y0 = rng.integers(-w // 2, WIDTH), rng.integers(-h // 2, HEIGHT)
        cv2.rectangle(
            image,
            (int(x0), int(y0)),
            (int(x0 + w), int(y0 + h)),
            rng.integers(0, 256, 3).tolist(),
            -1,
        )
    return image


class Frames:
    """`frames.json` lists each frame's file, split, event and label (null for no court in shot)."""

    def __init__(self, root: Path, split: str) -> None:
        self.root = root
        rows = [r for r in json.loads((root / "frames.json").read_text()) if r["split"] == split]
        self.groups: dict[tuple[str, str], list[dict]] = {}
        for r in rows:
            kind = "none" if r["label"] is None else r["view"]
            self.groups.setdefault((r["event"], kind), []).append(r)
        self.keys = sorted(self.groups)

    def read(self, row: dict) -> np.ndarray:
        image = cv2.imread(str(self.root / row["file"]))
        assert image is not None, row["file"]
        return cv2.resize(image, (WIDTH, HEIGHT), interpolation=cv2.INTER_AREA)

    def sample(self, rng: np.random.Generator) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        courts = [k for k in self.keys if k[1] != "none"]
        empty = [k for k in self.keys if k[1] == "none"]
        keys = empty if empty and rng.random() < 0.08 else courts
        group = self.groups[keys[rng.integers(0, len(keys))]]
        row = group[rng.integers(0, len(group))]
        label = row["label"]
        if label is None:
            nothing = np.full((LANDMARKS, 2), np.nan), np.full((LINES, LINE_POINTS, 2), np.nan)
            return self.read(row), *nothing
        points = np.array([[np.nan, np.nan] if p is None else p for p in label["landmarks"]], float)
        lines = [[[np.nan, np.nan] if p is None else p for p in line] for line in label["lines"]]
        return self.read(row), points, np.array(lines, float)


def make(frames: Frames, seed: int, synthetic: float) -> tuple[np.ndarray, np.ndarray]:
    """One `(3, H, W)` uint8 frame and its `(20, H/4, W/4)` target."""
    rng = np.random.default_rng(seed)
    random.seed(seed)
    if rng.random() < synthetic:
        stands = None
        key = frames.keys[rng.integers(0, len(frames.keys))]
        real = frames.read(frames.groups[key][rng.integers(0, len(frames.groups[key]))])
        # The top fifth of a broadcast frame holds stands and boards, never court lines.
        stands = real[: HEIGHT // 5]
        image, points, k1, ground = render(rng, WIDTH, HEIGHT, stands)
        at = np.append(COURT[np.isfinite(points).all(1)][0], 1.0) @ ground.T
        lines = project_lines(ground * np.sign(at[2]), k1, WIDTH / HEIGHT)
    else:
        image, points, lines = frames.sample(rng)
    image, points, lines = warp(rng, image, points, lines)
    return recolour(rng, image).transpose(2, 0, 1).copy(), heatmaps(points, lines)
