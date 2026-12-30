"""Cloud GPU cost estimation, spending guardrails, and measured run history (ADR 0019).

Pure cost math and typed models live here with per-user persistence in `state_dir()`.
Guardrails and measured runs each get their own file, separate from `state.json` and the
Rally Log. No FastAPI or network imports belong here.
"""

from __future__ import annotations

import json
import math
import statistics
import threading
from collections.abc import Mapping, Sequence
from enum import StrEnum
from pathlib import Path
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError

from pb_tokei.state import atomic_write_text, state_dir
from pb_tokei.vision_tasks.ball import BALL, BALL_WEIGHTS
from pb_tokei.vision_tasks.request import TaskKind

DEFAULT_GPU = "L4"
DEFAULT_TASK_TIMEOUT_SECONDS = 300
GPU_PRICE_PER_SECOND_USD: Mapping[str, float] = {"L4": 0.000222}
"""Published per-second GPU rates on Modal (`L4`: $0.80/hr)."""

CPU_CORE_PRICE_PER_SECOND_USD = 0.0000131
MEMORY_GIB_PRICE_PER_SECOND_USD = 0.00000222
"""Modal's published Function prices, read on 27 December 2026."""

FIXED_GPU_SECONDS_PER_FRAME: Mapping[TaskKind, float] = {
    TaskKind.PLAYER_LAYER1: 0.070,
    TaskKind.BALL: 0.014,
    TaskKind.BALL_EVENTS: 0.003,
}
"""Baseline GPU-seconds per sampled frame before enough real runs exist. `player_layer1`: 10.55 s
warm median for 151 sampled frames on an L4 in `docs/cloud-gpu.md`. `ball`: 0.0141 s median
(0.0137-0.0169) over 42 runs and 52,423 frames of the WASB-SBDT tennis checkpoint on an
L4 in `docs/cloud-gpu.md`; every frame is a sampled frame. `wasb-sbdt/pickleball-v1` runs the same
network on the same input, and its Training Round measured 0.0079 s for the model alone, so the
figure stands. `ball_events` was measured on 11 Play Segments, 15,729 frames."""

OVERLAP_GPU_SECONDS_PER_FRAME = 0.05
"""Baseline GPU-seconds per frame of a ball model that overlaps its windows. Measured with a window
from every frame on 11 Play Segments, 8,439 frames (docs/cloud-gpu.md)."""

DEFAULT_COLD_START_SECONDS = 25.0
"""Midpoint of the 20-30 s cold start measured in `docs/cloud-gpu.md`."""

MIN_RUNS_FOR_MEDIAN = 5
MAX_RECORDED_RUNS = 100

DEFAULT_MAX_BATCH_COST_USD = 2.0
MIN_MAX_BATCH_COST_USD = 0.01
MAX_MAX_BATCH_COST_USD = 1000.0

GUARDRAILS_FILE = "cloud_guardrails.json"
RUNS_FILE = "cloud_runs.json"

_guardrails_lock = threading.Lock()


class EstimateBasis(StrEnum):
    FIXED = "fixed"
    MEDIAN = "median"


class CloudRunRecord(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    task_kind: TaskKind
    device: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]
    frames: int = Field(ge=1, strict=True)
    gpu_seconds: float = Field(gt=0, allow_inf_nan=False, strict=True)
    models: dict[str, str]
    method_version: int = Field(ge=1, strict=True)


