"""A fixed-epoch ball training round, with a whole tournament held out by video hash."""

from __future__ import annotations

import json
import math
import sqlite3
from collections import Counter
from collections.abc import Iterable, Mapping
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
    LabelState,
    Split,
    clip_id,
    default_ball_labels_path,
)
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
from pb_tokei.vision_tasks.ball import FRAMES_PER_WINDOW, INPUT_HEIGHT, INPUT_WIDTH
from pb_tokei.vision_tasks.request import TaskKind

EPOCHS = 3
TIMEOUT_SECONDS = 5400
MAX_ROUND_USD = 5.0
HOST_MEMORY_MIB = 65536
SCOREBOARD_MARGIN_PX = 4
"""Keeps the blanked pixels off a labelled ball: a ball's radius plus the box's rounding."""
WINDOW_BYTES = FRAMES_PER_WINDOW * 3 * INPUT_HEIGHT * INPUT_WIDTH * 4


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
    seed: int = 294
    decoys: bool = False
    score_decoys: bool = False
    scoreboards: Scoreboards | None = None
    """Where to blank every frame, in training and in scoring. None leaves the frames as filmed."""

    def __post_init__(self) -> None:
        if self.scoreboards is not None and (self.decoys or self.score_decoys):
            raise ValueError(
                "--blank-scoreboards can't be combined with decoys yet: a decoy could be pasted "
                "onto a blanked scoreboard"
            )


DEFAULT_OPTIONS = RoundOptions()


@dataclass(frozen=True)
class TrainingClip:
    id: str
    key: str
    offset: int
    labelled: LabelledClip
    split: Split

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
    db_path: Path, tournament: str, options: RoundOptions = DEFAULT_OPTIONS
) -> dict[Path, list[TrainingClip]]:
    with duckdb.connect(db_path, read_only=True) as db:
        rows = db.execute("""
            SELECT DISTINCT t.name, source_video_sha256, source_video_path, gold_set
            FROM matches m JOIN tournaments t ON t.id = m.tournament_id
            WHERE source_video_sha256 IS NOT NULL ORDER BY 2
        """).fetchall()
        views = db.execute("""
            SELECT DISTINCT m.source_video_sha256, p.start_frame, p.end_frame, p.camera_view
            FROM play_segments p JOIN matches m ON m.id = p.match_id
            WHERE m.source_video_sha256 IS NOT NULL ORDER BY ALL
        """).fetchall()
    gold = {sha for _, sha, _, is_gold in rows if is_gold}
    test = {sha for name, sha, _, _ in rows if name == tournament}
    if not test or test & gold:
        raise ValueError(f"No eligible test tournament named {tournament!r} outside the Gold Set")
    skipped = gold
    exclude = options.exclude_tournament
    if exclude is not None:
        excluded = {sha for name, sha, _, _ in rows if name == exclude}
        if not excluded:
            raise ValueError(f"No videos to exclude for tournament {exclude!r}")
        if test & excluded:
            raise ValueError("The test and excluded tournaments share footage")
        skipped = gold | excluded
    footage = {sha: path for _, sha, path, _ in rows if sha not in skipped}
    segments: dict[str, list[tuple[int, int, CameraView]]] = {}
    for sha, start, end, view in views:
        segments.setdefault(sha, []).append((start, end, CameraView(view)))
    plan: dict[Path, list[TrainingClip]] = {}
    uri = default_ball_labels_path(db_path).resolve().as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True)) as labels:
        labels.execute("BEGIN")
        version = labels.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()
        if version != (SCHEMA_VERSION,):
            raise ValueError("Open the labels with a matching version of Label ball first")
        store = BallLabelStore(labels)
        reserved = store.test_video()
        if reserved in footage and reserved not in test:
            raise ValueError("A different video is reserved for testing in Label ball")
        for sha, path in footage.items():
            video = playable_path_for(resolve_video_path(Path(path), db_path))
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
                        Split.TEST if sha in test else Split.TRAIN,
                    )
                )
    return plan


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


def check_budget(train: int, test: int, limit: float, timeout: int = TIMEOUT_SECONDS) -> float:
    forward_equivalents = 3 * EPOCHS * train + 2 * test
    seconds = (
        DEFAULT_COLD_START_SECONDS
        + FIXED_GPU_SECONDS_PER_FRAME[TaskKind.BALL] * forward_equivalents
    )
    estimate = seconds * GPU_PRICE_PER_SECOND_USD[DEFAULT_GPU]
    if estimate > min(MAX_ROUND_USD, limit) or seconds > timeout:
        raise ValueError(
            f"Round exceeds the GPU budget or timeout ({seconds:.0f}s, ${estimate:.2f})"
        )
    return estimate


def prepare_round(
    db_path: Path,
    tournament: str,
    cache: Path,
    *,
    dry_run: bool,
    options: RoundOptions = DEFAULT_OPTIONS,
) -> list[TrainingClip]:
    plan = plan_round(db_path, tournament, options)
    clips = [c for group in plan.values() for c in group]
    if options.scoreboards is not None:
        check_scoreboards(clips, options.scoreboards)
        print(f"Blanking the scoreboard in {len(plan)} videos")
    totals: dict[Split, int] = {}
    resident_windows = 0
    for split in (Split.TRAIN, Split.TEST):
        group = [c for c in clips if c.split == split]
        views: Counter[str] = Counter()
        windows = 0
        for c in group:
            clip = c.labelled.clip
            views[clip.camera_view.value] += clip.frame_count
            windows += (clip.frame_count + FRAMES_PER_WINDOW - 1) // FRAMES_PER_WINDOW
        if not any(label.state is LabelState.VISIBLE for c in group for label in c.labelled.labels):
            raise ValueError(f"No visible ball in finished {split.value} clips")
        if options.score_decoys:
            resident_windows += windows * (2 if split is Split.TEST else 1)
        else:
            resident_windows = max(resident_windows, windows)
        if resident_windows * WINDOW_BYTES > HOST_MEMORY_MIB * 2**20 * 0.75:
            raise ValueError("Round windows exceed the Modal worker's memory budget")
        totals[split] = views.total()
        print(f"{split.value}: {len(group)} clips, {totals[split]} frames {dict(views)}")
    test_frames = totals[Split.TEST] * (2 if options.score_decoys else 1)
    estimate = check_budget(
        totals[Split.TRAIN], test_frames, load_cloud_guardrails().max_batch_cost_usd
    )
    print(f"Estimated {DEFAULT_GPU} GPU cost: ${estimate:.2f}", flush=True)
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
