"""Ball labels: frame-by-frame positions and independently reviewed contact and bounce ranges.

The operator's labels live in their own SQLite file beside the Rally Log
(`ball_labels.sqlite`). They are keyed
by the converted video's sha256 and the absolute video frame, so a ball `METHOD_VERSION` bump
never touches them.

A Label Clip is a range of consecutive frames the operator labels. It is finished once every
frame in it has a label, and only finished clips are exported: the ball model trains on runs of
consecutive frames. The operator places Keyframes by hand; Label ball fills the frames between
them (`interpolated`). At most one video is the test video, whose clips are the test set and are
labelled without model proposals. Every other clip's split is computed from its id.
"""

from __future__ import annotations

import csv
import hashlib
import math
import sqlite3
from collections.abc import Callable, Generator, Iterable, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, replace
from enum import StrEnum
from itertools import pairwise
from pathlib import Path

from pydantic import TypeAdapter

from pb_tokei.database_paths import (
    database_creation_path,
    existing_database_path,
    open_or_create_database_path,
    rally_log_workspace,
)
from pb_tokei.rally_log import CameraView, Certainty, CourtPoint, PlayerId

BALL_LABELS_FILE_NAME = "ball_labels.sqlite"

SCHEMA_VERSION = 4
"""Bump when the tables change, and add a step to `_MIGRATIONS` for the previous version."""

V1_PROPOSAL_MODEL = "wasb-sbdt/tennis"
"""The ball model every schema v1 label was made against. A literal, not the current default
model: it records what v1 used and must not follow a later default."""


def default_ball_labels_path(db_path: Path) -> Path:
    """Find the Ball Labels database for a Rally Log's workspace."""
    requested = db_path.parent / BALL_LABELS_FILE_NAME
    adjacent = existing_database_path(requested)
    if adjacent.is_file():
        return adjacent
    legacy = rally_log_workspace(db_path) / BALL_LABELS_FILE_NAME
    if legacy.is_file():
        return legacy
    return database_creation_path(requested)


class LabelState(StrEnum):
    """`visible` has a point; `occluded` (in play but hidden) may have an estimated point;
    `absent` (no ball in the frame) has none."""

    VISIBLE = "visible"
    OCCLUDED = "occluded"
    ABSENT = "absent"


class LabelSource(StrEnum):
    """How a label was made. A Keyframe (placed by hand) is `confirmed` when it is the model's
    proposal unchanged: visible at the proposed point, or absent where the model found nothing.
    Any other Keyframe is `changed`. `interpolated` labels are filled in between Keyframes, and
    `bulk_accepted` labels take the model's proposal unchanged after a watch pass."""

    CONFIRMED = "confirmed"
    CHANGED = "changed"
    INTERPOLATED = "interpolated"
    BULK_ACCEPTED = "bulk_accepted"


KEYFRAME_SOURCES = frozenset({LabelSource.CONFIRMED, LabelSource.CHANGED})


class BallMark(StrEnum):
    """A contact or bounce. On a Keyframe, either mark stops fill-in."""

    CONTACT = "contact"
    BOUNCE = "bounce"


@dataclass(frozen=True)
class EventLabel:
    kind: BallMark
    frame: int | None
    certainty: Certainty
    hitter_id: PlayerId | None = None
    landing: CourtPoint | None = None
    landing_certainty: Certainty = Certainty.UNKNOWN

    def __post_init__(self) -> None:
        if (self.frame is None) != (self.certainty is Certainty.UNKNOWN):
            raise ValueError("Only Unknown event times have no frame")
        if (self.landing is None) != (self.landing_certainty is Certainty.UNKNOWN):
            raise ValueError("Only Unknown landings have no point")
        if self.kind is BallMark.BOUNCE and self.hitter_id is not None:
            raise ValueError("Only a contact can have a hitter")
        if self.landing is not None:
            if self.kind is not BallMark.BOUNCE:
                raise ValueError("Only a bounce can have a landing")
            if not math.isfinite(self.landing.x) or not math.isfinite(self.landing.y):
                raise ValueError("Landing coordinates must be finite")


