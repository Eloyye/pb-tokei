"""Ball labels: the label file, the annotation app's labelling API, and the export command."""

from __future__ import annotations

import shutil
import sqlite3
from pathlib import Path
from typing import Any

import duckdb
import pytest
from fastapi.testclient import TestClient
from test_player_tracking import _make_roster, _setup_api_match, _write_dummy_video

from pb_tokei import main, repeated_frames
from pb_tokei.annotate.app import create_app
from pb_tokei.annotate.ball_labels import BallLabelService, BallLabelTarget, LabelSegment
from pb_tokei.ball_labels import (
    BALL_LABELS_FILE_NAME,
    SCHEMA_VERSION,
    VAL_FRACTION,
    BallLabel,
    BallLabelStore,
    BallMark,
    ClipNotFoundError,
    ClipOverlapError,
    ExportClip,
    ExportVideo,
    HardCase,
    ImagePoint,
    LabelClip,
    LabelledClip,
    LabelOutsideClipError,
    LabelSource,
    LabelState,
    NewerBallLabelsError,
    Proposal,
    Split,
    TestVideoHasProposalsError,
    TestVideoTakenError,
    clip_id,
    default_ball_labels_path,
    export_clips,
    keyframe_source,
    plan_export,
    split_of,
)
from pb_tokei.ball_tracking import BallTrackingCache, default_ball_cache_dir
from pb_tokei.camera_motion import DEFAULT_CACHE_DIR_NAME
from pb_tokei.convert import video_sha256
from pb_tokei.player_vision import DeviceKind
from pb_tokei.rally_log import (
    CameraView,
    Match,
    MatchId,
    PlaySegment,
    RallyLog,
    SourceVideo,
)
from pb_tokei.repeated_frames import RepeatedFramesCache
from pb_tokei.vision_tasks.ball import (
    DEFAULT_BALL_MODEL_ID,
    METHOD_VERSION,
    TENNIS_MODEL_ID,
    BallPoint,
    SegmentBall,
    encode_payload,
)

SHA = "a" * 64
OTHER_SHA = "b" * 64
POINT = ImagePoint(0.5, 0.25)
PROPOSAL = Proposal(POINT, 0.75)
MODEL = "wasb-sbdt/tennis"


def _keyframe(
    frame: int,
    state: LabelState,
    point: ImagePoint | None,
    proposal: Proposal | None,
    model: str | None = MODEL,
    mark: BallMark | None = None,
) -> BallLabel:
    """A label placed by hand, with the source the server would give it."""
    source = keyframe_source(state, point, proposal, model)
    return BallLabel(frame, state, point, source, proposal, model, mark)


def _filled(frame: int, point: ImagePoint, model: str | None = MODEL) -> BallLabel:
    return BallLabel(frame, LabelState.VISIBLE, point, LabelSource.INTERPOLATED, None, model)


def _labels() -> dict[int, BallLabel | None]:
    return {
        10: _keyframe(10, LabelState.VISIBLE, POINT, PROPOSAL, mark=BallMark.CONTACT),
        11: _keyframe(11, LabelState.VISIBLE, ImagePoint(0.4, 0.3), PROPOSAL),
        12: _keyframe(12, LabelState.OCCLUDED, None, None),
        13: _keyframe(13, LabelState.ABSENT, None, None),
    }


# --- The label file ----------------------------------------------------------------------------


def test_labels_round_trip_and_survive_reopening_the_file(tmp_path: Path) -> None:
    path = tmp_path / BALL_LABELS_FILE_NAME
    labels = _labels()
    with BallLabelStore.open(path) as store:
        store.add_clip(SHA, LabelClip(10, 13))
        store.put_labels(SHA, labels)
        # Writing the same thing again changes nothing.
        store.add_clip(SHA, LabelClip(10, 13))
        store.put_labels(SHA, labels)

    with BallLabelStore.open(path) as store:
        [clip] = store.clips(SHA)
        assert store.videos() == (SHA,)
        assert store.clips(OTHER_SHA) == ()

    assert clip == LabelledClip(LabelClip(10, 13), tuple(v for v in labels.values() if v))
    assert clip.finished
    assert [label.source for label in clip.labels] == [
        LabelSource.CONFIRMED,
        LabelSource.CHANGED,
        LabelSource.CHANGED,
        LabelSource.CONFIRMED,
    ]


def test_a_clip_is_finished_only_when_every_frame_has_a_label(tmp_path: Path) -> None:
    with BallLabelStore.open(tmp_path / BALL_LABELS_FILE_NAME) as store:
        store.add_clip(SHA, LabelClip(10, 13))
        store.put_labels(SHA, _labels())
        store.put_labels(SHA, {12: None})
        [clip] = store.clips(SHA)

    assert not clip.finished
    assert [label.frame for label in clip.labels] == [10, 11, 13]


def test_overlapping_clips_and_labels_outside_every_clip_are_refused(tmp_path: Path) -> None:
    with BallLabelStore.open(tmp_path / BALL_LABELS_FILE_NAME) as store:
        store.add_clip(SHA, LabelClip(10, 13))
        with pytest.raises(ClipOverlapError):
            store.add_clip(SHA, LabelClip(13, 20))
        with pytest.raises(ClipOverlapError):
            store.add_clip(SHA, LabelClip(0, 30))
        store.add_clip(SHA, LabelClip(14, 20))
        store.add_clip(OTHER_SHA, LabelClip(10, 13))

        outside = _keyframe(30, LabelState.ABSENT, None, None)
        with pytest.raises(LabelOutsideClipError):
            store.put_labels(SHA, {10: _labels()[10], 30: outside})
        # All or nothing: frame 10 wasn't written either.
        assert [c.labels for c in store.clips(SHA)] == [(), ()]


def test_deleting_a_clip_deletes_its_labels_only(tmp_path: Path) -> None:
    with BallLabelStore.open(tmp_path / BALL_LABELS_FILE_NAME) as store:
        store.add_clip(SHA, LabelClip(10, 13))
        store.add_clip(SHA, LabelClip(14, 14))
        store.put_labels(SHA, {**_labels(), 14: _keyframe(14, LabelState.ABSENT, None, None)})

        store.delete_clip(SHA, 10)
        store.delete_clip(SHA, 10)

        [clip] = store.clips(SHA)
        store.add_clip(SHA, LabelClip(10, 13))
        assert store.clips(SHA)[0].labels == ()
    assert clip.clip == LabelClip(14, 14)
    assert clip.finished


def test_resizing_a_clip_keeps_labels_inside_and_moves_its_tags(tmp_path: Path) -> None:
    with BallLabelStore.open(tmp_path / BALL_LABELS_FILE_NAME) as store:
        store.add_clip(SHA, LabelClip(10, 13))
        store.add_clip(OTHER_SHA, LabelClip(10, 13))
        store.put_labels(SHA, _labels())
        store.put_labels(OTHER_SHA, _labels())
        store.set_clip_tags(SHA, 10, [HardCase.SERVE])

        store.resize_clip(SHA, 10, LabelClip(10, 15))
        [grown] = store.clips(SHA)
        store.resize_clip(SHA, 10, LabelClip(11, 12))
        # Sending the same resize again changes nothing.
        store.resize_clip(SHA, 10, LabelClip(11, 12))
        [shrunk] = store.clips(SHA)
        store.resize_clip(SHA, 11, LabelClip(10, 13))
        [regrown] = store.clips(SHA)
        [other] = store.clips(OTHER_SHA)

    assert grown == LabelledClip(
        LabelClip(10, 15), tuple(v for v in _labels().values() if v), frozenset({HardCase.SERVE})
    )
    assert not grown.finished
    assert shrunk.clip == LabelClip(11, 12)
    assert [label.frame for label in shrunk.labels] == [11, 12]
    assert shrunk.tags == frozenset({HardCase.SERVE})
    assert shrunk.finished
    assert [label.frame for label in regrown.labels] == [11, 12]
    assert other.finished


def test_a_resize_to_a_disjoint_range_drops_every_old_label_and_keeps_the_tags(
    tmp_path: Path,
) -> None:
    with BallLabelStore.open(tmp_path / BALL_LABELS_FILE_NAME) as store:
        store.add_clip(SHA, LabelClip(10, 13))
        store.put_labels(SHA, _labels())
        store.set_clip_tags(SHA, 10, [HardCase.SERVE])

        store.resize_clip(SHA, 10, LabelClip(20, 22))
        [moved] = store.clips(SHA)
        store.add_clip(SHA, LabelClip(10, 13))
        [fresh, _] = store.clips(SHA)

    assert moved == LabelledClip(LabelClip(20, 22), (), frozenset({HardCase.SERVE}))
    assert not moved.finished
    assert fresh.tags == frozenset()
    assert fresh.labels == ()


def test_a_resize_onto_another_clip_or_of_a_missing_clip_is_refused(tmp_path: Path) -> None:
    with BallLabelStore.open(tmp_path / BALL_LABELS_FILE_NAME) as store:
        store.add_clip(SHA, LabelClip(10, 13))
        store.add_clip(SHA, LabelClip(20, 25))
        store.put_labels(SHA, _labels())
        with pytest.raises(ClipOverlapError):
            store.resize_clip(SHA, 10, LabelClip(12, 20))
        with pytest.raises(ClipNotFoundError):
            store.resize_clip(SHA, 11, LabelClip(11, 14))
        clips = store.clips(SHA)

    assert [c.clip for c in clips] == [LabelClip(10, 13), LabelClip(20, 25)]
    assert len(clips[0].labels) == 4


def test_illegal_labels_are_rejected_at_construction_and_by_the_file(tmp_path: Path) -> None:
    changed, confirmed = LabelSource.CHANGED, LabelSource.CONFIRMED
    visible, absent = LabelState.VISIBLE, LabelState.ABSENT
    with pytest.raises(ValueError, match="needs a point"):
        BallLabel(1, visible, None, changed, None, MODEL)
    with pytest.raises(ValueError, match="no point"):
        BallLabel(1, absent, POINT, changed, None, MODEL)
    with pytest.raises(ValueError, match="between 0 and 1"):
        ImagePoint(1.5, 0.5)
    with pytest.raises(ValueError):
        LabelClip(5, 4)
    with pytest.raises(ValueError, match="model that made it"):
        BallLabel(1, visible, POINT, changed, PROPOSAL, None)
    with pytest.raises(ValueError, match="confirm"):
        BallLabel(1, absent, None, confirmed, None, None)
    with pytest.raises(ValueError, match="Only a Keyframe"):
        BallLabel(1, visible, POINT, LabelSource.INTERPOLATED, None, MODEL, BallMark.BOUNCE)
    with pytest.raises(ValueError, match="absent ball can't"):
        BallLabel(1, absent, None, changed, None, MODEL, BallMark.CONTACT)
    with pytest.raises(ValueError, match="filled-in"):
        BallLabel(1, LabelState.OCCLUDED, None, LabelSource.INTERPOLATED, None, MODEL)

    path = tmp_path / BALL_LABELS_FILE_NAME
    with BallLabelStore.open(path):
        pass
    columns = "video_sha256, frame, state, x, y, source, proposal_x, proposal_y, "
    columns += "proposal_confidence, proposal_model, mark"
    for row in (
        ("visible", None, None, "changed", None, None, None, MODEL, None),
        ("visible", 0.5, 0.5, "changed", 0.5, 0.5, 0.5, None, None),
        ("absent", None, None, "confirmed", None, None, None, None, None),
        ("visible", 0.5, 0.5, "interpolated", None, None, None, MODEL, "contact"),
        ("absent", None, None, "changed", None, None, None, MODEL, "bounce"),
        ("occluded", None, None, "interpolated", None, None, None, MODEL, None),
        ("visible", 0.5, 0.5, "guessed", None, None, None, MODEL, None),
        ("visible", 0.5, 0.5, "changed", None, None, None, MODEL, "serve"),
    ):
        with sqlite3.connect(path) as db, pytest.raises(sqlite3.IntegrityError):
            db.execute(
                f"INSERT INTO labels ({columns}) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [SHA, *row],
            )


