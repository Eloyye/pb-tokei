"""Local coverage and data-health audit across one or more Rally Logs and `ball_labels.sqlite`.

Read-only: inspects DuckDB Rally Logs and their shared SQLite labels file to summarize position
frames, label sources, absent-frame balance, checked contact/bounce marks, hard-case tags, and
Gold Set / test-video status per tournament and Camera View.
"""

from __future__ import annotations

import sqlite3
from collections import Counter
from collections.abc import Mapping, Sequence
from contextlib import closing
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

import duckdb

from pb_tokei.ball_labels import (
    SCHEMA_VERSION,
    BallLabelStore,
    BallMark,
    HardCase,
    LabelledClip,
    LabelSource,
    LabelState,
    default_ball_labels_path,
)
from pb_tokei.rally_log import CameraView

LOW_ABSENT_FRACTION = 0.05
"""Warn when a tournament's finished position clips hold fewer than 5% absent frames."""


@dataclass
class _MutableViewAudit:
    finished_clips: int = 0
    unfinished_clips: int = 0
    finished_frames: int = 0
    visible: int = 0
    occluded: int = 0
    absent: int = 0
    keyframes_changed: int = 0
    keyframes_confirmed: int = 0
    interpolated: int = 0
    bulk_accepted: int = 0
    checked_clips: int = 0
    checked_events_only_clips: int = 0
    checked_frames: int = 0
    contacts_observed: int = 0
    contacts_inferred: int = 0
    bounces_observed: int = 0
    bounces_inferred: int = 0
    unchecked_marked_clips: int = 0
    tags: Counter[str] = field(default_factory=Counter)

    def add_clip(self, labelled: LabelledClip) -> None:
        clip = labelled.clip
        if not labelled.events_only:
            if labelled.finished:
                self.finished_clips += 1
                self.finished_frames += clip.frame_count
                for label in labelled.labels:
                    if label.state is LabelState.VISIBLE:
                        self.visible += 1
                    elif label.state is LabelState.OCCLUDED:
                        self.occluded += 1
                    else:
                        self.absent += 1

                    if label.source is LabelSource.CHANGED:
                        self.keyframes_changed += 1
                    elif label.source is LabelSource.CONFIRMED:
                        self.keyframes_confirmed += 1
                    elif label.source is LabelSource.INTERPOLATED:
                        self.interpolated += 1
                    else:
                        self.bulk_accepted += 1
                for tag in labelled.tags:
                    self.tags[tag.value] += 1
            else:
                self.unfinished_clips += 1

        if labelled.events_checked:
            self.checked_clips += 1
            if labelled.events_only:
                self.checked_events_only_clips += 1
            self.checked_frames += clip.frame_count
            for label in labelled.labels:
                if label.mark is BallMark.CONTACT:
                    if label.state is LabelState.VISIBLE:
                        self.contacts_observed += 1
                    else:
                        self.contacts_inferred += 1
                elif label.mark is BallMark.BOUNCE:
                    if label.state is LabelState.VISIBLE:
                        self.bounces_observed += 1
                    else:
                        self.bounces_inferred += 1
        elif any(label.mark is not None for label in labelled.labels):
            self.unchecked_marked_clips += 1

    def freeze(self) -> ViewAudit:
        return ViewAudit(
            finished_clips=self.finished_clips,
            unfinished_clips=self.unfinished_clips,
            finished_frames=self.finished_frames,
            visible=self.visible,
            occluded=self.occluded,
            absent=self.absent,
            keyframes_changed=self.keyframes_changed,
            keyframes_confirmed=self.keyframes_confirmed,
            interpolated=self.interpolated,
            bulk_accepted=self.bulk_accepted,
            checked_clips=self.checked_clips,
            checked_events_only_clips=self.checked_events_only_clips,
            checked_frames=self.checked_frames,
            contacts_observed=self.contacts_observed,
            contacts_inferred=self.contacts_inferred,
            bounces_observed=self.bounces_observed,
            bounces_inferred=self.bounces_inferred,
            unchecked_marked_clips=self.unchecked_marked_clips,
            tags={tag.value: self.tags.get(tag.value, 0) for tag in HardCase},
        )


