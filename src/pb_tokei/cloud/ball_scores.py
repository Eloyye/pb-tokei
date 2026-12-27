"""Paired detector and tracker scores on held-out Label Clips."""

from __future__ import annotations

import math
from collections import Counter, defaultdict
from collections.abc import Mapping, Sequence
from typing import NamedTuple

import numpy as np

from pb_tokei.ball_labels import BallLabel, BallMark, ImagePoint, LabelState, Split
from pb_tokei.ball_tracking import TrackedBallPoint, solve_layer1
from pb_tokei.cloud.ball_round import TrainingClip
from pb_tokei.player_vision import DeviceKind
from pb_tokei.vision_tasks.ball import (
    HIT_RADIUS_PX,
    INPUT_HEIGHT,
    INPUT_WIDTH,
    BallPoint,
    SegmentBall,
)

RADIUS_PX = HIT_RADIUS_PX
EVENT_ZONE_RADIUS_FRAMES = 3
"""Frames within ±3 of a contact or bounce mark, where tracking dropouts break event detection."""

type Point = BallPoint | TrackedBallPoint | ImagePoint
type Points = Mapping[str, Sequence[BallPoint | None]]
"""Each clip's point or None on every frame."""
type Peaks = Mapping[str, Sequence[Sequence[BallPoint]]]
"""Each clip's heatmap peaks on every frame, highest first."""


class Detector(NamedTuple):
    """What a checkpoint found: its peaks, and the threshold a detection exceeds."""

    peaks: Peaks
    threshold: float


def _segment(item: TrainingClip, predictions: Points | Detector) -> SegmentBall:
    """`item`'s predictions as a Layer 1 result. Only a `Detector` is solved as production solves
    it: bare `Points` hold no weaker peaks, so the solver has none to bridge gaps with."""
    clip = item.labelled.clip
    if isinstance(predictions, Detector):
        return SegmentBall.from_candidates(
            clip.start_frame,
            clip.end_frame,
            "round",
            predictions.peaks[item.id],
            predictions.threshold,
            DeviceKind.CUDA,
        )
    points = tuple(predictions[item.id])
    return SegmentBall(clip.start_frame, clip.end_frame, "round", points, DeviceKind.CUDA)


class Counts(NamedTuple):
    hits: int
    detections: int
    visible: int


def distance_px(a: Point, b: Point) -> float:
    return math.hypot((a.x - b.x) * INPUT_WIDTH, (a.y - b.y) * INPUT_HEIGHT)


def is_hit(label: BallLabel, point: Point | None) -> bool:
    return (
        label.state is LabelState.VISIBLE
        and point is not None
        and label.point is not None
        and distance_px(point, label.point) <= RADIUS_PX
    )


def count_hits(
    labels: Sequence[BallLabel], points: Sequence[BallPoint | TrackedBallPoint | None]
) -> Counts:
    hits = detections = visible = 0
    for label, point in zip(labels, points, strict=True):
        if label.state is LabelState.OCCLUDED:
            continue
        detections += point is not None
        visible += label.state is LabelState.VISIBLE
        hits += is_hit(label, point)
    return Counts(hits, detections, visible)


def count_event_zone(
    labels: Sequence[BallLabel],
    points: Sequence[BallPoint | TrackedBallPoint | None],
    mark: BallMark | None = None,
    radius: int = EVENT_ZONE_RADIUS_FRAMES,
) -> Counts | None:
    """`count_hits` restricted to frames within ±`radius` of a matching `BallMark`, or None if
    no matching mark exists in `labels`."""
    mark_frames = [
        label.frame
        for label in labels
        if label.mark is not None and (mark is None or label.mark is mark)
    ]
    if not mark_frames:
        return None
    zone_labels: list[BallLabel] = []
    zone_points: list[BallPoint | TrackedBallPoint | None] = []
    for label, point in zip(labels, points, strict=True):
        if any(abs(label.frame - mf) <= radius for mf in mark_frames):
            zone_labels.append(label)
            zone_points.append(point)
    return count_hits(zone_labels, zone_points)


def count_absent(
    labels: Sequence[BallLabel],
    points: Sequence[BallPoint | TrackedBallPoint | None],
) -> tuple[int, int]:
    """Returns `(absent_frames, false_positives_on_absent)`."""
    frames = fp = 0
    for label, point in zip(labels, points, strict=True):
        if label.state is LabelState.ABSENT:
            frames += 1
            fp += point is not None
    return frames, fp


def summary(counts: list[Counts]) -> dict:
    hits, detections, visible = map(int, np.sum(counts, axis=0))
    rng = np.random.default_rng(294)
    samples = rng.choice(np.asarray(counts), size=(2000, len(counts)), axis=0).sum(axis=1)
    f1 = 2 * samples[:, 0] / np.maximum(1, samples[:, 1] + samples[:, 2])
    return {
        "clips": len(counts),
        "hits": hits,
        "detections": detections,
        "visible": visible,
        "precision": hits / max(1, detections),
        "recall": hits / max(1, visible),
        "f1": 2 * hits / max(1, detections + visible),
        "f1_clip_bootstrap_95": np.quantile(f1, [0.025, 0.975]).tolist(),
    }


