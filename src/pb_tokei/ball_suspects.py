"""Suspect Frames that ball tracking's Layer 2 reveals in Layer 1 proposals.

The ball model sometimes locks onto a decoy (the net base, a court corner, a logo) for a few frames
in the middle of a real trajectory. A frame in the middle of such a run fits its neighbours, so the
Label ball page's own path checks pass it. Layer 2 links only physically possible steps, so a
decoy falls out of the ball's track: here each frame gets the reasons Layer 2 gives to doubt its
proposal. A frame with any reason is never bulk-accepted.
"""

from __future__ import annotations

import math
from collections import Counter
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from enum import StrEnum

from pb_tokei.ball_labels import BallLabel, LabelledClip, LabelSource
from pb_tokei.ball_tracking import SOLVER_PARAMS, solve_layer1
from pb_tokei.rally_log import CameraView, PlaySegment
from pb_tokei.vision_tasks.ball import SegmentBall


class SuspectReason(StrEnum):
    """Why Layer 2 doubts a frame's proposal."""

    DROPPED_BY_TRACKER = "dropped_by_tracker"
    """The model found something here that Layer 2 kept in no ball track."""
    FILLED_IN = "filled_in"
    """The model found nothing here, but Layer 2 bridges the ball across the frame."""
    SHORT_TRACK = "short_track"
    """The frame is on a Layer 2 track with fewer than `SHORT_TRACK_DETECTIONS` detections."""
    TRACK_SWITCH = "track_switch"
    """The frame is within `TRACK_EDGE_FRAMES` of the start or end of a Layer 2 track."""
    STATIONARY = "stationary"
    """The proposal sits still with its neighbours for `STATIONARY_MIN_FRAMES` frames or more,
    or its whole Layer 2 track covers less ground than the ball may move in one frame."""


SHORT_TRACK_DETECTIONS = 10
"""Detections below which a Layer 2 track is too short to trust. It matches Layer 2's
`STATIC_MIN_DETECTIONS` today, but on purpose doesn't follow it."""

TRACK_EDGE_FRAMES = 2
"""Frames at each end of a Layer 2 track where the tracker may be switching objects."""

STATIONARY_MIN_FRAMES = 5
"""Consecutive proposals inside Layer 2's static diameter that make a still run suspect."""

type FrameSuspects = tuple[frozenset[SuspectReason], ...]
"""Reasons per frame of a Play Segment: `[i]` is frame `start_frame + i`."""


def tracker_suspects(layer1: SegmentBall, camera_view: CameraView) -> FrameSuspects:
    """Each frame's reasons to doubt `layer1`'s proposal there, from a Layer 2 solve."""
    params = SOLVER_PARAMS[camera_view]
    solved = solve_layer1(layer1, camera_view=camera_view).points
    reasons: list[set[SuspectReason]] = [set() for _ in layer1.points]

    detections = Counter(p.track_id for p in solved if p is not None and not p.interpolated)
    extents: dict[int, tuple[float, float, float, float]] = {}
    for p in solved:
        if p is not None and not p.interpolated:
            lo_x, hi_x, lo_y, hi_y = extents.get(p.track_id, (p.x, p.x, p.y, p.y))
            extents[p.track_id] = (min(lo_x, p.x), max(hi_x, p.x), min(lo_y, p.y), max(hi_y, p.y))
    # A decoy jitters around one spot, so its track spans less than one frame's longest step.
    still_tracks = {
        track
        for track, (lo_x, hi_x, lo_y, hi_y) in extents.items()
        if math.hypot(hi_x - lo_x, hi_y - lo_y) < params.max_step_per_frame
    }
    spans: dict[int, tuple[int, int]] = {}
    for i, point in enumerate(solved):
        if point is None:
            continue
        first, _ = spans.get(point.track_id, (i, i))
        spans[point.track_id] = (first, i)
        if point.interpolated or layer1.points[i] is None:
            reasons[i].add(SuspectReason.FILLED_IN)
        if detections[point.track_id] < SHORT_TRACK_DETECTIONS:
            reasons[i].add(SuspectReason.SHORT_TRACK)
        if point.track_id in still_tracks:
            reasons[i].add(SuspectReason.STATIONARY)
    for first, last in spans.values():
        for i in range(first, last + 1):
            if min(i - first, last - i) < TRACK_EDGE_FRAMES:
                reasons[i].add(SuspectReason.TRACK_SWITCH)

    for i, (detected, kept) in enumerate(zip(layer1.points, solved, strict=True)):
        if detected is not None and (
            kept is None or kept.interpolated or (kept.x, kept.y) != (detected.x, detected.y)
        ):
            reasons[i].add(SuspectReason.DROPPED_BY_TRACKER)

    for start, end in _still_runs(layer1, params.static_max_diameter):
        for i in range(start, end + 1):
            reasons[i].add(SuspectReason.STATIONARY)
    return tuple(frozenset(r) for r in reasons)


