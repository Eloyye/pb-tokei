// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type RallyLogInfo } from "../api/client";
import { registerOperatorTimeFlush, reportSaveStatus } from "../lib/unsavedChanges";
import { AppShell } from "./AppShell";
import type { PickRallyLog } from "./desktopBridge";
import { rallyLogFolder } from "./rallyLog";

type Client = typeof import("../api/client");

vi.mock("../api/client", async (importOriginal) => ({
  ...(await importOriginal<Client>()),
  getRallyLog: vi.fn<Client["getRallyLog"]>(),
  openRallyLog: vi.fn<Client["openRallyLog"]>(),
  forgetRecentRallyLog: vi.fn<Client["forgetRecentRallyLog"]>(),
  deleteRallyLog: vi.fn<Client["deleteRallyLog"]>(),
  getMatch: vi.fn<Client["getMatch"]>(),
  getTabRallyLog: vi.fn<Client["getTabRallyLog"]>(() => null),
  subscribeTabRallyLog: vi.fn<Client["subscribeTabRallyLog"]>(() => () => {}),
}));

import {
  deleteRallyLog,
  forgetRecentRallyLog,
  getRallyLog,
  getTabRallyLog,
  openRallyLog,
} from "../api/client";

const ONE = "/data/one.duckdb";
const TWO = "/data/two.duckdb";
const GONE = "/mnt/drive/gone.duckdb";
const OPEN_ONE: RallyLogInfo = {
  path: ONE,
  recent: [
    { path: ONE, exists: true },
    { path: TWO, exists: true },
    { path: GONE, exists: false },
  ],
};

const editor = {};

function renderShell(initialPath = "/") {
  const rootRoute = createRootRoute({ component: AppShell });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <div>Home content</div>,
  });
  const matchRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/elsewhere",
    component: () => <div>Elsewhere</div>,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute, matchRoute]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { router };
}

async function openPicker() {
  fireEvent.click(await screen.findByText("one.duckdb"));
  return screen.findByRole("dialog");
}

beforeEach(() => {
  vi.mocked(getTabRallyLog).mockReturnValue(null);
  vi.mocked(getRallyLog).mockResolvedValue(OPEN_ONE);
  vi.mocked(openRallyLog).mockImplementation(async (path) => ({
    path,
    recent: [{ path, exists: true }],
  }));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  reportSaveStatus(editor, null);
  vi.clearAllMocks();
});

