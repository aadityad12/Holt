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
 * Large or secondary route-split chunks (pdf.js, xterm/terminal, the code editor and its languages,
 * secondary pages) are loaded on
 * demand when the user opens those routes, rather than blocking initial SW precache on every device.
 */
const ON_DEMAND_CHUNK =
  /^\/assets\/(?:pdf|ApplierPage|ArenaPage|Changes|ChatPage|DashboardPage|DiffView|EvaluationsPage|HistoryPage|InboxPage|ItemRow|LimitsPage|OwnerShellTab|PicksList|ProjectPage|PublishSheet|PullFiles|PullLists|PullPage|SafeMarkdown|ScoutNotConnected|SyncNotice|TerminalView|UsageDevicesPage|UsagePage|WorkBriefing|WorkView|highlight\.worker|editor|lib|libesm|xterm|usage|history|inbox|publish|arena|evaluations|approvals|files|owner-shell|projects|pulls)[.-]/;

export function isLoadedOnDemand(pathname: string): boolean {
  return ON_DEMAND_CHUNK.test(pathname);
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

function preloadPrimaryFontPlugin(): Plugin {
  return {
    name: "holt-preload-primary-font",
    transformIndexHtml(html, ctx) {
      const bundle = ctx.bundle;
      if (bundle === undefined) {
        return html;
      }
      const primaryFont = Object.keys(bundle).find((fileName) =>
        /^assets\/atkinson-next-latin-(?!italic-|ext-)[^.]+\.woff2$/.test(fileName),
      );
      if (primaryFont === undefined) {
        return html;
      }
      return {
        html,
        tags: [
          {
            tag: "link",
            attrs: {
              rel: "preload",
              href: `/${primaryFont}`,
              as: "font",
              type: "font/woff2",
              crossorigin: "",
            },
            injectTo: "head",
          },
        ],
      };
    },
  };
}

export default defineConfig({
  plugins: [react(), preloadPrimaryFontPlugin(), serviceWorkerManifestPlugin()],
  resolve: {
    conditions: ["development"],
  },
  build: {
    rollupOptions: {
      output: {
        // The editor's many chunks go by one name, by which the precache leaves them out.
        chunkFileNames: ({ moduleIds }) =>
          moduleIds.some((id) => /@(?:codemirror|lezer)\//.test(id))
            ? "assets/editor-[hash].js"
            : "assets/[name]-[hash].js",
      },
    },
  },
});
