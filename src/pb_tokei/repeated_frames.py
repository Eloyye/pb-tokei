"""Finds the frames of converted footage that repeat the picture before them.

Converted footage is always 60 fps, but some broadcasts hold fewer pictures than that. A 50 fps
broadcast shown at 60 fps repeats every sixth frame, and a 25 fps one holds each picture for two or
three frames. The file's stated frame rate doesn't tell: the repeats are often already in the
download. A repeated frame shows the ball standing still, so whatever measures its motion between
frames has to leave repeats out.
"""

from __future__ import annotations

import hashlib
import json
import threading
from collections.abc import Collection, Mapping, Sequence
from pathlib import Path

import cv2
import numpy as np

from pb_tokei.camera_motion import DEFAULT_CACHE_DIR_NAME
from pb_tokei.database_paths import rally_log_workspace
from pb_tokei.frame_reader import FrameReader
from pb_tokei.rally_log import PlaySegment
from pb_tokei.state import atomic_write_bytes

METHOD_VERSION = 1
"""Bump when the same video would give different repeated frames."""

_WORK_SIZE = (480, 270)
_PIXEL_STEP = 12
"""A pixel moved when its grey level changed by more than this. Encoding noise stays below it."""
_NEIGHBOUR_FRAMES = 6
_BUSY_QUANTILE = 0.8
"""How a frame's neighbours change is read high up, because most of them are repeats in footage
below 30 fps, but below the top, where a camera cut sits."""
_MIN_BUSY_CHANGE = 2e-4
"""Where neighbours change less than this share of the picture, nothing moves and a repeat can't be
told from a still picture."""
_MAX_REPEAT_RATIO = 0.1
"""A repeat changes less than this share of what its neighbours do. Measured on seven broadcasts,
repeats stay under 0.05 and other frames hardly ever fall below 0.3."""
_MIN_REPEAT_SHARE = 0.1
"""Footage padded to 60 fps repeats at least this share of its frames: 50 fps repeats one in six.
Fewer are stray, such as the one in a thousand of 59.94 fps, and are left alone."""

_SAMPLE_SEGMENTS = 3
_SAMPLE_FRAMES = 60


DIR_NAME = "repeated_frames"


def default_repeated_frames_dir(db_path: Path) -> Path:
    """Where rebuildable repeated-frame caches live beside a Rally Log database."""
    return rally_log_workspace(db_path) / DEFAULT_CACHE_DIR_NAME / DIR_NAME


def repeats_in(changes: Sequence[float]) -> list[int]:
    """Indices of `changes` that are repeats, where each is the share of the picture that moved
    since the frame before. Empty unless there are enough of them for padded footage."""
    values = np.asarray(changes, dtype=np.float64)
    repeats: list[int] = []
    for i, change in enumerate(values):
        around = values[max(0, i - _NEIGHBOUR_FRAMES) : i + _NEIGHBOUR_FRAMES + 1]
        busy = float(np.quantile(around, _BUSY_QUANTILE))
        if busy >= _MIN_BUSY_CHANGE and change < _MAX_REPEAT_RATIO * busy:
            repeats.append(i)
    return repeats if len(repeats) >= _MIN_REPEAT_SHARE * len(values) else []


def find_repeated_frames(
    video_path: Path, start_frame: int, end_frame: int
) -> frozenset[int] | None:
    """Frames after `start_frame` up to `end_frame` that repeat the frame before them, or None if
    the video can't be read there."""
    changes: list[float] = []
    previous: np.ndarray | None = None
    with FrameReader(video_path) as reader:
        if not reader.is_open:
            return None
        reader.seek(start_frame)
        for _ in range(start_frame, end_frame + 1):
            bgr = reader.read()
            if bgr is None:
                return None
            small = cv2.resize(bgr, _WORK_SIZE, interpolation=cv2.INTER_AREA)
            grey = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
            if previous is not None:
                changes.append(float((cv2.absdiff(grey, previous) > _PIXEL_STEP).mean()))
            previous = grey
    return frozenset(start_frame + 1 + i for i in repeats_in(changes)) if changes else frozenset()


class RepeatedFramesCache:
    """Repeated frames of each Play Segment, cached on disk by the video's bytes."""

    def __init__(self, cache_dir: Path) -> None:
        self._dir = cache_dir
        self._lock = threading.Lock()
        self._video_locks: dict[str, threading.Lock] = {}

    def in_segments(
        self,
        video_path: Path | None,
        video_sha256: str | None,
        segments: Collection[PlaySegment],
    ) -> Mapping[PlaySegment, frozenset[int]]:
        """The repeated frames in each of `segments`, reading the video for those not cached.

        Repeats come from the broadcast's frame rate, so they run through a whole video or none of
        it. The start of a few Play Segments settles most videos without reading the rest. A
        segment the video can't be read for has none.
        """
        none: dict[PlaySegment, frozenset[int]] = {segment: frozenset() for segment in segments}
        if video_sha256 is None or not segments:
            return none
        if not any(
            self._in_range(video_path, video_sha256, start, end)
            for start, end in _sample_ranges(segments)
        ):
            return none
        return {
            segment: self._in_range(
                video_path, video_sha256, segment.start_frame, segment.end_frame
            )
            for segment in segments
        }

    def _in_range(
        self, video_path: Path | None, video_sha256: str, start_frame: int, end_frame: int
    ) -> frozenset[int]:
        path = self._path(video_sha256, start_frame, end_frame)
        cached = _load(path, start_frame, end_frame)
        if cached is not None:
            return cached
        if video_path is None or not video_path.is_file():
            return frozenset()
        # One read of a video at a time, so that requests for the same video don't repeat it.
        # Other videos, and ranges already cached, don't wait.
        with self._video_lock(video_sha256):
            cached = _load(path, start_frame, end_frame)
            if cached is not None:
                return cached
            found = find_repeated_frames(video_path, start_frame, end_frame)
            if found is None:
                return frozenset()
            atomic_write_bytes(path, json.dumps(sorted(found)).encode(), prefix=".repeated-")
            return found

    def _video_lock(self, video_sha256: str) -> threading.Lock:
        with self._lock:
            return self._video_locks.setdefault(video_sha256, threading.Lock())

    def _path(self, video_sha256: str, start_frame: int, end_frame: int) -> Path:
        raw = f"{METHOD_VERSION}:{video_sha256}:{start_frame}:{end_frame}".encode()
        return self._dir / f"repeated_{hashlib.sha256(raw).hexdigest()[:32]}.json"


def _sample_ranges(segments: Collection[PlaySegment]) -> list[tuple[int, int]]:
    """The first second of a few Play Segments spread over the video."""
    ordered = sorted(segments, key=lambda segment: segment.start_frame)
    step = max(1, len(ordered) // _SAMPLE_SEGMENTS)
    return [
        (segment.start_frame, min(segment.end_frame, segment.start_frame + _SAMPLE_FRAMES - 1))
        for segment in ordered[::step][:_SAMPLE_SEGMENTS]
    ]


def _load(path: Path, start_frame: int, end_frame: int) -> frozenset[int] | None:
    try:
        frames = json.loads(path.read_bytes())
    except OSError, ValueError:
        return None
    if not isinstance(frames, list) or not all(
        type(frame) is int and start_frame < frame <= end_frame for frame in frames
    ):
        return None
    return frozenset(frames)
