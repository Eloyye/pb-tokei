"""Ball event detection (contacts, bounces, net crossings), cache serialisation, and evaluation.

Part of Tracking (ADR 0001): Event Processing never reads this. Operates purely on Layer 2 ball
tracks (`SolvedBallSegment`) and optional Layer 2 Player Tracking (`FramePlayerLookup`) so edits to
Player anchors, `team_ends`, or Calibration recompute ball events without re-running Layer 1 GPU
inference.
"""

from __future__ import annotations

import hashlib
import json
import math
import statistics
from collections.abc import Callable, Collection, Iterator, Sequence, Set
from dataclasses import dataclass, replace
from enum import StrEnum
from itertools import pairwise
from typing import TYPE_CHECKING, Any, Literal, Protocol
from uuid import UUID

from pb_tokei.ball_labels import BallMark, LabelledClip, LabelState
from pb_tokei.rally_log import (
    CameraView,
    Certainty,
    ContactKind,
    CourtPoint,
    ErrorKind,
    Fact,
    Game,
    ImagePoint,
    MatchId,
    PlayerId,
    PlaySegment,
    Rally,
    Shot,
)

if TYPE_CHECKING:
    from pb_tokei.ball_tracking import SolvedBallSegment, TrackedBallPoint
    from pb_tokei.calibration import CourtMapping
    from pb_tokei.player_tracking import FramePlayerState

BALL_EVENTS_PAYLOAD_VERSION = 1
"""Bump whenever the ball-events cache JSON layout changes, so older files are rejected."""

BALL_EVENTS_METHOD_VERSION = 5
"""Bump whenever ball-event detection rules or thresholds change, so cached events rebuild."""

VELOCITY_WINDOW_FRAMES = 3
"""Maximum frame span on each side of a candidate frame used to estimate 2D image velocity."""

MIN_SIDE_FRAMES = 2
"""Minimum frame span required on both incoming and outgoing sides to evaluate a turning point."""

GAP_EVENT_MAX_FRAMES = 12
"""Maximum missing frames between two solid runs (`0` = adjacent `track_id` split, `12` = 200 ms at
60 fps) bridged by space-time ray intersection to recover occluded or split contacts and bounces."""

GAP_EVENT_BASE_INTERSECTION_DIST = 0.025
"""Base 2D normalised ray-intersection tolerance for gap-bridged events."""

GAP_EVENT_PER_FRAME_INTERSECTION_DIST = 0.003
"""Additional normalised ray-intersection tolerance per frame of gap span (`f_b - f_a`)."""

GAP_EVENT_TIME_MARGIN_FRAMES = 0.5
"""Sub-frame margin outside `[f_a, f_b]` accepted for the ray intersection time `t*`, ensuring at
least `MIN_SIDE_FRAMES` observations remain strictly on each side of `t*`."""

MIN_MOTION_SPEED = 0.0025
"""Minimum normalised image speed (per frame) required for motion-based contact checks."""

CONTACT_MIN_ANGLE_DEG = 35.0
"""Minimum direction turn (degrees) between incoming and outgoing velocities for a Contact."""

CONTACT_MIN_SPEED_RATIO = 2.0
"""Minimum speed ratio `max(s_in, s_out) / min(s_in, s_out)` for a speed-change Contact."""

CONTACT_MIN_SPEED_DELTA = 0.004
"""Minimum speed magnitude jump `|s_out - s_in|` (normalised/frame) for a speed-change Contact."""

CONTACT_FAR_DEPTH_SCALE = 0.06
"""Perspective attenuation per foot past the net (`y > 0`) for far-court contact thresholds."""

CONTACT_MIN_DEPTH_FACTOR = 0.30
"""Floor on far-court perspective scaling so very high baseline hits stay noise-bounded."""

CONTACT_GRAVITY_MAX_VX_TO_VY_RATIO = 0.45
"""Maximum `|vx_out - vx_in| / (-vy_delta)` treated as gravity-consistent downward curvature."""

CONTACT_GRAVITY_KINK_RATIO = 1.25
"""Minimum `parabola_rms / kink_rms` margin to accept a gravity-consistent downward Contact."""

CONTACT_GRAVITY_MIN_PARABOLA_RMS = 0.0015
"""Minimum smooth-parabola fit residual needed to accept a gravity-consistent downward Contact."""

CONTACT_MIN_SEPARATION_FRAMES = 8
"""Minimum frame separation enforced by non-maximum suppression between Contact events."""

CONTACT_BOX_MARGIN_X_SCALE = 0.45
CONTACT_BOX_MARGIN_TOP_SCALE = 0.35
CONTACT_BOX_MARGIN_BOTTOM_SCALE = 0.08
CONTACT_BOX_MARGIN_MIN = 0.015
CONTACT_BOX_MARGIN_MAX_X = 0.06
CONTACT_BOX_MARGIN_MAX_TOP = 0.07
CONTACT_BOX_MARGIN_MIN_BOTTOM = 0.005
CONTACT_BOX_MARGIN_MAX_BOTTOM = 0.015
FALLBACK_PLAYER_BOX_WIDTH = 0.05
FALLBACK_PLAYER_BOX_HEIGHT = 0.14

BOUNCE_MIN_VY_DELTA = 0.0035
"""Minimum upward vertical impulse `vy_in - vy_out` (normalised/frame) on the near court."""

BOUNCE_FAR_DEPTH_SCALE = 0.035
"""Perspective attenuation per foot past the net (`y > 0`), scaling `BOUNCE_MIN_VY_DELTA` down
toward `~0.0020` at the far baseline (+22 ft)."""

BOUNCE_MAX_OUT_TO_IN_RATIO = 0.20
"""When perspective drift leaves `vy_out > 0`, require at least 80% of incoming downward speed to
be cancelled (`vy_out <= 0.20 * vy_in`), rejecting descending slowdowns."""

BOUNCE_MAX_VX_TO_VY_RATIO = 1.0
"""Maximum `|vx_out - vx_in| / vy_delta` ratio accepted for a ground Bounce."""

BOUNCE_FOOT_BAND_SCALE = 0.12
"""Bottom fraction of a player box treated as floor/ankle height for beside-feet bounces."""

BOUNCE_FOOT_MAX_VX_TO_VY_RATIO = 0.6
"""Tighter vertical-dominance guard when accepting a floor-level Bounce beside a player's feet."""

BOUNCE_OVERLAP_MAX_X_FT = 12.5
"""Maximum court `|x|` (ft) where a pure-vertical floor bounce may override a 2D player overlap."""

BOUNCE_OVERLAP_MAX_Y_FT = 24.0
"""Maximum court `|y|` (ft) where a pure-vertical floor bounce may override a 2D player overlap,
excluding elevated far-baseline contacts whose `z = 0` projection lands behind +25 ft."""

BOUNCE_OVERLAP_MAX_VX_TO_VY_RATIO = 0.25
"""Maximum `|vx_out - vx_in| / vy_delta` for a normal-force bounce overlapping a player's 2D box."""

BOUNCE_OVERLAP_MIN_VY_SCALE = 1.5
"""Extra vertical-impulse factor required when a bounce overlaps a player's 2D box."""

BOUNCE_NEAR_OVERLAP_MIN_VY_IN = 0.004
"""Minimum incoming downward image speed for a near-court bounce overlapping a player's 2D box."""

BOUNCE_NEAR_OVERLAP_MAX_REBOUND_RATIO = 0.85
"""Near-court restitution cap (`-vy_out <= 0.85 * vy_in`) separating floor bounces from upward
near-court paddle hits directed back across the net."""

BOUNCE_FAR_OVERLAP_MIN_UP_SPEED = 0.002
"""Minimum upward image speed (`-vy_out >= 0.002`) for a far-court bounce overlapping a 2D box."""

BOUNCE_FAR_OVERLAP_MIN_REBOUND_RATIO = 1.0
"""Minimum image rebound (`-vy_out >= 1.0 * vy_in`) for a far-court bounce overlapping a 2D box. A
ball landing on the far court is moving away from the camera, which slows its fall in the image and
speeds up its rise. A ball that rises slower than it fell came toward the camera and was hit back by
a player in front of the far court, such as a near player volleying at the kitchen line."""

BOUNCE_CONTACT_SUPPRESS_FRAMES = 2
"""A confirmed ground Bounce suppresses a duplicate Contact candidate within ±N frames."""

BOUNCE_SURROUND_MAX_X_FT = 16.0
"""Maximum court `|x|` (ft from centre) accepted for a ground Bounce."""

BOUNCE_SURROUND_MAX_Y_FT = 32.0
"""Maximum court `|y|` (ft from net) accepted for a ground Bounce."""

BOUNCE_MIN_SEPARATION_FRAMES = 8
"""Minimum frame separation enforced by non-maximum suppression between Bounce events."""

NET_CROSSING_HYSTERESIS_FT = 0.25
"""Minimum `|y|` (ft from net) required on each side to confirm a net crossing."""

NET_CROSSING_MAX_X_FT = 16.0
"""Maximum interpolated `|x|` (ft from centre) at `y = 0` accepted for a Net Crossing."""

NET_CROSSING_MIN_SEPARATION_FRAMES = 6
"""Minimum frame separation enforced between consecutive Net Crossing events."""

CONTACT_EVAL_TOLERANCE_FRAMES = 5
"""Default `±` frame tolerance for matching detected contacts and bounces."""

MISS_TRACK_WINDOW_FRAMES = 2
"""Diagnose misses at the target resolution even when scoring a wider tolerance."""

MIN_INTERVAL_UNITS = 10
"""Fewer scored Rallies or Label Clips than this make the bootstrap intervals unreliable."""

BOOTSTRAP_SEED = 294
BOOTSTRAP_RESAMPLES = 2_000
"""Use the same resampling settings as the ball model rounds in cloud.ball_scores."""

CONFIDENCE_LEVEL = 0.95

_BOUNCE_Y_LOCAL_MAX_EPS = 1e-4
_PEAK_TIE_EPS = 1e-12
_INTERPOLATED_CONFIDENCE_DISCOUNT = 0.8
_GAP_EVENT_CONFIDENCE_DISCOUNT = 0.75
_GAP_EVENT_IMAGE_BOUNDS_SLACK = 0.05

# First field of every contact and bounce score. `_nms` compares it before anything else, so a
# candidate seen inside a continuous run always beats one inferred across a gap.
_SCORE_TIER_CONTINUOUS = 1.0
_SCORE_TIER_GAP = 0.0
_MAX_EVENTS_HEADER_BYTES = 4_096
_MAX_EVENTS_BYTES_PER_FRAME = 512


class BallEventKind(StrEnum):
    CONTACT = "contact"
    BOUNCE = "bounce"
    NET_CROSSING = "net_crossing"


class NetCrossingDirection(StrEnum):
    NEAR_TO_FAR = "near_to_far"
    FAR_TO_NEAR = "far_to_near"


_KIND_ORDER: dict[BallEventKind, int] = {
    BallEventKind.CONTACT: 0,
    BallEventKind.BOUNCE: 1,
    BallEventKind.NET_CROSSING: 2,
}


def _check_frame(frame: int) -> None:
    if isinstance(frame, bool) or not isinstance(frame, int) or frame < 0:
        raise ValueError(f"Event frame must be a non-negative integer, got {frame!r}")


def _check_unit_float(value: float, name: str) -> None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{name} must be a number, got {value!r}")
    if not (math.isfinite(value) and 0.0 <= value <= 1.0):
        raise ValueError(f"{name} must be finite and within [0, 1], got {value!r}")


def _check_image_point(point: ImagePoint) -> None:
    if not isinstance(point, ImagePoint):
        raise ValueError(f"image_point must be an ImagePoint, got {point!r}")
    _check_unit_float(point.x, "image_point.x")
    _check_unit_float(point.y, "image_point.y")


def _check_court_point(point: CourtPoint) -> None:
    if not isinstance(point, CourtPoint):
        raise ValueError(f"court_point must be a CourtPoint, got {point!r}")
    if not (
        not isinstance(point.x, bool)
        and not isinstance(point.y, bool)
        and math.isfinite(point.x)
        and math.isfinite(point.y)
    ):
        raise ValueError(f"court_point must have finite coordinates, got {point!r}")


