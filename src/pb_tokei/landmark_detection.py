"""Landmark detection: places a Camera View's Landmarks on one frame from its painted lines.

Part of Tracking (ADR 0001): Event Processing never reads this. Calibrating a Camera View means
clicking up to 12 Landmarks, and most of them sit where painted court lines cross, which Camera
Motion already finds (ADR 0010). Detection finds the court on one frame with no starting guess and
places each Landmark it can see, for the operator to adjust (ADR 0031):

1. **Search.** White ridges are traced into straight lines. Two court lines of one family (across
   the court or along it) meet beyond both their painted stretches, at a vanishing point, so only
   such pairs are tried as a family. Every homography putting two court lines across and two
   along on two such pairs is scored by the white ridge it explains on all eight court lines, less
   the court line it puts on bare court, so a logo edge can pass for one line but not the court.
2. **Refine.** The best candidates go through Camera Motion's joint line registration, and the
   winner's lens is estimated (`_anchor_to_court_lines`, ADR 0010 and 0011). A broadcast shows the
   court large, so a fit covering under a tenth of the frame (a scorebug's border) is no court.
3. **Orient.** The court looks the same turned 180°, and a camera never mirrors it, so the fit and
   its turn are the only candidates. Clicks on the frame decide, then an earlier Calibration of
   the view; else the Main View has the near baseline lower in the image and the Sideline View
   camera stands on the left sideline.
4. **Place.** Each Landmark is where straight lines fitted to its own two court lines' ridges near
   it cross, not where the court fit puts it, so a Calibration's leave-one-out errors still
   measure each Landmark against the others. A Landmark whose lines aren't seen near it is out of
   shot when the fit puts it outside the frame, and expected there otherwise.

Pure: pixels in, a value out.
"""

from __future__ import annotations

import itertools
import math
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING, NamedTuple

import cv2
import numpy as np

from pb_tokei.calibration import MIN_LANDMARKS, Lens, fit_landmarks
from pb_tokei.camera_motion import (
    _ANCHOR_SEARCH_PX,
    _COURT_LINES,
    _KEY_COORD,
    _N_LINE_KEYS,
    _RIDGE_THRESHOLD,
    _anchor_to_court_lines,
    _homography_from_lines,
    _Lens,
    _lines_ok,
    _normal_ridges,
    _normalise_h,
    _register_to_court_lines,
    _resize_work,
    _subpixel_offsets,
    _white_score,
    _work_grid,
)
from pb_tokei.rally_log import CameraView, ImagePoint, Landmark

if TYPE_CHECKING:
    from pb_tokei.calibration import Matrix


@dataclass(frozen=True)
class LandmarkDetection:
    """Where each of the 12 Landmarks is on one frame, as normalised image points.

    Every Landmark is in exactly one of the three. `placed` ones were found on their painted
    lines. `out_of_shot` ones lie outside the frame. `expected` ones lie inside it but their lines
    aren't seen there (a Player standing on them, say): the point is where the court fit puts
    them, for the operator to click.
    """

    placed: Mapping[Landmark, ImagePoint]
    out_of_shot: frozenset[Landmark]
    expected: Mapping[Landmark, ImagePoint]


# Search, in work pixels: segments shorter than this fraction of the frame width are ignored, and
# the longest lines are tried. Two lines are tried as one family when they meet this fraction of
# the frame width beyond both; a candidate that puts two Landmarks closer than this fraction is a
# court squeezed onto too few ridges. A court line within this many pixels of a ridge is on it.
_MIN_SEGMENT_FRACTION = 0.04
_MAX_SEARCH_LINES = 14
_VANISHING_MARGIN = 0.05
_MIN_LANDMARK_SPACING = 0.03
_SUPPORT_TOLERANCE_PX = 3.0
# Scoring: court line put on bare court costs this share of its pixels, a sample stands for at
# most this fraction of the frame width, and the full score counts each this-many-pixel square of
# ridge once. The best `_FINE_CANDIDATES` by the coarse score are scored in full, and the best
# `_REFINED_CANDIDATES` of those are registered to the lines.
_MISS_COST = 0.25
_MAX_STEP_FRACTION = 0.1
_DEDUPE_CELL_PX = 4
_FINE_CANDIDATES = 128
_REFINED_CANDIDATES = 3

