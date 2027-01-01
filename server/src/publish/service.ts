/**
 * Publish: show what would be sent from a session's clone, check the owner's
 * text, and hand one reviewed commit to `ownerctl publish`, which runs as the
 * owner with the owner's own GitHub login. Holt holds no GitHub write token.
 *
 * Everything is checked again when publishing, whatever the preview said, and
 * `ownerctl` checks it a third time. What is audited is a length and a SHA-256
 * for the title and the text, never the words.
 */
import {
  publishResponseSchema,
  type PublishPreview,
  type PublishRequest,
  type PublishResponse,
  type PublishTextRequest,
  type PublishTextResponse,
  type ReviewRef,
  type SessionMode,
  type SessionStatus,
} from "@holt/shared";
import { textFingerprint, type AuditFn } from "../audit.js";
import { publishMaxSessionAgeHours, publishOwnerUser, type HoltConfig } from "../config.js";
import { redactText } from "../redact.js";
import { auditClone, cleanAuditText, type CloneAudit } from "../workspaces/audit-clone.js";
import { DEFAULT_CONTRIB_DIR } from "../workspaces/repo.js";
import { readPublishBriefing, safePublishBranch, type PublishBriefing } from "./briefing.js";
import { type ClonePreview, type CloneInspector } from "./inspect.js";
import type { OwnerctlRunner } from "./runner.js";
import type { PullFollower, PushTarget } from "../scout/pulls/service.js";
import { checkPublishText } from "./text-check.js";
import { z } from "zod";

/** How far in the future a sign-in may claim to be made before it is not believed. */
const CLOCK_SKEW_MS = 60_000;
const MAX_LISTED = 20;
const MAX_REASON_CHARS = 300;

export interface PublishSessionInfo {
  id: string;
  key: string;
  repo: string;
  mode: SessionMode;
  dir: string;
  /** Null for a chat begun for a pull request and not for a pick. */
  briefingDir: string | null;
  status: SessionStatus;
  /** The pull request a chat was begun to review. */
  review?: ReviewRef | undefined;
}

/** Who asked: from the signed-in session and the connection, never from the request. */
export interface PublishContext {
  actor: string;
  peer: string;
  /** When the sign-in was made, as the sessions table has it. */
  signedInAt: string;
}

export type PublishFailure = {
  ok: false;
  status: 400 | 403 | 404 | 409 | 422 | 502 | 503;
  reason: string;
  problems?: string[];
};

export type PreviewOutcome = { ok: true; preview: PublishPreview } | PublishFailure;
export type TextOutcome = { ok: true; result: PublishTextResponse } | PublishFailure;
export type PublishOutcome = { ok: true; result: PublishResponse } | PublishFailure;

export interface PublishServiceOptions {
  config: Pick<HoltConfig, "publish" | "owner_shell">;
  sessions: {
    publishInfo(
      id: string,
    ):
      | PublishSessionInfo
      | (Omit<PublishSessionInfo, "key" | "repo"> & { key: string | null; repo: string | null })
      | undefined;
  };
  inspector: CloneInspector;
  runner: OwnerctlRunner;
  /** The pull requests Scout follows. Absent without Scout: then every publish opens a new one. */
  pulls?: Pick<PullFollower, "follows" | "keyOfChat" | "pushTarget" | "published"> | undefined;
  audit: AuditFn;
  /** Scans one clone for git traps. Defaults to `auditClone`. */
  auditClone?: (dir: string, repo: string) => Promise<CloneAudit>;
  /** Defaults to the scout's checker. */
  checkText?: typeof checkPublishText;
  readBriefing?: typeof readPublishBriefing;
  now?: () => number;
  /** Where the clones are. Defaults to the installed folder. */
  contribDir?: string;
  logger?: { warn: (fields: object, message: string) => void };
}

const ownerctlAnswerSchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    pr_url: z.string(),
    branch: z.string(),
    base: z.string(),
    /** The owner's GitHub login, for the fork the clone is told about. */
    login: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/),
  }),
  z.strictObject({
    ok: z.literal(false),
    reason: z.string(),
    pushed: z.boolean(),
    problems: z.array(z.string()),
    findings: z.array(z.string()),
  }),
]);

const NO_BRIEFING: PublishBriefing = {
  title: "",
  body: "",
  base: null,
  disclosure: null,
  disclosureNote: null,
  prFacts: [],
};

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function plain(text: string, max = MAX_REASON_CHARS): string {
  return redactText(text)
    .replace(/[^\x20-\x7e]/g, "?")
    .slice(0, max);
}

