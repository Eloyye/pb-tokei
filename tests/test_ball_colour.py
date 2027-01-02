"""Telling the ball from a wristband, shoe or paddle beside it by its colour."""

from __future__ import annotations

import subprocess
import threading
from collections.abc import Iterator
from dataclasses import replace
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from pb_tokei import ball_tracking
from pb_tokei.annotate import ball as annotate_ball
from pb_tokei.annotate.ball import BallTrackingService
from pb_tokei.annotate.layer2 import Layer2SolveState
from pb_tokei.ball_colour import (
    BALL_COLOUR,
    MIN_SURE_PEAKS,
    PeakColours,
    decode_peak_colours,
    encode_peak_colours,
    read_peak_colours,
    weigh_by_colour,
)
from pb_tokei.ball_tracking import BallTrackingCache, solve_layer1
from pb_tokei.camera_motion import CameraMotionCache
from pb_tokei.player_vision import DeviceKind
from pb_tokei.rally_log import CameraView, PlaySegment
from pb_tokei.repeated_frames import RepeatedFramesCache
from pb_tokei.vision_tasks.ball import BallPoint, SegmentBall, encode_payload

SHA = "c" * 64
HELD = 30
"""Frames before the serve, with the wristband beside the ball."""
FRAMES = 60
YELLOW, WHITE = 70.0, 2.0


def _ball(frame: int) -> BallPoint:
    """A ball the model is rather unsure of in the server's hand, and sure of in flight."""
    return BallPoint(0.40 + 0.004 * frame, 0.80 - 0.006 * frame, 0.45 if frame < HELD else 0.95)


def _wristband(frame: int) -> BallPoint:
    """The surer peak on the server's other arm, moving as freely as the ball."""
    return BallPoint(0.50 + 0.004 * frame, 0.82 - 0.003 * frame, 0.90)


def _serve() -> SegmentBall:
    peaks = tuple((_wristband(f), _ball(f)) if f < HELD else (_ball(f),) for f in range(FRAMES))
    return SegmentBall(
        0,
        FRAMES - 1,
        "fake-ball",
        tuple(p[0] for p in peaks),
        DeviceKind.CPU,
        candidates=peaks,
    )


SERVE_COLOURS: PeakColours = ((WHITE, YELLOW),) * HELD + ((YELLOW,),) * (FRAMES - HELD)


def test_the_track_follows_the_yellow_ball_and_not_a_surer_white_wristband() -> None:
    serve = _serve()

    plain = solve_layer1(serve)
    coloured = solve_layer1(serve, colours=SERVE_COLOURS)

    for frame in range(FRAMES):
        before, after = plain.point_at(frame), coloured.point_at(frame)
        assert after is not None and (after.x, after.y) == (_ball(frame).x, _ball(frame).y)
        if frame < HELD - 1:
            hand = _wristband(frame)
            assert before is not None and (before.x, before.y) == (hand.x, hand.y)


def test_a_track_keeps_the_models_own_confidences() -> None:
    serve = _serve()
    lost = {14, 15}
    peaks = tuple(
        () if f in lost else (replace(_ball(f), confidence=0.4 if f < 14 else 0.7),)
        for f in range(FRAMES)
    )
    serve = replace(serve, points=tuple(p[0] if p else None for p in peaks), candidates=peaks)

    solved = solve_layer1(serve, colours=tuple((YELLOW,) * len(p) for p in peaks))

    found = [solved.point_at(f) for f in range(12, 18)]
    assert [p is not None and p.interpolated for p in found] == [
        False,
        False,
        True,
        True,
        False,
        False,
    ]
    assert [p.confidence for p in found if p is not None] == pytest.approx(
        [0.4, 0.4, 0.5, 0.6, 0.7, 0.7]
    )


def test_colour_is_left_out_where_the_surest_peaks_are_not_yellow() -> None:
    sure = (BallPoint(0.5, 0.5, 0.95), BallPoint(0.2, 0.2, 0.3))
    peaks = [sure] * MIN_SURE_PEAKS
    orange_ball: PeakColours = ((BALL_COLOUR - 10, YELLOW),) * MIN_SURE_PEAKS

    assert weigh_by_colour(peaks, orange_ball) == peaks
    # Too few sure peaks can't show what colour the ball is.
    few = weigh_by_colour(peaks[1:], orange_ball[1:])
    assert all(frame[0].confidence < 0.95 for frame in few)


