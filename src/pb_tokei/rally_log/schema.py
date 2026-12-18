"""DuckDB schema for the Rally Log, built in code.

Every fact is two columns: `<name>` holding the value and `<name>_certainty` holding
'observed', 'inferred' or 'unknown'. A CHECK keeps them consistent: Unknown facts have no value.
Court points are `<name>_x`, `<name>_y` and `<name>_certainty`.

Tables carry primary keys, uniqueness and CHECK constraints, but no foreign keys: DuckDB can't
update or delete a child row and delete a now-orphaned parent row in the same transaction
(ADR 0016). `RallyLog` enforces referential integrity inside its transactional operations.
"""

import hashlib
import logging
import threading
from collections.abc import Callable
from enum import StrEnum

import duckdb

from .model import (
    FRONTCOURT_MAX_Y_FT,
    AdjustmentKind,
    AnchorKind,
    AnnotationMode,
    CameraView,
    Certainty,
    ContactKind,
    ErrorKind,
    Gender,
    Handedness,
    Landmark,
    LetReason,
    OperatorWorkspace,
    Parity,
    RallyStatus,
    RefereeCall,
    Ruling,
    ShotClass,
    Tour,
    WinnerSource,
    Zone,
)


def _one_of(column: str, enum: type[StrEnum]) -> str:
    values = ", ".join(f"'{member.value}'" for member in enum)
    return f"CHECK ({column} IN ({values}))"


def _fact(
    name: str,
    sql_type: str,
    *,
    optional: bool = False,
    values: str = "",
    default_unknown: bool = False,
) -> str:
    """Columns and checks for one fact. An optional fact belongs to a part that may be absent."""
    certainty = f"{name}_certainty"
    if sql_type == "POINT":
        value_columns = [f"{name}_x", f"{name}_y"]
        columns = [f"{name}_x DOUBLE", f"{name}_y DOUBLE"]
    else:
        value_columns = [name]
        columns = [f"{name} {sql_type} {values}".rstrip()]
    not_null = "" if optional else " NOT NULL"
    default = " DEFAULT 'unknown'" if default_unknown else ""
    columns.append(f"{certainty} VARCHAR{not_null}{default} {_one_of(certainty, Certainty)}")
    all_null = " AND ".join(f"{c} IS NULL" for c in value_columns)
    none_null = " AND ".join(f"{c} IS NOT NULL" for c in value_columns)
    columns.append(
        f"CHECK (({certainty} IS NULL AND {all_null})"
        f" OR ({certainty} = 'unknown' AND {all_null})"
        f" OR ({certainty} <> 'unknown' AND {none_null}))"
    )
    return ",\n    ".join(columns)


def matches_table(name: str) -> str:
    return f"""
CREATE TABLE IF NOT EXISTS {name} (
    id UUID PRIMARY KEY,
    tournament_id UUID NOT NULL,
    team_a_id UUID NOT NULL,
    team_b_id UUID NOT NULL,
    franchise_match_id UUID,
    franchise_position INTEGER CHECK (franchise_position BETWEEN 1 AND 4),
    date DATE,
    source_video_url VARCHAR,
    source_video_id VARCHAR,
    source_video_path VARCHAR,
    source_video_frames INTEGER CHECK (source_video_frames > 0),
    source_video_sha256 VARCHAR CHECK (regexp_full_match(source_video_sha256, '[0-9a-f]{{64}}')),
    annotation_mode VARCHAR NOT NULL DEFAULT '{AnnotationMode.GOLD}'
        {_one_of("annotation_mode", AnnotationMode)},
    reviewed BOOLEAN NOT NULL DEFAULT FALSE,
    gold_set BOOLEAN NOT NULL DEFAULT FALSE,
    CHECK (team_a_id <> team_b_id),
    CHECK (franchise_position IS NULL OR franchise_match_id IS NOT NULL),
    -- One Match per Position in a Franchise Match; NULLs are distinct, so unplaced Matches pass.
    UNIQUE (franchise_match_id, franchise_position),
    CHECK (
        (source_video_url IS NULL AND source_video_id IS NULL AND source_video_path IS NULL)
        OR (
            source_video_url IS NOT NULL
            AND source_video_id IS NOT NULL
            AND source_video_path IS NOT NULL
        )
    ),
    CHECK (source_video_frames IS NULL OR source_video_path IS NOT NULL),
    CHECK (source_video_sha256 IS NULL OR source_video_path IS NOT NULL)
)"""


def _migrate_matches(db: duckdb.DuckDBPyConnection) -> None:
    columns = {
        name
        for (name,) in db.execute(
            "SELECT column_name FROM duckdb_columns() WHERE table_name = 'matches'"
        ).fetchall()
    }
    flags = ("reviewed", "gold_set")
    if {"source_video_frames", "annotation_mode", "date", *flags} <= columns:
        return

    if {"source_video_frames", "annotation_mode", "date"} <= columns:
        # The flags add no CHECK constraint, so alter `matches` in place rather than rebuilding.
        # DuckDB's ADD COLUMN ... DEFAULT FALSE fills existing rows before SET NOT NULL runs.
        db.execute("BEGIN TRANSACTION")
        try:
            for flag in flags:
                if flag not in columns:
                    db.execute(f"ALTER TABLE matches ADD COLUMN {flag} BOOLEAN DEFAULT FALSE")
                    db.execute(f"ALTER TABLE matches ALTER COLUMN {flag} SET NOT NULL")
        except BaseException:
            db.execute("ROLLBACK")
            raise
        db.execute("COMMIT")
        return

    # Older logs can also predate SourceVideo or `date`. Absent columns take the new table defaults.
    copied = ", ".join(
        name
        for name in (
            "id",
            "tournament_id",
            "team_a_id",
            "team_b_id",
            "franchise_match_id",
            "date",
            "source_video_url",
            "source_video_id",
            "source_video_path",
            "source_video_frames",
            "annotation_mode",
            "reviewed",
            "gold_set",
        )
        if name in columns
    )
    db.execute("BEGIN TRANSACTION")
    try:
        db.execute(matches_table("matches_migrated"))
        db.execute(f"INSERT INTO matches_migrated ({copied}) SELECT {copied} FROM matches")
        db.execute("DROP TABLE matches")
        db.execute("ALTER TABLE matches_migrated RENAME TO matches")
    except BaseException:
        db.execute("ROLLBACK")
        raise
    db.execute("COMMIT")


