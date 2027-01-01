"""Reading and writing the Rally Log in a DuckDB file."""

from __future__ import annotations

import datetime
import json
import os
import threading
from collections import defaultdict
from collections.abc import Callable, Collection, Generator, Iterable, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC
from enum import StrEnum
from pathlib import Path
from types import TracebackType
from typing import Any, Literal, Self
from uuid import UUID

import duckdb
from pydantic import JsonValue

from pb_tokei.database_paths import (
    existing_database_path,
    open_or_create_database_path,
    rally_log_workspace,
)

from .model import (
    UNKNOWN,
    Adjustment,
    AdjustmentKind,
    AnchorKind,
    AnnotationMode,
    Calibration,
    CameraView,
    Certainty,
    Challenge,
    ContactKind,
    CourtPoint,
    Error,
    ErrorKind,
    Fact,
    Franchise,
    FranchiseId,
    FranchiseMatch,
    FranchiseMatchId,
    FranchisePosition,
    Game,
    GameProgress,
    Gender,
    Handedness,
    Landmark,
    Let,
    LetReason,
    Match,
    MatchGames,
    MatchId,
    MatchMetadata,
    MatchRoster,
    MatchSummary,
    ObservationGap,
    OperatorSession,
    OperatorTimeSummary,
    OperatorWorkspace,
    Parity,
    PlacedLandmark,
    Player,
    PlayerAnchor,
    PlayerId,
    PlayerPosition,
    PlaySegment,
    PositionFrames,
    Rally,
    RallyProgress,
    RallyStartField,
    RallyStatus,
    RefereeCall,
    RosterMismatchError,
    Ruling,
    Score,
    Shot,
    ShotClass,
    SourceVideo,
    Team,
    TeamEnd,
    TeamId,
    Tour,
    Tournament,
    TournamentId,
    WinnerSource,
    Zone,
    check_calibrations,
    check_games,
    check_match_date,
    check_play_segments,
    check_player_anchors,
    check_team_ends,
    check_video_frames,
    check_video_sha256,
    match_discipline,
    new_id,
)
from .rule_check_flags import RuleCheckFlag, evidence_matches, match_evidence
from .schema import GAME_TABLES, MATCH_CONTENT_TABLES, ensure_schema

Row = tuple[Any, ...]

DEFAULT_DB_PATH = Path("rally_log.duckdb")
"""Fallback Rally Log filename in the current directory when `--db` and state aren't set."""

# Held while connecting to and closing a Rally Log. If one thread connects to a file while
# another is still closing the process's last connection to it, DuckDB opens the file a second
# time and fails with "Unique file handle conflict".
_CONNECT_LOCK = threading.Lock()

_OPERATOR_TOTALS = """
    COALESCE(SUM(active_seconds) FILTER (WHERE workspace = 'calibrate'), 0) AS calibrate_seconds,
    COALESCE(SUM(active_seconds) FILTER (WHERE workspace = 'annotate'), 0) AS annotate_seconds,
    COALESCE(SUM(active_seconds) FILTER (WHERE workspace = 'review'), 0) AS review_seconds
"""
# A Franchise Match's Matches sit together in Position order.
_MATCH_ORDER = (
    "m.date DESC NULLS LAST, t.name, m.franchise_match_id, m.franchise_position NULLS LAST, m.id"
)


def stored_video_path(video_path: Path, db_path: Path) -> Path:
    """Path to record in a Rally Log for `video_path` (ADR 0007).

    Relative to the Rally Log's workspace when the video lives inside it; absolute otherwise.
    Lexical paths are checked first so symlinked footage still records as `footage/...`.
    """
    lexical_video = Path(os.path.abspath(video_path))
    lexical_dir = rally_log_workspace(db_path)
    try:
        return lexical_video.relative_to(lexical_dir)
    except ValueError:
        pass

    # Handle symlinked ancestors (e.g. /tmp -> /private/tmp on macOS) without dereferencing a
    # symlinked `footage/` subdirectory inside the Rally Log's workspace.
    resolved_dir = rally_log_workspace(db_path.resolve()).resolve()
    for ancestor in lexical_video.parents:
        if ancestor.resolve() == resolved_dir:
            return lexical_video.relative_to(ancestor)

    resolved_video = video_path.resolve()
    try:
        return resolved_video.relative_to(resolved_dir)
    except ValueError:
        return resolved_video


def resolve_video_path(stored_path: Path, db_path: Path) -> Path:
    """Resolves a recorded `SourceVideo.path` against the Rally Log's workspace (ADR 0007)."""
    if stored_path.is_absolute():
        return stored_path
    return Path(os.path.abspath(rally_log_workspace(db_path.resolve()) / stored_path))


class RecordNotFound(KeyError):
    """No record with this id is in the Rally Log."""

    def __init__(self, kind: str, record_id: UUID) -> None:
        super().__init__(record_id)
        self.kind = kind
        self.record_id = record_id

    def __str__(self) -> str:
        return f"{self.kind} not found: {self.record_id}"


class MatchNotFound(RecordNotFound):
    """No Match with this id is in the Rally Log."""

    def __init__(self, match_id: MatchId) -> None:
        super().__init__("Match", match_id)
        self.match_id = match_id


@dataclass(frozen=True, slots=True)
class MatchSetup:
    """A Match's competition and roster links, without loading its Games or annotations."""

    id: MatchId
    date: datetime.date | None
    tournament: Tournament
    team_a_id: TeamId
    team_b_id: TeamId
    franchise_match: FranchiseMatch | None
    franchise_position: FranchisePosition | None


