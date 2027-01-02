"""A ball training round: train, pick the epoch and threshold on validation clips, and score a
whole tournament held out by video hash once."""

from __future__ import annotations

import json
import math
import sqlite3
from collections import Counter
from collections.abc import Iterable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from dataclasses import dataclass, replace
from pathlib import Path

import duckdb

from pb_tokei.ball_labels import (
    SCHEMA_VERSION,
    BallLabelStore,
    ImagePoint,
    LabelledClip,
    LabelSource,
    LabelState,
    Split,
    clip_id,
    default_ball_labels_path,
    split_of,
)
from pb_tokei.cloud.ball_architectures import ARCHITECTURES, TRACKNETV3, WASB, Architecture
from pb_tokei.cloud.clips import clip_frame_offset, clip_key, cut_play_segment, upload_clip
from pb_tokei.cloud.cost import (
    DEFAULT_COLD_START_SECONDS,
    DEFAULT_GPU,
    FIXED_GPU_SECONDS_PER_FRAME,
    GPU_PRICE_PER_SECOND_USD,
    load_cloud_guardrails,
)
from pb_tokei.cloud.r2 import R2ObjectStore
from pb_tokei.convert import playable_path_for, video_sha256
from pb_tokei.rally_log import CameraView, resolve_video_path
from pb_tokei.vision_tasks.ball import INPUT_HEIGHT, INPUT_WIDTH
from pb_tokei.vision_tasks.request import TaskKind

MAX_EPOCHS = 8
THRESHOLDS = tuple(round(0.05 + 0.05 * i, 2) for i in range(14))
"""The detection thresholds each epoch is scored at on the validation clips, 0.05 to 0.70. Both
WASB-SBDT rounds picked 0.30 when it was the lowest one tried."""
TIMEOUT_SECONDS = 21600
MAX_ROUND_USD = 5.0
HOST_MEMORY_MIB = 12288
HOST_DISK_MIB = 65536
BUDGET_FRACTION = 0.75
"""Headroom factor applied to both the host memory and disk budget checks."""
WARPED_FRAME_BYTES = INPUT_HEIGHT * INPUT_WIDTH * 3
SCOREBOARD_MARGIN_PX = 4
"""Keeps the blanked pixels off a labelled ball: a ball's radius plus the box's rounding."""
LOSS_BCE = "bce"
LOSS_WBCE = "wbce"
LOSSES = (LOSS_BCE, LOSS_WBCE)
LR_CONSTANT = "constant"
LR_COSINE = "cosine"
LR_SCHEDULES = (LR_CONSTANT, LR_COSINE)
DEFAULT_SIGMA_PX = 1.5


@dataclass(frozen=True)
class ScoreboardBox:
    """The part of a video's frames its scoreboard covers, in normalised image coordinates."""

    left: float
    top: float
    right: float
    bottom: float

    def __post_init__(self) -> None:
        if not (0 <= self.left < self.right <= 1 and 0 <= self.top < self.bottom <= 1):
            raise ValueError(f"A scoreboard box needs 0 <= left < right <= 1, and so on: {self}")

    def distance_px(self, point: ImagePoint) -> float:
        """How far `point` lies outside the box in the model's input, or 0 inside it, for a 16:9
        frame. The worker repeats the check at each frame's real size."""
        dx = max(self.left - point.x, 0, point.x - self.right) * INPUT_WIDTH
        dy = max(self.top - point.y, 0, point.y - self.bottom) * INPUT_HEIGHT
        return math.hypot(dx, dy)


type Scoreboards = Mapping[str, ScoreboardBox]
"""Each video's box, by the video's sha256."""


