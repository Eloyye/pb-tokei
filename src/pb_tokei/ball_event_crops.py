"""Small pictures of the ball and what is around it, cut from the footage for the event network."""

from __future__ import annotations

import hashlib
import io
from pathlib import Path

import cv2
import numpy as np

from pb_tokei.ball_event_model import EventClip, EventTrack
from pb_tokei.frame_reader import FrameReader
from pb_tokei.state import atomic_write_bytes

REGION = 192 / 1080
"""Side of the square cut out, as a share of the frame's height: a paddle and the arm holding it
near the camera, or most of a Player across the net."""

CROP_PX = 96
"""Side the square is resized to. Training looks at a random `INPUT_PX` part of it."""

INPUT_PX = 80

_JPEG_QUALITY = 92
_VERSION = 1


def crop_centres(clip: EventTrack) -> np.ndarray | None:
    """`(frames, 2)` image positions to cut around: the ball, or between its positions either side
    where it is lost. None for a clip where it is never found."""
    known = np.flatnonzero(np.isfinite(clip.ball[:, 0]))
    if not len(known):
        return None
    rows = np.arange(len(clip.ball))
    return np.stack([np.interp(rows, known, clip.ball[known, axis]) for axis in (0, 1)], axis=1)


def cut(frame: np.ndarray, centre: np.ndarray) -> np.ndarray:
    """The `CROP_PX` square around `centre`, black beyond the frame's edge."""
    height, width = frame.shape[:2]
    scale = CROP_PX / (REGION * height)
    x, y = centre[0] * width, centre[1] * height
    half = CROP_PX / 2
    move = np.array([[scale, 0, half - scale * x], [0, scale, half - scale * y]])
    return cv2.warpAffine(frame, move, (CROP_PX, CROP_PX), flags=cv2.INTER_AREA)


def load_or_cut_crops(video: Path, clip: EventClip, cache_dir: Path) -> bytes:
    """The clip's crops, packed, one per track row. Reads the footage only the first time."""
    centres = crop_centres(clip)
    if centres is None:
        return pack([np.zeros((CROP_PX, CROP_PX, 3), dtype=np.uint8)] * len(clip.ball))
    key = hashlib.sha256(
        f"{_VERSION}/{REGION}/{CROP_PX}/{clip.clip_id}/{clip.first_frame}".encode()
        + centres.astype(np.float32).tobytes()
    ).hexdigest()[:32]
    path = cache_dir / f"crops_{key}.npz"
    if path.is_file():
        return path.read_bytes()
    crops = []
    with FrameReader(video) as reader:
        if not reader.is_open:
            raise ValueError(f"Could not open {video}")
        reader.seek(clip.first_frame)
        for centre in centres:
            frame = reader.retrieve() if reader.grab() else None
            if frame is None:
                raise ValueError(f"{video} ended inside Label Clip {clip.clip_id}")
            crops.append(cut(frame, centre))
    data = pack(crops)
    atomic_write_bytes(path, data, prefix=".crops-")
    return data


def pack(crops: list[np.ndarray]) -> bytes:
    """BGR crops as JPEGs in one file."""
    encoded = [
        cv2.imencode(".jpg", crop, [cv2.IMWRITE_JPEG_QUALITY, _JPEG_QUALITY])[1] for crop in crops
    ]
    buffer = io.BytesIO()
    np.savez(buffer, data=np.concatenate(encoded), ends=np.cumsum([len(jpeg) for jpeg in encoded]))
    return buffer.getvalue()


def unpack(data: bytes) -> np.ndarray:
    """`(frames, 3, CROP_PX, CROP_PX)` RGB `uint8`."""
    with np.load(io.BytesIO(data), allow_pickle=False) as packed:
        parts = np.split(packed["data"], packed["ends"][:-1])
    crops = []
    for part in parts:
        crop = cv2.imdecode(part, cv2.IMREAD_COLOR)
        if crop is None:
            raise ValueError("A packed crop can't be read")
        crops.append(crop[:, :, ::-1].transpose(2, 0, 1))
    return np.stack(crops)