@dataclass(frozen=True)
class ContactEvent:
    """A detected paddle or body contact with optional attributed hitter."""

    frame: int
    confidence: float
    image_point: ImagePoint
    hitter_id: PlayerId | None
    hitter_confidence: float
    kind: Literal[BallEventKind.CONTACT] = BallEventKind.CONTACT

    def __post_init__(self) -> None:
        _check_frame(self.frame)
        _check_unit_float(self.confidence, "confidence")
        _check_image_point(self.image_point)
        _check_unit_float(self.hitter_confidence, "hitter_confidence")
        if self.kind is not BallEventKind.CONTACT:
            raise ValueError(f"ContactEvent kind must be contact, got {self.kind!r}")
        if self.hitter_id is None and self.hitter_confidence != 0.0:
            raise ValueError(
                f"ContactEvent without hitter_id must have hitter_confidence == 0.0, "
                f"got {self.hitter_confidence!r}"
            )


@dataclass(frozen=True)
class BounceEvent:
    """A detected ground bounce with its court landing position in feet."""

    frame: int
    confidence: float
    image_point: ImagePoint
    court_point: CourtPoint
    kind: Literal[BallEventKind.BOUNCE] = BallEventKind.BOUNCE

    def __post_init__(self) -> None:
        _check_frame(self.frame)
        _check_unit_float(self.confidence, "confidence")
        _check_image_point(self.image_point)
        _check_court_point(self.court_point)
        if self.kind is not BallEventKind.BOUNCE:
            raise ValueError(f"BounceEvent kind must be bounce, got {self.kind!r}")


@dataclass(frozen=True)
class NetCrossingEvent:
    """A detected ball crossing over the net plane (`y = 0` in court coordinates)."""

    frame: int
    confidence: float
    image_point: ImagePoint
    direction: NetCrossingDirection
    kind: Literal[BallEventKind.NET_CROSSING] = BallEventKind.NET_CROSSING

    def __post_init__(self) -> None:
        _check_frame(self.frame)
        _check_unit_float(self.confidence, "confidence")
        _check_image_point(self.image_point)
        if not isinstance(self.direction, NetCrossingDirection):
            raise ValueError(f"Invalid NetCrossingDirection: {self.direction!r}")
        if self.kind is not BallEventKind.NET_CROSSING:
            raise ValueError(f"NetCrossingEvent kind must be net_crossing, got {self.kind!r}")


type BallEvent = ContactEvent | BounceEvent | NetCrossingEvent


@dataclass(frozen=True)
class SolvedBallEvents:
    """Detected ball events for one Play Segment, sorted by `(frame, kind)`."""

    start_frame: int
    end_frame: int
    events: tuple[BallEvent, ...]

    def __post_init__(self) -> None:
        _check_frame(self.start_frame)
        if isinstance(self.end_frame, bool) or not isinstance(self.end_frame, int):
            raise ValueError(f"end_frame must be an integer, got {self.end_frame!r}")
        if self.end_frame < self.start_frame and self.events:
            raise ValueError(
                f"Empty segment bounds {self.start_frame}-{self.end_frame} cannot hold events"
            )
        for event in self.events:
            if not (self.start_frame <= event.frame <= self.end_frame):
                raise ValueError(
                    f"Event frame {event.frame} outside segment bounds "
                    f"[{self.start_frame}, {self.end_frame}]"
                )
        ordered = tuple(sorted(self.events, key=lambda e: (e.frame, _KIND_ORDER[e.kind])))
        object.__setattr__(self, "events", ordered)


class FramePlayerLookup(Protocol):
    """Per-frame Player Tracking state lookup (satisfied directly by `MatchPlayerTracking`)."""

    def frame_state(self, frame: int) -> FramePlayerState: ...


@dataclass(frozen=True)
class _PlayerBox:
    player_id: PlayerId | None
    x1: float
    y1: float
    x2: float
    y2: float


@dataclass(frozen=True)
class _BoxDistance:
    d_rel: float
    d_center: float


@dataclass(frozen=True)
class _PlayerProximity:
    d_rel: float
    d_center: float
    hitter_id: PlayerId | None
    hitter_confidence: float


@dataclass(frozen=True)
class _Kinematics:
    vx_in: float
    vy_in: float
    vx_out: float
    vy_out: float
    s_in: float
    s_out: float
    dv: float
    vy_delta: float
    angle_deg: float
    angle_hit: bool
    speed_ratio: float
    speed_delta: float
    speed_hit: bool
    parabola_rms: float
    kink_rms: float


def _invert_3x3(m: Sequence[Sequence[float]]) -> tuple[tuple[float, float, float], ...]:
    a, b, c = m[0]
    d, e, f = m[1]
    g, h, i = m[2]
    det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g)
    inv_det = 1.0 / det
    return (
        ((e * i - f * h) * inv_det, (c * h - b * i) * inv_det, (b * f - c * e) * inv_det),
        ((f * g - d * i) * inv_det, (a * i - c * g) * inv_det, (c * d - a * f) * inv_det),
        ((d * h - e * g) * inv_det, (b * g - a * h) * inv_det, (a * e - b * d) * inv_det),
    )


def _residual_projector(
    basis: Sequence[tuple[float, float, float]],
) -> tuple[tuple[float, ...], ...]:
    """Residual projection matrix `I - A (A^T A)^-1 A^T` for a `(k, 3)` design matrix `A`."""
    k = len(basis)
    gram = [
        [sum(basis[r][col_a] * basis[r][col_b] for r in range(k)) for col_b in range(3)]
        for col_a in range(3)
    ]
    inv = _invert_3x3(gram)
    a_inv = [
        tuple(sum(basis[r][c] * inv[c][j] for c in range(3)) for j in range(3)) for r in range(k)
    ]
    return tuple(
        tuple(
            (1.0 if r == c else 0.0) - sum(a_inv[r][j] * basis[c][j] for j in range(3))
            for c in range(k)
        )
        for r in range(k)
    )


_KINK_SHIFTS = (-0.5, 0.0, 0.5)

type _Projector = tuple[tuple[float, ...], ...]


def _build_window_projectors() -> dict[tuple[int, int], tuple[_Projector, tuple[_Projector, ...]]]:
    table: dict[tuple[int, int], tuple[_Projector, tuple[_Projector, ...]]] = {}
    for w_in in range(MIN_SIDE_FRAMES, VELOCITY_WINDOW_FRAMES + 1):
        for w_out in range(MIN_SIDE_FRAMES, VELOCITY_WINDOW_FRAMES + 1):
            ts = [float(t) for t in range(-w_in, w_out + 1)]
            quad_basis = [(1.0, t, t * t) for t in ts]
            kink_projs = tuple(
                _residual_projector([(1.0, min(t - s, 0.0), max(t - s, 0.0)) for t in ts])
                for s in _KINK_SHIFTS
            )
            table[w_in, w_out] = (_residual_projector(quad_basis), kink_projs)
    return table


_WINDOW_PROJECTORS = _build_window_projectors()


def _projected_rms(
    projector: _Projector,
    xs: Sequence[float],
    ys: Sequence[float],
) -> float:
    k = len(projector)
    sq_sum = 0.0
    for row in projector:
        rx = sum(coef * x for coef, x in zip(row, xs, strict=True))
        ry = sum(coef * y for coef, y in zip(row, ys, strict=True))
        sq_sum += rx * rx + ry * ry
    return math.sqrt(sq_sum / k)


def _contiguous_runs(
    solved: SolvedBallSegment, repeated_frames: Collection[int]
) -> list[list[tuple[int, TrackedBallPoint]]]:
    """Unbroken stretches of one track. `repeated_frames` show the picture before them again, so
    they are left out without breaking a run."""
    runs: list[list[tuple[int, TrackedBallPoint]]] = []
    current: list[tuple[int, TrackedBallPoint]] = []
    current_tid: int | None = None

    for offset, pt in enumerate(solved.points):
        frame = solved.start_frame + offset
        if frame in repeated_frames:
            continue
        if pt is None:
            if current:
                runs.append(current)
                current = []
                current_tid = None
            continue
        if current_tid is None or pt.track_id != current_tid:
            if current:
                runs.append(current)
            current = [(frame, pt)]
            current_tid = pt.track_id
        else:
            current.append((frame, pt))

    if current:
        runs.append(current)
    return runs


def _frames_per_picture(solved: SolvedBallSegment, repeated_frames: Collection[int]) -> float:
    """How many 60 fps frames pass between neighbouring points of a run: 1.2 in 50 fps footage and
    2.4 in 25 fps.

    It is one average for the segment, and the right one to scale speeds by. A 25 fps picture stays
    on screen for 2 or 3 frames in turn, but the broadcast took its pictures evenly, 2.4 apart.
    """
    n = len(solved.points)
    repeats = sum(solved.start_frame <= f <= solved.end_frame for f in repeated_frames)
    return n / (n - repeats) if repeats < n else 1.0


def _ols_velocity(points: Sequence[TrackedBallPoint]) -> tuple[float, float]:
    k = len(points)
    if k == 3:
        return (
            0.5 * (points[2].x - points[0].x),
            0.5 * (points[2].y - points[0].y),
        )
    t_bar = 0.5 * (k - 1)
    denom = sum((t - t_bar) ** 2 for t in range(k))
    x0 = points[0].x
    y0 = points[0].y
    vx = sum((t - t_bar) * (points[t].x - x0) for t in range(k)) / denom
    vy = sum((t - t_bar) * (points[t].y - y0) for t in range(k)) / denom
    return vx, vy


def _ols_line(
    window: Sequence[tuple[int, TrackedBallPoint]], frames_per_picture: float
) -> tuple[float, float, float, float, float]:
    """Fit linear `(t_bar, x_bar, y_bar, vx, vy)` to a slice of a run, in 60 fps frames."""
    k = len(window)
    t_bar = 0.5 * (window[0][0] + window[-1][0])
    x_bar = sum(pt.x for _, pt in window) / k
    y_bar = sum(pt.y for _, pt in window) / k
    vx, vy = _ols_velocity([pt for _, pt in window])
    return t_bar, x_bar, y_bar, vx / frames_per_picture, vy / frames_per_picture


def _contact_depth_factor(court_point: CourtPoint | None) -> float:
    if court_point is None:
        return 1.0
    far_ft = max(0.0, court_point.y)
    return max(CONTACT_MIN_DEPTH_FACTOR, 1.0 / (1.0 + CONTACT_FAR_DEPTH_SCALE * far_ft))


def _build_kinematics(
    vx_in: float,
    vy_in: float,
    vx_out: float,
    vy_out: float,
    parabola_rms: float,
    kink_rms: float,
    court_point: CourtPoint | None,
) -> _Kinematics:
    s_in = math.hypot(vx_in, vy_in)
    s_out = math.hypot(vx_out, vy_out)
    dv = math.hypot(vx_out - vx_in, vy_out - vy_in)
    vy_delta = vy_in - vy_out

    depth_factor = _contact_depth_factor(court_point)
    min_speed = MIN_MOTION_SPEED * depth_factor
    min_speed_delta = CONTACT_MIN_SPEED_DELTA * depth_factor

    if s_in >= min_speed and s_out >= min_speed:
        cos_theta = max(-1.0, min(1.0, (vx_in * vx_out + vy_in * vy_out) / (s_in * s_out)))
        angle_deg = math.degrees(math.acos(cos_theta))
        angle_hit = angle_deg >= CONTACT_MIN_ANGLE_DEG
    else:
        angle_deg = 0.0
        angle_hit = False

    max_s = max(s_in, s_out)
    min_s = min(s_in, s_out)
    speed_delta = abs(s_out - s_in)
    speed_ratio = max_s / max(min_s, 1e-9) if max_s > 0.0 else 1.0
    speed_hit = (
        max_s >= min_speed
        and speed_ratio >= CONTACT_MIN_SPEED_RATIO
        and speed_delta >= min_speed_delta
    )

    return _Kinematics(
        vx_in=vx_in,
        vy_in=vy_in,
        vx_out=vx_out,
        vy_out=vy_out,
        s_in=s_in,
        s_out=s_out,
        dv=dv,
        vy_delta=vy_delta,
        angle_deg=angle_deg,
        angle_hit=angle_hit,
        speed_ratio=speed_ratio,
        speed_delta=speed_delta,
        speed_hit=speed_hit,
        parabola_rms=parabola_rms,
        kink_rms=kink_rms,
    )


