"""Damaged copies of a split's labelled frames, to measure how well a detector copes with noise.

corrupt.py FRAMES_DIR DATASET_DIR SPLIT OUT_FRAMES_DIR OUT_DATASET_DIR
"""

from __future__ import annotations

import json
import sys
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import cv2
import numpy as np
from frames import read


def blurred(im: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """A camera panning: a streak of 13 to 21 px."""
    n = int(rng.integers(6, 11)) * 2 + 1
    kernel = np.zeros((n, n), np.float32)
    end = np.array([np.cos(a := rng.uniform(0, np.pi)), np.sin(a)]) * n / 2
    cv2.line(
        kernel,
        tuple(np.round(n / 2 - end).astype(int).tolist()),
        tuple(np.round(n / 2 + end).astype(int).tolist()),
        1.0,
        1,
    )
    return cv2.filter2D(im, -1, kernel / kernel.sum())


def compressed(im: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """A 360p stream saved at low quality."""
    small = cv2.resize(im, (640, 360), interpolation=cv2.INTER_AREA)
    data = cv2.imencode(".jpg", small, [cv2.IMWRITE_JPEG_QUALITY, 28])[1]
    small = cv2.imdecode(data, cv2.IMREAD_COLOR)
    assert small is not None
    return cv2.resize(small, (im.shape[1], im.shape[0]), interpolation=cv2.INTER_CUBIC)


def dark(im: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """An underexposed, noisy frame."""
    noise = rng.normal(0, 9, im.shape[:2] + (1,)) + rng.normal(0, 5, im.shape)
    return np.clip((im / 255.0) ** 1.5 * 0.5 * 255 + noise, 0, 255).astype(np.uint8)


def covered(im: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """People and graphics in the way: six solid shapes over the lower three quarters."""
    out, (h, w) = im.copy(), im.shape[:2]
    for _ in range(6):
        x, y = int(rng.integers(0, w)), int(rng.integers(h // 4, h))
        a, b = int(rng.integers(40, 110)), int(rng.integers(90, 200))
        cv2.ellipse(
            out,
            (x, y),
            (a, b),
            float(rng.uniform(-20, 20)),
            0,
            360,
            rng.integers(0, 256, 3).tolist(),
            -1,
        )
    return out


KINDS = {"blurred": blurred, "compressed": compressed, "dark": dark, "covered": covered}


def make(job: tuple[Path, str, int, Path, Path]) -> None:
    source, kind, seed, full, small = job
    out = KINDS[kind](read(source), np.random.default_rng(seed))
    for path in (full, small):
        path.parent.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(full), out, [cv2.IMWRITE_JPEG_QUALITY, 95])
    cv2.imwrite(
        str(small),
        cv2.resize(out, (960, 540), interpolation=cv2.INTER_AREA),
        [cv2.IMWRITE_JPEG_QUALITY, 92],
    )


if __name__ == "__main__":
    frames, dataset, split = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3]
    out_frames, out_dataset = Path(sys.argv[4]), Path(sys.argv[5])
    rows, jobs = [], []
    for i, r in enumerate(json.loads((dataset / "frames.json").read_text())):
        if r["split"] != split or r["label"] is None:
            continue
        for kind in KINDS:
            name = f"{kind}/{r['file']}"
            rows.append({**r, "file": name, "variant": kind})
            jobs.append((frames / r["file"], kind, i, out_frames / name, out_dataset / name))
    with ProcessPoolExecutor(6) as pool:
        list(pool.map(make, jobs, chunksize=8))
    (out_dataset / "frames.json").write_text(json.dumps(rows))
    print(len(rows), "damaged frames")
