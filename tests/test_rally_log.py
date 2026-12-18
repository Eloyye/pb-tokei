from dataclasses import replace
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

import duckdb
import pytest

from pb_tokei.rally_log import (
    UNKNOWN,
    Adjustment,
    AdjustmentKind,
    AnchorKind,
    AnnotationMode,
    Calibration,
    CameraView,
    Certainty,
    Challenge,
    ContactKind,
    CourtPoint,
    Discipline,
    Error,
    ErrorKind,
    Fact,
    Franchise,
    FranchiseId,
    FranchiseMatch,
    FranchiseMatchId,
    Game,
    Gender,
    Handedness,
    Landmark,
    Let,
    LetReason,
    Match,
    MatchId,
    MatchNotFound,
    ObservationGap,
    OperatorSession,
    OperatorTimeSummary,
    OperatorWorkspace,
    Parity,
    PlacedLandmark,
    Player,
    PlayerAnchor,
    PlayerId,
    PlayerPosition,
    PlaySegment,
    Rally,
    RallyLog,
    RallyStatus,
    RefereeCall,
    Ruling,
    Score,
    Shot,
    ShotClass,
    SourceVideo,
    Team,
    TeamEnd,
    TeamId,
    Tour,
    Tournament,
    TournamentId,
    WinnerSource,
    Zone,
    check_match_lineup,
    inferred,
    match_discipline,
    new_id,
    observed,
    parse_match_date,
    team_discipline,
    team_end_at,
    zone_for_y,
)
from pb_tokei.rally_log.schema import migrate
from pb_tokei.rulebooks import RULEBOOKS

TOURNAMENT = Tournament(TournamentId(new_id()), "Test Open", Tour.PPA, "ppa-2026")

P1 = Player(PlayerId(new_id()), "Server One", Handedness.RIGHT)
P2 = Player(PlayerId(new_id()), "Partner Two", Handedness.LEFT)
P3 = Player(PlayerId(new_id()), "Returner Three", Handedness.RIGHT)
P4 = Player(PlayerId(new_id()), "Partner Four", Handedness.RIGHT)
SERVERS = Team(TeamId(new_id()), (P1.id, P2.id))
RECEIVERS = Team(TeamId(new_id()), (P3.id, P4.id))


