"""Ball tracking's Layer 2 solver and disk cache beside the Rally Log
(`.pb-tokei-cache/ball_tracking/`).

Part of Tracking (ADR 0001): Event Processing never reads this. Holds one `ball` Task Kind
Layer 1 payload per Play Segment, keyed like Player Tracking Layer 1 by the converted video's
sha256, the Play Segment bounds, the model ID and `METHOD_VERSION` (ADR 0019), alongside
recomputable Layer 2 track caches keyed additionally by Calibration and Camera Motion.
"""

from __future__ import annotations

import hashlib
import io
import json
import math
import re
import threading
import zipfile
import zlib
from bisect import bisect_left
from collections import deque
from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass, replace
from itertools import pairwise
from pathlib import Path
from types import MappingProxyType
from typing import TYPE_CHECKING, Any

import numpy as np

from pb_tokei.ball_candidate_path import HEIGHT_OVER_WIDTH, choose_path, surest_along
from pb_tokei.ball_colour import METHOD_VERSION as COLOUR_VERSION
from pb_tokei.ball_colour import (
    PeakColours,
    decode_peak_colours,
    encode_peak_colours,
    read_peak_colours,
    weigh_by_colour,
)
from pb_tokei.ball_events import (
    BALL_EVENTS_METHOD_VERSION,
    FramePlayerLookup,
    SolvedBallEvents,
    ball_events_cache_key,
    decode_ball_events,
    detect_ball_events,
    encode_ball_events,
    events_max_bytes,
)
from pb_tokei.ball_flight import (
    BALL_FLIGHTS_METHOD_VERSION,
    LikelyEvent,
    RecordedShot,
    SolvedBallFlights,
    ball_flights_cache_key,
    decode_ball_flights,
    encode_ball_flights,
    flights_max_bytes,
)
from pb_tokei.calibration import FIT_VERSION, CourtMapping, Matrix, calibration_at
from pb_tokei.camera_motion import DEFAULT_CACHE_DIR_NAME
from pb_tokei.database_paths import rally_log_workspace
from pb_tokei.rally_log import Calibration, CameraView, CourtPoint, ImagePoint, PlaySegment
from pb_tokei.state import atomic_write_bytes
from pb_tokei.vision_tasks.ball import (
    BALL,
    METHOD_VERSION,
    BallPoint,
    SegmentBall,
    ball_request,
    cache_key,
    decode_payload,
    served_models,
)
from pb_tokei.vision_tasks.request import InvalidPayloadError, TaskKind, VisionTaskRequest

if TYPE_CHECKING:
    from pb_tokei.camera_motion import CameraMotion

BALL_CACHE_DIR_NAME = "ball_tracking"

LAYER2_PAYLOAD_VERSION = 1
"""Bump whenever the Layer 2 cache layout changes, so older files are rejected."""

LAYER2_METHOD_VERSION = 7
"""Bump whenever the Layer 2 solver changes, so cached ball tracks rebuild."""

MAX_STEP_PER_FRAME = 0.08
"""Maximum normalised image distance per 60 fps frame when linking detections."""

MAX_GAP_FRAMES = 5
"""Maximum consecutive missing frames bridged by linear interpolation."""

MAX_GAP_JUMP = 0.28
"""Hard cap on normalised image distance across a bridged gap."""

MIN_TRACK_DETECTIONS = 3
"""Minimum kept detections required for a surviving ball track."""

MIN_TRACK_CONFIDENCE = 0.5
"""What a track's most confident detection must reach. When the ball is hidden, the model makes
weak guesses at caps, shoes and hands that can line up for a few frames. A track of only those
is dropped, which leaves a gap. On Brisbane that dropped 11 wrong frames and no right ones, and on
190 training clips 31 frames, 11 of them right."""

STATIC_MAX_DIAMETER = 0.015
"""Maximum bounding-box diagonal in normalised coords for stationary detections."""

STATIC_MIN_SPAN_FRAMES = 15
"""Minimum inclusive frame span for static detection rejection."""

STATIC_MIN_DETECTIONS = 10
"""Minimum detections in a static run or repeated static spot to drop it."""

HYSTERESIS_MIN_CONFIDENCE = 0.05
"""Minimum confidence for a sub-threshold candidate peak attached by kinematic hysteresis."""

HYSTERESIS_PRED_TOLERANCE = 0.016
"""Base normalised prediction error tolerated when attaching a sub-threshold peak (dt = 1)."""

HYSTERESIS_SPEED_FACTOR = 0.12
"""Additional prediction tolerance per unit of normalised frame-to-frame speed."""

HYSTERESIS_MAX_STEP = 2
"""Maximum frame step during unanchored hysteresis tail extension."""

HYSTERESIS_MAX_TAIL_STEPS = 0
"""Maximum sub-threshold detections kept on an unanchored track end that does not merge."""

HYSTERESIS_MAX_BRIDGE_STEPS = 25
"""Maximum missing-frame gap bridged between two strong tracks by two-sided Viterbi hysteresis."""

WEAK_STRETCH_MAX_STEP = 0.02
"""Maximum distance per 60 fps frame, in image widths, along a stretch of weak
detections and across the gaps to the tracks before and after it. Weak guesses on a shoe, cap or
paddle usually need a much faster jump to get back to the ball."""

WEAK_STRETCH_MAX_JOIN_STEP = 0.01
"""The same distance for the end of a weak stretch that joins a track within `MAX_GAP_FRAMES`."""


@dataclass(frozen=True)
class BallSolverParams:
    """Layer 2 linking, static-rejection, and gap-bridging thresholds for one Camera View."""

    max_step_per_frame: float
    max_gap_frames: int
    max_gap_jump: float
    min_track_detections: int
    static_max_diameter: float
    static_min_span_frames: int
    static_min_detections: int
    path_min_confidence: float = 0.8
    path_tolerance: float = 0.015
    path_reject_factor: float = 2.0
    hysteresis_min_confidence: float = HYSTERESIS_MIN_CONFIDENCE
    hysteresis_pred_tolerance: float = HYSTERESIS_PRED_TOLERANCE
    hysteresis_speed_factor: float = HYSTERESIS_SPEED_FACTOR
    hysteresis_max_step: int = HYSTERESIS_MAX_STEP
    hysteresis_max_tail_steps: int = HYSTERESIS_MAX_TAIL_STEPS
    hysteresis_max_bridge_steps: int = HYSTERESIS_MAX_BRIDGE_STEPS
    min_track_confidence: float = MIN_TRACK_CONFIDENCE
    weak_stretch_max_step: float = WEAK_STRETCH_MAX_STEP
    weak_stretch_max_join_step: float = WEAK_STRETCH_MAX_JOIN_STEP

    def max_jump(self, dt: int) -> float:
        return min(self.max_step_per_frame * dt, self.max_gap_jump)


_DEFAULT_SOLVER_PARAMS = BallSolverParams(
    max_step_per_frame=MAX_STEP_PER_FRAME,
    max_gap_frames=MAX_GAP_FRAMES,
    max_gap_jump=MAX_GAP_JUMP,
    min_track_detections=MIN_TRACK_DETECTIONS,
    static_max_diameter=STATIC_MAX_DIAMETER,
    static_min_span_frames=STATIC_MIN_SPAN_FRAMES,
    static_min_detections=STATIC_MIN_DETECTIONS,
)

SOLVER_PARAMS: Mapping[CameraView, BallSolverParams] = MappingProxyType(
    {
        CameraView.MAIN: _DEFAULT_SOLVER_PARAMS,
        # Sideline reuses Main thresholds per #255 model check; widening bridged decoy jumps.
        CameraView.SIDELINE: _DEFAULT_SOLVER_PARAMS,
    }
)
"""Layer 2 solver parameters per supported Camera View."""

BALL_TRACKABLE_VIEWS: frozenset[CameraView] = frozenset(SOLVER_PARAMS)
"""Camera Views accepted by ball tracking (Layer 1 and Layer 2) and ball labelling."""

_LAYER2_KEY_RE = re.compile(r"[0-9a-f]{32}")
_MAX_LAYER2_META_BYTES = 4_096
_MAX_LAYER2_HEADER_BYTES = 65_536
_MAX_LAYER2_BYTES_PER_FRAME = 64

type _Track = list[tuple[int, BallPoint]]


@dataclass(frozen=True)
class TrackedBallPoint:
    """One Layer 2 ball position on a frame, in normalised image and optional court coordinates."""

    x: float
    y: float
    confidence: float
    interpolated: bool
    court_point: CourtPoint | None
    track_id: int


@dataclass(frozen=True)
class SolvedBallSegment:
    """Layer 2 ball tracking for one Play Segment: `points[i]` is frame `start_frame + i`."""

    start_frame: int
    end_frame: int
    points: tuple[TrackedBallPoint | None, ...]

    def point_at(self, frame: int) -> TrackedBallPoint | None:
        """The solved ball point at `frame`, or None if absent or outside the segment."""
        if not (self.start_frame <= frame <= self.end_frame):
            return None
        idx = frame - self.start_frame
        if idx >= len(self.points):
            return None
        return self.points[idx]


def _prediction_error(track: _Track, frame: int, point: BallPoint) -> float:
    prev_frame, prev = track[-2]
    last_frame, last = track[-1]
    scale = (frame - last_frame) / (last_frame - prev_frame)
    return math.hypot(
        point.x - (last.x + (last.x - prev.x) * scale),
        point.y - (last.y + (last.y - prev.y) * scale),
    )


def _returns_to_path(
    segment: SegmentBall, track: _Track, frame: int, params: BallSolverParams
) -> bool:
    """Can the next confident point bridge this spike along the incoming trajectory?"""
    last_frame, last = track[-1]
    if min(last.confidence, track[-2][1].confidence) < params.path_min_confidence:
        return False
    end = min(segment.end_frame, last_frame + params.max_gap_frames + 1)
    for future in range(frame + 1, end + 1):
        point = segment.points[future - segment.start_frame]
        if point is not None:
            return (
                point.confidence >= params.path_min_confidence
                and math.hypot(point.x - last.x, point.y - last.y)
                <= params.max_jump(future - last_frame)
                and _prediction_error(track, future, point) <= params.path_tolerance
            )
    return False


