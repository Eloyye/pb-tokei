import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { STANDALONE_BACKEND_DIR, STANDALONE_MANIFEST_FILENAME } from "../dist/localLaunch.js";
import {
  buildCodesignArgs,
  buildDmgFilename,
  buildHdiutilCreateArgs,
  buildNotarytoolArgs,
  classifySigningTarget,
  findInvalidBundleSymlinks,
  formatSha256File,
  isMachOBuffer,
  MACOS_APP_NAME,
  normalizeTargetArch,
  parseNonPortableDylibDeps,
  parseNotarytoolOutput,
  resolveNotarizationConfig,
  resolveSigningConfig,
  sortSigningTargets,
} from "../dist/macosRelease.js";

const execFileAsync = promisify(execFile);

const DESKTOP_DIR = path.resolve(import.meta.dirname, "..");
const REPO_ROOT = path.resolve(DESKTOP_DIR, "..");
const WEB_DIR = path.join(REPO_ROOT, "web");
const BUILD_DIR = path.join(DESKTOP_DIR, "build");
const DEFAULT_OUT_DIR = path.join(DESKTOP_DIR, "out");
const LIBRARY_CODESIGN_BATCH_SIZE = 40;
const OTOOL_CONCURRENCY = 8;
const MAX_EXEC_BUFFER = 64 * 1024 * 1024;

const ENTITLEMENTS_BY_KIND = {
  app: path.join(BUILD_DIR, "entitlements.mac.plist"),
  plugin_helper: path.join(BUILD_DIR, "entitlements.mac.plugin.plist"),
  python_executable: path.join(BUILD_DIR, "entitlements.python.plist"),
  library: null,
};

const BUNDLE_DIRECTORY_SUFFIXES = [".app", ".framework", ".xpc", ".appex"];

function printUsage() {
  console.log(
    [
      "Usage: node scripts/package-dmg.mjs [options]",
      "",
      "Options:",
      "  --arch <arm64|x64>      Target macOS architecture (default: host process.arch)",
      "  --sign                  Require Developer ID signing via APPLE_SIGNING_IDENTITY",
      "  --notarize              Notarize and staple .app and .dmg (requires --sign)",
      "  --skip-frontend-build   Fail instead of building web/ when static assets are stale",
      "  --out-dir <path>        Output directory for .dmg, .sha256, and staging (default: desktop/out)",
      "  -h, --help              Show this help text",
    ].join("\n"),
  );
}

function parseCliArgs(argv) {
  let arch = process.arch;
  let sign = false;
  let notarize = false;
  let skipFrontendBuild = false;
  let outDir = DEFAULT_OUT_DIR;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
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
      if (!value || value.startsWith("-")) {
        throw new Error("--arch requires a value (arm64 or x64).");
      }
      arch = value;
      i += 1;
      continue;
    }
    if (arg.startsWith("--arch=")) {
      arch = arg.slice("--arch=".length);
      continue;
    }
    if (arg === "--out-dir") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error("--out-dir requires a directory path.");
      }
      outDir = path.resolve(value);
      i += 1;
      continue;
    }
    if (arg.startsWith("--out-dir=")) {
      const value = arg.slice("--out-dir=".length);
      if (!value) {
        throw new Error("--out-dir requires a directory path.");
      }
      outDir = path.resolve(value);
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }

  return { arch, sign, notarize, skipFrontendBuild, outDir, help };
}

const REDACTED_FLAGS = new Set(["--password"]);

function formatCommandForError(command, args) {
  const sanitized = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    sanitized.push(arg);
    if (REDACTED_FLAGS.has(arg) && i + 1 < args.length) {
      sanitized.push("<redacted>");
      i += 1;
    }
  }
  return `${command} ${sanitized.join(" ")}`;
}

