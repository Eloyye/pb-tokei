"""`ball_events` Task Kind: how likely each frame of one Play Segment is a contact or a bounce
(ADR 0035).

Reads the ball's track and the people near it, which the app works out from the `ball` and
`player_layer1` payloads and uploads as this task's inputs, and cuts a small picture around the ball
from the footage. Two kinds of network score every frame and their scores are averaged.
`EVENT_MODELS` pins each event model by ID. Calibration-free, so a new Calibration never needs a new
run. The payload is a compressed `.npz` of the scores: the app picks the events.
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
from typing import Any, Protocol, runtime_checkable

import numpy as np

from pb_tokei.ball_event_crops import crop_centres, cut, pack, unpack
from pb_tokei.ball_event_model import MARKS, EventTrack, features
from pb_tokei.player_vision import (
    DeviceKind,
    DevicePreference,
    PlayerTrackingError,
    default_model_cache_dir,
    raise_if_cancelled,
    select_device,
)
from pb_tokei.vision_tasks.ball import (
    BALL,
    TRACKNETV3_PICKLEBALL_V3_OVERLAP_MODEL_ID,
    PrivateR2,
    WeightsSource,
    ensure_file,
)
from pb_tokei.vision_tasks.frames import read_frames
from pb_tokei.vision_tasks.request import InvalidPayloadError, TaskKind, VisionTaskRequest

PAYLOAD_VERSION = 1
"""Bump whenever the payload layout changes, so payloads in the old layout are rejected."""

METHOD_VERSION = 1
"""Bump whenever the same inputs and footage would give different scores."""

EVENTS = "events"
"""The model role of the networks. A request also names the ball model, as `ball.BALL`."""

MAX_SCORED_FRAMES = 600
"""Longest stretch scored in one go. The networks normalise over everything they are given, and
their accuracy was measured on Label Clips of up to about this length."""

SCORE_CONTEXT_FRAMES = 64
"""Frames either side of a stretch that the networks see and don't score. At least their
`event_networks.REACH_FRAMES`, which a test checks, as importing it here would load PyTorch."""


@dataclass(frozen=True)
class EventModel:
    """An event model's pinned weights, and the score a frame must reach to be an event."""

    source: WeightsSource
    filename: str
    sha256: str
    contact_threshold: float
    bounce_threshold: float
    reads_coloured_tracks: bool = False
    """Whether it learned from ball tracks chosen with the help of colour
    (`pb_tokei.ball_colour`), as `ball-events train` now gives its networks. A model does worse on
    the kind it didn't learn from."""

    @property
    def thresholds(self) -> tuple[float, float]:
        """In the order of `MARKS`."""
        return self.contact_threshold, self.bounce_threshold


def event_weights_key(sha256: str) -> str:
    """Where an event model's weights live in private R2: their sha256 names them."""
    return f"event-training/{sha256}/weights.pth"


PICKLEBALL_V1_EVENT_MODEL_ID = "ball-events/pickleball-v1"
"""Three path networks and three image networks trained on the checked Label Clips of nine
tournaments (docs/adr/0035)."""

PICKLEBALL_V2_EVENT_MODEL_ID = "ball-events/pickleball-v2"
"""`ball-events/pickleball-v1` retrained on more Label Clips and on the tracks of
`tracknetv3/pickleball-v3-overlap` (docs/ball-model-choice.md)."""

PICKLEBALL_V3_EVENT_MODEL_ID = "ball-events/pickleball-v3"
"""`ball-events/pickleball-v2` retrained after ball tracking began choosing between the ball and a
paddle beside it (docs/ball-model-choice.md)."""

DEFAULT_EVENT_MODEL_ID = PICKLEBALL_V1_EVENT_MODEL_ID

_EVENT_MODEL_FOR_BALL_MODEL: Mapping[str, str] = {
    TRACKNETV3_PICKLEBALL_V3_OVERLAP_MODEL_ID: PICKLEBALL_V3_EVENT_MODEL_ID,
}


