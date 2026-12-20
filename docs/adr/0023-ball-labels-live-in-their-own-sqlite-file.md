# Ball labels live in their own SQLite file

_Extends [ADR 0001](0001-rally-log-is-the-seam.md) and [ADR 0008](0008-one-rally-log-per-annotation-server.md)._

Ball labels are training and test data for the ball model, not Match facts. They are stored in `ball_labels.sqlite` beside the Rally Log, not in `rally_log.duckdb` and not in `.pb-tokei-cache/`.

- **Keyed by video, not Match.** Each label is keyed by the converted video's sha256 and the absolute frame. Nothing keys on the ball `METHOD_VERSION`, so rebuilding ball points never touches labels.
- **The Gold Set is per video too.** A video that any Gold Set Match uses is never labelled, through whichever Match it is opened, and never exported. `RallyLog.gold_set_videos()` is the one source of that rule for the API and the export.
- **SQLite, not DuckDB.** Each key press upserts one row, and the export command reads the file while the annotation server may have it open. SQLite in WAL mode allows both. DuckDB lets only one process open a file read-write.
- **Schema version.** A `meta` row holds `schema_version`. A file from a newer pb-tokei is refused. Bumping the version means migrating older files on open.
- **Schema v2** (#292). Each label records its `source` (`confirmed`, `changed`, `interpolated` or `bulk_accepted`), the model its proposal came from (null when none was consulted) and an optional `contact` or `bounce` mark. Label Clips have hard-case tags, and a `test_video` table flags at most one video as the test set. Splits are computed from the clip id, never stored. Opening a v1 file migrates it in the open transaction: SQLite can't change a CHECK, so the labels table is rebuilt. Every v1 label keeps its source and records `wasb-sbdt/tennis` as its model. That is a literal, not the current default model: it records what v1 used and must not follow a later default. Each version's migration is one step in a table, so v3 adds one entry.
- **Schema v3** (#255). Each Label Clip records its `camera_view` (`main` or `sideline`), derived from the Play Segment it lies in, and `clips.csv` appends it as a `camera_view` column while `clip_id` (and train/val splits) stays unchanged. Opening a v2 file rebuilds `clips` in the open transaction, assigning `main` to every existing clip.
- **Schema v4** (#347). Each Label Clip records `events_checked`: every contact and first bounce in it is marked, so `ball-events eval` scores it ([ADR 0030](0030-keyframe-marks-in-checked-label-clips-are-event-ground-truth.md)). Opening a v3 file rebuilds `clips` with every clip unchecked.
- **Schema v5.** `clips.events_only` distinguishes clips created for timing alone. It defaults to false for all existing clips. A clip keeps this choice across edits and resizes. An events-only clip skips fill-in and stays out of position exports and Training Rounds. Both kinds use the same Keyframe marks and `events_checked` flag.

## Considered Options

- **Tables in the Rally Log:** rejected. Labels would follow a Match rather than its footage, and the Rally Log would hold data Event Processing must never read.
- **The rebuildable cache:** rejected. Labels are operator work and must never be deleted to rebuild.
- **One JSON file per video:** rejected. Each key press would rewrite the whole file.

## Consequences

- pb-tokei now writes a second database engine's files beside the Rally Log. Backing up a Rally Log's folder backs up its labels.
- Deleting a Match keeps its labels, like its footage, because another Match may use the same video.
