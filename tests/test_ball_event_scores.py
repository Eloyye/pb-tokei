"""The `ball_events` Task Kind, and its scores' way to the Timeline (ADR 0035)."""

from __future__ import annotations

import hashlib
from collections.abc import Sequence
from dataclasses import replace
from pathlib import Path

import numpy as np
import pytest
from fake_cloud import FakeComputePlatform, FakeObjectStore
from fastapi.testclient import TestClient
from test_cloud_tracking import Uploads, wait_for
from test_player_tracking import LOCAL, _FakeVisionBackend, _setup_api_match, _write_dummy_video

from pb_tokei.annotate.app import create_app
from pb_tokei.annotate.cloud_tracking import CloudServices
from pb_tokei.ball_event_crops import CROP_PX
from pb_tokei.ball_event_model import FEATURE_COUNT, MARKS, MAX_BOXES, EventTrack
from pb_tokei.ball_labels import BallMark
from pb_tokei.cli import main
from pb_tokei.cloud.r2 import R2ObjectStore
from pb_tokei.player_vision import DeviceKind
from pb_tokei.rally_log import CameraView, PlaySegment, RallyLog
from pb_tokei.vision_tasks import ball_events, event_networks
from pb_tokei.vision_tasks.ball import BallPoint, Candidates
from pb_tokei.vision_tasks.ball_events import DEFAULT_EVENT_MODEL_ID, EVENT_MODELS
from pb_tokei.vision_tasks.request import InvalidPayloadError, VisionTaskRequest
from pb_tokei.vision_tasks.stored import inputs_key, worker_version

CONTACT, BOUNCE = MARKS.index(BallMark.CONTACT), MARKS.index(BallMark.BOUNCE)


class FakeEvents:
    """Puts a contact on the fifth frame it sees and a bounce on the thirteenth."""

    device = DeviceKind.CPU

    def __init__(self) -> None:
        self.seen: list[tuple[tuple[int, ...], tuple[int, ...]]] = []

    def load(self) -> None:
        pass

    def score_events(self, inputs: np.ndarray, crops: np.ndarray) -> np.ndarray:
        self.seen.append((inputs.shape, crops.shape))
        scores = np.full((len(inputs), len(MARKS)), 0.1, dtype=np.float32)
        scores[4, CONTACT] = 0.9
        scores[12, BOUNCE] = 0.8
        return scores


class MovingBall:
    """Finds the ball crossing the picture, so the solver keeps its track."""

    device = DeviceKind.CPU
    threshold = 0.5

    def __init__(self) -> None:
        self.windows = 0

    def load(self) -> None:
        pass

    def detect_windows(self, windows: Sequence[Sequence[np.ndarray]]) -> list[list[Candidates]]:
        found: list[list[Candidates]] = []
        for window in windows:
            first = (self.windows * 3) % 17
            found.append(
                [(BallPoint(0.10 + 0.03 * (first + j), 0.5, 0.9),) for j in range(len(window))]
            )
            self.windows += 1
        return found


def _track(frames: int, *, first_frame: int = 0) -> EventTrack:
    x = np.linspace(0.2, 0.8, frames)
    return EventTrack(
        first_frame=first_frame,
        ball=np.column_stack([x, np.full(frames, 0.5), np.full(frames, 0.9)]).astype(np.float32),
        interpolated=np.zeros(frames, dtype=bool),
        repeated=np.zeros(frames, dtype=bool),
        boxes=np.full((frames, MAX_BOXES, 4), np.nan, dtype=np.float32),
    )


def _request(frames: int, *, inputs: dict[str, str] | None = None) -> VisionTaskRequest:
    return ball_events.ball_events_request(
        "a" * 64,
        0,
        frames - 1,
        model=DEFAULT_EVENT_MODEL_ID,
        ball_model="fake-ball",
        inputs={"ball": "one"} if inputs is None else inputs,
    )


def test_score_spans_keep_every_frame_once_with_context_either_side() -> None:
    for frames in (1, 600, 601, 1500):
        kept: list[int] = []
        for seen, keep in ball_events.score_spans(frames):
            rows = list(range(frames))[seen]
            assert len(rows) <= ball_events.MAX_SCORED_FRAMES + 2 * ball_events.SCORE_CONTEXT_FRAMES
            kept.extend(rows[keep])
        assert kept == list(range(frames))
    seen, keep = ball_events.score_spans(1500)[1]
    assert (seen.start, seen.stop) == (600 - 64, 1200 + 64)
    assert (keep.start, keep.stop) == (64, 664)


def test_run_scores_every_frame_and_its_payload_only_answers_its_own_request(
    tmp_path: Path,
) -> None:
    video = tmp_path / "clip.mp4"
    _write_dummy_video(video, n_frames=20)
    request, backend = _request(20), FakeEvents()

    payload = ball_events.run(
        request, video, inputs=ball_events.encode_inputs(_track(20)), backend=backend
    )

    scores = ball_events.decode_payload(request, payload)
    assert scores.model == DEFAULT_EVENT_MODEL_ID
    assert scores.scores.shape == (20, 2)
    assert int(scores.scores[:, CONTACT].argmax()) == 4
    assert backend.seen == [((20, FEATURE_COUNT), (20, 3, CROP_PX, CROP_PX))]
    # Scores worked out from another ball track are not this request's.
    with pytest.raises(InvalidPayloadError):
        ball_events.decode_payload(_request(20, inputs={"ball": "two"}), payload)
    with pytest.raises(InvalidPayloadError):
        ball_events.decode_payload(request, b"not a payload")


