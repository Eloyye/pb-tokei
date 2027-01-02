from __future__ import annotations

import json
import math
import threading
import time
from collections.abc import Sequence
from pathlib import Path
from typing import Any
from uuid import uuid4

import numpy as np
import pytest
from fastapi.testclient import TestClient
from test_calibration import MAIN, Camera
from test_player_tracking import (
    _det_at_court,
    _FakeVisionBackend,
    _make_roster,
    _setup_api_match,
    _unit_emb,
)
from test_vision_tasks import _frame_number, _write_numbered_video

from pb_tokei import ball_events
from pb_tokei.annotate import layer2 as annotate_layer2
from pb_tokei.annotate.app import create_app
from pb_tokei.annotate.ball import BallTrackingService
from pb_tokei.annotate.layer2 import Layer2SolveState
from pb_tokei.annotate.players import PlayerTrackingService
from pb_tokei.ball_events import (
    BALL_EVENTS_METHOD_VERSION,
    BALL_EVENTS_PAYLOAD_VERSION,
    CONTACT_EVAL_TOLERANCE_FRAMES,
    BallEventKind,
    BallEventsEvaluation,
    BounceEvent,
    ContactEvent,
    EvaluationUnit,
    NetCrossingDirection,
    NetCrossingEvent,
    SolvedBallEvents,
    ball_events_cache_key,
    decode_ball_events,
    detect_ball_events,
    encode_ball_events,
    evaluable_track_frames,
    evaluate_label_clips,
    evaluate_match_ball_events,
    events_max_bytes,
    format_clip_coverage,
    format_evaluation,
    format_miss_diagnostics,
    merge_evaluations,
    oracle_solved_segment,
)
from pb_tokei.ball_labels import (
    BallLabel,
    BallMark,
    LabelClip,
    LabelledClip,
    LabelSource,
    LabelState,
)
from pb_tokei.ball_labels import ImagePoint as LabelPoint
from pb_tokei.ball_tracking import (
    BallTrackingCache,
    SolvedBallSegment,
    TrackedBallPoint,
    default_ball_cache_dir,
)
from pb_tokei.calibration import CourtMapping, fit_landmarks
from pb_tokei.camera_motion import CameraMotionCache
from pb_tokei.convert import video_sha256
from pb_tokei.player_tracking import (
    FrameDetectionView,
    FramePlayerState,
    PlayerTrackingCache,
    TrackedPlayerState,
    default_player_cache_dir,
)
from pb_tokei.player_vision import DeviceKind
from pb_tokei.rally_log import (
    UNKNOWN,
    AnchorKind,
    Calibration,
    CameraView,
    ContactKind,
    CourtPoint,
    Error,
    ErrorKind,
    Game,
    ImagePoint,
    MatchId,
    MatchRoster,
    ObservationGap,
    Parity,
    PlayerAnchor,
    PlayerId,
    PlaySegment,
    Rally,
    RallyLog,
    Shot,
    TeamEnd,
    inferred,
    new_id,
    observed,
)
from pb_tokei.repeated_frames import RepeatedFramesCache
from pb_tokei.vision_tasks import ball
from pb_tokei.vision_tasks.ball import (
    DEFAULT_BALL_MODEL_ID,
    TENNIS_MODEL_ID,
    BallPoint,
    Candidates,
    SegmentBall,
    encode_payload,
)

LOCAL = "http://127.0.0.1"
NO_EVENTS = {
    "events": [],
    "player_solve": "idle",
    "ball_solve": "idle",
    "model": None,
    "event_model": None,
    "learned_segments": 0,
    "rule_segments": 0,
}


class _StaticPlayerLookup:
    def __init__(
        self,
        *,
        players: dict[PlayerId, TrackedPlayerState] | None = None,
        detections: tuple[FrameDetectionView, ...] = (),
        by_frame: dict[int, FramePlayerState] | None = None,
    ) -> None:
        self._players = {} if players is None else players
        self._detections = detections
        self._by_frame = by_frame

    def frame_state(self, frame: int) -> FramePlayerState:
        if self._by_frame is not None and frame in self._by_frame:
            return self._by_frame[frame]
        return FramePlayerState(
            frame=frame,
            players=self._players,
            detections=self._detections,
            near_team_id=None,
        )


def _player_state(
    pid: PlayerId,
    *,
    bbox: tuple[float, float, float, float] | None = None,
    image_point: ImagePoint | None = None,
) -> TrackedPlayerState:
    return TrackedPlayerState(
        player_id=pid,
        position=UNKNOWN,
        zone=None,
        settled=UNKNOWN,
        image_point=image_point,
        bbox=bbox,
    )


def _solved_segment(
    start: int,
    coords: Sequence[tuple[float, float] | None],
    *,
    court_points: Sequence[CourtPoint | None] | None = None,
    confidence: float = 0.9,
    interpolated_frames: set[int] | None = None,
    track_ids: Sequence[int] | None = None,
) -> SolvedBallSegment:
    pts: list[TrackedBallPoint | None] = []
    for i, xy in enumerate(coords):
        if xy is None:
            pts.append(None)
            continue
        frame = start + i
        cp = None if court_points is None else court_points[i]
        tid = 1 if track_ids is None else track_ids[i]
        pts.append(
            TrackedBallPoint(
                x=xy[0],
                y=xy[1],
                confidence=confidence,
                interpolated=interpolated_frames is not None and frame in interpolated_frames,
                court_point=cp,
                track_id=tid,
            )
        )
    return SolvedBallSegment(start, start + len(coords) - 1, tuple(pts))


def test_contact_detects_direction_reversal_and_assigns_nearest_hitter() -> None:
    p1 = PlayerId(new_id())
    p2 = PlayerId(new_id())
    coords: list[tuple[float, float]] = []
    for f in range(21):
        dt = f - 10
        x = 0.50 - 0.015 * abs(dt)
        y = 0.55 - 0.002 * dt
        coords.append((x, y))

    lookup_single = _StaticPlayerLookup(
        players={
            p1: _player_state(p1, bbox=(0.46, 0.45, 0.54, 0.68)),
            p2: _player_state(p2, bbox=(0.80, 0.45, 0.88, 0.68)),
        }
    )
    solved = _solved_segment(0, coords)
    res = detect_ball_events(solved, lookup_single)

    contacts = [e for e in res.events if isinstance(e, ContactEvent)]
    assert len(contacts) == 1
    contact = contacts[0]
    assert contact.frame == 10
    assert contact.hitter_id == p1
    assert contact.hitter_confidence > 0.85
    assert 0.0 < contact.confidence <= 1.0
    assert (contact.image_point.x, contact.image_point.y) == pytest.approx((0.50, 0.55))

    solved_interp = _solved_segment(0, coords, interpolated_frames={10})
    res_interp = detect_ball_events(solved_interp, lookup_single)
    interp_contacts = [e for e in res_interp.events if isinstance(e, ContactEvent)]
    assert len(interp_contacts) == 1
    assert interp_contacts[0].confidence == pytest.approx(0.8 * contact.confidence)

    lookup_overlap = _StaticPlayerLookup(
        players={
            p1: _player_state(p1, bbox=(0.46, 0.45, 0.54, 0.68)),
            p2: _player_state(p2, bbox=(0.47, 0.46, 0.55, 0.69)),
        }
    )
    res_overlap = detect_ball_events(solved, lookup_overlap)
    overlap_contacts = [e for e in res_overlap.events if isinstance(e, ContactEvent)]
    assert len(overlap_contacts) == 1
    assert overlap_contacts[0].hitter_id == p1
    assert overlap_contacts[0].hitter_confidence < contact.hitter_confidence - 0.3

    unassigned = FrameDetectionView(
        x1=0.46,
        y1=0.45,
        x2=0.54,
        y2=0.68,
        foot_x=0.50,
        foot_y=0.68,
        score=0.95,
        ankles_visible=True,
        feet_cropped=False,
        player_id=None,
    )
    res_unassigned = detect_ball_events(solved, _StaticPlayerLookup(detections=(unassigned,)))
    unassigned_contacts = [e for e in res_unassigned.events if isinstance(e, ContactEvent)]
    assert len(unassigned_contacts) == 1
    assert unassigned_contacts[0].frame == 10
    assert unassigned_contacts[0].hitter_id is None
    assert unassigned_contacts[0].hitter_confidence == 0.0

    lookup_fallback = _StaticPlayerLookup(
        players={p1: _player_state(p1, bbox=None, image_point=ImagePoint(0.50, 0.62))}
    )
    res_fallback = detect_ball_events(solved, lookup_fallback)
    fb_contacts = [e for e in res_fallback.events if isinstance(e, ContactEvent)]
    assert len(fb_contacts) == 1
    assert fb_contacts[0].hitter_id == p1


def test_contact_detects_straight_line_speed_jump_and_speed_drop() -> None:
    p1 = PlayerId(new_id())
    lookup = _StaticPlayerLookup(players={p1: _player_state(p1, bbox=(0.35, 0.42, 0.45, 0.64))})

    jump_coords = [
        (0.40 - 0.002 * (8 - f) if f <= 8 else 0.40 + 0.018 * (f - 8), 0.52) for f in range(17)
    ]
    res_jump = detect_ball_events(_solved_segment(0, jump_coords), lookup)
    jump_contacts = [e for e in res_jump.events if isinstance(e, ContactEvent)]
    assert [c.frame for c in jump_contacts] == [8]
    assert jump_contacts[0].hitter_id == p1

    drop_coords = [
        (0.40 - 0.018 * (8 - f) if f <= 8 else 0.40 + 0.002 * (f - 8), 0.52) for f in range(17)
    ]
    res_drop = detect_ball_events(_solved_segment(0, drop_coords), lookup)
    drop_contacts = [e for e in res_drop.events if isinstance(e, ContactEvent)]
    assert [c.frame for c in drop_contacts] == [8]
    assert drop_contacts[0].hitter_id == p1


def test_bounce_detects_in_court_and_surround_and_rejects_lob_apex_off_surround_and_unmapped() -> (
    None
):
    v_coords = [(0.30 + 0.01 * f, 0.70 - 0.015 * abs(f - 10)) for f in range(21)]

    cp_in = [CourtPoint(2.5, -10.0) for _ in v_coords]
    res_in = detect_ball_events(_solved_segment(0, v_coords, court_points=cp_in))
    bounces_in = [e for e in res_in.events if isinstance(e, BounceEvent)]
    assert len(bounces_in) == 1
    assert bounces_in[0].frame == 10
    assert bounces_in[0].court_point == CourtPoint(2.5, -10.0)

    cp_surround = [CourtPoint(13.5, 28.0) for _ in v_coords]
    res_sur = detect_ball_events(_solved_segment(0, v_coords, court_points=cp_surround))
    bounces_sur = [e for e in res_sur.events if isinstance(e, BounceEvent)]
    assert len(bounces_sur) == 1
    assert bounces_sur[0].court_point == CourtPoint(13.5, 28.0)

    for bad_cp in (CourtPoint(18.0, 10.0), CourtPoint(2.0, -35.0)):
        res_bad = detect_ball_events(
            _solved_segment(0, v_coords, court_points=[bad_cp for _ in v_coords])
        )
        assert [e for e in res_bad.events if isinstance(e, BounceEvent)] == []

    res_unmapped = detect_ball_events(_solved_segment(0, v_coords, court_points=None))
    assert [e for e in res_unmapped.events if isinstance(e, BounceEvent)] == []

    lob_coords = [(0.30 + 0.01 * f, 0.25 + 0.015 * abs(f - 10)) for f in range(21)]
    res_lob = detect_ball_events(_solved_segment(0, lob_coords, court_points=cp_in))
    assert [e for e in res_lob.events if isinstance(e, BounceEvent)] == []


def test_volley_synthetic_rally_emits_contacts_and_net_crossing_with_zero_bounces() -> None:
    near_player = PlayerId(new_id())
    far_player = PlayerId(new_id())
    lookup = _StaticPlayerLookup(
        players={
            near_player: _player_state(near_player, bbox=(0.41, 0.60, 0.49, 0.82)),
            far_player: _player_state(far_player, bbox=(0.52, 0.26, 0.58, 0.42)),
        }
    )

    coords: list[tuple[float, float]] = []
    courts: list[CourtPoint] = []
    for f in range(41):
        if f < 6:
            t = 6 - f
            x = 0.45 - 0.012 * t
            y = 0.70 - 0.010 * t
            courts.append(CourtPoint(-1.0, -10.0 - 0.5 * t))
        elif f <= 30:
            u = (f - 6) / 24.0
            x = 0.45 + 0.10 * u
            y = (1.0 - u) * 0.70 + u * 0.34 - 0.035 * (4.0 * u * (1.0 - u))
            courts.append(CourtPoint(-1.0 + 2.0 * u, -10.0 + 20.0 * u))
        else:
            t = f - 30
            x = 0.55 - 0.010 * t
            y = 0.34 + 0.014 * t
            courts.append(CourtPoint(1.0 - 0.1 * t, 10.0 - 1.2 * t))
        coords.append((x, y))

    res = detect_ball_events(_solved_segment(0, coords, court_points=courts), lookup)

    contacts = [e for e in res.events if isinstance(e, ContactEvent)]
    bounces = [e for e in res.events if isinstance(e, BounceEvent)]
    crossings = [e for e in res.events if isinstance(e, NetCrossingEvent)]

    assert bounces == []
    assert [c.frame for c in contacts] == [6, 30]
    assert [c.hitter_id for c in contacts] == [near_player, far_player]
    assert [(c.frame, c.direction) for c in crossings] == [
        (18, NetCrossingDirection.NEAR_TO_FAR),
        (38, NetCrossingDirection.FAR_TO_NEAR),
    ]


def test_low_underhand_contact_inside_player_box_emits_contact_and_never_leaks_bounce() -> None:
    p1 = PlayerId(new_id())
    lookup = _StaticPlayerLookup(players={p1: _player_state(p1, bbox=(0.46, 0.50, 0.54, 0.72))})

    coords: list[tuple[float, float]] = []
    courts: list[CourtPoint] = []
    for f in range(21):
        dt = f - 10
        x = 0.50 + 0.025 * max(0, dt) - 0.010 * max(0, -dt)
        y = 0.68 - 0.018 * abs(dt)
        coords.append((x, y))
        courts.append(CourtPoint(1.0 + 0.2 * dt, -12.0))

    res = detect_ball_events(_solved_segment(0, coords, court_points=courts), lookup)
    contacts = [e for e in res.events if isinstance(e, ContactEvent)]
    bounces = [e for e in res.events if isinstance(e, BounceEvent)]

    assert [c.frame for c in contacts] == [10]
    assert contacts[0].hitter_id == p1
    assert bounces == []


