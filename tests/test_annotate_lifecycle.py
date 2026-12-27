"""Tests for `annotate --exit-with-parent`, `GET /api/jobs`, and clean SIGTERM shutdown."""

from __future__ import annotations

import json
import os
import signal
import socket
import subprocess
import sys
import textwrap
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Sequence
from pathlib import Path
from uuid import uuid4

import numpy as np
import pytest
from fastapi.testclient import TestClient
from test_calibration import MAIN

from pb_tokei import camera_motion as camera_motion_mod
from pb_tokei.annotate import players as players_mod
from pb_tokei.annotate.app import create_app
from pb_tokei.camera_motion import CalibrationSpan, SpanMotion, TrackingCancelledError
from pb_tokei.cli import build_parser
from pb_tokei.footage import DEFAULT_FOOTAGE_DIR, CommandCancelledError
from pb_tokei.player_vision import DeviceKind, RawDetection
from pb_tokei.process import LineCallback, stream_subprocess
from pb_tokei.rally_log import (
    Calibration,
    CameraView,
    MatchId,
    PlaySegment,
    RallyLog,
    SourceVideo,
)
from pb_tokei.roster import parse_roster, set_up_match

LOCAL = "http://127.0.0.1"
URL_A = "https://www.youtube.com/watch?v=vidAAAAAAA"
URL_B = "https://www.youtube.com/watch?v=vidBBBBBBB"


@pytest.fixture
def static_dir(tmp_path: Path) -> Path:
    directory = tmp_path / "static"
    directory.mkdir()
    (directory / "index.html").write_text(
        "<!doctype html><title>pb-tokei</title>", encoding="utf-8"
    )
    return directory


def _add_match(
    db: Path,
    *,
    source_video: SourceVideo | None = None,
) -> MatchId:
    roster = parse_roster(
        f'id = "{uuid4()}"\n'
        'date = "2026-04-12"\n'
        '[tournament]\nname = "PPA Test Open"\ntour = "ppa"\n'
        '[[team_a.players]]\nname = "Ben Johns"\nhandedness = "right"\ngender = "male"\n'
        '[[team_a.players]]\nname = "Anna Bright"\nhandedness = "right"\ngender = "female"\n'
        '[[team_b.players]]\nname = "Cara Lee"\nhandedness = "left"\ngender = "female"\n'
        '[[team_b.players]]\nname = "Dan Kim"\nhandedness = "right"\ngender = "male"\n'
    )
    with RallyLog.open(db) as log:
        match_id = set_up_match(log, roster).id
        if source_video is not None:
            log.set_match_source_video(match_id, source_video)
        return match_id


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _http_json(
    url: str,
    *,
    method: str = "GET",
    body: dict[str, object] | None = None,
    origin: str | None = None,
) -> tuple[int, object]:
    data = None if body is None else json.dumps(body).encode("utf-8")
    headers: dict[str, str] = {}
    if data is not None:
        headers["Content-Type"] = "application/json"
    if origin is not None:
        headers["Origin"] = origin
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=2.0) as resp:
        return resp.status, json.loads(resp.read().decode("utf-8"))


def _wait_for_server(port: int, proc: subprocess.Popen[bytes], *, timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    url = f"http://127.0.0.1:{port}/api/rally-log"
    last_exc: Exception | None = None
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            stderr = proc.stderr.read().decode("utf-8", errors="replace") if proc.stderr else ""
            raise AssertionError(f"Server exited early ({proc.returncode}): {stderr}")
        try:
            status, _payload = _http_json(url)
            if status == 200:
                return
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            last_exc = exc
            time.sleep(0.05)
    raise AssertionError(
        f"Server on port {port} did not become ready within {timeout}s (last error: {last_exc})"
    )


def _wait_until(predicate: object, *, timeout: float = 5.0, message: str = "condition") -> None:
    assert callable(predicate)
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.02)
    raise AssertionError(f"Timed out waiting for {message}")


