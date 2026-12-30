from __future__ import annotations

import dataclasses
from pathlib import Path

import pytest

from pb_tokei.annotate.cloud_tracking import MAX_CLOUD_ITEMS
from pb_tokei.cloud import modal_worker
from pb_tokei.cloud.cost import (
    DEFAULT_COLD_START_SECONDS,
    DEFAULT_GPU,
    DEFAULT_MAX_BATCH_COST_USD,
    DEFAULT_TASK_TIMEOUT_SECONDS,
    FIXED_GPU_SECONDS_PER_FRAME,
    GPU_PRICE_PER_SECOND_USD,
    GUARDRAILS_FILE,
    MAX_RECORDED_RUNS,
    MIN_RUNS_FOR_MEDIAN,
    RUNS_FILE,
    CloudBatchRefusedError,
    CloudGuardrails,
    CloudGuardrailsError,
    CloudRunLog,
    CloudRunRecord,
    EstimateBasis,
    estimate_batch,
    format_usd,
    load_cloud_guardrails,
    matching_runs,
    save_cloud_guardrails,
)
from pb_tokei.state import STATE_FILENAME, state_dir
from pb_tokei.vision_tasks import ball
from pb_tokei.vision_tasks.request import TaskKind

MODELS = {
    "detector": "ustc-community/dfine-small-coco",
    "pose": "usyd-community/vitpose-plus-small",
}


def _run(
    frames: int,
    gpu_seconds: float,
    *,
    device: str = DEFAULT_GPU,
    models: dict[str, str] | None = None,
    method_version: int = 2,
) -> CloudRunRecord:
    return CloudRunRecord(
        task_kind=TaskKind.PLAYER_LAYER1,
        device=device,
        frames=frames,
        gpu_seconds=gpu_seconds,
        models=MODELS if models is None else models,
        method_version=method_version,
    )


def test_fixed_l4_estimate_matches_hand_calculated_figures() -> None:
    estimate = estimate_batch([151])

    expected_compute = 151 * FIXED_GPU_SECONDS_PER_FRAME[TaskKind.PLAYER_LAYER1]
    expected_gpu = expected_compute + DEFAULT_COLD_START_SECONDS
    expected_cost = expected_gpu * GPU_PRICE_PER_SECOND_USD[DEFAULT_GPU]

    assert estimate.task_kind is TaskKind.PLAYER_LAYER1
    assert estimate.gpu == DEFAULT_GPU
    assert estimate.segment_count == 1
    assert estimate.skipped_segments == 0
    assert estimate.frames == 151
    assert estimate.gpu_seconds_per_frame == pytest.approx(0.070)
    assert estimate.basis is EstimateBasis.FIXED
    assert estimate.sample_count == 0
    assert estimate.min_samples_for_median == MIN_RUNS_FOR_MEDIAN
    assert estimate.cold_start_seconds == pytest.approx(25.0)
    assert estimate.compute_gpu_seconds == pytest.approx(expected_compute)
    assert estimate.estimated_gpu_seconds == pytest.approx(expected_gpu)
    assert estimate.price_per_second_usd == pytest.approx(0.000222)
    assert estimate.estimated_cost_usd == pytest.approx(expected_cost)
    assert estimate.estimated_wall_seconds == pytest.approx(expected_gpu)
    assert estimate.max_batch_cost_usd == pytest.approx(DEFAULT_MAX_BATCH_COST_USD)
    assert estimate.refused is False
    assert estimate.refusal_reason is None


@pytest.mark.parametrize("segment_frames", [[], [0, -5]])
def test_empty_batch_costs_zero_with_no_cold_start_and_no_refusal(
    segment_frames: list[int],
) -> None:
    estimate = estimate_batch(segment_frames, max_batch_cost_usd=0.01, skipped_segments=3)

    assert estimate.segment_count == 0
    assert estimate.skipped_segments == 3
    assert estimate.frames == 0
    assert estimate.cold_start_seconds == 0.0
    assert estimate.compute_gpu_seconds == 0.0
    assert estimate.estimated_gpu_seconds == 0.0
    assert estimate.estimated_cost_usd == 0.0
    assert estimate.estimated_wall_seconds == 0.0
    assert estimate.refused is False
    assert estimate.refusal_reason is None


