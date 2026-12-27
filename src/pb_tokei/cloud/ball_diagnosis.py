"""Why the detector and tracker miss on held-out Label Clips, from one replay per checkpoint."""

from __future__ import annotations

import math
from collections import Counter, defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, replace
from enum import StrEnum
from statistics import median
from typing import NamedTuple

from pb_tokei.ball_labels import BallLabel, LabelState
from pb_tokei.ball_tracking import (
    LAYER2_METHOD_VERSION,
    SOLVER_PARAMS,
    STATIC_MIN_DETECTIONS,
    BallSolverParams,
    TrackedBallPoint,
    solve_segment_ball,
)
from pb_tokei.cloud.ball_round import TrainingClip
from pb_tokei.cloud.ball_scores import (
    EVENT_ZONE_RADIUS_FRAMES,
    RADIUS_PX,
    Counts,
    Point,
    count_absent,
    count_event_zone,
    count_hits,
    distance_px,
    is_hit,
    summary,
)
from pb_tokei.player_vision import DeviceKind
from pb_tokei.rally_log import CameraView
from pb_tokei.vision_tasks.ball import (
    CANDIDATE_FLOOR,
    CANDIDATE_SEPARATION_PX,
    INPUT_HEIGHT,
    INPUT_WIDTH,
    MAX_CANDIDATES,
    PEAK_RADIUS_PX,
    WASB_THRESHOLD,
    BallPoint,
    SegmentBall,
    detection,
)

REPEATED_FRAME_STEP = 0.0026
"""Mean change per normalised channel below which a frame repeats the last: 0.15 of 255 levels."""
REPLAY_SETTINGS = (
    MAX_CANDIDATES,
    CANDIDATE_FLOOR,
    CANDIDATE_SEPARATION_PX,
    PEAK_RADIUS_PX,
    REPEATED_FRAME_STEP,
)
"""Everything that shapes a replay besides its clips and checkpoints, so it keys the cache."""

SPOT_RADIUS_PX = 2 * RADIUS_PX
TURN_SPAN_FRAMES = 3
TURN_MIN_DEGREES = 60
TURN_MIN_TRAVEL_PX = 3
LAGS = range(-4, 5)
COUNTERS = (
    "outcomes",
    "rule",
    "tracked",
    "off_label",
    "ball_peak",
    "below_threshold",
    "hysteresis_vs_jump",
    "lag",
)
"""What each clip counts, summed and printed per model and Camera View."""


PRODUCTION_SERIES = "hysteresis_bridge_solver"
"""The series `solve_layer1` gives, so the one a round's tracked scores must match."""


class Outcome(StrEnum):
    """What a detection is, judged by the frame's label."""

    HIT = "hit"
    MISS = "miss"
    QUIET = "quiet"
    """No detection on a frame with no ball."""
    STATIC_DECOY = "static_decoy"
    """A wrong point on a spot that draws at least `STATIC_MIN_DETECTIONS` wrong points in the
    same video and Camera View."""
    MISPLACED = "misplaced"
    FALSE_ALARM = "false_alarm"


def static_spots(wrong: Sequence[BallPoint]) -> list[BallPoint]:
    """Spots that keep drawing wrong points, busiest first."""
    left = list(wrong)
    spots: list[BallPoint] = []
    while left:
        near = {
            p: sum(distance_px(p, q) <= SPOT_RADIUS_PX for q in left) for p in dict.fromkeys(left)
        }
        spot = max(near, key=near.__getitem__)
        if near[spot] < STATIC_MIN_DETECTIONS:
            break
        spots.append(spot)
        left = [p for p in left if distance_px(p, spot) > SPOT_RADIUS_PX]
    return spots


def outcome(label: BallLabel, point: BallPoint | None, spots: Sequence[BallPoint]) -> Outcome:
    absent = label.state is LabelState.ABSENT
    if point is None:
        return Outcome.QUIET if absent else Outcome.MISS
    if is_hit(label, point):
        return Outcome.HIT
    if any(distance_px(point, spot) <= SPOT_RADIUS_PX for spot in spots):
        return Outcome.STATIC_DECOY
    return Outcome.FALSE_ALARM if absent else Outcome.MISPLACED