def _compute_run_kinematics(
    run: Sequence[tuple[int, TrackedBallPoint]], frames_per_picture: float
) -> list[_Kinematics | None]:
    n = len(run)
    pts = [pt for _, pt in run]
    out: list[_Kinematics | None] = [None] * n
    for i in range(MIN_SIDE_FRAMES, n - MIN_SIDE_FRAMES):
        w_in = min(VELOCITY_WINDOW_FRAMES, i)
        w_out = min(VELOCITY_WINDOW_FRAMES, (n - 1) - i)
        vx_in, vy_in = _ols_velocity(pts[i - w_in : i + 1])
        vx_out, vy_out = _ols_velocity(pts[i : i + w_out + 1])

        window_pts = pts[i - w_in : i + w_out + 1]
        xs = [p.x for p in window_pts]
        ys = [p.y for p in window_pts]
        quad_proj, kink_projs = _WINDOW_PROJECTORS[w_in, w_out]
        parabola_rms = _projected_rms(quad_proj, xs, ys)
        kink_rms = min(_projected_rms(kp, xs, ys) for kp in kink_projs)

        out[i] = _build_kinematics(
            vx_in / frames_per_picture,
            vy_in / frames_per_picture,
            vx_out / frames_per_picture,
            vy_out / frames_per_picture,
            parabola_rms,
            kink_rms,
            pts[i].court_point,
        )
    return out


def _collect_frame_boxes(state: FramePlayerState) -> tuple[_PlayerBox, ...]:
    boxes: list[_PlayerBox] = []
    represented: set[PlayerId] = set()

    for pid, st in state.players.items():
        if st.bbox is not None:
            x1, y1, x2, y2 = st.bbox
            if all(math.isfinite(v) for v in (x1, y1, x2, y2)):
                boxes.append(_PlayerBox(pid, min(x1, x2), min(y1, y2), max(x1, x2), max(y1, y2)))
                represented.add(pid)
                continue
        if st.image_point is not None:
            ix, iy = st.image_point.x, st.image_point.y
            if math.isfinite(ix) and math.isfinite(iy):
                half_w = 0.5 * FALLBACK_PLAYER_BOX_WIDTH
                boxes.append(
                    _PlayerBox(
                        pid,
                        max(0.0, ix - half_w),
                        max(0.0, iy - FALLBACK_PLAYER_BOX_HEIGHT),
                        min(1.0, ix + half_w),
                        min(1.0, iy),
                    )
                )
                represented.add(pid)

    for det in state.detections:
        if det.player_id is not None and det.player_id in represented:
            continue
        if not all(math.isfinite(v) for v in (det.x1, det.y1, det.x2, det.y2)):
            continue
        boxes.append(
            _PlayerBox(
                det.player_id,
                min(det.x1, det.x2),
                min(det.y1, det.y2),
                max(det.x1, det.x2),
                max(det.y1, det.y2),
            )
        )
        if det.player_id is not None:
            represented.add(det.player_id)

    return tuple(boxes)


def _box_distance(bx: float, by: float, box: _PlayerBox) -> _BoxDistance:
    w = max(0.0, box.x2 - box.x1)
    h = max(0.0, box.y2 - box.y1)
    mx = min(CONTACT_BOX_MARGIN_MAX_X, max(CONTACT_BOX_MARGIN_MIN, CONTACT_BOX_MARGIN_X_SCALE * w))
    my_top = min(
        CONTACT_BOX_MARGIN_MAX_TOP,
        max(CONTACT_BOX_MARGIN_MIN, CONTACT_BOX_MARGIN_TOP_SCALE * h),
    )
    my_bottom = min(
        CONTACT_BOX_MARGIN_MAX_BOTTOM,
        max(CONTACT_BOX_MARGIN_MIN_BOTTOM, CONTACT_BOX_MARGIN_BOTTOM_SCALE * h),
    )

    if bx < box.x1:
        dx = box.x1 - bx
    elif bx > box.x2:
        dx = bx - box.x2
    else:
        dx = 0.0

    if by < box.y1:
        ny = (box.y1 - by) / my_top
    elif by > box.y2:
        ny = (by - box.y2) / my_bottom
    else:
        ny = 0.0

    d_rel = math.hypot(dx / mx, ny)
    d_center = math.hypot(bx - 0.5 * (box.x1 + box.x2), by - 0.5 * (box.y1 + box.y2))
    return _BoxDistance(d_rel=d_rel, d_center=d_center)


def _nearest_player_proximity(
    bx: float,
    by: float,
    boxes: Sequence[_PlayerBox],
) -> _PlayerProximity | None:
    if not boxes:
        return None
    ranked = sorted(
        ((_box_distance(bx, by, box), box.player_id) for box in boxes),
        key=lambda item: (
            item[0].d_rel,
            item[0].d_center,
            item[1] is None,
            "" if item[1] is None else str(item[1]),
        ),
    )
    best_dist, best_pid = ranked[0]
    if best_pid is None or best_dist.d_rel > 1.0:
        return _PlayerProximity(best_dist.d_rel, best_dist.d_center, best_pid, 0.0)

    prox_score = max(0.0, 1.0 - 0.45 * best_dist.d_rel)
    second = next((item for item in ranked[1:] if item[1] != best_pid), None)
    if second is None:
        margin_factor = 1.0
    else:
        second_dist = second[0]
        sep = (second_dist.d_rel - best_dist.d_rel) + 4.0 * max(
            0.0, second_dist.d_center - best_dist.d_center
        )
        margin_factor = 0.35 + 0.65 * min(1.0, max(0.0, sep) / 1.5)
    hitter_conf = max(1e-3, min(1.0, prox_score * margin_factor))
    return _PlayerProximity(best_dist.d_rel, best_dist.d_center, best_pid, hitter_conf)


def _point_det_quality(pt: TrackedBallPoint) -> float:
    return max(0.1, pt.confidence) * (_INTERPOLATED_CONFIDENCE_DISCOUNT if pt.interpolated else 1.0)


def _contact_confidence(
    det_quality: float,
    court_point: CourtPoint | None,
    kin: _Kinematics,
    prox: _PlayerProximity,
) -> float:
    angle_term = (
        min(
            1.0,
            0.5 + 0.5 * (kin.angle_deg - CONTACT_MIN_ANGLE_DEG) / (180.0 - CONTACT_MIN_ANGLE_DEG),
        )
        if kin.angle_hit
        else 0.0
    )
    if kin.speed_hit:
        min_speed_delta = CONTACT_MIN_SPEED_DELTA * _contact_depth_factor(court_point)
        ratio_norm = min(1.0, (kin.speed_ratio - CONTACT_MIN_SPEED_RATIO) / 4.0)
        delta_norm = min(
            1.0,
            max(0.0, kin.speed_delta - min_speed_delta) / (4.0 * min_speed_delta),
        )
        speed_term = 0.5 + 0.5 * max(ratio_norm, delta_norm)
    else:
        speed_term = 0.0
    kin_strength = max(angle_term, speed_term)
    prox_strength = max(0.0, 1.0 - 0.35 * prox.d_rel)
    return max(1e-3, min(1.0, det_quality * (0.55 * kin_strength + 0.45 * prox_strength)))


def _bounce_min_vy_delta(court_point: CourtPoint) -> float:
    """Depth-scaled minimum upward vertical impulse `vy_in - vy_out` for a ground Bounce."""
    far_ft = max(0.0, court_point.y)
    return BOUNCE_MIN_VY_DELTA / (1.0 + BOUNCE_FAR_DEPTH_SCALE * far_ft)


def _bounce_confidence(
    det_quality: float, vy_delta: float, min_vy_delta: float = BOUNCE_MIN_VY_DELTA
) -> float:
    turn_strength = min(
        1.0,
        0.5 + 0.5 * (vy_delta - min_vy_delta) / (4.0 * min_vy_delta),
    )
    return max(1e-3, min(1.0, det_quality * turn_strength))


def _net_crossing_confidence(pt: TrackedBallPoint, cross_x: float) -> float:
    det_quality = max(0.1, pt.confidence) * (
        _INTERPOLATED_CONFIDENCE_DISCOUNT if pt.interpolated else 1.0
    )
    abs_x = abs(cross_x)
    if abs_x <= 10.0:
        lateral_factor = 1.0
    else:
        span = max(1e-6, NET_CROSSING_MAX_X_FT - 10.0)
        lateral_factor = max(0.6, 1.0 - 0.4 * (abs_x - 10.0) / span)
    return max(1e-3, min(1.0, det_quality * lateral_factor))


def _nms[E: ContactEvent | BounceEvent | NetCrossingEvent](
    candidates: Sequence[tuple[tuple[float, ...], E]],
    min_separation: int,
) -> list[E]:
    ordered = sorted(candidates, key=lambda item: item[0], reverse=True)
    kept: list[E] = []
    for _, event in ordered:
        if any(abs(event.frame - existing.frame) < min_separation for existing in kept):
            continue
        kept.append(event)
    kept.sort(key=lambda e: e.frame)
    return kept


def _detect_net_crossings_in_run(
    run: Sequence[tuple[int, TrackedBallPoint]],
) -> list[tuple[tuple[float, ...], NetCrossingEvent]]:
    mapped: list[tuple[int, TrackedBallPoint, CourtPoint]] = [
        (frame, pt, pt.court_point) for frame, pt in run if pt.court_point is not None
    ]
    if len(mapped) < 2:
        return []

    out: list[tuple[tuple[float, ...], NetCrossingEvent]] = []
    confirmed_side: int | None = None
    last_confirmed_idx = -1

    for idx, (_frame, _pt, cp) in enumerate(mapped):
        if cp.y <= -NET_CROSSING_HYSTERESIS_FT:
            side = -1
        elif cp.y >= NET_CROSSING_HYSTERESIS_FT:
            side = 1
        else:
            continue

        if confirmed_side is None:
            confirmed_side = side
            last_confirmed_idx = idx
            continue
        if side == confirmed_side:
            last_confirmed_idx = idx
            continue

        direction = (
            NetCrossingDirection.NEAR_TO_FAR
            if confirmed_side < 0
            else NetCrossingDirection.FAR_TO_NEAR
        )
        cross_idx = last_confirmed_idx
        for k in range(idx - 1, last_confirmed_idx - 1, -1):
            yk = mapped[k][2].y
            if (confirmed_side < 0 and yk <= 0.0) or (confirmed_side > 0 and yk >= 0.0):
                cross_idx = k
                break

        f_a, pt_a, cp_a = mapped[cross_idx]
        f_b, pt_b, cp_b = mapped[cross_idx + 1]
        dy = cp_b.y - cp_a.y
        t = 0.0 if abs(dy) <= 1e-12 else max(0.0, min(1.0, -cp_a.y / dy))
        cross_x = cp_a.x + t * (cp_b.x - cp_a.x)

        confirmed_side = side
        last_confirmed_idx = idx

        if abs(cross_x) > NET_CROSSING_MAX_X_FT:
            continue

        if abs(cp_a.y) <= abs(cp_b.y):
            chosen_frame, chosen_pt, chosen_abs_y = f_a, pt_a, abs(cp_a.y)
        else:
            chosen_frame, chosen_pt, chosen_abs_y = f_b, pt_b, abs(cp_b.y)

        conf = _net_crossing_confidence(chosen_pt, cross_x)
        event = NetCrossingEvent(
            frame=chosen_frame,
            confidence=conf,
            image_point=ImagePoint(chosen_pt.x, chosen_pt.y),
            direction=direction,
        )
        score = (conf, -chosen_abs_y, 0.0 if chosen_pt.interpolated else 1.0, float(-chosen_frame))
        out.append((score, event))

    return out


def _is_velocity_impulse_peak(kinematics: Sequence[_Kinematics | None], index: int) -> bool:
    kin = kinematics[index]
    if kin is None:
        return False
    for neighbor_idx in (index - 1, index + 1):
        neighbor = kinematics[neighbor_idx]
        if neighbor is not None and neighbor.dv > kin.dv + _PEAK_TIE_EPS:
            return False
    return True