@dataclass(frozen=True)
class EventRange:
    start_frame: int
    end_frame: int
    camera_view: CameraView
    reviewed: bool
    events: tuple[EventLabel, ...] = ()

    def __post_init__(self) -> None:
        if not 0 <= self.start_frame <= self.end_frame:
            raise ValueError("Event range must start at or before its end")
        seen: set[tuple[BallMark, int]] = set()
        for event in self.events:
            if event.frame is None:
                continue
            if not self.start_frame <= event.frame <= self.end_frame:
                raise ValueError(f"Frame {event.frame} is outside the event range")
            key = event.kind, event.frame
            if key in seen:
                raise ValueError(f"Duplicate {event.kind} at frame {event.frame}")
            seen.add(key)


def non_overlapping_ranges(ranges: Iterable[EventRange]) -> tuple[EventRange, ...]:
    ordered = tuple(sorted(ranges, key=lambda r: r.start_frame))
    if any(left.end_frame >= right.start_frame for left, right in pairwise(ordered)):
        raise ValueError("Event ranges must not overlap")
    return ordered


class EventRangeConflict(ValueError):
    """The video has changed since the editor loaded it."""


class HardCase(StrEnum):
    """A hard case a Label Clip holds, tagged by the operator."""

    FAST = "fast"
    LOB_TOP = "lob_top"
    IN_FRONT_OF_PLAYER = "in_front_of_player"
    SERVE = "serve"
    NET_DINK = "net_dink"


class Split(StrEnum):
    """Which part of the data a Label Clip is: computed by `split_of`, never stored."""

    TRAIN = "train"
    VAL = "val"
    TEST = "test"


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
    """One frame's label and how it was made.

    `proposal_model` is the ball model whose output the label was made against, None when no
    model was consulted (the test video). `proposal` is that model's detection on the frame at
    labelling time, None where it found nothing. `mark` is a ball event on a Keyframe.
    """

    frame: int
    state: LabelState
    point: ImagePoint | None
    source: LabelSource
    proposal: Proposal | None
    proposal_model: str | None
    mark: BallMark | None = None

    def __post_init__(self) -> None:
        if self.frame < 0:
            raise ValueError(f"Frame must not be negative, not {self.frame}")
        if self.state is LabelState.VISIBLE and self.point is None:
            raise ValueError("A visible ball needs a point")
        if self.state is LabelState.ABSENT and self.point is not None:
            raise ValueError("An absent ball has no point")
        if self.proposal_model is None and self.proposal is not None:
            raise ValueError("A proposal needs the model that made it")
        if self.source is LabelSource.CONFIRMED and self.proposal_model is None:
            raise ValueError("A label can only confirm a model's proposal")
        if (
            self.source is LabelSource.BULK_ACCEPTED
            and keyframe_source(self.state, self.point, self.proposal, self.proposal_model)
            is not LabelSource.CONFIRMED
        ):
            raise ValueError(f"Frame {self.frame}: a bulk-accepted label must match the proposal")
        if self.mark is not None and not self.is_keyframe:
            raise ValueError("Only a Keyframe can carry a contact or bounce mark")
        if self.mark is not None and self.state is LabelState.ABSENT:
            raise ValueError("An absent ball can't carry a contact or bounce mark")
        if self.source is LabelSource.INTERPOLATED and self.point is None:
            raise ValueError("A filled-in label is visible or occluded, with a point")

    @property
    def is_keyframe(self) -> bool:
        """Whether the operator placed this label by hand."""
        return self.source in KEYFRAME_SOURCES


def keyframe_source(
    state: LabelState,
    point: ImagePoint | None,
    proposal: Proposal | None,
    proposal_model: str | None,
) -> LabelSource:
    """A Keyframe's source: `confirmed` iff a model was consulted and the label is its proposal
    unchanged (visible at the proposed point, or absent where it found nothing), else `changed`.
    A Keyframe on the test video is always `changed`."""
    if proposal_model is None:
        return LabelSource.CHANGED
    if proposal is None:
        confirmed = state is LabelState.ABSENT
    else:
        confirmed = state is LabelState.VISIBLE and point == proposal.point
    return LabelSource.CONFIRMED if confirmed else LabelSource.CHANGED


