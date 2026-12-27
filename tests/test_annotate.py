import hashlib
import json
import threading
import time
from collections.abc import Callable, Generator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
from typing import Any
from urllib.parse import quote
from uuid import uuid4

import duckdb
import numpy as np
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from test_calibration import BROADCAST_LENS, MAIN, SIDELINE, bowed_clicks

from pb_tokei import camera_motion, main
from pb_tokei.annotate import server
from pb_tokei.annotate.app import CalibrationOut, _prior_landmarks, _VideoHasher, create_app
from pb_tokei.annotate.frontend import source_hash, stamp_bundle
from pb_tokei.annotate.motion import CameraMotionStatus
from pb_tokei.calibration import Lens
from pb_tokei.camera_motion import default_cache_dir
from pb_tokei.convert import video_sha256
from pb_tokei.player_tracking import PlayerTrackingCache, default_player_cache_dir
from pb_tokei.player_vision import DeviceKind, PlayerTrackingError
from pb_tokei.rally_log import (
    AnnotationMode,
    Calibration,
    CameraView,
    ImagePoint,
    Landmark,
    MatchId,
    PlacedLandmark,
    PlaySegment,
    RallyLog,
    SourceVideo,
)
from pb_tokei.rally_log.schema import SCHEMA_FINGERPRINT
from pb_tokei.roster import match_write_lock, parse_roster, set_up_match
from pb_tokei.state import read_last_rally_log, write_last_rally_log
from pb_tokei.vision_tasks.player_layer1 import SegmentDetections, encode_payload
from pb_tokei.vision_tasks.request import sample_frames_for_segment

URL = "https://www.youtube.com/watch?v=abc123"
VIDEO_BYTES = bytes(range(256)) * 40
# The app only answers requests addressed to this machine (see test_other_hosts_are_refused).
LOCAL = "http://127.0.0.1"
NO_OPERATOR_TIME = {
    "active_seconds": 0,
    "calibrate_seconds": 0,
    "annotate_seconds": 0,
    "review_seconds": 0,
}


def add_match(
    db: Path, *, tournament: str = "PPA Atlanta Open 2026", match_date: str = "2026-04-12"
) -> MatchId:
    roster = parse_roster(
        f'id = "{uuid4()}"\n'
        f'date = "{match_date}"\n'
        f'[tournament]\nname = "{tournament}"\ntour = "ppa"\n'
        '[[team_a.players]]\nname = "Ben Johns"\nhandedness = "right"\ngender = "male"\n'
        '[[team_a.players]]\nname = "Anna Bright"\nhandedness = "right"\ngender = "female"\n'
        '[[team_b.players]]\nname = "Cara Lee"\nhandedness = "left"\ngender = "female"\n'
        '[[team_b.players]]\nname = "Dan Kim"\nhandedness = "right"\ngender = "male"\n'
    )
    with RallyLog.open(db) as log:
        return set_up_match(log, roster).id


@contextmanager
def edit_log(db: Path) -> Generator[RallyLog]:
    """Opens the Rally Log for a direct write while the app runs, serialized with the app's own
    writers (such as its background video hasher) so the two never conflict."""
    with match_write_lock, RallyLog.open(db) as log:
        yield log


def set_video(db: Path, match_id: MatchId, path: Path) -> None:
    with edit_log(db) as log:
        log.set_match_source_video(match_id, SourceVideo(URL, "abc123", path))


@pytest.fixture
def db(tmp_path: Path) -> Path:
    return tmp_path / "log.duckdb"


@pytest.fixture
def static_dir(tmp_path: Path) -> Path:
    static = tmp_path / "static"
    (static / "assets").mkdir(parents=True)
    (static / "index.html").write_text("<!doctype html><title>app</title>")
    (static / "assets" / "app.js").write_text("console.log('app')")
    return static


@pytest.fixture
def client(db: Path, static_dir: Path) -> TestClient:
    return TestClient(
        create_app(db, static_dir=static_dir),
        base_url=LOCAL,
        headers={"Origin": LOCAL},
    )


def footage(tmp_path: Path, *, converted: bool) -> Path:
    """Writes an original download, and its 60 fps copy if `converted`; returns the original."""
    (tmp_path / "footage").mkdir(exist_ok=True)
    original = tmp_path / "footage" / "abc123.webm"
    original.write_bytes(b"original")
    if converted:
        (tmp_path / "footage" / "abc123.60fps.mp4").write_bytes(VIDEO_BYTES)
    return original


# --- Matches ------------------------------------------------------------------------------


def test_lists_matches_with_roster_and_video_status(
    client: TestClient, db: Path, tmp_path: Path
) -> None:
    no_video = add_match(db, tournament="APP Chicago 2026")
    ready = add_match(db)
    footage(tmp_path, converted=True)
    # Recorded relative to the directory the server was started from, as the CLI records it.
    set_video(db, ready, Path("footage/abc123.webm"))

    response = client.get("/api/matches")

    assert response.status_code == 200
    with RallyLog.open(db) as log:
        tournaments = {row.id: str(row.tournament_id) for row in log.list_matches()}
    assert response.json() == [
        {
            "id": str(no_video),
            "date": "2026-04-12",
            "tournament": "APP Chicago 2026",
            "tournament_id": tournaments[no_video],
            "team_a": ["Anna Bright", "Ben Johns"],
            "team_b": ["Cara Lee", "Dan Kim"],
            "discipline": "mixed_doubles",
            "franchise_a": None,
            "franchise_b": None,
            "franchise_position": None,
            "video_status": "none",
            "annotation_mode": "gold",
            "assisted_ratio_budget": 0.25,
            "broadcast_seconds": None,
            "operator_time": NO_OPERATOR_TIME,
            "operator_time_ratio": None,
            "footage_job": None,
            "done_rallies": 0,
            "total_rallies": 0,
            "in_progress_rallies": 0,
            "total_segments": 0,
            "mapped_segments": 0,
            "tracked_segments": 0,
            "reviewed": False,
            "last_worked_at": None,
        },
        {
            "id": str(ready),
            "date": "2026-04-12",
            "tournament": "PPA Atlanta Open 2026",
            "tournament_id": tournaments[ready],
            "team_a": ["Anna Bright", "Ben Johns"],
            "team_b": ["Cara Lee", "Dan Kim"],
            "discipline": "mixed_doubles",
            "franchise_a": None,
            "franchise_b": None,
            "franchise_position": None,
            "video_status": "ready",
            "annotation_mode": "gold",
            "assisted_ratio_budget": 0.25,
            "broadcast_seconds": None,
            "operator_time": NO_OPERATOR_TIME,
            "operator_time_ratio": None,
            "footage_job": None,
            "done_rallies": 0,
            "total_rallies": 0,
            "in_progress_rallies": 0,
            "total_segments": 0,
            "mapped_segments": 0,
            "tracked_segments": 0,
            "reviewed": False,
            "last_worked_at": None,
        },
    ]


@pytest.mark.parametrize("list_view", [False, True])
def test_broadcast_duration_backfills_and_survives_offline_footage(
    client: TestClient, db: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, list_view: bool
) -> None:
    match_id = add_match(db)
    original = footage(tmp_path, converted=True)
    converted = original.with_name("abc123.60fps.mp4")
    set_video(db, match_id, Path("footage/abc123.webm"))

    def probe(path: Path) -> int:
        assert path == converted
        return 3600

    monkeypatch.setattr("pb_tokei.annotate.app.video_frame_count", probe)
    result = client.get("/api/matches" if list_view else f"/api/matches/{match_id}").json()
    live = result[0] if list_view else result
    assert live["video_status"] == "ready"
    assert live["broadcast_seconds"] == 60
    assert live["operator_time_ratio"] == 0
    if not list_view:
        assert live["video_frames"] == 3600
    with RallyLog.open(db) as log:
        assert log.load_match(match_id).source_video_frames == 3600

    converted.unlink()
    snapshot = {
        "workspace": "annotate",
        "started_at": "2026-01-01T00:00:00Z",
        "ended_at": "2026-01-01T00:00:30Z",
        "active_seconds": 15,
    }
    assert (
        client.put(
            f"/api/matches/{match_id}/operator-sessions/{uuid4()}", json=snapshot
        ).status_code
        == 200
    )
    offline = client.get(f"/api/matches/{match_id}").json()
    assert offline["video_status"] == "not_converted"
    assert offline["broadcast_seconds"] == 60
    assert offline["video_frames"] == 3600
    assert offline["operator_time_ratio"] == 0.25


def test_operator_session_put_is_monotonic_and_bound_to_the_named_log(
    client: TestClient, db: Path, tmp_path: Path
) -> None:
    match_id = add_match(db)
    path = f"/api/matches/{match_id}/operator-sessions/{uuid4()}"
    snapshot = {
        "workspace": "calibrate",
        "started_at": "2026-01-01T00:00:00Z",
        "ended_at": "2026-01-01T00:00:30Z",
        "active_seconds": 15,
    }
    assert (
        client.put(path, json=snapshot, headers={"Origin": "http://example.com"}).status_code == 403
    )
    assert client.put(path, json=snapshot).json() == {
        **NO_OPERATOR_TIME,
        "active_seconds": 15,
        "calibrate_seconds": 15,
    }
    stale = client.put(path, json={**snapshot, "active_seconds": 4})
    assert stale.json()["active_seconds"] == 15
    assert client.put(path, json={**snapshot, "workspace": "review"}).status_code == 422
    unknown_match = f"/api/matches/{uuid4()}/operator-sessions/{uuid4()}"
    assert client.put(unknown_match, json=snapshot).status_code == 404

    later_path = f"/api/matches/{match_id}/operator-sessions/{uuid4()}"
    later = {
        **snapshot,
        "workspace": "review",
        "ended_at": "2026-01-01T00:01:00Z",
        "active_seconds": 1,
    }
    assert client.put(later_path, json=later).status_code == 200
    assert client.put(path, json=snapshot).status_code == 200
    assert client.get("/api/matches").json()[0]["last_worked_at"] == later["ended_at"]

    other = tmp_path / "other.duckdb"
    add_match(other)
    _open(client, other)
    old_log = {"X-Rally-Log": quote(str(db.resolve()))}
    assert (
        client.put(path, json={**snapshot, "active_seconds": 20}, headers=old_log).status_code
        == 409
    )
    with RallyLog.open(db) as log:
        assert log.get_operator_time(match_id).total_seconds == 16


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("active_seconds", -1),
        ("active_seconds", float("nan")),
        ("active_seconds", float("inf")),
        ("active_seconds", 31),
        ("active_seconds", 1e308),
        ("ended_at", "2025-12-31T00:00:00Z"),
        ("started_at", "2026-01-01T00:00:00"),
        ("workspace", "home"),
    ],
)
def test_operator_session_rejects_invalid_input(
    client: TestClient, db: Path, field: str, value: object
) -> None:
    match_id = add_match(db)
    body = {
        "workspace": "review",
        "started_at": "2026-01-01T00:00:00Z",
        "ended_at": "2026-01-01T00:00:30Z",
        "active_seconds": 10,
        field: value,
    }
    result = client.put(
        f"/api/matches/{match_id}/operator-sessions/{uuid4()}",
        content=json.dumps(body),
        headers={"Content-Type": "application/json"},
    )
    assert result.status_code == 422
    assert client.get(f"/api/matches/{match_id}").json()["operator_time"] == NO_OPERATOR_TIME


