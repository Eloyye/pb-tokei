"""Offline tests for Player Tracking geometry, filtering, identity propagation, Settled,
two-layer caching, device selection, HTTP API, and `pb-tokei track` CLI."""

from __future__ import annotations

import multiprocessing
import os
import shutil
import threading
import time
from collections.abc import Generator, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
from typing import Any
from urllib.parse import quote
from uuid import uuid4

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient
from test_calibration import MAIN, SIDELINE

from pb_tokei import main, player_tracking
from pb_tokei.annotate import players
from pb_tokei.annotate.app import create_app
from pb_tokei.annotate.layer2 import solve_and_encode, solve_in_child_process
from pb_tokei.calibration import CourtMapping, Homography, Lens, fit_landmarks
from pb_tokei.camera_motion import CalibrationSpan, CameraMotion, CameraMotionCache, SpanMotion
from pb_tokei.convert import video_sha256
from pb_tokei.player_tracking import (
    METHOD_VERSION,
    Layer2Inputs,
    MatchPlayerTracking,
    PlayerTrackingCache,
    default_player_cache_dir,
    layer2_cache_key,
    positions_at,
    solve_match_tracking,
)
from pb_tokei.player_vision import (
    APPEARANCE_DIM,
    DeviceKind,
    PlayerTrackingCancelledError,
    PlayerTrackingError,
    RawDetection,
    extract_appearance_embedding,
    raise_if_cancelled,
    select_device,
)
from pb_tokei.rally_log import (
    UNKNOWN,
    AnchorKind,
    Calibration,
    CameraView,
    Certainty,
    CourtPoint,
    Handedness,
    MatchId,
    MatchRoster,
    Player,
    PlayerAnchor,
    PlayerId,
    PlaySegment,
    RallyLog,
    SourceVideo,
    Team,
    TeamEnd,
    TeamId,
    Tour,
    Tournament,
    TournamentId,
    Zone,
    inferred,
    new_id,
    observed,
)
from pb_tokei.vision_tasks.platform import ComputeBackend
from pb_tokei.vision_tasks.player_layer1 import SegmentDetections
from pb_tokei.vision_tasks.request import VisionTaskRequest, sample_frames_for_segment

LOCAL = "http://127.0.0.1"


def _make_roster() -> tuple[Tournament, Team, Team, MatchRoster]:
    tournament = Tournament(TournamentId(new_id()), "Test Open", Tour.PPA, "ppa-2026")
    p_a1 = Player(PlayerId(new_id()), "Alice One", Handedness.RIGHT)
    p_a2 = Player(PlayerId(new_id()), "Bob Two", Handedness.RIGHT)
    p_b1 = Player(PlayerId(new_id()), "Cara Three", Handedness.LEFT)
    p_b2 = Player(PlayerId(new_id()), "Dan Four", Handedness.RIGHT)
    team_a = Team(TeamId(new_id()), (p_a1.id, p_a2.id))
    team_b = Team(TeamId(new_id()), (p_b1.id, p_b2.id))
    roster = MatchRoster(
        match_id=MatchId(new_id()),
        team_a_id=team_a.id,
        team_b_id=team_b.id,
        team_a_players=(p_a1, p_a2),
        team_b_players=(p_b1, p_b2),
    )
    return tournament, team_a, team_b, roster


def _unit_emb(index: int) -> np.ndarray:
    """Orthogonal unit vector in APPEARANCE_DIM so distinct kits have distance 1.0."""
    vec = np.zeros(APPEARANCE_DIM, dtype=np.float32)
    vec[index % APPEARANCE_DIM] = 1.0
    return vec


def _det_at_court(
    homography: Homography,
    x_ft: float,
    y_ft: float,
    *,
    emb: np.ndarray | None = None,
    box_w: float = 0.06,
    box_h: float = 0.20,
    ankles_visible: bool = True,
    force_bottom_y: float | None = None,
    score: float = 0.92,
) -> RawDetection:
    img = homography.to_image(CourtPoint(x_ft, y_ft))
    assert img is not None, f"Point ({x_ft}, {y_ft}) behind camera"
    fx, fy = img.x, img.y
    y2 = force_bottom_y if force_bottom_y is not None else min(1.0, fy + 0.005)
    y1 = max(0.0, y2 - box_h)
    x1 = max(0.0, fx - box_w * 0.5)
    x2 = min(1.0, fx + box_w * 0.5)
    if ankles_visible:
        la = (max(0.0, fx - 0.008), fy, 0.90)
        ra = (min(1.0, fx + 0.008), fy, 0.88)
    else:
        la = (fx, fy, 0.05)
        ra = (fx, fy, 0.04)
    return RawDetection(
        x1=x1,
        y1=y1,
        x2=x2,
        y2=y2,
        score=score,
        left_ankle=la,
        right_ankle=ra,
        appearance=emb if emb is not None else np.zeros(APPEARANCE_DIM, dtype=np.float32),
    )


def _write_dummy_video(path: Path, n_frames: int = 30, w: int = 160, h: int = 90) -> None:
    writer = cv2.VideoWriter(str(path), cv2.VideoWriter.fourcc(*"mp4v"), 60.0, (w, h))
    assert writer.isOpened()
    try:
        for i in range(n_frames):
            frame = np.full((h, w, 3), (40 + i % 20, 90, 140), dtype=np.uint8)
            writer.write(frame)
    finally:
        writer.release()


class _FakeVisionBackend:
    """Fast deterministic VisionBackend for offline CI tests."""

    def __init__(
        self,
        detections_per_call: Sequence[tuple[RawDetection, ...]] | None = None,
        *,
        device: DeviceKind = DeviceKind.CPU,
        detector_model: str = "fake-detector",
        pose_model: str = "fake-pose",
    ) -> None:
        self.device = device
        self.detector_model = detector_model
        self.pose_model = pose_model
        self._detections = detections_per_call
        self.calls = 0

    def detect_batch(self, frames_bgr: Sequence[np.ndarray]) -> list[tuple[RawDetection, ...]]:
        self.calls += len(frames_bgr)
        if self._detections is not None:
            return [
                self._detections[min(i, len(self._detections) - 1)] for i in range(len(frames_bgr))
            ]
        return [() for _ in frames_bgr]


class _BlockingVisionBackend(_FakeVisionBackend):
    def __init__(self) -> None:
        super().__init__()
        self.started = threading.Event()
        self.release = threading.Event()
        self.batch_sizes: list[int] = []

    def detect_batch(self, frames_bgr: Sequence[np.ndarray]) -> list[tuple[RawDetection, ...]]:
        self.batch_sizes.append(len(frames_bgr))
        self.started.set()
        assert self.release.wait(timeout=15)
        return super().detect_batch(frames_bgr)


# --- Geometry, lens distortion, and non-player filtering ----------------------------------


def test_court_projection_honors_adr_0011_lens_distortion() -> None:
    _, _, _, roster = _make_roster()
    a1 = roster.team_a_players[0].id
    base = fit_landmarks(SIDELINE.clicks())
    assert base is not None
    lens = Lens(k1=0.09, aspect=16.0 / 9.0)
    distorted_h = base.compose(np.eye(3, dtype=np.float64), lens=lens)
    assert distorted_h is not None

    seg = PlaySegment(0, 8, CameraView.SIDELINE)
    cal = Calibration(CameraView.SIDELINE, 0, 0, SIDELINE.placed(0))
    span = SpanMotion(
        0,
        8,
        CameraView.SIDELINE,
        0,
        0,
        np.ones(9, dtype=bool),
        np.broadcast_to(np.eye(3, dtype=np.float64), (9, 3, 3)).copy(),
        np.zeros(9, dtype=np.float32),
        lens=lens,
    )
    mapping = CourtMapping([seg], [cal], camera_motion=CameraMotion([span]))

    # Place a Player near the far corner where barrel distortion bends lines most.
    target = CourtPoint(8.5, 19.5)
    # Use the lens-aware homography to compute where their ankles appear in the bowed frame.
    samples = sample_frames_for_segment(0, 8, stride=4)
    dets = {f: (_det_at_court(distorted_h, target.x, target.y, emb=_unit_emb(0)),) for f in samples}
    img_click = distorted_h.to_image(target)
    assert img_click is not None
    anchor = PlayerAnchor(0, a1, AnchorKind.IDENTITY, img_click.x, max(0.0, img_click.y - 0.05))

    tracking = solve_match_tracking(
        roster=roster,
        segments=[seg],
        layer1_by_segment={
            (0, 8): SegmentDetections(0, 8, 4, "d", "p", samples, dets, DeviceKind.CPU)
        },
        court_mapping=mapping,
        player_anchors=[anchor],
    )
    pos = positions_at(tracking, 0)[a1].position
    assert pos.certainty is Certainty.OBSERVED
    assert pos.value is not None
    assert pos.value.x == pytest.approx(target.x, abs=0.15)
    assert pos.value.y == pytest.approx(target.y, abs=0.15)


def test_filters_referees_and_spectators_but_keeps_ernes_and_operator_overrides() -> None:
    _, _, _, roster = _make_roster()
    a1, a2 = roster.team_a_players[0].id, roster.team_a_players[1].id
    h = fit_landmarks(MAIN.clicks())
    assert h is not None
    seg = PlaySegment(0, 20, CameraView.MAIN)
    cal = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))
    mapping = CourtMapping([seg], [cal])
    samples = sample_frames_for_segment(0, 20, stride=4)

    dets: dict[int, tuple[RawDetection, ...]] = {}
    erne_xs = {0: -8.0, 4: -9.0, 8: -10.5, 12: -11.5, 16: -13.0, 20: -13.0}
    for f in samples:
        # Player A1 starts inside court (-8, -6.5) and steps smoothly outside sideline for an Erne.
        erne_x = erne_xs[f]
        # Stationary referee at net post (-12.5, 0) never enters |x| <= 10.5.
        # Spectator behind far baseline (0, 28) is visible in frame and never enters |y| <= 24.
        # Out-of-ROI person at (14.0, -10.0) targeted explicitly by operator anchor for A2.
        dets[f] = (
            _det_at_court(h, erne_x, -6.5, emb=_unit_emb(0)),
            _det_at_court(h, -12.5, 0.0, emb=_unit_emb(5)),
            _det_at_court(h, 0.0, 28.0, emb=_unit_emb(6)),
            _det_at_court(h, 14.0, -10.0, emb=_unit_emb(1)),
        )

    img_a1 = h.to_image(CourtPoint(-8.0, -6.5))
    img_a2 = h.to_image(CourtPoint(14.0, -10.0))
    assert img_a1 is not None and img_a2 is not None
    anchors = [
        PlayerAnchor(0, a1, AnchorKind.IDENTITY, img_a1.x, max(0.0, img_a1.y - 0.05)),
        PlayerAnchor(0, a2, AnchorKind.IDENTITY, img_a2.x, max(0.0, img_a2.y - 0.05)),
    ]

    tracking = solve_match_tracking(
        roster=roster,
        segments=[seg],
        layer1_by_segment={
            (0, 20): SegmentDetections(0, 20, 4, "d", "p", samples, dets, DeviceKind.CPU)
        },
        court_mapping=mapping,
        player_anchors=anchors,
    )

    # Erne step outside sideline is kept because tracklet entered court lines earlier!
    st_erne = positions_at(tracking, 16)[a1]
    assert st_erne.position.certainty is Certainty.OBSERVED
    assert st_erne.position.value is not None
    assert st_erne.position.value.x == pytest.approx(-13.0, abs=0.2)

    # Operator anchor overrides non-player filtering for A2 at x = 14 ft!
    st_override = positions_at(tracking, 16)[a2]
    assert st_override.position.certainty is Certainty.OBSERVED
    assert st_override.position.value is not None
    assert st_override.position.value.x == pytest.approx(14.0, abs=0.2)

    # Referee and spectator were filtered out from kept detections on frame 16.
    kept = tracking.detections_at(16)
    assert len(kept) == 2


# --- Occlusions, cropped feet, unmapped frames, and Certainty -----------------------------


