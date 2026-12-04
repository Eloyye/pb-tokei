"""Offline tests for the `ball` Task Kind. A fake model stands in: no test loads real weights."""

from __future__ import annotations

import hashlib
import io
import shutil
import threading
from collections.abc import Sequence
from dataclasses import replace
from pathlib import Path

import numpy as np
import pytest
import torch
from fake_cloud import FakeComputePlatform, FakeObjectStore
from fastapi.testclient import TestClient
from test_player_tracking import _setup_api_match
from test_vision_tasks import _frame_number, _FrameNumberBackend, _write_numbered_video

from pb_tokei import main, player_vision
from pb_tokei.annotate.app import create_app
from pb_tokei.ball_tracking import BallTrackingCache, default_ball_cache_dir
from pb_tokei.camera_motion import default_cache_dir
from pb_tokei.convert import video_sha256
from pb_tokei.player_vision import DeviceKind, PlayerTrackingError, RawDetection
from pb_tokei.rally_log import CameraView, MatchId, PlaySegment, RallyLog
from pb_tokei.vision_tasks import ball, player_layer1
from pb_tokei.vision_tasks.ball import (
    BallPoint,
    BallWeights,
    SegmentBall,
    ball_request,
    cache_key,
    decode_payload,
    encode_payload,
    ensure_weights,
    heatmap_peak,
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

    def __init__(self) -> None:
        self.windows: list[list[int]] = []
        self.loads = 0

    def load(self) -> None:
        self.loads += 1

    def detect_windows(
        self, windows: Sequence[Sequence[np.ndarray]]
    ) -> list[list[BallPoint | None]]:
        out: list[list[BallPoint | None]] = []
        for window in windows:
            numbers = [_frame_number(frame) for frame in window]
            self.windows.append(numbers)
            out.append([BallPoint(n / 256.0, 0.5, 0.9) if n % 4 else None for n in numbers])
        return out


def _tuples(points: Sequence[BallPoint | None]) -> list[tuple[float, float, float] | None]:
    return [None if p is None else (p.x, p.y, p.confidence) for p in points]


def _approx(points: Sequence[BallPoint | None]) -> list[object]:
    return [None if t is None else pytest.approx(t) for t in _tuples(points)]


def _request(start: int, end: int, *, frame_offset: int = 0) -> VisionTaskRequest:
    return ball_request(
        "f" * 64, start, end, model="fake-ball", method_version=1, frame_offset=frame_offset
    )


def test_ball_is_a_registered_task_kind_with_its_own_worker_version() -> None:
    assert TaskKind.BALL in TASK_KINDS
    version = worker_version().kinds[TaskKind.BALL]
    assert version.models == {ball.BALL: ball.DEFAULT_BALL_MODEL_ID}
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
        _repack(payload, found=np.ones(2, bool)),
        _repack(payload, found=np.ones(3, np.uint8)),
        _repack(payload, points=np.zeros((3, 3), np.float32)),
        _repack(payload, confidence=np.zeros(4, np.float32)),
        _repack(payload, points=np.array([[1.5, 0.5], [0, 0], [0, 0]], np.float32)),
        _repack(payload, points=np.array([[np.nan, 0.5], [0, 0], [0, 0]], np.float32)),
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
        url="https://weights.invalid/w",
        filename="w.pth.tar",
        sha256=_checkpoint(source, published, prefix=prefix),
    )
    downloads: list[str] = []

    def download(url: str, dest: Path) -> None:
        downloads.append(url)
        shutil.copyfile(source, dest)

    cache = tmp_path / "models"
    path = ensure_weights(weights, cache, download=download)
    assert path == cache / "ball" / "w.pth.tar"
    assert ensure_weights(weights, cache, download=_never) == path
    assert downloads == [weights.url]

    loaded = WasbHRNet()
    load_checkpoint(loaded, path, "cpu")
    for key, value in published.state_dict().items():
        assert torch.equal(loaded.state_dict()[key], value), key


def test_weights_with_the_wrong_sha256_never_reach_the_cache(tmp_path: Path) -> None:
    source = tmp_path / "tampered.pth.tar"
    _checkpoint(source, WasbHRNet(), prefix="")
    weights = BallWeights(url="https://weights.invalid/w", filename="w.pth.tar", sha256="0" * 64)
    cache = tmp_path / "models"

    def download(_url: str, dest: Path) -> None:
        shutil.copyfile(source, dest)

    with pytest.raises(PlayerTrackingError, match="sha256"):
        ensure_weights(weights, cache, download=download)

    assert list((cache / "ball").iterdir()) == []