def raw_f1(clips: Sequence[TrainingClip], predictions: Points) -> float:
    """F1 of the detections on `clips`, pooled over every frame."""
    hits = detections = visible = 0
    for c in clips:
        counts = count_hits(c.labelled.labels, predictions[c.id])
        hits += counts.hits
        detections += counts.detections
        visible += counts.visible
    return 2 * hits / max(1, detections + visible)


def macro_raw_f1(
    clips: Sequence[TrainingClip], predictions: Points
) -> tuple[float, dict[str, float]]:
    """Macro-averaged `raw_f1` across distinct tournaments in `clips`, plus per-tournament scores.

    When all clips share one tournament (or `tournament == ""`), equals `raw_f1`.
    """
    by_tournament: dict[str, list[TrainingClip]] = defaultdict(list)
    for c in clips:
        by_tournament[c.tournament].append(c)
    if len(by_tournament) <= 1:
        score = raw_f1(clips, predictions)
        names = [name for name in by_tournament if name]
        return score, ({names[0]: score} if names else {})
    per_tournament = {
        name: raw_f1(group, predictions) for name, group in sorted(by_tournament.items())
    }
    return sum(per_tournament.values()) / len(per_tournament), per_tournament


def select(f1: Sequence[Mapping[float, float]]) -> tuple[int, float]:
    """The best epoch, counted from 1, and threshold, given each epoch's F1 by threshold. Ties go
    to the earlier epoch, then to the threshold nearest 0.5, then to the lower one."""
    candidates = (
        (-score, epoch, abs(threshold - 0.5), threshold)
        for epoch, scores in enumerate(f1, 1)
        for threshold, score in scores.items()
    )
    _, epoch, _, threshold = min(candidates)
    return epoch, threshold


def _clip_counts(
    clips: Sequence[TrainingClip], predictions: Points | Detector
) -> dict[str, dict[str, list[Counts]]]:
    """Each test clip's raw and tracked counts, by Camera View and for "all", in clip order."""
    result: dict[str, dict[str, list[Counts]]] = {}
    for item in clips:
        if item.split is not Split.TEST:
            continue
        clip = item.labelled.clip
        segment = _segment(item, predictions)
        solved = solve_layer1(segment, camera_view=clip.camera_view)
        labels = item.labelled.labels
        for group in (clip.camera_view.value, "all"):
            scores = result.setdefault(group, {"raw": [], "tracked": []})
            scores["raw"].append(count_hits(labels, segment.points))
            scores["tracked"].append(count_hits(labels, solved.points))
    return result


def _f1(counts: np.ndarray) -> np.ndarray:
    return 2 * counts[..., 0] / np.maximum(1, counts[..., 1] + counts[..., 2])


def paired_difference(
    clips: Sequence[TrainingClip],
    candidate: Points | Detector,
    reference: Points | Detector,
) -> dict:
    """The candidate's F1 minus the reference's on the same test clips, raw and tracked, by
    Camera View, with a 95% interval that resamples whole clips 2,000 times, the same clips for
    both. An interval above 0 means the candidate is better beyond clip-to-clip noise."""
    ours, theirs = _clip_counts(clips, candidate), _clip_counts(clips, reference)
    result: dict = {}
    for group, kinds in ours.items():
        result[group] = {}
        for kind, counts in kinds.items():
            a, b = np.asarray(counts), np.asarray(theirs[group][kind])
            picks = np.random.default_rng(294).integers(0, len(a), size=(2000, len(a)))
            spread = _f1(a[picks].sum(axis=1)) - _f1(b[picks].sum(axis=1))
            result[group][kind] = {
                "f1_difference": float(_f1(a.sum(axis=0)) - _f1(b.sum(axis=0))),
                "f1_difference_clip_bootstrap_95": np.quantile(spread, [0.025, 0.975]).tolist(),
            }
    return result


class _ViewTally:
    """Per-view score accumulators for `evaluate`."""

    def __init__(self) -> None:
        self.frames: int = 0
        self.raw: list[Counts] = []
        self.tracked: list[Counts] = []
        self.ez_raw: list[Counts] = []
        self.ez_tracked: list[Counts] = []
        self.ez_mark_raw: dict[str, list[Counts]] = defaultdict(list)
        self.ez_mark_tracked: dict[str, list[Counts]] = defaultdict(list)
        self.ez_marks: Counter[str] = Counter()
        self.absent_frames: int = 0
        self.absent_raw_fp: int = 0
        self.absent_tracked_fp: int = 0
        self.on_cluster_raw: int = 0
        self.on_cluster_tracked: int = 0