def test_occlusion_cropped_feet_unmapped_and_unanchored_certainty_rules() -> None:
    _, _, _, roster = _make_roster()
    a1, a2 = roster.team_a_players[0].id, roster.team_a_players[1].id
    b1, b2 = roster.team_b_players[0].id, roster.team_b_players[1].id
    h = fit_landmarks(MAIN.clicks())
    assert h is not None

    seg = PlaySegment(0, 100, CameraView.MAIN)
    cal = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))
    # Mark frames 92..96 as unmapped Camera Motion.
    mapped = np.ones(101, dtype=bool)
    mapped[92:97] = False
    span = SpanMotion(
        0,
        100,
        CameraView.MAIN,
        0,
        0,
        mapped,
        np.broadcast_to(np.eye(3, dtype=np.float64), (101, 3, 3)).copy(),
        np.zeros(101, dtype=np.float32),
    )
    mapping = CourtMapping([seg], [cal], camera_motion=CameraMotion([span]))
    samples = sample_frames_for_segment(0, 100, stride=4)

    dets: dict[int, tuple[RawDetection, ...]] = {}
    for f in samples:
        frame_list: list[RawDetection] = []
        # A1 present on 0..8, occluded 12..24 (gap 20 <= 30 -> Inferred),
        # present 28..32, occluded 36..68 (gap 40 > 30 -> Unknown),
        # present 72..80, bottom-cropped ankles-invisible on 84, present 88..100.
        if f in (0, 4, 8, 28, 32, 72, 76, 80, 88, 92, 96, 100):
            frame_list.append(_det_at_court(h, -3.0, -12.0, emb=_unit_emb(0)))
        elif f == 84:
            frame_list.append(
                _det_at_court(
                    h,
                    -3.0,
                    -12.0,
                    emb=_unit_emb(0),
                    ankles_visible=False,
                    force_bottom_y=0.995,
                )
            )
        # Unanchored A2 is A1's partner. Nobody on Team B is anchored, so they stay Unknown.
        frame_list.append(_det_at_court(h, 4.0, -14.0, emb=_unit_emb(1)))
        frame_list.append(_det_at_court(h, 4.0, 14.0, emb=_unit_emb(2)))
        dets[f] = tuple(frame_list)

    img_a1 = h.to_image(CourtPoint(-3.0, -12.0))
    assert img_a1 is not None
    anchors = [PlayerAnchor(0, a1, AnchorKind.IDENTITY, img_a1.x, max(0.0, img_a1.y - 0.05))]

    tracking = solve_match_tracking(
        roster=roster,
        segments=[seg],
        layer1_by_segment={
            (0, 100): SegmentDetections(0, 100, 4, "d", "p", samples, dets, DeviceKind.CPU)
        },
        court_mapping=mapping,
        player_anchors=anchors,
    )

    # Normal stride interpolation (frame 2 between 0 and 4) -> Observed.
    assert positions_at(tracking, 2)[a1].position.certainty is Certainty.OBSERVED
    # Brief mid-track occlusion (frame 18 between 8 and 28, gap=20 <= 30) -> Inferred.
    assert positions_at(tracking, 18)[a1].position.certainty is Certainty.INFERRED
    # Longer occlusion (frame 50 between 32 and 72, gap=40 > 30) -> Unknown.
    assert positions_at(tracking, 50)[a1].position is UNKNOWN
    # Cropped feet on frame 84 (between 80 and 88, gap=8 <= 30) -> frame 84 itself was excluded
    # from direct observations, so frame 84 is NOT Observed (interpolated across 80..88 as Inferred,
    # or Unknown when not bounded within 30 frames). Test unbounded cropped feet below too!
    assert positions_at(tracking, 84)[a1].position.certainty is not Certainty.OBSERVED
    # Unmapped Camera Motion frame 94 -> Unknown.
    assert positions_at(tracking, 94)[a1].position is UNKNOWN
    # Unanchored partner A2 -> named from A1's anchor. Team B without an anchor -> Unknown.
    assert positions_at(tracking, 4)[a2].position.certainty is Certainty.OBSERVED
    assert positions_at(tracking, 4)[b1].position is UNKNOWN
    assert positions_at(tracking, 4)[b2].position is UNKNOWN
    # Outside Play Segment -> Unknown.
    assert positions_at(tracking, 500)[a1].position is UNKNOWN


def test_cropped_feet_at_segment_end_yields_unknown() -> None:
    _, _, _, roster = _make_roster()
    a1 = roster.team_a_players[0].id
    h = fit_landmarks(MAIN.clicks())
    assert h is not None
    seg = PlaySegment(0, 8, CameraView.MAIN)
    cal = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))
    mapping = CourtMapping([seg], [cal])
    samples = sample_frames_for_segment(0, 8, stride=4)
    dets = {
        0: (_det_at_court(h, -2.0, -18.0, emb=_unit_emb(0)),),
        4: (_det_at_court(h, -2.0, -20.0, emb=_unit_emb(0)),),
        8: (
            _det_at_court(
                h, -2.0, -22.0, emb=_unit_emb(0), ankles_visible=False, force_bottom_y=0.995
            ),
        ),
    }
    img = h.to_image(CourtPoint(-2.0, -18.0))
    assert img is not None
    tracking = solve_match_tracking(
        roster=roster,
        segments=[seg],
        layer1_by_segment={
            (0, 8): SegmentDetections(0, 8, 4, "d", "p", samples, dets, DeviceKind.CPU)
        },
        court_mapping=mapping,
        player_anchors=[PlayerAnchor(0, a1, AnchorKind.IDENTITY, img.x, max(0.0, img.y - 0.05))],
    )
    assert positions_at(tracking, 4)[a1].position.certainty is Certainty.OBSERVED
    assert positions_at(tracking, 8)[a1].position is UNKNOWN


# --- Cross-cut transfer, replay-gap propagation, team_ends, and piecewise anchors ---------


def test_live_cross_cut_and_replay_gap_and_team_end_flip() -> None:
    _, team_a, team_b, roster = _make_roster()
    a1, a2 = roster.team_a_players[0].id, roster.team_a_players[1].id
    b1, b2 = roster.team_b_players[0].id, roster.team_b_players[1].id
    h_main = fit_landmarks(MAIN.clicks())
    h_side = fit_landmarks(SIDELINE.clicks())
    assert h_main is not None and h_side is not None

    # Seg 1: Main [0, 40], Replay gap [41..299], Seg 2: Main [300, 340], 0-frame live cut ->
    # Seg 3: Sideline [341, 381], Replay gap + end swap -> Seg 4: Main [500, 520].
    segs = [
        PlaySegment(0, 40, CameraView.MAIN),
        PlaySegment(300, 340, CameraView.MAIN),
        PlaySegment(341, 381, CameraView.SIDELINE),
        PlaySegment(500, 520, CameraView.MAIN),
    ]
    cals = [
        Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0)),
        Calibration(CameraView.SIDELINE, 341, 341, SIDELINE.placed(341)),
    ]
    mapping = CourtMapping(segs, cals)

    # Distinct kits so appearance matching identifies partners cleanly even when stacked!
    embs = {a1: _unit_emb(0), a2: _unit_emb(1), b1: _unit_emb(2), b2: _unit_emb(3)}

    # Seg 1: Team A near (y < 0), Team B far (y > 0).
    s1_pos = {a1: (-5.0, -8.0), a2: (5.0, -8.0), b1: (-4.0, 8.0), b2: (4.0, 8.0)}
    # Seg 2 (after replay gap): Team A stacked (swapped left/right x!), still near.
    s2_pos = {a1: (6.0, -10.0), a2: (-4.0, -10.0), b1: (5.0, 9.0), b2: (-5.0, 9.0)}
    # Seg 3 (0-frame live Main -> Sideline cut at 340 -> 341): same court (x, y) coordinates!
    s3_pos = {a1: (6.1, -9.9), a2: (-4.1, -10.1), b1: (4.9, 9.1), b2: (-5.1, 8.9)}
    # Seg 4 (after TeamEnd swap at 500): Team B is now near (y < 0), Team A is far (y > 0)!
    s4_pos = {b1: (-5.0, -9.0), b2: (5.0, -9.0), a1: (-5.0, 9.0), a2: (5.0, 9.0)}

    l1: dict[tuple[int, int], SegmentDetections] = {}
    for seg, h_view, pos_map in (
        (segs[0], h_main, s1_pos),
        (segs[1], h_main, s2_pos),
        (segs[2], h_side, s3_pos),
        (segs[3], h_main, s4_pos),
    ):
        samples = sample_frames_for_segment(seg.start_frame, seg.end_frame, stride=4)
        dets = {
            f: tuple(
                _det_at_court(h_view, xy[0], xy[1], emb=embs[pid]) for pid, xy in pos_map.items()
            )
            for f in samples
        }
        l1[(seg.start_frame, seg.end_frame)] = SegmentDetections(
            seg.start_frame, seg.end_frame, 4, "d", "p", samples, dets, DeviceKind.CPU
        )

    # Anchor ALL 4 Players ONLY once on frame 20 inside Seg 1 (no team_ends -> seeds Team A near!).
    anchors: list[PlayerAnchor] = []
    for pid, (cx, cy) in s1_pos.items():
        img = h_main.to_image(CourtPoint(cx, cy))
        assert img is not None
        anchors.append(PlayerAnchor(20, pid, AnchorKind.IDENTITY, img.x, max(0.0, img.y - 0.05)))

    # Explicit end change at frame 500 puts Team B at near end.
    team_ends = [TeamEnd(0, team_a.id), TeamEnd(500, team_b.id)]

    tracking = solve_match_tracking(
        roster=roster,
        segments=segs,
        layer1_by_segment=l1,
        court_mapping=mapping,
        player_anchors=anchors,
        team_ends=team_ends,
    )

    # Backward propagation inside Seg 1 (frame 0 before anchor at frame 20):
    assert positions_at(tracking, 0)[a1].position.value == pytest.approx(
        CourtPoint(-5.0, -8.0), abs=0.2
    )
    # Replay gap to Seg 2 with stacked (swapped x) partners: appearance matching gets both right!
    st_s2 = positions_at(tracking, 320)
    p_s2_a1, p_s2_a2 = st_s2[a1].position.value, st_s2[a2].position.value
    assert p_s2_a1 is not None and p_s2_a1.x == pytest.approx(6.0, abs=0.2)
    assert p_s2_a2 is not None and p_s2_a2.x == pytest.approx(-4.0, abs=0.2)
    # 0-frame live Main -> Sideline cut (340 -> 341): court coordinates transfer identities!
    st_s3 = positions_at(tracking, 341)
    p_s3_a1, p_s3_b1 = st_s3[a1].position.value, st_s3[b1].position.value
    assert p_s3_a1 is not None and p_s3_a1.x == pytest.approx(6.1, abs=0.2)
    assert p_s3_b1 is not None and p_s3_b1.x == pytest.approx(4.9, abs=0.2)
    # Explicit TeamEnd swap at 500 puts Team B on y < 0 and Team A on y > 0!
    st_s4 = positions_at(tracking, 512)
    p_s4_b1, p_s4_a1 = st_s4[b1].position.value, st_s4[a1].position.value
    assert p_s4_b1 is not None and p_s4_b1.y < 0
    assert p_s4_a1 is not None and p_s4_a1.y > 0
    assert tracking.near_team_at(512) == team_b.id