def test_heatmap_peak_maps_pixel_centres_back_to_the_original_frame() -> None:
    heatmap = np.zeros((288, 512), np.float32)
    heatmap[100, 200] = 0.9

    # A 512x288 frame is the model input as is: pixel (200, 100) has its centre at 200.5, 100.5.
    assert _tuples([heatmap_peak(heatmap, 512, 288)]) == [
        (200.5 / 512, 100.5 / 288, pytest.approx(0.9))
    ]
    # A 1920x1080 frame is scaled by 512/1920 about its centre.
    x, y = (200 - 256) * 3.75 + 960, (100 - 144) * 3.75 + 540
    point = heatmap_peak(heatmap, 1920, 1080)
    assert point is not None
    assert (point.x, point.y) == pytest.approx(((x + 0.5) / 1920, (y + 0.5) / 1080))

    heatmap[100, 200] = 0.5
    assert heatmap_peak(heatmap, 512, 288) is None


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


def test_http_tracks_the_ball_on_main_view_play_segments_without_a_calibration(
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
        refused = client.post(f"{url}/track", json={"task_kind": "ball", "segments": [sideline]})
        assert refused.status_code == 422
        assert "Main View" in refused.json()["detail"]

        status = client.post(f"{url}/track", json={"task_kind": "ball", "wait": True}).json()

    assert [(s["start_frame"], s["status"]) for s in status["ball_spans"]] == [(0, "done")]
    assert status["tracked_segments"] == 0
    assert len(fake.windows) == 6  # 17 frames: 5 windows from frame 0, then frames 14-16.


class _GatedFrameNumberBall(_FrameNumberBall):
    """Holds every batch of windows until released."""

    def __init__(self) -> None:
        super().__init__()
        self.started = threading.Event()
        self.release = threading.Event()

    def detect_windows(
        self, windows: Sequence[Sequence[np.ndarray]]
    ) -> list[list[BallPoint | None]]:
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

    listed = {"task_kind": "ball", "segments": [body(first), body(last)]}
    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        for segments, detail in (
            ([], "at least one"),
            ([body(first), {**body(last), "end_frame": 34}], "has changed"),
            ([body(first), body(sideline)], "Main View"),
        ):
            refused = client.post(f"{url}/track", json={"task_kind": "ball", "segments": segments})
            assert refused.status_code == 422
            assert detail in refused.json()["detail"]
        assert client.get(url).json()["queue"] == []

        estimate = client.post(f"{url}/cloud-estimate", json=listed).json()
        assert (estimate["segment_count"], estimate["frames"]) == (2, 20)

        try:
            client.post(f"{url}/track", json={**listed, "priority_frame": 30})
            assert fake.started.wait(timeout=10)
            status = client.get(url).json()
            assert [(item["start_frame"], item["status"]) for item in status["queue"]] == [
                (24, "running"),
                (0, "queued"),
            ]
            assert [(span["start_frame"], span["status"]) for span in status["ball_spans"]] == [
                (0, "queued"),
                (12, "pending"),
                (24, "running"),
            ]
        finally:
            fake.release.set()
        done = client.post(f"{url}/track", json={**listed, "wait": True}).json()

    assert [(span["start_frame"], span["status"]) for span in done["ball_spans"]] == [
        (0, "done"),
        (12, "pending"),
        (24, "done"),
    ]


def test_cli_track_ball_tracks_main_view_play_segments_and_skips_camera_motion(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db, match_id, conv = _ball_match(tmp_path)
    fake = _FrameNumberBall()

    assert main(["track", str(match_id), "--db", str(db), "--ball"], ball_backend=fake) == 0

    assert "Tracked the ball on 1 Play Segment (17 frames) on CPU" in capsys.readouterr().out
    cache = BallTrackingCache(default_ball_cache_dir(db))
    assert cache.has(video_sha256(conv), MAIN_SEGMENT)
    assert not cache.has(video_sha256(conv), SIDELINE_SEGMENT)
    assert not default_cache_dir(db).exists()  # No Camera Motion ran.
    windows = len(fake.windows)
    assert main(["track", str(match_id), "--db", str(db), "--ball"], ball_backend=fake) == 0
    assert len(fake.windows) == windows  # Cached: nothing ran again.

    with RallyLog.open(db) as log:
        log.replace_play_segments(match_id, (SIDELINE_SEGMENT,))
    assert main(["track", str(match_id), "--db", str(db), "--ball"], ball_backend=fake) == 1
    assert "no Main View Play Segments" in capsys.readouterr().err
