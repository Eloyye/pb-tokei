import errno
import subprocess
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import pytest

from pb_tokei import desktop, main


@pytest.fixture
def desktop_checkout(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    desktop_dir = tmp_path / "desktop"
    desktop_dir.mkdir()
    (desktop_dir / "package.json").write_text('{"name": "pb-tokei"}\n')
    (desktop_dir / "node_modules").mkdir()
    monkeypatch.setattr(desktop, "DESKTOP_DIR", desktop_dir)
    return desktop_dir


def test_desktop_launches_without_db(
    desktop_checkout: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    calls: list[list[str]] = []

    def run(args: Sequence[str]) -> subprocess.CompletedProcess[str]:
        calls.append(list(args))
        return subprocess.CompletedProcess(args, 0, stdout="", stderr="")

    assert main(["desktop"], run=run) == 0
    assert calls == [["bun", "run", "start"]]
    assert capsys.readouterr().err == ""


def test_desktop_resolves_relative_db_path(
    desktop_checkout: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    calls: list[list[str]] = []

    def run(args: Sequence[str]) -> subprocess.CompletedProcess[str]:
        calls.append(list(args))
        return subprocess.CompletedProcess(args, 0, stdout="", stderr="")

    assert main(["desktop", "--db", "matches/rally_log.duckdb"], run=run) == 0
    expected = str((tmp_path / "matches" / "rally_log.duckdb").resolve())
    assert calls == [["bun", "run", "start", "--", "--", "--db", expected]]


def test_desktop_expands_tilde_db_path(
    desktop_checkout: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    calls: list[list[str]] = []

    def run(args: Sequence[str]) -> subprocess.CompletedProcess[str]:
        calls.append(list(args))
        return subprocess.CompletedProcess(args, 0, stdout="", stderr="")

    assert main(["desktop", "--db", "~/logs/rally_log.duckdb"], run=run) == 0
    expected = str((tmp_path / "logs" / "rally_log.duckdb").resolve())
    assert calls == [["bun", "run", "start", "--", "--", "--db", expected]]


def test_desktop_passes_the_moved_rally_log_path_to_electron(
    desktop_checkout: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    (tmp_path / "pyproject.toml").touch()
    (tmp_path / "src" / "pb_tokei").mkdir(parents=True)
    managed = tmp_path / "databases"
    managed.mkdir()
    db = managed / "season.duckdb"
    db.touch()
    calls: list[list[str]] = []

    def run(args: Sequence[str]) -> subprocess.CompletedProcess[str]:
        calls.append(list(args))
        return subprocess.CompletedProcess(args, 0, stdout="", stderr="")

    assert main(["desktop", "--db", "season.duckdb"], run=run) == 0
    assert calls == [["bun", "run", "start", "--", "--", "--db", str(db.resolve())]]


def test_desktop_propagates_nonzero_exit_code(desktop_checkout: Path) -> None:
    def run(args: Sequence[str]) -> subprocess.CompletedProcess[str]:
        return subprocess.CompletedProcess(args, 42, stdout="", stderr="")

    assert main(["desktop"], run=run) == 42


@pytest.mark.parametrize("create_dir", [False, True])
def test_desktop_fails_without_source_checkout(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    create_dir: bool,
) -> None:
    missing_dir = tmp_path / "missing-desktop"
    if create_dir:
        missing_dir.mkdir()
    monkeypatch.setattr(desktop, "DESKTOP_DIR", missing_dir)

    def run(_args: Sequence[str]) -> subprocess.CompletedProcess[str]:
        pytest.fail("Bun ran without a desktop source checkout")

    assert main(["desktop"], run=run) == 1
    assert (
        capsys.readouterr().err
        == f"error: desktop app requires a source checkout with {missing_dir}\n"
    )


def test_desktop_fails_when_node_modules_is_missing(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    desktop_dir = tmp_path / "desktop"
    desktop_dir.mkdir()
    (desktop_dir / "package.json").write_text('{"name": "pb-tokei"}\n')
    monkeypatch.setattr(desktop, "DESKTOP_DIR", desktop_dir)

    def fail_subprocess(*_args: Any, **_kwargs: Any) -> subprocess.CompletedProcess[bytes]:
        pytest.fail("subprocess.run should not execute when node_modules is missing")

    monkeypatch.setattr(subprocess, "run", fail_subprocess)

    assert main(["desktop"]) == 1
    assert (
        capsys.readouterr().err
        == "error: desktop dependencies are not installed. Run `uv run pb-tokei dev update`.\n"
    )


def test_desktop_reports_missing_bun(
    desktop_checkout: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    def run(_args: Sequence[str]) -> subprocess.CompletedProcess[str]:
        raise FileNotFoundError(errno.ENOENT, "No such file or directory", "bun")

    assert main(["desktop"], run=run) == 1
    err = capsys.readouterr().err
    assert "bun" in err.lower()
    assert "install bun" in err.lower()


def test_desktop_reports_other_os_error(
    desktop_checkout: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    def run(_args: Sequence[str]) -> subprocess.CompletedProcess[str]:
        raise PermissionError(errno.EACCES, "Permission denied", "bun")

    assert main(["desktop"], run=run) == 1
    assert "Permission denied" in capsys.readouterr().err


def test_desktop_runs_subprocess_in_desktop_dir_with_devnull_stdin(
    desktop_checkout: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    recorded: list[tuple[list[str], dict[str, Any]]] = []

    def fake_run(cmd: Sequence[str], **kwargs: Any) -> subprocess.CompletedProcess[bytes]:
        recorded.append((list(cmd), kwargs))
        return subprocess.CompletedProcess(list(cmd), 0)

    monkeypatch.setattr(subprocess, "run", fake_run)
    db_file = tmp_path / "rally_log.duckdb"

    assert main(["desktop", "--db", str(db_file)]) == 0
    assert len(recorded) == 1
    cmd, kwargs = recorded[0]
    assert cmd == ["bun", "run", "start", "--", "--", "--db", str(db_file.resolve())]
    assert kwargs["cwd"] == desktop_checkout
    assert kwargs["stdin"] == subprocess.DEVNULL
    assert kwargs["check"] is False


def test_desktop_returns_130_on_keyboard_interrupt(tmp_path: Path) -> None:
    custom_dir = tmp_path / "custom-desktop"
    custom_dir.mkdir()
    (custom_dir / "package.json").write_text('{"name": "pb-tokei"}\n')

    def run(_args: Sequence[str]) -> subprocess.CompletedProcess[str]:
        raise KeyboardInterrupt

    assert desktop.launch_desktop(None, desktop_dir=custom_dir, run=run) == 130
