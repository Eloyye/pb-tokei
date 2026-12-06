import { syncMacDevAppName } from "../dist/devAppName.js";

const result = syncMacDevAppName();
if (result.reason === "keys-not-found") {
  console.warn("Warning: could not find CFBundleName/CFBundleDisplayName in Electron Info.plist");
}