def test_estimate_stays_fixed_below_min_runs_and_switches_to_robust_median_at_threshold() -> None:
    four_runs = [_run(100, 10.0), _run(100, 12.0), _run(100, 14.0), _run(100, 16.0)]
    below = estimate_batch([100], runs=four_runs, models=MODELS, method_version=2)
    assert below.basis is EstimateBasis.FIXED
    assert below.sample_count == 4
    assert below.gpu_seconds_per_frame == pytest.approx(0.070)

    five_runs = [*four_runs, _run(100, 999.0)]
    at_threshold = estimate_batch([100], runs=five_runs, models=MODELS, method_version=2)
    assert at_threshold.basis is EstimateBasis.MEDIAN
    assert at_threshold.sample_count == 5
    assert at_threshold.gpu_seconds_per_frame == pytest.approx(0.14)
    assert at_threshold.compute_gpu_seconds == pytest.approx(14.0)
    assert at_threshold.estimated_gpu_seconds == pytest.approx(39.0)
    assert at_threshold.estimated_cost_usd == pytest.approx(39.0 * 0.000222)


def test_matching_runs_ignores_other_devices_models_and_method_versions() -> None:
    good = [_run(100, 20.0) for _ in range(MIN_RUNS_FOR_MEDIAN - 1)]
    mismatched = [
        _run(100, 90.0, device="A10G"),
        _run(100, 90.0, models={"detector": "other", "pose": MODELS["pose"]}),
        _run(100, 90.0, method_version=99),
    ]
    all_runs = [*good, *mismatched]

    assert (
        len(
            matching_runs(
                all_runs,
                task_kind=TaskKind.PLAYER_LAYER1,
                gpu=DEFAULT_GPU,
                models=MODELS,
                method_version=2,
            )
        )
        == 4
    )
    estimate = estimate_batch([100], runs=all_runs, models=MODELS, method_version=2)
    assert estimate.basis is EstimateBasis.FIXED
    assert estimate.sample_count == 4


def test_parallel_wall_clock_makespan_models_concurrent_containers() -> None:
    rate = FIXED_GPU_SECONDS_PER_FRAME[TaskKind.PLAYER_LAYER1]
    cold = DEFAULT_COLD_START_SECONDS

    single = estimate_batch([100], max_concurrency=4)
    four_equal = estimate_batch([100, 100, 100, 100], max_concurrency=4)
    one_long_three_short = estimate_batch([400, 50, 50, 50], max_concurrency=4)
    five_segments = estimate_batch([100, 100, 100, 100, 100], max_concurrency=4)
    skewed_five = estimate_batch([300, 100, 100, 100, 100], max_concurrency=4)

    assert single.estimated_wall_seconds == pytest.approx(cold + 100 * rate)
    assert four_equal.estimated_wall_seconds == pytest.approx(cold + 100 * rate)
    assert four_equal.compute_gpu_seconds == pytest.approx(400 * rate)
    assert one_long_three_short.estimated_wall_seconds == pytest.approx(cold + 400 * rate)
    assert five_segments.estimated_wall_seconds == pytest.approx(cold + 200 * rate)
    assert skewed_five.estimated_wall_seconds == pytest.approx(cold + 300 * rate)


def test_refusal_boundary_allows_exact_limit_and_refuses_above_limit() -> None:
    baseline = estimate_batch([1000], max_batch_cost_usd=10.0)
    exact_cost = baseline.estimated_cost_usd

    at_limit = estimate_batch([1000], max_batch_cost_usd=exact_cost)
    assert at_limit.refused is False
    assert at_limit.refusal_reason is None

    limit = 0.01
    over_limit = estimate_batch([1000], max_batch_cost_usd=limit)
    assert over_limit.refused is True
    assert over_limit.refusal_reason is not None
    assert format_usd(over_limit.estimated_cost_usd) in over_limit.refusal_reason
    assert format_usd(limit) in over_limit.refusal_reason
    assert "Settings > Cloud GPU" in over_limit.refusal_reason

    err = CloudBatchRefusedError(over_limit)
    assert err.estimate == over_limit
    assert str(err) == over_limit.refusal_reason


