import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  findMissingCommands,
  findMissingFootageTools,
  FOOTAGE_TOOL_COMMANDS,
  type FootageToolName,
} from "./footageTools.js";
import type { StartupDialogContent } from "./startup.js";

export const BACKEND_COMMAND = "uv";
export const DEV_CHECKOUT_FILENAME = "dev-checkout.json";
export const STANDALONE_BACKEND_DIR = "backend";
export const STANDALONE_MANIFEST_FILENAME = "runtime.json";
export const STANDALONE_PYTHON_RELATIVE_PATH = "python/bin/python3";

const LOCAL_REQUIRED_COMMANDS = [BACKEND_COMMAND, ...FOOTAGE_TOOL_COMMANDS];
const CHECKOUT_FILES = ["pyproject.toml", "src/pb_tokei/annotate/frontend.py", "web/package.json"];
const STRIPPED_PYTHON_ENV_VARS = new Set([
  "PYTHONHOME",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "PYTHONUSERBASE",
  "VIRTUAL_ENV",
  "CONDA_PREFIX",
  "UV_PROJECT_ENVIRONMENT",
]);
// Shell startup and logout files can write to stdout. Bracket PATH with NUL markers.
const PATH_COMMAND = "/usr/bin/printf '\\000'; /usr/bin/printenv PATH; /usr/bin/printf '\\000'";

export interface LoginEnvironment {
  readonly shell: string | null;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  readonly homebrewPaths: readonly string[];
  readonly shellTimeoutMs?: number;
}

export interface StandaloneRuntimeManifest {
  readonly version: string;
  readonly arch: string;
  readonly pythonRelativePath: string;
}

export interface PackagedLaunchOptions {
  readonly appPath: string;
  readonly resourcesPath: string;
}

export type PackagedLaunchResult =
  | {
      readonly kind: "standalone";
      readonly pythonExecutable: string;
      readonly cwd: string;
      readonly env: NodeJS.ProcessEnv;
      readonly searchPath: readonly string[];
      readonly missingFootageTools: readonly FootageToolName[];
    }
  | {
      readonly kind: "local_checkout";
      readonly repoRoot: string;
      readonly env: NodeJS.ProcessEnv;
      readonly searchPath: readonly string[];
    }
  | { readonly kind: "error"; readonly dialog: StartupDialogContent };

export function defaultLoginEnvironment(): LoginEnvironment {
  return {
    shell: os.userInfo().shell,
    home: os.homedir(),
    env: process.env,
    homebrewPaths: ["/opt/homebrew/bin", "/usr/local/bin"],
  };
}

function pathExists(targetPath: string): boolean {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function isExecutableFile(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return isFile(filePath);
  } catch {
    return false;
  }
}

function isContainedWithin(rootDir: string, targetPath: string): boolean {
  const relative = path.relative(rootDir, targetPath);
  return (
    relative.length > 0 &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function readNonEmptyString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || value.includes("\0")) {
    return null;
  }
  return trimmed;
}

export function parseStandaloneRuntimeManifest(raw: unknown): StandaloneRuntimeManifest | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const version = readNonEmptyString(record, "version");
  const arch = readNonEmptyString(record, "arch");
  const pythonRelativePath = readNonEmptyString(record, "pythonRelativePath");
  if (version === null || arch === null || pythonRelativePath === null) {
    return null;
  }
  if (
    path.isAbsolute(pythonRelativePath) ||
    pythonRelativePath.startsWith("/") ||
    pythonRelativePath.startsWith("\\")
  ) {
    return null;
  }
  const normalizedPosix = path.posix.normalize(pythonRelativePath.replaceAll("\\", "/"));
  if (
    normalizedPosix === "." ||
    normalizedPosix === ".." ||
    normalizedPosix.startsWith("../") ||
    normalizedPosix.startsWith("/")
  ) {
    return null;
  }
  return { version, arch, pythonRelativePath };
}

function damagedBundleError(reason: string): PackagedLaunchResult {
  return {
    kind: "error",
    dialog: {
      title: "pb-tokei bundle damaged",
      message: "The standalone pb-tokei Python runtime is missing or damaged.",
      detail: `${reason}\nReinstall pb-tokei from the latest release disk image.`,
    },
  };
}

function resolveStandalonePython(
  backendDir: string,
  manifestPath: string,
):
  | { readonly kind: "ok"; readonly pythonExecutable: string }
  | { readonly kind: "error"; readonly reason: string } {
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    return { kind: "error", reason: `Could not read ${STANDALONE_MANIFEST_FILENAME}.` };
  }

  const manifest = parseStandaloneRuntimeManifest(rawManifest);
  if (manifest === null) {
    return {
      kind: "error",
      reason: `${STANDALONE_MANIFEST_FILENAME} is invalid or points outside the bundled backend.`,
    };
  }

  const resolvedBackendDir = path.resolve(backendDir);
  const resolvedPython = path.resolve(resolvedBackendDir, manifest.pythonRelativePath);
  if (!isContainedWithin(resolvedBackendDir, resolvedPython)) {
    return {
      kind: "error",
      reason: "The runtime manifest points outside the bundled backend directory.",
    };
  }

  if (!isExecutableFile(resolvedPython)) {
    return {
      kind: "error",
      reason: `Bundled Python executable is missing or not executable: ${manifest.pythonRelativePath}.`,
    };
  }

  try {
    const realBackendDir = fs.realpathSync(resolvedBackendDir);
    const realPython = fs.realpathSync(resolvedPython);
    if (!isContainedWithin(realBackendDir, realPython)) {
      return {
        kind: "error",
        reason: "The bundled Python executable symlink escapes the backend directory.",
      };
    }
  } catch {
    return {
      kind: "error",
      reason: `Could not resolve bundled Python executable: ${manifest.pythonRelativePath}.`,
    };
  }

  return { kind: "ok", pythonExecutable: resolvedPython };
}

