"""`player_layer1` Task Kind: Player Tracking Layer 1 over one Play Segment (ADR 0012, ADR 0019).

Samples the segment at the request's stride (always both endpoints), runs person detection,
ankle pose and appearance on each sampled frame, and returns the payload the Layer 1 cache
stores: a single compressed `.npz` file whose `meta` records the payload version, the request
fields that key it, and the device that produced it.
"""

from __future__ import annotations

import hashlib
import io
import json
import threading
import zipfile
import zlib
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np

from pb_tokei.player_vision import (
    APPEARANCE_DIM,
    DeviceKind,
    DevicePreference,
    PlayerTrackingError,
    RawDetection,
    TorchVisionBackend,
    VisionBackend,
    raise_if_cancelled,
    select_device,
)
from pb_tokei.vision_tasks.request import TaskKind, VisionTaskRequest

PAYLOAD_VERSION = 1
"""Bump whenever the payload layout changes, so payloads in the old layout are rejected."""

DETECTOR = "detector"
POSE = "pose"

_BATCH_SIZE = 16


class InvalidPayloadError(ValueError):
    """Raised when bytes are not a `player_layer1` payload for the request that should key them."""


def sample_frames_for_segment(start_frame: int, end_frame: int, stride: int) -> tuple[int, ...]:
    """Frames sampled in `[start_frame, end_frame]` at `stride`, always including both endpoints."""
    if start_frame < 0 or end_frame < start_frame:
        raise ValueError(f"Invalid segment range: {start_frame}-{end_frame}")
    if stride < 1:
        raise ValueError(f"Detection stride must be >= 1: {stride}")
    frames = list(range(start_frame, end_frame + 1, stride))
    if frames[-1] != end_frame:
        frames.append(end_frame)
    return tuple(frames)


@dataclass(frozen=True)
class SegmentDetections:
    """Layer 1 cache unit: calibration-free raw detections for one Play Segment."""

    start_frame: int
    end_frame: int
    stride: int
    detector_model: str
    pose_model: str
    sample_frames: tuple[int, ...]
    detections: Mapping[int, tuple[RawDetection, ...]]
    device: DeviceKind


def player_layer1_request(
    video_sha256: str,
    start_frame: int,
    end_frame: int,
    *,
    stride: int,
    detector_model: str,
    pose_model: str,
    method_version: int,
    frame_offset: int = 0,
) -> VisionTaskRequest:
    return VisionTaskRequest(
        task_kind=TaskKind.PLAYER_LAYER1,
        video_sha256=video_sha256,
        start_frame=start_frame,
        end_frame=end_frame,
        frame_offset=frame_offset,
        stride=stride,
        models={DETECTOR: detector_model, POSE: pose_model},
        method_version=method_version,
    )


def cache_key(request: VisionTaskRequest) -> str:
    """Stable hash keying Layer 1 for one Play Segment. Leaves out the frame offset and device.

    Includes `PAYLOAD_VERSION`, so a layout change moves payloads to new keys and the cache's
    file-exists check never counts a payload in the old layout as tracked.
    """
    payload = {
        "layer": 1,
        "task_kind": request.task_kind.value,
        "payload_version": PAYLOAD_VERSION,
        "method_version": request.method_version,
        "video": {"sha256": request.video_sha256},
        "start_frame": request.start_frame,
        "end_frame": request.end_frame,
        "stride": request.stride,
        "detector_model": request.models[DETECTOR],
        "pose_model": request.models[POSE],
    }
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:32]


_shared_backends: dict[tuple[DeviceKind, str, str], TorchVisionBackend] = {}
_shared_backends_lock = threading.Lock()


def shared_backend(
    device: DevicePreference, detector_model: str, pose_model: str
) -> TorchVisionBackend:
    """One backend per device and model pair per process, so model weights load only once."""
    kind = select_device(device)
    key = (kind, detector_model, pose_model)
    with _shared_backends_lock:
        backend = _shared_backends.get(key)
        if backend is None:
            backend = TorchVisionBackend(
                device=kind.value, detector_model=detector_model, pose_model=pose_model
            )
            _shared_backends[key] = backend
        return backend


def prepare(request: VisionTaskRequest) -> None:
    shared_backend("auto", request.models[DETECTOR], request.models[POSE]).load()


