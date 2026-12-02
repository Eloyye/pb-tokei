// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { reportSaveStatus, tabSaveStatus, waitUntilSaved } from "./unsavedChanges";

const owners: object[] = [];
function editor() {
  const owner = {};
  owners.push(owner);
  return owner;
}

function isUnloadBlocked(): boolean {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

afterEach(() => {
  for (const owner of owners.splice(0)) reportSaveStatus(owner, null);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("waitUntilSaved", () => {
  it("resolves at once when nothing is waiting to save", async () => {
    reportSaveStatus(editor(), { state: "saved" });

    await expect(waitUntilSaved()).resolves.toBeUndefined();
  });

  it("waits while a save is in flight, then resolves once every editor has saved", async () => {
    const a = editor();
    const b = editor();
    reportSaveStatus(a, { state: "saving" });
    reportSaveStatus(b, { state: "saving" });
    let done = false;
    const waiting = waitUntilSaved().then(() => {
      done = true;
    });

    reportSaveStatus(a, { state: "saved" });
    await Promise.resolve();
    expect(done).toBe(false);

    reportSaveStatus(b, null);
    await waiting;
    expect(done).toBe(true);
    expect(tabSaveStatus().state).toBe("saved");
  });

  it("refuses when a save is failing, rather than leave it behind", async () => {
    const a = editor();
    reportSaveStatus(a, { state: "saving" });
    const waiting = waitUntilSaved();

    reportSaveStatus(a, { state: "retrying", error: "503 Service Unavailable" });

    await expect(waiting).rejects.toThrow("503 Service Unavailable");
  });

  it("refuses a change the server refused", async () => {
    reportSaveStatus(editor(), { state: "refused", error: "segments overlap" });

    await expect(waitUntilSaved()).rejects.toThrow("segments overlap");
  });

  it("gives up after the timeout if saves are still going", async () => {
    vi.useFakeTimers();
    reportSaveStatus(editor(), { state: "saving" });
    const waiting = waitUntilSaved(1000);

    vi.advanceTimersByTime(1000);

    await expect(waiting).rejects.toThrow("still saving");
  });
});

describe("beforeunload guard", () => {
  it("does not guard when idle or when editors report saved", () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    expect(isUnloadBlocked()).toBe(false);

    reportSaveStatus(editor(), { state: "saved" });

    expect(isUnloadBlocked()).toBe(false);
    expect(addSpy).not.toHaveBeenCalledWith("beforeunload", expect.any(Function));
  });

  it.each([
    { state: "saving" as const },
    { state: "retrying" as const, error: "503 Service Unavailable" },
    { state: "refused" as const, error: "segments overlap" },
  ])("blocks unload while in $state state", (status) => {
    reportSaveStatus(editor(), status);

    expect(isUnloadBlocked()).toBe(true);
  });

  it("releases immediately when returning to saved or closing the editor", () => {
    const a = editor();
    reportSaveStatus(a, { state: "saving" });
    expect(isUnloadBlocked()).toBe(true);

    reportSaveStatus(a, { state: "saved" });
    expect(isUnloadBlocked()).toBe(false);

    reportSaveStatus(a, { state: "retrying", error: "503 Service Unavailable" });
    expect(isUnloadBlocked()).toBe(true);

    reportSaveStatus(a, null);
    expect(isUnloadBlocked()).toBe(false);
  });

  it("stays blocked across multiple editors until the last one saves or closes", () => {
    const a = editor();
    const b = editor();
    const c = editor();
    reportSaveStatus(a, { state: "saving" });
    reportSaveStatus(b, { state: "retrying", error: "503 Service Unavailable" });
    reportSaveStatus(c, { state: "refused", error: "segments overlap" });
    expect(isUnloadBlocked()).toBe(true);

    reportSaveStatus(a, { state: "saved" });
    expect(isUnloadBlocked()).toBe(true);

    reportSaveStatus(c, null);
    expect(isUnloadBlocked()).toBe(true);

    reportSaveStatus(b, { state: "saved" });
    expect(isUnloadBlocked()).toBe(false);
  });

  it("attaches once across repeated non-saved transitions and detaches once when idle", () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const a = editor();
    const b = editor();

    reportSaveStatus(a, { state: "saving" });
    reportSaveStatus(a, { state: "retrying", error: "503 Service Unavailable" });
    reportSaveStatus(b, { state: "saving" });
    reportSaveStatus(a, { state: "refused", error: "segments overlap" });
    reportSaveStatus(b, { state: "saved" });

    const beforeUnloadAdds = addSpy.mock.calls.filter(([type]) => type === "beforeunload");
    expect(beforeUnloadAdds).toHaveLength(1);
    expect(removeSpy).not.toHaveBeenCalledWith("beforeunload", expect.any(Function));
    expect(isUnloadBlocked()).toBe(true);

    reportSaveStatus(a, { state: "saved" });
    reportSaveStatus(a, { state: "saved" });
    reportSaveStatus(a, null);

    const beforeUnloadRemoves = removeSpy.mock.calls.filter(([type]) => type === "beforeunload");
    expect(beforeUnloadRemoves).toHaveLength(1);
    expect(beforeUnloadRemoves[0]![1]).toBe(beforeUnloadAdds[0]![1]);
    expect(isUnloadBlocked()).toBe(false);
  });
});
