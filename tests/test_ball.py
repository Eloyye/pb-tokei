"""Offline tests for the `ball` Task Kind. A fake model stands in: no test loads real weights."""

from __future__ import annotations

import dataclasses
import hashlib
import io
import json
import math
import shutil
import threading
import time
from collections.abc import Sequence
from dataclasses import replace
from pathlib import Path

import numpy as np
import pytest
import torch
from fake_cloud import FakeComputePlatform, FakeObjectStore
from fastapi.testclient import TestClient
from test_calibration import MAIN, SIDELINE, Camera
from test_player_tracking import _setup_api_match
from test_vision_tasks import _frame_number, _FrameNumberBackend, _write_numbered_video

from pb_tokei import ball_tracking, main, player_vision
from pb_tokei.annotate.app import create_app
from pb_tokei.annotate.ball import MAX_BALL_FRAME_WINDOW, BallTrackingService
from pb_tokei.ball_tracking import (
    BALL_TRACKABLE_VIEWS,
    MAX_GAP_FRAMES,
    MAX_GAP_JUMP,
    MAX_STEP_PER_FRAME,
    MIN_TRACK_DETECTIONS,
    SOLVER_PARAMS,
    STATIC_MIN_DETECTIONS,
    STATIC_MIN_SPAN_FRAMES,
    BallSolverParams,
    BallTrackingCache,
    SolvedBallSegment,
    TrackedBallPoint,
    ball_layer2_cache_key,
    decode_layer2,
    default_ball_cache_dir,
    encode_layer2,
    solve_segment_ball,
)
from pb_tokei.calibration import CourtMapping, Lens
from pb_tokei.camera_motion import CameraMotion, CameraMotionCache, SpanMotion, default_cache_dir
from pb_tokei.convert import video_sha256
from pb_tokei.player_vision import (
    DeviceKind,
    PlayerTrackingCancelledError,
    PlayerTrackingError,
    RawDetection,
)
from pb_tokei.rally_log import (
    Calibration,
    CameraView,
    CourtPoint,
    ImagePoint,
    MatchId,
    PlaySegment,
    RallyLog,
)
from pb_tokei.repeated_frames import RepeatedFramesCache
from pb_tokei.vision_tasks import ball, player_layer1
from pb_tokei.vision_tasks.ball import (
    BallPoint,
    BallWeights,
    Candidates,
    PrivateR2,
    PublicUrl,
    SegmentBall,
    UnknownBallModelError,
    WasbBallBackend,
    WeightsSource,
    active_ball_model,
    ball_request,
    cache_key,
    decode_payload,
    encode_payload,
    ensure_weights,
    heatmap_candidates,
    load_checkpoint,
    preprocess_window,
)
from pb_tokei.vision_tasks.hrnet import WasbHRNet
from pb_tokei.vision_tasks.platform import JobState
from pb_tokei.vision_tasks.player_layer1 import player_layer1_request
from pb_tokei.vision_tasks.request import InvalidPayloadError, TaskKind, VisionTaskRequest
from pb_tokei.vision_tasks.stored import run_stored_task, worker_version
from pb_tokei.vision_tasks.worker import TASK_KINDS, run_vision_task


class _FrameNumberBall:
    """Reports each frame's own number as the ball's x, and records the windows it saw."""

    device = DeviceKind.CPU
    threshold = 0.5

    def __init__(self) -> None:
        self.windows: list[list[int]] = []
        self.loads = 0

    def load(self) -> None:
        self.loads += 1

    def detect_windows(self, windows: Sequence[Sequence[np.ndarray]]) -> list[list[Candidates]]:
        out: list[list[Candidates]] = []
        for window in windows:
            numbers = [_frame_number(frame) for frame in window]
            self.windows.append(numbers)
            out.append([(BallPoint(n / 256.0, 0.5, 0.9),) if n % 4 else () for n in numbers])
        return out


def _tuples(points: Sequence[BallPoint | None]) -> list[tuple[float, float, float] | None]:
    return [None if p is None else (p.x, p.y, p.confidence) for p in points]


def _approx(points: Sequence[BallPoint | None]) -> list[object]:
    return [None if t is None else pytest.approx(t) for t in _tuples(points)]


def _request(start: int, end: int, *, frame_offset: int = 0) -> VisionTaskRequest:
    return ball_request(
        "f" * 64, start, end, model="fake-ball", method_version=1, frame_offset=frame_offset
    )


def test_every_private_ball_model_is_the_round_its_pin_names() -> None:
    private = {
        model: weights
        for model, weights in ball.BALL_WEIGHTS.items()
        if isinstance(weights.source, ball.PrivateR2)
    }
    assert ball.DEFAULT_BALL_MODEL_ID in private
    for weights in private.values():
        assert isinstance(weights.source, ball.PrivateR2)
        assert weights.source.key == ball.round_weights_key(weights.sha256)


def test_ball_is_a_registered_task_kind_with_its_own_worker_version() -> None:
    assert TaskKind.BALL in TASK_KINDS
    version = worker_version().kinds[TaskKind.BALL]
    assert version.models == {m: w.sha256 for m, w in ball.BALL_WEIGHTS.items()}
    assert ball.DEFAULT_BALL_MODEL_ID in version.models
    assert version.payload_version == ball.PAYLOAD_VERSION
    assert version.method_version == ball.METHOD_VERSION


@pytest.mark.parametrize("length", [1, 2, 3, 4, 5, 7])
def test_every_frame_gets_exactly_one_point_with_or_without_a_frame_offset(
    tmp_path: Path, length: int
) -> None:
    whole = tmp_path / "whole.mp4"
    _write_numbered_video(whole, 0, 59)
    # A stream copy starts on the keyframe before the Play Segment: 7 frames of padding.
    cut = tmp_path / "cut.mp4"
    _write_numbered_video(cut, 30, 59)
    start, end = 37, 37 + length - 1
    expected = [BallPoint(f / 256.0, 0.5, 0.9) if f % 4 else None for f in range(start, end + 1)]

    local_backend = _FrameNumberBall()
    local = run_vision_task(_request(start, end), whole, backend=local_backend)
    cloud_backend = _FrameNumberBall()
    cloud = run_vision_task(_request(start, end, frame_offset=30), cut, backend=cloud_backend)

    assert local == cloud
    decoded = decode_payload(_request(start, end), local)
    assert _tuples(decoded.points) == _approx(expected)
    # Each window is 3 consecutive frames of the segment, padded only when it is shorter.
    for window in local_backend.windows:
        assert all(start <= f <= end for f in window)
        if length >= 3:
            assert window == list(range(window[0], window[0] + 3))
    assert local_backend.windows == cloud_backend.windows


def test_a_video_shorter_than_its_play_segment_raises_the_shared_decode_error(
    tmp_path: Path,
) -> None:
    cut = tmp_path / "cut.mp4"
    _write_numbered_video(cut, 30, 44)
    with pytest.raises(PlayerTrackingError, match="got 8 of 14 frames"):
        run_vision_task(_request(37, 50, frame_offset=30), cut, backend=_FrameNumberBall())


def test_each_kind_rejects_the_other_kinds_backend(tmp_path: Path) -> None:
    video = tmp_path / "whole.mp4"
    _write_numbered_video(video, 0, 9)
    player = player_layer1_request(
        "f" * 64, 0, 4, stride=1, detector_model="d", pose_model="p", method_version=2
    )
    with pytest.raises(TypeError):
        run_vision_task(_request(0, 4), video, backend=_FrameNumberBackend())
    with pytest.raises(TypeError):
        run_vision_task(player, video, backend=_FrameNumberBall())


def _segment(*points: BallPoint | None, device: DeviceKind = DeviceKind.CPU) -> SegmentBall:
    return SegmentBall(10, 10 + len(points) - 1, "fake-ball", tuple(points), device)


def test_payload_round_trips_through_one_file() -> None:
    points = (BallPoint(0.0, 1.0, 0.51), None, BallPoint(0.25, 0.75, 1.0), None)
    request = _request(10, 13)

    decoded = decode_payload(
        request, encode_payload(request, _segment(*points, device=DeviceKind.MPS))
    )

    assert decoded.device is DeviceKind.MPS
    assert (decoded.start_frame, decoded.end_frame, decoded.model) == (10, 13, "fake-ball")
    assert _tuples(decoded.points) == _approx(points)


def _repack(payload: bytes, **arrays: np.ndarray) -> bytes:
    with np.load(io.BytesIO(payload), allow_pickle=False) as npz:
        merged = {name: npz[name] for name in npz.files} | arrays
    out = io.BytesIO()
    np.savez_compressed(out, allow_pickle=False, **merged)
    return out.getvalue()


def _rows(*first_frame: tuple[float, float, float]) -> np.ndarray:
    """Candidates for 3 frames, with `first_frame` on the first and none on the others."""
    candidates = np.full((3, ball.MAX_CANDIDATES, 3), np.nan, np.float32)
    candidates[0, : len(first_frame)] = first_frame
    return candidates


def _with_threshold(payload: bytes, threshold: float | None) -> bytes:
    with np.load(io.BytesIO(payload), allow_pickle=False) as npz:
        meta = json.loads(bytes(npz["meta"].tolist()))
    meta["threshold"] = threshold
    return _repack(payload, meta=np.frombuffer(json.dumps(meta).encode(), np.uint8))


def test_payload_keeps_every_frames_candidates_and_the_threshold() -> None:
    ball_peak, decoy, weak = (
        BallPoint(0.25, 0.5, 0.875),
        BallPoint(0.75, 0.5, 0.5),
        BallPoint(0.5, 0.25, 0.125),
    )
    request = _request(10, 13)
    segment = SegmentBall.from_candidates(
        10,
        13,
        "fake-ball",
        [(ball_peak, decoy, weak), (weak,), (), (ball_peak,) * ball.MAX_CANDIDATES],
        0.25,
        DeviceKind.CUDA,
    )

    decoded = decode_payload(request, encode_payload(request, segment))

    assert decoded == segment
    assert decoded.points == (ball_peak, None, None, ball_peak)


def test_segment_ball_needs_candidates_for_every_frame() -> None:
    point = BallPoint(0.5, 0.5, 0.9)
    assert _segment(point, None).candidates == ((point,), ())
    with pytest.raises(ValueError, match="1 frames of candidates for 2 points"):
        SegmentBall(0, 1, "fake-ball", (point, None), DeviceKind.CPU, ((point,),), 0.5)