def play_segments_table(name: str) -> str:
    """The Play Segments table. Frame ranges are inclusive, so a one-frame segment is allowed."""
    return f"""
CREATE TABLE IF NOT EXISTS {name} (
    match_id UUID NOT NULL,
    start_frame INTEGER NOT NULL CHECK (start_frame >= 0),
    end_frame INTEGER NOT NULL,
    camera_view VARCHAR NOT NULL {_one_of("camera_view", CameraView)},
    CHECK (start_frame <= end_frame),
    PRIMARY KEY (match_id, start_frame)
)"""


def calibration_landmarks_table(name: str) -> str:
    """The Calibration Landmarks table: placed (image coords + click frame) or not visible."""
    return f"""
CREATE TABLE IF NOT EXISTS {name} (
    match_id UUID NOT NULL,
    camera_view VARCHAR NOT NULL {_one_of("camera_view", CameraView)},
    effective_from_frame INTEGER NOT NULL,
    landmark VARCHAR NOT NULL {_one_of("landmark", Landmark)},
    status VARCHAR NOT NULL CHECK (status IN ('placed', 'not_visible')),
    image_x DOUBLE CHECK (image_x BETWEEN 0 AND 1),
    image_y DOUBLE CHECK (image_y BETWEEN 0 AND 1),
    frame INTEGER CHECK (frame >= 0),
    CHECK (
        (status = 'placed' AND image_x IS NOT NULL AND image_y IS NOT NULL AND frame IS NOT NULL)
        OR (status = 'not_visible' AND image_x IS NULL AND image_y IS NULL AND frame IS NULL)
    ),
    PRIMARY KEY (match_id, camera_view, effective_from_frame, landmark)
)"""


def shot_positions_table(name: str) -> str:
    """Each Player's court position and Settled fact at a Shot's contact."""
    return f"""
CREATE TABLE IF NOT EXISTS {name} (
    {_SHOT_KEY},
    player_id UUID NOT NULL,
    {_fact("position", "POINT")},
    {_fact("settled", "BOOLEAN")},
    PRIMARY KEY (match_id, game_number, rally_number, log_position, player_id)
)"""


def games_table(name: str) -> str:
    """The Games table. A Game's span is inclusive at both ends, or both NULL with no bounds yet.
    `check_games` keeps spans from overlapping (ADR 0017)."""
    return f"""
CREATE TABLE IF NOT EXISTS {name} (
    match_id UUID NOT NULL,
    number INTEGER NOT NULL,
    start_frame INTEGER CHECK (start_frame >= 0),
    end_frame INTEGER,
    CHECK ((start_frame IS NULL) = (end_frame IS NULL)),
    CHECK (start_frame <= end_frame),
    PRIMARY KEY (match_id, number)
)"""


def _migrate_game_bounds(db: duckdb.DuckDBPyConnection) -> None:
    """Gives an older `games` table stored bounds (ADR 0017).

    A Game runs from its first framed Rally's start to its last framed Rally's end (an
    open-ended Rally counts by its start). A Game with no framed Rallies gets no bounds, and so
    does a Game whose span would overlap an earlier Game's, since Games can't overlap.
    """
    has_bounds = db.execute(
        "SELECT 1 FROM duckdb_columns() WHERE table_name = 'games' AND column_name = 'start_frame'"
    ).fetchone()
    if has_bounds is not None:
        return
    rows = db.execute(
        """
        SELECT g.match_id, g.number, min(r.start_frame), max(coalesce(r.end_frame, r.start_frame))
        FROM games g
        LEFT JOIN rallies r
          ON r.match_id = g.match_id AND r.game_number = g.number AND r.start_frame IS NOT NULL
        GROUP BY g.match_id, g.number
        ORDER BY g.match_id, g.number
        """
    ).fetchall()
    migrated: list[tuple[object, int, int | None, int | None]] = []
    last_end: dict[object, int] = {}
    for match_id, number, start, end in rows:
        if start is not None and (match_id not in last_end or start > last_end[match_id]):
            migrated.append((match_id, number, start, end))
            last_end[match_id] = end
        else:
            migrated.append((match_id, number, None, None))
    db.execute("BEGIN TRANSACTION")
    try:
        db.execute(games_table("games_migrated"))
        if migrated:
            db.executemany("INSERT INTO games_migrated VALUES (?, ?, ?, ?)", migrated)
        db.execute("DROP TABLE games")
        db.execute("ALTER TABLE games_migrated RENAME TO games")
    except BaseException:
        db.execute("ROLLBACK")
        raise
    db.execute("COMMIT")


