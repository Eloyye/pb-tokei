"""Ball tracking's disk cache beside the Rally Log (`.pb-tokei-cache/ball_tracking/`).

Part of Tracking (ADR 0001): Event Processing never reads this. Holds one `ball` Task Kind
payload per Play Segment, keyed like Player Tracking Layer 1 by the converted video's sha256,
the Play Segment bounds, the model ID and `METHOD_VERSION` (ADR 0019).
"""

from __future__ import annotations

from collections.abc import Mapping
from pathlib import Path

from pb_tokei.camera_motion import DEFAULT_CACHE_DIR_NAME
from pb_tokei.rally_log import PlaySegment
from pb_tokei.state import atomic_write_bytes
from pb_tokei.vision_tasks.ball import (
    BALL,
    DEFAULT_BALL_MODEL_ID,
    METHOD_VERSION,
    SegmentBall,
    ball_request,
    cache_key,
    decode_payload,
)
from pb_tokei.vision_tasks.request import InvalidPayloadError, TaskKind, VisionTaskRequest

BALL_CACHE_DIR_NAME = "ball_tracking"


def default_ball_cache_dir(db_path: Path) -> Path:
    """Ball tracking cache beside the Rally Log."""
    return db_path.parent / DEFAULT_CACHE_DIR_NAME / BALL_CACHE_DIR_NAME


class BallTrackingCache:
    """One `ball` payload per Play Segment, written atomically."""

    def __init__(
        self,
        cache_dir: Path,
        *,
        method_version: int = METHOD_VERSION,
        model: str = DEFAULT_BALL_MODEL_ID,
    ) -> None:
        self._dir = cache_dir
        self._method_version = method_version
        self._model = model

    @property
    def task_kind(self) -> TaskKind:
        return TaskKind.BALL

    @property
    def cache_dir(self) -> Path:
        return self._dir

    @property
    def stride(self) -> int:
        return 1

    @property
    def models(self) -> Mapping[str, str]:
        return {BALL: self._model}

    @property
    def method_version(self) -> int:
        return self._method_version

    def request(self, video_sha256: str, segment: PlaySegment) -> VisionTaskRequest:
        """The `ball` Vision Task for `segment` of the whole converted video."""
        return ball_request(
            video_sha256,
            segment.start_frame,
            segment.end_frame,
            model=self._model,
            method_version=self._method_version,
        )

    def _path(self, video_sha256: str, segment: PlaySegment) -> Path:
        return self._dir / f"ball_{cache_key(self.request(video_sha256, segment))}.npz"

    def has(self, video_sha256: str, segment: PlaySegment) -> bool:
        return self._path(video_sha256, segment).is_file()

    def get(self, video_sha256: str, segment: PlaySegment) -> SegmentBall | None:
        """The cached ball points for `segment`, or None if missing or invalid."""
        request = self.request(video_sha256, segment)
        try:
            return decode_payload(request, self._path(video_sha256, segment).read_bytes())
        except OSError, InvalidPayloadError:
            return None

    def put(self, video_sha256: str, segment: PlaySegment, payload: bytes) -> None:
        atomic_write_bytes(self._path(video_sha256, segment), payload, prefix=".ball-")
