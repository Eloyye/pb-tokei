"""Run an isolated Modal app without redeploying the Vision Task worker."""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Sequence
from dataclasses import asdict
from pathlib import Path

import modal
from botocore.exceptions import BotoCoreError, ClientError
from modal.exception import Error as ModalError

from pb_tokei.ball_labels import Split
from pb_tokei.camera_motion import DEFAULT_CACHE_DIR_NAME
from pb_tokei.cloud.ball_architectures import ARCHITECTURES, BLURBALL, TRACKNETV3, WASB
from pb_tokei.cloud.ball_diagnosis import (
    REPLAY_SETTINGS,
    diagnose,
    print_diagnosis,
    report_differences,
    round_thresholds,
)
from pb_tokei.cloud.ball_round import (
    DEFAULT_OPTIONS,
    HOST_MEMORY_MIB,
    TIMEOUT_SECONDS,
    RoundOptions,
    Scoreboards,
    TrainingClip,
    check_budget,
    check_scoreboards,
    parse_scoreboards,
    plan_round,
    prepare_round,
    upload_clips,
)
from pb_tokei.cloud.cost import load_cloud_guardrails
from pb_tokei.cloud.modal_worker import GPU, WORKER_SECRET, image
from pb_tokei.cloud.r2 import R2ObjectStore
from pb_tokei.database_paths import rally_log_workspace
from pb_tokei.state import atomic_write_text
from pb_tokei.vision_tasks.ball import round_weights_key

app = modal.App("pb-tokei-ball-training")

REPLAY_TIMEOUT_SECONDS = 1200


@app.function(
    image=image,
    gpu=GPU,
    memory=HOST_MEMORY_MIB,
    cpu=2,
    timeout=TIMEOUT_SECONDS,
    max_containers=1,
    secrets=[modal.Secret.from_name(WORKER_SECRET)],
)
def train(clips: list[TrainingClip], tournament: str, options: RoundOptions) -> dict:
    from pb_tokei.ball_tracking import LAYER2_METHOD_VERSION
    from pb_tokei.cloud.ball_scores import RADIUS_PX
    from pb_tokei.cloud.r2 import R2Config
    from pb_tokei.cloud.wasb_training import run_round

    weights, results = run_round(clips, options)
    digest = hashlib.sha256(weights).hexdigest()
    key = round_weights_key(digest)
    store = R2ObjectStore.from_config(R2Config.from_env())
    store.put(key, weights)
    report = {
        "sha256": digest,
        "weights": key,
        "test_tournament": tournament,
        "radius_px": RADIUS_PX,
        "layer2_version": LAYER2_METHOD_VERSION,
        "clips": {split.value: [c.id for c in clips if c.split is split] for split in Split},
        "options": asdict(options),
        **results,
    }
    store.put(f"ball-training/{digest}/report.json", json.dumps(report, allow_nan=False).encode())
    return report


@app.function(
    image=image,
    gpu=GPU,
    memory=HOST_MEMORY_MIB,
    cpu=2,
    timeout=REPLAY_TIMEOUT_SECONDS,
    max_containers=1,
    secrets=[modal.Secret.from_name(WORKER_SECRET)],
)
def replay(
    clips: list[TrainingClip],
    sha256: str,
    scoreboards: Scoreboards | None,
    architecture: str = WASB,
) -> dict:
    from pb_tokei.cloud.wasb_training import replay_checkpoints

    return replay_checkpoints(clips, sha256, scoreboards, architecture=architecture)


@app.function(
    image=image,
    memory=4096,
    timeout=1800,
    secrets=[modal.Secret.from_name(WORKER_SECRET)],
)
def fetch(architecture: str) -> list[dict]:
    from pb_tokei.cloud.ball_bases import fetch_base
    from pb_tokei.cloud.r2 import R2Config

    store = R2ObjectStore.from_config(R2Config.from_env())
    return fetch_base(architecture, store.put)