def _pid_is_gone(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    except PermissionError:
        return False
    return False


# --- GET /api/jobs ----------------------------------------------------------------------


def test_list_jobs_returns_empty_when_no_rally_log_is_open(static_dir: Path) -> None:
    with TestClient(create_app(None, static_dir=static_dir), base_url=LOCAL) as client:
        resp = client.get("/api/jobs")
        assert resp.status_code == 200
        assert resp.headers["cache-control"] == "no-store"
        assert resp.json() == []


def test_list_jobs_returns_empty_when_rally_log_is_idle(tmp_path: Path, static_dir: Path) -> None:
    db = tmp_path / "rally_log.duckdb"
    _add_match(db)
    with TestClient(create_app(db, static_dir=static_dir), base_url=LOCAL) as client:
        resp = client.get("/api/jobs")
        assert resp.status_code == 200
        assert resp.headers["cache-control"] == "no-store"
        assert resp.json() == []


def test_list_jobs_reports_running_and_queued_across_all_services(
    tmp_path: Path,
    static_dir: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db = tmp_path / "rally_log.duckdb"
    m1 = _add_match(db)
    m2 = _add_match(db)
    m3 = _add_match(db)

    video_path = tmp_path / "match.60fps.mp4"
    video_path.write_bytes(b"fake-video")

    footage_started = threading.Event()
    footage_release = threading.Event()

    def fake_footage_runner(
        args: Sequence[str],
        *,
        on_stdout_line: LineCallback | None = None,
        on_stderr_line: LineCallback | None = None,
        cancel: threading.Event | None = None,
    ) -> subprocess.CompletedProcess[str]:
        if args[0] == "yt-dlp" and "--skip-download" in args:
            url = args[-1]
            vid = url.split("v=", 1)[1]
            return subprocess.CompletedProcess(list(args), 0, stdout=f"{vid}\n", stderr="")
        if args[0] == "yt-dlp":
            footage_started.set()
            while not footage_release.is_set():
                if cancel is not None and cancel.is_set():
                    raise CommandCancelledError("cancelled")
                time.sleep(0.01)
            raise CommandCancelledError("done")
        raise AssertionError(f"Unexpected command: {args}")

    class _FakeBackend:
        device = DeviceKind.CPU
        detector_model = "fake-det"
        pose_model = "fake-pose"

        def detect_batch(self, frames_bgr: Sequence[object]) -> list[tuple[RawDetection, ...]]:
            return []

    player_started = threading.Event()
    player_release = threading.Event()

    def fake_run_vision_task(
        _request: object,
        _video_path: Path,
        *,
        backend: object = None,
        on_progress: object = None,
        cancel: threading.Event | None = None,
    ) -> bytes:
        player_started.set()
        while not player_release.is_set():
            if cancel is not None and cancel.is_set():
                break
            time.sleep(0.01)
        return b""

    monkeypatch.setattr(players_mod, "run_vision_task", fake_run_vision_task)

    app = create_app(
        db,
        static_dir=static_dir,
        footage_runner=fake_footage_runner,
        player_backend_factory=lambda _pref: _FakeBackend(),
    )

    motion_started = threading.Event()
    motion_release = threading.Event()

    def fake_track_span(
        _video: Path,
        span: CalibrationSpan,
        _base: object,
        *,
        cancel: threading.Event | None = None,
        on_progress: object = None,
    ) -> SpanMotion:
        motion_started.set()
        while not motion_release.is_set():
            if cancel is not None and cancel.is_set():
                raise TrackingCancelledError("cancelled")
            time.sleep(0.01)
        n = span.frame_count
        return SpanMotion(
            start_frame=span.start_frame,
            end_frame=span.end_frame,
            camera_view=span.camera_view,
            calibration_effective_from=span.calibration.effective_from_frame,
            calibration_reference_frame=span.calibration.reference_frame,
            mapped=np.ones(n, dtype=bool),
            matrices=np.tile(np.eye(3, dtype=np.float64), (n, 1, 1)),
            line_error_ft=np.zeros(n, dtype=np.float32),
        )

    monkeypatch.setattr(camera_motion_mod, "track_span", fake_track_span)

    with TestClient(app, base_url=LOCAL) as client:
        current = app.state.rally_logs.current
        assert current is not None

        try:
            r1 = client.post(
                f"/api/matches/{m1}/footage/fetch",
                json={"url": URL_A},
                headers={"Origin": LOCAL},
            )
            assert r1.status_code == 200
            assert footage_started.wait(timeout=5.0)
            r2 = client.post(
                f"/api/matches/{m2}/footage/fetch",
                json={"url": URL_B},
                headers={"Origin": LOCAL},
            )
            assert r2.status_code == 200

            cal = Calibration(CameraView.MAIN, 0, 0, MAIN.placed(0))
            m_seg1 = PlaySegment(0, 20, CameraView.MAIN)
            m_seg2 = PlaySegment(25, 45, CameraView.MAIN)
            m_seg3 = PlaySegment(50, 70, CameraView.MAIN)
            motion_events = current.motion.enqueue(m1, video_path, [m_seg1], [cal])
            assert motion_started.wait(timeout=5.0)
            motion_events.extend(current.motion.enqueue(m2, video_path, [m_seg2], [cal]))
            motion_events.extend(current.motion.enqueue(m3, video_path, [m_seg3], [cal]))

            seg1 = PlaySegment(0, 30, CameraView.MAIN)
            seg2 = PlaySegment(40, 70, CameraView.MAIN)
            player_events = current.players.enqueue(
                m1, video_path, None, [seg1, seg2], device="cpu"
            )
            assert player_started.wait(timeout=5.0)

            resp = client.get("/api/jobs")
            assert resp.status_code == 200
            assert resp.headers["cache-control"] == "no-store"
            jobs = resp.json()

            footage_jobs = [j for j in jobs if j["kind"] == "footage"]
            assert footage_jobs == [
                {
                    "kind": "footage",
                    "match_id": str(m1),
                    "label": "Downloading footage",
                    "state": "running",
                    "progress": None,
                    "starts_over": False,
                },
                {
                    "kind": "footage",
                    "match_id": str(m2),
                    "label": "Download footage",
                    "state": "queued",
                    "progress": None,
                    "starts_over": False,
                },
            ]

            motion_jobs = [j for j in jobs if j["kind"] == "camera_motion"]
            assert motion_jobs == [
                {
                    "kind": "camera_motion",
                    "match_id": str(m1),
                    "label": "Camera motion (0-20)",
                    "state": "running",
                    "progress": 0.0,
                    "starts_over": True,
                },
                {
                    "kind": "camera_motion",
                    "match_id": str(m2),
                    "label": "Camera motion (25-45)",
                    "state": "queued",
                    "progress": None,
                    "starts_over": False,
                },
                {
                    "kind": "camera_motion",
                    "match_id": str(m3),
                    "label": "Camera motion (50-70)",
                    "state": "queued",
                    "progress": None,
                    "starts_over": False,
                },
            ]

            player_jobs = [j for j in jobs if j["kind"] == "player_tracking"]
            assert player_jobs == [
                {
                    "kind": "player_tracking",
                    "match_id": str(m1),
                    "label": "Player tracking (0-30)",
                    "state": "running",
                    "progress": 0.0,
                    "starts_over": True,
                },
                {
                    "kind": "player_tracking",
                    "match_id": str(m1),
                    "label": "Player tracking (40-70)",
                    "state": "queued",
                    "progress": None,
                    "starts_over": False,
                },
            ]

            client.post(f"/api/matches/{m2}/footage/cancel", headers={"Origin": LOCAL})
            footage_release.set()
            assert current.footage.wait_for(m1, timeout=5.0)

            motion_release.set()
            for ev in motion_events:
                assert ev.wait(timeout=5.0)

            player_release.set()
            for ev in player_events:
                assert ev.wait(timeout=5.0)

            assert client.get("/api/jobs").json() == []
        finally:
            footage_release.set()
            motion_release.set()
            player_release.set()


# --- pb-tokei annotate --exit-with-parent -----------------------------------------------


def test_exit_with_parent_is_hidden_from_annotate_help(
    capsys: pytest.CaptureFixture[str],
) -> None:
    parser = build_parser()
    with pytest.raises(SystemExit) as exc_info:
        parser.parse_args(["annotate", "--help"])
    assert exc_info.value.code == 0
    help_text = capsys.readouterr().out
    assert "--exit-with-parent" not in help_text


def _spawn_annotate_cli(
    db: Path,
    static_dir: Path,
    port: int,
    *,
    extra_args: Sequence[str] = (),
    stdin: int,
) -> subprocess.Popen[bytes]:
    cli_args = ["annotate", "--no-browser", "--port", str(port), "--db", str(db), *extra_args]
    code = textwrap.dedent(
        f"""
        import sys
        from pathlib import Path
        import pb_tokei.annotate.server as server_mod
        from pb_tokei.cli import main

        server_mod.STATIC_DIR = Path({str(static_dir)!r})
        sys.exit(main({list(cli_args)!r}))
        """
    )
    return subprocess.Popen(
        [sys.executable, "-c", code],
        stdin=stdin,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )


def test_annotate_exit_with_parent_exits_cleanly_on_stdin_eof(
    tmp_path: Path, static_dir: Path
) -> None:
    db = tmp_path / "rally_log.duckdb"
    _add_match(db)
    port = _free_port()
    proc = _spawn_annotate_cli(
        db,
        static_dir,
        port,
        extra_args=("--exit-with-parent",),
        stdin=subprocess.PIPE,
    )
    try:
        _wait_for_server(port, proc)
        assert proc.stdin is not None
        proc.stdin.close()
        assert proc.wait(timeout=10.0) == 0
        stderr = proc.stderr.read().decode("utf-8", errors="replace") if proc.stderr else ""
        assert "Application shutdown complete" in stderr
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5.0)
        if proc.stdout is not None:
            proc.stdout.close()
        if proc.stderr is not None:
            proc.stderr.close()


def test_annotate_without_exit_with_parent_stays_up_when_stdin_is_closed(
    tmp_path: Path, static_dir: Path
) -> None:
    db = tmp_path / "rally_log.duckdb"
    _add_match(db)
    port = _free_port()
    proc = _spawn_annotate_cli(
        db,
        static_dir,
        port,
        stdin=subprocess.DEVNULL,
    )
    try:
        _wait_for_server(port, proc)
        time.sleep(0.3)
        assert proc.poll() is None
        status, _payload = _http_json(f"http://127.0.0.1:{port}/api/rally-log")
        assert status == 200
        proc.send_signal(signal.SIGTERM)
        # Uvicorn runs graceful shutdown and then re-raises SIGTERM (POSIX WCE).
        assert proc.wait(timeout=10.0) in (0, -signal.SIGTERM)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5.0)