def test_bounce_just_outside_player_reach_followed_by_contact_emits_bounce_then_contact() -> None:
    p1 = PlayerId(new_id())
    lookup = _StaticPlayerLookup(players={p1: _player_state(p1, bbox=(0.46, 0.48, 0.54, 0.68))})

    coords: list[tuple[float, float]] = []
    courts: list[CourtPoint] = []
    for f in range(26):
        if f <= 10:
            x = 0.40 + 0.010 * f
            y = 0.52 + 0.020 * f
            courts.append(CourtPoint(-2.0 + 0.2 * f, -14.0))
        elif f <= 15:
            t = f - 10
            x = 0.50
            y = 0.72 - 0.020 * t
            courts.append(CourtPoint(0.0, -14.0))
        else:
            t = f - 15
            x = 0.50 + 0.022 * t
            y = 0.62 - 0.004 * t
            courts.append(CourtPoint(0.5 * t, -14.0 + 0.5 * t))
        coords.append((x, y))

    res = detect_ball_events(_solved_segment(0, coords, court_points=courts), lookup)
    bounces = [e for e in res.events if isinstance(e, BounceEvent)]
    contacts = [e for e in res.events if isinstance(e, ContactEvent)]

    assert [b.frame for b in bounces] == [10]
    assert bounces[0].court_point == CourtPoint(0.0, -14.0)
    assert [c.frame for c in contacts] == [15]
    assert contacts[0].hitter_id == p1
    assert [e.kind for e in res.events] == [BallEventKind.BOUNCE, BallEventKind.CONTACT]


def test_net_crossing_directions_hysteresis_and_lateral_filter() -> None:
    ys = [
        -4.0,
        -3.0,
        -2.0,
        -1.0,
        -0.4,
        0.1,
        0.8,
        2.0,
        3.0,
        4.0,
        3.0,
        2.0,
        1.0,
        0.4,
        -0.05,
        -0.8,
        -2.0,
    ]
    coords = [(0.50, 0.50) for _ in ys]
    courts = [CourtPoint(1.5, y) for y in ys]
    res = detect_ball_events(_solved_segment(0, coords, court_points=courts))
    crossings = [e for e in res.events if isinstance(e, NetCrossingEvent)]
    assert [(c.frame, c.direction) for c in crossings] == [
        (5, NetCrossingDirection.NEAR_TO_FAR),
        (14, NetCrossingDirection.FAR_TO_NEAR),
    ]

    jitter_ys = [-0.20, 0.15, -0.10, 0.22, -0.18, 0.05, -0.24, 0.20]
    res_jitter = detect_ball_events(
        _solved_segment(
            0,
            [(0.5, 0.5) for _ in jitter_ys],
            court_points=[CourtPoint(0.0, y) for y in jitter_ys],
        )
    )
    assert [e for e in res_jitter.events if isinstance(e, NetCrossingEvent)] == []

    unconfirmed_ys = [-2.0, -1.0, 0.10, 0.20, -0.10, -1.5]
    res_unconf = detect_ball_events(
        _solved_segment(
            0,
            [(0.5, 0.5) for _ in unconfirmed_ys],
            court_points=[CourtPoint(0.0, y) for y in unconfirmed_ys],
        )
    )
    assert [e for e in res_unconf.events if isinstance(e, NetCrossingEvent)] == []

    wide_courts = [CourtPoint(20.0, y) for y in (-2.0, -1.0, 0.2, 1.5)]
    res_wide = detect_ball_events(
        _solved_segment(0, [(0.9, 0.5)] * len(wide_courts), court_points=wide_courts)
    )
    assert [e for e in res_wide.events if isinstance(e, NetCrossingEvent)] == []


def _seed_bounce_segment(
    tmp_path: Path,
) -> tuple[
    BallTrackingCache,
    PlayerTrackingCache,
    CameraMotionCache,
    PlaySegment,
    str,
    MatchRoster,
    Calibration,
    CourtMapping,
    Path,
]:
    seg = PlaySegment(0, 25, CameraView.MAIN)
    sha = "a" * 64
    ball_cache = BallTrackingCache(tmp_path / "ball_tracking", model="fake-ball")
    player_cache = PlayerTrackingCache(tmp_path / "player_tracking")
    motion_cache = CameraMotionCache(tmp_path / "camera_motion")

    _t, _ta, _tb, roster = _make_roster()
    cal_a = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))
    mapping_a = CourtMapping((seg,), (cal_a,))
    hom_a = mapping_a.at(0)
    assert hom_a is not None

    raw_pts: list[BallPoint | None] = []
    for f in range(26):
        dt = f - 12
        img = hom_a.to_image(CourtPoint(0.5 + 0.1 * dt, -10.0))
        assert img is not None
        raw_pts.append(BallPoint(img.x, max(0.05, min(0.95, img.y - 0.015 * abs(dt))), 0.9))
    raw_seg = SegmentBall(0, 25, "fake-ball", tuple(raw_pts), DeviceKind.CPU)
    ball_cache.put(sha, seg, encode_payload(ball_cache.request(sha, seg), raw_seg))

    l1_files = [
        p for p in ball_cache.cache_dir.glob("ball_*.npz") if not p.name.startswith("ball_l2_")
    ]
    assert len(l1_files) == 1
    return ball_cache, player_cache, motion_cache, seg, sha, roster, cal_a, mapping_a, l1_files[0]


