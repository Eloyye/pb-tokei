"""Copy a candidate's published checkpoints into private R2 and check they load (#250).

Runs on Modal without a GPU. It never executes code from a checkpoint: files load with
`weights_only=True` or are reported as unreadable.
"""

from __future__ import annotations

import base64
import hashlib
import io
import re
import urllib.parse
import urllib.request
import zipfile
from collections.abc import Callable, Iterable, Iterator
from xml.etree import ElementTree

from pb_tokei.cloud.ball_architectures import BLURBALL, TRACKNETV3

TRACKNET_ZIP_URL = (
    "https://drive.usercontent.google.com/download"
    "?id=1CfzE87a0f6LhBp0kniSl1-89zaLCZ8cA&export=download&confirm=t"
)
BLURBALL_HOST = "https://cloud.cs.uni-tuebingen.de"
BLURBALL_SHARE = "6Z8TpM3sXRKHzGC"
_TIMEOUT = 120
_MAX_BYTES = 1 << 30

type Fetch = Callable[[urllib.request.Request | str], bytes]


def _fetch(request: urllib.request.Request | str) -> bytes:
    with urllib.request.urlopen(request, timeout=_TIMEOUT) as response:
        data = response.read(_MAX_BYTES + 1)
    if len(data) > _MAX_BYTES:
        raise ValueError("A published checkpoint is over 1 GiB")
    return data


def _share_request(path: str, method: str = "GET") -> urllib.request.Request:
    token = base64.b64encode(f"{BLURBALL_SHARE}:".encode()).decode()
    request = urllib.request.Request(
        f"{BLURBALL_HOST}/public.php/webdav/{urllib.parse.quote(path.lstrip('/'))}", method=method
    )
    request.add_header("Authorization", f"Basic {token}")
    if method == "PROPFIND":
        request.add_header("Depth", "infinity")
    return request


def share_listing(xml: bytes) -> list[tuple[str, int]]:
    """Each file in a Nextcloud WebDAV listing, as its path inside the share and its size."""
    ns = {"d": "DAV:"}
    files: list[tuple[str, int]] = []
    for response in ElementTree.fromstring(xml).findall("d:response", ns):
        href = urllib.parse.unquote(response.findtext("d:href", "", ns))
        size = response.findtext(".//d:getcontentlength", None, ns)
        if size is not None and not href.endswith("/"):
            files.append((href.split("/public.php/webdav", 1)[-1], int(size)))
    return files


def published_files(architecture: str, fetch: Fetch = _fetch) -> Iterator[tuple[str, bytes, dict]]:
    """Each published checkpoint of `architecture` as its name, its bytes and where it came from."""
    if architecture == TRACKNETV3:
        with zipfile.ZipFile(io.BytesIO(fetch(TRACKNET_ZIP_URL))) as archive:
            for member in archive.namelist():
                name = member.rsplit("/", 1)[-1]
                if name in ("TrackNet_best.pt", "InpaintNet_best.pt"):
                    yield name, archive.read(member), {"origin": TRACKNET_ZIP_URL, "member": member}
    elif architecture == BLURBALL:
        listing = share_listing(fetch(_share_request("/", "PROPFIND")))
        print(f"Share holds: {listing}", flush=True)
        for path, size in listing:
            if re.search(r"blur", path, re.IGNORECASE):
                yield (
                    path.rsplit("/", 1)[-1],
                    fetch(_share_request(path)),
                    {
                        "origin": f"{BLURBALL_HOST}/index.php/s/{BLURBALL_SHARE}",
                        "path": path,
                        "listed_bytes": size,
                        "share": listing,
                    },
                )
    else:
        raise ValueError(f"No published checkpoint to fetch for {architecture!r}")


def check_load(name: str, data: bytes) -> dict:
    """How the checkpoint's state dict matches the vendored network, loaded without pickled code."""
    import torch

    from pb_tokei.vision_tasks.hrnet import WasbHRNet
    from pb_tokei.vision_tasks.tracknet import InpaintNet, TrackNet

    try:
        checkpoint = torch.load(io.BytesIO(data), map_location="cpu", weights_only=True)
    except Exception as exc:  # noqa: BLE001 - reported, never retried unsafely
        return {"weights_only_error": f"{type(exc).__name__}: {exc}"}
    keys = sorted(checkpoint) if isinstance(checkpoint, dict) else []
    found = next((k for k in ("model_state_dict", "state_dict", "model") if k in keys), None)
    report: dict = {"top_level_keys": keys, "state_key": found}
    if "param_dict" in keys:
        report["param_dict"] = {k: repr(v) for k, v in checkpoint["param_dict"].items()}
    if found is None:
        return report
    state = {k.removeprefix("module."): v for k, v in checkpoint[found].items()}
    net = (
        TrackNet()
        if name.startswith("TrackNet")
        else InpaintNet()
        if name.startswith("InpaintNet")
        else WasbHRNet(squeeze_excite=True)
    )
    own = net.state_dict()
    report |= {
        "network": type(net).__name__,
        "missing": sorted(own.keys() - state.keys()),
        "unexpected": sorted(state.keys() - own.keys()),
        "shape_mismatch": sorted(
            k for k in own.keys() & state.keys() if own[k].shape != state[k].shape
        ),
    }
    report["loads_strictly"] = not (
        report["missing"] or report["unexpected"] or report["shape_mismatch"]
    )
    return report


def fetch_base(
    architecture: str,
    put: Callable[[str, bytes], None],
    fetch: Fetch = _fetch,
    files: Iterable[tuple[str, bytes, dict]] | None = None,
) -> list[dict]:
    """Copies each published checkpoint to `ball-bases/<sha256>/<name>` and reports on it.
    `files` stands in for the publisher's host with copies downloaded by hand."""
    results = []
    found = published_files(architecture, fetch) if files is None else files
    for name, data, provenance in found:
        digest = hashlib.sha256(data).hexdigest()
        key = f"ball-bases/{digest}/{name}"
        put(key, data)
        results.append(
            {"name": name, "bytes": len(data), "sha256": digest, "key": key}
            | provenance
            | check_load(name, data)
        )
    if not results:
        raise ValueError(f"Found no published checkpoint for {architecture!r}")
    return results