def _is_smooth_gravity_arc(kin: _Kinematics) -> bool:
    """Whether a downward-accelerating turn is consistent with smooth free-flight gravity."""
    if kin.vy_delta >= 0.0:
        return False
    vx_delta = abs(kin.vx_out - kin.vx_in)
    if vx_delta > CONTACT_GRAVITY_MAX_VX_TO_VY_RATIO * (-kin.vy_delta):
        return False
    return (
        kin.parabola_rms <= CONTACT_GRAVITY_KINK_RATIO * kin.kink_rms
        or kin.parabola_rms <= CONTACT_GRAVITY_MIN_PARABOLA_RMS
    )


def _is_pure_floor_bounce(
    kin: _Kinematics,
    court_point: CourtPoint | None,
    min_vy_delta: float,
) -> bool:
    """Whether a vertical bounce candidate satisfies pure court-normal bounce physics even when
    its 2D floor projection overlaps a player's bounding box."""
    if court_point is None:
        return False
    if abs(court_point.x) > BOUNCE_OVERLAP_MAX_X_FT or abs(court_point.y) > BOUNCE_OVERLAP_MAX_Y_FT:
        return False
    if kin.vy_delta < BOUNCE_OVERLAP_MIN_VY_SCALE * min_vy_delta:
        return False
    vx_delta = abs(kin.vx_out - kin.vx_in)
    if vx_delta > BOUNCE_OVERLAP_MAX_VX_TO_VY_RATIO * kin.vy_delta:
        return False
    if court_point.y < 0.0:
        return (
            kin.vy_in >= BOUNCE_NEAR_OVERLAP_MIN_VY_IN
            and -kin.vy_out <= BOUNCE_NEAR_OVERLAP_MAX_REBOUND_RATIO * kin.vy_in
        )
    return (
        kin.vy_out <= -BOUNCE_FAR_OVERLAP_MIN_UP_SPEED
        and -kin.vy_out >= BOUNCE_FAR_OVERLAP_MIN_REBOUND_RATIO * kin.vy_in
    )


def _is_in_paddle_zone(
    bx: float,
    by: float,
    kin: _Kinematics,
    boxes: Sequence[_PlayerBox],
    *,
    court_point: CourtPoint | None = None,
    min_vy_delta: float = BOUNCE_MIN_VY_DELTA,
) -> bool:
    """Whether a vertical bounce candidate falls inside a player's paddle reach rather than on the
    court floor (pure normal-force bounce or beside their feet)."""
    if not boxes:
        return False
    if _is_pure_floor_bounce(kin, court_point, min_vy_delta):
        return False
    vx_delta = abs(kin.vx_out - kin.vx_in)
    pure_vertical = kin.vy_delta > 0.0 and vx_delta <= BOUNCE_FOOT_MAX_VX_TO_VY_RATIO * kin.vy_delta
    for box in boxes:
        if _box_distance(bx, by, box).d_rel > 1.0:
            continue
        h = max(0.0, box.y2 - box.y1)
        beside_feet = (bx < box.x1 or bx > box.x2) and by >= box.y2 - BOUNCE_FOOT_BAND_SCALE * h
        if beside_feet and pure_vertical:
            continue
        return True
    return False


def _is_contact_turn(kin: _Kinematics) -> bool:
    """Whether the motion change is one a paddle makes rather than free flight."""
    return (kin.angle_hit or kin.speed_hit) and not _is_smooth_gravity_arc(kin)


def _player_in_reach(x: float, y: float, boxes: Sequence[_PlayerBox]) -> _PlayerProximity | None:
    prox = _nearest_player_proximity(x, y, boxes)
    return prox if prox is not None and prox.d_rel <= 1.0 else None


def player_in_reach_at(
    frame: int, x: float, y: float, player_tracking: FramePlayerLookup | None
) -> tuple[PlayerId | None, float]:
    """The Player near enough to have hit the ball at `(x, y)`, with a confidence, or None."""
    if player_tracking is None:
        return None, 0.0
    prox = _player_in_reach(x, y, _collect_frame_boxes(player_tracking.frame_state(frame)))
    if prox is None or prox.hitter_id is None:
        return None, 0.0
    return prox.hitter_id, prox.hitter_confidence


def _bounce_gate(
    kin: _Kinematics,
    court_point: CourtPoint,
    x: float,
    y: float,
    chord_y: float,
    boxes: Callable[[], tuple[_PlayerBox, ...]],
) -> float | None:
    """The minimum `vy_delta` this bounce had to reach, or None when it is not a floor bounce."""
    if kin.vy_delta <= 0.0:
        return None
    # Require an actual rebound (or >=80% cancellation of downward speed under strong far->near
    # perspective drift) so a descending slowdown is never mistaken for a ground Bounce.
    if kin.vy_out > 0.0 and (
        kin.vy_in <= 0.0 or kin.vy_out > BOUNCE_MAX_OUT_TO_IN_RATIO * kin.vy_in
    ):
        return None
    if (
        abs(court_point.x) > BOUNCE_SURROUND_MAX_X_FT
        or abs(court_point.y) > BOUNCE_SURROUND_MAX_Y_FT
    ):
        return None
    min_vy_delta = _bounce_min_vy_delta(court_point)
    if kin.vy_delta < min_vy_delta:
        return None
    if abs(kin.vx_out - kin.vx_in) > BOUNCE_MAX_VX_TO_VY_RATIO * kin.vy_delta:
        return None
    # Perspective-invariant upward curvature: `y` lies at or below the linear chord through the
    # points either side (cancelling linear near->far or far->near perspective drift while
    # rejecting smooth gravity arcs and lob apices).
    if y < chord_y - _BOUNCE_Y_LOCAL_MAX_EPS:
        return None
    if _is_in_paddle_zone(x, y, kin, boxes(), court_point=court_point, min_vy_delta=min_vy_delta):
        return None
    return min_vy_delta


def _contact_candidate_at(
    run: Sequence[tuple[int, TrackedBallPoint]],
    kinematics: Sequence[_Kinematics | None],
    index: int,
    boxes_at: Callable[[int], tuple[_PlayerBox, ...]],
) -> tuple[tuple[float, ...], ContactEvent] | None:
    kin = kinematics[index]
    if kin is None or not _is_contact_turn(kin):
        return None
    if not _is_velocity_impulse_peak(kinematics, index):
        return None
    frame, pt = run[index]
    prox = _player_in_reach(pt.x, pt.y, boxes_at(frame))
    if prox is None:
        return None
    conf = _contact_confidence(_point_det_quality(pt), pt.court_point, kin, prox)
    event = ContactEvent(
        frame=frame,
        confidence=conf,
        image_point=ImagePoint(pt.x, pt.y),
        hitter_id=prox.hitter_id,
        hitter_confidence=prox.hitter_confidence,
    )
    score = (
        _SCORE_TIER_CONTINUOUS,
        kin.dv,
        -prox.d_rel,
        0.0 if pt.interpolated else 1.0,
        conf,
        float(-frame),
    )
    return score, event


def _whole_track_vertical_turn_ties(
    kinematics: Sequence[_Kinematics | None],
    index: int,
) -> list[int] | None:
    kin = kinematics[index]
    if kin is None:
        return None
    lo = max(0, index - VELOCITY_WINDOW_FRAMES)
    hi = min(len(kinematics), index + VELOCITY_WINDOW_FRAMES + 1)
    tied: list[int] = []
    for j in range(lo, hi):
        other = kinematics[j]
        if other is None:
            continue
        if other.vy_delta > kin.vy_delta + _PEAK_TIE_EPS:
            return None
        if j != index and abs(other.vy_delta - kin.vy_delta) <= _PEAK_TIE_EPS:
            tied.append(j)
    return tied


def _bounce_candidate_at(
    run: Sequence[tuple[int, TrackedBallPoint]],
    kinematics: Sequence[_Kinematics | None],
    index: int,
    boxes_at: Callable[[int], tuple[_PlayerBox, ...]],
) -> tuple[tuple[float, ...], BounceEvent] | None:
    kin = kinematics[index]
    if kin is None:
        return None
    frame, pt = run[index]
    cp = pt.court_point
    if cp is None:
        return None
    chord_y = 0.5 * (run[index - 1][1].y + run[index + 1][1].y)
    min_vy_delta = _bounce_gate(kin, cp, pt.x, pt.y, chord_y, lambda: boxes_at(frame))
    if min_vy_delta is None:
        return None

    tied_indices = _whole_track_vertical_turn_ties(kinematics, index)
    if tied_indices is None:
        return None

    for tied_idx in tied_indices:
        tied_kin = kinematics[tied_idx]
        tied_frame, tied_pt = run[tied_idx]
        tied_cp = tied_pt.court_point
        tied_min = _bounce_min_vy_delta(tied_cp) if tied_cp is not None else min_vy_delta
        if tied_kin is not None and _is_in_paddle_zone(
            tied_pt.x,
            tied_pt.y,
            tied_kin,
            boxes_at(tied_frame),
            court_point=tied_cp,
            min_vy_delta=tied_min,
        ):
            return None

    conf = _bounce_confidence(_point_det_quality(pt), kin.vy_delta, min_vy_delta)
    bounce = BounceEvent(
        frame=frame,
        confidence=conf,
        image_point=ImagePoint(pt.x, pt.y),
        court_point=cp,
    )
    score = (
        _SCORE_TIER_CONTINUOUS,
        kin.vy_delta,
        pt.y,
        0.0 if pt.interpolated else 1.0,
        conf,
        float(-frame),
    )
    return score, bounce


@dataclass(frozen=True)
class _GapIntersection:
    event_frame: int
    t_star: float
    ix: float
    iy: float
    sep: float
    max_sep: float
    gap: int
    chord_y: float
    kin: _Kinematics
    contact_cp: CourtPoint | None
    bounce_cp: CourtPoint | None
    det_quality: float


def _interpolate_gap_court_point(
    win_a: Sequence[tuple[int, TrackedBallPoint]],
    win_b: Sequence[tuple[int, TrackedBallPoint]],
    t_star: float,
    *,
    require_both: bool,
) -> CourtPoint | None:
    left = next(
        ((f, pt.court_point) for f, pt in reversed(win_a) if pt.court_point is not None),
        None,
    )
    right = next(
        ((f, pt.court_point) for f, pt in win_b if pt.court_point is not None),
        None,
    )
    if left is not None and right is not None:
        f_a, cp_a = left
        f_b, cp_b = right
        alpha = max(0.0, min(1.0, (t_star - f_a) / max(1, f_b - f_a)))
        return CourtPoint(
            cp_a.x + alpha * (cp_b.x - cp_a.x),
            cp_a.y + alpha * (cp_b.y - cp_a.y),
        )
    single = left if left is not None else right
    if single is None:
        return None
    f_c, cp_c = single
    if require_both and abs(t_star - f_c) > 1.0:
        return None
    return cp_c


