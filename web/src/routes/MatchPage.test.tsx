// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { SaveStatus } from "../lib/saveQueue";
import { reportSaveStatus } from "../lib/unsavedChanges";
import { MatchPage } from "./MatchPage";

type Client = typeof import("../api/client");

vi.mock("../api/client", async (importOriginal) => ({
  ...(await importOriginal<Client>()),
  getMatch: () => new Promise(() => {}),
}));

const EDITOR = {};

afterEach(() => {
  cleanup();
  reportSaveStatus(EDITOR, null);
  vi.unstubAllGlobals();
});

/** Opens Label ball, then tries to go Home while its save has `status`. */
async function leaveLabelBall(status: SaveStatus, answer: boolean) {
  const confirm = vi.fn<(message?: string) => boolean>(() => answer);
  vi.stubGlobal("confirm", confirm);
  const root = createRootRoute();
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: "/", component: () => <p>Home page</p> }),
      createRoute({
        getParentRoute: () => root,
        path: "/matches/$matchId/$workspace",
        component: MatchPage,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: ["/matches/match-1/label"] }),
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  await screen.findByText("Loading Match…");
  reportSaveStatus(EDITOR, status);
  await act(async () => {
    void router.navigate({ to: "/" });
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  return confirm;
}

it("stays on Label ball when the operator keeps their refused edits", async () => {
  const confirm = await leaveLabelBall({ state: "refused", error: "no" }, false);
  expect(confirm).toHaveBeenCalledOnce();
  expect(screen.getByText("Loading Match…")).toBeTruthy();
});

it("leaves Label ball once the operator agrees to lose refused edits", async () => {
  const confirm = await leaveLabelBall({ state: "refused", error: "no" }, true);
  expect(confirm).toHaveBeenCalledOnce();
  expect(screen.getByText("Home page")).toBeTruthy();
});

it("leaves Label ball without asking when no edit was refused", async () => {
  const confirm = await leaveLabelBall({ state: "saved" }, false);
  expect(confirm).not.toHaveBeenCalled();
  expect(screen.getByText("Home page")).toBeTruthy();
});