@dataclass(frozen=True)
class LabelClip:
    """Consecutive frames to label, from `start_frame` to `end_frame` inclusive."""

    start_frame: int
    end_frame: int
    camera_view: CameraView = CameraView.MAIN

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
    """A Label Clip with its labels in frame order and its hard-case tags."""

    clip: LabelClip
    labels: tuple[BallLabel, ...]
    tags: frozenset[HardCase] = frozenset()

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


class ClipNotFoundError(LookupError):
    """No Label Clip starts at the frame."""

    def __init__(self, start_frame: int) -> None:
        super().__init__(f"No Label Clip starts at frame {start_frame}")


class TestVideoTakenError(ValueError):
    """Another video is already the test video."""

    __test__ = False  # Not a pytest test class.

    def __init__(self, video_sha256: str) -> None:
        super().__init__(f"Video {video_sha256[:12]} is already the test video")
        self.video_sha256 = video_sha256


class TestVideoHasProposalsError(ValueError):
    """The video has labels made against model proposals, so it can't be the test video."""

    __test__ = False  # Not a pytest test class.

    def __init__(self) -> None:
        super().__init__(
            "This video has labels made against the ball model's proposals, so it can't be the "
            "test video: delete its Label Clips first"
        )


class NewerBallLabelsError(RuntimeError):
    """The file was written by a newer pb-tokei."""


VAL_FRACTION = 0.1
"""The share of Label Clips off the test video that are validation data."""


def split_of(video_sha256: str, clip: LabelClip, test_video: str | None) -> Split:
    """`test` on the test video. Elsewhere `val` when a hash of the clip's id falls in the lowest
    `VAL_FRACTION`, else `train`: computed, never stored, so it can't drift."""
    if video_sha256 == test_video:
        return Split.TEST
    digest = hashlib.sha256(clip_id(video_sha256, clip).encode()).digest()
    return Split.VAL if int.from_bytes(digest[:8], "big") < VAL_FRACTION * 2**64 else Split.TRAIN


_SHA256 = "length(video_sha256) = 64 AND video_sha256 NOT GLOB '*[^0-9a-f]*'"
_UNIT = "BETWEEN 0 AND 1"

_KEYFRAME = "('confirmed', 'changed')"

_LABEL_COLUMNS = (
    "frame, state, x, y, source, proposal_x, proposal_y, proposal_confidence, proposal_model, mark"
)


def _labels_table(name: str) -> str:
    return f"""
    CREATE TABLE {name} (
        video_sha256 TEXT NOT NULL CHECK ({_SHA256}),
        frame INTEGER NOT NULL CHECK (frame >= 0),
        state TEXT NOT NULL CHECK (state IN ('visible', 'occluded', 'absent')),
        x REAL CHECK (x {_UNIT}),
        y REAL CHECK (y {_UNIT}),
        source TEXT NOT NULL
            CHECK (source IN ('confirmed', 'changed', 'interpolated', 'bulk_accepted')),
        proposal_x REAL CHECK (proposal_x {_UNIT}),
        proposal_y REAL CHECK (proposal_y {_UNIT}),
        proposal_confidence REAL CHECK (proposal_confidence {_UNIT}),
        proposal_model TEXT,
        mark TEXT CHECK (mark IN ('contact', 'bounce')),
        PRIMARY KEY (video_sha256, frame),
        CHECK ((x IS NULL) = (y IS NULL)),
        CHECK (state <> 'visible' OR x IS NOT NULL),
        CHECK (state <> 'absent' OR x IS NULL),
        CHECK ((proposal_x IS NULL) = (proposal_y IS NULL)),
        CHECK ((proposal_x IS NULL) = (proposal_confidence IS NULL)),
        CHECK (proposal_model IS NOT NULL OR proposal_x IS NULL),
        CHECK (source <> 'confirmed' OR proposal_model IS NOT NULL),
        CHECK (mark IS NULL OR (source IN {_KEYFRAME} AND state <> 'absent')),
        CHECK (source <> 'interpolated' OR x IS NOT NULL)
    ) STRICT
    """


_TAGS = ", ".join(f"'{tag.value}'" for tag in HardCase)
_CAMERA_VIEWS = ", ".join(f"'{view.value}'" for view in CameraView)


