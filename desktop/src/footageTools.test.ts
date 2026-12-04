import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  findMissingFootageTools,
  FOOTAGE_TOOL_COMMANDS,
  FOOTAGE_TOOLS_GUIDE_URL,
  formatAllToolsInstalledDialog,
  formatGuidedInstallDialog,
  HOMEBREW_INSTALL_COMMAND,
  mapGuidedInstallResponse,
} from "./footageTools.js";

describe("footageTools constants", () => {
  it("lists the footage tool binaries and install instructions", () => {
    expect(FOOTAGE_TOOL_COMMANDS).toEqual(["ffmpeg", "ffprobe", "yt-dlp"]);
    expect(HOMEBREW_INSTALL_COMMAND).toBe("brew install ffmpeg yt-dlp");
    expect(FOOTAGE_TOOLS_GUIDE_URL).toBe("https://github.com/Eloyye/pb-tokei#prerequisites");
  });
});

describe("findMissingFootageTools", () => {
  it("returns all tools when search path is empty or no executables match", () => {
    expect(findMissingFootageTools([], () => true)).toEqual(["ffmpeg", "ffprobe", "yt-dlp"]);
    expect(findMissingFootageTools(["/usr/bin", "/opt/homebrew/bin"], () => false)).toEqual([
      "ffmpeg",
      "ffprobe",
      "yt-dlp",
    ]);
  });

  it("returns only tools not found across any search path directory", () => {
    const installed = new Set([
      path.join("/opt/homebrew/bin", "ffmpeg"),
      path.join("/usr/local/bin", "ffprobe"),
    ]);
    const missing = findMissingFootageTools(
      ["/usr/bin", "/opt/homebrew/bin", "/usr/local/bin"],
      (p) => installed.has(p),
    );
    expect(missing).toEqual(["yt-dlp"]);
  });

  it("returns empty array when all tools are executable", () => {
    const installed = new Set([
      path.join("/opt/homebrew/bin", "ffmpeg"),
      path.join("/opt/homebrew/bin", "ffprobe"),
      path.join("/Users/test/.local/bin", "yt-dlp"),
    ]);
    expect(
      findMissingFootageTools(["/opt/homebrew/bin", "/Users/test/.local/bin"], (p) =>
        installed.has(p),
      ),
    ).toEqual([]);
  });
});

describe("formatGuidedInstallDialog", () => {
  it("names missing tools, explains offline workflows, and provides non-blocking actions", () => {
    const dialog = formatGuidedInstallDialog(["ffmpeg", "ffprobe", "yt-dlp"]);
    expect(dialog.message).toContain("ffmpeg, ffprobe, yt-dlp");
    expect(dialog.detail).toContain("Rally Logs");
    expect(dialog.detail).toContain("reports");
    expect(dialog.detail).toContain("already-converted footage");
    expect(dialog.detail).toContain("brew install ffmpeg yt-dlp");
    expect(dialog.detail).toContain("ffprobe comes with ffmpeg");
    expect(dialog.detail).toContain("Homebrew");
    expect(dialog.buttons).toEqual(["Continue", "Copy Homebrew Command", "Open Install Guide"]);
    expect(dialog.defaultId).toBe(0);
    expect(dialog.cancelId).toBe(0);
  });

  it("names only the specific subset of missing tools", () => {
    const dialog = formatGuidedInstallDialog(["yt-dlp"]);
    expect(dialog.message).toContain("yt-dlp");
    expect(dialog.message).not.toContain("ffmpeg");
  });
});

describe("formatAllToolsInstalledDialog", () => {
  it("confirms ffmpeg, ffprobe, and yt-dlp are ready", () => {
    const dialog = formatAllToolsInstalledDialog();
    expect(dialog.title.length).toBeGreaterThan(0);
    expect(dialog.message).toContain("ffmpeg");
    expect(dialog.message).toContain("ffprobe");
    expect(dialog.message).toContain("yt-dlp");
  });
});

describe("mapGuidedInstallResponse", () => {
  it("maps button indices to choices with continue as the safe default", () => {
    expect(mapGuidedInstallResponse(0)).toBe("continue");
    expect(mapGuidedInstallResponse(1)).toBe("copy_command");
    expect(mapGuidedInstallResponse(2)).toBe("open_guide");
    expect(mapGuidedInstallResponse(-1)).toBe("continue");
    expect(mapGuidedInstallResponse(99)).toBe("continue");
  });
});