def test_the_right_colour_raises_a_peak_and_the_wrong_one_lowers_it() -> None:
    peak = BallPoint(0.5, 0.5, 0.5)

    ((yellow,), (even,), (white,), (whiter,)) = weigh_by_colour(
        [(peak,)] * 4, ((YELLOW,), (BALL_COLOUR,), (WHITE,), (-200.0,))
    )

    assert yellow.confidence > 0.9
    assert even.confidence == pytest.approx(0.5)
    assert white.confidence < 0.1
    assert 0 < whiter.confidence <= white.confidence


def test_saved_colours_only_answer_for_the_peaks_they_were_read_from() -> None:
    serve = _serve()
    data = encode_peak_colours(SERVE_COLOURS)
    fewer = replace(serve, candidates=((serve.candidates[0][0],), *serve.candidates[1:]))

    assert decode_peak_colours(data, serve) == SERVE_COLOURS
    assert decode_peak_colours(data, fewer) is None
    assert decode_peak_colours(data[:-40], serve) is None
    assert decode_peak_colours(b"not a zip", serve) is None
    nothing_seen = replace(serve, points=(None,) * FRAMES, candidates=((),) * FRAMES)
    empty: PeakColours = ((),) * FRAMES
    assert decode_peak_colours(encode_peak_colours(empty), nothing_seen) == empty


SEGMENT = PlaySegment(0, FRAMES - 1, CameraView.MAIN)


@pytest.fixture
def cache(tmp_path: Path) -> BallTrackingCache:
    cache = BallTrackingCache(tmp_path / "ball_tracking", model="fake-ball")
    cache.put(SHA, SEGMENT, encode_payload(cache.request(SHA, SEGMENT), _serve()))
    return cache


def _is_ball(solved: ball_tracking.SolvedBallSegment | None) -> bool:
    assert solved is not None
    point = solved.point_at(10)
    assert point is not None
    return point.x == pytest.approx(_ball(10).x)


def test_the_cache_reads_a_segments_colours_once(
    tmp_path: Path, cache: BallTrackingCache, monkeypatch: pytest.MonkeyPatch
) -> None:
    video = tmp_path / "match.60fps.mp4"
    video.write_bytes(b"video")
    reads: list[Path] = []

    def read(path: Path, _layer1: SegmentBall) -> PeakColours:
        reads.append(path)
        return SERVE_COLOURS

    monkeypatch.setattr(ball_tracking, "read_peak_colours", read)
    plain_key = cache.layer2_key(SHA, SEGMENT, (), None)
    assert not _is_ball(cache.load_or_solve_segment(SHA, SEGMENT, (), None))

    assert _is_ball(cache.load_or_solve_segment(SHA, SEGMENT, (), None, video_path=video))
    assert cache.layer2_key(SHA, SEGMENT, (), None, video_path=video) != plain_key
    assert cache.colours(video, SHA, SEGMENT) == SERVE_COLOURS
    assert reads == [video]
    # Colours are keyed by the video's bytes, so they still answer once the file is gone.
    video.unlink()
    assert _is_ball(cache.load_or_solve_segment(SHA, SEGMENT, (), None, video_path=video))


def test_tracks_go_without_colour_where_the_video_cannot_be_read(
    tmp_path: Path, cache: BallTrackingCache, monkeypatch: pytest.MonkeyPatch
) -> None:
    broken = tmp_path / "broken.mp4"
    broken.write_bytes(b"not a video")
    plain_key = cache.layer2_key(SHA, SEGMENT, (), None)

    for video in (None, tmp_path / "missing.mp4", broken):
        solved = cache.load_or_solve_segment(SHA, SEGMENT, (), None, video_path=video)
        assert not _is_ball(solved)
        assert cache.layer2_key(SHA, SEGMENT, (), None, video_path=video) == plain_key

    # Once it can be read, the tracks solved without it aren't used.
    monkeypatch.setattr(ball_tracking, "read_peak_colours", lambda *_: SERVE_COLOURS)
    assert _is_ball(cache.load_or_solve_segment(SHA, SEGMENT, (), None, video_path=broken))


def test_a_track_solved_from_damaged_colours_is_not_saved(
    tmp_path: Path, cache: BallTrackingCache, monkeypatch: pytest.MonkeyPatch
) -> None:
    video = tmp_path / "match.60fps.mp4"
    video.write_bytes(b"video")
    monkeypatch.setattr(ball_tracking, "read_peak_colours", lambda *_: SERVE_COLOURS)
    assert cache.colours(video, SHA, SEGMENT) is not None
    (saved,) = cache.cache_dir.glob("ball_colours_*.npz")
    saved.write_bytes(b"damaged")

    assert not _is_ball(cache.load_or_solve_segment(SHA, SEGMENT, (), None))
    assert not list(cache.cache_dir.glob("ball_l2_*"))
    assert _is_ball(cache.load_or_solve_segment(SHA, SEGMENT, (), None, video_path=video))


