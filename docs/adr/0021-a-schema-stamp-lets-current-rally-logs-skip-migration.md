# A schema stamp lets a current Rally Log skip creating and migrating its schema

`RallyLog.open` used to run every `CREATE TABLE IF NOT EXISTS` in `STATEMENTS`, then every check in `migrate()`, each time it opened a file. The annotation server opens the Rally Log afresh for every request (ADR 0008), so each request paid for that. It cost about 30 ms of the 40 ms an open took, while connecting cost only 10 ms. A Rally Log written by this pb-tokei almost never needs any of it.

The Rally Log now holds a **schema stamp**: one row in a `schema_stamp` table with two hashes.

- **`schema_fingerprint`** identifies the schema the stamping pb-tokei builds. It's the SHA-256 of `SCHEMA_REVISION` and the text of `STATEMENTS`. Every enum value a CHECK lists is part of that text. So any change to a table, a column or an allowed value changes the fingerprint, with nothing to remember to bump.
- **`catalog_fingerprint`** is the SHA-256 of every table's DDL as DuckDB reports it (`duckdb_tables().sql`) at the moment of stamping. Any `CREATE`, `DROP`, `ALTER` or rename changes it, whether pb-tokei or someone with the DuckDB CLI ran it. Writing rows doesn't.

On open, `ensure_schema` reads the stamp and recomputes the catalog hash in one query. If the stamp has exactly one row, its `schema_fingerprint` is this pb-tokei's, and its `catalog_fingerprint` matches, the open does nothing more. Otherwise it runs every statement and migration as before, since they are all idempotent, and then rewrites the stamp in one transaction. The stamp is written last, so a crash mid-migration leaves the old stamp, and the next open migrates again.

- **Older files.** A Rally Log from before stamps has no `schema_stamp` table, and one stamped by an older pb-tokei has a different `schema_fingerprint`. Both take the full path and are stamped current.
- **Files from a newer pb-tokei.** The fingerprint is a hash, not a version number, so it can't say which side is newer. An older pb-tokei just sees a different fingerprint and does what every open did before: runs its own statements and migrations, which leave newer tables and columns alone, then stamps the file with its own fingerprint. The newer pb-tokei then sees a mismatch, runs its full path (which finds nothing to do), and stamps the file again. Alternating versions cost a full open each time, but nothing breaks. The stamp table's columns must never change, so that every version can read and rewrite it.
- **Data-only migrations.** A migration that changes stored data without changing `STATEMENTS` must bump `SCHEMA_REVISION`. Otherwise files already stamped current would never run it. `migrate()`'s docstring says so.
- **Two processes.** `RallyLog.open` opens the file read-write, and DuckDB lets only one process do that at a time, so two processes can't migrate the same file at once. Within one process, threads share the database. A process-wide lock serializes the full path, and a thread re-checks the stamp after taking it. So when several requests open an old file at once, one migrates it and the rest see the fresh stamp. Before this, every open ran the migrations concurrently and could hit transaction conflicts. The fast path takes no lock. The lock is separate from `_CONNECT_LOCK`, which still guards only `duckdb.connect` and `close`.

Recomputing the catalog hash costs about 6 ms of the roughly 17 ms a current open now takes. That's because listing tables makes DuckDB build its internal views on each new connection. We pay it so that hand edits and test fixtures that drop or alter a table after the stamp was written are still repaired, as they were before.

## Considered Options

- **An integer schema version bumped by each migration:** rejected. It relies on remembering to bump it whenever `STATEMENTS` changes, and a missed bump silently skips a migration. Deriving the fingerprint from `STATEMENTS` makes the common case automatic and leaves a manual bump (`SCHEMA_REVISION`) only for data-only migrations.
- **Stamp only the schema fingerprint, without the catalog hash:** rejected. An open would then take about 10.5 ms instead of 17 ms. But a file whose tables were changed after stamping, by hand or by a test building a legacy file from a current one, would never be repaired.
- **Check that every expected table and column binds, in one query:** rejected. It cost more than reading the catalog, and it misses changed types and constraints.
- **Compare the file's catalog with one built from `STATEMENTS` in memory:** rejected. Tables rebuilt or altered by migrations don't render the same DDL as freshly created ones, so migrated files would never match, and they would take the full path forever.
- **`PRAGMA user_version`:** not available in DuckDB.

## Consequences

- Each Rally Log has one more table, `schema_stamp`. `is_rally_log` still recognizes a Rally Log by its `matches` table.
- The first open after a pb-tokei upgrade, or after a DuckDB upgrade that renders DDL differently, takes the full path once.
- Tests that edit a Rally Log's tables with raw SQL keep working unchanged, because those edits change the catalog hash.
