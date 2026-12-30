"""The ball's 3D Flights over the court, fitted to its 2D track from one camera.

Part of Tracking (ADR 0001): Event Processing never reads this. Pure geometry on the CPU, with no
model run. See ADR 0034 for the design and its measurements.

The court homography of a frame, with the camera's position, projects any 3D point into that frame.
A Flight runs from one contact or bounce to the next. Its path is the straight line between its two
ends, plus a bend from gravity, drag and spin that is zero at both ends. Each detection is therefore
a linear constraint on the two ends and the spin, so thousands of candidate Flights can be fitted at
once.

Solving has four steps:

1. `_observe` turns the Layer 2 ball track into those linear constraints, one for each picture.
2. `_find_chains` picks the cheapest sequence of contacts and bounces over a coarse frame grid. The
   contacts and bounces the event networks saw are evidence it weighs, not events it must use. It
   may leave stretches idle: detections that no Flight explains.
3. `_retime` moves each event to its best single frame.
4. `_solve_chain` solves the events of each chain of Flights together, with their uncertainty.

Coordinates are court feet: `x` from the centreline, `y` from the net (near side negative), `z` up.
"""

from __future__ import annotations

import hashlib
import json
import math
from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass
from enum import IntEnum, StrEnum
from itertools import pairwise
from typing import TYPE_CHECKING, NamedTuple

import numpy as np
from pydantic import TypeAdapter

from pb_tokei.ball_events import player_in_reach_at
from pb_tokei.rally_log import BROADCAST_FPS, CourtPoint, PlayerId, PlaySegment

if TYPE_CHECKING:
    from pb_tokei.ball_events import FramePlayerLookup
    from pb_tokei.ball_tracking import SolvedBallSegment, TrackedBallPoint
    from pb_tokei.calibration import CourtMapping, Homography

BALL_FLIGHTS_PAYLOAD_VERSION = 1
"""Bump whenever the ball-flights cache JSON layout changes, so older files are rejected."""

BALL_FLIGHTS_METHOD_VERSION = 3
"""Bump whenever the Flight solver or its settings change, so cached Flights rebuild."""

# --- The world ----------------------------------------------------------------------------

GRAVITY = 32.174
"""Feet per second squared."""

DRAG_PER_FT = 0.0121
"""Deceleration of a pickleball over its speed squared."""

SPIN_SD = (2.0, 2.0, 8.0)
"""Usual steady acceleration (ft/s^2) along `x`, `y` and `z` that gravity and drag don't explain.
It is mostly spin: topspin pulls the ball down and slice holds it up."""

REBOUND_SPEED_SD = (15.0, 40.0, 40.0)
"""Usual average speed (ft/s) along `x`, `y` and `z` between a bounce and the hit after it. A half
volley has too few detections for anything else to keep its two ends within reach."""

MAX_DRAG_SPEED = 150.0
"""Speed (ft/s) at which drag stops growing, so that a wild candidate stays finite."""

BALL_RADIUS_FT = 0.121
"""Height of the ball's centre at a bounce."""

HALF_COURT_WIDTH_FT = 10.0
HALF_COURT_LENGTH_FT = 22.0

# --- The camera ---------------------------------------------------------------------------

FRAME_SIZE_PX = np.array([1920.0, 1080.0])
"""Frame size in which image distances are measured, whatever the footage's own size."""

CAMERA_HEIGHT_RANGE_FT = (4.0, 150.0)
"""Heights a broadcast camera can really have. Others mean a Calibration that can't be used."""

CAMERA_SAMPLE_FRAMES = 15
"""Frames spread through the Play Segment whose median gives the camera's position."""

# --- Explaining detections ----------------------------------------------------------------

DETECTION_SIGMA_PX = 4.0
"""Expected distance of a detection from the true ball."""

MAX_DETECTION_COST = 4.0
"""The most one detection can cost a Flight, however far off it is: it is then a decoy."""

IDLE_DETECTION_COST = 1.6
"""Cost of leaving one detection unexplained by any Flight."""

MISSED_DETECTION_COST = 0.06
"""Cost of a Flight's frame with no detection."""

FLIGHT_COST_SLACK = 6.0
"""A Flight is considered only when, ends left free, it costs at most this more than idling."""

# --- Event sequences ----------------------------------------------------------------------

CONTACT_COST = 9.0
BOUNCE_COST = 9.0
"""Cost of adding an event, which stops the search from splitting one Flight into several."""

IDLE_TO_BOUNCE_COST = 3.0
"""Extra cost of a bounce as the first event after an idle stretch: contacts are likelier."""

RECORDED_GAP_COST = 30.0
"""Cost of an idle stretch that starts or ends at a recorded event. The event did happen, so any
Flight that passed screening explains the ball better than none."""

UNEXPECTED_EVENT_COST = 10.0
"""Extra cost of an event where the networks ran and saw none."""

EXPECTED_EVENT_COST = -3.0
EVIDENCE_WEIGHT = 2.0
MAX_EVENT_PROBABILITY = 0.98
"""Extra cost of an event the networks found as likely as not, and how much of the log odds of a
surer one comes off it. No event is taken to be surer, or less sure, than the maximum."""

EXPECTED_EVENT_REACH_FRAMES = 6
EXPECTED_EVENT_SHIFT_COST = 0.7
"""How far from the networks' frame an event can still be the one they saw, and the cost of each
frame. Measured on held-out Label Clips, where most are within 1 frame and a few are 4 or more
off, mainly at hits that hide the ball."""

EXPECTED_EVENT_STEPS = (-3, 0, 3)
"""Frames around a likely event that can hold it before retiming."""

CANDIDATE_STEP_FRAMES = 3
"""Spacing of the frames that can hold an event before retiming."""

MIN_FLIGHT_FRAMES = 5
MIN_CROSSING_FRAMES = 9
MAX_FLIGHT_FRAMES = 130
"""Lengths a Flight can have. One over the net takes longer than one that stays on its side."""

MIN_HOP_FRAMES = 2
MAX_HOP_FRAMES = 12
"""A half volley is hit straight after its bounce, so a Flight between two known events may be this
short, with few detections or none."""

MIN_REPEAT_FRAMES = 12
"""Shortest time between two bounces in a row, and shortest idle stretch between two events. Any
shorter and both are the same event, counted twice."""

MIN_FLIGHT_DETECTIONS = 3
MIN_FLIGHT_DETECTION_SHARE = 0.25
"""Fewest detections, in number and as a share of its frames, for a Flight to be considered."""

FAILED_FITS_BEFORE_GIVING_UP = 3
"""Consecutive ever longer Flights from one frame that may fail before no longer one is tried."""

RETIME_PASSES = ((6.0, 1.0), (6.0, 1.0), (1.5, 0.5), (0.5, 0.25), (0.5, 0.25))
"""How far each retiming pass can move an event, and in what steps, in frames. A ball a frame off at
an event is a few feet off at the far end of the next Flight."""

RECORDED_EVENT_SLACK_FRAMES = 1.0
"""How far from its recorded frame an event can have happened: the operator picks a whole frame, and
some footage shows each picture for two."""

RECORDED_EVENT_CLEARANCE_FRAMES = 4
"""Candidate frames this close to a recorded event are dropped: they would be the same event."""

SAME_RECORDED_EVENT_FRAMES = 12
"""A likely event this close to a recorded one of its kind is that event, so it isn't weighed."""

SAME_CONTACT_FRAMES = 30
"""A side can't hit the ball twice in a row, so a contact found this close to a recorded one on the
same side is not another contact. The fit lost the ball there and picked it up again."""

# --- Plausible Flights --------------------------------------------------------------------

MAX_USUAL_SPEED = 95.0
SPEED_EXCESS_COST = 0.4
"""Average speed (ft/s) above which a Flight costs more, and the cost of each ft/s above it."""

UNDERGROUND_TOLERANCE_FT = 0.1
UNDERGROUND_COST = 8.0
"""Cost per foot of a path that dips below the court."""

MAX_USUAL_HEIGHT_FT = 28.0
"""Height above which each further foot costs 1."""

NET_CLEARANCE_FT = 2.7
UNDER_NET_COST = 4.0
"""Cost per foot of crossing the net plane below this height, just under the net's 34 in."""

# --- Where events happen ------------------------------------------------------------------

DETECTION_SEARCH_FRAMES = 3
"""How far from an event to look for a detection to place its line of sight."""

BOUNCE_HEIGHT_SD_FT = 0.06
"""How closely a bounce's ball lies at its radius above the court. The slack covers what the
Calibration and the event's time leave over."""

CONTACT_HEIGHT_FT = 2.8
CONTACT_HEIGHT_SD_FT = 1.6

CONTACT_FREE_REACH_FT = 1.5
CONTACT_REACH_FT = 2.5
MAX_REACH_COST = 12.0
"""A contact costs more the further beyond a Player's free reach it is, up to a maximum."""

UNSEEN_PLAYER_COST = 3.0
UNSEEN_BALL_COST = 1.0
"""Extra cost of a contact by a Player who isn't seen, or with no detection near it."""

