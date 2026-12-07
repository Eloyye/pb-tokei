"""Offline move of databases placed at the checkout root by earlier releases."""

from pathlib import Path

from pb_tokei.database_paths import DATABASE_DIR_NAME, project_root

_DUCKDB_SIDECARS = (".wal",)
_SQLITE_SIDECARS = ("-journal", "-wal", "-shm")


def _sidecars(path: Path) -> tuple[str, ...] | None:
    suffix = path.suffix.lower()
    if suffix == ".duckdb":
        return _DUCKDB_SIDECARS
    if suffix in {".sqlite", ".sqlite3"}:
        return _SQLITE_SIDECARS
    if suffix in {".db", ".db3"}:
        with path.open("rb") as database:
            header = database.read(16)
        if header == b"SQLite format 3\x00":
            return _SQLITE_SIDECARS
        if header[8:12] == b"DUCK":
            return _DUCKDB_SIDECARS
    return None


def move_project_databases(start: Path) -> list[Path]:
    root = project_root(start)
    if root is None:
        raise OSError("move-databases requires a pb-tokei source checkout")
    folder = root / DATABASE_DIR_NAME
    if folder.is_symlink():
        raise OSError(f"Database directory is a symlink: {folder}")

    sources: list[Path] = []
    for path in sorted(root.iterdir()):
        if not path.is_file() or path.is_symlink():
            continue
        sidecars = _sidecars(path)
        if sidecars is None:
            continue
        family = [path, *(path.with_name(path.name + suffix) for suffix in sidecars)]
        for member in family:
            target = folder / member.name
            if target.exists() or target.is_symlink():
                raise FileExistsError(f"Already exists: {target}")
            if member.is_symlink() or (member.exists() and not member.is_file()):
                raise OSError(f"Expected a regular database file: {member}")
            if member.is_file():
                sources.append(member)

    if not sources:
        return []
    folder.mkdir(exist_ok=True)
    linked: list[tuple[Path, Path]] = []
    removed: list[tuple[Path, Path]] = []
    try:
        for source in sources:
            target = folder / source.name
            target.hardlink_to(source)
            linked.append((source, target))
        for source, target in linked:
            source.unlink()
            removed.append((source, target))
    except OSError:
        for source, target in removed:
            source.hardlink_to(target)
        for _, target in linked:
            target.unlink()
        raise
    return [target for _, target in linked]