class RallyLog:
    """The Rally Log store. Open it with `RallyLog.open(path)`; the schema is created if missing."""

    def __init__(self, connection: duckdb.DuckDBPyConnection) -> None:
        self._db = connection
        self._transaction_depth = 0
        ensure_schema(self._db)

    @classmethod
    def open(cls, path: Path | str) -> Self:
        if str(path) != ":memory:":
            path = open_or_create_database_path(Path(path))
        with _CONNECT_LOCK:
            connection = duckdb.connect(str(path))
        try:
            return cls(connection)
        except BaseException:
            # A schema migration failed: release the file rather than leak the connection.
            with _CONNECT_LOCK:
                connection.close()
            raise

    @staticmethod
    def is_rally_log(path: Path | str) -> bool:
        """Whether the DuckDB file at `path` holds a Rally Log, checked without changing it
        (opening it would add the schema to any DuckDB file). Raises `duckdb.Error` if it can't
        be read as a DuckDB file."""
        target = existing_database_path(Path(path))
        with _CONNECT_LOCK, duckdb.connect(str(target), read_only=True) as db:
            found = db.execute(
                "SELECT 1 FROM duckdb_tables() WHERE table_name = 'matches'"
            ).fetchone()
        return found is not None

    def close(self) -> None:
        with _CONNECT_LOCK:
            self._db.close()

    def __enter__(self) -> Self:
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        self.close()

    @contextmanager
    def transaction(self) -> Generator[None]:
        """Runs the writes inside it as one transaction: all of them commit, or none do.

        Nested uses join the outermost transaction, so a method that needs a transaction (such
        as `save_match`) can also run inside a larger one.
        """
        if self._transaction_depth:
            self._transaction_depth += 1
            try:
                yield
            finally:
                self._transaction_depth -= 1
            return
        self._db.execute("BEGIN TRANSACTION")
        self._transaction_depth = 1
        try:
            yield
        except BaseException:
            self._db.execute("ROLLBACK")
            raise
        else:
            self._db.execute("COMMIT")
        finally:
            self._transaction_depth = 0

    # --- Roster ---------------------------------------------------------------------------

    def save_tournament(self, tournament: Tournament) -> None:
        self._upsert(
            "tournaments",
            ["id", "name", "tour", "rulebook"],
            [tournament.id, tournament.name, tournament.tour.value, tournament.rulebook],
        )

    def get_tournament(self, tournament_id: TournamentId) -> Tournament:
        return _tournament(
            self._one(
                "SELECT id, name, tour, rulebook FROM tournaments WHERE id = ?", tournament_id
            )
        )

    def list_tournaments(self) -> list[Tournament]:
        return [
            _tournament(row)
            for row in self._all(
                "SELECT id, name, tour, rulebook FROM tournaments ORDER BY name, tour, id"
            )
        ]

    def save_player(self, player: Player) -> None:
        self._upsert(
            "players",
            ["id", "name", "handedness", "gender"],
            [
                player.id,
                player.name,
                player.handedness.value,
                None if player.gender is None else player.gender.value,
            ],
        )

    def get_player(self, player_id: PlayerId) -> Player:
        return _player(
            self._one("SELECT id, name, handedness, gender FROM players WHERE id = ?", player_id)
        )

    def list_players(self) -> list[Player]:
        return [
            _player(row)
            for row in self._all(
                "SELECT id, name, handedness, gender FROM players ORDER BY name, id"
            )
        ]

    def save_team(self, team: Team) -> None:
        """Saves a Team. Saving a second Team with the same two Players fails."""
        low, high = team.player_ids
        self._db.execute(
            "INSERT INTO teams VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING", [team.id, low, high]
        )

    def get_team(self, team_id: TeamId) -> Team:
        return _team(self._one("SELECT * FROM teams WHERE id = ?", team_id))

    def find_team(self, player_a: PlayerId, player_b: PlayerId) -> Team | None:
        low, high = sorted((player_a, player_b))
        row = self._db.execute(
            "SELECT * FROM teams WHERE player_low_id = ? AND player_high_id = ?", [low, high]
        ).fetchone()
        return None if row is None else _team(row)

    def save_franchise(self, franchise: Franchise) -> None:
        self._upsert("franchises", ["id", "name"], [franchise.id, franchise.name])

    def get_franchise(self, franchise_id: FranchiseId) -> Franchise:
        id_, name = self._one("SELECT * FROM franchises WHERE id = ?", franchise_id)
        return Franchise(FranchiseId(id_), name)

    def list_franchises(self) -> list[Franchise]:
        return [
            Franchise(FranchiseId(id_), name)
            for id_, name in self._all("SELECT * FROM franchises ORDER BY name, id")
        ]

    def save_franchise_match(self, franchise_match: FranchiseMatch) -> None:
        fm = franchise_match
        self._upsert(
            "franchise_matches",
            ["id", "tournament_id", "franchise_a_id", "franchise_b_id"],
            [fm.id, fm.tournament_id, fm.franchise_a_id, fm.franchise_b_id],
        )

    def find_tournament(self, name: str, tour: Tour) -> Tournament | None:
        row = self._db.execute(
            "SELECT id, name, tour, rulebook FROM tournaments "
            "WHERE name = ? AND tour = ? ORDER BY id LIMIT 1",
            [name, tour.value],
        ).fetchone()
        return None if row is None else _tournament(row)

    def find_player(self, name: str) -> Player | None:
        row = self._db.execute(
            "SELECT id, name, handedness, gender FROM players WHERE name = ? ORDER BY id LIMIT 1",
            [name],
        ).fetchone()
        return None if row is None else _player(row)

    def find_franchise(self, name: str) -> Franchise | None:
        row = self._db.execute(
            "SELECT * FROM franchises WHERE name = ? ORDER BY id LIMIT 1", [name]
        ).fetchone()
        return None if row is None else Franchise(FranchiseId(row[0]), row[1])

    def find_franchise_matches(
        self, tournament_id: TournamentId, franchise_a: FranchiseId, franchise_b: FranchiseId
    ) -> list[FranchiseMatch]:
        """Every Franchise Match between the two Franchises at a Tournament, in either order."""
        rows = self._all(
            "SELECT * FROM franchise_matches WHERE tournament_id = ? AND ("
            "(franchise_a_id = ? AND franchise_b_id = ?)"
            " OR (franchise_a_id = ? AND franchise_b_id = ?)) ORDER BY id",
            tournament_id,
            franchise_a,
            franchise_b,
            franchise_b,
            franchise_a,
        )
        return [
            FranchiseMatch(
                FranchiseMatchId(id_), TournamentId(tournament), FranchiseId(a), FranchiseId(b)
            )
            for id_, tournament, a, b in rows
        ]

    def get_franchise_match(self, franchise_match_id: FranchiseMatchId) -> FranchiseMatch:
        id_, tournament, a, b = self._one(
            "SELECT * FROM franchise_matches WHERE id = ?", franchise_match_id
        )
        return FranchiseMatch(
            FranchiseMatchId(id_), TournamentId(tournament), FranchiseId(a), FranchiseId(b)
        )

    def list_franchise_matches(self) -> list[FranchiseMatch]:
        return [
            FranchiseMatch(
                FranchiseMatchId(id_), TournamentId(tournament), FranchiseId(a), FranchiseId(b)
            )
            for id_, tournament, a, b in self._all("SELECT * FROM franchise_matches ORDER BY id")
        ]

    # --- Matches --------------------------------------------------------------------------

    def save_match(self, match: Match) -> None:
        """Saves a Match and replaces everything recorded under it (Games, Rallies, Shots...).

        Keeps operator sessions and any recorded video omitted by the caller. A frame count
        belongs to the recorded video and is kept when that video is unchanged.
        """
        video = match.source_video
        with self.transaction():
            self._db.execute(
                """
                INSERT INTO matches (
                    id,
                    tournament_id,
                    team_a_id,
                    team_b_id,
                    franchise_match_id,
                    franchise_position,
                    date,
                    source_video_url,
                    source_video_id,
                    source_video_path,
                    source_video_frames,
                    source_video_sha256,
                    annotation_mode
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT (id) DO UPDATE SET
                    tournament_id = excluded.tournament_id,
                    team_a_id = excluded.team_a_id,
                    team_b_id = excluded.team_b_id,
                    franchise_match_id = excluded.franchise_match_id,
                    franchise_position = excluded.franchise_position,
                    date = excluded.date,
                    source_video_url = COALESCE(
                        excluded.source_video_url, matches.source_video_url
                    ),
                    source_video_id = COALESCE(
                        excluded.source_video_id, matches.source_video_id
                    ),
                    source_video_path = COALESCE(
                        excluded.source_video_path, matches.source_video_path
                    ),
                    source_video_frames = CASE
                        WHEN excluded.source_video_frames IS NOT NULL
                            THEN excluded.source_video_frames
                        WHEN excluded.source_video_path IS NULL OR (
                            excluded.source_video_url = matches.source_video_url
                            AND excluded.source_video_id = matches.source_video_id
                            AND excluded.source_video_path = matches.source_video_path
                        ) THEN matches.source_video_frames
                        ELSE NULL
                    END,
                    source_video_sha256 = CASE
                        WHEN excluded.source_video_sha256 IS NOT NULL
                            THEN excluded.source_video_sha256
                        WHEN excluded.source_video_path IS NULL OR (
                            excluded.source_video_url = matches.source_video_url
                            AND excluded.source_video_id = matches.source_video_id
                            AND excluded.source_video_path = matches.source_video_path
                        ) THEN matches.source_video_sha256
                        ELSE NULL
                    END,
                    annotation_mode = excluded.annotation_mode
                """,
                [
                    match.id,
                    match.tournament_id,
                    match.team_a_id,
                    match.team_b_id,
                    match.franchise_match_id,
                    match.franchise_position,
                    match.date,
                    None if video is None else video.url,
                    None if video is None else video.video_id,
                    None if video is None else str(video.path),
                    match.source_video_frames,
                    match.source_video_sha256,
                    match.annotation_mode,
                ],
            )
            for table in MATCH_CONTENT_TABLES:
                self._db.execute(f"DELETE FROM {table} WHERE match_id = ?", [match.id])
            self._insert_content(match)
            self._invalidate_review(match.id)

    def has_match(self, match_id: MatchId) -> bool:
        row = self._db.execute("SELECT 1 FROM matches WHERE id = ?", [match_id]).fetchone()
        return row is not None

    def set_match_date(self, match_id: MatchId, match_date: datetime.date) -> None:
        """Sets or changes the day a Match was played."""
        check_match_date(match_date, required=True)
        self._require_match(match_id)
        self._db.execute("UPDATE matches SET date = ? WHERE id = ?", [match_date, match_id])

    def gold_set_videos(self) -> frozenset[str]:
        """The sha256 of every converted video that a Gold Set Match uses. Ball labels are keyed
        by video, so a video in the Gold Set is never labelled, whichever Match opens it."""
        rows = self._db.execute(
            "SELECT DISTINCT source_video_sha256 FROM matches "
            "WHERE gold_set AND source_video_sha256 IS NOT NULL"
        ).fetchall()
        return frozenset(sha256 for (sha256,) in rows)

    def set_match_gold_set(self, match_id: MatchId, gold_set: bool) -> None:
        """Puts a Match in the Gold Set or takes it out. Review is unaffected."""
        self._require_match(match_id)
        self._db.execute("UPDATE matches SET gold_set = ? WHERE id = ?", [gold_set, match_id])

    def get_match_setup(self, match_id: MatchId) -> MatchSetup:
        """Returns a Match's date, Tournament, Teams, and optional Franchise Match."""
        row = self._db.execute(
            """
            SELECT m.date, m.team_a_id, m.team_b_id, m.franchise_position,
                t.id, t.name, t.tour, t.rulebook,
                fm.id, fm.tournament_id, fm.franchise_a_id, fm.franchise_b_id
            FROM matches m
            JOIN tournaments t ON t.id = m.tournament_id
            LEFT JOIN franchise_matches fm ON fm.id = m.franchise_match_id
            WHERE m.id = ?
            """,
            [match_id],
        ).fetchone()
        if row is None:
            raise MatchNotFound(match_id)
        (
            match_date,
            team_a_id,
            team_b_id,
            position,
            t_id,
            t_name,
            t_tour,
            t_rulebook,
            fm_id,
            fm_tournament_id,
            fm_a_id,
            fm_b_id,
        ) = row
        franchise_match = (
            None
            if fm_id is None
            else FranchiseMatch(
                FranchiseMatchId(fm_id),
                TournamentId(fm_tournament_id),
                FranchiseId(fm_a_id),
                FranchiseId(fm_b_id),
            )
        )
        return MatchSetup(
            id=match_id,
            date=match_date,
            tournament=_tournament((t_id, t_name, t_tour, t_rulebook)),
            team_a_id=TeamId(team_a_id),
            team_b_id=TeamId(team_b_id),
            franchise_match=franchise_match,
            franchise_position=None if position is None else FranchisePosition(position),
        )

    def update_match_setup(
        self,
        match_id: MatchId,
        *,
        date: datetime.date | None,
        tournament_id: TournamentId,
        team_a_id: TeamId,
        team_b_id: TeamId,
        franchise_match_id: FranchiseMatchId | None,
        franchise_position: FranchisePosition | None,
    ) -> None:
        """Updates a Match's set-up columns without touching its Games or other annotations."""
        check_match_date(date)
        with self.transaction():
            previous_teams = self._db.execute(
                "SELECT team_a_id, team_b_id FROM matches WHERE id = ?", [match_id]
            ).fetchone()
            if previous_teams is None:
                raise MatchNotFound(match_id)
            self._db.execute(
                """
                UPDATE matches
                SET date = ?, tournament_id = ?, team_a_id = ?, team_b_id = ?,
                    franchise_match_id = ?, franchise_position = ?
                WHERE id = ?
                """,
                [
                    date,
                    tournament_id,
                    team_a_id,
                    team_b_id,
                    franchise_match_id,
                    franchise_position,
                    match_id,
                ],
            )
            if previous_teams != (team_a_id, team_b_id):
                self._clear_changed_rule_check_flags(match_id)

    def count_matches_for_player(self, player_id: PlayerId) -> int:
        (count,) = self._one(
            """
            SELECT count(*)
            FROM matches m
            JOIN teams ta ON ta.id = m.team_a_id
            JOIN teams tb ON tb.id = m.team_b_id
            WHERE ? IN (ta.player_low_id, ta.player_high_id, tb.player_low_id, tb.player_high_id)
            """,
            player_id,
        )
        return int(count)

    def count_matches_for_tournament(self, tournament_id: TournamentId) -> int:
        (count,) = self._one("SELECT count(*) FROM matches WHERE tournament_id = ?", tournament_id)
        return int(count)

    def count_matches_for_franchise(self, franchise_id: FranchiseId) -> int:
        (count,) = self._one(
            """
            SELECT count(*)
            FROM matches m
            JOIN franchise_matches fm ON fm.id = m.franchise_match_id
            WHERE fm.franchise_a_id = ? OR fm.franchise_b_id = ?
            """,
            franchise_id,
            franchise_id,
        )
        return int(count)

    def count_matches_for_franchise_match(self, franchise_match_id: FranchiseMatchId) -> int:
        (count,) = self._one(
            "SELECT count(*) FROM matches WHERE franchise_match_id = ?", franchise_match_id
        )
        return int(count)

    def franchise_match_positions(
        self, franchise_match_id: FranchiseMatchId
    ) -> dict[FranchisePosition, MatchId]:
        """Which Match holds each taken Position of a Franchise Match."""
        return {
            FranchisePosition(position): MatchId(match_id)
            for match_id, position in self._all(
                "SELECT id, franchise_position FROM matches "
                "WHERE franchise_match_id = ? AND franchise_position IS NOT NULL",
                franchise_match_id,
            )
        }

    def franchise_match_frames(
        self, franchise_match_id: FranchiseMatchId
    ) -> tuple[PositionFrames, ...]:
        """Each taken Position of a Franchise Match in order, with the frames it covers."""
        rows = self._all(
            """
            SELECT m.id, m.franchise_position,
                m.source_video_url, m.source_video_id, m.source_video_path,
                g.start_frame, g.end_frame, r.start_frame, r.end_frame
            FROM matches m
            LEFT JOIN (
                SELECT match_id, min(start_frame) AS start_frame, max(end_frame) AS end_frame
                FROM games GROUP BY match_id
            ) g ON g.match_id = m.id
            LEFT JOIN (
                SELECT match_id, min(start_frame) AS start_frame,
                    max(COALESCE(end_frame, start_frame)) AS end_frame
                FROM rallies WHERE start_frame IS NOT NULL GROUP BY match_id
            ) r ON r.match_id = m.id
            WHERE m.franchise_match_id = ? AND m.franchise_position IS NOT NULL
            ORDER BY m.franchise_position
            """,
            franchise_match_id,
        )
        return tuple(
            PositionFrames(
                match_id=MatchId(match_id),
                position=FranchisePosition(position),
                source_video=_source_video(url, video_id, path),
                games_start=games_start,
                games_end=games_end,
                rallies_start=rallies_start,
                rallies_end=rallies_end,
            )
            for (
                match_id,
                position,
                url,
                video_id,
                path,
                games_start,
                games_end,
                rallies_start,
                rallies_end,
            ) in rows
        )

    def franchise_match_has_both(self, franchise_a: FranchiseId, franchise_b: FranchiseId) -> bool:
        row = self._db.execute(
            """
            SELECT 1 FROM franchise_matches
            WHERE (franchise_a_id = ? AND franchise_b_id = ?)
               OR (franchise_a_id = ? AND franchise_b_id = ?)
            LIMIT 1
            """,
            [franchise_a, franchise_b, franchise_b, franchise_a],
        ).fetchone()
        return row is not None

    def rewrite_match_player(
        self, match_id: MatchId, old_player_id: PlayerId, new_player_id: PlayerId
    ) -> TeamId:
        """Replaces `old_player_id` with `new_player_id` across every reference in one Match.

        Returns the old Team id so the caller can clean up orphans in the same transaction.
        """
        with self.transaction():
            roster = self.get_match_roster(match_id)
            if old_player_id not in roster.player_ids:
                raise ValueError(f"Player {old_player_id} is not in Match {match_id}")
            if new_player_id in roster.player_ids:
                raise ValueError("a Player can't appear twice in a Match")

            if any(p.id == old_player_id for p in roster.team_a_players):
                old_team_id = roster.team_a_id
                partner_id = next(p.id for p in roster.team_a_players if p.id != old_player_id)
                team_column = "team_a_id"
            else:
                old_team_id = roster.team_b_id
                partner_id = next(p.id for p in roster.team_b_players if p.id != old_player_id)
                team_column = "team_b_id"

            new_team = self.find_team(new_player_id, partner_id)
            if new_team is None:
                new_team = Team(TeamId(new_id()), (new_player_id, partner_id))
                self.save_team(new_team)

            for column in ("server_id", "returner_id", "challenger_id"):
                self._db.execute(
                    f"UPDATE rallies SET {column} = ? WHERE match_id = ? AND {column} = ?",
                    [new_player_id, match_id, old_player_id],
                )
            for column in (
                "serving_team_id",
                "winner_id",
                "scoreboard_winner_id",
                "manual_winner_id",
            ):
                self._db.execute(
                    f"UPDATE rallies SET {column} = ? WHERE match_id = ? AND {column} = ?",
                    [new_team.id, match_id, old_team_id],
                )
            for column in ("hitter_id", "error_player_id"):
                self._db.execute(
                    f"UPDATE shots SET {column} = ? WHERE match_id = ? AND {column} = ?",
                    [new_player_id, match_id, old_player_id],
                )
            self._db.execute(
                "UPDATE shot_positions SET player_id = ? WHERE match_id = ? AND player_id = ?",
                [new_player_id, match_id, old_player_id],
            )
            self._db.execute(
                "UPDATE game_adjustments SET player_id = ? WHERE match_id = ? AND player_id = ?",
                [new_player_id, match_id, old_player_id],
            )
            self._db.execute(
                "UPDATE game_adjustments SET team_id = ? WHERE match_id = ? AND team_id = ?",
                [new_team.id, match_id, old_team_id],
            )
            self._db.execute(
                "UPDATE player_anchors SET player_id = ? WHERE match_id = ? AND player_id = ?",
                [new_player_id, match_id, old_player_id],
            )
            self._db.execute(
                "UPDATE team_ends SET near_team_id = ? WHERE match_id = ? AND near_team_id = ?",
                [new_team.id, match_id, old_team_id],
            )
            self._db.execute(
                f"UPDATE matches SET {team_column} = ? WHERE id = ?",
                [new_team.id, match_id],
            )
            self._clear_changed_rule_check_flags(match_id)
            self._invalidate_review(match_id)
            return old_team_id

    def delete_match(self, match_id: MatchId) -> None:
        """Hard-deletes a Match, all of its annotation content and sessions, and any orphans."""
        with self.transaction():
            setup = self.get_match_setup(match_id)
            roster = self.get_match_roster(match_id)
            for table in MATCH_CONTENT_TABLES:
                self._db.execute(f"DELETE FROM {table} WHERE match_id = ?", [match_id])
            self._db.execute("DELETE FROM operator_sessions WHERE match_id = ?", [match_id])
            self._db.execute("DELETE FROM matches WHERE id = ?", [match_id])
            fm = setup.franchise_match
            self.delete_orphans(
                tournament_ids=[setup.tournament.id],
                team_ids=[roster.team_a_id, roster.team_b_id],
                player_ids=[p.id for p in roster.players],
                franchise_match_ids=[] if fm is None else [fm.id],
                franchise_ids=[] if fm is None else [fm.franchise_a_id, fm.franchise_b_id],
            )

    def clear_tournament_franchise_matches(
        self, tournament_id: TournamentId
    ) -> tuple[list[FranchiseMatchId], list[FranchiseId]]:
        """Clears Franchise Matches on a Tournament's Matches; returns orphan candidates."""
        rows = self._all(
            "SELECT id, franchise_a_id, franchise_b_id FROM franchise_matches "
            "WHERE tournament_id = ?",
            tournament_id,
        )
        fm_ids = [FranchiseMatchId(fm_id) for fm_id, _, _ in rows]
        franchise_ids = [FranchiseId(fid) for _, fa, fb in rows for fid in (fa, fb)]
        self._db.execute(
            "UPDATE matches SET franchise_match_id = NULL, franchise_position = NULL "
            "WHERE tournament_id = ?",
            [tournament_id],
        )
        return fm_ids, franchise_ids

    def move_tournament_records(self, source_id: TournamentId, target_id: TournamentId) -> None:
        """Moves every Match and Franchise Match from `source_id` onto `target_id`."""
        self._db.execute(
            "UPDATE matches SET tournament_id = ? WHERE tournament_id = ?",
            [target_id, source_id],
        )
        self._db.execute(
            "UPDATE franchise_matches SET tournament_id = ? WHERE tournament_id = ?",
            [target_id, source_id],
        )

    def move_franchise_records(self, source_id: FranchiseId, target_id: FranchiseId) -> None:
        """Moves every Franchise Match reference from `source_id` onto `target_id`."""
        self._db.execute(
            "UPDATE franchise_matches SET franchise_a_id = ? WHERE franchise_a_id = ?",
            [target_id, source_id],
        )
        self._db.execute(
            "UPDATE franchise_matches SET franchise_b_id = ? WHERE franchise_b_id = ?",
            [target_id, source_id],
        )

    def delete_orphans(
        self,
        *,
        tournament_ids: Iterable[TournamentId] = (),
        player_ids: Iterable[PlayerId] = (),
        team_ids: Iterable[TeamId] = (),
        franchise_ids: Iterable[FranchiseId] = (),
        franchise_match_ids: Iterable[FranchiseMatchId] = (),
    ) -> None:
        """Deletes any candidate roster records no longer used by any Match, in dependency order."""
        fm_list = list(dict.fromkeys(franchise_match_ids))
        if fm_list:
            self._db.execute(
                """
                DELETE FROM franchise_matches fm
                WHERE fm.id IN (SELECT unnest(?::UUID[]))
                  AND NOT EXISTS (SELECT 1 FROM matches m WHERE m.franchise_match_id = fm.id)
                """,
                [fm_list],
            )
        f_list = list(dict.fromkeys(franchise_ids))
        if f_list:
            self._db.execute(
                """
                DELETE FROM franchises f
                WHERE f.id IN (SELECT unnest(?::UUID[]))
                  AND NOT EXISTS (
                      SELECT 1 FROM franchise_matches fm
                      WHERE fm.franchise_a_id = f.id OR fm.franchise_b_id = f.id
                  )
                """,
                [f_list],
            )
        t_list = list(dict.fromkeys(tournament_ids))
        if t_list:
            self._db.execute(
                """
                DELETE FROM tournaments t
                WHERE t.id IN (SELECT unnest(?::UUID[]))
                  AND NOT EXISTS (SELECT 1 FROM matches m WHERE m.tournament_id = t.id)
                  AND NOT EXISTS (SELECT 1 FROM franchise_matches fm WHERE fm.tournament_id = t.id)
                """,
                [t_list],
            )
        tm_list = list(dict.fromkeys(team_ids))
        if tm_list:
            self._db.execute(
                """
                DELETE FROM teams tm
                WHERE tm.id IN (SELECT unnest(?::UUID[]))
                  AND NOT EXISTS (
                      SELECT 1 FROM matches m WHERE m.team_a_id = tm.id OR m.team_b_id = tm.id
                  )
                  AND NOT EXISTS (
                      SELECT 1 FROM rallies r
                      WHERE r.serving_team_id = tm.id
                         OR r.winner_id = tm.id
                         OR r.scoreboard_winner_id = tm.id
                         OR r.manual_winner_id = tm.id
                  )
                  AND NOT EXISTS (SELECT 1 FROM team_ends te WHERE te.near_team_id = tm.id)
                  AND NOT EXISTS (SELECT 1 FROM game_adjustments ga WHERE ga.team_id = tm.id)
                """,
                [tm_list],
            )
        p_list = list(dict.fromkeys(player_ids))
        if p_list:
            self._db.execute(
                """
                DELETE FROM players p
                WHERE p.id IN (SELECT unnest(?::UUID[]))
                  AND NOT EXISTS (
                      SELECT 1 FROM teams tm
                      WHERE tm.player_low_id = p.id OR tm.player_high_id = p.id
                  )
                  AND NOT EXISTS (
                      SELECT 1 FROM rallies r
                      WHERE r.server_id = p.id OR r.returner_id = p.id OR r.challenger_id = p.id
                  )
                  AND NOT EXISTS (
                      SELECT 1 FROM shots s
                      WHERE s.hitter_id = p.id OR s.error_player_id = p.id
                  )
                  AND NOT EXISTS (SELECT 1 FROM shot_positions sp WHERE sp.player_id = p.id)
                  AND NOT EXISTS (SELECT 1 FROM player_anchors pa WHERE pa.player_id = p.id)
                  AND NOT EXISTS (SELECT 1 FROM game_adjustments ga WHERE ga.player_id = p.id)
                """,
                [p_list],
            )

    def set_match_source_video(
        self,
        match_id: MatchId,
        source_video: SourceVideo,
        *,
        frames: int | None = None,
        sha256: str | None = None,
    ) -> None:
        """Records the downloaded broadcast video against an existing Match."""
        check_video_frames(frames)
        check_video_sha256(sha256)
        self._require_match(match_id)
        self._db.execute(
            """
            UPDATE matches SET source_video_url = ?, source_video_id = ?,
                source_video_path = ?, source_video_frames = ?, source_video_sha256 = ?
            WHERE id = ?
            """,
            [
                source_video.url,
                source_video.video_id,
                str(source_video.path),
                frames,
                sha256,
                match_id,
            ],
        )

    def set_match_video_frames(
        self,
        match_id: MatchId,
        frames: int | None,
        *,
        expected_source: SourceVideo | None = None,
    ) -> None:
        """Sets the converted frame count, or clears it with None.

        A count requires a recorded source video. When `expected_source` is supplied, a
        changed or missing source leaves the row untouched so an old probe cannot overwrite it.
        """
        check_video_frames(frames)
        self._set_source_video_fact(
            match_id, "source_video_frames", frames, expected_source=expected_source
        )

    def set_match_video_sha256(
        self,
        match_id: MatchId,
        sha256: str | None,
        *,
        expected_source: SourceVideo | None = None,
    ) -> None:
        """Sets the converted video's sha256, or clears it with None.

        Guarded like `set_match_video_frames`, so a hash of an old video cannot overwrite it.
        """
        check_video_sha256(sha256)
        self._set_source_video_fact(
            match_id, "source_video_sha256", sha256, expected_source=expected_source
        )

    def _set_source_video_fact(
        self,
        match_id: MatchId,
        column: Literal["source_video_frames", "source_video_sha256"],
        value: object,
        *,
        expected_source: SourceVideo | None,
    ) -> None:
        self._require_match(match_id)
        if expected_source is not None:
            self._db.execute(
                f"""
                UPDATE matches SET {column} = ?
                WHERE id = ? AND source_video_url = ? AND source_video_id = ?
                      AND source_video_path = ?
                """,
                [
                    value,
                    match_id,
                    expected_source.url,
                    expected_source.video_id,
                    str(expected_source.path),
                ],
            )
            return
        updated = self._db.execute(
            f"""
            UPDATE matches SET {column} = ?
            WHERE id = ? AND (? IS NULL OR source_video_path IS NOT NULL)
            RETURNING id
            """,
            [value, match_id, value],
        ).fetchone()
        if updated is None:
            raise ValueError("Converted video facts require a recorded source video")

    def upsert_operator_session(
        self, match_id: MatchId, session: OperatorSession
    ) -> OperatorTimeSummary:
        """Records a cumulative snapshot, safe to replay or receive out of order."""
        self._require_match(match_id)
        updated = self._db.execute(
            """
            INSERT INTO operator_sessions (
                match_id, session_id, workspace, started_at, ended_at, active_seconds
            ) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT (match_id, session_id) DO UPDATE SET
                started_at = LEAST(operator_sessions.started_at, excluded.started_at),
                ended_at = GREATEST(operator_sessions.ended_at, excluded.ended_at),
                active_seconds = GREATEST(operator_sessions.active_seconds, excluded.active_seconds)
            WHERE operator_sessions.workspace = excluded.workspace
            RETURNING session_id
            """,
            [
                match_id,
                session.session_id,
                session.workspace,
                session.started_at,
                session.ended_at,
                session.active_seconds,
            ],
        ).fetchone()
        if updated is None:
            raise ValueError("An operator session cannot change workspace")
        return self.get_operator_time(match_id)

    def get_operator_time(self, match_id: MatchId) -> OperatorTimeSummary:
        return OperatorTimeSummary(
            *self._one(
                f"SELECT {_OPERATOR_TOTALS} FROM operator_sessions WHERE match_id = ?",
                match_id,
            )
        )

    def get_operator_sessions(self, match_id: MatchId) -> tuple[OperatorSession, ...]:
        # Read UTC wall times explicitly so DuckDB's Python client doesn't require pytz.
        rows = self._all(
            """
            SELECT session_id, workspace, started_at AT TIME ZONE 'UTC',
                ended_at AT TIME ZONE 'UTC', active_seconds
            FROM operator_sessions WHERE match_id = ?
            ORDER BY started_at, session_id
            """,
            match_id,
        )
        return tuple(
            OperatorSession(
                session_id,
                OperatorWorkspace(workspace),
                start.replace(tzinfo=UTC),
                end.replace(tzinfo=UTC),
                seconds,
            )
            for session_id, workspace, start, end, seconds in rows
        )

    def list_matches(self, tournament: str | None = None) -> list[MatchSummary]:
        """Every Match's roster by name, without loading its Games; optionally for one Tournament
        name. Each Team's Players are in name order."""
        return self._match_summaries("? IS NULL OR t.name = ?", tournament, tournament)

    def get_match_summary(self, match_id: MatchId) -> MatchSummary:
        """One Match's roster by name, without loading its Games. Raises KeyError if missing."""
        summaries = self._match_summaries("m.id = ?", match_id)
        if not summaries:
            raise KeyError(f"no Match for {match_id}")
        return summaries[0]

    def _match_summaries(self, where: str, *params: Any) -> list[MatchSummary]:
        rows = self._all(
            f"""
            SELECT m.id, m.date, t.id, t.name, m.source_video_frames, m.source_video_sha256,
                m.annotation_mode,
                COALESCE(ot.calibrate_seconds, 0), COALESCE(ot.annotate_seconds, 0),
                COALESCE(ot.review_seconds, 0),
                pa1.name, pa2.name, pb1.name, pb2.name,
                pa1.gender, pa2.gender, pb1.gender, pb2.gender,
                fa.name, fb.name,
                m.source_video_url, m.source_video_id, m.source_video_path, m.franchise_match_id,
                m.franchise_position,
                COALESCE(rc.done, 0), COALESCE(rc.total, 0), COALESCE(rc.in_progress, 0),
                m.reviewed, m.gold_set, ot.last_worked_at
            FROM matches m
            JOIN tournaments t ON t.id = m.tournament_id
            LEFT JOIN (
                SELECT match_id, {_OPERATOR_TOTALS},
                    max(ended_at) AT TIME ZONE 'UTC' AS last_worked_at
                FROM operator_sessions GROUP BY match_id
            ) ot ON ot.match_id = m.id
            JOIN teams ta ON ta.id = m.team_a_id
            JOIN players pa1 ON pa1.id = ta.player_low_id
            JOIN players pa2 ON pa2.id = ta.player_high_id
            JOIN teams tb ON tb.id = m.team_b_id
            JOIN players pb1 ON pb1.id = tb.player_low_id
            JOIN players pb2 ON pb2.id = tb.player_high_id
            LEFT JOIN franchise_matches fm ON fm.id = m.franchise_match_id
            LEFT JOIN franchises fa ON fa.id = fm.franchise_a_id
            LEFT JOIN franchises fb ON fb.id = fm.franchise_b_id
            LEFT JOIN (
                SELECT match_id,
                    count(*) FILTER (WHERE status = 'done') AS done,
                    count(*) FILTER (WHERE status = 'in_progress') AS in_progress,
                    count(*) AS total
                FROM rallies
                GROUP BY match_id
            ) rc ON rc.match_id = m.id
            WHERE {where}
            ORDER BY {_MATCH_ORDER}
            """,
            *params,
        )
        ids = [MatchId(row[0]) for row in rows]
        segments = self._load_play_segments_of(ids)
        calibrations = self._load_calibrations_of(ids)
        return [
            MatchSummary(
                id=MatchId(id_),
                date=match_date,
                tournament_id=TournamentId(tournament_id),
                tournament=tournament_name,
                annotation_mode=AnnotationMode(mode),
                source_video_frames=frames,
                source_video_sha256=sha256,
                operator_time=OperatorTimeSummary(calibrate, annotate, review),
                team_a=_pair(a1, a2),
                team_b=_pair(b1, b2),
                franchise_a=fa,
                franchise_b=fb,
                source_video=_source_video(video_url, video_id, video_path),
                franchise_match_id=None if fm_id is None else FranchiseMatchId(fm_id),
                franchise_position=None if position is None else FranchisePosition(position),
                discipline=match_discipline(
                    (_gender(pa1_g), _gender(pa2_g)),
                    (_gender(pb1_g), _gender(pb2_g)),
                ),
                done_rallies=done,
                total_rallies=total,
                in_progress_rallies=in_progress,
                play_segments=segments.get(MatchId(id_), ()),
                calibrations=calibrations.get(MatchId(id_), ()),
                reviewed=reviewed,
                gold_set=gold_set,
                last_worked_at=None if last_worked is None else last_worked.replace(tzinfo=UTC),
            )
            for (
                id_,
                match_date,
                tournament_id,
                tournament_name,
                frames,
                sha256,
                mode,
                calibrate,
                annotate,
                review,
                a1,
                a2,
                b1,
                b2,
                pa1_g,
                pa2_g,
                pb1_g,
                pb2_g,
                fa,
                fb,
                video_url,
                video_id,
                video_path,
                fm_id,
                position,
                done,
                total,
                in_progress,
                reviewed,
                gold_set,
                last_worked,
            ) in rows
        ]

    def load_match(self, match_id: MatchId) -> Match:
        (
            tournament,
            team_a,
            team_b,
            franchise_match,
            position,
            match_date,
            video_url,
            video_id,
            video_path,
            video_frames,
            video_sha256,
            mode,
        ) = self._one(
            "SELECT tournament_id, team_a_id, team_b_id, franchise_match_id, franchise_position, "
            "date, "
            "source_video_url, source_video_id, source_video_path, "
            "source_video_frames, source_video_sha256, annotation_mode "
            "FROM matches WHERE id = ?",
            match_id,
        )
        source_video = _source_video(video_url, video_id, video_path)
        return Match(
            id=match_id,
            tournament_id=TournamentId(tournament),
            team_a_id=TeamId(team_a),
            team_b_id=TeamId(team_b),
            franchise_match_id=None
            if franchise_match is None
            else FranchiseMatchId(franchise_match),
            franchise_position=None if position is None else FranchisePosition(position),
            date=match_date,
            source_video=source_video,
            source_video_frames=video_frames,
            source_video_sha256=video_sha256,
            annotation_mode=AnnotationMode(mode),
            games=self._load_games(match_id),
            play_segments=self._load_play_segments(match_id),
            calibrations=self._load_calibrations(match_id),
            player_anchors=self._load_player_anchors(match_id),
            team_ends=self._load_team_ends(match_id),
        )

    def load_match_metadata(self, match_ids: Sequence[MatchId]) -> dict[MatchId, MatchMetadata]:
        """Read competition metadata without loading Games, Rallies, or Shots."""
        if not match_ids:
            return {}
        rows = self._all(
            "SELECT id, tournament_id, franchise_match_id, franchise_position, date FROM matches "
            "WHERE id IN (SELECT unnest(?::UUID[]))",
            list(match_ids),
        )
        return {
            MatchId(id_): MatchMetadata(
                id=MatchId(id_),
                tournament_id=TournamentId(tournament_id),
                franchise_match_id=(
                    None if franchise_match_id is None else FranchiseMatchId(franchise_match_id)
                ),
                franchise_position=None if position is None else FranchisePosition(position),
                date=date,
            )
            for id_, tournament_id, franchise_match_id, position, date in rows
        }

    def load_match_games(self, match_ids: Sequence[MatchId]) -> dict[MatchId, MatchGames]:
        """Read the Games and metadata for the selected Match IDs in one batch."""
        return self.load_match_games_from_metadata(self.load_match_metadata(match_ids).values())

    def load_match_games_from_metadata(
        self, metadata: Collection[MatchMetadata]
    ) -> dict[MatchId, MatchGames]:
        """Load Games for Matches whose metadata was already read in this transaction."""
        if not metadata:
            return {}
        games = self._load_games_by_match(
            "match_id IN (SELECT unnest(?::UUID[]))", [match.id for match in metadata]
        )
        return {
            match.id: MatchGames(
                id=match.id,
                tournament_id=match.tournament_id,
                franchise_match_id=match.franchise_match_id,
                franchise_position=match.franchise_position,
                date=match.date,
                games=games.get(match.id, ()),
            )
            for match in metadata
        }

    def get_match_roster(self, match_id: MatchId) -> MatchRoster:
        """The two Teams and four Players of a Match, each Team's Players in name order."""
        rosters = self._match_rosters("m.id = ?", match_id)
        if not rosters:
            raise MatchNotFound(match_id)
        return rosters[0]

    def list_match_rosters(
        self, *, player_id: PlayerId | None = None, team_id: TeamId | None = None
    ) -> list[MatchRoster]:
        """Match rosters in Match date order, optionally limited to a Player or a Team."""
        return self._match_rosters(
            "(? IS NULL OR ? IN (ta.player_low_id, ta.player_high_id, "
            "tb.player_low_id, tb.player_high_id)) AND (? IS NULL OR ? IN (ta.id, tb.id))",
            player_id,
            player_id,
            team_id,
            team_id,
        )

    def _match_rosters(self, where: str, *params: Any) -> list[MatchRoster]:
        rows = self._all(
            f"""
            SELECT m.id, m.team_a_id, m.team_b_id,
                pa1.id, pa1.name, pa1.handedness, pa1.gender,
                pa2.id, pa2.name, pa2.handedness, pa2.gender,
                pb1.id, pb1.name, pb1.handedness, pb1.gender,
                pb2.id, pb2.name, pb2.handedness, pb2.gender
            FROM matches m
            JOIN tournaments t ON t.id = m.tournament_id
            JOIN teams ta ON ta.id = m.team_a_id
            JOIN players pa1 ON pa1.id = ta.player_low_id
            JOIN players pa2 ON pa2.id = ta.player_high_id
            JOIN teams tb ON tb.id = m.team_b_id
            JOIN players pb1 ON pb1.id = tb.player_low_id
            JOIN players pb2 ON pb2.id = tb.player_high_id
            WHERE {where}
            ORDER BY {_MATCH_ORDER}
            """,
            *params,
        )
        return [_match_roster(row) for row in rows]

    # --- Play Segments, Calibrations, Player Anchors, and Team Ends -----------------------

    def get_play_segments(self, match_id: MatchId) -> tuple[PlaySegment, ...]:
        """A Match's Play Segments in frame order, without loading its Games."""
        self._require_match(match_id)
        return self._load_play_segments(match_id)

    def replace_play_segments(self, match_id: MatchId, segments: Sequence[PlaySegment]) -> None:
        """Replaces all of a Match's Play Segments. Raises ValueError if any two overlap."""
        check_play_segments(segments)
        with self.transaction():
            self._require_match(match_id)
            self._db.execute("DELETE FROM play_segments WHERE match_id = ?", [match_id])
            self._insert_play_segments(match_id, segments)

    def get_games(self, match_id: MatchId) -> tuple[Game, ...]:
        """A Match's Games with their Rallies, Shots and Observation Gaps, in number order."""
        self._require_match(match_id)
        return self._load_games(match_id)

    def get_game_progress(self, match_id: MatchId) -> tuple[GameProgress, ...]:
        """A Match's Games and Rally progress in number order, without loading Shots."""
        self._require_match(match_id)
        rows = self._all(
            """
            SELECT g.number, r.number, r.status, r.start_frame
            FROM games g
            LEFT JOIN rallies r ON r.match_id = g.match_id AND r.game_number = g.number
            WHERE g.match_id = ?
            ORDER BY g.number, r.number
            """,
            match_id,
        )
        games: dict[int, list[RallyProgress]] = {}
        for game, rally, status, start_frame in rows:
            rallies = games.setdefault(game, [])
            if rally is not None:
                rallies.append(RallyProgress(rally, RallyStatus(status), start_frame))
        return tuple(GameProgress(number, tuple(rallies)) for number, rallies in games.items())

    def mark_match_reviewed(self, match_id: MatchId, games: Sequence[Game]) -> bool:
        """Confirms an Assisted Match's Done Rallies. Returns false if the snapshot is stale."""
        with self.transaction():
            self._require_match(match_id)
            mode, has_calibration = self._one(
                """
                SELECT annotation_mode,
                    EXISTS (SELECT 1 FROM calibrations c WHERE c.match_id = m.id)
                FROM matches m WHERE m.id = ?
                """,
                match_id,
            )
            if mode != AnnotationMode.ASSISTED:
                raise ValueError("Only Assisted Matches have a Review step")
            if not has_calibration:
                raise ValueError("Add a Calibration before completing Review")
            current = self._load_games(match_id)
            if current != tuple(games):
                return False
            rallies = [rally for game in current for rally in game.rallies]
            if not rallies or any(rally.status is not RallyStatus.DONE for rally in rallies):
                raise ValueError("Mark every Rally Done before completing Review")
            self._db.execute("UPDATE matches SET reviewed = TRUE WHERE id = ?", [match_id])
            return True

    def _invalidate_review(self, match_id: MatchId) -> None:
        """Clear Review when recorded Match content is replaced or its Players change.

        Always write the Match row in the same transaction so a concurrent Review of the old
        content cannot commit after this edit.
        """
        self._db.execute("UPDATE matches SET reviewed = FALSE WHERE id = ?", [match_id])

    def replace_games(self, match_id: MatchId, games: Sequence[Game]) -> None:
        """Replaces all of a Match's Games, Adjustments, Rallies, Lets, Shots, positions and
        Observation Gaps, leaving its Play Segments, Calibrations, Player anchors and Team ends
        as they are.

        Changes clear Review. Replaying an unchanged, reviewed snapshot preserves its Review.
        Raises ValueError if the Games don't fit the Match (see `check_games`).
        """
        with self.transaction():
            check_games(games, self.get_match_roster(match_id))
            (reviewed,) = self._one("SELECT reviewed FROM matches WHERE id = ?", match_id)
            if reviewed and self._load_games(match_id) == tuple(games):
                return
            for table in GAME_TABLES:
                self._db.execute(f"DELETE FROM {table} WHERE match_id = ?", [match_id])
            self._insert_games(match_id, games)
            self._clear_changed_rule_check_flags(match_id, games)
            self._invalidate_review(match_id)

    def get_rule_check_flags(self, match_id: MatchId) -> list[RuleCheckFlag]:
        self._require_match(match_id)
        return [
            RuleCheckFlag(key, note, json.loads(evidence))
            for key, note, evidence in self._db.execute(
                "SELECT issue_key, note, evidence FROM rule_check_flags WHERE match_id = ?",
                [match_id],
            ).fetchall()
        ]

    def set_rule_check_flag(self, match_id: MatchId, flag: RuleCheckFlag) -> bool:
        with self.transaction():
            self._require_match(match_id)
            games = self._load_games(match_id)
            records = sum(
                1
                + len(game.adjustments)
                + sum(1 + len(rally.entries) + len(rally.lets) for rally in game.rallies)
                for game in games
            )
            budget_records = max(16, records)
            if len(flag.evidence) > budget_records * 8:
                raise ValueError("This rule check has too many evidence paths for this Match")
            if not evidence_matches(flag.evidence, self._rule_check_evidence(match_id, games)):
                return False
            flag_count, existing_count = self._one(
                "SELECT count(*), count(*) FILTER (WHERE issue_key = ?) "
                "FROM rule_check_flags WHERE match_id = ?",
                flag.key,
                match_id,
            )
            if not existing_count and flag_count >= budget_records * 32:
                raise ValueError("This Match has too many rule check flags")
            self._db.execute(
                """
                INSERT INTO rule_check_flags (match_id, issue_key, note, evidence)
                VALUES (?, ?, ?, ?)
                ON CONFLICT (match_id, issue_key) DO UPDATE SET
                    note = excluded.note, evidence = excluded.evidence
                """,
                [match_id, flag.key, flag.note, json.dumps(flag.evidence)],
            )
            return True

    def delete_rule_check_flag(self, match_id: MatchId, key: str) -> None:
        self._require_match(match_id)
        self._db.execute(
            "DELETE FROM rule_check_flags WHERE match_id = ? AND issue_key = ?", [match_id, key]
        )

    def _rule_check_evidence(
        self, match_id: MatchId, games: Sequence[Game] | None = None
    ) -> JsonValue:
        team_a, team_b = self._one(
            "SELECT team_a_id, team_b_id FROM matches WHERE id = ?", match_id
        )
        return match_evidence(
            self._load_games(match_id) if games is None else games, team_a, team_b
        )

    def _clear_changed_rule_check_flags(
        self, match_id: MatchId, games: Sequence[Game] | None = None
    ) -> None:
        flags = self.get_rule_check_flags(match_id)
        if not flags:
            return
        snapshot = self._rule_check_evidence(match_id, games)
        keys = [flag.key for flag in flags if not evidence_matches(flag.evidence, snapshot)]
        if keys:
            self._db.execute(
                "DELETE FROM rule_check_flags "
                "WHERE match_id = ? AND issue_key IN (SELECT unnest(?))",
                [match_id, keys],
            )

    def get_calibrations(self, match_id: MatchId) -> tuple[Calibration, ...]:
        """A Match's Calibrations, by Camera View then effective-from frame."""
        self._require_match(match_id)
        return self._load_calibrations(match_id)

    def replace_calibrations(
        self, match_id: MatchId, camera_view: CameraView, calibrations: Sequence[Calibration]
    ) -> None:
        """Replaces all of a Match's Calibrations of one Camera View, leaving the other view's."""
        for calibration in calibrations:
            if calibration.camera_view is not camera_view:
                raise ValueError(
                    f"a {calibration.camera_view} Calibration can't be saved as {camera_view}"
                )
        check_calibrations(calibrations)
        with self.transaction():
            self._require_match(match_id)
            for table in ("calibration_landmarks", "calibrations"):
                self._db.execute(
                    f"DELETE FROM {table} WHERE match_id = ? AND camera_view = ?",
                    [match_id, camera_view.value],
                )
            self._insert_calibrations(match_id, calibrations)

    def get_player_anchors(self, match_id: MatchId) -> tuple[PlayerAnchor, ...]:
        """A Match's operator-placed anchors, ordered by frame, player_id (ignore anchors last),
        then image point."""
        self._require_match(match_id)
        return self._load_player_anchors(match_id)

    def replace_player_anchors(self, match_id: MatchId, anchors: Sequence[PlayerAnchor]) -> None:
        """Replaces all of a Match's Player anchors. Validates Players belong to the Match."""
        check_player_anchors(anchors)
        with self.transaction():
            roster = self.get_match_roster(match_id)
            valid_players = roster.player_ids
            for anchor in anchors:
                if anchor.player_id is not None and anchor.player_id not in valid_players:
                    raise RosterMismatchError(
                        f"Player {anchor.player_id} is not in Match {match_id}"
                    )
            self._db.execute("DELETE FROM player_anchors WHERE match_id = ?", [match_id])
            self._insert_player_anchors(match_id, anchors)

    def get_team_ends(self, match_id: MatchId) -> tuple[TeamEnd, ...]:
        """A Match's TeamEnd records, ordered by effective_from_frame."""
        self._require_match(match_id)
        return self._load_team_ends(match_id)

    def replace_team_ends(self, match_id: MatchId, team_ends: Sequence[TeamEnd]) -> None:
        """Replaces all of a Match's TeamEnd records. Validates Teams belong to the Match."""
        check_team_ends(team_ends)
        with self.transaction():
            roster = self.get_match_roster(match_id)
            valid_teams = (roster.team_a_id, roster.team_b_id)
            for team_end in team_ends:
                if team_end.near_team_id not in valid_teams:
                    raise RosterMismatchError(
                        f"Team {team_end.near_team_id} is not in Match {match_id}"
                    )
            self._db.execute("DELETE FROM team_ends WHERE match_id = ?", [match_id])
            self._insert_team_ends(match_id, team_ends)

    def _require_match(self, match_id: MatchId) -> None:
        if not self.has_match(match_id):
            raise MatchNotFound(match_id)

    def _load_play_segments(self, match_id: MatchId) -> tuple[PlaySegment, ...]:
        return self._load_play_segments_of([match_id]).get(match_id, ())

    def _load_play_segments_of(
        self, match_ids: Sequence[MatchId]
    ) -> dict[MatchId, tuple[PlaySegment, ...]]:
        """Each listed Match's Play Segments in frame order; Matches with none are left out."""
        if not match_ids:
            return {}
        out: dict[MatchId, list[PlaySegment]] = defaultdict(list)
        for match_id, start, end, view in self._all(
            "SELECT match_id, start_frame, end_frame, camera_view FROM play_segments "
            "WHERE match_id IN (SELECT unnest(?::UUID[])) ORDER BY match_id, start_frame",
            list(match_ids),
        ):
            out[MatchId(match_id)].append(PlaySegment(start, end, CameraView(view)))
        return {match_id: tuple(segments) for match_id, segments in out.items()}

    def _insert_play_segments(self, match_id: MatchId, segments: Sequence[PlaySegment]) -> None:
        self._many(
            "play_segments",
            [[match_id, s.start_frame, s.end_frame, s.camera_view.value] for s in segments],
        )

    def _load_calibrations(self, match_id: MatchId) -> tuple[Calibration, ...]:
        return self._load_calibrations_of([match_id]).get(match_id, ())

    def _load_calibrations_of(
        self, match_ids: Sequence[MatchId]
    ) -> dict[MatchId, tuple[Calibration, ...]]:
        """Each listed Match's Calibrations, by Camera View then effective-from frame; Matches
        with none are left out."""
        if not match_ids:
            return {}
        ids = list(match_ids)
        key = tuple[MatchId, str, int]
        points: dict[key, dict[Landmark, PlacedLandmark]] = defaultdict(dict)
        not_visible: dict[key, set[Landmark]] = defaultdict(set)
        for match_id, view, effective, landmark, status, x, y, frame in self._all(
            "SELECT match_id, camera_view, effective_from_frame, landmark, "
            "status, image_x, image_y, frame "
            "FROM calibration_landmarks WHERE match_id IN (SELECT unnest(?::UUID[]))",
            ids,
        ):
            lm = Landmark(landmark)
            k = (MatchId(match_id), view, effective)
            if status == "not_visible":
                not_visible[k].add(lm)
            else:
                points[k][lm] = PlacedLandmark(x, y, frame)
        out: dict[MatchId, list[Calibration]] = defaultdict(list)
        for match_id, view, effective, reference in self._all(
            "SELECT match_id, camera_view, effective_from_frame, reference_frame "
            "FROM calibrations WHERE match_id IN (SELECT unnest(?::UUID[])) "
            "ORDER BY match_id, camera_view, effective_from_frame",
            ids,
        ):
            k = (MatchId(match_id), view, effective)
            out[MatchId(match_id)].append(
                Calibration(
                    CameraView(view),
                    effective,
                    reference,
                    points[k],
                    frozenset(not_visible[k]),
                )
            )
        return {match_id: tuple(calibrations) for match_id, calibrations in out.items()}

    def _insert_calibrations(self, match_id: MatchId, calibrations: Sequence[Calibration]) -> None:
        rows, landmark_rows = [], []
        for c in calibrations:
            key = [match_id, c.camera_view.value, c.effective_from_frame]
            rows.append([*key, c.reference_frame])
            landmark_rows.extend(
                [*key, lm.value, "placed", p.x, p.y, p.frame] for lm, p in c.landmarks.items()
            )
            landmark_rows.extend(
                [*key, lm.value, "not_visible", None, None, None]
                for lm in sorted(c.not_visible, key=lambda item: item.value)
            )
        self._many("calibrations", rows)
        self._many("calibration_landmarks", landmark_rows)

    def _load_player_anchors(self, match_id: MatchId) -> tuple[PlayerAnchor, ...]:
        return tuple(
            PlayerAnchor(
                frame=frame,
                player_id=None if player_id is None else PlayerId(player_id),
                kind=AnchorKind(kind),
                image_x=image_x,
                image_y=image_y,
            )
            for frame, player_id, kind, image_x, image_y in self._all(
                "SELECT frame, player_id, kind, image_x, image_y "
                "FROM player_anchors WHERE match_id = ? "
                "ORDER BY frame, player_id, image_x, image_y",
                match_id,
            )
        )

    def _insert_player_anchors(self, match_id: MatchId, anchors: Sequence[PlayerAnchor]) -> None:
        self._many(
            "player_anchors",
            [[match_id, a.frame, a.player_id, a.kind.value, a.image_x, a.image_y] for a in anchors],
        )

    def _load_team_ends(self, match_id: MatchId) -> tuple[TeamEnd, ...]:
        return tuple(
            TeamEnd(effective_from_frame=effective, near_team_id=TeamId(team_id))
            for effective, team_id in self._all(
                "SELECT effective_from_frame, near_team_id "
                "FROM team_ends WHERE match_id = ? ORDER BY effective_from_frame",
                match_id,
            )
        )

    def _insert_team_ends(self, match_id: MatchId, team_ends: Sequence[TeamEnd]) -> None:
        self._many(
            "team_ends",
            [[match_id, te.effective_from_frame, te.near_team_id] for te in team_ends],
        )

    # --- Writing match content ------------------------------------------------------------

    def _insert_content(self, match: Match) -> None:
        m = match.id
        if match.player_anchors:
            roster = self.get_match_roster(m)
            valid_players = roster.player_ids
            for anchor in match.player_anchors:
                if anchor.player_id is not None and anchor.player_id not in valid_players:
                    raise ValueError(f"Player {anchor.player_id} is not in Match {m}")
        self._insert_play_segments(m, match.play_segments)
        self._insert_calibrations(m, match.calibrations)
        self._insert_player_anchors(m, match.player_anchors)
        self._insert_team_ends(m, match.team_ends)
        if match.games:
            check_games(match.games, self.get_match_roster(m))
        self._insert_games(m, match.games)

    def _insert_games(self, m: MatchId, games: Sequence[Game]) -> None:
        self._many("games", [[m, g.number, g.start_frame, g.end_frame] for g in games])
        rallies, lets, shots, positions, gaps = [], [], [], [], []
        adjustments = [
            [m, game.number, number, *_adjustment_row(adjustment)]
            for game in games
            for number, adjustment in enumerate(game.adjustments, start=1)
        ]
        for game in games:
            for rally in game.rallies:
                rallies.append([m, game.number, *_rally_row(rally)])
                for number, let in enumerate(rally.lets, start=1):
                    lets.append(
                        [
                            m,
                            game.number,
                            rally.number,
                            number,
                            let.reason.value,
                            let.start_frame,
                            let.end_frame,
                        ]
                    )
                for log_position, entry in enumerate(rally.entries):
                    key = [m, game.number, rally.number, log_position]
                    if isinstance(entry, ObservationGap):
                        gaps.append([*key, entry.missing.value])
                        continue
                    shots.append([*key, *_shot_row(entry)])
                    for player_id, player_pos in entry.positions.items():
                        positions.append(
                            [
                                *key,
                                player_id,
                                *_point(player_pos.position),
                                *_fact(player_pos.settled),
                            ]
                        )
        self._many("rallies", rallies)
        self._many("rally_lets", lets)
        self._many("game_adjustments", adjustments)
        self._many("shots", shots)
        self._many("shot_positions", positions)
        self._many("observation_gaps", gaps)

    # --- Reading match content ------------------------------------------------------------

    def _load_games(self, match_id: MatchId) -> tuple[Game, ...]:
        return self._load_games_by_match("match_id = ?", match_id).get(match_id, ())

    def _load_games_by_match(
        self, where: str, param: MatchId | list[MatchId]
    ) -> dict[MatchId, tuple[Game, ...]]:
        shots: defaultdict[tuple[MatchId, int, int], dict[int, Shot | ObservationGap]] = (
            defaultdict(dict)
        )
        positions: defaultdict[tuple[MatchId, int, int, int], dict[PlayerId, PlayerPosition]] = (
            defaultdict(dict)
        )
        for mid, game, rally, pos, player, px, py, pc, settled, sc in self._all(
            "SELECT match_id, game_number, rally_number, log_position, player_id, "
            "position_x, position_y, position_certainty, settled, settled_certainty "
            f"FROM shot_positions WHERE {where}",
            param,
        ):
            positions[mid, game, rally, pos][PlayerId(player)] = PlayerPosition(
                position=_read_point(px, py, pc),
                settled=_read(settled, sc, bool),
            )
        for mid, game, rally, pos, *row in self._all(f"SELECT * FROM shots WHERE {where}", param):
            shots[mid, game, rally][pos] = _read_shot(row, positions[mid, game, rally, pos])
        for mid, game, rally, pos, missing in self._all(
            f"SELECT * FROM observation_gaps WHERE {where}", param
        ):
            shots[mid, game, rally][pos] = ObservationGap(Parity(missing))

        lets: defaultdict[tuple[MatchId, int, int], list[Let]] = defaultdict(list)
        for mid, game, rally, reason, start, end in self._all(
            "SELECT match_id, game_number, rally_number, reason, start_frame, end_frame "
            f"FROM rally_lets WHERE {where} ORDER BY let_number",
            param,
        ):
            lets[mid, game, rally].append(Let(LetReason(reason), start, end))

        rallies: defaultdict[tuple[MatchId, int], list[Rally]] = defaultdict(list)
        for mid, game, number, *row in self._all(
            f"SELECT * FROM rallies WHERE {where} ORDER BY match_id, game_number, number", param
        ):
            entries = shots[mid, game, number]
            rallies[mid, game].append(
                _read_rally(
                    number,
                    row,
                    tuple(entries[p] for p in sorted(entries)),
                    tuple(lets.get((mid, game, number), ())),
                )
            )

        adjustments: defaultdict[tuple[MatchId, int], list[Adjustment]] = defaultdict(list)
        for mid, game, *row in self._all(
            "SELECT match_id, game_number, kind, team_id, player_id, after_rally, frame, "
            "score_serving, score_receiving, score_server_number "
            f"FROM game_adjustments WHERE {where} ORDER BY adjustment_number",
            param,
        ):
            adjustments[mid, game].append(_read_adjustment(row))

        games: defaultdict[MatchId, list[Game]] = defaultdict(list)
        for mid, number, start_frame, end_frame in self._all(
            "SELECT match_id, number, start_frame, end_frame "
            f"FROM games WHERE {where} ORDER BY match_id, number",
            param,
        ):
            games[mid].append(
                Game(
                    number,
                    tuple(rallies[mid, number]),
                    start_frame=start_frame,
                    end_frame=end_frame,
                    adjustments=tuple(adjustments.get((mid, number), ())),
                )
            )
        return {mid: tuple(match_games) for mid, match_games in games.items()}

    # --- Plumbing -------------------------------------------------------------------------

    def _upsert(self, table: str, columns: list[str], values: list[Any]) -> None:
        placeholders = ", ".join("?" for _ in columns)
        updates = ", ".join(f"{c} = excluded.{c}" for c in columns[1:])
        self._db.execute(
            f"INSERT INTO {table} ({', '.join(columns)}) VALUES ({placeholders}) "
            f"ON CONFLICT (id) DO UPDATE SET {updates}",
            values,
        )

    def _many(self, table: str, rows: Sequence[Sequence[Any]]) -> None:
        if not rows:
            return
        placeholders = ", ".join("?" for _ in rows[0])
        self._db.executemany(f"INSERT INTO {table} VALUES ({placeholders})", rows)

    def _one(self, sql: str, *params: Any) -> Row:
        row = self._db.execute(sql, list(params)).fetchone()
        if row is None:
            raise KeyError(f"no row for {params}")
        return row

    def _all(self, sql: str, *params: Any) -> list[Row]:
        return self._db.execute(sql, list(params)).fetchall()