def test_ball_events_cache_round_trip_and_corruption_rejection(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    ball_cache, player_cache, _motion_cache, seg, sha, roster, cal_a, mapping_a, _l1_path = (
        _seed_bounce_segment(tmp_path)
    )
    p1 = roster.team_a_players[0].id
    sideline_seg = PlaySegment(30, 50, CameraView.SIDELINE)

    assert ball_cache.load_or_detect_events(sha, sideline_seg, (cal_a,), None) is None
    assert (
        ball_cache.load_or_detect_events(sha, PlaySegment(60, 70, CameraView.MAIN), (cal_a,), None)
        is None
    )
    with pytest.raises(ValueError, match="player_layer2_key"):
        ball_cache.load_or_detect_events(
            sha, seg, (cal_a,), None, player_tracking=_StaticPlayerLookup()
        )

    sample = SolvedBallEvents(
        0,
        25,
        (
            NetCrossingEvent(18, 0.88, ImagePoint(0.5, 0.45), NetCrossingDirection.FAR_TO_NEAR),
            ContactEvent(5, 0.91, ImagePoint(0.3, 0.6), p1, 0.77),
            ContactEvent(15, 0.65, ImagePoint(0.7, 0.4), None, 0.0),
            BounceEvent(10, 0.84, ImagePoint(0.45, 0.65), CourtPoint(-3.25, 9.5)),
        ),
    )
    assert [e.frame for e in sample.events] == [5, 10, 15, 18]
    sample_key = "c" * 32
    encoded = encode_ball_events(sample_key, sample)
    assert decode_ball_events(sample_key, seg, encoded) == sample

    base_obj = json.loads(encoded.decode("utf-8"))
    bad_payloads = [
        b"not json",
        b"[]",
        encoded.replace(b"0.91", b"NaN"),
        encoded.replace(b"0.91", b"Infinity"),
        json.dumps({**base_obj, "key": "d" * 32}).encode(),
        json.dumps({**base_obj, "payload_version": BALL_EVENTS_PAYLOAD_VERSION + 1}).encode(),
        json.dumps({**base_obj, "method_version": BALL_EVENTS_METHOD_VERSION + 1}).encode(),
        json.dumps({**base_obj, "end_frame": 24}).encode(),
        json.dumps({**base_obj, "extra": 1}).encode(),
        json.dumps(
            {
                **base_obj,
                "events": [
                    {
                        "kind": "contact",
                        "frame": 5,
                        "confidence": 0.9,
                        "image_x": 0.5,
                        "image_y": 0.5,
                        "hitter_id": "not-a-uuid",
                        "hitter_confidence": 0.5,
                    }
                ],
            }
        ).encode(),
        json.dumps(
            {
                **base_obj,
                "events": [
                    {
                        "kind": "contact",
                        "frame": 5,
                        "confidence": 0.9,
                        "image_x": 0.5,
                        "image_y": 0.5,
                        "hitter_id": None,
                        "hitter_confidence": 0.5,
                    }
                ],
            }
        ).encode(),
        json.dumps(
            {
                **base_obj,
                "events": [
                    {
                        "kind": "contact",
                        "frame": True,
                        "confidence": 0.9,
                        "image_x": 0.5,
                        "image_y": 0.5,
                        "hitter_id": None,
                        "hitter_confidence": 0.0,
                    }
                ],
            }
        ).encode(),
        json.dumps(
            {
                **base_obj,
                "events": [
                    {
                        "kind": "bounce",
                        "frame": 30,
                        "confidence": 0.9,
                        "image_x": 0.5,
                        "image_y": 0.5,
                        "court_x": 0.0,
                        "court_y": 0.0,
                    }
                ],
            }
        ).encode(),
        b" " * (events_max_bytes(26) + 1),
    ]
    for bad in bad_payloads:
        assert decode_ball_events(sample_key, seg, bad) is None
    assert decode_ball_events(sample_key, seg, encoded, method_version=99) is None
    assert ball_cache.get_events("../escape", seg) is None
    with pytest.raises(ValueError, match="Invalid ball events cache key"):
        ball_cache.put_events("../escape", sample)

    oversize_key = "e" * 32
    (ball_cache.cache_dir / f"ball_events_{oversize_key}.json").write_bytes(
        b"0" * (events_max_bytes(26) + 10)
    )
    assert ball_cache.get_events(oversize_key, seg) is None

    p_inputs_0 = player_cache.layer2_inputs(sha, roster, (seg,), (cal_a,), mapping_a, None, (), ())
    events_0 = ball_cache.load_or_detect_events(
        sha,
        seg,
        (cal_a,),
        None,
        player_tracking=_StaticPlayerLookup(),
        player_layer2_key=p_inputs_0.key,
    )
    assert events_0 is not None
    l2_key_a = ball_cache.layer2_key(sha, seg, (cal_a,), None)
    ev_key_0 = ball_cache.events_key(seg, l2_key_a, p_inputs_0.key)
    ev_path_0 = ball_cache.cache_dir / f"ball_events_{ev_key_0}.json"
    ev_path_0.write_bytes(b"{corrupt")

    rebuilt = ball_cache.load_or_detect_events(
        sha,
        seg,
        (cal_a,),
        None,
        player_tracking=_StaticPlayerLookup(),
        player_layer2_key=p_inputs_0.key,
    )
    assert rebuilt is not None
    assert [(e.frame, e.kind) for e in rebuilt.events] == [
        (e.frame, e.kind) for e in events_0.events
    ]
    for ev_new, ev_orig in zip(rebuilt.events, events_0.events, strict=True):
        assert ev_new.confidence == pytest.approx(ev_orig.confidence, abs=1e-5)
        assert (ev_new.image_point.x, ev_new.image_point.y) == pytest.approx(
            (ev_orig.image_point.x, ev_orig.image_point.y), abs=1e-5
        )
        if isinstance(ev_new, BounceEvent) and isinstance(ev_orig, BounceEvent):
            assert (ev_new.court_point.x, ev_new.court_point.y) == pytest.approx(
                (ev_orig.court_point.x, ev_orig.court_point.y), abs=1e-4
            )
    assert ball_cache.get_events(ev_key_0, seg) == rebuilt

    monkeypatch.setattr(ball_events, "BALL_EVENTS_PAYLOAD_VERSION", BALL_EVENTS_PAYLOAD_VERSION + 1)
    assert ball_events_cache_key(seg, l2_key_a, p_inputs_0.key) != ev_key_0
    assert decode_ball_events(sample_key, seg, encoded) is None


def test_ball_events_cache_invalidation_isolates_player_and_calibration_edits(
    tmp_path: Path,
) -> None:
    ball_cache, player_cache, motion_cache, seg, sha, roster, cal_a, mapping_a, l1_path = (
        _seed_bounce_segment(tmp_path)
    )
    p1 = roster.team_a_players[0].id
    l1_bytes_before = l1_path.read_bytes()
    l1_mtime_before = l1_path.stat().st_mtime_ns

    p_inputs_0 = player_cache.layer2_inputs(sha, roster, (seg,), (cal_a,), mapping_a, None, (), ())
    events_0 = ball_cache.load_or_detect_events(
        sha,
        seg,
        (cal_a,),
        None,
        player_tracking=_StaticPlayerLookup(),
        player_layer2_key=p_inputs_0.key,
    )
    assert events_0 is not None
    assert any(isinstance(e, BounceEvent) for e in events_0.events)

    l2_key_a = ball_cache.layer2_key(sha, seg, (cal_a,), None)
    ev_key_0 = ball_cache.events_key(seg, l2_key_a, p_inputs_0.key)
    l2_path_a = ball_cache.cache_dir / f"ball_l2_{l2_key_a}.npz"
    assert l2_path_a.is_file()
    assert (ball_cache.cache_dir / f"ball_events_{ev_key_0}.json").is_file()
    l2_bytes_before = l2_path_a.read_bytes()
    l2_mtime_before = l2_path_a.stat().st_mtime_ns

    time.sleep(0.01)
    anchor = PlayerAnchor(frame=0, player_id=p1, kind=AnchorKind.IDENTITY, image_x=0.5, image_y=0.6)
    p_inputs_anchor = player_cache.layer2_inputs(
        sha, roster, (seg,), (cal_a,), mapping_a, None, (anchor,), ()
    )
    assert p_inputs_anchor.key != p_inputs_0.key
    assert ball_cache.layer2_key(sha, seg, (cal_a,), None) == l2_key_a
    ev_key_anchor = ball_cache.events_key(seg, l2_key_a, p_inputs_anchor.key)
    assert ev_key_anchor != ev_key_0
    assert (
        ball_cache.load_or_detect_events(
            sha,
            seg,
            (cal_a,),
            None,
            player_tracking=_StaticPlayerLookup(),
            player_layer2_key=p_inputs_anchor.key,
        )
        is not None
    )
    assert (ball_cache.cache_dir / f"ball_events_{ev_key_anchor}.json").is_file()
    assert l2_path_a.read_bytes() == l2_bytes_before
    assert l2_path_a.stat().st_mtime_ns == l2_mtime_before

    te = TeamEnd(effective_from_frame=0, near_team_id=roster.team_a_id)
    p_inputs_end = player_cache.layer2_inputs(
        sha, roster, (seg,), (cal_a,), mapping_a, None, (), (te,)
    )
    assert p_inputs_end.key != p_inputs_0.key
    assert ball_cache.events_key(seg, l2_key_a, p_inputs_end.key) != ev_key_0
    assert ball_cache.layer2_key(sha, seg, (cal_a,), None) == l2_key_a

    shifted_cam = Camera(position=(4, -52, 26), target=(0, -3, 0), fov=50)
    cal_b = Calibration(CameraView.MAIN, 0, 0, shifted_cam.placed(0))
    mapping_b = CourtMapping((seg,), (cal_b,))
    l2_key_b = ball_cache.layer2_key(sha, seg, (cal_b,), None)
    p_inputs_b = player_cache.layer2_inputs(sha, roster, (seg,), (cal_b,), mapping_b, None, (), ())
    assert l2_key_b != l2_key_a
    ev_key_b = ball_cache.events_key(seg, l2_key_b, p_inputs_b.key)
    assert ev_key_b != ev_key_0
    assert (
        ball_cache.load_or_detect_events(
            sha,
            seg,
            (cal_b,),
            None,
            player_tracking=_StaticPlayerLookup(),
            player_layer2_key=p_inputs_b.key,
        )
        is not None
    )
    assert (ball_cache.cache_dir / f"ball_l2_{l2_key_b}.npz").is_file()
    assert (ball_cache.cache_dir / f"ball_events_{ev_key_b}.json").is_file()
    assert l1_path.read_bytes() == l1_bytes_before
    assert l1_path.stat().st_mtime_ns == l1_mtime_before

    service = BallTrackingService(
        lambda: ball_cache,
        motion_cache,
        RepeatedFramesCache(tmp_path / "repeated"),
        max_cached_segments=4,
    )
    events_before = set(ball_cache.cache_dir.glob("ball_events_*.json"))
    out_solving = service.events(
        None,
        sha,
        (seg,),
        (cal_a,),
        player_tracking=_StaticPlayerLookup(),
        player_layer2_key=None,
        player_solve=Layer2SolveState.SOLVING,
    )
    assert out_solving.player_solve is Layer2SolveState.SOLVING
    assert len(out_solving.events) == len(events_0.events)
    assert set(ball_cache.cache_dir.glob("ball_events_*.json")) == events_before


def test_evaluate_match_ball_events_contacts_hitters_and_bounces() -> None:
    p1 = PlayerId(new_id())
    p2 = PlayerId(new_id())
    p3 = PlayerId(new_id())
    seg = PlaySegment(0, 200, CameraView.MAIN)
    sideline = PlaySegment(210, 300, CameraView.SIDELINE)

    rally1 = Rally(
        number=1,
        start_frame=10,
        end_frame=120,
        entries=(
            Shot(
                hitter_id=observed(p1),
                contact_frame=observed(20),
                landing=observed(CourtPoint(1.0, 15.0)),
            ),
            Shot(
                hitter_id=observed(p2),
                contact_frame=observed(50),
                contact_kind=observed(ContactKind.BOUNCE),
                landing=observed(CourtPoint(-2.0, -10.0)),
            ),
            Shot(
                hitter_id=observed(p1),
                contact_frame=observed(80),
                contact_kind=observed(ContactKind.VOLLEY),
                landing=inferred(CourtPoint(0.0, 5.0)),
            ),
            Shot(
                hitter_id=UNKNOWN,
                contact_frame=observed(100),
                contact_kind=observed(ContactKind.BOUNCE),
                landing=observed(CourtPoint(3.0, -18.0)),
                error=Error(kind=observed(ErrorKind.OUT)),
            ),
        ),
    )
    rally_unframed = Rally(
        number=2,
        entries=(Shot(hitter_id=observed(p1), contact_frame=observed(25)),),
    )
    rally_sideline = Rally(
        number=3,
        start_frame=220,
        end_frame=260,
        entries=(Shot(hitter_id=observed(p1), contact_frame=observed(230)),),
    )

    pred_events = (
        ContactEvent(22, 0.9, ImagePoint(0.5, 0.5), p1, 0.9),
        BounceEvent(35, 0.9, ImagePoint(0.5, 0.5), CourtPoint(2.0, 15.0)),
        BounceEvent(42, 0.9, ImagePoint(0.5, 0.5), CourtPoint(9.0, 15.0)),
        ContactEvent(50, 0.9, ImagePoint(0.5, 0.5), p3, 0.8),
        BounceEvent(65, 0.9, ImagePoint(0.5, 0.5), CourtPoint(-2.0, -10.0)),
        ContactEvent(81, 0.9, ImagePoint(0.5, 0.5), None, 0.0),
        ContactEvent(97, 0.9, ImagePoint(0.5, 0.5), p2, 0.7),
        BounceEvent(120, 0.9, ImagePoint(0.5, 0.5), CourtPoint(3.0, -16.0)),
        ContactEvent(112, 0.8, ImagePoint(0.5, 0.5), p1, 0.8),
        ContactEvent(230, 0.9, ImagePoint(0.5, 0.5), p1, 0.9),
    )

    ev = evaluate_match_ball_events(
        (Game(number=1, rallies=(rally1, rally_unframed, rally_sideline)),),
        (seg, sideline),
        pred_events,
        tracked_frames=set(),
        tolerance_frames=CONTACT_EVAL_TOLERANCE_FRAMES,
    )

    report = format_evaluation(ev)
    assert "Matches evaluated: 1, Rallies: 1" in report
    assert "Contacts: recall 100.0% (4/4)" in report
    assert "precision 80.0% (4/5)" in report
    assert "mean error 1.50 frames" in report
    assert "Hitter agreement: 33.3% (1/3)" in report
    assert "Bounces: recall n/a (0/0), precision n/a (0/0)" in report
    assert (
        "Bounce landing error Observed: matched 2/2, mean 1.50 ft "
        "[95% CI 1.50 to 1.50], median 1.50 ft, max 2.00 ft" in report
    )
    assert "Bounce landing error Inferred: matched 0/1" in report


def test_evaluate_match_ball_events_excludes_net_body_hit_gaps_and_unframed_next_shot() -> None:
    p1 = PlayerId(new_id())
    p2 = PlayerId(new_id())
    seg = PlaySegment(0, 250, CameraView.MAIN)

    rally_net = Rally(
        number=1,
        start_frame=10,
        end_frame=40,
        entries=(
            Shot(
                hitter_id=observed(p2),
                contact_frame=observed(20),
                landing=observed(CourtPoint(0.0, 0.0)),
                error=Error(kind=observed(ErrorKind.NET)),
            ),
        ),
    )
    rally_gap_and_body_hit = Rally(
        number=2,
        start_frame=50,
        end_frame=90,
        entries=(
            Shot(
                hitter_id=observed(p1),
                contact_frame=observed(55),
                landing=observed(CourtPoint(1.0, 10.0)),
            ),
            ObservationGap(Parity.ODD),
            Shot(
                hitter_id=observed(p2),
                contact_frame=observed(80),
                landing=observed(CourtPoint(2.0, -12.0)),
                error=Error(kind=observed(ErrorKind.BODY_HIT)),
            ),
        ),
    )
    rally_unframed_next = Rally(
        number=3,
        start_frame=100,
        end_frame=160,
        entries=(
            Shot(
                hitter_id=observed(p1),
                contact_frame=observed(110),
                landing=observed(CourtPoint(0.0, 12.0)),
            ),
            Shot(
                hitter_id=observed(p2),
                contact_frame=UNKNOWN,
                contact_kind=observed(ContactKind.BOUNCE),
            ),
            Shot(
                hitter_id=observed(p1),
                contact_frame=observed(150),
                contact_kind=observed(ContactKind.BOUNCE),
            ),
        ),
    )

    ev = evaluate_match_ball_events(
        (Game(number=1, rallies=(rally_net, rally_gap_and_body_hit, rally_unframed_next)),),
        (seg,),
        (
            ContactEvent(26, 0.9, ImagePoint(0.5, 0.5), p2, 0.9),
            ContactEvent(55, 0.9, ImagePoint(0.5, 0.5), p1, 0.9),
            BounceEvent(135, 0.9, ImagePoint(0.5, 0.5), CourtPoint(0.0, 12.0)),
        ),
        tracked_frames=set(),
        tolerance_frames=CONTACT_EVAL_TOLERANCE_FRAMES,
    )

    report = format_evaluation(ev)
    assert "Rallies: 3" in report
    assert "Contacts: recall 20.0% (1/5)" in report
    assert "precision 50.0% (1/2)" in report
    assert "Hitter agreement: 100.0% (1/1)" in report
    assert "Bounce landing error: matched 0/0" in report


def test_evaluate_match_ball_events_optimal_matching_merge_and_format() -> None:
    opt_rally = Rally(
        number=1,
        start_frame=0,
        end_frame=30,
        entries=(Shot(contact_frame=observed(10)), Shot(contact_frame=observed(15))),
    )
    opt_ev = evaluate_match_ball_events(
        (Game(number=1, rallies=(opt_rally,)),),
        (PlaySegment(0, 30, CameraView.MAIN),),
        (
            ContactEvent(5, 0.9, ImagePoint(0.5, 0.5), None, 0.0),
            ContactEvent(10, 0.9, ImagePoint(0.5, 0.5), None, 0.0),
        ),
        tracked_frames={5, 10},
        tolerance_frames=5,
    )
    report = format_evaluation(opt_ev)
    assert "Contacts: recall 100.0% (2/2)" in report
    assert "mean error 5.00 frames" in report

    second_rally = Rally(
        number=1,
        start_frame=0,
        end_frame=50,
        entries=(
            Shot(
                contact_frame=observed(10),
                bounce_frame=observed(20),
                landing=observed(CourtPoint(0.0, 1.0)),
            ),
            Shot(
                contact_frame=observed(30),
                bounce_frame=observed(40),
                landing=observed(CourtPoint(0.0, 2.0)),
            ),
        ),
    )
    other_ev = evaluate_match_ball_events(
        (Game(number=1, rallies=(second_rally,)),),
        (PlaySegment(0, 50, CameraView.MAIN),),
        (
            ContactEvent(11, 0.9, ImagePoint(0.5, 0.5), None, 0.0),
            BounceEvent(20, 0.9, ImagePoint(0.5, 0.5), CourtPoint(0.0, 0.0)),
            ContactEvent(32, 0.9, ImagePoint(0.5, 0.5), None, 0.0),
            BounceEvent(40, 0.9, ImagePoint(0.5, 0.5), CourtPoint(0.0, 0.0)),
        ),
        tracked_frames={11, 20, 32, 40},
    )
    merged = merge_evaluations((other_ev, opt_ev))
    with pytest.raises(ValueError, match="tolerance"):
        merge_evaluations((other_ev,), tolerance_frames=3)

    report = format_evaluation(merged, refused_gold_set=1)
    assert "±5 frames" in report
    assert "Matches evaluated: 2 (refused Gold Set: 1), Rallies: 2" in report
    assert "Contacts: recall 100.0% (4/4)" in report
    assert "mean error 3.25 frames" in report
    assert "Bounce landing error: matched 2/2, mean 1.50 ft" in report

    empty = format_evaluation(merge_evaluations(()))
    assert "Contacts: recall n/a (0/0), precision n/a (0/0)" in empty
    assert "Bounces: recall n/a (0/0), precision n/a (0/0)" in empty
    assert "Hitter agreement: n/a (0/0)" in empty
    assert "Bounce landing error: matched 0/0, mean n/a, median n/a, max n/a" in empty


def test_event_timing_matches_once_across_certainties_and_labels_each_miss() -> None:
    match_id = MatchId(new_id())
    rally = Rally(
        number=2,
        start_frame=0,
        end_frame=90,
        entries=(
            Shot(contact_frame=observed(10)),
            Shot(
                contact_frame=inferred(13),
                bounce_frame=inferred(20),
                landing=observed(CourtPoint(0.0, 3.0)),
            ),
            Shot(
                contact_frame=observed(35),
                bounce_frame=observed(45),
                landing=inferred(CourtPoint(0.0, 2.0)),
            ),
            Shot(
                contact_frame=UNKNOWN,
                bounce_frame=observed(60),
                landing=inferred(CourtPoint(0.0, 1.0)),
            ),
            Shot(contact_frame=UNKNOWN, bounce_frame=UNKNOWN),
        ),
    )
    point = ImagePoint(0.5, 0.5)
    events = (
        ContactEvent(12, 0.9, point, None, 0.0),
        BounceEvent(16, 0.9, point, CourtPoint(0.0, 12.0)),
        BounceEvent(22, 0.9, point, CourtPoint(0.0, 0.0)),
        BounceEvent(50, 0.9, point, CourtPoint(0.0, 0.0)),
        BounceEvent(62, 0.9, point, CourtPoint(0.0, 0.0)),
        ContactEvent(71, 0.9, point, None, 0.0),
    )

    def score(tolerance: int) -> str:
        return format_evaluation(
            evaluate_match_ball_events(
                (Game(number=1, rallies=(rally,)),),
                (PlaySegment(0, 90, CameraView.MAIN),),
                events,
                tracked_frames={12, 16, 22, 32, 43, 50, 62, 71},
                match_id=match_id,
                tolerance_frames=tolerance,
            )
        )

    tight = score(2)
    assert "Contacts: recall 33.3% (1/3)" in tight
    assert (
        "Contacts Inferred: recall 100.0% (1/1) [95% CI 100.0% to 100.0%], precision 50.0% (1/2)"
        in tight
    )
    assert (
        "Contacts Observed: recall 0.0% (0/2) [95% CI 0.0% to 0.0%], precision 0.0% (0/1)" in tight
    )
    assert "Bounces: recall 66.7% (2/3) [95% CI 66.7% to 66.7%], precision 50.0% (2/4)" in tight
    assert "Bounces Inferred: recall 100.0% (1/1)" in tight
    assert "Bounces Observed: recall 50.0% (1/2)" in tight
    assert "Bounce landing error Observed: matched 1/1, mean 3.00 ft" in tight
    assert "Bounce landing error Inferred: matched 1/2, mean 1.00 ft" in tight
    assert "unmatched predictions" in tight
    assert tight.count("Missed") == 3
    assert (
        f"Match {match_id} Game 1 Rally 2: Missed contact (Observed) at frame 10: rule missed"
        in tight
    )
    assert "Missed contact (Observed) at frame 35: untracked" in tight
    assert "Missed bounce (Observed) at frame 45: rule missed" in tight

    loose = score(5)
    assert "Bounces: recall 100.0% (3/3) [95% CI 100.0% to 100.0%], precision 75.0% (3/4)" in loose
    assert "Bounce landing error Inferred: matched 2/2, mean 1.50 ft" in loose
    assert "Missed contact (Observed) at frame 35: untracked" in loose
    assert "Missed bounce" not in loose


def test_timed_and_untimed_landings_cannot_claim_the_same_bounce() -> None:
    rally = Rally(
        number=1,
        start_frame=0,
        end_frame=50,
        entries=(
            Shot(contact_frame=observed(5), landing=observed(CourtPoint(0, 10))),
            Shot(
                contact_frame=observed(30),
                contact_kind=observed(ContactKind.BOUNCE),
                bounce_frame=inferred(32),
                landing=inferred(CourtPoint(0, 2)),
            ),
        ),
    )
    ev = evaluate_match_ball_events(
        (Game(number=1, rallies=(rally,)),),
        (PlaySegment(0, 50, CameraView.MAIN),),
        (BounceEvent(29, 0.9, ImagePoint(0.5, 0.5), CourtPoint(0, 1)),),
        tracked_frames={29},
    )
    report = format_evaluation(ev)
    assert "Bounce landing error: matched 1/2, mean 1.00 ft" in report
    assert "Bounce landing error Observed: matched 0/1" in report
    assert "Bounce landing error Inferred: matched 1/1" in report


def test_event_intervals_resample_whole_rallies_and_skip_unlabelled_timing() -> None:
    def score(start: int, count: int, offset: int) -> BallEventsEvaluation:
        rally = Rally(
            number=1,
            start_frame=start,
            end_frame=start + 100,
            entries=tuple(
                Shot(
                    contact_frame=observed(frame),
                    bounce_frame=inferred(frame + 10),
                )
                for frame in range(start, start + 20 * count, 20)
            ),
        )
        events: list[ContactEvent | BounceEvent] = []
        point = ImagePoint(0.5, 0.5)
        for frame in range(start + offset, start + offset + 20 * max(1, count), 20):
            events.extend(
                (
                    ContactEvent(frame, 0.9, point, None, 0.0),
                    BounceEvent(frame + 10, 0.9, point, CourtPoint(0.0, 0.0)),
                )
            )
        return evaluate_match_ball_events(
            (Game(number=1, rallies=(rally,)),),
            (PlaySegment(start, start + 100, CameraView.MAIN),),
            events,
            tracked_frames={event.frame for event in events},
        )

    ev = merge_evaluations((score(0, 4, 0), score(110, 3, 6), score(220, 0, 0)))
    report = format_evaluation(ev)
    assert report == format_evaluation(ev)
    assert "Matches evaluated: 2, Rallies: 2" in report
    for kind in ("Contacts Observed", "Bounces Inferred"):
        row = next(line for line in report.splitlines() if kind in line)
        assert "recall 57.1% (4/7) [95% CI 0.0% to 100.0%]" in row
        assert "precision 57.1% (4/7) [95% CI 0.0% to 100.0%]" in row
    assert "Missed bounce (Inferred) at frame 120: untracked" in report


class _ScriptedBallBackend:
    device = DeviceKind.CPU
    threshold = 0.5

    def __init__(self, by_frame: dict[int, BallPoint | None]) -> None:
        self._by_frame = by_frame
        self.calls = 0

    def load(self) -> None:
        pass

    def detect_windows(self, windows: Sequence[Sequence[np.ndarray]]) -> list[list[Candidates]]:
        self.calls += 1
        found = [[self._by_frame.get(_frame_number(frame)) for frame in win] for win in windows]
        return [[() if p is None else (p,) for p in win] for win in found]


def _wait_for_ball_events(client: TestClient, url: str) -> dict[str, Any]:
    deadline = time.monotonic() + 10.0
    while True:
        resp = client.get(url)
        assert resp.status_code == 200
        body = resp.json()
        if body["player_solve"] != "solving" or time.monotonic() > deadline:
            return body
        time.sleep(0.01)


def test_http_get_ball_tracking_events_empty_untracked_and_populated_when_tracked(
    tmp_path: Path,
) -> None:
    db, match_id, roster, conv = _setup_api_match(tmp_path)
    _write_numbered_video(conv, 0, 59)
    seg = PlaySegment(0, 50, CameraView.MAIN)
    cal = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))
    with RallyLog.open(db) as log:
        log.replace_play_segments(match_id, (seg,))
        log.replace_calibrations(match_id, CameraView.MAIN, (cal,))
        log.set_match_video_sha256(match_id, video_sha256(conv))

    h = fit_landmarks(MAIN.clicks())
    assert h is not None

    a1 = roster.team_a_players[0].id
    b1 = roster.team_b_players[0].id
    near_det = _det_at_court(h, -3.0, -10.0, emb=_unit_emb(0), box_w=0.08, box_h=0.22)
    far_det = _det_at_court(h, 3.0, 12.0, emb=_unit_emb(1), box_w=0.05, box_h=0.14)
    player_backend = _FakeVisionBackend([(near_det, far_det)], device=DeviceKind.CPU)

    near_hit_x = 0.5 * (near_det.x1 + near_det.x2)
    near_hit_y = 0.5 * (near_det.y1 + near_det.y2)
    bounce_img = h.to_image(CourtPoint(1.5, 10.0))
    assert bounce_img is not None
    bounce_x = bounce_img.x
    bounce_y = bounce_img.y

    script: dict[int, BallPoint | None] = {}
    for f in range(51):
        if f <= 10:
            t = 10 - f
            x = max(0.02, near_hit_x - 0.015 * t)
            y = near_hit_y
        elif f <= 34:
            u = (f - 10) / 24.0
            x = near_hit_x + u * (bounce_x - near_hit_x)
            y = (1.0 - u) * near_hit_y + u * bounce_y - 0.22 * math.sin(math.pi * u)
        else:
            t = f - 34
            x = min(0.98, bounce_x + 0.004 * t)
            y = max(0.02, bounce_y - 0.018 * t)
        script[f] = BallPoint(x, y, 0.92)
    ball_backend = _ScriptedBallBackend(script)

    static = tmp_path / "static"
    static.mkdir()
    app = create_app(
        db,
        static_dir=static,
        player_backend_factory=lambda _pref: player_backend,
        ball_backend_factory=lambda _pref: ball_backend,
    )

    schema = app.openapi()
    op = schema["paths"]["/api/matches/{match_id}/ball-tracking/events"]["get"]
    assert op["operationId"] == "getBallTrackingEvents"

    events_url = f"/api/matches/{match_id}/ball-tracking/events"
    track_url = f"/api/matches/{match_id}/player-tracking/track"
    anchors_url = f"/api/matches/{match_id}/player-anchors"
    ends_url = f"/api/matches/{match_id}/team-ends"

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        assert client.get(f"/api/matches/{uuid4()}/ball-tracking/events").status_code == 404

        empty = client.get(events_url)
        assert empty.status_code == 200
        assert empty.json() == NO_EVENTS
        assert not default_player_cache_dir(db).exists()

        anchor_payload = [
            {
                "frame": 0,
                "player_id": str(a1),
                "kind": "identity",
                "image_x": near_hit_x,
                "image_y": near_hit_y,
            },
            {
                "frame": 0,
                "player_id": str(b1),
                "kind": "identity",
                "image_x": 0.5 * (far_det.x1 + far_det.x2),
                "image_y": 0.5 * (far_det.y1 + far_det.y2),
            },
        ]
        assert client.put(anchors_url, json=anchor_payload).status_code == 200
        assert (
            client.put(
                ends_url,
                json=[{"effective_from_frame": 0, "near_team_id": str(roster.team_a_id)}],
            ).status_code
            == 200
        )
        assert (
            client.post(track_url, json={"task_kind": "player_layer1", "wait": True}).status_code
            == 200
        )
        assert client.post(track_url, json={"task_kind": "ball", "wait": True}).status_code == 200
        ball_calls_after_l1 = ball_backend.calls

        body = _wait_for_ball_events(client, events_url)
        assert body["player_solve"] == "idle"
        assert body["model"] == DEFAULT_BALL_MODEL_ID
        events = body["events"]
        contacts = [e for e in events if e["kind"] == "contact"]
        bounces = [e for e in events if e["kind"] == "bounce"]
        crossings = [e for e in events if e["kind"] == "net_crossing"]

        assert len(contacts) >= 1
        contact_10 = next(c for c in contacts if abs(c["frame"] - 10) <= 1)
        assert contact_10["hitter_id"] == str(a1)
        assert contact_10["hitter_confidence"] > 0.5

        assert len(bounces) >= 1
        bounce_34 = next(b for b in bounces if abs(b["frame"] - 34) <= 1)
        assert bounce_34["court_x"] == pytest.approx(1.5, abs=0.8)
        assert bounce_34["court_y"] == pytest.approx(10.0, abs=0.8)

        assert len(crossings) == 1
        assert crossings[0]["direction"] == "near_to_far"

        ev_files_before = list(default_ball_cache_dir(db).glob("ball_events_*.json"))
        l2_files_before = list(default_ball_cache_dir(db).glob("ball_l2_*.npz"))
        assert len(ev_files_before) == 1
        assert len(l2_files_before) == 1

        a2 = roster.team_a_players[1].id
        anchor_payload[0]["player_id"] = str(a2)
        assert client.put(anchors_url, json=anchor_payload).status_code == 200

        body2 = _wait_for_ball_events(client, events_url)
        assert body2["player_solve"] == "idle"
        contact2 = next(
            e for e in body2["events"] if e["kind"] == "contact" and abs(e["frame"] - 10) <= 1
        )
        assert contact2["hitter_id"] == str(a2)
        assert ball_backend.calls == ball_calls_after_l1
        assert len(list(default_ball_cache_dir(db).glob("ball_l2_*.npz"))) == 1
        assert len(list(default_ball_cache_dir(db).glob("ball_events_*.json"))) == 2


