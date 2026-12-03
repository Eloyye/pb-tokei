"""The request every Task Kind takes: which frames of which video to run which models over."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from enum import StrEnum
from typing import Any


class TaskKind(StrEnum):
    PLAYER_LAYER1 = "player_layer1"


@dataclass(frozen=True)
class VisionTaskRequest:
    """One Vision Task over Play Segment frames `[start_frame, end_frame]` (absolute frames).

    The input video's first frame is absolute frame `frame_offset`: 0 for the whole converted
    video, or the keyframe a stream-copied range starts on, which may sit before `start_frame`.
    `models` maps each model role of the Task Kind to its model ID.
    """

    task_kind: TaskKind
    video_sha256: str
    start_frame: int
    end_frame: int
    frame_offset: int
    stride: int
    models: Mapping[str, str]
    method_version: int

    def __post_init__(self) -> None:
        if not 0 <= self.frame_offset <= self.start_frame <= self.end_frame:
            raise ValueError(
                f"Invalid Vision Task range: frames {self.start_frame}-{self.end_frame} "
                f"from a video starting at frame {self.frame_offset}"
            )
        if self.stride < 1:
            raise ValueError(f"Vision Task stride must be >= 1: {self.stride}")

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
        }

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
        )