export class PublishService {
  private readonly now: () => number;
  private readonly audit: (dir: string, repo: string) => Promise<CloneAudit>;
  private readonly checker: typeof checkPublishText;
  private readonly briefingOf: typeof readPublishBriefing;
  /** Projects a publish is running for. One at a time each. */
  private readonly running = new Set<string>();

  constructor(private readonly options: PublishServiceOptions) {
    this.now = options.now ?? Date.now;
    this.audit = options.auditClone ?? ((dir, repo) => auditClone(dir, { expectedRepo: repo }));
    this.checker = options.checkText ?? checkPublishText;
    this.briefingOf = options.readBriefing ?? readPublishBriefing;
  }

  get ownerUser(): string {
    return publishOwnerUser(this.options.config);
  }

  /** True when a sign-in made at `createdAt` is too old to publish, or cannot be dated. */
  stale(createdAt: string): boolean {
    const age = this.now() - Date.parse(createdAt);
    const limit = publishMaxSessionAgeHours(this.options.config) * 60 * 60 * 1000;
    return !(age >= -CLOCK_SKEW_MS && age < limit);
  }

  private session(id: string): PublishSessionInfo | PublishFailure {
    const info = this.options.sessions.publishInfo(id);
    if (info === undefined) {
      return { ok: false, status: 404, reason: "no such session" };
    }
    if (info.review !== undefined && this.options.pulls?.follows(info.review.key) !== true) {
      return {
        ok: false,
        status: 409,
        reason:
          "This chat reviews a pull request that is not yours, so there is nothing to publish.",
      };
    }
    const pullKey = info.key === null ? this.options.pulls?.keyOfChat(id) : undefined;
    const repo = info.repo ?? pullKey?.slice(0, pullKey.indexOf("#"));
    const key = info.key ?? pullKey ?? repo ?? undefined;
    if (key === undefined || repo === undefined) {
      return { ok: false, status: 409, reason: "publishing needs a Scout pick" };
    }
    const contrib = this.options.contribDir ?? DEFAULT_CONTRIB_DIR;
    if (!info.dir.startsWith(`${contrib}/`)) {
      return { ok: false, status: 409, reason: "the session's clone is not in the clones folder" };
    }
    return { ...info, key, repo };
  }

  private briefing({ briefingDir, mode }: PublishSessionInfo): Promise<PublishBriefing> {
    return briefingDir === null ? Promise.resolve(NO_BRIEFING) : this.briefingOf(briefingDir, mode);
  }

  private async findings(dir: string, repo: string): Promise<string[]> {
    try {
      const { findings } = await this.audit(dir, repo);
      const lines = findings.map(
        (finding) =>
          `${finding.kind}: ${finding.path}${finding.key === undefined ? "" : ` (${finding.key})`} ${finding.detail}`,
      );
      return lines.length > MAX_LISTED
        ? [...lines.slice(0, MAX_LISTED), `and ${lines.length - MAX_LISTED} more findings`]
        : lines;
    } catch (error) {
      this.options.logger?.warn({ err: error }, "a clone could not be audited");
      return ["the clone could not be checked for git traps"];
    }
  }

