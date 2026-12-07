"""Project-local database paths through the CLI, annotation app, and stores."""

import errno
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from test_annotate import LOCAL, add_match, footage, set_video

from pb_tokei import main
from pb_tokei.annotate.app import create_app
from pb_tokei.ball_labels import BallLabelStore, LabelClip, default_ball_labels_path
from pb_tokei.ball_tracking import default_ball_cache_dir
from pb_tokei.camera_motion import default_cache_dir
from pb_tokei.player_tracking import default_player_cache_dir
from pb_tokei.rally_log import RallyLog, resolve_video_path, stored_video_path
from pb_tokei.state import resolve_rally_log, write_last_rally_log


@pytest.fixture
def checkout(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = tmp_path / "checkout"
    root.mkdir()
    monkeypatch.chdir(root)
    return root


def mark_project(root: Path) -> None:
    (root / "pyproject.toml").touch()
    (root / "src" / "pb_tokei").mkdir(parents=True)


def test_cli_creates_and_finds_the_project_default(
    checkout: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    mark_project(checkout)
    assert main(["demo-match", "--db", "rally_log.duckdb"]) == 0
    match_id = capsys.readouterr().out.strip()
    assert (checkout / "databases" / "rally_log.duckdb").is_file()
    assert not (checkout / "rally_log.duckdb").exists()

    assert main(["match", "list"]) == 0
    output = capsys.readouterr()
    assert match_id in output.out
    assert str(checkout / "databases" / "rally_log.duckdb") in output.err


def test_managed_default_precedes_legacy_default_but_remembered_log_wins(checkout: Path) -> None:
    mark_project(checkout)
    legacy = checkout / "rally_log.duckdb"
    legacy.touch()
    assert resolve_rally_log(None) == legacy

    managed = checkout / "databases" / legacy.name
    managed.parent.mkdir()
    managed.touch()
    assert resolve_rally_log(None) == managed

    remembered = managed.with_name("remembered.duckdb")
    remembered.touch()
    assert write_last_rally_log(remembered)
    assert resolve_rally_log(None) == remembered


def test_managed_log_uses_its_original_workspace_for_footage_and_caches(checkout: Path) -> None:
    mark_project(checkout)
    workspace = checkout / "league"
    db = checkout / "databases" / "league" / "season.duckdb"
    relative = Path("footage/match.mp4")
    assert stored_video_path(workspace / relative, db) == relative
    assert resolve_video_path(relative, db) == workspace / relative
    cache = workspace / ".pb-tokei-cache"
    assert default_cache_dir(db) == cache / "camera_motion"
    assert default_ball_cache_dir(db) == cache / "ball_tracking"
    assert default_player_cache_dir(db) == cache / "player_tracking"


def test_moved_duckdb_and_sqlite_are_readable_with_their_original_data(checkout: Path) -> None:
    old_db = checkout / "season.duckdb"
    old_labels = checkout / "ball_labels.sqlite"
    match = add_match(old_db, tournament="Legacy Season")
    footage(checkout, converted=True)
    set_video(old_db, match, Path("footage/abc123.webm"))
    with BallLabelStore.open(old_labels) as store:
        store.add_clip("a" * 64, LabelClip(10, 13))
    assert write_last_rally_log(old_db)

    mark_project(checkout)
    managed = checkout / "databases"
    managed.mkdir()
    new_db = old_db.rename(managed / old_db.name)

    assert default_ball_labels_path(new_db) == old_labels
    new_labels = old_labels.rename(managed / old_labels.name)
    with TestClient(create_app(old_db), base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        assert client.get("/api/rally-log").json() == {
            "path": str(new_db),
            "recent": [{"path": str(new_db), "exists": True}],
        }
        found = client.get("/api/matches").json()
        assert [row["tournament"] for row in found] == ["Legacy Season"]
        assert found[0]["video_status"] == "ready"

        already_exists = client.post("/api/rally-log", json={"path": str(old_db), "create": True})
        assert already_exists.status_code == 409
        assert client.get("/api/matches").json()[0]["id"] == str(match)

    assert default_ball_labels_path(new_db) == new_labels
    with BallLabelStore.open(old_labels) as store:
        assert store.clips("a" * 64)[0].clip == LabelClip(10, 13)
    assert not old_db.exists()
    assert not old_labels.exists()


@pytest.mark.parametrize("supports_hardlinks", [True, False])
def test_picker_and_ball_label_writes_go_under_databases(
    checkout: Path, monkeypatch: pytest.MonkeyPatch, supports_hardlinks: bool
) -> None:
    mark_project(checkout)
    if not supports_hardlinks:

        def unsupported(_target: Path, _source: Path) -> None:
            raise OSError(errno.EOPNOTSUPP, "Filesystem does not support hard links")

        monkeypatch.setattr(Path, "hardlink_to", unsupported)

    with TestClient(create_app(None), base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        created = client.post("/api/rally-log", json={"path": "leagues/season", "create": True})
        assert created.status_code == 200, created.text
        db = checkout / "databases" / "leagues" / "season.duckdb"
        assert created.json()["path"] == str(db)
        assert RallyLog.is_rally_log(db)
        assert not (checkout / "leagues").exists()

    original_label_path = checkout / "ball_labels.sqlite"
    with BallLabelStore.open(original_label_path) as store:
        store.set_test_video("a" * 64, True)
    assert not original_label_path.exists()
    with BallLabelStore.open(checkout / "databases" / "ball_labels.sqlite") as store:
        assert store.test_video() == "a" * 64


def test_cli_refuses_a_symlinked_database_directory_outside_the_project(
    checkout: Path, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    mark_project(checkout)
    external = tmp_path / "external"
    external.mkdir()
    (checkout / "databases").symlink_to(external)

    assert main(["demo-match", "--db", "season.duckdb"]) == 1
    assert "Database path must be inside" in capsys.readouterr().err
    assert list(external.iterdir()) == []


@pytest.mark.parametrize("name", ["demo.duckdb", "ball_training.duckdb"])
def test_old_cli_name_finds_a_moved_log_when_the_old_symlink_is_broken(
    checkout: Path, tmp_path: Path, capsys: pytest.CaptureFixture[str], name: str
) -> None:
    mark_project(checkout)
    external = tmp_path / name
    old_path = checkout / name
    old_path.symlink_to(external)

    assert main(["demo-match", "--db", name]) == 0
    match_id = capsys.readouterr().out.strip()
    assert main(["match", "list", "--db", name]) == 0
    output = capsys.readouterr()
    assert match_id in output.out
    assert str(checkout / "databases" / name) in output.err
    assert not external.exists()
