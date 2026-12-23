import { describe, expect, it, vi } from "vitest";
import {
  isValidScoutSlug,
  parseDashboardJson,
  runsResponseSchema,
  SCOUT_SLUG_RE,
  scoutItemResponseSchema,
  scoutSummaryResponseSchema,
  SUPPORTED_DASHBOARD_SCHEMA_VERSION,
  syncRateLimitedResponseSchema,
  syncResponseSchema,
  workflowRunSchema,
} from "../src/index.js";

function payload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 1,
    generated_at: "2026-12-01T00:00:00+00:00",
    login: "someone",
    digest: {},
    inbox: [{ id: "ready", label: "Ready", items: [{ key: "o/r#1", slug: "o__r__1" }] }],
    to_do: 1,
    note: "",
    in_flight: [],
    portfolio: { merged_prs: 0, open_prs: 0, projects: [] },
    limits: { featured: 3, summary: 200 },
    log: { actions: [], runs: [] },
    ...overrides,
  };
}

const sync = { last_ok_at: null, last_error: null, commit: null, schema: "missing" };

function detailOf(raw: unknown): string {
  const result = parseDashboardJson(raw);
  if (result.ok || result.reason !== "invalid") {
    throw new Error("expected an invalid result");
  }
  return result.detail;
}

describe("parseDashboardJson", () => {
  it("parses version 1 and keeps unknown fields at every level", () => {
    const result = parseDashboardJson(
      payload({
        added_later: 1,
        inbox: [
          {
            id: "ready",
            label: "Ready",
            colour: "red",
            items: [{ key: "o/r#1", slug: "o__r__1", extra: { nested: true } }],
          },
        ],
        portfolio: {
          merged_prs: 1,
          open_prs: 2,
          activity: [],
          projects: [{ repo: "o/r", merged: 1, stars: 9 }],
        },
        limits: { featured: 3, summary: 200, more: 1 },
        run_again: { daily_cap: 1, cooldown_minutes: 60, more: 1 },
        projects: { home: null, repos: [{}], more: 1 },
        log: { actions: [], runs: [], more: 1 },
      }),
    );
    expect(result).toMatchObject({
      ok: true,
      data: {
        added_later: 1,
        inbox: [{ colour: "red", items: [{ extra: { nested: true } }] }],
        portfolio: { activity: [], projects: [{ stars: 9 }] },
        limits: { more: 1 },
        run_again: { more: 1 },
        projects: { more: 1 },
        log: { more: 1 },
      },
    });
  });

  it("fills the defaults and allows the optional keys to be absent", () => {
    const raw = payload({ portfolio: { merged_prs: 0, open_prs: 0 }, log: {} });
    delete raw["digest"];
    const result = parseDashboardJson(raw);
    expect(result).toMatchObject({
      ok: true,
      data: { digest: {}, portfolio: { projects: [] }, log: { actions: [], runs: [] } },
    });
  });

  it("reports a newer version without parsing its shape", () => {
    expect(SUPPORTED_DASHBOARD_SCHEMA_VERSION).toBe(1);
    expect(parseDashboardJson({ schema_version: 2 })).toEqual({
      ok: false,
      reason: "schema_too_new",
      schemaVersion: 2,
    });
  });

  it.each([null, 3, "text", []])("refuses %j, which is not an object", (raw) => {
    expect(detailOf(raw)).toBe("not a JSON object");
  });

  it.each([undefined, "1", 1.5, null])("refuses schema_version %j", (schema_version) => {
    expect(detailOf(payload({ schema_version }))).toMatch(/missing or not an integer/);
  });

  it.each([0, -1])("refuses the unsupported version %d", (schema_version) => {
    expect(detailOf(payload({ schema_version }))).toBe(
      `unsupported schema_version ${schema_version}`,
    );
  });

  it.each([
    ["generated_at", 1],
    ["login", undefined],
    ["to_do", -1],
    ["to_do", 1.5],
    ["note", null],
    ["inbox", {}],
    ["inbox", [{ id: "ready", label: "Ready", items: [{ key: "o/r#1" }] }]],
    ["inbox", [{ id: "ready", items: [] }]],
    ["in_flight", [1]],
    ["portfolio", { open_prs: 0 }],
    ["limits", { featured: 3 }],
    ["run_again", { daily_cap: 1 }],
    ["projects", { repos: {} }],
    ["log", undefined],
  ])("refuses a bad %s (%j)", (key, value) => {
    expect(detailOf(payload({ [key]: value }))).toContain(key);
  });

  it("names at most three problems and no values", () => {
    const detail = detailOf({ schema_version: 1, login: 12345 });
    expect(detail.split("; ")).toHaveLength(3);
    expect(detail).not.toContain("12345");
  });
});