def test_payload_only_decodes_for_its_own_request_version_and_shape(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    request = _request(10, 12)
    payload = encode_payload(request, _segment(BallPoint(0.5, 0.5, 0.9), None, None))
    others = (
        _request(10, 13),
        _request(11, 12),
        replace(request, models={ball.BALL: "other"}),
        replace(request, method_version=2),
    )
    for other in others:
        with pytest.raises(InvalidPayloadError):
            decode_payload(other, payload)
    corrupted = (
        b"not a payload",
        payload[: len(payload) // 2],
        _repack(payload, candidates=np.full((2, 5, 3), np.nan, np.float32)),
        _repack(payload, candidates=np.full((3, 4, 3), np.nan, np.float32)),
        _repack(payload, candidates=np.full((3, 5, 3), np.nan, np.float64)),
        _repack(payload, candidates=_rows((1.5, 0.5, 0.9))),
        _repack(payload, candidates=_rows((np.nan, 0.5, 0.9))),
        _repack(payload, candidates=_rows((0.5, 0.5, 1.1))),
        _repack(payload, candidates=_rows((np.nan, np.nan, np.nan), (0.5, 0.5, 0.9))),
        _repack(payload, candidates=_rows((0.5, 0.5, 0.3), (0.2, 0.5, 0.9))),
        _with_threshold(payload, None),
        _with_threshold(payload, 1.0),
        _with_threshold(payload, math.nan),
    )
    for data in corrupted:
        with pytest.raises(InvalidPayloadError):
            decode_payload(request, data)

    monkeypatch.setattr(ball, "PAYLOAD_VERSION", ball.PAYLOAD_VERSION + 1)
    with pytest.raises(InvalidPayloadError):
        decode_payload(request, payload)


def test_cache_key_ignores_frame_offset_but_tracks_everything_else(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    base = _request(37, 50, frame_offset=30)
    assert cache_key(base) == cache_key(_request(37, 50))
    others = (
        replace(base, video_sha256="e" * 64),
        replace(base, start_frame=38),
        replace(base, end_frame=51),
        replace(base, models={ball.BALL: "other"}),
        replace(base, method_version=2),
    )
    keys = {cache_key(base), *(cache_key(r) for r in others)}
    assert len(keys) == len(others) + 1

    monkeypatch.setattr(ball, "PAYLOAD_VERSION", ball.PAYLOAD_VERSION + 1)
    assert cache_key(base) not in keys


def test_local_and_cloud_give_identical_payload_bytes(tmp_path: Path) -> None:
    whole = tmp_path / "whole.mp4"
    _write_numbered_video(whole, 0, 59)
    cut = tmp_path / "cut.mp4"
    _write_numbered_video(cut, 30, 59)
    store = FakeObjectStore()
    platform = FakeComputePlatform(store, _FrameNumberBackend(), ball_backend=_FrameNumberBall())
    store.put("footage/cut", cut.read_bytes())

    job = platform.submit(_request(37, 50, frame_offset=30), "footage/cut")
    platform.advance()
    platform.advance()

    assert platform.poll(job).state is JobState.SUCCEEDED
    local = run_vision_task(_request(37, 50), whole, backend=_FrameNumberBall())
    assert platform.fetch(job) == local


class _NoVisionBackend:
    device = DeviceKind.CPU
    detector_model = "d"
    pose_model = "p"

    def load(self) -> None:
        pass

    def detect_batch(self, frames_bgr: Sequence[np.ndarray]) -> list[tuple[RawDetection, ...]]:
        return [() for _ in frames_bgr]


def _never(*_args: object, **_kwargs: object) -> None:
    raise AssertionError("loaded the other Task Kind's weights")


def test_a_player_batch_never_loads_ball_weights(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for name in ("shared_backend", "ensure_weights", "load_checkpoint"):
        monkeypatch.setattr(ball, name, _never)
    monkeypatch.setattr(ball.WasbBallBackend, "load", _never)
    monkeypatch.setattr(player_layer1, "shared_backend", lambda *_args: _NoVisionBackend())
    video = tmp_path / "whole.mp4"
    _write_numbered_video(video, 0, 9)
    store = FakeObjectStore()
    store.put("clip", video.read_bytes())
    request = player_layer1_request(
        "f" * 64, 0, 8, stride=4, detector_model="d", pose_model="p", method_version=2
    )

    result = run_stored_task(store, request, "clip")

    assert store.exists(result.result_key)


def test_a_ball_batch_never_loads_player_weights(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(player_layer1, "shared_backend", _never)
    monkeypatch.setattr(player_vision.TorchVisionBackend, "load", _never)
    fake = _FrameNumberBall()
    monkeypatch.setattr(ball, "shared_backend", lambda *_args: fake)
    video = tmp_path / "whole.mp4"
    _write_numbered_video(video, 0, 9)
    store = FakeObjectStore()
    store.put("clip", video.read_bytes())

    result = run_stored_task(store, _request(0, 8), "clip")

    assert fake.loads == 1
    assert decode_payload(_request(0, 8), store.get(result.result_key)).points[1] is not None


# --- The WASB-SBDT model -----------------------------------------------------------------------


def test_hrnet_matches_the_wasb_tennis_checkpoint_layout() -> None:
    """Key count, sizes and shapes as read from the published checkpoint with torch.load."""
    net = WasbHRNet()
    state = net.state_dict()

    assert len(state) == 428
    assert sum(t.numel() for t in state.values()) == 1_488_250
    shapes = {
        "conv1.weight": (64, 9, 3, 3),
        "conv2.weight": (64, 64, 3, 3),
        "layer1.0.downsample.0.weight": (128, 64, 1, 1),
        "layer1.0.conv3.weight": (128, 32, 1, 1),
        "transition1.0.0.weight": (16, 128, 3, 3),
        "transition1.1.0.0.weight": (32, 128, 3, 3),
        "transition2.2.0.0.weight": (64, 32, 3, 3),
        "transition3.3.0.0.weight": (128, 64, 3, 3),
        "stage2.0.branches.1.1.conv2.weight": (32, 32, 3, 3),
        "stage2.0.fuse_layers.0.1.0.weight": (16, 32, 1, 1),
        "stage2.0.fuse_layers.1.0.0.0.weight": (32, 16, 3, 3),
        "stage3.0.fuse_layers.2.0.1.0.weight": (64, 16, 3, 3),
        "stage4.0.fuse_layers.3.0.2.0.weight": (128, 16, 3, 3),
        "final_layers.0.weight": (3, 16, 1, 1),
        "final_layers.0.bias": (3,),
    }
    assert {key: tuple(state[key].shape) for key in shapes} == shapes

    net.eval()
    with torch.inference_mode():
        assert net(torch.randn(1, 9, 288, 512)).shape == (1, 3, 288, 512)


def _checkpoint(path: Path, net: WasbHRNet, *, prefix: str) -> str:
    torch.save(
        {"model_state_dict": {prefix + key: value for key, value in net.state_dict().items()}},
        path,
    )
    return hashlib.sha256(path.read_bytes()).hexdigest()


@pytest.mark.parametrize("prefix", ["", "module."])
def test_weights_download_once_verify_their_sha256_and_load_strictly(
    tmp_path: Path, prefix: str
) -> None:
    source = tmp_path / "published.pth.tar"
    published = WasbHRNet()  # Randomly initialised, so unlike any other instance.
    weights = BallWeights(
        source=PublicUrl("https://weights.invalid/w"),
        filename="w.pth.tar",
        sha256=_checkpoint(source, published, prefix=prefix),
        threshold=0.5,
    )
    downloads: list[WeightsSource] = []

    def download(source_of_weights: WeightsSource, dest: Path) -> None:
        downloads.append(source_of_weights)
        shutil.copyfile(source, dest)

    cache = tmp_path / "models"
    path = ensure_weights(weights, cache, fetch=download)
    assert path == cache / "ball" / "w.pth.tar"
    assert ensure_weights(weights, cache, fetch=_never) == path
    assert downloads == [weights.source]

    loaded = WasbHRNet()
    load_checkpoint(loaded, path, "cpu")
    for key, value in published.state_dict().items():
        assert torch.equal(loaded.state_dict()[key], value), key


def test_weights_with_the_wrong_sha256_never_reach_the_cache(tmp_path: Path) -> None:
    source = tmp_path / "tampered.pth.tar"
    _checkpoint(source, WasbHRNet(), prefix="")
    weights = BallWeights(PublicUrl("https://weights.invalid/w"), "w.pth.tar", "0" * 64, 0.5)
    cache = tmp_path / "models"

    def download(_source: WeightsSource, dest: Path) -> None:
        shutil.copyfile(source, dest)

    with pytest.raises(PlayerTrackingError, match="sha256"):
        ensure_weights(weights, cache, fetch=download)

    assert list((cache / "ball").iterdir()) == []


def test_private_weights_come_from_r2_and_are_checked(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = FakeObjectStore()
    key = "ball-training/abc/weights.pth"
    store.put(key, b"trained")
    monkeypatch.setattr("pb_tokei.cloud.r2.R2ObjectStore.from_settings", lambda: store)
    sha = hashlib.sha256(b"trained").hexdigest()
    cache = tmp_path / "models"

    path = ensure_weights(BallWeights(PrivateR2(key), "p.pth", sha, 0.4), cache)
    assert path.read_bytes() == b"trained"
    with pytest.raises(PlayerTrackingError, match="sha256"):
        ensure_weights(BallWeights(PrivateR2(key), "q.pth", "0" * 64, 0.4), cache)
    with pytest.raises(PlayerTrackingError, match="from R2"):
        ensure_weights(BallWeights(PrivateR2("missing"), "r.pth", sha, 0.4), cache)
    assert sorted(p.name for p in (cache / "ball").iterdir()) == ["p.pth"]


def test_weights_need_an_https_url_and_a_threshold_between_0_and_1() -> None:
    with pytest.raises(ValueError, match="HTTPS"):
        PublicUrl("http://weights.invalid/w")
    with pytest.raises(ValueError, match="between 0 and 1"):
        BallWeights(PrivateR2("k"), "w.pth", "0" * 64, 1.0)


def test_heatmap_candidates_map_pixel_centres_back_to_the_original_frame() -> None:
    heatmap = np.zeros((288, 512), np.float32)
    heatmap[100, 200] = 0.9

    # A 512x288 frame is the model input as is: pixel (200, 100) has its centre at 200.5, 100.5.
    assert _tuples(heatmap_candidates(heatmap, 512, 288)) == [
        (200.5 / 512, 100.5 / 288, pytest.approx(0.9))
    ]
    # A 1920x1080 frame is scaled by 512/1920 about its centre.
    x, y = (200 - 256) * 3.75 + 960, (100 - 144) * 3.75 + 540
    (point,) = heatmap_candidates(heatmap, 1920, 1080)
    assert (point.x, point.y) == pytest.approx(((x + 0.5) / 1920, (y + 0.5) / 1080))

    # A detection exceeds the threshold; equalling it is not enough.
    assert ball.detection((BallPoint(0.5, 0.5, 0.5),), 0.5) is None
    assert ball.detection((BallPoint(0.5, 0.5, 0.5),), 0.45) == BallPoint(0.5, 0.5, 0.5)


def test_heatmap_candidates_are_the_highest_separate_peaks_above_the_floor() -> None:
    heatmap = np.zeros((288, 512), np.float32)
    heatmap[100, 200] = 0.9
    heatmap[100, 208] = 0.8  # Within the first peak's 8 px: its shoulder.
    heatmap[100, 209] = 0.6
    heatmap[0, 511] = 0.04  # Below the floor.
    before = heatmap.copy()

    peaks = heatmap_candidates(heatmap, 512, 288)

    assert [round(p.x * 512 - 0.5) for p in peaks] == [200, 209]
    assert [p.confidence for p in peaks] == pytest.approx([0.9, 0.6])
    np.testing.assert_array_equal(heatmap, before)
    assert heatmap_candidates(np.zeros((288, 512), np.float32), 512, 288) == ()
    heatmap[::40, ::40] = 0.7
    assert len(heatmap_candidates(heatmap, 512, 288)) == ball.MAX_CANDIDATES


def _blob(x: float, y: float, height: float = 0.9) -> np.ndarray:
    """A smooth heatmap peak centred on heatmap position (x, y)."""
    rows, cols = np.mgrid[0:288, 0:512]
    return (height * np.exp(-((cols - x) ** 2 + (rows - y) ** 2) / (2 * 2.5**2))).astype(np.float32)


@pytest.mark.parametrize(("x", "y"), [(200.0, 100.0), (200.4, 99.7), (199.75, 100.25)])
def test_a_smooth_peak_is_placed_to_a_fraction_of_a_pixel(x: float, y: float) -> None:
    (point,) = heatmap_candidates(_blob(x, y), 512, 288)

    assert (point.x * 512 - 0.5, point.y * 288 - 0.5) == pytest.approx((x, y), abs=0.1)


def test_a_flat_topped_peak_is_placed_at_its_middle() -> None:
    heatmap = np.zeros((288, 512), np.float32)
    heatmap[100:103, 200:204] = 0.9

    (point,) = heatmap_candidates(heatmap, 512, 288)

    assert (point.x * 512 - 0.5, point.y * 288 - 0.5) == pytest.approx((201.5, 101))


def test_a_nearby_peak_does_not_pull_another_off_its_place() -> None:
    peaks = heatmap_candidates(np.maximum(_blob(200, 100), _blob(212, 100, 0.5)), 512, 288)

    assert [p.x * 512 - 0.5 for p in peaks[:2]] == pytest.approx([200, 212], abs=0.1)


def test_a_peak_in_the_corner_stays_in_the_frame() -> None:
    (point,) = heatmap_candidates(_blob(0, 287), 512, 288)

    assert 0 <= point.x * 512 - 0.5 <= 1.5
    assert 285.5 <= point.y * 288 - 0.5 <= 287


def test_preprocessing_stacks_three_normalised_rgb_frames_oldest_first() -> None:
    frames = [np.zeros((1080, 1920, 3), np.uint8) for _ in range(3)]
    frames[0][..., 2] = 255  # Red in BGR.
    frames[2][..., 0] = 255  # Blue in BGR.

    window = preprocess_window(frames)

    assert window.shape == (9, 288, 512)
    assert window.dtype == np.float32
    mean, std = np.array([0.485, 0.456, 0.406]), np.array([0.229, 0.224, 0.225])
    on, off = (1 - mean) / std, -mean / std
    centre = window[:, 144, 256]
    assert centre[0:3] == pytest.approx([on[0], off[1], off[2]], abs=1e-5)
    assert centre[3:6] == pytest.approx(off, abs=1e-5)
    assert centre[6:9] == pytest.approx([off[0], off[1], on[2]], abs=1e-5)


# --- Running it: the app and the CLI -----------------------------------------------------------

LOCAL = "http://127.0.0.1"
MAIN_SEGMENT = PlaySegment(0, 16, CameraView.MAIN)
SIDELINE_SEGMENT = PlaySegment(20, 36, CameraView.SIDELINE)


def _ball_match(tmp_path: Path) -> tuple[Path, MatchId, Path]:
    """A Match with one Main View and one Sideline Play Segment and no Calibration."""
    db, match_id, _roster, conv = _setup_api_match(tmp_path)
    with RallyLog.open(db) as log:
        log.replace_calibrations(match_id, CameraView.MAIN, ())
        log.replace_play_segments(match_id, (MAIN_SEGMENT, SIDELINE_SEGMENT))
    return db, match_id, conv


def test_http_tracks_the_ball_on_main_and_sideline_play_segments_without_a_calibration(
    tmp_path: Path,
) -> None:
    db, match_id, _conv = _ball_match(tmp_path)
    fake = _FrameNumberBall()
    static = tmp_path / "static"
    static.mkdir()
    app = create_app(
        db,
        static_dir=static,
        player_backend_factory=lambda _pref: _NoVisionBackend(),
        ball_backend_factory=lambda _pref: fake,
    )
    url = f"/api/matches/{match_id}/player-tracking"

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        sideline = {"start_frame": 20, "end_frame": 36, "camera_view": "sideline"}
        only_sideline = client.post(
            f"{url}/track", json={"task_kind": "ball", "segments": [sideline], "wait": True}
        )
        assert only_sideline.status_code == 200
        assert [
            (s["start_frame"], s["camera_view"], s["status"])
            for s in only_sideline.json()["ball_spans"]
        ] == [(0, "main", "pending"), (20, "sideline", "done")]

        status = client.post(f"{url}/track", json={"task_kind": "ball", "wait": True}).json()

    assert [(s["start_frame"], s["camera_view"], s["status"]) for s in status["ball_spans"]] == [
        (0, "main", "done"),
        (20, "sideline", "done"),
    ]
    assert status["tracked_segments"] == 0
    assert len(fake.windows) == 12


class _GatedFrameNumberBall(_FrameNumberBall):
    """Holds every batch of windows until released."""

    def __init__(self) -> None:
        super().__init__()
        self.started = threading.Event()
        self.release = threading.Event()

    def detect_windows(self, windows: Sequence[Sequence[np.ndarray]]) -> list[list[Candidates]]:
        self.started.set()
        assert self.release.wait(timeout=10)
        return super().detect_windows(windows)


def test_http_tracks_the_listed_play_segments_with_the_playhead_one_first(
    tmp_path: Path,
) -> None:
    db, match_id, _conv = _ball_match(tmp_path)
    first, middle, last = (PlaySegment(start, start + 9, CameraView.MAIN) for start in (0, 12, 24))
    sideline = PlaySegment(35, 39, CameraView.SIDELINE)
    with RallyLog.open(db) as log:
        log.replace_play_segments(match_id, (first, middle, last, sideline))
    fake = _GatedFrameNumberBall()
    static = tmp_path / "static"
    static.mkdir()
    app = create_app(
        db,
        static_dir=static,
        player_backend_factory=lambda _pref: _NoVisionBackend(),
        ball_backend_factory=lambda _pref: fake,
    )
    url = f"/api/matches/{match_id}/player-tracking"

    def body(segment: PlaySegment) -> dict[str, object]:
        return {
            "start_frame": segment.start_frame,
            "end_frame": segment.end_frame,
            "camera_view": segment.camera_view.value,
        }

    listed = {"task_kind": "ball", "segments": [body(first), body(sideline)]}
    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        for segments, detail in (
            ([], "at least one"),
            ([body(first), {**body(last), "end_frame": 34}], "has changed"),
        ):
            refused = client.post(f"{url}/track", json={"task_kind": "ball", "segments": segments})
            assert refused.status_code == 422
            assert detail in refused.json()["detail"]
        assert client.get(url).json()["queue"] == []

        estimate = client.post(f"{url}/cloud-estimate", json=listed).json()
        assert (estimate["segment_count"], estimate["frames"]) == (2, 15)

        try:
            client.post(f"{url}/track", json={**listed, "priority_frame": 37})
            assert fake.started.wait(timeout=10)
            status = client.get(url).json()
            assert [
                (item["start_frame"], item["camera_view"], item["status"])
                for item in status["queue"]
            ] == [
                (35, "sideline", "running"),
                (0, "main", "queued"),
            ]
            assert [
                (span["start_frame"], span["camera_view"], span["status"])
                for span in status["ball_spans"]
            ] == [
                (0, "main", "queued"),
                (12, "main", "pending"),
                (24, "main", "pending"),
                (35, "sideline", "running"),
            ]
        finally:
            fake.release.set()
        done = client.post(f"{url}/track", json={**listed, "wait": True}).json()

    assert [
        (span["start_frame"], span["camera_view"], span["status"]) for span in done["ball_spans"]
    ] == [
        (0, "main", "done"),
        (12, "main", "pending"),
        (24, "main", "pending"),
        (35, "sideline", "done"),
    ]


def test_cli_track_ball_tracks_main_and_sideline_play_segments_and_skips_camera_motion(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    db, match_id, conv = _ball_match(tmp_path)
    fake = _FrameNumberBall()

    assert main(["track", str(match_id), "--db", str(db), "--ball"], ball_backend=fake) == 0

    assert "Tracked the ball on 2 Play Segments (34 frames) on CPU" in capsys.readouterr().out
    cache = BallTrackingCache(default_ball_cache_dir(db), model=ball.DEFAULT_BALL_MODEL_ID)
    assert cache.has(video_sha256(conv), MAIN_SEGMENT)
    assert cache.has(video_sha256(conv), SIDELINE_SEGMENT)
    assert not default_cache_dir(db).exists()  # No Camera Motion ran.
    windows = len(fake.windows)
    assert main(["track", str(match_id), "--db", str(db), "--ball"], ball_backend=fake) == 0
    assert len(fake.windows) == windows  # Cached: nothing ran again.

    with RallyLog.open(db) as log:
        log.replace_play_segments(match_id, (SIDELINE_SEGMENT,))
    assert main(["track", str(match_id), "--db", str(db), "--ball"], ball_backend=fake) == 0
    assert "Tracked the ball on 1 Play Segment (17 frames) on CPU" in capsys.readouterr().out

    monkeypatch.setattr(ball_tracking, "BALL_TRACKABLE_VIEWS", frozenset({CameraView.MAIN}))
    assert main(["track", str(match_id), "--db", str(db), "--ball"], ball_backend=fake) == 1
    assert "no Main View or Sideline View Play Segments" in capsys.readouterr().err


PICKLEBALL = "wasb-sbdt/pickleball-test"


@pytest.fixture
def two_ball_models(monkeypatch: pytest.MonkeyPatch) -> BallWeights:
    """The registry with a second, private ball model beside the tennis one."""
    weights = BallWeights(PrivateR2("ball-training/abc/weights.pth"), "p.pth", "a" * 64, 0.3)
    monkeypatch.setattr(ball, "BALL_WEIGHTS", {**ball.BALL_WEIGHTS, PICKLEBALL: weights})
    return weights


def test_track_caches_points_under_the_chosen_or_overridden_ball_model(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], two_ball_models: BallWeights
) -> None:
    db, match_id, conv = _ball_match(tmp_path)
    fake = _FrameNumberBall()
    track = ["track", str(match_id), "--db", str(db), "--ball"]

    def cached(model: str) -> bool:
        cache = BallTrackingCache(default_ball_cache_dir(db), model=model)
        return cache.has(video_sha256(conv), MAIN_SEGMENT)

    assert main(["ball-model", "use", PICKLEBALL]) == 0
    assert main(track, ball_backend=fake) == 0
    assert cached(PICKLEBALL)
    assert not cached(ball.DEFAULT_BALL_MODEL_ID)
    assert main([*track, "--ball-model", ball.DEFAULT_BALL_MODEL_ID], ball_backend=fake) == 0
    assert cached(ball.DEFAULT_BALL_MODEL_ID)
    capsys.readouterr()
    assert main([*track, "--ball-model", "nope"], ball_backend=fake) == 1
    assert "Unknown ball model 'nope'" in capsys.readouterr().err


def test_the_chosen_ball_model_is_saved_and_listed(
    capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    default, tennis = ball.DEFAULT_BALL_MODEL_ID, ball.TENNIS_MODEL_ID
    assert active_ball_model() == default
    assert main(["ball-model", "list"]) == 0
    assert capsys.readouterr().out.splitlines() == [
        "  tracknetv3/pickleball-v1  threshold 0.25",
        "  tracknetv3/pickleball-v2  threshold 0.20",
        "  tracknetv3/pickleball-v2-overlap  threshold 0.20",
        "  tracknetv3/pickleball-v3-overlap  threshold 0.25",
        f"* {default}  threshold 0.30 (chosen, default)",
        f"  {tennis}  threshold 0.50",
    ]
    assert main(["ball-model", "use", "nope"]) == 1
    assert "Unknown ball model 'nope'" in capsys.readouterr().err
    assert main(["ball-model", "use", tennis]) == 0
    assert active_ball_model() == tennis
    capsys.readouterr()
    assert main(["ball-model", "list"]) == 0
    assert capsys.readouterr().out.splitlines() == [
        "  tracknetv3/pickleball-v1  threshold 0.25",
        "  tracknetv3/pickleball-v2  threshold 0.20",
        "  tracknetv3/pickleball-v2-overlap  threshold 0.20",
        "  tracknetv3/pickleball-v3-overlap  threshold 0.25",
        f"  {default}  threshold 0.30 (default)",
        f"* {tennis}  threshold 0.50 (chosen)",
    ]

    monkeypatch.setattr(ball, "BALL_WEIGHTS", {default: ball.BALL_WEIGHTS[default]})
    with pytest.raises(UnknownBallModelError, match="ball-model use"):
        active_ball_model()
    assert main(["ball-model", "list"]) == 1
    assert "not known to this version" in capsys.readouterr().err


def test_detection_uses_each_ball_models_own_threshold(two_ball_models) -> None:
    def net(batch: torch.Tensor) -> torch.Tensor:
        logits = torch.full((len(batch), 3, 288, 512), -10.0)
        logits[:, :, 100, 200] = math.log(0.4 / 0.6)
        return logits

    window = [np.zeros((288, 512, 3), np.uint8)] * 3
    found = {}
    for model in (ball.TENNIS_MODEL_ID, PICKLEBALL):
        backend = WasbBallBackend(device="cpu", model=model)
        backend._net = net
        found[model] = backend.detect_windows([window])[0]
        assert backend.threshold == ball.BALL_WEIGHTS[model].threshold
    # Both keep the peak for Layer 2; the threshold decides whether it is a detection.
    for candidates in found.values():
        assert [[p.confidence for p in frame] for frame in candidates] == [[pytest.approx(0.4)]] * 3
    detected = {
        model: ball.detection(candidates[0], ball.BALL_WEIGHTS[model].threshold)
        for model, candidates in found.items()
    }
    assert detected == {ball.TENNIS_MODEL_ID: None, PICKLEBALL: found[PICKLEBALL][0][0]}
    with pytest.raises(UnknownBallModelError):
        WasbBallBackend(device="cpu", model="nope")


def test_track_builds_the_ball_backend_for_the_chosen_or_overridden_model(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, two_ball_models: BallWeights
) -> None:
    db, match_id, _conv = _ball_match(tmp_path)
    built: list[str] = []

    def backend(*, device: str, model: str, model_cache_dir=None) -> _FrameNumberBall:
        built.append(model)
        return _FrameNumberBall()

    monkeypatch.setattr(ball, "WasbBallBackend", backend)
    track = ["track", str(match_id), "--db", str(db), "--ball"]
    assert main(track) == 0
    assert main(["ball-model", "use", PICKLEBALL]) == 0
    assert main(track) == 0
    assert main([*track, "--ball-model", ball.TENNIS_MODEL_ID]) == 0
    assert built == [ball.DEFAULT_BALL_MODEL_ID, PICKLEBALL, ball.TENNIS_MODEL_ID]
    with pytest.raises(SystemExit) as exit_info:
        main(["track", str(match_id), "--db", str(db), "--ball-model", PICKLEBALL])
    assert exit_info.value.code == 2


def test_annotate_tracks_with_the_default_when_the_saved_ball_model_is_unknown(
    tmp_path: Path, isolate_state_dir: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    isolate_state_dir.mkdir(parents=True, exist_ok=True)
    (isolate_state_dir / ball.BALL_MODEL_FILE).write_text('{"model": "wasb-sbdt/gone"}\n')
    db, match_id, _conv = _ball_match(tmp_path)
    static = tmp_path / "static"
    static.mkdir()
    app = create_app(
        db,
        static_dir=static,
        player_backend_factory=lambda _pref: _NoVisionBackend(),
        ball_backend_factory=lambda _pref: _FrameNumberBall(),
    )
    url = f"/api/matches/{match_id}/player-tracking/track"
    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        status = client.post(url, json={"task_kind": "ball", "wait": True})
    assert status.status_code == 200
    assert {s["status"] for s in status.json()["ball_spans"]} == {"done"}
    assert f"Using {ball.DEFAULT_BALL_MODEL_ID}." in capsys.readouterr().err
    cache = BallTrackingCache(default_ball_cache_dir(db), model=ball.DEFAULT_BALL_MODEL_ID)
    assert cache.has(video_sha256(_conv), MAIN_SEGMENT)


def _moving_segment(
    start: int,
    length: int,
    *,
    overrides: dict[int, BallPoint | None] | None = None,
    x0: float = 0.1,
    dx: float = 0.02,
    y0: float = 0.5,
    dy: float = 0.0,
    confidence: float = 0.9,
) -> SegmentBall:
    pts: list[BallPoint | None] = []
    for i in range(length):
        frame = start + i
        if overrides is not None and frame in overrides:
            pts.append(overrides[frame])
        else:
            pts.append(BallPoint(x0 + dx * i, y0 + dy * i, confidence))
    return SegmentBall(start, start + length - 1, "fake-ball", tuple(pts), DeviceKind.CPU)


def test_layer2_links_smooth_motion_and_sharp_bounce_turns() -> None:
    xs = [0.20, 0.24, 0.28, 0.32, 0.36, 0.32, 0.28, 0.24, 0.20, 0.16]
    ys = [0.40, 0.44, 0.48, 0.52, 0.56, 0.51, 0.46, 0.41, 0.36, 0.31]
    seg = SegmentBall(
        10,
        19,
        "fake-ball",
        tuple(BallPoint(x, y, 0.85) for x, y in zip(xs, ys, strict=True)),
        DeviceKind.CPU,
    )

    solved = solve_segment_ball(seg)

    assert solved.point_at(9) is None
    assert solved.point_at(20) is None
    for i, (x, y) in enumerate(zip(xs, ys, strict=True)):
        pt = solved.point_at(10 + i)
        assert pt is not None
        assert (pt.x, pt.y, pt.confidence) == pytest.approx((x, y, 0.85))
        assert pt.interpolated is False
        assert pt.court_point is None
        assert pt.track_id == 1


def test_layer2_rejects_static_runs_static_tails_and_recurring_static_decoys() -> None:
    jitter = [0.002 * ((i % 3) - 1) for i in range(STATIC_MIN_SPAN_FRAMES + 5)]
    static_only = SegmentBall(
        0,
        len(jitter) - 1,
        "fake-ball",
        tuple(BallPoint(0.5 + d, 0.5 - d, 0.9) for d in jitter),
        DeviceKind.CPU,
    )
    solved_static = solve_segment_ball(static_only)
    assert all(p is None for p in solved_static.points)

    pts: list[BallPoint | None] = [BallPoint(0.10 + 0.03 * i, 0.50, 0.9) for i in range(8)]
    pts.extend(
        BallPoint(0.35 + 0.001 * (i % 2), 0.50, 0.9) for i in range(STATIC_MIN_SPAN_FRAMES + 2)
    )
    solved_tail = solve_segment_ball(
        SegmentBall(0, len(pts) - 1, "fake-ball", tuple(pts), DeviceKind.CPU)
    )
    for f in range(8):
        pt = solved_tail.point_at(f)
        assert pt is not None and pt.track_id == 1
    for f in range(8, len(pts)):
        assert solved_tail.point_at(f) is None

    total_frames = 85
    decoy_pts: list[BallPoint | None] = [None] * total_frames
    for burst_start in (0, 20, 40, 60):
        for offset in range(MIN_TRACK_DETECTIONS):
            decoy_pts[burst_start + offset] = BallPoint(0.80 + 0.001 * offset, 0.20, 0.95)
    for i in range(6):
        decoy_pts[72 + i] = BallPoint(0.20 + 0.03 * i, 0.60, 0.85)
    solved_decoy = solve_segment_ball(
        SegmentBall(0, total_frames - 1, "fake-ball", tuple(decoy_pts), DeviceKind.CPU)
    )
    for f in range(72):
        assert solved_decoy.point_at(f) is None
    for f in range(72, 78):
        pt = solved_decoy.point_at(f)
        assert pt is not None and pt.track_id == 1

    short_hover_len = STATIC_MIN_DETECTIONS - 1
    assert short_hover_len < STATIC_MIN_SPAN_FRAMES
    hover = SegmentBall(
        0,
        short_hover_len - 1,
        "fake-ball",
        tuple(BallPoint(0.45, 0.45, 0.8) for _ in range(short_hover_len)),
        DeviceKind.CPU,
    )
    solved_hover = solve_segment_ball(hover)
    assert all(p is not None and p.track_id == 1 for p in solved_hover.points)


def test_layer2_rejects_teleportation_flickers_and_splits_impossible_jumps() -> None:
    overrides: dict[int, BallPoint | None] = {
        0: BallPoint(0.95, 0.95, 0.99),
        1: None,
        6: BallPoint(0.92, 0.10, 0.99),
        11: BallPoint(0.88, 0.88, 0.95),
        12: BallPoint(0.89, 0.88, 0.95),
        17: None,
        18: BallPoint(0.05, 0.95, 0.95),
        19: BallPoint(0.06, 0.95, 0.95),
    }
    seg = _moving_segment(0, 20, overrides=overrides, x0=0.10, dx=0.02, y0=0.50, confidence=0.8)
    solved = solve_segment_ball(seg)

    assert solved.point_at(0) is None
    assert solved.point_at(1) is None
    assert solved.point_at(17) is None
    assert solved.point_at(18) is None
    assert solved.point_at(19) is None

    for f in range(2, 17):
        pt = solved.point_at(f)
        assert pt is not None
        assert pt.track_id == 1
        assert pt.x == pytest.approx(0.10 + 0.02 * f)
        assert pt.y == pytest.approx(0.50)
        assert pt.interpolated is (f in {6, 11, 12})

    two_tracks_pts: list[BallPoint | None] = [
        *[BallPoint(0.10 + 0.02 * i, 0.40, 0.9) for i in range(5)],
        *[BallPoint(0.75 + 0.02 * i, 0.60, 0.9) for i in range(5)],
    ]
    solved_split = solve_segment_ball(
        SegmentBall(0, 9, "fake-ball", tuple(two_tracks_pts), DeviceKind.CPU)
    )
    t1 = [solved_split.point_at(f) for f in range(5)]
    t2 = [solved_split.point_at(f) for f in range(5, 10)]
    assert all(p is not None and p.track_id == 1 and not p.interpolated for p in t1)
    assert all(p is not None and p.track_id == 2 and not p.interpolated for p in t2)


def test_layer2_prefers_linear_prediction_when_two_active_tracks_pass_gate() -> None:
    pts: tuple[BallPoint | None, ...] = (
        BallPoint(0.10, 0.50, 0.9),
        BallPoint(0.15, 0.50, 0.9),
        BallPoint(0.27, 0.50, 0.9),
        BallPoint(0.25, 0.50, 0.9),
        BallPoint(0.30, 0.50, 0.9),
    )
    solved = solve_segment_ball(SegmentBall(0, 4, "fake-ball", pts, DeviceKind.CPU))

    f2 = solved.point_at(2)
    assert f2 is not None
    assert f2.interpolated is True
    assert f2.x == pytest.approx(0.20)
    assert f2.track_id == 1
    f3 = solved.point_at(3)
    assert f3 is not None and f3.interpolated is False and f3.x == pytest.approx(0.25)


def test_layer2_gap_interpolation_respects_max_gap_and_never_extrapolates() -> None:
    gap_ok_start = 5
    gap_too_long_start = 15
    total = 28
    pts: list[BallPoint | None] = [None] * total
    for i, f in enumerate(range(2, 5)):
        pts[f] = BallPoint(0.10 + 0.01 * i, 0.40 + 0.005 * i, 0.60 + 0.05 * i)
    for f in range(gap_ok_start + MAX_GAP_FRAMES, gap_too_long_start):
        i = f - 2
        pts[f] = BallPoint(0.10 + 0.01 * i, 0.40 + 0.005 * i, 0.60 + 0.02 * i)
    for f in range(gap_too_long_start + MAX_GAP_FRAMES + 1, 26):
        i = f - 2
        pts[f] = BallPoint(0.10 + 0.01 * i, 0.40 + 0.005 * i, 0.90)

    seg = SegmentBall(0, total - 1, "fake-ball", tuple(pts), DeviceKind.CPU)
    cal = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))
    mapping = CourtMapping((PlaySegment(0, total - 1, CameraView.MAIN),), (cal,))
    solved = solve_segment_ball(seg, mapping)

    for f in (0, 1, 26, 27):
        assert solved.point_at(f) is None

    p4 = pts[4]
    p10 = pts[10]
    assert p4 is not None and p10 is not None
    for step in range(1, MAX_GAP_FRAMES + 1):
        f = 4 + step
        alpha = step / (MAX_GAP_FRAMES + 1)
        pt = solved.point_at(f)
        assert pt is not None
        assert pt.interpolated is True
        assert pt.track_id == 1
        assert pt.x == pytest.approx(p4.x + alpha * (p10.x - p4.x))
        assert pt.y == pytest.approx(p4.y + alpha * (p10.y - p4.y))
        assert pt.confidence == pytest.approx(
            p4.confidence + alpha * (p10.confidence - p4.confidence)
        )
        hom = mapping.at(f)
        assert hom is not None
        expected_court = hom.to_court(ImagePoint(pt.x, pt.y))
        assert expected_court is not None and pt.court_point is not None
        assert (pt.court_point.x, pt.court_point.y) == pytest.approx(
            (expected_court.x, expected_court.y)
        )

    for f in range(gap_too_long_start, gap_too_long_start + MAX_GAP_FRAMES + 1):
        assert solved.point_at(f) is None
    for f in range(21, 26):
        pt = solved.point_at(f)
        assert pt is not None and pt.track_id == 2 and pt.interpolated is False


def test_layer2_resolves_overlapping_tracks_without_overwriting_winner() -> None:
    pts: list[BallPoint | None] = [None] * 16
    for f, x in ((7, 0.20), (8, 0.22), (9, 0.24), (14, 0.34)):
        pts[f] = BallPoint(x, 0.30, 0.60)
    for f, x in ((10, 0.70), (11, 0.72), (12, 0.74), (13, 0.76)):
        pts[f] = BallPoint(x, 0.70, 0.95)

    solved = solve_segment_ball(SegmentBall(0, 15, "fake-ball", tuple(pts), DeviceKind.CPU))

    for f in (7, 8, 9):
        pt = solved.point_at(f)
        assert pt is not None and pt.track_id == 1 and pt.y == pytest.approx(0.30)
    for f in (10, 11, 12, 13):
        pt = solved.point_at(f)
        assert pt is not None and pt.track_id == 2 and pt.y == pytest.approx(0.70)
        assert pt.interpolated is False
    assert solved.point_at(14) is None


def test_layer2_projects_through_lens_distortion_and_handles_above_horizon() -> None:
    play_seg = PlaySegment(0, 8, CameraView.MAIN)
    cal = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))
    n = play_seg.end_frame - play_seg.start_frame + 1
    lens = Lens(k1=-0.12, aspect=16.0 / 9.0)
    motion = CameraMotion(
        (
            SpanMotion(
                start_frame=0,
                end_frame=8,
                camera_view=CameraView.MAIN,
                calibration_effective_from=0,
                calibration_reference_frame=0,
                mapped=np.ones(n, dtype=np.bool_),
                matrices=np.repeat(np.eye(3, dtype=np.float64)[None, :, :], n, axis=0),
                line_error_ft=np.zeros(n, dtype=np.float32),
                lens=lens,
            ),
        )
    )
    mapping_with_lens = CourtMapping((play_seg,), (cal,), camera_motion=motion)
    mapping_no_lens = CourtMapping((play_seg,), (cal,))

    seg = _moving_segment(
        0,
        n,
        overrides={4: None},
        x0=0.12,
        dx=0.02,
        y0=0.72,
        dy=0.01,
        confidence=0.9,
    )
    solved_lens = solve_segment_ball(seg, mapping_with_lens)
    solved_plain = solve_segment_ball(seg, mapping_no_lens)

    for f in range(n):
        pt_lens = solved_lens.point_at(f)
        pt_plain = solved_plain.point_at(f)
        assert pt_lens is not None and pt_plain is not None
        assert pt_lens.court_point is not None and pt_plain.court_point is not None
        hom = mapping_with_lens.at(f)
        assert hom is not None
        expected = hom.to_court(ImagePoint(pt_lens.x, pt_lens.y))
        assert expected is not None
        assert (pt_lens.court_point.x, pt_lens.court_point.y) == pytest.approx(
            (expected.x, expected.y)
        )
        assert (
            math.hypot(
                pt_lens.court_point.x - pt_plain.court_point.x,
                pt_lens.court_point.y - pt_plain.court_point.y,
            )
            > 0.2
        )

    low_cam = Camera(position=(0, -40, 4), target=(0, 10, 2), fov=60)
    low_cal = Calibration(CameraView.MAIN, 0, 0, low_cam.placed(0))
    low_mapping = CourtMapping((play_seg,), (low_cal,))
    sky_seg = _moving_segment(0, n, x0=0.20, dx=0.03, y0=0.02, dy=0.0, confidence=0.8)
    solved_sky = solve_segment_ball(sky_seg, low_mapping)
    for f in range(n):
        pt = solved_sky.point_at(f)
        assert pt is not None
        assert pt.court_point is None


def test_layer2_cache_round_trip_corruption_rejection_and_key_invalidation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    seg = PlaySegment(10, 25, CameraView.MAIN)
    sideline_seg = PlaySegment(30, 45, CameraView.SIDELINE)
    sha = "a" * 64
    cache = BallTrackingCache(tmp_path / "ball_tracking", model="fake-ball")

    raw = _moving_segment(10, 16, overrides={14: None, 15: None}, x0=0.15, dx=0.02, y0=0.55)
    req = cache.request(sha, seg)
    cache.put(sha, seg, encode_payload(req, raw))
    l1_files = list(cache.cache_dir.glob("ball_*.npz"))
    assert len(l1_files) == 1
    l1_path = l1_files[0]
    l1_bytes_before = l1_path.read_bytes()
    l1_mtime_before = l1_path.stat().st_mtime_ns

    cal_a = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))

    assert cache.load_or_solve_segment(sha, sideline_seg, (cal_a,), None) is None
    assert (
        cache.load_or_solve_segment(sha, PlaySegment(50, 60, CameraView.MAIN), (cal_a,), None)
        is None
    )

    solved_a = cache.load_or_solve_segment(sha, seg, (cal_a,), None)
    assert solved_a is not None
    key_a = cache.layer2_key(sha, seg, (cal_a,), None)
    l2_path = cache.cache_dir / f"ball_l2_{key_a}.npz"
    assert l2_path.is_file()

    loaded = cache.get_layer2(key_a, seg)
    assert loaded is not None
    for f in range(seg.start_frame, seg.end_frame + 1):
        p_orig = solved_a.point_at(f)
        p_disk = loaded.point_at(f)
        assert (p_orig is None) == (p_disk is None)
        if p_orig is not None and p_disk is not None:
            assert (p_disk.x, p_disk.y, p_disk.confidence) == pytest.approx(
                (p_orig.x, p_orig.y, p_orig.confidence)
            )
            assert (p_disk.interpolated, p_disk.track_id) == (p_orig.interpolated, p_orig.track_id)
            assert p_orig.court_point is not None and p_disk.court_point is not None
            assert (p_disk.court_point.x, p_disk.court_point.y) == pytest.approx(
                (p_orig.court_point.x, p_orig.court_point.y)
            )

    uncal_key = cache.layer2_key(sha, seg, (), None)
    solved_uncal = cache.load_or_solve_segment(sha, seg, (), None)
    assert solved_uncal is not None
    loaded_uncal = cache.get_layer2(uncal_key, seg)
    assert loaded_uncal is not None
    for f in range(seg.start_frame, seg.end_frame + 1):
        pt = loaded_uncal.point_at(f)
        assert pt is not None and pt.court_point is None

    mixed_seg = PlaySegment(0, 3, CameraView.MAIN)
    mixed_key = "b" * 32
    mixed = SolvedBallSegment(
        0,
        3,
        (
            None,
            TrackedBallPoint(0.2, 0.4, 0.9, False, None, 1),
            TrackedBallPoint(0.3, 0.5, 0.85, True, CourtPoint(1.5, -4.25), 1),
            None,
        ),
    )
    decoded_mixed = decode_layer2(mixed_key, mixed_seg, encode_layer2(mixed_key, mixed))
    assert decoded_mixed is not None
    assert decoded_mixed.point_at(0) is None
    assert decoded_mixed.point_at(3) is None
    p1 = decoded_mixed.point_at(1)
    p2 = decoded_mixed.point_at(2)
    assert p1 is not None and p1.court_point is None and p1.interpolated is False
    assert p2 is not None and p2.court_point is not None and p2.interpolated is True
    assert (p2.court_point.x, p2.court_point.y) == pytest.approx((1.5, -4.25))

    all_none = SolvedBallSegment(0, 3, (None, None, None, None))
    decoded_empty = decode_layer2(mixed_key, mixed_seg, encode_layer2(mixed_key, all_none))
    assert decoded_empty is not None
    assert decoded_empty.points == (None, None, None, None)

    valid_bytes = encode_layer2(key_a, solved_a)
    n = seg.end_frame - seg.start_frame + 1
    corrupt_samples = (
        b"not a zip",
        valid_bytes[: len(valid_bytes) // 2],
        _repack(valid_bytes, meta=np.array(10**18, dtype=np.int64)),
        _repack(valid_bytes, found=np.ones(n - 1, dtype=np.bool_)),
        _repack(valid_bytes, found=np.ones(n, dtype=np.uint8)),
        _repack(valid_bytes, points=np.full((n, 2), 1.5, dtype=np.float32)),
        _repack(valid_bytes, confidence=np.full(n, -0.1, dtype=np.float32)),
        _repack(valid_bytes, track_id=np.zeros(n, dtype=np.int32)),
        _repack(
            valid_bytes,
            found=np.zeros(n, dtype=np.bool_),
            court_found=np.ones(n, dtype=np.bool_),
        ),
        _repack(valid_bytes, court_points=np.full((n, 2), np.inf, dtype=np.float32)),
    )
    for bad in corrupt_samples:
        assert decode_layer2(key_a, seg, bad) is None
    assert decode_layer2("different-key", seg, valid_bytes) is None
    assert decode_layer2(key_a, PlaySegment(10, 24, CameraView.MAIN), valid_bytes) is None
    assert decode_layer2(key_a, seg, valid_bytes, method_version=99) is None
    assert cache.get_layer2("../escape", seg) is None
    with pytest.raises(ValueError, match="Invalid Layer 2 cache key"):
        cache.put_layer2("../escape", solved_a)

    l2_path.write_bytes(b"corrupt")
    rebuilt = cache.load_or_solve_segment(sha, seg, (cal_a,), None)
    assert rebuilt is not None
    assert cache.get_layer2(key_a, seg) is not None

    shifted_cam = Camera(position=(4, -52, 26), target=(0, -3, 0), fov=50)
    cal_b = Calibration(CameraView.MAIN, 0, 0, shifted_cam.placed(0))
    key_b = cache.layer2_key(sha, seg, (cal_b,), None)
    assert key_b != key_a
    solved_b = cache.load_or_solve_segment(sha, seg, (cal_b,), None)
    assert solved_b is not None
    p_a = solved_a.point_at(12)
    p_b = solved_b.point_at(12)
    assert p_a is not None and p_b is not None
    assert p_a.court_point is not None and p_b.court_point is not None
    assert p_a.court_point != p_b.court_point

    span_main = SpanMotion(
        start_frame=10,
        end_frame=25,
        camera_view=CameraView.MAIN,
        calibration_effective_from=0,
        calibration_reference_frame=0,
        mapped=np.ones(n, dtype=np.bool_),
        matrices=np.repeat(np.eye(3, dtype=np.float64)[None, :, :], n, axis=0),
        line_error_ft=np.zeros(n, dtype=np.float32),
        lens=Lens(k1=-0.08, aspect=16.0 / 9.0),
    )
    span_other = SpanMotion(
        start_frame=40,
        end_frame=50,
        camera_view=CameraView.MAIN,
        calibration_effective_from=0,
        calibration_reference_frame=0,
        mapped=np.ones(11, dtype=np.bool_),
        matrices=np.repeat(np.eye(3, dtype=np.float64)[None, :, :], 11, axis=0),
        line_error_ft=np.zeros(11, dtype=np.float32),
        lens=None,
    )
    assert cache.layer2_key(sha, seg, (cal_a,), CameraMotion((span_main,))) != key_a
    assert cache.layer2_key(sha, seg, (cal_a,), CameraMotion((span_other,))) == key_a
    mid_main_cal = Calibration(CameraView.MAIN, 18, 18, shifted_cam.placed(18))
    mid_sideline_cal = Calibration(CameraView.SIDELINE, 18, 18, shifted_cam.placed(18))
    assert cache.layer2_key(sha, seg, (cal_a, mid_main_cal), None) != key_a
    assert cache.layer2_key(sha, seg, (cal_a, mid_sideline_cal), None) == key_a
    later_cal = Calibration(CameraView.MAIN, 100, 100, shifted_cam.placed(100))
    assert cache.layer2_key(sha, seg, (cal_a, later_cal), None) == key_a
    f2r = {(CameraView.MAIN, 0): {5: np.eye(3, dtype=np.float64)}}
    assert cache.layer2_key(sha, seg, (cal_a,), None, f2r) != key_a
    off_ref_placed = dict(cal_a.landmarks)
    first_lm = next(iter(off_ref_placed))
    off_ref_placed[first_lm] = replace(off_ref_placed[first_lm], frame=45)
    cal_off_ref = Calibration(CameraView.MAIN, 0, 0, off_ref_placed)
    off_ref_key = cache.layer2_key(sha, seg, (cal_off_ref,), None)
    off_ref_span_ref0 = cache.layer2_key(sha, seg, (cal_off_ref,), CameraMotion((span_other,)))
    span_other_ref40 = replace(span_other, calibration_reference_frame=40)
    off_ref_span_ref40 = cache.layer2_key(
        sha, seg, (cal_off_ref,), CameraMotion((span_other_ref40,))
    )
    assert off_ref_span_ref0 != off_ref_key
    assert off_ref_span_ref40 != off_ref_span_ref0

    with monkeypatch.context() as patched:
        patched.setattr(ball_tracking, "FIT_VERSION", ball_tracking.FIT_VERSION + 1)
        assert cache.layer2_key(sha, seg, (cal_a,), None) != key_a

    monkeypatch.setattr(
        ball_tracking, "LAYER2_PAYLOAD_VERSION", ball_tracking.LAYER2_PAYLOAD_VERSION + 1
    )
    assert ball_layer2_cache_key(seg, cache.layer1_key(sha, seg), (cal_a,), None) != key_a
    assert decode_layer2(key_a, seg, valid_bytes) is None

    assert l1_path.read_bytes() == l1_bytes_before
    assert l1_path.stat().st_mtime_ns == l1_mtime_before


def test_http_ball_tracking_frames_and_calibration_recompute_without_rerunning_layer1(
    tmp_path: Path,
) -> None:
    db, match_id, conv = _ball_match(tmp_path)
    _write_numbered_video(conv, 0, 39)
    cal_a = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))
    with RallyLog.open(db) as log:
        log.replace_calibrations(match_id, CameraView.MAIN, (cal_a,))
        log.set_match_video_sha256(match_id, video_sha256(conv))

    fake = _FrameNumberBall()
    static = tmp_path / "static"
    static.mkdir()
    app = create_app(
        db,
        static_dir=static,
        player_backend_factory=lambda _pref: _NoVisionBackend(),
        ball_backend_factory=lambda _pref: fake,
    )
    track_url = f"/api/matches/{match_id}/player-tracking/track"
    frames_url = f"/api/matches/{match_id}/ball-tracking/frames"
    cal_url = f"/api/matches/{match_id}/calibrations/main"

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        empty = client.get(frames_url, params={"start_frame": 0, "end_frame": 40})
        assert empty.status_code == 200
        assert empty.json() == {"start_frame": 0, "end_frame": 40, "frames": [], "model": None}

        assert client.get(frames_url, params={"start_frame": 10, "end_frame": 5}).status_code == 422
        assert (
            client.get(
                frames_url, params={"start_frame": 0, "end_frame": MAX_BALL_FRAME_WINDOW}
            ).status_code
            == 422
        )
        assert client.get(frames_url, params={"start_frame": -1, "end_frame": 5}).status_code == 422

        tracked = client.post(track_url, json={"task_kind": "ball", "wait": True})
        assert tracked.status_code == 200
        windows_after_l1 = len(fake.windows)
        assert windows_after_l1 == 12

        l1_files = sorted(
            p
            for p in default_ball_cache_dir(db).glob("ball_*.npz")
            if not p.name.startswith("ball_l2_")
        )
        assert len(l1_files) == 2
        l1_snapshots = [(p, p.read_bytes(), p.stat().st_mtime_ns) for p in l1_files]

        db_bytes_before = db.read_bytes()

        resp = client.get(frames_url, params={"start_frame": 0, "end_frame": 40})
        assert resp.status_code == 200
        body = resp.json()
        assert (body["start_frame"], body["end_frame"], body["model"]) == (
            0,
            40,
            ball.DEFAULT_BALL_MODEL_ID,
        )
        frames = body["frames"]
        main_frames = [f for f in frames if f["frame"] <= 16]
        sideline_frames = [f for f in frames if f["frame"] >= 20]
        assert [f["frame"] for f in main_frames] == list(range(1, 16))
        for item in main_frames:
            assert item["track_id"] == 1
            assert item["interpolated"] is (item["frame"] in {4, 8, 12})
            assert item["court_x"] is not None and item["court_y"] is not None
        assert [f["frame"] for f in sideline_frames] == list(range(21, 36))
        for item in sideline_frames:
            assert item["track_id"] == 1
            assert item["interpolated"] is (item["frame"] in {24, 28, 32})
            assert item["court_x"] is None and item["court_y"] is None
        assert db.read_bytes() == db_bytes_before

        sideline_resp = client.get(frames_url, params={"start_frame": 20, "end_frame": 36})
        assert sideline_resp.status_code == 200
        assert [f["frame"] for f in sideline_resp.json()["frames"]] == list(range(21, 36))
        gap_resp = client.get(frames_url, params={"start_frame": 17, "end_frame": 19})
        assert gap_resp.status_code == 200
        assert gap_resp.json()["frames"] == []

        shifted_cam = Camera(position=(5, -52, 26), target=(0, -3, 0), fov=50)
        placed = shifted_cam.placed(0)
        cal_payload = [
            {
                "effective_from_frame": 0,
                "reference_frame": 0,
                "landmarks": {
                    lm.value: {"x": p.x, "y": p.y, "frame": p.frame} for lm, p in placed.items()
                },
                "not_visible": [],
            }
        ]
        time.sleep(0.01)
        put_resp = client.put(cal_url, json=cal_payload)
        assert put_resp.status_code == 200

        updated = client.get(frames_url, params={"start_frame": 0, "end_frame": 16})
        assert updated.status_code == 200
        updated_frames = updated.json()["frames"]
        assert [f["frame"] for f in updated_frames] == list(range(1, 16))
        assert (updated_frames[0]["court_x"], updated_frames[0]["court_y"]) != (
            main_frames[0]["court_x"],
            main_frames[0]["court_y"],
        )
        sideline_after_main_edit = client.get(
            frames_url, params={"start_frame": 20, "end_frame": 36}
        )
        assert all(
            f["court_x"] is None and f["court_y"] is None
            for f in sideline_after_main_edit.json()["frames"]
        )
        assert len(list(default_ball_cache_dir(db).glob("ball_l2_*.npz"))) == 3

        sideline_cal_url = f"/api/matches/{match_id}/calibrations/sideline"
        sideline_placed = SIDELINE.placed(20)
        sideline_cal_payload = [
            {
                "effective_from_frame": 0,
                "reference_frame": 20,
                "landmarks": {
                    lm.value: {"x": p.x, "y": p.y, "frame": p.frame}
                    for lm, p in sideline_placed.items()
                },
                "not_visible": [],
            }
        ]
        assert client.put(sideline_cal_url, json=sideline_cal_payload).status_code == 200
        sideline_cal_frames = client.get(
            frames_url, params={"start_frame": 20, "end_frame": 36}
        ).json()["frames"]
        assert [f["frame"] for f in sideline_cal_frames] == list(range(21, 36))
        assert all(
            f["court_x"] is not None and f["court_y"] is not None for f in sideline_cal_frames
        )

        shifted_sideline = Camera(position=(-17, -5, 5.5), target=(4, 2, 0), fov=75)
        shifted_sideline_placed = shifted_sideline.placed(20)
        shifted_sideline_payload = [
            {
                "effective_from_frame": 0,
                "reference_frame": 20,
                "landmarks": {
                    lm.value: {"x": p.x, "y": p.y, "frame": p.frame}
                    for lm, p in shifted_sideline_placed.items()
                },
                "not_visible": [],
            }
        ]
        assert client.put(sideline_cal_url, json=shifted_sideline_payload).status_code == 200
        sideline_updated = client.get(
            frames_url, params={"start_frame": 20, "end_frame": 36}
        ).json()["frames"]
        assert (sideline_updated[0]["court_x"], sideline_updated[0]["court_y"]) != (
            sideline_cal_frames[0]["court_x"],
            sideline_cal_frames[0]["court_y"],
        )

        assert len(fake.windows) == windows_after_l1
        for path, raw_bytes, mtime_ns in l1_snapshots:
            assert path.read_bytes() == raw_bytes
            assert path.stat().st_mtime_ns == mtime_ns
        assert len(list(default_ball_cache_dir(db).glob("ball_l2_*.npz"))) == 5


def test_layer2_enforces_max_gap_jump_cap_and_static_boundaries() -> None:
    too_far_pts: list[BallPoint | None] = [
        BallPoint(0.10, 0.50, 0.9),
        BallPoint(0.14, 0.50, 0.9),
        BallPoint(0.18, 0.50, 0.9),
        None,
        None,
        None,
        None,
        BallPoint(0.50, 0.50, 0.9),
        BallPoint(0.54, 0.50, 0.9),
        BallPoint(0.58, 0.50, 0.9),
    ]
    solved_far = solve_segment_ball(
        SegmentBall(0, 9, "fake-ball", tuple(too_far_pts), DeviceKind.CPU)
    )
    assert all(solved_far.point_at(f) is None for f in range(3, 7))
    assert all((p := solved_far.point_at(f)) is not None and p.track_id == 1 for f in range(3))
    assert all((p := solved_far.point_at(f)) is not None and p.track_id == 2 for f in range(7, 10))

    within_cap_pts = list(too_far_pts)
    within_cap_pts[7] = BallPoint(0.44, 0.50, 0.9)
    within_cap_pts[8] = BallPoint(0.48, 0.50, 0.9)
    within_cap_pts[9] = BallPoint(0.52, 0.50, 0.9)
    solved_cap = solve_segment_ball(
        SegmentBall(0, 9, "fake-ball", tuple(within_cap_pts), DeviceKind.CPU)
    )
    assert all(
        (p := solved_cap.point_at(f)) is not None
        and p.track_id == 1
        and p.interpolated is (3 <= f <= 6)
        for f in range(10)
    )

    mid_hover_len = 12
    assert STATIC_MIN_DETECTIONS <= mid_hover_len < STATIC_MIN_SPAN_FRAMES
    mid_hover = SegmentBall(
        0,
        mid_hover_len - 1,
        "fake-ball",
        tuple(BallPoint(0.45, 0.45, 0.85) for _ in range(mid_hover_len)),
        DeviceKind.CPU,
    )
    solved_mid_hover = solve_segment_ball(mid_hover)
    assert all(p is not None and p.track_id == 1 for p in solved_mid_hover.points)

    mid_static: list[BallPoint | None] = [BallPoint(0.10 + 0.04 * i, 0.50, 0.9) for i in range(5)]
    mid_static.extend(BallPoint(0.30, 0.50, 0.9) for _ in range(STATIC_MIN_SPAN_FRAMES + 2))
    mid_static.extend(BallPoint(0.34 + 0.04 * i, 0.50, 0.9) for i in range(5))
    solved_mid_static = solve_segment_ball(
        SegmentBall(0, len(mid_static) - 1, "fake-ball", tuple(mid_static), DeviceKind.CPU)
    )
    for f in range(5):
        pt = solved_mid_static.point_at(f)
        assert pt is not None and pt.track_id == 1
    for f in range(5, 5 + STATIC_MIN_SPAN_FRAMES + 2):
        assert solved_mid_static.point_at(f) is None
    for f in range(5 + STATIC_MIN_SPAN_FRAMES + 2, len(mid_static)):
        pt = solved_mid_static.point_at(f)
        assert pt is not None and pt.track_id == 2

    distant_pts: list[BallPoint | None] = [None] * 40
    for f in range(6):
        distant_pts[f] = BallPoint(0.20, 0.20, 0.9)
    for f in range(30, 36):
        distant_pts[f] = BallPoint(0.80, 0.80, 0.9)
    solved_distant = solve_segment_ball(
        SegmentBall(0, 39, "fake-ball", tuple(distant_pts), DeviceKind.CPU)
    )
    assert all((p := solved_distant.point_at(f)) is not None and p.track_id == 1 for f in range(6))
    assert all(
        (p := solved_distant.point_at(f)) is not None and p.track_id == 2 for f in range(30, 36)
    )

    boundary_pts: list[BallPoint | None] = [None] * 50
    for f in range(0, 6):
        boundary_pts[f] = BallPoint(0.014, 0.20, 0.9)
    for f in range(25, 31):
        boundary_pts[f] = BallPoint(0.016, 0.20, 0.9)
    solved_boundary = solve_segment_ball(
        SegmentBall(0, 49, "fake-ball", tuple(boundary_pts), DeviceKind.CPU)
    )
    assert all(p is None for p in solved_boundary.points)

    overlap_pts: list[BallPoint | None] = [
        BallPoint(0.20, 0.30, 0.9),
        BallPoint(0.22, 0.30, 0.9),
        BallPoint(0.24, 0.30, 0.9),
        BallPoint(0.70, 0.70, 0.95),
        BallPoint(0.72, 0.70, 0.95),
        BallPoint(0.74, 0.70, 0.95),
        BallPoint(0.32, 0.30, 0.9),
        BallPoint(0.34, 0.30, 0.9),
        BallPoint(0.36, 0.30, 0.9),
    ]
    solved_overlap = solve_segment_ball(
        SegmentBall(0, 8, "fake-ball", tuple(overlap_pts), DeviceKind.CPU)
    )
    for f in range(9):
        pt = solved_overlap.point_at(f)
        assert pt is not None
        assert pt.track_id == 1
        assert pt.y == pytest.approx(0.30)
        assert pt.interpolated is (3 <= f <= 5)


def test_a_ball_path_that_could_not_be_read_is_found_once_it_can(tmp_path: Path) -> None:
    sha = "c" * 64
    ball_cache = BallTrackingCache(tmp_path / "ball_tracking", model="fake-ball")
    seg = PlaySegment(0, 16, CameraView.MAIN)
    raw = _moving_segment(seg.start_frame, 17, x0=0.15, dx=0.02, y0=0.50)
    payload = encode_payload(ball_cache.request(sha, seg), raw)
    ball_cache.put(sha, seg, payload)
    (layer1,) = ball_cache.cache_dir.glob("*.npz")
    layer1.write_bytes(b"not an npz")
    cal = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))
    service = BallTrackingService(
        lambda: ball_cache,
        CameraMotionCache(tmp_path / "camera_motion"),
        RepeatedFramesCache(tmp_path / "repeated"),
    )

    assert service.frames(None, sha, (seg,), (cal,), 0, 16).frames == []
    ball_cache.put(sha, seg, payload)
    assert len(service.frames(None, sha, (seg,), (cal,), 0, 16).frames) == 17


