"""Shared pytest fixtures and hooks."""

from __future__ import annotations

import shutil
from pathlib import Path

import pytest

from pb_tokei.state import STATE_DIR_ENV

pytest_plugins = ["pytester"]


def pytest_addoption(parser: pytest.Parser) -> None:
    parser.addoption(
        "--shard",
        metavar="K/N",
        help="Run only every Nth collected test, starting at the Kth (CI splits the suite so).",
    )


def pytest_collection_modifyitems(config: pytest.Config, items: list[pytest.Item]) -> None:
    if not (shutil.which("ffmpeg") and shutil.which("ffprobe")):
        skip = pytest.mark.skip(reason="ffmpeg and ffprobe are required")
        for item in items:
            if item.get_closest_marker("ffmpeg"):
                item.add_marker(skip)

    shard = config.getoption("--shard")
    if shard is None:
        return
    k, _, n = shard.partition("/")
    if not (k.isdigit() and n.isdigit() and 1 <= int(k) <= int(n)):
        raise pytest.UsageError(f"--shard expects K/N with 1 <= K <= N, got {shard!r}")
    index, count = int(k) - 1, int(n)
    config.hook.pytest_deselected(items=[t for i, t in enumerate(items) if i % count != index])
    items[:] = items[index::count]


@pytest.fixture(autouse=True)
def isolate_state_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Keep tests from reading or modifying the host user's per-user pb-tokei state."""
    state = tmp_path / ".pb-tokei-state"
    monkeypatch.setenv(STATE_DIR_ENV, str(state))
    return state
