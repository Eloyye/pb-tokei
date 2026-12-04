import { writeFile } from "node:fs/promises";
import path from "node:path";

export default {
  packagerConfig: {
    name: "pb-tokei",
    asar: true,
    icon: "assets/icon",
    ignore: [/^\/(?!(?:assets|dist|node_modules)(?:\/|$)|package\.json$)/],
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