def rallies_table(name: str) -> str:
    """The Rallies table. `status` is annotation-workflow state that Event Processing ignores, and
    `scoreboard_winner_id` is kept apart from `winner_id` (ADR 0013)."""
    return f"""
CREATE TABLE IF NOT EXISTS {name} (
    {_RALLY_KEY},
    number INTEGER NOT NULL,
    start_frame INTEGER,
    end_frame INTEGER,
    score_serving INTEGER,
    score_receiving INTEGER,
    score_server_number INTEGER CHECK (score_server_number IN (1, 2)),
    score_certainty VARCHAR NOT NULL {_one_of("score_certainty", Certainty)},
    CHECK ((score_certainty = 'unknown') = (score_serving IS NULL)),
    CHECK ((score_serving IS NULL) = (score_receiving IS NULL)),
    CHECK ((score_serving IS NULL) = (score_server_number IS NULL)),
    {_fact("serving_team_id", _TEAM)},
    {_fact("server_id", _PLAYER)},
    {_fact("returner_id", _PLAYER)},
    {_fact("referee_call", "VARCHAR", values=_one_of("referee_call", RefereeCall))},
    has_challenge BOOLEAN NOT NULL,
    {_fact("challenger_id", _PLAYER, optional=True)},
    {_fact("challenge_original_call", "VARCHAR", optional=True)},
    {_fact("challenge_ruling", "VARCHAR", optional=True, values=_RULING)},
    CHECK (has_challenge = (challenger_id_certainty IS NOT NULL)),
    CHECK (has_challenge = (challenge_original_call_certainty IS NOT NULL)),
    CHECK (has_challenge = (challenge_ruling_certainty IS NOT NULL)),
    {_fact("winner_id", _TEAM)},
    winner_source VARCHAR {_one_of("winner_source", WinnerSource)},
    {_fact("scoreboard_winner_id", _TEAM)},
    status VARCHAR NOT NULL {_one_of("status", RallyStatus)},
    manual_winner_id UUID,
    cleared_start_fields VARCHAR[] DEFAULT [],
    PRIMARY KEY (match_id, game_number, number)
)"""


# The `rallies` columns added for Rally and Shot entry (ADR 0013), in table order.
_RALLY_STATUS_COLUMNS = ["scoreboard_winner_id", "scoreboard_winner_id_certainty", "status"]


def _migrate_rally_chips(db: duckdb.DuckDBPyConnection) -> None:
    """Preserves legacy Winners in play and adds storage for explicit chip clears."""
    columns = {
        name
        for (name,) in db.execute(
            "SELECT column_name FROM duckdb_columns() WHERE table_name = 'rallies'"
        ).fetchall()
    }
    if {"manual_winner_id", "cleared_start_fields"} <= columns:
        return
    db.execute("BEGIN TRANSACTION")
    try:
        if "manual_winner_id" not in columns:
            db.execute("ALTER TABLE rallies ADD COLUMN manual_winner_id UUID")
            db.execute(
                "UPDATE rallies SET manual_winner_id = winner_id "
                "WHERE winner_source = 'play' AND winner_id_certainty = 'observed'"
            )
        if "cleared_start_fields" not in columns:
            db.execute("ALTER TABLE rallies ADD COLUMN cleared_start_fields VARCHAR[] DEFAULT []")
    except BaseException:
        db.execute("ROLLBACK")
        raise
    db.execute("COMMIT")


def _migrate_rally_status(db: duckdb.DuckDBPyConnection) -> None:
    """Adds `scoreboard_winner_id` (Unknown) and `status` to an older `rallies` table.

    A Rally that already holds Shots, Observation Gaps or any known fact is In progress; any
    other is Empty.
    """
    columns = [
        name
        for (name,) in db.execute(
            "SELECT column_name FROM duckdb_columns() WHERE table_name = 'rallies' "
            "ORDER BY column_index"
        ).fetchall()
    ]
    if "status" in columns and "scoreboard_winner_id" in columns:
        return
    # Copy every column the old table has, by name, so the copy can't drift out of line.
    kept = [c for c in columns if c not in _RALLY_STATUS_COLUMNS]
    old = ", ".join(f"r.{c}" for c in kept)
    has_scoreboard = "scoreboard_winner_id" in columns
    scoreboard = (
        "r.scoreboard_winner_id, r.scoreboard_winner_id_certainty"
        if has_scoreboard
        else "NULL, 'unknown'"
    )
    recorded = " OR ".join(
        [
            *(
                f"r.{fact}_certainty <> 'unknown'"
                for fact in (
                    "score",
                    "serving_team_id",
                    "server_id",
                    "returner_id",
                    "referee_call",
                    "winner_id",
                )
            ),
            "r.has_challenge",
            *(
                f"EXISTS (SELECT 1 FROM {table} e WHERE e.match_id = r.match_id "
                "AND e.game_number = r.game_number AND e.rally_number = r.number)"
                for table in ("shots", "observation_gaps")
            ),
        ]
    )
    status = (
        "r.status"
        if "status" in columns
        else f"CASE WHEN {recorded} THEN 'in_progress' ELSE 'empty' END"
    )
    db.execute("BEGIN TRANSACTION")
    try:
        db.execute(rallies_table("rallies_migrated"))
        target = ", ".join([*kept, *_RALLY_STATUS_COLUMNS])
        db.execute(
            f"INSERT INTO rallies_migrated ({target}) "
            f"SELECT {old}, {scoreboard}, {status} FROM rallies r"
        )
        db.execute("DROP TABLE rallies")
        db.execute("ALTER TABLE rallies_migrated RENAME TO rallies")
    except BaseException:
        db.execute("ROLLBACK")
        raise
    db.execute("COMMIT")


