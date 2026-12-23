import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sessionResponseSchema, sessionsResponseSchema, type SessionDto } from "@holt/shared";
import { describe, expect, it, vi } from "vitest";
import { AgentEventService } from "../src/events/service.js";
import { ORIGIN } from "./dispatch-helpers.js";
import { KEY, SLUG, withSessions, type SessionSetup } from "./session-helpers.js";

const OWNER = { actor: "owner:phone" };

const detailOf = (row: { detail: string }): Record<string, unknown> =>
  JSON.parse(row.detail) as Record<string, unknown>;

function status(s: SessionSetup, id: string): string {
  return (s.sessionRows().find((row) => row.id === id) as { status: string }).status;
}

/** A clone that is dirty and on another branch, as an agent leaves it. */
const EDITED = { dirty: true, branch: "fix/1", unpushed_branches: ["fix/1"] };

describe("the mode matrix", () => {
  const cases: {
    label: string;
    extra: Record<string, unknown>;
    provider: string;
    mode: "draft" | "pair" | "own";
    status: string;
    started: boolean;
  }[] = [
    {
      label: "no mode is draft",
      extra: {},
      provider: "claude",
      mode: "draft",
      status: "running",
      started: true,
    },
    {
      label: "draft",
      extra: { mode: "draft" },
      provider: "claude",
      mode: "draft",
      status: "running",
      started: true,
    },
    {
      label: "guide is pair",
      extra: { mode: "guide" },
      provider: "claude",
      mode: "pair",
      status: "pending_attach",
      started: false,
    },
    {
      label: "pair",
      extra: { mode: "pair" },
      provider: "codex",
      mode: "pair",
      status: "pending_attach",
      started: false,
    },
    {
      label: "own",
      extra: { mode: "own" },
      provider: "claude",
      mode: "own",
      status: "pending_attach",
      started: false,
    },
    {
      label: "a mode in the briefing",
      extra: { briefing: { mode: "pair" } },
      provider: "claude",
      mode: "pair",
      status: "pending_attach",
      started: false,
    },
  ];

  it.each(cases)("$label", async ({ extra, provider, mode, status: expected, started }) => {
    await withSessions(async (s) => {
      s.addItem(KEY, extra);
      const session = await s.startSession(KEY, provider);
      expect(session).toMatchObject({
        key: KEY,
        slug: SLUG,
        repo: "o/r",
        mode,
        provider,
        status: expected,
        started_by: "owner:phone",
        viewers: 0,
        own_changed: false,
        own_banner: null,
      });
      expect(session.id).toMatch(/^holt-[0-9a-f]{8}$/);
      expect(session.tmux_name).toBe(session.id);
      expect(s.runner.starts).toHaveLength(started ? 1 : 0);
      expect(s.rows("session.start").map(detailOf)).toEqual([
        { key: KEY, mode, provider, session_id: session.id },
      ]);
      expect(s.activeWork()).toMatchObject([{ key: KEY, session_id: session.id, state: "active" }]);
    });
  });

  it.each(["weird", "", "Draft", "PAIR", "own ", 7, true, null, ["pair"], { mode: "pair" }])(
    "refuses the mode %j with 400 and a reason, and starts nothing",
    async (mode) => {
      await withSessions(async (s) => {
        s.addItem(KEY, { mode });
        const outcome = await s.manager.start({ key: KEY, provider: "claude" }, OWNER);
        expect(outcome).toMatchObject({ ok: false, status: 400 });
        expect((outcome as { error: string }).error).toMatch(/^unknown project mode /);
        expect(s.runner.starts).toEqual([]);
        expect(s.sessionRows()).toEqual([]);
        expect(s.activeWork()).toEqual([]);
        expect(s.h.github).not.toHaveBeenCalled();
        const [row] = s.rows("session.refused");
        expect(row).toMatchObject({ result: "refused", target: KEY });
        expect(detailOf(row!)).toMatchObject({ key: KEY, status: 400 });
        expect(String(detailOf(row!)["reason"])).toMatch(/^unknown project mode/);
      });
    },
  );

  it("answers 400 over HTTP for the mode weird, with the reason and an audit row", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "weird" });
      const response = await s.post({ key: KEY, provider: "claude" });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: 'unknown project mode "weird"' });
      expect(s.rows("session.refused")).toHaveLength(1);
      expect(s.runner.starts).toEqual([]);
    });
  });

  it("refuses an own session with a provider that has no read-only mode", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "own" });
      const outcome = await s.manager.start({ key: KEY, provider: "codex" }, OWNER);
      expect(outcome).toMatchObject({ ok: false, status: 400 });
      expect((outcome as { error: string }).error).toContain("no read-only mode");
      expect(s.runner.starts).toEqual([]);
      expect(s.activeWork()).toEqual([]);
      expect(s.rows("session.refused")).toHaveLength(1);
    });
  });

  it.each([
    ["pair", "yolo", "--dangerously-skip-permissions"],
    ["own", "yolo", "--dangerously-skip-permissions"],
    ["own", "looseown", "--permission-mode bypassPermissions"],
  ])("refuses a %s session with provider %s: %s", async (mode, provider, flag) => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode });
      const outcome = await s.manager.start({ key: KEY, provider }, OWNER);
      expect(outcome).toMatchObject({ ok: false, status: 400 });
      expect((outcome as { error: string }).error).toContain(flag);
      expect(s.runner.starts).toEqual([]);
      expect(s.sessionRows()).toEqual([]);
      expect(s.rows("session.refused")).toHaveLength(1);
    });
  });

  it("lets a pair session use a provider whose read_only_args are denied: they are not used", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      await expect(s.startSession(KEY, "looseown")).resolves.toMatchObject({ mode: "pair" });
    });
  });

  it("does not apply the denylist to a draft session", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "draft" });
      await s.startSession(KEY, "yolo");
      expect(s.runner.starts[0]?.argv).toEqual(["claude", "--dangerously-skip-permissions"]);
    });
  });

  it("refuses an unknown provider, an unknown item and a key that is not one", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      for (const [key, provider, status, error] of [
        [KEY, "nobody", 400, "unknown provider"],
        ["o/r#8", "claude", 404, "that item is not in the scout data"],
        ["x/y#1", "claude", 404, "that item is not in the scout data"],
        ["o/r#7;rm", "claude", 400, "bad key or provider"],
        ["o/r#7\n", "claude", 400, "bad key or provider"],
        ["../r#7", "claude", 400, "bad key or provider"],
      ] as const) {
        expect(await s.manager.start({ key, provider }, OWNER)).toEqual({
          ok: false,
          status,
          error,
        });
      }
      expect(s.rows("session.refused")).toHaveLength(6);
      expect(s.runner.starts).toEqual([]);
    });
  });
});

describe("what the agent is started with", () => {
  it("runs the provider with the prompt, in the clone, with exactly five variables", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      const session = await s.startSession();
      expect(s.runner.starts).toEqual([
        {
          id: session.id,
          dir: join(s.contribDir, "o__r"),
          provider: "claude",
          argv: ["claude", "--", "/contribute o/r#7"],
          env: {
            OSS_CONTRIB_DIR: s.contribDir,
            OSS_BRIEFING_DIR: join(s.briefingsDir, SLUG),
            OSS_HOLT_MODE: "1",
            HOLT_SESSION_ID: session.id,
            HOLT_SESSION_TOKEN: expect.stringMatching(/^hst_[0-9a-f]{64}$/),
          },
        },
      ]);
    });
  });

  it("gives no secret of Holt's, whatever the server's own environment holds", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      process.env["HOLT_TEST_SECRET"] = "token-value-1";
      try {
        await s.startSession();
      } finally {
        delete process.env["HOLT_TEST_SECRET"];
      }
      expect(Object.keys(s.runner.starts[0]!.env).sort()).toEqual([
        "HOLT_SESSION_ID",
        "HOLT_SESSION_TOKEN",
        "OSS_BRIEFING_DIR",
        "OSS_CONTRIB_DIR",
        "OSS_HOLT_MODE",
      ]);
      expect(JSON.stringify(s.runner.starts[0])).not.toContain("token-value-1");
    });
  });

  it("starts a provider with no prompt without one", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      await s.startSession(KEY, "codex");
      expect(s.runner.starts[0]?.argv).toEqual(["codex"]);
    });
  });

  it("adds the read-only arguments for own, before the prompt", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "own" });
      const session = await s.startSession();
      await s.manager.attachViewer(session.id, "a");
      expect(s.runner.starts[0]?.argv).toEqual([
        "claude",
        "--disallowedTools=Edit,Write,MultiEdit,NotebookEdit",
        "--",
        "/contribute o/r#7",
      ]);
    });
  });

  it("does not add them for pair or draft", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "draft" });
      await s.startSession();
      expect(s.runner.starts[0]?.argv).toEqual(["claude", "--", "/contribute o/r#7"]);
    });
  });

  it("puts the key in the prompt only after it is a plain key", async () => {
    await withSessions(async (s) => {
      for (const key of [
        "o/r#7;id",
        "o/r#7 --x",
        "o/r#$(id)",
        "o/r#7\n",
        "o/r#",
        "`x`/r#7",
        "o/r#7'",
      ]) {
        s.addItem(KEY);
        expect(await s.manager.start({ key, provider: "claude" }, OWNER)).toMatchObject({
          ok: false,
          status: 400,
        });
      }
      expect(s.runner.starts).toEqual([]);
    });
  });
});

