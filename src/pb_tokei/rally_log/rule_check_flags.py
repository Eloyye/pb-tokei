from collections.abc import Sequence
from dataclasses import dataclass

from pydantic import JsonValue
from pydantic_core import to_jsonable_python

from .model import Game


@dataclass(frozen=True)
class RuleCheckFlag:
    key: str
    note: str | None
    evidence: dict[str, JsonValue]


def games_evidence(games: Sequence[Game]) -> JsonValue:
    return to_jsonable_python(games)


def evidence_matches(evidence: dict[str, JsonValue], games: JsonValue) -> bool:
    return all(_read_path(games, path) == expected for path, expected in evidence.items())


def _read_path(value: JsonValue, path: str) -> JsonValue:
    for part in path.split("/"):
        if isinstance(value, dict):
            value = value.get(part)
        elif isinstance(value, list):
            if part == "length":
                value = len(value)
            elif part.isascii() and part.isdecimal() and len(part) <= 10:
                index = int(part)
                value = value[index] if index < len(value) else None
            else:
                return None
        else:
            return None
    return value