def test_piecewise_anchor_override_and_manual_position_anchor() -> None:
    _, _, _, roster = _make_roster()
    a1, a2 = roster.team_a_players[0].id, roster.team_a_players[1].id
    h = fit_landmarks(MAIN.clicks())
    assert h is not None

    seg = PlaySegment(0, 40, CameraView.MAIN)
    cal = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))
    mapping = CourtMapping([seg], [cal])
    samples = sample_frames_for_segment(0, 40, stride=4)

    # Two tracklets on near half: left (-5, -10) and right (+5, -10).
    dets = {
        f: (
            _det_at_court(h, -5.0, -10.0, emb=_unit_emb(0)),
            _det_at_court(h, 5.0, -10.0, emb=_unit_emb(1)),
        )
        for f in samples
    }
    img_l = h.to_image(CourtPoint(-5.0, -10.0))
    img_r = h.to_image(CourtPoint(5.0, -10.0))
    img_manual = h.to_image(CourtPoint(0.0, -15.0))
    assert img_l is not None and img_r is not None and img_manual is not None

    # Anchor at frame 8: A1=left, A2=right. Swap anchor at frame 24: A1=right, A2=left.
    # Manual `position` anchor for A1 on frame 36 at (0, -15) overrides directly without snapping!
    anchors = [
        PlayerAnchor(8, a1, AnchorKind.IDENTITY, img_l.x, max(0.0, img_l.y - 0.05)),
        PlayerAnchor(8, a2, AnchorKind.IDENTITY, img_r.x, max(0.0, img_r.y - 0.05)),
        PlayerAnchor(24, a1, AnchorKind.IDENTITY, img_r.x, max(0.0, img_r.y - 0.05)),
        PlayerAnchor(24, a2, AnchorKind.IDENTITY, img_l.x, max(0.0, img_l.y - 0.05)),
        PlayerAnchor(36, a1, AnchorKind.POSITION, img_manual.x, img_manual.y),
    ]

    tracking = solve_match_tracking(
        roster=roster,
        segments=[seg],
        layer1_by_segment={
            (0, 40): SegmentDetections(0, 40, 4, "d", "p", samples, dets, DeviceKind.CPU)
        },
        court_mapping=mapping,
        player_anchors=anchors,
    )

    # Earlier interval [0..20] keeps A1=left, A2=right (undisturbed by frame 24 swap!).
    p0_a1 = positions_at(tracking, 0)[a1].position.value
    p16_a1 = positions_at(tracking, 16)[a1].position.value
    assert p0_a1 is not None and p0_a1.x == pytest.approx(-5.0, abs=0.2)
    assert p16_a1 is not None and p16_a1.x == pytest.approx(-5.0, abs=0.2)
    # Later interval [24..32] swaps to A1=right, A2=left!
    p28_a1 = positions_at(tracking, 28)[a1].position.value
    p28_a2 = positions_at(tracking, 28)[a2].position.value
    assert p28_a1 is not None and p28_a1.x == pytest.approx(5.0, abs=0.2)
    assert p28_a2 is not None and p28_a2.x == pytest.approx(-5.0, abs=0.2)
    # Manual position anchor on frame 36 stays at (0, -15) without snapping back to +5!
    p36 = positions_at(tracking, 36)[a1]
    assert p36.position.certainty is Certainty.OBSERVED
    assert p36.position.value is not None
    assert p36.position.value.x == pytest.approx(0.0, abs=0.15)
    assert p36.position.value.y == pytest.approx(-15.0, abs=0.15)
    assert p36.anchor_kind is AnchorKind.POSITION


def _court_xy(tracking: MatchPlayerTracking, frame: int, pid: PlayerId) -> tuple[float, float]:
    point = positions_at(tracking, frame)[pid].position.value
    assert point is not None
    return point.x, point.y


def _solve_two_play_segments(
    roster: MatchRoster,
    labels: Sequence[tuple[PlayerId, tuple[float, float]]],
    *,
    extra: tuple[float, float] | None = None,
    kind: AnchorKind = AnchorKind.IDENTITY,
) -> tuple[MatchPlayerTracking, dict[PlayerId, tuple[float, float]]]:
    """Labels Players on frame 8 by their court spot, and solves that Play Segment and a later one
    where both Teams' partners traded places. Also returns where each Player really stands later."""
    a1, a2 = (p.id for p in roster.team_a_players)
    b1, b2 = (p.id for p in roster.team_b_players)
    h = fit_landmarks(MAIN.clicks())
    assert h is not None
    segs = [PlaySegment(0, 40, CameraView.MAIN), PlaySegment(300, 340, CameraView.MAIN)]
    spots = [
        {a1: (-5.0, -10.0), a2: (5.0, -10.0), b1: (-5.0, 10.0), b2: (5.0, 10.0)},
        {a1: (5.0, -9.0), a2: (-5.0, -9.0), b1: (5.0, 9.0), b2: (-5.0, 9.0)},
    ]
    kits = {pid: _unit_emb(i) for i, pid in enumerate((a1, a2, b1, b2))}
    layer1: dict[tuple[int, int], SegmentDetections] = {}
    for seg, at in zip(segs, spots, strict=True):
        samples = sample_frames_for_segment(seg.start_frame, seg.end_frame, stride=4)
        people = tuple(_det_at_court(h, *xy, emb=kits[pid]) for pid, xy in at.items())
        if extra is not None:
            people = (*people, _det_at_court(h, *extra, emb=_unit_emb(7)))
        layer1[(seg.start_frame, seg.end_frame)] = SegmentDetections(
            seg.start_frame,
            seg.end_frame,
            4,
            "d",
            "p",
            samples,
            dict.fromkeys(samples, people),
            DeviceKind.CPU,
        )
    anchors: list[PlayerAnchor] = []
    for pid, (x, y) in labels:
        img = h.to_image(CourtPoint(x, y))
        assert img is not None
        # An `identity` anchor is a click inside the box, a `position` anchor marks the feet.
        y_click = img.y if kind is AnchorKind.POSITION else max(0.0, img.y - 0.05)
        anchors.append(PlayerAnchor(8, pid, kind, img.x, y_click))
    tracking = solve_match_tracking(
        roster=roster,
        segments=segs,
        layer1_by_segment=layer1,
        court_mapping=CourtMapping(segs, [Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))]),
        player_anchors=anchors,
    )
    return tracking, spots[1]


def test_one_label_per_team_names_all_four_players_in_every_play_segment() -> None:
    _, _, _, roster = _make_roster()
    a1, b2 = roster.team_a_players[0].id, roster.team_b_players[1].id
    tracking, later = _solve_two_play_segments(roster, [(a1, (-5.0, -10.0)), (b2, (5.0, 10.0))])
    for pid, (x, y) in later.items():
        assert positions_at(tracking, 0)[pid].position.certainty is Certainty.OBSERVED
        assert _court_xy(tracking, 320, pid) == pytest.approx((x, y), abs=0.2)


def test_one_label_names_only_that_players_team() -> None:
    _, _, _, roster = _make_roster()
    a1, a2 = (p.id for p in roster.team_a_players)
    tracking, _ = _solve_two_play_segments(roster, [(a1, (-5.0, -10.0))])
    named = {
        pid
        for pid, state in positions_at(tracking, 8).items()
        if state.position.certainty is not Certainty.UNKNOWN
    }
    assert named == {a1, a2}


def test_a_partner_is_not_inferred_with_a_third_person_on_their_side() -> None:
    _, _, _, roster = _make_roster()
    a1, a2 = (p.id for p in roster.team_a_players)
    label = (a1, (-5.0, -10.0))
    crowded, _ = _solve_two_play_segments(roster, [label], extra=(0.0, -18.0))
    assert positions_at(crowded, 8)[a2].position.certainty is Certainty.UNKNOWN


def test_a_partners_own_label_wins_over_an_inferred_one() -> None:
    _, _, _, roster = _make_roster()
    a1, a2 = (p.id for p in roster.team_a_players)
    third = (0.0, -18.0)
    tracking, _ = _solve_two_play_segments(roster, [(a1, (-5.0, -10.0)), (a2, third)], extra=third)
    assert _court_xy(tracking, 8, a2) == pytest.approx(third, abs=0.2)


def test_a_partners_label_on_another_frame_wins_while_they_reach_over_the_net() -> None:
    _, _, _, roster = _make_roster()
    a1, a2 = (p.id for p in roster.team_a_players)
    h = fit_landmarks(MAIN.clicks())
    assert h is not None
    seg = PlaySegment(0, 40, CameraView.MAIN)
    samples = sample_frames_for_segment(0, 40, stride=4)

    def a2_y(frame: int) -> float:
        return 1.0 - 0.1 * frame  # past the net on frame 8, back on their own side by frame 20

    # On frame 8 the line judge is the only other person on A1's side.
    dets = {
        f: (
            _det_at_court(h, -5.0, -10.0, emb=_unit_emb(0)),
            _det_at_court(h, 5.0, a2_y(f), emb=_unit_emb(1)),
            _det_at_court(h, 0.0, -18.0, emb=_unit_emb(7)),
        )
        for f in samples
    }

    def label(frame: int, pid: PlayerId, x: float, y: float) -> PlayerAnchor:
        img = h.to_image(CourtPoint(x, y))
        assert img is not None
        return PlayerAnchor(frame, pid, AnchorKind.IDENTITY, img.x, img.y - 0.05)

    tracking = solve_match_tracking(
        roster=roster,
        segments=[seg],
        layer1_by_segment={
            (0, 40): SegmentDetections(0, 40, 4, "d", "p", samples, dets, DeviceKind.CPU)
        },
        court_mapping=CourtMapping([seg], [Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))]),
        player_anchors=[label(8, a1, -5.0, -10.0), label(20, a2, 5.0, a2_y(20))],
    )
    for f in (8, 20):
        assert _court_xy(tracking, f, a2) == pytest.approx((5.0, a2_y(f)), abs=0.3)


def test_moving_a_labeled_players_feet_keeps_their_partners_name() -> None:
    _, _, _, roster = _make_roster()
    a1, a2 = (p.id for p in roster.team_a_players)
    tracking, _ = _solve_two_play_segments(roster, [(a1, (-5.0, -10.0))], kind=AnchorKind.POSITION)
    assert _court_xy(tracking, 8, a2) == pytest.approx((5.0, -10.0), abs=0.2)


@pytest.mark.parametrize("ignore_frame", [0, 16])
def test_ignore_anchor_hides_a_non_player_box_from_its_frame_to_the_segment_end(
    ignore_frame: int,
) -> None:
    _, _, _, roster = _make_roster()
    a1 = roster.team_a_players[0].id
    h = fit_landmarks(MAIN.clicks())
    assert h is not None
    seg = PlaySegment(0, 100, CameraView.MAIN)
    mapping = CourtMapping([seg], [Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))])
    samples = sample_frames_for_segment(0, 100, stride=4)

    # Three Players plus a line judge standing inside the court lines on the near half. The
    # detector loses the judge for longer than the linking gap, so it comes back as a new track.
    judge = CourtPoint(5.0, -18.0)
    lost = range(45, 80)
    dets = {
        f: (
            _det_at_court(h, -5.0, -10.0, emb=_unit_emb(0)),
            _det_at_court(h, -5.0, 10.0, emb=_unit_emb(2)),
            _det_at_court(h, 5.0, 10.0, emb=_unit_emb(3)),
            *(() if f in lost else (_det_at_court(h, judge.x, judge.y, emb=_unit_emb(7)),)),
        )
        for f in samples
    }
    img_a1 = h.to_image(CourtPoint(-5.0, -10.0))
    img_judge = h.to_image(judge)
    assert img_a1 is not None and img_judge is not None
    anchors = [
        PlayerAnchor(0, a1, AnchorKind.IDENTITY, img_a1.x, max(0.0, img_a1.y - 0.05)),
        PlayerAnchor(ignore_frame, None, AnchorKind.IGNORE, img_judge.x, img_judge.y - 0.05),
    ]

    def solve(player_anchors: Sequence[PlayerAnchor]) -> MatchPlayerTracking:
        return solve_match_tracking(
            roster=roster,
            segments=[seg],
            layer1_by_segment={
                (0, 100): SegmentDetections(0, 100, 4, "d", "p", samples, dets, DeviceKind.CPU)
            },
            court_mapping=mapping,
            player_anchors=player_anchors,
        )

    def near_judge(x: float | None, y: float | None) -> bool:
        return x is not None and y is not None and abs(x - judge.x) < 1.0 and abs(y - judge.y) < 1.0

    def judge_shown(tracking: MatchPlayerTracking, frame: int) -> bool:
        state = tracking.frame_state(frame)
        boxes = any(near_judge(d.court_x, d.court_y) for d in state.detections)
        players = any(
            p.position.value is not None and near_judge(p.position.value.x, p.position.value.y)
            for p in positions_at(tracking, frame).values()
        )
        return boxes or players

    tracking = solve(anchors)
    assert all(judge_shown(tracking, f) for f in samples if f < ignore_frame)
    for f in range(0, 101):
        assert not (f >= ignore_frame and judge_shown(tracking, f)), f
        a1_at = positions_at(tracking, f)[a1].position
        assert a1_at.certainty is Certainty.OBSERVED
        assert a1_at.value is not None and a1_at.value.x == pytest.approx(-5.0, abs=0.2)

    # Deleting the ignore anchor brings the box back, before and after the detector lost it.
    without = solve(anchors[:1])
    assert judge_shown(without, 30) and judge_shown(without, 90)

    # An ignore anchor on empty court hides nothing.
    empty = PlayerAnchor(ignore_frame, None, AnchorKind.IGNORE, 0.02, 0.02)
    missed = solve([anchors[0], empty])
    for f in range(0, 101):
        assert missed.frame_state(f).detections == without.frame_state(f).detections, f
        assert positions_at(missed, f) == positions_at(without, f), f