# --- Clean SIGTERM shutdown with real footage subprocesses ------------------------------


def test_sigterm_kills_active_download_subprocess_and_preserves_part_file(
    tmp_path: Path, static_dir: Path
) -> None:
    db = tmp_path / "rally_log.duckdb"
    match_id = _add_match(db)
    port = _free_port()
    pid_file = tmp_path / "download.pid"
    part_file = tmp_path / DEFAULT_FOOTAGE_DIR / "vidSIGTERM1.mkv.part"

    child_script = tmp_path / "fake_yt_dlp.py"
    child_script.write_text(
        textwrap.dedent(
            """
            import os, sys, time
            from pathlib import Path

            pid_file = Path(sys.argv[1])
            part_file = Path(sys.argv[2])
            part_file.parent.mkdir(parents=True, exist_ok=True)
            part_file.write_bytes(b"partial-download-data")
            pid_file.write_text(str(os.getpid()), encoding="utf-8")
            print("pb-tokei-progress: 10.0%| 1.00MiB/s|00:50", flush=True)
            time.sleep(60)
            """
        ),
        encoding="utf-8",
    )

    server_script = textwrap.dedent(
        f"""
        import subprocess, sys
        from pathlib import Path
        import uvicorn
        from pb_tokei.annotate.app import create_app
        from pb_tokei.process import stream_subprocess

        def runner(args, *, on_stdout_line=None, on_stderr_line=None, cancel=None):
            if args[0] == "yt-dlp" and "--skip-download" in args:
                return subprocess.CompletedProcess(
                    list(args), 0, stdout="vidSIGTERM1\\n", stderr=""
                )
            if args[0] == "yt-dlp":
                return stream_subprocess(
                    [sys.executable, {str(child_script)!r}, {str(pid_file)!r}, {str(part_file)!r}],
                    on_stdout_line=on_stdout_line,
                    on_stderr_line=on_stderr_line,
                    cancel=cancel,
                )
            raise AssertionError(f"Unexpected command: {{args}}")

        app = create_app(
            Path({str(db)!r}),
            static_dir=Path({str(static_dir)!r}),
            footage_runner=runner,
        )
        config = uvicorn.Config(app, host="127.0.0.1", port={port}, log_level="warning")
        uvicorn.Server(config).run()
        """
    )

    proc = subprocess.Popen(
        [sys.executable, "-c", server_script],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        _wait_for_server(port, proc)
        origin = f"http://127.0.0.1:{port}"
        status, _ = _http_json(
            f"{origin}/api/matches/{match_id}/footage/fetch",
            method="POST",
            body={"url": "https://www.youtube.com/watch?v=vidSIGTERM1"},
            origin=origin,
        )
        assert status == 200

        _wait_until(
            lambda: (
                pid_file.is_file()
                and pid_file.stat().st_size > 0
                and part_file.is_file()
                and part_file.stat().st_size > 0
            ),
            message="fake yt-dlp subprocess to start and write .part file",
        )
        child_pid = int(pid_file.read_text(encoding="utf-8").strip())

        _wait_until(
            lambda: (
                _http_json(f"{origin}/api/jobs")[1]
                == [
                    {
                        "kind": "footage",
                        "match_id": str(match_id),
                        "label": "Downloading footage",
                        "state": "running",
                        "progress": 10.0,
                        "starts_over": False,
                    }
                ]
            ),
            message="/api/jobs to report running download",
        )

        proc.send_signal(signal.SIGTERM)
        # Uvicorn runs graceful shutdown and then re-raises SIGTERM (POSIX WCE).
        assert proc.wait(timeout=10.0) in (0, -signal.SIGTERM)
        assert _pid_is_gone(child_pid)
        assert part_file.is_file()
        saved = next(tmp_path.rglob("suspended_jobs/rally_log.duckdb.json"))
        assert [job["url"] for job in json.loads(saved.read_text())["footage"]] == [
            "https://www.youtube.com/watch?v=vidSIGTERM1"
        ]
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5.0)