  /** Everything the preview and the publish itself both look at. */
  private async inspect(info: PublishSessionInfo): Promise<{
    preview: PublishPreview;
    clone: ClonePreview;
    pull: PushTarget | undefined;
  }> {
    const briefing = await this.briefing(info);
    const wanted = safePublishBranch(briefing.base);
    const [findings, first] = await Promise.all([
      this.findings(info.dir, info.repo),
      this.options.inspector.preview(info.dir, wanted),
    ]);
    const forPick = info.briefingDir !== null;
    const isProjectChat = !forPick && info.key === info.repo;
    const target = await this.options.pulls?.pushTarget(
      info.id,
      info.repo,
      forPick ? info.key : null,
      first.branch,
    );
    const pull = typeof target === "string" ? undefined : target;
    // Compared with the branch the pull request goes into, which GitHub names.
    const pullBase = pull === undefined ? null : safePublishBranch(pull.base);
    const clone =
      pullBase === null || pullBase === first.base
        ? first
        : await this.options.inspector.preview(info.dir, pullBase);
    const blockers: string[] = [];
    if (typeof target === "string") blockers.push(cleanAuditText(target));
    else if (pull === undefined && !forPick && !isProjectChat) {
      blockers.push("This chat has no open pull request to push to.");
    }
    if (pull !== undefined && pullBase === null) {
      blockers.push("The pull request goes into a branch whose name Holt cannot use.");
    }
    if (pull !== undefined && pull.head === clone.head) {
      blockers.push(`Pull request #${pull.number} has this commit already. There is nothing new.`);
    }
    if (this.ownerUser === "") {
      blockers.push(
        "Publish is not set up: name your login user in [publish] or [owner_shell] and run deploy/provision.sh.",
      );
    }
    blockers.push(...findings.map((line) => `Workspace audit: ${cleanAuditText(line)}`));
    const { branch, base } = clone;
    if (branch === null) {
      blockers.push("The clone is on a detached HEAD. Check out your fix branch first.");
    } else if (safePublishBranch(branch) === null) {
      blockers.push("The branch name cannot be published. Rename the branch first.");
    } else if (branch === base || branch === clone.default_branch) {
      blockers.push(
        `The clone is on the default branch (${branch}). Publish only sends a fix branch: switch to one.`,
      );
    }
    if (clone.dirty) {
      const shown = clone.dirty_paths.slice(0, 5).map((path) => cleanAuditText(path, 200));
      blockers.push(
        `The clone has uncommitted changes${shown.length > 0 ? ` (${shown.join(", ")})` : ""}. Commit or remove them first.`,
      );
    }
    if (base === null || !clone.base_found) {
      blockers.push(
        `The clone has no origin/${base === null ? "<default branch>" : plain(base, 200)} to compare with.`,
      );
    } else if (branch !== null && clone.commits.length === 0) {
      blockers.push(`There are no commits on ${branch} beyond ${base}.`);
    } else if (branch !== null && !clone.unpushed) {
      blockers.push(`Everything on ${branch} is already pushed.`);
    }
    if (clone.diff_stat === "" && clone.commits.length > 0) {
      blockers.push("The changes are empty, so there is nothing to review.");
    }
    return {
      clone,
      pull,
      preview: this.build(info, briefing, clone, blockers, pull),
    };
  }

  private build(
    info: PublishSessionInfo,
    briefing: PublishBriefing,
    clone: ClonePreview,
    blockers: string[],
    pull: PushTarget | undefined,
  ): PublishPreview {
    // Commits for an open pull request need no text: nothing is written for the owner.
    const byHand = info.mode !== "draft" && pull === undefined;
    const where = info.dir;
    const login = "<your login>";
    const branch = clone.branch ?? "<branch>";
    const base = clone.base ?? "<base>";
    const name = info.repo.split("/")[1] ?? "";
    const check =
      "python3 -I <oss-scout> check-text --json --title=<title>" +
      (briefing.disclosure === null ? "" : " --disclosure=<sentence>") +
      "   (the text on standard input)";
    return {
      session_id: info.id,
      key: info.key,
      repo: info.repo,
      mode: info.mode,
      branch: clone.branch,
      base_branch: clone.default_branch,
      head: clone.head,
      clone_path: where,
      ready: blockers.length === 0,
      blockers,
      commits: clone.commits,
      authors: clone.authors,
      diff_stat: clone.diff_stat,
      diff: clone.diff,
      diff_truncated: clone.diff_truncated,
      title: byHand || pull !== undefined ? "" : briefing.title,
      body: byHand || pull !== undefined ? "" : briefing.body,
      base: clone.base,
      pr_facts: pull === undefined ? briefing.prFacts : [],
      requires_attestation: byHand,
      disclosure: pull === undefined ? briefing.disclosure : null,
      disclosure_note: pull === undefined ? briefing.disclosureNote : null,
      ...(pull === undefined
        ? {}
        : { pull: { number: pull.number, url: pull.url, title: pull.title } }),
      commands: [
        ...(pull === undefined ? [check] : []),
        `holtgit … status --porcelain, log --format=%B origin/${base}..${branch}   (a clean tree, no AI marker in a commit message)`,
        "gh api user --jq .login",
        `gh api repos/${info.repo}/compare/${base}...<origin/${base}>   (the base is really ${info.repo}'s)`,
        `gh api repos/${login}/${name} --jq .parent.full_name   (then gh repo fork ${info.repo} --clone=false --remote=false, only if you have no fork)`,
        `gh api repos/${info.repo} --jq .default_branch   (the branch is not the project's default branch)`,
        ...(pull === undefined
          ? []
          : [
              `gh api repos/${info.repo}/pulls/${pull.number}   (it is open, yours, and from this branch)`,
            ]),
        `holtgit … push fork ${branch}   (the commit you reviewed, from a private git directory; never --force)`,
        ...(pull === undefined
          ? [
              `gh pr create --repo ${info.repo} --head ${login}:${branch} --base ${base} --title=<title> --body-file <file>`,
            ]
          : []),
        `agentctl publish-record ${where} ${info.repo} ${login} ${branch} <head>   (as agent: the remote fork and the tracking, in the clone)`,
      ],
    };
  }

