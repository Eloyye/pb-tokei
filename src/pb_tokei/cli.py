"""Command-line interface for pb-tokei."""

from __future__ import annotations

import argparse
import shlex
import subprocess
import sys
from collections.abc import Sequence
from dataclasses import replace
from pathlib import Path
from typing import TYPE_CHECKING
from uuid import UUID

import duckdb

if TYPE_CHECKING:
    from pb_tokei.ball_labels import ExportVideo, LabelledClip
    from pb_tokei.player_vision import DeviceKind, VisionBackend
    from pb_tokei.rally_log import (
        Calibration,
        MatchRoster,
        PlayerAnchor,
        PlaySegment,
        TeamEnd,
    )
    from pb_tokei.vision_tasks.ball import BallBackend

from pb_tokei.convert import (
    ConvertProgress,
    FootageConversionError,
    convert_footage,
    converted_path_for,
    video_sha256,
)
from pb_tokei.footage import (
    DEFAULT_FOOTAGE_DIR,
    CommandRunner,
    DownloadProgress,
    FootageDownloadError,
    StreamRunner,
    download_footage,
)
from pb_tokei.rally_log import (
    DEFAULT_DB_PATH,
    Gender,
    MatchId,
    MatchNotFound,
    MatchSummary,
    PlayerId,
    RallyLog,
    RecordNotFound,
    parse_match_date,
    stored_video_path,
)
from pb_tokei.roster import (
    AmbiguousFranchiseMatchError,
    RosterError,
    edit_player,
    read_roster,
    roster_template,
    set_up_match,
)
from pb_tokei.state import RallyLogNotFoundError, resolve_rally_log, write_last_rally_log