def _link_detections(segment: SegmentBall, params: BallSolverParams) -> list[_Track]:
    active: list[_Track] = []
    finished: list[_Track] = []
    max_dt = params.max_gap_frames + 1

    for offset, point in enumerate(segment.points):
        if point is None:
            continue
        frame = segment.start_frame + offset
        still_active: list[_Track] = []
        for track in active:
            if frame - track[-1][0] <= max_dt:
                still_active.append(track)
            else:
                finished.append(track)
        active = still_active

        best_track: _Track | None = None
        best_key: tuple[float, int, int] | None = None
        for track in active:
            last_frame, last_pt = track[-1]
            dt = frame - last_frame
            if dt < 1 or dt > max_dt:
                continue
            dist = math.hypot(point.x - last_pt.x, point.y - last_pt.y)
            if dist > params.max_jump(dt):
                continue
            if len(track) >= 2:
                pred_dist = _prediction_error(track, frame, point)
                if (
                    pred_dist > params.path_reject_factor * params.path_tolerance
                    and _returns_to_path(segment, track, frame, params)
                ):
                    continue
            else:
                pred_dist = dist
            key = (pred_dist, dt, -len(track))
            if best_key is None or key < best_key:
                best_key = key
                best_track = track

        if best_track is not None:
            best_track.append((frame, point))
        else:
            active.append([(frame, point)])

    finished.extend(active)
    return finished


def _strip_static_sub_slices(track: _Track, params: BallSolverParams) -> list[_Track]:
    m = len(track)
    if m < params.static_min_detections:
        return [track]

    frames = [f for f, _ in track]
    xs = [p.x for _, p in track]
    ys = [p.y for _, p in track]

    min_x: deque[int] = deque()
    max_x: deque[int] = deque()
    min_y: deque[int] = deque()
    max_y: deque[int] = deque()
    diff = [0] * (m + 1)

    j = -1
    for i in range(m):
        while j + 1 < m:
            nxt = j + 1
            if j < i:
                nx_min = nx_max = xs[nxt]
                ny_min = ny_max = ys[nxt]
            else:
                nx_min = min(xs[min_x[0]], xs[nxt])
                nx_max = max(xs[max_x[0]], xs[nxt])
                ny_min = min(ys[min_y[0]], ys[nxt])
                ny_max = max(ys[max_y[0]], ys[nxt])
            if math.hypot(nx_max - nx_min, ny_max - ny_min) > params.static_max_diameter:
                break
            while min_x and xs[min_x[-1]] >= xs[nxt]:
                min_x.pop()
            min_x.append(nxt)
            while max_x and xs[max_x[-1]] <= xs[nxt]:
                max_x.pop()
            max_x.append(nxt)
            while min_y and ys[min_y[-1]] >= ys[nxt]:
                min_y.pop()
            min_y.append(nxt)
            while max_y and ys[max_y[-1]] <= ys[nxt]:
                max_y.pop()
            max_y.append(nxt)
            j = nxt

        if (
            j - i + 1 >= params.static_min_detections
            and frames[j] - frames[i] + 1 >= params.static_min_span_frames
        ):
            diff[i] += 1
            diff[j + 1] -= 1

        if min_x and min_x[0] == i:
            min_x.popleft()
        if max_x and max_x[0] == i:
            max_x.popleft()
        if min_y and min_y[0] == i:
            min_y.popleft()
        if max_y and max_y[0] == i:
            max_y.popleft()

    kept: _Track = []
    running = 0
    for idx, item in enumerate(track):
        running += diff[idx]
        if running == 0:
            kept.append(item)

    if not kept:
        return []
    sub_tracks: list[_Track] = [[kept[0]]]
    max_dt = params.max_gap_frames + 1
    for item in kept[1:]:
        if item[0] - sub_tracks[-1][-1][0] > max_dt:
            sub_tracks.append([item])
        else:
            sub_tracks[-1].append(item)
    return sub_tracks


def _cluster_within_radius(coords: Sequence[tuple[float, float]], radius: float) -> list[list[int]]:
    """Connected components of indices whose `(x, y)` points lie within `radius` of each other."""
    k = len(coords)
    if k == 0:
        return []
    parent = list(range(k))

    def find(a: int) -> int:
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    def union(a: int, b: int) -> None:
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[rb] = ra

    cells: dict[tuple[int, int], list[int]] = {}
    for pos, (cx, cy) in enumerate(coords):
        key = (math.floor(cx / radius), math.floor(cy / radius))
        cells.setdefault(key, []).append(pos)

    half_plane_offsets = ((0, 0), (0, 1), (1, -1), (1, 0), (1, 1))
    for (gx, gy), bucket in cells.items():
        for dx, dy in half_plane_offsets:
            other = cells.get((gx + dx, gy + dy))
            if other is None:
                continue
            same_cell = dx == 0 and dy == 0
            for a in bucket:
                ax, ay = coords[a]
                for b in other:
                    if same_cell and a >= b:
                        continue
                    if find(a) == find(b):
                        continue
                    if math.hypot(ax - coords[b][0], ay - coords[b][1]) <= radius:
                        union(a, b)

    groups: dict[int, list[int]] = {}
    for pos in range(k):
        groups.setdefault(find(pos), []).append(pos)
    return list(groups.values())


def _drop_recurring_static_spots(tracks: list[_Track], params: BallSolverParams) -> list[_Track]:
    stationary: list[tuple[int, float, float]] = []
    for idx, track in enumerate(tracks):
        xs = [p.x for _, p in track]
        ys = [p.y for _, p in track]
        if math.hypot(max(xs) - min(xs), max(ys) - min(ys)) <= params.static_max_diameter:
            stationary.append((idx, sum(xs) / len(xs), sum(ys) / len(ys)))

    if not stationary:
        return tracks

    dropped: set[int] = set()
    for component in _cluster_within_radius(
        [(cx, cy) for _, cx, cy in stationary], params.static_max_diameter
    ):
        member_indices = [stationary[pos][0] for pos in component]
        total_dets = sum(len(tracks[i]) for i in member_indices)
        min_frame = min(tracks[i][0][0] for i in member_indices)
        max_frame = max(tracks[i][-1][0] for i in member_indices)
        if (
            total_dets >= params.static_min_detections
            and max_frame - min_frame + 1 >= params.static_min_span_frames
        ):
            dropped.update(member_indices)

    if not dropped:
        return tracks
    return [track for idx, track in enumerate(tracks) if idx not in dropped]


def _predict_position(
    track: _Track, frame: int, params: BallSolverParams, *, reverse: bool = False
) -> tuple[float, float, float]:
    """Predicts `(x, y, speed)` at `frame` from the end (`reverse=False`) or start
    (`reverse=True`) of `track`, smoothing velocity across three points when motion is steady."""
    if reverse:
        f1, p1 = track[0]
        f2, p2 = track[1]
        vx = (p2.x - p1.x) / (f2 - f1)
        vy = (p2.y - p1.y) / (f2 - f1)
        if len(track) >= 3:
            f3, p3 = track[2]
            vx1 = (p3.x - p2.x) / (f3 - f2)
            vy1 = (p3.y - p2.y) / (f3 - f2)
            if math.hypot(vx1 - vx, vy1 - vy) <= params.path_tolerance:
                vx = (p3.x - p1.x) / (f3 - f1)
                vy = (p3.y - p1.y) / (f3 - f1)
        dt = frame - f1
        return p1.x + vx * dt, p1.y + vy * dt, math.hypot(vx, vy)

    f1, p1 = track[-2]
    f2, p2 = track[-1]
    vx = (p2.x - p1.x) / (f2 - f1)
    vy = (p2.y - p1.y) / (f2 - f1)
    if len(track) >= 3:
        f0, p0 = track[-3]
        vx0 = (p1.x - p0.x) / (f1 - f0)
        vy0 = (p1.y - p0.y) / (f1 - f0)
        if math.hypot(vx - vx0, vy - vy0) <= params.path_tolerance:
            vx = (p2.x - p0.x) / (f2 - f0)
            vy = (p2.y - p0.y) / (f2 - f0)
    dt = frame - f2
    return p2.x + vx * dt, p2.y + vy * dt, math.hypot(vx, vy)


def _hysteresis_gate(speed: float, dt: int, params: BallSolverParams) -> float:
    dt_scale = 1.0 + 0.35 * (dt - 1)
    return min(
        params.max_jump(dt),
        (params.hysteresis_pred_tolerance + params.hysteresis_speed_factor * speed) * dt_scale,
    )


def _is_static_spot(point: BallPoint, spots: Sequence[tuple[float, float]], radius: float) -> bool:
    return any(math.hypot(point.x - sx, point.y - sy) <= radius for sx, sy in spots)


def _candidate_static_spots(
    candidates: Sequence[Sequence[BallPoint]],
    min_confidence: float,
    params: BallSolverParams,
) -> list[tuple[float, float]]:
    """Centers of stationary clusters recurring across candidate peaks above `min_confidence`.

    Only clusters with at least two nearby-frame detections at the same pixel contribute, so a
    moving ball crossing the same court pixel multiple times during a rally is never flagged.
    """
    max_dt = params.max_gap_frames + 1
    diam = params.static_max_diameter
    # Active stationary runs: [sum_x, sum_y, count, first_offset, last_offset]
    active: list[list[float]] = []
    runs: list[tuple[float, float, int, int, int]] = []

    for offset, frame_cands in enumerate(candidates):
        still_active: list[list[float]] = []
        for run in active:
            if offset - int(run[4]) <= max_dt:
                still_active.append(run)
            elif int(run[2]) >= 2 and run[4] > run[3]:
                cnt = int(run[2])
                runs.append((run[0] / cnt, run[1] / cnt, cnt, int(run[3]), int(run[4])))
        active = still_active

        used: set[int] = set()
        for cand in frame_cands:
            if cand.confidence <= min_confidence:
                continue
            best_idx = -1
            best_dist = diam + 1.0
            for idx, run in enumerate(active):
                if idx in used:
                    continue
                cnt = run[2]
                dist = math.hypot(cand.x - run[0] / cnt, cand.y - run[1] / cnt)
                if dist <= diam and dist < best_dist:
                    best_dist = dist
                    best_idx = idx
            if best_idx >= 0:
                run = active[best_idx]
                run[0] += cand.x
                run[1] += cand.y
                run[2] += 1.0
                run[4] = float(offset)
                used.add(best_idx)
            else:
                active.append([cand.x, cand.y, 1.0, float(offset), float(offset)])
                used.add(len(active) - 1)

    for run in active:
        if int(run[2]) >= 2 and run[4] > run[3]:
            cnt = int(run[2])
            runs.append((run[0] / cnt, run[1] / cnt, cnt, int(run[3]), int(run[4])))

    if not runs:
        return []

    spots: list[tuple[float, float]] = []
    for members in _cluster_within_radius([(r[0], r[1]) for r in runs], diam):
        total_dets = sum(runs[m][2] for m in members)
        min_offset = min(runs[m][3] for m in members)
        max_offset = max(runs[m][4] for m in members)
        if (
            total_dets >= params.static_min_detections
            and max_offset - min_offset + 1 >= params.static_min_span_frames
        ):
            sx = sum(runs[m][0] * runs[m][2] for m in members) / total_dets
            sy = sum(runs[m][1] * runs[m][2] for m in members) / total_dets
            spots.append((sx, sy))
    return spots


