from __future__ import annotations

import math
import sqlite3
from dataclasses import replace
from pathlib import Path
from typing import Any
from uuid import uuid4

import numpy as np
import pytest
from test_calibration import MAIN
from test_player_tracking import _det_at_court, _make_roster, _unit_emb

from pb_tokei import ball_events, ball_tracking
from pb_tokei.annotate.app import create_app
from pb_tokei.ball_labels import (
    BallLabel,
    BallLabelStore,
    BallMark,
    LabelClip,
    LabelSource,
    LabelState,
    default_ball_labels_path,
)
from pb_tokei.ball_labels import ImagePoint as LabelPoint
from pb_tokei.ball_tracking import BallTrackingCache, default_ball_cache_dir
from pb_tokei.calibration import fit_landmarks
from pb_tokei.cli import _format_spans, _uncovered_spans, main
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
from pb_tokei.repeated_frames import RepeatedFramesCache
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
SHOTS_EVAL = ("ball-events", "eval", "--source", "shots")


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


def test_ball_events_eval_uses_only_selected_models_tracks(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    model = "tracknetv3/pickleball-v1"
    _add_eval_match(db, "alternative", ball_model=model, shot1_contact_frame=13)
    args = [*SHOTS_EVAL, "--db", str(db), "--ball-model"]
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
    args = [*SHOTS_EVAL, "--db", str(db)]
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
    assert main([*SHOTS_EVAL, "--db", str(db)]) == 1
    assert "Cannot read" in capsys.readouterr().err


def test_ball_events_eval_refuses_missing_events_after_solving(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    db = tmp_path / "log.duckdb"
    _add_eval_match(db, "missing-events")
    monkeypatch.setattr(BallTrackingCache, "load_or_detect_events", lambda *a, **kw: None)
    assert main([*SHOTS_EVAL, "--db", str(db)]) == 1
    assert "Cannot load events" in capsys.readouterr().err


def test_ball_events_eval_refuses_a_baseline_without_shots(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    match_id, *_ = _add_eval_match(db, "unlabelled", populate_caches=False)
    with RallyLog.open(db) as log:
        log.replace_games(match_id, ())
    assert main([*SHOTS_EVAL, "--db", str(db)]) == 1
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

    code = main([*SHOTS_EVAL, str(match_id), "--db", str(db)])
    captured = capsys.readouterr()

    assert code == 0
    assert "Ball events evaluation (±5 frames)" in captured.out
    assert "Matches evaluated: 1, Rallies: 1" in captured.out
    assert "fewer than 10 scored Rallies" in captured.out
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

    code = main([*SHOTS_EVAL, str(match_id), "--db", str(db)])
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

    code = main([*SHOTS_EVAL, str(match_id), "--db", str(db)])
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

    code = main([*SHOTS_EVAL, str(gold_id), "--db", str(db)])
    captured = capsys.readouterr()
    assert code == 1
    assert captured.out == ""
    assert str(gold_id) in captured.err
    assert "it is in the Gold Set" in captured.err
    assert list(default_ball_cache_dir(db).glob("ball_events_*.json")) == []

    code_mixed = main([*SHOTS_EVAL, str(normal_id), str(gold_id), "--db", str(db)])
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
        code = main([*SHOTS_EVAL, str(target_id), "--db", str(db)])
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

    code = main([*SHOTS_EVAL, "--db", str(db)])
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

    code = main([*SHOTS_EVAL, "--db", str(db)])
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

    code_loose = main([*SHOTS_EVAL, str(match_id), "--tolerance", "3", "--db", str(db)])
    out_loose = capsys.readouterr().out
    assert code_loose == 0
    assert out_loose.count("Ball events evaluation") == 1
    assert "Ball events evaluation (±3 frames)" in out_loose
    assert "recall 100.0% (3/3)" in out_loose
    assert "precision 100.0% (3/3)" in out_loose
    assert "mean error 1.00 frames" in out_loose

    code_tight = main([*SHOTS_EVAL, str(match_id), "--tolerance", "2", "--db", str(db)])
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
        main([*SHOTS_EVAL, str(match_id), "--tolerance", "-1", "--db", str(db)])
    assert neg_exc.value.code != 0
    assert "--tolerance" in capsys.readouterr().err

    with pytest.raises(SystemExit) as uuid_exc:
        main([*SHOTS_EVAL, "not-a-uuid", "--db", str(db)])
    assert uuid_exc.value.code != 0
    assert "Invalid match UUID" in capsys.readouterr().err

    missing_id = uuid4()
    code_missing = main([*SHOTS_EVAL, str(missing_id), "--db", str(db)])
    captured_missing = capsys.readouterr()
    assert code_missing == 1
    assert captured_missing.out == ""
    assert "Match not found" in captured_missing.err
    assert str(missing_id) in captured_missing.err

    code_no_db = main([*SHOTS_EVAL, "--db", str(tmp_path / "missing.duckdb")])
    captured_no_db = capsys.readouterr()
    assert code_no_db == 1
    assert captured_no_db.out == ""
    assert "error:" in captured_no_db.err

    empty_db = tmp_path / "empty.duckdb"
    with RallyLog.open(empty_db):
        pass
    code_empty = main([*SHOTS_EVAL, "--db", str(empty_db)])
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

    assert main([*SHOTS_EVAL, str(match_id), "--db", str(db)]) == 0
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
    code = main([*SHOTS_EVAL, str(match_id), "--db", str(db)])
    captured = capsys.readouterr()
    assert code == 1
    assert captured.out == ""
    assert "corrupt layer 1 detections" in captured.err


def _label_ball(
    db: Path, sha: str, clips: list[tuple[LabelClip, dict[int, BallMark], bool]]
) -> None:
    """Writes Label Clips with contact and bounce Keyframe marks beside the Rally Log."""
    with BallLabelStore.open(default_ball_labels_path(db)) as store:
        for clip, marks, checked in clips:
            store.add_clip(sha, clip)
            store.put_labels(
                sha,
                {
                    frame: BallLabel(
                        frame,
                        LabelState.VISIBLE,
                        LabelPoint(0.5, 0.5),
                        LabelSource.CHANGED,
                        None,
                        None,
                        mark,
                    )
                    for frame, mark in marks.items()
                },
            )
            store.set_events_checked(sha, clip.start_frame, checked)


def test_ball_events_eval_scores_keyframe_marks_in_checked_label_clips_by_default(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    match_id, _roster, sha, _conv = _add_eval_match(db, "labels", shot1_contact_frame=10)
    contact, bounce = BallMark.CONTACT, BallMark.BOUNCE
    _label_ball(
        db,
        sha,
        [
            (LabelClip(0, 60), {10: contact, 34: bounce, 46: contact}, True),
            # Unchecked: its contact at 68 and any prediction in it are ignored.
            (LabelClip(61, 80), {68: contact}, False),
            # Sideline View: reported, not scored.
            (LabelClip(200, 210, CameraView.SIDELINE), {205: bounce}, True),
        ],
    )

    code = main(["ball-events", "eval", str(match_id), "--db", str(db), "--tolerance", "5"])
    captured = capsys.readouterr()

    assert code == 0, captured.err
    assert "Main View: 1 clips, 61 frames, 2 contacts, 1 bounces" in captured.out
    assert (
        "Sideline View: 1 clips, 11 frames, 0 contacts, 1 bounces (not scored yet)" in captured.out
    )
    assert "Matches evaluated: 1, Label Clips: 1" in captured.out
    assert "fewer than 10 scored Label Clips" in captured.out
    assert "Contacts: recall 100.0% (2/2)" in captured.out
    assert "Bounces: recall 100.0% (1/1)" in captured.out
    assert "Hitter agreement" not in captured.out


def test_ball_events_eval_refuses_labels_with_no_checked_main_view_clip(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    _match_id, _roster, sha, _conv = _add_eval_match(db, "unchecked")
    assert main(["ball-events", "eval", "--db", str(db)]) == 1
    assert "No Main View Label Clips with their events checked" in capsys.readouterr().err

    _label_ball(db, sha, [(LabelClip(0, 60), {10: BallMark.CONTACT}, False)])
    assert main(["ball-events", "eval", "--db", str(db)]) == 1
    assert "No Main View Label Clips with their events checked" in capsys.readouterr().err


def test_ball_events_eval_requires_tracking_for_every_checked_clip(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    _match_id, _roster, sha, _conv = _add_eval_match(db, "untracked", populate_caches=False)
    _label_ball(db, sha, [(LabelClip(0, 60), {10: BallMark.CONTACT}, True)])

    assert main(["ball-events", "eval", "--db", str(db)]) == 1
    err = capsys.readouterr().err
    assert "Missing ball tracking" in err
    assert "checked Main View Label Clips" in err


@pytest.mark.parametrize("clip", [LabelClip(100, 120), LabelClip(70, 90)])
def test_ball_events_eval_refuses_checked_clips_outside_play_segments(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], clip: LabelClip
) -> None:
    db = tmp_path / "log.duckdb"
    _match_id, _roster, sha, _conv = _add_eval_match(db, "outside")
    _label_ball(
        db,
        sha,
        [
            (LabelClip(0, 60), {10: BallMark.CONTACT}, True),
            (clip, {}, True),
        ],
    )

    assert main(["ball-events", "eval", "--db", str(db)]) == 1
    captured = capsys.readouterr()
    assert "Outside Main View Play Segments" in captured.err
    assert f"at frames {clip.start_frame}–{clip.end_frame}." in captured.err
    assert captured.out == ""


def test_ball_events_eval_refuses_checked_clips_without_player_tracking(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    _match_id, _roster, sha, _conv = _add_eval_match(db, "no-players", populate_player_cache=False)
    _label_ball(db, sha, [(LabelClip(0, 60), {10: BallMark.CONTACT}, True)])

    assert main(["ball-events", "eval", "--db", str(db)]) == 1
    captured = capsys.readouterr()
    assert "Missing Player Tracking" in captured.err
    assert "at frames 0–80." in captured.err
    assert captured.out == ""


def test_uncovered_spans_joins_adjacent_segments_and_reports_gaps() -> None:
    main_view = CameraView.MAIN
    segments = [PlaySegment(50, 80, main_view), PlaySegment(0, 49, main_view)]
    assert _uncovered_spans([(0, 80), (40, 60)], segments) == []
    assert _uncovered_spans([(40, 81), (90, 95)], segments) == [(40, 81), (90, 95)]
    gap = [PlaySegment(0, 49, main_view), PlaySegment(51, 80, main_view)]
    assert _uncovered_spans([(40, 60)], gap) == [(40, 60)]


def test_format_spans_counts_the_spans_it_leaves_out() -> None:
    assert _format_spans([(i, i) for i in range(5)]) == "0–0, 1–1, 2–2, 3–3, 4–4"
    assert _format_spans([(i, i) for i in range(7)]) == "0–0, 1–1, 2–2, 3–3, 4–4 and 2 more"


def test_ball_events_eval_scores_shots_in_a_rally_that_outlasts_its_play_segment(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    match_id, *_ = _add_eval_match(db, "long-rally")
    with RallyLog.open(db) as log:
        (game,) = log.get_games(match_id)
        (rally,) = game.rallies
        log.replace_games(match_id, (Game(1, (replace(rally, end_frame=120),)),))

    assert main([*SHOTS_EVAL, "--db", str(db)]) == 0
    captured = capsys.readouterr()
    assert "Outside Main View Play Segments" not in captured.err
    assert "Matches evaluated: 1, Rallies: 1" in captured.out


def test_ball_events_eval_scores_a_video_shared_by_two_matches_once(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    _first, _roster, sha, _conv = _add_eval_match(db, "first", video_bytes=b"shared")
    _second, _roster, shared, _conv = _add_eval_match(db, "second", video_bytes=b"shared")
    assert shared == sha
    _label_ball(db, sha, [(LabelClip(0, 60), {10: BallMark.CONTACT}, True)])

    code = main(["ball-events", "eval", "--db", str(db), "--tolerance", "5"])
    captured = capsys.readouterr()

    assert code == 0, captured.err
    assert "Main View: 1 clips" in captured.out
    assert "Matches evaluated: 1, Label Clips: 1" in captured.out
    assert "Contacts: recall 100.0% (1/1)" in captured.out


def test_ball_events_eval_refuses_a_labels_file_from_a_newer_pb_tokei(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    _match_id, _roster, sha, _conv = _add_eval_match(db, "newer")
    _label_ball(db, sha, [(LabelClip(0, 60), {10: BallMark.CONTACT}, True)])
    with sqlite3.connect(default_ball_labels_path(db)) as labels:
        labels.execute("UPDATE meta SET value = 99 WHERE key = 'schema_version'")
    labels.close()

    assert main(["ball-events", "eval", "--db", str(db)]) == 1
    err = capsys.readouterr().err
    assert "error: Cannot read" in err
    assert "newer pb-tokei" in err


def test_ball_events_eval_oracle_tracks_scores_without_ball_cache_and_skips_events_only(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    match_id, _roster, sha, _conv = _add_eval_match(
        db,
        "oracle",
        populate_caches=True,
        populate_player_cache=True,
        shot1_contact_frame=10,
    )
    # Remove the ball tracking cache completely so oracle mode proves it never reads ball caches.
    ball_cache_dir = default_ball_cache_dir(db)
    for file in ball_cache_dir.glob("*"):
        file.unlink()
    assert list(ball_cache_dir.glob("*")) == []

    # Reconstruct the synthetic trajectory from _add_eval_match as ground-truth visible ball labels
    # across frames 0..60 (contacts at 10 and 46, bounce at 34).
    h = fit_landmarks(MAIN.clicks())
    assert h is not None
    near_det = _det_at_court(h, -3.0, -10.0, emb=_unit_emb(0), box_w=0.08, box_h=0.22)
    far_det = _det_at_court(h, 3.0, 12.0, emb=_unit_emb(1), box_w=0.05, box_h=0.14)
    near_cx, near_cy = 0.5 * (near_det.x1 + near_det.x2), 0.5 * (near_det.y1 + near_det.y2)
    far_cx, far_cy = 0.5 * (far_det.x1 + far_det.x2), 0.5 * (far_det.y1 + far_det.y2)
    bounce_img = h.to_image(CourtPoint(1.5, 10.0))
    assert bounce_img is not None
    bx, by = bounce_img.x, bounce_img.y

    marks = {10: BallMark.CONTACT, 34: BallMark.BOUNCE, 46: BallMark.CONTACT}
    labels: dict[int, BallLabel] = {}
    for f in range(0, 61):
        if f <= 10:
            t = 10 - f
            x, y = max(0.02, near_cx - 0.015 * t), near_cy
        elif f <= 34:
            u = (f - 10) / 24.0
            x = near_cx + u * (bx - near_cx)
            y = (1.0 - u) * near_cy + u * by - 0.22 * math.sin(math.pi * u)
        elif f <= 46:
            u = (f - 34) / 12.0
            x = bx + u * (far_cx - bx)
            y = by + u * (far_cy - by)
        else:
            u = (f - 46) / 22.0
            x = far_cx + u * (near_cx - far_cx)
            y = (1.0 - u) * far_cy + u * near_cy - 0.03 * (4.0 * u * (1.0 - u))
        labels[f] = BallLabel(
            f, LabelState.VISIBLE, LabelPoint(x, y), LabelSource.CHANGED, None, None, marks.get(f)
        )

    with BallLabelStore.open(default_ball_labels_path(db)) as store:
        store.add_clip(sha, LabelClip(0, 60))
        store.put_labels(sha, labels)
        store.set_events_checked(sha, 0, True)
        # Events-only checked clip should be skipped with a note in --oracle-tracks mode.
        store.add_clip(sha, LabelClip(61, 70), events_only=True)
        store.put_labels(
            sha,
            {
                68: BallLabel(
                    68,
                    LabelState.VISIBLE,
                    LabelPoint(0.5, 0.5),
                    LabelSource.CHANGED,
                    None,
                    None,
                    BallMark.CONTACT,
                )
            },
        )
        store.set_events_checked(sha, 61, True)
        # Unfinished position clip (checked) should also be skipped.
        store.add_clip(sha, LabelClip(71, 80))
        store.put_labels(
            sha,
            {
                75: BallLabel(
                    75,
                    LabelState.VISIBLE,
                    LabelPoint(0.5, 0.5),
                    LabelSource.CHANGED,
                    None,
                    None,
                    BallMark.BOUNCE,
                )
            },
        )
        store.set_events_checked(sha, 71, True)

    code = main(
        [
            "ball-events",
            "eval",
            str(match_id),
            "--db",
            str(db),
            "--oracle-tracks",
            "--tolerance",
            "2",
        ]
    )
    captured = capsys.readouterr()
    assert code == 0, captured.err
    assert "Ball tracks: oracle (ground-truth visible ball labels)" in captured.out
    assert (
        "Skipped checked Main View clips without full ball positions: 1 events-only, 1 unfinished"
        in captured.out
    )
    assert "Matches evaluated: 1, Label Clips: 1" in captured.out
    assert "Contacts: recall 100.0% (2/2)" in captured.out
    assert "F1 100.0%" in captured.out
    assert "Bounces: recall 100.0% (1/1)" in captured.out
    # Oracle mode never writes ball cache files.
    assert list(ball_cache_dir.glob("*")) == []


def test_ball_events_eval_oracle_tracks_rejects_incompatible_flags_and_events_only_clips(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    _match_id, _roster, sha, _conv = _add_eval_match(db, "oracle-err")

    with pytest.raises(SystemExit) as model_exc:
        main(
            [
                "ball-events",
                "eval",
                "--db",
                str(db),
                "--oracle-tracks",
                "--ball-model",
                DEFAULT_BALL_MODEL_ID,
            ]
        )
    assert model_exc.value.code != 0
    assert "--ball-model" in capsys.readouterr().err

    with pytest.raises(SystemExit) as shots_exc:
        main(["ball-events", "eval", "--db", str(db), "--oracle-tracks", "--source", "shots"])
    assert shots_exc.value.code != 0
    assert "--source labels" in capsys.readouterr().err

    with BallLabelStore.open(default_ball_labels_path(db)) as store:
        store.add_clip(sha, LabelClip(0, 40), events_only=True)
        store.set_events_checked(sha, 0, True)
    assert main(["ball-events", "eval", "--db", str(db), "--oracle-tracks"]) == 1
    assert "No finished checked Main View Label Clips" in capsys.readouterr().err


def test_ball_events_eval_debug_misses_prints_kinematics_for_rule_misses_and_fps(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    match_id, _roster, sha, _conv = _add_eval_match(db, "debug-misses")
    with BallLabelStore.open(default_ball_labels_path(db)) as store:
        store.add_clip(sha, LabelClip(0, 80), events_only=True)
        # Mark a fake contact on frame 20 (smooth mid-flight -> rule missed) so both a rule miss
        # and unmatched true contacts (FPs relative to the fake mark) appear in debug output.
        store.put_labels(
            sha,
            {
                20: BallLabel(
                    20,
                    LabelState.VISIBLE,
                    LabelPoint(0.5, 0.5),
                    LabelSource.CHANGED,
                    None,
                    None,
                    BallMark.CONTACT,
                )
            },
        )
        store.set_events_checked(sha, 0, True)

    code = main(
        [
            "ball-events",
            "eval",
            str(match_id),
            "--db",
            str(db),
            "--tolerance",
            "2",
            "--debug-misses",
        ]
    )
    captured = capsys.readouterr()
    assert code == 0, captured.err
    assert "Debug miss & FP kinematics (±2 frames):" in captured.out
    assert "[MISS contact observed]" in captured.out
    assert "f=20:" in captured.out
    assert "[FP contact]" in captured.out
    assert "q_rms=" in captured.out and "k_rms=" in captured.out and "chord=" in captured.out


@pytest.mark.parametrize("oracle", [False, True])
def test_ball_events_eval_skips_the_footages_repeated_frames(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, oracle: bool
) -> None:
    db = tmp_path / "log.duckdb"
    _, _, sha, _ = _add_eval_match(db, "padded")
    repeats = frozenset(range(6, 81, 6))
    monkeypatch.setattr(
        RepeatedFramesCache,
        "in_segments",
        lambda _self, _video, _sha, segs: dict.fromkeys(segs, repeats),
    )
    seen: list[frozenset[int]] = []
    real = ball_events.detect_ball_events

    def spy(solved: Any, player_tracking: Any = None, repeated_frames: Any = ()) -> Any:
        seen.append(frozenset(repeated_frames))
        return real(solved, player_tracking, repeated_frames)

    monkeypatch.setattr(ball_events, "detect_ball_events", spy)
    monkeypatch.setattr(ball_tracking, "detect_ball_events", spy)
    args = [*SHOTS_EVAL, "--db", str(db)]
    if oracle:
        with BallLabelStore.open(default_ball_labels_path(db)) as store:
            store.add_clip(sha, LabelClip(0, 60))
            store.put_labels(
                sha,
                {
                    f: BallLabel(
                        f,
                        LabelState.VISIBLE,
                        LabelPoint(0.2 + 0.01 * f, 0.5),
                        LabelSource.CHANGED,
                        None,
                        None,
                        BallMark.CONTACT if f == 10 else None,
                    )
                    for f in range(61)
                },
            )
            store.set_events_checked(sha, 0, True)
        args = ["ball-events", "eval", "--oracle-tracks", "--db", str(db)]
    assert main(args) == 0
    assert seen == [repeats]


def test_ball_events_train_dry_run_prices_checked_clips_and_leaves_out_the_test_video(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    from pb_tokei.cloud.event_round import collect_round

    db = tmp_path / "log.duckdb"
    _, _, sha, _ = _add_eval_match(db, "tracked")
    _, _, untracked, _ = _add_eval_match(
        db, "untracked", video_bytes=b"other", populate_caches=False
    )
    marks = {12: BallMark.CONTACT, 34: BallMark.BOUNCE}
    clips = [(LabelClip(5, 40), marks, True), (LabelClip(50, 60), {}, False)]
    _label_ball(db, sha, clips)
    _label_ball(db, untracked, [(LabelClip(0, 40), marks, True)])

    collected = collect_round([db], DEFAULT_BALL_MODEL_ID)
    (clip,) = collected.clips
    assert (clip.start_frame, clip.end_frame, clip.first_frame) == (5, 40, 0)
    assert clip.marks == {BallMark.CONTACT: (12,), BallMark.BOUNCE: (34,)}
    assert np.isfinite(clip.boxes[:, 0]).all()
    assert [abs(f - 12) <= 5 for f in collected.rules[clip.clip_id][BallMark.CONTACT]] == [True]
    assert [abs(f - 34) <= 5 for f in collected.rules[clip.clip_id][BallMark.BOUNCE]] == [True]
    assert (collected.untracked.ball_frames, collected.untracked.player_samples) == (81, 21)
    assert len(collected.labelled) == 2
    assert len(collect_round([db], DEFAULT_BALL_MODEL_ID, drafts=True).labelled) == 3
    assert len(collect_round([db, db], DEFAULT_BALL_MODEL_ID).labelled) == 2

    with BallLabelStore.open(default_ball_labels_path(db)) as store:
        store.set_test_video(untracked, True)
    assert [c.clip_id for c in collect_round([db], DEFAULT_BALL_MODEL_ID).clips] == [clip.clip_id]
    assert collect_round([db], DEFAULT_BALL_MODEL_ID).untracked.ball_segments == 0

    footage = tmp_path / "footage" / "tracked.60fps.mp4"
    footage.rename(footage.with_suffix(".away"))
    with pytest.raises(ValueError, match="needs the converted footage"):
        collect_round([db], DEFAULT_BALL_MODEL_ID)
    footage.with_suffix(".away").rename(footage)

    capsys.readouterr()
    command = ["ball-events", "train", "--db", str(db)]
    assert main([*command, "--drafts"]) == 1
    assert "add --dry-run" in capsys.readouterr().err
    assert main([*command, "--dry-run"]) == 1
    assert "two tournaments" in capsys.readouterr().err


def test_ball_events_train_refuses_untracked_clips_before_starting_modal(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    from pb_tokei.ball_labels import LabelledClip
    from pb_tokei.cloud import modal_events
    from pb_tokei.cloud.event_round import EventRound, Untracked

    clip = LabelledClip(LabelClip(0, 40), (), frozenset())
    collected = EventRound(labelled=[("A", clip), ("B", clip)], untracked=Untracked(100, 25, 1, 1))
    monkeypatch.setattr(modal_events, "collect_round", lambda *a, **k: collected)
    monkeypatch.setattr(modal_events.app, "run", lambda: pytest.fail("Modal started"))
    db = tmp_path / "log.duckdb"
    RallyLog.open(db).close()
    assert main(["ball-events", "train", "--db", str(db), "--dry-run"]) == 0
    assert "Still to track: ball in 1 Play Segments (100 frames)" in capsys.readouterr().out
    assert main(["ball-events", "train", "--db", str(db)]) == 1
    assert "Track the ball" in capsys.readouterr().err
