/**
 * Reads a pull request from GitHub's REST API with the `github-read` token, which can read
 * public repositories and nothing else of them. Every request is conditional: an answer that
 * has not changed costs nothing of the hourly limit.
 *
 * What GitHub answers was written by strangers. It leaves this file as plain values with a
 * bounded length: names are checked, addresses are built here, and text stays text.
 */
import { pullKeyParts, type IssueResponse, type PullFile, type PullMessage } from "@holt/shared";
import { z } from "zod";
import { bearerAuthorization, type FetchLike, type Secret } from "../../credentials.js";

const TIMEOUT_MS = 12_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const PER_PAGE = 100;
/** Of a list longer than this, the newest pages are read. */
const MAX_PAGES = 4;
const MAX_BODY_CHARS = 20_000;
const MAX_HUNK_CHARS = 4_000;
const MAX_NAME_CHARS = 100;
const MAX_PATCH_CHARS = 300_000;
const MAX_PATCHES_CHARS = 2_000_000;
/** A commit dated later than this is not believed: its clock was wrong. */
const CLOCK_SKEW_MS = 5 * 60_000;
const MIN_PAUSE_MS = 60_000;
const MAX_PAUSE_MS = 60 * 60_000;

const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}(?:\[bot\])?$/;
/** Accounts that say nothing of being an app, but are named as one: `k8s-ci-robot`. */
const BOT_NAME = /(?:\[bot\]|-bot|-robot)$/i;

export type GithubProblemKind = "missing" | "moved" | "limited" | "failed";

/** Why GitHub gave no answer Holt can use, in words the owner can read. */
export class GithubProblem extends Error {
  constructor(
    readonly kind: GithubProblemKind,
    message: string,
    /** For `limited`: when to ask again. */
    readonly until: number | null = null,
  ) {
    super(message);
  }
}

const user = z.object({ login: z.string(), type: z.string().optional() }).nullable();
const time = z.iso.datetime({ offset: true });
const count = z.number().int().nonnegative();
const side = z.object({
  ref: z.string(),
  sha: z.string().regex(/^[0-9a-f]{40,64}$/),
  repo: z.object({ full_name: z.string() }).nullable(),
});
const pullAnswer = z.object({
  title: z.string(),
  state: z.enum(["open", "closed"]),
  draft: z.boolean().optional(),
  merged_at: time.nullable(),
  closed_at: time.nullable(),
  mergeable: z.boolean().nullable().optional(),
  mergeable_state: z.string().optional(),
  user,
  head: side,
  base: side,
});
const comment = z.object({
  id: z.number().int().positive(),
  user,
  body: z.string().nullable(),
  created_at: time,
});
const review = z.object({
  id: z.number().int().positive(),
  user,
  body: z.string().nullable(),
  state: z.string(),
  submitted_at: time.nullish(),
});
const lineComment = comment.extend({
  path: z.string(),
  line: z.number().int().positive().nullish(),
  side: z.string().nullish(),
  diff_hunk: z.string(),
  in_reply_to_id: z.number().int().positive().nullish(),
  pull_request_review_id: z.number().int().positive().nullish(),
});
const commit = z.object({
  commit: z.object({ committer: z.object({ date: time }).nullable() }),
  author: z.object({ login: z.string().optional() }).nullish(),
});
const checkRuns = z.object({
  check_runs: z.array(
    z.object({
      id: z.number().int().positive().optional(),
      name: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      started_at: z.string().nullable().optional(),
      completed_at: z.string().nullable().optional(),
    }),
  ),
});
const statuses = z.object({
  statuses: z.array(z.object({ context: z.string(), state: z.string() })),
});
const file = z.object({
  filename: z.string(),
  previous_filename: z.string().optional(),
  additions: count,
  deletions: count,
  patch: z.string().optional(),
});

const issue = z.object({
  title: z.string(),
  state: z.enum(["open", "closed"]),
  user,
  body: z.string().nullable(),
  created_at: time,
  labels: z.array(z.union([z.string(), z.object({ name: z.string().nullish() })])),
});
const MAX_LABELS = 20;

