"""Paths for database files and their workspaces in a pb-tokei source checkout."""

from __future__ import annotations

import os
from pathlib import Path

DATABASE_DIR_NAME = "databases"


def project_root(path: Path) -> Path | None:
    """Find the nearest pb-tokei checkout containing an absolute or relative path."""
    candidate = Path(os.path.abspath(path))
    return next(
        (
            directory
            for directory in (candidate, *candidate.parents)
            if (directory / "pyproject.toml").is_file()
            and (directory / "src" / "pb_tokei").is_dir()
        ),
        None,
    )


def database_creation_path(path: Path) -> Path:
    """Place a new project-local database under databases/, retaining its relative subfolders."""
    requested = path.expanduser()
    target = Path(os.path.abspath(requested))
    root = project_root(target.parent)
    if root is None:
        target = requested.resolve()
        root = project_root(target.parent)
    if root is None:
        return target

    relative = target.relative_to(root)
    directory = root.resolve() / DATABASE_DIR_NAME
    if relative.parts[0] == DATABASE_DIR_NAME:
        relative = relative.relative_to(DATABASE_DIR_NAME)
    target = (directory / relative).resolve()
    if not target.is_relative_to(directory) or target == directory:
        raise ValueError(f"Database path must be inside {directory}")
    return target


def existing_database_path(path: Path) -> Path:
    """Resolve an existing database, including one moved under databases/."""
    target = path.expanduser().resolve()
    if not target.exists():
        try:
            relocated = database_creation_path(path)
        except ValueError:
            return target
        if relocated.is_file():
            return relocated
    return target


def prepare_database_parent(path: Path) -> None:
    """Create missing folders for a new database inside the managed directory."""
    root = project_root(path.parent)
    if root is not None and path.is_relative_to(root / DATABASE_DIR_NAME):
        path.parent.mkdir(parents=True, exist_ok=True)


def open_or_create_database_path(path: Path) -> Path:
    """Find the database or prepare the directory where the store can create it."""
    target = existing_database_path(path)
    if target.exists():
        return target
    target = database_creation_path(path)
    prepare_database_parent(target)
    return target


def rally_log_workspace(db_path: Path) -> Path:
    """Find the workspace containing a Rally Log's footage and caches."""
    parent = Path(os.path.abspath(db_path)).parent
    root = project_root(parent)
    if root is not None and parent.is_relative_to(root / DATABASE_DIR_NAME):
        return root / parent.relative_to(root / DATABASE_DIR_NAME)
    return parent
