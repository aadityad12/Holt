import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, rename, rm, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  isValidScoutSlug,
  type InboxItem,
  type PublicPr,
  type ScoutSchemaState,
  type ScoutSummaryResponse,
  type ScoutSyncStatus,
} from "@holt/shared";
import type { ScoutSource } from "../config.js";
import { canonicalItemKey } from "../dispatch/contract.js";
import { scoutEvaluationSnapshot, type EvaluationScoutSnapshot } from "../eval/scout.js";
import { redactText } from "../redact.js";
import { MAX_DASHBOARD_BYTES, readBoundedFile, readDashboardFile } from "./dashboard-file.js";
import { runGit, type GitRunner } from "./git.js";
import { readBriefingExtras, type BriefingExtras } from "./item-extras.js";
import {
  LAST_GOOD_FILE,
  readLastGood,
  writeLastGood,
  type AcceptedFile,
  type LastGood,
} from "./last-good.js";
import { scheduleTimer, type Schedule } from "./schedule.js";
import {
  buildSummary,
  canSerialize,
  emptySummary,
  itemsBySlug,
  publicPrsOf,
  withSync,
  type SummaryBody,
} from "./summary.js";

/** The read-only copy, under `data_dir`. */
export const DATA_REPO_DIR = "data-repo";
/** Where a clone is made before it replaces the copy, under `data_dir`. */
export const STAGING_DIR = "data-repo.new";
/** Where the copy waits while a clone takes its place, under `data_dir`. */
export const OLD_DIR = "data-repo.old";

/** Gives git the `github-read` credential, and nothing else (deploy/bin/holt-askpass). */
export const DEFAULT_ASKPASS = "/usr/local/libexec/holt/holt-askpass";

export const GIT_TIMEOUT_MS = 60_000;
/** `POST /api/sync` starts at most one sync in this long. */
export const SYNC_COOLDOWN_MS = 10_000;
/** After this many failures in a row the periodic sync slows to BACKOFF_MS. */
export const BACKOFF_AFTER_FAILURES = 5;
export const BACKOFF_MS = 600_000;
/** After this many failures in a row a failed fetch also tries a fresh clone. */
export const RECLONE_AFTER_FAILURES = 2;

const MAX_ERROR_CHARS = 500;
const UNSERVABLE_ERROR = "dashboard.json is invalid: nested too deeply to serve";

/** Settings every git command gets. */
const GIT_SETTINGS = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "submodule.recurse=false",
  // Only the askpass helper gives a credential, and only to the URL asked for.
  "credential.helper=",
  "http.followRedirects=false",
  // Maintenance stays in the foreground, inside the timeout and the process group.
  "gc.autoDetach=false",
  "maintenance.autoDetach=false",
];
/** With the GitHub URL, git may use https and nothing else. */
const HTTPS_ONLY = ["protocol.allow=never", "protocol.https.allow=always"];

/** True when a sync of this or an earlier run left scout data under `data_dir`. */
export function hasScoutData(dataDir: string): boolean {
  return [LAST_GOOD_FILE, DATA_REPO_DIR, OLD_DIR].some((name) => existsSync(join(dataDir, name)));
}

export interface ScoutSyncOptions {
  /** From `scoutSource`. Undefined: nothing is synced, and what is on disk is only served. */
  config: ScoutSource | undefined;
  dataDir: string;
  /** Only `PATH` and `CREDENTIALS_DIRECTORY` are passed on to git. */
  env?: NodeJS.ProcessEnv;
  /** Tests only: a local repository instead of GitHub. */
  remoteUrl?: string;
  askpass?: string;
  gitTimeoutMs?: number;
  runGit?: GitRunner;
  now?: () => number;
  onEvaluationSync?: (snapshot: EvaluationScoutSnapshot) => void;
  schedule?: Schedule;
  logger?: { warn: (fields: object, message: string) => void };
}

export type ApiSyncOutcome =
  | { limited: false; sync: ScoutSyncStatus }
  | { limited: true; retryAfterSeconds: number; sync: ScoutSyncStatus };

/** One pull request in the synced dashboard. */
export interface ScoutPullRequest {
  repo: string;
  number: number;
  status: string;
  branch: string | null;
  /** The item an `in_flight` row is filed under. */
  key?: string;
}

