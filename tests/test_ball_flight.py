"""The ball's Flights, checked on synthetic rallies whose 3D truth is known.

The rallies are flown by a small physics step of their own and seen through a pinhole camera, so
nothing here shares code with the solver.
"""

from __future__ import annotations

import math
import threading
import time
from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from uuid import uuid4

import numpy as np
import pytest
from fastapi.testclient import TestClient
from test_calibration import MAIN, Camera
from test_player_tracking import _setup_api_match, _write_dummy_video

from pb_tokei.annotate import ball as annotate_ball
from pb_tokei.annotate import layer2 as annotate_layer2
from pb_tokei.annotate.app import create_app
from pb_tokei.annotate.ball import recorded_shots
from pb_tokei.annotate.games import games_from_domain
from pb_tokei.ball_flight import (
    BALL_FLIGHTS_METHOD_VERSION,
    BALL_FLIGHTS_PAYLOAD_VERSION,
    FORWARD_REACH_FT,
    SAME_RECORDED_EVENT_FRAMES,
    BallFlightEvent,
    BallFlightEventKind,
    BallFlightPoint,
    LikelyEvent,
    RecordedShot,
    SolvedBallFlights,
    _is_recorded,
    _solve_in_range,
    camera_centre,
    encode_ball_flights,
    solve_ball_flights,
)
from pb_tokei.ball_tracking import (
    BallTrackingCache,
    SolvedBallSegment,
    TrackedBallPoint,
    default_ball_cache_dir,
)
from pb_tokei.calibration import CourtMapping, Lens, fit_landmarks
from pb_tokei.camera_motion import CameraMotion, SpanMotion
from pb_tokei.convert import video_sha256
from pb_tokei.player_tracking import FrameDetectionView, FramePlayerState, TrackedPlayerState
from pb_tokei.player_vision import DeviceKind
from pb_tokei.rally_log import (
    BROADCAST_FPS,
    UNKNOWN,
    Calibration,
    CameraView,
    ContactKind,
    CourtPoint,
    Game,
    ImagePoint,
    MatchRoster,
    PlacedLandmark,
    PlayerId,
    PlaySegment,
    Rally,
    RallyLog,
    Shot,
    inferred,
    new_id,
    observed,
)
from pb_tokei.vision_tasks.ball import (
    DEFAULT_BALL_MODEL_ID,
    BallPoint,
    SegmentBall,
    encode_payload,
)

LOCAL = "http://127.0.0.1"
FRAME = np.array([1920.0, 1080.0])

# As low and close as broadcast Main Views get: 11 ft up, 13 ft behind the baseline.
LOW = Camera(position=(1, -35, 11), target=(0, -11, 0), fov=72)
# Where the demo Match's Sideline View camera stands: beside the net, 11 ft off the left sideline.
BESIDE = Camera(position=(-21.3, 0.5, 9.3), target=(4, 0, 0), fov=90)
SEGMENT_START = 1_000

CONTACT, BOUNCE = BallFlightEventKind.CONTACT, BallFlightEventKind.BOUNCE
NEAR, FAR, NEAR_PARTNER, FAR_PARTNER = (PlayerId(new_id()) for _ in range(4))
type Point3 = tuple[float, float, float]


# --- Synthetic rallies --------------------------------------------------------------------

FLOOR = 0.121
RALLY: tuple[tuple[int, BallFlightEventKind, Point3], ...] = (
    (30, CONTACT, (5, -23, 2.5)),  # Serve
    (88, BOUNCE, (-5, 16, FLOOR)),
    (110, CONTACT, (-6, 23, 3)),  # Return
    (170, BOUNCE, (3, -15, FLOOR)),
    (192, CONTACT, (4, -22, 2.5)),  # Third Shot, a lob over the camera's height
    (294, BOUNCE, (-3, 17, FLOOR)),
    (318, CONTACT, (-3, 23, 3.5)),
    (366, CONTACT, (2, -9, 3)),  # Volleys
    (398, CONTACT, (-3, 9, 2.8)),
    (432, CONTACT, (3, -8, 2.5)),
)
RALLY_FRAMES = 470


def _drag_flight(position: np.ndarray, velocity: np.ndarray, frames: int) -> np.ndarray:
    """The ball on each frame of a free flight, stepped 8 times a frame."""
    dt = 1 / BROADCAST_FPS / 8
    path = [position]
    for _ in range(frames):
        for _ in range(8):
            middle = velocity + dt / 2 * _acceleration(velocity)
            position, velocity = position + dt * middle, velocity + dt * _acceleration(middle)
        path.append(position)
    return np.array(path)


def _acceleration(velocity: np.ndarray) -> np.ndarray:
    return np.array([0, 0, -32.174]) - 0.0121 * np.linalg.norm(velocity) * velocity


def _fly(start: Point3, end: Point3, frames: int) -> np.ndarray:
    """The flight that takes `frames` from one point to another, aimed by trial."""
    a, b, duration = np.array(start, float), np.array(end, float), frames / BROADCAST_FPS
    velocity = (b - a) / duration + [0, 0, 32.174 * duration / 2]
    for _ in range(12):
        path = _drag_flight(a, velocity, frames)
        velocity = velocity + (b - path[-1]) / duration
    return path


def _rally_truth() -> np.ndarray:
    """The ball's `(N, 3)` position on each frame of `RALLY`, NaN outside it."""
    truth = np.full((RALLY_FRAMES, 3), np.nan)
    for (start, _, a), (end, _, b) in zip(RALLY, RALLY[1:], strict=False):
        truth[start : end + 1] = _fly(a, b, end - start)
    return truth


TRUTH = _rally_truth()


def _seen_by(camera: Camera, points: np.ndarray) -> np.ndarray:
    """Normalised image points of `(N, 3)` court points, which may be in the air."""
    x, y, depth = camera.rotation @ (points - camera.eye).T
    return np.column_stack([x, y]) * camera.focal / depth[:, None] / FRAME + 0.5


def _track(image: np.ndarray, start_frame: int = SEGMENT_START) -> SolvedBallSegment:
    return SolvedBallSegment(
        start_frame,
        start_frame + len(image) - 1,
        tuple(
            TrackedBallPoint(float(x), float(y), 0.9, False, None, 1) if math.isfinite(x) else None
            for x, y in image
        ),
    )


def _noisy(image: np.ndarray, seed: int = 0, pixels: float = 1.5) -> np.ndarray:
    return image + np.random.default_rng(seed).normal(0, pixels, image.shape) / FRAME


