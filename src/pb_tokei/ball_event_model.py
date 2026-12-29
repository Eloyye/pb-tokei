"""A learned contact and bounce detector's inputs, output decoding and scoring, without torch.

The networks (`vision_tasks.event_networks`) read the ball's tracked path and the people near it,
and one of them a small picture around the ball as well. Each gives every frame a contact and a
bounce score. Everything here is in image coordinates, so it also covers Sideline View and Matches
without a Calibration.
"""

from __future__ import annotations

from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass, replace

import numpy as np

from pb_tokei.ball_events import match_frames
from pb_tokei.ball_labels import BallMark, LabelledClip
from pb_tokei.ball_tracking import SolvedBallSegment
from pb_tokei.rally_log import CameraView
from pb_tokei.vision_tasks.player_layer1 import SegmentDetections

MARKS = (BallMark.CONTACT, BallMark.BOUNCE)
"""The network's output channels, in order."""

CONTEXT_FRAMES = 32
"""Track frames kept either side of a Label Clip. The network sees them but never trains on them,
since nobody checked them for events."""

MAX_BOXES = 8
"""People kept per frame, by detection score."""

MAX_REPEAT_SPAN_FRAMES = 6
"""Longest gap between two real pictures filled in across repeated frames."""

MIN_SEPARATION_FRAMES = 8
"""Closest two events of one kind may be, as in the event rules."""

EDGE_FRAMES = 3
"""An unmatched detection this close to a Label Clip's first or last frame isn't counted. Many
clips were cut right beside a hit, which nobody could mark because it lies just outside."""

THRESHOLDS = tuple(round(0.05 * i, 2) for i in range(2, 19))

_STEPS = (1, 2, 4)
_MOTION_SCALE = 30.0
"""Brings per-frame motion, about 0.003 to 0.03 of the image, to about 0.1 to 1."""
_FAR = 3.0
"""Cap on the distance to a person, in heights of their box."""

FEATURE_COUNT = 6 + 5 * len(_STEPS) + 4

type Frames = Mapping[BallMark, tuple[int, ...]]


@dataclass(frozen=True, kw_only=True)
class EventTrack:
    """What the network reads: a ball track and the people around it. Row `i` is frame
    `first_frame + i`."""

    first_frame: int
    ball: np.ndarray
    """`(frames, 3)`: x, y and confidence. NaN where there is no ball."""
    interpolated: np.ndarray
    repeated: np.ndarray
    boxes: np.ndarray
    """`(frames, MAX_BOXES, 4)`: x1, y1, x2, y2. NaN where there are fewer people."""

    def __post_init__(self) -> None:
        n = len(self.ball)
        if self.ball.shape != (n, 3) or self.boxes.shape != (n, MAX_BOXES, 4):
            raise ValueError("ball must be (frames, 3) and boxes (frames, MAX_BOXES, 4)")
        if self.interpolated.shape != (n,) or self.repeated.shape != (n,):
            raise ValueError("Every track array needs one row per frame")


@dataclass(frozen=True, kw_only=True)
class EventClip(EventTrack):
    """One Label Clip's track, with up to `CONTEXT_FRAMES` either side."""

    clip_id: str
    tournament: str
    camera_view: CameraView
    start_frame: int
    end_frame: int
    marks: Frames

    def __post_init__(self) -> None:
        super().__post_init__()
        n = len(self.ball)
        if not self.first_frame <= self.start_frame <= self.end_frame < self.first_frame + n:
            raise ValueError("The track must cover the whole Label Clip")

    @property
    def scored(self) -> slice:
        """The rows inside the Label Clip."""
        return slice(self.start_frame - self.first_frame, self.end_frame - self.first_frame + 1)


def build_event_track(
    solved: SolvedBallSegment,
    detections: SegmentDetections | None,
    repeated_frames: Collection[int],
    first_frame: int | None = None,
    last_frame: int | None = None,
) -> EventTrack:
    """The track over `first_frame` to `last_frame`, or the whole Play Segment."""
    frames = range(
        solved.start_frame if first_frame is None else first_frame,
        (solved.end_frame if last_frame is None else last_frame) + 1,
    )
    ball = np.full((len(frames), 3), np.nan, dtype=np.float32)
    interpolated = np.zeros(len(frames), dtype=bool)
    for i, frame in enumerate(frames):
        point = solved.point_at(frame)
        if point is not None:
            ball[i] = point.x, point.y, point.confidence
            interpolated[i] = point.interpolated
    return EventTrack(
        first_frame=frames.start,
        ball=ball,
        interpolated=interpolated,
        repeated=np.array([f in repeated_frames for f in frames], dtype=bool),
        boxes=_boxes(detections, frames),
    )