describe("isValidScoutSlug", () => {
  it.each(["o__r__1", "a-b__c.d_e__42", "o__..r__1", "o__a__b__7", "owner__.github__3"])(
    "accepts %s",
    (slug) => {
      expect(isValidScoutSlug(slug)).toBe(true);
    },
  );

  it.each([
    "../../etc/passwd",
    "a__b__x",
    "a__b",
    "a__b__",
    "__b__1",
    "o/r__x__1",
    "o__r__1\n",
    "..__repo__1",
    ".__repo__1",
    "owner__..__1",
    "owner__.__1",
    "",
  ])("refuses %j", (slug) => {
    expect(isValidScoutSlug(slug)).toBe(false);
  });
});

describe("API response schemas", () => {
  const run = {
    id: 1,
    workflow: "act",
    status: "queued",
    conclusion: null,
    html_url: "https://github.com/o/r/actions/runs/1",
    created_at: "2026-12-01T00:00:00Z",
    display_title: "act: later o/r#1",
    event: "workflow_dispatch",
  };

  it("validates the scout, item and sync responses", () => {
    expect(
      scoutSummaryResponseSchema.parse({
        generated_at: null,
        to_do: 0,
        note: "",
        login: "",
        submit_url: "https://scout.example.com",
        inbox: [],
        in_flight: [],
        limits: null,
        portfolio: { merged_prs: 0, open_prs: 0, projects_with_merged_pr: 0, total_projects: 0 },
        log: { actions: [], runs: [] },
        sync,
      }),
    ).toMatchObject({ submit_url: "https://scout.example.com", sync: { schema: "missing" } });
    expect(
      scoutItemResponseSchema.parse({ item: { key: "o/r#1", slug: "o__r__1", patch: "p" }, sync })
        .item,
    ).toMatchObject({ patch: "p" });
    expect(syncResponseSchema.parse({ ok: true, sync }).ok).toBe(true);
    expect(
      syncRateLimitedResponseSchema.parse({ error: "x", retry_after_seconds: 3, sync })
        .retry_after_seconds,
    ).toBe(3);
  });

  it("validates the runs response", () => {
    expect(workflowRunSchema.parse(run)).toEqual(run);
    expect(() => workflowRunSchema.parse({ ...run, workflow: "other" })).toThrow();
    expect(
      runsResponseSchema.parse({
        workflows: { act: [run], nightly: [], track: [] },
        runs: [run],
        polled_at: null,
        poll_interval_seconds: 15,
        last_error: null,
      }).runs,
    ).toHaveLength(1);
  });
});

describe("jitless parsing", () => {
  it("never invokes Function when dashboard.ts alone is imported and used", async () => {
    vi.resetModules();
    const originalFunction = globalThis.Function;
    const functionSpy = vi.fn((...args: string[]) => {
      throw new Error(`Unexpected Function() call: ${args.join(", ")}`);
    });
    globalThis.Function = functionSpy as unknown as FunctionConstructor;
    try {
      const [{ z }, dashboard] = await Promise.all([import("zod"), import("../src/dashboard.js")]);
      expect(z.config().jitless).toBe(true);
      expect(dashboard.parseDashboardJson(payload()).ok).toBe(true);
      expect(dashboard.syncResponseSchema.parse({ ok: true, sync }).ok).toBe(true);
      expect(functionSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.Function = originalFunction;
    }
  });
});

describe("the slug length limit", () => {
  it("refuses a slug over 256 characters before matching it", () => {
    const slug = (length: number) => `o__${"r".repeat(length - 6)}__1`;
    expect(slug(256)).toHaveLength(256);
    expect(isValidScoutSlug(slug(256))).toBe(true);
    expect(isValidScoutSlug(slug(257))).toBe(false);

    const test = vi.spyOn(SCOUT_SLUG_RE, "test");
    expect(isValidScoutSlug("_".repeat(100_000))).toBe(false);
    expect(test).not.toHaveBeenCalled();
    test.mockRestore();
  });
});