def _clips_table(name: str) -> str:
    return f"""
    CREATE TABLE {name} (
        video_sha256 TEXT NOT NULL CHECK ({_SHA256}),
        start_frame INTEGER NOT NULL CHECK (start_frame >= 0),
        end_frame INTEGER NOT NULL,
        camera_view TEXT NOT NULL CHECK (camera_view IN ({_CAMERA_VIEWS})),
        PRIMARY KEY (video_sha256, start_frame),
        CHECK (end_frame >= start_frame)
    ) STRICT
    """


_CLIP_TAGS = f"""
    CREATE TABLE clip_tags (
        video_sha256 TEXT NOT NULL CHECK ({_SHA256}),
        start_frame INTEGER NOT NULL,
        tag TEXT NOT NULL CHECK (tag IN ({_TAGS})),
        PRIMARY KEY (video_sha256, start_frame, tag)
    ) STRICT
    """

_TEST_VIDEO = f"""
    CREATE TABLE test_video (
        id INTEGER PRIMARY KEY CHECK (id = 0),
        video_sha256 TEXT NOT NULL CHECK ({_SHA256})
    ) STRICT
    """

_EVENTS = TypeAdapter(tuple[EventLabel, ...])
_EVENT_RANGES = f"""
    CREATE TABLE event_ranges (
        video_sha256 TEXT NOT NULL CHECK ({_SHA256}),
        start_frame INTEGER NOT NULL CHECK (start_frame >= 0),
        end_frame INTEGER NOT NULL CHECK (end_frame >= start_frame),
        camera_view TEXT NOT NULL CHECK (camera_view IN ({_CAMERA_VIEWS})),
        reviewed INTEGER NOT NULL CHECK (reviewed IN (0, 1)),
        events TEXT NOT NULL,
        PRIMARY KEY (video_sha256, start_frame)
    ) STRICT
    """

_SCHEMA = (
    _clips_table("clips"),
    _labels_table("labels"),
    _CLIP_TAGS,
    _TEST_VIDEO,
    _EVENT_RANGES,
)
"""The current schema, for a new file."""


def _migrate_v1_to_v2(db: sqlite3.Connection) -> None:
    """Adds each label's proposal model and mark, the two new sources, clip tags and the test
    video. SQLite can't change a CHECK, so the labels table is rebuilt. Every v1 label was made
    against `V1_PROPOSAL_MODEL` and keeps its source."""
    db.execute(_labels_table("labels_v2"))
    db.execute(
        """
        INSERT INTO labels_v2 (
            video_sha256, frame, state, x, y, source,
            proposal_x, proposal_y, proposal_confidence, proposal_model, mark
        )
        SELECT video_sha256, frame, state, x, y, source,
            proposal_x, proposal_y, proposal_confidence, ?, NULL
        FROM labels
        """,
        [V1_PROPOSAL_MODEL],
    )
    db.execute("DROP TABLE labels")
    db.execute("ALTER TABLE labels_v2 RENAME TO labels")
    db.execute(_CLIP_TAGS)
    db.execute(_TEST_VIDEO)


def _migrate_v2_to_v3(db: sqlite3.Connection) -> None:
    db.execute(_clips_table("clips_v3"))
    db.execute(
        """
        INSERT INTO clips_v3 (video_sha256, start_frame, end_frame, camera_view)
        SELECT video_sha256, start_frame, end_frame, ?
        FROM clips
        """,
        [CameraView.MAIN.value],
    )
    db.execute("DROP TABLE clips")
    db.execute("ALTER TABLE clips_v3 RENAME TO clips")


def _migrate_v3_to_v4(db: sqlite3.Connection) -> None:
    db.execute(_EVENT_RANGES)