def is_turn(labels: Sequence[BallLabel], i: int) -> bool:
    """Whether the labelled path bends sharply at `i`, as at a contact or bounce. Clips without
    contact and bounce marks have no better record of them."""
    if i < TURN_SPAN_FRAMES or i + TURN_SPAN_FRAMES >= len(labels):
        return False
    a, b, c = (labels[i + k].point for k in (-TURN_SPAN_FRAMES, 0, TURN_SPAN_FRAMES))
    if a is None or b is None or c is None:
        return False
    before = ((b.x - a.x) * INPUT_WIDTH, (b.y - a.y) * INPUT_HEIGHT)
    after = ((c.x - b.x) * INPUT_WIDTH, (c.y - b.y) * INPUT_HEIGHT)
    travel = math.hypot(*before), math.hypot(*after)
    if min(travel) < TURN_MIN_TRAVEL_PX:
        return False
    cosine = (before[0] * after[0] + before[1] * after[1]) / (travel[0] * travel[1])
    return math.degrees(math.acos(max(-1.0, min(1.0, cosine)))) >= TURN_MIN_DEGREES


def without_jump_rule(params: BallSolverParams) -> BallSolverParams:
    """The solver before #325: no detection is confident enough to trigger the rule."""
    return replace(params, path_min_confidence=math.inf)


@dataclass(frozen=True)
class _Clip:
    item: TrainingClip
    peaks: list[list[BallPoint]]
    repeated: list[bool]
    threshold: float

    @property
    def view(self) -> CameraView:
        return self.item.labelled.clip.camera_view

    @property
    def labels(self) -> tuple[BallLabel, ...]:
        return self.item.labelled.labels

    @property
    def detections(self) -> list[BallPoint | None]:
        return [detection(peaks, self.threshold) for peaks in self.peaks]

    def solve(
        self, points: Sequence[BallPoint | None], params: BallSolverParams
    ) -> tuple[TrackedBallPoint | None, ...]:
        clip = self.item.labelled.clip
        segment = SegmentBall(
            clip.start_frame, clip.end_frame, "replay", tuple(points), DeviceKind.CUDA
        )
        return solve_segment_ball(segment, camera_view=self.view, params=params).points

    def solve_candidates(self, params: BallSolverParams) -> tuple[TrackedBallPoint | None, ...]:
        clip = self.item.labelled.clip
        segment = SegmentBall(
            clip.start_frame, clip.end_frame, "replay", tuple(self.detections), DeviceKind.CUDA
        )
        return solve_segment_ball(
            segment,
            camera_view=self.view,
            params=params,
            candidates=self.peaks,
            high_threshold=self.threshold,
        ).points


class _Contest(NamedTuple):
    """A frame where a recurring spot and the ball both have a peak."""

    spot: BallPoint
    spot_confidence: float
    ball_confidence: float


def round_thresholds(report: dict) -> dict[str, float]:
    """Each checkpoint's detection threshold in a round's report. Rounds that picked none used
    `WASB_THRESHOLD` for both."""
    return {
        "baseline": report.get("baseline_threshold", WASB_THRESHOLD),
        "trained": report.get("selected", {}).get("threshold", WASB_THRESHOLD),
    }


def diagnose(clips: Sequence[TrainingClip], replay: dict, thresholds: Mapping[str, float]) -> dict:
    """Aggregate counts per model and Camera View, and one private record per wrong frame, with
    each model's detections at its threshold in `thresholds`."""
    report: dict = {"sha256": replay["sha256"], "views": {}, "frames": []}
    for model, predicted in replay["peaks"].items():
        groups: dict[tuple[str, CameraView], list[_Clip]] = defaultdict(list)
        for item in clips:
            peaks = [[BallPoint(*p) for p in frame] for frame in predicted[item.id]]
            clip = _Clip(item, peaks, replay["repeated"][item.id], thresholds[model])
            if not len(clip.labels) == len(clip.peaks) == len(clip.repeated):
                raise ValueError(f"{item.id} has labels and predictions for different frames")
            groups[item.id.split("_")[0], clip.view].append(clip)
        by_view: dict[str, list[dict]] = defaultdict(list)
        contests: dict[str, list[_Contest]] = defaultdict(list)
        for (_, view), group in groups.items():
            wrong = [
                p
                for c in group
                for label, p in zip(c.labels, c.detections, strict=True)
                if p and label.state is not LabelState.OCCLUDED and not is_hit(label, p)
            ]
            spots = static_spots(wrong)
            for c in group:
                entry, frames, found = _diagnose_clip(c, spots)
                by_view[view.value].append(entry)
                contests[view.value].extend(found)
                report["frames"].extend({"model": model, "view": view.value} | f for f in frames)
        for view, entries in by_view.items():
            series_names = tuple(entries[0]["counts"])
            view_entry: dict = {
                "clips": entries,
                **{
                    key: dict(sum((Counter(e[key]) for e in entries), Counter()))
                    for key in COUNTERS
                },
                "spot_vs_ball": _spot_vs_ball(contests[view]),
                "scores": {
                    name: summary([e["counts"][name] for e in entries]) for name in series_names
                },
            }
            ez_scores = {
                name: summary(zone_list)
                for name in series_names
                if (
                    zone_list := [e["event_zone"][name] for e in entries if name in e["event_zone"]]
                )
            }
            if ez_scores:
                view_entry["event_zone"] = ez_scores
            absent_frames = sum(e["absent"][series_names[0]][0] for e in entries)
            if absent_frames:
                view_entry["absent"] = {
                    name: {
                        "frames": absent_frames,
                        "fp": (fp := sum(e["absent"][name][1] for e in entries)),
                        "fp_rate": fp / absent_frames,
                    }
                    for name in series_names
                }
            report["views"].setdefault(view, {})[model] = view_entry
    return report