DEFAULT_ANNOTATE_PORT = 8000


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="pb-tokei",
        description="Statistics on pro doubles pickleball derived from broadcast footage.",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    download = subparsers.add_parser(
        "download",
        help="Download a broadcast video into footage/ and convert it to constant 60 fps.",
    )
    download.add_argument("url", help="Broadcast URL to download via yt-dlp.")
    download.add_argument(
        "--footage-dir",
        type=Path,
        default=None,
        help=(
            "Directory to store downloaded footage "
            f"(default: <Rally Log dir>/{DEFAULT_FOOTAGE_DIR} with --match, "
            f"otherwise {DEFAULT_FOOTAGE_DIR})."
        ),
    )
    download.add_argument(
        "--match",
        dest="match_id",
        help="Match UUID in the Rally Log to record the downloaded source video against.",
    )
    download.add_argument(
        "--db",
        type=Path,
        default=None,
        help=(
            "Path to the Rally Log DuckDB file "
            f"(default when --match is set: last opened in annotate, else {DEFAULT_DB_PATH})."
        ),
    )
    cookies_group = download.add_mutually_exclusive_group()
    cookies_group.add_argument(
        "--cookies",
        type=Path,
        default=None,
        help="Path to a Netscape-format cookies file to pass to yt-dlp.",
    )
    cookies_group.add_argument(
        "--cookies-from-browser",
        metavar="BROWSER",
        default=None,
        help=(
            "Browser to load cookies from via yt-dlp "
            "(e.g. chrome, firefox, safari, or 'chrome:Profile 1')."
        ),
    )

    convert = subparsers.add_parser(
        "convert",
        help="Convert a downloaded video on disk to constant 60 fps MP4.",
    )
    convert.add_argument(
        "path",
        type=Path,
        help="Path to the original footage file to convert.",
    )
    convert.add_argument(
        "--force",
        action="store_true",
        help="Re-convert even if the 60 fps file already exists.",
    )

    match = subparsers.add_parser("match", help="Set up and list Matches from Roster Files.")
    match_commands = match.add_subparsers(dest="match_command", required=True)

    new = match_commands.add_parser(
        "new", help="Write a Roster File template with a fresh Match id."
    )
    new.add_argument("file", type=Path, help="Where to write the Roster File.")
    new.set_defaults(handler=_match_new)

    add = match_commands.add_parser(
        "add", help="Create the Match a Roster File describes, and print its id."
    )
    add.add_argument("file", type=Path, help="The Roster File (TOML).")
    _db_argument(add)
    add.set_defaults(handler=_match_add)

    list_ = match_commands.add_parser("list", help="List Matches with their rosters.")
    list_.add_argument("--tournament", help="Only Matches at this Tournament (exact name).")
    _db_argument(list_)
    list_.set_defaults(handler=_match_list)

    set_date = match_commands.add_parser(
        "set-date", help="Set or change the day a Match was played (YYYY-MM-DD)."
    )
    set_date.add_argument("match_id", help="Match UUID in the Rally Log.")
    set_date.add_argument("date", help="Date the Match was played (YYYY-MM-DD).")
    _db_argument(set_date)
    set_date.set_defaults(handler=_match_set_date)

    player = subparsers.add_parser("player", help="Update Player records in the Rally Log.")
    player_commands = player.add_subparsers(dest="player_command", required=True)

    set_gender = player_commands.add_parser(
        "set-gender", help="Set or change a Player's gender (male | female)."
    )
    set_gender.add_argument("player", help="Player UUID or exact name in the Rally Log.")
    set_gender.add_argument(
        "gender", choices=[g.value for g in Gender], help="Player gender (male | female)."
    )
    _db_argument(set_gender)
    set_gender.set_defaults(handler=_player_set_gender)

    annotate = subparsers.add_parser(
        "annotate", help="Open the annotation web app on this machine (127.0.0.1 only)."
    )
    _db_argument(annotate)
    annotate.add_argument(
        "--port",
        type=int,
        default=DEFAULT_ANNOTATE_PORT,
        help=f"Port to serve on (default: {DEFAULT_ANNOTATE_PORT}).",
    )
    annotate.add_argument(
        "--no-browser", action="store_true", help="Don't open the app in a browser."
    )
    annotate.add_argument("--exit-with-parent", action="store_true", help=argparse.SUPPRESS)

    desktop = subparsers.add_parser(
        "desktop", help="Open the annotation app in an Electron window."
    )
    _db_argument(desktop)

    demo = subparsers.add_parser("demo-match", help="Write a synthetic Match for the report.")
    demo.add_argument(
        "--db",
        type=Path,
        default=Path("demo-match.duckdb"),
        help="Path to the demo Rally Log (default: ./demo-match.duckdb).",
    )
    demo.add_argument("--many", action="store_true", help="Write four Matches for the dashboard.")

    track = subparsers.add_parser(
        "track",
        help=(
            "Track all four Players across calibrated Play Segments, or the ball across Main "
            "View Play Segments with --ball, and cache results."
        ),
    )
    track.add_argument("match_id", help="Match UUID in the Rally Log.")
    _db_argument(track)
    track.add_argument(
        "--device",
        choices=("auto", "mps", "cuda", "cpu"),
        default="auto",
        help="Compute device for person detection and pose estimation (default: auto).",
    )
    track.add_argument(
        "--ball",
        action="store_true",
        help="Find the ball on every frame of the Main View Play Segments instead (no "
        "Calibration needed).",
    )

    ball_labels = subparsers.add_parser(
        "ball-labels", help="Export the ball labels made in the annotation app."
    )
    ball_labels_commands = ball_labels.add_subparsers(dest="ball_labels_command", required=True)
    export = ball_labels_commands.add_parser(
        "export",
        help=(
            "Write every finished Label Clip in TrackNet's CSV layout, skipping videos of Gold "
            "Set Matches."
        ),
    )
    export.add_argument("out_dir", type=Path, help="Directory to write clips.csv and the clips to.")
    _db_argument(export)
    export.set_defaults(handler=_ball_labels_export)

    cloud = subparsers.add_parser(
        "cloud", help="Deploy and check the cloud GPU worker for Vision Tasks (Modal)."
    )
    cloud_commands = cloud.add_subparsers(dest="cloud_command", required=True)
    cloud_commands.add_parser(
        "deploy", help="Build and deploy the worker to Modal (needs the worker's R2 Secret)."
    ).set_defaults(handler=_cloud_deploy)
    cloud_commands.add_parser(
        "status", help="Show the Modal account, worker Secret and deployed worker version."
    ).set_defaults(handler=_cloud_status)
    smoke = cloud_commands.add_parser(
        "smoke",
        help="Track one short range on the cloud worker and compare it with a local run.",
    )
    smoke.add_argument("video", type=Path, help="A converted (.60fps.mp4) video.")
    smoke.add_argument("--start", type=int, required=True, help="First frame of the range.")
    smoke.add_argument("--end", type=int, required=True, help="Last frame of the range.")
    smoke.set_defaults(handler=_cloud_smoke)

    dev = subparsers.add_parser("dev", help="Maintain this development checkout.")
    dev_commands = dev.add_subparsers(dest="dev_command", required=True)
    update = dev_commands.add_parser(
        "update", help="Install web and desktop dependencies and rebuild a stale front end."
    )
    update.set_defaults(handler=_run_dev_update)
    return parser


def _db_argument(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--db",
        type=Path,
        default=None,
        help=(
            "Path to the Rally Log DuckDB file "
            f"(default: last opened in annotate, else {DEFAULT_DB_PATH})."
        ),
    )


def _resolve_cli_db(explicit: Path | None, *, allow_create: bool = False) -> Path | None:
    try:
        db_path = resolve_rally_log(explicit, allow_create=allow_create)
    except RallyLogNotFoundError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return None
    print(f"Rally Log: {db_path}", file=sys.stderr)
    return db_path