def event_model_for(ball_model: str) -> str:
    """The event model that learned from tracks like this ball model's. On another ball model's
    tracks its scores are worse."""
    return _EVENT_MODEL_FOR_BALL_MODEL.get(ball_model, DEFAULT_EVENT_MODEL_ID)


_PICKLEBALL_V1_SHA256 = "a2d83a0add71f978c4c25b05af0bd394db48699a34ef140f2d7067580d9cb922"
_PICKLEBALL_V2_SHA256 = "ff55c41739a0dac4393eaf58cae6ba95dcdb4fcf283dd584d3b04db4f470668d"
_PICKLEBALL_V3_SHA256 = "470cc97f528673a606eeb421f45675d6a09f5b9da6fe22c33f2ada7cde6033d9"

EVENT_MODELS: Mapping[str, EventModel] = {
    PICKLEBALL_V1_EVENT_MODEL_ID: EventModel(
        source=PrivateR2(event_weights_key(_PICKLEBALL_V1_SHA256)),
        filename="ball_events_pickleball_v1.pth",
        sha256=_PICKLEBALL_V1_SHA256,
        contact_threshold=0.45,
        bounce_threshold=0.50,
    ),
    PICKLEBALL_V2_EVENT_MODEL_ID: EventModel(
        source=PrivateR2(event_weights_key(_PICKLEBALL_V2_SHA256)),
        filename="ball_events_pickleball_v2.pth",
        sha256=_PICKLEBALL_V2_SHA256,
        contact_threshold=0.45,
        bounce_threshold=0.45,
    ),
    PICKLEBALL_V3_EVENT_MODEL_ID: EventModel(
        source=PrivateR2(event_weights_key(_PICKLEBALL_V3_SHA256)),
        filename="ball_events_pickleball_v3.pth",
        sha256=_PICKLEBALL_V3_SHA256,
        contact_threshold=0.45,
        bounce_threshold=0.50,
    ),
}
"""Every event model by ID. An entry never changes once used, because cached scores are keyed by
the ID."""


def served_models() -> dict[str, str]:
    """Every event model a worker serves, with its pinned sha256, by ID."""
    return {model: pinned.sha256 for model, pinned in EVENT_MODELS.items()}


def ball_events_request(
    video_sha256: str,
    start_frame: int,
    end_frame: int,
    *,
    model: str,
    ball_model: str,
    inputs: Mapping[str, str],
    method_version: int = METHOD_VERSION,
) -> VisionTaskRequest:
    """`inputs` names what the track was worked out from, and so keys the result."""
    return VisionTaskRequest(
        task_kind=TaskKind.BALL_EVENTS,
        video_sha256=video_sha256,
        start_frame=start_frame,
        end_frame=end_frame,
        frame_offset=0,
        stride=1,
        models={EVENTS: model, BALL: ball_model},
        method_version=method_version,
        inputs=inputs,
    )


def cache_key(request: VisionTaskRequest) -> str:
    """Stable hash keying one Play Segment's scores. Leaves out the frame offset and device."""
    payload = {
        "task_kind": request.task_kind.value,
        "payload_version": PAYLOAD_VERSION,
        "method_version": request.method_version,
        "video": {"sha256": request.video_sha256},
        "start_frame": request.start_frame,
        "end_frame": request.end_frame,
        "models": dict(request.models),
        "inputs": dict(request.inputs),
    }
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:32]


# --- Inputs and payload ------------------------------------------------------------------------

_LOAD_ERRORS = (
    OSError,
    ValueError,
    KeyError,
    TypeError,
    AttributeError,
    EOFError,
    zipfile.BadZipFile,
    zlib.error,
)


def encode_inputs(track: EventTrack) -> bytes:
    out = io.BytesIO()
    np.savez_compressed(
        out,
        allow_pickle=False,
        first_frame=np.array(track.first_frame, dtype=np.int64),
        ball=track.ball,
        interpolated=track.interpolated,
        repeated=track.repeated,
        boxes=track.boxes,
    )
    return out.getvalue()


