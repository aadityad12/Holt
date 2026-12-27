import { createServer, type IncomingHttpHeaders, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { runsResponseSchema, type RunsResponse } from "@holt/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Secret, type FetchLike } from "../src/credentials.js";
import { setExactSecrets } from "../src/redact.js";
import {
  ACTIVE_POLL_MS,
  IDLE_POLL_MS,
  MAX_RUNS_RESPONSE_BYTES,
  NO_CREDENTIAL_ERROR,
  RunsPoller,
  type RunsPollerOptions,
} from "../src/scout/runs.js";
import { makeConfig, makeTempDir } from "./helpers.js";

const TOKEN = "dispatch-credential-value";
const running: RunsPoller[] = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map((poller) => poller.stop()));
  setExactSecrets([]);
});

function upstreamRun(id: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    status: "completed",
    conclusion: "success",
    html_url: `https://github.com/o/r/actions/runs/${id}`,
    created_at: `2026-12-01T00:00:${String(id).padStart(2, "0")}Z`,
    display_title: `run ${id}`,
    event: "workflow_dispatch",
    actor: { login: "not-copied" },
    ...extra,
  };
}

function json(runs: unknown[], headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ total_count: runs.length, workflow_runs: runs }), {
    status: 200,
    headers,
  });
}

type Workflow = "act" | "nightly" | "track";

function workflowOf(url: string): Workflow {
  return /workflows\/(\w+)\.yml/.exec(url)![1] as Workflow;
}

/** A fetch that answers per workflow and records the requests. */
function fakeGitHub(answer: (workflow: Workflow, init: RequestInit) => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return answer(workflowOf(url), init);
  };
  const headersOf = (index: number) => calls[index]!.init.headers as Record<string, string>;
  return { calls, fetchFn, headersOf };
}