def _intersect_gap_runs(
    run_a: Sequence[tuple[int, TrackedBallPoint]],
    run_b: Sequence[tuple[int, TrackedBallPoint]],
    solved_start: int,
    solved_end: int,
    frames_per_picture: float,
) -> _GapIntersection | None:
    """Solve space-time ray intersection between adjacent solid runs separated by a short gap
    or `track_id` split."""
    f_a, p_a = run_a[-1]
    f_b, p_b = run_b[0]
    gap = f_b - f_a - 1
    if gap < 0 or gap > GAP_EVENT_MAX_FRAMES:
        return None

    k_a = min(VELOCITY_WINDOW_FRAMES + 1, len(run_a))
    k_b = min(VELOCITY_WINDOW_FRAMES + 1, len(run_b))
    win_a = run_a[-k_a:]
    win_b = run_b[:k_b]

    t_bar_a, x_bar_a, y_bar_a, vx_in, vy_in = _ols_line(win_a, frames_per_picture)
    t_bar_b, x_bar_b, y_bar_b, vx_out, vy_out = _ols_line(win_b, frames_per_picture)

    dvx = vx_out - vx_in
    dvy = vy_out - vy_in
    dv_sq = dvx * dvx + dvy * dvy
    if dv_sq <= 1e-18:
        return None

    # Shift time around the gap midpoint so large frame indices stay well-conditioned.
    t0 = 0.5 * (f_a + f_b)
    px_in_0 = x_bar_a + vx_in * (t0 - t_bar_a)
    py_in_0 = y_bar_a + vy_in * (t0 - t_bar_a)
    px_out_0 = x_bar_b + vx_out * (t0 - t_bar_b)
    py_out_0 = y_bar_b + vy_out * (t0 - t_bar_b)
    d0x = px_out_0 - px_in_0
    d0y = py_out_0 - py_in_0
    tau_star = -(d0x * dvx + d0y * dvy) / dv_sq
    t_star = t0 + tau_star

    if t_star < f_a - GAP_EVENT_TIME_MARGIN_FRAMES or t_star > f_b + GAP_EVENT_TIME_MARGIN_FRAMES:
        return None

    px_in = px_in_0 + vx_in * tau_star
    py_in = py_in_0 + vy_in * tau_star
    px_out = px_out_0 + vx_out * tau_star
    py_out = py_out_0 + vy_out * tau_star
    sep = math.hypot(px_out - px_in, py_out - py_in)
    max_sep = GAP_EVENT_BASE_INTERSECTION_DIST + GAP_EVENT_PER_FRAME_INTERSECTION_DIST * (f_b - f_a)
    if sep > max_sep:
        return None

    raw_x = 0.5 * (px_in + px_out)
    raw_y = 0.5 * (py_in + py_out)
    if (
        raw_x < -_GAP_EVENT_IMAGE_BOUNDS_SLACK
        or raw_x > 1.0 + _GAP_EVENT_IMAGE_BOUNDS_SLACK
        or raw_y < -_GAP_EVENT_IMAGE_BOUNDS_SLACK
        or raw_y > 1.0 + _GAP_EVENT_IMAGE_BOUNDS_SLACK
    ):
        return None
    ix = min(1.0, max(0.0, raw_x))
    iy = min(1.0, max(0.0, raw_y))
    event_frame = max(solved_start, min(solved_end, round(t_star)))

    combined = (*win_a, *win_b)
    ts = [float(f) - t_star for f, _ in combined]
    xs = [pt.x for _, pt in combined]
    ys = [pt.y for _, pt in combined]
    quad_proj = _residual_projector([(1.0, t, t * t) for t in ts])
    kink_proj = _residual_projector([(1.0, min(t, 0.0), max(t, 0.0)) for t in ts])
    parabola_rms = _projected_rms(quad_proj, xs, ys)
    kink_rms = _projected_rms(kink_proj, xs, ys)

    contact_cp = _interpolate_gap_court_point(win_a, win_b, t_star, require_both=False)
    bounce_cp = _interpolate_gap_court_point(win_a, win_b, t_star, require_both=True)
    kin = _build_kinematics(vx_in, vy_in, vx_out, vy_out, parabola_rms, kink_rms, contact_cp)

    f_left, p_left = win_a[0]
    f_right, p_right = win_b[-1]
    alpha_w = (t_star - f_left) / (f_right - f_left)
    chord_y = p_left.y + alpha_w * (p_right.y - p_left.y)
    det_quality = max(0.1, min(p_a.confidence, p_b.confidence)) * _GAP_EVENT_CONFIDENCE_DISCOUNT

    return _GapIntersection(
        event_frame=event_frame,
        t_star=t_star,
        ix=ix,
        iy=iy,
        sep=sep,
        max_sep=max_sep,
        gap=gap,
        chord_y=chord_y,
        kin=kin,
        contact_cp=contact_cp,
        bounce_cp=bounce_cp,
        det_quality=det_quality,
    )


def _solid_run_pairs[T](runs: Sequence[Sequence[T]]) -> Iterator[tuple[Sequence[T], Sequence[T]]]:
    """Neighbouring runs long enough to fit a line each side, skipping stray fragments between."""
    return pairwise(run for run in runs if len(run) >= MIN_SIDE_FRAMES + 1)


def _gap_candidates_between(
    run_a: Sequence[tuple[int, TrackedBallPoint]],
    run_b: Sequence[tuple[int, TrackedBallPoint]],
    solved_start: int,
    solved_end: int,
    boxes_at: Callable[[int], tuple[_PlayerBox, ...]],
    frames_per_picture: float,
) -> tuple[
    tuple[tuple[float, ...], ContactEvent] | None,
    tuple[tuple[float, ...], BounceEvent] | None,
]:
    hit = _intersect_gap_runs(run_a, run_b, solved_start, solved_end, frames_per_picture)
    if hit is None:
        return None, None

    kin = hit.kin
    boxes = boxes_at(hit.event_frame)

    contact_cand: tuple[tuple[float, ...], ContactEvent] | None = None
    min_speed = MIN_MOTION_SPEED * _contact_depth_factor(hit.contact_cp)
    speed_has_motion = kin.angle_hit or min(kin.s_in, kin.s_out) >= 0.5 * min_speed
    if speed_has_motion and _is_contact_turn(kin):
        prox = _player_in_reach(hit.ix, hit.iy, boxes)
        if prox is not None:
            conf = _contact_confidence(hit.det_quality, hit.contact_cp, kin, prox)
            event = ContactEvent(
                frame=hit.event_frame,
                confidence=conf,
                image_point=ImagePoint(hit.ix, hit.iy),
                hitter_id=prox.hitter_id,
                hitter_confidence=prox.hitter_confidence,
            )
            score = (
                _SCORE_TIER_GAP,
                kin.dv,
                -prox.d_rel,
                -hit.sep,
                conf,
                float(-hit.event_frame),
            )
            contact_cand = (score, event)

    bounce_cand: tuple[tuple[float, ...], BounceEvent] | None = None
    cp = hit.bounce_cp
    if cp is not None:
        min_vy_delta = _bounce_gate(kin, cp, hit.ix, hit.iy, hit.chord_y, lambda: boxes)
        if min_vy_delta is not None:
            conf = _bounce_confidence(hit.det_quality, kin.vy_delta, min_vy_delta)
            bounce = BounceEvent(
                frame=hit.event_frame,
                confidence=conf,
                image_point=ImagePoint(hit.ix, hit.iy),
                court_point=cp,
            )
            score = (
                _SCORE_TIER_GAP,
                kin.vy_delta,
                hit.iy,
                -hit.sep,
                conf,
                float(-hit.event_frame),
            )
            bounce_cand = (score, bounce)

    return contact_cand, bounce_cand


def detect_ball_events(
    solved: SolvedBallSegment,
    player_tracking: FramePlayerLookup | None = None,
    repeated_frames: Collection[int] = (),
) -> SolvedBallEvents:
    """Detects contacts, bounces, and net crossings on one solved Layer 2 ball segment.

    `repeated_frames` show the picture before them again. The ball seems to stop there, so its
    motion is measured over the other frames.
    """
    if solved.end_frame < solved.start_frame or not solved.points:
        return SolvedBallEvents(solved.start_frame, solved.end_frame, ())

    box_cache: dict[int, tuple[_PlayerBox, ...]] = {}

    def boxes_at(frame: int) -> tuple[_PlayerBox, ...]:
        if player_tracking is None:
            return ()
        cached = box_cache.get(frame)
        if cached is None:
            cached = _collect_frame_boxes(player_tracking.frame_state(frame))
            box_cache[frame] = cached
        return cached

    contact_candidates: list[tuple[tuple[float, ...], ContactEvent]] = []
    bounce_candidates: list[tuple[tuple[float, ...], BounceEvent]] = []
    net_candidates: list[tuple[tuple[float, ...], NetCrossingEvent]] = []

    frames_per_picture = _frames_per_picture(solved, repeated_frames)
    runs = _contiguous_runs(solved, repeated_frames)
    for run in runs:
        net_candidates.extend(_detect_net_crossings_in_run(run))

        n = len(run)
        if n < 2 * MIN_SIDE_FRAMES + 1:
            continue
        kinematics = _compute_run_kinematics(run, frames_per_picture)

        for i in range(MIN_SIDE_FRAMES, n - MIN_SIDE_FRAMES):
            contact = _contact_candidate_at(run, kinematics, i, boxes_at)
            if contact is not None:
                contact_candidates.append(contact)
            bounce = _bounce_candidate_at(run, kinematics, i, boxes_at)
            if bounce is not None:
                bounce_candidates.append(bounce)

    for run_a, run_b in _solid_run_pairs(runs):
        gap_contact, gap_bounce = _gap_candidates_between(
            run_a, run_b, solved.start_frame, solved.end_frame, boxes_at, frames_per_picture
        )
        if gap_contact is not None:
            contact_candidates.append(gap_contact)
        if gap_bounce is not None:
            bounce_candidates.append(gap_bounce)

    bounces = _nms(bounce_candidates, BOUNCE_MIN_SEPARATION_FRAMES)
    bounce_frames = [b.frame for b in bounces]
    filtered_contacts = [
        item
        for item in contact_candidates
        if not any(
            abs(item[1].frame - bf) <= BOUNCE_CONTACT_SUPPRESS_FRAMES for bf in bounce_frames
        )
    ]
    contacts = _nms(filtered_contacts, CONTACT_MIN_SEPARATION_FRAMES)
    net_crossings = _nms(net_candidates, NET_CROSSING_MIN_SEPARATION_FRAMES)

    all_events: tuple[BallEvent, ...] = (*contacts, *bounces, *net_crossings)
    return SolvedBallEvents(solved.start_frame, solved.end_frame, all_events)


def events_max_bytes(frame_count: int) -> int:
    """Upper bound on a valid ball-events JSON payload size for `frame_count` frames."""
    return _MAX_EVENTS_HEADER_BYTES + _MAX_EVENTS_BYTES_PER_FRAME * max(1, frame_count)


def ball_events_cache_key(
    segment: PlaySegment,
    ball_layer2_key: str,
    player_layer2_key: str | None,
    *,
    repeated_frames: Collection[int] = (),
    method_version: int = BALL_EVENTS_METHOD_VERSION,
) -> str:
    """Stable 32-char lowercase sha256 hex keying ball events to Ball L2, Player L2 and the
    footage's repeated frames. Footage without any keeps the key it had before they counted."""
    payload: dict[str, Any] = {
        "kind": "ball_events",
        "payload_version": BALL_EVENTS_PAYLOAD_VERSION,
        "method_version": method_version,
        "segment": {
            "start": segment.start_frame,
            "end": segment.end_frame,
            "view": segment.camera_view.value,
        },
        "ball_l2": ball_layer2_key,
        "player_l2": player_layer2_key,
    }
    if repeated_frames:
        payload["repeated_frames"] = sorted(repeated_frames)
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:32]


def _encode_event(event: BallEvent) -> dict[str, Any]:
    match event:
        case ContactEvent():
            return {
                "kind": event.kind.value,
                "frame": event.frame,
                "confidence": event.confidence,
                "image_x": event.image_point.x,
                "image_y": event.image_point.y,
                "hitter_id": None if event.hitter_id is None else str(event.hitter_id),
                "hitter_confidence": event.hitter_confidence,
            }
        case BounceEvent():
            return {
                "kind": event.kind.value,
                "frame": event.frame,
                "confidence": event.confidence,
                "image_x": event.image_point.x,
                "image_y": event.image_point.y,
                "court_x": event.court_point.x,
                "court_y": event.court_point.y,
            }
        case NetCrossingEvent():
            return {
                "kind": event.kind.value,
                "frame": event.frame,
                "confidence": event.confidence,
                "image_x": event.image_point.x,
                "image_y": event.image_point.y,
                "direction": event.direction.value,
            }


def encode_ball_events(
    key: str,
    solved: SolvedBallEvents,
    *,
    method_version: int = BALL_EVENTS_METHOD_VERSION,
) -> bytes:
    """Serialises `SolvedBallEvents` to compact UTF-8 JSON."""
    payload = {
        "payload_version": BALL_EVENTS_PAYLOAD_VERSION,
        "method_version": method_version,
        "key": key,
        "start_frame": solved.start_frame,
        "end_frame": solved.end_frame,
        "events": [_encode_event(ev) for ev in solved.events],
    }
    return json.dumps(
        payload,
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
    ).encode("utf-8")


