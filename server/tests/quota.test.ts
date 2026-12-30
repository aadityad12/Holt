/** Which subscription a job uses, when it waits, and what is written of each choice (#70). */
import {
  quotaResponseSchema,
  UNATTENDED_DEFAULTS,
  type LimitWindow,
  type QuotaSettings,
} from "@holt/shared";
import { describe, expect, it, vi } from "vitest";
import { Applier } from "../src/applier/applier.js";
import { createAudit, type AuditFn } from "../src/audit.js";
import { openDatabase } from "../src/db.js";
import { InboxService } from "../src/inbox/service.js";
import { QuotaSaver, type MatchNeed, type QuotaUser } from "../src/limits/quota.js";
import { createLogger } from "../src/logger.js";
import { migrate } from "../src/migrate.js";
import type { DocumentSessions } from "../src/sessions/private-documents.js";
import { ABOUT, CHECK, CITIZEN, fixture, noPages, ROLE, SONNET } from "./applier-helpers.js";
import { makeTempDir } from "./helpers.js";
import { FakeLatexCompiler } from "./latex-helpers.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
type Kind = "claude" | "codex";
const KINDS: Record<string, Kind> = { orchard: "claude", quarry: "codex" };

function setup() {
  let clock = Date.parse("2026-12-01T00:00:00.000Z");
  const db = openDatabase(makeTempDir());
  migrate(db);
  const now = () => clock;
  const write = createAudit({ db, logger: createLogger("error"), now: () => new Date(clock) });
  let refuse = false;
  const audit: AuditFn = (entry) => (refuse ? { ok: false } : write(entry));
  const quota = QuotaSaver.open({ db, audit, now, kindOf: (name) => KINDS[name] })!;
  const read = (
    provider: Kind,
    window: LimitWindow,
    used: number,
    { ageMs = 0, resetsInMs = window === "5h" ? 4 * HOUR : 5 * DAY, inferred = 0 } = {},
  ) =>
    db
      .prepare(
        "INSERT INTO limit_snapshots (observed_at, provider, source, window, used_percent, " +
          "resets_at, window_minutes, reset_inferred) VALUES (?, ?, 'manual', ?, ?, ?, ?, ?)",
      )
      .run(
        clock - ageMs,
        provider,
        window,
        used,
        Math.floor((clock + resetsInMs) / 1000),
        window === "5h" ? 300 : 10_080,
        inferred,
      );
  const choices = () =>
    (
      db.prepare("SELECT target, detail FROM audit WHERE action = 'quota.choice'").all() as {
        target: string;
        detail: string;
      }[]
    ).map(({ target, detail }) => ({ target, ...(JSON.parse(detail) as Record<string, unknown>) }));
  const user = (over: Partial<QuotaUser> = {}): QuotaUser => ({
    first: () => "orchard",
    offered: () => ["orchard", "quarry"],
    waiting: () => 0,
    wake: () => undefined,
    ...over,
  });
  quota.register("applier", user());
  const settings = (over: Partial<QuotaSettings>) =>
    quota.saveSettings({ ...quota.settings(), ...over });
  return {
    db,
    quota,
    audit,
    now,
    read,
    choices,
    user,
    settings,
    pass: (ms: number) => (clock += ms),
    refuseAudit: (on: boolean) => (refuse = on),
    route: (id = "job-1") => quota.route("applier", "orchard", id),
  };
}

