"""MLP Franchise Matches: set up in one go, Positions 1-4, and the Game 4 sweep warning."""

import hashlib
from dataclasses import replace
from pathlib import Path
from typing import Any
from uuid import UUID, uuid4

import duckdb
import pytest
from fastapi.testclient import TestClient
from test_footage_jobs import LOCAL, URL_A, FakeStreamRunner
from test_roster import DALLAS_VS_MIAMI, MLP, roster_toml

from pb_tokei.annotate.app import create_app
from pb_tokei.franchise_match import match_winner
from pb_tokei.rally_log import (
    Adjustment,
    AdjustmentKind,
    Discipline,
    Error,
    ErrorKind,
    FranchisePosition,
    Game,
    Gender,
    Handedness,
    MatchId,
    MatchRoster,
    Player,
    PlayerId,
    Rally,
    RallyLog,
    RallyStatus,
    Shot,
    SourceVideo,
    TeamId,
    new_id,
    observed,
)
from pb_tokei.rally_log.schema import SCHEMA_FINGERPRINT, STATEMENTS, matches_table
from pb_tokei.roster import RosterError, parse_roster, set_up_match

DALLAS = ("Ben Johns", "Dan Kim", "Anna Bright", "Cara Lee")  # men, then women
MIAMI = ("Eli Ford", "Gus Hart", "Fay Lin", "Hana Ito")
WOMEN_DOUBLES = {"position": 1, "team_a": [2, 3], "team_b": [6, 7]}
MEN_DOUBLES = {"position": 2, "team_a": [0, 1], "team_b": [4, 5]}
MIXED_3 = {"position": 3, "team_a": [0, 2], "team_b": [4, 6]}
MIXED_4 = {"position": 4, "team_a": [1, 3], "team_b": [5, 7]}


@pytest.fixture
def db(tmp_path: Path) -> Path:
    db = tmp_path / "log.duckdb"
    RallyLog.open(db).close()
    return db


@pytest.fixture
def client(db: Path) -> TestClient:
    return TestClient(create_app(db), base_url=LOCAL, headers={"Origin": LOCAL})


def lineup() -> list[dict[str, str]]:
    genders = ("male", "male", "female", "female")
    return [
        {"name": name, "handedness": "right", "gender": gender}
        for names in (DALLAS, MIAMI)
        for name, gender in zip(names, genders, strict=True)
    ]


def franchise_match(**overrides: Any) -> dict[str, Any]:
    return {
        "date": "2026-04-12",
        "tournament": MLP["name"],
        **DALLAS_VS_MIAMI,
        "players": lineup(),
        "matches": [WOMEN_DOUBLES, MEN_DOUBLES, MIXED_3, MIXED_4],
        **overrides,
    }


def create(client: TestClient, **overrides: Any) -> list[str]:
    response = client.post("/api/franchise-matches", json=franchise_match(**overrides))
    assert response.status_code == 201, response.text
    return response.json()["match_ids"]


def assert_nothing_written(db: Path) -> None:
    with RallyLog.open(db) as log:
        assert not log.list_matches()
        assert not log.list_players()
        assert not log.list_tournaments()
        assert not log.list_franchises()


# --- Creating a Franchise Match ------------------------------------------------------------


@pytest.mark.parametrize(
    "matches",
    [[WOMEN_DOUBLES, MEN_DOUBLES, MIXED_3], [MIXED_4, MIXED_3, MEN_DOUBLES, WOMEN_DOUBLES]],
    ids=["three", "four"],
)
def test_one_call_sets_up_a_franchise_match_and_its_matches(
    client: TestClient, db: Path, matches: list[dict[str, Any]]
) -> None:
    response = client.post("/api/franchise-matches", json=franchise_match(matches=matches))

    assert response.status_code == 201, response.text
    created = response.json()
    detail = [client.get(f"/api/matches/{match_id}").json() for match_id in created["match_ids"]]
    assert [(m["franchise_position"], m["discipline"]) for m in detail] == [
        (1, "womens_doubles"),
        (2, "mens_doubles"),
        (3, "mixed_doubles"),
        (4, "mixed_doubles"),
    ][: len(matches)]
    assert {m["franchise_match_id"] for m in detail} == {created["id"]}
    # Franchise A is Team A in every Match.
    assert all(
        (m["franchise_a"], m["franchise_b"]) == tuple(DALLAS_VS_MIAMI.values()) for m in detail
    )
    assert detail[0]["team_a"] == ["Anna Bright", "Cara Lee"]
    assert detail[1]["team_a"] == ["Ben Johns", "Dan Kim"]
    assert detail[2]["team_a"] == ["Anna Bright", "Ben Johns"]
    assert detail[2]["team_b"] == ["Eli Ford", "Fay Lin"]
    with RallyLog.open(db) as log:
        # Each Player was created once, though most play twice.
        assert sorted(p.name for p in log.list_players()) == sorted((*DALLAS, *MIAMI))
        assert len(log.list_franchise_matches()) == 1
    listed = [m["id"] for m in client.get("/api/matches").json()]
    assert listed == created["match_ids"]


