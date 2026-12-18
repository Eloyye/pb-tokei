from __future__ import annotations

import math
from pathlib import Path
from uuid import uuid4

import pytest
from test_calibration import MAIN
from test_player_tracking import _det_at_court, _make_roster, _unit_emb

from pb_tokei.annotate.app import create_app
from pb_tokei.ball_labels import (
    BallLabelStore,
    BallMark,
    EventLabel,
    EventRange,
    default_ball_labels_path,
)
from pb_tokei.ball_tracking import BallTrackingCache, default_ball_cache_dir
from pb_tokei.calibration import fit_landmarks
from pb_tokei.cli import main
from pb_tokei.convert import video_sha256
from pb_tokei.player_tracking import (
    DEFAULT_DETECTION_STRIDE,
    PlayerTrackingCache,
    default_player_cache_dir,
)
from pb_tokei.player_vision import (
    DEFAULT_DETECTOR_MODEL_ID,
    DEFAULT_POSE_MODEL_ID,
    DeviceKind,
    PlayerTrackingError,
)
from pb_tokei.rally_log import (
    AnchorKind,
    Calibration,
    CameraView,
    Certainty,
    ContactKind,
    CourtPoint,
    Error,
    ErrorKind,
    Game,
    Match,
    MatchId,
    MatchRoster,
    PlayerAnchor,
    PlaySegment,
    Rally,
    RallyLog,
    Shot,
    SourceVideo,
    TeamEnd,
    observed,
)
from pb_tokei.vision_tasks.ball import (
    DEFAULT_BALL_MODEL_ID,
    BallPoint,
    SegmentBall,
)
from pb_tokei.vision_tasks.ball import encode_payload as encode_ball_payload
from pb_tokei.vision_tasks.player_layer1 import SegmentDetections
from pb_tokei.vision_tasks.player_layer1 import encode_payload as encode_player_payload
from pb_tokei.vision_tasks.request import sample_frames_for_segment

_DEFAULT_BOUNCE_GT_POINT = CourtPoint(2.5, 10.0)


