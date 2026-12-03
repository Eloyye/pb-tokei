import path from "node:path";
import type { OpenDialogOptions, SaveDialogOptions } from "electron";

/** The one IPC channel the preload bridge uses. `preload.cts` repeats it, since a sandboxed preload cannot import it. */
export const PICK_RALLY_LOG_CHANNEL = "pb-tokei:pick-rally-log";

export const NEW_RALLY_LOG_NAME = "rally_log.duckdb";

/** What the page asks for: open an existing Rally Log, or name a new one, starting in `folder`. */
export interface PickRallyLogRequest {
  readonly create: boolean;
  readonly folder: string;
}

export type RallyLogDialog =
  | { readonly kind: "open"; readonly options: OpenDialogOptions }
  | { readonly kind: "save"; readonly options: SaveDialogOptions };

/** The dialog's answer, in the shape both Electron dialogs share. */
export interface DialogAnswer {
  readonly canceled: boolean;
  readonly filePaths?: readonly string[];
  readonly filePath?: string;
}

export interface PickRallyLogDeps {
  readonly appOrigin: string;
  readonly showDialog: (dialog: RallyLogDialog) => Promise<DialogAnswer>;
}

const DUCKDB_FILTERS = [
  { name: "Rally Log", extensions: ["duckdb"] },
  { name: "All Files", extensions: ["*"] },
];

/** Parses the page's request at the IPC boundary. Anything malformed is `null`. */
export function parsePickRallyLogRequest(raw: unknown): PickRallyLogRequest | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const { create, folder } = raw as Record<string, unknown>;
  if (typeof create !== "boolean" || typeof folder !== "string") {
    return null;
  }
  return { create, folder };
}

export function buildRallyLogDialog(request: PickRallyLogRequest): RallyLogDialog {
  const folder = path.isAbsolute(request.folder) ? request.folder : undefined;
  if (request.create) {
    return {
      kind: "save",
      options: {
        title: "New Rally Log",
        buttonLabel: "Create",
        defaultPath:
          folder === undefined ? NEW_RALLY_LOG_NAME : path.join(folder, NEW_RALLY_LOG_NAME),
        filters: DUCKDB_FILTERS,
        properties: ["createDirectory", "showOverwriteConfirmation"],
      },
    };
  }
  return {
    kind: "open",
    options: {
      title: "Open Rally Log",
      buttonLabel: "Open",
      ...(folder === undefined ? {} : { defaultPath: folder }),
      filters: DUCKDB_FILTERS,
      properties: ["openFile"],
    },
  };
}

export function pickedPath(answer: DialogAnswer): string | null {
  if (answer.canceled) {
    return null;
  }
  const picked = answer.filePath ?? answer.filePaths?.[0];
  return picked === undefined || picked === "" ? null : picked;
}

/**
 * Answers `pickRallyLog` from the page: the chosen absolute path, or `null` if the operator
 * cancels. Only the app's own origin may open a native dialog.
 */
export async function pickRallyLog(
  deps: PickRallyLogDeps,
  senderOrigin: string | undefined,
  raw: unknown,
): Promise<string | null> {
  if (senderOrigin !== deps.appOrigin) {
    throw new Error(`pickRallyLog refused for origin ${String(senderOrigin)}`);
  }
  const request = parsePickRallyLogRequest(raw);
  if (request === null) {
    throw new Error("pickRallyLog needs { create: boolean, folder: string }");
  }
  return pickedPath(await deps.showDialog(buildRallyLogDialog(request)));
}
