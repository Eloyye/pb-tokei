import path from "node:path";
import {
  STANDALONE_BACKEND_DIR,
  STANDALONE_PYTHON_RELATIVE_PATH,
  type StandaloneRuntimeManifest,
} from "./localLaunch.js";

export const MACOS_APP_NAME = "pb-tokei";
const STANDALONE_BACKEND_PREFIX = `Contents/Resources/${STANDALONE_BACKEND_DIR}/`;

export type ElectronArch = "arm64" | "x64";
export type UvArch = "aarch64" | "x86_64";

export interface NormalizedArch {
  readonly electronArch: ElectronArch;
  readonly uvArch: UvArch;
}

export type SigningConfig =
  | {
      readonly mode: "developer_id";
      readonly identity: string;
      readonly keychainPath: string | null;
    }
  | { readonly mode: "adhoc" };

export type NotarizationConfig =
  | { readonly mode: "skip" }
  | {
      readonly mode: "api_key";
      readonly keyPath: string;
      readonly keyId: string;
      readonly issuer: string;
    }
  | {
      readonly mode: "apple_id";
      readonly appleId: string;
      readonly teamId: string;
      readonly password: string;
    }
  | {
      readonly mode: "keychain_profile";
      readonly profile: string;
      readonly keychainPath: string | null;
    };

export type ActiveNotarizationConfig = Exclude<NotarizationConfig, { readonly mode: "skip" }>;

export type SigningEntitlementKind = "app" | "plugin_helper" | "python_executable" | "library";

export interface SigningTarget {
  readonly relativeToApp: string;
  readonly isDirectory: boolean;
  readonly entitlementKind: SigningEntitlementKind;
  readonly depth: number;
  readonly insideOutRank: number;
}

export interface CodesignArgsOptions {
  readonly signing: SigningConfig;
  readonly targetPaths: readonly string[];
  readonly entitlementsPath?: string | null;
  readonly hardenedRuntime?: boolean;
}

export type NotarytoolResult =
  | { readonly ok: true; readonly id: string }
  | {
      readonly ok: false;
      readonly id: string | null;
      readonly status: string | null;
      readonly message: string;
    };

export interface HdiutilCreateOptions {
  readonly volumeName: string;
  readonly srcFolder: string;
  readonly outputDmgPath: string;
}

const MH_MAGIC = 0xfeedface;
const MH_CIGAM = 0xcefaedfe;
const MH_MAGIC_64 = 0xfeedfacf;
const MH_CIGAM_64 = 0xcffaedfe;
const FAT_MAGIC = 0xcafebabe;
const FAT_CIGAM = 0xbebafeca;
const FAT_MAGIC_64 = 0xcafebabf;
const FAT_CIGAM_64 = 0xbfbafeca;
const MAX_FAT_ARCH_COUNT = 20;

const PORTABLE_DYLIB_PREFIXES = [
  "/usr/lib/",
  "/System/Library/",
  "@rpath/",
  "@loader_path/",
  "@executable_path/",
] as const;

const NON_PORTABLE_DYLIB_PREFIXES = [
  "/opt/homebrew/",
  "/usr/local/",
  "/Users/",
  "/Library/Frameworks/",
  "/nix/",
] as const;

const SHARED_LIBRARY_SUFFIX = /\.(?:dylib|so|node)(?:\.\d+)*$/;