const FAILED = new Set(["failure", "timed_out", "startup_failure"]);

type CheckRunItem = z.infer<typeof checkRuns>["check_runs"][number];

function checkRunTimestamp(run: CheckRunItem): number {
  const raw = run.completed_at ?? run.started_at;
  if (raw == null) return -Infinity;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : -Infinity;
}

/** Keeps only the newest check run for each check name across re-triggered suites. */
function latestCheckRuns(items: readonly CheckRunItem[]): CheckRunItem[] {
  const byName = new Map<string, { run: CheckRunItem; index: number }>();
  items.forEach((run, index) => {
    const key = plain(run.name);
    const prior = byName.get(key);
    if (prior === undefined) {
      byName.set(key, { run, index });
      return;
    }
    const nextTs = checkRunTimestamp(run);
    const priorTs = checkRunTimestamp(prior.run);
    const isNewer =
      nextTs !== priorTs
        ? nextTs > priorTs
        : run.id !== undefined && prior.run.id !== undefined && run.id !== prior.run.id
          ? run.id > prior.run.id
          : index > prior.index;
    if (isNewer) byName.set(key, { run, index });
  });
  return [...byName.values()].map(({ run }) => run);
}

/** One pull request as GitHub had it at `readAt`. */
export interface PullReading {
  /** When this reading began: what was written later may not be in it. */
  readAt: string;
  title: string;
  state: "open" | "merged" | "closed";
  finishedAt: string | null;
  author: string | null;
  draft: boolean;
  conflict: boolean;
  head: { ref: string; sha: string; repo: string | null };
  base: { ref: string; sha: string };
  messages: PullMessage[];
  messagesCut: boolean;
  failing: string[];
  running: number;
  committedAt: string | null;
}

export interface PullFiles {
  files: PullFile[];
  cut: boolean;
}

interface Cached {
  etag: string;
  value: unknown;
  last: number;
}

export interface PullReaderOptions {
  credential: Secret;
  /** The owner's GitHub name. */
  ownerLogin: () => string;
  fetchFn?: FetchLike;
  now?: () => number;
}

export type PullSource = Pick<PullReader, "read" | "files" | "forget" | "close"> &
  Partial<Pick<PullReader, "issue">>;

const same = (a: string | null | undefined, b: string): boolean =>
  a != null && b !== "" && a.toLowerCase() === b.toLowerCase();
const loginOf = (of: z.infer<typeof user>): string | null =>
  of !== null && LOGIN.test(of.login) ? of.login : null;
/** A name as one short plain line. */
const plain = (text: string): string =>
  text
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
    .trim()
    .slice(0, MAX_NAME_CHARS) || "a check without a name";

export class PullReader {
  /** The answers of each followed pull request, by path. */
  private readonly cache = new Map<string, Map<string, Cached>>();
  private readonly closing = new AbortController();

  constructor(private readonly options: PullReaderOptions) {}

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** Ends what is being asked, and lets nothing more be asked. */
  close(): void {
    this.closing.abort();
  }

  /** Drops what is kept of a pull request that is no longer followed. */
  forget(key: string): void {
    this.cache.delete(key.toLowerCase());
  }