# Pixel lengths are given for a frame this wide and scale with the frame's width.
_REFERENCE_WIDTH = 960

# Placing, in frame pixels per `_REFERENCE_WIDTH` of frame width: each court line is sampled from
# `_PLACE_GAP_PX` to `_PLACE_REACH_PX` from the Landmark (skipping the blob where the lines cross),
# searched this far either side of where the fit puts it, and fitted to at least
# `_PLACE_MIN_SAMPLES` points within `_PLACE_INLIER_PX` of a straight line.
_PLACE_GAP_PX = 6.0
_PLACE_REACH_PX = 60.0
_PLACE_SEARCH_PX = 3.0
_PLACE_SAMPLES = 24
_PLACE_MIN_SAMPLES = 6
_PLACE_INLIER_PX = 1.0
# A broadcast shows the court large: a fit covering less of the frame than this found a small
# rectangle such as the scorebug's border.
_MIN_COURT_COVER = 0.1
# A Landmark the fit puts within this fraction of the frame of its edge is out of shot unless its
# lines are seen there.
_EDGE_MARGIN = 0.01

_ROTATE_180 = np.diag([-1.0, -1.0, 1.0])
_LANDMARK_COURT = np.array([[lm.court_point.x, lm.court_point.y, 1.0] for lm in Landmark])


def detect_landmarks(
    bgr: np.ndarray,
    *,
    view: CameraView,
    hints: Mapping[Landmark, ImagePoint],
    prior: Mapping[Landmark, ImagePoint] | None,
) -> LandmarkDetection | None:
    """Finds the court on a BGR frame and places every Landmark in shot, or None if no court.

    `hints` are Landmarks the operator clicked on this frame: four or more also seed the search,
    and any decide which way round the court is. `prior` are Landmarks of an earlier Calibration of
    the same Camera View, which decide it when there are no hints.
    """
    height, width = bgr.shape[:2]
    grid = _work_grid(width, height)
    if grid is None:
        return None
    score = _white_score(_resize_work(bgr, grid.sw, grid.sh))
    flank = _flank(grid.sw)
    ridge = _ridge_mask(score, flank)
    support = _support_map(ridge)

    seeds: list[Matrix] = []
    hinted = fit_landmarks(hints) if len(hints) >= MIN_LANDMARKS else None
    if hinted is not None:
        seeds.append(grid.s_norm_to_w @ hinted.court_to_image)
    seeds.extend(_search_court(ridge, support, flank))
    registered = _register(score, support, seeds[:_REFINED_CANDIDATES], flank)
    if registered is None:
        return None
    court_to_px, lens = registered
    court_to_image = _normalise_h(grid.s_w_to_norm @ court_to_px)
    if _court_cover(court_to_image) < _MIN_COURT_COVER:
        return None
    court_to_image = _orient(court_to_image, lens, view=view, hints=hints, prior=prior)
    return _place(_white_score(bgr), court_to_image, lens)


def _flank(width: int) -> int:
    """How far either side of a painted line its ridge is looked for, in a frame `width` px wide."""
    return max(3, round(5 * width / _REFERENCE_WIDTH))


def _court_cover(court_to_image: Matrix) -> float:
    """The share of the frame the court's outline covers, ignoring the lens."""
    u, v = np.meshgrid((np.arange(32) + 0.5) / 32, (np.arange(18) + 0.5) / 18)
    court = np.linalg.inv(court_to_image) @ np.stack([u.ravel(), v.ravel(), np.ones(u.size)])
    w = court[2]
    with np.errstate(divide="ignore", invalid="ignore"):
        on = (np.abs(court[0] / w) <= 10.0) & (np.abs(court[1] / w) <= 22.0)
    # Points above the horizon map behind the camera (w <= 0).
    return float(np.mean((w > 0) & on))


