"""Chooses which heatmap peak is the ball on each frame by weighing whole paths.

As a Player hits the ball, the detector often marks both the ball and the paddle or hand beside
it, about equally sure of each. Taking the surest peak frame by frame then hops between the two.
Here the peaks of every frame are weighed together: a path gains by using sure peaks, and pays for
changing speed or direction. A hit or bounce costs a fixed amount however sharp the turn, so one
real turn is cheap and hopping to a paddle and back is not.
"""

from __future__ import annotations

import math
from bisect import bisect_left
from collections.abc import Sequence

import numpy as np

from pb_tokei.vision_tasks.ball import BallPoint

HEIGHT_OVER_WIDTH = 9 / 16
"""Shape of broadcast footage. The costs here and the solver's weak-stretch limits use it to measure
up and down on the same scale as sideways. The solver's other limits use plain x and y."""

# Costs are in the units of `log(confidence)`. They were chosen on ball labels from half of the
# tournaments and checked on the other half, both ways round. Nearby values score much the same.
TURN_COST = 5.0
"""The most a change of motion costs, however sharp the turn."""

RESTART_COST = TURN_COST
"""What it costs to start again elsewhere after a long gap."""

SKIP_COST = 0.25
"""The cost of each frame the path passes without using a peak."""

KEEP_BONUS = 1.0
"""What a peak the track already uses gains, so a near tie doesn't change it."""

SURE_CONFIDENCE = 0.8
"""From here on a peak is rarely a paddle, so one the track already uses gets a bigger head
start."""

SURE_KEEP_BONUS = 3.0
"""What such a peak gains instead of `KEEP_BONUS`."""

MOTION_SCALE = 4 / 1920
"""The change of motion, in image widths per frame, that costs 1 when the ball is slow."""

MOTION_SCALE_PER_SPEED = 0.15
"""How much that grows with the ball's speed."""

FIRST_STEP_SPEED = 40 / 1920
"""The speed that costs 1 on a path's first step, when it has no motion to compare with."""

ALONG_FRAMES = 2
"""How many of the path's points on each side of a frame show which way the ball is going."""

AHEAD_STEPS = 2
"""How many frames of travel along the path a peak can be. A repeated picture doubles one step."""

PATH_WIDTH = 10 / 1920
"""How far to the side of the path, in image widths, a peak still counts as along it."""

_IMPOSSIBLE = 1e9


def _positions(points: Sequence[BallPoint]) -> np.ndarray:
    return np.array([(p.x, p.y * HEIGHT_OVER_WIDTH) for p in points]).reshape(-1, 2)


def _keep_bonus(peak: BallPoint) -> float:
    return SURE_KEEP_BONUS if peak.confidence >= SURE_CONFIDENCE else KEEP_BONUS