describe("the briefing of a session", () => {
  it("copies only briefing.json and the files beside it that a session uses", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      await s.startSession();
      const exported = join(s.briefingsDir, SLUG);
      expect(readdirSync(exported).sort()).toEqual([
        "briefing.json",
        "draft.patch",
        "followups",
        "post.md",
        "pr.json",
      ]);
      expect(readdirSync(join(exported, "followups", "2026-12-14")).sort()).toEqual([
        "change.patch",
        "followup.json",
      ]);
      expect(readFileSync(join(exported, "briefing.json"), "utf8")).toBe('{"summary":"s"}');
      // Nothing else of the scout's data went along.
      expect(readdirSync(s.briefingsDir)).toEqual([SLUG]);
      for (const name of ["state.json", "notes.txt"]) {
        expect(existsSync(join(exported, name))).toBe(false);
      }
      expect(statSync(exported).mode & 0o777).toBe(0o750);
      expect(statSync(join(exported, "briefing.json")).mode & 0o777).toBe(0o640);
    });
  });

  it("refuses a slug with .. and leaves nothing behind", async () => {
    await withSessions(async (s) => {
      const key = "o/a..b#1";
      s.addItem(key);
      const outcome = await s.manager.start({ key, provider: "claude" }, OWNER);
      expect(outcome).toEqual({ ok: false, status: 400, error: "bad briefing name" });
      expect(readdirSync(s.briefingsDir)).toEqual([]);
      expect(s.runner.starts).toEqual([]);
      // The project was reserved for the start, and is free again.
      expect(s.activeWork()).toEqual([]);
      expect(s.rows("session.refused")).toHaveLength(1);
    });
  });

  it("refuses an item that has no briefing folder or no briefing.json", async () => {
    await withSessions(async (s) => {
      s.items.set(SLUG, { key: KEY, slug: SLUG });
      expect(await s.manager.start({ key: KEY, provider: "claude" }, OWNER)).toMatchObject({
        ok: false,
        status: 404,
      });
      expect(s.activeWork()).toEqual([]);
    });
  });

  it("replaces a copy left from an earlier run, so nothing stale stays", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      const stale = join(s.briefingsDir, SLUG);
      mkdirSync(stale, { recursive: true });
      writeFileSync(join(stale, "state.json"), "{}");
      await s.startSession();
      expect(readdirSync(stale).sort()).toEqual([
        "briefing.json",
        "draft.patch",
        "followups",
        "post.md",
        "pr.json",
      ]);
      expect(readdirSync(s.briefingsDir)).toEqual([SLUG]);
    });
  });
});

describe("limits and concurrency", () => {
  it("refuses a second session for the same item with 409, however it is spelled", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      const first = await s.startSession();
      for (const key of [KEY, "O/R#7"]) {
        const second = await s.manager.start({ key, provider: "claude" }, OWNER);
        expect(second.ok).toBe(false);
      }
      const again = await s.manager.start({ key: KEY, provider: "claude" }, OWNER);
      expect((again as { error: string }).error).toContain(first.id);
      expect(s.sessionRows()).toHaveLength(1);
      expect(s.rows("session.refused").map(detailOf).at(-1)).toMatchObject({
        key: KEY,
        status: 409,
        mode: "pair",
        provider: "claude",
      });
    });
  });

  it("gives a second item of the repository a separate copy", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      s.addItem("o/r#8");
      const outcomes = await Promise.all([
        s.manager.start({ key: KEY, provider: "claude" }, OWNER),
        s.manager.start({ key: "o/r#8", provider: "claude" }, OWNER),
      ]);
      // Which one gets the main folder depends on whose briefing is read first.
      const copies = outcomes.map((outcome) => outcome.ok && outcome.session.separate_copy);
      expect(copies.sort()).toEqual([false, true]);
      expect(outcomes).toMatchObject([
        { ok: true, session: { project: { repo: "o/r" } } },
        { ok: true, session: { project: { repo: "o/r" } } },
      ]);
      expect(new Set(s.runner.starts.map((start) => start.dir)).size).toBe(2);
    });
  });

  it("starts one session for an item when two requests race", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      const outcomes = await Promise.all([
        s.manager.start({ key: KEY, provider: "claude" }, OWNER),
        s.manager.start({ key: KEY, provider: "claude" }, OWNER),
      ]);
      expect(outcomes.map((outcome) => outcome.ok).sort()).toEqual([false, true]);
      expect(s.sessionRows()).toHaveLength(1);
      expect(s.runner.starts).toHaveLength(1);
    });
  });

  it("allows another session for the repository once the first has ended", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      s.addItem("o/r#8");
      const first = await s.startSession();
      await s.manager.stop(first.id, OWNER);
      await expect(s.startSession("o/r#8")).resolves.toMatchObject({ status: "running" });
    });
  });

  it("refuses a start beyond max_sessions with 429", async () => {
    await withSessions(
      async (s) => {
        for (const repo of ["a/a", "b/b", "c/c", "d/d"]) s.addItem(`${repo}#1`);
        await s.startSession("a/a#1");
        await s.startSession("b/b#1");
        const third = await s.manager.start({ key: "c/c#1", provider: "claude" }, OWNER);
        expect(third).toEqual({
          ok: false,
          status: 429,
          error: "2 sessions are active already; stop one first",
        });
        expect(s.rows("session.refused").map(detailOf)).toMatchObject([
          { key: "c/c#1", status: 429 },
        ]);
        expect(s.sessionRows()).toHaveLength(2);
        // An ended session no longer counts.
        const [first] = s.manager.list().filter((session) => session.key === "a/a#1");
        await s.manager.stop(first!.id, OWNER);
        await expect(s.startSession("d/d#1")).resolves.toMatchObject({ key: "d/d#1" });
      },
      { sessions: { max_sessions: 2 } },
    );
  });

  it("counts private document runs toward max_sessions and names them in the refusal", async () => {
    await withSessions(
      async (s) => {
        for (const repo of ["a/a", "b/b"]) s.addItem(`${repo}#1`);
        let documents = 1;
        const manager = s.restart({ documentRunCount: () => documents });
        await s.startSession("a/a#1");
        expect(manager.activeCount()).toBe(1);
        expect(manager.atCapacity()).toBe(true);
        expect(await manager.start({ key: "b/b#1", provider: "claude" }, OWNER)).toEqual({
          ok: false,
          status: 429,
          error:
            "2 sessions are active already (1 in Work, 1 background document run); stop one first",
        });
        documents = 0;
        expect(manager.atCapacity()).toBe(false);
      },
      { sessions: { max_sessions: 2 } },
    );
  });

  it("defaults to three sessions", async () => {
    await withSessions(async (s) => {
      for (const repo of ["a/a", "b/b", "c/c", "d/d"]) s.addItem(`${repo}#1`);
      for (const repo of ["a/a", "b/b", "c/c"]) await s.startSession(`${repo}#1`);
      expect(await s.manager.start({ key: "d/d#1", provider: "claude" }, OWNER)).toMatchObject({
        status: 429,
      });
    });
  });

  it("passes on what the workspaces refuse, and records it", async () => {
    await withSessions(
      async (s) => {
        s.addItem(KEY);
        const outcome = await s.manager.start({ key: KEY, provider: "claude" }, OWNER);
        expect(outcome).toMatchObject({ ok: false, status: 409 });
        expect((outcome as { error: string }).error).toContain("uncommitted changes");
        expect(s.runner.starts).toEqual([]);
        expect(s.rows("session.refused")).toHaveLength(1);
        expect(s.activeWork()).toEqual([]);
      },
      { clones: { dirty: true } },
    );
  });

  it("starts the pair dispatch for an item the scout accepts, through the workspaces", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { status: "ready" });
      await s.startSession();
      const sent = s.h.github.mock.calls.map(
        (call) => (JSON.parse(String(call[1].body)) as { inputs: Record<string, string> }).inputs,
      );
      expect(sent).toMatchObject([{ key: KEY, action: "pair" }]);
      expect(s.rows("workspace.start")).toHaveLength(1);
    });
  });

  it("holds the project in the registry under the session's id until it ends", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      const session = await s.startSession();
      expect(s.activeWork()).toMatchObject([
        { session_id: session.id, repo: "o/r", state: "active" },
      ]);
      await s.manager.stop(session.id, OWNER);
      expect(s.activeWork()).toEqual([]);
    });
  });

  it("ends a draft session whose agent cannot be started, and says why", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      s.runner.failStart = "agentctl start failed: tmux could not start the session";
      const outcome = await s.manager.start({ key: KEY, provider: "claude" }, OWNER);
      expect(outcome).toMatchObject({ ok: false, status: 502 });
      expect((outcome as { error: string }).error).toContain("could not be started");
      expect(s.sessionRows()).toMatchObject([{ status: "ended", end_reason: "start_failed" }]);
      expect(s.activeWork()).toEqual([]);
      expect(s.rows("session.start")).toEqual([]);
      expect(s.rows("session.refused")).toHaveLength(1);
      s.runner.failStart = undefined;
      s.addItem("o/r#8");
      await expect(s.startSession("o/r#8")).resolves.toMatchObject({ status: "running" });
    });
  });
});

