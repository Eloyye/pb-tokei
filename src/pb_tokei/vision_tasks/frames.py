"""Decodes a Vision Task's Play Segment frames from its input video, for every Task Kind."""

from __future__ import annotations

import threading
from collections.abc import Iterator
from pathlib import Path

import cv2
import numpy as np

from pb_tokei.player_vision import PlayerTrackingError, raise_if_cancelled
from pb_tokei.vision_tasks.request import VisionTaskRequest


def read_frames(
    request: VisionTaskRequest,
    video_path: Path,
    wanted: set[int] | None,
    cancel: threading.Event | None = None,
) -> Iterator[tuple[int, np.ndarray]]:
    """Yields `(frame, bgr)` for each frame of `[start_frame, end_frame]` in `wanted` (every
    frame when None), seeking from the video's first frame, `request.frame_offset`.

    Decodes every frame of the range and raises `PlayerTrackingError` after the last one if the
    video held fewer: a short read is an error, never a shift.
    """
    raise_if_cancelled(cancel)
    if not video_path.is_file():
        raise PlayerTrackingError(f"Source video not found: {video_path}")
    cap = cv2.VideoCapture(str(video_path))
    if not cap.isOpened():
        cap.release()
        raise PlayerTrackingError(f"Could not open video for a Vision Task: {video_path}")

    expected = request.end_frame - request.start_frame + 1
    decoded = 0
    try:
        cap.set(cv2.CAP_PROP_POS_FRAMES, request.start_frame - request.frame_offset)
        for frame_num in range(request.start_frame, request.end_frame + 1):
            raise_if_cancelled(cancel)
            if wanted is None or frame_num in wanted:
                ok, frame_bgr = cap.read()
                if not ok or frame_bgr is None:
                    break
                decoded += 1
                yield frame_num, frame_bgr
            elif cap.grab():
                decoded += 1
            else:
                break
    finally:
        cap.release()

    if decoded != expected:
        raise PlayerTrackingError(
            f"Video ended early or failed to decode: got {decoded} of {expected} frames of "
            f"Play Segment {request.start_frame}-{request.end_frame} from {video_path}, "
            f"whose first frame is frame {request.frame_offset}"
        )
