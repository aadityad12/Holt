import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { registerServiceWorker } from "../src/sw-register.js";

const WEB_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SW_SOURCE = readFileSync(resolve(WEB_DIR, "public/sw.js"), "utf8");
const ORIGIN = "https://holt.example.ts.net";

interface FakeResponse {
  status: number;
  ok: boolean;
  type: string;
  redirected: boolean;
  headers: { get: (name: string) => string | null };
  body: string;
  clone: () => FakeResponse;
}

interface MakeResponseOptions {
  status?: number;
  type?: string;
  redirected?: boolean;
  headers?: Record<string, string>;
}

function makeResponse(body: string, opts: MakeResponseOptions = {}): FakeResponse {
  const status = opts.status ?? 200;
  const type = opts.type ?? "basic";
  const redirected = opts.redirected ?? false;
  const rawHeaders = opts.headers ?? {};
  const normalized = new Map<string, string>();
  for (const [key, value] of Object.entries(rawHeaders)) {
    normalized.set(key.toLowerCase(), value);
  }
  return {
    status,
    ok: status >= 200 && status < 300,
    type,
    redirected,
    headers: {
      get: (name: string) => normalized.get(name.toLowerCase()) ?? null,
    },
    body,
    clone: () => makeResponse(body, { status, type, redirected, headers: rawHeaders }),
  };
}

function fullUrl(input: string | { url: string }): string {
  const raw = typeof input === "string" ? input : input.url;
  return new URL(raw, ORIGIN).href;
}

function createSwHarness(options?: {
  initialCaches?: Record<string, Record<string, FakeResponse>>;
  precacheAssets?: string[];
  fetchHandler?: (url: URL) => Promise<FakeResponse>;
  failPutOn?: string;
}) {
  const listeners = new Map<string, ((event: unknown) => void)[]>();
  const store = new Map<string, Map<string, FakeResponse>>();
  for (const [name, entries] of Object.entries(options?.initialCaches ?? {})) {
    const map = new Map<string, FakeResponse>();
    for (const [k, v] of Object.entries(entries)) {
      map.set(fullUrl(k), v);
    }
    store.set(name, map);
  }

  let source = SW_SOURCE;
  if (options?.precacheAssets !== undefined) {
    source = source.replace(
      /const PRECACHE_ASSETS = \[[\s\S]*?\];/,
      () => `const PRECACHE_ASSETS = ${JSON.stringify(options.precacheAssets)};`,
    );
  }

  const putSpy = vi.fn();
  const skipWaiting = vi.fn();
  const claim = vi.fn(async () => undefined);
  const fetchSpy = vi.fn(async (input: string | { url: string }) => {
    const url = new URL(typeof input === "string" ? input : input.url, ORIGIN);
    if (options?.fetchHandler !== undefined) {
      return options.fetchHandler(url);
    }
    if (url.pathname === "/api/unauthorized" || url.pathname === "/assets/unauthorized.js") {
      return makeResponse('{"error":"unauthorized"}', { status: 401 });
    }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      return makeResponse(`<html>${url.pathname}${url.search}</html>`, {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "private, no-cache",
        },
      });
    }
    return makeResponse(`body:${url.pathname}${url.search}`, { status: 200 });
  });

  const cachesMock = {
    has: async (name: string) => store.has(name),
    open: async (name: string) => {
      let map = store.get(name);
      if (map === undefined) {
        map = new Map();
        store.set(name, map);
      }
      return {
        put: async (req: string | { url: string }, res: FakeResponse) => {
          const key = fullUrl(req);
          if (options?.failPutOn !== undefined && new URL(key).pathname === options.failPutOn) {
            throw new Error(`quota exceeded for ${key}`);
          }
          putSpy(name, key, res.status);
          map.set(key, res);
        },
        match: async (req: string | { url: string }) => {
          const key = fullUrl(req);
          return map.get(key);
        },
      };
    },
    keys: async () => [...store.keys()],
    delete: async (name: string) => store.delete(name),
  };

  const selfObj = {
    location: { origin: ORIGIN },
    clients: { claim },
    skipWaiting,
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
  };

  const ctx = createContext({
    self: selfObj,
    caches: cachesMock,
    fetch: fetchSpy,
    URL,
    Promise,
    Set,
    Error,
  });
  runInContext(source, ctx);

  async function dispatchFetch(
    url: string,
    opts: { method?: string; mode?: string } = {},
  ): Promise<{ intercepted: boolean; response?: FakeResponse }> {
    let responsePromise: Promise<FakeResponse> | undefined;
    const event = {
      request: {
        url: new URL(url, ORIGIN).href,
        method: opts.method ?? "GET",
        mode: opts.mode ?? "cors",
      },
      respondWith: (p: Promise<FakeResponse>) => {
        responsePromise = p;
      },
    };
    for (const fn of listeners.get("fetch") ?? []) {
      fn(event);
    }
    if (responsePromise === undefined) {
      return { intercepted: false };
    }
    return { intercepted: true, response: await responsePromise };
  }

  async function dispatchLifecycle(type: "install" | "activate"): Promise<void> {
    const waits: Promise<unknown>[] = [];
    const event = {
      waitUntil: (p: Promise<unknown>) => {
        waits.push(p);
      },
    };
    for (const fn of listeners.get(type) ?? []) {
      fn(event);
    }
    await Promise.all(waits);
  }

  function dispatchMessage(data: unknown): void {
    for (const fn of listeners.get("message") ?? []) {
      fn({ data });
    }
  }

  return {
    store,
    putSpy,
    skipWaiting,
    claim,
    fetchSpy,
    dispatchFetch,
    dispatchLifecycle,
    dispatchMessage,
  };
}