describe("pair and own wait for a viewer", () => {
  it("does not start the agent until the first viewer attaches, and then starts it once", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      const session = await s.startSession();
      await s.manager.tick();
      expect(s.runner.start).not.toHaveBeenCalled();
      const attached = await s.manager.attachViewer(session.id, "tab-1");
      expect(attached).toMatchObject({ ok: true, session: { status: "running", viewers: 1 } });
      expect(s.runner.start).toHaveBeenCalledTimes(1);
      expect(s.manager.get(session.id)?.agent_started_at).toBe("2026-12-01T00:00:00.000Z");
      await s.manager.attachViewer(session.id, "tab-2");
      await s.manager.attachViewer(session.id, "tab-2");
      expect(s.runner.start).toHaveBeenCalledTimes(1);
      expect(s.manager.get(session.id)?.viewers).toBe(2);
    });
  });

  it("starts the agent once when viewers attach at the same moment", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      const session = await s.startSession();
      const results = await Promise.all(
        ["a", "b", "c"].map((viewer) => s.manager.attachViewer(session.id, viewer)),
      );
      expect(results.every((result) => result.ok)).toBe(true);
      expect(s.runner.start).toHaveBeenCalledTimes(1);
    });
  });

  it("ends a session nobody attached to within 60 seconds, with no agent ever started", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      const session = await s.startSession();
      s.h.advance(59_000);
      await s.manager.tick();
      expect(s.manager.get(session.id)?.status).toBe("pending_attach");
      s.h.advance(1000);
      await s.manager.tick();
      expect(s.manager.get(session.id)).toMatchObject({
        status: "ended",
        end_reason: "attach_timeout",
        ended_at: "2026-12-01T00:01:00.000Z",
      });
      expect(s.runner.start).not.toHaveBeenCalled();
      expect(s.activeWork()).toEqual([]);
      expect(s.rows("session.stop").map(detailOf)).toEqual([
        { key: KEY, session_id: session.id, reason: "attach_timeout" },
      ]);
      expect(await s.manager.attachViewer(session.id, "late")).toMatchObject({
        ok: false,
        status: 409,
      });
      expect(s.runner.start).not.toHaveBeenCalled();
    });
  });

  it("waits as long as pending_attach_timeout_seconds says", async () => {
    await withSessions(
      async (s) => {
        s.addItem(KEY, { mode: "own" });
        const session = await s.startSession();
        s.h.advance(299_000);
        await s.manager.tick();
        expect(s.manager.get(session.id)?.status).toBe("pending_attach");
        s.h.advance(1000);
        await s.manager.tick();
        expect(s.manager.get(session.id)?.status).toBe("ended");
      },
      { sessions: { pending_attach_timeout_seconds: 300 } },
    );
  });

  it("lets a draft session run with nobody attached, however long", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "draft" });
      const session = await s.startSession();
      s.h.advance(24 * 3600_000);
      await s.manager.tick();
      expect(s.manager.get(session.id)).toMatchObject({
        status: "running",
        unattended_since: null,
      });
      await s.manager.attachViewer(session.id, "a");
      s.manager.detachViewer(session.id, "a");
      s.h.advance(24 * 3600_000);
      await s.manager.tick();
      expect(s.manager.get(session.id)).toMatchObject({
        status: "running",
        unattended_since: null,
      });
      expect(s.runner.stop).not.toHaveBeenCalled();
      expect(s.unattended).toEqual([]);
    });
  });

  it("refuses to attach to a session that does not exist", async () => {
    await withSessions(async (s) => {
      expect(await s.manager.attachViewer("holt-00000000", "a")).toEqual({
        ok: false,
        status: 404,
        error: "no such session",
      });
    });
  });

  it("ends the session and says so when the agent cannot be started on attach", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      const session = await s.startSession();
      s.runner.failStart = "agentctl start failed: no tmux";
      const outcome = await s.manager.attachViewer(session.id, "a");
      expect(outcome).toMatchObject({ ok: false, status: 502 });
      expect(s.manager.get(session.id)).toMatchObject({
        status: "ended",
        end_reason: "start_failed",
      });
      expect(s.activeWork()).toEqual([]);
      expect(s.rows("session.exit").map((row) => [row.result, detailOf(row)["reason"]])).toEqual([
        ["error", expect.stringContaining("could not be started")],
      ]);
    });
  });
});

describe("unattended pair and own sessions", () => {
  it.each(["pair", "own"])("stops a %s session after 30 minutes with no viewer", async (mode) => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode });
      const session = await s.startSession();
      await s.manager.attachViewer(session.id, "tab");
      s.manager.detachViewer(session.id, "tab");
      expect(s.manager.get(session.id)).toMatchObject({
        unattended_since: "2026-12-01T00:00:00.000Z",
        viewers: 0,
        status: "running",
      });
      expect(s.unattended).toHaveLength(1);
      expect(s.unattended[0]?.id).toBe(session.id);
      s.h.advance(29 * 60_000 + 59_000);
      await s.manager.tick();
      expect(s.manager.get(session.id)?.status).toBe("running");
      expect(s.runner.stop).not.toHaveBeenCalled();
      s.h.advance(1000);
      await s.manager.tick();
      expect(s.runner.stop).toHaveBeenCalledWith(session.id);
      expect(s.manager.get(session.id)).toMatchObject({
        status: "ended",
        end_reason: "unattended",
        unattended_since: null,
      });
      expect(s.activeWork()).toEqual([]);
      expect(s.rows("session.stop").map((row) => [row.actor, detailOf(row)])).toEqual([
        ["system", { key: KEY, session_id: session.id, reason: "unattended" }],
      ]);
    });
  });

  it("clears the timer when a viewer attaches again in time", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      const session = await s.startSession();
      await s.manager.attachViewer(session.id, "tab");
      s.manager.detachViewer(session.id, "tab");
      s.h.advance(29 * 60_000);
      await s.manager.attachViewer(session.id, "phone");
      expect(s.manager.get(session.id)).toMatchObject({ unattended_since: null, viewers: 1 });
      s.h.advance(60 * 60_000);
      await s.manager.tick();
      expect(s.manager.get(session.id)?.status).toBe("running");
      // Detaching again starts the 30 minutes over.
      s.manager.detachViewer(session.id, "phone");
      s.h.advance(29 * 60_000);
      await s.manager.tick();
      expect(s.manager.get(session.id)?.status).toBe("running");
      s.h.advance(60_000);
      await s.manager.tick();
      expect(s.manager.get(session.id)?.status).toBe("ended");
      expect(s.unattended).toHaveLength(2);
    });
  });

  it("is unattended only when the last of several viewers leaves", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      const session = await s.startSession();
      await s.manager.attachViewer(session.id, "a");
      await s.manager.attachViewer(session.id, "b");
      s.manager.detachViewer(session.id, "a");
      s.manager.detachViewer(session.id, "a");
      expect(s.manager.get(session.id)?.unattended_since).toBeNull();
      s.manager.detachViewer(session.id, "b");
      expect(s.manager.get(session.id)?.unattended_since).not.toBeNull();
      expect(s.unattended).toHaveLength(1);
    });
  });

  it("uses pair_unattended_stop_minutes, and survives a failing hook", async () => {
    await withSessions(
      async (s) => {
        s.addItem(KEY, { mode: "pair" });
        const manager = s.restart({
          onUnattended: () => {
            throw new Error("ntfy is down");
          },
          logger: { warn: () => undefined },
        });
        const session = await s.startSession();
        // The first manager owns the attach; the second only reads the same rows.
        await s.manager.attachViewer(session.id, "a");
        s.manager.detachViewer(session.id, "a");
        s.h.advance(5 * 60_000);
        await manager.tick();
        expect(manager.get(session.id)?.status).toBe("ended");
      },
      { sessions: { pair_unattended_stop_minutes: 5 } },
    );
  });

  it("does not stop a session whose stop failed, and tries again", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      const session = await s.startSession();
      await s.manager.attachViewer(session.id, "a");
      s.manager.detachViewer(session.id, "a");
      s.runner.failStop = "agentctl stop failed: boom";
      s.h.advance(31 * 60_000);
      await s.manager.tick();
      expect(s.manager.get(session.id)?.status).toBe("running");
      s.runner.failStop = undefined;
      await s.manager.tick();
      expect(s.manager.get(session.id)?.status).toBe("ended");
    });
  });
});

