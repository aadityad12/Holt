const CACHE_PREFIX = "holt-shell-";
const CACHE_VERSION = "dev-v1";
const CACHE_NAME = CACHE_PREFIX + CACHE_VERSION;

const PRECACHE_ASSETS = [
  "/",
  "/index.html",
  "/manifest.webmanifest",
  "/apple-touch-icon.png",
  "/icons/holt-192.png",
  "/icons/holt-512.png",
  "/icons/holt-512-maskable.png",
];
const PRECACHE_SET = new Set(PRECACHE_ASSETS);

const EXCLUDED_PREFIXES = [
  "/api",
  "/ws",
  "/audit",
  "/pair",
  "/pair.js",
  "/healthz",
  "/metrics",
  "/sw.js",
];

function safeDecode(pathname) {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

function normalizeSlashes(pathname) {
  return pathname.replace(/\/+/g, "/");
}

function matchesExcludedPrefix(path) {
  const lower = normalizeSlashes(path).toLowerCase();
  return EXCLUDED_PREFIXES.some((prefix) => lower === prefix || lower.startsWith(prefix + "/"));
}

function isExcludedPath(pathname) {
  return matchesExcludedPrefix(pathname) || matchesExcludedPrefix(safeDecode(pathname));
}

function isHtmlShellPath(pathname) {
  return pathname === "/" || pathname === "/index.html";
}

function headerValue(response, name) {
  if (!response || !response.headers || typeof response.headers.get !== "function") {
    return "";
  }
  return response.headers.get(name) || "";
}

function hasNoStore(cacheControl) {
  return cacheControl
    .toLowerCase()
    .split(",")
    .some((directive) => directive.trim() === "no-store");
}

function isCacheableResponse(response, requireHtml) {
  if (
    !response ||
    response.status !== 200 ||
    response.redirected === true ||
    response.type !== "basic"
  ) {
    return false;
  }
  if (hasNoStore(headerValue(response, "cache-control"))) {
    return false;
  }
  if (requireHtml) {
    const mediaType = headerValue(response, "content-type").split(";", 1)[0].trim().toLowerCase();
    if (mediaType !== "text/html") {
      return false;
    }
  }
  return true;
}

async function networkFirstShell(request, cacheKey) {
  try {
    return await fetch(request);
  } catch (error) {
    const cache = await caches.open(CACHE_NAME);
    const cached =
      (await cache.match(cacheKey)) ||
      (await cache.match("/index.html")) ||
      (await cache.match("/"));
    if (cached) {
      return cached;
    }
    throw error;
  }
}

async function cacheFirstAsset(request, cacheKey) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(cacheKey);
  if (cached) {
    return cached;
  }
  const response = await fetch(request);
  if (isCacheableResponse(response, false)) {
    await cache.put(cacheKey, response.clone());
  }
  return response;
}

async function networkOnlyWithOfflineShell(request) {
  try {
    return await fetch(request);
  } catch (error) {
    const cache = await caches.open(CACHE_NAME);
    const cached = (await cache.match("/index.html")) || (await cache.match("/"));
    if (cached) {
      return cached;
    }
    throw error;
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const entries = await Promise.all(
        PRECACHE_ASSETS.map(async (asset) => {
          if (isExcludedPath(asset)) {
            throw new Error(`Refusing to precache excluded path: ${asset}`);
          }
          const response = await fetch(asset, { cache: "no-cache" });
          if (!isCacheableResponse(response, isHtmlShellPath(asset))) {
            throw new Error(`Precache fetch failed for ${asset}: status ${response.status}`);
          }
          return [asset, response];
        }),
      );
      const existed = await caches.has(CACHE_NAME);
      const cache = await caches.open(CACHE_NAME);
      try {
        await Promise.all(entries.map(([asset, response]) => cache.put(asset, response)));
      } catch (error) {
        if (!existed) {
          await caches.delete(CACHE_NAME);
        }
        throw error;
      }
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") {
    return;
  }

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) {
    return;
  }
  if (isExcludedPath(url.pathname)) {
    return;
  }

  if (url.search !== "") {
    if (request.mode === "navigate") {
      event.respondWith(networkOnlyWithOfflineShell(request));
    }
    return;
  }

  const cacheKey = url.pathname;
  if (isHtmlShellPath(cacheKey)) {
    event.respondWith(networkFirstShell(request, cacheKey));
    return;
  }

  if (PRECACHE_SET.has(cacheKey)) {
    event.respondWith(cacheFirstAsset(request, cacheKey));
    return;
  }

  if (request.mode === "navigate") {
    event.respondWith(networkOnlyWithOfflineShell(request));
  }
});