def _register(
    score: np.ndarray, support: np.ndarray, seeds: Sequence[Matrix], flank: int
) -> tuple[Matrix, Lens] | None:
    """The seed that registers to the painted lines explaining most ridge, with its lens.

    Returns `court -> undistorted work px` and the lens, or None when no seed verifies.
    """
    sh, sw = score.shape
    radius = max(
        10, round(16 * sw / _REFERENCE_WIDTH), round(_ANCHOR_SEARCH_PX * sw / _REFERENCE_WIDTH)
    )
    registered = []
    for seed in seeds:
        reg = _register_to_court_lines(
            score, seed, search_radius=radius, flank=flank, valid_mask=None, lens=_Lens.none(sw, sh)
        )
        if reg is not None and _lines_ok(reg.stats):
            registered.append(reg.h_court_to_px)
    if not registered:
        return None
    scores = _ridge_score(np.array(registered), support, _SCORE_COURT_POINTS, _DEDUPE_CELL_PX)
    for i in np.argsort(-scores):
        anchored = _anchor_to_court_lines(
            score, registered[i], search_radius=radius, flank=flank, valid_mask=None
        )
        if anchored is not None:
            court_to_px, _error_ft, lens = anchored
            return court_to_px, lens.lens
    return None


# --- Search ---------------------------------------------------------------------------------


def _ridge_mask(score: np.ndarray, flank: int) -> np.ndarray:
    """Pixels on a thin white ridge: brighter than the background by `_RIDGE_THRESHOLD`.

    A white top-hat keeps lines narrower than `2 * flank + 1` pixels and drops wider white areas
    (a logo's fill, a Player's shirt).
    """
    kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (2 * flank + 1, 2 * flank + 1))
    return cv2.morphologyEx(score, cv2.MORPH_TOPHAT, kernel) >= _RIDGE_THRESHOLD


def _support_map(ridge: np.ndarray) -> np.ndarray:
    """How close each pixel is to a ridge: 1 on it, falling to 0 `_SUPPORT_TOLERANCE_PX` off."""
    distance = cv2.distanceTransform((~ridge).astype(np.uint8), cv2.DIST_L2, 3)
    return np.clip(1.0 - distance / _SUPPORT_TOLERANCE_PX, 0.0, 1.0).astype(np.float32)


def _search_court(ridge: np.ndarray, support: np.ndarray, flank: int) -> list[Matrix]:
    """Candidate `court -> work px` homographies, best first, from the straight lines in shot."""
    sw = ridge.shape[1]
    min_len = _MIN_SEGMENT_FRACTION * sw
    segments = cv2.HoughLinesP(
        ridge.astype(np.uint8) * 255,
        1,
        math.pi / 360,
        threshold=round(min_len),
        minLineLength=min_len,
        maxLineGap=4,
    )
    if segments is None:
        return []
    lines = _merge_segments(segments.reshape(-1, 4).astype(np.float64), tolerance=2 * flank + 1)
    hs = _candidates(lines, margin=_VANISHING_MARGIN * sw, min_spacing=_MIN_LANDMARK_SPACING * sw)
    if len(hs) == 0:
        return []
    # A coarse score shortlists; the full one, sampled densely enough to count each ridge once,
    # ranks the shortlist.
    hs = hs[np.argsort(-_ridge_score(hs, support, _COARSE_COURT_POINTS))[:_FINE_CANDIDATES]]
    scores = _ridge_score(hs, support, _SCORE_COURT_POINTS, _DEDUPE_CELL_PX)
    ranked: list[Matrix] = []
    for i in np.argsort(-scores):
        if scores[i] <= 0 or len(ranked) == _REFINED_CANDIDATES:
            break
        if not any(_same_court(hs[i], h) for h in ranked):
            ranked.append(hs[i])
    return ranked


