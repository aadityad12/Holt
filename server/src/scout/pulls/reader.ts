/**
 * Reads a pull request from GitHub's REST API with the `github-read` token, which can read
 * public repositories and nothing else of them. Every request is conditional: an answer that
 * has not changed costs nothing of the hourly limit. Only whether a discussion in the code is
 * resolved comes from the GraphQL API, as REST does not tell.
 *
 * What GitHub answers was written by strangers. It leaves this file as plain values with a
 * bounded length: names are checked, addresses are built here, and text stays text.
 */
import {
  githubReactionSchema,
  isProjectRepo,
  issueResponseSchema,
  pullKeyParts,
  type GithubLabel,
  type GithubPerson,
  type GithubReaction,
  type IssueResponse,
  type PullAbout,
  type PullCheck,
  type PullFile,
  type PullMessage,
} from "@holt/shared";
import { z } from "zod";
import { bearerAuthorization, type FetchLike, type Secret } from "../../credentials.js";

const TIMEOUT_MS = 12_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const PER_PAGE = 100;
/** Of a list longer than this, the newest pages are read. */
const MAX_PAGES = 4;
const MAX_BODY_CHARS = 20_000;
/** Of what GitHub says about one failed check. */
const MAX_SAID_CHARS = 4_000;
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

const user = z
  .object({
    login: z.string(),
    type: z.string().optional(),
    id: z.number().int().positive().nullable().catch(null),
  })
  .nullable();
const people = z.array(user.catch(null)).catch([]);
const labels = z.array(
  z.union([
    z.string(),
    z.object({
      name: z.string().nullish(),
      color: z
        .string()
        .regex(/^[0-9a-f]{6}$/i)
        .catch("ededed"),
    }),
  ]),
);
const written = z.object({
  user,
  body: z.string().nullable(),
  author_association: z.string().catch(""),
  reactions: z.unknown().transform(reactionsOf).default([]),
});
const time = z.iso.datetime({ offset: true });
const count = z.number().int().nonnegative();
const date = time
  .refine((value) => Number.isFinite(Date.parse(value)))
  .nullable()
  .catch(null);
const checkUrl = z
  .string()
  .max(2048)
  .startsWith("https://github.com/")
  .refine((url) => URL.canParse(url))
  .nullable()
  .catch(null);
const side = z.object({
  ref: z.string(),
  sha: z.string().regex(/^[0-9a-f]{40,64}$/),
  repo: z.object({ full_name: z.string() }).nullable(),
});
const pullAnswer = written.extend({
  body: written.shape.body.catch(null),
  created_at: date,
  updated_at: date,
  labels: labels.catch([]),
  requested_reviewers: people,
  commits: count.catch(0),
  changed_files: count.catch(0),
  additions: count.catch(0),
  deletions: count.catch(0),
  title: z.string(),
  state: z.enum(["open", "closed"]),
  draft: z.boolean().optional(),
  merged_at: time.nullable(),
  closed_at: time.nullable(),
  mergeable: z.boolean().nullable().optional(),
  mergeable_state: z.string().optional(),
  head: side,
  base: side,
});
const comment = written.extend({
  id: z.number().int().positive(),
  created_at: time,
});
const review = written.extend({
  id: z.number().int().positive(),
  state: z.string(),
  submitted_at: time.nullish(),
});
const lineComment = comment.extend({
  path: z.string(),
  line: z.number().int().positive().nullish(),
  side: z.string().nullish(),
  diff_hunk: z.string(),
  subject_type: z.string().nullish(),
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
      html_url: checkUrl,
      details_url: checkUrl,
      conclusion: z.string().nullable(),
      started_at: z.string().nullable().optional(),
      completed_at: z.string().nullable().optional(),
      output: z
        .object({ title: z.string().nullable(), summary: z.string().nullable() })
        .nullish()
        .catch(null),
    }),
  ),
});
const statuses = z.object({
  statuses: z.array(
    z.object({
      context: z.string(),
      state: z.string(),
      target_url: checkUrl,
      description: z.string().nullish().catch(null),
    }),
  ),
});
const annotations = z.array(
  z.object({
    path: z.string(),
    start_line: z.number(),
    annotation_level: z.string().nullable(),
    title: z.string().nullable(),
    message: z.string().nullable(),
  }),
);
const job = z.object({
  steps: z.array(z.object({ name: z.string(), conclusion: z.string().nullable() })).default([]),
});
/** The page of a job of GitHub Actions. */
const JOB = /\/actions\/runs\/[0-9]+\/job\/([1-9][0-9]*)$/;