HITTER_MAX_REACH_FT = 6.0
"""Furthest a tracked Player's feet can be from a contact credited to them."""

FORWARD_REACH_FT = 4.0
"""Furthest toward the net from a Player's feet that they can hit the ball."""

PLAYERS_PER_SIDE = 2
"""People to see on a side before a contact there must be by one of them."""

LANDING_SD_FT = 0.1
"""How closely a recorded landing fixes the position of its bounce. It is tighter than a click is
accurate, because the many detections around the bounce would otherwise outweigh it."""

SAME_PERSON_FT = 1.5
"""An unassigned detection this close to a known person is the same one."""

PLAYER_AREA_FT = (14.0, 34.0)
"""Furthest `|x|` and `|y|` at which an unassigned detection can be a Player."""

# --- What is shown ------------------------------------------------------------------------

INLIER_SIGMAS = 2.0
MIN_INLIER_SHARE = 0.4
MIN_SUPPORTING_DETECTIONS = 5
"""A Flight is shown only when enough of its detections lie this close to it."""

MAX_HELD_FRAMES = 30
"""Longest Flight with too few detections that is shown when the Flights on both sides are."""

MODEL_ERROR_SCALE = 1.5
BASE_ERROR_FT = 0.5
OUTLIER_ERROR_FT = 6.0
"""The likely error combines the scaled uncertainty of the fit, a floor for the Calibration, and
this much for a Flight none of whose detections fit."""

OUTPUT_DECIMALS = 3

_MAX_HEADER_BYTES = 4_096
_MAX_BYTES_PER_FRAME = 256
_MIN_DEPTH = 1e-6
_FIT_ITERATIONS = 3
_SCREENING_ITERATIONS = 2
_MEETING_ITERATIONS = 4
_CHAIN_ITERATIONS = 20
_MAX_BATCH_CELLS = 100_000
"""Flights times frames fitted at once, which keeps the arrays small enough for the CPU's cache."""


# --- Results and inputs -------------------------------------------------------------------


class BallFlightEventKind(StrEnum):
    CONTACT = "contact"
    BOUNCE = "bounce"


@dataclass(frozen=True)
class BallFlightPoint:
    """The ball on one frame: the court point directly below it, its height, and the likely error
    of that court point, all in feet."""

    frame: int
    x: float
    y: float
    height: float
    error_ft: float

    def __post_init__(self) -> None:
        if not all(math.isfinite(v) for v in (self.x, self.y, self.height, self.error_ft)):
            raise ValueError(f"Ball flight point must be finite, got {self!r}")


@dataclass(frozen=True)
class BallFlightEvent:
    """A contact or bounce that starts or ends a Flight. `recorded` says that a Shot in the Rally
    Log fixes its frame."""

    kind: BallFlightEventKind
    point: BallFlightPoint
    hitter_id: PlayerId | None
    recorded: bool

    @property
    def frame(self) -> int:
        return self.point.frame


@dataclass(frozen=True)
class SolvedBallFlights:
    """The ball's Flights in one Play Segment, in frame order. Unsupported frames are left out."""

    start_frame: int
    end_frame: int
    points: tuple[BallFlightPoint, ...]
    events: tuple[BallFlightEvent, ...]

    def __post_init__(self) -> None:
        for items in (self.points, self.events):
            frames = [item.frame for item in items]
            if any(b <= a for a, b in zip(frames, frames[1:], strict=False)):
                raise ValueError("Ball flight frames must increase")
            if frames and not self.start_frame <= frames[0] <= frames[-1] <= self.end_frame:
                raise ValueError("Ball flight frames must lie inside the Play Segment")


@dataclass(frozen=True)
class RecordedShot:
    """What the Rally Log observed of one Shot, on video frames. `landing` is where the ball
    bounced, never a Volley's projected landing."""

    contact_frame: int
    hitter_id: PlayerId | None = None
    bounce_frame: int | None = None
    landing: CourtPoint | None = None


@dataclass(frozen=True)
class LikelyEvent:
    """A contact or bounce the event networks may have seen, and how likely it is to be real."""

    kind: BallFlightEventKind
    frame: int
    probability: float


class CameraCentre(NamedTuple):
    """Where the camera stands, in court feet."""

    x: float
    y: float
    height: float


# --- Events and the Flights between them --------------------------------------------------


class _Node(IntEnum):
    """An event by kind and side of the net: the states of the sequence search."""

    NEAR_BOUNCE = 0
    FAR_BOUNCE = 1
    NEAR_CONTACT = 2
    FAR_CONTACT = 3

    @property
    def kind(self) -> BallFlightEventKind:
        return (
            BallFlightEventKind.CONTACT
            if self in (_Node.NEAR_CONTACT, _Node.FAR_CONTACT)
            else BallFlightEventKind.BOUNCE
        )

    @property
    def side(self) -> int:
        """The sign of `y` on the node's side of the net."""
        return -1 if self in (_Node.NEAR_BOUNCE, _Node.NEAR_CONTACT) else 1


_FLIGHTS: Mapping[tuple[_Node, _Node], float] = {
    (_Node.NEAR_CONTACT, _Node.FAR_BOUNCE): 0.0,
    (_Node.FAR_CONTACT, _Node.NEAR_BOUNCE): 0.0,
    (_Node.NEAR_CONTACT, _Node.FAR_CONTACT): 0.0,
    (_Node.FAR_CONTACT, _Node.NEAR_CONTACT): 0.0,
    # A Shot that bounces on the hitter's own side, such as one off the net.
    (_Node.NEAR_CONTACT, _Node.NEAR_BOUNCE): 8.0,
    (_Node.FAR_CONTACT, _Node.FAR_BOUNCE): 8.0,
    (_Node.NEAR_BOUNCE, _Node.NEAR_CONTACT): 0.0,
    (_Node.FAR_BOUNCE, _Node.FAR_CONTACT): 0.0,
    # A second bounce, after the Rally.
    (_Node.NEAR_BOUNCE, _Node.NEAR_BOUNCE): 4.0,
    (_Node.FAR_BOUNCE, _Node.FAR_BOUNCE): 4.0,
}
"""The Flights that can happen, by the events at their ends, and what each costs by itself."""


_REBOUNDS = frozenset(
    {(_Node.NEAR_BOUNCE, _Node.NEAR_CONTACT), (_Node.FAR_BOUNCE, _Node.FAR_CONTACT)}
)
"""From a bounce to the hit after it: the only Flights that can be shorter than
`MIN_FLIGHT_FRAMES`, for a half volley."""


class _Event(NamedTuple):
    """An event at a frame offset within the Play Segment, and the moment it happened, in frames.
    Pictures are taken before or after a hit or bounce, hardly ever at it."""

    frame: int
    node: _Node
    time: float


type _Chain = list[_Event]
"""Events joined by consecutive Flights."""


# --- Observations -------------------------------------------------------------------------


def camera_centre(homography: Homography) -> CameraCentre | None:
    """Where the camera of a court homography stands, or None when it can't be a real one.

    With square pixels and a centred principal point, the homography of a plane fixes the focal
    length and so the camera's pose.
    """
    plane = _to_pixels(homography)
    # The images of the court's two axes are perpendicular and equally long once the focal length
    # is divided out. Both conditions are linear in 1 / focal^2.
    u, v, w = plane[:, :2]
    pixels = np.array([u[0] * u[1] + v[0] * v[1], u[0] ** 2 + v[0] ** 2 - u[1] ** 2 - v[1] ** 2])
    depths = np.array([w[0] * w[1], w[0] ** 2 - w[1] ** 2])
    spread = float(pixels @ pixels)
    if not math.isfinite(spread) or spread <= 0:
        return None
    inverse_focal2 = -float(pixels @ depths) / spread
    if not (math.isfinite(inverse_focal2) and inverse_focal2 > 0):
        return None
    pose = np.diag([math.sqrt(inverse_focal2)] * 2 + [1.0]) @ plane
    x_axis, y_axis, origin = (
        2 * pose / (np.linalg.norm(pose[:, 0]) + np.linalg.norm(pose[:, 1]))
    ).T
    rotation = np.column_stack([x_axis, y_axis, np.cross(x_axis, y_axis)])
    try:
        x, y, z = (float(value) for value in -np.linalg.solve(rotation, origin))
    except np.linalg.LinAlgError:
        return None
    centre = CameraCentre(x, y, abs(z))  # A plane looks the same from its mirror image below.
    low, high = CAMERA_HEIGHT_RANGE_FT
    over_court = abs(x) <= HALF_COURT_WIDTH_FT and abs(y) <= HALF_COURT_LENGTH_FT
    if not all(map(math.isfinite, centre)) or not low <= centre.height <= high or over_court:
        return None
    return centre


def _to_pixels(homography: Homography) -> np.ndarray:
    """Court to undistorted pixels from the frame's centre, scaled to depth 1 at the net."""
    width, height = FRAME_SIZE_PX
    centred = np.array([[width, 0, -width / 2], [0, height, -height / 2], [0, 0, 1]])
    with np.errstate(divide="ignore", invalid="ignore"):
        return centred @ homography.court_to_image / homography.court_to_image[2, 2]


