import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PendingWriteTracker } from "./pendingWrites.js";

describe("PendingWriteTracker", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("ignores GET, HEAD, and OPTIONS requests and resolves after the settle window", async () => {
    const tracker = new PendingWriteTracker();
    tracker.onRequestStart(1, "GET");
    tracker.onRequestStart(2, "head");
    tracker.onRequestStart(3, "Options");
    expect(tracker.pendingCount).toBe(0);

    let drained = false;
    const promise = tracker.waitForDrain({ timeoutMs: 2_000, settleMs: 50 }).then(() => {
      drained = true;
    });

    await vi.advanceTimersByTimeAsync(49);
    expect(drained).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await promise;
    expect(drained).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits until an already in-flight write completes and cleans up timers", async () => {
    const tracker = new PendingWriteTracker();
    tracker.onRequestStart(10, "PUT");
    tracker.onRequestStart(11, "POST");
    expect(tracker.pendingCount).toBe(2);

    let drained = false;
    const promise = tracker.waitForDrain({ timeoutMs: 2_000, settleMs: 50 }).then(() => {
      drained = true;
    });

    await vi.advanceTimersByTimeAsync(100);
    expect(drained).toBe(false);

    tracker.onRequestEnd(10);
    await Promise.resolve();
    expect(drained).toBe(false);

    tracker.onRequestEnd(11);
    await promise;
    expect(drained).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("catches a pagehide keepalive write that enters during the settle window", async () => {
    const tracker = new PendingWriteTracker();

    let drained = false;
    const promise = tracker.waitForDrain({ timeoutMs: 2_000, settleMs: 50 }).then(() => {
      drained = true;
    });

    await vi.advanceTimersByTimeAsync(15);
    tracker.onRequestStart(20, "PUT");

    await vi.advanceTimersByTimeAsync(100);
    expect(drained).toBe(false);

    tracker.onRequestEnd(20);
    await promise;
    expect(drained).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("resolves immediately when a write caught during the settle window finishes early", async () => {
    const tracker = new PendingWriteTracker();

    let drained = false;
    const promise = tracker.waitForDrain({ timeoutMs: 2_000, settleMs: 50 }).then(() => {
      drained = true;
    });

    await vi.advanceTimersByTimeAsync(10);
    tracker.onRequestStart(30, "PATCH");
    await vi.advanceTimersByTimeAsync(10);
    tracker.onRequestEnd(30);

    await promise;
    expect(drained).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("caps wait time at timeoutMs when a write stalls", async () => {
    const tracker = new PendingWriteTracker();
    tracker.onRequestStart(40, "PUT");

    let drained = false;
    const promise = tracker.waitForDrain({ timeoutMs: 2_000, settleMs: 50 }).then(() => {
      drained = true;
    });

    await vi.advanceTimersByTimeAsync(1_999);
    expect(drained).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await promise;
    expect(drained).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