def _returns_to_path_primary(
    primary: Sequence[BallPoint | None],
    start_frame: int,
    track: _Track,
    frame: int,
    params: BallSolverParams,
) -> bool:
    """Matches `_returns_to_path` on the primary-peak stream."""
    last_frame, last = track[-1]
    if min(last.confidence, track[-2][1].confidence) < params.path_min_confidence:
        return False
    end_frame = start_frame + len(primary) - 1
    end = min(end_frame, last_frame + params.max_gap_frames + 1)
    for future in range(frame + 1, end + 1):
        point = primary[future - start_frame]
        if point is not None:
            return (
                point.confidence >= params.path_min_confidence
                and math.hypot(point.x - last.x, point.y - last.y)
                <= params.max_jump(future - last_frame)
                and _prediction_error(track, future, point) <= params.path_tolerance
            )
    return False


def _has_on_path_alt_and_primary_return(
    candidates: Sequence[Sequence[BallPoint]],
    primary: Sequence[BallPoint | None],
    start_frame: int,
    track: _Track,
    frame: int,
    p0: BallPoint,
    high_threshold: float,
    params: BallSolverParams,
    static_spots: Sequence[tuple[float, float]],
) -> bool:
    """Rejects an off-path primary spike when a non-static runner-up peak sits directly on the
    incoming trajectory and a primary peak returns to the trajectory shortly after.

    Weak runner-ups (`<= high_threshold`) only trigger when `p0` itself is below
    `path_min_confidence` and the runner-up exceeds half `high_threshold`, so a faint noise speck
    never overrules a confident primary ball at a sharp turn.
    """
    last_frame, last = track[-1]
    jump_now = params.max_jump(frame - last_frame)
    frame_cands = candidates[frame - start_frame]
    allow_weak = (
        params.hysteresis_min_confidence < high_threshold
        and p0.confidence < params.path_min_confidence
    )
    min_alt_conf = (
        max(params.hysteresis_min_confidence, 0.5 * high_threshold)
        if allow_weak
        else high_threshold
    )
    has_alt = any(
        pt.confidence > min_alt_conf
        and not _is_static_spot(pt, static_spots, params.static_max_diameter)
        and math.hypot(pt.x - last.x, pt.y - last.y) <= jump_now
        and _prediction_error(track, frame, pt) <= params.path_tolerance
        for pt in frame_cands[1:]
    )
    if not has_alt:
        return False
    end_frame = start_frame + len(primary) - 1
    end = min(end_frame, last_frame + params.max_gap_frames + 1)
    for future in range(frame + 1, end + 1):
        pt = primary[future - start_frame]
        if pt is not None:
            return (
                math.hypot(pt.x - last.x, pt.y - last.y) <= params.max_jump(future - last_frame)
                and _prediction_error(track, future, pt) <= params.path_tolerance
            )
    return False


def _link_strong_candidates(
    start_frame: int,
    candidates: Sequence[Sequence[BallPoint]],
    high_threshold: float,
    params: BallSolverParams,
    static_spots: Sequence[tuple[float, float]],
) -> list[_Track]:
    """Primary-first Top-K linking.

    Primary detections (`candidates[offset][0] > high_threshold`) link and seed tracks identically
    to single-peak linking. Strong secondary peaks (`candidates[offset][1:] > high_threshold`)
    never seed independent tracks — preventing lower-confidence background clutter from winning
    overlap resolution — and instead only rescue existing moving tracks (`len >= 2`) tightly on
    their predicted path when the primary peak missed, jumped off-path, or sat on a static spot.
    """
    primary: list[BallPoint | None] = [
        frame_cands[0] if frame_cands and frame_cands[0].confidence > high_threshold else None
        for frame_cands in candidates
    ]
    secondaries: list[list[BallPoint]] = [
        [pt for pt in frame_cands[1:] if pt.confidence > high_threshold]
        for frame_cands in candidates
    ]
    active: list[_Track] = []
    finished: list[_Track] = []
    max_dt = params.max_gap_frames + 1

    for offset, (p0, secs) in enumerate(zip(primary, secondaries, strict=True)):
        if p0 is None and not secs:
            continue
        frame = start_frame + offset
        still_active: list[_Track] = []
        for track in active:
            if frame - track[-1][0] <= max_dt:
                still_active.append(track)
            else:
                finished.append(track)
        active = still_active

        updated_tracks: set[int] = set()
        if p0 is not None:
            p0_is_static = _is_static_spot(p0, static_spots, params.static_max_diameter)
            best_idx: int | None = None
            best_key: tuple[float, int, int] | None = None
            for t_idx, track in enumerate(active):
                last_frame, last_pt = track[-1]
                dt = frame - last_frame
                if dt < 1 or dt > max_dt:
                    continue
                dist = math.hypot(p0.x - last_pt.x, p0.y - last_pt.y)
                if dist > params.max_jump(dt):
                    continue
                if len(track) >= 2:
                    pred_dist = _prediction_error(track, frame, p0)
                    if pred_dist > params.path_reject_factor * params.path_tolerance and (
                        _returns_to_path_primary(primary, start_frame, track, frame, params)
                        or _has_on_path_alt_and_primary_return(
                            candidates,
                            primary,
                            start_frame,
                            track,
                            frame,
                            p0,
                            high_threshold,
                            params,
                            static_spots,
                        )
                    ):
                        continue
                    if (
                        p0_is_static
                        and pred_dist > params.path_tolerance
                        and any(
                            not _is_static_spot(s, static_spots, params.static_max_diameter)
                            and _prediction_error(track, frame, s) <= params.path_tolerance
                            for s in secs
                        )
                    ):
                        continue
                else:
                    pred_dist = dist
                key = (pred_dist, dt, -len(track))
                if best_key is None or key < best_key:
                    best_key = key
                    best_idx = t_idx

            if best_idx is not None:
                active[best_idx].append((frame, p0))
                updated_tracks.add(best_idx)
            else:
                active.append([(frame, p0)])
                updated_tracks.add(len(active) - 1)

        if secs:
            sec_edges: list[tuple[tuple[float, int, int, float], int, int]] = []
            for t_idx, track in enumerate(active):
                if t_idx in updated_tracks or len(track) < 2:
                    continue
                last_frame, last_pt = track[-1]
                dt = frame - last_frame
                if dt < 1 or dt > max_dt:
                    continue
                jump = params.max_jump(dt)
                x_pred, y_pred, speed = _predict_position(track, frame, params, reverse=False)
                gate = _hysteresis_gate(speed, dt, params)
                for c_idx, cand in enumerate(secs):
                    if _is_static_spot(cand, static_spots, params.static_max_diameter):
                        continue
                    if math.hypot(cand.x - last_pt.x, cand.y - last_pt.y) > jump:
                        continue
                    pred_err = math.hypot(cand.x - x_pred, cand.y - y_pred)
                    if pred_err > gate:
                        continue
                    sec_edges.append(((pred_err, dt, -len(track), -cand.confidence), t_idx, c_idx))
            sec_edges.sort(key=lambda item: item[0])
            used_secs: set[int] = set()
            for _, t_idx, c_idx in sec_edges:
                if t_idx in updated_tracks or c_idx in used_secs:
                    continue
                active[t_idx].append((frame, secs[c_idx]))
                updated_tracks.add(t_idx)
                used_secs.add(c_idx)

    finished.extend(active)
    return finished


_BRIDGE_PRED_WEIGHT = 0.6
_BRIDGE_WEAK_CONF_WEIGHT = 0.25
_BRIDGE_TURN_PENALTY = 2.0
_SMOOTH_INTERP_SNAP_TOLERANCE = 0.006
"""Maximum normalised deviation from linear interpolation (~3 px) when snapping a smooth short
gap onto a real sub-threshold peak, keeping it strictly inside the 4 px hit radius."""


def _bridge_gate(speed: float, dt: int, params: BallSolverParams) -> float:
    dt_scale = 1.0 + 0.55 * (dt - 1)
    return min(
        params.max_jump(dt),
        (params.hysteresis_pred_tolerance + params.hysteresis_speed_factor * speed) * dt_scale,
    )


