import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin, type ResolvedConfig } from "vite";

const EXCLUDED_ASSET_PREFIXES = [
  "/api",
  "/ws",
  "/audit",
  "/pair",
  "/pair.js",
  "/healthz",
  "/metrics",
  "/sw.js",
];

function safeDecode(pathname: string): string {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

function matchesExcludedPrefix(pathname: string): boolean {
  const lower = pathname.replace(/\/+/g, "/").toLowerCase();
  return EXCLUDED_ASSET_PREFIXES.some(
    (prefix) => lower === prefix || lower.startsWith(`${prefix}/`),
  );
}

export function isExcludedAssetPath(pathname: string): boolean {
  return matchesExcludedPrefix(pathname) || matchesExcludedPrefix(safeDecode(pathname));
}

/**
 * pdf.js is large and only the PDF view of the Applier needs it, so the service worker does not
 * fetch it for every device ahead of time. The browser loads it when a PDF is first shown.
 */
export function isLoadedOnDemand(pathname: string): boolean {
  return /^\/assets\/pdf[.-]/.test(pathname);
}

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
      const assetPath = `/${rel}`;
      if (isExcludedAssetPath(assetPath) || isLoadedOnDemand(assetPath)) {
        continue;
      }
      paths.push(assetPath);
    }
  };
  walk(outDir);
  paths.sort();
  return ["/", ...paths];
}

const CACHE_VERSION_PATTERN = /const CACHE_VERSION = "[^"]+";/;
const PRECACHE_ASSETS_PATTERN = /const PRECACHE_ASSETS = \[[\s\S]*?\];/;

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
        throw new Error(`Expected built service worker at ${swPath}`);
      }
      const assets = collectStaticAssets(outDir);
      const original = readFileSync(swPath, "utf8");
      if (!CACHE_VERSION_PATTERN.test(original)) {
        throw new Error("sw.js is missing the CACHE_VERSION placeholder");
      }
      if (!PRECACHE_ASSETS_PATTERN.test(original)) {
        throw new Error("sw.js is missing the PRECACHE_ASSETS placeholder");
      }
      const hash = createHash("sha256");
      // Include the service worker source itself so a worker-only update gets a fresh cache name.
      hash.update("/sw.js");
      hash.update(original);
      for (const asset of assets) {
        if (asset === "/") {
          continue;
        }
        hash.update(asset);
        hash.update(readFileSync(join(outDir, asset.slice(1))));
      }
      const version = hash.digest("hex").slice(0, 12);
      const source = original
        .replace(CACHE_VERSION_PATTERN, () => `const CACHE_VERSION = ${JSON.stringify(version)};`)
        .replace(
          PRECACHE_ASSETS_PATTERN,
          () => `const PRECACHE_ASSETS = ${JSON.stringify(assets, null, 2)};`,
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
