"""Import reviewed, visible ball keyframes. Close the annotation app before applying."""

import argparse
import json
import sqlite3
import subprocess
from collections import Counter, defaultdict
from collections.abc import Generator
from contextlib import closing, contextmanager
from itertools import pairwise
from pathlib import Path
from tempfile import TemporaryDirectory

import duckdb
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter

from pb_tokei.annotate.ball_labels import MAX_LABEL_CLIP_FRAMES
from pb_tokei.ball_labels import (
    BallLabel,
    BallLabelStore,
    ImagePoint,
    LabelClip,
    LabelledClip,
    LabelSource,
    LabelState,
    default_ball_labels_path,
)
from pb_tokei.database_paths import existing_database_path
from pb_tokei.rally_log import CameraView, MatchId, PlaySegment, RallyLog, check_play_segments


class Keyframe(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    frame: int = Field(ge=0)
    x: float = Field(ge=0, le=1)
    y: float = Field(ge=0, le=1)


class ReviewedClip(BaseModel):
    model_config = ConfigDict(extra="forbid")
    match_id: MatchId
    video_sha256: str
    camera_view: CameraView
    keyframes: list[Keyframe] = Field(min_length=1)

    @property
    def clip(self) -> LabelClip:
        if any(not 1 <= b.frame - a.frame <= 6 for a, b in pairwise(self.keyframes)):
            raise ValueError("Keyframes must advance by 1 to 6 frames")
        clip = LabelClip(self.keyframes[0].frame, self.keyframes[-1].frame, self.camera_view)
        if clip.frame_count > MAX_LABEL_CLIP_FRAMES:
            raise ValueError(f"Clip exceeds {MAX_LABEL_CLIP_FRAMES} frames")
        return clip


def refill(batch: list[ReviewedClip]) -> list[LabelledClip]:
    clips = [item.clip for item in batch]
    result = subprocess.run(
        ["bun", Path(__file__).with_name("refill.ts")],
        input=json.dumps([[k.model_dump() for k in item.keyframes] for item in batch]),
        text=True,
        stdout=subprocess.PIPE,
        check=True,
    )
    filled = []
    for clip, rows in zip(clips, json.loads(result.stdout), strict=True):
        labels = tuple(
            BallLabel(frame, LabelState.VISIBLE, ImagePoint(x, y), LabelSource(source), None, None)
            for frame, (x, y, source) in zip(
                range(clip.start_frame, clip.end_frame + 1), rows, strict=True
            )
        )
        filled.append(LabelledClip(clip, labels))
    return filled


@contextmanager
def open_labels(
    path: Path, apply: bool
) -> Generator[tuple[BallLabelStore, sqlite3.Connection | None]]:
    if not apply:
        if path.exists():
            with closing(sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True)) as db:
                yield BallLabelStore(db), None
        else:
            with BallLabelStore.open(Path(":memory:")) as store:
                yield store, None
        return

    with BallLabelStore.open(path), closing(sqlite3.connect(path)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        yield BallLabelStore(db), db


def insert_clips(
    db: sqlite3.Connection, pending: list[tuple[str, LabelledClip]], path: Path
) -> None:
    with BallLabelStore.open(path) as staged:
        for sha, labelled in pending:
            staged.add_clip(sha, labelled.clip)
            staged.put_labels(sha, {label.frame: label for label in labelled.labels})
    db.execute("ATTACH DATABASE ? AS batch", [str(path)])
    clip_columns = "video_sha256, start_frame, end_frame, camera_view"
    label_columns = (
        "video_sha256, frame, state, x, y, source, proposal_x, proposal_y, "
        "proposal_confidence, proposal_model, mark"
    )
    db.execute(f"INSERT INTO main.clips ({clip_columns}) SELECT {clip_columns} FROM batch.clips")
    db.execute(
        f"INSERT INTO main.labels ({label_columns}) SELECT {label_columns} FROM batch.labels"
    )


def import_batch(
    log: RallyLog,
    store: BallLabelStore,
    batch: list[ReviewedClip],
    target: sqlite3.Connection | None,
    staging: Path,
) -> dict[str, Counter[CameraView]]:
    matches = {m.id: m for m in log.list_matches()}
    gold = log.gold_set_videos()
    existing = {
        sha: {c.clip: c for c in store.clips(sha)} for sha in {c.video_sha256 for c in batch}
    }
    segments: dict[MatchId, list[PlaySegment]] = {}
    requested: dict[str, list[LabelClip]] = defaultdict(list)
    for item in batch:
        sha, clip = item.video_sha256, item.clip
        match = matches.get(item.match_id)
        if not match or match.source_video_sha256 != sha or not match.source_video_frames:
            raise ValueError(f"No matching converted video for {item.match_id}")
        if sha in gold or store.is_test_video(sha):
            raise ValueError(f"Protected Gold Set or test video {sha}")
        if clip.end_frame >= match.source_video_frames:
            raise ValueError(f"Frame {clip.end_frame} outside {sha}")
        if any(clip.overlaps(c) for c in requested[sha]) or any(
            clip.overlaps(c) and clip != c for c in existing[sha]
        ):
            raise ValueError(f"Overlapping Label Clip {clip}")
        requested[sha].append(clip)
        if not any(
            s.contains(clip.start_frame)
            and s.contains(clip.end_frame)
            and s.camera_view == clip.camera_view
            for s in match.play_segments
        ):
            if clip in existing[sha]:
                raise ValueError(f"Existing Label Clip {clip} lies outside this Match")
            segments.setdefault(item.match_id, list(match.play_segments)).append(
                PlaySegment(clip.start_frame, clip.end_frame, clip.camera_view)
            )
    for updated in segments.values():
        check_play_segments(updated)

    additions = []
    counts: dict[str, Counter[CameraView]] = {sha: Counter() for sha in requested}
    for item, labelled in zip(batch, refill(batch), strict=True):
        sha, clip = item.video_sha256, item.clip
        if clip in existing[sha]:
            if existing[sha][clip].labels != labelled.labels:
                raise ValueError(f"Refusing to overwrite existing Label Clip {clip}")
            continue
        additions.append((sha, labelled))
        counts[sha][clip.camera_view] += clip.frame_count
    if target is not None and additions:
        insert_clips(target, additions, staging)
        with log.transaction():
            for match_id, updated in segments.items():
                log.replace_play_segments(match_id, updated)
    return counts


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--db", required=True, type=Path)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    try:
        db = existing_database_path(args.db)
        if not db.is_file() or not RallyLog.is_rally_log(db):
            raise ValueError(f"No Rally Log at {db}")
        batch = TypeAdapter(list[ReviewedClip]).validate_json(
            args.manifest.read_bytes(), strict=True, extra="forbid"
        )
        if not batch:
            raise ValueError("No clips supplied")
        with (
            TemporaryDirectory() as directory,
            duckdb.connect(str(db), read_only=not args.apply) as connection,
            open_labels(default_ball_labels_path(db), args.apply) as (store, target),
        ):
            counts = import_batch(
                RallyLog(connection), store, batch, target, Path(directory) / "batch.sqlite"
            )
        for sha, count in counts.items():
            views = " ".join(f"{v}={count[v]}" for v in CameraView)
            print(f"{sha} {'added' if args.apply else 'would add'} {count.total()} frames {views}")
    except (ValueError, OSError, duckdb.Error, sqlite3.Error, subprocess.CalledProcessError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