  async preview(sessionId: string): Promise<PreviewOutcome> {
    const info = this.session(sessionId);
    if ("ok" in info) return info;
    try {
      return { ok: true, preview: (await this.inspect(info)).preview };
    } catch (error) {
      this.options.logger?.warn({ err: error }, "a publish preview could not be built");
      return {
        ok: false,
        status: 502,
        reason: `the clone could not be read: ${plain(error instanceof Error ? error.message : "error")}`,
      };
    }
  }

  async checkText(request: PublishTextRequest): Promise<TextOutcome> {
    const info = this.session(request.session_id);
    if ("ok" in info) return info;
    const briefing = await this.briefing(info);
    try {
      const result = await this.checker(
        this.options.config.publish.oss_scout_dir,
        request.title,
        request.body,
        briefing.disclosure,
      );
      return { ok: true, result };
    } catch (error) {
      this.options.logger?.warn({ err: error }, "the text checker failed");
      return {
        ok: false,
        status: 502,
        reason: "The text checker could not be run, so nothing can be published.",
      };
    }
  }

  async publish(request: PublishRequest, context: PublishContext): Promise<PublishOutcome> {
    if (this.stale(context.signedInAt)) {
      const hours = publishMaxSessionAgeHours(this.options.config);
      return {
        ok: false,
        status: 403,
        reason: `This sign-in is older than ${hours} hours. Pair this browser again with a fresh pairing code to publish.`,
      };
    }
    const info = this.session(request.session_id);
    if ("ok" in info) return info;
    const slot = info.repo.toLowerCase();
    if (this.running.has(slot)) {
      return { ok: false, status: 409, reason: "A publish of this project is running already." };
    }
    this.running.add(slot);
    try {
      return await this.run(info, request, context);
    } finally {
      this.running.delete(slot);
    }
  }