def migrate(db: duckdb.DuckDBPyConnection) -> None:
    """Brings a Rally Log made by an older version up to the current schema.

    Run after `STATEMENTS`. DuckDB can't alter a CHECK, so a table whose check changed is copied
    into a fresh one. A migration that changes stored data without changing `STATEMENTS` must
    bump `SCHEMA_REVISION`, or Rally Logs already stamped current won't run it (ADR 0021).
    """
    _migrate_matches(db)

    old_check = db.execute(
        "SELECT 1 FROM duckdb_constraints() WHERE table_name = 'play_segments' "
        "AND constraint_type = 'CHECK' AND expression = '(start_frame < end_frame)'"
    ).fetchone()
    if old_check is not None:
        db.execute("BEGIN TRANSACTION")
        try:
            db.execute(play_segments_table("play_segments_migrated"))
            db.execute("INSERT INTO play_segments_migrated SELECT * FROM play_segments")
            db.execute("DROP TABLE play_segments")
            db.execute("ALTER TABLE play_segments_migrated RENAME TO play_segments")
        except BaseException:
            db.execute("ROLLBACK")
            raise
        db.execute("COMMIT")

    has_landmark_frame = db.execute(
        "SELECT 1 FROM duckdb_columns() WHERE table_name = 'calibration_landmarks' "
        "AND column_name = 'frame'"
    ).fetchone()
    if has_landmark_frame is None:
        db.execute("BEGIN TRANSACTION")
        try:
            db.execute(calibration_landmarks_table("calibration_landmarks_migrated"))
            db.execute(
                """
                INSERT INTO calibration_landmarks_migrated (
                    match_id,
                    camera_view,
                    effective_from_frame,
                    landmark,
                    status,
                    image_x,
                    image_y,
                    frame
                )
                SELECT
                    cl.match_id,
                    cl.camera_view,
                    cl.effective_from_frame,
                    cl.landmark,
                    'placed',
                    cl.image_x,
                    cl.image_y,
                    c.reference_frame
                FROM calibration_landmarks cl
                JOIN calibrations c
                  ON c.match_id = cl.match_id
                 AND c.camera_view = cl.camera_view
                 AND c.effective_from_frame = cl.effective_from_frame
                """
            )
            db.execute("DROP TABLE calibration_landmarks")
            db.execute("ALTER TABLE calibration_landmarks_migrated RENAME TO calibration_landmarks")
        except BaseException:
            db.execute("ROLLBACK")
            raise
        db.execute("COMMIT")

    has_settled = db.execute(
        "SELECT 1 FROM duckdb_columns() WHERE table_name = 'shot_positions' "
        "AND column_name = 'settled'"
    ).fetchone()
    if has_settled is None:
        db.execute("BEGIN TRANSACTION")
        try:
            db.execute(shot_positions_table("shot_positions_migrated"))
            db.execute(
                f"""
                INSERT INTO shot_positions_migrated (
                    match_id,
                    game_number,
                    rally_number,
                    log_position,
                    player_id,
                    position_x,
                    position_y,
                    position_certainty,
                    settled,
                    settled_certainty
                )
                SELECT
                    match_id,
                    game_number,
                    rally_number,
                    log_position,
                    player_id,
                    position_x,
                    position_y,
                    position_certainty,
                    CASE
                        WHEN position_certainty <> 'unknown'
                         AND abs(position_y) > {FRONTCOURT_MAX_Y_FT}
                        THEN FALSE
                        ELSE NULL
                    END,
                    CASE
                        WHEN position_certainty <> 'unknown'
                         AND abs(position_y) > {FRONTCOURT_MAX_Y_FT}
                        THEN position_certainty
                        ELSE 'unknown'
                    END
                FROM shot_positions
                """
            )
            db.execute("DROP TABLE shot_positions")
            db.execute("ALTER TABLE shot_positions_migrated RENAME TO shot_positions")
        except BaseException:
            db.execute("ROLLBACK")
            raise
        db.execute("COMMIT")

    _migrate_rally_chips(db)
    _migrate_rally_status(db)
    _migrate_drop_foreign_keys(db)
    _migrate_player_anchors_ignore(db)
    _migrate_match_video_sha256(db)
    _migrate_match_franchise_position(db)
    _migrate_shots(db)
    _migrate_players(db)
    _migrate_game_bounds(db)
    _migrate_tournament_rulebooks(db)
    _migrate_mlp_gender_positions(db)


_logger = logging.getLogger(__name__)

_REV1_MENS_POSITION = 1
_REV1_WOMENS_POSITION = 2


