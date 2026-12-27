"""Fits the court to one frame: from the Landmark network's peaks, then onto the painted tape.

`fit_peaks` finds the homography that most of the network's Landmarks agree on, good to a few
pixels. `polish` then finds the tape of every court line at full resolution and refits the court
and its lens to it, last of all with a lens of two terms. A tape line runs unbroken, so the stripe
that covers the whole line wins over lettering or a logo's edge beside it. How much tape was found
on each line says whether to trust the fit: `Polished.backed`.

Pure: numbers in, a value out.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import cv2
import numpy as np
from scipy.optimize import least_squares

from pb_tokei.calibration import Lens
from pb_tokei.rally_log import Landmark

if TYPE_CHECKING:
    from pb_tokei.calibration import Matrix

COURT = np.array([[lm.court_point.x, lm.court_point.y] for lm in Landmark])
"""The Landmarks' court points, in feet, in `Landmark` order."""
COURT_LINES = ((0, 2), (3, 5), (6, 8), (9, 11), (0, 9), (2, 11), (1, 4), (7, 10))
"""Each painted line's two end Landmarks: four across the court, then four along it."""
_ACROSS = 4

REFERENCE_WIDTH = 1920
"""Pixel lengths are given for a frame this wide and scale with the frame's width."""

# Fitting peaks: those scoring less are ignored, and those further than this share of the frame's
# width from the court don't agree with it.
_MIN_SCORE = 0.15
_SURE_SCORE = 0.4
"""Five or more Landmarks score this on a court; on frames with no court they don't."""
_MIN_AGREEING = 5
_AGREE = 0.012

# Polishing: each pass looks this far to both sides of every line, sampled this many times.
_TAPE_FT = 2 / 12
_REACH_PX = (16.0, 16.0, 9.0, 6.0)
_WIDE_REACH_PX = 48.0
"""The second pass runs only for lines the first missed, and looks this far for them."""
_SAMPLES = 60
_STEP_PX = 0.5
_MIN_LINE_PX = 60.0
"""A line with less than this in shot says too little about the court."""
_MAX_TAPE_PX = 24.0
_CONTRAST = 9.0
"""How much brighter than both its sides tape must be, of 255."""
_ON_LINE_PX = 1.5
_ENOUGH_COVER = 0.45
_HIDDEN_COVER = 0.2
"""One line may be mostly hidden, by Players or glare. Only an inner line may be wholly hidden:
the lines around it fix where it is, but an outer line that isn't there means a wrong fit."""
_INNER_LINES = (1, 2, 6, 7)
_EDGE_PX = 12.0
"""A line this close to the frame's edge can't be told from it."""
_MAX_RESIDUAL_PX = 1.5
"""Every clean training and validation frame fits this well; blurred frames that place Landmarks
wrongly do not."""
# Fitting the whole lens: each pass looks this far for tape that strays this far from a straight run
# beside its line. Both terms of the lens are pulled towards none at this strength.
_LENS_PASSES = ((12.0, 5.0), (8.0, 3.0), (6.0, 2.0))
_LENS_PULL = 5.0
_CENTRE_PULL = 0.7
# The lens's centre is freed only where that brings the fit this much nearer the tape: elsewhere it
# makes Landmarks behind Players worse.
_CENTRE_GAIN = 0.9
_ANCHOR_PULL = 0.01


@dataclass(frozen=True)
class BroadcastLens(Lens):
    """A lens with a second radial term, `1 + k1 * r^2 + k2 * r^4`, about its own centre.

    A broadcast zoom bends lines in ways `k1` alone can't follow: its fit runs 3 to 7 pixels off
    the tape in places, and further near the frame's edges.
    """

    k2: float = 0.0
    centre: tuple[float, float] = (0.5, 0.5)
    """The normalised frame point the lens bends about."""

    def undistort(self, points: np.ndarray) -> np.ndarray:
        d = points - self.centre
        r2 = self.radius2(0.5 + d)
        return self.centre + d * (1.0 + self.k1 * r2 + self.k2 * r2 * r2)[:, None]

    def distort(self, points: np.ndarray) -> np.ndarray:
        d = points - self.centre
        r2, s = self.radius2(0.5 + d), np.ones(len(points))
        for _ in range(12):
            seen = r2 * s * s
            s = 1.0 / np.clip(1.0 + self.k1 * seen + self.k2 * seen * seen, 0.2, 5.0)
        return self.centre + d * s[:, None]


