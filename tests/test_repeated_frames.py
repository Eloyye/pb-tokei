from __future__ import annotations

import subprocess
from collections.abc import Callable
from pathlib import Path

import numpy as np
import pytest

from pb_tokei import repeated_frames
from pb_tokei.rally_log import CameraView, PlaySegment
from pb_tokei.repeated_frames import RepeatedFramesCache, find_repeated_frames, repeats_in

TOTAL = 180
SHA = "a" * 64


def _every_picture(frame: int) -> int:
    return frame


def _from_50_fps(frame: int) -> int:
    return frame * 50 // 60


def _from_25_fps(frame: int) -> int:
    return frame * 25 // 60


def _repeats(picture_at: Callable[[int], int], start: int, end: int) -> frozenset[int]:
    return frozenset(f for f in range(start + 1, end + 1) if picture_at(f) == picture_at(f - 1))


@pytest.mark.parametrize("picture_at", [_from_50_fps, _from_25_fps])
def test_padded_footage_repeats_frames(picture_at: Callable[[int], int]) -> None:
    changes = [0.0001 if picture_at(f) == picture_at(f - 1) else 0.02 for f in range(1, TOTAL)]

    assert {i + 1 for i in repeats_in(changes)} == _repeats(picture_at, 0, TOTAL - 1)


def test_stray_repeats_slow_pictures_and_still_scenes_are_left_alone() -> None:
    moving = [0.02] * TOTAL
    assert repeats_in([0.0 if i == 90 else c for i, c in enumerate(moving)]) == []
    assert repeats_in([0.006 if i % 6 == 0 else c for i, c in enumerate(moving)]) == []
    assert repeats_in([0.0] * TOTAL) == []
    assert repeats_in([]) == []


def _encode(path: Path, picture_at: Callable[[int], int]) -> Path:
    """A bright square that moves with each new picture, encoded as 60 fps footage."""
    images = []
    for frame in range(TOTAL):
        image = np.zeros((270, 480, 3), dtype=np.uint8)
        x = 10 + 2 * picture_at(frame)
        image[100:140, x : x + 40] = 255
        images.append(image.tobytes())
    subprocess.run(
        [
            *("ffmpeg", "-nostdin", "-y", "-loglevel", "error"),
            *("-f", "rawvideo", "-pix_fmt", "bgr24", "-s", "480x270", "-r", "60", "-i", "pipe:0"),
            *("-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "30", str(path)),
        ],
        input=b"".join(images),
        check=True,
    )
    return path


@pytest.mark.ffmpeg
@pytest.mark.parametrize("picture_at", [_every_picture, _from_50_fps, _from_25_fps])
def test_finds_the_repeats_in_a_video(tmp_path: Path, picture_at: Callable[[int], int]) -> None:
    video = _encode(tmp_path / "match.60fps.mp4", picture_at)

    assert find_repeated_frames(video, 40, 159) == _repeats(picture_at, 40, 159)
    assert find_repeated_frames(video, 40, TOTAL + 50) is None


def test_cache_reads_a_video_once_and_only_samples_one_without_repeats(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    video = tmp_path / "match.60fps.mp4"
    video.write_bytes(b"video")
    segments = [PlaySegment(s, s + 119, CameraView.MAIN) for s in (0, 200, 400, 600)]
    reads: list[tuple[int, int]] = []
    picture_at = _every_picture

    def fake_find(_path: Path, start: int, end: int) -> frozenset[int]:
        reads.append((start, end))
        return _repeats(picture_at, start, end)

    monkeypatch.setattr(repeated_frames, "find_repeated_frames", fake_find)

    cache = RepeatedFramesCache(tmp_path / "plain")
    assert not any(cache.in_segments(video, SHA, segments).values())
    assert reads == [(0, 59), (200, 259), (400, 459)]
    cache.in_segments(video, SHA, segments)
    assert len(reads) == 3

    picture_at = _from_50_fps
    padded = RepeatedFramesCache(tmp_path / "padded")
    expected = {s: _repeats(_from_50_fps, s.start_frame, s.end_frame) for s in segments}
    assert padded.in_segments(video, SHA, segments) == expected
    reads.clear()
    # The cache is keyed by the video's bytes, so it still answers once the file is gone.
    assert RepeatedFramesCache(tmp_path / "padded").in_segments(None, SHA, segments) == expected
    assert reads == []

    for path in (tmp_path / "padded").iterdir():
        path.write_bytes(b"[-1]")
    assert padded.in_segments(video, SHA, segments) == expected


def test_no_repeats_are_known_without_a_readable_video(tmp_path: Path) -> None:
    segment = PlaySegment(0, 99, CameraView.MAIN)
    broken = tmp_path / "broken.mp4"
    broken.write_bytes(b"not a video")
    cache = RepeatedFramesCache(tmp_path / "cache")

    for video, sha in ((None, SHA), (broken, SHA), (broken, None)):
        assert cache.in_segments(video, sha, [segment]) == {segment: frozenset()}
    assert not (tmp_path / "cache").exists()
