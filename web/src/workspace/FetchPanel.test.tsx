// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FootageJobOut, MatchDetail } from "../api/client";
import { deriveFetchView, FetchPanel } from "./FetchPanel";

type Client = typeof import("../api/client");

vi.mock("../api/client", async (importOriginal) => ({
  ...(await importOriginal<Client>()),
  getMatchFootage: vi.fn<Client["getMatchFootage"]>(),
  fetchMatchFootage: vi.fn<Client["fetchMatchFootage"]>(),
  cancelMatchFootage: vi.fn<Client["cancelMatchFootage"]>(),
}));

import { cancelMatchFootage, fetchMatchFootage, getMatchFootage } from "../api/client";

const MATCH_ID = "0b1c0c55-1f43-4a87-9d2a-2a1f6c0f7f3e";
const SAMPLE_URL = "https://www.youtube.com/watch?v=abc123";

const stylesCss = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), "../styles.css"),
  "utf8",
);

function makeMatch(overrides: Partial<MatchDetail> = {}): MatchDetail {
  return {
    id: MATCH_ID,
    date: "2026-04-12",
    tournament: "PPA Atlanta Open 2026",
    team_a: ["Anna Bright", "Ben Johns"],
    team_b: ["Cara Lee", "Dan Kim"],
    discipline: "mixed_doubles",
    franchise_a: null,
    franchise_b: null,
    franchise_position: null,
    video_status: "none",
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
    footage_job: null,
    done_rallies: 0,
    total_rallies: 0,
    games: [],
    total_segments: 0,
    mapped_segments: 0,
    tracked_segments: 0,
    in_progress_rallies: 0,
    last_worked_at: null,
    reviewed: false,
    gold_set: false,
    fix_command: `pb-tokei download <url> --match ${MATCH_ID} --db /data/log.duckdb`,
    source_url: null,
    original_present: false,
    footage_dir: "/data/footage",
    source_video_path: null,
    video_frames: null,
    tournament_id: "t-1",
    tour: "ppa",
    rulebook: "ppa-2026",
    rules: null,
    franchise_match_id: null,
    positions: [],
    franchise_a_id: null,
    franchise_b_id: null,
    team_a_id: "11111111-1111-1111-1111-111111111111",
    team_b_id: "22222222-2222-2222-2222-222222222222",
    players: [
      {
        id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1",
        name: "Anna Bright",
        handedness: "right",
        gender: "female",
        team_id: "11111111-1111-1111-1111-111111111111",
        team: "a",
      },
      {
        id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2",
        name: "Ben Johns",
        handedness: "right",
        gender: "male",
        team_id: "11111111-1111-1111-1111-111111111111",
        team: "a",
      },
      {
        id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb1",
        name: "Cara Lee",
        handedness: "left",
        gender: "female",
        team_id: "22222222-2222-2222-2222-222222222222",
        team: "b",
      },
      {
        id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb2",
        name: "Dan Kim",
        handedness: "right",
        gender: "male",
        team_id: "22222222-2222-2222-2222-222222222222",
        team: "b",
      },
    ],
    ...overrides,
  };
}

function makeJob(overrides: Partial<FootageJobOut> = {}): FootageJobOut {
  return {
    state: "idle",
    queue_position: null,
    percent: null,
    speed: null,
    eta: null,
    error: null,
    hint: null,
    stderr_tail: null,
    cookies_from_browser: null,
    ...overrides,
  };
}

function renderPanel(match: MatchDetail = makeMatch()) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
  const result = render(
    <QueryClientProvider client={queryClient}>
      <FetchPanel match={match} />
    </QueryClientProvider>,
  );
  return { ...result, queryClient, invalidateSpy };
}

function getStep(step: "download" | "convert"): HTMLElement {
  const el = document.querySelector<HTMLElement>(`li.fetch-step[data-step="${step}"]`);
  if (!el) throw new Error(`Missing step element: ${step}`);
  return el;
}