@dataclass(frozen=True)
class ViewAudit:
    """Position and event label counts for one Camera View (or `"all"`)."""

    finished_clips: int
    unfinished_clips: int
    finished_frames: int
    visible: int
    occluded: int
    absent: int
    keyframes_changed: int
    keyframes_confirmed: int
    interpolated: int
    bulk_accepted: int
    checked_clips: int
    checked_events_only_clips: int
    checked_frames: int
    contacts_observed: int
    contacts_inferred: int
    bounces_observed: int
    bounces_inferred: int
    unchecked_marked_clips: int
    tags: dict[str, int]

    @property
    def contacts(self) -> int:
        return self.contacts_observed + self.contacts_inferred

    @property
    def bounces(self) -> int:
        return self.bounces_observed + self.bounces_inferred

    @property
    def absent_fraction(self) -> float:
        return self.absent / self.finished_frames if self.finished_frames else 0.0


@dataclass(frozen=True)
class TournamentAudit:
    """Coverage summary for one Tournament across the provided Rally Logs."""

    name: str
    videos: tuple[str, ...]
    gold_set_videos: tuple[str, ...]
    is_test_video: bool
    views: dict[str, ViewAudit]
    view_mismatches: int


@dataclass(frozen=True)
class BallLabelsAudit:
    """Complete read-only coverage audit across Rally Logs and their shared ball labels file."""

    labels_path: Path
    test_video: str | None
    tournaments: tuple[TournamentAudit, ...]
    unmatched_videos: tuple[str, ...]
    dev_totals: dict[str, ViewAudit]
    test_totals: dict[str, ViewAudit]
    warnings: tuple[str, ...]


def _effective_view(
    labelled: LabelledClip, segments: Sequence[tuple[int, int, CameraView]]
) -> tuple[CameraView, bool]:
    clip = labelled.clip
    for start, end, view in segments:
        if start <= clip.start_frame and clip.end_frame <= end:
            return view, view is not clip.camera_view
    return clip.camera_view, False


def _empty_view_buckets() -> dict[str, _MutableViewAudit]:
    return {
        CameraView.MAIN.value: _MutableViewAudit(),
        CameraView.SIDELINE.value: _MutableViewAudit(),
        "all": _MutableViewAudit(),
    }


def _freeze_buckets(buckets: Mapping[str, _MutableViewAudit]) -> dict[str, ViewAudit]:
    return {key: value.freeze() for key, value in buckets.items()}