@pytest.fixture
def service(tmp_path: Path, cache: BallTrackingCache) -> Iterator[BallTrackingService]:
    service = BallTrackingService(
        lambda: cache,
        CameraMotionCache(tmp_path / "camera_motion"),
        RepeatedFramesCache(tmp_path / "repeated"),
    )
    yield service
    service.close()


def test_events_do_not_wait_for_a_long_matchs_colours(
    tmp_path: Path,
    cache: BallTrackingCache,
    service: BallTrackingService,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    video = tmp_path / "match.60fps.mp4"
    video.write_bytes(b"video")
    started, finish = threading.Event(), threading.Event()
    reads: list[Path] = []

    def slow_read(path: Path, _layer1: SegmentBall) -> PeakColours:
        reads.append(path)
        started.set()
        assert finish.wait(10)
        return SERVE_COLOURS

    monkeypatch.setattr(ball_tracking, "read_peak_colours", slow_read)
    monkeypatch.setattr(annotate_ball, "COLOUR_WAIT_SECONDS", 0.01)
    solved: list[bool] = []
    real_detect = cache.load_or_detect_events

    def detect(*args: Any, **kwargs: Any) -> Any:
        track = cache.get_layer2(kwargs["ball_layer2_key"], SEGMENT)
        found = real_detect(*args, **kwargs)
        track = track or cache.get_layer2(kwargs["ball_layer2_key"], SEGMENT)
        solved.append(_is_ball(track))
        return found

    monkeypatch.setattr(cache, "load_or_detect_events", detect)

    first = service.events(video, SHA, (SEGMENT,), ())
    assert started.wait(10)
    again = service.events(video, SHA, (SEGMENT,), ())
    assert (first.ball_solve, again.ball_solve) == (Layer2SolveState.SOLVING,) * 2
    assert solved == [False]

    finish.set()
    for thread in threading.enumerate():
        if thread.name == "ball-colours":
            thread.join(10)
    assert service.events(video, SHA, (SEGMENT,), ()).ball_solve is Layer2SolveState.IDLE
    assert solved == [False, True]
    assert reads == [video]


def test_events_stop_asking_for_colours_that_cannot_be_read(
    tmp_path: Path, service: BallTrackingService
) -> None:
    broken = tmp_path / "broken.mp4"
    broken.write_bytes(b"not a video")

    for video in (None, tmp_path / "missing.mp4", broken, broken):
        out = service.events(video, SHA, (SEGMENT,), ())
        assert out.ball_solve is Layer2SolveState.IDLE


@pytest.mark.ffmpeg
def test_reads_each_peaks_colour_from_the_footage(tmp_path: Path) -> None:
    width, height, first = 960, 540, 5
    spots = {"ball": (200, 300), "wristband": (260, 300), "skin": (500, 200), "court": (700, 400)}
    bgr = {
        "ball": (40, 230, 215),
        "wristband": (245, 245, 245),
        "skin": (110, 140, 190),
        "court": (150, 90, 50),
    }
    image = np.full((height, width, 3), bgr["court"], dtype=np.uint8)
    for name, (x, y) in spots.items():
        image[y - 6 : y + 6, x - 6 : x + 6] = bgr[name]
    blank = np.full_like(image, 128)
    video = tmp_path / "match.60fps.mp4"
    subprocess.run(
        [
            *("ffmpeg", "-nostdin", "-y", "-loglevel", "error", "-f", "rawvideo"),
            *("-pix_fmt", "bgr24", "-s", f"{width}x{height}", "-r", "60", "-i", "pipe:0"),
            *("-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "12", str(video)),
        ],
        input=b"".join([blank.tobytes()] * first + [image.tobytes()] * 3),
        check=True,
    )
    peaks = tuple(BallPoint(x / width, y / height, 0.5) for x, y in spots.values())
    corner = (BallPoint(0.0, 0.0, 0.5), BallPoint(1.0, 1.0, 0.5))
    layer1 = SegmentBall(
        first,
        first + 2,
        "fake-ball",
        (peaks[0], None, corner[0]),
        DeviceKind.CPU,
        candidates=(peaks, (), corner),
    )

    colours = read_peak_colours(video, layer1)

    assert colours is not None
    ball, wristband, skin, court = colours[0]
    assert ball > BALL_COLOUR + 20
    assert max(wristband, skin, court) < BALL_COLOUR - 5
    assert colours[1] == () and len(colours[2]) == 2
    assert (
        read_peak_colours(video, replace(layer1, start_frame=first + 2, end_frame=first + 4))
        is None
    )