def test_layer2_cache_key_follows_the_calibration_fit_version(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, _, _, roster = _make_roster()
    seg = PlaySegment(0, 40, CameraView.MAIN)
    cal = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))

    def key() -> str:
        return layer2_cache_key(roster, [seg], {(0, 40): "l1"}, [cal], None, [], [])

    before = key()
    monkeypatch.setattr(player_tracking, "FIT_VERSION", player_tracking.FIT_VERSION + 1)
    assert key() != before


def test_a_court_solve_version_bump_keeps_the_layer1_key(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, _, _, roster = _make_roster()
    seg = PlaySegment(0, 40, CameraView.MAIN)
    cache = PlayerTrackingCache(tmp_path)

    def keys() -> tuple[str, str]:
        layer1 = cache.layer1_key("a" * 64, seg)
        return layer1, layer2_cache_key(roster, [seg], {(0, 40): layer1}, [], None, [], [])

    layer1_before, layer2_before = keys()
    monkeypatch.setattr(player_tracking, "LAYER2_VERSION", -1)
    layer1_after, layer2_after = keys()
    assert layer2_after != layer2_before
    assert layer1_after == layer1_before


def test_layer2_cache_key_follows_ignore_anchors_not_their_order() -> None:
    _, _, _, roster = _make_roster()
    a1 = roster.team_a_players[0].id
    seg = PlaySegment(0, 40, CameraView.MAIN)
    cal = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))

    def key(anchors: Sequence[PlayerAnchor]) -> str:
        return layer2_cache_key(roster, [seg], {(0, 40): "l1"}, [cal], None, anchors, [])

    identity = PlayerAnchor(8, a1, AnchorKind.IDENTITY, 0.3, 0.6)
    left = PlayerAnchor(8, None, AnchorKind.IGNORE, 0.1, 0.5)
    right = PlayerAnchor(8, None, AnchorKind.IGNORE, 0.9, 0.5)
    assert key([identity, left]) != key([identity])
    assert key([identity, left]) != key([identity, right])
    assert key([right, identity, left]) == key([left, right, identity])


# --- Settled velocity rules ---------------------------------------------------------------


def test_settled_velocity_and_manual_anchor_rules() -> None:
    _, _, _, roster = _make_roster()
    a1, a2, b1, b2 = [p.id for p in roster.players]
    h = fit_landmarks(MAIN.clicks())
    assert h is not None

    seg = PlaySegment(0, 60, CameraView.MAIN)
    cal = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))
    mapping = CourtMapping([seg], [cal])
    samples = sample_frames_for_segment(0, 60, stride=4)

    dets: dict[int, tuple[RawDetection, ...]] = {}
    for f in samples:
        t = f / 60.0
        # A1: moves laterally along kitchen line (|y| = 7.5 constant, x changing) -> Settled True!
        a1_xy = (-6.0 + 4.0 * t, -7.5)
        # A2: sprinting toward net from y=-12 to y=-6 at 6 ft/s (> 1.5 ft/s) -> Settled False!
        a2_xy = (3.0, -12.0 + 6.0 * t)
        # B1: stepping backward in Frontcourt (y from 7.0 to 8.5, v_toward < 0) -> Settled True!
        b1_xy = (-3.0, 7.0 + 1.5 * t)
        # B2: standing in Midcourt (y = 14.0 > 9.0) -> Settled False with position certainty!
        b2_xy = (4.0, 14.0)
        dets[f] = (
            _det_at_court(h, *a1_xy, emb=_unit_emb(0)),
            _det_at_court(h, *a2_xy, emb=_unit_emb(1)),
            _det_at_court(h, *b1_xy, emb=_unit_emb(2)),
            _det_at_court(h, *b2_xy, emb=_unit_emb(3)),
        )

    anchors = []
    for pid, xy in (
        (a1, (-6.0, -7.5)),
        (a2, (3.0, -12.0)),
        (b1, (-3.0, 7.0)),
        (b2, (4.0, 14.0)),
    ):
        img = h.to_image(CourtPoint(*xy))
        assert img is not None
        anchors.append(PlayerAnchor(0, pid, AnchorKind.IDENTITY, img.x, max(0.0, img.y - 0.05)))

    tracking = solve_match_tracking(
        roster=roster,
        segments=[seg],
        layer1_by_segment={
            (0, 60): SegmentDetections(0, 60, 4, "d", "p", samples, dets, DeviceKind.CPU)
        },
        court_mapping=mapping,
        player_anchors=anchors,
    )

    # Frame 40: t = 0.667 s -> A2 is at y = -8.0 (inside Frontcourt, moving toward net at 6 ft/s).
    st = positions_at(tracking, 40)
    assert st[a1].zone is Zone.FRONTCOURT
    assert st[a1].settled == observed(True)
    assert st[a2].zone is Zone.FRONTCOURT
    assert st[a2].settled == observed(False)
    assert st[b1].zone is Zone.FRONTCOURT
    assert st[b1].settled == observed(True)
    assert st[b2].zone is Zone.MIDCOURT
    assert st[b2].settled == observed(False)

    # Manual position anchor with NO detections:
    # - inside Frontcourt without surrounding track velocity -> Settled = Unknown
    # - outside Frontcourt -> Settled = Observed(False)
    img_fc = h.to_image(CourtPoint(0.0, -7.5))
    img_mc = h.to_image(CourtPoint(0.0, 14.0))
    assert img_fc is not None and img_mc is not None
    manual_only = solve_match_tracking(
        roster=roster,
        segments=[seg],
        layer1_by_segment={},
        court_mapping=mapping,
        player_anchors=[
            PlayerAnchor(30, a1, AnchorKind.POSITION, img_fc.x, img_fc.y),
            PlayerAnchor(30, b2, AnchorKind.POSITION, img_mc.x, img_mc.y),
        ],
    )
    st_m = positions_at(manual_only, 30)
    assert st_m[a1].zone is Zone.FRONTCOURT
    assert st_m[a1].settled is UNKNOWN
    assert st_m[b2].zone is Zone.MIDCOURT
    assert st_m[b2].settled == observed(False)


# --- Two-layer cache, METHOD_VERSION rebuild, device selection, appearance ----------------


def test_two_layer_cache_reuses_layer1_on_anchor_and_calibration_edits(tmp_path: Path) -> None:
    _, _, _, roster = _make_roster()
    a1 = roster.team_a_players[0].id
    video = tmp_path / "match.60fps.mp4"
    _write_dummy_video(video, n_frames=16)

    h = fit_landmarks(MAIN.clicks())
    assert h is not None
    det = _det_at_court(h, -4.0, -10.0, emb=_unit_emb(0))
    backend = _FakeVisionBackend([(det,)])

    seg = PlaySegment(0, 12, CameraView.MAIN)
    cal = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))
    mapping = CourtMapping([seg], [cal])
    cache = PlayerTrackingCache(
        tmp_path / "cache",
        detector_model=backend.detector_model,
        pose_model=backend.pose_model,
    )

    sha256 = video_sha256(video)
    cache.track_match(video, sha256, roster, [seg], [cal], mapping, None, [], [], backend=backend)
    calls_after_first = backend.calls
    assert calls_after_first == len(sample_frames_for_segment(0, 12, 4))

    # Adding an anchor or tweaking a Calibration must NOT re-run Layer 1 GPU inference!
    img = h.to_image(CourtPoint(-4.0, -10.0))
    assert img is not None
    anchor = PlayerAnchor(0, a1, AnchorKind.IDENTITY, img.x, max(0.0, img.y - 0.05))
    tweaked_cal = Calibration(CameraView.MAIN, 0, 4, MAIN.placed(4))
    tracking = cache.track_match(
        video,
        sha256,
        roster,
        [seg],
        [tweaked_cal],
        CourtMapping([seg], [tweaked_cal]),
        None,
        [anchor],
        [],
        backend=backend,
    )
    assert backend.calls == calls_after_first
    assert positions_at(tracking, 4)[a1].position.certainty is Certainty.OBSERVED

    # Bumping METHOD_VERSION rebuilds Layer 1 while still honouring the saved anchor!
    v2_cache = PlayerTrackingCache(
        tmp_path / "cache",
        method_version=METHOD_VERSION + 1,
        detector_model=backend.detector_model,
        pose_model=backend.pose_model,
    )
    rebuilt = v2_cache.track_match(
        video, sha256, roster, [seg], [cal], mapping, None, [anchor], [], backend=backend
    )
    assert backend.calls == calls_after_first * 2
    assert positions_at(rebuilt, 4)[a1].position.certainty is Certainty.OBSERVED


def test_layer1_cache_follows_video_content_not_path_or_mtime(tmp_path: Path) -> None:
    video = tmp_path / "match.60fps.mp4"
    _write_dummy_video(video, n_frames=16)
    seg = PlaySegment(0, 12, CameraView.MAIN)
    backend = _FakeVisionBackend(device=DeviceKind.MPS)
    cache = PlayerTrackingCache(
        tmp_path / "cache", detector_model=backend.detector_model, pose_model=backend.pose_model
    )
    cache.get_or_extract_layer1(video, video_sha256(video), seg, backend)
    calls = backend.calls

    # A renamed copy elsewhere, with another mtime, reuses the cached detections.
    copy = tmp_path / "elsewhere" / "renamed.mp4"
    copy.parent.mkdir()
    shutil.copyfile(video, copy)
    os.utime(copy, ns=(1, 1))
    hit = cache.get_or_extract_layer1(copy, video_sha256(copy), seg, backend)
    assert backend.calls == calls
    assert hit.device is DeviceKind.MPS
    os.utime(video, ns=(2, 2))
    assert cache.has(video_sha256(video), seg)

    other = tmp_path / "other.60fps.mp4"
    _write_dummy_video(other, n_frames=17)
    assert not cache.has(video_sha256(other), seg)


def test_select_device_picks_cuda_mps_cpu_and_validates_overrides(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import torch

    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    assert select_device("auto") is DeviceKind.CUDA
    assert select_device("cpu") is DeviceKind.CPU

    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    mps = getattr(torch.backends, "mps", None)
    if mps is not None:
        monkeypatch.setattr(mps, "is_available", lambda: True)
        assert select_device("auto") is DeviceKind.MPS
        assert select_device("mps") is DeviceKind.MPS
        monkeypatch.setattr(mps, "is_available", lambda: False)
    assert select_device("auto") is DeviceKind.CPU

    with pytest.raises(PlayerTrackingError, match="CUDA is not available"):
        select_device("cuda")
    if mps is not None:
        with pytest.raises(PlayerTrackingError, match="Apple MPS is not available"):
            select_device("mps")


def test_extract_appearance_embedding_distinguishes_kit_colours() -> None:
    red_frame = np.full((120, 120, 3), (20, 20, 220), dtype=np.uint8)
    blue_frame = np.full((120, 120, 3), (220, 40, 20), dtype=np.uint8)
    e_red_1 = extract_appearance_embedding(red_frame, 0.1, 0.1, 0.9, 0.9)
    e_red_2 = extract_appearance_embedding(red_frame, 0.12, 0.1, 0.88, 0.9)
    e_blue = extract_appearance_embedding(blue_frame, 0.1, 0.1, 0.9, 0.9)
    assert e_red_1.shape == (APPEARANCE_DIM,)
    assert float(np.dot(e_red_1, e_red_2)) > 0.98
    assert float(np.dot(e_red_1, e_blue)) < 0.7


# --- HTTP API and `pb-tokei track` CLI ----------------------------------------------------


def _setup_api_match(tmp_path: Path) -> tuple[Path, MatchId, MatchRoster, Path]:
    db = tmp_path / "log.duckdb"
    tournament, team_a, team_b, roster = _make_roster()
    (tmp_path / "footage").mkdir()
    orig = tmp_path / "footage" / "demo.webm"
    orig.write_bytes(b"orig")
    conv = tmp_path / "footage" / "demo.60fps.mp4"
    _write_dummy_video(conv, n_frames=40)

    with RallyLog.open(db) as log:
        log.save_tournament(tournament)
        for p in roster.players:
            log.save_player(p)
        log.save_team(team_a)
        log.save_team(team_b)
        from pb_tokei.rally_log import Match

        log.save_match(
            Match(
                id=roster.match_id,
                tournament_id=tournament.id,
                team_a_id=team_a.id,
                team_b_id=team_b.id,
                source_video=SourceVideo(
                    "https://example.com/v", "demo", Path("footage/demo.webm")
                ),
                play_segments=(
                    PlaySegment(0, 16, CameraView.MAIN),
                    PlaySegment(20, 36, CameraView.MAIN),
                ),
                calibrations=(Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0)),),
            )
        )
    return db, roster.match_id, roster, conv