describe("own: files that changed in the clone", () => {
  const FIVE_MINUTES = 300_000;

  async function ownRunning(s: SessionSetup): Promise<SessionDto> {
    s.addItem(KEY, { mode: "own" });
    const session = await s.startSession();
    await s.manager.attachViewer(session.id, "tab");
    return session;
  }

  it("records the clone's state when the agent starts", async () => {
    await withSessions(async (s) => {
      const session = await ownRunning(s);
      expect(s.clones.runner.workspaceStatus).toHaveBeenCalled();
      const row = s.sessionRows().find((candidate) => candidate.id === session.id);
      expect(JSON.parse(String(row?.["initial_workspace_status"]))).toEqual({
        branch: "main",
        dirty: false,
        unpushed_branches: [],
        head: "a".repeat(40),
        branch_heads: { main: "a".repeat(40) },
        porcelain_sha256: "0".repeat(64),
      });
    });
  });

  it("checks the clone every five minutes and flags a change once, with an audit row", async () => {
    await withSessions(async (s) => {
      const session = await ownRunning(s);
      const calls = () => s.clones.runner.workspaceStatus.mock.calls.length;
      const before = calls();
      s.h.advance(FIVE_MINUTES - 1000);
      await s.manager.tick();
      expect(calls()).toBe(before);
      // An unchanged clone changes nothing.
      s.h.advance(1000);
      await s.manager.tick();
      expect(calls()).toBe(before + 1);
      expect(s.manager.get(session.id)).toMatchObject({ own_changed: false, own_banner: null });
      expect(s.rows("session.own_changed")).toEqual([]);

      Object.assign(s.clones.state.status, EDITED);
      s.h.advance(FIVE_MINUTES);
      await s.manager.tick();
      expect(s.manager.get(session.id)).toMatchObject({
        own_changed: true,
        own_changed_at: "2026-12-01T00:10:00.000Z",
        own_banner: "files changed in an own project",
        status: "running",
      });
      expect(
        s.rows("session.own_changed").map((row) => [row.actor, row.target, detailOf(row)]),
      ).toEqual([
        [
          "system",
          session.id,
          {
            key: KEY,
            session_id: session.id,
            dirty: true,
            branch_changed: true,
            unpushed_changed: true,
            head_changed: false,
            tree_changed: false,
          },
        ],
      ]);
      // Flagged: not checked or recorded again.
      const after = calls();
      s.h.advance(FIVE_MINUTES);
      await s.manager.tick();
      expect(calls()).toBe(after);
      expect(s.rows("session.own_changed")).toHaveLength(1);
    });
  });

  it.each([
    [
      "a dirty tree",
      { dirty: true },
      { dirty: true, branch_changed: false, unpushed_changed: false },
    ],
    [
      "another branch",
      { branch: "fix/2" },
      { dirty: false, branch_changed: true, unpushed_changed: false },
    ],
    [
      "an unpushed branch",
      { unpushed_branches: ["fix/3"] },
      { dirty: false, branch_changed: false, unpushed_changed: true },
    ],
  ])("flags %s", async (_label, change, detail) => {
    await withSessions(async (s) => {
      const session = await ownRunning(s);
      Object.assign(s.clones.state.status, change);
      s.h.advance(FIVE_MINUTES);
      await s.manager.tick();
      expect(s.manager.get(session.id)?.own_changed).toBe(true);
      expect(detailOf(s.rows("session.own_changed")[0]!)).toMatchObject(detail);
    });
  });

  it("does not check a session that is not own, or that has not started its agent", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      const session = await s.startSession();
      await s.manager.attachViewer(session.id, "a");
      Object.assign(s.clones.state.status, EDITED);
      const before = s.clones.runner.workspaceStatus.mock.calls.length;
      s.h.advance(FIVE_MINUTES * 2);
      await s.manager.tick();
      expect(s.clones.runner.workspaceStatus.mock.calls.length).toBe(before);
      expect(s.manager.get(session.id)?.own_changed).toBe(false);
    });
  });

  it("keeps going when the clone cannot be read, and checks again next time", async () => {
    await withSessions(async (s) => {
      const session = await ownRunning(s);
      s.clones.runner.workspaceStatus.mockRejectedValueOnce(new Error("boom"));
      s.h.advance(FIVE_MINUTES);
      await s.manager.tick();
      expect(s.manager.get(session.id)?.own_changed).toBe(false);
      Object.assign(s.clones.state.status, { dirty: true });
      s.h.advance(FIVE_MINUTES);
      await s.manager.tick();
      expect(s.manager.get(session.id)?.own_changed).toBe(true);
    });
  });

  it("uses own_check_interval_ms", async () => {
    await withSessions(
      async (s) => {
        const session = await ownRunning(s);
        Object.assign(s.clones.state.status, { dirty: true });
        s.h.advance(10_000);
        await s.manager.tick();
        expect(s.manager.get(session.id)?.own_changed).toBe(true);
      },
      { sessions: { own_check_interval_ms: 10_000 } },
    );
  });

  it("includes the flag and the banner in the API", async () => {
    await withSessions(async (s) => {
      const session = await ownRunning(s);
      Object.assign(s.clones.state.status, { dirty: true });
      s.h.advance(FIVE_MINUTES);
      await s.manager.tick();
      const response = await s.get(`/api/sessions/${session.id}`);
      expect(sessionResponseSchema.parse(response.json()).session).toMatchObject({
        own_changed: true,
        own_banner: "files changed in an own project",
      });
    });
  });
});

describe("watching the sessions", () => {
  it("polls the state of each running session, and records an exit with its code", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      s.addItem("p/q#1");
      const first = await s.startSession(KEY);
      const second = await s.startSession("p/q#1");
      await s.manager.tick();
      expect(s.runner.status.mock.calls.map((call) => call[0]).sort()).toEqual(
        [first.id, second.id].sort(),
      );
      expect(s.manager.get(first.id)?.status).toBe("running");

      s.runner.exit(first.id, 3);
      s.h.advance(2000);
      await s.manager.tick();
      expect(s.manager.get(first.id)).toMatchObject({
        status: "exited",
        exit_code: 3,
        end_reason: "exited",
        ended_at: "2026-12-01T00:00:02.000Z",
      });
      expect(s.manager.get(second.id)?.status).toBe("running");
      expect(s.activeWork().map((row) => row["session_id"])).toEqual([second.id]);
      expect(
        s.rows("session.exit").map((row) => [row.actor, row.result, row.target, detailOf(row)]),
      ).toEqual([
        [
          "system",
          "ok",
          first.id,
          { key: KEY, session_id: first.id, exit_code: 3, reason: "exited" },
        ],
      ]);
      // An ended session is not asked about again, and not recorded again.
      s.runner.status.mockClear();
      await s.manager.tick();
      expect(s.runner.status.mock.calls.map((call) => call[0])).toEqual([second.id]);
      expect(s.rows("session.exit")).toHaveLength(1);
    });
  });

  it("records an exit with code 0 and one with no code", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      s.addItem("p/q#1");
      const a = await s.startSession(KEY);
      const b = await s.startSession("p/q#1");
      s.runner.exit(a.id, 0);
      s.runner.exit(b.id, null);
      await s.manager.tick();
      expect(s.manager.get(a.id)).toMatchObject({ status: "exited", exit_code: 0 });
      expect(s.manager.get(b.id)).toMatchObject({ status: "exited", exit_code: null });
      const byTarget = (id: string) =>
        detailOf(s.rows("session.exit").find((row) => row.target === id)!);
      expect(byTarget(a.id)).toEqual({
        key: KEY,
        session_id: a.id,
        exit_code: 0,
        reason: "exited",
      });
      expect(byTarget(b.id)).toEqual({ key: "p/q#1", session_id: b.id, reason: "exited" });
    });
  });

  it("ends a session whose tmux session has gone, as lost", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      const session = await s.startSession();
      s.runner.sessions.delete(session.id);
      await s.manager.tick();
      expect(s.manager.get(session.id)).toMatchObject({
        status: "ended",
        end_reason: "lost",
        exit_code: null,
      });
      expect(s.activeWork()).toEqual([]);
      expect(detailOf(s.rows("session.exit")[0]!)).toEqual({
        key: KEY,
        session_id: session.id,
        reason: "lost",
      });
    });
  });

  it("goes on when tmux cannot be asked, and one session's failure does not stop the others", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      const session = await s.startSession();
      s.runner.failStatus = true;
      const warnings: object[] = [];
      const manager = s.restart({ logger: { warn: (fields) => void warnings.push(fields) } });
      await manager.tick();
      expect(manager.get(session.id)?.status).toBe("running");
      expect(warnings).toHaveLength(1);
      s.runner.failStatus = false;
      s.runner.exit(session.id, 1);
      await manager.tick();
      expect(manager.get(session.id)?.status).toBe("exited");
    });
  });

  it("does nothing when ticks overlap", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      await s.startSession();
      s.runner.status.mockClear();
      await Promise.all([s.manager.tick(), s.manager.tick(), s.manager.tick()]);
      expect(s.runner.status).toHaveBeenCalledTimes(1);
    });
  });

  it("polls on a timer once started, and stops when asked", async () => {
    await withSessions(
      async (s) => {
        s.addItem(KEY);
        const session = await s.startSession();
        s.manager.startBackground();
        s.manager.startBackground();
        s.runner.exit(session.id, 5);
        await new Promise((resolve) => setTimeout(resolve, 600));
        expect(s.manager.get(session.id)).toMatchObject({ status: "exited", exit_code: 5 });
        s.manager.stopBackground();
        s.manager.stopBackground();
      },
      { sessions: { poll_interval_ms: 250 } },
    );
  });
});

