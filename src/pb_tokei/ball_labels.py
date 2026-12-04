"""Ball labels: the operator's frame-by-frame ball positions, kept as training and test data for
the ball model.

Labels are training data, not Match facts. They live in their own SQLite file beside the Rally
Log (`ball_labels.sqlite`), not in the Rally Log and not in the rebuildable cache. They are keyed
by the converted video's sha256 and the absolute video frame, so a ball `METHOD_VERSION` bump
never touches them.

A Label Clip is a range of consecutive frames the operator labels. It is finished once every
frame in it has a label, and only finished clips are exported: the ball model trains on runs of
consecutive frames.
"""

from __future__ import annotations

import csv
import math
import sqlite3
from collections.abc import Callable, Generator, Iterable, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path

BALL_LABELS_FILE_NAME = "ball_labels.sqlite"

SCHEMA_VERSION = 1
"""Bump when the tables change, and migrate older files in `BallLabelStore.open`."""


def default_ball_labels_path(db_path: Path) -> Path:
    """The ball label file beside the Rally Log at `db_path`."""
    return db_path.parent / BALL_LABELS_FILE_NAME


class LabelState(StrEnum):
    """`visible` has a point; `occluded` (in play but hidden) may have an estimated point;
    `absent` (no ball in the frame) has none."""

    VISIBLE = "visible"
    OCCLUDED = "occluded"
    ABSENT = "absent"


class LabelSource(StrEnum):
    """`confirmed` when the label is the model's proposal unchanged: visible at the proposed
    point, or absent where the model found nothing. Anything else is `changed`."""

    CONFIRMED = "confirmed"
    CHANGED = "changed"


def _check_unit(name: str, value: float) -> None:
    if not (math.isfinite(value) and 0.0 <= value <= 1.0):
        raise ValueError(f"{name} must be between 0 and 1, not {value}")


@dataclass(frozen=True)
class ImagePoint:
    """A point in normalised image coordinates `[0, 1]^2` of the original frame, where `(0, 0)`
    is the top-left corner of the top-left pixel (as `vision_tasks.ball.BallPoint`)."""

    x: float
    y: float

    def __post_init__(self) -> None:
        _check_unit("x", self.x)
        _check_unit("y", self.y)


@dataclass(frozen=True)
class Proposal:
    """The ball model's detection on a frame when it was labelled."""

    point: ImagePoint
    confidence: float

    def __post_init__(self) -> None:
        _check_unit("confidence", self.confidence)


@dataclass(frozen=True)
class BallLabel:
    """One frame's label, with the model's proposal at labelling time (None: no detection)."""

    frame: int
    state: LabelState
    point: ImagePoint | None
    proposal: Proposal | None

    def __post_init__(self) -> None:
        if self.frame < 0:
            raise ValueError(f"Frame must not be negative, not {self.frame}")
        if self.state is LabelState.VISIBLE and self.point is None:
            raise ValueError("A visible ball needs a point")
        if self.state is LabelState.ABSENT and self.point is not None:
            raise ValueError("An absent ball has no point")

    @property
    def source(self) -> LabelSource:
        if self.proposal is None:
            confirmed = self.state is LabelState.ABSENT
        else:
            confirmed = self.state is LabelState.VISIBLE and self.point == self.proposal.point
        return LabelSource.CONFIRMED if confirmed else LabelSource.CHANGED


@dataclass(frozen=True)
class LabelClip:
    """Consecutive frames to label, from `start_frame` to `end_frame` inclusive."""

    start_frame: int
    end_frame: int

    def __post_init__(self) -> None:
        if self.start_frame < 0:
            raise ValueError(f"A Label Clip can't start before frame 0, not {self.start_frame}")
        if self.end_frame < self.start_frame:
            raise ValueError(f"A Label Clip can't end ({self.end_frame}) before it starts")

    @property
    def frame_count(self) -> int:
        return self.end_frame - self.start_frame + 1

    def contains(self, frame: int) -> bool:
        return self.start_frame <= frame <= self.end_frame

    def overlaps(self, other: LabelClip) -> bool:
        return self.start_frame <= other.end_frame and other.start_frame <= self.end_frame


@dataclass(frozen=True)
class LabelledClip:
    """A Label Clip with its labels in frame order."""

    clip: LabelClip
    labels: tuple[BallLabel, ...]

    @property
    def finished(self) -> bool:
        return len(self.labels) == self.clip.frame_count


