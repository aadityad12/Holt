import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import type { FastifyReply, FastifyRequest } from "fastify";
import { sanitizeUrlPath } from "./safe-url.js";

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
  br: Buffer | null;
  gz: Buffer | null;
}

function buildCachedAsset(relPath: string, contentType: string, body: Buffer): CachedAsset {
  const etag = `"${createHash("sha256").update(body).digest("hex").slice(0, 16)}"`;
  const compressible = isCompressibleContentType(contentType);
  let br: Buffer | null = null;
  let gz: Buffer | null = null;
  if (compressible && body.length >= MIN_COMPRESS_BYTES) {
    const brotli = brotliCompressSync(body, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6 },
    });
    if (brotli.length < body.length) br = brotli;
    const gzip = gzipSync(body, { level: 6 });
    if (gzip.length < body.length) gz = gzip;
  }
  return {
    relPath,
    contentType,
    cacheControl: cacheControlFor(relPath),
    etag,
    compressible,
    body,
    br,
    gz,
  };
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

function sendStaticAsset(
  request: FastifyRequest,
  reply: FastifyReply,
  asset: CachedAsset,
): FastifyReply {
  void reply.header("etag", asset.etag).header("cache-control", asset.cacheControl);
  if (asset.compressible) {
    void reply.header("vary", "Accept-Encoding");
  }
  if (matchesIfNoneMatch(request.headers["if-none-match"], asset.etag)) {
    return reply.code(304).send();
  }
  const enc = preferredEncoding(request.headers["accept-encoding"]);
  let body = asset.body;
  if (enc === "br" && asset.br !== null) {
    body = asset.br;
    void reply.header("content-encoding", "br");
  } else if (enc === "gzip" && asset.gz !== null) {
    body = asset.gz;
    void reply.header("content-encoding", "gzip");
  }
  void reply
    .code(200)
    .header("content-type", asset.contentType)
    .header("content-length", String(body.length));
  return reply.send(body);
}

export interface WebStaticHandler {
  serveIndex: (request: FastifyRequest, reply: FastifyReply) => FastifyReply | undefined;
  serveNotFoundFallback: (request: FastifyRequest, reply: FastifyReply) => FastifyReply | undefined;
}

/**
 * Creates static asset and SPA fallback handlers rooted at `webDistDir`.
 * Preloads assets into memory with precomputed ETags and gzip/brotli variants so
 * requests perform zero synchronous filesystem I/O on the event loop.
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

  return {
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
