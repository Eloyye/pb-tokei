"""Reads broadcast frames, finds features to match them by, and draws their labels."""

from __future__ import annotations

from pathlib import Path

import cv2
import numpy as np

from pb_tokei.camera_motion import _resize_work, _work_grid


def read(path: Path) -> np.ndarray:
    image = cv2.imread(str(path))
    if image is None:
        raise FileNotFoundError(f"{path} isn't an image")
    return image


class Frame:
    def __init__(self, path: Path) -> None:
        bgr = read(path)
        height, width = bgr.shape[:2]
        grid = _work_grid(width, height)
        assert grid is not None
        self.grid = grid
        work = _resize_work(bgr, grid.sw, grid.sh)
        orb = cv2.ORB.create(3000)
        gray = cv2.cvtColor(work, cv2.COLOR_BGR2GRAY)
        # A crowd behind a camera on a crane moves unlike the court, so try the lower frame too.
        lower = np.zeros_like(gray)
        lower[round(0.45 * grid.sh) :] = 255
        self.feats = [orb.detectAndCompute(gray, None), orb.detectAndCompute(gray, lower)]


def draw_court(image: np.ndarray, label: dict) -> None:
    """Draws a label's court lines on a frame of any size."""
    size = np.array([image.shape[1], image.shape[0]])
    for points in label["lines"]:
        line = np.array([p for p in points if p is not None], float).reshape(-1, 2) * size
        line = np.round(line[(np.abs(line) < 8000).all(1)] * 16)
        cv2.polylines(image, [line.astype(np.int32)], False, (255, 0, 255), 1, cv2.LINE_AA, 4)


def sheet(frames_dir: Path, labels: dict[str, dict], out: Path, columns: int = 5) -> None:
    """Every frame with its drafted court, unlabelled ones marked, for checking by eye."""
    tiles = []
    for path in sorted(frames_dir.glob("*.jpg"), key=lambda p: (p.stem not in labels, p.stem)):
        im = cv2.resize(read(path), (512, 288), interpolation=cv2.INTER_AREA)
        label = labels.get(path.stem)
        if label:
            draw_court(im, label)
        text = f"{path.stem} {label['how'] if label else 'NONE'}"
        cv2.rectangle(im, (0, 272), (len(text) * 8, 288), (0, 0, 0), -1)
        cv2.putText(im, text, (2, 284), 0, 0.42, (255, 255, 255) if label else (0, 0, 255), 1)
        tiles.append(im)
    while len(tiles) % columns:
        tiles.append(np.zeros_like(tiles[0]))
    rows = [np.hstack(tiles[i : i + columns]) for i in range(0, len(tiles), columns)]
    cv2.imwrite(str(out), np.vstack(rows), [cv2.IMWRITE_JPEG_QUALITY, 85])
