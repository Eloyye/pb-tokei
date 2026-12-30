"""Collect checked Label Clips and their ball tracks for the event network, price its training,
and compare it with the event rules."""

from __future__ import annotations

from collections import Counter, defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

from pb_tokei.ball_event_model import (
    MARKS,
    EventClip,
    Frames,
    Tally,
    best_threshold,
    build_event_clip,
    clip_tally,
    pick_events,
)
from pb_tokei.ball_events import BounceEvent, ContactEvent
from pb_tokei.ball_labels import BallLabelStore, BallMark, LabelledClip, default_ball_labels_path
from pb_tokei.ball_tracking import BallTrackingCache, default_ball_cache_dir
from pb_tokei.camera_motion import CameraMotionCache, default_cache_dir
from pb_tokei.cloud.cost import (
    CPU_CORE_PRICE_PER_SECOND_USD,
    DEFAULT_COLD_START_SECONDS,
    DEFAULT_GPU,
    FIXED_GPU_SECONDS_PER_FRAME,
    GPU_PRICE_PER_SECOND_USD,
    MEMORY_GIB_PRICE_PER_SECOND_USD,
    OVERLAP_GPU_SECONDS_PER_FRAME,
)
from pb_tokei.cloud.event_options import (
    CPU_CORES,
    IMAGE_CPU_CORES,
    IMAGE_MEMORY_MIB,
    IMAGE_TIMEOUT_SECONDS,
    MAX_CONTAINERS,
    MEMORY_MIB,
    TIMEOUT_SECONDS,
    EventOptions,
    ImageOptions,
)
from pb_tokei.convert import playable_path_for
from pb_tokei.player_tracking import PlayerTrackingCache, default_player_cache_dir
from pb_tokei.rally_log import CameraView, MatchId, PlaySegment, RallyLog, resolve_video_path
from pb_tokei.repeated_frames import RepeatedFramesCache, default_repeated_frames_dir
from pb_tokei.vision_tasks.ball import TRACKNETV3_PICKLEBALL_V2_OVERLAP_MODEL_ID
from pb_tokei.vision_tasks.request import TaskKind

TRACKNET_GPU_SECONDS_PER_FRAME = 754 / (2 * 33_319)
"""Measured re-tracking Greater Zion with two TrackNetV3 models (docs/ball-model-choice.md). A round
trains on TrackNetV3 tracks, while `FIXED_GPU_SECONDS_PER_FRAME` holds WASB-SBDT's slightly higher
figure."""

TOLERANCES = (2, 5)
"""Frames an event may be off by. The threshold is chosen at the last."""


@dataclass(frozen=True)
class Untracked:
    """Play Segments still to track on the cloud GPU before training."""

    ball_frames: int = 0
    player_samples: int = 0
    ball_segments: int = 0
    player_segments: int = 0


@dataclass
class EventRound:
    clips: list[EventClip] = field(default_factory=list)
    rules: dict[str, Frames] = field(default_factory=dict)
    """The event rules' detections, for Main View clips of calibrated Matches."""
    labelled: list[tuple[str, LabelledClip]] = field(default_factory=list)
    """Every clip that counts, with its tournament, tracked or not."""
    untracked: Untracked = field(default_factory=Untracked)
    videos: dict[str, Path] = field(default_factory=dict)
    """Each collected clip's converted footage."""
    seen: list[tuple[str, LabelledClip]] = field(default_factory=list)
    """The same clips with their video, so one in two Rally Logs counts once."""


def collect_round(db_paths: Sequence[Path], model: str, *, drafts: bool = False) -> EventRound:
    """Label Clips whose events are checked, with cached tracks where they exist. Leaves out Gold
    Set videos and the test video. `drafts` also counts unchecked clips, only to price a round."""
    labels_paths = {default_ball_labels_path(p).resolve() for p in db_paths}
    if len(labels_paths) != 1:
        raise ValueError("The Rally Logs in a round must share one ball labels file")
    (labels_path,) = labels_paths
    if not labels_path.is_file():
        raise ValueError(f"No ball labels at {labels_path}")
    result = EventRound()
    with BallLabelStore.open(labels_path) as store:
        gold: set[str] = set()
        for db_path in db_paths:
            with RallyLog.open(db_path) as log:
                gold |= set(log.gold_set_videos())
        for db_path in db_paths:
            with RallyLog.open(db_path) as log:
                for summary in log.list_matches():
                    sha = summary.source_video_sha256
                    if sha is None or sha in gold or store.is_test_video(sha):
                        continue
                    wanted = [c for c in store.clips(sha) if c.events_checked or drafts]
                    _collect_match(result, log, db_path, summary.id, sha, wanted, model)
    return result