# --- Row conversion -----------------------------------------------------------------------


def _pair(a: str, b: str) -> tuple[str, str]:
    first, second = sorted((a, b))
    return first, second


def _sorted_players(a: Player, b: Player) -> tuple[Player, Player]:
    first, second = sorted((a, b), key=lambda p: (p.name, p.id))
    return first, second


def _gender(value: str | None) -> Gender | None:
    return None if value is None else Gender(value)


def _player(row: Row) -> Player:
    id_, name, handedness, gender = row
    return Player(PlayerId(id_), name, Handedness(handedness), _gender(gender))


def _tournament(row: Row) -> Tournament:
    id_, name, tour, rulebook = row
    return Tournament(TournamentId(id_), name, Tour(tour), rulebook)


def _match_roster(row: Row) -> MatchRoster:
    (
        match_id,
        team_a_id,
        team_b_id,
        pa1_id,
        pa1_name,
        pa1_hand,
        pa1_gender,
        pa2_id,
        pa2_name,
        pa2_hand,
        pa2_gender,
        pb1_id,
        pb1_name,
        pb1_hand,
        pb1_gender,
        pb2_id,
        pb2_name,
        pb2_hand,
        pb2_gender,
    ) = row
    return MatchRoster(
        match_id=MatchId(match_id),
        team_a_id=TeamId(team_a_id),
        team_b_id=TeamId(team_b_id),
        team_a_players=_sorted_players(
            Player(PlayerId(pa1_id), pa1_name, Handedness(pa1_hand), _gender(pa1_gender)),
            Player(PlayerId(pa2_id), pa2_name, Handedness(pa2_hand), _gender(pa2_gender)),
        ),
        team_b_players=_sorted_players(
            Player(PlayerId(pb1_id), pb1_name, Handedness(pb1_hand), _gender(pb1_gender)),
            Player(PlayerId(pb2_id), pb2_name, Handedness(pb2_hand), _gender(pb2_gender)),
        ),
    )


