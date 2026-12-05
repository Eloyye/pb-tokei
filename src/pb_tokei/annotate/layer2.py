"""Background Layer 2 court solves for `pb-tokei annotate`, one per Match (ADR 0012)."""

from __future__ import annotations

import multiprocessing
import threading
from collections.abc import Callable
from dataclasses import dataclass, field
from enum import StrEnum
from multiprocessing.connection import Connection
from multiprocessing.sharedctypes import Synchronized

from pydantic import BaseModel

from pb_tokei.player_tracking import Layer2Inputs, MatchPlayerTracking, PlayerTrackingCache
from pb_tokei.player_vision import PlayerTrackingCancelledError, raise_if_cancelled
from pb_tokei.rally_log import MatchId

CHILD_POLL_SECONDS = 0.1


class Layer2SolveState(StrEnum):
    IDLE = "idle"
    SOLVING = "solving"
    ERROR = "error"


class Layer2SolveOut(BaseModel):
    """The Match's newest Layer 2 court solve. It is idle once its result is cached."""

    state: Layer2SolveState
    solved_segments: int
    total_segments: int
    error: str | None


@dataclass(eq=False)
class _Solve:
    key: str
    total_segments: int
    solved_segments: int = 0
    state: Layer2SolveState = Layer2SolveState.SOLVING
    error: str | None = None
    retry: bool = False
    cancel: threading.Event = field(default_factory=threading.Event)


@dataclass(eq=False)
class _MatchLayer2:
    """The newest solve a request asked for, and the last result published.

    `tracking` is `solve`'s result whenever `solve` is idle.
    """

    solve: _Solve
    tracking: MatchPlayerTracking | None


def _describe(exc: BaseException) -> str:
    return str(exc) or type(exc).__name__


def _current(solve: _Solve, key: str) -> bool:
    return solve.key == key and not solve.retry


def solve_and_encode(
    cache: PlayerTrackingCache,
    inputs: Layer2Inputs,
    *,
    on_progress: Callable[[int, int], None] | None = None,
    cancel: threading.Event | None = None,
) -> tuple[MatchPlayerTracking, bytes]:
    """Solves Layer 2 for `inputs`, and compresses the result for `write_layer2`."""
    tracking = cache.solve_layer2(inputs, on_progress=on_progress, cancel=cancel)
    return tracking, cache.encode_layer2(tracking)


def solve_in_child_process(
    cache: PlayerTrackingCache,
    inputs: Layer2Inputs,
    *,
    on_progress: Callable[[int, int], None],
    cancel: threading.Event,
) -> tuple[MatchPlayerTracking, bytes]:
    """`solve_and_encode` in a child process.

    The solve is pure Python, so on a server thread it would hold the GIL and slow every request
    for as long as it runs. Setting `cancel` kills the child and raises
    `PlayerTrackingCancelledError`.
    """
    context = multiprocessing.get_context("spawn")
    solved = context.Value("i", 0)
    receiver, sender = context.Pipe(duplex=False)
    child = context.Process(
        target=_solve_child, args=(cache, inputs, solved, sender), name="layer2-solve", daemon=True
    )
    outcome: tuple[MatchPlayerTracking, bytes] | str | None = None
    with receiver:
        with sender:
            child.start()
        try:
            while not receiver.poll(CHILD_POLL_SECONDS):
                raise_if_cancelled(cancel)
                on_progress(solved.value, len(inputs.segments))
            outcome = receiver.recv()
        except EOFError:
            pass
        finally:
            child.terminate()
            child.join()
    if outcome is None:
        raise RuntimeError(f"The Layer 2 solve process exited with code {child.exitcode}")
    if isinstance(outcome, str):
        raise RuntimeError(outcome)
    return outcome


def _solve_child(
    cache: PlayerTrackingCache,
    inputs: Layer2Inputs,
    solved: Synchronized[int],
    sender: Connection,
) -> None:
    def on_progress(done: int, _total: int) -> None:
        solved.value = done

    try:
        outcome: tuple[MatchPlayerTracking, bytes] | str = solve_and_encode(
            cache, inputs, on_progress=on_progress
        )
    except Exception as exc:
        outcome = _describe(exc)
    sender.send(outcome)


