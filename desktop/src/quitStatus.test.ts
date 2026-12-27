import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { APP_ORIGIN } from "./cli.js";
import type { BackgroundJob } from "./jobs.js";
import {
  ANSWER_QUIT_CHANNEL,
  parseQuitAnswer,
  QUIT_STATUS_CHANNEL,
  quitStatus,
} from "./quitStatus.js";

function job(overrides: Partial<BackgroundJob> = {}): BackgroundJob {
  return {
    kind: "player_tracking",
    state: "running",
    progress: 50,
    startsOver: true,
    ...overrides,
  };
}

const QUEUED = job({ state: "queued", progress: null, startsOver: false });

describe("quitStatus", () => {
  it("is null when no running job would start over", () => {
    expect(quitStatus([])).toBeNull();
    expect(quitStatus([QUEUED, job({ kind: "footage", startsOver: false })])).toBeNull();
  });

  it("counts what is being finished, what is queued, and the least progress", () => {
    expect(
      quitStatus([
        job({ progress: 71.5 }),
        job({ kind: "camera_motion", progress: 52.7 }),
        job({ kind: "footage", progress: 90 }),
        QUEUED,
        QUEUED,
      ]),
    ).toEqual({ segments: 2, conversions: 1, progress: 52.7, queued: 2, othersRunning: false });
  });

  it("notes other running jobs without counting their progress, and takes unknown progress as 0", () => {
    expect(quitStatus([job({ progress: 30 }), job({ progress: 5, startsOver: false })])).toEqual({
      segments: 1,
      conversions: 0,
      progress: 30,
      queued: 0,
      othersRunning: true,
    });
    expect(quitStatus([job({ progress: null })])?.progress).toBe(0);
  });
});

describe("parseQuitAnswer", () => {
  it("accepts the three answers from the app's own origin only", () => {
    for (const answer of ["shown", "quit_now", "keep_open"]) {
      expect(parseQuitAnswer(APP_ORIGIN, APP_ORIGIN, answer)).toBe(answer);
      for (const origin of ["https://example.com", "http://127.0.0.1:8000", "null", undefined]) {
        expect(() => parseQuitAnswer(APP_ORIGIN, origin, answer)).toThrow(/refused/);
      }
    }
    for (const raw of [undefined, null, "", "quit", ["shown"], { answer: "shown" }]) {
      expect(() => parseQuitAnswer(APP_ORIGIN, APP_ORIGIN, raw)).toThrow(/needs/);
    }
  });
});

describe("preload", () => {
  interface QuitBridge {
    onQuitStatus(listener: (...args: unknown[]) => void): () => void;
    answerQuit(answer: string): Promise<void>;
  }

  function loadPreload() {
    const listeners = new Map<string, (event: unknown, status: unknown) => void>();
    const invoke = vi.fn<(channel: string, ...args: unknown[]) => Promise<void>>(async () => {});
    let bridge: QuitBridge | undefined;
    const electron = {
      contextBridge: {
        exposeInMainWorld: (_name: string, api: QuitBridge) => {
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
    const source = fs.readFileSync(path.join(import.meta.dirname, "preload.cts"), "utf8");
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    });
    new Function("require", "exports", outputText)(() => electron, {});
    if (bridge === undefined) {
      throw new Error("preload exposed nothing");
    }
    return { bridge, listeners, invoke };
  }

  it("gives the page each status without the IPC event, until it unsubscribes", () => {
    const { bridge, listeners } = loadPreload();
    const listener = vi.fn<(...args: unknown[]) => void>();
    const status = quitStatus([job()]);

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
