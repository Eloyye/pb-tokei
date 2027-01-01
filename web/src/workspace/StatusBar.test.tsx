// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import type { CameraMotionOut, PlayerTrackingOut } from "../api/client";
import { STALE_MATCH_MESSAGE } from "../api/client";
import { type DerivedJob, type DerivedWorkInputs, derivedJobs } from "../lib/derivedWork";
import type { SaveStatus } from "../lib/saveQueue";
import { StatusBar } from "./StatusBar";

type StatusMatch = ComponentProps<typeof StatusBar>["match"];
const match: StatusMatch = {
  id: "match",
  video_status: "not_converted",
  franchise_position: null,
  annotation_mode: "gold",
  assisted_ratio_budget: 0.25,
  broadcast_seconds: 3600,
  operator_time: {
    active_seconds: 900,
    calibrate_seconds: 240,
    annotate_seconds: 600,
    review_seconds: 60,
  },
};

function renderBar(
  overrides: Partial<StatusMatch> = {},
  workspace: ComponentProps<typeof StatusBar>["workspace"] = "annotate",
  extra: Partial<
    Pick<
      ComponentProps<typeof StatusBar>,
      "issueCounts" | "onNextIssue" | "derivedJobs" | "saveStatus"
    >
  > = {},
) {
  const { saveStatus = { state: "saved" }, derivedJobs: initialJobs = [], ...rest } = extra;
  const bar = (status: SaveStatus, jobs: DerivedJob[]) => (
    <QueryClientProvider client={queryClient}>
      <StatusBar
        match={{ ...match, ...overrides }}
        workspace={workspace}
        message="Calibrate"
        saveStatus={status}
        derivedJobs={jobs}
        {...rest}
      />
    </QueryClientProvider>
  );
  const queryClient = new QueryClient();
  const { rerender } = render(bar(saveStatus, initialJobs));
  return (status: SaveStatus, jobs: DerivedJob[]) => rerender(bar(status, jobs));
}

afterEach(cleanup);

it("shows the stale-workspace reload message and Reload button when refused", () => {
  renderBar({}, "annotate", {
    saveStatus: { state: "refused", error: STALE_MATCH_MESSAGE },
  });
  expect(screen.getByRole("status").textContent).toContain(`Save refused: ${STALE_MATCH_MESSAGE}`);
  expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
});

it("warns on Game 4 when one Franchise already won Games 1-3", () => {
  renderBar();
  expect(screen.queryByText(/won Games 1-3/)).toBeNull();
  cleanup();
  renderBar({ swept_by: "Dallas Flash" });
  expect(
    screen.getByText("⚠ Dallas Flash won Games 1-3: Game 4 is not played at 3-0"),
  ).toBeTruthy();
});

const indicator = () => screen.getByRole("button", { name: /^Updat/ });

