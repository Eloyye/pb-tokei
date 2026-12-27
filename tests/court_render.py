"""A synthetic broadcast renderer: court frames seen through pinhole `Camera`s, for tests.

The court is painted on a textured top-down canvas, optionally with distractors, and warped into
each camera's frame, optionally through a distorting lens.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from pathlib import Path

import cv2
import numpy as np
from test_calibration import Camera

from pb_tokei.calibration import fit_landmarks
from pb_tokei.rally_log import ImagePoint, Landmark

SYN_W, SYN_H = 640, 360

_COURT_LINE_SEGMENTS = [
    ((-10.0, -22.0), (10.0, -22.0)),
    ((-10.0, -7.0), (10.0, -7.0)),
    ((-10.0, 7.0), (10.0, 7.0)),
    ((-10.0, 22.0), (10.0, 22.0)),
    ((-10.0, -22.0), (-10.0, 22.0)),
    ((10.0, -22.0), (10.0, 22.0)),
    ((0.0, -22.0), (0.0, -7.0)),
    ((0.0, 7.0), (0.0, 22.0)),
]


def make_court_world_canvas(
    *, kitchen_logo: bool = False, lookalikes: bool = False
) -> tuple[np.ndarray, np.ndarray]:
    """Renders a top-down pickleball court + textured surround canvas and court->canvas matrix.

    With `kitchen_logo`, a white sponsor logo is painted in the far kitchen: lettering, and a
    straight white edge running 1 ft short of the far kitchen line, parallel to it. With
    `lookalikes`, white lines run across the court where the Main View sees the net tape (1.5 ft
    short of the far kitchen line) and the foot of the back wall (3 ft behind the far baseline).
    """
    # Canvas covers x in [-26, 26], y in [-38, 38] at 18 px/ft.
    ppm = 18.0
    cw, ch = int(52 * ppm), int(76 * ppm)
    rng = np.random.default_rng(42)

    # Textured arena floor/crowd surround so ORB has abundant static features.
    canvas = np.full((ch, cw, 3), (175, 95, 35), dtype=np.uint8)
    for _ in range(900):
        x = int(rng.integers(0, cw))
        y = int(rng.integers(0, ch))
        r = int(rng.integers(3, 14))
        col = tuple(int(c) for c in rng.integers(40, 220, size=3))
        cv2.circle(canvas, (x, y), r, col, -1)

    court_to_canvas = np.array(
        [[ppm, 0.0, cw / 2.0], [0.0, ppm, ch / 2.0], [0.0, 0.0, 1.0]], dtype=np.float64
    )

    def to_px(x: float, y: float) -> tuple[int, int]:
        return int(round(x * ppm + cw / 2.0)), int(round(y * ppm + ch / 2.0))

    # Paint clean blue court surface & apron over the court area.
    cv2.rectangle(canvas, to_px(-15, -27), to_px(15, 27), (180, 95, 30), -1)
    cv2.rectangle(canvas, to_px(-10, -22), to_px(10, 22), (195, 105, 35), -1)

    # Paint crisp white court lines (~3 px wide in world canvas).
    for (x1, y1), (x2, y2) in _COURT_LINE_SEGMENTS:
        cv2.line(canvas, to_px(x1, y1), to_px(x2, y2), (245, 245, 245), 4, cv2.LINE_AA)

    if lookalikes:
        for y in (5.5, 25.0):
            cv2.line(canvas, to_px(-12, y), to_px(12, y), (245, 245, 245), 4, cv2.LINE_AA)

    if kitchen_logo:
        cv2.rectangle(canvas, to_px(-7.0, 5.6), to_px(7.0, 6.0), (245, 245, 245), -1)
        for x in np.arange(-6.5, 6.6, 1.3):
            cv2.rectangle(canvas, to_px(x, 3.2), to_px(x + 0.5, 5.6), (245, 245, 245), -1)

    return canvas, court_to_canvas


def lens_distort_frame(frame: np.ndarray, k1: float) -> np.ndarray:
    """Bends a frame through one-coefficient radial distortion about its centre.

    An undistorted point lies at `c + (p - c) * (1 + k1 * r^2)` for frame point `p`, where `r`
    is `|p - c|` over the half-diagonal: barrel distortion for positive `k1`.
    """
    h, w = frame.shape[:2]
    cx, cy, rn = w / 2.0, h / 2.0, math.hypot(w, h) / 2.0
    ys, xs = np.mgrid[0:h, 0:w].astype(np.float32)
    scale = 1.0 + k1 * ((xs - cx) ** 2 + (ys - cy) ** 2) / (rn * rn)
    return cv2.remap(
        frame,
        (cx + (xs - cx) * scale).astype(np.float32),
        (cy + (ys - cy) * scale).astype(np.float32),
        cv2.INTER_LINEAR,
        borderValue=(30, 30, 30),
    )


def lens_image(camera: Camera, x: float, y: float, k1: float) -> ImagePoint:
    """Where a court point appears in a `lens_distort_frame` frame of `camera`'s view."""
    undistorted = camera.image(x, y)
    cx, cy, rn = SYN_W / 2.0, SYN_H / 2.0, math.hypot(SYN_W, SYN_H) / 2.0
    dx, dy = undistorted.x * SYN_W - cx, undistorted.y * SYN_H - cy
    ru2 = (dx * dx + dy * dy) / (rn * rn)
    s = 1.0
    for _ in range(50):
        s = 1.0 / (1.0 + k1 * ru2 * s * s)
    return ImagePoint((cx + dx * s) / SYN_W, (cy + dy * s) / SYN_H)


