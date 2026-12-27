"""The broadcasts of the Landmark dataset, split by event before any frame was looked at.

A split holds whole events, so the test split measures courts and cameras the model never saw.
Never move an event out of TEST, and never tune on it.
"""

from __future__ import annotations

import random

# YouTube id -> (split, event, duration in seconds). `local` broadcasts are already in footage/.
BROADCASTS: dict[str, tuple[str, str, int]] = {
    "3sC53GlvW_s": ("train", "PPA Austin Open", 2677),
    "4qSoA-jwpVM": ("train", "PPA Mesa Cup", 3124),
    "6DvG9O1DU3Q": ("train", "PPA Bristol Open", 3189),
    "6U1Y3o8EGOU": ("train", "PPA National Championships 2026", 3433),
    "9LsUs-SW4CI": ("train", "PPA Vegas Cup", 9373),
    "OiekkR7ip5U": ("train", "PPA Cape Coral Open", 4917),
    "Ut_7xCk8vPE": ("train", "PPA Atlanta Championships", 2967),
    "Xs6mTE69Nw8": ("train", "PPA Australia Open", 5012),
    "nVwO9DSwkSM": ("train", "PPA Masters", 2997),
    "oQnswgHggYU": ("train", "PPA Asia Malaysia Cup 2025", 4973),
    "F3nDUN7XBWY": ("train", "PPA Acrytech Atlanta Open", 2073),
    "BCWEjNHPNn0": ("train", "APP Columbus Open", 4440),
    "SReRh0djMy8": ("train", "APP Sacramento Open 2024", 3909),
    "u2aLP8XTE5I": ("train", "APP Delray Beach 2024", 4703),
    "Ey_SOElff5k": ("train", "APP Mesa Open 2022", 3574),
    "FCbIxClnJtA": ("train", "MLP Salt Lake City", 3995),
    "6DWCEt_NNnY": ("train", "MLP Daytona Beach 2023", 5757),
    "90HeKi4RYxI": ("train", "MLP Miami 2024", 5008),
    "UFFd_YsaBj0": ("train", "English Open 2025", 2734),
    "qVVsUXoP-2s": ("train", "IPBL Final 2025", 3180),
    "FH2E6Tryjvk": ("train", "US Open amateur 2025", 3150),
    "IxetMi4hlzw": ("val", "APP New York City Open 2023", 3410),
    "SQg2mHBPHC0": ("val", "PPA Indoor Nationals", 3985),
    "PrLnPl9VL3Q": ("val", "WPBL Season 1", 1152),
    "kUK1mrmZYL4": ("test", "PPA Orange County Cup", 5474),
    "Se7M6ZKaC4Y": ("test", "PPA Asia Hanoi Cup 2026", 3513),
    "V3yCPRf4gPk": ("test", "APP Newport Beach Open 2025", 3929),
    "USbYlikQNGw": ("test", "MLP Finals New York City", 3124),
    "u0tRqGfjDnw": ("test", "MLP Mesa 2023", 7189),
    "vZG4TxTIRY4": ("test", "European Championships 2025", 4073),
    "zElSpB7rW3Q": ("test", "PPA Malibu Showcase 2026", 1477),
    "WZUcBBpAGS4": ("test", "US Open 2026", 4334),
}

LOCAL: dict[str, tuple[str, str]] = {
    "15GFTWAYeNE": ("train", "PPA Daytona Beach Open 2026"),
    "GL4PSzEgwSs": ("train", "PPA Asia Hong Kong Slam 2026"),
    "92jI7zdPmok": ("train", "APP Arizona Open 2026"),
    "V5tjs9qX6eM": ("train", "MLP Orlando 2026"),
    "dveb3qqsnHM": ("train", "PPA Worlds 2026"),
    "IpUxCoBHg_g": ("val", "PPA Brisbane Australia 2026"),
    "hoP9QeQCp18": ("test", "PPA Greater Zion Cup 2026"),
}

SECTIONS = 16
SECTION_SECONDS = 2


def section_starts(video_id: str, duration: int) -> list[int]:
    """One second per equal slice of the middle 90% of the broadcast, seeded by its id."""
    rng = random.Random(video_id)
    low, width = 0.05 * duration, 0.9 * duration / SECTIONS
    return [int(low + (i + rng.random()) * width) for i in range(SECTIONS)]
