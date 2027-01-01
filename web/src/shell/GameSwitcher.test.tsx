// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useLocation,
  useParams,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MatchDetail } from "../api/client";
import { reportPlayhead } from "../lib/playhead";
import type { PositionMatch } from "../lib/positions";
import { isWorkspace } from "../lib/workspaces";
import { GameSwitcher } from "./GameSwitcher";

const getMatch = vi.hoisted(() => vi.fn<(id: string) => Promise<MatchDetail>>());
vi.mock("../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/client")>()),
  getMatch,
}));

const position = (number: PositionMatch["position"], same_video = true): PositionMatch => ({
  match_id: `m${number}`,
  position: number,
  same_video,
  games: null,
  rallies: null,
});
const detail = (id: string, positions: PositionMatch[]) => ({ id, positions }) as MatchDetail;
const ALL = [position(1), position(2), position(3), position(4)];

beforeEach(() => {
  getMatch.mockImplementation(async (id) => detail(id, ALL));
});

afterEach(() => {
  cleanup();
  reportPlayhead(null);
  vi.clearAllMocks();
});

function Shell() {
  const { matchId, workspace } = useParams({ strict: false });
  return (
    <>
      {matchId !== undefined && workspace !== undefined && isWorkspace(workspace) && (
        <GameSwitcher matchId={matchId} workspace={workspace} />
      )}
      <Outlet />
    </>
  );
}

function Page() {
  const playhead = useLocation({ select: (location) => location.state.playhead });
  return (
    <>
      <p>opened at {playhead ?? "the start"}</p>
      <input aria-label="Note" />
    </>
  );
}

/** The switcher over a page that shows the frame it was opened at. */
function renderAt(path: string) {
  const root = createRootRoute({
    component: Shell,
  });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: "/matches/$matchId/$workspace",
        component: Page,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  return router;
}

const current = () =>
  within(screen.getByRole("navigation", { name: "Franchise Match" }))
    .getAllByRole("link")
    .filter((link) => link.getAttribute("aria-current") === "page")
    .map((link) => link.textContent);

it("lists the Games, marks the open one, and opens another in the same workspace", async () => {
  const router = renderAt("/matches/m1/calibrate");
  const second = await screen.findByRole("link", { name: "Game 2 · Men's Doubles" });
  expect(screen.getAllByRole("link").map((link) => link.textContent)).toEqual([
    "G1",
    "G2",
    "G3",
    "G4",
  ]);
  expect(current()).toEqual(["G1"]);

  act(() => reportPlayhead(900));
  fireEvent.click(second);
  await screen.findByText("opened at 900");
  expect(router.state.location.pathname).toBe("/matches/m2/calibrate");
  expect(current()).toEqual(["G2"]);
});

it("stays on screen while the Match it opened loads", async () => {
  renderAt("/matches/m1/annotate");
  const second = await screen.findByRole("link", { name: /Game 2/ });
  getMatch.mockImplementation(() => new Promise(() => {}));
  fireEvent.click(second);
  await waitFor(() => expect(current()).toEqual(["G2"]));
});

it("steps with Shift+PgDn and Shift+PgUp, and stops at the first and last Game", async () => {
  const router = renderAt("/matches/m3/report");
  await screen.findByRole("link", { name: /Game 1/ });
  const press = async (key: string, expected: string) => {
    fireEvent.keyDown(window, { key, shiftKey: true });
    await waitFor(() => expect(router.state.location.pathname).toBe(`/matches/${expected}/report`));
    await waitFor(() => expect(current()).toEqual([`G${expected[1]}`]));
  };
  await press("PageDown", "m4");
  await press("PageDown", "m4");
  await press("PageUp", "m3");
  await press("PageUp", "m2");
  await press("PageUp", "m1");
  await press("PageUp", "m1");
});

it("leaves plain PgDn and keys typed in a field alone", async () => {
  const router = renderAt("/matches/m1/annotate");
  await screen.findByRole("link", { name: /Game 1/ });
  fireEvent.keyDown(window, { key: "PageDown" });
  fireEvent.keyDown(screen.getByLabelText("Note"), { key: "PageDown", shiftKey: true });
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  expect(router.state.location.pathname).toBe("/matches/m1/annotate");
});

it("keeps the carried frame through a Match whose video hasn't loaded yet", async () => {
  const router = renderAt("/matches/m1/annotate");
  await screen.findByRole("link", { name: /Game 1/ });
  act(() => reportPlayhead(900));
  fireEvent.keyDown(window, { key: "PageDown", shiftKey: true });
  await waitFor(() => expect(current()).toEqual(["G2"]));
  act(() => reportPlayhead(null)); // Game 2's player has no frame yet
  fireEvent.keyDown(window, { key: "PageDown", shiftKey: true });
  await waitFor(() => expect(router.state.location.pathname).toBe("/matches/m3/annotate"));
  expect(screen.getByText("opened at 900")).toBeTruthy();
});

it("doesn't carry the playhead to a Match on another video", async () => {
  getMatch.mockImplementation(async (id) => detail(id, [position(1), position(2, false)]));
  const router = renderAt("/matches/m1/annotate");
  const second = await screen.findByRole("link", { name: /Game 2/ });
  act(() => reportPlayhead(900));
  fireEvent.click(second);
  await waitFor(() => expect(router.state.location.pathname).toBe("/matches/m2/annotate"));
  expect(screen.getByText("opened at the start")).toBeTruthy();
});

it("shows nothing for a Match without others", async () => {
  getMatch.mockImplementation(async (id) => detail(id, []));
  renderAt("/matches/m1/annotate");
  await screen.findByText("opened at the start");
  await waitFor(() => expect(getMatch).toHaveBeenCalled());
  expect(screen.queryByRole("navigation")).toBeNull();
});