_TOP_KEYS = frozenset(
    {"payload_version", "method_version", "key", "start_frame", "end_frame", "events"}
)
_CONTACT_KEYS = frozenset(
    {"kind", "frame", "confidence", "image_x", "image_y", "hitter_id", "hitter_confidence"}
)
_BOUNCE_KEYS = frozenset(
    {"kind", "frame", "confidence", "image_x", "image_y", "court_x", "court_y"}
)
_NET_KEYS = frozenset({"kind", "frame", "confidence", "image_x", "image_y", "direction"})


def _reject_json_constant(token: str) -> Any:
    raise ValueError(f"Non-finite JSON constant not allowed: {token!r}")


def _strict_int(value: Any) -> int:
    if type(value) is not int:
        raise ValueError(f"Expected int, got {value!r}")
    return value


def _strict_float(value: Any) -> float:
    if type(value) not in (int, float):
        raise ValueError(f"Expected number, got {value!r}")
    f = float(value)
    if not math.isfinite(f):
        raise ValueError(f"Expected finite float, got {value!r}")
    return f


def _decode_event(raw: Any) -> BallEvent:
    if not isinstance(raw, dict):
        raise ValueError("Event entry must be an object")
    kind = raw.get("kind")
    if not isinstance(kind, str):
        raise ValueError("Event kind must be a string")

    if kind == BallEventKind.CONTACT.value:
        if set(raw.keys()) != _CONTACT_KEYS:
            raise ValueError("Unexpected ContactEvent keys")
        raw_hitter = raw["hitter_id"]
        if raw_hitter is None:
            hitter_id: PlayerId | None = None
        elif isinstance(raw_hitter, str):
            hitter_id = PlayerId(UUID(raw_hitter))
        else:
            raise ValueError("hitter_id must be a UUID string or null")
        return ContactEvent(
            frame=_strict_int(raw["frame"]),
            confidence=_strict_float(raw["confidence"]),
            image_point=ImagePoint(_strict_float(raw["image_x"]), _strict_float(raw["image_y"])),
            hitter_id=hitter_id,
            hitter_confidence=_strict_float(raw["hitter_confidence"]),
        )

    if kind == BallEventKind.BOUNCE.value:
        if set(raw.keys()) != _BOUNCE_KEYS:
            raise ValueError("Unexpected BounceEvent keys")
        return BounceEvent(
            frame=_strict_int(raw["frame"]),
            confidence=_strict_float(raw["confidence"]),
            image_point=ImagePoint(_strict_float(raw["image_x"]), _strict_float(raw["image_y"])),
            court_point=CourtPoint(_strict_float(raw["court_x"]), _strict_float(raw["court_y"])),
        )

    if kind == BallEventKind.NET_CROSSING.value:
        if set(raw.keys()) != _NET_KEYS:
            raise ValueError("Unexpected NetCrossingEvent keys")
        raw_dir = raw["direction"]
        if not isinstance(raw_dir, str):
            raise ValueError("direction must be a string")
        return NetCrossingEvent(
            frame=_strict_int(raw["frame"]),
            confidence=_strict_float(raw["confidence"]),
            image_point=ImagePoint(_strict_float(raw["image_x"]), _strict_float(raw["image_y"])),
            direction=NetCrossingDirection(raw_dir),
        )

    raise ValueError(f"Unknown event kind: {kind!r}")


def decode_ball_events(
    key: str,
    segment: PlaySegment,
    data: bytes,
    *,
    method_version: int = BALL_EVENTS_METHOD_VERSION,
) -> SolvedBallEvents | None:
    """Parses cached ball-events JSON, returning None if invalid, corrupt, or mismatched."""
    n = segment.end_frame - segment.start_frame + 1
    if n <= 0 or len(data) > events_max_bytes(n):
        return None
    try:
        parsed = json.loads(data.decode("utf-8"), parse_constant=_reject_json_constant)
        if not isinstance(parsed, dict) or set(parsed.keys()) != _TOP_KEYS:
            return None
        if (
            _strict_int(parsed["payload_version"]) != BALL_EVENTS_PAYLOAD_VERSION
            or _strict_int(parsed["method_version"]) != method_version
            or parsed["key"] != key
            or _strict_int(parsed["start_frame"]) != segment.start_frame
            or _strict_int(parsed["end_frame"]) != segment.end_frame
        ):
            return None
        raw_events = parsed["events"]
        if not isinstance(raw_events, list):
            return None
        events = tuple(_decode_event(item) for item in raw_events)
        return SolvedBallEvents(segment.start_frame, segment.end_frame, events)
    except ValueError, TypeError, KeyError, UnicodeDecodeError, json.JSONDecodeError:
        return None


_ORACLE_BRIDGE_OCCLUDED_FRAMES = 5
"""Maximum consecutive `occluded` frames bridged linearly in `oracle_solved_segment`,
matching Layer 2's `MAX_GAP_FRAMES`."""

_EVAL_VIDEO_FPS = 60.0
"""Frame rate of converted `.60fps.mp4` videos used for checked-clip FP/min reporting."""


def evaluable_track_frames(
    solved: SolvedBallSegment, repeated_frames: Collection[int] = ()
) -> set[int]:
    """Frames where `detect_ball_events` has enough contiguous track on both sides to score
    contacts and bounces (`MIN_SIDE_FRAMES` on each side within the same `track_id`). A repeated
    frame counts when the frame it repeats does."""
    evaluable: set[int] = set()
    for run in _contiguous_runs(solved, repeated_frames):
        n = len(run)
        if n < 2 * MIN_SIDE_FRAMES + 1:
            continue
        for i in range(MIN_SIDE_FRAMES, n - MIN_SIDE_FRAMES):
            evaluable.add(run[i][0])
    for frame in sorted(repeated_frames):
        if frame - 1 in evaluable:
            evaluable.add(frame)
    return evaluable


def oracle_solved_segment(
    labelled: LabelledClip,
    court_mapping: CourtMapping | None = None,
    *,
    track_id: int = 1,
    bridge_occluded_frames: int = _ORACLE_BRIDGE_OCCLUDED_FRAMES,
) -> SolvedBallSegment:
    """Build a Layer 2 `SolvedBallSegment` from ground-truth visible ball labels.

    Visible frames become exact `TrackedBallPoint`s (`confidence=1.0`, `interpolated=False`).
    Short `occluded` runs up to `bridge_occluded_frames` between two visible frames are linearly
    bridged (`interpolated=True`), mirroring Layer 2 gap bridging; `absent` and unlabelled frames
    remain `None` and split the track.
    """
    from pb_tokei.ball_tracking import SolvedBallSegment, TrackedBallPoint

    clip = labelled.clip
    n = clip.frame_count
    if n <= 0:
        return SolvedBallSegment(clip.start_frame, clip.end_frame, ())

    def project(frame: int, x: float, y: float) -> CourtPoint | None:
        if court_mapping is None:
            return None
        homography = court_mapping.at(frame)
        if homography is None:
            return None
        cp = homography.to_court(ImagePoint(x, y))
        if cp is None or not (math.isfinite(cp.x) and math.isfinite(cp.y)):
            return None
        return cp

    by_frame = {label.frame: label for label in labelled.labels if clip.contains(label.frame)}
    visible_frames: list[tuple[int, float, float]] = []
    for frame in range(clip.start_frame, clip.end_frame + 1):
        label = by_frame.get(frame)
        if label is not None and label.state is LabelState.VISIBLE and label.point is not None:
            visible_frames.append((frame, label.point.x, label.point.y))

    points: list[TrackedBallPoint | None] = [None] * n
    current_tid = track_id
    for idx, (frame, x, y) in enumerate(visible_frames):
        if idx > 0:
            prev_frame, prev_x, prev_y = visible_frames[idx - 1]
            gap = frame - prev_frame - 1
            if gap > 0:
                all_occluded = gap <= bridge_occluded_frames and all(
                    (gap_label := by_frame.get(f)) is not None
                    and gap_label.state is LabelState.OCCLUDED
                    for f in range(prev_frame + 1, frame)
                )
                if all_occluded:
                    span = frame - prev_frame
                    for step in range(1, span):
                        alpha = step / span
                        interp_frame = prev_frame + step
                        xi = min(1.0, max(0.0, prev_x + alpha * (x - prev_x)))
                        yi = min(1.0, max(0.0, prev_y + alpha * (y - prev_y)))
                        points[interp_frame - clip.start_frame] = TrackedBallPoint(
                            x=xi,
                            y=yi,
                            confidence=1.0,
                            interpolated=True,
                            court_point=project(interp_frame, xi, yi),
                            track_id=current_tid,
                        )
                else:
                    current_tid += 1
        points[frame - clip.start_frame] = TrackedBallPoint(
            x=x,
            y=y,
            confidence=1.0,
            interpolated=False,
            court_point=project(frame, x, y),
            track_id=current_tid,
        )

    return SolvedBallSegment(clip.start_frame, clip.end_frame, tuple(points))


type MissReason = Literal["untracked", "track broken", "rule missed"]


@dataclass(frozen=True)
class _Miss:
    frame: int
    certainty: Certainty
    reason: MissReason


@dataclass(frozen=True)
class _Timing:
    errors: tuple[tuple[Certainty, int], ...]
    misses: tuple[_Miss, ...]
    false_positives: int
    exhaustive: bool = False
    """Every event in the footage is labelled, so an unmatched prediction is a false positive
    even where nothing is labelled."""
    false_positive_frames: tuple[int, ...] = ()


@dataclass(frozen=True)
class _UnitScore:
    """One Rally or checked Label Clip: the unit the bootstrap resamples."""

    where: str
    contacts: _Timing
    bounces: _Timing
    hitter_agreements: tuple[bool, ...] = ()
    landings: tuple[tuple[Certainty, float | None], ...] = ()
    checked_frames: int = 0


class EvaluationUnit(StrEnum):
    """What the ground truth comes from, and so what the bootstrap resamples."""

    RALLIES = "Rallies"
    """Rally Log Shots."""
    LABEL_CLIPS = "Label Clips"
    """Keyframe marks in Label Clips whose events are checked (ADR 0030)."""


@dataclass(frozen=True)
class BallEventsEvaluation:
    """Keep whole units together for resampling, including when merging Matches."""

    tolerance_frames: int
    matches_evaluated: int
    units: tuple[_UnitScore, ...]
    unit: EvaluationUnit = EvaluationUnit.RALLIES


def _in_spans(frame: int, spans: Sequence[tuple[int, int]]) -> bool:
    return any(lo <= frame <= hi for lo, hi in spans)


def _span_frame_count(spans: Sequence[tuple[int, int]]) -> int:
    """Unique frames covered by inclusive `(lo, hi)` spans."""
    if not spans:
        return 0
    ordered = sorted(spans)
    total = 0
    cur_lo, cur_hi = ordered[0]
    for lo, hi in ordered[1:]:
        if lo <= cur_hi + 1:
            cur_hi = max(cur_hi, hi)
        else:
            total += cur_hi - cur_lo + 1
            cur_lo, cur_hi = lo, hi
    return total + (cur_hi - cur_lo + 1)


def match_frames(
    truth: Sequence[int], predictions: Sequence[int], tolerance: int
) -> dict[int, int]:
    """Match as many events as possible, then minimize total frame error."""
    if not truth or not predictions:
        return {}

    import numpy as np
    from scipy.optimize import linear_sum_assignment

    errors = np.abs(np.subtract.outer(truth, predictions))
    penalty = int(errors.max()) * min(errors.shape) + 1
    rows, cols = linear_sum_assignment(np.where(errors <= tolerance, errors, penalty))
    return {int(i): int(j) for i, j in zip(rows, cols, strict=True) if errors[i, j] <= tolerance}