def test_ball_tracking_service_clips_orders_evicts_lru_and_handles_offline_video(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sha = "c" * 64
    ball_cache = BallTrackingCache(tmp_path / "ball_tracking", model="fake-ball")
    motion_cache = CameraMotionCache(tmp_path / "camera_motion")
    seg_a = PlaySegment(0, 16, CameraView.MAIN)
    seg_b = PlaySegment(20, 36, CameraView.MAIN)
    seg_c = PlaySegment(40, 56, CameraView.MAIN)

    for seg in (seg_a, seg_c):
        raw = _moving_segment(seg.start_frame, 17, x0=0.15, dx=0.02, y0=0.50)
        ball_cache.put(sha, seg, encode_payload(ball_cache.request(sha, seg), raw))

    cal = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))
    service = BallTrackingService(
        lambda: ball_cache,
        motion_cache,
        RepeatedFramesCache(tmp_path / "repeated"),
        max_cached_segments=2,
    )

    assert service.frames(None, None, (seg_a, seg_c), (cal,), 0, 56).frames == []

    clipped = service.frames(None, sha, (seg_c, seg_a, seg_b), (cal,), 5, 45)
    assert [f.frame for f in clipped.frames] == [*range(5, 17), *range(40, 46)]
    assert all(f.court_x is not None and f.court_y is not None for f in clipped.frames)

    raw_b = _moving_segment(seg_b.start_frame, 17, x0=0.20, dx=0.02, y0=0.55)
    ball_cache.put(sha, seg_b, encode_payload(ball_cache.request(sha, seg_b), raw_b))

    loads: list[PlaySegment] = []
    real_load = ball_cache.load_or_solve_segment

    def spy_load(
        video_sha256: str,
        segment: PlaySegment,
        calibrations: Sequence[Calibration],
        camera_motion: CameraMotion | None,
        landmark_frame_to_ref: object = None,
        *,
        video_path: Path | None = None,
    ) -> SolvedBallSegment | None:
        loads.append(segment)
        assert landmark_frame_to_ref is None or isinstance(landmark_frame_to_ref, dict)
        return real_load(
            video_sha256,
            segment,
            calibrations,
            camera_motion,
            landmark_frame_to_ref,
            video_path=video_path,
        )

    monkeypatch.setattr(ball_cache, "load_or_solve_segment", spy_load)

    assert len(service.frames(None, sha, (seg_a, seg_b, seg_c), (cal,), 0, 16).frames) == 17
    assert loads == []

    assert len(service.frames(None, sha, (seg_a, seg_b, seg_c), (cal,), 20, 36).frames) == 17
    assert loads == [seg_b]

    assert len(service.frames(None, sha, (seg_a, seg_b, seg_c), (cal,), 0, 16).frames) == 17
    assert loads == [seg_b]
    assert len(service.frames(None, sha, (seg_a, seg_b, seg_c), (cal,), 40, 56).frames) == 17
    assert loads == [seg_b, seg_c]


