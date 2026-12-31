/**
 * The seed of the apps beside the chats: Applier, Inbox, Usage, Arena and History. Each is
 * filled through Holt's own routes where it has one (the Applier and the Inbox run their real
 * services, with the scripted model of documents.ts), and dated back afterwards.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { EvidenceStore } from "../../server/src/arena/evidence.js";
import { OwnTasks } from "../../server/src/arena/own-tasks.js";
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
  dataDir: string;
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
export async function seedArena({ api, db, dataDir, seed, clock }: AppsContext): Promise<void> {
  const setups = new Map<string, SeedArena["setup"][number] & { version: number }>();
  for (const setup of seed.arena.setup) {
    const made = (await api("POST", "/api/arena/recipes", {
      ...setup,
      tokens: undefined,
      limit_5h: undefined,
    })) as {
      recipe: { version: number };
    };
    setups.set(setup.id, { ...setup, version: made.recipe.version });
  }
  // Its route reads a commit as the agent's user, which the demo has not.
  const ownTasks = new OwnTasks(join(dataDir, "arena", "tasks"));
  const taskIds = new Map<string, string>();
  for (const { id, repo, minutes, ...task } of seed.arena.own_task) {
    const files = seed.files
      .filter((file) => file.repo === repo)
      .map(({ path, text }) => ({ path, executable: false, content: Buffer.from(text) }));
    const made = await ownTasks.create(
      {
        ...task,
        time_limit_seconds: minutes * 60,
        project_id: repo,
        start_at: "HEAD",
        check_command: null,
        hidden_files: [],
      },
      { commit: "0".repeat(40), files, skipped: 0 },
    );
    taskIds.set(id, made.id);
  }
  const { tasks } = (await api("GET", "/api/arena/tasks")) as {
    tasks: { id: string; version: string; cases: number | null }[];
  };
  const evidence = new EvidenceStore(dataDir);
  const insert = (table: string, row: Record<string, string | number | null>) => {
    const names = Object.keys(row);
    db.prepare(
      `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map((name) => `@${name}`).join(", ")})`,
    ).run(row);
  };
  const upsert = prepareUsageUpsert(db, loadPriceCatalog());
  for (const match of seed.arena.match) {
    const taskId = taskIds.get(match.task) ?? match.task;
    const task = tasks.find((entry) => entry.id === taskId);
    if (task === undefined) throw new Error(`demo seed: there is no Arena task ${match.task}`);
    const matchId = `match-${randomBytes(8).toString("hex")}`;
    const started = clock.ms(match.started);
    const runsOf = (id: string) => match.runs.filter((run) => run.setup === id);
    const repeats = Math.max(...match.runs.map((run) => runsOf(run.setup).length));
    const isOver = match.runs.every((run) => run.minutes !== undefined);
    const length = match.runs.reduce((sum, run) => sum + (run.minutes ?? 0) * 60_000 + 30_000, 0);
    insert("arena_matches", {
      id: matchId,
      task_id: task.id,
      task_version: task.version,
      repeats,
      status: isOver ? "completed" : "running",
      estimate_hash: "0".repeat(64),
      created_at: iso(started),
      started_at: iso(started),
      ended_at: isOver ? iso(started + length) : null,
    });
    let at = started;
    for (const [order, run] of match.runs.entries()) {
      const setup = setups.get(run.setup);
      if (setup === undefined)
        throw new Error(`demo seed: arena run of unknown setup ${run.setup}`);
      const { end } = run;
      const isMeasured =
        typeof end === "string" && ["passed", "failed", "timed_out", "finished"].includes(end);
      const passed = isMeasured && end !== "finished" ? Number(end === "passed") : null;
      const runId = `run-${randomBytes(8).toString("hex")}`;
      const sessionId = `holt-${randomBytes(4).toString("hex")}`;
      const duration = run.minutes === undefined ? null : Math.round(run.minutes * 60_000);
      // The same at every start, unlike the ids.
      const scale = wobble(match.task, order);
      const share = isMeasured && setup.limit_5h !== undefined ? setup.limit_5h * scale : null;
      const percent = (value: number) => Math.round(value * 10) / 10;
      const unread =
        share !== null
          ? null
          : setup.limit_5h === undefined
            ? "unsupported_provider"
            : "run_not_finished";
      const left = seed.arenaEvidence.find(({ id }) => id === run.evidence);
      if (run.evidence !== undefined && left === undefined)
        throw new Error(`demo seed: there is no Arena evidence ${run.evidence}`);
      const missed = end === "failed" || end === "timed_out" ? run.missed : 0;
      if (
        left !== undefined &&
        (left.cases.length !== (task.cases ?? 0) || left.failed.length !== missed)
      )
        throw new Error(`demo seed: the test cases of ${left.id} are not those of its run`);
      const lines = left?.diff.split("\n") ?? [];
      const changed = (mark: "+" | "-", made: number) =>
        !isMeasured
          ? null
          : left === undefined
            ? Math.round(made * scale)
            : lines.filter((line) => line.startsWith(mark) && !line.startsWith(mark.repeat(3)))
                .length;
      insert("arena_runs", {
        id: runId,
        match_id: matchId,
        task_id: task.id,
        task_version: task.version,
        recipe_id: setup.id,
        recipe_version: setup.version,
        provider_account: setup.provider_account,
        provider_accounts: JSON.stringify([setup.provider_account]),
        repeat_number: runsOf(setup.id).indexOf(run) + 1,
        schedule_order: order,
        status:
          typeof end !== "string"
            ? "failed"
            : end === "passed" || end === "failed"
              ? "finished"
              : end,
        failure: typeof end === "string" ? null : end.broken,
        session_id: sessionId,
        check_passed: passed,
        check_exit_code: passed === null ? null : 1 - passed,
        started_at: end === "queued" ? null : iso(at),
        ended_at: duration === null ? null : iso(at + duration),
        duration_ms: duration,
        limit_5h_delta: share === null ? null : percent(share),
        limit_5h_blank_reason: unread,
        limit_7d_delta: share === null ? null : percent(share / 6),
        limit_7d_blank_reason: unread,
        refusals: left?.steps.filter(({ kind }) => kind === "refused").length ?? 0,
        cases_total: passed === null ? null : task.cases,
        cases_passed: passed === null || task.cases === null ? null : task.cases - missed,
        files_changed: !isMeasured
          ? null
          : left === undefined
            ? 2
            : lines.filter((line) => line.startsWith("diff --git ")).length,
        lines_added: changed("+", (run.minutes ?? 0) * 55),
        lines_removed: changed("-", 14),
        has_evidence: left === undefined ? 0 : 1,
      });
      if (left !== undefined) {
        const { diff, answer, steps, cases, failed } = left;
        const results = cases.map((name) => ({ name, passed: !failed.includes(name) }));
        evidence.save(runId, {
          diff,
          diff_cut: false,
          answer,
          steps,
          steps_cut: false,
          cases: results,
          check_output: results
            .map(({ name, passed: ok }, index) => `${ok ? "ok" : "not ok"} ${index + 1} - ${name}`)
            .join("\n"),
          check_output_cut: false,
          error: null,
        });
      }
      if (duration === null) continue;
      at += duration + 30_000;
      if (!isMeasured) continue;
      const isClaude = setup.tool === "claude";
      const tokens = (part: number) => Math.round(part * setup.tokens * run.minutes! * scale);
      upsert(
        {
          ts: at - 30_000,
          provider: setup.tool as "claude" | "codex" | "gemini",
          model: setup.model,
          native_session_id: randomUUID(),
          dedupe_id: `demo:arena:${sessionId}`,
          service_tier: "standard",
          input_tokens: tokens(0.06),
          cache_read_tokens: tokens(0.85),
          cache_write_5m_tokens: isClaude ? tokens(0.07) : 0,
          cache_write_1h_tokens: 0,
          output_tokens: tokens(0.02),
          reasoning_tokens: isClaude ? 0 : tokens(0.01),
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
