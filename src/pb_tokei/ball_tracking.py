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
import zipfile
import zlib
from collections import deque
from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from types import MappingProxyType
from typing import TYPE_CHECKING, Any

import numpy as np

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
from pb_tokei.calibration import CourtMapping, Matrix, calibration_at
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

LAYER2_METHOD_VERSION = 2
"""Bump whenever the Layer 2 solver changes, so cached ball tracks rebuild."""

MAX_STEP_PER_FRAME = 0.08
"""Maximum normalised image distance per 60 fps frame when linking detections."""

MAX_GAP_FRAMES = 5
"""Maximum consecutive missing frames bridged by linear interpolation."""

MAX_GAP_JUMP = 0.28
"""Hard cap on normalised image distance across a bridged gap."""

MIN_TRACK_DETECTIONS = 3
"""Minimum kept detections required for a surviving ball track."""

STATIC_MAX_DIAMETER = 0.015
"""Maximum bounding-box diagonal in normalised coords for stationary detections."""

STATIC_MIN_SPAN_FRAMES = 15
"""Minimum inclusive frame span for static detection rejection."""

STATIC_MIN_DETECTIONS = 10
"""Minimum detections in a static run or repeated static spot to drop it."""

HYSTERESIS_MIN_CONFIDENCE = 0.05
"""Minimum confidence for a sub-threshold candidate peak attached by kinematic hysteresis."""

HYSTERESIS_PRED_TOLERANCE = 0.014
"""Base normalised prediction error tolerated when attaching a sub-threshold peak (dt = 1)."""

HYSTERESIS_SPEED_FACTOR = 0.10
"""Additional prediction tolerance per unit of normalised frame-to-frame speed."""

HYSTERESIS_MAX_STEP = 2
"""Maximum frame step during hysteresis extension (allows skipping at most one blank frame)."""

HYSTERESIS_MAX_TAIL_STEPS = 2
"""Maximum sub-threshold detections kept on an unanchored track end that does not merge."""