function buildStandaloneEnv(
  baseEnv: NodeJS.ProcessEnv,
  searchPath: readonly string[],
): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!STRIPPED_PYTHON_ENV_VARS.has(key) && !key.startsWith("DYLD_")) {
      cleaned[key] = value;
    }
  }
  cleaned.PATH = searchPath.join(path.delimiter);
  return cleaned;
}

function readCheckoutPath(appPath: string): string | null {
  try {
    const value: unknown = JSON.parse(
      fs.readFileSync(path.join(appPath, DEV_CHECKOUT_FILENAME), "utf8"),
    );
    return typeof value === "string" && path.isAbsolute(value) ? value : null;
  } catch {
    return null;
  }
}

function readLoginPath({
  shell,
  home,
  env,
  shellTimeoutMs = 5000,
}: LoginEnvironment): Promise<string> {
  if (shell === null || !path.isAbsolute(shell)) {
    return Promise.resolve("");
  }

  return new Promise((resolve) => {
    const child = execFile(
      shell,
      ["-ilc", PATH_COMMAND],
      { cwd: home, env, timeout: shellTimeoutMs, killSignal: "SIGKILL" },
      (_error, stdout) => {
        const framedPath = /\0([^\0]*)\0/.exec(stdout)?.[1];
        resolve(framedPath?.replace(/\n$/, "") ?? "");
      },
    );
    child.stdin?.end();
  });
}

export async function resolveLoginSearchPath(
  login: LoginEnvironment = defaultLoginEnvironment(),
): Promise<string[]> {
  const loginPath = await readLoginPath(login);
  const directories = [
    ...loginPath.split(path.delimiter),
    ...(login.env.PATH ?? "").split(path.delimiter),
    path.join(login.home, ".local", "bin"),
    path.join(login.home, ".cargo", "bin"),
    ...login.homebrewPaths,
  ];
  return [...new Set(directories.filter((directory) => path.isAbsolute(directory)))];
}

export async function preparePackagedLaunch(
  options: PackagedLaunchOptions,
  login: LoginEnvironment = defaultLoginEnvironment(),
): Promise<PackagedLaunchResult> {
  const backendDir = path.join(options.resourcesPath, STANDALONE_BACKEND_DIR);
  const manifestPath = path.join(backendDir, STANDALONE_MANIFEST_FILENAME);
  if (pathExists(backendDir) || pathExists(manifestPath)) {
    const resolved = resolveStandalonePython(backendDir, manifestPath);
    if (resolved.kind === "error") {
      return damagedBundleError(resolved.reason);
    }

    const searchPath = await resolveLoginSearchPath(login);
    const env = buildStandaloneEnv(login.env, searchPath);
    const missingFootageTools = findMissingFootageTools(searchPath, isExecutableFile);
    return {
      kind: "standalone",
      pythonExecutable: resolved.pythonExecutable,
      cwd: login.home,
      env,
      searchPath,
      missingFootageTools,
    };
  }

  const repoRoot = readCheckoutPath(options.appPath);
  if (repoRoot === null || !CHECKOUT_FILES.every((file) => isFile(path.join(repoRoot, file)))) {
    return {
      kind: "error",
      dialog: {
        title: "pb-tokei checkout unavailable",
        message: "pb-tokei needs the source checkout that built this app.",
        detail: [
          repoRoot === null
            ? "The app is missing a valid checkout path."
            : `Expected checkout: ${repoRoot}`,
          "Run `cd desktop && bun run package:mac` from the checkout to rebuild the app.",
        ].join("\n"),
      },
    };
  }

  const searchPath = await resolveLoginSearchPath(login);
  const missing = findMissingCommands(LOCAL_REQUIRED_COMMANDS, searchPath, isExecutableFile);
  if (missing.length > 0) {
    return {
      kind: "error",
      dialog: {
        title: "pb-tokei prerequisites missing",
        message: `Could not find these commands on PATH: ${missing.join(", ")}.`,
        detail:
          "Follow the Quick start in the pb-tokei README to install the missing tools, then reopen the app. ffprobe comes with ffmpeg.",
      },
    };
  }

  return {
    kind: "local_checkout",
    repoRoot,
    env: { ...login.env, PATH: searchPath.join(path.delimiter) },
    searchPath,
  };
}