def test_sigterm_kills_active_conversion_subprocess_and_removes_temp_file(
    tmp_path: Path, static_dir: Path
) -> None:
    db = tmp_path / "rally_log.duckdb"
    footage_dir = tmp_path / DEFAULT_FOOTAGE_DIR
    footage_dir.mkdir(parents=True, exist_ok=True)
    source_file = footage_dir / "vidSIGTERM2.mkv"
    source_file.write_bytes(b"original-source-video")
    match_id = _add_match(
        db,
        source_video=SourceVideo(
            url="https://www.youtube.com/watch?v=vidSIGTERM2",
            video_id="vidSIGTERM2",
            path=Path(DEFAULT_FOOTAGE_DIR) / source_file.name,
        ),
    )
    port = _free_port()
    pid_file = tmp_path / "convert.pid"
    temp_path_file = tmp_path / "convert_temp_path.txt"

    child_script = tmp_path / "fake_ffmpeg.py"
    child_script.write_text(
        textwrap.dedent(
            """
            import os, sys, time
            from pathlib import Path

            pid_file = Path(sys.argv[1])
            temp_path_file = Path(sys.argv[2])
            temp_out = Path(sys.argv[3])
            temp_out.write_bytes(b"partial-converted-output")
            temp_path_file.write_text(str(temp_out), encoding="utf-8")
            pid_file.write_text(str(os.getpid()), encoding="utf-8")
            print("out_time_us=1000000", flush=True)
            print("progress=continue", flush=True)
            time.sleep(60)
            """
        ),
        encoding="utf-8",
    )

    server_script = textwrap.dedent(
        f"""
        import json, subprocess, sys
        from pathlib import Path
        import uvicorn
        from pb_tokei.annotate.app import create_app
        from pb_tokei.process import stream_subprocess

        def runner(args, *, on_stdout_line=None, on_stderr_line=None, cancel=None):
            if args[0] == "ffprobe":
                payload = json.dumps({{
                    "streams": [{{"codec_type": "audio", "codec_name": "aac"}}],
                    "format": {{"duration": "100.0"}},
                }})
                return subprocess.CompletedProcess(list(args), 0, stdout=payload, stderr="")
            if args[0] == "ffmpeg":
                temp_out = args[-1]
                return stream_subprocess(
                    [
                        sys.executable,
                        {str(child_script)!r},
                        {str(pid_file)!r},
                        {str(temp_path_file)!r},
                        temp_out,
                    ],
                    on_stdout_line=on_stdout_line,
                    on_stderr_line=on_stderr_line,
                    cancel=cancel,
                )
            raise AssertionError(f"Unexpected command: {{args}}")

        app = create_app(
            Path({str(db)!r}),
            static_dir=Path({str(static_dir)!r}),
            footage_runner=runner,
        )
        config = uvicorn.Config(app, host="127.0.0.1", port={port}, log_level="warning")
        uvicorn.Server(config).run()
        """
    )

    proc = subprocess.Popen(
        [sys.executable, "-c", server_script],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        _wait_for_server(port, proc)
        origin = f"http://127.0.0.1:{port}"
        status, _ = _http_json(
            f"{origin}/api/matches/{match_id}/footage/fetch",
            method="POST",
            body={},
            origin=origin,
        )
        assert status == 200

        _wait_until(
            lambda: (
                pid_file.is_file()
                and pid_file.stat().st_size > 0
                and temp_path_file.is_file()
                and temp_path_file.stat().st_size > 0
            ),
            message="fake ffmpeg subprocess to start and write temp file",
        )
        child_pid = int(pid_file.read_text(encoding="utf-8").strip())
        temp_file = Path(temp_path_file.read_text(encoding="utf-8").strip())
        assert temp_file.is_file()

        _wait_until(
            lambda: (
                _http_json(f"{origin}/api/jobs")[1]
                == [
                    {
                        "kind": "footage",
                        "match_id": str(match_id),
                        "label": "Converting footage",
                        "state": "running",
                        "progress": 1.0,
                        "starts_over": True,
                    }
                ]
            ),
            message="/api/jobs to report running conversion",
        )

        proc.send_signal(signal.SIGTERM)
        # Uvicorn runs graceful shutdown and then re-raises SIGTERM (POSIX WCE).
        assert proc.wait(timeout=10.0) in (0, -signal.SIGTERM)
        assert _pid_is_gone(child_pid)
        assert not temp_file.exists()
        assert source_file.is_file()
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5.0)


