import { writeFile } from "node:fs/promises";
import path from "node:path";

const excludeNonRuntimeFiles = /^\/(?!(?:assets|dist|node_modules)(?:\/|$)|package\.json$)/;

export function createForgeConfig(env = process.env) {
  const isStandalone = env.PB_TOKEI_STANDALONE === "1";

  const packagerConfig = {
    name: "pb-tokei",
    appBundleId: "io.github.eloyye.pb-tokei",
    appCategoryType: "public.app-category.productivity",
    asar: true,
    icon: "assets/icon",
    ignore: [excludeNonRuntimeFiles],
  };

  return {
    packagerConfig,
    makers: [],
    hooks: {
      async packageAfterCopy(_config, buildPath, _electronVersion, platform) {
        if (platform === "darwin" && !isStandalone) {
          const repoRoot = path.resolve(import.meta.dirname, "..");
          await writeFile(path.join(buildPath, "dev-checkout.json"), JSON.stringify(repoRoot));
        }
      },
    },
  };
}

export default createForgeConfig();
