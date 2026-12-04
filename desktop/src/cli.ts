import os from "node:os";
import path from "node:path";

export const DEFAULT_DESKTOP_PORT = 8765;
export const APP_HOST = "127.0.0.1";
export const APP_ORIGIN = `http://${APP_HOST}:${DEFAULT_DESKTOP_PORT}`;

export type DesktopArgsResult =
  | { readonly kind: "ok"; readonly dbPath: string | null }
  | { readonly kind: "error"; readonly message: string };

export interface BackendArgsOptions {
  readonly port: number;
  readonly dbPath: string | null;
}

function expandAndResolvePath(rawPath: string, cwd: string): string {
  if (rawPath === "~") {
    return os.homedir();
  }
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  return path.resolve(cwd, rawPath);
}

export function parseDesktopArgs(argv: readonly string[], cwd: string): DesktopArgsResult {
  let dbPath: string | null = null;

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }

    if (arg === "--db") {
      const next = argv[i + 1];
      if (next === undefined || next.trim().length === 0 || next.startsWith("-")) {
        return { kind: "error", message: "--db requires a non-empty path" };
      }
      dbPath = expandAndResolvePath(next, cwd);
      i += 1;
      continue;
    }

    if (arg.startsWith("--db=")) {
      const value = arg.slice("--db=".length);
      if (value.trim().length === 0) {
        return { kind: "error", message: "--db requires a non-empty path" };
      }
      dbPath = expandAndResolvePath(value, cwd);
    }
  }

  return { kind: "ok", dbPath };
}

function buildAnnotateSubcommandArgs(options: BackendArgsOptions): string[] {
  const args = ["annotate", "--no-browser", "--exit-with-parent", "--port", String(options.port)];
  if (options.dbPath !== null) {
    args.push("--db", options.dbPath);
  }
  return args;
}

export function buildBackendArgs(options: BackendArgsOptions): string[] {
  return ["run", "pb-tokei", ...buildAnnotateSubcommandArgs(options)];
}

export function buildBundledBackendArgs(options: BackendArgsOptions): string[] {
  return ["-I", "-B", "-m", "pb_tokei", ...buildAnnotateSubcommandArgs(options)];
}
