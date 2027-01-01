/**
 * The sent pull requests Scout follows until they are merged or closed. Which ones is in the
 * database; what GitHub says of them is read in the background and kept in memory with the time
 * it was read. A reading that is too old names no turn: the page says that it does not know.
 * Nothing here writes to GitHub.
 */
import {
  pullKeyOfLink,
  pullKeyParts,
  type IssueResponse,
  type PullDetailResponse,
  type PullDto,
  type PullReviewResponse,
  type PullsResponse,
} from "@holt/shared";
import type { AuditFn } from "../../audit.js";
import type { Db } from "../../db.js";
import { chatStartOf } from "./material.js";
import { reviewOf } from "./review.js";
import { GithubProblem, type PullFiles, type PullReading, type PullSource } from "./reader.js";
import { asksOf, turnOf, type TurnFacts } from "./turn.js";

const INTERVAL_MS = 10 * 60_000;
/** After a round in which GitHub could not be reached. */
const RETRY_MS = 2 * 60_000;
/** Older than this, a reading says nothing about whose turn it is now: two rounds were missed. */
export const STALE_MS = 25 * 60_000;
/** A page that is opened, a check that is asked for and Publish read again after this. */
const OPEN_MAX_AGE_MS = 60_000;
const ASKED_MAX_AGE_MS = 10_000;
/** So many open ones are followed at once. */
const MAX_OPEN = 100;
const MAX_FINISHED_SHOWN = 100;
/** Of so many failed checks GitHub is asked what it noted. */
const MAX_NOTED = 5;

interface Row {
  key: string;
  item_key: string | null;
  state: PullDto["state"];
  title: string;
  finished_at: string | null;
  settled_at: string | null;
}

export interface PullContext {
  actor: string;
  peer: string;
}

/** What Publish needs of a pull request to add commits to it. */
export interface PushTarget {
  key: string;
  repo: string;
  number: number;
  url: string;
  title: string;
  branch: string;
  base: string;
  /** The newest commit GitHub has. */
  head: string;
}

export type PullRefusal = { ok: false; status: 404 | 409 | 422 | 429 | 502; error: string };
/** How old an issue may be that is shown again. */
const ISSUE_MAX_AGE_MS = 60_000;
const MAX_ISSUES = 30;
/** Of the pull requests that are not followed, so many are kept to be shown again. */
const MAX_OTHERS = 10;

export type PullOutcome = { ok: true; pull: PullDto } | PullRefusal;

/** What the scout data has of pull requests. */
export interface ScoutPulls {
  in_flight: readonly Record<string, unknown>[];
  public_prs?: readonly { key: string; title: string; status: string }[] | undefined;
}

export interface PullFollowerOptions {
  db: Db;
  reader: PullSource;
  audit: AuditFn;
  ownerLogin: () => string;
  scout: () => ScoutPulls;
  /** The modes the scout data gives a repository; undefined before a first sync. */
  modes: (repo: string) => readonly unknown[] | undefined;
  /** The repository a session works in. */
  sessionRepo: (id: string) => string | undefined;
  now?: () => number;
  logger?: { warn: (fields: object, message: string) => void };
}

const same = (a: string | null | undefined, b: string): boolean =>
  a != null && b !== "" && a.toLowerCase() === b.toLowerCase();

export class PullFollower {
  private readonly readings = new Map<string, PullReading>();
  private readonly problems = new Map<string, string>();
  private readonly issues = new Map<string, IssueResponse>();
  /** Those that are only looked at or reviewed. Nothing of them is stored. */
  private readonly others = new Map<string, PullReading>();
  /** The code of the pull request that was opened last: it can be large. */
  private code: { key: string; version: string; files: PullFiles } | undefined;
  /** What GitHub noted about the failed checks of the same one. */
  private noted: { of: string; notes: ReadonlyMap<string, string> } | undefined;
  /** Serialized priority queue: interactive requests jump ahead of background refreshes. */
  private readonly interactiveQueue: (() => void)[] = [];
  private readonly backgroundQueue: (() => void)[] = [];
  private runningTask = false;
  private idleWaiters: (() => void)[] = [];
  private adoptedScout: { ref: ScoutPulls; inFlightLen: number; publicPrsLen: number } | undefined;
  private pausedUntil = 0;
  private timer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(private readonly options: PullFollowerOptions) {}