def run(
    request: VisionTaskRequest,
    video_path: Path,
    *,
    backend: VisionBackend | None = None,
    on_progress: Callable[[int, int], None] | None = None,
    cancel: threading.Event | None = None,
) -> bytes:
    """Runs Layer 1 on the request's frames of `video_path` and returns the encoded payload."""
    active = (
        backend
        if backend is not None
        else shared_backend("auto", request.models[DETECTOR], request.models[POSE])
    )
    detections = extract(request, video_path, active, on_progress=on_progress, cancel=cancel)
    return encode_payload(request, detections)


def extract(
    request: VisionTaskRequest,
    video_path: Path,
    backend: VisionBackend,
    *,
    batch_size: int = _BATCH_SIZE,
    on_progress: Callable[[int, int], None] | None = None,
    cancel: threading.Event | None = None,
) -> SegmentDetections:
    """Decodes every frame of the request's range from `video_path` and runs `backend` on the
    sampled ones. Fewer decoded frames than the range holds is an error, never a shift."""
    raise_if_cancelled(cancel)
    if not video_path.is_file():
        raise PlayerTrackingError(f"Source video not found: {video_path}")

    samples = sample_frames_for_segment(request.start_frame, request.end_frame, request.stride)
    sample_set = set(samples)
    expected = request.end_frame - request.start_frame + 1

    cap = cv2.VideoCapture(str(video_path))
    if not cap.isOpened():
        cap.release()
        raise PlayerTrackingError(f"Could not open video for Player Tracking: {video_path}")

    detections_by_frame: dict[int, tuple[RawDetection, ...]] = {}
    batch_frames: list[int] = []
    batch_imgs: list[np.ndarray] = []
    decoded = 0

    def flush_batch() -> None:
        if not batch_imgs:
            return
        raise_if_cancelled(cancel)
        batch_out = backend.detect_batch(batch_imgs)
        for f_num, dets in zip(batch_frames, batch_out, strict=True):
            detections_by_frame[f_num] = dets
        batch_frames.clear()
        batch_imgs.clear()
        if on_progress is not None:
            on_progress(len(detections_by_frame), len(samples))

    try:
        cap.set(cv2.CAP_PROP_POS_FRAMES, request.start_frame - request.frame_offset)
        for frame_num in range(request.start_frame, request.end_frame + 1):
            raise_if_cancelled(cancel)
            if frame_num in sample_set:
                ok, frame_bgr = cap.read()
                if not ok or frame_bgr is None:
                    break
                batch_frames.append(frame_num)
                batch_imgs.append(frame_bgr)
                if len(batch_imgs) >= batch_size:
                    flush_batch()
            elif not cap.grab():
                break
            decoded += 1
        if decoded == expected:
            flush_batch()
    finally:
        cap.release()

    if decoded != expected:
        raise PlayerTrackingError(
            f"Video ended early or failed to decode: got {decoded} of {expected} frames of "
            f"Play Segment {request.start_frame}-{request.end_frame} from {video_path}, "
            f"whose first frame is frame {request.frame_offset}"
        )
    return SegmentDetections(
        start_frame=request.start_frame,
        end_frame=request.end_frame,
        stride=request.stride,
        detector_model=request.models[DETECTOR],
        pose_model=request.models[POSE],
        sample_frames=samples,
        detections=detections_by_frame,
        device=backend.device,
    )


def _meta(request: VisionTaskRequest) -> dict[str, object]:
    return {
        "task_kind": request.task_kind.value,
        "payload_version": PAYLOAD_VERSION,
        "method_version": request.method_version,
        "start_frame": request.start_frame,
        "end_frame": request.end_frame,
        "stride": request.stride,
        "detector_model": request.models[DETECTOR],
        "pose_model": request.models[POSE],
    }


