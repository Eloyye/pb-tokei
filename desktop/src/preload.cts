// A sandboxed preload runs as CommonJS and can require only `electron`, so the channel is
// repeated here rather than imported from rallyLogDialog.ts (ADR 0020).
import electron = require("electron");

const PICK_RALLY_LOG_CHANNEL = "pb-tokei:pick-rally-log";

electron.contextBridge.exposeInMainWorld("pbTokeiDesktop", {
  pickRallyLog: (request: { create: boolean; openPath: string }): Promise<string | null> =>
    electron.ipcRenderer.invoke(PICK_RALLY_LOG_CHANNEL, {
      create: request.create,
      openPath: request.openPath,
    }),
});