@dataclass(frozen=True)
class RoundOptions:
    exclude_tournament: str | None = None
    val_tournaments: tuple[str, ...] = ()
    """Validate on these whole tournaments and train on every other one. Empty validates on a
    hash sample of clips, which shares footage with training."""
    seed: int = 294
    decoys: bool = False
    score_decoys: bool = False
    scoreboards: Scoreboards | None = None
    """Where to blank every frame, in training and in scoring. None leaves the frames as filmed."""
    architecture: str = WASB
    """Which `ball_architectures.ARCHITECTURES` entry to fine-tune from its own checkpoint."""
    epochs: int = MAX_EPOCHS
    """Maximum fine-tuning epochs; validation picks the best epoch up to this limit."""
    loss: str = LOSS_BCE
    """Heatmap training loss: `bce` (weighted BCE) or `wbce` (TrackNetV3 focal-style WBCE)."""
    sigma_px: float = DEFAULT_SIGMA_PX
    """Gaussian target standard deviation in 512x288 input pixels."""
    augment: bool = False
    """Apply window-consistent flip, crop/scale, and photometric jitter during training."""
    lr_schedule: str = LR_CONSTANT
    """Learning-rate schedule: `constant` or `cosine` (1-epoch linear warmup + cosine decay)."""
    event_zone_weight: float = 1.0
    """Loss multiplier for supervised frames within ±3f of checked contact/bounce marks."""
    half_rate: bool = False
    """Also train on every second frame, as 30 fps footage shows the ball: twice as far between
    frames. Doubles the training frames, so roughly the cost of fitting."""
    hidden_penalty: bool = False
    """Also teach on frames where the ball is hidden: nothing away from where it must be is a ball.
    Off, those frames teach nothing."""

    def __post_init__(self) -> None:
        unique = tuple(sorted(dict.fromkeys(self.val_tournaments)))
        if unique != self.val_tournaments:
            object.__setattr__(self, "val_tournaments", unique)
        if self.architecture not in ARCHITECTURES:
            raise ValueError(
                f"Unknown architecture {self.architecture!r}: choose from "
                f"{', '.join(ARCHITECTURES)}"
            )
        if self.epochs < 1:
            raise ValueError(f"--epochs must be at least 1, got {self.epochs}")
        if self.loss not in LOSSES:
            raise ValueError(f"Unknown loss {self.loss!r}: choose from {', '.join(LOSSES)}")
        if not (math.isfinite(self.sigma_px) and self.sigma_px > 0):
            raise ValueError(f"--sigma must be positive and finite, got {self.sigma_px}")
        if self.lr_schedule not in LR_SCHEDULES:
            raise ValueError(
                f"Unknown LR schedule {self.lr_schedule!r}: choose from {', '.join(LR_SCHEDULES)}"
            )
        if not (math.isfinite(self.event_zone_weight) and self.event_zone_weight >= 1.0):
            raise ValueError(
                f"--event-zone-weight must be finite and >= 1.0, got {self.event_zone_weight}"
            )
        if self.scoreboards is not None and (self.decoys or self.score_decoys):
            raise ValueError(
                "--blank-scoreboards can't be combined with decoys yet: a decoy could be pasted "
                "onto a blanked scoreboard"
            )
        if self.half_rate and (self.decoys or self.score_decoys):
            raise ValueError("--half-rate can't be combined with decoys yet")
        if self.architecture != WASB and (self.decoys or self.score_decoys):
            raise ValueError("Decoys are pasted into WASB-SBDT windows only")
        if self.architecture == TRACKNETV3 and self.scoreboards is not None:
            raise ValueError(
                "--blank-scoreboards paints ImageNet's mean colour, which TrackNetV3's input "
                "doesn't use"
            )


DEFAULT_OPTIONS = RoundOptions()


@dataclass(frozen=True)
class TrainingClip:
    id: str
    key: str
    offset: int
    labelled: LabelledClip
    split: Split
    tournament: str = ""

    @property
    def video_sha256(self) -> str:
        """The video part of `key`, which `clips.clip_key` builds."""
        return self.key.split("/")[1]


def parse_scoreboards(boxes: Mapping[str, Mapping[str, float]]) -> Scoreboards:
    try:
        return {sha: ScoreboardBox(**box) for sha, box in boxes.items()}
    except (AttributeError, TypeError) as exc:
        raise ValueError(
            "Scoreboard boxes need left, top, right and bottom under each video's sha256"
        ) from exc


def load_scoreboards(path: Path) -> Scoreboards:
    return parse_scoreboards(json.loads(path.read_text()))


def check_scoreboards(clips: Iterable[TrainingClip], scoreboards: Scoreboards) -> None:
    """Raises unless every clip's video has a box and no box touches a labelled ball."""
    for c in clips:
        box = scoreboards.get(c.video_sha256)
        if box is None:
            raise ValueError(f"No scoreboard box for video {c.video_sha256}")
        for label in c.labelled.labels:
            if label.point and box.distance_px(label.point) <= SCOREBOARD_MARGIN_PX:
                raise ValueError(
                    f"The scoreboard box for video {c.video_sha256} covers the ball labelled on "
                    f"frame {label.frame}"
                )


