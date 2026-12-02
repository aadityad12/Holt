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

const ASSET_EXTENSION = /\.[A-Za-z0-9]{1,12}$/;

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
    lowerPath === "/healthz"
  );
}

function isReservedPath(rawPath: string, decodedPath: string): boolean {
  return (
    matchesReservedPrefix(rawPath.toLowerCase()) || matchesReservedPrefix(decodedPath.toLowerCase())
  );
}

function resolveSafeStaticFile(
  rootReal: string,
  decodedPath: string,
): { filePath: string; relPath: string; contentType: string } | undefined {
  if (decodedPath.includes("\0") || decodedPath.includes("\\")) {
    return undefined;
  }
  const stripped = decodedPath.replace(/^\/+/, "");
  const relPath = stripped === "" ? "index.html" : stripped;
  const segments = relPath.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return undefined;
  }

  const candidate = resolve(rootReal, relPath);
  if (candidate !== rootReal && !candidate.startsWith(rootReal + sep)) {
    return undefined;
  }
  if (!existsSync(candidate)) {
    return undefined;
  }
  const stat = lstatSync(candidate);
  if (!stat.isFile()) {
    return undefined;
  }
  const realCandidate = realpathSync(candidate);
  if (!realCandidate.startsWith(rootReal + sep)) {
    return undefined;
  }
  const contentType = CONTENT_TYPES[extname(relPath).toLowerCase()];
  if (contentType === undefined) {
    return undefined;
  }
  return { filePath: realCandidate, relPath, contentType };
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

function sendStaticFile(
  request: FastifyRequest,
  reply: FastifyReply,
  filePath: string,
  relPath: string,
  contentType: string,
): FastifyReply {
  const body = readFileSync(filePath);
  void reply
    .code(200)
    .header("content-type", contentType)
    .header("cache-control", cacheControlFor(relPath))
    .header("content-length", String(body.length));
  return reply.send(request.method === "HEAD" ? undefined : body);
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
  const rootReal = realpathSync(webDistDir);
  const indexStat = lstatSync(indexCandidate);
  if (!indexStat.isFile()) {
    return undefined;
  }
  const indexReal = realpathSync(indexCandidate);
  if (!indexReal.startsWith(rootReal + sep)) {
    return undefined;
  }

  return {
    serveIndex: (request, reply) => {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return undefined;
      }
      return sendStaticFile(request, reply, indexReal, "index.html", "text/html; charset=utf-8");
    },
    serveNotFoundFallback: (request, reply) => {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return undefined;
      }
      const rawPath = sanitizeUrlPath(request.raw.url ?? request.url);
      const decoded = safeDecode(rawPath);
      if (
        decoded === undefined ||
        decoded.includes("\0") ||
        decoded.includes("\\") ||
        decoded.split("/").some((seg) => seg === "." || seg === "..") ||
        isReservedPath(rawPath, decoded)
      ) {
        return undefined;
      }

      const file = resolveSafeStaticFile(rootReal, decoded);
      if (file !== undefined) {
        return sendStaticFile(request, reply, file.filePath, file.relPath, file.contentType);
      }

      const lower = decoded.toLowerCase();
      if (
        lower.startsWith("/assets/") ||
        lower.startsWith("/icons/") ||
        ASSET_EXTENSION.test(decoded)
      ) {
        return undefined;
      }

      return sendStaticFile(request, reply, indexReal, "index.html", "text/html; charset=utf-8");
    },
  };
}
