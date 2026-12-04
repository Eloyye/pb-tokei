import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkFrontEndFresh,
  classifySupervisorError,
  formatStartupDialog,
  formatUnexpectedExitDialog,
  frontEndCheckToStartupFailure,
} from "./startup.js";

function makeFakeUvScript(dir: string, body: string): string {
  const scriptPath = path.join(dir, "fake-uv.mjs");
  fs.writeFileSync(scriptPath, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  return scriptPath;
}

describe("checkFrontEndFresh", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-tokei-startup-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("returns ok without running uv when web/ directory does not exist", async () => {
    const repoRoot = makeTempDir();
    const result = await checkFrontEndFresh({
      command: path.join(repoRoot, "missing-uv"),
      repoRoot,
    });
    expect(result).toEqual({ kind: "ok" });
  });

  it("returns ok when the check command exits 0", async () => {
    const repoRoot = makeTempDir();
    fs.mkdirSync(path.join(repoRoot, "web"));
    const argsFile = path.join(repoRoot, "args.json");
    const fakeUv = makeFakeUvScript(
      repoRoot,
      `import fs from "node:fs";
       fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
       process.exit(0);`,
    );

    const result = await checkFrontEndFresh({ command: fakeUv, repoRoot });
    expect(result).toEqual({ kind: "ok" });
    expect(JSON.parse(fs.readFileSync(argsFile, "utf8"))).toEqual([
      "run",
      "python",
      "-m",
      "pb_tokei.annotate.frontend",
      "check",
    ]);
  });

  it("returns frontend_stale when the check command reports a stale or missing front end", async () => {
    const repoRoot = makeTempDir();
    fs.mkdirSync(path.join(repoRoot, "web"));
    const fakeUv = makeFakeUvScript(
      repoRoot,
      `process.stderr.write("error: the built front end is stale or missing. Run \`uv run pb-tokei dev update\`.\\n");
       process.exit(1);`,
    );

    const result = await checkFrontEndFresh({ command: fakeUv, repoRoot });
    expect(result).toEqual({
      kind: "frontend_stale",
      stderrTail: [
        "error: the built front end is stale or missing. Run `uv run pb-tokei dev update`.",
      ],
    });
  });

  it("returns failed when the check command exits non-zero for an unrelated reason", async () => {
    const repoRoot = makeTempDir();
    fs.mkdirSync(path.join(repoRoot, "web"));
    const fakeUv = makeFakeUvScript(
      repoRoot,
      `process.stderr.write("Traceback: missing python module duckdb\\n");
       process.exit(2);`,
    );

    const result = await checkFrontEndFresh({ command: fakeUv, repoRoot });
    expect(result).toEqual({
      kind: "failed",
      exitCode: 2,
      signal: null,
      stderrTail: ["Traceback: missing python module duckdb"],
    });
  });

  it("returns uv_missing when the command cannot be found (ENOENT)", async () => {
    const repoRoot = makeTempDir();
    fs.mkdirSync(path.join(repoRoot, "web"));

    const result = await checkFrontEndFresh({
      command: path.join(repoRoot, "no-such-uv"),
      repoRoot,
    });
    expect(result.kind).toBe("uv_missing");
  });
});