class ClipOverlapError(ValueError):
    """A new Label Clip overlaps one already in the file."""

    def __init__(self, clip: LabelClip, existing: LabelClip) -> None:
        super().__init__(
            f"Frames {clip.start_frame}-{clip.end_frame} overlap the Label Clip "
            f"{existing.start_frame}-{existing.end_frame}"
        )


class LabelOutsideClipError(ValueError):
    """A label for a frame outside every Label Clip."""

    def __init__(self, frame: int) -> None:
        super().__init__(f"Frame {frame} is not in a Label Clip")


class NewerBallLabelsError(RuntimeError):
    """The file was written by a newer pb-tokei."""


_SHA256 = "length(video_sha256) = 64 AND video_sha256 NOT GLOB '*[^0-9a-f]*'"
_UNIT = "BETWEEN 0 AND 1"

_STATEMENTS = (
    "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT",
    f"""
    CREATE TABLE IF NOT EXISTS clips (
        video_sha256 TEXT NOT NULL CHECK ({_SHA256}),
        start_frame INTEGER NOT NULL CHECK (start_frame >= 0),
        end_frame INTEGER NOT NULL,
        PRIMARY KEY (video_sha256, start_frame),
        CHECK (end_frame >= start_frame)
    ) STRICT
    """,
    f"""
    CREATE TABLE IF NOT EXISTS labels (
        video_sha256 TEXT NOT NULL CHECK ({_SHA256}),
        frame INTEGER NOT NULL CHECK (frame >= 0),
        state TEXT NOT NULL CHECK (state IN ('visible', 'occluded', 'absent')),
        x REAL CHECK (x {_UNIT}),
        y REAL CHECK (y {_UNIT}),
        source TEXT NOT NULL CHECK (source IN ('confirmed', 'changed')),
        proposal_x REAL CHECK (proposal_x {_UNIT}),
        proposal_y REAL CHECK (proposal_y {_UNIT}),
        proposal_confidence REAL CHECK (proposal_confidence {_UNIT}),
        PRIMARY KEY (video_sha256, frame),
        CHECK ((x IS NULL) = (y IS NULL)),
        CHECK (state <> 'visible' OR x IS NOT NULL),
        CHECK (state <> 'absent' OR x IS NULL),
        CHECK ((proposal_x IS NULL) = (proposal_y IS NULL)),
        CHECK ((proposal_x IS NULL) = (proposal_confidence IS NULL))
    ) STRICT
    """,
)