def choose_path(
    candidates: Sequence[Sequence[BallPoint]],
    current: Sequence[BallPoint | None],
    *,
    max_gap_frames: int,
    max_step_per_frame: float,
    max_gap_jump: float,
    min_confidence: float,
) -> list[BallPoint | None]:
    """The best path through each frame's `candidates`, with None where it uses none of them.

    `current` is the peak the track uses now on each frame. Two peaks in a row are at most
    `max_gap_frames` apart. Past that the path starts again, with no motion to carry on. They are
    also no further apart than the solver lets a track jump, measured as it does, in plain image
    coordinates. Every cost uses image widths instead, so a turn costs the same in any direction.
    """
    n = len(candidates)
    width = max((len(peaks) for peaks in candidates), default=0)
    if width == 0:
        return [None] * n
    steps = np.arange(1, max_gap_frames + 2)
    reach = len(steps)
    max_jump = np.minimum(max_step_per_frame * steps, max_gap_jump)

    # Arrays start `reach` frames early, so looking back never runs off the front.
    at = np.full((n + reach, width, 2), np.nan)
    gain = np.zeros((n + reach, width))
    for frame, peaks in enumerate(candidates, start=reach):
        if peaks:
            at[frame, : len(peaks)] = _positions(peaks)
            gain[frame, : len(peaks)] = [
                math.log(p.confidence / min_confidence)
                + (_keep_bonus(p) if p == current[frame - reach] else 0.0)
                for p in peaks
            ]

    # `cost[f, j, s, i]` is the best path that ends on peak `j` of frame `f` and came from peak `i`
    # of `s` frames before. `s = 0` means the path starts, or starts again, there.
    cost = np.full((n + reach, width, reach + 1, width), _IMPOSSIBLE)
    motion = np.zeros((n + reach, width, reach + 1, width, 2))
    came_from = np.zeros((n + reach, width, reach + 1, width), dtype=int)
    best = np.full(n + reach, _IMPOSSIBLE)
    best_state = np.zeros(n + reach, dtype=int)
    restarts_from = np.full(n + reach, -1)
    earlier, earlier_frame = _IMPOSSIBLE, -1

    for f in range(reach, n + reach):
        # The best path that ended too long ago to carry on, with no cost yet for the frames since.
        ended = f - reach - 1
        if ended >= reach and best[ended] - SKIP_COST * ended < earlier:
            earlier, earlier_frame = best[ended] - SKIP_COST * ended, ended
        peaks = np.flatnonzero(~np.isnan(at[f, :, 0]))
        if not len(peaks):
            continue
        fresh = SKIP_COST * (f - reach)
        again = earlier + SKIP_COST * (f - 1) + RESTART_COST
        cost[f, peaks, 0, 0] = min(fresh, again) - gain[f, peaks]
        restarts_from[f] = -1 if fresh <= again else earlier_frame

        before, old = cost[f - steps], motion[f - steps]
        speed = np.hypot(old[..., 0], old[..., 1])
        for j in peaks:
            moved = at[f, j] - at[f - steps]
            distance = np.hypot(moved[..., 0], moved[..., 1])
            velocity = moved / steps[:, None, None]
            change = np.hypot(
                velocity[:, :, None, None, 0] - old[..., 0],
                velocity[:, :, None, None, 1] - old[..., 1],
            )
            turn = np.minimum(TURN_COST, change / (MOTION_SCALE + MOTION_SCALE_PER_SPEED * speed))
            first = np.minimum(TURN_COST / 2, distance / steps[:, None] / FIRST_STEP_SPEED)
            turn[:, :, 0, :] = first[:, :, None]
            # An empty peak slot has no position, which would otherwise win as NaN.
            total = np.nan_to_num(before + turn, nan=_IMPOSSIBLE).reshape(reach, width, -1)
            state = total.argmin(axis=2)
            cheapest = np.take_along_axis(total, state[..., None], axis=2)[..., 0]
            jump = np.hypot(moved[..., 0], moved[..., 1] / HEIGHT_OVER_WIDTH)
            possible = (cheapest < _IMPOSSIBLE / 2) & (jump <= max_jump[:, None])
            cost[f, j, 1:] = np.where(
                possible, cheapest + SKIP_COST * (steps[:, None] - 1) - gain[f, j], _IMPOSSIBLE
            )
            motion[f, j, 1:] = np.nan_to_num(velocity)
            came_from[f, j, 1:] = state
        best_state[f] = cost[f].argmin()
        best[f] = cost[f].flat[best_state[f]]

    path: list[BallPoint | None] = [None] * n
    f = int((best + SKIP_COST * (n + reach - 1 - np.arange(n + reach))).argmin())
    while f >= 0:
        j, step, i = (int(v) for v in np.unravel_index(best_state[f], cost.shape[1:]))
        while True:
            path[f - reach] = candidates[f - reach][j]
            if step == 0:
                break
            state = int(came_from[f, j, step, i])
            f, j = f - step, i
            step, i = divmod(state, width)
        f = int(restarts_from[f])
    return path


def surest_along(
    candidates: Sequence[Sequence[BallPoint]],
    path: Sequence[BallPoint | None],
    *,
    max_gap_frames: int,
    min_confidence: float,
) -> list[BallPoint | None]:
    """`path`, but with the surest peak that lies along it on each frame, skipped frames included.

    Footage that shows a picture twice makes the ball stop and jump. A smoother path then runs
    through the faint echoes the detector leaves where the ball was a frame before or after. Those
    lie ahead of or behind the ball on its own path, while a paddle is off to the side.
    """
    surest = list(path)
    used = [f for f, point in enumerate(path) if point is not None]
    if len(used) < 2:
        return surest
    at = _positions([p for p in path if p is not None])
    for f in range(used[0], used[-1] + 1):
        after = bisect_left(used, f)
        before = after if used[after] == f else after - 1
        if used[after] - used[before] - 1 > max_gap_frames:
            continue
        # The motion across a few frames, which evens out the stops and jumps.
        first = max(before - ALONG_FRAMES, 0)
        last = min(after + ALONG_FRAMES, len(used) - 1)
        while used[before] - used[first] > max_gap_frames:
            first += 1
        while used[last] - used[after] > max_gap_frames:
            last -= 1
        if first == last:
            continue
        motion = (at[last] - at[first]) / (used[last] - used[first])
        speed = math.hypot(*motion)
        if before == after:
            here = at[before]
        else:
            share = (f - used[before]) / (used[after] - used[before])
            here = at[before] + (at[after] - at[before]) * share
        on_path = path[f]
        best = min_confidence if on_path is None else max(min_confidence, on_path.confidence)
        for peak in candidates[f]:
            if peak.confidence <= best:
                continue
            away = _positions([peak])[0] - here
            ahead = abs(float(away @ motion)) / speed if speed > 0 else 0.0
            aside = math.sqrt(max(0.0, float(away @ away) - ahead**2))
            if ahead <= AHEAD_STEPS * speed + PATH_WIDTH and aside <= PATH_WIDTH:
                surest[f], best = peak, peak.confidence
    return surest