@dataclass(frozen=True, eq=False)
class _Sightings:
    """The ball's detections in one Play Segment as linear constraints on its 3D position.

    Arrays are indexed by the frame's offset in the segment. A homogeneous point `p` on the line of
    sight of frame `f`'s detection has `pixel_rows[f] @ p == 0`, and `depth_row[f] @ p` turns that
    residual into pixels.
    """

    camera: CameraCentre
    seen: np.ndarray  # (N,)
    pixel_rows: np.ndarray  # (N, 2, 4)
    depth_row: np.ndarray  # (N, 4)
    ground: np.ndarray  # (N, 2), where the line of sight meets the court's plane
    ground_depth: np.ndarray  # (N,)
    seen_before: np.ndarray  # (N + 1,), detections on earlier frames
    pictures: float  # Share of the frames that aren't repeats: the most that can be seen.

    def __len__(self) -> int:
        return len(self.seen)

    def seen_between(self, start: np.ndarray, end: np.ndarray) -> np.ndarray:
        """Detections strictly between two frames."""
        return self.seen_before[end] - self.seen_before[start + 1]

    def idle_cost(self, seen: np.ndarray) -> np.ndarray:
        """Cost of leaving `seen` detections unexplained by any Flight."""
        return IDLE_DETECTION_COST * seen / self.pictures

    def nearest_seen(self, frame: int) -> int | None:
        for distance in range(DETECTION_SEARCH_FRAMES + 1):
            for near in (frame - distance, frame + distance):
                if 0 <= near < len(self) and self.seen[near]:
                    return near
        return None

    def along_sight(self, frame: int, heights: np.ndarray) -> np.ndarray:
        """The `(H, 2)` court points below the frame's line of sight at each height."""
        centre = np.array(self.camera[:2])
        drop = (self.camera.height - heights) / self.camera.height
        return centre + (self.ground[frame] - centre) * drop[:, None]


def _observe(
    solved: SolvedBallSegment, court_mapping: CourtMapping, repeated_frames: Collection[int] = ()
) -> _Sightings | None:
    """The segment's detections, or None when none is mapped or the camera can't be real.

    Each picture counts once: on a frame that repeats it, the ball has moved on but its image
    hasn't.
    """
    views: dict[int, Homography] = {}
    picture_used = False
    for offset, point in enumerate(solved.points):
        if solved.start_frame + offset not in repeated_frames:
            picture_used = False
        if point is None or point.interpolated or picture_used:
            continue
        homography = court_mapping.at(solved.start_frame + offset)
        if homography is not None and homography.court_to_image[2, 2] > 0:
            views[offset] = homography
            picture_used = True
    if not views:
        return None

    sampled = np.linspace(0, len(views) - 1, min(CAMERA_SAMPLE_FRAMES, len(views))).astype(int)
    mapped = list(views)
    centres = [camera_centre(views[mapped[i]]) for i in sampled]
    real = [centre for centre in centres if centre is not None]
    if 2 * len(real) <= len(centres):
        return None
    camera = CameraCentre(*(float(value) for value in np.median(np.array(real), axis=0)))
    # A 3D point looks the same as its shadow on the court cast from the camera.
    shadow = np.array(
        [
            [camera.height, 0, -camera.x, 0],
            [0, camera.height, -camera.y, 0],
            [0, 0, -1, camera.height],
        ]
    )

    n = len(solved.points)
    pixel_rows, depth_row = np.zeros((n, 2, 4)), np.zeros((n, 4))
    ground = np.full((n, 2), np.nan)
    for offset, homography in views.items():
        point = solved.points[offset]
        assert point is not None
        image = np.array([[point.x, point.y]])
        if homography.lens is not None:
            image = homography.lens.undistort(image)
        projection = _to_pixels(homography) @ shadow
        pixel = (image[0] - 0.5) * FRAME_SIZE_PX
        pixel_rows[offset] = projection[:2] - pixel[:, None] * projection[2]
        depth_row[offset] = projection[2]
        x, y, w = homography.image_to_court @ np.array([*image[0], 1.0])
        if abs(w) > 1e-12:
            ground[offset] = x / w, y / w
    seen = np.zeros(n, dtype=bool)
    seen[mapped] = True
    ground_depth = np.sum(depth_row[:, :2] * np.nan_to_num(ground), axis=1) + depth_row[:, 3]
    return _Sightings(
        camera=camera,
        seen=seen,
        pixel_rows=pixel_rows,
        depth_row=depth_row,
        ground=ground,
        ground_depth=np.maximum(np.abs(ground_depth), _MIN_DEPTH),
        seen_before=np.concatenate([[0], np.cumsum(seen)]),
        pictures=1 - sum(solved.start_frame <= f <= solved.end_frame for f in repeated_frames) / n,
    )


@dataclass(frozen=True, eq=False)
class _People:
    """The feet of everyone on one frame who could hit the ball, and who they are if known."""

    feet: np.ndarray  # (P, 2)
    ids: tuple[PlayerId | None, ...]
    at_ball: PlayerId | None = None  # Whose reach the ball is in, in the picture.

    def feet_of(self, player_id: PlayerId) -> CourtPoint | None:
        """Where a tracked Player's feet are, or None when that Player isn't tracked here."""
        if player_id not in self.ids:
            return None
        x, y = self.feet[self.ids.index(player_id)].tolist()
        return CourtPoint(x, y)

    def hitter_in_picture(self, side: int) -> PlayerId | None:
        """The tracked Player on that side of the net who the ball is at in the picture."""
        feet = None if self.at_ball is None else self.feet_of(self.at_ball)
        return self.at_ball if feet is not None and feet.y * side > 0 else None


def _people_at(
    players: FramePlayerLookup | None, frame: int, ball: TrackedBallPoint | None
) -> _People:
    """The tracked Players, then the court-area detections that are none of them. A Player with no
    anchor has only a detection. `ball` tells who is at the ball in the picture."""
    feet: list[tuple[float, float]] = []
    ids: list[PlayerId | None] = []
    if players is not None:
        state = players.frame_state(frame)
        for player_id, player in state.players.items():
            position = player.position.value
            if position is not None:
                feet.append((position.x, position.y))
                ids.append(player_id)
        max_x, max_y = PLAYER_AREA_FT
        for seen in state.detections:
            x, y = seen.court_x, seen.court_y
            if (
                x is not None
                and y is not None
                and abs(x) < max_x
                and abs(y) < max_y
                and all(math.hypot(x - px, y - py) > SAME_PERSON_FT for px, py in feet)
            ):
                feet.append((x, y))
                ids.append(None)
    at_ball = None if ball is None else player_in_reach_at(frame, ball.x, ball.y, players)[0]
    return _People(np.array(feet, dtype=np.float64).reshape(-1, 2), tuple(ids), at_ball)


# --- Where events are expected ------------------------------------------------------------


@dataclass(frozen=True, eq=False)
class _Priors:
    """Where each event is expected on each frame, before seeing the Flights around it.

    A position is Gaussian: its mean, and one over its standard deviation. Its `y` is also bounded,
    since the detections around an event can outweigh any Gaussian. A ball hidden by the Player who
    hits it is often detected on their head, whose line of sight meets the ball's height past the
    net.
    """

    mean: np.ndarray  # (N, 4 nodes, 3)
    weight: np.ndarray  # (N, 4 nodes, 3)
    y_range: np.ndarray  # (N, 4 nodes, 2), lowest and highest
    cost: np.ndarray  # (N, 4 nodes)

    def allow_only(self, frame: int, kind: BallFlightEventKind) -> None:
        """Rules out events of the other kind on `frame`."""
        self.cost[frame, [node for node in _Node if node.kind is not kind]] = np.inf

    def weigh_likely_events(self, likely: Sequence[LikelyEvent], start_frame: int) -> None:
        """Makes events cheap where the networks saw one, the more so the surer they were, and
        dear everywhere else."""
        frames = np.arange(len(self.cost))
        for kind in BallFlightEventKind:
            change = np.full(len(frames), UNEXPECTED_EVENT_COST)
            for event in likely:
                if event.kind is not kind:
                    continue
                p = min(max(event.probability, 1 - MAX_EVENT_PROBABILITY), MAX_EVENT_PROBABILITY)
                off = np.abs(frames - (event.frame - start_frame))
                cost = EXPECTED_EVENT_COST - EVIDENCE_WEIGHT * math.log(p / (1 - p))
                cost_at = cost + EXPECTED_EVENT_SHIFT_COST * off
                near = off <= EXPECTED_EVENT_REACH_FRAMES
                change = np.where(near, np.minimum(change, cost_at), change)
            self.cost[:, [node for node in _Node if node.kind is kind]] += change[:, None]

    def keep_in_reach(self, frame: int, contact: _Node, feet_from_net: float) -> None:
        """Keeps a contact no nearer the net than a Player that far from it can reach."""
        nearest = max(BALL_RADIUS_FT, feet_from_net - FORWARD_REACH_FT)
        self.y_range[frame, contact, 0 if contact.side > 0 else 1] = nearest * contact.side

    def pin_landing(self, frame: int, landing: CourtPoint) -> None:
        """Fixes a bounce on `frame` to a recorded landing, even if the search put it on the other
        side of the net."""
        for node in (_Node.NEAR_BOUNCE, _Node.FAR_BOUNCE):
            self.y_range[frame, node] = -np.inf, np.inf
            self.mean[frame, node, :2] = landing.x, landing.y
            self.weight[frame, node, :2] = 1 / LANDING_SD_FT


