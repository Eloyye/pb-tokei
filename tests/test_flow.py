"""Running derived work on TokeiFlow (ADR 0036)."""

from __future__ import annotations

import threading
from collections.abc import Callable

import pytest
import tokeiflow as tf

from pb_tokei.annotate.flow import KEPT_RESULTS, CancelSignal, KeyedGraph, key_of


class _Counted:
    """Computes a new object each time, counting the calls."""

    def __init__(self) -> None:
        self.calls = 0

    def __call__(self) -> object:
        self.calls += 1
        return object()


def test_a_keyed_graph_computes_only_when_an_input_of_the_node_changes() -> None:
    graph = KeyedGraph({"path": ("ball",), "events": ("ball", "players")})
    path, events = _Counted(), _Counted()

    first_path = graph.evaluate("path", {"ball": "a"}, path)
    first_events = graph.evaluate("events", {"ball": "a", "players": "p"}, events)
    assert graph.evaluate("events", {"ball": "a", "players": "p"}, events) is first_events

    edited = graph.evaluate("events", {"ball": "a", "players": "q"}, events)
    assert edited is not first_events
    assert graph.evaluate("path", {"ball": "a"}, path) is first_path
    assert (path.calls, events.calls) == (1, 2)

    # Undoing the edit finds the first result again.
    assert graph.evaluate("events", {"ball": "a", "players": "p"}, events) is first_events
    assert events.calls == 2


def test_a_keyed_graph_computes_again_what_it_no_longer_holds() -> None:
    graph = KeyedGraph({"path": ("ball",)})
    path = _Counted()
    for ball in range(KEPT_RESULTS + 1):
        graph.evaluate("path", {"ball": str(ball)}, path)
    newest = graph.evaluate("path", {"ball": str(KEPT_RESULTS)}, path)
    assert path.calls == KEPT_RESULTS + 1

    assert graph.evaluate("path", {"ball": "0"}, path) is not newest
    assert path.calls == KEPT_RESULTS + 2


def test_a_keyed_graph_keeps_nothing_from_a_missing_result_or_a_failure() -> None:
    graph = KeyedGraph({"path": ("ball",)})

    def fails() -> object:
        raise OSError("disk full")

    assert graph.evaluate("path", {"ball": "a"}, lambda: None) is None
    with pytest.raises(OSError, match="disk full"):
        graph.evaluate("path", {"ball": "a"}, fails)
    assert graph.evaluate("path", {"ball": "a"}, lambda: "found") == "found"


def test_requests_for_the_same_result_share_one_computation() -> None:
    graph = KeyedGraph({"path": ("ball",)})
    started, release = threading.Event(), threading.Event()
    calls: list[int] = []
    found: list[object] = []

    def slow() -> object:
        calls.append(1)
        started.set()
        assert release.wait(timeout=10)
        return object()

    def request() -> None:
        found.append(graph.evaluate("path", {"ball": "a"}, slow))

    threads = [threading.Thread(target=request) for _ in range(3)]
    for thread in threads:
        thread.start()
    assert started.wait(timeout=5)
    release.set()
    for thread in threads:
        thread.join(timeout=5)
    assert len(calls) == 1
    assert len(found) == 3 and len(set(map(id, found))) == 1


def test_keys_differ_with_their_parts() -> None:
    parts: list[Callable[[], str]] = [
        lambda: key_of(),
        lambda: key_of(None),
        lambda: key_of("a", "b"),
        lambda: key_of("ab"),
        lambda: key_of(1.0),
        lambda: key_of(1),
    ]
    assert len({part() for part in parts}) == len(parts)
    assert key_of("a", 1) == key_of("a", 1)


def test_a_cancel_signal_is_set_for_every_thread_once_its_attempt_is_replaced() -> None:
    signals: dict[str, CancelSignal] = {}
    started, stopped = threading.Event(), threading.Event()

    def run(work: str) -> str:
        signals[work] = cancel = CancelSignal()
        started.set()
        while work == "old" and not cancel.wait(timeout=0.005):
            pass
        stopped.set()
        return work

    builder = tf.GraphBuilder()
    builder.add_input("work", str, "old")
    builder.register("run", run, version=(1, 0, 0), inputs={"work": str}, output=str)
    builder.add_node("run", "run", {"work": "work"})
    with builder.build_coordinator(max_concurrency=2) as flow:
        replaced = flow.request_async("run")
        assert started.wait(timeout=5)
        assert not signals["old"].is_set()
        flow.set_input("work", "new")
        assert flow.request("run").value == "new"
        with pytest.raises(tf.RequestCancelledError):
            replaced.result(timeout=5)
        assert stopped.wait(timeout=5)
    assert signals["old"].is_set()
    assert not signals["new"].is_set()


def test_a_held_result_is_found_without_computing_it() -> None:
    graph = KeyedGraph({"path": ("ball",)})
    assert graph.held("path", {"ball": "a"}) is None
    first, second = object(), object()
    graph.evaluate("path", {"ball": "a"}, lambda: first)
    graph.evaluate("path", {"ball": "b"}, lambda: second)
    assert graph.held("path", {"ball": "a"}) is first
    assert graph.held("path", {"ball": "b"}) is second
