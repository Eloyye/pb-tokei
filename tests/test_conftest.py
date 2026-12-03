"""The `--shard` option and the `ffmpeg` marker that `tests/conftest.py` adds to pytest."""

from __future__ import annotations

from pathlib import Path

import pytest

CONFTEST = (Path(__file__).parent / "conftest.py").read_text()
TEST_COUNT = 7


@pytest.fixture
def suite(pytester: pytest.Pytester) -> pytest.Pytester:
    """A suite of seven tests that run under this repo's conftest."""
    pytester.makeconftest(CONFTEST)
    pytester.makeini("[pytest]\nmarkers =\n    ffmpeg: runs the real ffmpeg\n")
    pytester.makepyfile("\n".join(f"def test_{i}(): pass" for i in range(TEST_COUNT)))
    return pytester


def _collected(pytester: pytest.Pytester, *args: str) -> list[str]:
    result = pytester.runpytest("--collect-only", "-q", *args)
    assert result.ret == pytest.ExitCode.OK
    return [line for line in result.outlines if "::" in line]


def test_shards_split_the_suite_into_disjoint_parts_that_cover_it(
    suite: pytest.Pytester,
) -> None:
    everything = _collected(suite)
    shards = [_collected(suite, "--shard", f"{k}/3") for k in (1, 2, 3)]

    assert len(everything) == TEST_COUNT
    assert sorted(test for shard in shards for test in shard) == sorted(everything)
    assert all(shards)


@pytest.mark.parametrize("value", ["0/3", "4/3", "a/b", "3", "1/0"])
def test_a_bad_shard_is_a_usage_error(suite: pytest.Pytester, value: str) -> None:
    assert suite.runpytest("--shard", value).ret == pytest.ExitCode.USAGE_ERROR


def test_ffmpeg_tests_skip_when_ffmpeg_is_missing(
    pytester: pytest.Pytester, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    pytester.makeconftest(CONFTEST)
    pytester.makeini("[pytest]\nmarkers =\n    ffmpeg: runs the real ffmpeg\n")
    pytester.makepyfile(
        "import pytest\n"
        "@pytest.mark.ffmpeg\n"
        "def test_needs_ffmpeg(): pass\n"
        "def test_plain(): pass\n"
    )
    empty = tmp_path / "empty-path"
    empty.mkdir()
    monkeypatch.setenv("PATH", str(empty))

    pytester.runpytest().assert_outcomes(passed=1, skipped=1)