def test_a_franchise_match_fetches_its_shared_footage_once(db: Path) -> None:
    runner = FakeStreamRunner()
    app = create_app(db, footage_runner=runner)
    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        match_ids = create(client, footage_url=URL_A)

        footage = app.state.rally_logs.current.footage
        assert all(footage.wait_for(MatchId(UUID(match_id))) for match_id in match_ids)
        assert len(runner.download_calls) == 1
        assert len(runner.convert_calls) == 1
        detail = [client.get(f"/api/matches/{match_id}").json() for match_id in match_ids]
        assert {m["video_status"] for m in detail} == {"ready"}
        assert len({m["source_video_path"] for m in detail}) == 1


@pytest.mark.parametrize(
    ("overrides", "error"),
    [
        (
            {
                "matches": [
                    WOMEN_DOUBLES,
                    {"position": 2, "team_a": [2, 3], "team_b": [6, 7]},
                    MIXED_3,
                    MIXED_4,
                ]
            },
            "Game 2 is Men's Doubles, but its Players form Women's Doubles",
        ),
        (
            {"matches": [WOMEN_DOUBLES, MEN_DOUBLES, {**MIXED_3, "team_b": [6, 7]}]},
            "Invalid Match lineup: Mixed Doubles vs Women's Doubles",
        ),
        ({"matches": [WOMEN_DOUBLES, MEN_DOUBLES, MIXED_3, MIXED_3]}, "Game 3 is listed twice"),
        ({"matches": [WOMEN_DOUBLES, MIXED_3, MIXED_4]}, "A Franchise Match needs Game 2"),
        (
            {"matches": [WOMEN_DOUBLES, MEN_DOUBLES, {**MIXED_3, "team_b": [0, 6]}]},
            "a Player can't appear twice in a Match",
        ),
        (
            {"matches": [WOMEN_DOUBLES, MEN_DOUBLES, {**MIXED_3, "team_b": [5, 3]}]},
            "a Player can't play for both Franchises",
        ),
        (
            {"matches": [WOMEN_DOUBLES, MEN_DOUBLES, {**MIXED_3, "team_b": [4, 9]}]},
            "Game 3 names a Player who is not listed",
        ),
        (
            {
                "players": [*lineup(), lineup()[3]],
                "matches": [WOMEN_DOUBLES, MEN_DOUBLES, MIXED_3, {**MIXED_4, "team_a": [1, 8]}],
            },
            "a Player can't be listed twice",
        ),
        (
            {"players": [*lineup(), {"name": "Extra", "handedness": "left", "gender": "male"}]},
            "every listed Player must play in a Match",
        ),
        ({"franchise_b": " Dallas Flash"}, "a Franchise can't play itself"),
    ],
)
def test_an_invalid_franchise_match_is_refused_without_writing(
    client: TestClient, db: Path, overrides: dict[str, Any], error: str
) -> None:
    response = client.post("/api/franchise-matches", json=franchise_match(**overrides))

    assert response.status_code == 422, response.text
    assert error in response.json()["detail"]
    assert_nothing_written(db)


@pytest.mark.parametrize("position", [0, 5])
def test_a_position_outside_1_to_4_is_refused(client: TestClient, db: Path, position: int) -> None:
    matches = [WOMEN_DOUBLES, MEN_DOUBLES, {**MIXED_3, "position": position}]
    response = client.post("/api/franchise-matches", json=franchise_match(matches=matches))

    assert response.status_code == 422
    assert_nothing_written(db)


def test_existing_players_are_reused_and_backfilled_once(client: TestClient, db: Path) -> None:
    legacy = Player(PlayerId(new_id()), "Ben Johns", Handedness.RIGHT)
    with RallyLog.open(db) as log:
        log.save_player(legacy)
    players = lineup()
    players[0] = {"id": str(legacy.id), "gender": "male"}

    create(client, players=players)

    with RallyLog.open(db) as log:
        assert log.get_player(legacy.id).gender is Gender.MALE
        assert len(log.list_players()) == 8


