"""Frame `n` of a converted video is the frame shown at `n / 60` s, even after a timestamp gap."""

from __future__ import annotations

import shutil
import subprocess
from collections.abc import Callable, Collection, Iterable, Sequence
from pathlib import Path

import cv2
import numpy as np
import pytest

from pb_tokei.camera_motion import register_frames_to_reference, video_frame_count
from pb_tokei.cloud.clips import cut_play_segment
from pb_tokei.convert import FootageConversionError, convert_footage
from pb_tokei.frame_reader import FrameReader
from pb_tokei.player_vision import PlayerTrackingError
from pb_tokei.vision_tasks.frames import read_frames
from pb_tokei.vision_tasks.request import TaskKind, VisionTaskRequest

pytestmark = pytest.mark.ffmpeg

TOTAL = 240
GAP = range(200, 203)
"""Frames the encoder dropped. A player keeps showing frame 199 through them."""
SHOWN = [GAP.start - 1 if n in GAP else n for n in range(TOTAL)]
"""The number burned into the frame on screen at `n / 60` s."""

_BITS = 8
_BLOCK = 16


def _numbered_frame(number: int) -> np.ndarray:
    frame = np.zeros((32, _BITS * _BLOCK, 3), dtype=np.uint8)
    for bit in range(_BITS):
        if number >> bit & 1:
            frame[:, bit * _BLOCK : (bit + 1) * _BLOCK] = 255
    return frame


def _number(frame: np.ndarray) -> int:
    return sum(
        1 << bit for bit in range(_BITS) if frame[:, bit * _BLOCK : (bit + 1) * _BLOCK].mean() > 127
    )


def _encode(
    path: Path, frames: Iterable[np.ndarray], *, dropped: Collection[int], b_frames: int
) -> Path:
    """Encodes 60 fps `frames` as `convert` does, then drops frames before the encoder and leaves
    the other timestamps alone, as VideoToolbox did to a converted broadcast."""
    images = list(frames)
    keep = "*".join(f"not(eq(n,{n}))" for n in dropped)
    height, width = images[0].shape[:2]
    subprocess.run(
        [
            *("ffmpeg", "-nostdin", "-y", "-loglevel", "error"),
            *("-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{width}x{height}", "-r", "60"),
            *("-i", "pipe:0", "-vf", f"select='{keep}'"),
            *("-fps_mode", "passthrough", "-c:v", "libx264", "-pix_fmt", "yuv420p"),
            *("-g", "30", "-keyint_min", "30", "-sc_threshold", "0", "-bf", str(b_frames)),
            *("-video_track_timescale", "15360", "-movflags", "+faststart+negative_cts_offsets"),
            str(path),
        ],
        input=b"".join(image.tobytes() for image in images),
        check=True,
    )
    return path


@pytest.fixture(scope="module", params=[0, 3], ids=["no-b-frames", "b-frames"])
def gapped_video(request: pytest.FixtureRequest, tmp_path_factory: pytest.TempPathFactory) -> Path:
    path = tmp_path_factory.mktemp("gapped") / "match.60fps.mp4"
    return _encode(path, map(_numbered_frame, range(TOTAL)), dropped=GAP, b_frames=request.param)


def _request(start: int, end: int, *, frame_offset: int = 0) -> VisionTaskRequest:
    return VisionTaskRequest(
        TaskKind.BALL, "f" * 64, start, end, frame_offset, 1, {"ball": "fake"}, 1
    )


def _read_numbers(
    request: VisionTaskRequest, video: Path, wanted: set[int] | None = None
) -> dict[int, int]:
    return {n: _number(frame) for n, frame in read_frames(request, video, wanted)}


SEGMENTS = pytest.mark.parametrize(
    ("start", "end"),
    [(0, 5), (150, 160), (185, 196), (190, 210), (201, 220), (203, 208), (236, 239)],
    ids=["start", "middle", "late", "across-gap", "from-gap", "after-gap", "end"],
)


