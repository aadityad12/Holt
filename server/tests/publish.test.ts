import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  publishErrorSchema,
  publishPreviewSchema,
  publishResponseSchema,
  publishTextResponseSchema,
  type PublishPreview,
} from "@holt/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createAudit, type AuditRow } from "../src/audit.js";
import { formatPairingCode } from "../src/auth/codes.js";
import { createPairingCode } from "../src/auth/pairing.js";
import { openDatabase } from "../src/db.js";
import { buildApp, listRoutes } from "../src/http.js";
import { createTailnetIdentity } from "../src/identity/tailscale.js";
import { createLogger } from "../src/logger.js";
import { migrate } from "../src/migrate.js";
import { readPublishBriefing } from "../src/publish/briefing.js";
import {
  createCloneInspector,
  type ClonePreview,
  type PublishRecord,
} from "../src/publish/inspect.js";
import { createOwnerctlRunner, type OwnerctlCall } from "../src/publish/runner.js";
import {
  PublishService,
  type PublishServiceOptions,
  type PublishSessionInfo,
} from "../src/publish/service.js";
import type { PushTarget } from "../src/scout/pulls/service.js";
import type { CloneAudit } from "../src/workspaces/audit-clone.js";
import { OWNER_LOGIN, startFakeLocalApi, whoisBody } from "./fake-localapi.js";
import { createLogCapture, makeTempDir } from "./helpers.js";
import { SESSION } from "./terminal-helpers.js";

const ORIGIN = "https://holt.example.ts.net";
const PHONE = "100.64.0.2";
const HOUR = 60 * 60 * 1000;
const CONTRIB = "/srv/agent/oss-contrib";
const HEAD = "a".repeat(40);
const DISCLOSURE = "Disclosure: I used an assistant, and I read every line.";
const PR_URL = "https://github.com/octo/widgets/pull/7";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) {
    await fn();
  }
});

function cloneState(overrides: Partial<ClonePreview> = {}): ClonePreview {
  return {
    branch: "fix/widget",
    default_branch: "main",
    base: "main",
    head: HEAD,
    dirty: false,
    dirty_paths: [],
    base_found: true,
    unpushed: true,
    commits: ["aaaaaaa Fix the widget"],
    authors: ["Aadi <aadi@example.com>"],
    diff_stat: " widget.js | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)",
    diff: "diff --git a/widget.js b/widget.js\n+<script>alert(1)</script>\n",
    diff_truncated: false,
    ...overrides,
  };
}

interface Options {
  review?: PublishSessionInfo["review"];
  mode?: PublishSessionInfo["mode"];
  clone?: Partial<ClonePreview>;
  ownerUser?: string;
  disclosure?: string | null;
  findings?: CloneAudit["findings"];
  answer?: string | (() => string);
  now?: () => number;
  auditFails?: boolean;
  recordFails?: boolean;
  /** The session's folder, when it is not the project's main clone. */
  dir?: string;
  /** A chat that is not of a pick. */
  plain?: boolean;
  pulls?: PublishServiceOptions["pulls"];
}