_V1_SCHEMA = (
    "CREATE TABLE meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT",
    """
    CREATE TABLE clips (
        video_sha256 TEXT NOT NULL,
        start_frame INTEGER NOT NULL CHECK (start_frame >= 0),
        end_frame INTEGER NOT NULL,
        PRIMARY KEY (video_sha256, start_frame)
    ) STRICT
    """,
    """
    CREATE TABLE labels (
        video_sha256 TEXT NOT NULL,
        frame INTEGER NOT NULL CHECK (frame >= 0),
        state TEXT NOT NULL CHECK (state IN ('visible', 'occluded', 'absent')),
        x REAL,
        y REAL,
        source TEXT NOT NULL CHECK (source IN ('confirmed', 'changed')),
        proposal_x REAL,
        proposal_y REAL,
        proposal_confidence REAL,
        PRIMARY KEY (video_sha256, frame)
    ) STRICT
    """,
    "INSERT INTO meta VALUES ('schema_version', 1)",
)


def test_a_v1_file_migrates_keeping_sources_model_and_main_view(
    tmp_path: Path,
) -> None:
    path = tmp_path / BALL_LABELS_FILE_NAME
    with sqlite3.connect(path) as db:
        for statement in _V1_SCHEMA:
            db.execute(statement)
        db.execute("INSERT INTO clips VALUES (?, 10, 13)", [SHA])
        db.executemany(
            "INSERT INTO labels VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [
                (SHA, 10, "visible", 0.5, 0.25, "confirmed", 0.5, 0.25, 0.75),
                (SHA, 11, "visible", 0.4, 0.3, "changed", 0.5, 0.25, 0.75),
                (SHA, 12, "occluded", None, None, "changed", None, None, None),
                (SHA, 13, "absent", None, None, "confirmed", None, None, None),
            ],
        )
    db.close()
    expected = {frame: label for frame, label in _labels().items() if label is not None}
    expected[10] = _keyframe(10, LabelState.VISIBLE, POINT, PROPOSAL)

    with BallLabelStore.open(path) as store:
        [migrated] = store.clips(SHA)
        store.set_clip_tags(SHA, 10, {HardCase.SERVE})
    with BallLabelStore.open(path) as store:
        [reopened] = store.clips(SHA)
        assert store.test_video() is None
    with sqlite3.connect(path) as db:
        [(version,)] = db.execute("SELECT value FROM meta WHERE key = 'schema_version'")
    db.close()

    assert migrated == LabelledClip(LabelClip(10, 13, CameraView.MAIN), tuple(expected.values()))
    assert [label.source for label in migrated.labels] == [
        LabelSource.CONFIRMED,
        LabelSource.CHANGED,
        LabelSource.CHANGED,
        LabelSource.CONFIRMED,
    ]
    assert {label.proposal_model for label in migrated.labels} == {"wasb-sbdt/tennis"}
    assert reopened == LabelledClip(migrated.clip, migrated.labels, frozenset({HardCase.SERVE}))
    assert version == SCHEMA_VERSION == 5


_V2_SCHEMA = (
    "CREATE TABLE meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT",
    """
    CREATE TABLE clips (
        video_sha256 TEXT NOT NULL,
        start_frame INTEGER NOT NULL CHECK (start_frame >= 0),
        end_frame INTEGER NOT NULL,
        PRIMARY KEY (video_sha256, start_frame),
        CHECK (end_frame >= start_frame)
    ) STRICT
    """,
    """
    CREATE TABLE labels (
        video_sha256 TEXT NOT NULL,
        frame INTEGER NOT NULL CHECK (frame >= 0),
        state TEXT NOT NULL CHECK (state IN ('visible', 'occluded', 'absent')),
        x REAL,
        y REAL,
        source TEXT NOT NULL
            CHECK (source IN ('confirmed', 'changed', 'interpolated', 'bulk_accepted')),
        proposal_x REAL,
        proposal_y REAL,
        proposal_confidence REAL,
        proposal_model TEXT,
        mark TEXT CHECK (mark IN ('contact', 'bounce')),
        PRIMARY KEY (video_sha256, frame)
    ) STRICT
    """,
    """
    CREATE TABLE clip_tags (
        video_sha256 TEXT NOT NULL,
        start_frame INTEGER NOT NULL,
        tag TEXT NOT NULL,
        PRIMARY KEY (video_sha256, start_frame, tag)
    ) STRICT
    """,
    """
    CREATE TABLE test_video (
        id INTEGER PRIMARY KEY CHECK (id = 0),
        video_sha256 TEXT NOT NULL
    ) STRICT
    """,
    "INSERT INTO meta VALUES ('schema_version', 2)",
)


def test_a_v2_file_migrates_assigning_main_view_to_existing_clips(tmp_path: Path) -> None:
    path = tmp_path / BALL_LABELS_FILE_NAME
    with sqlite3.connect(path) as db:
        for statement in _V2_SCHEMA:
            db.execute(statement)
        db.execute("INSERT INTO clips VALUES (?, 10, 11)", [SHA])
        db.execute("INSERT INTO clip_tags VALUES (?, 10, 'fast')", [SHA])
        db.execute(
            "INSERT INTO labels VALUES "
            "(?, 10, 'absent', NULL, NULL, 'changed', NULL, NULL, NULL, NULL, NULL)",
            [SHA],
        )
        db.execute("INSERT INTO test_video VALUES (0, ?)", [SHA])
    db.close()

    with BallLabelStore.open(path) as store:
        [migrated] = store.clips(SHA)
        assert store.test_video() == SHA
        store.add_clip(SHA, LabelClip(20, 22, CameraView.SIDELINE))
        clips = store.clips(SHA)
    with sqlite3.connect(path) as db:
        [(version,)] = db.execute("SELECT value FROM meta WHERE key = 'schema_version'")
    db.close()

    assert migrated.clip == LabelClip(10, 11, CameraView.MAIN)
    assert migrated.tags == frozenset({HardCase.FAST})
    assert [label.frame for label in migrated.labels] == [10]
    assert [c.clip for c in clips] == [
        LabelClip(10, 11, CameraView.MAIN),
        LabelClip(20, 22, CameraView.SIDELINE),
    ]
    assert version == SCHEMA_VERSION == 5


_V3_CLIPS = """
    CREATE TABLE clips (
        video_sha256 TEXT NOT NULL,
        start_frame INTEGER NOT NULL CHECK (start_frame >= 0),
        end_frame INTEGER NOT NULL,
        camera_view TEXT NOT NULL CHECK (camera_view IN ('main', 'sideline')),
        PRIMARY KEY (video_sha256, start_frame),
        CHECK (end_frame >= start_frame)
    ) STRICT
    """


@pytest.mark.parametrize("old_version", [3, 4])
def test_existing_clips_migrate_as_position_clips_preserving_checked_state_and_marks(
    tmp_path: Path,
    old_version: int,
) -> None:
    path = tmp_path / BALL_LABELS_FILE_NAME
    with sqlite3.connect(path) as db:
        for statement in _V2_SCHEMA[:-1]:
            if "CREATE TABLE clips" not in statement:
                db.execute(statement)
        db.execute(_V3_CLIPS)
        db.execute("INSERT INTO meta VALUES ('schema_version', ?)", [old_version])
        db.execute("INSERT INTO clips VALUES (?, 10, 11, 'sideline')", [SHA])
        if old_version == 4:
            db.execute("ALTER TABLE clips ADD COLUMN events_checked INTEGER NOT NULL DEFAULT 0")
            db.execute("UPDATE clips SET events_checked = 1")
        db.execute("INSERT INTO clip_tags VALUES (?, 10, 'serve')", [SHA])
        db.execute(
            "INSERT INTO labels VALUES "
            "(?, 10, 'visible', 0.5, 0.25, 'changed', NULL, NULL, NULL, NULL, 'bounce')",
            [SHA],
        )
        db.execute("INSERT INTO test_video VALUES (0, ?)", [SHA])
    db.close()

    with BallLabelStore.open(path) as store:
        [migrated] = store.clips(SHA)
        assert store.test_video() == SHA
    with sqlite3.connect(path) as db:
        [(version,)] = db.execute("SELECT value FROM meta WHERE key = 'schema_version'")
    db.close()

    assert migrated.clip == LabelClip(10, 11, CameraView.SIDELINE)
    assert migrated.tags == frozenset({HardCase.SERVE})
    assert [label.mark for label in migrated.labels] == [BallMark.BOUNCE]
    assert not migrated.events_only
    assert migrated.events_checked == (old_version == 4)
    assert version == SCHEMA_VERSION == 5


def test_events_checked_round_trips_and_survives_position_edits(tmp_path: Path) -> None:
    path = tmp_path / BALL_LABELS_FILE_NAME
    with BallLabelStore.open(path) as store:
        store.add_clip(SHA, LabelClip(10, 13))
        store.add_clip(SHA, LabelClip(20, 23))
        store.put_labels(SHA, _labels())
        store.set_events_checked(SHA, 10, True)
        store.set_events_checked(SHA, 10, True)
        # Moving the ball or relabelling a frame with the same mark keeps the check.
        store.put_labels(
            SHA,
            {
                10: _keyframe(10, LabelState.OCCLUDED, POINT, None, mark=BallMark.CONTACT),
                11: None,
                12: _keyframe(12, LabelState.VISIBLE, POINT, None),
            },
        )
    with BallLabelStore.open(path) as store:
        checked, unchecked = store.clips(SHA)
        assert store.clip(SHA, 10) == checked
        with pytest.raises(ClipNotFoundError):
            store.set_events_checked(SHA, 11, True)

    assert checked.events_checked
    assert not unchecked.events_checked


