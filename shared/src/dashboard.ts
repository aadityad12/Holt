import { z } from "zod";

// Disable Zod v4 JIT (new Function) so schema parsing obeys strict CSP (`script-src 'self'`).
// Set here too, so importing only this module is safe. It must run before any schema is built.
z.config({ jitless: true });

/**
 * `dashboard.json`, the file the scout writes next to its dashboard page
 * (oss-scout: `docs/dashboard-json.md`, `scout/render.py`, `scout/public.py`).
 * Its rules: adding a field keeps `schema_version`; removing, renaming or
 * retyping one bumps it; readers ignore unknown fields and refuse an unknown
 * version. So every object here is loose, and only what Holt relies on is typed.
 */
export const SUPPORTED_DASHBOARD_SCHEMA_VERSION = 1;

const count = z.number().int().nonnegative();

export const inboxItemSchema = z.looseObject({ key: z.string(), slug: z.string() });

export const inboxGroupSchema = z.looseObject({
  id: z.string(),
  label: z.string(),
  items: z.array(inboxItemSchema),
});

const inFlightSchema = z.array(z.looseObject({}));

const limitsSchema = z.looseObject({ featured: count, summary: count });

const runAgainSchema = z.looseObject({ daily_cap: count, cooldown_minutes: count });

const logSchema = z.looseObject({
  actions: z.array(z.unknown()).default([]),
  runs: z.array(z.unknown()).default([]),
});

export const dashboardSchema = z.looseObject({
  schema_version: z.literal(SUPPORTED_DASHBOARD_SCHEMA_VERSION),
  generated_at: z.string(),
  login: z.string(),
  digest: z.looseObject({}).default({}),
  inbox: z.array(inboxGroupSchema),
  to_do: count,
  note: z.string(),
  in_flight: inFlightSchema,
  portfolio: z.looseObject({
    merged_prs: count,
    open_prs: count,
    projects: z
      .array(
        z.looseObject({
          repo: z.string().optional(),
          merged: count.optional(),
          open: count.optional(),
        }),
      )
      .default([]),
  }),
  limits: limitsSchema,
  run_again: runAgainSchema.optional(),
  projects: z
    .looseObject({ home: z.unknown().optional(), repos: z.array(z.unknown()).optional() })
    .optional(),
  log: logSchema,
});

export type DashboardPayload = z.infer<typeof dashboardSchema>;
export type InboxGroup = z.infer<typeof inboxGroupSchema>;
export type InboxItem = z.infer<typeof inboxItemSchema>;

export type DashboardParseResult =
  | { ok: true; data: DashboardPayload }
  | { ok: false; reason: "schema_too_new"; schemaVersion: number }
  | { ok: false; reason: "invalid"; detail: string };

/** The most shape problems named in one `detail`. */
const MAX_PROBLEMS = 3;

/**
 * Validates parsed JSON. The version is checked first, so a newer file is
 * reported as such however its shape changed. `detail` names fields, never
 * their values.
 */
export function parseDashboardJson(raw: unknown): DashboardParseResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: "invalid", detail: "not a JSON object" };
  }
  const version = (raw as { schema_version?: unknown }).schema_version;
  if (typeof version !== "number" || !Number.isInteger(version)) {
    return { ok: false, reason: "invalid", detail: "schema_version is missing or not an integer" };
  }
  if (version > SUPPORTED_DASHBOARD_SCHEMA_VERSION) {
    return { ok: false, reason: "schema_too_new", schemaVersion: version };
  }
  if (version < SUPPORTED_DASHBOARD_SCHEMA_VERSION) {
    return { ok: false, reason: "invalid", detail: `unsupported schema_version ${version}` };
  }
  const result = dashboardSchema.safeParse(raw);
  if (!result.success) {
    const detail = result.error.issues
      .slice(0, MAX_PROBLEMS)
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    return { ok: false, reason: "invalid", detail };
  }
  return { ok: true, data: result.data };
}

