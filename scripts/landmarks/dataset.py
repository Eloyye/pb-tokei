"""Pack labelled frames into a training folder: half-size JPEGs and `frames.json`.

dataset.py FRAMES_DIR LABELS_DIR REVIEW_JSON OUT_DIR
"""

from __future__ import annotations

import json
import sys
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import cv2
import numpy as np
from broadcasts import BROADCASTS, LOCAL
from frames import read
from views import view_of


def shrink(job: tuple[Path, Path]) -> None:
    source, target = job
    if not target.exists():
        target.parent.mkdir(parents=True, exist_ok=True)
        image = cv2.resize(read(source), (960, 540), interpolation=cv2.INTER_AREA)
        cv2.imwrite(str(target), image, [cv2.IMWRITE_JPEG_QUALITY, 92])


if __name__ == "__main__":
    frames_dir, labels_dir, review_path, out = map(Path, sys.argv[1:5])
    review = json.loads(review_path.read_text())
    events = {k: v[:2] for k, v in {**BROADCASTS, **LOCAL}.items()}
    rows, jobs = [], []
    for folder in sorted(p for p in frames_dir.iterdir() if p.name in events):
        split, event = events[folder.name]
        path = labels_dir / f"{folder.name}.json"
        labels = json.loads(path.read_text()) if path.exists() else {}
        for frame in sorted(folder.glob("*.jpg")):
            name = f"{folder.name}/{frame.stem}"
            label = labels.get(frame.stem)
            unchecked = label and label["how"] == "unbacked" and name not in review["accepted"]
            if unchecked or name in review["rejected"] or name in review["no_court"]:
                label = None
            state = "court" if label else "no-court" if name in review["no_court"] else "unlabelled"
            view = "none"
            if label:
                view = review["views"].get(name) or view_of(np.array(label["court_to_image"]))
            rows.append(
                {"file": f"{name}.jpg", "event": event, "view": view, "label": label,
                 "split": split if state != "unlabelled" else "unlabelled"}
            )  # fmt: skip
            jobs.append((frame, out / f"{name}.jpg"))
    with ProcessPoolExecutor(6) as pool:
        list(pool.map(shrink, jobs, chunksize=16))
    (out / "frames.json").write_text(json.dumps(rows))
    counts: dict[tuple[str, str], int] = {}
    for r in rows:
        key = (r["split"], "none" if r["label"] is None else r["view"])
        counts[key] = counts.get(key, 0) + 1
    print(counts)