def decode_inputs(request: VisionTaskRequest, data: bytes) -> EventTrack:
    """Parses `encode_inputs` output, raising `InvalidPayloadError` unless it covers `request`."""
    try:
        with np.load(io.BytesIO(data), allow_pickle=False) as npz:
            track = EventTrack(
                first_frame=int(npz["first_frame"]),
                ball=npz["ball"],
                interpolated=npz["interpolated"],
                repeated=npz["repeated"],
                boxes=npz["boxes"],
            )
    except _LOAD_ERRORS as exc:
        raise InvalidPayloadError(f"Not ball_events inputs: {exc}") from exc
    frames = request.end_frame - request.start_frame + 1
    if track.first_frame != request.start_frame or len(track.ball) != frames:
        raise InvalidPayloadError("The ball_events inputs don't cover the Play Segment")
    return track


@dataclass(frozen=True)
class SegmentEventScores:
    """`scores[i]` is frame `start_frame + i`: how likely it is each of `MARKS`, from 0 to 1."""

    start_frame: int
    end_frame: int
    model: str
    scores: np.ndarray
    device: DeviceKind


def _meta(request: VisionTaskRequest) -> dict[str, object]:
    return {
        "task_kind": request.task_kind.value,
        "payload_version": PAYLOAD_VERSION,
        "method_version": request.method_version,
        "start_frame": request.start_frame,
        "end_frame": request.end_frame,
        "models": dict(request.models),
        "inputs": dict(request.inputs),
    }


def encode_payload(request: VisionTaskRequest, scores: np.ndarray, device: DeviceKind) -> bytes:
    meta = _meta(request) | {"device": device.value}
    out = io.BytesIO()
    np.savez_compressed(
        out,
        allow_pickle=False,
        meta=np.frombuffer(json.dumps(meta, sort_keys=True).encode("utf-8"), dtype=np.uint8),
        scores=scores.astype(np.float32),
    )
    return out.getvalue()


def decode_payload(request: VisionTaskRequest, data: bytes) -> SegmentEventScores:
    """Parses a payload, raising `InvalidPayloadError` unless it is one `request` produced."""
    try:
        with np.load(io.BytesIO(data), allow_pickle=False) as npz:
            meta = json.loads(bytes(npz["meta"].tolist()).decode("utf-8"))
            device = DeviceKind(meta.pop("device"))
            scores = npz["scores"]
    except _LOAD_ERRORS as exc:
        raise InvalidPayloadError(f"Not a ball_events payload: {exc}") from exc
    if meta != _meta(request):
        raise InvalidPayloadError(f"Payload is for {meta}, not {_meta(request)}")
    frames = request.end_frame - request.start_frame + 1
    if scores.dtype != np.float32 or scores.shape != (frames, len(MARKS)):
        raise InvalidPayloadError("Payload does not hold one row of scores per frame")
    if not np.all((scores >= 0) & (scores <= 1)):
        raise InvalidPayloadError("Payload has a score outside 0 to 1")
    return SegmentEventScores(
        request.start_frame, request.end_frame, request.models[EVENTS], scores, device
    )


# --- Running it --------------------------------------------------------------------------------


@runtime_checkable
class BallEventBackend(Protocol):
    """Scores one stretch of a track."""

    device: DeviceKind

    def load(self) -> None: ...

    def score_events(self, inputs: np.ndarray, crops: np.ndarray) -> np.ndarray:
        """`(frames, 2)` scores from `(frames, FEATURE_COUNT)` inputs and the frames'
        `(3, CROP_PX, CROP_PX)` RGB `uint8` crops."""
        ...


