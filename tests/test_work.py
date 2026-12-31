"""The background queues' order, room, cancellation and shutdown."""

from __future__ import annotations

import threading
import time
from pathlib import Path

import pytest
import tokeiflow as tf

from pb_tokei.annotate.jobs import ReorderTrackingIn, TrackingItemState
from pb_tokei.annotate.work import Publish, WorkItem, WorkQueue
from pb_tokei.rally_log import CameraView, MatchId, PlaySegment, new_id

QUEUED, RUNNING = TrackingItemState.QUEUED, TrackingItemState.RUNNING
DONE, ERROR = TrackingItemState.DONE, TrackingItemState.ERROR
CANCELLED = TrackingItemState.CANCELLED


class _Work:
    """A queue whose items run until `release` is set or they are cancelled."""

    def __init__(self, capacity: int = 1) -> None:
        self.lock = threading.Lock()
        self.release = threading.Event()
        self.started: list[WorkItem] = []
        self.published: list[WorkItem] = []
        self.failures: dict[int, Exception] = {}
        self.publish_error: Exception | None = None
        self.queue = WorkQueue[WorkItem](self.lock, "test", self._run, capacity=capacity)

    def _run(self, item: WorkItem) -> Publish:
        self.started.append(item)
        if (failure := self.failures.get(item.segment.start_frame)) is not None:
            raise failure
        tf.report_progress(0.25)
        while not self.release.is_set():
            item.raise_if_cancelled()
            time.sleep(0.002)
        return lambda: self._publish(item)

    def _publish(self, item: WorkItem) -> None:
        if self.publish_error is not None:
            raise self.publish_error
        self.published.append(item)

    def add(self, count: int) -> list[WorkItem]:
        items = [
            WorkItem(
                MatchId(new_id()),
                Path("match.mp4"),
                PlaySegment(10 * n, 10 * n + 5, CameraView.MAIN),
            )
            for n in range(count)
        ]
        with self.lock:
            for item in items:
                self.queue.enqueue(item)
            self.queue.start()
        return items

    def close(self) -> None:
        with self.lock:
            self.queue.close()
            for item in self.queue.running:
                self.queue.cancel(item)
        self.queue.join()


def _wait_for(items: list[WorkItem]) -> list[TrackingItemState]:
    assert all(item.done.wait(timeout=5) for item in items)
    return [item.status for item in items]


@pytest.mark.parametrize("capacity", [1, 3])
def test_items_run_in_order_with_at_most_capacity_at_once(capacity: int) -> None:
    work = _Work(capacity)
    items = work.add(5)
    assert [item.status for item in items] == [RUNNING] * capacity + [QUEUED] * (5 - capacity)
    work.release.set()
    assert _wait_for(items) == [DONE] * 5
    assert sorted(work.published, key=items.index) == items
    if capacity == 1:
        assert work.started == items
    assert work.queue.items == []
    work.close()


def test_a_running_item_reports_its_progress() -> None:
    work = _Work()
    (item,) = work.add(1)
    deadline = time.monotonic() + 5
    while item.progress != 25.0 and time.monotonic() < deadline:
        time.sleep(0.002)
    assert item.progress == 25.0
    work.release.set()
    _wait_for([item])
    work.close()


def test_a_failed_or_cancelled_item_publishes_nothing_and_the_queue_carries_on() -> None:
    work = _Work()
    work.failures[0] = RuntimeError("no video")
    failed, cancelled, waiting, last = items = work.add(4)
    assert failed.done.wait(timeout=5)
    assert (failed.status, failed.error) == (ERROR, "no video")
    with work.lock:
        assert work.queue.running == [cancelled]
        work.queue.cancel(waiting)
        work.queue.cancel(cancelled)
        assert cancelled.cancelling
    assert waiting.done.is_set()
    assert cancelled.done.wait(timeout=5)
    work.release.set()
    assert _wait_for(items) == [ERROR, CANCELLED, CANCELLED, DONE]
    assert work.published == [last]
    work.close()


def test_a_waiting_item_moves_and_a_running_one_does_not() -> None:
    work = _Work()
    running, first, second = items = work.add(3)
    with work.lock:
        work.queue.reorder(second, ReorderTrackingIn(relative_to=None))
        assert work.queue.waiting == [second, first]
        work.queue.reorder(second, ReorderTrackingIn(relative_to=first.id, placement="after"))
        assert work.queue.waiting == [first, second]
        with pytest.raises(ValueError, match="Only waiting test items"):
            work.queue.reorder(running, ReorderTrackingIn(relative_to=None))
        with pytest.raises(ValueError, match="no longer waiting"):
            work.queue.reorder(first, ReorderTrackingIn(relative_to=running.id))
    work.release.set()
    _wait_for(items)
    work.close()


def test_a_paused_queue_finishes_its_running_item_and_starts_no_other() -> None:
    work = _Work()
    running, waiting = work.add(2)
    with work.lock:
        work.queue.set_paused(True)
    work.release.set()
    assert _wait_for([running]) == [DONE]
    assert waiting.status is QUEUED
    with work.lock:
        work.queue.set_paused(False)
    assert _wait_for([waiting]) == [DONE]
    work.close()


def test_closing_right_after_starting_still_settles_every_item() -> None:
    for _ in range(50):
        work = _Work(capacity=2)
        items = work.add(3)
        work.close()
        assert _wait_for(items) == [CANCELLED] * 3
        assert work.queue.items == []
    assert work.published == []


def test_an_item_that_cannot_be_published_fails_and_makes_room() -> None:
    work = _Work()
    work.publish_error = OSError("disk full")
    items = work.add(2)
    work.release.set()
    assert _wait_for(items) == [ERROR] * 2
    assert {item.error for item in items} == {"disk full"}
    work.close()