def fetch_bases(architecture: str, *, dry_run: bool, files: Sequence[Path] = ()) -> None:
    """Copy an architecture's published checkpoints into private R2 on Modal, without a GPU,
    and print each one's sha256 and whether it loads strictly into the vendored network.
    `files` are copies downloaded by hand: they are checked and uploaded from this computer."""
    if architecture not in (BLURBALL, TRACKNETV3):
        raise ValueError("Only blurball and tracknetv3 start from a published checkpoint to fetch")
    if files:
        from pb_tokei.cloud.ball_bases import fetch_base

        print(f"Check and copy {len(files)} file(s) for {architecture} into private R2")
        if dry_run:
            return
        copies = [
            (f.name, f.read_bytes(), {"origin": "downloaded by hand", "path": f.name})
            for f in files
        ]
        store = R2ObjectStore.from_settings()
        print(json.dumps(fetch_base(architecture, store.put, files=copies), indent=2))
        return
    print(f"Fetch {architecture}'s published checkpoints into private R2 (Modal CPU, no GPU)")
    if dry_run:
        return
    try:
        with modal.enable_output(), app.run():
            results = fetch.remote(architecture)
    except (ModalError, BotoCoreError, ClientError) as exc:
        raise RuntimeError(f"Fetching checkpoints failed ({type(exc).__name__}): {exc}") from exc
    print(json.dumps(results, indent=2))


@app.function(
    image=image,
    memory=2048,
    timeout=600,
    secrets=[modal.Secret.from_name(WORKER_SECRET)],
)
def compare(sha256s: list[str]) -> list[dict]:
    from pb_tokei.cloud.wasb_training import compare_checkpoints

    return compare_checkpoints(sha256s)


def _rounds_dir(db_path: Path) -> Path:
    return rally_log_workspace(db_path.resolve()) / DEFAULT_CACHE_DIR_NAME / "ball-rounds"


def _scoreboards(report: dict) -> dict | None:
    """The boxes a round blanked, as its report holds them. Rounds before the flag have none."""
    return report.get("options", {}).get("scoreboards")


def _architecture(report: dict) -> str:
    """The architecture a round trained, defaulting to WASB-SBDT for older reports."""
    return report.get("architecture") or report.get("options", {}).get("architecture") or WASB


def _check_sha256(sha256: str) -> None:
    if not re.fullmatch(r"[0-9a-f]{64}", sha256):
        raise ValueError("--checkpoint must be a round's full sha256")


def load_report(db_path: Path, sha256: str) -> dict:
    """The round's own report, from this computer or else R2."""
    path = _rounds_dir(db_path) / sha256 / "report.json"
    if not path.is_file():
        try:
            data = R2ObjectStore.from_settings().get(f"ball-training/{sha256}/report.json")
        except KeyError:
            raise ValueError(f"No round report for {sha256} in R2") from None
        except (BotoCoreError, ClientError) as exc:
            raise RuntimeError(f"Could not read the round report from R2: {exc}") from exc
        atomic_write_text(path, data.decode(), prefix=".report-")
    report = json.loads(path.read_text())
    if report["sha256"] != sha256:
        raise ValueError(f"{path} describes another checkpoint: delete it")
    return report


