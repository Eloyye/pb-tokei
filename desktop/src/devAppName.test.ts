import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { patchInfoPlistAppName, syncMacDevAppName } from "./devAppName.js";

const SAMPLE_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleDisplayName</key>
\t<string>Electron</string>
\t<key>CFBundleExecutable</key>
\t<string>Electron</string>
\t<key>CFBundleName</key>
\t<string>Electron</string>
</dict>
</plist>
`;

const PLIST_WITHOUT_NAME_KEYS = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
\t<key>CFBundleExecutable</key>
\t<string>Electron</string>
</dict>
</plist>
`;

const tempDirs: string[] = [];

function makeTempDesktopDir(plistContent?: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-tokei-dev-app-name-"));
  tempDirs.push(dir);
  if (plistContent !== undefined) {
    const plistPath = path.join(
      dir,
      "node_modules",
      "electron",
      "dist",
      "Electron.app",
      "Contents",
      "Info.plist",
    );
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.writeFileSync(plistPath, plistContent, "utf8");
  }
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

describe("patchInfoPlistAppName", () => {
  it("replaces CFBundleName and CFBundleDisplayName without touching CFBundleExecutable", () => {
    const patched = patchInfoPlistAppName(SAMPLE_PLIST, "pb-tokei");
    expect(patched.matchedAllKeys).toBe(true);
    expect(patched.xml).toContain("<key>CFBundleDisplayName</key>\n\t<string>pb-tokei</string>");
    expect(patched.xml).toContain("<key>CFBundleName</key>\n\t<string>pb-tokei</string>");
    expect(patched.xml).toContain("<key>CFBundleExecutable</key>\n\t<string>Electron</string>");
  });

  it("escapes XML special characters in the app name", () => {
    const patched = patchInfoPlistAppName(SAMPLE_PLIST, "pb & <tokei>");
    expect(patched.matchedAllKeys).toBe(true);
    expect(patched.xml).toContain(
      "<key>CFBundleName</key>\n\t<string>pb &amp; &lt;tokei&gt;</string>",
    );
  });

  it("reports matchedAllKeys as false when bundle name keys are missing", () => {
    const patched = patchInfoPlistAppName(PLIST_WITHOUT_NAME_KEYS, "pb-tokei");
    expect(patched.matchedAllKeys).toBe(false);
    expect(patched.xml).toBe(PLIST_WITHOUT_NAME_KEYS);
  });
});

describe("syncMacDevAppName", () => {
  it("updates Electron.app Info.plist on darwin and is idempotent on repeat runs", () => {
    const desktopDir = makeTempDesktopDir(SAMPLE_PLIST);
    const plistPath = path.join(
      desktopDir,
      "node_modules",
      "electron",
      "dist",
      "Electron.app",
      "Contents",
      "Info.plist",
    );

    expect(syncMacDevAppName({ desktopDir, platform: "darwin" })).toEqual({
      updated: true,
      reason: "updated",
    });
    const written = fs.readFileSync(plistPath, "utf8");
    expect(written).toContain("<key>CFBundleName</key>\n\t<string>pb-tokei</string>");
    expect(written).toContain("<key>CFBundleDisplayName</key>\n\t<string>pb-tokei</string>");

    expect(syncMacDevAppName({ desktopDir, platform: "darwin" })).toEqual({
      updated: false,
      reason: "unchanged",
    });
  });

  it("does nothing on non-darwin platforms", () => {
    const desktopDir = makeTempDesktopDir(SAMPLE_PLIST);
    expect(syncMacDevAppName({ desktopDir, platform: "linux" })).toEqual({
      updated: false,
      reason: "non-darwin",
    });
  });

  it("returns missing when Electron.app Info.plist does not exist", () => {
    const desktopDir = makeTempDesktopDir();
    expect(syncMacDevAppName({ desktopDir, platform: "darwin" })).toEqual({
      updated: false,
      reason: "missing",
    });
  });

  it("returns keys-not-found when Info.plist lacks bundle name keys", () => {
    const desktopDir = makeTempDesktopDir(PLIST_WITHOUT_NAME_KEYS);
    expect(syncMacDevAppName({ desktopDir, platform: "darwin" })).toEqual({
      updated: false,
      reason: "keys-not-found",
    });
  });

  it("rethrows non-ENOENT read errors", () => {
    const desktopDir = makeTempDesktopDir();
    const plistDir = path.join(
      desktopDir,
      "node_modules",
      "electron",
      "dist",
      "Electron.app",
      "Contents",
      "Info.plist",
    );
    fs.mkdirSync(plistDir, { recursive: true });
    expect(() => syncMacDevAppName({ desktopDir, platform: "darwin" })).toThrow(/EISDIR/);
  });
});
