import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { StartupDialogContent } from "./startup.js";

export const BACKEND_COMMAND = "uv";

const REQUIRED_COMMANDS = [BACKEND_COMMAND, "ffmpeg", "ffprobe", "yt-dlp"];
const CHECKOUT_FILES = ["pyproject.toml", "src/pb_tokei/annotate/frontend.py", "web/package.json"];
// Shell startup and logout files can write to stdout. Bracket PATH with NUL markers.
const PATH_COMMAND = "/usr/bin/printf '\\000'; /usr/bin/printenv PATH; /usr/bin/printf '\\000'";

interface LoginEnvironment {
  readonly shell: string | null;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  readonly homebrewPaths: readonly string[];
  readonly shellTimeoutMs?: number;
}

type LocalLaunchResult =
  | { readonly kind: "ready"; readonly repoRoot: string; readonly env: NodeJS.ProcessEnv }
  | { readonly kind: "error"; readonly dialog: StartupDialogContent };

function readCheckoutPath(appPath: string): string | null {
  try {
    const value: unknown = JSON.parse(
      fs.readFileSync(path.join(appPath, "dev-checkout.json"), "utf8"),
    );
    return typeof value === "string" && path.isAbsolute(value) ? value : null;
  } catch {
    return null;
  }
}

function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isExecutable(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return isFile(filePath);
  } catch {
    return false;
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

export async function prepareLocalLaunch(
  appPath: string,
  login: LoginEnvironment = {
    shell: os.userInfo().shell,
    home: os.homedir(),
    env: process.env,
    homebrewPaths: ["/opt/homebrew/bin", "/usr/local/bin"],
  },
): Promise<LocalLaunchResult> {
  const repoRoot = readCheckoutPath(appPath);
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

  const loginPath = await readLoginPath(login);
  const directories = [
    ...loginPath.split(path.delimiter),
    ...(login.env.PATH ?? "").split(path.delimiter),
    path.join(login.home, ".local", "bin"),
    path.join(login.home, ".cargo", "bin"),
    ...login.homebrewPaths,
  ];
  const searchPath = [...new Set(directories.filter((directory) => path.isAbsolute(directory)))];
  const missing = REQUIRED_COMMANDS.filter(
    (command) => !searchPath.some((directory) => isExecutable(path.join(directory, command))),
  );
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

  return { kind: "ready", repoRoot, env: { ...login.env, PATH: searchPath.join(path.delimiter) } };
}