def _in_shot(image: np.ndarray) -> np.ndarray:
    """The image points, NaN where the ball is outside the frame."""
    return np.where(((image >= 0) & (image <= 1)).all(axis=1, keepdims=True), image, np.nan)


def _mapping(
    camera: Camera, motion: CameraMotion | None = None, view: CameraView = CameraView.MAIN
) -> CourtMapping:
    segment = PlaySegment(SEGMENT_START, SEGMENT_START + RALLY_FRAMES - 1, view)
    calibration = Calibration(view, 0, SEGMENT_START, camera.placed(SEGMENT_START))
    return CourtMapping((segment,), (calibration,), camera_motion=motion)


@dataclass(frozen=True)
class _Players:
    """All four Players, each hitter standing 1.5 ft beside their next or last contact. The
    `unassigned` ones are only detections, as Players with no anchor are. The `unseen` ones are
    missing, and the `moved` ones stand elsewhere all along. `boxes` in the picture never move."""

    unassigned: frozenset[PlayerId] = frozenset()
    unseen: frozenset[PlayerId] = frozenset()
    moved: Mapping[PlayerId, CourtPoint] = field(default_factory=dict)
    boxes: Mapping[PlayerId, tuple[float, float, float, float]] = field(default_factory=dict)

    def frame_state(self, frame: int) -> FramePlayerState:
        at: dict[PlayerId, CourtPoint] = {}
        for hitter, partner, side in ((NEAR, NEAR_PARTNER, -1), (FAR, FAR_PARTNER, 1)):
            hits = [(f, p) for f, kind, p in RALLY if kind is CONTACT and p[1] * side > 0]
            frames = [SEGMENT_START + f for f, _ in hits]
            x = float(np.interp(frame, frames, [p[0] + 1.5 for _, p in hits]))
            y = float(np.interp(frame, frames, [p[1] for _, p in hits]))
            at[hitter], at[partner] = CourtPoint(x, y), CourtPoint(-7.0 * np.sign(x), 15.0 * side)
        at = {p: point for p, point in {**at, **self.moved}.items() if p not in self.unseen}
        return FramePlayerState(
            frame=frame,
            players={
                p: TrackedPlayerState(p, observed(point), None, UNKNOWN, bbox=self.boxes.get(p))
                for p, point in at.items()
                if p not in self.unassigned
            },
            detections=tuple(
                FrameDetectionView(
                    0.4, 0.4, 0.5, 0.5, 0.45, 0.5, 0.9, True, False, at[p].x, at[p].y
                )
                for p in at
                if p in self.unassigned
            ),
            near_team_id=None,
        )


def _solve(
    image: np.ndarray,
    camera: Camera = LOW,
    recorded: Sequence[RecordedShot] = (),
    players: _Players | None = None,
    repeated_frames: Collection[int] = (),
    likely: Sequence[LikelyEvent] | None = None,
) -> SolvedBallFlights:
    return solve_ball_flights(
        _track(image),
        _mapping(camera),
        players or _Players(),
        recorded=recorded,
        repeated_frames=repeated_frames,
        likely=likely,
    )


def _offsets(flights: SolvedBallFlights, kind: BallFlightEventKind) -> list[int]:
    return [e.frame - SEGMENT_START for e in flights.events if e.kind is kind]


def _ground_errors(flights: SolvedBallFlights) -> tuple[np.ndarray, np.ndarray]:
    """The true and the claimed error of each point shown during the rally."""
    during = [p for p in flights.points if np.isfinite(TRUTH[p.frame - SEGMENT_START, 0])]
    off = [math.dist((p.x, p.y), TRUTH[p.frame - SEGMENT_START, :2]) for p in during]
    return np.array(off), np.array([p.error_ft for p in during])


@pytest.fixture(scope="module")
def clean_image() -> np.ndarray:
    return _noisy(_seen_by(LOW, TRUTH))


@pytest.fixture(scope="module")
def clean(clean_image: np.ndarray) -> SolvedBallFlights:
    return _solve(clean_image)


# --- The camera ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "camera", [LOW, MAIN, BESIDE, Camera(position=(-9, -60, 32), target=(1, 0, 0), fov=35)]
)
def test_camera_centre_is_recovered_from_the_court_homography(camera: Camera) -> None:
    homography = fit_landmarks(camera.clicks())
    assert homography is not None
    centre = camera_centre(homography)
    assert centre is not None
    assert (centre.x, centre.y, centre.height) == pytest.approx(tuple(camera.eye), abs=0.05)


@pytest.mark.parametrize(
    "camera",
    [
        pytest.param(Camera((0, -40, 2), (0, 0, 0), 60), id="too low"),
        pytest.param(Camera((-30, 0, 2), (0, 0, 0), 80), id="too low beside the court"),
        pytest.param(Camera((0, -300, 200), (0, 0, 0), 10), id="too high"),
        pytest.param(Camera((2, -4, 40), (0, 0, 0), 70), id="over the court"),
    ],
)
def test_a_camera_that_cannot_be_real_gives_no_flights(camera: Camera) -> None:
    homography = fit_landmarks(camera.clicks())
    assert homography is not None
    assert camera_centre(homography) is None

    flights = _solve(_seen_by(camera, TRUTH), camera)
    assert (flights.points, flights.events) == ((), ())


# --- Following a rally --------------------------------------------------------------------


def test_a_rally_is_followed_over_the_court_with_its_height(clean: SolvedBallFlights) -> None:
    off, _ = _ground_errors(clean)
    height_off = [
        abs(p.height - TRUTH[p.frame - SEGMENT_START, 2])
        for p in clean.points
        if np.isfinite(TRUTH[p.frame - SEGMENT_START, 2])
    ]
    in_play = RALLY[-1][0] - RALLY[0][0] + 1
    assert len(off) > 0.9 * in_play
    assert np.percentile(off, [50, 90]) == pytest.approx([0, 0], abs=1.5)
    assert np.percentile(height_off, 90) < 0.6


def test_contacts_and_bounces_are_found_with_their_hitters(clean: SolvedBallFlights) -> None:
    assert [e.kind for e in clean.events] == [kind for _, kind, _ in RALLY]
    assert [e.frame - SEGMENT_START for e in clean.events] == pytest.approx(
        [frame for frame, _, _ in RALLY], abs=3
    )
    assert [e.hitter_id for e in clean.events] == [
        None if kind is BOUNCE else NEAR if y < 0 else FAR for _, kind, (_, y, _) in RALLY
    ]
    assert not any(e.recorded for e in clean.events)