// The newest threads, one point of the hourly limit. Every value goes in as a variable.
const THREADS = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    reviewThreads(last: 100) {
      nodes { isResolved isOutdated comments(first: 50) { nodes { fullDatabaseId } } }
    }
  } }
}`;
const threadsAnswer = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        reviewThreads: z.object({
          nodes: z.array(
            z.object({
              isResolved: z.boolean(),
              isOutdated: z.boolean(),
              comments: z.object({
                nodes: z.array(z.object({ fullDatabaseId: z.coerce.number() })),
              }),
            }),
          ),
        }),
      }),
    }),
  }),
});
type ThreadState = NonNullable<PullMessage["code"]>["state"];
const file = z.object({
  filename: z.string(),
  previous_filename: z.string().optional(),
  additions: count,
  deletions: count,
  patch: z.string().optional(),
});

const issue = written.extend({
  title: z.string(),
  state: z.enum(["open", "closed"]),
  created_at: time,
  updated_at: date,
  pull_request: z.unknown().optional(),
  state_reason: issueResponseSchema.shape.closed_as.catch(null),
  assignees: people,
  labels,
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

/** A check that failed on the newest commit. `said` is the words of whoever runs it. */
export interface FailedCheck {
  name: string;
  url: string | null;
  said: string;
  /** Of a check run: where GitHub keeps what it noted about it. */
  run: number | null;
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
  about: PullAbout;
  messages: PullMessage[];
  messagesCut: boolean;
  failed: FailedCheck[];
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
  Partial<Pick<PullReader, "issue" | "notesOn">>;

const same = (a: string | null | undefined, b: string): boolean =>
  a != null && b !== "" && a.toLowerCase() === b.toLowerCase();
const loginOf = (of: z.infer<typeof user>): string | null =>
  of !== null && LOGIN.test(of.login) ? of.login : null;
/** A name as one short plain line. */
const shortName = (text: string): string =>
  text
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
    .trim()
    .slice(0, MAX_NAME_CHARS);
const plain = (text: string): string => shortName(text) || "a check without a name";

function labelsOf(items: z.infer<typeof labels>): GithubLabel[] {
  const result: GithubLabel[] = [];
  for (const item of items) {
    const name = shortName(typeof item === "string" ? item : (item.name ?? ""));
    if (!name) continue;
    result.push({ name, color: typeof item === "string" ? "ededed" : item.color.toLowerCase() });
    if (result.length === MAX_LABELS) break;
  }
  return result;
}

function personOf(account: z.infer<typeof user>): GithubPerson {
  return { login: loginOf(account), avatar: account?.id ?? null };
}

function roleOf(role: string): PullMessage["role"] {
  switch (role) {
    case "OWNER":
      return "owner";
    case "MEMBER":
      return "member";
    case "COLLABORATOR":
      return "collaborator";
    case "CONTRIBUTOR":
      return "contributor";
    case "FIRST_TIMER":
    case "FIRST_TIME_CONTRIBUTOR":
      return "first_timer";
    default:
      return null;
  }
}

function reactionsOf(value: unknown): GithubReaction[] {
  if (typeof value !== "object" || value === null) return [];
  return githubReactionSchema.shape.kind.options.flatMap((kind) => {
    const count = (value as Record<string, unknown>)[kind];
    return typeof count === "number" && Number.isSafeInteger(count) && count > 0
      ? [{ kind, count }]
      : [];
  });
}

// GitHub lists reviews in order, including empty reviews with comments on the code.
function reviewersOf(
  pull: z.infer<typeof pullAnswer>,
  reviews: z.infer<typeof review>[],
): PullAbout["reviewers"] {
  type Reviewer = PullAbout["reviewers"][number];
  const result = new Map<string, Reviewer>();
  const author = loginOf(pull.user);
  function add(account: z.infer<typeof user>, state: Reviewer["state"] | "dismissed") {
    const person = personOf(account);
    if (person.login === null || same(author, person.login)) return;
    const key = person.login.toLowerCase();
    if (state === "commented" && result.has(key)) return;
    result.set(key, { ...person, state: state === "dismissed" ? "commented" : state });
  }
  for (const entry of reviews) {
    const verdict = verdictOf(entry.state);
    if (entry.submitted_at == null || verdict === undefined) continue;
    add(entry.user, verdict === "comment" ? "commented" : verdict);
  }
  for (const account of pull.requested_reviewers.slice(0, 100)) add(account, "waiting");
  return [...result.values()].slice(0, 100);
}

function checksOf(
  runs: CheckRunItem[],
  contexts: z.infer<typeof statuses>["statuses"],
): PullCheck[] {
  const checks: PullCheck[] = runs.map(({ name, status, conclusion, html_url, details_url }) => ({
    name: plain(name),
    state:
      status !== "completed"
        ? "running"
        : conclusion === "success"
          ? "passed"
          : conclusion !== null && (FAILED.has(conclusion) || conclusion === "action_required")
            ? "failed"
            : "skipped",
    url: html_url ?? details_url,
  }));
  for (const { context, state, target_url } of contexts) {
    checks.push({
      name: plain(context),
      state:
        state === "success"
          ? "passed"
          : state === "failure" || state === "error"
            ? "failed"
            : "running",
      url: target_url,
    });
  }
  const order = { failed: 0, running: 1, passed: 2, skipped: 3 };
  return checks.sort((a, b) => order[a.state] - order[b.state]).slice(0, 200);
}

export class PullReader {
  /** The answers of each followed pull request, by path. */
  private readonly cache = new Map<string, Map<string, Cached>>();
  private readonly closing = new AbortController();
  /** GitHub counts GraphQL on its own: until then it is asked nothing there. */
  private threadsAfter = 0;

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

    const threads = lines.items.length === 0 ? undefined : await this.threads(repo, number);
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
            state:
              threads?.get(entry.id) ??
              threads?.get(entry.in_reply_to_id ?? 0) ??
              // REST gives no line once it has changed. A comment on a whole file never has one.
              (entry.line == null && entry.subject_type === "line" ? "outdated" : "unknown"),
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
    const readAt = new Date(startedAt).toISOString();
    const createdAt = utcOrNull(pull.created_at) ?? utcOrNull(pull.updated_at) ?? readAt;
    const fork = pull.head.repo?.full_name;
    const prefix = fork && isProjectRepo(fork) && !same(fork, repo) ? `${fork.split("/")[0]}:` : "";
    return {
      readAt,
      about: {
        description: {
          ...this.said(pull, page),
          id: "description",
          kind: "comment",
          at: createdAt,
          verdict: null,
          code: null,
        },
        updated_at: utcOrNull(pull.updated_at) ?? createdAt,
        draft: pull.draft === true,
        base: shortName(pull.base.ref),
        head: prefix + shortName(pull.head.ref),
        labels: labelsOf(pull.labels),
        reviewers: reviewersOf(pull, reviews.items),
        checks: checksOf(dedupedRuns, contexts.items),
        commits: pull.commits,
        changed_files: pull.changed_files,
        added: pull.additions,
        removed: pull.deletions,
      },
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
      failed: [
        ...new Map(
          [
            ...dedupedRuns
              .filter(({ conclusion }) => conclusion !== null && FAILED.has(conclusion))
              .map((run) => ({
                name: plain(run.name),
                url: run.html_url ?? run.details_url,
                said: saidOf([run.output?.title, run.output?.summary]),
                run: run.id ?? null,
              })),
            ...contexts.items
              .filter(({ state }) => state === "failure" || state === "error")
              .map((status) => ({
                name: plain(status.context),
                url: status.target_url,
                said: saidOf([status.description]),
                run: null,
              })),
          ].map((check) => [check.name, check]),
        ).values(),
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

  /**
   * What GitHub noted about a failed check: the step that failed, and the errors its tools
   * reported. Its log needs a right that the token does not have. One that GitHub does not give
   * is left out; only its limit on requests is thrown.
   */
  async notesOn(key: string, check: FailedCheck): Promise<string> {
    if (check.run === null) return "";
    const { repo } = partsOf(key);
    const jobId = JOB.exec(check.url ?? "")?.[1];
    const given = async <T>(path: string, schema: z.ZodType<T>): Promise<T | undefined> => {
      try {
        return (await this.get(key, `/repos/${repo}/${path}`, schema, false)).value;
      } catch (error) {
        if (error instanceof GithubProblem && error.until === null) return undefined;
        throw error;
      }
    };
    const [noted = [], { steps } = { steps: [] }] = await Promise.all([
      given(`check-runs/${check.run}/annotations`, annotations),
      jobId === undefined ? undefined : given(`actions/jobs/${jobId}`, job),
    ]);
    return saidOf([
      ...steps
        .filter(({ conclusion }) => conclusion !== null && FAILED.has(conclusion))
        .map((step) => `Failed step: ${step.name}`),
      ...noted
        .filter(({ annotation_level }) => annotation_level === "failure")
        .map(({ path, start_line, title, message }) =>
          [`${path}:${start_line}`, title, message].filter(Boolean).join(" "),
        ),
    ]);
  }

  /** The state of the threads in the code by the numbers of their comments. Empty: not known. */
  private async threads(repo: string, number: number): Promise<Map<number, ThreadState>> {
    const states = new Map<number, ThreadState>();
    if (this.now() < this.threadsAfter) return states;
    const [owner, name] = repo.split("/");
    try {
      const response = await this.send("/graphql", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: THREADS, variables: { owner, name, number } }),
      });
      const answer = threadsAnswer.parse(JSON.parse(await this.textOrThrow(response)));
      for (const thread of answer.data.repository.pullRequest.reviewThreads.nodes) {
        const state = thread.isResolved ? "resolved" : thread.isOutdated ? "outdated" : "open";
        for (const { fullDatabaseId } of thread.comments.nodes) states.set(fullDatabaseId, state);
      }
    } catch (error) {
      // The rest of the reading holds without it, and says that this is not known.
      if (error instanceof GithubProblem && error.until !== null) this.threadsAfter = error.until;
    }
    return states;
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
        is_pull: value.pull_request != null,
        url,
        title: value.title.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").slice(0, 300),
        state: value.state,
        closed_as: value.state === "closed" ? value.state_reason : null,
        updated_at: utc(value.updated_at ?? value.created_at),
        labels: labelsOf(value.labels),
        assignees: value.assignees
          .filter((account) => loginOf(account) !== null)
          .slice(0, 100)
          .map(personOf),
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

  private said(entry: z.infer<typeof written>, url: string) {
    const by = loginOf(entry.user);
    const bot = entry.user?.type === "Bot" || (by !== null && BOT_NAME.test(by));
    const body = entry.body ?? "";
    return {
      by,
      avatar: entry.user?.id ?? null,
      role: roleOf(entry.author_association),
      reactions: entry.reactions,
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

  private async send(
    path: string,
    init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string },
  ): Promise<Response> {
    try {
      return await (this.options.fetchFn ?? fetch)(`https://api.github.com${path}`, {
        ...init,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: bearerAuthorization(this.options.credential),
          "User-Agent": "holt",
          "X-GitHub-Api-Version": "2022-11-28",
          ...init.headers,
        },
        cache: "no-store",
        // Never followed: the token goes to this address only.
        redirect: "manual",
        signal: AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), this.closing.signal]),
      });
    } catch {
      throw new GithubProblem("failed", "GitHub could not be reached.");
    }
  }

  private async textOrThrow(response: Response): Promise<string> {
    if (response.status === 200 && response.body !== null) return textOf(response.body);
    void response.body?.cancel().catch(() => undefined);
    throw this.problemOf(response);
  }

  private async get<T>(
    key: string,
    path: string,
    schema: z.ZodType<T>,
    keep = true,
  ): Promise<{ value: T; last: number }> {
    const slot = key.toLowerCase();
    const kept = this.cache.get(slot)?.get(path);
    const response = await this.send(path, {
      method: "GET",
      headers: kept === undefined ? {} : { "If-None-Match": kept.etag },
    });
    if (response.status === 304 && kept !== undefined) {
      return { value: kept.value as T, last: kept.last };
    }
    let value: T;
    try {
      value = schema.parse(JSON.parse(await this.textOrThrow(response)));
    } catch (error) {
      if (error instanceof GithubProblem) throw error;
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

function verdictOf(state: string): NonNullable<PullMessage["verdict"]> | undefined {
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

/** What is said of a failed check, one part on a line, without what GitHub left empty. */
const saidOf = (parts: readonly (string | null | undefined)[]): string =>
  parts
    .filter((part) => part != null && part.trim() !== "")
    .join("\n")
    .slice(0, MAX_SAID_CHARS);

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
