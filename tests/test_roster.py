import hashlib
import tomllib
from collections.abc import Mapping
from concurrent.futures import ThreadPoolExecutor
from contextlib import suppress
from dataclasses import replace
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from threading import Barrier, BrokenBarrierError
from uuid import UUID, uuid4

import pytest

from pb_tokei import main
from pb_tokei.rally_log import (
    Discipline,
    Franchise,
    FranchiseId,
    Game,
    Gender,
    Handedness,
    MatchId,
    OperatorSession,
    OperatorWorkspace,
    Player,
    PlayerId,
    RallyLog,
    Tour,
    Tournament,
    TournamentId,
)
from pb_tokei.roster import RosterError, parse_roster, roster_template, set_up_match
from pb_tokei.rulebooks import RULEBOOKS

PPA = {"name": "PPA Atlanta Open 2026", "tour": "ppa"}


def roster_toml(
    *,
    match_id: UUID | None = None,
    match_date: str | None = "2026-04-12",
    tournament: dict[str, str] = PPA,
    team_a: tuple[tuple[str, str, str | None], ...] = (
        ("Anna Bright", "right", "female"),
        ("Ben Johns", "right", "male"),
    ),
    team_b: tuple[tuple[str, str, str | None], ...] = (
        ("Cara Lee", "left", "female"),
        ("Dan Kim", "right", "male"),
    ),
    franchise_match: Mapping[str, str | int] | None = None,
    video: dict[str, str] | None = None,
) -> str:
    lines = [f'id = "{match_id or uuid4()}"']
    if match_date is not None:
        lines.append(f'date = "{match_date}"')
    lines += ["", "[tournament]"]
    lines += [f'{key} = "{value}"' for key, value in tournament.items()]
    for team, players in (("team_a", team_a), ("team_b", team_b)):
        for name, handedness, gender in players:
            lines += ["", f"[[{team}.players]]", f'name = "{name}"', f'handedness = "{handedness}"']
            if gender is not None:
                lines.append(f'gender = "{gender}"')
    for section, table in (("franchise_match", franchise_match), ("video", video)):
        if table is not None:
            lines += ["", f"[{section}]"]
            lines += [
                f'{key} = "{value}"' if isinstance(value, str) else f"{key} = {value}"
                for key, value in table.items()
            ]
    return "\n".join(lines) + "\n"


def write(tmp_path: Path, text: str, name: str = "match.toml") -> Path:
    path = tmp_path / name
    path.write_text(text)
    return path


def run(capsys: pytest.CaptureFixture[str], *argv: str) -> tuple[int, str, str]:
    code = main(list(argv))
    out, err = capsys.readouterr()
    return code, out, err


# --- CLI round trip -----------------------------------------------------------------------


@pytest.mark.parametrize(
    ("rulebook", "error"),
    [("ppa-1800", "Unknown Rulebook"), ("mlp-2026", "not for the PPA Tour")],
)
def test_roster_rejects_invalid_rulebook(rulebook: str, error: str) -> None:
    with pytest.raises(RosterError, match=error):
        parse_roster(roster_toml(tournament={**PPA, "rulebook": rulebook}))