def test_layer2_sideline_applies_view_solver_params_and_rejects_decoy_jumps(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert set(BALL_TRACKABLE_VIEWS) == {CameraView.MAIN, CameraView.SIDELINE}
    assert SOLVER_PARAMS[CameraView.SIDELINE].max_step_per_frame == MAX_STEP_PER_FRAME
    assert SOLVER_PARAMS[CameraView.SIDELINE].max_gap_jump == MAX_GAP_JUMP

    steady_side = _moving_segment(0, 6, x0=0.20, dx=0.04, y0=0.50)
    solved_steady = solve_segment_ball(steady_side, camera_view=CameraView.SIDELINE)
    assert all(
        (p := solved_steady.point_at(f)) is not None and p.track_id == 1 and p.interpolated is False
        for f in range(6)
    )

    valid_gap_pts: list[BallPoint | None] = [
        BallPoint(0.20, 0.50, 0.9),
        BallPoint(0.24, 0.50, 0.9),
        BallPoint(0.28, 0.50, 0.9),
        None,
        None,
        BallPoint(0.46, 0.50, 0.9),
        BallPoint(0.50, 0.50, 0.9),
        BallPoint(0.54, 0.50, 0.9),
    ]
    solved_valid_gap = solve_segment_ball(
        SegmentBall(0, 7, "fake-ball", tuple(valid_gap_pts), DeviceKind.CPU),
        camera_view=CameraView.SIDELINE,
    )
    assert all(
        (p := solved_valid_gap.point_at(f)) is not None
        and p.track_id == 1
        and p.interpolated is (f in (3, 4))
        for f in range(8)
    )

    decoy_jump_pts: list[BallPoint | None] = [
        BallPoint(0.87, 0.51, 0.9),
        BallPoint(0.87, 0.51, 0.9),
        BallPoint(0.87, 0.51, 0.9),
        None,
        None,
        None,
        BallPoint(0.52, 0.48, 0.9),
        BallPoint(0.49, 0.48, 0.9),
        BallPoint(0.46, 0.48, 0.9),
    ]
    decoy_jump_seg = SegmentBall(0, 8, "fake-ball", tuple(decoy_jump_pts), DeviceKind.CPU)
    solved_decoy_jump = solve_segment_ball(decoy_jump_seg, camera_view=CameraView.SIDELINE)
    assert all(solved_decoy_jump.point_at(f) is None for f in (3, 4, 5))
    assert (p := solved_decoy_jump.point_at(0)) is not None and p.track_id == 1
    assert (p := solved_decoy_jump.point_at(6)) is not None and p.track_id == 2

    static_side = SegmentBall(
        0,
        STATIC_MIN_SPAN_FRAMES + 2,
        "fake-ball",
        tuple(BallPoint(0.50, 0.50, 0.95) for _ in range(STATIC_MIN_SPAN_FRAMES + 3)),
        DeviceKind.CPU,
    )
    assert all(
        p is None for p in solve_segment_ball(static_side, camera_view=CameraView.SIDELINE).points
    )

    wider_side: BallSolverParams = replace(
        SOLVER_PARAMS[CameraView.SIDELINE],
        max_step_per_frame=0.12,
        max_gap_jump=0.42,
    )
    monkeypatch.setattr(
        ball_tracking,
        "SOLVER_PARAMS",
        {CameraView.MAIN: SOLVER_PARAMS[CameraView.MAIN], CameraView.SIDELINE: wider_side},
    )
    fast_seg = _moving_segment(0, 6, x0=0.10, dx=0.10, y0=0.50)
    assert all(p is None for p in solve_segment_ball(fast_seg, camera_view=CameraView.MAIN).points)
    assert all(
        (p := solve_segment_ball(fast_seg, camera_view=CameraView.SIDELINE).point_at(f)) is not None
        and p.track_id == 1
        for f in range(6)
    )
    assert all(
        (p := solve_segment_ball(decoy_jump_seg, camera_view=CameraView.SIDELINE).point_at(f))
        is not None
        and p.track_id == 1
        and p.interpolated is (3 <= f <= 5)
        for f in range(9)
    )

    monkeypatch.setattr(
        ball_tracking, "SOLVER_PARAMS", {CameraView.MAIN: SOLVER_PARAMS[CameraView.MAIN]}
    )
    with pytest.raises(ValueError, match="sideline"):
        solve_segment_ball(fast_seg, camera_view=CameraView.SIDELINE)


def test_layer2_sideline_projects_with_calibration_and_lens_and_solves_without_one(
    tmp_path: Path,
) -> None:
    play_seg = PlaySegment(20, 28, CameraView.SIDELINE)
    n = play_seg.end_frame - play_seg.start_frame + 1
    court_xs = [1.0 + 0.8 * i for i in range(n)]
    court_ys = [-2.0 + 0.5 * i for i in range(n)]
    raw_pts: list[BallPoint | None] = []
    for i, (cx, cy) in enumerate(zip(court_xs, court_ys, strict=True)):
        if i == 4:
            raw_pts.append(None)
        else:
            img = SIDELINE.image(cx, cy)
            raw_pts.append(BallPoint(img.x, img.y, 0.9))
    raw = SegmentBall(
        play_seg.start_frame, play_seg.end_frame, "fake-ball", tuple(raw_pts), DeviceKind.CPU
    )

    sideline_cal = Calibration(CameraView.SIDELINE, 0, 20, SIDELINE.placed(20))
    main_cal = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))
    lens = Lens(k1=-0.12, aspect=16.0 / 9.0)
    motion = CameraMotion(
        (
            SpanMotion(
                start_frame=play_seg.start_frame,
                end_frame=play_seg.end_frame,
                camera_view=CameraView.SIDELINE,
                calibration_effective_from=0,
                calibration_reference_frame=20,
                mapped=np.ones(n, dtype=np.bool_),
                matrices=np.repeat(np.eye(3, dtype=np.float64)[None, :, :], n, axis=0),
                line_error_ft=np.zeros(n, dtype=np.float32),
                lens=lens,
            ),
        )
    )

    sha = "d" * 64
    cache = BallTrackingCache(tmp_path / "ball_tracking", model="fake-ball")
    cache.put(sha, play_seg, encode_payload(cache.request(sha, play_seg), raw))

    solved_plain = cache.load_or_solve_segment(sha, play_seg, (sideline_cal,), None)
    solved_lens = cache.load_or_solve_segment(sha, play_seg, (sideline_cal,), motion)
    assert solved_plain is not None and solved_lens is not None
    mapping_lens = CourtMapping((play_seg,), (sideline_cal,), camera_motion=motion)
    for i, (cx, cy) in enumerate(zip(court_xs, court_ys, strict=True)):
        frame = play_seg.start_frame + i
        pt_plain = solved_plain.point_at(frame)
        pt_lens = solved_lens.point_at(frame)
        assert pt_plain is not None and pt_lens is not None
        assert pt_plain.interpolated is (i == 4)
        assert pt_plain.court_point is not None and pt_lens.court_point is not None
        if i != 4:
            assert (pt_plain.court_point.x, pt_plain.court_point.y) == pytest.approx(
                (cx, cy), abs=1e-3
            )
        hom = mapping_lens.at(frame)
        assert hom is not None
        expected_lens = hom.to_court(ImagePoint(pt_lens.x, pt_lens.y))
        assert expected_lens is not None
        assert (pt_lens.court_point.x, pt_lens.court_point.y) == pytest.approx(
            (expected_lens.x, expected_lens.y)
        )

    for cals in ((), (main_cal,)):
        solved_uncal = cache.load_or_solve_segment(sha, play_seg, cals, None)
        assert solved_uncal is not None
        for f in range(play_seg.start_frame, play_seg.end_frame + 1):
            pt = solved_uncal.point_at(f)
            assert pt is not None
            assert pt.track_id == 1
            assert pt.court_point is None

    main_same_bounds = PlaySegment(play_seg.start_frame, play_seg.end_frame, CameraView.MAIN)
    l1_key = cache.layer1_key(sha, play_seg)
    key_side_none = ball_layer2_cache_key(play_seg, l1_key, (), None)
    key_main_none = ball_layer2_cache_key(main_same_bounds, l1_key, (), None)
    assert key_side_none != key_main_none
    assert ball_layer2_cache_key(play_seg, l1_key, (main_cal,), None) == key_side_none
    assert ball_layer2_cache_key(play_seg, l1_key, (sideline_cal,), None) != key_side_none