def encode_payload(request: VisionTaskRequest, detections: SegmentDetections) -> bytes:
    """Serialises `detections` for `request` to one compressed `.npz` file."""
    offsets = np.zeros(len(detections.sample_frames) + 1, dtype=np.int32)
    all_boxes: list[list[float]] = []
    all_ankles: list[list[float]] = []
    all_embs: list[np.ndarray] = []

    for idx, frame_num in enumerate(detections.sample_frames):
        for d in detections.detections.get(frame_num, ()):
            all_boxes.append([d.x1, d.y1, d.x2, d.y2, d.score])
            la = d.left_ankle if d.left_ankle is not None else (np.nan, np.nan, -1.0)
            ra = d.right_ankle if d.right_ankle is not None else (np.nan, np.nan, -1.0)
            all_ankles.append([la[0], la[1], la[2], ra[0], ra[1], ra[2]])
            all_embs.append(
                d.appearance.astype(np.float32)
                if d.appearance is not None and len(d.appearance) == APPEARANCE_DIM
                else np.zeros(APPEARANCE_DIM, dtype=np.float32)
            )
        offsets[idx + 1] = len(all_boxes)

    meta = _meta(request) | {"device": detections.device.value}
    out = io.BytesIO()
    np.savez_compressed(
        out,
        allow_pickle=False,
        meta=np.frombuffer(json.dumps(meta, sort_keys=True).encode("utf-8"), dtype=np.uint8),
        sample_frames=np.array(detections.sample_frames, dtype=np.int32),
        offsets=offsets,
        boxes=np.array(all_boxes, dtype=np.float32).reshape(-1, 5),
        ankles=np.array(all_ankles, dtype=np.float32).reshape(-1, 6),
        embeddings=(
            np.stack(all_embs).astype(np.float16)
            if all_embs
            else np.zeros((0, APPEARANCE_DIM), dtype=np.float16)
        ),
    )
    return out.getvalue()


def decode_payload(request: VisionTaskRequest, data: bytes) -> SegmentDetections:
    """Parses a payload, raising `InvalidPayloadError` unless it is one `request` produced."""
    try:
        with np.load(io.BytesIO(data), allow_pickle=False) as npz:
            meta = json.loads(bytes(npz["meta"].tolist()).decode("utf-8"))
            device = DeviceKind(meta.pop("device"))
            sample_frames = tuple(int(f) for f in npz["sample_frames"].tolist())
            offsets = npz["offsets"]
            boxes = npz["boxes"]
            ankles = npz["ankles"]
            embeddings = npz["embeddings"]
    except (
        OSError,
        ValueError,
        KeyError,
        AttributeError,
        EOFError,
        zipfile.BadZipFile,
        zlib.error,
    ) as exc:
        raise InvalidPayloadError(f"Not a player_layer1 payload: {exc}") from exc

    if meta != _meta(request):
        raise InvalidPayloadError(f"Payload is for {meta}, not {_meta(request)}")
    expected_samples = sample_frames_for_segment(
        request.start_frame, request.end_frame, request.stride
    )
    if sample_frames != expected_samples or offsets.shape != (len(sample_frames) + 1,):
        raise InvalidPayloadError("Payload sample frames do not match the request")
    n = len(boxes)
    if (
        offsets[0] != 0
        or offsets[-1] != n
        or np.any(np.diff(offsets) < 0)
        or boxes.shape != (n, 5)
        or ankles.shape != (n, 6)
        or embeddings.shape != (n, APPEARANCE_DIM)
    ):
        raise InvalidPayloadError("Payload arrays are inconsistent")

    dets_by_frame: dict[int, tuple[RawDetection, ...]] = {}
    for idx, frame_num in enumerate(sample_frames):
        frame_list: list[RawDetection] = []
        for k in range(int(offsets[idx]), int(offsets[idx + 1])):
            la_c = float(ankles[k, 2])
            ra_c = float(ankles[k, 5])
            left_ankle = (
                (float(ankles[k, 0]), float(ankles[k, 1]), la_c)
                if la_c >= 0.0 and np.isfinite(ankles[k, 0]) and np.isfinite(ankles[k, 1])
                else None
            )
            right_ankle = (
                (float(ankles[k, 3]), float(ankles[k, 4]), ra_c)
                if ra_c >= 0.0 and np.isfinite(ankles[k, 3]) and np.isfinite(ankles[k, 4])
                else None
            )
            frame_list.append(
                RawDetection(
                    x1=float(boxes[k, 0]),
                    y1=float(boxes[k, 1]),
                    x2=float(boxes[k, 2]),
                    y2=float(boxes[k, 3]),
                    score=float(boxes[k, 4]),
                    left_ankle=left_ankle,
                    right_ankle=right_ankle,
                    appearance=np.array(embeddings[k], dtype=np.float32),
                )
            )
        dets_by_frame[frame_num] = tuple(frame_list)

    return SegmentDetections(
        start_frame=request.start_frame,
        end_frame=request.end_frame,
        stride=request.stride,
        detector_model=request.models[DETECTOR],
        pose_model=request.models[POSE],
        sample_frames=sample_frames,
        detections=dets_by_frame,
        device=device,
    )