describe("classifySupervisorError", () => {
  it("classifies ENOENT spawn errors as uv_missing for uv backends", () => {
    expect(
      classifySupervisorError({
        kind: "spawn_failed",
        code: "ENOENT",
        message: "spawn uv ENOENT",
        stderrTail: [],
      }),
    ).toEqual({ kind: "uv_missing", detail: "spawn uv ENOENT" });
  });

  it("classifies ENOENT spawn errors as backend_failed for bundled backends", () => {
    const error = {
      kind: "spawn_failed" as const,
      code: "ENOENT",
      message:
        "spawn /Applications/pb-tokei.app/Contents/Resources/backend/python/bin/python3 ENOENT",
      stderrTail: [],
    };
    const failure = classifySupervisorError(error, "/tmp/logs/backend.log", "bundled");
    expect(failure).toEqual({
      kind: "backend_failed",
      error,
      logFilePath: "/tmp/logs/backend.log",
    });

    const dialog = formatStartupDialog(failure);
    expect(dialog.title).toBe("pb-tokei server failed to start");
    expect(dialog.message).not.toContain("uv");
    expect(dialog.detail).toContain("Log file: /tmp/logs/backend.log");
  });

  it("omits logFilePath for bundled ENOENT spawn errors when none is provided", () => {
    const error = {
      kind: "spawn_failed" as const,
      code: "ENOENT",
      message: "spawn python3 ENOENT",
      stderrTail: [],
    };
    expect(classifySupervisorError(error, undefined, "bundled")).toEqual({
      kind: "backend_failed",
      error,
    });
  });

  it("classifies early exits mentioning stale or unbuilt front ends as frontend_stale", () => {
    const stderrTail = [
      "the web front end is not built (static has no index.html). Run `uv run pb-tokei dev update`.",
    ];
    expect(
      classifySupervisorError({
        kind: "early_exit",
        exitCode: 1,
        signal: null,
        stderrTail,
      }),
    ).toEqual({ kind: "frontend_stale", stderrTail });
  });

  it("classifies other supervisor errors as backend_failed with optional log path", () => {
    const error = {
      kind: "health_timeout" as const,
      timeoutMs: 30_000,
      stderrTail: ["uvicorn waiting"],
    };
    expect(classifySupervisorError(error, "/tmp/logs/backend.log")).toEqual({
      kind: "backend_failed",
      error,
      logFilePath: "/tmp/logs/backend.log",
    });
  });
});

describe("formatStartupDialog", () => {
  it("formats port_in_use with the exact required message", () => {
    const dialog = formatStartupDialog({ kind: "port_in_use", port: 8765 });
    expect(dialog.message).toContain(
      "Port 8765 is in use, probably by another pb-tokei desktop or annotate server",
    );
  });

  it("formats uv_missing with install instructions and URL", () => {
    const dialog = formatStartupDialog({ kind: "uv_missing", detail: "spawn uv ENOENT" });
    expect(dialog.message).toContain("Install uv");
    expect(dialog.message).toContain("https://docs.astral.sh/uv/");
    expect(dialog.detail).toContain("spawn uv ENOENT");
  });

  it("formats frontend_stale with the update command and stderr tail", () => {
    const dialog = formatStartupDialog({
      kind: "frontend_stale",
      stderrTail: ["error: the built front end is stale"],
    });
    expect(dialog.message).toContain("Run `uv run pb-tokei dev update`");
    expect(dialog.detail).toContain("error: the built front end is stale");
  });

  it("formats backend_failed with summary, stderr tail, and log file path", () => {
    const failure = frontEndCheckToStartupFailure(
      {
        kind: "failed",
        exitCode: 3,
        signal: null,
        stderrTail: ["line 1", "line 2"],
      },
      "/tmp/pb-tokei/backend.log",
    );
    const dialog = formatStartupDialog(failure);
    expect(dialog.message).toContain("exit code 3");
    expect(dialog.detail).toContain("line 1\nline 2");
    expect(dialog.detail).toContain("/tmp/pb-tokei/backend.log");
  });
});

describe("formatUnexpectedExitDialog", () => {
  it("formats exit code, last 20 stderr lines, and log file path", () => {
    const stderrTail = Array.from({ length: 25 }, (_, index) => `err-${index + 1}`);
    const dialog = formatUnexpectedExitDialog({
      exitCode: 42,
      signal: null,
      stderrTail,
      logFilePath: "/tmp/pb-tokei/backend.log",
    });

    expect(dialog.title).toBe("pb-tokei server stopped unexpectedly");
    expect(dialog.message).toContain("exit code 42");
    expect(dialog.detail).not.toContain("err-5\n");
    expect(dialog.detail).toContain("err-6");
    expect(dialog.detail).toContain("err-25");
    expect(dialog.detail).toContain("Log file: /tmp/pb-tokei/backend.log");
  });

  it("formats signal exits when no exit code is present", () => {
    const dialog = formatUnexpectedExitDialog({
      exitCode: null,
      signal: "SIGSEGV",
      stderrTail: [],
      logFilePath: "/tmp/pb-tokei/backend.log",
    });

    expect(dialog.title).toBe("pb-tokei server stopped unexpectedly");
    expect(dialog.message).toContain("signal SIGSEGV");
    expect(dialog.detail).toBe("Log file: /tmp/pb-tokei/backend.log");
  });
});