describe("after a restart", () => {
  it("finds the running sessions again and goes on watching them", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      s.addItem("p/q#1");
      s.addItem("m/n#1", { mode: "pair" });
      const draft = await s.startSession(KEY);
      const other = await s.startSession("p/q#1");
      const pair = await s.startSession("m/n#1");
      await s.manager.attachViewer(pair.id, "tab");
      // A tmux session Holt never made is left alone.
      s.runner.sessions.set("holt-ffffffff", {
        name: "holt-ffffffff",
        state: "running",
        exit_code: null,
      });

      const restarted = s.restart({ logger: { warn: () => undefined } });
      s.runner.list.mockClear();
      await restarted.recover();
      expect(s.runner.list).toHaveBeenCalledTimes(1);
      expect(restarted.get(draft.id)).toMatchObject({ status: "running", unattended_since: null });
      expect(restarted.get(other.id)?.status).toBe("running");
      // Nobody is attached after a restart.
      expect(restarted.get(pair.id)).toMatchObject({
        status: "running",
        unattended_since: "2026-12-01T00:00:00.000Z",
        viewers: 0,
      });
      expect(s.runner.stop).not.toHaveBeenCalled();
      expect(s.runner.sessions.has("holt-ffffffff")).toBe(true);
      expect(s.activeWork()).toHaveLength(3);

      // The new manager sees an exit, and a draft counts toward the limit.
      s.runner.exit(draft.id, 9);
      s.h.advance(2000);
      await restarted.tick();
      expect(restarted.get(draft.id)).toMatchObject({ status: "exited", exit_code: 9 });
      expect(s.rows("session.exit")).toHaveLength(1);
      expect(restarted.activeCount()).toBe(2);
    });
  });

  it("settles the sessions that ended while Holt was down", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      s.addItem("p/q#1");
      const finished = await s.startSession(KEY);
      const gone = await s.startSession("p/q#1");
      s.runner.exit(finished.id, 2);
      s.runner.sessions.delete(gone.id);
      const restarted = s.restart();
      await restarted.recover();
      expect(restarted.get(finished.id)).toMatchObject({ status: "exited", exit_code: 2 });
      expect(restarted.get(gone.id)).toMatchObject({ status: "ended", end_reason: "lost" });
      expect(s.activeWork()).toEqual([]);
      expect(s.rows("session.exit")).toHaveLength(2);
    });
  });

  it("goes on counting a pair session's wait for a viewer", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      const session = await s.startSession();
      s.h.advance(30_000);
      const restarted = s.restart();
      await restarted.recover();
      expect(restarted.get(session.id)?.status).toBe("pending_attach");
      s.h.advance(30_000);
      await restarted.tick();
      expect(restarted.get(session.id)).toMatchObject({
        status: "ended",
        end_reason: "attach_timeout",
      });
      expect(s.runner.start).not.toHaveBeenCalled();
    });
  });

  it("starts a session that was waiting when Holt restarted, when a viewer attaches", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      const session = await s.startSession();
      const restarted = s.restart();
      await restarted.recover();
      expect(await restarted.attachViewer(session.id, "tab")).toMatchObject({
        ok: true,
        session: { status: "running" },
      });
      expect(s.runner.start).toHaveBeenCalledTimes(1);
    });
  });

  it("holds the project again when the registry lost it", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      const session = await s.startSession();
      s.h.db.prepare("DELETE FROM active_work").run();
      await s.restart().recover();
      expect(s.activeWork()).toMatchObject([{ session_id: session.id, repo: "o/r" }]);
    });
  });

  it("reports when the tmux sessions cannot be listed, and leaves the rows alone", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      const session = await s.startSession();
      s.runner.failList = "agentctl list failed: boom";
      await expect(s.restart().recover()).rejects.toThrow("boom");
      expect(status(s, session.id)).toBe("running");
    });
  });

  it("takes the next id when the one it drew is taken", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      const first = await s.startSession();
      await s.manager.stop(first.id, OWNER);
      const drawn: string[] = [];
      const ids = [first.id, first.id, "holt-00000002"];
      const manager = s.restart({
        generateId: () => {
          const id = ids.shift() ?? "holt-ffffffff";
          drawn.push(id);
          return id;
        },
      });
      s.addItem("o/r#8");
      const outcome = await manager.start({ key: "o/r#8", provider: "claude" }, OWNER);
      expect(outcome, JSON.stringify(outcome)).toMatchObject({
        ok: true,
        session: { id: "holt-00000002", status: "running" },
      });
      // The taken id was drawn, twice, and passed over without touching its row.
      expect(drawn).toEqual([first.id, first.id, "holt-00000002"]);
      expect(s.sessionRows().map((row) => [row["id"], row["status"]])).toEqual(
        expect.arrayContaining([
          [first.id, "ended"],
          ["holt-00000002", "running"],
        ]),
      );
      expect(s.runner.starts.map((start) => start.id)).toEqual([first.id, "holt-00000002"]);
    });
  });
});

describe("POST /api/sessions/:id/stop", () => {
  it("stops the session, frees the project and records session.stop", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      const session = await s.startSession();
      const response = await s.stopRequest(session.id);
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(sessionResponseSchema.parse(response.json()).session).toMatchObject({
        id: session.id,
        status: "ended",
        end_reason: "stopped",
        ended_at: "2026-12-01T00:00:00.000Z",
      });
      expect(s.runner.stop).toHaveBeenCalledWith(session.id);
      expect(s.activeWork()).toEqual([]);
      expect(
        s
          .rows("session.stop")
          .map((row) => [row.actor, row.result, row.target, row.peer, detailOf(row)]),
      ).toEqual([
        [
          "owner:phone",
          "ok",
          session.id,
          "100.64.0.2",
          { key: KEY, session_id: session.id, reason: "stopped" },
        ],
      ]);
      // A second stop changes and records nothing.
      s.runner.stop.mockClear();
      const again = await s.stopRequest(session.id);
      expect(again.statusCode).toBe(200);
      expect(s.runner.stop).not.toHaveBeenCalled();
      expect(s.rows("session.stop")).toHaveLength(1);
    });
  });

  it("stops a session that is waiting for a viewer", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      const session = await s.startSession();
      const response = await s.stopRequest(session.id);
      expect(response.json()).toMatchObject({
        session: { status: "ended", end_reason: "stopped" },
      });
      expect(s.activeWork()).toEqual([]);
    });
  });

  it("keeps the session when tmux cannot stop it", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      const session = await s.startSession();
      s.runner.failStop = "agentctl stop failed: tmux broke";
      const response = await s.stopRequest(session.id);
      expect(response.statusCode).toBe(502);
      expect(response.json()).toEqual({ error: expect.stringContaining("tmux broke") });
      expect(s.manager.get(session.id)?.status).toBe("running");
      expect(s.rows("session.stop").map((row) => row.result)).toEqual(["error"]);
    });
  });

  it("answers 404 for a session that does not exist and 400 for a bad id", async () => {
    await withSessions(async (s) => {
      expect((await s.stopRequest("holt-00000000")).statusCode).toBe(404);
      for (const id of ["nope", "holt-0123", "holt-0123ABCD", "holt-0123abcd%0A"]) {
        expect((await s.stopRequest(id)).statusCode).toBe(400);
      }
      expect(s.runner.stop).not.toHaveBeenCalled();
    });
  });

  it("waits for an agent that is still being started", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      const session = await s.startSession();
      const attach = s.manager.attachViewer(session.id, "a");
      const stop = s.manager.stop(session.id, OWNER);
      await Promise.all([attach, stop]);
      expect(s.manager.get(session.id)?.status).toBe("ended");
      expect(s.runner.sessions.has(session.id)).toBe(false);
    });
  });
});