def project(court_to_image: Matrix, lens: Lens, court: np.ndarray) -> np.ndarray:
    """Normalised frame points of `(N, 2)` court points, NaN behind the camera."""
    q = np.column_stack([court, np.ones(len(court))]) @ court_to_image.T
    points = np.full((len(court), 2), np.nan)
    ahead = q[:, 2] > 1e-9
    points[ahead] = q[ahead, :2] / q[ahead, 2:]
    return lens.distort(points)


def _in_shot(points: np.ndarray, margin: float = 0.0) -> np.ndarray:
    return np.all(np.isfinite(points) & (points > -margin) & (points < 1 + margin), axis=1)


@dataclass(frozen=True, eq=False)
class PeakFit:
    """The court most of the network's Landmarks agree on, which may be named from either end."""

    court_to_image: Matrix
    """`court -> normalised image`; its `w` is positive in front of the camera."""
    confident: bool
    """Whether enough of those Landmarks scored well for a court to be there at all."""


def fit_peaks(peaks: np.ndarray, aspect: float) -> PeakFit | None:
    """The court from `(12, K, 3)` peaks of `heatmap_peaks`, or None when too few agree.

    `aspect` is the frame's width over its height.
    """
    which, rank = np.nonzero(peaks[..., 2] >= _MIN_SCORE)
    if len(np.unique(which)) < _MIN_AGREEING:
        return None
    court, size = COURT[which], np.array([1.0, 1.0 / aspect])
    seen = peaks[which, rank, :2] * size
    homogeneous = np.column_stack([court, np.ones(len(court))])
    cv2.setRNGSeed(0)
    h, _ = cv2.findHomography(court, seen, cv2.RANSAC, _AGREE, maxIters=5000, confidence=0.9999)
    good = np.zeros(len(court), dtype=bool)
    for _ in range(3):  # fit, drop the peaks that disagree, refit
        if h is None or not np.isfinite(h).all():
            return None
        q = homogeneous @ h.T
        with np.errstate(divide="ignore", invalid="ignore"):
            good = np.hypot(*(q[:, :2] / q[:, 2:] - seen).T) < _AGREE
        if len(np.unique(which[good])) < _MIN_AGREEING or len(set(np.sign(q[good, 2]))) != 1:
            return None
        h, _ = cv2.findHomography(court[good], seen[good], 0)
    if h is None or not np.isfinite(h).all():
        return None
    middle = court[good].mean(axis=0)
    h = np.diag([1.0, aspect, 1.0]) @ h * np.sign((h @ np.append(middle, 1.0))[2])
    # A camera above the court never sees it mirrored: x then y turn clockwise on the screen.
    at = project(h, Lens(0.0, aspect), middle + np.array([[0, 0], [0.5, 0], [0, 0.5]]))
    (ax, ay), (bx, by) = at[1] - at[0], at[2] - at[0]
    if not np.isfinite(at).all() or ax * by - ay * bx >= 0:
        return None
    sure = np.unique(which[good & (peaks[which, rank, 2] >= _SURE_SCORE)])
    return PeakFit(h / np.linalg.norm(h), confident=len(sure) >= _MIN_AGREEING)


@dataclass(frozen=True, eq=False)
class Polished:
    """A court refitted to its painted tape."""

    court_to_image: Matrix
    lens: Lens
    cover: np.ndarray
    """For each of `COURT_LINES`, the share of it in shot where tape was seen; NaN out of shot."""
    residual_px: float
    """How far the tape lies from the fit, root mean square, in pixels of a 1920-wide frame."""

    @property
    def backed(self) -> bool:
        """Whether the tape of every line in shot was found where the fit puts it."""
        outer = np.delete(self.cover, _INNER_LINES)
        return bool(
            np.count_nonzero(self.cover < _ENOUGH_COVER) <= 1
            and not np.any(outer < _HIDDEN_COVER)
            and self.residual_px <= _MAX_RESIDUAL_PX
        )


