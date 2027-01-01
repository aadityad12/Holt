/**
 * Puts the seed into a fresh Holt. What happened earlier in the made-up week is written into
 * the migrated database through Holt's own stores where they take a time, and as rows where
 * they do not. What is going on now (live chats, projects) is started through the real HTTP
 * routes once the server runs, and dated back afterwards.
 */
import type { ChatEvent } from "@holt/shared";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ChatStore } from "../../server/src/chat/store.js";
import type { HoltConfig } from "../../server/src/config.js";
import type { Db } from "../../server/src/db.js";
import { LAST_GOOD_FILE } from "../../server/src/scout/last-good.js";
import { DATA_REPO_DIR } from "../../server/src/scout/sync.js";
import type { RunningServer } from "../../server/src/runtime.js";
import { CHAT_SCRATCH_ROOT } from "../../server/src/workspaces/agentctl.js";
import type { ScriptBook, ScriptStep } from "./chat-runner.js";
import { resolveTimes, type Clock } from "./clock.js";
import { documentAnswer } from "./documents.js";
import {
  seedApplier,
  seedArena,
  seedHistory,
  seedInbox,
  seedUsage,
  type Api,
  type AppsContext,
} from "./seed-apps.js";
import type { SeedChange, Seed, SeedChat, SeedPick, SeedStep } from "./seed.js";
import type { DemoWorkEntry } from "./fakes.js";
import type { ClonePreview } from "../../server/src/publish/inspect.js";

export interface SeedFiles {
  scripts: ScriptBook;
  availability: (key: string) => { state: "free" | "maybe" | "taken"; reason: string } | undefined;
  changes: (dir: string) => readonly SeedChange[];
  preview: (dir: string) => Omit<ClonePreview, "head"> | undefined;
}

/** What both phases fill in: the Changes of each working folder, once it is known. */
interface DemoState {
  changes: Map<string, readonly SeedChange[]>;
  previews: Map<string, Omit<ClonePreview, "head">>;
}

const states = new WeakMap<Seed, DemoState>();

function stateOf(seed: Seed): DemoState {
  let state = states.get(seed);
  if (state === undefined) {
    state = { changes: new Map(), previews: new Map() };
    states.set(seed, state);
  }
  return state;
}

/**
 * Waits until each live chat has played its first turn as far as it goes (to its end, to a
 * request for approval or to a busy step), then dates what it said back with the session.
 */
