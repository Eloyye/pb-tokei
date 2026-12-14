"""Reads converted footage by frame number, where frame `n` is the frame shown at `n / 60` s.

`rally_log.model` defines frame numbers that way and the annotation app seeks that way. OpenCV
doesn't: it turns a frame number into a time with the file's average frame rate. An encoder that
drops a few frames leaves a timestamp gap, which lowers that average for the whole file, so
`cv2.CAP_PROP_POS_FRAMES` drifts late long before the gap, and counting frames is off after it.
Every reader of converted footage by frame number goes through `FrameReader` instead.
"""

from __future__ import annotations

from pathlib import Path
from types import TracebackType
from typing import Self

import cv2
import numpy as np

from pb_tokei.rally_log import BROADCAST_FPS


class FrameReader:
    """An open video that seeks and reads by frame number, as `cv2.VideoCapture` should.

    `grab` moves to the next frame number and `retrieve` decodes the frame shown there. Frames
    missing from the file repeat the one before them, as a player keeps it on screen.
    Check `is_open` before reading: a video that can't be opened doesn't raise.

    `_next` is the frame number `grab` moves to next, and `_at` the one `_cap` is really on. After
    `grab` returns `n`, `_at` is `n`, or past `n` inside a gap, where `_held` is the frame shown.
    """

    def __init__(self, path: Path) -> None:
        self._cap = cv2.VideoCapture(str(path))
        self._next = 0
        self._at: int | None = None
        """Frame number of the frame `_cap` is on, from its timestamp. None before any."""
        self._held: np.ndarray | None = None
        """The frame on screen during a gap, while `_cap` is already on the one after it."""

    def __enter__(self) -> Self:
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        self.close()

    def close(self) -> None:
        self._cap.release()

    @property
    def is_open(self) -> bool:
        return self._cap.isOpened()

    @property
    def width(self) -> int:
        return int(self._cap.get(cv2.CAP_PROP_FRAME_WIDTH))

    @property
    def height(self) -> int:
        return int(self._cap.get(cv2.CAP_PROP_FRAME_HEIGHT))

    @property
    def frame_count(self) -> int:
        """How many frame numbers the video spans, counting those inside a gap."""
        decodable = self._cap.get(cv2.CAP_PROP_FRAME_COUNT)
        fps = self._cap.get(cv2.CAP_PROP_FPS)
        return max(0, round(decodable / fps * BROADCAST_FPS)) if fps > 0 else 0

    @property
    def has_gap(self) -> bool:
        """Whether some frame numbers have no frame of their own in the file."""
        return self.frame_count != self._cap.get(cv2.CAP_PROP_FRAME_COUNT)

    def seek(self, frame: int) -> None:
        """Makes `frame` the next one `grab` or `read` returns."""
        self._next = frame
        self._held = None
        # OpenCV lands near the frame it is asked for, late when the file has a gap. Ask for
        # earlier ones until it lands on or before `frame`; `grab` then walks the rest.
        ask, back = frame, 1
        while True:
            self._cap.set(cv2.CAP_PROP_POS_FRAMES, ask)
            if self._advance() and self._at is not None and self._at <= frame:
                return
            if ask <= 0:
                return
            ask, back = max(0, frame - back), back * 2

    def grab(self) -> bool:
        """Moves to the next frame number. Returns False at the end of the video."""
        while self._at is None or self._at < self._next:
            before = self._at
            if not self._advance():
                return False
            if before is not None and self._at is not None and self._at > self._next:
                self._hold(before)
        if self._at == self._next:
            self._held = None
        self._next += 1
        return True

    def retrieve(self) -> np.ndarray | None:
        """Decodes the frame `grab` moved to, or None if it can't be decoded."""
        if self._held is not None:
            return self._held.copy()
        ok, bgr = self._cap.retrieve()
        return bgr if ok else None

    def read(self) -> np.ndarray | None:
        """Moves to the next frame number and decodes it. None at the end of the video."""
        return self.retrieve() if self.grab() else None

    def _advance(self) -> bool:
        if not self._cap.grab():
            self._at = None
            return False
        self._at = round(self._cap.get(cv2.CAP_PROP_POS_MSEC) * BROADCAST_FPS / 1000)
        return True

    def _hold(self, before: int) -> None:
        """Goes back for the frame at `before`, then returns to the one after the gap."""
        wanted = self._next
        self.seek(before)
        held = self.read()
        self._advance()
        self._next = wanted
        self._held = held
