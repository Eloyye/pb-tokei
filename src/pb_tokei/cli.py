"""Command-line interface for pb-tokei."""

from __future__ import annotations

import argparse
import hashlib
import shlex
import subprocess
import sys
from collections.abc import Callable, Generator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, replace
from pathlib import Path
from typing import TYPE_CHECKING
from uuid import UUID

import duckdb

if TYPE_CHECKING:
    from pb_tokei.ball_events import BallEvent, BallEventsEvaluation
    from pb_tokei.ball_labels import ExportVideo, LabelledClip
    from pb_tokei.cloud.r2 import R2ObjectStore
    from pb_tokei.player_vision import DeviceKind, VisionBackend
    from pb_tokei.rally_log import (
        Calibration,
        Game,
        MatchRoster,
        PlayerAnchor,
        PlaySegment,
        TeamEnd,
    )
    from pb_tokei.vision_tasks.ball import AnyBallBackend, BallBackend
    from pb_tokei.vision_tasks.platform import ComputePlatform

from pb_tokei.ball_events import CONTACT_EVAL_TOLERANCE_FRAMES, EvaluationUnit
from pb_tokei.convert import (
    ConvertProgress,
    FootageConversionError,
    convert_footage,
    playable_path_for,
    video_sha256,
)
from pb_tokei.database_migration import move_project_databases
from pb_tokei.database_paths import DATABASE_DIR_NAME, rally_log_workspace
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
    CameraView,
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
            "(default when --match is set: last opened in annotate, then "
            f"{DATABASE_DIR_NAME}/{DEFAULT_DB_PATH} in a checkout or {DEFAULT_DB_PATH})."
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
            "Track all four Players across calibrated Play Segments, or the ball across Main View "
            "and Sideline View Play Segments with --ball, and cache results."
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
        help="Find the ball on every frame of the Main View and Sideline View Play Segments "
        "instead (no Calibration needed).",
    )
    track.add_argument(
        "--ball-model",
        metavar="ID",
        help="Track the ball with this registered ball model instead of the chosen one.",
    )

    ball_model = subparsers.add_parser("ball-model", help="List or choose the ball model.")
    ball_model_commands = ball_model.add_subparsers(dest="ball_model_command", required=True)
    ball_model_commands.add_parser(
        "list", help="List the registered ball models, marking the chosen one and the default."
    ).set_defaults(handler=_ball_model_list)
    use = ball_model_commands.add_parser("use", help="Choose the ball model that tracking runs.")
    use.add_argument("model", metavar="ID", help="A registered ball model ID.")
    use.set_defaults(handler=_ball_model_use)

    ball_labels = subparsers.add_parser(
        "ball-labels", help="Manage ball labels and train the detector on Modal."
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
    training = ball_labels_commands.add_parser(
        "round",
        help=(
            "Fine-tune a ball model on Modal, pick the epoch and threshold on validation clips, "
            "and score both views on a held-out tournament."
        ),
    )
    training.add_argument(
        "--architecture",
        choices=("wasb-sbdt", "blurball", "tracknetv3"),
        default="wasb-sbdt",
        help=(
            "Fine-tune WASB-SBDT from its tennis checkpoint (default), BlurBall from its table "
            "tennis checkpoint, or TrackNetV3 from its badminton checkpoint."
        ),
    )
    _db_argument(training, repeat=True)
    training.add_argument("--test-tournament", required=True, help="Exact tournament name.")
    training.add_argument(
        "--exclude-tournament",
        help="Omit all videos of this tournament from the round. Use its exact name.",
    )
    training.add_argument(
        "--val-tournament",
        action="append",
        help=(
            "Validate on all videos of this tournament and train on the others, so epoch and "
            "threshold are chosen on footage training never saw. Repeat to validate across "
            "multiple tournaments by macro tournament F1. Use exact tournament names."
        ),
    )
    training.add_argument("--seed", type=int, help="Training seed (default: 294).")
    training.add_argument(
        "--decoys", action="store_true", help="Paste still-ball clusters into training windows."
    )
    training.add_argument(
        "--score-decoys",
        action="store_true",
        help="Also score both checkpoints with a fixed cluster in each held-out clip.",
    )
    training.add_argument(
        "--blank-scoreboards",
        type=Path,
        metavar="BOXES",
        help=(
            "Paint over each video's scoreboard in training and scoring. BOXES is a JSON file "
            "with one hand-drawn box per video."
        ),
    )
    from pb_tokei.cloud.ball_round import LOSSES, LR_SCHEDULES, RoundOptions

    training.add_argument(
        "--epochs",
        type=int,
        default=RoundOptions.epochs,
        help=f"Maximum fine-tuning epochs (default: {RoundOptions.epochs}).",
    )
    training.add_argument(
        "--loss",
        choices=LOSSES,
        default=RoundOptions.loss,
        help=(
            "Heatmap training loss: bce (weighted BCE, default) or wbce (TrackNetV3's "
            "focal-style weighted BCE)."
        ),
    )
    training.add_argument(
        "--sigma",
        type=float,
        default=RoundOptions.sigma_px,
        help=(
            "Gaussian target standard deviation in 512x288 input pixels "
            f"(default: {RoundOptions.sigma_px})."
        ),
    )
    training.add_argument(
        "--augment",
        action="store_true",
        help=(
            "Apply window-consistent horizontal flip, random crop/zoom, and photometric jitter "
            "during training."
        ),
    )
    training.add_argument(
        "--lr-schedule",
        choices=LR_SCHEDULES,
        default=RoundOptions.lr_schedule,
        help=(
            "Learning-rate schedule: constant (default) or cosine (1-epoch linear warmup with "
            "cosine decay)."
        ),
    )
    training.add_argument(
        "--event-zone-weight",
        type=float,
        default=RoundOptions.event_zone_weight,
        help=(
            "Loss multiplier (>= 1.0) for supervised frames within ±3f of checked contact/bounce "
            f"marks (default: {RoundOptions.event_zone_weight})."
        ),
    )
    training.add_argument(
        "--half-rate",
        action="store_true",
        help=(
            "Also train on every second frame, as 30 fps footage shows the ball. Doubles the "
            "training frames."
        ),
    )
    training.add_argument(
        "--hidden-penalty",
        action="store_true",
        help=(
            "Also train on frames where the ball is hidden, as having no ball anywhere but near "
            "where it must be. Without this they teach nothing."
        ),
    )
    mode = training.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="Show frame counts and GPU estimate.")
    mode.add_argument("--resume", action="store_true", help="Fetch the last submitted round.")
    training.set_defaults(handler=_ball_labels_round)
    bases = ball_labels_commands.add_parser(
        "fetch-base",
        help=(
            "Copy BlurBall's or TrackNetV3's published checkpoints into private R2 (Modal, no "
            "GPU) and check they load."
        ),
    )
    bases.add_argument("architecture", choices=("blurball", "tracknetv3"))
    bases.add_argument(
        "--file",
        type=Path,
        action="append",
        default=[],
        help="A copy of a published checkpoint downloaded by hand. Repeat for each file.",
    )
    bases.add_argument("--dry-run", action="store_true", help="Say what would be fetched.")
    bases.set_defaults(handler=_ball_labels_fetch_base)
    diagnosis = ball_labels_commands.add_parser(
        "diagnose",
        help=(
            "Replay a round's checkpoint and its starting checkpoint on the held-out clips "
            "(Modal, once), then count errors by cause and compare solvers."
        ),
    )
    _db_argument(diagnosis, repeat=True)
    diagnosis.add_argument("--test-tournament", required=True, help="Exact tournament name.")
    diagnosis.add_argument("--checkpoint", required=True, help="The round's full sha256.")
    diagnosis.add_argument("--dry-run", action="store_true", help="Show the GPU estimate only.")
    diagnosis.set_defaults(handler=_ball_labels_diagnose)
    comparison = ball_labels_commands.add_parser(
        "compare",
        help=(
            "Compare the training settings, losses, weights and BatchNorm statistics of rounds "
            "that share a split (Modal, no GPU)."
        ),
    )
    _db_argument(comparison)
    comparison.add_argument(
        "--checkpoint",
        required=True,
        action="append",
        help="A round's full sha256. Repeat it for each round.",
    )
    comparison.set_defaults(handler=_ball_labels_compare)
    recheck = ball_labels_commands.add_parser(
        "recheck",
        help=(
            "Clear bulk-accepted labels on frames ball tracking now marks as Suspect Frames, so "
            "they are labelled by hand. Keyframes are never touched."
        ),
    )
    recheck.add_argument(
        "--dry-run", action="store_true", help="Report what would be cleared without clearing it."
    )
    _db_argument(recheck)
    recheck.set_defaults(handler=_ball_labels_recheck)
    audit = ball_labels_commands.add_parser(
        "audit",
        help=(
            "Summarize ball position frames, absent balance, event marks, hard-case tags, and "
            "data warnings across one or more Rally Logs sharing a ball labels file."
        ),
    )
    _db_argument(audit, repeat=True)
    audit.add_argument("--json", action="store_true", help="Print the audit summary as JSON.")
    audit.set_defaults(handler=_ball_labels_audit)

    ball_events = subparsers.add_parser(
        "ball-events", help="Evaluate detected ball events against labelled contacts and bounces."
    )
    ball_events_commands = ball_events.add_subparsers(dest="ball_events_command", required=True)
    eval_cmd = ball_events_commands.add_parser(
        "eval",
        help=(
            "Score detected ball events against the contact and bounce marks of checked Label "
            "Clips, or against Rally Log Shots, refusing Gold Set Matches."
        ),
    )
    eval_cmd.add_argument(
        "match_ids",
        nargs="*",
        help=(
            "Optional Match UUIDs in the Rally Log to evaluate "
            "(default: all eligible non-Gold-Set Matches)."
        ),
    )
    _db_argument(eval_cmd)
    eval_cmd.add_argument(
        "--tolerance",
        type=int,
        help="Score contacts and bounces within ±N frames (default: report both ±2 and ±5).",
    )
    eval_cmd.add_argument(
        "--ball-model",
        metavar="ID",
        help="Use this registered model's cached ball tracks without changing the chosen model.",
    )
    eval_cmd.add_argument(
        "--source",
        choices=("labels", "shots"),
        default="labels",
        help=(
            "Ground truth: Keyframe marks in Label Clips whose events are checked in Label ball "
            "(default), or Rally Log Shots, which also score hitters and landings."
        ),
    )
    eval_cmd.add_argument(
        "--oracle-tracks",
        action="store_true",
        help=(
            "Run event detection on ground-truth visible ball positions from finished checked "
            "Label Clips instead of a ball model's cached tracks."
        ),
    )
    eval_cmd.add_argument(
        "--debug-misses",
        action="store_true",
        help=(
            "Print per-frame ball kinematics and player proximity for every rule-missed event "
            "and unmatched false positive."
        ),
    )
    eval_cmd.set_defaults(handler=_ball_events_eval)
    train_events = ball_events_commands.add_parser(
        "train",
        help=(
            "Train the contact and bounce network on Modal from checked Label Clips, and compare "
            "it with the event rules on tournaments it never saw. Leaves out the test video."
        ),
    )
    _db_argument(train_events, repeat=True)
    train_events.add_argument(
        "--ball-model",
        metavar="ID",
        help="Train on this registered model's cached ball tracks (default: the chosen model).",
    )
    train_events.add_argument(
        "--images",
        action="store_true",
        help="Train the network that also sees a small picture around the ball (needs a GPU).",
    )
    train_events.add_argument(
        "--dry-run",
        action="store_true",
        help="Print the clips, what still needs tracking and the estimated cost, then stop.",
    )
    train_events.add_argument(
        "--drafts",
        action="store_true",
        help="With --dry-run, also count clips whose events aren't checked yet.",
    )
    train_events.set_defaults(handler=_ball_events_train)
    publish_events = ball_events_commands.add_parser(
        "publish-model",
        help=(
            "Join the networks of a path round and an image round into one event model, and "
            "upload its weights to R2 for the cloud worker."
        ),
    )
    publish_events.add_argument(
        "path_round", type=Path, help="Folder of a `ball-events train` round."
    )
    publish_events.add_argument(
        "image_round", type=Path, help="Folder of a `ball-events train --images` round."
    )
    publish_events.add_argument(
        "--dry-run", action="store_true", help="Print the weights' sha256 and size, then stop."
    )
    publish_events.set_defaults(handler=_ball_events_publish_model)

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
    ball_check = cloud_commands.add_parser(
        "ball-check",
        help="Find the ball in one short range on the cloud worker with each ball model given, "
        "and compare the models. Runs nothing on this machine.",
    )
    ball_check.add_argument("video", type=Path, help="A converted (.60fps.mp4) video.")
    ball_check.add_argument("--start", type=int, required=True, help="First frame of the range.")
    ball_check.add_argument("--end", type=int, required=True, help="Last frame of the range.")
    ball_check.add_argument(
        "--ball-model",
        action="append",
        metavar="ID",
        help="A registered ball model; repeat to compare several (default: the chosen model, "
        "and the default model if that differs).",
    )
    ball_check.set_defaults(handler=_cloud_ball_check)

    dev = subparsers.add_parser("dev", help="Maintain this development checkout.")
    dev_commands = dev.add_subparsers(dest="dev_command", required=True)
    update = dev_commands.add_parser(
        "update", help="Install web and desktop dependencies and rebuild a stale front end."
    )
    update.set_defaults(handler=_run_dev_update)
    dev_commands.add_parser(
        "move-databases",
        help="Move the checkout's root-level databases into databases/ after closing the app.",
    ).set_defaults(handler=_run_move_databases)
    return parser