@SEGMENTS
def test_read_frames_yields_the_frame_shown_at_each_frame_time(
    gapped_video: Path, start: int, end: int
) -> None:
    numbers = _read_numbers(_request(start, end), gapped_video)

    assert numbers == {n: SHOWN[n] for n in range(start, end + 1)}


def test_read_frames_skips_unwanted_frames_across_the_gap(gapped_video: Path) -> None:
    wanted = {190, 202, 204, 210}

    numbers = _read_numbers(_request(190, 210), gapped_video, wanted)

    assert numbers == {n: SHOWN[n] for n in wanted}


@pytest.mark.parametrize(
    "dropped",
    [(100,), (60, 61, 100, 101, 102), (60, 62)],
    ids=["one-frame", "two-gaps", "one-frame-between-gaps"],
)
def test_frame_reader_finds_every_frame_by_seeking_and_by_reading_on(
    tmp_path: Path, dropped: tuple[int, ...]
) -> None:
    total = 120
    video = _encode(
        tmp_path / "v.mp4", map(_numbered_frame, range(total)), dropped=dropped, b_frames=3
    )
    shown: list[int] = []
    for n in range(total):
        shown.append(shown[-1] if n in dropped else n)

    with FrameReader(video) as reader:
        in_order = [reader.read() for _ in range(total)]
        assert [None if f is None else _number(f) for f in in_order] == shown
        assert reader.read() is None
        for n in reversed(range(total)):
            reader.seek(n)
            frame = reader.read()
            assert frame is not None
            assert _number(frame) == shown[n], n


def test_read_frames_past_the_end_is_an_error(gapped_video: Path) -> None:
    with pytest.raises(PlayerTrackingError, match="got 5 of 6 frames"):
        _read_numbers(_request(TOTAL - 5, TOTAL), gapped_video)


def test_video_frame_count_covers_the_gap(gapped_video: Path) -> None:
    assert video_frame_count(gapped_video) == TOTAL


@SEGMENTS
def test_a_cut_clip_holds_the_same_frames_as_the_whole_video(
    gapped_video: Path, tmp_path: Path, start: int, end: int
) -> None:
    clip = cut_play_segment(gapped_video, start, end, tmp_path)

    numbers = _read_numbers(_request(start, end, frame_offset=clip.frame_offset), clip.path)

    assert numbers == {n: SHOWN[n] for n in range(start, end + 1)}


def test_conversion_refuses_an_encode_that_dropped_frames(
    gapped_video: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PB_TOKEI_FORCE_LIBX264", "1")
    source = tmp_path / "match.mp4"
    shutil.copy(gapped_video, source)

    def run(args: Sequence[str]) -> subprocess.CompletedProcess[str]:
        if args[0] == "ffprobe":
            return subprocess.run(args, capture_output=True, text=True, check=False)
        shutil.copy(gapped_video, args[-1])
        return subprocess.CompletedProcess(list(args), 0, stdout="", stderr="")

    with pytest.raises(FootageConversionError, match="dropped 3 frames"):
        convert_footage(source, run=run)
    assert list(tmp_path.iterdir()) == [source]


def _panned_frame(world: np.ndarray) -> Callable[[int], np.ndarray]:
    return lambda n: world[:, 2 * n : 2 * n + 640].copy()


def test_camera_motion_registers_the_frame_shown_at_each_frame_time(tmp_path: Path) -> None:
    rng = np.random.default_rng(3)
    coarse = rng.integers(0, 255, (45, 140, 3), dtype=np.uint8)
    world = cv2.resize(coarse, (1120, 360), interpolation=cv2.INTER_NEAREST)
    video = _encode(
        tmp_path / "pan.60fps.mp4", map(_panned_frame(world), range(TOTAL)), dropped=GAP, b_frames=0
    )

    to_reference = register_frames_to_reference(video, 100, [195, 205])

    # The view pans 2 px per frame, so a frame's matrix gives away which frame was decoded.
    for frame in (195, 205):
        matrix = to_reference[frame]
        assert matrix is not None
        shift_px = matrix[0, 2] / matrix[2, 2] * 640
        assert shift_px / 2 == pytest.approx(frame - 100, abs=0.3)
