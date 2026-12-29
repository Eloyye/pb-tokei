"""Train the Landmark network on Modal (ADR 0027's rules: never on this computer).

modal run scripts/landmarks/train.py --dataset DIR --steps N --out DIR
"""

from __future__ import annotations

import hashlib
import io
import json
import tarfile
import time
from pathlib import Path
from typing import TYPE_CHECKING

import modal

if TYPE_CHECKING:
    from pb_tokei.landmark_network import LandmarkNetwork

HERE = Path(__file__).resolve().parent
SECRET = "pb-tokei-worker-r2"
GPU = "L4"
CPUS = 14
TIMEOUT = 3 * 3600
"""At $0.80 an hour for the GPU and about $0.70 for the CPUs, one run can't pass $5."""

image = (
    modal.Image.debian_slim(python_version="3.13")
    .uv_pip_install(
        "torch==2.16.0",
        "timm",
        "opencv-python-headless",
        "numpy",
        "boto3",
        "pydantic",
        "platformdirs",
    )
    .run_commands(
        "python -c 'import timm; "
        'timm.create_model("convnext_tiny.fb_in22k_ft_in1k", pretrained=True)\''
    )
)
if modal.is_local():
    for name in ("objective", "samples", "synthetic"):
        image = image.add_local_file(HERE / f"{name}.py", f"/root/{name}.py")
    # Alone, without the package around it and all that needs.
    network = HERE.parents[1] / "src/pb_tokei/landmark_network.py"
    image = image.add_local_file(network, "/root/pb_tokei/landmark_network.py")
app = modal.App("pb-tokei-landmark-training", image=image)


def bucket():
    import os

    import boto3

    account = os.environ["PB_TOKEI_R2_ACCOUNT_ID"]
    client = boto3.client(
        "s3",
        endpoint_url=f"https://{account}.r2.cloudflarestorage.com",
        aws_access_key_id=os.environ["PB_TOKEI_R2_ACCESS_KEY_ID"],
        aws_secret_access_key=os.environ["PB_TOKEI_R2_SECRET_ACCESS_KEY"],
        region_name="auto",
    )
    return client, os.environ["PB_TOKEI_R2_BUCKET"]


@app.function(
    gpu=GPU,
    cpu=CPUS,
    memory=32768,
    timeout=TIMEOUT,
    max_containers=2,
    secrets=[modal.Secret.from_name(SECRET)],
)
def train(dataset_key: str, settings: dict) -> dict:
    import cv2
    import torch
    from objective import imagenet_network, loss
    from samples import Frames, make
    from torch.utils.data import DataLoader, Dataset

    from pb_tokei.landmark_network import LandmarkNetwork

    began = time.time()
    client, name = bucket()
    root = Path("/data")
    data = client.get_object(Bucket=name, Key=dataset_key)["Body"].read()
    with tarfile.open(fileobj=io.BytesIO(data)) as tar:
        tar.extractall(root, filter="data")
    steps, batch, seed = settings["steps"], settings["batch"], settings["seed"]
    frames = Frames(root, "train")

    class Samples(Dataset):
        def __len__(self) -> int:
            return steps * batch

        def __getitem__(self, index: int):
            cv2.setNumThreads(1)
            x, t = make(frames, seed * 10_000_019 + index, settings["synthetic"])
            return torch.from_numpy(x), torch.from_numpy(t)

    torch.manual_seed(seed)
    torch.backends.cudnn.benchmark = True
    model = (LandmarkNetwork() if settings.get("start") else imagenet_network()).cuda()
    if settings.get("start"):
        weights = client.get_object(Bucket=name, Key=settings["start"])["Body"].read()
        model.load_state_dict(torch.load(io.BytesIO(weights), weights_only=True))
    model = model.to(memory_format=torch.channels_last)
    backbone = list(model.backbone.parameters())
    rest = [p for n, p in model.named_parameters() if not n.startswith("backbone.")]
    lr = settings["lr"]
    optimiser = torch.optim.AdamW(
        [{"params": backbone, "lr": lr / 4}, {"params": rest, "lr": lr}], weight_decay=0.02
    )
    rates = [lr / 4, lr]
    schedule = torch.optim.lr_scheduler.OneCycleLR(
        optimiser, rates, total_steps=steps, pct_start=0.08
    )
    average = torch.optim.swa_utils.AveragedModel(
        model, multi_avg_fn=torch.optim.swa_utils.get_ema_multi_avg_fn(0.998)
    )
    loader = DataLoader(Samples(), batch, num_workers=CPUS, pin_memory=True, prefetch_factor=4)
    losses, recent = [], []
    model.train()
    for step, (x, t) in enumerate(loader):
        x = x.cuda(non_blocking=True).float().to(memory_format=torch.channels_last)
        with torch.autocast("cuda", dtype=torch.bfloat16):
            out = model(x)
        value = loss(out, t.cuda(non_blocking=True))
        optimiser.zero_grad(set_to_none=True)
        value.backward()
        torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
        optimiser.step()
        schedule.step()
        average.update_parameters(model)
        recent.append(value.detach())
        if (step + 1) % 100 == 0:
            losses.append(round(float(torch.stack(recent).mean()), 4))
            recent = []
            print(
                f"step {step + 1}/{steps} loss {losses[-1]} {time.time() - began:.0f}s", flush=True
            )
        if time.time() - began > settings["max_seconds"]:
            print("time limit reached: stopping early", flush=True)
            break
    model.load_state_dict(average.module.state_dict())
    model.eval()
    predictions = predict_frames(model, root)
    buffer = io.BytesIO()
    torch.save(model.state_dict(), buffer)
    weights = buffer.getvalue()
    digest = hashlib.sha256(weights).hexdigest()
    key = f"landmark-training/{digest}/weights.pth"
    client.put_object(Bucket=name, Key=key, Body=weights)
    report = {
        "sha256": digest,
        "weights": key,
        "settings": settings,
        "dataset": dataset_key,
        "losses": losses,
        "seconds": round(time.time() - began),
    }
    client.put_object(
        Bucket=name, Key=f"landmark-training/{digest}/report.json", Body=json.dumps(report).encode()
    )
    return report | {"predictions": predictions}