def test_cache_load_or_solve_forwards_camera_view_and_tracked_segments_filters_and_sorts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sha = "e" * 64
    cache = BallTrackingCache(tmp_path / "ball_tracking", model="fake-ball")
    fast_raw = _moving_segment(0, 6, x0=0.10, dx=0.10, y0=0.50)
    side_seg = PlaySegment(0, 5, CameraView.SIDELINE)
    main_seg = PlaySegment(0, 5, CameraView.MAIN)
    cache.put(sha, side_seg, encode_payload(cache.request(sha, side_seg), fast_raw))

    wider_side: BallSolverParams = replace(
        SOLVER_PARAMS[CameraView.SIDELINE],
        max_step_per_frame=0.12,
        max_gap_jump=0.42,
    )
    monkeypatch.setattr(
        ball_tracking,
        "SOLVER_PARAMS",
        {CameraView.MAIN: SOLVER_PARAMS[CameraView.MAIN], CameraView.SIDELINE: wider_side},
    )

    solved_side = cache.load_or_solve_segment(sha, side_seg, (), None)
    solved_main = cache.load_or_solve_segment(sha, main_seg, (), None)
    assert solved_side is not None and solved_main is not None
    assert all((p := solved_side.point_at(f)) is not None and p.track_id == 1 for f in range(6))
    assert all(p is None for p in solved_main.points)

    side_uncached = PlaySegment(80, 85, CameraView.SIDELINE)
    main_cached = PlaySegment(50, 55, CameraView.MAIN)
    side_cached = PlaySegment(10, 15, CameraView.SIDELINE)
    for seg in (main_cached, side_cached):
        raw = _moving_segment(seg.start_frame, 6, x0=0.20, dx=0.04, y0=0.50)
        cache.put(sha, seg, encode_payload(cache.request(sha, seg), raw))

    ordered = [side_uncached, main_cached, side_cached]
    assert cache.tracked_segments(sha, ordered) == [side_cached, main_cached]
    assert cache.tracked_segments(None, ordered) == []