def build_event_clip(
    labelled: LabelledClip,
    *,
    clip_id: str,
    tournament: str,
    solved: SolvedBallSegment,
    detections: SegmentDetections | None,
    repeated_frames: Collection[int],
) -> EventClip:
    clip = labelled.clip
    if not solved.start_frame <= clip.start_frame <= clip.end_frame <= solved.end_frame:
        raise ValueError(f"The ball track doesn't cover Label Clip {clip_id}")
    track = build_event_track(
        solved,
        detections,
        repeated_frames,
        max(solved.start_frame, clip.start_frame - CONTEXT_FRAMES),
        min(solved.end_frame, clip.end_frame + CONTEXT_FRAMES),
    )
    return EventClip(
        clip_id=clip_id,
        tournament=tournament,
        camera_view=clip.camera_view,
        start_frame=clip.start_frame,
        end_frame=clip.end_frame,
        first_frame=track.first_frame,
        ball=track.ball,
        interpolated=track.interpolated,
        repeated=track.repeated,
        boxes=track.boxes,
        marks={
            mark: tuple(sorted(label.frame for label in labelled.labels if label.mark is mark))
            for mark in MARKS
        },
    )


def _boxes(detections: SegmentDetections | None, frames: range) -> np.ndarray:
    """The people on each frame, from the nearest sampled one."""
    boxes = np.full((len(frames), MAX_BOXES, 4), np.nan, dtype=np.float32)
    if detections is None or not detections.sample_frames:
        return boxes
    samples = np.array(sorted(detections.sample_frames))
    for i, frame in enumerate(frames):
        sample = int(samples[np.abs(samples - frame).argmin()])
        if abs(sample - frame) > detections.stride:
            continue
        people = sorted(detections.detections.get(sample, ()), key=lambda d: -d.score)
        for j, person in enumerate(people[:MAX_BOXES]):
            boxes[i, j] = person.x1, person.y1, person.x2, person.y2
    return boxes


def _without_repeats(clip: EventTrack) -> np.ndarray:
    """Ball positions with repeated frames placed between the real pictures either side, so the
    ball doesn't seem to stop on them."""
    xy = clip.ball[:, :2].copy()
    xy[clip.repeated] = np.nan
    real = np.flatnonzero(np.isfinite(xy[:, 0]))
    for a, b in zip(real, real[1:], strict=False):
        between = np.arange(int(a) + 1, int(b))
        if 1 < b - a <= MAX_REPEAT_SPAN_FRAMES and clip.repeated[between].all():
            share = ((between - a) / (b - a))[:, None]
            xy[between] = xy[a] + share * (xy[b] - xy[a])
    return xy


def features(clip: EventTrack) -> np.ndarray:
    """`(frames, FEATURE_COUNT)` network inputs, all finite; 0 stands for missing."""
    xy = _without_repeats(clip)
    n = len(xy)
    present = np.isfinite(xy[:, 0])
    columns = [
        present,
        np.where(present, np.nan_to_num(clip.ball[:, 2]), 0),
        present & clip.interpolated,
        clip.repeated,
        xy[:, 0] - 0.5,
        xy[:, 1] - 0.5,
    ]
    for step in _STEPS:
        motion = np.full((n, 2), np.nan, dtype=np.float32)
        motion[step:] = (xy[step:] - xy[: n - step]) * (_MOTION_SCALE / step)
        after = np.full_like(motion, np.nan)
        after[: n - step] = motion[step:]
        turn = np.isfinite(motion[:, 0]) & np.isfinite(after[:, 0])
        columns += [motion[:, 0], motion[:, 1], after[:, 0], after[:, 1], turn]
    columns += list(_nearest_person(xy, clip.boxes).T)
    stacked = np.stack([np.asarray(c, dtype=np.float32) for c in columns], axis=1)
    return np.clip(np.nan_to_num(stacked, nan=0.0), -10, 10)