interface Snapshot {
  commit: string;
  summary: SummaryBody;
  items: ReadonlyMap<string, InboxItem>;
  pullRequests: readonly ScoutPullRequest[];
  /** What the data says of the mode of each repository, by its name in lower case. */
  modes: ReadonlyMap<string, readonly unknown[]>;
  /** Public-page rows by the act key and by its canonical spelling. */
  publicByKey: ReadonlyMap<string, PublicPr>;
}

/** A commit whose `dashboard.json` cannot be used. A commit never changes. */
interface Rejection {
  commit: string;
  schema: ScoutSchemaState;
  error: string;
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // Redact before cutting, so a cut cannot hide a token from the redactor.
  return redactText(message).slice(0, MAX_ERROR_CHARS);
}

/** The snapshot of `data`, or undefined when it could not be sent to a client. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function disclosureText(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function pullRequestOf(entry: unknown, status?: string): ScoutPullRequest | undefined {
  if (!isRecord(entry) || typeof entry["repo"] !== "string") {
    return undefined;
  }
  const state = status ?? entry["status"];
  const number = entry["number"];
  if (typeof state !== "string" || typeof number !== "number") {
    return undefined;
  }
  if (!Number.isInteger(number) || number < 0) {
    return undefined;
  }
  const branch = entry["branch"];
  const key = entry["key"];
  return {
    repo: entry["repo"],
    number,
    status: state,
    branch: typeof branch === "string" && branch !== "" ? branch : null,
    ...(typeof key === "string" && key !== "" ? { key } : {}),
  };
}

/**
 * The pull requests on the dashboard: the open ones the scout publishes as
 * `in_flight` rows, and `contributions.prs` where a dashboard has it. Entries
 * that are not pull requests are ignored.
 */
export function pullRequestsOf(data: {
  contributions?: unknown;
  in_flight?: unknown;
}): ScoutPullRequest[] {
  const prs: (ScoutPullRequest | undefined)[] = [];
  const contributions = data.contributions;
  if (isRecord(contributions) && Array.isArray(contributions["prs"])) {
    prs.push(...contributions["prs"].map((entry) => pullRequestOf(entry)));
  }
  if (Array.isArray(data.in_flight)) {
    for (const row of data.in_flight) {
      if (!isRecord(row)) {
        continue;
      }
      const open =
        row["kind"] === "open_pr" ||
        row["status"] === "pr_open" ||
        row["status"] === "waiting_on_you";
      if (open) {
        prs.push(pullRequestOf(row, "open"));
      }
    }
  }
  return prs.filter((pr) => pr !== undefined);
}

function publicIndex(portfolio: unknown): Map<string, PublicPr> {
  const index = new Map<string, PublicPr>();
  for (const pr of publicPrsOf(portfolio)) {
    index.set(pr.key, pr);
    index.set(canonicalItemKey(pr.key), pr);
  }
  return index;
}

/**
 * Every mode the data gives a repository: that of its own policy, and that of
 * each item, from its briefing or else as it was when it was suggested.
 */
export function repoModesOf(data: {
  projects?: { repos?: unknown[] | undefined } | undefined;
  inbox: readonly { items: readonly InboxItem[] }[];
}): Map<string, unknown[]> {
  const modes = new Map<string, unknown[]>();
  const add = (repo: string, mode: unknown): void => {
    const name = repo.toLowerCase();
    const existing = modes.get(name);
    if (existing === undefined) modes.set(name, [mode]);
    else existing.push(mode);
  };
  for (const entry of data.projects?.repos ?? []) {
    if (isRecord(entry) && typeof entry["repo"] === "string") add(entry["repo"], entry["ai_mode"]);
  }
  for (const item of data.inbox.flatMap((group) => group.items)) {
    const briefing = item["briefing"];
    const own = isRecord(briefing) ? briefing["mode"] : undefined;
    add(item.key.slice(0, item.key.indexOf("#")), own ?? item["mode"]);
  }
  return modes;
}

function toSnapshot({ commit, data }: LastGood): Snapshot | undefined {
  const summary = buildSummary(data);
  const items = itemsBySlug(data);
  const pullRequests = pullRequestsOf(data);
  const publicByKey = publicIndex(data.portfolio);
  return canSerialize([summary]) && canSerialize(items.values())
    ? { commit, summary, items, pullRequests, modes: repoModesOf(data), publicByKey }
    : undefined;
}

/** True when anything is at `path`, a dangling symlink included. */
async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isGone(error)) {
      return false;
    }
    throw error;
  }
}

