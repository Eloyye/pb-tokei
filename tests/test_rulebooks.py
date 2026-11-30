import json
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

from pb_tokei.rally_log import Score
from pb_tokei.rulebooks import (
    RULEBOOKS,
    ChallengeContext,
    ChallengeCost,
    FailedChallengePolicy,
    TechnicalFoulEffect,
)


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


_SHARED_CASES = json.loads(
    (Path(__file__).parents[1] / "web/src/lib/rulebook-cases.json").read_text()
)


@pytest.mark.parametrize("case", _SHARED_CASES["technical_foul"])
def test_technical_foul_matches_the_shared_cases(case: dict[str, Any]) -> None:
    # web/src/lib/rulebooks.test.ts asserts the same cases against the annotation app's copy.
    effect = TechnicalFoulEffect(case["effect"])
    assert effect(Score(**case["score"]), case["offender_serving"]) == Score(**case["expected"])


@pytest.mark.parametrize("case", _SHARED_CASES["failed_challenge"])
def test_failed_challenge_matches_the_shared_cases(case: dict[str, Any]) -> None:
    policy = FailedChallengePolicy(case["policy"])
    assert policy(ChallengeContext(**case["context"])) is ChallengeCost(case["cost"])


def test_the_shared_cases_cover_every_named_rule() -> None:
    assert {c["effect"] for c in _SHARED_CASES["technical_foul"]} == set(TechnicalFoulEffect)
    assert {c["policy"] for c in _SHARED_CASES["failed_challenge"]} == set(FailedChallengePolicy)