def _migrate_mlp_gender_positions(db: duckdb.DuckDBPyConnection) -> None:
    """Revision 2 swap of MLP gender-doubles Positions: revision 1 stored Men's at 1 and Women's at
    2, while MLP 2025/2026 plays Women's at 1 and Men's at 2. Moves only Matches whose four Players
    disagree with their Position (idempotent) and clears to NULL first so DuckDB's per-row UNIQUE
    check on `(franchise_match_id, franchise_position)` allows swapping 1 and 2 in place."""
    candidates = db.execute(
        f"""
        SELECT m.id, m.franchise_match_id, m.franchise_position
        FROM matches m
        JOIN teams ta ON ta.id = m.team_a_id
        JOIN teams tb ON tb.id = m.team_b_id
        JOIN players pa1 ON pa1.id = ta.player_low_id
        JOIN players pa2 ON pa2.id = ta.player_high_id
        JOIN players pb1 ON pb1.id = tb.player_low_id
        JOIN players pb2 ON pb2.id = tb.player_high_id
        WHERE m.franchise_position IN ({_REV1_MENS_POSITION}, {_REV1_WOMENS_POSITION})
          AND (
              (
                  m.franchise_position = {_REV1_MENS_POSITION}
                  AND pa1.gender = 'male'
                  AND pa2.gender = 'male'
                  AND pb1.gender = 'male'
                  AND pb2.gender = 'male'
              )
              OR (
                  m.franchise_position = {_REV1_WOMENS_POSITION}
                  AND pa1.gender = 'female'
                  AND pa2.gender = 'female'
                  AND pb1.gender = 'female'
                  AND pb2.gender = 'female'
              )
          )
        """
    ).fetchall()
    if not candidates:
        return
    moves = [
        (
            match_id,
            fm_id,
            _REV1_WOMENS_POSITION if pos == _REV1_MENS_POSITION else _REV1_MENS_POSITION,
        )
        for match_id, fm_id, pos in candidates
    ]
    moving_ids = {match_id for match_id, _, _ in moves}
    all_pos = db.execute(
        f"SELECT id, franchise_match_id, franchise_position FROM matches "
        f"WHERE franchise_position IN ({_REV1_MENS_POSITION}, {_REV1_WOMENS_POSITION})"
    ).fetchall()
    occupied = {(fm_id, pos) for match_id, fm_id, pos in all_pos if match_id not in moving_ids}
    safe_moves: list[tuple[object, int]] = []
    for match_id, fm_id, target in moves:
        if (fm_id, target) in occupied:
            _logger.warning(
                "Skipped MLP position migration for Match %s: Position %s in Franchise Match %s"
                " is already occupied",
                match_id,
                target,
                fm_id,
            )
            continue
        safe_moves.append((match_id, target))
    if not safe_moves:
        return
    db.execute("BEGIN TRANSACTION")
    try:
        for match_id, _ in safe_moves:
            db.execute("UPDATE matches SET franchise_position = NULL WHERE id = ?", [match_id])
        for match_id, target in safe_moves:
            db.execute(
                "UPDATE matches SET franchise_position = ? WHERE id = ?",
                [target, match_id],
            )
    except BaseException:
        db.execute("ROLLBACK")
        raise
    db.execute("COMMIT")


def _migrate_tournament_rulebooks(db: duckdb.DuckDBPyConnection) -> None:
    if db.execute(
        "SELECT 1 FROM duckdb_columns() WHERE table_name = 'tournaments' "
        "AND column_name = 'rulebook'"
    ).fetchone():
        return
    # Legacy table renames can leave a dangling reference even after outgoing FKs are gone.
    _clear_ghost_foreign_keys(db)
    # Pin the Tour defaults at the introduction of Rulebooks. Future catalog entries only
    # change the default for newly created Tournaments.
    db.execute("BEGIN TRANSACTION")
    try:
        db.execute(tournaments_table("tournaments_migrated"))
        db.execute(
            """
            INSERT INTO tournaments_migrated (id, name, tour, rulebook)
            SELECT id, name, tour, CASE tour
                WHEN 'ppa' THEN 'ppa-2026'
                WHEN 'app' THEN 'app-2025'
                WHEN 'mlp' THEN 'mlp-2026'
            END FROM tournaments
            """
        )
        db.execute("DROP TABLE tournaments")
        db.execute("ALTER TABLE tournaments_migrated RENAME TO tournaments")
    except BaseException:
        db.execute("ROLLBACK")
        raise
    db.execute("COMMIT")


def players_table(name: str) -> str:
    return f"""
CREATE TABLE IF NOT EXISTS {name} (
    id UUID PRIMARY KEY,
    name VARCHAR NOT NULL,
    handedness VARCHAR NOT NULL {_one_of("handedness", Handedness)},
    gender VARCHAR {_one_of("gender", Gender)}
)"""


def _migrate_players(db: duckdb.DuckDBPyConnection) -> None:
    """Adds nullable `gender` with its CHECK constraint to an older `players` table."""
    columns = {
        name
        for (name,) in db.execute(
            "SELECT column_name FROM duckdb_columns() WHERE table_name = 'players'"
        ).fetchall()
    }
    if "gender" in columns:
        return
    # A log that dropped outgoing FKs before `gender` was added can still carry stale parent-table
    # references on `players` from pre-ADR-0016 table renames.
    _clear_ghost_foreign_keys(db)
    db.execute("BEGIN TRANSACTION")
    try:
        db.execute(players_table("players_migrated"))
        db.execute(
            "INSERT INTO players_migrated (id, name, handedness) "
            "SELECT id, name, handedness FROM players"
        )
        db.execute("DROP TABLE players")
        db.execute("ALTER TABLE players_migrated RENAME TO players")
    except BaseException:
        db.execute("ROLLBACK")
        raise
    db.execute("COMMIT")


def teams_table(name: str) -> str:
    return f"""
CREATE TABLE IF NOT EXISTS {name} (
    id UUID PRIMARY KEY,
    player_low_id UUID NOT NULL,
    player_high_id UUID NOT NULL,
    CHECK (player_low_id < player_high_id),
    UNIQUE (player_low_id, player_high_id)
)"""


def franchise_matches_table(name: str) -> str:
    return f"""
CREATE TABLE IF NOT EXISTS {name} (
    id UUID PRIMARY KEY,
    tournament_id UUID NOT NULL,
    franchise_a_id UUID NOT NULL,
    franchise_b_id UUID NOT NULL
)"""


