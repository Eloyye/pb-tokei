"""Draft labels for new broadcasts from the network, kept only where the painted lines back them.

The network's court is polished onto the tape. A frame whose court isn't backed is tried again
from every backed frame of the same broadcast that shares its features. `SEEDS_JSON` maps
`VIDEO_ID/FRAME` to Landmarks clicked by hand, for frames the network got wrong, or to the name of
a clean frame from the same unmoving camera, whose label it then shares. A court that
isn't backed is kept as `unbacked`: `dataset.py` leaves it out unless a person accepted it.

    auto_labels.py FRAMES_DIR PREDICTIONS_JSON SEEDS_JSON LABELS_DIR VIDEO_ID...
"""

from __future__ import annotations

import json
import sys
from collections import Counter
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import cv2
import numpy as np
from frames import Frame, read, sheet
from samples import LINE_POINTS
from views import orient

from pb_tokei.calibration import Lens, fit_landmarks
from pb_tokei.camera_motion import _is_sane_homography, _match_features
from pb_tokei.court_fit import (
    COURT,
    COURT_LINES,
    BroadcastLens,
    Polished,
    fit_peaks,
    polish,
    project,
)
from pb_tokei.rally_log import ImagePoint, Landmark

ASPECT = 16 / 9
MIN_INLIERS = 30


def carried(
    found: Polished, h: np.ndarray, size: tuple[int, int]
) -> tuple[np.ndarray, float] | None:
    """A backed court seen through the image homography `h`, which is in `size` pixels."""
    pts = project(found.court_to_image, found.lens, COURT)
    ok = np.isfinite(pts).all(1) & (np.abs(pts) < 3).all(1)
    if ok.sum() < 4:
        return None
    moved = cv2.perspectiveTransform((pts[ok] * size)[None], h)[0] / size
    names = np.array(list(Landmark), object)[ok]
    # One term that bends as the lens's two do partway out: `polish` starts from one.
    k2 = found.lens.k2 if isinstance(found.lens, BroadcastLens) else 0.0
    lens = Lens(found.lens.k1 + 0.5 * k2, ASPECT)
    refit = fit_landmarks(
        {lm: ImagePoint(*p) for lm, p in zip(names, lens.undistort(moved), strict=True)}
    )
    return None if refit is None else (refit.court_to_image, lens.k1)


def lines_of(found: Polished) -> list[list[list[float] | None]]:
    """Points along each of `COURT_LINES` in the frame, None behind the camera or far outside."""
    share = np.linspace(0, 1, LINE_POINTS)[:, None]
    out = []
    for a, b in COURT_LINES:
        pts = project(found.court_to_image, found.lens, COURT[a] * (1 - share) + COURT[b] * share)
        near = np.isfinite(pts).all(1) & (np.abs(pts - 0.5) <= 3).all(1)
        out.append(
            [
                [round(float(v), 6) for v in p] if ok else None
                for p, ok in zip(pts, near, strict=True)
            ]
        )
    return out


def label_video(
    job: tuple[Path, dict[str, list], dict[str, dict | str]],
) -> tuple[str, dict[str, dict], int]:
    folder, predictions, seeds = job
    cv2.setNumThreads(1)
    done: dict[str, tuple[Polished, str]] = {}
    images = {}
    unbacked: dict[str, Polished] = {}
    for name, peaks in predictions.items():
        images[name] = read(folder / f"{name}.jpg")
        seed = seeds.get(name)
        if isinstance(seed, str):
            continue
        if seed:
            by_hand = fit_landmarks({Landmark(k): ImagePoint(*xy) for k, xy in seed.items()})
            court = None if by_hand is None else by_hand.court_to_image
        else:
            seen = fit_peaks(np.array(peaks), ASPECT)
            court = None if seen is None else seen.court_to_image
        if court is None:
            continue
        found = polish(images[name], orient(court))
        if found is not None and (found.backed or seed):
            done[name] = (found, "by hand" if seed else "network")
        elif found is not None:
            unbacked[name] = found
    frames = {name: Frame(folder / f"{name}.jpg") for name in predictions} if done else {}
    matcher = cv2.BFMatcher(cv2.NORM_HAMMING)
    fresh = list(done)
    while fresh:
        new = []
        for name in predictions:
            if name in done or isinstance(seeds.get(name), str):
                continue
            grid, matches = frames[name].grid, []
            for ref in fresh:
                for a, b in zip(frames[ref].feats, frames[name].feats, strict=True):
                    h, n, spread = _match_features(a, b, matcher, grid.sw, grid.sh)
                    if (
                        h is not None
                        and spread
                        and n >= MIN_INLIERS
                        and _is_sane_homography(h, grid.sw, grid.sh, strict_step=False)
                    ):
                        matches.append((n, ref, h))
            for _, ref, h in sorted(matches, key=lambda m: -m[0])[:4]:
                start = carried(done[ref][0], h, (grid.sw, grid.sh))
                found = None if start is None else polish(images[name], *start)
                if found is not None and found.backed:
                    done[name] = (found, "carried")
                    new.append(name)
                    break
        fresh = new
    for name, found in unbacked.items():
        done.setdefault(name, (found, "unbacked"))
    out = {}
    for name, (found, how) in done.items():
        pts = project(found.court_to_image, found.lens, COURT)
        out[name] = {
            "landmarks": [
                [round(float(v), 6) for v in p] if np.isfinite(p).all() else None for p in pts
            ],
            "court_to_image": found.court_to_image.tolist(),
            "lines": lines_of(found),
            "how": how,
            "cover": [None if np.isnan(c) else round(float(c), 2) for c in found.cover],
            "residual_px": round(found.residual_px, 2),
        }
    for name, clean in seeds.items():
        if isinstance(clean, str):
            out[name] = {**out[clean], "how": "same camera"}
    return folder.name, out, len(predictions)


if __name__ == "__main__":
    frames_dir, predictions_path, seeds_path, labels_dir = map(Path, sys.argv[1:5])
    labels_dir.mkdir(parents=True, exist_ok=True)
    everything = json.loads(predictions_path.read_text())
    seeds = json.loads(seeds_path.read_text())
    jobs = []
    for video in sys.argv[5:]:
        mine = {Path(k).stem: p for k, p in everything.items() if k.startswith(video + "/")}
        clicked = {k.split("/")[1]: s for k, s in seeds.items() if k.startswith(video + "/")}
        jobs.append((frames_dir / video, mine, clicked))
    with ProcessPoolExecutor(6) as pool:
        for video, labels, total in pool.map(label_video, jobs):
            (labels_dir / f"{video}.json").write_text(json.dumps(labels, indent=1))
            sheet(frames_dir / video, labels, labels_dir / f"{video}.jpg", columns=4)
            how = Counter(v["how"] for v in labels.values())
            print(video, f"{total} frames", dict(how), flush=True)
