import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, assert, beforeEach, describe, expect, it } from "vitest";
import {
  DEV_CHECKOUT_FILENAME,
  parseStandaloneRuntimeManifest,
  preparePackagedLaunch,
  STANDALONE_BACKEND_DIR,
  STANDALONE_MANIFEST_FILENAME,
} from "./localLaunch.js";

const COMMANDS = ["uv", "ffmpeg", "ffprobe", "yt-dlp"];
const FOOTAGE_COMMANDS = ["ffmpeg", "ffprobe", "yt-dlp"];

function writeFile(filename: string, contents = "", mode = 0o644): void {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, contents, { mode });
}

function installCommands(directory: string, commands: readonly string[]): void {
  for (const command of commands) {
    writeFile(path.join(directory, command), "#!/bin/sh\nexit 0\n", 0o755);
  }
}

function installStandaloneBackend(
  resourcesPath: string,
  manifest: Record<string, unknown> = {
    version: "0.3.0",
    arch: "arm64",
    pythonRelativePath: "python/bin/python3",
  },
  createPythonExecutable = true,
): { readonly backendDir: string; readonly pythonPath: string } {
  const backendDir = path.join(resourcesPath, STANDALONE_BACKEND_DIR);
  const pythonPath = path.join(backendDir, "python/bin/python3");
  writeFile(path.join(backendDir, STANDALONE_MANIFEST_FILENAME), JSON.stringify(manifest));
  if (createPythonExecutable) {
    writeFile(pythonPath, "#!/bin/sh\nexit 0\n", 0o755);
  }
  return { backendDir, pythonPath };
}

describe("parseStandaloneRuntimeManifest", () => {
  it("accepts a valid relative manifest", () => {
    expect(
      parseStandaloneRuntimeManifest({
        version: "0.3.0",
        arch: "arm64",
        pythonRelativePath: "python/bin/python3",
      }),
    ).toEqual({
      version: "0.3.0",
      arch: "arm64",
      pythonRelativePath: "python/bin/python3",
    });
  });

  it("rejects non-objects, missing fields, absolute paths, NUL bytes, and traversal", () => {
    expect(parseStandaloneRuntimeManifest(null)).toBeNull();
    expect(parseStandaloneRuntimeManifest("string")).toBeNull();
    expect(parseStandaloneRuntimeManifest([])).toBeNull();
    expect(
      parseStandaloneRuntimeManifest({
        version: "",
        arch: "arm64",
        pythonRelativePath: "python/bin/python3",
      }),
    ).toBeNull();
    expect(
      parseStandaloneRuntimeManifest({
        version: "0.3.0",
        arch: " ",
        pythonRelativePath: "python/bin/python3",
      }),
    ).toBeNull();
    expect(
      parseStandaloneRuntimeManifest({
        version: "0.3.0",
        arch: "arm64",
        pythonRelativePath: "/usr/bin/python3",
      }),
    ).toBeNull();
    expect(
      parseStandaloneRuntimeManifest({
        version: "0.3.0",
        arch: "arm64",
        pythonRelativePath: "\\windows\\python.exe",
      }),
    ).toBeNull();
    expect(
      parseStandaloneRuntimeManifest({
        version: "0.3.0",
        arch: "arm64",
        pythonRelativePath: "python/bin/python3\0",
      }),
    ).toBeNull();
    expect(
      parseStandaloneRuntimeManifest({
        version: "0.3.0",
        arch: "arm64",
        pythonRelativePath: "../../bin/sh",
      }),
    ).toBeNull();
    expect(
      parseStandaloneRuntimeManifest({
        version: "0.3.0",
        arch: "arm64",
        pythonRelativePath: "python/../../../bin/sh",
      }),
    ).toBeNull();
    expect(
      parseStandaloneRuntimeManifest({ version: "0.3.0", arch: "arm64", pythonRelativePath: "." }),
    ).toBeNull();
  });
});