def test_stream_subprocess_cancels_child_that_closed_stdio_before_exiting(tmp_path: Path) -> None:
    pid_file = tmp_path / "closed_stdio.pid"
    script = textwrap.dedent(
        f"""
        import os, time
        from pathlib import Path
        os.close(1)
        os.close(2)
        Path({str(pid_file)!r}).write_text(str(os.getpid()), encoding="utf-8")
        time.sleep(60)
        """
    )
    cancel = threading.Event()

    def trigger_cancel() -> None:
        _wait_until(
            lambda: pid_file.is_file() and pid_file.stat().st_size > 0,
            message="child to write pid",
        )
        time.sleep(0.1)
        cancel.set()

    t = threading.Thread(target=trigger_cancel, daemon=True)
    t.start()
    started = time.monotonic()
    with pytest.raises(CommandCancelledError):
        stream_subprocess([sys.executable, "-c", script], cancel=cancel)
    assert time.monotonic() - started < 5.0
    t.join(timeout=5.0)
    child_pid = int(pid_file.read_text(encoding="utf-8").strip())
    assert _pid_is_gone(child_pid)


@pytest.mark.parametrize("exit_code", [0, 3])
@pytest.mark.parametrize("with_cancel", [False, True])
def test_stream_subprocess_reaps_child_that_closed_stdio_and_exited(
    exit_code: int, with_cancel: bool
) -> None:
    script = (
        f"import os, sys, time; os.close(1); os.close(2); time.sleep(0.2); sys.exit({exit_code})"
    )
    cancel = threading.Event() if with_cancel else None
    result = stream_subprocess([sys.executable, "-c", script], cancel=cancel)
    assert result.returncode == exit_code
