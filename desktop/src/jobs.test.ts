import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  fetchActiveJobs,
  formatRunningJobsDialog,
  formatUnsavedChangesDialog,
  sanitizeSaveReason,
  type BackgroundJob,
} from "./jobs.js";

function startMockServer(
  handler: http.RequestListener,
): Promise<{ readonly server: http.Server; readonly port: number }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => reject(new Error("Expected TCP address")));
        return;
      }
      resolve({ server, port: address.port });
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

describe("fetchActiveJobs", () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop();
      if (server !== undefined) {
        await closeServer(server);
      }
    }
  });

  it("parses active jobs and enriches match names from /api/matches", async () => {
    const requests: string[] = [];
    const { server, port } = await startMockServer((req, res) => {
      requests.push(req.url ?? "");
      if (req.url === "/api/jobs") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify([
            {
              kind: "footage",
              match_id: "m-1",
              label: "Downloading footage",
              state: "running",
            },
            {
              kind: "player_tracking",
              match_id: "m-2",
              label: "Player tracking (120-480)",
              state: "queued",
            },
            {
              kind: "invalid_kind",
              match_id: "m-3",
              label: "Ignored",
              state: "running",
            },
          ]),
        );
        return;
      }
      if (req.url === "/api/matches") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify([
            {
              id: "m-1",
              team_a: ["Anna Bright", "Ben Johns"],
              team_b: ["Eve Park", "Sam Lee"],
            },
            {
              id: "m-2",
              team_a: ["A"],
              team_b: ["B"],
            },
          ]),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(server);

    const result = await fetchActiveJobs({ port });

    expect(requests).toEqual(["/api/jobs", "/api/matches"]);
    expect(result).toEqual({
      kind: "ok",
      jobs: [
        {
          kind: "footage",
          matchId: "m-1",
          label: "Downloading footage",
          state: "running",
        },
        {
          kind: "player_tracking",
          matchId: "m-2",
          label: "Player tracking (120-480)",
          state: "queued",
        },
      ],
      matchNames: new Map([
        ["m-1", "Anna Bright / Ben Johns vs Eve Park / Sam Lee"],
        ["m-2", "A vs B"],
      ]),
    });
  });

  it("skips /api/matches when there are no active jobs", async () => {
    const requests: string[] = [];
    const { server, port } = await startMockServer((req, res) => {
      requests.push(req.url ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end("[]");
    });
    servers.push(server);

    const result = await fetchActiveJobs({ port });

    expect(requests).toEqual(["/api/jobs"]);
    expect(result).toEqual({ kind: "ok", jobs: [], matchNames: new Map() });
  });

  it("returns active jobs with an empty match map when /api/matches fails or times out", async () => {
    const { server, port } = await startMockServer((req, res) => {
      if (req.url === "/api/jobs") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify([
            {
              kind: "camera_motion",
              match_id: "m-1",
              label: "Camera motion",
              state: "running",
            },
          ]),
        );
        return;
      }
      if (req.url === "/api/matches") {
        res.writeHead(500);
        res.end("boom");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(server);

    const result = await fetchActiveJobs({ port });

    expect(result).toEqual({
      kind: "ok",
      jobs: [
        {
          kind: "camera_motion",
          matchId: "m-1",
          label: "Camera motion",
          state: "running",
        },
      ],
      matchNames: new Map(),
    });
  });

  it("returns unreachable on HTTP error, invalid JSON, non-array payload, timeout, or closed port", async () => {
    const statusServer = await startMockServer((_req, res) => {
      res.writeHead(503);
      res.end();
    });
    servers.push(statusServer.server);
    await expect(fetchActiveJobs({ port: statusServer.port })).resolves.toEqual({
      kind: "unreachable",
    });

    const badJsonServer = await startMockServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{not valid json");
    });
    servers.push(badJsonServer.server);
    await expect(fetchActiveJobs({ port: badJsonServer.port })).resolves.toEqual({
      kind: "unreachable",
    });

    const nonArrayServer = await startMockServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jobs: [] }));
    });
    servers.push(nonArrayServer.server);
    await expect(fetchActiveJobs({ port: nonArrayServer.port })).resolves.toEqual({
      kind: "unreachable",
    });

    const hangingServer = await startMockServer(() => {});
    servers.push(hangingServer.server);
    const start = Date.now();
    await expect(fetchActiveJobs({ port: hangingServer.port, timeoutMs: 120 })).resolves.toEqual({
      kind: "unreachable",
    });
    expect(Date.now() - start).toBeLessThan(1_000);

    const truncatedServer = await startMockServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-length": "1000" });
      res.write('[{"kind":');
      res.socket?.destroy();
    });
    servers.push(truncatedServer.server);
    const truncatedStart = Date.now();
    await expect(
      fetchActiveJobs({ port: truncatedServer.port, timeoutMs: 2_000 }),
    ).resolves.toEqual({ kind: "unreachable" });
    expect(Date.now() - truncatedStart).toBeLessThan(1_000);

    await closeServer(statusServer.server);
    await expect(fetchActiveJobs({ port: statusServer.port, timeoutMs: 200 })).resolves.toEqual({
      kind: "unreachable",
    });
  });
});