_CONTACT_HEIGHTS = np.arange(0.4, 8.6, 0.2)


def _event_priors(sightings: _Sightings, people: Sequence[_People]) -> _Priors:
    n = len(sightings)
    priors = _Priors(
        np.zeros((n, 4, 3)), np.zeros((n, 4, 3)), np.zeros((n, 4, 2)), np.zeros((n, 4))
    )
    for node in _Node:
        # The ball bounces, and is hit, on the event's own side of the net. It stays its radius
        # clear of the net, so that the sign of `y` always gives the side.
        priors.y_range[:, node] = (
            (-np.inf, -BALL_RADIUS_FT) if node.side < 0 else (BALL_RADIUS_FT, np.inf)
        )
        if node.kind is BallFlightEventKind.BOUNCE:
            priors.mean[:, node] = 0, HALF_COURT_LENGTH_FT / 2 * node.side, BALL_RADIUS_FT
            priors.weight[:, node] = 1 / 12, 1 / 9, 1 / BOUNCE_HEIGHT_SD_FT
            priors.cost[:, node] = BOUNCE_COST
            continue
        for frame, present in enumerate(people):
            _expect_contact(priors, sightings, present, frame, node)
            from_net = present.feet[:, 1] * node.side
            from_net = from_net[from_net > 0]
            # With a Player missing, the one nearest the net may be the one not seen.
            if len(from_net) >= PLAYERS_PER_SIDE:
                priors.keep_in_reach(frame, node, float(from_net.min()))
    return priors


def _expect_contact(
    priors: _Priors, sightings: _Sightings, people: _People, frame: int, contact: _Node
) -> None:
    """Expects a contact on `frame` where one of `people` could make it."""
    mean, weight, cost = _contact_prior(sightings, people, frame, contact.side)
    priors.mean[frame, contact] = mean
    priors.weight[frame, contact] = weight
    priors.cost[frame, contact] = CONTACT_COST + cost


def _allow_only_hitter(
    priors: _Priors, sightings: _Sightings, frame: int, hitter_id: PlayerId, feet: CourtPoint
) -> None:
    """Rules out a contact on `frame` by anyone but the recorded hitter, whose feet are at `feet`:
    neither the other Team nor the hitter's partner."""
    contact, other = _Node.NEAR_CONTACT, _Node.FAR_CONTACT
    if feet.y > 0:
        contact, other = other, contact
    hitter = _People(np.array([[feet.x, feet.y]]), (hitter_id,))
    _expect_contact(priors, sightings, hitter, frame, contact)
    priors.keep_in_reach(frame, contact, abs(feet.y))
    priors.cost[frame, other] = np.inf


type _Vector = tuple[float, float, float]


def _contact_prior(
    sightings: _Sightings, people: _People, frame: int, side: int
) -> tuple[_Vector, _Vector, float]:
    """The mean, weight and extra cost of a contact: near a Player's feet on that side, on the
    ball's line of sight."""
    height_weight = 1 / CONTACT_HEIGHT_SD_FT
    by_unseen = (
        (0.0, 14.0 * side, CONTACT_HEIGHT_FT),
        (1 / 8, 1 / 9, height_weight),
        UNSEEN_PLAYER_COST,
    )
    on_side = people.feet[:, 1] * side > 0
    feet = people.feet[on_side]
    if not len(feet):
        return by_unseen
    seen = sightings.nearest_seen(frame)
    if seen is None or not math.isfinite(sightings.ground[seen, 0]):
        x, y = feet.mean(axis=0).tolist()
        return (x, y, CONTACT_HEIGHT_FT), (1 / 6, 1 / 4, height_weight), UNSEEN_BALL_COST
    sight = sightings.along_sight(seen, _CONTACT_HEIGHTS)
    apart = sight[:, None] - feet[None]
    reach = np.sqrt(apart[..., 0] ** 2 + apart[..., 1] ** 2)
    if (at_ball := people.hitter_in_picture(side)) is not None:
        others = np.array([person != at_ball for person in people.ids])
        reach[:, others[on_side]] = np.inf
    awkward = 0.25 * np.abs(_CONTACT_HEIGHTS - CONTACT_HEIGHT_FT)[:, None]
    height, player = np.unravel_index(int((reach + awkward).argmin()), reach.shape)
    beyond = max(0.0, float(reach[height, player]) - CONTACT_FREE_REACH_FT)
    reach_cost = 2 * (beyond / CONTACT_REACH_FT) ** 2
    if len(feet) < PLAYERS_PER_SIDE and reach_cost > UNSEEN_PLAYER_COST:
        return by_unseen  # Too far for the one who is seen, so the other one hit it.
    x, y = sight[height].tolist()
    return (
        (x, y, float(_CONTACT_HEIGHTS[height])),
        (1 / 2.5, 1 / 2.5, height_weight),
        min(MAX_REACH_COST, reach_cost),
    )


# --- Fitting Flights ----------------------------------------------------------------------


class _Equations(NamedTuple):
    """Least squares for the ends of each Flight of a batch, with the spin already worked out."""

    matrix: np.ndarray  # (B, 6, 6)
    right: np.ndarray  # (B, 6)
    spin: np.ndarray  # (B, 3, 7), the spin that suits any ends, as `spin @ (-ends, 1)`.