def _viterbi_bridge(
    left_track: _Track,
    right_track: _Track,
    candidates: Sequence[Sequence[BallPoint]],
    start_frame: int,
    high_threshold: float,
    params: BallSolverParams,
    static_spots: Sequence[tuple[float, float]],
    *,
    allow_turn: bool = True,
) -> _Track | None:
    """Finds the lowest-cost kinematically valid chain of non-static candidate peaks strictly
    between `left_track[-1]` and `right_track[0]`, allowing multi-frame blind holes (`dt <=
    max_gap_frames + 1`) and at most one localized impact turn (`dt <= 2`) inside the gap."""
    if len(left_track) < 2 or len(right_track) < 2:
        return None
    f_a, p_a = left_track[-1]
    f_b, p_b = right_track[0]
    gap = f_b - f_a - 1
    if gap < 1 or gap > params.hysteresis_max_bridge_steps:
        return None

    nodes: list[tuple[int, BallPoint]] = [(f_a, p_a)]
    for frame in range(f_a + 1, f_b):
        max_from_a = params.max_step_per_frame * (frame - f_a)
        max_to_b = params.max_step_per_frame * (f_b - frame)
        for cand in candidates[frame - start_frame]:
            if cand.confidence <= params.hysteresis_min_confidence:
                continue
            if cand.confidence <= high_threshold and _is_static_spot(
                cand, static_spots, params.static_max_diameter
            ):
                continue
            if (
                math.hypot(cand.x - p_a.x, cand.y - p_a.y) > max_from_a
                or math.hypot(cand.x - p_b.x, cand.y - p_b.y) > max_to_b
            ):
                continue
            nodes.append((frame, cand))
    if len(nodes) == 1:
        return None
    end_idx = len(nodes)
    nodes.append((f_b, p_b))

    max_dt = params.max_gap_frames + 1
    # Outgoing velocity of right_track, used to verify the bridge arrives aligned with right_track.
    f_b1, p_b1 = right_track[1]
    rx_v = (p_b1.x - p_b.x) / (f_b1 - f_b)
    ry_v = (p_b1.y - p_b.y) / (f_b1 - f_b)
    r_speed = math.hypot(rx_v, ry_v)

    # Virtual predecessor node -1 encodes left_track's incoming velocity into node 0 (START).
    in_x, in_y, in_speed = _predict_position(left_track, f_a - 1, params, reverse=False)
    virt_prev = (f_a - 1, BallPoint(in_x, in_y, p_a.confidence))

    # DP state: (prev_idx, curr_idx, turns_used) -> (cost, back_prev_idx, back_turns)
    dp: dict[tuple[int, int, int], tuple[float, int, int]] = {(-1, 0, 0): (0.0, -1, 0)}
    by_curr: dict[int, list[tuple[int, int]]] = {0: [(-1, 0)]}

    for v in range(end_idx):
        states = by_curr.get(v)
        if not states:
            continue
        f_v, p_v = nodes[v]
        for w in range(v + 1, end_idx + 1):
            f_w, p_w = nodes[w]
            dt = f_w - f_v
            if dt <= 0:
                continue
            if dt > max_dt:
                break
            if v == 0 and w == end_idx:
                continue
            if math.hypot(p_w.x - p_v.x, p_w.y - p_v.y) > params.max_jump(dt):
                continue

            if w == end_idx or p_w.confidence > high_threshold:
                conf_pen = 0.0
            else:
                conf_pen = _BRIDGE_WEAK_CONF_WEIGHT * max(
                    0.0, 1.0 - p_w.confidence / high_threshold
                )
            miss_pen = float(dt - 1)

            for u, turns in states:
                base_cost = dp[(u, v, turns)][0]
                if u == -1:
                    f_u, p_u = virt_prev
                    speed = in_speed
                else:
                    f_u, p_u = nodes[u]
                    dt_prev = f_v - f_u
                    speed = math.hypot(p_v.x - p_u.x, p_v.y - p_u.y) / dt_prev
                dt_prev = f_v - f_u
                x_pred = p_v.x + (p_v.x - p_u.x) / dt_prev * dt
                y_pred = p_v.y + (p_v.y - p_u.y) / dt_prev * dt
                pred_err = math.hypot(p_w.x - x_pred, p_w.y - y_pred)
                gate = _bridge_gate(speed, dt, params)

                if pred_err <= gate:
                    new_turns = turns
                    step_cost = _BRIDGE_PRED_WEIGHT * (pred_err / max(gate, 1e-6))
                elif allow_turn and turns == 0 and dt <= 2:
                    new_turns = 1
                    step_cost = _BRIDGE_TURN_PENALTY
                else:
                    continue

                if w == end_idx:
                    # Verify final step aligns with right_track's outgoing velocity.
                    x_bwd = p_b.x - rx_v * dt
                    y_bwd = p_b.y - ry_v * dt
                    exit_err = math.hypot(p_v.x - x_bwd, p_v.y - y_bwd)
                    exit_gate = _bridge_gate(r_speed, dt, params)
                    if exit_err <= exit_gate:
                        step_cost += _BRIDGE_PRED_WEIGHT * (exit_err / max(exit_gate, 1e-6))
                    elif allow_turn and new_turns == 0 and dt <= 2:
                        new_turns = 1
                        step_cost += _BRIDGE_TURN_PENALTY
                    else:
                        continue

                total = base_cost + step_cost + miss_pen + conf_pen
                key = (v, w, new_turns)
                prev_best = dp.get(key)
                if prev_best is None or total < prev_best[0]:
                    if prev_best is None:
                        by_curr.setdefault(w, []).append((v, new_turns))
                    dp[key] = (total, u, turns)

    best_end_key: tuple[int, int, int] | None = None
    best_end_cost = math.inf
    for prev_v, turns in by_curr.get(end_idx, ()):
        cost = dp[(prev_v, end_idx, turns)][0]
        if cost < best_end_cost:
            best_end_cost = cost
            best_end_key = (prev_v, end_idx, turns)
    if best_end_key is None:
        return None

    # Reconstruct interior nodes strictly between node 0 and end_idx.
    path_indices: list[int] = []
    u, v, turns = best_end_key
    while u > 0:
        path_indices.append(u)
        _, prev_u, prev_turns = dp[(u, v, turns)]
        u, v, turns = prev_u, u, prev_turns
    path_indices.reverse()
    bridge = [nodes[idx] for idx in path_indices]
    if not bridge:
        return None

    # Require minimal real peak support on longer gaps so a lone faint speck never bridges a chasm.
    if gap >= 6 and len(bridge) == 1 and bridge[0][1].confidence < 0.5 * high_threshold:
        return None
    if gap >= 10 and (len(bridge) < 2 or len(bridge) / gap < 0.20):
        return None
    return bridge


def _fill_interior_gaps(
    track: _Track,
    candidates: Sequence[Sequence[BallPoint]],
    start_frame: int,
    high_threshold: float,
    params: BallSolverParams,
    static_spots: Sequence[tuple[float, float]],
) -> _Track:
    """Preserves linear interpolation across smooth short gaps (only snapping to peaks within
    `_SMOOTH_INTERP_SNAP_TOLERANCE` and `>= 0.5 * high_threshold`), while running `_viterbi_bridge`
    on corner gaps where incoming and outgoing velocities diverge sharply from the chord."""
    if len(track) < 2:
        return track
    filled: _Track = [track[0]]
    for idx in range(len(track) - 1):
        f_a, p_a = track[idx]
        f_b, p_b = track[idx + 1]
        gap = f_b - f_a - 1
        if gap >= 1:
            left_seed = filled
            right_seed = track[idx + 1 :]
            is_corner = False
            if len(left_seed) >= 2:
                xl, yl, _ = _predict_position(left_seed, f_b, params, reverse=False)
                if (
                    math.hypot(p_b.x - xl, p_b.y - yl)
                    > params.path_reject_factor * params.path_tolerance
                ):
                    is_corner = True
            if not is_corner and len(right_seed) >= 2:
                xr, yr, _ = _predict_position(right_seed, f_a, params, reverse=True)
                if (
                    math.hypot(p_a.x - xr, p_a.y - yr)
                    > params.path_reject_factor * params.path_tolerance
                ):
                    is_corner = True

            if is_corner and len(left_seed) >= 2 and len(right_seed) >= 2:
                bridge = _viterbi_bridge(
                    left_seed,
                    right_seed,
                    candidates,
                    start_frame,
                    high_threshold,
                    params,
                    static_spots,
                    allow_turn=True,
                )
                if bridge:
                    filled.extend(bridge)
            else:
                span = f_b - f_a
                min_snap_conf = max(params.hysteresis_min_confidence, 0.5 * high_threshold)
                for frame in range(f_a + 1, f_b):
                    alpha = (frame - f_a) / span
                    xi = p_a.x + alpha * (p_b.x - p_a.x)
                    yi = p_a.y + alpha * (p_b.y - p_a.y)
                    best_pt: BallPoint | None = None
                    best_key: tuple[float, float] | None = None
                    for cand in candidates[frame - start_frame]:
                        if cand.confidence <= min_snap_conf:
                            continue
                        if cand.confidence <= high_threshold and _is_static_spot(
                            cand, static_spots, params.static_max_diameter
                        ):
                            continue
                        err = math.hypot(cand.x - xi, cand.y - yi)
                        if err > _SMOOTH_INTERP_SNAP_TOLERANCE:
                            continue
                        key = (err, -cand.confidence)
                        if best_key is None or key < best_key:
                            best_key = key
                            best_pt = cand
                    if best_pt is not None:
                        filled.append((frame, best_pt))
        filled.append((f_b, p_b))
    return filled


def _extend_short_tail(
    track: _Track,
    candidates: Sequence[Sequence[BallPoint]],
    start_frame: int,
    high_threshold: float,
    params: BallSolverParams,
    static_spots: Sequence[tuple[float, float]],
    *,
    reverse: bool,
    limit_frame: int,
) -> _Track:
    """Extends an unanchored track end by up to `hysteresis_max_tail_steps` contiguous (`dt == 1`)
    non-static sub-threshold peaks within the tight prediction gate."""
    max_tail = max(0, params.hysteresis_max_tail_steps)
    if len(track) < 2 or max_tail == 0:
        return []
    direction = -1 if reverse else 1
    buf: _Track = list(track)
    added: _Track = []
    for _ in range(max_tail):
        anchor_frame, anchor_pt = buf[0] if reverse else buf[-1]
        frame = anchor_frame + direction
        if (reverse and frame < limit_frame) or (not reverse and frame > limit_frame):
            break
        x_pred, y_pred, speed = _predict_position(buf, frame, params, reverse=reverse)
        gate = _hysteresis_gate(speed, 1, params)
        jump = params.max_jump(1)
        best_pt: BallPoint | None = None
        best_key: tuple[float, float] | None = None
        for cand in candidates[frame - start_frame]:
            if cand.confidence <= params.hysteresis_min_confidence:
                continue
            if cand.confidence <= high_threshold and _is_static_spot(
                cand, static_spots, params.static_max_diameter
            ):
                continue
            if math.hypot(cand.x - anchor_pt.x, cand.y - anchor_pt.y) > jump:
                continue
            err = math.hypot(cand.x - x_pred, cand.y - y_pred)
            if err > gate:
                continue
            key = (err, -cand.confidence)
            if best_key is None or key < best_key:
                best_key = key
                best_pt = cand
        if best_pt is None:
            break
        added.append((frame, best_pt))
        if reverse:
            buf.insert(0, (frame, best_pt))
        else:
            buf.append((frame, best_pt))
    if reverse:
        added.reverse()
    return added


def _stitch_adjacent_with_viterbi(
    tracks: list[_Track],
    candidates: Sequence[Sequence[BallPoint]],
    start_frame: int,
    high_threshold: float,
    params: BallSolverParams,
    static_spots: Sequence[tuple[float, float]],
) -> list[_Track]:
    """Bridges adjacent non-overlapping tracks using `_viterbi_bridge`, merging connected pairs
    into a single continuous track without ever modifying or dropping existing anchor points."""
    if len(tracks) < 2:
        return list(tracks)
    merged: list[_Track] = [list(tracks[0])]
    for nxt in tracks[1:]:
        cur = merged[-1]
        bridge = _viterbi_bridge(
            cur, nxt, candidates, start_frame, high_threshold, params, static_spots
        )
        if bridge is not None:
            cur.extend(bridge)
            cur.extend(nxt)
        else:
            merged.append(list(nxt))
    return merged