async function runCommand(command, args, options = {}) {
  const { cwd = REPO_ROOT, env = process.env, allowFailure = false } = options;
  try {
    const result = await execFileAsync(command, args, {
      cwd,
      env,
      maxBuffer: MAX_EXEC_BUFFER,
    });
    return { exitCode: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const exitCode = typeof error.code === "number" ? error.code : 1;
    const stdout = typeof error.stdout === "string" ? error.stdout : "";
    const stderr = typeof error.stderr === "string" ? error.stderr : "";
    if (allowFailure) {
      return { exitCode, stdout, stderr };
    }
    const details = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n");
    throw new Error(
      `Command failed (exit ${exitCode}): ${formatCommandForError(command, args)}${details ? `\n${details}` : ""}`,
      { cause: error },
    );
  }
}

function readHeaderBytes(filePath, length = 8) {
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    const bytesRead = fs.readSync(fd, buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

function collectSymlinks(rootDir) {
  const links = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        links.push({ linkPath: fullPath, target: fs.readlinkSync(fullPath) });
      } else if (entry.isDirectory()) {
        stack.push(fullPath);
      }
    }
  }
  return links;
}

function auditBackendSymlinks(backendDir) {
  const links = collectSymlinks(backendDir);
  const invalid = findInvalidBundleSymlinks(backendDir, links);
  if (invalid.length > 0) {
    const details = invalid
      .map(
        (entry) =>
          `  ${path.relative(backendDir, entry.linkPath)} -> ${entry.target} (${entry.reason})`,
      )
      .join("\n");
    throw new Error(`Invalid symlinks in standalone backend:\n${details}`);
  }
  return links.length;
}

function findMachOFiles(rootDir) {
  const machOFiles = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        if (isMachOBuffer(readHeaderBytes(fullPath, 8))) {
          machOFiles.push(fullPath);
        }
      }
    }
  }
  return machOFiles;
}

function discoverSigningTargets(appPath) {
  const targets = [classifySigningTarget("", true)];
  const contentsDir = path.join(appPath, "Contents");
  const stack = [contentsDir];

  while (stack.length > 0) {
    const current = stack.pop();
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const fullPath = path.join(current, entry.name);
      const relativeToApp = path.relative(appPath, fullPath).split(path.sep).join("/");
      if (entry.isDirectory()) {
        if (entry.name === "_CodeSignature") {
          continue;
        }
        if (BUNDLE_DIRECTORY_SUFFIXES.some((suffix) => entry.name.endsWith(suffix))) {
          targets.push(classifySigningTarget(relativeToApp, true));
        }
        stack.push(fullPath);
      } else if (entry.isFile()) {
        if (isMachOBuffer(readHeaderBytes(fullPath, 8))) {
          targets.push(classifySigningTarget(relativeToApp, false));
        }
      }
    }
  }

  return sortSigningTargets(targets);
}

function locateInstalledPythonDir(pythonCacheDir, pythonVersion, uvArch) {
  const suffix = `-macos-${uvArch}-none`;
  const candidates = fs
    .readdirSync(pythonCacheDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        !entry.name.startsWith(".") &&
        (entry.name.startsWith(`cpython-${pythonVersion}.`) ||
          entry.name.startsWith(`cpython-${pythonVersion}-`)) &&
        entry.name.endsWith(suffix),
    )
    .map((entry) => entry.name)
    .toSorted();

  const chosen = candidates.at(-1);
  if (!chosen) {
    throw new Error(
      `Could not find installed cpython-${pythonVersion}*-macos-${uvArch}-none directory in ${pythonCacheDir}.`,
    );
  }
  return path.join(pythonCacheDir, chosen);
}

function findSitePackagesDir(pythonDir) {
  const libDir = path.join(pythonDir, "lib");
  const pythonLibEntries = fs
    .readdirSync(libDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("python"))
    .map((entry) => path.join(libDir, entry.name, "site-packages"))
    .filter((candidate) => fs.existsSync(candidate));

  if (pythonLibEntries.length !== 1) {
    throw new Error(
      `Expected exactly one site-packages directory under ${libDir}, found ${pythonLibEntries.length}.`,
    );
  }
  return pythonLibEntries[0];
}

