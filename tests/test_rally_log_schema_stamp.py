"""The schema stamp lets `RallyLog.open` skip creating and migrating a current file (ADR 0021)."""

import threading
import time
from pathlib import Path

import duckdb
import pytest

from pb_tokei.rally_log import RallyLog, Tour, Tournament, TournamentId, new_id, schema
from pb_tokei.rally_log.schema import SCHEMA_FINGERPRINT


@pytest.fixture
def migrations(monkeypatch: pytest.MonkeyPatch) -> list[None]:
    """Records each run of `migrate`, which only the full schema path calls."""
    runs: list[None] = []
    real = schema.migrate

    def counted(db: duckdb.DuckDBPyConnection) -> None:
        runs.append(None)
        real(db)

    monkeypatch.setattr(schema, "migrate", counted)
    return runs


def stamp(path: Path) -> list[tuple[str, str]]:
    with duckdb.connect(str(path), read_only=True) as db:
        return db.execute(
            "SELECT schema_fingerprint, catalog_fingerprint FROM schema_stamp"
        ).fetchall()


def legacy_log(path: Path) -> TournamentId:
    """A Rally Log from before Rulebooks and before stamps, holding one Tournament."""
    tournament_id = TournamentId(new_id())
    with duckdb.connect(str(path)) as db:
        db.execute("CREATE TABLE tournaments (id UUID PRIMARY KEY, name VARCHAR, tour VARCHAR)")
        db.execute("INSERT INTO tournaments VALUES (?, 'Old Open', 'ppa')", [tournament_id])
    return tournament_id


def test_an_old_file_migrates_and_is_stamped(tmp_path: Path, migrations: list[None]) -> None:
    path = tmp_path / "legacy.duckdb"
    tournament_id = legacy_log(path)

    with RallyLog.open(path) as log:
        assert log.get_tournament(tournament_id) == Tournament(
            tournament_id, "Old Open", Tour.PPA, "ppa-2026"
        )

    with RallyLog.open(path):
        pass

    assert len(migrations) == 1
    ((fingerprint, _),) = stamp(path)
    assert fingerprint == SCHEMA_FINGERPRINT