async function isRealDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** True for the errors of a path that is not, or is no longer, there. */
function isGone(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Removes `path` when it is a regular file. */
async function removeFile(path: string): Promise<void> {
  try {
    if ((await lstat(path)).isFile()) {
      await unlink(path);
    }
  } catch (error) {
    if (!isGone(error)) {
      throw error;
    }
  }
}

/** Removes the `*.lock` files below a real directory. No symlink is followed. */
async function removeLocksBelow(directory: string): Promise<void> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isGone(error)) {
      return;
    }
    throw error;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      await removeLocksBelow(path);
    } else if (entry.isFile() && entry.name.endsWith(".lock")) {
      await removeFile(path);
    }
  }
}

/** Lock files an interrupted git leaves behind. Each would fail every later sync. */
async function removeStaleLocks(gitDir: string): Promise<void> {
  const top = ["index.lock", "HEAD.lock", "config.lock", "shallow.lock", "packed-refs.lock"];
  for (const name of top) {
    await removeFile(join(gitDir, name));
  }
  if (await isRealDirectory(join(gitDir, "objects"))) {
    await removeFile(join(gitDir, "objects", "maintenance.lock"));
  }
  const refs = join(gitDir, "refs");
  if (await isRealDirectory(refs)) {
    await removeLocksBelow(refs);
  }
}

/**
 * Keeps a disposable, read-only copy of the scout's data branch and serves its
 * `dashboard.json` from memory.
 *
 * The scout's workflows are the only writers of that branch, so the copy is
 * only ever fetched and reset: never pulled, merged or committed to, and its
 * push URL is disabled. When a sync fails, the last good data stays served,
 * across restarts too (last-good.ts).
 */
export class ScoutSync {
  private readonly dir: string;
  private readonly gitDir: string;
  private readonly stagingDir: string;
  private readonly oldDir: string;
  private readonly url: string;
  private readonly settings: readonly string[];
  private readonly gitEnv: NodeJS.ProcessEnv;
  private readonly git: GitRunner;
  private readonly now: () => number;
  private readonly schedule: Schedule;
  private readonly abort = new AbortController();