describe("the choice of a subscription", () => {
  it("is the app's own below the threshold, and the next allowed one from there", () => {
    const s = setup();
    expect(s.quota.saveRule({ app: "applier", when_low: "run", also: ["quarry"] })).toBe(true);
    s.read("claude", "5h", 79);
    s.read("claude", "7d", 40);
    s.read("codex", "5h", 10);
    expect(s.route()).toBe("orchard");
    s.pass(3 * MINUTE);
    s.read("claude", "7d", 80);
    expect(s.route("job-2")).toBe("quarry");
    expect(s.choices()).toEqual([
      {
        target: "job-1",
        app: "applier",
        outcome: "start",
        provider: "orchard",
        reason: "under",
        readings:
          "Claude Code: 5-hour 79% used (read just now), weekly 40% used (read just now); " +
          "Codex: 5-hour 10% used (read just now), no weekly reading",
      },
      {
        target: "job-2",
        app: "applier",
        outcome: "start",
        provider: "quarry",
        reason: "under",
        readings:
          "Claude Code: 5-hour 79% used (read 3 min ago), weekly 80% used (read just now); " +
          "Codex: 5-hour 10% used (read 3 min ago), no weekly reading",
      },
    ]);
  });

  it("never goes to a provider the owner or the app does not allow", () => {
    const s = setup();
    s.read("claude", "5h", 95);
    s.read("codex", "5h", 1);
    expect(s.route()).toBe("orchard");
    expect(s.choices().at(-1)).toMatchObject({ provider: "orchard", reason: "all_over" });
    // Allowed once, but no longer offered.
    s.quota.saveRule({ app: "applier", when_low: "run", also: ["quarry"] });
    s.quota.register("applier", s.user({ offered: () => ["orchard"] }));
    expect(s.route()).toBe("orchard");
    expect(s.quota.view().apps[0]).toMatchObject({ also: [], others: [] });
    expect(s.quota.saveRule({ app: "applier", when_low: "run", also: ["quarry"] })).toBe(false);
  });

  it("goes by no old, future or past-reset reading, and says so", () => {
    const s = setup();
    s.quota.saveRule({ app: "applier", when_low: "wait", also: ["quarry"] });
    s.read("claude", "5h", 99, { ageMs: 31 * MINUTE });
    s.read("claude", "7d", 99, { resetsInMs: 0 });
    expect(s.route()).toBe("orchard");
    expect(s.choices()[0]).toMatchObject({
      reason: "no_reading",
      readings: expect.stringContaining(
        "Claude Code: 5-hour reading too old to use, weekly window reset since its reading",
      ) as string,
    });
  });

  it("runs where the most room is when all are over and the owner lets it run", () => {
    const s = setup();
    s.quota.saveRule({ app: "applier", when_low: "run", also: ["quarry"] });
    s.read("claude", "5h", 85);
    s.read("codex", "5h", 85);
    expect(s.route()).toBe("orchard");
    s.pass(MINUTE);
    s.read("claude", "7d", 96);
    expect(s.route()).toBe("quarry");
    expect(s.choices().at(-1)).toMatchObject({ provider: "quarry", reason: "all_over" });
  });

  it("starts nothing that cannot be written down", () => {
    const s = setup();
    s.refuseAudit(true);
    expect(s.route()).toBeUndefined();
    s.refuseAudit(false);
    expect(s.route()).toBe("orchard");
  });
});

describe("a wait for room", () => {
  const waiting = () => {
    const s = setup();
    s.quota.saveRule({ app: "applier", when_low: "wait", also: [] });
    s.read("claude", "5h", 85);
    expect(s.route()).toBeUndefined();
    return s;
  };

  it("is written once, and ends at a newer reading with room", () => {
    const s = waiting();
    expect(s.route("job-2")).toBeUndefined();
    expect(s.choices()).toMatchObject([{ target: "job-1", outcome: "wait", reason: "all_over" }]);
    expect(s.quota.heldUntil("applier")).toBe((s.now() + 4 * HOUR) / 1000);
    s.read("claude", "7d", 10);
    expect(s.route()).toBeUndefined();
    s.pass(MINUTE);
    s.read("claude", "5h", 20);
    expect(s.route()).toBe("orchard");
    expect(s.quota.heldUntil("applier")).toBeUndefined();
  });

  it("does not end because the reading grew old, but does at the reset", () => {
    const s = waiting();
    s.pass(HOUR);
    expect(s.route()).toBeUndefined();
    s.pass(3 * HOUR);
    expect(s.route()).toBe("orchard");
    expect(s.choices().at(-1)).toMatchObject({ reason: "no_reading" });
  });

  it("ends for a new job when none waits, and when the rules change", () => {
    const s = waiting();
    s.pass(HOUR);
    s.quota.forget("applier");
    expect(s.route()).toBe("orchard");
    const other = waiting();
    const wake = vi.fn();
    other.quota.register("applier", other.user({ wake }));
    other.settings({ threshold_percent: 90 });
    other.quota.changed();
    expect(wake).toHaveBeenCalledOnce();
    expect(other.route()).toBe("orchard");
  });

  it("lets the other apps be looked at when one fails", () => {
    const s = waiting();
    const wake = vi.fn();
    s.quota.register(
      "applier",
      s.user({
        wake: () => {
          throw new Error("broken");
        },
      }),
    );
    s.quota.register("inbox", s.user({ wake }));
    s.quota.tick();
    expect(wake).toHaveBeenCalledOnce();
  });
});

