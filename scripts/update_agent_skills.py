#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""Update this project's shared Poteto skills from the pstack mirror."""

import argparse
import os
import re
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = "https://github.com/backnotprop/pstack.git"
SETTINGS = "docs/agents/pstack-models.md"
PIN = re.compile(rb"^# Source: backnotprop/pstack at ([0-9a-f]{40})(?=\r?$)", re.MULTILINE)


def git(repo: Path, *args: str, data: bytes = b"") -> bytes:
    # Keep the scratch index isolated even when invoked from a Git hook.
    env = os.environ.copy()
    for key in (
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_COMMON_DIR",
    ):
        env.pop(key, None)
    return subprocess.run(
        ["git", *args], cwd=repo, env=env, input=data, stdout=subprocess.PIPE, check=True
    ).stdout


def project_tree(repo: Path, revision: str, settings: bytes) -> str:
    """Map an upstream revision to project paths using only the temporary clone's index."""
    git(repo, "read-tree", "--empty")
    git(repo, "read-tree", "--prefix=.agents/skills/", f"{revision}:skills")
    license_id = git(repo, "rev-parse", f"{revision}:LICENSE").strip()
    entries = [b"100644 " + license_id + b"\t.agents/pstack-LICENSE\n"]

    def add(mode: str, path: str, contents: bytes) -> None:
        blob = git(repo, "hash-object", "-w", "--stdin", data=contents).strip()
        entries.append(mode.encode() + b" " + blob + b"\t" + path.encode() + b"\n")

    add("100644", SETTINGS, settings)
    for entry in git(repo, "ls-files", "--stage", "-z").split(b"\0"):
        if not entry:
            continue
        metadata, path = entry.split(b"\t", 1)
        if metadata.split()[0] not in (b"100644", b"100755"):
            raise ValueError(f"Unsupported upstream file mode for {path!r}")
        relative = path.removeprefix(b".agents/skills/")
        if relative.count(b"/") != 1 or not relative.endswith(b"/SKILL.md"):
            continue
        name = relative.split(b"/")[0].decode()
        if not re.fullmatch(r"[a-z0-9_-]+", name):
            raise ValueError(f"Unexpected upstream skill name: {name!r}")
        add("120000", f".claude/skills/{name}", f"../../.agents/skills/{name}".encode())
    git(repo, "update-index", "--index-info", data=b"".join(entries))
    return git(repo, "write-tree").decode().strip()


def update(root: Path, source: str, check: bool) -> None:
    settings = (root / SETTINGS).read_bytes()
    pins = PIN.findall(settings)
    if len(pins) != 1:
        raise ValueError(f"Expected one pstack source revision in {SETTINGS}")
    old = pins[0].decode()

    with tempfile.TemporaryDirectory() as directory:
        repo = Path(directory)
        git(root, "clone", "-q", "--no-checkout", "-b", "main", source, directory)
        new = git(repo, "rev-parse", "HEAD").decode().strip()
        try:
            git(repo, "merge-base", "--is-ancestor", old, new)
        except subprocess.CalledProcessError as error:
            raise ValueError(
                f"Pinned revision {old[:10]} is missing from upstream main's history. "
                f"Verify the source revision in {SETTINGS} before retrying."
            ) from error
        if not git(repo, "diff", "--name-only", old, new, "--", "skills", "LICENSE"):
            print(f"Poteto skills are up to date with main ({new[:10]}).")
            return

        before = project_tree(repo, old, settings)
        after = project_tree(
            repo, new, PIN.sub(b"# Source: backnotprop/pstack at " + new.encode(), settings)
        )
        patch = git(
            repo,
            "diff",
            "--binary",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            before,
            after,
        )

    print(f"Poteto skills {old[:10]} -> {new[:10]}")
    print(git(root, "apply", "--stat", data=patch).decode(), end="", flush=True)
    if check:
        git(root, "apply", "--check", data=patch)
        print("Preview only. Run without --check to apply.")
    else:
        # Git checks the entire patch before writing, including links and the source pin.
        git(root, "apply", "--whitespace=nowarn", data=patch)
        print("Updated Poteto skills. Review the changes with git status.")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="preview without writing changes")
    try:
        update(ROOT, SOURCE, parser.parse_args().check)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        raise SystemExit(f"Skill update failed: {error}") from error


if __name__ == "__main__":
    main()