def test_a_rally_is_followed_from_the_sideline_view() -> None:
    image = _in_shot(_noisy(_seen_by(BESIDE, TRUTH)))
    in_shot = int(np.isfinite(image[:, 0]).sum())
    assert in_shot < 0.9 * np.isfinite(TRUTH[:, 0]).sum()  # The far ends are out of shot.

    flights = solve_ball_flights(
        _track(image), _mapping(BESIDE, view=CameraView.SIDELINE), _Players()
    )

    off, _ = _ground_errors(flights)
    assert len(off) > 0.85 * in_shot
    assert np.median(off) < 0.5
    assert np.percentile(off, 90) < 2.5
    assert [e.kind for e in flights.events] == [kind for _, kind, _ in RALLY]
    assert [e.frame - SEGMENT_START for e in flights.events] == pytest.approx(
        [frame for frame, _, _ in RALLY], abs=5
    )
    assert [e.hitter_id for e in flights.events] == [
        None if kind is BOUNCE else NEAR if y < 0 else FAR for _, kind, (_, y, _) in RALLY
    ]


def test_from_beside_the_court_the_picture_tells_partners_apart() -> None:
    contact, _, _ = RALLY[7]
    image = _in_shot(_noisy(_seen_by(BESIDE, TRUTH)))
    x, y = image[contact].tolist()
    # The hitter lunges, so only their arm, and so their box, is at the ball. Their partner's feet
    # are nearer its line of sight.
    moved = {NEAR: CourtPoint(6, -12.5), NEAR_PARTNER: CourtPoint(0, -9.5)}
    lunge = {NEAR: (x - 0.02, y - 0.1, x + 0.1, y + 0.1)}

    def hitter(players: _Players) -> PlayerId | None:
        events = _solve(image, BESIDE, players=players).events
        return next(e.hitter_id for e in events if abs(e.frame - SEGMENT_START - contact) <= 2)

    assert hitter(_Players(moved=moved)) == NEAR_PARTNER
    assert hitter(_Players(moved=moved, boxes=lunge)) == NEAR


def test_a_ball_above_the_camera_is_still_placed(clean: SolvedBallFlights) -> None:
    above = [p for p in clean.points if TRUTH[p.frame - SEGMENT_START, 2] > LOW.eye[2] + 0.5]
    assert len(above) > 15
    for point in above:
        x, y, z = TRUTH[point.frame - SEGMENT_START]
        assert math.dist((point.x, point.y), (x, y)) < 2.5
        assert point.height == pytest.approx(z, abs=1)


def test_a_player_without_an_anchor_still_makes_contacts_but_has_no_name(
    clean_image: np.ndarray,
) -> None:
    flights = _solve(clean_image, players=_Players(unassigned=frozenset({FAR})))
    far = [e for e in flights.events if e.kind is CONTACT and e.point.y > 0]
    assert len(far) == 3
    assert {e.hitter_id for e in far} == {None}


def test_gaps_and_decoys_do_not_give_confident_wrong_positions(clean_image: np.ndarray) -> None:
    rng = np.random.default_rng(7)
    image = clean_image.copy()
    image[rng.random(len(image)) < 0.1] = np.nan
    for start in (70, 215, 375):  # Lost behind a Player.
        image[start : start + 12] = np.nan
    for start in (62, 140, 240, 340):  # A decoy 80 px away, for a few frames.
        angle = rng.uniform(0, 2 * math.pi)
        image[start : start + 3] += 80 * np.array([math.cos(angle), math.sin(angle)]) / FRAME

    off, claimed = _ground_errors(_solve(image))

    assert len(off) > 300
    assert np.mean(off <= 2 * claimed) > 0.95
    assert np.percentile(off[claimed < 2], 90) < 1.5