@pytest.mark.parametrize(
    "change",
    [
        pytest.param({10: None}, id="removing a marked label"),
        pytest.param(
            {10: _keyframe(10, LabelState.VISIBLE, POINT, PROPOSAL)}, id="clearing a mark"
        ),
        pytest.param(
            {10: _keyframe(10, LabelState.VISIBLE, POINT, PROPOSAL, mark=BallMark.BOUNCE)},
            id="changing a mark",
        ),
        pytest.param(
            {11: _keyframe(11, LabelState.VISIBLE, POINT, PROPOSAL, mark=BallMark.BOUNCE)},
            id="adding a mark",
        ),
    ],
)
def test_changing_a_mark_clears_only_its_clips_check(
    tmp_path: Path, change: dict[int, BallLabel | None]
) -> None:
    with BallLabelStore.open(tmp_path / BALL_LABELS_FILE_NAME) as store:
        store.add_clip(SHA, LabelClip(10, 13))
        store.add_clip(SHA, LabelClip(20, 23))
        store.put_labels(SHA, _labels())
        store.set_events_checked(SHA, 10, True)
        store.set_events_checked(SHA, 20, True)
        store.put_labels(SHA, change)
        changed, other = store.clips(SHA)

    assert not changed.events_checked
    assert other.events_checked


def test_resizing_a_clip_clears_its_check_unless_nothing_changes(tmp_path: Path) -> None:
    with BallLabelStore.open(tmp_path / BALL_LABELS_FILE_NAME) as store:
        store.add_clip(SHA, LabelClip(10, 13))
        store.set_events_checked(SHA, 10, True)
        store.resize_clip(SHA, 10, LabelClip(10, 13))
        [same] = store.clips(SHA)
        store.resize_clip(SHA, 10, LabelClip(10, 14))
        [grown] = store.clips(SHA)
        store.set_events_checked(SHA, 10, True)
        store.resize_clip(SHA, 10, LabelClip(10, 14, CameraView.SIDELINE))
        [moved] = store.clips(SHA)

    assert same.events_checked
    assert not grown.events_checked
    assert not moved.events_checked


def test_camera_view_round_trips_resizes_and_is_enforced_by_sqlite(tmp_path: Path) -> None:
    path = tmp_path / BALL_LABELS_FILE_NAME
    main_clip = LabelClip(10, 13, CameraView.MAIN)
    side_clip = LabelClip(20, 23, CameraView.SIDELINE)

    assert clip_id(SHA, LabelClip(10, 13, CameraView.MAIN)) == clip_id(
        SHA, LabelClip(10, 13, CameraView.SIDELINE)
    )
    assert split_of(SHA, LabelClip(10, 13, CameraView.MAIN), None) == split_of(
        SHA, LabelClip(10, 13, CameraView.SIDELINE), None
    )

    with BallLabelStore.open(path) as store:
        store.add_clip(SHA, main_clip)
        store.add_clip(SHA, side_clip)
        store.add_clip(SHA, side_clip)
        with pytest.raises(ClipOverlapError):
            store.add_clip(SHA, LabelClip(20, 23, CameraView.MAIN))

        store.resize_clip(SHA, 20, LabelClip(21, 24, CameraView.SIDELINE))
        store.resize_clip(SHA, 20, LabelClip(21, 24, CameraView.SIDELINE))
        with pytest.raises(ClipNotFoundError):
            store.resize_clip(SHA, 20, LabelClip(21, 24, CameraView.MAIN))

        reloaded_side = store.clip(SHA, 21)
        assert reloaded_side is not None
        assert reloaded_side.clip == LabelClip(21, 24, CameraView.SIDELINE)

        store.resize_clip(SHA, 21, LabelClip(21, 24, CameraView.MAIN))
        updated = store.clip(SHA, 21)
        assert updated is not None
        assert updated.clip == LabelClip(21, 24, CameraView.MAIN)

    with sqlite3.connect(path) as db, pytest.raises(sqlite3.IntegrityError):
        db.execute(
            "INSERT INTO clips (video_sha256, start_frame, end_frame, camera_view) "
            "VALUES (?, 30, 35, 'overhead')",
            [SHA],
        )


def test_tags_round_trip_and_go_with_their_clip(tmp_path: Path) -> None:
    with BallLabelStore.open(tmp_path / BALL_LABELS_FILE_NAME) as store:
        store.add_clip(SHA, LabelClip(10, 13))
        store.add_clip(SHA, LabelClip(20, 21))
        store.set_clip_tags(SHA, 10, [HardCase.LOB_TOP, HardCase.FAST, HardCase.FAST])
        store.set_clip_tags(SHA, 20, [HardCase.NET_DINK])
        with pytest.raises(ClipNotFoundError):
            store.set_clip_tags(SHA, 11, [HardCase.SERVE])
        tagged = [c.tags for c in store.clips(SHA)]
        store.set_clip_tags(SHA, 20, [])
        store.delete_clip(SHA, 10)
        store.add_clip(SHA, LabelClip(10, 13))
        after = [c.tags for c in store.clips(SHA)]

    assert tagged == [frozenset({HardCase.FAST, HardCase.LOB_TOP}), frozenset({HardCase.NET_DINK})]
    assert after == [frozenset(), frozenset()]


def test_at_most_one_video_is_the_test_video_and_it_records_no_proposals(tmp_path: Path) -> None:
    with BallLabelStore.open(tmp_path / BALL_LABELS_FILE_NAME) as store:
        store.add_clip(SHA, LabelClip(10, 13))
        store.add_clip(OTHER_SHA, LabelClip(0, 1))
        store.put_labels(OTHER_SHA, {0: _keyframe(0, LabelState.ABSENT, None, None)})
        store.set_test_video(SHA, on=True)
        store.set_test_video(SHA, on=True)
        with pytest.raises(TestVideoTakenError) as taken:
            store.set_test_video(OTHER_SHA, on=True)
        store.set_test_video(OTHER_SHA, on=False)
        flagged = store.test_video()
        with pytest.raises(ValueError, match="test video"):
            store.put_labels(SHA, {10: _keyframe(10, LabelState.ABSENT, None, None)})
        store.put_labels(
            SHA,
            {
                10: _keyframe(10, LabelState.ABSENT, None, None, model=None),
                11: _filled(11, POINT, model=None),
            },
        )

        store.set_test_video(SHA, on=False)
        with pytest.raises(TestVideoHasProposalsError):
            store.set_test_video(OTHER_SHA, on=True)
        unflagged = store.test_video()
        [clip] = store.clips(SHA)

    assert taken.value.video_sha256 == SHA
    assert flagged == SHA
    assert unflagged is None
    assert [(label.source, label.proposal_model) for label in clip.labels] == [
        (LabelSource.CHANGED, None),
        (LabelSource.INTERPOLATED, None),
    ]


def test_the_split_is_computed_from_the_clip_id_and_the_test_video() -> None:
    clips = [LabelClip(start, start + 9) for start in range(0, 100_000, 10)]
    splits = [split_of(SHA, clip, OTHER_SHA) for clip in clips]

    assert splits == [split_of(SHA, clip, None) for clip in clips]
    assert set(splits) == {Split.TRAIN, Split.VAL}
    assert splits.count(Split.VAL) / len(splits) == pytest.approx(VAL_FRACTION, abs=0.01)
    assert {split_of(SHA, clip, SHA) for clip in clips[:50]} == {Split.TEST}


def test_a_file_from_a_newer_pb_tokei_is_refused(tmp_path: Path) -> None:
    path = tmp_path / BALL_LABELS_FILE_NAME
    with BallLabelStore.open(path):
        pass
    with sqlite3.connect(path) as db:
        db.execute("UPDATE meta SET value = value + 1 WHERE key = 'schema_version'")
    with pytest.raises(NewerBallLabelsError), BallLabelStore.open(path):
        pass


# --- The labelling API -------------------------------------------------------------------------

LOCAL = "http://127.0.0.1"
MAIN_SEGMENT = PlaySegment(0, 16, CameraView.MAIN)
SIDELINE_SEGMENT = PlaySegment(20, 36, CameraView.SIDELINE)
PROPOSED = {"point": {"x": 0.5, "y": 0.25}, "confidence": 0.75}
STILL_ON_EVEN_FRAMES = tuple(BallPoint(0.5, 0.25, 0.75) if f % 2 == 0 else None for f in range(17))
FLYING_FROM_FRAME_3 = tuple(
    None if f < 3 else BallPoint(0.5 + 0.01 * (f - 6), 0.25, 0.75) for f in range(17)
)
"""A ball Layer 2 trusts from frame 5 to 14: one 14-detection track starting on frame 3, at
`PROPOSED` on frame 6. Frames 0-2 have no detection and no track."""


def _labelling_match(
    tmp_path: Path, points: tuple[BallPoint | None, ...] = STILL_ON_EVEN_FRAMES
) -> tuple[Path, MatchId, str]:
    """A Match whose Main View Play Segment's ball points are cached: by default a detection
    on even frames, none on odd ones."""
    db, match_id, _roster, conv = _setup_api_match(tmp_path)
    sha256 = video_sha256(conv)
    with RallyLog.open(db) as log:
        source = log.get_match_summary(match_id).source_video
        log.replace_calibrations(match_id, CameraView.MAIN, ())
        log.replace_play_segments(match_id, (MAIN_SEGMENT, SIDELINE_SEGMENT))
        log.set_match_video_sha256(match_id, sha256, expected_source=source)
    cache = BallTrackingCache(default_ball_cache_dir(db), model=DEFAULT_BALL_MODEL_ID)
    ball = SegmentBall(0, 16, DEFAULT_BALL_MODEL_ID, points, DeviceKind.CPU)
    cache.put(sha256, MAIN_SEGMENT, encode_payload(cache.request(sha256, MAIN_SEGMENT), ball))
    return db, match_id, sha256


def _client(db: Path, tmp_path: Path) -> TestClient:
    static = tmp_path / "static"
    static.mkdir(exist_ok=True)
    return TestClient(create_app(db, static_dir=static), base_url=LOCAL, headers={"Origin": LOCAL})