describe("quota that resets soon", () => {
  it("is used above the threshold only when the owner turned it on and the reset is known", () => {
    const s = setup();
    s.quota.saveRule({ app: "applier", when_low: "wait", also: [] });
    s.read("claude", "5h", 90, { resetsInMs: HOUR });
    expect(s.route()).toBeUndefined();
    s.quota.forget("applier");
    s.settings({ leftover: true });
    expect(s.route()).toBe("orchard");
    expect(s.choices().at(-1)).toMatchObject({ reason: "leftover" });
    s.settings({ leftover_hours: 1 });
    s.pass(MINUTE);
    // The other window has its own reset, and its own limit.
    s.read("claude", "7d", 85);
    expect(s.route()).toBeUndefined();
    s.quota.forget("applier");
    s.pass(MINUTE);
    s.read("claude", "7d", 20);
    s.read("claude", "5h", 95, { resetsInMs: HOUR });
    expect(s.route()).toBeUndefined();
    s.quota.forget("applier");
    s.pass(MINUTE);
    s.read("claude", "5h", 90, { resetsInMs: HOUR, inferred: 1 });
    expect(s.route()).toBeUndefined();
  });

  it("lets a chat nobody watches into the reserve, and says so once", () => {
    const s = setup();
    const left = (left_percent: number, resetsInMs = HOUR, reset_inferred = 0) => ({
      provider: "claude" as const,
      window: "5h" as const,
      left_percent,
      resets_at: (s.now() + resetsInMs) / 1000,
      reset_inferred,
    });
    const reserve = s.quota.reserveFor("holt-0a1b2c3d");
    expect(reserve(left(10), UNATTENDED_DEFAULTS)).toBe(25);
    s.settings({ leftover: true });
    s.refuseAudit(true);
    expect(reserve(left(10), UNATTENDED_DEFAULTS)).toBe(25);
    s.refuseAudit(false);
    expect(reserve(left(30), UNATTENDED_DEFAULTS)).toBe(25);
    expect(reserve(left(10, 3 * HOUR), UNATTENDED_DEFAULTS)).toBe(25);
    expect(reserve(left(10, HOUR, 1), UNATTENDED_DEFAULTS)).toBe(25);
    expect(s.choices()).toEqual([]);
    expect(reserve(left(10), UNATTENDED_DEFAULTS)).toBe(5);
    expect(reserve(left(9), UNATTENDED_DEFAULTS)).toBe(5);
    expect(s.choices()).toMatchObject([
      { target: "holt-0a1b2c3d", app: "chat", outcome: "go_on", reason: "leftover" },
    ]);
    // An owner who keeps back less than that keeps their number.
    expect(reserve(left(2), { ...UNATTENDED_DEFAULTS, reserve_percent: 3 })).toBe(3);
  });

  it("starts a match only when it fits, and writes a refusal once", () => {
    const s = setup();
    const need = (
      five: number | null,
      week: number | null = 2,
      durationMs: number | null = HOUR,
      since = 0,
    ) =>
      new Map<Kind, MatchNeed>([
        ["codex", { percent: { "5h": five, "7d": week }, durationMs, since }],
      ]);
    const ask = (needs: Map<Kind, MatchNeed> | undefined = need(20)) =>
      s.quota.refuseMatch("match-1", needs);
    expect(ask()).toBe("not_now");
    s.settings({ leftover: true });
    expect(s.quota.refuseMatch("match-0", undefined)).toBe("no_reading");
    expect(ask()).toBe("no_reading");
    s.read("codex", "5h", 60, { resetsInMs: 90 * MINUTE });
    expect(ask()).toBe("no_reading");
    s.read("codex", "7d", 50);
    expect(ask(need(null))).toBe("no_estimate");
    expect(ask(need(20, 2, null))).toBe("no_estimate");
    expect(ask(need(36))).toBe("too_big");
    // The weekly window does not reset soon, so its threshold holds.
    expect(ask(need(20, 31))).toBe("too_big");
    expect(ask(need(20, 2, 2 * HOUR))).toBe("too_long");
    const before = s.choices().length;
    expect(ask(need(20, 2, 2 * HOUR))).toBe("too_long");
    expect(s.choices()).toHaveLength(before);
    // A run started since these readings, so they do not know what it used.
    expect(ask(need(1, 1, 0, s.now()))).toBe("no_reading");
    expect(ask(need(35, 30))).toBeUndefined();
    expect(s.choices().at(-1)).toMatchObject({
      target: "match-1",
      app: "arena",
      outcome: "start",
      reason: "leftover",
    });
    s.refuseAudit(true);
    expect(ask()).toBe("not_now");
    s.refuseAudit(false);
    s.pass(MINUTE);
    s.read("codex", "5h", 80, { resetsInMs: 90 * MINUTE });
    expect(ask()).toBe("no_room");
    s.pass(MINUTE);
    s.read("codex", "5h", 10);
    expect(ask()).toBe("not_now");
  });
});

