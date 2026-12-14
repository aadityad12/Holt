/**
 * Agent sessions: each runs in its own tmux session as the agent user, by the
 * rules of its project's mode.
 *
 *  - `draft` starts at once and may go on after the owner has gone.
 *  - `pair` waits for its first viewer, and is stopped when nobody has watched
 *    it for too long.
 *  - `own` is `pair` with a read-only agent, and is checked for changes in the
 *    clone while it runs.
 *
 * Holt never writes inside a clone and never gives the agent a secret: the
 * agent gets four environment variables and the briefing folder, nothing else.
 */
import { randomBytes } from "node:crypto";
import {
  isSafeIssueKey,
  OWN_CHANGED_BANNER,
  resolveProjectMode,
  slugOfKey,
  type SessionDto,
  type SessionMode,
  type SessionProviderDto,
  type SessionStatus,
  type WorkspaceStatus,
} from "@holt/shared";
import type { AuditFn, AuditResult } from "../audit.js";
import type { HoltConfig } from "../config.js";
import type { Db } from "../db.js";
import { redactText } from "../redact.js";
import type { SessionRegistry } from "../workspaces/active-work.js";
import type { AgentctlRunner } from "../workspaces/agentctl.js";
import type { StartWorkOutcome, StartWorkRequest } from "../workspaces/manager.js";
import { DEFAULT_CONTRIB_DIR } from "../workspaces/repo.js";
import { BriefingError, type BriefingExporter } from "./briefing.js";
import { buildArgv, describeProvider, modeProblem, type Providers } from "./providers.js";
import type { SessionRunner } from "./runner.js";

export type SessionErrorStatus = 400 | 403 | 404 | 409 | 413 | 429 | 500 | 502 | 503;

export type SessionOutcome =
  { ok: true; session: SessionDto } | { ok: false; status: SessionErrorStatus; error: string };

/** Who asked: from the session or the operating system, never from the request. */
export interface SessionContext {
  actor: string;
  peer?: string;
}

interface SessionRow {
  id: string;
  key: string;
  slug: string;
  repo: string;
  mode: SessionMode;
  provider: string;
  tmux_name: string;
  status: SessionStatus;
  dir: string;
  briefing_dir: string;
  started_at: string;
  agent_started_at: string | null;
  ended_at: string | null;
  exit_code: number | null;
  end_reason: string | null;
  started_by: string;
  unattended_since: string | null;
  own_changed: number;
  own_changed_at: string | null;
  initial_workspace_status: string | null;
}

/** What an `own` session compares the clone's state with. */
interface OwnBaseline {
  branch: string | null;
  dirty: boolean;
  unpushed_branches: string[];
}

export interface SessionManagerOptions {
  db: Db;
  runner: SessionRunner;
  /** Prepares the clone and the `pair` dispatch (`WorkspaceManager.startWork`). */
  workspaces: { startWork(request: StartWorkRequest): Promise<StartWorkOutcome> };
  /** Where the work of a project is held. Released when the session ends. */
  registry: SessionRegistry;
  /** The state of a clone, for `own` sessions. */
  agentctl: Pick<AgentctlRunner, "workspaceStatus">;
  /** The synced scout item, by slug. */
  items: { item(slug: string): Record<string, unknown> | undefined };
  exporter: BriefingExporter;
  audit: AuditFn;
  config: HoltConfig["sessions"];
  providers: Providers;
  /** Where the clones are; the agent finds it as `OSS_CONTRIB_DIR`. */
  contribDir?: string;
  now?: () => number;
  /** Called when the last viewer of a running `pair` or `own` session has gone. */
  onUnattended?: (session: SessionDto) => void;
  logger?: { warn: (fields: object, message: string) => void };
}

const ACTIVE = "('pending_attach', 'starting', 'running', 'waiting')";
const MAX_AUDIT_TEXT_CHARS = 140;
const MAX_LISTED_SESSIONS = 200;
const MAX_REASON_CHARS = 300;

