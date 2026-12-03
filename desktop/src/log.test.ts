import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RotatingLog } from "./log.js";

describe("RotatingLog", () => {
  const tempDirs: string[] = [];

  function makeLogsDir(nested = "logs"): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pb-tokei-log-test-"));
    tempDirs.push(root);
    return path.join(root, nested);
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("creates missing nested log directories and writes stdout and stderr", () => {
    const logsDir = makeLogsDir(path.join("a", "b", "logs"));
    const log = new RotatingLog({ logsDir });
    try {
      log.writeStdout("hello stdout\n");
      log.writeStderr("hello stderr\n");
    } finally {
      log.close();
    }

    expect(log.filePath).toBe(path.join(logsDir, "backend.log"));
    expect(fs.readFileSync(log.filePath, "utf8")).toBe("hello stdout\nhello stderr\n");
  });

  it("rotates files when exceeding maxBytes and retains up to maxFiles backups", () => {
    const logsDir = makeLogsDir();
    const log = new RotatingLog({ logsDir, maxBytes: 10, maxFiles: 3 });

    try {
      log.writeStdout("11111111");
      log.writeStdout("22222222");
      log.writeStdout("33333333");
      log.writeStdout("44444444");
      log.writeStdout("55555555");
    } finally {
      log.close();
    }

    expect(fs.readFileSync(path.join(logsDir, "backend.log"), "utf8")).toBe("55555555");
    expect(fs.readFileSync(path.join(logsDir, "backend.1.log"), "utf8")).toBe("44444444");
    expect(fs.readFileSync(path.join(logsDir, "backend.2.log"), "utf8")).toBe("33333333");
    expect(fs.readFileSync(path.join(logsDir, "backend.3.log"), "utf8")).toBe("22222222");
    expect(fs.existsSync(path.join(logsDir, "backend.4.log"))).toBe(false);
  });

  it("handles chunks larger than maxBytes without infinite rotation loops", () => {
    const logsDir = makeLogsDir();
    const log = new RotatingLog({ logsDir, maxBytes: 16, maxFiles: 2 });
    const hugeChunk = "x".repeat(120);

    try {
      log.writeStdout(hugeChunk);
      expect(fs.existsSync(path.join(logsDir, "backend.1.log"))).toBe(false);
      expect(fs.readFileSync(log.filePath, "utf8")).toBe(hugeChunk);

      const secondHuge = "y".repeat(64);
      log.writeStdout(secondHuge);
      expect(fs.readFileSync(path.join(logsDir, "backend.1.log"), "utf8")).toBe(hugeChunk);
      expect(fs.readFileSync(log.filePath, "utf8")).toBe(secondHuge);
    } finally {
      log.close();
    }
  });

  it("tracks a bounded ring buffer of trimmed stderr lines across partial chunks and CRLF", () => {
    const logsDir = makeLogsDir();
    const log = new RotatingLog({ logsDir, tailLines: 20 });

    try {
      for (let i = 1; i <= 25; i += 1) {
        log.writeStderr(`  line ${i}  \r\n\n   \n`);
      }
      expect(log.stderrTail()).toHaveLength(20);
      expect(log.stderrTail()[0]).toBe("line 6");
      expect(log.stderrTail()[19]).toBe("line 25");

      const emoji = Buffer.from("status: ✓ done", "utf8");
      const splitIndex = emoji.indexOf(0xe2) + 1;
      log.writeStderr(emoji.subarray(0, splitIndex));
      log.writeStderr(emoji.subarray(splitIndex));

      const tailBeforeNewline = log.stderrTail();
      expect(tailBeforeNewline).toHaveLength(20);
      expect(tailBeforeNewline[0]).toBe("line 7");
      expect(tailBeforeNewline[19]).toBe("status: ✓ done");

      log.writeStderr("\n");
      expect(log.stderrTail()[19]).toBe("status: ✓ done");
    } finally {
      log.close();
    }
  });

  it("makes close idempotent and ignores subsequent writes safely", () => {
    const logsDir = makeLogsDir();
    const log = new RotatingLog({ logsDir });
    log.writeStdout("before close\n");
    log.close();
    log.close();
    log.writeStdout("after close\n");

    expect(fs.readFileSync(log.filePath, "utf8")).toBe("before close\n");
  });
});
