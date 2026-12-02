import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin, type ResolvedConfig } from "vite";

function collectStaticAssets(outDir: string): string[] {
  const paths: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      const rel = relative(outDir, fullPath).replaceAll("\\", "/");
      if (rel === "sw.js" || rel.endsWith(".map")) {
        continue;
      }
      paths.push(`/${rel}`);
    }
  };
  walk(outDir);
  paths.sort();
  return ["/", ...paths];
}

function serviceWorkerManifestPlugin(): Plugin {
  let resolvedConfig: ResolvedConfig | undefined;

  return {
    name: "holt-service-worker-manifest",
    configResolved(config) {
      resolvedConfig = config;
    },
    closeBundle() {
      if (resolvedConfig === undefined || resolvedConfig.command !== "build") {
        return;
      }
      const outDir = resolve(resolvedConfig.root, resolvedConfig.build.outDir);
      const swPath = join(outDir, "sw.js");
      if (!existsSync(swPath)) {
        return;
      }
      const assets = collectStaticAssets(outDir);
      const hash = createHash("sha256");
      for (const asset of assets) {
        if (asset === "/") {
          continue;
        }
        hash.update(asset);
        hash.update(readFileSync(join(outDir, asset.slice(1))));
      }
      const version = hash.digest("hex").slice(0, 12);
      const source = readFileSync(swPath, "utf8")
        .replace(
          /const CACHE_VERSION = "[^"]+";/,
          `const CACHE_VERSION = ${JSON.stringify(version)};`,
        )
        .replace(
          /const PRECACHE_ASSETS = \[[\s\S]*?\];/,
          `const PRECACHE_ASSETS = ${JSON.stringify(assets, null, 2)};`,
        );
      writeFileSync(swPath, source, "utf8");
    },
  };
}

export default defineConfig({
  plugins: [react(), serviceWorkerManifestPlugin()],
  resolve: {
    conditions: ["development"],
  },
});