def _db_argument(parser: argparse.ArgumentParser, *, repeat: bool = False) -> None:
    parser.add_argument(
        "--db",
        type=Path,
        default=None,
        action="append" if repeat else "store",
        help=(
            "Path to the Rally Log DuckDB file "
            "(default: last opened in annotate, then "
            f"{DATABASE_DIR_NAME}/{DEFAULT_DB_PATH} in a checkout or {DEFAULT_DB_PATH})."
            + (
                " Repeat it to pool Rally Logs that share one ball labels file; the first one "
                "keeps the round cache."
                if repeat
                else ""
            )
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
    if args.command == "ball-model":
        return args.handler(args)
    if args.command == "ball-events":
        return args.handler(args, parser=parser)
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
            rally_log_workspace(db_path) / DEFAULT_FOOTAGE_DIR
            if args.footage_dir is None
            else args.footage_dir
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
        converted = playable_path_for(roster.video.path)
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


def _ball_labels_round(args: argparse.Namespace) -> int:
    from pb_tokei.cloud.ball_round import RoundOptions, load_scoreboards
    from pb_tokei.cloud.modal_training import run

    def command(dbs: list[Path]) -> None:
        boxes = args.blank_scoreboards
        val_tournaments = tuple(args.val_tournament or ())
        options = RoundOptions(
            exclude_tournament=args.exclude_tournament,
            val_tournaments=val_tournaments,
            seed=RoundOptions.seed if args.seed is None else args.seed,
            decoys=args.decoys,
            score_decoys=args.score_decoys,
            scoreboards=None if boxes is None else load_scoreboards(boxes),
            architecture=args.architecture,
            epochs=args.epochs,
            loss=args.loss,
            sigma_px=args.sigma,
            augment=args.augment,
            lr_schedule=args.lr_schedule,
            event_zone_weight=args.event_zone_weight,
            half_rate=args.half_rate,
            hidden_penalty=args.hidden_penalty,
        )
        run(dbs, args.test_tournament, options, dry_run=args.dry_run, resume=args.resume)

    return _ball_training(args, command)


def _ball_labels_fetch_base(args: argparse.Namespace) -> int:
    from pb_tokei.cloud.modal_training import fetch_bases

    try:
        fetch_bases(args.architecture, dry_run=args.dry_run, files=args.file)
    except (ValueError, RuntimeError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    return 0


def _ball_labels_diagnose(args: argparse.Namespace) -> int:
    from pb_tokei.cloud.modal_training import diagnose_round

    return _ball_training(
        args,
        lambda dbs: diagnose_round(
            dbs, args.test_tournament, args.checkpoint, dry_run=args.dry_run
        ),
    )


def _ball_labels_compare(args: argparse.Namespace) -> int:
    from pb_tokei.cloud.modal_training import compare_rounds

    return _ball_training(args, lambda dbs: compare_rounds(dbs[0], args.checkpoint))


def _ball_labels_audit(args: argparse.Namespace) -> int:
    import json

    from pb_tokei.ball_audit import audit_ball_labels, audit_to_dict, format_ball_audit

    def command(dbs: list[Path]) -> None:
        audit = audit_ball_labels(dbs)
        if args.json:
            print(json.dumps(audit_to_dict(audit), indent=2))
        else:
            print(format_ball_audit(audit))

    return _ball_training(args, command)


def _ball_training(args: argparse.Namespace, command: Callable[[list[Path]], None]) -> int:
    import sqlite3

    requested = args.db if isinstance(args.db, list) else [args.db]
    db_paths = [_resolve_cli_db(path) for path in requested]
    if None in db_paths:
        return 1
    try:
        command([path for path in db_paths if path is not None])
    except (duckdb.Error, sqlite3.Error, OSError, ValueError, RuntimeError) as exc:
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
        plan_export,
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
            gold_set_videos = log.gold_set_videos()
        with BallLabelStore.open(labels_path) as store:
            clips = {sha256: store.clips(sha256) for sha256 in store.videos()}
            test_video = store.test_video()
    except (duckdb.Error, sqlite3.Error, NewerBallLabelsError, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    footage = {s.source_video_sha256: s for s in summaries if s.source_video is not None}

    def video_for(sha256: str) -> ExportVideo | None:
        summary = footage.get(sha256)
        return None if summary is None else _export_video(summary, db_path)

    plan = plan_export(clips, gold_set_videos, video_for, test_video)
    for skipped, why in (
        (plan.gold_set, "it belongs to a Gold Set Match"),
        (plan.no_video, "no Match has it as converted footage"),
    ):
        for sha256, count in skipped.items():
            print(
                f"Skipped {_clips(count, 'finished ')} of video {sha256[:12]}: {why}",
                file=sys.stderr,
            )
    if plan.unfinished:
        print(f"Skipped {_clips(plan.unfinished, 'unfinished ')}", file=sys.stderr)
    try:
        exported = export_clips(args.out_dir, plan.clips)
    except OSError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    print(f"Exported {_clips(len(exported))} to {args.out_dir}")
    return 0


def _ball_model(override: str | None = None) -> str | None:
    """`override` if given, else the chosen ball model, once it is registered. Prints why not and
    returns None otherwise."""
    from pb_tokei.vision_tasks.ball import (
        UnknownBallModelError,
        active_ball_model,
        check_ball_model,
    )

    try:
        return active_ball_model() if override is None else check_ball_model(override)
    except (UnknownBallModelError, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return None


def _ball_model_list(_args: argparse.Namespace) -> int:
    from pb_tokei.vision_tasks.ball import BALL_WEIGHTS, DEFAULT_BALL_MODEL_ID

    active = _ball_model()
    for model, weights in sorted(BALL_WEIGHTS.items()):
        marks = [
            m
            for m, on in (("chosen", model == active), ("default", model == DEFAULT_BALL_MODEL_ID))
            if on
        ]
        note = f" ({', '.join(marks)})" if marks else ""
        print(f"{'*' if model == active else ' '} {model}  threshold {weights.threshold:.2f}{note}")
    return 0 if active is not None else 1


def _ball_model_use(args: argparse.Namespace) -> int:
    from pb_tokei.vision_tasks.ball import UnknownBallModelError, use_ball_model

    try:
        use_ball_model(args.model)
    except UnknownBallModelError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    except OSError as exc:
        print(f"error: Could not save the ball model choice: {exc}", file=sys.stderr)
        return 1
    print(f"Ball model: {args.model}")
    return 0


def _ball_labels_recheck(args: argparse.Namespace) -> int:
    """Clears bulk-accepted labels that `pb_tokei.ball_suspects.recheck` finds doubted."""
    import sqlite3
    from collections import Counter

    from pb_tokei.ball_labels import (
        BallLabelStore,
        LabelSource,
        NewerBallLabelsError,
        default_ball_labels_path,
    )
    from pb_tokei.ball_suspects import recheck
    from pb_tokei.ball_tracking import BallTrackingCache, default_ball_cache_dir
    from pb_tokei.vision_tasks.ball import BALL

    db_path = _resolve_cli_db(args.db)
    if db_path is None:
        return 1
    labels_path = default_ball_labels_path(db_path)
    if not labels_path.is_file():
        print(f"error: No ball labels beside the Rally Log ({labels_path})", file=sys.stderr)
        return 1
    model = _ball_model()
    if model is None:
        return 1
    cache = BallTrackingCache(default_ball_cache_dir(db_path), model=model)
    cleared = checked = 0
    try:
        with RallyLog.open(db_path) as log:
            summaries = log.list_matches()
        segments: dict[str, list[PlaySegment]] = {}
        names: dict[str, list[str]] = {}
        for summary in summaries:
            if (sha256 := summary.source_video_sha256) is not None:
                segments.setdefault(sha256, []).extend(summary.play_segments)
                names.setdefault(sha256, []).append(
                    f"{summary.tournament}: {' / '.join(summary.team_a)} vs "
                    f"{' / '.join(summary.team_b)}"
                )
        with BallLabelStore.open(labels_path) as store:
            clips = {sha256: store.clips(sha256) for sha256 in store.videos()}
            for result in recheck(clips, segments, cache.get, cache.models[BALL]):
                checked += 1
                if not result.failing:
                    continue
                labelled, sha256 = result.labelled, result.video_sha256
                clip = labelled.clip
                video = " / ".join(names.get(sha256, [f"video {sha256[:12]}"]))
                bulk = sum(1 for lb in labelled.labels if lb.source is LabelSource.BULK_ACCEPTED)
                reasons = Counter(r for rs in result.failing.values() for r in rs)
                print(
                    f"{video}, {clip.camera_view.value} clip {clip.start_frame}-"
                    f"{clip.end_frame}: {len(result.failing)} of {bulk} bulk-accepted labels "
                    f"fail ({', '.join(f'{r.value} {n}' for r, n in sorted(reasons.items()))})"
                )
                cleared += len(result.failing)
                if not args.dry_run:
                    store.put_labels(sha256, dict.fromkeys(result.failing))
    except (duckdb.Error, sqlite3.Error, NewerBallLabelsError, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    verb = "Would clear" if args.dry_run else "Cleared"
    print(f"{verb} {cleared} bulk-accepted labels across {_clips(checked)} rechecked")
    return 0


def _clips(count: int, kind: str = "") -> str:
    return f"{count} {kind}Label Clip{'s' if count != 1 else ''}"


def _export_video(summary: MatchSummary, db_path: Path) -> ExportVideo | None:
    """The Match's converted video and its frame size, or None if it can't be read."""
    import cv2

    from pb_tokei.ball_labels import ExportVideo
    from pb_tokei.rally_log import resolve_video_path

    assert summary.source_video is not None
    video_path = playable_path_for(resolve_video_path(summary.source_video.path, db_path))
    if not video_path.is_file():
        return None
    cap = cv2.VideoCapture(str(video_path))
    try:
        if not cap.isOpened():
            return None
        width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
        height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    finally:
        cap.release()
    if width <= 0 or height <= 0:
        return None
    return ExportVideo(video_path.resolve(), width, height)


@dataclass(frozen=True)
class _EvalMatchInputs:
    summary: MatchSummary
    video_path: Path | None
    sha256: str | None
    roster: MatchRoster
    segments: tuple[PlaySegment, ...]
    calibrations: tuple[Calibration, ...]
    anchors: tuple[PlayerAnchor, ...]
    team_ends: tuple[TeamEnd, ...]
    games: tuple[Game, ...]
    clips: tuple[LabelledClip, ...] = ()
    """The video's Label Clips whose events are checked, for `--source labels`."""


def _ball_events_train(
    args: argparse.Namespace, *, parser: argparse.ArgumentParser | None = None
) -> int:
    from pb_tokei.cloud.event_options import DEFAULT_OPTIONS, ImageOptions
    from pb_tokei.cloud.modal_events import run

    options = ImageOptions() if args.images else DEFAULT_OPTIONS
    model = _ball_model(args.ball_model)
    if model is None:
        return 1
    return _ball_training(
        args, lambda dbs: run(dbs, model, options, dry_run=args.dry_run, drafts=args.drafts)
    )


def _ball_events_publish_model(
    args: argparse.Namespace, *, parser: argparse.ArgumentParser | None = None
) -> int:
    from pb_tokei.cloud.r2 import R2ConfigError, R2ObjectStore, R2SettingsError
    from pb_tokei.vision_tasks.ball_events import EVENT_MODELS, event_weights_key
    from pb_tokei.vision_tasks.event_networks import bundle_weights

    rounds = []
    for folder in (args.path_round, args.image_round):
        files = sorted(folder.glob("weights-*.pth"))
        if not files:
            print(f"No weights-*.pth in {folder}", file=sys.stderr)
            return 1
        rounds.append([file.read_bytes() for file in files])
    data = bundle_weights(*rounds)
    sha256 = hashlib.sha256(data).hexdigest()
    key = event_weights_key(sha256)
    pinned = [model for model, spec in EVENT_MODELS.items() if spec.sha256 == sha256]
    print(f"{key}  {len(data) / 1e6:.1f} MB")
    print(
        f"Pinned as {pinned[0]}" if pinned else "No event model in this version pins these weights"
    )
    if args.dry_run:
        return 0
    try:
        store = R2ObjectStore.from_settings()
    except (R2ConfigError, R2SettingsError) as exc:
        print(f"Set up Cloud storage in Settings first. {exc}".strip(), file=sys.stderr)
        return 1
    if store.exists(key):
        print("Already uploaded")
        return 0
    store.put(key, data)
    print("Uploaded")
    return 0


def _ball_events_eval(args: argparse.Namespace, *, parser: argparse.ArgumentParser) -> int:
    if args.tolerance is not None and args.tolerance < 0:
        parser.error(f"--tolerance must be a non-negative integer, got {args.tolerance}")
    if args.oracle_tracks and args.ball_model is not None:
        parser.error("--oracle-tracks cannot be combined with --ball-model")
    if args.oracle_tracks and args.source != "labels":
        parser.error("--oracle-tracks requires --source labels")

    requested_ids: list[MatchId] = []
    seen_ids: set[MatchId] = set()
    for raw_id in args.match_ids:
        try:
            mid = MatchId(UUID(raw_id))
        except ValueError:
            parser.error(f"Invalid match UUID: {raw_id}")
        if mid not in seen_ids:
            seen_ids.add(mid)
            requested_ids.append(mid)

    db_path = _resolve_cli_db(args.db)
    if db_path is None:
        return 1

    from pb_tokei.ball_events import (
        detect_ball_events,
        evaluable_track_frames,
        format_clip_coverage,
        format_evaluation,
        format_miss_diagnostics,
        merge_evaluations,
        oracle_solved_segment,
    )
    from pb_tokei.ball_labels import default_ball_labels_path
    from pb_tokei.ball_tracking import (
        BallTrackingCache,
        SolvedBallSegment,
        default_ball_cache_dir,
    )
    from pb_tokei.camera_motion import CameraMotionCache, default_cache_dir
    from pb_tokei.player_tracking import (
        MatchPlayerTracking,
        PlayerTrackingCache,
        default_player_cache_dir,
    )
    from pb_tokei.player_vision import PlayerTrackingError
    from pb_tokei.rally_log import resolve_video_path
    from pb_tokei.repeated_frames import RepeatedFramesCache, default_repeated_frames_dir

    def resolve_converted_path(summary: MatchSummary) -> Path | None:
        if summary.source_video is None:
            return None
        candidate = playable_path_for(resolve_video_path(summary.source_video.path, db_path))
        return candidate if candidate.is_file() else None

    eligible: list[_EvalMatchInputs] = []
    refused_count = 0
    try:
        with RallyLog.open(db_path) as log:
            all_summaries = log.list_matches()
            if requested_ids:
                summaries: list[MatchSummary] = []
                for mid in requested_ids:
                    try:
                        summaries.append(log.get_match_summary(mid))
                    except KeyError, MatchNotFound:
                        print(f"error: Match not found in {db_path}: {mid}", file=sys.stderr)
                        return 1
            else:
                summaries = all_summaries

            gold_set_videos = set(log.gold_set_videos())
            for s in all_summaries:
                if s.gold_set and s.source_video_sha256 is None:
                    g_path = resolve_converted_path(s)
                    if g_path is not None:
                        gold_set_videos.add(video_sha256(g_path))

            candidates: list[tuple[MatchSummary, Path | None, str | None]] = []
            explicit_refusals: list[tuple[MatchId, str]] = []
            for summary in summaries:
                reason: str | None = None
                video_path: Path | None = None
                live_sha256: str | None = None
                if summary.gold_set:
                    reason = "it is in the Gold Set"
                elif (
                    summary.source_video_sha256 is not None
                    and summary.source_video_sha256 in gold_set_videos
                ):
                    reason = "its converted video belongs to a Gold Set Match"
                else:
                    video_path = resolve_converted_path(summary)
                    if video_path is not None:
                        live_sha256 = video_sha256(video_path)
                        if live_sha256 in gold_set_videos:
                            reason = "its converted video belongs to a Gold Set Match"

                if reason is not None:
                    if requested_ids:
                        explicit_refusals.append((summary.id, reason))
                    else:
                        refused_count += 1
                        print(
                            f"Refused Gold Set Match {summary.id}: {reason}",
                            file=sys.stderr,
                        )
                    continue

                sha256 = live_sha256 if live_sha256 is not None else summary.source_video_sha256
                candidates.append((summary, video_path, sha256))

            if explicit_refusals:
                for mid, reason in explicit_refusals:
                    print(
                        f"error: Refused Gold Set Match {mid}: {reason}; "
                        "Gold Set Matches are refused",
                        file=sys.stderr,
                    )
                return 1

            if not candidates:
                if refused_count > 0:
                    noun = "Match" if refused_count == 1 else "Matches"
                    print(
                        f"error: No eligible Matches to evaluate "
                        f"({refused_count} Gold Set {noun} refused)",
                        file=sys.stderr,
                    )
                else:
                    print(f"error: No Matches found in {db_path}", file=sys.stderr)
                return 1

            for summary, video_path, sha256 in candidates:
                eligible.append(
                    _EvalMatchInputs(
                        summary=summary,
                        video_path=video_path,
                        sha256=sha256,
                        roster=log.get_match_roster(summary.id),
                        segments=log.get_play_segments(summary.id),
                        calibrations=log.get_calibrations(summary.id),
                        anchors=log.get_player_anchors(summary.id),
                        team_ends=log.get_team_ends(summary.id),
                        games=log.get_games(summary.id),
                    )
                )
    except (duckdb.Error, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    source = _eval_source(args.source)
    skipped_events_only = 0
    skipped_unfinished = 0
    if source is _LABELS_SOURCE:
        try:
            eligible = _with_checked_clips(eligible, default_ball_labels_path(db_path))
        except (ValueError, OSError) as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 1
        coverage = [clip for item in eligible for clip in item.clips]
        if not any(clip.clip.camera_view is CameraView.MAIN for clip in coverage):
            print(
                "error: No Main View Label Clips with their events checked. Mark contacts and "
                "bounces on Keyframes in Label ball and check each clip's events.",
                file=sys.stderr,
            )
            return 1
        if args.oracle_tracks:
            filtered: list[_EvalMatchInputs] = []
            for item in eligible:
                kept: list[LabelledClip] = []
                for clip in item.clips:
                    if clip.clip.camera_view is not CameraView.MAIN:
                        kept.append(clip)
                    elif clip.events_only:
                        skipped_events_only += 1
                    elif not clip.finished:
                        skipped_unfinished += 1
                    else:
                        kept.append(clip)
                filtered.append(replace(item, clips=tuple(kept)))
            eligible = filtered
            if not any(
                clip.clip.camera_view is CameraView.MAIN for item in eligible for clip in item.clips
            ):
                print(
                    "error: No finished checked Main View Label Clips with ball positions for "
                    "--oracle-tracks (events-only and unfinished clips have no full ball "
                    "trajectory).",
                    file=sys.stderr,
                )
                return 1

    motion_cache = CameraMotionCache(default_cache_dir(db_path))
    player_cache = PlayerTrackingCache(default_player_cache_dir(db_path))
    repeated_cache = RepeatedFramesCache(default_repeated_frames_dir(db_path))
    model: str | None = None
    ball_cache: BallTrackingCache | None = None
    if not args.oracle_tracks:
        model = _ball_model(args.ball_model)
        if model is None:
            return 1
        ball_cache = BallTrackingCache(default_ball_cache_dir(db_path), model=model)

    tolerances = (2, CONTACT_EVAL_TOLERANCE_FRAMES) if args.tolerance is None else (args.tolerance,)
    evaluations: dict[int, list[BallEventsEvaluation]] = {t: [] for t in tolerances}
    debug_sections: list[str] = []
    try:
        for item in eligible:
            spans = source.spans(item)
            segments = [
                seg
                for seg in item.segments
                if seg.camera_view is CameraView.MAIN
                and any(start <= seg.end_frame and end >= seg.start_frame for start, end in spans)
            ]
            if source.refuses_incomplete_inputs:
                uncovered = _uncovered_spans(spans, segments)
                if uncovered:
                    raise ValueError(
                        f"Outside Main View Play Segments on Match {item.summary.id}: "
                        f"{source.scored} at frames {_format_spans(uncovered)}. "
                        "Extend the Play Segments to cover them before scoring."
                    )
            if not segments:
                continue
            if ball_cache is not None and (
                item.sha256 is None or any(not ball_cache.has(item.sha256, seg) for seg in segments)
            ):
                raise ValueError(
                    f"Missing ball tracking for {model} on Match {item.summary.id}. "
                    f"Track all Main View segments with {source.scored} before comparing models."
                )

            inputs, reg_map, motion = player_cache.resolve_layer2_inputs(
                item.video_path,
                item.sha256,
                item.roster,
                item.segments,
                item.calibrations,
                motion_cache,
                item.anchors,
                item.team_ends,
            )
            if source.refuses_incomplete_inputs:
                untracked = [
                    (seg.start_frame, seg.end_frame)
                    for seg in segments
                    if (seg.start_frame, seg.end_frame) not in inputs.layer1_segments
                ]
                if untracked:
                    raise ValueError(
                        f"Missing Player Tracking on Match {item.summary.id} for Main View Play "
                        f"Segments at frames {_format_spans(untracked)}. Contacts need a Player "
                        "near the ball, so track Players there before scoring."
                    )
            player_tracking: MatchPlayerTracking | None = None
            player_layer2_key: str | None = None
            if inputs.layer1_segments or item.anchors:
                player_tracking = player_cache.load_or_solve(
                    item.sha256,
                    item.roster,
                    item.segments,
                    item.calibrations,
                    inputs.court_mapping,
                    motion,
                    item.anchors,
                    item.team_ends,
                )
                player_layer2_key = inputs.key

            repeats = repeated_cache.in_segments(item.video_path, item.sha256, segments)
            repeated_frames = frozenset[int]().union(*repeats.values())

            tracked_frames: set[int] = set()
            evaluable_frames: set[int] = set()
            match_events: list[BallEvent] = []
            match_solved: list[SolvedBallSegment] = []
            if args.oracle_tracks:
                for labelled in item.clips:
                    if labelled.clip.camera_view is not CameraView.MAIN:
                        continue
                    solved = oracle_solved_segment(labelled, inputs.court_mapping)
                    if args.debug_misses:
                        match_solved.append(solved)
                    tracked_frames.update(
                        frame
                        for frame, point in enumerate(solved.points, solved.start_frame)
                        if point is not None
                    )
                    evaluable_frames.update(evaluable_track_frames(solved, repeated_frames))
                    solved_events = detect_ball_events(
                        solved, player_tracking=player_tracking, repeated_frames=repeated_frames
                    )
                    match_events.extend(solved_events.events)
            else:
                assert ball_cache is not None
                assert item.sha256 is not None
                for seg in segments:
                    solved = ball_cache.load_or_solve_segment(
                        item.sha256,
                        seg,
                        item.calibrations,
                        motion,
                        reg_map,
                        video_path=item.video_path,
                    )
                    if solved is None:
                        raise ValueError(
                            f"Cannot read {model} tracking for Match {item.summary.id} "
                            f"at frame {seg.start_frame}"
                        )
                    if args.debug_misses:
                        match_solved.append(solved)
                    tracked_frames.update(
                        frame
                        for frame, point in enumerate(solved.points, solved.start_frame)
                        if point is not None
                    )
                    evaluable_frames.update(evaluable_track_frames(solved, repeated_frames))
                    solved_events = ball_cache.load_or_detect_events(
                        item.sha256,
                        seg,
                        item.calibrations,
                        motion,
                        reg_map,
                        player_tracking=player_tracking,
                        player_layer2_key=player_layer2_key,
                        solved_ball=solved,
                        repeated_frames=repeats[seg],
                    )
                    if solved_events is None:
                        raise ValueError(
                            f"Cannot load events for Match {item.summary.id} at frame "
                            f"{seg.start_frame}"
                        )
                    match_events.extend(solved_events.events)

            for tolerance, results in evaluations.items():
                ev = source.evaluate(
                    item, segments, match_events, tracked_frames, evaluable_frames, tolerance
                )
                results.append(ev)
                if args.debug_misses and tolerance == tolerances[0]:
                    diag = format_miss_diagnostics(
                        ev, match_solved, player_tracking, repeated_frames
                    )
                    if diag:
                        debug_sections.append(diag)
    except (PlayerTrackingError, OSError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    if not any(result.units for results in evaluations.values() for result in results):
        print(f"error: No scorable {source.missing}", file=sys.stderr)
        return 1

    if args.oracle_tracks:
        print("Ball tracks: oracle (ground-truth visible ball labels)")
        if skipped_events_only or skipped_unfinished:
            print(
                "Skipped checked Main View clips without full ball positions: "
                f"{skipped_events_only} events-only, {skipped_unfinished} unfinished"
            )
    else:
        print(f"Ball model: {model}")
    if source is _LABELS_SOURCE:
        print(format_clip_coverage([clip for item in eligible for clip in item.clips]))
    for tolerance, results in evaluations.items():
        merged = merge_evaluations(results, tolerance_frames=tolerance, unit=source.unit)
        print(format_evaluation(merged, refused_gold_set=refused_count))
    if args.debug_misses and debug_sections:
        print(f"Debug miss & FP kinematics (±{tolerances[0]} frames):")
        for section in debug_sections:
            print(section)
    return 0


@dataclass(frozen=True)
class _EvalSource:
    """Where `ball-events eval` takes its ground truth from: the spans of each Match it scores,
    how it names them in errors, and the evaluator and unit it reports."""

    unit: EvaluationUnit
    scored: str
    """What ball tracking must cover, for the missing-tracking error."""
    missing: str
    """What there was none of, when nothing scored."""
    spans: Callable[[_EvalMatchInputs], list[tuple[int, int]]]
    evaluate: Callable[
        [_EvalMatchInputs, list[PlaySegment], list[BallEvent], set[int], set[int], int],
        BallEventsEvaluation,
    ]
    refuses_incomplete_inputs: bool = False
    """Whether to refuse spans outside Play Segments and segments without Player Tracking, which
    would otherwise drop out of the score or count every contact as missed."""


def _uncovered_spans(
    spans: Sequence[tuple[int, int]], segments: Sequence[PlaySegment]
) -> list[tuple[int, int]]:
    """The spans with any frame outside every segment. Adjacent segments cover a span together."""
    ordered = sorted(segments, key=lambda seg: seg.start_frame)
    uncovered: list[tuple[int, int]] = []
    for start, end in spans:
        frame = start
        for seg in ordered:
            if seg.start_frame <= frame <= seg.end_frame:
                frame = seg.end_frame + 1
        if frame <= end:
            uncovered.append((start, end))
    return uncovered


def _format_spans(spans: Sequence[tuple[int, int]], limit: int = 5) -> str:
    shown = ", ".join(f"{start}–{end}" for start, end in spans[:limit])
    return f"{shown} and {len(spans) - limit} more" if len(spans) > limit else shown


def _clip_spans(item: _EvalMatchInputs) -> list[tuple[int, int]]:
    from pb_tokei.rally_log import CameraView

    return [
        (c.clip.start_frame, c.clip.end_frame)
        for c in item.clips
        if c.clip.camera_view is CameraView.MAIN
    ]


def _rally_spans(item: _EvalMatchInputs) -> list[tuple[int, int]]:
    return [
        (rally.start_frame, rally.end_frame)
        for game in item.games
        for rally in game.rallies
        if rally.shots and rally.start_frame is not None and rally.end_frame is not None
    ]


def _evaluate_clips(
    item: _EvalMatchInputs,
    segments: list[PlaySegment],
    events: list[BallEvent],
    tracked_frames: set[int],
    evaluable_frames: set[int],
    tolerance: int,
) -> BallEventsEvaluation:
    from pb_tokei.ball_events import evaluate_label_clips

    return evaluate_label_clips(
        item.clips,
        segments,
        events,
        tracked_frames=tracked_frames,
        evaluable_frames=evaluable_frames,
        match_id=item.summary.id,
        tolerance_frames=tolerance,
    )


def _evaluate_rallies(
    item: _EvalMatchInputs,
    segments: list[PlaySegment],
    events: list[BallEvent],
    tracked_frames: set[int],
    evaluable_frames: set[int],
    tolerance: int,
) -> BallEventsEvaluation:
    from pb_tokei.ball_events import evaluate_match_ball_events

    return evaluate_match_ball_events(
        item.games,
        segments,
        events,
        tracked_frames=tracked_frames,
        evaluable_frames=evaluable_frames,
        match_id=item.summary.id,
        tolerance_frames=tolerance,
    )


_LABELS_SOURCE = _EvalSource(
    EvaluationUnit.LABEL_CLIPS,
    scored="checked Main View Label Clips",
    missing="checked Main View Label Clips inside Main View Play Segments",
    spans=_clip_spans,
    evaluate=_evaluate_clips,
    refuses_incomplete_inputs=True,
)
_SHOTS_SOURCE = _EvalSource(
    EvaluationUnit.RALLIES,
    scored="annotated Rallies",
    missing="Main View Shots in bounded Rallies",
    spans=_rally_spans,
    evaluate=_evaluate_rallies,
)


def _eval_source(name: str) -> _EvalSource:
    """`--source`: `labels` (Keyframe marks in checked Label Clips) or `shots`."""
    return _LABELS_SOURCE if name == "labels" else _SHOTS_SOURCE


def _with_checked_clips(
    eligible: Sequence[_EvalMatchInputs], labels_path: Path
) -> list[_EvalMatchInputs]:
    """Each Match with its video's Label Clips whose events are checked. A video shared by two
    Matches is scored once, with the first. Raises `ValueError` for a labels file this
    pb-tokei can't read."""
    import sqlite3

    from pb_tokei.ball_labels import BallLabelStore, NewerBallLabelsError
    from pb_tokei.database_paths import existing_database_path

    if not existing_database_path(labels_path).is_file():
        return list(eligible)
    seen: set[str] = set()
    try:
        with BallLabelStore.open(labels_path) as store:
            result = []
            for item in eligible:
                clips: tuple[LabelledClip, ...] = ()
                if item.sha256 is not None and item.sha256 not in seen:
                    seen.add(item.sha256)
                    clips = tuple(c for c in store.clips(item.sha256) if c.events_checked)
                result.append(replace(item, clips=clips))
    except (NewerBallLabelsError, sqlite3.Error) as exc:
        raise ValueError(f"Cannot read {labels_path}: {exc}") from exc
    return result


def _run_track(
    args: argparse.Namespace,
    *,
    parser: argparse.ArgumentParser,
    backend: VisionBackend | None = None,
    ball_backend: BallBackend | None = None,
) -> int:
    from pb_tokei.player_vision import PlayerTrackingError
    from pb_tokei.rally_log import MatchNotFound, resolve_video_path

    try:
        match_id = MatchId(UUID(args.match_id))
    except ValueError:
        parser.error(f"Invalid match UUID: {args.match_id}")
    if args.ball_model is not None and not args.ball:
        parser.error("--ball-model needs --ball")
    ball_model = _ball_model(args.ball_model) if args.ball else None
    if args.ball and ball_model is None:
        return 1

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
    video_path = playable_path_for(source_path)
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
        from pb_tokei.ball_tracking import BALL_TRACKABLE_VIEWS

        segments = tuple(s for s in segments if s.camera_view in BALL_TRACKABLE_VIEWS)
        if not segments:
            print(
                f"error: Match {match_id} has no Main View or Sideline View Play Segments",
                file=sys.stderr,
            )
            return 1

    progress_line = _CliProgressLine()
    try:
        # The recorded sha256 goes stale when the video is re-converted, so key on the file.
        sha256 = video_sha256(video_path)
        if sha256 != summary.source_video_sha256:
            with RallyLog.open(db_path) as log:
                log.set_match_video_sha256(match_id, sha256, expected_source=summary.source_video)
        if ball_model is not None:
            from pb_tokei.vision_tasks import ball as ball_task

            active_ball = (
                ball_backend
                if ball_backend is not None
                else ball_task.ball_backend(device=args.device, model=ball_model)
            )
            print(f"Ball model: {ball_model}", file=sys.stderr)
            print(f"Device: {active_ball.device.value.upper()}", file=sys.stderr)
            _track_ball(
                db_path, video_path, sha256, segments, active_ball, ball_model, progress_line
            )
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
    backend: AnyBallBackend,
    model: str,
    progress_line: _CliProgressLine,
) -> None:
    """Runs the `ball` Task Kind with `model` on each Play Segment not yet in the ball cache."""
    from pb_tokei.ball_tracking import BallTrackingCache, default_ball_cache_dir
    from pb_tokei.vision_tasks.worker import run_vision_task

    cache = BallTrackingCache(default_ball_cache_dir(db_path), model=model)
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


def _run_move_databases(*, run: CommandRunner | None) -> int:
    try:
        moved = move_project_databases(Path.cwd())
    except OSError as exc:
        print(f"error: {exc}", file=sys.stderr)
        for note in getattr(exc, "__notes__", ()):
            print(note, file=sys.stderr)
        return 1
    for path in moved:
        print(f"Moved {path.name} to {path}")
    if not moved:
        print("No databases in the project root to move.")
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


@contextmanager
def _cloud_run(prefix: str) -> Generator[tuple[R2ObjectStore, ComputePlatform, Path]]:
    """The R2 store, the deployed worker and a temporary clips directory for a manual cloud check.
    Raises `RuntimeError` when the deployed worker is missing or not this checkout's."""
    import tempfile

    from pb_tokei.cloud import modal_client
    from pb_tokei.cloud.r2 import R2ObjectStore
    from pb_tokei.vision_tasks.stored import worker_version

    deployed = modal_client.deployed_version()
    if deployed != worker_version():
        state = "not deployed" if deployed is None else "out of date"
        raise RuntimeError(f"The cloud worker is {state}. {_DEPLOY_HINT}")
    store = R2ObjectStore.from_settings()
    with tempfile.TemporaryDirectory(prefix=prefix) as clips:
        yield store, modal_client.ModalComputePlatform(store), Path(clips)


def _status(line: str) -> None:
    print(line, file=sys.stderr)


def _cloud_ball_check(args: argparse.Namespace, *, backend: VisionBackend | None = None) -> int:
    import cv2

    from pb_tokei.cloud.ball_check import AGREE_PX, agreement, run_ball_check
    from pb_tokei.vision_tasks.ball import DEFAULT_BALL_MODEL_ID, active_ball_model

    width = height = 0
    if args.video.is_file():
        capture = cv2.VideoCapture(str(args.video))
        if capture.isOpened():
            width = int(capture.get(cv2.CAP_PROP_FRAME_WIDTH))
            height = int(capture.get(cv2.CAP_PROP_FRAME_HEIGHT))
        capture.release()
    if not width or not height:
        print(f"error: Cannot read {args.video}", file=sys.stderr)
        return 1
    try:
        models = args.ball_model or list(
            dict.fromkeys([active_ball_model(), DEFAULT_BALL_MODEL_ID])
        )
        with _cloud_run("pb-tokei-ball-check-") as (store, platform, clips):
            runs = run_ball_check(
                args.video,
                args.start,
                args.end,
                models,
                store=store,
                platform=platform,
                clips_dir=clips,
                on_status=_status,
            )
    except (ValueError, RuntimeError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    frames = args.end - args.start + 1
    for run in runs:
        gpu = (
            "GPU time not reported"
            if run.gpu_seconds is None or run.cost_usd is None
            else f"{run.gpu_seconds:.1f} GPU-s on {run.device or 'GPU'} "
            f"({run.gpu_seconds / frames:.4f} s/frame, ${run.cost_usd:.4f})"
        )
        print(
            f"{run.model}: ball on {run.found}/{frames} frames ({run.found / frames:.1%}); "
            f"{run.seconds:.1f} s wall, {gpu}."
        )
    first = runs[0]
    for other in runs[1:]:
        a = agreement(first.points, other.points, width, height)
        print(
            f"{first.model} vs {other.model}: both found it on {a.both} frames, "
            f"{a.close} within {AGREE_PX:.0f} px, largest gap {a.largest_px:.1f} px."
        )
    return 0


def _cloud_smoke(args: argparse.Namespace, *, backend: VisionBackend | None = None) -> int:
    from pb_tokei.cloud.smoke import run_smoke

    try:
        with _cloud_run("pb-tokei-smoke-") as (store, platform, clips):
            result = run_smoke(
                args.video,
                args.start,
                args.end,
                store=store,
                platform=platform,
                clips_dir=clips,
                local_backend=backend,
                on_status=_status,
            )
    except (ValueError, RuntimeError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    c = result.comparison
    print(
        f"Cloud: {result.remote_seconds:.1f} s. Detections: {c.local} local, {c.remote} cloud, "
        f"{c.matched} matched ({c.match_rate:.1%}), largest box difference {c.max_box_error:.4f}."
    )
    print("PASS" if c.passed else "FAIL: the cloud and local detections differ.")
    return 0 if c.passed else 1
