import path from "node:path";
import { assert, describe, expect, it, vi } from "vitest";
import type { ManagedSupervisor } from "./appLifecycle.js";
import {
  FootageToolsDialogController,
  resolveDesktopBackend,
  STANDALONE_STARTUP_TIMEOUT_MS,
  type FootageToolsMessageBoxOptions,
} from "./desktopRuntime.js";
import { FOOTAGE_TOOLS_GUIDE_URL, HOMEBREW_INSTALL_COMMAND } from "./footageTools.js";
import type { FrontEndCheckOptions, FrontEndCheckResult } from "./startup.js";
import type { PackagedLaunchOptions, PackagedLaunchResult } from "./localLaunch.js";
import type { LogSink } from "./log.js";
import type { BackendSupervisorOptions } from "./supervisor.js";

function createFakeLog(): LogSink {
  return {
    filePath: "/tmp/backend.log",
    writeStdout: () => {},
    writeStderr: () => {},
    stderrTail: () => [],
    close: () => {},
  };
}

function createFakeSupervisor(): ManagedSupervisor {
  return {
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    stderrTail: () => [],
  };
}

describe("resolveDesktopBackend", () => {
  it("configures bundled Python, 60s timeout, skipped frontend check, and missing tools in standalone mode", async () => {
    const capturedSupervisorOptions: BackendSupervisorOptions[] = [];
    const checkFrontEndFresh = vi.fn<
      (options: FrontEndCheckOptions) => Promise<FrontEndCheckResult>
    >(() => Promise.resolve({ kind: "ok" }));
    const resolvedSearchPaths: Array<readonly string[]> = [];

    const result = await resolveDesktopBackend({
      platform: "darwin",
      isPackaged: true,
      appPath: "/Applications/pb-tokei.app/Contents/Resources/app.asar",
      resourcesPath: "/Applications/pb-tokei.app/Contents/Resources",
      devRepoRoot: "/dev/pb-tokei",
      env: { PATH: "/usr/bin" },
      preparePackagedLaunch: () =>
        Promise.resolve({
          kind: "standalone",
          pythonExecutable:
            "/Applications/pb-tokei.app/Contents/Resources/backend/python/bin/python3",
          cwd: "/Users/operator",
          env: { PATH: "/opt/homebrew/bin:/usr/bin" },
          searchPath: ["/opt/homebrew/bin", "/usr/bin"],
          missingFootageTools: ["yt-dlp"],
        }),
      checkFrontEndFresh,
      createSupervisor: (options) => {
        capturedSupervisorOptions.push(options);
        return createFakeSupervisor();
      },
      onSearchPathResolved: (searchPath) => {
        resolvedSearchPaths.push(searchPath);
      },
    });

    assert(result.kind === "ready");
    expect(result.backend.backendKind).toBe("bundled");
    expect(result.missingFootageTools).toEqual(["yt-dlp"]);
    expect(resolvedSearchPaths).toEqual([["/opt/homebrew/bin", "/usr/bin"]]);

    expect(await result.backend.checkFrontEndFresh()).toEqual({ kind: "ok" });
    expect(checkFrontEndFresh).not.toHaveBeenCalled();

    result.backend.createSupervisor({
      port: 8765,
      dbPath: "/tmp/match.duckdb",
      logSink: createFakeLog(),
      onUnexpectedExit: () => {},
    });

    expect(capturedSupervisorOptions).toHaveLength(1);
    expect(capturedSupervisorOptions[0]).toMatchObject({
      command: "/Applications/pb-tokei.app/Contents/Resources/backend/python/bin/python3",
      args: [
        "-I",
        "-B",
        "-m",
        "pb_tokei",
        "annotate",
        "--no-browser",
        "--exit-with-parent",
        "--port",
        "8765",
        "--db",
        "/tmp/match.duckdb",
      ],
      cwd: "/Users/operator",
      startupTimeoutMs: STANDALONE_STARTUP_TIMEOUT_MS,
      port: 8765,
    });
  });

  it("uses uv checkout backend for packaged local_checkout builds", async () => {
    const capturedSupervisorOptions: BackendSupervisorOptions[] = [];
    const checkFrontEndFresh = vi.fn<
      (options: FrontEndCheckOptions) => Promise<FrontEndCheckResult>
    >(() => Promise.resolve({ kind: "ok" }));

    const result = await resolveDesktopBackend({
      platform: "darwin",
      isPackaged: true,
      appPath: "/Applications/pb-tokei.app/Contents/Resources/app.asar",
      resourcesPath: "/Applications/pb-tokei.app/Contents/Resources",
      devRepoRoot: "/ignored",
      env: {},
      preparePackagedLaunch: () =>
        Promise.resolve({
          kind: "local_checkout",
          repoRoot: "/Users/dev/pb-tokei",
          env: { PATH: "/opt/homebrew/bin" },
          searchPath: ["/opt/homebrew/bin"],
        }),
      checkFrontEndFresh,
      createSupervisor: (options) => {
        capturedSupervisorOptions.push(options);
        return createFakeSupervisor();
      },
    });

    assert(result.kind === "ready");
    expect(result.backend.backendKind).toBe("uv");
    expect(result.missingFootageTools).toBeUndefined();

    await result.backend.checkFrontEndFresh();
    expect(checkFrontEndFresh).toHaveBeenCalledWith({
      command: "uv",
      repoRoot: "/Users/dev/pb-tokei",
      env: { PATH: "/opt/homebrew/bin" },
    });

    result.backend.createSupervisor({
      port: 8765,
      dbPath: null,
      logSink: createFakeLog(),
      onUnexpectedExit: () => {},
    });
    expect(capturedSupervisorOptions[0]).toMatchObject({
      command: "uv",
      args: ["run", "pb-tokei", "annotate", "--no-browser", "--exit-with-parent", "--port", "8765"],
      cwd: "/Users/dev/pb-tokei",
    });
    expect(capturedSupervisorOptions[0]?.startupTimeoutMs).toBeUndefined();
  });

  it("returns startup errors from preparePackagedLaunch unchanged", async () => {
    const dialog = {
      title: "pb-tokei bundle damaged",
      message: "damaged",
      detail: "reinstall",
    };

    const result = await resolveDesktopBackend({
      platform: "darwin",
      isPackaged: true,
      appPath: "/app.asar",
      resourcesPath: "/Resources",
      devRepoRoot: "/dev",
      env: {},
      preparePackagedLaunch: () => Promise.resolve({ kind: "error", dialog }),
      checkFrontEndFresh: () => Promise.resolve({ kind: "ok" }),
      createSupervisor: createFakeSupervisor,
    });

    expect(result).toEqual({ kind: "error", dialog });
  });

  it("uses the dev checkout uv backend when unpackaged or on non-darwin platforms", async () => {
    const preparePackagedLaunch =
      vi.fn<(options: PackagedLaunchOptions) => Promise<PackagedLaunchResult>>();

    const result = await resolveDesktopBackend({
      platform: "darwin",
      isPackaged: false,
      appPath: "/dev/desktop",
      resourcesPath: "/dev/resources",
      devRepoRoot: "/dev/pb-tokei",
      env: { PATH: "/usr/bin" },
      preparePackagedLaunch,
      checkFrontEndFresh: () => Promise.resolve({ kind: "ok" }),
      createSupervisor: createFakeSupervisor,
    });

    assert(result.kind === "ready");
    expect(result.backend.backendKind).toBe("uv");
    expect(preparePackagedLaunch).not.toHaveBeenCalled();
  });
});