class _ImageLine(NamedTuple):
    """A straight line of white ridge in the frame.

    `eq` is `(a, b, c)` with a unit normal, `length` the pixels of ridge on it, and `extent` where
    that ridge starts and ends along the line's direction `(-b, a)`.
    """

    eq: np.ndarray
    length: float
    extent: tuple[float, float]


def _merge_segments(segments: np.ndarray, *, tolerance: float) -> list[_ImageLine]:
    """Merges segments lying on one straight line, longest line first.

    A thick line gives several segments side by side, and a line broken by a Player several end to
    end. Each line is fitted to its segments' endpoints, weighted by length.
    """
    p, q = segments[:, :2], segments[:, 2:]
    lengths = np.hypot(*(q - p).T)
    clusters: list[list[int]] = []
    eqs: list[np.ndarray] = []
    for i in np.argsort(-lengths):
        for c, eq in enumerate(eqs):
            if np.all(np.abs(np.array([p[i], q[i]]) @ eq[:2] + eq[2]) <= tolerance):
                clusters[c].append(int(i))
                eqs[c] = _fit_segments(p[clusters[c]], q[clusters[c]], lengths[clusters[c]])
                break
        else:
            clusters.append([int(i)])
            eqs.append(_fit_segments(p[[i]], q[[i]], lengths[[i]]))
    merged = []
    for members, eq in zip(clusters, eqs, strict=True):
        direction = np.array([-eq[1], eq[0]])
        spans = sorted(sorted((float(p[i] @ direction), float(q[i] @ direction))) for i in members)
        covered, end = 0.0, -math.inf
        for lo, hi in spans:
            covered += max(0.0, hi - max(lo, end))
            end = max(end, hi)
        merged.append(_ImageLine(eq, covered, (spans[0][0], end)))
    merged.sort(key=lambda line: -line.length)
    return merged


def _fit_segments(p: np.ndarray, q: np.ndarray, weights: np.ndarray) -> np.ndarray:
    pts = np.vstack([p, q])
    w = np.concatenate([weights, weights])
    centre = (pts * w[:, None]).sum(axis=0) / w.sum()
    _, _, vt = np.linalg.svd((pts - centre) * np.sqrt(w)[:, None])
    normal = vt[1]
    return np.array([normal[0], normal[1], -float(normal @ centre)])


def _candidates(lines: list[_ImageLine], *, margin: float, min_spacing: float) -> np.ndarray:
    """Every `court -> px` homography taking two court lines of each family to these lines.

    Two court lines of one family meet at a vanishing point beyond both painted stretches (at
    infinity when they look parallel), while lines of different families meet on them, at a
    Landmark; so only pairs meeting at least `margin` pixels beyond both are tried as a family.
    Mirror images are dropped (a camera never mirrors the court), as are homographies that put a
    Landmark behind the camera or within `min_spacing` pixels of another.
    """
    lines = lines[:_MAX_SEARCH_LINES]
    pairs = []
    for (i, li), (j, lj) in itertools.combinations(enumerate(lines), 2):
        meet = np.cross(li.eq, lj.eq)
        if abs(meet[2]) < 1e-12 or all(
            _beyond(line, meet[:2] / meet[2], margin) for line in (li, lj)
        ):
            pairs.append((i, j))
    bases: list[Matrix] = []
    for (i, j), (k, m) in itertools.combinations(pairs, 2):
        if {i, j} & {k, m}:
            continue
        h = _homography_from_lines(
            (0, lines[i].eq), (1, lines[j].eq), (4, lines[k].eq), (5, lines[m].eq)
        )
        if h is not None:
            bases.append(h)
    if not bases:
        return np.zeros((0, 3, 3))
    hs = (np.array(bases)[:, None] @ _RELABEL[None]).reshape(-1, 3, 3)
    # Scale each so `w` is positive at the Landmarks, where it is then the camera's depth.
    w = (hs @ _LANDMARK_COURT.T)[:, 2]
    sign = np.where(w[:, 0] < 0, -1.0, 1.0)
    hs = hs * sign[:, None, None]
    hs = hs[np.all(w * sign[:, None] > 1e-9, axis=1) & (_handedness(hs) > 0)]
    proj = hs @ _LANDMARK_COURT.T
    u, v = proj[:, 0] / proj[:, 2], proj[:, 1] / proj[:, 2]
    gaps = np.hypot(u[:, :, None] - u[:, None, :], v[:, :, None] - v[:, None, :])
    gaps[:, np.eye(len(_LANDMARK_COURT), dtype=bool)] = np.inf
    return hs[gaps.min(axis=(1, 2)) >= min_spacing]