def shots_table(name: str) -> str:
    return f"""
CREATE TABLE IF NOT EXISTS {name} (
    {_SHOT_KEY},
    {_fact("shot_number", "INTEGER")},
    {_fact("hitter_id", _PLAYER)},
    {_fact("contact_frame", "INTEGER")},
    {_fact("bounce_frame", "INTEGER", default_unknown=True)},
    {_fact("contact_zone", "VARCHAR", values=_one_of("contact_zone", Zone))},
    {_fact("shot_class", "VARCHAR", values=_one_of("shot_class", ShotClass))},
    {_fact("contact_kind", "VARCHAR", values=_one_of("contact_kind", ContactKind))},
    {_fact("erne", "BOOLEAN")},
    {_fact("atp", "BOOLEAN")},
    {_fact("net_cord", "BOOLEAN", default_unknown=True)},
    {_fact("landing", "POINT")},
    has_error BOOLEAN NOT NULL,
    {_fact("error_kind", "VARCHAR", optional=True, values=_one_of("error_kind", ErrorKind))},
    {_fact("error_player_id", _PLAYER, optional=True)},
    CHECK (has_error = (error_kind_certainty IS NOT NULL)),
    CHECK (has_error = (error_player_id_certainty IS NOT NULL)),
    PRIMARY KEY (match_id, game_number, rally_number, log_position)
)"""


def player_anchors_table(name: str) -> str:
    return f"""
CREATE TABLE IF NOT EXISTS {name} (
    match_id UUID NOT NULL,
    frame INTEGER NOT NULL CHECK (frame >= 0),
    player_id UUID,
    kind VARCHAR NOT NULL {_one_of("kind", AnchorKind)},
    image_x DOUBLE NOT NULL CHECK (image_x BETWEEN 0 AND 1),
    image_y DOUBLE NOT NULL CHECK (image_y BETWEEN 0 AND 1),
    CHECK ((kind = 'ignore') = (player_id IS NULL)),
    -- NULLs are distinct here, so `check_player_anchors` keeps ignore anchors unique.
    UNIQUE (match_id, frame, player_id)
)"""


def team_ends_table(name: str) -> str:
    return f"""
CREATE TABLE IF NOT EXISTS {name} (
    match_id UUID NOT NULL,
    effective_from_frame INTEGER NOT NULL CHECK (effective_from_frame >= 0),
    near_team_id UUID NOT NULL,
    PRIMARY KEY (match_id, effective_from_frame)
)"""


# Pre-ADR-0016 migrations rebuilt these tables with REFERENCES constraints under `<name>_migrated`
# and renamed them into place. DuckDB leaves the temporary name in the referenced parent tables'
# internal FK lists, blocking later DROP TABLE and DELETE statements on those parents.
_LEGACY_GHOST_FOREIGN_KEYS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("matches_migrated", ("tournaments", "teams", "franchise_matches")),
    ("rallies_migrated", ("teams", "players")),
    ("shot_positions_migrated", ("players",)),
)


def _clear_ghost_foreign_keys(db: duckdb.DuckDBPyConnection) -> None:
    """Clears stale parent-table FK entries left by pre-ADR-0016 table renames.

    Creating and immediately dropping an empty table of the ghost name referencing those parents
    makes DuckDB remove every dangling reference to that ghost name. Verified on DuckDB 2.0.0;
    recheck when bumping `duckdb` in `pyproject.toml`.
    """
    existing = {name for (name,) in db.execute("SELECT table_name FROM duckdb_tables()").fetchall()}
    for ghost_table, ghost_parents in _LEGACY_GHOST_FOREIGN_KEYS:
        if ghost_table in existing:
            continue
        target_parents = tuple(parent for parent in ghost_parents if parent in existing)
        if not target_parents:
            continue
        columns = ", ".join(
            f"ref_{idx} UUID REFERENCES {parent} (id)" for idx, parent in enumerate(target_parents)
        )
        db.execute("BEGIN TRANSACTION")
        try:
            db.execute(f"CREATE TABLE {ghost_table} ({columns})")
            db.execute(f"DROP TABLE {ghost_table}")
        except BaseException:
            db.execute("ROLLBACK")
            raise
        db.execute("COMMIT")


def _rebuild_table(db: duckdb.DuckDBPyConnection, table: str, ddl: Callable[[str], str]) -> None:
    columns = [
        col
        for (col,) in db.execute(
            "SELECT column_name FROM duckdb_columns() WHERE table_name = ? ORDER BY column_index",
            [table],
        ).fetchall()
    ]
    cols = ", ".join(columns)
    migrated = f"{table}_migrated"
    db.execute("BEGIN TRANSACTION")
    try:
        db.execute(ddl(migrated))
        db.execute(f"INSERT INTO {migrated} ({cols}) SELECT {cols} FROM {table}")
        db.execute(f"DROP TABLE {table}")
        db.execute(f"ALTER TABLE {migrated} RENAME TO {table}")
    except BaseException:
        db.execute("ROLLBACK")
        raise
    db.execute("COMMIT")


