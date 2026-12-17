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
from typing import TYPE_CHECKING
from xml.etree import ElementTree

from pb_tokei.cloud.ball_architectures import ARCHITECTURES, BLURBALL, TRACKNETV3

if TYPE_CHECKING:
    from torch import nn

_TIMEOUT = 120
_MAX_BYTES = 1 << 30

type Fetch = Callable[[urllib.request.Request | str], bytes]


def _fetch(request: urllib.request.Request | str) -> bytes:
    with urllib.request.urlopen(request, timeout=_TIMEOUT) as response:
        data = response.read(_MAX_BYTES + 1)
    if len(data) > _MAX_BYTES:
        raise ValueError("A published checkpoint is over 1 GiB")
    return data


def _share_request(share: str, path: str, method: str = "GET") -> urllib.request.Request:
    """A WebDAV request into a public Nextcloud share, given as `https://host/index.php/s/<token>`."""
    parts = urllib.parse.urlsplit(share)
    token = base64.b64encode(f"{parts.path.rstrip('/').rsplit('/', 1)[-1]}:".encode()).decode()
    request = urllib.request.Request(
        f"{parts.scheme}://{parts.netloc}/public.php/webdav/{urllib.parse.quote(path.lstrip('/'))}",
        method=method,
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
    arch = ARCHITECTURES[architecture]
    if architecture == TRACKNETV3 and arch.base is not None:
        wanted = {base.filename for base in arch.checkpoints}
        with zipfile.ZipFile(io.BytesIO(fetch(arch.base.download))) as archive:
            for member in archive.namelist():
                name = member.rsplit("/", 1)[-1]
                if name not in wanted:
                    continue
                if archive.getinfo(member).file_size > _MAX_BYTES:
                    raise ValueError(f"{member} is over 1 GiB uncompressed")
                yield name, archive.read(member), {"origin": arch.base.origin, "member": member}
    elif architecture == BLURBALL and arch.base is not None:
        share = arch.base.download
        listing = share_listing(fetch(_share_request(share, "/", "PROPFIND")))
        print(f"Share holds: {listing}", flush=True)
        for path, size in listing:
            if re.search(r"blur", path, re.IGNORECASE):
                yield (
                    path.rsplit("/", 1)[-1],
                    fetch(_share_request(share, path)),
                    {
                        "origin": arch.base.origin,
                        "path": path,
                        "listed_bytes": size,
                        "share": listing,
                    },
                )
    else:
        raise ValueError(f"No published checkpoint to fetch for {architecture!r}")


def network_for(architecture: str, name: str) -> Callable[[], nn.Module]:
    """The vendored network a published file of `architecture` should load into: the matching
    checkpoint's by file name, else the architecture's own."""
    arch = ARCHITECTURES[architecture]
    return next((b.build for b in arch.checkpoints if b.filename == name), arch.build)


def check_load(data: bytes, build: Callable[[], nn.Module]) -> dict:
    """How the checkpoint's state dict matches the vendored network, loaded without pickled code."""
    import torch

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
    net = build()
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
            | check_load(data, network_for(architecture, name))
        )
    if not results:
        raise ValueError(f"Found no published checkpoint for {architecture!r}")
    return results