def _beyond(line: _ImageLine, point: np.ndarray, margin: float) -> bool:
    """Whether a point on a line lies more than `margin` pixels beyond its ridge."""
    along = float(np.array([-line.eq[1], line.eq[0]]) @ point)
    return along < line.extent[0] - margin or along > line.extent[1] + margin


def _handedness(hs: np.ndarray) -> np.ndarray:
    """The sign of each homography's Jacobian over the court: positive for a camera above it.

    Seen from above, court x runs right and y away from the viewer while image y runs down, so a
    camera flips the sign of the court's orientation; a mirror image would keep it. With `w`
    positive, the Jacobian has the sign of the matrix's determinant.
    """
    return -np.sign(np.linalg.det(hs))


def _relabel(first: tuple[int, int], second: tuple[int, int]) -> Matrix:
    """The court map renaming the court lines a homography puts on four image lines.

    A base homography from `_homography_from_lines` puts court lines 0 and 1 (across) on its first
    two image lines and 4 and 5 (along) on the other two. Times this map, it puts court lines
    `first` on the first two and `second` on the other two, whichever family each pair is from.
    """
    m = np.zeros((3, 3))
    m[2, 2] = 1.0
    for (k1, k2), (b1, b2) in ((first, (0, 1)), (second, (4, 5))):
        # The court coordinate `k1` and `k2` pin (y across the court, x along it) goes to the one
        # `b1` and `b2` pin.
        src_axis = 1 if k1 < 4 else 0
        dst_axis = 1 if b1 < 4 else 0
        c1, c2, d1, d2 = (float(_KEY_COORD[k]) for k in (k1, k2, b1, b2))
        scale = (d2 - d1) / (c2 - c1)
        m[dst_axis, src_axis] = scale
        m[dst_axis, 2] = d1 - scale * c1
    return m


# Every way to name two image lines of one family and two of the other as two court lines across
# and two along, up to the court's 180° turn (keys 0 and 3, 1 and 2, and 4 and 5 swap): a
# homography and its turn explain the same ridge, and `_orient` picks between them later.
_TURN_KEY = (3, 2, 1, 0, 5, 4, 6)
_RELABEL = np.array(
    [
        _relabel(first, second)
        for ka in itertools.permutations(range(4), 2)
        for kb in itertools.permutations(range(4, _N_LINE_KEYS), 2)
        if (*ka, *kb) <= tuple(_TURN_KEY[k] for k in (*ka, *kb))
        for first, second in ((ka, kb), (kb, ka))
    ]
)


def _court_points(n: int) -> np.ndarray:
    """`n` court points along each court line, as `(8, n, 3)`."""
    ts = np.linspace(0.0, 1.0, n)
    starts = np.array([[line.x1, line.y1] for line in _COURT_LINES])
    ends = np.array([[line.x2, line.y2] for line in _COURT_LINES])
    xy = starts[:, None, :] + (ends - starts)[:, None, :] * ts[None, :, None]
    return np.concatenate([xy, np.ones((*xy.shape[:2], 1))], axis=2)


_COARSE_COURT_POINTS = _court_points(24)
_SCORE_COURT_POINTS = _court_points(400)