/** Two subscriptions for the documents of an app, which only Claude has today. */
function documents(): DocumentSessions & { runs: string[]; busy: boolean } {
  const group = (provider: string) => ({
    provider,
    label: provider,
    source: "default" as const,
    default_model: `${provider}-usual`,
    default_effort: null,
    models: [
      { id: `${provider}-usual`, display_name: "Usual", overflow: false, supported_efforts: [] },
    ],
  });
  const runs: string[] = [];
  const sessions = {
    runs,
    busy: false,
    providers: () => ["orchard", "quarry"],
    models: () => [group("orchard"), group("quarry")],
    hasCapacity: () => !sessions.busy,
    run: async (provider: string) => {
      runs.push(provider);
      throw new Error("made up");
    },
  };
  return sessions as DocumentSessions & { runs: string[]; busy: boolean };
}

it("moves the roles of Prepare all to the next subscription, and leaves a single role alone", async () => {
  const s = setup();
  const sessions = documents();
  const { db, audit, quota } = s;
  const applier = Applier.open({
    dataDir: makeTempDir(),
    db,
    sessions,
    latex: new FakeLatexCompiler(),
    readPage: noPages,
    audit,
    quota,
  })!;
  applier.saveContext({ ...ABOUT, use: "about" }, "");
  const add = (company: string) => {
    const made = applier.create(
      { ...ROLE, company, link: null, allow_duplicate: true } as never,
      "",
    );
    if (!("id" in made)) throw new Error("duplicate");
    return made.id;
  };
  const [one, two] = [add("One"), add("Two")];
  quota.saveRule({ app: "applier", when_low: "run", also: ["quarry"] });
  s.read("claude", "5h", 90);
  const choice = { provider: "orchard", model: "orchard-usual", effort: null };
  expect(applier.prepareAll([one], choice, "")).toBeUndefined();
  expect(applier.prepare(two, choice, false, "")).toBeUndefined();
  await vi.waitFor(() => expect(sessions.runs).toEqual(["quarry", "orchard"]));
  expect(applier.get(one)!.latest_run).toMatchObject({ provider: "quarry", model: "quarry-usual" });
  expect(applier.get(two)!.latest_run).toMatchObject({ provider: "orchard" });
  expect(s.choices()).toHaveLength(1);
  await applier.drain();
});