def plan_round(
    db_paths: Sequence[Path], tournament: str, options: RoundOptions = DEFAULT_OPTIONS
) -> dict[Path, list[TrainingClip]]:
    """Every finished Label Clip in the Rally Logs, by converted video. Clips of `tournament`
    are `test`. With `options.val_tournaments` their clips are `val` and the rest `train`;
    otherwise the rest are `train` or `val` by `split_of`. The Rally Logs must share one ball
    labels file."""
    if not db_paths:
        raise ValueError("A round needs at least one Rally Log")
    labels_paths = {default_ball_labels_path(p).resolve() for p in db_paths}
    if len(labels_paths) != 1:
        raise ValueError("The Rally Logs in a round must share one ball labels file")
    rows: list[tuple[str, str, str, bool, Path]] = []
    segments: dict[str, list[tuple[int, int, CameraView]]] = {}
    for db_path in db_paths:
        with duckdb.connect(db_path, read_only=True) as db:
            rows += [
                (*row, db_path)
                for row in db.execute("""
                    SELECT DISTINCT t.name, source_video_sha256, source_video_path, gold_set
                    FROM matches m JOIN tournaments t ON t.id = m.tournament_id
                    WHERE source_video_sha256 IS NOT NULL ORDER BY 2
                """).fetchall()
            ]
            views = db.execute("""
                SELECT DISTINCT m.source_video_sha256, p.start_frame, p.end_frame, p.camera_view
                FROM play_segments p JOIN matches m ON m.id = p.match_id
                WHERE m.source_video_sha256 IS NOT NULL ORDER BY ALL
            """).fetchall()
        for sha, start, end, view in views:
            segments.setdefault(sha, []).append((start, end, CameraView(view)))
    gold = {sha for _, sha, _, is_gold, _ in rows if is_gold}
    test = {sha for name, sha, _, _, _ in rows if name == tournament}
    if not test or test & gold:
        raise ValueError(f"No eligible test tournament named {tournament!r} outside the Gold Set")
    skipped = gold
    exclude = options.exclude_tournament
    if exclude is not None:
        excluded = {sha for name, sha, _, _, _ in rows if name == exclude}
        if not excluded:
            raise ValueError(f"No videos to exclude for tournament {exclude!r}")
        if test & excluded:
            raise ValueError("The test and excluded tournaments share footage")
        skipped = gold | excluded
    val_names = options.val_tournaments
    val: set[str] | None = None
    if val_names:
        val = set()
        for name in val_names:
            group = {sha for tname, sha, _, _, _ in rows if tname == name} - skipped
            if not group:
                raise ValueError(f"No videos to validate on for tournament {name!r}")
            if test & group:
                raise ValueError("The test and validation tournaments share footage")
            val |= group
    tournaments_by_sha: dict[str, set[str]] = {}
    footage: dict[str, Path] = {}
    for name, sha, path, _, db_path in rows:
        if sha not in skipped:
            tournaments_by_sha.setdefault(sha, set()).add(name)
            footage.setdefault(sha, resolve_video_path(Path(path), db_path))
    val_name_set = set(val_names)
    plan: dict[Path, list[TrainingClip]] = {}
    (labels_path,) = labels_paths
    with closing(sqlite3.connect(labels_path.as_uri() + "?mode=ro", uri=True)) as labels:
        labels.execute("BEGIN")
        version = labels.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()
        if version != (SCHEMA_VERSION,):
            raise ValueError("Open the labels with a matching version of Label ball first")
        store = BallLabelStore(labels)
        reserved = store.test_video()
        if reserved in footage and reserved not in test:
            raise ValueError("A different video is reserved for testing in Label ball")
        for sha in sorted(footage):
            video = playable_path_for(footage[sha])
            sha_tournaments = tournaments_by_sha[sha]
            if sha in test:
                clip_tournament = tournament
            elif val is not None and sha in val:
                clip_tournament = sorted(sha_tournaments & val_name_set)[0]
            else:
                clip_tournament = sorted(sha_tournaments)[0]
            for labelled in store.clips(sha):
                if not labelled.finished:
                    continue
                labelled = _with_segment_view(labelled, segments.get(sha, []))
                clip = labelled.clip
                plan.setdefault(video, []).append(
                    TrainingClip(
                        clip_id(sha, clip),
                        clip_key(sha, clip.start_frame, clip.end_frame),
                        clip_frame_offset(clip.start_frame),
                        labelled,
                        Split.TEST
                        if sha in test
                        else split_of(sha, clip, reserved)
                        if val is None
                        else Split.VAL
                        if sha in val
                        else Split.TRAIN,
                        tournament=clip_tournament,
                    )
                )
    return plan


def _held_out_frames(clips: Sequence[TrainingClip]) -> list[int]:
    return [c.labelled.clip.frame_count for c in clips if c.split is Split.TEST]


