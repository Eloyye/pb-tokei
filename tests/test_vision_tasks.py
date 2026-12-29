"""Offline tests for the Vision Task contract, the `player_layer1` worker and the cloud fakes."""

from __future__ import annotations

import io
from collections.abc import Sequence
from dataclasses import replace
from pathlib import Path

import cv2
import numpy as np
import pytest
from fake_cloud import FakeComputePlatform, FakeObjectStore

from pb_tokei.player_tracking import PlayerTrackingCache
from pb_tokei.player_vision import APPEARANCE_DIM, DeviceKind, PlayerTrackingError, RawDetection
from pb_tokei.rally_log import CameraView, PlaySegment
from pb_tokei.vision_tasks import player_layer1, stored
from pb_tokei.vision_tasks.platform import (
    ComputePlatform,
    JobNotSucceededError,
    JobRunMetrics,
    JobState,
    ObjectStore,
)
from pb_tokei.vision_tasks.player_layer1 import (
    SegmentDetections,
    cache_key,
    decode_payload,
    encode_payload,
    player_layer1_request,
    shared_backend,
)
from pb_tokei.vision_tasks.request import (
    InvalidPayloadError,
    VisionTaskRequest,
    sample_frames_for_segment,
)
from pb_tokei.vision_tasks.stored import StoredTaskResult, result_key, run_stored_task
from pb_tokei.vision_tasks.worker import run_vision_task

_BITS = 8
_BLOCK = 16


def _write_numbered_video(path: Path, first: int, last: int) -> None:
    """Writes frames `first..last`, each showing its own number as a row of black/white blocks."""
    w, h = _BITS * _BLOCK, 32
    writer = cv2.VideoWriter(str(path), cv2.VideoWriter.fourcc(*"mp4v"), 60.0, (w, h))
    assert writer.isOpened()
    try:
        for i in range(first, last + 1):
            frame = np.zeros((h, w, 3), dtype=np.uint8)
            for bit in range(_BITS):
                if i >> bit & 1:
                    frame[:, bit * _BLOCK : (bit + 1) * _BLOCK] = 255
            writer.write(frame)
    finally:
        writer.release()


def _frame_number(frame: np.ndarray) -> int:
    return sum(
        1 << bit for bit in range(_BITS) if frame[:, bit * _BLOCK : (bit + 1) * _BLOCK].mean() > 127
    )


class _FrameNumberBackend:
    """Reads each frame's number back from its blocks and reports it as the box's x1."""

    device = DeviceKind.CPU
    detector_model = "fake-detector"
    pose_model = "fake-pose"

    def __init__(self) -> None:
        self.seen: list[int] = []

    def detect_batch(self, frames_bgr: Sequence[np.ndarray]) -> list[tuple[RawDetection, ...]]:
        out: list[tuple[RawDetection, ...]] = []
        for frame in frames_bgr:
            number = _frame_number(frame)
            self.seen.append(number)
            out.append((RawDetection(number / 100.0, 0.1, 0.5, 0.9, 0.9),))
        return out


def _request(start: int, end: int, *, frame_offset: int = 0, stride: int = 4) -> VisionTaskRequest:
    return player_layer1_request(
        "f" * 64,
        start,
        end,
        stride=stride,
        detector_model="fake-detector",
        pose_model="fake-pose",
        method_version=2,
        frame_offset=frame_offset,
    )


def test_range_with_keyframe_padding_samples_the_same_frames_as_the_whole_video(
    tmp_path: Path,
) -> None:
    whole = tmp_path / "whole.mp4"
    _write_numbered_video(whole, 0, 59)
    # A stream copy starts on the keyframe before the Play Segment: 7 frames of padding.
    cut = tmp_path / "cut.mp4"
    _write_numbered_video(cut, 30, 59)
    expected = list(sample_frames_for_segment(37, 50, 4))

    local_backend = _FrameNumberBackend()
    local = run_vision_task(_request(37, 50), whole, backend=local_backend)
    cloud_backend = _FrameNumberBackend()
    cloud = run_vision_task(_request(37, 50, frame_offset=30), cut, backend=cloud_backend)

    assert local_backend.seen == expected
    assert cloud_backend.seen == expected
    for payload in (local, cloud):
        dets = decode_payload(_request(37, 50), payload)
        assert list(dets.sample_frames) == expected
        assert [dets.detections[f][0].x1 for f in expected] == pytest.approx(
            [f / 100.0 for f in expected]
        )


