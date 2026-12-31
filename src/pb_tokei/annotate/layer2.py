"""Background Layer 2 court solves for `pb-tokei annotate`, one per Match (ADR 0012)."""

from __future__ import annotations

import multiprocessing
import threading
from collections.abc import Callable
from enum import StrEnum
from multiprocessing.connection import Connection
from multiprocessing.sharedctypes import Synchronized

import tokeiflow as tf
from pydantic import BaseModel

from pb_tokei.annotate.flow import WORKSPACE, CancelSignal, running_progress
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


def _describe(exc: BaseException) -> str:
    return str(exc) or type(exc).__name__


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


class _MatchSolve:
    """One Match's court solve on TokeiFlow, and the last result published.

    TokeiFlow runs the solve for the newest inputs and cancels the one it replaces. A solve writes
    its result and publishes it in one step, and only while it is still the newest.
    """

    def __init__(self, cache: PlayerTrackingCache) -> None:
        self._cache = cache
        self._lock = threading.Lock()
        self._inputs: Layer2Inputs | None = None
        self._tracking: MatchPlayerTracking | None = None
        self._tracking_key: str | None = None
        self._ended = False
        self._request: tf.RequestHandle | None = None
        """TokeiFlow drops a solve that no request waits for."""

        builder = tf.GraphBuilder(workspace=WORKSPACE)
        builder.add_input("inputs", str)
        # The cache folder keeps the results, so TokeiFlow doesn't have to.
        builder.register(
            "layer2",
            self._solve,
            version=(1, 0, 0),
            inputs={"inputs": str},
            output=str,
            cache=False,
        )
        builder.add_node("layer2", "layer2", {"inputs": "inputs"})
        # A cancelled solve can take a moment to stop. The next one starts without waiting for it.
        self._flow = builder.build_coordinator(max_concurrency=2)

    def latest(self, inputs: Layer2Inputs) -> tuple[MatchPlayerTracking | None, Layer2SolveState]:
        with self._lock:
            if self._is_newest(inputs.key):
                return self._tracking, self._state()
        loaded = self._cache.get_layer2(inputs.key, inputs.roster, inputs.player_anchors)
        with self._lock:
            if self._is_newest(inputs.key):
                return self._tracking, self._state()
            if self._ended:
                return self._tracking, Layer2SolveState.SOLVING
            self._inputs = inputs
            self._request = None
            self._flow.set_input("inputs", inputs.key)
            if loaded is None:
                self._request = self._flow.force_recompute("layer2")
            else:
                self._tracking, self._tracking_key = loaded, inputs.key
            return self._tracking, self._state()

    def retry(self) -> None:
        with self._lock:
            if self._state() is Layer2SolveState.ERROR and not self._ended:
                self._request = self._flow.retry("layer2")

    def status(self) -> Layer2SolveOut:
        with self._lock:
            state = self._state()
            total = 0 if self._inputs is None else len(self._inputs.segments)
            solving = self._flow.status("layer2")
            return Layer2SolveOut(
                state=state,
                solved_segments=total
                if state is Layer2SolveState.IDLE
                else round(total * running_progress(solving)),
                total_segments=total,
                error=solving.failure["message"]
                if state is Layer2SolveState.ERROR and solving.failure is not None
                else None,
            )

    def end(self) -> threading.Thread:
        """Cancels the solve and lets it publish nothing. The thread ends once it has stopped."""
        with self._lock:
            self._ended = True
        thread = threading.Thread(target=self._flow.shutdown, name="layer2-solve", daemon=True)
        thread.start()
        return thread

    def _is_newest(self, key: str) -> bool:
        return self._inputs is not None and self._inputs.key == key

    def _state(self) -> Layer2SolveState:
        if self._inputs is None or self._tracking_key == self._inputs.key:
            return Layer2SolveState.IDLE
        failed = self._flow.status("layer2").failure is not None
        return Layer2SolveState.ERROR if failed else Layer2SolveState.SOLVING

    def _solve(self, inputs: str) -> str:
        with self._lock:
            wanted = self._inputs
        cancel = CancelSignal()
        try:
            if wanted is None or wanted.key != inputs:
                raise PlayerTrackingCancelledError
            tracking, payload = solve_in_child_process(
                self._cache,
                wanted,
                on_progress=lambda solved, total: tf.report_progress(solved / max(1, total)),
                cancel=cancel,
            )
            with self._lock:
                if self._ended or not self._is_newest(inputs) or cancel.is_set():
                    raise PlayerTrackingCancelledError
                self._cache.write_layer2(inputs, payload)
                self._tracking, self._tracking_key = tracking, inputs
        except Exception as exc:
            raise tf.TemporaryFailure("layer2_solve", _describe(exc)) from exc
        return inputs


class Layer2Solver:
    """Solves Layer 2 in the background, one solve per Match, keyed by `layer2_cache_key`.

    A request with another key replaces the Match's solve. The replaced solve is cancelled and
    publishes nothing, so the cache and the served result only come from the newest solve.
    """

    def __init__(self, cache: PlayerTrackingCache) -> None:
        self._cache = cache
        self._lock = threading.Lock()
        self._matches: dict[MatchId, _MatchSolve] = {}
        self._ending: list[threading.Thread] = []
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
            if match is None:
                if self._closed:
                    return None, Layer2SolveState.SOLVING
                match = self._matches[match_id] = _MatchSolve(self._cache)
        return match.latest(inputs)

    def retry(self, match_id: MatchId) -> None:
        """Starts another solve for the same inputs when the Match's solve failed."""
        with self._lock:
            match = self._matches.get(match_id)
        if match is not None:
            match.retry()

    def status(self, match_id: MatchId) -> Layer2SolveOut:
        with self._lock:
            match = self._matches.get(match_id)
        if match is None:
            return Layer2SolveOut(
                state=Layer2SolveState.IDLE, solved_segments=0, total_segments=0, error=None
            )
        return match.status()

    def forget(self, match_id: MatchId) -> None:
        """Cancels the Match's solve and drops its result, when the Match is deleted."""
        with self._lock:
            match = self._matches.pop(match_id, None)
            if match is not None:
                self._ending = [thread for thread in self._ending if thread.is_alive()]
                self._ending.append(match.end())

    def close(self) -> None:
        """Cancels every solve, starts no more, and waits for them to stop."""
        with self._lock:
            self._closed = True
            ending = [*self._ending, *(match.end() for match in self._matches.values())]
        for thread in ending:
            thread.join()