def _solved_frames(client: TestClient, match: str, window: Mapping[str, int]) -> dict[str, Any]:
    """The frames once the Layer 2 solve they need has landed."""
    deadline = time.monotonic() + 10
    while True:
        body = client.get(f"{match}/player-tracking/frames", params=window).json()
        if body["solve"] != "solving" or time.monotonic() > deadline:
            return body
        time.sleep(0.01)


def test_player_tracking_http_api_round_trip_priority_and_security(tmp_path: Path) -> None:
    db, match_id, roster, _conv = _setup_api_match(tmp_path)
    a1 = roster.team_a_players[0].id
    h = fit_landmarks(MAIN.clicks())
    assert h is not None
    det = _det_at_court(h, -4.0, -8.0, emb=_unit_emb(0))
    fake_backend = _FakeVisionBackend([(det,)], device=DeviceKind.MPS)

    static = tmp_path / "static"
    static.mkdir()
    (static / "index.html").write_text("<!doctype html>")

    app = create_app(
        db,
        static_dir=static,
        player_backend_factory=lambda _pref: fake_backend,
    )
    client = TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL})

    # MatchDetail includes roster IDs & Players for the UI.
    detail = client.get(f"/api/matches/{match_id}").json()
    assert detail["team_a_id"] == str(roster.team_a_id)
    assert len(detail["players"]) == 4

    # Cross-site mutating request blocked (403); stale X-Rally-Log blocked (409).
    bad_origin = client.put(
        f"/api/matches/{match_id}/player-anchors", json=[], headers={"Origin": "https://evil.test"}
    )
    assert bad_origin.status_code == 403
    wrong_log = client.get(
        f"/api/matches/{match_id}/player-tracking",
        headers={"X-Rally-Log": quote("/nonexistent/other.duckdb")},
    )
    assert wrong_log.status_code == 409

    # Anchor & TeamEnd PUT/GET + validation.
    img = h.to_image(CourtPoint(-4.0, -8.0))
    assert img is not None
    anchor_payload = [
        {
            "frame": 0,
            "player_id": str(a1),
            "kind": "identity",
            "image_x": img.x,
            "image_y": max(0.0, img.y - 0.05),
        }
    ]
    assert (
        client.put(f"/api/matches/{match_id}/player-anchors", json=anchor_payload).status_code
        == 200
    )
    assert client.get(f"/api/matches/{match_id}/player-anchors").json() == anchor_payload

    # Out-of-range frame is rejected with 422.
    bad_frame = [{**anchor_payload[0], "frame": 9999}]
    assert client.put(f"/api/matches/{match_id}/player-anchors", json=bad_frame).status_code == 422

    # Unknown Player UUID is rejected with 422.
    bad_player = [{**anchor_payload[0], "player_id": str(uuid4())}]
    assert client.put(f"/api/matches/{match_id}/player-anchors", json=bad_player).status_code == 422

    ends_payload = [{"effective_from_frame": 0, "near_team_id": str(roster.team_a_id)}]
    assert client.put(f"/api/matches/{match_id}/team-ends", json=ends_payload).status_code == 200
    assert client.get(f"/api/matches/{match_id}/team-ends").json() == ends_payload

    # Status starts idle (explicit trigger, not auto-started!).
    status0 = client.get(f"/api/matches/{match_id}/player-tracking").json()
    assert status0["status"] == "idle"
    assert status0["device"] == "mps"
    assert status0["tracked_segments"] == 0

    # Trigger tracking prioritising frame 24 (second segment first) and wait.
    tracked = client.post(
        f"/api/matches/{match_id}/player-tracking/track",
        json={"priority_frame": 24, "device": "auto", "wait": True},
    ).json()
    assert tracked["status"] == "ready"
    assert tracked["tracked_segments"] == 2
    assert tracked["progress"] == 100.0

    # Windowed frames endpoint returns resolved Player positions, Zones, Settled, and detections.
    body = _solved_frames(client, f"/api/matches/{match_id}", {"start_frame": 0, "end_frame": 16})
    assert body["solve"] == "idle"
    assert len(body["frames"]) == 17
    f12 = body["frames"][12]
    a1_row = next(p for p in f12["players"] if p["player_id"] == str(a1))
    assert a1_row["position_certainty"] == "observed"
    assert a1_row["zone"] == "frontcourt"
    assert a1_row["settled"] is True
    assert len(f12["detections"]) == 1

    # Excessive frame window is rejected with 422.
    too_wide = client.get(
        f"/api/matches/{match_id}/player-tracking/frames",
        params={"start_frame": 0, "end_frame": 5000},
    )
    assert too_wide.status_code == 422


def test_player_anchors_api_round_trips_ignore_anchors(tmp_path: Path) -> None:
    db, match_id, roster, _conv = _setup_api_match(tmp_path)
    a1 = roster.team_a_players[0].id
    static = tmp_path / "static"
    static.mkdir()
    (static / "index.html").write_text("<!doctype html>")
    client = TestClient(
        create_app(db, static_dir=static), base_url=LOCAL, headers={"Origin": LOCAL}
    )
    url = f"/api/matches/{match_id}/player-anchors"

    identity = {
        "frame": 4,
        "player_id": str(a1),
        "kind": "identity",
        "image_x": 0.3,
        "image_y": 0.6,
    }
    ignore = {"frame": 4, "player_id": None, "kind": "ignore", "image_x": 0.1, "image_y": 0.5}
    other_ignore = {**ignore, "image_x": 0.8}
    assert client.put(url, json=[other_ignore, ignore, identity]).status_code == 200
    assert client.get(url).json() == [identity, ignore, other_ignore]

    assert client.put(url, json=[{**ignore, "player_id": str(a1)}]).status_code == 422
    assert client.put(url, json=[{**identity, "player_id": None}]).status_code == 422
    assert client.get(url).json() == [identity, ignore, other_ignore]


def test_split_segments_retrack_without_serving_the_original_caches(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db, match_id, _roster, _video = _setup_api_match(tmp_path)
    homography = fit_landmarks(MAIN.clicks())
    assert homography is not None
    detection = _det_at_court(homography, -4.0, -8.0, emb=_unit_emb(0))
    backend = _FakeVisionBackend([(detection,)])

    def track_span(_video: Path, span: CalibrationSpan, _base: Homography, **_kwargs) -> SpanMotion:
        return SpanMotion(
            span.start_frame,
            span.end_frame,
            span.camera_view,
            span.calibration.effective_from_frame,
            span.calibration.reference_frame,
            np.ones(span.frame_count, dtype=bool),
            np.tile(np.eye(3), (span.frame_count, 1, 1)),
            np.zeros(span.frame_count, dtype=np.float32),
        )

    monkeypatch.setattr("pb_tokei.camera_motion.track_span", track_span)
    app = create_app(db, player_backend_factory=lambda _pref: backend)
    client = TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL})
    match = f"/api/matches/{match_id}"
    original = client.get(f"{match}/play-segments").json()
    assert (
        client.post(f"{match}/camera-motion/track", params={"wait": True}).json()["status"]
        == "ready"
    )
    assert (
        client.post(f"{match}/player-tracking/track", json={"wait": True}).json()["status"]
        == "ready"
    )
    original_calls = backend.calls
    window = {"start_frame": 4, "end_frame": 8}
    old_motion = client.get(f"{match}/camera-motion/frames", params=window).json()
    old_players = _solved_frames(client, match, window)
    assert all(old_motion["court_to_image"])
    assert old_players["frames"][0]["detections"]
    assert old_players["frames"][-1]["detections"]

    halves = [{**original[0], "end_frame": 6}, {**original[0], "start_frame": 7}]
    assert client.put(f"{match}/play-segments", json=[*halves, original[1]]).status_code == 200
    motion = client.get(f"{match}/camera-motion").json()
    assert motion["status"] == "idle"
    assert [span["tracked"] for span in motion["spans"]] == [False, False, True]
    players = client.get(f"{match}/player-tracking").json()
    assert players["status"] == "idle"
    assert [span["status"] for span in players["spans"]] == ["pending", "pending", "done"]
    assert (
        client.get(f"{match}/camera-motion/frames", params=window).json()["court_to_image"]
        == [None] * 5
    )
    assert all(not frame["detections"] for frame in _solved_frames(client, match, window)["frames"])

    # Undo saves the original bounds again and recovers their cache entries.
    assert client.put(f"{match}/play-segments", json=original).status_code == 200
    assert client.get(f"{match}/camera-motion/frames", params=window).json() == old_motion
    assert _solved_frames(client, match, window) == old_players
    assert backend.calls == original_calls


@contextmanager
def _layer1_tracked(tmp_path: Path) -> Generator[tuple[TestClient, str, MatchRoster, Path]]:
    """A client for a Match with Layer 1 cached for both Play Segments and no Layer 2 yet.

    Leaving the block shuts the app down, which waits for every Layer 2 solve thread.
    """
    db, match_id, roster, _video = _setup_api_match(tmp_path)
    homography = fit_landmarks(MAIN.clicks())
    assert homography is not None
    detection = _det_at_court(homography, -4.0, -8.0, emb=_unit_emb(0))
    backend = _FakeVisionBackend([(detection,)])
    app = create_app(db, player_backend_factory=lambda _pref: backend)
    match = f"/api/matches/{match_id}"
    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        tracked = client.post(f"{match}/player-tracking/track", json={"wait": True}).json()
        assert tracked["status"] == "ready"
        yield client, match, roster, db


def _solve_on_server_threads(monkeypatch: pytest.MonkeyPatch) -> None:
    """Runs Layer 2 solves in this process, where the test's patches apply."""
    monkeypatch.setattr("pb_tokei.annotate.layer2.solve_in_child_process", solve_and_encode)


class _GatedSolves:
    """Holds each Layer 2 solve after its first Play Segment until `release` is set."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        _solve_on_server_threads(monkeypatch)
        self.release = threading.Event()
        self._started = threading.Semaphore(0)

        def gated(**kwargs: Any) -> Any:
            kwargs["on_progress"](1, len(kwargs["segments"]))
            self._started.release()
            self.release.wait(timeout=10)
            raise_if_cancelled(kwargs["cancel"])
            return solve_match_tracking(**kwargs)

        monkeypatch.setattr("pb_tokei.player_tracking.solve_match_tracking", gated)

    def wait_started(self) -> None:
        assert self.wait_started_within(5)

    def wait_started_within(self, seconds: float) -> bool:
        return self._started.acquire(timeout=seconds)


def _settled_solve(client: TestClient, match: str) -> dict[str, Any]:
    """The status's Layer 2 solve once it is no longer solving."""
    deadline = time.monotonic() + 10
    while True:
        solve = client.get(f"{match}/player-tracking").json()["solve"]
        if solve["state"] != "solving" or time.monotonic() > deadline:
            return solve
        time.sleep(0.01)


WINDOW = {"start_frame": 0, "end_frame": 16}


