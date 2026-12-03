import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ALREADY_RUNNING_DIFFERENT_DB_MESSAGE, checkSecondInstanceDb } from "./singleInstance.js";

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

describe("checkSecondInstanceDb", () => {
  const servers: http.Server[] = [];
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-tokei-single-instance-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop();
      if (server !== undefined) {
        await closeServer(server);
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("returns focus_only without querying the backend when requestedDbPath is null", async () => {
    const action = await checkSecondInstanceDb({ requestedDbPath: null, port: 1 });
    expect(action).toEqual({ kind: "focus_only" });
  });

  it("returns focus_only when the running backend serves the same Rally Log (including symlinks)", async () => {
    const dir = makeTempDir();
    const realDb = path.join(dir, "season.duckdb");
    const symlinkDb = path.join(dir, "current.duckdb");
    fs.writeFileSync(realDb, "");
    fs.symlinkSync(realDb, symlinkDb);

    const { server, port } = await startMockServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ path: realDb, recent: [] }));
    });
    servers.push(server);

    await expect(checkSecondInstanceDb({ requestedDbPath: realDb, port })).resolves.toEqual({
      kind: "focus_only",
    });

    await expect(checkSecondInstanceDb({ requestedDbPath: symlinkDb, port })).resolves.toEqual({
      kind: "focus_only",
    });
  });

  it("returns warn_and_exit when the running backend serves a different Rally Log or none", async () => {
    const dir = makeTempDir();
    const openDb = path.join(dir, "open.duckdb");
    const requestedDb = path.join(dir, "other.duckdb");
    fs.writeFileSync(openDb, "");
    fs.writeFileSync(requestedDb, "");

    let servedPath: string | null = openDb;
    const { server, port } = await startMockServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ path: servedPath, recent: [] }));
    });
    servers.push(server);

    await expect(checkSecondInstanceDb({ requestedDbPath: requestedDb, port })).resolves.toEqual({
      kind: "warn_and_exit",
      message: ALREADY_RUNNING_DIFFERENT_DB_MESSAGE,
    });

    servedPath = null;
    await expect(checkSecondInstanceDb({ requestedDbPath: requestedDb, port })).resolves.toEqual({
      kind: "warn_and_exit",
      message: ALREADY_RUNNING_DIFFERENT_DB_MESSAGE,
    });
  });

  it("returns warn_and_exit on invalid JSON, HTTP errors, unreachable server, or timeout", async () => {
    const dir = makeTempDir();
    const requestedDb = path.join(dir, "a.duckdb");

    const badJson = await startMockServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ path: 123 }));
    });
    servers.push(badJson.server);
    await expect(
      checkSecondInstanceDb({ requestedDbPath: requestedDb, port: badJson.port }),
    ).resolves.toEqual({
      kind: "warn_and_exit",
      message: ALREADY_RUNNING_DIFFERENT_DB_MESSAGE,
    });

    const hanging = await startMockServer(() => {});
    servers.push(hanging.server);
    const start = Date.now();
    await expect(
      checkSecondInstanceDb({
        requestedDbPath: requestedDb,
        port: hanging.port,
        timeoutMs: 150,
      }),
    ).resolves.toEqual({
      kind: "warn_and_exit",
      message: ALREADY_RUNNING_DIFFERENT_DB_MESSAGE,
    });
    expect(Date.now() - start).toBeLessThan(1_000);

    await closeServer(badJson.server);
    await expect(
      checkSecondInstanceDb({ requestedDbPath: requestedDb, port: badJson.port }),
    ).resolves.toEqual({
      kind: "warn_and_exit",
      message: ALREADY_RUNNING_DIFFERENT_DB_MESSAGE,
    });
  });
});
