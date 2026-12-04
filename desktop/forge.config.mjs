import { writeFile } from "node:fs/promises";
import path from "node:path";

const excludeNonRuntimeFiles = /^\/(?!(?:assets|dist|node_modules)(?:\/|$)|package\.json$)/;

export default {
  packagerConfig: {
    name: "pb-tokei",
    asar: true,
    icon: "assets/icon",
    ignore: [excludeNonRuntimeFiles],
  },
  makers: [],
  hooks: {
    async packageAfterCopy(_config, buildPath, _electronVersion, platform) {
      if (platform === "darwin") {
        const repoRoot = path.resolve(import.meta.dirname, "..");
        await writeFile(path.join(buildPath, "dev-checkout.json"), JSON.stringify(repoRoot));
      }
    },
  },
};