def render_camera_frame(
    canvas: np.ndarray,
    court_to_canvas: np.ndarray,
    camera: Camera,
    *,
    with_scorebug: bool = True,
    size: tuple[int, int] = (SYN_W, SYN_H),
) -> tuple[np.ndarray, np.ndarray]:
    """Warps the world canvas through a pinhole `Camera` and overlays a static scorebug.

    Returns the `size` (width, height) frame and the exact court -> pixel homography.
    """
    clicks = camera.clicks()
    base = fit_landmarks(clicks)
    assert base is not None
    width, height = size
    scale = np.array([[width, 0.0, 0.0], [0.0, height, 0.0], [0.0, 0.0, 1.0]], dtype=np.float64)
    h_court_to_px = scale @ base.court_to_image
    h_canvas_to_px = h_court_to_px @ np.linalg.inv(court_to_canvas)
    frame = cv2.warpPerspective(
        canvas, h_canvas_to_px, size, flags=cv2.INTER_LINEAR, borderValue=(30, 30, 30)
    )
    if with_scorebug:
        # Static top-left broadcast scorebug that stays fixed even as the camera pans/zooms.
        cv2.rectangle(frame, (8, 8), (150, 72), (20, 20, 20), -1)
        cv2.rectangle(frame, (8, 8), (150, 72), (235, 235, 235), 2)
        cv2.putText(frame, "PBTV 1-0", (18, 46), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (250, 250, 250), 2)
    return frame, h_court_to_px


def write_synthetic_video(
    path: Path,
    cameras: Sequence[Camera | None],
    *,
    kitchen_logo: bool = False,
    lookalikes: bool = False,
    lens_k1: float = 0.0,
) -> None:
    """Writes an MP4 where each entry is a `Camera` frame or `None` (a hard-cut replay frame).

    `kitchen_logo` and `lookalikes` paint distractors (`make_court_world_canvas`);
    `lens_k1` bends camera frames through radial lens distortion (`lens_distort_frame`).
    """
    canvas, court_to_canvas = make_court_world_canvas(
        kitchen_logo=kitchen_logo, lookalikes=lookalikes
    )
    fourcc = cv2.VideoWriter.fourcc(*"mp4v")
    writer = cv2.VideoWriter(str(path), fourcc, 60.0, (SYN_W, SYN_H))
    assert writer.isOpened(), "Failed to open OpenCV VideoWriter"
    rng = np.random.default_rng(7)
    # Build a distinct close-up/replay image with the same static scorebug (no court lines!).
    cut_frame = np.full((SYN_H, SYN_W, 3), (45, 55, 65), dtype=np.uint8)
    for _ in range(200):
        cv2.circle(
            cut_frame,
            (int(rng.integers(0, SYN_W)), int(rng.integers(0, SYN_H))),
            int(rng.integers(10, 40)),
            tuple(int(c) for c in rng.integers(60, 180, size=3)),
            -1,
        )
    cv2.rectangle(cut_frame, (8, 8), (150, 72), (20, 20, 20), -1)
    cv2.rectangle(cut_frame, (8, 8), (150, 72), (235, 235, 235), 2)
    cv2.putText(cut_frame, "PBTV 1-0", (18, 46), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (250, 250, 250), 2)

    try:
        for cam in cameras:
            if cam is None:
                writer.write(cut_frame)
            else:
                img, _ = render_camera_frame(canvas, court_to_canvas, cam)
                writer.write(lens_distort_frame(img, lens_k1) if lens_k1 else img)
    finally:
        writer.release()


def court_peaks(
    camera: Camera, *, k1: float = 0.0, score: float = 0.9, off_px: float = 3.0
) -> np.ndarray:
    """What the Landmark network gives for a `camera` frame: each Landmark in shot, `off_px` pixels
    of a 1920-wide frame off, and stray low peaks for the rest."""
    rng = np.random.default_rng(3)
    peaks = np.dstack([rng.uniform(0, 1, (12, 3, 2)), np.full((12, 3), 0.02)])
    for i, landmark in enumerate(Landmark):
        court = landmark.court_point
        if camera.in_frame(court.x, court.y):
            at, turn = lens_image(camera, court.x, court.y, k1), rng.uniform(0, 2 * math.pi)
            peaks[i, 0] = (
                at.x + off_px * math.cos(turn) / 1920,
                at.y + off_px * math.sin(turn) / 1080,
                score,
            )
    return peaks


def no_peaks() -> np.ndarray:
    """What the Landmark network gives for a frame with no court: weak peaks anywhere."""
    rng = np.random.default_rng(4)
    return np.dstack([rng.uniform(0, 1, (12, 3, 2)), rng.uniform(0, 0.3, (12, 3))])


def panning_camera(t: float) -> Camera:
    """A fixed-position broadcast camera panning and zooming over t in [-1, 1]."""
    return Camera(
        position=(-22.0, -4.0, 11.0),
        target=(1.5 + 3.0 * t, 0.0 + 4.5 * t, 0.0),
        fov=64.0 + 10.0 * t,
    )