class _FlightBatch:
    """Flights fitted side by side, on arrays of one row per Flight padded to the longest.

    Alternates between `normal_equations`, whose solution is the best ends of each Flight for the
    current bend and detection weights, and `place` and `bend`, which update those for new ends.
    A Flight's ends are the six numbers `(x, y, z)` at its start, then at its end.
    """

    def __init__(
        self,
        sightings: _Sightings,
        start: np.ndarray,
        end: np.ndarray,
        *,
        rebound: np.ndarray | bool = False,
    ) -> None:
        # Each row holds the start, every frame after it up to the end, and the end itself, which is
        # then repeated.
        first = np.floor(start).astype(int) + 1
        self.last = np.floor(end).astype(int) - first + 2
        steps = np.arange(int(self.last.max()) + 1)
        frames = first[:, None] - 1 + steps
        self.inside = (steps > 0) & (steps < self.last[:, None])
        time = np.where(self.inside, frames, np.where(steps > 0, end[:, None], start[:, None]))
        frames = np.clip(frames, 0, len(sightings) - 1)
        self.used: np.ndarray = self.inside & sightings.seen[frames]
        self.first = first
        self.duration = (end - start) / BROADCAST_FPS
        self._elapsed = (time - start[:, None]) / BROADCAST_FPS
        self.share = self._elapsed / self.duration[:, None]
        self._pixel_rows = np.where(self.used[..., None, None], sightings.pixel_rows[frames], 0.0)
        self._depth_row = sightings.depth_row[frames]
        self._depth = sightings.ground_depth[frames]
        # A picture shown for two frames counts as two detections.
        self._picture_weight = 1 / sightings.pictures
        self._weight = self.used * self._picture_weight
        self._gravity = 0.5 * GRAVITY * self._elapsed * (self.duration[:, None] - self._elapsed)
        self._spin_bend = 0.5 * self._elapsed * (self._elapsed - self.duration[:, None])
        self._spin_precision = np.array(SPIN_SD) ** -2.0
        self._spin = np.zeros((len(start), 3))
        slowness = 1 / (np.array(REBOUND_SPEED_SD) * self.duration[:, None])
        self._slowness = np.where(np.reshape(rebound, (-1, 1)), slowness, 0.0)
        self._speed = np.zeros((len(start), 3))  # Of the rebounds, in `REBOUND_SPEED_SD`.
        self._bend = np.zeros((*frames.shape, 3))
        self._bend[..., 2] = self._gravity
        self._slowed = np.zeros((*frames.shape, 3))  # The velocity that drag takes away.
        self.position = np.zeros((*frames.shape, 3))
        self.residual = np.zeros(frames.shape)  # In `DETECTION_SIGMA_PX`.

    def normal_equations(self) -> _Equations:
        """The least squares of the detections, and the spin that suits each choice of ends."""
        count, steps = self.used.shape
        scale = np.sqrt(self._weight) / (self._depth * DETECTION_SIGMA_PX)
        rows = self._pixel_rows * scale[..., None, None]
        xyz = rows[..., :3]
        share = self.share[..., None, None]
        curve = self._spin_bend[..., None, None]
        design = np.concatenate([xyz * (1 - share), xyz * share, xyz * curve], axis=-1)
        target = -(rows[..., 3] + (xyz @ self._bend[..., None])[..., 0])
        design = design.reshape(count, 2 * steps, 9)
        transposed = design.transpose(0, 2, 1)
        matrix = transposed @ design
        right = transposed @ target.reshape(count, 2 * steps, 1)
        matrix[:, range(6, 9), range(6, 9)] += self._spin_precision
        # The best spin is linear in the ends, so it is eliminated from the equations.
        per_end = np.linalg.solve(
            matrix[:, 6:, 6:], np.concatenate([matrix[:, 6:, :6], right[:, 6:]], axis=-1)
        )
        reduced = matrix[:, :6, :6] - matrix[:, :6, 6:] @ per_end[..., :6]
        reach = self._slowness**2
        axis = np.arange(3)
        for one, other in ((axis, axis + 3), (axis + 3, axis)):
            reduced[:, one, one] += reach
            reduced[:, one, other] -= reach
        reduced_right = (right[:, :6] - matrix[:, :6, 6:] @ per_end[..., 6:])[..., 0]
        return _Equations(reduced, reduced_right, per_end)

    def place(self, ends: np.ndarray, spin: np.ndarray) -> None:
        """Moves the Flights to new ends, with the `spin` of the equations those ends solve, and
        weighs down the detections far from them."""
        share = self.share[..., None]
        self._speed = (ends[:, 3:] - ends[:, :3]) * self._slowness
        self._spin = (spin[..., 6:] - spin[..., :6] @ ends[..., None])[..., 0]
        self.position = (1 - share) * ends[:, None, :3] + share * ends[:, None, 3:] + self._bend
        self.position += self._spin_bend[..., None] * self._spin[:, None]
        depth = (self._depth_row[..., :3] * self.position).sum(-1) + self._depth_row[..., 3]
        self._depth = np.maximum(np.abs(depth), _MIN_DEPTH)
        off = (self._pixel_rows[..., :3] @ self.position[..., None])[..., 0]
        off += self._pixel_rows[..., 3]
        self.residual = np.hypot(off[..., 0], off[..., 1]) / (self._depth * DETECTION_SIGMA_PX)
        excess = self.residual**2 / 2 / MAX_DETECTION_COST
        self._weight = np.where(self.used, self._picture_weight / (1 + excess) ** 2, 0.0)

    def bend(self, ends: np.ndarray) -> None:
        """Bends the Flights between `ends` by gravity and by the drag at their last velocity."""
        middle = self._elapsed - self.duration[:, None] / 2
        velocity = ((ends[:, 3:] - ends[:, :3]) / self.duration[:, None])[:, None] + self._slowed
        velocity = velocity + middle[..., None] * self._spin[:, None]
        velocity[..., 2] -= GRAVITY * middle
        speed = np.sqrt((velocity**2).sum(-1)).clip(max=MAX_DRAG_SPEED)
        gained = self._integrated(-DRAG_PER_FT * speed[..., None] * velocity)
        drift = self._integrated(gained)
        at_end = drift[:, -1:]
        self._slowed = gained - at_end / self.duration[:, None, None]
        self._bend = drift - self.share[..., None] * at_end
        self._bend[..., 2] += self._gravity

    def _integrated(self, rate: np.ndarray) -> np.ndarray:
        """The integral of a `(B, steps, 3)` rate over the time since each start."""
        total = np.zeros_like(rate)
        taken = np.diff(self._elapsed, axis=1)[..., None]
        total[:, 1:] = np.cumsum((rate[:, 1:] + rate[:, :-1]) / 2 * taken, axis=1)
        return total

    def misfit_cost(self) -> np.ndarray:
        """What the detections far from each Flight cost, and its unusual spin or speed."""
        excess = self.residual**2 / 2 / MAX_DETECTION_COST
        most = MAX_DETECTION_COST * self._picture_weight
        missed = np.where(self.used, most * (1 - 1 / (1 + excess)), 0.0).sum(1)
        unusual = (self._spin_precision * self._spin**2).sum(1) + (self._speed**2).sum(1)
        return missed + unusual / 2

    def implausibility_cost(self, ends: np.ndarray) -> np.ndarray:
        """What a Flight costs for being too fast, too high, below the court or under the net."""
        height = self.position[..., 2]
        speed = np.linalg.norm(ends[:, 3:] - ends[:, :3], axis=1) / self.duration
        lowest = np.where(self.inside, height, np.inf).min(1)
        highest = np.where(self.inside, height, -np.inf).max(1)
        at_net = np.where(self.inside, np.abs(self.position[..., 1]), np.inf).argmin(1)
        net_height = height[np.arange(len(height)), at_net]
        crosses = np.sign(ends[:, 1]) != np.sign(ends[:, 4])
        return (
            SPEED_EXCESS_COST * np.maximum(0, speed - MAX_USUAL_SPEED)
            + UNDERGROUND_COST * np.maximum(0, -lowest - UNDERGROUND_TOLERANCE_FT)
            + np.maximum(0, highest - MAX_USUAL_HEIGHT_FT)
            + np.where(crosses, UNDER_NET_COST * np.maximum(0, NET_CLEARANCE_FT - net_height), 0)
        )


class _Ends(NamedTuple):
    """Where the two ends of each Flight of a batch are expected: `(B, 6)` means and weights, and
    the `(B, 2, 2)` range of each end's `y`."""

    mean: np.ndarray
    weight: np.ndarray
    y_range: np.ndarray


def _expected_ends(
    priors: _Priors,
    start: np.ndarray,
    start_node: np.ndarray | _Node,
    end: np.ndarray,
    end_node: np.ndarray | _Node,
) -> _Ends:
    return _Ends(
        np.concatenate([priors.mean[start, start_node], priors.mean[end, end_node]], axis=1),
        np.concatenate([priors.weight[start, start_node], priors.weight[end, end_node]], axis=1),
        np.stack([priors.y_range[start, start_node], priors.y_range[end, end_node]], axis=1),
    )


def _solve_in_range(matrix: np.ndarray, right: np.ndarray, y_range: np.ndarray) -> np.ndarray:
    """Solves a batch of least squares for the `(x, y, z)` of `E` events each, keeping every `y` in
    its `(B, E, 2)` range: one that would leave it is held at the limit, and the rest solved again.

    A held `y` is never released, so the result can be slightly off the best one in range.
    """
    solution = np.linalg.solve(matrix, right[..., None])[..., 0]
    held = np.zeros(y_range.shape[:2], dtype=bool)
    for _ in range(held.shape[1]):
        y = solution[:, 1::3]
        limit = np.clip(y, y_range[..., 0], y_range[..., 1])
        out = (y != limit) & ~held
        if not out.any():
            break
        held |= out
        matrix, right = matrix.copy(), right.copy()
        system, event = np.nonzero(out)
        row = 3 * event + 1
        matrix[system, row] = 0
        matrix[system, row, row] = 1
        right[system, row] = limit[system, event]
        again = np.unique(system)
        solution[again] = np.linalg.solve(matrix[again], right[again][..., None])[..., 0]
    return solution