def test_mlp_matches_are_no_longer_created_one_at_a_time(client: TestClient, db: Path) -> None:
    players = [
        {"name": n, "handedness": "right", "gender": "male"} for n in (*DALLAS[:2], *MIAMI[:2])
    ]
    body = {
        "date": "2026-04-12",
        "tournament": MLP["name"],
        "tour": "mlp",
        "team_a": players[:2],
        "team_b": players[2:],
    }
    assert client.post("/api/matches", json=body).status_code == 422
    assert (
        client.post("/api/matches", json={**body, "franchise_match": DALLAS_VS_MIAMI}).status_code
        == 422
    )
    assert_nothing_written(db)


# --- Editing Positions --------------------------------------------------------------------


def legacy_mixed_match(db: Path) -> MatchId:
    """An MLP Mixed Doubles Match in a Franchise Match of its own, with no Position."""
    roster = parse_roster(
        roster_toml(
            tournament=MLP,
            team_a=(("Ben Johns", "right", "male"), ("Anna Bright", "right", "female")),
            team_b=(("Eli Ford", "right", "male"), ("Fay Lin", "right", "female")),
            franchise_match={**DALLAS_VS_MIAMI, "id": str(uuid4())},
        )
    )
    with RallyLog.open(db) as log:
        return set_up_match(log, roster).id


def test_edit_match_places_a_match_only_in_a_free_position_of_its_discipline(
    client: TestClient, db: Path
) -> None:
    fm_id = client.post(
        "/api/franchise-matches",
        json=franchise_match(matches=[WOMEN_DOUBLES, MEN_DOUBLES, MIXED_3]),
    ).json()["id"]
    legacy = legacy_mixed_match(db)
    url = f"/api/matches/{legacy}"
    assert client.get(url).json()["franchise_position"] is None

    wrong_discipline = client.patch(url, json={"franchise_position": 1})
    assert wrong_discipline.status_code == 422
    assert "Game 1 is Women's Doubles" in wrong_discipline.json()["detail"]

    move = {"franchise_match": {**DALLAS_VS_MIAMI, "id": fm_id}}
    taken = client.patch(url, json={**move, "franchise_position": 3})
    assert taken.status_code == 422
    assert taken.json()["detail"] == "Game 3 of that Franchise Match already has a Match"

    moved = client.patch(url, json={**move, "franchise_position": 4})
    assert moved.status_code == 200, moved.text
    assert (moved.json()["franchise_match_id"], moved.json()["franchise_position"]) == (fm_id, 4)
    with RallyLog.open(db) as log:
        # The legacy Match's own Franchise Match is now empty, so it is gone.
        assert [fm.id for fm in log.list_franchise_matches()] == [UUID(fm_id)]

    # An unchanged Position is kept by other edits; null takes the Match out of the order.
    assert client.patch(url, json={"date": "2026-04-14"}).json()["franchise_position"] == 4
    assert client.patch(url, json={"franchise_position": None}).json()["franchise_position"] is None
    assert client.patch(url, json={"franchise_position": 4}).status_code == 200

    unplaced = client.patch(url, json={"franchise_match": None, "franchise_position": 4})
    assert unplaced.status_code == 422
    assert "only a Match in a Franchise Match has a Position" in unplaced.json()["detail"]
    cleared = client.patch(url, json={"franchise_match": None})
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["franchise_position"] is None


def test_leaving_mlp_clears_every_position(client: TestClient, db: Path) -> None:
    match_ids = create(client)
    tournament_id = client.get(f"/api/matches/{match_ids[0]}").json()["tournament_id"]

    response = client.patch(f"/api/tournaments/{tournament_id}", json={"tour": "ppa"})

    assert response.status_code == 200, response.text
    for match_id in match_ids:
        detail = client.get(f"/api/matches/{match_id}").json()
        assert (detail["franchise_match_id"], detail["franchise_position"]) == (None, None)


def test_a_gender_edit_that_breaks_a_positions_discipline_is_refused(
    client: TestClient, db: Path
) -> None:
    match_ids = create(client)
    anna = next(
        p["id"]
        for p in client.get(f"/api/matches/{match_ids[0]}").json()["players"]
        if p["name"] == "Anna Bright"
    )

    response = client.patch(f"/api/players/{anna}", json={"gender": "male"})

    assert response.status_code == 422
    assert "invalid Discipline" in response.json()["detail"]
    assert client.get(f"/api/matches/{match_ids[0]}").json()["discipline"] == "womens_doubles"


