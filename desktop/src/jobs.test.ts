import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { fetchActiveJobs, setJobsPaused } from "./jobs.js";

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

  it("parses active jobs and skips malformed ones", async () => {
    const { server, port } = await startMockServer((_req, res) => {
      const job = { match_id: "m-1", label: "Camera Motion", state: "running" };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify([
          { ...job, kind: "camera_motion", progress: 52.7, starts_over: true },
          { ...job, kind: "footage", state: "queued", progress: null, starts_over: false },
          { ...job, kind: "invalid_kind", progress: null, starts_over: false },
          { ...job, kind: "footage", progress: "52", starts_over: true },
          { ...job, kind: "footage", progress: 52 },
        ]),
      );
    });
    servers.push(server);

    await expect(fetchActiveJobs({ port })).resolves.toEqual({
      kind: "ok",
      jobs: [
        { kind: "camera_motion", state: "running", progress: 52.7, startsOver: true },
        { kind: "footage", state: "queued", progress: null, startsOver: false },
      ],
    });
  });

  it("pauses the queues with a same-origin write and returns the jobs", async () => {
    let received: unknown;
    const { server, port } = await startMockServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => {
        body += chunk.toString("utf8");
      });
      req.on("end", () => {
        const { origin, "content-type": contentType } = req.headers;
        received = { method: req.method, url: req.url, origin, contentType, body };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          '[{"kind":"player_tracking","state":"running","progress":null,"starts_over":true}]',
        );
      });
    });
    servers.push(server);

    await expect(setJobsPaused({ port, paused: true })).resolves.toEqual({
      kind: "ok",
      jobs: [{ kind: "player_tracking", state: "running", progress: null, startsOver: true }],
    });
    expect(received).toEqual({
      method: "PUT",
      url: "/api/jobs/paused",
      origin: `http://127.0.0.1:${port}`,
      contentType: "application/json",
      body: '{"paused":true}',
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