def _warped_number(frame: np.ndarray) -> int:
    """`_frame_number` for a 128x32 numbered frame warped to 512x288: 4x wider blocks, centred."""
    return sum(
        1 << bit for bit in range(8) if frame[80:208, bit * 64 : (bit + 1) * 64].mean() > 127
    )


class _FrameNumberBackgroundBall:
    """A TrackNetV3-like backend: 8-frame windows of warped frames and the segment's background."""

    device = DeviceKind.CPU
    threshold = 0.5
    frames_per_window = 8

    def __init__(self, window_step: int = 8) -> None:
        self.window_step = window_step
        self.windows: list[list[int]] = []

    def load(self) -> None:
        pass

    def heatmaps(self, windows, background):
        assert background.shape == (288, 512, 3)
        out = np.zeros((len(windows), 8, 288, 512), np.float32)
        for maps, window in zip(out, windows, strict=True):
            numbers = [_warped_number(frame) for frame in window]
            self.windows.append(numbers)
            for heatmap, n in zip(maps, numbers, strict=True):
                if n % 4:
                    heatmap[144, 2 * n] = 0.9
        return out


@pytest.mark.parametrize("length", [1, 7, 8, 9, 17])
def test_a_background_model_gets_every_frame_once_in_windows_of_eight(
    tmp_path: Path, length: int
) -> None:
    whole = tmp_path / "whole.mp4"
    _write_numbered_video(whole, 0, 59)
    cut = tmp_path / "cut.mp4"
    _write_numbered_video(cut, 30, 59)
    start, end = 37, 37 + length - 1
    # Heatmap column 2n is pixel n / 2 of the 128 x 32 frame, and row 144 is pixel 16.
    expected = [
        BallPoint((f / 2 + 0.5) / 128, 16.5 / 32, 0.9) if f % 4 else None
        for f in range(start, end + 1)
    ]

    local_backend = _FrameNumberBackgroundBall()
    local = run_vision_task(_request(start, end), whole, backend=local_backend)
    cloud_backend = _FrameNumberBackgroundBall()
    cloud = run_vision_task(_request(start, end, frame_offset=30), cut, backend=cloud_backend)

    assert local == cloud
    assert _tuples(decode_payload(_request(start, end), local).points) == _approx(expected)
    for window in local_backend.windows:
        assert len(window) == 8
        if length >= 8:
            assert window == list(range(window[0], window[0] + 8))
        else:
            assert window == [*range(start, end + 1), *[end] * (8 - length)]
    assert local_backend.windows == cloud_backend.windows