function trimOrNull(value: string | undefined): string | null {
  if (value === undefined) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  const b0 = bytes[offset] ?? 0;
  const b1 = bytes[offset + 1] ?? 0;
  const b2 = bytes[offset + 2] ?? 0;
  const b3 = bytes[offset + 3] ?? 0;
  return ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  const b0 = bytes[offset] ?? 0;
  const b1 = bytes[offset + 1] ?? 0;
  const b2 = bytes[offset + 2] ?? 0;
  const b3 = bytes[offset + 3] ?? 0;
  return (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
}

function normalizeRelativeToApp(rawPath: string): string {
  const posixPath = rawPath
    .replaceAll("\\", "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+$/, "");
  return posixPath === "." ? "" : posixPath;
}

function isMacOSExecutablePath(normalized: string): boolean {
  return /(?:^|\/)Contents\/MacOS\/[^/]+$/.test(normalized);
}

export function normalizeTargetArch(rawArch: string): NormalizedArch {
  const normalized = rawArch.trim().toLowerCase();
  if (normalized === "arm64" || normalized === "aarch64") {
    return { electronArch: "arm64", uvArch: "aarch64" };
  }
  if (normalized === "x64" || normalized === "x86_64" || normalized === "amd64") {
    return { electronArch: "x64", uvArch: "x86_64" };
  }
  throw new Error(`Unsupported macOS target architecture "${rawArch}" (expected arm64 or x64).`);
}

export function isMachOBuffer(header: Uint8Array): boolean {
  if (header.byteLength < 4) {
    return false;
  }
  const magic = readUint32BE(header, 0);
  if (
    magic === MH_MAGIC ||
    magic === MH_CIGAM ||
    magic === MH_MAGIC_64 ||
    magic === MH_CIGAM_64 ||
    magic === FAT_MAGIC_64 ||
    magic === FAT_CIGAM_64
  ) {
    return true;
  }
  if (magic === FAT_MAGIC || magic === FAT_CIGAM) {
    if (header.byteLength < 8) {
      return false;
    }
    const nfatArch = magic === FAT_MAGIC ? readUint32BE(header, 4) : readUint32LE(header, 4);
    return nfatArch >= 1 && nfatArch <= MAX_FAT_ARCH_COUNT;
  }
  return false;
}

export function resolveSigningConfig(
  env: NodeJS.ProcessEnv,
  options: { readonly requireSigning: boolean },
): SigningConfig {
  const identity = trimOrNull(env.APPLE_SIGNING_IDENTITY);
  const keychainPath = trimOrNull(env.APPLE_KEYCHAIN_PATH);
  if (identity !== null) {
    return { mode: "developer_id", identity, keychainPath };
  }
  if (options.requireSigning) {
    throw new Error("Developer ID signing was requested, but APPLE_SIGNING_IDENTITY is not set.");
  }
  return { mode: "adhoc" };
}

export function resolveNotarizationConfig(
  env: NodeJS.ProcessEnv,
  options: { readonly requireNotarize: boolean; readonly signingMode: SigningConfig["mode"] },
): NotarizationConfig {
  if (!options.requireNotarize) {
    return { mode: "skip" };
  }
  if (options.signingMode !== "developer_id") {
    throw new Error(
      "Notarization requires Developer ID signing (set APPLE_SIGNING_IDENTITY and pass --sign).",
    );
  }

  const keyPath = trimOrNull(env.APPLE_API_KEY_PATH);
  const keyId = trimOrNull(env.APPLE_API_KEY_ID);
  const issuer = trimOrNull(env.APPLE_API_ISSUER);
  const hasAnyApiKey = keyPath !== null || keyId !== null || issuer !== null;
  if (hasAnyApiKey) {
    const missing: string[] = [];
    if (keyPath === null) {
      missing.push("APPLE_API_KEY_PATH");
    }
    if (keyId === null) {
      missing.push("APPLE_API_KEY_ID");
    }
    if (issuer === null) {
      missing.push("APPLE_API_ISSUER");
    }
    if (missing.length > 0) {
      throw new Error(
        `Incomplete App Store Connect API key credentials: missing ${missing.join(", ")}.`,
      );
    }
  }

  const appleId = trimOrNull(env.APPLE_ID);
  const teamId = trimOrNull(env.APPLE_TEAM_ID);
  const password = trimOrNull(env.APPLE_APP_SPECIFIC_PASSWORD);
  const hasAnyAppleId = appleId !== null || teamId !== null || password !== null;
  if (hasAnyAppleId) {
    const missing: string[] = [];
    if (appleId === null) {
      missing.push("APPLE_ID");
    }
    if (teamId === null) {
      missing.push("APPLE_TEAM_ID");
    }
    if (password === null) {
      missing.push("APPLE_APP_SPECIFIC_PASSWORD");
    }
    if (missing.length > 0) {
      throw new Error(
        `Incomplete Apple ID notarization credentials: missing ${missing.join(", ")}.`,
      );
    }
  }

  const profile = trimOrNull(env.APPLE_NOTARY_KEYCHAIN_PROFILE);
  const keychainPath = trimOrNull(env.APPLE_KEYCHAIN_PATH);

  if (keyPath !== null && keyId !== null && issuer !== null) {
    return { mode: "api_key", keyPath, keyId, issuer };
  }
  if (profile !== null) {
    return { mode: "keychain_profile", profile, keychainPath };
  }
  if (appleId !== null && teamId !== null && password !== null) {
    return { mode: "apple_id", appleId, teamId, password };
  }

  throw new Error(
    "Notarization was requested, but no credentials were provided. Set APPLE_API_KEY_PATH/APPLE_API_KEY_ID/APPLE_API_ISSUER, APPLE_NOTARY_KEYCHAIN_PROFILE, or APPLE_ID/APPLE_TEAM_ID/APPLE_APP_SPECIFIC_PASSWORD.",
  );
}

export function classifySigningTarget(relativeToApp: string, isDirectory: boolean): SigningTarget {
  const normalized = normalizeRelativeToApp(relativeToApp);
  const depth = normalized === "" ? 0 : normalized.split("/").length;

  let entitlementKind: SigningEntitlementKind;
  if (normalized === "") {
    entitlementKind = "app";
  } else if (/Helper \(Plugin\)\.app(?:\/|$)/.test(normalized)) {
    entitlementKind = "plugin_helper";
  } else if (normalized.startsWith(STANDALONE_BACKEND_PREFIX)) {
    if (isDirectory) {
      entitlementKind = normalized.endsWith(".app") ? "python_executable" : "library";
    } else if (SHARED_LIBRARY_SUFFIX.test(normalized)) {
      entitlementKind = "library";
    } else {
      entitlementKind = "python_executable";
    }
  } else if ((isDirectory && normalized.endsWith(".app")) || isMacOSExecutablePath(normalized)) {
    entitlementKind = "app";
  } else {
    entitlementKind = "library";
  }

  let insideOutRank: number;
  if (isDirectory) {
    insideOutRank = normalized.endsWith(".framework") ? 2 : 3;
  } else if (isMacOSExecutablePath(normalized)) {
    insideOutRank = 4;
  } else if (SHARED_LIBRARY_SUFFIX.test(normalized)) {
    insideOutRank = 0;
  } else {
    insideOutRank = 1;
  }

  return {
    relativeToApp: normalized,
    isDirectory,
    entitlementKind,
    depth,
    insideOutRank,
  };
}

export function sortSigningTargets(targets: readonly SigningTarget[]): SigningTarget[] {
  return targets.toSorted((left, right) => {
    if (left.depth !== right.depth) {
      return right.depth - left.depth;
    }
    if (left.insideOutRank !== right.insideOutRank) {
      return left.insideOutRank - right.insideOutRank;
    }
    if (left.relativeToApp < right.relativeToApp) {
      return -1;
    }
    if (left.relativeToApp > right.relativeToApp) {
      return 1;
    }
    return 0;
  });
}

export function buildCodesignArgs(options: CodesignArgsOptions): string[] {
  if (options.targetPaths.length === 0) {
    throw new Error("codesign requires at least one target path.");
  }
  const hardenedRuntime = options.hardenedRuntime ?? true;
  const args = ["--force", "--sign"];

  if (options.signing.mode === "developer_id") {
    args.push(options.signing.identity);
    if (hardenedRuntime) {
      args.push("--options", "runtime");
    }
    args.push("--timestamp");
    if (options.signing.keychainPath !== null) {
      args.push("--keychain", options.signing.keychainPath);
    }
  } else {
    args.push("-");
    args.push("--timestamp=none");
  }

  if (
    options.entitlementsPath !== undefined &&
    options.entitlementsPath !== null &&
    options.entitlementsPath.length > 0
  ) {
    args.push("--entitlements", options.entitlementsPath);
  }

  args.push(...options.targetPaths);
  return args;
}

export function buildNotarytoolArgs(
  targetPath: string,
  config: ActiveNotarizationConfig,
): string[] {
  const args = ["notarytool", "submit", targetPath];
  switch (config.mode) {
    case "api_key":
      args.push("--key", config.keyPath, "--key-id", config.keyId, "--issuer", config.issuer);
      break;
    case "apple_id":
      args.push(
        "--apple-id",
        config.appleId,
        "--team-id",
        config.teamId,
        "--password",
        config.password,
      );
      break;
    case "keychain_profile":
      args.push("--keychain-profile", config.profile);
      if (config.keychainPath !== null) {
        args.push("--keychain", config.keychainPath);
      }
      break;
    default: {
      const exhaustive: never = config;
      return exhaustive;
    }
  }
  args.push("--wait", "--output-format", "json");
  return args;
}

export function parseNotarytoolOutput(stdout: string): NotarytoolResult {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      id: null,
      status: null,
      message: "notarytool returned empty output.",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      ok: false,
      id: null,
      status: null,
      message: `Could not parse notarytool JSON output: ${trimmed.slice(0, 200)}`,
    };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      id: null,
      status: null,
      message: "Unexpected notarytool JSON payload.",
    };
  }

  const record = parsed as Record<string, unknown>;
  const id = typeof record.id === "string" && record.id.trim().length > 0 ? record.id.trim() : null;
  const status =
    typeof record.status === "string" && record.status.trim().length > 0
      ? record.status.trim()
      : null;
  const message =
    typeof record.message === "string" && record.message.trim().length > 0
      ? record.message.trim()
      : null;

  if (status === "Accepted" && id !== null) {
    return { ok: true, id };
  }

  return {
    ok: false,
    id,
    status,
    message: message ?? `Notarization did not succeed (status: ${status ?? "unknown"}).`,
  };
}

