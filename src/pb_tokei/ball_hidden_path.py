"""Where the ball went while a hit hid it, estimated from its path on either side.

A Player near the camera often covers the ball as they hit it. A straight line across the gap then
cuts the corner and puts the contact beside them. Here the path before the gap is carried forward to
the contact and the path after it is carried back, and the contact goes where the two agree best.

Only for showing. The event networks and the Flights read the track itself, not these estimates.
"""

from __future__ import annotations

from collections.abc import Collection, Iterable
from dataclasses import dataclass
from itertools import islice

import numpy as np

from pb_tokei.ball_tracking import SolvedBallSegment, TrackedBallPoint

MIN_HIDDEN_FRAMES = 3
MAX_HIDDEN_FRAMES = 20
"""Lengths of gap an estimate is made for. The track's own line is close enough across a shorter
one, and too little of the path is known across a longer one."""

_FIT_POINTS = 6
_FIT_SPAN_FRAMES = 12
_MIN_FIT_POINTS = 3
"""The detections next to the gap that a path is carried on from."""

_FRAME_PX = np.array([1920.0, 1080.0])
"""Frame size in which distances are measured, whatever the footage's own size."""

_DETECTION_SIGMA_PX = 2.5
"""Least error a detection is taken to have."""

_BEND_PX = 0.22
"""How far a path strays from a straight line, per frame squared, through gravity and drag."""


@dataclass(frozen=True)
class HiddenBallPoint:
    """An estimated ball position on a frame that doesn't show it, in normalised image
    coordinates."""

    frame: int
    x: float
    y: float


def hidden_path(
    solved: SolvedBallSegment, contact_frame: int, repeated_frames: Collection[int] = ()
) -> tuple[HiddenBallPoint, ...]:
    """The ball on the frames around `contact_frame` that don't show it, turning at the contact.
    Empty when that frame shows the ball, when the gap is too short or too long, or when either side
    of it has too little track."""

    def shown(frame: int) -> bool:
        point = solved.point_at(frame)
        return point is not None and not point.interpolated

    def seen(frames: Iterable[int]) -> Iterable[tuple[int, TrackedBallPoint]]:
        """Detections to carry a path on from. A repeated frame shows the ball where it was."""
        for frame in frames:
            point = solved.point_at(frame)
            if point is not None and not point.interpolated and frame not in repeated_frames:
                yield frame, point

    if shown(contact_frame):
        return ()
    reach = MAX_HIDDEN_FRAMES + _FIT_SPAN_FRAMES
    before = _carried_to(contact_frame, seen(range(contact_frame - 1, contact_frame - reach, -1)))
    after = _carried_to(contact_frame, seen(range(contact_frame + 1, contact_frame + reach)))
    if before is None or after is None:
        return ()
    if not MIN_HIDDEN_FRAMES <= after.edge - before.edge - 1 <= MAX_HIDDEN_FRAMES:
        return ()

    weights = before.sigma**-2, after.sigma**-2
    contact = (weights[0] * before.at_contact + weights[1] * after.at_contact) / sum(weights)
    frames = np.arange(before.edge + 1, after.edge)
    corners = np.array([before.edge, contact_frame, after.edge])
    path = [
        np.clip(
            np.interp(frames, corners, [before.at_edge[axis], contact[axis], after.at_edge[axis]])
            / _FRAME_PX[axis],
            0,
            1,
        )
        for axis in (0, 1)
    ]
    return tuple(
        HiddenBallPoint(int(frame), float(x), float(y))
        for frame, x, y in zip(frames, *path, strict=True)
        if not shown(int(frame))
    )


@dataclass(frozen=True)
class _Carried:
    """One side's path carried on to the contact. Positions are in pixels of `_FRAME_PX`."""

    edge: int
    """The frame nearest the gap that shows the ball."""
    at_edge: np.ndarray
    at_contact: np.ndarray
    sigma: float
    """Expected error of `at_contact`."""


def _carried_to(
    contact_frame: int, seen: Iterable[tuple[int, TrackedBallPoint]]
) -> _Carried | None:
    """The straight path through the first detections in `seen`, which run away from the contact."""
    used = list(islice(seen, _FIT_POINTS))
    if not used:
        return None
    edge, nearest = used[0]
    used = [
        (frame, point)
        for frame, point in used
        if abs(frame - edge) < _FIT_SPAN_FRAMES and point.track_id == nearest.track_id
    ]
    if len(used) < _MIN_FIT_POINTS:
        return None
    offsets = np.array([frame - contact_frame for frame, _ in used], dtype=float)
    xy = np.array([(point.x, point.y) for _, point in used]) * _FRAME_PX
    design = np.stack([np.ones_like(offsets), offsets], axis=1)
    solve = np.linalg.pinv(design)
    line = solve @ xy
    scatter = float(((xy - design @ line) ** 2).sum()) / (2 * (len(used) - 2))
    sigma = max(_DETECTION_SIGMA_PX, scatter**0.5) * float(np.linalg.norm(solve[0]))
    bend = _BEND_PX * (edge - contact_frame) ** 2
    return _Carried(edge, xy[0], line[0], float(np.hypot(sigma, bend)))