def _spot_vs_ball(contests: Sequence[_Contest]) -> dict:
    """For each recurring spot, on the frames where it and the ball both have a peak, how often
    the spot's is higher and how confident each one is."""
    by_spot: dict[str, list[_Contest]] = defaultdict(list)
    for c in contests:
        by_spot[f"{c.spot.x * INPUT_WIDTH:.1f},{c.spot.y * INPUT_HEIGHT:.1f}"].append(c)
    return {
        spot: {
            "frames": len(group),
            "spot_higher": sum(c.spot_confidence > c.ball_confidence for c in group),
            "median_spot_confidence": round(median(c.spot_confidence for c in group), 3),
            "median_ball_confidence": round(median(c.ball_confidence for c in group), 3),
        }
        for spot, group in by_spot.items()
    }


def report_differences(diagnosis: dict, published: dict) -> list[str]:
    """Where the replay's counts differ from the round's own report, whose clips, views, labels,
    scoring or peak positions must then have changed. Tracked counts compare only under the same
    solver version."""
    series = {"raw": "raw"}
    if published["layer2_version"] == LAYER2_METHOD_VERSION:
        series["tracked"] = PRODUCTION_SERIES
    differences = []
    for view, models in diagnosis["views"].items():
        for model, d in models.items():
            scores = published[model].get(view)
            if scores is None:
                differences.append(f"{model} {view}: not in the round report")
                continue
            for name, replayed in series.items():
                was, now = (
                    tuple(s[k] for k in ("clips", *Counts._fields))
                    for s in (scores[name], d["scores"][replayed])
                )
                if was != now:
                    differences.append(
                        f"{model} {view} {name}: clips, hits, points and visible were {was}, "
                        f"now {now}"
                    )
    return differences