@pytest.mark.parametrize("camera", [LOW, BESIDE])
def test_footage_that_shows_each_picture_twice_is_followed_as_closely(camera: Camera) -> None:
    pictures = _in_shot(_noisy(_seen_by(camera, TRUTH)))
    image = pictures[np.arange(RALLY_FRAMES) // 2 * 2]
    repeats = range(SEGMENT_START + 1, SEGMENT_START + RALLY_FRAMES, 2)
    flights = _solve(image, camera, repeated_frames=repeats)

    off, claimed = _ground_errors(flights)
    assert len(off) > 0.85 * (RALLY[-1][0] - RALLY[0][0] + 1)
    assert np.percentile(off, 50) < 0.5
    assert np.mean(off <= 2 * claimed) > 0.95


@pytest.mark.parametrize("camera", [LOW, BESIDE])
def test_events_between_two_frames_do_not_move_the_ball(camera: Camera) -> None:
    between = (TRUTH[:-1] + TRUTH[1:]) / 2
    flights = _solve(_in_shot(_noisy(_seen_by(camera, between))), camera)

    truth = {f + SEGMENT_START: xyz for f, xyz in enumerate(between) if np.isfinite(xyz[0])}
    off = [math.dist((p.x, p.y), truth[p.frame][:2]) for p in flights.points if p.frame in truth]
    assert len(off) > 0.9 * len(truth)
    assert np.percentile(off, [50, 90]) == pytest.approx([0, 0], abs=1.2)
    assert np.median(off) < 0.3


def test_topspin_does_not_move_a_flight_off_its_court_position() -> None:
    start, end, frames = (-6.0, -21.0, 2.5), (5.0, 16.0, FLOOR), 60
    duration = frames / BROADCAST_FPS
    elapsed = np.arange(frames + 1)[:, None] * duration / frames
    path = _fly(start, end, frames)
    path += np.array([0, 0, -10]) / 2 * elapsed * (elapsed - duration)
    # The hit after the bounce ends the Flight where it lands.
    ball = np.concatenate([path, _fly(end, (6, 22, 3), 24)[1:]])
    flights = _solve(_noisy(_seen_by(LOW, ball)), players=_Players(unseen=frozenset({NEAR, FAR})))

    shown = {p.frame - SEGMENT_START: p for p in flights.points}
    seen = [f for f in range(5, frames) if f in shown]
    assert len(seen) > 0.9 * (frames - 5)
    assert np.median([math.dist((shown[f].x, shown[f].y), path[f, :2]) for f in seen]) < 1.5


def test_detections_that_follow_no_ball_give_no_flights() -> None:
    noise = np.random.default_rng(3).uniform(0.1, 0.9, (RALLY_FRAMES, 2))
    flights = _solve(noise)
    assert (flights.points, flights.events) == ((), ())


def test_no_detections_or_no_calibration_give_no_flights(clean_image: np.ndarray) -> None:
    unseen = _solve(np.full((RALLY_FRAMES, 2), np.nan))
    assert (unseen.points, unseen.events) == ((), ())
    assert (unseen.start_frame, unseen.end_frame) == (
        SEGMENT_START,
        SEGMENT_START + RALLY_FRAMES - 1,
    )

    segment = PlaySegment(SEGMENT_START, SEGMENT_START + RALLY_FRAMES - 1, CameraView.MAIN)
    unmapped = solve_ball_flights(_track(clean_image), CourtMapping((segment,), ()), _Players())
    assert (unmapped.points, unmapped.events) == ((), ())


def test_flights_allow_for_the_lens_of_the_calibration() -> None:
    lens = Lens(k1=0.1, aspect=16 / 9)
    clicks = {
        landmark: PlacedLandmark.at(ImagePoint(*lens.distort(np.array([[p.x, p.y]]))[0]), 0)
        for landmark, p in LOW.clicks().items()
    }
    segment = PlaySegment(SEGMENT_START, SEGMENT_START + RALLY_FRAMES - 1, CameraView.MAIN)
    mapping = CourtMapping((segment,), (Calibration(CameraView.MAIN, 0, 0, clicks),))
    image = lens.distort(_seen_by(LOW, np.nan_to_num(TRUTH)))
    image[np.isnan(TRUTH[:, 0])] = np.nan

    off, _ = _ground_errors(solve_ball_flights(_track(_noisy(image)), mapping, _Players()))

    assert len(off) > 350
    assert np.percentile(off, 90) < 1.5


def test_flights_follow_a_camera_that_pans() -> None:
    """The camera pans 2 degrees over the rally, which moves the court about 50 px."""
    frames = range(RALLY_FRAMES)
    cameras = [
        Camera((1, -35, 11), (24 * math.tan(math.radians(2 * f / RALLY_FRAMES)), -11, 0), 72)
        for f in frames
    ]
    fits = [fit_landmarks(camera.clicks()) for camera in cameras]
    reference = fits[0]
    assert reference is not None
    matrices = np.array(
        [reference.court_to_image @ fit.image_to_court for fit in fits if fit is not None]
    )
    motion = CameraMotion(
        (
            SpanMotion(
                start_frame=SEGMENT_START,
                end_frame=SEGMENT_START + RALLY_FRAMES - 1,
                camera_view=CameraView.MAIN,
                calibration_effective_from=0,
                calibration_reference_frame=SEGMENT_START,
                mapped=np.ones(RALLY_FRAMES, dtype=bool),
                matrices=matrices,
                line_error_ft=np.full(RALLY_FRAMES, np.nan, dtype=np.float32),
            ),
        )
    )
    image = np.concatenate([_seen_by(cameras[f], TRUTH[f : f + 1]) for f in frames])

    flights = solve_ball_flights(_track(_noisy(image)), _mapping(cameras[0], motion), _Players())

    off, _ = _ground_errors(flights)
    assert len(off) > 350
    assert np.percentile(off, 90) < 1.5


# --- Recorded Shots -----------------------------------------------------------------------


def test_a_recorded_contact_stays_on_its_frame_with_its_hitter(clean_image: np.ndarray) -> None:
    true_frame = RALLY[6][0]
    recorded = SEGMENT_START + true_frame + 3
    flights = _solve(clean_image, recorded=[RecordedShot(recorded, FAR_PARTNER)])

    event = next(e for e in flights.events if e.recorded)
    assert (event.frame, event.kind, event.hitter_id) == (recorded, CONTACT, FAR_PARTNER)
    assert sum(e.recorded for e in flights.events) == 1
    assert not [e for e in flights.events if 0 < abs(e.frame - recorded) <= 4]


# --- Where an event can be ----------------------------------------------------------------


def _hidden_volley(
    clean_image: np.ndarray, event: int, seen_height: float, before: int, after: int
) -> np.ndarray:
    """Detections of a volley whose hitter hides the ball. Meanwhile it is detected on the hitter,
    at `seen_height`: on their head it looks further away than it is, and on their feet nearer."""
    frame, _, (x, y, _) = RALLY[event]
    image = clean_image.copy()
    image[frame - before : frame + after + 1] = _seen_by(LOW, np.array([[x, y, seen_height]]))
    return image


@pytest.mark.parametrize(
    ("event", "seen_height", "before", "after", "late", "hitter"),
    [
        pytest.param(7, 5.0, 6, 6, 0, NEAR, id="looks like the other Team's contact"),
        pytest.param(7, 5.0, 6, 2, 3, NEAR, id="pulled over the net"),
        pytest.param(7, 5.0, 6, 2, 2, None, id="pulled past the nearest Player's reach"),
        pytest.param(8, 0.3, 6, 6, -3, FAR, id="far Player, pulled over the net"),
    ],
)
def test_a_volley_hidden_by_its_hitter_stays_within_their_reach(
    clean_image: np.ndarray,
    event: int,
    seen_height: float,
    before: int,
    after: int,
    late: int,
    hitter: PlayerId | None,
) -> None:
    contact, _, (_, y, _) = RALLY[event]
    side, true_hitter = (-1, NEAR) if y < 0 else (1, FAR)
    recorded = SEGMENT_START + contact + late
    flights = _solve(
        _hidden_volley(clean_image, event, seen_height, before, after),
        recorded=[RecordedShot(recorded, hitter)],
    )

    found = next(e for e in flights.events if e.recorded)
    feet = _Players().frame_state(recorded).players[true_hitter].position.value
    assert feet is not None
    assert found.hitter_id == true_hitter
    assert found.point.y * side >= feet.y * side - FORWARD_REACH_FT - 0.001


def test_a_recorded_hitter_decides_the_side_of_the_contact(clean_image: np.ndarray) -> None:
    far_volley = SEGMENT_START + RALLY[8][0]
    flights = _solve(clean_image, recorded=[RecordedShot(far_volley, NEAR)])

    assert next(e for e in flights.events if e.recorded).point.y < 0


def test_a_recorded_hitter_who_is_not_tracked_leaves_the_side_to_the_detections(
    clean_image: np.ndarray,
) -> None:
    flights = _solve(
        clean_image,
        recorded=[RecordedShot(SEGMENT_START + RALLY[7][0], NEAR)],
        players=_Players(unassigned=frozenset({NEAR})),
    )

    event = next(e for e in flights.events if e.recorded)
    assert event.hitter_id == NEAR
    assert event.point.y == pytest.approx(RALLY[7][2][1], abs=1)


def test_a_volley_by_an_unseen_player_is_not_held_back_to_their_partner(
    clean_image: np.ndarray,
) -> None:
    contact, _, (_, y, _) = RALLY[7]
    # The partner's own reach would end 16 ft from the net.
    partner_only = _Players(unseen=frozenset({NEAR}), moved={NEAR_PARTNER: CourtPoint(-7, -20)})
    flights = _solve(clean_image, players=partner_only)

    volley = next(e for e in flights.events if abs(e.frame - SEGMENT_START - contact) <= 3)
    assert volley.kind is CONTACT
    assert volley.point.y == pytest.approx(y, abs=1)


def test_a_recorded_hitter_is_not_pulled_to_a_partner_nearer_the_ball(
    clean_image: np.ndarray,
) -> None:
    contact, _, (x, y, _) = RALLY[7]
    flights = _solve(
        _hidden_volley(clean_image, 7, 5.0, 8, 6),
        recorded=[RecordedShot(SEGMENT_START + contact, NEAR)],
        players=_Players(moved={NEAR_PARTNER: CourtPoint(x, -3)}),
    )

    found = next(e for e in flights.events if e.recorded)
    assert found.hitter_id == NEAR
    # The ball is hidden for 14 frames, so its spin leaves the depth unsure by a foot or two, but
    # not toward the partner, who is nearer the net.
    assert y - 2 <= found.point.y <= y + 0.5


def test_a_likely_event_near_a_recorded_one_of_its_kind_is_that_event() -> None:
    recorded = {50: CONTACT}
    reach = SAME_RECORDED_EVENT_FRAMES

    def is_recorded(kind: BallFlightEventKind, offset: int) -> bool:
        event = LikelyEvent(kind, SEGMENT_START + offset, 0.9)
        return _is_recorded(event, recorded, SEGMENT_START)

    assert is_recorded(CONTACT, 50 - reach)
    assert is_recorded(CONTACT, 50 + reach)
    assert not is_recorded(CONTACT, 50 + reach + 1)
    assert not is_recorded(BOUNCE, 50)


BOUNCE_BY_NET = 150


def _bounce_by_the_net(y: float) -> np.ndarray:
    """Detections of `RALLY` with the return's bounce moved to `y`, close to the net."""
    (hit, _, start), (after, _, end) = RALLY[2], RALLY[4]
    bounce = (3.0, y, FLOOR)
    truth = TRUTH.copy()
    truth[hit : BOUNCE_BY_NET + 1] = _fly(start, bounce, BOUNCE_BY_NET - hit)
    truth[BOUNCE_BY_NET : after + 1] = _fly(bounce, end, after - BOUNCE_BY_NET)
    return _noisy(_seen_by(LOW, truth))


def _return_bounce(flights: SolvedBallFlights) -> BallFlightEvent:
    return next(
        e
        for e in flights.events
        if e.kind is BOUNCE and abs(e.frame - SEGMENT_START - BOUNCE_BY_NET) <= 4
    )


def test_a_bounce_just_past_the_net_does_not_fall_back_over_it() -> None:
    image = _bounce_by_the_net(-0.5)
    image[BOUNCE_BY_NET - 8 : BOUNCE_BY_NET + 9, 1] -= 12 / FRAME[1]  # Seen too far away.

    # Held clear of the net, not on it, where its side couldn't be told from the sign of `y`.
    assert _return_bounce(_solve(image)).point.y < 0


def test_a_recorded_landing_moves_its_bounce_even_over_the_net() -> None:
    landing = CourtPoint(3, 2)
    shot = RecordedShot(SEGMENT_START + RALLY[2][0], None, None, landing)

    bounce = _return_bounce(_solve(_bounce_by_the_net(-1), recorded=[shot]))

    assert (bounce.point.x, bounce.point.y) == pytest.approx((landing.x, landing.y), abs=0.7)


def test_solving_in_range_holds_only_what_would_leave_it() -> None:
    rng = np.random.default_rng(5)
    design = rng.normal(size=(3, 12, 6))
    matrix, right = design.transpose(0, 2, 1) @ design, rng.normal(size=(3, 6))
    free = np.linalg.solve(matrix, right[..., None])[..., 0]
    y_range = np.tile([-np.inf, np.inf], (3, 2, 1))
    y_range[1, 0, 0] = free[1, 1] + 1  # The second system's first event is out of range,
    y_range[2, :, 1] = free[2, [1, 4]] - 1  # and both of the third's.

    solution = _solve_in_range(matrix, right, y_range)

    assert solution[0] == pytest.approx(free[0])
    assert solution[1, 1] == pytest.approx(y_range[1, 0, 0])
    assert solution[2, [1, 4]] == pytest.approx(y_range[2, :, 1])
    # What isn't held is still the least squares solution, given what is.
    left = (matrix @ solution[..., None])[..., 0] - right
    assert left[1, [0, 2, 3, 4, 5]] == pytest.approx(0, abs=1e-9)
    assert left[2, [0, 2, 3, 5]] == pytest.approx(0, abs=1e-9)


def test_solving_in_range_holds_an_event_pushed_out_by_another() -> None:
    matrix, right = np.eye(6)[None].copy(), np.zeros((1, 6))
    matrix[0, 1, 4] = matrix[0, 4, 1] = -0.9  # The two events' `y` move together.
    y_range = np.array([[[1.0, np.inf], [-np.inf, 0.5]]])

    # Freely both are 0. Holding the first at 1 moves the second to 0.9, past its own limit.
    solution = _solve_in_range(matrix, right, y_range)

    assert solution[0] == pytest.approx([0, 1, 0, 0, 0.5, 0])


@pytest.mark.parametrize("late", [-8, 8])
def test_a_recorded_contact_off_the_visible_one_does_not_leave_a_second_contact(
    clean_image: np.ndarray, late: int
) -> None:
    recorded = SEGMENT_START + RALLY[7][0] + late
    flights = _solve(clean_image, recorded=[RecordedShot(recorded, NEAR)])

    nearby = [
        e.frame for e in flights.events if e.kind is CONTACT and abs(e.frame - recorded) <= 15
    ]
    assert nearby == [recorded]


def test_a_recorded_bounce_frame_makes_a_bounce_where_the_shot_landed(
    clean_image: np.ndarray,
) -> None:
    contact, bounce = SEGMENT_START + RALLY[0][0], SEGMENT_START + RALLY[1][0] - 2
    landing = CourtPoint(-5.5, 17)
    flights = _solve(clean_image, recorded=[RecordedShot(contact, None, bounce, landing)])

    event = next(e for e in flights.events if e.frame == bounce)
    assert (event.kind, event.recorded) == (BOUNCE, True)
    assert (event.point.x, event.point.y) == pytest.approx((landing.x, landing.y), abs=0.7)


def test_a_landing_without_a_bounce_frame_pins_only_the_next_bounce(
    clean: SolvedBallFlights, clean_image: np.ndarray
) -> None:
    contact, bounce, truth = RALLY[2][0], RALLY[3][0], RALLY[3][2][:2]
    image = clean_image.copy()
    image[bounce - 20 : bounce + 21] = np.nan
    landing = CourtPoint(*truth)

    def second_bounce(recorded: Sequence[RecordedShot]) -> BallFlightEvent:
        flights = _solve(image, recorded=recorded)
        return next(e for e in flights.events if abs(e.frame - SEGMENT_START - bounce) < 8)

    unpinned = second_bounce([])
    pinned = second_bounce([RecordedShot(SEGMENT_START + contact, None, None, landing)])
    assert math.dist((unpinned.point.x, unpinned.point.y), truth) > 1.5
    assert math.dist((pinned.point.x, pinned.point.y), truth) < 0.5
    assert (pinned.kind, pinned.recorded) == (BOUNCE, False)  # Its frame was found, not recorded.

    # The ball is volleyed after this Shot, so there is no bounce to pin.
    volleyed = RecordedShot(SEGMENT_START + RALLY[6][0], None, None, landing)
    flights = _solve(clean_image, recorded=[volleyed])
    assert [e.point.y for e in flights.events if e.kind is BOUNCE] == pytest.approx(
        [e.point.y for e in clean.events if e.kind is BOUNCE], abs=0.5
    )


def test_recorded_shots_the_detections_cannot_explain_leave_the_rest_of_the_rally(
    clean: SolvedBallFlights, clean_image: np.ndarray
) -> None:
    """Shots recorded where nothing was seen, on the same frame, and outside the segment."""
    image = clean_image.copy()
    image[200:310] = np.nan
    unseen = [RecordedShot(SEGMENT_START + f, NEAR) for f in (240, 242, 242, 270)]
    outside = [RecordedShot(3, NEAR, 40), RecordedShot(SEGMENT_START + RALLY_FRAMES + 5, FAR)]

    flights = _solve(image, recorded=[*unseen, *outside])

    shown = {p.frame - SEGMENT_START for p in flights.points}
    assert set(range(40, 160)) <= shown
    assert set(range(330, 420)) <= shown
    assert not shown & set(range(243, 270))


RALLY_SEEN = [LikelyEvent(kind, SEGMENT_START + frame, 0.95) for frame, kind, _ in RALLY]


def test_likely_events_find_the_rally_where_the_detections_are_poor() -> None:
    blurred = _noisy(_seen_by(LOW, TRUTH), seed=3, pixels=6)
    nobody = _Players(unseen=frozenset({NEAR, FAR, NEAR_PARTNER, FAR_PARTNER}))

    def matched(likely: Sequence[LikelyEvent] | None) -> int:
        found = _solve(blurred, players=nobody, likely=likely).events
        return sum(
            any(e.kind is kind and abs(e.frame - SEGMENT_START - frame) <= 2 for e in found)
            for frame, kind, _ in RALLY
        )

    assert matched(RALLY_SEEN) >= 8
    assert matched(RALLY_SEEN) >= matched(None) + 2


def test_a_clear_path_outweighs_networks_that_saw_nothing(clean_image: np.ndarray) -> None:
    flights = _solve(clean_image, likely=())
    bounces = [frame for frame, kind, _ in RALLY if kind is BOUNCE]
    assert _offsets(flights, BOUNCE)[: len(bounces)] == pytest.approx(bounces, abs=2)


@pytest.mark.parametrize(("camera", "hitter_x"), [(LOW, 3), (BESIDE, 3), (BESIDE, -6)])
def test_a_half_volley_is_a_bounce_and_a_contact_close_together(
    camera: Camera, hitter_x: float
) -> None:
    bounce, hit, end = 60, 63, 118
    landed, struck = (2, -11, FLOOR), (2.1, -11.6, 0.55)
    ball = np.concatenate(
        [
            _fly((-3, 20, 3), landed, bounce),
            _fly(landed, struck, hit - bounce)[1:],
            _fly(struck, (-2, 15, FLOOR), end - hit)[1:],
        ]
    )
    events = ((0, CONTACT), (bounce, BOUNCE), (hit, CONTACT), (end, BOUNCE))
    flights = _solve(
        _in_shot(_noisy(_seen_by(camera, ball))),
        camera,
        players=_Players(moved={NEAR: CourtPoint(hitter_x, -12.5), FAR: CourtPoint(-3, 21)}),
        likely=[LikelyEvent(kind, SEGMENT_START + frame, 0.95) for frame, kind in events],
    )

    pair = [e for e in flights.events if 50 <= e.frame - SEGMENT_START <= 75]
    assert [(e.frame - SEGMENT_START, e.kind) for e in pair] == [(bounce, BOUNCE), (hit, CONTACT)]
    # The ball can't get far in 3 frames, even toward a hitter who seems to stand elsewhere.
    before, after = (e.point for e in pair)
    assert math.dist((before.x, before.y), (after.x, after.y)) < 1.2


def test_only_observed_shots_in_the_segment_are_recorded() -> None:
    landing = CourtPoint(2, 10)

    def shot(frame: Any, hitter_id: Any = observed(NEAR), **facts: Any) -> Shot:  # noqa: B008
        return Shot(contact_frame=frame, hitter_id=hitter_id, **facts)

    entries = (
        shot(observed(110), landing=observed(landing), bounce_frame=observed(140)),
        shot(observed(160), landing=observed(landing), bounce_frame=inferred(180)),
        # Volleyed by the next Shot, so its landing is only where it would have bounced.
        shot(observed(190), landing=observed(landing), contact_kind=observed(ContactKind.BOUNCE)),
        shot(inferred(210), contact_kind=observed(ContactKind.VOLLEY)),
        shot(observed(230), landing=inferred(landing)),
        shot(observed(250), hitter_id=inferred(NEAR)),
        # Perhaps volleyed by the next Shot, so its landing is too doubtful to use.
        shot(observed(270), landing=observed(landing)),
        shot(observed(290), contact_kind=inferred(ContactKind.VOLLEY)),
        shot(observed(400)),
    )
    games = (Game(1, (Rally(1), Rally(2, entries=entries))),)

    assert recorded_shots(games, PlaySegment(100, 300, CameraView.MAIN)) == (
        RecordedShot(110, NEAR, 140, landing),
        RecordedShot(160, NEAR, None, landing),
        RecordedShot(190, NEAR, None, None),
        RecordedShot(230, NEAR, None, None),
        RecordedShot(250, None, None, None),
        RecordedShot(270, NEAR, None, None),
        RecordedShot(290, NEAR, None, None),
    )


# --- Cache --------------------------------------------------------------------------------


def test_cached_flights_round_trip_and_reject_what_is_not_theirs(tmp_path: Path) -> None:
    segment = PlaySegment(100, 103, CameraView.MAIN)
    points = tuple(BallFlightPoint(f, 1.25, -3.5, 4.125, 0.75) for f in (100, 101, 103))
    flights = SolvedBallFlights(
        100,
        103,
        points,
        (
            BallFlightEvent(CONTACT, points[0], NEAR, True),
            BallFlightEvent(BOUNCE, points[2], None, False),
        ),
    )
    cache = BallTrackingCache(tmp_path, model="m")
    shot = RecordedShot(100, NEAR, 103, CourtPoint(1, 2))
    key = cache.flights_key(segment, "ball", "players", (shot,))
    assert cache.get_flights(key, segment) is None

    cache.put_flights(key, flights)
    assert cache.get_flights(key, segment) == flights

    others = {
        cache.flights_key(PlaySegment(100, 103, CameraView.SIDELINE), "ball", "players", (shot,)),
        cache.flights_key(segment, "ball 2", "players", (shot,)),
        cache.flights_key(segment, "ball", None, (shot,)),
        cache.flights_key(segment, "ball", "players", ()),
        cache.flights_key(segment, "ball", "players", (RecordedShot(100, NEAR, 103),)),
        cache.flights_key(segment, "ball", "players", (RecordedShot(100, FAR, 103, shot.landing),)),
        cache.flights_key(segment, "ball", "players", (shot,), repeated_frames=(101,)),
        cache.flights_key(segment, "ball", "players", (shot,), likely=()),
        cache.flights_key(
            segment, "ball", "players", (shot,), likely=(LikelyEvent(BOUNCE, 103, 0.9),)
        ),
    }
    assert len(others | {key}) == 10

    (path,) = tmp_path.iterdir()
    written = path.read_bytes()
    newer = BallTrackingCache(
        tmp_path, model="m", ball_flights_method_version=BALL_FLIGHTS_METHOD_VERSION + 1
    )
    assert newer.get_flights(key, segment) is None
    assert cache.get_flights(key, PlaySegment(100, 104, CameraView.MAIN)) is None
    other_key = cache.flights_key(segment, "ball 2", "players", (shot,))
    version = b'"payload_version":%d'
    for corrupt in (
        encode_ball_flights(other_key, flights),
        written.replace(
            version % BALL_FLIGHTS_PAYLOAD_VERSION, version % (BALL_FLIGHTS_PAYLOAD_VERSION + 1)
        ),
        b"",
        b"[]",
        written[:-20],
        written + b" " * 10_000,
        written.replace(b"4.125", b"NaN", 1),
        written.replace(b"4.125", b'"4"', 1),
        written.replace(b'"frame":101', b'"frame":103', 1),
        written.replace(b'"frame":103', b'"frame":999'),
        written.replace(b'"bounce"', b'"net_crossing"'),
    ):
        assert corrupt != written
        path.write_bytes(corrupt)
        assert cache.get_flights(key, segment) is None
    path.write_bytes(written)
    assert cache.get_flights(key, segment) == flights


# --- Route --------------------------------------------------------------------------------

UNTRACKED_SEGMENT = PlaySegment(210, 260, CameraView.SIDELINE)


def _app_with_rally(
    tmp_path: Path, *, tracked: bool = True, view: CameraView = CameraView.MAIN
) -> tuple[Any, str, Path, MatchRoster]:
    """An app whose first Play Segment shows the start of `RALLY` from `view`, with the ball
    tracked or not."""
    camera = LOW if view is CameraView.MAIN else BESIDE
    segment = PlaySegment(0, 199, view)
    db, match_id, roster, video = _setup_api_match(tmp_path)
    _write_dummy_video(video, n_frames=UNTRACKED_SEGMENT.end_frame + 1)
    sha = video_sha256(video)
    calibration = Calibration(view, 0, 0, camera.placed(0))
    with RallyLog.open(db) as log:
        log.replace_play_segments(match_id, (segment, UNTRACKED_SEGMENT))
        log.replace_calibrations(match_id, view, (calibration,))
        log.set_match_video_sha256(match_id, sha)
    if tracked:
        image = _noisy(_seen_by(camera, TRUTH[:200]))
        points = tuple(
            BallPoint(float(x), float(y), 0.9) if 0 <= x <= 1 and 0 <= y <= 1 else None
            for x, y in image
        )
        cache = BallTrackingCache(default_ball_cache_dir(db), model=DEFAULT_BALL_MODEL_ID)
        cache.put(
            sha,
            segment,
            encode_payload(
                cache.request(sha, segment),
                SegmentBall(0, 199, DEFAULT_BALL_MODEL_ID, points, DeviceKind.CPU),
            ),
        )
    static = tmp_path / "static"
    static.mkdir()
    return create_app(db, static_dir=static), f"/api/matches/{match_id}", db, roster


def _games_body(*shots: Shot) -> list[dict[str, Any]]:
    game = Game(1, (Rally(1, start_frame=0, end_frame=199, entries=shots), Rally(2)))
    return [g.model_dump(mode="json") for g in games_from_domain((game,))]


def test_flights_route_needs_a_play_segment_and_is_empty_until_the_ball_is_tracked(
    tmp_path: Path,
) -> None:
    app, match, _db, _roster = _app_with_rally(tmp_path, tracked=False)
    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:

        def status(url: str, start_frame: int) -> int:
            return client.get(url, params={"start_frame": start_frame}).status_code

        assert status(f"/api/matches/{uuid4()}/ball-tracking/flights", 0) == 404
        assert status(f"{match}/ball-tracking/flights", 1) == 404

        for start_frame, end_frame in ((0, 199), (210, 260)):
            response = client.get(
                f"{match}/ball-tracking/flights", params={"start_frame": start_frame}
            )
            assert response.status_code == 200
            assert response.json() == {
                "start_frame": start_frame,
                "end_frame": end_frame,
                "frames": [],
                "events": [],
                "player_solve": "idle",
                "model": None,
            }


def test_flights_route_serves_the_sideline_view(tmp_path: Path) -> None:
    app, match, _db, _roster = _app_with_rally(tmp_path, view=CameraView.SIDELINE)
    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        body = client.get(f"{match}/ball-tracking/flights", params={"start_frame": 0}).json()
    at = next((f for f in body["frames"] if f["frame"] == 60), None)
    assert at is not None, "the ball isn't shown on frame 60"
    assert (at["x"], at["y"], at["height"]) == pytest.approx(tuple(TRUTH[60]), abs=1)
    assert [e["kind"] for e in body["events"] if abs(e["frame"] - 88) <= 4] == ["bounce"]


def test_flights_route_serves_the_path_and_follows_edits_to_shots(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app, match, db, _roster = _app_with_rally(tmp_path)
    solves: list[int] = []

    def counted(*args: Any, **kwargs: Any) -> SolvedBallFlights:
        solves.append(1)
        return solve_ball_flights(*args, **kwargs)

    monkeypatch.setattr(annotate_ball, "solve_ball_flights", counted)

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:

        def flights() -> dict[str, Any]:
            response = client.get(f"{match}/ball-tracking/flights", params={"start_frame": 0})
            assert response.status_code == 200
            return response.json()

        # Two requests at once share one solve.
        found: list[dict[str, Any]] = []
        threads = [threading.Thread(target=lambda: found.append(flights())) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        body = found[0]
        assert found[1] == body
        assert len(solves) == 1
        assert (body["model"], body["player_solve"]) == (DEFAULT_BALL_MODEL_ID, "idle")
        at = next(f for f in body["frames"] if f["frame"] == 60)
        assert (at["x"], at["y"], at["height"]) == pytest.approx(tuple(TRUTH[60]), abs=2)
        assert at["error_ft"] > 0
        contact = next(e for e in body["events"] if abs(e["frame"] - 110) <= 4)
        assert (contact["kind"], contact["recorded"]) == ("contact", False)

        shot = Shot(contact_frame=observed(113), landing=observed(CourtPoint(3, -15)))
        assert client.put(f"{match}/games", json=_games_body(shot)).status_code == 200
        edited = flights()
        assert [e["frame"] for e in edited["events"] if e["recorded"]] == [113]
        assert len(solves) == 2

        assert client.put(f"{match}/games", json=_games_body()).status_code == 200
        assert flights() == body

    # A new server reads what the last one solved.
    static = tmp_path / "static"
    with TestClient(create_app(db, static_dir=static), base_url=LOCAL) as client:
        again = client.get(f"{match}/ball-tracking/flights", params={"start_frame": 0})
        assert again.json() == body
    assert len(solves) == 2

    with RallyLog.open(db) as log:
        match_id = log.list_matches()[0].id
        moved = Calibration(
            CameraView.MAIN,
            0,
            0,
            Camera(position=(1, -45, 16), target=(0, -11, 0), fov=60).placed(0),
        )
        log.replace_calibrations(match_id, CameraView.MAIN, (moved,))
    with TestClient(create_app(db, static_dir=static), base_url=LOCAL) as client:
        moved_body = client.get(f"{match}/ball-tracking/flights", params={"start_frame": 0}).json()
        assert moved_body["frames"] != body["frames"]
    assert len(solves) == 3


def test_the_ball_path_does_not_wait_while_flights_are_fitted(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app, match, _db, _roster = _app_with_rally(tmp_path)
    fitting, release = threading.Event(), threading.Event()

    def gated(*args: Any, **kwargs: Any) -> SolvedBallFlights:
        fitting.set()
        assert release.wait(timeout=10)
        return solve_ball_flights(*args, **kwargs)

    monkeypatch.setattr(annotate_ball, "solve_ball_flights", gated)
    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        flights = threading.Thread(
            target=lambda: client.get(f"{match}/ball-tracking/flights", params={"start_frame": 0})
        )
        flights.start()
        try:
            assert fitting.wait(timeout=5)
            path = client.get(
                f"{match}/ball-tracking/frames", params={"start_frame": 0, "end_frame": 100}
            )
            assert path.json()["frames"]
            assert client.get(f"{match}/ball-tracking/events").status_code == 200
            assert not release.is_set()
        finally:
            release.set()
            flights.join(timeout=10)


def test_flights_route_does_not_cache_while_players_are_being_solved(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app, match, db, roster = _app_with_rally(tmp_path)
    release = threading.Event()
    real_solve = annotate_layer2.solve_and_encode
    solves: list[int] = []

    def counted(*args: Any, **kwargs: Any) -> SolvedBallFlights:
        solves.append(1)
        return solve_ball_flights(*args, **kwargs)

    monkeypatch.setattr(annotate_ball, "solve_ball_flights", counted)

    def gated_solve(cache: Any, inputs: Any, **_kwargs: Any) -> Any:
        assert release.wait(timeout=10)
        return real_solve(cache, inputs)

    monkeypatch.setattr(annotate_layer2, "solve_in_child_process", gated_solve)

    def cached() -> int:
        return len(list(default_ball_cache_dir(db).glob("ball_flights_*.json")))

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        anchor = {
            "frame": 0,
            "player_id": str(roster.team_a_players[0].id),
            "kind": "position",
            "image_x": 0.5,
            "image_y": 0.6,
        }
        assert client.put(f"{match}/player-anchors", json=[anchor]).status_code == 200

        params = {"start_frame": 0}
        solving = client.get(f"{match}/ball-tracking/flights", params=params).json()
        assert solving["player_solve"] == "solving"
        assert solving["frames"]
        assert client.get(f"{match}/ball-tracking/flights", params=params).json() == solving
        assert len(solves) == 1
        assert cached() == 0

        release.set()
        deadline = time.monotonic() + 10
        while (body := client.get(f"{match}/ball-tracking/flights", params=params).json())[
            "player_solve"
        ] == "solving" and time.monotonic() < deadline:
            time.sleep(0.02)
        assert body["player_solve"] == "idle"
        assert body["frames"]
        assert cached() == 1
