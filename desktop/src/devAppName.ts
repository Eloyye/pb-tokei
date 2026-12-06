import fs from "node:fs";
import path from "node:path";
import { MACOS_APP_NAME } from "./macosRelease.js";

const ELECTRON_INFO_PLIST_RELATIVE_PATH = path.join(
  "node_modules",
  "electron",
  "dist",
  "Electron.app",
  "Contents",
  "Info.plist",
);

const BUNDLE_NAME_KEYS = ["CFBundleName", "CFBundleDisplayName"] as const;

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export interface PatchInfoPlistResult {
  readonly xml: string;
  readonly matchedAllKeys: boolean;
}

export function patchInfoPlistAppName(xml: string, appName: string): PatchInfoPlistResult {
  const escaped = escapeXml(appName);
  let patched = xml;
  let matchedAllKeys = true;
  for (const key of BUNDLE_NAME_KEYS) {
    const pattern = new RegExp(`(<key>${key}</key>\\s*<string>)[^<]*(</string>)`);
    if (!pattern.test(patched)) {
      matchedAllKeys = false;
      continue;
    }
    patched = patched.replace(pattern, `$1${escaped}$2`);
  }
  return { xml: patched, matchedAllKeys };
}

export interface SyncMacDevAppNameOptions {
  readonly desktopDir?: string;
  readonly appName?: string;
  readonly platform?: NodeJS.Platform;
}

export type SyncMacDevAppNameResult =
  | { readonly updated: true; readonly reason: "updated" }
  | {
      readonly updated: false;
      readonly reason: "unchanged" | "non-darwin" | "missing" | "keys-not-found";
    };

export function syncMacDevAppName(options: SyncMacDevAppNameOptions = {}): SyncMacDevAppNameResult {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    return { updated: false, reason: "non-darwin" };
  }

  const desktopDir = options.desktopDir ?? path.resolve(import.meta.dirname, "..");
  const appName = options.appName ?? MACOS_APP_NAME;
  const plistPath = path.join(desktopDir, ELECTRON_INFO_PLIST_RELATIVE_PATH);

  let current: string;
  try {
    current = fs.readFileSync(plistPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { updated: false, reason: "missing" };
    }
    throw error;
  }

  const patched = patchInfoPlistAppName(current, appName);
  if (!patched.matchedAllKeys) {
    return { updated: false, reason: "keys-not-found" };
  }
  if (patched.xml === current) {
    return { updated: false, reason: "unchanged" };
  }

  fs.writeFileSync(plistPath, patched.xml, "utf8");
  return { updated: true, reason: "updated" };
}