describe("the session API", () => {
  it("starts a session with 201 and the session", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      const response = await s.post({ key: KEY, provider: "claude" });
      expect(response.statusCode).toBe(201);
      expect(response.headers["cache-control"]).toBe("no-store");
      const { session } = sessionResponseSchema.parse(response.json());
      expect(session).toMatchObject({ key: KEY, status: "running", started_by: "owner:phone" });
      const audited = s.rows("session.start")[0]!;
      expect(audited).toMatchObject({
        actor: "owner:phone",
        peer: "100.64.0.2",
        target: session.id,
      });
    });
  });

  it("lists sessions, providers and the limit, and reads one session", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      const session = await s.startSession();
      const listed = sessionsResponseSchema.parse((await s.get("/api/sessions")).json());
      expect(listed.sessions.map((entry) => entry.id)).toEqual([session.id]);
      expect(listed.max_sessions).toBe(3);
      expect(listed.providers.map((provider) => provider.name).sort()).toEqual([
        "claude",
        "codex",
        "looseown",
        "yolo",
      ]);
      expect(listed.providers.find((provider) => provider.name === "claude")).toEqual({
        name: "claude",
        supports_read_only: true,
        problems: [],
        modes: ["draft", "pair", "own"],
        chat: true,
      });
      expect(listed.providers.find((provider) => provider.name === "codex")?.chat).toBe(true);
      expect(listed.providers.find((provider) => provider.name === "codex")?.modes).toEqual([
        "draft",
        "pair",
      ]);
      expect(listed.providers.find((provider) => provider.name === "codex")?.problems).toEqual([
        expect.stringContaining("cannot run own sessions"),
      ]);
      expect(listed.providers.find((provider) => provider.name === "yolo")?.problems).toHaveLength(
        2,
      );
      const one = await s.get(`/api/sessions/${session.id}`);
      expect(one.statusCode).toBe(200);
      expect(sessionResponseSchema.parse(one.json()).session.id).toBe(session.id);
      expect((await s.get("/api/sessions/holt-00000000")).statusCode).toBe(404);
      expect((await s.get("/api/sessions/nope")).statusCode).toBe(400);
    });
  });

  it("lists active sessions first and the newest first", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      s.addItem("p/q#1");
      const older = await s.startSession(KEY);
      await s.manager.stop(older.id, OWNER);
      s.h.advance(1000);
      const newer = await s.startSession("p/q#1");
      expect(s.manager.list().map((session) => session.id)).toEqual([newer.id, older.id]);
    });
  });

  it("registers its routes", async () => {
    await withSessions(async (s) => {
      const { listRoutes } = await import("../src/http.js");
      const routes = listRoutes(s.h.app).map((route) => `${route.method} ${route.url}`);
      expect(routes).toEqual(
        expect.arrayContaining([
          "GET /api/sessions",
          "GET /api/sessions/:id",
          "PATCH /api/sessions/:id",
          "POST /api/sessions",
          "POST /api/sessions/:id/stop",
        ]),
      );
    });
  });

  it("answers 400 for a bad body and records it", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      for (const body of [
        "{",
        "[]",
        "null",
        JSON.stringify({ key: KEY }),
        JSON.stringify({ provider: "claude" }),
        JSON.stringify({ key: KEY, provider: "claude", mode: "own" }),
        JSON.stringify({ key: 7, provider: "claude" }),
        JSON.stringify({ key: KEY, provider: "../x" }),
        JSON.stringify({ key: "o/r#7;rm", provider: "claude" }),
      ]) {
        const response = await s.post(body);
        expect(response.statusCode).toBe(400);
      }
      expect(s.runner.starts).toEqual([]);
      expect(s.rows("session.refused")).toHaveLength(9);
    });
  });

  it("answers 413 for a body that is too large", async () => {
    await withSessions(async (s) => {
      const response = await s.post(JSON.stringify({ key: KEY, provider: "x".repeat(4000) }));
      expect(response.statusCode).toBe(413);
      expect(s.rows("session.refused").map(detailOf)).toMatchObject([{ status: 413 }]);
    });
  });

  it("maps the refusals to their statuses", async () => {
    await withSessions(
      async (s) => {
        s.addItem(KEY);
        s.addItem("p/q#1");
        s.addItem("x/y#1");
        expect((await s.post({ key: "none/none#1", provider: "claude" })).statusCode).toBe(404);
        expect((await s.post({ key: KEY, provider: "ghost" })).statusCode).toBe(400);
        expect((await s.post({ key: KEY, provider: "claude" })).statusCode).toBe(201);
        expect((await s.post({ key: "o/r#7", provider: "claude" })).statusCode).toBe(409);
        expect((await s.post({ key: "p/q#1", provider: "claude" })).statusCode).toBe(201);
        const limited = await s.post({ key: "x/y#1", provider: "claude" });
        expect(limited.statusCode).toBe(429);
        expect(limited.json()).toEqual({ error: "2 sessions are active already; stop one first" });
      },
      { sessions: { max_sessions: 2 } },
    );
  });
});

describe("who may start a session", () => {
  it("refuses a request that arrived on the internal agent socket, however it is signed", async () => {
    await withSessions(
      async (s) => {
        s.addItem(KEY);
        const response = await s.post(
          { key: KEY, provider: "claude" },
          { "x-test-socket": "agent" },
        );
        expect(response.statusCode).toBe(403);
        expect(response.json()).toEqual({
          error: "sessions cannot be started from the agent socket",
        });
        expect(s.runner.starts).toEqual([]);
        expect(s.sessionRows()).toEqual([]);
        expect(s.activeWork()).toEqual([]);
        expect(s.h.github).not.toHaveBeenCalled();
        const [row] = s.rows("session.refused");
        expect(row).toMatchObject({ result: "refused", actor: "owner:phone" });
        expect(detailOf(row!)).toMatchObject({
          reason: "sessions cannot be started from the agent socket",
          status: 403,
        });
        // The same request on the web socket starts the session.
        expect((await s.post({ key: KEY, provider: "claude" })).statusCode).toBe(201);
        // And a stop is refused there too.
        const [started] = s.manager.list();
        const stop = await s.h.request({
          method: "POST",
          url: `/api/sessions/${started!.id}/stop`,
          headers: { origin: ORIGIN, "content-type": "application/json", "x-test-socket": "agent" },
          payload: "{}",
        });
        expect(stop.statusCode).toBe(403);
        expect(stop.json()).toEqual({ error: "sessions cannot be stopped from the agent socket" });
        expect(s.manager.get(started!.id)?.status).toBe("running");
        // Refused before the body is read: a large one is a 403, not a 413.
        const large = await s.h.request({
          method: "POST",
          url: `/api/sessions/${started!.id}/stop`,
          headers: { origin: ORIGIN, "content-type": "application/json", "x-test-socket": "agent" },
          payload: JSON.stringify({ pad: "x".repeat(4000) }),
        });
        expect(large.statusCode).toBe(403);
        // On the web socket, one that is too large is a 413 and is recorded.
        const tooLarge = await s.h.request({
          method: "POST",
          url: `/api/sessions/${started!.id}/stop`,
          headers: { origin: ORIGIN, "content-type": "application/json" },
          payload: JSON.stringify({ pad: "x".repeat(4000) }),
        });
        expect(tooLarge.statusCode).toBe(413);
        expect(s.rows("session.refused").map(detailOf)).toContainEqual(
          expect.objectContaining({ status: 413 }),
        );
        expect(s.manager.get(started!.id)?.status).toBe("running");
      },
      { isAgentRequest: (request) => request.headers["x-test-socket"] === "agent" },
    );
  });

  it("ignores any header as a claim to be on the web socket or the agent socket", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      const response = await s.post(
        { key: KEY, provider: "claude" },
        { "x-test-socket": "agent", "x-forwarded-for": "127.0.0.1" },
      );
      expect(response.statusCode).toBe(201);
    });
  });

  it("marks requests of the agent socket in a way the request cannot change", async () => {
    const { isAgentSocketRequest, markAgentSocketRequest } =
      await import("../src/sessions/channel.js");
    const { IncomingMessage } = await import("node:http");
    const { Socket } = await import("node:net");
    const marked = new IncomingMessage(new Socket());
    const plain = new IncomingMessage(new Socket());
    markAgentSocketRequest(marked);
    expect(isAgentSocketRequest({ raw: marked } as never)).toBe(true);
    expect(isAgentSocketRequest({ raw: plain } as never)).toBe(false);
    plain.headers["x-agent-socket"] = "1";
    expect(isAgentSocketRequest({ raw: plain } as never)).toBe(false);
  });

  it("refuses a request that has no signed-in session behind it", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      const { buildApp } = await import("../src/http.js");
      const { createLogger } = await import("../src/logger.js");
      const app = buildApp({
        db: s.h.db,
        logger: createLogger("fatal"),
        // A gate that lets everything through, with no session.
        signInGate: async () => undefined,
        sessions: {
          manager: s.manager,
          cleanup: {
            run: async () => ({ ok: false, status: 403, error: "no" }) as const,
            refuseRequest: (_id, _context, status, error) => ({ ok: false, status, error }),
          },
          history: { list: async () => [], transcript: async () => undefined },
        },
      });
      const response = await app.inject({
        method: "POST",
        url: "/api/sessions",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ key: KEY, provider: "claude" }),
      });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({ error: "a session needs a signed-in browser" });
      expect(s.runner.starts).toEqual([]);
      await app.close();
    });
  });

  it("needs sign-in, the Origin and JSON, as every API route does", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      const body = JSON.stringify({ key: KEY, provider: "claude" });
      const bare = (init: Record<string, unknown>) =>
        s.h.app.inject({ method: "POST", url: "/api/sessions", payload: body, ...init });
      // No cookie.
      expect(
        (await bare({ headers: { origin: ORIGIN, "content-type": "application/json" } }))
          .statusCode,
      ).toBe(401);
      // A foreign or missing Origin, with a cookie.
      for (const origin of ["https://evil.example", undefined]) {
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (origin !== undefined) headers["origin"] = origin;
        expect(
          (await s.h.request({ method: "POST", url: "/api/sessions", payload: body, headers }))
            .statusCode,
        ).toBe(403);
      }
      // Not JSON.
      expect(
        (
          await s.h.request({
            method: "POST",
            url: "/api/sessions",
            payload: body,
            headers: { origin: ORIGIN, "content-type": "text/plain" },
          })
        ).statusCode,
      ).toBe(415);
      // The reads need a session and a fitting Origin too.
      expect((await s.h.app.inject({ url: "/api/sessions" })).statusCode).toBe(401);
      expect(
        (await s.h.request({ url: "/api/sessions", headers: { origin: "https://evil.example" } }))
          .statusCode,
      ).toBe(403);
      expect((await s.h.app.inject({ url: "/api/sessions/holt-0123abcd" })).statusCode).toBe(401);
      expect(
        (
          await s.h.app.inject({
            method: "POST",
            url: "/api/sessions/holt-0123abcd/stop",
            headers: { origin: ORIGIN, "content-type": "application/json" },
            payload: "{}",
          })
        ).statusCode,
      ).toBe(401);
      expect(s.runner.starts).toEqual([]);
      expect(s.sessionRows()).toEqual([]);
    });
  });
});