def evaluate(
    clips: list[TrainingClip],
    predictions: Points | Detector,
    clusters: dict[str, list[ImagePoint]] | None = None,
    *,
    event_zone_radius: int = EVENT_ZONE_RADIUS_FRAMES,
) -> dict:
    tallies: dict[str, _ViewTally] = {}

    for item in clips:
        if item.split is not Split.TEST:
            continue
        clip = item.labelled.clip
        segment = _segment(item, predictions)
        points = segment.points
        labels = item.labelled.labels
        detected = count_hits(labels, points)
        solved = solve_layer1(segment, camera_view=clip.camera_view)
        linked = count_hits(labels, solved.points)

        zone_raw: Counts | None = None
        zone_tracked: Counts | None = None
        zone_by_mark: dict[BallMark, tuple[Counts | None, Counts | None]] = {}
        clip_contacts = clip_bounces = 0
        if item.labelled.events_checked:
            zone_raw = count_event_zone(labels, points, radius=event_zone_radius)
            zone_tracked = count_event_zone(labels, solved.points, radius=event_zone_radius)
            zone_by_mark = {
                mark: (
                    count_event_zone(labels, points, mark, radius=event_zone_radius),
                    count_event_zone(labels, solved.points, mark, radius=event_zone_radius),
                )
                for mark in BallMark
            }
            clip_contacts = sum(label.mark is BallMark.CONTACT for label in labels)
            clip_bounces = sum(label.mark is BallMark.BOUNCE for label in labels)

        n_absent, raw_fp = count_absent(labels, points)
        _, tracked_fp = count_absent(labels, solved.points)

        raw_cluster = tracked_cluster = 0
        if clusters is not None:
            clip_clusters = clusters[item.id]
            raw_cluster = sum(
                p is not None and any(distance_px(p, c) <= RADIUS_PX for c in clip_clusters)
                for p in points
            )
            tracked_cluster = sum(
                p is not None and any(distance_px(p, c) <= RADIUS_PX for c in clip_clusters)
                for p in solved.points
            )

        for group in (clip.camera_view.value, "all"):
            tally = tallies.setdefault(group, _ViewTally())
            tally.raw.append(detected)
            tally.tracked.append(linked)
            tally.frames += clip.frame_count
            tally.on_cluster_raw += raw_cluster
            tally.on_cluster_tracked += tracked_cluster
            if n_absent:
                tally.absent_frames += n_absent
                tally.absent_raw_fp += raw_fp
                tally.absent_tracked_fp += tracked_fp
            if zone_raw is not None and zone_tracked is not None:
                tally.ez_raw.append(zone_raw)
                tally.ez_tracked.append(zone_tracked)
                tally.ez_marks[BallMark.CONTACT.value] += clip_contacts
                tally.ez_marks[BallMark.BOUNCE.value] += clip_bounces
                for mark, (m_raw, m_tracked) in zone_by_mark.items():
                    if m_raw is not None and m_tracked is not None:
                        tally.ez_mark_raw[mark.value].append(m_raw)
                        tally.ez_mark_tracked[mark.value].append(m_tracked)

    result: dict[str, dict] = {}
    for view, tally in tallies.items():
        scores: dict = {"raw": summary(tally.raw), "tracked": summary(tally.tracked)}
        if tally.ez_raw:
            by_mark: dict[str, dict] = {}
            for mark in BallMark:
                if tally.ez_mark_raw[mark.value]:
                    by_mark[mark.value] = {
                        "raw": summary(tally.ez_mark_raw[mark.value]),
                        "tracked": summary(tally.ez_mark_tracked[mark.value]),
                    }
            scores["event_zone"] = {
                "radius_frames": event_zone_radius,
                "marks": {
                    BallMark.CONTACT.value: tally.ez_marks[BallMark.CONTACT.value],
                    BallMark.BOUNCE.value: tally.ez_marks[BallMark.BOUNCE.value],
                },
                "raw": summary(tally.ez_raw),
                "tracked": summary(tally.ez_tracked),
                "by_mark": by_mark,
            }
        if tally.absent_frames:
            n_abs = tally.absent_frames
            scores["absent"] = {
                "frames": n_abs,
                "raw_fp": tally.absent_raw_fp,
                "raw_fp_rate": tally.absent_raw_fp / n_abs,
                "tracked_fp": tally.absent_tracked_fp,
                "tracked_fp_rate": tally.absent_tracked_fp / n_abs,
            }
        if clusters is not None:
            scores["raw"].update(
                frames=tally.frames,
                on_cluster=tally.on_cluster_raw,
                cluster_rate=tally.on_cluster_raw / tally.frames,
            )
            scores["tracked"].update(
                frames=tally.frames,
                on_cluster=tally.on_cluster_tracked,
                cluster_rate=tally.on_cluster_tracked / tally.frames,
            )
        result[view] = scores
    return result