def _bridge_resolved_tracks(
    accepted: list[_Track],
    non_static: list[_Track],
    candidates: Sequence[Sequence[BallPoint]],
    start_frame: int,
    high_threshold: float,
    params: BallSolverParams,
    static_spots: Sequence[tuple[float, float]],
) -> list[_Track]:
    """Post-resolve hysteresis pass over already-accepted primary-first Top-K tracks:
    1. Fills corner interior gaps without disturbing smooth linear interpolation.
    2. Bridges adjacent accepted tracks across `<= hysteresis_max_bridge_steps` gaps via Viterbi.
    3. Rescues non-overlapping 2-point strong stubs that bridge smoothly into an accepted track
       or another 2-point stub (`strong_count >= min_track_detections`).
    4. Optionally appends short contiguous (`dt == 1`) tails up to `hysteresis_max_tail_steps`.
    """
    end_frame = start_frame + len(candidates) - 1
    tracks = [
        _fill_interior_gaps(t, candidates, start_frame, high_threshold, params, static_spots)
        for t in accepted
    ]
    tracks = _stitch_adjacent_with_viterbi(
        tracks, candidates, start_frame, high_threshold, params, static_spots
    )

    # Collect non-overlapping 2-point strong stubs outside all bridged accepted spans.
    accepted_spans = [(t[0][0], t[-1][0]) for t in tracks]
    raw_stubs = [
        t
        for t in non_static
        if 2 <= _strong_count(t, high_threshold) < params.min_track_detections
        and not any(s <= t[-1][0] and t[0][0] <= e for s, e in accepted_spans)
    ]
    raw_stubs.sort(key=lambda t: (sum(p.confidence for _, p in t), -t[0][0]), reverse=True)
    stubs: list[_Track] = []
    stub_spans: list[tuple[int, int]] = []
    for stub in raw_stubs:
        if any(s <= stub[-1][0] and stub[0][0] <= e for s, e in stub_spans):
            continue
        stubs.append(stub)
        stub_spans.append((stub[0][0], stub[-1][0]))

    if stubs:
        combined = sorted(tracks + stubs, key=lambda t: t[0][0])
        combined = _stitch_adjacent_with_viterbi(
            combined, candidates, start_frame, high_threshold, params, static_spots
        )
        tracks = [
            t for t in combined if _strong_count(t, high_threshold) >= params.min_track_detections
        ]

    if params.hysteresis_max_tail_steps > 0 and tracks:
        extended: list[_Track] = []
        for idx, track in enumerate(tracks):
            lo = extended[-1][-1][0] + 1 if extended else start_frame
            hi = tracks[idx + 1][0][0] - 1 if idx + 1 < len(tracks) else end_frame
            prefix = _extend_short_tail(
                track,
                candidates,
                start_frame,
                high_threshold,
                params,
                static_spots,
                reverse=True,
                limit_frame=lo,
            )
            suffix = _extend_short_tail(
                track,
                candidates,
                start_frame,
                high_threshold,
                params,
                static_spots,
                reverse=False,
                limit_frame=hi,
            )
            extended.append(prefix + track + suffix)
        tracks = extended

    return tracks


def _strong_count(track: _Track, high_threshold: float | None) -> int:
    if high_threshold is None:
        return len(track)
    return sum(p.confidence > high_threshold for _, p in track)


def _resolve_overlaps(
    tracks: list[_Track],
    params: BallSolverParams,
    *,
    high_threshold: float | None = None,
) -> list[_Track]:
    ordered = sorted(
        tracks,
        key=lambda t: (
            _strong_count(t, high_threshold),
            len(t),
            sum(p.confidence for _, p in t),
            -t[0][0],
        ),
        reverse=True,
    )
    accepted: list[_Track] = []
    accepted_spans: list[tuple[int, int]] = []
    max_dt = params.max_gap_frames + 1

    for track in ordered:
        remaining = [
            item
            for item in track
            if not any(start <= item[0] <= end for start, end in accepted_spans)
        ]
        if _strong_count(remaining, high_threshold) < params.min_track_detections:
            continue

        sub_tracks: list[_Track] = [[remaining[0]]]
        for item in remaining[1:]:
            prev_frame = sub_tracks[-1][-1][0]
            curr_frame = item[0]
            if curr_frame - prev_frame > max_dt or any(
                prev_frame < start and end < curr_frame for start, end in accepted_spans
            ):
                sub_tracks.append([item])
            else:
                sub_tracks[-1].append(item)

        for sub in sub_tracks:
            if _strong_count(sub, high_threshold) >= params.min_track_detections:
                accepted.append(sub)
                accepted_spans.append((sub[0][0], sub[-1][0]))

    accepted.sort(key=lambda t: t[0][0])
    return accepted


def _project_to_court(
    court_mapping: CourtMapping | None, frame: int, x: float, y: float
) -> CourtPoint | None:
    if court_mapping is None:
        return None
    homography = court_mapping.at(frame)
    if homography is None:
        return None
    court_point = homography.to_court(ImagePoint(x, y))
    if court_point is None or not (math.isfinite(court_point.x) and math.isfinite(court_point.y)):
        return None
    return court_point


def _drop_static(tracks: Sequence[_Track], params: BallSolverParams) -> list[_Track]:
    split: list[_Track] = []
    for track in tracks:
        split.extend(_strip_static_sub_slices(track, params))
    return _drop_recurring_static_spots(split, params)


def _speed(before: tuple[int, BallPoint], after: tuple[int, BallPoint]) -> float:
    """Image widths per frame between two detections."""
    (f0, p0), (f1, p1) = before, after
    return math.hypot(p1.x - p0.x, (p1.y - p0.y) * HEIGHT_OVER_WIDTH) / (f1 - f0)


def _weak_stretches(
    accepted: Sequence[_Track],
    candidates: Sequence[Sequence[BallPoint]],
    start_frame: int,
    params: BallSolverParams,
    static_spots: Sequence[tuple[float, float]],
) -> list[_Track]:
    """Moving stretches of weak detections in the gaps between `accepted` tracks, longest first,
    split wherever the ball would have to exceed `weak_stretch_max_step`."""
    spans = [(t[0][0], t[-1][0]) for t in accepted]
    uncovered = [
        () if any(s <= frame <= e for s, e in spans) else peaks
        for frame, peaks in enumerate(candidates, start=start_frame)
    ]
    linked = _link_strong_candidates(
        start_frame, uncovered, params.hysteresis_min_confidence, params, static_spots
    )
    stretches: list[_Track] = []
    for track in _drop_static(linked, params):
        stretch = [track[0]]
        for item in track[1:]:
            last = stretch[-1]
            if _speed(last, item) > params.weak_stretch_max_step or any(
                last[0] < s < item[0] for s, _ in spans
            ):
                stretches.append(stretch)
                stretch = []
            stretch.append(item)
        stretches.append(stretch)
    return sorted(
        (s for s in stretches if len(s) >= params.min_track_detections),
        key=lambda s: (len(s), sum(p.confidence for _, p in s)),
        reverse=True,
    )


def _add_weak_stretches(
    accepted: list[_Track],
    candidates: Sequence[Sequence[BallPoint]],
    start_frame: int,
    params: BallSolverParams,
    static_spots: Sequence[tuple[float, float]],
) -> list[_Track]:
    """Fills gaps between `accepted` tracks with stretches of weak detections that the ball could
    have flown: near a hit the model often sees it but is unsure.

    A stretch counts only between two tracks, when the ball could reach it from the one before and
    get from it to the one after, and when it carries straight on from at least one of them. It
    then joins each track within `max_gap_frames`. No accepted detection moves or goes.
    """
    tracks = sorted(accepted, key=lambda t: t[0][0])
    for stretch in _weak_stretches(tracks, candidates, start_frame, params, static_spots):
        first, last = stretch[0], stretch[-1]
        idx = sum(t[0][0] < first[0] for t in tracks)
        if idx == 0 or idx == len(tracks):
            continue
        before, after = tracks[idx - 1], tracks[idx]
        if before[-1][0] >= first[0] or last[0] >= after[0][0]:
            continue
        speeds = _speed(before[-1], first), _speed(last, after[0])
        if max(speeds) > params.weak_stretch_max_step:
            continue
        near = (
            first[0] - before[-1][0] - 1 <= params.max_gap_frames,
            after[0][0] - last[0] - 1 <= params.max_gap_frames,
        )
        if not any(
            is_near and speed <= params.weak_stretch_max_join_step
            for is_near, speed in zip(near, speeds, strict=True)
        ):
            continue
        lo, hi = idx, idx
        joined = stretch
        if near[0]:
            lo, joined = idx - 1, before + joined
        if near[1]:
            hi, joined = idx + 1, joined + after
        tracks[lo:hi] = [joined]
    return tracks


def _choose_best_path(
    accepted: Sequence[_Track],
    candidates: Sequence[Sequence[BallPoint]],
    start_frame: int,
    high_threshold: float,
    params: BallSolverParams,
    static_spots: Sequence[tuple[float, float]],
) -> list[_Track]:
    """Takes the best path through the candidate peaks wherever `accepted` tracks the ball, and
    across the short gaps between those tracks. A detection stays where the path passes it by."""
    tracked = {frame: point for track in accepted for frame, point in track}
    if not tracked:
        return list(accepted)
    frames = range(start_frame, start_frame + len(candidates))
    peaks = [
        [
            p
            for p in frame_peaks
            if p.confidence > params.hysteresis_min_confidence
            and (
                p.confidence > high_threshold
                or not _is_static_spot(p, static_spots, params.static_max_diameter)
            )
        ]
        for frame_peaks in candidates
    ]
    path = surest_along(
        peaks,
        choose_path(
            peaks,
            [tracked.get(frame) for frame in frames],
            max_gap_frames=params.max_gap_frames,
            max_step_per_frame=params.max_step_per_frame,
            max_gap_jump=params.max_gap_jump,
            min_confidence=params.hysteresis_min_confidence,
        ),
        max_gap_frames=params.max_gap_frames,
        min_confidence=high_threshold,
    )

    ordered = sorted(tracked)
    chosen = {ordered[-1]: path[ordered[-1] - start_frame]}
    for before, after in pairwise(ordered):
        if after - before - 1 <= params.hysteresis_max_bridge_steps:
            chosen |= {frame: path[frame - start_frame] for frame in range(before, after)}
        else:
            chosen[before] = path[before - start_frame]
    points = {frame: point for frame, point in chosen.items() if point is not None}
    used = sorted(points)
    for frame, point in tracked.items():
        # Inside a short skip the path knows better: that is how it leaves a paddle behind.
        idx = bisect_left(used, frame)
        skipped = 0 < idx < len(used) and used[idx] - used[idx - 1] - 1 <= params.max_gap_frames
        if frame not in points and not skipped:
            points[frame] = point

    tracks: list[_Track] = []
    for frame in sorted(points):
        point = points[frame]
        if tracks:
            last_frame, last = tracks[-1][-1]
            dt = frame - last_frame
            if dt <= params.max_gap_frames + 1 and math.hypot(
                point.x - last.x, point.y - last.y
            ) <= params.max_jump(dt):
                tracks[-1].append((frame, point))
                continue
        tracks.append([(frame, point)])
    return tracks