def _add_eval_match(
    db: Path,
    slug: str,
    *,
    video_bytes: bytes = b"fake-converted-60fps-mp4",
    write_video_file: bool = True,
    record_sha256: bool = True,
    gold_set: bool = False,
    populate_caches: bool = True,
    populate_player_cache: bool = True,
    ball_model: str = DEFAULT_BALL_MODEL_ID,
    shot1_contact_frame: int = 12,
    bounce_gt_point: CourtPoint = _DEFAULT_BOUNCE_GT_POINT,
) -> tuple[MatchId, MatchRoster, str, Path]:
    tournament, team_a, team_b, roster = _make_roster()
    footage_dir = db.parent / "footage"
    footage_dir.mkdir(exist_ok=True)
    orig = footage_dir / f"{slug}.webm"
    conv = footage_dir / f"{slug}.60fps.mp4"
    orig.write_bytes(b"orig-" + slug.encode())
    conv.write_bytes(video_bytes)
    sha = video_sha256(conv)
    if not write_video_file:
        conv.unlink()

    seg = PlaySegment(0, 80, CameraView.MAIN)
    cal = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))
    h = fit_landmarks(MAIN.clicks())
    assert h is not None

    a1 = roster.team_a_players[0].id
    b1 = roster.team_b_players[0].id
    near_det = _det_at_court(h, -3.0, -10.0, emb=_unit_emb(0), box_w=0.08, box_h=0.22)
    far_det = _det_at_court(h, 3.0, 12.0, emb=_unit_emb(1), box_w=0.05, box_h=0.14)
    near_cx = 0.5 * (near_det.x1 + near_det.x2)
    near_cy = 0.5 * (near_det.y1 + near_det.y2)
    far_cx = 0.5 * (far_det.x1 + far_det.x2)
    far_cy = 0.5 * (far_det.y1 + far_det.y2)

    anchors = (
        PlayerAnchor(
            frame=0,
            player_id=a1,
            kind=AnchorKind.IDENTITY,
            image_x=near_cx,
            image_y=near_cy,
        ),
        PlayerAnchor(
            frame=0,
            player_id=b1,
            kind=AnchorKind.IDENTITY,
            image_x=far_cx,
            image_y=far_cy,
        ),
    )
    team_ends = (TeamEnd(effective_from_frame=0, near_team_id=roster.team_a_id),)

    rally = Rally(
        number=1,
        start_frame=0,
        end_frame=80,
        entries=(
            Shot(
                hitter_id=observed(a1),
                contact_frame=observed(shot1_contact_frame),
                bounce_frame=observed(34),
                landing=observed(bounce_gt_point),
            ),
            Shot(
                hitter_id=observed(b1),
                contact_frame=observed(46),
                contact_kind=observed(ContactKind.BOUNCE),
                landing=observed(CourtPoint(-9.0, -9.0)),
            ),
            Shot(
                hitter_id=observed(a1),
                contact_frame=observed(68),
                contact_kind=observed(ContactKind.VOLLEY),
                landing=observed(CourtPoint(0.0, 0.0)),
                error=Error(kind=observed(ErrorKind.NET)),
            ),
        ),
    )
    game = Game(number=1, rallies=(rally,))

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
                source_video=SourceVideo(
                    f"https://example.com/{slug}",
                    slug,
                    Path(f"footage/{slug}.webm"),
                ),
                play_segments=(seg,),
                calibrations=(cal,),
                games=(game,),
            )
        )
        if record_sha256:
            log.set_match_video_sha256(roster.match_id, sha)
        if populate_player_cache:
            log.replace_player_anchors(roster.match_id, anchors)
            log.replace_team_ends(roster.match_id, team_ends)
        if gold_set:
            log.set_match_gold_set(roster.match_id, True)

    if populate_caches:
        if populate_player_cache:
            player_cache = PlayerTrackingCache(default_player_cache_dir(db))
            samples = tuple(
                sample_frames_for_segment(seg.start_frame, seg.end_frame, DEFAULT_DETECTION_STRIDE)
            )
            raw_players = SegmentDetections(
                start_frame=seg.start_frame,
                end_frame=seg.end_frame,
                stride=DEFAULT_DETECTION_STRIDE,
                detector_model=DEFAULT_DETECTOR_MODEL_ID,
                pose_model=DEFAULT_POSE_MODEL_ID,
                sample_frames=samples,
                detections={f: (near_det, far_det) for f in samples},
                device=DeviceKind.CPU,
            )
            player_cache.put(
                sha,
                seg,
                encode_player_payload(player_cache.request(sha, seg), raw_players),
            )

        bounce_img = h.to_image(CourtPoint(1.5, 10.0))
        assert bounce_img is not None
        bx, by = bounce_img.x, bounce_img.y

        ball_pts: list[BallPoint | None] = []
        for f in range(seg.start_frame, seg.end_frame + 1):
            if f <= 10:
                t = 10 - f
                x = max(0.02, near_cx - 0.015 * t)
                y = near_cy
            elif f <= 34:
                u = (f - 10) / 24.0
                x = near_cx + u * (bx - near_cx)
                y = (1.0 - u) * near_cy + u * by - 0.22 * math.sin(math.pi * u)
            elif f <= 46:
                u = (f - 34) / 12.0
                x = bx + u * (far_cx - bx)
                y = by + u * (far_cy - by)
            elif f <= 68:
                u = (f - 46) / 22.0
                x = far_cx + u * (near_cx - far_cx)
                y = (1.0 - u) * far_cy + u * near_cy - 0.03 * (4.0 * u * (1.0 - u))
            else:
                t = f - 68
                x = max(0.02, near_cx - 0.016 * t)
                y = max(0.02, near_cy - 0.012 * t)
            ball_pts.append(BallPoint(x, y, 0.92))

        ball_cache = BallTrackingCache(default_ball_cache_dir(db), model=ball_model)
        raw_ball = SegmentBall(
            start_frame=seg.start_frame,
            end_frame=seg.end_frame,
            model=ball_model,
            points=tuple(ball_pts),
            device=DeviceKind.CPU,
        )
        ball_cache.put(
            sha,
            seg,
            encode_ball_payload(ball_cache.request(sha, seg), raw_ball),
        )

    return roster.match_id, roster, sha, conv