def test_run_refuses_inputs_for_other_frames_and_needs_no_networks_without_a_ball(
    tmp_path: Path,
) -> None:
    video = tmp_path / "clip.mp4"
    _write_dummy_video(video, n_frames=20)
    request, backend = _request(20), FakeEvents()
    with pytest.raises(InvalidPayloadError, match="cover"):
        ball_events.run(
            request, video, inputs=ball_events.encode_inputs(_track(19)), backend=backend
        )

    track = _track(20)
    lost = replace(track, ball=np.full_like(track.ball, np.nan))
    payload = ball_events.run(
        request, video, inputs=ball_events.encode_inputs(lost), backend=backend
    )
    assert not ball_events.decode_payload(request, payload).scores.any()
    assert backend.seen == []


def test_every_event_model_is_pinned_to_the_weights_its_key_names() -> None:
    for model in EVENT_MODELS.values():
        assert len(set(model.sha256)) > 1  # Not a placeholder.
        assert model.sha256 in str(model.source)


def test_learned_events_reach_the_timeline_in_both_camera_views(tmp_path: Path) -> None:
    db, match_id, _roster, _video = _setup_api_match(tmp_path)
    main, side = PlaySegment(0, 16, CameraView.MAIN), PlaySegment(20, 36, CameraView.SIDELINE)
    with RallyLog.open(db) as log:
        log.replace_play_segments(match_id, (main, side))
    store = FakeObjectStore()
    events = FakeEvents()
    platform = FakeComputePlatform(
        store, _FakeVisionBackend(), ball_backend=MovingBall(), event_backend=events
    )
    services = CloudServices(store, platform, worker_version, Uploads())
    static = tmp_path / "static"
    static.mkdir()
    app = create_app(
        db,
        static_dir=static,
        player_backend_factory=lambda _pref: _FakeVisionBackend(),
        ball_backend_factory=lambda _pref: MovingBall(),
        cloud_factory=lambda: services,
    )
    match = f"/api/matches/{match_id}"
    track = f"{match}/player-tracking/track"
    main_body = {"start_frame": 0, "end_frame": 16, "camera_view": "main"}
    find_events = {"task_kind": "ball_events", "backend": "cloud"}

    with TestClient(app, base_url=LOCAL, headers={"Origin": LOCAL}) as client:

        def spans() -> list[tuple[str, bool]]:
            status = client.get(f"{match}/player-tracking").json()
            return [(span["status"], span["ready"]) for span in status["ball_event_spans"]]

        def timeline() -> dict:
            wait_for(
                lambda: (
                    client.get(f"{match}/ball-tracking/events").json()["player_solve"] != "solving"
                )
            )
            return client.get(f"{match}/ball-tracking/events").json()

        # Nothing to find events from yet, and never on this computer.
        refused = client.post(track, json=find_events | {"segments": [main_body]})
        assert refused.status_code == 422
        assert "Track the ball and the Players" in str(refused.json()["detail"])
        local = client.post(track, json={"task_kind": "ball_events", "backend": "local"})
        assert (local.status_code, local.json()["detail"]) == (
            422,
            "Finding contacts and bounces runs on cloud only",
        )
        assert spans() == [("pending", False), ("pending", False)]

        for kind in ("ball", "player_layer1"):
            tracked = client.post(track, json={"task_kind": kind, "backend": "local", "wait": True})
            assert tracked.status_code == 200
        assert spans() == [("pending", True), ("pending", False)]
        before = timeline()
        assert (before["learned_segments"], before["rule_segments"]) == (0, 1)
        assert before["event_model"] is None

        assert client.post(track, json=find_events).status_code == 200
        wait_for(lambda: bool(platform._jobs))
        (job,) = platform._jobs.values()
        assert store.exists(inputs_key(job.request))
        platform.advance()
        platform.advance()
        wait_for(lambda: spans()[0] == ("done", True))

        after = timeline()
        assert (after["learned_segments"], after["rule_segments"]) == (1, 0)
        assert after["event_model"] == DEFAULT_EVENT_MODEL_ID
        found = [e for e in after["events"] if e["kind"] != "net_crossing"]
        assert [(e["kind"], e["frame"]) for e in found] == [("contact", 4), ("bounce", 12)]
        assert found[0]["x"] == pytest.approx(0.22, abs=0.02)
        assert found[1]["court_x"] is not None
        # Net crossings still come from the rules.
        assert [e for e in after["events"] if e["kind"] == "net_crossing"] == [
            e for e in before["events"] if e["kind"] == "net_crossing"
        ]


def test_publish_model_joins_two_rounds_and_uploads_them_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    rounds = {name: tmp_path / name for name in ("path", "images")}
    for name, folder in rounds.items():
        folder.mkdir()
        (folder / "weights-0.pth").write_bytes(name.encode())
    monkeypatch.setattr(
        event_networks, "bundle_weights", lambda path, images: b"|".join([*path, *images])
    )
    store = FakeObjectStore()
    monkeypatch.setattr(R2ObjectStore, "from_settings", lambda: store)
    command = ["ball-events", "publish-model", str(rounds["path"]), str(rounds["images"])]
    key = ball_events.event_weights_key(hashlib.sha256(b"path|images").hexdigest())

    assert main([*command, "--dry-run"]) == 0
    assert key in capsys.readouterr().out
    assert store.objects == {}

    assert main(command) == 0
    assert store.objects == {key: b"path|images"}
    assert main(command) == 0
    assert "Already uploaded" in capsys.readouterr().out

    assert main([*command[:2], str(tmp_path), str(rounds["images"])]) == 1
