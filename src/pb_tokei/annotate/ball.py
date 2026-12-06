"""Ball Layer 2 query service and HTTP response models for `pb-tokei annotate`."""

from __future__ import annotations

import threading
from collections import OrderedDict
from collections.abc import Sequence
from pathlib import Path

from pydantic import BaseModel

from pb_tokei.ball_tracking import BallTrackingCache, SolvedBallSegment
from pb_tokei.calibration import CourtMapping
from pb_tokei.camera_motion import CameraMotionCache
from pb_tokei.rally_log import Calibration, CameraView, PlaySegment

MAX_BALL_FRAME_WINDOW = 2_000


class BallTrackingFrameOut(BaseModel):
    """One Layer 2 ball position on a frame, with optional ground-plane court coordinates."""

    frame: int
    x: float
    y: float
    confidence: float
    interpolated: bool
    court_x: float | None
    court_y: float | None
    track_id: int


class BallTrackingFramesOut(BaseModel):
    """Windowed Layer 2 ball points across an inclusive frame range."""

    start_frame: int
    end_frame: int
    frames: list[BallTrackingFrameOut]


class BallTrackingService:
    """Serves windowed Layer 2 ball tracks with an in-memory bounded LRU over solved segments."""

    def __init__(
        self,
        ball_cache: BallTrackingCache,
        motion_cache: CameraMotionCache,
        *,
        max_cached_segments: int = 16,
    ) -> None:
        self._ball_cache = ball_cache
        self._motion_cache = motion_cache
        self._max_cached_segments = max(0, max_cached_segments)
        self._lock = threading.Lock()
        self._lru: OrderedDict[str, SolvedBallSegment] = OrderedDict()

    def _get_cached(self, key: str) -> SolvedBallSegment | None:
        with self._lock:
            hit = self._lru.get(key)
            if hit is not None:
                self._lru.move_to_end(key)
            return hit

    def _put_cached(self, key: str, solved: SolvedBallSegment) -> None:
        if self._max_cached_segments <= 0:
            return
        with self._lock:
            self._lru[key] = solved
            self._lru.move_to_end(key)
            while len(self._lru) > self._max_cached_segments:
                self._lru.popitem(last=False)

    def frames(
        self,
        video_path: Path | None,
        video_sha256: str | None,
        segments: Sequence[PlaySegment],
        calibrations: Sequence[Calibration],
        start_frame: int,
        end_frame: int,
    ) -> BallTrackingFramesOut:
        """Layer 2 ball points for `[start_frame, end_frame]` across tracked Main View segments."""
        if start_frame < 0 or end_frame < start_frame:
            raise ValueError(f"Invalid frame range: {start_frame}-{end_frame}")
        if end_frame - start_frame + 1 > MAX_BALL_FRAME_WINDOW:
            raise ValueError(f"Frame window exceeds limit of {MAX_BALL_FRAME_WINDOW} frames")

        if video_sha256 is None:
            return BallTrackingFramesOut(start_frame=start_frame, end_frame=end_frame, frames=[])

        intersecting = sorted(
            (
                seg
                for seg in segments
                if seg.camera_view is CameraView.MAIN
                and seg.end_frame >= start_frame
                and seg.start_frame <= end_frame
            ),
            key=lambda seg: seg.start_frame,
        )
        tracked = [seg for seg in intersecting if self._ball_cache.has(video_sha256, seg)]
        if not tracked:
            return BallTrackingFramesOut(start_frame=start_frame, end_frame=end_frame, frames=[])

        if video_path is not None and video_path.is_file():
            reg_map = self._motion_cache.landmark_frame_to_ref(video_path, segments, calibrations)
            motion = self._motion_cache.load_cached(
                video_path, segments, calibrations, landmark_frame_to_ref=reg_map
            )[0]
        else:
            reg_map = {}
            motion = None
        mapping = CourtMapping(
            segments, calibrations, camera_motion=motion, landmark_frame_to_ref=reg_map
        )

        frames_out: list[BallTrackingFrameOut] = []
        for seg in tracked:
            l2_key = self._ball_cache.layer2_key(video_sha256, seg, calibrations, motion, reg_map)
            solved = self._get_cached(l2_key)
            if solved is None:
                solved = self._ball_cache.load_or_solve_segment(
                    video_sha256,
                    seg,
                    calibrations,
                    mapping,
                    motion,
                    reg_map,
                )
                if solved is None:
                    continue
                self._put_cached(l2_key, solved)

            lo = max(start_frame, seg.start_frame)
            hi = min(end_frame, seg.end_frame)
            for frame in range(lo, hi + 1):
                pt = solved.point_at(frame)
                if pt is None:
                    continue
                frames_out.append(
                    BallTrackingFrameOut(
                        frame=frame,
                        x=pt.x,
                        y=pt.y,
                        confidence=pt.confidence,
                        interpolated=pt.interpolated,
                        court_x=None if pt.court_point is None else pt.court_point.x,
                        court_y=None if pt.court_point is None else pt.court_point.y,
                        track_id=pt.track_id,
                    )
                )

        return BallTrackingFramesOut(
            start_frame=start_frame,
            end_frame=end_frame,
            frames=frames_out,
        )