/** `owner__repo__number`, the shape of `briefings.slug` in the scout. */
export const SCOUT_SLUG_RE = /^[A-Za-z0-9_.-]+__[A-Za-z0-9_.-]+__[0-9]+$/;

/** True for a well-formed slug whose owner and repository parts are not `.` or `..`. */
export function isValidScoutSlug(slug: string): boolean {
  // Length first: the pattern backtracks, so it never sees an unbounded string.
  if (slug.length > 256) {
    return false;
  }
  if (!SCOUT_SLUG_RE.test(slug)) {
    return false;
  }
  const first = slug.indexOf("__");
  const parts = [slug.slice(0, first), slug.slice(first + 2, slug.lastIndexOf("__"))];
  return !parts.some((part) => part === "." || part === "..");
}

/** What the last sync found. `missing` also covers "nothing has been read yet". */
export const scoutSchemaStateSchema = z.enum(["ok", "schema_too_new", "invalid", "missing"]);

export const scoutSyncStatusSchema = z.object({
  /** When a sync last ended with the data current and valid. */
  last_ok_at: z.string().nullable(),
  /** Why the last sync did not, redacted. Null when it did. */
  last_error: z.string().nullable(),
  /** The data repository commit the served data came from. */
  commit: z.string().nullable(),
  schema: scoutSchemaStateSchema,
});

export const portfolioCountsSchema = z.object({
  merged_prs: count,
  open_prs: count,
  projects_with_merged_pr: count,
  total_projects: count,
});

/** One pull request on the public page, as Holt shows it for feature and summary. */
export const publicPrSchema = z.object({
  key: z.string(),
  repo: z.string(),
  number: count,
  title: z.string(),
  summary: z.string(),
  status: z.string(),
  url: z.string(),
  featured: z.boolean(),
});

/** Why there is no Scout: the config does not say where it is. */
export const scoutNotConnectedSchema = z.object({
  /** The `[scout]` keys that are not set, such as `data_repo`. */
  missing: z.array(z.string()),
  /** This server has synced scout data before, so a setting was probably lost. */
  had_data: z.boolean(),
});

/**
 * `GET /api/scout`. Inbox items have no `patch`, `pr`, `post`, or
 * `followup.patch`, and `briefing` keeps only `mode`, `difficulty`, and
 * `time_estimate` metadata.
 */
export const scoutSummaryResponseSchema = z.object({
  generated_at: z.string().nullable(),
  to_do: count,
  note: z.string(),
  login: z.string(),
  submit_url: z.string().optional(),
  /** Days a `later` action snoozes an item for (`act-dispatch.json`). */
  snooze_days: z.number().int().positive().optional(),
  /** Names from `actions.enabled` that the dispatch contract also lists. */
  enabled_actions: z.array(z.string()).optional(),
  inbox: z.array(inboxGroupSchema),
  in_flight: inFlightSchema,
  limits: limitsSchema.nullable(),
  run_again: runAgainSchema.optional(),
  portfolio: portfolioCountsSchema,
  /** Pull requests from `portfolio.featured` and `portfolio.prs`, when the file has them. */
  public_prs: z.array(publicPrSchema).optional(),
  log: logSchema,
  sync: scoutSyncStatusSchema,
  /** Present when Holt runs without Scout. What was synced before is still served. */
  not_connected: scoutNotConnectedSchema.optional(),
});

/** Whether the issue of a pick can still be worked on, as GitHub had it at `checked_at`. */
export const pickAvailabilitySchema = z.object({
  key: z.string(),
  /** `maybe`: somebody may be on it. `unknown`: GitHub could not be asked. */
  state: z.enum(["free", "maybe", "taken", "unknown"]),
  /** One sentence in Holt's own words. */
  reason: z.string(),
  /** The issue or the pull request the reason is about. */
  url: z.string().startsWith("https://github.com/").nullable(),
  checked_at: z.string(),
});
export type PickAvailability = z.infer<typeof pickAvailabilitySchema>;

