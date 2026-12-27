"""A local page for checking benchmark labels by eye.

Each frame shows its drafted court with every Landmark in shot, and a magnified crop of each.
Marking a frame wrong is kept in the browser; the button copies the list for `review.json`.

    check_page.py FRAMES_DIR DATASET_DIR OUT_DIR SPLIT...
"""

from __future__ import annotations

import html
import json
import sys
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import cv2
import numpy as np
from frames import draw_court, read

CROP, ZOOM = 36, 5
PAGE = Path(__file__).with_suffix(".html")


def draw(job: tuple[Path, dict, Path]) -> None:
    source, label, target = job
    image = read(source)
    size = np.array([image.shape[1], image.shape[0]])
    pts = np.array([[np.nan, np.nan] if p is None else p for p in label["landmarks"]])
    crops = []
    padded = cv2.copyMakeBorder(image, CROP, CROP, CROP, CROP, cv2.BORDER_CONSTANT)
    for p in pts:
        crop = np.zeros((CROP * ZOOM, CROP * ZOOM, 3), np.uint8)
        if np.isfinite(p).all() and (p > 0).all() and (p < 1).all():
            x, y = np.round(p * size).astype(int) + CROP // 2
            crop = cv2.resize(
                padded[y : y + CROP, x : x + CROP],
                None,
                fx=ZOOM,
                fy=ZOOM,
                interpolation=cv2.INTER_NEAREST,
            )
            cv2.drawMarker(crop, (crop.shape[1] // 2,) * 2, (255, 0, 255), cv2.MARKER_CROSS, 44, 1)
        crops.append(cv2.copyMakeBorder(crop, 0, 0, 0, 2, cv2.BORDER_CONSTANT, value=(90, 90, 90)))
    draw_court(image, label)
    strip = np.vstack([np.hstack(crops[:6]), np.hstack(crops[6:])])
    strip = cv2.resize(
        strip, (1280, round(strip.shape[0] * 1280 / strip.shape[1])), interpolation=cv2.INTER_AREA
    )
    target.parent.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(
        str(target),
        np.vstack([cv2.resize(image, (1280, 720), interpolation=cv2.INTER_AREA), strip]),
        [cv2.IMWRITE_JPEG_QUALITY, 82],
    )


if __name__ == "__main__":
    frames, dataset, out = map(Path, sys.argv[1:4])
    rows = [
        r
        for r in json.loads((dataset / "frames.json").read_text())
        if r["split"] in sys.argv[4:] and r["label"]
    ]
    with ProcessPoolExecutor(6) as pool:
        list(
            pool.map(
                draw,
                [(frames / r["file"], r["label"], out / "images" / r["file"]) for r in rows],
                chunksize=4,
            )
        )
    body, event = [], None
    for r in sorted(rows, key=lambda r: (r["event"], r["view"], r["file"])):
        if r["event"] != event:
            event = r["event"]
            body.append(f"<h2>{html.escape(event)}</h2>")
        name = html.escape(r["file"][:-4])
        body.append(
            f'<figure id="{name}"><img loading="lazy" src="images/{name}.jpg" alt="{name}">'
            f"<figcaption>{name} ({r['view']})<button></button></figcaption></figure>"
        )
    (out / "index.html").write_text(PAGE.read_text().replace("BODY", "\n".join(body)))
    print(len(rows), "frames on the page")