describe("the mode comes from the briefing.json the agent will read", () => {
  it.each(["pair", "own"] as const)(
    "does not make a waiting item with no mode of its own a draft when its briefing.json says %s",
    async (mode) => {
      await withSessions(async (s) => {
        // An item of the `waiting` group: no `mode`, no `briefing`.
        s.addItem(KEY, {}, { summary: "s", mode });
        expect(s.items.get(SLUG)).not.toHaveProperty("mode");
        expect(s.items.get(SLUG)).not.toHaveProperty("briefing");
        const session = await s.startSession();
        expect(session).toMatchObject({ mode, status: "pending_attach" });
        expect(s.runner.starts).toEqual([]);
        expect(s.rows("session.start").map(detailOf)).toMatchObject([{ mode }]);
      });
    },
  );

  it("does not let a stale mode on the item downgrade a pair briefing to draft", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "draft" }, { summary: "s", mode: "pair" });
      expect(s.items.get(SLUG)).toMatchObject({ mode: "draft" });
      const session = await s.startSession();
      expect(session).toMatchObject({ mode: "pair", status: "pending_attach" });
      expect(s.runner.starts).toEqual([]);
    });
  });

  it("reads the older name guide in the briefing as pair", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, {}, { summary: "s", mode: "guide" });
      await expect(s.startSession()).resolves.toMatchObject({ mode: "pair" });
    });
  });

  it("refuses a start whose item snapshot and briefing.json disagree, and sends nothing", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { briefing: { mode: "draft" } }, { summary: "s", mode: "pair" });
      const outcome = await s.manager.start({ key: KEY, provider: "claude" }, OWNER);
      expect(outcome).toMatchObject({ ok: false, status: 409 });
      expect((outcome as { error: string }).error).toContain("says this project is draft");
      expect(s.sessionRows()).toEqual([]);
      expect(s.activeWork()).toEqual([]);
      expect(s.h.github).not.toHaveBeenCalled();
      expect(s.clones.runner.clone).not.toHaveBeenCalled();
      expect(readdirSync(s.briefingsDir)).toEqual([]);
      const [row] = s.rows("session.refused");
      expect(row).toMatchObject({ result: "refused", target: KEY });
      expect(detailOf(row!)).toMatchObject({ status: 409, mode: "pair" });
    });
  });

  it("refuses a snapshot whose own briefing mode is not a mode", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { briefing: { mode: "weird" } }, { summary: "s", mode: "pair" });
      expect(await s.manager.start({ key: KEY, provider: "claude" }, OWNER)).toMatchObject({
        ok: false,
        status: 409,
      });
      expect(s.h.github).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["a briefing.json that is not JSON", "nope"],
    ["a mode that is not a string", JSON.stringify({ mode: 5 })],
  ])("refuses %s before anything is cloned or sent to GitHub", async (_label, text) => {
    await withSessions(async (s) => {
      s.addItem(KEY, { status: "ready" }, { summary: "s", mode: "pair" });
      writeFileSync(join(s.sourceDir, SLUG, "briefing.json"), text);
      const outcome = await s.manager.start({ key: KEY, provider: "claude" }, OWNER);
      expect(outcome).toMatchObject({ ok: false, status: 400 });
      expect(s.h.github).not.toHaveBeenCalled();
      expect(s.clones.runner.clone).not.toHaveBeenCalled();
      expect(s.clones.runner.workspaceStatus).not.toHaveBeenCalled();
      expect(s.rows("workspace.start")).toEqual([]);
      expect(s.sessionRows()).toEqual([]);
      expect(readdirSync(s.briefingsDir)).toEqual([]);
    });
  });

  it("exports the briefing before the clone is touched, and not draft files for pair or own", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, {}, { summary: "s", mode: "own" });
      await s.startSession();
      const exported = join(s.briefingsDir, SLUG);
      expect(readdirSync(exported).sort()).toEqual(["briefing.json", "followups", "post.md"]);
      expect(readdirSync(join(exported, "followups", "2026-12-14"))).toEqual(["followup.json"]);
    });
  });

  it("removes the exported briefing when the workspaces refuse the start", async () => {
    await withSessions(
      async (s) => {
        s.addItem(KEY);
        expect(await s.manager.start({ key: KEY, provider: "claude" }, OWNER)).toMatchObject({
          ok: false,
          status: 409,
        });
        expect(readdirSync(s.briefingsDir)).toEqual([]);
      },
      { clones: { dirty: true } },
    );
  });

  it("removes staging folders an earlier run left, when the sessions are recovered", async () => {
    await withSessions(async (s) => {
      mkdirSync(join(s.briefingsDir, `.${SLUG}.AbC123`));
      await s.restart().recover();
      expect(readdirSync(s.briefingsDir)).toEqual([]);
    });
  });
});

describe("races between attach, detach, stop and start", () => {
  it("preserves a hook event received while the agent is starting", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      const session = await s.startSession();
      const release = s.runner.holdStarts();
      const attach = s.manager.attachViewer(session.id, "a");
      await vi.waitFor(() => expect(s.runner.start).toHaveBeenCalled());
      const events = new AgentEventService({
        db: s.h.db,
        audit: () => ({ ok: true, id: 1 }),
        notify: () => {},
      });
      expect(events.apply(session.id, "Notification", undefined).ok).toBe(true);
      release();
      await attach;
      expect(s.manager.get(session.id)).toMatchObject({
        status: "waiting",
        agent_started_at: expect.any(String) as string,
      });
    });
  });

  it("marks a pair session unattended when the viewer leaves while the agent starts", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      const session = await s.startSession();
      const release = s.runner.holdStarts();
      const attach = s.manager.attachViewer(session.id, "a");
      await vi.waitFor(() => expect(s.runner.start).toHaveBeenCalled());
      s.manager.detachViewer(session.id, "a");
      release();
      await attach;
      expect(s.manager.get(session.id)).toMatchObject({
        status: "running",
        viewers: 0,
        unattended_since: expect.any(String) as string,
      });
      expect(s.unattended.map((one) => one.id)).toEqual([session.id]);
      s.h.advance(31 * 60_000);
      await s.manager.tick();
      expect(s.manager.get(session.id)).toMatchObject({
        status: "ended",
        end_reason: "unattended",
      });
    });
  });

  it("starts the agent once and moves the row to starting before the first wait", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      const session = await s.startSession();
      const release = s.runner.holdStarts();
      const first = s.manager.attachViewer(session.id, "a");
      expect(status(s, session.id)).toBe("starting");
      const second = s.manager.attachViewer(session.id, "b");
      release();
      await Promise.all([first, second]);
      expect(s.runner.start).toHaveBeenCalledTimes(1);
      expect(status(s, session.id)).toBe("running");
    });
  });

  it("refuses an attach once a stop has begun, and starts no agent for it", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      const session = await s.startSession();
      const stop = s.manager.stop(session.id, OWNER);
      const attach = await s.manager.attachViewer(session.id, "a");
      expect(attach).toMatchObject({ ok: false, status: 409 });
      await stop;
      expect(s.runner.start).not.toHaveBeenCalled();
      expect(s.runner.sessions.size).toBe(0);
      expect(s.manager.get(session.id)).toMatchObject({ status: "ended", end_reason: "stopped" });
      expect(s.rows("session.stop").map((row) => row.result)).toEqual(["ok"]);
      expect(s.rows("session.exit")).toEqual([]);
    });
  });

  it("stops a session nobody attached to without asking tmux", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      const session = await s.startSession();
      await s.manager.stop(session.id, OWNER);
      expect(s.runner.stop).not.toHaveBeenCalled();
      expect(s.activeWork()).toEqual([]);
    });
  });

  it("waits for a start that is running, and stops the agent it made", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      const session = await s.startSession();
      const release = s.runner.holdStarts();
      const attach = s.manager.attachViewer(session.id, "a");
      const stop = s.manager.stop(session.id, OWNER);
      release();
      await Promise.all([attach, stop]);
      expect(s.manager.get(session.id)?.status).toBe("ended");
      expect(s.runner.sessions.has(session.id)).toBe(false);
      expect(s.runner.stop).toHaveBeenCalledWith(session.id);
    });
  });

  it("stops the agent a start made when the row moved on meanwhile", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      const session = await s.startSession();
      const release = s.runner.holdStarts();
      const attach = s.manager.attachViewer(session.id, "a");
      await vi.waitFor(() => expect(s.runner.start).toHaveBeenCalled());
      s.h.db.prepare("UPDATE agent_sessions SET status = 'ended' WHERE id = ?").run(session.id);
      release();
      await attach;
      expect(s.runner.stop).toHaveBeenCalledWith(session.id);
      expect(s.runner.sessions.has(session.id)).toBe(false);
    });
  });

  it("neither records session.start nor answers 201 for a draft stopped while it starts", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      const release = s.runner.holdStarts();
      const start = s.manager.start({ key: KEY, provider: "claude" }, OWNER);
      await vi.waitFor(() => expect(s.runner.start).toHaveBeenCalled());
      const id = String(s.sessionRows()[0]?.["id"]);
      const stop = s.manager.stop(id, OWNER);
      release();
      const [started, stopped] = await Promise.all([start, stop]);
      expect(started).toMatchObject({ ok: false, status: 409 });
      expect(stopped).toMatchObject({
        ok: true,
        session: { status: "ended", end_reason: "stopped" },
      });
      expect(s.rows("session.start")).toEqual([]);
      expect(s.rows("session.stop")).toHaveLength(1);
      expect(s.runner.sessions.size).toBe(0);
    });
  });

  it("records one session.exit when two attaches fail on the same start", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      const session = await s.startSession();
      s.runner.failStart = "agentctl start failed: no tmux";
      const [first, second] = await Promise.all([
        s.manager.attachViewer(session.id, "a"),
        s.manager.attachViewer(session.id, "b"),
      ]);
      expect([first.ok, second.ok]).toEqual([false, false]);
      expect(s.rows("session.exit")).toHaveLength(1);
    });
  });

  it("holds the project of a recovered waiting session and counts it as unattended", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "own" });
      const session = await s.startSession();
      await s.manager.attachViewer(session.id, "a");
      s.h.db.prepare("UPDATE agent_sessions SET status = 'waiting' WHERE id = ?").run(session.id);
      s.h.db.prepare("DELETE FROM active_work").run();
      const restarted = s.restart();
      await restarted.recover();
      expect(s.activeWork()).toMatchObject([{ session_id: session.id, repo: "o/r" }]);
      expect(restarted.get(session.id)).toMatchObject({
        status: "waiting",
        unattended_since: expect.any(String) as string,
      });
    });
  });
});