/** A service over fakes: nothing here runs git, sudo or gh. */
function build(options: Options = {}) {
  const db = openDatabase(makeTempDir());
  migrate(db);
  const capture = createLogCapture();
  const logger = createLogger("debug", capture.stream);
  const real = createAudit({ db, logger });
  const calls: OwnerctlCall[] = [];
  const inspected: { dir: string; base: string | null }[] = [];
  const recorded: { dir: string; record: PublishRecord }[] = [];
  const warnings: string[] = [];
  const mode = options.mode ?? "draft";
  const info: PublishSessionInfo = {
    id: SESSION,
    key: "octo/widgets#1",
    repo: "octo/widgets",
    mode,
    dir: options.dir ?? `${CONTRIB}/octo__widgets`,
    briefingDir: "/nonexistent",
    status: "running",
    review: options.review,
  };
  const service = new PublishService({
    config: {
      publish: {
        unix_user: options.ownerUser ?? "aadi",
        oss_scout_dir: "/opt/oss-scout",
        ownerctl_path: "/usr/local/libexec/holt/ownerctl",
      },
      owner_shell: {
        enabled: false,
        unix_user: "",
        max_session_age_hours: 12,
        socket_dir: "/srv/holt/owner-tmux",
      },
    },
    sessions: {
      publishInfo: (id) =>
        id !== SESSION
          ? undefined
          : options.plain === true
            ? { ...info, key: null, repo: null, briefingDir: null }
            : info,
    },
    inspector: {
      preview: async (dir, base) => {
        inspected.push({ dir, base });
        return cloneState(options.clone);
      },
      record: async (dir, record) => {
        recorded.push({ dir, record });
        if (options.recordFails === true) throw new Error("agentctl publish-record failed");
      },
    },
    runner: async (call) => {
      calls.push(call);
      const answer =
        typeof options.answer === "function"
          ? options.answer()
          : (options.answer ??
            JSON.stringify({
              ok: true,
              pr_url: PR_URL,
              branch: "fix/widget",
              base: "main",
              login: "aadi-gh",
            }));
      return answer;
    },
    audit: (entry) => (options.auditFails === true ? { ok: false } : real(entry)),
    auditClone: async () => ({ findings: options.findings ?? [] }) as CloneAudit,
    readBriefing: async () => ({
      title: mode === "draft" ? "Fix the widget" : "",
      body: mode === "draft" ? `Fixes the widget.\n\n${DISCLOSURE}` : "",
      base: "main",
      disclosure:
        options.disclosure === undefined
          ? mode === "draft"
            ? DISCLOSURE
            : null
          : options.disclosure,
      disclosureNote: "Say if AI helped.",
      prFacts: mode === "draft" ? [] : ["The maintainers want a test."],
    }),
    checkText: async (_dir, title, body, disclosure) => {
      const problems: string[] = [];
      if (/co-authored-by/i.test(body)) problems.push("the text has a co-author trailer");
      if (body.includes("\u{1F916}")) problems.push("the text has a robot emoji");
      if (disclosure !== null && !body.includes(disclosure))
        problems.push("the disclosure is missing");
      if (title === null || title.trim() === "") problems.push("the title is empty");
      return { ok: problems.length === 0, problems };
    },
    contribDir: CONTRIB,
    pulls: options.pulls,
    logger: { warn: (_fields, message) => warnings.push(message) },
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  cleanup.push(() => {
    db.close();
  });
  const rows = (action: string) =>
    db.prepare("SELECT * FROM audit WHERE action = ? ORDER BY id").all(action) as AuditRow[];
  return { service, db, calls, inspected, recorded, warnings, rows };
}

const context = (signedInAt = new Date().toISOString()) => ({
  actor: "owner:phone",
  peer: PHONE,
  signedInAt,
});
const request = (over: Record<string, unknown> = {}) => ({
  session_id: SESSION,
  title: "Fix the widget",
  body: `Fixes the widget.\n\n${DISCLOSURE}`,
  head: HEAD,
  ...over,
});

async function preview(options: Options = {}): Promise<PublishPreview> {
  const { service } = build(options);
  const outcome = await service.preview(SESSION);
  if (!outcome.ok) throw new Error(outcome.reason);
  return outcome.preview;
}

describe("the preview", () => {
  it("is ready for a clean fix branch and carries the reviewed commit", async () => {
    const found = await preview();
    expect(publishPreviewSchema.parse(found)).toEqual(found);
    expect(found.ready).toBe(true);
    expect(found.blockers).toEqual([]);
    expect(found.head).toBe(HEAD);
    expect(found.branch).toBe("fix/widget");
    expect(found.authors).toEqual(["Aadi <aadi@example.com>"]);
    expect(found.diff).toContain("+<script>alert(1)</script>");
    expect(found.commands.some((line) => line.includes("push fork"))).toBe(true);
    expect(
      found.commands.some((line) => /push (?:-u fork )?\S+ *--force|push --force/.test(line)),
    ).toBe(false);
    expect(found.commands.join("\n")).toContain("never --force");
  });

  it("prefills a draft and asks for no attestation", async () => {
    const found = await preview({ mode: "draft" });
    expect(found.title).toBe("Fix the widget");
    expect(found.body).toContain(DISCLOSURE);
    expect(found.disclosure).toBe(DISCLOSURE);
    expect(found.requires_attestation).toBe(false);
    expect(found.pr_facts).toEqual([]);
  });

  it.each(["pair", "own"] as const)(
    "leaves %s text empty, shows the facts and needs the owner's attestation",
    async (mode) => {
      const found = await preview({ mode });
      expect(found.title).toBe("");
      expect(found.body).toBe("");
      expect(found.requires_attestation).toBe(true);
      expect(found.pr_facts).toEqual(["The maintainers want a test."]);
      expect(found.disclosure).toBeNull();
      expect(found.disclosure_note).toBe("Say if AI helped.");
    },
  );

  it.each([
    ["a dirty tree", { dirty: true, dirty_paths: ["a.js"] }, "uncommitted changes (a.js)"],
    ["the default branch", { branch: "main" }, "default branch"],
    ["a detached HEAD", { branch: null }, "detached HEAD"],
    ["no unpushed commits", { unpushed: false }, "already pushed"],
    ["no commits", { commits: [], unpushed: false }, "no commits"],
    ["a missing base", { base_found: false }, "to compare with"],
    ["an empty diff", { diff_stat: "" }, "changes are empty"],
    ["a bad branch name", { branch: "a;b" }, "cannot be published"],
  ] as [string, Partial<ClonePreview>, string][])(
    "is blocked by %s",
    async (_name, clone, text) => {
      const found = await preview({ clone });
      expect(found.ready).toBe(false);
      expect(found.blockers.join("\n")).toContain(text);
    },
  );

  it("is blocked by what the workspace audit finds, such as a planted pre-push hook", async () => {
    const found = await preview({
      findings: [
        { kind: "hook", path: ".git/hooks/pre-push", detail: "is an executable hook" },
      ] as CloneAudit["findings"],
    });
    expect(found.ready).toBe(false);
    expect(found.blockers.join("\n")).toContain("pre-push");
  });

  it("is blocked when no owner user is configured", async () => {
    const found = await preview({ ownerUser: "" });
    expect(found.ready).toBe(false);
    expect(found.blockers.join("\n")).toContain("not set up");
  });

  it("answers 404 for an unknown session", async () => {
    const { service } = build();
    expect(await service.preview("holt-ffffffff")).toMatchObject({ ok: false, status: 404 });
  });
});

describe("checking text", () => {
  it.each([
    [
      "a co-author trailer",
      { body: `x\n\nCo-Authored-By: Someone <a@b.c>\n${DISCLOSURE}` },
      "co-author",
    ],
    ["a robot emoji", { body: `\u{1F916} ${DISCLOSURE}` }, "robot"],
    ["a missing disclosure", { body: "Fixes it." }, "disclosure"],
  ])("refuses %s", async (_name, over, text) => {
    const { service } = build();
    const outcome = await service.checkText({
      session_id: SESSION,
      title: "T",
      body: String(over.body),
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(publishTextResponseSchema.parse(outcome.result).ok).toBe(false);
    expect(outcome.result.problems.join("\n")).toContain(text);
  });
});

describe("publishing", () => {
  it("does all of it in the separate copy of a session that has one", async () => {
    const dir = `${CONTRIB}/copy-0a1b2c3d`;
    const t = build({ dir });
    expect((await t.service.publish(request(), context())).ok).toBe(true);
    expect(JSON.parse(t.calls[0]!.stdin)).toMatchObject({ clone_path: dir, repo: "octo/widgets" });
    expect(new Set(t.inspected.map((seen) => seen.dir))).toEqual(new Set([dir]));
    expect(t.recorded.map((seen) => seen.dir)).toEqual([dir]);
    // The same checks stop it there as in the main clone.
    for (const blocked of [
      { clone: { dirty: true, dirty_paths: ["a"] } },
      { findings: [{ kind: "hook" as const, path: `${dir}/.git/hooks/pre-push`, detail: "x" }] },
    ]) {
      const refused = build({ dir, ...blocked });
      expect((await refused.service.publish(request(), context())).ok).toBe(false);
      expect(refused.calls).toEqual([]);
    }
  });

  it("runs ownerctl once with the reviewed commit and audits lengths and hashes, not words", async () => {
    const t = build();
    const outcome = await t.service.publish(request(), context());
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(publishResponseSchema.parse(outcome.result).pr_url).toBe(PR_URL);
    expect(t.calls).toHaveLength(1);
    const call = t.calls[0]!;
    expect(call.user).toBe("aadi");
    expect(call.path).toBe("/usr/local/libexec/holt/ownerctl");
    expect(JSON.parse(call.stdin)).toEqual({
      key: "octo/widgets#1",
      repo: "octo/widgets",
      branch: "fix/widget",
      base: "main",
      head: HEAD,
      clone_path: `${CONTRIB}/octo__widgets`,
      title: "Fix the widget",
      body: `Fixes the widget.\n\n${DISCLOSURE}`,
      disclosure: DISCLOSURE,
    });
    const everything = JSON.stringify(t.db.prepare("SELECT * FROM audit").all());
    expect(everything).not.toContain("Fix the widget");
    expect(everything).not.toContain(DISCLOSURE);
    expect(t.rows("publish.start")).toHaveLength(1);
    expect(t.rows("publish.push")[0]?.result).toBe("ok");
    const pr = t.rows("publish.pr")[0]!;
    expect(pr.result).toBe("ok");
    const detail = JSON.parse(pr.detail) as Record<string, unknown>;
    expect(detail["pr_url"]).toBe(PR_URL);
    expect(detail["title_length"]).toBe("Fix the widget".length);
    expect(String(detail["body_sha256"])).toMatch(/^[0-9a-f]{64}$/);
    expect(detail).not.toHaveProperty("title");
    expect(detail).not.toHaveProperty("body");
  });

  it("refuses a sign-in older than the limit with 403 and runs nothing", async () => {
    const now = Date.now();
    const t = build({ now: () => now });
    const old = new Date(now - 12.01 * HOUR).toISOString();
    expect(await t.service.publish(request(), context(old))).toMatchObject({
      ok: false,
      status: 403,
    });
    const fresh = new Date(now - 11.9 * HOUR).toISOString();
    expect((await t.service.publish(request(), context(fresh))).ok).toBe(true);
    expect(t.calls).toHaveLength(1);
  });

  it("needs the attestation for text the owner writes", async () => {
    const t = build({ mode: "own", disclosure: null });
    expect(await t.service.publish(request({ body: "Mine." }), context())).toMatchObject({
      ok: false,
      status: 422,
    });
    expect(
      (await t.service.publish(request({ body: "Mine.", attested: true }), context())).ok,
    ).toBe(true);
    expect(t.calls).toHaveLength(1);
  });

  it("refuses text the check refuses, with the problems, and runs nothing", async () => {
    const t = build();
    const outcome = await t.service.publish(request({ body: "no disclosure here" }), context());
    expect(outcome).toMatchObject({ ok: false, status: 422 });
    if (outcome.ok) return;
    expect(outcome.problems?.join("\n")).toContain("disclosure");
    expect(t.calls).toEqual([]);
    expect(t.rows("publish.start")).toEqual([]);
  });

  it("refuses when the branch moved since the review", async () => {
    const t = build({ clone: { head: "b".repeat(40) } });
    expect(await t.service.publish(request(), context())).toMatchObject({ ok: false, status: 409 });
    expect(t.calls).toEqual([]);
  });

  it("refuses a blocked clone", async () => {
    const t = build({ clone: { dirty: true } });
    expect(await t.service.publish(request(), context())).toMatchObject({ ok: false, status: 409 });
    expect(t.calls).toEqual([]);
  });

  it("writes nothing if the audit log cannot be written", async () => {
    const t = build({ auditFails: true });
    expect(await t.service.publish(request(), context())).toMatchObject({ ok: false, status: 502 });
    expect(t.calls).toEqual([]);
  });

  it("allows one publish of a project at a time", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const t = build();
    // A runner that waits.
    const slow = new PublishService({
      ...(t.service as unknown as { options: ConstructorParameters<typeof PublishService>[0] })
        .options,
      runner: async () => {
        await gate;
        return JSON.stringify({
          ok: true,
          pr_url: PR_URL,
          branch: "fix/widget",
          base: "main",
          login: "aadi-gh",
        });
      },
    });
    const first = slow.publish(request(), context());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await slow.publish(request(), context())).toMatchObject({ ok: false, status: 409 });
    release();
    expect((await first).ok).toBe(true);
  });

  it("reports a refusal from ownerctl, and a push without a pull request", async () => {
    const refused = build({
      answer: JSON.stringify({
        ok: false,
        reason: "the gh login is missing",
        pushed: false,
        problems: [],
        findings: [],
      }),
    });
    expect(await refused.service.publish(request(), context())).toMatchObject({
      ok: false,
      status: 502,
      reason: "the gh login is missing",
    });
    expect(refused.rows("publish.push")[0]?.result).toBe("error");
    expect(refused.rows("publish.pr")).toEqual([]);

    const half = build({
      answer: JSON.stringify({
        ok: false,
        reason: "pr create failed",
        pushed: true,
        problems: [],
        findings: [],
      }),
    });
    const outcome = await half.service.publish(request(), context());
    expect(outcome).toMatchObject({ ok: false, status: 502 });
    if (!outcome.ok) expect(outcome.reason).toContain("on your fork");
    expect(half.rows("publish.push")[0]?.result).toBe("ok");
    expect(half.rows("publish.pr")[0]?.result).toBe("error");
  });

  it.each([
    ["not json", "oops"],
    [
      "a field too many",
      JSON.stringify({ ok: true, pr_url: PR_URL, branch: "b", base: "m", login: "me", x: 1 }),
    ],
    [
      "a login that is not one",
      JSON.stringify({ ok: true, pr_url: PR_URL, branch: "b", base: "m", login: "../x" }),
    ],
  ])("does not trust an answer that is %s", async (_name, answer) => {
    const t = build({ answer });
    expect(await t.service.publish(request(), context())).toMatchObject({ ok: false, status: 502 });
  });

  it.each([
    "https://github.com/other/repo/pull/7",
    "https://evil.example/octo/widgets/pull/7",
    "http://github.com/octo/widgets/pull/7",
    "https://github.com/octo/widgets/pull/7/../../../other/repo/pull/1",
    "https://github.com/octo/widgets/pull/7/files",
    "https://github.com/octo/widgets/pull/7?x=1",
    "https://github.com/octo/widgets/pull/7#top",
    "https://github.com/octo/widgets/pull/",
    "https://github.com/octo/widgets/pull/7x",
    "https://github.com/octo/widgets/issues/7",
    "https://github.com/octo/widgetsx/pull/7",
    "https://github.com/octo/widgets/pull/7\n",
    "https://user@github.com/octo/widgets/pull/7",
  ])("does not trust the address %s", async (url) => {
    const t = build({
      answer: JSON.stringify({ ok: true, pr_url: url, branch: "b", base: "m", login: "me" }),
    });
    expect(await t.service.publish(request(), context())).toMatchObject({ ok: false, status: 502 });
    expect(t.rows("publish.pr")[0]?.result).toBe("error");
    expect(t.recorded).toEqual([]);
  });

  it("trusts the address of a pull request of the project, in any case", async () => {
    const t = build({
      answer: JSON.stringify({
        ok: true,
        pr_url: "https://github.com/Octo/Widgets/pull/12",
        branch: "b",
        base: "m",
        login: "me",
      }),
    });
    expect(await t.service.publish(request(), context())).toMatchObject({ ok: true });
  });

  it("tells the clone about the fork once the pull request is open, through agent", async () => {
    const t = build();
    const outcome = await t.service.publish(request(), context());
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.result).not.toHaveProperty("login");
    expect(t.recorded).toEqual([
      {
        dir: `${CONTRIB}/octo__widgets`,
        record: { repo: "octo/widgets", login: "aadi-gh", branch: "fix/widget", head: HEAD },
      },
    ]);
  });

  it("does not tell the clone when nothing was published", async () => {
    const t = build({
      answer: JSON.stringify({
        ok: false,
        reason: "pr create failed",
        pushed: true,
        problems: [],
        findings: [],
      }),
    });
    await t.service.publish(request(), context());
    expect(t.recorded).toEqual([]);
  });

  it("is still a success when only the clone's bookkeeping fails", async () => {
    const t = build({ recordFails: true });
    expect(await t.service.publish(request(), context())).toMatchObject({ ok: true });
    expect(t.warnings).toContain("the clone could not be told about the publish");
    expect(t.rows("publish.pr")[0]?.result).toBe("ok");
  });
});

describe("a push to an open pull request", () => {
  const target: PushTarget = {
    key: "octo/widgets#7",
    repo: "octo/widgets",
    number: 7,
    url: PR_URL,
    title: "Fix the widget",
    branch: "fix/widget",
    base: "main",
    head: "c".repeat(40),
  };
  const follower = (
    answer: PushTarget | string | undefined = target,
    keyOfChat: string | undefined = "octo/widgets#7",
  ) => {
    const asked: unknown[][] = [];
    const listed: unknown[][] = [];
    return {
      asked,
      listed,
      follows: (key: string) => key === target.key,
      keyOfChat: () => keyOfChat,
      pushTarget: async (...args: unknown[]) => {
        asked.push(args);
        return answer;
      },
      published: (...args: unknown[]) => void listed.push(args),
    };
  };
  const commits = { title: "", body: "" };

  it("publishes nothing from a chat that reviews somebody else's pull request", async () => {
    const pulls = follower();
    const review = { key: "octo/widgets#9", head: "d".repeat(40), base: "main" };
    const theirs = build({ pulls, review });
    expect(await theirs.service.preview(SESSION)).toMatchObject({ ok: false, status: 409 });
    expect(await theirs.service.publish(request(commits), context())).toMatchObject({
      ok: false,
      reason: expect.stringContaining("not yours"),
    });
    expect(theirs.calls).toEqual([]);
    const mine = build({ pulls, review: { ...review, key: "octo/widgets#7" } });
    expect(await mine.service.preview(SESSION)).toMatchObject({ ok: true });
  });

  it("asks for no text and no attestation, and names the pull request", async () => {
    const pulls = follower();
    const shown = await preview({ mode: "own", pulls });
    expect(shown).toMatchObject({
      ready: true,
      title: "",
      body: "",
      requires_attestation: false,
      disclosure: null,
      pr_facts: [],
      pull: { number: 7, url: PR_URL, title: "Fix the widget" },
    });
    expect(shown.commands.join("\n")).toContain("repos/octo/widgets/pulls/7");
    expect(shown.commands.join("\n")).not.toContain("gh pr create");
    expect(pulls.asked).toEqual([[SESSION, "octo/widgets", "octo/widgets#1", "fix/widget"]]);
  });

  it("sends ownerctl the number and no text, and records no new pull request", async () => {
    const pulls = follower();
    const t = build({ pulls });
    expect(await t.service.publish(request(commits), context())).toMatchObject({ ok: true });
    expect(JSON.parse(t.calls[0]!.stdin)).toMatchObject({
      title: "",
      body: "",
      disclosure: null,
      pull: 7,
    });
    expect(JSON.parse(t.rows("publish.push")[0]!.detail)).toMatchObject({ pull: 7 });
    expect(t.rows("publish.pr")).toEqual([]);
    expect(pulls.listed).toEqual([["octo/widgets#7", "octo/widgets#1", SESSION]]);
  });

  it("works from a chat that was begun for the pull request and not for a pick", async () => {
    const pulls = follower();
    const t = build({ plain: true, pulls });
    expect(await t.service.publish(request(commits), context())).toMatchObject({ ok: true });
    expect(pulls.asked[0]).toEqual([SESSION, "octo/widgets", null, "fix/widget"]);
    expect(pulls.listed).toEqual([["octo/widgets#7", null, SESSION]]);
  });

  it("refuses any other chat without a pick", async () => {
    const t = build({ plain: true, pulls: { ...follower(), keyOfChat: () => undefined } });
    expect(await t.service.preview(SESSION)).toMatchObject({ ok: false, status: 409 });
    const gone = build({
      plain: true,
      pulls: { ...follower(), pushTarget: async () => undefined },
    });
    expect(await gone.service.publish(request(commits), context())).toMatchObject({
      ok: false,
      status: 409,
      reason: "This chat has no open pull request to push to.",
    });
    expect(gone.calls).toEqual([]);
  });

  it.each([
    ["the follower's reason", follower("Pull request #7 is closed already."), "closed already"],
    ["a commit it has", follower({ ...target, head: HEAD }), "has this commit already"],
    ["a base Holt cannot name", follower({ ...target, base: "../main" }), "cannot use"],
  ])("is blocked by %s", async (_name, pulls, reason) => {
    const t = build({ pulls });
    const outcome = await t.service.publish(request(commits), context());
    expect(outcome).toMatchObject({ ok: false, status: 409 });
    expect(outcome.ok ? "" : outcome.reason).toContain(reason);
    expect(t.calls).toEqual([]);
  });

  it("compares with the branch the pull request goes into", async () => {
    const t = build({ pulls: follower({ ...target, base: "release-2" }) });
    await t.service.preview(SESSION);
    expect(t.inspected.map(({ base }) => base)).toEqual(["main", "release-2"]);
  });

  it("does not drop a text written for a new pull request", async () => {
    const t = build({ pulls: follower() });
    expect(await t.service.publish(request(), context())).toMatchObject({ ok: false, status: 409 });
    expect(t.calls).toEqual([]);
  });

  it("does not open one without a text when the pull request is gone", async () => {
    const t = build({ pulls: { ...follower(), pushTarget: async () => undefined } });
    expect(await t.service.publish(request(commits), context())).toMatchObject({
      ok: false,
      status: 422,
    });
    expect(t.calls).toEqual([]);
  });

  it("does not trust the address of another pull request", async () => {
    const answer = JSON.stringify({
      ok: true,
      pr_url: "https://github.com/octo/widgets/pull/8",
      branch: "b",
      base: "m",
      login: "me",
    });
    const pulls = follower();
    const t = build({ pulls, answer });
    expect(await t.service.publish(request(commits), context())).toMatchObject({ status: 502 });
    expect(pulls.listed).toEqual([]);
  });

  it("puts a new pull request on Scout's list, and is a success when that fails", async () => {
    const pulls = { ...follower(), pushTarget: async () => undefined };
    expect(await build({ pulls }).service.publish(request(), context())).toMatchObject({
      ok: true,
    });
    expect(pulls.listed).toEqual([["octo/widgets#7", "octo/widgets#1", SESSION]]);
    const broken = build({
      pulls: {
        ...pulls,
        published: () => {
          throw new Error("disk full");
        },
      },
    });
    expect(await broken.service.publish(request(), context())).toMatchObject({ ok: true });
    expect(broken.warnings).toHaveLength(1);
  });
});

describe("the runner", () => {
  it("runs sudo -n -u <owner> <ownerctl> publish with the request on stdin and no shell", async () => {
    const seen: { file: string; args: string[]; stdin: string }[] = [];
    const runner = createOwnerctlRunner({
      spawn: (file, args) => {
        const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
        const stdin = new PassThrough();
        let text = "";
        stdin.on("data", (chunk: Buffer) => {
          text += chunk.toString();
        });
        const stdout = new PassThrough();
        child["stdin"] = stdin;
        child["stdout"] = stdout;
        child["stderr"] = new PassThrough();
        child["kill"] = () => true;
        stdin.on("end", () => {
          seen.push({ file, args, stdin: text });
          stdout.end('{"ok":true}');
          setImmediate(() => child.emit("close", 0));
        });
        return child as never;
      },
    });
    const printed = await runner({
      user: "aadi",
      path: "/usr/local/libexec/holt/ownerctl",
      stdin: '{"a":1}',
    });
    expect(printed).toBe('{"ok":true}');
    expect(seen).toEqual([
      {
        file: "/usr/bin/sudo",
        args: ["-n", "-u", "aadi", "/usr/local/libexec/holt/ownerctl", "publish"],
        stdin: '{"a":1}',
      },
    ]);
  });
});

describe("the inspector", () => {
  it("runs agentctl publish-preview as agent, with the base as the last argument", async () => {
    const seen: string[][] = [];
    const inspector = createCloneInspector({
      execFile: async (file, args) => {
        seen.push([file, ...args]);
        return { stdout: JSON.stringify(cloneState()) };
      },
    });
    await inspector.preview(`${CONTRIB}/octo__widgets`, "main");
    await inspector.preview(`${CONTRIB}/octo__widgets`, null);
    expect(seen[0]?.slice(0, 5)).toEqual([
      "/usr/bin/sudo",
      "-n",
      "-u",
      "agent",
      expect.stringContaining("agentctl"),
    ]);
    expect(seen[0]?.slice(5)).toEqual(["publish-preview", `${CONTRIB}/octo__widgets`, "main"]);
    expect(seen[1]?.slice(5)).toEqual(["publish-preview", `${CONTRIB}/octo__widgets`]);
  });

  it("runs agentctl publish-record as agent, with the five values after it", async () => {
    const seen: string[][] = [];
    const inspector = createCloneInspector({
      execFile: async (file, args) => {
        seen.push([file, ...args]);
        return { stdout: "recorded\n" };
      },
    });
    await inspector.record(`${CONTRIB}/octo__widgets`, {
      repo: "octo/widgets",
      login: "me",
      branch: "fix/widget",
      head: HEAD,
    });
    expect(seen[0]?.slice(0, 5)).toEqual([
      "/usr/bin/sudo",
      "-n",
      "-u",
      "agent",
      expect.stringContaining("agentctl"),
    ]);
    expect(seen[0]?.slice(5)).toEqual([
      "publish-record",
      `${CONTRIB}/octo__widgets`,
      "octo/widgets",
      "me",
      "fix/widget",
      HEAD,
    ]);
  });

  it("reports a failed publish-record, and refuses a directory it cannot name", async () => {
    const inspector = createCloneInspector({
      execFile: async () => {
        throw Object.assign(new Error("x"), { stderr: "agentctl: the branch moved\n" });
      },
    });
    const record = { repo: "o/r", login: "me", branch: "b", head: HEAD };
    await expect(inspector.record(`${CONTRIB}/a`, record)).rejects.toThrow(/the branch moved/);
    await expect(inspector.record("relative", record)).rejects.toThrow(/bad directory/);
  });

  it("refuses output that is not a preview", async () => {
    const inspector = createCloneInspector({
      execFile: async () => ({ stdout: '{"branch":"x"}' }),
    });
    await expect(inspector.preview(`${CONTRIB}/a`, null)).rejects.toThrow(
      /did not print a preview/,
    );
  });
});

describe("the briefing", () => {
  it("reads pr.json for a draft and the facts for the others", async () => {
    const dir = makeTempDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "briefing.json"),
      JSON.stringify({ ai_disclosure: "Say it.", pr_facts: ["one", 2, "three"] }),
    );
    writeFileSync(
      join(dir, "pr.json"),
      JSON.stringify({ title: "T", body: "B", base: "main", disclosure: "D" }),
    );
    expect(await readPublishBriefing(dir, "draft")).toEqual({
      title: "T",
      body: "B",
      base: "main",
      disclosure: "D",
      disclosureNote: "Say it.",
      prFacts: [],
    });
    expect(await readPublishBriefing(dir, "pair")).toEqual({
      title: "",
      body: "",
      base: null,
      disclosure: null,
      disclosureNote: "Say it.",
      prFacts: ["one", "three"],
    });
  });

  it("is empty when the folder is missing", async () => {
    expect(await readPublishBriefing("/nonexistent/x", "draft")).toMatchObject({
      title: "",
      disclosure: null,
      prFacts: [],
    });
  });
});