def _review(db: Path, sha: str, *drafts: EventRange) -> None:
    from dataclasses import replace

    with BallLabelStore.open(default_ball_labels_path(db)) as store:
        store.replace_event_ranges(sha, (), drafts)
        store.replace_event_ranges(sha, drafts, [replace(r, reviewed=True) for r in drafts])


def test_reviewed_ranges_score_without_rallies_or_clips(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    model = "tracknetv3/pickleball-v1"
    match_id, roster, sha, _ = _add_eval_match(db, "ranges", ball_model=model)
    with RallyLog.open(db) as log:
        log.replace_games(match_id, ())
        log.replace_play_segments(
            match_id,
            (PlaySegment(0, 80, CameraView.MAIN), PlaySegment(81, 150, CameraView.SIDELINE)),
        )
    _review(
        db,
        sha,
        EventRange(
            10,
            34,
            CameraView.MAIN,
            False,
            (
                EventLabel(BallMark.CONTACT, 10, Certainty.OBSERVED, roster.team_a_players[0].id),
                EventLabel(
                    BallMark.BOUNCE,
                    34,
                    Certainty.INFERRED,
                    landing=_DEFAULT_BOUNCE_GT_POINT,
                    landing_certainty=Certainty.OBSERVED,
                ),
                EventLabel(BallMark.CONTACT, None, Certainty.UNKNOWN),
            ),
        ),
        EventRange(45, 50, CameraView.MAIN, False),
        EventRange(81, 100, CameraView.SIDELINE, False),
    )
    args = ["ball-events", "eval", "--db", str(db), "--ball-model"]
    assert main([*args, DEFAULT_BALL_MODEL_ID]) == 1
    assert "Missing ball tracking" in capsys.readouterr().err
    assert main([*args, model]) == 0
    out = capsys.readouterr().out
    assert "Reviewed Main View ranges: 2" in out
    assert "Sideline View: 1 reviewed" in out
    assert "Unknown times: 1 contacts, 0 bounces" in out
    assert "Contacts: recall 100.0% (1/1)" in out
    assert "precision 50.0% (1/2) [95% CI 0.0% to 100.0%]" in out
    assert "Bounces Inferred: recall 100.0% (1/1)" in out
    assert "Bounce landing error Observed: matched 1/1, mean 1.00 ft" in out
    assert "Hitter agreement: 100.0% (1/1)" in out
    assert "insufficient" in out
    with RallyLog.open(db) as log:
        assert not log.get_games(match_id)


def test_reviewed_ranges_reject_stale_segments_duplicates_and_unreviewed_labels(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    mid, _, sha, _ = _add_eval_match(db, "one")
    args = ["ball-events", "eval", "--db", str(db)]
    draft = EventRange(0, 80, CameraView.MAIN, False)
    with BallLabelStore.open(default_ball_labels_path(db)) as store:
        store.replace_event_ranges(sha, (), (draft,))
    assert main(args) == 1
    assert "No reviewed Main View" in capsys.readouterr().err
    with BallLabelStore.open(default_ball_labels_path(db)) as store:
        store.replace_event_ranges(sha, (draft,), (EventRange(0, 80, CameraView.MAIN, True),))
    _add_eval_match(db, "two", populate_caches=False)
    assert main(args) == 1
    assert "same reviewed video" in capsys.readouterr().err
    assert main([*args, str(mid)]) == 0
    assert "precision 0.0% (0/3)" in capsys.readouterr().out
    with RallyLog.open(db) as log:
        log.replace_play_segments(mid, (PlaySegment(0, 79, CameraView.MAIN),))
    assert main([*args, str(mid)]) == 1
    assert "Play Segment" in capsys.readouterr().err


@pytest.mark.parametrize("reviewed_video", ["stored", "live", "neither"])
def test_changed_video_blocks_only_evaluation_of_affected_ranges(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], reviewed_video: str
) -> None:
    db = tmp_path / "log.duckdb"
    mid, _, stored, converted = _add_eval_match(db, "changed", populate_caches=False)
    converted.write_bytes(b"replacement footage")
    live = video_sha256(converted)
    _, _, other, _ = _add_eval_match(db, "other", video_bytes=b"other footage")
    draft = EventRange(0, 80, CameraView.MAIN, False)
    _review(db, other, draft)
    if reviewed_video != "neither":
        _review(db, stored if reviewed_video == "stored" else live, draft)

    code = main(["ball-events", "eval", "--db", str(db)])
    output = capsys.readouterr()
    if reviewed_video == "neither":
        assert code == 0
        assert "Reviewed Main View ranges: 1" in output.out
    else:
        assert code == 1
        assert f"Converted video changed for Match {mid}" in output.err


def test_ball_events_eval_uses_only_selected_models_tracks(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    model = "tracknetv3/pickleball-v1"
    _add_eval_match(db, "alternative", ball_model=model, shot1_contact_frame=13)
    args = ["ball-events", "eval", "--source", "shots", "--db", str(db), "--ball-model"]
    assert main([*args, DEFAULT_BALL_MODEL_ID]) == 1
    assert "Missing ball tracking" in capsys.readouterr().err
    assert main([*args, "unregistered"]) == 1
    assert "unregistered" in capsys.readouterr().err

    for _ in range(2):
        assert main([*args, model]) == 0
        out = capsys.readouterr().out
        assert model in out
        tight, loose = out.split("Ball events evaluation (±5 frames)")
        assert "Ball events evaluation (±2 frames)" in tight
        assert "Contacts Observed: recall 66.7% (2/3)" in tight
        assert "rule missed" in tight
        assert "Contacts Observed: recall 100.0% (3/3)" in loose
        assert "Bounces Observed: recall 100.0% (1/1)" in loose
        assert "95%" in loose


def test_ball_events_eval_requires_full_tracking_only_for_annotated_main_view(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    match_id, *_ = _add_eval_match(db, "partial")
    args = ["ball-events", "eval", "--source", "shots", "--db", str(db)]
    with RallyLog.open(db) as log:
        (first,) = log.get_play_segments(match_id)
        (game,) = log.get_games(match_id)
        second = Rally(
            number=2, start_frame=100, end_frame=150, entries=(Shot(contact_frame=observed(110)),)
        )
        log.replace_games(match_id, (Game(1, (*game.rallies, second)),))
        log.replace_play_segments(match_id, (first, PlaySegment(100, 150, CameraView.MAIN)))
    assert main(args) == 1
    captured = capsys.readouterr()
    assert "Missing ball tracking" in captured.err
    assert captured.out == ""

    with RallyLog.open(db) as log:
        log.replace_play_segments(
            match_id,
            (
                first,
                PlaySegment(100, 150, CameraView.SIDELINE),
                PlaySegment(151, 200, CameraView.MAIN),
            ),
        )
    assert main(args) == 0
    assert "Matches evaluated: 1, Rallies: 1" in capsys.readouterr().out


def test_ball_events_eval_refuses_unreadable_tracks(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    match_id, _, sha, _ = _add_eval_match(db, "corrupt")
    with RallyLog.open(db) as log:
        (segment,) = log.get_play_segments(match_id)
    cache = BallTrackingCache(default_ball_cache_dir(db), model=DEFAULT_BALL_MODEL_ID)
    cache.put(sha, segment, b"invalid")
    assert main(["ball-events", "eval", "--source", "shots", "--db", str(db)]) == 1
    assert "Cannot read" in capsys.readouterr().err


def test_ball_events_eval_refuses_missing_events_after_solving(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    db = tmp_path / "log.duckdb"
    _add_eval_match(db, "missing-events")
    monkeypatch.setattr(BallTrackingCache, "load_or_detect_events", lambda *a, **kw: None)
    assert main(["ball-events", "eval", "--source", "shots", "--db", str(db)]) == 1
    assert "Cannot load events" in capsys.readouterr().err


def test_ball_events_eval_refuses_a_baseline_without_shots(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    match_id, *_ = _add_eval_match(db, "unlabelled", populate_caches=False)
    with RallyLog.open(db) as log:
        log.replace_games(match_id, ())
    assert main(["ball-events", "eval", "--source", "shots", "--db", str(db)]) == 1
    captured = capsys.readouterr()
    assert "No scorable Main View Shots" in captured.err
    assert captured.out == ""


def test_ball_events_eval_happy_path_scores_contacts_hitters_bounces_and_writes_cache(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    match_id, _roster, _sha, _conv = _add_eval_match(
        db,
        "happy",
        shot1_contact_frame=10,
        bounce_gt_point=CourtPoint(2.5, 10.0),
    )

    code = main(["ball-events", "eval", "--source", "shots", str(match_id), "--db", str(db)])
    captured = capsys.readouterr()

    assert code == 0
    assert "Ball events evaluation (±5 frames)" in captured.out
    assert "Matches evaluated: 1, Rallies: 1" in captured.out
    assert "recall 100.0% (3/3)" in captured.out
    assert "precision 100.0% (3/3)" in captured.out
    assert "mean error 0.00 frames" in captured.out
    assert "Hitter agreement: 100.0% (3/3)" in captured.out
    assert (
        "Bounce landing error: matched 1/1, mean 1.00 ft [95% CI 1.00 to 1.00], "
        "median 1.00 ft, max 1.00 ft" in captured.out
    )

    cache_dir = default_ball_cache_dir(db)
    assert len(list(cache_dir.glob("ball_events_*.json"))) == 1
    assert len(list(cache_dir.glob("ball_l2_*.npz"))) == 1


def test_ball_events_eval_works_from_cached_l1_when_video_file_is_absent(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    match_id, _roster, _sha, conv = _add_eval_match(
        db,
        "cached-only",
        write_video_file=False,
        record_sha256=True,
        shot1_contact_frame=10,
    )
    assert not conv.exists()

    code = main(["ball-events", "eval", "--source", "shots", str(match_id), "--db", str(db)])
    captured = capsys.readouterr()

    assert code == 0
    assert "recall 100.0% (3/3)" in captured.out
    assert "Hitter agreement: 100.0% (3/3)" in captured.out
    assert "Bounce landing error: matched 1/1" in captured.out


def test_ball_events_eval_without_player_l1_or_anchors_skips_player_l2_and_scores_bounces(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    match_id, _roster, _sha, _conv = _add_eval_match(
        db,
        "ball-only",
        populate_player_cache=False,
        shot1_contact_frame=10,
        bounce_gt_point=CourtPoint(2.5, 10.0),
    )

    code = main(["ball-events", "eval", "--source", "shots", str(match_id), "--db", str(db)])
    captured = capsys.readouterr()

    assert code == 0
    assert "recall 0.0% (0/3)" in captured.out
    assert "precision n/a (0/0)" in captured.out
    assert "Bounce landing error: matched 1/1, mean 1.00 ft" in captured.out
    assert not default_player_cache_dir(db).exists()
    assert len(list(default_ball_cache_dir(db).glob("ball_events_*.json"))) == 1


def test_ball_events_eval_refuses_explicit_gold_set_match(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    gold_id, _roster, _sha, _conv = _add_eval_match(db, "gold", gold_set=True)
    normal_id, _r2, _s2, _c2 = _add_eval_match(
        db, "normal", video_bytes=b"distinct-normal-video", gold_set=False
    )

    code = main(["ball-events", "eval", str(gold_id), "--db", str(db)])
    captured = capsys.readouterr()
    assert code == 1
    assert captured.out == ""
    assert str(gold_id) in captured.err
    assert "it is in the Gold Set" in captured.err
    assert list(default_ball_cache_dir(db).glob("ball_events_*.json")) == []

    code_mixed = main(["ball-events", "eval", str(normal_id), str(gold_id), "--db", str(db)])
    captured_mixed = capsys.readouterr()
    assert code_mixed == 1
    assert captured_mixed.out == ""
    assert str(gold_id) in captured_mixed.err
    assert "it is in the Gold Set" in captured_mixed.err
    assert list(default_ball_cache_dir(db).glob("ball_events_*.json")) == []


def test_ball_events_eval_refuses_non_gold_match_sharing_gold_set_video_sha256(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    shared_bytes = b"shared-converted-video-bytes"
    _gold_id, _r1, _sha1, _c1 = _add_eval_match(
        db,
        "gold-origin",
        video_bytes=shared_bytes,
        gold_set=True,
        populate_caches=False,
    )
    same_recorded_id, _r2, _sha2, _c2 = _add_eval_match(
        db,
        "shared-recorded",
        video_bytes=shared_bytes,
        write_video_file=False,
        record_sha256=True,
        gold_set=False,
    )
    same_live_id, _r3, _sha3, _c3 = _add_eval_match(
        db,
        "shared-live",
        video_bytes=shared_bytes,
        write_video_file=True,
        record_sha256=False,
        gold_set=False,
    )

    for target_id in (same_recorded_id, same_live_id):
        code = main(["ball-events", "eval", str(target_id), "--db", str(db)])
        captured = capsys.readouterr()
        assert code == 1
        assert captured.out == ""
        assert str(target_id) in captured.err
        assert "its converted video belongs to a Gold Set Match" in captured.err
    assert list(default_ball_cache_dir(db).glob("ball_events_*.json")) == []


def test_ball_events_eval_db_wide_on_mixed_db_skips_gold_set_and_scores_normal_match(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    normal_id, _r1, _sha1, _c1 = _add_eval_match(
        db,
        "normal",
        video_bytes=b"normal-video",
        gold_set=False,
        shot1_contact_frame=10,
    )
    gold_id, _r2, _sha2, _c2 = _add_eval_match(
        db,
        "gold",
        video_bytes=b"gold-video",
        gold_set=True,
        shot1_contact_frame=10,
    )

    code = main(["ball-events", "eval", "--source", "shots", "--db", str(db)])
    captured = capsys.readouterr()

    assert code == 0
    assert f"Refused Gold Set Match {gold_id}" in captured.err
    assert str(normal_id) not in captured.err
    assert "Matches evaluated: 1 (refused Gold Set: 1), Rallies: 1" in captured.out
    assert "recall 100.0% (3/3)" in captured.out
    assert "precision 100.0% (3/3)" in captured.out
    assert len(list(default_ball_cache_dir(db).glob("ball_events_*.json"))) == 1


def test_ball_events_eval_db_wide_on_gold_set_only_db_refuses_and_exits_1(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    gold_id, _roster, _sha, _conv = _add_eval_match(db, "gold-only", gold_set=True)

    code = main(["ball-events", "eval", "--db", str(db)])
    captured = capsys.readouterr()

    assert code == 1
    assert captured.out == ""
    assert f"Refused Gold Set Match {gold_id}: it is in the Gold Set" in captured.err
    assert "1 Gold Set Match refused" in captured.err
    assert list(default_ball_cache_dir(db).glob("ball_events_*.json")) == []


def test_ball_events_eval_tolerance_controls_contact_matching(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    match_id, _roster, _sha, _conv = _add_eval_match(
        db,
        "tol",
        shot1_contact_frame=13,
    )

    code_loose = main(
        [
            "ball-events",
            "eval",
            "--source",
            "shots",
            str(match_id),
            "--tolerance",
            "3",
            "--db",
            str(db),
        ]
    )
    out_loose = capsys.readouterr().out
    assert code_loose == 0
    assert out_loose.count("Ball events evaluation") == 1
    assert "Ball events evaluation (±3 frames)" in out_loose
    assert "recall 100.0% (3/3)" in out_loose
    assert "precision 100.0% (3/3)" in out_loose
    assert "mean error 1.00 frames" in out_loose

    code_tight = main(
        [
            "ball-events",
            "eval",
            "--source",
            "shots",
            str(match_id),
            "--tolerance",
            "2",
            "--db",
            str(db),
        ]
    )
    out_tight = capsys.readouterr().out
    assert code_tight == 0
    assert "Ball events evaluation (±2 frames)" in out_tight
    assert "recall 66.7% (2/3)" in out_tight
    assert "precision 66.7% (2/3)" in out_tight
    assert "mean error 0.00 frames" in out_tight


def test_ball_events_eval_rejects_invalid_args_and_missing_inputs(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    match_id, _roster, _sha, _conv = _add_eval_match(db, "err")

    with pytest.raises(SystemExit) as neg_exc:
        main(["ball-events", "eval", str(match_id), "--tolerance", "-1", "--db", str(db)])
    assert neg_exc.value.code != 0
    assert "--tolerance" in capsys.readouterr().err

    with pytest.raises(SystemExit) as uuid_exc:
        main(["ball-events", "eval", "not-a-uuid", "--db", str(db)])
    assert uuid_exc.value.code != 0
    assert "Invalid match UUID" in capsys.readouterr().err

    missing_id = uuid4()
    code_missing = main(["ball-events", "eval", str(missing_id), "--db", str(db)])
    captured_missing = capsys.readouterr()
    assert code_missing == 1
    assert captured_missing.out == ""
    assert "Match not found" in captured_missing.err
    assert str(missing_id) in captured_missing.err

    code_no_db = main(["ball-events", "eval", "--db", str(tmp_path / "missing.duckdb")])
    captured_no_db = capsys.readouterr()
    assert code_no_db == 1
    assert captured_no_db.out == ""
    assert "error:" in captured_no_db.err

    empty_db = tmp_path / "empty.duckdb"
    with RallyLog.open(empty_db):
        pass
    code_empty = main(["ball-events", "eval", "--db", str(empty_db)])
    captured_empty = capsys.readouterr()
    assert code_empty == 1
    assert captured_empty.out == ""
    assert "No Matches found" in captured_empty.err


def test_ball_events_eval_shares_cache_entry_with_annotate_server(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    from fastapi.testclient import TestClient

    db = tmp_path / "log.duckdb"
    match_id, _roster, _sha, _conv = _add_eval_match(db, "shared", populate_player_cache=False)

    assert main(["ball-events", "eval", "--source", "shots", str(match_id), "--db", str(db)]) == 0
    capsys.readouterr()
    cli_files = set(default_ball_cache_dir(db).glob("ball_events_*.json"))
    assert len(cli_files) == 1

    static = tmp_path / "static"
    static.mkdir()
    app = create_app(db, static_dir=static)
    with TestClient(app, base_url="http://127.0.0.1:8000") as client:
        resp = client.get(f"/api/matches/{match_id}/ball-tracking/events")
        assert resp.status_code == 200
        assert resp.json()["player_solve"] == "idle"
        assert len(resp.json()["events"]) > 0
    assert set(default_ball_cache_dir(db).glob("ball_events_*.json")) == cli_files


def test_ball_events_eval_handles_player_tracking_error(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    db = tmp_path / "log.duckdb"
    match_id, _roster, _sha, _conv = _add_eval_match(db, "pt-err")

    def boom(*_args: object, **_kwargs: object) -> object:
        raise PlayerTrackingError("corrupt layer 1 detections")

    monkeypatch.setattr(PlayerTrackingCache, "load_or_solve", boom)
    code = main(["ball-events", "eval", "--source", "shots", str(match_id), "--db", str(db)])
    captured = capsys.readouterr()
    assert code == 1
    assert captured.out == ""
    assert "corrupt layer 1 detections" in captured.err
