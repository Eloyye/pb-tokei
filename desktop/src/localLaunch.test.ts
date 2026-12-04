import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, assert, beforeEach, describe, expect, it } from "vitest";
import { prepareLocalLaunch } from "./localLaunch.js";

const COMMANDS = ["uv", "ffmpeg", "ffprobe", "yt-dlp"];

function writeFile(filename: string, contents = "", mode = 0o644): void {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, contents, { mode });
}

function installCommands(directory: string, commands: readonly string[]): void {
  for (const command of commands) {
    writeFile(path.join(directory, command), "#!/bin/sh\nexit 0\n", 0o755);
  }
}

describe("prepareLocalLaunch", () => {
  let temp: string;
  let repoRoot: string;
  let appPath: string;
  let home: string;

  beforeEach(() => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "pb-tokei-local-launch-"));
    repoRoot = path.join(temp, "source checkout");
    appPath = path.join(temp, "pb-tokei.app");
    home = path.join(temp, "home");
    fs.mkdirSync(home);
    writeFile(path.join(appPath, "dev-checkout.json"), JSON.stringify(repoRoot));
    writeFile(path.join(repoRoot, "pyproject.toml"));
    writeFile(path.join(repoRoot, "src/pb_tokei/annotate/frontend.py"));
    writeFile(path.join(repoRoot, "web/package.json"));
  });

  afterEach(() => {
    fs.rmSync(temp, { recursive: true, force: true });
  });

  it("opens the checkout recorded by Forge from a separate packaged directory", async () => {
    const stagingPath = path.join(temp, "package staging");
    const tools = path.join(temp, "bin");
    fs.mkdirSync(stagingPath);
    installCommands(tools, COMMANDS);
    const configUrl = new URL("../forge.config.mjs", import.meta.url);
    const { default: forgeConfig } = await import(configUrl.href);
    await forgeConfig.hooks.packageAfterCopy(forgeConfig, stagingPath, "", "darwin");

    const launch = await prepareLocalLaunch(stagingPath, {
      home,
      shell: null,
      env: { PATH: tools },
      homebrewPaths: [],
    });

    expect(launch).toMatchObject({
      kind: "ready",
      repoRoot: path.resolve(import.meta.dirname, "../.."),
    });
  });

  it("recovers PATH despite noisy shell startup and a non-zero exit after printing it", async () => {
    const tools = path.join(home, "custom tools");
    const shell = path.join(temp, "login-shell");
    installCommands(tools, COMMANDS);
    writeFile(
      shell,
      `#!/bin/sh
printf 'hello from shell startup\\n'
export PATH="$HOME/custom tools:relative::/usr/bin"
export SHELL_PROFILE_VAR=ignore-me
/bin/sh -c "$2"
printf 'goodbye from shell\\n'
exit 1
`,
      0o755,
    );

    const launch = await prepareLocalLaunch(appPath, {
      home,
      shell,
      env: { HOME: home, PATH: "/usr/bin:/bin", PB_TOKEI_STATE_DIR: temp },
      homebrewPaths: [],
    });

    assert(launch.kind === "ready");
    expect(launch.repoRoot).toBe(repoRoot);
    const searchPath = launch.env.PATH?.split(path.delimiter);
    expect(searchPath?.slice(0, 3)).toEqual([tools, "/usr/bin", "/bin"]);
    expect(searchPath?.every((entry) => path.isAbsolute(entry))).toBe(true);
    expect(launch.env.PB_TOKEI_STATE_DIR).toBe(temp);
    expect(launch.env.SHELL_PROFILE_VAR).toBeUndefined();
  });

  it("falls back to conventional tool locations if the shell cannot start", async () => {
    const localBin = path.join(home, ".local", "bin");
    const homebrew = path.join(temp, "brew", "bin");
    installCommands(localBin, ["uv"]);
    installCommands(homebrew, ["ffmpeg", "ffprobe", "yt-dlp"]);

    const launch = await prepareLocalLaunch(appPath, {
      home,
      shell: path.join(temp, "missing-shell"),
      env: { PATH: "/usr/bin:/bin" },
      homebrewPaths: [homebrew],
    });

    assert(launch.kind === "ready");
    expect(launch.env.PATH?.split(path.delimiter)).toEqual(
      expect.arrayContaining([localBin, homebrew]),
    );
  });

  it.each([
    ["exits", "exit 1"],
    ["hangs", "exec /bin/sleep 60"],
  ])("discards incomplete PATH output when the shell %s", async (_behavior, finish) => {
    const fallback = path.join(temp, "bin");
    const shell = path.join(temp, "login-shell");
    const partialPath = path.join(home, "login-bin");
    installCommands(fallback, COMMANDS);
    writeFile(shell, `#!/bin/sh\nprintf '\\000%s\\n' "$HOME/login-bin"\n${finish}\n`, 0o755);

    const launch = await prepareLocalLaunch(appPath, {
      home,
      shell,
      env: { HOME: home, PATH: fallback },
      homebrewPaths: [],
      shellTimeoutMs: 250,
    });

    assert(launch.kind === "ready");
    expect(launch.env.PATH?.split(path.delimiter)).toContain(fallback);
    expect(launch.env.PATH?.split(path.delimiter)).not.toContain(partialPath);
  });

  it("reports unavailable or non-executable prerequisites", async () => {
    const tools = path.join(temp, "bin");
    installCommands(tools, ["uv", "ffmpeg"]);
    writeFile(path.join(tools, "ffprobe"));
    fs.mkdirSync(path.join(tools, "yt-dlp"));

    const launch = await prepareLocalLaunch(appPath, {
      home,
      shell: null,
      env: { PATH: tools },
      homebrewPaths: [],
    });

    expect(launch).toMatchObject({
      kind: "error",
      dialog: { message: expect.stringContaining("ffprobe, yt-dlp") },
    });
  });

  it("reports where the checkout is expected after it moves", async () => {
    fs.renameSync(repoRoot, path.join(temp, "moved checkout"));

    const launch = await prepareLocalLaunch(appPath, {
      home,
      shell: null,
      env: {},
      homebrewPaths: [],
    });

    expect(launch).toMatchObject({
      kind: "error",
      dialog: { detail: expect.stringContaining(repoRoot) },
    });
  });

  it("rejects a relative path in the bundle metadata", async () => {
    writeFile(path.join(appPath, "dev-checkout.json"), JSON.stringify("../../checkout"));

    const launch = await prepareLocalLaunch(appPath, {
      home,
      shell: null,
      env: {},
      homebrewPaths: [],
    });

    expect(launch).toMatchObject({
      kind: "error",
      dialog: { title: "pb-tokei checkout unavailable" },
    });
  });
});