describe("the routes", () => {
  async function rig(options: Options & { isAgentRequest?: () => boolean } = {}) {
    const fake = await startFakeLocalApi({ nodes: { [`${PHONE}:0`]: whoisBody(OWNER_LOGIN) } });
    const t = build(options);
    const capture = createLogCapture();
    const logger = createLogger("debug", capture.stream);
    const audit = createAudit({ db: t.db, logger });
    const identity = createTailnetIdentity({
      ownerLogin: OWNER_LOGIN,
      socketPath: fake.socketPath,
    });
    const app = buildApp({
      db: t.db,
      logger,
      signIn: { publicOrigin: ORIGIN, identity, audit },
      publish: {
        service: t.service,
        ...(options.isAgentRequest === undefined ? {} : { isAgentRequest: options.isAgentRequest }),
      },
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    void (app.server.address() as AddressInfo);
    const paired = await app.inject({
      method: "POST",
      url: "/api/pair",
      headers: { origin: ORIGIN, "content-type": "application/json", "x-forwarded-for": PHONE },
      payload: JSON.stringify({
        code: formatPairingCode(createPairingCode(t.db, audit, "admin:test", {}).code),
        device_label: "phone",
      }),
    });
    const cookie = String(paired.headers["set-cookie"]).split(";")[0] ?? "";
    cleanup.push(async () => {
      await app.close();
      await fake.close();
    });
    const good = { cookie, origin: ORIGIN, "x-forwarded-for": PHONE };
    return {
      ...t,
      app,
      good,
      send: async (
        method: "GET" | "POST",
        url: string,
        headers: Record<string, string> = good,
        payload?: unknown,
      ) => {
        const response = await app.inject({
          method,
          url,
          headers:
            payload === undefined ? headers : { ...headers, "content-type": "application/json" },
          ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
        });
        return { status: response.statusCode, body: response.json() as Record<string, unknown> };
      },
      age: (hours: number) => {
        t.db
          .prepare("UPDATE sessions SET created_at = ?")
          .run(new Date(Date.now() - hours * HOUR).toISOString());
      },
    };
  }

  it("registers the three routes", async () => {
    const r = await rig();
    const urls = listRoutes(r.app).map((route) => route.url);
    expect(urls).toEqual(
      expect.arrayContaining(["/api/publish", "/api/publish/preview", "/api/publish/check-text"]),
    );
  });

  it("previews, checks and publishes for a signed-in owner", async () => {
    const r = await rig();
    const shown = await r.send("GET", `/api/publish/preview?session=${SESSION}`);
    expect(shown.status).toBe(200);
    expect(shown.body["ready"]).toBe(true);
    const checked = await r.send("POST", "/api/publish/check-text", r.good, {
      session_id: SESSION,
      title: "T",
      body: "nothing",
    });
    expect(checked.status).toBe(200);
    expect(checked.body["ok"]).toBe(false);
    const done = await r.send("POST", "/api/publish", r.good, request());
    expect(done.status).toBe(200);
    expect(done.body["pr_url"]).toBe(PR_URL);
    expect(done.body["key"]).toBe("octo/widgets#1");
    expect(r.calls).toHaveLength(1);
  });

  it("answers 401 with no sign-in and 403 for a foreign origin, and publishes nothing", async () => {
    const r = await rig();
    const body = request();
    const anonymous = { origin: ORIGIN, "x-forwarded-for": PHONE };
    expect((await r.send("POST", "/api/publish", anonymous, body)).status).toBe(401);
    expect((await r.send("GET", `/api/publish/preview?session=${SESSION}`, anonymous)).status).toBe(
      401,
    );
    const foreign = { ...r.good, origin: "https://evil.example" };
    expect((await r.send("POST", "/api/publish", foreign, body)).status).toBe(403);
    expect((await r.send("POST", "/api/publish/check-text", foreign, body)).status).toBe(403);
    expect(r.calls).toEqual([]);
  });

  it("refuses the agent socket", async () => {
    const r = await rig({ isAgentRequest: () => true });
    expect((await r.send("POST", "/api/publish", r.good, request())).status).toBe(403);
    expect((await r.send("GET", `/api/publish/preview?session=${SESSION}`)).status).toBe(403);
    expect(r.calls).toEqual([]);
  });

  it("answers 403 with what to do when the sign-in is older than 12 hours", async () => {
    const r = await rig();
    r.age(12.5);
    const answer = await r.send("POST", "/api/publish", r.good, request());
    expect(answer.status).toBe(403);
    expect(publishErrorSchema.parse(answer.body).reason).toContain("older than 12 hours");
    expect(r.calls).toEqual([]);
  });

  it.each([
    ["an unknown field", { ...request(), force: true }],
    ["a short head", request({ head: "abc" })],
    ["a newline in the title", request({ title: "a\nb" })],
    ["a body over 60,000 characters", request({ body: "x".repeat(60_001) })],
    ["a bad session id", request({ session_id: "../x" })],
  ])("refuses %s with 400", async (_name, payload) => {
    const r = await rig();
    expect((await r.send("POST", "/api/publish", r.good, payload)).status).toBe(400);
    expect(r.calls).toEqual([]);
  });

  it("refuses a bad session in the preview query", async () => {
    const r = await rig();
    expect((await r.send("GET", "/api/publish/preview?session=nope")).status).toBe(400);
    expect((await r.send("GET", "/api/publish/preview")).status).toBe(400);
  });
});