def _diagnose_clip(c: _Clip, spots: Sequence[BallPoint]) -> tuple[dict, list[dict], list[_Contest]]:
    """The clip's counts, its wrong frames, and where a recurring spot met the ball."""
    labels, detections = c.labels, c.detections
    params = SOLVER_PARAMS[c.view]
    previous = c.solve(detections, without_jump_rule(params))
    current = c.solve(detections, params)
    topk_only = c.solve_candidates(replace(params, hysteresis_min_confidence=math.inf))
    hysteresis_bridge = c.solve_candidates(params)
    hysteresis = c.solve_candidates(replace(params, hysteresis_max_tail_steps=2))

    def off_spots(p: BallPoint | None) -> bool:
        return p is not None and all(distance_px(p, s) > SPOT_RADIUS_PX for s in spots)

    no_decoys = [p if off_spots(p) else None for p in detections]
    next_peaks = [next((p for p in peaks if off_spots(p)), None) for peaks in c.peaks]
    next_peaks = [p if p and p.confidence > c.threshold else None for p in next_peaks]
    counts: dict[str, Sequence[BallPoint | TrackedBallPoint | None]] = {
        "raw": detections,
        "previous_solver": previous,
        "jump_rule_solver": current,
        "topk_solver": topk_only,
        "hysteresis_bridge_solver": hysteresis_bridge,
        "hysteresis_topk_solver": hysteresis,
        "spots_dropped_then_solved": c.solve(no_decoys, params),
        "spots_masked_raw": next_peaks,
        "spots_masked_then_solved": c.solve(next_peaks, params),
    }
    n_frames = len(labels)
    prev_tracked: list[int | None] = [None] * n_frames
    last_seen: int | None = None
    for i in range(n_frames):
        prev_tracked[i] = last_seen
        if current[i] is not None:
            last_seen = i
    next_tracked: list[int | None] = [None] * n_frames
    next_seen: int | None = None
    for i in range(n_frames - 1, -1, -1):
        next_tracked[i] = next_seen
        if current[i] is not None:
            next_seen = i

    outcomes: Counter[str] = Counter()
    rule: Counter[str] = Counter()
    tracked: Counter[str] = Counter()
    off_label: Counter[str] = Counter()
    ball_peak: Counter[str] = Counter()
    below_threshold: Counter[str] = Counter()
    hysteresis_vs_jump: Counter[str] = Counter()
    contests: list[_Contest] = []
    lag: Counter[str] = Counter()
    frames: list[dict] = []
    for i, label in enumerate(labels):
        if label.state is LabelState.OCCLUDED:
            continue
        point, old, new = detections[i], previous[i], current[i]
        bridge, hyst = hysteresis_bridge[i], hysteresis[i]
        result = outcome(label, point, spots)
        outcomes[result] += 1
        turn = any(is_turn(labels, j) for j in range(max(0, i - 3), min(len(labels), i + 4)))
        changed = (old and (old.x, old.y)) != (new and (new.x, new.y))
        effect = is_hit(label, new) - is_hit(label, old)
        if changed:
            rule["changed"] += 1
            rule["helped" if effect > 0 else "hurt" if effect < 0 else "same_verdict"] += 1
            if turn:
                rule["changed_near_turn"] += 1
                rule["hurt_near_turn"] += effect < 0
        if new:
            kind = "interpolated" if new.interpolated else "detected"
            tracked[kind] += 1
            tracked[f"{kind}_hits"] += is_hit(label, new)
            tracked["decoys_kept"] += not new.interpolated and result is Outcome.STATIC_DECOY
        if point and (new is None or new.interpolated):
            tracked["dropped"] += 1
            tracked["dropped_hits"] += result is Outcome.HIT
        if point and label.point and off_spots(point):
            source = "keyframe" if label.is_keyframe else "filled"
            key = f"{source}_{'repeated' if c.repeated[i] else 'new'}_frame"
            off_label[key] += 1
            off_label[f"{key}_off"] += result is Outcome.MISPLACED
        new_hit, bridge_hit = is_hit(label, new), is_hit(label, bridge)
        if bridge_hit and not new_hit:
            hysteresis_vs_jump["gained_hits"] += 1
        elif new_hit and not bridge_hit:
            hysteresis_vs_jump["lost_hits"] += 1
        new_fp = new is not None and not new_hit
        bridge_fp = bridge is not None and not bridge_hit
        if bridge_fp and not new_fp:
            hysteresis_vs_jump["added_fp"] += 1
        elif new_fp and not bridge_fp:
            hysteresis_vs_jump["removed_fp"] += 1
        rank = next((n for n, p in enumerate(c.peaks[i], 1) if is_hit(label, p)), None)
        ball = c.peaks[i][rank - 1] if rank else None
        if result not in (Outcome.HIT, Outcome.QUIET, Outcome.FALSE_ALARM):
            where = (
                "ball_absent"
                if label.point is None
                else "no_ball_peak"
                if ball is None
                else "ball_above_threshold"
                if ball.confidence > c.threshold
                else "ball_below_threshold"
            )
            ball_peak[f"{result}_{where}"] += 1
            if where == "ball_below_threshold" and ball is not None:
                bucket = (
                    "conf_0.05_0.08"
                    if ball.confidence < 0.08
                    else "conf_0.08_0.12"
                    if ball.confidence < 0.12
                    else "conf_0.12_plus"
                )
                below_threshold[bucket] += 1
                p_idx, n_idx = prev_tracked[i], next_tracked[i]
                if new is not None:
                    ctx = "already_tracked"
                elif p_idx is not None and n_idx is not None and n_idx - p_idx - 1 <= 25:
                    ctx = "short_gap" if n_idx - p_idx - 1 <= 5 else "long_gap"
                elif (p_idx is not None and i - p_idx <= 6) or (
                    n_idx is not None and n_idx - i <= 6
                ):
                    ctx = "near_end"
                else:
                    ctx = "isolated"
                below_threshold[ctx] += 1
        if ball:
            rivals: dict[BallPoint, float] = {}
            for p in c.peaks[i]:
                spot = min(spots, key=lambda s: distance_px(p, s), default=None)
                if p != ball and spot and distance_px(p, spot) <= SPOT_RADIUS_PX:
                    rivals.setdefault(spot, p.confidence)
            contests += [_Contest(spot, rival, ball.confidence) for spot, rival in rivals.items()]
        for k in LAGS:
            if point and 0 <= i + k < len(labels) and is_hit(labels[i + k], point):
                lag[str(k)] += 1
        if changed or result not in (Outcome.HIT, Outcome.QUIET):
            frames.append(
                {
                    "clip": c.item.id,
                    "frame": label.frame,
                    "outcome": result.value,
                    "label_source": label.source.value,
                    "repeated": c.repeated[i],
                    "near_turn": turn,
                    "ball_peak_rank": rank,
                    "label": _pixels(label.point),
                    "detection": _pixels(point),
                    "previous_solver": _pixels(old),
                    "jump_rule_solver": _pixels(new),
                    "hysteresis_bridge_solver": _pixels(bridge),
                    "hysteresis_topk_solver": _pixels(hyst),
                }
            )
    event_zone: dict[str, Counts] = {}
    if c.item.labelled.events_checked:
        for name, points in counts.items():
            zone = count_event_zone(labels, points)
            if zone is not None:
                event_zone[name] = zone
    entry = {
        "id": c.item.id,
        "counts": {name: count_hits(labels, points) for name, points in counts.items()},
        "event_zone": event_zone,
        "absent": {name: count_absent(labels, points) for name, points in counts.items()},
        "outcomes": outcomes,
        "rule": rule,
        "tracked": tracked,
        "off_label": off_label,
        "ball_peak": ball_peak,
        "below_threshold": below_threshold,
        "hysteresis_vs_jump": hysteresis_vs_jump,
        "lag": lag,
        "spots": [_pixels(s) for s in spots],
    }
    return entry, frames, contests