def _source_video(url: str | None, video_id: str | None, path: str | None) -> SourceVideo | None:
    if url is None or video_id is None or path is None:
        return None
    return SourceVideo(url, video_id, Path(path))


def _team(row: Row) -> Team:
    id_, low, high = row
    return Team(TeamId(id_), (PlayerId(low), PlayerId(high)))


def _fact(fact: Fact[Any]) -> list[Any]:
    value = fact.value.value if isinstance(fact.value, StrEnum) else fact.value
    return [value, fact.certainty.value]


def _optional_fact(fact: Fact[Any] | None) -> list[Any]:
    return [None, None] if fact is None else _fact(fact)


def _point(fact: Fact[CourtPoint]) -> list[Any]:
    point = fact.value
    return [
        None if point is None else point.x,
        None if point is None else point.y,
        fact.certainty.value,
    ]


def _read[T](value: Any, certainty: str | None, convert: Callable[[Any], T]) -> Fact[T]:
    if certainty is None or certainty == Certainty.UNKNOWN:
        return UNKNOWN
    return Fact(convert(value), Certainty(certainty))


def _read_point(x: float | None, y: float | None, certainty: str) -> Fact[CourtPoint]:
    return _read((x, y), certainty, lambda xy: CourtPoint(*xy))


def _rally_row(rally: Rally) -> list[Any]:
    score = rally.score.value
    challenge = rally.challenge
    return [
        rally.number,
        rally.start_frame,
        rally.end_frame,
        None if score is None else score.serving,
        None if score is None else score.receiving,
        None if score is None else score.server_number,
        rally.score.certainty.value,
        *_fact(rally.serving_team_id),
        *_fact(rally.server_id),
        *_fact(rally.returner_id),
        *_fact(rally.referee_call),
        challenge is not None,
        *_optional_fact(None if challenge is None else challenge.challenger_id),
        *_optional_fact(None if challenge is None else challenge.original_call),
        *_optional_fact(None if challenge is None else challenge.ruling),
        *_fact(rally.winner_id),
        None if rally.winner_source is None else rally.winner_source.value,
        *_fact(rally.scoreboard_winner_id),
        rally.status.value,
        rally.manual_winner_id,
        [field.value for field in rally.cleared_start_fields],
    ]


