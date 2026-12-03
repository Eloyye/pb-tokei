import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { fetchActiveJobs } from "./jobs.js";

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