class Layer2Solver:
    """Solves Layer 2 in the background, one solve per Match, keyed by `layer2_cache_key`.

    A request with another key replaces the Match's solve. The replaced solve is cancelled and
    publishes nothing, so the cache and the served result only come from the newest solve.
    """

    def __init__(self, cache: PlayerTrackingCache) -> None:
        self._cache = cache
        self._lock = threading.Lock()
        self._matches: dict[MatchId, _MatchLayer2] = {}
        self._threads: set[threading.Thread] = set()
        self._closed = False

    def latest(
        self, match_id: MatchId, inputs: Layer2Inputs
    ) -> tuple[MatchPlayerTracking | None, Layer2SolveState]:
        """The Match's tracking and the state of the solve for `inputs`, without waiting.

        Idle means the tracking is solved from `inputs`. Otherwise it is the last published
        tracking, or None before the first, while the solve for `inputs` runs or after it failed.
        A failed solve is not retried for the same inputs until `retry` asks for it.
        """
        with self._lock:
            match = self._matches.get(match_id)
            if match is not None and _current(match.solve, inputs.key):
                return match.tracking, match.solve.state
        loaded = self._cache.get_layer2(inputs.key, inputs.roster, inputs.player_anchors)
        with self._lock:
            match = self._matches.get(match_id)
            if match is not None:
                if _current(match.solve, inputs.key):
                    return match.tracking, match.solve.state
                match.solve.cancel.set()
            total = len(inputs.segments)
            if loaded is not None:
                solve = _Solve(inputs.key, total, total, Layer2SolveState.IDLE)
                self._matches[match_id] = _MatchLayer2(solve, loaded)
                return loaded, Layer2SolveState.IDLE
            previous = None if match is None else match.tracking
            if self._closed:
                return previous, Layer2SolveState.SOLVING
            solve = _Solve(inputs.key, total)
            self._matches[match_id] = _MatchLayer2(solve, previous)
            thread = threading.Thread(
                target=self._run, args=(match_id, solve, inputs), name="layer2-solve", daemon=True
            )
            self._threads.add(thread)
            thread.start()
            return previous, Layer2SolveState.SOLVING

    def retry(self, match_id: MatchId) -> None:
        """Lets the next request start another solve when the Match's solve failed."""
        with self._lock:
            match = self._matches.get(match_id)
            if match is not None and match.solve.state is Layer2SolveState.ERROR:
                match.solve.retry = True

    def status(self, match_id: MatchId) -> Layer2SolveOut:
        with self._lock:
            match = self._matches.get(match_id)
            if match is None:
                return Layer2SolveOut(
                    state=Layer2SolveState.IDLE, solved_segments=0, total_segments=0, error=None
                )
            solve = match.solve
            return Layer2SolveOut(
                state=solve.state,
                solved_segments=solve.solved_segments,
                total_segments=solve.total_segments,
                error=solve.error,
            )

    def forget(self, match_id: MatchId) -> None:
        """Cancels the Match's solve and drops its result, when the Match is deleted."""
        with self._lock:
            match = self._matches.pop(match_id, None)
            if match is not None:
                match.solve.cancel.set()

    def close(self) -> None:
        """Cancels every solve, starts no more, and waits for their threads."""
        with self._lock:
            self._closed = True
            for match in self._matches.values():
                match.solve.cancel.set()
            threads = list(self._threads)
        for thread in threads:
            thread.join()

    def _run(self, match_id: MatchId, solve: _Solve, inputs: Layer2Inputs) -> None:
        def on_progress(solved: int, _total: int) -> None:
            with self._lock:
                solve.solved_segments = solved

        result: tuple[MatchPlayerTracking, bytes] | None = None
        error: str | None = None
        try:
            result = solve_in_child_process(
                self._cache, inputs, on_progress=on_progress, cancel=solve.cancel
            )
        except PlayerTrackingCancelledError:
            pass
        except Exception as exc:
            error = _describe(exc)

        # The currency check and the cache write are one step, so a replaced solve writes nothing.
        with self._lock:
            self._threads.discard(threading.current_thread())
            match = self._matches.get(match_id)
            if match is None or match.solve is not solve or solve.cancel.is_set():
                return
            if result is not None:
                tracking, payload = result
                try:
                    self._cache.write_layer2(solve.key, payload)
                except OSError as exc:
                    error = _describe(exc)
                else:
                    match.tracking = tracking
                    solve.solved_segments = solve.total_segments
                    solve.state = Layer2SolveState.IDLE
                    return
            solve.state = Layer2SolveState.ERROR
            solve.error = error