  private async run(
    info: PublishSessionInfo,
    request: PublishRequest,
    context: PublishContext,
  ): Promise<PublishOutcome> {
    let found: Awaited<ReturnType<PublishService["inspect"]>>;
    try {
      found = await this.inspect(info);
    } catch (error) {
      this.options.logger?.warn({ err: error }, "a clone could not be read to publish");
      return {
        ok: false,
        status: 502,
        reason: `the clone could not be read: ${plain(error instanceof Error ? error.message : "error")}`,
      };
    }
    const { preview, clone, pull } = found;
    if (!preview.ready || clone.branch === null || clone.base === null || clone.head === null) {
      return {
        ok: false,
        status: 409,
        reason: preview.blockers[0] ?? "Nothing can be published from this clone.",
        problems: preview.blockers,
      };
    }
    if (clone.head !== request.head) {
      return {
        ok: false,
        status: 409,
        reason:
          "The branch moved since you reviewed it. Open Publish again to review the new commits.",
      };
    }
    if (preview.requires_attestation && request.attested !== true) {
      return {
        ok: false,
        status: 422,
        reason: 'Tick "I wrote this text myself" first: this project\'s text is yours to write.',
      };
    }
    if (pull !== undefined && (request.title !== "" || request.body !== "")) {
      return {
        ok: false,
        status: 409,
        reason: `Pull request #${pull.number} is open for this branch, so your text would not be sent. Open Publish again.`,
      };
    }
    let checked: PublishTextResponse = { ok: true, problems: [] };
    try {
      // Without a pull request to add to, an empty text is the checker's to refuse.
      if (pull === undefined)
        checked = await this.checker(
          this.options.config.publish.oss_scout_dir,
          request.title,
          request.body,
          preview.disclosure,
        );
    } catch (error) {
      this.options.logger?.warn({ err: error }, "the text checker failed");
      return {
        ok: false,
        status: 502,
        reason: "The text checker could not be run, so nothing was published.",
      };
    }
    if (!checked.ok) {
      return {
        ok: false,
        status: 422,
        reason: "The text check refused the title or text.",
        problems: checked.problems,
      };
    }

    const title = textFingerprint(request.title);
    const body = textFingerprint(request.body);
    const detail = {
      key: info.key,
      session_id: info.id,
      branch: clone.branch,
      base: clone.base,
      title_length: title.bytes,
      title_sha256: title.sha256,
      body_length: body.bytes,
      body_sha256: body.sha256,
      attested: request.attested === true,
      ...(pull === undefined ? {} : { pull: pull.number }),
    };
    const row = (
      action: "publish.start" | "publish.push" | "publish.pr",
      result: "ok" | "error",
      extra = {},
    ) =>
      this.options.audit({
        actor: context.actor,
        peer: context.peer,
        action,
        target: info.key,
        result,
        detail: { ...detail, ...extra },
      });
    // Before anything is sent: a publish with no record does not happen.
    if (!row("publish.start", "ok").ok) {
      return {
        ok: false,
        status: 502,
        reason: "The audit log could not be written, so nothing was published.",
      };
    }

    let printed: string;
    try {
      printed = await this.options.runner({
        user: this.ownerUser,
        path: this.options.config.publish.ownerctl_path,
        stdin: JSON.stringify({
          key: info.key,
          repo: info.repo,
          branch: clone.branch,
          base: clone.base,
          head: clone.head,
          clone_path: info.dir,
          title: request.title,
          body: request.body,
          disclosure: preview.disclosure,
          ...(pull === undefined ? {} : { pull: pull.number }),
        }),
      });
    } catch (error) {
      row("publish.push", "error");
      return {
        ok: false,
        status: 502,
        reason: plain(error instanceof Error ? error.message : "ownerctl failed"),
      };
    }
    let json: unknown;
    try {
      json = JSON.parse(printed);
    } catch {
      json = undefined;
    }
    const answer = ownerctlAnswerSchema.safeParse(json);
    if (!answer.success) {
      row("publish.push", "error");
      return {
        ok: false,
        status: 502,
        reason: "ownerctl did not give an answer Holt understands.",
      };
    }
    if (!answer.data.ok) {
      const refused = answer.data;
      row("publish.push", refused.pushed ? "ok" : "error");
      if (refused.pushed && pull === undefined) row("publish.pr", "error");
      const problems = [...refused.problems, ...refused.findings].map((line) => plain(line, 500));
      return {
        ok: false,
        status: 502,
        reason: refused.pushed
          ? `The branch is on your fork, but the pull request was not opened: ${plain(refused.reason)}`
          : plain(refused.reason),
        ...(problems.length === 0 ? {} : { problems: problems.slice(0, MAX_LISTED) }),
      };
    }
    const { login, ...printedResult } = answer.data;
    const result = publishResponseSchema.safeParse({ ...printedResult, key: info.key });
    // Exactly one pull request of this project: no other path, query or fragment.
    const expected = new RegExp(
      `^https://github\\.com/${escapeRegExp(info.repo)}/pull/${pull?.number ?? "[0-9]+"}$`,
      "i",
    );
    if (
      !result.success ||
      !expected.test(printedResult.pr_url) ||
      !expected.test(result.data.pr_url)
    ) {
      row("publish.push", "ok");
      if (pull === undefined) row("publish.pr", "error");
      return {
        ok: false,
        status: 502,
        reason:
          "The branch was pushed, but the pull request address is not one Holt trusts. Look on GitHub.",
      };
    }
    row("publish.push", "ok");
    if (pull === undefined) row("publish.pr", "ok", { pr_url: result.data.pr_url });
    // So cleanup and the preview know the commits are on the fork. The pull
    // request is open: if this fails, only the bookkeeping is missing.
    try {
      await this.options.inspector.record(info.dir, {
        repo: info.repo,
        login,
        branch: clone.branch,
        head: clone.head,
      });
    } catch (error) {
      this.options.logger?.warn({ err: error }, "the clone could not be told about the publish");
    }
    const number = result.data.pr_url.slice(result.data.pr_url.lastIndexOf("/") + 1);
    try {
      this.options.pulls?.published(
        `${info.repo}#${number}`,
        info.briefingDir === null ? null : info.key,
        info.id,
      );
    } catch (error) {
      this.options.logger?.warn(
        { err: error },
        "the pull request could not be put on Scout's list",
      );
    }
    return { ok: true, result: result.data };
  }
}