it("moves, holds and lets go the summaries of Inbox, but not one the owner asked for", async () => {
  const s = setup();
  const sessions = documents();
  const inbox = InboxService.open({
    db: s.db,
    sessions,
    audit: s.audit,
    quota: s.quota,
    now: s.now,
  })!;
  const save = (text: string) => {
    const made = inbox.create({ text, note: "" }, "");
    if (!made.ok) throw new Error(made.error);
    return made.item.id;
  };
  const status = (id: string) => inbox.get(id)?.summary_status;
  s.quota.saveRule({ app: "inbox", when_low: "wait", also: ["quarry"] });
  s.read("claude", "5h", 90);
  const first = save("one");
  await vi.waitFor(() => expect(status(first)).toBe("failed"));
  expect(sessions.runs).toEqual(["quarry"]);

  s.read("codex", "7d", 90);
  const second = save("two");
  const third = save("three");
  await Promise.resolve();
  expect(inbox.list().held).toEqual([second, third]);
  expect(s.quota.view().apps.find(({ app }) => app === "inbox")).toMatchObject({
    waiting: 2,
    next: null,
    held_until: (s.now() + 4 * HOUR) / 1000,
  });
  expect(inbox.retrySummary(first, "")).toMatchObject({ ok: true });
  await vi.waitFor(() => expect(status(first)).toBe("failed"));
  expect(sessions.runs).toEqual(["quarry", "orchard"]);

  // A busy Holt does not fail what waits.
  sessions.busy = true;
  s.quota.tick();
  await Promise.resolve();
  expect(status(second)).toBe("pending");
  sessions.busy = false;
  inbox.remove(second, "");
  s.pass(MINUTE);
  s.read("claude", "5h", 5);
  s.quota.tick();
  await vi.waitFor(() => expect(status(third)).toBe("failed"));
  expect(sessions.runs).toEqual(["quarry", "orchard", "orchard"]);
  expect(inbox.list().held).toEqual([]);

  s.pass(MINUTE);
  s.read("claude", "5h", 95);
  const last = save("four");
  await inbox.drain();
  expect(inbox.get(last)).toMatchObject({ summary_status: "failed", summary_error: "interrupted" });
});

it("routes a summary that waited for a free session once there is one, and holds it if all are full", async () => {
  const s = setup();
  const sessions = documents();
  const inbox = InboxService.open({
    db: s.db,
    sessions,
    audit: s.audit,
    quota: s.quota,
    now: s.now,
  })!;
  const save = (text: string) => {
    const made = inbox.create({ text, note: "" }, "");
    if (!made.ok) throw new Error(made.error);
    return made.item.id;
  };
  s.quota.saveRule({ app: "inbox", when_low: "wait", also: ["quarry"] });
  s.read("claude", "5h", 90);
  sessions.busy = true;
  const first = save("one");
  expect(s.choices()).toEqual([]);
  sessions.busy = false;
  await vi.waitFor(() => expect(inbox.get(first)?.summary_status).toBe("failed"));
  expect(sessions.runs).toEqual(["quarry"]);
  expect(s.choices()).toMatchObject([{ target: first, outcome: "start", provider: "quarry" }]);

  s.read("codex", "7d", 90);
  sessions.busy = true;
  const removed = save("two");
  const held = save("three");
  inbox.remove(removed, "");
  sessions.busy = false;
  await vi.waitFor(() => expect(inbox.list().held).toEqual([held]));
  sessions.busy = true;
  const last = save("four");
  expect(inbox.list().held).toEqual([held, last]);
  expect(inbox.get(held)?.summary_status).toBe("pending");
  expect(sessions.runs).toEqual(["quarry"]);
  expect(s.choices().map(({ target }) => target)).toEqual([first, held]);

  sessions.busy = false;
  s.pass(MINUTE);
  s.read("claude", "5h", 5);
  s.quota.tick();
  await vi.waitFor(() => expect(inbox.get(last)?.summary_status).toBe("failed"));
  expect(sessions.runs).toEqual(["quarry", "orchard", "orchard"]);

  // One that found no free session, and then no room, goes back to wait.
  s.pass(MINUTE);
  s.read("claude", "5h", 90);
  sessions.busy = true;
  const back = save("five");
  expect(inbox.list().held).toEqual([]);
  sessions.busy = false;
  await vi.waitFor(() => expect(inbox.list().held).toEqual([back]));
  expect(sessions.runs).toHaveLength(3);
  await inbox.drain();
});

