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
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, updateSettings, useSettings } from "../lib/settings";
import { AppShell } from "./AppShell";
import type { QuitStatus } from "./desktopBridge";
import { rallyLogFileName } from "./rallyLog";
import { useOpenSettings } from "./settings";

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return {
    ...actual,
    getCloudStorage: vi
      .fn<typeof actual.getCloudStorage>()
      .mockResolvedValue({ source: "unconfigured", bucket: null }),
    getRallyLog: vi.fn<typeof actual.getRallyLog>(),
    getMatch: vi.fn<typeof actual.getMatch>(),
    saveCloudStorage: vi.fn<typeof actual.saveCloudStorage>(),
    removeCloudStorage: vi.fn<typeof actual.removeCloudStorage>(),
    saveCloudGuardrails: vi.fn<typeof actual.saveCloudGuardrails>(),
    saveModalToken: vi.fn<typeof actual.saveModalToken>(),
    getBallModel: vi.fn<typeof actual.getBallModel>().mockResolvedValue({
      active: "wasb-sbdt/pickleball-v1",
      default: "wasb-sbdt/pickleball-v1",
      warning: null,
      models: [
        { id: "tracknetv3/pickleball-v1", threshold: 0.5, default: false },
        { id: "wasb-sbdt/pickleball-v1", threshold: 0.5, default: true },
        { id: "wasb-sbdt/tennis", threshold: 0.5, default: false },
      ],
    }),
    saveBallModel: vi.fn<typeof actual.saveBallModel>(),
    getCloudWorker: vi.fn<typeof actual.getCloudWorker>().mockResolvedValue({
      worker_storage_saved: false,
      deployment: "missing",
      deployed_tag: null,
      expected_tag: "m2-p1-models",
    }),
    getCloudGpu: vi.fn<typeof actual.getCloudGpu>().mockResolvedValue({
      modal_profile: null,
      storage_ready: false,
      deploy: { state: "idle", log: [] },
      gpu: "L4",
      price_per_second_usd: 0.000222,
      max_batch_cost_usd: 2,
      recorded_runs: 0,
      min_runs_for_median: 5,
    }),
  };
});

import {
  getCloudGpu,
  getCloudStorage,
  getRallyLog,
  removeCloudStorage,
  saveCloudGuardrails,
  saveCloudStorage,
  saveModalToken,
} from "../api/client";

afterEach(() => {
  cleanup();
  updateSettings(() => DEFAULT_SETTINGS);
  localStorage.clear();
  vi.clearAllMocks();
});

/** A press as a browser reports it: the click goes to the nearest element holding both ends. */
function press(from: Element, to: Element, clicked: Element) {
  fireEvent.pointerDown(from);
  fireEvent.pointerUp(to);
  fireEvent.click(clicked);
}

const pressBackdrop = (dialog: Element) => press(dialog, dialog, dialog);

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
  return queryClient;
}

describe("rallyLogFileName", () => {
  it("extracts the filename from POSIX and Windows paths", () => {
    expect(rallyLogFileName("/Users/eloy/pb-tokei/demo.duckdb")).toBe("demo.duckdb");
    expect(rallyLogFileName("C:\\data\\rally_log.duckdb")).toBe("rally_log.duckdb");
    expect(rallyLogFileName("demo.duckdb")).toBe("demo.duckdb");
  });
});

