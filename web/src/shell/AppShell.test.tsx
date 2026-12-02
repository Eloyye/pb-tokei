// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, resetLayout, updateSettings, useSettings } from "../lib/settings";
import { AppShell } from "./AppShell";
import { rallyLogFileName } from "./rallyLog";

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return {
    ...actual,
    getRallyLog: vi.fn<typeof actual.getRallyLog>(),
    getMatch: vi.fn<typeof actual.getMatch>(),
  };
});

import { getRallyLog } from "../api/client";

afterEach(() => {
  cleanup();
  resetLayout();
  localStorage.clear();
  vi.clearAllMocks();
});

function renderShell(Page = () => <div>Home content</div>, initialPath = "/") {
  const rootRoute = createRootRoute({ component: AppShell });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: Page,
  });
  const workspaceRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/matches/$matchId/$workspace",
    component: Page,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute, workspaceRoute]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe("rallyLogFileName", () => {
  it("extracts the filename from POSIX and Windows paths", () => {
    expect(rallyLogFileName("/Users/eloy/pb-tokei/demo.duckdb")).toBe("demo.duckdb");
    expect(rallyLogFileName("C:\\data\\rally_log.duckdb")).toBe("rally_log.duckdb");
    expect(rallyLogFileName("demo.duckdb")).toBe("demo.duckdb");
  });
});

describe("AppShell", () => {
  it("shows the open Rally Log filename with the full path on hover", async () => {
    const fullPath = "/Users/eloy/projects/pb-tokei/demo.duckdb";
    vi.mocked(getRallyLog).mockResolvedValue({ path: fullPath, recent: [] });

    renderShell();

    const label = await screen.findByText("demo.duckdb");
    expect(label.getAttribute("title")).toBe(fullPath);
  });

  it("shows unknown Rally Log if /api/rally-log fails", async () => {
    vi.mocked(getRallyLog).mockRejectedValue(new Error("503 Service Unavailable"));

    renderShell();

    const label = await screen.findByText("unknown Rally Log");
    expect(label.getAttribute("title")).toBe("503 Service Unavailable");
  });

  it.each(["/", "/matches/demo/annotate"])(
    "opens Settings from %s and captures shortcuts",
    async (path) => {
      vi.mocked(getRallyLog).mockResolvedValue({ path: "/logs/demo.duckdb", recent: [] });
      renderShell(undefined, path);

      const settings = await screen.findByRole("button", { name: "Settings" });
      const shortcut = vi.fn<(event: KeyboardEvent) => void>();
      window.addEventListener("keydown", shortcut);
      window.addEventListener("keyup", shortcut);
      try {
        fireEvent.click(settings);
        const dialog = screen.getByRole("dialog", { name: "Settings" });
        expect(dialog.hasAttribute("open")).toBe(true);
        for (const name of [
          "Appearance",
          "Accessibility",
          "Keyboard",
          "Playback & Timeline",
          "Data",
        ]) {
          expect(screen.getByRole("heading", { name })).toBeTruthy();
        }

        fireEvent.keyDown(dialog, { key: "?" });
        fireEvent.keyDown(dialog, { key: "ArrowRight" });
        fireEvent.keyUp(dialog, { key: " ", code: "Space" });
        expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" })).toBeNull();
        fireEvent.keyDown(dialog, { key: "Escape" });
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        expect(shortcut).not.toHaveBeenCalled();
        fireEvent.keyDown(settings, { key: "ArrowRight" });
        expect(shortcut).toHaveBeenCalledOnce();
      } finally {
        window.removeEventListener("keydown", shortcut);
        window.removeEventListener("keyup", shortcut);
      }
    },
  );

  it("resets panel sizes and Court layout on the open page", async () => {
    vi.mocked(getRallyLog).mockResolvedValue({ path: "/logs/demo.duckdb", recent: [] });
    updateSettings((settings) => ({
      ...settings,
      panelSizes: { side: 490, bottom: 300, rallies: 260 },
      courtLayout: { swapped: true, orientation: { main: "vertical", side: "horizontal" } },
    }));
    renderShell(function Layout() {
      const { panelSizes, courtLayout } = useSettings();
      return <output>{JSON.stringify({ panelSizes, courtLayout })}</output>;
    });

    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    expect(screen.getByRole("status").textContent).toContain('"swapped":true');
    fireEvent.click(screen.getByRole("button", { name: "Reset layout" }));
    expect(screen.getByRole("dialog", { name: "Settings" })).toBeTruthy();
    const { panelSizes, courtLayout } = DEFAULT_SETTINGS;
    expect(screen.getByRole("status").textContent).toBe(
      JSON.stringify({ panelSizes, courtLayout }),
    );
  });
});