def test_http_labels_a_clip_with_proposals_from_the_ball_cache(tmp_path: Path) -> None:
    db, match_id, sha256 = _labelling_match(tmp_path)
    url = f"/api/matches/{match_id}/ball-labels"
    split = split_of(sha256, LabelClip(2, 4), None).value

    with _client(db, tmp_path) as client:
        assert client.get(url).json() == {
            "segments": [
                {
                    "start_frame": 0,
                    "end_frame": 16,
                    "camera_view": "main",
                    "ball_tracked": True,
                    "other_match": None,
                },
                {
                    "start_frame": 20,
                    "end_frame": 36,
                    "camera_view": "sideline",
                    "ball_tracked": False,
                    "other_match": None,
                },
            ],
            "clips": [],
            "test_video": "none",
            "test_video_match": None,
            "other_matches": 0,
        }
        proposals = client.get(f"{url}/proposals", params={"start_frame": 2, "end_frame": 5})
        assert proposals.json()["proposals"] == [PROPOSED, None, PROPOSED, None]

        for start, end in ((17, 19), (10, 18), (10, 25)):
            refused = client.post(f"{url}/clips", json={"start_frame": start, "end_frame": end})
            assert refused.status_code == 422
            assert "Play Segment" in refused.json()["detail"]
        untracked_sideline = client.post(f"{url}/clips", json={"start_frame": 20, "end_frame": 25})
        assert untracked_sideline.status_code == 200
        assert untracked_sideline.json()["camera_view"] == "sideline"
        assert client.delete(f"{url}/clips/20").status_code == 204

        added = client.post(f"{url}/clips", json={"start_frame": 2, "end_frame": 4})
        assert added.json() == {
            "start_frame": 2,
            "end_frame": 4,
            "camera_view": "main",
            "finished": False,
            "labels": [],
            "tags": [],
            "split": split,
            "events_checked": False,
            "events_only": False,
        }
        overlap = client.post(f"{url}/clips", json={"start_frame": 4, "end_frame": 6})
        assert overlap.status_code == 409

        saved = client.put(
            f"{url}/frames",
            json=[
                {
                    "frame": 2,
                    "label": {"state": "visible", "point": {"x": 0.5, "y": 0.25}, "mark": "bounce"},
                },
                {"frame": 3, "label": {"state": "absent"}},
                {
                    "frame": 4,
                    "label": {
                        "state": "occluded",
                        "point": {"x": 0.5, "y": 0.25},
                        "kind": "interpolated",
                    },
                },
            ],
        )
        assert saved.status_code == 204
        [clip] = client.get(url).json()["clips"]
        marked_fill = client.put(
            f"{url}/frames",
            json=[
                {
                    "frame": 4,
                    "label": {
                        "state": "visible",
                        "point": {"x": 0.5, "y": 0.25},
                        "kind": "interpolated",
                        "mark": "contact",
                    },
                }
            ],
        )
        assert marked_fill.status_code == 422

        outside = client.put(f"{url}/frames", json=[{"frame": 9, "label": {"state": "absent"}}])
        no_point = client.put(f"{url}/frames", json=[{"frame": 2, "label": {"state": "visible"}}])
        assert (outside.status_code, no_point.status_code) == (422, 422)

        assert client.delete(f"{url}/clips/2").status_code == 204
        assert client.get(url).json()["clips"] == []

    assert clip == {
        "start_frame": 2,
        "end_frame": 4,
        "camera_view": "main",
        "finished": True,
        "labels": [
            {
                "frame": 2,
                "state": "visible",
                "point": {"x": 0.5, "y": 0.25},
                "source": "confirmed",
                "proposal": PROPOSED,
                "proposal_model": DEFAULT_BALL_MODEL_ID,
                "mark": "bounce",
            },
            {
                "frame": 3,
                "state": "absent",
                "point": None,
                "source": "confirmed",
                "proposal": None,
                "proposal_model": DEFAULT_BALL_MODEL_ID,
                "mark": None,
            },
            {
                "frame": 4,
                "state": "occluded",
                "point": {"x": 0.5, "y": 0.25},
                "source": "interpolated",
                "proposal": PROPOSED,
                "proposal_model": DEFAULT_BALL_MODEL_ID,
                "mark": None,
            },
        ],
        "tags": [],
        "split": split,
        "events_checked": False,
        "events_only": False,
    }
    assert (db.parent / BALL_LABELS_FILE_NAME).is_file()
    assert not (db.parent / DEFAULT_CACHE_DIR_NAME / BALL_LABELS_FILE_NAME).exists()


def test_http_bulk_labels_preserve_the_cached_detection_and_model(tmp_path: Path) -> None:
    db, match_id, _sha256 = _labelling_match(tmp_path, FLYING_FROM_FRAME_3)
    url = f"/api/matches/{match_id}/ball-labels"
    visible = {"state": "visible", "point": PROPOSED["point"], "kind": "bulk_accepted"}
    absent = {"state": "absent", "kind": "bulk_accepted"}
    changes = [{"frame": 6, "label": visible}, {"frame": 2, "label": absent}]

    with _client(db, tmp_path) as client:
        assert client.post(f"{url}/clips", json={"start_frame": 2, "end_frame": 6}).is_success
        assert client.put(f"{url}/frames", json=changes).status_code == 204
        assert client.put(f"{url}/frames", json=changes).status_code == 204
        [clip] = client.get(url).json()["clips"]

    assert clip["labels"] == [
        {
            "frame": 2,
            "state": "absent",
            "point": None,
            "source": "bulk_accepted",
            "proposal": None,
            "proposal_model": DEFAULT_BALL_MODEL_ID,
            "mark": None,
        },
        {
            "frame": 6,
            "state": "visible",
            "point": PROPOSED["point"],
            "source": "bulk_accepted",
            "proposal": PROPOSED,
            "proposal_model": DEFAULT_BALL_MODEL_ID,
            "mark": None,
        },
    ]


@pytest.mark.parametrize(
    ("frame", "label"),
    [
        pytest.param(7, {"state": "visible", "point": {"x": 0.4, "y": 0.25}}, id="moved-point"),
        pytest.param(7, {"state": "absent"}, id="absent-with-detection"),
        pytest.param(
            2, {"state": "visible", "point": PROPOSED["point"]}, id="visible-without-detection"
        ),
        pytest.param(7, {"state": "occluded", "point": {"x": 0.51, "y": 0.25}}, id="occluded"),
    ],
)
def test_http_bulk_labels_refuse_a_mismatched_proposal_without_saving_the_batch(
    tmp_path: Path,
    frame: int,
    label: dict[str, Any],
) -> None:
    db, match_id, _sha256 = _labelling_match(tmp_path, FLYING_FROM_FRAME_3)
    url = f"/api/matches/{match_id}/ball-labels"
    with _client(db, tmp_path) as client:
        assert client.post(f"{url}/clips", json={"start_frame": 2, "end_frame": 7}).is_success
        refused = client.put(
            f"{url}/frames",
            json=[
                {
                    "frame": 6,
                    "label": {
                        "state": "visible",
                        "point": PROPOSED["point"],
                        "kind": "bulk_accepted",
                    },
                },
                {"frame": frame, "label": {**label, "kind": "bulk_accepted"}},
            ],
        )
        [clip] = client.get(url).json()["clips"]

    assert refused.status_code == 422
    assert "must match the proposal" in refused.json()["detail"]
    assert clip["labels"] == []


def test_http_proposals_name_why_tracking_doubts_them_and_bulk_accept_refuses_those_frames(
    tmp_path: Path,
) -> None:
    db, match_id, _sha256 = _labelling_match(tmp_path)
    url = f"/api/matches/{match_id}/ball-labels"
    visible = {"state": "visible", "point": PROPOSED["point"], "kind": "bulk_accepted"}
    with _client(db, tmp_path) as client:
        proposals = client.get(f"{url}/proposals", params={"start_frame": 2, "end_frame": 5})
        assert client.post(f"{url}/clips", json={"start_frame": 2, "end_frame": 5}).is_success
        refused = client.put(f"{url}/frames", json=[{"frame": 2, "label": visible}])
        accepted_by_hand = client.put(
            f"{url}/frames", json=[{"frame": 2, "label": {**visible, "kind": "keyframe"}}]
        )

    # Nine detections of a ball that never moves make one short, still Layer 2 track, bridged on
    # odd frames.
    assert proposals.json()["suspects"] == [
        ["short_track", "stationary"],
        ["filled_in", "short_track", "stationary"],
        ["short_track", "stationary"],
        ["filled_in", "short_track", "stationary"],
    ]
    assert refused.status_code == 422
    assert "Suspect Frame (short_track, stationary)" in refused.json()["detail"]
    assert accepted_by_hand.status_code == 204


def test_http_proposals_of_a_flying_ball_are_not_suspect(tmp_path: Path) -> None:
    db, match_id, _sha256 = _labelling_match(tmp_path, FLYING_FROM_FRAME_3)
    url = f"/api/matches/{match_id}/ball-labels/proposals"
    with _client(db, tmp_path) as client:
        proposals = client.get(url, params={"start_frame": 2, "end_frame": 6}).json()

    assert proposals["suspects"] == [[], ["track_switch"], ["track_switch"], [], []]