export function buildDmgFilename(version: string, electronArch: ElectronArch): string {
  const trimmed = version.trim();
  if (trimmed.length === 0 || trimmed.includes("/") || trimmed.includes("\0")) {
    throw new Error(`Invalid release version for DMG filename: "${version}".`);
  }
  return `${MACOS_APP_NAME}-${trimmed}-darwin-${electronArch}.dmg`;
}

export function buildHdiutilCreateArgs(options: HdiutilCreateOptions): string[] {
  return [
    "create",
    "-volname",
    options.volumeName,
    "-srcfolder",
    options.srcFolder,
    "-ov",
    "-format",
    "UDZO",
    options.outputDmgPath,
  ];
}

function parseOtoolDIds(otoolDOutput: string): Set<string> {
  const ids = new Set<string>();
  for (const rawLine of otoolDOutput.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.endsWith(":")) {
      continue;
    }
    ids.add(trimmed);
  }
  return ids;
}

export function parseNonPortableDylibDeps(
  binaryPath: string,
  otoolLOutput: string,
  otoolDOutput: string,
): string[] {
  const selfIds = parseOtoolDIds(otoolDOutput);
  const flagged: string[] = [];
  const seen = new Set<string>();

  for (const rawLine of otoolLOutput.split(/\r?\n/)) {
    if (!/^\s+/.test(rawLine)) {
      continue;
    }
    const depPath = rawLine.replace(/\s+\(compatibility version .*$/, "").trim();
    if (depPath.length === 0 || depPath === binaryPath || selfIds.has(depPath)) {
      continue;
    }
    if (PORTABLE_DYLIB_PREFIXES.some((prefix) => depPath.startsWith(prefix))) {
      continue;
    }
    if (
      NON_PORTABLE_DYLIB_PREFIXES.some((prefix) => depPath.startsWith(prefix)) &&
      !seen.has(depPath)
    ) {
      seen.add(depPath);
      flagged.push(depPath);
    }
  }

  return flagged;
}

export interface BundleSymlink {
  readonly linkPath: string;
  readonly target: string;
}

export interface InvalidBundleSymlink {
  readonly linkPath: string;
  readonly target: string;
  readonly reason: string;
}

export function findInvalidBundleSymlinks(
  rootDir: string,
  links: readonly BundleSymlink[],
): InvalidBundleSymlink[] {
  const resolvedRoot = path.resolve(rootDir);
  const invalid: InvalidBundleSymlink[] = [];

  for (const link of links) {
    if (path.isAbsolute(link.target)) {
      invalid.push({
        linkPath: link.linkPath,
        target: link.target,
        reason: "symlink target must be relative inside the bundle",
      });
      continue;
    }
    const resolvedTarget = path.resolve(path.dirname(link.linkPath), link.target);
    const relative = path.relative(resolvedRoot, resolvedTarget);
    if (
      relative.length === 0 ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      invalid.push({
        linkPath: link.linkPath,
        target: link.target,
        reason: "symlink target escapes the bundle root",
      });
    }
  }

  return invalid;
}

export interface PackageDmgCliOptions {
  readonly arch: string;
  readonly sign: boolean;
  readonly notarize: boolean;
  readonly skipFrontendBuild: boolean;
  readonly outDir: string;
  readonly help: boolean;
}

export function buildStandaloneRuntimeManifest(options: {
  readonly version: string;
  readonly arch: ElectronArch;
}): StandaloneRuntimeManifest {
  const version = options.version.trim();
  if (version.length === 0 || version.includes("\0")) {
    throw new Error(`Invalid standalone runtime version: "${options.version}".`);
  }
  return {
    version,
    arch: options.arch,
    pythonRelativePath: STANDALONE_PYTHON_RELATIVE_PATH,
  };
}

function parseCpythonVersionParts(
  dirName: string,
  pythonVersion: string,
  uvArch: UvArch,
): number[] | null {
  const suffix = `-macos-${uvArch}-none`;
  if (!dirName.startsWith("cpython-") || !dirName.endsWith(suffix)) {
    return null;
  }
  const versionPart = dirName.slice("cpython-".length, -suffix.length);
  if (versionPart !== pythonVersion && !versionPart.startsWith(`${pythonVersion}.`)) {
    return null;
  }
  const segments = versionPart.split(".");
  if (segments.length === 0 || segments.some((segment) => !/^\d+$/.test(segment))) {
    return null;
  }
  return segments.map((segment) => Number.parseInt(segment, 10));
}

function compareVersionParts(left: readonly number[], right: readonly number[]): number {
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const a = left[i] ?? 0;
    const b = right[i] ?? 0;
    if (a !== b) {
      return a - b;
    }
  }
  return 0;
}