def audit_ball_labels(db_paths: Sequence[Path]) -> BallLabelsAudit:
    """Audits ball position and event coverage across `db_paths` and their shared labels file."""
    if not db_paths:
        raise ValueError("An audit needs at least one Rally Log")
    labels_paths = {default_ball_labels_path(p).resolve() for p in db_paths}
    if len(labels_paths) != 1:
        raise ValueError("The Rally Logs in an audit must share one ball labels file")
    (labels_path,) = labels_paths
    if not labels_path.is_file():
        raise ValueError(f"No ball labels beside the Rally Log ({labels_path})")

    rows: list[tuple[str, str, bool]] = []
    segments: dict[str, list[tuple[int, int, CameraView]]] = {}
    for db_path in db_paths:
        with duckdb.connect(db_path, read_only=True) as db:
            rows.extend(
                db.execute("""
                    SELECT DISTINCT t.name, m.source_video_sha256, m.gold_set
                    FROM matches m JOIN tournaments t ON t.id = m.tournament_id
                    WHERE m.source_video_sha256 IS NOT NULL ORDER BY 1, 2
                """).fetchall()
            )
            views = db.execute("""
                SELECT DISTINCT m.source_video_sha256, p.start_frame, p.end_frame, p.camera_view
                FROM play_segments p JOIN matches m ON m.id = p.match_id
                WHERE m.source_video_sha256 IS NOT NULL ORDER BY ALL
            """).fetchall()
        for sha, start, end, view in views:
            segments.setdefault(sha, []).append((start, end, CameraView(view)))

    gold_videos = {sha for _, sha, is_gold in rows if is_gold}
    by_tournament: dict[str, set[str]] = {}
    known_videos: set[str] = set()
    for name, sha, _ in rows:
        by_tournament.setdefault(name, set()).add(sha)
        known_videos.add(sha)

    with closing(sqlite3.connect(labels_path.as_uri() + "?mode=ro", uri=True)) as conn:
        conn.execute("BEGIN")
        version = conn.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()
        if version != (SCHEMA_VERSION,):
            raise ValueError("Open the labels with a matching version of Label ball first")
        store = BallLabelStore(conn)
        test_video = store.test_video()
        all_labelled: dict[str, tuple[LabelledClip, ...]] = {
            sha: store.clips(sha) for sha in store.videos()
        }

    unmatched_videos = tuple(sorted(sha for sha in all_labelled if sha not in known_videos))
    dev_buckets = _empty_view_buckets()
    test_buckets = _empty_view_buckets()
    counted_dev: set[str] = set()
    counted_test: set[str] = set()

    tournament_audits: list[TournamentAudit] = []
    warnings: list[str] = []

    for name in sorted(by_tournament):
        videos = tuple(sorted(by_tournament[name]))
        gold_in_t = tuple(sha for sha in videos if sha in gold_videos)
        eligible_videos = [sha for sha in videos if sha not in gold_videos]
        is_test = test_video is not None and test_video in eligible_videos
        t_buckets = _empty_view_buckets()
        mismatches = 0

        for sha in gold_in_t:
            if all_labelled.get(sha):
                warnings.append(
                    f"{name}: Gold Set video {sha[:12]} has Label Clips in {labels_path.name} "
                    "(excluded from training and evaluation)"
                )

        for sha in eligible_videos:
            clips = all_labelled.get(sha, ())
            seg_list = segments.get(sha, ())
            for labelled in clips:
                view, mismatch = _effective_view(labelled, seg_list)
                if mismatch:
                    mismatches += 1
                t_buckets[view.value].add_clip(labelled)
                t_buckets["all"].add_clip(labelled)

                if sha == test_video:
                    if sha not in counted_test:
                        test_buckets[view.value].add_clip(labelled)
                        test_buckets["all"].add_clip(labelled)
                elif sha not in counted_dev:
                    dev_buckets[view.value].add_clip(labelled)
                    dev_buckets["all"].add_clip(labelled)

            if sha == test_video:
                counted_test.add(sha)
            else:
                counted_dev.add(sha)

        frozen = _freeze_buckets(t_buckets)
        total = frozen["all"]
        if total.finished_clips or total.unfinished_clips or total.checked_clips or gold_in_t:
            tournament_audits.append(
                TournamentAudit(
                    name=name,
                    videos=videos,
                    gold_set_videos=gold_in_t,
                    is_test_video=is_test,
                    views=frozen,
                    view_mismatches=mismatches,
                )
            )
        if mismatches:
            warnings.append(
                f"{name}: {mismatches} Label Clip(s) store a different Camera View than their "
                "Play Segment"
            )
        if total.unfinished_clips:
            warnings.append(f"{name}: {total.unfinished_clips} unfinished position Label Clip(s)")
        if total.finished_frames > 0 and total.absent_fraction < LOW_ABSENT_FRACTION:
            warnings.append(
                f"{name}: low absent-frame share ({total.absent}/{total.finished_frames}, "
                f"{total.absent_fraction:.1%}; target >=5% to prevent false positives)"
            )
        if total.finished_clips > 0 and total.checked_clips == 0:
            warnings.append(f"{name}: 0 event-checked clips (no contact/bounce ground truth)")

    if unmatched_videos:
        warnings.append(
            f"{len(unmatched_videos)} labelled video(s) in {labels_path.name} are not in the "
            "provided Rally Logs"
        )

    dev_frozen = _freeze_buckets(dev_buckets)
    test_frozen = _freeze_buckets(test_buckets)
    if dev_frozen["all"].checked_clips == 0 and dev_frozen["all"].finished_clips > 0:
        warnings.append(
            "Dev pool has 0 event-checked clips; label non-test contacts/bounces before tuning "
            "event rules or training an event model"
        )

    return BallLabelsAudit(
        labels_path=labels_path,
        test_video=test_video,
        tournaments=tuple(tournament_audits),
        unmatched_videos=unmatched_videos,
        dev_totals=dev_frozen,
        test_totals=test_frozen,
        warnings=tuple(warnings),
    )