describe("Service worker (sw.js)", () => {
  it("never caches excluded, repeated-slash, cross-origin, or non-GET requests", async () => {
    const sw = createSwHarness();
    for (const [url, opts] of [
      ["/api/status", {}],
      ["/api/audit?limit=10", {}],
      ["/API/status", {}],
      ["/%61pi/status", {}],
      ["/ws/session-1", {}],
      ["/WS/session-1", {}],
      ["/%77s/session-1", {}],
      ["/audit", { mode: "navigate" }],
      ["/audit?action=pair", { mode: "navigate" }],
      ["//audit", { mode: "navigate" }],
      ["//audit/extra", { mode: "navigate" }],
      ["/pair", { mode: "navigate" }],
      ["/pair/extra", { mode: "navigate" }],
      ["/pair.js", {}],
      ["/pair.js/", {}],
      ["/healthz", {}],
      ["/healthz/", {}],
      ["/healthz/check", {}],
      ["/metrics", {}],
      ["/metrics/", {}],
      ["/METRICS", {}],
      ["/%6detrics", {}],
      ["/sw.js", {}],
      ["/sw.js/", {}],
      ["https://evil.example/assets/app.js", {}],
      ["/manifest.webmanifest", { method: "POST" }],
    ] as const) {
      const result = await sw.dispatchFetch(url, opts);
      expect(result.intercepted, url).toBe(false);
    }
    expect(sw.putSpy).not.toHaveBeenCalled();
  });

  it("caches only exact allowlisted PRECACHE_ASSETS and ignores arbitrary /assets/* or /icons/*", async () => {
    const sw = createSwHarness({
      precacheAssets: [
        "/",
        "/index.html",
        "/manifest.webmanifest",
        "/icons/icon-192.png",
        "/assets/index-123.js",
        "/assets/unauthorized.js",
      ],
    });

    const arbitraryAsset = await sw.dispatchFetch("/assets/arbitrary.js");
    expect(arbitraryAsset.intercepted).toBe(false);
    const arbitraryIcon = await sw.dispatchFetch("/icons/arbitrary.png");
    expect(arbitraryIcon.intercepted).toBe(false);
    expect(sw.putSpy).not.toHaveBeenCalled();

    const okAsset = await sw.dispatchFetch("/assets/index-123.js");
    expect(okAsset.intercepted).toBe(true);
    expect(okAsset.response?.body).toBe("body:/assets/index-123.js");
    expect(sw.putSpy).toHaveBeenCalledWith(
      "holt-shell-dev-v1",
      `${ORIGIN}/assets/index-123.js`,
      200,
    );

    // Second fetch comes from cache without hitting network fetch again.
    const callsBefore = sw.fetchSpy.mock.calls.length;
    const cachedAsset = await sw.dispatchFetch("/assets/index-123.js");
    expect(cachedAsset.response?.body).toBe("body:/assets/index-123.js");
    expect(sw.fetchSpy.mock.calls.length).toBe(callsBefore);

    // 401 for an allowlisted asset is returned as 401 and never stored in cache.
    const unauth = await sw.dispatchFetch("/assets/unauthorized.js");
    expect(unauth.response?.status).toBe(401);
    expect(sw.store.get("holt-shell-dev-v1")?.has(`${ORIGIN}/assets/unauthorized.js`)).toBe(false);
  });

  it("refuses to cache redirected, no-store, or non-HTML shell responses", async () => {
    const sw = createSwHarness({
      precacheAssets: [
        "/",
        "/index.html",
        "/manifest.webmanifest",
        "/assets/redirected.js",
        "/assets/nostore.js",
      ],
      fetchHandler: async (url) => {
        if (url.pathname === "/assets/redirected.js") {
          return makeResponse("redirected", { status: 200, redirected: true });
        }
        if (url.pathname === "/assets/nostore.js") {
          return makeResponse("secret", {
            status: 200,
            headers: { "cache-control": "private, no-store" },
          });
        }
        if (url.pathname === "/") {
          return makeResponse('{"error":"not_html"}', {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.pathname === "/index.html") {
          return makeResponse("<html>ok</html>", {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
          });
        }
        return makeResponse("ok", { status: 200 });
      },
    });

    await sw.dispatchFetch("/assets/redirected.js");
    await sw.dispatchFetch("/assets/nostore.js");
    await sw.dispatchFetch("/", { mode: "navigate" });
    await sw.dispatchFetch("/index.html", { mode: "navigate" });
    expect(sw.putSpy).not.toHaveBeenCalled();
  });

  it("rejects caching requests with query strings and keys cache strictly by canonical pathname", async () => {
    const sw = createSwHarness({
      initialCaches: {
        "holt-shell-dev-v1": {
          "/index.html": makeResponse("<html>cached-shell</html>", {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          }),
        },
      },
    });

    const queryAsset = await sw.dispatchFetch("/manifest.webmanifest?v=1");
    expect(queryAsset.intercepted).toBe(false);

    const queryShell = await sw.dispatchFetch("/?token=secret", { mode: "navigate" });
    expect(queryShell.intercepted).toBe(true);
    expect(queryShell.response?.body).toBe("<html>/?token=secret</html>");
    expect(sw.putSpy).not.toHaveBeenCalled();
    expect(sw.store.get("holt-shell-dev-v1")?.has(`${ORIGIN}/?token=secret`)).toBe(false);

    // Offline query navigation falls back to cached /index.html without storing query URL.
    sw.fetchSpy.mockRejectedValueOnce(new Error("offline"));
    const offlineQueryNav = await sw.dispatchFetch("/?offline=1", { mode: "navigate" });
    expect(offlineQueryNav.response?.body).toBe("<html>cached-shell</html>");
    expect(sw.putSpy).not.toHaveBeenCalled();

    // Runtime navigation responses never overwrite the precached offline HTML shell.
    const cleanRoot = await sw.dispatchFetch("/", { mode: "navigate" });
    expect(cleanRoot.response?.body).toBe("<html>/</html>");
    expect(sw.putSpy).not.toHaveBeenCalled();
    expect(sw.store.get("holt-shell-dev-v1")?.get(`${ORIGIN}/index.html`)?.body).toBe(
      "<html>cached-shell</html>",
    );

    // Offline fallback on / still serves the paired precached shell.
    sw.fetchSpy.mockRejectedValueOnce(new Error("offline"));
    const offlineRoot = await sw.dispatchFetch("/", { mode: "navigate" });
    expect(offlineRoot.response?.body).toBe("<html>cached-shell</html>");
  });

  it("rejects text/html-extra and cleans up cache on mid-install failure", async () => {
    const badMimeSw = createSwHarness({
      precacheAssets: ["/"],
      fetchHandler: async () =>
        makeResponse("<html>bad-mime</html>", {
          status: 200,
          headers: { "content-type": "text/html-extra; charset=utf-8" },
        }),
    });
    await expect(badMimeSw.dispatchLifecycle("install")).rejects.toThrow();
    expect(badMimeSw.store.has("holt-shell-dev-v1")).toBe(false);

    const sw = createSwHarness({
      initialCaches: {
        "holt-shell-prev": { "/": makeResponse("<html>working</html>") },
      },
      fetchHandler: async (url) => {
        if (url.pathname === "/manifest.webmanifest") {
          return makeResponse('{"error":"unauthorized"}', { status: 401 });
        }
        return makeResponse("<html>ok</html>", {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    });
    await expect(sw.dispatchLifecycle("install")).rejects.toThrow();
    expect(sw.store.has("holt-shell-dev-v1")).toBe(false);
    expect(sw.store.has("holt-shell-prev")).toBe(true);

    // A cache.put() error during a fresh install deletes the partial new cache.
    const freshPutFail = createSwHarness({
      precacheAssets: ["/", "/manifest.webmanifest"],
      failPutOn: "/manifest.webmanifest",
    });
    await expect(freshPutFail.dispatchLifecycle("install")).rejects.toThrow("quota exceeded");
    expect(freshPutFail.store.has("holt-shell-dev-v1")).toBe(false);

    // A cache.put() error when CACHE_NAME already existed preserves that active cache.
    const existingPutFail = createSwHarness({
      initialCaches: {
        "holt-shell-dev-v1": { "/": makeResponse("<html>active-shell</html>") },
      },
      precacheAssets: ["/", "/manifest.webmanifest"],
      failPutOn: "/manifest.webmanifest",
    });
    await expect(existingPutFail.dispatchLifecycle("install")).rejects.toThrow("quota exceeded");
    expect(existingPutFail.store.has("holt-shell-dev-v1")).toBe(true);
  });

  it("fails install if any precache fetch returns 401, redirected, or no-store, preserving old cache", async () => {
    for (const [label, handler] of [
      [
        "401",
        async (url: URL) =>
          url.pathname === "/manifest.webmanifest"
            ? makeResponse('{"error":"unauthorized"}', { status: 401 })
            : makeResponse("<html>ok</html>", {
                headers: { "content-type": "text/html; charset=utf-8" },
              }),
      ],
      [
        "redirected",
        async (url: URL) =>
          url.pathname === "/"
            ? makeResponse("redirect", { status: 200, redirected: true })
            : makeResponse("ok", { headers: { "content-type": "text/html; charset=utf-8" } }),
      ],
      [
        "no-store",
        async (url: URL) =>
          url.pathname === "/index.html"
            ? makeResponse("<html>ok</html>", {
                headers: {
                  "content-type": "text/html; charset=utf-8",
                  "cache-control": "no-store",
                },
              })
            : makeResponse("<html>ok</html>", {
                headers: { "content-type": "text/html; charset=utf-8" },
              }),
      ],
    ] as const) {
      const sw = createSwHarness({
        initialCaches: {
          "holt-shell-prev": { "/": makeResponse("<html>working</html>") },
        },
        fetchHandler: handler,
      });
      await expect(sw.dispatchLifecycle("install"), label).rejects.toThrow();
      expect(sw.store.has("holt-shell-prev")).toBe(true);
    }
  });

  it("deletes old cache versions on activate and skips waiting on SKIP_WAITING message", async () => {
    const sw = createSwHarness({
      initialCaches: {
        "holt-shell-old1": { "/": makeResponse("old") },
        "unrelated-cache": { "/keep": makeResponse("keep") },
      },
    });
    await sw.dispatchLifecycle("install");
    expect(sw.store.get("holt-shell-dev-v1")?.has(`${ORIGIN}/manifest.webmanifest`)).toBe(true);

    await sw.dispatchLifecycle("activate");
    expect(sw.store.has("holt-shell-old1")).toBe(false);
    expect(sw.store.has("holt-shell-dev-v1")).toBe(true);
    expect(sw.store.has("unrelated-cache")).toBe(true);
    expect(sw.claim).toHaveBeenCalledOnce();

    sw.dispatchMessage({ type: "SKIP_WAITING" });
    expect(sw.skipWaiting).toHaveBeenCalledOnce();
  });

  it("does not reload on first-time install controllerchange, only on updates, and cleans up listeners", async () => {
    const reloadFirst = vi.fn();
    const firstListeners = new Map<string, Set<() => void>>();
    const firstContainer = {
      controller: null as ServiceWorker | null,
      register: async () => ({
        waiting: null,
        installing: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }),
      addEventListener: (type: string, fn: () => void) => {
        const set = firstListeners.get(type) ?? new Set();
        set.add(fn);
        firstListeners.set(type, set);
      },
      removeEventListener: (type: string, fn: () => void) => {
        firstListeners.get(type)?.delete(fn);
      },
    };

    const disposeFirst = await registerServiceWorker(() => undefined, {
      reload: reloadFirst,
      container: firstContainer,
    });
    // First controllerchange (initial clients.claim()) must not reload.
    for (const fn of firstListeners.get("controllerchange") ?? []) {
      fn();
    }
    expect(reloadFirst).not.toHaveBeenCalled();

    // Subsequent controllerchange (later SW activation, e.g. from another tab) must reload.
    for (const fn of firstListeners.get("controllerchange") ?? []) {
      fn();
    }
    expect(reloadFirst).toHaveBeenCalledOnce();
    disposeFirst();
    expect(firstListeners.get("controllerchange")?.size ?? 0).toBe(0);

    // Update flow when a controller already existed:
    const postMessage = vi.fn();
    const reloadUpdate = vi.fn();
    const onUpdate = vi.fn<(apply: () => void) => void>();
    const updateListeners = new Map<string, Set<() => void>>();
    const regListeners = new Map<string, Set<() => void>>();
    const waitingWorker = { postMessage } as unknown as ServiceWorker;

    const disposeUpdate = await registerServiceWorker(onUpdate, {
      reload: reloadUpdate,
      container: {
        controller: {} as ServiceWorker,
        register: async () => ({
          waiting: waitingWorker,
          installing: null,
          addEventListener: (type, fn) => {
            const set = regListeners.get(type) ?? new Set();
            set.add(fn);
            regListeners.set(type, set);
          },
          removeEventListener: (type, fn) => {
            regListeners.get(type)?.delete(fn);
          },
        }),
        addEventListener: (type, fn) => {
          const set = updateListeners.get(type) ?? new Set();
          set.add(fn);
          updateListeners.set(type, set);
        },
        removeEventListener: (type, fn) => {
          updateListeners.get(type)?.delete(fn);
        },
      },
    });

    expect(onUpdate).toHaveBeenCalledOnce();
    const applyUpdate = onUpdate.mock.calls[0]?.[0];
    applyUpdate?.();
    expect(postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" });

    for (const fn of updateListeners.get("controllerchange") ?? []) {
      fn();
    }
    expect(reloadUpdate).toHaveBeenCalledOnce();

    disposeUpdate();
    expect(updateListeners.get("controllerchange")?.size ?? 0).toBe(0);
    expect(regListeners.get("updatefound")?.size ?? 0).toBe(0);

    // Uncontrolled tab (controller === null) with an already-waiting worker reloads when user applies update:
    const uncontrolledPost = vi.fn();
    const uncontrolledReload = vi.fn();
    const uncontrolledOnUpdate = vi.fn<(apply: () => void) => void>();
    const uncontrolledListeners = new Map<string, Set<() => void>>();
    const disposeUncontrolled = await registerServiceWorker(uncontrolledOnUpdate, {
      reload: uncontrolledReload,
      container: {
        controller: null,
        register: async () => ({
          waiting: { postMessage: uncontrolledPost } as unknown as ServiceWorker,
          installing: null,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        }),
        addEventListener: (type, fn) => {
          const set = uncontrolledListeners.get(type) ?? new Set();
          set.add(fn);
          uncontrolledListeners.set(type, set);
        },
        removeEventListener: (type, fn) => {
          uncontrolledListeners.get(type)?.delete(fn);
        },
      },
    });
    expect(uncontrolledOnUpdate).toHaveBeenCalledOnce();
    uncontrolledOnUpdate.mock.calls[0]?.[0]?.();
    expect(uncontrolledPost).toHaveBeenCalledWith({ type: "SKIP_WAITING" });
    for (const fn of uncontrolledListeners.get("controllerchange") ?? []) {
      fn();
    }
    expect(uncontrolledReload).toHaveBeenCalledOnce();
    disposeUncontrolled();
  });
});