describe("Rally Log picker", () => {
  it("lists recent Rally Logs, with the open one and missing ones not choosable", async () => {
    renderShell();
    const dialog = await openPicker();

    const open = within(dialog).getByTitle(ONE);
    const two = within(dialog).getByTitle(TWO);
    const gone = within(dialog).getByTitle(GONE);
    expect(open.hasAttribute("disabled")).toBe(true);
    expect(two.hasAttribute("disabled")).toBe(false);
    expect(gone.hasAttribute("disabled")).toBe(true);
    expect(gone.textContent).toContain("missing");
  });

  it("waits for queued saves before switching, then goes Home on the new Rally Log", async () => {
    reportSaveStatus(editor, { state: "saving" });
    const { router } = renderShell("/elsewhere");
    await openPicker();

    fireEvent.click(screen.getByTitle(TWO));
    expect(await screen.findByText("Saving changes…")).toBeTruthy();
    expect(openRallyLog).not.toHaveBeenCalled();

    act(() => reportSaveStatus(editor, { state: "saved" }));

    await waitFor(() => expect(openRallyLog).toHaveBeenCalledWith(TWO, false));
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("refuses to switch while a save is failing", async () => {
    reportSaveStatus(editor, { state: "retrying", error: "503 Service Unavailable" });
    renderShell();
    await openPicker();

    fireEvent.click(screen.getByTitle(TWO));

    expect((await screen.findByRole("alert")).textContent).toContain("503 Service Unavailable");
    expect(openRallyLog).not.toHaveBeenCalled();
  });

  it("gives the old Rally Log a chance to save time and ignores a flush failure", async () => {
    let fail!: (error: Error) => void;
    const pendingTime = new Promise<void>((_resolve, reject) => {
      fail = reject;
    });
    const flush = vi.fn<() => Promise<void>>(() => pendingTime);
    const unregister = registerOperatorTimeFlush(flush);
    try {
      renderShell();
      await openPicker();
      fireEvent.click(screen.getByTitle(TWO));
      await waitFor(() => expect(flush).toHaveBeenCalledOnce());
      expect(openRallyLog).not.toHaveBeenCalled();

      await act(async () => fail(new Error("Busy")));
      expect(openRallyLog).toHaveBeenCalledWith(TWO, false);
    } finally {
      unregister();
    }
  });

  it("opens the next Rally Log after the time flush deadline", async () => {
    const unregister = registerOperatorTimeFlush(() => new Promise<void>(() => {}));
    try {
      renderShell();
      await openPicker();
      vi.useFakeTimers();
      fireEvent.click(screen.getByTitle(TWO));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1999);
      });
      expect(openRallyLog).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(openRallyLog).toHaveBeenCalledWith(TWO, false);
    } finally {
      unregister();
    }
  });

  it("creates a new Rally Log at the typed path, starting from the open one's folder", async () => {
    renderShell();
    await openPicker();
    const field = screen.getByLabelText("Path") as HTMLInputElement;
    expect(field.value).toBe(rallyLogFolder(ONE));

    fireEvent.change(field, { target: { value: "/data/new" } });
    fireEvent.click(screen.getByText("New Rally Log"));

    await waitFor(() => expect(openRallyLog).toHaveBeenCalledWith("/data/new", true));
  });

  it("shows why the server refused, and stays open", async () => {
    vi.mocked(openRallyLog).mockRejectedValue(new ApiError(404, "Rally Log not found: /x.duckdb"));
    renderShell();
    await openPicker();

    fireEvent.change(screen.getByLabelText("Path"), { target: { value: "/x.duckdb" } });
    fireEvent.click(screen.getByText("Open"));

    expect((await screen.findByRole("alert")).textContent).toBe("Rally Log not found: /x.duckdb");
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("opens at once when no Rally Log is open", async () => {
    vi.mocked(getRallyLog).mockResolvedValue({ path: null, recent: [] });
    renderShell();

    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(screen.getByText("No Rally Log is open. Open one, or make a new one.")).toBeTruthy();
    expect(screen.getByText("No Rally Log")).toBeTruthy();
  });

  it("offers a reload once the app has switched away from this tab's Rally Log", async () => {
    vi.mocked(getTabRallyLog).mockReturnValue(TWO);
    renderShell();

    const stale = await screen.findByText("Rally Log switched elsewhere: reload");
    expect(stale.getAttribute("title")).toContain(TWO);
  });

  it("removes a missing entry from recent without closing the picker", async () => {
    vi.mocked(forgetRecentRallyLog).mockResolvedValue({
      path: ONE,
      recent: [
        { path: ONE, exists: true },
        { path: TWO, exists: true },
      ],
    });
    renderShell();
    const dialog = await openPicker();

    fireEvent.click(within(dialog).getByRole("button", { name: "Remove gone.duckdb from recent" }));

    await waitFor(() => expect(forgetRecentRallyLog).toHaveBeenCalledWith(GONE));
    await waitFor(() => expect(within(dialog).queryByTitle(GONE)).toBeNull());
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("removes an existing non-open entry from recent without closing the picker", async () => {
    vi.mocked(forgetRecentRallyLog).mockResolvedValue({
      path: ONE,
      recent: [
        { path: ONE, exists: true },
        { path: GONE, exists: false },
      ],
    });
    renderShell();
    const dialog = await openPicker();

    fireEvent.click(within(dialog).getByRole("button", { name: "Remove two.duckdb from recent" }));

    await waitFor(() => expect(forgetRecentRallyLog).toHaveBeenCalledWith(TWO));
    await waitFor(() => expect(within(dialog).queryByTitle(TWO)).toBeNull());
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("confirms before deleting a non-open Rally Log file and allows cancelling", async () => {
    vi.mocked(deleteRallyLog).mockResolvedValue({
      path: ONE,
      recent: [
        { path: ONE, exists: true },
        { path: GONE, exists: false },
      ],
    });
    renderShell();
    const dialog = await openPicker();

    fireEvent.click(within(dialog).getByRole("button", { name: "Delete two.duckdb" }));
    const confirm = within(dialog).getByRole("region", { name: "Confirm deletion" });
    expect(confirm.textContent).toContain("Delete two.duckdb from disk?");
    expect(confirm.textContent).toContain(TWO);
    expect(deleteRallyLog).not.toHaveBeenCalled();

    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(within(dialog).queryByRole("region", { name: "Confirm deletion" })).toBeNull();

    fireEvent.click(within(dialog).getByRole("button", { name: "Delete two.duckdb" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete file" }));

    await waitFor(() => expect(deleteRallyLog).toHaveBeenCalledWith(TWO));
    await waitFor(() => expect(within(dialog).queryByTitle(TWO)).toBeNull());
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("deletes the open Rally Log after confirmation, navigates Home, and keeps the picker open", async () => {
    const afterDelete: RallyLogInfo = {
      path: null,
      recent: [
        { path: TWO, exists: true },
        { path: GONE, exists: false },
      ],
    };
    vi.mocked(deleteRallyLog).mockImplementation(async () => {
      vi.mocked(getRallyLog).mockResolvedValue(afterDelete);
      return afterDelete;
    });
    const { router } = renderShell("/elsewhere");
    const dialog = await openPicker();

    fireEvent.click(within(dialog).getByRole("button", { name: "Delete one.duckdb" }));
    const confirm = within(dialog).getByRole("region", { name: "Confirm deletion" });
    expect(confirm.textContent).toContain("The open Rally Log will be closed.");

    fireEvent.click(within(confirm).getByRole("button", { name: "Delete file" }));

    await waitFor(() => expect(deleteRallyLog).toHaveBeenCalledWith(ONE));
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(
      await within(dialog).findByText("No Rally Log is open. Open one, or make a new one."),
    ).toBeTruthy();
  });

  it("shows an alert when removing or deleting a Rally Log fails", async () => {
    vi.mocked(deleteRallyLog).mockRejectedValue(new ApiError(503, "Rally Log unavailable: busy"));
    renderShell();
    const dialog = await openPicker();

    fireEvent.click(within(dialog).getByRole("button", { name: "Delete two.duckdb" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete file" }));

    expect((await screen.findByRole("alert")).textContent).toBe("Rally Log unavailable: busy");
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("dismisses only the delete confirmation on dialog cancel without closing the picker", async () => {
    renderShell();
    const dialog = await openPicker();

    fireEvent.click(within(dialog).getByRole("button", { name: "Delete two.duckdb" }));
    expect(within(dialog).getByRole("region", { name: "Confirm deletion" })).toBeTruthy();

    const cancelEvent = new Event("cancel", { cancelable: true });
    fireEvent(dialog, cancelEvent);

    expect(cancelEvent.defaultPrevented).toBe(true);
    expect(within(dialog).queryByRole("region", { name: "Confirm deletion" })).toBeNull();
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("prevents closing the picker on dialog cancel while a removal is in flight", async () => {
    let finish!: (info: RallyLogInfo) => void;
    vi.mocked(forgetRecentRallyLog).mockImplementation(
      () =>
        new Promise<RallyLogInfo>((resolve) => {
          finish = resolve;
        }),
    );
    renderShell();
    const dialog = await openPicker();

    fireEvent.click(within(dialog).getByRole("button", { name: "Remove two.duckdb from recent" }));
    expect(await within(dialog).findByText("Removing…")).toBeTruthy();

    const cancelEvent = new Event("cancel", { cancelable: true });
    fireEvent(dialog, cancelEvent);

    expect(cancelEvent.defaultPrevented).toBe(true);
    expect(screen.getByRole("dialog")).toBeTruthy();

    await act(async () =>
      finish({
        path: ONE,
        recent: [
          { path: ONE, exists: true },
          { path: GONE, exists: false },
        ],
      }),
    );
  });
});

describe("Rally Log picker in the desktop app", () => {
  const pickRallyLog = vi.fn<PickRallyLog>();

  beforeEach(() => {
    window.pbTokeiDesktop = { pickRallyLog };
  });

  afterEach(() => {
    delete window.pbTokeiDesktop;
  });

  it("swaps the typed path for native Open… and New Rally Log… buttons", async () => {
    renderShell();
    await openPicker();

    expect(screen.queryByLabelText("Path")).toBeNull();
    expect(screen.getByText("Open…")).toBeTruthy();
    expect(screen.getByText("New Rally Log…")).toBeTruthy();
    expect(screen.getByTitle(TWO)).toBeTruthy();
  });

  it("opens the file chosen in the native dialog, starting in the open one's folder", async () => {
    pickRallyLog.mockResolvedValue(TWO);
    renderShell();
    await openPicker();

    fireEvent.click(screen.getByText("Open…"));

    await waitFor(() => expect(openRallyLog).toHaveBeenCalledWith(TWO, false));
    expect(pickRallyLog).toHaveBeenCalledWith({ create: false, openPath: ONE });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("creates a new Rally Log at the path named in the native save dialog", async () => {
    pickRallyLog.mockResolvedValue("/data/new.duckdb");
    renderShell();
    await openPicker();

    fireEvent.click(screen.getByText("New Rally Log…"));

    await waitFor(() => expect(openRallyLog).toHaveBeenCalledWith("/data/new.duckdb", true));
    expect(pickRallyLog).toHaveBeenCalledWith({ create: true, openPath: ONE });
  });

  it("sends the natively chosen path verbatim, spaces included", async () => {
    pickRallyLog.mockResolvedValue("/data/finals.duckdb ");
    renderShell();
    await openPicker();

    fireEvent.click(screen.getByText("Open…"));

    await waitFor(() => expect(openRallyLog).toHaveBeenCalledWith("/data/finals.duckdb ", false));
  });

  it("keeps the last error when the operator cancels the next dialog", async () => {
    pickRallyLog.mockResolvedValueOnce("/data/two.duckdb").mockResolvedValueOnce(null);
    vi.mocked(openRallyLog).mockRejectedValue(
      new ApiError(409, "Already exists: /data/two.duckdb"),
    );
    renderShell();
    await openPicker();

    fireEvent.click(screen.getByText("New Rally Log…"));
    expect((await screen.findByRole("alert")).textContent).toContain("Already exists");

    fireEvent.click(screen.getByText("New Rally Log…"));
    await waitFor(() => expect(pickRallyLog).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("alert").textContent).toContain("Already exists");
  });

  it("does nothing when the native dialog is cancelled", async () => {
    pickRallyLog.mockResolvedValue(null);
    renderShell();
    await openPicker();

    fireEvent.click(screen.getByText("Open…"));

    await waitFor(() => expect(pickRallyLog).toHaveBeenCalledOnce());
    expect(openRallyLog).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("starts the dialog where the OS likes when no Rally Log is open", async () => {
    vi.mocked(getRallyLog).mockResolvedValue({ path: null, recent: [] });
    pickRallyLog.mockResolvedValue(null);
    renderShell();
    await screen.findByRole("dialog");

    fireEvent.click(screen.getByText("New Rally Log…"));

    await waitFor(() => expect(pickRallyLog).toHaveBeenCalledWith({ create: true, openPath: "" }));
  });

  it("shows why the server refused a natively chosen path, and stays open", async () => {
    pickRallyLog.mockResolvedValue("/data/one-existing.duckdb");
    vi.mocked(openRallyLog).mockRejectedValue(
      new ApiError(409, "Rally Log already exists: /data/one-existing.duckdb"),
    );
    renderShell();
    await openPicker();

    fireEvent.click(screen.getByText("New Rally Log…"));

    expect((await screen.findByRole("alert")).textContent).toContain("already exists");
    expect(screen.getByRole("dialog")).toBeTruthy();
  });
});
