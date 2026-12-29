"""The request every Task Kind takes: which frames of which video to run which models over."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from enum import StrEnum
from typing import Any

from pydantic import BaseModel, ConfigDict


class TaskKind(StrEnum):
    PLAYER_LAYER1 = "player_layer1"
    BALL = "ball"
    BALL_EVENTS = "ball_events"


class KindVersion(BaseModel):
    """What one Task Kind computes: payloads match only between runs of the same version."""

    model_config = ConfigDict(frozen=True)

    method_version: int
    payload_version: int
    models: dict[str, str]


class InvalidPayloadError(ValueError):
    """Raised when bytes are not a Task Kind's payload for the request that should key them."""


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
class VisionTaskRequest:
    """One Vision Task over Play Segment frames `[start_frame, end_frame]` (absolute frames).

    The input video's first frame is absolute frame `frame_offset`: 0 for the whole converted
    video, or the keyframe a stream-copied range starts on, which may sit before `start_frame`.
    `models` maps each model role of the Task Kind to its model ID. `inputs` names what a Task Kind
    that builds on other results was given, such as their cache keys.
    """

    task_kind: TaskKind
    video_sha256: str
    start_frame: int
    end_frame: int
    frame_offset: int
    stride: int
    models: Mapping[str, str]
    method_version: int
    inputs: Mapping[str, str] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if not 0 <= self.frame_offset <= self.start_frame <= self.end_frame:
            raise ValueError(
                f"Invalid Vision Task range: frames {self.start_frame}-{self.end_frame} "
                f"from a video starting at frame {self.frame_offset}"
            )
        if self.stride < 1:
            raise ValueError(f"Vision Task stride must be >= 1: {self.stride}")

    def sample_frames(self) -> tuple[int, ...]:
        """The frames the Task Kind runs on: every `stride`-th frame and both endpoints."""
        return sample_frames_for_segment(self.start_frame, self.end_frame, self.stride)

    def to_json(self) -> dict[str, Any]:
        """The request as JSON-compatible values, to send to a `cloud` worker."""
        return {
            "task_kind": self.task_kind.value,
            "video_sha256": self.video_sha256,
            "start_frame": self.start_frame,
            "end_frame": self.end_frame,
            "frame_offset": self.frame_offset,
            "stride": self.stride,
            "models": dict(self.models),
            "method_version": self.method_version,
        } | ({"inputs": dict(self.inputs)} if self.inputs else {})

    @classmethod
    def from_json(cls, data: Mapping[str, Any]) -> VisionTaskRequest:
        """Parses `to_json` output, raising `ValueError` or `KeyError` if it is not a request."""
        return cls(
            task_kind=TaskKind(data["task_kind"]),
            video_sha256=str(data["video_sha256"]),
            start_frame=int(data["start_frame"]),
            end_frame=int(data["end_frame"]),
            frame_offset=int(data["frame_offset"]),
            stride=int(data["stride"]),
            models={str(role): str(model) for role, model in data["models"].items()},
            method_version=int(data["method_version"]),
            inputs={str(name): str(key) for name, key in data.get("inputs", {}).items()},
        )