async function settle(db: Db, live: readonly { id: string; shift: number }[]): Promise<void> {
  const deadline = Date.now() + 15_000;
  const lastType = db.prepare(
    "SELECT type FROM chat_events WHERE session_id = ? AND type != 'status' ORDER BY seq DESC LIMIT 1",
  );
  const pending = db.prepare("SELECT 1 FROM approvals WHERE session_id = ? AND status = 'pending'");
  await Promise.all(
    live.map(async ({ id }) => {
      for (;;) {
        const last = lastType.get(id) as { type: string } | undefined;
        if (last?.type === "result" || pending.get(id) !== undefined) break;
        if (Date.now() > deadline) throw new Error("demo seed: a chat did not play its first turn");
        if (last?.type === "tool_result" && (await quiet(db, id))) break;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    }),
  );
  db.transaction(() => {
    const selectEvents = db.prepare("SELECT seq, ts FROM chat_events WHERE session_id = ?");
    const update = db.prepare("UPDATE chat_events SET ts = ? WHERE session_id = ? AND seq = ?");
    const updateApproval = db.prepare(
      "UPDATE approvals SET created_at = ? WHERE session_id = ? AND status = 'pending'",
    );
    const approvalTime = new Date(Date.now() - 6 * 60_000).toISOString();
    for (const { id, shift } of live) {
      const rows = selectEvents.all(id) as { seq: number; ts: string }[];
      const count = rows.length;
      rows.forEach((row, index) => {
        // Spread over the time since the chat began, so the turn does not look instant.
        const at = Date.parse(row.ts) + shift + Math.round((-shift * 0.9 * index) / count);
        update.run(new Date(at).toISOString(), id, row.seq);
      });
      updateApproval.run(approvalTime, id);
    }
  })();
}

/** True when a busy chat has said nothing new for a moment. */
async function quiet(db: Db, id: string): Promise<boolean> {
  const count = () =>
    (
      db.prepare("SELECT COUNT(*) AS n FROM chat_events WHERE session_id = ?").get(id) as {
        n: number;
      }
    ).n;
  const before = count();
  await new Promise((resolve) => setTimeout(resolve, 150));
  return count() === before;
}

export const sessionId = (): string => `holt-${randomBytes(4).toString("hex")}`;

function matches(words: readonly string[], text: string): boolean {
  const lower = text.toLowerCase();
  return words.some((word) => lower.includes(word.toLowerCase()));
}

/** What the visitor wrote, without the notes and the history Holt put before it. */
const ownWords = (text: string): string => text.split(/\[End of the (?:notes|record)\.\]/).at(-1)!;

function scriptBook(seed: Seed): ScriptBook {
  const live = seed.chats.filter((chat) => chat.state === "live");
  const fallback = seed.replies.find((reply) => reply.match.length === 0) ?? seed.replies[0]!;
  return {
    document: (request) => documentAnswer(seed, request),
    // A pick's chat opens with the provider's prompt, which names the pick. Notes may come before.
    opening: (text) =>
      live.find((chat) =>
        chat.pick === undefined ? text.endsWith(chat.turns[0]!.user) : text.includes(chat.pick),
      )?.turns[0]!.steps as ScriptStep[] | undefined,
    reply: (text) =>
      (
        seed.replies.find(
          (reply) => reply.match.length > 0 && matches(reply.match, ownWords(text)),
        ) ?? fallback
      ).steps as ScriptStep[],
  };
}

/** The events a turn of a chat that ended was stored as. */
function turnEvents(chat: SeedChat, user: string, steps: readonly SeedStep[]): ChatEvent[] {
  const choice = {
    provider: chat.provider,
    model: chat.model,
    ...(chat.effort === undefined ? {} : { effort: chat.effort }),
  };
  const events: ChatEvent[] = [{ type: "user_message", text: user }];
  let tools = 0;
  for (const step of steps) {
    if ("say" in step) events.push({ type: "assistant_text", text: step.say, ...choice });
    else if ("think" in step)
      events.push({ type: "assistant_thinking_summary", summary: step.think });
    else if ("tool" in step) {
      tools += 1;
      const id = `toolu_${randomBytes(6).toString("hex")}`;
      events.push({
        type: "tool_use",
        id,
        name: step.tool,
        input_summary: step.input,
        ...(step.diff === undefined ? {} : { diff: step.diff }),
      });
      events.push({
        type: "tool_result",
        id,
        ok: step.ok ?? true,
        output_summary: step.output ?? "",
      });
    } else if ("fail" in step) events.push({ type: "error", message: step.fail });
  }
  events.push({
    type: "result",
    duration: 20_000 + tools * 9_000,
    turns: 1,
    ...choice,
  });
  return events;
}

/** A chat that ended earlier in the week, with everything that was said in it. */
function writeEndedChat(
  db: Db,
  seed: Seed,
  chat: SeedChat,
  clock: Clock,
  projectIds: Map<string, string>,
): void {
  const id = sessionId();
  const started = clock.ms(chat.started);
  const ended = clock.ms(chat.ended ?? chat.started);
  const projectId = chat.project === undefined ? null : (projectIds.get(chat.project) ?? null);
  const project =
    projectId === null
      ? undefined
      : (db.prepare("SELECT dir FROM projects WHERE id = ?").get(projectId) as { dir: string });
  const dir = project?.dir ?? `${CHAT_SCRATCH_ROOT}/${id}`;
  const paused = chat.state === "paused";
  const exit = chat.state === "failed" ? 1 : paused ? null : 0;
  db.prepare(
    `INSERT INTO agent_sessions (id, mode, provider, tmux_name, status, dir, started_at,
       agent_started_at, ended_at, exit_code, end_reason, started_by, kind, model, effort,
       initial_prompt_sent, title, start_request_id, project_id, permission,
       paused_reason, paused_at, work_unfinished)
     VALUES (?, 'draft', ?, ?, 'ended', ?, ?, ?, ?, ?, ?, 'owner', 'chat', ?, ?, 1, ?, ?, ?, ?,
       ?, ?, ?)`,
  ).run(
    id,
    chat.provider,
    id,
    dir,
    new Date(started).toISOString(),
    new Date(started + 1500).toISOString(),
    new Date(ended).toISOString(),
    exit,
    { stopped: "stopped", paused: "paused" }[chat.state as string] ?? "exited",
    chat.model,
    chat.effort ?? null,
    chat.title,
    randomUUID(),
    projectId,
    chat.permission,
    ...(paused ? ["approval", new Date(ended).toISOString(), 1] : [null, null, 0]),
  );
  const events = chat.turns.flatMap((turn) => turnEvents(chat, turn.user, turn.steps));
  if (chat.state === "stopped") events.push({ type: "note", text: "Stopped" });
  if (paused)
    events.push({ type: "note", text: "Paused: nobody answered the request for approval" });
  const span = Math.max(1, ended - started);
  let index = 0;
  const store = new ChatStore(db, () => started + Math.round((span * index) / events.length));
  for (const event of events) {
    store.append(id, event);
    index += 1;
  }
  if (chat.changes.length > 0) stateOf(seed).changes.set(dir, chat.changes);
}

export interface BeforeStart {
  config: HoltConfig;
  dir: string;
  seed: Seed;
  clock: Clock;
}

/** What `git diff --stat` says of the changes. */
function diffStat(changes: readonly SeedChange[]): string {
  let added = 0;
  let removed = 0;
  const lines = changes.map((change) => {
    const body = change.patch.split("\n");
    const plus = body.filter((line) => line.startsWith("+") && !line.startsWith("+++")).length;
    const minus = body.filter((line) => line.startsWith("-") && !line.startsWith("---")).length;
    added += plus;
    removed += minus;
    return ` ${change.path} | ${plus + minus} ${"+".repeat(plus)}${"-".repeat(minus)}`;
  });
  const files = `${changes.length} file${changes.length === 1 ? "" : "s"} changed`;
  return [...lines, ` ${files}, ${added} insertions(+), ${removed} deletions(-)`].join("\n");
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

/** A pick as the dashboard has it: without the demo's own tables. */
function dashboardItem(item: SeedPick): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...item };
  delete copy["availability"];
  delete copy["files"];
  delete copy["issue"];
  return copy;
}

