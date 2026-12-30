from __future__ import annotations

from dataclasses import replace

import numpy as np
import pytest

from pb_tokei.ball_event_model import (
    CONTEXT_FRAMES,
    FEATURE_COUNT,
    MAX_BOXES,
    EventClip,
    best_threshold,
    build_event_clip,
    clip_tally,
    features,
    mirrored,
    pick_events,
    targets,
)
from pb_tokei.ball_labels import (
    BallLabel,
    BallMark,
    ImagePoint,
    LabelClip,
    LabelledClip,
    LabelSource,
    LabelState,
)
from pb_tokei.ball_tracking import SolvedBallSegment, TrackedBallPoint
from pb_tokei.cloud.event_options import EventOptions, mean_scores, training_jobs
from pb_tokei.cloud.event_round import Untracked, compare_with_rules, price_round
from pb_tokei.cloud.event_training import fit
from pb_tokei.rally_log import CameraView
from pb_tokei.vision_tasks.ball import (
    TRACKNETV3_PICKLEBALL_V2_MODEL_ID,
    TRACKNETV3_PICKLEBALL_V2_OVERLAP_MODEL_ID,
)


def flight(
    seed: int = 0,
    *,
    tournament: str = "A",
    frames: int = 160,
    every: int = 40,
    x_speed: float = 0.006,
) -> EventClip:
    """A ball hit back and forth, bouncing halfway between hits, with a person at each hit."""
    rng = np.random.default_rng(seed)
    offset = int(rng.integers(10, every))
    t = np.arange(frames)
    phase = (t - offset) % (2 * every)
    x = 0.4 + x_speed * np.where(phase < every, phase, 2 * every - phase)
    half = ((t - offset) % every) / (every / 2)
    y = 0.6 - 0.12 * np.where(half < 1, 1 - half**2, 1 - (2 * (half - 1) - 1) ** 2)
    ball = np.stack([x, y, np.ones(frames)], axis=1).astype(np.float32)
    boxes = np.full((frames, MAX_BOXES, 4), np.nan, dtype=np.float32)
    boxes[:, 0] = 0.35, 0.3, 0.41, 0.6
    boxes[:, 1] = 0.63, 0.3, 0.69, 0.6
    contacts = tuple(int(f) for f in t if (f - offset) % every == 0)
    bounces = tuple(int(f) for f in t if (f - offset) % every == every // 2)
    none = np.zeros(frames, dtype=bool)
    return EventClip(
        clip_id=f"{tournament}/{seed}",
        tournament=tournament,
        camera_view=CameraView.MAIN,
        start_frame=0,
        end_frame=frames - 1,
        first_frame=0,
        ball=ball,
        interpolated=none,
        repeated=none,
        boxes=boxes,
        marks={BallMark.CONTACT: contacts, BallMark.BOUNCE: bounces},
    )


def test_build_event_clip_keeps_context_but_scores_only_the_label_clip() -> None:
    points = tuple(TrackedBallPoint(i / 400, 0.5, 0.9, i == 101, None, 1) for i in range(300))
    label = BallLabel(
        1110,
        LabelState.VISIBLE,
        ImagePoint(0.5, 0.5),
        LabelSource.CHANGED,
        None,
        None,
        BallMark.BOUNCE,
    )
    labelled = LabelledClip(LabelClip(1100, 1120, CameraView.SIDELINE), (label,), frozenset())
    clip = build_event_clip(
        labelled,
        clip_id="v/1100-1120",
        tournament="A",
        solved=SolvedBallSegment(1000, 1299, points),
        detections=None,
        repeated_frames={1103},
    )
    assert clip.first_frame == 1100 - CONTEXT_FRAMES
    assert len(clip.ball) == 21 + 2 * CONTEXT_FRAMES
    assert clip.ball[clip.scored][0, 0] == pytest.approx(100 / 400)
    assert clip.interpolated[clip.scored].nonzero()[0].tolist() == [1]
    assert clip.repeated[clip.scored].nonzero()[0].tolist() == [3]
    assert clip.marks == {BallMark.CONTACT: (), BallMark.BOUNCE: (1110,)}
    assert targets(clip, 1.5)[:, 1].argmax() + clip.first_frame == 1110


def test_features_are_finite_with_no_ball_and_no_people() -> None:
    clip = flight()
    empty = replace(
        clip, ball=np.full_like(clip.ball, np.nan), boxes=np.full_like(clip.boxes, np.nan)
    )
    assert features(empty).shape == (160, FEATURE_COUNT)
    assert not features(empty).any()
    assert np.isfinite(features(clip)).all()


def test_a_repeated_frame_does_not_stop_the_ball() -> None:
    clip = flight(every=79)
    held = clip.ball.copy()
    repeated = np.zeros(160, dtype=bool)
    repeated[1::2] = True
    held[1::2] = held[::2]
    smooth, held_motion = features(clip)[:, 6], features(replace(clip, ball=held))[:, 6]
    fixed = features(replace(clip, ball=held, repeated=repeated))[:, 6]
    steady = slice(95, 125)
    assert np.abs(held_motion[steady] - smooth[steady]).max() > 0.1
    assert np.allclose(fixed[steady], smooth[steady], atol=1e-3)


def test_mirroring_twice_changes_nothing() -> None:
    clip = flight()
    assert np.allclose(features(mirrored(mirrored(clip))), features(clip), atol=1e-4)
    assert np.allclose(features(mirrored(clip))[:, 4], -features(clip)[:, 4], atol=1e-5)


def test_pick_events_keeps_the_higher_of_two_close_peaks() -> None:
    scores = np.zeros(40)
    scores[[5, 9, 30]] = 0.6, 0.9, 0.4
    assert pick_events(scores, 100, 0.5) == (109,)
    assert pick_events(scores, 100, 0.3) == (109, 130)


def test_a_tally_counts_each_event_once_and_skips_unmatched_edge_detections() -> None:
    clip = replace(flight(), marks={BallMark.CONTACT: (10, 50), BallMark.BOUNCE: (1,)})
    t = clip_tally(clip, BallMark.CONTACT, (9, 12, 80), 5)
    assert (t.hits, t.predicted, t.marked) == (1, 3, 2)
    assert t.f1 == pytest.approx(0.4)
    assert clip_tally(clip, BallMark.CONTACT, (0, 2, 3, 157, 159), 5).predicted == 1
    assert clip_tally(clip, BallMark.BOUNCE, (0,), 5).hits == 1


def test_the_network_finds_events_in_tournaments_it_never_saw() -> None:
    """The whole job on made-up flights: held-out scoring, thresholds and the rules comparison."""
    clips = [flight(i, tournament="ABC"[i % 3]) for i in range(9)]
    options = EventOptions(steps=80, batch=8, seeds=1)
    jobs = training_jobs([c.tournament for c in clips], options)
    assert jobs == [("A", 0), ("B", 0), ("C", 0), (None, 0)]
    fitted = [fit(clips, held_out, seed, options) for held_out, seed in jobs[:-1]]
    scores = mean_scores(fitted)
    assert all(f.weights for f in fitted)
    assert set(scores) == {c.clip_id for c in clips}
    rules = {c.clip_id: {BallMark.CONTACT: (), BallMark.BOUNCE: ()} for c in clips[:3]}
    rows = compare_with_rules(clips, scores, rules)
    assert len(rows) == 3 * 2 * 2
    assert min(r["network"].f1 for r in rows if r["tolerance"] == 5) > 0.9
    assert all(r["rules"].hits == 0 for r in rows)


def test_a_threshold_is_chosen_without_the_scored_tournament() -> None:
    clips = [flight(i, tournament=t) for i, t in enumerate("AB")]
    peaks = {}
    for clip, height in zip(clips, (0.9, 0.3), strict=True):
        scores = np.zeros((160, 2))
        scores[list(clip.marks[BallMark.CONTACT]), 0] = height
        peaks[clip.clip_id] = scores
    assert best_threshold(clips[1:], peaks, 0, 5) == pytest.approx(0.3)
    rows = compare_with_rules(clips, peaks, {})
    a, b = (r for r in rows if r["mark"] == "contact" and r["tolerance"] == 5)
    assert (a["threshold"], a["network"].f1) == (pytest.approx(0.3), 1.0)
    assert b["threshold"] == pytest.approx(0.5)
    assert b["network"].f1 == 0.0
    assert a["rules"] is None


def test_the_price_covers_only_what_is_still_untracked() -> None:
    options = EventOptions()
    v2, overlap = TRACKNETV3_PICKLEBALL_V2_MODEL_ID, TRACKNETV3_PICKLEBALL_V2_OVERLAP_MODEL_ID
    tracked = price_round(Untracked(), 6, options, v2)
    assert tracked.ball_usd == tracked.player_usd == 0
    more = price_round(Untracked(10_000, 2_500, 5, 5), 6, options, v2)
    assert more.ball_usd == pytest.approx((25 + 10_000 * 0.011315) * 0.000222, rel=1e-3)
    assert more.training_usd == tracked.training_usd > 0
    overlapped = price_round(Untracked(10_000, 2_500, 5, 5), 6, options, overlap)
    assert overlapped.ball_usd == pytest.approx((25 + 10_000 * 0.05) * 0.000222)


def test_training_refuses_a_single_tournament() -> None:
    with pytest.raises(ValueError, match="at least two"):
        training_jobs(["A", "A"], EventOptions())