def _format_view_line(label: str, v: ViewAudit) -> list[str]:
    lines: list[str] = []
    if v.finished_clips or v.unfinished_clips:
        unfin = f" (+{v.unfinished_clips} unfinished)" if v.unfinished_clips else ""
        lines.append(
            f"    {label} position: {v.finished_clips} clips{unfin}, {v.finished_frames:,} frames "
            f"(vis {v.visible:,}, occ {v.occluded:,}, abs {v.absent:,} [{v.absent_fraction:.1%}]; "
            f"kf {v.keyframes_changed + v.keyframes_confirmed:,}, interp {v.interpolated:,}, "
            f"bulk {v.bulk_accepted:,})"
        )
    if v.checked_clips or v.unchecked_marked_clips:
        eo = f", {v.checked_events_only_clips} events-only" if v.checked_events_only_clips else ""
        unchk = (
            f", {v.unchecked_marked_clips} unchecked w/ marks" if v.unchecked_marked_clips else ""
        )
        lines.append(
            f"    {label} events:   {v.checked_clips} checked clips{eo}, "
            f"{v.checked_frames:,} frames, "
            f"{v.contacts} contacts ({v.contacts_observed} obs / {v.contacts_inferred} inf), "
            f"{v.bounces} bounces ({v.bounces_observed} obs / {v.bounces_inferred} inf){unchk}"
        )
    return lines


def format_ball_audit(audit: BallLabelsAudit) -> str:
    """Formats a human-readable coverage and data-health summary."""
    lines = [
        f"Ball labels audit: {audit.labels_path}",
        f"Reserved test video: {audit.test_video[:12] if audit.test_video else 'none'}",
    ]
    if not audit.tournaments:
        lines.append("No labelled tournaments found in the provided Rally Logs.")
    else:
        lines.append("")
        lines.append("By tournament:")
        for t in audit.tournaments:
            flags: list[str] = []
            if t.is_test_video:
                flags.append("TEST VIDEO")
            if t.gold_set_videos:
                flags.append(f"{len(t.gold_set_videos)} Gold Set excluded")
            if t.view_mismatches:
                flags.append(f"{t.view_mismatches} view mismatch")
            suffix = f" [{', '.join(flags)}]" if flags else ""
            lines.append(f"  {t.name} ({len(t.videos)} video(s)){suffix}")
            for view_name, display in (("main", "Main    "), ("sideline", "Sideline")):
                lines.extend(_format_view_line(display, t.views[view_name]))
            tagged = ", ".join(f"{k}={n}" for k, n in t.views["all"].tags.items() if n > 0)
            if tagged:
                lines.append(f"    Hard cases: {tagged}")

    lines.append("")
    lines.append("Pooled totals (non-Gold):")
    for title, totals in (("Dev pool", audit.dev_totals), ("Test video", audit.test_totals)):
        all_v = totals["all"]
        if not (all_v.finished_clips or all_v.checked_clips or all_v.unfinished_clips):
            continue
        lines.append(f"  {title}:")
        for view_name, display in (
            ("main", "Main    "),
            ("sideline", "Sideline"),
            ("all", "All     "),
        ):
            lines.extend(_format_view_line(display, totals[view_name]))
        tagged = ", ".join(f"{k}={n}" for k, n in all_v.tags.items() if n > 0)
        lines.append(f"    Hard cases: {tagged or 'none'}")

    if audit.warnings:
        lines.append("")
        lines.append("Warnings:")
        for warning in audit.warnings:
            lines.append(f"  - {warning}")
    return "\n".join(lines)


def audit_to_dict(audit: BallLabelsAudit) -> dict[str, Any]:
    """Serializes `BallLabelsAudit` to plain JSON-compatible types."""
    raw = asdict(audit)
    raw["labels_path"] = str(audit.labels_path)
    return raw
