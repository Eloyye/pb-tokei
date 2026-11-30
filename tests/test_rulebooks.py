from dataclasses import replace

import pytest

from pb_tokei.rally_log import Score
from pb_tokei.rulebooks import RULEBOOKS, ChallengeContext, ChallengeCost


def test_app_challenge_penalty_is_unconfirmed() -> None:
    assert RULEBOOKS["app-2025"].failed_challenge is None


@pytest.mark.parametrize(
    ("rulebook_id", "offender_serving", "score", "expected"),
    [
        ("app-2025", True, Score(4, 7, 2), Score(3, 7, 2)),
        ("ppa-2025", False, Score(4, 7, 1), Score(4, 6, 1)),
        ("ppa-2025", True, Score(0, 7, 2), Score(0, 8, 2)),
        ("app-2025", False, Score(4, 0, 1), Score(5, 0, 1)),
        ("mlp-2025", True, Score(4, 7, 2), Score(4, 8, 2)),
        ("ppa-2026", False, Score(4, 7, 1), Score(5, 7, 1)),
    ],
)
def test_technical_foul_depends_on_score_and_serving_team(
    rulebook_id: str, offender_serving: bool, score: Score, expected: Score
) -> None:
    assert RULEBOOKS[rulebook_id].technical_foul(score, offender_serving) == expected


@pytest.mark.parametrize(
    ("rulebook_id", "allowances", "expected"),
    [
        ("ppa-2025", {"prior_warning": True}, ChallengeCost.POINT_PENALTY),
        ("ppa-2025", {}, ChallengeCost.NONE),
        ("mlp-2025", {"free_challenge_available": True}, ChallengeCost.NONE),
        ("mlp-2025", {}, ChallengeCost.POINT_PENALTY),
        ("ppa-2026", {"timeout_available": True}, ChallengeCost.TIMEOUT),
        ("ppa-2026", {}, ChallengeCost.NONE),
        ("mlp-2026", {"prior_mark_or_foul": True}, ChallengeCost.POINT_PENALTY),
    ],
)
def test_failed_challenge_cost_uses_allowances(
    rulebook_id: str, allowances: dict[str, bool], expected: ChallengeCost
) -> None:
    policy = RULEBOOKS[rulebook_id].failed_challenge
    assert policy is not None
    assert policy(replace(ChallengeContext(False, False, False, False), **allowances)) is expected
