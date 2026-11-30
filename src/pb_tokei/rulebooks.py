"""The playing rules a Tournament uses for checks and pre-fill (ADR 0018)."""

from collections.abc import Callable
from dataclasses import dataclass, replace
from enum import StrEnum

from .rally_log.model import Score, Tour


class ChallengeCost(StrEnum):
    NONE = "none"
    TIMEOUT = "timeout"
    POINT_PENALTY = "point_penalty"


@dataclass(frozen=True)
class ChallengeContext:
    """The challenging Team's allowances and conduct record immediately before the ruling."""

    free_challenge_available: bool
    timeout_available: bool
    prior_warning: bool
    prior_mark_or_foul: bool


type ScoreEffect = Callable[[Score, bool], Score]


@dataclass(frozen=True)
class Rulebook:
    tour: Tour
    first_year: int
    service_let: bool
    # None means the rule is unconfirmed. POINT_PENALTY uses this Rulebook's technical_foul
    # score effect. NONE can still consume a free challenge or issue a warning or Mark.
    failed_challenge: Callable[[ChallengeContext], ChallengeCost] | None
    # The bool indicates whether the offending Team is serving.
    technical_foul: ScoreEffect

    @property
    def id(self) -> str:
        return f"{self.tour}-{self.first_year}"


def _award_opponent_point(score: Score, offender_serving: bool) -> Score:
    if offender_serving:
        return replace(score, receiving=score.receiving + 1)
    return replace(score, serving=score.serving + 1)


def _deduct_point_or_award_at_zero(score: Score, offender_serving: bool) -> Score:
    if offender_serving and score.serving:
        return replace(score, serving=score.serving - 1)
    if not offender_serving and score.receiving:
        return replace(score, receiving=score.receiving - 1)
    return _award_opponent_point(score, offender_serving)


def _ppa_2025_challenge(context: ChallengeContext) -> ChallengeCost:
    if not context.free_challenge_available and context.prior_warning:
        return ChallengeCost.POINT_PENALTY
    return ChallengeCost.NONE


def _mlp_2025_challenge(context: ChallengeContext) -> ChallengeCost:
    return ChallengeCost.NONE if context.free_challenge_available else ChallengeCost.POINT_PENALTY


def _upa_challenge(context: ChallengeContext) -> ChallengeCost:
    if context.timeout_available:
        return ChallengeCost.TIMEOUT
    return ChallengeCost.POINT_PENALTY if context.prior_mark_or_foul else ChallengeCost.NONE


RULEBOOKS = {
    rulebook.id: rulebook
    for rulebook in (
        Rulebook(
            Tour.PPA,
            2025,
            # 2025 PPA Player Handbook, §2.B.ii.1(d).
            # https://www.ppatour.com/about/player-handbook/
            service_let=True,
            # 2025 PPA Tour Rule Changes, “Video Reviews and Challenges”; a second technical
            # warning becomes a Technical Foul under 2025 USA Pickleball §13.G.3.b.
            # https://pickleball.com/news/ppa-tour-rule-changes-for-professional-competition-in-2025
            failed_challenge=_ppa_2025_challenge,
            # 2025 PPA Player Handbook §2.A.ii adopts USA Pickleball; 2025 USAP §13.G.2/3.c.
            technical_foul=_deduct_point_or_award_at_zero,
        ),
        Rulebook(
            Tour.APP,
            2025,
            # APP applies the USA Pickleball rulebook; 2025 §4.A.2 allows net contact.
            # https://www.theapp.global/rules/app-next-rules
            # https://usapickleball.org/docs/2025-USA-Pickleball-Rulebook.pdf
            service_let=False,
            # TODO: Confirm the APP pro policy for a failed review of a Rally call. The USA
            # Pickleball penalty for appealing a referee's rules interpretation is separate.
            failed_challenge=None,
            # 2025 USA Pickleball Official Rulebook §13.G.2 and §13.G.3.c.
            technical_foul=_deduct_point_or_award_at_zero,
        ),
        Rulebook(
            Tour.MLP,
            2025,
            # 2025 MLPlay Rules Guide (April 18), §8.
            # https://majorleaguepickleball.co/wp-content/uploads/2025-MLP-Rules-Guide-4.18.25.pdf
            service_let=True,
            # 2025 MLPlay Rules Guide §10.A–C. An Orange Card follows once free challenges run out.
            failed_challenge=_mlp_2025_challenge,
            # 2025 MLPlay Rules Guide §12.B. The opponent gains a point.
            technical_foul=_award_opponent_point,
        ),
        Rulebook(
            Tour.PPA,
            2026,
            # UPA-A Rulebook 2026–2027, PR 3.3. Effective May 22, 2026.
            # https://upaa.unitedpickleball.com/wp-content/uploads/2026/08/V0.9-8.24.26-UPA-A-Rulebook-.pdf
            service_let=True,
            # UPA-A Rulebook 2026–2027, PR 6.5, Video Challenge penalty.
            failed_challenge=_upa_challenge,
            # UPA-A Rulebook 2026–2027, §12.3.3, Foul.
            technical_foul=_award_opponent_point,
        ),
        Rulebook(
            Tour.MLP,
            2026,
            # 2026 MLPlay Rules Guide (May 17), §8.
            # https://upaa.unitedpickleball.com/wp-content/uploads/2026/05/2026-MLPlay-Rules-Guide-5.17.26.pdf
            service_let=True,
            # 2026 MLPlay Rules Guide §9–10 and §12.A. A timeout can be spent on a Video
            # Challenge; once used, a further Mark costs a point if a Mark or Foul exists.
            failed_challenge=_upa_challenge,
            # 2026 MLPlay Rules Guide §12.B, Foul (Orange Card).
            technical_foul=_award_opponent_point,
        ),
    )
}


def rulebooks_for_tour(tour: Tour) -> list[Rulebook]:
    return sorted(
        (rulebook for rulebook in RULEBOOKS.values() if rulebook.tour is tour),
        key=lambda rulebook: rulebook.first_year,
        reverse=True,
    )


def latest_rulebook(tour: Tour) -> Rulebook:
    return rulebooks_for_tour(tour)[0]


def require_rulebook(rulebook_id: str, tour: Tour) -> Rulebook:
    rulebook = RULEBOOKS.get(rulebook_id)
    if rulebook is None:
        raise ValueError(f"Unknown Rulebook {rulebook_id!r}")
    if rulebook.tour is not tour:
        raise ValueError(f"Rulebook {rulebook_id!r} is not for the {tour.upper()} Tour")
    return rulebook