  /** Throws a `GithubProblem`: half a reading is none, or a missing comment would hide a turn. */
  async read(key: string): Promise<PullReading> {
    const { repo, number } = partsOf(key);
    const startedAt = this.now();
    const root = `/repos/${repo}`;
    const page = `https://github.com/${repo}/pull/${number}`;
    const { value: pull } = await this.get(key, `${root}/pulls/${number}`, pullAnswer);
    for (const path of this.cache.get(key.toLowerCase())?.keys() ?? []) {
      if (path.startsWith(`${root}/commits/`) && !path.includes(pull.head.sha)) {
        this.cache.get(key.toLowerCase())?.delete(path);
      }
    }
    const merged = pull.merged_at !== null;
    const [comments, reviews, lines, commits, runs, contexts] = await Promise.all([
      this.list(key, `${root}/issues/${number}/comments`, z.array(comment), (all) => all),
      this.list(key, `${root}/pulls/${number}/reviews`, z.array(review), (all) => all),
      this.list(key, `${root}/pulls/${number}/comments`, z.array(lineComment), (all) => all),
      this.list(key, `${root}/pulls/${number}/commits`, z.array(commit), (all) => all),
      this.list(
        key,
        `${root}/commits/${pull.head.sha}/check-runs`,
        checkRuns,
        (all) => all.check_runs,
      ),
      this.list(key, `${root}/commits/${pull.head.sha}/status`, statuses, (all) => all.statuses),
    ]);

    const submitted = new Map(reviews.items.map(({ id, submitted_at }) => [id, submitted_at]));
    const messages: PullMessage[] = [
      ...comments.items.map((entry) => ({
        ...this.said(entry, `${page}#issuecomment-${entry.id}`),
        id: `comment-${entry.id}`,
        kind: "comment" as const,
        at: utc(entry.created_at),
        verdict: null,
        code: null,
      })),
      ...reviews.items.flatMap((entry) => {
        const verdict = verdictOf(entry.state);
        // A review that only holds comments on the code says nothing of its own.
        if (entry.submitted_at == null || verdict === undefined) return [];
        if (verdict === "comment" && (entry.body ?? "").trim() === "") return [];
        return [
          {
            ...this.said(entry, `${page}#pullrequestreview-${entry.id}`),
            id: `review-${entry.id}`,
            kind: "review" as const,
            at: utc(entry.submitted_at),
            verdict,
            code: null,
          },
        ];
      }),
      ...lines.items.map((entry) => {
        // Written in a review, it reached the owner when that review was sent.
        const sent = submitted.get(entry.pull_request_review_id ?? 0);
        const written = utc(entry.created_at);
        return {
          ...this.said(entry, `${page}#discussion_r${entry.id}`),
          id: `line-${entry.id}`,
          kind: "line" as const,
          at: sent != null && utc(sent) > written ? utc(sent) : written,
          verdict: null,
          code: {
            path: entry.path,
            line: entry.line ?? null,
            side: entry.side === "LEFT" ? ("old" as const) : ("new" as const),
            hunk: tail(entry.diff_hunk, MAX_HUNK_CHARS),
            thread: `line-${entry.in_reply_to_id ?? entry.id}`,
          },
        };
      }),
    ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

    const owner = this.options.ownerLogin();
    const committed = commits.items
      // A commit whose address GitHub does not know may still be the owner's.
      .filter(({ author }) => author?.login === undefined || same(author.login, owner))
      .map((entry) => Date.parse(entry.commit.committer?.date ?? ""))
      .filter((at) => at <= startedAt + CLOCK_SKEW_MS);
    const dedupedRuns = latestCheckRuns(runs.items);
    return {
      readAt: new Date(startedAt).toISOString(),
      title: pull.title.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").slice(0, 300),
      state: merged ? "merged" : pull.state,
      finishedAt: utcOrNull(pull.merged_at ?? pull.closed_at),
      author: loginOf(pull.user),
      draft: pull.draft === true,
      conflict: pull.mergeable === false && pull.mergeable_state === "dirty",
      head: { ref: pull.head.ref, sha: pull.head.sha, repo: pull.head.repo?.full_name ?? null },
      base: { ref: pull.base.ref, sha: pull.base.sha },
      messages,
      messagesCut: comments.cut || reviews.cut || lines.cut,
      failing: [
        ...new Set([
          ...dedupedRuns
            .filter(({ conclusion }) => conclusion !== null && FAILED.has(conclusion))
            .map((run) => plain(run.name)),
          ...contexts.items
            .filter(({ state }) => state === "failure" || state === "error")
            .map((status) => plain(status.context)),
        ]),
      ],
      running:
        dedupedRuns.filter(({ status }) => status !== "completed").length +
        contexts.items.filter(({ state }) => state === "pending").length,
      committedAt: committed.length === 0 ? null : new Date(Math.max(...committed)).toISOString(),
    };
  }

  /** The changed files with their patches. Large, so the answers are not kept here. */
  async files(key: string): Promise<PullFiles> {
    const { repo, number } = partsOf(key);
    const { items, cut } = await this.list(
      key,
      `/repos/${repo}/pulls/${number}/files`,
      z.array(file),
      (all) => all,
      true,
    );
    let room = MAX_PATCHES_CHARS;
    return {
      cut,
      files: items.map((entry) => {
        const { patch } = entry;
        const shown = patch !== undefined && patch.length <= Math.min(MAX_PATCH_CHARS, room);
        if (shown) room -= patch.length;
        return {
          path: entry.filename,
          old_path: entry.previous_filename ?? null,
          added: entry.additions,
          removed: entry.deletions,
          patch: shown ? patch : null,
        };
      }),
    };
  }

  /** An issue and what was said about it. Of a very long talk, the beginning. Not kept here. */
  async issue(key: string): Promise<IssueResponse> {
    const { repo, number } = partsOf(key);
    const path = `/repos/${repo}/issues/${number}`;
    const url = `https://github.com/${repo}/issues/${number}`;
    const readAt = new Date(this.now()).toISOString();
    try {
      const [{ value }, comments] = await Promise.all([
        this.get(key, path, issue, false),
        this.list(key, `${path}/comments`, z.array(comment), (all) => all, true),
      ]);
      const message = (id: string, entry: Parameters<PullReader["said"]>[0], link: string) => ({
        ...this.said(entry, link),
        id,
        kind: "comment" as const,
        verdict: null,
        code: null,
      });
      return {
        key: `${repo}#${number}`,
        url,
        title: value.title.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").slice(0, 300),
        state: value.state,
        labels: value.labels
          .map((label) => (typeof label === "string" ? label : (label.name ?? "")))
          .filter((name) => name.trim() !== "")
          .slice(0, MAX_LABELS)
          .map(plain),
        messages: [
          { ...message("issue", value, url), at: utc(value.created_at) },
          ...comments.items.map((entry) => ({
            ...message(`comment-${entry.id}`, entry, `${url}#issuecomment-${entry.id}`),
            at: utc(entry.created_at),
          })),
        ],
        messages_cut: comments.cut,
        read_at: readAt,
      };
    } catch (error) {
      if (error instanceof GithubProblem && (error.kind === "missing" || error.kind === "moved")) {
        throw new GithubProblem(
          error.kind,
          error.kind === "missing"
            ? "GitHub shows no such issue. Holt can read public repositories only."
            : "The repository has moved on GitHub.",
        );
      }
      throw error;
    }
  }

  private said(entry: { user: z.infer<typeof user>; body: string | null }, url: string) {
    const by = loginOf(entry.user);
    const bot = entry.user?.type === "Bot" || (by !== null && BOT_NAME.test(by));
    const body = entry.body ?? "";
    return {
      by,
      who: same(by, this.options.ownerLogin())
        ? ("you" as const)
        : bot
          ? ("bot" as const)
          : ("person" as const),
      body: body.slice(0, MAX_BODY_CHARS),
      cut: body.length > MAX_BODY_CHARS,
      url,
    };
  }

  /** Every page of a list, oldest first. Of a very long one the newest, or for files the first. */
  private async list<A, T>(
    key: string,
    path: string,
    schema: z.ZodType<A>,
    itemsOf: (answer: A) => T[],
    files = false,
  ): Promise<{ items: T[]; cut: boolean }> {
    const page = async (number: number) => {
      const found = await this.get(
        key,
        `${path}?per_page=${PER_PAGE}&page=${number}`,
        schema,
        !files,
      );
      return { last: found.last, items: itemsOf(found.value) };
    };
    const first = await page(1);
    const cut = first.last > MAX_PAGES;
    const from = cut && !files ? first.last - MAX_PAGES + 1 : 2;
    const to = cut && files ? MAX_PAGES : first.last;
    const rest: T[][] = [];
    for (let number = from; number <= to; number += 1) rest.push((await page(number)).items);
    return { items: cut && !files ? rest.flat() : [first.items, ...rest].flat(), cut };
  }

  private async get<T>(
    key: string,
    path: string,
    schema: z.ZodType<T>,
    keep = true,
  ): Promise<{ value: T; last: number }> {
    const slot = key.toLowerCase();
    const kept = this.cache.get(slot)?.get(path);
    let response: Response;
    try {
      response = await (this.options.fetchFn ?? fetch)(`https://api.github.com${path}`, {
        method: "GET",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: bearerAuthorization(this.options.credential),
          "User-Agent": "holt",
          "X-GitHub-Api-Version": "2022-11-28",
          ...(kept === undefined ? {} : { "If-None-Match": kept.etag }),
        },
        cache: "no-store",
        // Never followed: the token goes to this address only.
        redirect: "manual",
        signal: AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), this.closing.signal]),
      });
    } catch {
      throw new GithubProblem("failed", "GitHub could not be reached.");
    }
    if (response.status === 304 && kept !== undefined) {
      return { value: kept.value as T, last: kept.last };
    }
    if (response.status !== 200 || response.body === null) {
      void response.body?.cancel().catch(() => undefined);
      throw this.problemOf(response);
    }
    let value: T;
    try {
      value = schema.parse(JSON.parse(await textOf(response.body)));
    } catch {
      throw new GithubProblem("failed", "GitHub gave an answer Holt cannot read.");
    }
    const last = lastPage(response.headers.get("link"));
    const etag = response.headers.get("etag");
    if (keep && etag !== null) {
      let answers = this.cache.get(slot);
      if (answers === undefined) this.cache.set(slot, (answers = new Map()));
      answers.set(path, { etag, value, last });
    }
    return { value, last };
  }

  private problemOf({ status, headers }: Response): GithubProblem {
    if (status === 404 || status === 410) {
      return new GithubProblem(
        "missing",
        "GitHub shows no such pull request. Holt can read public repositories only.",
      );
    }
    if (status >= 300 && status < 400) {
      return new GithubProblem(
        "moved",
        "The repository has moved on GitHub. Add the pull request again by its new link.",
      );
    }
    const wait = Number(headers.get("retry-after"));
    if (
      status === 429 ||
      (status === 403 && (wait > 0 || headers.get("x-ratelimit-remaining") === "0"))
    ) {
      const now = this.now();
      const reset = Number(headers.get("x-ratelimit-reset")) * 1000 - now;
      const pause = Math.max(MIN_PAUSE_MS, wait > 0 ? wait * 1000 : reset || 0);
      return new GithubProblem(
        "limited",
        "GitHub asked Holt to wait before it asks again.",
        now + Math.min(MAX_PAUSE_MS, pause),
      );
    }
    return new GithubProblem("failed", `GitHub refused the request (${status}).`);
  }
}

