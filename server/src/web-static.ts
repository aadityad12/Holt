import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";
import type { FastifyReply, FastifyRequest } from "fastify";
import { sanitizeUrlPath } from "./safe-url.js";

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

/** Built web app output, found from both server/src/ (dev, tests) and server/dist/ (built). */
export const DEFAULT_WEB_DIST_DIR = fileURLToPath(new URL("../../web/dist", import.meta.url));

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

const KNOWN_ASSET_EXTENSIONS: ReadonlySet<string> = new Set([
  ...Object.keys(CONTENT_TYPES),
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".woff",
  ".ttf",
  ".otf",
  ".eot",
  ".mp3",
  ".mp4",
  ".webm",
  ".wasm",
  ".xml",
  ".pdf",
]);

/** Returns `dir` when it contains a built `index.html`, or undefined otherwise. */
export function existingWebDistDir(dir: string = DEFAULT_WEB_DIST_DIR): string | undefined {
  return existsSync(join(dir, "index.html")) ? dir : undefined;
}

function safeDecode(path: string): string | undefined {
  try {
    return decodeURIComponent(path);
  } catch {
    return undefined;
  }
}

function matchesReservedPrefix(lowerPath: string): boolean {
  return (
    lowerPath === "/api" ||
    lowerPath.startsWith("/api/") ||
    lowerPath === "/ws" ||
    lowerPath.startsWith("/ws/") ||
    lowerPath === "/audit" ||
    lowerPath.startsWith("/audit/") ||
    lowerPath === "/pair" ||
    lowerPath.startsWith("/pair/") ||
    lowerPath === "/pair.js" ||
    lowerPath.startsWith("/pair.js/") ||
    lowerPath === "/healthz" ||
    lowerPath.startsWith("/healthz/") ||
    lowerPath === "/metrics" ||
    lowerPath.startsWith("/metrics/") ||
    lowerPath.startsWith("/sw.js/")
  );
}

function isKnownSpaRoute(lowerPath: string): boolean {
  return (
    lowerPath === "/" ||
    lowerPath === "/new" ||
    lowerPath === "/dashboard" ||
    lowerPath === "/history" ||
    lowerPath === "/inbox" ||
    lowerPath === "/picks" ||
    lowerPath.startsWith("/picks/") ||
    lowerPath === "/usage" ||
    lowerPath.startsWith("/usage/") ||
    lowerPath === "/evaluations" ||
    lowerPath.startsWith("/evaluations/") ||
    lowerPath === "/work" ||
    lowerPath.startsWith("/work/") ||
    lowerPath === "/projects" ||
    lowerPath.startsWith("/projects/") ||
    lowerPath === "/applier" ||
    lowerPath.startsWith("/applier/") ||
    lowerPath === "/arena" ||
    lowerPath.startsWith("/arena/")
  );
}

function isReservedPath(rawPath: string, decodedPath: string): boolean {
  return (
    matchesReservedPrefix(rawPath.toLowerCase()) || matchesReservedPrefix(decodedPath.toLowerCase())
  );
}

/**
 * True when a path looks like a static asset rather than an HTML SPA route:
 * `/manifest.webmanifest`, `/sw.js`, `/assets/*`, `/icons/*`, or a known asset
 * extension (excluding known SPA routes such as `/work/foo.js`).
 */