def main(
    argv: Sequence[str] | None = None,
    *,
    run: CommandRunner | StreamRunner | None = None,
    player_backend: VisionBackend | None = None,
    ball_backend: BallBackend | None = None,
) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    if args.command == "download":
        return _run_download(args, parser=parser, run=run)
    if args.command == "convert":
        return _run_convert(args, run=run)
    if args.command == "match":
        return args.handler(args)
    if args.command == "player":
        return args.handler(args)
    if args.command == "ball-labels":
        return args.handler(args)
    if args.command == "annotate":
        return _run_annotate(args)
    if args.command == "desktop":
        return _run_desktop(args, run=run)
    if args.command == "demo-match":
        return _run_demo_match(args)
    if args.command == "track":
        return _run_track(args, parser=parser, backend=player_backend, ball_backend=ball_backend)
    if args.command == "dev":
        return args.handler(run=run)
    if args.command == "cloud":
        return args.handler(args, backend=player_backend)

    parser.error(f"Unknown command: {args.command}")


class _CliProgressLine:
    """Prints progress to stderr: one updating `\\r` line on a TTY, or coarse milestone lines
    without `\\r` when stderr is redirected (emitting nothing if no updates arrive)."""

    _NON_TTY_STEP_PCT = 25

    def __init__(self) -> None:
        self._width = 0
        self._active = False
        self._last_bucket: tuple[str, int] | None = None

    def update(self, phase: str, percent: float | None, text: str) -> None:
        if sys.stderr.isatty():
            pad = max(0, self._width - len(text))
            sys.stderr.write(f"\r{text}{' ' * pad}")
            sys.stderr.flush()
            self._width = max(self._width, len(text))
            self._active = True
            return

        bucket = (
            -1
            if percent is None
            else (
                100
                if percent >= 100.0
                else (int(percent) // self._NON_TTY_STEP_PCT) * self._NON_TTY_STEP_PCT
            )
        )
        key = (phase, bucket)
        if key == self._last_bucket:
            return
        self._last_bucket = key
        sys.stderr.write(f"{text}\n")
        sys.stderr.flush()

    def finish(self) -> None:
        if self._active:
            sys.stderr.write("\n")
            sys.stderr.flush()
            self._width = 0
            self._active = False
        self._last_bucket = None


def _format_download_progress(progress: DownloadProgress) -> str:
    pct = f"{progress.percent:.1f}%" if progress.percent is not None else "..."
    details = [
        part
        for part in (
            progress.speed,
            f"ETA {progress.eta}" if progress.eta is not None else None,
        )
        if part is not None
    ]
    if details:
        return f"Downloading {pct} ({', '.join(details)})"
    return f"Downloading {pct}"


def _format_convert_progress(progress: ConvertProgress) -> str:
    pct = f"{progress.percent:.1f}%" if progress.percent is not None else "..."
    return f"Converting {pct}"


def _run_download(
    args: argparse.Namespace,
    *,
    parser: argparse.ArgumentParser,
    run: CommandRunner | StreamRunner | None,
) -> int:
    if args.db is not None and args.match_id is None:
        parser.error("--db requires --match")

    match_id: MatchId | None = None
    db_path: Path | None = None
    if args.match_id is not None:
        try:
            match_id = MatchId(UUID(args.match_id))
        except ValueError:
            parser.error(f"Invalid --match UUID: {args.match_id}")
        db_path = _resolve_cli_db(args.db)
        if db_path is None:
            return 1
        with RallyLog.open(db_path) as log:
            if not log.has_match(match_id):
                print(f"error: Match not found in {db_path}: {match_id}", file=sys.stderr)
                return 1
        footage_dir = (
            db_path.parent / DEFAULT_FOOTAGE_DIR if args.footage_dir is None else args.footage_dir
        )
    else:
        footage_dir = DEFAULT_FOOTAGE_DIR if args.footage_dir is None else args.footage_dir

    progress_line = _CliProgressLine()
    try:
        result = download_footage(
            args.url,
            footage_dir,
            cookies=args.cookies,
            cookies_from_browser=args.cookies_from_browser,
            run=run,
            on_progress=lambda p: progress_line.update(
                "download", p.percent, _format_download_progress(p)
            ),
        )
    except FootageDownloadError as exc:
        progress_line.finish()
        print(f"error: {exc}", file=sys.stderr)
        if (
            args.cookies is None
            and args.cookies_from_browser is None
            and _needs_cookies_hint(str(exc))
        ):
            print(
                "Hint: retry with --cookies-from-browser <browser> "
                "(e.g. chrome, firefox, safari) or --cookies <path>, "
                "or set them in ~/.config/yt-dlp/config.",
                file=sys.stderr,
            )
        return 1
    finally:
        progress_line.finish()

    if match_id is not None and db_path is not None:
        recorded_video = replace(
            result.source_video,
            path=stored_video_path(result.source_video.path, db_path),
        )
        try:
            with RallyLog.open(db_path) as log:
                log.set_match_source_video(match_id, recorded_video)
        except (KeyError, duckdb.Error, OSError) as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 1

    try:
        converted = convert_footage(
            result.source_video.path,
            run=run,
            on_progress=lambda p: progress_line.update(
                "convert", p.percent, _format_convert_progress(p)
            ),
        )
    except FootageConversionError as exc:
        progress_line.finish()
        retry_path = shlex.quote(str(result.source_video.path))
        print(f"error: {exc}", file=sys.stderr)
        print(
            f"Original footage kept at {result.source_video.path}. "
            f"Run: pb-tokei convert {retry_path}",
            file=sys.stderr,
        )
        return 1
    finally:
        progress_line.finish()

    if match_id is not None and db_path is not None:
        from pb_tokei.camera_motion import video_frame_count

        frames = video_frame_count(converted.output_path)
        try:
            sha256 = video_sha256(converted.output_path)
            with RallyLog.open(db_path) as log:
                if frames is not None:
                    log.set_match_video_frames(match_id, frames, expected_source=recorded_video)
                log.set_match_video_sha256(match_id, sha256, expected_source=recorded_video)
        except (KeyError, duckdb.Error, OSError) as exc:
            print(f"error: could not record the converted video: {exc}", file=sys.stderr)
            return 1

    print(converted.output_path)
    return 0


def _needs_cookies_hint(message: str) -> bool:
    lower = message.lower()
    return "--cookies-from-browser" in lower or "sign in to confirm" in lower


def _run_convert(
    args: argparse.Namespace,
    *,
    run: CommandRunner | StreamRunner | None,
) -> int:
    progress_line = _CliProgressLine()
    try:
        converted = convert_footage(
            args.path,
            force=args.force,
            run=run,
            on_progress=lambda p: progress_line.update(
                "convert", p.percent, _format_convert_progress(p)
            ),
        )
    except FootageConversionError as exc:
        progress_line.finish()
        print(f"error: {exc}", file=sys.stderr)
        return 1
    finally:
        progress_line.finish()

    print(converted.output_path)
    return 0


def _match_new(args: argparse.Namespace) -> int:
    if args.file.exists():
        print(f"error: {args.file} already exists", file=sys.stderr)
        return 1
    try:
        args.file.parent.mkdir(parents=True, exist_ok=True)
        args.file.write_text(roster_template(), encoding="utf-8")
    except OSError as exc:
        print(f"error: cannot write {args.file}: {exc.strerror}", file=sys.stderr)
        return 1
    print(args.file)
    return 0


def _match_add(args: argparse.Namespace) -> int:
    try:
        roster = read_roster(args.file)
    except RosterError as exc:
        print(f"error: {args.file}: {exc}", file=sys.stderr)
        return 1
    db_path = _resolve_cli_db(args.db, allow_create=True)
    if db_path is None:
        return 1
    frames = sha256 = None
    if roster.video is not None:
        from pb_tokei.camera_motion import video_frame_count

        if not roster.video.path.is_file():
            print(
                f"warning: source video not found at {roster.video.path} "
                f"(relative [video] paths are resolved against the Roster File)",
                file=sys.stderr,
            )
        try:
            converted = converted_path_for(roster.video.path)
        except FootageConversionError:
            converted = roster.video.path
        frames = video_frame_count(converted)
        sha256 = video_sha256(converted) if converted.is_file() else None
        roster = replace(
            roster,
            video=replace(roster.video, path=stored_video_path(roster.video.path, db_path)),
        )
    try:
        with RallyLog.open(db_path) as log:
            match = set_up_match(
                log, roster, source_video_frames=frames, source_video_sha256=sha256
            )
    except AmbiguousFranchiseMatchError as exc:
        ids = ", ".join(str(id_) for id_ in exc.choices)
        print(f"error: {exc} ({ids}). Give [franchise_match] id to pick one.", file=sys.stderr)
        return 1
    except (RosterError, duckdb.Error, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    print(match.id)
    return 0


def _match_list(args: argparse.Namespace) -> int:
    db_path = _resolve_cli_db(args.db)
    if db_path is None:
        return 1
    try:
        with RallyLog.open(db_path) as log:
            summaries = log.list_matches(args.tournament)
    except (duckdb.Error, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    for summary in summaries:
        print(_match_line(summary))
    return 0


def _match_set_date(args: argparse.Namespace) -> int:
    try:
        match_id = MatchId(UUID(args.match_id))
    except ValueError:
        print(f"error: invalid Match UUID: {args.match_id}", file=sys.stderr)
        return 1
    try:
        match_date = parse_match_date(args.date)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    db_path = _resolve_cli_db(args.db)
    if db_path is None:
        return 1
    try:
        with RallyLog.open(db_path) as log:
            log.set_match_date(match_id, match_date)
    except (MatchNotFound, ValueError, duckdb.Error, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    print(f"{match_id}  {match_date.isoformat()}")
    return 0


def _player_set_gender(args: argparse.Namespace) -> int:
    identifier = args.player.strip()
    if not identifier:
        print("error: Player id or name must not be empty", file=sys.stderr)
        return 1
    gender = Gender(args.gender)
    db_path = _resolve_cli_db(args.db)
    if db_path is None:
        return 1
    try:
        player_id: PlayerId | None = None
        try:
            player_id = PlayerId(UUID(identifier))
        except ValueError:
            player_id = None
        with RallyLog.open(db_path) as log:
            if player_id is None:
                players = log.list_players()
                exact = [p for p in players if p.name == identifier]
                if len(exact) == 1:
                    player_id = exact[0].id
                elif len(exact) > 1:
                    print(
                        f"error: multiple Players named {identifier!r}; pass a Player UUID instead",
                        file=sys.stderr,
                    )
                    return 1
                else:
                    normalized = " ".join(identifier.split()).casefold()
                    hint = next(
                        (p for p in players if " ".join(p.name.split()).casefold() == normalized),
                        None,
                    )
                    suffix = f" (did you mean {hint.name!r}?)" if hint is not None else ""
                    print(f"error: Player not found: {identifier!r}{suffix}", file=sys.stderr)
                    return 1
            updated, _ = edit_player(log, player_id, gender=gender)
    except (RecordNotFound, RosterError, ValueError, duckdb.Error, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    assert updated.gender is not None
    print(f"{updated.id}  {updated.name}  {updated.gender.value}")
    return 0


def _match_line(summary: MatchSummary) -> str:
    teams = f"{' / '.join(summary.team_a)}  vs  {' / '.join(summary.team_b)}"
    match_date = summary.date.isoformat() if summary.date is not None else "—"
    discipline = summary.discipline.label if summary.discipline is not None else "—"
    parts = [str(summary.id), match_date, summary.tournament, discipline, teams]
    if summary.franchise_a is not None:
        parts.append(f"({summary.franchise_a} vs {summary.franchise_b})")
    parts.append("video" if summary.has_video else "no video")
    hours, remainder = divmod(int(summary.active_seconds), 3600)
    minutes, seconds = divmod(remainder, 60)
    active = f"{hours}:{minutes:02d}:{seconds:02d}" if hours else f"{minutes}:{seconds:02d}"
    ratio = summary.operator_time_ratio
    parts.extend(
        (
            summary.annotation_mode.title(),
            f"active {active}",
            f"ratio {ratio:.2f}" if ratio is not None else "ratio —",
        )
    )
    return "  ".join(parts)


def _run_demo_match(args: argparse.Namespace) -> int:
    from pb_tokei.demo_match import write_demo_match, write_demo_matches

    db_path = _resolve_cli_db(args.db, allow_create=True)
    if db_path is None:
        return 1
    try:
        with RallyLog.open(db_path) as log:
            match_ids = write_demo_matches(log) if args.many else (write_demo_match(log),)
    except (ValueError, duckdb.Error, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    for match_id in match_ids:
        print(match_id)
    return 0


def _run_annotate(args: argparse.Namespace) -> int:
    # Imported here so the other commands don't pay for loading FastAPI and uvicorn.
    from pb_tokei.annotate.server import FrontEndNotBuiltError, serve

    if args.db is None:
        # With nothing to fall back on, start anyway: the app opens its Rally Log picker.
        try:
            db_path = resolve_rally_log(None)
        except RallyLogNotFoundError as exc:
            print(f"{exc}\nRally Log: none open; choose or create one in the app", file=sys.stderr)
            db_path = None
        else:
            print(f"Rally Log: {db_path}", file=sys.stderr)
    else:
        db_path = _resolve_cli_db(args.db)
        if db_path is None:
            return 1
    try:
        serve(
            db_path,
            port=args.port,
            open_browser=not args.no_browser,
            exit_with_parent=args.exit_with_parent,
            on_started=None if db_path is None else lambda: write_last_rally_log(db_path),
        )
    except FrontEndNotBuiltError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    return 0


def _ball_labels_export(args: argparse.Namespace) -> int:
    """Exports finished Label Clips (see `pb_tokei.ball_labels.export_clips` for the layout)."""
    import sqlite3

    from pb_tokei.ball_labels import (
        BallLabelStore,
        NewerBallLabelsError,
        default_ball_labels_path,
        export_clips,
    )

    db_path = _resolve_cli_db(args.db)
    if db_path is None:
        return 1
    labels_path = default_ball_labels_path(db_path)
    if not labels_path.is_file():
        print(f"error: No ball labels beside the Rally Log ({labels_path})", file=sys.stderr)
        return 1
    try:
        with RallyLog.open(db_path) as log:
            summaries = log.list_matches()
        with BallLabelStore.open(labels_path) as store:
            clips = {sha256: store.clips(sha256) for sha256 in store.videos()}
    except (duckdb.Error, sqlite3.Error, NewerBallLabelsError, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    gold_set = {s.source_video_sha256 for s in summaries if s.gold_set}
    recorded = {s.source_video_sha256: s for s in summaries if s.source_video is not None}
    selected: list[tuple[str, ExportVideo, LabelledClip]] = []
    unfinished = 0
    for sha256, labelled in clips.items():
        finished = [c for c in labelled if c.finished]
        unfinished += len(labelled) - len(finished)
        if not finished:
            continue
        what = f"{len(finished)} finished Label Clip{'s' if len(finished) != 1 else ''}"
        if sha256 in gold_set:
            print(
                f"Skipped {what} of video {sha256[:12]}: it belongs to a Gold Set Match",
                file=sys.stderr,
            )
            continue
        summary = recorded.get(sha256)
        video = None if summary is None else _export_video(summary, db_path)
        if video is None:
            print(
                f"Skipped {what} of video {sha256[:12]}: no Match has it as converted footage",
                file=sys.stderr,
            )
            continue
        selected.extend((sha256, video, clip) for clip in finished)
    if unfinished:
        print(
            f"Skipped {unfinished} unfinished Label Clip{'s' if unfinished != 1 else ''}",
            file=sys.stderr,
        )
    try:
        exported = export_clips(args.out_dir, selected)
    except OSError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    print(
        f"Exported {len(exported)} Label Clip{'s' if len(exported) != 1 else ''} to {args.out_dir}"
    )
    return 0


def _export_video(summary: MatchSummary, db_path: Path) -> ExportVideo | None:
    """The Match's converted video and its frame size, or None if it can't be read."""
    import cv2

    from pb_tokei.ball_labels import ExportVideo
    from pb_tokei.rally_log import resolve_video_path

    assert summary.source_video is not None
    source_path = resolve_video_path(summary.source_video.path, db_path)
    try:
        video_path = converted_path_for(source_path)
    except FootageConversionError:
        video_path = source_path
    if not video_path.is_file():
        return None
    cap = cv2.VideoCapture(str(video_path))
    try:
        width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)) if cap.isOpened() else 0
        height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT)) if cap.isOpened() else 0
    finally:
        cap.release()
    if width <= 0 or height <= 0:
        return None
    return ExportVideo(video_path.resolve(), width, height)


def _run_track(
    args: argparse.Namespace,
    *,
    parser: argparse.ArgumentParser,
    backend: VisionBackend | None = None,
    ball_backend: BallBackend | None = None,
) -> int:
    from pb_tokei.convert import converted_path_for
    from pb_tokei.player_vision import PlayerTrackingError
    from pb_tokei.rally_log import CameraView, MatchNotFound, resolve_video_path

    try:
        match_id = MatchId(UUID(args.match_id))
    except ValueError:
        parser.error(f"Invalid match UUID: {args.match_id}")

    db_path = _resolve_cli_db(args.db)
    if db_path is None:
        return 1

    try:
        with RallyLog.open(db_path) as log:
            summary = log.get_match_summary(match_id)
            roster = log.get_match_roster(match_id)
            segments = log.get_play_segments(match_id)
            calibrations = log.get_calibrations(match_id)
            anchors = log.get_player_anchors(match_id)
            team_ends = log.get_team_ends(match_id)
    except KeyError, MatchNotFound:
        print(f"error: Match not found in {db_path}: {match_id}", file=sys.stderr)
        return 1
    except (duckdb.Error, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    if summary.source_video is None:
        print(f"error: Match {match_id} has no recorded Source Video", file=sys.stderr)
        return 1

    source_path = resolve_video_path(summary.source_video.path, db_path)
    try:
        video_path = converted_path_for(source_path)
    except FootageConversionError:
        video_path = source_path
    if not video_path.is_file():
        print(
            f"error: Converted 60 fps video not found at {video_path}. "
            f"Run: pb-tokei convert {shlex.quote(str(source_path))}",
            file=sys.stderr,
        )
        return 1

    if not segments:
        print(
            f"error: Match {match_id} has no Play Segments yet. Mark them in pb-tokei annotate.",
            file=sys.stderr,
        )
        return 1

    if args.ball:
        segments = tuple(s for s in segments if s.camera_view is CameraView.MAIN)
        if not segments:
            print(f"error: Match {match_id} has no Main View Play Segments", file=sys.stderr)
            return 1

    progress_line = _CliProgressLine()
    try:
        # The recorded sha256 goes stale when the video is re-converted, so key on the file.
        sha256 = video_sha256(video_path)
        if sha256 != summary.source_video_sha256:
            with RallyLog.open(db_path) as log:
                log.set_match_video_sha256(match_id, sha256, expected_source=summary.source_video)
        if args.ball:
            from pb_tokei.vision_tasks.ball import WasbBallBackend

            active_ball = (
                ball_backend if ball_backend is not None else WasbBallBackend(device=args.device)
            )
            print(f"Device: {active_ball.device.value.upper()}", file=sys.stderr)
            _track_ball(db_path, video_path, sha256, segments, active_ball, progress_line)
            device = active_ball.device
        else:
            device = _track_players(
                args,
                db_path,
                video_path,
                sha256,
                roster,
                segments,
                calibrations,
                anchors,
                team_ends,
                backend,
                progress_line,
            )
    except (PlayerTrackingError, OSError, ValueError, duckdb.Error) as exc:
        progress_line.finish()
        print(f"error: {exc}", file=sys.stderr)
        return 1
    finally:
        progress_line.finish()

    total_frames = sum(s.end_frame - s.start_frame + 1 for s in segments)
    what = "the ball on " if args.ball else ""
    print(
        f"Tracked {what}{len(segments)} Play Segment{'s' if len(segments) != 1 else ''} "
        f"({total_frames} frames) on {device.value.upper()}"
    )
    return 0


def _track_ball(
    db_path: Path,
    video_path: Path,
    sha256: str,
    segments: Sequence[PlaySegment],
    backend: BallBackend,
    progress_line: _CliProgressLine,
) -> None:
    """Runs the `ball` Task Kind on each Play Segment not yet in the ball cache."""
    from pb_tokei.ball_tracking import BallTrackingCache, default_ball_cache_dir
    from pb_tokei.vision_tasks.worker import run_vision_task

    cache = BallTrackingCache(default_ball_cache_dir(db_path))
    total = sum(s.end_frame - s.start_frame + 1 for s in segments)
    done_before = 0
    for seg in segments:
        if not cache.has(sha256, seg):

            def report(done: int, _n: int, base: int = done_before, seg: PlaySegment = seg) -> None:
                percent = 100.0 * (base + done) / max(1, total)
                progress_line.update(
                    "track",
                    percent,
                    f"Tracking the ball {percent:.1f}% "
                    f"({seg.camera_view.value} {seg.start_frame}-{seg.end_frame})",
                )

            payload = run_vision_task(
                cache.request(sha256, seg), video_path, backend=backend, on_progress=report
            )
            cache.put(sha256, seg, payload)
        done_before += seg.end_frame - seg.start_frame + 1


def _track_players(
    args: argparse.Namespace,
    db_path: Path,
    video_path: Path,
    sha256: str,
    roster: MatchRoster,
    segments: Sequence[PlaySegment],
    calibrations: Sequence[Calibration],
    anchors: Sequence[PlayerAnchor],
    team_ends: Sequence[TeamEnd],
    backend: VisionBackend | None,
    progress_line: _CliProgressLine,
) -> DeviceKind:
    """Runs Camera Motion and Player Tracking Layer 1 and 2 over the Match's Play Segments."""
    from pb_tokei.calibration import CourtMapping
    from pb_tokei.camera_motion import CameraMotionCache, default_cache_dir
    from pb_tokei.player_tracking import PlayerTrackingCache, default_player_cache_dir
    from pb_tokei.player_vision import TorchVisionBackend

    motion_cache = CameraMotionCache(default_cache_dir(db_path))
    reg_map = motion_cache.landmark_frame_to_ref(video_path, segments, calibrations)
    motion = motion_cache.track_match(
        video_path, segments, calibrations, landmark_frame_to_ref=reg_map
    )
    mapping = CourtMapping(
        segments, calibrations, camera_motion=motion, landmark_frame_to_ref=reg_map
    )

    active_backend: VisionBackend = (
        backend if backend is not None else TorchVisionBackend(device=args.device)
    )

    print(f"Device: {active_backend.device.value.upper()}", file=sys.stderr)
    player_cache = PlayerTrackingCache(
        default_player_cache_dir(db_path),
        detector_model=active_backend.detector_model,
        pose_model=active_backend.pose_model,
    )
    player_cache.track_match(
        video_path,
        sha256,
        roster,
        segments,
        calibrations,
        mapping,
        motion,
        anchors,
        team_ends,
        backend=active_backend,
        on_progress=lambda done, total, seg: progress_line.update(
            "track",
            100.0 * done / max(1, total),
            f"Tracking Players {100.0 * done / max(1, total):.1f}% "
            f"({seg.camera_view.value} {seg.start_frame}-{seg.end_frame})",
        ),
    )
    return active_backend.device


def _run_desktop(args: argparse.Namespace, *, run: CommandRunner | None) -> int:
    from pb_tokei.desktop import launch_desktop

    return launch_desktop(args.db, run=run)


def _run_dev_update(*, run: CommandRunner | None) -> int:
    from pb_tokei.annotate.frontend import STATIC_DIR, WEB_DIR, bundle_is_current
    from pb_tokei.desktop import DESKTOP_DIR

    for required_dir in (WEB_DIR, DESKTOP_DIR):
        if not required_dir.is_dir():
            print(
                f"error: dev update requires a source checkout with {required_dir}",
                file=sys.stderr,
            )
            return 1

    def run_in(cmd: Sequence[str], cwd: Path) -> None:
        result = subprocess.run(cmd, cwd=cwd, text=True, check=False) if run is None else run(cmd)
        result.check_returncode()

    print("python deps: managed by uv run", flush=True)
    try:
        run_in(["bun", "install", "--frozen-lockfile"], WEB_DIR)
        print("web deps:    bun install --frozen-lockfile succeeded", flush=True)
        run_in(["bun", "install", "--frozen-lockfile"], DESKTOP_DIR)
        print("desktop deps: bun install --frozen-lockfile succeeded", flush=True)
        if bundle_is_current(WEB_DIR, STATIC_DIR):
            print("front end:   up to date, skipped build")
        else:
            run_in(["bun", "run", "build"], WEB_DIR)
            print("front end:   rebuilt")
    except subprocess.CalledProcessError as exc:
        print(f"error: {shlex.join(exc.cmd)} exited with status {exc.returncode}", file=sys.stderr)
        return 1
    except OSError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    return 0


_DEPLOY_HINT = "Run `pb-tokei cloud deploy`."


def _cloud_setup_error() -> str | None:
    from pb_tokei.cloud import modal_client

    if modal_client.modal_profile() is None:
        return "No Modal token. Add one in Settings > Cloud GPU, or run `modal token new`."
    if not modal_client.worker_storage_saved():
        return (
            f"The worker's R2 key is not in Modal (Secret {modal_client.WORKER_SECRET}). "
            "Save it in Settings > Cloud GPU."
        )
    return None


def _cloud_deploy(_args: argparse.Namespace, *, backend: VisionBackend | None = None) -> int:
    from pb_tokei.cloud import modal_client

    try:
        if (error := _cloud_setup_error()) is not None:
            print(f"error: {error}", file=sys.stderr)
            return 1
        version = modal_client.deploy()
    except modal_client.ModalError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    print(f"Deployed {modal_client.APP_NAME} ({modal_client.version_tag(version)}).")
    return 0


def _cloud_status(_args: argparse.Namespace, *, backend: VisionBackend | None = None) -> int:
    from pb_tokei.cloud import modal_client
    from pb_tokei.vision_tasks.stored import worker_version

    profile = modal_client.modal_profile()
    print(f"Modal profile:  {profile or 'none'}")
    if profile is None:
        return 1
    try:
        saved = modal_client.worker_storage_saved()
        print(f"Worker R2 key:  {'saved in Modal' if saved else 'missing'}")
        deployed = modal_client.deployed_version()
    except modal_client.ModalError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    expected = worker_version()
    print(f"Local worker:   {modal_client.version_tag(expected)}")
    if deployed is None:
        print(f"Deployed:       none. {_DEPLOY_HINT}")
        return 1
    print(f"Deployed:       {modal_client.version_tag(deployed)}")
    if deployed != expected:
        print(f"The deployed worker is out of date. {_DEPLOY_HINT}")
        return 1
    return 0 if saved else 1


def _cloud_smoke(args: argparse.Namespace, *, backend: VisionBackend | None = None) -> int:
    import tempfile

    from pb_tokei.cloud import modal_client
    from pb_tokei.cloud.r2 import R2ObjectStore
    from pb_tokei.cloud.smoke import SmokeError, run_smoke
    from pb_tokei.vision_tasks.stored import worker_version

    try:
        deployed = modal_client.deployed_version()
        if deployed != worker_version():
            state = "not deployed" if deployed is None else "out of date"
            print(f"error: The cloud worker is {state}. {_DEPLOY_HINT}", file=sys.stderr)
            return 1
        store = R2ObjectStore.from_settings()
        with tempfile.TemporaryDirectory(prefix="pb-tokei-smoke-") as clips:
            result = run_smoke(
                args.video,
                args.start,
                args.end,
                store=store,
                platform=modal_client.ModalComputePlatform(store),
                clips_dir=Path(clips),
                local_backend=backend,
                on_status=lambda line: print(line, file=sys.stderr),
            )
    except (modal_client.ModalError, SmokeError, ValueError, RuntimeError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    c = result.comparison
    print(
        f"Cloud: {result.remote_seconds:.1f} s. Detections: {c.local} local, {c.remote} cloud, "
        f"{c.matched} matched ({c.match_rate:.1%}), largest box difference {c.max_box_error:.4f}."
    )
    print("PASS" if c.passed else "FAIL: the cloud and local detections differ.")
    return 0 if c.passed else 1
