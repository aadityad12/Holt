import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createAudit, type AuditEntry, type AuditRow } from "../src/audit.js";
import { AUDIT_PAGE_CSP, MAX_AUDIT_LIMIT } from "../src/audit-routes.js";
import { holtLogo } from "../src/brand.js";
import { CONTENT_SECURITY_POLICY } from "../src/security-headers.js";
import { openDatabase, type Db } from "../src/db.js";
import { buildApp, listRoutes, type HoltApp } from "../src/http.js";
import { createLogger } from "../src/logger.js";
import { migrate } from "../src/migrate.js";
import { createLogCapture, makeTempDir } from "./helpers.js";

/** Lets every request through, standing in for sign-in (#6) to reach the routes. */
const allowAll = async (): Promise<void> => undefined;

interface Setup {
  app: HoltApp;
  db: Db;
  gate: ReturnType<typeof vi.fn<typeof allowAll>>;
  audit: (entry: AuditEntry) => void;
}

/** Runs `test` with a fresh app and database, and closes both afterwards. */
async function withSetup(signedIn: boolean, test: (s: Setup) => Promise<void>): Promise<void> {
  const s = setup(signedIn);
  try {
    await test(s);
  } finally {
    await s.app.close();
    s.db.close();
  }
}

function setup(signedIn: boolean): Setup {
  const db = openDatabase(makeTempDir());
  migrate(db);
  const logger = createLogger("info", createLogCapture().stream);
  const gate = vi.fn(allowAll);
  const app = buildApp(signedIn ? { db, logger, signInGate: gate } : { db, logger });
  const write = createAudit({ db, logger, now: () => new Date("2026-11-29T08:15:30.123Z") });
  return {
    app,
    db,
    gate,
    audit: (entry) => {
      expect(write(entry).ok).toBe(true);
    },
  };
}

interface ApiBody {
  entries: (Omit<AuditRow, "detail"> & { detail: unknown })[];
  next_before: number | null;
}

async function getJson(app: HoltApp, url: string): Promise<ApiBody> {
  const response = await app.inject({ method: "GET", url });
  expect(response.statusCode, url).toBe(200);
  return response.json<ApiBody>();
}

function many(s: Setup, count: number): void {
  for (let index = 0; index < count; index += 1) {
    s.audit({ actor: "system", action: "test.row", result: "ok", target: String(index + 1) });
  }
}

describe("without sign-in", () => {
  it.each([
    ["GET", "/api/audit"],
    ["GET", "/api/audit?limit=1"],
    ["HEAD", "/api/audit"],
    ["POST", "/api/audit"],
    ["DELETE", "/api/audit"],
    ["GET", "/API/audit"],
    ["GET", "/audit"],
    ["GET", "/audit?action=server"],
    ["HEAD", "/audit"],
    ["GET", "/%61udit"],
  ] as const)("refuses %s %s", async (method, url) => {
    await withSetup(false, async (s) => {
      s.audit({ actor: "system", action: "server.start", result: "ok", target: "visible-target" });
      const response = await s.app.inject({ method, url });
      expect(response.statusCode).toBe(401);
      expect(response.body).not.toContain("visible-target");
      expect(response.body).not.toContain("server.start");
    });
  });
});

describe("the route table", () => {
  it("runs the sign-in gate exactly once per protected request", async () => {
    await withSetup(true, async ({ app, gate }) => {
      for (const url of ["/api/status", "/api/audit", "/audit"]) {
        gate.mockClear();
        expect((await app.inject({ url })).statusCode).toBe(200);
        expect(gate, url).toHaveBeenCalledOnce();
      }
    });
  });

  it("has no route under /api/audit, or at /audit, that is not GET (or the HEAD Fastify adds)", async () => {
    await withSetup(true, async (s) => {
      await s.app.ready();
      const routes = listRoutes(s.app);
      const audit = routes.filter(
        (route) => route.url.toLowerCase().startsWith("/api/audit") || route.url === "/audit",
      );
      expect(audit.map((route) => `${route.method} ${route.url}`).sort()).toEqual([
        "GET /api/audit",
        "GET /audit",
        "HEAD /api/audit",
        "HEAD /audit",
      ]);
      // The listing is complete: it holds the other routes too.
      expect(routes).toContainEqual({ method: "GET", url: "/healthz" });
      expect(routes).toContainEqual({ method: "GET", url: "/api/status" });
    });
  });

  it.each(["POST", "PUT", "PATCH", "DELETE"] as const)(
    "answers 404 to %s /api/audit even when signed in, and changes nothing",
    async (method) => {
      await withSetup(true, async (s) => {
        many(s, 2);
        const response = await s.app.inject({ method, url: "/api/audit", payload: {} });
        expect(response.statusCode).toBe(404);
        expect((await getJson(s.app, "/api/audit")).entries).toHaveLength(2);
      });
    },
  );
});