def test_event_model_invariants_and_net_crossing_separation() -> None:
    p1 = PlayerId(new_id())
    with pytest.raises(ValueError, match="hitter_confidence"):
        ContactEvent(5, 0.9, ImagePoint(0.5, 0.5), None, 0.2)
    with pytest.raises(ValueError, match="frame"):
        ContactEvent(-1, 0.9, ImagePoint(0.5, 0.5), p1, 0.9)
    with pytest.raises(ValueError, match="confidence"):
        BounceEvent(5, 1.2, ImagePoint(0.5, 0.5), CourtPoint(0.0, 0.0))
    with pytest.raises(ValueError, match="finite"):
        BounceEvent(5, 0.9, ImagePoint(0.5, 0.5), CourtPoint(math.nan, 0.0))
    with pytest.raises(ValueError, match="outside segment"):
        SolvedBallEvents(10, 20, (ContactEvent(25, 0.9, ImagePoint(0.5, 0.5), None, 0.0),))

    rapid_ys = [-1.0, 1.0, -1.0]
    res_rapid = detect_ball_events(
        _solved_segment(
            0,
            [(0.5, 0.5)] * len(rapid_ys),
            court_points=[CourtPoint(0.0, y) for y in rapid_ys],
        )
    )
    rapid_crossings = [e for e in res_rapid.events if isinstance(e, NetCrossingEvent)]
    assert len(rapid_crossings) == 1


def test_ball_tracking_service_events_lru_caches_when_idle_and_skips_when_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sha = "d" * 64
    ball_cache = BallTrackingCache(tmp_path / "ball_tracking", model="fake-ball")
    motion_cache = CameraMotionCache(tmp_path / "camera_motion")
    seg_a = PlaySegment(0, 16, CameraView.MAIN)
    seg_b = PlaySegment(20, 36, CameraView.MAIN)
    seg_c = PlaySegment(40, 56, CameraView.MAIN)
    cal = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))

    for seg in (seg_a, seg_b, seg_c):
        pts = tuple(BallPoint(0.2 + 0.02 * i, 0.5, 0.9) for i in range(17))
        raw = SegmentBall(seg.start_frame, seg.end_frame, "fake-ball", pts, DeviceKind.CPU)
        ball_cache.put(sha, seg, encode_payload(ball_cache.request(sha, seg), raw))

    service = BallTrackingService(
        lambda: ball_cache,
        motion_cache,
        RepeatedFramesCache(tmp_path / "repeated"),
        max_cached_segments=2,
    )
    loads: list[PlaySegment] = []
    real_load = ball_cache.load_or_detect_events

    def spy_load(
        video_sha256: str,
        segment: PlaySegment,
        calibrations: Sequence[Calibration],
        camera_motion: Any,
        landmark_frame_to_ref: Any = None,
        **kwargs: Any,
    ) -> SolvedBallEvents | None:
        loads.append(segment)
        return real_load(
            video_sha256,
            segment,
            calibrations,
            camera_motion,
            landmark_frame_to_ref,
            **kwargs,
        )

    monkeypatch.setattr(ball_cache, "load_or_detect_events", spy_load)

    service.events(None, sha, (seg_a, seg_b), (cal,), player_solve=Layer2SolveState.IDLE)
    assert loads == [seg_a, seg_b]

    service.events(None, sha, (seg_a, seg_b), (cal,), player_solve=Layer2SolveState.IDLE)
    assert loads == [seg_a, seg_b]

    service.events(None, sha, (seg_a,), (cal,), player_solve=Layer2SolveState.IDLE)
    service.events(None, sha, (seg_c,), (cal,), player_solve=Layer2SolveState.IDLE)
    assert loads == [seg_a, seg_b, seg_c]

    service.events(None, sha, (seg_a,), (cal,), player_solve=Layer2SolveState.IDLE)
    assert loads == [seg_a, seg_b, seg_c]
    service.events(None, sha, (seg_b,), (cal,), player_solve=Layer2SolveState.IDLE)
    assert loads == [seg_a, seg_b, seg_c, seg_b]

    loads_before = len(loads)
    out_err = service.events(
        None,
        sha,
        (seg_a,),
        (cal,),
        player_tracking=_StaticPlayerLookup(),
        player_layer2_key=None,
        player_solve=Layer2SolveState.ERROR,
    )
    assert out_err.player_solve is Layer2SolveState.ERROR
    assert len(loads) == loads_before

    uncached_service = BallTrackingService(
        lambda: ball_cache,
        motion_cache,
        RepeatedFramesCache(tmp_path / "repeated"),
        max_cached_segments=0,
    )
    loads_uncached_before = len(loads)
    uncached_service.events(None, sha, (seg_a,), (cal,), player_solve=Layer2SolveState.IDLE)
    uncached_service.events(None, sha, (seg_a,), (cal,), player_solve=Layer2SolveState.IDLE)
    assert len(loads) == loads_uncached_before + 2