async function auditBackendMachOBinaries(backendDir) {
  const machOFiles = findMachOFiles(backendDir);
  if (machOFiles.length === 0) {
    throw new Error(
      `No Mach-O binaries found under ${backendDir}; standalone backend looks empty.`,
    );
  }

  const violations = [];
  for (let i = 0; i < machOFiles.length; i += OTOOL_CONCURRENCY) {
    const chunk = machOFiles.slice(i, i + OTOOL_CONCURRENCY);
    const results = await Promise.all(
      chunk.map(async (binaryPath) => {
        const [otoolL, otoolD] = await Promise.all([
          runCommand("otool", ["-L", binaryPath]),
          runCommand("otool", ["-D", binaryPath]),
        ]);
        const nonPortable = parseNonPortableDylibDeps(binaryPath, otoolL.stdout, otoolD.stdout);
        return { binaryPath, nonPortable };
      }),
    );
    for (const item of results) {
      if (item.nonPortable.length > 0) {
        violations.push(item);
      }
    }
  }

  if (violations.length > 0) {
    const report = violations
      .map(
        ({ binaryPath, nonPortable }) =>
          `  ${path.relative(backendDir, binaryPath)} -> ${nonPortable.join(", ")}`,
      )
      .join("\n");
    throw new Error(`Found non-portable host dylib dependencies in standalone backend:\n${report}`);
  }

  return machOFiles.length;
}

async function ensureFrontendBuilt(skipFrontendBuild) {
  const check = await runCommand(
    "uv",
    ["run", "python", "-m", "pb_tokei.annotate.frontend", "check"],
    {
      allowFailure: true,
    },
  );
  if (check.exitCode === 0) {
    return;
  }
  if (skipFrontendBuild) {
    throw new Error(
      "Built web front end is stale or missing and --skip-frontend-build was passed. Run `bun run build` in web/ first.",
    );
  }
  console.log("Building web front end...");
  await runCommand("bun", ["run", "build"], { cwd: WEB_DIR });
  await runCommand("uv", ["run", "python", "-m", "pb_tokei.annotate.frontend", "check"]);
}