function partsOf(key: string): { repo: string; number: number } {
  const parts = pullKeyParts(key);
  if (parts === undefined) throw new GithubProblem("missing", "This is not a pull request.");
  return parts;
}

function verdictOf(state: string): PullMessage["verdict"] | undefined {
  switch (state) {
    case "APPROVED":
      return "approved";
    case "CHANGES_REQUESTED":
      return "changes";
    case "DISMISSED":
      return "dismissed";
    case "COMMENTED":
      return "comment";
    default:
      return undefined;
  }
}

const utc = (at: string): string => new Date(at).toISOString();
const utcOrNull = (at: string | null): string | null => (at === null ? null : utc(at));

/** The end of a hunk is the line the comment is about. */
function tail(text: string, max: number): string {
  return text.length <= max ? text : text.slice(text.indexOf("\n", text.length - max) + 1);
}

/** The number of the last page. Only the number is taken from the header, never the address. */
function lastPage(link: string | null): number {
  const found = /[?&]page=([1-9][0-9]{0,4})>;\s*rel="last"/.exec(link ?? "");
  return found === null ? 1 : Number(found[1]);
}

async function textOf(body: ReadableStream<Uint8Array>): Promise<string> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength;
    // Leaving the loop ends the stream.
    if (total > MAX_RESPONSE_BYTES) throw new Error("too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
