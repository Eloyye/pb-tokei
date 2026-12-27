"""Which Camera View a court is seen from, and which way round to name it."""

from __future__ import annotations

import numpy as np

from pb_tokei.calibration import Lens
from pb_tokei.court_fit import project

ASPECT = 16 / 9
TURN = np.diag([-1.0, -1.0, 1.0])


def view_of(court_to_image: np.ndarray) -> str:
    """`main` from behind a baseline, `sideline` from beside the net, else `other`."""
    o, x, y = project(
        court_to_image, Lens(0.0, ASPECT), np.array([[0, 0], [3, 0], [0, 3]], float)
    ) * [ASPECT, 1]
    tilt = [np.degrees(np.arctan2(abs(d[1]), abs(d[0]))) for d in (x - o, y - o)]
    if not np.isfinite(tilt).all():
        return "other"
    if tilt[0] < 12 and tilt[1] > 25:
        return "main"
    return "sideline" if tilt[1] < 15 and tilt[0] > 25 else "other"


def orient(court_to_image: np.ndarray) -> np.ndarray:
    """The court turned so that its named near end, or left side beside the net, is lower."""
    ends = [[0, -22], [0, 22]] if view_of(court_to_image) == "main" else [[-10, 0], [10, 0]]
    q = np.column_stack([np.array(ends, float), [1, 1]]) @ court_to_image.T
    # Points nearer the camera have a smaller `w`, so this holds for corners behind it too.
    return court_to_image if q[0, 2] < q[1, 2] else court_to_image @ TURN
