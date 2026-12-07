# Relative Source Video paths follow the Rally Log's workspace

Each Match in a Rally Log can point to a Source Video on disk (`SourceVideo.path`). Previously, relative paths such as `footage/abc123.mp4` were resolved against the current working directory of whatever command ran. That meant a Rally Log could only find its videos when opened from the one directory it happened to be created in, which broke opening a remembered Rally Log from anywhere else.

Relative `SourceVideo.path` values use the Rally Log's workspace. A Rally Log in the checkout's `databases/` directory uses the corresponding workspace in the checkout. For example, `databases/league/season.duckdb` uses `league/` for footage and caches, and `databases/season.duckdb` uses the checkout root. Other Rally Logs use the directory containing their file.

- The annotation app and other readers resolve relative `SourceVideo.path` values against the Rally Log's workspace. Absolute paths are used as recorded.
- With `download --match`, `--footage-dir` defaults to `footage/` in the Rally Log's workspace. Without `--match`, the default is `./footage`. Videos inside the workspace are recorded by relative path. Other videos are recorded by absolute path.
- `match add` resolves a relative `[video] path` against its Roster File's directory first, then records the result using the same workspace rule.

## Considered Options

- **Always store absolute paths:** rejected because moving or renaming a project folder (or copying a Rally Log together with its `footage/` directory to another machine) would break every video link.
- **Keep resolving relative paths against the start directory:** rejected because remembering and reopening the last-used Rally Log (`pb-tokei annotate` with no `--db`) would fail whenever run from another directory.

## Consequences

- A checkout can move its Rally Logs into `databases/` while keeping its `footage/` directory and existing relative video paths. An external Rally Log works with a `footage/` directory beside it, including a symlinked directory.
- Videos stored outside the Rally Log's workspace are stored as absolute paths.
- Existing Rally Logs whose `SourceVideo.path` is already absolute need no migration. Any relative paths recorded under the previous cwd-relative rule (for example a Rally Log kept in a subdirectory while `footage/` lived in the repo root) are now reinterpreted relative to the Rally Log's directory; `match add` warns when a Roster File's `[video] path` does not exist at its resolved location so old cwd-relative Roster Files are not silently misrecorded.
- Fix commands shown by the annotation app always pass `--db <absolute path>` (and an absolute path for `pb-tokei convert`) so they run from any directory.