def test_events_use_the_ball_path_already_in_memory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sha = "d" * 64
    ball_cache = BallTrackingCache(tmp_path / "ball_tracking", model="fake-ball")
    segment = PlaySegment(0, 16, CameraView.MAIN)
    calibration = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))
    points = tuple(BallPoint(0.2 + 0.02 * i, 0.5, 0.9) for i in range(17))
    raw = SegmentBall(0, 16, "fake-ball", points, DeviceKind.CPU)
    ball_cache.put(sha, segment, encode_payload(ball_cache.request(sha, segment), raw))
    service = BallTrackingService(
        lambda: ball_cache,
        CameraMotionCache(tmp_path / "camera_motion"),
        RepeatedFramesCache(tmp_path / "repeated"),
    )
    loads: list[PlaySegment] = []
    real_load = ball_cache.load_or_solve_segment

    def spy_load(
        video_sha256: str, segment: PlaySegment, *args: Any, **kwargs: Any
    ) -> SolvedBallSegment | None:
        loads.append(segment)
        return real_load(video_sha256, segment, *args, **kwargs)

    monkeypatch.setattr(ball_cache, "load_or_solve_segment", spy_load)
    service.frames(None, sha, (segment,), (calibration,), 0, 16)
    service.events(None, sha, (segment,), (calibration,), player_solve=Layer2SolveState.IDLE)
    assert loads == [segment]


def test_latest_layer2_masks_key_during_solving_and_error_and_skips_untracked_players(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db, match_id, roster, conv = _setup_api_match(tmp_path)
    seg = PlaySegment(0, 20, CameraView.MAIN)
    cal = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))
    sha = video_sha256(conv)
    motion_cache = CameraMotionCache(tmp_path / "camera_motion")
    player_service = PlayerTrackingService(
        default_player_cache_dir(db),
        motion_cache,
        ball_cache_dir=default_ball_cache_dir(db),
    )

    try:
        tracking_empty, key_empty, solve_empty = player_service.latest_layer2(
            match_id, conv, sha, roster, (seg,), (cal,), (), ()
        )
        assert tracking_empty is None
        assert key_empty is None
        assert solve_empty is Layer2SolveState.IDLE

        a1 = roster.team_a_players[0].id
        anchor = PlayerAnchor(
            frame=0, player_id=a1, kind=AnchorKind.POSITION, image_x=0.5, image_y=0.6
        )

        started = threading.Event()
        release = threading.Event()
        real_solve = annotate_layer2.solve_and_encode

        def gated_solve(cache: Any, inputs: Any, **_kwargs: Any) -> Any:
            started.set()
            assert release.wait(timeout=5.0)
            return real_solve(cache, inputs)

        monkeypatch.setattr(annotate_layer2, "solve_in_child_process", gated_solve)
        tracking_s, key_s, solve_s = player_service.latest_layer2(
            match_id, conv, sha, roster, (seg,), (cal,), (anchor,), ()
        )
        assert started.wait(timeout=5.0)
        assert tracking_s is None
        assert key_s is None
        assert solve_s is Layer2SolveState.SOLVING

        release.set()
        deadline = time.monotonic() + 5.0
        while True:
            tracking_done, key_done, solve_done = player_service.latest_layer2(
                match_id, conv, sha, roster, (seg,), (cal,), (anchor,), ()
            )
            if solve_done is Layer2SolveState.IDLE or time.monotonic() > deadline:
                break
            time.sleep(0.01)
        assert solve_done is Layer2SolveState.IDLE
        assert tracking_done is not None
        assert key_done is not None

        def failing_solve(*_args: Any, **_kwargs: Any) -> Any:
            raise RuntimeError("boom")

        monkeypatch.setattr(annotate_layer2, "solve_in_child_process", failing_solve)
        anchor2 = PlayerAnchor(
            frame=4, player_id=a1, kind=AnchorKind.POSITION, image_x=0.52, image_y=0.62
        )
        player_service.latest_layer2(match_id, conv, sha, roster, (seg,), (cal,), (anchor2,), ())
        deadline = time.monotonic() + 5.0
        while True:
            _tracking_err, key_err, solve_err = player_service.latest_layer2(
                match_id, conv, sha, roster, (seg,), (cal,), (anchor2,), ()
            )
            if solve_err is Layer2SolveState.ERROR or time.monotonic() > deadline:
                break
            time.sleep(0.01)
        assert solve_err is Layer2SolveState.ERROR
        assert key_err is None
    finally:
        player_service.close()


def test_http_get_ball_tracking_events_returns_solving_without_caching_while_player_solve_runs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db, match_id, roster, conv = _setup_api_match(tmp_path)
    _write_numbered_video(conv, 0, 39)
    seg = PlaySegment(0, 30, CameraView.MAIN)
    cal = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))
    sha = video_sha256(conv)
    with RallyLog.open(db) as log:
        log.replace_play_segments(match_id, (seg,))
        log.replace_calibrations(match_id, CameraView.MAIN, (cal,))
        log.set_match_video_sha256(match_id, sha)

    h = fit_landmarks(MAIN.clicks())
    assert h is not None
    bounce_img = h.to_image(CourtPoint(1.0, 10.0))
    assert bounce_img is not None
    script: dict[int, BallPoint | None] = {
        f: BallPoint(
            bounce_img.x,
            max(0.05, min(0.95, bounce_img.y - 0.015 * abs(f - 15))),
            0.9,
        )
        for f in range(31)
    }
    ball_backend = _ScriptedBallBackend(script)
    a1 = roster.team_a_players[0].id

    started = threading.Event()
    release = threading.Event()
    real_solve = annotate_layer2.solve_and_encode

    def gated_solve(cache: Any, inputs: Any, **_kwargs: Any) -> Any:
        started.set()
        assert release.wait(timeout=5.0)
        return real_solve(cache, inputs)

    monkeypatch.setattr(annotate_layer2, "solve_in_child_process", gated_solve)

    static = tmp_path / "static"
    static.mkdir()
    app = create_app(db, static_dir=static, ball_backend_factory=lambda _pref: ball_backend)
    events_url = f"/api/matches/{match_id}/ball-tracking/events"
    track_url = f"/api/matches/{match_id}/player-tracking/track"
    anchors_url = f"/api/matches/{match_id}/player-anchors"

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        assert (
            client.put(
                anchors_url,
                json=[
                    {
                        "frame": 0,
                        "player_id": str(a1),
                        "kind": "position",
                        "image_x": 0.1,
                        "image_y": 0.9,
                    }
                ],
            ).status_code
            == 200
        )
        assert client.post(track_url, json={"task_kind": "ball", "wait": True}).status_code == 200

        first = client.get(events_url)
        assert first.status_code == 200
        assert started.wait(timeout=5.0)
        first_body = first.json()
        assert first_body["player_solve"] == "solving"
        assert any(ev["kind"] == "bounce" for ev in first_body["events"])
        assert list(default_ball_cache_dir(db).glob("ball_events_*.json")) == []

        release.set()
        final = _wait_for_ball_events(client, events_url)
        assert final["player_solve"] == "idle"
        assert final["model"] == DEFAULT_BALL_MODEL_ID
        assert any(ev["kind"] == "bounce" for ev in final["events"])
        assert len(list(default_ball_cache_dir(db).glob("ball_events_*.json"))) == 1


def test_http_ball_events_switch_models_live_without_restart(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db, match_id, _roster, conv = _setup_api_match(tmp_path)
    _write_numbered_video(conv, 0, 39)
    seg = PlaySegment(0, 30, CameraView.MAIN)
    cal = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))
    with RallyLog.open(db) as log:
        log.replace_play_segments(match_id, (seg,))
        log.replace_calibrations(match_id, CameraView.MAIN, (cal,))
        log.set_match_video_sha256(match_id, video_sha256(conv))

    h = fit_landmarks(MAIN.clicks())
    assert h is not None
    bounce_a = h.to_image(CourtPoint(1.0, 10.0))
    bounce_b = h.to_image(CourtPoint(-2.0, -8.0))
    assert bounce_a is not None and bounce_b is not None

    def bounce_script(img: ImagePoint) -> dict[int, BallPoint | None]:
        return {
            f: BallPoint(img.x, max(0.05, min(0.95, img.y - 0.015 * abs(f - 15))), 0.9)
            for f in range(31)
        }

    backends = {
        DEFAULT_BALL_MODEL_ID: _ScriptedBallBackend(bounce_script(bounce_a)),
        TENNIS_MODEL_ID: _ScriptedBallBackend(bounce_script(bounce_b)),
    }
    monkeypatch.setattr(ball, "shared_backend", lambda _pref, model: backends[model])

    static = tmp_path / "static"
    static.mkdir()
    app = create_app(db, static_dir=static)
    events_url = f"/api/matches/{match_id}/ball-tracking/events"
    track_url = f"/api/matches/{match_id}/player-tracking/track"

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        assert client.post(track_url, json={"task_kind": "ball", "wait": True}).status_code == 200
        ev_a = _wait_for_ball_events(client, events_url)
        assert ev_a["model"] == DEFAULT_BALL_MODEL_ID
        bounces_a = [e for e in ev_a["events"] if e["kind"] == "bounce"]
        assert len(bounces_a) == 1
        assert bounces_a[0]["court_y"] == pytest.approx(10.0, abs=0.8)

        assert client.put("/api/ball-model", json={"model": TENNIS_MODEL_ID}).status_code == 200
        ev_b_empty = client.get(events_url)
        assert ev_b_empty.status_code == 200
        assert ev_b_empty.json() == NO_EVENTS

        assert client.post(track_url, json={"task_kind": "ball", "wait": True}).status_code == 200
        ev_b = _wait_for_ball_events(client, events_url)
        assert ev_b["model"] == TENNIS_MODEL_ID
        bounces_b = [e for e in ev_b["events"] if e["kind"] == "bounce"]
        assert len(bounces_b) == 1
        assert bounces_b[0]["court_y"] == pytest.approx(-8.0, abs=0.8)

        calls_a_before = backends[DEFAULT_BALL_MODEL_ID].calls
        assert (
            client.put("/api/ball-model", json={"model": DEFAULT_BALL_MODEL_ID}).status_code == 200
        )
        ev_a_again = _wait_for_ball_events(client, events_url)
        assert ev_a_again["model"] == DEFAULT_BALL_MODEL_ID
        bounces_a_again = [e for e in ev_a_again["events"] if e["kind"] == "bounce"]
        assert len(bounces_a_again) == 1
        assert bounces_a_again[0]["court_y"] == pytest.approx(10.0, abs=0.8)
        assert backends[DEFAULT_BALL_MODEL_ID].calls == calls_a_before


def _mark(frame: int, mark: BallMark | None, state: LabelState = LabelState.VISIBLE) -> BallLabel:
    return BallLabel(frame, state, LabelPoint(0.5, 0.5), LabelSource.CHANGED, None, None, mark)


def _contact(frame: int) -> ContactEvent:
    return ContactEvent(frame, 0.9, ImagePoint(0.5, 0.5), None, 0.0)


def _bounce(frame: int) -> BounceEvent:
    return BounceEvent(frame, 0.9, ImagePoint(0.5, 0.5), CourtPoint(0.0, 0.0))


@pytest.mark.parametrize("events_only", [False, True])
def test_label_clips_score_only_checked_main_view_clips_inside_main_view_segments(
    events_only: bool,
) -> None:
    main = PlaySegment(0, 200, CameraView.MAIN)
    sideline = PlaySegment(300, 400, CameraView.SIDELINE)
    clips = (
        # Checked: an Observed contact matched by 12, an Inferred bounce missed, and a
        # prediction at 40 with no mark, which is a false positive.
        LabelledClip(
            LabelClip(10, 60),
            (
                _mark(10, BallMark.CONTACT),
                _mark(11, None),
                _mark(30, BallMark.BOUNCE, LabelState.OCCLUDED),
            ),
            events_checked=True,
            events_only=events_only,
        ),
        # Checked with no marks: both predictions in it are false positives.
        LabelledClip(LabelClip(100, 120), (), events_checked=True),
        # Unchecked, Sideline View, and outside every Main View segment: all ignored.
        LabelledClip(LabelClip(140, 160), (_mark(150, BallMark.CONTACT),)),
        LabelledClip(
            LabelClip(310, 320, CameraView.SIDELINE),
            (_mark(315, BallMark.CONTACT),),
            events_checked=True,
        ),
        LabelledClip(LabelClip(250, 260), (_mark(255, BallMark.CONTACT),), events_checked=True),
    )
    events = (
        _contact(9),  # just before the first clip: outside it, so never a match
        _contact(12),
        _contact(40),
        _bounce(105),
        _contact(110),
        _contact(150),
        _contact(315),
        _contact(255),
    )

    ev = evaluate_label_clips(
        clips, (main, sideline), events, tracked_frames={29, 30}, tolerance_frames=2
    )
    report = format_evaluation(ev)

    assert ev.unit is EvaluationUnit.LABEL_CLIPS
    assert [unit.where for unit in ev.units] == ["Label Clip 10–60", "Label Clip 100–120"]
    assert "Matches evaluated: 1, Label Clips: 2" in report
    assert "fewer than 10 scored Label Clips" in report
    # One matched contact and a false positive in each checked clip, the empty one included.
    assert (
        "Contacts: recall 100.0% (1/1) [95% CI 100.0% to 100.0%], precision 33.3% (1/3)" in report
    )
    assert "Contacts Observed: recall 100.0% (1/1)" in report
    # The bounce at 105, in the checked clip with no marks, is a false positive.
    assert "Bounces: recall 0.0% (0/1) [95% CI 0.0% to 0.0%], precision 0.0% (0/1)" in report
    assert "Bounces Inferred: recall 0.0% (0/1)" in report
    assert "Label Clip 10–60: Missed bounce (Inferred) at frame 30: rule missed" in report
    assert "Hitter agreement" not in report
    assert "Bounce landing error" not in report


def test_label_clips_merge_only_with_label_clips_and_pass_the_interval_warning() -> None:
    main = PlaySegment(0, 2_000, CameraView.MAIN)
    clips = tuple(
        LabelledClip(
            LabelClip(start, start + 50), (_mark(start + 5, BallMark.CONTACT),), events_checked=True
        )
        for start in range(0, 1_100, 100)
    )
    events = tuple(_contact(start + 6) for start in range(0, 1_100, 100))
    ev = evaluate_label_clips(
        clips, (main,), events, tracked_frames=set(), match_id=MatchId(uuid4())
    )
    rallies = evaluate_match_ball_events((), (main,), (), tracked_frames=set())

    merged = merge_evaluations((ev,), unit=EvaluationUnit.LABEL_CLIPS)
    report = format_evaluation(merged)

    assert len(merged.units) == 11
    assert "Warning" not in report
    assert "Contacts: recall 100.0% (11/11)" in report
    assert "[95% CI" in report
    with pytest.raises(ValueError, match="Rallies"):
        merge_evaluations((ev, rallies), unit=EvaluationUnit.LABEL_CLIPS)