def _ridge_score(
    hs: np.ndarray, support: np.ndarray, points: np.ndarray, cell: int | None = None
) -> np.ndarray:
    """Pixels of ridge each homography's court lines explain, less a share of the pixels of court
    line it puts in shot off any ridge (a share, since Players stand on lines).

    Each sample along a court line stands for the pixels to its nearer neighbour. With `cell`, a
    ridge under two court lines at once counts once: each `cell`-pixel square counts at most its
    own size, or its longest sample's share where samples are sparser than that.
    """
    sh, sw = support.shape
    hit, inside, (u, v) = _sample_lines(hs, support, points)
    gaps = np.hypot(np.diff(u, axis=2), np.diff(v, axis=2))
    # The gap to the nearer neighbour: the one beyond a sample at the frame edge may be far off.
    step = np.minimum(
        np.concatenate([gaps[..., :1], gaps], 2), np.concatenate([gaps, gaps[..., -1:]], 2)
    )
    step = np.where(inside, np.minimum(step, _MAX_STEP_FRACTION * sw), 0.0)
    explained = hit * step
    missed = _MISS_COST * ((1.0 - hit) * step).sum(axis=(1, 2))
    if cell is None:
        return explained.sum(axis=(1, 2)) - missed
    columns = sw // cell + 1
    n_cells = (sh // cell + 1) * columns
    cells = (np.clip(v, 0, sh - 1).astype(np.int64) // cell) * columns
    cells += np.clip(u, 0, sw - 1).astype(np.int64) // cell
    cells = (cells + np.arange(len(hs))[:, None, None] * n_cells).ravel()
    order = np.argsort(cells, kind="stable")
    cells, weights = cells[order], explained.ravel()[order]
    starts = np.flatnonzero(np.r_[True, cells[1:] != cells[:-1]])
    largest = np.maximum.reduceat(weights, starts)
    per_cell = np.minimum(np.add.reduceat(weights, starts), np.maximum(largest, float(cell)))
    unique = np.bincount(cells[starts] // n_cells, weights=per_cell, minlength=len(hs))
    return unique - missed


def _sample_lines(
    hs: np.ndarray, support: np.ndarray, points: np.ndarray
) -> tuple[np.ndarray, np.ndarray, tuple[np.ndarray, np.ndarray]]:
    """Ridge support at court `points` under each homography: `(hit, in frame, (u, v))`."""
    sh, sw = support.shape
    proj = (hs @ points.reshape(-1, 3).T).reshape(len(hs), 3, *points.shape[:2])
    w = proj[:, 2]
    u = proj[:, 0] / np.where(w > 1e-9, w, 1.0)
    v = proj[:, 1] / np.where(w > 1e-9, w, 1.0)
    inside = (w > 1e-9) & (u >= 0) & (u <= sw - 1) & (v >= 0) & (v <= sh - 1)
    hit = support[
        np.clip(np.rint(v), 0, sh - 1).astype(np.intp),
        np.clip(np.rint(u), 0, sw - 1).astype(np.intp),
    ]
    return np.where(inside, hit, 0.0), inside, (u, v)


def _same_court(h1: Matrix, h2: Matrix) -> bool:
    """Whether two homographies put the court in the same place, either way round."""
    p1 = h1 @ _LANDMARK_COURT.T
    p1 = p1[:2] / p1[2]
    for h in (h2, h2 @ _ROTATE_180):
        p2 = h @ _LANDMARK_COURT.T
        p2 = p2[:2] / p2[2]
        if float(np.max(np.hypot(*(p1 - p2)))) < 4.0:
            return True
    return False


# --- Orient ---------------------------------------------------------------------------------


def _orient(
    court_to_image: Matrix,
    lens: Lens,
    *,
    view: CameraView,
    hints: Mapping[Landmark, ImagePoint],
    prior: Mapping[Landmark, ImagePoint] | None,
) -> Matrix:
    """The court fit, or its 180° turn, whichever way round the Landmarks' names say.

    Hints decide first, then the prior: the way round that puts their Landmarks nearer where they
    were clicked. Without either, the Main View camera is behind the near baseline, so it is lower
    in the image, and the Sideline View camera is beside the left sideline, so that is lower.
    """
    turned = _normalise_h(court_to_image @ _ROTATE_180)
    for points in (hints, prior or {}):
        if points:
            keep = _distance(court_to_image, lens, points) <= _distance(turned, lens, points)
            return court_to_image if keep else turned
    if view is CameraView.MAIN:
        near_and_far = np.array([[0.0, -22.0], [0.0, 22.0]])  # the baselines
    else:
        near_and_far = np.array([[-10.0, 0.0], [10.0, 0.0]])  # the sidelines
    near_y, far_y = _project(court_to_image, lens, near_and_far)[:, 1]
    return court_to_image if near_y > far_y else turned


def _distance(court_to_image: Matrix, lens: Lens, points: Mapping[Landmark, ImagePoint]) -> float:
    """Total distance from each Landmark's point to where the fit puts it."""
    court = np.array([[lm.court_point.x, lm.court_point.y] for lm in points])
    seen = np.array([[p.x, p.y] for p in points.values()])
    return float(np.nansum(np.hypot(*(_project(court_to_image, lens, court) - seen).T)))


def _project(court_to_image: Matrix, lens: Lens, court: np.ndarray) -> np.ndarray:
    """Normalised frame points of `(N, 2)` court points, NaN behind the camera."""
    proj = (court_to_image @ np.column_stack([court, np.ones(len(court))]).T).T
    w = proj[:, 2:3]
    pts = np.where(w > 1e-9, proj[:, :2] / np.where(w > 1e-9, w, 1.0), np.nan)
    return lens.distort(pts)


# --- Place ----------------------------------------------------------------------------------


def _place(score: np.ndarray, court_to_image: Matrix, lens: Lens) -> LandmarkDetection:
    """Sorts the 12 Landmarks into placed, out of shot and expected on the full-size `score`."""
    height, width = score.shape
    size = np.array([width, height], dtype=np.float64)
    placed: dict[Landmark, ImagePoint] = {}
    expected: dict[Landmark, ImagePoint] = {}
    out_of_shot: set[Landmark] = set()
    for landmark in Landmark:
        court = landmark.court_point
        at = _project(court_to_image, lens, np.array([[court.x, court.y]]))[0]
        inside = bool(np.all(np.isfinite(at)) and np.all((at >= 0) & (at <= 1)))
        point = _crossing(score, court_to_image, lens, landmark, at * size) if inside else None
        if point is not None and np.all((point >= 0) & (point <= size)):
            placed[landmark] = ImagePoint(float(point[0] / width), float(point[1] / height))
        elif inside and np.all((at >= _EDGE_MARGIN) & (at <= 1 - _EDGE_MARGIN)):
            expected[landmark] = ImagePoint(float(at[0]), float(at[1]))
        else:
            out_of_shot.add(landmark)
    return LandmarkDetection(placed, frozenset(out_of_shot), expected)


def _crossing(
    score: np.ndarray,
    court_to_image: Matrix,
    lens: Lens,
    landmark: Landmark,
    predicted: np.ndarray,
) -> np.ndarray | None:
    """Where straight fits of a Landmark's two court lines near it cross, in frame pixels.

    None when either line has too little ridge near the Landmark, or the crossing is further from
    where the court fit puts it than the search reaches.
    """
    px = score.shape[1] / _REFERENCE_WIDTH
    lines = []
    for direction in ((1.0, 0.0), (0.0, 1.0)):
        line = _local_line(score, court_to_image, lens, landmark, direction)
        if line is None:
            return None
        lines.append(line)
    x = np.cross(lines[0], lines[1])
    if abs(float(x[2])) < 1e-9:
        return None
    point = x[:2] / x[2]
    if float(np.hypot(*(point - predicted))) > 2 * _PLACE_SEARCH_PX * px:
        return None
    return point


def _painted(x: np.ndarray, y: np.ndarray, direction: tuple[float, float]) -> np.ndarray:
    """Whether court points are on paint, on a line across (direction `(1, 0)`) or along it."""
    if direction == (1.0, 0.0):
        return np.abs(x) <= 10.0
    on_sideline = np.isclose(np.abs(x), 10.0)
    return (np.abs(y) <= 22.0) & (on_sideline | (np.abs(y) >= 7.0))


def _local_line(
    score: np.ndarray,
    court_to_image: Matrix,
    lens: Lens,
    landmark: Landmark,
    direction: tuple[float, float],
) -> np.ndarray | None:
    """A straight line `(a, b, c)` in frame pixels fitted to one court line's ridge by a Landmark.

    The court line through the Landmark in `direction` is sampled where it is painted, between
    `_PLACE_GAP_PX` and `_PLACE_REACH_PX` from the Landmark, and the strongest ridge near each
    sample is found along the line's normal there (the lens bends the line, so normals come from
    the local tangent). None when fewer than `_PLACE_MIN_SAMPLES` ridge points fit one line.
    """
    height, width = score.shape
    size = np.array([width, height], dtype=np.float64)
    px = width / _REFERENCE_WIDTH
    flank = _flank(width)
    court = landmark.court_point
    reach = np.arange(-8.0, 8.0001, 0.05)
    xs = court.x + reach * direction[0]
    ys = court.y + reach * direction[1]
    pts = _project(court_to_image, lens, np.column_stack([xs, ys])) * size
    centre = _project(court_to_image, lens, np.array([[court.x, court.y]]))[0] * size
    dist = np.hypot(*(pts - centre).T)
    near = _painted(xs, ys, direction) & np.all(np.isfinite(pts), axis=1)
    near &= (dist >= _PLACE_GAP_PX * px) & (dist <= _PLACE_REACH_PX * px)
    idx = np.flatnonzero(near)
    if len(idx) < _PLACE_MIN_SAMPLES:
        return None
    idx = idx[np.linspace(0, len(idx) - 1, min(_PLACE_SAMPLES, len(idx))).astype(np.intp)]
    ahead = np.column_stack([xs[idx] + 0.05 * direction[0], ys[idx] + 0.05 * direction[1]])
    tangent = _project(court_to_image, lens, ahead) * size - pts[idx]
    tangent /= np.maximum(np.hypot(*tangent.T), 1e-12)[:, None]
    nx, ny = -tangent[:, 1], tangent[:, 0]
    u0, v0 = pts[idx, 0], pts[idx, 1]
    radius = max(2, math.ceil(_PLACE_SEARCH_PX * px))
    ridge = _normal_ridges(score, u0, v0, nx, ny, search_radius=radius, flank=flank)
    best = np.argmax(ridge, axis=1)
    rows = np.arange(len(idx))
    ok = (ridge[rows, best] >= _RIDGE_THRESHOLD) & (best > 0) & (best < ridge.shape[1] - 1)
    if np.count_nonzero(ok) < _PLACE_MIN_SAMPLES:
        return None
    s = (best[ok] - radius) + _subpixel_offsets(ridge, rows[ok], best[ok])
    found = np.column_stack([u0[ok] + s * nx[ok], v0[ok] + s * ny[ok]])
    keep = np.ones(len(found), dtype=bool)
    line = np.zeros(3)
    for _ in range(3):  # fit, drop points off the line, refit
        if np.count_nonzero(keep) < _PLACE_MIN_SAMPLES:
            return None
        q = found[keep]
        mid = q.mean(axis=0)
        _, _, vt = np.linalg.svd(q - mid)
        line = np.array([vt[1, 0], vt[1, 1], -float(vt[1] @ mid)])
        keep = np.abs(found @ line[:2] + line[2]) <= _PLACE_INLIER_PX * px
    return line