def test_the_database_holds_one_match_per_position(db: Path, client: TestClient) -> None:
    first, second, *_ = create(client)
    with duckdb.connect(str(db)) as conn, pytest.raises(duckdb.ConstraintException):
        conn.execute("UPDATE matches SET franchise_position = 1 WHERE id = ?", [UUID(second)])
    with duckdb.connect(str(db)) as conn, pytest.raises(duckdb.ConstraintException):
        conn.execute("UPDATE matches SET franchise_match_id = NULL WHERE id = ?", [UUID(first)])


# --- Roster File --------------------------------------------------------------------------


def test_a_roster_file_can_place_its_match(db: Path) -> None:
    mixed = (("Ben Johns", "right", "male"), ("Anna Bright", "right", "female"))
    rivals = (("Eli Ford", "right", "male"), ("Fay Lin", "right", "female"))
    placed = parse_roster(
        roster_toml(
            tournament=MLP,
            team_a=mixed,
            team_b=rivals,
            franchise_match={**DALLAS_VS_MIAMI, "position": 3},
        )
    )
    assert placed.franchise_match is not None
    assert placed.franchise_match.position is FranchisePosition.THIRD
    with RallyLog.open(db) as log:
        match = set_up_match(log, placed)
        assert log.load_match(match.id).franchise_position is FranchisePosition.THIRD
        again = parse_roster(
            roster_toml(
                tournament=MLP,
                team_a=mixed,
                team_b=rivals,
                franchise_match={**DALLAS_VS_MIAMI, "position": 3},
            )
        )
        with pytest.raises(RosterError, match="Game 3 of that Franchise Match already has a Match"):
            set_up_match(log, again)

    with pytest.raises(RosterError, match="Game 1 is Women's Doubles, but its Players form Mixed"):
        parse_roster(
            roster_toml(
                tournament=MLP,
                team_a=mixed,
                team_b=rivals,
                franchise_match={**DALLAS_VS_MIAMI, "position": 1},
            )
        )
    for bad in ("3", 5):
        with pytest.raises(RosterError, match=r"position must be one of 1 \| 2 \| 3 \| 4"):
            parse_roster(
                roster_toml(
                    tournament=MLP,
                    team_a=mixed,
                    team_b=rivals,
                    franchise_match={**DALLAS_VS_MIAMI, "position": bad},
                )
            )


# --- Migration ----------------------------------------------------------------------------


def test_opening_a_log_from_before_positions_adds_them_as_null(tmp_path: Path) -> None:
    path = tmp_path / "pre_position.duckdb"
    with RallyLog.open(path) as log:
        legacy = set_up_match(
            log, parse_roster(roster_toml(tournament=MLP, franchise_match=DALLAS_VS_MIAMI))
        )
    old_ddl = "\n".join(
        line
        for line in matches_table("matches_old").splitlines()
        if "franchise_position" not in line and "One Match per Position" not in line
    )
    with duckdb.connect(str(path)) as conn:
        columns = ", ".join(
            name
            for (name,) in conn.execute(
                "SELECT column_name FROM duckdb_columns() WHERE table_name = 'matches' "
                "AND column_name <> 'franchise_position' ORDER BY column_index"
            ).fetchall()
        )
        conn.execute(old_ddl)
        conn.execute(f"INSERT INTO matches_old ({columns}) SELECT {columns} FROM matches")
        conn.execute("DROP TABLE matches")
        conn.execute("ALTER TABLE matches_old RENAME TO matches")

    with RallyLog.open(path) as log:
        assert log.load_match(legacy.id) == legacy
        assert log.get_match_summary(legacy.id).franchise_position is None

    fresh = tmp_path / "fresh.duckdb"
    RallyLog.open(fresh).close()
    assert _matches_schema(path) == _matches_schema(fresh)


def _matches_schema(path: Path) -> tuple[list[tuple[Any, ...]], list[tuple[Any, ...]]]:
    with duckdb.connect(str(path)) as conn:
        columns = conn.execute(
            "SELECT column_name, data_type, is_nullable FROM duckdb_columns() "
            "WHERE table_name = 'matches' ORDER BY column_index"
        ).fetchall()
        constraints = sorted(
            conn.execute(
                "SELECT constraint_type, constraint_text FROM duckdb_constraints() "
                "WHERE table_name = 'matches'"
            ).fetchall()
        )
    return columns, constraints


