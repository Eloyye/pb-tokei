"""Fetch short sections of the dataset's broadcasts with yt-dlp. Re-running fetches only gaps."""

from __future__ import annotations

import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from broadcasts import BROADCASTS, SECTION_SECONDS, section_starts

WORKERS = 4


def fetch(video_id: str, out: Path) -> str:
    folder = out / video_id
    folder.mkdir(parents=True, exist_ok=True)
    starts = section_starts(video_id, BROADCASTS[video_id][2])
    todo = [s for s in starts if not list(folder.glob(f"{s}.*"))]
    if todo:
        sections = [a for s in todo for a in ("--download-sections", f"*{s}-{s + SECTION_SECONDS}")]
        result = subprocess.run(
            ["yt-dlp", "-q", "--no-warnings", "-f", "bv*[height<=1080]", *sections]
            + ["-o", str(folder / "%(section_start)d.%(ext)s")]
            + ["--", f"https://www.youtube.com/watch?v={video_id}"],
            capture_output=True, text=True, timeout=600, check=False,
        )  # fmt: skip
        if result.returncode:
            return f"{video_id} FAILED {result.stderr[-200:]}"
    return f"{video_id} {len([p for p in folder.iterdir() if p.suffix != '.part'])}/{len(starts)}"


if __name__ == "__main__":
    out = Path(sys.argv[1])
    with ThreadPoolExecutor(WORKERS) as pool:
        for line in pool.map(lambda v: fetch(v, out), BROADCASTS):
            print(line, flush=True)