export function selectInstalledPythonDir(
  dirNames: readonly string[],
  pythonVersion: string,
  uvArch: UvArch,
): string | null {
  const candidates: Array<{ readonly name: string; readonly parts: readonly number[] }> = [];
  for (const name of dirNames) {
    const parts = parseCpythonVersionParts(name, pythonVersion, uvArch);
    if (parts !== null) {
      candidates.push({ name, parts });
    }
  }
  if (candidates.length === 0) {
    return null;
  }
  candidates.sort((left, right) => {
    const cmp = compareVersionParts(left.parts, right.parts);
    return cmp !== 0 ? cmp : left.name.localeCompare(right.name);
  });
  return candidates.at(-1)?.name ?? null;
}

export function parsePackageDmgCliArgs(
  argv: readonly string[],
  defaults: { readonly arch: string; readonly outDir: string },
): PackageDmgCliOptions {
  let arch = defaults.arch;
  let sign = false;
  let notarize = false;
  let skipFrontendBuild = false;
  let outDir = defaults.outDir;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined || arg === "--") {
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      help = true;
      continue;
    }
    if (arg === "--sign") {
      sign = true;
      continue;
    }
    if (arg === "--notarize") {
      notarize = true;
      continue;
    }
    if (arg === "--skip-frontend-build") {
      skipFrontendBuild = true;
      continue;
    }
    if (arg === "--arch") {
      const value = argv[i + 1];
      if (value === undefined || value.length === 0 || value.startsWith("-")) {
        throw new Error("--arch requires a value (arm64 or x64).");
      }
      arch = value;
      i += 1;
      continue;
    }
    if (arg.startsWith("--arch=")) {
      const value = arg.slice("--arch=".length);
      if (value.length === 0) {
        throw new Error("--arch requires a value (arm64 or x64).");
      }
      arch = value;
      continue;
    }
    if (arg === "--out-dir") {
      const value = argv[i + 1];
      if (value === undefined || value.length === 0 || value.startsWith("-")) {
        throw new Error("--out-dir requires a directory path.");
      }
      outDir = path.resolve(value);
      i += 1;
      continue;
    }
    if (arg.startsWith("--out-dir=")) {
      const value = arg.slice("--out-dir=".length);
      if (value.length === 0) {
        throw new Error("--out-dir requires a directory path.");
      }
      outDir = path.resolve(value);
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }

  return { arch, sign, notarize, skipFrontendBuild, outDir, help };
}

export function formatSha256File(digestHex: string, filename: string): string {
  const normalizedHex = digestHex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalizedHex)) {
    throw new Error(`Invalid SHA-256 hex digest: "${digestHex}".`);
  }
  const base = path.basename(filename.trim());
  if (base.length === 0 || base === "." || base === "..") {
    throw new Error(`Invalid filename for SHA-256 checksum: "${filename}".`);
  }
  return `${normalizedHex}  ${base}\n`;
}
