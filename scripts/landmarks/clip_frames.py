"""Save the middle frame of every fetched clip as `VIDEO_ID/clip_SECOND.jpg`.

clip_frames.py CLIPS_DIR FRAMES_DIR
"""

from __future__ import annotations

import sys
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import cv2


def save(job: tuple[Path, Path]) -> bool:
    clip, target = job
    if target.exists():
        return True
    reader = cv2.VideoCapture(str(clip))
    images = []
    while len(images) < 120:
        ok, image = reader.read()
        if not ok:
            break
        images.append(image)
    if not images:
        return False
    image = images[len(images) // 2]
    if image.shape[:2] != (1080, 1920):
        image = cv2.resize(image, (1920, 1080), interpolation=cv2.INTER_CUBIC)
    target.parent.mkdir(parents=True, exist_ok=True)
    return cv2.imwrite(str(target), image, [cv2.IMWRITE_JPEG_QUALITY, 95])


if __name__ == "__main__":
    clips, frames = map(Path, sys.argv[1:3])
    jobs = [
        (c, frames / c.parent.name / f"clip_{c.stem}.jpg")
        for c in sorted(clips.glob("*/*"))
        if c.suffix in {".mp4", ".webm", ".mkv"} and ".temp" not in c.name
    ]
    with ProcessPoolExecutor(5) as pool:
        done = list(pool.map(save, jobs))
    print(f"{sum(done)}/{len(jobs)} frames")
    print("unreadable:", [str(j[0]) for j, ok in zip(jobs, done, strict=True) if not ok])