def polish(bgr: np.ndarray, court_to_image: Matrix, k1: float = 0.0) -> Polished | None:
    """The court refitted to the tape beside its lines, or None when too few lines have any."""
    height, width = bgr.shape[:2]
    size, px = np.array([width, height], dtype=np.float64), width / REFERENCE_WIDTH
    bright = _brightness(bgr)
    lens, h = Lens(k1, width / height), court_to_image / np.linalg.norm(court_to_image)
    cover = np.full(len(COURT_LINES), np.nan)
    residual = np.inf
    for i, base in enumerate(_REACH_PX):
        reach = np.full(len(COURT_LINES), base * px)
        if i == 1:
            missed = cover < _ENOUGH_COVER
            if not missed.any():
                continue
            reach[missed] = _WIDE_REACH_PX * px
        tapes = [_find_tape(bright, h, lens, n, reach[n]) for n in range(len(COURT_LINES))]
        cover = np.array([np.nan if t is None else t.cover for t in tapes])
        found = [t if t is not None and t.cover >= _ENOUGH_COVER else None for t in tapes]
        if any(sum(t is not None for t in part) < 2 for part in (found[:_ACROSS], found[_ACROSS:])):
            return None
        court = np.concatenate([t.court for t in found if t is not None])
        seen = np.concatenate([t.seen for t in found if t is not None])
        normal = np.concatenate([t.normal for t in found if t is not None])
        h, lens = _refit(h, lens, size, court, seen, normal, k1=k1)
        residual = _residual(h, lens, size, court, seen, normal)
    return _fit_lens(bright, Polished(h, lens, cover, residual))


def _fit_lens(bright: np.ndarray, fit: Polished) -> Polished:
    """The fit with a two-term lens, about its own centre where the tape insists on it."""
    centred = _follow_lens(bright, fit, free_centre=False)
    if centred is None:
        return fit
    best, before, after = centred
    if after >= before:
        best = fit
    freed = _follow_lens(bright, fit, free_centre=True)
    if freed is not None and freed[2] < _CENTRE_GAIN * best.residual_px:
        best = freed[0]
    return best


def _follow_lens(
    bright: np.ndarray, fit: Polished, *, free_centre: bool
) -> tuple[Polished, float, float] | None:
    """The fit followed along its tape with a two-term lens, and how far `fit` and it lie from that
    tape; None when a line's tape is lost on the way."""
    size = np.array([bright.shape[1], bright.shape[0]], dtype=np.float64)
    px = size[0] / REFERENCE_WIDTH
    h, lens = fit.court_to_image, BroadcastLens(fit.lens.k1, fit.lens.aspect)
    before = after = np.inf
    for reach, bend in _LENS_PASSES:
        tapes = [
            _find_tape(bright, h, lens, n, reach * px, bend=bend * px)
            for n, cover in enumerate(fit.cover)
            if cover >= _ENOUGH_COVER
        ]
        found = [t for t in tapes if t is not None and t.cover >= _ENOUGH_COVER]
        if len(found) < len(tapes):
            return None
        court = np.concatenate([t.court for t in found])
        seen = np.concatenate([t.seen for t in found])
        normal = np.concatenate([t.normal for t in found])
        h, lens = _refit_lens(h, lens, size, court, seen, normal, free_centre=free_centre)
        before = _residual(fit.court_to_image, fit.lens, size, court, seen, normal)
        after = _residual(h, lens, size, court, seen, normal)
    return Polished(h, lens, fit.cover, after), before, after


def _residual(
    h: Matrix,
    lens: Lens,
    size: np.ndarray,
    court: np.ndarray,
    seen: np.ndarray,
    normal: np.ndarray,
) -> float:
    """How far court points lie sideways of their tape, root mean square, per 1920 of width."""
    off = (
        np.sum((project(h, lens, court) * size - seen) * normal, axis=1) * REFERENCE_WIDTH / size[0]
    )
    return float(np.sqrt(np.mean(np.clip(off, -5, 5) ** 2)))


def _brightness(bgr: np.ndarray) -> np.ndarray:
    """The mean of the channels: a court bright in one of them is still darker than white."""
    return cv2.transform(bgr, np.full((1, 3), 1 / 3, dtype=np.float32)).astype(np.float32)


@dataclass(frozen=True, eq=False)
class _Tape:
    """Where one court line's tape was found: its court points, frame pixels and the line's
    normal at each, and the share of the line in shot that had tape."""

    court: np.ndarray
    seen: np.ndarray
    normal: np.ndarray
    cover: float