def solve_segment_ball(
    segment: SegmentBall,
    court_mapping: CourtMapping | None = None,
    *,
    camera_view: CameraView = CameraView.MAIN,
    params: BallSolverParams | None = None,
    candidates: Sequence[Sequence[BallPoint]] | None = None,
    high_threshold: float | None = None,
) -> SolvedBallSegment:
    """Builds Layer 2 ball tracks for one Play Segment from its Layer 1 detections. `params`
    replaces the Camera View's own thresholds, to compare solvers on the same detections.

    When `candidates` (per-frame top-K heatmap peaks) and `high_threshold` are provided, primary
    linking uses all strong peaks above `high_threshold` (with secondary peaks rescuing off-path
    frames without spawning rival tracks), then bridges gaps between resolved tracks via Viterbi
    kinematic hysteresis while requiring at least `params.min_track_detections` strong detections
    per surviving track, one of them reaching `params.min_track_confidence`. Weak detections then
    fill the gaps between those tracks where the ball could have flown that way. Last, the best
    path through all the peaks replaces any that only looked surest on their own frame, such as a
    paddle beside the ball. `solve_layer1` calls it that way; without `candidates` it is the older
    single-peak solver, kept so `cloud/ball_diagnosis.py` can compare the two.
    """
    params = params or SOLVER_PARAMS.get(camera_view)
    if params is None:
        raise ValueError(f"Ball tracking is not supported for Camera View {camera_view.value!r}")
    n = segment.end_frame - segment.start_frame + 1
    if n <= 0:
        return SolvedBallSegment(segment.start_frame, segment.end_frame, ())

    if candidates is not None:
        if high_threshold is None:
            raise ValueError("high_threshold is required when candidates are supplied")
        if len(candidates) != n:
            raise ValueError(
                f"candidates length {len(candidates)} does not match segment length {n}"
            )
        static_spots = _candidate_static_spots(
            candidates, min(high_threshold, params.hysteresis_min_confidence), params
        )
        linked = _link_strong_candidates(
            segment.start_frame, candidates, high_threshold, params, static_spots
        )
        non_static = _drop_static(linked, params)
        surviving = [
            track
            for track in non_static
            if _strong_count(track, high_threshold) >= params.min_track_detections
        ]
        accepted = _resolve_overlaps(surviving, params, high_threshold=high_threshold)
        if params.hysteresis_min_confidence < high_threshold:
            accepted = _bridge_resolved_tracks(
                accepted,
                non_static,
                candidates,
                segment.start_frame,
                high_threshold,
                params,
                static_spots,
            )
        # After bridging, so weak detections that join a confident track are kept.
        accepted = [
            track
            for track in accepted
            if max(p.confidence for _, p in track) >= params.min_track_confidence
        ]
        accepted = _add_weak_stretches(
            accepted, candidates, segment.start_frame, params, static_spots
        )
        accepted = _choose_best_path(
            accepted, candidates, segment.start_frame, high_threshold, params, static_spots
        )
    else:
        if not segment.points:
            return SolvedBallSegment(segment.start_frame, segment.end_frame, (None,) * n)
        linked = _link_detections(segment, params)
        non_static = _drop_static(linked, params)
        surviving = [track for track in non_static if len(track) >= params.min_track_detections]
        accepted = _resolve_overlaps(surviving, params)

    out: list[TrackedBallPoint | None] = [None] * n
    for track_id, track in enumerate(accepted, start=1):
        for idx, (frame, pt) in enumerate(track):
            out[frame - segment.start_frame] = TrackedBallPoint(
                x=pt.x,
                y=pt.y,
                confidence=pt.confidence,
                interpolated=False,
                court_point=_project_to_court(court_mapping, frame, pt.x, pt.y),
                track_id=track_id,
            )
            if idx + 1 >= len(track):
                continue
            next_frame, next_pt = track[idx + 1]
            gap = next_frame - frame - 1
            if 1 <= gap <= params.max_gap_frames:
                span = next_frame - frame
                for step in range(1, span):
                    alpha = step / span
                    interp_frame = frame + step
                    xi = min(1.0, max(0.0, pt.x + alpha * (next_pt.x - pt.x)))
                    yi = min(1.0, max(0.0, pt.y + alpha * (next_pt.y - pt.y)))
                    ci = min(
                        1.0,
                        max(0.0, pt.confidence + alpha * (next_pt.confidence - pt.confidence)),
                    )
                    out[interp_frame - segment.start_frame] = TrackedBallPoint(
                        x=xi,
                        y=yi,
                        confidence=ci,
                        interpolated=True,
                        court_point=_project_to_court(court_mapping, interp_frame, xi, yi),
                        track_id=track_id,
                    )

    return SolvedBallSegment(
        start_frame=segment.start_frame,
        end_frame=segment.end_frame,
        points=tuple(out),
    )


def solve_layer1(
    layer1: SegmentBall,
    court_mapping: CourtMapping | None = None,
    *,
    camera_view: CameraView = CameraView.MAIN,
    colours: PeakColours | None = None,
) -> SolvedBallSegment:
    """The Layer 2 solve the app, the CLI and Training Round scores all use: every heatmap peak
    in `layer1`, with a strong one exceeding the detector's own threshold.

    With `colours`, each peak's confidence is first weighed by whether it has the ball's colour.
    The app and the CLI read them from the footage. Training Round scores, Suspect Frames and event
    models that learned without them go without. The track keeps the detector's own confidences
    either way.
    """
    solved = solve_segment_ball(
        layer1,
        court_mapping,
        camera_view=camera_view,
        candidates=layer1.candidates
        if colours is None
        else weigh_by_colour(layer1.candidates, colours),
        high_threshold=layer1.threshold,
    )
    return solved if colours is None else _with_detected_confidences(solved, layer1)


def _with_detected_confidences(solved: SolvedBallSegment, layer1: SegmentBall) -> SolvedBallSegment:
    """`solved` with the confidences `layer1` gives its points, and interpolated ones between."""
    points = list(solved.points)
    last: int | None = None
    for i, point in enumerate(points):
        if point is None or point.interpolated:
            continue
        confidence = next(
            peak.confidence
            for peak in layer1.candidates[i]
            if (peak.x, peak.y) == (point.x, point.y)
        )
        points[i] = replace(point, confidence=confidence)
        if last is not None:
            before = points[last]
            assert before is not None
            for j in range(last + 1, i):
                between = points[j]
                if between is not None:
                    share = (j - last) / (i - last)
                    mixed = before.confidence + share * (confidence - before.confidence)
                    points[j] = replace(between, confidence=mixed)
        last = i
    return replace(solved, points=tuple(points))


def ball_layer2_cache_key(
    segment: PlaySegment,
    layer1_key: str,
    calibrations: Sequence[Calibration],
    camera_motion: CameraMotion | None,
    landmark_frame_to_ref: Mapping[tuple[CameraView, int], Mapping[int, Matrix]] | None = None,
    *,
    method_version: int = LAYER2_METHOD_VERSION,
    coloured: bool = False,
) -> str:
    """Stable hash keying Ball Layer 2 to Layer 1, effective Calibrations, Camera Motion, and
    whether the solve weighs the peaks by colour."""
    effective_cals: list[Calibration] = []
    seen_cal_keys: set[tuple[CameraView, int]] = set()
    initial = calibration_at(calibrations, segment.camera_view, segment.start_frame)
    if initial is not None:
        effective_cals.append(initial)
        seen_cal_keys.add((initial.camera_view, initial.effective_from_frame))
    for cal in sorted(
        (
            c
            for c in calibrations
            if c.camera_view is segment.camera_view
            and segment.start_frame < c.effective_from_frame <= segment.end_frame
        ),
        key=lambda c: c.effective_from_frame,
    ):
        cal_key = (cal.camera_view, cal.effective_from_frame)
        if cal_key not in seen_cal_keys:
            effective_cals.append(cal)
            seen_cal_keys.add(cal_key)

    cal_sig: list[dict[str, Any]] = []
    for cal in effective_cals:
        cal_key = (cal.camera_view, cal.effective_from_frame)
        f2r_sig: dict[str, str] | None = None
        if landmark_frame_to_ref is not None and cal_key in landmark_frame_to_ref:
            f2r = landmark_frame_to_ref[cal_key]
            if f2r:
                f2r_sig = {
                    str(frame): hashlib.sha256(
                        np.ascontiguousarray(mat, dtype=np.float64).tobytes()
                    ).hexdigest()[:16]
                    for frame, mat in sorted(f2r.items())
                }
        cal_sig.append(
            {
                "view": cal.camera_view.value,
                "from": cal.effective_from_frame,
                "ref": cal.reference_frame,
                "landmarks": {
                    lm.value: [cal.landmarks[lm].x, cal.landmarks[lm].y, cal.landmarks[lm].frame]
                    for lm in sorted(cal.landmarks, key=lambda item: item.value)
                },
                "not_visible": sorted(lm.value for lm in cal.not_visible),
                "landmark_frame_to_ref": f2r_sig,
            }
        )

    off_ref_frames = {
        placed.frame
        for cal in effective_cals
        for placed in cal.landmarks.values()
        if placed.frame != cal.reference_frame
    }
    motion_sig: list[dict[str, Any]] = []
    if camera_motion is not None:
        for span in sorted(camera_motion.spans, key=lambda s: (s.start_frame, s.end_frame)):
            overlaps = (
                span.end_frame >= segment.start_frame and span.start_frame <= segment.end_frame
            )
            covers_off_ref = any(
                span.start_frame <= frame <= span.end_frame for frame in off_ref_frames
            )
            if span.camera_view is not segment.camera_view or not (overlaps or covers_off_ref):
                continue
            h = hashlib.sha256()
            h.update(np.ascontiguousarray(span.mapped, dtype=np.bool_).tobytes())
            h.update(np.ascontiguousarray(span.matrices, dtype=np.float64).tobytes())
            motion_sig.append(
                {
                    "start": span.start_frame,
                    "end": span.end_frame,
                    "view": span.camera_view.value,
                    "ref": span.calibration_reference_frame,
                    "lens": None
                    if span.lens is None
                    else [round(span.lens.k1, 6), round(span.lens.aspect, 6)],
                    "digest": h.hexdigest()[:16],
                }
            )

    payload = {
        "layer": 2,
        "payload_version": LAYER2_PAYLOAD_VERSION,
        "method_version": method_version,
        "calibration_fit_version": FIT_VERSION,
        "segment": {
            "start": segment.start_frame,
            "end": segment.end_frame,
            "view": segment.camera_view.value,
        },
        "l1": layer1_key,
        "calibrations": cal_sig,
        "camera_motion": motion_sig,
    }
    if coloured:
        payload["colour_version"] = COLOUR_VERSION
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:32]


