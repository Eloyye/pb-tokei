"""How `pb-tokei annotate` runs its derived work on TokeiFlow (ADR 0036)."""

from __future__ import annotations

import hashlib
import threading
from collections import OrderedDict
from collections.abc import Callable, Mapping, Sequence
from functools import partial
from typing import cast

import tokeiflow as tf

WORKSPACE = "pb-tokei"
KEPT_RESULTS = 4
"""How many of a node's results a `KeyedGraph` holds, so that undoing an edit finds the last one."""


class _Nothing(Exception):
    """A computation had no result, so there is nothing to keep."""


class CancelSignal(threading.Event):
    """A cancel event that TokeiFlow can also set, for functions that poll a `threading.Event`.

    TokeiFlow tells only the thread an attempt runs on that it was cancelled, so that thread must
    poll. From then on every thread sees the event as set.
    """

    def is_set(self) -> bool:
        if not super().is_set() and tf.is_cancelled():
            self.set()
        return super().is_set()

    def wait(self, timeout: float | None = None) -> bool:
        return self.is_set() or super().wait(timeout) or self.is_set()


def key_of(*parts: object) -> str:
    """A key for `parts`, whose `repr` must say everything about them."""
    return hashlib.sha256(repr(parts).encode()).hexdigest()


def running_progress(snapshot: tf.TargetSnapshot) -> float:
    """How much of a running attempt is done, from 0 to 1. 0 when none is running."""
    status = snapshot.work_status
    running = status.get("Running") if isinstance(status, dict) else None
    return (running and running["progress"]) or 0.0


class Attempt:
    """One run of `work` on a TokeiFlow thread. `work` tells how far it is with
    `tf.report_progress`."""

    def __init__(self, name: str, key: str, work: Callable[[], None]) -> None:
        def run(item: str) -> str:
            try:
                work()
            finally:
                self._ended.set()
            return item

        self._ended = threading.Event()
        self._name = name
        builder = tf.GraphBuilder(workspace=WORKSPACE)
        builder.add_input("item", str, key)
        builder.register(name, run, version=(1, 0, 0), inputs={"item": str}, output=str)
        builder.add_node(name, name, {"item": "item"})
        self._flow = builder.build_coordinator(max_concurrency=1)
        self._request = self._flow.request_async(name)

    @property
    def progress(self) -> float:
        """How much is done, from 0 to 1."""
        return running_progress(self._flow.status(self._name))

    @property
    def ended(self) -> bool:
        return self._ended.is_set()

    def join(self) -> None:
        """Waits for `work` to return, then frees its thread."""
        # Shutting down first could drop work that has yet to start.
        self._ended.wait()
        self._flow.shutdown()


def _result_key(keys: Mapping[str, str]) -> str:
    return key_of(sorted(keys.items()))


class KeyedGraph:
    """A small TokeiFlow graph whose results are Python objects.

    TokeiFlow sees only keys. Each input is the key of something the caller has, and each result
    is the key of an object held here. TokeiFlow decides whether a result is still current, an
    earlier one fits, or the caller's function must run.

    One `evaluate` runs at a time, on the calling thread, so a request for something already being
    computed waits for it. Work that must not wait for other work belongs in another graph.
    """

    def __init__(self, nodes: Mapping[str, Sequence[str]]) -> None:
        """`nodes` maps each node to the inputs its result depends on."""
        builder = tf.GraphBuilder(workspace=WORKSPACE)
        for name in sorted({port for ports in nodes.values() for port in ports}):
            builder.add_input(name, str)
        for node, ports in nodes.items():
            builder.register(
                node,
                partial(self._run, node),
                version=(1, 0, 0),
                inputs=dict.fromkeys(ports, str),
                output=str,
            )
            builder.add_node(node, node, {port: port for port in ports})
        self._engine = builder.build()
        self._lock = threading.Lock()
        self._keys: dict[str, str] = {}
        self._compute: Callable[[], object] | None = None
        self._results: dict[str, OrderedDict[str, object]] = {node: OrderedDict() for node in nodes}

    def evaluate[T](
        self, node: str, keys: Mapping[str, str], compute: Callable[[], T | None]
    ) -> T | None:
        """`node`'s result for the inputs `keys`, from `compute` when none is held.

        Nothing is kept when `compute` returns None or raises, and its exception is raised as it is.
        """
        with self._lock:
            for name, key in keys.items():
                if self._keys.get(name) != key:
                    self._engine.set_input(name, key)
                    self._keys[name] = key
            self._compute = compute
            results = self._results[node]
            try:
                key = self._engine.evaluate(node).value
                if key not in results:
                    key = self._engine.evaluate(node, force="target").value
                results.move_to_end(key)
                return cast("T", results[key])
            except tf.CallbackError as failure:
                error = failure.__cause__ or failure
            finally:
                self._compute = None
        if isinstance(error, _Nothing):
            return None
        raise error

    def held(self, node: str, keys: Mapping[str, str]) -> object | None:
        """`node`'s result for the inputs `keys` if it is held, without computing it.

        Not from inside a `compute`, which runs while the graph is locked.
        """
        with self._lock:
            return self._results[node].get(_result_key(keys))

    def _run(self, node: str, **keys: str) -> str:
        assert self._compute is not None
        result = self._compute()
        if result is None:
            raise _Nothing
        key = _result_key(keys)
        results = self._results[node]
        results[key] = result
        while len(results) > KEPT_RESULTS:
            results.popitem(last=False)
        return key