def _find_tape(
    bright: np.ndarray, h: Matrix, lens: Lens, line: int, reach: float, bend: float = 0.0
) -> _Tape | None:
    """Looks up to `reach` pixels sideways of a court line for its tape; None if out of shot.

    The tape may stray `bend` pixels from a straight run beside the line, besides its own width.
    """
    height, width = bright.shape
    size, px = np.array([width, height], dtype=np.float64), width / REFERENCE_WIDTH
    start, end = (COURT[i] for i in COURT_LINES[line])
    share = np.linspace(0, 1, 400)[:, None]
    court = start * (1 - share) + end * share
    at = project(h, lens, court) * size
    edge = _EDGE_PX * px
    inside = np.all(np.isfinite(at) & (at > edge) & (at < size - edge), axis=1)
    if np.count_nonzero(inside) < 8:
        return None
    court, at = court[inside], at[inside]
    along = np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(at, axis=0).T))])
    if along[-1] < _MIN_LINE_PX * px:
        return None
    # Even steps in the picture: on the court they would crowd into its far half.
    even = np.interp(np.linspace(0.01, 0.99, _SAMPLES) * along[-1], along, np.arange(len(at)))
    pick = np.unique(np.round(even).astype(np.intp))
    court, at, along = court[pick], at[pick], along[pick]
    ahead = np.gradient(at, axis=0)
    if len(at) < 8 or not np.hypot(*ahead.T).all():
        return None  # seen end on
    normal = np.column_stack([-ahead[:, 1], ahead[:, 0]]) / np.hypot(*ahead.T)[:, None]
    dx, dy = (end - start) / np.hypot(*(end - start))
    side = project(h, lens, court + np.array([-dy, dx]) * _TAPE_FT) * size
    tape = np.nan_to_num(np.abs(np.sum((side - at) * normal, axis=1)), nan=_MAX_TAPE_PX)
    tape = tape.clip(1.5, _MAX_TAPE_PX)

    offsets = np.arange(-reach, reach + _STEP_PX / 2, _STEP_PX)
    response = _stripe_response(bright, at, normal, tape, offsets)
    middle = _unbroken_stripe(response, along / along[-1] * 2 - 1, reach, offsets)
    stray = max(_ON_LINE_PX, 0.15 * float(np.median(tape)), bend)
    on_line = np.abs(offsets - middle[:, None]) <= stray
    best = np.where(on_line, response, -np.inf)
    peak = best.max(axis=1)
    seen = peak >= _CONTRAST
    # The tape's centre is that of every offset that responds nearly as well as the best one.
    near = np.abs(offsets - offsets[best.argmax(axis=1)][:, None]) <= 3
    weight = np.where(near, np.clip(response - 0.7 * peak[:, None], 0, None), 0)
    centre = (weight * offsets).sum(axis=1) / np.maximum(weight.sum(axis=1), 1e-9)
    points = at + normal * centre[:, None]
    return _Tape(court[seen], points[seen], normal[seen], float(seen.mean()))


def _stripe_response(
    bright: np.ndarray, at: np.ndarray, normal: np.ndarray, tape: np.ndarray, offsets: np.ndarray
) -> np.ndarray:
    """How much brighter a stripe `tape` pixels wide at each offset is than its brighter side."""
    far = -float(offsets[0]) + _MAX_TAPE_PX * 1.6
    across = np.arange(-far, far + _STEP_PX / 2, _STEP_PX)
    where = (at[:, None] + normal[:, None] * across[None, :, None]).astype(np.float32)
    profile = cv2.remap(
        bright, where[..., 0], where[..., 1], cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE
    )
    total = np.cumsum(np.pad(profile, ((0, 0), (1, 0))), axis=1)
    rows = np.arange(len(profile))[:, None]

    def mean(low: np.ndarray, high: np.ndarray) -> np.ndarray:
        i = np.clip(np.round((low + far) / _STEP_PX).astype(np.intp), 0, len(across) - 1)
        j = np.clip(np.round((high + far) / _STEP_PX).astype(np.intp) + 1, i + 1, len(across))
        return (total[rows, j] - total[rows, i]) / (j - i)

    half = tape[:, None] / 2
    gap, side = np.maximum(half * 1.25, half + 1), np.maximum(half * 0.8, 1.0)
    left = mean(offsets - gap - side, offsets - gap)
    right = mean(offsets + gap, offsets + gap + side)
    return mean(offsets - half * 0.7, offsets + half * 0.7) - np.maximum(left, right)