def test_migration_writes_pinned_tour_defaults_to_legacy_tournaments(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "legacy.duckdb"
    with duckdb.connect(str(path)) as db:
        db.execute("CREATE TABLE tournaments (id UUID PRIMARY KEY, name VARCHAR, tour VARCHAR)")
        db.executemany(
            "INSERT INTO tournaments VALUES (?, ?, ?)",
            [(new_id(), tour.upper(), tour.value) for tour in Tour],
        )

    newer = replace(RULEBOOKS["ppa-2026"], first_year=2027)
    monkeypatch.setitem(RULEBOOKS, newer.id, newer)
    with RallyLog.open(path) as log:
        assert {t.tour: t.rulebook for t in log.list_tournaments()} == {
            Tour.PPA: "ppa-2026",
            Tour.APP: "app-2025",
            Tour.MLP: "mlp-2026",
        }
        assert all(RULEBOOKS[t.rulebook].tour is t.tour for t in log.list_tournaments())
    with duckdb.connect(str(path), read_only=True) as db:
        assert db.execute("SELECT tour, rulebook FROM tournaments ORDER BY tour").fetchall() == [
            ("app", "app-2025"),
            ("mlp", "mlp-2026"),
            ("ppa", "ppa-2026"),
        ]


def at(x: float, y: float, *, settled: Fact[bool] = UNKNOWN) -> PlayerPosition:
    return PlayerPosition(observed(CourtPoint(x, y)), settled)


def small_match() -> Match:
    serve = Shot(
        shot_number=observed(1),
        hitter_id=observed(P1.id),
        contact_frame=observed(120),
        contact_zone=observed(Zone.BACKCOURT),
        shot_class=observed(ShotClass.HARD),
        contact_kind=observed(ContactKind.BOUNCE),
        erne=observed(False),
        atp=observed(False),
        landing=inferred(CourtPoint(2.5, 18.0)),
        positions={
            P1.id: at(-5.0, -22.0, settled=observed(False)),
            P2.id: at(5.0, -21.0, settled=observed(False)),
            P3.id: at(5.0, 22.5, settled=observed(False)),
            P4.id: at(-4.0, 8.0, settled=observed(True)),
        },
    )
    ret = Shot(
        shot_number=observed(2),
        hitter_id=observed(P3.id),
        contact_frame=observed(178),
        contact_zone=observed(Zone.BACKCOURT),
        shot_class=observed(ShotClass.HARD),
        contact_kind=observed(ContactKind.BOUNCE),
        positions={
            P1.id: at(-5.0, -20.0, settled=observed(False)),
            P2.id: PlayerPosition(UNKNOWN, UNKNOWN),
            P3.id: at(4.5, 21.0, settled=observed(False)),
        },
    )
    after_gap = Shot(
        hitter_id=inferred(P2.id),
        contact_frame=observed(410),
        contact_zone=observed(Zone.FRONTCOURT),
        shot_class=observed(ShotClass.SOFT),
        contact_kind=observed(ContactKind.VOLLEY),
        erne=observed(True),
        error=Error(kind=observed(ErrorKind.NET), player_id=inferred(P2.id)),
    )
    rally_with_gap = Rally(
        number=1,
        start_frame=100,
        end_frame=430,
        score=inferred(Score(0, 0, 2)),
        serving_team_id=observed(SERVERS.id),
        server_id=observed(P1.id),
        returner_id=inferred(P3.id),
        referee_call=observed(RefereeCall.SIDE_OUT),
        winner_id=inferred(RECEIVERS.id),
        winner_source=WinnerSource.REFEREE_CALL,
        entries=(serve, ret, ObservationGap(Parity.ODD), after_gap),
        scoreboard_winner_id=observed(RECEIVERS.id),
        status=RallyStatus.DONE,
    )
    challenged_rally = Rally(
        number=2,
        start_frame=900,
        score=inferred(Score(0, 0, 1)),
        serving_team_id=inferred(RECEIVERS.id),
        server_id=observed(P3.id),
        referee_call=observed(RefereeCall.SIDE_OUT),
        challenge=Challenge(
            challenger_id=observed(P4.id),
            original_call=observed("serve out"),
            ruling=observed(Ruling.OVERTURNED),
        ),
        winner_id=observed(RECEIVERS.id),
        winner_source=WinnerSource.CHALLENGE,
        entries=(ObservationGap(Parity.EVEN),),
        status=RallyStatus.IN_PROGRESS,
    )
    unseen_rally = Rally(number=3)
    return Match(
        id=MatchId(new_id()),
        tournament_id=TOURNAMENT.id,
        team_a_id=SERVERS.id,
        team_b_id=RECEIVERS.id,
        games=(Game(1, (rally_with_gap, challenged_rally, unseen_rally)),),
        play_segments=(
            PlaySegment(90, 450, CameraView.MAIN),
            PlaySegment(880, 1000, CameraView.SIDELINE),
        ),
        calibrations=(MAIN_CALIBRATION, Calibration(CameraView.SIDELINE, 880, 900)),
        player_anchors=(
            PlayerAnchor(120, P1.id, AnchorKind.IDENTITY, 0.35, 0.78),
            PlayerAnchor(150, None, AnchorKind.IGNORE, 0.9, 0.5),
            PlayerAnchor(178, P4.id, AnchorKind.POSITION, 0.62, 0.31),
        ),
        team_ends=(TeamEnd(0, SERVERS.id), TeamEnd(900, RECEIVERS.id)),
    )


MAIN_CALIBRATION = Calibration(
    CameraView.MAIN,
    effective_from_frame=90,
    reference_frame=120,
    landmarks={
        Landmark.NEAR_BASELINE_LEFT: PlacedLandmark(0.12, 0.93, 120),
        Landmark.NEAR_BASELINE_RIGHT: PlacedLandmark(0.88, 0.93, 120),
        Landmark.FAR_BASELINE_LEFT: PlacedLandmark(0.32, 0.18, 125),
        Landmark.FAR_BASELINE_RIGHT: PlacedLandmark(0.68, 0.18, 120),
    },
    not_visible=frozenset({Landmark.NEAR_KITCHEN_CENTRE}),
)


def save_roster(log: RallyLog) -> None:
    log.save_tournament(TOURNAMENT)
    for player in (P1, P2, P3, P4):
        log.save_player(player)
    log.save_team(SERVERS)
    log.save_team(RECEIVERS)


@pytest.fixture
def log(tmp_path: Path) -> RallyLog:
    log = RallyLog.open(tmp_path / "rally_log.duckdb")
    save_roster(log)
    return log


def test_a_match_round_trips(log: RallyLog) -> None:
    match = small_match()

    log.save_match(match)

    assert log.load_match(match.id) == match


def test_a_match_survives_reopening_the_file(tmp_path: Path) -> None:
    path = tmp_path / "rally_log.duckdb"
    match = small_match()
    with RallyLog.open(path) as log:
        save_roster(log)
        log.save_match(match)

    with RallyLog.open(path) as log:
        assert log.load_match(match.id) == match


def test_saving_a_match_again_replaces_its_rallies(log: RallyLog) -> None:
    match = small_match()
    log.save_match(match)
    first_game = match.games[0]
    edited = replace(match, games=(replace(first_game, rallies=first_game.rallies[:1]),))

    log.save_match(edited)

    assert log.load_match(match.id) == edited


def test_roster_records_round_trip(log: RallyLog) -> None:
    assert log.get_player(P2.id) == P2
    assert log.get_team(SERVERS.id) == SERVERS
    assert log.get_tournament(TOURNAMENT.id) == TOURNAMENT


def test_the_same_pair_is_the_same_team(log: RallyLog) -> None:
    assert log.find_team(P2.id, P1.id) == SERVERS
    with pytest.raises(Exception, match="(?i)constraint"):
        log.save_team(Team(TeamId(new_id()), (P2.id, P1.id)))


def test_an_unknown_fact_has_no_value() -> None:
    with pytest.raises(ValueError):
        Fact(3, Certainty.UNKNOWN)
    with pytest.raises(ValueError):
        Fact(None, Certainty.OBSERVED)


def test_roster_records_can_be_edited_after_a_match_uses_them(log: RallyLog) -> None:
    match = small_match()
    log.save_match(match)
    renamed = replace(P1, name="Server Renamed")

    log.save_player(renamed)
    log.save_tournament(replace(TOURNAMENT, name="Renamed Open"))

    assert log.get_player(P1.id) == renamed
    assert log.load_match(match.id) == match


def test_match_source_video_round_trips(log: RallyLog) -> None:
    video = SourceVideo(
        url="https://www.youtube.com/watch?v=abc123XYZ00",
        video_id="abc123XYZ00",
        path=Path("footage/abc123XYZ00.mp4"),
    )
    match = replace(
        small_match(),
        source_video=video,
        source_video_frames=3600,
        annotation_mode=AnnotationMode.ASSISTED,
    )

    log.save_match(match)

    assert log.load_match(match.id) == match


def test_recording_source_video_against_existing_match_preserves_rallies(log: RallyLog) -> None:
    match = small_match()
    log.save_match(match)
    video = SourceVideo(
        url="https://www.youtube.com/watch?v=abc123XYZ00",
        video_id="abc123XYZ00",
        path=Path("footage/abc123XYZ00.mkv"),
    )

    log.set_match_source_video(match.id, video, frames=3600)

    assert log.load_match(match.id) == replace(match, source_video=video, source_video_frames=3600)


def test_recording_source_video_for_missing_match_fails(log: RallyLog) -> None:
    video = SourceVideo(
        url="https://www.youtube.com/watch?v=abc123XYZ00",
        video_id="abc123XYZ00",
        path=Path("footage/abc123XYZ00.mp4"),
    )

    with pytest.raises(KeyError):
        log.set_match_source_video(MatchId(new_id()), video)


def test_match_summary_is_one_match_of_the_listing(log: RallyLog) -> None:
    video = SourceVideo(
        url="https://www.youtube.com/watch?v=abc123XYZ00",
        video_id="abc123XYZ00",
        path=Path("footage/abc123XYZ00.mkv"),
    )
    with_video = replace(small_match(), id=MatchId(new_id()), source_video=video)
    without_video = replace(small_match(), id=MatchId(new_id()))
    log.save_match(with_video)
    log.save_match(without_video)

    summary = log.get_match_summary(with_video.id)
    bare = log.get_match_summary(without_video.id)

    assert summary.id == with_video.id
    assert summary.tournament == TOURNAMENT.name
    assert summary.team_a == ("Partner Two", "Server One")
    assert summary.source_video == video
    assert summary.has_video
    assert bare.source_video is None
    assert not bare.has_video
    assert sorted(log.list_matches(), key=lambda s: str(s.id)) == sorted(
        [summary, bare], key=lambda s: str(s.id)
    )


def test_match_summary_for_missing_match_fails(log: RallyLog) -> None:
    log.save_match(small_match())

    with pytest.raises(KeyError):
        log.get_match_summary(MatchId(new_id()))


def test_source_video_rejects_empty_fields() -> None:
    with pytest.raises(ValueError):
        SourceVideo("", "abc123", Path("footage/abc123.mp4"))
    with pytest.raises(ValueError):
        SourceVideo("https://example.com/v", "   ", Path("footage/abc123.mp4"))
    with pytest.raises(ValueError):
        SourceVideo("https://example.com/v", "abc123", Path(""))


def test_saving_a_match_without_source_video_preserves_recorded_video(log: RallyLog) -> None:
    match = small_match()
    log.save_match(match)
    video = SourceVideo(
        url="https://www.youtube.com/watch?v=abc123XYZ00",
        video_id="abc123XYZ00",
        path=Path("footage/abc123XYZ00.mkv"),
    )
    log.set_match_source_video(match.id, video, frames=600)

    # Saving the Match again with source_video=None keeps the recorded source video.
    edited = replace(match, games=())
    log.save_match(edited)

    assert log.load_match(match.id) == replace(edited, source_video=video, source_video_frames=600)
    log.save_match(replace(edited, source_video=video))
    assert log.load_match(match.id).source_video_frames == 600


def test_saving_a_match_with_new_source_video_replaces_recorded_video(log: RallyLog) -> None:
    match = small_match()
    log.save_match(match)
    first = SourceVideo(
        url="https://www.youtube.com/watch?v=first000001",
        video_id="first000001",
        path=Path("footage/first000001.mp4"),
    )
    second = SourceVideo(
        url="https://www.youtube.com/watch?v=second00002",
        video_id="second00002",
        path=Path("footage/second00002.mkv"),
    )
    log.set_match_source_video(match.id, first, frames=600)

    log.save_match(replace(match, source_video=second))

    assert log.load_match(match.id).source_video == second
    assert log.load_match(match.id).source_video_frames is None


def test_frame_count_updates_require_the_probed_source(log: RallyLog) -> None:
    match = small_match()
    log.save_match(match)
    first = SourceVideo("https://example.com/first", "first", Path("first.mp4"))
    second = SourceVideo("https://example.com/second", "second", Path("second.mp4"))

    with pytest.raises(ValueError, match="require a recorded source"):
        log.set_match_video_frames(match.id, 60)
    with pytest.raises(ValueError, match="require a recorded source"):
        replace(match, source_video_frames=60)
    log.set_match_source_video(match.id, first)
    with pytest.raises(ValueError, match="positive"):
        log.set_match_video_frames(match.id, 0)
    log.set_match_video_frames(match.id, 120, expected_source=first)
    assert log.get_match_summary(match.id).source_video_frames == 120
    log.set_match_source_video(match.id, second)
    log.set_match_video_frames(match.id, 180, expected_source=first)
    assert log.get_match_summary(match.id).source_video_frames is None
    log.set_match_video_frames(match.id, 60)
    assert log.get_match_summary(match.id).broadcast_seconds == 1
    log.set_match_video_frames(match.id, None)
    assert log.get_match_summary(match.id).broadcast_seconds is None


SHA_A = "a" * 64
SHA_B = "b" * 64


def test_video_sha256_round_trips_and_follows_its_source_video(log: RallyLog) -> None:
    match = small_match()
    log.save_match(match)
    first = SourceVideo("https://example.com/first", "first", Path("first.mp4"))
    second = SourceVideo("https://example.com/second", "second", Path("second.mp4"))

    with pytest.raises(ValueError, match="require a recorded source"):
        log.set_match_video_sha256(match.id, SHA_A)
    with pytest.raises(ValueError, match="requires a recorded source"):
        replace(match, source_video_sha256=SHA_A)
    log.set_match_source_video(match.id, first, sha256=SHA_A)
    assert log.load_match(match.id).source_video_sha256 == SHA_A
    assert log.get_match_summary(match.id).source_video_sha256 == SHA_A
    with pytest.raises(ValueError, match="64 lowercase hex"):
        log.set_match_video_sha256(match.id, SHA_A.upper())

    # Saving with the same or no source video keeps the hash; a new source video clears it.
    log.save_match(replace(match, games=()))
    log.save_match(replace(match, source_video=first))
    assert log.load_match(match.id).source_video_sha256 == SHA_A
    log.save_match(replace(match, source_video=second))
    assert log.load_match(match.id).source_video_sha256 is None

    # A hash of the old video can't land on the new one.
    log.set_match_video_sha256(match.id, SHA_A, expected_source=first)
    assert log.get_match_summary(match.id).source_video_sha256 is None
    log.set_match_video_sha256(match.id, SHA_B, expected_source=second)
    assert log.get_match_summary(match.id).source_video_sha256 == SHA_B
    log.set_match_source_video(match.id, first)
    assert log.get_match_summary(match.id).source_video_sha256 is None


def test_opening_a_database_without_video_sha256_keeps_matches(tmp_path: Path) -> None:
    path = tmp_path / "pre_sha256.duckdb"
    video = SourceVideo("https://example.com/pre-sha", "presha001", Path("footage/presha.mp4"))
    match = replace(
        small_match(), date=date(2026, 4, 10), source_video=video, source_video_frames=3600
    )
    with RallyLog.open(path) as log:
        save_roster(log)
        log.save_match(match)
    with duckdb.connect(str(path)) as conn:
        conn.execute(
            "CREATE TABLE old_matches AS SELECT * EXCLUDE (source_video_sha256) FROM matches"
        )
        conn.execute("DROP TABLE matches")
        conn.execute("ALTER TABLE old_matches RENAME TO matches")

    with RallyLog.open(path) as log:
        assert log.load_match(match.id) == match
        log.set_match_video_sha256(match.id, SHA_A, expected_source=video)
        assert log.load_match(match.id).source_video_sha256 == SHA_A

    fresh = tmp_path / "fresh.duckdb"
    RallyLog.open(fresh).close()
    assert _matches_schema(path) == _matches_schema(fresh)
    with duckdb.connect(str(path)) as conn, pytest.raises(duckdb.ConstraintException):
        conn.execute("UPDATE matches SET source_video_sha256 = 'not-a-hash'")


def test_operator_sessions_are_monotonic_and_survive_saving_match_content(log: RallyLog) -> None:
    video = SourceVideo("https://example.com/first", "first", Path("first.mp4"))
    match = replace(small_match(), source_video=video, source_video_frames=3600)
    log.save_match(match)
    start = datetime(2026, 1, 1, tzinfo=UTC)
    end = start + timedelta(seconds=8)
    session = OperatorSession(new_id(), OperatorWorkspace.CALIBRATE, start, end, 6)
    review = OperatorSession(
        new_id(), OperatorWorkspace.REVIEW, end, end + timedelta(seconds=5), 4.5
    )

    assert log.upsert_operator_session(match.id, session).total_seconds == 6
    newer = replace(session, ended_at=end + timedelta(seconds=5), active_seconds=9.5)
    assert log.upsert_operator_session(match.id, newer).total_seconds == 9.5
    assert log.upsert_operator_session(match.id, newer).total_seconds == 9.5
    earlier = replace(session, started_at=start - timedelta(seconds=2))
    assert log.upsert_operator_session(match.id, earlier).total_seconds == 9.5
    with pytest.raises(ValueError, match="cannot change workspace"):
        log.upsert_operator_session(match.id, replace(newer, workspace=OperatorWorkspace.ANNOTATE))
    with pytest.raises(MatchNotFound):
        log.upsert_operator_session(MatchId(new_id()), newer)

    expected = OperatorTimeSummary(calibrate_seconds=9.5, review_seconds=4.5)
    assert log.upsert_operator_session(match.id, review) == expected
    log.save_match(replace(match, games=()))
    assert log.get_operator_time(match.id) == expected
    assert log.get_operator_sessions(match.id) == (
        replace(newer, started_at=earlier.started_at),
        review,
    )
    summary = log.list_matches()[0]
    assert summary.operator_time == expected
    assert summary.active_seconds == 14
    assert summary.operator_time_ratio == 14 / 60


def test_source_video_columns_are_all_or_nothing(tmp_path: Path) -> None:
    path = tmp_path / "rally_log.duckdb"
    match = small_match()
    with RallyLog.open(path) as log:
        save_roster(log)
        log.save_match(match)

    with duckdb.connect(str(path)) as conn, pytest.raises(duckdb.ConstraintException):
        conn.execute(
            "UPDATE matches SET source_video_url = 'https://example.com/v' WHERE id = ?",
            [match.id],
        )


def test_replacing_recorded_match_content_or_players_clears_review(log: RallyLog) -> None:
    game = Game(1, (Rally(1, start_frame=10, end_frame=40, status=RallyStatus.DONE),))
    match = replace(small_match(), annotation_mode=AnnotationMode.ASSISTED, games=(game,))
    log.save_match(match)
    assert log.mark_match_reviewed(match.id, (game,))
    assert log.get_match_summary(match.id).reviewed

    log.set_match_date(match.id, date(2026, 4, 11))
    assert log.get_match_summary(match.id).reviewed
    player = Player(PlayerId(new_id()), "Substitute", Handedness.LEFT)
    log.save_player(player)
    log.rewrite_match_player(match.id, P1.id, player.id)
    assert not log.get_match_summary(match.id).reviewed

    updated = log.load_match(match.id)
    assert log.mark_match_reviewed(match.id, updated.games)
    assert log.get_match_summary(match.id).reviewed
    # Full saves rewrite the recorded content even when the caller only changed metadata.
    log.save_match(replace(updated, date=date(2026, 4, 12)))
    assert not log.get_match_summary(match.id).reviewed


def test_the_gold_set_flag_leaves_review_and_survives_a_full_save(log: RallyLog) -> None:
    game = Game(1, (Rally(1, start_frame=10, end_frame=40, status=RallyStatus.DONE),))
    match = replace(small_match(), annotation_mode=AnnotationMode.ASSISTED, games=(game,))
    log.save_match(match)
    assert not log.get_match_summary(match.id).gold_set
    assert log.mark_match_reviewed(match.id, (game,))

    log.set_match_gold_set(match.id, True)
    summary = log.get_match_summary(match.id)
    assert (summary.gold_set, summary.reviewed) == (True, True)

    log.save_match(replace(match, date=date(2026, 4, 12)))
    assert log.get_match_summary(match.id).gold_set
    log.set_match_gold_set(match.id, False)
    assert not log.get_match_summary(match.id).gold_set
    with pytest.raises(MatchNotFound):
        log.set_match_gold_set(MatchId(new_id()), True)


def test_opening_a_rally_log_without_the_gold_set_flag_adds_it_as_false(tmp_path: Path) -> None:
    path = tmp_path / "pre_gold_set.duckdb"
    match = small_match()
    with RallyLog.open(path) as log:
        save_roster(log)
        log.save_match(match)
    with duckdb.connect(str(path)) as conn:
        conn.execute("ALTER TABLE matches DROP COLUMN gold_set")

    with RallyLog.open(path) as log:
        assert not log.get_match_summary(match.id).gold_set
        assert log.load_match(match.id) == match

    fresh = tmp_path / "fresh.duckdb"
    RallyLog.open(fresh).close()
    assert _matches_schema(path) == _matches_schema(fresh)


@pytest.mark.parametrize("has_video_columns", [False, True])
def test_opening_an_older_database_migrates_match_metadata(
    tmp_path: Path, has_video_columns: bool
) -> None:
    path = tmp_path / "legacy.duckdb"
    match_id = MatchId(new_id())
    with duckdb.connect(str(path)) as conn:
        conn.execute(
            "CREATE TABLE tournaments ("
            "id UUID PRIMARY KEY, name VARCHAR NOT NULL, tour VARCHAR NOT NULL)"
        )
        conn.execute(
            "CREATE TABLE players ("
            "id UUID PRIMARY KEY, name VARCHAR NOT NULL, handedness VARCHAR NOT NULL)"
        )
        conn.execute(
            "CREATE TABLE teams ("
            "id UUID PRIMARY KEY, player_low_id UUID NOT NULL, player_high_id UUID NOT NULL)"
        )
        conn.execute("CREATE TABLE franchises (id UUID PRIMARY KEY, name VARCHAR NOT NULL)")
        conn.execute(
            "CREATE TABLE franchise_matches ("
            "id UUID PRIMARY KEY, tournament_id UUID NOT NULL, "
            "franchise_a_id UUID NOT NULL, franchise_b_id UUID NOT NULL)"
        )
        video_columns = (
            ", source_video_url VARCHAR, source_video_id VARCHAR, source_video_path VARCHAR"
            if has_video_columns
            else ""
        )
        conn.execute(
            "CREATE TABLE matches ("
            "id UUID PRIMARY KEY, tournament_id UUID NOT NULL, "
            "team_a_id UUID NOT NULL, team_b_id UUID NOT NULL, "
            f"franchise_match_id UUID{video_columns})"
        )
        conn.execute(
            "INSERT INTO tournaments VALUES (?, ?, ?)",
            [TOURNAMENT.id, TOURNAMENT.name, TOURNAMENT.tour.value],
        )
        for player in (P1, P2, P3, P4):
            conn.execute(
                "INSERT INTO players VALUES (?, ?, ?)",
                [player.id, player.name, player.handedness.value],
            )
        conn.execute("INSERT INTO teams VALUES (?, ?, ?)", [SERVERS.id, *SERVERS.player_ids])
        conn.execute("INSERT INTO teams VALUES (?, ?, ?)", [RECEIVERS.id, *RECEIVERS.player_ids])
        conn.execute(
            "INSERT INTO matches (id, tournament_id, team_a_id, team_b_id) VALUES (?, ?, ?, ?)",
            [match_id, TOURNAMENT.id, SERVERS.id, RECEIVERS.id],
        )
        if has_video_columns:
            conn.execute(
                "UPDATE matches SET source_video_url = ?, "
                "source_video_id = ?, source_video_path = ?",
                ["https://example.com/existing", "existing", "footage/existing.mp4"],
            )

    video = SourceVideo(
        url="https://www.youtube.com/watch?v=legacy00001",
        video_id="legacy00001",
        path=Path("footage/legacy00001.mp4"),
    )
    with RallyLog.open(path) as log:
        migrated = log.load_match(match_id)
        assert migrated.date is None
        assert migrated.source_video == (
            SourceVideo("https://example.com/existing", "existing", Path("footage/existing.mp4"))
            if has_video_columns
            else None
        )
        assert migrated.annotation_mode is AnnotationMode.GOLD
        assert not log.get_match_summary(match_id).reviewed
        assert migrated.source_video_frames is None
        assert log.get_operator_time(match_id) == OperatorTimeSummary()
        log.set_match_source_video(match_id, video)
        assert log.load_match(match_id).source_video == video
        log.set_match_date(match_id, date(2026, 4, 12))
        assert log.load_match(match_id).date == date(2026, 4, 12)


def test_opening_a_pre_date_database_migrates_matches_with_null_date(tmp_path: Path) -> None:
    path = tmp_path / "pre_date.duckdb"
    video = SourceVideo("https://example.com/existing", "existing", Path("footage/existing.mp4"))
    match = replace(
        small_match(),
        source_video=video,
        source_video_frames=3600,
        annotation_mode=AnnotationMode.ASSISTED,
    )
    start = datetime(2026, 1, 1, tzinfo=UTC)
    session = OperatorSession(
        new_id(), OperatorWorkspace.ANNOTATE, start, start + timedelta(seconds=30), 20
    )
    with RallyLog.open(path) as log:
        save_roster(log)
        log.save_match(match)
        log.upsert_operator_session(match.id, session)

    # Recreate `matches` as it existed immediately before issue #107 (no `date` column).
    with duckdb.connect(str(path)) as conn:
        conn.execute(
            """
            CREATE TABLE matches_pre_date (
                id UUID PRIMARY KEY,
                tournament_id UUID NOT NULL REFERENCES tournaments (id),
                team_a_id UUID NOT NULL REFERENCES teams (id),
                team_b_id UUID NOT NULL REFERENCES teams (id),
                franchise_match_id UUID REFERENCES franchise_matches (id),
                source_video_url VARCHAR,
                source_video_id VARCHAR,
                source_video_path VARCHAR,
                source_video_frames INTEGER CHECK (source_video_frames > 0),
                annotation_mode VARCHAR NOT NULL DEFAULT 'gold'
                    CHECK (annotation_mode IN ('gold', 'assisted'))
            )
            """
        )
        conn.execute(
            """
            INSERT INTO matches_pre_date
            SELECT id, tournament_id, team_a_id, team_b_id, franchise_match_id,
                   source_video_url, source_video_id, source_video_path,
                   source_video_frames, annotation_mode
            FROM matches
            """
        )
        conn.execute("DROP TABLE matches")
        conn.execute("ALTER TABLE matches_pre_date RENAME TO matches")

    with RallyLog.open(path) as log:
        migrated = log.load_match(match.id)
        assert migrated == replace(match, date=None)
        summary = log.get_match_summary(match.id)
        assert summary.date is None
        assert not summary.reviewed
        assert summary.annotation_mode is AnnotationMode.ASSISTED
        assert summary.source_video_frames == 3600
        assert log.get_operator_time(match.id).annotate_seconds == 20
        log.set_match_date(match.id, date(2026, 3, 21))
        assert log.load_match(match.id).date == date(2026, 3, 21)
        assert log.get_match_summary(match.id).date == date(2026, 3, 21)


def test_match_date_round_trips_and_set_match_date_preserves_rallies(log: RallyLog) -> None:
    match = replace(small_match(), date=date(2026, 4, 10))
    log.save_match(match)
    assert log.load_match(match.id) == match

    log.set_match_date(match.id, date(2026, 4, 15))
    assert log.load_match(match.id) == replace(match, date=date(2026, 4, 15))
    assert log.get_match_summary(match.id).date == date(2026, 4, 15)

    with pytest.raises(MatchNotFound):
        log.set_match_date(MatchId(new_id()), date(2026, 4, 15))
    invalid_none: Any = None
    with pytest.raises(ValueError, match="cannot be cleared"):
        log.set_match_date(match.id, invalid_none)
    with pytest.raises(ValueError, match="calendar date"):
        log.set_match_date(match.id, datetime(2026, 4, 15, tzinfo=UTC))
    with pytest.raises(ValueError, match="1000 or later"):
        log.set_match_date(match.id, date(999, 12, 31))
    with pytest.raises(ValueError, match="1000 or later"):
        replace(match, date=date(26, 4, 12))


def test_list_matches_orders_newest_date_first_nulls_last_then_tournament(log: RallyLog) -> None:
    beta = Tournament(TournamentId(new_id()), "Beta Open", Tour.PPA, "ppa-2026")
    alpha = Tournament(TournamentId(new_id()), "Alpha Open", Tour.APP, "app-2025")
    log.save_tournament(beta)
    log.save_tournament(alpha)

    oldest = replace(
        small_match(), id=MatchId(new_id()), tournament_id=alpha.id, date=date(2026, 1, 10)
    )
    newest_beta = replace(
        small_match(), id=MatchId(new_id()), tournament_id=beta.id, date=date(2026, 5, 2)
    )
    newest_alpha = replace(
        small_match(), id=MatchId(new_id()), tournament_id=alpha.id, date=date(2026, 5, 2)
    )
    undated_beta = replace(small_match(), id=MatchId(new_id()), tournament_id=beta.id, date=None)
    undated_alpha = replace(small_match(), id=MatchId(new_id()), tournament_id=alpha.id, date=None)
    for match in (undated_beta, oldest, newest_beta, undated_alpha, newest_alpha):
        log.save_match(match)

    assert [s.id for s in log.list_matches()] == [
        newest_alpha.id,
        newest_beta.id,
        oldest.id,
        undated_alpha.id,
        undated_beta.id,
    ]


@pytest.mark.parametrize(
    "bad",
    [
        "",
        "2026-02-30",
        "2025-02-29",
        "2026-13-01",
        "0999-12-31",
        "0002-04-12",
        "20260412",
        "2026-4-5",
        "2026-04-12T00:00:00",
    ],
)
def test_parse_match_date_rejects_malformed_dates(bad: str) -> None:
    assert parse_match_date("2024-02-29") == date(2024, 2, 29)
    assert parse_match_date("1000-01-01") == date(1000, 1, 1)
    with pytest.raises(ValueError):
        parse_match_date(bad)


# --- Play Segments and Calibrations -------------------------------------------------------


def test_play_segments_can_be_replaced_without_touching_rallies(log: RallyLog) -> None:
    match = small_match()
    log.save_match(match)
    segments = [PlaySegment(500, 500, CameraView.SIDELINE), PlaySegment(10, 499, CameraView.MAIN)]

    log.replace_play_segments(match.id, segments)

    assert log.get_play_segments(match.id) == (segments[1], segments[0])
    assert log.load_match(match.id).games == match.games


def test_overlapping_play_segments_are_refused(log: RallyLog) -> None:
    match = small_match()
    log.save_match(match)
    overlapping = [PlaySegment(10, 100, CameraView.MAIN), PlaySegment(100, 200, CameraView.MAIN)]

    with pytest.raises(ValueError, match="overlap"):
        log.replace_play_segments(match.id, overlapping)
    with pytest.raises(ValueError, match="overlap"):
        replace(match, play_segments=tuple(overlapping))

    assert log.get_play_segments(match.id) == match.play_segments


@pytest.mark.parametrize(("start", "end"), [(-1, 10), (10, 9)])
def test_a_play_segment_needs_frames_in_order(start: int, end: int) -> None:
    with pytest.raises(ValueError):
        PlaySegment(start, end, CameraView.MAIN)


def test_calibrations_of_one_view_can_be_replaced(log: RallyLog) -> None:
    match = small_match()
    log.save_match(match)
    later = Calibration(
        CameraView.MAIN,
        5000,
        5010,
        {Landmark.FAR_KITCHEN_CENTRE: PlacedLandmark(0.5, 0.4, 5015)},
        frozenset({Landmark.NEAR_BASELINE_LEFT}),
    )

    log.replace_calibrations(match.id, CameraView.MAIN, [MAIN_CALIBRATION, later])

    saved = log.get_calibrations(match.id)
    assert [c for c in saved if c.camera_view is CameraView.MAIN] == [MAIN_CALIBRATION, later]
    sideline = [c for c in saved if c.camera_view is CameraView.SIDELINE]
    assert sideline == [Calibration(CameraView.SIDELINE, 880, 900)]


def test_calibrations_are_saved_under_their_own_view(log: RallyLog) -> None:
    match = small_match()
    log.save_match(match)

    with pytest.raises(ValueError, match="can't be saved as"):
        log.replace_calibrations(match.id, CameraView.SIDELINE, [MAIN_CALIBRATION])


def test_two_calibrations_of_a_view_cannot_start_at_one_frame(log: RallyLog) -> None:
    match = small_match()
    log.save_match(match)
    twin = replace(MAIN_CALIBRATION, reference_frame=400)

    with pytest.raises(ValueError, match="start at frame 90"):
        log.replace_calibrations(match.id, CameraView.MAIN, [MAIN_CALIBRATION, twin])


def test_calibration_landmarks_must_be_inside_the_frame() -> None:
    with pytest.raises(ValueError, match="outside the video frame"):
        PlacedLandmark(1.2, 0.5, 0)
    with pytest.raises(ValueError, match="cannot be negative"):
        PlacedLandmark(0.5, 0.5, -1)


def test_calibration_landmark_cannot_be_both_placed_and_not_visible() -> None:
    with pytest.raises(ValueError, match="both placed and not visible"):
        Calibration(
            CameraView.MAIN,
            0,
            0,
            {Landmark.NEAR_KITCHEN_LEFT: PlacedLandmark(0.2, 0.5, 0)},
            frozenset({Landmark.NEAR_KITCHEN_LEFT}),
        )


def test_opening_an_older_database_migrates_calibration_landmarks(tmp_path: Path) -> None:
    path = tmp_path / "legacy_landmarks.duckdb"
    match = small_match()
    with RallyLog.open(path) as log:
        save_roster(log)
        log.save_match(match)
    with duckdb.connect(str(path)) as conn:
        # Legacy 6-column table without `status` or `frame`.
        conn.execute("DROP TABLE calibration_landmarks")
        conn.execute(
            "CREATE TABLE calibration_landmarks ("
            "match_id UUID NOT NULL, camera_view VARCHAR NOT NULL, "
            "effective_from_frame INTEGER NOT NULL, landmark VARCHAR NOT NULL, "
            "image_x DOUBLE NOT NULL, image_y DOUBLE NOT NULL, "
            "PRIMARY KEY (match_id, camera_view, effective_from_frame, landmark))"
        )
        conn.execute(
            "INSERT INTO calibration_landmarks VALUES "
            "(?, 'main', 90, 'near_baseline_left', 0.1, 0.9)",
            [match.id],
        )

    with RallyLog.open(path) as log:
        loaded = [c for c in log.get_calibrations(match.id) if c.camera_view is CameraView.MAIN]
        assert loaded == [
            Calibration(
                CameraView.MAIN,
                90,
                120,
                {Landmark.NEAR_BASELINE_LEFT: PlacedLandmark(0.1, 0.9, 120)},
            )
        ]
        # Can now store off-reference frames and not_visible marks.
        updated = Calibration(
            CameraView.MAIN,
            90,
            120,
            {Landmark.NEAR_BASELINE_LEFT: PlacedLandmark(0.1, 0.9, 135)},
            frozenset({Landmark.FAR_BASELINE_LEFT}),
        )
        log.replace_calibrations(match.id, CameraView.MAIN, [updated])
        reloaded = [c for c in log.get_calibrations(match.id) if c.camera_view is CameraView.MAIN]
        assert reloaded == [updated]


def test_editing_a_missing_match_fails(log: RallyLog) -> None:
    missing = MatchId(new_id())

    with pytest.raises(MatchNotFound):
        log.replace_play_segments(missing, [])
    with pytest.raises(MatchNotFound):
        log.replace_calibrations(missing, CameraView.MAIN, [])
    with pytest.raises(MatchNotFound):
        log.get_calibrations(missing)


def test_opening_an_older_database_allows_one_frame_play_segments(tmp_path: Path) -> None:
    path = tmp_path / "legacy.duckdb"
    match = small_match()
    with RallyLog.open(path) as log:
        save_roster(log)
        log.save_match(match)
    with duckdb.connect(str(path)) as conn:
        # The table as first released: end strictly after start.
        conn.execute("DROP TABLE play_segments")
        conn.execute(
            "CREATE TABLE play_segments (match_id UUID NOT NULL, start_frame INTEGER NOT NULL, "
            "end_frame INTEGER NOT NULL, camera_view VARCHAR NOT NULL, "
            "CHECK (start_frame < end_frame), PRIMARY KEY (match_id, start_frame))"
        )
        conn.execute("INSERT INTO play_segments VALUES (?, 90, 450, 'main')", [match.id])

    with RallyLog.open(path) as log:
        assert log.get_play_segments(match.id) == (PlaySegment(90, 450, CameraView.MAIN),)
        log.replace_play_segments(match.id, [PlaySegment(7, 7, CameraView.MAIN)])
        assert log.get_play_segments(match.id) == (PlaySegment(7, 7, CameraView.MAIN),)


# --- Settled migration, Player anchors, and Team ends -------------------------------------


@pytest.mark.parametrize("missing", ["net_cord", "bounce_frame"])
def test_migrating_shots_preserves_existing_facts_and_accepts_new_faults(
    tmp_path: Path, missing: str
) -> None:
    path = tmp_path / "legacy_shots.duckdb"
    match = small_match()
    with RallyLog.open(path) as log:
        save_roster(log)
        log.save_match(match)
    with duckdb.connect(str(path)) as conn:
        conn.execute(
            f"CREATE TABLE legacy AS SELECT * EXCLUDE ({missing}, {missing}_certainty) FROM shots"
        )
        conn.execute("DROP TABLE shots")
        conn.execute("ALTER TABLE legacy RENAME TO shots")

    with RallyLog.open(path) as log:
        assert log.load_match(match.id) == match  # The new Fact starts Unknown on every Shot.
    with duckdb.connect(str(path)) as conn:
        conn.execute(
            "UPDATE shots SET error_kind = 'net_touch', net_cord = false, "
            "net_cord_certainty = 'observed' WHERE error_kind = 'net'"
        )
        conn.execute(
            "UPDATE shots SET bounce_frame = 150, bounce_frame_certainty = 'observed' "
            "WHERE contact_frame = 120"
        )
        with pytest.raises(duckdb.ConstraintException):
            conn.execute(
                "UPDATE shots SET bounce_frame_certainty = 'unknown' WHERE bounce_frame = 150"
            )
        with pytest.raises(duckdb.ConstraintException):
            conn.execute("UPDATE shots SET error_kind = 'invalid' WHERE has_error")
        table = "SELECT table_oid FROM duckdb_tables() WHERE table_name = 'shots'"
        before = conn.execute(table).fetchone()
        migrate(conn)
        assert conn.execute(table).fetchone() == before

    with RallyLog.open(path) as log:
        assert log.get_games(match.id)[0].rallies[0].shots[0].bounce_frame == observed(150)
        shot = log.get_games(match.id)[0].rallies[0].shots[-1]
        assert shot.error is not None and shot.error.kind == observed(ErrorKind.NET_TOUCH)
        assert shot.net_cord == observed(False)


def test_opening_an_older_database_migrates_shot_positions_settled(tmp_path: Path) -> None:
    path = tmp_path / "legacy_shot_positions.duckdb"
    match = small_match()
    with RallyLog.open(path) as log:
        save_roster(log)
        log.save_match(match)

    with duckdb.connect(str(path)) as conn:
        # Legacy shot_positions without settled / settled_certainty.
        conn.execute("DROP TABLE shot_positions")
        conn.execute(
            "CREATE TABLE shot_positions ("
            "match_id UUID NOT NULL, game_number INTEGER NOT NULL, "
            "rally_number INTEGER NOT NULL, log_position INTEGER NOT NULL, "
            "player_id UUID NOT NULL REFERENCES players (id), "
            "position_x DOUBLE, position_y DOUBLE, position_certainty VARCHAR NOT NULL, "
            "PRIMARY KEY (match_id, game_number, rally_number, log_position, player_id))"
        )
        # Backcourt Observed -> settled Observed(False)
        conn.execute(
            "INSERT INTO shot_positions VALUES (?, 1, 1, 0, ?, -5.0, -22.0, 'observed')",
            [match.id, P1.id],
        )
        # Midcourt Inferred (|y| > 9.0) -> settled Inferred(False)
        conn.execute(
            "INSERT INTO shot_positions VALUES (?, 1, 1, 0, ?, 4.0, 9.5, 'inferred')",
            [match.id, P2.id],
        )
        # Frontcourt boundary (|y| == 9.0) -> settled Unknown
        conn.execute(
            "INSERT INTO shot_positions VALUES (?, 1, 1, 0, ?, -2.0, -9.0, 'observed')",
            [match.id, P3.id],
        )
        # Unknown position -> settled Unknown
        conn.execute(
            "INSERT INTO shot_positions VALUES (?, 1, 1, 0, ?, NULL, NULL, 'unknown')",
            [match.id, P4.id],
        )

    with RallyLog.open(path) as log:
        reloaded = log.load_match(match.id)
        positions = reloaded.games[0].rallies[0].shots[0].positions
        assert positions[P1.id] == PlayerPosition(
            observed(CourtPoint(-5.0, -22.0)), observed(False)
        )
        assert positions[P2.id] == PlayerPosition(inferred(CourtPoint(4.0, 9.5)), inferred(False))
        assert positions[P3.id] == PlayerPosition(observed(CourtPoint(-2.0, -9.0)), UNKNOWN)
        assert positions[P4.id] == PlayerPosition(UNKNOWN, UNKNOWN)


def test_player_anchors_and_team_ends_can_be_replaced_independently(log: RallyLog) -> None:
    match = small_match()
    log.save_match(match)

    anchors = [
        PlayerAnchor(300, P2.id, AnchorKind.POSITION, 0.4, 0.6),
        PlayerAnchor(100, P1.id, AnchorKind.IDENTITY, 0.2, 0.8),
    ]
    log.replace_player_anchors(match.id, anchors)
    assert log.get_player_anchors(match.id) == (anchors[1], anchors[0])

    ends = [TeamEnd(500, RECEIVERS.id), TeamEnd(20, SERVERS.id)]
    log.replace_team_ends(match.id, ends)
    assert log.get_team_ends(match.id) == (ends[1], ends[0])
    assert log.load_match(match.id).games == match.games


def test_ignore_anchors_round_trip_several_on_one_frame(log: RallyLog) -> None:
    match = small_match()
    log.save_match(match)
    anchors = [
        PlayerAnchor(50, None, AnchorKind.IGNORE, 0.7, 0.4),
        PlayerAnchor(50, P1.id, AnchorKind.IDENTITY, 0.2, 0.8),
        PlayerAnchor(50, None, AnchorKind.IGNORE, 0.1, 0.4),
    ]
    log.replace_player_anchors(match.id, anchors)
    assert log.get_player_anchors(match.id) == (anchors[1], anchors[2], anchors[0])

    with pytest.raises(ValueError, match="two ignore anchors"):
        log.replace_player_anchors(match.id, [anchors[0], anchors[0]])


def test_anchor_kind_must_match_whether_it_names_a_player() -> None:
    with pytest.raises(ValueError, match="must not name a Player"):
        PlayerAnchor(10, P1.id, AnchorKind.IGNORE, 0.5, 0.5)
    with pytest.raises(ValueError, match="must name a Player"):
        PlayerAnchor(10, None, AnchorKind.IDENTITY, 0.5, 0.5)


def test_opening_a_database_with_keyed_player_anchors_accepts_ignore_anchors(
    tmp_path: Path,
) -> None:
    path = tmp_path / "legacy_player_anchors.duckdb"
    match = small_match()
    kept = PlayerAnchor(100, P1.id, AnchorKind.IDENTITY, 0.2, 0.8)
    with RallyLog.open(path) as log:
        save_roster(log)
        log.save_match(match)
    with duckdb.connect(str(path)) as conn:
        conn.execute("DROP TABLE player_anchors")
        conn.execute(
            "CREATE TABLE player_anchors ("
            "match_id UUID NOT NULL, frame INTEGER NOT NULL CHECK (frame >= 0), "
            "player_id UUID NOT NULL, "
            "kind VARCHAR NOT NULL CHECK (kind IN ('identity', 'position')), "
            "image_x DOUBLE NOT NULL CHECK (image_x BETWEEN 0 AND 1), "
            "image_y DOUBLE NOT NULL CHECK (image_y BETWEEN 0 AND 1), "
            "PRIMARY KEY (match_id, frame, player_id))"
        )
        conn.execute(
            "INSERT INTO player_anchors VALUES (?, 100, ?, 'identity', 0.2, 0.8)",
            [match.id, P1.id],
        )

    ignored = PlayerAnchor(100, None, AnchorKind.IGNORE, 0.6, 0.5)
    with RallyLog.open(path) as log:
        assert log.get_player_anchors(match.id) == (kept,)
        log.replace_player_anchors(match.id, [kept, ignored])
    with RallyLog.open(path) as log:
        assert log.get_player_anchors(match.id) == (kept, ignored)


def test_player_anchors_and_team_ends_validate_bounds_and_membership(log: RallyLog) -> None:
    match = small_match()
    log.save_match(match)
    outsider = Player(PlayerId(new_id()), "Outsider", Handedness.RIGHT)
    log.save_player(outsider)
    other_team = Team(TeamId(new_id()), (P1.id, outsider.id))
    log.save_team(other_team)

    with pytest.raises(ValueError, match="cannot be negative"):
        PlayerAnchor(-1, P1.id, AnchorKind.IDENTITY, 0.5, 0.5)
    with pytest.raises(ValueError, match="outside the video frame"):
        PlayerAnchor(10, P1.id, AnchorKind.POSITION, 1.1, 0.5)
    with pytest.raises(ValueError, match="two anchors"):
        log.replace_player_anchors(
            match.id,
            [
                PlayerAnchor(10, P1.id, AnchorKind.IDENTITY, 0.2, 0.3),
                PlayerAnchor(10, P1.id, AnchorKind.POSITION, 0.4, 0.5),
            ],
        )
    with pytest.raises(ValueError, match="not in Match"):
        log.replace_player_anchors(
            match.id, [PlayerAnchor(10, outsider.id, AnchorKind.IDENTITY, 0.5, 0.5)]
        )
    with pytest.raises(ValueError, match="cannot be negative"):
        TeamEnd(-5, SERVERS.id)
    with pytest.raises(ValueError, match="two TeamEnd"):
        log.replace_team_ends(match.id, [TeamEnd(10, SERVERS.id), TeamEnd(10, RECEIVERS.id)])
    with pytest.raises(ValueError, match="not in Match"):
        log.replace_team_ends(match.id, [TeamEnd(10, other_team.id)])


def test_team_end_at_uses_effective_from_semantics() -> None:
    ends = [TeamEnd(100, SERVERS.id), TeamEnd(500, RECEIVERS.id)]
    assert team_end_at([], 50) is None
    assert team_end_at(ends, 50) == TeamEnd(100, SERVERS.id)
    assert team_end_at(ends, 100) == TeamEnd(100, SERVERS.id)
    assert team_end_at(ends, 499) == TeamEnd(100, SERVERS.id)
    assert team_end_at(ends, 500) == TeamEnd(500, RECEIVERS.id)


def test_zone_for_y_uses_inclusive_inner_bounds() -> None:
    assert zone_for_y(0.0) is Zone.FRONTCOURT
    assert zone_for_y(9.0) is Zone.FRONTCOURT
    assert zone_for_y(-9.0) is Zone.FRONTCOURT
    assert zone_for_y(9.01) is Zone.MIDCOURT
    assert zone_for_y(18.0) is Zone.MIDCOURT
    assert zone_for_y(-18.0) is Zone.MIDCOURT
    assert zone_for_y(18.01) is Zone.BACKCOURT
    assert zone_for_y(-22.0) is Zone.BACKCOURT


def test_get_match_roster_returns_teams_and_sorted_players(log: RallyLog) -> None:
    match = small_match()
    log.save_match(match)

    roster = log.get_match_roster(match.id)
    assert roster.team_a_id == SERVERS.id
    assert roster.team_b_id == RECEIVERS.id
    assert [p.name for p in roster.team_a_players] == ["Partner Two", "Server One"]
    assert [p.name for p in roster.team_b_players] == ["Partner Four", "Returner Three"]
    assert roster.team_id_for(P1.id) == SERVERS.id
    assert roster.other_team_id(SERVERS.id) == RECEIVERS.id


# --- Games, Rallies and Shots (#12) ---------------------------------------------------------


def test_games_can_be_replaced_without_touching_segments_calibrations_or_players(
    log: RallyLog,
) -> None:
    match = small_match()
    log.save_match(match)
    assert log.get_games(match.id) == match.games

    new_games = (
        Game(1, (Rally(1, start_frame=10, end_frame=40, status=RallyStatus.DONE),)),
        Game(2, (Rally(1), Rally(2, start_frame=500))),
    )
    log.replace_games(match.id, new_games)

    reloaded = log.load_match(match.id)
    assert reloaded.games == new_games
    assert reloaded.play_segments == match.play_segments
    assert reloaded.calibrations == match.calibrations
    assert reloaded.player_anchors == match.player_anchors
    assert reloaded.team_ends == match.team_ends


def test_rally_status_and_scoreboard_winner_round_trip(log: RallyLog) -> None:
    match = small_match()
    log.save_match(match)
    rallies = log.get_games(match.id)[0].rallies
    assert rallies[0].status is RallyStatus.DONE
    assert rallies[0].scoreboard_winner_id == observed(RECEIVERS.id)
    assert rallies[1].status is RallyStatus.IN_PROGRESS
    assert rallies[2].status is RallyStatus.EMPTY
    assert rallies[2].scoreboard_winner_id == UNKNOWN


def test_opening_a_log_without_lets_adds_the_table_and_preserves_rallies(tmp_path: Path) -> None:
    path = tmp_path / "before_lets.duckdb"
    match = small_match()
    with RallyLog.open(path) as log:
        save_roster(log)
        log.save_match(match)
    with duckdb.connect(str(path)) as conn:
        conn.execute("DROP TABLE rally_lets")

    with RallyLog.open(path) as log:
        assert log.get_games(match.id) == match.games
        (game,) = match.games
        first, *rest = game.rallies
        lets = (Let(LetReason.OBSTRUCTION), Let(LetReason.REFEREE_STOPPAGE, 0, 0))
        edited = replace(game, rallies=(replace(first, lets=lets), *rest))
        log.replace_games(match.id, (edited,))

    with RallyLog.open(path) as log:
        assert log.load_match_games([match.id])[match.id].games == (edited,)
        log.replace_games(match.id, match.games)
        assert log.get_games(match.id) == match.games


def test_saving_a_match_accepts_adjacent_let_bounds_and_replaces_lets(log: RallyLog) -> None:
    match = small_match()
    (game,) = match.games
    first, *rest = game.rallies
    lets = (
        Let(LetReason.UNKNOWN, start_frame=96),
        Let(LetReason.OBSTRUCTION, 97, 97),
        Let(LetReason.UNKNOWN),
        Let(LetReason.REFEREE_STOPPAGE, 98, 99),
    )
    recorded_game = replace(game, rallies=(replace(first, lets=lets), *rest))
    match = replace(match, games=(recorded_game,))

    log.save_match(match)
    assert log.load_match(match.id).games == (recorded_game,)

    edited_game = replace(game, rallies=(replace(first, lets=lets[1:2]), *rest))
    log.save_match(replace(match, games=(edited_game,)))
    assert log.load_match(match.id).games == (edited_game,)


@pytest.mark.parametrize(
    ("start_frame", "lets", "message"),
    [
        (None, (Let(LetReason.UNKNOWN, start_frame=-1),), "before frame 0"),
        (None, (Let(LetReason.UNKNOWN, end_frame=-1),), "before frame 0"),
        (None, (Let(LetReason.UNKNOWN, 10, 9),), "before it starts"),
        (None, (Let(LetReason.UNKNOWN, end_frame=2**31),), "too large to store"),
        (None, (Let(LetReason.UNKNOWN, 10), Let(LetReason.UNKNOWN, end_frame=9)), "earlier Let"),
        (None, (Let(LetReason.UNKNOWN, 0, 10), Let(LetReason.UNKNOWN, 10)), "earlier Let"),
        (
            None,
            (Let(LetReason.UNKNOWN, 5, 6), Let(LetReason.UNKNOWN), Let(LetReason.UNKNOWN, 5)),
            "earlier Let",
        ),
        (10, (Let(LetReason.UNKNOWN, 9, 10),), "before the Rally starts"),
        (10, (Let(LetReason.UNKNOWN, start_frame=10),), "before the Rally starts"),
    ],
)
def test_invalid_let_frames_are_rejected(
    log: RallyLog, start_frame: int | None, lets: tuple[Let, ...], message: str
) -> None:
    match = small_match()
    log.save_match(match)
    with pytest.raises(ValueError, match=message):
        log.replace_games(match.id, (Game(1, (Rally(1, start_frame=start_frame, lets=lets),)),))
    assert log.get_games(match.id) == match.games


def test_adjustments_round_trip_and_older_logs_open_with_none(tmp_path: Path) -> None:
    path = tmp_path / "before_adjustments.duckdb"
    match = small_match()
    with RallyLog.open(path) as log:
        save_roster(log)
        log.save_match(match)
    with duckdb.connect(str(path)) as conn:
        conn.execute("DROP TABLE game_adjustments")

    (game,) = match.games
    adjustments = (
        Adjustment(AdjustmentKind.FORFEIT, RECEIVERS.id, 0),
        Adjustment(AdjustmentKind.TECHNICAL_FOUL, SERVERS.id, 1, player_id=P1.id, frame=12),
        Adjustment(AdjustmentKind.SCORE_CORRECTION, RECEIVERS.id, 1, score=Score(3, 2, 1)),
        Adjustment(AdjustmentKind.RETIREMENT, SERVERS.id, len(game.rallies)),
    )
    edited = replace(game, adjustments=adjustments)
    with RallyLog.open(path) as log:
        assert log.get_games(match.id) == match.games
        assert log.get_games(match.id)[0].adjustments == ()
        log.replace_games(match.id, (edited,))

    with RallyLog.open(path) as log:
        assert log.get_games(match.id) == (edited,)
        log.replace_games(match.id, match.games)
        assert log.get_games(match.id) == match.games


@pytest.mark.parametrize(
    ("adjustment", "message"),
    [
        (Adjustment(AdjustmentKind.TECHNICAL_FOUL, SERVERS.id, -1), "must follow Rally 0 to 1"),
        (Adjustment(AdjustmentKind.TECHNICAL_FOUL, SERVERS.id, 2), "must follow Rally 0 to 1"),
        (Adjustment(AdjustmentKind.FORFEIT, TeamId(new_id()), 0), "is not in Match"),
        (
            Adjustment(AdjustmentKind.TECHNICAL_FOUL, SERVERS.id, 1, player_id=PlayerId(new_id())),
            "is not in Match",
        ),
        (
            Adjustment(AdjustmentKind.TECHNICAL_FOUL, SERVERS.id, 1, player_id=P3.id),
            "not on its Team",
        ),
        (Adjustment(AdjustmentKind.TECHNICAL_FOUL, SERVERS.id, 1, frame=-1), "before frame 0"),
        (Adjustment(AdjustmentKind.SCORE_CORRECTION, SERVERS.id, 1), "must carry a Score"),
        (
            Adjustment(AdjustmentKind.RETIREMENT, SERVERS.id, 1, score=Score(1, 0, 1)),
            "only a Score Correction",
        ),
        (
            Adjustment(AdjustmentKind.SCORE_CORRECTION, SERVERS.id, 1, score=Score(-1, 0, 1)),
            "negative score",
        ),
    ],
)
def test_invalid_adjustments_are_rejected(
    log: RallyLog, adjustment: Adjustment, message: str
) -> None:
    match = small_match()
    log.save_match(match)
    with pytest.raises(ValueError, match=message):
        log.replace_games(match.id, (Game(1, (Rally(1),), adjustments=(adjustment,)),))
    assert log.get_games(match.id) == match.games


def test_adjustments_must_be_in_rally_order(log: RallyLog) -> None:
    match = small_match()
    log.save_match(match)
    later = Adjustment(AdjustmentKind.TECHNICAL_FOUL, SERVERS.id, 1)
    earlier = Adjustment(AdjustmentKind.TECHNICAL_FOUL, RECEIVERS.id, 0)
    with pytest.raises(ValueError, match="earlier Adjustment"):
        log.replace_games(match.id, (Game(1, (Rally(1),), adjustments=(later, earlier)),))


def test_legacy_observed_winner_in_play_moves_to_its_own_field(tmp_path: Path) -> None:
    path = tmp_path / "legacy_winners.duckdb"
    match = small_match()
    with RallyLog.open(path) as log:
        save_roster(log)
        log.save_match(match)
        log.replace_games(
            match.id,
            (
                Game(
                    1,
                    (
                        Rally(1, winner_id=observed(SERVERS.id), winner_source=WinnerSource.PLAY),
                        Rally(2, winner_id=inferred(SERVERS.id), winner_source=WinnerSource.PLAY),
                        Rally(
                            3, winner_id=observed(SERVERS.id), winner_source=WinnerSource.CHALLENGE
                        ),
                    ),
                ),
            ),
        )
    with duckdb.connect(str(path)) as conn:
        conn.execute("ALTER TABLE rallies DROP COLUMN manual_winner_id")
        conn.execute("ALTER TABLE rallies DROP COLUMN cleared_start_fields")
    with RallyLog.open(path) as log:
        (game,) = log.get_games(match.id)
        first, *others = game.rallies
        assert first.manual_winner_id == SERVERS.id
        assert all(r.manual_winner_id is None for r in others)
        log.replace_games(
            match.id, (replace(game, rallies=(replace(first, manual_winner_id=None), *others)),)
        )
    with RallyLog.open(path) as log:
        assert log.get_games(match.id)[0].rallies[0].manual_winner_id is None


def test_orphan_cleanup_keeps_a_team_and_player_referenced_only_by_an_adjustment(
    tmp_path: Path,
) -> None:
    path = tmp_path / "adjustment_refs.duckdb"
    match = small_match()
    lone = Player(PlayerId(new_id()), "Lone Player", Handedness.RIGHT)
    other_team = Team(TeamId(new_id()), (P1.id, P3.id))
    with RallyLog.open(path) as log:
        save_roster(log)
        log.save_match(replace(match, games=(replace(match.games[0], adjustments=()),)))
        log.save_player(lone)
        log.save_team(other_team)
    # Simulate an old Rally Log whose Adjustment names a Team and Player outside the roster.
    with duckdb.connect(str(path)) as conn:
        conn.execute(
            "INSERT INTO game_adjustments (match_id, game_number, adjustment_number, kind, "
            "team_id, player_id, after_rally) VALUES (?, 1, 1, 'technical_foul', ?, ?, 0)",
            [match.id, other_team.id, lone.id],
        )
    with RallyLog.open(path) as log:
        log.delete_orphans(team_ids=[other_team.id], player_ids=[lone.id])
        assert log.get_team(other_team.id) == other_team
        assert log.get_player(lone.id) == lone


def test_orphan_cleanup_keeps_a_team_referenced_only_by_winner_in_play(tmp_path: Path) -> None:
    path = tmp_path / "winner_team.duckdb"
    match = small_match()
    other_team = Team(TeamId(new_id()), (P1.id, P3.id))
    with RallyLog.open(path) as log:
        save_roster(log)
        log.save_match(match)
        log.save_team(other_team)
    # Simulate an old Rally Log with a Team reference outside the Match roster.
    with duckdb.connect(str(path)) as conn:
        conn.execute(
            "UPDATE rallies SET manual_winner_id = ? WHERE match_id = ? AND number = 1",
            [other_team.id, match.id],
        )
    with RallyLog.open(path) as log:
        log.delete_orphans(team_ids=[other_team.id])
        assert log.get_team(other_team.id) == other_team


def test_match_summary_counts_done_and_total_rallies(log: RallyLog) -> None:
    match = small_match()
    log.save_match(match)
    summary = log.get_match_summary(match.id)
    assert (summary.done_rallies, summary.total_rallies) == (1, 3)

    # Un-Done (#133): a Done Rally saved back as In progress drops out of the Done count.
    (game,) = log.get_games(match.id)
    undone = (replace(game.rallies[0], status=RallyStatus.IN_PROGRESS), *game.rallies[1:])
    log.replace_games(match.id, (replace(game, rallies=undone),))
    summary = log.get_match_summary(match.id)
    assert (summary.done_rallies, summary.total_rallies) == (0, 3)

    log.replace_games(match.id, ())
    summary = log.get_match_summary(match.id)
    assert (summary.done_rallies, summary.total_rallies) == (0, 0)


def test_getting_or_replacing_games_of_a_missing_match_fails(log: RallyLog) -> None:
    missing = MatchId(new_id())
    with pytest.raises(MatchNotFound):
        log.get_games(missing)
    with pytest.raises(MatchNotFound):
        log.replace_games(missing, ())


@pytest.mark.parametrize(
    ("games", "message"),
    [
        ((Game(0),), "Game number"),
        ((Game(1), Game(1)), "two Games"),
        ((Game(1, (Rally(0),)),), "Rally number"),
        ((Game(1, (Rally(1), Rally(1))),), "two Rallies"),
        ((Game(1, (Rally(1, start_frame=-1),)),), "before frame 0"),
        ((Game(1, (Rally(1, end_frame=20),)),), "no start frame"),
        ((Game(1, (Rally(1, start_frame=30, end_frame=20),)),), "before it starts"),
        (
            (Game(1, (Rally(1, entries=(Shot(contact_frame=observed(-3)),)),)),),
            "before frame 0",
        ),
    ],
)
def test_replacing_games_checks_numbers_and_frames(
    log: RallyLog, games: tuple[Game, ...], message: str
) -> None:
    match = small_match()
    log.save_match(match)
    with pytest.raises(ValueError, match=message):
        log.replace_games(match.id, games)
    assert log.get_games(match.id) == match.games


@pytest.mark.parametrize("bounce", [-1, 10, 20, 21])
def test_bounce_must_follow_contact_and_precede_the_next(log: RallyLog, bounce: int) -> None:
    match = small_match()
    log.save_match(match)
    shots = (
        Shot(contact_frame=observed(10), bounce_frame=inferred(bounce)),
        Shot(contact_frame=observed(20)),
    )
    with pytest.raises(ValueError, match="bounce"):
        log.replace_games(match.id, (Game(1, (Rally(1, entries=shots),)),))
    assert log.get_games(match.id) == match.games


def test_open_ended_and_unseen_rallies_are_valid(log: RallyLog) -> None:
    match = small_match()
    log.save_match(match)
    games = (Game(1, (Rally(1, start_frame=0), Rally(2))),)
    log.replace_games(match.id, games)
    assert log.get_games(match.id) == games


def test_game_bounds_round_trip(log: RallyLog) -> None:
    match = small_match()
    log.save_match(match)
    games = (
        Game(1, (Rally(1, start_frame=10, end_frame=40),), start_frame=0, end_frame=99),
        # A gap between Games is allowed, and a Game may still have no bounds.
        Game(2, (Rally(1, start_frame=200, end_frame=260),), start_frame=150, end_frame=300),
        Game(3),
    )
    log.replace_games(match.id, games)
    assert log.get_games(match.id) == games
    assert log.load_match(match.id).games == games


@pytest.mark.parametrize(
    ("games", "message"),
    [
        ((Game(1, start_frame=0),), "both a start and an end"),
        ((Game(1, end_frame=10),), "both a start and an end"),
        ((Game(1, start_frame=-1, end_frame=10),), "before frame 0"),
        ((Game(1, start_frame=20, end_frame=10),), "before it starts"),
        ((Game(1, start_frame=0, end_frame=2**31),), "too large"),
        (
            (Game(1, start_frame=0, end_frame=100), Game(2, start_frame=100, end_frame=200)),
            "overlaps",
        ),
        # Bounded Games follow Game number order, skipping Games with no bounds.
        (
            (
                Game(1, start_frame=500, end_frame=600),
                Game(2),
                Game(3, start_frame=0, end_frame=100),
            ),
            "Game 3 .* comes before Game 1",
        ),
    ],
)
def test_replacing_games_checks_game_bounds(
    log: RallyLog, games: tuple[Game, ...], message: str
) -> None:
    match = small_match()
    log.save_match(match)
    with pytest.raises(ValueError, match=message):
        log.replace_games(match.id, games)
    assert log.get_games(match.id) == match.games


def test_a_rally_outside_its_game_is_stored_for_the_issues_lane_to_flag(log: RallyLog) -> None:
    match = small_match()
    log.save_match(match)
    games = (Game(1, (Rally(1, start_frame=80, end_frame=120),), start_frame=0, end_frame=99),)
    log.replace_games(match.id, games)
    assert log.get_games(match.id) == games


def test_the_games_table_refuses_inconsistent_bounds(tmp_path: Path) -> None:
    path = tmp_path / "bounds.duckdb"
    match = small_match()
    with RallyLog.open(path) as log:
        save_roster(log)
        log.save_match(match)
    with duckdb.connect(str(path)) as conn:
        for start, end in ((0, None), (None, 5), (-1, 5), (9, 5)):
            with pytest.raises(duckdb.ConstraintException):
                conn.execute(
                    "UPDATE games SET start_frame = ?, end_frame = ? WHERE match_id = ?",
                    [start, end, match.id],
                )


def test_opening_an_older_database_gives_games_bounds_from_their_framed_rallies(
    tmp_path: Path,
) -> None:
    path = tmp_path / "legacy_games.duckdb"
    match = replace(
        small_match(),
        games=(
            # First to last framed Rally; an open-ended Rally counts by its start.
            Game(
                1,
                (
                    Rally(1),
                    Rally(2, start_frame=100, end_frame=180),
                    Rally(3, start_frame=300),
                    Rally(4),
                ),
            ),
            # No framed Rallies: no bounds.
            Game(2, (Rally(1),)),
            Game(
                3,
                (
                    Rally(1, start_frame=500, end_frame=560),
                    Rally(2, start_frame=600, end_frame=640),
                ),
            ),
            # Would overlap Game 3: no bounds, so the Issues lane flags its Rallies instead.
            Game(4, (Rally(1, start_frame=550, end_frame=700),)),
            Game(5),
        ),
    )
    with RallyLog.open(path) as log:
        save_roster(log)
        log.save_match(match)

    with duckdb.connect(str(path)) as conn:
        conn.execute("CREATE TABLE legacy AS SELECT match_id, number FROM games")
        conn.execute("DROP TABLE games")
        conn.execute("ALTER TABLE legacy RENAME TO games")

    with RallyLog.open(path) as log:
        games = log.get_games(match.id)
    assert [(g.number, g.start_frame, g.end_frame) for g in games] == [
        (1, 100, 300),
        (2, None, None),
        (3, 500, 640),
        (4, None, None),
        (5, None, None),
    ]
    assert [g.rallies for g in games] == [g.rallies for g in match.games]

    # Opening again leaves the migrated table alone, with a new Rally Log's columns and checks.
    with RallyLog.open(path) as log:
        assert log.get_games(match.id) == games

    def game_table(db_path: Path) -> tuple[list[tuple[str, str]], list[str]]:
        with duckdb.connect(str(db_path)) as conn:
            columns = conn.execute(
                "SELECT column_name, data_type FROM duckdb_columns() "
                "WHERE table_name = 'games' ORDER BY column_index"
            ).fetchall()
            checks = conn.execute(
                "SELECT expression FROM duckdb_constraints() "
                "WHERE table_name = 'games' AND constraint_type = 'CHECK' ORDER BY expression"
            ).fetchall()
        return columns, [c for (c,) in checks]

    fresh = tmp_path / "fresh.duckdb"
    RallyLog.open(fresh).close()
    assert game_table(path) == game_table(fresh)


def test_replacing_games_checks_every_team_and_player_is_in_the_match(log: RallyLog) -> None:
    match = small_match()
    log.save_match(match)
    outsider = Player(PlayerId(new_id()), "Outsider", Handedness.RIGHT)
    log.save_player(outsider)
    other_team = Team(TeamId(new_id()), (P1.id, outsider.id))
    log.save_team(other_team)

    with pytest.raises(ValueError, match="winner in play: Team .* is not in Match"):
        log.replace_games(match.id, (Game(1, (Rally(1, manual_winner_id=other_team.id),)),))

    bad_rallies = [
        Rally(1, serving_team_id=observed(other_team.id)),
        Rally(1, winner_id=inferred(other_team.id)),
        Rally(1, scoreboard_winner_id=observed(other_team.id)),
        Rally(1, server_id=observed(outsider.id)),
        Rally(1, returner_id=observed(outsider.id)),
        Rally(1, challenge=Challenge(challenger_id=observed(outsider.id))),
        Rally(1, entries=(Shot(hitter_id=observed(outsider.id)),)),
        Rally(1, entries=(Shot(error=Error(player_id=observed(outsider.id))),)),
        Rally(1, entries=(Shot(positions={outsider.id: PlayerPosition()}),)),
    ]
    for rally in bad_rallies:
        with pytest.raises(ValueError, match="not in Match"):
            log.replace_games(match.id, (Game(1, (rally,)),))
    with pytest.raises(ValueError, match="not in Match"):
        log.save_match(replace(match, games=(Game(1, (bad_rallies[0],)),)))


@pytest.mark.parametrize("needs_match_migration", [False, True])
def test_opening_an_older_database_migrates_rally_status_and_scoreboard(
    tmp_path: Path, needs_match_migration: bool
) -> None:
    path = tmp_path / "legacy_rallies.duckdb"
    video = SourceVideo("https://example.com/legacy", "legacy", Path("footage/legacy.mkv"))
    match = replace(small_match(), source_video=video)
    with RallyLog.open(path) as log:
        save_roster(log)
        log.save_match(match)

    with duckdb.connect(str(path)) as conn:
        if needs_match_migration:
            conn.execute(
                "CREATE TABLE legacy_matches AS SELECT * EXCLUDE "
                "(annotation_mode, source_video_frames) FROM matches"
            )
            conn.execute("DROP TABLE matches")
            conn.execute("ALTER TABLE legacy_matches RENAME TO matches")
            conn.execute("DROP TABLE operator_sessions")

        # Legacy rallies without status / scoreboard_winner_id.
        conn.execute(
            "CREATE TABLE legacy AS SELECT * EXCLUDE "
            "(status, scoreboard_winner_id, scoreboard_winner_id_certainty, manual_winner_id, "
            "cleared_start_fields) "
            "FROM rallies"
        )
        conn.execute("DROP TABLE rallies")
        conn.execute("ALTER TABLE legacy RENAME TO rallies")
        # A Rally with only a known Referee Call, and an empty one.
        conn.execute(
            "INSERT INTO rallies (match_id, game_number, number, score_certainty, "
            "serving_team_id_certainty, server_id_certainty, returner_id_certainty, "
            "referee_call, referee_call_certainty, has_challenge, winner_id_certainty) "
            "VALUES (?, 1, 4, 'unknown', 'unknown', 'unknown', 'unknown', 'point', 'observed', "
            "FALSE, 'unknown')",
            [match.id],
        )

    with RallyLog.open(path) as log:
        summary = log.get_match_summary(match.id)
        assert summary.source_video == video
        assert summary.annotation_mode is AnnotationMode.GOLD
        assert summary.source_video_frames is None
        assert summary.operator_time == OperatorTimeSummary()
        assert (summary.done_rallies, summary.total_rallies) == (0, 4)
        rallies = log.get_games(match.id)[0].rallies
        assert [r.status for r in rallies] == [
            RallyStatus.IN_PROGRESS,  # Shots and known facts
            RallyStatus.IN_PROGRESS,  # an Observation Gap and a Challenge
            RallyStatus.EMPTY,  # nothing recorded
            RallyStatus.IN_PROGRESS,  # only a Referee Call
        ]
        assert all(r.scoreboard_winner_id == UNKNOWN for r in rallies)

    # Opening again leaves the migrated table alone.
    with RallyLog.open(path) as log:
        assert len(log.get_games(match.id)[0].rallies) == 4

    # The migrated table has exactly the columns, in the order, of a new Rally Log's.
    def rally_columns(db_path: Path) -> list[tuple[str, str]]:
        with duckdb.connect(str(db_path)) as conn:
            return conn.execute(
                "SELECT column_name, data_type FROM duckdb_columns() "
                "WHERE table_name = 'rallies' ORDER BY column_index"
            ).fetchall()

    fresh = tmp_path / "fresh.duckdb"
    RallyLog.open(fresh).close()
    assert rally_columns(path) == rally_columns(fresh)


# --- Player gender and derived Discipline (#119) --------------------------------------------


def test_team_and_match_discipline_derivation_and_lineup_validation() -> None:
    m, f = Gender.MALE, Gender.FEMALE
    assert team_discipline((m, m)) is Discipline.MENS_DOUBLES
    assert team_discipline((f, f)) is Discipline.WOMENS_DOUBLES
    assert team_discipline((m, f)) is Discipline.MIXED_DOUBLES
    assert team_discipline((f, m)) is Discipline.MIXED_DOUBLES
    assert team_discipline((m, None)) is None
    assert team_discipline((None, f)) is None
    assert team_discipline((None, None)) is None

    assert match_discipline((m, m), (m, m)) is Discipline.MENS_DOUBLES
    assert match_discipline((f, f), (f, f)) is Discipline.WOMENS_DOUBLES
    assert match_discipline((m, f), (f, m)) is Discipline.MIXED_DOUBLES
    assert match_discipline((m, m), (m, None)) is None
    assert match_discipline((None, None), (f, f)) is None

    # Disagreement between two fully gendered Teams returns None from match_discipline
    # and raises ValueError from check_match_lineup.
    for team_a, team_b in (
        ((m, m), (m, f)),
        ((m, m), (f, f)),
        ((f, f), (m, f)),
    ):
        assert match_discipline(team_a, team_b) is None
        with pytest.raises(ValueError, match="Invalid Match lineup"):
            check_match_lineup(team_a, team_b)

    assert check_match_lineup((m, f), (f, m)) is Discipline.MIXED_DOUBLES
    assert check_match_lineup((m, m), (m, None)) is None


def test_player_gender_round_trips_derives_discipline_and_enforces_check_constraint(
    tmp_path: Path,
) -> None:
    path = tmp_path / "gender.duckdb"
    p1 = replace(P1, gender=Gender.MALE)
    p2 = replace(P2, gender=Gender.FEMALE)
    p3 = replace(P3, gender=Gender.FEMALE)
    p4 = replace(P4, gender=Gender.MALE)
    match = small_match()
    with RallyLog.open(path) as log:
        log.save_tournament(TOURNAMENT)
        for player in (p1, p2, p3, p4):
            log.save_player(player)
        log.save_team(SERVERS)
        log.save_team(RECEIVERS)
        log.save_match(match)

        assert log.get_player(p1.id) == p1
        assert log.get_player(p2.id).gender is Gender.FEMALE
        assert log.get_match_roster(match.id).discipline is Discipline.MIXED_DOUBLES
        assert log.get_match_summary(match.id).discipline is Discipline.MIXED_DOUBLES
        assert [s.discipline for s in log.list_matches()] == [Discipline.MIXED_DOUBLES]

    with duckdb.connect(str(path)) as conn, pytest.raises(duckdb.ConstraintException):
        conn.execute("UPDATE players SET gender = 'other' WHERE id = ?", [p1.id])


@pytest.mark.parametrize("with_foreign_keys", [False, True])
def test_opening_a_pre_gender_database_migrates_players_with_null_gender(
    tmp_path: Path, with_foreign_keys: bool
) -> None:
    path = tmp_path / "pre_gender.duckdb"
    match = small_match()
    with RallyLog.open(path) as log:
        save_roster(log)
        log.save_match(match)

    with duckdb.connect(str(path)) as conn:
        if with_foreign_keys:
            # Recreate players without gender AND teams with FKs referencing players(id)
            # to confirm _migrate_drop_foreign_keys runs before _migrate_players.
            conn.execute("DROP TABLE teams")
        conn.execute(
            "CREATE TABLE players_pre_gender ("
            "id UUID PRIMARY KEY, name VARCHAR NOT NULL, handedness VARCHAR NOT NULL)"
        )
        conn.execute("INSERT INTO players_pre_gender SELECT id, name, handedness FROM players")
        conn.execute("DROP TABLE players")
        conn.execute("ALTER TABLE players_pre_gender RENAME TO players")
        if with_foreign_keys:
            conn.execute(
                "CREATE TABLE teams (id UUID PRIMARY KEY, "
                "player_low_id UUID NOT NULL REFERENCES players (id), "
                "player_high_id UUID NOT NULL REFERENCES players (id))"
            )
            conn.execute("INSERT INTO teams VALUES (?, ?, ?)", [SERVERS.id, *SERVERS.player_ids])
            conn.execute(
                "INSERT INTO teams VALUES (?, ?, ?)", [RECEIVERS.id, *RECEIVERS.player_ids]
            )

    with RallyLog.open(path) as log:
        assert all(p.gender is None for p in log.list_players())
        assert log.get_match_roster(match.id).discipline is None
        assert log.get_match_summary(match.id).discipline is None
        assert log.load_match(match.id) == match

        for player in (P1, P2, P3, P4):
            log.save_player(replace(player, gender=Gender.FEMALE))
        assert log.get_match_roster(match.id).discipline is Discipline.WOMENS_DOUBLES
        assert log.get_match_summary(match.id).discipline is Discipline.WOMENS_DOUBLES

    with duckdb.connect(str(path)) as conn, pytest.raises(duckdb.ConstraintException):
        conn.execute("UPDATE players SET gender = 'invalid' WHERE id = ?", [P1.id])


# --- Match reviewed & legacy ghost foreign-key migrations (#126) ---------------------------

_LEGACY_TEAMS_DDL = (
    "CREATE TABLE teams (id UUID PRIMARY KEY, "
    "player_low_id UUID NOT NULL REFERENCES players (id), "
    "player_high_id UUID NOT NULL REFERENCES players (id), "
    "CHECK (player_low_id < player_high_id), "
    "UNIQUE (player_low_id, player_high_id))"
)

_LEGACY_FRANCHISE_MATCHES_DDL = (
    "CREATE TABLE franchise_matches (id UUID PRIMARY KEY, "
    "tournament_id UUID NOT NULL REFERENCES tournaments (id), "
    "franchise_a_id UUID NOT NULL REFERENCES franchises (id), "
    "franchise_b_id UUID NOT NULL REFERENCES franchises (id))"
)

_PRE_REVIEW_MATCH_COLUMNS = (
    "id, tournament_id, team_a_id, team_b_id, franchise_match_id, date, "
    "source_video_url, source_video_id, source_video_path, "
    "source_video_frames, annotation_mode"
)


def _legacy_matches_ddl(name: str, *, with_fks: bool, with_reviewed: bool = False) -> str:
    t_ref = " REFERENCES tournaments (id)" if with_fks else ""
    team_ref = " REFERENCES teams (id)" if with_fks else ""
    fm_ref = " REFERENCES franchise_matches (id)" if with_fks else ""
    reviewed_col = "\n        reviewed BOOLEAN NOT NULL DEFAULT FALSE," if with_reviewed else ""
    return f"""
    CREATE TABLE {name} (
        id UUID PRIMARY KEY,
        tournament_id UUID NOT NULL{t_ref},
        team_a_id UUID NOT NULL{team_ref},
        team_b_id UUID NOT NULL{team_ref},
        franchise_match_id UUID{fm_ref},
        date DATE,
        source_video_url VARCHAR,
        source_video_id VARCHAR,
        source_video_path VARCHAR,
        source_video_frames INTEGER CHECK (source_video_frames > 0),
        annotation_mode VARCHAR NOT NULL DEFAULT 'gold'
            CHECK (annotation_mode IN ('gold', 'assisted')),{reviewed_col}
        CHECK (team_a_id <> team_b_id),
        CHECK (
            (source_video_url IS NULL AND source_video_id IS NULL AND source_video_path IS NULL)
            OR (
                source_video_url IS NOT NULL
                AND source_video_id IS NOT NULL
                AND source_video_path IS NOT NULL
            )
        ),
        CHECK (source_video_frames IS NULL OR source_video_path IS NOT NULL)
    )
    """


def _matches_schema(db_path: Path) -> tuple[list[tuple[Any, ...]], list[tuple[str, str]]]:
    with duckdb.connect(str(db_path)) as conn:
        cols = conn.execute(
            "SELECT column_name, data_type, is_nullable, column_default "
            "FROM duckdb_columns() WHERE table_name = 'matches' ORDER BY column_index"
        ).fetchall()
        constraints = sorted(
            conn.execute(
                "SELECT constraint_type, constraint_text "
                "FROM duckdb_constraints() WHERE table_name = 'matches'"
            ).fetchall()
        )
        return cols, constraints


def _recreate_pre_review_matches(
    conn: duckdb.DuckDBPyConnection, *, with_foreign_keys: bool
) -> None:
    """Rewrites `matches` directly (without `RENAME TO`) to the pre-#125 schema."""
    conn.execute("CREATE TEMP TABLE saved_matches AS SELECT * FROM matches")
    conn.execute("DROP TABLE matches")
    if with_foreign_keys:
        for table, ddl in (
            ("franchise_matches", _LEGACY_FRANCHISE_MATCHES_DDL),
            ("teams", _LEGACY_TEAMS_DDL),
        ):
            conn.execute(f"CREATE TEMP TABLE saved_{table} AS SELECT * FROM {table}")
            conn.execute(f"DROP TABLE {table}")
            conn.execute(ddl)
            conn.execute(f"INSERT INTO {table} SELECT * FROM saved_{table}")
    conn.execute(_legacy_matches_ddl("matches", with_fks=with_foreign_keys))
    conn.execute(
        f"INSERT INTO matches ({_PRE_REVIEW_MATCH_COLUMNS}) "
        f"SELECT {_PRE_REVIEW_MATCH_COLUMNS} FROM saved_matches"
    )


@pytest.mark.parametrize("with_foreign_keys", [False, True])
def test_opening_a_pre_review_database_adds_reviewed_for_every_match(
    tmp_path: Path, with_foreign_keys: bool
) -> None:
    path = tmp_path / "pre_review.duckdb"
    mlp_tournament = Tournament(TournamentId(new_id()), "MLP Atlanta", Tour.MLP, "mlp-2026")
    franchise_a = Franchise(FranchiseId(new_id()), "Dallas Flash")
    franchise_b = Franchise(FranchiseId(new_id()), "Miami Pickleball Club")
    franchise_match = FranchiseMatch(
        FranchiseMatchId(new_id()), mlp_tournament.id, franchise_a.id, franchise_b.id
    )
    video = SourceVideo("https://example.com/pre-review", "prerev001", Path("footage/prerev.mp4"))
    done_game = Game(1, (Rally(1, start_frame=10, end_frame=40, status=RallyStatus.DONE),))
    ppa_match = replace(
        small_match(),
        date=date(2026, 4, 10),
        source_video=video,
        source_video_frames=3600,
    )
    mlp_match = replace(
        small_match(),
        id=MatchId(new_id()),
        tournament_id=mlp_tournament.id,
        franchise_match_id=franchise_match.id,
        date=date(2026, 4, 12),
        annotation_mode=AnnotationMode.ASSISTED,
        games=(done_game,),
    )
    start = datetime(2026, 4, 12, tzinfo=UTC)
    session = OperatorSession(
        new_id(), OperatorWorkspace.ANNOTATE, start, start + timedelta(seconds=25), 20
    )

    with RallyLog.open(path) as log:
        save_roster(log)
        log.save_tournament(mlp_tournament)
        log.save_franchise(franchise_a)
        log.save_franchise(franchise_b)
        log.save_franchise_match(franchise_match)
        log.save_match(ppa_match)
        log.save_match(mlp_match)
        log.upsert_operator_session(ppa_match.id, session)

    with duckdb.connect(str(path)) as conn:
        _recreate_pre_review_matches(conn, with_foreign_keys=with_foreign_keys)

    with RallyLog.open(path) as log:
        summaries = {s.id: s for s in log.list_matches()}
        assert set(summaries) == {ppa_match.id, mlp_match.id}
        assert all(not summary.reviewed for summary in summaries.values())
        assert summaries[mlp_match.id].franchise_match_id == franchise_match.id
        assert summaries[ppa_match.id].source_video == video
        assert summaries[ppa_match.id].source_video_frames == 3600
        assert log.load_match(ppa_match.id) == ppa_match
        assert log.load_match(mlp_match.id) == mlp_match
        assert log.get_operator_time(ppa_match.id).annotate_seconds == 20

        assert log.mark_match_reviewed(mlp_match.id, (done_game,))
        assert log.get_match_summary(mlp_match.id).reviewed

    # Reopening preserves Review state and matches a fresh Rally Log's `matches` schema.
    with RallyLog.open(path) as log:
        assert log.get_match_summary(mlp_match.id).reviewed
        assert not log.get_match_summary(ppa_match.id).reviewed

    fresh = tmp_path / "fresh.duckdb"
    RallyLog.open(fresh).close()
    assert _matches_schema(path) == _matches_schema(fresh)

    with duckdb.connect(str(path)) as conn, pytest.raises(duckdb.ConstraintException):
        conn.execute("UPDATE matches SET reviewed = NULL WHERE id = ?", [ppa_match.id])


def _write_legacy_db_with_ghost_fks(path: Path) -> Match:
    """Creates a pre-ADR-0016 database whose `matches`, `rallies`, and `shot_positions` were
    rebuilt through `*_migrated` renames with `REFERENCES` constraints, leaving DuckDB's stale
    parent-table FK references behind."""
    mlp_tournament = Tournament(TournamentId(new_id()), "MLP Legacy", Tour.MLP, "mlp-2026")
    franchise_a = Franchise(FranchiseId(new_id()), "Dallas Flash")
    franchise_b = Franchise(FranchiseId(new_id()), "Miami Pickleball Club")
    franchise_match = FranchiseMatch(
        FranchiseMatchId(new_id()), mlp_tournament.id, franchise_a.id, franchise_b.id
    )
    match = replace(
        small_match(),
        tournament_id=mlp_tournament.id,
        franchise_match_id=franchise_match.id,
        date=date(2026, 4, 11),
        annotation_mode=AnnotationMode.ASSISTED,
    )
    with RallyLog.open(path) as log:
        log.save_tournament(mlp_tournament)
        for player in (P1, P2, P3, P4):
            log.save_player(player)
        log.save_team(SERVERS)
        log.save_team(RECEIVERS)
        log.save_franchise(franchise_a)
        log.save_franchise(franchise_b)
        log.save_franchise_match(franchise_match)
        log.save_match(match)

    with duckdb.connect(str(path)) as conn:
        for table in (
            "players",
            "teams",
            "franchise_matches",
            "matches",
            "rallies",
            "shot_positions",
        ):
            conn.execute(f"CREATE TEMP TABLE saved_{table} AS SELECT * FROM {table}")
            conn.execute(f"DROP TABLE {table}")

        conn.execute(
            "CREATE TABLE players ("
            "id UUID PRIMARY KEY, name VARCHAR NOT NULL, handedness VARCHAR NOT NULL)"
        )
        conn.execute("INSERT INTO players SELECT id, name, handedness FROM saved_players")
        conn.execute(_LEGACY_TEAMS_DDL)
        conn.execute("INSERT INTO teams SELECT * FROM saved_teams")
        conn.execute(_LEGACY_FRANCHISE_MATCHES_DDL)
        conn.execute("INSERT INTO franchise_matches SELECT * FROM saved_franchise_matches")

        # Reproduce the pre-ADR-0016 `*_migrated` -> RENAME TO sequence that left stale
        # parent-table FK entries for `matches_migrated`, `rallies_migrated`, and
        # `shot_positions_migrated`.
        conn.execute(_legacy_matches_ddl("matches_migrated", with_fks=True))
        conn.execute(
            f"INSERT INTO matches_migrated ({_PRE_REVIEW_MATCH_COLUMNS}) "
            f"SELECT {_PRE_REVIEW_MATCH_COLUMNS} FROM saved_matches"
        )
        conn.execute("ALTER TABLE matches_migrated RENAME TO matches")

        conn.execute(
            """
            CREATE TABLE rallies_migrated (
                match_id UUID NOT NULL,
                game_number INTEGER NOT NULL,
                number INTEGER NOT NULL,
                start_frame INTEGER,
                end_frame INTEGER,
                score_serving INTEGER,
                score_receiving INTEGER,
                score_server_number INTEGER,
                score_certainty VARCHAR NOT NULL,
                serving_team_id UUID REFERENCES teams (id),
                serving_team_id_certainty VARCHAR NOT NULL,
                server_id UUID REFERENCES players (id),
                server_id_certainty VARCHAR NOT NULL,
                returner_id UUID REFERENCES players (id),
                returner_id_certainty VARCHAR NOT NULL,
                referee_call VARCHAR,
                referee_call_certainty VARCHAR NOT NULL,
                has_challenge BOOLEAN NOT NULL,
                challenger_id UUID REFERENCES players (id),
                challenger_id_certainty VARCHAR,
                challenge_original_call VARCHAR,
                challenge_original_call_certainty VARCHAR,
                challenge_ruling VARCHAR,
                challenge_ruling_certainty VARCHAR,
                winner_id UUID REFERENCES teams (id),
                winner_id_certainty VARCHAR NOT NULL,
                winner_source VARCHAR,
                scoreboard_winner_id UUID REFERENCES teams (id),
                scoreboard_winner_id_certainty VARCHAR NOT NULL,
                status VARCHAR NOT NULL,
                PRIMARY KEY (match_id, game_number, number)
            )
            """
        )
        conn.execute(
            "INSERT INTO rallies_migrated "
            "SELECT * EXCLUDE (manual_winner_id, cleared_start_fields) FROM saved_rallies"
        )
        conn.execute("ALTER TABLE rallies_migrated RENAME TO rallies")

        conn.execute(
            """
            CREATE TABLE shot_positions_migrated (
                match_id UUID NOT NULL,
                game_number INTEGER NOT NULL,
                rally_number INTEGER NOT NULL,
                log_position INTEGER NOT NULL,
                player_id UUID NOT NULL REFERENCES players (id),
                position_x DOUBLE,
                position_y DOUBLE,
                position_certainty VARCHAR NOT NULL,
                settled BOOLEAN,
                settled_certainty VARCHAR NOT NULL,
                PRIMARY KEY (match_id, game_number, rally_number, log_position, player_id)
            )
            """
        )
        conn.execute("INSERT INTO shot_positions_migrated SELECT * FROM saved_shot_positions")
        conn.execute("ALTER TABLE shot_positions_migrated RENAME TO shot_positions")

    return match


def test_opening_a_legacy_database_clears_ghost_foreign_keys_from_past_renames(
    tmp_path: Path,
) -> None:
    path = tmp_path / "ghost_fks.duckdb"
    match = _write_legacy_db_with_ghost_fks(path)

    with RallyLog.open(path) as log:
        summary = log.get_match_summary(match.id)
        assert not summary.reviewed
        assert summary.date == date(2026, 4, 11)
        assert summary.annotation_mode is AnnotationMode.ASSISTED
        assert summary.franchise_match_id == match.franchise_match_id
        assert log.load_match(match.id) == match
        assert all(p.gender is None for p in log.list_players())

        # Orphan cleanup deletes from matches, franchise_matches, franchises, teams, players, and
        # tournaments in one transaction; any lingering ghost FK on those parents would fail here.
        log.delete_match(match.id)
        assert log.list_matches() == []
        assert log.list_franchise_matches() == []
        assert log.list_franchises() == []
        assert log.list_players() == []
        assert log.list_tournaments() == []


def test_opening_a_half_migrated_database_with_ghost_matches_fk_recovers(
    tmp_path: Path,
) -> None:
    path = tmp_path / "half_migrated.duckdb"
    match = _write_legacy_db_with_ghost_fks(path)

    # Simulate a log whose `matches` was already rebuilt with `reviewed` and no outgoing FKs,
    # leaving `franchise_matches` and `teams` stuck on the ghost `matches_migrated` reference.
    with duckdb.connect(str(path)) as conn:
        conn.execute(_legacy_matches_ddl("matches_rebuilt", with_fks=False, with_reviewed=True))
        conn.execute(
            f"INSERT INTO matches_rebuilt ({_PRE_REVIEW_MATCH_COLUMNS}) "
            f"SELECT {_PRE_REVIEW_MATCH_COLUMNS} FROM matches"
        )
        conn.execute("DROP TABLE matches")
        conn.execute("ALTER TABLE matches_rebuilt RENAME TO matches")

    with RallyLog.open(path) as log:
        assert not log.get_match_summary(match.id).reviewed
        assert log.load_match(match.id) == match
        log.delete_match(match.id)
        assert log.list_matches() == []
        assert log.list_tournaments() == []


def test_opening_a_pre_gender_database_with_ghost_player_fk_migrates_players(
    tmp_path: Path,
) -> None:
    path = tmp_path / "ghost_player_fk.duckdb"
    match = small_match()
    with RallyLog.open(path) as log:
        save_roster(log)
        log.save_match(match)

    # Simulate a log that already dropped all outgoing FKs before `players.gender` existed,
    # leaving a ghost `shot_positions_migrated` reference on `players`.
    with duckdb.connect(str(path)) as conn:
        conn.execute("CREATE TEMP TABLE saved_players AS SELECT * FROM players")
        conn.execute("DROP TABLE players")
        conn.execute(
            "CREATE TABLE players ("
            "id UUID PRIMARY KEY, name VARCHAR NOT NULL, handedness VARCHAR NOT NULL)"
        )
        conn.execute("INSERT INTO players SELECT id, name, handedness FROM saved_players")
        conn.execute(
            "CREATE TABLE shot_positions_migrated (player_id UUID NOT NULL REFERENCES players (id))"
        )
        conn.execute("ALTER TABLE shot_positions_migrated RENAME TO shot_positions_old")
        conn.execute("DROP TABLE shot_positions_old")

    with RallyLog.open(path) as log:
        assert all(p.gender is None for p in log.list_players())
        assert log.load_match(match.id) == match
        log.delete_match(match.id)
        assert log.list_players() == []
