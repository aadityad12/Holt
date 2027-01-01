import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isExcludedAssetPath, isLoadedOnDemand } from "../vite.config.js";

const WEB_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function pngDimensions(buf: Buffer): { width: number; height: number } {
  const pngMagic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  expect(buf.subarray(0, 8).equals(pngMagic)).toBe(true);
  expect(buf.subarray(12, 16).toString("ascii")).toBe("IHDR");
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

describe("Vite build output (CSP and PWA assets)", () => {
  let outDir: string;

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), "holt-web-build-"));
    await build({
      root: WEB_DIR,
      logLevel: "silent",
      build: {
        outDir,
        emptyOutDir: true,
      },
    });
  }, 30_000);

  afterAll(() => {
    if (outDir) {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it("produces index.html with zero inline <script> tags and a manifest link", () => {
    const html = readFileSync(join(outDir, "index.html"), "utf8");
    const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(scriptTags.length).toBeGreaterThanOrEqual(1);
    for (const [, attrs = "", body = ""] of scriptTags) {
      expect(attrs).toMatch(/\btype=["']module["']/i);
      expect(attrs).toMatch(/\bsrc=["']\/assets\/[^"']+\.js["']/i);
      expect(body.trim()).toBe("");
    }
    expect(html).not.toMatch(/\son[a-z]+=/i);
    expect(html).toContain(
      '<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials"',
    );
  });

  it("emits manifest.webmanifest and valid PNG icons", () => {
    const manifestPath = join(outDir, "manifest.webmanifest");
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      name: string;
      short_name: string;
      start_url: string;
      scope: string;
      display: string;
      theme_color: string;
      background_color: string;
      icons: { src: string; sizes: string; type: string; purpose: string }[];
    };
    expect(manifest).toMatchObject({
      name: "Holt",
      short_name: "Holt",
      start_url: "/",
      scope: "/",
      display: "standalone",
    });
    expect(manifest.theme_color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(manifest.background_color).toMatch(/^#[0-9a-f]{6}$/i);

    const html = readFileSync(join(outDir, "index.html"), "utf8");
    expect(html).toContain('rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png"');
    const touch = readFileSync(join(outDir, "apple-touch-icon.png"));
    expect(pngDimensions(touch)).toEqual({ width: 180, height: 180 });
    expect(touch).toEqual(readFileSync(join(WEB_DIR, "../docs/brand/holt-touch.png")));
    for (const { src, sizes } of manifest.icons) {
      const { width, height } = pngDimensions(readFileSync(join(outDir, src)));
      expect(sizes).toBe(`${width}x${height}`);
    }
    const icon192 = readFileSync(join(outDir, "icons/holt-192.png"));
    const icon512 = readFileSync(join(outDir, "icons/holt-512.png"));
    const iconMaskable = readFileSync(join(outDir, "icons/holt-512-maskable.png"));
    expect(pngDimensions(icon192)).toEqual({ width: 192, height: 192 });
    expect(pngDimensions(icon512)).toEqual({ width: 512, height: 512 });
    expect(pngDimensions(iconMaskable)).toEqual({ width: 512, height: 512 });
  });

  it("emits sw.js populated with built assets and a versioned cache key", () => {
    const swPath = join(outDir, "sw.js");
    expect(existsSync(swPath)).toBe(true);
    const sw = readFileSync(swPath, "utf8");
    expect(sw).not.toContain('const CACHE_VERSION = "dev-v1"');
    expect(sw).toMatch(/const CACHE_VERSION = "[0-9a-f]{12}";/);
    expect(sw).toContain('"/index.html"');
    expect(sw).toContain('"/manifest.webmanifest"');
    expect(sw).toMatch(/"\/assets\/[^"]+\.js"/);
    expect(sw).toMatch(/"\/assets\/[^"]+\.css"/);
    const precacheMatch = sw.match(/const PRECACHE_ASSETS = (\[[\s\S]*?\]);/);
    expect(precacheMatch?.[1]).toBeDefined();
    expect(precacheMatch?.[1]).not.toContain('"/sw.js"');
  });

  it("excludes reserved paths in build-time precache filtering", () => {
    for (const path of [
      "/api",
      "/api/status",
      "/ws/session",
      "/audit",
      "/pair",
      "/pair.js",
      "/healthz",
      "/metrics",
      "/sw.js",
      "//audit",
      "/%61pi/status",
    ]) {
      expect(isExcludedAssetPath(path), path).toBe(true);
    }
    expect(isExcludedAssetPath("/assets/index-123.js")).toBe(false);
    expect(isExcludedAssetPath("/manifest.webmanifest")).toBe(false);
  });

  it("leaves pdf.js out of the precache, under the names the build gives it", async () => {
    const result = await build({
      root: resolve(WEB_DIR, "e2e/latex"),
      configFile: false,
      logLevel: "silent",
      resolve: { conditions: ["development"] },
      build: { write: false },
    });
    const { output } = [result].flat()[0] as { output: { fileName: string }[] };
    const names = output.map((file) => `/${file.fileName}`);
    const pdfjs = names.filter((name) => name.includes("pdf") && name.startsWith("/assets/"));
    expect(pdfjs.filter((name) => name.endsWith(".mjs"))).toHaveLength(1);
    expect(pdfjs.length).toBeGreaterThan(1);
    for (const name of pdfjs) expect(isLoadedOnDemand(name), name).toBe(true);
    for (const name of names.filter((entry) => !pdfjs.includes(entry))) {
      expect(isLoadedOnDemand(name), name).toBe(false);
    }
    expect(isLoadedOnDemand("/assets/index-123.js")).toBe(false);
    expect(isLoadedOnDemand("/assets/editor-123.js")).toBe(true);
    expect(isLoadedOnDemand("/assets/inbox-123.js")).toBe(true);
    expect(isLoadedOnDemand("/assets/history-123.js")).toBe(true);
  });

  it("keeps app-specific API helpers and schemas out of the entry script", () => {
    const html = readFileSync(join(outDir, "index.html"), "utf8");
    const match = html.match(/src="(\/assets\/index-[^"]+\.js)"/);
    expect(match?.[1]).toBeDefined();
    const entry = readFileSync(join(outDir, match![1]!.slice(1)), "utf8");
    for (const endpoint of [
      "/api/arena/",
      "/api/usage",
      "/api/evaluations",
      "/api/inbox",
      "/api/owner-shell",
      "/api/publish/preview",
    ]) {
      expect(entry, `entry should not bundle ${endpoint}`).not.toContain(endpoint);
    }
  });
});