def _timing[E: ContactEvent | BounceEvent](
    labels: dict[int, Fact[int]],
    predictions: Sequence[E],
    spans: Sequence[tuple[int, int]],
    tracked_frames: Set[int],
    tolerance: int,
    *,
    evaluable_frames: Set[int] | None = None,
) -> tuple[_Timing, dict[int, E]]:
    """Assign predictions once across both certainties. Keys are Rally entry indices."""
    known = [
        (idx, label.value, label.certainty)
        for idx, label in labels.items()
        if label.value is not None and _in_spans(label.value, spans)
    ]
    pairs = match_frames(
        [frame for _, frame, _ in known], [p.frame for p in predictions], tolerance
    )
    errors: list[tuple[Certainty, int]] = []
    misses: list[_Miss] = []
    matched: dict[int, E] = {}
    matched_pred_indices = set(pairs.values())
    for i, (idx, frame, certainty) in enumerate(known):
        if i in pairs:
            prediction = predictions[pairs[i]]
            matched[idx] = prediction
            errors.append((certainty, abs(frame - prediction.frame)))
        else:
            window = range(frame - MISS_TRACK_WINDOW_FRAMES, frame + MISS_TRACK_WINDOW_FRAMES + 1)
            if tracked_frames.isdisjoint(window):
                reason: MissReason = "untracked"
            elif evaluable_frames is not None and frame not in evaluable_frames:
                reason = "track broken"
            else:
                reason = "rule missed"
            misses.append(_Miss(frame, certainty, reason))
    fp_frames = tuple(
        p.frame for idx, p in enumerate(predictions) if idx not in matched_pred_indices
    )
    return _Timing(
        tuple(errors), tuple(misses), len(fp_frames), false_positive_frames=fp_frames
    ), matched


def _shot_bounced_after(entries: Sequence[Any], idx: int) -> bool:
    shot = entries[idx]
    if idx + 1 < len(entries):
        nxt = entries[idx + 1]
        return (
            isinstance(nxt, Shot)
            and nxt.contact_kind.value is ContactKind.BOUNCE
            and nxt.contact_frame.value is not None
        )
    return shot.error is None or shot.error.kind.value not in (ErrorKind.NET, ErrorKind.BODY_HIT)


def _first_bounce_by_preceding_shot(
    entries: Sequence[Any],
    rally_bounces: Sequence[BounceEvent],
) -> dict[int, BounceEvent]:
    known_shots = sorted(
        (
            (idx, entry.contact_frame.value)
            for idx, entry in enumerate(entries)
            if isinstance(entry, Shot) and entry.contact_frame.value is not None
        ),
        key=lambda item: item[1],
    )
    first_bounce_for_entry: dict[int, BounceEvent] = {}
    for bounce in rally_bounces:
        owner_entry_idx: int | None = None
        for entry_idx, c_frame in known_shots:
            if c_frame < bounce.frame:
                owner_entry_idx = entry_idx
            elif c_frame == bounce.frame:
                owner_entry_idx = None
                break
            else:
                break
        if owner_entry_idx is not None and owner_entry_idx not in first_bounce_for_entry:
            first_bounce_for_entry[owner_entry_idx] = bounce
    return first_bounce_for_entry


def _landing_errors(
    rally: Rally,
    spans: Sequence[tuple[int, int]],
    predictions: Sequence[BounceEvent],
    matched: dict[int, BounceEvent],
) -> tuple[tuple[Certainty, float | None], ...]:
    """Score untimed landings against the first remaining bounce after contact."""
    used = set(matched.values())
    untimed = _first_bounce_by_preceding_shot(
        rally.entries, [event for event in predictions if event not in used]
    )
    errors: list[tuple[Certainty, float | None]] = []
    for idx, entry in enumerate(rally.entries):
        if not isinstance(entry, Shot) or entry.landing.value is None:
            continue
        if entry.bounce_frame.value is not None:
            if not _in_spans(entry.bounce_frame.value, spans):
                continue
            bounce = matched.get(idx)
        else:
            contact = entry.contact_frame.value
            if (
                contact is None
                or not _in_spans(contact, spans)
                or not _shot_bounced_after(rally.entries, idx)
            ):
                continue
            bounce = untimed.get(idx)
        error = None
        if bounce is not None:
            actual = entry.landing.value
            error = math.hypot(bounce.court_point.x - actual.x, bounce.court_point.y - actual.y)
        errors.append((entry.landing.certainty, error))
    return tuple(errors)


def evaluate_match_ball_events(
    games: Sequence[Game],
    tracked_segments: Sequence[PlaySegment],
    events: Sequence[BallEvent],
    *,
    tracked_frames: Set[int],
    evaluable_frames: Set[int] | None = None,
    match_id: MatchId | None = None,
    tolerance_frames: int = CONTACT_EVAL_TOLERANCE_FRAMES,
) -> BallEventsEvaluation:
    """Score labelled Main View events. tracked_frames contains non-null Layer 2 points."""
    if tolerance_frames < 0:
        raise ValueError(f"tolerance_frames must be non-negative, got {tolerance_frames}")

    main_segments = [s for s in tracked_segments if s.camera_view is CameraView.MAIN]
    all_contacts = [ev for ev in events if isinstance(ev, ContactEvent)]
    all_bounces = sorted(
        (ev for ev in events if isinstance(ev, BounceEvent)), key=lambda ev: ev.frame
    )
    scores: list[_UnitScore] = []
    for game in games:
        for rally in game.rallies:
            if (
                rally.start_frame is None
                or rally.end_frame is None
                or rally.end_frame < rally.start_frame
            ):
                continue
            spans = [
                (max(rally.start_frame, seg.start_frame), min(rally.end_frame, seg.end_frame))
                for seg in main_segments
                if seg.end_frame >= rally.start_frame and seg.start_frame <= rally.end_frame
            ]
            if not spans:
                continue

            shots = {i: e for i, e in enumerate(rally.entries) if isinstance(e, Shot)}
            contacts, matched_contacts = _timing(
                {i: shot.contact_frame for i, shot in shots.items()},
                [ev for ev in all_contacts if _in_spans(ev.frame, spans)],
                spans,
                tracked_frames,
                tolerance_frames,
                evaluable_frames=evaluable_frames,
            )
            predictions = [ev for ev in all_bounces if _in_spans(ev.frame, spans)]
            bounces, matched_bounces = _timing(
                {i: shot.bounce_frame for i, shot in shots.items()},
                predictions,
                spans,
                tracked_frames,
                tolerance_frames,
                evaluable_frames=evaluable_frames,
            )
            hitters = tuple(
                ev.hitter_id == shots[i].hitter_id.value
                for i, ev in matched_contacts.items()
                if shots[i].hitter_id.value is not None
            )
            landings = _landing_errors(rally, spans, predictions, matched_bounces)
            if contacts.errors or contacts.misses or bounces.errors or bounces.misses or landings:
                where = f"Game {game.number} Rally {rally.number}"
                if match_id is not None:
                    where = f"Match {match_id} {where}"
                scores.append(_UnitScore(where, contacts, bounces, hitters, landings))

    return BallEventsEvaluation(tolerance_frames, int(bool(scores)), tuple(scores))


def _mark_certainty(state: LabelState) -> Certainty:
    """A mark on a visible ball was seen; one on an occluded ball was placed from the swing,
    sound or the paths either side (ADR 0030)."""
    return Certainty.OBSERVED if state is LabelState.VISIBLE else Certainty.INFERRED


def evaluate_label_clips(
    clips: Sequence[LabelledClip],
    tracked_segments: Sequence[PlaySegment],
    events: Sequence[BallEvent],
    *,
    tracked_frames: Set[int],
    evaluable_frames: Set[int] | None = None,
    match_id: MatchId | None = None,
    tolerance_frames: int = CONTACT_EVAL_TOLERANCE_FRAMES,
) -> BallEventsEvaluation:
    """Score detections against the contact and bounce marks of checked Main View Label Clips.

    A checked clip holds every event in it, so each unmatched prediction inside it is a false
    positive, including in a clip with no marks. Unchecked clips and footage outside every clip
    are ignored. tracked_frames contains non-null Layer 2 points."""
    if tolerance_frames < 0:
        raise ValueError(f"tolerance_frames must be non-negative, got {tolerance_frames}")

    main_segments = [s for s in tracked_segments if s.camera_view is CameraView.MAIN]
    scores: list[_UnitScore] = []
    for labelled in clips:
        clip = labelled.clip
        if not labelled.events_checked or clip.camera_view is not CameraView.MAIN:
            continue
        spans = [
            (max(clip.start_frame, seg.start_frame), min(clip.end_frame, seg.end_frame))
            for seg in main_segments
            if seg.end_frame >= clip.start_frame and seg.start_frame <= clip.end_frame
        ]
        if not spans:
            continue

        truth: dict[BallMark, dict[int, Fact[int]]] = {mark: {} for mark in BallMark}
        for label in labelled.labels:
            if label.mark is not None and clip.contains(label.frame):
                truth[label.mark][label.frame] = Fact(label.frame, _mark_certainty(label.state))
        contacts, _ = _timing(
            truth[BallMark.CONTACT],
            [ev for ev in events if isinstance(ev, ContactEvent) and _in_spans(ev.frame, spans)],
            spans,
            tracked_frames,
            tolerance_frames,
            evaluable_frames=evaluable_frames,
        )
        bounces, _ = _timing(
            truth[BallMark.BOUNCE],
            [ev for ev in events if isinstance(ev, BounceEvent) and _in_spans(ev.frame, spans)],
            spans,
            tracked_frames,
            tolerance_frames,
            evaluable_frames=evaluable_frames,
        )
        where = f"Label Clip {clip.start_frame}–{clip.end_frame}"
        if match_id is not None:
            where = f"Match {match_id} {where}"
        scores.append(
            _UnitScore(
                where,
                replace(contacts, exhaustive=True),
                replace(bounces, exhaustive=True),
                checked_frames=_span_frame_count(spans),
            )
        )

    return BallEventsEvaluation(
        tolerance_frames, int(bool(scores)), tuple(scores), EvaluationUnit.LABEL_CLIPS
    )


_VIEW_NAMES = {CameraView.MAIN: "Main View", CameraView.SIDELINE: "Sideline View"}


def format_clip_coverage(clips: Sequence[LabelledClip]) -> str:
    """What the checked Label Clips cover, by Camera View. Sideline View is reported but not
    scored until Sideline View event detection (#306)."""
    lines = ["Checked Label Clips:"]
    for view, name in _VIEW_NAMES.items():
        group = [c for c in clips if c.events_checked and c.clip.camera_view is view]
        marks = [label.mark for c in group for label in c.labels if label.mark is not None]
        note = "" if view is CameraView.MAIN else " (not scored yet)"
        lines.append(
            f"  {name}: {len(group)} clips, {sum(c.clip.frame_count for c in group)} frames, "
            f"{marks.count(BallMark.CONTACT)} contacts, {marks.count(BallMark.BOUNCE)} "
            f"bounces{note}"
        )
    return "\n".join(lines)


def merge_evaluations(
    evaluations: Sequence[BallEventsEvaluation],
    *,
    tolerance_frames: int = CONTACT_EVAL_TOLERANCE_FRAMES,
    unit: EvaluationUnit = EvaluationUnit.RALLIES,
) -> BallEventsEvaluation:
    """Combines per-Match evaluations into one aggregate report."""
    for ev in evaluations:
        if ev.tolerance_frames != tolerance_frames:
            raise ValueError(
                f"Cannot merge evaluation with tolerance {ev.tolerance_frames} "
                f"into tolerance {tolerance_frames}"
            )
        if ev.unit is not unit:
            raise ValueError(f"Cannot merge an evaluation of {ev.unit} into one of {unit}")
    return BallEventsEvaluation(
        tolerance_frames=tolerance_frames,
        matches_evaluated=sum(e.matches_evaluated for e in evaluations),
        units=tuple(r for e in evaluations for r in e.units),
        unit=unit,
    )


def _interval(values: Sequence[tuple[float, int]], fmt: str) -> str:
    """Bootstrap a ratio of sums by unit, omitting samples with no denominator."""
    if not any(denominator for _, denominator in values):
        return ""

    import numpy as np

    samples = (
        np.random.default_rng(BOOTSTRAP_SEED)
        .choice(np.asarray(values), size=(BOOTSTRAP_RESAMPLES, len(values)), axis=0)
        .sum(axis=1)
    )
    totals, counts = samples[samples[:, 1] > 0].T
    tail = (1 - CONFIDENCE_LEVEL) / 2
    lo, hi = np.quantile(totals / counts, [tail, 1 - tail])
    return f" [{CONFIDENCE_LEVEL:.0%} CI {lo:{fmt}} to {hi:{fmt}}]"