beforeEach(() => {
  vi.mocked(getMatchFootage).mockResolvedValue(makeJob());
  vi.mocked(fetchMatchFootage).mockResolvedValue(makeJob({ state: "queued", queue_position: 1 }));
  vi.mocked(cancelMatchFootage).mockResolvedValue(makeJob({ state: "idle" }));
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("FetchPanel", () => {
  it("renders not-started state with pending steps, pre-filled URL, remembered cookies/profile, and submits on click", async () => {
    vi.mocked(getMatchFootage).mockResolvedValue(
      makeJob({ cookies_from_browser: "chrome:Profile 1" }),
    );
    renderPanel(makeMatch({ source_url: SAMPLE_URL }));

    const card = screen.getByRole("region", { name: "Footage" });
    expect(card).toBeTruthy();

    const downloadStep = getStep("download");
    const convertStep = getStep("convert");
    expect(downloadStep.dataset.status).toBe("pending");
    expect(convertStep.dataset.status).toBe("pending");
    expect(within(downloadStep).getByRole("img", { name: "Download not started" })).toBeTruthy();
    expect(within(convertStep).getByRole("img", { name: "Convert not started" })).toBeTruthy();

    const urlInput = screen.getByLabelText<HTMLInputElement>("Video URL");
    expect(urlInput.value).toBe(SAMPLE_URL);

    await waitFor(() => {
      expect(screen.getByLabelText<HTMLSelectElement>("Cookies from").value).toBe("chrome");
    });
    expect(screen.getByLabelText<HTMLInputElement>("Profile (optional)").value).toBe("Profile 1");

    const submitBtn = screen.getByRole<HTMLButtonElement>("button", {
      name: "Download and convert",
    });
    expect(submitBtn.type).toBe("submit");
    expect(submitBtn.disabled).toBe(false);

    fireEvent.click(submitBtn);
    await waitFor(() =>
      expect(fetchMatchFootage).toHaveBeenCalledWith(MATCH_ID, {
        url: SAMPLE_URL,
        cookies_from_browser: "chrome:Profile 1",
      }),
    );
  });

  it("supports custom remembered browser, Enter-key form submit, and disables submit when URL is blank", async () => {
    vi.mocked(getMatchFootage).mockResolvedValue(makeJob({ cookies_from_browser: "vivaldi:Work" }));
    renderPanel(makeMatch({ source_url: null }));

    const submitBtn = screen.getByRole<HTMLButtonElement>("button", {
      name: "Download and convert",
    });
    expect(submitBtn.disabled).toBe(true);

    await waitFor(() => {
      expect(screen.getByLabelText<HTMLSelectElement>("Cookies from").value).toBe("vivaldi");
    });
    expect(screen.getByLabelText<HTMLInputElement>("Profile (optional)").value).toBe("Work");

    const urlInput = screen.getByLabelText<HTMLInputElement>("Video URL");
    fireEvent.change(urlInput, { target: { value: `  ${SAMPLE_URL}  ` } });
    expect(submitBtn.disabled).toBe(false);

    fireEvent.submit(urlInput.closest("form")!);
    await waitFor(() =>
      expect(fetchMatchFootage).toHaveBeenCalledWith(MATCH_ID, {
        url: SAMPLE_URL,
        cookies_from_browser: "vivaldi:Work",
      }),
    );
  });

  it("renders Download done, Convert pending, and Convert button when original footage is already on disk", async () => {
    renderPanel(
      makeMatch({
        video_status: "not_converted",
        original_present: true,
        source_url: SAMPLE_URL,
        fix_command: "pb-tokei convert /data/footage/abc123.mkv",
      }),
    );

    const downloadStep = getStep("download");
    const convertStep = getStep("convert");
    expect(downloadStep.dataset.status).toBe("done");
    expect(convertStep.dataset.status).toBe("pending");
    expect(within(downloadStep).getByRole("img", { name: "Download complete" })).toBeTruthy();
    expect(within(convertStep).getByRole("img", { name: "Convert not started" })).toBeTruthy();

    expect(screen.queryByLabelText("Video URL")).toBeNull();
    const convertBtn = await screen.findByRole("button", { name: "Convert" });
    fireEvent.click(convertBtn);

    await waitFor(() => expect(fetchMatchFootage).toHaveBeenCalledWith(MATCH_ID, {}));
  });

  it("renders download-queued state with queue position, indeterminate bar under Download, and Cancel", async () => {
    vi.mocked(getMatchFootage).mockResolvedValue(makeJob({ state: "queued", queue_position: 2 }));
    renderPanel();

    const downloadStep = getStep("download");
    const convertStep = getStep("convert");
    await waitFor(() => {
      expect(downloadStep.dataset.status).toBe("running");
    });
    expect(convertStep.dataset.status).toBe("pending");
    expect(within(downloadStep).getByRole("img", { name: "Download queued" })).toBeTruthy();
    expect(within(downloadStep).getByText("Queued (2)")).toBeTruthy();

    const bar = within(downloadStep).getByRole("progressbar", { name: "Download queued" });
    expect(bar.getAttribute("value")).toBeNull();
    expect(within(convertStep).queryByRole("progressbar")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(cancelMatchFootage).toHaveBeenCalledWith(MATCH_ID));
  });

  it("renders convert-only-queued state with indeterminate bar under Convert", async () => {
    vi.mocked(getMatchFootage).mockResolvedValue(makeJob({ state: "queued", queue_position: 3 }));
    renderPanel(makeMatch({ video_status: "not_converted", original_present: true }));

    const downloadStep = getStep("download");
    const convertStep = getStep("convert");
    await waitFor(() => {
      expect(convertStep.dataset.status).toBe("running");
    });
    expect(downloadStep.dataset.status).toBe("done");
    expect(within(downloadStep).getByRole("img", { name: "Download complete" })).toBeTruthy();
    expect(within(convertStep).getByRole("img", { name: "Convert queued" })).toBeTruthy();
    expect(within(convertStep).getByText("Queued (3)")).toBeTruthy();

    const bar = within(convertStep).getByRole("progressbar", { name: "Convert queued" });
    expect(bar.getAttribute("value")).toBeNull();
    expect(within(downloadStep).queryByRole("progressbar")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(cancelMatchFootage).toHaveBeenCalledWith(MATCH_ID));
  });

  it("renders downloading progress with determinate bar, percent, speed/ETA under Download, and Cancel", async () => {
    vi.mocked(getMatchFootage).mockResolvedValue(
      makeJob({ state: "downloading", percent: 42.4, speed: "5.23MiB/s", eta: "00:42" }),
    );
    renderPanel(makeMatch({ source_url: SAMPLE_URL }));

    const downloadStep = getStep("download");
    const convertStep = getStep("convert");
    await waitFor(() => {
      expect(downloadStep.dataset.status).toBe("running");
    });
    expect(convertStep.dataset.status).toBe("pending");
    expect(within(downloadStep).getByRole("img", { name: "Downloading" })).toBeTruthy();
    expect(within(downloadStep).getByText("42%")).toBeTruthy();
    expect(within(downloadStep).getByText("5.23MiB/s · ETA 00:42")).toBeTruthy();

    const bar = within(downloadStep).getByRole("progressbar", { name: "Downloading footage" });
    expect(bar.getAttribute("value")).toBe("42.4");
    expect(within(convertStep).queryByRole("progressbar")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(cancelMatchFootage).toHaveBeenCalledWith(MATCH_ID));
  });

  it("renders converting progress with Download done and determinate bar under Convert", async () => {
    vi.mocked(getMatchFootage).mockResolvedValue(makeJob({ state: "converting", percent: 42 }));
    renderPanel();

    const downloadStep = getStep("download");
    const convertStep = getStep("convert");
    await waitFor(() => {
      expect(convertStep.dataset.status).toBe("running");
    });
    expect(downloadStep.dataset.status).toBe("done");
    expect(within(downloadStep).getByRole("img", { name: "Download complete" })).toBeTruthy();
    expect(within(convertStep).getByRole("img", { name: "Converting" })).toBeTruthy();
    expect(within(convertStep).getByText("42%")).toBeTruthy();

    const bar = within(convertStep).getByRole("progressbar", { name: "Converting footage" });
    expect(bar.getAttribute("value")).toBe("42");
    expect(within(downloadStep).queryByRole("progressbar")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(cancelMatchFootage).toHaveBeenCalledWith(MATCH_ID));
  });

  it("renders download failure inside Download step with hint link, stderr, editable form, and Retry download", async () => {
    vi.mocked(getMatchFootage).mockResolvedValue(
      makeJob({
        state: "error",
        error: "yt-dlp is not installed or not on PATH",
        hint: "Install yt-dlp (https://github.com/yt-dlp/yt-dlp#installation) and ensure it is on PATH.",
        stderr_tail: "FileNotFoundError: yt-dlp",
        requested_url: SAMPLE_URL,
      }),
    );
    renderPanel();

    const downloadStep = getStep("download");
    const convertStep = getStep("convert");

    const alert = await within(downloadStep).findByRole("alert");
    expect(downloadStep.dataset.status).toBe("failed");
    expect(convertStep.dataset.status).toBe("pending");
    expect(within(downloadStep).getByRole("img", { name: "Download failed" })).toBeTruthy();
    expect(within(convertStep).queryByRole("alert")).toBeNull();

    expect(alert.textContent).toContain("yt-dlp is not installed");
    const link = within(downloadStep).getByRole("link", {
      name: "https://github.com/yt-dlp/yt-dlp#installation",
    });
    expect(link.getAttribute("href")).toBe("https://github.com/yt-dlp/yt-dlp#installation");
    expect(within(downloadStep).getByText("Raw output (stderr)")).toBeTruthy();
    expect(within(downloadStep).getByText("FileNotFoundError: yt-dlp")).toBeTruthy();

    const urlInput = screen.getByLabelText<HTMLInputElement>("Video URL");
    expect(urlInput.value).toBe(SAMPLE_URL);
    fireEvent.change(urlInput, { target: { value: "https://www.youtube.com/watch?v=retry999" } });

    fireEvent.click(screen.getByRole("button", { name: "Retry download" }));
    await waitFor(() =>
      expect(fetchMatchFootage).toHaveBeenCalledWith(MATCH_ID, {
        url: "https://www.youtube.com/watch?v=retry999",
        cookies_from_browser: null,
      }),
    );
  });

  it("renders convert failure inside Convert step when original_present is true on load", async () => {
    vi.mocked(getMatchFootage).mockResolvedValue(
      makeJob({
        state: "error",
        error: "ffmpeg exited with code 1",
        stderr_tail: "Invalid data found when processing input",
      }),
    );
    renderPanel(makeMatch({ video_status: "not_converted", original_present: true }));

    const downloadStep = getStep("download");
    const convertStep = getStep("convert");

    const alert = await within(convertStep).findByRole("alert");
    expect(downloadStep.dataset.status).toBe("done");
    expect(convertStep.dataset.status).toBe("failed");
    expect(within(downloadStep).getByRole("img", { name: "Download complete" })).toBeTruthy();
    expect(within(convertStep).getByRole("img", { name: "Convert failed" })).toBeTruthy();
    expect(within(downloadStep).queryByRole("alert")).toBeNull();
    expect(alert.textContent).toContain("ffmpeg exited with code 1");
    expect(screen.queryByLabelText("Video URL")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Retry convert" }));
    await waitFor(() => expect(fetchMatchFootage).toHaveBeenCalledWith(MATCH_ID, {}));
  });

  it("renders convert failure inside Convert step when transitioning live from converting to error", async () => {
    vi.mocked(getMatchFootage).mockResolvedValue(makeJob({ state: "converting", percent: 75 }));
    const { queryClient } = renderPanel(
      makeMatch({ video_status: "none", original_present: false }),
    );

    const convertStep = getStep("convert");
    await waitFor(() => {
      expect(convertStep.dataset.status).toBe("running");
    });

    queryClient.setQueryData(
      ["matches", MATCH_ID, "footage"],
      makeJob({ state: "error", error: "ffmpeg crashed mid-encode" }),
    );

    const downloadStep = getStep("download");
    const alert = await within(convertStep).findByRole("alert");
    expect(downloadStep.dataset.status).toBe("done");
    expect(convertStep.dataset.status).toBe("failed");
    expect(within(downloadStep).queryByRole("alert")).toBeNull();
    expect(alert.textContent).toContain("ffmpeg crashed mid-encode");

    fireEvent.click(screen.getByRole("button", { name: "Retry convert" }));
    await waitFor(() => expect(fetchMatchFootage).toHaveBeenCalledWith(MATCH_ID, {}));
  });

  it("shows request error inside the appropriate step when fetch mutation rejects", async () => {
    vi.mocked(fetchMatchFootage).mockRejectedValueOnce(new Error("Network offline"));
    renderPanel(makeMatch({ source_url: SAMPLE_URL }));

    fireEvent.click(screen.getByRole("button", { name: "Download and convert" }));

    const downloadStep = getStep("download");
    const convertStep = getStep("convert");
    const alert = await within(downloadStep).findByRole("alert");
    expect(alert.textContent).toContain("Network offline");
    expect(within(convertStep).queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Retry download" })).toBeTruthy();

    cleanup();

    vi.mocked(fetchMatchFootage).mockRejectedValueOnce(new Error("Disk full"));
    renderPanel(makeMatch({ video_status: "not_converted", original_present: true }));

    fireEvent.click(screen.getByRole("button", { name: "Convert" }));

    const convertStep2 = getStep("convert");
    const downloadStep2 = getStep("download");
    const alert2 = await within(convertStep2).findByRole("alert");
    expect(alert2.textContent).toContain("Disk full");
    expect(within(downloadStep2).queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Retry convert" })).toBeTruthy();
  });

  it("renders both steps done with no primary or cancel action when video_status is ready", async () => {
    renderPanel(makeMatch({ video_status: "ready", original_present: true }));

    const downloadStep = getStep("download");
    const convertStep = getStep("convert");
    expect(downloadStep.dataset.status).toBe("done");
    expect(convertStep.dataset.status).toBe("done");
    expect(within(downloadStep).getByRole("img", { name: "Download complete" })).toBeTruthy();
    expect(within(convertStep).getByRole("img", { name: "Convert complete" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Download|Convert|Cancel|Retry/ })).toBeNull();
  });

  it("folds the CLI command closed by default, expands on click, copies to clipboard, and hides again", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const fixCommand = `pb-tokei download <url> --match ${MATCH_ID}`;
    renderPanel(makeMatch({ fix_command: fixCommand }));

    const toggle = screen.getByRole("button", { name: /CLI command/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("Show command");
    expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.textContent).toContain("Hide command");
    expect(screen.getByText(fixCommand)).toBeTruthy();

    const copyBtn = screen.getByRole("button", { name: "Copy" });
    fireEvent.click(copyBtn);

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledExactlyOnceWith(fixCommand);
      expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy();
    });

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: /Copy|Copied/ })).toBeNull();
  });

  it("handles clipboard rejection without throwing and omits the CLI fold when fix_command is null", async () => {
    const writeText = vi
      .fn<(text: string) => Promise<void>>()
      .mockRejectedValue(new Error("Permission denied"));
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    renderPanel(makeMatch({ fix_command: "pb-tokei download <url>" }));
    fireEvent.click(screen.getByRole("button", { name: /CLI command/ }));
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledOnce();
    });
    expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();

    cleanup();

    renderPanel(makeMatch({ fix_command: null }));
    expect(screen.queryByRole("button", { name: /CLI command/ })).toBeNull();
  });

  it("rechecks the Match when a job can have finished before the Workspace's first poll", async () => {
    const { invalidateSpy } = renderPanel();

    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["matches", MATCH_ID], exact: true });
    });
  });

  it("invalidates Match queries on downloading -> converting and active -> idle transitions", async () => {
    vi.mocked(getMatchFootage).mockResolvedValue(makeJob({ state: "downloading", percent: 50 }));
    const { queryClient, invalidateSpy } = renderPanel();

    await waitFor(() => {
      expect(getStep("download").dataset.status).toBe("running");
    });
    invalidateSpy.mockClear();

    queryClient.setQueryData(
      ["matches", MATCH_ID, "footage"],
      makeJob({ state: "converting", percent: 10 }),
    );

    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["matches", MATCH_ID], exact: true });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["matches"], exact: true });
    });
    invalidateSpy.mockClear();

    queryClient.setQueryData(["matches", MATCH_ID, "footage"], makeJob({ state: "idle" }));

    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["matches", MATCH_ID], exact: true });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["matches"], exact: true });
    });
  });

  it("uses only CSS custom properties for colours in .fetch-* rules", () => {
    const uncommented = stylesCss.replace(/\/\*[\s\S]*?\*\//g, "");
    const fetchRules = Array.from(
      uncommented.matchAll(/([^{}@]+)\{([^{}]*)\}/g),
      ([, selector = "", body = ""]) => ({ selector: selector.trim(), body }),
    ).filter(({ selector }) =>
      selector.split(",").some((part) => part.trim().startsWith(".fetch-")),
    );

    expect(fetchRules.length).toBeGreaterThan(0);

    const hardCodedColour =
      /#[0-9a-fA-F]{3,8}\b|\b(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklch|oklab|color)\s*\(/i;
    const colourProp =
      /^(?:color|background(?:-color)?|border(?:-(?:top|right|bottom|left))?-color|accent-color|fill|stroke)$/;
    const allowedBareValues = /^(?:none|transparent|currentcolor|inherit)$/i;
    const violations: string[] = [];
    for (const { selector, body } of fetchRules) {
      if (hardCodedColour.test(body)) {
        violations.push(selector);
        continue;
      }
      for (const decl of body.split(";")) {
        const colon = decl.indexOf(":");
        if (colon === -1) continue;
        const prop = decl.slice(0, colon).trim().toLowerCase();
        const val = decl.slice(colon + 1).trim();
        if (colourProp.test(prop) && !val.includes("var(--") && !allowedBareValues.test(val)) {
          violations.push(`${selector} (${prop}: ${val})`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("shows cancel failure alert outside both steps while keeping Download running and Cancel offered", async () => {
    vi.mocked(getMatchFootage).mockResolvedValue(
      makeJob({ state: "downloading", percent: 30, requested_url: SAMPLE_URL }),
    );
    vi.mocked(cancelMatchFootage).mockRejectedValueOnce(new Error("Cancel failed"));
    renderPanel();

    const downloadStep = getStep("download");
    const convertStep = getStep("convert");
    await waitFor(() => {
      expect(downloadStep.dataset.status).toBe("running");
    });

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Cancel failed");
    expect(within(downloadStep).queryByRole("alert")).toBeNull();
    expect(within(convertStep).queryByRole("alert")).toBeNull();
    expect(downloadStep.dataset.status).toBe("running");
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
  });

  it("shows Cancelling… while cancel is pending and preserves the URL on cancel success", async () => {
    vi.mocked(getMatchFootage).mockResolvedValue(
      makeJob({ state: "downloading", percent: 55, requested_url: SAMPLE_URL }),
    );
    let resolveCancel!: (job: FootageJobOut) => void;
    vi.mocked(cancelMatchFootage).mockImplementationOnce(
      () =>
        new Promise<FootageJobOut>((done) => {
          resolveCancel = done;
        }),
    );
    renderPanel(makeMatch({ source_url: null }));

    await waitFor(() => {
      expect(getStep("download").dataset.status).toBe("running");
    });

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    const cancellingBtn = await screen.findByRole<HTMLButtonElement>("button", {
      name: "Cancelling…",
    });
    expect(cancellingBtn.disabled).toBe(true);

    vi.mocked(getMatchFootage).mockResolvedValue(makeJob({ state: "idle", requested_url: null }));
    resolveCancel(makeJob({ state: "idle", requested_url: null }));

    const urlInput = await screen.findByLabelText<HTMLInputElement>("Video URL");
    expect(urlInput.value).toBe(SAMPLE_URL);
    expect(getStep("download").dataset.status).toBe("pending");
    expect(screen.getByRole("button", { name: "Download and convert" })).toBeTruthy();
  });

  it("resets remembered converting phase on queued so a later error files under Download", async () => {
    vi.mocked(getMatchFootage).mockResolvedValue(makeJob({ state: "converting", percent: 60 }));
    const { queryClient } = renderPanel(
      makeMatch({ video_status: "none", original_present: false, source_url: SAMPLE_URL }),
    );

    await waitFor(() => {
      expect(getStep("convert").dataset.status).toBe("running");
    });

    queryClient.setQueryData(
      ["matches", MATCH_ID, "footage"],
      makeJob({ state: "error", error: "ffmpeg failed" }),
    );
    expect(await within(getStep("convert")).findByRole("alert")).toBeTruthy();

    queryClient.setQueryData(
      ["matches", MATCH_ID, "footage"],
      makeJob({ state: "queued", queue_position: 1 }),
    );
    await waitFor(() => {
      expect(getStep("download").dataset.status).toBe("running");
    });

    queryClient.setQueryData(
      ["matches", MATCH_ID, "footage"],
      makeJob({ state: "error", error: "yt-dlp failed" }),
    );
    const downloadStep = getStep("download");
    const convertStep = getStep("convert");
    const alert = await within(downloadStep).findByRole("alert");
    expect(alert.textContent).toContain("yt-dlp failed");
    expect(within(convertStep).queryByRole("alert")).toBeNull();
    expect(screen.getByLabelText("Video URL")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry download" })).toBeTruthy();
  });

  it("resets Copied back to Copy after the feedback timer elapses", async () => {
    vi.useFakeTimers();
    try {
      const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText },
        configurable: true,
      });

      renderPanel(makeMatch({ fix_command: "pb-tokei download <url>" }));
      fireEvent.click(screen.getByRole("button", { name: /CLI command/ }));
      fireEvent.click(screen.getByRole("button", { name: "Copy" }));

      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy();

      act(() => {
        vi.advanceTimersByTime(1800);
      });
      expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("pauses the running StatusMark spinner under prefers-reduced-motion", () => {
    expect(stylesCss).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*\.status-mark\.running\s+svg\s*\{[^}]*animation:\s*none;/,
    );
  });
});

describe("deriveFetchView", () => {
  it("clamps running percentages into [0, 100]", () => {
    const low = deriveFetchView({
      videoStatus: "none",
      originalPresent: false,
      job: makeJob({ state: "downloading", percent: -12 }),
      requestError: null,
      lastActivePhase: null,
    });
    expect(low.download).toMatchObject({ kind: "running", percent: 0, detail: "0%" });

    const high = deriveFetchView({
      videoStatus: "not_converted",
      originalPresent: true,
      job: makeJob({ state: "converting", percent: 145 }),
      requestError: null,
      lastActivePhase: null,
    });
    expect(high.convert).toMatchObject({ kind: "running", percent: 100, detail: "100%" });
  });

  it("falls back to a generic error message when job.error is null and suppresses hint/stderr on requestError", () => {
    const fallback = deriveFetchView({
      videoStatus: "none",
      originalPresent: false,
      job: makeJob({ state: "error", error: null }),
      requestError: null,
      lastActivePhase: null,
    });
    expect(fallback.download).toMatchObject({ kind: "failed", error: "Footage fetch failed." });

    const reqErr = deriveFetchView({
      videoStatus: "none",
      originalPresent: false,
      job: makeJob({
        state: "error",
        error: "Server error",
        hint: "Some hint",
        stderr_tail: "stderr output",
      }),
      requestError: "Network timeout",
      lastActivePhase: null,
    });
    expect(reqErr.download).toMatchObject({
      kind: "failed",
      error: "Network timeout",
      hint: null,
      stderrTail: null,
    });
  });
});