def predict_frames(model: LandmarkNetwork, root: Path) -> dict[str, list]:
    """Every frame's peaks, whatever its split."""
    import torch
    from samples import Frames

    from pb_tokei.landmark_network import heatmap_peaks

    rows = json.loads((root / "frames.json").read_text())
    reader = Frames(root, "train")
    out = {}
    with torch.inference_mode(), torch.autocast("cuda", dtype=torch.bfloat16):
        for i in range(0, len(rows), 16):
            group = rows[i : i + 16]
            x = torch.stack(
                [torch.from_numpy(reader.read(r).transpose(2, 0, 1).copy()) for r in group]
            )
            found = heatmap_peaks(model(x.cuda().float()))
            for r, p in zip(group, found.cpu().tolist(), strict=True):
                out[r["file"]] = [[[round(v, 5) for v in q] for q in c] for c in p]
    return out


@app.function(gpu=GPU, cpu=4, memory=16384, timeout=1200, secrets=[modal.Secret.from_name(SECRET)])
def predict(dataset_key: str, weights_key: str) -> dict:
    import torch

    from pb_tokei.landmark_network import LandmarkNetwork

    client, name = bucket()
    root = Path("/data")
    data = client.get_object(Bucket=name, Key=dataset_key)["Body"].read()
    with tarfile.open(fileobj=io.BytesIO(data)) as tar:
        tar.extractall(root, filter="data")
    model = LandmarkNetwork().cuda().eval()
    weights = client.get_object(Bucket=name, Key=weights_key)["Body"].read()
    model.load_state_dict(torch.load(io.BytesIO(weights), weights_only=True))
    return predict_frames(model, root)


def upload(dataset: Path) -> str:
    """Pack the dataset under the private bucket's expiring footage prefix."""
    from pb_tokei.cloud.r2 import R2ObjectStore

    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w") as tar:
        for path in sorted(p for p in dataset.rglob("*") if p.is_file()):
            info = tar.gettarinfo(str(path), str(path.relative_to(dataset)))
            info.mtime = 0
            with path.open("rb") as f:
                tar.addfile(info, f)
    data = buffer.getvalue()
    key = f"footage/landmarks-{hashlib.sha256(data).hexdigest()}.tar"
    store = R2ObjectStore.from_settings()
    if not store.exists(key):
        store.put(key, data)
    print(f"dataset {len(data) / 1e6:.0f} MB")
    return key


@app.local_entrypoint()
def main(
    dataset: str,
    out: str,
    steps: int = 6000,
    batch: int = 12,
    lr: float = 4e-4,
    seed: int = 1,
    synthetic: float = 0.5,
    start: str = "",
    max_minutes: int = 100,
    weights: str = "",
) -> None:
    key = upload(Path(dataset))
    target = Path(out)
    target.mkdir(parents=True, exist_ok=True)
    if weights:
        (target / "predictions.json").write_text(json.dumps(predict.remote(key, weights)))
        return
    settings = {
        "steps": steps,
        "batch": batch,
        "lr": lr,
        "seed": seed,
        "synthetic": synthetic,
        "start": start,
        "max_seconds": max_minutes * 60,
    }
    report = train.remote(key, settings)
    (target / "predictions.json").write_text(json.dumps(report.pop("predictions")))
    (target / "report.json").write_text(json.dumps(report, indent=1))
    print(json.dumps(report, indent=1))