class BallLabelStore:
    """The ball label file. Open it with `BallLabelStore.open`; every write is one transaction
    and writing the same thing twice changes nothing."""

    def __init__(self, db: sqlite3.Connection) -> None:
        self._db = db

    @classmethod
    @contextmanager
    def open(cls, path: Path) -> Generator[BallLabelStore]:
        """Opens or creates the file at `path`. Raises `NewerBallLabelsError` for a file from a
        newer pb-tokei."""
        db = sqlite3.connect(path, timeout=10.0, autocommit=True)
        try:
            db.execute("PRAGMA journal_mode = WAL")
            with _transaction(db):
                for statement in _STATEMENTS:
                    db.execute(statement)
                row = db.execute("SELECT value FROM meta WHERE key = 'schema_version'").fetchone()
                if row is None:
                    db.execute(
                        "INSERT INTO meta (key, value) VALUES ('schema_version', ?)",
                        [SCHEMA_VERSION],
                    )
                elif row[0] > SCHEMA_VERSION:
                    raise NewerBallLabelsError(
                        f"{path} was written by a newer pb-tokei (schema {row[0]}); update"
                    )
            yield cls(db)
        finally:
            db.close()

    def videos(self) -> tuple[str, ...]:
        """Every video with a Label Clip, by sha256."""
        rows = self._db.execute("SELECT DISTINCT video_sha256 FROM clips ORDER BY 1").fetchall()
        return tuple(sha256 for (sha256,) in rows)

    def clips(self, video_sha256: str) -> tuple[LabelledClip, ...]:
        """A video's Label Clips in frame order, each with its labels."""
        clips = [
            LabelClip(start, end)
            for start, end in self._db.execute(
                "SELECT start_frame, end_frame FROM clips WHERE video_sha256 = ? "
                "ORDER BY start_frame",
                [video_sha256],
            )
        ]
        labels = [
            _label_from_row(row)
            for row in self._db.execute(
                "SELECT frame, state, x, y, proposal_x, proposal_y, proposal_confidence "
                "FROM labels WHERE video_sha256 = ? ORDER BY frame",
                [video_sha256],
            )
        ]
        return tuple(
            LabelledClip(clip, tuple(label for label in labels if clip.contains(label.frame)))
            for clip in clips
        )

    def add_clip(self, video_sha256: str, clip: LabelClip) -> None:
        """Adds a Label Clip. Raises `ClipOverlapError` if it overlaps another one."""
        with _transaction(self._db):
            for start, end in self._db.execute(
                "SELECT start_frame, end_frame FROM clips "
                "WHERE video_sha256 = ? AND start_frame <= ? AND end_frame >= ?",
                [video_sha256, clip.end_frame, clip.start_frame],
            ).fetchall():
                existing = LabelClip(start, end)
                if existing == clip:
                    return
                raise ClipOverlapError(clip, existing)
            self._db.execute(
                "INSERT INTO clips (video_sha256, start_frame, end_frame) VALUES (?, ?, ?)",
                [video_sha256, clip.start_frame, clip.end_frame],
            )

    def delete_clip(self, video_sha256: str, start_frame: int) -> None:
        """Deletes the Label Clip starting at `start_frame` and its labels, if there is one."""
        with _transaction(self._db):
            row = self._db.execute(
                "DELETE FROM clips WHERE video_sha256 = ? AND start_frame = ? RETURNING end_frame",
                [video_sha256, start_frame],
            ).fetchone()
            if row is not None:
                self._db.execute(
                    "DELETE FROM labels WHERE video_sha256 = ? AND frame BETWEEN ? AND ?",
                    [video_sha256, start_frame, row[0]],
                )

    def put_labels(self, video_sha256: str, changes: Mapping[int, BallLabel | None]) -> None:
        """Sets or (with None) clears each frame's label, all or none. Raises
        `LabelOutsideClipError` for a label on a frame outside every Label Clip."""
        with _transaction(self._db):
            for frame, label in changes.items():
                if label is None:
                    self._db.execute(
                        "DELETE FROM labels WHERE video_sha256 = ? AND frame = ?",
                        [video_sha256, frame],
                    )
                    continue
                if label.frame != frame:
                    raise ValueError(f"The label for frame {frame} is for frame {label.frame}")
                in_clip = self._db.execute(
                    "SELECT 1 FROM clips WHERE video_sha256 = ? AND ? BETWEEN start_frame "
                    "AND end_frame",
                    [video_sha256, frame],
                ).fetchone()
                if in_clip is None:
                    raise LabelOutsideClipError(frame)
                point, proposal = label.point, label.proposal
                self._db.execute(
                    """
                    INSERT OR REPLACE INTO labels (
                        video_sha256, frame, state, x, y, source,
                        proposal_x, proposal_y, proposal_confidence
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    [
                        video_sha256,
                        frame,
                        label.state.value,
                        None if point is None else point.x,
                        None if point is None else point.y,
                        label.source.value,
                        None if proposal is None else proposal.point.x,
                        None if proposal is None else proposal.point.y,
                        None if proposal is None else proposal.confidence,
                    ],
                )


@contextmanager
def _transaction(db: sqlite3.Connection) -> Generator[None]:
    db.execute("BEGIN IMMEDIATE")
    try:
        yield
    except BaseException:
        db.execute("ROLLBACK")
        raise
    db.execute("COMMIT")


def _label_from_row(
    row: tuple[int, str, float | None, float | None, float | None, float | None, float | None],
) -> BallLabel:
    frame, state, x, y, px, py, confidence = row
    return BallLabel(
        frame,
        LabelState(state),
        None if x is None or y is None else ImagePoint(x, y),
        None
        if px is None or py is None or confidence is None
        else Proposal(ImagePoint(px, py), confidence),
    )


# --- Export ------------------------------------------------------------------------------------

CLIPS_CSV = "clips.csv"
LABEL_CSV = "Label.csv"

VISIBILITY = {LabelState.ABSENT: 0, LabelState.VISIBLE: 1, LabelState.OCCLUDED: 3}
"""TrackNet's visibility codes."""


@dataclass(frozen=True)
class ExportVideo:
    """A converted video's file and frame size in pixels."""

    path: Path
    width: int
    height: int


@dataclass(frozen=True)
class ExportPlan:
    """Which finished Label Clips to export, and what was skipped and why. Skipped counts are
    finished clips per video sha256."""

    clips: tuple[tuple[str, ExportVideo, LabelledClip], ...]
    unfinished: int
    gold_set: Mapping[str, int]
    no_video: Mapping[str, int]


def plan_export(
    clips_by_video: Mapping[str, Sequence[LabelledClip]],
    gold_set_videos: frozenset[str],
    video_for: Callable[[str], ExportVideo | None],
) -> ExportPlan:
    """Selects the finished Label Clips, skipping every video a Gold Set Match uses and every
    video no Match has as readable converted footage."""
    selected: list[tuple[str, ExportVideo, LabelledClip]] = []
    unfinished = 0
    gold_set: dict[str, int] = {}
    no_video: dict[str, int] = {}
    for sha256, labelled in clips_by_video.items():
        finished = [c for c in labelled if c.finished]
        unfinished += len(labelled) - len(finished)
        if not finished:
            continue
        if sha256 in gold_set_videos:
            gold_set[sha256] = len(finished)
            continue
        video = video_for(sha256)
        if video is None:
            no_video[sha256] = len(finished)
            continue
        selected.extend((sha256, video, clip) for clip in finished)
    return ExportPlan(tuple(selected), unfinished, gold_set, no_video)


def clip_id(video_sha256: str, clip: LabelClip) -> str:
    return f"{video_sha256[:12]}_{clip.start_frame}_{clip.end_frame}"


def frame_file_name(frame: int) -> str:
    """How `Label.csv` names a frame: its absolute frame number, as an image file name."""
    return f"{frame:07d}.jpg"


def export_clips(
    out_dir: Path, clips: Iterable[tuple[str, ExportVideo, LabelledClip]]
) -> tuple[str, ...]:
    """Writes finished Label Clips in TrackNet's CSV layout and returns their ids.

    `<out_dir>/clips.csv` lists each clip: `clip,video_sha256,video_path,start_frame,end_frame,
    width,height`. `<out_dir>/<clip>/Label.csv` has one row per frame: `file name,visibility,
    x-coordinate,y-coordinate`. The file name references the absolute video frame (frame 12345
    is `0012345.jpg`): frames are not extracted. Visibility is 1 visible, 3 occluded and 0 absent.
    Coordinates are pixels of the original frame with the top-left pixel's centre at (0, 0), as
    OpenCV has it, and are `0,0` when there is no point. Unfinished clips are skipped.

    Refuses an `out_dir` that isn't empty: a clip folder left by an earlier export would
    otherwise sit beside the new `clips.csv`, and a loader globbing `*/Label.csv` would read it.
    """
    if out_dir.exists() and any(out_dir.iterdir()):
        raise FileExistsError(f"Export into an empty or new directory, not {out_dir}")
    out_dir.mkdir(parents=True, exist_ok=True)
    rows: list[Sequence[object]] = []
    for video_sha256, video, labelled in clips:
        if not labelled.finished:
            continue
        clip = labelled.clip
        name = clip_id(video_sha256, clip)
        rows.append(
            (
                name,
                video_sha256,
                video.path,
                clip.start_frame,
                clip.end_frame,
                video.width,
                video.height,
            )
        )
        (out_dir / name).mkdir(exist_ok=True)
        with (out_dir / name / LABEL_CSV).open("w", newline="", encoding="utf-8") as file:
            writer = csv.writer(file, lineterminator="\n")
            writer.writerow(("file name", "visibility", "x-coordinate", "y-coordinate"))
            for label in labelled.labels:
                writer.writerow(
                    (frame_file_name(label.frame), VISIBILITY[label.state], *_pixels(label, video))
                )
    with (out_dir / CLIPS_CSV).open("w", newline="", encoding="utf-8") as file:
        writer = csv.writer(file, lineterminator="\n")
        writer.writerow(
            ("clip", "video_sha256", "video_path", "start_frame", "end_frame", "width", "height")
        )
        writer.writerows(rows)
    return tuple(str(row[0]) for row in rows)


def _pixels(label: BallLabel, video: ExportVideo) -> tuple[str, str]:
    if label.point is None:
        return "0", "0"
    return (
        f"{label.point.x * video.width - 0.5:.2f}",
        f"{label.point.y * video.height - 0.5:.2f}",
    )