describe("own: changes the first look cannot see", () => {
  const FIVE_MINUTES = 300_000;
  const SHA_B = "b".repeat(40);
  const SHA_C = "c".repeat(40);
  const DIRTY = {
    branch: "fix/1",
    dirty: true,
    unpushed_branches: ["fix/1"],
    head: SHA_B,
    branch_heads: { "fix/1": SHA_B },
    porcelain_sha256: "1".repeat(64),
  };

  /** Started on a clean clone; `before` is how the clone is when the agent starts. */
  async function ownRunning(
    s: SessionSetup,
    before: Record<string, unknown> = {},
  ): Promise<SessionDto> {
    s.addItem(KEY, { mode: "own" });
    const session = await s.startSession();
    Object.assign(s.clones.state.status, before);
    await s.manager.attachViewer(session.id, "tab");
    return session;
  }

  it.each([
    [
      "an edit on a tree that was already dirty",
      { porcelain_sha256: "2".repeat(64) },
      "tree_changed",
    ],
    [
      "another commit on a branch that was already unpushed",
      { head: SHA_C, branch_heads: { "fix/1": SHA_C } },
      "head_changed",
    ],
    ["an amend or a reset of the checked-out branch", { head: SHA_C }, "head_changed"],
    [
      "a commit on another branch",
      { branch_heads: { "fix/1": SHA_B, other: SHA_C } },
      "head_changed",
    ],
  ])("flags %s", async (_label, change, field) => {
    await withSessions(async (s) => {
      const session = await ownRunning(s, DIRTY);
      s.h.advance(FIVE_MINUTES);
      await s.manager.tick();
      expect(s.manager.get(session.id)?.own_changed).toBe(false);
      Object.assign(s.clones.state.status, change);
      s.h.advance(FIVE_MINUTES);
      await s.manager.tick();
      expect(s.manager.get(session.id)?.own_changed).toBe(true);
      expect(detailOf(s.rows("session.own_changed")[0]!)).toMatchObject({ [field]: true });
    });
  });

  it("looks at the clone one last time when the session is stopped, however short it was", async () => {
    await withSessions(async (s) => {
      const session = await ownRunning(s);
      Object.assign(s.clones.state.status, { dirty: true });
      s.h.advance(1000);
      const stopped = await s.manager.stop(session.id, OWNER);
      expect(stopped).toMatchObject({
        ok: true,
        session: {
          status: "ended",
          own_changed: true,
          own_banner: "files changed in an own project",
        },
      });
      expect(s.rows("session.own_changed")).toHaveLength(1);
    });
  });

  it("looks at the clone one last time when the agent exits on its own", async () => {
    await withSessions(async (s) => {
      const session = await ownRunning(s);
      Object.assign(s.clones.state.status, { head: SHA_C, branch_heads: { main: SHA_C } });
      s.runner.exit(session.id, 0);
      s.h.advance(2000);
      await s.manager.tick();
      expect(s.manager.get(session.id)).toMatchObject({ status: "exited", own_changed: true });
    });
  });

  it("does not start the agent of an own session whose clone cannot be read", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "own" });
      const session = await s.startSession();
      s.clones.runner.workspaceStatus.mockRejectedValueOnce(new Error("boom"));
      const outcome = await s.manager.attachViewer(session.id, "tab");
      expect(outcome).toMatchObject({ ok: false, status: 502 });
      expect(s.runner.start).not.toHaveBeenCalled();
      expect(s.manager.get(session.id)).toMatchObject({
        status: "ended",
        end_reason: "start_failed",
      });
    });
  });
});

describe("a start that fails or races a stop", () => {
  it("asks tmux to stop a session whose start call failed, in case it was made", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      s.runner.failStart = "agentctl start failed: agentctl did not finish in time";
      const outcome = await s.manager.start({ key: KEY, provider: "claude" }, OWNER);
      expect(outcome).toMatchObject({ ok: false, status: 502 });
      const [row] = s.sessionRows() as { id: string }[];
      expect(s.runner.stop).toHaveBeenCalledWith(row!.id);
    });
  });

  it("still ends the session when that stop fails too", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      s.runner.failStart = "agentctl start failed: timeout";
      s.runner.failStop = "agentctl stop failed: no tmux";
      const outcome = await s.manager.start({ key: KEY, provider: "claude" }, OWNER);
      expect(outcome).toMatchObject({ ok: false, status: 502 });
      expect(s.sessionRows()).toMatchObject([{ status: "ended", end_reason: "start_failed" }]);
    });
  });

  it("asks tmux to stop the session when the agent cannot be started on attach", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      const session = await s.startSession();
      s.runner.failStart = "agentctl start failed: timeout";
      await s.manager.attachViewer(session.id, "a");
      expect(s.runner.stop).toHaveBeenCalledWith(session.id);
    });
  });

  it("removes the exported briefing of a draft session that could not be started", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      s.runner.failStart = "agentctl start failed: no tmux";
      await s.manager.start({ key: KEY, provider: "claude" }, OWNER);
      expect(readdirSync(s.briefingsDir)).toEqual([]);
    });
  });

  it("does not start the agent of an own session that was stopped while its clone was read", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "own" });
      const session = await s.startSession();
      let stopped: Promise<unknown> | undefined;
      s.clones.runner.workspaceStatus.mockImplementationOnce(async (repo) => {
        // After this call returns to launch(), as a stop request that arrives later.
        stopped = Promise.resolve().then(() => s.manager.stop(session.id, OWNER));
        return { ...s.clones.state.status, origin_url: `https://github.com/${repo}` };
      });
      const outcome = await s.manager.attachViewer(session.id, "a");
      await stopped;
      expect(outcome).toMatchObject({ ok: false, status: 409 });
      expect(s.runner.start).not.toHaveBeenCalled();
      expect(s.manager.get(session.id)).toMatchObject({ status: "ended", end_reason: "stopped" });
    });
  });

  it("leaves a session that a stop began on while tmux was asked about it", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      const session = await s.startSession();
      let stopped: Promise<unknown> | undefined;
      s.runner.status.mockImplementationOnce(async (id) => {
        stopped = s.manager.stop(id, OWNER);
        // What tmux said before the stop: the agent is gone.
        return { name: id, state: "dead", exit_code: 1 };
      });
      await s.manager.tick();
      await stopped;
      expect(s.manager.get(session.id)).toMatchObject({ status: "ended", end_reason: "stopped" });
      expect(s.rows("session.exit")).toEqual([]);
    });
  });

  it("reads a session again before it stops it as unattended", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      s.addItem("p/q#1", { mode: "pair" });
      const first = await s.startSession(KEY);
      const second = await s.startSession("p/q#1");
      for (const one of [first, second]) {
        await s.manager.attachViewer(one.id, "tab");
        s.manager.detachViewer(one.id, "tab");
      }
      s.h.advance(31 * 60_000);
      // While the first is being stopped, a viewer comes and leaves the other:
      // its clock starts over, which the list taken before does not show.
      s.runner.stop.mockImplementationOnce(async (id) => {
        const other = id === first.id ? second.id : first.id;
        await s.manager.attachViewer(other, "late");
        s.manager.detachViewer(other, "late");
        s.runner.sessions.delete(id);
      });
      await s.manager.tick();
      const states = [first, second].map((one) => s.manager.get(one.id)?.status);
      expect(states.sort()).toEqual(["ended", "running"]);
      expect(s.runner.stop).toHaveBeenCalledTimes(1);
    });
  });
});
