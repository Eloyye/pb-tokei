import fs from "node:fs";
import path from "node:path";

export const DEFAULT_APP_NAME = "pb-tokei";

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

export function patchInfoPlistAppName(xml: string, appName: string): string {
  const escaped = escapeXml(appName);
  let patched = xml;
  for (const key of BUNDLE_NAME_KEYS) {
    const pattern = new RegExp(`(<key>${key}</key>\\s*<string>)[^<]*(</string>)`);
    patched = patched.replace(pattern, `$1${escaped}$2`);
  }
  return patched;
}

export interface SyncMacDevAppNameOptions {
  readonly desktopDir?: string;
  readonly appName?: string;
  readonly platform?: NodeJS.Platform;
}

export type SyncMacDevAppNameResult =
  | { readonly updated: true; readonly reason: "updated" }
  | { readonly updated: false; readonly reason: "unchanged" | "non-darwin" | "missing" };

export function syncMacDevAppName(options: SyncMacDevAppNameOptions = {}): SyncMacDevAppNameResult {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    return { updated: false, reason: "non-darwin" };
  }

  const desktopDir = options.desktopDir ?? path.resolve(import.meta.dirname, "..");
  const appName = options.appName ?? DEFAULT_APP_NAME;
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

  const next = patchInfoPlistAppName(current, appName);
  if (next === current) {
    return { updated: false, reason: "unchanged" };
  }

  fs.writeFileSync(plistPath, next, "utf8");
  return { updated: true, reason: "updated" };
}
