import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { APP_ORIGIN } from "./cli.js";
import {
  buildRallyLogDialog,
  type DialogAnswer,
  PICK_RALLY_LOG_CHANNEL,
  pickRallyLog,
  type RallyLogDialog,
} from "./rallyLogDialog.js";

function deps(answer: DialogAnswer) {
  const showDialog = vi.fn<(dialog: RallyLogDialog) => Promise<DialogAnswer>>(async () => answer);
  return { appOrigin: APP_ORIGIN, showDialog };
}

describe("pickRallyLog", () => {
  it("returns the file the operator opens", async () => {
    const d = deps({ canceled: false, filePaths: ["/data/two.duckdb"] });
    await expect(
      pickRallyLog(d, APP_ORIGIN, { create: false, openPath: "/data/one.duckdb" }),
    ).resolves.toBe("/data/two.duckdb");
    expect(d.showDialog.mock.calls[0]?.[0].kind).toBe("open");
  });

  it("returns the path the operator names for a new Rally Log", async () => {
    const d = deps({ canceled: false, filePath: "/data/new.duckdb" });
    await expect(
      pickRallyLog(d, APP_ORIGIN, { create: true, openPath: "/data/one.duckdb" }),
    ).resolves.toBe("/data/new.duckdb");
    expect(d.showDialog.mock.calls[0]?.[0].kind).toBe("save");
  });

  it("returns null when the operator cancels", async () => {
    await expect(
      pickRallyLog(deps({ canceled: true, filePaths: [] }), APP_ORIGIN, {
        create: false,
        openPath: "",
      }),
    ).resolves.toBeNull();
    await expect(
      pickRallyLog(deps({ canceled: true, filePath: "" }), APP_ORIGIN, {
        create: true,
        openPath: "",
      }),
    ).resolves.toBeNull();
  });

  it("refuses pages from any other origin without showing a dialog", async () => {
    for (const origin of ["https://example.com", "http://127.0.0.1:8000", "null", undefined]) {
      const d = deps({ canceled: false, filePaths: ["/x.duckdb"] });
      await expect(pickRallyLog(d, origin, { create: false, openPath: "" })).rejects.toThrow(
        /refused/,
      );
      expect(d.showDialog).not.toHaveBeenCalled();
    }
  });

  it("refuses malformed requests without showing a dialog", async () => {
    for (const raw of [
      undefined,
      null,
      "open",
      { create: "yes", openPath: "" },
      { create: true },
    ]) {
      const d = deps({ canceled: false, filePaths: ["/x.duckdb"] });
      await expect(pickRallyLog(d, APP_ORIGIN, raw)).rejects.toThrow(/needs/);
      expect(d.showDialog).not.toHaveBeenCalled();
    }
  });
});

describe("buildRallyLogDialog", () => {
  it("opens in the open Rally Log's folder, filtered to .duckdb", () => {
    const dialog = buildRallyLogDialog({ create: false, openPath: "/data/one.duckdb" });
    expect(dialog).toMatchObject({
      kind: "open",
      options: { defaultPath: "/data", properties: ["openFile"] },
    });
    expect(dialog.options.filters?.[0]?.extensions).toEqual(["duckdb"]);
  });

  it("suggests rally_log.duckdb in the open Rally Log's folder for a new one", () => {
    expect(buildRallyLogDialog({ create: true, openPath: "/data/one.duckdb" })).toMatchObject({
      kind: "save",
      options: { defaultPath: path.join("/data", "rally_log.duckdb") },
    });
  });

  it("finds the folder by the host's path rules", () => {
    const folder = path.sep === "/" ? "/data" : "C:\\data\\Women";
    const openPath =
      path.sep === "/" ? "/data/Women\\Final.duckdb" : "C:\\data\\Women\\Final.duckdb";
    expect(buildRallyLogDialog({ create: false, openPath }).options.defaultPath).toBe(folder);
  });

  it("leaves the start folder to the OS when no Rally Log is open", () => {
    expect(
      buildRallyLogDialog({ create: false, openPath: "" }).options.defaultPath,
    ).toBeUndefined();
    expect(
      buildRallyLogDialog({ create: true, openPath: "relative/one.duckdb" }).options.defaultPath,
    ).toBe("rally_log.duckdb");
  });
});

describe("preload", () => {
  it("uses the channel main listens on", () => {
    const source = fs.readFileSync(path.join(import.meta.dirname, "preload.cts"), "utf8");
    expect(source).toContain(`"${PICK_RALLY_LOG_CHANNEL}"`);
  });
});
