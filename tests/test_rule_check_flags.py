import json
from pathlib import Path
from typing import TypedDict

import pytest
from pydantic import JsonValue

from pb_tokei.rally_log.rule_check_flags import evidence_matches


class EvidenceCase(TypedDict):
    name: str
    evidence: dict[str, JsonValue]
    matches: bool


_fixture = json.loads(
    (Path(__file__).parent / "fixtures" / "rule-check-evidence.json").read_text(encoding="utf-8")
)


@pytest.mark.parametrize("case", _fixture["cases"], ids=lambda case: case["name"])
def test_rule_check_evidence_path_contract(case: EvidenceCase) -> None:
    assert evidence_matches(case["evidence"], _fixture["snapshot"]) == case["matches"]