describe("derived work in the StatusBar", () => {
  it("is up to date when nothing is pending, and hidden while saving", () => {
    const update = renderBar();
    expect(screen.getByText("Up to date")).toBeTruthy();
    update({ state: "saving" }, [{ kind: "positions", state: "running", progress: null }]);
    expect(screen.getByText("Saving…")).toBeTruthy();
    expect(screen.queryByText(/Up to date|Updating/)).toBeNull();
  });

  it("shows the first running job with or without progress", () => {
    const update = renderBar({}, "annotate", {
      derivedJobs: [{ kind: "camera-motion", state: "running", progress: { done: 3, total: 12 } }],
    });
    expect(indicator().textContent).toBe("Updating: Camera Motion (3/12)…");
    update({ state: "saved" }, [{ kind: "positions", state: "running", progress: null }]);
    expect(indicator().textContent).toBe("Updating: positions…");
  });

  it("lists each job in a popup that closes on Escape", () => {
    const onRetry = vi.fn<() => void>();
    renderBar({}, "review", {
      derivedJobs: [
        { kind: "calibration-fits", state: "running", progress: null },
        { kind: "camera-motion", state: "running", progress: { done: 1, total: 4 } },
        { kind: "positions", state: "failed", error: "court solve failed", onRetry },
      ],
    });
    expect(indicator().textContent).toBe("Update failed: positions");
    expect(indicator().getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(indicator());
    expect(indicator().getAttribute("aria-expanded")).toBe("true");
    const rows = screen.getAllByRole("listitem").map((row) => row.textContent);
    expect(rows).toEqual([
      "Calibration fits…",
      "Camera Motion1/4",
      "positions failed: court solve failedRetry",
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledOnce();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Derived work" })).toBeNull();
  });

  it("closes the popup on a click outside it", () => {
    renderBar({}, "annotate", {
      derivedJobs: [{ kind: "positions", state: "running", progress: null }],
    });
    fireEvent.click(indicator());
    expect(screen.getByRole("dialog", { name: "Derived work" })).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("dialog", { name: "Derived work" })).toBeNull();
  });

  const MOTION: CameraMotionOut = {
    status: "ready",
    error: null,
    progress: 100,
    queue: [],
    spans: [],
    total_spans: 4,
    tracked_spans: 4,
    unmapped_ranges: [],
  };
  const STATUS: PlayerTrackingOut = {
    status: "ready",
    error: null,
    device: "mps",
    progress: 100,
    tracked_segments: 1,
    total_segments: 1,
    opposite_end_flip_y_ft: 2,
    solve: { state: "idle", solved_segments: 12, total_segments: 12, error: null },
    ball_event_spans: [],
    ball_model: "wasb-sbdt/pickleball-v1",
    ball_model_warning: null,
    ball_spans: [],
    spans: [],
    queue: [],
  };
  const jobs = ({
    motion = {},
    solve = {},
    windowSolve = "idle",
  }: {
    motion?: Partial<CameraMotionOut>;
    solve?: Partial<PlayerTrackingOut["solve"]>;
    windowSolve?: DerivedWorkInputs["playerTracking"]["windowSolve"];
  }) =>
    derivedJobs({
      fits: { refreshing: false, error: null, retry: () => {} },
      cameraMotion: { motion: { ...MOTION, ...motion }, retryMotion: () => {} },
      playerTracking: {
        status: { ...STATUS, solve: { ...STATUS.solve, ...solve } },
        windowSolve,
        retrySolve: () => {},
      },
    });

  it("follows an anchor edit from Saving to Up to date", () => {
    const update = renderBar({}, "calibrate", { saveStatus: { state: "saving" } });
    expect(screen.getByText("Saving…")).toBeTruthy();
    update({ state: "saved" }, jobs({ windowSolve: "solving" }));
    expect(indicator().textContent).toBe("Updating: positions…");
    update({ state: "saved" }, jobs({ solve: { state: "solving", solved_segments: 3 } }));
    expect(indicator().textContent).toBe("Updating: positions (3/12)…");
    update({ state: "saved" }, jobs({}));
    expect(screen.getByText("Up to date")).toBeTruthy();
  });

  it("follows a Landmark edit through Camera Motion, then positions", () => {
    const update = renderBar({}, "calibrate", { saveStatus: { state: "saving" } });
    update({ state: "saved" }, jobs({ motion: { status: "tracking", tracked_spans: 1 } }));
    expect(indicator().textContent).toBe("Updating: Camera Motion (1/4)…");
    update({ state: "saved" }, jobs({ windowSolve: "solving" }));
    expect(indicator().textContent).toBe("Updating: positions…");
    update({ state: "saved" }, jobs({}));
    expect(screen.getByText("Up to date")).toBeTruthy();
  });
});

describe("operator time in the StatusBar", () => {
  it("shows persisted time and broadcast length while footage is offline", () => {
    renderBar();
    const active = screen.getByText("Active 15:00");
    expect(active.classList.contains("idle")).toBe(true);
    expect(active.title).toBe("Calibrate 4:00 · Annotate 10:00 · Review 1:00 (paused — idle)");
    const ratio = screen.getByText("Ratio 0.25");
    expect(ratio.title).toContain("broadcast minutes (1:00:00)");
    expect(ratio.classList.contains("within-budget")).toBe(false);
    expect(screen.getByText("Saved")).toBeTruthy();
  });

  it("shows the budget in Review at the limit", () => {
    renderBar({}, "review");
    const ratio = screen.getByText("Ratio 0.25 / 0.25");
    expect(ratio.classList.contains("within-budget")).toBe(true);
    expect(ratio.title).toContain("Assisted budget 0.25");
  });

  it("shows amber above the Assisted budget in Calibrate", () => {
    renderBar({ annotation_mode: "assisted", broadcast_seconds: 3000 }, "calibrate");
    expect(screen.getByText("Ratio 0.30 / 0.25").classList.contains("over-budget")).toBe(true);
  });

  it("uses the budget supplied by the API for its label and color", () => {
    renderBar(
      { annotation_mode: "assisted", broadcast_seconds: 3000, assisted_ratio_budget: 0.33 },
      "calibrate",
    );
    expect(screen.getByText("Ratio 0.30 / 0.33").classList.contains("within-budget")).toBe(true);
  });

  it("shows a neutral unknown ratio when broadcast length is absent", () => {
    renderBar({ broadcast_seconds: null, annotation_mode: "assisted" });
    const ratio = screen.getByText("Ratio —");
    expect(ratio.classList.contains("within-budget")).toBe(false);
    expect(ratio.classList.contains("over-budget")).toBe(false);
  });

  it("shows a known zero ratio", () => {
    renderBar({
      operator_time: {
        active_seconds: 0,
        calibrate_seconds: 0,
        annotate_seconds: 0,
        review_seconds: 0,
      },
    });
    expect(screen.getByText("Active 0:00")).toBeTruthy();
    expect(screen.getByText("Ratio 0.00")).toBeTruthy();
  });
});

describe("rule check counts in the StatusBar", () => {
  it("shows clickable red and amber counts in Annotate and Review", () => {
    const onNextIssue = vi.fn<() => void>();
    renderBar({}, "annotate", { issueCounts: { red: 2, amber: 3 }, onNextIssue });
    const button = screen.getByRole("button", { name: /● 2.*● 3.*issues/ });
    expect(button.querySelector(".sb-red")?.textContent).toBe("● 2");
    expect(button.querySelector(".sb-amber")?.textContent).toBe("● 3");
    fireEvent.click(button);
    expect(onNextIssue).toHaveBeenCalledTimes(1);
  });

  it("shows 'No issues' with a done mark when both counts are zero and singular 'issue' for 1", () => {
    renderBar({}, "review", { issueCounts: { red: 0, amber: 0 } });
    const noIssues = screen.getByRole("button", { name: "No issues" });
    expect(noIssues.querySelector(".status-mark.done")).toBeTruthy();
    cleanup();
    renderBar({}, "annotate", { issueCounts: { red: 1, amber: 0 } });
    const oneIssue = screen.getByRole("button", { name: /● 1\s*issue$/ });
    expect(oneIssue.querySelector(".status-mark.done")).toBeNull();
  });

  it("omits rule check counts in Calibrate", () => {
    renderBar({}, "calibrate", { issueCounts: { red: 2, amber: 1 } });
    expect(screen.queryByText(/issues/)).toBeNull();
  });
});

describe("StatusMark glyphs in the StatusBar", () => {
  it.each([
    [{ state: "saved" } as SaveStatus, "done"],
    [{ state: "saving" } as SaveStatus, "running"],
    [{ state: "retrying", error: "network down" } as SaveStatus, "failed"],
    [{ state: "refused", error: STALE_MATCH_MESSAGE } as SaveStatus, "failed"],
  ])("renders a decorative %s mark beside save state %j", (saveStatus, expectedKind) => {
    const { container } = render(
      <QueryClientProvider client={new QueryClient()}>
        <StatusBar
          match={match}
          workspace="annotate"
          message="Annotate"
          saveStatus={saveStatus}
          derivedJobs={[]}
        />
      </QueryClientProvider>,
    );
    const saveOutput = container.querySelector(".save-state")!;
    expect(saveOutput.querySelector(`.status-mark.${expectedKind}`)).toBeTruthy();
  });

  it("renders decorative marks on Up to date, the derived-work button, and popup rows", () => {
    const update = renderBar();
    expect(document.querySelector(".derived-work .status-mark.done")).toBeTruthy();

    update({ state: "saved" }, [
      { kind: "camera-motion", state: "running", progress: { done: 2, total: 5 } },
      { kind: "positions", state: "failed", error: "boom", onRetry: () => {} },
    ]);
    expect(indicator().querySelector(".status-mark.failed")).toBeTruthy();

    fireEvent.click(indicator());
    const items = screen.getAllByRole("listitem");
    expect(items[0]!.querySelector(".status-mark.running")).toBeTruthy();
    expect(items[1]!.querySelector(".status-mark.failed")).toBeTruthy();

    update({ state: "saved" }, [
      { kind: "camera-motion", state: "running", progress: { done: 2, total: 5 } },
    ]);
    expect(indicator().querySelector(".status-mark.running")).toBeTruthy();
  });
});