def _layer2_meta(
    key: str, start_frame: int, end_frame: int, *, method_version: int
) -> dict[str, object]:
    return {
        "payload_version": LAYER2_PAYLOAD_VERSION,
        "method_version": method_version,
        "start_frame": start_frame,
        "end_frame": end_frame,
        "key": key,
    }


def encode_layer2(
    key: str, solved: SolvedBallSegment, *, method_version: int = LAYER2_METHOD_VERSION
) -> bytes:
    """Serialises a `SolvedBallSegment` to one compressed `.npz` payload."""
    found = np.array([p is not None for p in solved.points], dtype=np.bool_)
    points = np.array(
        [(math.nan, math.nan) if p is None else (p.x, p.y) for p in solved.points],
        dtype=np.float32,
    ).reshape(-1, 2)
    confidence = np.array(
        [0.0 if p is None else p.confidence for p in solved.points], dtype=np.float32
    )
    interpolated = np.array(
        [False if p is None else p.interpolated for p in solved.points], dtype=np.bool_
    )
    track_id = np.array([0 if p is None else p.track_id for p in solved.points], dtype=np.int32)
    court_found = np.array(
        [p is not None and p.court_point is not None for p in solved.points], dtype=np.bool_
    )
    court_points = np.array(
        [
            (math.nan, math.nan)
            if p is None or p.court_point is None
            else (p.court_point.x, p.court_point.y)
            for p in solved.points
        ],
        dtype=np.float32,
    ).reshape(-1, 2)
    meta = _layer2_meta(key, solved.start_frame, solved.end_frame, method_version=method_version)
    out = io.BytesIO()
    np.savez_compressed(
        out,
        allow_pickle=False,
        meta=np.frombuffer(json.dumps(meta, sort_keys=True).encode("utf-8"), dtype=np.uint8),
        found=found,
        points=points,
        confidence=confidence,
        interpolated=interpolated,
        track_id=track_id,
        court_found=court_found,
        court_points=court_points,
    )
    return out.getvalue()


def _read_npy_member(archive: zipfile.ZipFile, name: str, max_bytes: int) -> np.ndarray | None:
    with archive.open(f"{name}.npy") as member:
        raw = member.read(max_bytes + 1)
    if len(raw) > max_bytes:
        return None
    return np.lib.format.read_array(io.BytesIO(raw), allow_pickle=False)


def _layer2_max_bytes(n: int) -> int:
    return _MAX_LAYER2_HEADER_BYTES + _MAX_LAYER2_BYTES_PER_FRAME * max(1, n)


def decode_layer2(
    key: str,
    segment: PlaySegment,
    data: bytes,
    *,
    method_version: int = LAYER2_METHOD_VERSION,
) -> SolvedBallSegment | None:
    """Parses a Layer 2 `.npz` payload, returning None if invalid, corrupt, or mismatched."""
    n = segment.end_frame - segment.start_frame + 1
    if n <= 0:
        return None
    expected = _layer2_meta(
        key, segment.start_frame, segment.end_frame, method_version=method_version
    )
    array_limit = _layer2_max_bytes(n)
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            meta_arr = _read_npy_member(archive, "meta", _MAX_LAYER2_HEADER_BYTES)
            if (
                meta_arr is None
                or meta_arr.dtype != np.uint8
                or meta_arr.ndim != 1
                or meta_arr.size > _MAX_LAYER2_META_BYTES
            ):
                return None
            meta = json.loads(meta_arr.tobytes().decode("utf-8"))
            if meta != expected:
                return None
            found = _read_npy_member(archive, "found", array_limit)
            points = _read_npy_member(archive, "points", array_limit)
            confidence = _read_npy_member(archive, "confidence", array_limit)
            interpolated = _read_npy_member(archive, "interpolated", array_limit)
            track_id = _read_npy_member(archive, "track_id", array_limit)
            court_found = _read_npy_member(archive, "court_found", array_limit)
            court_points = _read_npy_member(archive, "court_points", array_limit)
    except (
        OSError,
        ValueError,
        KeyError,
        AttributeError,
        EOFError,
        TypeError,
        UnicodeDecodeError,
        zipfile.BadZipFile,
        zlib.error,
    ):
        return None

    if (
        found is None
        or points is None
        or confidence is None
        or interpolated is None
        or track_id is None
        or court_found is None
        or court_points is None
    ):
        return None
    if (
        found.dtype != np.bool_
        or found.shape != (n,)
        or points.dtype != np.float32
        or points.shape != (n, 2)
        or confidence.dtype != np.float32
        or confidence.shape != (n,)
        or interpolated.dtype != np.bool_
        or interpolated.shape != (n,)
        or track_id.dtype != np.int32
        or track_id.shape != (n,)
        or court_found.dtype != np.bool_
        or court_found.shape != (n,)
        or court_points.dtype != np.float32
        or court_points.shape != (n, 2)
    ):
        return None
    if np.any(court_found & ~found):
        return None

    hits_xy = points[found]
    hits_conf = confidence[found]
    hits_tid = track_id[found]
    hits_court = court_points[court_found]
    if not (
        np.all(np.isfinite(hits_xy))
        and np.all((hits_xy >= 0) & (hits_xy <= 1))
        and np.all(np.isfinite(hits_conf))
        and np.all((hits_conf >= 0) & (hits_conf <= 1))
        and np.all(hits_tid > 0)
        and np.all(np.isfinite(hits_court))
    ):
        return None

    reconstructed = tuple(
        TrackedBallPoint(
            x=float(xy[0]),
            y=float(xy[1]),
            confidence=float(conf),
            interpolated=bool(interp),
            court_point=CourtPoint(float(c_xy[0]), float(c_xy[1])) if c_hit else None,
            track_id=int(tid),
        )
        if hit
        else None
        for hit, xy, conf, interp, tid, c_hit, c_xy in zip(
            found.tolist(),
            points.tolist(),
            confidence.tolist(),
            interpolated.tolist(),
            track_id.tolist(),
            court_found.tolist(),
            court_points.tolist(),
            strict=True,
        )
    )
    return SolvedBallSegment(
        start_frame=segment.start_frame,
        end_frame=segment.end_frame,
        points=reconstructed,
    )


def default_ball_cache_dir(db_path: Path) -> Path:
    """Ball tracking cache beside the Rally Log."""
    return rally_log_workspace(db_path) / DEFAULT_CACHE_DIR_NAME / BALL_CACHE_DIR_NAME