def test_recheck_clears_bulk_labels_tracking_now_doubts_and_keeps_keyframes(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db, match_id, sha256 = _labelling_match(tmp_path, FLYING_FROM_FRAME_3)
    url = f"/api/matches/{match_id}/ball-labels"
    with _client(db, tmp_path) as client:
        assert client.post(f"{url}/clips", json={"start_frame": 5, "end_frame": 9}).is_success
        proposals = client.get(f"{url}/proposals", params={"start_frame": 6, "end_frame": 8})
        bulk = [
            {
                "frame": 6 + i,
                "label": {"state": "visible", "point": p["point"], "kind": "bulk_accepted"},
            }
            for i, p in enumerate(proposals.json()["proposals"])
        ]
        assert client.put(f"{url}/frames", json=bulk).status_code == 204
        keyframe = {"state": "visible", "point": {"x": 0.53, "y": 0.25}}
        assert client.put(f"{url}/frames", json=[{"frame": 9, "label": keyframe}]).is_success
    # A later ball model run puts a decoy where the ball was: nine detections that never move.
    cache = BallTrackingCache(default_ball_cache_dir(db), model=DEFAULT_BALL_MODEL_ID)
    decoy = SegmentBall(0, 16, DEFAULT_BALL_MODEL_ID, STILL_ON_EVEN_FRAMES, DeviceKind.CPU)
    cache.put(sha256, MAIN_SEGMENT, encode_payload(cache.request(sha256, MAIN_SEGMENT), decoy))

    def sources() -> dict[int, LabelSource]:
        with BallLabelStore.open(default_ball_labels_path(db)) as store:
            [clip] = store.clips(sha256)
        return {label.frame: label.source for label in clip.labels}

    assert main(["ball-labels", "recheck", "--dry-run", "--db", str(db)]) == 0
    dry = capsys.readouterr().out
    assert "main clip 5-9: 3 of 3 bulk-accepted labels fail" in dry
    assert "Would clear 3 bulk-accepted labels across 1 Label Clip rechecked" in dry
    assert sorted(sources()) == [6, 7, 8, 9]

    assert main(["ball-labels", "recheck", "--db", str(db)]) == 0
    assert "Cleared 3 bulk-accepted labels" in capsys.readouterr().out
    assert sources() == {9: LabelSource.CHANGED}

    assert main(["ball-labels", "recheck", "--db", str(db)]) == 0
    assert "Cleared 0 bulk-accepted labels" in capsys.readouterr().out


def test_recheck_keeps_labels_it_cannot_recheck_and_needs_a_labels_file(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db, match_id, _sha256 = _labelling_match(tmp_path, FLYING_FROM_FRAME_3)
    assert main(["ball-labels", "recheck", "--db", str(db)]) == 1
    assert "error: No ball labels beside the Rally Log" in capsys.readouterr().err

    url = f"/api/matches/{match_id}/ball-labels"
    with _client(db, tmp_path) as client:
        assert client.post(f"{url}/clips", json={"start_frame": 2, "end_frame": 6}).is_success
        bulk = {"state": "absent", "kind": "bulk_accepted"}
        assert client.put(f"{url}/frames", json=[{"frame": 2, "label": bulk}]).is_success
    shutil.rmtree(default_ball_cache_dir(db))

    assert main(["ball-labels", "recheck", "--db", str(db)]) == 0
    assert "Cleared 0 bulk-accepted labels across 0 Label Clips rechecked" in (
        capsys.readouterr().out
    )
    with BallLabelStore.open(default_ball_labels_path(db)) as store:
        [clip] = store.clips(_sha256)
    assert [label.frame for label in clip.labels] == [2]


def test_labelling_a_segment_without_cached_ball_points_records_no_model(tmp_path: Path) -> None:
    db, match_id, _sha256 = _labelling_match(tmp_path)
    url = f"/api/matches/{match_id}/ball-labels"
    absent = {"state": "absent"}
    blind = {"state": "absent", "consulted": False}
    with _client(db, tmp_path) as client:
        client.post(f"{url}/clips", json={"start_frame": 0, "end_frame": 3})
        client.put(f"{url}/frames", json=[{"frame": 0, "label": absent}])
        shutil.rmtree(default_ball_cache_dir(db))

        new_clip = client.post(f"{url}/clips", json={"start_frame": 5, "end_frame": 6})
        relabel = client.put(
            f"{url}/frames",
            json=[
                {"frame": 1, "label": blind},
                {
                    "frame": 2,
                    "label": {
                        "state": "visible",
                        "point": {"x": 0.5, "y": 0.25},
                        "consulted": False,
                    },
                },
            ],
        )
        # The page showed proposals the server no longer has, so it can't record them.
        stale = client.put(f"{url}/frames", json=[{"frame": 3, "label": absent}])
        bulk_label = {"state": "absent", "kind": "bulk_accepted"}
        bulk = client.put(f"{url}/frames", json=[{"frame": 3, "label": bulk_label}])
        [clip, _new] = client.get(url).json()["clips"]

    assert (new_clip.status_code, relabel.status_code) == (200, 204)
    assert (stale.status_code, bulk.status_code) == (409, 409)
    assert "Track the ball on Play Segment 0-16" in bulk.json()["detail"]
    sources = [
        (label["source"], label["proposal"], label["proposal_model"]) for label in clip["labels"]
    ]
    # Frame 0 was labelled against the model. Labels made blind record none, so even an absent
    # one is `changed`, never `confirmed`. The refused writes stored nothing on frame 3.
    assert sources[0][2] is not None
    assert sources[1:] == [("changed", None, None), ("changed", None, None)]


def test_a_video_labelled_blind_can_become_the_test_video(tmp_path: Path) -> None:
    db, match_id, _sha256 = _labelling_match(tmp_path)
    url = f"/api/matches/{match_id}/ball-labels"
    blind = {"state": "absent", "consulted": False}
    with _client(db, tmp_path) as client:
        client.post(f"{url}/clips", json={"start_frame": 2, "end_frame": 4})
        client.put(f"{url}/frames", json=[{"frame": 2, "label": blind}])
        blind_only = client.put(f"{url}/test-video", json={"test": True})
        client.put(f"{url}/test-video", json={"test": False})

        client.put(f"{url}/frames", json=[{"frame": 3, "label": {"state": "absent"}}])
        consulted = client.put(f"{url}/test-video", json={"test": True})

    assert blind_only.status_code == 200
    assert blind_only.json()["test_video"] == "this"
    assert consulted.status_code == 409


def test_a_blind_label_on_a_tracked_segment_records_no_proposal(tmp_path: Path) -> None:
    db, match_id, _sha256 = _labelling_match(tmp_path)
    url = f"/api/matches/{match_id}/ball-labels"
    with _client(db, tmp_path) as client:
        client.post(f"{url}/clips", json={"start_frame": 2, "end_frame": 3})
        # Frame 3 has no proposal, so a consulted absent label there would be `confirmed`.
        client.put(
            f"{url}/frames",
            json=[
                {"frame": 3, "label": {"state": "absent", "consulted": False}},
                {"frame": 2, "label": {"state": "visible", "point": PROPOSED["point"]}},
            ],
        )
        [clip] = client.get(url).json()["clips"]

    by_frame = {label["frame"]: label for label in clip["labels"]}
    assert (by_frame[3]["source"], by_frame[3]["proposal"], by_frame[3]["proposal_model"]) == (
        "changed",
        None,
        None,
    )
    assert by_frame[2]["source"] == "confirmed"
    assert by_frame[2]["proposal_model"] is not None


def test_labels_are_untouched_by_a_ball_method_version_bump(tmp_path: Path) -> None:
    db, match_id, sha256 = _labelling_match(tmp_path)
    url = f"/api/matches/{match_id}/ball-labels"
    with _client(db, tmp_path) as client:
        client.post(f"{url}/clips", json={"start_frame": 0, "end_frame": 1})
        client.put(
            f"{url}/frames",
            json=[
                {"frame": 0, "label": {"state": "visible", "point": {"x": 0.5, "y": 0.25}}},
                {"frame": 1, "label": {"state": "absent"}},
            ],
        )
        before = client.get(url).json()["clips"]

    target = BallLabelTarget(sha256, (LabelSegment(MAIN_SEGMENT),))
    bumped_cache = BallTrackingCache(
        default_ball_cache_dir(db),
        model=DEFAULT_BALL_MODEL_ID,
        method_version=METHOD_VERSION + 1,
    )
    bumped = BallLabelService(
        default_ball_labels_path(db),
        lambda _model=None: bumped_cache,
        RepeatedFramesCache(tmp_path / "repeated"),
    )
    after = bumped.overview(target)

    assert [clip.model_dump() for clip in after.clips] == before
    assert not after.segments[0].ball_tracked
    assert bumped.proposals(target, 0, 1).proposals == [None, None]


@pytest.mark.parametrize(
    ("method", "path", "body"),
    [
        ("GET", "", None),
        ("GET", "/proposals?start_frame=0&end_frame=3", None),
        ("GET", "/repeated-frames?start_frame=0&end_frame=3", None),
        ("POST", "/clips", {"start_frame": 0, "end_frame": 3}),
        ("DELETE", "/clips/0", None),
        ("PUT", "/clips/0", {"start_frame": 0, "end_frame": 3}),
        ("PUT", "/frames", []),
        ("PUT", "/test-video", {"test": True}),
        ("PUT", "/clips/0/tags", {"tags": []}),
        ("PUT", "/clips/0/events-checked", {"events_checked": True}),
    ],
)
def test_every_ball_label_endpoint_refuses_a_gold_set_match(
    tmp_path: Path, method: str, path: str, body: Any
) -> None:
    db, match_id, _sha256 = _labelling_match(tmp_path)

    with _client(db, tmp_path) as client:
        flagged = client.patch(f"/api/matches/{match_id}", json={"gold_set": True})
        refused = client.request(method, f"/api/matches/{match_id}/ball-labels{path}", json=body)

    assert flagged.status_code == 200
    assert flagged.json()["gold_set"] is True
    assert refused.status_code == 409
    assert "Gold Set" in refused.json()["detail"]


def test_http_names_the_repeated_frames_of_the_play_segment_holding_a_clip(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db, match_id, _sha256 = _labelling_match(tmp_path)
    reads: list[tuple[Path, int, int]] = []

    def every_other(path: Path, start: int, end: int) -> frozenset[int]:
        reads.append((path, start, end))
        return frozenset(range(start + 1, end + 1, 2))

    monkeypatch.setattr(repeated_frames, "find_repeated_frames", every_other)
    url = f"/api/matches/{match_id}/ball-labels/repeated-frames"

    def frames(client: TestClient, start: int, end: int) -> list[int]:
        response = client.get(url, params={"start_frame": start, "end_frame": end})
        assert response.status_code == 200
        return response.json()["frames"]

    with _client(db, tmp_path) as client:
        # Fill-in needs no proposals, so neither does this: the Sideline View isn't ball-tracked.
        sideline = frames(client, 24, 26)
        main_view = frames(client, 2, 6)
        read = len(reads)
        again = frames(client, 2, 9)
        across = frames(client, 10, 24)
        negative = client.get(url, params={"start_frame": -1, "end_frame": 3})

    assert sideline == list(range(21, 37, 2))
    assert main_view == again == list(range(1, 17, 2))
    assert across == []
    assert len(reads) == read
    assert {path.name for path, _start, _end in reads} == {"demo.60fps.mp4"}
    assert negative.status_code == 422


def test_http_finds_no_repeated_frames_in_a_video_it_cannot_read(tmp_path: Path) -> None:
    db, match_id, _sha256 = _labelling_match(tmp_path)
    url = f"/api/matches/{match_id}/ball-labels/repeated-frames"
    with _client(db, tmp_path) as client:
        response = client.get(url, params={"start_frame": 0, "end_frame": 16})

    assert (response.status_code, response.json()) == (200, {"frames": []})


def test_http_tags_a_clip(tmp_path: Path) -> None:
    db, match_id, sha256 = _labelling_match(tmp_path)
    url = f"/api/matches/{match_id}/ball-labels"
    with _client(db, tmp_path) as client:
        client.post(f"{url}/clips", json={"start_frame": 2, "end_frame": 4})
        tagged = client.put(f"{url}/clips/2/tags", json={"tags": ["serve", "fast"]})
        missing = client.put(f"{url}/clips/3/tags", json={"tags": ["serve"]})
        unknown = client.put(f"{url}/clips/2/tags", json={"tags": ["spin"]})
        [clip] = client.get(url).json()["clips"]

    assert tagged.json()["tags"] == ["fast", "serve"]
    assert tagged.json()["split"] == split_of(sha256, LabelClip(2, 4), None)
    assert missing.status_code == 404
    assert unknown.status_code == 422
    assert clip["tags"] == ["fast", "serve"]


def test_events_only_clips_keep_manual_marks_and_never_export_positions(tmp_path: Path) -> None:
    db, match_id, sha = _labelling_match(tmp_path, FLYING_FROM_FRAME_3)
    url = f"/api/matches/{match_id}/ball-labels"
    bounds = {"start_frame": 5, "end_frame": 6}
    with _client(db, tmp_path) as client:
        for _ in range(2):
            added = client.post(f"{url}/clips", json={**bounds, "events_only": True})
            assert added.json()["events_only"]
        assert client.post(f"{url}/clips", json=bounds).status_code == 409
        resized = client.put(f"{url}/clips/5", json={"start_frame": 6, "end_frame": 6})
        assert resized.json()["events_only"]
        for kind in ("interpolated", "bulk_accepted"):
            label = {"state": "visible", "point": PROPOSED["point"], "kind": kind}
            refused = client.put(f"{url}/frames", json=[{"frame": 6, "label": label}])
            assert refused.status_code == 422
            assert "Keyframe" in refused.json()["detail"]
        contact = {"state": "visible", "point": PROPOSED["point"], "mark": "contact"}
        assert client.put(f"{url}/frames", json=[{"frame": 6, "label": contact}]).is_success
        assert client.put(f"{url}/clips/6/events-checked", json={"events_checked": True}).is_success
        [clip] = client.get(url).json()["clips"]
    assert clip["events_only"] and clip["events_checked"]
    assert not clip["finished"]
    assert [label["mark"] for label in clip["labels"]] == ["contact"]
    with BallLabelStore.open(db.parent / BALL_LABELS_FILE_NAME) as store:
        video = ExportVideo(tmp_path / "v.mp4", 100, 50)
        plan = plan_export({sha: store.clips(sha)}, frozenset(), lambda _: video, None)
    assert not plan.clips


def test_http_checks_a_clips_events_until_a_mark_changes(tmp_path: Path) -> None:
    db, match_id, _sha256 = _labelling_match(tmp_path)
    url = f"/api/matches/{match_id}/ball-labels"
    contact = {"state": "visible", "point": {"x": 0.5, "y": 0.5}, "mark": "contact"}
    with _client(db, tmp_path) as client:
        client.post(f"{url}/clips", json={"start_frame": 2, "end_frame": 4})
        client.put(f"{url}/frames", json=[{"frame": 3, "label": contact}])
        checked = client.put(f"{url}/clips/2/events-checked", json={"events_checked": True})
        missing = client.put(f"{url}/clips/3/events-checked", json={"events_checked": True})
        [before] = client.get(url).json()["clips"]
        client.put(f"{url}/frames", json=[{"frame": 3, "label": {**contact, "mark": "bounce"}}])
        [after] = client.get(url).json()["clips"]

    assert checked.status_code == 200
    assert checked.json()["events_checked"] is True
    assert [label["mark"] for label in checked.json()["labels"]] == ["contact"]
    assert missing.status_code == 404
    assert before["events_checked"] is True
    assert after["events_checked"] is False


def test_http_resizes_a_clip_inside_its_main_view_segment(tmp_path: Path) -> None:
    db, match_id, sha256 = _labelling_match(tmp_path)
    url = f"/api/matches/{match_id}/ball-labels"
    absent = {"state": "absent"}
    with _client(db, tmp_path) as client:
        client.post(f"{url}/clips", json={"start_frame": 2, "end_frame": 4})
        client.post(f"{url}/clips", json={"start_frame": 8, "end_frame": 9})
        client.put(f"{url}/clips/2/tags", json={"tags": ["serve"]})
        client.put(f"{url}/frames", json=[{"frame": f, "label": absent} for f in (2, 3, 4)])

        resized = client.put(f"{url}/clips/2", json={"start_frame": 3, "end_frame": 6})
        outside = client.put(f"{url}/clips/3", json={"start_frame": 3, "end_frame": 18})
        overlap = client.put(f"{url}/clips/3", json={"start_frame": 3, "end_frame": 8})
        too_long = client.put(f"{url}/clips/3", json={"start_frame": 0, "end_frame": 3_600})
        missing = client.put(f"{url}/clips/2", json={"start_frame": 2, "end_frame": 4})
        backwards = client.put(f"{url}/clips/3", json={"start_frame": 6, "end_frame": 3})
        backwards_add = client.post(f"{url}/clips", json={"start_frame": 14, "end_frame": 12})
        clips = client.get(url).json()["clips"]

    assert resized.status_code == 200
    assert resized.json()["camera_view"] == "main"
    assert [label["frame"] for label in resized.json()["labels"]] == [3, 4]
    assert resized.json()["tags"] == ["serve"]
    assert resized.json()["split"] == split_of(sha256, LabelClip(3, 6), None)
    assert outside.status_code == 422
    assert "Main View or Sideline View Play Segment" in outside.json()["detail"]
    assert (overlap.status_code, too_long.status_code, missing.status_code) == (409, 422, 404)
    assert (backwards.status_code, backwards_add.status_code) == (422, 422)
    assert [(c["start_frame"], c["end_frame"]) for c in clips] == [(3, 6), (8, 9)]


def test_the_test_video_hides_proposals_needs_no_tracking_and_holds_the_test_set(
    tmp_path: Path,
) -> None:
    db, match_id, sha256 = _labelling_match(tmp_path)
    other, _conv, other_sha256 = _add_match(db, "other", width=64, height=48)
    url = f"/api/matches/{match_id}/ball-labels"
    other_url = f"/api/matches/{other}/ball-labels"
    with BallLabelStore.open(default_ball_labels_path(db)) as store:
        store.add_clip(other_sha256, LabelClip(0, 1))
        store.put_labels(other_sha256, {0: _keyframe(0, LabelState.ABSENT, None, None)})

    with _client(db, tmp_path) as client:
        flagged = client.put(f"{url}/test-video", json={"test": True})
        proposals = client.get(f"{url}/proposals", params={"start_frame": 2, "end_frame": 4})
        shutil.rmtree(default_ball_cache_dir(db))
        added = client.post(f"{url}/clips", json={"start_frame": 2, "end_frame": 4})
        bulk_refused = client.put(
            f"{url}/frames",
            json=[{"frame": 3, "label": {"state": "absent", "kind": "bulk_accepted"}}],
        )
        assert client.get(url).json()["clips"][0]["labels"] == []
        saved = client.put(
            f"{url}/frames",
            json=[
                {"frame": 2, "label": {"state": "visible", "point": {"x": 0.5, "y": 0.25}}},
                {"frame": 3, "label": {"state": "absent"}},
                {
                    "frame": 4,
                    "label": {
                        "state": "visible",
                        "point": {"x": 0.5, "y": 0.5},
                        "kind": "interpolated",
                    },
                },
            ],
        )
        [clip] = client.get(url).json()["clips"]
        seen_elsewhere = client.get(other_url).json()
        taken = client.put(f"{other_url}/test-video", json={"test": True})
        cleared = client.put(f"{url}/test-video", json={"test": False})
        with_proposals = client.put(f"{other_url}/test-video", json={"test": True})

    assert flagged.status_code == 200
    assert (flagged.json()["test_video"], flagged.json()["test_video_match"]) == ("this", None)
    assert proposals.json()["proposals"] == [None, None, None]
    assert proposals.json()["model"] is None
    assert added.status_code == 200
    assert added.json()["split"] == "test"
    assert bulk_refused.status_code == 409
    assert "test video" in bulk_refused.json()["detail"]
    assert saved.status_code == 204
    assert clip["split"] == "test"
    assert [
        (label["source"], label["proposal"], label["proposal_model"]) for label in clip["labels"]
    ] == [("changed", None, None), ("changed", None, None), ("interpolated", None, None)]
    assert seen_elsewhere["test_video"] == "other"
    assert (
        seen_elsewhere["test_video_match"]
        == "Alice One / Bob Two vs Cara Three / Dan Four (Test Open)"
    )
    assert taken.status_code == 409
    assert seen_elsewhere["test_video_match"] in taken.json()["detail"]
    assert cleared.json()["test_video"] == "none"
    assert cleared.json()["clips"][0]["split"] == split_of(sha256, LabelClip(2, 4), None)
    assert with_proposals.status_code == 409
    assert "proposals" in with_proposals.json()["detail"]


@pytest.mark.parametrize("path", ["", "/repeated-frames?start_frame=0&end_frame=3"])
def test_labelling_needs_converted_video(tmp_path: Path, path: str) -> None:
    db, match_id, _roster, conv = _setup_api_match(tmp_path)
    conv.unlink()

    with _client(db, tmp_path) as client:
        refused = client.get(f"/api/matches/{match_id}/ball-labels{path}")

    assert refused.status_code == 422
    assert "convert footage" in refused.json()["detail"]


# --- Export ------------------------------------------------------------------------------------


def _add_match(db: Path, name: str, *, width: int, height: int) -> tuple[MatchId, Path, str]:
    tournament, team_a, team_b, roster = _make_roster()
    conv = db.parent / "footage" / f"{name}.60fps.mp4"
    conv.parent.mkdir(exist_ok=True)
    (db.parent / "footage" / f"{name}.webm").write_bytes(b"orig")
    _write_dummy_video(conv, n_frames=12, w=width, h=height)
    sha256 = video_sha256(conv)
    source = SourceVideo(f"https://example.com/{name}", name, Path(f"footage/{name}.webm"))
    with RallyLog.open(db) as log:
        log.save_tournament(tournament)
        for player in roster.players:
            log.save_player(player)
        log.save_team(team_a)
        log.save_team(team_b)
        log.save_match(
            Match(
                id=roster.match_id,
                tournament_id=tournament.id,
                team_a_id=team_a.id,
                team_b_id=team_b.id,
                source_video=source,
            )
        )
        log.set_match_video_sha256(roster.match_id, sha256, expected_source=source)
    return roster.match_id, conv, sha256


def test_export_writes_finished_clips_and_skips_unfinished_and_gold_set_ones(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    _match, conv, sha256 = _add_match(db, "training", width=160, height=90)
    gold, _gold_conv, gold_sha256 = _add_match(db, "gold", width=64, height=48)
    with RallyLog.open(db) as log:
        log.set_match_gold_set(gold, True)
    with BallLabelStore.open(default_ball_labels_path(db)) as store:
        store.add_clip(sha256, LabelClip(2, 4))
        store.add_clip(sha256, LabelClip(8, 9))
        store.add_clip(gold_sha256, LabelClip(0, 0))
        store.put_labels(
            sha256,
            {
                2: _keyframe(2, LabelState.VISIBLE, POINT, PROPOSAL, mark=BallMark.CONTACT),
                3: BallLabel(
                    3,
                    LabelState.OCCLUDED,
                    ImagePoint(0.25, 0.5),
                    LabelSource.INTERPOLATED,
                    None,
                    MODEL,
                ),
                4: BallLabel(4, LabelState.ABSENT, None, LabelSource.BULK_ACCEPTED, None, MODEL),
                8: _keyframe(8, LabelState.ABSENT, None, None),
            },
        )
        store.set_clip_tags(sha256, 2, [HardCase.SERVE, HardCase.FAST])
        store.put_labels(gold_sha256, {0: _keyframe(0, LabelState.ABSENT, None, None)})
    out = tmp_path / "export"

    assert main(["ball-labels", "export", str(out), "--db", str(db)]) == 0

    captured = capsys.readouterr()
    clip = f"{sha256[:12]}_2_4"
    assert captured.out == f"Exported 1 Label Clip to {out}\n"
    assert f"Skipped 1 finished Label Clip of video {gold_sha256[:12]}" in captured.err
    assert "Gold Set" in captured.err
    assert "Skipped 1 unfinished Label Clip\n" in captured.err
    assert {p.name for p in out.iterdir()} == {clip, "clips.csv"}
    split = split_of(sha256, LabelClip(2, 4), None)
    assert (out / "clips.csv").read_text() == (
        "clip,video_sha256,video_path,start_frame,end_frame,width,height,split,tags,camera_view\n"
        f"{clip},{sha256},{conv.resolve()},2,4,160,90,{split},fast;serve,main\n"
    )
    assert (out / clip / "Label.csv").read_text() == (
        "file name,visibility,x-coordinate,y-coordinate,source,mark\n"
        "0000002.jpg,1,79.50,22.00,confirmed,contact\n"
        "0000003.jpg,3,39.50,44.50,interpolated,\n"
        "0000004.jpg,0,0,0,bulk_accepted,\n"
    )

    assert main(["ball-labels", "export", str(out), "--db", str(db)]) == 1
    assert "empty or new directory" in capsys.readouterr().err


def test_the_export_command_puts_the_test_videos_clips_in_test(tmp_path: Path) -> None:
    db = tmp_path / "log.duckdb"
    _match, _conv, sha256 = _add_match(db, "test", width=160, height=90)
    with BallLabelStore.open(default_ball_labels_path(db)) as store:
        store.set_test_video(sha256, on=True)
        store.add_clip(sha256, LabelClip(0, 1))
        store.put_labels(
            sha256,
            {
                0: BallLabel(0, LabelState.VISIBLE, POINT, LabelSource.CHANGED, None, None),
                1: BallLabel(1, LabelState.ABSENT, None, LabelSource.CHANGED, None, None),
            },
        )
    out = tmp_path / "export"

    assert main(["ball-labels", "export", str(out), "--db", str(db)]) == 0

    rows = (out / "clips.csv").read_text().splitlines()
    assert len(rows) == 2
    assert rows[1].split(",")[7] == "test"


def test_export_puts_the_test_video_in_test_and_other_clips_in_their_hashed_split(
    tmp_path: Path,
) -> None:
    video = ExportVideo(tmp_path / "v.mp4", 100, 50)
    labels = (_keyframe(0, LabelState.ABSENT, None, None, model=None),)
    by_video = {
        SHA: [LabelledClip(LabelClip(0, 0), labels, frozenset({HardCase.IN_FRONT_OF_PLAYER}))],
        OTHER_SHA: [
            LabelledClip(
                LabelClip(start, start), (_keyframe(start, LabelState.ABSENT, None, None),)
            )
            for start in range(40)
        ],
    }

    plan = plan_export(by_video, frozenset(), lambda _sha256: video, SHA)
    ids = export_clips(tmp_path / "out", plan.clips)
    rows = (tmp_path / "out" / "clips.csv").read_text().splitlines()

    assert plan.clips[0] == ExportClip(SHA, video, by_video[SHA][0], Split.TEST)
    assert {c.split for c in plan.clips[1:]} == {Split.TRAIN, Split.VAL}
    assert [c.split for c in plan.clips[1:]] == [
        split_of(OTHER_SHA, c.clip, SHA) for c in by_video[OTHER_SHA]
    ]
    assert ids[0] == clip_id(SHA, LabelClip(0, 0))
    assert rows[1].endswith(",0,0,100,50,test,in_front_of_player,main")
    assert (tmp_path / "out" / ids[0] / "Label.csv").read_text().splitlines()[1] == (
        "0000000.jpg,0,0,0,changed,"
    )


def test_a_label_on_a_frame_no_longer_in_a_main_view_segment_is_refused(tmp_path: Path) -> None:
    db, match_id, _sha256 = _labelling_match(tmp_path)
    url = f"/api/matches/{match_id}/ball-labels"
    absent = {"state": "absent"}
    with _client(db, tmp_path) as client:
        client.post(f"{url}/clips", json={"start_frame": 2, "end_frame": 4})
        client.put(f"{url}/frames", json=[{"frame": 3, "label": absent}])
        with RallyLog.open(db) as log:
            log.replace_play_segments(match_id, (PlaySegment(0, 2, CameraView.MAIN),))

        relabel = client.put(f"{url}/frames", json=[{"frame": 3, "label": absent}])
        cleared = client.put(f"{url}/frames", json=[{"frame": 3, "label": None}])

    assert relabel.status_code == 409
    assert "no longer in a Main View or Sideline View Play Segment" in relabel.json()["detail"]
    assert cleared.status_code == 204


def test_matches_sharing_a_video_label_all_its_play_segments_from_any_of_them(
    tmp_path: Path,
) -> None:
    db, first, sha256 = _labelling_match(tmp_path)
    tournament, team_a, team_b, roster = _make_roster()
    with RallyLog.open(db) as log:
        source = log.get_match_summary(first).source_video
        log.save_tournament(tournament)
        for player in roster.players:
            log.save_player(player)
        log.save_team(team_a)
        log.save_team(team_b)
        log.save_match(
            Match(
                id=roster.match_id,
                tournament_id=tournament.id,
                team_a_id=team_a.id,
                team_b_id=team_b.id,
                source_video=source,
            )
        )
        log.set_match_video_sha256(roster.match_id, sha256, expected_source=source)
        log.replace_play_segments(first, (PlaySegment(0, 4, CameraView.MAIN),))
        log.replace_play_segments(
            roster.match_id,
            (PlaySegment(3, 5, CameraView.MAIN), PlaySegment(6, 9, CameraView.MAIN)),
        )
    contact = {
        "state": "visible",
        "point": {"x": 0.5, "y": 0.5},
        "mark": "contact",
        "consulted": False,
    }

    with _client(db, tmp_path) as client:
        url = f"/api/matches/{first}/ball-labels"
        clip = client.post(
            f"{url}/clips", json={"start_frame": 6, "end_frame": 8, "events_only": True}
        )
        saved = client.put(f"{url}/frames", json=[{"frame": 7, "label": contact}])
        seen = client.get(url).json()
        other = client.get(f"/api/matches/{roster.match_id}/ball-labels").json()
        # A clip made in the hidden (3, 5) from its own Match still saves from this one.
        client.post(
            f"/api/matches/{roster.match_id}/ball-labels/clips",
            json={"start_frame": 5, "end_frame": 5, "events_only": True},
        )
        hidden = client.put(f"{url}/frames", json=[{"frame": 5, "label": contact}])
        with RallyLog.open(db) as log:
            log.replace_play_segments(roster.match_id, (PlaySegment(3, 5, CameraView.MAIN),))
        all_hidden = client.get(url).json()

    assert hidden.status_code == 204
    # The other Match counts even when every one of its Play Segments is hidden.
    assert [s["other_match"] for s in all_hidden["segments"]] == [None]
    assert all_hidden["other_matches"] == 1
    assert (clip.status_code, saved.status_code) == (200, 204)
    # The open Match's Play Segment wins where another Match's overlaps it.
    assert [(s["start_frame"], s["end_frame"]) for s in seen["segments"]] == [(0, 4), (6, 9)]
    assert (seen["other_matches"], other["other_matches"]) == (1, 1)
    assert seen["segments"][0]["other_match"] is None
    assert tournament.name in seen["segments"][1]["other_match"]
    assert [s["start_frame"] for s in other["segments"]] == [3, 6]
    assert [s["other_match"] for s in other["segments"]] == [None, None]
    assert seen["clips"] == other["clips"]
    assert [label["mark"] for label in seen["clips"][0]["labels"]] == ["contact"]


def test_a_match_sharing_its_video_with_a_gold_set_match_is_refused(tmp_path: Path) -> None:
    db, match_id, sha256 = _labelling_match(tmp_path)
    tournament, team_a, team_b, roster = _make_roster()
    with RallyLog.open(db) as log:
        source = log.get_match_summary(match_id).source_video
        log.save_tournament(tournament)
        for player in roster.players:
            log.save_player(player)
        log.save_team(team_a)
        log.save_team(team_b)
        log.save_match(
            Match(
                id=roster.match_id,
                tournament_id=tournament.id,
                team_a_id=team_a.id,
                team_b_id=team_b.id,
                source_video=source,
            )
        )
        log.set_match_video_sha256(roster.match_id, sha256, expected_source=source)
        log.set_match_gold_set(roster.match_id, True)

    with _client(db, tmp_path) as client:
        refused = client.get(f"/api/matches/{match_id}/ball-labels")

    assert refused.status_code == 409
    assert "belongs to a Match in the Gold Set" in refused.json()["detail"]


def test_a_batch_with_one_bad_label_saves_nothing(tmp_path: Path) -> None:
    db, match_id, sha256 = _labelling_match(tmp_path)
    url = f"/api/matches/{match_id}/ball-labels"
    with _client(db, tmp_path) as client:
        client.post(f"{url}/clips", json={"start_frame": 2, "end_frame": 4})
        refused = client.put(
            f"{url}/frames",
            json=[
                {"frame": 3, "label": {"state": "absent"}},
                {"frame": 9, "label": {"state": "absent"}},
            ],
        )
        [clip] = client.get(url).json()["clips"]

    assert refused.status_code == 422
    assert clip["labels"] == []
    with BallLabelStore.open(default_ball_labels_path(db)) as store:
        with pytest.raises(LabelOutsideClipError):
            store.put_labels(
                sha256,
                {
                    3: _keyframe(3, LabelState.ABSENT, None, None),
                    9: _keyframe(9, LabelState.ABSENT, None, None),
                },
            )
        assert store.clips(sha256)[0].labels == ()


def test_the_gold_set_flag_over_http_keeps_review_and_can_be_cleared(tmp_path: Path) -> None:
    db, match_id, _sha256 = _labelling_match(tmp_path)
    with duckdb.connect(db) as raw:
        raw.execute("UPDATE matches SET reviewed = TRUE WHERE id = ?", [match_id])

    with _client(db, tmp_path) as client:
        flagged = client.patch(f"/api/matches/{match_id}", json={"gold_set": True})
        null = client.patch(f"/api/matches/{match_id}", json={"gold_set": None})
        refused = client.get(f"/api/matches/{match_id}/ball-labels")
        cleared = client.patch(f"/api/matches/{match_id}", json={"gold_set": False})
        allowed = client.get(f"/api/matches/{match_id}/ball-labels")

    assert (flagged.json()["gold_set"], flagged.json()["reviewed"]) == (True, True)
    assert null.status_code == 422
    assert refused.status_code == 409
    assert (cleared.json()["gold_set"], cleared.json()["reviewed"]) == (False, True)
    assert allowed.status_code == 200


def test_http_labels_resizes_and_exports_sideline_view_clips(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db, match_id, sha256 = _labelling_match(tmp_path)
    url = f"/api/matches/{match_id}/ball-labels"

    cache = BallTrackingCache(default_ball_cache_dir(db), model=DEFAULT_BALL_MODEL_ID)
    side_points = tuple(BallPoint(0.625, 0.375, 0.875) if f % 2 == 0 else None for f in range(17))
    side_ball = SegmentBall(20, 36, DEFAULT_BALL_MODEL_ID, side_points, DeviceKind.CPU)
    cache.put(
        sha256,
        SIDELINE_SEGMENT,
        encode_payload(cache.request(sha256, SIDELINE_SEGMENT), side_ball),
    )

    with _client(db, tmp_path) as client:
        overview = client.get(url).json()
        assert overview["segments"] == [
            {
                "start_frame": 0,
                "end_frame": 16,
                "camera_view": "main",
                "ball_tracked": True,
                "other_match": None,
            },
            {
                "start_frame": 20,
                "end_frame": 36,
                "camera_view": "sideline",
                "ball_tracked": True,
                "other_match": None,
            },
        ]

        with RallyLog.open(db) as log:
            log.replace_play_segments(
                match_id,
                (PlaySegment(0, 19, CameraView.MAIN), PlaySegment(20, 36, CameraView.SIDELINE)),
            )
        cross_view = client.post(f"{url}/clips", json={"start_frame": 18, "end_frame": 21})
        assert cross_view.status_code == 422
        with RallyLog.open(db) as log:
            log.replace_play_segments(match_id, (MAIN_SEGMENT, SIDELINE_SEGMENT))

        side_proposals = client.get(
            f"{url}/proposals", params={"start_frame": 20, "end_frame": 22}
        ).json()["proposals"]
        assert side_proposals == [
            {"point": {"x": 0.625, "y": 0.375}, "confidence": 0.875},
            None,
            {"point": {"x": 0.625, "y": 0.375}, "confidence": 0.875},
        ]

        main_added = client.post(f"{url}/clips", json={"start_frame": 2, "end_frame": 3})
        side_added = client.post(f"{url}/clips", json={"start_frame": 20, "end_frame": 22})
        assert main_added.status_code == 200 and main_added.json()["camera_view"] == "main"
        assert side_added.status_code == 200 and side_added.json()["camera_view"] == "sideline"

        assert (
            client.put(
                f"{url}/frames",
                json=[
                    {"frame": 2, "label": {"state": "visible", "point": {"x": 0.5, "y": 0.25}}},
                    {"frame": 3, "label": {"state": "absent"}},
                    {
                        "frame": 20,
                        "label": {"state": "visible", "point": {"x": 0.625, "y": 0.375}},
                    },
                    {"frame": 21, "label": {"state": "absent"}},
                    {"frame": 22, "label": {"state": "visible", "point": {"x": 0.75, "y": 0.5}}},
                ],
            ).status_code
            == 204
        )
        resized = client.put(f"{url}/clips/20", json={"start_frame": 21, "end_frame": 22})
        assert resized.status_code == 200
        assert resized.json()["camera_view"] == "sideline"
        assert [label["source"] for label in resized.json()["labels"]] == ["confirmed", "changed"]
        assert (
            client.put(f"{url}/clips/21", json={"start_frame": 15, "end_frame": 22}).status_code
            == 422
        )

    out = tmp_path / "export"
    assert main(["ball-labels", "export", str(out), "--db", str(db)]) == 0
    capsys.readouterr()
    rows = (out / "clips.csv").read_text().splitlines()
    assert rows[0].endswith(",camera_view")
    views_by_range = {
        (int(cols[3]), int(cols[4])): cols[-1] for cols in (row.split(",") for row in rows[1:])
    }
    assert views_by_range == {(2, 3): "main", (21, 22): "sideline"}


def test_http_test_video_allows_sideline_clips_without_tracking(tmp_path: Path) -> None:
    db, match_id, _sha256 = _labelling_match(tmp_path)
    shutil.rmtree(default_ball_cache_dir(db))
    url = f"/api/matches/{match_id}/ball-labels"

    with _client(db, tmp_path) as client:
        assert client.put(f"{url}/test-video", json={"test": True}).status_code == 200
        added = client.post(f"{url}/clips", json={"start_frame": 22, "end_frame": 23})
        assert added.status_code == 200
        assert added.json()["camera_view"] == "sideline"
        assert added.json()["split"] == "test"
        assert (
            client.put(
                f"{url}/frames",
                json=[
                    {"frame": 22, "label": {"state": "visible", "point": {"x": 0.3, "y": 0.4}}},
                    {"frame": 23, "label": {"state": "absent"}},
                ],
            ).status_code
            == 204
        )
        [clip] = client.get(url).json()["clips"]

    assert clip["camera_view"] == "sideline"
    assert clip["finished"] is True
    assert [(label["source"], label["proposal_model"]) for label in clip["labels"]] == [
        ("changed", None),
        ("changed", None),
    ]


def test_http_ball_labels_switch_models_live_and_record_new_model(tmp_path: Path) -> None:
    db, match_id, sha256 = _labelling_match(tmp_path)
    url = f"/api/matches/{match_id}/ball-labels"
    tennis_point = {"x": 0.75, "y": 0.625}

    with _client(db, tmp_path) as client:
        overview_a = client.get(url).json()
        assert overview_a["segments"][0]["ball_tracked"] is True
        props_a = client.get(f"{url}/proposals", params={"start_frame": 2, "end_frame": 3}).json()
        assert props_a["model"] == DEFAULT_BALL_MODEL_ID
        assert props_a["proposals"] == [PROPOSED, None]

        assert client.put("/api/ball-model", json={"model": TENNIS_MODEL_ID}).status_code == 200
        overview_b_untracked = client.get(url).json()
        assert overview_b_untracked["segments"][0]["ball_tracked"] is False
        props_b_untracked = client.get(
            f"{url}/proposals", params={"start_frame": 2, "end_frame": 3}
        ).json()
        assert props_b_untracked["model"] is None
        assert props_b_untracked["proposals"] == [None, None]

        cache_b = BallTrackingCache(default_ball_cache_dir(db), model=TENNIS_MODEL_ID)
        pts_b = tuple(
            BallPoint(tennis_point["x"], tennis_point["y"], 0.875) if f % 2 == 0 else None
            for f in range(17)
        )
        raw_b = SegmentBall(0, 16, TENNIS_MODEL_ID, pts_b, DeviceKind.CPU)
        cache_b.put(
            sha256, MAIN_SEGMENT, encode_payload(cache_b.request(sha256, MAIN_SEGMENT), raw_b)
        )

        overview_b = client.get(url).json()
        assert overview_b["segments"][0]["ball_tracked"] is True
        props_b = client.get(f"{url}/proposals", params={"start_frame": 2, "end_frame": 3}).json()
        assert props_b["model"] == TENNIS_MODEL_ID
        assert props_b["proposals"] == [
            {"point": tennis_point, "confidence": 0.875},
            None,
        ]

        assert client.post(f"{url}/clips", json={"start_frame": 2, "end_frame": 4}).is_success
        assert (
            client.put(
                f"{url}/frames",
                json=[{"frame": 2, "label": {"state": "visible", "point": tennis_point}}],
            ).status_code
            == 204
        )

        assert (
            client.put("/api/ball-model", json={"model": DEFAULT_BALL_MODEL_ID}).status_code == 200
        )
        props_a_again = client.get(
            f"{url}/proposals", params={"start_frame": 2, "end_frame": 4}
        ).json()
        assert props_a_again["model"] == DEFAULT_BALL_MODEL_ID
        assert props_a_again["proposals"] == [PROPOSED, None, PROPOSED]
        assert (
            client.put(
                f"{url}/frames",
                json=[{"frame": 4, "label": {"state": "visible", "point": PROPOSED["point"]}}],
            ).status_code
            == 204
        )

        [clip] = client.get(url).json()["clips"]

    by_frame = {label["frame"]: label for label in clip["labels"]}
    assert (by_frame[2]["source"], by_frame[2]["proposal_model"]) == ("confirmed", TENNIS_MODEL_ID)
    assert (by_frame[4]["source"], by_frame[4]["proposal_model"]) == (
        "confirmed",
        DEFAULT_BALL_MODEL_ID,
    )


def test_http_put_frames_uses_explicit_proposal_model_after_active_model_switches(
    tmp_path: Path,
) -> None:
    db, match_id, sha256 = _labelling_match(tmp_path, FLYING_FROM_FRAME_3)
    url = f"/api/matches/{match_id}/ball-labels"
    model_a, model_b = DEFAULT_BALL_MODEL_ID, TENNIS_MODEL_ID

    cache_b = BallTrackingCache(default_ball_cache_dir(db), model=model_b)
    pts_b = tuple(
        None if f < 3 else BallPoint(0.20 + 0.01 * (f - 6), 0.80, 0.85) for f in range(17)
    )
    raw_b = SegmentBall(0, 16, model_b, pts_b, DeviceKind.CPU)
    cache_b.put(sha256, MAIN_SEGMENT, encode_payload(cache_b.request(sha256, MAIN_SEGMENT), raw_b))

    with _client(db, tmp_path) as client:
        props_a = client.get(f"{url}/proposals", params={"start_frame": 6, "end_frame": 7}).json()
        assert props_a["model"] == model_a
        assert props_a["suspects"] == [[], []]
        point_a6 = props_a["proposals"][0]["point"]
        point_a7 = props_a["proposals"][1]["point"]

        assert client.put("/api/ball-model", json={"model": model_b}).status_code == 200
        props_b = client.get(f"{url}/proposals", params={"start_frame": 6, "end_frame": 7}).json()
        assert props_b["model"] == model_b
        assert props_b["proposals"][0]["point"] != point_a6

        assert client.post(f"{url}/clips", json={"start_frame": 6, "end_frame": 8}).is_success
        saved = client.put(
            f"{url}/frames",
            json=[
                {
                    "frame": 6,
                    "label": {
                        "state": "visible",
                        "point": point_a6,
                        "proposal_model": model_a,
                    },
                },
                {
                    "frame": 7,
                    "label": {
                        "state": "visible",
                        "point": point_a7,
                        "kind": "bulk_accepted",
                        "proposal_model": model_a,
                    },
                },
                {
                    "frame": 8,
                    "label": {
                        "state": "absent",
                        "consulted": False,
                        "proposal_model": "wasb-sbdt/unknown",
                    },
                },
            ],
        )
        assert saved.status_code == 204

        unknown = client.put(
            f"{url}/frames",
            json=[
                {
                    "frame": 6,
                    "label": {
                        "state": "visible",
                        "point": point_a6,
                        "proposal_model": "wasb-sbdt/unknown",
                    },
                }
            ],
        )
        assert unknown.status_code == 409
        assert "not known to this version of pb-tokei" in unknown.json()["detail"]

        [clip] = client.get(url).json()["clips"]

    by_frame = {label["frame"]: label for label in clip["labels"]}
    assert by_frame[6]["source"] == "confirmed"
    assert by_frame[6]["proposal"] == props_a["proposals"][0]
    assert by_frame[6]["proposal_model"] == model_a
    assert by_frame[7]["source"] == "bulk_accepted"
    assert by_frame[7]["proposal"] == props_a["proposals"][1]
    assert by_frame[7]["proposal_model"] == model_a
    assert (by_frame[8]["source"], by_frame[8]["proposal"], by_frame[8]["proposal_model"]) == (
        "changed",
        None,
        None,
    )