def _nearest_person(xy: np.ndarray, boxes: np.ndarray) -> np.ndarray:
    """Whether anyone is on the frame with the ball, the signed distance from the ball to the
    nearest person's box in box heights (0 inside it), and that height, which shows how far from
    the camera they stand."""
    x, y = xy[:, 0, None], xy[:, 1, None]
    x1, y1, x2, y2 = np.moveaxis(boxes, 2, 0)
    height = np.maximum(y2 - y1, 1e-3)
    dx = (np.minimum(x - x1, 0) + np.maximum(x - x2, 0)) / height
    dy = (np.minimum(y - y1, 0) + np.maximum(y - y2, 0)) / height
    distance = np.where(np.isfinite(dx + dy), np.hypot(dx, dy), np.inf)
    nearest = distance.argmin(axis=1)
    rows = np.arange(len(xy))
    known = np.isfinite(distance[rows, nearest])
    out = np.zeros((len(xy), 4), dtype=np.float32)
    out[known, 0] = 1
    out[known, 1] = np.clip(dx[rows, nearest][known], -_FAR, _FAR)
    out[known, 2] = np.clip(dy[rows, nearest][known], -_FAR, _FAR)
    out[known, 3] = height[rows, nearest][known]
    return out


def targets(clip: EventClip, sigma: float) -> np.ndarray:
    """`(frames, 2)` scores to learn: 1 on a mark, falling off as a Gaussian."""
    frames = np.arange(len(clip.ball)) + clip.first_frame
    out = np.zeros((len(frames), len(MARKS)), dtype=np.float32)
    for channel, mark in enumerate(MARKS):
        for frame in clip.marks[mark]:
            peak = np.exp(-((frames - frame) ** 2) / (2 * sigma**2))
            out[:, channel] = np.maximum(out[:, channel], peak)
    return out


def mirrored(clip: EventClip) -> EventClip:
    """The clip as if filmed in a mirror."""
    ball = clip.ball.copy()
    ball[:, 0] = 1 - ball[:, 0]
    boxes = clip.boxes[:, :, [2, 1, 0, 3]].copy()
    boxes[:, :, [0, 2]] = 1 - boxes[:, :, [0, 2]]
    return replace(clip, ball=ball, boxes=boxes)


def pick_events(scores: np.ndarray, first_frame: int, threshold: float) -> tuple[int, ...]:
    """Frames where one channel peaks at or above `threshold`, best first when two are close."""
    kept: list[int] = []
    for i in np.argsort(-scores, kind="stable"):
        if scores[i] < threshold:
            break
        if all(abs(int(i) - k) >= MIN_SEPARATION_FRAMES for k in kept):
            kept.append(int(i))
    return tuple(sorted(first_frame + i for i in kept))


@dataclass(frozen=True)
class Tally:
    hits: int = 0
    predicted: int = 0
    marked: int = 0

    def __add__(self, other: Tally) -> Tally:
        return Tally(
            self.hits + other.hits,
            self.predicted + other.predicted,
            self.marked + other.marked,
        )

    @property
    def f1(self) -> float:
        total = self.predicted + self.marked
        return 2 * self.hits / total if total else 0.0


def clip_tally(clip: EventClip, mark: BallMark, predicted: Sequence[int], tolerance: int) -> Tally:
    """Matches as `ball-events eval` does, so the network and the rules are scored alike, but leaves
    out unmatched detections at the clip's edges."""
    pairs = match_frames(sorted(clip.marks[mark]), sorted(predicted), tolerance)
    matched = set(pairs.values())
    counted = sum(
        i in matched or min(f - clip.start_frame, clip.end_frame - f) >= EDGE_FRAMES
        for i, f in enumerate(sorted(predicted))
    )
    return Tally(len(pairs), counted, len(clip.marks[mark]))


def best_threshold(
    clips: Sequence[EventClip],
    scores: Mapping[str, np.ndarray],
    channel: int,
    tolerance: int,
) -> float:
    """The threshold with the best F1 over `clips`. Ties go to the one nearest 0.5. `scores` holds
    the rows inside each Label Clip."""

    def f1(threshold: float) -> float:
        return sum(
            (
                clip_tally(
                    c,
                    MARKS[channel],
                    pick_events(scores[c.clip_id][:, channel], c.start_frame, threshold),
                    tolerance,
                )
                for c in clips
            ),
            Tally(),
        ).f1

    return max(THRESHOLDS, key=lambda t: (f1(t), -abs(t - 0.5)))