/** `GET /api/scout/availability`, and with `?slug=` for one item. */
export const availabilityResponseSchema = z.object({ items: z.array(pickAvailabilitySchema) });
export type AvailabilityResponse = z.infer<typeof availabilityResponseSchema>;

/** `GET /api/scout/item/:slug`. */
export const scoutItemResponseSchema = z.object({
  item: inboxItemSchema,
  sync: scoutSyncStatusSchema,
});

/** `POST /api/sync`. */
export const syncResponseSchema = z.object({ ok: z.boolean(), sync: scoutSyncStatusSchema });

/** `POST /api/sync` answered 429. */
export const syncRateLimitedResponseSchema = z.object({
  error: z.string(),
  retry_after_seconds: z.number().int().positive(),
  sync: scoutSyncStatusSchema,
});

export const workflowNameSchema = z.enum(["act", "nightly", "track"]);

export const workflowRunSchema = z.object({
  id: z.number().int(),
  workflow: workflowNameSchema,
  status: z.string().nullable(),
  conclusion: z.string().nullable(),
  html_url: z.string(),
  created_at: z.string(),
  updated_at: z.string().nullable().optional(),
  display_title: z.string(),
  event: z.string(),
  refusal_reason: z.string().nullable().optional(),
  /**
   * When a nightly run's routine step succeeded. Null: its jobs show it did not.
   * Absent: they were not read.
   */
  routine_started_at: z.string().nullable().optional(),
});

export const nightlyDispatchStatusSchema = z.enum([
  "dispatched",
  "running",
  "succeeded",
  "failed",
  "timed_out",
]);

export const nightlyDispatchSchema = z.object({
  id: z.number().int().positive(),
  dispatched_at: z.string(),
  run_id: z.number().int().nullable(),
  run_url: z.string().nullable(),
  status: nightlyDispatchStatusSchema,
  finished_at: z.string().nullable(),
  error: z.string().nullable(),
  refusal_reason: z.string().nullable().optional(),
});

/** `POST /api/run-again`: 200 with `ok: true`, otherwise `ok: false` and why. */
export const runAgainResponseSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), dispatch: nightlyDispatchSchema }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);

/** `GET /api/runs`. `runs` holds every workflow's runs, newest first. */
export const runsResponseSchema = z.object({
  workflows: z.object({
    act: z.array(workflowRunSchema),
    nightly: z.array(workflowRunSchema),
    track: z.array(workflowRunSchema),
  }),
  runs: z.array(workflowRunSchema),
  polled_at: z.string().nullable(),
  poll_interval_seconds: z.number().int().positive(),
  last_error: z.string().nullable(),
  nightly_dispatch: nightlyDispatchSchema.nullable().optional(),
});

export type ScoutSchemaState = z.infer<typeof scoutSchemaStateSchema>;
export type ScoutSyncStatus = z.infer<typeof scoutSyncStatusSchema>;
export type ScoutNotConnected = z.infer<typeof scoutNotConnectedSchema>;
export type PortfolioCounts = z.infer<typeof portfolioCountsSchema>;
export type PublicPr = z.infer<typeof publicPrSchema>;
export type ScoutSummaryResponse = z.infer<typeof scoutSummaryResponseSchema>;
export type ScoutItemResponse = z.infer<typeof scoutItemResponseSchema>;
export type SyncResponse = z.infer<typeof syncResponseSchema>;
export type SyncRateLimitedResponse = z.infer<typeof syncRateLimitedResponseSchema>;
export type WorkflowName = z.infer<typeof workflowNameSchema>;
export type WorkflowRun = z.infer<typeof workflowRunSchema>;
export type NightlyDispatchStatus = z.infer<typeof nightlyDispatchStatusSchema>;
export type NightlyDispatchDto = z.infer<typeof nightlyDispatchSchema>;
export type RunAgainResponse = z.infer<typeof runAgainResponseSchema>;
export type RunsResponse = z.infer<typeof runsResponseSchema>;