it("holds Prepare all in the app, tells why, and starts it when the owner says so", async () => {
  const { app, inject, add, prepare, get, index, call, answer, ended } = await fixture();
  const { cookie } = await app.pair();
  const api = async (method: "GET" | "PUT", path: string, payload?: Record<string, unknown>) =>
    app.inject(
      { method, url: `/api/usage/quota${path}`, ...(payload === undefined ? {} : { payload }) },
      cookie,
    );
  const rule = { app: "applier", when_low: "wait", also: [] };
  expect((await api("PUT", "/apps", rule)).statusCode).toBe(200);
  app.server.db
    .prepare(
      "INSERT INTO limit_snapshots (observed_at, provider, source, window, used_percent, " +
        "resets_at, window_minutes) VALUES (?, 'claude', 'manual', '5h', 90, ?, 300)",
    )
    .run(Date.now(), Math.floor(Date.now() / 1000) + 3600);
  const ids = [await add(), await add({ company: "Second Orchard", allow_duplicate: true })];
  expect((await inject("POST", "/prepare", { ids, choice: SONNET })).statusCode).toBe(202);
  expect((await get(ids[0]!)).latest_run).toMatchObject({ state: "queued", held: true });
  expect((await index()).applications.map((role) => role.latest_run?.held)).toEqual([true, true]);
  const view = quotaResponseSchema.parse((await api("GET", "")).json());
  expect(view.apps[0]).toMatchObject({ first: "orchard", waiting: 2, next: null, others: [] });
  expect(view.decisions).toMatchObject([{ app: "applier", outcome: "wait", reason: "all_over" }]);

  // One that the owner asks for by itself does not wait behind them.
  expect(
    (await inject("POST", `/applications/${ids[0]}/stop`, { kind: "prepare" })).statusCode,
  ).toBeLessThan(300);
  expect((await prepare(ids[0]!)).statusCode).toBeLessThan(300);
  answer(await call(0), { ...CHECK, work_authorization: CITIZEN });
  await ended(ids[0]!);
  expect(app.chat.processes).toHaveLength(1);

  expect((await api("PUT", "/apps", { ...rule, when_low: "run" })).statusCode).toBe(200);
  await call(1);
  expect((await get(ids[1]!)).latest_run?.held).toBeUndefined();
});

it("refuses wrong rules, and saves none that cannot be written down", async () => {
  const { app } = await fixture();
  const { cookie } = await app.pair();
  const put = async (path: string, payload: Record<string, unknown>) =>
    (await app.inject({ method: "PUT", url: `/api/usage/quota${path}`, payload }, cookie))
      .statusCode;
  const settings = { threshold_percent: 70, leftover: true, leftover_hours: 3 };
  expect(await put("", { ...settings, threshold_percent: 100 })).toBe(400);
  expect(await put("", { ...settings, leftover_hours: 25 })).toBe(400);
  const rule = { app: "inbox", when_low: "wait", also: [] };
  expect(await put("/apps", { ...rule, app: "scout" })).toBe(400);
  expect(await put("/apps", { ...rule, also: ["orchard", "orchard"] })).toBe(400);
  expect(await put("/apps", { ...rule, also: ["codex"] })).toBe(400);
  expect(await put("", settings)).toBe(200);
  expect(await put("/apps", rule)).toBe(200);
  expect(app.audit().filter(({ action }) => action.startsWith("quota."))).toMatchObject([
    { action: "quota.settings", detail: JSON.stringify(settings) },
    { action: "quota.rule", target: "inbox", detail: '{"when_low":"wait","also":""}' },
  ]);
  app.server.db.exec(
    "CREATE TRIGGER no_audit BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'full'); END",
  );
  expect(await put("", { ...settings, leftover: false })).toBe(503);
  expect(await put("/apps", { ...rule, when_low: "run" })).toBe(503);
  app.server.db.exec("DROP TRIGGER no_audit");
  const saved = await app.inject({ method: "GET", url: "/api/usage/quota" }, cookie);
  expect(quotaResponseSchema.parse(saved.json())).toMatchObject({ settings });
});