HYSTERESIS_MAX_BRIDGE_STEPS = 20
"""Maximum sub-threshold detections chained while bridging between two strong tracks."""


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
            elif int(run[2]) >= 2:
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

    for run in active:
        if int(run[2]) >= 2:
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
    min_alt_confidence: float,
    params: BallSolverParams,
    static_spots: Sequence[tuple[float, float]],
) -> bool:
    """Rejects an off-path primary spike when a non-static runner-up peak above
    `min_alt_confidence` sits directly on the incoming trajectory and a primary peak returns to
    the trajectory shortly after."""
    last_frame, last = track[-1]
    jump_now = params.max_jump(frame - last_frame)
    frame_cands = candidates[frame - start_frame]
    has_alt = any(
        pt.confidence > min_alt_confidence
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
    min_alt_conf = min(high_threshold, params.hysteresis_min_confidence)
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
                            min_alt_conf,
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


def _walk_hysteresis(
    seed: _Track,
    candidates: Sequence[Sequence[BallPoint]],
    start_frame: int,
    high_threshold: float,
    params: BallSolverParams,
    static_spots: Sequence[tuple[float, float]],
    *,
    reverse: bool,
    max_weak_steps: int,
    stop_frame: int | None = None,
    boundary_point: tuple[int, BallPoint] | None = None,
    target_anchors: Mapping[int, list[tuple[int, BallPoint]]] | None = None,
    own_idx: int | None = None,
) -> tuple[list[tuple[int, BallPoint, float]], int | None]:
    """Steps outward from `seed` along its predicted trajectory, attaching kinematically gated
    candidate peaks above `hysteresis_min_confidence`.

    Returns `(added_steps, hit_anchor_idx)`, where each step is `(frame, point, pred_dist)` in
    chronological order (`frame` ascending). When `target_anchors` is provided and a chosen peak
    matches another anchor track's detection, walking stops and returns that anchor index.
    """
    if len(seed) < 2 or max_weak_steps <= 0:
        return [], None

    end_frame = start_frame + len(candidates) - 1
    buf: _Track = list(seed)
    steps: list[tuple[int, BallPoint, float]] = []
    weak_run = 0
    direction = -1 if reverse else 1
    max_step = max(1, params.hysteresis_max_step)

    while weak_run < max_weak_steps:
        anchor_frame, anchor_pt = buf[0] if reverse else buf[-1]
        chosen: tuple[int, BallPoint, float] | None = None
        for dt in range(1, max_step + 1):
            frame = anchor_frame + direction * dt
            if frame < start_frame or frame > end_frame:
                break
            if stop_frame is not None and (
                (reverse and frame < stop_frame) or (not reverse and frame > stop_frame)
            ):
                break
            x_pred, y_pred, speed = _predict_position(buf, frame, params, reverse=reverse)
            gate = _hysteresis_gate(speed, dt, params)
            jump = params.max_jump(dt)
            best_key: tuple[float, float] | None = None
            best_pt: BallPoint | None = None
            best_err = 0.0
            for cand in candidates[frame - start_frame]:
                if cand.confidence <= params.hysteresis_min_confidence:
                    continue
                if cand.confidence <= high_threshold and _is_static_spot(
                    cand, static_spots, params.static_max_diameter
                ):
                    continue
                if math.hypot(cand.x - anchor_pt.x, cand.y - anchor_pt.y) > jump:
                    continue
                if boundary_point is not None:
                    b_frame, b_pt = boundary_point
                    b_dt = abs(b_frame - frame)
                    if b_dt == 0 or math.hypot(cand.x - b_pt.x, cand.y - b_pt.y) > params.max_jump(
                        b_dt
                    ):
                        continue
                pred_err = math.hypot(cand.x - x_pred, cand.y - y_pred)
                if pred_err > gate:
                    continue
                key = (pred_err, -cand.confidence)
                if best_key is None or key < best_key:
                    best_key = key
                    best_pt = cand
                    best_err = pred_err
            if best_pt is not None:
                chosen = (frame, best_pt, best_err)
                break

        if chosen is None:
            break

        frame, pt, err = chosen
        if target_anchors is not None:
            for other_idx, other_pt in target_anchors.get(frame, ()):
                if other_idx != own_idx and other_pt == pt:
                    if reverse:
                        steps.reverse()
                    return steps, other_idx

        steps.append((frame, pt, err))
        if reverse:
            buf.insert(0, (frame, pt))
        else:
            buf.append((frame, pt))
        if pt.confidence > high_threshold:
            weak_run = 0
        else:
            weak_run += 1

    if reverse:
        steps.reverse()
    return steps, None


def _fill_interior_gaps(
    track: _Track,
    candidates: Sequence[Sequence[BallPoint]],
    start_frame: int,
    high_threshold: float,
    params: BallSolverParams,
    static_spots: Sequence[tuple[float, float]],
) -> _Track:
    """Replaces interpolated interior gaps inside a linked strong track with kinematically
    consistent sub-threshold peaks when present, preserving curved arcs and impact corners."""
    if len(track) < 2:
        return track
    filled: _Track = [track[0]]
    for idx in range(len(track) - 1):
        f_a, p_a = track[idx]
        f_b, p_b = track[idx + 1]
        gap = f_b - f_a - 1
        if gap >= 1:
            left_steps, _ = _walk_hysteresis(
                filled,
                candidates,
                start_frame,
                high_threshold,
                params,
                static_spots,
                reverse=False,
                max_weak_steps=gap,
                stop_frame=f_b - 1,
                boundary_point=(f_b, p_b),
            )
            right_steps, _ = _walk_hysteresis(
                track[idx + 1 :],
                candidates,
                start_frame,
                high_threshold,
                params,
                static_spots,
                reverse=True,
                max_weak_steps=gap,
                stop_frame=f_a + 1,
                boundary_point=(f_a, p_a),
            )
            combined: dict[int, tuple[BallPoint, float]] = {}
            for frame, pt, err in left_steps:
                combined[frame] = (pt, err)
            for frame, pt, err in right_steps:
                existing = combined.get(frame)
                if existing is None or (err, -pt.confidence) < (
                    existing[1],
                    -existing[0].confidence,
                ):
                    combined[frame] = (pt, err)
            if not combined and len(filled) == 1 and len(track) - idx - 1 == 1:
                span = f_b - f_a
                for frame in range(f_a + 1, f_b):
                    alpha = (frame - f_a) / span
                    xi = p_a.x + alpha * (p_b.x - p_a.x)
                    yi = p_a.y + alpha * (p_b.y - p_a.y)
                    best_pt: BallPoint | None = None
                    best_key: tuple[float, float] | None = None
                    for cand in candidates[frame - start_frame]:
                        if cand.confidence <= params.hysteresis_min_confidence:
                            continue
                        if cand.confidence <= high_threshold and _is_static_spot(
                            cand, static_spots, params.static_max_diameter
                        ):
                            continue
                        err = math.hypot(cand.x - xi, cand.y - yi)
                        if err > params.hysteresis_pred_tolerance:
                            continue
                        if math.hypot(cand.x - p_a.x, cand.y - p_a.y) > params.max_jump(
                            frame - f_a
                        ) or math.hypot(cand.x - p_b.x, cand.y - p_b.y) > params.max_jump(
                            f_b - frame
                        ):
                            continue
                        key = (err, -cand.confidence)
                        if best_key is None or key < best_key:
                            best_key = key
                            best_pt = cand
                    if best_pt is not None and best_key is not None:
                        combined[frame] = (best_pt, best_key[0])
            for frame in sorted(combined):
                filled.append((frame, combined[frame][0]))
        filled.append((f_b, p_b))
    return filled


def _trim_unanchored_tail(
    tail: Sequence[tuple[int, BallPoint]],
    anchor_frame: int,
    high_threshold: float,
    params: BallSolverParams,
    *,
    reverse: bool,
) -> _Track:
    """Caps the unanchored weak suffix (`reverse=False`) or prefix (`reverse=True`) of an
    unmerged extension to contiguous (`dt == 1`) frames adjacent to its strong anchor."""
    items = list(tail)
    if not items:
        return []
    max_tail = max(0, params.hysteresis_max_tail_steps)
    if reverse:
        strong_pos = next(
            (i for i, (_, p) in enumerate(items) if p.confidence > high_threshold), None
        )
        if strong_pos is not None:
            anchored = items[strong_pos:]
            weak_part = items[:strong_pos]
            base_frame = anchored[0][0]
        else:
            anchored = []
            weak_part = items
            base_frame = anchor_frame
        kept: _Track = []
        expected = base_frame - 1
        for frame, pt in reversed(weak_part):
            if len(kept) >= max_tail or frame != expected:
                break
            kept.append((frame, pt))
            expected -= 1
        kept.reverse()
        return kept + anchored

    strong_pos = next(
        (i for i in range(len(items) - 1, -1, -1) if items[i][1].confidence > high_threshold),
        None,
    )
    if strong_pos is not None:
        anchored = items[: strong_pos + 1]
        weak_part = items[strong_pos + 1 :]
        base_frame = anchored[-1][0]
    else:
        anchored = []
        weak_part = items
        base_frame = anchor_frame
    kept = []
    expected = base_frame + 1
    for frame, pt in weak_part:
        if len(kept) >= max_tail or frame != expected:
            break
        kept.append((frame, pt))
        expected += 1
    return anchored + kept


def _trim_subtrack_weak_ends(
    track: _Track, high_threshold: float, params: BallSolverParams
) -> _Track:
    """Applies `_trim_unanchored_tail` to the leading and trailing weak runs of a track."""
    first_strong = next(
        (i for i, (_, p) in enumerate(track) if p.confidence > high_threshold), None
    )
    if first_strong is None:
        return []
    last_strong = next(
        i for i in range(len(track) - 1, -1, -1) if track[i][1].confidence > high_threshold
    )
    prefix = _trim_unanchored_tail(
        track[:first_strong], track[first_strong][0], high_threshold, params, reverse=True
    )
    suffix = _trim_unanchored_tail(
        track[last_strong + 1 :], track[last_strong][0], high_threshold, params, reverse=False
    )
    return prefix + track[first_strong : last_strong + 1] + suffix


def _bridge_between(
    core_i: _Track,
    fwd_i: Sequence[tuple[int, BallPoint, float]],
    fwd_hit_i: int | None,
    core_j: _Track,
    bwd_j: Sequence[tuple[int, BallPoint, float]],
    bwd_hit_j: int | None,
    i: int,
    j: int,
    params: BallSolverParams,
) -> tuple[tuple[int, int, float], _Track] | None:
    """Computes a verified hysteresis bridge strictly between `core_i[-1]` and `core_j[0]`,
    returning `(priority_key, bridge_points)` or None if the tracks should not merge."""
    end_i = core_i[-1][0]
    start_j = core_j[0][0]
    if end_i >= start_j:
        return None

    left_ext = [(f, p, e) for f, p, e in fwd_i if end_i < f < start_j]
    right_ext = [(f, p, e) for f, p, e in bwd_j if end_i < f < start_j]

    # Case 1: one side's extension directly reached the other core's strong anchor.
    if fwd_hit_i == j or bwd_hit_j == i:
        combined: dict[int, tuple[BallPoint, float]] = {}
        if fwd_hit_i == j:
            for f, p, e in left_ext:
                combined[f] = (p, e)
        if bwd_hit_j == i:
            for f, p, e in right_ext:
                existing = combined.get(f)
                if existing is None or (e, -p.confidence) < (existing[1], -existing[0].confidence):
                    combined[f] = (p, e)
        bridge = [(f, combined[f][0]) for f in sorted(combined)]
        if bridge or start_j - end_i > params.max_gap_frames + 1:
            return (0, start_j - end_i, 0.0), bridge

    # Case 2a: forward and backward extensions meet on a shared apex frame (e.g. bounce/contact).
    if left_ext and right_ext:
        right_by_frame = {f: (p, e) for f, p, e in right_ext}
        shared: list[tuple[float, float, int, BallPoint]] = []
        for f, p_l, e_l in left_ext:
            hit = right_by_frame.get(f)
            if hit is None:
                continue
            p_r, e_r = hit
            dist = math.hypot(p_l.x - p_r.x, p_l.y - p_r.y)
            if dist <= params.hysteresis_pred_tolerance:
                best_p = p_l if (e_l, -p_l.confidence) <= (e_r, -p_r.confidence) else p_r
                shared.append((dist, min(e_l, e_r), f, best_p))
        if shared:
            shared.sort(key=lambda item: (item[0], item[1]))
            dist, _, f_star, p_star = shared[0]
            bridge = (
                [(f, p) for f, p, _ in left_ext if f < f_star]
                + [(f_star, p_star)]
                + [(f, p) for f, p, _ in right_ext if f > f_star]
            )
            return (1, 0, dist), bridge

    # Case 2b: endpoints touch or meet across a 1-frame impact gap (dt in {1, 2}).
    left_seq: _Track = core_i + [(f, p) for f, p, _ in left_ext]
    right_seq: _Track = [(f, p) for f, p, _ in right_ext] + core_j
    best_pair: tuple[int, float, int, int] | None = None
    for f_a, p_a in left_seq:
        if f_a < end_i:
            continue
        for f_b, p_b in right_seq:
            if f_b > start_j:
                break
            dt = f_b - f_a
            if not (1 <= dt <= 2):
                continue
            dist = math.hypot(p_a.x - p_b.x, p_a.y - p_b.y)
            if dist > params.max_jump(dt):
                continue
            cand_pair = (dt, dist, f_a, f_b)
            if best_pair is None or cand_pair < best_pair:
                best_pair = cand_pair
    if best_pair is not None:
        dt, dist, f_a, f_b = best_pair
        bridge = [(f, p) for f, p, _ in left_ext if f <= f_a] + [
            (f, p) for f, p, _ in right_ext if f >= f_b
        ]
        if bridge or start_j - end_i > params.max_gap_frames + 1:
            return (2, dt, dist), bridge

    # Case 2c: smooth flight gap across a short occlusion (3 <= dt <= max_gap_frames + 1).
    f_a, p_a = left_seq[-1]
    f_b, p_b = right_seq[0]
    dt = f_b - f_a
    if 3 <= dt <= params.max_gap_frames + 1:
        dist = math.hypot(p_a.x - p_b.x, p_a.y - p_b.y)
        if dist <= params.max_jump(dt):
            err_fwd = math.inf
            if len(left_seq) >= 2:
                x_p, y_p, _ = _predict_position(left_seq, f_b, params, reverse=False)
                err_fwd = math.hypot(p_b.x - x_p, p_b.y - y_p)
            err_bwd = math.inf
            if len(right_seq) >= 2:
                x_p, y_p, _ = _predict_position(right_seq, f_a, params, reverse=True)
                err_bwd = math.hypot(p_a.x - x_p, p_a.y - y_p)
            min_err = min(err_fwd, err_bwd)
            if min_err <= 2.0 * params.hysteresis_pred_tolerance:
                bridge = [(f, p) for f, p, _ in left_ext] + [(f, p) for f, p, _ in right_ext]
                if bridge or start_j - end_i > params.max_gap_frames + 1:
                    return (3, dt, min_err), bridge

    return None


def _merge_and_extend_tracks(
    tracks: Sequence[_Track],
    candidates: Sequence[Sequence[BallPoint]],
    start_frame: int,
    high_threshold: float,
    params: BallSolverParams,
    static_spots: Sequence[tuple[float, float]],
) -> list[_Track]:
    """Fills interior gaps, extends strong tracks forward/backward over sub-threshold peaks,
    stitches bridged and corner-meeting tracks, and trims unanchored tails."""
    cores = sorted(
        (
            _fill_interior_gaps(t, candidates, start_frame, high_threshold, params, static_spots)
            for t in tracks
            if len(t) >= 2
        ),
        key=lambda t: t[0][0],
    )
    if not cores:
        return []

    target_anchors: dict[int, list[tuple[int, BallPoint]]] = {}
    for idx, core in enumerate(cores):
        for frame, pt in core:
            if pt.confidence > high_threshold:
                target_anchors.setdefault(frame, []).append((idx, pt))

    fwd_ext: list[list[tuple[int, BallPoint, float]]] = []
    fwd_hit: list[int | None] = []
    bwd_ext: list[list[tuple[int, BallPoint, float]]] = []
    bwd_hit: list[int | None] = []
    for idx, core in enumerate(cores):
        f_steps, f_target = _walk_hysteresis(
            core,
            candidates,
            start_frame,
            high_threshold,
            params,
            static_spots,
            reverse=False,
            max_weak_steps=params.hysteresis_max_bridge_steps,
            target_anchors=target_anchors,
            own_idx=idx,
        )
        b_steps, b_target = _walk_hysteresis(
            core,
            candidates,
            start_frame,
            high_threshold,
            params,
            static_spots,
            reverse=True,
            max_weak_steps=params.hysteresis_max_bridge_steps,
            target_anchors=target_anchors,
            own_idx=idx,
        )
        fwd_ext.append(f_steps)
        fwd_hit.append(f_target)
        bwd_ext.append(b_steps)
        bwd_hit.append(b_target)

    merge_edges: list[tuple[tuple[int, int, float], int, int, _Track]] = []
    n_cores = len(cores)
    for i in range(n_cores):
        for j in range(n_cores):
            if i == j or cores[i][-1][0] >= cores[j][0][0]:
                continue
            found = _bridge_between(
                cores[i],
                fwd_ext[i],
                fwd_hit[i],
                cores[j],
                bwd_ext[j],
                bwd_hit[j],
                i,
                j,
                params,
            )
            if found is not None:
                priority, bridge = found
                merge_edges.append((priority, i, j, bridge))

    merge_edges.sort(key=lambda item: item[0])
    next_of: dict[int, int] = {}
    prev_of: dict[int, int] = {}
    bridges: dict[tuple[int, int], _Track] = {}
    for _, i, j, bridge in merge_edges:
        if i in next_of or j in prev_of:
            continue
        next_of[i] = j
        prev_of[j] = i
        bridges[(i, j)] = bridge

    stitched: list[_Track] = []
    for head in range(n_cores):
        if head in prev_of:
            continue
        prefix = _trim_unanchored_tail(
            [(f, p) for f, p, _ in bwd_ext[head]],
            cores[head][0][0],
            high_threshold,
            params,
            reverse=True,
        )
        merged: _Track = prefix + list(cores[head])
        cur = head
        while cur in next_of:
            nxt = next_of[cur]
            merged.extend(bridges[(cur, nxt)])
            merged.extend(cores[nxt])
            cur = nxt
        suffix = _trim_unanchored_tail(
            [(f, p) for f, p, _ in fwd_ext[cur]],
            cores[cur][-1][0],
            high_threshold,
            params,
            reverse=False,
        )
        merged.extend(suffix)
        stitched.append(merged)
    return stitched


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
            if high_threshold is not None:
                sub = _trim_subtrack_weak_ends(sub, high_threshold, params)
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

    When `candidates` (per-frame top-K heatmap peaks) and `high_threshold` are provided, linking
    uses all strong peaks above `high_threshold` and bridges/extends tracks over sub-threshold
    peaks above `params.hysteresis_min_confidence` while still requiring at least
    `params.min_track_detections` strong detections per surviving track.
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
        split: list[_Track] = []
        for track in linked:
            split.extend(_strip_static_sub_slices(track, params))
        non_static = _drop_recurring_static_spots(split, params)
        if params.hysteresis_min_confidence < high_threshold:
            extended = _merge_and_extend_tracks(
                non_static, candidates, segment.start_frame, high_threshold, params, static_spots
            )
            cleaned: list[_Track] = []
            for track in extended:
                cleaned.extend(_strip_static_sub_slices(track, params))
            non_static = _drop_recurring_static_spots(cleaned, params)
        surviving = [
            track
            for track in non_static
            if _strong_count(track, high_threshold) >= params.min_track_detections
        ]
        accepted = _resolve_overlaps(surviving, params, high_threshold=high_threshold)
    else:
        if not segment.points:
            return SolvedBallSegment(segment.start_frame, segment.end_frame, (None,) * n)
        linked = _link_detections(segment, params)
        split = []
        for track in linked:
            split.extend(_strip_static_sub_slices(track, params))
        non_static = _drop_recurring_static_spots(split, params)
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


def ball_layer2_cache_key(
    segment: PlaySegment,
    layer1_key: str,
    calibrations: Sequence[Calibration],
    camera_motion: CameraMotion | None,
    landmark_frame_to_ref: Mapping[tuple[CameraView, int], Mapping[int, Matrix]] | None = None,
    *,
    method_version: int = LAYER2_METHOD_VERSION,
) -> str:
    """Stable hash keying Ball Layer 2 to Layer 1, effective Calibrations, and Camera Motion."""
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
        "segment": {
            "start": segment.start_frame,
            "end": segment.end_frame,
            "view": segment.camera_view.value,
        },
        "l1": layer1_key,
        "calibrations": cal_sig,
        "camera_motion": motion_sig,
    }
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
    """Layer 1, Layer 2, and ball-event payloads per Play Segment, written atomically."""

    def __init__(
        self,
        cache_dir: Path,
        *,
        model: str,
        method_version: int = METHOD_VERSION,
        layer2_method_version: int = LAYER2_METHOD_VERSION,
        ball_events_method_version: int = BALL_EVENTS_METHOD_VERSION,
    ) -> None:
        self._dir = cache_dir
        self._method_version = method_version
        self._model = model
        self._layer2_method_version = layer2_method_version
        self._ball_events_method_version = ball_events_method_version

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

    def tracked_main_segments(
        self, video_sha256: str | None, segments: Sequence[PlaySegment]
    ) -> list[PlaySegment]:
        """Main View Play Segments with cached Layer 1 ball points; ball events stay Main View
        only until #306."""
        return self.tracked_segments(video_sha256, segments, views=(CameraView.MAIN,))

    def get(self, video_sha256: str, segment: PlaySegment) -> SegmentBall | None:
        """The cached ball points for `segment`, or None if missing or invalid."""
        request = self.request(video_sha256, segment)
        try:
            return decode_payload(request, self._path(video_sha256, segment).read_bytes())
        except OSError, InvalidPayloadError:
            return None

    def put(self, video_sha256: str, segment: PlaySegment, payload: bytes) -> None:
        atomic_write_bytes(self._path(video_sha256, segment), payload, prefix=".ball-")

    def layer2_key(
        self,
        video_sha256: str,
        segment: PlaySegment,
        calibrations: Sequence[Calibration],
        camera_motion: CameraMotion | None,
        landmark_frame_to_ref: Mapping[tuple[CameraView, int], Mapping[int, Matrix]] | None = None,
    ) -> str:
        return ball_layer2_cache_key(
            segment,
            self.layer1_key(video_sha256, segment),
            calibrations,
            camera_motion,
            landmark_frame_to_ref,
            method_version=self._layer2_method_version,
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
    ) -> SolvedBallSegment | None:
        """Returns cached Layer 2 tracks for `segment`, solving and caching them on miss."""
        if segment.camera_view not in BALL_TRACKABLE_VIEWS:
            return None
        if not self.has(video_sha256, segment):
            return None
        key = self.layer2_key(
            video_sha256,
            segment,
            calibrations,
            camera_motion,
            landmark_frame_to_ref,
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
        solved = solve_segment_ball(layer1, mapping, camera_view=segment.camera_view)
        self.put_layer2(key, solved)
        return solved

    def events_key(
        self,
        segment: PlaySegment,
        ball_layer2_key: str,
        player_layer2_key: str | None,
    ) -> str:
        """Stable cache key for detected ball events on `segment`."""
        return ball_events_cache_key(
            segment,
            ball_layer2_key,
            player_layer2_key,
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
        ev_key = self.events_key(segment, l2_key, player_layer2_key)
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
        detected = detect_ball_events(solved, player_tracking)
        self.put_events(ev_key, detected)
        return detected
