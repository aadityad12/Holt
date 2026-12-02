import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { registerServiceWorker } from "../src/sw-register.js";

const WEB_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SW_SOURCE = readFileSync(resolve(WEB_DIR, "public/sw.js"), "utf8");

interface FakeResponse {
  status: number;
  ok: boolean;
  type: string;
  body: string;
  clone: () => FakeResponse;
}

function makeResponse(body: string, status = 200, type = "basic"): FakeResponse {
  const res: FakeResponse = {
    status,
    ok: status >= 200 && status < 300,
    type,
    body,
    clone: () => makeResponse(body, status, type),
  };
  return res;
}

function createSwHarness(initialCaches: Record<string, Record<string, FakeResponse>> = {}) {
  const listeners = new Map<string, ((event: unknown) => void)[]>();
  const store = new Map<string, Map<string, FakeResponse>>();
  for (const [name, entries] of Object.entries(initialCaches)) {
    store.set(name, new Map(Object.entries(entries)));
  }

  const putSpy = vi.fn();
  const skipWaiting = vi.fn();
  const claim = vi.fn(async () => undefined);
  const fetchSpy = vi.fn(async (input: string | { url: string }) => {
    const raw = typeof input === "string" ? input : input.url;
    const pathname = new URL(raw, "https://holt.example.ts.net").pathname;
    if (pathname === "/api/unauthorized") {
      return makeResponse('{"error":"unauthorized"}', 401);
    }
    if (pathname === "/assets/unauthorized.js") {
      return makeResponse('{"error":"unauthorized"}', 401);
    }
    return makeResponse(`body:${pathname}`, 200);
  });

  const cachesMock = {
    open: async (name: string) => {
      let map = store.get(name);
      if (map === undefined) {
        map = new Map();
        store.set(name, map);
      }
      return {
        put: async (req: string | { url: string }, res: FakeResponse) => {
          const raw = typeof req === "string" ? req : req.url;
          const pathname = new URL(raw, "https://holt.example.ts.net").pathname;
          putSpy(name, pathname, res.status);
          map.set(pathname, res);
        },
        match: async (req: string | { url: string }) => {
          const raw = typeof req === "string" ? req : req.url;
          const pathname = new URL(raw, "https://holt.example.ts.net").pathname;
          return map.get(pathname);
        },
      };
    },
    keys: async () => [...store.keys()],
    delete: async (name: string) => store.delete(name),
  };

  const selfObj = {
    location: { origin: "https://holt.example.ts.net" },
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
  });
  runInContext(SW_SOURCE, ctx);

  async function dispatchFetch(
    url: string,
    opts: { method?: string; mode?: string } = {},
  ): Promise<{ intercepted: boolean; response?: FakeResponse }> {
    let responsePromise: Promise<FakeResponse> | undefined;
    const event = {
      request: {
        url: new URL(url, "https://holt.example.ts.net").href,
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
  it("never caches /api/*, /ws/*, /audit, /pair, /healthz, cross-origin, or non-GET requests", async () => {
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
      ["/pair", { mode: "navigate" }],
      ["/pair.js", {}],
      ["/healthz", {}],
      ["/sw.js", {}],
      ["https://evil.example/assets/app.js", {}],
      ["/assets/app.js", { method: "POST" }],
    ] as const) {
      const result = await sw.dispatchFetch(url, opts);
      expect(result.intercepted, url).toBe(false);
    }
    expect(sw.putSpy).not.toHaveBeenCalled();
  });

  it("caches static app-shell assets on 200 and refuses to cache 401 responses", async () => {
    const sw = createSwHarness();

    const okAsset = await sw.dispatchFetch("/assets/index-123.js");
    expect(okAsset.intercepted).toBe(true);
    expect(okAsset.response?.body).toBe("body:/assets/index-123.js");
    expect(sw.putSpy).toHaveBeenCalledWith("holt-shell-dev-v1", "/assets/index-123.js", 200);

    // Second fetch comes from cache without hitting network fetch again.
    const callsBefore = sw.fetchSpy.mock.calls.length;
    const cachedAsset = await sw.dispatchFetch("/assets/index-123.js");
    expect(cachedAsset.response?.body).toBe("body:/assets/index-123.js");
    expect(sw.fetchSpy.mock.calls.length).toBe(callsBefore);

    // 401 for a static path is returned as 401 and never stored in cache.
    const unauth = await sw.dispatchFetch("/assets/unauthorized.js");
    expect(unauth.response?.status).toBe(401);
    expect(sw.store.get("holt-shell-dev-v1")?.has("/assets/unauthorized.js")).toBe(false);
  });

  it("deletes old cache versions on activate and skips waiting on SKIP_WAITING message", async () => {
    const sw = createSwHarness({
      "holt-shell-old1": { "/": makeResponse("old") },
      "unrelated-cache": { "/keep": makeResponse("keep") },
    });
    await sw.dispatchLifecycle("install");
    expect(sw.store.get("holt-shell-dev-v1")?.has("/manifest.webmanifest")).toBe(true);

    await sw.dispatchLifecycle("activate");
    expect(sw.store.has("holt-shell-old1")).toBe(false);
    expect(sw.store.has("holt-shell-dev-v1")).toBe(true);
    expect(sw.store.has("unrelated-cache")).toBe(true);
    expect(sw.claim).toHaveBeenCalledOnce();

    sw.dispatchMessage({ type: "SKIP_WAITING" });
    expect(sw.skipWaiting).toHaveBeenCalledOnce();
  });

  it("registers SW and triggers SKIP_WAITING + reload when update prompt callback runs", async () => {
    const postMessage = vi.fn();
    const reload = vi.fn();
    const onUpdate = vi.fn<(apply: () => void) => void>();
    const listeners = new Map<string, () => void>();
    const waitingWorker = { postMessage } as unknown as ServiceWorker;

    await registerServiceWorker(onUpdate, {
      reload,
      container: {
        controller: {} as ServiceWorker,
        register: async () => ({
          waiting: waitingWorker,
          installing: null,
          addEventListener: () => undefined,
        }),
        addEventListener: (type, fn) => {
          listeners.set(type, fn);
        },
      },
    });

    expect(onUpdate).toHaveBeenCalledOnce();
    const applyUpdate = onUpdate.mock.calls[0]?.[0];
    applyUpdate?.();
    expect(postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" });

    listeners.get("controllerchange")?.();
    expect(reload).toHaveBeenCalledOnce();
  });
});