describe("FootageToolsDialogController", () => {
  it("dispatches clipboard copy and install guide actions from guided install sheet", async () => {
    const copied: string[] = [];
    const opened: string[] = [];
    let nextResponse = 1;

    const controller = new FootageToolsDialogController({
      showMessageBox: () => Promise.resolve({ response: nextResponse }),
      copyText: (text) => copied.push(text),
      openExternal: (url) => opened.push(url),
      isExecutable: () => false,
    });

    await controller.showGuidedInstall(["ffmpeg", "ffprobe"]);
    expect(copied).toEqual([HOMEBREW_INSTALL_COMMAND]);
    expect(opened).toEqual([]);

    nextResponse = 2;
    await controller.showGuidedInstall(["yt-dlp"]);
    expect(opened).toEqual([FOOTAGE_TOOLS_GUIDE_URL]);

    nextResponse = 0;
    await controller.showGuidedInstall(["yt-dlp"]);
    expect(copied).toHaveLength(1);
    expect(opened).toHaveLength(1);
  });

  it("checks tools live and shows either all-installed or guided install dialog", async () => {
    const shown: FootageToolsMessageBoxOptions[] = [];
    const available = new Set<string>([
      path.join("/opt/homebrew/bin", "ffmpeg"),
      path.join("/opt/homebrew/bin", "ffprobe"),
      path.join("/opt/homebrew/bin", "yt-dlp"),
    ]);

    const controller = new FootageToolsDialogController({
      showMessageBox: (options) => {
        shown.push(options);
        return Promise.resolve({ response: 0 });
      },
      copyText: () => {},
      openExternal: () => {},
      isExecutable: (filePath) => available.has(filePath),
    });

    await controller.checkAndShow(["/opt/homebrew/bin"]);
    expect(shown[0]?.title).toBe("Footage tools installed");
    expect(shown[0]?.buttons).toEqual(["OK"]);

    available.delete(path.join("/opt/homebrew/bin", "yt-dlp"));
    await controller.checkAndShow(["/opt/homebrew/bin"]);
    expect(shown[1]?.title).toBe("Optional footage tools not installed");
    expect(shown[1]?.message).toContain("yt-dlp");
  });

  it("prevents stacking a second sheet and aborts the active sheet on dismiss without running actions", async () => {
    let resolveDialog: ((value: { readonly response: number }) => void) | undefined;
    let capturedSignal: AbortSignal | undefined;
    const showMessageBox = vi.fn<
      (options: FootageToolsMessageBoxOptions) => Promise<{ readonly response: number }>
    >((options) => {
      capturedSignal = options.signal;
      return new Promise<{ readonly response: number }>((resolve) => {
        resolveDialog = resolve;
      });
    });
    const copyText = vi.fn<(text: string) => void>();

    const controller = new FootageToolsDialogController({
      showMessageBox,
      copyText,
      openExternal: () => {},
      isExecutable: () => false,
    });

    const first = controller.showGuidedInstall(["ffmpeg"]);
    const second = controller.checkAndShow(["/usr/bin"]);
    await second;
    expect(showMessageBox).toHaveBeenCalledTimes(1);

    controller.dismiss();
    expect(capturedSignal?.aborted).toBe(true);

    resolveDialog?.({ response: 1 });
    await first;
    expect(copyText).not.toHaveBeenCalled();

    const third = controller.showGuidedInstall(["yt-dlp"]);
    expect(showMessageBox).toHaveBeenCalledTimes(2);
    resolveDialog?.({ response: 0 });
    await third;
  });
});
