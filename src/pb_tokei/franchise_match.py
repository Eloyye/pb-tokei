"""Who won the Matches of a Franchise Match, for the check that Game 4 wasn't needed.

Game 4 is not played when one Franchise wins Games 1-3. Unlike Derived facts (ADR 0003), a
Match's winner here reads `Rally.status`: it is known only once every Rally of its Game is Done.
"""

from __future__ import annotations

from collections.abc import Sequence

from pb_tokei.events.derived import resolve_rally_winner
from pb_tokei.rally_log import (
    REQUIRED_FRANCHISE_POSITIONS,
    AdjustmentKind,
    FranchiseId,
    FranchiseMatchId,
    Game,
    MatchRoster,
    RallyLog,
    RallyStatus,
    TeamId,
)

_MATCH_ENDING_ADJUSTMENTS = frozenset({AdjustmentKind.RETIREMENT, AdjustmentKind.FORFEIT})


def match_winner(games: Sequence[Game], roster: MatchRoster) -> TeamId | None:
    """The Team that won a Match, when the Rally Log settles it.

    A Retirement or Forfeit gives the Match to the other Team. Otherwise the winner is the
    effective winner of the last Game's last Rally, once every Rally of that Game is Done.
    """
    for game in games:
        for adjustment in game.adjustments:
            if adjustment.kind in _MATCH_ENDING_ADJUSTMENTS:
                return roster.other_team_id(adjustment.team_id)
    if not games:
        return None
    rallies = games[-1].rallies
    if not rallies or any(rally.status is not RallyStatus.DONE for rally in rallies):
        return None
    return resolve_rally_winner(rallies[-1], roster)


def swept_by(log: RallyLog, franchise_match_id: FranchiseMatchId) -> FranchiseId | None:
    """The Franchise that won all of Games 1-3 of a Franchise Match, or None when neither did or
    any of those results is not settled yet. Team A plays for Franchise A in every Match."""
    positions = log.franchise_match_positions(franchise_match_id)
    if not positions.keys() >= REQUIRED_FRANCHISE_POSITIONS:
        return None
    match_ids = [positions[position] for position in REQUIRED_FRANCHISE_POSITIONS]
    games = log.load_match_games(match_ids)
    team_a_won: set[bool] = set()
    for match_id in match_ids:
        roster = log.get_match_roster(match_id)
        winner = match_winner(games[match_id].games, roster)
        if winner is None:
            return None
        team_a_won.add(winner == roster.team_a_id)
    if len(team_a_won) != 1:
        return None
    franchise_match = log.get_franchise_match(franchise_match_id)
    return franchise_match.franchise_a_id if team_a_won.pop() else franchise_match.franchise_b_id