def test_tournament_keeps_its_rulebook_when_a_newer_one_is_added(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db = tmp_path / "log.duckdb"
    with RallyLog.open(db) as log:
        first = set_up_match(log, parse_roster(roster_toml()))
        historical = set_up_match(
            log,
            parse_roster(
                roster_toml(tournament={**PPA, "name": "Historical", "rulebook": "ppa-2025"})
            ),
        )
        assert log.get_match_setup(first.id).tournament.rulebook == "ppa-2026"
        assert log.get_match_setup(historical.id).tournament.rulebook == "ppa-2025"

    newer = replace(RULEBOOKS["ppa-2026"], first_year=2027)
    monkeypatch.setitem(RULEBOOKS, newer.id, newer)
    with RallyLog.open(db) as log:
        later = set_up_match(log, parse_roster(roster_toml()))
        assert later.tournament_id == first.tournament_id
        assert log.get_match_setup(later.id).tournament.rulebook == "ppa-2026"
        with pytest.raises(RosterError, match="already uses Rulebook 'ppa-2026'"):
            set_up_match(log, parse_roster(roster_toml(tournament={**PPA, "rulebook": "ppa-2027"})))
        fresh = set_up_match(
            log, parse_roster(roster_toml(tournament={**PPA, "name": "New Tournament"}))
        )
        assert log.get_match_setup(fresh.id).tournament.rulebook == "ppa-2027"


def test_new_add_list_round_trip(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    db = str(tmp_path / "log.duckdb")
    roster_file = tmp_path / "rosters" / "atlanta" / "qf.toml"

    code, out, _ = run(capsys, "match", "new", str(roster_file))
    assert code == 0
    assert out.strip() == str(roster_file)
    template = tomllib.loads(roster_file.read_text())
    match_id = UUID(template["id"])
    assert template["date"] == ""

    filled = roster_toml(
        match_id=match_id,
        video={"url": "https://youtu.be/abc", "video_id": "abc", "path": "../../footage/abc.mp4"},
    )
    roster_file.write_text(filled)
    converted = tmp_path / "footage" / "abc.60fps.mp4"
    converted.parent.mkdir()
    converted.touch()

    def probe(path: Path) -> int:
        assert path == converted and path.is_file()
        return 216_000

    monkeypatch.setattr("pb_tokei.camera_motion.video_frame_count", probe)
    code, out, err = run(capsys, "match", "add", str(roster_file), "--db", db)
    assert code == 0
    assert out.strip() == str(match_id)
    assert f"Rally Log: {Path(db).resolve()}" in err

    with RallyLog.open(db) as log:
        match = log.load_match(MatchId(match_id))
        start = datetime(2026, 1, 1, tzinfo=UTC)
        log.upsert_operator_session(
            match.id,
            OperatorSession(
                uuid4(), OperatorWorkspace.ANNOTATE, start, start + timedelta(minutes=15), 900
            ),
        )
    converted.unlink()
    code, out, err = run(capsys, "match", "list", "--db", db)
    assert code == 0
    assert f"Rally Log: {Path(db).resolve()}" in err
    assert out.splitlines() == [
        f"{match_id}  2026-04-12  PPA Atlanta Open 2026  Mixed Doubles  "
        "Anna Bright / Ben Johns  vs  Cara Lee / Dan Kim  video  Gold  active 15:00  ratio 0.25"
    ]

    assert match.date == date(2026, 4, 12)
    assert match.games == ()
    assert match.source_video is not None
    assert match.source_video.path == Path("footage/abc.mp4")
    assert match.source_video_frames == 216_000
    assert match.source_video_sha256 == hashlib.sha256(b"").hexdigest()


def test_roster_video_path_recording_rules(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    proj = tmp_path / "proj"
    external = tmp_path / "external"
    cwd = tmp_path / "unrelated_cwd"
    for d in (proj / "rosters", external, cwd):
        d.mkdir(parents=True)
    monkeypatch.chdir(cwd)
    db = proj / "rally_log.duckdb"

    cases = [
        # Relative to Roster File inside Rally Log dir -> recorded relative to Rally Log dir.
        (proj / "rosters" / "a.toml", "../footage/a.mp4", Path("footage/a.mp4")),
        # Relative to Roster File outside Rally Log dir -> recorded absolute.
        (external / "b.toml", "clips/b.mp4", (external / "clips" / "b.mp4").resolve()),
        # Absolute path inside Rally Log dir -> recorded relative to Rally Log dir.
        (external / "c.toml", str((proj / "footage" / "c.mp4").resolve()), Path("footage/c.mp4")),
        # Absolute path outside Rally Log dir -> recorded absolute.
        (
            proj / "rosters" / "d.toml",
            str((external / "d.mp4").resolve()),
            (external / "d.mp4").resolve(),
        ),
    ]
    for roster_path, raw_video_path, expected in cases:
        mid = uuid4()
        roster_path.write_text(
            roster_toml(
                match_id=mid,
                video={"url": "https://youtu.be/v", "video_id": "v", "path": raw_video_path},
            )
        )
        code, _, _ = run(capsys, "match", "add", str(roster_path), "--db", str(db))
        assert code == 0, roster_path
        with RallyLog.open(db) as log:
            loaded = log.load_match(MatchId(mid))
        assert loaded.source_video is not None
        assert loaded.source_video.path == expected


def test_match_add_warns_when_roster_video_is_missing(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "rally_log.duckdb"
    (tmp_path / "footage").mkdir()
    present_video = tmp_path / "footage" / "present.mp4"
    present_video.write_bytes(b"video")

    missing_roster = write(
        tmp_path,
        roster_toml(
            video={"url": "https://youtu.be/m", "video_id": "m", "path": "footage/nope.mp4"}
        ),
        "missing.toml",
    )
    code, _, err = run(capsys, "match", "add", str(missing_roster), "--db", str(db))
    assert code == 0
    assert "warning: source video not found" in err
    with RallyLog.open(db) as log:
        [missing] = log.list_matches()
    assert missing.source_video_sha256 is None

    present_roster = write(
        tmp_path,
        roster_toml(
            video={"url": "https://youtu.be/p", "video_id": "p", "path": "footage/present.mp4"}
        ),
        "present.toml",
    )
    code, _, err = run(capsys, "match", "add", str(present_roster), "--db", str(db))
    assert code == 0
    assert "warning:" not in err


def test_new_refuses_to_overwrite(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    existing = write(tmp_path, "keep me")
    code, _, err = run(capsys, "match", "new", str(existing))
    assert code == 1
    assert "already exists" in err
    assert existing.read_text() == "keep me"


def test_template_is_a_roster_file_once_filled_in() -> None:
    text = roster_template().replace('date = ""', 'date = "2026-04-12"', 1)
    for name in ["Open 2026", "A1", "A2", "B1", "B2"]:
        text = text.replace('name = ""', f'name = "{name}"', 1)
    roster = parse_roster(text)
    assert roster.date == date(2026, 4, 12)
    assert roster.tour is Tour.PPA
    assert roster.video is None


def test_roster_accepts_valid_string_and_toml_dates() -> None:
    assert parse_roster(roster_toml(match_date="2026-04-12")).date == date(2026, 4, 12)
    assert parse_roster(roster_toml(match_date=" 2026-04-12 ")).date == date(2026, 4, 12)
    toml_literal = roster_toml(match_date=None).replace(
        "\n[tournament]", "\ndate = 2026-04-12\n\n[tournament]", 1
    )
    assert parse_roster(toml_literal).date == date(2026, 4, 12)


def test_match_set_date_updates_date_and_list_output(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    first_id = uuid4()
    second_id = uuid4()
    run(
        capsys,
        "match",
        "add",
        str(write(tmp_path, roster_toml(match_id=first_id, match_date="2026-03-01"), "a.toml")),
        "--db",
        str(db),
    )
    run(
        capsys,
        "match",
        "add",
        str(write(tmp_path, roster_toml(match_id=second_id, match_date="2026-03-10"), "b.toml")),
        "--db",
        str(db),
    )
    # Simulate an older Match whose date is null.
    with RallyLog.open(db) as log:
        log.save_match(replace(log.load_match(MatchId(first_id)), date=None))

    code, out, _ = run(capsys, "match", "list", "--db", str(db))
    assert code == 0
    lines = out.splitlines()
    assert lines[0].startswith(f"{second_id}  2026-03-10  ")
    assert lines[1].startswith(f"{first_id}  —  ")

    code, out, _ = run(capsys, "match", "set-date", str(first_id), "2026-04-20", "--db", str(db))
    assert code == 0
    assert out.strip() == f"{first_id}  2026-04-20"

    code, out, _ = run(capsys, "match", "list", "--db", str(db))
    assert code == 0
    lines = out.splitlines()
    assert lines[0].startswith(f"{first_id}  2026-04-20  ")
    assert lines[1].startswith(f"{second_id}  2026-03-10  ")

    # Rejects malformed date, bad UUID, unknown Match, and missing DB.
    code, _, err = run(capsys, "match", "set-date", str(first_id), "2026-02-30", "--db", str(db))
    assert code == 1 and "error:" in err
    code, _, err = run(capsys, "match", "set-date", "not-a-uuid", "2026-04-20", "--db", str(db))
    assert code == 1 and "invalid Match UUID" in err
    code, _, err = run(capsys, "match", "set-date", str(uuid4()), "2026-04-20", "--db", str(db))
    assert code == 1 and "Match not found" in err
    code, _, err = run(
        capsys,
        "match",
        "set-date",
        str(first_id),
        "2026-04-20",
        "--db",
        str(tmp_path / "no.duckdb"),
    )
    assert code == 1 and "not found" in err


def test_list_without_database_fails(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    code, _, err = run(capsys, "match", "list", "--db", str(tmp_path / "missing.duckdb"))
    assert code == 1
    assert "not found" in err


def test_list_filters_by_tournament(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    db = str(tmp_path / "log.duckdb")
    other = {"name": "APP Chicago 2026", "tour": "app"}
    run(capsys, "match", "add", str(write(tmp_path, roster_toml(), "a.toml")), "--db", db)
    run(
        capsys,
        "match",
        "add",
        str(write(tmp_path, roster_toml(tournament=other), "b.toml")),
        "--db",
        db,
    )

    code, out, _ = run(capsys, "match", "list", "--db", db, "--tournament", "APP Chicago 2026")
    assert code == 0
    assert len(out.splitlines()) == 1
    assert "APP Chicago 2026" in out


# --- Reuse and refusal --------------------------------------------------------------------


def test_players_and_teams_are_reused_across_matches(tmp_path: Path) -> None:
    with RallyLog.open(tmp_path / "log.duckdb") as log:
        first = set_up_match(log, parse_roster(roster_toml()))
        # Same pair, listed the other way round, against new opponents.
        second = set_up_match(
            log,
            parse_roster(
                roster_toml(
                    team_a=(("Ben Johns", "right", "male"), ("Anna Bright", "right", "female")),
                    team_b=(("Eve Park", "left", "female"), ("Finn Ross", "right", "male")),
                )
            ),
        )
        assert second.tournament_id == first.tournament_id
        assert second.team_a_id == first.team_a_id
        assert second.team_b_id != first.team_b_id
        # The reused Team means its Players were found by name, not added again.
        anna, ben = log.find_player("Anna Bright"), log.find_player("Ben Johns")
        assert anna is not None and ben is not None
        assert set(log.get_team(second.team_a_id).player_ids) == {anna.id, ben.id}


def test_handedness_mismatch_fails_without_writing(tmp_path: Path) -> None:
    with RallyLog.open(tmp_path / "log.duckdb") as log:
        set_up_match(log, parse_roster(roster_toml()))
        clash = parse_roster(
            roster_toml(
                team_a=(("Anna Bright", "left", "female"), ("Zoe New", "right", "male")),
                team_b=(("Cara Lee", "left", "female"), ("Dan Kim", "right", "male")),
            )
        )
        with pytest.raises(RosterError, match="Anna Bright is stored as right-handed"):
            set_up_match(log, clash)
        assert not log.has_match(clash.match_id)
        assert log.find_player("Zoe New") is None
        anna = log.find_player("Anna Bright")
        assert anna is not None
        assert anna.handedness is Handedness.RIGHT


def test_concurrent_match_setup_reuses_roster_records(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db = tmp_path / "log.duckdb"
    with RallyLog.open(db):
        pass
    start = Barrier(2)
    reads = Barrier(2)
    list_players = RallyLog.list_players

    def read_players_together(log: RallyLog) -> list[Player]:
        players = list_players(log)
        # Without the setup lock, both connections see the empty roster before either writes.
        # With the lock, the first reader continues on timeout and commits before the second.
        with suppress(BrokenBarrierError):
            reads.wait(timeout=1.0)
        return players

    monkeypatch.setattr(RallyLog, "list_players", read_players_together)

    def create() -> MatchId:
        with RallyLog.open(db) as log:
            start.wait(timeout=5)
            return set_up_match(log, parse_roster(roster_toml())).id

    with ThreadPoolExecutor(2) as pool:
        first = pool.submit(create)
        second = pool.submit(create)
        assert first.result() != second.result()

    with RallyLog.open(db) as log:
        assert len(log.list_matches()) == 2
        assert len(log.list_tournaments()) == 1
        assert len(log.list_players()) == 4


def test_existing_match_is_refused_and_its_games_kept(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    roster_file = write(tmp_path, roster_toml())
    assert run(capsys, "match", "add", str(roster_file), "--db", str(db))[0] == 0
    match_id = MatchId(UUID(tomllib.loads(roster_file.read_text())["id"]))
    with RallyLog.open(db) as log:
        match = log.load_match(match_id)
        log.save_match(replace(match, games=(Game(1),)))

    code, _, err = run(capsys, "match", "add", str(roster_file), "--db", str(db))
    assert code == 1
    assert "already exists" in err
    with RallyLog.open(db) as log:
        assert log.load_match(match_id).games == (Game(1),)


# --- MLP ----------------------------------------------------------------------------------

MLP = {"name": "MLP Dallas 2026", "tour": "mlp"}
DALLAS_VS_MIAMI = {"franchise_a": "Dallas Flash", "franchise_b": "Miami Pickleball Club"}


def test_roster_trims_outer_whitespace_and_reuses_records(tmp_path: Path) -> None:
    first = parse_roster(roster_toml(tournament=MLP, franchise_match=DALLAS_VS_MIAMI))
    padded = parse_roster(
        roster_toml(
            tournament={**MLP, "name": " MLP Dallas 2026 "},
            team_a=(("Anna Bright ", "right", "female"), (" Ben Johns", "right", "male")),
            franchise_match={**DALLAS_VS_MIAMI, "franchise_a": "Dallas Flash "},
        )
    )
    with RallyLog.open(tmp_path / "log.duckdb") as log:
        match = set_up_match(log, first)
        reused = set_up_match(log, padded)

        assert replace(reused, id=match.id) == match


@pytest.mark.parametrize(
    ("tournament", "team_a", "franchise_match", "suggestion"),
    [
        (
            MLP,
            (("  anna  BRIGHT ", "right", "female"), ("Ben Johns", "right", "male")),
            DALLAS_VS_MIAMI,
            "Anna Bright",
        ),
        (
            MLP,
            (("Anna Bright", "right", "female"), ("Ben Johns", "right", "male")),
            {**DALLAS_VS_MIAMI, "franchise_a": "dallas   flash"},
            "Dallas Flash",
        ),
        (
            {"name": "mlp  dallas 2026", "tour": "app"},
            (("Anna Bright", "right", "female"), ("Ben Johns", "right", "male")),
            None,
            MLP["name"],
        ),
    ],
)
def test_normalized_names_suggest_the_existing_spelling(
    tmp_path: Path,
    tournament: dict[str, str],
    team_a: tuple[tuple[str, str, str | None], ...],
    franchise_match: dict[str, str] | None,
    suggestion: str,
) -> None:
    with RallyLog.open(tmp_path / "log.duckdb") as log:
        set_up_match(
            log, parse_roster(roster_toml(tournament=MLP, franchise_match=DALLAS_VS_MIAMI))
        )
        roster = parse_roster(
            roster_toml(tournament=tournament, team_a=team_a, franchise_match=franchise_match)
        )
        with pytest.raises(RosterError, match=f"did you mean '{suggestion}'"):
            set_up_match(log, roster)
        assert not log.has_match(roster.match_id)


def test_tournament_name_cannot_be_reused_on_another_tour(tmp_path: Path) -> None:
    with RallyLog.open(tmp_path / "log.duckdb") as log:
        set_up_match(log, parse_roster(roster_toml()))
        roster = parse_roster(roster_toml(tournament={**PPA, "tour": "app"}))
        with pytest.raises(RosterError, match="is on the PPA Tour"):
            set_up_match(log, roster)


def test_exact_match_wins_over_legacy_duplicates(tmp_path: Path) -> None:
    with RallyLog.open(tmp_path / "log.duckdb") as log:
        following = parse_roster(roster_toml(tournament=MLP, franchise_match=DALLAS_VS_MIAMI))
        first = set_up_match(
            log, parse_roster(roster_toml(tournament=MLP, franchise_match=DALLAS_VS_MIAMI))
        )
        log.save_player(Player(PlayerId(uuid4()), "ANNA BRIGHT", Handedness.LEFT))
        log.save_tournament(Tournament(TournamentId(uuid4()), MLP["name"], Tour.APP, "app-2025"))
        log.save_tournament(
            Tournament(TournamentId(uuid4()), MLP["name"].upper(), Tour.MLP, "mlp-2026")
        )
        log.save_franchise(Franchise(FranchiseId(uuid4()), "DALLAS FLASH"))

        reused = set_up_match(log, following)

        assert reused.tournament_id == first.tournament_id
        assert reused.team_a_id == first.team_a_id
        assert reused.franchise_match_id == first.franchise_match_id
        assert len(log.list_players()) == 5
        assert len(log.list_tournaments()) == 3
        assert len(log.list_franchises()) == 3


def test_mlp_matches_share_one_franchise_match(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    with RallyLog.open(tmp_path / "log.duckdb") as log:
        womens = set_up_match(
            log, parse_roster(roster_toml(tournament=MLP, franchise_match=DALLAS_VS_MIAMI))
        )
        # Entered with the Franchises the other way round: Miami's pair is Team A in the file.
        mens = set_up_match(
            log,
            parse_roster(
                roster_toml(
                    tournament=MLP,
                    team_a=(("Miami One", "right", "male"), ("Miami Two", "left", "male")),
                    team_b=(("Dallas One", "right", "male"), ("Dallas Two", "right", "male")),
                    franchise_match={
                        "franchise_a": "Miami Pickleball Club",
                        "franchise_b": "Dallas Flash",
                    },
                )
            ),
        )
        assert mens.franchise_match_id == womens.franchise_match_id
        assert womens.franchise_match_id is not None
        stored = log.get_franchise_match(womens.franchise_match_id)
        dallas = log.find_franchise("Dallas Flash")
        assert dallas is not None
        assert stored.franchise_a_id == dallas.id
        # Team A always plays for the Franchise Match's Franchise A (Dallas).
        dallas_one = log.find_player("Dallas One")
        assert dallas_one is not None
        assert dallas_one.id in log.get_team(mens.team_a_id).player_ids

        summaries = log.list_matches()
    assert {(s.franchise_a, s.franchise_b) for s in summaries} == {
        ("Dallas Flash", "Miami Pickleball Club")
    }


def test_mlp_listing_names_franchises(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    db = str(tmp_path / "log.duckdb")
    text = roster_toml(tournament=MLP, franchise_match=DALLAS_VS_MIAMI)
    run(capsys, "match", "add", str(write(tmp_path, text)), "--db", db)
    _, out, _ = run(capsys, "match", "list", "--db", db)
    assert "(Dallas Flash vs Miami Pickleball Club)  no video" in out


def test_second_meeting_needs_a_pinned_franchise_match(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    group, final = uuid4(), uuid4()
    db = tmp_path / "log.duckdb"
    with RallyLog.open(db) as log:
        for pinned in (group, final):
            set_up_match(
                log,
                parse_roster(
                    roster_toml(
                        tournament=MLP, franchise_match={**DALLAS_VS_MIAMI, "id": str(pinned)}
                    )
                ),
            )
        ambiguous = parse_roster(
            roster_toml(
                tournament=MLP,
                team_a=(("New Dallas One", "right", "female"), ("New Dallas Two", "left", "male")),
                franchise_match=DALLAS_VS_MIAMI,
            )
        )
        with pytest.raises(RosterError, match="met more than once"):
            set_up_match(log, ambiguous)
        assert not log.has_match(ambiguous.match_id)
        assert log.find_player("New Dallas One") is None
        pinned_final = set_up_match(
            log,
            parse_roster(
                roster_toml(tournament=MLP, franchise_match={**DALLAS_VS_MIAMI, "id": str(final)})
            ),
        )
        assert pinned_final.franchise_match_id == final

    unpinned = write(tmp_path, roster_toml(tournament=MLP, franchise_match=DALLAS_VS_MIAMI))
    code, _, err = run(capsys, "match", "add", str(unpinned), "--db", str(db))
    assert code == 1
    assert str(group) in err and str(final) in err
    assert "Give [franchise_match] id to pick one" in err


def test_pinned_franchise_match_must_agree(tmp_path: Path) -> None:
    pinned = str(uuid4())
    with RallyLog.open(tmp_path / "log.duckdb") as log:
        set_up_match(
            log,
            parse_roster(
                roster_toml(tournament=MLP, franchise_match={**DALLAS_VS_MIAMI, "id": pinned})
            ),
        )
        other = {"franchise_a": "Dallas Flash", "franchise_b": "St. Louis Shock", "id": pinned}
        clash = parse_roster(
            roster_toml(
                tournament={"name": "MLP Columbus 2026", "tour": "mlp"},
                team_a=(("Shock One", "right", "female"), ("Shock Two", "left", "male")),
                franchise_match=other,
            )
        )
        with pytest.raises(RosterError, match="other Franchises"):
            set_up_match(log, clash)
        assert not log.has_match(clash.match_id)
        assert log.find_franchise("St. Louis Shock") is None
        assert log.find_player("Shock One") is None
        assert log.find_tournament("MLP Columbus 2026", Tour.MLP) is None


def test_failed_write_rolls_back_the_whole_setup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    with RallyLog.open(tmp_path / "log.duckdb") as log:
        roster = parse_roster(roster_toml(tournament=MLP, franchise_match=DALLAS_VS_MIAMI))

        def fail(*_: object) -> None:
            raise RuntimeError("disk full")

        monkeypatch.setattr(log, "_insert_content", fail)
        with pytest.raises(RuntimeError, match="disk full"):
            set_up_match(log, roster)
        assert not log.has_match(roster.match_id)
        assert log.find_tournament("MLP Dallas 2026", Tour.MLP) is None
        assert log.find_player("Anna Bright") is None
        assert log.find_franchise("Dallas Flash") is None

        monkeypatch.undo()
        set_up_match(log, roster)
        assert log.has_match(roster.match_id)


# --- Malformed Roster Files ---------------------------------------------------------------


@pytest.mark.parametrize(
    ("text", "message"),
    [
        (roster_toml(tournament=MLP), "needs a Franchise Match"),
        (roster_toml(franchise_match=DALLAS_VS_MIAMI), "only MLP Matches"),
        (roster_toml(team_a=(("Solo", "right", "female"),)), "exactly two"),
        (
            roster_toml(team_b=(("Anna Bright", "right", "female"), ("Dan Kim", "right", "male"))),
            "can't appear twice",
        ),
        (roster_toml(team_a=(("A", "ambi", "female"), ("B", "right", "male"))), "left \\| right"),
        (
            roster_toml(team_a=(("A", "right", None), ("B", "right", "male"))),
            "missing gender",
        ),
        (
            roster_toml(team_a=(("A", "right", "other"), ("B", "right", "male"))),
            "male \\| female",
        ),
        (
            roster_toml(
                team_a=(("A", "right", "male"), ("B", "right", "male")),
                team_b=(("C", "right", "female"), ("D", "right", "male")),
            ),
            "Invalid Match lineup",
        ),
        (
            roster_toml(
                team_a=(("A", "right", "male"), ("B", "right", "male")),
                team_b=(("C", "right", "female"), ("D", "right", "female")),
            ),
            "Invalid Match lineup",
        ),
        (
            roster_toml(
                team_a=(("A", "right", "female"), ("B", "right", "female")),
                team_b=(("C", "right", "female"), ("D", "right", "male")),
            ),
            "Invalid Match lineup",
        ),
        (roster_toml(tournament={"name": "X", "tour": "wpt"}), "ppa \\| app \\| mlp"),
        (roster_toml(tournament={"name": " ", "tour": "ppa"}), "name must be non-empty"),
        ('id = "nope"\n' + roster_toml().split("\n", 1)[1], "not a UUID"),
        (roster_toml().split("\n", 1)[1], "missing id"),
        (roster_toml(match_date=None), "missing date"),
        (roster_toml(match_date=""), "date must be YYYY-MM-DD"),
        (roster_toml(match_date="2026-02-30"), "date must be YYYY-MM-DD"),
        (roster_toml(match_date="0999-12-31"), "date must be YYYY-MM-DD"),
        (roster_toml(match_date="0026-04-12"), "date must be YYYY-MM-DD"),
        (roster_toml(match_date="20260412"), "date must be YYYY-MM-DD"),
        (roster_toml(match_date="2026/04/12"), "date must be YYYY-MM-DD"),
        (roster_toml(match_date="not-a-date"), "date must be YYYY-MM-DD"),
        (
            roster_toml(match_date=None).replace(
                "\n[tournament]", "\ndate = 0026-04-12\n\n[tournament]", 1
            ),
            "1000 or later",
        ),
        (
            roster_toml(match_date=None).replace(
                "\n[tournament]", "\ndate = 2026-04-12T10:00:00\n\n[tournament]", 1
            ),
            "date must be YYYY-MM-DD",
        ),
        (
            roster_toml(match_date=None).replace(
                "\n[tournament]", "\ndate = 20260412\n\n[tournament]", 1
            ),
            "date must be YYYY-MM-DD",
        ),
        (roster_toml() + 'extra = "x"\n', "unknown keys: extra"),
        (roster_toml(video={"url": "u", "video_id": "v"}), "\\[video\\] is missing path"),
        ("id = [", "not valid TOML"),
        (
            roster_toml(
                tournament=MLP,
                franchise_match={"franchise_a": "Dallas Flash", "franchise_b": "Dallas Flash "},
            ),
            "can't play itself",
        ),
        (
            roster_toml(tournament=MLP, franchise_match={**DALLAS_VS_MIAMI, "id": "final"}),
            "\\[franchise_match\\] id is not a UUID",
        ),
        (
            roster_toml(tournament=MLP, franchise_match={**DALLAS_VS_MIAMI, "round": "final"}),
            "\\[franchise_match\\] has unknown keys: round",
        ),
    ],
)
def test_malformed_roster_files_are_rejected(text: str, message: str) -> None:
    with pytest.raises(RosterError, match=message):
        parse_roster(text)


def test_add_reports_bad_roster_file(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    path = write(tmp_path, roster_toml(tournament=MLP))
    code, _, err = run(capsys, "match", "add", str(path), "--db", str(tmp_path / "log.duckdb"))
    assert code == 1
    assert err.startswith(f"error: {path}:")


def test_add_reports_missing_roster_file(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    path = tmp_path / "nope.toml"
    code, _, err = run(capsys, "match", "add", str(path), "--db", str(tmp_path / "log.duckdb"))
    assert code == 1
    assert "cannot read Roster File" in err


def test_existing_match_error_does_not_blame_the_file(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = str(tmp_path / "log.duckdb")
    path = write(tmp_path, roster_toml())
    run(capsys, "match", "add", str(path), "--db", db)
    code, _, err = run(capsys, "match", "add", str(path), "--db", db)
    assert code == 1
    assert err.splitlines()[-1].startswith("error: Match ")


@pytest.mark.parametrize("command", ["add", "list", "set-date"])
def test_a_database_that_is_not_duckdb_is_an_error_not_a_traceback(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], command: str
) -> None:
    db = write(tmp_path, "not a database", "log.duckdb")
    args = ["match", command]
    if command == "add":
        args.append(str(write(tmp_path, roster_toml())))
    elif command == "set-date":
        args.extend([str(uuid4()), "2026-04-12"])
    code, _, err = run(capsys, *args, "--db", str(db))
    assert code == 1
    assert err.splitlines()[-1].startswith("error: ")
    assert "Traceback" not in err


# --- Player gender, backfill, and player set-gender CLI (#119) -----------------------------


def test_gender_mismatch_fails_without_writing(tmp_path: Path) -> None:
    with RallyLog.open(tmp_path / "log.duckdb") as log:
        set_up_match(log, parse_roster(roster_toml()))
        clash = parse_roster(
            roster_toml(
                team_a=(("Anna Bright", "right", "male"), ("Ben Johns", "right", "male")),
                team_b=(("Dan Kim", "right", "male"), ("Zoe New", "right", "male")),
            )
        )
        with pytest.raises(RosterError, match="Anna Bright is stored as female"):
            set_up_match(log, clash)
        assert not log.has_match(clash.match_id)
        assert log.find_player("Zoe New") is None
        anna = log.find_player("Anna Bright")
        assert anna is not None and anna.gender is Gender.FEMALE


def test_legacy_null_gender_backfills_atomically_and_refuses_conflicts(tmp_path: Path) -> None:
    db = tmp_path / "log.duckdb"
    with RallyLog.open(db) as log:
        first = set_up_match(log, parse_roster(roster_toml()))
        # Simulate a legacy Rally Log where Anna Bright & Ben Johns have gender=None.
        anna = log.find_player("Anna Bright")
        ben = log.find_player("Ben Johns")
        assert anna is not None and ben is not None
        log.save_player(replace(anna, gender=None))
        log.save_player(replace(ben, gender=None))
        assert log.get_match_summary(first.id).discipline is None

        # Multi-player backfill conflict: setting both Anna and Ben to male makes `first`
        # M+M vs F+M (invalid) even though the new Match itself is valid Men's Doubles.
        bad = parse_roster(
            roster_toml(
                team_a=(("Anna Bright", "right", "male"), ("Ben Johns", "right", "male")),
                team_b=(("New Man A", "right", "male"), ("New Man B", "right", "male")),
            )
        )
        with pytest.raises(RosterError, match="PPA Atlanta Open 2026"):
            set_up_match(log, bad)
        assert not log.has_match(bad.match_id)
        assert log.find_player("New Man A") is None
        assert log.get_player(anna.id).gender is None
        assert log.get_player(ben.id).gender is None

        # Compatible backfill succeeds atomically and derives Discipline on the legacy Match too.
        good = parse_roster(
            roster_toml(
                team_a=(("Anna Bright", "right", "female"), ("Ben Johns", "right", "male")),
                team_b=(("Eve Park", "left", "female"), ("Finn Ross", "right", "male")),
            )
        )
        second = set_up_match(log, good)
        assert log.get_player(anna.id).gender is Gender.FEMALE
        assert log.get_player(ben.id).gender is Gender.MALE
        assert log.get_match_summary(first.id).discipline is Discipline.MIXED_DOUBLES
        assert log.get_match_summary(second.id).discipline is Discipline.MIXED_DOUBLES


def test_player_set_gender_cli_updates_gender_and_validates_lineups(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    first_id = uuid4()
    assert (
        run(
            capsys,
            "match",
            "add",
            str(write(tmp_path, roster_toml(match_id=first_id), "a.toml")),
            "--db",
            str(db),
        )[0]
        == 0
    )
    with RallyLog.open(db) as log:
        anna = log.find_player("Anna Bright")
        ben = log.find_player("Ben Johns")
        assert anna is not None and ben is not None
        log.save_player(replace(anna, gender=None))

    # Legacy Match displays em dash for Discipline in `match list`.
    code, out, _ = run(capsys, "match", "list", "--db", str(db))
    assert code == 0
    assert "PPA Atlanta Open 2026  —  Anna Bright / Ben Johns" in out

    # Incompatible gender for Anna (would make M+M vs F+M) is refused without writing.
    code, _, err = run(capsys, "player", "set-gender", "Anna Bright", "male", "--db", str(db))
    assert code == 1
    assert "PPA Atlanta Open 2026" in err
    with RallyLog.open(db) as log:
        assert log.get_player(anna.id).gender is None

    # Compatible gender by exact name succeeds and restores derived Discipline in `match list`.
    code, out, _ = run(capsys, "player", "set-gender", "Anna Bright", "female", "--db", str(db))
    assert code == 0
    assert out.strip() == f"{anna.id}  Anna Bright  female"
    code, out, _ = run(capsys, "match", "list", "--db", str(db))
    assert code == 0
    assert "PPA Atlanta Open 2026  Mixed Doubles  Anna Bright / Ben Johns" in out

    # Also resolves by UUID (idempotent update).
    code, out, _ = run(capsys, "player", "set-gender", str(ben.id), "male", "--db", str(db))
    assert code == 0
    assert out.strip() == f"{ben.id}  Ben Johns  male"

    # Near-match suggestion when casing/spacing differs; unknown UUID; missing DB; non-DuckDB.
    code, _, err = run(capsys, "player", "set-gender", "anna  bright", "female", "--db", str(db))
    assert code == 1 and "did you mean 'Anna Bright'" in err
    code, _, err = run(capsys, "player", "set-gender", str(uuid4()), "female", "--db", str(db))
    assert code == 1 and "Player not found" in err
    code, _, err = run(
        capsys, "player", "set-gender", "Anna Bright", "female", "--db", str(tmp_path / "no.duckdb")
    )
    assert code == 1 and "not found" in err
    bad_db = write(tmp_path, "not duckdb", "bad.duckdb")
    code, _, err = run(capsys, "player", "set-gender", "Anna Bright", "female", "--db", str(bad_db))
    assert code == 1 and "Traceback" not in err

    # Ambiguous duplicate name asks for UUID.
    with RallyLog.open(db) as log:
        log.save_player(Player(PlayerId(uuid4()), "Anna Bright", Handedness.LEFT, Gender.FEMALE))
    code, _, err = run(capsys, "player", "set-gender", "Anna Bright", "female", "--db", str(db))
    assert code == 1 and "pass a Player UUID" in err