def test_frames_never_wait_for_the_layer2_solve_and_status_reports_its_progress(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    with _layer1_tracked(tmp_path) as (client, match, _roster, _db):
        solves = _GatedSolves(monkeypatch)

        # The first solve has nothing to fall back on, so the frames carry no positions yet.
        pending = client.get(f"{match}/player-tracking/frames", params=WINDOW).json()
        assert pending["solve"] == "solving"
        assert len(pending["frames"]) == 17
        assert all(not frame["detections"] for frame in pending["frames"])
        assert {
            player["position_certainty"]
            for frame in pending["frames"]
            for player in frame["players"]
        } == {"unknown"}

        solves.wait_started()
        assert client.get(f"{match}/player-tracking").json()["solve"] == {
            "state": "solving",
            "solved_segments": 1,
            "total_segments": 2,
            "error": None,
        }

        solves.release.set()
        solved = _solved_frames(client, match, WINDOW)
        assert solved["solve"] == "idle"
        assert solved["frames"][12]["detections"]
        assert client.get(f"{match}/player-tracking").json()["solve"] == {
            "state": "idle",
            "solved_segments": 2,
            "total_segments": 2,
            "error": None,
        }


def test_an_edit_during_a_solve_leaves_only_the_newest_solve_cached(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    with _layer1_tracked(tmp_path) as (client, match, roster, db):
        solves = _GatedSolves(monkeypatch)
        assert client.get(f"{match}/player-tracking/frames", params=WINDOW).json()["solve"] == (
            "solving"
        )
        solves.wait_started()

        near_end = [{"effective_from_frame": 0, "near_team_id": str(roster.team_b_id)}]
        assert client.put(f"{match}/team-ends", json=near_end).status_code == 200
        assert client.get(f"{match}/player-tracking/frames", params=WINDOW).json()["solve"] == (
            "solving"
        )
        solves.wait_started()

        solves.release.set()
        solved = _solved_frames(client, match, WINDOW)

    assert solved["solve"] == "idle"
    assert {frame["near_team_id"] for frame in solved["frames"]} == {str(roster.team_b_id)}
    assert len(list(default_player_cache_dir(db).glob("l2_*.npz"))) == 1


def test_a_failed_solve_is_reported_and_only_an_edit_starts_another(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = 0

    def fails_first(**kwargs: Any) -> Any:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise RuntimeError("court solve failed")
        return solve_match_tracking(**kwargs)

    _solve_on_server_threads(monkeypatch)
    monkeypatch.setattr("pb_tokei.player_tracking.solve_match_tracking", fails_first)
    with _layer1_tracked(tmp_path) as (client, match, roster, _db):
        assert client.get(f"{match}/player-tracking/frames", params=WINDOW).json()["solve"] == (
            "solving"
        )
        assert _settled_solve(client, match) == {
            "state": "error",
            "solved_segments": 0,
            "total_segments": 2,
            "error": "court solve failed",
        }
        assert client.get(f"{match}/player-tracking/frames", params=WINDOW).json()["solve"] == (
            "error"
        )
        assert calls == 1

        near_end = [{"effective_from_frame": 0, "near_team_id": str(roster.team_a_id)}]
        assert client.put(f"{match}/team-ends", json=near_end).status_code == 200
        assert _solved_frames(client, match, WINDOW)["solve"] == "idle"
        assert _settled_solve(client, match)["state"] == "idle"
        assert calls == 2


def test_retrying_a_failed_solve_starts_another_for_the_same_inputs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = 0

    def fails_first(**kwargs: Any) -> Any:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise RuntimeError("court solve failed")
        return solve_match_tracking(**kwargs)

    _solve_on_server_threads(monkeypatch)
    monkeypatch.setattr("pb_tokei.player_tracking.solve_match_tracking", fails_first)
    with _layer1_tracked(tmp_path) as (client, match, _roster, _db):
        client.get(f"{match}/player-tracking/frames", params=WINDOW)
        assert _settled_solve(client, match)["state"] == "error"

        retried = client.post(f"{match}/player-tracking/solve/retry")
        assert retried.status_code == 200
        assert retried.json()["solve"]["state"] in ("solving", "idle")
        assert _settled_solve(client, match)["state"] == "idle"
        assert _solved_frames(client, match, WINDOW)["solve"] == "idle"
        assert calls == 2

        assert client.post(f"{match}/player-tracking/solve/retry").json()["solve"]["state"] == (
            "idle"
        )
        assert calls == 2


def test_a_retry_while_the_solve_runs_starts_no_other(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    with _layer1_tracked(tmp_path) as (client, match, _roster, _db):
        solves = _GatedSolves(monkeypatch)
        client.get(f"{match}/player-tracking/frames", params=WINDOW)
        solves.wait_started()

        assert client.post(f"{match}/player-tracking/solve/retry").json()["solve"]["state"] == (
            "solving"
        )
        solves.release.set()
        assert _settled_solve(client, match)["state"] == "idle"
        assert not solves.wait_started_within(0.2)


def test_a_retry_that_fails_again_can_be_retried(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = 0

    def fails_twice(**kwargs: Any) -> Any:
        nonlocal calls
        calls += 1
        if calls <= 2:
            raise RuntimeError(f"court solve failed {calls}")
        return solve_match_tracking(**kwargs)

    _solve_on_server_threads(monkeypatch)
    monkeypatch.setattr("pb_tokei.player_tracking.solve_match_tracking", fails_twice)
    with _layer1_tracked(tmp_path) as (client, match, _roster, _db):
        client.get(f"{match}/player-tracking/frames", params=WINDOW)
        assert _settled_solve(client, match)["error"] == "court solve failed 1"

        client.post(f"{match}/player-tracking/solve/retry")
        assert _settled_solve(client, match)["error"] == "court solve failed 2"
        assert client.get(f"{match}/player-tracking/frames", params=WINDOW).json()["solve"] == (
            "error"
        )
        assert calls == 2

        client.post(f"{match}/player-tracking/solve/retry")
        assert _settled_solve(client, match)["state"] == "idle"
        assert calls == 3


def test_an_unreadable_layer1_file_fails_the_solve_and_caches_nothing(tmp_path: Path) -> None:
    with _layer1_tracked(tmp_path) as (client, match, _roster, db):
        cache_dir = default_player_cache_dir(db)
        corrupt = sorted(cache_dir.glob("l1_*.npz"))[0]
        corrupt.write_bytes(b"not an npz")

        assert client.get(f"{match}/player-tracking/frames", params=WINDOW).json()["solve"] == (
            "solving"
        )
        solve = _settled_solve(client, match)

    assert solve["state"] == "error"
    assert "can't be read" in solve["error"]
    assert not list(cache_dir.glob("l2_*.npz"))


def test_deleting_a_match_cancels_its_solve_and_caches_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    with _layer1_tracked(tmp_path) as (client, match, _roster, db):
        solves = _GatedSolves(monkeypatch)
        assert client.get(f"{match}/player-tracking/frames", params=WINDOW).json()["solve"] == (
            "solving"
        )
        solves.wait_started()

        assert client.delete(match).status_code == 200
        solves.release.set()
        # Shutting the app down cancels every solve, so wait for this one to end first.
        for thread in threading.enumerate():
            if thread.name == "layer2-solve":
                thread.join(timeout=10)

        assert not list(default_player_cache_dir(db).glob("l2_*.npz"))


def test_a_solve_that_cannot_be_cached_reports_why_and_keeps_the_last_result(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _solve_on_server_threads(monkeypatch)
    write_layer2 = PlayerTrackingCache.write_layer2
    writes: list[str] = []
    disk_full = False

    def write_unless_full(self: PlayerTrackingCache, key: str, payload: bytes) -> None:
        writes.append(key)
        if disk_full:
            raise OSError("disk full")
        write_layer2(self, key, payload)

    monkeypatch.setattr(PlayerTrackingCache, "write_layer2", write_unless_full)
    with _layer1_tracked(tmp_path) as (client, match, roster, _db):
        solved = _solved_frames(client, match, WINDOW)
        assert solved["solve"] == "idle"

        disk_full = True
        near_end = [{"effective_from_frame": 0, "near_team_id": str(roster.team_b_id)}]
        assert client.put(f"{match}/team-ends", json=near_end).status_code == 200
        assert client.get(f"{match}/player-tracking/frames", params=WINDOW).json()["solve"] == (
            "solving"
        )
        solve = _settled_solve(client, match)
        assert (solve["state"], solve["error"]) == ("error", "disk full")

        failed = client.get(f"{match}/player-tracking/frames", params=WINDOW).json()
        assert failed["solve"] == "error"
        assert failed["frames"] == solved["frames"]
        assert len(writes) == 2


class _FailingCache(PlayerTrackingCache):
    def solve_layer2(self, inputs: Layer2Inputs, **_kwargs: Any) -> MatchPlayerTracking:
        raise RuntimeError("court solve failed in the child")


def _small_layer2_inputs(cache: PlayerTrackingCache) -> Layer2Inputs:
    _, _, _, roster = _make_roster()
    segments = [PlaySegment(start, start + 12, CameraView.MAIN) for start in (0, 20)]
    calibrations = [Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))]
    mapping = CourtMapping(segments, calibrations)
    return cache.layer2_inputs(None, roster, segments, calibrations, mapping, None, [], [])


def test_a_cancelled_solve_stops_its_child_process(tmp_path: Path) -> None:
    cache = PlayerTrackingCache(tmp_path / "cache")
    cancel = threading.Event()
    cancel.set()
    with pytest.raises(PlayerTrackingCancelledError):
        solve_in_child_process(
            cache, _small_layer2_inputs(cache), on_progress=lambda *_: None, cancel=cancel
        )
    assert not [child for child in multiprocessing.active_children() if child.is_alive()]


def test_a_solve_that_fails_in_its_child_process_raises_its_message(tmp_path: Path) -> None:
    cache = _FailingCache(tmp_path / "cache")
    with pytest.raises(RuntimeError, match="court solve failed in the child"):
        solve_in_child_process(
            cache,
            _small_layer2_inputs(cache),
            on_progress=lambda *_: None,
            cancel=threading.Event(),
        )


class _ExitingCache(PlayerTrackingCache):
    def solve_layer2(self, inputs: Layer2Inputs, **_kwargs: Any) -> MatchPlayerTracking:
        os._exit(3)


def test_a_child_process_that_dies_without_a_result_raises_its_exit_code(tmp_path: Path) -> None:
    cache = _ExitingCache(tmp_path / "cache")
    with pytest.raises(RuntimeError, match="exited with code 3"):
        solve_in_child_process(
            cache,
            _small_layer2_inputs(cache),
            on_progress=lambda *_: None,
            cancel=threading.Event(),
        )


def test_the_solve_reports_progress_in_play_segments_and_stops_when_cancelled() -> None:
    _, _, _, roster = _make_roster()
    segments = [PlaySegment(start, start + 12, CameraView.MAIN) for start in (0, 20, 40)]
    mapping = CourtMapping(segments, [Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))])
    reports: list[tuple[int, int]] = []
    solve_match_tracking(
        roster=roster,
        segments=segments,
        layer1_by_segment={},
        court_mapping=mapping,
        on_progress=lambda solved, total: reports.append((solved, total)),
    )
    assert reports == sorted(reports)
    assert reports[-1] == (3, 3)
    assert {total for _solved, total in reports} == {3}

    cancel = threading.Event()
    cancel.set()
    with pytest.raises(PlayerTrackingCancelledError):
        solve_match_tracking(
            roster=roster,
            segments=segments,
            layer1_by_segment={},
            court_mapping=mapping,
            cancel=cancel,
        )


def test_partial_layer1_decode_raises_and_is_not_cached(tmp_path: Path) -> None:
    """A truncated video decode raises PlayerTrackingError and is never cached as complete."""
    video = tmp_path / "short.60fps.mp4"
    _write_dummy_video(video, n_frames=8)
    seg = PlaySegment(0, 20, CameraView.MAIN)
    cache = PlayerTrackingCache(tmp_path / "cache", detector_model="fake-d", pose_model="fake-p")
    backend = _FakeVisionBackend(detector_model="fake-d", pose_model="fake-p")

    with pytest.raises(PlayerTrackingError, match="failed to decode|ended early"):
        cache.get_or_extract_layer1(video, video_sha256(video), seg, backend)
    assert not cache.has(video_sha256(video), seg)


def test_player_tracking_queue_orders_and_cancels_across_matches(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db, match_id, _roster, video = _setup_api_match(tmp_path)
    other_match = MatchId(new_id())
    _write_dummy_video(video, n_frames=100)
    with RallyLog.open(db) as log:
        log.save_match(
            replace(
                log.load_match(match_id),
                id=other_match,
                play_segments=(
                    PlaySegment(84, 89, CameraView.MAIN),
                    PlaySegment(92, 99, CameraView.MAIN),
                ),
            )
        )
        log.replace_play_segments(
            match_id,
            [
                PlaySegment(0, 68, CameraView.MAIN),
                PlaySegment(71, 76, CameraView.MAIN),
                PlaySegment(78, 82, CameraView.MAIN),
            ],
        )

    backend = _BlockingVisionBackend()
    extracted: list[int] = []
    run = players.run_vision_task

    def record_extract(request: VisionTaskRequest, video_path: Path, **kwargs):
        extracted.append(request.start_frame)
        return run(request, video_path, **kwargs)

    monkeypatch.setattr(players, "run_vision_task", record_extract)

    static = tmp_path / "static"
    static.mkdir()
    app = create_app(db, static_dir=static, player_backend_factory=lambda _pref: backend)
    own = f"/api/matches/{match_id}/player-tracking"
    other = f"/api/matches/{other_match}/player-tracking"
    first = {"start_frame": 0, "end_frame": 68, "camera_view": "main"}
    last_own = {"start_frame": 78, "end_frame": 82, "camera_view": "main"}

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        try:
            assert client.post(f"{own}/track", json={"segments": [first]}).status_code == 200
            assert backend.started.wait(timeout=5)
            assert client.post(f"{own}/track", json={"priority_frame": 80}).status_code == 200
            assert client.post(f"{other}/track").status_code == 200
            initial = client.get(own).json()
            assert [item["start_frame"] for item in initial["queue"]] == [0, 78, 71, 84, 92]
            assert [item["status"] for item in initial["queue"]] == ["running"] + ["queued"] * 4
            running, own_last, _own_middle, other_first, other_last = [
                item["id"] for item in initial["queue"]
            ]

            assert client.post(f"{own}/{running}/reorder", json={}).status_code == 409
            assert (
                client.post(f"{own}/{own_last}/reorder", json={"relative_to": running}).status_code
                == 409
            )
            assert client.post(f"{other}/{running}/cancel").status_code == 404
            assert client.post(f"{other}/{own_last}/reorder", json={}).status_code == 404
            unchanged = client.post(
                f"{own}/{own_last}/reorder", json={"relative_to": own_last}
            ).json()
            assert unchanged["queue"] == initial["queue"]
            assert client.post(f"{other}/{other_last}/reorder", json={}).status_code == 200
            moved = client.post(
                f"{own}/{own_last}/reorder",
                json={"relative_to": other_first, "placement": "after"},
            ).json()
            assert [item["start_frame"] for item in moved["queue"]] == [0, 92, 71, 84, 78]

            cancelled = client.post(f"{other}/{other_first}/cancel").json()
            assert [span["status"] for span in cancelled["spans"]] == ["cancelled", "queued"]
            cancelling = client.post(f"{own}/{running}/cancel").json()
            assert cancelling["spans"][0]["cancelling"]
            assert [item["start_frame"] for item in cancelling["queue"]] == [0, 92, 71, 78]
        finally:
            backend.release.set()

        own_result = client.post(f"{own}/track", json={"segments": [last_own], "wait": True}).json()
        assert [span["status"] for span in own_result["spans"]] == ["cancelled", "done", "done"]
        assert [span["tracked"] for span in own_result["spans"]] == [False, True, True]
        assert own_result["queue"] == []
        assert [span["status"] for span in client.get(other).json()["spans"]] == [
            "cancelled",
            "done",
        ]
        assert extracted == [0, 92, 71, 78]
        assert backend.batch_sizes[0] == 16
        assert (
            len(backend.batch_sizes) == 4
        )  # The cancelled segment made only its first batch call.

        retried = client.post(f"{own}/track", json={"segments": [first], "wait": True}).json()
        assert [span["status"] for span in retried["spans"]] == ["done", "done", "done"]
        assert retried["spans"][0]["item_id"] != running

    # A fresh server sees the cache without any in-memory item history.
    fresh = create_app(
        db, static_dir=static, player_backend_factory=lambda _pref: _FakeVisionBackend()
    )
    with TestClient(fresh, base_url=LOCAL) as client:
        status = client.get(own).json()
        assert status["queue"] == []
        assert [(span["status"], span["item_id"]) for span in status["spans"]] == [
            ("done", None)
        ] * 3


def test_track_now_moves_new_and_waiting_segments_ahead_of_waiting_work(tmp_path: Path) -> None:
    db, match_id, _roster, _video = _setup_api_match(tmp_path)
    backend = _BlockingVisionBackend()
    static = tmp_path / "static"
    static.mkdir()
    app = create_app(db, static_dir=static, player_backend_factory=lambda _pref: backend)
    match = f"/api/matches/{match_id}"
    endpoint = f"{match}/player-tracking"
    running, waiting, urgent = [
        {"start_frame": start, "end_frame": start + 7, "camera_view": "main"}
        for start in (0, 10, 20)
    ]

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        try:
            assert client.put(f"{match}/play-segments", json=[running, waiting, urgent]).is_success
            assert client.post(f"{endpoint}/track", json={"segments": [running]}).is_success
            assert backend.started.wait(timeout=5)
            initial = client.post(f"{endpoint}/track", json={"segments": [waiting]}).json()["queue"]

            enqueued = client.post(
                f"{endpoint}/track", json={"segments": [urgent], "front": True}
            ).json()["queue"]
            assert [item["start_frame"] for item in enqueued] == [0, 20, 10]
            assert enqueued[0] == initial[0] and enqueued[0]["status"] == "running"

            promoted = client.post(
                f"{endpoint}/track", json={"segments": [waiting], "front": True}
            ).json()["queue"]
            assert promoted == [initial[0], initial[1], enqueued[1]]
            assert (
                client.post(
                    f"{endpoint}/track", json={"segments": [running], "front": True}
                ).json()["queue"]
                == promoted
            )
        finally:
            backend.release.set()


def test_player_tracking_prepends_batch_in_request_order(tmp_path: Path) -> None:
    video = tmp_path / "batch.60fps.mp4"
    _write_dummy_video(video, n_frames=40)
    backend = _BlockingVisionBackend()
    service = players.PlayerTrackingService(
        tmp_path / "players",
        CameraMotionCache(tmp_path / "motion"),
        backend_factory=lambda _pref: backend,
    )
    match_id = MatchId(new_id())
    running, waiting, first, second, third = [
        PlaySegment(start, start + 5, CameraView.MAIN) for start in (0, 8, 16, 24, 32)
    ]
    batch = [third, first, second]
    segments = [running, waiting, first, second, third]
    try:
        service.enqueue(match_id, video, None, [running, waiting], device="auto")
        assert backend.started.wait(timeout=5)
        service.enqueue(match_id, video, None, batch, device="auto", front=True)

        queue = service.status(match_id, video, None, segments, set(segments)).queue
        assert [item.start_frame for item in queue] == [
            segment.start_frame for segment in [running, *batch, waiting]
        ]
        assert queue[0].status is players.TrackingItemState.RUNNING
    finally:
        backend.release.set()
        service.close()


def test_player_tracking_requires_current_mapped_segments(tmp_path: Path) -> None:
    db, match_id, _roster, video = _setup_api_match(tmp_path)
    static = tmp_path / "static"
    static.mkdir()
    app = create_app(
        db, static_dir=static, player_backend_factory=lambda _pref: _FakeVisionBackend()
    )
    match = f"/api/matches/{match_id}"
    endpoint = f"{match}/player-tracking"

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        segments = client.get(f"{match}/play-segments").json()
        unmapped = {**segments[1], "camera_view": "sideline"}
        assert client.put(f"{match}/play-segments", json=[segments[0], unmapped]).status_code == 200
        before = client.get(endpoint).json()
        assert [span["mapped"] for span in before["spans"]] == [True, False]
        assert (
            client.post(f"{endpoint}/track", headers={"Origin": "https://evil.test"}).status_code
            == 403
        )
        assert client.post(f"{endpoint}/track", json={"segments": [segments[1]]}).status_code == 422
        rejected = client.post(f"{endpoint}/track", json={"segments": [unmapped]})
        assert rejected.status_code == 422
        assert "working Calibration" in rejected.json()["detail"]
        done = client.post(f"{endpoint}/track", json={"wait": True}).json()
        assert [(span["mapped"], span["status"]) for span in done["spans"]] == [
            (True, "done"),
            (False, "pending"),
        ]
        video.unlink()
        no_video = client.post(f"{endpoint}/track")
        assert no_video.status_code == 422
        assert "Download and convert footage first" in no_video.json()["detail"]


def test_player_tracking_can_requeue_a_cancelling_segment(tmp_path: Path) -> None:
    db, match_id, _roster, _video = _setup_api_match(tmp_path)
    backend = _BlockingVisionBackend()
    static = tmp_path / "static"
    static.mkdir()
    app = create_app(db, static_dir=static, player_backend_factory=lambda _pref: backend)
    endpoint = f"/api/matches/{match_id}/player-tracking"

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        try:
            assert client.post(f"{endpoint}/track").status_code == 200
            assert backend.started.wait(timeout=5)
            running_id = client.get(endpoint).json()["queue"][0]["id"]
            cancelling = client.post(f"{endpoint}/{running_id}/cancel").json()
            assert cancelling["spans"][0]["cancelling"]

            retried = client.post(f"{endpoint}/track").json()
            assert [(item["start_frame"], item["status"]) for item in retried["queue"]] == [
                (20, "queued"),
                (0, "queued"),
            ]
            retry_id = retried["spans"][0]["item_id"]
            assert retry_id != running_id
        finally:
            backend.release.set()

        complete = client.post(f"{endpoint}/track", json={"wait": True}).json()
        assert complete["tracked_segments"] == 2
        assert complete["spans"][0]["status"] == "done"
        assert complete["spans"][0]["item_id"] == retry_id
        assert len(backend.batch_sizes) == 3


@pytest.mark.parametrize("split", [True, False], ids=["split", "change-camera-view"])
def test_player_tracking_edit_cancels_only_the_changed_segment(tmp_path: Path, split: bool) -> None:
    db, match_id, _roster, _video = _setup_api_match(tmp_path)
    backend = _BlockingVisionBackend()
    static = tmp_path / "static"
    static.mkdir()
    app = create_app(db, static_dir=static, player_backend_factory=lambda _pref: backend)
    match = f"/api/matches/{match_id}"
    endpoint = f"{match}/player-tracking"

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        try:
            first, second = client.get(f"{match}/play-segments").json()
            assert client.post(f"{endpoint}/track").status_code == 200
            assert backend.started.wait(timeout=5)
            changed = (
                [{**first, "end_frame": 6}, {**first, "start_frame": 7}]
                if split
                else [{**first, "camera_view": "sideline"}]
            )
            assert client.put(f"{match}/play-segments", json=[*changed, second]).status_code == 200
            status = client.get(endpoint).json()
            assert [span["status"] for span in status["spans"]] == ["pending"] * len(changed) + [
                "queued"
            ]
            assert [item["start_frame"] for item in status["queue"]] == [0, 20]
        finally:
            backend.release.set()

        complete = client.post(f"{endpoint}/track", json={"wait": True}).json()
        assert complete["tracked_segments"] == (3 if split else 1)
        assert client.put(f"{match}/play-segments", json=[first, second]).status_code == 200
        restored = client.get(endpoint).json()
        assert [span["status"] for span in restored["spans"]] == ["pending", "done"]


def test_player_tracking_continues_after_error_and_handles_http_404s(tmp_path: Path) -> None:
    db, match_id, _roster, _conv = _setup_api_match(tmp_path)

    class FailsFirstBatch(_FakeVisionBackend):
        def detect_batch(self, frames_bgr: Sequence[np.ndarray]) -> list[tuple[RawDetection, ...]]:
            detections = super().detect_batch(frames_bgr)
            if self.calls == len(frames_bgr):
                raise PlayerTrackingError("Simulated GPU out-of-memory")
            return detections

    static = tmp_path / "static"
    static.mkdir()
    (static / "index.html").write_text("<!doctype html>")
    backend = FailsFirstBatch()
    app = create_app(db, static_dir=static, player_backend_factory=lambda _pref: backend)
    client = TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL})

    failed = client.post(
        f"/api/matches/{match_id}/player-tracking/track", json={"wait": True}
    ).json()
    assert failed["status"] == "error"
    assert "Simulated GPU out-of-memory" in (failed["error"] or "")
    assert failed["tracked_segments"] == 1
    assert failed["queue"] == []
    assert [span["status"] for span in failed["spans"]] == ["error", "done"]
    assert "Simulated GPU out-of-memory" in failed["spans"][0]["error"]
    assert failed["spans"][1]["tracked"]

    # Unknown match_id returns 404 across all Player Tracking endpoints.
    missing = uuid4()
    assert client.get(f"/api/matches/{missing}/player-anchors").status_code == 404
    assert client.put(f"/api/matches/{missing}/player-anchors", json=[]).status_code == 404
    assert client.get(f"/api/matches/{missing}/team-ends").status_code == 404
    assert client.put(f"/api/matches/{missing}/team-ends", json=[]).status_code == 404
    assert client.get(f"/api/matches/{missing}/player-tracking").status_code == 404
    assert client.post(f"/api/matches/{missing}/player-tracking/track", json={}).status_code == 404
    assert (
        client.post(f"/api/matches/{missing}/player-tracking/{uuid4()}/cancel").status_code == 404
    )
    assert (
        client.get(
            f"/api/matches/{missing}/player-tracking/frames",
            params={"start_frame": 0, "end_frame": 10},
        ).status_code
        == 404
    )


def test_player_tracking_rally_log_switch_drains_old_worker(tmp_path: Path) -> None:
    db, match_id, _roster, video = _setup_api_match(tmp_path)
    next_dir = tmp_path / "next"
    next_dir.mkdir()
    next_db, next_match, _next_roster, _next_video = _setup_api_match(next_dir)
    backend = _BlockingVisionBackend()
    static = tmp_path / "static"
    static.mkdir()
    app = create_app(db, static_dir=static, player_backend_factory=lambda _pref: backend)
    old_log = app.state.rally_logs.current
    segment = PlaySegment(0, 16, CameraView.MAIN)
    waiting = PlaySegment(20, 36, CameraView.MAIN)
    endpoint = f"/api/matches/{match_id}/player-tracking"

    with (
        TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client,
        ThreadPoolExecutor() as executor,
    ):
        try:
            assert client.post(f"{endpoint}/track").status_code == 200
            assert backend.started.wait(timeout=5)
            (active,) = old_log.players._queues[ComputeBackend.LOCAL].running
            switch = executor.submit(client.post, "/api/rally-log", json={"path": str(next_db)})
            assert active.cancel.wait(timeout=5)
            assert not switch.done()
            assert app.state.rally_logs.current is old_log
            status = client.get(endpoint).json()
            assert status["spans"][0]["cancelling"]
            assert status["spans"][1]["status"] == "cancelled"
            assert client.post(f"{endpoint}/track").status_code == 409
        finally:
            backend.release.set()

        assert switch.result(timeout=5).json()["path"] == str(next_db)
        assert active.done.is_set()
        assert not old_log.players.cache.has(video_sha256(video), segment)
        assert not old_log.players.cache.has(video_sha256(video), waiting)
        assert client.get(f"/api/matches/{next_match}/player-tracking").json()["queue"] == []


def test_player_tracking_match_delete_cancels_its_items(tmp_path: Path) -> None:
    db, match_id, _roster, video = _setup_api_match(tmp_path)
    other_match = MatchId(new_id())
    with RallyLog.open(db) as log:
        log.save_match(replace(log.load_match(match_id), id=other_match, play_segments=()))
    backend = _BlockingVisionBackend()
    static = tmp_path / "static"
    static.mkdir()
    app = create_app(db, static_dir=static, player_backend_factory=lambda _pref: backend)
    match = f"/api/matches/{match_id}"
    service = app.state.rally_logs.current.players

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        try:
            assert client.post(f"{match}/player-tracking/track").status_code == 200
            assert backend.started.wait(timeout=5)
            (active,) = service._queues[ComputeBackend.LOCAL].running
            assert client.delete(match).status_code == 200
            assert active.cancel.is_set()
        finally:
            backend.release.set()

        assert active.done.wait(timeout=5)
        assert client.get(f"/api/matches/{other_match}/player-tracking").json()["queue"] == []
        assert (
            service.tracked_segments(
                video_sha256(video),
                [PlaySegment(0, 16, CameraView.MAIN), PlaySegment(20, 36, CameraView.MAIN)],
            )
            == 0
        )


def test_cli_track_command_runs_engine_and_handles_errors(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db, match_id, _roster, conv = _setup_api_match(tmp_path)
    fake_backend = _FakeVisionBackend(device=DeviceKind.CPU)

    code = main(
        ["track", str(match_id), "--db", str(db), "--device", "cpu"],
        player_backend=fake_backend,
    )
    assert code == 0
    out = capsys.readouterr().out
    assert "Tracked 2 Play Segments" in out
    assert "CPU" in out
    assert fake_backend.calls > 0
    with RallyLog.open(db) as log:
        assert log.get_match_summary(match_id).source_video_sha256 == video_sha256(conv)

    # Missing match returns exit code 1 with clear message.
    bad_code = main(
        ["track", str(uuid4()), "--db", str(db)],
        player_backend=fake_backend,
    )
    assert bad_code == 1
    assert "Match not found" in capsys.readouterr().err

    # Backend raising PlayerTrackingError returns exit code 1.
    class _FailingBackend(_FakeVisionBackend):
        def detect_batch(self, frames_bgr: Sequence[np.ndarray]) -> list[tuple[RawDetection, ...]]:
            raise PlayerTrackingError("Model download failed")

    # Clear Layer 1 cache so the failing backend actually runs.
    cache_dir = db.parent / ".pb-tokei-cache" / "player_tracking"
    for p in cache_dir.glob("l1_*.npz"):
        p.unlink()
    err_code = main(
        ["track", str(match_id), "--db", str(db), "--device", "cpu"],
        player_backend=_FailingBackend(device=DeviceKind.CPU),
    )
    assert err_code == 1
    assert "Model download failed" in capsys.readouterr().err

    # Match with no Play Segments returns exit code 1.
    with RallyLog.open(db) as log:
        log.replace_play_segments(match_id, ())
    no_seg_code = main(
        ["track", str(match_id), "--db", str(db), "--device", "cpu"],
        player_backend=fake_backend,
    )
    assert no_seg_code == 1
    assert "Play Segments" in capsys.readouterr().err

    # Match with missing video file returns exit code 1.
    with RallyLog.open(db) as log:
        log.replace_play_segments(match_id, (PlaySegment(0, 16, CameraView.MAIN),))
    conv.unlink()
    missing_vid_code = main(
        ["track", str(match_id), "--db", str(db), "--device", "cpu"],
        player_backend=fake_backend,
    )
    assert missing_vid_code == 1
    assert "video" in capsys.readouterr().err.lower()


def test_settled_inferred_certainty_during_brief_occlusion() -> None:
    """Brief occlusion (<= 30 frames) inside Frontcourt produces Inferred position & Settled."""
    _, _, _, roster = _make_roster()
    a1 = roster.team_a_players[0].id
    h = fit_landmarks(MAIN.clicks())
    assert h is not None
    seg = PlaySegment(0, 40, CameraView.MAIN)
    cal = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))
    mapping = CourtMapping([seg], [cal])
    samples = sample_frames_for_segment(0, 40, stride=4)

    dets: dict[int, tuple[RawDetection, ...]] = {}
    for f in samples:
        if f in (0, 4, 8, 28, 32, 36, 40):
            dets[f] = (_det_at_court(h, -3.0, -7.5, emb=_unit_emb(0)),)
        else:
            dets[f] = ()
    img = h.to_image(CourtPoint(-3.0, -7.5))
    assert img is not None
    tracking = solve_match_tracking(
        roster=roster,
        segments=[seg],
        layer1_by_segment={
            (0, 40): SegmentDetections(0, 40, 4, "d", "p", samples, dets, DeviceKind.CPU)
        },
        court_mapping=mapping,
        player_anchors=[PlayerAnchor(0, a1, AnchorKind.IDENTITY, img.x, max(0.0, img.y - 0.05))],
    )
    mid = positions_at(tracking, 20)[a1]
    assert mid.position.certainty is Certainty.INFERRED
    assert mid.settled == inferred(True)


