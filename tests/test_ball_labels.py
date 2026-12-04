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

from pb_tokei import main
from pb_tokei.annotate.app import create_app
from pb_tokei.annotate.ball_labels import BallLabelService, BallLabelTarget
from pb_tokei.ball_labels import (
    BALL_LABELS_FILE_NAME,
    BallLabel,
    BallLabelStore,
    ClipOverlapError,
    ImagePoint,
    LabelClip,
    LabelledClip,
    LabelOutsideClipError,
    LabelSource,
    LabelState,
    NewerBallLabelsError,
    Proposal,
    default_ball_labels_path,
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
from pb_tokei.vision_tasks.ball import (
    DEFAULT_BALL_MODEL_ID,
    METHOD_VERSION,
    BallPoint,
    SegmentBall,
    encode_payload,
)

SHA = "a" * 64
OTHER_SHA = "b" * 64
POINT = ImagePoint(0.5, 0.25)
PROPOSAL = Proposal(POINT, 0.75)


def _labels() -> dict[int, BallLabel | None]:
    return {
        10: BallLabel(10, LabelState.VISIBLE, POINT, PROPOSAL),
        11: BallLabel(11, LabelState.VISIBLE, ImagePoint(0.4, 0.3), PROPOSAL),
        12: BallLabel(12, LabelState.OCCLUDED, None, None),
        13: BallLabel(13, LabelState.ABSENT, None, None),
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

        outside = BallLabel(30, LabelState.ABSENT, None, None)
        with pytest.raises(LabelOutsideClipError):
            store.put_labels(SHA, {10: _labels()[10], 30: outside})
        # All or nothing: frame 10 wasn't written either.
        assert [c.labels for c in store.clips(SHA)] == [(), ()]


def test_deleting_a_clip_deletes_its_labels_only(tmp_path: Path) -> None:
    with BallLabelStore.open(tmp_path / BALL_LABELS_FILE_NAME) as store:
        store.add_clip(SHA, LabelClip(10, 13))
        store.add_clip(SHA, LabelClip(14, 14))
        store.put_labels(SHA, {**_labels(), 14: BallLabel(14, LabelState.ABSENT, None, None)})

        store.delete_clip(SHA, 10)
        store.delete_clip(SHA, 10)

        [clip] = store.clips(SHA)
        store.add_clip(SHA, LabelClip(10, 13))
        assert store.clips(SHA)[0].labels == ()
    assert clip.clip == LabelClip(14, 14)
    assert clip.finished


def test_illegal_labels_are_rejected_at_construction_and_by_the_file(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="needs a point"):
        BallLabel(1, LabelState.VISIBLE, None, None)
    with pytest.raises(ValueError, match="no point"):
        BallLabel(1, LabelState.ABSENT, POINT, None)
    with pytest.raises(ValueError, match="between 0 and 1"):
        ImagePoint(1.5, 0.5)
    with pytest.raises(ValueError):
        LabelClip(5, 4)

    path = tmp_path / BALL_LABELS_FILE_NAME
    with BallLabelStore.open(path):
        pass
    with sqlite3.connect(path) as db, pytest.raises(sqlite3.IntegrityError):
        db.execute(
            "INSERT INTO labels (video_sha256, frame, state, source) "
            "VALUES (?, 1, 'visible', 'changed')",
            [SHA],
        )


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


def _labelling_match(tmp_path: Path) -> tuple[Path, MatchId, str]:
    """A Match whose Main View Play Segment's ball points are cached: a detection on even
    frames, none on odd ones."""
    db, match_id, _roster, conv = _setup_api_match(tmp_path)
    sha256 = video_sha256(conv)
    with RallyLog.open(db) as log:
        source = log.get_match_summary(match_id).source_video
        log.replace_calibrations(match_id, CameraView.MAIN, ())
        log.replace_play_segments(match_id, (MAIN_SEGMENT, SIDELINE_SEGMENT))
        log.set_match_video_sha256(match_id, sha256, expected_source=source)
    cache = BallTrackingCache(default_ball_cache_dir(db))
    points = tuple(BallPoint(0.5, 0.25, 0.75) if f % 2 == 0 else None for f in range(17))
    ball = SegmentBall(0, 16, DEFAULT_BALL_MODEL_ID, points, DeviceKind.CPU)
    cache.put(sha256, MAIN_SEGMENT, encode_payload(cache.request(sha256, MAIN_SEGMENT), ball))
    return db, match_id, sha256


def _client(db: Path, tmp_path: Path) -> TestClient:
    static = tmp_path / "static"
    static.mkdir(exist_ok=True)
    return TestClient(create_app(db, static_dir=static), base_url=LOCAL, headers={"Origin": LOCAL})


def test_http_labels_a_clip_with_proposals_from_the_ball_cache(tmp_path: Path) -> None:
    db, match_id, _sha256 = _labelling_match(tmp_path)
    url = f"/api/matches/{match_id}/ball-labels"

    with _client(db, tmp_path) as client:
        assert client.get(url).json() == {
            "segments": [{"start_frame": 0, "end_frame": 16, "ball_tracked": True}],
            "clips": [],
        }
        proposals = client.get(f"{url}/proposals", params={"start_frame": 2, "end_frame": 5})
        assert proposals.json()["proposals"] == [PROPOSED, None, PROPOSED, None]

        for start, end in ((20, 25), (10, 18)):
            refused = client.post(f"{url}/clips", json={"start_frame": start, "end_frame": end})
            assert refused.status_code == 422
            assert "Main View Play Segment" in refused.json()["detail"]
        added = client.post(f"{url}/clips", json={"start_frame": 2, "end_frame": 4})
        assert added.json() == {"start_frame": 2, "end_frame": 4, "finished": False, "labels": []}
        overlap = client.post(f"{url}/clips", json={"start_frame": 4, "end_frame": 6})
        assert overlap.status_code == 409

        saved = client.put(
            f"{url}/frames",
            json=[
                {"frame": 2, "label": {"state": "visible", "point": {"x": 0.5, "y": 0.25}}},
                {"frame": 3, "label": {"state": "absent"}},
                {"frame": 4, "label": {"state": "occluded", "point": {"x": 0.5, "y": 0.25}}},
            ],
        )
        assert saved.status_code == 204
        [clip] = client.get(url).json()["clips"]

        outside = client.put(f"{url}/frames", json=[{"frame": 9, "label": {"state": "absent"}}])
        no_point = client.put(f"{url}/frames", json=[{"frame": 2, "label": {"state": "visible"}}])
        assert (outside.status_code, no_point.status_code) == (422, 422)

        assert client.delete(f"{url}/clips/2").status_code == 204
        assert client.get(url).json()["clips"] == []

    assert clip == {
        "start_frame": 2,
        "end_frame": 4,
        "finished": True,
        "labels": [
            {
                "frame": 2,
                "state": "visible",
                "point": {"x": 0.5, "y": 0.25},
                "source": "confirmed",
                "proposal": PROPOSED,
            },
            {"frame": 3, "state": "absent", "point": None, "source": "confirmed", "proposal": None},
            {
                "frame": 4,
                "state": "occluded",
                "point": {"x": 0.5, "y": 0.25},
                "source": "changed",
                "proposal": PROPOSED,
            },
        ],
    }
    assert (db.parent / BALL_LABELS_FILE_NAME).is_file()
    assert not (db.parent / DEFAULT_CACHE_DIR_NAME / BALL_LABELS_FILE_NAME).exists()


def test_labelling_a_segment_without_cached_ball_points_is_refused(tmp_path: Path) -> None:
    db, match_id, _sha256 = _labelling_match(tmp_path)
    url = f"/api/matches/{match_id}/ball-labels"
    absent = {"state": "absent"}
    with _client(db, tmp_path) as client:
        client.post(f"{url}/clips", json={"start_frame": 0, "end_frame": 1})
        client.put(f"{url}/frames", json=[{"frame": 0, "label": absent}])
        shutil.rmtree(default_ball_cache_dir(db))

        new_clip = client.post(f"{url}/clips", json={"start_frame": 5, "end_frame": 6})
        relabel = client.put(f"{url}/frames", json=[{"frame": 1, "label": absent}])
        cleared = client.put(f"{url}/frames", json=[{"frame": 0, "label": None}])

    assert (new_clip.status_code, relabel.status_code) == (409, 409)
    assert "Track the ball" in new_clip.json()["detail"]
    assert cleared.status_code == 204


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

    target = BallLabelTarget(sha256, (MAIN_SEGMENT,))
    bumped = BallLabelService(
        default_ball_labels_path(db),
        BallTrackingCache(default_ball_cache_dir(db), method_version=METHOD_VERSION + 1),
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
        ("POST", "/clips", {"start_frame": 0, "end_frame": 3}),
        ("DELETE", "/clips/0", None),
        ("PUT", "/frames", []),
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


def test_labelling_needs_converted_video(tmp_path: Path) -> None:
    db, match_id, _roster, conv = _setup_api_match(tmp_path)
    conv.unlink()

    with _client(db, tmp_path) as client:
        refused = client.get(f"/api/matches/{match_id}/ball-labels")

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
                2: BallLabel(2, LabelState.VISIBLE, POINT, PROPOSAL),
                3: BallLabel(3, LabelState.OCCLUDED, ImagePoint(0.25, 0.5), None),
                4: BallLabel(4, LabelState.ABSENT, None, None),
                8: BallLabel(8, LabelState.ABSENT, None, None),
            },
        )
        store.put_labels(gold_sha256, {0: BallLabel(0, LabelState.ABSENT, None, None)})
    out = tmp_path / "export"

    assert main(["ball-labels", "export", str(out), "--db", str(db)]) == 0

    captured = capsys.readouterr()
    clip = f"{sha256[:12]}_2_4"
    assert captured.out == f"Exported 1 Label Clip to {out}\n"
    assert f"Skipped 1 finished Label Clip of video {gold_sha256[:12]}" in captured.err
    assert "Gold Set" in captured.err
    assert "Skipped 1 unfinished Label Clip\n" in captured.err
    assert {p.name for p in out.iterdir()} == {clip, "clips.csv"}
    assert (out / "clips.csv").read_text() == (
        "clip,video_sha256,video_path,start_frame,end_frame,width,height\n"
        f"{clip},{sha256},{conv.resolve()},2,4,160,90\n"
    )
    assert (out / clip / "Label.csv").read_text() == (
        "file name,visibility,x-coordinate,y-coordinate\n"
        "0000002.jpg,1,79.50,22.00\n"
        "0000003.jpg,3,39.50,44.50\n"
        "0000004.jpg,0,0,0\n"
    )

    assert main(["ball-labels", "export", str(out), "--db", str(db)]) == 1
    assert "empty or new directory" in capsys.readouterr().err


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
    assert "no longer in a Main View Play Segment" in relabel.json()["detail"]
    assert cleared.status_code == 204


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
                    3: BallLabel(3, LabelState.ABSENT, None, None),
                    9: BallLabel(9, LabelState.ABSENT, None, None),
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