def test_a_current_file_skips_the_schema_work(
    tmp_path: Path, migrations: list[None], monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "current.duckdb"
    tournament = Tournament(TournamentId(new_id()), "New Open", Tour.MLP, "mlp-2026")
    with RallyLog.open(path) as log:
        log.save_tournament(tournament)
    before = stamp(path)
    # Writing rows changes no table's DDL, so the stamp still holds.
    monkeypatch.setattr(schema, "STATEMENTS", [])

    for _ in range(3):
        with RallyLog.open(path) as log:
            assert log.list_tournaments() == [tournament]

    assert len(migrations) == 1
    assert stamp(path) == before


def legacy_tournaments_with_a_current_stamp(path: Path) -> None:
    """A stamped Rally Log taken back to before Rulebooks, then stamped as current again, so
    only a change to the stamp itself can make the next open migrate."""
    with RallyLog.open(path):
        pass
    with duckdb.connect(str(path)) as db:
        db.execute("DROP TABLE tournaments")
        db.execute("CREATE TABLE tournaments (id UUID PRIMARY KEY, name VARCHAR, tour VARCHAR)")
        db.execute("INSERT INTO tournaments VALUES (?, 'Old Open', 'app')", [new_id()])
        db.execute(
            f"UPDATE schema_stamp SET catalog_fingerprint = {schema._CATALOG_FINGERPRINT_SQL}"
        )


def test_a_stamp_matching_the_catalog_is_trusted(tmp_path: Path, migrations: list[None]) -> None:
    path = tmp_path / "trusted.duckdb"
    legacy_tournaments_with_a_current_stamp(path)

    with RallyLog.open(path):
        pass

    assert len(migrations) == 1


@pytest.mark.parametrize(
    "tamper",
    [
        pytest.param("DROP TABLE schema_stamp", id="missing stamp table"),
        pytest.param("DELETE FROM schema_stamp", id="empty stamp"),
        pytest.param(
            "UPDATE schema_stamp SET schema_fingerprint = 'older-pb-tokei'", id="older pb-tokei"
        ),
        pytest.param(
            "INSERT INTO schema_stamp SELECT * FROM schema_stamp", id="duplicated stamp row"
        ),
    ],
)
def test_a_missing_or_stale_stamp_still_migrates(
    tmp_path: Path, migrations: list[None], tamper: str
) -> None:
    path = tmp_path / "stale.duckdb"
    legacy_tournaments_with_a_current_stamp(path)
    with duckdb.connect(str(path)) as db:
        db.execute(tamper)

    with RallyLog.open(path) as log:
        assert [t.rulebook for t in log.list_tournaments()] == ["app-2025"]

    assert len(migrations) == 2
    ((fingerprint, _),) = stamp(path)
    assert fingerprint == SCHEMA_FINGERPRINT
    with RallyLog.open(path):
        pass
    assert len(migrations) == 2


def test_tables_changed_after_stamping_are_brought_back(
    tmp_path: Path, migrations: list[None]
) -> None:
    path = tmp_path / "edited.duckdb"
    with RallyLog.open(path):
        pass
    with duckdb.connect(str(path)) as db:
        db.execute("ALTER TABLE matches DROP COLUMN reviewed")
        db.execute("ALTER TABLE rallies DROP COLUMN cleared_start_fields")

    with RallyLog.open(path):
        pass
    # Migrations that ALTER a table in place leave DDL that reads back the same after reopening,
    # so the next open is current.
    with RallyLog.open(path):
        pass

    assert len(migrations) == 2
    with duckdb.connect(str(path), read_only=True) as db:
        columns = db.execute(
            "SELECT table_name, column_name FROM duckdb_columns() "
            "WHERE (table_name, column_name) IN "
            "(('matches', 'reviewed'), ('rallies', 'cleared_start_fields'))"
        ).fetchall()
    assert sorted(columns) == [("matches", "reviewed"), ("rallies", "cleared_start_fields")]


def test_a_file_stamped_by_a_newer_pb_tokei_runs_the_full_schema_path(
    tmp_path: Path, migrations: list[None]
) -> None:
    path = tmp_path / "newer.duckdb"
    with RallyLog.open(path):
        pass
    with duckdb.connect(str(path)) as db:
        # A newer pb-tokei adds a table this one doesn't know and stamps its own fingerprint.
        db.execute("CREATE TABLE from_the_future (x INTEGER)")
        db.execute("UPDATE schema_stamp SET schema_fingerprint = 'newer-pb-tokei'")

    with RallyLog.open(path) as log:
        assert log.list_tournaments() == []

    assert len(migrations) == 2
    ((fingerprint, _),) = stamp(path)
    assert fingerprint == SCHEMA_FINGERPRINT
    with duckdb.connect(str(path), read_only=True) as db:
        # The full path leaves tables it doesn't know alone (ADR 0021).
        assert db.execute(
            "SELECT 1 FROM duckdb_tables() WHERE table_name = 'from_the_future'"
        ).fetchone()
    with RallyLog.open(path):
        pass
    assert len(migrations) == 2


def test_concurrent_opens_of_an_old_file_migrate_it_once(
    tmp_path: Path, migrations: list[None], monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "legacy.duckdb"
    tournament_id = legacy_log(path)
    counted = schema.migrate

    def slow_migrate(db: duckdb.DuckDBPyConnection) -> None:
        # Long enough that every other thread has found the stamp stale and is waiting to
        # migrate, so this test fails without the lock or the re-check after taking it.
        time.sleep(0.3)
        counted(db)

    monkeypatch.setattr(schema, "migrate", slow_migrate)
    start = threading.Barrier(4)
    errors: list[BaseException] = []

    def open_log() -> None:
        start.wait()
        try:
            with RallyLog.open(path) as log:
                assert log.get_tournament(tournament_id).rulebook == "ppa-2026"
        except BaseException as exc:
            errors.append(exc)

    threads = [threading.Thread(target=open_log) for _ in range(4)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)
        assert not thread.is_alive()

    assert errors == []
    assert len(migrations) == 1


def test_a_failed_migration_leaves_the_file_to_migrate_on_the_next_open(
    tmp_path: Path, migrations: list[None], monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "legacy.duckdb"
    tournament_id = legacy_log(path)
    counted = schema.migrate

    def failing_migrate(db: duckdb.DuckDBPyConnection) -> None:
        raise RuntimeError("migration failed")

    connections: list[duckdb.DuckDBPyConnection] = []
    real_connect = duckdb.connect

    def recorded_connect(database: str) -> duckdb.DuckDBPyConnection:
        connections.append(real_connect(database))
        return connections[-1]

    monkeypatch.setattr(schema, "migrate", failing_migrate)
    monkeypatch.setattr(duckdb, "connect", recorded_connect)
    with pytest.raises(RuntimeError, match="migration failed"):
        RallyLog.open(path)
    monkeypatch.setattr(duckdb, "connect", real_connect)

    # The failed open closed its connection and wrote no stamp.
    ((connection,),) = [connections]
    with pytest.raises(duckdb.ConnectionException):
        connection.execute("SELECT 1")
    assert stamp(path) == []
    monkeypatch.setattr(schema, "migrate", counted)
    with RallyLog.open(path) as log:
        assert log.get_tournament(tournament_id).rulebook == "ppa-2026"
    assert len(migrations) == 1
    ((fingerprint, _),) = stamp(path)
    assert fingerprint == SCHEMA_FINGERPRINT


def test_a_failed_stamp_write_rolls_back_and_keeps_the_old_stamp(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "current.duckdb"
    with RallyLog.open(path):
        pass
    before = stamp(path)
    # A NULL fingerprint makes the stamp look stale and makes its INSERT fail after the DELETE.
    monkeypatch.setattr(schema, "SCHEMA_FINGERPRINT", None)

    with duckdb.connect(str(path)) as db:
        with pytest.raises(duckdb.ConstraintException):
            RallyLog(db)
        # The stamp's transaction was rolled back, so the connection is still usable.
        assert db.execute("SELECT * FROM schema_stamp").fetchall() == before
