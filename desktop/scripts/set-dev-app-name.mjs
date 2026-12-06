import fs from "node:fs";
import path from "node:path";
import { MACOS_APP_NAME } from "../dist/macosRelease.js";

if (process.platform !== "darwin") {
  process.exit(0);
}

const plistPath = path.join(
  import.meta.dirname,
  "..",
  "node_modules",
  "electron",
  "dist",
  "Electron.app",
  "Contents",
  "Info.plist",
);

if (!fs.existsSync(plistPath)) {
  process.exit(0);
}

const current = fs.readFileSync(plistPath, "utf8");
const next = ["CFBundleName", "CFBundleDisplayName"].reduce(
  (xml, key) =>
    xml.replace(
      new RegExp(`(<key>${key}</key>\\s*<string>)[^<]*(</string>)`),
      `$1${MACOS_APP_NAME}$2`,
    ),
  current,
);

if (next !== current) {
  fs.writeFileSync(plistPath, next, "utf8");
}
