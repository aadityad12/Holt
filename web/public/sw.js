const CACHE_PREFIX = "holt-shell-";
const CACHE_VERSION = "dev-v1";
const CACHE_NAME = CACHE_PREFIX + CACHE_VERSION;

const PRECACHE_ASSETS = [
  "/",
  "/index.html",
  "/manifest.webmanifest",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-512-maskable.png",
];

function safeDecode(pathname) {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

function matchesExcludedPrefix(lowerPath) {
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
    lowerPath === "/healthz" ||
    lowerPath === "/sw.js"
  );
}

function isExcludedPath(pathname) {
  return (
    matchesExcludedPrefix(pathname.toLowerCase()) ||
    matchesExcludedPrefix(safeDecode(pathname).toLowerCase())
  );
}

function isHtmlShellPath(pathname) {
  return pathname === "/" || pathname === "/index.html";
}

function isStaticAssetPath(pathname) {
  if (isExcludedPath(pathname)) {
    return false;
  }
  return (
    isHtmlShellPath(pathname) ||
    pathname === "/manifest.webmanifest" ||
    pathname.startsWith("/assets/") ||
    pathname.startsWith("/icons/")
  );
}

function isCacheableResponse(response) {
  return Boolean(response && response.ok && response.type === "basic");
}

async function networkFirstShell(request) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetch(request);
    if (isCacheableResponse(response)) {
      await cache.put(request, response.clone());
    }
    return response;
  } catch (error) {
    const cached =
      (await cache.match(request)) ||
      (await cache.match("/index.html")) ||
      (await cache.match("/"));
    if (cached) {
      return cached;
    }
    throw error;
  }
}

async function cacheFirstAsset(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  if (cached) {
    return cached;
  }
  const response = await fetch(request);
  if (isCacheableResponse(response)) {
    await cache.put(request, response.clone());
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
    caches.open(CACHE_NAME).then(async (cache) => {
      await Promise.all(
        PRECACHE_ASSETS.map(async (asset) => {
          const response = await fetch(asset, { cache: "no-cache" });
          if (isCacheableResponse(response)) {
            await cache.put(asset, response);
          }
        }),
      );
    }),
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

  if (isHtmlShellPath(url.pathname)) {
    event.respondWith(networkFirstShell(request));
    return;
  }

  if (isStaticAssetPath(url.pathname)) {
    event.respondWith(cacheFirstAsset(request));
    return;
  }

  if (request.mode === "navigate") {
    event.respondWith(networkOnlyWithOfflineShell(request));
  }
});
