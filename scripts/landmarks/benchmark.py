"""Score Landmark detectors on the held-out events.

    benchmark.py FRAMES_DIR DATASET_DIR SPLIT OUT_JSON PREDICTIONS_JSON

A Landmark is right within 10 px at 1080p. For every camera view it reports:

- solved: frames where every Landmark in shot is offered (placed, or expected behind a Player)
  and right, so the operator has nothing to fix;
- placed right: placed Landmarks that are right, of all in shot;
- placed wrong: placed Landmarks that are off, of all placed;
- false courts: frames with no court in which one was found.

No clicks help the detector. The predictions come from `train.py`.
"""

from __future__ import annotations

import json
import sys
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import cv2
import numpy as np
from frames import read

from pb_tokei.landmark_detection import detect_landmarks
from pb_tokei.rally_log import CameraView, Landmark

RIGHT_PX = 10.0
SIZE = np.array([1920, 1080])
TURN = [11 - i for i in range(12)]
NAMES = list(Landmark)


def detect(job: tuple[Path, dict, list]) -> dict | None:
    path, row, peaks = job
    cv2.setNumThreads(1)
    image = read(path)
    view = CameraView.SIDELINE if row["view"] == "sideline" else CameraView.MAIN
    found = detect_landmarks(image, view=view, hints={}, prior=None, peaks=np.array(peaks))
    if found is None:
        return None
    return {
        "placed": {NAMES.index(k): [p.x, p.y] for k, p in found.placed.items()},
        "expected": {NAMES.index(k): [p.x, p.y] for k, p in found.expected.items()},
    }


def score(row: dict, found: dict | None) -> dict:
    label = row["label"]
    if label is None:
        return {"false_court": found is not None}
    truth = np.array([[np.nan] * 2 if p is None else p for p in label["landmarks"]], float)
    margin = 0.005  # a Landmark on the very edge counts neither way
    shown = np.isfinite(truth).all(1) & (truth > margin).all(1) & (truth < 1 - margin).all(1)
    results: list[dict] = []
    # Only the Main and Sideline Views fix which end is which.
    for order in [range(12)] if row["view"] in ("main", "sideline") else [range(12), TURN]:
        t, s = truth[list(order)], shown[list(order)]
        offered = {} if found is None else {**found["expected"], **found["placed"]}
        errors = {
            int(i): float(np.hypot(*((np.array(p) - t[int(i)]) * SIZE))) for i, p in offered.items()
        }
        placed = [] if found is None else [int(i) for i in found["placed"]]
        # A placed point whose Landmark is out of shot has a finite error too, and counts as wrong.
        right = [i for i in placed if s[i] and errors[i] <= RIGHT_PX]
        wrong = [i for i in placed if not errors[i] <= RIGHT_PX]
        solved = all(errors.get(int(i), np.inf) <= RIGHT_PX for i in np.flatnonzero(s))
        result: dict = {
            "solved": solved,
            "shown": int(s.sum()),
            "placed": len(placed),
            "right": len(right),
            "wrong": len(wrong),
            "errors": [errors[i] for i in right],
            "found": found is not None,
        }
        results.append(result)
    return max(results, key=lambda r: (r["right"], -r["wrong"]))


def summary(rows: list[dict]) -> dict:
    n = len(rows)
    placed = sum(r["placed"] for r in rows)
    errors = [e for r in rows for e in r["errors"]]
    return {
        "frames": n,
        "found": sum(r["found"] for r in rows) / n,
        "solved": sum(r["solved"] for r in rows) / n,
        "placed_right": sum(r["right"] for r in rows) / sum(r["shown"] for r in rows),
        "placed_wrong": sum(r["wrong"] for r in rows) / max(1, placed),
        "median_px": float(np.median(errors)) if errors else None,
    }


if __name__ == "__main__":
    frames, dataset, split, out = map(Path, sys.argv[1:5])
    predictions = json.loads(Path(sys.argv[5]).read_text())
    rows = [
        r for r in json.loads((dataset / "frames.json").read_text()) if r["split"] == split.name
    ]
    jobs = [(frames / r["file"], r, predictions[r["file"]]) for r in rows]
    with ProcessPoolExecutor(6) as pool:
        found = list(pool.map(detect, jobs, chunksize=2))
    scored: list[dict] = [
        {**r, **score(r, f), "detection": f} for r, f in zip(rows, found, strict=True)
    ]
    courts = [r for r in scored if r["label"] is not None]
    empty = [r for r in scored if r["label"] is None]
    groups: dict[str, list[dict]] = {}
    for row in courts:
        for name in (
            row["view"],
            *(f"{row[k]} / {row['view']}" for k in ("event", "variant") if k in row),
        ):
            groups.setdefault(name, []).append(row)
    summaries = {name: summary(rows) for name, rows in sorted(groups.items())}
    false_courts = sum(r["false_court"] for r in empty)
    details = [{k: v for k, v in r.items() if k != "label"} for r in scored]
    out.write_text(
        json.dumps(
            {
                "split": split.name,
                "groups": summaries,
                "no_court": {"frames": len(empty), "false_courts": false_courts},
                "frames": details,
            },
            indent=1,
        )
    )
    for name, s in summaries.items():
        px = "-" if s["median_px"] is None else f"{s['median_px']:.1f}"
        print(
            f"{name:45s} n={s['frames']:3d} solved {s['solved']:4.0%} "
            f"right {s['placed_right']:4.0%} wrong {s['placed_wrong']:5.1%} median {px} px"
        )
    print(f"no court: {false_courts} false courts in {len(empty)} frames")
