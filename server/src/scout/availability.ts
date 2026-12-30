/**
 * Whether the issue of a pick can still be worked on: open, not assigned to somebody else, with
 * no pull request on its way and nobody who asked for it. Read from GitHub's GraphQL API with the
 * `github-read` token, many picks in one request, and kept for a few minutes.
 *
 * What GitHub answers was written by strangers. Only states, numbers and checked login names
 * leave this file, in Holt's own words: never a title or a comment.
 */
import type { PickAvailability } from "@holt/shared";
import { z } from "zod";
import { bearerAuthorization, type FetchLike, type Secret } from "../credentials.js";
import { canonicalItemKey } from "../dispatch/contract.js";
import { redactText } from "../redact.js";

/** How old an answer the list may show. */
export const LIST_MAX_AGE_MS = 10 * 60_000;
/** How old an answer work may start on. */
export const START_MAX_AGE_MS = 60_000;
/** A failed check is tried again after this. */
const RETRY_MS = 30_000;
/** An answer older than this is not worth telling the agent. */
const NOTE_MAX_AGE_MS = 60 * 60_000;
const BATCH = 10;
const TIMEOUT_MS = 12_000;
const MAX_RESPONSE_BYTES = 6 * 1024 * 1024;
const MAX_KEPT = 500;
/** Somebody who asked for the issue long ago and did nothing has let it go. */
const CLAIM_MAX_AGE_MS = 60 * 24 * 60 * 60_000;

const KEY = /^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})#([1-9][0-9]{0,8})$/;
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;