def _pixels(point: Point | None) -> list[float] | None:
    if point is None:
        return None
    return [round(point.x * INPUT_WIDTH, 1), round(point.y * INPUT_HEIGHT, 1)]


_DIAGNOSIS_SUMMARY_SERIES = (
    "raw",
    "jump_rule_solver",
    "topk_solver",
    "hysteresis_bridge_solver",
    "hysteresis_topk_solver",
)


def print_diagnosis(report: dict) -> None:
    """Counts only. Frame numbers stay in the private report."""
    for view, models in report["views"].items():
        for model, d in models.items():
            print(f"\n{model} {view}: {len(d['clips'])} clips")
            for name, s in d["scores"].items():
                print(
                    f"  {name:26} hits {s['hits']:5} of {s['detections']:5} points, "
                    f"{s['visible']} visible: P {s['precision']:.4f} R {s['recall']:.4f} "
                    f"F1 {s['f1']:.4f}"
                )
            if ez := d.get("event_zone"):
                print(f"  event_zone (±{EVENT_ZONE_RADIUS_FRAMES}f):")
                for name in _DIAGNOSIS_SUMMARY_SERIES:
                    if name in ez:
                        s = ez[name]
                        print(
                            f"    {name:24} hits {s['hits']:5} of {s['detections']:5} points, "
                            f"{s['visible']} visible: P {s['precision']:.4f} R {s['recall']:.4f} "
                            f"F1 {s['f1']:.4f}"
                        )
            if absent := d.get("absent"):
                n_abs = next(iter(absent.values()))["frames"]
                parts = [
                    f"{name} {absent[name]['fp']} ({absent[name]['fp_rate']:.1%})"
                    for name in _DIAGNOSIS_SUMMARY_SERIES
                    if name in absent
                ]
                print(f"  absent ({n_abs}f): {', '.join(parts)}")
            for key in COUNTERS:
                values = ", ".join(f"{k} {v}" for k, v in d[key].items())
                print(f"  {key}: {values or 'none'}")
            for spot, v in d["spot_vs_ball"].items():
                print(
                    f"  spot at {spot}: higher than the ball on {v['spot_higher']} of "
                    f"{v['frames']} frames, median confidence {v['median_spot_confidence']:.3f} "
                    f"against {v['median_ball_confidence']:.3f}"
                )