  start(): void {
    void this.loop();
  }

  async stop(): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    this.options.reader.close();
    if (this.runningTask || this.interactiveQueue.length > 0 || this.backgroundQueue.length > 0) {
      await new Promise<void>((resolve) => {
        this.idleWaiters.push(resolve);
      });
    }
  }

  private async loop(): Promise<void> {
    let failed = true;
    try {
      failed = await this.round();
    } catch (error) {
      this.options.logger?.warn({ err: error }, "the pull requests could not be checked");
    }
    if (this.closed) return;
    this.timer = setTimeout(() => void this.loop(), failed ? RETRY_MS : INTERVAL_MS);
    this.timer.unref();
  }

  /** Reads every open one once. True when GitHub could not be asked about one of them. */
  async round(): Promise<boolean> {
    this.adopt(true);
    let failed = false;
    for (const { key } of this.rows("state = 'open'")) {
      if (this.closed) break;
      const problem = await this.refresh(key, INTERVAL_MS / 2, "background");
      if (problem?.kind === "limited") return true;
      failed ||= problem?.kind === "failed";
    }
    return failed;
  }

  /** Puts what the scout data has on the list. One the owner took off stays off. */
  private adopt(force = false): void {
    const scout = this.options.scout();
    const inFlightLen = scout.in_flight.length;
    const publicPrsLen = scout.public_prs?.length ?? 0;
    if (
      !force &&
      this.adoptedScout !== undefined &&
      this.adoptedScout.ref === scout &&
      this.adoptedScout.inFlightLen === inFlightLen &&
      this.adoptedScout.publicPrsLen === publicPrsLen
    ) {
      return;
    }
    this.adoptedScout = { ref: scout, inFlightLen, publicPrsLen };
    const { in_flight, public_prs } = scout;
    const insert = this.options.db.prepare(
      "INSERT INTO scout_pulls (key, item_key, state, title, added_at, finished_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (key) DO NOTHING",
    );
    let open = this.rows("state = 'open'").length;
    for (const row of in_flight) {
      if (row["kind"] !== "open_pr" || open >= MAX_OPEN) continue;
      const key = `${String(row["repo"])}#${String(row["number"])}`;
      if (pullKeyParts(key) === undefined) continue;
      const item = typeof row["key"] === "string" && !same(row["key"], key) ? row["key"] : null;
      const title = typeof row["title"] === "string" ? row["title"].slice(0, 300) : "";
      open += insert.run(key, item, "open", title, this.at(), null).changes;
    }
    for (const { key, title, status } of public_prs ?? []) {
      if (status !== "merged" || pullKeyParts(key) === undefined) continue;
      const nowIso = this.at();
      insert.run(key, null, "merged", title.slice(0, 300), nowIso, nowIso);
    }
  }

  list(): PullsResponse {
    this.adopt();
    const listed = [
      ...this.rows("state = 'open' ORDER BY added_at, key"),
      ...this.rows(
        `state <> 'open' ORDER BY coalesce(finished_at, '') DESC, added_at DESC, key LIMIT ${MAX_FINISHED_SHOWN}`,
      ),
    ];
    const chatsByKey = this.chatsForKeys(listed.map((row) => row.key));
    return {
      available: true,
      pulls: listed.map((row) => this.dto(row, chatsByKey.get(row.key) ?? [])),
    };
  }

  private chatsForKeys(keys: readonly string[]): Map<string, string[]> {
    const map = new Map<string, string[]>();
    if (keys.length === 0) return map;
    const marks = keys.map(() => "?").join(", ");
    const rows = this.options.db
      .prepare(
        `SELECT pull_key, session_id FROM scout_pull_chats WHERE pull_key IN (${marks}) ORDER BY rowid DESC`,
      )
      .all(...keys) as { pull_key: string; session_id: string }[];
    for (const { pull_key, session_id } of rows) {
      let list = map.get(pull_key);
      if (list === undefined) {
        list = [];
        map.set(pull_key, list);
      }
      list.push(session_id);
    }
    return map;
  }

  /** Throws a `GithubProblem` for one that is not followed and cannot be read. */
  async detail(key: string): Promise<PullDetailResponse> {
    const existing = this.row(key);
    if (existing === undefined) return this.otherDetail(key);
    if (existing.state === "open" || !this.readings.has(key.toLowerCase())) {
      await this.refresh(key, OPEN_MAX_AGE_MS);
    }
    const row = this.row(key);
    if (row === undefined) return this.otherDetail(key);
    const reading = this.readings.get(key.toLowerCase());
    const files = reading === undefined ? undefined : await this.filesOf(row.key, reading);
    const { repo, number } = pullKeyParts(row.key)!;
    const asks =
      reading === undefined || row.state !== "open"
        ? { open: [], unsure: [] }
        : asksOf(this.factsOf(row, reading));
    return {
      pull: this.dto(row),
      about: reading?.about ?? null,
      messages: reading?.messages ?? [],
      // Of each discussion the last one, as they are in the order of time.
      open: [...new Map(asks.open.map(({ id, code }) => [code?.thread ?? id, id])).values()],
      messages_cut: reading?.messagesCut ?? false,
      files: files?.files ?? null,
      files_cut: files?.cut ?? false,
      followed: true,
      commit: reading?.head.sha ?? null,
      chat:
        reading === undefined || row.state !== "open"
          ? null
          : chatStartOf(
              {
                key: row.key,
                number,
                reading,
                asks,
                files: files?.files ?? [],
                notes: await this.notesOf(row.key, reading),
              },
              this.options.modes(repo),
              this.isOwn(repo),
            ),
    };
  }

  follows(key: string): boolean {
    return this.row(key) !== undefined;
  }

  /** What a chat that reviews it is given. Throws a `GithubProblem`. */
  async review(key: string): Promise<PullReviewResponse> {
    const reading = await this.other(key);
    const { repo, number } = pullKeyParts(key)!;
    if (reading.state !== "open") {
      throw new GithubProblem(
        "missing",
        `Pull request #${number} is ${reading.state} already, so there is nothing to review.`,
      );
    }
    const files = await this.filesOf(key, reading);
    return reviewOf(key, number, reading, files, this.options.modes(repo), {
      opened: same(reading.author, this.options.ownerLogin()),
      project: this.isOwn(repo),
    });
  }

  private async otherDetail(key: string): Promise<PullDetailResponse> {
    const reading = await this.other(key);
    const files = await this.filesOf(key, reading);
    const { repo, number } = pullKeyParts(key)!;
    return {
      pull: {
        key,
        repo,
        number,
        url: urlOf(key),
        title: reading.title,
        item_key: null,
        state: reading.state,
        finished_at: reading.finishedAt,
        turn: null,
        reason: "",
        since: null,
        checked_at: reading.readAt,
        problem: null,
        can_settle: false,
        chats: [],
      },
      about: reading.about,
      messages: reading.messages,
      open: [],
      messages_cut: reading.messagesCut,
      files: files?.files ?? null,
      files_cut: files?.cut ?? false,
      followed: false,
      commit: reading.head.sha,
      chat: null,
    };
  }

  /** A pull request as GitHub has it now, followed or not. */
  private other(key: string): Promise<PullReading> {
    const slot = key.toLowerCase();
    return this.inTurn(async () => {
      const kept = this.others.get(slot);
      if (kept !== undefined && this.now() - Date.parse(kept.readAt) < OPEN_MAX_AGE_MS) return kept;
      const reading = await this.ask(key);
      this.others.delete(slot);
      this.others.set(slot, reading);
      const oldest = this.others.keys().next();
      if (this.others.size > MAX_OTHERS && oldest.done !== true) {
        this.others.delete(oldest.value);
        if (this.row(oldest.value) === undefined) this.options.reader.forget(oldest.value);
      }
      return reading;
    });
  }

  /** An issue's text for the owner to read beside the work. Throws a `GithubProblem`. */
  async issue(key: string): Promise<IssueResponse> {
    const slot = key.toLowerCase();
    const kept = this.issues.get(slot);
    if (kept !== undefined && this.now() - Date.parse(kept.read_at) < ISSUE_MAX_AGE_MS) return kept;
    if (this.options.reader.issue === undefined) {
      throw new GithubProblem("failed", "Issues cannot be read here.");
    }
    if (this.now() < this.pausedUntil) {
      if (kept !== undefined) return kept;
      throw new GithubProblem(
        "limited",
        "GitHub asked Holt to wait before it asks again.",
        this.pausedUntil,
      );
    }
    try {
      const read = await this.options.reader.issue(key);
      this.issues.delete(slot);
      this.issues.set(slot, read);
      const oldest = this.issues.keys().next();
      if (this.issues.size > MAX_ISSUES && oldest.done !== true) this.issues.delete(oldest.value);
      return read;
    } catch (error) {
      if (error instanceof GithubProblem && error.until !== null) {
        this.pausedUntil = Math.max(this.pausedUntil, error.until);
      }
      if (kept !== undefined && error instanceof GithubProblem && error.kind !== "missing") {
        return kept;
      }
      throw error;
    }
  }

  /** Follows the pull request behind a link, which has to be the owner's own. */
  async follow(link: string, context: PullContext): Promise<PullOutcome> {
    const key = pullKeyOfLink(link.trim());
    if (key === undefined) {
      return this.refuse(
        422,
        "Paste the link of a pull request, such as https://github.com/owner/project/pull/12.",
        context,
      );
    }
    const login = this.options.ownerLogin();
    if (login === "") {
      return this.refuse(
        409,
        "Holt does not know your GitHub name until Scout has synced once. Try again after that.",
        context,
      );
    }
    if (this.row(key)?.state !== "open" && this.rows("state = 'open'").length >= MAX_OPEN) {
      return this.refuse(409, `Holt follows at most ${MAX_OPEN} open pull requests.`, context);
    }
    let reading: PullReading;
    try {
      reading = await this.inTurn(() => this.ask(key));
    } catch (error) {
      if (!(error instanceof GithubProblem)) throw error;
      return this.refuse(
        error.kind === "failed" ? 502 : error.kind === "limited" ? 429 : 404,
        error.message,
        context,
      );
    }
    if (!same(reading.author, login)) {
      this.options.reader.forget(key);
      return this.refuse(
        409,
        `${reading.author === null ? "Somebody else" : `@${reading.author}`} opened this pull request. Holt follows only your own.`,
        context,
      );
    }
    this.put(key, null);
    this.keep(key, reading);
    this.record("scout.pull_follow", key, context);
    return { ok: true, pull: this.dto(this.row(key)!) };
  }

  /** Follows one that Publish has just opened from a chat, or reads it again after a push. */
  published(key: string, itemKey: string | null, sessionId: string): void {
    if (pullKeyParts(key) === undefined) return;
    this.put(key, itemKey);
    this.addChat(key, sessionId);
    void this.refresh(key, 0).catch((error: unknown) => {
      this.options.logger?.warn({ err: error }, "a pull request could not be checked");
    });
  }

  unfollow(key: string, context: PullContext): boolean {
    const removed = this.options.db
      .prepare("UPDATE scout_pulls SET removed_at = ? WHERE key = ? AND removed_at IS NULL")
      .run(this.at(), key).changes;
    if (removed === 0) return false;
    this.drop(key);
    this.record("scout.pull_unfollow", key, context);
    return true;
  }

  /** Nothing written until `seenAt`, which the owner has read, needs an answer. */
  settle(key: string, seenAt: string, context: PullContext): PullOutcome {
    const row = this.row(key);
    if (row === undefined) return this.refuse(404, NOT_FOLLOWED, context);
    const seenMs = Date.parse(seenAt);
    const reading = this.readings.get(key.toLowerCase());
    const boundedSeenMs = Math.min(seenMs, this.now());
    // When settling the exact reading currently shown, include every message in that reading
    // so slight GitHub/host clock skew or in-flight comments cannot turn Settle into a no-op.
    const latestInShownReading =
      reading !== undefined && reading.readAt === seenAt
        ? reading.messages
            .map((m) => Date.parse(m.at))
            .filter((ms) => Number.isFinite(ms))
            .reduce((best, ms) => (ms > best ? ms : best), -Infinity)
        : -Infinity;
    const at = Math.max(boundedSeenMs, latestInShownReading);
    this.options.db
      .prepare("UPDATE scout_pulls SET settled_at = max(coalesce(settled_at, ''), ?) WHERE key = ?")
      .run(new Date(at).toISOString(), key);
    this.record("scout.pull_settle", key, context);
    return { ok: true, pull: this.dto(this.row(key)!) };
  }

  async check(key: string): Promise<PullOutcome> {
    if (this.row(key) === undefined) return { ok: false, status: 404, error: NOT_FOLLOWED };
    await this.refresh(key, ASKED_MAX_AGE_MS);
    const row = this.row(key);
    return row === undefined
      ? { ok: false, status: 404, error: NOT_FOLLOWED }
      : { ok: true, pull: this.dto(row) };
  }

  /** Remembers that a chat is about a pull request of the repository it works in. */
  linkChat(key: string, sessionId: string, context: PullContext): PullOutcome {
    const row = this.row(key);
    if (row === undefined) return this.refuse(404, NOT_FOLLOWED, context);
    if (!same(this.options.sessionRepo(sessionId), pullKeyParts(key)!.repo)) {
      return this.refuse(409, "That chat works in another project.", context);
    }
    this.addChat(row.key, sessionId);
    this.record("scout.pull_chat", row.key, context, { session_id: sessionId });
    return { ok: true, pull: this.dto(row) };
  }

  /** The pull request a chat was begun for. */
  keyOfChat(sessionId: string): string | undefined {
    const row = this.options.db
      .prepare("SELECT pull_key FROM scout_pull_chats WHERE session_id = ?")
      .get(sessionId) as { pull_key: string } | undefined;
    return row?.pull_key;
  }

  /** The base branch of a chat's linked pull request, when known. */
  async baseOfChat(sessionId: string): Promise<string | null> {
    const key = this.keyOfChat(sessionId);
    if (key === undefined || this.row(key) === undefined) return null;
    const slot = key.toLowerCase();
    let reading = this.readings.get(slot);
    if (reading === undefined) {
      await this.refresh(key, OPEN_MAX_AGE_MS);
      reading = this.readings.get(slot);
    }
    return reading?.base.ref ?? null;
  }

  /**
   * The open pull request that `branch` of a session's clone belongs to, for Publish. Undefined
   * when there is none; a string says why a push must not go on.
   */
  async pushTarget(
    sessionId: string,
    repo: string,
    itemKey: string | null,
    branch: string | null,
  ): Promise<PushTarget | string | undefined> {
    const linked = this.keyOfChat(sessionId);
    const candidates = this.rows("state = 'open'").filter(({ key }) =>
      same(pullKeyParts(key)?.repo, repo),
    );
    // Also one that is closed by now: the owner is told so.
    const about = linked === undefined ? undefined : this.row(linked);
    if (about !== undefined && !candidates.some(({ key }) => same(key, about.key))) {
      candidates.push(about);
    }
    let blocker: string | undefined;
    for (const { key, item_key } of candidates) {
      const mine = same(key, linked ?? "") || (itemKey !== null && same(item_key, itemKey));
      const problem = await this.refresh(key, OPEN_MAX_AGE_MS);
      const reading = this.readings.get(key.toLowerCase());
      const { number } = pullKeyParts(key)!;
      if (problem !== undefined || reading === undefined) {
        // The branch may be that of another one of the project: not knowing is no reason to go on,
        // unless GitHub says that there is no such pull request.
        if (!mine && problem?.kind === "missing") continue;
        blocker = `Pull request #${number} could not be checked: ${problem?.message ?? "GitHub has not answered."}`;
        continue;
      }
      if (reading.state !== "open") {
        // A new branch of the same chat may become a pull request of its own.
        if (reading.head.ref === branch)
          blocker = `Pull request #${number} is ${reading.state} already.`;
        continue;
      }
      if (reading.head.ref !== branch) {
        if (mine) {
          blocker = `This chat is about pull request #${number}. Switch to its branch, ${reading.head.ref}, first.`;
        }
        continue;
      }
      const owner = this.options.ownerLogin();
      const fork = `${owner}/${repo.slice(repo.indexOf("/") + 1)}`;
      const headRepo = reading.head.repo;
      const headOwner =
        headRepo !== null && headRepo.includes("/")
          ? headRepo.slice(0, headRepo.indexOf("/"))
          : null;
      if (!same(headOwner, owner)) {
        return `The branch of pull request #${number} is not in your fork ${fork}, so Holt cannot push to it.`;
      }
      return {
        key,
        repo,
        number,
        url: urlOf(key),
        title: reading.title,
        branch: reading.head.ref,
        base: reading.base.ref,
        head: reading.head.sha,
      };
    }
    return blocker;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private at(): string {
    return new Date(this.now()).toISOString();
  }

  private isOwn(repo: string): boolean {
    return same(repo.slice(0, repo.indexOf("/")), this.options.ownerLogin());
  }

  private rows(where: string): Row[] {
    return this.options.db
      .prepare(
        `SELECT key, item_key, state, title, finished_at, settled_at FROM scout_pulls WHERE removed_at IS NULL AND ${where}`,
      )
      .all() as Row[];
  }

  private row(key: string): Row | undefined {
    return this.options.db
      .prepare(
        "SELECT key, item_key, state, title, finished_at, settled_at FROM scout_pulls WHERE key = ? AND removed_at IS NULL",
      )
      .get(key) as Row | undefined;
  }

  /** Puts one on the list, also after it was taken off or was closed. */
  private put(key: string, itemKey: string | null): void {
    this.options.db
      .prepare(
        "INSERT INTO scout_pulls (key, item_key, added_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET state = 'open', finished_at = NULL, removed_at = NULL, item_key = coalesce(excluded.item_key, item_key)",
      )
      .run(key, itemKey, this.at());
  }

  private addChat(key: string, sessionId: string): void {
    this.options.db
      .prepare(
        "INSERT INTO scout_pull_chats (session_id, pull_key) VALUES (?, ?) ON CONFLICT (session_id) DO UPDATE SET pull_key = excluded.pull_key",
      )
      .run(sessionId, key);
  }

  private inTurn<T>(
    work: () => Promise<T>,
    priority: "interactive" | "background" = "interactive",
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const run = () => {
        this.runningTask = true;
        Promise.resolve()
          .then(work)
          .then(resolve, reject)
          .finally(() => {
            this.runningTask = false;
            this.drainQueue();
          });
      };
      if (!this.runningTask) {
        run();
      } else if (priority === "interactive") {
        this.interactiveQueue.push(run);
      } else {
        this.backgroundQueue.push(run);
      }
    });
  }

  private drainQueue(): void {
    const next = this.interactiveQueue.shift() ?? this.backgroundQueue.shift();
    if (next !== undefined) {
      next();
      return;
    }
    if (this.idleWaiters.length > 0) {
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      for (const wake of waiters) wake();
    }
  }

  private async ask(key: string): Promise<PullReading> {
    if (this.now() < this.pausedUntil) {
      throw new GithubProblem(
        "limited",
        "GitHub asked Holt to wait before it asks again.",
        this.pausedUntil,
      );
    }
    try {
      return await this.options.reader.read(key);
    } catch (error) {
      if (error instanceof GithubProblem && error.until !== null) this.pausedUntil = error.until;
      throw error;
    }
  }

  /** Reads one again unless its reading is younger than `maxAgeMs`. Returns why it could not. */
  private refresh(
    key: string,
    maxAgeMs: number,
    priority: "interactive" | "background" = "interactive",
  ): Promise<GithubProblem | undefined> {
    const slot = key.toLowerCase();
    return this.inTurn(async () => {
      const known = this.readings.get(slot);
      if (
        known !== undefined &&
        !this.problems.has(slot) &&
        this.now() - Date.parse(known.readAt) < maxAgeMs
      ) {
        return undefined;
      }
      try {
        const reading = await this.ask(key);
        // It may have been taken off the list while GitHub was asked.
        if (this.row(key) !== undefined) this.keep(key, reading);
        return undefined;
      } catch (error) {
        if (!(error instanceof GithubProblem)) throw error;
        this.problems.set(slot, error.message);
        return error;
      }
    }, priority);
  }

  private keep(key: string, reading: PullReading): void {
    const slot = key.toLowerCase();
    this.readings.set(slot, reading);
    this.problems.delete(slot);
    if (reading.state !== "open") this.options.reader.forget(key);
    this.options.db
      .prepare("UPDATE scout_pulls SET state = ?, title = ?, finished_at = ? WHERE key = ?")
      .run(reading.state, reading.title, reading.finishedAt, key);
  }

  private drop(key: string): void {
    const slot = key.toLowerCase();
    this.readings.delete(slot);
    this.problems.delete(slot);
    if (this.code?.key === slot) this.code = undefined;
    this.options.reader.forget(key);
  }

  private async filesOf(key: string, reading: PullReading): Promise<PullFiles | undefined> {
    const slot = key.toLowerCase();
    const version = `${reading.head.sha} ${reading.base.sha}`;
    if (this.code?.key === slot && this.code.version === version) return this.code.files;
    if (this.now() < this.pausedUntil) return undefined;
    try {
      const files = await this.options.reader.files(key);
      this.code = { key: slot, version, files };
      return files;
    } catch (error) {
      if (!(error instanceof GithubProblem)) throw error;
      if (error.until !== null) this.pausedUntil = error.until;
      return undefined;
    }
  }

  private async notesOf(key: string, reading: PullReading): Promise<ReadonlyMap<string, string>> {
    const { reader } = this.options;
    const checks = reading.failed.slice(0, MAX_NOTED);
    const of = JSON.stringify([key, ...checks.map(({ name, run }) => [name, run])]);
    if (this.noted?.of === of) return this.noted.notes;
    const notes = new Map<string, string>();
    if (reader.notesOn === undefined || this.now() < this.pausedUntil) return notes;
    try {
      for (const check of checks) notes.set(check.name, await reader.notesOn(key, check));
      this.noted = { of, notes };
    } catch (error) {
      if (!(error instanceof GithubProblem)) throw error;
      if (error.until !== null) this.pausedUntil = error.until;
    }
    return notes;
  }

  private factsOf(row: Row, reading: PullReading): TurnFacts {
    return {
      draft: reading.draft,
      conflict: reading.conflict,
      base: reading.base.ref,
      own: this.isOwn(pullKeyParts(row.key)!.repo),
      failing: reading.failed.map(({ name }) => name),
      running: reading.running,
      messages: reading.messages,
      waiting: reading.about.reviewers.flatMap(({ login, state }) =>
        login !== null && state === "waiting" ? [login] : [],
      ),
      committedAt: reading.committedAt,
      settledAt: row.settled_at,
    };
  }

  private dto(row: Row, prefetchedChats?: string[]): PullDto {
    const { repo, number } = pullKeyParts(row.key)!;
    const slot = row.key.toLowerCase();
    const reading = this.readings.get(slot);
    const problem = this.problems.get(slot) ?? null;
    const chats =
      prefetchedChats ??
      (this.options.db
        .prepare("SELECT session_id FROM scout_pull_chats WHERE pull_key = ? ORDER BY rowid DESC")
        .pluck()
        .all(row.key) as string[]);
    const base = {
      key: row.key,
      repo,
      number,
      url: urlOf(row.key),
      title: row.title === "" ? row.key : row.title,
      item_key: row.item_key,
      state: row.state,
      finished_at: row.finished_at,
      checked_at: reading?.readAt ?? null,
      problem,
      chats,
    };
    const without = { since: null, can_settle: false };
    if (row.state !== "open") {
      return {
        ...base,
        ...without,
        problem: null,
        turn: null,
        reason: row.state === "merged" ? "Merged." : "Closed without being merged.",
      };
    }
    if (reading === undefined) {
      return {
        ...base,
        ...without,
        turn: "unknown",
        reason: problem ?? "Holt has not checked it yet.",
      };
    }
    if (this.now() - Date.parse(reading.readAt) >= STALE_MS) {
      return {
        ...base,
        ...without,
        turn: "unknown",
        reason: problem ?? "The last check is too long ago to say whose turn it is.",
      };
    }
    const { turn, reason, since, asked } = turnOf(this.factsOf(row, reading));
    return { ...base, turn, reason, since, can_settle: asked };
  }

  private refuse(status: PullRefusal["status"], error: string, context: PullContext): PullRefusal {
    this.options.audit({
      ...context,
      action: "scout.pull_refused",
      result: status === 502 ? "error" : "refused",
      detail: { status },
    });
    return { ok: false, status, error };
  }

  private record(
    action: "scout.pull_follow" | "scout.pull_unfollow" | "scout.pull_settle" | "scout.pull_chat",
    key: string,
    context: PullContext,
    detail: Record<string, string> = {},
  ): void {
    this.options.audit({ ...context, action, target: key, result: "ok", detail });
  }
}

const NOT_FOLLOWED = "Holt does not follow this pull request.";

function urlOf(key: string): string {
  const { repo, number } = pullKeyParts(key)!;
  return `https://github.com/${repo}/pull/${number}`;
}
