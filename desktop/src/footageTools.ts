import path from "node:path";

export const FOOTAGE_TOOL_COMMANDS = ["ffmpeg", "ffprobe", "yt-dlp"] as const;
export type FootageToolName = (typeof FOOTAGE_TOOL_COMMANDS)[number];

export const HOMEBREW_INSTALL_COMMAND = "brew install ffmpeg yt-dlp";
export const FOOTAGE_TOOLS_GUIDE_URL = "https://github.com/Eloyye/pb-tokei#prerequisites";

export type GuidedInstallChoice = "continue" | "copy_command" | "open_guide";

export interface GuidedInstallDialogContent {
  readonly title: string;
  readonly message: string;
  readonly detail: string;
  readonly buttons: readonly ["Continue", "Copy Homebrew Command", "Open Install Guide"];
  readonly defaultId: 0;
  readonly cancelId: 0;
}

export interface AllToolsInstalledDialogContent {
  readonly title: string;
  readonly message: string;
  readonly detail: string;
}

export function findMissingCommands<T extends string>(
  commands: readonly T[],
  searchPath: readonly string[],
  isExecutable: (filePath: string) => boolean,
): T[] {
  return commands.filter(
    (command) => !searchPath.some((directory) => isExecutable(path.join(directory, command))),
  );
}

export function findMissingFootageTools(
  searchPath: readonly string[],
  isExecutable: (filePath: string) => boolean,
): FootageToolName[] {
  return findMissingCommands(FOOTAGE_TOOL_COMMANDS, searchPath, isExecutable);
}

export function formatGuidedInstallDialog(
  missing: readonly FootageToolName[],
): GuidedInstallDialogContent {
  const missingList = missing.join(", ");
  return {
    title: "Optional footage tools not installed",
    message: `Missing footage tools: ${missingList}.`,
    detail: [
      "You can open Rally Logs, view reports, and annotate already-converted footage without these tools. Downloading or converting new footage requires them.",
      `Install with Homebrew in Terminal:\n${HOMEBREW_INSTALL_COMMAND}\n(ffprobe comes with ffmpeg.)`,
      "If Homebrew is not installed, open the install guide for setup instructions.",
    ].join("\n\n"),
    buttons: ["Continue", "Copy Homebrew Command", "Open Install Guide"] as const,
    defaultId: 0,
    cancelId: 0,
  };
}

export function formatAllToolsInstalledDialog(): AllToolsInstalledDialogContent {
  return {
    title: "Footage tools installed",
    message: "ffmpeg, ffprobe, and yt-dlp are installed and ready.",
    detail: "Downloading and converting footage is available in pb-tokei.",
  };
}

export function mapGuidedInstallResponse(response: number): GuidedInstallChoice {
  if (response === 1) {
    return "copy_command";
  }
  if (response === 2) {
    return "open_guide";
  }
  return "continue";
}