@pytest.mark.parametrize(
    ("n", "spans"),
    [
        (2, [([0, 1, 1], slice(0, 2))]),
        (3, [([0, 1, 2], slice(0, 3))]),
        (5, [([0, 1, 2], slice(0, 3)), ([2, 3, 4], slice(1, 3))]),
    ],
)
def test_window_spans_match_extract(n, spans) -> None:
    assert ball.window_spans(n, 3) == spans


@pytest.mark.parametrize(
    ("n", "starts"), [(8, [0]), (9, [0, 1]), (16, [0, 4, 8]), (18, [0, 4, 8, 10])]
)
def test_overlapping_windows_reach_the_last_frame_and_are_kept_whole(n, starts) -> None:
    assert ball.window_spans(n, 8, 4) == [(list(range(i, i + 8)), slice(0, 8)) for i in starts]


def test_overlapping_windows_need_a_step_within_the_window() -> None:
    assert ball.window_spans(5, 8, 4) == ball.window_spans(5, 8)
    for step in (0, 9):
        with pytest.raises(ValueError, match="window step"):
            ball.window_spans(20, 8, step)


def test_a_frame_in_several_windows_gets_the_mean_of_their_heatmaps() -> None:
    spans = ball.window_spans(6, 4, 2)
    assert [indices for indices, _ in spans] == [[0, 1, 2, 3], [2, 3, 4, 5]]
    maps = [np.full((4, 1, 1), value, np.float32) for value in (0.9, 0.3)]
    merged = [float(heatmap[0, 0]) for heatmap in ball.merge_heatmaps(spans, maps)]
    assert merged == pytest.approx([0.9, 0.9, 0.6, 0.6, 0.3, 0.3])


@pytest.mark.parametrize(
    ("n", "values", "means"),
    [
        # Windows from 0, 4, 8 and 10: the last is off the step, and 10 and 11 are in three.
        (18, [8, 4, 2, 1], [8] * 4 + [6] * 4 + [3] * 2 + [7 / 3] * 2 + [1.5] * 4 + [1] * 2),
        # Fewer frames than a window: the repeats of the last frame are left out.
        (5, [8], [8] * 5),
    ],
)
def test_every_frame_gets_one_mean_heatmap_whatever_windows_it_is_in(n, values, means) -> None:
    maps = [np.full((8, 1, 1), value, np.float32) for value in values]
    merged = [float(m[0, 0]) for m in ball.merge_heatmaps(ball.window_spans(n, 8, 4), maps)]
    assert merged == pytest.approx(means)


def test_a_background_model_reports_progress_and_stops_when_cancelled(tmp_path: Path) -> None:
    video = tmp_path / "video.mp4"
    _write_numbered_video(video, 0, 59)
    request, cancel = _request(0, 39), threading.Event()
    progress: list[tuple[int, int]] = []

    def run(backend: _FrameNumberBackgroundBall) -> None:
        run_vision_task(
            request,
            video,
            backend=backend,
            on_progress=lambda *done: progress.append(done),
            cancel=cancel,
        )

    run(_FrameNumberBackgroundBall(1))
    done = [frames for frames, _ in progress]
    assert len(done) > 1
    assert done == sorted(done)
    assert (done[-1], {total for _, total in progress}) == (40, {40})

    class CancelsInFirstBatch(_FrameNumberBackgroundBall):
        batches = 0

        def heatmaps(self, windows, background):
            self.batches += 1
            cancel.set()
            return super().heatmaps(windows, background)

    cancelled = CancelsInFirstBatch(1)
    with pytest.raises(PlayerTrackingCancelledError):
        run(cancelled)
    assert cancelled.batches == 1

    never_started = _FrameNumberBackgroundBall(1)
    with pytest.raises(PlayerTrackingCancelledError):
        run(never_started)
    assert never_started.windows == []


def test_a_block_that_loses_the_ball_is_rescued_by_the_windows_that_overlap_it(
    tmp_path: Path,
) -> None:
    video = tmp_path / "video.mp4"
    _write_numbered_video(video, 0, 59)

    class LosesOneBlock(_FrameNumberBackgroundBall):
        def heatmaps(self, windows, background):
            out = super().heatmaps(windows, background)
            for maps, numbers in zip(out, self.windows[-len(windows) :], strict=True):
                if numbers[0] == 9:
                    maps[:] = 0
            return out

    def found(step: int) -> list[bool]:
        request = _request(1, 24)
        payload = run_vision_task(request, video, backend=LosesOneBlock(step))
        return [bool(c) for c in decode_payload(request, payload).candidates]

    in_view = [f % 4 != 0 for f in range(1, 25)]
    assert found(8) == in_view[:8] + [False] * 8 + in_view[16:]
    assert found(4) == in_view


def test_the_overlap_model_runs_v2s_weights_on_a_window_from_every_frame() -> None:
    v2, overlap = ball.TRACKNETV3_PICKLEBALL_V2_MODEL_ID, "tracknetv3/pickleball-v2-overlap"
    assert dataclasses.replace(ball.BALL_WEIGHTS[overlap], window_step=8) == ball.BALL_WEIGHTS[v2]
    steps = {m: ball.TrackNetBallBackend(device="cpu", model=m).window_step for m in (v2, overlap)}
    assert steps == {v2: 8, overlap: 1}


def test_only_a_tracknet_model_can_overlap_its_windows() -> None:
    v2 = ball.BALL_WEIGHTS[ball.TRACKNETV3_PICKLEBALL_V2_MODEL_ID]
    for step in (0, 9):
        with pytest.raises(ValueError, match="window step"):
            dataclasses.replace(v2, window_step=step)
    with pytest.raises(ValueError, match="Only TrackNetV3"):
        dataclasses.replace(ball.BALL_WEIGHTS[ball.TENNIS_MODEL_ID], window_step=1)


def test_the_tracknet_model_gets_its_own_backend_and_threshold() -> None:
    model = ball.TRACKNETV3_PICKLEBALL_V1_MODEL_ID
    backend = ball.ball_backend(device="cpu", model=model)
    assert isinstance(backend, ball.TrackNetBallBackend)
    assert isinstance(ball.ball_backend(device="cpu", model=ball.TENNIS_MODEL_ID), WasbBallBackend)
    with pytest.raises(ValueError, match="not a TrackNetV3 model"):
        ball.TrackNetBallBackend(device="cpu", model=ball.TENNIS_MODEL_ID)
    seen: list[torch.Tensor] = []

    def net(batch: torch.Tensor) -> torch.Tensor:
        seen.append(batch)
        logits = torch.full((len(batch), 8, 288, 512), -10.0)
        logits[:, :4, 100, 200] = math.log(0.3 / 0.7)
        logits[:, 4:, 100, 200] = math.log(0.2 / 0.8)
        return logits

    backend._net = net
    frames = [np.full((288, 512, 3), 51, np.uint8)] * 8
    background = np.full((288, 512, 3), 255, np.uint8)
    (maps,) = backend.heatmaps([frames], background)
    found = [ball.heatmap_candidates(heatmap, 1920, 1080) for heatmap in maps]
    assert [len(frame) for frame in found] == [1] * 8
    assert backend.threshold == 0.25
    assert [ball.detection(frame, backend.threshold) is not None for frame in found] == (
        [True] * 4 + [False] * 4
    )
    assert seen[0].shape == (1, 27, 288, 512)
    assert (seen[0][0, :3] == 1).all() and torch.allclose(seen[0][0, 3:], torch.tensor(0.2))