def _still_runs(layer1: SegmentBall, diameter: float) -> Iterable[tuple[int, int]]:
    """Index ranges of `STATIONARY_MIN_FRAMES`+ consecutive proposals within `diameter`."""
    points = layer1.points
    for start, first in enumerate(points):
        if first is None:
            continue
        min_x = max_x = first.x
        min_y = max_y = first.y
        end = start
        while end + 1 < len(points) and (nxt := points[end + 1]) is not None:
            lo_x, hi_x = min(min_x, nxt.x), max(max_x, nxt.x)
            lo_y, hi_y = min(min_y, nxt.y), max(max_y, nxt.y)
            if math.hypot(hi_x - lo_x, hi_y - lo_y) > diameter:
                break
            min_x, max_x, min_y, max_y = lo_x, hi_x, lo_y, hi_y
            end += 1
        if end - start + 1 >= STATIONARY_MIN_FRAMES:
            yield start, end


def failing_bulk_labels(
    labelled: LabelledClip, segment_start: int, suspects: FrameSuspects, model: str
) -> Mapping[int, frozenset[SuspectReason]]:
    """The clip's bulk-accepted labels made against `model` on a frame `suspects` doubts, with
    the reasons. Labels made against another model can't be rechecked and are left out."""
    return {
        label.frame: reasons
        for label in labelled.labels
        if _rechecked(label, model) and (reasons := suspects[label.frame - segment_start])
    }


def _rechecked(label: BallLabel, model: str) -> bool:
    return label.source is LabelSource.BULK_ACCEPTED and label.proposal_model == model


@dataclass(frozen=True)
class RecheckedClip:
    """A Label Clip and its bulk-accepted labels that ball tracking now doubts."""

    video_sha256: str
    labelled: LabelledClip
    failing: Mapping[int, frozenset[SuspectReason]]


def recheck(
    clips: Mapping[str, Sequence[LabelledClip]],
    segments: Mapping[str, Sequence[PlaySegment]],
    layer1_of: Callable[[str, PlaySegment], SegmentBall | None],
    model: str,
) -> Iterator[RecheckedClip]:
    """Each Label Clip in `clips` (by video) that lies in one of its video's `segments` with
    cached ball points, and its failing bulk labels. Other clips are skipped: there is nothing
    to recheck them against. Each segment is solved once."""
    solved: dict[tuple[str, PlaySegment], FrameSuspects | None] = {}
    for sha256, labelled_clips in clips.items():
        for labelled in labelled_clips:
            clip = labelled.clip
            segment = next(
                (
                    s
                    for s in segments.get(sha256, ())
                    if s.camera_view is clip.camera_view
                    and s.start_frame <= clip.start_frame
                    and clip.end_frame <= s.end_frame
                ),
                None,
            )
            if segment is None:
                continue
            if (sha256, segment) not in solved:
                layer1 = layer1_of(sha256, segment)
                solved[sha256, segment] = (
                    None if layer1 is None else tracker_suspects(layer1, segment.camera_view)
                )
            suspects = solved[sha256, segment]
            if suspects is not None:
                failing = failing_bulk_labels(labelled, segment.start_frame, suspects, model)
                yield RecheckedClip(sha256, labelled, failing)