def _unbroken_stripe(
    response: np.ndarray, along: np.ndarray, reach: float, offsets: np.ndarray
) -> np.ndarray:
    """Each sample's offset on the straight stripe that responds best along the whole line.

    `along` runs from -1 to 1. A response counts up to a cap, so a stripe that is there all along
    beats a brighter one with gaps. Of two alike, the nearer wins.
    """
    votes = cv2.GaussianBlur(np.clip(response, 0, 40).astype(np.float32), (5, 1), 1.0).clip(0, 25)
    ends = np.arange(-reach, reach + 0.1, 1.0 if reach <= 20 else 2.0)
    first, last = (e.ravel() for e in np.meshgrid(ends, ends, indexing="ij"))
    stripes = (first + last)[:, None] / 2 + (last - first)[:, None] / 2 * along
    index = np.round((stripes - offsets[0]) / _STEP_PX).astype(np.intp).clip(0, len(offsets) - 1)
    score = votes[np.arange(len(along)), index].mean(axis=1)
    score -= 0.05 * np.maximum(np.abs(first), np.abs(last))
    return stripes[int(score.argmax())]


def _refit(
    h: Matrix,
    lens: Lens,
    size: np.ndarray,
    court: np.ndarray,
    seen: np.ndarray,
    normal: np.ndarray,
    *,
    k1: float,
) -> tuple[Matrix, Lens]:
    """The court and lens that bring each court point onto its tape, sideways of its line.

    A weak pull towards the present fit, and towards `k1`, holds what the lines in shot leave
    loose, such as a baseline's place when only the kitchen is seen.
    """
    aspect = float(size[0] / size[1])
    px = size[0] / REFERENCE_WIDTH
    points = np.column_stack([court, np.ones(len(court))])
    now = project(h, lens, COURT)
    held = _in_shot(now, margin=0.2)
    anchors = np.column_stack([COURT[held], np.ones(np.count_nonzero(held))])

    def change(p: np.ndarray) -> Matrix:
        return (np.eye(3) + np.append(p[:8], 0.0).reshape(3, 3)) @ h

    def seen_at(p: np.ndarray, q: np.ndarray) -> np.ndarray:
        q = q @ change(p).T
        return Lens(float(p[8]), aspect).distort(q[:, :2] / q[:, 2:])

    def error(p: np.ndarray) -> np.ndarray:
        off = np.sum((seen_at(p, points) * size - seen) * normal, axis=1) / px
        pull = (seen_at(p, anchors) - now[held]) * size * 0.03 / px
        return np.concatenate([off, pull.ravel(), [(p[8] - k1) * 20]])

    start = np.append(np.zeros(8), lens.k1)
    p = least_squares(error, start, loss="soft_l1", x_scale="jac", max_nfev=60).x
    refitted = change(p)
    return refitted / np.linalg.norm(refitted), Lens(float(p[8]), aspect)


def _refit_lens(
    h: Matrix,
    lens: BroadcastLens,
    size: np.ndarray,
    court: np.ndarray,
    seen: np.ndarray,
    normal: np.ndarray,
    *,
    free_centre: bool,
) -> tuple[Matrix, BroadcastLens]:
    """As `_refit`, with both terms of the lens free, and its centre if asked."""
    px = size[0] / REFERENCE_WIDTH
    points = np.column_stack([court, np.ones(len(court))])
    now = project(h, lens, COURT)
    held = _in_shot(now, margin=0.2)
    anchors = np.column_stack([COURT[held], np.ones(np.count_nonzero(held))])

    def change(p: np.ndarray) -> Matrix:
        return (np.eye(3) + np.append(p[:8], 0.0).reshape(3, 3)) @ h

    def bent(p: np.ndarray) -> BroadcastLens:
        centre = (0.5 + float(p[10]), 0.5 + float(p[11])) if free_centre else (0.5, 0.5)
        return BroadcastLens(float(p[8]), lens.aspect, float(p[9]), centre)

    def seen_at(p: np.ndarray, q: np.ndarray) -> np.ndarray:
        q = q @ change(p).T
        return bent(p).distort(q[:, :2] / q[:, 2:])

    def error(p: np.ndarray) -> np.ndarray:
        off = np.sum((seen_at(p, points) * size - seen) * normal, axis=1) / px
        pull = (seen_at(p, anchors) - now[held]) * size * _ANCHOR_PULL / px
        return np.concatenate([off, pull.ravel(), p[8:] * pulls[: len(p) - 8]])

    pulls = np.array([_LENS_PULL, _LENS_PULL, _CENTRE_PULL, _CENTRE_PULL])
    start = np.append(np.zeros(8), [lens.k1, lens.k2])
    if free_centre:
        start = np.append(start, np.array(lens.centre) - 0.5)
    p = least_squares(error, start, loss="soft_l1", x_scale="jac", max_nfev=60).x
    refitted = change(p)
    return refitted / np.linalg.norm(refitted), bent(p)