def test_suppresses_same_person_partial_duplicate_and_prefers_cut_frame_tracklet() -> None:
    """Overlapping partial boxes on one Player don't spawn twin tracklets, and live cross-cut
    matching prefers a persistent tracklet present on the cut frame over a delayed 1-frame blip."""
    _, _, _, roster = _make_roster()
    a1 = roster.team_a_players[0].id
    h_main = fit_landmarks(MAIN.clicks())
    h_side = fit_landmarks(SIDELINE.clicks())
    assert h_main is not None and h_side is not None

    seg1 = PlaySegment(0, 16, CameraView.MAIN)
    seg2 = PlaySegment(17, 45, CameraView.SIDELINE)
    cals = [
        Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0)),
        Calibration(CameraView.SIDELINE, 17, 17, SIDELINE.placed(17)),
    ]
    mapping = CourtMapping([seg1, seg2], cals)

    # Seg 1: A1 stands at (-3, 10) with an extra lower-scoring ankle-less partial box overlapping
    # on frame 8 (simulating partial occlusion behind the net tape).
    s1_samples = sample_frames_for_segment(0, 16, stride=4)
    s1_dets: dict[int, tuple[RawDetection, ...]] = {}
    for f in s1_samples:
        full = _det_at_court(h_main, -3.0, 10.0, emb=_unit_emb(0), score=0.92)
        if f == 8:
            partial = _det_at_court(
                h_main,
                -2.9,
                9.2,
                emb=_unit_emb(0),
                ankles_visible=False,
                box_h=0.14,
                score=0.55,
            )
            s1_dets[f] = (full, partial)
        else:
            s1_dets[f] = (full,)

    # Seg 2: A1 continues on frame 17..45 at (-2.2, 11.5) (dist ~1.7 ft from (-3, 10)),
    # while a 1-frame blip appears 12 frames later (frame 29) slightly closer to (-3, 10)!
    s2_samples = sample_frames_for_segment(17, 45, stride=4)
    s2_dets: dict[int, tuple[RawDetection, ...]] = {}
    for f in s2_samples:
        real = _det_at_court(h_side, -2.2, 11.5, emb=_unit_emb(0), score=0.90)
        if f == 29:
            blip = _det_at_court(h_side, -3.1, 10.2, emb=_unit_emb(0), score=0.55)
            s2_dets[f] = (real, blip)
        else:
            s2_dets[f] = (real,)

    img = h_main.to_image(CourtPoint(-3.0, 10.0))
    assert img is not None
    tracking = solve_match_tracking(
        roster=roster,
        segments=[seg1, seg2],
        layer1_by_segment={
            (0, 16): SegmentDetections(0, 16, 4, "d", "p", s1_samples, s1_dets, DeviceKind.CPU),
            (17, 45): SegmentDetections(17, 45, 4, "d", "p", s2_samples, s2_dets, DeviceKind.CPU),
        },
        court_mapping=mapping,
        player_anchors=[PlayerAnchor(0, a1, AnchorKind.IDENTITY, img.x, max(0.0, img.y - 0.05))],
    )

    # Duplicate box on frame 8 was suppressed so only 1 kept detection remains.
    assert len(tracking.detections_at(8)) == 1
    # Cross-cut matched the persistent tracklet present on frame 17, keeping A1 tracked at frame 45.
    p17 = positions_at(tracking, 17)[a1].position.value
    p45 = positions_at(tracking, 45)[a1].position.value
    assert p17 is not None and p17.x == pytest.approx(-2.2, abs=0.2)
    assert p45 is not None and p45.x == pytest.approx(-2.2, abs=0.2)