def _flight_costs(
    sightings: _Sightings, start: np.ndarray, end: np.ndarray, ends: _Ends, iterations: int
) -> np.ndarray:
    """How badly the best Flight between each pair of frames explains the detections between them,
    its expected ends and what a ball can do."""
    costs = np.empty(len(start))
    if not len(start):
        return costs
    size = max(16, _MAX_BATCH_CELLS // (int((end - start).max()) + 1))
    for low in range(0, len(start), size):
        part = slice(low, low + size)
        batch = _FlightBatch(sightings, start[part], end[part])
        mean, precision = ends.mean[part], ends.weight[part] ** 2
        solution = mean
        for iteration in range(iterations):
            if iteration:
                batch.bend(solution)
            matrix, right, spin = batch.normal_equations()
            matrix[:, range(6), range(6)] += precision
            solution = _solve_in_range(matrix, right + precision * mean, ends.y_range[part])
            batch.place(solution, spin)
        costs[part] = (
            batch.misfit_cost()
            + (precision * (solution - mean) ** 2).sum(1) / 2
            + batch.implausibility_cost(solution)
        )
    return costs


def _missed_cost(sightings: _Sightings, start: np.ndarray, end: np.ndarray) -> np.ndarray:
    seen = sightings.seen_between(start, end) / sightings.pictures
    return MISSED_DETECTION_COST * np.maximum(0, end - start - 1 - seen)


# --- Choosing the events ------------------------------------------------------------------


def _candidate_frames(
    length: int, recorded: Mapping[int, BallFlightEventKind], expected: Collection[int]
) -> np.ndarray:
    """The frames that may hold an event: a coarse grid, and every recorded or likely event."""
    fixed = np.array(sorted(recorded), dtype=int)
    frames = np.array(sorted(expected), dtype=int)
    grid = np.arange(0, length, CANDIDATE_STEP_FRAMES)
    for taken, clearance in ((frames, 1), (fixed, RECORDED_EVENT_CLEARANCE_FRAMES)):
        if len(taken):
            grid = grid[np.abs(grid[:, None] - taken).min(1) > clearance]
    return np.unique(np.concatenate([grid, frames, fixed]))


class _CandidateFlights(NamedTuple):
    """Flights between candidate frames, as indices into them, with a cost for each pair of
    `_FLIGHTS` ends (infinite where that pair was ruled out)."""

    start: np.ndarray  # (F,)
    end: np.ndarray  # (F,)
    cost: Mapping[tuple[_Node, _Node], np.ndarray]


def _candidate_flights(
    sightings: _Sightings,
    priors: _Priors,
    frames: np.ndarray,
    is_recorded: np.ndarray,
    is_expected: np.ndarray,
) -> _CandidateFlights:
    """Every Flight worth considering. Each pair of frames is first fitted once with its ends left
    free, which rules most of them out before they are fitted for each pair of events."""
    first = np.searchsorted(frames, frames + MIN_HOP_FRAMES)
    count = np.searchsorted(frames, frames + MAX_FLIGHT_FRAMES, side="right") - first
    start = np.arange(len(frames)).repeat(count)
    end = np.arange(len(start)) + (first - np.cumsum(count) + count).repeat(count)
    length = frames[end] - frames[start]
    recorded_before = np.concatenate([[0], np.cumsum(is_recorded)])
    seen = sightings.seen_between(frames[start], frames[end])
    known = is_recorded | is_expected
    # Too short to be judged by its detections: believed only between two events known otherwise.
    hop = (length <= MAX_HOP_FRAMES) & known[start] & known[end]
    enough = np.maximum(
        MIN_FLIGHT_DETECTIONS, MIN_FLIGHT_DETECTION_SHARE * sightings.pictures * (length - 1)
    )
    keep = (
        (hop | ((length >= MIN_FLIGHT_FRAMES) & (seen >= enough)))
        & (recorded_before[end] == recorded_before[start + 1])  # Never spans a recorded event.
    )
    start, end, seen, hop = start[keep], end[keep], seen[keep], hop[keep]
    cost = {pair: np.full(len(start), np.inf) for pair in _FLIGHTS}
    start_nodes, end_nodes = (np.array(nodes) for nodes in zip(*_FLIGHTS, strict=True))
    own_costs = np.array(list(_FLIGHTS.values()))

    tries_left = np.full(len(frames), FAILED_FITS_BEFORE_GIVING_UP)
    steps = end - start
    for step in np.unique(steps):
        tried = np.flatnonzero((steps == step) & (tries_left[start] > 0))
        a, b = frames[start[tried]], frames[end[tried]]
        anywhere = _Ends(
            np.tile([0.0, 0.0, 3.0], (len(tried), 2)),
            np.tile([1 / 15, 1 / 20, 1 / 4], (len(tried), 2)),
            np.tile([-np.inf, np.inf], (len(tried), 2, 1)),
        )
        free_cost = _flight_costs(sightings, a, b, anywhere, _SCREENING_ITERATIONS)
        worth = hop[tried] | (free_cost < sightings.idle_cost(seen[tried]) + FLIGHT_COST_SLACK)
        tries_left[start[tried[~worth]]] -= 1
        tries_left[start[tried[worth]]] = FAILED_FITS_BEFORE_GIVING_UP
        chosen = tried[worth]
        if not len(chosen):
            continue
        a = np.tile(frames[start[chosen]], len(_FLIGHTS))
        b = np.tile(frames[end[chosen]], len(_FLIGHTS))
        ends = _expected_ends(
            priors, a, start_nodes.repeat(len(chosen)), b, end_nodes.repeat(len(chosen))
        )
        fitted = _flight_costs(sightings, a, b, ends, _FIT_ITERATIONS)
        fitted += _missed_cost(sightings, a, b)
        by_pair = fitted.reshape(len(_FLIGHTS), -1) + own_costs[:, None]
        for pair, pair_costs in zip(_FLIGHTS, by_pair, strict=True):
            long_enough = frames[end[chosen]] - frames[start[chosen]] >= _shortest(*pair)
            cost[pair][chosen] = np.where(long_enough, pair_costs, np.inf)
    return _CandidateFlights(start, end, cost)


def _find_chains(
    sightings: _Sightings,
    priors: _Priors,
    recorded: Mapping[int, BallFlightEventKind],
    expected: Collection[int],
) -> list[_Chain]:
    """The cheapest sequence of events and Flights through the segment, by dynamic programming over
    the candidate frames.

    After each frame the ball is either in a Flight that starts there, from one of the four
    `_Node`s, or idle. An idle stretch pays for every detection in it, and lasts at least
    `MIN_REPEAT_FRAMES`, so the path can't break at an event and start again at the same one. It
    can't pass a recorded event: it stops there, at a high cost, and another one may start. So the
    search always succeeds, and every recorded event is used if any Flight can reach it.
    """
    frames = _candidate_frames(len(sightings), recorded, expected)
    is_recorded = np.array([int(frame) in recorded for frame in frames])
    is_expected = np.array([int(frame) in expected for frame in frames])
    flights = _candidate_flights(sightings, priors, frames, is_recorded, is_expected)
    by_end = np.argsort(flights.end, kind="stable")
    first_ending = np.searchsorted(flights.end[by_end], np.arange(len(frames) + 1))

    entry_cost = priors.cost[frames]
    entry_cost[:, [_Node.NEAR_BOUNCE, _Node.FAR_BOUNCE]] += IDLE_TO_BOUNCE_COST
    event_cost = np.full((len(frames), len(_Node)), np.inf)
    # The event before each one, as a candidate index and node, or None after an idle stretch.
    previous: dict[tuple[int, _Node], tuple[int, _Node] | None] = {}
    # Idling from frame `i` to `j` costs `idled[j] - idled[i]`.
    idled = sightings.idle_cost(sightings.seen_before[frames])
    # The idle stretches that can still go on: the event each follows, as a candidate index and
    # node, or None for the segment's start, and its cost less the `idled` before it.
    stretches: list[tuple[tuple[int, _Node] | None, float]] = [(None, 0.0)]
    idle_since: dict[int, tuple[int, _Node] | None] = {}

    for j, frame in enumerate(frames):
        ending = by_end[first_ending[j] : first_ending[j + 1]]
        for (start_node, end_node), flight_cost in flights.cost.items():
            if not len(ending):
                break
            totals = event_cost[flights.start[ending], start_node] + flight_cost[ending]
            best = int(totals.argmin())
            total = totals[best] + priors.cost[frame, end_node]
            if total < event_cost[j, end_node]:
                event_cost[j, end_node] = total
                previous[j, end_node] = (int(flights.start[ending[best]]), start_node)

        gap_cost = RECORDED_GAP_COST if is_recorded[j] else 0.0
        idle_since[j], idle_before = min(
            (
                (since, cost)
                for since, cost in stretches
                if since is None or is_recorded[j] or frame - frames[since[0]] >= MIN_REPEAT_FRAMES
            ),
            key=lambda stretch: stretch[1],
            default=(None, np.inf),
        )
        entered = idle_before + idled[j] + entry_cost[j] + gap_cost
        cheaper = entered < event_cost[j]
        # Entering and leaving an event with no Flight explains nothing, unless it is recorded.
        leaving = np.minimum(entered, event_cost[j]) if is_recorded[j] else event_cost[j].copy()
        event_cost[j, cheaper] = entered[cheaper]
        for node in _Node:
            if cheaper[node]:
                previous[j, node] = None
        if is_recorded[j]:
            stretches = []
        left = _Node(int(leaving.argmin()))
        if math.isfinite(leaving[left]):
            stretches.append(((j, left), float(leaving[left] + gap_cost - idled[j])))

    chains: list[_Chain] = []
    after = min(stretches, key=lambda stretch: stretch[1], default=(None, 0.0))[0]
    while after is not None:
        j, node = after
        chain = [_Event(int(frames[j]), node, float(frames[j]))]
        while (before := previous[j, node]) is not None:
            j, node = before
            chain.append(_Event(int(frames[j]), node, float(frames[j])))
        after = idle_since[j]
        if len(chain) > 1:
            chains.append(chain[::-1])
    return chains[::-1]


def _shortest(start: _Node, end: _Node) -> int:
    """The fewest frames a Flight between two events can last."""
    if (start, end) in _REBOUNDS:
        return MIN_HOP_FRAMES
    if start.kind is end.kind is BallFlightEventKind.BOUNCE:
        return MIN_REPEAT_FRAMES
    return MIN_FLIGHT_FRAMES if start.side == end.side else MIN_CROSSING_FRAMES


def _meeting_costs(
    sightings: _Sightings, priors: _Priors, before: _Event, moved: Sequence[_Event], after: _Event
) -> np.ndarray:
    """How badly the best two Flights that meet at each of the `moved` events explain the detections
    from `before` to `after`. They share the event's position, which is what fixes its time: only at
    the right moment do the two paths meet where the ball can be."""
    count = len(moved)
    time = np.array([event.time for event in moved])
    node = moved[0].node
    into = _FlightBatch(
        sightings,
        np.full(count, before.time),
        time,
        rebound=(before.node, node) in _REBOUNDS,
    )
    out_of = _FlightBatch(
        sightings, time, np.full(count, after.time), rebound=(node, after.node) in _REBOUNDS
    )
    frames = np.array([[before.frame, event.frame, after.frame] for event in moved])
    nodes = np.array([before.node, node, after.node])
    mean = priors.mean[frames, nodes].reshape(count, 9)
    precision = priors.weight[frames, nodes].reshape(count, 9) ** 2
    y_range = priors.y_range[frames, nodes]
    solution = mean
    parts = ((into, slice(0, 6)), (out_of, slice(3, 9)))
    for iteration in range(_MEETING_ITERATIONS):
        matrix, right = np.zeros((count, 9, 9)), precision * mean
        matrix[:, range(9), range(9)] = precision
        spins: list[np.ndarray] = []
        for batch, span in parts:
            if iteration:
                batch.bend(solution[:, span])
            flight_matrix, flight_right, spin = batch.normal_equations()
            spins.append(spin)
            matrix[:, span, span] += flight_matrix
            right[:, span] += flight_right
        solution = _solve_in_range(matrix, right, y_range)
        for (batch, span), spin in zip(parts, spins, strict=True):
            batch.place(solution[:, span], spin)
    return (precision * (solution - mean) ** 2).sum(1) / 2 + sum(
        batch.misfit_cost() + batch.implausibility_cost(solution[:, span]) for batch, span in parts
    )


def _retime(
    sightings: _Sightings,
    priors: _Priors,
    recorded: Mapping[int, BallFlightEventKind],
    chain: _Chain,
    earliest: int,
    latest: int,
) -> _Chain:
    """Moves each event to its best moment, within `earliest` and `latest`: first by whole frames,
    then by parts of one. A recorded event keeps its frame, but may have happened just beside it."""
    chain = list(chain)
    earliest = max([earliest, *(f + 1 for f in recorded if f < chain[0].frame)])
    latest = min([latest, *(f - 1 for f in recorded if f > chain[-1].frame)])
    for reach, step in RETIME_PASSES:
        moves = np.arange(-reach, reach + step / 2, step)
        for i, event in enumerate(chain):
            fixed = event.frame in recorded
            before = chain[i - 1] if i else None
            after = chain[i + 1] if i + 1 < len(chain) else None
            if (before is None or after is None) and (fixed or step < 1):
                continue  # With one Flight, nothing tells the moment more closely.
            low = earliest if before is None else before.time + _shortest(before.node, event.node)
            high = latest if after is None else after.time - _shortest(event.node, after.node)
            if fixed:
                low = max(low, event.frame - RECORDED_EVENT_SLACK_FRAMES)
                high = min(high, event.frame + RECORDED_EVENT_SLACK_FRAMES)
            times = event.time + moves
            times = times[(times >= low) & (times <= high)]
            if len(times) < 2:
                continue
            frames = np.floor(times + 0.5).astype(int)
            moved = [
                _Event(event.frame if fixed else int(frame), event.node, float(time))
                for frame, time in zip(frames, times, strict=True)
            ]
            if fixed:
                cost = EXPECTED_EVENT_SHIFT_COST * np.abs(times - event.frame)
            else:
                cost = priors.cost[frames, event.node].copy()
            if before is not None and after is not None:
                cost += _meeting_costs(sightings, priors, before, moved, after)
                cost += _missed_cost(sightings, np.full(len(frames), before.frame), frames)
                cost += _missed_cost(sightings, frames, np.full(len(frames), after.frame))
            elif before is not None:  # Detections left outside the chain are idle.
                start = np.full(len(frames), before.frame)
                ends = _expected_ends(priors, start, before.node, frames, event.node)
                cost += _flight_costs(
                    sightings, np.full(len(times), before.time), times, ends, _FIT_ITERATIONS
                )
                cost += _missed_cost(sightings, start, frames)
                cost -= sightings.idle_cost(sightings.seen_before[frames])
            elif after is not None:
                end = np.full(len(frames), after.frame)
                ends = _expected_ends(priors, frames, event.node, end, after.node)
                cost += _flight_costs(
                    sightings, times, np.full(len(times), after.time), ends, _FIT_ITERATIONS
                )
                cost += _missed_cost(sightings, frames, end)
                cost += sightings.idle_cost(sightings.seen_before[frames])
            chain[i] = moved[int(cost.argmin())]
    return chain


# --- The final path -----------------------------------------------------------------------


class _Fix(NamedTuple):
    """The ball's fitted position on one frame, and the likely error of its court point."""

    x: float
    y: float
    z: float
    error_ft: float


def _solve_chain(sightings: _Sightings, priors: _Priors, chain: _Chain) -> dict[int, _Fix]:
    """The ball on each frame of the chain's supported Flights. All the chain's events are solved
    together, so that each Flight also informs its neighbours."""
    frames, nodes = np.array([e.frame for e in chain]), np.array([e.node for e in chain])
    mean, precision = priors.mean[frames, nodes].ravel(), priors.weight[frames, nodes].ravel() ** 2
    y_range = priors.y_range[frames, nodes]
    times = np.array([event.time for event in chain])
    rebound = np.array([(a.node, b.node) in _REBOUNDS for a, b in pairwise(chain)])
    batch = _FlightBatch(sightings, times[:-1], times[1:], rebound=rebound)
    spans = [slice(3 * i, 3 * i + 6) for i in range(len(chain) - 1)]
    matrix = np.diag(precision)
    ends = np.zeros((len(spans), 6))
    for iteration in range(_CHAIN_ITERATIONS):
        if iteration:
            batch.bend(ends)
        matrix, right = np.diag(precision), precision * mean
        flights = batch.normal_equations()
        for span, flight_matrix, flight_right in zip(
            spans, flights.matrix, flights.right, strict=True
        ):
            matrix[span, span] += flight_matrix
            right[span] += flight_right
        solution = _solve_in_range(matrix[None], right[None], y_range[None])[0]
        ends = np.stack([solution[span] for span in spans])
        batch.place(ends, flights.spin)
    # Leaves out the `y` ranges on purpose: a `y` held at its limit is no surer than the detections
    # that pushed it there, so its error stays as large as without the limit.
    covariance = np.linalg.inv(matrix)

    detections = batch.used.sum(1)
    inliers = (batch.used & (batch.residual < INLIER_SIGMAS)).sum(1) / np.maximum(1, detections)
    needed = MIN_SUPPORTING_DETECTIONS * sightings.pictures
    supported = (inliers >= MIN_INLIER_SHARE) & (detections >= needed)
    # A Flight too short or too hidden to be sure of by itself is held by the ones on both sides.
    held = np.zeros_like(supported)
    held[1:-1] = (
        (detections[1:-1] < needed)
        & (batch.duration[1:-1] <= MAX_HELD_FRAMES / BROADCAST_FPS)
        & supported[:-2]
        & supported[2:]
    )

    fixes: dict[int, _Fix] = {}
    for i, span in enumerate(spans):
        if not (supported[i] or held[i]):
            continue
        steps = int(batch.last[i]) + 1
        share = batch.share[i, :steps]
        # Ground variance along the line between the ends, from their joint covariance.
        block = covariance[span, span]
        variance = (
            (1 - share) ** 2 * (block[0, 0] + block[1, 1])
            + 2 * share * (1 - share) * (block[0, 3] + block[1, 4])
            + share**2 * (block[3, 3] + block[4, 4])
        )
        error = np.sqrt(
            MODEL_ERROR_SCALE**2 * np.maximum(0, variance)
            + BASE_ERROR_FT**2
            + (OUTLIER_ERROR_FT * (1 - inliers[i]) * supported[i]) ** 2
        )
        for step in range(steps):
            # The ends are shown on their events' frames, so a bounce is seen on the ground.
            frame = int(batch.first[i]) + step - 1
            if step == 0:
                frame = chain[i].frame
            elif step == steps - 1:
                frame = chain[i + 1].frame
            elif frame in (chain[i].frame, chain[i + 1].frame):
                continue
            fix = _Fix(*batch.position[i, step].tolist(), float(error[step]))
            # An event shared by two supported Flights takes the surer one's error.
            if frame not in fixes or fix.error_ft < fixes[frame].error_ft:
                fixes[frame] = fix
    return fixes


def _hitter_near(people: _People, fix: _Fix, side: int) -> PlayerId | None:
    """The tracked Player who most likely made a contact on their side of the net."""
    if (at_ball := people.hitter_in_picture(side)) is not None:
        return at_ball
    reach = [
        (math.hypot(x - fix.x, y - fix.y), player_id)
        for (x, y), player_id in zip(people.feet.tolist(), people.ids, strict=True)
        if player_id is not None and y * side > 0
    ]
    distance, hitter = min(reach, key=lambda item: item[0], default=(math.inf, None))
    return hitter if distance <= HITTER_MAX_REACH_FT else None


def _without_repeats(events: Sequence[BallFlightEvent]) -> tuple[BallFlightEvent, ...]:
    """The events without the contacts that repeat a recorded one (`SAME_CONTACT_FRAMES`)."""
    contacts = [event for event in events if event.kind is BallFlightEventKind.CONTACT]
    recorded = [event for event in contacts if event.recorded]
    repeats = {
        found.frame
        for found in contacts
        for known in recorded
        if not found.recorded
        and abs(found.frame - known.frame) <= SAME_CONTACT_FRAMES
        and (found.point.y > 0) == (known.point.y > 0)
        and not any(
            min(found.frame, known.frame) < other.frame < max(found.frame, known.frame)
            and (other.point.y > 0) != (known.point.y > 0)
            for other in contacts
        )
    }
    return tuple(event for event in events if event.frame not in repeats)


def _recorded_events(
    recorded: Sequence[RecordedShot], start_frame: int, length: int
) -> dict[int, BallFlightEventKind]:
    """The segment's recorded events by frame offset. A contact wins over a bounce on its frame."""
    bounces = [shot.bounce_frame for shot in recorded if shot.bounce_frame is not None]
    events = dict.fromkeys(bounces, BallFlightEventKind.BOUNCE)
    events |= dict.fromkeys((s.contact_frame for s in recorded), BallFlightEventKind.CONTACT)
    return {
        frame - start_frame: kind
        for frame, kind in events.items()
        if 0 <= frame - start_frame < length
    }


def _is_recorded(
    event: LikelyEvent, recorded: Mapping[int, BallFlightEventKind], start_frame: int
) -> bool:
    """Whether a likely event is one of the segment's recorded ones."""
    return any(
        kind is event.kind and abs(event.frame - start_frame - frame) <= SAME_RECORDED_EVENT_FRAMES
        for frame, kind in recorded.items()
    )


def _pin_untimed_landings(
    priors: _Priors, chains: Sequence[_Chain], landings: Mapping[int, CourtPoint]
) -> None:
    """Pins each landing that has no Bounce Frame, by its contact's frame, to the bounce found
    straight after that contact, if there is one."""
    for chain in chains:
        for contact, after in zip(chain, chain[1:], strict=False):
            landing = landings.get(contact.frame)
            if (
                landing is not None
                and contact.node.kind is BallFlightEventKind.CONTACT
                and after.node.kind is BallFlightEventKind.BOUNCE
            ):
                priors.pin_landing(after.frame, landing)


def solve_ball_flights(
    solved: SolvedBallSegment,
    court_mapping: CourtMapping,
    players: FramePlayerLookup | None,
    recorded: Sequence[RecordedShot] = (),
    *,
    repeated_frames: Collection[int] = (),
    likely: Sequence[LikelyEvent] | None = None,
) -> SolvedBallFlights:
    """The ball's 3D path through one Play Segment, from either Camera View.

    Recorded Shots fix their contacts, bounces and landings. `likely` is what the event networks
    saw, or None where they haven't run. A repeated frame's detection is left out. A segment with
    no detection on a mapped frame, or whose Calibration puts the camera somewhere impossible, has
    no Flights.
    """
    start_frame, length = solved.start_frame, len(solved.points)
    nothing = SolvedBallFlights(start_frame, solved.end_frame, (), ())
    sightings = _observe(solved, court_mapping, repeated_frames)
    if sightings is None:
        return nothing
    # From beside the court partners stand one behind the other, so the fit confuses them. From
    # behind it, a ball at someone's box may still be on its way to another.
    beside = abs(sightings.camera.y) < HALF_COURT_LENGTH_FT
    people = [
        _people_at(players, start_frame + offset, ball if beside else None)
        for offset, ball in enumerate(solved.points)
    ]
    priors = _event_priors(sightings, people)
    fixed = _recorded_events(recorded, start_frame, length)
    expected: frozenset[int] = frozenset()
    if likely is not None:
        unrecorded = [event for event in likely if not _is_recorded(event, fixed, start_frame)]
        priors.weigh_likely_events(unrecorded, start_frame)
        expected = frozenset(
            frame
            for event in unrecorded
            for step in EXPECTED_EVENT_STEPS
            if 0 <= (frame := event.frame - start_frame + step) < length
        )
    for frame, kind in fixed.items():
        priors.allow_only(frame, kind)
    recorded_hitters = {shot.contact_frame - start_frame: shot.hitter_id for shot in recorded}
    for frame, hitter_id in recorded_hitters.items():
        # Without the hitter's position their side isn't known, so the search picks it.
        if hitter_id is None or frame not in fixed:
            continue
        if (feet := people[frame].feet_of(hitter_id)) is not None:
            _allow_only_hitter(priors, sightings, frame, hitter_id, feet)
    untimed_landings: dict[int, CourtPoint] = {}
    for shot in recorded:
        if shot.landing is None:
            continue
        if shot.bounce_frame is None:
            untimed_landings[shot.contact_frame - start_frame] = shot.landing
        elif fixed.get(shot.bounce_frame - start_frame) is BallFlightEventKind.BOUNCE:
            priors.pin_landing(shot.bounce_frame - start_frame, shot.landing)

    found = _find_chains(sightings, priors, fixed, expected)
    chains: list[_Chain] = []
    for i, chain in enumerate(found):
        earliest = chains[-1][-1].frame + 1 if chains else 0
        latest = found[i + 1][0].frame - 1 if i + 1 < len(found) else length - 1
        chains.append(_retime(sightings, priors, fixed, chain, earliest, latest))
    _pin_untimed_landings(priors, chains, untimed_landings)

    points: list[BallFlightPoint] = []
    events: list[BallFlightEvent] = []
    for chain in chains:
        fixes = _solve_chain(sightings, priors, chain)
        by_frame = {
            frame: BallFlightPoint(
                frame=start_frame + frame,
                x=round(fix.x, OUTPUT_DECIMALS),
                y=round(fix.y, OUTPUT_DECIMALS),
                height=round(max(0.0, fix.z), OUTPUT_DECIMALS),
                error_ft=round(fix.error_ft, OUTPUT_DECIMALS),
            )
            for frame, fix in sorted(fixes.items())
        }
        points.extend(by_frame.values())
        for frame, node, _time in chain:
            if frame not in by_frame:
                continue
            hitter: PlayerId | None = None
            if node.kind is BallFlightEventKind.CONTACT:
                hitter = recorded_hitters.get(frame) or _hitter_near(
                    people[frame], fixes[frame], node.side
                )
            events.append(BallFlightEvent(node.kind, by_frame[frame], hitter, frame in fixed))
    return SolvedBallFlights(start_frame, solved.end_frame, tuple(points), _without_repeats(events))


# --- Cache format -------------------------------------------------------------------------


def ball_flights_cache_key(
    segment: PlaySegment,
    ball_layer2_key: str,
    player_layer2_key: str | None,
    recorded: Sequence[RecordedShot],
    *,
    repeated_frames: Collection[int] = (),
    likely: Sequence[LikelyEvent] | None = None,
    method_version: int = BALL_FLIGHTS_METHOD_VERSION,
) -> str:
    """Stable 32-char lowercase sha256 hex keying Flights to everything they are fitted from."""
    payload = {
        "kind": "ball_flights",
        "payload_version": BALL_FLIGHTS_PAYLOAD_VERSION,
        "method_version": method_version,
        "segment": {
            "start": segment.start_frame,
            "end": segment.end_frame,
            "view": segment.camera_view.value,
        },
        "ball_l2": ball_layer2_key,
        "player_l2": player_layer2_key,
        "recorded": [
            {
                "contact": shot.contact_frame,
                "hitter": None if shot.hitter_id is None else str(shot.hitter_id),
                "bounce": shot.bounce_frame,
                "landing": None if shot.landing is None else [shot.landing.x, shot.landing.y],
            }
            for shot in recorded
        ],
        "repeated_frames": sorted(repeated_frames),
        "likely": None
        if likely is None
        else [[event.kind.value, event.frame, event.probability] for event in likely],
    }
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:32]