async function stageStandaloneBackend({ stageRoot, pythonCacheDir, version, arch, isNativeArch }) {
  const backendDir = path.join(stageRoot, "backend");
  const stagedPythonDir = path.join(backendDir, "python");
  const pythonVersion = fs.readFileSync(path.join(REPO_ROOT, ".python-version"), "utf8").trim();
  const pythonSpec = `cpython-${pythonVersion}-macos-${arch.uvArch}-none`;

  console.log(`Installing standalone Python (${pythonSpec})...`);
  fs.mkdirSync(pythonCacheDir, { recursive: true });
  await runCommand("uv", [
    "python",
    "install",
    "--managed-python",
    "--no-bin",
    "--install-dir",
    pythonCacheDir,
    pythonSpec,
  ]);

  const installedPythonDir = locateInstalledPythonDir(pythonCacheDir, pythonVersion, arch.uvArch);
  fs.mkdirSync(backendDir, { recursive: true });
  await runCommand("ditto", [installedPythonDir, stagedPythonDir]);

  const stagedPython = path.join(stagedPythonDir, "bin", "python3");
  if (!fs.existsSync(stagedPython)) {
    throw new Error(`Expected staged Python binary at ${stagedPython}.`);
  }

  const requirementsPath = path.join(stageRoot, "requirements.txt");
  console.log("Exporting locked runtime dependencies...");
  await runCommand("uv", [
    "export",
    "--locked",
    "--no-dev",
    "--no-emit-project",
    "--output-file",
    requirementsPath,
  ]);

  console.log("Installing runtime dependencies into standalone Python...");
  const pipDepsArgs = [
    "pip",
    "install",
    "--break-system-packages",
    "--link-mode",
    "copy",
    "--python",
    stagedPython,
    "--require-hashes",
    "--no-deps",
    "--requirements",
    requirementsPath,
  ];
  if (!isNativeArch) {
    pipDepsArgs.push("--python-platform", `${arch.uvArch}-apple-darwin`);
  }
  await runCommand("uv", pipDepsArgs);

  const wheelDir = path.join(stageRoot, "wheel");
  fs.mkdirSync(wheelDir, { recursive: true });
  console.log("Building pb-tokei wheel...");
  await runCommand("uv", ["build", "--wheel", "--out-dir", wheelDir]);

  const wheels = fs.readdirSync(wheelDir).filter((name) => name.endsWith(".whl"));
  if (wheels.length !== 1) {
    throw new Error(`Expected 1 built wheel in ${wheelDir}, found ${wheels.length}.`);
  }
  const wheelPath = path.join(wheelDir, wheels[0]);

  const wheelListing = await runCommand("unzip", ["-Z1", wheelPath]);
  const wheelEntries = new Set(wheelListing.stdout.split(/\r?\n/));
  if (!wheelEntries.has("pb_tokei/annotate/static/index.html")) {
    throw new Error(`Built wheel ${wheelPath} is missing pb_tokei/annotate/static/index.html.`);
  }
  if (!wheelEntries.has("pb_tokei/__main__.py")) {
    throw new Error(`Built wheel ${wheelPath} is missing pb_tokei/__main__.py.`);
  }

  console.log("Installing pb-tokei wheel into standalone Python...");
  const pipWheelArgs = [
    "pip",
    "install",
    "--break-system-packages",
    "--link-mode",
    "copy",
    "--python",
    stagedPython,
    "--no-deps",
    wheelPath,
  ];
  if (!isNativeArch) {
    pipWheelArgs.push("--python-platform", `${arch.uvArch}-apple-darwin`);
  }
  await runCommand("uv", pipWheelArgs);

  if (isNativeArch) {
    const sitePackagesDir = findSitePackagesDir(stagedPythonDir);
    console.log("Precompiling Python bytecode...");
    await runCommand(stagedPython, ["-I", "-m", "compileall", "-q", "-f", sitePackagesDir]);
  }

  console.log("Auditing standalone backend Mach-O binaries for host dylib links...");
  const auditedCount = await auditBackendMachOBinaries(backendDir);
  console.log(`Verified ${auditedCount} Mach-O binaries in standalone backend.`);

  const manifest = {
    version,
    arch: arch.electronArch,
    pythonRelativePath: "python/bin/python3",
  };
  fs.writeFileSync(
    path.join(backendDir, STANDALONE_MANIFEST_FILENAME),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );

  if (isNativeArch) {
    console.log("Smoke-testing standalone Python CLI...");
    const cleanEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" };
    const smoke = await runCommand(stagedPython, ["-I", "-B", "-m", "pb_tokei", "--help"], {
      env: cleanEnv,
    });
    if (!smoke.stdout.includes("annotate")) {
      throw new Error("Standalone Python CLI smoke test did not list the annotate subcommand.");
    }
  }

  return backendDir;
}