def score_spans(frames: int) -> list[tuple[slice, slice]]:
    """Stretches covering `frames` rows: the rows the networks see, and the part of their output
    that is kept."""
    spans = []
    for start in range(0, frames, MAX_SCORED_FRAMES):
        end = min(frames, start + MAX_SCORED_FRAMES)
        first = max(0, start - SCORE_CONTEXT_FRAMES)
        seen = slice(first, min(frames, end + SCORE_CONTEXT_FRAMES))
        spans.append((seen, slice(start - first, end - first)))
    return spans


def run(
    request: VisionTaskRequest,
    video_path: Path,
    *,
    inputs: bytes,
    backend: Any = None,
    on_progress: Callable[[int, int], None] | None = None,
    cancel: threading.Event | None = None,
) -> bytes:
    """Scores every frame of the request's range of `video_path` and returns the payload."""
    if backend is not None and not isinstance(backend, BallEventBackend):
        raise TypeError(
            f"A ball_events Vision Task needs a BallEventBackend, not {type(backend).__name__}"
        )
    active = backend if backend is not None else shared_backend("auto", request.models[EVENTS])
    track = decode_inputs(request, inputs)
    frames = len(track.ball)
    centres = crop_centres(track)
    if centres is None:
        # With no ball there is nothing to look around, and no event to find.
        return encode_payload(request, np.zeros((frames, len(MARKS))), active.device)
    cuts = [
        cut(frame_bgr, centre)
        for (_, frame_bgr), centre in zip(
            read_frames(request, video_path, None, cancel), centres, strict=True
        )
    ]
    # Through JPEG, as the networks learned from.
    crops = unpack(pack(cuts))
    path = features(track)
    parts = []
    for seen, kept in score_spans(frames):
        raise_if_cancelled(cancel)
        parts.append(active.score_events(path[seen], crops[seen])[kept])
        if on_progress is not None:
            on_progress(sum(map(len, parts)), frames)
    return encode_payload(request, np.concatenate(parts), active.device)


class EventNetworksBackend:
    """An event model's networks on CUDA, Apple MPS or CPU, loaded on first use."""

    def __init__(
        self,
        *,
        device: DevicePreference = "auto",
        model: str = DEFAULT_EVENT_MODEL_ID,
        model_cache_dir: Path | None = None,
    ) -> None:
        if model not in EVENT_MODELS:
            raise PlayerTrackingError(
                f"Unknown event model {model!r}. Known event models: "
                f"{', '.join(sorted(EVENT_MODELS))}"
            )
        self._pinned = EVENT_MODELS[model]
        self.device = select_device(device)
        self._cache_dir = default_model_cache_dir() if model_cache_dir is None else model_cache_dir
        self._networks: tuple[list[Any], list[Any]] | None = None

    def load(self) -> None:
        if self._networks is not None:
            return
        import torch

        from pb_tokei.vision_tasks.event_networks import load_event_networks

        path = ensure_file(
            self._pinned.source,
            self._pinned.sha256,
            self._cache_dir / "ball-events" / self._pinned.filename,
        )
        self._networks = load_event_networks(path.read_bytes(), torch.device(self.device.value))

    def score_events(self, inputs: np.ndarray, crops: np.ndarray) -> np.ndarray:
        import torch

        from pb_tokei.vision_tasks.event_networks import average_scores

        self.load()
        assert self._networks is not None
        device = torch.device(self.device.value)
        return average_scores(
            *self._networks, torch.from_numpy(inputs).to(device), torch.from_numpy(crops).to(device)
        )


_shared_backends: dict[tuple[DeviceKind, str], EventNetworksBackend] = {}
_shared_backends_lock = threading.Lock()


def shared_backend(device: DevicePreference, model: str) -> EventNetworksBackend:
    """One backend per device and model per process, so the weights load only once."""
    kind = select_device(device)
    with _shared_backends_lock:
        backend = _shared_backends.get((kind, model))
        if backend is None:
            backend = EventNetworksBackend(device=kind.value, model=model)
            _shared_backends[(kind, model)] = backend
        return backend


def prepare(request: VisionTaskRequest) -> None:
    shared_backend("auto", request.models[EVENTS]).load()
