// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Match, type MatchDetail } from "../api/client";
import { matchStage, primaryAction } from "./homeModel";
import { MatchList } from "./MatchList";

type Client = typeof import("../api/client");

vi.mock("../api/client", async (importOriginal) => ({
  ...(await importOriginal<Client>()),
  getMatch: vi.fn<Client["getMatch"]>(),
  listMatches: vi.fn<Client["listMatches"]>(),
  updateMatch: vi.fn<Client["updateMatch"]>(),
}));

import { getMatch, listMatches, updateMatch } from "../api/client";

function makeMatch(id: string, overrides: Partial<Match> = {}): Match {
  return {
    id,
    date: "2026-04-12",
    tournament_id: "t-1",
    tournament: "PPA Atlanta Open 2026",
    team_a: ["Anna Bright", "Ben Johns"],
    team_b: ["Cara Lee", "Dan Kim"],
    discipline: "mixed_doubles",
    franchise_a: null,
    franchise_b: null,
    franchise_position: null,
    annotation_mode: "gold",
    assisted_ratio_budget: 0.25,
    broadcast_seconds: null,
    operator_time: {
      active_seconds: 0,
      calibrate_seconds: 0,
      annotate_seconds: 0,
      review_seconds: 0,
    },
    operator_time_ratio: null,
    video_status: "none",
    footage_job: null,
    done_rallies: 0,
    total_rallies: 0,
    in_progress_rallies: 0,
    total_segments: 0,
    mapped_segments: 0,
    tracked_segments: 0,
    reviewed: false,
    last_worked_at: null,
    ...overrides,
  };
}

function makeMatchDetail(match: Match, overrides: Partial<MatchDetail> = {}): MatchDetail {
  return {
    ...match,
    gold_set: false,
    fix_command: null,
    source_url: null,
    original_present: false,
    footage_dir: "/data/footage",
    source_video_path: null,
    video_frames: null,
    games: [],
    tour: "ppa",
    rulebook: "ppa-2026",
    rules: null,
    franchise_match_id: null,
    positions: [],
    franchise_a_id: null,
    franchise_b_id: null,
    team_a_id: "team-a",
    team_b_id: "team-b",
    players: [
      {
        id: "a1",
        name: match.team_a[0]!,
        handedness: "right",
        gender: "female",
        team_id: "team-a",
        team: "a",
      },
      {
        id: "a2",
        name: match.team_a[1]!,
        handedness: "right",
        gender: "male",
        team_id: "team-a",
        team: "a",
      },
      {
        id: "b1",
        name: match.team_b[0]!,
        handedness: "left",
        gender: "female",
        team_id: "team-b",
        team: "b",
      },
      {
        id: "b2",
        name: match.team_b[1]!,
        handedness: "right",
        gender: "male",
        team_id: "team-b",
        team: "b",
      },
    ],
    ...overrides,
  };
}

function renderList() {
  const rootRoute = createRootRoute();
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: MatchList,
  });
  const editRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/matches/$matchId/edit",
    component: () => <div>Edit Match</div>,
  });
  const newRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/matches/new",
    component: () => <div>New Match</div>,
  });
  const matchRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/matches/$matchId/$workspace",
    validateSearch: (search): { resume?: true } => (search.resume === true ? { resume: true } : {}),
    component: () => <div>Match</div>,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute, newRoute, editRoute, matchRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

function mockMatches(matches: Match[]) {
  vi.mocked(listMatches).mockResolvedValue(matches);
  vi.mocked(getMatch).mockImplementation(async (id) =>
    makeMatchDetail(matches.find((match) => match.id === id)!),
  );
}