def _collect_match(
    result: EventRound,
    log: RallyLog,
    db_path: Path,
    match_id: MatchId,
    sha: str,
    labelled_clips: Sequence[LabelledClip],
    model: str,
) -> None:
    summary = log.get_match_summary(match_id)
    segments = log.get_play_segments(match_id)
    # Matches sharing a video have separate Play Segments, so each clip is found in one Match.
    placed: dict[PlaySegment, list[LabelledClip]] = defaultdict(list)
    seen = {(video, item.clip.start_frame) for video, item in result.seen}
    for item in labelled_clips:
        if (sha, item.clip.start_frame) in seen:
            continue
        for seg in segments:
            if (
                seg.camera_view is item.clip.camera_view
                and seg.start_frame <= item.clip.start_frame
                and item.clip.end_frame <= seg.end_frame
            ):
                placed[seg].append(item)
                break
    if not placed:
        return
    tournament = summary.tournament
    found_clips = [item for items in placed.values() for item in items]
    result.labelled += [(tournament, item) for item in found_clips]
    result.seen += [(sha, item) for item in found_clips]

    balls = BallTrackingCache(default_ball_cache_dir(db_path), model=model)
    players = PlayerTrackingCache(default_player_cache_dir(db_path))
    no_ball = [seg for seg in placed if not balls.has(sha, seg)]
    no_players = [seg for seg in placed if not players.has(sha, seg)]
    before = result.untracked
    result.untracked = Untracked(
        before.ball_frames + sum(s.end_frame - s.start_frame + 1 for s in no_ball),
        before.player_samples
        + sum(-(-(s.end_frame - s.start_frame + 1) // players.stride) for s in no_players),
        before.ball_segments + len(no_ball),
        before.player_segments + len(no_players),
    )
    ready = [seg for seg in placed if seg not in no_ball and seg not in no_players]
    if not ready:
        return

    source = summary.source_video
    video = None if source is None else playable_path_for(resolve_video_path(source.path, db_path))
    if video is None or not video.is_file():
        # Without it, repeated frames would pass for real ones and the ball would seem to stop.
        raise ValueError(f"Training needs the converted footage of Match {match_id}: {video}")
    calibrations = log.get_calibrations(match_id)
    roster = log.get_match_roster(match_id)
    anchors, ends = log.get_player_anchors(match_id), log.get_team_ends(match_id)
    inputs, registrations, motion = players.resolve_layer2_inputs(
        video,
        sha,
        roster,
        segments,
        calibrations,
        CameraMotionCache(default_cache_dir(db_path)),
        anchors,
        ends,
    )
    solved_players = (
        players.load_or_solve(
            sha, roster, segments, calibrations, inputs.court_mapping, motion, anchors, ends
        )
        if calibrations
        else None
    )
    repeats = RepeatedFramesCache(default_repeated_frames_dir(db_path)).in_segments(
        video, sha, ready
    )
    for seg in ready:
        solved = balls.load_or_solve_segment(sha, seg, calibrations, motion, registrations)
        if solved is None:
            raise ValueError(f"Cannot read {model} tracking at frame {seg.start_frame}")
        detections = players.get_layer1(sha, seg)
        events = None
        if solved_players is not None and seg.camera_view is CameraView.MAIN:
            events = balls.load_or_detect_events(
                sha,
                seg,
                calibrations,
                motion,
                registrations,
                player_tracking=solved_players,
                player_layer2_key=inputs.key,
                solved_ball=solved,
                repeated_frames=repeats[seg],
            )
        for item in placed[seg]:
            clip_id = f"{sha}/{item.clip.start_frame}-{item.clip.end_frame}"
            result.clips.append(
                build_event_clip(
                    item,
                    clip_id=clip_id,
                    tournament=tournament,
                    solved=solved,
                    detections=detections,
                    repeated_frames=repeats[seg],
                )
            )
            result.videos[clip_id] = video
            if events is not None:
                found = [e for e in events.events if item.clip.contains(e.frame)]
                result.rules[clip_id] = {
                    BallMark.CONTACT: tuple(e.frame for e in found if isinstance(e, ContactEvent)),
                    BallMark.BOUNCE: tuple(e.frame for e in found if isinstance(e, BounceEvent)),
                }


@dataclass(frozen=True)
class Price:
    ball_usd: float
    player_usd: float
    training_usd: float
    training_seconds: float
    """Over all containers, which run side by side."""
    training_limit_usd: float
    """If every network ran to its time limit."""

    @property
    def total_usd(self) -> float:
        return self.ball_usd + self.player_usd + self.training_usd


def container_rate_usd(cores: int, memory_mib: int) -> float:
    """What a second of a container costs, without a GPU."""
    memory = memory_mib / 1024 * MEMORY_GIB_PRICE_PER_SECOND_USD
    return cores * CPU_CORE_PRICE_PER_SECOND_USD + memory


def price_round(
    untracked: Untracked, tournaments: int, options: EventOptions, ball_model: str
) -> Price:
    gpu = GPU_PRICE_PER_SECOND_USD[DEFAULT_GPU]
    overlaps = ball_model == TRACKNETV3_PICKLEBALL_V2_OVERLAP_MODEL_ID
    ball_seconds = OVERLAP_GPU_SECONDS_PER_FRAME if overlaps else TRACKNET_GPU_SECONDS_PER_FRAME

    def tracking(units: int, seconds: float) -> float:
        return (DEFAULT_COLD_START_SECONDS + units * seconds) * gpu if units else 0.0

    networks = options.seeds * (tournaments + 1)
    if isinstance(options, ImageOptions):
        rate = container_rate_usd(IMAGE_CPU_CORES, IMAGE_MEMORY_MIB) + gpu
        containers, limit = 1, IMAGE_TIMEOUT_SECONDS
    else:
        rate = container_rate_usd(CPU_CORES, MEMORY_MIB)
        containers, limit = min(networks, MAX_CONTAINERS), networks * TIMEOUT_SECONDS
    seconds = (
        containers * DEFAULT_COLD_START_SECONDS
        + networks * options.steps * options.seconds_per_step
    )
    return Price(
        tracking(untracked.ball_frames, ball_seconds),
        tracking(untracked.player_samples, FIXED_GPU_SECONDS_PER_FRAME[TaskKind.PLAYER_LAYER1]),
        seconds * rate,
        seconds,
        limit * rate,
    )


def format_plan(collected: EventRound, price: Price) -> str:
    rows: dict[str, Counter[str]] = defaultdict(Counter)
    for tournament, item in collected.labelled:
        row = rows[tournament]
        row["clips"] += 1
        row["frames"] += item.clip.frame_count
        row.update(label.mark.value for label in item.labels if label.mark is not None)
    lines = [
        f"  {name}: {r['clips']} clips, {r['frames']} frames, {r['contact']} contacts, "
        f"{r['bounce']} bounces"
        for name, r in sorted(rows.items())
    ]
    total = sum(rows.values(), Counter())
    todo = collected.untracked
    return "\n".join(
        [
            f"{total['clips']} Label Clips, {total['frames']} frames, {total['contact']} contacts "
            f"and {total['bounce']} bounces from {len(rows)} tournaments:",
            *lines,
            f"Still to track: ball in {todo.ball_segments} Play Segments ({todo.ball_frames} "
            f"frames), Players in {todo.player_segments} ({todo.player_samples} sampled frames)",
            f"Estimated Modal cost: ball tracking ${price.ball_usd:.2f}, Player Tracking "
            f"${price.player_usd:.2f}, training ${price.training_usd:.2f} "
            f"({price.training_seconds / 60:.0f} container-minutes); total ${price.total_usd:.2f}; "
            f"training can't exceed ${price.training_limit_usd:.2f} (its time limits)",
        ]
    )


def compare_with_rules(
    clips: Sequence[EventClip],
    scores: Mapping[str, np.ndarray],
    rules: Mapping[str, Frames],
) -> list[dict]:
    """Held-out hits, predictions and marks per tournament, Camera View, kind and tolerance. Each
    tournament's thresholds are chosen on the others' held-out scores."""
    rows = []
    for tournament in sorted({c.tournament for c in clips}):
        others = [c for c in clips if c.tournament != tournament]
        limits = [best_threshold(others, scores, ch, TOLERANCES[-1]) for ch in range(len(MARKS))]
        for view in CameraView:
            group = [c for c in clips if c.tournament == tournament and c.camera_view is view]
            if not group:
                continue
            ruled = [c for c in group if c.clip_id in rules]
            for channel, mark in enumerate(MARKS):
                for tolerance in TOLERANCES:
                    found = {
                        c.clip_id: pick_events(
                            scores[c.clip_id][:, channel], c.start_frame, limits[channel]
                        )
                        for c in group
                    }
                    network = [clip_tally(c, mark, found[c.clip_id], tolerance) for c in group]
                    both = [clip_tally(c, mark, found[c.clip_id], tolerance) for c in ruled]
                    rule = [clip_tally(c, mark, rules[c.clip_id][mark], tolerance) for c in ruled]
                    rows.append(
                        {
                            "tournament": tournament,
                            "view": view.value,
                            "mark": mark.value,
                            "tolerance": tolerance,
                            "threshold": limits[channel],
                            "network": sum(network, Tally()),
                            "network_where_rules_run": sum(both, Tally()),
                            "rules": sum(rule, Tally()) if ruled else None,
                        }
                    )
    return rows


def format_comparison(rows: Sequence[Mapping]) -> str:
    lines = ["Held-out F1, each tournament scored by networks that never trained on it:"]
    for r in rows:
        rule = "rules can't run" if r["rules"] is None else f"rules {r['rules'].f1:.1%}"
        lines.append(
            f"  {r['tournament']} {r['view']} {r['mark']} ±{r['tolerance']}: network "
            f"{r['network'].f1:.1%}, {rule} ({r['network'].marked} marks)"
        )
    for mark in MARKS:
        for tolerance in TOLERANCES:
            group = [
                r
                for r in rows
                if r["mark"] == mark.value and r["tolerance"] == tolerance and r["rules"]
            ]
            if group:
                network = sum((r["network_where_rules_run"] for r in group), Tally())
                rule = sum((r["rules"] for r in group), Tally())
                lines.append(
                    f"All {mark.value}s ±{tolerance} where the rules run ({rule.marked} marks): "
                    f"network {network.f1:.1%}, rules {rule.f1:.1%}"
                )
    return "\n".join(lines)