/**
 * The scout's data as a sync leaves it: the last good `dashboard.json` (which Holt serves
 * from), the briefing folders of the data copy, and the folders sessions export from.
 */
function writeScoutData(config: HoltConfig, dir: string, seed: Seed, clock: Clock): void {
  const items = seed.picks.group.flatMap((group) => group.items);
  const dashboard = resolveTimes(
    {
      schema_version: 1,
      ...seed.picks.dashboard,
      inbox: seed.picks.group.map((group) => ({
        id: group.id,
        label: group.label,
        items: group.items.map(dashboardItem),
      })),
    },
    clock,
  );
  const commit = createHash("sha1").update(JSON.stringify(dashboard)).digest("hex");
  writeFileSync(
    join(config.data_dir, LAST_GOOD_FILE),
    `{"commit":${JSON.stringify(commit)},"payload":${JSON.stringify(dashboard)}}`,
    { mode: 0o600 },
  );
  for (const item of items) {
    const { files } = item;
    const briefing =
      (resolveTimes(dashboardItem(item), clock) as Record<string, unknown>)["briefing"] ?? {};
    for (const root of [
      join(config.data_dir, DATA_REPO_DIR, "briefings"),
      join(dir, "briefings-source"),
    ]) {
      const folder = join(root, item.slug);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeJson(join(folder, "briefing.json"), briefing);
      if (files?.pr !== undefined) writeJson(join(folder, "pr.json"), files.pr);
      if (files?.patch !== undefined) writeFileSync(join(folder, "draft.patch"), files.patch);
      if (files?.post !== undefined) writeFileSync(join(folder, "post.md"), files.post);
    }
  }
}

/** Writes what Holt reads at start: the scout files beside the database. */
export function seedBeforeStart({ config, dir, seed, clock }: BeforeStart): SeedFiles {
  const state = stateOf(seed);
  writeScoutData(config, dir, seed, clock);
  const availability = new Map(
    seed.picks.group
      .flatMap((group) => group.items)
      .flatMap((item) =>
        item.availability === undefined
          ? []
          : [[item.key.toLowerCase(), item.availability] as const],
      ),
  );
  return {
    scripts: scriptBook(seed),
    availability: (key) => availability.get(key.toLowerCase()),
    changes: (dir) => state.changes.get(dir) ?? [],
    preview: (dir) => state.previews.get(dir),
  };
}

export interface AfterStart {
  server: RunningServer;
  dataDir: string;
  seed: Seed;
  clock: Clock;
  /** `public_origin` of the config, which the seed's own requests send. */
  origin: string;
  /** A signed-in session cookie for the seed's own requests. */
  signIn: () => Promise<string>;
  /** The cookie of a `usage:push` session of a device with this label. */
  pushSignIn: (label: string) => Promise<string>;
  /** Publishes commands left running after a chat's turn through the scripted relay. */
  setRunningWork: (entries: Record<string, readonly DemoWorkEntry[]>) => Promise<void>;
}

