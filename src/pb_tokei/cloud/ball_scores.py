"""Paired detector and tracker scores on held-out Label Clips."""

from __future__ import annotations

import math
from collections import Counter
from collections.abc import Mapping, Sequence
from typing import NamedTuple

import numpy as np

from pb_tokei.ball_labels import BallLabel, ImagePoint, LabelState, Split
from pb_tokei.ball_tracking import TrackedBallPoint, solve_segment_ball
from pb_tokei.cloud.ball_round import TrainingClip
from pb_tokei.player_vision import DeviceKind
from pb_tokei.vision_tasks.ball import INPUT_HEIGHT, INPUT_WIDTH, BallPoint, SegmentBall

RADIUS_PX = 4

type Point = BallPoint | TrackedBallPoint | ImagePoint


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


def raw_f1(
    clips: Sequence[TrainingClip], predictions: Mapping[str, Sequence[BallPoint | None]]
) -> float:
    """F1 of the detections on `clips`, pooled over every frame."""
    hits = detections = visible = 0
    for c in clips:
        counts = count_hits(c.labelled.labels, predictions[c.id])
        hits += counts.hits
        detections += counts.detections
        visible += counts.visible
    return 2 * hits / max(1, detections + visible)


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
    clips: Sequence[TrainingClip], predictions: Mapping[str, Sequence[BallPoint | None]]
) -> dict[str, dict[str, list[Counts]]]:
    """Each test clip's raw and tracked counts, by Camera View and for "all", in clip order."""
    result: dict[str, dict[str, list[Counts]]] = {}
    for item in clips:
        if item.split is not Split.TEST:
            continue
        clip = item.labelled.clip
        points = predictions[item.id]
        segment = SegmentBall(
            clip.start_frame, clip.end_frame, "round", tuple(points), DeviceKind.CUDA
        )
        solved = solve_segment_ball(segment, camera_view=clip.camera_view)
        labels = item.labelled.labels
        for group in (clip.camera_view.value, "all"):
            scores = result.setdefault(group, {"raw": [], "tracked": []})
            scores["raw"].append(count_hits(labels, points))
            scores["tracked"].append(count_hits(labels, solved.points))
    return result


def _f1(counts: np.ndarray) -> np.ndarray:
    return 2 * counts[..., 0] / np.maximum(1, counts[..., 1] + counts[..., 2])


def paired_difference(
    clips: Sequence[TrainingClip],
    candidate: Mapping[str, Sequence[BallPoint | None]],
    reference: Mapping[str, Sequence[BallPoint | None]],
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


def evaluate(
    clips: list[TrainingClip],
    predictions: dict[str, list[BallPoint | None]],
    clusters: dict[str, list[ImagePoint]] | None = None,
) -> dict:
    frames: Counter[str] = Counter()
    on_cluster: Counter[tuple[str, str]] = Counter()
    raw: dict[str, list[Counts]] = {}
    tracked: dict[str, list[Counts]] = {}
    for item in clips:
        if item.split is not Split.TEST:
            continue
        clip = item.labelled.clip
        points = predictions[item.id]
        segment = SegmentBall(
            clip.start_frame, clip.end_frame, "round", tuple(points), DeviceKind.CUDA
        )
        labels = item.labelled.labels
        detected = count_hits(labels, points)
        solved = solve_segment_ball(segment, camera_view=clip.camera_view)
        linked = count_hits(labels, solved.points)
        for group in (clip.camera_view.value, "all"):
            raw.setdefault(group, []).append(detected)
            tracked.setdefault(group, []).append(linked)
            frames[group] += clip.frame_count
        if clusters is not None:
            for name, series in (("raw", points), ("tracked", solved.points)):
                count = sum(
                    p is not None and any(distance_px(p, c) <= RADIUS_PX for c in clusters[item.id])
                    for p in series
                )
                on_cluster[clip.camera_view.value, name] += count
                on_cluster["all", name] += count
    result = {key: {"raw": summary(raw[key]), "tracked": summary(tracked[key])} for key in raw}
    if clusters is not None:
        for view, scores in result.items():
            for name, score in scores.items():
                count = on_cluster[view, name]
                score.update(
                    frames=frames[view], on_cluster=count, cluster_rate=count / frames[view]
                )
    return result
