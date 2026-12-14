"""Run an isolated Modal app without redeploying the Vision Task worker."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import modal

from pb_tokei.cloud.ball_round import (
    EPOCHS,
    HOST_MEMORY_MIB,
    TIMEOUT_SECONDS,
    TrainingClip,
    prepare_round,
)
from pb_tokei.cloud.modal_worker import GPU, WORKER_SECRET, image
from pb_tokei.state import atomic_write_text

app = modal.App("pb-tokei-ball-training")


@app.function(
    image=image,
    gpu=GPU,
    memory=HOST_MEMORY_MIB,
    cpu=4,
    timeout=TIMEOUT_SECONDS,
    max_containers=1,
    secrets=[modal.Secret.from_name(WORKER_SECRET)],
)
def train(clips: list[TrainingClip], tournament: str) -> dict:
    from pb_tokei.ball_labels import Split
    from pb_tokei.ball_tracking import LAYER2_METHOD_VERSION
    from pb_tokei.cloud.ball_scores import RADIUS_PX, evaluate
    from pb_tokei.cloud.r2 import R2Config, R2ObjectStore
    from pb_tokei.cloud.wasb_training import run_round

    weights, baseline, trained, settings = run_round(clips, EPOCHS)
    digest = hashlib.sha256(weights).hexdigest()
    prefix = f"ball-training/{digest}"
    store = R2ObjectStore.from_config(R2Config.from_env())
    store.put(f"{prefix}/weights.pth", weights)
    report = {
        "sha256": digest,
        "weights": f"{prefix}/weights.pth",
        "test_tournament": tournament,
        "settings": settings,
        "radius_px": RADIUS_PX,
        "layer2_version": LAYER2_METHOD_VERSION,
        "clips": {
            split.value: [c.id for c in clips if c.split is split]
            for split in (Split.TRAIN, Split.TEST)
        },
        "baseline": evaluate(clips, baseline),
        "trained": evaluate(clips, trained),
    }
    store.put(f"{prefix}/report.json", json.dumps(report, allow_nan=False).encode())
    return report


def run(db_path: Path, tournament: str, *, dry_run: bool, resume: bool) -> None:
    cache = Path(".pb-tokei-cache") / "ball-rounds"
    identity = hashlib.sha256(f"{db_path.resolve()}\0{tournament}".encode()).hexdigest()
    job = cache / identity / "call-id"
    if resume:
        call = modal.FunctionCall.from_id(job.read_text().strip())
        report = call.get()
    else:
        clips = prepare_round(db_path, tournament, cache, dry_run=dry_run)
        if dry_run:
            return
        with modal.enable_output(), app.run(detach=True):
            call = train.spawn(clips, tournament)
            atomic_write_text(job, call.object_id, prefix=".call-")
            print(f"Modal call: {call.object_id}", flush=True)
            report = call.get()
    if report["test_tournament"] != tournament:
        raise ValueError("The resumed job used a different test tournament")
    path = cache / report["sha256"] / "report.json"
    atomic_write_text(path, json.dumps(report, indent=2) + "\n", prefix=".report-")
    print(f"Report: {path}")
    print(f"Weights: {report['weights']}")
    print(f"GPU: {report['settings']['gpu']}, {report['settings']['gpu_seconds']:.1f}s")
    for model in ("baseline", "trained"):
        for view, scores in report[model].items():
            raw = scores["raw"]
            tracked = scores["tracked"]
            print(
                f"{model} {view}: raw F1 {raw['f1']:.4f}, tracked P {tracked['precision']:.4f} "
                f"R {tracked['recall']:.4f} F1 {tracked['f1']:.4f}"
            )