function matchRow(player: string) {
  return within(screen.getByRole("region", { name: /^Matches/ })).getByRole("button", {
    name: new RegExp(player),
  });
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const calibrated = { total_segments: 14, mapped_segments: 14, tracked_segments: 14 } as const;
const ready = { video_status: "ready", ...calibrated } as const;
const complete = { done_rallies: 2, total_rallies: 2 };
const working = { total_rallies: 2, in_progress_rallies: 1 };

describe("Match Stage", () => {
  it.each([
    [{ ...complete, ...calibrated }, "video", "Fetch video", "annotate"],
    [{ video_status: "not_converted" }, "video", "Convert video", "annotate"],
    [{ ...complete, video_status: "ready" }, "calibrate", "Calibrate", "calibrate"],
    [{ ...ready, ...complete, mapped_segments: 9 }, "calibrate", "Calibrate", "calibrate"],
    [{ ...ready, ...complete, tracked_segments: 10 }, "calibrate", "Calibrate", "calibrate"],
    [ready, "annotate", "Annotate", "annotate"],
    [{ ...ready, total_rallies: 2 }, "annotate", "Annotate", "annotate"],
    [{ ...ready, ...working }, "annotate", "Resume", "annotate"],
    [{ ...ready, ...complete }, "done", "Report", "report"],
    [{ ...ready, ...complete, annotation_mode: "assisted" }, "review", "Review", "review"],
    [
      { ...ready, ...complete, annotation_mode: "assisted", reviewed: true },
      "done",
      "Report",
      "report",
    ],
  ] satisfies [Partial<Match>, string, string, string][])(
    "uses recorded progress for %j → %s",
    (fields, stage, label, workspace) => {
      const match = makeMatch("m", fields);
      expect(matchStage(match)).toBe(stage);
      expect(primaryAction({ match, stage: matchStage(match) })).toMatchObject({
        label,
        workspace,
      });
    },
  );
});

it("shows gender symbols with accessible labels and tooltips in the Players card", async () => {
  const match = makeMatch("match", { discipline: null });
  const detail = makeMatchDetail(match);
  detail.players[2]!.gender = null;
  mockMatches([match]);
  vi.mocked(getMatch).mockResolvedValueOnce(detail);
  renderList();

  const cases = [
    ["Anna Bright", "Female", "♀"],
    ["Ben Johns", "Male", "♂"],
    ["Cara Lee", "Gender unknown", "?"],
    ["Dan Kim", "Male", "♂"],
  ] as const;
  for (const [name, label, symbol] of cases) {
    const playerName = await screen.findByText(name);
    const row = playerName.closest("li");
    expect(row).not.toBeNull();
    const badge = within(row!).getByRole("img", { name: label });
    expect(badge.textContent).toBe(symbol);
    expect(badge.getAttribute("title")).toBe(label);
  }
  const matchList = within(screen.getByRole("region", { name: /^Matches/ }));
  expect(matchList.queryAllByText(/^[♂♀?]$/)).toHaveLength(0);
});

it("defaults to the latest unfinished work and links to the first unfinished Rally in order", async () => {
  const newest = makeMatch("new", { team_a: ["New One", "New Two"], date: "2026-04-30" });
  const done = makeMatch("done", { ...ready, ...complete, last_worked_at: "2026-05-03T12:00:00Z" });
  const resume = makeMatch("resume", {
    ...ready,
    team_a: ["Resume One", "Resume Two"],
    done_rallies: 2,
    total_rallies: 4,
    in_progress_rallies: 1,
    last_worked_at: "2026-05-02T12:00:00Z",
  });
  mockMatches([newest, done, resume]);
  vi.mocked(getMatch).mockResolvedValueOnce(
    makeMatchDetail(resume, {
      games: [
        { number: 1, rallies: [{ number: 1, status: "done", start_frame: 0 }] },
        {
          number: 2,
          rallies: [
            { number: 1, status: "done", start_frame: 600 },
            { number: 2, status: "empty", start_frame: 1200 },
            { number: 3, status: "in_progress", start_frame: 1800 },
          ],
        },
      ],
    }),
  );
  const router = renderList();

  expect(await screen.findByText("Continue where you left off")).toBeTruthy();
  expect(matchRow("Resume One").getAttribute("aria-pressed")).toBe("true");
  expect(within(matchRow("Resume One")).getByTitle("Continue Match")).toBeTruthy();
  const primary = await screen.findByRole("link", { name: "Resume · G2 R2" });
  expect(primary.getAttribute("href")).toBe("/matches/resume/annotate?resume=true");
  expect(screen.getByText("· frame 1200")).toBeTruthy();
  expect(screen.getByTitle("G2 R2 · Not started · Resume")).toBeTruthy();
  expect(screen.getByTitle("G2 R3 · In progress")).toBeTruthy();
  const video = screen
    .getByRole("link", { name: "Open Resume from the preview" })
    .querySelector("video");
  expect(video?.getAttribute("src")).toMatch(/\/matches\/resume\/video.*#t=20\.008$/);

  fireEvent.keyDown(document.body, { key: "Enter" });
  await waitFor(() =>
    expect(router.state.location.href).toBe("/matches/resume/annotate?resume=true"),
  );
});

it("selects the newest Match for the Report when all Matches are Done", async () => {
  mockMatches([
    makeMatch("first", { ...ready, ...complete }),
    makeMatch("second", { ...ready, ...complete }),
  ]);
  renderList();
  expect((await screen.findByRole("link", { name: "Report" })).getAttribute("href")).toBe(
    "/matches/first/report",
  );
  expect(screen.queryByText("Continue where you left off")).toBeNull();
});

it("groups Tournament ranges and navigates the visible rows with J, K and the arrows", async () => {
  mockMatches([
    makeMatch("first", { team_a: ["First One", "First Two"], date: "2026-04-30" }),
    makeMatch("third", {
      team_a: ["Third One", "Third Two"],
      date: "2026-04-25",
      tournament_id: "t-2",
      tournament: "Chicago",
    }),
    makeMatch("second", { team_a: ["Second One", "Second Two"], date: "2026-04-23" }),
  ]);
  renderList();
  expect(await screen.findByText("2026-04-23 – 2026-04-30")).toBeTruthy();
  expect(matchRow("First One").getAttribute("aria-pressed")).toBe("true");
  fireEvent.keyDown(document.body, { key: "j" });
  expect(matchRow("Second One").getAttribute("aria-pressed")).toBe("true");
  fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
  expect(document.activeElement).toBe(matchRow("Third One"));
  fireEvent.keyDown(document.activeElement!, { key: "k" });
  expect(document.activeElement).toBe(matchRow("Second One"));
  fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
  expect(document.activeElement).toBe(matchRow("First One"));
});

it("focuses the name filter and leaves it with Enter or Escape without opening a Match", async () => {
  mockMatches([
    makeMatch("first", { date: "2026-04-13" }),
    makeMatch("target", {
      team_a: ["Kim Rose", "Jules Blue"],
      franchise_a: "Harbor Hawks",
      franchise_b: "Comets",
    }),
  ]);
  const router = renderList();
  const filter = await screen.findByRole<HTMLInputElement>("searchbox", { name: "Filter Matches" });
  fireEvent.keyDown(document.body, { key: "/" });
  expect(document.activeElement).toBe(filter);
  fireEvent.change(filter, { target: { value: "atlanta HARBOR Kim" } });
  expect(matchRow("Kim Rose").getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByText("2026-04-12 – 2026-04-13")).toBeTruthy();
  for (const key of ["j", "e", "r", "n", "6"]) fireEvent.keyDown(filter, { key });
  fireEvent.keyDown(filter, { key: "Enter" });
  expect(document.activeElement).toBe(matchRow("Kim Rose"));
  expect(router.state.location.pathname).toBe("/");
  fireEvent.keyDown(document.activeElement!, { key: "/" });
  fireEvent.keyDown(filter, { key: "Escape" });
  expect(document.activeElement).toBe(matchRow("Kim Rose"));
  expect(filter.value).toBe("atlanta HARBOR Kim");
  expect(router.state.location.pathname).toBe("/");
});

it("uses 1–6 to filter by Stage with counts from the name filter", async () => {
  mockMatches([
    makeMatch("video", { team_a: ["A Video", "Partner"] }),
    makeMatch("calibrate", { team_a: ["B Calibrate", "Partner"], video_status: "ready" }),
    makeMatch("annotate", { team_a: ["C Annotate", "Partner"], ...ready }),
    makeMatch("review", {
      team_a: ["D Review", "Partner"],
      ...ready,
      ...complete,
      annotation_mode: "assisted",
    }),
    makeMatch("done", { team_a: ["E Done", "Partner"], ...ready, ...complete }),
  ]);
  renderList();
  const chips = await screen.findByRole("group", { name: "Filter by Match Stage" });
  const labels = ["All 5", "Needs video 1", "Calibrate 1", "Annotate 1", "Review 1", "Done 1"];
  for (const [index, label] of labels.entries()) {
    fireEvent.keyDown(document.body, { key: String(index + 1) });
    expect(within(chips).getByRole("button", { name: label }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(document.querySelectorAll("[data-home-match]")).toHaveLength(index === 0 ? 5 : 1);
  }
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "E Done" } });
  expect(within(chips).getByRole("button", { name: "All 1" })).toBeTruthy();
  expect(within(chips).getByRole("button", { name: "Needs video 0" })).toBeTruthy();
});

it.each([
  ["e", "/matches/m/edit"],
  ["r", "/matches/m/report"],
  ["n", "/matches/new"],
])("opens %s without a mouse", async (key, path) => {
  mockMatches([makeMatch("m")]);
  const router = renderList();
  await screen.findByText("Continue where you left off");
  fireEvent.keyDown(document.body, { key });
  await waitFor(() => expect(router.state.location.pathname).toBe(path));
});

it("shows footage placeholders, progress, and the terminal equivalent", async () => {
  const match = makeMatch("fetch");
  mockMatches([
    match,
    makeMatch("convert", { team_a: ["Convert One", "Partner"], video_status: "not_converted" }),
    makeMatch("queued", {
      team_a: ["Queued One", "Partner"],
      footage_job: { state: "queued", queue_position: 2, percent: null },
    }),
    makeMatch("downloading", {
      team_a: ["Download One", "Partner"],
      footage_job: { state: "downloading", queue_position: null, percent: 42.4 },
    }),
    makeMatch("converting", {
      team_a: ["Converting One", "Partner"],
      video_status: "not_converted",
      footage_job: { state: "converting", queue_position: null, percent: 75 },
    }),
    makeMatch("error", {
      team_a: ["Failed One", "Partner"],
      footage_job: { state: "error", queue_position: null, percent: null },
    }),
  ]);
  vi.mocked(getMatch).mockResolvedValueOnce(
    makeMatchDetail(match, { fix_command: "pb-tokei download <url> --match fetch" }),
  );
  const router = renderList();
  expect(await screen.findByText("pb-tokei download <url> --match fetch")).toBeTruthy();
  expect(screen.getByText("NO VIDEO", { exact: true })).toBeTruthy();
  expect(screen.getByRole("link", { name: "Fetch video" }).getAttribute("href")).toBe(
    "/matches/fetch/annotate",
  );

  fireEvent.click(matchRow("Convert One"));
  expect(screen.getByText("NOT CONVERTED", { exact: true })).toBeTruthy();
  expect(screen.getByRole("link", { name: "Convert video" }).getAttribute("href")).toBe(
    "/matches/convert/annotate",
  );
  for (const [name, label] of [
    ["Queued One", "Queued (2)"],
    ["Download One", "Downloading 42%"],
    ["Converting One", "Converting 75%"],
  ] as const) {
    fireEvent.click(matchRow(name));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: label }).disabled).toBe(true);
    expect(screen.getByRole("progressbar", { name: label })).toBeTruthy();
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(router.state.location.pathname).toBe("/");
  }
  fireEvent.click(matchRow("Failed One"));
  expect(screen.getByText("Fetch failed")).toBeTruthy();
  expect(
    screen.getByRole("link", { name: "Open Retry fetch from the preview" }).getAttribute("href"),
  ).toBe("/matches/error/annotate");
});

