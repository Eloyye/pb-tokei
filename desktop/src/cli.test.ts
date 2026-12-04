import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  APP_HOST,
  APP_ORIGIN,
  buildBackendArgs,
  buildBundledBackendArgs,
  DEFAULT_DESKTOP_PORT,
  parseDesktopArgs,
} from "./cli.js";

describe("cli constants", () => {
  it("pins the desktop host, port, and origin", () => {
    expect(DEFAULT_DESKTOP_PORT).toBe(8765);
    expect(APP_HOST).toBe("127.0.0.1");
    expect(APP_ORIGIN).toBe("http://127.0.0.1:8765");
  });
});

describe("parseDesktopArgs", () => {
  const cwd = path.resolve("/tmp/pb-tokei-work");

  it("returns null dbPath when --db is omitted", () => {
    expect(parseDesktopArgs(["electron", "."], cwd)).toEqual({ kind: "ok", dbPath: null });
    expect(parseDesktopArgs(["/Applications/pb-tokei"], cwd)).toEqual({
      kind: "ok",
      dbPath: null,
    });
    expect(parseDesktopArgs([], cwd)).toEqual({ kind: "ok", dbPath: null });
  });

  it("parses --db <path> in Electron dev argv and ignores Chromium flags", () => {
    const result = parseDesktopArgs(
      [
        "electron",
        ".",
        "--enable-logging",
        "--user-data-dir=/tmp/profile",
        "--db",
        "data/rally.duckdb",
        "--inspect=9229",
      ],
      cwd,
    );
    expect(result).toEqual({
      kind: "ok",
      dbPath: path.resolve(cwd, "data/rally.duckdb"),
    });
  });

  it("parses --db=<path> in packaged argv and after -- separator", () => {
    expect(parseDesktopArgs(["pb-tokei", "--db=/abs/matches.duckdb"], cwd)).toEqual({
      kind: "ok",
      dbPath: path.resolve("/abs/matches.duckdb"),
    });

    expect(parseDesktopArgs(["electron", ".", "--", "--db", "local.duckdb"], cwd)).toEqual({
      kind: "ok",
      dbPath: path.resolve(cwd, "local.duckdb"),
    });
  });

  it("expands leading tilde paths against os.homedir()", () => {
    expect(parseDesktopArgs(["pb-tokei", "--db", "~/logs/season.duckdb"], cwd)).toEqual({
      kind: "ok",
      dbPath: path.join(os.homedir(), "logs/season.duckdb"),
    });

    expect(parseDesktopArgs(["pb-tokei", "--db=~"], cwd)).toEqual({
      kind: "ok",
      dbPath: os.homedir(),
    });
  });

  it("returns an error when --db has a missing or empty value", () => {
    expect(parseDesktopArgs(["electron", ".", "--db"], cwd).kind).toBe("error");
    expect(parseDesktopArgs(["electron", ".", "--db", "--enable-logging"], cwd).kind).toBe("error");
    expect(parseDesktopArgs(["electron", ".", "--db", ""], cwd).kind).toBe("error");
    expect(parseDesktopArgs(["electron", ".", "--db", "   "], cwd).kind).toBe("error");
    expect(parseDesktopArgs(["electron", ".", "--db="], cwd).kind).toBe("error");
    expect(parseDesktopArgs(["electron", ".", "--db=   "], cwd).kind).toBe("error");
  });
});

describe("buildBackendArgs", () => {
  it("builds uv args without --db when dbPath is null", () => {
    expect(buildBackendArgs({ port: 8765, dbPath: null })).toEqual([
      "run",
      "pb-tokei",
      "annotate",
      "--no-browser",
      "--exit-with-parent",
      "--port",
      "8765",
    ]);
  });

  it("appends --db when dbPath is provided", () => {
    expect(buildBackendArgs({ port: 9001, dbPath: "/tmp/test.duckdb" })).toEqual([
      "run",
      "pb-tokei",
      "annotate",
      "--no-browser",
      "--exit-with-parent",
      "--port",
      "9001",
      "--db",
      "/tmp/test.duckdb",
    ]);
  });
});

describe("buildBundledBackendArgs", () => {
  it("builds isolated Python module args without --db when dbPath is null", () => {
    expect(buildBundledBackendArgs({ port: 8765, dbPath: null })).toEqual([
      "-I",
      "-B",
      "-m",
      "pb_tokei",
      "annotate",
      "--no-browser",
      "--exit-with-parent",
      "--port",
      "8765",
    ]);
  });

  it("appends --db when dbPath is provided", () => {
    expect(buildBundledBackendArgs({ port: 9001, dbPath: "/tmp/test.duckdb" })).toEqual([
      "-I",
      "-B",
      "-m",
      "pb_tokei",
      "annotate",
      "--no-browser",
      "--exit-with-parent",
      "--port",
      "9001",
      "--db",
      "/tmp/test.duckdb",
    ]);
  });
});
