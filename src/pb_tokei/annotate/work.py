"""The background queues of `pb-tokei annotate`, whose items run on TokeiFlow (ADR 0036)."""

from __future__ import annotations

import threading
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from pathlib import Path
from uuid import UUID, uuid4

from pb_tokei.annotate.flow import Attempt
from pb_tokei.annotate.jobs import ReorderTrackingIn, TrackingItemState
from pb_tokei.rally_log import MatchId, PlaySegment

type Publish = Callable[[], None]
"""Saves what an item produced."""


class WorkCancelledError(RuntimeError):
    """An item was cancelled before its work ended."""


def describe(exc: BaseException) -> str:
    return str(exc) or type(exc).__name__


@dataclass(eq=False)
class WorkItem:
    """Background work on one Play Segment."""

    match_id: MatchId
    video_path: Path
    segment: PlaySegment
    id: UUID = field(default_factory=uuid4, kw_only=True)
    status: TrackingItemState = field(default=TrackingItemState.QUEUED, kw_only=True)
    error: str | None = field(default=None, kw_only=True)
    attempt: Attempt | None = field(default=None, kw_only=True)
    """The TokeiFlow attempt it is running on."""
    cancel: threading.Event = field(default_factory=threading.Event, kw_only=True)
    done: threading.Event = field(default_factory=threading.Event, kw_only=True)

    @property
    def active(self) -> bool:
        return self.status in (TrackingItemState.QUEUED, TrackingItemState.RUNNING)

    @property
    def cancelling(self) -> bool:
        return self.status is TrackingItemState.RUNNING and self.cancel.is_set()

    @property
    def progress(self) -> float:
        """Percent done, while it runs."""
        return 0.0 if self.attempt is None else 100.0 * self.attempt.progress

    def raise_if_cancelled(self) -> None:
        if self.cancel.is_set():
            raise WorkCancelledError(f"{self.segment} was cancelled")

    def interrupt(self) -> None:
        """Asks the running item to stop."""
        self.cancel.set()


def find_item[I: WorkItem](items: Iterable[I], item_id: UUID) -> I:
    for item in items:
        if item.id == item_id:
            return item
    raise KeyError(item_id)


class WorkQueue[I: WorkItem]:
    """An ordered queue that runs up to `capacity` items at once.

    The queue decides what runs next, in an order the operator can change, and TokeiFlow runs each
    item. `run` does an item's work and returns how to publish it. `finish` then settles the item
    with the lock held, so checking for a cancellation and publishing are one step.

    Hold `lock`, which the queue shares with its owner, for every call but `join`.
    """

    def __init__(
        self,
        lock: threading.Lock,
        what: str,
        run: Callable[[I], Publish],
        *,
        finish: Callable[[I, Publish, Exception | None], None] | None = None,
        started: Callable[[I], None] | None = None,
        capacity: int = 1,
    ) -> None:
        """`what` names the queue in errors. `started` is told about an item as it leaves the
        waiting list."""
        self._lock = lock
        self._what = what
        self._run = run
        self._finish = finish or finish_item
        self._started = started
        self._capacity = capacity
        self._attempts: list[Attempt] = []
        self._paused = False
        self._closed = False
        self._waiting: list[I] = []
        self._running: list[I] = []

    @property
    def waiting(self) -> list[I]:
        """The waiting items in order."""
        return list(self._waiting)

    @property
    def running(self) -> list[I]:
        return list(self._running)

    @property
    def items(self) -> list[I]:
        """The running items, then the waiting ones in order."""
        return [*self._running, *self._waiting]

    @property
    def closed(self) -> bool:
        return self._closed

    def set_paused(self, paused: bool) -> None:
        """While paused, running items finish and no other starts."""
        self._paused = paused
        self.start()

    def enqueue(self, item: I) -> None:
        """Adds `item` after the waiting items. It runs once `start` is called and has room."""
        self._waiting.append(item)

    def move_to_front(self, item: I) -> None:
        """Makes a waiting item the next to run."""
        self._waiting.remove(item)
        self._waiting.insert(0, item)

    def start(self) -> None:
        """Runs waiting items while there is room."""
        while (
            self._waiting
            and len(self._running) < self._capacity
            and not self._paused
            and not self._closed
        ):
            item = self._waiting.pop(0)
            if self._started is not None:
                self._started(item)
            self.start_now(item)

    def start_now(self, item: I) -> None:
        """Runs `item`, even when paused or past `capacity`."""
        for ended in [attempt for attempt in self._attempts if attempt.ended]:
            ended.join()
            self._attempts.remove(ended)
        item.status = TrackingItemState.RUNNING
        self._running.append(item)
        item.attempt = Attempt(self._what, str(item.id), lambda: self._work(item))
        self._attempts.append(item.attempt)

    def cancel(self, item: I) -> None:
        """Drops a waiting item, or asks a running one to stop."""
        if item.status is TrackingItemState.QUEUED:
            self._waiting.remove(item)
            item.status = TrackingItemState.CANCELLED
            item.done.set()
        elif item.status is TrackingItemState.RUNNING:
            item.interrupt()

    def reorder(self, item: I, opts: ReorderTrackingIn) -> None:
        """Moves a waiting item among the queue's waiting items."""
        if item.status is not TrackingItemState.QUEUED:
            raise ValueError(f"Only waiting {self._what} items can be moved")
        if opts.relative_to == item.id:
            return
        target = None
        if opts.relative_to is not None:
            target = next((other for other in self._waiting if other.id == opts.relative_to), None)
            if target is None:
                raise ValueError(f"The target {self._what} item is no longer waiting")
        self._waiting.remove(item)
        index = 0 if target is None else self._waiting.index(target) + (opts.placement == "after")
        self._waiting.insert(index, item)

    def close(self) -> None:
        """Drops the waiting items and starts no more. The owner stops the running ones."""
        self._closed = True
        for item in self.waiting:
            self.cancel(item)

    def join(self) -> None:
        """Waits for the running items of a closed queue to finish."""
        with self._lock:
            assert self._closed
            attempts = list(self._attempts)
        for attempt in attempts:
            attempt.join()

    def _work(self, item: I) -> None:
        publish: Publish = _publish_nothing
        failure: Exception | None = None
        try:
            publish = self._run(item)
        except Exception as exc:
            failure = exc
        with self._lock:
            try:
                self._finish(item, publish, failure)
            except Exception as exc:
                item.status = TrackingItemState.ERROR
                item.error = describe(exc)
            finally:
                # Always make room and wake waiters, or the queue would stall.
                item.attempt = None
                self._running.remove(item)
                self.start()
                item.done.set()


def _publish_nothing() -> None:
    pass


def finish_item(item: WorkItem, publish: Publish, failure: Exception | None) -> None:
    """Publishes a finished item, unless it was cancelled or failed."""
    if item.cancel.is_set():
        item.status = TrackingItemState.CANCELLED
        return
    if failure is not None:
        raise failure
    publish()
    item.status = TrackingItemState.DONE