async function signAppInsideOut(appPath, signing) {
  const targets = discoverSigningTargets(appPath);
  console.log(`Signing ${targets.length} targets inside-out (${signing.mode})...`);

  let index = 0;
  while (index < targets.length) {
    const current = targets[index];
    if (!current.isDirectory && current.entitlementKind === "library") {
      const batchPaths = [];
      while (
        index < targets.length &&
        batchPaths.length < LIBRARY_CODESIGN_BATCH_SIZE &&
        !targets[index].isDirectory &&
        targets[index].entitlementKind === "library" &&
        targets[index].depth === current.depth &&
        targets[index].insideOutRank === current.insideOutRank
      ) {
        batchPaths.push(path.join(appPath, targets[index].relativeToApp));
        index += 1;
      }
      await runCommand("codesign", buildCodesignArgs({ signing, targetPaths: batchPaths }));
      continue;
    }

    const fullPath =
      current.relativeToApp === "" ? appPath : path.join(appPath, current.relativeToApp);
    const entitlementsPath = ENTITLEMENTS_BY_KIND[current.entitlementKind];
    await runCommand(
      "codesign",
      buildCodesignArgs({ signing, entitlementsPath, targetPaths: [fullPath] }),
    );
    index += 1;
  }

  console.log("Verifying app signature...");
  await runCommand("codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath]);
}

async function notarizeTarget(targetPath, notarization) {
  const submission = await runCommand("xcrun", buildNotarytoolArgs(targetPath, notarization), {
    allowFailure: true,
  });
  const parsed = parseNotarytoolOutput(submission.stdout);
  if (!parsed.ok || submission.exitCode !== 0) {
    const details = [
      `Notarization failed for ${path.basename(targetPath)}: ${parsed.message}`,
      parsed.id ? `Submission ID: ${parsed.id}` : null,
      parsed.status ? `Status: ${parsed.status}` : null,
      submission.stderr.trim() || null,
    ]
      .filter(Boolean)
      .join("\n");
    throw new Error(details);
  }
  console.log(`Notarization accepted for ${path.basename(targetPath)} (id: ${parsed.id}).`);
}

async function computeFileSha256(filePath) {
  const hash = crypto.createHash("sha256");
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

function formatMiB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.help) {
    printUsage();
    return;
  }

  if (process.platform !== "darwin") {
    throw new Error("macOS standalone DMG packaging must run on macOS (darwin).");
  }

  const arch = normalizeTargetArch(cli.arch);
  const hostArch = normalizeTargetArch(process.arch);
  const isNativeArch = hostArch.electronArch === arch.electronArch;
  const signing = resolveSigningConfig(process.env, { requireSigning: cli.sign });
  const notarization = resolveNotarizationConfig(process.env, {
    requireNotarize: cli.notarize,
    signingMode: signing.mode,
  });

  for (const plistPath of Object.values(ENTITLEMENTS_BY_KIND)) {
    if (plistPath !== null && !fs.existsSync(plistPath)) {
      throw new Error(`Missing entitlements file: ${plistPath}`);
    }
  }

  const desktopPkg = JSON.parse(fs.readFileSync(path.join(DESKTOP_DIR, "package.json"), "utf8"));
  const version = desktopPkg.version;
  const outDir = cli.outDir;
  const stageRoot = path.join(outDir, `.standalone-stage-${arch.electronArch}`);
  const pythonCacheDir = path.join(outDir, ".python-cache");

  fs.mkdirSync(outDir, { recursive: true });
  fs.rmSync(stageRoot, { recursive: true, force: true });
  fs.mkdirSync(stageRoot, { recursive: true });

  try {
    await ensureFrontendBuilt(cli.skipFrontendBuild);

    const backendDir = await stageStandaloneBackend({
      stageRoot,
      pythonCacheDir,
      version,
      arch,
      isNativeArch,
    });

    console.log(`Packaging ${MACOS_APP_NAME}.app for darwin-${arch.electronArch}...`);
    const forgeBin = path.join(DESKTOP_DIR, "node_modules", ".bin", "electron-forge");
    await runCommand(forgeBin, ["package", "--platform=darwin", `--arch=${arch.electronArch}`], {
      cwd: DESKTOP_DIR,
      env: { ...process.env, PB_TOKEI_STANDALONE: "1" },
    });

    const appPath = path.join(
      DESKTOP_DIR,
      "out",
      `${MACOS_APP_NAME}-darwin-${arch.electronArch}`,
      `${MACOS_APP_NAME}.app`,
    );
    if (!fs.existsSync(appPath)) {
      throw new Error(`Expected packaged app bundle at ${appPath}.`);
    }

    const packagedAsar = path.join(appPath, "Contents", "Resources", "app.asar");
    if (!fs.existsSync(packagedAsar)) {
      throw new Error(`Packaged app is missing ${packagedAsar}.`);
    }

    const packagedBackendDir = path.join(appPath, "Contents", "Resources", STANDALONE_BACKEND_DIR);
    fs.rmSync(packagedBackendDir, { recursive: true, force: true });
    console.log("Embedding standalone backend into app bundle...");
    await runCommand("ditto", [backendDir, packagedBackendDir]);
    const symlinkCount = auditBackendSymlinks(packagedBackendDir);
    console.log(`Verified ${symlinkCount} relative symlinks in standalone backend.`);

    const packagedManifest = path.join(packagedBackendDir, STANDALONE_MANIFEST_FILENAME);
    if (!fs.existsSync(packagedManifest)) {
      throw new Error(`Packaged app is missing ${packagedManifest}.`);
    }

    await signAppInsideOut(appPath, signing);

    if (notarization.mode !== "skip") {
      const zipPath = path.join(stageRoot, `${MACOS_APP_NAME}-notarize.zip`);
      console.log(`Creating notarization archive for ${MACOS_APP_NAME}.app...`);
      await runCommand("ditto", ["-c", "-k", "--keepParent", appPath, zipPath]);
      console.log(`Submitting ${MACOS_APP_NAME}.app to Apple notary service...`);
      await notarizeTarget(zipPath, notarization);
      console.log(`Stapling and validating ${MACOS_APP_NAME}.app...`);
      await runCommand("xcrun", ["stapler", "staple", appPath]);
      await runCommand("xcrun", ["stapler", "validate", appPath]);
      await runCommand("spctl", ["--assess", "--type", "execute", "--verbose=2", appPath]);
    }

    const dmgStageDir = path.join(stageRoot, "dmg");
    fs.mkdirSync(dmgStageDir, { recursive: true });
    console.log("Staging DMG layout...");
    await runCommand("ditto", [appPath, path.join(dmgStageDir, `${MACOS_APP_NAME}.app`)]);
    fs.symlinkSync("/Applications", path.join(dmgStageDir, "Applications"));

    const dmgFilename = buildDmgFilename(version, arch.electronArch);
    const outputDmgPath = path.join(outDir, dmgFilename);
    console.log(`Creating ${dmgFilename}...`);
    await runCommand(
      "hdiutil",
      buildHdiutilCreateArgs({
        volumeName: MACOS_APP_NAME,
        srcFolder: dmgStageDir,
        outputDmgPath,
      }),
    );

    if (signing.mode === "developer_id") {
      console.log(`Signing ${dmgFilename}...`);
      await runCommand(
        "codesign",
        buildCodesignArgs({
          signing,
          targetPaths: [outputDmgPath],
          hardenedRuntime: false,
        }),
      );
      await runCommand("codesign", ["--verify", "--verbose=2", outputDmgPath]);
    }

    if (notarization.mode !== "skip") {
      console.log(`Submitting ${dmgFilename} to Apple notary service...`);
      await notarizeTarget(outputDmgPath, notarization);
      console.log(`Stapling and validating ${dmgFilename}...`);
      await runCommand("xcrun", ["stapler", "staple", outputDmgPath]);
      await runCommand("xcrun", ["stapler", "validate", outputDmgPath]);
      await runCommand("spctl", [
        "--assess",
        "--type",
        "open",
        "--context",
        "context:primary-signature",
        "--verbose=2",
        outputDmgPath,
      ]);
    }

    const digestHex = await computeFileSha256(outputDmgPath);
    const sha256Path = `${outputDmgPath}.sha256`;
    fs.writeFileSync(sha256Path, formatSha256File(digestHex, outputDmgPath), "utf8");

    const dmgSize = fs.statSync(outputDmgPath).size;
    console.log("");
    console.log("macOS standalone package complete:");
    console.log(`  App:          ${appPath}`);
    console.log(`  DMG:          ${outputDmgPath} (${formatMiB(dmgSize)})`);
    console.log(`  SHA-256 file: ${sha256Path}`);
    console.log(`  SHA-256:      ${digestHex}`);
    console.log(`  Signing:      ${signing.mode}`);
    console.log(`  Notarization: ${notarization.mode}`);
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
