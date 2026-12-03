"""Cut Play Segment ranges from a converted video and upload them to object storage (ADR 0019)."""

from __future__ import annotations

import contextlib
import math
import os
import subprocess
import tempfile
import threading
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

from pb_tokei.convert import KEYFRAME_INTERVAL, TARGET_FPS, video_sha256
from pb_tokei.process import (
    CommandRunner,
    LineCallback,
    StreamRunner,
    as_stream_runner,
    stream_subprocess,
)
from pb_tokei.vision_tasks.platform import ObjectStore

PART_SIZE = 8 * 1024 * 1024
"""R2 needs every part but the last to be the same size, at least 5 MiB."""

_UPLOAD_ID_SUFFIX = ".upload-id"


class ClipCutError(RuntimeError):
    """Raised when ffmpeg cannot cut a Play Segment's range."""


class UploadCancelledError(RuntimeError):
    """Raised when an upload is cancelled. Nothing is left under the clip's key."""


@dataclass(frozen=True)
class FootageClip:
    """A Play Segment's range cut from a converted video.

    Clip frame `i` is video frame `frame_offset + i`. `key` is content-addressed, so the same
    range of the same video always maps to the same object.
    """

    path: Path
    key: str
    frame_offset: int


def clip_key(video_sha: str, start_frame: int, end_frame: int) -> str:
    return f"footage/{video_sha}/{start_frame}-{end_frame}.mp4"


def cut_play_segment(
    video: Path,
    start_frame: int,
    end_frame: int,
    clips_dir: Path,
    *,
    run: CommandRunner | StreamRunner | None = None,
    cancel: threading.Event | None = None,
) -> FootageClip:
    """Cuts frames `start_frame..end_frame` (inclusive) of a converted video by stream copy.

    The clip starts on the keyframe at or before `start_frame` and runs to a keyframe boundary
    after `end_frame`, or to the end of the video. It is written under `clips_dir` at a path that
    mirrors its key. An existing clip is reused, so a resumed upload reads the same bytes.
    """
    if not 0 <= start_frame <= end_frame:
        raise ValueError(f"invalid Play Segment range {start_frame}-{end_frame}")
    key = clip_key(video_sha256(video), start_frame, end_frame)
    frame_offset = start_frame - start_frame % KEYFRAME_INTERVAL
    clip = FootageClip(clips_dir / key, key, frame_offset)
    if clip.path.is_file() and clip.path.stat().st_size > 0:
        return clip

    frame_count = math.ceil((end_frame - frame_offset + 1) / KEYFRAME_INTERVAL) * KEYFRAME_INTERVAL
    clip.path.parent.mkdir(parents=True, exist_ok=True)
    fd, raw_temp = tempfile.mkstemp(dir=clip.path.parent, prefix=".cut.", suffix=".tmp.mp4")
    os.close(fd)
    temp = Path(raw_temp)
    try:
        args = [
            "ffmpeg",
            "-v",
            "error",
            "-y",
            "-ss",
            f"{frame_offset / TARGET_FPS:.6f}",
            "-i",
            str(video),
            "-map",
            "0:v:0",
            "-c",
            "copy",
            "-frames:v",
            str(frame_count),
            "-an",
            "-map_metadata",
            "-1",
            "-fflags",
            "+bitexact",
            "-movflags",
            "+faststart",
            str(temp),
        ]
        result = as_stream_runner(run, _default_run)(args, cancel=cancel)
        if result.returncode != 0:
            raise ClipCutError(f"ffmpeg failed to cut {key}: {(result.stderr or '').strip()}")
        if temp.stat().st_size == 0:
            raise ClipCutError(f"ffmpeg produced an empty clip for {key}")
        temp.replace(clip.path)
    except BaseException:
        with contextlib.suppress(OSError):
            temp.unlink(missing_ok=True)
        raise
    return clip


def upload_clip(
    store: ObjectStore,
    clip: FootageClip,
    *,
    cancel: threading.Event | None = None,
    part_size: int = PART_SIZE,
) -> bool:
    """Uploads `clip` to `clip.key` by multipart upload. Returns False if the key already existed.

    The upload id is kept in a file beside the clip until the upload completes, so a call after
    a failure uploads only the missing parts. `cancel` is checked before each part. Cancelling
    aborts the upload and raises `UploadCancelledError`.
    """
    if store.exists(clip.key):
        return False
    id_file = clip.path.with_name(clip.path.name + _UPLOAD_ID_SUFFIX)
    upload_id, parts = _resume(store, clip.key, id_file)
    if upload_id is None:
        upload_id = store.start_multipart(clip.key)
        id_file.write_text(upload_id)

    part_count = max(1, math.ceil(clip.path.stat().st_size / part_size))
    with clip.path.open("rb") as f:
        for part_number in range(1, part_count + 1):
            if part_number in parts:
                continue
            if cancel is not None and cancel.is_set():
                store.abort_multipart(clip.key, upload_id)
                id_file.unlink(missing_ok=True)
                raise UploadCancelledError(f"upload of {clip.key} cancelled")
            f.seek((part_number - 1) * part_size)
            parts[part_number] = store.put_part(clip.key, upload_id, part_number, f.read(part_size))
    store.complete_multipart(clip.key, upload_id, parts)
    id_file.unlink(missing_ok=True)
    return True


def upload_play_segment(
    store: ObjectStore,
    video: Path,
    start_frame: int,
    end_frame: int,
    clips_dir: Path,
    *,
    run: CommandRunner | StreamRunner | None = None,
    cancel: threading.Event | None = None,
) -> FootageClip:
    """Cuts a Play Segment's range and uploads it unless its key is already in `store`."""
    clip = cut_play_segment(video, start_frame, end_frame, clips_dir, run=run, cancel=cancel)
    upload_clip(store, clip, cancel=cancel)
    return clip


def _resume(store: ObjectStore, key: str, id_file: Path) -> tuple[str | None, dict[int, str]]:
    try:
        upload_id = id_file.read_text().strip()
        return upload_id, store.uploaded_parts(key, upload_id)
    except FileNotFoundError, KeyError:
        return None, {}


def _default_run(
    args: Sequence[str],
    *,
    on_stdout_line: LineCallback | None = None,
    on_stderr_line: LineCallback | None = None,
    cancel: threading.Event | None = None,
) -> subprocess.CompletedProcess[str]:
    try:
        return stream_subprocess(
            args,
            on_stdout_line=on_stdout_line,
            on_stderr_line=on_stderr_line,
            cancel=cancel,
            capture_stdout=False,
        )
    except FileNotFoundError as exc:
        raise ClipCutError("ffmpeg is not installed or not on PATH") from exc