def _rate(hits: int, total: int) -> str:
    percent = f"{hits / total:.1%}" if total else "n/a"
    return f"{percent} ({hits}/{total})"


def _timing_row(timings: Sequence[_Timing], certainty: Certainty | None) -> str:
    recall: list[tuple[int, int]] = []
    precision: list[tuple[int, int]] = []
    f1_pairs: list[tuple[int, int]] = []
    errors: list[int] = []
    for timing in timings:
        group = [error for c, error in timing.errors if certainty is None or c is certainty]
        misses = sum(certainty is None or m.certainty is certainty for m in timing.misses)
        errors.extend(group)
        labels = len(group) + misses
        recall.append((len(group), labels))
        counted = labels or (certainty is None and timing.exhaustive)
        false_positives = timing.false_positives if counted else 0
        preds = len(group) + false_positives
        precision.append((len(group), preds))
        f1_pairs.append((2 * len(group), labels + preds))
    hits = len(errors)
    labels_total = sum(n for _, n in recall)
    preds_total = sum(n for _, n in precision)
    f1_denom = labels_total + preds_total
    f1_text = f"{(2 * hits) / f1_denom:.1%}" if f1_denom else "n/a"
    mean_error = f"{statistics.mean(errors):.2f} frames" if hits else "n/a"
    return (
        f"recall {_rate(hits, labels_total)}{_interval(recall, '.1%')}, "
        f"precision {_rate(hits, preds_total)}{_interval(precision, '.1%')}, "
        f"F1 {f1_text}{_interval(f1_pairs, '.1%')}, "
        f"mean error {mean_error}"
    )


def _miss_breakdown_part(name: str, timings: Sequence[_Timing]) -> str:
    counts: dict[MissReason, int] = {
        "untracked": 0,
        "track broken": 0,
        "rule missed": 0,
    }
    for timing in timings:
        for miss in timing.misses:
            counts[miss.reason] += 1
    return (
        f"{name} ({counts['untracked']} untracked, "
        f"{counts['track broken']} track broken, {counts['rule missed']} rule missed)"
    )


def _landing_row(rallies: Sequence[_UnitScore], certainty: Certainty | None) -> str:
    means: list[tuple[float, int]] = []
    errors: list[float] = []
    eligible = 0
    for rally in rallies:
        group = [err for c, err in rally.landings if certainty is None or c is certainty]
        eligible += len(group)
        measured = [err for err in group if err is not None]
        errors.extend(measured)
        means.append((sum(measured), len(measured)))
    if not errors:
        return f"matched 0/{eligible}, mean n/a, median n/a, max n/a"
    return (
        f"matched {len(errors)}/{eligible}, mean {statistics.mean(errors):.2f} ft"
        f"{_interval(means, '.2f')}, median {statistics.median(errors):.2f} ft, "
        f"max {max(errors):.2f} ft"
    )


def format_evaluation(
    evaluation: BallEventsEvaluation,
    *,
    refused_gold_set: int = 0,
) -> str:
    """Formats a BallEventsEvaluation as a human-readable summary report."""
    refused_note = f" (refused Gold Set: {refused_gold_set})" if refused_gold_set > 0 else ""
    units = evaluation.units
    clips = evaluation.unit is EvaluationUnit.LABEL_CLIPS
    lines = [
        f"Ball events evaluation (±{evaluation.tolerance_frames} frames)",
        f"  Matches evaluated: {evaluation.matches_evaluated}{refused_note}, "
        f"{evaluation.unit}: {len(units)}",
    ]
    if len(units) < MIN_INTERVAL_UNITS:
        lines.append(
            f"  Warning: fewer than {MIN_INTERVAL_UNITS} scored {evaluation.unit}, "
            "so the intervals are unreliable"
        )
    contacts = [r.contacts for r in units]
    bounces = [r.bounces for r in units]
    for certainty in (None, Certainty.OBSERVED, Certainty.INFERRED):
        suffix = f" {certainty.value.title()}" if certainty else ""
        lines.append(f"  Contacts{suffix}: {_timing_row(contacts, certainty)}")
        lines.append(f"  Bounces{suffix}: {_timing_row(bounces, certainty)}")
        if not clips:
            lines.append(f"  Bounce landing error{suffix}: {_landing_row(units, certainty)}")
    if any(t.misses for t in contacts) or any(t.misses for t in bounces):
        lines.append(
            f"  Miss breakdown: {_miss_breakdown_part('contacts', contacts)}, "
            f"{_miss_breakdown_part('bounces', bounces)}"
        )
    if clips:
        total_frames = sum(r.checked_frames for r in units)
        if total_frames > 0:
            minutes = total_frames / (60.0 * _EVAL_VIDEO_FPS)
            contact_fp = sum(t.false_positives for t in contacts)
            bounce_fp = sum(t.false_positives for t in bounces)
            lines.append(
                f"  False positives per min (at {_EVAL_VIDEO_FPS:.0f} fps, {total_frames} frames): "
                f"contacts {contact_fp / minutes:.2f}, bounces {bounce_fp / minutes:.2f}"
            )
        lines.append(
            "  Precision by Certainty counts all unmatched predictions of that kind in Label "
            "Clips with a mark of that Certainty. The pooled row counts each once, in every "
            "checked clip, including clips with no marks. Hitter and landing come from Shots: "
            "run with --source shots."
        )
    else:
        hitters = [hit for r in units for hit in r.hitter_agreements]
        lines.append(f"  Hitter agreement: {_rate(sum(hitters), len(hitters))}")
        lines.append(
            "  Precision by Certainty counts all unmatched predictions of that kind "
            "in Rallies with a timed label of that Certainty. The pooled row counts each once."
        )
    for r in units:
        for kind, timing in (("contact", r.contacts), ("bounce", r.bounces)):
            for m in timing.misses:
                lines.append(
                    f"  {r.where}: Missed {kind} ({m.certainty.value.title()}) "
                    f"at frame {m.frame}: {m.reason}"
                )
    return "\n".join(lines)


def _describe_gap_at(
    runs: Sequence[Sequence[tuple[int, TrackedBallPoint]]],
    solved_start: int,
    solved_end: int,
    frame: int,
    boxes: Sequence[_PlayerBox],
    frames_per_picture: float,
) -> str | None:
    for run_a, run_b in _solid_run_pairs(runs):
        f_a = run_a[-1][0]
        f_b = run_b[0][0]
        if not (f_a - 1 <= frame <= f_b + 1):
            continue
        gap = f_b - f_a - 1
        hit = _intersect_gap_runs(run_a, run_b, solved_start, solved_end, frames_per_picture)
        if hit is None:
            return f"gap={gap} ({f_a}..{f_b}) no-intersection"
        kin = hit.kin
        prox = _nearest_player_proximity(hit.ix, hit.iy, boxes)
        d_rel = f"{prox.d_rel:.2f}" if prox is not None else "n/a"
        cp = hit.bounce_cp or hit.contact_cp
        court_str = f"({cp.x:.1f},{cp.y:.1f})" if cp is not None else "none"
        vx_delta = abs(kin.vx_out - kin.vx_in)
        return (
            f"gap={hit.gap} ({f_a}..{f_b}) t*={hit.t_star:.1f} sep={hit.sep:.4f}/{hit.max_sep:.4f} "
            f"vy={kin.vy_in:+.4f}->{kin.vy_out:+.4f} vy_d={kin.vy_delta:+.4f} "
            f"vx_d={vx_delta:.4f} dv={kin.dv:.4f} ang={kin.angle_deg:.1f} "
            f"s_rat={kin.speed_ratio:.2f} q_rms={kin.parabola_rms:.5f} "
            f"k_rms={kin.kink_rms:.5f} d_rel={d_rel} img=({hit.ix:.3f},{hit.iy:.3f}) "
            f"court={court_str}"
        )
    return None


def describe_frame_kinematics(
    solved_segments: Sequence[SolvedBallSegment],
    frame: int,
    player_tracking: FramePlayerLookup | None = None,
    repeated_frames: Collection[int] = (),
) -> str:
    """One-line kinematics and player-proximity snapshot at `frame` for debugging event rules. A
    repeated frame reads as the frame it repeats."""
    while frame in repeated_frames:
        frame -= 1
    for solved in solved_segments:
        if not (solved.start_frame <= frame <= solved.end_frame):
            continue
        frames_per_picture = _frames_per_picture(solved, repeated_frames)
        runs = _contiguous_runs(solved, repeated_frames)
        boxes = (
            _collect_frame_boxes(player_tracking.frame_state(frame))
            if player_tracking is not None
            else ()
        )
        for run in runs:
            if not (run[0][0] <= frame <= run[-1][0]):
                continue
            idx = next((i for i, (f, _) in enumerate(run) if f == frame), None)
            if idx is None:
                continue
            pt = run[idx][1]
            kin_list = (
                _compute_run_kinematics(run, frames_per_picture)
                if len(run) >= 2 * MIN_SIDE_FRAMES + 1
                else []
            )
            kin = kin_list[idx] if idx < len(kin_list) else None
            prox = _nearest_player_proximity(pt.x, pt.y, boxes)
            d_rel = f"{prox.d_rel:.2f}" if prox is not None else "n/a"
            court_str = (
                f"({pt.court_point.x:.1f},{pt.court_point.y:.1f})"
                if pt.court_point is not None
                else "none"
            )
            if kin is None:
                gap_detail = _describe_gap_at(
                    runs, solved.start_frame, solved.end_frame, frame, boxes, frames_per_picture
                )
                suffix = f" | {gap_detail}" if gap_detail is not None else ""
                return (
                    f"edge-of-run img=({pt.x:.3f},{pt.y:.3f}) court={court_str} "
                    f"d_rel={d_rel}{suffix}"
                )
            chord_diff = pt.y - 0.5 * (run[idx - 1][1].y + run[idx + 1][1].y)
            vx_delta = abs(kin.vx_out - kin.vx_in)
            min_vy = (
                _bounce_min_vy_delta(pt.court_point)
                if pt.court_point is not None
                else BOUNCE_MIN_VY_DELTA
            )
            paddle = _is_in_paddle_zone(
                pt.x,
                pt.y,
                kin,
                boxes,
                court_point=pt.court_point,
                min_vy_delta=min_vy,
            )
            return (
                f"vy={kin.vy_in:+.4f}->{kin.vy_out:+.4f} vy_d={kin.vy_delta:+.4f} "
                f"vx_d={vx_delta:.4f} dv={kin.dv:.4f} ang={kin.angle_deg:.1f} "
                f"s_rat={kin.speed_ratio:.2f} q_rms={kin.parabola_rms:.5f} "
                f"k_rms={kin.kink_rms:.5f} chord={chord_diff:+.4f} "
                f"d_rel={d_rel} paddle={int(paddle)} img=({pt.x:.3f},{pt.y:.3f}) court={court_str}"
            )
        gap_detail = _describe_gap_at(
            runs, solved.start_frame, solved.end_frame, frame, boxes, frames_per_picture
        )
        if gap_detail is not None:
            return gap_detail
    return "untracked"


def format_miss_diagnostics(
    evaluation: BallEventsEvaluation,
    solved_segments: Sequence[SolvedBallSegment],
    player_tracking: FramePlayerLookup | None = None,
    repeated_frames: Collection[int] = (),
) -> str:
    """Formats per-frame kinematics for `rule missed` / `track broken` marks and false positives."""
    lines: list[str] = []
    for unit in evaluation.units:
        for kind, timing in (("contact", unit.contacts), ("bounce", unit.bounces)):
            for miss in timing.misses:
                if miss.reason not in ("rule missed", "track broken"):
                    continue
                detail = describe_frame_kinematics(
                    solved_segments, miss.frame, player_tracking, repeated_frames
                )
                suffix = f" ({miss.reason})" if miss.reason != "rule missed" else ""
                lines.append(
                    f"  [MISS {kind} {miss.certainty.value}]{suffix} "
                    f"{unit.where} f={miss.frame}: {detail}"
                )
            for fp_frame in timing.false_positive_frames:
                detail = describe_frame_kinematics(
                    solved_segments, fp_frame, player_tracking, repeated_frames
                )
                lines.append(f"  [FP {kind}] {unit.where} f={fp_frame}: {detail}")
    return "\n".join(lines)
