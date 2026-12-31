/**
 * The seed of the apps beside the chats: Applier, Inbox, Usage, Arena and History. Each is
 * filled through Holt's own routes where it has one (the Applier and the Inbox run their real
 * services, with the scripted model of documents.ts), and dated back afterwards.
 */
import { randomBytes, randomUUID } from "node:crypto";
import type { Db } from "../../server/src/db.js";
import { prepareUsageUpsert } from "../../server/src/usage/store.js";
import { loadPriceCatalog } from "../../server/src/usage/prices.js";
import type { Clock } from "./clock.js";
import type { Seed, SeedArena } from "./seed.js";

export type Api = (
  method: "GET" | "POST" | "PUT" | "PATCH",
  url: string,
  body?: unknown,
  cookie?: string,
) => Promise<unknown>;

export interface AppsContext {
  api: Api;
  db: Db;
  seed: Seed;
  clock: Clock;
  /** A cookie of a `usage:push` session with this device label, for its pushes. */
  pushSession: (label: string) => Promise<string>;
}

const iso = (ms: number) => new Date(ms).toISOString();

async function until(check: () => boolean, what: string, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`demo seed: ${what} did not finish`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const CHOICE = { provider: "claude", model: "claude-sonnet-5-5", effort: "medium" };

export async function seedApplier({ api, db, seed, clock }: AppsContext): Promise<void> {
  const { profile, role: roles } = seed.applier;
  await api("PUT", "/api/applier/profile", {
    work_authorization: profile.work_authorization,
    degree: profile.degree,
    graduation: profile.graduation,
  });
  for (const file of profile.files) await api("PUT", "/api/applier/context", file);
  await api("PUT", "/api/applier/choice", CHOICE);

  for (const role of roles) {
    const created = (await api("POST", "/api/applier/applications", {
      company: role.company,
      role: role.role,
      link: role.link,
      date: clock.day(role.added),
      posting: role.posting.trim(),
    })) as { id: string };
    const id = created.id;
    await api("PATCH", `/api/applier/applications/${id}`, {
      source: role.source,
      location: role.location,
      ...(role.deadline === undefined ? {} : { deadline: clock.day(role.deadline) }),
    });
    const added = clock.ms(role.added);
    if (role.prepare) {
      await api("POST", `/api/applier/applications/${id}/runs`, { choice: CHOICE, anyway: false });
      const state = db.prepare(
        "SELECT state FROM applier_runs WHERE application_id = ? AND kind = 'prepare' ORDER BY rowid DESC LIMIT 1",
      );
      await until(() => {
        const row = state.get(id) as { state: string } | undefined;
        return row !== undefined && row.state !== "queued" && row.state !== "running";
      }, `preparing ${role.company}`);
      // Prepared some minutes after it was added.
      const start = added + 4 * 60_000;
      db.prepare(
        "UPDATE applier_runs SET created_at = ?, started_at = ?, ended_at = ? WHERE application_id = ?",
      ).run(iso(start), iso(start + 1000), iso(start + 95_000), id);
      db.prepare("UPDATE applier_fit SET created_at = ? WHERE application_id = ?").run(
        iso(start + 40_000),
        id,
      );
      db.prepare("UPDATE applier_versions SET created_at = ? WHERE application_id = ?").run(
        iso(start + 95_000),
        id,
      );
    }
    // Ready and Dealbreaker are where Prepare leaves a role.
    if (!["queued", "ready", "dealbreaker"].includes(role.stage)) {
      const version = role.prepare ? 1 : null;
      await api("PATCH", `/api/applier/applications/${id}`, {
        status: "applied",
        sent: { version, date: clock.day(role.sent ?? role.added) },
      });
      if (role.stage !== "applied") {
        await api("PATCH", `/api/applier/applications/${id}`, { status: role.stage });
      }
    }
  }
}

export async function seedInbox({ api, db, seed, clock }: AppsContext): Promise<void> {
  for (const item of seed.inbox.item) {
    const made = (await api("POST", "/api/inbox", {
      text: item.text,
      note: item.note,
      ...(item.url === undefined ? {} : { url: item.url }),
    })) as { item: { id: string } };
    const id = made.item.id;
    const summary = db.prepare("SELECT summary_status FROM inbox_items WHERE id = ?");
    await until(() => {
      const row = summary.get(id) as { summary_status: string };
      return row.summary_status !== "pending" && row.summary_status !== "running";
    }, "an inbox summary");
    if (item.status !== "new") {
      await api("PATCH", `/api/inbox/${id}`, { status: item.status });
    }
    const added = iso(clock.ms(item.added));
    db.prepare("UPDATE inbox_items SET created_at = ?, updated_at = ? WHERE id = ?").run(
      added,
      added,
      id,
    );
  }
}

/** A number from 0.75 to 1.25 that is always the same for the same words. */
function wobble(...parts: (string | number)[]): number {
  let hash = 2166136261;
  for (const char of parts.join("|")) {
    hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  }
  return 0.75 + ((hash >>> 0) % 1000) / 2000;
}

export async function seedUsage({ api, db, seed, clock, pushSession }: AppsContext): Promise<void> {
  const { usage } = seed;
  const upsert = prepareUsageUpsert(db, loadPriceCatalog());
  const sessions = (
    db.prepare("SELECT id, provider, started_at FROM agent_sessions").all() as {
      id: string;
      provider: string;
      started_at: string;
    }[]
  ).map((row) => ({ ...row, at: Date.parse(row.started_at) }));
  const pushed = new Map<string, unknown[]>();
  const DAY = 24 * 60 * 60_000;
  db.transaction(() => {
    for (const model of usage.model) {
      for (let day = usage.days - 1; day >= 0; day -= 1) {
        const dayStart = clock.now - day * DAY;
        const weekday = new Date(dayStart).getUTCDay();
        if (!model.weekdays.includes(weekday)) continue;
        // Four sittings a day, from the morning to the evening, none in the future.
        for (const [sitting, hour] of [9, 11, 15, 20].entries()) {
          const date = new Date(dayStart);
          date.setUTCHours(hour, (sitting * 17) % 60, 0, 0);
          const ts = Math.min(date.getTime(), clock.now - (4 - sitting) * 60_000);
          const share = wobble(model.model, day, sitting) / 4;
          const count = (value: number) => Math.round(value * share);
          const record = {
            ts,
            provider: model.provider,
            model: model.model,
            native_session_id: randomUUID(),
            dedupe_id: `demo:${model.model}:${day}:${sitting}`,
            service_tier: "standard" as const,
            input_tokens: count(model.input),
            cache_read_tokens: count(model.cache_read),
            cache_write_5m_tokens: count(model.cache_write),
            cache_write_1h_tokens: 0,
            output_tokens: count(model.output),
            reasoning_tokens: count(model.reasoning),
            web_search_requests: 0,
            cache_split_assumed: false,
            parser_version: 1,
          };
          if (model.device !== undefined) {
            const list = pushed.get(model.device) ?? [];
            list.push(record);
            pushed.set(model.device, list);
            continue;
          }
          // The chat of that provider that began closest before it, if one did.
          const session = sessions
            .filter((entry) => entry.provider === model.provider && entry.at <= ts)
            .sort((a, b) => b.at - a.at)[0];
          upsert(record, session !== undefined && ts - session.at < DAY ? session.id : null);
        }
      }
    }
  })();
  for (const [device, records] of pushed) {
    const cookie = await pushSession(device);
    await api("POST", "/api/usage/ingest", { records, limits: [] }, cookie);
    db.prepare("UPDATE usage_devices SET first_push_at = ?, last_push_at = ? WHERE label = ?").run(
      iso(clock.ms(`${usage.days}d`)),
      iso(clock.ms("2h 15m")),
      device,
    );
  }
  for (const plan of usage.plan) {
    await api("PUT", "/api/usage/limits/plan", {
      provider: plan.provider,
      name: plan.name,
      price_usd: plan.price_usd,
      effective_date: clock.day(plan.since),
    });
  }
  for (const limit of usage.limit) {
    await api("POST", "/api/usage/limits/snapshots", {
      provider: limit.provider,
      window: limit.window,
      used_percent: limit.used_percent,
      observed_at: clock.ms(limit.seen),
      resets_at: Math.floor(clock.ms(limit.resets) / 1000),
    });
  }
}

/** Matches that ended earlier, and one that is going on: rows, for no agent runs here. */
export async function seedArena({ api, db, seed, clock }: AppsContext): Promise<void> {
  const setups = new Map<string, SeedArena["setup"][number] & { version: number }>();
  for (const setup of seed.arena.setup) {
    const made = (await api("POST", "/api/arena/recipes", { ...setup, limit_5h: undefined })) as {
      recipe: { version: number };
    };
    setups.set(setup.id, { ...setup, version: made.recipe.version });
  }
  const { tasks } = (await api("GET", "/api/arena/tasks")) as {
    tasks: { id: string; version: string }[];
  };
  const insertMatch = db.prepare(
    `INSERT INTO arena_matches (id, task_id, task_version, repeats, status, estimate_hash,
       created_at, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertRun = db.prepare(
    `INSERT INTO arena_runs (id, match_id, task_id, task_version, recipe_id, recipe_version,
       provider_account, provider_accounts, repeat_number, schedule_order, status, failure,
       session_id, check_passed, check_exit_code, started_at, ended_at, duration_ms,
       limit_5h_delta, limit_5h_blank_reason, limit_7d_blank_reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const upsert = prepareUsageUpsert(db, loadPriceCatalog());
  for (const match of seed.arena.match) {
    const task = tasks.find((entry) => entry.id === match.task);
    if (task === undefined) throw new Error(`demo seed: there is no Arena task ${match.task}`);
    const matchId = `match-${randomBytes(8).toString("hex")}`;
    const started = clock.ms(match.started);
    const runsOf = (id: string) => match.runs.filter((run) => run.setup === id);
    const repeats = Math.max(...match.runs.map((run) => runsOf(run.setup).length));
    const isOver = match.runs.every((run) => run.minutes !== undefined);
    const length = match.runs.reduce((sum, run) => sum + (run.minutes ?? 0) * 60_000 + 30_000, 0);
    insertMatch.run(
      matchId,
      task.id,
      task.version,
      repeats,
      isOver ? "completed" : "running",
      "0".repeat(64),
      iso(started),
      iso(started),
      isOver ? iso(started + length) : null,
    );
    let at = started;
    for (const [order, run] of match.runs.entries()) {
      const setup = setups.get(run.setup);
      if (setup === undefined)
        throw new Error(`demo seed: arena run of unknown setup ${run.setup}`);
      const { end } = run;
      const isGraded = end === "passed" || end === "failed";
      const duration = run.minutes === undefined ? null : Math.round(run.minutes * 60_000);
      const sessionId = `holt-${randomBytes(4).toString("hex")}`;
      // The same at every start, unlike the ids.
      const scale = wobble(match.task, order);
      const share = isGraded && setup.limit_5h !== undefined ? setup.limit_5h * scale : null;
      const unread =
        setup.limit_5h === undefined
          ? "unsupported_provider"
          : isGraded
            ? "missing_before_reading"
            : "run_not_finished";
      insertRun.run(
        `run-${randomBytes(8).toString("hex")}`,
        matchId,
        task.id,
        task.version,
        setup.id,
        setup.version,
        setup.provider_account,
        JSON.stringify([setup.provider_account]),
        runsOf(setup.id).indexOf(run) + 1,
        order,
        isGraded ? "finished" : typeof end === "string" ? end : "failed",
        typeof end === "string" ? null : end.broken,
        sessionId,
        isGraded ? Number(end === "passed") : null,
        isGraded ? Number(end === "failed") : null,
        end === "queued" ? null : iso(at),
        duration === null ? null : iso(at + duration),
        duration,
        share === null ? null : Math.round(share * 10) / 10,
        share === null ? unread : null,
        unread,
      );
      if (duration === null) continue;
      at += duration + 30_000;
      if (!isGraded) continue;
      const isClaude = setup.tool === "claude";
      const tokens = (perMinute: number) => Math.round(perMinute * run.minutes! * scale);
      upsert(
        {
          ts: at - 30_000,
          provider: setup.tool as "claude" | "codex" | "gemini",
          model: setup.model,
          native_session_id: randomUUID(),
          dedupe_id: `demo:arena:${sessionId}`,
          service_tier: "standard",
          input_tokens: tokens(12_000),
          cache_read_tokens: tokens(180_000),
          cache_write_5m_tokens: isClaude ? tokens(16_000) : 0,
          cache_write_1h_tokens: 0,
          output_tokens: tokens(4_400),
          reasoning_tokens: isClaude ? 0 : tokens(1_800),
          web_search_requests: 0,
          cache_split_assumed: false,
          parser_version: 1,
        },
        sessionId,
        "arena",
      );
    }
  }
}

export function seedHistory({ db, seed, clock }: AppsContext): void {
  const insert = db.prepare(
    `INSERT INTO session_history (session_id, key, repo, mode, provider, started_at, ended_at,
       exit_code, archive_path, outcome_note, created_at, tests_result, title)
     VALUES (?, ?, ?, 'draft', ?, ?, ?, 0, NULL, ?, ?, ?, ?)`,
  );
  db.transaction(() => {
    for (const entry of seed.history.entry) {
      const key = entry.pick ?? null;
      insert.run(
        `holt-${randomBytes(4).toString("hex")}`,
        key,
        key === null ? null : key.slice(0, key.indexOf("#")),
        entry.provider,
        iso(clock.ms(entry.started)),
        iso(clock.ms(entry.ended)),
        entry.outcome,
        iso(clock.ms(entry.ended) + 60_000),
        entry.tests,
        key === null ? (entry.title ?? "Chat") : null,
      );
    }
  })();
}