/** Ways people ask for an issue. A miss is only a missing hint, so it stays short. */
const CLAIM = [
  /\bi(?:'d| would)? (?:like|love|want) to (?:work on|take|tackle|pick up|fix|try|contribute)\b/i,
  /\bi(?:'ll| will| can) (?:work on|take|tackle|pick|fix) (?:this|it)\b/i,
  /\bi(?:'m| am) (?:currently |already )?(?:working on|taking|looking into fixing)\b/i,
  /\b(?:can|could|may) i (?:please )?(?:work on|take|tackle|pick|be assigned|get assigned)\b/i,
  /\bbefore i open (?:a |the )?(?:pull request|pr)\b/i,
  /\bi(?:'m| am) (?:going|planning) to (?:open|submit) (?:a |the )?(?:pull request|pr)\b/i,
  /\bi(?:'ll| will) (?:open|submit) (?:a |the )?(?:pull request|pr)\b/i,
  /\bassign (?:this |it |the issue )?(?:to )?me\b/i,
  /^\s*[./]?(?:take|assign)\s*$/im,
];

const actor = z.object({ login: z.string(), __typename: z.string().optional() }).nullable();
const pull = z.object({
  number: z.number().int().positive(),
  state: z.string(),
  author: actor,
  repository: z.object({
    nameWithOwner: z.string().regex(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/),
    isFork: z.boolean().optional(),
    parent: z.object({ nameWithOwner: z.string() }).nullable().optional(),
  }),
});
const issueSchema = z.object({
  state: z.string(),
  stateReason: z.string().nullable(),
  assignees: z.object({ nodes: z.array(z.object({ login: z.string() })) }),
  comments: z.object({
    nodes: z.array(z.object({ author: actor, createdAt: z.string(), bodyText: z.string() })),
  }),
  closedByPullRequestsReferences: z.object({ nodes: z.array(pull) }),
  timelineItems: z.object({
    nodes: z.array(
      z.object({
        willCloseTarget: z.boolean().optional(),
        source: z.union([pull, z.object({})]).optional(),
      }),
    ),
  }),
});
type Issue = z.infer<typeof issueSchema>;
type Pull = z.infer<typeof pull>;

const answerSchema = z.object({
  data: z.record(z.string(), z.unknown()).nullable().optional(),
  errors: z
    .array(
      z.object({
        type: z.string().optional(),
        path: z.array(z.union([z.string(), z.number()])).optional(),
      }),
    )
    .optional(),
});
const ownerSchema = z.object({
  databaseId: z.number().int().positive(),
  name: z.string().nullable(),
});

const PULL =
  "number state author { login } repository { nameWithOwner isFork parent { nameWithOwner } }";
const ISSUE = `state stateReason
  assignees(first: 10) { nodes { login } }
  comments(last: 30) { nodes { author { login __typename } createdAt bodyText: body } }
  closedByPullRequestsReferences(first: 10, includeClosedPrs: true) { nodes { ${PULL} } }
  timelineItems(last: 50, itemTypes: [CROSS_REFERENCED_EVENT]) {
    nodes { ... on CrossReferencedEvent { willCloseTarget source { ... on PullRequest { ${PULL} } } } }
  }`;

interface Found {
  state: PickAvailability["state"];
  reason: string;
  url: string | null;
}

const name = (login: string | undefined): string =>
  login !== undefined && LOGIN.test(login) ? `@${login}` : "somebody";
const same = (a: string | undefined, b: string): boolean =>
  a !== undefined && b !== "" && a.toLowerCase() === b.toLowerCase();

/** What an issue's state means for somebody who wants to work on it as `owner`. */
export function judge(
  repo: string,
  number: number,
  issue: Issue,
  owner: string,
  now: number,
  parent?: string,
): Found {
  const page = `https://github.com/${repo}/issues/${number}`;
  if (issue.state !== "OPEN") {
    const why =
      issue.stateReason === "COMPLETED"
        ? " as done"
        : issue.stateReason === "NOT_PLANNED"
          ? " as not planned"
          : issue.stateReason === "DUPLICATE"
            ? " as a duplicate"
            : "";
    return { state: "taken", reason: `The issue was closed${why}.`, url: page };
  }
  const here = (found: Pull): boolean => same(found.repository.nameWithOwner, repo);
  const link = (found: Pull): string =>
    `https://github.com/${found.repository.nameWithOwner}/pull/${found.number}`;
  const relatedFork = (found: Pull): boolean =>
    found.repository.isFork === true &&
    (same(found.repository.parent?.nameWithOwner, repo) ||
      (parent !== undefined && same(found.repository.parent?.nameWithOwner, parent)));
  const theirs = (found: Pull): boolean => here(found) && !same(found.author?.login, owner);
  const mentions = issue.timelineItems.nodes.flatMap((node) => {
    const parsed = pull.safeParse(node.source);
    return parsed.success ? [{ pull: parsed.data, closes: node.willCloseTarget === true }] : [];
  });
  const closing = [
    ...issue.closedByPullRequestsReferences.nodes,
    ...mentions.filter((mention) => mention.closes).map((mention) => mention.pull),
  ].filter(theirs);
  const open = closing.find((found) => found.state === "OPEN");
  if (open !== undefined) {
    return {
      state: "taken",
      reason: `${name(open.author?.login)} has an open pull request for it (#${open.number}).`,
      url: link(open),
    };
  }
  const assigned = issue.assignees.nodes.filter(({ login }) => !same(login, owner));
  if (assigned.length > 0 && assigned.length === issue.assignees.nodes.length) {
    return { state: "taken", reason: `It is assigned to ${name(assigned[0]?.login)}.`, url: page };
  }
  const merged = closing.find((found) => found.state === "MERGED");
  if (merged !== undefined) {
    return {
      state: "maybe",
      reason: `A pull request for it was merged (#${merged.number}), so it may be fixed already.`,
      url: link(merged),
    };
  }
  const mention = mentions.find(
    (found) =>
      (here(found.pull) || relatedFork(found.pull)) &&
      !same(found.pull.author?.login, owner) &&
      found.pull.state === "OPEN",
  )?.pull;
  if (mention !== undefined) {
    return {
      state: "maybe",
      reason: `An open pull request of ${name(mention.author?.login)} mentions it (#${mention.number}).`,
      url: link(mention),
    };
  }
  const claim = issue.comments.nodes.findLast(
    ({ author, createdAt, bodyText }) =>
      author?.__typename !== "Bot" &&
      !same(author?.login, owner) &&
      now - Date.parse(createdAt) < CLAIM_MAX_AGE_MS &&
      CLAIM.some((pattern) =>
        pattern.test(
          bodyText
            .slice(0, 4000)
            .replace(/```[\s\S]*?(?:```|$)/g, "")
            .replace(/^\s*>.*$|"[^"\n]*"/gm, ""),
        ),
      ),
  );
  if (claim !== undefined) {
    const day = new Date(claim.createdAt).toISOString().slice(0, 10);
    return {
      state: "maybe",
      reason: `${name(claim.author?.login)} said on ${day} that they want to work on it.`,
      url: page,
    };
  }
  return {
    state: "free",
    reason: "Open, not assigned to anybody else, and no pull request for it.",
    url: page,
  };
}

export interface AvailabilityOptions {
  /** The `github-read` token. */
  credential: Secret;
  /** The owner's GitHub name from the synced data; empty until it is known. */
  ownerLogin: () => string | undefined;
  fetchFn?: FetchLike;
  now?: () => number;
  logger?: { warn: (fields: object, message: string) => void };
}

/** What the session manager and the routes ask. */
export type AvailabilityService = Pick<IssueAvailability, "check" | "note">;

export class IssueAvailability {
  private readonly kept = new Map<string, PickAvailability>();
  /** One request to GitHub at a time; interactive single-pick checks jump ahead of background list batches. */
  private readonly interactiveQueue: (() => void)[] = [];
  private readonly backgroundQueue: (() => void)[] = [];
  private runningTask = false;
  private owner: { login: string; id: number; name: string } | undefined;

  constructor(private readonly options: AvailabilityOptions) {}

  private runInTurn<T>(work: () => Promise<T>, priority: "interactive" | "background"): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const task = () => {
        this.runningTask = true;
        Promise.resolve()
          .then(work)
          .then(resolve, reject)
          .finally(() => {
            this.runningTask = false;
            const next = this.interactiveQueue.shift() ?? this.backgroundQueue.shift();
            if (next !== undefined) next();
          });
      };
      if (!this.runningTask) {
        task();
      } else if (priority === "interactive") {
        this.interactiveQueue.push(task);
      } else {
        this.backgroundQueue.push(task);
      }
    });
  }

  /** The state of some issues, none older than `maxAgeMs`. Never throws: `unknown` says why. */
  async check(keys: readonly string[], maxAgeMs: number): Promise<PickAvailability[]> {
    const priority =
      keys.length <= 1 && maxAgeMs <= START_MAX_AGE_MS ? "interactive" : "background";
    const unique = [...new Map(keys.map((key) => [canonicalItemKey(key), key])).values()];
    for (let at = 0; at < unique.length; at += BATCH) {
      const slice = unique.slice(at, at + BATCH);
      await this.runInTurn(async () => {
        const stale = slice.filter((key) => !this.fresh(key, maxAgeMs));
        if (stale.length > 0) {
          await this.refresh(stale);
        }
      }, priority);
    }
    return keys.map((key) => {
      const kept = this.kept.get(canonicalItemKey(key));
      return kept === undefined
        ? this.unknown(key, "GitHub could not be asked.")
        : { ...kept, key };
    });
  }

  /**
   * What the agent is told as work begins, so it need not ask GitHub without a login (60 requests
   * an hour) or ask the owner who they are. Undefined without a recent answer.
   */
  note(key: string): string | undefined {
    const kept = this.kept.get(canonicalItemKey(key));
    if (kept === undefined || !this.fresh(key, NOTE_MAX_AGE_MS)) return undefined;
    const at = `${kept.checked_at.slice(0, 16).replace("T", " ")} UTC`;
    const lines = [
      kept.state === "free"
        ? `Holt checked GitHub at ${at}: the issue is open, not assigned to anybody else, and no pull request or comment claims it. That is the "still free" check; do not repeat it.`
        : kept.state === "unknown"
          ? `Holt could not check at ${at} whether the issue is still free. The owner knows, and chose to start.`
          : `Holt checked GitHub at ${at}: ${kept.reason} The owner knows, and chose to go on. That is the "still free" check; do not repeat it.`,
    ];
    if (this.owner !== undefined) {
      const { login, id, name: full } = this.owner;
      lines.push(
        `The owner's GitHub login is ${login}. For this clone's local git identity use the name "${full}" and the address ${id}+${login}@users.noreply.github.com.`,
      );
    }
    return lines.join("\n");
  }

  private fresh(key: string, maxAgeMs: number): boolean {
    const kept = this.kept.get(canonicalItemKey(key));
    if (kept === undefined) return false;
    const limit = kept.state === "unknown" ? Math.min(RETRY_MS, maxAgeMs) : maxAgeMs;
    return this.now() - Date.parse(kept.checked_at) < limit;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private unknown(key: string, reason: string): PickAvailability {
    const at = new Date(this.now()).toISOString();
    return { key, state: "unknown", reason, url: null, checked_at: at };
  }

  private keep(entry: PickAvailability): void {
    const slot = canonicalItemKey(entry.key);
    this.kept.delete(slot);
    this.kept.set(slot, entry);
    const oldest = this.kept.keys().next();
    if (this.kept.size > MAX_KEPT && oldest.done !== true) this.kept.delete(oldest.value);
  }

  private async refresh(keys: readonly string[]): Promise<void> {
    const login = this.options.ownerLogin() ?? "";
    const known = LOGIN.test(login);
    const parts = keys.map((key) => KEY.exec(key));
    // Every value goes in as a variable, never into the text of the query.
    const variables: Record<string, string | number> = {};
    const declared: string[] = [];
    const fields: string[] = [];
    parts.forEach((part, index) => {
      if (part === null) return;
      variables[`o${index}`] = part[1]!;
      variables[`r${index}`] = part[2]!;
      variables[`n${index}`] = Number(part[3]);
      declared.push(`$o${index}: String!, $r${index}: String!, $n${index}: Int!`);
      fields.push(
        `i${index}: repository(owner: $o${index}, name: $r${index}) { parent { nameWithOwner } issue(number: $n${index}) { ${ISSUE} } }`,
      );
    });
    if (known && !same(this.owner?.login, login)) {
      variables["login"] = login;
      declared.push("$login: String!");
      fields.push("owner: user(login: $login) { databaseId name }");
    }
    let answer: z.infer<typeof answerSchema>;
    try {
      if (fields.length === 0) throw new Error("no key can be asked about");
      answer = await this.ask(`query(${declared.join(", ")}) { ${fields.join("\n")} }`, variables);
    } catch (error) {
      this.options.logger?.warn(
        { reason: redactText(error instanceof Error ? error.message : "failed").slice(0, 200) },
        "the picks could not be checked on GitHub",
      );
      for (const key of keys) this.keep(this.unknown(key, "GitHub could not be asked."));
      return;
    }
    const owner = ownerSchema.safeParse(answer.data?.["owner"]);
    if (owner.success) {
      const full = (owner.data.name ?? "").replace(/[^\p{L}\p{M}\p{N} .'-]/gu, "").trim();
      this.owner = { login, id: owner.data.databaseId, name: full.slice(0, 80) || login };
    }
    const at = new Date(this.now()).toISOString();
    keys.forEach((key, index) => {
      const part = parts[index];
      if (part == null) return this.keep(this.unknown(key, "This is not a GitHub issue."));
      const holder = answer.data?.[`i${index}`] as
        { issue?: unknown; parent?: { nameWithOwner?: string } | null } | null | undefined;
      const gone = answer.errors?.some(
        ({ type, path }) => type === "NOT_FOUND" && path?.join("/") === `i${index}/issue`,
      );
      const issue = issueSchema.safeParse(holder?.issue);
      const repo = `${part[1]!}/${part[2]!}`;
      const found: Found | undefined = issue.success
        ? judge(repo, Number(part[3]), issue.data, login, this.now(), holder?.parent?.nameWithOwner)
        : gone === true
          ? { state: "taken", reason: "The issue is no longer in this repository.", url: null }
          : undefined;
      this.keep(
        found === undefined
          ? this.unknown(key, "GitHub did not answer for this issue.")
          : { key, ...found, checked_at: at },
      );
    });
  }

  private async ask(query: string, variables: object): Promise<z.infer<typeof answerSchema>> {
    const response = await (this.options.fetchFn ?? fetch)("https://api.github.com/graphql", {
      method: "POST",
      headers: {
        Accept: "application/json",
        Authorization: bearerAuthorization(this.options.credential),
        "Content-Type": "application/json",
        "User-Agent": "holt",
      },
      body: JSON.stringify({ query, variables }),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status !== 200 || response.body === null) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`GitHub answered ${response.status}`);
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      total += chunk.byteLength;
      // Leaving the loop ends the stream.
      if (total > MAX_RESPONSE_BYTES) throw new Error("GitHub's answer was too large");
      chunks.push(chunk);
    }
    return answerSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  }
}