_MIGRATIONS: Mapping[int, Callable[[sqlite3.Connection], None]] = {
    1: _migrate_v1_to_v2,
    2: _migrate_v2_to_v3,
    3: _migrate_v3_to_v4,
}
"""The step that takes a file from each older schema version to the next."""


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
        if str(path) != ":memory:":
            path = open_or_create_database_path(path)
        db = sqlite3.connect(path, timeout=10.0, autocommit=True)
        try:
            db.execute("PRAGMA journal_mode = WAL")
            with _transaction(db):
                db.execute(
                    "CREATE TABLE IF NOT EXISTS meta "
                    "(key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT"
                )
                row = db.execute("SELECT value FROM meta WHERE key = 'schema_version'").fetchone()
                if row is None:
                    for statement in _SCHEMA:
                        db.execute(statement)
                    db.execute(
                        "INSERT INTO meta (key, value) VALUES ('schema_version', ?)",
                        [SCHEMA_VERSION],
                    )
                else:
                    version = row[0]
                    if version > SCHEMA_VERSION:
                        raise NewerBallLabelsError(
                            f"{path} was written by a newer pb-tokei (schema {version}); update"
                        )
                    for step in range(version, SCHEMA_VERSION):
                        _MIGRATIONS[step](db)
                    db.execute(
                        "UPDATE meta SET value = ? WHERE key = 'schema_version'", [SCHEMA_VERSION]
                    )
            yield cls(db)
        finally:
            db.close()

    def videos(self) -> tuple[str, ...]:
        """Every video with a Label Clip, by sha256."""
        rows = self._db.execute("SELECT DISTINCT video_sha256 FROM clips ORDER BY 1").fetchall()
        return tuple(sha256 for (sha256,) in rows)

    def event_ranges(self, video_sha256: str) -> tuple[EventRange, ...]:
        rows = self._db.execute(
            "SELECT start_frame, end_frame, camera_view, reviewed, events FROM event_ranges "
            "WHERE video_sha256 = ? ORDER BY start_frame",
            [video_sha256],
        )
        return tuple(
            EventRange(start, end, CameraView(view), bool(reviewed), _EVENTS.validate_json(events))
            for start, end, view, reviewed, events in rows
        )

    def replace_event_ranges(
        self, video_sha256: str, before: Sequence[EventRange], after: Sequence[EventRange]
    ) -> tuple[EventRange, ...]:
        """Compare and swap one video's ranges. Only an unchanged range can be confirmed."""
        ordered = non_overlapping_ranges(after)
        with _transaction(self._db):
            current = self.event_ranges(video_sha256)
            if current == ordered:
                return current
            if current != tuple(before):
                raise EventRangeConflict("Event ranges have changed. Reload before editing.")
            confirmable = {replace(r, reviewed=True) for r in current}
            for r in ordered:
                if r.reviewed and r not in confirmable:
                    raise ValueError("Save new or changed ranges as drafts before reviewing")
            self._db.execute("DELETE FROM event_ranges WHERE video_sha256 = ?", [video_sha256])
            self._db.executemany(
                "INSERT INTO event_ranges "
                "(video_sha256, start_frame, end_frame, camera_view, reviewed, events) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                [
                    (
                        video_sha256,
                        r.start_frame,
                        r.end_frame,
                        r.camera_view,
                        r.reviewed,
                        _EVENTS.dump_json(r.events).decode(),
                    )
                    for r in ordered
                ],
            )
        return ordered

    def clips(self, video_sha256: str) -> tuple[LabelledClip, ...]:
        """A video's Label Clips in frame order, each with its labels and tags."""
        clips = [
            LabelClip(start, end, CameraView(view))
            for start, end, view in self._db.execute(
                "SELECT start_frame, end_frame, camera_view FROM clips WHERE video_sha256 = ? "
                "ORDER BY start_frame",
                [video_sha256],
            )
        ]
        labels = [
            _label_from_row(row)
            for row in self._db.execute(
                f"SELECT {_LABEL_COLUMNS} FROM labels WHERE video_sha256 = ? ORDER BY frame",
                [video_sha256],
            )
        ]
        tags: dict[int, set[HardCase]] = {}
        for start, tag in self._db.execute(
            "SELECT start_frame, tag FROM clip_tags WHERE video_sha256 = ?", [video_sha256]
        ):
            tags.setdefault(start, set()).add(HardCase(tag))
        return tuple(
            LabelledClip(
                clip,
                tuple(label for label in labels if clip.contains(label.frame)),
                frozenset(tags.get(clip.start_frame, ())),
            )
            for clip in clips
        )

    def clip(self, video_sha256: str, start_frame: int) -> LabelledClip | None:
        """The Label Clip starting at `start_frame` with its labels and tags, if there is one."""
        row = self._db.execute(
            "SELECT end_frame, camera_view FROM clips WHERE video_sha256 = ? AND start_frame = ?",
            [video_sha256, start_frame],
        ).fetchone()
        if row is None:
            return None
        end_frame, view = row
        labels = self._db.execute(
            f"SELECT {_LABEL_COLUMNS} FROM labels "
            "WHERE video_sha256 = ? AND frame BETWEEN ? AND ? ORDER BY frame",
            [video_sha256, start_frame, end_frame],
        )
        tags = self._db.execute(
            "SELECT tag FROM clip_tags WHERE video_sha256 = ? AND start_frame = ?",
            [video_sha256, start_frame],
        )
        return LabelledClip(
            LabelClip(start_frame, end_frame, CameraView(view)),
            tuple(_label_from_row(label) for label in labels),
            frozenset(HardCase(tag) for (tag,) in tags),
        )

    def test_video(self) -> str | None:
        """The test video's sha256, if one is flagged."""
        row = self._db.execute("SELECT video_sha256 FROM test_video").fetchone()
        return None if row is None else row[0]

    def is_test_video(self, video_sha256: str) -> bool:
        """Whether `video_sha256` is the test video, whose labels consult no ball model."""
        return self.test_video() == video_sha256

    def set_test_video(self, video_sha256: str, on: bool) -> None:
        """Flags or unflags `video_sha256` as the test video. Raises `TestVideoTakenError` when
        another video is flagged and `TestVideoHasProposalsError` when this one has a label made
        against a model's proposal."""
        with _transaction(self._db):
            current = self.test_video()
            if not on:
                if current == video_sha256:
                    self._db.execute("DELETE FROM test_video")
                return
            if current == video_sha256:
                return
            if current is not None:
                raise TestVideoTakenError(current)
            consulted = self._db.execute(
                "SELECT 1 FROM labels WHERE video_sha256 = ? AND proposal_model IS NOT NULL "
                "LIMIT 1",
                [video_sha256],
            ).fetchone()
            if consulted is not None:
                raise TestVideoHasProposalsError()
            self._db.execute(
                "INSERT INTO test_video (id, video_sha256) VALUES (0, ?)", [video_sha256]
            )

    def set_clip_tags(self, video_sha256: str, start_frame: int, tags: Iterable[HardCase]) -> None:
        """Replaces the hard-case tags of the Label Clip starting at `start_frame`. Raises
        `ClipNotFoundError` if no clip starts there."""
        with _transaction(self._db):
            clip = self._db.execute(
                "SELECT 1 FROM clips WHERE video_sha256 = ? AND start_frame = ?",
                [video_sha256, start_frame],
            ).fetchone()
            if clip is None:
                raise ClipNotFoundError(start_frame)
            self._db.execute(
                "DELETE FROM clip_tags WHERE video_sha256 = ? AND start_frame = ?",
                [video_sha256, start_frame],
            )
            self._db.executemany(
                "INSERT INTO clip_tags (video_sha256, start_frame, tag) VALUES (?, ?, ?)",
                [(video_sha256, start_frame, tag.value) for tag in sorted(set(tags))],
            )

    def add_clip(self, video_sha256: str, clip: LabelClip) -> None:
        """Adds a Label Clip. Raises `ClipOverlapError` if it overlaps another one."""
        with _transaction(self._db):
            for start, end, view in self._db.execute(
                "SELECT start_frame, end_frame, camera_view FROM clips "
                "WHERE video_sha256 = ? AND start_frame <= ? AND end_frame >= ?",
                [video_sha256, clip.end_frame, clip.start_frame],
            ).fetchall():
                existing = LabelClip(start, end, CameraView(view))
                if existing == clip:
                    return
                raise ClipOverlapError(clip, existing)
            self._db.execute(
                "INSERT INTO clips (video_sha256, start_frame, end_frame, camera_view) "
                "VALUES (?, ?, ?, ?)",
                [video_sha256, clip.start_frame, clip.end_frame, clip.camera_view.value],
            )

    def resize_clip(self, video_sha256: str, start_frame: int, clip: LabelClip) -> None:
        """Moves the edges of the Label Clip starting at `start_frame` to `clip`'s, deleting its
        labels outside `clip` and keeping its tags. Raises `ClipNotFoundError` if no clip starts
        there (unless `clip` is already in the file) and `ClipOverlapError` if `clip` overlaps
        another one."""
        with _transaction(self._db):
            row = self._db.execute(
                "SELECT end_frame, camera_view FROM clips "
                "WHERE video_sha256 = ? AND start_frame = ?",
                [video_sha256, start_frame],
            ).fetchone()
            if row is None:
                done = self._db.execute(
                    "SELECT 1 FROM clips WHERE video_sha256 = ? AND start_frame = ? "
                    "AND end_frame = ? AND camera_view = ?",
                    [video_sha256, clip.start_frame, clip.end_frame, clip.camera_view.value],
                ).fetchone()
                if done is not None:
                    return
                raise ClipNotFoundError(start_frame)
            old = LabelClip(start_frame, row[0], CameraView(row[1]))
            for start, end, view in self._db.execute(
                "SELECT start_frame, end_frame, camera_view FROM clips "
                "WHERE video_sha256 = ? AND start_frame <> ? AND start_frame <= ? "
                "AND end_frame >= ?",
                [video_sha256, start_frame, clip.end_frame, clip.start_frame],
            ).fetchall():
                raise ClipOverlapError(clip, LabelClip(start, end, CameraView(view)))
            self._db.execute(
                "DELETE FROM labels WHERE video_sha256 = ? AND frame BETWEEN ? AND ? "
                "AND frame NOT BETWEEN ? AND ?",
                [video_sha256, old.start_frame, old.end_frame, clip.start_frame, clip.end_frame],
            )
            self._db.execute(
                "UPDATE clips SET start_frame = ?, end_frame = ?, camera_view = ? "
                "WHERE video_sha256 = ? AND start_frame = ?",
                [
                    clip.start_frame,
                    clip.end_frame,
                    clip.camera_view.value,
                    video_sha256,
                    start_frame,
                ],
            )
            self._db.execute(
                "UPDATE clip_tags SET start_frame = ? WHERE video_sha256 = ? AND start_frame = ?",
                [clip.start_frame, video_sha256, start_frame],
            )

    def delete_clip(self, video_sha256: str, start_frame: int) -> None:
        """Deletes the Label Clip starting at `start_frame`, its labels and its tags, if there
        is one."""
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
                self._db.execute(
                    "DELETE FROM clip_tags WHERE video_sha256 = ? AND start_frame = ?",
                    [video_sha256, start_frame],
                )

    def put_labels(self, video_sha256: str, changes: Mapping[int, BallLabel | None]) -> None:
        """Sets or (with None) clears each frame's label, all or none. Raises
        `LabelOutsideClipError` for a label on a frame outside every Label Clip, and
        `ValueError` for a label on the test video made against a model's proposal."""
        with _transaction(self._db):
            test_video = self.is_test_video(video_sha256)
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
                if test_video and label.proposal_model is not None:
                    raise ValueError(f"Frame {frame} is on the test video: it records no proposal")
                point, proposal = label.point, label.proposal
                self._db.execute(
                    """
                    INSERT OR REPLACE INTO labels (
                        video_sha256, frame, state, x, y, source,
                        proposal_x, proposal_y, proposal_confidence, proposal_model, mark
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
                        label.proposal_model,
                        None if label.mark is None else label.mark.value,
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
    row: tuple[
        int,
        str,
        float | None,
        float | None,
        str,
        float | None,
        float | None,
        float | None,
        str | None,
        str | None,
    ],
) -> BallLabel:
    frame, state, x, y, source, px, py, confidence, model, mark = row
    return BallLabel(
        frame,
        LabelState(state),
        None if x is None or y is None else ImagePoint(x, y),
        LabelSource(source),
        None
        if px is None or py is None or confidence is None
        else Proposal(ImagePoint(px, py), confidence),
        model,
        None if mark is None else BallMark(mark),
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
class ExportClip:
    """A finished Label Clip to export, with its video and split."""

    video_sha256: str
    video: ExportVideo
    labelled: LabelledClip
    split: Split


@dataclass(frozen=True)
class ExportPlan:
    """Which finished Label Clips to export, and what was skipped and why. Skipped counts are
    finished clips per video sha256."""

    clips: tuple[ExportClip, ...]
    unfinished: int
    gold_set: Mapping[str, int]
    no_video: Mapping[str, int]


def plan_export(
    clips_by_video: Mapping[str, Sequence[LabelledClip]],
    gold_set_videos: frozenset[str],
    video_for: Callable[[str], ExportVideo | None],
    test_video: str | None,
) -> ExportPlan:
    """Selects the finished Label Clips with their splits (`test` on `test_video`), skipping
    every video a Gold Set Match uses and every video no Match has as readable converted
    footage."""
    selected: list[ExportClip] = []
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
        selected.extend(
            ExportClip(sha256, video, clip, split_of(sha256, clip.clip, test_video))
            for clip in finished
        )
    return ExportPlan(tuple(selected), unfinished, gold_set, no_video)


def clip_id(video_sha256: str, clip: LabelClip) -> str:
    return f"{video_sha256[:12]}_{clip.start_frame}_{clip.end_frame}"


def frame_file_name(frame: int) -> str:
    """How `Label.csv` names a frame: its absolute frame number, as an image file name."""
    return f"{frame:07d}.jpg"


def export_clips(out_dir: Path, clips: Iterable[ExportClip]) -> tuple[str, ...]:
    """Writes finished Label Clips in TrackNet's CSV layout and returns their ids.

    `<out_dir>/clips.csv` lists each clip: `clip,video_sha256,video_path,start_frame,end_frame,
    width,height,split,tags,camera_view`. `split` is `train`, `val` or `test`; `tags` are the
    clip's hard-case tags, sorted and joined by `;` (empty for none); `camera_view` is the Play
    Segment's Camera View (`main` or `sideline`). `<out_dir>/<clip>/Label.csv` has one row per
    frame: `file name,visibility,x-coordinate,y-coordinate,source,mark`, TrackNet's four columns
    first. The file name references the absolute video frame (frame 12345 is `0012345.jpg`):
    frames are not extracted. Visibility is 1 visible, 3 occluded and 0 absent. Coordinates are
    pixels of the original frame with the top-left pixel's centre at (0, 0), as OpenCV has it,
    and are `0,0` when there is no point. `source` is how the label was made and `mark` is
    `contact`, `bounce` or empty. Unfinished clips are skipped.

    Refuses an `out_dir` that isn't empty: a clip folder left by an earlier export would
    otherwise sit beside the new `clips.csv`, and a loader globbing `*/Label.csv` would read it.
    """
    if out_dir.exists() and any(out_dir.iterdir()):
        raise FileExistsError(f"Export into an empty or new directory, not {out_dir}")
    out_dir.mkdir(parents=True, exist_ok=True)
    rows: list[Sequence[object]] = []
    for item in clips:
        video_sha256, video, labelled = item.video_sha256, item.video, item.labelled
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
                item.split.value,
                ";".join(sorted(tag.value for tag in labelled.tags)),
                clip.camera_view.value,
            )
        )
        (out_dir / name).mkdir(exist_ok=True)
        with (out_dir / name / LABEL_CSV).open("w", newline="", encoding="utf-8") as file:
            writer = csv.writer(file, lineterminator="\n")
            writer.writerow(
                ("file name", "visibility", "x-coordinate", "y-coordinate", "source", "mark")
            )
            for label in labelled.labels:
                writer.writerow(
                    (
                        frame_file_name(label.frame),
                        VISIBILITY[label.state],
                        *_pixels(label, video),
                        label.source.value,
                        "" if label.mark is None else label.mark.value,
                    )
                )
    with (out_dir / CLIPS_CSV).open("w", newline="", encoding="utf-8") as file:
        writer = csv.writer(file, lineterminator="\n")
        writer.writerow(
            (
                "clip",
                "video_sha256",
                "video_path",
                "start_frame",
                "end_frame",
                "width",
                "height",
                "split",
                "tags",
                "camera_view",
            )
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