describe("GET /api/audit", () => {
  it("returns rows newest first, 100 by default, with detail as JSON", async () => {
    await withSetup(true, async (s) => {
      many(s, 120);
      s.audit({ actor: "system", action: "server.start", result: "ok", detail: { version: "9" } });
      const response = await s.app.inject({ method: "GET", url: "/api/audit" });
      expect(response.headers["cache-control"]).toBe("no-store");
      const body = response.json<ApiBody>();
      expect(body.entries).toHaveLength(100);
      expect(body.entries[0]).toMatchObject({
        id: 121,
        action: "server.start",
        detail: { version: "9" },
        ts: "2026-11-29T08:15:30.123Z",
      });
      expect(body.entries.map((entry) => entry.id)).toEqual(
        Array.from({ length: 100 }, (_, index) => 121 - index),
      );
      expect(body.next_before).toBe(22);
    });
  });

  it("caps limit at 500", async () => {
    await withSetup(true, async (s) => {
      many(s, MAX_AUDIT_LIMIT + 20);
      for (const limit of ["501", "1000", "999999999"]) {
        const body = await getJson(s.app, `/api/audit?limit=${limit}`);
        expect(body.entries).toHaveLength(500);
        expect(body.next_before).toBe(21);
      }
      expect((await getJson(s.app, "/api/audit?limit=500")).entries).toHaveLength(500);
      expect((await getJson(s.app, "/api/audit?limit=3")).entries).toHaveLength(3);
    });
  });

  it.each([
    "limit=0",
    "limit=-1",
    "limit=abc",
    "limit=1.5",
    "limit=1&limit=2",
    "before=0",
    "before=x",
    "result=maybe",
    "result=OK",
    "action=%25",
    "action=Server",
    `action=${"a".repeat(65)}`,
  ])("answers 400 to %s", async (query) => {
    await withSetup(true, async (s) => {
      many(s, 1);
      const response = await s.app.inject({ method: "GET", url: `/api/audit?${query}` });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: "bad_request" });
    });
  });

  it("filters by a literal action prefix", async () => {
    await withSetup(true, async (s) => {
      for (const action of [
        "dispatch.later",
        "dispatch.now",
        "dispatchx.y",
        "login.ok",
        "a_b.c",
        "axb.c",
      ]) {
        s.audit({ actor: "system", action, result: "ok" });
      }
      const actions = async (prefix: string): Promise<string[]> =>
        (await getJson(s.app, `/api/audit?action=${prefix}`)).entries.map((entry) => entry.action);
      expect(await actions("dispatch.")).toEqual(["dispatch.now", "dispatch.later"]);
      expect(await actions("dispatch")).toEqual(["dispatchx.y", "dispatch.now", "dispatch.later"]);
      // `_` is a LIKE wildcard; here it is only itself.
      expect(await actions("a_b")).toEqual(["a_b.c"]);
      expect(await actions("")).toHaveLength(6);
      expect(await actions("nothing")).toEqual([]);
    });
  });

  it("filters by result, also together with a prefix", async () => {
    await withSetup(true, async (s) => {
      s.audit({ actor: "system", action: "dispatch.now", result: "ok" });
      s.audit({ actor: "system", action: "dispatch.now", result: "refused" });
      s.audit({ actor: "system", action: "login.ok", result: "refused" });
      s.audit({ actor: "system", action: "dispatch.later", result: "error" });
      const ids = async (query: string): Promise<number[]> =>
        (await getJson(s.app, `/api/audit?${query}`)).entries.map((entry) => entry.id);
      expect(await ids("result=refused")).toEqual([3, 2]);
      expect(await ids("result=error")).toEqual([4]);
      expect(await ids("result=ok")).toEqual([1]);
      expect(await ids("result=refused&action=dispatch")).toEqual([2]);
      expect(await ids("result=")).toEqual([4, 3, 2, 1]);
    });
  });

  it("pages with before until next_before is null", async () => {
    await withSetup(true, async (s) => {
      many(s, 7);
      s.audit({ actor: "system", action: "other.row", result: "ok" });
      const seen: number[] = [];
      let url = "/api/audit?limit=3&action=test.";
      for (let page = 0; page < 10; page += 1) {
        const body = await getJson(s.app, url);
        seen.push(...body.entries.map((entry) => entry.id));
        if (body.next_before === null) {
          break;
        }
        url = `/api/audit?limit=3&action=test.&before=${body.next_before}`;
      }
      expect(seen).toEqual([7, 6, 5, 4, 3, 2, 1]);
      expect(
        (await getJson(s.app, "/api/audit?before=3")).entries.map((entry) => entry.id),
      ).toEqual([2, 1]);
      expect((await getJson(s.app, "/api/audit?before=1")).entries).toEqual([]);
    });
  });
});