describe("AppShell", () => {
  it.each(["/", "/matches/m1/annotate"])(
    "shows the desktop app's quit bar below the page at %s",
    async (path) => {
      vi.mocked(getRallyLog).mockResolvedValue({ path: "demo.duckdb", recent: [] });
      let push: ((status: QuitStatus | null) => void) | undefined;
      window.pbTokeiDesktop = {
        onQuitStatus: (listener) => {
          push = listener;
          return () => {};
        },
        answerQuit: async () => {},
      };
      try {
        renderShell(undefined, path);
        const page = await screen.findByText("Home content");
        act(() =>
          push?.({ segments: 1, conversions: 0, progress: 5, queued: 0, othersRunning: false }),
        );
        const bar = screen.getByRole("region", { name: "Quitting" });
        expect(page.parentElement?.lastElementChild).toBe(bar);
        expect(page.compareDocumentPosition(bar)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      } finally {
        delete window.pbTokeiDesktop;
      }
    },
  );

  it("keeps one current workspace and supplies label text for all five match links", async () => {
    vi.mocked(getRallyLog).mockResolvedValue({ path: "demo.duckdb", recent: [] });
    renderShell(undefined, "/matches/m1/annotate");
    const tabs = within(await screen.findByRole("navigation", { name: "Workspaces" }));
    const names = ["Calibrate", "Annotate", "Review", "Label ball", "Report"];
    const links = names.map((name) => tabs.getByRole("link", { name }));
    expect(tabs.getAllByRole("link")).toEqual(links);
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/matches/m1/calibrate",
      "/matches/m1/annotate",
      "/matches/m1/review",
      "/matches/m1/label",
      "/matches/m1/report",
    ]);
    expect(tabs.getByRole("link", { current: "page" })).toBe(links[1]);
    expect(links.map((link) => link.textContent)).toEqual(names);
    fireEvent.click(tabs.getByRole("link", { name: "Label ball" }));
    await waitFor(() => expect(tabs.getByRole("link", { current: "page" })).toBe(links[3]));
  });

  it("bounces the ball when it starts moving between tabs", async () => {
    vi.mocked(getRallyLog).mockResolvedValue({ path: "demo.duckdb", recent: [] });
    renderShell();
    const dashboard = await screen.findByRole("navigation", { name: "Dashboard" });
    const ball = dashboard.querySelector(".tab-ball")!;
    const animate = vi.fn<Element["animate"]>();
    Object.defineProperty(ball, "animate", { value: animate });
    function transition(propertyName: string) {
      const event = new Event("transitionrun", { bubbles: true });
      fireEvent(ball, Object.assign(event, { propertyName }));
    }
    transition("opacity");
    expect(animate).not.toHaveBeenCalled();
    transition("translate");
    expect(animate).toHaveBeenCalledExactlyOnceWith(expect.any(Array), 520);
  });

  it("supplies label text for all five Dashboard links in navigation order", async () => {
    vi.mocked(getRallyLog).mockResolvedValue({ path: "demo.duckdb", recent: [] });
    renderShell();
    const dashboard = await screen.findByRole("navigation", { name: "Dashboard" });
    const links = within(dashboard).getAllByRole("link");
    expect(within(dashboard).getByRole("link", { current: "page" })).toBe(links[0]);
    expect(links.map((link) => link.textContent)).toEqual(
      links.map((link) => link.getAttribute("aria-label")),
    );
    expect(
      links.map((link) => [link.getAttribute("aria-label"), link.getAttribute("href")]),
    ).toEqual([
      ["Matches", "/"],
      ["Players", "/players"],
      ["Teams", "/teams"],
      ["Leaderboard", "/leaderboard"],
      ["Compare", "/compare"],
    ]);
  });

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
    "protects toolbar activation keys and opens Settings from %s",
    async (path) => {
      vi.mocked(getRallyLog).mockResolvedValue({ path: "/logs/demo.duckdb", recent: [] });
      renderShell(undefined, path);

      const settings = await screen.findByRole("button", { name: "Settings" });
      const help = screen.getByRole("button", { name: "Keyboard shortcuts" });
      expect(help.getAttribute("aria-keyshortcuts")).toBe("?");
      const shortcut = vi.fn<(event: KeyboardEvent) => void>();
      window.addEventListener("keydown", shortcut);
      window.addEventListener("keyup", shortcut);
      try {
        for (const button of [help, settings]) {
          fireEvent.keyDown(button, { key: "Enter" });
          fireEvent.keyDown(button, { key: " " });
        }
        expect(shortcut).not.toHaveBeenCalled();
        fireEvent.click(settings);
        const dialog = screen.getByRole("dialog", { name: "Settings" });
        expect(dialog.hasAttribute("open")).toBe(true);
        expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
          "Appearance",
          "Accessibility",
          "Cloud storage",
          "Cloud GPU",
          "Ball model",
          "Data",
        ]);
        expect(screen.getByRole("tabpanel", { name: "Appearance" })).toBeTruthy();

        fireEvent.click(screen.getByRole("tab", { name: "Data" }));
        fireEvent.keyDown(dialog, { key: "?" });
        fireEvent.keyDown(dialog, { key: "ArrowRight" });
        fireEvent.keyDown(window, { key: "ArrowRight" });
        fireEvent.keyUp(window, { key: " ", code: "Space" });
        const reset = screen.getByRole("button", { name: "Reset layout" });
        const onControlKey = vi.fn<(event: KeyboardEvent) => void>();
        reset.addEventListener("keydown", onControlKey);
        reset.addEventListener("keyup", onControlKey);
        fireEvent.keyDown(reset, { key: " " });
        fireEvent.keyUp(reset, { key: " " });
        expect(onControlKey).toHaveBeenCalledTimes(2);
        expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" })).toBeNull();
        fireEvent.keyDown(dialog, { key: "Escape" });
        expect(shortcut).not.toHaveBeenCalled();
        fireEvent.keyDown(settings, { key: "ArrowRight" });
        expect(shortcut).toHaveBeenCalledOnce();
        expect(screen.queryByRole("dialog")).toBeNull();
        fireEvent.click(settings);
        expect(screen.getByRole("dialog", { name: "Settings" }).hasAttribute("open")).toBe(true);
      } finally {
        window.removeEventListener("keydown", shortcut);
        window.removeEventListener("keyup", shortcut);
      }
    },
  );

  it("shows the Rally Log picker after Settings closes if the Rally Log became unavailable", async () => {
    vi.mocked(getRallyLog).mockResolvedValue({ path: "/logs/demo.duckdb", recent: [] });
    const queryClient = renderShell();

    await screen.findByText("demo.duckdb");
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const settings = screen.getByRole("dialog", { name: "Settings" });
    act(() => queryClient.setQueryData(["rally-log"], { path: null, recent: [] }));

    expect(screen.getAllByRole("dialog")).toEqual([settings]);
    fireEvent.keyDown(settings, { key: "Escape" });

    expect(await screen.findByRole("dialog", { name: "Rally Log" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull();
  });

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
    fireEvent.click(screen.getByRole("tab", { name: "Data" }));
    fireEvent.click(screen.getByRole("button", { name: "Reset layout" }));
    expect(screen.getByRole("dialog", { name: "Settings" })).toBeTruthy();
    const { panelSizes, courtLayout } = DEFAULT_SETTINGS;
    expect(screen.getByRole("status").textContent).toBe(
      JSON.stringify({ panelSizes, courtLayout }),
    );
  });

  it("keeps the chosen theme, palette, and overrides when resetting layout and reopening Settings", async () => {
    vi.mocked(getRallyLog).mockResolvedValue({ path: "/logs/demo.duckdb", recent: [] });
    renderShell();

    const settings = await screen.findByRole("button", { name: "Settings" });
    fireEvent.click(settings);
    const theme = screen.getByRole<HTMLSelectElement>("combobox", { name: "Theme" });
    const palette = screen.getByRole<HTMLSelectElement>("combobox", { name: "Palette" });
    const accent = screen.getByLabelText<HTMLInputElement>("Accent colour");
    expect(theme.value).toBe("dark");
    expect(palette.value).toBe("default");
    expect(screen.getByRole("option", { name: "Follow system" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "High contrast" })).toBeTruthy();
    fireEvent.change(palette, { target: { value: "colour-blind-safe" } });
    fireEvent.change(theme, { target: { value: "light" } });
    fireEvent.input(accent, { target: { value: "#123456" } });
    fireEvent.click(screen.getByRole("tab", { name: "Data" }));
    fireEvent.click(screen.getByRole("button", { name: "Reset layout" }));
    expect(theme.value).toBe("light");
    expect(palette.value).toBe("colour-blind-safe");
    fireEvent.click(screen.getByRole("button", { name: "Close Esc" }));
    fireEvent.click(settings);
    fireEvent.click(screen.getByRole("tab", { name: "Appearance" }));
    expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Theme" }).value).toBe("light");
    expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Palette" }).value).toBe(
      "colour-blind-safe",
    );
    expect(screen.getByLabelText<HTMLInputElement>("Accent colour").value).toBe("#123456");
  });

  it("keeps the chosen UI scale when resetting layout and reopening Settings", async () => {
    vi.mocked(getRallyLog).mockResolvedValue({ path: "/logs/demo.duckdb", recent: [] });
    renderShell();

    const settings = await screen.findByRole("button", { name: "Settings" });
    fireEvent.click(settings);
    fireEvent.click(screen.getByRole("tab", { name: "Accessibility" }));
    const uiScale = screen.getByRole<HTMLSelectElement>("combobox", { name: "UI scale" });
    expect(uiScale.value).toBe("100");
    for (const label of ["90%", "100%", "110%", "125%", "150%"]) {
      expect(screen.getByRole("option", { name: label })).toBeTruthy();
    }

    fireEvent.change(uiScale, { target: { value: "125" } });
    expect(uiScale.value).toBe("125");
    fireEvent.click(screen.getByRole("tab", { name: "Data" }));
    fireEvent.click(screen.getByRole("button", { name: "Reset layout" }));
    expect(uiScale.value).toBe("125");

    fireEvent.click(screen.getByRole("button", { name: "Close Esc" }));
    fireEvent.click(settings);
    fireEvent.click(screen.getByRole("tab", { name: "Accessibility" }));
    expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "UI scale" }).value).toBe("125");
  });

  it.each([
    ["#232323", "#252525"],
    ["#fff", "#fdfdfd"],
  ])(
    "warns about similar Team colours and low contrast on panel %s, then restores the palette on reset",
    async (panel, lowContrastColour) => {
      vi.mocked(getRallyLog).mockResolvedValue({ path: "/logs/demo.duckdb", recent: [] });
      const style = document.documentElement.style;
      style.setProperty("--panel", panel);
      style.setProperty("--palette-team-a", "#56b4e9");
      style.setProperty("--palette-team-b", "#e69f00");
      try {
        renderShell();
        fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
        const first = screen.getByLabelText<HTMLInputElement>("Team A colour");
        const second = screen.getByLabelText<HTMLInputElement>("Team B colour");
        const teamWarning = "Team A and Team B colours may be hard to tell apart.";
        const panelWarning = "Team B colour has less than 3:1 contrast against the panel.";

        expect(first.value).toBe("#56b4e9");
        fireEvent.input(first, { target: { value: "#e59e00" } });
        expect(screen.getByText(teamWarning)).toBeTruthy();
        fireEvent.input(second, { target: { value: lowContrastColour } });
        expect(screen.queryByText(teamWarning)).toBeNull();
        expect(screen.getByText(panelWarning)).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: "Reset Team B colour" }));
        expect(second.value).toBe("#e69f00");
        expect(first.value).toBe("#e59e00");
        expect(screen.queryByText(panelWarning)).toBeNull();
        expect(screen.getByText(teamWarning)).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Reset Team A colour" }));
        expect(first.value).toBe("#56b4e9");
        expect(screen.queryByText(teamWarning)).toBeNull();
      } finally {
        style.removeProperty("--panel");
        style.removeProperty("--palette-team-a");
        style.removeProperty("--palette-team-b");
      }
    },
  );

  it("checks and saves write-only R2 credentials and can remove them later", async () => {
    vi.mocked(getRallyLog).mockResolvedValue({ path: "/logs/demo.duckdb", recent: [] });
    vi.mocked(saveCloudStorage)
      .mockRejectedValueOnce(new Error("Could not verify access to the R2 bucket."))
      .mockResolvedValueOnce({ source: "saved", bucket: "match-footage" });
    vi.mocked(removeCloudStorage).mockResolvedValueOnce({ source: "unconfigured", bucket: null });
    renderShell();

    const settings = await screen.findByRole("button", { name: "Settings" });
    fireEvent.click(settings);
    const dialog = within(screen.getByRole("dialog", { name: "Settings" }));
    fireEvent.click(dialog.getByRole("tab", { name: "Cloud storage" }));
    await dialog.findByText("No bucket configured.");
    const account = dialog.getByRole("textbox", { name: "Cloudflare account ID" });
    const bucket = dialog.getByRole("textbox", { name: "Bucket name" });
    const access = dialog.getByLabelText<HTMLInputElement>("Access key ID");
    const secret = dialog.getByLabelText<HTMLInputElement>("Secret access key");
    expect(access.type).toBe("password");
    expect(secret.type).toBe("password");
    fireEvent.input(account, { target: { value: "a".repeat(32) } });
    fireEvent.input(bucket, { target: { value: "match-footage" } });
    fireEvent.input(access, { target: { value: "access-key" } });
    fireEvent.input(secret, { target: { value: "secret-key" } });
    fireEvent.click(dialog.getByRole("button", { name: "Check and save" }));
    expect((await dialog.findByRole("alert")).textContent).toBe(
      "Could not verify access to the R2 bucket.",
    );
    expect(secret.value).toBe("secret-key");
    expect(dialog.getByRole("tab", { name: "Cloud storage (unsaved changes)" })).toBeTruthy();

    fireEvent.click(dialog.getByRole("button", { name: "Check and save" }));
    await dialog.findByText("Bucket reached and credentials saved.");
    expect(saveCloudStorage).toHaveBeenLastCalledWith({
      account_id: "a".repeat(32),
      bucket: "match-footage",
      access_key_id: "access-key",
      secret_access_key: "secret-key",
    });
    expect(access.value).toBe("");
    expect(secret.value).toBe("");
    await waitFor(() =>
      expect(dialog.getByRole("tab", { name: "Cloud storage" }).textContent).toBe("Cloud storage"),
    );
    expect(localStorage.getItem("pb-tokei:settings") ?? "").not.toContain("secret-key");

    vi.mocked(getCloudStorage).mockResolvedValueOnce({ source: "saved", bucket: "match-footage" });
    fireEvent.click(dialog.getByRole("button", { name: "Close Esc" }));
    fireEvent.click(settings);
    const reopened = within(screen.getByRole("dialog", { name: "Settings" }));
    await reopened.findByText("Credentials saved for match-footage.");
    expect(reopened.getByLabelText<HTMLInputElement>("Secret access key").value).toBe("");
    fireEvent.click(reopened.getByRole("button", { name: "Remove saved credentials" }));
    await reopened.findByText("Saved credentials removed.");
    expect(reopened.getByText("No bucket configured.")).toBeTruthy();
  });

  it("shows invalid environment credentials and leaves the form available", async () => {
    vi.mocked(getRallyLog).mockResolvedValue({ path: "/logs/demo.duckdb", recent: [] });
    vi.mocked(getCloudStorage).mockResolvedValueOnce({
      source: "invalid_environment",
      bucket: null,
    });
    renderShell();

    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    const dialog = within(screen.getByRole("dialog", { name: "Settings" }));
    fireEvent.click(dialog.getByRole("tab", { name: "Cloud storage" }));
    await dialog.findByText(/Environment credentials are invalid/);
    expect(dialog.getByRole<HTMLButtonElement>("button", { name: "Check and save" }).disabled).toBe(
      false,
    );
    expect(dialog.queryByRole("button", { name: "Remove saved credentials" })).toBeNull();
  });

  it("can remove an unreadable saved R2 configuration to restore environment credentials", async () => {
    vi.mocked(getRallyLog).mockResolvedValue({ path: "/logs/demo.duckdb", recent: [] });
    vi.mocked(getCloudStorage).mockResolvedValueOnce({ source: "invalid_saved", bucket: null });
    vi.mocked(removeCloudStorage).mockResolvedValueOnce({
      source: "environment",
      bucket: "env-footage",
    });
    renderShell();

    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    const dialog = within(screen.getByRole("dialog", { name: "Settings" }));
    fireEvent.click(dialog.getByRole("tab", { name: "Cloud storage" }));
    await dialog.findByText(/Saved R2 credentials could not be loaded/);
    fireEvent.click(dialog.getByRole("button", { name: "Remove saved credentials" }));
    await dialog.findByText("Using environment credentials for env-footage.");
    expect(dialog.queryByRole("button", { name: "Remove saved credentials" })).toBeNull();
  });

  it("closes Settings when a press starts and ends on the backdrop", async () => {
    vi.mocked(getRallyLog).mockResolvedValue({ path: "/logs/demo.duckdb", recent: [] });
    renderShell();

    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    const dialog = screen.getByRole("dialog", { name: "Settings" });
    pressBackdrop(dialog);

    expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull();
  });

  it("keeps Settings open when a press crosses between the card and the backdrop", async () => {
    vi.mocked(getRallyLog).mockResolvedValue({ path: "/logs/demo.duckdb", recent: [] });
    renderShell();

    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    const dialog = screen.getByRole("dialog", { name: "Settings" });
    const heading = screen.getByRole("heading", { name: "Appearance" });
    press(heading, dialog, dialog);
    expect(screen.getByRole("dialog", { name: "Settings" })).toBe(dialog);

    press(dialog, heading, dialog);
    expect(screen.getByRole("dialog", { name: "Settings" })).toBe(dialog);
  });

  it("keeps unsaved Cloud storage values from closing on a backdrop press, and shows where they are", async () => {
    vi.mocked(getRallyLog).mockResolvedValue({ path: "/logs/demo.duckdb", recent: [] });
    renderShell();
    const settings = await screen.findByRole("button", { name: "Settings" });

    fireEvent.click(settings);
    fireEvent.click(screen.getByRole("tab", { name: "Cloud storage" }));
    const account = screen.getByRole("textbox", { name: "Cloudflare account ID" });
    fireEvent.input(account, { target: { value: "draft-account" } });
    fireEvent.click(screen.getByRole("tab", { name: "Appearance" }));
    expect(screen.getByRole("tab", { name: "Cloud storage (unsaved changes)" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Appearance" })).toBeTruthy();

    const dialog = screen.getByRole("dialog", { name: "Settings" });
    pressBackdrop(dialog);
    expect(screen.getByRole("dialog", { name: "Settings" })).toBe(dialog);
    expect(screen.getByRole("tab", { selected: true }).textContent).toBe(
      "Cloud storage (unsaved changes)",
    );
    const form = account.closest("form");
    expect(form?.hasAttribute("data-unsaved-flash")).toBe(true);
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Cloudflare account ID" })).toBe(
      account,
    );
    expect((account as HTMLInputElement).value).toBe("draft-account");
    await waitFor(() => expect(form?.hasAttribute("data-unsaved-flash")).toBe(false), {
      timeout: 2000,
    });

    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull();

    fireEvent.click(settings);
    const reopened = screen.getByRole("textbox", { name: "Cloudflare account ID" });
    fireEvent.input(reopened, { target: { value: "typo" } });
    fireEvent.input(reopened, { target: { value: "" } });
    expect(screen.getByRole("tab", { name: "Cloud storage" })).toBeTruthy();
    const dialogAgain = screen.getByRole("dialog", { name: "Settings" });
    pressBackdrop(dialogAgain);
    expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull();
  });

  it("counts an edited spend limit as unsaved until it is saved", async () => {
    vi.mocked(getRallyLog).mockResolvedValue({ path: "/logs/demo.duckdb", recent: [] });
    const gpu = await vi.mocked(getCloudGpu)();
    vi.mocked(saveCloudGuardrails).mockResolvedValueOnce({ ...gpu, max_batch_cost_usd: 5 });
    renderShell();

    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByRole("tab", { name: "Cloud GPU" }));
    const limit = screen.getByRole<HTMLInputElement>("spinbutton", {
      name: "Per-batch spending limit (USD)",
    });
    await waitFor(() => expect(limit.value).toBe("2"));
    fireEvent.change(limit, { target: { value: "5" } });
    expect(screen.getByRole("tab", { name: "Cloud GPU (unsaved changes)" })).toBeTruthy();

    const dialog = screen.getByRole("dialog", { name: "Settings" });
    pressBackdrop(dialog);
    expect(screen.getByRole("dialog", { name: "Settings" })).toBe(dialog);
    expect(limit.closest("form")?.hasAttribute("data-unsaved-flash")).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Save limit" }));
    await screen.findByText("Per-batch limit saved ($5.00).");
    expect(screen.getByRole("tab", { name: "Cloud GPU" })).toBeTruthy();
    pressBackdrop(dialog);
    expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull();
  });

  it("shows the first unsaved section in menu order, whichever was edited first", async () => {
    vi.mocked(getRallyLog).mockResolvedValue({ path: "/logs/demo.duckdb", recent: [] });
    renderShell();

    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByRole("tab", { name: "Cloud GPU" }));
    const limit = screen.getByRole<HTMLInputElement>("spinbutton", {
      name: "Per-batch spending limit (USD)",
    });
    await waitFor(() => expect(limit.value).toBe("2"));
    fireEvent.change(limit, { target: { value: "5" } });
    fireEvent.click(screen.getByRole("tab", { name: "Cloud GPU (unsaved changes)" }));
    fireEvent.click(screen.getByRole("tab", { name: "Cloud storage" }));
    const account = screen.getByRole("textbox", { name: "Cloudflare account ID" });
    fireEvent.input(account, { target: { value: "draft-account" } });
    fireEvent.click(screen.getByRole("tab", { name: "Data" }));

    pressBackdrop(screen.getByRole("dialog", { name: "Settings" }));
    expect(screen.getByRole("tab", { selected: true }).textContent).toBe(
      "Cloud storage (unsaved changes)",
    );
    expect(account.closest("form")?.hasAttribute("data-unsaved-flash")).toBe(true);
    expect(limit.closest("form")?.hasAttribute("data-unsaved-flash")).toBe(false);
  });

  it("counts a typed Modal token as unsaved until the token is saved", async () => {
    vi.mocked(getRallyLog).mockResolvedValue({ path: "/logs/demo.duckdb", recent: [] });
    const gpu = await vi.mocked(getCloudGpu)();
    vi.mocked(saveModalToken).mockResolvedValueOnce({ ...gpu, modal_profile: "demo" });
    renderShell();

    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByRole("tab", { name: "Cloud GPU" }));
    const tokenId = await screen.findByRole("textbox", { name: "Token ID" });
    fireEvent.input(tokenId, { target: { value: "ak-demo" } });
    fireEvent.input(screen.getByLabelText("Token secret"), { target: { value: "as-demo" } });
    fireEvent.click(screen.getByRole("tab", { name: "Appearance" }));
    expect(screen.getByRole("tab", { name: "Cloud GPU (unsaved changes)" })).toBeTruthy();

    const dialog = screen.getByRole("dialog", { name: "Settings" });
    pressBackdrop(dialog);
    expect(screen.getByRole("tab", { selected: true }).textContent).toBe(
      "Cloud GPU (unsaved changes)",
    );
    expect(tokenId.closest("form")?.hasAttribute("data-unsaved-flash")).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Check and save token" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "Cloud GPU" })).toBeTruthy());
    pressBackdrop(dialog);
    expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull();
  });

  it("closes the shortcut sheet when a press starts and ends on the backdrop", async () => {
    vi.mocked(getRallyLog).mockResolvedValue({ path: "/logs/demo.duckdb", recent: [] });
    renderShell();

    fireEvent.click(await screen.findByRole("button", { name: "Keyboard shortcuts" }));
    const sheet = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
    const heading = screen.getByRole("heading", { name: "Playback" });
    press(heading, sheet, sheet);
    expect(screen.getByRole("dialog", { name: "Keyboard shortcuts" })).toBe(sheet);
    press(sheet, heading, sheet);
    expect(screen.getByRole("dialog", { name: "Keyboard shortcuts" })).toBe(sheet);

    pressBackdrop(sheet);
    expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" })).toBeNull();
  });

  it("exposes useOpenSettings so child pages can open Settings directly", async () => {
    vi.mocked(getRallyLog).mockResolvedValue({ path: "/logs/demo.duckdb", recent: [] });
    renderShell(function PageWithOpenSettings() {
      const openSettings = useOpenSettings();
      return (
        <button type="button" onClick={() => openSettings()}>
          Open Settings from page
        </button>
      );
    });

    fireEvent.click(await screen.findByRole("button", { name: "Open Settings from page" }));
    expect(screen.getByRole("dialog", { name: "Settings" }).hasAttribute("open")).toBe(true);
    expect(screen.getByRole("tab", { selected: true }).textContent).toBe("Appearance");
  });

  it("opens Settings on a requested section, then reopens on the section last viewed", async () => {
    vi.mocked(getRallyLog).mockResolvedValue({ path: "/logs/demo.duckdb", recent: [] });
    renderShell(function PageWithOpenSettings() {
      const openSettings = useOpenSettings();
      return (
        <>
          <button type="button" onClick={() => openSettings("cloud-gpu")}>
            Raise the limit
          </button>
          <button type="button" onClick={() => openSettings()}>
            Open Settings from page
          </button>
        </>
      );
    });

    fireEvent.click(await screen.findByRole("button", { name: "Raise the limit" }));
    expect(screen.getByRole("tab", { selected: true }).textContent).toBe("Cloud GPU");
    expect(
      within(screen.getByRole("tabpanel")).getByRole("heading", { name: "Cloud GPU" }),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Data" }));
    fireEvent.keyDown(screen.getByRole("dialog", { name: "Settings" }), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Open Settings from page" }));
    expect(screen.getByRole("tab", { selected: true }).textContent).toBe("Data");
    expect(screen.getByRole("button", { name: "Reset layout" })).toBeTruthy();
  });

  it("moves through the Settings menu with the arrow keys, wrapping at the ends", async () => {
    vi.mocked(getRallyLog).mockResolvedValue({ path: "/logs/demo.duckdb", recent: [] });
    renderShell();
    const shortcut = vi.fn<(event: KeyboardEvent) => void>();
    window.addEventListener("keydown", shortcut);
    try {
      fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
      const appearance = screen.getByRole("tab", { name: "Appearance" });
      appearance.focus();

      fireEvent.keyDown(appearance, { key: "ArrowUp" });
      const data = screen.getByRole("tab", { name: "Data" });
      expect(data.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(data);
      expect(screen.getByRole("tabpanel", { name: "Data" })).toBeTruthy();

      fireEvent.keyDown(data, { key: "ArrowDown" });
      fireEvent.keyDown(appearance, { key: "ArrowDown" });
      const accessibility = screen.getByRole("tab", { name: "Accessibility" });
      expect(document.activeElement).toBe(accessibility);
      expect(screen.getAllByRole("tab").map((tab) => tab.tabIndex)).toEqual([
        -1, 0, -1, -1, -1, -1,
      ]);
      expect(
        within(screen.getByRole("tabpanel")).getByRole("heading", { name: "Accessibility" }),
      ).toBeTruthy();

      fireEvent.keyDown(accessibility, { key: "End" });
      expect(screen.getByRole("tab", { selected: true }).textContent).toBe("Data");
      fireEvent.keyDown(data, { key: "Home" });
      expect(screen.getByRole("tab", { selected: true }).textContent).toBe("Appearance");
      expect(shortcut).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", shortcut);
    }
  });
});