it("shows Match details and the mode-specific Operator Time Ratio", async () => {
  mockMatches([
    makeMatch("assisted", {
      annotation_mode: "assisted",
      ...ready,
      operator_time: {
        active_seconds: 900,
        calibrate_seconds: 240,
        annotate_seconds: 600,
        review_seconds: 60,
      },
      operator_time_ratio: 0.25,
      broadcast_seconds: 3600,
    }),
    makeMatch("gold", { team_a: ["Gold Player", "Partner"], ...ready, discipline: "mens_doubles" }),
  ]);
  renderList();
  expect(await screen.findByTitle("left-handed")).toBeTruthy();
  expect(screen.getByText("Mixed Doubles")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Operator time 15:00" })).toBeTruthy();
  expect(
    screen.getByRole("heading", { name: "Ratio 0.25" }).querySelector(".within-budget"),
  ).toBeTruthy();
  expect(screen.getByText("1:00:00")).toBeTruthy();
  fireEvent.click(matchRow("Gold Player"));
  expect(screen.getByText("Men's Doubles")).toBeTruthy();
  expect(screen.getByText("No budget (Gold)")).toBeTruthy();
});

it("shows a Franchise Match Game's Position in its row and details", async () => {
  mockMatches([
    makeMatch("game-3", {
      team_a: ["Ben Johns", "Anna Bright"],
      franchise_a: "Dallas Flash",
      franchise_b: "Miami Pickleball Club",
      franchise_position: 3,
    }),
  ]);
  renderList();
  const row = await screen.findByRole("button", { name: /^Game 3 · Mixed Doubles · Ben Johns/ });
  expect(within(row).getByTitle("Game 3 · Mixed Doubles").textContent).toBe("G3");
  expect(
    screen.getByText("Game 3 · Mixed Doubles · Dallas Flash vs Miami Pickleball Club"),
  ).toBeTruthy();
});

it("shows Calibrate's mapped and tracked Play Segments in the Pipeline", async () => {
  mockMatches([makeMatch("m", { ...ready, tracked_segments: 10 })]);
  renderList();
  const step = (await screen.findByText("14/14 mapped · 10/14 tracked")).closest("li")!;
  expect(step.textContent).toContain("Calibrate");
  expect(step.getAttribute("data-state")).toBe("next");
});

it("offers New Match when the Rally Log has no Matches", async () => {
  mockMatches([]);
  renderList();
  expect((await screen.findByRole("link", { name: "New Match" })).getAttribute("href")).toBe(
    "/matches/new",
  );
  expect(screen.getByText("No Matches yet.")).toBeTruthy();
  expect(getMatch).not.toHaveBeenCalled();
});

describe("Match date in the detail pane", () => {
  const dateLabel = "Date for Anna Bright / Ben Johns vs Cara Lee / Dan Kim";

  async function openDate() {
    fireEvent.click(await screen.findByRole("button", { name: dateLabel }));
    return screen.getByLabelText<HTMLInputElement>(dateLabel);
  }

  it("saves immediately, reorders the groups, and keeps the selected Match", async () => {
    const older = makeMatch("old", {
      team_a: ["Alex One", "Avery Two"],
      date: "2026-04-10",
      tournament: "Older Open",
    });
    const undated = makeMatch("undated", {
      date: null,
      tournament: "Undated Open",
      tournament_id: "t-2",
    });
    const updated = { ...undated, date: "2026-05-01" };
    mockMatches([older, undated]);
    vi.mocked(listMatches)
      .mockResolvedValueOnce([older, undated])
      .mockResolvedValueOnce([updated, older]);
    vi.mocked(updateMatch).mockResolvedValue(makeMatchDetail(updated));
    renderList();
    await screen.findByText("Continue where you left off");
    fireEvent.click(matchRow("Anna Bright"));
    expect(screen.getByRole("button", { name: dateLabel }).textContent).toBe("—");

    const input = await openDate();
    fireEvent.change(input, { target: { value: "2026-05-01" } });
    await waitFor(() =>
      expect(updateMatch).toHaveBeenCalledWith(
        "undated",
        { date: "2026-05-01" },
        { rallyLog: null },
      ),
    );
    fireEvent.blur(input);
    const list = screen.getByRole("region", { name: /^Matches/ });
    await waitFor(() =>
      expect(
        within(list)
          .getAllByRole("heading", { level: 2 })
          .map((heading) => heading.textContent),
      ).toEqual(["Undated Open2026-05-01", "Older Open2026-04-10"]),
    );
    expect(screen.getByRole("button", { name: dateLabel }).textContent).toBe("2026-05-01");
  });

  it("leaves the original date when cleared or partially entered", async () => {
    mockMatches([makeMatch("m")]);
    renderList();
    const input = await openDate();
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.change(input, { target: { value: "0002-04-12" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(updateMatch).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: dateLabel }).textContent).toBe("2026-04-12");
  });

  it("shows a failed save and clears the error on retry", async () => {
    const match = makeMatch("m", { date: null });
    const updated = { ...match, date: "2026-04-18" };
    mockMatches([match]);
    vi.mocked(listMatches).mockResolvedValueOnce([match]).mockResolvedValueOnce([updated]);
    vi.mocked(updateMatch)
      .mockRejectedValueOnce(new ApiError(503, "Rally Log unavailable"))
      .mockResolvedValueOnce(makeMatchDetail(updated));
    renderList();

    const input = await openDate();
    fireEvent.change(input, { target: { value: "2026-04-18" } });
    expect((await screen.findByRole("alert")).textContent).toBe("Rally Log unavailable");
    expect(input.value).toBe("");
    fireEvent.blur(input);
    expect(screen.getByRole("button", { name: dateLabel }).textContent).toBe("—");

    const retry = await openDate();
    fireEvent.change(retry, { target: { value: "2026-04-18" } });
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    fireEvent.blur(retry);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: dateLabel }).textContent).toBe("2026-04-18"),
    );
  });
});