/** Every tag name in the page, so a test can tell markup from escaped text. */
function tagNames(page: string): Set<string> {
  return new Set(
    [...page.matchAll(/<\/?([a-zA-Z][a-zA-Z0-9-]*)/g)].map((match) =>
      (match[1] ?? "").toLowerCase(),
    ),
  );
}

const PAGE_TAGS = [
  "a",
  "body",
  "button",
  "code",
  "form",
  "h1",
  "head",
  "html",
  "input",
  "label",
  "meta",
  "option",
  "p",
  "select",
  "span",
  "style",
  "table",
  "tbody",
  "td",
  "th",
  "thead",
  "time",
  "title",
  "tr",
];

describe("GET /audit", () => {
  it("escapes everything: a target of <img src=x onerror=alert(1)> is text, not an element", async () => {
    await withSetup(true, async (s) => {
      const target = "<img src=x onerror=alert(1)>";
      s.audit({
        actor: '"><script>alert(2)</script>',
        action: "terminal.open",
        result: "ok",
        target,
      });
      s.audit({
        actor: "system",
        action: "server.start",
        result: "ok",
        peer: "<b>peer</b>",
        detail: { version: "</code><iframe src=x>" },
      });
      const response = await s.app.inject({ method: "GET", url: "/audit?action=&result=" });
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
      const page = response.body;
      expect(page).toContain("&lt;img src=x onerror=alert(1)&gt;");
      expect(page).toContain("&quot;&gt;&lt;script&gt;alert(2)&lt;/script&gt;");
      expect(page).toContain("&lt;b&gt;peer&lt;/b&gt;");
      expect(page).toContain("&lt;/code&gt;&lt;iframe src=x&gt;");
      expect(page).not.toMatch(/<img|<script|<iframe|<b>/i);
      // The logo is the page's own markup; no row may add a tag outside it.
      expect(page).toContain(holtLogo.text);
      const pageTags = tagNames(page.replace(holtLogo.text, ""));
      expect([...pageTags].filter((tag) => !PAGE_TAGS.includes(tag))).toEqual([]);
    });
  });

  it("escapes the echoed filter values and keeps the chosen result selected", async () => {
    await withSetup(true, async (s) => {
      s.audit({ actor: "system", action: "a_b.c", result: "error" });
      const page = (await s.app.inject({ method: "GET", url: "/audit?action=a_b&result=error" }))
        .body;
      expect(page).toContain('<input name="action" value="a_b" maxlength="64">');
      expect(page).toContain('<option value="error" selected>error</option>');
      expect(page).toContain('<option value="">any</option>');
      expect(page).toContain('<form method="get" action="/audit">');
    });
  });

  it("shows times in <time> elements, and a distinct mark for each result", async () => {
    await withSetup(true, async (s) => {
      s.audit({ actor: "system", action: "x.ok", result: "ok" });
      s.audit({ actor: "system", action: "x.refused", result: "refused" });
      s.audit({ actor: "system", action: "x.error", result: "error" });
      const page = (await s.app.inject({ method: "GET", url: "/audit" })).body;
      expect(page).toContain("Choose a time zone to see local times too.");
      expect(page).toContain(
        '<time datetime="2026-11-29T08:15:30.123Z">2026-11-29 08:15:30.123 UTC</time>',
      );
      expect(page).toContain('<td><span class="warn">⊘ refused</span></td>');
      expect(page).toContain('<td><span class="bad">✗ error</span></td>');
      expect(page).toContain("<td>✓ ok</td>");
      expect(page.match(/class="bad"/g)).toHaveLength(1);
      expect(page.match(/class="warn"/g)).toHaveLength(1);
    });
  });

  it("puts the time and action first, and names the cells a phone shows without a heading", async () => {
    await withSetup(true, async (s) => {
      s.audit({ actor: "owner", action: "x.ok", result: "ok", peer: "local", target: "<t>" });
      const page = (await s.app.inject({ method: "GET", url: "/audit" })).body;
      expect([...page.matchAll(/<th>([^<]*)<\/th>/g)].map((match) => match[1])).toEqual([
        "Time",
        "Action",
        "Result",
        "Target",
        "Actor",
        "Peer",
        "Detail",
        "#",
      ]);
      expect(page).toMatch(
        /<tr>\n<td><time [^>]*>[^<]*<\/time><\/td>\n<td>x\.ok<\/td>\n<td>✓ ok<\/td>\n<td data-label="Target">&lt;t&gt;<\/td>\n<td data-label="Actor">owner<\/td>\n<td data-label="Peer">local<\/td>\n<td><code>\{\}<\/code><\/td>\n<td>1<\/td>\n<\/tr>/,
      );
    });
  });

  it("links to older rows, keeping the filters, and back to the newest", async () => {
    await withSetup(true, async (s) => {
      many(s, 3);
      const first = (await s.app.inject({ method: "GET", url: "/audit?limit=2&action=test." }))
        .body;
      expect(first).toContain('<a href="/audit?limit=2&amp;before=2&amp;action=test.">older</a>');
      expect(first).not.toContain(">newest<");
      const second = (
        await s.app.inject({ method: "GET", url: "/audit?limit=2&before=2&action=test." })
      ).body;
      expect(second).toContain("<td>1</td>");
      expect(second).not.toContain(">older<");
      expect(second).toContain('<a href="/audit?limit=2&amp;action=test.">newest</a>');
    });
  });

  it("offers to clear the filters, keeping the limit and zone but not the page", async () => {
    await withSetup(true, async (s) => {
      many(s, 3);
      const none = (await s.app.inject({ url: "/audit?result=error&before=2&limit=2&tz=UTC" }))
        .body;
      expect(none).toContain("<p>No matching entries.</p>");
      expect(none).toContain('<a class="clear" href="/audit?limit=2&amp;tz=UTC">Clear filters</a>');
      const some = (await s.app.inject({ url: "/audit?action=test." })).body;
      expect(some).toContain('<a class="clear" href="/audit">Clear filters</a>');
      const plain = (await s.app.inject({ url: "/audit?before=1&limit=2" })).body;
      expect(plain).toContain("<p>No entries.</p>");
      expect(plain).not.toContain("Clear filters");
    });
  });

  it("shows UTC and the selected local time together and keeps the zone in both links", async () => {
    await withSetup(true, async (s) => {
      many(s, 3);
      const { statusCode, body } = await s.app.inject({
        url: "/audit?before=3&limit=1&tz=America%2FLos_Angeles",
      });
      expect(statusCode).toBe(200);
      expect(body).toContain(
        '<time datetime="2026-11-29T08:15:30.123Z">2026-11-29 08:15:30.123 UTC (29 Nov 2026, 00:15:30 America/Los_Angeles)</time>',
      );
      expect(body).toContain('<option value="America/Los_Angeles" selected>');
      expect(body).toContain(
        '<a href="/audit?limit=1&amp;before=2&amp;tz=America%2FLos_Angeles">older</a>',
      );
      expect(body).toContain('<a href="/audit?limit=1&amp;tz=America%2FLos_Angeles">newest</a>');
      const utc = await s.app.inject({ url: "/audit?tz=UTC" });
      expect(utc.statusCode).toBe(200);
      expect(utc.body).toContain('<option value="UTC" selected>');
    });
  });

  it.each(["Asia/Kolkata", "Asia/Calcutta", "Europe/Kyiv", "+0530", "−05:00"])(
    "uses the resolved name for %s in times, the form and paging links",
    async (timeZone) => {
      await withSetup(true, async (s) => {
        many(s, 3);
        const resolved = new Intl.DateTimeFormat("en", { timeZone }).resolvedOptions().timeZone;
        const { statusCode, body } = await s.app.inject({
          url: `/audit?limit=1&before=3&tz=${encodeURIComponent(timeZone)}`,
        });
        expect(statusCode).toBe(200);
        expect(body).toContain(` ${resolved})</time>`);
        expect(body).toContain(`<option value="${resolved}" selected>`);
        const encoded = encodeURIComponent(resolved);
        expect(body).toContain(`href="/audit?limit=1&amp;before=2&amp;tz=${encoded}"`);
        expect(body).toContain(`href="/audit?limit=1&amp;tz=${encoded}"`);
        expect((await s.app.inject({ url: `/audit?tz=${encoded}` })).statusCode).toBe(200);
      });
    },
  );

  it("uses the default UTC page for an empty zone", async () => {
    await withSetup(true, async (s) => {
      many(s, 2);
      const page = await s.app.inject({ url: "/audit?limit=1" });
      const empty = await s.app.inject({ url: "/audit?limit=1&tz=" });
      expect(empty.statusCode).toBe(200);
      expect(empty.body).toBe(page.body);
    });
  });

  it.each(["tz=%3Cx%3E", "tz=unknown%2Fzone", "tz=UTC&tz=UTC", "tz=&tz=", `tz=${"a".repeat(65)}`])(
    "rejects invalid page zone %s without echoing it",
    async (query) => {
      await withSetup(true, async (s) => {
        const response = await s.app.inject({ url: `/audit?${query}` });
        expect(response.statusCode).toBe(400);
        expect(response.body).toContain("Choose a time zone from the list.");
        expect(response.body).not.toContain("<x>");
        expect(response.body).not.toContain("&lt;x&gt;");
        expect(response.body).not.toContain("unknown/zone");
        expect(response.body).not.toContain("a".repeat(65));
        expect((await s.app.inject({ url: `/api/audit?${query}` })).statusCode).toBe(200);
      });
    },
  );

  it("allows no script and only its own style, by hash", async () => {
    await withSetup(true, async (s) => {
      const response = await s.app.inject({ method: "GET", url: "/audit" });
      // The page's own policy comes next to the baseline, never in its place.
      expect(response.headers["content-security-policy"]).toEqual([
        CONTENT_SECURITY_POLICY,
        AUDIT_PAGE_CSP,
      ]);
      const csp = AUDIT_PAGE_CSP;
      expect(csp).toMatch(/^default-src 'none'; /);
      expect(csp).not.toContain("script-src");
      expect(csp).not.toContain("unsafe");
      expect(response.body).toContain('<svg role="img" aria-label="Holt"');
      const style = /<style>([^<]*)<\/style>/.exec(response.body)?.[1] ?? "";
      const hash = createHash("sha256").update(style).digest("base64");
      expect(csp).toContain(`style-src 'sha256-${hash}'`);
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.headers["referrer-policy"]).toBe("no-referrer");
      expect(response.body).toContain("<p>No entries.</p>");
    });
  });

  it("answers a bad filter with 400 and a page that says why", async () => {
    await withSetup(true, async (s) => {
      const response = await s.app.inject({ method: "GET", url: "/audit?action=%3Cx%3E" });
      expect(response.statusCode).toBe(400);
      expect(response.headers["content-security-policy"]).toEqual([
        CONTENT_SECURITY_POLICY,
        AUDIT_PAGE_CSP,
      ]);
      expect(response.body).toContain("the action prefix may only use");
      expect(response.body).not.toContain("<x>");
    });
  });
});