function shortText(text: string): string {
  return redactText(text)
    .slice(0, MAX_AUDIT_TEXT_CHARS)
    .replace(/[^\x20-\x7e]/g, "?");
}

function plainReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return redactText(message)
    .replace(/[^\x20-\x7e]/g, "?")
    .slice(0, MAX_REASON_CHARS);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The project's mode as the scout wrote it: on the item, or in its briefing. */
function rawModeOf(item: Record<string, unknown>): unknown {
  if (item["mode"] !== undefined) {
    return item["mode"];
  }
  const briefing = item["briefing"];
  return isRecord(briefing) ? briefing["mode"] : undefined;
}

function baselineOf(status: WorkspaceStatus): OwnBaseline {
  return {
    branch: status.branch,
    dirty: status.dirty,
    unpushed_branches: [...status.unpushed_branches].sort(),
  };
}

function parseBaseline(text: string | null): OwnBaseline | undefined {
  if (text === null) {
    return undefined;
  }
  try {
    const value = JSON.parse(text) as unknown;
    if (
      isRecord(value) &&
      (value["branch"] === null || typeof value["branch"] === "string") &&
      typeof value["dirty"] === "boolean" &&
      Array.isArray(value["unpushed_branches"])
    ) {
      return {
        branch: value["branch"],
        dirty: value["dirty"],
        unpushed_branches: value["unpushed_branches"].map(String).sort(),
      };
    }
  } catch {
    // Treated as no baseline.
  }
  return undefined;
}