def every_second_frame(item: TrainingClip) -> TrainingClip:
    """`item` as 30 fps footage shows it: its frames 0, 2, 4 and so on, numbered on from its
    first frame as if they were consecutive. Any contact or bounce mark on a dropped odd frame is
    carried onto the nearest kept non-absent frame so 30 fps event-zone scoring keeps every mark."""
    clip = item.labelled.clip
    source = item.labelled.labels
    kept = [replace(label, frame=clip.start_frame + i) for i, label in enumerate(source[::2])]
    for i, dropped in enumerate(source[1::2]):
        if dropped.mark is None:
            continue
        neighbors = [idx for idx in (i, i + 1) if idx < len(kept)]
        target_idx = next(
            (
                idx
                for idx in neighbors
                if kept[idx].mark is None
                and kept[idx].state is not LabelState.ABSENT
                and kept[idx].is_keyframe
            ),
            None,
        )
        if target_idx is None:
            target_idx = next(
                (
                    idx
                    for idx in neighbors
                    if kept[idx].mark is None and kept[idx].state is not LabelState.ABSENT
                ),
                None,
            )
        if target_idx is None:
            continue
        target = kept[target_idx]
        kept[target_idx] = (
            replace(target, mark=dropped.mark)
            if target.is_keyframe
            else replace(
                target,
                source=LabelSource.CHANGED,
                proposal=None,
                proposal_model=None,
                mark=dropped.mark,
            )
        )
    labels = tuple(kept)
    halved = replace(clip, end_frame=clip.start_frame + len(labels) - 1)
    return replace(item, labelled=replace(item.labelled, clip=halved, labels=labels))


def _with_segment_view(
    labelled: LabelledClip, segments: list[tuple[int, int, CameraView]]
) -> LabelledClip:
    """`labelled` under its Play Segment's Camera View. The Rally Log decides the view, and a
    Label Clip can hold a stale one."""
    clip = labelled.clip
    for start, end, view in segments:
        if start <= clip.start_frame and clip.end_frame <= end and view is not clip.camera_view:
            print(
                f"Label Clip {clip.start_frame}-{clip.end_frame} is marked {clip.camera_view}, "
                f"but its Play Segment is {view}: using {view}"
            )
            return replace(labelled, clip=replace(clip, camera_view=view))
    return labelled


def check_budget(
    train: int,
    val: int,
    test: int,
    limit: float,
    timeout: int = TIMEOUT_SECONDS,
    *,
    cost_factor: float = 1.0,
    reference: int = 0,
    epochs: int = MAX_EPOCHS,
) -> float:
    """The round's estimated GPU cost. `train` and `val` count frames; `test` counts the frames
    each of the two checkpoints scores once, and `reference` those `wasb-sbdt/pickleball-v1`
    scores. `cost_factor` is the architecture's GPU time per frame relative to WASB-SBDT."""
    forward_equivalents = 3 * epochs * train + (epochs + 1) * val + 2 * test
    seconds = DEFAULT_COLD_START_SECONDS + FIXED_GPU_SECONDS_PER_FRAME[TaskKind.BALL] * (
        cost_factor * forward_equivalents + reference
    )
    estimate = seconds * GPU_PRICE_PER_SECOND_USD[DEFAULT_GPU]
    if estimate > min(MAX_ROUND_USD, limit) or seconds > timeout:
        raise ValueError(
            f"Round exceeds the GPU budget or timeout ({seconds:.0f}s, ${estimate:.2f})"
        )
    return estimate


def _windows(frames: int, arch: Architecture = ARCHITECTURES[WASB]) -> int:
    return (frames + arch.frames - 1) // arch.frames


