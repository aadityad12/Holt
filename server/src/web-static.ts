import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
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

function resolveSafeStaticFile(
  rootReal: string,
  decodedPath: string,
): { body: Buffer; relPath: string; contentType: string } | null {
  if (decodedPath.includes("\0") || decodedPath.includes("\\")) {
    return null;
  }
  const stripped = decodedPath.replace(/^\/+/, "");
  const relPath = stripped === "" ? "index.html" : stripped;
  const segments = relPath.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return null;
  }

  const candidate = resolve(rootReal, relPath);
  if (candidate !== rootReal && !candidate.startsWith(rootReal + sep)) {
    return null;
  }
  const contentType = CONTENT_TYPES[extname(relPath).toLowerCase()];
  if (contentType === undefined) {
    return null;
  }
  try {
    const stat = lstatSync(candidate);
    if (!stat.isFile()) {
      return null;
    }
    const realCandidate = realpathSync(candidate);
    if (!realCandidate.startsWith(rootReal + sep)) {
      return null;
    }
    const body = readFileSync(realCandidate);
    return { body, relPath, contentType };
  } catch (error) {
    if (isMissingOrInaccessibleError(error)) {
      return null;
    }
    throw error;
  }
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

function sendStaticBuffer(
  reply: FastifyReply,
  body: Buffer,
  relPath: string,
  contentType: string,
): FastifyReply {
  void reply
    .code(200)
    .header("content-type", contentType)
    .header("cache-control", cacheControlFor(relPath))
    .header("content-length", String(body.length));
  return reply.send(body);
}

function readIndexBuffer(indexReal: string): Buffer | null {
  try {
    return readFileSync(indexReal);
  } catch (error) {
    if (isMissingOrInaccessibleError(error)) {
      return null;
    }
    throw error;
  }
}

export interface WebStaticHandler {
  serveIndex: (request: FastifyRequest, reply: FastifyReply) => FastifyReply | undefined;
  serveNotFoundFallback: (request: FastifyRequest, reply: FastifyReply) => FastifyReply | undefined;
}

/**
 * Creates static asset and SPA fallback handlers rooted at `webDistDir`.
 * Returns undefined when `webDistDir` has no readable `index.html`.
 */
export function createWebStaticHandler(webDistDir: string): WebStaticHandler | undefined {
  const indexCandidate = join(webDistDir, "index.html");
  if (!existsSync(webDistDir) || !existsSync(indexCandidate)) {
    return undefined;
  }
  let rootReal: string;
  let indexReal: string;
  try {
    rootReal = realpathSync(webDistDir);
    const indexStat = lstatSync(indexCandidate);
    if (!indexStat.isFile()) {
      return undefined;
    }
    indexReal = realpathSync(indexCandidate);
    if (!indexReal.startsWith(rootReal + sep)) {
      return undefined;
    }
  } catch (error) {
    if (isMissingOrInaccessibleError(error)) {
      return undefined;
    }
    throw error;
  }

  return {
    serveIndex: (request, reply) => {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return undefined;
      }
      const indexBody = readIndexBuffer(indexReal);
      if (indexBody === null) {
        return undefined;
      }
      return sendStaticBuffer(reply, indexBody, "index.html", "text/html; charset=utf-8");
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

      const file = resolveSafeStaticFile(rootReal, decoded);
      if (file !== null) {
        return sendStaticBuffer(reply, file.body, file.relPath, file.contentType);
      }

      if (isStaticAssetPath(decoded)) {
        return undefined;
      }

      const indexBody = readIndexBuffer(indexReal);
      if (indexBody === null) {
        return undefined;
      }
      return sendStaticBuffer(reply, indexBody, "index.html", "text/html; charset=utf-8");
    },
  };
}