def test_http_ball_model_settings_lists_switches_persists_and_rejects_unknown(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db, _match_id, _conv = _ball_match(tmp_path)
    static = tmp_path / "static"
    static.mkdir()
    app = create_app(
        db,
        static_dir=static,
        player_backend_factory=lambda _pref: _NoVisionBackend(),
        ball_backend_factory=lambda _pref: _FrameNumberBall(),
    )
    default, tennis = ball.DEFAULT_BALL_MODEL_ID, ball.TENNIS_MODEL_ID
    expected_models = [
        {
            "id": model_id,
            "threshold": weights.threshold,
            "default": model_id == default,
        }
        for model_id, weights in sorted(ball.BALL_WEIGHTS.items())
    ]

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        initial = client.get("/api/ball-model")
        assert initial.status_code == 200
        assert initial.headers["Cache-Control"] == "no-store"
        assert initial.json() == {
            "active": default,
            "default": default,
            "warning": None,
            "models": expected_models,
        }

        saved = client.put("/api/ball-model", json={"model": tennis})
        assert saved.status_code == 200
        assert saved.headers["Cache-Control"] == "no-store"
        assert saved.json() == {
            "active": tennis,
            "default": default,
            "warning": None,
            "models": expected_models,
        }

        rejected = client.put("/api/ball-model", json={"model": "wasb-sbdt/unknown"})
        assert rejected.status_code == 422
        assert "Unknown ball model" in rejected.json()["detail"]

        still_tennis = client.get("/api/ball-model")
        assert still_tennis.status_code == 200
        assert still_tennis.json()["active"] == tennis

    assert active_ball_model() == tennis
    capsys.readouterr()
    assert main(["ball-model", "list"]) == 0
    assert f"* {tennis}  threshold 0.50 (chosen)" in capsys.readouterr().out


def test_http_ball_model_unknown_saved_warns_falls_back_and_clears_on_save(
    tmp_path: Path, isolate_state_dir: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    isolate_state_dir.mkdir(parents=True, exist_ok=True)
    (isolate_state_dir / ball.BALL_MODEL_FILE).write_text('{"model": "wasb-sbdt/gone"}\n')
    db, match_id, conv = _ball_match(tmp_path)
    _write_numbered_video(conv, 0, 39)
    with RallyLog.open(db) as log:
        log.set_match_video_sha256(match_id, video_sha256(conv))
    static = tmp_path / "static"
    static.mkdir()
    app = create_app(
        db,
        static_dir=static,
        player_backend_factory=lambda _pref: _NoVisionBackend(),
        ball_backend_factory=lambda _pref: _FrameNumberBall(),
    )
    status_url = f"/api/matches/{match_id}/player-tracking"
    frames_url = f"/api/matches/{match_id}/ball-tracking/frames"

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        settings = client.get("/api/ball-model")
        assert settings.status_code == 200
        settings_body = settings.json()
        assert settings_body["active"] == ball.DEFAULT_BALL_MODEL_ID
        assert settings_body["default"] == ball.DEFAULT_BALL_MODEL_ID
        assert settings_body["warning"] is not None
        assert "wasb-sbdt/gone" in settings_body["warning"]
        assert ball.DEFAULT_BALL_MODEL_ID in settings_body["warning"]

        tracking = client.get(status_url).json()
        assert tracking["ball_model"] == ball.DEFAULT_BALL_MODEL_ID
        assert tracking["ball_model_warning"] == settings_body["warning"]
        startup_err = capsys.readouterr().err
        assert startup_err.count(f"Using {ball.DEFAULT_BALL_MODEL_ID}.") == 1
        client.get(status_url)
        assert capsys.readouterr().err == ""

        tracked = client.post(f"{status_url}/track", json={"task_kind": "ball", "wait": True})
        assert tracked.status_code == 200
        assert tracked.json()["ball_model"] == ball.DEFAULT_BALL_MODEL_ID
        assert tracked.json()["ball_model_warning"] == settings_body["warning"]
        frames = client.get(frames_url, params={"start_frame": 0, "end_frame": 16}).json()
        assert frames["model"] == ball.DEFAULT_BALL_MODEL_ID
        assert len(frames["frames"]) > 0

        cleared = client.put("/api/ball-model", json={"model": ball.TENNIS_MODEL_ID})
        assert cleared.status_code == 200
        assert cleared.json()["active"] == ball.TENNIS_MODEL_ID
        assert cleared.json()["warning"] is None

        after_settings = client.get("/api/ball-model").json()
        after_tracking = client.get(status_url).json()
        assert after_settings["warning"] is None
        assert after_tracking["ball_model"] == ball.TENNIS_MODEL_ID
        assert after_tracking["ball_model_warning"] is None


class _ModelDistinctBall:
    device = DeviceKind.CPU
    threshold = 0.5

    def __init__(self, y: float, calls: list[str], model: str) -> None:
        self._y = y
        self._calls = calls
        self._model = model

    def load(self) -> None:
        pass

    def detect_windows(self, windows: Sequence[Sequence[np.ndarray]]) -> list[list[Candidates]]:
        self._calls.append(self._model)
        return [
            [(BallPoint(_frame_number(frame) / 256.0, self._y, 0.9),) for frame in window]
            for window in windows
        ]


def test_http_switching_ball_model_live_switches_tracking_and_frames_without_restart(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db, match_id, conv = _ball_match(tmp_path)
    _write_numbered_video(conv, 0, 39)
    with RallyLog.open(db) as log:
        log.set_match_video_sha256(match_id, video_sha256(conv))

    model_a, model_b = ball.DEFAULT_BALL_MODEL_ID, ball.TENNIS_MODEL_ID
    y_by_model = {model_a: 0.25, model_b: 0.75}
    calls: list[str] = []
    monkeypatch.setattr(
        ball,
        "shared_backend",
        lambda _pref, model: _ModelDistinctBall(y_by_model[model], calls, model),
    )

    static = tmp_path / "static"
    static.mkdir()
    app = create_app(
        db,
        static_dir=static,
        player_backend_factory=lambda _pref: _NoVisionBackend(),
    )
    status_url = f"/api/matches/{match_id}/player-tracking"
    frames_url = f"/api/matches/{match_id}/ball-tracking/frames"
    main_seg = {"start_frame": 0, "end_frame": 16, "camera_view": "main"}

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        res_a = client.post(
            f"{status_url}/track",
            json={"task_kind": "ball", "segments": [main_seg], "wait": True},
        )
        assert res_a.status_code == 200
        assert res_a.json()["ball_model"] == model_a
        assert res_a.json()["ball_spans"][0]["tracked"] is True
        frames_a = client.get(frames_url, params={"start_frame": 0, "end_frame": 16}).json()
        assert frames_a["model"] == model_a
        assert len(frames_a["frames"]) == 17
        assert all(f["y"] == pytest.approx(0.25) for f in frames_a["frames"])

        assert client.put("/api/ball-model", json={"model": model_b}).status_code == 200
        status_b_untracked = client.get(status_url).json()
        assert status_b_untracked["ball_model"] == model_b
        assert status_b_untracked["ball_spans"][0]["tracked"] is False
        assert status_b_untracked["ball_spans"][0]["status"] == "pending"
        frames_b_empty = client.get(frames_url, params={"start_frame": 0, "end_frame": 16}).json()
        assert frames_b_empty == {"start_frame": 0, "end_frame": 16, "frames": [], "model": None}

        res_b = client.post(
            f"{status_url}/track",
            json={"task_kind": "ball", "segments": [main_seg], "wait": True},
        )
        assert res_b.status_code == 200
        assert res_b.json()["ball_model"] == model_b
        assert res_b.json()["ball_spans"][0]["tracked"] is True
        frames_b = client.get(frames_url, params={"start_frame": 0, "end_frame": 16}).json()
        assert frames_b["model"] == model_b
        assert len(frames_b["frames"]) == 17
        assert all(f["y"] == pytest.approx(0.75) for f in frames_b["frames"])

        calls_before_switch_back = len(calls)
        assert client.put("/api/ball-model", json={"model": model_a}).status_code == 200
        status_a_again = client.get(status_url).json()
        assert status_a_again["ball_model"] == model_a
        assert status_a_again["ball_spans"][0]["tracked"] is True
        assert status_a_again["ball_spans"][0]["status"] == "done"
        frames_a_again = client.get(frames_url, params={"start_frame": 0, "end_frame": 16}).json()
        assert frames_a_again["model"] == model_a
        assert all(f["y"] == pytest.approx(0.25) for f in frames_a_again["frames"])
        assert len(calls) == calls_before_switch_back
        assert set(calls) == {model_a, model_b}


def test_http_inflight_local_ball_job_writes_under_its_started_model_after_switch(
    tmp_path: Path,
) -> None:
    db, match_id, conv = _ball_match(tmp_path)
    _write_numbered_video(conv, 0, 39)
    sha = video_sha256(conv)
    with RallyLog.open(db) as log:
        log.set_match_video_sha256(match_id, sha)

    model_a, model_b = ball.DEFAULT_BALL_MODEL_ID, ball.TENNIS_MODEL_ID
    fake = _GatedFrameNumberBall()
    static = tmp_path / "static"
    static.mkdir()
    app = create_app(
        db,
        static_dir=static,
        player_backend_factory=lambda _pref: _NoVisionBackend(),
        ball_backend_factory=lambda _pref: fake,
    )
    status_url = f"/api/matches/{match_id}/player-tracking"
    frames_url = f"/api/matches/{match_id}/ball-tracking/frames"
    main_seg = {"start_frame": 0, "end_frame": 16, "camera_view": "main"}

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        try:
            started = client.post(
                f"{status_url}/track", json={"task_kind": "ball", "segments": [main_seg]}
            )
            assert started.status_code == 200
            assert fake.started.wait(timeout=10)

            assert client.put("/api/ball-model", json={"model": model_b}).status_code == 200
            mid_status = client.get(status_url).json()
            assert mid_status["ball_model"] == model_b
            assert mid_status["status"] == "tracking"
            assert mid_status["ball_spans"][0]["tracked"] is False
            assert mid_status["ball_spans"][0]["status"] == "pending"
        finally:
            fake.release.set()

        deadline = time.monotonic() + 10.0
        while client.get(status_url).json()["queue"]:
            assert time.monotonic() < deadline
            time.sleep(0.01)

        after_b = client.get(status_url).json()
        assert after_b["ball_model"] == model_b
        assert after_b["ball_spans"][0]["tracked"] is False
        assert after_b["ball_spans"][0]["status"] == "pending"
        assert client.get(frames_url, params={"start_frame": 0, "end_frame": 16}).json() == {
            "start_frame": 0,
            "end_frame": 16,
            "frames": [],
            "model": None,
        }

        assert client.put("/api/ball-model", json={"model": model_a}).status_code == 200
        after_a = client.get(status_url).json()
        assert after_a["ball_model"] == model_a
        assert after_a["ball_spans"][0]["tracked"] is True
        assert after_a["ball_spans"][0]["status"] == "done"
        frames_a = client.get(frames_url, params={"start_frame": 0, "end_frame": 16}).json()
        assert frames_a["model"] == model_a
        assert len(frames_a["frames"]) > 0

    assert BallTrackingCache(default_ball_cache_dir(db), model=model_a).has(sha, MAIN_SEGMENT)
    assert not BallTrackingCache(default_ball_cache_dir(db), model=model_b).has(sha, MAIN_SEGMENT)


def test_http_ball_model_settings_edge_cases_no_store_validation_and_io_errors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db, _match_id, _conv = _ball_match(tmp_path)
    static = tmp_path / "static"
    static.mkdir()
    app = create_app(
        db,
        static_dir=static,
        player_backend_factory=lambda _pref: _NoVisionBackend(),
        ball_backend_factory=lambda _pref: _FrameNumberBall(),
    )

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        got = client.get("/api/ball-model")
        assert got.status_code == 200
        assert got.headers["Cache-Control"] == "no-store"

        saved = client.put("/api/ball-model", json={"model": ball.TENNIS_MODEL_ID})
        assert saved.status_code == 200
        assert saved.headers["Cache-Control"] == "no-store"

        for bad_body in (
            {"model": ""},
            {},
            {"model": ball.TENNIS_MODEL_ID, "extra": 1},
        ):
            invalid = client.put("/api/ball-model", json=bad_body)
            assert invalid.status_code == 422

        def fail_read() -> ball.ResolvedBallModel:
            raise OSError("disk read error")

        def fail_write(_model: str) -> None:
            raise OSError("disk write error")

        with monkeypatch.context() as patch:
            patch.setattr(ball, "resolve_ball_model", fail_read)
            get_err = client.get("/api/ball-model")
        assert get_err.status_code == 500
        assert "disk read error" in get_err.json()["detail"]

        with monkeypatch.context() as patch:
            patch.setattr(ball, "use_ball_model", fail_write)
            put_err = client.put("/api/ball-model", json={"model": ball.DEFAULT_BALL_MODEL_ID})
        assert put_err.status_code == 500
        assert "disk write error" in put_err.json()["detail"]


def test_ball_tracking_follows_a_ball_the_detector_loses_from_its_cached_candidates(
    tmp_path: Path,
) -> None:
    def flight(frame: int, confidence: float) -> BallPoint:
        return BallPoint(0.1 + 0.02 * frame, 0.5, confidence)

    # Frames 12-19 fall below the threshold: too long a gap to fill in without their weak peaks.
    peaks = [(flight(f, 0.1 if 12 <= f <= 19 else 0.9),) for f in range(32)]
    segment = PlaySegment(0, 31, CameraView.MAIN)
    cache = BallTrackingCache(tmp_path, model="fake-ball")
    layer1 = SegmentBall.from_candidates(0, 31, "fake-ball", peaks, 0.5, DeviceKind.CPU)
    cache.put("f" * 64, segment, encode_payload(cache.request("f" * 64, segment), layer1))

    solved = cache.load_or_solve_segment("f" * 64, segment, (), None)

    assert solved is not None
    assert [p.x for p in solved.points if p] == pytest.approx([p[0].x for p in peaks])
    assert {p.track_id for p in solved.points if p} == {1}
    without = solve_segment_ball(layer1, camera_view=CameraView.MAIN)
    assert without.points[12:20] == (None,) * 8