def test_clip_coverage_counts_checked_clips_by_view() -> None:
    clips = (
        LabelledClip(
            LabelClip(0, 9),
            (_mark(1, BallMark.CONTACT), _mark(3, BallMark.BOUNCE), _mark(5, BallMark.CONTACT)),
            events_checked=True,
        ),
        LabelledClip(LabelClip(20, 29), (_mark(21, BallMark.CONTACT),)),
        LabelledClip(
            LabelClip(40, 44, CameraView.SIDELINE),
            (_mark(41, BallMark.BOUNCE),),
            events_checked=True,
        ),
    )

    assert format_clip_coverage(clips) == (
        "Checked Label Clips:\n"
        "  Main View: 1 clips, 10 frames, 2 contacts, 1 bounces\n"
        "  Sideline View: 1 clips, 5 frames, 0 contacts, 1 bounces (not scored yet)"
    )


def test_f1_track_broken_diagnosis_miss_breakdown_and_fp_per_min() -> None:
    # Run 0..10 (evaluable 2..8), gap at 11..12, run 13..25 with track_id switch at 20
    # (13..19 tid=1 -> evaluable 15..17; 20..25 tid=2 -> evaluable 22..23),
    # then continuous run 30..45 tid=3 (evaluable 32..43).
    points: list[TrackedBallPoint | None] = [None] * 60
    for f in range(0, 11):
        points[f] = TrackedBallPoint(0.5, 0.5, 0.9, False, None, track_id=1)
    for f in range(13, 20):
        points[f] = TrackedBallPoint(0.5, 0.5, 0.9, False, None, track_id=1)
    for f in range(20, 26):
        points[f] = TrackedBallPoint(0.5, 0.5, 0.9, False, None, track_id=2)
    for f in range(30, 46):
        points[f] = TrackedBallPoint(0.5, 0.5, 0.9, False, None, track_id=3)
    solved = SolvedBallSegment(0, 59, tuple(points))
    tracked = {f for f, p in enumerate(solved.points) if p is not None}
    evaluable = evaluable_track_frames(solved)

    assert evaluable == set(range(2, 9)) | set(range(15, 18)) | {22, 23} | set(range(32, 44))

    clip = LabelledClip(
        LabelClip(0, 59),
        (
            _mark(10, BallMark.CONTACT),  # tracked at edge of run 0..10 -> track broken
            _mark(20, BallMark.BOUNCE),  # track_id switch at 20 -> track broken
            _mark(36, BallMark.CONTACT),  # inside evaluable 32..43 -> rule missed
            _mark(55, BallMark.BOUNCE),  # untracked (gap > 2 frames) -> untracked
            _mark(40, BallMark.CONTACT),  # matched by prediction at 40
        ),
        events_checked=True,
    )
    events = (_contact(40), _contact(5), _bounce(35))
    ev = evaluate_label_clips(
        (clip,),
        (PlaySegment(0, 59, CameraView.MAIN),),
        events,
        tracked_frames=tracked,
        evaluable_frames=evaluable,
        tolerance_frames=2,
    )
    report = format_evaluation(ev)

    # Contacts: 1/3 recall, 1/2 precision -> F1 = 2/(3+2) = 40.0%
    assert "Contacts: recall 33.3% (1/3) [95% CI 33.3% to 33.3%], precision 50.0% (1/2)" in report
    assert "F1 40.0% [95% CI 40.0% to 40.0%]" in report
    # Bounces: 0/2 recall, 0/1 precision -> F1 = 0.0%
    assert "Bounces: recall 0.0% (0/2)" in report
    assert "F1 0.0% [95% CI 0.0% to 0.0%]" in report
    assert "Missed contact (Observed) at frame 10: track broken" in report
    assert "Missed bounce (Observed) at frame 20: track broken" in report
    assert "Missed contact (Observed) at frame 36: rule missed" in report
    assert "Missed bounce (Observed) at frame 55: untracked" in report
    assert (
        "Miss breakdown: contacts (0 untracked, 1 track broken, 1 rule missed), "
        "bounces (1 untracked, 1 track broken, 0 rule missed)" in report
    )
    # 60 frames at 60 fps = 1/60 min -> 1 FP = 60.00 FP/min.
    assert "False positives per min (at 60 fps, 60 frames): contacts 60.00, bounces 60.00" in report


def test_oracle_solved_segment_bridges_short_occlusions_and_splits_absent() -> None:
    h = fit_landmarks(MAIN.clicks())
    assert h is not None
    cal = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))
    mapping = CourtMapping((PlaySegment(0, 20, CameraView.MAIN),), (cal,))
    p_a = h.to_image(CourtPoint(0.0, 0.0))
    p_b = h.to_image(CourtPoint(4.0, 8.0))
    assert p_a is not None and p_b is not None

    def vis(f: int, x: float, y: float) -> BallLabel:
        return BallLabel(f, LabelState.VISIBLE, LabelPoint(x, y), LabelSource.CHANGED, None, None)

    def occ(f: int) -> BallLabel:
        return BallLabel(f, LabelState.OCCLUDED, None, LabelSource.CHANGED, None, None)

    def absent(f: int) -> BallLabel:
        return BallLabel(f, LabelState.ABSENT, None, LabelSource.CHANGED, None, None)

    clip = LabelledClip(
        LabelClip(10, 17),
        (
            vis(10, p_a.x, p_a.y),
            occ(11),  # 1-frame occlusion -> bridged linearly
            vis(12, p_b.x, p_b.y),
            absent(13),  # absent -> never bridged, increments track_id
            vis(14, p_a.x, p_a.y),
            occ(15),
            occ(16),
            vis(17, p_b.x, p_b.y),
        ),
    )
    solved = oracle_solved_segment(clip, mapping, bridge_occluded_frames=1)
    assert solved.start_frame == 10 and solved.end_frame == 17
    pt10 = solved.point_at(10)
    pt11 = solved.point_at(11)
    pt12 = solved.point_at(12)
    pt14 = solved.point_at(14)
    pt17 = solved.point_at(17)
    assert pt10 is not None and not pt10.interpolated and pt10.track_id == 1
    assert pt10.court_point is not None and math.hypot(pt10.court_point.x, pt10.court_point.y) < 0.1
    assert pt11 is not None and pt11.interpolated and pt11.track_id == 1
    assert pt11.x == pytest.approx(0.5 * (p_a.x + p_b.x))
    assert pt11.y == pytest.approx(0.5 * (p_a.y + p_b.y))
    assert pt12 is not None and not pt12.interpolated and pt12.track_id == 1
    assert solved.point_at(13) is None
    assert pt14 is not None and pt14.track_id == 2
    # 2-frame occlusion > bridge_occluded_frames=1 -> not bridged, new track_id
    assert solved.point_at(15) is None and solved.point_at(16) is None
    assert pt17 is not None and pt17.track_id == 3


def test_f1_bootstrap_ci_spans_strict_interval_across_mixed_clips() -> None:
    import re

    clips: list[LabelledClip] = []
    events: list[ContactEvent] = []
    tracked: set[int] = set()
    # 12 clips: 6 perfect (1/1 R, 1/1 P) and 6 complete misses with 1 FP (0/1 R, 0/1 P) ->
    # pooled F1 = 50.0%, with clip-level bootstrap CI strictly straddling 50.0%.
    for idx in range(12):
        base = idx * 30
        clips.append(
            LabelledClip(
                LabelClip(base, base + 20),
                (_mark(base + 10, BallMark.CONTACT),),
                events_checked=True,
            )
        )
        tracked.update(range(base, base + 21))
        events.append(_contact(base + 10 if idx % 2 == 0 else base + 19))

    ev = evaluate_label_clips(
        tuple(clips),
        (PlaySegment(0, 400, CameraView.MAIN),),
        tuple(events),
        tracked_frames=tracked,
        tolerance_frames=2,
    )
    report = format_evaluation(ev)
    match = re.search(
        r"Contacts: .*?F1 ([0-9.]+)% \[95% CI ([0-9.]+)% to ([0-9.]+)%\]",
        report,
    )
    assert match is not None, report
    point, lo, hi = (float(match.group(i)) for i in (1, 2, 3))
    assert point == pytest.approx(50.0)
    assert lo < point < hi


def test_perspective_drifted_bounces_and_far_court_depth_scaling() -> None:
    # 1. Near -> far bounce: perspective drift vy_persp = -0.004/f makes vy_in < 0 and
    #    prevents any image-y local maximum, yet vy_delta = +0.006 > 0 peaks at frame 10.
    near_to_far = [
        (0.50 + 0.002 * (f - 10), 0.50 - 0.004 * (f - 10) - 0.003 * abs(f - 10)) for f in range(21)
    ]
    cp_far = [CourtPoint(1.0, 12.0) for _ in near_to_far]
    res_nf = detect_ball_events(_solved_segment(0, near_to_far, court_points=cp_far))
    assert [b.frame for b in res_nf.events if isinstance(b, BounceEvent)] == [10]

    # 2. Far -> near bounce: perspective drift vy_persp = +0.004/f makes vy_out > 0 and
    #    prevents any image-y local maximum, yet vy_delta = +0.006 > 0 peaks at frame 10.
    far_to_near = [
        (0.50 - 0.002 * (f - 10), 0.50 + 0.004 * (f - 10) - 0.003 * abs(f - 10)) for f in range(21)
    ]
    cp_near = [CourtPoint(1.0, -12.0) for _ in far_to_near]
    res_fn = detect_ball_events(_solved_segment(0, far_to_near, court_points=cp_near))
    assert [b.frame for b in res_fn.events if isinstance(b, BounceEvent)] == [10]

    # 3. Gentle far-court dink bounce (vy_delta = 0.0028): accepted on far court (+18 ft,
    #    threshold ~0.00215) and rejected on near court (-12 ft, threshold 0.0035).
    gentle = [(0.50 + 0.001 * (f - 10), 0.35 - 0.0014 * abs(f - 10)) for f in range(21)]
    res_gentle_far = detect_ball_events(
        _solved_segment(0, gentle, court_points=[CourtPoint(0.0, 18.0) for _ in gentle])
    )
    assert [b.frame for b in res_gentle_far.events if isinstance(b, BounceEvent)] == [10]
    res_gentle_near = detect_ball_events(
        _solved_segment(0, gentle, court_points=[CourtPoint(0.0, -12.0) for _ in gentle])
    )
    assert [b for b in res_gentle_near.events if isinstance(b, BounceEvent)] == []


def test_smooth_gravity_apex_inside_player_box_emits_no_false_contact() -> None:
    p1 = PlayerId(new_id())
    lookup = _StaticPlayerLookup(players={p1: _player_state(p1, bbox=(0.45, 0.25, 0.55, 0.60))})
    # Pure free-flight gravity parabola straight down the line: vy flips sign smoothly at frame 10,
    # giving angle_deg > 130° inside p1's 2D box, but parabola_rms == 0 <= kink_rms -> 0 contacts!
    coords = [(0.50 + 0.0008 * (f - 10), 0.35 + 0.0012 * (f - 10) ** 2) for f in range(21)]
    res = detect_ball_events(_solved_segment(0, coords), lookup)
    assert [e for e in res.events if isinstance(e, ContactEvent)] == []
    assert [e for e in res.events if isinstance(e, BounceEvent)] == []


def test_bounce_beside_player_feet_emits_bounce_and_suppresses_false_contact() -> None:
    p1 = PlayerId(new_id())
    # Player box [0.46, 0.54] x [0.48, 0.72] (h=0.24, mx~0.036, foot band y >= 0.691).
    lookup = _StaticPlayerLookup(players={p1: _player_state(p1, bbox=(0.46, 0.48, 0.54, 0.72))})
    # Ball bounces at (0.56, 0.71): horizontally outside [0.46, 0.54], within d_rel <= 1.0,
    # at ankle/floor height (0.71 >= 0.691), with pure vertical bounce impulse (vx constant).
    coords = [(0.56 + 0.004 * (f - 10), 0.71 - 0.012 * abs(f - 10)) for f in range(21)]
    courts = [CourtPoint(1.5, -12.0) for _ in coords]
    res = detect_ball_events(_solved_segment(0, coords, court_points=courts), lookup)
    bounces = [e for e in res.events if isinstance(e, BounceEvent)]
    contacts = [e for e in res.events if isinstance(e, ContactEvent)]
    assert [b.frame for b in bounces] == [10]
    assert contacts == []


def test_bounce_rejection_paths_and_paddle_zone_negatives() -> None:
    # 1. Descending slowdown (vy_in=+0.006 -> vy_out=+0.002, ratio 0.33 > 0.20) is NOT a bounce.
    slowdown = [
        (0.50 + 0.001 * f, 0.40 + (0.006 * (f - 10) if f <= 10 else 0.002 * (f - 10)))
        for f in range(21)
    ]
    cp_near = [CourtPoint(0.0, -8.0) for _ in slowdown]
    assert [
        e
        for e in detect_ball_events(_solved_segment(0, slowdown, court_points=cp_near)).events
        if isinstance(e, BounceEvent)
    ] == []

    # 2. Large horizontal kick (vx_delta > BOUNCE_MAX_VX_TO_VY_RATIO * vy_delta) rejects bounce.
    lateral_kick = [
        (
            0.50 + (0.002 * (f - 10) if f <= 10 else -0.018 * (f - 10)),
            0.60 - 0.006 * abs(f - 10),
        )
        for f in range(21)
    ]
    assert [
        e
        for e in detect_ball_events(_solved_segment(0, lateral_kick, court_points=cp_near)).events
        if isinstance(e, BounceEvent)
    ] == []

    # 3. Inverted-V apex (chord check rejects pt.y < chord_y - eps).
    inverted = [(0.50 + 0.005 * f, 0.40 + 0.010 * abs(f - 10)) for f in range(21)]
    assert [
        e
        for e in detect_ball_events(_solved_segment(0, inverted, court_points=cp_near)).events
        if isinstance(e, BounceEvent)
    ] == []

    # 4. Paddle-zone negatives: symmetric near-court V (-vy_out == vy_in > 0.85 * vy_in) fails
    #    pure-floor-bounce restitution, so in-x-range and above-foot-band both stay Contacts.
    p1 = PlayerId(new_id())
    lookup = _StaticPlayerLookup(players={p1: _player_state(p1, bbox=(0.46, 0.48, 0.54, 0.72))})
    in_x_coords = [(0.50 + 0.003 * (f - 10), 0.71 - 0.012 * abs(f - 10)) for f in range(21)]
    res_in_x = detect_ball_events(_solved_segment(0, in_x_coords, court_points=cp_near), lookup)
    assert [e for e in res_in_x.events if isinstance(e, BounceEvent)] == []
    assert [e.frame for e in res_in_x.events if isinstance(e, ContactEvent)] == [10]

    above_foot_coords = [(0.56 + 0.003 * (f - 10), 0.60 - 0.012 * abs(f - 10)) for f in range(21)]
    res_above = detect_ball_events(
        _solved_segment(0, above_foot_coords, court_points=cp_near), lookup
    )
    assert [e for e in res_above.events if isinstance(e, BounceEvent)] == []
    assert [e.frame for e in res_above.events if isinstance(e, ContactEvent)] == [10]

    # 5. Tied vertical-turn peak where one tied frame lies inside a player's paddle zone.
    #    Flat bottom at frames 10 and 11 gives equal vy_delta at 10 and 11; frame 11 enters p1.
    tied_coords = []
    for f in range(22):
        if f <= 10:
            x, y = 0.42 + 0.005 * (f - 10), 0.60 + 0.012 * (f - 10)
        elif f == 11:
            x, y = 0.47, 0.60
        else:
            x, y = 0.47 + 0.005 * (f - 11), 0.60 - 0.012 * (f - 11)
        tied_coords.append((x, y))
    tied_cp = [CourtPoint(0.0, -8.0) for _ in tied_coords]
    res_tied = detect_ball_events(_solved_segment(0, tied_coords, court_points=tied_cp), lookup)
    assert [e for e in res_tied.events if isinstance(e, BounceEvent)] == []