export function isStaticAssetPath(rawPath: string): boolean {
  const pathOnly = rawPath.split(/[?#]/, 1)[0] ?? "";
  const decoded = safeDecode(pathOnly) ?? pathOnly;
  for (const candidate of [pathOnly, decoded]) {
    const normalized = candidate.replace(/\/+/g, "/").toLowerCase();
    if (isKnownSpaRoute(normalized)) {
      continue;
    }
    if (
      normalized === "/manifest.webmanifest" ||
      normalized === "/sw.js" ||
      normalized.startsWith("/sw.js/") ||
      normalized.startsWith("/assets/") ||
      normalized.startsWith("/icons/") ||
      KNOWN_ASSET_EXTENSIONS.has(extname(normalized))
    ) {
      return true;
    }
  }
  return false;
}

function isMissingOrInaccessibleError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return (
    code === "ENOENT" ||
    code === "ENOTDIR" ||
    code === "EACCES" ||
    code === "EISDIR" ||
    code === "ENAMETOOLONG" ||
    code === "ELOOP"
  );
}

const MIN_COMPRESS_BYTES = 1024;

function isCompressibleContentType(contentType: string): boolean {
  return (
    contentType.startsWith("text/") ||
    contentType.startsWith("application/json") ||
    contentType.startsWith("application/manifest+json") ||
    contentType.startsWith("image/svg+xml")
  );
}

interface CachedAsset {
  relPath: string;
  contentType: string;
  cacheControl: string;
  etag: string;
  compressible: boolean;
  body: Buffer;
  /** undefined until first requested for this encoding; null if compression did not shrink it. */
  br: Buffer | null | undefined;
  gz: Buffer | null | undefined;
  brPending: Promise<Buffer | null> | undefined;
  gzPending: Promise<Buffer | null> | undefined;
}

function buildCachedAsset(relPath: string, contentType: string, body: Buffer): CachedAsset {
  const etag = `"${createHash("sha256").update(body).digest("hex").slice(0, 16)}"`;
  const compressible = isCompressibleContentType(contentType);
  const tooSmall = !compressible || body.length < MIN_COMPRESS_BYTES;
  return {
    relPath,
    contentType,
    cacheControl: cacheControlFor(relPath),
    etag,
    compressible,
    body,
    br: tooSmall ? null : undefined,
    gz: tooSmall ? null : undefined,
    brPending: undefined,
    gzPending: undefined,
  };
}

function compressAssetVariant(asset: CachedAsset, enc: "br" | "gzip"): Promise<Buffer | null> {
  if (enc === "br") {
    if (asset.brPending === undefined) {
      asset.brPending = brotliAsync(asset.body, {
        params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6 },
      }).then(
        (compressed) => {
          const result = compressed.length < asset.body.length ? compressed : null;
          asset.br = result;
          asset.brPending = undefined;
          return result;
        },
        () => {
          asset.brPending = undefined;
          return null;
        },
      );
    }
    return asset.brPending;
  }
  if (asset.gzPending === undefined) {
    asset.gzPending = gzipAsync(asset.body, { level: 6 }).then(
      (compressed) => {
        const result = compressed.length < asset.body.length ? compressed : null;
        asset.gz = result;
        asset.gzPending = undefined;
        return result;
      },
      () => {
        asset.gzPending = undefined;
        return null;
      },
    );
  }
  return asset.gzPending;
}

function preloadStaticAssets(rootReal: string): Map<string, CachedAsset> {
  const assets = new Map<string, CachedAsset>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const candidate = join(dir, entry.name);
      try {
        const stat = lstatSync(candidate);
        if (stat.isDirectory()) {
          walk(candidate);
          continue;
        }
        if (!stat.isFile()) {
          continue;
        }
        const realCandidate = realpathSync(candidate);
        if (!realCandidate.startsWith(rootReal + sep)) {
          continue;
        }
        const relPath = relative(rootReal, candidate).replaceAll("\\", "/");
        const contentType = CONTENT_TYPES[extname(relPath).toLowerCase()];
        if (contentType === undefined) {
          continue;
        }
        assets.set(relPath, buildCachedAsset(relPath, contentType, readFileSync(realCandidate)));
      } catch (error) {
        if (isMissingOrInaccessibleError(error)) {
          continue;
        }
        throw error;
      }
    }
  };
  walk(rootReal);
  return assets;
}

function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
  if (header === undefined) return false;
  const raw = Array.isArray(header) ? header.join(",") : header;
  if (raw.trim() === "*") return true;
  for (const part of raw.split(",")) {
    const token = part.trim().replace(/^W\//i, "");
    if (token === etag) return true;
  }
  return false;
}

function preferredEncoding(header: string | string[] | undefined): "br" | "gzip" | null {
  if (header === undefined) return null;
  const raw = (Array.isArray(header) ? header.join(",") : header).toLowerCase();
  if (/\bbr\b(?!\s*;\s*q\s*=\s*0(?:\.0+)?(?:\s*,|$))/.test(raw)) return "br";
  if (/\bgzip\b(?!\s*;\s*q\s*=\s*0(?:\.0+)?(?:\s*,|$))/.test(raw)) return "gzip";
  return null;
}

function normalizeStaticRelPath(decodedPath: string): string | null {
  if (decodedPath.includes("\0") || decodedPath.includes("\\")) {
    return null;
  }
  const stripped = decodedPath.replace(/^\/+/, "");
  const relPath = stripped === "" ? "index.html" : stripped;
  const segments = relPath.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return null;
  }
  return relPath;
}

function cacheControlFor(relPath: string): string {
  if (relPath.startsWith("assets/")) {
    return "private, max-age=31536000, immutable";
  }
  if (relPath === "sw.js" || relPath.endsWith(".html")) {
    return "private, no-cache";
  }
  return "private, max-age=3600";
}

function sendBody(
  reply: FastifyReply,
  asset: CachedAsset,
  body: Buffer,
  encoding: "br" | "gzip" | null,
): FastifyReply {
  if (encoding !== null) {
    void reply.header("content-encoding", encoding);
  }
  void reply
    .code(200)
    .header("content-type", asset.contentType)
    .header("content-length", String(body.length));
  return reply.send(body);
}

