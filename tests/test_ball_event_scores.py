"""The `ball_events` Task Kind, and its scores' way to the Timeline (ADR 0035)."""

from __future__ import annotations

import hashlib
import threading
from collections.abc import Collection, Sequence
from dataclasses import replace
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import torch
from fake_cloud import FakeComputePlatform, FakeObjectStore
from fastapi.testclient import TestClient
from test_ball_events import _player_state
from test_ball_hidden_path import turning_ball
from test_cloud_tracking import Uploads, wait_for
from test_player_tracking import LOCAL, _FakeVisionBackend, _setup_api_match, _write_dummy_video

from pb_tokei import ball_event_scores
from pb_tokei.annotate import ball as annotate_ball
from pb_tokei.annotate.app import create_app
from pb_tokei.annotate.cloud_tracking import CloudServices
from pb_tokei.ball_colour import PeakColours
from pb_tokei.ball_event_crops import CROP_PX
from pb_tokei.ball_event_model import FEATURE_COUNT, MARKS, MAX_BOXES, EventTrack
from pb_tokei.ball_event_scores import BallEventScoresCache, learned_events, likely_events
from pb_tokei.ball_flight import BallFlightEventKind, SolvedBallFlights, solve_ball_flights
from pb_tokei.ball_labels import BallMark
from pb_tokei.ball_tracking import BallTrackingCache, SolvedBallSegment, TrackedBallPoint
from pb_tokei.camera_motion import CameraMotionCache
from pb_tokei.cli import main
from pb_tokei.cloud.r2 import R2ObjectStore
from pb_tokei.player_tracking import FramePlayerState, PlayerTrackingCache
from pb_tokei.player_vision import DeviceKind, PlayerTrackingCancelledError
from pb_tokei.rally_log import CameraView, CourtPoint, PlayerId, PlaySegment, RallyLog, new_id
from pb_tokei.repeated_frames import RepeatedFramesCache
from pb_tokei.vision_tasks import ball as ball_task
from pb_tokei.vision_tasks import ball_events, event_networks
from pb_tokei.vision_tasks.ball import BallPoint, Candidates, SegmentBall
from pb_tokei.vision_tasks.ball_events import (
    DEFAULT_EVENT_MODEL_ID,
    EVENT_MODELS,
    SegmentEventScores,
)
from pb_tokei.vision_tasks.player_layer1 import SegmentDetections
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
    """Finds the ball crossing the picture, so the solver keeps its track, but not on `hidden`
    frames."""

    device = DeviceKind.CPU
    threshold = 0.5

    def __init__(self, hidden: Collection[int] = ()) -> None:
        self.hidden = hidden
        self.windows = 0

    def load(self) -> None:
        pass

    def detect_windows(self, windows: Sequence[Sequence[np.ndarray]]) -> list[list[Candidates]]:
        found: list[list[Candidates]] = []
        for window in windows:
            first = (self.windows * 3) % 17
            found.append(
                [
                    ()
                    if first + j in self.hidden
                    else (BallPoint(0.10 + 0.03 * (first + j), 0.5, 0.9),)
                    for j in range(len(window))
                ]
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


def test_learned_events_reach_the_timeline_in_both_camera_views(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    weighed: list[object] = []
    # The networks see a contact on frame 4.
    hidden = range(3, 6)

    def solve(*args: Any, likely: object = None, **kwargs: Any) -> SolvedBallFlights:
        weighed.append(likely)
        return solve_ball_flights(*args, likely=likely, **kwargs)  # ty: ignore[invalid-argument-type]

    monkeypatch.setattr(annotate_ball, "solve_ball_flights", solve)
    db, match_id, _roster, _video = _setup_api_match(tmp_path)
    main, side = PlaySegment(0, 16, CameraView.MAIN), PlaySegment(20, 36, CameraView.SIDELINE)
    with RallyLog.open(db) as log:
        log.replace_play_segments(match_id, (main, side))
    store = FakeObjectStore()
    events = FakeEvents()
    platform = FakeComputePlatform(
        store, _FakeVisionBackend(), ball_backend=MovingBall(hidden), event_backend=events
    )
    services = CloudServices(store, platform, worker_version, Uploads())
    static = tmp_path / "static"
    static.mkdir()
    app = create_app(
        db,
        static_dir=static,
        player_backend_factory=lambda _pref: _FakeVisionBackend(),
        ball_backend_factory=lambda _pref: MovingBall(hidden),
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

        def flights_weigh() -> object:
            """What the Flights of the Main View were last given as likely events."""
            weighed.clear()
            params = {"start_frame": 0}
            assert client.get(f"{match}/ball-tracking/flights", params=params).status_code == 200
            return weighed[-1] if weighed else "cached"

        assert flights_weigh() is None
        assert (before["learned_segments"], before["rule_segments"]) == (0, 1)
        assert before["event_model"] is None

        assert client.post(track, json=find_events).status_code == 200
        wait_for(lambda: bool(platform._jobs))
        (job,) = platform._jobs.values()
        assert store.exists(inputs_key(job.request))
        platform.advance()
        platform.advance()
        wait_for(lambda: spans()[0] == ("done", True))

        # The Flights are fitted again, now with what the networks saw.
        likely = flights_weigh()
        assert isinstance(likely, tuple)
        assert [(event.kind, event.frame) for event in likely] == [("contact", 4), ("bounce", 12)]
        after = timeline()
        assert (after["learned_segments"], after["rule_segments"]) == (1, 0)
        assert after["event_model"] == DEFAULT_EVENT_MODEL_ID
        found = [e for e in after["events"] if e["kind"] != "net_crossing"]
        assert [(e["kind"], e["frame"]) for e in found] == [("contact", 4), ("bounce", 12)]
        assert found[0]["x"] == pytest.approx(0.22, abs=0.02)
        assert [point["frame"] for point in found[0]["hidden_path"]] == list(hidden)
        assert found[1]["court_x"] is not None
        # Net crossings still come from the rules.
        assert [e for e in after["events"] if e["kind"] == "net_crossing"] == [
            e for e in before["events"] if e["kind"] == "net_crossing"
        ]


def test_a_side_view_contacts_hidden_path_leaves_out_repeated_frames(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sha, side = "a" * 64, PlaySegment(100, 140, CameraView.SIDELINE)
    balls = BallTrackingCache(tmp_path / "ball", model="fake-ball")
    repeated_frames = RepeatedFramesCache(tmp_path / "repeated")
    scores = BallEventScoresCache(balls, PlayerTrackingCache(tmp_path / "players"), repeated_frames)
    # The picture on frame 115, just before the gap, repeats the one on 114.
    before = turning_ball().point_at(114)
    assert before is not None
    ball = turning_ball(lost=range(116, 124), moved={115: (before.x, before.y)})
    found = tuple(None if p is None else BallPoint(p.x, p.y, p.confidence) for p in ball.points)
    track = SegmentBall(side.start_frame, side.end_frame, "fake-ball", found, DeviceKind.CPU)
    balls.put(sha, side, ball_task.encode_payload(balls.request(sha, side), track))
    seen = np.zeros((side.end_frame - side.start_frame + 1, len(MARKS)))
    seen[120 - side.start_frame, CONTACT] = 0.9
    request = scores.request(sha, side)
    scores.put(sha, side, ball_events.encode_payload(request, seen, DeviceKind.CPU))

    asked: list[PlaySegment] = []
    repeats: frozenset[int] = frozenset()

    def in_segments(
        _self: object, _video: object, _sha: object, segments: Collection[PlaySegment]
    ) -> dict[PlaySegment, frozenset[int]]:
        asked.extend(segments)
        return dict.fromkeys(segments, repeats)

    monkeypatch.setattr(RepeatedFramesCache, "in_segments", in_segments)
    service = annotate_ball.BallTrackingService(
        lambda: balls,
        CameraMotionCache(tmp_path / "motion"),
        repeated_frames,
        event_scores=lambda: scores,
    )

    def contact_y() -> float:
        (contact,) = service.events(None, sha, (side,), ()).events
        assert isinstance(contact, annotate_ball.ContactBallEventOut)
        assert [point.frame for point in contact.hidden_path] == list(range(116, 124))
        return contact.y

    misled = contact_y()
    assert asked == [side]
    repeats = frozenset({115})
    assert contact_y() == pytest.approx(0.7, abs=1e-3)
    assert misled != pytest.approx(0.7, abs=1e-3)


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


def test_the_context_covers_all_the_networks_can_see() -> None:
    network = event_networks.EventNetwork().eval()
    frames = 2 * event_networks.REACH_FRAMES + 41
    middle = frames // 2
    inputs = torch.zeros(1, FEATURE_COUNT, frames, requires_grad=True)
    # Without the normalisation, which looks at the whole stretch, only the convolutions reach.
    for module in network.modules():
        if isinstance(module, torch.nn.GroupNorm):
            module.forward = lambda x: x  # ty: ignore[invalid-assignment]
    network(inputs)[0, :, middle].sum().backward()
    assert inputs.grad is not None
    seen = inputs.grad.abs().sum(dim=(0, 1)).nonzero().flatten()
    assert middle - int(seen.min()) == event_networks.REACH_FRAMES
    assert int(seen.max()) - middle == event_networks.REACH_FRAMES
    assert ball_events.SCORE_CONTEXT_FRAMES >= event_networks.REACH_FRAMES


class RowNumbers(FakeEvents):
    """Scores each row by its place in the stretch it was given."""

    def score_events(self, inputs: np.ndarray, crops: np.ndarray) -> np.ndarray:
        self.seen.append((inputs.shape, crops.shape))
        rows = np.arange(len(inputs), dtype=np.float32) / 1000
        return np.column_stack([rows, rows])


def test_a_long_play_segment_is_joined_from_stretches_without_their_context(
    tmp_path: Path,
) -> None:
    frames = 1300
    video = tmp_path / "long.mp4"
    _write_dummy_video(video, n_frames=frames)
    request, inputs = _request(frames), ball_events.encode_inputs(_track(frames))
    progress: list[tuple[int, int]] = []

    payload = ball_events.run(
        request,
        video,
        inputs=inputs,
        backend=RowNumbers(),
        on_progress=lambda done, total: progress.append((done, total)),
    )

    rows = np.rint(ball_events.decode_payload(request, payload).scores[:, 0] * 1000).astype(int)
    assert rows.tolist() == [*range(600), *range(64, 664), *range(64, 164)]
    assert progress == [(600, frames), (1200, frames), (frames, frames)]

    cancel = threading.Event()
    stopped = RowNumbers()
    with pytest.raises(PlayerTrackingCancelledError):
        ball_events.run(
            request,
            video,
            inputs=inputs,
            backend=stopped,
            on_progress=lambda _done, _total: cancel.set(),
            cancel=cancel,
        )
    assert len(stopped.seen) == 1


def _scores(rows: dict[int, tuple[float, float]], *, frames: int = 40) -> SegmentEventScores:
    """Scores of 0 but for `rows`, a contact and a bounce score by frame, from frame 100."""
    scores = np.zeros((frames, len(MARKS)), dtype=np.float32)
    for frame, (contact, bounce) in rows.items():
        scores[frame - 100, CONTACT], scores[frame - 100, BOUNCE] = contact, bounce
    return SegmentEventScores(100, 100 + frames - 1, DEFAULT_EVENT_MODEL_ID, scores, DeviceKind.CPU)


def _solved(*, lost: Sequence[int] = (), frames: int = 40) -> SolvedBallSegment:
    """A ball crossing the picture from frame 100, always on the court point (its x, 5)."""
    return SolvedBallSegment(
        100,
        100 + frames - 1,
        tuple(
            None
            if 100 + i in lost
            else TrackedBallPoint(
                x=0.1 + 0.02 * i,
                y=0.5,
                confidence=0.9,
                interpolated=False,
                court_point=CourtPoint(0.1 + 0.02 * i, 5.0),
                track_id=1,
            )
            for i in range(frames)
        ),
    )


class _OnePlayer:
    """One Player whose box is around the ball at frame 110 and nowhere near it elsewhere."""

    def __init__(self, player: PlayerId) -> None:
        self.player = player

    def frame_state(self, frame: int) -> FramePlayerState:
        x = 0.3 if frame == 110 else 0.95
        return FramePlayerState(
            frame=frame,
            players={self.player: _player_state(self.player, bbox=(x - 0.04, 0.4, x + 0.04, 0.6))},
            detections=(),
            near_team_id=None,
        )


def test_learned_events_apply_each_marks_own_threshold() -> None:
    contact, bounce = EVENT_MODELS[DEFAULT_EVENT_MODEL_ID].thresholds
    assert contact < bounce
    between = (contact + bounce) / 2
    found = learned_events(
        _scores({105: (contact - 0.01, 0), 115: (between, 0), 125: (0, between), 135: (0, 0.9)}),
        _solved(),
    )
    assert [(e.mark, e.frame) for e in found] == [(BallMark.CONTACT, 115), (BallMark.BOUNCE, 135)]
    assert found[0].score == pytest.approx(between)


def test_likely_events_keep_doubtful_peaks_with_how_probable_each_is() -> None:
    scores = _scores({105: (0.97, 0.0), 112: (0.0, 0.3), 120: (0.05, 0.0), 130: (0.0, 1.0)})

    likely = likely_events(scores)

    assert [(event.kind, event.frame) for event in likely] == [
        (BallFlightEventKind.CONTACT, 105),
        (BallFlightEventKind.BOUNCE, 112),
        (BallFlightEventKind.BOUNCE, 130),
    ]
    sure, doubtful, surest = (event.probability for event in likely)
    assert doubtful < 0.5 < 0.95 < sure < surest <= 1
    assert likely_events(_scores({})) == ()


def test_a_bounce_is_likelier_than_a_contact_with_the_same_score() -> None:
    contact, bounce = likely_events(_scores({105: (0.5, 0.0), 120: (0.0, 0.5)}))

    # Even odds before calibration, so these are the offsets of each mark's fitted line.
    assert (contact.kind, contact.probability) == (
        BallFlightEventKind.CONTACT,
        pytest.approx(0.29, abs=0.01),
    )
    assert (bounce.kind, bounce.probability) == (
        BallFlightEventKind.BOUNCE,
        pytest.approx(0.40, abs=0.01),
    )


def test_learned_events_give_contacts_a_hitter_and_bounces_a_court_point() -> None:
    player = PlayerId(new_id())
    found = learned_events(_scores({110: (0.9, 0.9), 130: (0.9, 0)}), _solved(), _OnePlayer(player))

    # Contact before bounce on the same frame.
    assert [(e.mark, e.frame, e.hitter_id) for e in found] == [
        (BallMark.CONTACT, 110, player),
        (BallMark.BOUNCE, 110, None),
        (BallMark.CONTACT, 130, None),
    ]
    assert found[0].hitter_confidence > 0
    assert (found[0].court_point, found[2].court_point) == (None, None)
    landing = found[1].court_point
    assert landing is not None
    assert (landing.x, landing.y) == (pytest.approx(0.3), 5.0)
    assert (found[0].x, found[0].y) == (pytest.approx(0.3), pytest.approx(0.5))


def test_learned_events_place_a_lost_ball_between_its_neighbours() -> None:
    scores = _scores({120: (0, 0.9)})
    (bounce,) = learned_events(scores, _solved(lost=range(118, 123)))
    assert bounce.x == pytest.approx(0.5, abs=0.01)
    assert bounce.court_point is None
    assert learned_events(scores, _solved(lost=range(100, 140))) == ()


def test_a_contact_that_hides_the_ball_goes_where_the_paths_either_side_meet() -> None:
    scores = _scores({120: (0.9, 0.9)})
    solved = turning_ball(lost=range(115, 124))

    contact, bounce = learned_events(scores, solved)

    assert (contact.x, contact.y) == (pytest.approx(0.5), pytest.approx(0.7))
    assert [point.frame for point in contact.hidden_path] == list(range(115, 124))
    # A bounce keeps its place on the line across the gap.
    assert bounce.y < 0.66
    assert bounce.hidden_path == ()


def test_a_contact_the_track_shows_has_no_hidden_path() -> None:
    (contact,) = learned_events(_scores({120: (0.9, 0)}), turning_ball())
    assert (contact.x, contact.y) == (pytest.approx(0.5), pytest.approx(0.7))
    assert contact.hidden_path == ()


def test_cached_scores_stop_matching_when_what_they_came_from_changes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sha, segment = "a" * 64, PlaySegment(0, 16, CameraView.MAIN)
    repeats = RepeatedFramesCache(tmp_path / "repeated")

    def cache(ball_model: str = "ball-a", detector: str = "people-a") -> BallEventScoresCache:
        return BallEventScoresCache(
            BallTrackingCache(tmp_path / "ball", model=ball_model),
            PlayerTrackingCache(tmp_path / "players", detector_model=detector, pose_model="pose"),
            repeats,
        )

    request = cache().request(sha, segment)
    payload = ball_events.encode_payload(request, np.zeros((17, 2)), DeviceKind.CPU)
    cache().put(sha, segment, payload)

    assert cache().get(sha, segment) is not None
    assert cache(ball_model="ball-b").get(sha, segment) is None
    assert cache(detector="people-b").get(sha, segment) is None
    assert cache().get(sha, PlaySegment(0, 16, CameraView.SIDELINE)) is None
    monkeypatch.setattr(ball_event_scores, "LAYER2_METHOD_VERSION", -1)
    assert cache().get(sha, segment) is None


def test_an_event_model_reads_coloured_tracks_only_if_it_learned_from_them(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sha, segment = "a" * 64, PlaySegment(0, 16, CameraView.MAIN)
    balls = BallTrackingCache(tmp_path / "ball", model="ball-a")
    players = PlayerTrackingCache(tmp_path / "players", detector_model="d", pose_model="p")
    scores = BallEventScoresCache(balls, players, RepeatedFramesCache(tmp_path / "repeated"))
    hand = BallPoint(0.6, 0.6, 0.9)
    ball = tuple(BallPoint(0.2 + 0.01 * f, 0.5, 0.5) for f in range(17))
    layer1 = SegmentBall(
        0,
        16,
        "ball-a",
        (hand,) * 17,
        DeviceKind.CPU,
        candidates=tuple((hand, point) for point in ball),
    )
    people = SegmentDetections(0, 16, 1, "d", "p", (), {}, DeviceKind.CPU)
    monkeypatch.setattr(balls, "get", lambda *_: layer1)
    monkeypatch.setattr(players, "get_layer1", lambda *_: people)
    colours: list[Path] = []

    def read_colours(video: Path, *_: object) -> PeakColours:
        colours.append(video)
        return ((0.0, 80.0),) * 17

    monkeypatch.setattr(balls, "colours", read_colours)
    video = tmp_path / "match.60fps.mp4"

    before = scores.request(sha, segment)
    scores.inputs(video, sha, segment)
    assert colours == []

    pinned = ball_events.EVENT_MODELS[scores.model]
    monkeypatch.setattr(
        ball_events,
        "EVENT_MODELS",
        {scores.model: replace(pinned, reads_coloured_tracks=True)},
    )
    after = scores.request(sha, segment)
    scores.inputs(video, sha, segment)
    assert colours == [video]
    assert ball_events.cache_key(after) != ball_events.cache_key(before)


def test_each_ball_models_tracks_are_scored_by_the_event_model_that_learned_from_them(
    tmp_path: Path,
) -> None:
    def event_model(ball_model: str) -> str:
        return BallEventScoresCache(
            BallTrackingCache(tmp_path / "ball", model=ball_model),
            PlayerTrackingCache(tmp_path / "players"),
            RepeatedFramesCache(tmp_path / "repeated"),
        ).model

    assert event_model("tracknetv3/pickleball-v3-overlap") == "ball-events/pickleball-v3"
    assert event_model("tracknetv3/pickleball-v2-overlap") == "ball-events/pickleball-v1"


def test_the_v3_event_model_keeps_the_thresholds_it_was_scored_with() -> None:
    pinned = ball_events.EVENT_MODELS["ball-events/pickleball-v3"]
    assert (pinned.contact_threshold, pinned.bounce_threshold) == (0.45, 0.50)