/** Starts what is going on now through Holt's own routes, then dates it back. */
export async function seedAfterStart({
  server,
  dataDir,
  seed,
  clock,
  origin,
  signIn,
  pushSignIn,
  setRunningWork,
}: AfterStart): Promise<void> {
  const cookie = (await signIn()).split(";", 1)[0]!;
  const api: Api = async (method, url, body, as = cookie) => {
    const answer = await server.app.inject({
      method,
      url,
      headers: {
        origin,
        cookie: as,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
    if (answer.statusCode >= 300) {
      throw new Error(`demo seed: ${method} ${url} answered ${answer.statusCode}: ${answer.body}`);
    }
    return answer.json();
  };
  const db = server.db;
  const state = stateOf(seed);

  const projectIds = new Map<string, string>();
  const live: { id: string; shift: number }[] = [];
  const runningWork: Record<string, DemoWorkEntry[]> = {};
  let workPid = 4800;
  for (const project of seed.projects) {
    const made = (await api(
      "POST",
      "/api/projects",
      project.repo === undefined ? { name: project.name } : { repo: project.repo },
    )) as { project: { id: string } };
    projectIds.set(project.name, made.project.id);
    db.prepare("UPDATE projects SET created_at = ? WHERE id = ?").run(
      clock.iso(project.created),
      made.project.id,
    );
  }

  // Before the chats start, so that those going on now were given them.
  const notes: [string, string | undefined][] = [
    ["about", seed.notes.about],
    ["work", seed.notes.work],
    ...seed.projects.map((project): [string, string | undefined] => [
      `project/${projectIds.get(project.name)!}`,
      project.notes,
    ]),
  ];
  for (const [scope, text] of notes) {
    if (text !== undefined) await api("PUT", "/api/context", { scope, text, rev: 0 });
  }

  for (const chat of seed.chats) {
    if (chat.state !== "live") {
      writeEndedChat(db, seed, chat, clock, projectIds);
      continue;
    }
    const projectId = chat.project === undefined ? undefined : projectIds.get(chat.project);
    const choice = { provider: chat.provider, model: chat.model, effort: chat.effort ?? null };
    const made = (await api(
      "POST",
      "/api/sessions",
      chat.pick === undefined
        ? {
            source: "general",
            request_id: randomUUID(),
            ...choice,
            message: chat.turns[0]!.user,
            permission: chat.permission,
            ...(projectId === undefined ? {} : { project_id: projectId }),
          }
        : { key: chat.pick, kind: "chat", ...choice },
    )) as { session: { id: string } };
    const id = made.session.id;
    const row = db.prepare("SELECT dir FROM agent_sessions WHERE id = ?").get(id) as {
      dir: string;
    };
    if (chat.changes.length > 0) state.changes.set(row.dir, chat.changes);
    if (chat.publish !== undefined) {
      state.previews.set(row.dir, {
        branch: chat.publish.branch,
        default_branch: "main",
        base: "main",
        dirty: false,
        dirty_paths: [],
        base_found: true,
        unpushed: true,
        commits: chat.publish.commits,
        authors: [`${seed.owner.name} <${seed.owner.login}@users.noreply.github.com>`],
        diff_stat: diffStat(chat.changes),
        diff: chat.changes.map((change) => change.patch.trimStart()).join(""),
        diff_truncated: false,
      });
    }
    // Started some time ago: the session and what was said in it are dated back together.
    const shift = clock.ms(chat.started) - clock.now;
    db.prepare(
      `UPDATE agent_sessions SET started_at = ?, agent_started_at = ?${chat.pick === undefined ? ", title = ?" : ""} WHERE id = ?`,
    ).run(
      new Date(clock.ms(chat.started)).toISOString(),
      new Date(clock.ms(chat.started) + 1500).toISOString(),
      ...(chat.pick === undefined ? [chat.title] : []),
      id,
    );
    live.push({ id, shift });
    if (chat.running.length > 0) {
      runningWork[id] = chat.running.map((entry) => {
        workPid += 1;
        return {
          id: `${workPid}-${workPid * 100}`,
          started: Math.floor(clock.ms(entry.started) / 1000),
          command: entry.command,
          line: entry.line ?? null,
        };
      });
    }
  }
  await settle(db, live);
  if (Object.keys(runningWork).length > 0) {
    await setRunningWork(runningWork);
  }

  const apps: AppsContext = {
    api,
    db,
    dataDir,
    seed,
    clock,
    pushSession: async (label) => (await pushSignIn(label)).split(";", 1)[0]!,
  };
  // The list first: it takes over those Scout knows, with the pick each one came from.
  await api("GET", "/api/scout/pulls");
  for (const { key, chat, by } of seed.pulls) {
    if (by !== undefined) continue;
    const link = `https://github.com/${key.replace("#", "/pull/")}`;
    await api("POST", "/api/scout/pulls", { link });
    if (chat === undefined) continue;
    const { id } = db.prepare("SELECT id FROM agent_sessions WHERE title = ?").get(chat) as {
      id: string;
    };
    await api("POST", "/api/scout/pulls/chats", { key, session_id: id });
  }
  await seedApplier(apps);
  await seedInbox(apps);
  await seedUsage(apps);
  await seedArena(apps);
  seedHistory(apps);
}