describe("preparePackagedLaunch", () => {
  let temp: string;
  let repoRoot: string;
  let appPath: string;
  let resourcesPath: string;
  let home: string;

  beforeEach(() => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "pb-tokei-packaged-launch-"));
    repoRoot = path.join(temp, "source checkout");
    resourcesPath = path.join(temp, "pb-tokei.app", "Contents", "Resources");
    appPath = path.join(resourcesPath, "app.asar");
    home = path.join(temp, "home");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(appPath, { recursive: true });
    writeFile(path.join(appPath, DEV_CHECKOUT_FILENAME), JSON.stringify(repoRoot));
    writeFile(path.join(repoRoot, "pyproject.toml"));
    writeFile(path.join(repoRoot, "src/pb_tokei/annotate/frontend.py"));
    writeFile(path.join(repoRoot, "web/package.json"));
  });

  afterEach(() => {
    fs.rmSync(temp, { recursive: true, force: true });
  });

  describe("standalone runtime mode", () => {
    it("launches bundled Python without dev-checkout.json or uv, strips host Python env, and uses home as cwd", async () => {
      fs.rmSync(path.join(appPath, DEV_CHECKOUT_FILENAME));
      const { pythonPath } = installStandaloneBackend(resourcesPath);
      const tools = path.join(temp, "tools");
      installCommands(tools, FOOTAGE_COMMANDS);

      const launch = await preparePackagedLaunch(
        { appPath, resourcesPath },
        {
          home,
          shell: null,
          env: {
            PATH: tools,
            PB_TOKEI_STATE_DIR: temp,
            PYTHONHOME: "/bad/pythonhome",
            PYTHONPATH: "/bad/pythonpath",
            PYTHONSTARTUP: "/bad/startup.py",
            PYTHONUSERBASE: "/bad/userbase",
            VIRTUAL_ENV: "/bad/venv",
            CONDA_PREFIX: "/bad/conda",
            UV_PROJECT_ENVIRONMENT: "/bad/uv-env",
            DYLD_INSERT_LIBRARIES: "/bad/inject.dylib",
            DYLD_LIBRARY_PATH: "/bad/lib",
          },
          homebrewPaths: [],
        },
      );

      assert(launch.kind === "standalone");
      expect(launch.pythonExecutable).toBe(pythonPath);
      expect(launch.cwd).toBe(home);
      expect(launch.missingFootageTools).toEqual([]);
      expect(launch.searchPath).toContain(tools);
      expect(launch.env.PATH?.split(path.delimiter)).toContain(tools);
      expect(launch.env.PB_TOKEI_STATE_DIR).toBe(temp);
      expect(launch.env.PYTHONHOME).toBeUndefined();
      expect(launch.env.PYTHONPATH).toBeUndefined();
      expect(launch.env.PYTHONSTARTUP).toBeUndefined();
      expect(launch.env.PYTHONUSERBASE).toBeUndefined();
      expect(launch.env.VIRTUAL_ENV).toBeUndefined();
      expect(launch.env.CONDA_PREFIX).toBeUndefined();
      expect(launch.env.UV_PROJECT_ENVIRONMENT).toBeUndefined();
      expect(launch.env.DYLD_INSERT_LIBRARIES).toBeUndefined();
      expect(launch.env.DYLD_LIBRARY_PATH).toBeUndefined();
    });

    it("succeeds and reports missingFootageTools when ffmpeg or yt-dlp are absent", async () => {
      fs.rmSync(path.join(appPath, DEV_CHECKOUT_FILENAME));
      const { pythonPath } = installStandaloneBackend(resourcesPath);
      const tools = path.join(temp, "tools");
      installCommands(tools, ["ffprobe"]);

      const launch = await preparePackagedLaunch(
        { appPath, resourcesPath },
        {
          home,
          shell: null,
          env: { PATH: tools },
          homebrewPaths: [],
        },
      );

      assert(launch.kind === "standalone");
      expect(launch.pythonExecutable).toBe(pythonPath);
      expect(launch.missingFootageTools).toEqual(["ffmpeg", "yt-dlp"]);
    });

    it("fails with bundle damaged and does not fall back to dev-checkout.json when runtime.json is corrupt", async () => {
      const backendDir = path.join(resourcesPath, STANDALONE_BACKEND_DIR);
      writeFile(path.join(backendDir, STANDALONE_MANIFEST_FILENAME), "{not-json");
      const tools = path.join(temp, "tools");
      installCommands(tools, COMMANDS);

      const launch = await preparePackagedLaunch(
        { appPath, resourcesPath },
        { home, shell: null, env: { PATH: tools }, homebrewPaths: [] },
      );

      expect(launch).toMatchObject({
        kind: "error",
        dialog: { title: "pb-tokei bundle damaged" },
      });
    });

    it("fails with bundle damaged when bundled Python executable is missing or not executable", async () => {
      installStandaloneBackend(resourcesPath, undefined, false);
      const tools = path.join(temp, "tools");
      installCommands(tools, COMMANDS);

      const missingLaunch = await preparePackagedLaunch(
        { appPath, resourcesPath },
        { home, shell: null, env: { PATH: tools }, homebrewPaths: [] },
      );
      expect(missingLaunch).toMatchObject({
        kind: "error",
        dialog: { title: "pb-tokei bundle damaged" },
      });

      writeFile(
        path.join(resourcesPath, STANDALONE_BACKEND_DIR, "python/bin/python3"),
        "#!/bin/sh\n",
        0o644,
      );
      const nonExecLaunch = await preparePackagedLaunch(
        { appPath, resourcesPath },
        { home, shell: null, env: { PATH: tools }, homebrewPaths: [] },
      );
      expect(nonExecLaunch).toMatchObject({
        kind: "error",
        dialog: { title: "pb-tokei bundle damaged" },
      });
    });

    it("rejects path traversal and escaping symlinks in runtime.json without falling back", async () => {
      installStandaloneBackend(
        resourcesPath,
        { version: "0.3.0", arch: "arm64", pythonRelativePath: "../../bin/sh" },
        false,
      );
      const tools = path.join(temp, "tools");
      installCommands(tools, COMMANDS);

      const traversalLaunch = await preparePackagedLaunch(
        { appPath, resourcesPath },
        { home, shell: null, env: { PATH: tools }, homebrewPaths: [] },
      );
      expect(traversalLaunch).toMatchObject({
        kind: "error",
        dialog: { title: "pb-tokei bundle damaged" },
      });

      const externalBin = path.join(temp, "outside-python");
      writeFile(externalBin, "#!/bin/sh\nexit 0\n", 0o755);
      const backendDir = path.join(resourcesPath, STANDALONE_BACKEND_DIR);
      writeFile(
        path.join(backendDir, STANDALONE_MANIFEST_FILENAME),
        JSON.stringify({
          version: "0.3.0",
          arch: "arm64",
          pythonRelativePath: "python/bin/python3",
        }),
      );
      fs.mkdirSync(path.join(backendDir, "python", "bin"), { recursive: true });
      fs.symlinkSync(externalBin, path.join(backendDir, "python", "bin", "python3"));

      const symlinkEscapeLaunch = await preparePackagedLaunch(
        { appPath, resourcesPath },
        { home, shell: null, env: { PATH: tools }, homebrewPaths: [] },
      );
      expect(symlinkEscapeLaunch).toMatchObject({
        kind: "error",
        dialog: { title: "pb-tokei bundle damaged" },
      });
    });
  });

  describe("local checkout mode", () => {
    it("opens the checkout recorded by Forge from a separate packaged directory", async () => {
      const stagingPath = path.join(temp, "package staging");
      const emptyResources = path.join(temp, "empty-resources");
      const tools = path.join(temp, "bin");
      fs.mkdirSync(stagingPath);
      fs.mkdirSync(emptyResources);
      installCommands(tools, COMMANDS);
      const configUrl = new URL("../forge.config.mjs", import.meta.url);
      const { createForgeConfig } = await import(configUrl.href);
      const forgeConfig = createForgeConfig({});
      await forgeConfig.hooks.packageAfterCopy(forgeConfig, stagingPath, "", "darwin");

      const launch = await preparePackagedLaunch(
        { appPath: stagingPath, resourcesPath: emptyResources },
        {
          home,
          shell: null,
          env: { PATH: tools },
          homebrewPaths: [],
        },
      );

      expect(launch).toMatchObject({
        kind: "local_checkout",
        repoRoot: path.resolve(import.meta.dirname, "../.."),
      });
    });

    it("skips dev-checkout.json in Forge config when PB_TOKEI_STANDALONE=1 is set", async () => {
      const stagingPath = path.join(temp, "standalone-staging");
      fs.mkdirSync(stagingPath);

      const configUrl = new URL("../forge.config.mjs", import.meta.url);
      const { createForgeConfig } = await import(configUrl.href);
      const standaloneConfig = createForgeConfig({
        PB_TOKEI_STANDALONE: "1",
      });

      expect(standaloneConfig.packagerConfig.appBundleId).toBe("io.github.eloyye.pb-tokei");
      expect(standaloneConfig.packagerConfig.appCategoryType).toBe(
        "public.app-category.productivity",
      );

      await standaloneConfig.hooks.packageAfterCopy(standaloneConfig, stagingPath, "", "darwin");
      expect(fs.existsSync(path.join(stagingPath, DEV_CHECKOUT_FILENAME))).toBe(false);

      const localConfig = createForgeConfig({});
      await localConfig.hooks.packageAfterCopy(localConfig, stagingPath, "", "darwin");
      expect(fs.existsSync(path.join(stagingPath, DEV_CHECKOUT_FILENAME))).toBe(true);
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

      const launch = await preparePackagedLaunch(
        { appPath, resourcesPath },
        {
          home,
          shell,
          env: { HOME: home, PATH: "/usr/bin:/bin", PB_TOKEI_STATE_DIR: temp },
          homebrewPaths: [],
        },
      );

      assert(launch.kind === "local_checkout");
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

      const launch = await preparePackagedLaunch(
        { appPath, resourcesPath },
        {
          home,
          shell: path.join(temp, "missing-shell"),
          env: { PATH: "/usr/bin:/bin" },
          homebrewPaths: [homebrew],
        },
      );

      assert(launch.kind === "local_checkout");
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

      const launch = await preparePackagedLaunch(
        { appPath, resourcesPath },
        {
          home,
          shell,
          env: { HOME: home, PATH: fallback },
          homebrewPaths: [],
          shellTimeoutMs: 250,
        },
      );

      assert(launch.kind === "local_checkout");
      expect(launch.env.PATH?.split(path.delimiter)).toContain(fallback);
      expect(launch.env.PATH?.split(path.delimiter)).not.toContain(partialPath);
    });

    it("reports unavailable or non-executable prerequisites", async () => {
      const tools = path.join(temp, "bin");
      installCommands(tools, ["uv", "ffmpeg"]);
      writeFile(path.join(tools, "ffprobe"));
      fs.mkdirSync(path.join(tools, "yt-dlp"));

      const launch = await preparePackagedLaunch(
        { appPath, resourcesPath },
        {
          home,
          shell: null,
          env: { PATH: tools },
          homebrewPaths: [],
        },
      );

      expect(launch).toMatchObject({
        kind: "error",
        dialog: { message: expect.stringContaining("ffprobe, yt-dlp") },
      });
    });

    it("reports where the checkout is expected after it moves", async () => {
      fs.renameSync(repoRoot, path.join(temp, "moved checkout"));

      const launch = await preparePackagedLaunch(
        { appPath, resourcesPath },
        {
          home,
          shell: null,
          env: {},
          homebrewPaths: [],
        },
      );

      expect(launch).toMatchObject({
        kind: "error",
        dialog: { detail: expect.stringContaining(repoRoot) },
      });
    });

    it("rejects a relative path in the bundle metadata", async () => {
      writeFile(path.join(appPath, DEV_CHECKOUT_FILENAME), JSON.stringify("../../checkout"));

      const launch = await preparePackagedLaunch(
        { appPath, resourcesPath },
        {
          home,
          shell: null,
          env: {},
          homebrewPaths: [],
        },
      );

      expect(launch).toMatchObject({
        kind: "error",
        dialog: { title: "pb-tokei checkout unavailable" },
      });
    });
  });
});