class CloudGuardrails(BaseModel):
    """Per-user cloud spending guardrails stored in `state_dir()/cloud_guardrails.json`."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    max_batch_cost_usd: float = Field(
        default=DEFAULT_MAX_BATCH_COST_USD,
        ge=MIN_MAX_BATCH_COST_USD,
        le=MAX_MAX_BATCH_COST_USD,
        allow_inf_nan=False,
        strict=True,
    )


class CloudBatchEstimate(BaseModel):
    """Estimated GPU cost, wall-clock duration, and guardrail decision for one cloud batch."""

    model_config = ConfigDict(frozen=True)

    task_kind: TaskKind
    gpu: str
    segment_count: int
    skipped_segments: int
    frames: int
    gpu_seconds_per_frame: float
    basis: EstimateBasis
    sample_count: int
    min_samples_for_median: int
    cold_start_seconds: float
    compute_gpu_seconds: float
    estimated_gpu_seconds: float
    price_per_second_usd: float
    estimated_cost_usd: float
    estimated_wall_seconds: float
    max_batch_cost_usd: float
    refused: bool
    refusal_reason: str | None


class CloudGuardrailsError(RuntimeError):
    """Raised when `cloud_guardrails.json` cannot be read, parsed, or saved."""


class CloudBatchRefusedError(RuntimeError):
    def __init__(self, estimate: CloudBatchEstimate) -> None:
        self.estimate = estimate
        super().__init__(
            estimate.refusal_reason or "Estimated cloud cost exceeds the per-batch spending limit."
        )


def fixed_gpu_seconds_per_frame(
    task_kind: TaskKind, models: Mapping[str, str] | None = None
) -> float:
    """The baseline for `task_kind` run with `models`."""
    weights = BALL_WEIGHTS.get((models or {}).get(BALL, ""))
    if task_kind is TaskKind.BALL and weights is not None and weights.overlaps_windows:
        return OVERLAP_GPU_SECONDS_PER_FRAME
    return FIXED_GPU_SECONDS_PER_FRAME[task_kind]


def format_usd(amount: float) -> str:
    if 0 < amount < 0.01:
        return f"${amount:.3f}"
    return f"${amount:.2f}"


def matching_runs(
    runs: Sequence[CloudRunRecord],
    *,
    task_kind: TaskKind,
    gpu: str,
    models: Mapping[str, str] | None = None,
    method_version: int | None = None,
) -> list[CloudRunRecord]:
    expected_models = None if models is None else dict(models)
    return [
        run
        for run in runs
        if run.task_kind is task_kind
        and run.device == gpu
        and (expected_models is None or run.models == expected_models)
        and (method_version is None or run.method_version == method_version)
    ]


def _parallel_makespan(durations: Sequence[float], workers: int) -> float:
    if not durations:
        return 0.0
    bucket_count = max(1, min(len(durations), workers))
    buckets = [0.0] * bucket_count
    for duration in sorted(durations, reverse=True):
        smallest = min(range(bucket_count), key=buckets.__getitem__)
        buckets[smallest] += duration
    return max(buckets)


def estimate_batch(
    segment_frames: Sequence[int],
    *,
    task_kind: TaskKind = TaskKind.PLAYER_LAYER1,
    gpu: str = DEFAULT_GPU,
    runs: Sequence[CloudRunRecord] = (),
    models: Mapping[str, str] | None = None,
    method_version: int | None = None,
    max_batch_cost_usd: float = DEFAULT_MAX_BATCH_COST_USD,
    max_concurrency: int = 4,
    cold_start_seconds: float = DEFAULT_COLD_START_SECONDS,
    skipped_segments: int = 0,
) -> CloudBatchEstimate:
    if gpu not in GPU_PRICE_PER_SECOND_USD:
        raise ValueError(f"Unknown cloud GPU: {gpu}")
    if task_kind not in FIXED_GPU_SECONDS_PER_FRAME:
        raise ValueError(f"Unsupported cloud Task Kind: {task_kind.value}")
    if max_concurrency < 1:
        raise ValueError(f"max_concurrency must be >= 1: {max_concurrency}")
    if not math.isfinite(cold_start_seconds) or cold_start_seconds < 0:
        raise ValueError(f"cold_start_seconds must be finite and >= 0: {cold_start_seconds}")
    if skipped_segments < 0:
        raise ValueError(f"skipped_segments must be >= 0: {skipped_segments}")
    if not math.isfinite(max_batch_cost_usd) or max_batch_cost_usd <= 0:
        raise ValueError(f"max_batch_cost_usd must be finite and > 0: {max_batch_cost_usd}")

    price_per_second_usd = GPU_PRICE_PER_SECOND_USD[gpu]
    matching = matching_runs(
        runs,
        task_kind=task_kind,
        gpu=gpu,
        models=models,
        method_version=method_version,
    )
    sample_count = len(matching)
    if sample_count >= MIN_RUNS_FOR_MEDIAN:
        gpu_seconds_per_frame = float(
            statistics.median(run.gpu_seconds / run.frames for run in matching)
        )
        basis = EstimateBasis.MEDIAN
    else:
        gpu_seconds_per_frame = fixed_gpu_seconds_per_frame(task_kind, models)
        basis = EstimateBasis.FIXED

    runnable = [frames for frames in segment_frames if frames > 0]
    frames = sum(runnable)
    segment_count = len(runnable)

    if frames == 0:
        cold_start = 0.0
        compute_gpu_seconds = 0.0
        estimated_gpu_seconds = 0.0
        estimated_cost_usd = 0.0
        estimated_wall_seconds = 0.0
        refused = False
        refusal_reason = None
    else:
        cold_start = float(cold_start_seconds)
        compute_gpu_seconds = frames * gpu_seconds_per_frame
        estimated_gpu_seconds = compute_gpu_seconds + cold_start
        estimated_cost_usd = estimated_gpu_seconds * price_per_second_usd
        estimated_wall_seconds = cold_start + _parallel_makespan(
            [f * gpu_seconds_per_frame for f in runnable], max_concurrency
        )
        refused = estimated_cost_usd > max_batch_cost_usd
        refusal_reason = (
            f"Estimated cloud cost ({format_usd(estimated_cost_usd)}) exceeds the per-batch "
            f"spending limit ({format_usd(max_batch_cost_usd)}). Raise the per-batch limit in "
            "Settings > Cloud GPU to run this batch."
            if refused
            else None
        )

    return CloudBatchEstimate(
        task_kind=task_kind,
        gpu=gpu,
        segment_count=segment_count,
        skipped_segments=skipped_segments,
        frames=frames,
        gpu_seconds_per_frame=gpu_seconds_per_frame,
        basis=basis,
        sample_count=sample_count,
        min_samples_for_median=MIN_RUNS_FOR_MEDIAN,
        cold_start_seconds=cold_start,
        compute_gpu_seconds=compute_gpu_seconds,
        estimated_gpu_seconds=estimated_gpu_seconds,
        price_per_second_usd=price_per_second_usd,
        estimated_cost_usd=estimated_cost_usd,
        estimated_wall_seconds=estimated_wall_seconds,
        max_batch_cost_usd=max_batch_cost_usd,
        refused=refused,
        refusal_reason=refusal_reason,
    )


def _guardrails_file() -> Path:
    return state_dir() / GUARDRAILS_FILE


def load_cloud_guardrails() -> CloudGuardrails:
    target = _guardrails_file()
    try:
        raw = target.read_bytes()
    except FileNotFoundError:
        return CloudGuardrails()
    except OSError:
        raise CloudGuardrailsError("Could not read the saved cloud guardrails.") from None
    try:
        return CloudGuardrails.model_validate_json(raw)
    except ValidationError:
        raise CloudGuardrailsError(
            "Saved cloud guardrails are invalid. Set the per-batch limit again in "
            "Settings > Cloud GPU."
        ) from None


def save_cloud_guardrails(guardrails: CloudGuardrails) -> CloudGuardrails:
    target = _guardrails_file()
    with _guardrails_lock:
        try:
            atomic_write_text(
                target,
                guardrails.model_dump_json(indent=2) + "\n",
                prefix=f".{GUARDRAILS_FILE}.",
            )
        except OSError:
            raise CloudGuardrailsError(
                "Could not save the cloud guardrails on this computer."
            ) from None
    return guardrails


class _RecordedRuns(BaseModel):
    runs: list[CloudRunRecord]


class CloudRunLog:
    def __init__(self, path: Path | None = None) -> None:
        self._path = path
        self._lock = threading.Lock()

    def _target(self) -> Path:
        return state_dir() / RUNS_FILE if self._path is None else self._path

    def load(self) -> list[CloudRunRecord]:
        with self._lock:
            return self._read(self._target())

    def record(self, entry: CloudRunRecord) -> None:
        with self._lock:
            target = self._target()
            runs = self._read(target)
            runs.append(entry)
            self._write(target, runs[-MAX_RECORDED_RUNS:])

    @staticmethod
    def _read(target: Path) -> list[CloudRunRecord]:
        try:
            data = json.loads(target.read_text(encoding="utf-8"))
        except OSError, UnicodeDecodeError, json.JSONDecodeError:
            return []
        if not isinstance(data, dict):
            return []
        raw_runs = data.get("runs")
        if not isinstance(raw_runs, list):
            return []
        records: list[CloudRunRecord] = []
        for item in raw_runs:
            try:
                records.append(CloudRunRecord.model_validate(item))
            except ValidationError:
                continue
        return records

    @staticmethod
    def _write(target: Path, runs: list[CloudRunRecord]) -> None:
        atomic_write_text(
            target,
            _RecordedRuns(runs=runs).model_dump_json(indent=1) + "\n",
            prefix=f".{RUNS_FILE}.",
        )
