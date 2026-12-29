/// <reference types="vite/client" />
import { API, ModuleKind, ScriptTarget } from "typescript/sync";
import { describe, expect, it, vi } from "vitest";
// oxlint-disable-next-line import/default -- Vite exposes the raw source as a default export.
import source from "./preload.cts?raw";
import { ANSWER_QUIT_CHANNEL, QUIT_STATUS_CHANNEL, type QuitStatus } from "./quitStatus.js";
import { PICK_RALLY_LOG_CHANNEL } from "./rallyLogDialog.js";

describe("preload", () => {
  interface PreloadBridge {
    pickRallyLog(request: { create: boolean; openPath: string }): Promise<string | null>;
    onQuitStatus(listener: (...args: unknown[]) => void): () => void;
    answerQuit(answer: string): Promise<void>;
  }

  function loadPreload() {
    const listeners = new Map<string, (event: unknown, status: unknown) => void>();
    const invoke = vi.fn<(channel: string, ...args: unknown[]) => Promise<void>>(async () => {});
    let bridge: PreloadBridge | undefined;
    const electron = {
      contextBridge: {
        exposeInMainWorld: (_name: string, api: PreloadBridge) => {
          bridge = api;
        },
      },
      ipcRenderer: {
        invoke,
        on: (channel: string, listener: (event: unknown, status: unknown) => void) => {
          listeners.set(channel, listener);
        },
        removeListener: (channel: string, listener: unknown) => {
          if (listeners.get(channel) === listener) {
            listeners.delete(channel);
          }
        },
      },
    };
    using compiler = new API();
    const { outputText: preload } = compiler.transpileModule(source, {
      fileName: "preload.cts",
      compilerOptions: { module: ModuleKind.NodeNext, target: ScriptTarget.ES2023 },
    });
    new Function("require", "exports", preload)(() => electron, {});
    if (bridge === undefined) {
      throw new Error("preload exposed nothing");
    }
    return { bridge, listeners, invoke };
  }

  it("requests a Rally Log on the channel main listens on", async () => {
    const { bridge, invoke } = loadPreload();
    const request = { create: false, openPath: "/data/Final.duckdb" };
    await bridge.pickRallyLog(request);
    expect(invoke).toHaveBeenCalledExactlyOnceWith(PICK_RALLY_LOG_CHANNEL, request);
  });

  it("gives the page each status without the IPC event, until it unsubscribes", () => {
    const { bridge, listeners } = loadPreload();
    const listener = vi.fn<(...args: unknown[]) => void>();
    const status: QuitStatus = {
      segments: 1,
      conversions: 0,
      progress: 50,
      queued: 0,
      othersRunning: false,
    };

    const unsubscribe = bridge.onQuitStatus(listener);
    listeners.get(QUIT_STATUS_CHANNEL)?.({ sender: "ipcRenderer" }, status);
    expect(listener.mock.calls).toEqual([[status]]);

    unsubscribe();
    expect(listeners.size).toBe(0);
  });

  it("answers on the channel main listens on", async () => {
    const { bridge, invoke } = loadPreload();
    await bridge.answerQuit("keep_open");
    expect(invoke).toHaveBeenCalledExactlyOnceWith(ANSWER_QUIT_CHANNEL, "keep_open");
  });
});