  private snapshot: Snapshot | undefined;
  private rejection: Rejection | undefined;
  /** Accepted data that is not saved to disk yet. */
  private unsaved: AcceptedFile | undefined;
  private loading: Promise<void> | undefined;
  private lastOkAt: string | null = null;
  private lastError: string | null = null;
  private schema: ScoutSchemaState = "missing";
  private failures = 0;
  private lastStartedAt: number | undefined;
  private inflight: Promise<ScoutSyncStatus> | undefined;
  private followUp: Promise<ScoutSyncStatus> | undefined;
  private periodic = false;
  private cancelTimer: (() => void) | undefined;
  /** Serializes every change to the copy's work tree with the reads of `withCopy`. */
  private copyChain: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: ScoutSyncOptions) {
    const env = options.env ?? process.env;
    this.dir = resolve(options.dataDir, DATA_REPO_DIR);
    this.gitDir = join(this.dir, ".git");
    this.stagingDir = resolve(options.dataDir, STAGING_DIR);
    this.oldDir = resolve(options.dataDir, OLD_DIR);
    this.url = options.remoteUrl ?? `https://github.com/${options.config?.data_repo ?? ""}.git`;
    this.settings =
      options.remoteUrl === undefined ? [...GIT_SETTINGS, ...HTTPS_ONLY] : GIT_SETTINGS;
    this.gitEnv = {
      GIT_ASKPASS: options.askpass ?? DEFAULT_ASKPASS,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    };
    for (const name of ["PATH", "CREDENTIALS_DIRECTORY"]) {
      const value = env[name];
      if (value !== undefined) {
        this.gitEnv[name] = value;
      }
    }
    this.git = options.runGit ?? runGit;
    this.now = options.now ?? Date.now;
    this.schedule = options.schedule ?? scheduleTimer;
  }

  /** Syncs now, in the background, and then periodically until `stop()`. Not without Scout. */
  start(): void {
    if (this.periodic || this.abort.signal.aborted || this.options.config === undefined) {
      return;
    }
    this.periodic = true;
    void this.syncNow();
  }

  /** Cancels the timer, aborts a running git command and waits for it to end. */
  async stop(): Promise<void> {
    this.periodic = false;
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    this.abort.abort();
    await Promise.all([this.loading, this.inflight]);
  }

  /**
   * Serves what an earlier run left on disk: the saved data, else the copy. No
   * git command here uses the network. Does nothing once data is served, joins
   * a load already running, and never rejects.
   */
  loadCached(): Promise<void> {
    if (this.snapshot !== undefined || this.abort.signal.aborted) {
      return Promise.resolve();
    }
    this.loading ??= this.readCached().finally(() => {
      this.loading = undefined;
    });
    return this.loading;
  }

  /**
   * Runs `read` while no sync changes the copy's files, so what it reads comes
   * from one commit. A reset, a clean or a swap of the copy waits for it, and
   * it waits for those. `read` must not call `withCopy` itself.
   */
  withCopy<T>(read: () => Promise<T>): Promise<T> {
    const run = this.copyChain.then(read, read);
    this.copyChain = run.catch(() => undefined);
    return run;
  }

  /** How long after a sync ends the next periodic one starts. */
  nextDelayMs(): number {
    const interval = (this.options.config?.sync_interval_seconds ?? 0) * 1000;
    return this.failures >= BACKOFF_AFTER_FAILURES ? Math.max(interval, BACKOFF_MS) : interval;
  }

  /**
   * Syncs, or joins the sync already running. No cooldown: for start-up, the
   * timer and the refresh after an action. Never rejects.
   */
  syncNow(): Promise<ScoutSyncStatus> {
    if (this.inflight !== undefined) {
      return this.inflight;
    }
    const { config } = this.options;
    if (this.abort.signal.aborted || config === undefined) {
      return Promise.resolve(this.status());
    }
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    this.lastStartedAt = this.now();
    this.inflight = this.perform(config)
      .then(() => this.status())
      .finally(() => {
        this.inflight = undefined;
        if (this.periodic) {
          this.cancelTimer = this.schedule(() => {
            void this.syncNow();
          }, this.nextDelayMs());
        }
      });
    return this.inflight;
  }

  /**
   * A sync that starts after this call. The one running now may have fetched
   * before the change the caller knows about, so it is waited for and followed
   * by one more, which every call made meanwhile shares. Never rejects.
   */
  syncAfterCurrent(): Promise<ScoutSyncStatus> {
    if (this.inflight === undefined) {
      return this.syncNow();
    }
    this.followUp ??= this.inflight.then(() => {
      this.followUp = undefined;
      return this.syncNow();
    });
    return this.followUp;
  }

  /** `POST /api/sync`: joins a running sync, else at most one start per cooldown. */
  async syncFromApi(): Promise<ApiSyncOutcome> {
    if (this.inflight === undefined && this.lastStartedAt !== undefined) {
      const since = this.now() - this.lastStartedAt;
      // A clock set backwards (since < 0) must not lock the button.
      if (since >= 0 && since < SYNC_COOLDOWN_MS) {
        const retryAfterSeconds = Math.ceil((SYNC_COOLDOWN_MS - since) / 1000);
        return { limited: true, retryAfterSeconds, sync: this.status() };
      }
    }
    return { limited: false, sync: await this.syncNow() };
  }

  status(): ScoutSyncStatus {
    return {
      last_ok_at: this.lastOkAt,
      last_error: this.lastError,
      commit: this.snapshot?.commit ?? null,
      schema: this.schema,
    };
  }

  summary(): ScoutSummaryResponse {
    return withSync(this.snapshot?.summary ?? emptySummary(), this.status());
  }

  /** The full item, from memory. The slug is only ever a map key. */
  item(slug: string): InboxItem | undefined {
    return this.snapshot?.items.get(slug);
  }

  /**
   * The disclosure sentence for this act key. The item's own `disclosure` wins,
   * then `pr.disclosure`, then `briefings/<slug>/pr.json` on disk. The disk
   * read goes through `itemExtras`, which holds `withCopy` for the copy.
   */
  async disclosureFor(key: string): Promise<string | null> {
    const want = canonicalItemKey(key);
    for (const item of this.snapshot?.items.values() ?? []) {
      if (canonicalItemKey(item.key) !== want) {
        continue;
      }
      const onItem = disclosureText(item["disclosure"]);
      if (onItem !== null) {
        return onItem;
      }
      const pr = item["pr"];
      if (isRecord(pr)) {
        const onPr = disclosureText(pr["disclosure"]);
        if (onPr !== null) {
          return onPr;
        }
      }
      if (!isValidScoutSlug(item.slug)) {
        return null;
      }
      const extras = await this.itemExtras(item.slug);
      return disclosureText(extras.pr?.["disclosure"]);
    }
    return null;
  }

  /** The public-page row for this act key, when the portfolio lists the pull request. */
  publicFor(key: string): PublicPr | undefined {
    return (
      this.snapshot?.publicByKey.get(key) ?? this.snapshot?.publicByKey.get(canonicalItemKey(key))
    );
  }

  /**
   * `draft.patch`, `pr.json`, `post.md` and the latest follow-up in the synced
   * briefing folder. Missing files are omitted. Never throws.
   */
  async itemExtras(slug: string): Promise<BriefingExtras> {
    if (!isValidScoutSlug(slug)) {
      return {};
    }
    try {
      return await this.withCopy(() => readBriefingExtras(join(this.dir, "briefings"), slug));
    } catch {
      return {};
    }
  }

  /** The synced pull requests; undefined until a dashboard has been read. */
  pullRequests(): readonly ScoutPullRequest[] | undefined {
    return this.snapshot?.pullRequests;
  }

  /**
   * The modes the data gives a repository; undefined until a dashboard has been
   * read. Without Scout, and with no data left from before, there are none.
   */
  repoModes(repo: string): readonly unknown[] | undefined {
    if (this.snapshot === undefined) {
      return this.options.config === undefined && !hasScoutData(this.options.dataDir)
        ? []
        : undefined;
    }
    return this.snapshot.modes.get(repo.toLowerCase()) ?? [];
  }

  /** The status of the item's own `in_flight` row, such as `submitting`. */
  inFlightStatus(slug: string): string | undefined {
    for (const row of this.snapshot?.summary.in_flight ?? []) {
      if (row["slug"] === slug && row["kind"] === "suggestion") {
        return typeof row["status"] === "string" ? row["status"] : undefined;
      }
    }
    return undefined;
  }

  private evaluationData: EvaluationScoutSnapshot | undefined;
  private evaluationStateCommit: string | undefined;
  private lastEvaluation: string | undefined;

  evaluationSnapshot(): EvaluationScoutSnapshot | undefined {
    return this.evaluationData;
  }

  private async loadEvaluationSnapshot(data: LastGood["data"], commit: string): Promise<void> {
    if (this.options.onEvaluationSync === undefined) return;
    // The cached dashboard may outlive its working copy. Only pair files from the same revision.
    const state = await this.withCopy(async (): Promise<unknown> => {
      if (!(await isRealDirectory(this.dir)) || !(await isRealDirectory(this.gitDir)))
        return undefined;
      if ((await this.head()) !== commit) return undefined;
      this.evaluationStateCommit = commit;
      const file = await readBoundedFile(
        join(this.dir, "state.json"),
        MAX_DASHBOARD_BYTES,
        "state.json",
      );
      if (file.state !== "ok") return undefined;
      return JSON.parse(file.text) as unknown;
    }).catch(() => undefined);
    this.evaluationData = scoutEvaluationSnapshot(data, state);
  }

  private rebuildEvaluations(): void {
    const snapshot = this.evaluationData;
    if (snapshot === undefined || this.options.onEvaluationSync === undefined) return;
    const day = new Date(this.now()).toISOString().slice(0, 10);
    const key = `${this.snapshot?.commit ?? ""}:${day}`;
    if (key === this.lastEvaluation) return;
    try {
      this.options.onEvaluationSync(snapshot);
      this.lastEvaluation = key;
    } catch {
      this.options.logger?.warn({}, "could not rebuild evaluation outcomes");
    }
  }

  private async perform(config: ScoutSource): Promise<void> {
    try {
      // Before any network access, so a restart serves data at once.
      await this.loadCached();
      await this.refreshCopy(config.data_branch);
      const commit = await this.head();
      const error = await this.load(commit);
      if (error === null) {
        this.failures = 0;
        this.lastOkAt = new Date(this.now()).toISOString();
        this.lastError = null;
        this.rebuildEvaluations();
      } else {
        this.fail(error);
      }
    } catch (error) {
      if (this.abort.signal.aborted) {
        // Not a failure of the sync itself, but the data was not refreshed.
        this.lastError = "sync was stopped";
        return;
      }
      this.fail(errorText(error));
    }
  }

  private fail(message: string): void {
    this.failures += 1;
    const redacted = redactText(message).slice(0, MAX_ERROR_CHARS);
    if (redacted !== this.lastError) {
      this.options.logger?.warn({ reason: redacted }, "scout sync failed");
    }
    this.lastError = redacted;
  }

  /**
   * Reads `dashboard.json` at `commit`, unless that commit's data is already
   * served or already rejected. Returns why the data could not be used, or null.
   */
  private async load(commit: string): Promise<string | null> {
    if (
      this.snapshot?.commit !== commit ||
      (this.options.onEvaluationSync !== undefined && this.evaluationStateCommit !== commit)
    ) {
      if (this.rejection?.commit === commit) {
        this.schema = this.rejection.schema;
        return this.rejection.error;
      }
      const read = await readDashboardFile(join(this.dir, "dashboard.json"));
      if (read.state !== "ok") {
        if (read.transient === true) {
          this.schema = read.state;
          return read.error;
        }
        return this.reject({ commit, schema: read.state, error: read.error });
      }
      const snapshot = toSnapshot({ commit, data: read.data });
      if (snapshot === undefined) {
        return this.reject({ commit, schema: "invalid", error: UNSERVABLE_ERROR });
      }
      await this.loadEvaluationSnapshot(read.data, commit);
      this.snapshot = snapshot;
      this.unsaved = { commit, rawJson: read.rawJson };
    }
    this.schema = "ok";
    await this.save();
    return null;
  }

  private reject(rejection: Rejection): string {
    this.rejection = rejection;
    this.schema = rejection.schema;
    return rejection.error;
  }

  /** A failed write does not fail the sync: the next one tries again. */
  private async save(): Promise<void> {
    if (this.unsaved === undefined) {
      return;
    }
    try {
      await writeLastGood(this.options.dataDir, this.unsaved);
      this.unsaved = undefined;
    } catch (error) {
      this.options.logger?.warn(
        { reason: errorText(error) },
        "the last good scout data was not saved",
      );
    }
  }

  private async readCached(): Promise<void> {
    try {
      await this.restoreOldCopy().catch(() => undefined);
      const saved = await readLastGood(this.options.dataDir);
      const snapshot = saved === undefined ? undefined : toSnapshot(saved);
      if (snapshot !== undefined && saved !== undefined) {
        await this.loadEvaluationSnapshot(saved.data, saved.commit);
        this.snapshot = snapshot;
        this.schema = "ok";
        return;
      }
      if (!(await this.hasCopy())) {
        return;
      }
      // Discard local edits first, so what is served is the commit named.
      await this.resetTo("HEAD");
      await this.load(await this.head());
    } catch {
      // The sync that follows reports what is wrong.
    }
  }

  private run(args: readonly string[]): Promise<string> {
    return this.git([...this.settings.flatMap((setting) => ["-c", setting]), ...args], {
      env: this.gitEnv,
      timeoutMs: this.options.gitTimeoutMs ?? GIT_TIMEOUT_MS,
      signal: this.abort.signal,
    });
  }

  /**
   * A command in the copy. The git directory and work tree are named, so git
   * never searches the parent directories for another repository to reset.
   */
  private runInCopy(args: readonly string[]): Promise<string> {
    return this.run([...this.at(this.dir), ...args]);
  }

  private async head(): Promise<string> {
    return (await this.runInCopy(["rev-parse", "--verify", "HEAD"])).trim();
  }

  /** Puts back the copy that a stop between the two renames of a swap left aside. */
  private restoreOldCopy(): Promise<void> {
    return this.withCopy(async () => {
      if (!(await exists(this.dir)) && (await isRealDirectory(this.oldDir))) {
        await rename(this.oldDir, this.dir);
      }
    });
  }

  /** True when there is a clone git can read. Symlinks do not count. */
  private async hasCopy(): Promise<boolean> {
    await this.restoreOldCopy();
    if (!(await isRealDirectory(this.dir)) || !(await isRealDirectory(this.gitDir))) {
      return false;
    }
    try {
      await this.head();
      return true;
    } catch (error) {
      // A stopped command says nothing about the copy.
      if (this.abort.signal.aborted) {
        throw error;
      }
      return false;
    }
  }

  /** The arguments that name the repository in `directory`. */
  private at(directory: string): string[] {
    return ["-C", directory, `--git-dir=${join(directory, ".git")}`, `--work-tree=${directory}`];
  }

  private async setRemote(directory: string): Promise<void> {
    const set = (key: string, value: string) =>
      this.run([...this.at(directory), "config", "--local", "--replace-all", key, value]);
    await set("remote.origin.pushurl", "DISABLED");
    await set("remote.origin.url", this.url);
    await set("remote.origin.tagOpt", "--no-tags");
  }

  /** Fetches the data branch, and only a branch, into FETCH_HEAD. */
  private async fetchBranch(directory: string, branch: string): Promise<void> {
    await this.run([
      ...this.at(directory),
      "fetch",
      "--depth",
      "1",
      "--no-tags",
      "--",
      "origin",
      // The full ref, so a tag of the same name cannot stand in for the branch.
      `refs/heads/${branch}`,
    ]);
  }

  private resetTo(revision: string): Promise<void> {
    return this.withCopy(async () => {
      await removeStaleLocks(this.gitDir);
      await this.runInCopy(["reset", "--hard", revision]);
      await this.runInCopy(["clean", "-fdx"]);
    });
  }

  /**
   * Makes a shallow clone next to the copy and swaps it in only when it is
   * complete, so a failed clone leaves whatever copy there is.
   *
   * Not `git clone --branch`, which takes a tag of that name when there is no
   * such branch.
   */
  private async clone(branch: string): Promise<void> {
    await mkdir(resolve(this.options.dataDir), { recursive: true });
    // rm does not follow symlinks: a link here is removed, not its target.
    await rm(this.stagingDir, { recursive: true, force: true });
    try {
      await this.run(["init", "--quiet", `--initial-branch=${branch}`, "--", this.stagingDir]);
      // Before any network access, so however this ends it cannot be pushed from.
      await this.setRemote(this.stagingDir);
      // The upstream of a clone, so a plain `git push` reaches the disabled URL.
      const set = (key: string, value: string) =>
        this.run([...this.at(this.stagingDir), "config", "--local", key, value]);
      await set(`branch.${branch}.remote`, "origin");
      await set(`branch.${branch}.merge`, `refs/heads/${branch}`);
      await this.fetchBranch(this.stagingDir, branch);
      await this.run([...this.at(this.stagingDir), "reset", "--hard", "FETCH_HEAD"]);
      await this.swapIn();
    } catch (error) {
      await rm(this.stagingDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Replaces the copy with the staged clone. The old copy is moved aside, not
   * removed, until the new one is in place, so one of them is always on disk.
   */
  private swapIn(): Promise<void> {
    return this.withCopy(async () => {
      await rm(this.oldDir, { recursive: true, force: true });
      if (await exists(this.dir)) {
        await rename(this.dir, this.oldDir);
      }
      try {
        await rename(this.stagingDir, this.dir);
      } catch (error) {
        await rename(this.oldDir, this.dir).catch(() => undefined);
        throw error;
      }
      await rm(this.oldDir, { recursive: true, force: true }).catch(() => undefined);
    });
  }

  /** A quick check that git can still read the copy and its commit. */
  private async isIntact(): Promise<boolean> {
    try {
      await this.runInCopy(["rev-parse", "--git-dir"]);
      await this.runInCopy(["rev-parse", "--verify", "HEAD^{commit}"]);
      return true;
    } catch (error) {
      // A stopped command says nothing about the copy.
      if (this.abort.signal.aborted) {
        throw error;
      }
      return false;
    }
  }

  private async refreshCopy(branch: string): Promise<void> {
    if (!(await this.hasCopy())) {
      await this.clone(branch);
      return;
    }
    try {
      await removeStaleLocks(this.gitDir);
      await this.setRemote(this.dir);
    } catch (error) {
      if (this.abort.signal.aborted) {
        throw error;
      }
      // No network is involved, so the copy itself is at fault.
      await this.clone(branch);
      return;
    }
    try {
      await this.fetchBranch(this.dir, branch);
    } catch (error) {
      if (this.abort.signal.aborted) {
        throw error;
      }
      // The remote is the likely fault, so a sound copy gets a few tries. Damage
      // the check cannot see is healed by the clone after repeated failures,
      // which leaves the copy alone unless it succeeds.
      if (this.failures < RECLONE_AFTER_FAILURES && (await this.isIntact())) {
        throw error;
      }
      await this.clone(branch);
      return;
    }
    try {
      await this.resetTo("FETCH_HEAD");
    } catch (error) {
      // A damaged copy cannot be reset. It is disposable: the next sync clones.
      if (!this.abort.signal.aborted) {
        await this.withCopy(() => rm(this.dir, { recursive: true, force: true }));
      }
      throw error;
    }
  }
}
