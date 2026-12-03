"""Offline tests for the Vision Task contract, the `player_layer1` worker and the cloud fakes."""

from __future__ import annotations

from collections.abc import Sequence
from pathlib import Path

import cv2
import numpy as np
import pytest
from fake_cloud import FakeComputePlatform, FakeObjectStore, result_key

from pb_tokei.player_vision import DeviceKind, PlayerTrackingError, RawDetection
from pb_tokei.vision_tasks import player_layer1
from pb_tokei.vision_tasks.platform import (
    ComputePlatform,
    JobNotSucceededError,
    JobState,
    ObjectStore,
)
from pb_tokei.vision_tasks.player_layer1 import (
    InvalidPayloadError,
    decode_payload,
    player_layer1_request,
    sample_frames_for_segment,
    shared_backend,
)
from pb_tokei.vision_tasks.request import VisionTaskRequest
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
