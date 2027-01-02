"""Tells the ball from a wristband, shoe or paddle beside it by its colour.

The ball model reads frames at 512 x 288, where a server's white wristband and the yellow ball in
their hand look much alike, and it is often surer of the wristband. In the footage itself the ball
is strongly yellow-green and those others are not. Here each heatmap peak gets a measure of that
colour, and the tracker raises or lowers the peak's confidence by it before it links a path.
"""

from __future__ import annotations

import io
import math
import zipfile
from collections.abc import Sequence
from pathlib import Path

import cv2
import numpy as np

from pb_tokei.frame_reader import FrameReader
from pb_tokei.vision_tasks.ball import BallPoint, SegmentBall

METHOD_VERSION = 1
"""Bump when the colours read, or how they weigh a peak, change, so that tracks rebuild."""

PATCH_RADIUS = 9 / 1920
"""How far around a peak its colour is read, in image widths: a ball's own radius near the camera,
so a peak on the ball's edge still sees it."""

STRONGEST_SHARE = 0.1
"""The share of the patch that is averaged, strongest first. A ball far away fills little of it."""

BALL_COLOUR = 24.0
"""The colour, `b* - a*` in CIELAB, that a ball and something else are equally likely to have. A
ball in flight is mostly above 40, white and grey are near 0, skin below 10, a green court near
30 and a blue one below 0."""

COLOUR_SCALE = 6.0
"""How much more colour multiplies a peak's odds of being the ball by e, before `COLOUR_WEIGHT`."""

MAX_COLOUR_STEPS = 4.0
"""Past this many scales from `BALL_COLOUR`, more or less colour changes nothing."""

COLOUR_WEIGHT = 0.75
"""How much of those odds count. Colour and confidence partly say the same thing. Chosen with the
two above on labels from eight tournaments, where values from 0.5 to 1 score much the same."""

SURE_CONFIDENCE = 0.8
"""From here on a peak is nearly always the ball."""

MIN_SURE_PEAKS = 10
"""Sure peaks needed before they can show that a Play Segment's ball isn't yellow-green."""

OTHER_COLOUR_SHARE = 0.75
"""The share of sure peaks that must lack the ball's colour to show that. Well over half, because
the model can be sure of a wristband too."""

type PeakColours = tuple[tuple[float, ...], ...]
"""One colour for each heatmap peak, by frame, in the order of `SegmentBall.candidates`."""


def _peak_colour(bgr: np.ndarray, peak: BallPoint) -> float:
    height, width = bgr.shape[:2]
    radius = max(2, round(PATCH_RADIUS * width))
    column = min(max(int(peak.x * width), 0), width - 1)
    row = min(max(int(peak.y * height), 0), height - 1)
    patch = bgr[
        max(0, row - radius) : row + radius + 1, max(0, column - radius) : column + radius + 1
    ]
    lab = cv2.cvtColor(patch.astype(np.float32) / 255, cv2.COLOR_BGR2LAB)
    colour = (lab[..., 2] - lab[..., 1]).ravel()
    strongest = max(1, int(len(colour) * STRONGEST_SHARE))
    return float(np.partition(colour, -strongest)[-strongest:].mean())


def read_peak_colours(video_path: Path, layer1: SegmentBall) -> PeakColours | None:
    """The colour of every peak in `layer1`, or None if the video can't be read there."""
    colours: list[tuple[float, ...]] = []
    with FrameReader(video_path) as reader:
        if not reader.is_open:
            return None
        reader.seek(layer1.start_frame)
        for peaks in layer1.candidates:
            if not reader.grab():
                return None
            if not peaks:
                colours.append(())
                continue
            bgr = reader.retrieve()
            if bgr is None:
                return None
            colours.append(tuple(_peak_colour(bgr, peak) for peak in peaks))
    return tuple(colours)


def weigh_by_colour(
    candidates: Sequence[Sequence[BallPoint]], colours: PeakColours
) -> list[tuple[BallPoint, ...]]:
    """`candidates` with each confidence moved towards what its colour says, surest first.

    Left as they are where nearly all the sure peaks lack that colour: this ball has another one,
    and would be thrown away.
    """
    sure = [
        colour
        for peaks, frame_colours in zip(candidates, colours, strict=True)
        for peak, colour in zip(peaks, frame_colours, strict=True)
        if peak.confidence >= SURE_CONFIDENCE
    ]
    if len(sure) >= MIN_SURE_PEAKS and float(np.quantile(sure, OTHER_COLOUR_SHARE)) < BALL_COLOUR:
        return [tuple(peaks) for peaks in candidates]
    return [
        tuple(
            sorted(
                (
                    BallPoint(peak.x, peak.y, _weighed(peak.confidence, colour))
                    for peak, colour in zip(peaks, frame_colours, strict=True)
                ),
                key=lambda peak: peak.confidence,
                reverse=True,
            )
        )
        for peaks, frame_colours in zip(candidates, colours, strict=True)
    ]


def _weighed(confidence: float, colour: float) -> float:
    sure = min(max(confidence, 1e-6), 1 - 1e-6)
    steps = (colour - BALL_COLOUR) / COLOUR_SCALE
    steps = min(max(steps, -MAX_COLOUR_STEPS), MAX_COLOUR_STEPS)
    return 1 / (1 + math.exp(-(math.log(sure / (1 - sure)) + COLOUR_WEIGHT * steps)))


def encode_peak_colours(colours: PeakColours) -> bytes:
    out = io.BytesIO()
    np.savez_compressed(
        out,
        counts=np.array([len(frame) for frame in colours], dtype=np.int32),
        colours=np.array([c for frame in colours for c in frame], dtype=np.float32),
    )
    return out.getvalue()


def decode_peak_colours(data: bytes, layer1: SegmentBall) -> PeakColours | None:
    """The saved colours, or None unless there is one for each peak in `layer1`."""
    try:
        with np.load(io.BytesIO(data), allow_pickle=False) as archive:
            counts, flat = archive["counts"], archive["colours"]
    except OSError, ValueError, KeyError, EOFError, zipfile.BadZipFile:
        return None
    if counts.tolist() != [len(peaks) for peaks in layer1.candidates]:
        return None
    if flat.shape != (int(counts.sum()),) or not np.isfinite(flat).all():
        return None
    frames = np.split(flat, np.cumsum(counts)[:-1])
    return tuple(tuple(float(c) for c in frame) for frame in frames)