def load_replay(
    db_paths: Sequence[Path],
    tournament: str,
    sha256: str,
    *,
    dry_run: bool,
    scoreboards: Scoreboards | None,
    architecture: str = WASB,
) -> tuple[list[TrainingClip], dict | None]:
    """The held-out clips and both checkpoints' cached peaks on them, replayed on Modal once.

    Peaks don't depend on labels, so a label correction rescoring never needs the GPU again.
    """
    if architecture not in ARCHITECTURES:
        raise ValueError(
            f"Unknown architecture {architecture!r}: choose from {', '.join(ARCHITECTURES)}"
        )
    cache = _rounds_dir(db_paths[0])
    plan = {
        video: test
        for video, group in plan_round(db_paths, tournament).items()
        if (test := [c for c in group if c.split is Split.TEST])
    }
    clips = [c for group in plan.values() for c in group]
    if not clips:
        raise ValueError(f"No finished clips from {tournament!r}")
    key = json.dumps([REPLAY_SETTINGS, sorted(c.key for c in clips)])
    if scoreboards is not None:
        check_scoreboards(clips, scoreboards)
        boxes = {c.video_sha256: asdict(scoreboards[c.video_sha256]) for c in clips}
        key += "\0" + json.dumps(boxes, sort_keys=True)
    if architecture != WASB:
        key += "\0" + architecture
    identity = hashlib.sha256(key.encode()).hexdigest()[:16]
    path = cache / sha256 / f"replay-{identity}.json"
    if path.is_file():
        cached = json.loads(path.read_text())
        if cached["sha256"]["trained"] != sha256:
            raise ValueError(f"{path} holds another checkpoint's predictions: delete it")
        print(f"Reusing predictions: {path}")
        return clips, cached
    frames = sum(c.labelled.clip.frame_count for c in clips)
    estimate = check_budget(
        0,
        0,
        frames,
        load_cloud_guardrails().max_batch_cost_usd,
        REPLAY_TIMEOUT_SECONDS,
        cost_factor=ARCHITECTURES[architecture].cost_factor,
    )
    print(f"{len(clips)} clips, {frames} frames, estimated {GPU} cost ${estimate:.2f}", flush=True)
    if dry_run:
        return clips, None
    try:
        if not R2ObjectStore.from_settings().exists(round_weights_key(sha256)):
            raise ValueError(f"No round checkpoint {sha256} in R2")
        upload_clips(plan, cache)
        with modal.enable_output(), app.run():
            result = (
                replay.remote(clips, sha256, scoreboards)
                if architecture == WASB
                else replay.remote(clips, sha256, scoreboards, architecture)
            )
    except (ModalError, BotoCoreError, ClientError) as exc:
        raise RuntimeError(f"Cloud replay failed ({type(exc).__name__}): {exc}") from exc
    atomic_write_text(path, json.dumps(result, allow_nan=False), prefix=".replay-")
    print(f"Saved predictions: {path}")
    return clips, result


def diagnose_round(
    db_paths: Sequence[Path], tournament: str, sha256: str, *, dry_run: bool
) -> None:
    _check_sha256(sha256)
    published = load_report(db_paths[0], sha256)
    boxes = _scoreboards(published)
    clips, predictions = load_replay(
        db_paths,
        tournament,
        sha256,
        dry_run=dry_run,
        scoreboards=None if boxes is None else parse_scoreboards(boxes),
        architecture=_architecture(published),
    )
    if predictions is None:
        return
    report = diagnose(clips, predictions, round_thresholds(published))
    print_diagnosis(report)
    report["differences"] = differences = report_differences(report, published)
    for line in differences or ["none"]:
        print(f"Difference from the round report: {line}")
    path = _rounds_dir(db_paths[0]) / sha256 / "diagnosis.json"
    atomic_write_text(path, json.dumps(report, indent=2) + "\n", prefix=".diagnosis-")
    print(f"\nPrivate frame-level report: {path}")