def test_range_shorter_than_its_play_segment_is_an_error(tmp_path: Path) -> None:
    cut = tmp_path / "cut.mp4"
    _write_numbered_video(cut, 30, 44)
    backend = _FrameNumberBackend()

    with pytest.raises(PlayerTrackingError, match="got 8 of 14 frames"):
        run_vision_task(_request(37, 50, frame_offset=30), cut, backend=backend)


def test_request_rejects_a_video_starting_after_its_play_segment() -> None:
    with pytest.raises(ValueError, match="Invalid Vision Task range"):
        _request(37, 50, frame_offset=38)


def test_payload_is_versioned_and_only_decodes_for_its_own_request(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    video = tmp_path / "whole.mp4"
    _write_numbered_video(video, 0, 20)
    payload = run_vision_task(_request(0, 12), video, backend=_FrameNumberBackend())

    decoded = decode_payload(_request(0, 12), payload)
    assert decoded.sample_frames == (0, 4, 8, 12)
    assert decoded.device is DeviceKind.CPU
    for other in (_request(0, 12, stride=2), _request(0, 11), _request(1, 12)):
        with pytest.raises(InvalidPayloadError):
            decode_payload(other, payload)
    with pytest.raises(InvalidPayloadError):
        decode_payload(_request(0, 12), b"not a payload")

    monkeypatch.setattr(player_layer1, "PAYLOAD_VERSION", player_layer1.PAYLOAD_VERSION + 1)
    with pytest.raises(InvalidPayloadError):
        decode_payload(_request(0, 12), payload)


def test_payload_round_trips_every_detection_field() -> None:
    request = _request(0, 12)
    emb = np.linspace(-1.0, 1.0, APPEARANCE_DIM).astype(np.float32)
    both = RawDetection(0.1, 0.2, 0.3, 0.4, 0.9, (0.15, 0.39, 0.8), (0.25, 0.38, 0.7), emb)
    left_only = RawDetection(0.5, 0.2, 0.6, 0.9, 0.8, left_ankle=(0.55, 0.88, 0.6))
    right_only = RawDetection(0.6, 0.1, 0.7, 0.5, 0.7, right_ankle=(0.66, 0.49, 0.5))
    wrong_length = RawDetection(0.0, 0.0, 1.0, 1.0, 0.4, appearance=np.ones(3, np.float32))
    detections = SegmentDetections(
        0,
        12,
        4,
        "fake-detector",
        "fake-pose",
        (0, 4, 8, 12),
        {0: (both, left_only), 4: (), 8: (right_only,), 12: (wrong_length,)},
        DeviceKind.MPS,
    )

    decoded = decode_payload(request, encode_payload(request, detections))

    assert decoded.device is DeviceKind.MPS
    assert decoded.sample_frames == (0, 4, 8, 12)
    assert [len(decoded.detections[f]) for f in (0, 4, 8, 12)] == [2, 0, 1, 1]
    pairs = [
        (both, decoded.detections[0][0]),
        (left_only, decoded.detections[0][1]),
        (right_only, decoded.detections[8][0]),
        (wrong_length, decoded.detections[12][0]),
    ]
    for sent, got in pairs:
        assert (got.x1, got.y1, got.x2, got.y2, got.score) == pytest.approx(
            (sent.x1, sent.y1, sent.x2, sent.y2, sent.score)
        )
        for sent_ankle, got_ankle in (
            (sent.left_ankle, got.left_ankle),
            (sent.right_ankle, got.right_ankle),
        ):
            if sent_ankle is None:
                assert got_ankle is None
            else:
                assert got_ankle == pytest.approx(sent_ankle)
    assert decoded.detections[0][0].appearance == pytest.approx(emb, abs=1e-3)
    for got in (decoded.detections[0][1], decoded.detections[12][0]):
        assert got.appearance is not None
        assert not got.appearance.any()


def _repack(payload: bytes, **arrays: np.ndarray) -> bytes:
    with np.load(io.BytesIO(payload), allow_pickle=False) as npz:
        merged = {name: npz[name] for name in npz.files} | arrays
    out = io.BytesIO()
    np.savez_compressed(out, allow_pickle=False, **merged)
    return out.getvalue()


def test_payload_with_inconsistent_arrays_is_invalid() -> None:
    request = _request(0, 4)
    one = RawDetection(0.1, 0.2, 0.3, 0.4, 0.9)
    detections = SegmentDetections(
        0, 4, 4, "fake-detector", "fake-pose", (0, 4), {0: (one,), 4: (one,)}, DeviceKind.CPU
    )
    payload = encode_payload(request, detections)
    corrupted = (
        _repack(payload, offsets=np.array([0, 1, 9], np.int32)),
        _repack(payload, offsets=np.array([0, 2, 1], np.int32)),
        _repack(payload, offsets=np.array([1, 1, 2], np.int32)),
        _repack(payload, ankles=np.zeros((2, 5), np.float32)),
        _repack(payload, embeddings=np.zeros((1, APPEARANCE_DIM), np.float16)),
        payload[: len(payload) // 2],
    )
    for data in corrupted:
        with pytest.raises(InvalidPayloadError):
            decode_payload(request, data)


def test_cache_key_ignores_frame_offset_but_tracks_everything_else(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    base = _request(37, 50, frame_offset=30)
    assert cache_key(base) == cache_key(_request(37, 50))
    others = (
        replace(base, video_sha256="e" * 64),
        replace(base, start_frame=38),
        replace(base, end_frame=51),
        replace(base, stride=2),
        replace(base, models={"detector": "other", "pose": "fake-pose"}),
        replace(base, models={"detector": "fake-detector", "pose": "other"}),
        replace(base, method_version=3),
    )
    keys = {cache_key(base), *(cache_key(r) for r in others)}
    assert len(keys) == len(others) + 1

    monkeypatch.setattr(player_layer1, "PAYLOAD_VERSION", player_layer1.PAYLOAD_VERSION + 1)
    assert cache_key(base) not in keys


def test_cache_rebuilds_layer1_after_a_payload_version_bump(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    video = tmp_path / "whole.mp4"
    _write_numbered_video(video, 0, 20)
    segment = PlaySegment(0, 12, CameraView.MAIN)
    cache = PlayerTrackingCache(
        tmp_path / "cache", detector_model="fake-detector", pose_model="fake-pose"
    )
    sha256 = "f" * 64
    cache.get_or_extract_layer1(video, sha256, segment, _FrameNumberBackend())
    assert cache.has(sha256, segment)

    monkeypatch.setattr(player_layer1, "PAYLOAD_VERSION", player_layer1.PAYLOAD_VERSION + 1)
    assert not cache.has(sha256, segment)
    backend = _FrameNumberBackend()
    rebuilt = cache.get_or_extract_layer1(video, sha256, segment, backend)
    assert backend.seen == [0, 4, 8, 12]
    assert rebuilt.sample_frames == (0, 4, 8, 12)
    assert cache.get_layer1(sha256, segment) is not None


def test_cache_treats_a_corrupt_layer1_file_as_missing(tmp_path: Path) -> None:
    segment = PlaySegment(0, 12, CameraView.MAIN)
    cache = PlayerTrackingCache(
        tmp_path / "cache", detector_model="fake-detector", pose_model="fake-pose"
    )
    cache.put("f" * 64, segment, b"PK\x03\x04 truncated")
    assert cache.get_layer1("f" * 64, segment) is None


def test_shared_backend_is_reused_for_the_same_device_and_models() -> None:
    first = shared_backend("cpu", "det-a", "pose-a")
    assert shared_backend("cpu", "det-a", "pose-a") is first
    assert shared_backend("cpu", "det-b", "pose-a") is not first


def _cloud(tmp_path: Path) -> tuple[FakeObjectStore, FakeComputePlatform, str]:
    store = FakeObjectStore()
    platform = FakeComputePlatform(store, _FrameNumberBackend())
    cut = tmp_path / "cut.mp4"
    _write_numbered_video(cut, 30, 59)
    store.put("footage/cut", cut.read_bytes())
    return store, platform, "footage/cut"


def test_fake_cloud_runs_a_job_through_submit_poll_and_fetch(tmp_path: Path) -> None:
    store, platform, video_key = _cloud(tmp_path)
    as_store: ObjectStore = store
    as_platform: ComputePlatform = platform
    request = _request(37, 50, frame_offset=30)

    job = as_platform.submit(request, video_key)
    assert as_platform.poll(job).state is JobState.QUEUED
    platform.advance()
    assert as_platform.poll(job).state is JobState.RUNNING
    with pytest.raises(JobNotSucceededError):
        as_platform.fetch(job)
    platform.advance()
    assert as_platform.poll(job).state is JobState.SUCCEEDED

    payload = as_platform.fetch(job)
    assert as_store.get(result_key(request)) == payload
    assert decode_payload(request, payload).sample_frames == sample_frames_for_segment(37, 50, 4)


def test_fake_cloud_cancels_queued_and_running_jobs(tmp_path: Path) -> None:
    store, platform, video_key = _cloud(tmp_path)
    queued = platform.submit(_request(37, 50, frame_offset=30), video_key)
    platform.cancel(queued)
    running = platform.submit(_request(40, 52, frame_offset=30), video_key)
    platform.advance()
    platform.cancel(running)
    platform.advance()

    for job in (queued, running):
        assert platform.poll(job).state is JobState.CANCELLED
        with pytest.raises(JobNotSucceededError):
            platform.fetch(job)
    assert not store.exists(result_key(_request(37, 50, frame_offset=30)))


def test_fake_cloud_reports_failed_jobs(tmp_path: Path) -> None:
    store, platform, video_key = _cloud(tmp_path)
    too_long = platform.submit(_request(37, 70, frame_offset=30), video_key)
    no_footage = platform.submit(_request(37, 50, frame_offset=30), "footage/missing")
    platform.advance()
    platform.advance()

    assert platform.poll(too_long).state is JobState.FAILED
    assert "ended early" in (platform.poll(too_long).error or "")
    assert platform.poll(no_footage).state is JobState.FAILED
    for job in (too_long, no_footage):
        with pytest.raises(JobNotSucceededError):
            platform.fetch(job)
    finished = platform.poll(too_long)
    platform.cancel(too_long)
    assert platform.poll(too_long) == finished
    assert not store.exists(result_key(_request(37, 70, frame_offset=30)))


def test_request_round_trips_through_json() -> None:
    request = _request(37, 50, frame_offset=30)
    assert VisionTaskRequest.from_json(request.to_json()) == request


def test_request_from_json_rejects_an_unknown_task_kind() -> None:
    data = _request(37, 50, frame_offset=30).to_json() | {"task_kind": "landmarks"}
    with pytest.raises(ValueError):
        VisionTaskRequest.from_json(data)


def test_stored_task_keeps_a_payload_already_in_the_store(tmp_path: Path) -> None:
    store, _platform, video_key = _cloud(tmp_path)
    request = _request(37, 50, frame_offset=30)
    backend = _FrameNumberBackend()
    ticks = iter((10.0, 14.25))

    outcome = run_stored_task(
        store, request, video_key, backend=backend, device="L4", clock=lambda: next(ticks)
    )
    assert outcome == StoredTaskResult(
        result_key=result_key(request), gpu_seconds=4.25, device="L4"
    )
    assert StoredTaskResult.from_json(outcome.to_json()) == outcome
    first = store.get(outcome.result_key)
    seen = len(backend.seen)

    cached = run_stored_task(store, request, video_key, backend=backend, device="L4")
    assert cached == StoredTaskResult(result_key=result_key(request), gpu_seconds=None, device=None)

    assert len(backend.seen) == seen
    assert store.get(outcome.result_key) == first
    assert decode_payload(request, first).sample_frames == sample_frames_for_segment(37, 50, 4)


def test_stored_task_prepares_models_before_starting_inference_timer(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store, _platform, video_key = _cloud(tmp_path)
    request = _request(37, 50, frame_offset=30)
    events: list[str] = []
    times = iter((100.0, 102.5))

    def fake_prepare(req: VisionTaskRequest) -> None:
        assert req == request
        events.append("prepare")

    def fake_run(
        req: VisionTaskRequest, _video: Path, *, inputs: object = None, backend: object = None
    ) -> bytes:
        assert req == request
        assert inputs is None and backend is None
        events.append("run")
        return b"payload"

    def fake_clock() -> float:
        events.append("clock")
        return next(times)

    monkeypatch.setattr(stored, "prepare_vision_task", fake_prepare)
    monkeypatch.setattr(stored, "run_vision_task", fake_run)

    outcome = run_stored_task(store, request, video_key, device="L4", clock=fake_clock)
    assert events == ["prepare", "clock", "run", "clock"]
    assert outcome == StoredTaskResult(result_key=result_key(request), gpu_seconds=2.5, device="L4")


def test_fake_cloud_reports_metrics_only_on_real_runs(tmp_path: Path) -> None:
    store, platform, video_key = _cloud(tmp_path)
    platform.job_duration = 1.75
    request = _request(37, 50, frame_offset=30)

    first = platform.submit(request, video_key)
    platform.advance()
    platform.advance()
    assert platform.poll(first).metrics == JobRunMetrics(gpu_seconds=1.75, device="L4")

    second = platform.submit(request, video_key)
    platform.advance()
    platform.advance()
    assert platform.poll(second).state is JobState.SUCCEEDED
    assert platform.poll(second).metrics is None