function sendStaticAsset(
  request: FastifyRequest,
  reply: FastifyReply,
  asset: CachedAsset,
): FastifyReply | Promise<FastifyReply> {
  void reply.header("etag", asset.etag).header("cache-control", asset.cacheControl);
  if (asset.compressible) {
    void reply.header("vary", "Accept-Encoding");
  }
  if (matchesIfNoneMatch(request.headers["if-none-match"], asset.etag)) {
    return reply.code(304).send();
  }
  const enc = preferredEncoding(request.headers["accept-encoding"]);
  if (enc === "br") {
    if (asset.br !== undefined) {
      return sendBody(reply, asset, asset.br ?? asset.body, asset.br !== null ? "br" : null);
    }
    return compressAssetVariant(asset, "br").then((compressed) =>
      sendBody(reply, asset, compressed ?? asset.body, compressed !== null ? "br" : null),
    );
  }
  if (enc === "gzip") {
    if (asset.gz !== undefined) {
      return sendBody(reply, asset, asset.gz ?? asset.body, asset.gz !== null ? "gzip" : null);
    }
    return compressAssetVariant(asset, "gzip").then((compressed) =>
      sendBody(reply, asset, compressed ?? asset.body, compressed !== null ? "gzip" : null),
    );
  }
  return sendBody(reply, asset, asset.body, null);
}

type IconHandler = (
  request: FastifyRequest,
  reply: FastifyReply,
) => FastifyReply | Promise<FastifyReply>;

export interface WebStaticHandler {
  installIcons: ReadonlyMap<string, IconHandler>;
  serveIndex: (
    request: FastifyRequest,
    reply: FastifyReply,
  ) => FastifyReply | Promise<FastifyReply> | undefined;
  serveNotFoundFallback: (
    request: FastifyRequest,
    reply: FastifyReply,
  ) => FastifyReply | Promise<FastifyReply> | undefined;
}

/**
 * Creates static asset and SPA fallback handlers rooted at `webDistDir`.
 * Preloads assets into memory with precomputed ETags so requests perform zero
 * synchronous filesystem I/O on the event loop; gzip/brotli variants are
 * compressed lazily off the event loop on first request and cached in memory.
 * Returns undefined when `webDistDir` has no readable `index.html`.
 */
export function createWebStaticHandler(webDistDir: string): WebStaticHandler | undefined {
  const indexCandidate = join(webDistDir, "index.html");
  if (!existsSync(webDistDir) || !existsSync(indexCandidate)) {
    return undefined;
  }
  let rootReal: string;
  let assets: Map<string, CachedAsset>;
  try {
    rootReal = realpathSync(webDistDir);
    const indexStat = lstatSync(indexCandidate);
    if (!indexStat.isFile()) {
      return undefined;
    }
    const indexReal = realpathSync(indexCandidate);
    if (!indexReal.startsWith(rootReal + sep)) {
      return undefined;
    }
    assets = preloadStaticAssets(rootReal);
    if (!assets.has("index.html")) {
      return undefined;
    }
  } catch (error) {
    if (isMissingOrInaccessibleError(error)) {
      return undefined;
    }
    throw error;
  }
  const indexAsset = assets.get("index.html")!;
  // Keep `resolve` referenced via path guard if needed in future; verify index path is inside root.
  void resolve(rootReal, "index.html");

  // Bind each handler to one preloaded PNG. Never dispatch a cookie-free
  // request through the general filesystem or SPA fallback.
  const installIcons = new Map<string, IconHandler>();
  for (const path of [
    "apple-touch-icon.png",
    "icons/holt-192.png",
    "icons/holt-512.png",
    "icons/holt-512-maskable.png",
  ]) {
    const icon = assets.get(path);
    if (icon)
      installIcons.set("/" + path, (request, reply) => sendStaticAsset(request, reply, icon));
  }

  return {
    installIcons,
    serveIndex: (request, reply) => {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return undefined;
      }
      return sendStaticAsset(request, reply, indexAsset);
    },
    serveNotFoundFallback: (request, reply) => {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return undefined;
      }
      const rawTarget = request.raw.url ?? request.url;
      if (rawTarget.startsWith("//")) {
        return undefined;
      }
      const rawPath = sanitizeUrlPath(rawTarget);
      const decoded = safeDecode(rawPath);
      if (
        decoded === undefined ||
        decoded.startsWith("//") ||
        decoded.includes("\0") ||
        decoded.includes("\\") ||
        decoded.split("/").some((seg) => seg === "." || seg === "..") ||
        isReservedPath(rawPath, decoded)
      ) {
        return undefined;
      }

      const relPath = normalizeStaticRelPath(decoded);
      if (relPath !== null) {
        const asset = assets.get(relPath);
        if (asset !== undefined) {
          return sendStaticAsset(request, reply, asset);
        }
      }

      if (isStaticAssetPath(decoded)) {
        return undefined;
      }

      return sendStaticAsset(request, reply, indexAsset);
    },
  };
}
