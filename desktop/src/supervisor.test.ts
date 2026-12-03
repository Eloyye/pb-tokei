import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RotatingLog } from "./log.js";
import { BackendSupervisor, BackendSupervisorError, type SupervisorError } from "./supervisor.js";

const FAKE_BACKEND_PATH = path.resolve(import.meta.dirname, "test", "fake-backend.mjs");

function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => reject(new Error("Expected TCP address")));
        return;
      }
      const { port } = address;
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(port);
      });
    });
  });
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") {
      return false;
    }
    return true;
  }
}

async function waitForProcessDead(pid: number, timeoutMs = 1_500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isProcessAlive(pid);
}

async function waitForFile(filePath: string, timeoutMs = 2_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, "utf8").trim();
      if (content.length > 0) {
        return content;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for file ${filePath}`);
}

function requirePid(pid: number | undefined): number {
  if (pid === undefined) {
    throw new Error("Expected child process PID to be defined");
  }
  return pid;
}

async function captureSupervisorError(work: Promise<void>): Promise<SupervisorError> {
  try {
    await work;
  } catch (error: unknown) {
    if (error instanceof BackendSupervisorError) {
      return error.detail;
    }
    throw error;
  }
  throw new Error("Expected BackendSupervisorError to be thrown");
}

function httpRequestJson(
  port: number,
  urlPath: string,
  method: "GET" | "POST" = "GET",
): Promise<{ readonly status: number; readonly body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: urlPath,
        method,
        agent: false,
        headers: { connection: "close" },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
        });
        res.once("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const body: unknown = text.length > 0 ? JSON.parse(text) : null;
          resolve({ status: res.statusCode ?? 0, body });
        });
      },
    );
    req.once("error", reject);
    req.end();
  });
}

describe("BackendSupervisor", () => {
  const tempDirs: string[] = [];
  const supervisors: BackendSupervisor[] = [];
  const logs: RotatingLog[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-tokei-supervisor-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (supervisors.length > 0) {
      const sup = supervisors.pop();
      if (sup !== undefined) {
        await sup.stop();
      }
    }
    while (logs.length > 0) {
      logs.pop()?.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("starts until healthy, keeps stdin open while running, logs output, and stops cleanly via SIGTERM", async () => {
    const dir = makeTempDir();
    const port = await allocateFreePort();
    const log = new RotatingLog({ logsDir: path.join(dir, "logs") });
    logs.push(log);

    const supervisor = new BackendSupervisor({
      command: process.execPath,
      args: [FAKE_BACKEND_PATH, "--mode", "healthy", "--port", String(port), "--delay-ms", "80"],
      cwd: dir,
      port,
      pollIntervalMs: 25,
      startupTimeoutMs: 5_000,
      gracePeriodMs: 2_000,
      logSink: log,
    });
    supervisors.push(supervisor);

    expect(supervisor.state).toEqual({ kind: "idle" });
    await supervisor.start();

    expect(supervisor.state.kind).toBe("running");
    const childPid = requirePid(supervisor.pid);

    const status = await httpRequestJson(port, "/test-status");
    expect(status.status).toBe(200);
    expect(status.body).toEqual({ pid: childPid, stdinOpen: true });

    await supervisor.stop();

    expect(supervisor.state).toEqual({ kind: "stopped" });
    await expect(waitForProcessDead(childPid)).resolves.toBe(true);

    log.close();
    const logContents = fs.readFileSync(log.filePath, "utf8");
    expect(logContents).toContain("fake-backend starting");
    expect(logContents).toContain("received SIGTERM");
  });

  it("escalates to process-group SIGKILL after gracePeriodMs and kills parent and grandchild", async () => {
    const dir = makeTempDir();
    const port = await allocateFreePort();
    const grandchildPidFile = path.join(dir, "grandchild.pid");

    const supervisor = new BackendSupervisor({
      command: process.execPath,
      args: [
        FAKE_BACKEND_PATH,
        "--mode",
        "ignore-sigterm",
        "--port",
        String(port),
        "--grandchild-pid-file",
        grandchildPidFile,
      ],
      cwd: dir,
      port,
      pollIntervalMs: 25,
      startupTimeoutMs: 5_000,
      gracePeriodMs: 250,
    });
    supervisors.push(supervisor);

    await supervisor.start();

    const parentPid = requirePid(supervisor.pid);
    const grandchildPid = Number(fs.readFileSync(grandchildPidFile, "utf8").trim());
    expect(Number.isInteger(grandchildPid)).toBe(true);
    expect(isProcessAlive(grandchildPid)).toBe(true);

    const stopStart = Date.now();
    await supervisor.stop();
    const elapsedMs = Date.now() - stopStart;

    expect(elapsedMs).toBeGreaterThanOrEqual(200);
    expect(supervisor.state).toEqual({ kind: "stopped" });
    await expect(waitForProcessDead(parentPid)).resolves.toBe(true);
    await expect(waitForProcessDead(grandchildPid)).resolves.toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "escalates to process-group SIGKILL when leader exits on SIGTERM but grandchild ignores it",
    async () => {
      const dir = makeTempDir();
      const port = await allocateFreePort();
      const grandchildPidFile = path.join(dir, "grandchild.pid");

      const supervisor = new BackendSupervisor({
        command: process.execPath,
        args: [
          FAKE_BACKEND_PATH,
          "--mode",
          "leader-exits-grandchild-ignores-sigterm",
          "--port",
          String(port),
          "--grandchild-pid-file",
          grandchildPidFile,
        ],
        cwd: dir,
        port,
        pollIntervalMs: 25,
        startupTimeoutMs: 5_000,
        gracePeriodMs: 250,
      });
      supervisors.push(supervisor);

      await supervisor.start();

      const leaderPid = requirePid(supervisor.pid);
      const grandchildPid = Number(fs.readFileSync(grandchildPidFile, "utf8").trim());
      expect(Number.isInteger(grandchildPid)).toBe(true);
      expect(isProcessAlive(grandchildPid)).toBe(true);

      const stopStart = Date.now();
      await supervisor.stop();
      const elapsedMs = Date.now() - stopStart;

      expect(elapsedMs).toBeGreaterThanOrEqual(200);
      expect(supervisor.state).toEqual({ kind: "stopped" });
      expect(isProcessAlive(leaderPid)).toBe(false);
      expect(isProcessAlive(grandchildPid)).toBe(false);
    },
  );

  it("rejects with early_exit and captures the last 20 stderr lines when backend crashes at startup", async () => {
    const dir = makeTempDir();
    const port = await allocateFreePort();

    const supervisor = new BackendSupervisor({
      command: process.execPath,
      args: [FAKE_BACKEND_PATH, "--mode", "crash", "--stderr-lines", "30", "--exit-code", "7"],
      cwd: dir,
      port,
      pollIntervalMs: 25,
      startupTimeoutMs: 5_000,
    });
    supervisors.push(supervisor);

    const detail = await captureSupervisorError(supervisor.start());

    const expectedLines = Array.from(
      { length: 20 },
      (_, index) => `crash line ${String(index + 11).padStart(2, "0")}`,
    );
    expect(detail).toEqual({
      kind: "early_exit",
      exitCode: 7,
      signal: null,
      stderrTail: expectedLines,
    });
    expect(supervisor.state).toEqual({ kind: "failed", error: detail });
  });

  it("rejects with health_timeout and terminates a lingering process that never becomes healthy", async () => {
    const dir = makeTempDir();
    const port = await allocateFreePort();
    const pidFile = path.join(dir, "hang.pid");

    const supervisor = new BackendSupervisor({
      command: process.execPath,
      args: [FAKE_BACKEND_PATH, "--mode", "hang", "--port", String(port), "--pid-file", pidFile],
      cwd: dir,
      port,
      pollIntervalMs: 25,
      startupTimeoutMs: 250,
      gracePeriodMs: 250,
    });
    supervisors.push(supervisor);

    const detail = await captureSupervisorError(supervisor.start());

    expect(detail).toMatchObject({
      kind: "health_timeout",
      timeoutMs: 250,
    });

    const spawnedPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    await expect(waitForProcessDead(spawnedPid)).resolves.toBe(true);
    expect(supervisor.state).toEqual({ kind: "failed", error: detail });
  });

  it("rejects with spawn_failed (ENOENT) when the command executable does not exist", async () => {
    const dir = makeTempDir();
    const port = await allocateFreePort();

    const supervisor = new BackendSupervisor({
      command: path.join(dir, "definitely-missing-executable"),
      args: [],
      cwd: dir,
      port,
      startupTimeoutMs: 2_000,
    });
    supervisors.push(supervisor);

    const detail = await captureSupervisorError(supervisor.start());

    expect(detail).toMatchObject({
      kind: "spawn_failed",
      code: "ENOENT",
    });
    expect(supervisor.state).toEqual({ kind: "failed", error: detail });
  });

  it("makes stop() idempotent when idle, concurrent, repeated, or called during startup", async () => {
    const dir = makeTempDir();
    const port = await allocateFreePort();

    const supervisor = new BackendSupervisor({
      command: process.execPath,
      args: [FAKE_BACKEND_PATH, "--mode", "healthy", "--port", String(port)],
      cwd: dir,
      port,
      pollIntervalMs: 25,
      startupTimeoutMs: 5_000,
    });
    supervisors.push(supervisor);

    await expect(supervisor.stop()).resolves.toBeUndefined();

    await supervisor.start();
    await Promise.all([supervisor.stop(), supervisor.stop()]);
    await expect(supervisor.stop()).resolves.toBeUndefined();
    expect(supervisor.state).toEqual({ kind: "stopped" });

    const hangPort = await allocateFreePort();
    const pidFile = path.join(dir, "stop-during-start.pid");
    const startingSupervisor = new BackendSupervisor({
      command: process.execPath,
      args: [
        FAKE_BACKEND_PATH,
        "--mode",
        "hang",
        "--port",
        String(hangPort),
        "--pid-file",
        pidFile,
      ],
      cwd: dir,
      port: hangPort,
      pollIntervalMs: 25,
      startupTimeoutMs: 5_000,
      gracePeriodMs: 500,
    });
    supervisors.push(startingSupervisor);

    const startPromise = startingSupervisor.start();
    const spawnedPid = Number(await waitForFile(pidFile));
    await startingSupervisor.stop();

    await expect(startPromise).rejects.toMatchObject({
      detail: { kind: "stopped_during_start" },
    });
    expect(startingSupervisor.state).toEqual({ kind: "stopped" });
    await expect(waitForProcessDead(spawnedPid)).resolves.toBe(true);
  });

  it("lets a backend watching stdin EOF exit cleanly when stop() closes stdin", async () => {
    const dir = makeTempDir();
    const port = await allocateFreePort();
    const exitMarker = path.join(dir, "eof.marker");
    const killTreeCalls: number[] = [];

    const supervisor = new BackendSupervisor({
      command: process.execPath,
      args: [
        FAKE_BACKEND_PATH,
        "--mode",
        "exit-on-stdin-eof",
        "--port",
        String(port),
        "--exit-marker",
        exitMarker,
      ],
      cwd: dir,
      port,
      pollIntervalMs: 25,
      startupTimeoutMs: 5_000,
      gracePeriodMs: 3_000,
      platform: "win32",
      killWindowsTree: (pid) => {
        killTreeCalls.push(pid);
      },
    });
    supervisors.push(supervisor);

    await supervisor.start();
    const childPid = requirePid(supervisor.pid);

    const status = await httpRequestJson(port, "/test-status");
    expect(status.body).toEqual({ pid: childPid, stdinOpen: true });

    const stopStart = Date.now();
    await supervisor.stop();
    const elapsedMs = Date.now() - stopStart;

    expect(elapsedMs).toBeLessThan(2_000);
    expect(killTreeCalls).toEqual([]);
    expect(fs.readFileSync(exitMarker, "utf8")).toBe("stdin-eof");
    await expect(waitForProcessDead(childPid)).resolves.toBe(true);
  });

  it("escalates to killWindowsTree on Windows when stdin close does not terminate the child", async () => {
    const dir = makeTempDir();
    const port = await allocateFreePort();
    const killTreeCalls: number[] = [];

    const supervisor = new BackendSupervisor({
      command: process.execPath,
      args: [FAKE_BACKEND_PATH, "--mode", "ignore-sigterm", "--port", String(port)],
      cwd: dir,
      port,
      pollIntervalMs: 25,
      startupTimeoutMs: 5_000,
      gracePeriodMs: 200,
      platform: "win32",
      killWindowsTree: (pid) => {
        killTreeCalls.push(pid);
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      },
    });
    supervisors.push(supervisor);

    await supervisor.start();
    const childPid = requirePid(supervisor.pid);

    await supervisor.stop();

    expect(killTreeCalls).toEqual([childPid]);
    await expect(waitForProcessDead(childPid)).resolves.toBe(true);
  });

  it("notifies onUnexpectedExit and transitions to stopped if the running backend dies", async () => {
    const dir = makeTempDir();
    const port = await allocateFreePort();

    let resolveExit:
      | ((info: { readonly code: number | null; readonly signal: NodeJS.Signals | null }) => void)
      | undefined;
    const unexpectedExitPromise = new Promise<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }>((resolve) => {
      resolveExit = resolve;
    });

    const supervisor = new BackendSupervisor({
      command: process.execPath,
      args: [FAKE_BACKEND_PATH, "--mode", "crash-after-ready", "--port", String(port)],
      cwd: dir,
      port,
      pollIntervalMs: 25,
      startupTimeoutMs: 5_000,
      onUnexpectedExit: (code, signal) => {
        resolveExit?.({ code, signal });
      },
    });
    supervisors.push(supervisor);

    await supervisor.start();
    const response = await httpRequestJson(port, "/crash", "POST");
    expect(response.status).toBe(204);

    const exitInfo = await unexpectedExitPromise;
    expect(exitInfo).toEqual({ code: 42, signal: null });
    expect(supervisor.state).toEqual({ kind: "stopped" });
    expect(supervisor.stderrTail()).toContain("fatal crash after startup");
  });
});