def _adjustment_row(adjustment: Adjustment) -> list[Any]:
    score = adjustment.score
    return [
        adjustment.kind.value,
        adjustment.team_id,
        adjustment.player_id,
        adjustment.after_rally,
        adjustment.frame,
        *(
            (None, None, None)
            if score is None
            else (score.serving, score.receiving, score.server_number)
        ),
    ]


def _read_adjustment(row: Sequence[Any]) -> Adjustment:
    kind, team_id, player_id, after_rally, frame, serving, receiving, server_number = row
    return Adjustment(
        kind=AdjustmentKind(kind),
        team_id=TeamId(team_id),
        after_rally=after_rally,
        player_id=None if player_id is None else PlayerId(player_id),
        frame=frame,
        score=None if serving is None else Score(serving, receiving, server_number),
    )


def _read_rally(
    number: int,
    row: Sequence[Any],
    entries: tuple[Shot | ObservationGap, ...],
    lets: tuple[Let, ...],
) -> Rally:
    (
        start_frame,
        end_frame,
        serving,
        receiving,
        server_number,
        score_certainty,
        serving_team,
        serving_team_c,
        server,
        server_c,
        returner,
        returner_c,
        call,
        call_c,
        has_challenge,
        challenger,
        challenger_c,
        original_call,
        original_call_c,
        ruling,
        ruling_c,
        winner,
        winner_c,
        winner_source,
        scoreboard_winner,
        scoreboard_winner_c,
        status,
        manual_winner,
        cleared_start_fields,
    ) = row
    challenge = None
    if has_challenge:
        challenge = Challenge(
            challenger_id=_read(challenger, challenger_c, PlayerId),
            original_call=_read(original_call, original_call_c, str),
            ruling=_read(ruling, ruling_c, Ruling),
        )
    return Rally(
        number=number,
        start_frame=start_frame,
        end_frame=end_frame,
        score=_read((serving, receiving, server_number), score_certainty, lambda s: Score(*s)),
        serving_team_id=_read(serving_team, serving_team_c, TeamId),
        server_id=_read(server, server_c, PlayerId),
        returner_id=_read(returner, returner_c, PlayerId),
        referee_call=_read(call, call_c, RefereeCall),
        challenge=challenge,
        winner_id=_read(winner, winner_c, TeamId),
        winner_source=None if winner_source is None else WinnerSource(winner_source),
        entries=entries,
        scoreboard_winner_id=_read(scoreboard_winner, scoreboard_winner_c, TeamId),
        status=RallyStatus(status),
        manual_winner_id=None if manual_winner is None else TeamId(manual_winner),
        cleared_start_fields=tuple(RallyStartField(field) for field in cleared_start_fields),
        lets=lets,
    )