def test_rally_log_endpoint_returns_absolute_path(
    tmp_path: Path, static_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    db = tmp_path / "demo.duckdb"
    add_match(db)
    app_client = TestClient(
        create_app(Path("demo.duckdb"), static_dir=static_dir),
        base_url=LOCAL,
    )

    response = app_client.get("/api/rally-log")

    assert response.status_code == 200
    assert response.json() == {"path": str(db.resolve()), "recent": []}


def test_relative_video_resolves_against_rally_log_dir_not_cwd(
    tmp_path: Path, static_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    proj = tmp_path / "proj"
    other = tmp_path / "other"
    proj.mkdir()
    other.mkdir()
    db = proj / "demo.duckdb"
    match_id = add_match(db)
    footage(proj, converted=True)
    set_video(db, match_id, Path("footage/abc123.webm"))

    monkeypatch.chdir(other)
    app_client = TestClient(create_app(db, static_dir=static_dir), base_url=LOCAL)

    assert app_client.get(f"/api/matches/{match_id}").json()["video_status"] == "ready"
    video = app_client.get(f"/api/matches/{match_id}/video")
    assert video.status_code == 200
    assert video.content == VIDEO_BYTES


def test_match_without_video_says_to_download(client: TestClient, db: Path) -> None:
    match_id = add_match(db)

    body = client.get(f"/api/matches/{match_id}").json()

    assert body["video_status"] == "none"
    assert body["fix_command"] == f"pb-tokei download <url> --match {match_id} --db {db.resolve()}"


def test_fix_command_always_includes_absolute_db_path(
    tmp_path: Path, static_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    db = tmp_path / "rally_log.duckdb"
    match_id = add_match(db)
    client = TestClient(
        create_app(Path("rally_log.duckdb"), static_dir=static_dir),
        base_url=LOCAL,
    )

    body = client.get(f"/api/matches/{match_id}").json()

    assert body["fix_command"] == f"pb-tokei download <url> --match {match_id} --db {db.resolve()}"


def test_unconverted_match_says_to_convert(client: TestClient, db: Path, tmp_path: Path) -> None:
    match_id = add_match(db)
    original = footage(tmp_path, converted=False)
    set_video(db, match_id, Path("footage/abc123.webm"))

    body = client.get(f"/api/matches/{match_id}").json()

    assert body["video_status"] == "not_converted"
    assert body["fix_command"] == f"pb-tokei convert {original.resolve()}"


def test_match_whose_download_is_gone_says_to_download_again(client: TestClient, db: Path) -> None:
    match_id = add_match(db)
    set_video(db, match_id, Path("footage/abc123.webm"))

    body = client.get(f"/api/matches/{match_id}").json()

    assert body["video_status"] == "not_converted"
    # Quoted, since the `?` in a URL is a glob character in the shell.
    assert (
        body["fix_command"] == f"pb-tokei download '{URL}' --match {match_id} --db {db.resolve()}"
    )


def test_ready_match_has_no_fix_command(client: TestClient, db: Path, tmp_path: Path) -> None:
    match_id = add_match(db)
    original = footage(tmp_path, converted=True)
    set_video(db, match_id, original)

    body = client.get(f"/api/matches/{match_id}").json()

    assert body["video_status"] == "ready"
    assert body["fix_command"] is None
    assert body["team_b"] == ["Cara Lee", "Dan Kim"]


def test_unknown_match_is_404(client: TestClient, db: Path) -> None:
    add_match(db)

    assert client.get(f"/api/matches/{uuid4()}").status_code == 404
    assert client.get(f"/api/matches/{uuid4()}/video").status_code == 404
    assert client.get("/api/matches/not-a-uuid").status_code == 422


@pytest.mark.parametrize("path", ["/api/matches", "/api/matches/{id}", "/api/matches/{id}/video"])
def test_a_locked_rally_log_is_a_503_not_a_crash(
    client: TestClient, db: Path, monkeypatch: pytest.MonkeyPatch, path: str
) -> None:
    match_id = add_match(db)

    def locked(_path: object) -> RallyLog:
        raise duckdb.IOException("Could not set lock on file: Conflicting lock is held")

    # As when `pb-tokei match add` is writing to the file at that moment.
    monkeypatch.setattr(RallyLog, "open", locked)
    response = client.get(path.format(id=match_id))

    assert response.status_code == 503
    assert response.json()["detail"].startswith("Rally Log unavailable")


def test_rally_log_is_closed_between_requests(client: TestClient, db: Path) -> None:
    add_match(db)
    client.get("/api/matches")

    # Another process (the CLI) can open the file read-write while the app is running.
    with duckdb.connect(str(db)) as connection:
        assert connection.execute("SELECT count(*) FROM matches").fetchone() == (1,)


# --- Video --------------------------------------------------------------------------------


def test_video_supports_range_requests(client: TestClient, db: Path, tmp_path: Path) -> None:
    match_id = add_match(db)
    set_video(db, match_id, footage(tmp_path, converted=True))

    whole = client.get(f"/api/matches/{match_id}/video")
    part = client.get(f"/api/matches/{match_id}/video", headers={"Range": "bytes=100-199"})

    assert whole.status_code == 200
    assert whole.headers["content-type"] == "video/mp4"
    assert whole.headers["accept-ranges"] == "bytes"
    assert whole.content == VIDEO_BYTES
    assert part.status_code == 206
    assert part.headers["content-range"] == f"bytes 100-199/{len(VIDEO_BYTES)}"
    assert part.content == VIDEO_BYTES[100:200]


def test_a_recorded_60fps_copy_is_played_as_is(
    client: TestClient, db: Path, tmp_path: Path
) -> None:
    match_id = add_match(db)
    footage(tmp_path, converted=True)
    set_video(db, match_id, Path("footage/abc123.60fps.mp4"))

    body = client.get(f"/api/matches/{match_id}").json()
    video = client.get(f"/api/matches/{match_id}/video")

    assert body["video_status"] == "ready"
    assert video.status_code == 200
    assert video.content == VIDEO_BYTES


def test_a_missing_recorded_60fps_copy_says_to_download_again(client: TestClient, db: Path) -> None:
    match_id = add_match(db)
    set_video(db, match_id, Path("footage/abc123.60fps.mp4"))

    body = client.get(f"/api/matches/{match_id}").json()

    assert body["video_status"] == "not_converted"
    assert body["fix_command"].startswith(f"pb-tokei download '{URL}' --match {match_id}")


@pytest.mark.parametrize("converted", [False, None])
def test_video_is_404_until_converted(
    client: TestClient, db: Path, tmp_path: Path, converted: bool | None
) -> None:
    match_id = add_match(db)
    if converted is not None:
        set_video(db, match_id, footage(tmp_path, converted=converted))

    assert client.get(f"/api/matches/{match_id}/video").status_code == 404


# --- Front end ----------------------------------------------------------------------------


@pytest.mark.parametrize("path", ["/", "/matches/0b1c0c55-1f43-4a87-9d2a-2a1f6c0f7f3e"])
def test_front_end_routes_get_index_html(client: TestClient, path: str) -> None:
    response = client.get(path)

    assert response.status_code == 200
    assert "<title>app</title>" in response.text


def test_built_assets_are_served(client: TestClient) -> None:
    response = client.get("/assets/app.js")

    assert response.status_code == 200
    assert response.text == "console.log('app')"


def test_files_outside_the_build_are_not_served(
    client: TestClient, tmp_path: Path, static_dir: Path
) -> None:
    (tmp_path / "secret.txt").write_text("secret")
    (static_dir / "link.txt").symlink_to(tmp_path / "secret.txt")
    index_html = (static_dir / "index.html").read_text()

    for path in ["/%2e%2e/secret.txt", "/assets/%2e%2e/%2e%2e/secret.txt", "/link.txt"]:
        response = client.get(path)

        # Treated as a front-end route, like any path that isn't a built file.
        assert response.status_code == 200, path
        assert response.text == index_html, path


@pytest.mark.parametrize("path", ["/api/matches", "/"])
def test_other_hosts_are_refused(client: TestClient, path: str) -> None:
    # A page whose domain re-resolves to 127.0.0.1 (DNS rebinding) sends its own Host.
    response = client.get(path, headers={"Host": "evil.example:8000"})

    assert response.status_code == 400


@pytest.mark.parametrize("host", ["127.0.0.1:8000", "localhost:5173"])
def test_local_hosts_are_served(client: TestClient, host: str) -> None:
    # localhost:5173 is the Vite dev server forwarding /api.
    assert client.get("/api/matches", headers={"Host": host}).status_code == 200


def test_unknown_api_path_is_404_not_index_html(client: TestClient) -> None:
    response = client.get("/api/nope")

    assert response.status_code == 404
    assert "<title>" not in response.text


# --- Play Segments and Calibrations -------------------------------------------------------


# Where a camera high behind the near baseline sees the four baseline corners.
def corners(frame: int = 130) -> dict[str, dict[str, float | int]]:
    return {
        "near_baseline_left": {"x": 0.1, "y": 0.9, "frame": frame},
        "near_baseline_right": {"x": 0.9, "y": 0.9, "frame": frame},
        "far_baseline_left": {"x": 0.35, "y": 0.2, "frame": frame},
        "far_baseline_right": {"x": 0.65, "y": 0.2, "frame": frame},
    }


CORNERS = corners(130)


def test_play_segments_are_replaced_and_read_back(client: TestClient, db: Path) -> None:
    match_id = add_match(db)
    url = f"/api/matches/{match_id}/play-segments"
    assert client.get(url).json() == []
    segments = [
        {"start_frame": 900, "end_frame": 900, "camera_view": "sideline"},
        {"start_frame": 100, "end_frame": 899, "camera_view": "main"},
    ]

    response = client.put(url, json=segments)

    assert response.status_code == 200
    assert response.json() == [segments[1], segments[0]]
    assert client.get(url).json() == [segments[1], segments[0]]


@pytest.mark.parametrize(
    "segments",
    [
        [
            {"start_frame": 0, "end_frame": 100, "camera_view": "main"},
            {"start_frame": 100, "end_frame": 200, "camera_view": "main"},
        ],
        [{"start_frame": -1, "end_frame": 100, "camera_view": "main"}],
        [{"start_frame": 50, "end_frame": 49, "camera_view": "main"}],
        [{"start_frame": 0, "end_frame": 10, "camera_view": "overhead"}],
    ],
    ids=["overlap", "negative", "backwards", "unknown-view"],
)
def test_invalid_play_segments_are_refused(
    client: TestClient, db: Path, segments: list[dict[str, object]]
) -> None:
    match_id = add_match(db)
    url = f"/api/matches/{match_id}/play-segments"

    assert client.put(url, json=segments).status_code == 422
    assert client.get(url).json() == []


def test_calibrations_are_saved_per_view_and_returned_with_their_fit(
    client: TestClient, db: Path
) -> None:
    match_id = add_match(db)
    main = {
        "effective_from_frame": 100,
        "reference_frame": 130,
        "landmarks": CORNERS,
        "not_visible": ["near_kitchen_centre"],
    }
    sideline = {"effective_from_frame": 900, "reference_frame": 950, "landmarks": {}}

    response = client.put(f"/api/matches/{match_id}/calibrations/main", json=[main])
    client.put(f"/api/matches/{match_id}/calibrations/sideline", json=[sideline])

    assert response.status_code == 200
    (saved,) = response.json()
    assert saved["camera_view"] == "main"
    assert saved["landmarks"] == CORNERS
    assert saved["not_visible"] == ["near_kitchen_centre"]
    assert saved["unmapped_landmarks"] == []
    assert set(saved["resolved_landmarks"]) == set(CORNERS)
    assert saved["complete"] is True
    assert len(saved["image_to_court"]) == 3 and len(saved["court_to_image"]) == 3
    assert set(saved["errors"]) == set(CORNERS)
    # Four Landmarks fit exactly, and none can be left out.
    assert saved["errors"]["far_baseline_left"]["leave_one_out_ft"] is None
    assert saved["worst_error_ft"] < 1e-6
    assert saved["needs_attention"] is False
    assert not any(e["needs_attention"] for e in saved["errors"].values())

    both = client.get(f"/api/matches/{match_id}/calibrations").json()
    assert [(c["camera_view"], c["complete"]) for c in both] == [
        ("main", True),
        ("sideline", False),
    ]


def test_a_calibration_clicked_through_a_lens_is_returned_with_it(
    client: TestClient, db: Path
) -> None:
    match_id = add_match(db)
    clicks = bowed_clicks(MAIN)
    landmarks = {lm.value: {"x": p.x, "y": p.y, "frame": 0} for lm, p in clicks.items()}
    calibration = {"effective_from_frame": 0, "reference_frame": 0, "landmarks": landmarks}

    (saved,) = client.put(f"/api/matches/{match_id}/calibrations/main", json=[calibration]).json()

    assert saved["lens"]["k1"] == pytest.approx(BROADCAST_LENS.k1, abs=0.01)
    assert saved["lens"]["aspect"] == pytest.approx(16 / 9)
    # The matrix maps the court into the undistorted image; the lens bends it back onto the clicks.
    lens = Lens(saved["lens"]["k1"], saved["lens"]["aspect"])
    for landmark, click in clicks.items():
        court = landmark.court_point
        u, v, w = np.array(saved["court_to_image"]) @ [court.x, court.y, 1.0]
        at = lens.distort(np.array([[u / w, v / w]]))[0]
        assert tuple(at) == pytest.approx((click.x, click.y), abs=1e-3)


def test_replacing_one_views_calibrations_keeps_the_others(client: TestClient, db: Path) -> None:
    match_id = add_match(db)
    calibration = {"effective_from_frame": 0, "reference_frame": 0, "landmarks": corners(0)}
    client.put(f"/api/matches/{match_id}/calibrations/sideline", json=[calibration])

    client.put(f"/api/matches/{match_id}/calibrations/main", json=[])

    views = [c["camera_view"] for c in client.get(f"/api/matches/{match_id}/calibrations").json()]
    assert views == ["sideline"]


@pytest.mark.parametrize(
    ("landmarks", "not_visible"),
    [
        ({"halfway_line": {"x": 0.5, "y": 0.5, "frame": 0}}, []),
        ({"near_baseline_left": {"x": 1.5, "y": 0.5, "frame": 0}}, []),
        ({"near_baseline_left": {"x": 0.5, "y": 0.5, "frame": -1}}, []),
        ({"near_baseline_left": {"x": 0.5, "y": 0.5, "frame": 0}}, ["near_baseline_left"]),
    ],
    ids=["unknown-landmark", "outside-frame", "negative-frame", "placed-and-not-visible"],
)
def test_invalid_calibrations_are_refused(
    client: TestClient, db: Path, landmarks: dict[str, object], not_visible: list[str]
) -> None:
    match_id = add_match(db)
    body = [
        {
            "effective_from_frame": 0,
            "reference_frame": 0,
            "landmarks": landmarks,
            "not_visible": not_visible,
        }
    ]

    response = client.put(f"/api/matches/{match_id}/calibrations/main", json=body)

    assert response.status_code == 422


def test_off_reference_landmark_without_video_is_flagged_unmapped(
    client: TestClient, db: Path
) -> None:
    match_id = add_match(db)
    mixed = {
        **corners(130),
        "near_kitchen_left": {"x": 0.2, "y": 0.7, "frame": 145},
    }
    response = client.put(
        f"/api/matches/{match_id}/calibrations/main",
        json=[{"effective_from_frame": 100, "reference_frame": 130, "landmarks": mixed}],
    )

    assert response.status_code == 200
    (saved,) = response.json()
    assert saved["complete"] is True
    assert saved["unmapped_landmarks"] == ["near_kitchen_left"]
    assert "near_kitchen_left" not in saved["errors"]
    assert saved["needs_attention"] is True


def test_two_calibrations_starting_at_one_frame_are_refused(client: TestClient, db: Path) -> None:
    match_id = add_match(db)
    calibration = {"effective_from_frame": 10, "reference_frame": 10, "landmarks": {}}

    response = client.put(
        f"/api/matches/{match_id}/calibrations/main", json=[calibration, calibration]
    )

    assert response.status_code == 422
    assert "start at frame 10" in response.json()["detail"]


def test_an_off_court_click_is_reported_without_infinity() -> None:
    clicks = SIDELINE.placed(0)
    corner = Landmark.FAR_BASELINE_RIGHT
    clicks[corner] = PlacedLandmark(clicks[corner].x, 0.0, 0)  # above the horizon

    out = CalibrationOut.from_domain(Calibration(CameraView.SIDELINE, 0, 0, clicks))

    body = json.loads(out.model_dump_json())
    error = body["errors"]["far_baseline_right"]
    assert error["leave_one_out_ft"] is None
    assert error["off_court"] is True
    # The feet are null, so the flag is what marks this Landmark.
    assert error["needs_attention"] is True
    assert body["worst_error_ft"] is None
    assert body["needs_attention"] is True


def test_a_misclicked_landmark_is_flagged_and_has_the_largest_error() -> None:
    clicks = MAIN.placed(0)
    corner = Landmark.FAR_BASELINE_RIGHT
    clicks[corner] = PlacedLandmark(clicks[corner].x + 0.02, clicks[corner].y, 0)

    body = json.loads(
        CalibrationOut.from_domain(Calibration(CameraView.MAIN, 0, 0, clicks)).model_dump_json()
    )

    errors = body["errors"]
    assert errors["far_baseline_right"]["needs_attention"] is True
    worst = max(errors, key=lambda lm: errors[lm]["leave_one_out_ft"])
    assert worst == "far_baseline_right"
    assert body["needs_attention"] is True


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("get", "play-segments"),
        ("put", "play-segments"),
        ("get", "calibrations"),
        ("put", "calibrations/main"),
    ],
)
def test_segments_and_calibrations_of_a_missing_match_are_404(
    client: TestClient, method: str, path: str
) -> None:
    url = f"/api/matches/{uuid4()}/{path}"

    response = client.get(url) if method == "get" else client.put(url, json=[])

    assert response.status_code == 404


# --- Camera Motion ------------------------------------------------------------------------


def test_camera_motion_reports_no_video_without_converted_footage(
    client: TestClient, db: Path
) -> None:
    match_id = add_match(db)

    body = client.get(f"/api/matches/{match_id}/camera-motion").json()

    assert body == {
        "status": "no_video",
        "error": None,
        "progress": 0.0,
        "tracked_spans": 0,
        "total_spans": 0,
        "unmapped_ranges": [],
        "spans": [],
        "queue": [],
    }


def _fake_span_motion(span: camera_motion.CalibrationSpan) -> camera_motion.SpanMotion:
    n = span.frame_count
    return camera_motion.SpanMotion(
        start_frame=span.start_frame,
        end_frame=span.end_frame,
        camera_view=span.camera_view,
        calibration_effective_from=span.calibration.effective_from_frame,
        calibration_reference_frame=span.calibration.reference_frame,
        mapped=np.ones(n, dtype=bool),
        matrices=np.tile(np.eye(3, dtype=np.float64), (n, 1, 1)),
        line_error_ft=np.zeros(n, dtype=np.float32),
    )


def _calibration_payload(
    view: CameraView,
    effective_from: int = 0,
    reference_frame: int | None = None,
    *,
    shift_x: float = 0.0,
) -> dict[str, Any]:
    ref = effective_from if reference_frame is None else reference_frame
    camera = MAIN if view is CameraView.MAIN else SIDELINE
    placed = dict(camera.placed(ref))
    if shift_x:
        lm = next(iter(placed))
        placed[lm] = PlacedLandmark(min(1.0, placed[lm].x + shift_x), placed[lm].y, ref)
    return {
        "effective_from_frame": effective_from,
        "reference_frame": ref,
        "landmarks": {
            lm.value: {"x": pt.x, "y": pt.y, "frame": pt.frame} for lm, pt in placed.items()
        },
    }


def _setup_motion_match(
    client: TestClient,
    db: Path,
    tmp_path: Path,
    segments: list[dict[str, Any]],
    *,
    main_cals: list[dict[str, Any]] | None = None,
    sideline_cals: list[dict[str, Any]] | None = None,
) -> MatchId:
    match_id = add_match(db)
    footage(tmp_path, converted=True)
    set_video(db, match_id, Path("footage/abc123.webm"))
    assert client.put(f"/api/matches/{match_id}/play-segments", json=segments).status_code == 200
    if main_cals is not None:
        assert (
            client.put(f"/api/matches/{match_id}/calibrations/main", json=main_cals).status_code
            == 200
        )
    if sideline_cals is not None:
        assert (
            client.put(
                f"/api/matches/{match_id}/calibrations/sideline", json=sideline_cals
            ).status_code
            == 200
        )
    return match_id


def _wait_until(predicate: Callable[[], bool], *, timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.01)
    raise AssertionError("Timed out waiting for expected state")


def test_camera_motion_tracks_caches_and_serves_frames_with_unmapped_cuts(
    client: TestClient, db: Path, tmp_path: Path
) -> None:
    from court_render import panning_camera, write_synthetic_video

    match_id = add_match(db)
    (tmp_path / "footage").mkdir(exist_ok=True)
    original = tmp_path / "footage" / "abc123.webm"
    original.write_bytes(b"original")
    converted = tmp_path / "footage" / "abc123.60fps.mp4"

    # 20 frames: live play 0..11, hard cut 12..15, live play 16..19.
    cameras = [None if 12 <= f <= 15 else panning_camera((f - 5) / 20.0) for f in range(20)]
    write_synthetic_video(converted, cameras)
    set_video(db, match_id, Path("footage/abc123.webm"))

    ref_cam = cameras[5]
    assert ref_cam is not None
    landmarks = {lm.value: {"x": p.x, "y": p.y, "frame": 5} for lm, p in ref_cam.clicks().items()}
    client.put(
        f"/api/matches/{match_id}/play-segments",
        json=[{"start_frame": 0, "end_frame": 19, "camera_view": "sideline"}],
    )
    client.put(
        f"/api/matches/{match_id}/calibrations/sideline",
        json=[{"effective_from_frame": 0, "reference_frame": 5, "landmarks": landmarks}],
    )

    before = client.get(f"/api/matches/{match_id}/camera-motion").json()
    assert before["status"] == "idle"
    assert before["tracked_spans"] == 0
    assert before["total_spans"] == 1

    tracked = client.post(f"/api/matches/{match_id}/camera-motion/track?wait=true").json()
    assert tracked["status"] == "ready"
    assert tracked["tracked_spans"] == 1
    assert tracked["total_spans"] == 1
    assert tracked["unmapped_ranges"] == [
        {"start_frame": 12, "end_frame": 15, "camera_view": "sideline"}
    ]

    frames = client.get(
        f"/api/matches/{match_id}/camera-motion/frames?start_frame=0&end_frame=19"
    ).json()
    assert len(frames["court_to_image"]) == 20
    assert len(frames["lens"]) == 20
    assert len(frames["unmapped"]) == 20
    # Reference frame and live-play frames are mapped; cut frames are unmapped (null).
    assert frames["court_to_image"][5] is not None and frames["unmapped"][5] is False
    assert frames["court_to_image"][0] is not None and frames["unmapped"][0] is False
    for cut_f in range(12, 16):
        assert frames["court_to_image"][cut_f] is None
        assert frames["lens"][cut_f] is None
        assert frames["unmapped"][cut_f] is True
    # A lens, when estimated, comes with the frame's proportions.
    for lens in frames["lens"]:
        assert lens is None or lens["aspect"] == pytest.approx(640 / 360)


def test_camera_motion_frames_carry_the_lens_estimated_on_a_distorting_camera(
    client: TestClient, db: Path, tmp_path: Path
) -> None:
    from court_render import lens_image, panning_camera, write_synthetic_video

    k1 = 0.08
    match_id = add_match(db)
    (tmp_path / "footage").mkdir(exist_ok=True)
    (tmp_path / "footage" / "lens.webm").write_bytes(b"original")
    cameras = [panning_camera((f - 5) / 20.0) for f in range(12)]
    write_synthetic_video(tmp_path / "footage" / "lens.60fps.mp4", cameras, lens_k1=k1)
    set_video(db, match_id, Path("footage/lens.webm"))

    ref_cam = cameras[5]
    landmarks = {}
    for lm in Landmark:
        p = lm.court_point
        if ref_cam.in_frame(p.x, p.y):
            seen = lens_image(ref_cam, p.x, p.y, k1)
            if 0 <= seen.x <= 1 and 0 <= seen.y <= 1:
                landmarks[lm.value] = {"x": seen.x, "y": seen.y, "frame": 5}
    client.put(
        f"/api/matches/{match_id}/play-segments",
        json=[{"start_frame": 0, "end_frame": 11, "camera_view": "sideline"}],
    )
    client.put(
        f"/api/matches/{match_id}/calibrations/sideline",
        json=[{"effective_from_frame": 0, "reference_frame": 5, "landmarks": landmarks}],
    )
    assert (
        client.post(f"/api/matches/{match_id}/camera-motion/track?wait=true").json()["status"]
        == "ready"
    )

    frames = client.get(
        f"/api/matches/{match_id}/camera-motion/frames?start_frame=0&end_frame=13"
    ).json()
    for i, (matrix, lens) in enumerate(zip(frames["court_to_image"], frames["lens"], strict=True)):
        if matrix is None:
            # Frames 12-13 are outside the Play Segment: no matrix, no lens.
            assert lens is None, i
        else:
            assert lens is not None, i
            assert lens["k1"] == pytest.approx(k1, abs=0.02)
            assert lens["aspect"] == pytest.approx(640 / 360)
    assert frames["court_to_image"][11] is not None and frames["court_to_image"][12] is None


def test_calibrations_api_registers_off_reference_landmarks_on_panning_video(
    client: TestClient, db: Path, tmp_path: Path
) -> None:
    from court_render import panning_camera, write_synthetic_video

    match_id = add_match(db)
    (tmp_path / "footage").mkdir(exist_ok=True)
    (tmp_path / "footage" / "abc123.webm").write_bytes(b"original")
    converted = tmp_path / "footage" / "abc123.60fps.mp4"

    cameras = [panning_camera((f - 5) / 16.0) for f in range(15)]
    write_synthetic_video(converted, cameras)
    set_video(db, match_id, Path("footage/abc123.webm"))

    client.put(
        f"/api/matches/{match_id}/play-segments",
        json=[{"start_frame": 0, "end_frame": 14, "camera_view": "sideline"}],
    )

    # Click 3 Landmarks on reference frame 5 and 3 on panned frame 12.
    ref_clicks = cameras[5].clicks(
        [Landmark.NEAR_KITCHEN_CENTRE, Landmark.NEAR_KITCHEN_RIGHT, Landmark.FAR_KITCHEN_CENTRE]
    )
    off_clicks = cameras[12].clicks(
        [Landmark.FAR_KITCHEN_RIGHT, Landmark.NEAR_BASELINE_RIGHT, Landmark.FAR_BASELINE_RIGHT]
    )
    landmarks = {
        **{lm.value: {"x": p.x, "y": p.y, "frame": 5} for lm, p in ref_clicks.items()},
        **{lm.value: {"x": p.x, "y": p.y, "frame": 12} for lm, p in off_clicks.items()},
    }

    response = client.put(
        f"/api/matches/{match_id}/calibrations/sideline",
        json=[
            {
                "effective_from_frame": 0,
                "reference_frame": 5,
                "landmarks": landmarks,
                "not_visible": ["near_baseline_left"],
            }
        ],
    )
    assert response.status_code == 200
    (saved,) = response.json()
    assert saved["complete"] is True
    assert saved["unmapped_landmarks"] == []
    assert saved["not_visible"] == ["near_baseline_left"]
    assert saved["worst_error_ft"] is not None and saved["worst_error_ft"] < 0.5
    assert set(saved["resolved_landmarks"]) == set(landmarks)

    tracked = client.post(f"/api/matches/{match_id}/camera-motion/track?wait=true").json()
    assert tracked["status"] == "ready"
    assert tracked["tracked_spans"] == 1
    assert tracked["unmapped_ranges"] == []

    # Frames at or beyond the video's frame count (15) are rejected with 422.
    bad_ref = client.put(
        f"/api/matches/{match_id}/calibrations/sideline",
        json=[{"effective_from_frame": 0, "reference_frame": 15, "landmarks": {}}],
    )
    assert bad_ref.status_code == 422
    bad_lm = client.put(
        f"/api/matches/{match_id}/calibrations/sideline",
        json=[
            {
                "effective_from_frame": 0,
                "reference_frame": 5,
                "landmarks": {"near_kitchen_left": {"x": 0.2, "y": 0.5, "frame": 15}},
            }
        ],
    )
    assert bad_lm.status_code == 422


def test_detect_landmarks_places_the_courts_landmarks_and_saves_nothing(
    db: Path, static_dir: Path, tmp_path: Path
) -> None:
    from court_render import court_peaks, no_peaks, panning_camera, write_synthetic_video

    match_id = add_match(db)
    original = footage(tmp_path, converted=False)
    camera = panning_camera(0.0)
    peaks = {"seen": court_peaks(camera)}
    client = TestClient(
        create_app(db, static_dir=static_dir, peaks_of=lambda _bgr: peaks["seen"]),
        base_url=LOCAL,
        headers={"Origin": LOCAL},
    )
    # Frames 0-2 show the court; frame 3 is a replay with no court in it.
    write_synthetic_video(tmp_path / "footage" / "abc123.60fps.mp4", [camera] * 3 + [None])
    set_video(db, match_id, Path("footage") / original.name)
    earlier = {lm.value: {"x": p.x, "y": p.y, "frame": 0} for lm, p in camera.clicks().items()}
    client.put(
        f"/api/matches/{match_id}/calibrations/sideline",
        json=[
            {"effective_from_frame": 0, "reference_frame": 0, "landmarks": earlier},
            {"effective_from_frame": 2, "reference_frame": 2, "landmarks": {}},
        ],
    )
    saved = client.get(f"/api/matches/{match_id}/calibrations").json()
    url = f"/api/matches/{match_id}/calibrations/sideline/detect-landmarks"

    found = client.post(url, json={"frame": 2, "hints": {}})

    assert found.status_code == 200
    body = found.json()
    assert body["found"] is True
    groups = [set(body["landmarks"]), set(body["not_visible"]), set(body["expected"])]
    assert sorted(lm for group in groups for lm in group) == sorted(lm.value for lm in Landmark)
    assert len(body["landmarks"]) >= 6
    truth = camera.clicks()
    for name, point in body["landmarks"].items():
        want = truth[Landmark(name)]
        # Within 2 px of the 640 by 360 frame.
        assert abs(point["x"] - want.x) * 640 < 2 and abs(point["y"] - want.y) * 360 < 2, name
    for name in body["not_visible"]:
        court = Landmark(name).court_point
        assert not camera.in_frame(court.x, court.y), name

    # Peaks with no painted lines under them only suggest where the Landmarks are.
    unbacked = client.post(url, json={"frame": 3, "hints": {}}).json()
    assert unbacked["found"] is True and unbacked["landmarks"] == {}
    in_shot = {lm for lm in Landmark if camera.in_frame(lm.court_point.x, lm.court_point.y)}
    assert set(unbacked["expected"]) == {lm.value for lm in in_shot}

    peaks["seen"] = no_peaks()
    no_court = client.post(url, json={"frame": 3, "hints": {}}).json()
    assert no_court == {"found": False, "landmarks": {}, "not_visible": [], "expected": {}}
    assert client.post(url, json={"frame": 4, "hints": {}}).status_code == 422
    assert client.post(url, json={"frame": -1, "hints": {}}).status_code == 422
    assert client.get(f"/api/matches/{match_id}/calibrations").json() == saved


def test_detect_landmarks_says_when_the_model_cannot_be_fetched(
    db: Path, static_dir: Path, tmp_path: Path
) -> None:
    from court_render import panning_camera, write_synthetic_video

    def no_weights(_bgr: np.ndarray) -> np.ndarray:
        raise PlayerTrackingError("Could not fetch weights")

    match_id = add_match(db)
    original = footage(tmp_path, converted=False)
    write_synthetic_video(tmp_path / "footage" / "abc123.60fps.mp4", [panning_camera(0.0)])
    set_video(db, match_id, Path("footage") / original.name)
    client = TestClient(
        create_app(db, static_dir=static_dir, peaks_of=no_weights),
        base_url=LOCAL,
        headers={"Origin": LOCAL},
    )

    response = client.post(
        f"/api/matches/{match_id}/calibrations/main/detect-landmarks",
        json={"frame": 0, "hints": {}},
    )

    assert response.status_code == 503
    assert response.json()["detail"] == "Could not fetch weights"


@pytest.mark.parametrize(
    ("clicked", "status"),
    [
        pytest.param(
            "near_baseline_left near_baseline_right far_baseline_left far_baseline_right",
            200,
            id="four-corners",
        ),
        pytest.param("near_baseline_left near_baseline_right far_baseline_left", 503, id="too-few"),
        pytest.param(
            "near_baseline_left near_kitchen_left far_kitchen_left far_baseline_left",
            503,
            id="all-on-one-line",
        ),
    ],
)
def test_detect_landmarks_needs_no_model_when_the_clicks_place_the_court(
    db: Path, static_dir: Path, tmp_path: Path, clicked: str, status: int
) -> None:
    from court_render import write_synthetic_video
    from test_calibration import MAIN

    def no_weights(_bgr: np.ndarray) -> np.ndarray:
        raise PlayerTrackingError("Could not fetch weights")

    match_id = add_match(db)
    original = footage(tmp_path, converted=False)
    write_synthetic_video(tmp_path / "footage" / "abc123.60fps.mp4", [MAIN])
    set_video(db, match_id, Path("footage") / original.name)
    client = TestClient(
        create_app(db, static_dir=static_dir, peaks_of=no_weights),
        base_url=LOCAL,
        headers={"Origin": LOCAL},
    )
    clicks = MAIN.clicks()
    hints = {
        name: {"x": clicks[Landmark(name)].x, "y": clicks[Landmark(name)].y}
        for name in clicked.split()
    }

    response = client.post(
        f"/api/matches/{match_id}/calibrations/main/detect-landmarks",
        json={"frame": 0, "hints": hints},
    )

    assert response.status_code == status
    if status == 200:
        assert len(response.json()["landmarks"]) >= 6


def test_detect_landmarks_needs_the_converted_video(
    client: TestClient, db: Path, tmp_path: Path
) -> None:
    match_id = add_match(db)
    set_video(db, match_id, Path("footage") / footage(tmp_path, converted=False).name)

    response = client.post(
        f"/api/matches/{match_id}/calibrations/main/detect-landmarks",
        json={"frame": 0, "hints": {}},
    )

    assert response.status_code == 409


def test_detect_landmarks_rejects_a_frame_it_cannot_read_when_the_length_is_unknown(
    client: TestClient, db: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from court_render import panning_camera, write_synthetic_video

    match_id = add_match(db)
    original = footage(tmp_path, converted=False)
    write_synthetic_video(tmp_path / "footage" / "abc123.60fps.mp4", [panning_camera(0.0)])
    set_video(db, match_id, Path("footage") / original.name)
    monkeypatch.setattr("pb_tokei.annotate.app.video_frame_count", lambda _path: None)

    response = client.post(
        f"/api/matches/{match_id}/calibrations/main/detect-landmarks",
        json={"frame": 5, "hints": {}},
    )

    assert response.status_code == 422
    assert "can't be read" in response.json()["detail"]


def _landmarked(view: CameraView, effective_from: int, x: float | None) -> Calibration:
    """A Calibration with Near Baseline Left placed at `x`, or with no Landmarks when None."""
    landmarks = {} if x is None else {Landmark.NEAR_BASELINE_LEFT: PlacedLandmark(x, 0.5, 0)}
    return Calibration(view, effective_from, effective_from, landmarks)


@pytest.mark.parametrize(
    ("calibrations", "want_x"),
    [
        pytest.param(
            [_landmarked(CameraView.MAIN, 0, 0.1), _landmarked(CameraView.MAIN, 200, 0.2)],
            0.2,
            id="only-a-later-one",
        ),
        pytest.param(
            [
                _landmarked(CameraView.MAIN, 10, 0.1),
                _landmarked(CameraView.MAIN, 90, 0.2),
                _landmarked(CameraView.MAIN, 110, 0.3),
            ],
            0.1,
            id="earlier-beats-a-closer-later-one",
        ),
        pytest.param(
            [
                _landmarked(CameraView.MAIN, 10, 0.1),
                _landmarked(CameraView.MAIN, 50, None),
                _landmarked(CameraView.MAIN, 90, 0.2),
            ],
            0.1,
            id="nearest-without-landmarks-is-skipped",
        ),
        pytest.param(
            [
                _landmarked(CameraView.MAIN, 0, 0.1),
                _landmarked(CameraView.SIDELINE, 80, 0.2),
                _landmarked(CameraView.MAIN, 90, 0.3),
            ],
            0.1,
            id="other-camera-view-is-ignored",
        ),
        pytest.param(
            [_landmarked(CameraView.MAIN, 10, 0.1), _landmarked(CameraView.MAIN, 100, 0.2)],
            0.1,
            id="the-one-in-effect-is-excluded",
        ),
        pytest.param(
            [
                _landmarked(CameraView.MAIN, 10, 0.1),
                _landmarked(CameraView.MAIN, 50, 0.2),
                _landmarked(CameraView.MAIN, 90, 0.3),
            ],
            0.2,
            id="latest-earlier-one-wins",
        ),
        pytest.param(
            [
                _landmarked(CameraView.MAIN, 0, 0.1),
                _landmarked(CameraView.MAIN, 300, 0.3),
                _landmarked(CameraView.MAIN, 150, 0.2),
            ],
            0.2,
            id="earliest-later-one-wins",
        ),
        pytest.param([_landmarked(CameraView.MAIN, 0, 0.1)], None, id="no-other-calibration"),
    ],
)
def test_prior_landmarks_come_from_the_views_nearest_other_calibration(
    calibrations: list[Calibration], want_x: float | None
) -> None:
    prior = _prior_landmarks(calibrations, CameraView.MAIN, 100)

    if want_x is None:
        assert prior is None
    else:
        assert prior == {Landmark.NEAR_BASELINE_LEFT: ImagePoint(want_x, 0.5)}


def test_camera_motion_rejects_invalid_frame_windows_and_missing_matches(
    client: TestClient, db: Path
) -> None:
    match_id = add_match(db)

    assert (
        client.get(
            f"/api/matches/{match_id}/camera-motion/frames?start_frame=20&end_frame=10"
        ).status_code
        == 422
    )
    assert (
        client.get(
            f"/api/matches/{match_id}/camera-motion/frames?start_frame=0&end_frame=20000"
        ).status_code
        == 422
    )
    assert client.get(f"/api/matches/{uuid4()}/camera-motion").status_code == 404
    assert client.post(f"/api/matches/{uuid4()}/camera-motion/track").status_code == 404
    assert client.post(f"/api/matches/{uuid4()}/camera-motion/{uuid4()}/cancel").status_code == 404
    assert (
        client.post(f"/api/matches/{uuid4()}/camera-motion/{uuid4()}/reorder", json={}).status_code
        == 404
    )
    no_video = client.post(f"/api/matches/{match_id}/camera-motion/track")
    assert no_video.status_code == 422
    assert "Download and convert footage first" in no_video.json()["detail"]


def test_camera_motion_service_background_jobs_dedupe_supersede_and_report_errors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from pb_tokei.annotate.motion import CameraMotionService

    video = tmp_path / "match.60fps.mp4"
    video.write_bytes(b"video")
    service = CameraMotionService(tmp_path / "cache")
    match_id = MatchId(uuid4())
    segments = [PlaySegment(0, 10, CameraView.MAIN)]
    cal_a = [Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))]

    def shifted_cal(delta_x: float) -> list[Calibration]:
        moved = dict(MAIN.placed(0))
        moved[Landmark.NEAR_BASELINE_LEFT] = PlacedLandmark(
            min(1.0, moved[Landmark.NEAR_BASELINE_LEFT].x + delta_x),
            moved[Landmark.NEAR_BASELINE_LEFT].y,
            0,
        )
        return [Calibration(CameraView.MAIN, 0, 0, moved)]

    cal_b = shifted_cal(0.01)
    cal_c = shifted_cal(0.02)

    started_events: list[threading.Event] = []
    release_events: list[threading.Event] = []
    cancel_events: list[threading.Event | None] = []
    calls = 0

    def blocking_track_span(
        _video: Path,
        span: camera_motion.CalibrationSpan,
        _base: object,
        *,
        cancel: threading.Event | None = None,
        on_progress: Callable[[int, int], None] | None = None,
    ) -> camera_motion.SpanMotion:
        nonlocal calls
        idx = calls
        calls += 1
        cancel_events.append(cancel)
        if on_progress is not None:
            on_progress(5, span.frame_count)
        started_events[idx].set()
        release_events[idx].wait(timeout=5.0)
        if cancel is not None and cancel.is_set():
            raise camera_motion.TrackingCancelledError("cancelled")
        return _fake_span_motion(span)

    monkeypatch.setattr(camera_motion, "track_span", blocking_track_span)

    try:
        started_events.append(threading.Event())
        release_events.append(threading.Event())
        service.enqueue(match_id, video, segments, cal_a)
        first = service.status(match_id, video, segments, cal_a)
        assert first.status is CameraMotionStatus.TRACKING
        assert started_events[0].wait(timeout=5.0)

        service.enqueue(match_id, video, segments, cal_a)
        second = service.status(match_id, video, segments, cal_a)
        assert second.status is CameraMotionStatus.TRACKING
        assert second.progress == round(100.0 * 5 / 11, 1)
        assert second.spans[0].item_id == first.spans[0].item_id
        assert calls == 1

        idle_b = service.status(match_id, video, segments, cal_b)
        assert idle_b.status is CameraMotionStatus.IDLE
        assert idle_b.spans[0].status == "pending"

        started_events.append(threading.Event())
        release_events.append(threading.Event())
        service.enqueue(match_id, video, segments, cal_b)
        third = service.status(match_id, video, segments, cal_b)
        assert third.status is CameraMotionStatus.TRACKING
        assert cancel_events[0] is not None and cancel_events[0].is_set()
        release_events[0].set()
        assert started_events[1].wait(timeout=5.0)
        assert calls == 2

        cached_a, _ = service.cache.load_cached(video, segments, cal_a)
        assert cached_a.spans == ()
        assert (
            service.status(match_id, video, segments, cal_b).status is CameraMotionStatus.TRACKING
        )

        joiner_entered = threading.Event()
        joiner_done = threading.Event()

        def join_b() -> None:
            joiner_entered.set()
            for ev in service.enqueue(match_id, video, segments, cal_b):
                ev.wait()
            joiner_done.set()

        joiner = threading.Thread(target=join_b, daemon=True)
        joiner.start()
        assert joiner_entered.wait(timeout=5.0)
        assert not joiner_done.wait(timeout=0.05)
        release_events[1].set()
        assert joiner_done.wait(timeout=5.0)
        assert calls == 2
        assert service.status(match_id, video, segments, cal_b).status is CameraMotionStatus.READY

        def failing_track_span(*_args: object, **_kwargs: object) -> camera_motion.SpanMotion:
            raise RuntimeError("corrupt stream")

        monkeypatch.setattr(camera_motion, "track_span", failing_track_span)
        for ev in service.enqueue(match_id, video, segments, cal_c):
            ev.wait()
        errored = service.status(match_id, video, segments, cal_c)
        assert errored.status is CameraMotionStatus.ERROR
        assert errored.error == "corrupt stream"
        assert errored.spans[0].status == "error"
        assert errored.spans[0].error == "corrupt stream"
    finally:
        for ev in release_events:
            ev.set()
        service.close()