def test_pure_floor_bounce_overrides_2d_player_overlap_and_far_court_contacts_scale() -> None:
    p1 = PlayerId(new_id())
    lookup = _StaticPlayerLookup(players={p1: _player_state(p1, bbox=(0.45, 0.20, 0.55, 0.50))})

    # 1. Near-court ground bounce projecting onto a player's 2D box (vy_in=+0.012 -> vy_out=-0.004,
    #    vx constant, court y=-6): emits 1 Bounce and suppresses duplicate Contact.
    near_bounce = [
        (0.50 + 0.002 * (f - 10), 0.38 + (0.012 * (f - 10) if f <= 10 else -0.004 * (f - 10)))
        for f in range(21)
    ]
    res_nb = detect_ball_events(
        _solved_segment(0, near_bounce, court_points=[CourtPoint(0.0, -6.0) for _ in near_bounce]),
        lookup,
    )
    assert [e.frame for e in res_nb.events if isinstance(e, BounceEvent)] == [10]
    assert [e for e in res_nb.events if isinstance(e, ContactEvent)] == []

    # 2. Far-court ground bounce projecting behind a foreground player's 2D box (vy=+0.003->-0.0045,
    #    court y=+10): emits 1 Bounce and 0 Contacts.
    far_bounce = [
        (0.50 + 0.001 * (f - 10), 0.26 + (0.003 * (f - 10) if f <= 10 else -0.0045 * (f - 10)))
        for f in range(21)
    ]
    res_fb = detect_ball_events(
        _solved_segment(0, far_bounce, court_points=[CourtPoint(1.0, 10.0) for _ in far_bounce]),
        lookup,
    )
    assert [e.frame for e in res_fb.events if isinstance(e, BounceEvent)] == [10]
    assert [e for e in res_fb.events if isinstance(e, ContactEvent)] == []

    # 3. High far-court baseline contact (court y=+36, vy=+0.0020 -> -0.0015, below unscaled
    #    MIN_MOTION_SPEED=0.0025): depth scaling detects Contact and court y > 24 prevents Bounce.
    far_contact = [
        (
            0.50 + (0.0010 * (f - 10) if f <= 10 else -0.0005 * (f - 10)),
            0.22 + (0.0020 * (f - 10) if f <= 10 else -0.0015 * (f - 10)),
        )
        for f in range(21)
    ]
    res_fc = detect_ball_events(
        _solved_segment(0, far_contact, court_points=[CourtPoint(-3.0, 36.0) for _ in far_contact]),
        lookup,
    )
    assert [e.frame for e in res_fc.events if isinstance(e, ContactEvent)] == [10]
    assert [e for e in res_fc.events if isinstance(e, BounceEvent)] == []

    # 4. Near-court drive with sub-frame impact at t0=+0.5 and upward impulse (vy_delta > 0) is
    #    never rejected by the gravity-only parabola filter.
    drive = [
        (
            0.50 + (0.002 * (f - 10.5) if f <= 10 else 0.015 * (f - 10.5)),
            0.40 + (0.015 * (f - 10.5) if f <= 10 else -0.035 * (f - 10.5)),
        )
        for f in range(21)
    ]
    res_drive = detect_ball_events(
        _solved_segment(0, drive, court_points=[CourtPoint(2.0, -14.0) for _ in drive]),
        lookup,
    )
    assert [e.frame for e in res_drive.events if isinstance(e, ContactEvent)] in ([10], [11])
    assert [e for e in res_drive.events if isinstance(e, BounceEvent)] == []

    # 5. Smooth downward gravity acceleration (vy=+0.001 -> +0.004, no lateral kick) inside a
    #    player box emits 0 false Contacts.
    grav_fall = [
        (0.50 + 0.001 * (f - 10), 0.25 + 0.0025 * (f - 10) + 0.0004 * (f - 10) ** 2)
        for f in range(21)
    ]
    res_grav = detect_ball_events(_solved_segment(0, grav_fall), lookup)
    assert [e for e in res_grav.events if isinstance(e, ContactEvent)] == []
    assert [e for e in res_grav.events if isinstance(e, BounceEvent)] == []


def test_gap_bridged_contact_recovers_occluded_and_track_id_split_hits() -> None:
    p1 = PlayerId(new_id())
    lookup = _StaticPlayerLookup(players={p1: _player_state(p1, bbox=(0.45, 0.35, 0.55, 0.65))})

    # 1. 6-frame body occlusion across a sharp paddle contact at frame 12 (9..14 missing).
    coords: list[tuple[float, float] | None] = []
    tids: list[int] = []
    for f in range(25):
        if 9 <= f <= 14:
            coords.append(None)
            tids.append(1)
        elif f < 9:
            coords.append((0.50 + 0.012 * (f - 12), 0.50 + 0.004 * (f - 12)))
            tids.append(1)
        else:
            coords.append((0.50 - 0.015 * (f - 12), 0.50 - 0.008 * (f - 12)))
            tids.append(2)
    res_occ = detect_ball_events(_solved_segment(0, coords, track_ids=tids), lookup)
    contacts_occ = [e for e in res_occ.events if isinstance(e, ContactEvent)]
    assert [c.frame for c in contacts_occ] == [12]
    assert contacts_occ[0].hitter_id == p1
    assert [e for e in res_occ.events if isinstance(e, BounceEvent)] == []

    # 2. A 1-frame stray fragment sitting inside the occlusion gap does not block pairing.
    coords_frag = list(coords)
    tids_frag = list(tids)
    coords_frag[11] = (0.20, 0.20)
    tids_frag[11] = 99
    res_frag = detect_ball_events(_solved_segment(0, coords_frag, track_ids=tids_frag), lookup)
    assert [e.frame for e in res_frag.events if isinstance(e, ContactEvent)] == [12]

    # 3. Zero-gap track_id split at frame 10/11 (and 1-frame-past-kink split at 11/12).
    split_coords: list[tuple[float, float] | None] = [
        (0.50 + 0.010 * (f - 10), 0.50 + 0.003 * (f - 10))
        if f <= 10
        else (0.50 - 0.014 * (f - 10), 0.50 - 0.006 * (f - 10))
        for f in range(21)
    ]
    split_tids = [1 if f <= 10 else 2 for f in range(21)]
    res_split = detect_ball_events(_solved_segment(0, split_coords, track_ids=split_tids), lookup)
    assert [e.frame for e in res_split.events if isinstance(e, ContactEvent)] == [10]

    past_coords: list[tuple[float, float] | None] = [
        None if f < 8 else split_coords[f] for f in range(21)
    ]
    past_tids = [1 if f <= 11 else 2 for f in range(21)]
    res_past = detect_ball_events(_solved_segment(0, past_coords, track_ids=past_tids), lookup)
    assert [e.frame for e in res_past.events if isinstance(e, ContactEvent)] == [11]

    # 4. describe_frame_kinematics reports gap intersection metrics on untracked gap frames.
    snap = ball_events.describe_frame_kinematics(
        (_solved_segment(0, coords, track_ids=tids),), 12, lookup
    )
    assert "gap=6" in snap
    assert "t*=12.0" in snap


def test_gap_bridged_bounce_recovers_occluded_and_track_id_split_bounces() -> None:
    # 1. 5-frame occlusion across a perspective-drifted ground bounce at frame 10 (8..12 missing).
    coords: list[tuple[float, float] | None] = []
    courts: list[CourtPoint | None] = []
    tids: list[int] = []
    for f in range(23):
        if 8 <= f <= 12:
            coords.append(None)
            courts.append(None)
            tids.append(1)
        else:
            x = 0.50 + 0.002 * (f - 10)
            y = 0.52 - 0.003 * (f - 10) - 0.005 * abs(f - 10)
            coords.append((x, y))
            courts.append(CourtPoint(1.0 + 0.1 * (f - 10), 8.0 + 0.3 * (f - 10)))
            tids.append(1 if f < 8 else 2)

    res_occ = detect_ball_events(
        _solved_segment(0, coords, court_points=courts, track_ids=tids),
    )
    bounces = [e for e in res_occ.events if isinstance(e, BounceEvent)]
    assert [b.frame for b in bounces] == [10]
    assert bounces[0].court_point.x == pytest.approx(1.0, abs=0.05)
    assert bounces[0].court_point.y == pytest.approx(8.0, abs=0.05)

    # 2. Zero-gap track_id split right at a pure floor bounce overlapping a player's 2D box:
    #    emits Bounce at frame 10 and suppresses duplicate Contact.
    p1 = PlayerId(new_id())
    lookup = _StaticPlayerLookup(players={p1: _player_state(p1, bbox=(0.45, 0.25, 0.55, 0.55))})
    split_coords: list[tuple[float, float] | None] = [
        (0.50 + 0.002 * (f - 10), 0.42 + (0.012 * (f - 10) if f <= 10 else -0.005 * (f - 10)))
        for f in range(21)
    ]
    split_courts: list[CourtPoint | None] = [CourtPoint(0.0, -6.0) for _ in split_coords]
    split_tids = [1 if f <= 10 else 2 for f in range(21)]
    res_split = detect_ball_events(
        _solved_segment(0, split_coords, court_points=split_courts, track_ids=split_tids),
        lookup,
    )
    assert [e.frame for e in res_split.events if isinstance(e, BounceEvent)] == [10]
    assert [e for e in res_split.events if isinstance(e, ContactEvent)] == []


def test_gap_bridged_vetoes_gravity_arcs_misses_decoys_no_player_and_long_gaps() -> None:
    p1 = PlayerId(new_id())
    lookup = _StaticPlayerLookup(players={p1: _player_state(p1, bbox=(0.44, 0.20, 0.56, 0.60))})

    # 1. Occluded smooth gravity parabola passing behind a player's 2D box (7..13 missing):
    #    tangent lines intersect at t*=10 with >90 deg turn, yet parabola_rms == 0 -> 0 events!
    grav_coords: list[tuple[float, float] | None] = [
        None if 7 <= f <= 13 else (0.50 + 0.004 * (f - 10), 0.30 + 0.0005 * (f - 10) ** 2)
        for f in range(21)
    ]
    grav_tids = [1 if f < 7 else 2 for f in range(21)]
    res_grav = detect_ball_events(_solved_segment(0, grav_coords, track_ids=grav_tids), lookup)
    assert [e for e in res_grav.events if isinstance(e, (ContactEvent, BounceEvent))] == []

    # 2. Straight un-deflected flight across a gap inside a player box -> 0 events.
    straight: list[tuple[float, float] | None] = [
        None if 8 <= f <= 12 else (0.40 + 0.010 * f, 0.40) for f in range(21)
    ]
    res_straight = detect_ball_events(
        _solved_segment(0, straight, track_ids=[1 if f < 8 else 2 for f in range(21)]),
        lookup,
    )
    assert [e for e in res_straight.events if isinstance(e, (ContactEvent, BounceEvent))] == []

    # 3. Unrelated tracks whose extrapolated rays miss each other spatially -> 0 events.
    miss_coords: list[tuple[float, float] | None] = [
        None
        if 8 <= f <= 12
        else ((0.45 + 0.008 * (f - 10), 0.30) if f < 8 else (0.55 - 0.008 * (f - 10), 0.52))
        for f in range(21)
    ]
    res_miss = detect_ball_events(
        _solved_segment(0, miss_coords, track_ids=[1 if f < 8 else 2 for f in range(21)]),
        lookup,
    )
    assert [e for e in res_miss.events if isinstance(e, (ContactEvent, BounceEvent))] == []
    miss_solved = _solved_segment(0, miss_coords, track_ids=[1 if f < 8 else 2 for f in range(21)])
    assert (
        ball_events.describe_frame_kinematics((miss_solved,), 10, lookup)
        == "gap=5 (7..13) no-intersection"
    )
    edge = ball_events.describe_frame_kinematics((miss_solved,), 7, lookup)
    assert edge.startswith("edge-of-run ")
    assert edge.endswith(" | gap=5 (7..13) no-intersection")

    # 4. Sharp contact across a gap with NO nearby player -> 0 contacts.
    turn_coords: list[tuple[float, float] | None] = [
        None
        if 8 <= f <= 12
        else (
            (0.20 + 0.010 * (f - 10), 0.40)
            if f < 8
            else (0.20 - 0.012 * (f - 10), 0.40 - 0.006 * (f - 10))
        )
        for f in range(21)
    ]
    res_no_player = detect_ball_events(
        _solved_segment(0, turn_coords, track_ids=[1 if f < 8 else 2 for f in range(21)]),
        lookup,
    )
    assert [e for e in res_no_player.events if isinstance(e, ContactEvent)] == []

    # 5. Collinear jump into a stationary decoy blip (s_out == 0) inside a player box -> 0 contacts.
    decoy_coords: list[tuple[float, float] | None] = [
        None if 8 <= f <= 10 else ((0.50 + 0.012 * (f - 9), 0.40) if f < 8 else (0.50, 0.40))
        for f in range(18)
    ]
    res_decoy = detect_ball_events(
        _solved_segment(0, decoy_coords, track_ids=[1 if f < 8 else 2 for f in range(18)]),
        lookup,
    )
    assert [e for e in res_decoy.events if isinstance(e, ContactEvent)] == []