def _stamp_revision_1(path: Path) -> None:
    rev1_fingerprint = hashlib.sha256("\n".join(["1", *STATEMENTS]).encode()).hexdigest()
    with duckdb.connect(str(path)) as conn:
        conn.execute("UPDATE schema_stamp SET schema_fingerprint = ?", [rev1_fingerprint])


def _set_positions(path: Path, updates: list[tuple[MatchId, int]]) -> None:
    with duckdb.connect(str(path)) as conn:
        for match_id, _ in updates:
            conn.execute("UPDATE matches SET franchise_position = NULL WHERE id = ?", [match_id])
        for match_id, position in updates:
            conn.execute(
                "UPDATE matches SET franchise_position = ? WHERE id = ?",
                [position, match_id],
            )


def test_revision_2_migration_swaps_pre_fix_gender_positions_and_is_idempotent(
    tmp_path: Path,
) -> None:
    path = tmp_path / "rev1_full.duckdb"
    RallyLog.open(path).close()
    with TestClient(create_app(path), base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        womens_id, mens_id, mixed3_id, mixed4_id = [MatchId(UUID(mid)) for mid in create(client)]

    _set_positions(path, [(mens_id, 1), (womens_id, 2)])
    _stamp_revision_1(path)

    with RallyLog.open(path) as log:
        assert log.load_match(womens_id).franchise_position is FranchisePosition.FIRST
        assert log.load_match(mens_id).franchise_position is FranchisePosition.SECOND
        assert log.load_match(mixed3_id).franchise_position is FranchisePosition.THIRD
        assert log.load_match(mixed4_id).franchise_position is FranchisePosition.FOURTH

    with duckdb.connect(str(path), read_only=True) as conn:
        assert conn.execute("SELECT schema_fingerprint FROM schema_stamp").fetchall() == [
            (SCHEMA_FINGERPRINT,)
        ]

    with RallyLog.open(path) as log:
        assert log.load_match(womens_id).franchise_position is FranchisePosition.FIRST
        assert log.load_match(mens_id).franchise_position is FranchisePosition.SECOND
    _stamp_revision_1(path)
    with RallyLog.open(path) as log:
        assert log.load_match(womens_id).franchise_position is FranchisePosition.FIRST
        assert log.load_match(mens_id).franchise_position is FranchisePosition.SECOND
        assert log.load_match(mixed3_id).franchise_position is FranchisePosition.THIRD
        assert log.load_match(mixed4_id).franchise_position is FranchisePosition.FOURTH


def test_revision_2_migration_handles_partial_franchise_matches(tmp_path: Path) -> None:
    path = tmp_path / "rev1_partial.duckdb"
    men_a = (("Ben Johns", "right", "male"), ("Dan Kim", "right", "male"))
    men_b = (("Eli Ford", "right", "male"), ("Gus Hart", "right", "male"))
    women_a = (("Anna Bright", "right", "female"), ("Cara Lee", "right", "female"))
    women_b = (("Fay Lin", "right", "female"), ("Hana Ito", "right", "female"))
    with RallyLog.open(path) as log:
        only_mens = set_up_match(
            log,
            parse_roster(
                roster_toml(
                    tournament=MLP,
                    team_a=men_a,
                    team_b=men_b,
                    franchise_match={**DALLAS_VS_MIAMI, "id": str(uuid4()), "position": 2},
                )
            ),
        ).id
        only_womens = set_up_match(
            log,
            parse_roster(
                roster_toml(
                    tournament=MLP,
                    team_a=women_a,
                    team_b=women_b,
                    franchise_match={**DALLAS_VS_MIAMI, "id": str(uuid4()), "position": 1},
                )
            ),
        ).id

    _set_positions(path, [(only_mens, 1), (only_womens, 2)])
    _stamp_revision_1(path)

    with RallyLog.open(path) as log:
        assert log.load_match(only_mens).franchise_position is FranchisePosition.SECOND
        assert log.load_match(only_womens).franchise_position is FranchisePosition.FIRST


def test_revision_2_migration_leaves_new_order_franchise_matches_unchanged(
    tmp_path: Path,
) -> None:
    path = tmp_path / "rev1_new_order.duckdb"
    RallyLog.open(path).close()
    with TestClient(create_app(path), base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        womens_id, mens_id, mixed3_id, mixed4_id = [MatchId(UUID(mid)) for mid in create(client)]

    _stamp_revision_1(path)

    with RallyLog.open(path) as log:
        assert log.load_match(womens_id).franchise_position is FranchisePosition.FIRST
        assert log.load_match(mens_id).franchise_position is FranchisePosition.SECOND
        assert log.load_match(mixed3_id).franchise_position is FranchisePosition.THIRD
        assert log.load_match(mixed4_id).franchise_position is FranchisePosition.FOURTH


def test_revision_2_migration_skips_move_when_target_position_is_occupied(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    path = tmp_path / "rev1_occupied.duckdb"
    men_a = (("Ben Johns", "right", "male"), ("Dan Kim", "right", "male"))
    men_b = (("Eli Ford", "right", "male"), ("Gus Hart", "right", "male"))
    mixed_a = (("Ben Johns", "right", "male"), ("Anna Bright", "right", "female"))
    mixed_b = (("Eli Ford", "right", "male"), ("Fay Lin", "right", "female"))
    blocked_fm = str(uuid4())
    free_fm = str(uuid4())
    with RallyLog.open(path) as log:
        blocked_mens = set_up_match(
            log,
            parse_roster(
                roster_toml(
                    tournament=MLP,
                    team_a=men_a,
                    team_b=men_b,
                    franchise_match={**DALLAS_VS_MIAMI, "id": blocked_fm, "position": 2},
                )
            ),
        ).id
        occupying_mixed = set_up_match(
            log,
            parse_roster(
                roster_toml(
                    tournament=MLP,
                    team_a=mixed_a,
                    team_b=mixed_b,
                    franchise_match={**DALLAS_VS_MIAMI, "id": blocked_fm, "position": 3},
                )
            ),
        ).id
        free_mens = set_up_match(
            log,
            parse_roster(
                roster_toml(
                    tournament=MLP,
                    team_a=men_a,
                    team_b=men_b,
                    franchise_match={**DALLAS_VS_MIAMI, "id": free_fm, "position": 2},
                )
            ),
        ).id

    _set_positions(path, [(blocked_mens, 1), (occupying_mixed, 2), (free_mens, 1)])
    _stamp_revision_1(path)

    with caplog.at_level("WARNING", logger="pb_tokei.rally_log.schema"), RallyLog.open(path) as log:
        assert log.load_match(blocked_mens).franchise_position is FranchisePosition.FIRST
        assert log.load_match(occupying_mixed).franchise_position is FranchisePosition.SECOND
        assert log.load_match(free_mens).franchise_position is FranchisePosition.SECOND
    assert any(
        f"Match {blocked_mens}" in record.message and "already occupied" in record.message
        for record in caplog.records
    )


# --- The Game 4 sweep warning -------------------------------------------------------------

A_TEAM = TeamId(new_id())
B_TEAM = TeamId(new_id())


def roster() -> MatchRoster:
    players = [Player(PlayerId(new_id()), f"P{i}", Handedness.RIGHT, Gender.MALE) for i in range(4)]
    return MatchRoster(
        MatchId(new_id()), A_TEAM, B_TEAM, (players[0], players[1]), (players[2], players[3])
    )


def done(number: int, winner: TeamId | None = None, *entries: Shot) -> Rally:
    rally = Rally(number, status=RallyStatus.DONE, entries=entries)
    return rally if winner is None else replace(rally, winner_id=observed(winner))


def test_a_matchs_winner_is_known_only_when_the_rally_log_settles_it() -> None:
    teams = roster()
    loser = teams.team_b_players[0]
    error = Shot(
        shot_number=observed(1),
        hitter_id=observed(loser.id),
        error=Error(observed(ErrorKind.NET), observed(loser.id)),
    )
    retired = Adjustment(AdjustmentKind.RETIREMENT, B_TEAM, after_rally=1)
    forfeit = Adjustment(AdjustmentKind.FORFEIT, A_TEAM, after_rally=0)

    assert match_winner((), teams) is None
    assert match_winner((Game(1, (done(1, B_TEAM), done(2, A_TEAM))),), teams) == A_TEAM
    # The last Rally's winner falls back to its last Shot's Error.
    assert match_winner((Game(1, (done(1, B_TEAM), done(2, None, error))),), teams) == A_TEAM
    unfinished = Rally(2, status=RallyStatus.IN_PROGRESS, winner_id=observed(A_TEAM))
    assert match_winner((Game(1, (done(1, B_TEAM), unfinished)),), teams) is None
    assert match_winner((Game(1, (done(1, B_TEAM), done(2))),), teams) is None
    assert match_winner((Game(1, (Rally(1),), adjustments=(retired,)),), teams) == A_TEAM
    assert match_winner((Game(1, adjustments=(forfeit,)),), teams) == B_TEAM


def record_winner(db: Path, match_id: str, team_a_wins: bool, *, finished: bool = True) -> None:
    with RallyLog.open(db) as log:
        mid = MatchId(UUID(match_id))
        teams = log.get_match_roster(mid)
        winner = teams.team_a_id if team_a_wins else teams.team_b_id
        status = RallyStatus.DONE if finished else RallyStatus.IN_PROGRESS
        rally = Rally(1, status=status, winner_id=observed(winner))
        log.replace_games(mid, (Game(1, (rally,)),))


def test_game_4_warns_once_one_franchise_has_won_games_1_to_3(client: TestClient, db: Path) -> None:
    game_1, game_2, game_3, game_4 = create(client)

    def warning(match_id: str) -> str | None:
        return client.get(f"/api/matches/{match_id}").json()["swept_by"]

    record_winner(db, game_1, team_a_wins=True)
    record_winner(db, game_2, team_a_wins=True)
    record_winner(db, game_3, team_a_wins=True, finished=False)
    assert warning(game_4) is None  # Game 3 is not settled

    record_winner(db, game_3, team_a_wins=False)
    assert warning(game_4) is None  # 2-1: Game 4 is played

    record_winner(db, game_3, team_a_wins=True)
    assert warning(game_4) == "Dallas Flash"
    assert warning(game_3) is None  # only Game 4 carries the warning

    for match_id in (game_1, game_2, game_3):
        record_winner(db, match_id, team_a_wins=False)
    assert warning(game_4) == "Miami Pickleball Club"


def end_early(db: Path, match_id: str, kind: AdjustmentKind, *, team_a_ends: bool) -> None:
    """Ends a Match by one Team's Retirement or Forfeit after a Done Rally that Team won, so the
    Match goes to the other Team only if the Adjustment counts."""
    with RallyLog.open(db) as log:
        mid = MatchId(UUID(match_id))
        teams = log.get_match_roster(mid)
        ending_team = teams.team_a_id if team_a_ends else teams.team_b_id
        rally = Rally(1, status=RallyStatus.DONE, winner_id=observed(ending_team))
        ending = Adjustment(kind, ending_team, after_rally=1)
        log.replace_games(mid, (Game(1, (rally,), adjustments=(ending,)),))


def test_game_4_warns_when_games_1_to_3_end_by_retirement_or_forfeit(
    client: TestClient, db: Path
) -> None:
    game_1, game_2, game_3, game_4 = create(client)

    def warning() -> str | None:
        return client.get(f"/api/matches/{game_4}").json()["swept_by"]

    # Miami won the last Rally of Games 1 and 2 but retired or forfeited, so Dallas won them.
    end_early(db, game_1, AdjustmentKind.RETIREMENT, team_a_ends=False)
    end_early(db, game_2, AdjustmentKind.FORFEIT, team_a_ends=False)
    record_winner(db, game_3, team_a_wins=True)
    assert warning() == "Dallas Flash"

    end_early(db, game_3, AdjustmentKind.FORFEIT, team_a_ends=True)
    assert warning() is None  # 2-1: Game 4 is played

    end_early(db, game_1, AdjustmentKind.RETIREMENT, team_a_ends=True)
    end_early(db, game_2, AdjustmentKind.RETIREMENT, team_a_ends=True)
    assert warning() == "Miami Pickleball Club"


def test_game_4_does_not_warn_when_one_of_games_1_to_3_is_missing(
    client: TestClient, db: Path
) -> None:
    game_1, game_2, game_3, game_4 = create(client)
    for match_id in (game_1, game_2, game_3):
        record_winner(db, match_id, team_a_wins=True)
    assert client.get(f"/api/matches/{game_4}").json()["swept_by"] == "Dallas Flash"

    # Game 3 stays in the Franchise Match without a Position, so no Match is Game 3.
    response = client.patch(f"/api/matches/{game_3}", json={"franchise_position": None})
    assert response.status_code == 200, response.text
    assert client.get(f"/api/matches/{game_4}").json()["swept_by"] is None

    # Without Game 1 at all.
    assert client.patch(f"/api/matches/{game_3}", json={"franchise_position": 3}).status_code == 200
    assert client.get(f"/api/matches/{game_4}").json()["swept_by"] == "Dallas Flash"
    assert client.delete(f"/api/matches/{game_1}").status_code == 200
    assert client.get(f"/api/matches/{game_4}").json()["swept_by"] is None


def test_positions_carry_their_discipline() -> None:
    assert [p.discipline for p in FranchisePosition] == [
        Discipline.WOMENS_DOUBLES,
        Discipline.MENS_DOUBLES,
        Discipline.MIXED_DOUBLES,
        Discipline.MIXED_DOUBLES,
    ]
    assert FranchisePosition.THIRD.label == "Game 3"


# --- Where each Position is on the video ------------------------------------------------------


def record_source_video(db: Path, match_id: str, url: str) -> None:
    with RallyLog.open(db) as log:
        log.set_match_source_video(
            MatchId(UUID(match_id)), SourceVideo(url, url, Path(f"{url}.mp4"))
        )


def positions(client: TestClient, match_id: str) -> list[dict[str, Any]]:
    return client.get(f"/api/matches/{match_id}").json()["positions"]


def test_a_match_lists_where_every_position_is_on_the_video(client: TestClient, db: Path) -> None:
    game_1, game_2, game_3, game_4 = create(client)
    for match_id in (game_1, game_2, game_3):
        record_source_video(db, match_id, "shared")
    record_source_video(db, game_4, "other")
    with RallyLog.open(db) as log:
        log.replace_games(
            MatchId(UUID(game_1)),
            (
                Game(
                    1,
                    (
                        Rally(1, start_frame=100, end_frame=200),
                        Rally(2),  # Unseen
                        Rally(3, start_frame=300),
                    ),
                    start_frame=0,
                    end_frame=7199,
                ),
            ),
        )
        log.replace_games(MatchId(UUID(game_2)), (Game(1, (Rally(1),)),))

    def entry(match_id: str, position: int, **overrides: Any) -> dict[str, Any]:
        return {
            "match_id": match_id,
            "position": position,
            "same_video": True,
            "games": None,
            "rallies": None,
            **overrides,
        }

    assert positions(client, game_2) == [
        entry(
            game_1,
            1,
            games={"start_frame": 0, "end_frame": 7199},
            # An open-ended Rally counts by its start, and an Unseen Rally doesn't count.
            rallies={"start_frame": 100, "end_frame": 300},
        ),
        entry(game_2, 2),
        entry(game_3, 3),
        entry(game_4, 4, same_video=False),
    ]
    assert [p["same_video"] for p in positions(client, game_4)] == [False, False, False, True]


def test_a_positions_frames_cover_all_its_games_and_only_framed_rallies(
    client: TestClient, db: Path
) -> None:
    game_1, game_2, _, _ = create(client)
    elsewhere = legacy_mixed_match(db)  # in another Franchise Match
    placed = client.patch(f"/api/matches/{elsewhere}", json={"franchise_position": 3})
    assert placed.status_code == 200, placed.text
    with RallyLog.open(db) as log:
        log.replace_games(
            MatchId(UUID(game_1)),
            (
                Game(1, start_frame=0, end_frame=100),
                Game(2, start_frame=200, end_frame=900),
            ),
        )
        log.replace_games(MatchId(UUID(game_2)), (Game(1, (Rally(1), Rally(2))),))
        log.replace_games(elsewhere, (Game(1, start_frame=5, end_frame=9999),))
        found = log.get_match_setup(MatchId(UUID(game_1))).franchise_match
        assert found is not None
        first, second, *rest = log.franchise_match_frames(found.id)
        assert elsewhere not in {frames.match_id for frames in rest}

    assert (first.games_start, first.games_end) == (0, 900)
    assert (first.rallies_start, first.rallies_end) == (None, None)
    assert (second.rallies_start, second.rallies_end) == (None, None)  # all Unseen
    assert [str(f.match_id) for f in (first, second)] == [game_1, game_2]
    assert len(rest) == 2


def test_a_match_outside_a_franchise_match_lists_no_positions(client: TestClient) -> None:
    game_1, *_ = create(client)
    response = client.patch(f"/api/matches/{game_1}", json={"franchise_match": None})
    assert response.status_code == 200, response.text
    assert positions(client, game_1) == []


def test_matches_without_a_source_video_share_none(client: TestClient) -> None:
    game_1, *_ = create(client)
    assert not any(p["same_video"] for p in positions(client, game_1))


def test_a_match_without_a_position_lists_no_positions(client: TestClient) -> None:
    game_1, _, game_3, _ = create(client)
    response = client.patch(f"/api/matches/{game_3}", json={"franchise_position": None})
    assert response.status_code == 200, response.text
    assert positions(client, game_3) == []
    assert [p["position"] for p in positions(client, game_1)] == [1, 2, 4]
