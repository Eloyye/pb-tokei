// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider, useIsFetching } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  useLocation,
  useParams,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MatchDetail } from "../api/client";
import { reportPlayhead } from "../lib/playhead";
import type { PositionMatch } from "../lib/positions";
import { useGameSwitchKeys } from "./useGameSwitchKeys";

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

/** A page with the keys, showing the frame it was opened at. */
function Page() {
  const { matchId } = useParams({ strict: false });
  useGameSwitchKeys(matchId!, "label");
  const loading = useIsFetching() > 0;
  const playhead = useLocation({ select: (location) => location.state.playhead });
  return (
    <>
      <p>opened at {playhead ?? "the start"}</p>
      <p>{loading ? "loading" : "loaded"}</p>
      <input aria-label="Note" />
    </>
  );
}

async function renderMatch(id: string) {
  const root = createRootRoute();
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: "/matches/$matchId/$workspace",
        component: Page,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: [`/matches/${id}/label`] }),
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  await screen.findByText("loaded");
  return router;
}

const step = (key: string, target: Element | Window = window) =>
  fireEvent.keyDown(target, { key, shiftKey: true });

it("opens the next Game where the playhead is until that Game has started", async () => {
  const router = await renderMatch("m1");
  act(() => reportPlayhead(900));
  step("PageDown");
  await screen.findByText("opened at 900");
  expect(router.state.location.pathname).toBe("/matches/m2/label");
});

it("opens a started Game at its start", async () => {
  const started = { ...position(2), games: { start_frame: 500, end_frame: 800 } };
  getMatch.mockImplementation(async (id) => detail(id, [position(1), started]));
  await renderMatch("m1");
  act(() => reportPlayhead(900));
  step("PageDown");
  expect(await screen.findByText("opened at 500")).toBeTruthy();
});

it("stops at the first and last Game", async () => {
  const router = await renderMatch("m3");
  const press = async (key: string, expected: string) => {
    step(key);
    await act(async () => {});
    await waitFor(() => expect(router.state.location.pathname).toBe(`/matches/${expected}/label`));
  };
  await press("PageDown", "m4");
  await press("PageDown", "m4");
  await press("PageUp", "m3");
  await press("PageUp", "m2");
  await press("PageUp", "m1");
  await press("PageUp", "m1");
});

it("leaves plain PgDn and keys typed in a field alone", async () => {
  const router = await renderMatch("m1");
  fireEvent.keyDown(window, { key: "PageDown" });
  step("PageDown", screen.getByLabelText("Note"));
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  expect(router.state.location.pathname).toBe("/matches/m1/label");
});

it("keeps stepping, with the carried frame, while the Match it opened loads", async () => {
  const router = await renderMatch("m1");
  act(() => reportPlayhead(900));
  getMatch.mockImplementation(() => new Promise(() => {}));
  step("PageDown");
  await waitFor(() => expect(router.state.location.pathname).toBe("/matches/m2/label"));
  act(() => reportPlayhead(null)); // Game 2's player has no frame yet
  step("PageDown");
  await waitFor(() => expect(router.state.location.pathname).toBe("/matches/m3/label"));
  expect(screen.getByText("opened at 900")).toBeTruthy();
});

it("doesn't carry the playhead to a Match on another video", async () => {
  getMatch.mockImplementation(async (id) => detail(id, [position(1), position(2, false)]));
  const router = await renderMatch("m1");
  act(() => reportPlayhead(900));
  step("PageDown");
  await waitFor(() => expect(router.state.location.pathname).toBe("/matches/m2/label"));
  expect(screen.getByText("opened at the start")).toBeTruthy();
});

it("does nothing for a Match without others", async () => {
  getMatch.mockImplementation(async (id) => detail(id, []));
  const router = await renderMatch("m1");
  step("PageDown");
  await act(async () => {});
  expect(router.state.location.pathname).toBe("/matches/m1/label");
});
