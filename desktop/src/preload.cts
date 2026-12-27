// A sandboxed preload runs as CommonJS and can require only `electron`, so the channels are
// repeated here rather than imported from rallyLogDialog.ts and quitStatus.ts (ADR 0020).
import electron = require("electron");

const PICK_RALLY_LOG_CHANNEL = "pb-tokei:pick-rally-log";
const QUIT_STATUS_CHANNEL = "pb-tokei:quit-status";
const ANSWER_QUIT_CHANNEL = "pb-tokei:answer-quit";

electron.contextBridge.exposeInMainWorld("pbTokeiDesktop", {
  pickRallyLog: (request: { create: boolean; openPath: string }): Promise<string | null> =>
    electron.ipcRenderer.invoke(PICK_RALLY_LOG_CHANNEL, {
      create: request.create,
      openPath: request.openPath,
    }),
  onQuitStatus: (listener: (status: unknown) => void): (() => void) => {
    // The page must never receive the event: it carries ipcRenderer.
    const forward = (_event: unknown, status: unknown): void => listener(status);
    electron.ipcRenderer.on(QUIT_STATUS_CHANNEL, forward);
    return () => {
      electron.ipcRenderer.removeListener(QUIT_STATUS_CHANNEL, forward);
    };
  },
  answerQuit: (answer: string): Promise<void> =>
    electron.ipcRenderer.invoke(ANSWER_QUIT_CHANNEL, answer),
});