def test_camera_motion_queue_priority_progress_and_uncalibrated_segments(
    db: Path, tmp_path: Path, static_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app = create_app(db, static_dir=static_dir)
    seg0 = {"start_frame": 0, "end_frame": 19, "camera_view": "main"}
    seg1 = {"start_frame": 30, "end_frame": 49, "camera_view": "main"}
    seg2 = {"start_frame": 60, "end_frame": 79, "camera_view": "main"}
    uncal = {"start_frame": 80, "end_frame": 89, "camera_view": "sideline"}
    other0 = {"start_frame": 100, "end_frame": 119, "camera_view": "main"}
    other1 = {"start_frame": 120, "end_frame": 139, "camera_view": "main"}
    main_cal = [_calibration_payload(CameraView.MAIN, 0, 0)]

    at_quarter = threading.Event()
    advance_progress = threading.Event()
    at_three_quarters = threading.Event()
    release = threading.Event()
    concurrency_lock = threading.Lock()
    active_workers = 0
    max_concurrent = 0
    tracked_starts: list[int] = []

    def controlled_track_span(
        _video: Path,
        span: camera_motion.CalibrationSpan,
        _base: object,
        *,
        cancel: threading.Event | None = None,
        on_progress: Callable[[int, int], None] | None = None,
    ) -> camera_motion.SpanMotion:
        nonlocal active_workers, max_concurrent
        with concurrency_lock:
            active_workers += 1
            max_concurrent = max(max_concurrent, active_workers)
            tracked_starts.append(span.start_frame)
        try:
            if span.start_frame == 0:
                if on_progress is not None:
                    on_progress(5, span.frame_count)
                at_quarter.set()
                assert advance_progress.wait(timeout=5.0)
                if on_progress is not None:
                    on_progress(15, span.frame_count)
                at_three_quarters.set()
                assert release.wait(timeout=5.0)
            if cancel is not None and cancel.is_set():
                raise camera_motion.TrackingCancelledError("cancelled")
            return _fake_span_motion(span)
        finally:
            with concurrency_lock:
                active_workers -= 1

    monkeypatch.setattr(camera_motion, "track_span", controlled_track_span)

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        match_a = _setup_motion_match(
            client, db, tmp_path, [seg0, seg1, seg2, uncal], main_cals=main_cal
        )
        match_b = _setup_motion_match(client, db, tmp_path, [other0, other1], main_cals=main_cal)
        url_a = f"/api/matches/{match_a}/camera-motion"
        url_b = f"/api/matches/{match_b}/camera-motion"

        before = client.get(url_a).json()
        assert before["status"] == "idle"
        assert before["progress"] == 0.0
        assert before["queue"] == []
        assert [(s["calibrated"], s["status"]) for s in before["spans"]] == [
            (True, "pending"),
            (True, "pending"),
            (True, "pending"),
            (False, "pending"),
        ]
        assert (
            client.post(f"{url_a}/track", headers={"Origin": "https://evil.test"}).status_code
            == 403
        )
        rejected = client.post(f"{url_a}/track", json={"segments": [uncal]})
        assert rejected.status_code == 422
        assert "working Calibration" in rejected.json()["detail"]
        assert client.post(f"{url_a}/track", json={"segments": []}).status_code == 422
        assert (
            client.post(
                f"{url_a}/track",
                json={"segments": [{"start_frame": 1, "end_frame": 2, "camera_view": "main"}]},
            ).status_code
            == 422
        )

        try:
            assert client.post(f"{url_a}/track", json={"segments": [seg0]}).status_code == 200
            assert at_quarter.wait(timeout=5.0)
            quarter = client.get(url_a).json()
            assert quarter["status"] == "tracking"
            assert quarter["progress"] == 25.0

            advance_progress.set()
            assert at_three_quarters.wait(timeout=5.0)
            three_quarters = client.get(url_a).json()
            assert three_quarters["progress"] == 75.0

            assert client.post(f"{url_a}/track", json={"priority_frame": 65}).status_code == 200
            assert client.post(f"{url_b}/track").status_code == 200

            queued_a = client.get(url_a).json()
            assert [item["start_frame"] for item in queued_a["queue"]] == [0, 60, 30, 100, 120]
            assert [item["match_id"] for item in queued_a["queue"]] == [
                str(match_a),
                str(match_a),
                str(match_a),
                str(match_b),
                str(match_b),
            ]
            assert [item["status"] for item in queued_a["queue"]] == ["running"] + ["queued"] * 4
            assert [(s["calibrated"], s["status"]) for s in queued_a["spans"]] == [
                (True, "running"),
                (True, "queued"),
                (True, "queued"),
                (False, "pending"),
            ]

            queued_b = client.get(url_b).json()
            assert queued_b["status"] == "tracking"
            assert queued_b["progress"] == 0.0
            assert queued_b["queue"] == queued_a["queue"]
        finally:
            advance_progress.set()
            release.set()

        done_b = client.post(f"{url_b}/track", json={"segments": [other1], "wait": True}).json()
        assert done_b["status"] == "ready"
        assert done_b["tracked_spans"] == 2
        assert done_b["total_spans"] == 2
        assert done_b["progress"] == 100.0
        assert done_b["queue"] == []

        done_a = client.get(url_a).json()
        assert done_a["status"] == "ready"
        assert done_a["tracked_spans"] == 3
        assert done_a["total_spans"] == 4
        assert done_a["progress"] == 75.0
        assert done_a["queue"] == []
        assert [(s["calibrated"], s["tracked"], s["status"]) for s in done_a["spans"]] == [
            (True, True, "done"),
            (True, True, "done"),
            (True, True, "done"),
            (False, False, "pending"),
        ]
        assert max_concurrent == 1
        assert tracked_starts == [0, 60, 30, 100, 120]

    fresh = create_app(db, static_dir=static_dir)
    with TestClient(fresh, base_url=LOCAL) as client:
        status = client.get(url_a).json()
        assert status["queue"] == []
        assert [(s["status"], s["item_id"]) for s in status["spans"]] == [
            ("done", None),
            ("done", None),
            ("done", None),
            ("pending", None),
        ]


def test_camera_motion_reorder_across_matches_and_rejects_invalid_moves(
    db: Path, tmp_path: Path, static_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app = create_app(db, static_dir=static_dir)
    seg0 = {"start_frame": 0, "end_frame": 19, "camera_view": "main"}
    seg1 = {"start_frame": 30, "end_frame": 49, "camera_view": "main"}
    seg2 = {"start_frame": 60, "end_frame": 79, "camera_view": "main"}
    other0 = {"start_frame": 100, "end_frame": 119, "camera_view": "main"}
    other1 = {"start_frame": 120, "end_frame": 139, "camera_view": "main"}
    main_cal = [_calibration_payload(CameraView.MAIN, 0, 0)]

    started = threading.Event()
    release = threading.Event()
    tracked_starts: list[int] = []

    def blocking_track_span(
        _video: Path,
        span: camera_motion.CalibrationSpan,
        _base: object,
        *,
        cancel: threading.Event | None = None,
        on_progress: object = None,
    ) -> camera_motion.SpanMotion:
        tracked_starts.append(span.start_frame)
        if span.start_frame == 0:
            started.set()
            assert release.wait(timeout=5.0)
        if cancel is not None and cancel.is_set():
            raise camera_motion.TrackingCancelledError("cancelled")
        return _fake_span_motion(span)

    monkeypatch.setattr(camera_motion, "track_span", blocking_track_span)

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        match_a = _setup_motion_match(client, db, tmp_path, [seg0, seg1, seg2], main_cals=main_cal)
        match_b = _setup_motion_match(client, db, tmp_path, [other0, other1], main_cals=main_cal)
        url_a = f"/api/matches/{match_a}/camera-motion"
        url_b = f"/api/matches/{match_b}/camera-motion"

        try:
            assert client.post(f"{url_a}/track").status_code == 200
            assert started.wait(timeout=5.0)
            assert client.post(f"{url_b}/track").status_code == 200

            initial = client.get(url_a).json()
            assert [item["start_frame"] for item in initial["queue"]] == [0, 30, 60, 100, 120]
            running_id, a1_id, a2_id, b0_id, b1_id = [item["id"] for item in initial["queue"]]

            assert client.post(f"{url_a}/{running_id}/reorder", json={}).status_code == 409
            assert (
                client.post(
                    f"{url_a}/{a2_id}/reorder", json={"relative_to": running_id}
                ).status_code
                == 409
            )
            assert (
                client.post(
                    f"{url_a}/{a2_id}/reorder", json={"relative_to": str(uuid4())}
                ).status_code
                == 409
            )
            assert client.post(f"{url_a}/{uuid4()}/reorder", json={}).status_code == 404
            assert client.post(f"{url_b}/{a2_id}/reorder", json={}).status_code == 404

            unchanged = client.post(f"{url_a}/{a2_id}/reorder", json={"relative_to": a2_id}).json()
            assert unchanged["queue"] == initial["queue"]

            to_front = client.post(f"{url_b}/{b1_id}/reorder", json={"relative_to": None}).json()
            assert [item["start_frame"] for item in to_front["queue"]] == [0, 120, 30, 60, 100]

            moved_after = client.post(
                f"{url_a}/{a2_id}/reorder",
                json={"relative_to": b0_id, "placement": "after"},
            ).json()
            assert [item["start_frame"] for item in moved_after["queue"]] == [0, 120, 30, 100, 60]

            moved_before = client.post(
                f"{url_b}/{b0_id}/reorder",
                json={"relative_to": a1_id, "placement": "before"},
            ).json()
            assert [item["start_frame"] for item in moved_before["queue"]] == [0, 120, 100, 30, 60]
        finally:
            release.set()

        done = client.post(f"{url_a}/track", json={"segments": [seg2], "wait": True}).json()
        assert done["queue"] == []
        assert tracked_starts == [0, 120, 100, 30, 60]


def test_camera_motion_cancel_waiting_and_running_discards_partial_cache(
    db: Path, tmp_path: Path, static_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app = create_app(db, static_dir=static_dir)
    seg0 = {"start_frame": 0, "end_frame": 39, "camera_view": "main"}
    seg1 = {"start_frame": 50, "end_frame": 69, "camera_view": "main"}
    seg2 = {"start_frame": 80, "end_frame": 99, "camera_view": "main"}
    other0 = {"start_frame": 110, "end_frame": 129, "camera_view": "main"}
    two_cals = [
        _calibration_payload(CameraView.MAIN, 0, 0),
        _calibration_payload(CameraView.MAIN, 20, 20),
    ]

    second_span_started = threading.Event()
    release = threading.Event()
    tracked_bounds: list[tuple[int, int]] = []

    def blocking_second_span(
        _video: Path,
        span: camera_motion.CalibrationSpan,
        _base: object,
        *,
        cancel: threading.Event | None = None,
        on_progress: object = None,
    ) -> camera_motion.SpanMotion:
        tracked_bounds.append((span.start_frame, span.end_frame))
        if span.start_frame == 20:
            second_span_started.set()
            assert release.wait(timeout=5.0)
            if cancel is not None and cancel.is_set():
                raise camera_motion.TrackingCancelledError("cancelled")
        return _fake_span_motion(span)

    monkeypatch.setattr(camera_motion, "track_span", blocking_second_span)

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        match_a = _setup_motion_match(client, db, tmp_path, [seg0, seg1, seg2], main_cals=two_cals)
        match_b = _setup_motion_match(client, db, tmp_path, [other0], main_cals=[two_cals[0]])
        url_a = f"/api/matches/{match_a}/camera-motion"
        url_b = f"/api/matches/{match_b}/camera-motion"

        try:
            assert client.post(f"{url_a}/track").status_code == 200
            assert second_span_started.wait(timeout=5.0)
            assert client.post(f"{url_b}/track").status_code == 200

            initial = client.get(url_a).json()
            assert [item["start_frame"] for item in initial["queue"]] == [0, 50, 80, 110]
            running_id, wait_cancel_id, _wait_keep_id, _other_id = [
                item["id"] for item in initial["queue"]
            ]

            assert client.post(f"{url_b}/{running_id}/cancel").status_code == 404
            assert client.post(f"{url_a}/{uuid4()}/cancel").status_code == 404

            after_wait_cancel = client.post(f"{url_a}/{wait_cancel_id}/cancel").json()
            assert [s["status"] for s in after_wait_cancel["spans"]] == [
                "running",
                "cancelled",
                "queued",
            ]
            assert [item["start_frame"] for item in after_wait_cancel["queue"]] == [0, 80, 110]

            cancelling = client.post(f"{url_a}/{running_id}/cancel").json()
            assert cancelling["spans"][0]["status"] == "running"
            assert cancelling["spans"][0]["cancelling"] is True
            assert [item["start_frame"] for item in cancelling["queue"]] == [0, 80, 110]
        finally:
            release.set()

        done_b = client.post(f"{url_b}/track", json={"segments": [other0], "wait": True}).json()
        assert done_b["status"] == "ready"
        assert done_b["spans"][0]["status"] == "done"

        done_a = client.get(url_a).json()
        assert done_a["queue"] == []
        assert [(s["status"], s["cancelling"], s["tracked"]) for s in done_a["spans"]] == [
            ("cancelled", False, False),
            ("cancelled", False, False),
            ("done", False, True),
        ]
        assert tracked_bounds == [(0, 19), (20, 39), (80, 99), (110, 129)]
        video = tmp_path / "footage" / "abc123.60fps.mp4"
        domain_cals = [
            Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0)),
            Calibration(CameraView.MAIN, 20, 20, MAIN.placed(20)),
        ]
        cached, _missing = app.state.rally_logs.current.motion.cache.load_cached(
            video, [PlaySegment(0, 39, CameraView.MAIN)], domain_cals
        )
        assert cached.spans == ()


def test_camera_motion_calibration_edit_supersedes_only_affected_cancelled_segment(
    db: Path, tmp_path: Path, static_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app = create_app(db, static_dir=static_dir)
    seg0 = {"start_frame": 0, "end_frame": 19, "camera_view": "main"}
    seg1 = {"start_frame": 30, "end_frame": 49, "camera_view": "main"}
    cal0 = _calibration_payload(CameraView.MAIN, 0, 0)
    cal1 = _calibration_payload(CameraView.MAIN, 30, 30)

    started = threading.Event()
    release = threading.Event()
    block_first = True
    tracked_bounds: list[tuple[int, int]] = []

    def track_span_stub(
        _video: Path,
        span: camera_motion.CalibrationSpan,
        _base: object,
        *,
        cancel: threading.Event | None = None,
        on_progress: object = None,
    ) -> camera_motion.SpanMotion:
        tracked_bounds.append((span.start_frame, span.end_frame))
        if block_first and span.start_frame == 0:
            started.set()
            assert release.wait(timeout=5.0)
        if cancel is not None and cancel.is_set():
            raise camera_motion.TrackingCancelledError("cancelled")
        return _fake_span_motion(span)

    monkeypatch.setattr(camera_motion, "track_span", track_span_stub)

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        match_id = _setup_motion_match(client, db, tmp_path, [seg0, seg1], main_cals=[cal0, cal1])
        url = f"/api/matches/{match_id}/camera-motion"

        try:
            assert client.post(f"{url}/track").status_code == 200
            assert started.wait(timeout=5.0)
            running_id, waiting_id = [item["id"] for item in client.get(url).json()["queue"]]
            assert client.post(f"{url}/{waiting_id}/cancel").status_code == 200
            assert client.post(f"{url}/{running_id}/cancel").status_code == 200
        finally:
            release.set()

        _wait_until(lambda: client.get(url).json()["queue"] == [])
        cancelled = client.get(url).json()
        assert [s["status"] for s in cancelled["spans"]] == ["cancelled", "cancelled"]

        block_first = False
        tracked_bounds.clear()
        auto = client.post(f"{url}/track", json={"wait": True}).json()
        assert tracked_bounds == []
        assert [s["status"] for s in auto["spans"]] == ["cancelled", "cancelled"]

        edited_cal0 = _calibration_payload(CameraView.MAIN, 0, 0, shift_x=0.01)
        assert (
            client.put(
                f"/api/matches/{match_id}/calibrations/main", json=[edited_cal0, cal1]
            ).status_code
            == 200
        )
        after_edit = client.get(url).json()
        assert after_edit["status"] == "idle"
        assert [(s["status"], s["item_id"] is None) for s in after_edit["spans"]] == [
            ("pending", True),
            ("cancelled", False),
        ]

        retracked = client.post(f"{url}/track", json={"wait": True}).json()
        assert tracked_bounds == [(0, 19)]
        assert [(s["status"], s["tracked"]) for s in retracked["spans"]] == [
            ("done", True),
            ("cancelled", False),
        ]


@pytest.mark.parametrize("edit", ["bounds", "split", "camera-view"])
def test_camera_motion_play_segment_edit_supersedes_only_changed_segment(
    db: Path, tmp_path: Path, static_dir: Path, monkeypatch: pytest.MonkeyPatch, edit: str
) -> None:
    app = create_app(db, static_dir=static_dir)
    seg_a = {"start_frame": 0, "end_frame": 19, "camera_view": "main"}
    seg_b = {"start_frame": 30, "end_frame": 49, "camera_view": "main"}
    seg_c = {"start_frame": 60, "end_frame": 79, "camera_view": "main"}
    seg_d = {"start_frame": 90, "end_frame": 109, "camera_view": "main"}

    block_a = False
    started = threading.Event()
    release = threading.Event()
    a_cancel: threading.Event | None = None

    def track_span_stub(
        _video: Path,
        span: camera_motion.CalibrationSpan,
        _base: object,
        *,
        cancel: threading.Event | None = None,
        on_progress: object = None,
    ) -> camera_motion.SpanMotion:
        nonlocal a_cancel
        if block_a and span.start_frame == 0 and span.end_frame == 19:
            a_cancel = cancel
            started.set()
            assert release.wait(timeout=5.0)
        if cancel is not None and cancel.is_set():
            raise camera_motion.TrackingCancelledError("cancelled")
        return _fake_span_motion(span)

    monkeypatch.setattr(camera_motion, "track_span", track_span_stub)

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        match_id = _setup_motion_match(
            client,
            db,
            tmp_path,
            [seg_a, seg_b, seg_c, seg_d],
            main_cals=[_calibration_payload(CameraView.MAIN, 0, 0)],
            sideline_cals=[_calibration_payload(CameraView.SIDELINE, 0, 0)],
        )
        match_url = f"/api/matches/{match_id}"
        motion_url = f"{match_url}/camera-motion"

        pre = client.post(f"{motion_url}/track", json={"segments": [seg_d], "wait": True}).json()
        assert pre["spans"][3]["status"] == "done"
        item_d = pre["spans"][3]["item_id"]

        block_a = True
        try:
            assert client.post(f"{motion_url}/track").status_code == 200
            assert started.wait(timeout=5.0)
            running_state = client.get(motion_url).json()
            item_b = running_state["spans"][1]["item_id"]
            item_c = running_state["spans"][2]["item_id"]
            assert client.post(f"{motion_url}/{item_c}/cancel").status_code == 200

            if edit == "bounds":
                changed = [{"start_frame": 0, "end_frame": 15, "camera_view": "main"}]
            elif edit == "split":
                changed = [
                    {"start_frame": 0, "end_frame": 9, "camera_view": "main"},
                    {"start_frame": 10, "end_frame": 19, "camera_view": "main"},
                ]
            else:
                changed = [{"start_frame": 0, "end_frame": 19, "camera_view": "sideline"}]

            assert (
                client.put(
                    f"{match_url}/play-segments", json=[*changed, seg_b, seg_c, seg_d]
                ).status_code
                == 200
            )
            assert a_cancel is not None and a_cancel.is_set()

            after_edit = client.get(motion_url).json()
            assert [s["status"] for s in after_edit["spans"]] == ["pending"] * len(changed) + [
                "queued",
                "cancelled",
                "done",
            ]
            assert [s["item_id"] for s in after_edit["spans"][len(changed) :]] == [
                item_b,
                item_c,
                item_d,
            ]
        finally:
            release.set()

        finished_b = client.post(
            f"{motion_url}/track", json={"segments": [seg_b], "wait": True}
        ).json()
        assert [s["status"] for s in finished_b["spans"]] == ["pending"] * len(changed) + [
            "done",
            "cancelled",
            "done",
        ]
        assert (
            client.put(f"{match_url}/play-segments", json=[seg_a, seg_b, seg_c, seg_d]).status_code
            == 200
        )
        restored = client.get(motion_url).json()
        assert [s["status"] for s in restored["spans"]] == ["pending", "done", "cancelled", "done"]


def test_camera_motion_reconcile_supersedes_off_reference_segment_when_ref_seg_changes(
    db: Path, tmp_path: Path, static_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app = create_app(db, static_dir=static_dir)
    seg_ref = {"start_frame": 0, "end_frame": 19, "camera_view": "main"}
    seg_later = {"start_frame": 30, "end_frame": 49, "camera_view": "main"}
    seg_side = {"start_frame": 60, "end_frame": 79, "camera_view": "sideline"}

    main_cal = _calibration_payload(CameraView.MAIN, 0, 5)
    off_ref_lm = next(iter(main_cal["landmarks"]))
    main_cal["landmarks"][off_ref_lm]["frame"] = 15
    side_cal = _calibration_payload(CameraView.SIDELINE, 60, 60)

    monkeypatch.setattr(
        camera_motion,
        "register_frames_to_reference",
        lambda _video, _ref, frames, **_kwargs: {f: np.eye(3, dtype=np.float64) for f in frames},
    )

    block_later = True
    started = threading.Event()
    release = threading.Event()
    later_cancels: list[threading.Event] = []
    tracked_starts: list[int] = []

    def track_span_stub(
        _video: Path,
        span: camera_motion.CalibrationSpan,
        _base: object,
        *,
        cancel: threading.Event | None = None,
        on_progress: object = None,
    ) -> camera_motion.SpanMotion:
        tracked_starts.append(span.start_frame)
        if block_later and span.start_frame == 30:
            assert cancel is not None
            later_cancels.append(cancel)
            started.set()
            assert release.wait(timeout=5.0)
        if cancel is not None and cancel.is_set():
            raise camera_motion.TrackingCancelledError("cancelled")
        return _fake_span_motion(span)

    monkeypatch.setattr(camera_motion, "track_span", track_span_stub)

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        match_id = _setup_motion_match(
            client,
            db,
            tmp_path,
            [seg_ref, seg_later, seg_side],
            main_cals=[main_cal],
            sideline_cals=[side_cal],
        )
        match_url = f"/api/matches/{match_id}"
        motion_url = f"{match_url}/camera-motion"

        try:
            assert (
                client.post(f"{motion_url}/track", json={"segments": [seg_later]}).status_code
                == 200
            )
            assert started.wait(timeout=5.0)
            assert (
                client.post(f"{motion_url}/track", json={"segments": [seg_side]}).status_code == 200
            )
            side_item_id = client.get(motion_url).json()["spans"][2]["item_id"]

            shrunk_ref = {"start_frame": 0, "end_frame": 10, "camera_view": "main"}
            assert (
                client.put(
                    f"{match_url}/play-segments", json=[shrunk_ref, seg_later, seg_side]
                ).status_code
                == 200
            )
            assert later_cancels[0].is_set()
            after_shrink = client.get(motion_url).json()
            assert after_shrink["spans"][1]["status"] == "pending"
            assert after_shrink["spans"][1]["item_id"] is None
            assert after_shrink["spans"][2]["status"] == "queued"
            assert after_shrink["spans"][2]["item_id"] == side_item_id
        finally:
            release.set()

        assert (
            client.post(f"{motion_url}/track", json={"segments": [seg_side], "wait": True}).json()[
                "spans"
            ][2]["status"]
            == "done"
        )

        started.clear()
        release.clear()
        try:
            assert (
                client.post(f"{motion_url}/track", json={"segments": [seg_later]}).status_code
                == 200
            )
            assert started.wait(timeout=5.0)
            later_id = client.get(motion_url).json()["spans"][1]["item_id"]
            assert client.post(f"{motion_url}/{later_id}/cancel").status_code == 200
        finally:
            release.set()

        _wait_until(lambda: client.get(motion_url).json()["queue"] == [])
        assert client.get(motion_url).json()["spans"][1]["status"] == "cancelled"

        block_later = False
        tracked_starts.clear()
        client.post(f"{motion_url}/track", json={"wait": True})
        assert 30 not in tracked_starts
        assert client.get(motion_url).json()["spans"][1]["status"] == "cancelled"

        resized_ref = {"start_frame": 0, "end_frame": 14, "camera_view": "main"}
        assert (
            client.put(
                f"{match_url}/play-segments", json=[resized_ref, seg_later, seg_side]
            ).status_code
            == 200
        )
        assert client.get(motion_url).json()["spans"][1]["status"] == "pending"

        tracked_starts.clear()
        retracked = client.post(f"{motion_url}/track", json={"wait": True}).json()
        assert 30 in tracked_starts
        assert retracked["spans"][1]["status"] == "done"


def test_camera_motion_continues_after_error_and_retries_only_requested_segment(
    db: Path, tmp_path: Path, static_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app = create_app(db, static_dir=static_dir)
    seg0 = {"start_frame": 0, "end_frame": 19, "camera_view": "main"}
    seg1 = {"start_frame": 30, "end_frame": 49, "camera_view": "main"}

    calls: list[int] = []
    fail_once = True

    def failing_once_track_span(
        _video: Path,
        span: camera_motion.CalibrationSpan,
        _base: object,
        *,
        cancel: threading.Event | None = None,
        on_progress: object = None,
    ) -> camera_motion.SpanMotion:
        nonlocal fail_once
        calls.append(span.start_frame)
        if span.start_frame == 0 and fail_once:
            fail_once = False
            raise camera_motion.CameraMotionError("decoder failed")
        return _fake_span_motion(span)

    monkeypatch.setattr(camera_motion, "track_span", failing_once_track_span)

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        match_id = _setup_motion_match(
            client,
            db,
            tmp_path,
            [seg0, seg1],
            main_cals=[_calibration_payload(CameraView.MAIN, 0, 0)],
        )
        url = f"/api/matches/{match_id}/camera-motion"

        failed = client.post(f"{url}/track", json={"wait": True}).json()
        assert calls == [0, 30]
        assert failed["status"] == "error"
        assert failed["error"] == "decoder failed"
        assert failed["tracked_spans"] == 1
        assert failed["total_spans"] == 2
        assert failed["progress"] == 50.0
        assert failed["queue"] == []
        assert failed["spans"][0]["status"] == "error"
        assert failed["spans"][0]["error"] == "decoder failed"
        assert failed["spans"][0]["tracked"] is False
        assert failed["spans"][1]["status"] == "done"
        assert failed["spans"][1]["tracked"] is True
        errored_item_id = failed["spans"][0]["item_id"]

        auto = client.post(f"{url}/track", json={"wait": True}).json()
        assert calls == [0, 30]
        assert auto["spans"][0]["status"] == "error"
        assert auto["spans"][0]["item_id"] == errored_item_id

        retried = client.post(f"{url}/track", json={"segments": [seg0], "wait": True}).json()
        assert calls == [0, 30, 0]
        assert retried["status"] == "ready"
        assert retried["error"] is None
        assert retried["tracked_spans"] == 2
        assert retried["progress"] == 100.0
        assert retried["queue"] == []
        assert retried["spans"][0]["status"] == "done"
        assert retried["spans"][0]["tracked"] is True
        assert retried["spans"][0]["error"] is None
        assert retried["spans"][0]["item_id"] != errored_item_id


def test_camera_motion_requeue_cancelling_segment_appends_to_end_of_queue(
    db: Path, tmp_path: Path, static_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app = create_app(db, static_dir=static_dir)
    seg0 = {"start_frame": 0, "end_frame": 19, "camera_view": "main"}
    seg1 = {"start_frame": 30, "end_frame": 49, "camera_view": "main"}

    started = threading.Event()
    release = threading.Event()
    first_call = True
    calls: list[int] = []

    def track_span_stub(
        _video: Path,
        span: camera_motion.CalibrationSpan,
        _base: object,
        *,
        cancel: threading.Event | None = None,
        on_progress: object = None,
    ) -> camera_motion.SpanMotion:
        nonlocal first_call
        calls.append(span.start_frame)
        if span.start_frame == 0 and first_call:
            first_call = False
            started.set()
            assert release.wait(timeout=5.0)
        if cancel is not None and cancel.is_set():
            raise camera_motion.TrackingCancelledError("cancelled")
        return _fake_span_motion(span)

    monkeypatch.setattr(camera_motion, "track_span", track_span_stub)

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        match_id = _setup_motion_match(
            client,
            db,
            tmp_path,
            [seg0, seg1],
            main_cals=[_calibration_payload(CameraView.MAIN, 0, 0)],
        )
        url = f"/api/matches/{match_id}/camera-motion"

        try:
            assert client.post(f"{url}/track").status_code == 200
            assert started.wait(timeout=5.0)
            running_id = client.get(url).json()["queue"][0]["id"]
            cancelling = client.post(f"{url}/{running_id}/cancel").json()
            assert cancelling["spans"][0]["cancelling"] is True

            auto = client.post(f"{url}/track").json()
            assert auto["spans"][0]["cancelling"] is True
            assert auto["spans"][0]["item_id"] == running_id

            requeued = client.post(f"{url}/track", json={"segments": [seg0]}).json()
            assert [(item["start_frame"], item["status"]) for item in requeued["queue"]] == [
                (30, "queued"),
                (0, "queued"),
            ]
            retry_id = requeued["spans"][0]["item_id"]
            assert retry_id != running_id
            assert requeued["spans"][0]["status"] == "queued"
            assert requeued["spans"][0]["cancelling"] is False
        finally:
            release.set()

        complete = client.post(f"{url}/track", json={"segments": [seg0], "wait": True}).json()
        assert complete["status"] == "ready"
        assert complete["tracked_spans"] == 2
        assert complete["queue"] == []
        assert complete["spans"][0]["status"] == "done"
        assert complete["spans"][0]["item_id"] == retry_id
        assert complete["spans"][1]["status"] == "done"
        assert calls == [0, 30, 0]


def test_camera_motion_match_delete_cancels_only_deleted_match_items(
    db: Path, tmp_path: Path, static_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app = create_app(db, static_dir=static_dir)
    seg_a0 = {"start_frame": 0, "end_frame": 19, "camera_view": "main"}
    seg_a1 = {"start_frame": 30, "end_frame": 49, "camera_view": "main"}
    seg_b0 = {"start_frame": 60, "end_frame": 79, "camera_view": "main"}
    main_cal = [_calibration_payload(CameraView.MAIN, 0, 0)]

    started = threading.Event()
    release = threading.Event()
    cancels: list[threading.Event] = []
    calls: list[int] = []

    def track_span_stub(
        _video: Path,
        span: camera_motion.CalibrationSpan,
        _base: object,
        *,
        cancel: threading.Event | None = None,
        on_progress: object = None,
    ) -> camera_motion.SpanMotion:
        calls.append(span.start_frame)
        if span.start_frame == 0:
            assert cancel is not None
            cancels.append(cancel)
            started.set()
            assert release.wait(timeout=5.0)
        if cancel is not None and cancel.is_set():
            raise camera_motion.TrackingCancelledError("cancelled")
        return _fake_span_motion(span)

    monkeypatch.setattr(camera_motion, "track_span", track_span_stub)

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        match_a = _setup_motion_match(client, db, tmp_path, [seg_a0, seg_a1], main_cals=main_cal)
        match_b = _setup_motion_match(client, db, tmp_path, [seg_b0], main_cals=main_cal)
        url_a = f"/api/matches/{match_a}/camera-motion"
        url_b = f"/api/matches/{match_b}/camera-motion"

        try:
            assert client.post(f"{url_a}/track").status_code == 200
            assert started.wait(timeout=5.0)
            assert client.post(f"{url_b}/track").status_code == 200

            assert client.delete(f"/api/matches/{match_a}").status_code == 200
            assert cancels[0].is_set()

            after_delete = client.get(url_b).json()
            assert after_delete["spans"][0]["status"] == "queued"
            assert 30 not in [item["start_frame"] for item in after_delete["queue"]]
            assert 60 in [item["start_frame"] for item in after_delete["queue"]]
        finally:
            release.set()

        done_b = client.post(f"{url_b}/track", json={"wait": True}).json()
        assert done_b["status"] == "ready"
        assert done_b["tracked_spans"] == 1
        assert done_b["queue"] == []
        assert calls == [0, 60]

        video = tmp_path / "footage" / "abc123.60fps.mp4"
        cached_a, _missing = app.state.rally_logs.current.motion.cache.load_cached(
            video,
            [PlaySegment(0, 19, CameraView.MAIN), PlaySegment(30, 49, CameraView.MAIN)],
            [Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))],
        )
        assert cached_a.spans == ()


def test_camera_motion_partially_calibrated_segment_tracks_calibrated_tail_only(
    db: Path, tmp_path: Path, static_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app = create_app(db, static_dir=static_dir)
    tracked_bounds: list[tuple[int, int]] = []

    def fake_track_span(
        _video: Path, span: camera_motion.CalibrationSpan, _base: object, **_kwargs: object
    ) -> camera_motion.SpanMotion:
        tracked_bounds.append((span.start_frame, span.end_frame))
        return _fake_span_motion(span)

    monkeypatch.setattr(camera_motion, "track_span", fake_track_span)

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        incomplete_cal = _calibration_payload(CameraView.MAIN, 0, 0)
        incomplete_cal["landmarks"] = dict(list(incomplete_cal["landmarks"].items())[:2])
        match_id = _setup_motion_match(
            client,
            db,
            tmp_path,
            [{"start_frame": 0, "end_frame": 39, "camera_view": "main"}],
            main_cals=[incomplete_cal, _calibration_payload(CameraView.MAIN, 20, 20)],
        )
        url = f"/api/matches/{match_id}/camera-motion"
        done = client.post(f"{url}/track", json={"wait": True}).json()
        assert done["status"] == "ready"
        assert done["tracked_spans"] == 1
        assert tracked_bounds == [(20, 39)]
        assert done["spans"][0]["calibrated"] is True
        assert done["spans"][0]["tracked"] is True
        assert done["spans"][0]["mapped_frames"] == 20
        assert done["spans"][0]["unmapped_frames"] == 0

        frames = client.get(f"{url}/frames", params={"start_frame": 0, "end_frame": 39}).json()
        assert all(m is None for m in frames["court_to_image"][:20])
        assert all(u is False for u in frames["unmapped"][:20])
        assert all(m is not None for m in frames["court_to_image"][20:])
        assert all(u is False for u in frames["unmapped"][20:])


def test_camera_motion_multi_span_progress_and_cache_write_error(
    db: Path, tmp_path: Path, static_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app = create_app(db, static_dir=static_dir)
    span1_mid = threading.Event()
    span1_go = threading.Event()
    span2_mid = threading.Event()
    span2_go = threading.Event()

    def staged_track_span(
        _video: Path,
        span: camera_motion.CalibrationSpan,
        _base: object,
        *,
        on_progress: Callable[[int, int], None] | None = None,
        **_kwargs: object,
    ) -> camera_motion.SpanMotion:
        if span.start_frame == 0:
            if on_progress is not None:
                on_progress(10, span.frame_count)
            span1_mid.set()
            span1_go.wait(timeout=5.0)
        elif span.start_frame == 20:
            if on_progress is not None:
                on_progress(10, span.frame_count)
            span2_mid.set()
            span2_go.wait(timeout=5.0)
        return _fake_span_motion(span)

    monkeypatch.setattr(camera_motion, "track_span", staged_track_span)

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        match_id = _setup_motion_match(
            client,
            db,
            tmp_path,
            [
                {"start_frame": 0, "end_frame": 39, "camera_view": "main"},
                {"start_frame": 50, "end_frame": 69, "camera_view": "main"},
            ],
            main_cals=[
                _calibration_payload(CameraView.MAIN, 0, 0),
                _calibration_payload(CameraView.MAIN, 20, 20, shift_x=0.01),
            ],
        )
        url = f"/api/matches/{match_id}/camera-motion"
        try:
            assert (
                client.post(
                    f"{url}/track",
                    json={"segments": [{"start_frame": 0, "end_frame": 39, "camera_view": "main"}]},
                ).status_code
                == 200
            )
            assert span1_mid.wait(timeout=5.0)
            assert client.get(url).json()["progress"] == 25.0
            span1_go.set()

            assert span2_mid.wait(timeout=5.0)
            assert client.get(url).json()["progress"] == 75.0
        finally:
            span1_go.set()
            span2_go.set()

        done = client.post(
            f"{url}/track",
            json={
                "segments": [{"start_frame": 0, "end_frame": 39, "camera_view": "main"}],
                "wait": True,
            },
        ).json()
        assert done["spans"][0]["status"] == "done"

        service = app.state.rally_logs.current.motion
        real_put = service.cache.put
        fail_once = True

        from pb_tokei.calibration import Homography

        def flaky_put(
            video_path: Path,
            span: camera_motion.CalibrationSpan,
            base: Homography,
            motion: camera_motion.SpanMotion,
        ) -> None:
            nonlocal fail_once
            if span.start_frame == 50 and fail_once:
                fail_once = False
                raise OSError("disk full")
            real_put(video_path, span, base, motion)

        monkeypatch.setattr(service.cache, "put", flaky_put)
        assert (
            client.put(
                f"/api/matches/{match_id}/play-segments",
                json=[
                    {"start_frame": 0, "end_frame": 39, "camera_view": "main"},
                    {"start_frame": 50, "end_frame": 69, "camera_view": "main"},
                    {"start_frame": 80, "end_frame": 99, "camera_view": "main"},
                ],
            ).status_code
            == 200
        )
        after_fail = client.post(f"{url}/track", json={"wait": True}).json()
        assert [span["status"] for span in after_fail["spans"]] == ["done", "error", "done"]
        assert after_fail["spans"][1]["error"] == "disk full"


def test_camera_motion_status_recovers_from_torn_read_during_commit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from collections.abc import Mapping, Sequence

    from pb_tokei.annotate.motion import CameraMotionOut, CameraMotionService, CameraMotionStatus
    from pb_tokei.calibration import Matrix

    video = tmp_path / "match.60fps.mp4"
    video.write_bytes(b"video")
    service = CameraMotionService(tmp_path / "cache")
    match_id = MatchId(uuid4())
    segments = [PlaySegment(0, 10, CameraView.MAIN)]
    calibrations = [Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))]

    track_started = threading.Event()
    track_release = threading.Event()
    status_loaded_miss = threading.Event()
    allow_status_finish = threading.Event()
    real_load_cached = service.cache.load_cached
    paused_once = False
    track_calls = 0

    def slow_track_span(
        _video: Path, span: camera_motion.CalibrationSpan, _base: object, **_kwargs: object
    ) -> camera_motion.SpanMotion:
        nonlocal track_calls
        track_calls += 1
        track_started.set()
        track_release.wait(timeout=5.0)
        return _fake_span_motion(span)

    def paused_load_cached(
        video_path: Path,
        segs: Sequence[PlaySegment],
        cals: Sequence[Calibration],
        *,
        landmark_frame_to_ref: Mapping[tuple[CameraView, int], dict[int, Matrix]] | None = None,
    ):
        nonlocal paused_once
        result = real_load_cached(
            video_path, segs, cals, landmark_frame_to_ref=landmark_frame_to_ref
        )
        if (
            not paused_once
            and threading.current_thread().name == "status-reader"
            and not result[0].spans
        ):
            paused_once = True
            status_loaded_miss.set()
            allow_status_finish.wait(timeout=5.0)
        return result

    monkeypatch.setattr(camera_motion, "track_span", slow_track_span)
    monkeypatch.setattr(service.cache, "load_cached", paused_load_cached)

    try:
        done_events = service.enqueue(match_id, video, segments, calibrations)
        assert track_started.wait(timeout=5.0)

        out: list[CameraMotionOut] = []

        def read_status() -> None:
            out.append(service.status(match_id, video, segments, calibrations))

        reader = threading.Thread(target=read_status, name="status-reader", daemon=True)
        reader.start()
        assert status_loaded_miss.wait(timeout=5.0)

        track_release.set()
        assert done_events[0].wait(timeout=5.0)
        allow_status_finish.set()
        reader.join(timeout=5.0)

        snapshot = out[0]
        assert snapshot.status is CameraMotionStatus.READY
        assert snapshot.tracked_spans == 1
        assert snapshot.spans[0].tracked is True
        assert snapshot.spans[0].status == "done"

        assert service.enqueue(match_id, video, segments, calibrations) == []
        assert track_calls == 1
    finally:
        track_release.set()
        allow_status_finish.set()
        service.close()


# --- Switching Rally Log ----------------------------------------------------------------


def _open(client: TestClient, path: Path | str, *, create: bool = False) -> dict[str, object]:
    response = client.post("/api/rally-log", json={"path": str(path), "create": create})
    assert response.status_code == 200, response.text
    return response.json()


def test_switches_to_another_rally_log_and_remembers_it(
    client: TestClient, db: Path, tmp_path: Path
) -> None:
    add_match(db, tournament="In the first")
    other = tmp_path / "other.duckdb"
    add_match(other, tournament="In the other")

    switched = _open(client, other)

    assert switched["path"] == str(other.resolve())
    assert [m["tournament"] for m in client.get("/api/matches").json()] == ["In the other"]
    assert read_last_rally_log() == other.resolve()
    recent = client.get("/api/rally-log").json()["recent"]
    assert recent == [{"path": str(other.resolve()), "exists": True}]


def test_open_takes_a_relative_path_from_the_open_rally_logs_folder(
    client: TestClient, db: Path
) -> None:
    add_match(db)
    (db.parent / "sub").mkdir()
    other = db.parent / "sub" / "other.duckdb"
    add_match(other)

    assert _open(client, "sub/other.duckdb")["path"] == str(other.resolve())


def test_open_refuses_a_missing_file_or_one_that_is_not_a_rally_log(
    client: TestClient, db: Path, tmp_path: Path
) -> None:
    add_match(db)
    text = tmp_path / "notes.duckdb"
    text.write_text("not a database")
    foreign = tmp_path / "foreign.duckdb"
    with duckdb.connect(str(foreign)) as con:
        con.execute("CREATE TABLE things (x INTEGER)")

    missing = client.post("/api/rally-log", json={"path": str(tmp_path / "nope.duckdb")})
    not_db = client.post("/api/rally-log", json={"path": str(text)})
    not_log = client.post("/api/rally-log", json={"path": str(foreign)})

    assert missing.status_code == 404
    assert not_db.status_code == 422
    assert not_log.status_code == 422
    # Checking a foreign DuckDB file leaves it as it was, without the Rally Log schema.
    with duckdb.connect(str(foreign), read_only=True) as con:
        tables = con.execute("SELECT table_name FROM duckdb_tables()").fetchall()
    assert tables == [("things",)]
    assert client.get("/api/rally-log").json()["path"] == str(db.resolve())


def test_creates_an_empty_rally_log_and_switches_to_it(client: TestClient, db: Path) -> None:
    add_match(db)

    created = _open(client, "fresh", create=True)

    fresh = db.parent / "fresh.duckdb"
    assert created["path"] == str(fresh.resolve())
    assert RallyLog.is_rally_log(fresh)
    assert client.get("/api/matches").json() == []
    assert read_last_rally_log() == fresh.resolve()


def test_create_refuses_an_existing_file_or_a_missing_folder(
    client: TestClient, db: Path, tmp_path: Path
) -> None:
    add_match(db)

    exists = client.post("/api/rally-log", json={"path": str(db), "create": True})
    no_folder = client.post(
        "/api/rally-log", json={"path": str(tmp_path / "no" / "such.duckdb"), "create": True}
    )

    assert exists.status_code == 409
    assert no_folder.status_code == 422
    assert not (tmp_path / "no").exists()


def test_requests_naming_a_rally_log_the_app_has_left_are_refused(
    client: TestClient, db: Path, tmp_path: Path
) -> None:
    """A tab still on the old Rally Log can't save into the new one, nor read from it."""
    match_id = add_match(db)
    old = {"X-Rally-Log": quote(str(db.resolve()))}
    segments = [{"start_frame": 0, "end_frame": 9, "camera_view": "main"}]
    # A save sent before the switch lands in the Rally Log it was meant for.
    saved = client.put(f"/api/matches/{match_id}/play-segments", json=segments, headers=old)
    assert saved.status_code == 200
    other = tmp_path / "other.duckdb"
    other_match = add_match(other)
    _open(client, other)

    late = client.put(f"/api/matches/{other_match}/play-segments", json=[], headers=old)
    read = client.get("/api/matches", headers=old)

    assert late.status_code == 409
    assert read.status_code == 409
    assert str(other.resolve()) in late.json()["detail"]
    with RallyLog.open(db) as log:
        assert len(log.get_play_segments(match_id)) == 1
    current = {"X-Rally-Log": quote(str(other.resolve()))}
    assert client.get("/api/matches", headers=current).status_code == 200


def test_open_answers_503_for_a_rally_log_that_is_only_busy(
    client: TestClient, db: Path, tmp_path: Path
) -> None:
    """The CLI writing to a Rally Log makes it busy, not invalid: the operator should retry."""
    import subprocess
    import sys

    add_match(db)
    other = tmp_path / "other.duckdb"
    add_match(other)
    holder = subprocess.Popen(
        [
            sys.executable,
            "-c",
            "import duckdb, sys; c = duckdb.connect(sys.argv[1]); print('held', flush=True); "
            "sys.stdin.read()",
            str(other),
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        assert holder.stdout is not None and holder.stdout.readline().strip() == "held"
        busy = client.post("/api/rally-log", json={"path": str(other)})
    finally:
        holder.communicate("", timeout=10)

    assert busy.status_code == 503
    assert client.get("/api/rally-log").json()["path"] == str(db.resolve())
    assert _open(client, other)["path"] == str(other.resolve())


def test_video_names_its_rally_log_in_the_query(
    client: TestClient, db: Path, tmp_path: Path
) -> None:
    match_id = add_match(db)
    footage(tmp_path, converted=True)
    set_video(db, match_id, Path("footage/abc123.webm"))
    url = f"/api/matches/{match_id}/video"

    current = client.get(url, params={"rally_log": str(db.resolve())})
    _open(client, "other", create=True)
    stale = client.get(url, params={"rally_log": str(db.resolve())})

    assert current.status_code == 200
    assert stale.status_code == 409


def test_rally_log_header_is_percent_encoded(tmp_path: Path, static_dir: Path) -> None:
    folder = tmp_path / "Pickleball ピックル"
    folder.mkdir()
    db = folder / "log.duckdb"
    add_match(db)
    client = TestClient(create_app(db, static_dir=static_dir), base_url=LOCAL)

    response = client.get("/api/matches", headers={"X-Rally-Log": quote(str(db.resolve()))})

    assert response.status_code == 200


def test_starts_with_no_rally_log_until_one_is_chosen(tmp_path: Path, static_dir: Path) -> None:
    client = TestClient(
        create_app(None, static_dir=static_dir),
        base_url=LOCAL,
        headers={"Origin": LOCAL},
    )
    db = tmp_path / "log.duckdb"
    add_match(db)

    assert client.get("/api/rally-log").json() == {"path": None, "recent": []}
    assert client.get("/api/matches").status_code == 409

    _open(client, db)

    assert len(client.get("/api/matches").json()) == 1


class _BlockingTrack:
    """A Camera Motion job for a fresh Match, held running until `release` is set."""

    def __init__(
        self,
        client: TestClient,
        db: Path,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
        *,
        segments: list[dict[str, Any]] | None = None,
    ) -> None:
        self.segments = (
            [{"start_frame": 0, "end_frame": 10, "camera_view": "main"}]
            if segments is None
            else segments
        )
        self.match_id = _setup_motion_match(
            client,
            db,
            tmp_path,
            self.segments,
            main_cals=[_calibration_payload(CameraView.MAIN, 0, 0)],
        )

        assert isinstance(client.app, FastAPI)
        self.service = client.app.state.rally_logs.current.motion
        self.started = threading.Event()
        self.release = threading.Event()
        self.cancels: list[threading.Event] = []

        def blocking_track_span(
            _video: Path,
            span: camera_motion.CalibrationSpan,
            _base: object,
            *,
            cancel: threading.Event | None = None,
            on_progress: object = None,
        ) -> camera_motion.SpanMotion:
            assert cancel is not None
            self.cancels.append(cancel)
            self.started.set()
            self.release.wait(timeout=5.0)
            if cancel.is_set():
                raise camera_motion.TrackingCancelledError("cancelled")
            return _fake_span_motion(span)

        monkeypatch.setattr(camera_motion, "track_span", blocking_track_span)
        tracking = client.post(f"/api/matches/{self.match_id}/camera-motion/track").json()
        assert tracking["status"] == "tracking"
        assert self.started.wait(timeout=5.0)


def test_reopening_the_open_rally_log_keeps_its_camera_motion_jobs(
    db: Path, tmp_path: Path, static_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app = create_app(db, static_dir=static_dir)
    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        job = _BlockingTrack(client, db, tmp_path, monkeypatch)
        try:
            _open(client, db)
            assert app.state.rally_logs.current.motion is job.service
            assert not job.cancels[0].is_set()
        finally:
            job.release.set()


def test_switching_cancels_camera_motion_jobs_of_the_old_rally_log(
    db: Path, tmp_path: Path, static_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app = create_app(db, static_dir=static_dir)
    other = tmp_path / "elsewhere" / "other.duckdb"
    other.parent.mkdir()
    other_match = add_match(other)
    segments = [
        {"start_frame": 0, "end_frame": 10, "camera_view": "main"},
        {"start_frame": 20, "end_frame": 30, "camera_view": "main"},
    ]

    with (
        TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client,
        ThreadPoolExecutor() as executor,
    ):
        job = _BlockingTrack(client, db, tmp_path, monkeypatch, segments=segments)
        old_log = app.state.rally_logs.current
        old_service = job.service
        endpoint = f"/api/matches/{job.match_id}/camera-motion"
        try:
            switch = executor.submit(client.post, "/api/rally-log", json={"path": str(other)})
            assert job.cancels[0].wait(timeout=5.0)
            assert not switch.done()
            assert app.state.rally_logs.current is old_log
            status = client.get(endpoint).json()
            assert status["spans"][0]["cancelling"] is True
            assert status["spans"][1]["status"] == "cancelled"
            assert client.post(f"{endpoint}/track").status_code == 409
        finally:
            job.release.set()

        response = switch.result(timeout=5.0)
        assert response.status_code == 200
        assert response.json()["path"] == str(other.resolve())
        new_service = app.state.rally_logs.current.motion
        assert new_service is not old_service
        assert new_service.cache.cache_dir == default_cache_dir(other.resolve())
        old_segments = [PlaySegment(0, 10, CameraView.MAIN), PlaySegment(20, 30, CameraView.MAIN)]
        old_calibrations = [Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))]
        video = tmp_path / "footage" / "abc123.60fps.mp4"
        cached, _missing = old_service.cache.load_cached(video, old_segments, old_calibrations)
        assert cached.spans == ()
        with pytest.raises(RuntimeError, match="closed"):
            old_service.enqueue(job.match_id, video, old_segments, old_calibrations)
        assert len(job.cancels) == 1
        assert client.get(f"/api/matches/{other_match}/camera-motion").json()["queue"] == []


def test_remove_from_recent_keeps_file_and_refuses_open_log(
    client: TestClient, db: Path, tmp_path: Path
) -> None:
    add_match(db)
    other = tmp_path / "other.duckdb"
    add_match(other)
    gone = tmp_path / "gone.duckdb"
    write_last_rally_log(gone)
    write_last_rally_log(other)
    write_last_rally_log(db)

    # Removing the open Rally Log from recent without deleting is 409.
    open_res = client.delete("/api/rally-log/recent", params={"path": str(db)})
    assert open_res.status_code == 409

    # Removing a missing entry and an existing non-open entry removes both from recent
    # without touching the file on disk.
    res_gone = client.delete("/api/rally-log/recent", params={"path": str(gone)})
    assert res_gone.status_code == 200
    assert [r["path"] for r in res_gone.json()["recent"]] == [
        str(db.resolve()),
        str(other.resolve()),
    ]

    res_other = client.delete("/api/rally-log/recent", params={"path": str(other)})
    assert res_other.status_code == 200
    assert res_other.json() == {
        "path": str(db.resolve()),
        "recent": [{"path": str(db.resolve()), "exists": True}],
    }
    assert other.is_file()


def test_delete_non_open_rally_log_removes_file_and_wal_leaving_open_log_intact(
    client: TestClient, db: Path, tmp_path: Path
) -> None:
    add_match(db)
    other = tmp_path / "other.duckdb"
    add_match(other)
    wal = other.with_name(other.name + ".wal")
    wal.write_bytes(b"wal")
    shared_footage = tmp_path / "footage" / "clip.mp4"
    shared_footage.parent.mkdir(exist_ok=True)
    shared_footage.write_bytes(b"video")
    write_last_rally_log(other)
    write_last_rally_log(db)

    res = client.delete("/api/rally-log", params={"path": str(other)})

    assert res.status_code == 200
    assert res.json() == {
        "path": str(db.resolve()),
        "recent": [{"path": str(db.resolve()), "exists": True}],
    }
    assert not other.exists()
    assert not wal.exists()
    assert db.is_file()
    assert shared_footage.is_file()


def test_delete_open_rally_log_closes_it_cancels_jobs_and_clears_last(
    db: Path, tmp_path: Path, static_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app = create_app(db, static_dir=static_dir)
    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:
        write_last_rally_log(db)
        job = _BlockingTrack(client, db, tmp_path, monkeypatch)
        wal = db.with_name(db.name + ".wal")
        wal.write_bytes(b"wal")
        with ThreadPoolExecutor(max_workers=1) as executor:
            delete_future = executor.submit(
                client.delete,
                "/api/rally-log",
                params={"path": str(db)},
            )
            try:
                assert job.cancels[0].wait(timeout=5.0)
            finally:
                job.release.set()
            res = delete_future.result(timeout=5.0)

        assert res.status_code == 200
        assert res.json() == {"path": None, "recent": []}
        assert client.get("/api/rally-log").json() == {"path": None, "recent": []}
        assert not db.exists()
        assert not wal.exists()
        assert read_last_rally_log() is None
        assert client.get("/api/matches").status_code == 409


def test_delete_open_rally_log_reopens_on_unlink_failure(
    client: TestClient, db: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    add_match(db)
    write_last_rally_log(db)
    real_unlink = Path.unlink

    def fail_unlink(self: Path, missing_ok: bool = False) -> None:
        if self == db.resolve():
            raise PermissionError("file is locked")
        real_unlink(self, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", fail_unlink)

    res = client.delete("/api/rally-log", params={"path": str(db)})

    assert res.status_code == 422
    assert db.is_file()
    assert client.get("/api/rally-log").json()["path"] == str(db.resolve())


def test_delete_rally_log_validation_and_origin_guards(
    client: TestClient, db: Path, tmp_path: Path
) -> None:
    add_match(db)
    unlisted = tmp_path / "unlisted.duckdb"
    add_match(unlisted)
    gone = tmp_path / "gone.duckdb"
    not_a_log = tmp_path / "notes.duckdb"
    not_a_log.write_text("not a database")
    write_last_rally_log(gone)
    write_last_rally_log(not_a_log)
    write_last_rally_log(db)

    # 404 when deleting a file not in recent list or a missing file.
    assert client.delete("/api/rally-log", params={"path": str(unlisted)}).status_code == 404
    assert unlisted.is_file()
    assert client.delete("/api/rally-log", params={"path": str(gone)}).status_code == 404

    # 422 when path is relative or file is not a valid Rally Log.
    assert (
        client.delete("/api/rally-log/recent", params={"path": "relative.duckdb"}).status_code
        == 422
    )
    assert client.delete("/api/rally-log", params={"path": "relative.duckdb"}).status_code == 422
    assert client.delete("/api/rally-log", params={"path": str(not_a_log)}).status_code == 422
    assert not_a_log.is_file()

    # 403 when Origin header is invalid.
    bad_origin_recent = client.delete(
        "/api/rally-log/recent",
        params={"path": str(gone)},
        headers={"Origin": "https://evil.example"},
    )
    assert bad_origin_recent.status_code == 403
    bad_origin_delete = client.delete(
        "/api/rally-log",
        params={"path": str(gone)},
        headers={"Origin": "https://evil.example"},
    )
    assert bad_origin_delete.status_code == 403


# --- CLI ----------------------------------------------------------------------------------


def test_annotate_needs_an_existing_database(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    code = main(["annotate", "--no-browser", "--db", str(tmp_path / "missing.duckdb")])

    assert code == 1
    assert "Rally Log database not found" in capsys.readouterr().err


def test_annotate_refuses_to_start_without_a_built_front_end(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "log.duckdb"
    add_match(db)
    monkeypatch.setattr("pb_tokei.annotate.server.STATIC_DIR", tmp_path / "no-build")

    code = main(["annotate", "--no-browser", "--db", str(db)])

    assert code == 1
    assert "uv run pb-tokei dev update" in capsys.readouterr().err


@pytest.mark.parametrize(
    ("state", "warns"),
    [("fresh", False), ("stale", True), ("unstamped", True), ("no-web-dir", False)],
)
def test_annotate_checks_the_bundle_and_serves(
    db: Path,
    tmp_path: Path,
    static_dir: Path,
    state: str,
    warns: bool,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    web_dir = tmp_path / "web"
    source = web_dir / "index.html"
    if state != "no-web-dir":
        web_dir.mkdir()
        source.write_text("<title>app</title>")
    if state in {"fresh", "stale"}:
        stamp_bundle(static_dir, source_hash(web_dir))
    if state == "stale":
        source.write_text("<title>updated app</title>")

    served = False

    def run(_server: object) -> None:
        nonlocal served
        served = True

    monkeypatch.setattr(server.uvicorn.Server, "run", run)
    server.serve(db, port=8000, open_browser=False, static_dir=static_dir, web_dir=web_dir)

    assert served
    error = capsys.readouterr().err
    if warns:
        assert len(error.splitlines()) == 1
        assert error.startswith("warning: ")
        assert "uv run pb-tokei dev update" in error
    else:
        assert error == ""


# --- Games, Rallies and Shots (#12) ---------------------------------------------------------


def unknown() -> dict[str, object]:
    return {"value": None, "certainty": "unknown"}


def fact(value: object, certainty: str = "observed") -> dict[str, object]:
    return {"value": value, "certainty": certainty}


def a_game(db: Path, match_id: MatchId) -> dict[str, Any]:
    """One Game: a framed Rally with a Shot, a gap and a Challenge, and an Unseen Rally."""
    with RallyLog.open(db) as log:
        roster = log.get_match_roster(match_id)
    p1, p2 = (str(p.id) for p in roster.team_a_players)
    p3, _p4 = (str(p.id) for p in roster.team_b_players)
    team_a, team_b = str(roster.team_a_id), str(roster.team_b_id)
    shot = {
        "type": "shot",
        "shot_number": fact(1),
        "hitter_id": fact(p1),
        "contact_frame": fact(105),
        "bounce_frame": unknown(),
        "contact_zone": fact("backcourt"),
        "shot_class": fact("hard"),
        "contact_kind": unknown(),
        "erne": fact(False),
        "atp": fact(False),
        "net_cord": unknown(),
        "landing": fact({"x": 2.5, "y": 17.0}),
        "error": {"kind": fact("body_hit"), "player_id": fact(p3, "inferred")},
        "positions": {
            p1: {"position": fact({"x": -5.0, "y": -21.0}), "settled": fact(False)},
            p2: {"position": unknown(), "settled": unknown()},
        },
    }
    framed = {
        "number": 1,
        "start_frame": 100,
        "end_frame": 160,
        "status": "done",
        "score": fact({"serving": 0, "receiving": 0, "server_number": 2}, "inferred"),
        "serving_team_id": fact(team_a),
        "server_id": fact(p1),
        "returner_id": fact(p3, "inferred"),
        "referee_call": fact("side_out"),
        "challenge": {
            "challenger_id": fact(p3),
            "original_call": fact("Out"),
            "ruling": fact("upheld"),
        },
        "winner_id": fact(team_b),
        "winner_source": "challenge",
        "manual_winner_id": team_a,
        "cleared_start_fields": [],
        "lets": [],
        "scoreboard_winner_id": fact(team_b),
        "entries": [shot, {"type": "gap", "missing": "odd"}],
    }
    unseen = {
        "number": 2,
        "start_frame": None,
        "end_frame": None,
        "status": "empty",
        "score": unknown(),
        "serving_team_id": unknown(),
        "server_id": unknown(),
        "returner_id": unknown(),
        "referee_call": unknown(),
        "challenge": None,
        "winner_id": unknown(),
        "winner_source": None,
        "manual_winner_id": None,
        "cleared_start_fields": ["server_id"],
        "lets": [],
        "scoreboard_winner_id": unknown(),
        "entries": [],
    }
    return {
        "number": 1,
        "start_frame": 100,
        "end_frame": 160,
        "rallies": [framed, unseen],
        "adjustments": [],
    }


def test_bounce_frame_round_trip_and_video_bounds(
    client: TestClient, db: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    match_id = add_match(db)
    set_video(db, match_id, footage(tmp_path, converted=True))
    monkeypatch.setattr("pb_tokei.annotate.app.video_frame_count", lambda _path: 161)
    url = f"/api/matches/{match_id}/games"
    game = a_game(db, match_id)
    shot = game["rallies"][0]["entries"][0]
    shot["error"] = None
    del shot["bounce_frame"]
    response = client.put(url, json=[game])
    assert response.status_code == 200
    assert response.json()[0]["rallies"][0]["entries"][0]["bounce_frame"] == unknown()

    shot["bounce_frame"] = fact(160, "inferred")
    assert client.put(url, json=[game]).status_code == 200
    assert client.get(url).json() == [game]

    shot["bounce_frame"] = fact(161)
    response = client.put(url, json=[game])
    assert response.status_code == 422
    assert "Shot bounce frame 161 is outside the video" in response.json()["detail"]
    assert client.get(url).json()[0]["rallies"][0]["entries"][0]["bounce_frame"] == fact(
        160, "inferred"
    )


@pytest.mark.parametrize("kind", ["net_touch", "net_plane", "service_fault", "two_bounce"])
def test_shot_fault_and_net_cord_round_trip(client: TestClient, db: Path, kind: str) -> None:
    match_id = add_match(db)
    game = a_game(db, match_id)
    rally = game["rallies"][0]
    shot = rally["entries"][0]
    rally["entries"] = [shot]
    shot["error"]["kind"] = fact(kind)
    shot["net_cord"] = fact(True, "inferred")
    url = f"/api/matches/{match_id}/games"

    response = client.put(url, json=[game])
    assert response.status_code == 200
    assert client.get(url).json() == [game]

    del shot["net_cord"]
    response = client.put(url, json=[game])
    assert response.status_code == 200
    assert response.json()[0]["rallies"][0]["entries"][0]["net_cord"] == unknown()


def test_rule_flags_persist_and_clear_only_when_their_evidence_changes(
    client: TestClient, db: Path
) -> None:
    match_id = add_match(db)
    with duckdb.connect(str(db)) as legacy:
        legacy.execute("DROP TABLE rule_check_flags")
        legacy.execute("UPDATE schema_stamp SET schema_fingerprint = 'older'")

    game = a_game(db, match_id)
    rally = game["rallies"][0]
    shot = rally["entries"][0]
    shot_url = f"/api/matches/{match_id}/games"
    flags_url = f"/api/matches/{match_id}/rule-check-flags"
    volley = "1:1:shot-1:kitchen_volley"
    alternation = "1:1:shot-1:team_alternation"
    shooter = shot["hitter_id"]["value"]
    position = shot["positions"][shooter]["position"]
    evidence_path = f"games/0/rallies/0/entries/0/positions/{shooter}/position"
    assert client.put(shot_url, json=[game]).status_code == 200
    assert client.get(flags_url).json() == []
    with duckdb.connect(str(db), read_only=True) as migrated:
        assert migrated.execute("SELECT schema_fingerprint FROM schema_stamp").fetchall() == [
            (SCHEMA_FINGERPRINT,)
        ]

    body = {"note": "  Foot outside the kitchen  ", "evidence": {evidence_path: position}}
    assert client.put(f"{flags_url}/{volley}", json=body).status_code == 204
    alternate = {
        "note": None,
        "evidence": {"games/0/rallies/0/serving_team_id": rally["serving_team_id"]},
    }
    assert client.put(f"{flags_url}/{alternation}", json=alternate).status_code == 204
    assert client.put(f"{flags_url}/{volley}", json={**body, "note": "one\ntwo"}).status_code == 422

    with TestClient(create_app(db), base_url=LOCAL) as reopened:
        flags = {flag["key"]: flag["note"] for flag in reopened.get(flags_url).json()}
        assert flags == {volley: "Foot outside the kitchen", alternation: None}
        assert reopened.get(shot_url).json() == [game]

    shot["shot_class"] = unknown()
    assert client.put(shot_url, json=[game]).status_code == 200
    assert {flag["key"] for flag in client.get(flags_url).json()} == {volley, alternation}
    shot["positions"][shooter]["position"] = fact({"x": 1.0, "y": 6.0}, "inferred")
    assert client.put(shot_url, json=[game]).status_code == 200
    assert [flag["key"] for flag in client.get(flags_url).json()] == [alternation]
    assert client.put(f"{flags_url}/{volley}", json=body).status_code == 409

    shot["positions"][shooter]["position"] = position
    assert client.put(shot_url, json=[game]).status_code == 200
    assert [flag["key"] for flag in client.get(flags_url).json()] == [alternation]
    assert client.delete(f"{flags_url}/{alternation}").status_code == 204
    assert client.get(flags_url).json() == []


def test_match_team_order_change_clears_only_roster_dependent_rule_flags(
    client: TestClient, db: Path
) -> None:
    match_id = add_match(db)
    game = a_game(db, match_id)
    games_url = f"/api/matches/{match_id}/games"
    flags_url = f"/api/matches/{match_id}/rule-check-flags"
    assert client.put(games_url, json=[game]).status_code == 200
    with RallyLog.open(db) as log:
        setup = log.get_match_setup(match_id)

    team_flag = "1:1:rally:server_wrong_team"
    frame_flag = "1:1:rally:rally_straddles_game"
    team_evidence = {"team_a_id": str(setup.team_a_id), "team_b_id": str(setup.team_b_id)}
    assert (
        client.put(f"{flags_url}/{team_flag}", json={"evidence": team_evidence}).status_code == 204
    )
    assert (
        client.put(
            f"{flags_url}/{frame_flag}",
            json={"evidence": {"games/0/start_frame": game["start_frame"]}},
        ).status_code
        == 204
    )

    with edit_log(db) as log:
        log.update_match_setup(
            match_id,
            date=setup.date,
            tournament_id=setup.tournament.id,
            team_a_id=setup.team_b_id,
            team_b_id=setup.team_a_id,
            franchise_match_id=None,
            franchise_position=None,
        )
    assert [flag["key"] for flag in client.get(flags_url).json()] == [frame_flag]
    assert (
        client.put(f"{flags_url}/{team_flag}", json={"evidence": team_evidence}).status_code == 409
    )


def test_rule_flag_rejects_overlong_key_evidence_path_or_value(
    client: TestClient, db: Path
) -> None:
    match_id = add_match(db)
    flags_url = f"/api/matches/{match_id}/rule-check-flags"
    evidence = {"evidence": {"games/length": 0}}
    assert client.put(f"{flags_url}/{'x' * 129}", json=evidence).status_code == 422
    assert client.delete(f"{flags_url}/{'x' * 129}").status_code == 422
    assert (
        client.put(
            f"{flags_url}/1:1:rally:game_without_bounds", json={"evidence": {"x" * 257: None}}
        ).status_code
        == 422
    )
    assert (
        client.put(
            f"{flags_url}/1:1:rally:game_without_bounds",
            json={"evidence": {"games/length": "x" * 1024}},
        ).status_code
        == 422
    )
    assert client.get(flags_url).json() == []


def test_rule_flag_caps_preserve_existing_flag_updates(client: TestClient, db: Path) -> None:
    match_id = add_match(db)
    flags_url = f"/api/matches/{match_id}/rule-check-flags"
    oversized = {"evidence": {f"extra-{index}": None for index in range(256)}}
    assert client.put(f"{flags_url}/new", json=oversized).status_code == 422

    body = {"evidence": {"games/length": 0}}
    assert client.put(f"{flags_url}/existing", json=body).status_code == 204
    with duckdb.connect(str(db)) as log:
        log.execute(
            "INSERT INTO rule_check_flags "
            "SELECT ?, 'example-' || range, NULL, ?::JSON FROM range(1024)",
            [match_id, json.dumps(body["evidence"])],
        )
    assert client.put(f"{flags_url}/new", json=body).status_code == 422
    update = client.put(f"{flags_url}/existing", json={**body, "note": "updated"})
    assert update.status_code == 204
    flags = {flag["key"]: flag["note"] for flag in client.get(flags_url).json()}
    assert flags["existing"] == "updated"
    assert "new" not in flags


def test_games_are_replaced_and_read_back(client: TestClient, db: Path) -> None:
    match_id = add_match(db)
    assert client.get(f"/api/matches/{match_id}/games").json() == []
    client.put(
        f"/api/matches/{match_id}/play-segments",
        json=[{"start_frame": 0, "end_frame": 500, "camera_view": "main"}],
    )

    game = a_game(db, match_id)
    game["rallies"][0]["lets"] = [
        {"reason": "service_net_cord", "start_frame": 0, "end_frame": 5},
        {"reason": "obstruction", "start_frame": 10, "end_frame": None},
        {"reason": "unknown", "start_frame": None, "end_frame": None},
        {"reason": "referee_stoppage", "start_frame": None, "end_frame": 99},
    ]
    game["adjustments"] = [
        {
            "kind": "technical_foul",
            "team_id": game["rallies"][0]["serving_team_id"]["value"],
            "player_id": game["rallies"][0]["server_id"]["value"],
            "after_rally": 0,
            "frame": 90,
            "score": None,
        },
        {
            "kind": "score_correction",
            "team_id": game["rallies"][0]["serving_team_id"]["value"],
            "player_id": None,
            "after_rally": 1,
            "frame": None,
            "score": {"serving": 3, "receiving": 1, "server_number": 1},
        },
    ]
    games = [
        game,
        {"number": 2, "start_frame": None, "end_frame": None, "rallies": [], "adjustments": []},
    ]
    response = client.put(f"/api/matches/{match_id}/games", json=games[::-1])

    assert response.status_code == 200
    assert response.json() == games
    assert client.get(f"/api/matches/{match_id}/games").json() == games
    # Other Match content is left alone.
    assert len(client.get(f"/api/matches/{match_id}/play-segments").json()) == 1
    listed = client.get("/api/matches").json()[0]
    assert (listed["done_rallies"], listed["total_rallies"]) == (1, 2)
    assert (listed["total_segments"], listed["mapped_segments"]) == (1, 0)
    assert "games" not in listed
    with RallyLog.open(db) as log:
        log.replace_calibrations(
            match_id, CameraView.MAIN, [Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))]
        )
    detail = client.get(f"/api/matches/{match_id}").json()
    assert (detail["done_rallies"], detail["total_rallies"]) == (1, 2)
    # Mapped now, but there is no video to track it from.
    assert (detail["mapped_segments"], detail["tracked_segments"]) == (1, 0)
    assert detail["games"] == [
        {
            "number": 1,
            "rallies": [
                {"number": 1, "status": "done", "start_frame": 100},
                {"number": 2, "status": "empty", "start_frame": None},
            ],
        },
        {"number": 2, "rallies": []},
    ]


def test_games_accept_omitted_lets_and_frame_bounds(client: TestClient, db: Path) -> None:
    match_id = add_match(db)
    game = a_game(db, match_id)
    del game["rallies"][0]["lets"]
    game["rallies"][1]["lets"] = [{"reason": "unknown"}]

    response = client.put(f"/api/matches/{match_id}/games", json=[game])

    assert response.status_code == 200
    first, second = response.json()[0]["rallies"]
    assert first["lets"] == []
    assert second["lets"] == [{"reason": "unknown", "start_frame": None, "end_frame": None}]


def test_let_frames_outside_the_video_are_refused(
    client: TestClient, db: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    match_id = add_match(db)
    set_video(db, match_id, footage(tmp_path, converted=True))
    monkeypatch.setattr("pb_tokei.annotate.app.video_frame_count", lambda _path: 161)
    game = a_game(db, match_id)
    game["rallies"][1]["lets"] = [{"reason": "obstruction", "end_frame": 161}]

    response = client.put(f"/api/matches/{match_id}/games", json=[game])

    assert response.status_code == 422
    assert "Rally 2 Let 1 end frame 161 is outside the video" in response.json()["detail"]


def test_adjustments_are_checked_against_the_video_and_the_match(
    client: TestClient, db: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    match_id = add_match(db)
    set_video(db, match_id, footage(tmp_path, converted=True))
    monkeypatch.setattr("pb_tokei.annotate.app.video_frame_count", lambda _path: 161)
    game = a_game(db, match_id)
    team = game["rallies"][0]["serving_team_id"]["value"]
    url = f"/api/matches/{match_id}/games"

    game["adjustments"] = [{"kind": "technical_foul", "team_id": team, "after_rally": 1}]
    response = client.put(url, json=[game])
    assert response.status_code == 200, response.text
    assert response.json()[0]["adjustments"] == [
        {
            "kind": "technical_foul",
            "team_id": team,
            "player_id": None,
            "after_rally": 1,
            "frame": None,
            "score": None,
        }
    ]

    game["adjustments"][0]["frame"] = 161
    response = client.put(url, json=[game])
    assert response.status_code == 422
    assert "Game 1 Adjustment 1 frame 161 is outside the video" in response.json()["detail"]

    game["adjustments"][0] |= {"frame": None, "after_rally": 3}
    response = client.put(url, json=[game])
    assert response.status_code == 422
    assert "must follow Rally 0 to 2" in response.json()["detail"]

    game["adjustments"][0] |= {"after_rally": 1, "team_id": str(uuid4())}
    assert client.put(url, json=[game]).status_code == 422


def test_games_accept_a_legacy_manual_winner_without_the_chip_fields(
    client: TestClient, db: Path
) -> None:
    match_id = add_match(db)
    game = a_game(db, match_id)
    rally = game["rallies"][0]
    rally.pop("manual_winner_id")
    rally.pop("cleared_start_fields")
    rally["winner_id"] = rally["serving_team_id"]
    rally["winner_source"] = "play"

    response = client.put(f"/api/matches/{match_id}/games", json=[game])

    assert response.status_code == 200
    saved = response.json()[0]["rallies"][0]
    assert saved["manual_winner_id"] == rally["winner_id"]["value"]
    assert saved["cleared_start_fields"] == []


def test_calibrate_progress_counts_mapped_and_tracked_play_segments(
    client: TestClient, db: Path, tmp_path: Path
) -> None:
    match_id = add_match(db)
    original = footage(tmp_path, converted=True)
    set_video(db, match_id, original)
    video = original.with_name("abc123.60fps.mp4")
    main_seg = PlaySegment(0, 99, CameraView.MAIN)
    side_seg = PlaySegment(200, 299, CameraView.SIDELINE)

    def progress() -> tuple[int, int, int]:
        [listed] = client.get("/api/matches").json()
        detail = client.get(f"/api/matches/{match_id}").json()
        counts = (listed["total_segments"], listed["mapped_segments"], listed["tracked_segments"])
        assert counts == (
            detail["total_segments"],
            detail["mapped_segments"],
            detail["tracked_segments"],
        )
        return counts

    # A Calibration alone, with no Play Segments, calibrates nothing.
    with edit_log(db) as log:
        log.replace_calibrations(
            match_id, CameraView.MAIN, [Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))]
        )
    assert progress() == (0, 0, 0)

    # Partly mapped: the Sideline View's Calibration has too few Landmarks for a fit.
    two = [Landmark.NEAR_KITCHEN_CENTRE, Landmark.FAR_KITCHEN_CENTRE]
    with edit_log(db) as log:
        log.replace_play_segments(match_id, [main_seg, side_seg])
        log.replace_calibrations(
            match_id,
            CameraView.SIDELINE,
            [Calibration(CameraView.SIDELINE, 200, 200, SIDELINE.placed(200, two))],
        )
    assert progress() == (2, 1, 0)

    # All mapped, none tracked.
    with edit_log(db) as log:
        log.replace_calibrations(
            match_id,
            CameraView.SIDELINE,
            [Calibration(CameraView.SIDELINE, 200, 200, SIDELINE.placed(200))],
        )
    assert progress() == (2, 2, 0)

    # Tracked once each Play Segment's Layer 1 cache exists; its contents are never read.
    cache = PlayerTrackingCache(default_player_cache_dir(db))
    for done, segment in enumerate([main_seg, side_seg], start=1):
        request = cache.request(video_sha256(video), segment)
        detections = SegmentDetections(
            start_frame=segment.start_frame,
            end_frame=segment.end_frame,
            stride=cache.stride,
            detector_model=cache.detector_model,
            pose_model=cache.pose_model,
            sample_frames=sample_frames_for_segment(
                segment.start_frame, segment.end_frame, cache.stride
            ),
            detections={},
            device=DeviceKind.CPU,
        )
        cache.put(video_sha256(video), segment, encode_payload(request, detections))
        assert progress() == (2, 2, done)


def test_listing_fills_a_missing_video_sha256_in_the_background(
    client: TestClient, db: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    match_id = add_match(db)
    original = footage(tmp_path, converted=True)
    set_video(db, match_id, original)
    release = threading.Event()

    def slow_sha256(path: Path) -> str:
        assert release.wait(timeout=5)
        return video_sha256(path)

    monkeypatch.setattr("pb_tokei.annotate.app.video_sha256", slow_sha256)

    # The listing answers while the hash is still being worked out.
    [listed] = client.get("/api/matches").json()
    assert listed["video_status"] == "ready"
    with RallyLog.open(db) as log:
        assert log.get_match_summary(match_id).source_video_sha256 is None

    release.set()
    expected = hashlib.sha256(VIDEO_BYTES).hexdigest()
    deadline = time.monotonic() + 5
    while True:
        with RallyLog.open(db) as log:
            if log.get_match_summary(match_id).source_video_sha256 == expected:
                break
        assert time.monotonic() < deadline
        time.sleep(0.02)


def test_listing_replaces_a_stale_recorded_video_sha256(
    client: TestClient, db: Path, tmp_path: Path
) -> None:
    # A re-converted video keeps its path, so the recorded hash goes stale.
    match_id = add_match(db)
    set_video(db, match_id, footage(tmp_path, converted=True))
    with edit_log(db) as log:
        source = log.get_match_summary(match_id).source_video
        log.set_match_video_sha256(match_id, "0" * 64, expected_source=source)

    client.get("/api/matches")

    expected = hashlib.sha256(VIDEO_BYTES).hexdigest()
    deadline = time.monotonic() + 5
    while True:
        with RallyLog.open(db) as log:
            if log.get_match_summary(match_id).source_video_sha256 == expected:
                break
        assert time.monotonic() < deadline
        time.sleep(0.02)


def _hasher_source(path: Path) -> SourceVideo:
    return SourceVideo("https://example.com/v", path.stem, path)


def test_video_hasher_keeps_working_after_a_failed_record(tmp_path: Path) -> None:
    first, second = tmp_path / "first.mp4", tmp_path / "second.mp4"
    first.write_bytes(b"first")
    second.write_bytes(b"second")
    recorded: dict[Path, str] = {}
    done = threading.Event()

    def record(_match_id: MatchId, source: SourceVideo, sha256: str) -> None:
        if source.path == first:
            raise RuntimeError("Rally Log went away")
        recorded[source.path] = sha256
        done.set()

    hasher = _VideoHasher(record)
    hasher.request(first, MatchId(uuid4()), _hasher_source(first), None)
    hasher.request(second, MatchId(uuid4()), _hasher_source(second), None)
    assert done.wait(timeout=5)
    hasher.close()
    assert recorded == {second: hashlib.sha256(b"second").hexdigest()}


def test_video_hasher_hashes_a_path_once_while_it_is_queued_or_running(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "video.mp4"
    path.write_bytes(b"video")
    started, release = threading.Event(), threading.Event()
    calls: list[Path] = []

    def slow_sha256(p: Path) -> str:
        calls.append(p)
        started.set()
        assert release.wait(timeout=5)
        return video_sha256(p)

    monkeypatch.setattr("pb_tokei.annotate.app.video_sha256", slow_sha256)
    hasher = _VideoHasher(lambda *_: None)
    hasher.request(path, MatchId(uuid4()), _hasher_source(path), None)
    assert started.wait(timeout=5)
    hasher.request(path, MatchId(uuid4()), _hasher_source(path), None)
    release.set()
    hasher.close()
    assert calls == [path]


def test_video_hasher_skips_a_video_replaced_while_it_was_hashed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "video.mp4"
    path.write_bytes(b"old video")
    recorded: list[str] = []

    def sha256_then_replace(p: Path) -> str:
        sha256 = video_sha256(p)
        p.write_bytes(b"newer, longer video")
        return sha256

    monkeypatch.setattr("pb_tokei.annotate.app.video_sha256", sha256_then_replace)
    hasher = _VideoHasher(lambda _m, _s, sha256: recorded.append(sha256))
    hasher.request(path, MatchId(uuid4()), _hasher_source(path), None)
    hasher.close()
    assert recorded == []


def test_calibrate_progress_uses_only_cached_off_reference_registrations(
    client: TestClient, db: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    match_id = add_match(db)
    original = footage(tmp_path, converted=True)
    set_video(db, match_id, original)
    video = original.with_name("abc123.60fps.mp4")
    segment = PlaySegment(0, 99, CameraView.MAIN)
    # Three Landmarks on the reference frame are too few for a fit; the rest were clicked on
    # frame 50 and only count once frame 50 is registered back to the reference frame.
    on_ref = [Landmark.NEAR_BASELINE_LEFT, Landmark.NEAR_BASELINE_RIGHT, Landmark.FAR_BASELINE_LEFT]
    landmarks = {
        lm: replace(point, frame=0 if lm in on_ref else 50) for lm, point in MAIN.placed(0).items()
    }
    calibration = Calibration(CameraView.MAIN, 0, 0, landmarks)
    with edit_log(db) as log:
        log.replace_play_segments(match_id, [segment])
        log.replace_calibrations(match_id, CameraView.MAIN, [calibration])

    def no_registration(*_args: object, **_kwargs: object) -> dict[int, Any]:
        raise AssertionError("Home must not register frames")

    monkeypatch.setattr(camera_motion, "register_frames_to_reference", no_registration)
    cache_dir = default_cache_dir(db)
    [listed] = client.get("/api/matches").json()
    assert (listed["total_segments"], listed["mapped_segments"]) == (1, 0)
    assert not cache_dir.exists() or not any(cache_dir.iterdir())

    # Registered the usual way, as the Calibrate workspace does; the camera never moves.
    monkeypatch.setattr(
        camera_motion,
        "register_frames_to_reference",
        lambda _video, _ref, frames, **_kwargs: {f: np.eye(3) for f in frames},
    )
    camera_motion.CameraMotionCache(cache_dir).landmark_frame_to_ref(
        video, [segment], [calibration]
    )
    monkeypatch.setattr(camera_motion, "register_frames_to_reference", no_registration)
    [listed] = client.get("/api/matches").json()
    assert (listed["total_segments"], listed["mapped_segments"]) == (1, 1)


def test_review_confirms_only_the_current_done_assisted_rallies(
    client: TestClient, db: Path, tmp_path: Path
) -> None:
    match_id = add_match(db)
    url = f"/api/matches/{match_id}"
    original = footage(tmp_path, converted=True)
    set_video(db, match_id, original)
    gold = client.put(f"{url}/review", json=[])
    assert gold.status_code == 422
    assert gold.json()["detail"] == "Only Assisted Matches have a Review step"
    with edit_log(db) as log:
        log.save_match(replace(log.load_match(match_id), annotation_mode=AnnotationMode.ASSISTED))
    uncalibrated = client.put(f"{url}/review", json=[])
    assert uncalibrated.status_code == 422
    assert uncalibrated.json()["detail"] == "Add a Calibration before completing Review"
    with edit_log(db) as log:
        log.replace_calibrations(
            match_id, CameraView.MAIN, [Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))]
        )
    assert client.put(f"{url}/review", json=[]).status_code == 422  # No Rallies

    game = a_game(db, match_id)
    game["rallies"][1]["status"] = "in_progress"
    assert client.put(f"{url}/games", json=[game]).status_code == 200
    assert client.get("/api/matches").json()[0]["in_progress_rallies"] == 1
    assert client.put(f"{url}/review", json=[game]).status_code == 422
    game["rallies"][1]["status"] = "done"
    assert client.put(f"{url}/games", json=[game]).status_code == 200
    assert client.get(url).json()["reviewed"] is False

    converted = original.with_name("abc123.60fps.mp4")
    converted.unlink()
    offline = client.put(f"{url}/review", json=[game])
    assert offline.status_code == 422
    assert offline.json()["detail"] == "Review requires playable video"
    assert client.get(url).json()["reviewed"] is False
    converted.write_bytes(VIDEO_BYTES)

    assert client.put(f"{url}/review", json=[game]).status_code == 204
    assert client.get("/api/matches").json()[0]["reviewed"] is True

    # Replaying a save preserves Review. Editing a Shot clears it even if its Rally is Done.
    assert client.put(f"{url}/games", json=[game]).status_code == 200
    assert client.get(url).json()["reviewed"] is True
    edited = a_game(db, match_id)
    edited["rallies"][1]["status"] = "done"
    edited["rallies"][0]["entries"][0]["erne"] = fact(True)
    assert client.put(f"{url}/games", json=[edited]).status_code == 200
    assert client.put(f"{url}/review", json=[game]).status_code == 409
    assert client.get(url).json()["reviewed"] is False


def test_invalid_games_are_refused(client: TestClient, db: Path) -> None:
    match_id = add_match(db)
    url = f"/api/matches/{match_id}/games"
    game = a_game(db, match_id)
    rally = game["rallies"][0]

    # A fact whose value disagrees with its certainty.
    bad_fact = json.loads(json.dumps(game))
    bad_fact["rallies"][0]["server_id"] = {"value": None, "certainty": "observed"}
    assert client.put(url, json=[bad_fact]).status_code == 422
    bad_fact["rallies"][0]["server_id"] = {"value": str(uuid4()), "certainty": "unknown"}
    assert client.put(url, json=[bad_fact]).status_code == 422

    # A Player who isn't in the Match.
    stranger = json.loads(json.dumps(game))
    stranger["rallies"][0]["server_id"] = fact(str(uuid4()))
    response = client.put(url, json=[stranger])
    assert response.status_code == 422
    assert "not in Match" in response.json()["detail"]

    # An unknown entry type, an end before the start, and duplicate Rally numbers.
    bad_entry = json.loads(json.dumps(game))
    bad_entry["rallies"][0]["entries"] = [{"type": "replay"}]
    assert client.put(url, json=[bad_entry]).status_code == 422
    backwards = json.loads(json.dumps(game))
    backwards["rallies"][0]["end_frame"] = 50
    assert client.put(url, json=[backwards]).status_code == 422
    duplicate = {**game, "rallies": [rally, rally]}
    assert client.put(url, json=[duplicate]).status_code == 422

    # Game bounds: one-sided, backwards, and overlapping (ADR 0017).
    one_sided = {**game, "end_frame": None}
    assert client.put(url, json=[one_sided]).status_code == 422
    backwards_game = {**game, "start_frame": 160, "end_frame": 100}
    assert client.put(url, json=[backwards_game]).status_code == 422
    overlapping = {"number": 2, "start_frame": 150, "end_frame": 300, "rallies": []}
    response = client.put(url, json=[game, overlapping])
    assert response.status_code == 422
    assert "overlaps" in response.json()["detail"]

    assert client.get(url).json() == []


def test_games_of_a_missing_match_are_404(client: TestClient, db: Path) -> None:
    add_match(db)
    missing = uuid4()
    assert client.get(f"/api/matches/{missing}/games").status_code == 404
    assert client.put(f"/api/matches/{missing}/games", json=[]).status_code == 404


def test_game_frames_outside_the_video_are_refused(
    client: TestClient, db: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    match_id = add_match(db)
    set_video(db, match_id, footage(tmp_path, converted=True))
    monkeypatch.setattr("pb_tokei.annotate.app.video_frame_count", lambda _path: 150)

    response = client.put(f"/api/matches/{match_id}/games", json=[a_game(db, match_id)])

    assert response.status_code == 422
    assert "outside the video" in response.json()["detail"]


def test_game_bounds_outside_the_video_are_refused(
    client: TestClient, db: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    match_id = add_match(db)
    set_video(db, match_id, footage(tmp_path, converted=True))
    monkeypatch.setattr("pb_tokei.annotate.app.video_frame_count", lambda _path: 161)
    game = {**a_game(db, match_id), "end_frame": 161}

    response = client.put(f"/api/matches/{match_id}/games", json=[game])

    assert response.status_code == 422
    assert "Game 1 end frame 161 is outside the video" in response.json()["detail"]


def test_game_frames_up_to_the_last_one_are_accepted(
    client: TestClient, db: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    match_id = add_match(db)
    set_video(db, match_id, footage(tmp_path, converted=True))
    # The game's last frame is 160: 161 frames is just enough.
    monkeypatch.setattr("pb_tokei.annotate.app.video_frame_count", lambda _path: 161)
    assert (
        client.put(f"/api/matches/{match_id}/games", json=[a_game(db, match_id)]).status_code == 200
    )
    monkeypatch.setattr("pb_tokei.annotate.app.video_frame_count", lambda _path: 160)
    assert (
        client.put(f"/api/matches/{match_id}/games", json=[a_game(db, match_id)]).status_code == 422
    )


@pytest.mark.parametrize(
    "change",
    [
        lambda rally: rally.update(start_frame=2**31, end_frame=2**31),
        lambda rally: rally.update(number=2**31),
        lambda rally: rally["entries"][0].update(contact_frame=fact(2**31)),
        lambda rally: rally["entries"][0].update(bounce_frame=fact(2**31)),
        lambda rally: rally.update(
            score=fact({"serving": 2**31, "receiving": 0, "server_number": 1})
        ),
    ],
)
def test_numbers_too_large_to_store_are_refused_not_a_server_error(
    client: TestClient, db: Path, change: Any
) -> None:
    match_id = add_match(db)
    game = a_game(db, match_id)
    change(game["rallies"][0])
    response = client.put(f"/api/matches/{match_id}/games", json=[game])
    assert response.status_code == 422
    assert client.get(f"/api/matches/{match_id}/games").json() == []