@pytest.mark.parametrize(
    ("missing", "contacts"),
    [(ball_events.GAP_EVENT_MAX_FRAMES, 1), (ball_events.GAP_EVENT_MAX_FRAMES + 1, 0)],
)
def test_gap_bridged_contact_stops_right_after_the_longest_gap(missing: int, contacts: int) -> None:
    p1 = PlayerId(new_id())
    lookup = _StaticPlayerLookup(players={p1: _player_state(p1, bbox=(0.44, 0.20, 0.56, 0.60))})
    hit = 8 + missing // 2
    coords = [
        None
        if 8 <= f < 8 + missing
        else (0.50 + 0.010 * (f - hit), 0.40)
        if f < 8
        else (0.50 - 0.010 * (f - hit), 0.40 - 0.008 * (f - hit))
        for f in range(20 + missing)
    ]
    solved = _solved_segment(0, coords, track_ids=[1 if f < 8 else 2 for f in range(len(coords))])

    found = [e for e in detect_ball_events(solved, lookup).events if isinstance(e, ContactEvent)]

    assert [e.frame for e in found] == [hit] * contacts


def _swap_score_tiers(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(ball_events, "_SCORE_TIER_CONTINUOUS", 0.0)
    monkeypatch.setattr(ball_events, "_SCORE_TIER_GAP", 1.0)


def test_a_contact_seen_in_a_run_outranks_one_inferred_across_a_gap(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    p1 = PlayerId(new_id())
    lookup = _StaticPlayerLookup(players={p1: _player_state(p1, bbox=(0.44, 0.20, 0.56, 0.60))})
    coords: list[tuple[float, float] | None] = [
        (0.50 + 0.010 * (f - 10), 0.45)
        if f <= 10
        else (0.50 - 0.012 * (f - 10), 0.45 - 0.006 * (f - 10))
        if f <= 12
        else None
        if f <= 15
        else (0.50 - 0.012 * (f - 10), 0.45 + 0.006 * (f - 14))
        for f in range(26)
    ]
    solved = _solved_segment(0, coords, track_ids=[1 if f <= 15 else 2 for f in range(26)])

    def contact() -> ContactEvent:
        (event,) = (
            e for e in detect_ball_events(solved, lookup).events if isinstance(e, ContactEvent)
        )
        return event

    seen = contact()
    assert (seen.frame, seen.image_point) == (10, ImagePoint(0.50, 0.45))

    _swap_score_tiers(monkeypatch)
    inferred_contact = contact()
    assert inferred_contact.image_point != seen.image_point
    assert inferred_contact.confidence < seen.confidence


def test_a_bounce_seen_in_a_run_outranks_a_stronger_one_inferred_across_a_gap(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    coords: list[tuple[float, float] | None] = [
        (0.50, 0.50 + 0.004 * (f - 10))
        if f <= 10
        else (0.50, 0.50 - 0.003 * (f - 10))
        if f <= 12
        else None
        if f <= 14
        else (0.50, 0.491 - 0.018 * (f - 13))
        for f in range(24)
    ]
    solved = _solved_segment(
        0,
        coords,
        court_points=[CourtPoint(0.0, -6.0) for _ in coords],
        track_ids=[1 if f <= 14 else 2 for f in range(24)],
    )

    def bounce() -> BounceEvent:
        (event,) = (e for e in detect_ball_events(solved).events if isinstance(e, BounceEvent))
        return event

    seen = bounce()
    assert (seen.frame, seen.image_point) == (10, ImagePoint(0.50, 0.50))

    _swap_score_tiers(monkeypatch)
    assert bounce().image_point != seen.image_point


def test_miss_diagnostics_describe_rule_missed_and_track_broken_marks_only() -> None:
    coords = [
        None
        if 9 <= f <= 14
        else (0.50 + 0.012 * (f - 12), 0.50 + 0.004 * (f - 12))
        if f < 9
        else (0.50 - 0.015 * (f - 12), 0.50 - 0.008 * (f - 12))
        for f in range(25)
    ]
    solved = _solved_segment(0, coords, track_ids=[1 if f < 9 else 2 for f in range(25)])
    clip = LabelledClip(
        LabelClip(0, 24),
        (
            _mark(4, BallMark.CONTACT),  # inside run 0..8 -> rule missed
            _mark(10, BallMark.CONTACT),  # 2 frames after the run ends -> track broken
            _mark(12, BallMark.BOUNCE),  # mid-gap -> untracked
        ),
        events_checked=True,
    )
    ev = evaluate_label_clips(
        (clip,),
        (PlaySegment(0, 24, CameraView.MAIN),),
        (),
        tracked_frames={f for f, p in enumerate(solved.points) if p is not None},
        evaluable_frames=evaluable_track_frames(solved),
        tolerance_frames=2,
    )

    lines = format_miss_diagnostics(ev, (solved,)).splitlines()

    assert len(lines) == 2
    assert lines[0].startswith("  [MISS contact observed] Label Clip 0–24 f=4: vy=")
    assert lines[1].startswith(
        "  [MISS contact observed] (track broken) Label Clip 0–24 f=10: gap=6 (8..15) t*=12.0"
    )


def _padded(
    coords: Sequence[tuple[float, float] | None], rate: int
) -> tuple[list[tuple[float, float] | None], frozenset[int]]:
    """`coords` at `rate` pictures a second shown at 60 fps, and the frames that repeat one."""
    shown = [f * rate // 60 for f in range(len(coords) * 60 // rate)]
    repeats = frozenset(f for f in range(1, len(shown)) if shown[f] == shown[f - 1])
    return [coords[picture] for picture in shown], repeats


@pytest.mark.parametrize("rate", [50, 25])
def test_repeated_frames_make_no_events_in_a_smooth_flight(rate: int) -> None:
    lookup = _StaticPlayerLookup(
        players={(p := PlayerId(new_id())): _player_state(p, bbox=(0.1, 0.1, 0.9, 0.9))}
    )
    step = 0.012 * 60 / rate
    coords, repeats = _padded([(0.15 + step * i, 0.40) for i in range(rate // 2)], rate)
    solved = _solved_segment(0, coords)

    assert detect_ball_events(solved, lookup).events != ()
    assert detect_ball_events(solved, lookup, repeats).events == ()


@pytest.mark.parametrize("rate", [50, 25])
def test_contact_is_found_at_its_own_frame_in_padded_footage(rate: int) -> None:
    p1 = PlayerId(new_id())
    lookup = _StaticPlayerLookup(players={p1: _player_state(p1, bbox=(0.46, 0.45, 0.54, 0.68))})
    step = 0.015 * 60 / rate
    coords, repeats = _padded(
        [(0.50 - step * abs(i - 10), 0.55 - 0.002 * (i - 10)) for i in range(21)], rate
    )
    solved = _solved_segment(0, coords)

    (contact,) = detect_ball_events(solved, lookup, repeats).events

    assert isinstance(contact, ContactEvent)
    assert contact.frame not in repeats
    assert contact.frame * rate // 60 == 10
    assert contact.hitter_id == p1


def test_repeated_frames_do_not_change_measured_speed() -> None:
    coords, repeats = _padded([(0.40, 0.10 + 0.012 * i) for i in range(50)], 50)
    solved = _solved_segment(0, coords)

    snapshot = ball_events.describe_frame_kinematics((solved,), 23, None, repeats)
    repeated = next(f for f in sorted(repeats) if f > 20)

    # 0.012 a picture is 0.010 a frame at 60 fps.
    assert "vy=+0.0100->+0.0100" in snapshot
    assert ball_events.describe_frame_kinematics(
        (solved,), repeated, None, repeats
    ) == ball_events.describe_frame_kinematics((solved,), repeated - 1, None, repeats)
    assert repeated in evaluable_track_frames(solved, repeats)


def test_events_key_changes_only_for_footage_with_repeated_frames() -> None:
    seg = PlaySegment(0, 60, CameraView.MAIN)
    key = ball_events_cache_key(seg, "ball", "player")

    assert ball_events_cache_key(seg, "ball", "player", repeated_frames=frozenset()) == key
    padded = ball_events_cache_key(seg, "ball", "player", repeated_frames=frozenset({12, 6}))
    assert padded != key
    assert padded == ball_events_cache_key(seg, "ball", "player", repeated_frames=[6, 12])


def test_ball_tracking_service_skips_the_footages_repeated_frames(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sha = "d" * 64
    ball_cache = BallTrackingCache(tmp_path / "ball_tracking", model="fake-ball")
    seg = PlaySegment(0, 47, CameraView.MAIN)
    cal = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))
    coords, repeats = _padded([(0.15 + 0.0288 * i, 0.40) for i in range(20)], 25)
    points = tuple(BallPoint(*xy, 0.9) for xy in coords if xy is not None)
    raw = SegmentBall(seg.start_frame, seg.end_frame, "fake-ball", points, DeviceKind.CPU)
    ball_cache.put(sha, seg, encode_payload(ball_cache.request(sha, seg), raw))
    lookup = _StaticPlayerLookup(
        players={(p := PlayerId(new_id())): _player_state(p, bbox=(0.1, 0.1, 0.9, 0.9))}
    )
    known: frozenset[int] = frozenset()
    monkeypatch.setattr(
        RepeatedFramesCache,
        "in_segments",
        lambda _self, _video, _sha, segs: dict.fromkeys(segs, known),
    )
    service = BallTrackingService(
        lambda: ball_cache,
        CameraMotionCache(tmp_path / "camera_motion"),
        RepeatedFramesCache(tmp_path / "repeated"),
    )

    def contacts(player_solve: Layer2SolveState) -> int:
        out = service.events(
            None,
            sha,
            (seg,),
            (cal,),
            player_tracking=lookup,
            player_layer2_key="players",
            player_solve=player_solve,
        )
        return sum(event.kind == "contact" for event in out.events)

    for player_solve in (Layer2SolveState.IDLE, Layer2SolveState.SOLVING):
        known = frozenset()
        assert contacts(player_solve) > 0
        known = repeats
        assert contacts(player_solve) == 0


def test_events_during_a_player_solve_are_found_once_per_tracking_and_never_saved(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sha = "d" * 64
    ball_cache = BallTrackingCache(tmp_path / "ball_tracking", model="fake-ball")
    seg = PlaySegment(0, 16, CameraView.MAIN)
    cal = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))
    points = tuple(BallPoint(0.2 + 0.02 * i, 0.5, 0.9) for i in range(17))
    raw = SegmentBall(seg.start_frame, seg.end_frame, "fake-ball", points, DeviceKind.CPU)
    ball_cache.put(sha, seg, encode_payload(ball_cache.request(sha, seg), raw))
    service = BallTrackingService(
        lambda: ball_cache,
        CameraMotionCache(tmp_path / "camera_motion"),
        RepeatedFramesCache(tmp_path / "repeated"),
    )
    used: list[object] = []

    def spy(solved: SolvedBallSegment, tracking: Any, repeats: Any) -> SolvedBallEvents:
        used.append(tracking)
        return detect_ball_events(solved, tracking, repeats)

    monkeypatch.setattr("pb_tokei.annotate.ball.detect_ball_events", spy)

    def poll(tracking: _StaticPlayerLookup | None) -> None:
        service.events(
            None,
            sha,
            (seg,),
            (cal,),
            player_tracking=tracking,
            player_layer2_key="players",
            player_solve=Layer2SolveState.SOLVING,
        )

    older, newer = _StaticPlayerLookup(), _StaticPlayerLookup()
    for tracking in (None, None, older, older, newer, newer):
        poll(tracking)
    assert used == [None, older, newer]
    assert not list(ball_cache.cache_dir.glob("ball_events_*"))


def test_contact_in_a_gap_reads_the_same_speed_in_padded_footage() -> None:
    p1 = PlayerId(new_id())
    lookup = _StaticPlayerLookup(players={p1: _player_state(p1, bbox=(0.44, 0.20, 0.56, 0.60))})

    def flight(rate: int, hit: int) -> list[tuple[float, float] | None]:
        """A ball hit at picture `hit`, hidden from two pictures before it to one after."""
        step = 60 / rate
        return [
            None
            if -2 <= i - hit <= 1
            else (0.50 - 0.010 * step * abs(i - hit), 0.40 - 0.008 * step * max(0, i - hit))
            for i in range(2 * hit)
        ]

    def gap_at(solved: SolvedBallSegment, frame: int, repeats: frozenset[int]) -> str:
        return ball_events.describe_frame_kinematics((solved,), frame, lookup, repeats)

    coords, repeats = _padded(flight(50, 10), 50)
    padded = _solved_segment(0, coords, track_ids=[1 if f < 12 else 2 for f in range(len(coords))])
    assert any(coords[f] is None for f in repeats)
    plain_coords = flight(60, 12)
    plain = _solved_segment(
        0, plain_coords, track_ids=[1 if f < 12 else 2 for f in range(len(plain_coords))]
    )

    (contact,) = detect_ball_events(padded, lookup, repeats).events

    assert isinstance(contact, ContactEvent)
    assert contact.frame == 12
    speeds = "vy=+0.0000->-0.0080 vy_d=+0.0080 vx_d=0.0200"
    assert speeds in gap_at(plain, 12, frozenset())
    assert speeds in gap_at(padded, 13, repeats)


@pytest.mark.parametrize(
    ("vy_in", "vy_out", "kind"),
    [
        (0.012, -0.008, ContactEvent),
        (0.012, -0.0115, ContactEvent),
        (0.0078125, -0.0078125, BounceEvent),
        (0.008, -0.0085, BounceEvent),
        (0.004, -0.010, BounceEvent),
    ],
)
def test_a_ball_that_rises_slower_than_it_fell_before_the_far_court_is_a_volley(
    vy_in: float, vy_out: float, kind: type[ContactEvent | BounceEvent]
) -> None:
    """A near player at the kitchen line overlaps the far court in the image, so a volley and a
    bounce behind the player project to the same court point."""
    p1 = PlayerId(new_id())
    lookup = _StaticPlayerLookup(players={p1: _player_state(p1, bbox=(0.46, 0.36, 0.54, 0.61))})
    coords = [
        (0.50 + 0.001 * (f - 10), 0.43 + (vy_in if f <= 10 else vy_out) * (f - 10))
        for f in range(21)
    ]
    solved = _solved_segment(0, coords, court_points=[CourtPoint(1.0, 8.0)] * len(coords))

    (event,) = detect_ball_events(solved, lookup).events

    assert isinstance(event, kind)
    assert event.frame == 10