def compare_rounds(db_path: Path, sha256s: list[str]) -> None:
    """Print what the rounds share, how each one trained, and how far their weights and BatchNorm
    statistics moved from the tennis checkpoint and from each other."""
    for sha in sha256s:
        _check_sha256(sha)
    reports = [load_report(db_path, sha) for sha in sha256s]
    shared, *others = (_shared_setup(r) for r in reports)
    keys = shared.keys() | {k for o in others for k in o}
    differ = sorted(k for k in keys if any(o.get(k) != shared.get(k) for o in others))
    if differ:
        raise ValueError(f"The rounds can't be compared: they differ in {', '.join(differ)}")
    clips = {split: len(ids) for split, ids in shared.pop("clips").items()}
    print(f"{len(reports)} rounds share the same clips {clips} and {shared}")
    for sha, r in zip(sha256s, reports, strict=True):
        s = r["settings"]
        loss_values = s.get("epoch_loss", s.get("epoch_bce", ()))
        loss_label = str(s.get("loss", "bce")).upper()
        losses = " / ".join(f"{x:.2f}" for x in loss_values)
        scores = ", ".join(
            f"{view} raw {v['raw']['f1']:.2%} tracked {v['tracked']['f1']:.2%}"
            for view, v in r["trained"].items()
        )
        print(
            f"{sha[:8]} seed {s.get('seed', '?')}, {s.get('decoy_windows', 0)} decoy windows: "
            f"{loss_label} {losses}; F1 {scores}"
        )
    try:
        with modal.enable_output(), app.run():
            changes = compare.remote(sha256s)
    except (ModalError, BotoCoreError, ClientError) as exc:
        raise RuntimeError(f"Checkpoint comparison failed ({type(exc).__name__}): {exc}") from exc
    for c in changes:
        print(
            f"{c['from'][:8]} to {c['to'][:8]}: weights {c['weight_change']:.2%}; "
            f"BatchNorm mean shift median {c['bn_mean_shift_p50']:.3f}, "
            f"p95 {c['bn_mean_shift_p95']:.3f} sd; variance ratio p5 {c['bn_var_ratio_p5']:.2f}, "
            f"median {c['bn_var_ratio_p50']:.2f}, p95 {c['bn_var_ratio_p95']:.2f}"
        )


def _shared_setup(report: dict) -> dict:
    """Everything that must match for two rounds' scores to be comparable."""
    varies = (
        "seed",
        "decoy_windows",
        "epoch_loss",
        "epoch_bce",
        "gpu",
        "trained_inference_gpu_seconds_per_frame",
    )
    settings = {
        k: v
        for k, v in report["settings"].items()
        if k not in varies and not k.endswith("_seconds")
    }
    return (
        {k: report[k] for k in ("clips", "test_tournament", "radius_px")}
        | {"scoreboards": _scoreboards(report)}
        | settings
    )


def _canonical_options(raw: object) -> dict:
    """Normalises a serialised `RoundOptions` mapping, accepting legacy `val_tournament` and
    filling defaults for fields added in newer versions."""
    if not isinstance(raw, dict):
        return {}
    normalized = asdict(DEFAULT_OPTIONS) | dict(raw)
    if "val_tournament" in normalized:
        legacy = normalized.pop("val_tournament")
        if "val_tournaments" not in raw:
            if legacy is None:
                normalized["val_tournaments"] = []
            elif isinstance(legacy, str):
                normalized["val_tournaments"] = [legacy]
            else:
                normalized["val_tournaments"] = sorted(dict.fromkeys(legacy))
    normalized["val_tournaments"] = sorted(dict.fromkeys(normalized.get("val_tournaments", ())))
    return normalized