@dataclass(frozen=True)
class _CachedFlights:
    payload_version: int
    method_version: int
    key: str
    flights: SolvedBallFlights


_CACHED_FLIGHTS = TypeAdapter(_CachedFlights)


def flights_max_bytes(frame_count: int) -> int:
    """Upper bound on a valid ball-flights JSON payload size for `frame_count` frames."""
    return _MAX_HEADER_BYTES + _MAX_BYTES_PER_FRAME * max(1, frame_count)


def encode_ball_flights(
    key: str, solved: SolvedBallFlights, *, method_version: int = BALL_FLIGHTS_METHOD_VERSION
) -> bytes:
    """Serialises `SolvedBallFlights` to compact UTF-8 JSON."""
    return _CACHED_FLIGHTS.dump_json(
        _CachedFlights(BALL_FLIGHTS_PAYLOAD_VERSION, method_version, key, solved)
    )


def decode_ball_flights(
    key: str,
    segment: PlaySegment,
    data: bytes,
    *,
    method_version: int = BALL_FLIGHTS_METHOD_VERSION,
) -> SolvedBallFlights | None:
    """Parses cached ball-flights JSON, returning None if invalid, corrupt, or mismatched."""
    if len(data) > flights_max_bytes(segment.end_frame - segment.start_frame + 1):
        return None
    try:
        cached = _CACHED_FLIGHTS.validate_json(data, strict=True)
    except ValueError:
        return None
    flights = cached.flights
    if (cached.payload_version, cached.method_version, cached.key) != (
        BALL_FLIGHTS_PAYLOAD_VERSION,
        method_version,
        key,
    ) or (flights.start_frame, flights.end_frame) != (segment.start_frame, segment.end_frame):
        return None
    return flights