def test_format_usd_formats_standard_and_sub_cent_values() -> None:
    assert format_usd(0.0) == "$0.00"
    assert format_usd(0.006) == "$0.006"
    assert format_usd(0.04) == "$0.04"
    assert format_usd(2.0) == "$2.00"
    assert format_usd(1000.0) == "$1000.00"


def test_estimate_batch_rejects_unknown_gpu() -> None:
    with pytest.raises(ValueError, match="Unknown cloud GPU"):
        estimate_batch([100], gpu="H100")


def test_guardrails_default_round_trip_and_fail_closed_on_corrupt_file() -> None:
    assert load_cloud_guardrails() == CloudGuardrails(max_batch_cost_usd=DEFAULT_MAX_BATCH_COST_USD)

    saved = save_cloud_guardrails(CloudGuardrails(max_batch_cost_usd=7.25))
    assert saved.max_batch_cost_usd == 7.25
    assert load_cloud_guardrails().max_batch_cost_usd == 7.25
    assert (state_dir() / GUARDRAILS_FILE).is_file()
    assert not (state_dir() / STATE_FILENAME).exists()

    for bad in ("not json", '{"max_batch_cost_usd": 0}', '{"max_batch_cost_usd": 5, "extra": 1}'):
        (state_dir() / GUARDRAILS_FILE).write_text(bad, encoding="utf-8")
        with pytest.raises(CloudGuardrailsError):
            load_cloud_guardrails()


def test_cloud_run_log_records_caps_at_max_and_tolerates_corrupt_data(tmp_path: Path) -> None:
    log = CloudRunLog()
    assert log.load() == []

    for i in range(MAX_RECORDED_RUNS + 15):
        log.record(_run(100, float(i + 1)))

    loaded = log.load()
    assert (state_dir() / RUNS_FILE).is_file()
    assert len(loaded) == MAX_RECORDED_RUNS
    assert [int(r.gpu_seconds) for r in loaded[:3]] == [16, 17, 18]
    assert int(loaded[-1].gpu_seconds) == MAX_RECORDED_RUNS + 15

    (state_dir() / RUNS_FILE).write_text("{broken json", encoding="utf-8")
    assert log.load() == []

    custom = CloudRunLog(tmp_path / "custom_runs.json")
    valid = _run(50, 3.5).model_dump_json()
    (tmp_path / "custom_runs.json").write_text(
        f'{{"runs": [{valid}, {{"bad": true}}, {{"frames": 0}}]}}', encoding="utf-8"
    )
    assert custom.load() == [_run(50, 3.5)]


def test_modal_worker_constants_match_cloud_cost_and_dispatcher_defaults() -> None:
    assert modal_worker.GPU == DEFAULT_GPU
    assert modal_worker.MAX_CONTAINERS == MAX_CLOUD_ITEMS
    assert modal_worker.TASK_TIMEOUT_SECONDS == DEFAULT_TASK_TIMEOUT_SECONDS


def test_a_ball_model_that_overlaps_its_windows_has_its_own_baseline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    v2 = ball.BALL_WEIGHTS[ball.TRACKNETV3_PICKLEBALL_V2_MODEL_ID]
    monkeypatch.setitem(ball.BALL_WEIGHTS, "later", dataclasses.replace(v2, window_step=1))

    def seconds(model: str) -> float:
        estimate = estimate_batch([600], task_kind=TaskKind.BALL, models={ball.BALL: model})
        return estimate.gpu_seconds_per_frame

    assert seconds(ball.TRACKNETV3_PICKLEBALL_V2_MODEL_ID) == 0.014
    assert seconds(ball.TRACKNETV3_PICKLEBALL_V2_OVERLAP_MODEL_ID) == 0.05
    assert seconds("later") == 0.05
    # A 60-second Play Segment has to finish well inside the ball job's time limit.
    assert modal_worker.BALL_TIMEOUT_SECONDS >= 3 * 3600 * 0.05