def prepare_round(
    db_paths: Sequence[Path],
    tournament: str,
    cache: Path,
    *,
    dry_run: bool,
    options: RoundOptions = DEFAULT_OPTIONS,
) -> list[TrainingClip]:
    plan = plan_round(db_paths, tournament, options)
    arch = ARCHITECTURES[options.architecture]
    clips = [c for group in plan.values() for c in group]
    if options.scoreboards is not None:
        check_scoreboards(clips, options.scoreboards)
        print(f"Blanking the scoreboard in {len(plan)} videos")
    frames: dict[Split, int] = {}
    windows: dict[Split, int] = {}
    for split in Split:
        group = [c for c in clips if c.split == split]
        if not any(label.state is LabelState.VISIBLE for c in group for label in c.labelled.labels):
            raise ValueError(f"No visible ball in finished {split.value} clips")
        views: Counter[str] = Counter()
        for c in group:
            views[c.labelled.clip.camera_view.value] += c.labelled.clip.frame_count
        frames[split] = views.total()
        windows[split] = sum(_windows(c.labelled.clip.frame_count, arch) for c in group)
        print(f"{split.value}: {len(group)} clips, {frames[split]} frames {dict(views)}")
    halved = [(c.labelled.clip.frame_count + 1) // 2 for c in clips if c.split is Split.TEST]
    print(f"test at 30 fps: {sum(halved)} frames")
    train_frames = frames[Split.TRAIN] * (2 if options.half_rate else 1)
    if options.half_rate:
        print(f"train at 60 and 30 fps: {train_frames} frames")
    streaming = not (options.decoys or options.score_decoys)
    if streaming:
        fit_clips = sum(c.split in (Split.TRAIN, Split.VAL) for c in clips)
        test_clips = sum(c.split is Split.TEST for c in clips)
        fit_batch = min(max(windows[Split.TRAIN], windows[Split.VAL]), arch.batch_windows)
        test_batch = min(windows[Split.TEST], arch.batch_windows)
        backdrop_fit = fit_clips * WARPED_FRAME_BYTES if arch.background else 0
        backdrop_test = test_clips * WARPED_FRAME_BYTES if arch.background else 0
        wasb = ARCHITECTURES[WASB]
        ref_windows = sum(_windows(f, wasb) for f in _held_out_frames(clips))
        ref_batch = (
            min(ref_windows, wasb.batch_windows) * wasb.window_bytes() if arch.name != WASB else 0
        )
        resident = max(
            fit_batch * arch.window_bytes() + backdrop_fit,
            test_batch * arch.window_bytes() + backdrop_test,
            ref_batch,
        )
        peak_disk = (
            max(frames[Split.TRAIN] + frames[Split.VAL], frames[Split.TEST]) * WARPED_FRAME_BYTES
        )
        if peak_disk > HOST_DISK_MIB * 2**20 * BUDGET_FRACTION:
            raise ValueError("Round frames exceed the Modal worker's disk budget")
    else:
        held_out = windows[Split.TEST] * (2 if options.score_decoys else 1)
        fitting = (
            windows[Split.TRAIN] + windows[Split.VAL] + (held_out if options.score_decoys else 0)
        )
        scoring = (held_out + sum(_windows(f, arch) for f in halved)) * arch.window_bytes()
        if arch.name != WASB:
            wasb = ARCHITECTURES[WASB]
            test_windows = sum(_windows(f, wasb) for f in [*_held_out_frames(clips), *halved])
            scoring += test_windows * wasb.window_bytes()
        resident = max(fitting * arch.window_bytes(), scoring)
    if resident > HOST_MEMORY_MIB * 2**20 * BUDGET_FRACTION:
        raise ValueError("Round windows exceed the Modal worker's memory budget")
    test_frames = frames[Split.TEST] * (2 if options.score_decoys else 1) + sum(halved)
    estimate = check_budget(
        train_frames,
        frames[Split.VAL],
        test_frames,
        load_cloud_guardrails().max_batch_cost_usd,
        cost_factor=arch.cost_factor,
        reference=frames[Split.TEST] + sum(halved),
        epochs=options.epochs,
    )
    print(
        f"Estimated {DEFAULT_GPU} GPU cost for {arch.name} from {arch.base_model}: ${estimate:.2f}",
        flush=True,
    )
    if not dry_run:
        upload_clips(plan, cache)
    return clips


def upload_clips(plan: dict[Path, list[TrainingClip]], cache: Path) -> None:
    """Checks each video against its labels' hash, then uploads the clips missing from R2."""
    for video, group in plan.items():
        digest = video_sha256(video)
        if any(
            c.key != clip_key(digest, c.labelled.clip.start_frame, c.labelled.clip.end_frame)
            for c in group
        ):
            raise ValueError(f"Converted footage does not match the labelled video: {video}")

    store = R2ObjectStore.from_settings()

    def upload(item: tuple[Path, TrainingClip]) -> None:
        video, c = item
        clip = c.labelled.clip
        if not store.exists(c.key):
            cut = cut_play_segment(video, clip.start_frame, clip.end_frame, cache)
            if cut.key != c.key:
                raise ValueError("Video changed before upload")
            upload_clip(store, cut)

    with ThreadPoolExecutor(max_workers=6) as pool:
        tasks = [(video, c) for video, group in plan.items() for c in group]
        for i, _ in enumerate(pool.map(upload, tasks), 1):
            if i % 25 == 0 or i == len(tasks):
                print(f"Ready in R2: {i}/{len(tasks)} clips", flush=True)
