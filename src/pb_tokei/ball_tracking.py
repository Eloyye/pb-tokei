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
from pb_tokei.ball_flight import (
    BALL_FLIGHTS_METHOD_VERSION,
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


def _drop_recurring_static_spots(tracks: list[_Track], params: BallSolverParams) -> list[_Track]:
    stationary: list[tuple[int, float, float]] = []
    for idx, track in enumerate(tracks):
        xs = [p.x for _, p in track]
        ys = [p.y for _, p in track]
        if math.hypot(max(xs) - min(xs), max(ys) - min(ys)) <= params.static_max_diameter:
            stationary.append((idx, sum(xs) / len(xs), sum(ys) / len(ys)))

    if not stationary:
        return tracks

    k = len(stationary)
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

    cell_size = params.static_max_diameter
    cells: dict[tuple[int, int], list[int]] = {}
    for pos, (_, cx, cy) in enumerate(stationary):
        key = (math.floor(cx / cell_size), math.floor(cy / cell_size))
        cells.setdefault(key, []).append(pos)

    half_plane_offsets = ((0, 0), (0, 1), (1, -1), (1, 0), (1, 1))
    for (gx, gy), bucket in cells.items():
        for dx, dy in half_plane_offsets:
            other = cells.get((gx + dx, gy + dy))
            if other is None:
                continue
            same_cell = dx == 0 and dy == 0
            for a in bucket:
                ax, ay = stationary[a][1], stationary[a][2]
                for b in other:
                    if same_cell and a >= b:
                        continue
                    if find(a) == find(b):
                        continue
                    if (
                        math.hypot(ax - stationary[b][1], ay - stationary[b][2])
                        <= params.static_max_diameter
                    ):
                        union(a, b)

    groups: dict[int, list[int]] = {}
    for pos in range(k):
        groups.setdefault(find(pos), []).append(stationary[pos][0])

    dropped: set[int] = set()
    for member_indices in groups.values():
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


def _resolve_overlaps(tracks: list[_Track], params: BallSolverParams) -> list[_Track]:
    ordered = sorted(
        tracks,
        key=lambda t: (len(t), sum(p.confidence for _, p in t), -t[0][0]),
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
        if len(remaining) < params.min_track_detections:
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
            if len(sub) >= params.min_track_detections:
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
) -> SolvedBallSegment:
    """Builds Layer 2 ball tracks for one Play Segment from its Layer 1 detections. `params`
    replaces the Camera View's own thresholds, to compare solvers on the same detections."""
    params = params or SOLVER_PARAMS.get(camera_view)
    if params is None:
        raise ValueError(f"Ball tracking is not supported for Camera View {camera_view.value!r}")
    n = segment.end_frame - segment.start_frame + 1
    if n <= 0:
        return SolvedBallSegment(segment.start_frame, segment.end_frame, ())
    if not segment.points:
        return SolvedBallSegment(segment.start_frame, segment.end_frame, (None,) * n)

    linked = _link_detections(segment, params)
    split: list[_Track] = []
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

    def flights_key(
        self,
        segment: PlaySegment,
        ball_layer2_key: str,
        player_layer2_key: str | None,
        recorded: Sequence[RecordedShot],
    ) -> str:
        """Stable cache key for the ball's Flights on `segment`."""
        return ball_flights_cache_key(
            segment,
            ball_layer2_key,
            player_layer2_key,
            recorded,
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