function makePoller(options: Partial<RunsPollerOptions> = {}) {
  const timers: { delayMs: number; fire: () => void; cancelled: boolean }[] = [];
  const poller = new RunsPoller({
    config: makeConfig(makeTempDir()).scout,
    credential: new Secret(TOKEN),
    now: () => Date.parse("2026-12-01T00:00:00Z"),
    schedule: (callback, delayMs) => {
      const timer = { delayMs, fire: callback, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    ...options,
  });
  running.push(poller);
  return { poller, timers, pending: () => timers.filter((timer) => !timer.cancelled) };
}

describe("RunsPoller requests", () => {
  it("asks for the three workflows with the dispatch credential", async () => {
    const hub = fakeGitHub(() => json([]));
    const { poller } = makePoller({ fetchFn: hub.fetchFn });
    await poller.pollNow();

    expect(hub.calls.map((call) => call.url)).toEqual([
      "https://api.github.com/repos/someone/oss-scout-data/actions/workflows/act.yml/runs?per_page=50",
      "https://api.github.com/repos/someone/oss-scout/actions/workflows/nightly.yml/runs?per_page=50",
      "https://api.github.com/repos/someone/oss-scout-data/actions/workflows/track.yml/runs?per_page=50",
    ]);
    for (const [index, call] of hub.calls.entries()) {
      expect(call.init).toMatchObject({ method: "GET", redirect: "error" });
      expect(call.init.signal).toBeInstanceOf(AbortSignal);
      expect(hub.headersOf(index)).toEqual({
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${TOKEN}`,
        "User-Agent": "holt",
        "X-GitHub-Api-Version": "2022-11-28",
      });
    }
  });

  it("maps runs, keeps 50 per workflow and lists them all newest first", async () => {
    const many = Array.from({ length: 55 }, (_, index) =>
      upstreamRun(index + 1, {
        created_at: `2026-12-01T00:00:${String(Math.min(index + 1, 59)).padStart(2, "0")}Z`,
      }),
    );
    const hub = fakeGitHub((workflow) =>
      workflow === "act"
        ? json(many)
        : workflow === "nightly"
          ? json([upstreamRun(100, { created_at: "2026-12-01T00:02:00Z" })])
          : // The same time as the newest act run: the higher id comes first.
            json([upstreamRun(110, { created_at: "2026-12-01T00:00:55Z", conclusion: null })]),
    );
    const { poller } = makePoller({ fetchFn: hub.fetchFn });
    const snapshot = await poller.pollNow();

    expect(runsResponseSchema.parse(snapshot)).toEqual(snapshot);
    expect(snapshot.workflows.act).toHaveLength(50);
    expect(snapshot.runs[0]!.id).toBe(100);
    expect(snapshot.runs[1]!.id).toBe(110);
    expect(snapshot.runs[2]!.id).toBe(50);
    expect(snapshot.runs[0]).toEqual({
      id: 100,
      workflow: "nightly",
      status: "completed",
      conclusion: "success",
      html_url: "https://github.com/o/r/actions/runs/100",
      created_at: "2026-12-01T00:02:00Z",
      display_title: "run 100",
      event: "workflow_dispatch",
    });
    expect(snapshot).toMatchObject({
      polled_at: "2026-12-01T00:00:00.000Z",
      last_error: null,
      poll_interval_seconds: 60,
    });
  });

  it("sends If-None-Match on the second poll and reuses the runs on a 304", async () => {
    // A real HTTP server, so the real fetch handles the 304.
    const seen: IncomingHttpHeaders[] = [];
    const server = createServer((request, response) => {
      seen.push(request.headers);
      const workflow = workflowOf(request.url!);
      if (request.headers["if-none-match"] === `W/"${workflow}"`) {
        response.writeHead(304).end();
        return;
      }
      response
        .writeHead(200, { "content-type": "application/json", etag: `W/"${workflow}"` })
        .end(JSON.stringify({ workflow_runs: [upstreamRun(workflow.length)] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { poller } = makePoller({
        githubApiBase: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      });
      const first = await poller.pollNow();
      expect(seen.every((headers) => headers["if-none-match"] === undefined)).toBe(true);
      const second = await poller.pollNow();

      expect(
        seen
          .slice(3)
          .map((headers) => headers["if-none-match"])
          .sort(),
      ).toEqual(['W/"act"', 'W/"nightly"', 'W/"track"']);
      expect(second.runs).toEqual(first.runs);
      expect(second.runs).toHaveLength(3);
      expect(second.last_error).toBeNull();
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("forgets the ETag when a new answer has none", async () => {
    let etag: string | undefined = '"one"';
    const hub = fakeGitHub(() => json([], etag === undefined ? {} : { etag }));
    const { poller } = makePoller({ fetchFn: hub.fetchFn });
    await poller.pollNow();
    etag = undefined;
    await poller.pollNow();
    await poller.pollNow();
    expect(hub.headersOf(3)["If-None-Match"]).toBe('"one"');
    expect(hub.headersOf(6)).not.toHaveProperty("If-None-Match");
  });
});

describe("polling cadence", () => {
  it.each(["queued", "in_progress", "waiting", "requested", "pending"])(
    "polls every 15 seconds while a run is %s, then every 60",
    async (status) => {
      let current: string | null = status;
      const hub = fakeGitHub((workflow) =>
        json(workflow === "track" ? [upstreamRun(1, { status: current })] : []),
      );
      const { poller, pending } = makePoller({ fetchFn: hub.fetchFn });
      poller.start();
      poller.start();
      expect((await poller.pollNow()).poll_interval_seconds).toBe(15);
      expect(pending().map((timer) => timer.delayMs)).toEqual([ACTIVE_POLL_MS]);

      current = null;
      pending()[0]!.fire();
      expect((await poller.pollNow()).poll_interval_seconds).toBe(60);
      expect(pending().map((timer) => timer.delayMs)).toEqual([IDLE_POLL_MS]);
      expect(hub.calls).toHaveLength(6);
      expect([ACTIVE_POLL_MS, IDLE_POLL_MS]).toEqual([15_000, 60_000]);
    },
  );

  it("joins a poll already running", async () => {
    const hub = fakeGitHub(() => json([]));
    const { poller } = makePoller({ fetchFn: hub.fetchFn });
    const first = poller.pollNow();
    expect(poller.pollNow()).toBe(first);
    await first;
    expect(hub.calls).toHaveLength(3);
  });

  it("uses the global fetch and a real timer by default", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => json([]));
    try {
      const poller = new RunsPoller({
        config: makeConfig(makeTempDir()).scout,
        credential: new Secret(TOKEN),
      });
      running.push(poller);
      poller.start();
      expect((await poller.pollNow()).polled_at).not.toBeNull();
      expect(spy).toHaveBeenCalledTimes(3);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("expectRuns", () => {
  it("polls at the active rate while a run is expected, though none is listed", async () => {
    const { fetchFn } = fakeGitHub(() => json([]));
    const { poller } = makePoller({ fetchFn });
    let expected = true;
    poller.expectRuns(() => expected);
    expect((await poller.pollNow()).poll_interval_seconds).toBe(ACTIVE_POLL_MS / 1000);
    expected = false;
    expect((await poller.pollNow()).poll_interval_seconds).toBe(IDLE_POLL_MS / 1000);
  });
});

describe("failures", () => {
  it("keeps the cached runs and never reads or shows an error body", async () => {
    let fail = false;
    let bodyRead = false;
    const hub = fakeGitHub((workflow) => {
      if (fail && workflow === "act") {
        const response = new Response(`bad credentials ${TOKEN}`, { status: 403 });
        vi.spyOn(response, "text").mockImplementation(async () => {
          bodyRead = true;
          return "";
        });
        return response;
      }
      return json([upstreamRun(1)], { etag: '"e"' });
    });
    const warn = vi.fn();
    const { poller } = makePoller({ fetchFn: hub.fetchFn, logger: { warn } });
    await poller.pollNow();
    fail = true;
    await poller.pollNow();
    const snapshot = await poller.pollNow();

    expect(snapshot.workflows.act).toHaveLength(1);
    expect(snapshot.last_error).toBe("act: GitHub answered 403");
    expect(bodyRead).toBe(false);
    expect(warn.mock.calls).toEqual([
      [{ workflow: "act", reason: "GitHub answered 403" }, "runs poll failed"],
    ]);

    fail = false;
    expect((await poller.pollNow()).last_error).toBeNull();
  });

  it("handles an answer with no body", async () => {
    const hub = fakeGitHub(() => new Response(null, { status: 502 }));
    const { poller } = makePoller({ fetchFn: hub.fetchFn });
    expect((await poller.pollNow()).last_error).toBe(
      "act: GitHub answered 502; nightly: GitHub answered 502; track: GitHub answered 502",
    );
  });

  it.each([
    ["not JSON", () => new Response("<html>", { status: 200 })],
    ["the wrong shape", () => new Response('{"workflow_runs":[{"id":"x"}]}', { status: 200 })],
  ])("keeps the cached runs when the body is %s", async (_label, bad) => {
    let broken = false;
    const hub = fakeGitHub(() => (broken ? bad() : json([upstreamRun(1)], { etag: '"good"' })));
    const { poller } = makePoller({ fetchFn: hub.fetchFn });
    await poller.pollNow();
    broken = true;
    const snapshot = await poller.pollNow();
    expect(snapshot.runs).toHaveLength(3);
    expect(snapshot.last_error).toContain("act: GitHub answered with an unexpected body");
    await poller.pollNow();
    expect(hub.headersOf(6)["If-None-Match"]).toBe('"good"');
  });

  it("redacts a network error that quotes the credential", async () => {
    const warn = vi.fn();
    const { poller } = makePoller({
      logger: { warn },
      fetchFn: () => Promise.reject(new TypeError(`invalid header Bearer ${TOKEN}`)),
    });
    const snapshot = await poller.pollNow();
    expect(snapshot.last_error).toContain("act: request failed: invalid header Bearer [redacted]");
    expect(JSON.stringify(snapshot)).not.toContain(TOKEN);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(TOKEN);
  });

  it("reports a rejection that is not an Error", async () => {
    const { poller } = makePoller({ fetchFn: () => Promise.reject("boom") });
    expect((await poller.pollNow()).last_error).toContain("act: request failed: boom");
  });

  it("times out a request that does not answer", async () => {
    const { poller } = makePoller({
      timeoutMs: 20,
      fetchFn: (_url, init) =>
        new Promise((_resolve, reject) => {
          const signal = init.signal!;
          signal.addEventListener("abort", () => reject(signal.reason as Error));
        }),
    });
    expect((await poller.pollNow()).last_error).toContain("act: request timed out");
  });

  it("aborts a running poll on stop, records nothing and polls no more", async () => {
    let calls = 0;
    const { poller, pending } = makePoller({
      fetchFn: (_url, init) => {
        calls += 1;
        return new Promise((_resolve, reject) => {
          init.signal!.addEventListener("abort", () => reject(new Error("aborted")));
        });
      },
    });
    const listener = vi.fn();
    poller.onUpdate(listener);
    poller.start();
    const result = poller.pollNow();
    await poller.stop();

    expect(await result).toMatchObject({ last_error: null, polled_at: null });
    expect(listener).not.toHaveBeenCalled();
    expect(pending()).toHaveLength(0);
    poller.start();
    await poller.pollNow();
    expect(calls).toBe(3);
  });

  it("does nothing without a credential, and says why", async () => {
    const fetchFn = vi.fn();
    const { poller, timers } = makePoller({ credential: undefined, fetchFn });
    poller.start();
    expect(await poller.pollNow()).toEqual({
      workflows: { act: [], nightly: [], track: [] },
      runs: [],
      polled_at: null,
      poll_interval_seconds: 60,
      last_error: NO_CREDENTIAL_ERROR,
    });
    expect(NO_CREDENTIAL_ERROR).toBe("github-dispatch credential is not configured");
    expect(fetchFn).not.toHaveBeenCalled();
    expect(timers).toHaveLength(0);
    await poller.stop();
  });
});

/** A real HTTP server for the real fetch. */
async function withServer(
  listener: RequestListener,
  test: (base: string) => Promise<void>,
): Promise<void> {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await test(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

const TOO_LARGE =
  "act: GitHub response exceeded size limit; nightly: GitHub response exceeded size limit; " +
  "track: GitHub response exceeded size limit";

describe("the size limit", () => {
  /** One good answer per workflow, then `big`. */
  function thenBig(big: () => Response) {
    let oversized = false;
    const hub = fakeGitHub(() => (oversized ? big() : json([upstreamRun(1)], { etag: '"good"' })));
    return { hub, grow: () => (oversized = true) };
  }

  async function expectKept(big: () => Response) {
    const { hub, grow } = thenBig(big);
    const { poller } = makePoller({ fetchFn: hub.fetchFn, maxResponseBytes: 2_000 });
    const before = await poller.pollNow();
    expect(before.last_error).toBeNull();
    grow();
    const after = await poller.pollNow();
    expect(after.last_error).toBe(TOO_LARGE);
    expect(after.workflows).toEqual(before.workflows);
    await poller.pollNow();
    expect(hub.headersOf(6)["If-None-Match"]).toBe('"good"');
  }

  it("defaults to 2 MiB", () => {
    expect(MAX_RUNS_RESPONSE_BYTES).toBe(2 * 1024 * 1024);
  });

  it("refuses by Content-Length, keeping the cached runs and ETag", async () => {
    let cancelled = 0;
    let pulled = 0;
    await expectKept(
      () =>
        new Response(
          new ReadableStream(
            {
              pull: () => {
                pulled += 1;
              },
              cancel: () => {
                cancelled += 1;
              },
            },
            { highWaterMark: 0 },
          ),
          { headers: { "content-length": "2001", etag: '"big"' } },
        ),
    );
    expect(cancelled).toBe(6);
    expect(pulled).toBe(0);
  });

  it("cancels an endless chunked answer, keeping the cached runs and ETag", async () => {
    let cancelled = 0;
    let pulled = 0;
    await expectKept(
      () =>
        new Response(
          new ReadableStream({
            pull: (controller) => {
              pulled += 1;
              controller.enqueue(new Uint8Array(500));
            },
            cancel: () => {
              cancelled += 1;
            },
          }),
          { headers: { etag: '"big"' } },
        ),
    );
    expect(cancelled).toBe(6);
    expect(pulled).toBeLessThan(6 * 10);
  });

  it("applies to a real chunked answer", async () => {
    await withServer(
      (_request, response) => {
        response.writeHead(200);
        response.write("x".repeat(1_500));
        response.end("x".repeat(1_500));
      },
      async (githubApiBase) => {
        const { poller } = makePoller({ githubApiBase, maxResponseBytes: 2_000 });
        expect((await poller.pollNow()).last_error).toBe(TOO_LARGE);
      },
    );
  });
});

describe("a body that stops arriving", () => {
  const stalled: RequestListener = (_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.write('{"workflow_runs":[');
  };

  it("is dropped quietly on stop", async () => {
    await withServer(stalled, async (githubApiBase) => {
      let answered = 0;
      const warn = vi.fn();
      const { poller } = makePoller({
        githubApiBase,
        logger: { warn },
        fetchFn: async (url, init) => {
          const response = await fetch(url, init);
          answered += 1;
          return response;
        },
      });
      const result = poller.pollNow();
      await vi.waitFor(() => expect(answered).toBe(3));
      await poller.stop();

      expect(await result).toMatchObject({ last_error: null, polled_at: null });
      expect(warn).not.toHaveBeenCalled();
    });
  });

  it("is reported as a timeout", async () => {
    await withServer(stalled, async (githubApiBase) => {
      const { poller } = makePoller({ githubApiBase, timeoutMs: 200 });
      expect((await poller.pollNow()).last_error).toBe(
        "act: request timed out; nightly: request timed out; track: request timed out",
      );
    });
  });
});

describe("what GitHub may send", () => {
  it("is never followed through a redirect", async () => {
    let followed = 0;
    await withServer(
      (request, response) => {
        if (request.url === "/elsewhere") {
          followed += 1;
          response.writeHead(200).end(JSON.stringify({ workflow_runs: [upstreamRun(1)] }));
          return;
        }
        response.writeHead(302, { location: "/elsewhere" }).end();
      },
      async (githubApiBase) => {
        const { poller } = makePoller({ githubApiBase });
        const snapshot = await poller.pollNow();
        expect(snapshot.runs).toEqual([]);
        expect(snapshot.last_error).toContain("act: request failed:");
        expect(followed).toBe(0);
      },
    );
  });

  it.each([
    "javascript:alert(1)",
    "http://github.com/o/r/actions/runs/1",
    "https://github.com.evil.example/o/r",
    "https://evil.example/https://github.com/",
  ])("does not include the link %s", async (html_url) => {
    let bad = false;
    const hub = fakeGitHub(() => json([upstreamRun(1, bad ? { html_url } : {})]));
    const { poller } = makePoller({ fetchFn: hub.fetchFn });
    const before = await poller.pollNow();
    bad = true;
    const after = await poller.pollNow();
    expect(after.runs).toEqual(before.runs);
    expect(after.last_error).toContain("act: GitHub answered with an unexpected body");
  });

  it("keeps the ETag on a 304 with an empty one", async () => {
    let unchanged = false;
    const hub = fakeGitHub(() =>
      unchanged
        ? new Response(null, { status: 304, headers: { etag: "" } })
        : json([upstreamRun(1)], { etag: '"one"' }),
    );
    const { poller } = makePoller({ fetchFn: hub.fetchFn });
    await poller.pollNow();
    unchanged = true;
    await poller.pollNow();
    await poller.pollNow();
    expect(hub.headersOf(6)["If-None-Match"]).toBe('"one"');
  });

  it("updates the ETag from a 304 that carries one", async () => {
    let etag: string | undefined;
    const hub = fakeGitHub(() =>
      etag === undefined
        ? json([upstreamRun(1)], { etag: '"one"' })
        : new Response(null, { status: 304, headers: etag === "" ? {} : { etag } }),
    );
    const { poller } = makePoller({ fetchFn: hub.fetchFn });
    await poller.pollNow();
    etag = '"two"';
    await poller.pollNow();
    etag = "";
    await poller.pollNow();
    await poller.pollNow();
    expect(hub.headersOf(3)["If-None-Match"]).toBe('"one"');
    expect(hub.headersOf(6)["If-None-Match"]).toBe('"two"');
    expect(hub.headersOf(9)["If-None-Match"]).toBe('"two"');
  });
});

describe("onUpdate", () => {
  it("calls each listener after a poll until it unsubscribes, whatever another throws", async () => {
    const hub = fakeGitHub(() => json([upstreamRun(1)]));
    const warn = vi.fn();
    const { poller } = makePoller({ fetchFn: hub.fetchFn, logger: { warn } });
    const seen: RunsResponse[] = [];
    poller.onUpdate(() => {
      throw new Error("listener broke");
    });
    const unsubscribe = poller.onUpdate((snapshot) => seen.push(snapshot));
    await poller.pollNow();
    unsubscribe();
    await poller.pollNow();

    expect(seen).toHaveLength(1);
    expect(seen[0]!.runs).toHaveLength(3);
    expect(warn).toHaveBeenCalledWith({ err: expect.any(Error) }, "a runs listener failed");
  });
});