describe("formatRunningJobsDialog", () => {
  const matchNames = new Map<string, string>([
    ["m-1", "Anna Bright / Ben Johns vs Eve Park / Sam Lee"],
    ["m-2", "Alex Kim / Pat Chen vs Jordan Fox / Riley Wu"],
  ]);

  it("formats a single footage download with resume guidance and match name", () => {
    const jobs: readonly BackgroundJob[] = [
      {
        kind: "footage",
        matchId: "m-1",
        label: "Downloading footage",
        state: "running",
      },
    ];

    expect(formatRunningJobsDialog(jobs, matchNames)).toEqual({
      title: "Background work in progress",
      message: "Downloading footage for Anna Bright / Ben Johns vs Eve Park / Sam Lee…",
      detail: "Quitting cancels it; downloads resume next time.",
      confirmLabel: "Quit anyway",
      cancelLabel: "Cancel",
    });
  });

  it("formats a single queued footage conversion without download resume guidance", () => {
    const jobs: readonly BackgroundJob[] = [
      {
        kind: "footage",
        matchId: "m-1",
        label: "Convert footage",
        state: "queued",
      },
    ];

    expect(formatRunningJobsDialog(jobs, matchNames)).toEqual({
      title: "Background work in progress",
      message: "Convert footage for Anna Bright / Ben Johns vs Eve Park / Sam Lee (queued)",
      detail: "Quitting cancels it.",
      confirmLabel: "Quit anyway",
      cancelLabel: "Cancel",
    });
  });

  it("formats camera motion and player tracking jobs without match name when unavailable", () => {
    const cameraJob: readonly BackgroundJob[] = [
      {
        kind: "camera_motion",
        matchId: "unknown",
        label: "Camera motion",
        state: "running",
      },
    ];
    expect(formatRunningJobsDialog(cameraJob)).toEqual({
      title: "Background work in progress",
      message: "Camera motion…",
      detail: "Quitting cancels it.",
      confirmLabel: "Quit anyway",
      cancelLabel: "Cancel",
    });

    const trackingJob: readonly BackgroundJob[] = [
      {
        kind: "player_tracking",
        matchId: "m-2",
        label: "Player tracking (120-480)",
        state: "queued",
      },
    ];
    expect(formatRunningJobsDialog(trackingJob, matchNames)).toEqual({
      title: "Background work in progress",
      message:
        "Player tracking (120-480) for Alex Kim / Pat Chen vs Jordan Fox / Riley Wu (queued)",
      detail: "Quitting cancels it.",
      confirmLabel: "Quit anyway",
      cancelLabel: "Cancel",
    });
  });

  it("formats multiple jobs with bullets and plural download guidance when any is a download", () => {
    const jobsWithDownload: readonly BackgroundJob[] = [
      {
        kind: "footage",
        matchId: "m-1",
        label: "Downloading footage",
        state: "running",
      },
      {
        kind: "player_tracking",
        matchId: "m-2",
        label: "Player tracking (0-300)",
        state: "queued",
      },
    ];

    expect(formatRunningJobsDialog(jobsWithDownload, matchNames)).toEqual({
      title: "Background work in progress",
      message: "2 background jobs are active.",
      detail: [
        "- Downloading footage for Anna Bright / Ben Johns vs Eve Park / Sam Lee…",
        "- Player tracking (0-300) for Alex Kim / Pat Chen vs Jordan Fox / Riley Wu (queued)",
        "",
        "Quitting cancels them; downloads resume next time.",
      ].join("\n"),
      confirmLabel: "Quit anyway",
      cancelLabel: "Cancel",
    });

    const nonDownloadJobs: readonly BackgroundJob[] = [
      {
        kind: "camera_motion",
        matchId: "m-1",
        label: "Camera motion",
        state: "running",
      },
      {
        kind: "player_tracking",
        matchId: "unknown",
        label: "Player tracking (0-300)",
        state: "queued",
      },
    ];

    expect(formatRunningJobsDialog(nonDownloadJobs, matchNames)).toEqual({
      title: "Background work in progress",
      message: "2 background jobs are active.",
      detail: [
        "- Camera motion for Anna Bright / Ben Johns vs Eve Park / Sam Lee…",
        "- Player tracking (0-300) (queued)",
        "",
        "Quitting cancels them.",
      ].join("\n"),
      confirmLabel: "Quit anyway",
      cancelLabel: "Cancel",
    });
  });
});

describe("sanitizeSaveReason and formatUnsavedChangesDialog", () => {
  it("normalizes whitespace and control characters and caps length at 300 characters", () => {
    expect(sanitizeSaveReason(null)).toBeNull();
    expect(sanitizeSaveReason(42)).toBeNull();
    expect(sanitizeSaveReason("  \n\t\r\x00 ")).toBeNull();
    expect(sanitizeSaveReason("  503\tService\n\x07Unavailable  ")).toBe("503 Service Unavailable");

    const longReason = "a".repeat(350);
    const sanitized = sanitizeSaveReason(longReason);
    expect(sanitized).not.toBeNull();
    expect(sanitized?.length).toBeLessThanOrEqual(300);
    expect(sanitized?.endsWith("…")).toBe(true);
  });

  it("formats unsaved changes dialog with and without a save failure reason", () => {
    expect(formatUnsavedChangesDialog("503 Service Unavailable")).toEqual({
      title: "Unsaved changes",
      message: "Some changes aren't saved: 503 Service Unavailable",
      detail: "Quitting now will lose changes that have not been saved.",
      confirmLabel: "Quit anyway",
      cancelLabel: "Cancel",
    });

    expect(formatUnsavedChangesDialog(null)).toEqual({
      title: "Unsaved changes",
      message: "Some changes aren't saved.",
      detail: "Quitting now will lose changes that have not been saved.",
      confirmLabel: "Quit anyway",
      cancelLabel: "Cancel",
    });

    expect(formatUnsavedChangesDialog("   \n  ")).toEqual({
      title: "Unsaved changes",
      message: "Some changes aren't saved.",
      detail: "Quitting now will lose changes that have not been saved.",
      confirmLabel: "Quit anyway",
      cancelLabel: "Cancel",
    });
  });
});
