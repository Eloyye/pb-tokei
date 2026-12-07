import sqlite3
from contextlib import closing
from pathlib import Path

import duckdb
import pytest

from pb_tokei.cli import main


def _checkout(tmp_path: Path, monkeypatch) -> Path:
    (tmp_path / "pyproject.toml").touch()
    (tmp_path / "src" / "pb_tokei").mkdir(parents=True)
    monkeypatch.chdir(tmp_path)
    return tmp_path / "databases"


def test_move_databases(tmp_path, monkeypatch, capsys):
    folder = _checkout(tmp_path, monkeypatch)
    with duckdb.connect("existing.duckdb") as log:
        log.execute("CREATE TABLE records AS SELECT 42 AS id")
    with closing(sqlite3.connect("labels.db", autocommit=True)) as labels:
        labels.execute("CREATE TABLE labels AS SELECT 'present' AS state")
    Path("existing.duckdb.wal").touch()
    Path("labels.db-shm").touch()
    Path("unrelated.db").write_text("unrelated")

    assert main(["dev", "move-databases"]) == 0
    assert sorted(path.name for path in folder.iterdir()) == [
        "existing.duckdb",
        "existing.duckdb.wal",
        "labels.db",
        "labels.db-shm",
    ]
    assert not Path("existing.duckdb").exists()
    assert not Path("labels.db").exists()
    assert Path("unrelated.db").read_text() == "unrelated"
    (folder / "existing.duckdb.wal").unlink()
    (folder / "labels.db-shm").unlink()
    with duckdb.connect(str(folder / "existing.duckdb"), read_only=True) as log:
        assert log.execute("SELECT id FROM records").fetchone() == (42,)
    with closing(sqlite3.connect(folder / "labels.db")) as labels:
        assert labels.execute("SELECT state FROM labels").fetchone() == ("present",)
    assert main(["dev", "move-databases"]) == 0
    assert capsys.readouterr().out.endswith("No databases in the project root to move.\n")


def test_move_databases_stops_before_moving_any_file_on_conflict(tmp_path, monkeypatch, capsys):
    folder = _checkout(tmp_path, monkeypatch)
    folder.mkdir()
    Path("a.duckdb").touch()
    Path("b.sqlite").touch()
    destination = folder / "b.sqlite-wal"
    destination.write_bytes(b"existing WAL")

    assert main(["dev", "move-databases"]) == 1
    assert f"Already exists: {destination}" in capsys.readouterr().err
    assert Path("a.duckdb").exists()
    assert Path("b.sqlite").exists()
    assert destination.read_bytes() == b"existing WAL"
    assert not (folder / "a.duckdb").exists()


def test_move_databases_preserves_destination_created_during_move(tmp_path, monkeypatch):
    folder = _checkout(tmp_path, monkeypatch)
    first = Path("a.duckdb")
    first.write_bytes(b"first")
    second = Path("b.sqlite")
    second.write_bytes(b"second")
    destination = folder / second.name
    hardlink_to = Path.hardlink_to

    def race(target: Path, source: Path) -> None:
        if target == destination:
            target.write_bytes(b"new destination")
        hardlink_to(target, source)

    monkeypatch.setattr(Path, "hardlink_to", race)
    assert main(["dev", "move-databases"]) == 1
    assert first.read_bytes() == b"first"
    assert second.read_bytes() == b"second"
    assert destination.read_bytes() == b"new destination"
    assert not (folder / first.name).exists()


@pytest.mark.parametrize("restore_fails", [False, True])
def test_move_databases_restores_originals_after_partial_unlink(
    tmp_path, monkeypatch, capsys, restore_fails
):
    folder = _checkout(tmp_path, monkeypatch)
    sources = {
        tmp_path / "a.sqlite": b"labels",
        tmp_path / "a.sqlite-wal": b"label journal",
        tmp_path / "b.duckdb": b"matches",
    }
    for path, data in sources.items():
        path.write_bytes(data)
    unlink = Path.unlink
    hardlink_to = Path.hardlink_to

    def fail_to_remove(target: Path, *, missing_ok: bool = False) -> None:
        if target == tmp_path / "b.duckdb":
            raise PermissionError("cannot remove original DuckDB")
        unlink(target, missing_ok=missing_ok)

    def fail_to_restore(target: Path, source: Path) -> None:
        if restore_fails and target == tmp_path / "a.sqlite":
            raise PermissionError("cannot restore original SQLite")
        hardlink_to(target, source)

    monkeypatch.setattr(Path, "unlink", fail_to_remove)
    monkeypatch.setattr(Path, "hardlink_to", fail_to_restore)
    assert main(["dev", "move-databases"]) == 1
    err = capsys.readouterr().err
    assert "error: cannot remove original DuckDB" in err
    if restore_fails:
        assert "cannot restore original SQLite" in err
        assert f"The complete set of files was retained in {folder}" in err
        assert {path.name: path.read_bytes() for path in folder.iterdir()} == {
            path.name: data for path, data in sources.items()
        }
        assert (tmp_path / "a.sqlite-wal").read_bytes() == b"label journal"
    else:
        assert {path: path.read_bytes() for path in sources} == sources
        assert list(folder.iterdir()) == []