def _migrate_drop_foreign_keys(db: duckdb.DuckDBPyConnection) -> None:
    """Rebuilds legacy tables carrying foreign keys so edits and orphan deletes can share one
    transaction (ADR 0016). Children are rebuilt before their parents."""
    fk_tables = {
        name
        for (name,) in db.execute(
            "SELECT DISTINCT table_name FROM duckdb_constraints() "
            "WHERE constraint_type = 'FOREIGN KEY'"
        ).fetchall()
    }
    if not fk_tables:
        return
    child_tables: tuple[tuple[str, Callable[[str], str]], ...] = (
        ("shot_positions", shot_positions_table),
        ("shots", shots_table),
        ("rallies", rallies_table),
        ("player_anchors", player_anchors_table),
        ("team_ends", team_ends_table),
        ("matches", matches_table),
    )
    parent_tables: tuple[tuple[str, Callable[[str], str]], ...] = (
        ("franchise_matches", franchise_matches_table),
        ("teams", teams_table),
    )
    for table, ddl in child_tables:
        if table in fk_tables:
            _rebuild_table(db, table, ddl)
    # Stale `*_migrated` refs on parents block DROP TABLE below; clear them once children are
    # rebuilt.
    _clear_ghost_foreign_keys(db)
    for table, ddl in parent_tables:
        if table in fk_tables:
            _rebuild_table(db, table, ddl)


def _migrate_player_anchors_ignore(db: duckdb.DuckDBPyConnection) -> None:
    """Makes `player_id` nullable for `ignore` anchors (issue #281). A primary-key column can't be
    NULL, so the old primary key becomes a UNIQUE constraint, which treats NULLs as distinct."""
    has_primary_key = db.execute(
        "SELECT 1 FROM duckdb_constraints() WHERE table_name = 'player_anchors' "
        "AND constraint_type = 'PRIMARY KEY'"
    ).fetchone()
    if has_primary_key is not None:
        _rebuild_table(db, "player_anchors", player_anchors_table)


def _migrate_match_video_sha256(db: duckdb.DuckDBPyConnection) -> None:
    """Adds the converted video's sha256. Runs after legacy foreign keys are gone, because its
    CHECKs need a rebuild and a referenced `matches` can't be dropped."""
    has_sha256 = db.execute(
        "SELECT 1 FROM duckdb_columns() WHERE table_name = 'matches' "
        "AND column_name = 'source_video_sha256'"
    ).fetchone()
    if has_sha256 is None:
        _rebuild_table(db, "matches", matches_table)


def _migrate_match_franchise_position(db: duckdb.DuckDBPyConnection) -> None:
    """Adds each Match's Position in its Franchise Match, NULL for every existing Match. Its
    CHECKs and UNIQUE need a rebuild, after legacy foreign keys are gone."""
    has_position = db.execute(
        "SELECT 1 FROM duckdb_columns() WHERE table_name = 'matches' "
        "AND column_name = 'franchise_position'"
    ).fetchone()
    if has_position is None:
        _rebuild_table(db, "matches", matches_table)


def _migrate_shots(db: duckdb.DuckDBPyConnection) -> None:
    """Default missing Facts to Unknown and update the Error Kind constraint in one rebuild."""
    columns = db.execute(
        "SELECT column_name FROM duckdb_columns() WHERE table_name = 'shots' "
        "AND column_name IN ('net_cord', 'bounce_frame')"
    ).fetchall()
    if len(columns) < 2:
        _rebuild_table(db, "shots", shots_table)


_RALLY_KEY = "match_id UUID NOT NULL, game_number INTEGER NOT NULL"
_SHOT_KEY = f"{_RALLY_KEY}, rally_number INTEGER NOT NULL, log_position INTEGER NOT NULL"
_PLAYER = "UUID"
_TEAM = "UUID"
_RULING = _one_of("challenge_ruling", Ruling)


def tournaments_table(name: str) -> str:
    return f"""
CREATE TABLE IF NOT EXISTS {name} (
    id UUID PRIMARY KEY,
    name VARCHAR NOT NULL,
    tour VARCHAR NOT NULL {_one_of("tour", Tour)},
    rulebook VARCHAR NOT NULL
)"""


