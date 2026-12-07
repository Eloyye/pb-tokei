"""Launch the Electron desktop shell from a source checkout."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

from pb_tokei.annotate.frontend import UPDATE_COMMAND
from pb_tokei.database_paths import existing_database_path
from pb_tokei.process import CommandRunner

DESKTOP_DIR = Path(__file__).resolve().parents[2] / "desktop"


def launch_desktop(
    db_path: Path | None,
    *,
    desktop_dir: Path | None = None,
    run: CommandRunner | None = None,
) -> int:
    """Launch Electron from `desktop/` and return its exit code."""
    target_dir = DESKTOP_DIR if desktop_dir is None else desktop_dir
    if not target_dir.is_dir() or not (target_dir / "package.json").is_file():
        print(
            f"error: desktop app requires a source checkout with {target_dir}",
            file=sys.stderr,
        )
        return 1

    if run is None and not (target_dir / "node_modules").is_dir():
        print(
            f"error: desktop dependencies are not installed. Run `{UPDATE_COMMAND}`.",
            file=sys.stderr,
        )
        return 1

    cmd = ["bun", "run", "start"]
    if db_path is not None:
        # First `--` ends bun's flags; second tells electron-forge to forward `--db` to Electron.
        cmd.extend(["--", "--", "--db", str(existing_database_path(db_path))])

    try:
        result = (
            subprocess.run(cmd, cwd=target_dir, stdin=subprocess.DEVNULL, check=False)
            if run is None
            else run(cmd)
        )
    except FileNotFoundError as exc:
        if exc.filename in (None, "bun"):
            print(
                "error: `bun` was not found on PATH. Install Bun (https://bun.sh) and retry.",
                file=sys.stderr,
            )
        else:
            print(f"error: {exc}", file=sys.stderr)
        return 1
    except OSError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130
    return result.returncode
