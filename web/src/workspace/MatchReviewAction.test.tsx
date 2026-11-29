// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError, markMatchReviewed } from "../api/client";
import { newRally } from "../lib/rallyLog";
import { MatchReviewAction } from "./MatchReviewAction";

type Client = typeof import("../api/client");
vi.mock("../api/client", async (importOriginal) => ({
  ...(await importOriginal<Client>()),
  markMatchReviewed: vi.fn<Client["markMatchReviewed"]>(),
}));

type ReviewProps = ComponentProps<typeof MatchReviewAction>;
const ready: ReviewProps = {
  match: {
    id: "match",
    video_status: "ready",
    total_segments: 1,
    mapped_segments: 1,
    tracked_segments: 1,
    reviewed: false,
  },
  games: [
    {
      number: 1,
      start_frame: null,
      end_frame: null,
      rallies: [{ ...newRally(1, 100), status: "done" }],
    },
  ],
  saved: true,
};
const unfinished: ReviewProps["games"] = [
  { number: 1, start_frame: null, end_frame: null, rallies: [newRally(1, 100)] },
];

function renderReview(overrides: Partial<ReviewProps> = {}) {
  const queryClient = new QueryClient();
  return render(<MatchReviewAction {...ready} {...overrides} />, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });
}

function confirmButton() {
  return screen.getByRole<HTMLButtonElement>("button", { name: "Mark Match reviewed" });
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it.each([
  ["a Rally is unfinished", { games: unfinished }],
  ["there are no Rallies", { games: [] }],
  [
    "Calibrate is not done",
    { match: { ...ready.match, total_segments: 0, mapped_segments: 0, tracked_segments: 0 } },
  ],
  [
    "a Play Segment is not tracked",
    { match: { ...ready.match, total_segments: 2, mapped_segments: 2, tracked_segments: 1 } },
  ],
  [
    "a Play Segment is not mapped",
    { match: { ...ready.match, total_segments: 2, mapped_segments: 1, tracked_segments: 2 } },
  ],
  ["the video is offline", { match: { ...ready.match, video_status: "not_converted" } }],
  ["edits are still saving", { saved: false }],
] satisfies [string, Partial<ReviewProps>][])(
  "disables Review confirmation when %s",
  (_condition, props) => {
    renderReview(props);
    expect(confirmButton().disabled).toBe(true);
  },
);

it("reports a stale Rally snapshot returned by the server", async () => {
  vi.mocked(markMatchReviewed).mockRejectedValueOnce(
    new ApiError(409, "The Rallies changed. Reload the Match before marking it reviewed."),
  );
  renderReview();
  fireEvent.click(confirmButton());
  expect((await screen.findByRole("alert")).textContent).toContain(
    "The Rallies changed. Reload the Match",
  );
});

it("brings the disabled confirmation back when a Rally is reopened", () => {
  const reviewed = { ...ready.match, reviewed: true };
  const { rerender } = renderReview({ match: reviewed });
  expect(screen.getByText("Match reviewed")).toBeTruthy();
  rerender(<MatchReviewAction match={reviewed} games={unfinished} saved={false} />);
  expect(screen.queryByText("Match reviewed")).toBeNull();
  expect(confirmButton().disabled).toBe(true);
});
