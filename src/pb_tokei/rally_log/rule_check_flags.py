from collections.abc import Sequence
from dataclasses import dataclass

from pydantic import JsonValue
from pydantic_core import to_jsonable_python

from .model import Game, TeamId


@dataclass(frozen=True)
class RuleCheckFlag:
    key: str
    note: str | None
    evidence: dict[str, JsonValue]


def match_evidence(games: Sequence[Game], team_a_id: TeamId, team_b_id: TeamId) -> JsonValue:
    return {
        "games": to_jsonable_python(games),
        "team_a_id": str(team_a_id),
        "team_b_id": str(team_b_id),
    }


def evidence_matches(evidence: dict[str, JsonValue], snapshot: JsonValue) -> bool:
    """Check the evidence paths shared with the browser.

    Slash-separated segments select object properties or zero-based array indices written
    without leading zeros. The array segment `length` reads its length. Missing properties,
    out-of-range indices, and traversal into a scalar resolve to null. JSON object key order
    does not matter, and booleans are distinct from numbers.
    """
    return all(_json_equal(_read_path(snapshot, path), value) for path, value in evidence.items())


def _json_equal(a: JsonValue, b: JsonValue) -> bool:
    if isinstance(a, bool) or isinstance(b, bool):
        return a is b
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(_json_equal(x, y) for x, y in zip(a, b, strict=True))
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(_json_equal(a[key], b[key]) for key in a)
    return a == b


def _read_path(value: JsonValue, path: str) -> JsonValue:
    for part in path.split("/"):
        if isinstance(value, dict):
            value = value.get(part)
        elif isinstance(value, list):
            if part == "length":
                value = len(value)
            elif (
                len(part) <= len(str(len(value)))
                and part.isascii()
                and part.isdecimal()
                and (part == "0" or not part.startswith("0"))
            ):
                index = int(part)
                value = value[index] if index < len(value) else None
            else:
                return None
        else:
            return None
    return value
