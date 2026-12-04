import type { ManagedBackend, ManagedSupervisor } from "./appLifecycle.js";
import { buildBackendArgs, buildBundledBackendArgs } from "./cli.js";
import {
  findMissingFootageTools,
  FOOTAGE_TOOLS_GUIDE_URL,
  formatAllToolsInstalledDialog,
  formatGuidedInstallDialog,
  HOMEBREW_INSTALL_COMMAND,
  mapGuidedInstallResponse,
  type FootageToolName,
} from "./footageTools.js";
import {
  BACKEND_COMMAND,
  type PackagedLaunchOptions,
  type PackagedLaunchResult,
} from "./localLaunch.js";
import type { FrontEndCheckOptions, FrontEndCheckResult, StartupDialogContent } from "./startup.js";
import type { BackendSupervisorOptions } from "./supervisor.js";

export const STANDALONE_STARTUP_TIMEOUT_MS = 60_000;

export interface DesktopBackendResolverDeps {
  readonly platform: NodeJS.Platform;
  readonly isPackaged: boolean;
  readonly appPath: string;
  readonly resourcesPath: string;
  readonly devRepoRoot: string;
  readonly env: NodeJS.ProcessEnv;
  readonly preparePackagedLaunch: (options: PackagedLaunchOptions) => Promise<PackagedLaunchResult>;
  readonly checkFrontEndFresh: (options: FrontEndCheckOptions) => Promise<FrontEndCheckResult>;
  readonly createSupervisor: (options: BackendSupervisorOptions) => ManagedSupervisor;
  readonly onSearchPathResolved?: (searchPath: readonly string[]) => void;
}

export type ResolvedDesktopBackend =
  | {
      readonly kind: "ready";
      readonly backend: ManagedBackend;
      readonly missingFootageTools?: readonly FootageToolName[];
    }
  | { readonly kind: "error"; readonly dialog: StartupDialogContent };

export interface FootageToolsMessageBoxOptions {
  readonly title: string;
  readonly message: string;
  readonly detail: string;
  readonly buttons: readonly string[];
  readonly defaultId: number;
  readonly cancelId: number;
  readonly signal: AbortSignal;
}

export interface FootageToolsDialogDeps {
  readonly showMessageBox: (
    options: FootageToolsMessageBoxOptions,
  ) => Promise<{ readonly response: number }>;
  readonly copyText: (text: string) => void;
  readonly openExternal: (url: string) => void;
  readonly isExecutable: (filePath: string) => boolean;
}

function createUvManagedBackend(
  repoRoot: string,
  env: NodeJS.ProcessEnv,
  deps: Pick<DesktopBackendResolverDeps, "checkFrontEndFresh" | "createSupervisor">,
): ManagedBackend {
  return {
    backendKind: "uv",
    checkFrontEndFresh: () => deps.checkFrontEndFresh({ command: BACKEND_COMMAND, repoRoot, env }),
    createSupervisor: ({ port, dbPath, logSink, onUnexpectedExit }) =>
      deps.createSupervisor({
        command: BACKEND_COMMAND,
        args: buildBackendArgs({ port, dbPath }),
        cwd: repoRoot,
        env,
        port,
        logSink,
        onUnexpectedExit,
      }),
  };
}

export async function resolveDesktopBackend(
  deps: DesktopBackendResolverDeps,
): Promise<ResolvedDesktopBackend> {
  if (deps.platform === "darwin" && deps.isPackaged) {
    const launch = await deps.preparePackagedLaunch({
      appPath: deps.appPath,
      resourcesPath: deps.resourcesPath,
    });
    if (launch.kind === "error") {
      return launch;
    }
    deps.onSearchPathResolved?.(launch.searchPath);
    if (launch.kind === "standalone") {
      return {
        kind: "ready",
        missingFootageTools: launch.missingFootageTools,
        backend: {
          backendKind: "bundled",
          checkFrontEndFresh: () => Promise.resolve({ kind: "ok" }),
          createSupervisor: ({ port, dbPath, logSink, onUnexpectedExit }) =>
            deps.createSupervisor({
              command: launch.pythonExecutable,
              args: buildBundledBackendArgs({ port, dbPath }),
              cwd: launch.cwd,
              env: launch.env,
              port,
              startupTimeoutMs: STANDALONE_STARTUP_TIMEOUT_MS,
              logSink,
              onUnexpectedExit,
            }),
        },
      };
    }
    return {
      kind: "ready",
      backend: createUvManagedBackend(launch.repoRoot, launch.env, deps),
    };
  }

  return {
    kind: "ready",
    backend: createUvManagedBackend(deps.devRepoRoot, deps.env, deps),
  };
}

export class FootageToolsDialogController {
  private activeAbort: AbortController | null = null;
  private readonly deps: FootageToolsDialogDeps;

  constructor(deps: FootageToolsDialogDeps) {
    this.deps = deps;
  }

  dismiss(): void {
    this.activeAbort?.abort();
    this.activeAbort = null;
  }

  showGuidedInstall(missing: readonly FootageToolName[]): Promise<void> {
    const content = formatGuidedInstallDialog(missing);
    return this.openDialog(
      {
        title: content.title,
        message: content.message,
        detail: content.detail,
        buttons: content.buttons,
        defaultId: content.defaultId,
        cancelId: content.cancelId,
      },
      (response) => {
        const choice = mapGuidedInstallResponse(response);
        if (choice === "copy_command") {
          this.deps.copyText(HOMEBREW_INSTALL_COMMAND);
        } else if (choice === "open_guide") {
          this.deps.openExternal(FOOTAGE_TOOLS_GUIDE_URL);
        }
      },
    );
  }

  checkAndShow(searchPath: readonly string[]): Promise<void> {
    const missing = findMissingFootageTools(searchPath, this.deps.isExecutable);
    if (missing.length > 0) {
      return this.showGuidedInstall(missing);
    }
    const content = formatAllToolsInstalledDialog();
    return this.openDialog({
      title: content.title,
      message: content.message,
      detail: content.detail,
      buttons: ["OK"],
      defaultId: 0,
      cancelId: 0,
    });
  }

  private openDialog(
    options: Omit<FootageToolsMessageBoxOptions, "signal">,
    onResponse?: (response: number) => void,
  ): Promise<void> {
    if (this.activeAbort !== null) {
      return Promise.resolve();
    }
    const abortController = new AbortController();
    this.activeAbort = abortController;
    return this.deps
      .showMessageBox({ ...options, signal: abortController.signal })
      .then((result) => {
        if (!abortController.signal.aborted) {
          onResponse?.(result.response);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (this.activeAbort === abortController) {
          this.activeAbort = null;
        }
      });
  }
}