STATEMENTS = [
    tournaments_table("tournaments"),
    players_table("players"),
    teams_table("teams"),
    """
CREATE TABLE IF NOT EXISTS franchises (
    id UUID PRIMARY KEY,
    name VARCHAR NOT NULL
)""",
    franchise_matches_table("franchise_matches"),
    matches_table("matches"),
    f"""
CREATE TABLE IF NOT EXISTS operator_sessions (
    match_id UUID NOT NULL,
    session_id UUID NOT NULL,
    workspace VARCHAR NOT NULL {_one_of("workspace", OperatorWorkspace)},
    started_at TIMESTAMPTZ NOT NULL,
    ended_at TIMESTAMPTZ NOT NULL,
    active_seconds DOUBLE NOT NULL CHECK (isfinite(active_seconds) AND active_seconds >= 0),
    CHECK (ended_at >= started_at),
    PRIMARY KEY (match_id, session_id)
)""",
    play_segments_table("play_segments"),
    f"""
CREATE TABLE IF NOT EXISTS calibrations (
    match_id UUID NOT NULL,
    camera_view VARCHAR NOT NULL {_one_of("camera_view", CameraView)},
    effective_from_frame INTEGER NOT NULL CHECK (effective_from_frame >= 0),
    reference_frame INTEGER NOT NULL CHECK (reference_frame >= 0),
    PRIMARY KEY (match_id, camera_view, effective_from_frame)
)""",
    calibration_landmarks_table("calibration_landmarks"),
    games_table("games"),
    rallies_table("rallies"),
    f"""
CREATE TABLE IF NOT EXISTS rally_lets (
    {_RALLY_KEY},
    rally_number INTEGER NOT NULL,
    let_number INTEGER NOT NULL CHECK (let_number > 0),
    reason VARCHAR NOT NULL {_one_of("reason", LetReason)},
    start_frame INTEGER CHECK (start_frame >= 0),
    end_frame INTEGER CHECK (end_frame >= 0),
    CHECK (start_frame <= end_frame),
    PRIMARY KEY (match_id, game_number, rally_number, let_number)
)""",
    f"""
CREATE TABLE IF NOT EXISTS game_adjustments (
    {_RALLY_KEY},
    adjustment_number INTEGER NOT NULL CHECK (adjustment_number > 0),
    kind VARCHAR NOT NULL {_one_of("kind", AdjustmentKind)},
    team_id UUID NOT NULL,
    player_id UUID,
    after_rally INTEGER NOT NULL CHECK (after_rally >= 0),
    frame INTEGER CHECK (frame >= 0),
    score_serving INTEGER CHECK (score_serving >= 0),
    score_receiving INTEGER CHECK (score_receiving >= 0),
    score_server_number INTEGER CHECK (score_server_number IN (1, 2)),
    CHECK ((kind = 'score_correction') = (score_serving IS NOT NULL)),
    CHECK ((score_serving IS NULL) = (score_receiving IS NULL)),
    CHECK ((score_serving IS NULL) = (score_server_number IS NULL)),
    PRIMARY KEY (match_id, game_number, adjustment_number)
)""",
    shots_table("shots"),
    shot_positions_table("shot_positions"),
    f"""
CREATE TABLE IF NOT EXISTS observation_gaps (
    {_SHOT_KEY},
    missing VARCHAR NOT NULL {_one_of("missing", Parity)},
    PRIMARY KEY (match_id, game_number, rally_number, log_position)
)""",
    player_anchors_table("player_anchors"),
    team_ends_table("team_ends"),
    """
CREATE TABLE IF NOT EXISTS rule_check_flags (
    match_id UUID NOT NULL,
    issue_key VARCHAR NOT NULL,
    note VARCHAR,
    evidence JSON NOT NULL,
    PRIMARY KEY (match_id, issue_key)
)""",
    # The schema stamp (ADR 0021). Its columns never change: an older pb-tokei must still be
    # able to read and rewrite the stamp a newer one left.
    """
CREATE TABLE IF NOT EXISTS schema_stamp (
    schema_fingerprint VARCHAR NOT NULL,
    catalog_fingerprint VARCHAR NOT NULL
)""",
]

# A Match's Games and everything under them, children first: rewritten by `replace_games`.
GAME_TABLES = [
    "shot_positions",
    "observation_gaps",
    "shots",
    "rally_lets",
    "rallies",
    "game_adjustments",
    "games",
]

# Rewritten as a unit when a Match is saved, children first.
MATCH_CONTENT_TABLES = [
    *GAME_TABLES,
    "play_segments",
    "calibration_landmarks",
    "calibrations",
    "player_anchors",
    "team_ends",
    "rule_check_flags",
]


# --- Schema stamp (ADR 0021) --------------------------------------------------------------

SCHEMA_REVISION = 2
"""Bump when a migration changes stored data without changing `STATEMENTS`."""

SCHEMA_FINGERPRINT = hashlib.sha256(
    "\n".join([str(SCHEMA_REVISION), *STATEMENTS]).encode()
).hexdigest()
"""Identifies the schema this pb-tokei creates and migrates to."""

# SQL for a hash of every table's DDL in the Rally Log, as DuckDB reports it. Any CREATE, DROP,
# ALTER or rename changes it, whoever runs it. Keep it a parenthesised scalar subquery: it is
# spliced into other queries as a value.
_CATALOG_FINGERPRINT_SQL = """(
    SELECT sha256(string_agg(table_name || chr(10) || sql, chr(10) ORDER BY table_name))
    FROM duckdb_tables()
    WHERE database_name = current_database() AND schema_name = current_schema()
)"""

# Serializes schema upgrades within this process. DuckDB's file lock already keeps a second
# process from opening the file read-write at the same time.
_UPGRADE_LOCK = threading.Lock()


def ensure_schema(db: duckdb.DuckDBPyConnection) -> None:
    """Creates or migrates the Rally Log schema in `db`, unless its stamp shows it is current.

    The stamp holds the `SCHEMA_FINGERPRINT` of the pb-tokei that last brought the file up to
    date and the catalog's fingerprint at that moment. If either differs now (an older or newer
    pb-tokei, or tables changed since), every statement and migration runs, as they are
    idempotent, and the file is stamped again.
    """
    if _stamped_current(db):
        return
    with _UPGRADE_LOCK:
        if _stamped_current(db):
            return
        for statement in STATEMENTS:
            db.execute(statement)
        migrate(db)
        db.execute("BEGIN TRANSACTION")
        try:
            db.execute("DELETE FROM schema_stamp")
            db.execute(
                "INSERT INTO schema_stamp (schema_fingerprint, catalog_fingerprint) "
                f"SELECT ?, {_CATALOG_FINGERPRINT_SQL}",
                [SCHEMA_FINGERPRINT],
            )
        except BaseException:
            db.execute("ROLLBACK")
            raise
        db.execute("COMMIT")


def _stamped_current(db: duckdb.DuckDBPyConnection) -> bool:
    try:
        rows = db.execute(
            "SELECT schema_fingerprint, catalog_fingerprint IS NOT DISTINCT FROM "
            f"{_CATALOG_FINGERPRINT_SQL} FROM schema_stamp"
        ).fetchall()
    except duckdb.CatalogException, duckdb.BinderException:
        # No stamp table: a Rally Log from before stamps, or a new file.
        return False
    return rows == [(SCHEMA_FINGERPRINT, True)]
