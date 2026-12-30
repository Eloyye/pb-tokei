"""Run event network training on Modal, without the worker's R2 key. The path network gets ball
tracks and marks, and no footage. The image network also gets small pictures around the ball, and
needs a GPU."""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
from collections.abc import Iterator, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict
from pathlib import Path

import modal
from modal.exception import Error as ModalError

from pb_tokei.ball_event_crops import load_or_cut_crops, unpack
from pb_tokei.ball_event_model import EventClip
from pb_tokei.camera_motion import DEFAULT_CACHE_DIR_NAME
from pb_tokei.cloud.cost import load_cloud_guardrails
from pb_tokei.cloud.event_options import (
    CPU_CORES,
    DEFAULT_OPTIONS,
    IMAGE_CPU_CORES,
    IMAGE_MEMORY_MIB,
    IMAGE_TIMEOUT_SECONDS,
    MAX_CONTAINERS,
    MEMORY_MIB,
    TIMEOUT_SECONDS,
    EventOptions,
    Fitted,
    ImageOptions,
    mean_scores,
    training_jobs,
)
from pb_tokei.cloud.event_round import (
    EventRound,
    collect_round,
    compare_with_rules,
    format_comparison,
    format_plan,
    price_round,
)
from pb_tokei.cloud.modal_worker import GPU, image
from pb_tokei.database_paths import rally_log_workspace
from pb_tokei.state import atomic_write_bytes, atomic_write_text

app = modal.App("pb-tokei-ball-event-training")


@app.function(
    image=image,
    cpu=(CPU_CORES, CPU_CORES),
    memory=(MEMORY_MIB, MEMORY_MIB),
    timeout=TIMEOUT_SECONDS,
    max_containers=MAX_CONTAINERS,
)
def fit(clips: list[EventClip], held_out: str | None, seed: int, options: EventOptions) -> Fitted:
    import torch

    from pb_tokei.cloud import event_training

    torch.set_num_threads(CPU_CORES)
    return event_training.fit(clips, held_out, seed, options)


@app.function(
    image=image,
    gpu=GPU,
    cpu=(IMAGE_CPU_CORES, IMAGE_CPU_CORES),
    memory=(IMAGE_MEMORY_MIB, IMAGE_MEMORY_MIB),
    timeout=IMAGE_TIMEOUT_SECONDS,
    max_containers=1,
)
def fit_images(
    clips: list[EventClip],
    packed: Mapping[str, bytes],
    jobs: list[tuple[str | None, int]],
    options: ImageOptions,
) -> Iterator[Fitted]:
    import torch
    from transformers import ResNetModel

    from pb_tokei.cloud import event_image_training as training

    # The worker's image is set to load models offline, which only a new process can undo.
    fetch = (
        "from huggingface_hub import snapshot_download as get; "
        f"print(get({training.ENCODER_ID!r}, revision={training.ENCODER_REVISION!r}, "
        "allow_patterns=['config.json', 'model.safetensors']))"
    )
    folder = subprocess.run(
        [sys.executable, "-c", fetch],
        env={**os.environ, "HF_HUB_OFFLINE": "0"},
        check=True,
        stdout=subprocess.PIPE,
        text=True,
    ).stdout.split()[-1]
    encoder = ResNetModel.from_pretrained(folder)
    crops = {clip_id: unpack(data) for clip_id, data in packed.items()}
    yield from training.fit_all(
        clips,
        crops,
        jobs,
        options,
        encoder.state_dict(),
        torch.device("cuda"),
        IMAGE_TIMEOUT_SECONDS * 0.9,
    )


def _cut_crops(collected: EventRound, folder: Path) -> dict[str, bytes]:
    folder.mkdir(parents=True, exist_ok=True)

    def one(clip: EventClip) -> bytes:
        return load_or_cut_crops(collected.videos[clip.clip_id], clip, folder)

    with ThreadPoolExecutor(4) as pool:
        packed = list(pool.map(one, collected.clips))
    return {clip.clip_id: data for clip, data in zip(collected.clips, packed, strict=True)}


def run(
    db_paths: Sequence[Path],
    model: str,
    options: EventOptions = DEFAULT_OPTIONS,
    *,
    dry_run: bool,
    drafts: bool = False,
) -> None:
    """Price a round and, unless `dry_run`, train it and compare it with the event rules."""
    if drafts and not dry_run:
        raise ValueError("Unchecked clips can only be priced: add --dry-run")
    collected = collect_round(db_paths, model, drafts=drafts)
    tournaments = {name for name, _ in collected.labelled}
    if len(tournaments) < 2:
        raise ValueError("Training needs Label Clips with checked events from two tournaments")
    price = price_round(collected.untracked, len(tournaments), options, model)
    print(format_plan(collected, price), flush=True)
    if dry_run:
        return
    todo = collected.untracked
    if todo.ball_segments or todo.player_segments:
        raise ValueError(
            f"Track the ball with {model} and the Players in every Play Segment above first"
        )
    limit = load_cloud_guardrails().max_batch_cost_usd
    if price.training_usd > limit:
        raise ValueError(f"Training would exceed the ${limit:.2f} spending limit")
    jobs = training_jobs(sorted(tournaments), options)
    cache = rally_log_workspace(db_paths[0].resolve()) / DEFAULT_CACHE_DIR_NAME
    packed: dict[str, bytes] = {}
    if isinstance(options, ImageOptions):
        packed = _cut_crops(collected, cache / "event-crops")
        size = sum(map(len, packed.values())) / 1e6
        print(f"Cut {len(packed)} clips' pictures ({size:.0f} MB to upload)", flush=True)
    try:
        with modal.enable_output(), app.run():
            if isinstance(options, ImageOptions):
                fitted = []
                for f in fit_images.remote_gen(collected.clips, packed, jobs, options):
                    fitted.append(f)
                    print(f"Network {len(fitted)} of {len(jobs)}: {f.seconds:.0f}s", flush=True)
            else:
                fitted = list(
                    fit.starmap(
                        (collected.clips, held_out, seed, options) for held_out, seed in jobs
                    )
                )
    except ModalError as exc:
        raise RuntimeError(f"Event training failed ({type(exc).__name__}): {exc}") from exc
    scores = mean_scores(fitted)
    rows = compare_with_rules(collected.clips, scores, collected.rules)
    final = [f for f in fitted if f.held_out is None]
    digest = hashlib.sha256(b"".join(f.weights for f in final)).hexdigest()
    folder = cache / "event-rounds" / digest
    folder.mkdir(parents=True, exist_ok=True)
    for f in final:
        atomic_write_bytes(folder / f"weights-{f.seed}.pth", f.weights, prefix=".weights-")
    seconds = sum(f.seconds for f in fitted)
    report = {
        "sha256": digest,
        "ball_model": model,
        "images": isinstance(options, ImageOptions),
        "options": asdict(options),
        "seconds": seconds,
        "clips": [c.clip_id for c in collected.clips],
        "comparison": [
            {k: asdict(v) if hasattr(v, "hits") else v for k, v in row.items()} for row in rows
        ],
        "scores": {k: v.round(4).tolist() for k, v in scores.items()},
    }
    atomic_write_text(folder / "report.json", json.dumps(report) + "\n", prefix=".report-")
    print(format_comparison(rows))
    print(f"Trained in {seconds:.0f} container-seconds. Report: {folder / 'report.json'}")