export class SessionManager {
  private readonly contribDir: string;
  private readonly now: () => number;
  /** Viewers attached to each session, by session id. */
  private readonly viewers = new Map<string, Set<string>>();
  /** Projects with a start still running, by lower-case name. */
  private readonly starting = new Set<string>();
  /** Agent starts still running, so an attach and a stop wait for them. */
  private readonly launching = new Map<string, Promise<void>>();
  /** When each `own` session was last checked, in milliseconds. */
  private readonly ownChecked = new Map<string, number>();
  private ticking = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly options: SessionManagerOptions) {
    this.contribDir = options.contribDir ?? DEFAULT_CONTRIB_DIR;
    this.now = options.now ?? Date.now;
  }

  // --- queries -------------------------------------------------------------

  list(): SessionDto[] {
    const rows = this.options.db
      .prepare(
        `SELECT * FROM agent_sessions ORDER BY (status IN ${ACTIVE}) DESC, started_at DESC, id LIMIT ?`,
      )
      .all(MAX_LISTED_SESSIONS) as SessionRow[];
    return rows.map((row) => this.toDto(row));
  }

  get(id: string): SessionDto | undefined {
    const row = this.row(id);
    return row === undefined ? undefined : this.toDto(row);
  }

  providers(): SessionProviderDto[] {
    return [...this.options.providers.values()].map(describeProvider);
  }

  get maxSessions(): number {
    return this.options.config.max_sessions;
  }

  /** Sessions that hold a project now, counting starts still running. */
  activeCount(): number {
    const row = this.options.db
      .prepare(`SELECT COUNT(*) AS n FROM agent_sessions WHERE status IN ${ACTIVE}`)
      .get() as { n: number };
    return row.n + this.starting.size;
  }

  // --- start ---------------------------------------------------------------

  /**
   * Starts a session for an item of the scout data. `draft` runs at once; `pair`
   * and `own` wait for a viewer (`attachViewer`).
   */
  async start(
    request: { key: unknown; provider: unknown },
    context: SessionContext,
  ): Promise<SessionOutcome> {
    const { key, provider: providerName } = request;
    if (!isSafeIssueKey(key) || typeof providerName !== "string") {
      return this.refuse(400, "bad key or provider", context, {
        key: typeof key === "string" ? key : "",
      });
    }
    const slug = slugOfKey(key);
    const item = slug === undefined ? undefined : this.options.items.item(slug);
    if (
      slug === undefined ||
      item === undefined ||
      String(item["key"]).toLowerCase() !== key.toLowerCase()
    ) {
      return this.refuse(404, "that item is not in the scout data", context, { key });
    }
    const resolved = resolveProjectMode(rawModeOf(item));
    if (!resolved.ok) {
      return this.refuse(400, resolved.reason, context, { key });
    }
    const { mode } = resolved;
    const provider = this.options.providers.get(providerName);
    if (provider === undefined) {
      return this.refuse(400, "unknown provider", context, { key, mode });
    }
    const problem = modeProblem(provider, mode);
    if (problem !== undefined) {
      return this.refuse(400, problem, context, { key, mode, provider: provider.name });
    }
    const repo = key.slice(0, key.indexOf("#"));
    const slot = repo.toLowerCase();
    const detail = { key, mode, provider: provider.name };
    const active = this.options.db
      .prepare(`SELECT id FROM agent_sessions WHERE repo = ? AND status IN ${ACTIVE}`)
      .get(repo) as { id: string } | undefined;
    if (active !== undefined || this.starting.has(slot)) {
      const held = active === undefined ? "a session is starting" : `session ${active.id}`;
      return this.refuse(409, `${repo} already has an active session: ${held}`, context, detail);
    }
    if (this.activeCount() >= this.options.config.max_sessions) {
      return this.refuse(
        429,
        `${this.options.config.max_sessions} sessions are active already; stop one first`,
        context,
        detail,
      );
    }

    const id = this.newId();
    this.starting.add(slot);
    try {
      const status = item["status"];
      const started = await this.options.workspaces.startWork({
        key,
        repo,
        suggestionStatus: typeof status === "string" ? status : "",
        actor: context.actor,
        ...(context.peer === undefined ? {} : { peer: context.peer }),
        sessionId: id,
      });
      if (!started.ok) {
        return this.refuse(started.status, started.error, context, detail);
      }
      let briefingDir: string;
      try {
        briefingDir = (await this.options.exporter.export(slug)).dir;
      } catch (error) {
        this.options.registry.release(key, id);
        if (error instanceof BriefingError) {
          return this.refuse(error.status, error.message, context, detail);
        }
        throw error;
      }
      const at = new Date(this.now()).toISOString();
      try {
        this.options.db
          .prepare(
            "INSERT INTO agent_sessions (id, key, slug, repo, mode, provider, tmux_name, status, dir, " +
              "briefing_dir, started_at, started_by, initial_workspace_status) " +
              "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            id,
            key,
            slug,
            repo,
            mode,
            provider.name,
            id,
            mode === "draft" ? "starting" : "pending_attach",
            started.workspace.dir,
            briefingDir,
            at,
            context.actor,
            mode === "own" ? JSON.stringify(baselineOf(started.status)) : null,
          );
      } catch (error) {
        this.options.registry.release(key, id);
        if ((error as { code?: unknown }).code === "SQLITE_CONSTRAINT_UNIQUE") {
          return this.refuse(409, `${repo} already has an active session`, context, detail);
        }
        throw error;
      }
    } finally {
      this.starting.delete(slot);
    }

    if (mode === "draft") {
      try {
        await this.launch(id);
      } catch (error) {
        const reason = `the agent could not be started: ${plainReason(error)}`;
        this.finish(id, "ended", "start_failed", null);
        return this.refuse(502, reason, context, detail);
      }
    }
    this.record("session.start", context, "ok", id, { ...detail, session_id: id });
    return { ok: true, session: this.get(id)! };
  }

  /** The agent's process, in its tmux session. Throws when it cannot be started. */
  private launch(id: string): Promise<void> {
    const running = this.launching.get(id);
    if (running !== undefined) {
      return running;
    }
    const work = this.launchNow(id).finally(() => {
      this.launching.delete(id);
    });
    this.launching.set(id, work);
    return work;
  }

  private async launchNow(id: string): Promise<void> {
    const row = this.row(id);
    if (row === undefined) {
      throw new Error("no such session");
    }
    const provider = this.options.providers.get(row.provider);
    if (provider === undefined) {
      throw new Error(`provider ${row.provider} is no longer configured`);
    }
    const problem = modeProblem(provider, row.mode);
    if (problem !== undefined) {
      throw new Error(problem);
    }
    const argv = buildArgv(provider, row.mode, row.key);
    if (row.mode === "own") {
      // What the clone looks like as the agent starts is what changes are measured from.
      try {
        const current = await this.options.agentctl.workspaceStatus(row.repo);
        this.options.db
          .prepare("UPDATE agent_sessions SET initial_workspace_status = ? WHERE id = ?")
          .run(JSON.stringify(baselineOf(current)), id);
      } catch (error) {
        this.options.logger?.warn({ err: error }, "the state of an own clone could not be read");
      }
    }
    this.options.db
      .prepare(
        "UPDATE agent_sessions SET status = 'starting' WHERE id = ? AND status = 'pending_attach'",
      )
      .run(id);
    await this.options.runner.start({
      id,
      dir: row.dir,
      provider: row.provider,
      argv,
      // Nothing else: no Holt secret, and nothing of Holt's own environment.
      env: {
        OSS_CONTRIB_DIR: this.contribDir,
        OSS_BRIEFING_DIR: row.briefing_dir,
        OSS_HOLT_MODE: "1",
        HOLT_SESSION_ID: id,
      },
    });
    const at = new Date(this.now()).toISOString();
    this.options.db
      .prepare(
        "UPDATE agent_sessions SET status = 'running', agent_started_at = ? " +
          "WHERE id = ? AND status = 'starting'",
      )
      .run(at, id);
    this.ownChecked.set(id, this.now());
  }

  // --- viewers -------------------------------------------------------------

  /**
   * A viewer (a terminal in the browser) has attached. The first viewer of a
   * `pair` or `own` session starts its agent. Returns once the agent runs.
   * `viewer` names the connection, so the same one is not counted twice.
   */
  async attachViewer(id: string, viewer: string): Promise<SessionOutcome> {
    const row = this.row(id);
    if (row === undefined) {
      return { ok: false, status: 404, error: "no such session" };
    }
    if (row.status === "exited" || row.status === "ended") {
      return { ok: false, status: 409, error: "the session has ended" };
    }
    let set = this.viewers.get(id);
    if (set === undefined) {
      set = new Set();
      this.viewers.set(id, set);
    }
    set.add(viewer);
    if (row.unattended_since !== null) {
      this.options.db
        .prepare("UPDATE agent_sessions SET unattended_since = NULL WHERE id = ?")
        .run(id);
    }
    if (row.status === "pending_attach" || this.launching.has(id)) {
      try {
        await this.launch(id);
      } catch (error) {
        set.delete(viewer);
        this.finish(id, "ended", "start_failed", null);
        this.record("session.exit", { actor: "system" }, "error", id, {
          key: row.key,
          session_id: id,
          reason: shortText(`the agent could not be started: ${plainReason(error)}`),
        });
        return {
          ok: false,
          status: 502,
          error: `the agent could not be started: ${plainReason(error)}`,
        };
      }
    }
    const current = this.row(id);
    if (current === undefined || current.status === "exited" || current.status === "ended") {
      return { ok: false, status: 409, error: "the session has ended" };
    }
    return { ok: true, session: this.toDto(current) };
  }

  /** A viewer has gone. When it was the last one of a running `pair` or `own`, the session is unattended. */
  detachViewer(id: string, viewer: string): void {
    const set = this.viewers.get(id);
    if (set === undefined || !set.delete(viewer)) {
      return;
    }
    if (set.size > 0) {
      return;
    }
    this.viewers.delete(id);
    this.markUnattended(id);
  }

  private markUnattended(id: string): void {
    const row = this.row(id);
    if (
      row === undefined ||
      row.mode === "draft" ||
      row.unattended_since !== null ||
      !["starting", "running", "waiting"].includes(row.status) ||
      (this.viewers.get(id)?.size ?? 0) > 0
    ) {
      return;
    }
    this.options.db
      .prepare("UPDATE agent_sessions SET unattended_since = ? WHERE id = ?")
      .run(new Date(this.now()).toISOString(), id);
    try {
      this.options.onUnattended?.(this.get(id)!);
    } catch (error) {
      this.options.logger?.warn({ err: error }, "the unattended hook failed");
    }
  }

  // --- stop ----------------------------------------------------------------

  /** Stops a session. Stopping one that has ended changes nothing. */
  async stop(id: string, context: SessionContext, reason = "stopped"): Promise<SessionOutcome> {
    const row = this.row(id);
    if (row === undefined) {
      return { ok: false, status: 404, error: "no such session" };
    }
    if (row.status === "exited" || row.status === "ended") {
      return { ok: true, session: this.toDto(row) };
    }
    // An agent still being started would otherwise outlive the stop.
    await this.launching.get(id)?.catch(() => undefined);
    try {
      await this.options.runner.stop(id);
    } catch (error) {
      const text = plainReason(error);
      this.record("session.stop", context, "error", id, {
        key: row.key,
        session_id: id,
        reason: shortText(text),
      });
      return { ok: false, status: 502, error: text };
    }
    const done = this.finish(id, "ended", reason, null);
    if (done !== undefined) {
      this.record("session.stop", context, "ok", id, {
        key: row.key,
        session_id: id,
        reason,
      });
    }
    return { ok: true, session: this.get(id)! };
  }

  // --- background ----------------------------------------------------------

  /** Starts the periodic checks. Safe to call again. */
  startBackground(): void {
    if (this.timer !== undefined) {
      return;
    }
    this.timer = setInterval(() => {
      void this.tick().catch((error: unknown) => {
        this.options.logger?.warn({ err: error }, "a session check failed");
      });
    }, this.options.config.poll_interval_ms);
    this.timer.unref();
  }

  stopBackground(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /**
   * One round of checks: sessions nobody attached to, unattended sessions that
   * ran out of time, the state of each running session, and the clone of each
   * `own` session. Overlapping calls do nothing.
   */
  async tick(): Promise<void> {
    if (this.ticking) {
      return;
    }
    this.ticking = true;
    try {
      this.expirePending();
      await this.expireUnattended();
      await this.pollStatuses();
      await this.checkOwnClones();
    } finally {
      this.ticking = false;
    }
  }

  private activeRows(...statuses: SessionStatus[]): SessionRow[] {
    const marks = statuses.map(() => "?").join(", ");
    return this.options.db
      .prepare(`SELECT * FROM agent_sessions WHERE status IN (${marks}) ORDER BY started_at, id`)
      .all(...statuses) as SessionRow[];
  }

  /** A `pair` or `own` session nobody attached to is ended, with no agent ever started. */
  private expirePending(): void {
    const limit = this.options.config.pending_attach_timeout_seconds * 1000;
    for (const row of this.activeRows("pending_attach")) {
      if (this.launching.has(row.id) || this.now() - Date.parse(row.started_at) < limit) {
        continue;
      }
      if (this.finish(row.id, "ended", "attach_timeout", null) !== undefined) {
        this.record("session.stop", { actor: "system" }, "ok", row.id, {
          key: row.key,
          session_id: row.id,
          reason: "attach_timeout",
        });
      }
    }
  }

  private async expireUnattended(): Promise<void> {
    const limit = this.options.config.pair_unattended_stop_minutes * 60_000;
    for (const row of this.activeRows("starting", "running", "waiting")) {
      if (
        row.unattended_since === null ||
        (this.viewers.get(row.id)?.size ?? 0) > 0 ||
        this.now() - Date.parse(row.unattended_since) < limit
      ) {
        continue;
      }
      await this.stop(row.id, { actor: "system" }, "unattended");
    }
  }

  private async pollStatuses(): Promise<void> {
    for (const row of this.activeRows("starting", "running", "waiting")) {
      if (this.launching.has(row.id)) {
        continue;
      }
      try {
        this.observe(row, await this.options.runner.status(row.id));
      } catch (error) {
        this.options.logger?.warn({ err: error }, "a session's state could not be read");
      }
    }
  }

  /** Records what tmux says about a session: it runs, or it has exited, or it is gone. */
  private observe(
    row: SessionRow,
    info: { state: "running" | "dead" | "missing"; exit_code: number | null },
  ): void {
    if (info.state === "running") {
      if (row.status === "starting") {
        this.options.db
          .prepare(
            "UPDATE agent_sessions SET status = 'running' WHERE id = ? AND status = 'starting'",
          )
          .run(row.id);
      }
      return;
    }
    const exited = info.state === "dead";
    const done = this.finish(
      row.id,
      exited ? "exited" : "ended",
      exited ? "exited" : "lost",
      exited ? info.exit_code : null,
    );
    if (done !== undefined) {
      this.record("session.exit", { actor: "system" }, "ok", row.id, {
        key: row.key,
        session_id: row.id,
        ...(exited && info.exit_code !== null ? { exit_code: info.exit_code } : {}),
        reason: exited ? "exited" : "lost",
      });
    }
  }

  private async checkOwnClones(): Promise<void> {
    const interval = this.options.config.own_check_interval_ms;
    for (const row of this.activeRows("running", "waiting")) {
      if (row.mode !== "own" || row.own_changed === 1) {
        continue;
      }
      const last = this.ownChecked.get(row.id);
      if (last !== undefined && this.now() - last < interval) {
        continue;
      }
      this.ownChecked.set(row.id, this.now());
      await this.checkOwn(row);
    }
  }

  private async checkOwn(row: SessionRow): Promise<void> {
    let current: WorkspaceStatus;
    try {
      current = await this.options.agentctl.workspaceStatus(row.repo);
    } catch (error) {
      this.options.logger?.warn({ err: error }, "the state of an own clone could not be read");
      return;
    }
    const now = baselineOf(current);
    const before = parseBaseline(row.initial_workspace_status);
    if (before === undefined) {
      this.options.db
        .prepare("UPDATE agent_sessions SET initial_workspace_status = ? WHERE id = ?")
        .run(JSON.stringify(now), row.id);
      return;
    }
    const dirty = now.dirty !== before.dirty;
    const branchChanged = now.branch !== before.branch;
    const unpushedChanged =
      now.unpushed_branches.join("\n") !== before.unpushed_branches.join("\n");
    if (!dirty && !branchChanged && !unpushedChanged) {
      return;
    }
    const at = new Date(this.now()).toISOString();
    const result = this.options.db
      .prepare(
        "UPDATE agent_sessions SET own_changed = 1, own_changed_at = ? WHERE id = ? AND own_changed = 0",
      )
      .run(at, row.id);
    if (result.changes === 1) {
      this.record("session.own_changed", { actor: "system" }, "ok", row.id, {
        key: row.key,
        session_id: row.id,
        dirty: now.dirty,
        branch_changed: branchChanged,
        unpushed_changed: unpushedChanged,
      });
    }
  }

  // --- restart -------------------------------------------------------------

  /**
   * After a restart: matches the sessions the database says are active with the
   * tmux sessions that exist. Running ones stay tracked. Nobody is attached
   * after a restart, so a running `pair` or `own` session counts as unattended
   * from now. Throws when the tmux sessions cannot be listed.
   */
  async recover(): Promise<void> {
    const live = new Map((await this.options.runner.list()).map((info) => [info.name, info]));
    const known = new Set<string>();
    for (const row of this.activeRows("pending_attach", "starting", "running", "waiting")) {
      known.add(row.id);
      if (row.status === "pending_attach") {
        // The wait for a viewer goes on from its first start (see expirePending).
        this.keepReserved(row);
        continue;
      }
      const info = live.get(row.id);
      this.observe(row, info ?? { state: "missing", exit_code: null });
      const after = this.row(row.id);
      if (after !== undefined && after.status === "running") {
        this.keepReserved(after);
        this.markUnattended(row.id);
      }
    }
    for (const name of live.keys()) {
      if (!known.has(name)) {
        this.options.logger?.warn({ session: name }, "a tmux session is not one Holt knows");
      }
    }
  }

  /** Holds the project of a session again, in case the registry lost it. */
  private keepReserved(row: SessionRow): void {
    const work = { id: row.id, key: row.key, repo: row.repo };
    if (this.options.registry.findById(row.id) === undefined) {
      this.options.registry.register(work);
    }
  }

  // --- refusals and records ------------------------------------------------

  /** Refuses a request and records `session.refused`. The reason is safe to show. */
  refuse(
    status: SessionErrorStatus,
    reason: string,
    context: SessionContext,
    detail: { key?: string; mode?: string; provider?: string } = {},
  ): SessionOutcome & { ok: false } {
    this.options.audit({
      actor: context.actor,
      ...(context.peer === undefined ? {} : { peer: context.peer }),
      action: "session.refused",
      target: shortText(detail.key ?? ""),
      result: status >= 500 ? "error" : "refused",
      detail: {
        ...(detail.key === undefined ? {} : { key: shortText(detail.key) }),
        reason: shortText(reason),
        status,
        ...(detail.mode === undefined ? {} : { mode: detail.mode }),
        ...(detail.provider === undefined ? {} : { provider: shortText(detail.provider) }),
      },
    });
    return { ok: false, status, error: reason };
  }

  private record(
    action: "session.start" | "session.stop" | "session.exit" | "session.own_changed",
    context: SessionContext,
    result: AuditResult,
    id: string,
    detail: Readonly<Record<string, unknown>>,
  ): void {
    this.options.audit({
      actor: context.actor,
      ...(context.peer === undefined ? {} : { peer: context.peer }),
      action,
      target: id,
      result,
      detail,
    });
  }

  // --- rows ----------------------------------------------------------------

  private row(id: string): SessionRow | undefined {
    return this.options.db.prepare("SELECT * FROM agent_sessions WHERE id = ?").get(id) as
      SessionRow | undefined;
  }

  private newId(): string {
    for (;;) {
      const id = `holt-${randomBytes(4).toString("hex")}`;
      if (this.row(id) === undefined) {
        return id;
      }
    }
  }

  /**
   * Ends a session that was active, once: the project is free again and nobody
   * is attached. Undefined when it had ended already.
   */
  private finish(
    id: string,
    status: "exited" | "ended",
    reason: string,
    exitCode: number | null,
  ): SessionRow | undefined {
    const row = this.options.db
      .prepare(
        "UPDATE agent_sessions SET status = ?, ended_at = ?, end_reason = ?, exit_code = ?, " +
          `unattended_since = NULL WHERE id = ? AND status IN ${ACTIVE} RETURNING *`,
      )
      .get(status, new Date(this.now()).toISOString(), reason, exitCode, id) as
      SessionRow | undefined;
    if (row === undefined) {
      return undefined;
    }
    this.options.registry.release(row.key, row.id);
    this.viewers.delete(id);
    this.ownChecked.delete(id);
    return row;
  }

  private toDto(row: SessionRow): SessionDto {
    const changed = row.own_changed === 1;
    return {
      id: row.id,
      key: row.key,
      slug: row.slug,
      repo: row.repo,
      mode: row.mode,
      provider: row.provider,
      tmux_name: row.tmux_name,
      status: row.status,
      started_at: row.started_at,
      agent_started_at: row.agent_started_at,
      ended_at: row.ended_at,
      exit_code: row.exit_code,
      end_reason: row.end_reason,
      started_by: row.started_by,
      unattended_since: row.unattended_since,
      own_changed: changed,
      own_changed_at: row.own_changed_at,
      own_banner: changed ? OWN_CHANGED_BANNER : null,
      viewers: this.viewers.get(row.id)?.size ?? 0,
    };
  }
}