class BallTrackingCache:
    """Layer 1, Layer 2, ball-event and ball-flight payloads per Play Segment, written
    atomically."""

    def __init__(
        self,
        cache_dir: Path,
        *,
        model: str,
        method_version: int = METHOD_VERSION,
        layer2_method_version: int = LAYER2_METHOD_VERSION,
        ball_events_method_version: int = BALL_EVENTS_METHOD_VERSION,
        ball_flights_method_version: int = BALL_FLIGHTS_METHOD_VERSION,
    ) -> None:
        self._dir = cache_dir
        self._method_version = method_version
        self._model = model
        self._layer2_method_version = layer2_method_version
        self._ball_events_method_version = ball_events_method_version
        self._ball_flights_method_version = ball_flights_method_version
        self._colour_lock = threading.Lock()

    @property
    def task_kind(self) -> TaskKind:
        return TaskKind.BALL

    @property
    def cache_dir(self) -> Path:
        return self._dir

    @property
    def stride(self) -> int:
        return 1

    @property
    def model(self) -> str:
        return self._model

    @property
    def models(self) -> Mapping[str, str]:
        return {BALL: self._model}

    @property
    def worker_models(self) -> Mapping[str, str]:
        return served_models()

    @property
    def method_version(self) -> int:
        return self._method_version

    @property
    def layer2_method_version(self) -> int:
        return self._layer2_method_version

    @property
    def ball_events_method_version(self) -> int:
        return self._ball_events_method_version

    def request(self, video_sha256: str, segment: PlaySegment) -> VisionTaskRequest:
        """The `ball` Vision Task for `segment` of the whole converted video."""
        return ball_request(
            video_sha256,
            segment.start_frame,
            segment.end_frame,
            model=self._model,
            method_version=self._method_version,
        )

    def layer1_key(self, video_sha256: str, segment: PlaySegment) -> str:
        return cache_key(self.request(video_sha256, segment))

    def _path(self, video_sha256: str, segment: PlaySegment) -> Path:
        return self._dir / f"ball_{self.layer1_key(video_sha256, segment)}.npz"

    def _layer2_path(self, key: str) -> Path:
        if not _LAYER2_KEY_RE.fullmatch(key):
            raise ValueError(f"Invalid Layer 2 cache key: {key!r}")
        return self._dir / f"ball_l2_{key}.npz"

    def _events_path(self, key: str) -> Path:
        if not _LAYER2_KEY_RE.fullmatch(key):
            raise ValueError(f"Invalid ball events cache key: {key!r}")
        return self._dir / f"ball_events_{key}.json"

    def _flights_path(self, key: str) -> Path:
        if not _LAYER2_KEY_RE.fullmatch(key):
            raise ValueError(f"Invalid ball flights cache key: {key!r}")
        return self._dir / f"ball_flights_{key}.json"

    def has(self, video_sha256: str, segment: PlaySegment) -> bool:
        return self._path(video_sha256, segment).is_file()

    def tracked_segments(
        self,
        video_sha256: str | None,
        segments: Sequence[PlaySegment],
        *,
        views: Collection[CameraView] = BALL_TRACKABLE_VIEWS,
    ) -> list[PlaySegment]:
        """Play Segments in `views` with cached Layer 1 ball points, sorted by `start_frame`."""
        if video_sha256 is None:
            return []
        return sorted(
            (seg for seg in segments if seg.camera_view in views and self.has(video_sha256, seg)),
            key=lambda seg: seg.start_frame,
        )

    def get(self, video_sha256: str, segment: PlaySegment) -> SegmentBall | None:
        """The cached ball points for `segment`, or None if missing or invalid."""
        request = self.request(video_sha256, segment)
        try:
            return decode_payload(request, self._path(video_sha256, segment).read_bytes())
        except OSError, InvalidPayloadError:
            return None

    def put(self, video_sha256: str, segment: PlaySegment, payload: bytes) -> None:
        atomic_write_bytes(self._path(video_sha256, segment), payload, prefix=".ball-")

    def _colours_path(self, video_sha256: str, segment: PlaySegment) -> Path:
        key = f"{COLOUR_VERSION}:{self.layer1_key(video_sha256, segment)}"
        return self._dir / f"ball_colours_{hashlib.sha256(key.encode()).hexdigest()[:32]}.npz"

    def colours(
        self, video_path: Path | None, video_sha256: str, segment: PlaySegment
    ) -> PeakColours | None:
        """The colour of each peak in `segment`'s Layer 1, read from the converted video unless
        cached. None without Layer 1, or where the video can't be read."""
        layer1 = self.get(video_sha256, segment)
        return (
            None if layer1 is None else self._colours_of(layer1, video_path, video_sha256, segment)
        )

    def _colours_of(
        self,
        layer1: SegmentBall,
        video_path: Path | None,
        video_sha256: str,
        segment: PlaySegment,
    ) -> PeakColours | None:
        path = self._colours_path(video_sha256, segment)

        def cached() -> PeakColours | None:
            try:
                return decode_peak_colours(path.read_bytes(), layer1)
            except OSError:
                return None

        found = cached()
        if found is not None or video_path is None or not video_path.is_file():
            return found
        # One read at a time, so that requests for the same segment don't repeat it.
        with self._colour_lock:
            found = cached()
            if found is None:
                found = read_peak_colours(video_path, layer1)
                if found is not None:
                    atomic_write_bytes(path, encode_peak_colours(found), prefix=".ball-colours-")
            return found

    def layer2_key(
        self,
        video_sha256: str,
        segment: PlaySegment,
        calibrations: Sequence[Calibration],
        camera_motion: CameraMotion | None,
        landmark_frame_to_ref: Mapping[tuple[CameraView, int], Mapping[int, Matrix]] | None = None,
        *,
        video_path: Path | None = None,
    ) -> str:
        """Names the Layer 2 tracks these inputs give. The first time, it reads the peaks' colours
        from the video at `video_path`, because tracks solved without them differ."""
        return self._layer2_key(
            video_sha256,
            segment,
            calibrations,
            camera_motion,
            landmark_frame_to_ref,
            coloured=self._coloured(video_path, video_sha256, segment),
        )

    def has_colours(self, video_sha256: str, segment: PlaySegment) -> bool:
        """Whether `segment`'s peaks have their colours cached."""
        return self._colours_path(video_sha256, segment).is_file()

    def _coloured(self, video_path: Path | None, video_sha256: str, segment: PlaySegment) -> bool:
        return (
            self.has_colours(video_sha256, segment)
            or self.colours(video_path, video_sha256, segment) is not None
        )

    def _layer2_key(
        self,
        video_sha256: str,
        segment: PlaySegment,
        calibrations: Sequence[Calibration],
        camera_motion: CameraMotion | None,
        landmark_frame_to_ref: Mapping[tuple[CameraView, int], Mapping[int, Matrix]] | None,
        *,
        coloured: bool,
    ) -> str:
        return ball_layer2_cache_key(
            segment,
            self.layer1_key(video_sha256, segment),
            calibrations,
            camera_motion,
            landmark_frame_to_ref,
            method_version=self._layer2_method_version,
            coloured=coloured,
        )

    def get_layer2(self, key: str, segment: PlaySegment) -> SolvedBallSegment | None:
        """Loads a cached Layer 2 `SolvedBallSegment`, or None if missing or invalid."""
        n = segment.end_frame - segment.start_frame + 1
        if n <= 0:
            return None
        max_file_bytes = _layer2_max_bytes(n)
        try:
            with self._layer2_path(key).open("rb") as f:
                data = f.read(max_file_bytes + 1)
        except OSError, ValueError:
            return None
        if len(data) > max_file_bytes:
            return None
        return decode_layer2(key, segment, data, method_version=self._layer2_method_version)

    def put_layer2(self, key: str, solved: SolvedBallSegment) -> None:
        """Atomically writes a Layer 2 `SolvedBallSegment` to the cache directory."""
        payload = encode_layer2(key, solved, method_version=self._layer2_method_version)
        atomic_write_bytes(self._layer2_path(key), payload, prefix=".ball-l2-")

    def load_or_solve_segment(
        self,
        video_sha256: str,
        segment: PlaySegment,
        calibrations: Sequence[Calibration],
        camera_motion: CameraMotion | None,
        landmark_frame_to_ref: Mapping[tuple[CameraView, int], Mapping[int, Matrix]] | None = None,
        *,
        video_path: Path | None = None,
    ) -> SolvedBallSegment | None:
        """Returns cached Layer 2 tracks for `segment`, solving and caching them on miss. Without
        the converted video at `video_path`, or colours cached from it, they are solved without
        the ball's colour and cached apart."""
        if segment.camera_view not in BALL_TRACKABLE_VIEWS:
            return None
        if not self.has(video_sha256, segment):
            return None
        coloured = self._coloured(video_path, video_sha256, segment)
        key = self._layer2_key(
            video_sha256,
            segment,
            calibrations,
            camera_motion,
            landmark_frame_to_ref,
            coloured=coloured,
        )
        cached = self.get_layer2(key, segment)
        if cached is not None:
            return cached
        layer1 = self.get(video_sha256, segment)
        if layer1 is None:
            return None
        mapping = (
            CourtMapping(
                (segment,),
                calibrations,
                camera_motion=camera_motion,
                landmark_frame_to_ref=landmark_frame_to_ref,
            )
            if calibrations
            else None
        )
        colours = self._colours_of(layer1, video_path, video_sha256, segment) if coloured else None
        solved = solve_layer1(layer1, mapping, camera_view=segment.camera_view, colours=colours)
        if coloured == (colours is not None):
            self.put_layer2(key, solved)
        return solved

    def events_key(
        self,
        segment: PlaySegment,
        ball_layer2_key: str,
        player_layer2_key: str | None,
        repeated_frames: Collection[int] = (),
    ) -> str:
        """Stable cache key for detected ball events on `segment`."""
        return ball_events_cache_key(
            segment,
            ball_layer2_key,
            player_layer2_key,
            repeated_frames=repeated_frames,
            method_version=self._ball_events_method_version,
        )

    def get_events(self, key: str, segment: PlaySegment) -> SolvedBallEvents | None:
        """Loads cached `SolvedBallEvents` for `segment`, or None if missing or invalid."""
        n = segment.end_frame - segment.start_frame + 1
        if n <= 0:
            return None
        max_file_bytes = events_max_bytes(n)
        try:
            path = self._events_path(key)
            if path.stat().st_size > max_file_bytes:
                return None
            with path.open("rb") as f:
                data = f.read(max_file_bytes + 1)
        except OSError, ValueError:
            return None
        if len(data) > max_file_bytes:
            return None
        return decode_ball_events(
            key, segment, data, method_version=self._ball_events_method_version
        )

    def put_events(self, key: str, solved: SolvedBallEvents) -> None:
        """Atomically writes `SolvedBallEvents` to the cache directory."""
        payload = encode_ball_events(key, solved, method_version=self._ball_events_method_version)
        atomic_write_bytes(self._events_path(key), payload, prefix=".ball-events-")

    def load_or_detect_events(
        self,
        video_sha256: str,
        segment: PlaySegment,
        calibrations: Sequence[Calibration],
        camera_motion: CameraMotion | None,
        landmark_frame_to_ref: Mapping[tuple[CameraView, int], Mapping[int, Matrix]] | None = None,
        *,
        player_tracking: FramePlayerLookup | None = None,
        player_layer2_key: str | None = None,
        solved_ball: SolvedBallSegment | None = None,
        ball_layer2_key: str | None = None,
        repeated_frames: Collection[int] = (),
    ) -> SolvedBallEvents | None:
        """Returns cached ball events for `segment`, detecting and caching them on miss."""
        if segment.camera_view is not CameraView.MAIN:
            return None
        if not self.has(video_sha256, segment):
            return None
        if player_tracking is not None and player_layer2_key is None:
            raise ValueError("player_layer2_key is required when player_tracking is provided")
        l2_key = (
            ball_layer2_key
            if ball_layer2_key is not None
            else self.layer2_key(
                video_sha256,
                segment,
                calibrations,
                camera_motion,
                landmark_frame_to_ref,
            )
        )
        ev_key = self.events_key(segment, l2_key, player_layer2_key, repeated_frames)
        cached = self.get_events(ev_key, segment)
        if cached is not None:
            return cached
        solved = (
            solved_ball
            if solved_ball is not None
            else self.load_or_solve_segment(
                video_sha256,
                segment,
                calibrations,
                camera_motion,
                landmark_frame_to_ref,
            )
        )
        if solved is None:
            return None
        detected = detect_ball_events(solved, player_tracking, repeated_frames)
        self.put_events(ev_key, detected)
        return detected

    def flights_key(
        self,
        segment: PlaySegment,
        ball_layer2_key: str,
        player_layer2_key: str | None,
        recorded: Sequence[RecordedShot],
        *,
        repeated_frames: Collection[int] = (),
        likely: Sequence[LikelyEvent] | None = None,
    ) -> str:
        """Stable cache key for the ball's Flights on `segment`."""
        return ball_flights_cache_key(
            segment,
            ball_layer2_key,
            player_layer2_key,
            recorded,
            repeated_frames=repeated_frames,
            likely=likely,
            method_version=self._ball_flights_method_version,
        )

    def get_flights(self, key: str, segment: PlaySegment) -> SolvedBallFlights | None:
        """Loads cached `SolvedBallFlights` for `segment`, or None if missing or invalid."""
        max_file_bytes = flights_max_bytes(segment.end_frame - segment.start_frame + 1)
        try:
            with self._flights_path(key).open("rb") as f:
                data = f.read(max_file_bytes + 1)
        except OSError:
            return None
        return decode_ball_flights(
            key, segment, data, method_version=self._ball_flights_method_version
        )

    def put_flights(self, key: str, solved: SolvedBallFlights) -> None:
        """Atomically writes `SolvedBallFlights` to the cache directory."""
        payload = encode_ball_flights(key, solved, method_version=self._ball_flights_method_version)
        atomic_write_bytes(self._flights_path(key), payload, prefix=".ball-flights-")