def _shot_row(shot: Shot) -> list[Any]:
    error = shot.error
    return [
        *_fact(shot.shot_number),
        *_fact(shot.hitter_id),
        *_fact(shot.contact_frame),
        *_fact(shot.bounce_frame),
        *_fact(shot.contact_zone),
        *_fact(shot.shot_class),
        *_fact(shot.contact_kind),
        *_fact(shot.erne),
        *_fact(shot.atp),
        *_fact(shot.net_cord),
        *_point(shot.landing),
        error is not None,
        *_optional_fact(None if error is None else error.kind),
        *_optional_fact(None if error is None else error.player_id),
    ]


def _read_shot(row: Sequence[Any], positions: dict[PlayerId, PlayerPosition]) -> Shot:
    (
        number,
        number_c,
        hitter,
        hitter_c,
        frame,
        frame_c,
        bounce_frame,
        bounce_frame_c,
        zone,
        zone_c,
        shot_class,
        shot_class_c,
        kind,
        kind_c,
        erne,
        erne_c,
        atp,
        atp_c,
        net_cord,
        net_cord_c,
        landing_x,
        landing_y,
        landing_c,
        has_error,
        error_kind,
        error_kind_c,
        error_player,
        error_player_c,
    ) = row
    error = None
    if has_error:
        error = Error(
            kind=_read(error_kind, error_kind_c, ErrorKind),
            player_id=_read(error_player, error_player_c, PlayerId),
        )
    return Shot(
        shot_number=_read(number, number_c, int),
        hitter_id=_read(hitter, hitter_c, PlayerId),
        contact_frame=_read(frame, frame_c, int),
        bounce_frame=_read(bounce_frame, bounce_frame_c, int),
        contact_zone=_read(zone, zone_c, Zone),
        shot_class=_read(shot_class, shot_class_c, ShotClass),
        contact_kind=_read(kind, kind_c, ContactKind),
        erne=_read(erne, erne_c, bool),
        atp=_read(atp, atp_c, bool),
        net_cord=_read(net_cord, net_cord_c, bool),
        landing=_read_point(landing_x, landing_y, landing_c),
        error=error,
        positions=positions,
    )