def run(
    db_paths: Sequence[Path],
    tournament: str,
    options: RoundOptions,
    *,
    dry_run: bool,
    resume: bool,
) -> None:
    if not 0 <= options.seed < 2**63:
        raise ValueError("--seed must be a non-negative 63-bit integer")
    cache = _rounds_dir(db_paths[0])
    key = "\0".join([*(str(p.resolve()) for p in db_paths), tournament])
    if options != DEFAULT_OPTIONS:
        key += "\0" + json.dumps(asdict(options), sort_keys=True)
    identity = hashlib.sha256(key.encode()).hexdigest()
    job = cache / identity / "call-id"
    try:
        if resume:
            if not job.is_file():
                raise ValueError("No saved training round for these databases and tournament")
            call = modal.FunctionCall.from_id(job.read_text().strip())
            report = call.get()
        else:
            clips = prepare_round(
                db_paths,
                tournament,
                cache,
                dry_run=dry_run,
                options=options,
            )
            if dry_run:
                return
            job.parent.mkdir(parents=True, exist_ok=True)
            with modal.enable_output(), app.run(detach=True):
                call = train.spawn(clips, tournament, options)
                atomic_write_text(job, call.object_id, prefix=".call-")
                print(f"Modal call: {call.object_id}", flush=True)
                report = call.get()
    except (ModalError, BotoCoreError, ClientError) as exc:
        raise RuntimeError(f"Cloud training failed ({type(exc).__name__}): {exc}") from exc
    if report["test_tournament"] != tournament:
        raise ValueError("The resumed job used a different test tournament")
    if _canonical_options(report.get("options", asdict(DEFAULT_OPTIONS))) != _canonical_options(
        asdict(options)
    ):
        raise ValueError("The resumed job used different round options")
    path = cache / report["sha256"] / "report.json"
    atomic_write_text(path, json.dumps(report, indent=2) + "\n", prefix=".report-")
    print(f"Report: {path}")
    print(f"Weights: {report['weights']}")
    settings = report["settings"]
    print(f"GPU: {settings['gpu']}, {settings['gpu_seconds']:.1f}s")
    if "selected" in report:
        selected = report["selected"]
        print(
            f"Selected on val: epoch {selected['epoch']}, threshold {selected['threshold']:.2f}; "
            f"starting checkpoint threshold {report['baseline_threshold']:.2f}"
        )
        if "by_tournament" in report.get("val_f1", {}):
            parts = ", ".join(
                f"{name} {score:.4f}"
                for name, score in sorted(report["val_f1"]["by_tournament"]["trained"].items())
            )
            print(f"Selected val F1 by tournament (macro): {parts}")
        print(
            "Inference: "
            f"{settings['trained_inference_gpu_seconds_per_frame']:.4f} GPU-seconds per frame"
        )
    for rate, scores in (("60 fps", report), ("30 fps", report.get("30fps", {}))):
        for model in ("baseline_at_0.5", "baseline", "reference", "trained"):
            for view, s in scores.get(model, {}).items():
                print(
                    f"{rate} {model} {view}: raw F1 {s['raw']['f1']:.4f}, tracked "
                    f"P {s['tracked']['precision']:.4f} R {s['tracked']['recall']:.4f} "
                    f"F1 {s['tracked']['f1']:.4f}"
                )
                if "event_zone" in s:
                    ez = s["event_zone"]
                    print(
                        f"  event-zone (±{ez['radius_frames']}f, "
                        f"{ez['marks']['contact']}C/{ez['marks']['bounce']}B): "
                        f"raw R {ez['raw']['recall']:.4f} F1 {ez['raw']['f1']:.4f}, "
                        f"tracked R {ez['tracked']['recall']:.4f} F1 {ez['tracked']['f1']:.4f}"
                    )
                if "absent" in s:
                    ab = s["absent"]
                    print(
                        f"  absent ({ab['frames']}f): raw FP {ab['raw_fp']} "
                        f"({ab['raw_fp_rate']:.2%}), tracked FP {ab['tracked_fp']} "
                        f"({ab['tracked_fp_rate']:.2%})"
                    )
        for view, kinds in scores.get("difference", {}).items():
            for kind, d in kinds.items():
                low, high = d["f1_difference_clip_bootstrap_95"]
                print(
                    f"{rate} trained minus reference {view} {kind} F1: "
                    f"{d['f1_difference']:+.4f} ({low:+.4f} to {high:+.4f})"
                )
    for rate, views in report.get("rectified", {}).items():
        for view, s in views.items():
            print(
                f"{rate} trained + TrackNetV3 rectifier {view}: P {s['precision']:.4f} "
                f"R {s['recall']:.4f} F1 {s['f1']:.4f}"
            )
    for model in ("baseline", "trained"):
        for view, scores in report.get("pasted", {}).get(model, {}).items():
            raw = scores["raw"]
            tracked = scores["tracked"]
            print(
                f"{model} {view} pasted: raw F1 {raw['f1']:.4f}, tracked F1 {tracked['f1']:.4f}, "
                f"on cluster: raw {raw['cluster_rate']:.2%}, tracked {tracked['cluster_rate']:.2%}"
            )
